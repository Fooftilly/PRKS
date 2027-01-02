"""PDF viewer navigation in a real browser: the outline panel and find in document."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_long_search_library, seed_mapped_book_library, seed_outline_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.pdf_readiness import _wait_pdf_tab, _wait_pdf_viewer


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


_PW = None
_BROWSER = None


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    global _PW, _BROWSER
    try:
        if _BROWSER is not None:
            _BROWSER.close()
    finally:
        if _PW is not None:
            _PW.stop()
        _PW = None
        _BROWSER = None


_VIEWER = '[data-prks-role="pdf-viewer"]'
_OUTLINE_BUTTON = '.prks-pdf-toolbar [aria-label="Outline"]'



def _pdf_js(expr):
    """A page function of a pane's viewer node that evaluates ``expr`` with ``pdf``, that pane's PDF runtime."""
    return """(root) => {
        const rows = window.prksTabContextDebugSnapshot().contexts;
        const ctx = rows.map((row) => window.prksGetTabContext(row.tabId))
            .find((c) => c && c.root && c.root.contains(root));
        const pdf = ctx ? ctx.getResource('pdf') : null;
        return %s;
    }""" % expr


_VISIBLE_ROWS = """(root) => [...root.querySelectorAll('[role="tree"] [role="treeitem"]')].map((el) => [
    Number(el.getAttribute('aria-level')),
    el.querySelector('.prks-pdf-outline__title').textContent,
])"""

_FOCUSED_TITLE = """() => {
    const el = document.activeElement;
    const title = el && el.getAttribute('role') === 'treeitem'
        ? el.querySelector('.prks-pdf-outline__title') : null;
    return title ? title.textContent : null;
}"""

_PAGE_TOPS = """(root) => Object.fromEntries([...root.querySelectorAll('.prks-pdf-page')].map((page) => [
    page.dataset.prksPageIndex, page.getBoundingClientRect().top,
]))"""

_FULL_OUTLINE = [
    [1, "Part One"],
    [2, "Chapter 1.1"],
    [3, "Section 1.1.1"],
    [2, "Chapter 1.2"],
    [1, "Part Two"],
]


class PdfViewerNavigationTests(unittest.TestCase):
    def _start(self, width=1400, seed_fn=seed_outline_library):
        server = AppServer(seed_fn=seed_fn)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        self.collector = collector
        page.set_viewport_size({"width": width, "height": 900})
        return server, page

    def _open_work(self, page, work_id, title):
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", work_id)
        page.wait_for_function("t => document.body.innerText.indexOf(t) !== -1", arg=title)
        _wait_pdf_viewer(page)

    def _stopped_at(self, page, work_id, number):
        page.evaluate("""async ([id, page]) => {
            const work = await (await fetch('/api/works/' + id)).json();
            prksReadingPlaces.save(work.primary_asset_id, { page }, Date.now());
        }""", [work_id, number])

    def _current_page(self, viewer):
        return viewer.evaluate(_pdf_js("pdf.viewer.getCurrentPage()"))

    def _wait_page(self, viewer, number):
        viewer.page.wait_for_function(
            _pdf_js("pdf.viewer.getCurrentPage() === %d" % number),
            arg=viewer.element_handle(),
        )

    def _wait_focus(self, page, title):
        page.wait_for_function("(t) => (" + _FOCUSED_TITLE + ")() === t", arg=title)

    def test_outline_lists_nested_entries_and_jumps_without_resetting_the_viewer(self):
        server, page = self._start(width=2000)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        self.assertEqual(viewer.count(), 1)
        # A wide viewer keeps the outline open after a jump.
        self.assertGreaterEqual(viewer.locator(".prks-pdf-viewer").evaluate("(el) => el.clientWidth"), 640)
        handle = viewer.element_handle()
        page.evaluate(_pdf_js("(window.__outlineViewer = pdf.viewer, true)"), handle)
        zoom_before = viewer.locator(".prks-pdf-toolbar__zoom-pct").inner_text()

        button = viewer.locator(_OUTLINE_BUTTON)
        self.assertEqual(button.get_attribute("aria-expanded"), "false")
        button.click()
        panel = viewer.locator('[data-prks-role="pdf-outline"]')
        panel.wait_for(state="visible")
        self.assertEqual(button.get_attribute("aria-expanded"), "true")
        self.assertEqual(button.get_attribute("aria-controls"), panel.get_attribute("id"))
        self._wait_focus(page, "Part One")
        self.assertEqual(handle.evaluate(_VISIBLE_ROWS), [[1, "Part One"], [1, "Part Two"]])

        page.keyboard.press("ArrowRight")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("ArrowRight")
        page.wait_for_function("(root) => root.querySelectorAll('[role=\"treeitem\"]').length === 5", arg=handle)
        self.assertEqual(handle.evaluate(_VISIBLE_ROWS), _FULL_OUTLINE)
        self.assertEqual(page.evaluate(_FOCUSED_TITLE), "Chapter 1.1")
        part_one = panel.locator('[role="treeitem"][aria-level="1"]').first
        self.assertEqual(part_one.get_attribute("aria-expanded"), "true")
        self.assertEqual(part_one.locator('[role="group"] [role="treeitem"]').count(), 3)

        page.keyboard.press("ArrowDown")
        self.assertEqual(page.evaluate(_FOCUSED_TITLE), "Section 1.1.1")
        # The stage moves its camera on the next frame. The destination is
        # 400pt below the top of page 3, not the page top; an arrival keeps
        # the stage's 24px padding above it.
        offset = handle.evaluate(
            """async (root) => {
                document.activeElement.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                for (let i = 0; i < 2; i += 1) await new Promise((done) => requestAnimationFrame(done));
                const vp = root.querySelector('.prks-pdf-viewport').getBoundingClientRect();
                const pageRect = root.querySelector('.prks-pdf-page[aria-label="Page 3"]').getBoundingClientRect();
                return { offset: vp.top - pageRect.top, expected: 400 * pageRect.height / 792 - 24 };
            }"""
        )
        self.assertAlmostEqual(offset["offset"], offset["expected"], delta=16)
        self._wait_page(viewer, 3)
        self.assertTrue(panel.is_visible())
        self.assertEqual(page.evaluate(_FOCUSED_TITLE), "Section 1.1.1")

        panel.locator(".prks-pdf-outline__title", has_text="Chapter 1.2").click()
        self._wait_page(viewer, 4)
        page.wait_for_function(_pdf_js("pdf.pageSession.pageNumber === 4"), arg=handle)
        self.assertEqual(viewer.locator(".prks-pdf-toolbar__zoom-pct").inner_text(), zoom_before)
        self.assertTrue(page.evaluate(_pdf_js("pdf.viewer === window.__outlineViewer"), handle))

        page.keyboard.press("Escape")
        panel.wait_for(state="hidden")
        self.assertEqual(button.get_attribute("aria-expanded"), "false")
        self.assertTrue(button.evaluate("(el) => el === document.activeElement"))
        self.assertEqual(self._current_page(viewer), 4)

        button.click()
        panel.wait_for(state="visible")
        self.assertEqual(handle.evaluate(_VISIBLE_ROWS), _FULL_OUTLINE)
        self._wait_focus(page, "Chapter 1.2")
        page.keyboard.press("ArrowDown")
        self._wait_focus(page, "Part Two")

    def test_outline_in_a_narrow_split_pane_and_the_empty_outline(self):
        server, page = self._start(width=1600)
        self._open_work(page, server.ids["work_a"], WORK_A_TITLE)
        page.evaluate(
            "(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })",
            arg=server.ids["work_b"],
        )
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mode === 'tiled' && !!(snap.secondaryTree && snap.secondaryTree.tabId);
            }"""
        )
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        _wait_pdf_tab(page, snap["mainTabId"])
        _wait_pdf_tab(page, snap["secondaryTree"]["tabId"])
        main = page.locator(".prks-tile--main " + _VIEWER)
        secondary = page.locator(".prks-tile:not(.prks-tile--main) " + _VIEWER)
        secondary.locator(".prks-pdf-page").first.wait_for()
        narrow = secondary.locator(".prks-pdf-viewer")
        if narrow.evaluate("(el) => el.clientWidth") >= 640:
            page.locator(".prks-splitter").focus()
            page.keyboard.press("End")
        page.wait_for_function(
            "(el) => el.clientWidth < 640",
            arg=narrow.element_handle(),
        )

        button = secondary.locator(_OUTLINE_BUTTON)
        button.click()
        panel = secondary.locator('[data-prks-role="pdf-outline"]')
        panel.wait_for(state="visible")
        secondary.locator('[role="treeitem"]').first.wait_for()
        box = page.evaluate(
            """([viewer, panel, button]) => {
                const v = viewer.getBoundingClientRect();
                const p = panel.getBoundingClientRect();
                const b = button.getBoundingClientRect();
                return {
                    inside: p.left >= v.left - 1 && p.right <= v.right + 1 && p.bottom <= v.bottom + 1,
                    leavesPage: v.right - p.right >= 40,
                    buttonInside: b.left >= v.left && b.right <= v.right,
                    overflow: viewer.scrollWidth - viewer.clientWidth,
                };
            }""",
            [narrow.element_handle(), panel.element_handle(), button.element_handle()],
        )
        self.assertEqual(
            box, {"inside": True, "leavesPage": True, "buttonInside": True, "overflow": 0}
        )

        page.keyboard.press("ArrowRight")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("ArrowDown")
        self.assertEqual(page.evaluate(_FOCUSED_TITLE), "Chapter 1.2")
        page.keyboard.press("Enter")
        self._wait_page(secondary, 4)
        panel.wait_for(state="hidden")
        self.assertTrue(
            secondary.locator(".prks-pdf-viewport").evaluate("(el) => el === document.activeElement")
        )
        self.assertEqual(self._current_page(main), 1)

        # The outline and the find bar would overlap here, so each closes the other.
        search = secondary.locator('[data-prks-role="pdf-search"]')
        button.click()
        panel.wait_for(state="visible")
        page.keyboard.press("Control+f")
        search.wait_for(state="visible")
        panel.wait_for(state="hidden")
        self.assertEqual(button.get_attribute("aria-expanded"), "false")
        button.click()
        panel.wait_for(state="visible")
        search.wait_for(state="hidden")

        main.locator(_OUTLINE_BUTTON).click()
        empty = main.locator('[data-prks-role="pdf-outline"] [role="status"]')
        empty.filter(has_text="This PDF has no outline.").wait_for()
        self.assertEqual(main.locator('[role="tree"]').count(), 0)

    def test_shrinking_below_the_breakpoint_keeps_one_overlay(self):
        server, page = self._start(width=2000)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        host = viewer.locator(".prks-pdf-viewer")
        self.assertGreaterEqual(host.evaluate("(el) => el.clientWidth"), 640)
        viewer.locator(_OUTLINE_BUTTON).click()
        panel = viewer.locator('[data-prks-role="pdf-outline"]')
        panel.wait_for(state="visible")
        page.keyboard.press("Control+f")
        search = viewer.locator('[data-prks-role="pdf-search"]')
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        search.wait_for(state="visible")
        self.assertTrue(panel.is_visible())
        self.assertTrue(query.evaluate("(el) => el === document.activeElement"))

        page.set_viewport_size({"width": 1400, "height": 900})
        page.wait_for_function("(el) => el.clientWidth < 640", arg=host.element_handle())
        panel.wait_for(state="hidden")
        self.assertTrue(search.is_visible())
        self.assertTrue(query.evaluate("(el) => el === document.activeElement"))
        self.assertTrue(
            query.evaluate(
                """(el) => {
                    const r = el.getBoundingClientRect();
                    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
                }"""
            )
        )

    def _zoom(self, viewer):
        """The zoom in the toolbar once it rests: a fitted page follows the pane until the page around it settles."""
        return viewer.page.evaluate("""async (label) => {
            for (let shown = label.textContent, frames = 0; frames < 30; frames += 1) {
                await new Promise(requestAnimationFrame);
                if (label.textContent !== shown) { shown = label.textContent; frames = 0; }
            }
            return label.textContent;
        }""", viewer.locator(".prks-pdf-toolbar__zoom-pct").element_handle())

    def _page_tops(self, viewer):
        """The screen position of each mounted page, by page index. A page far from the view is not mounted."""
        return viewer.evaluate(_PAGE_TOPS)

    def _wait_moved(self, viewer, before, low, high):
        """Waits until the pages moved up by ``low`` to ``high`` pixels since ``before``."""
        viewer.page.wait_for_function(
            """([root, before, low, high]) => {
                const now = (%s)(root);
                const same = Object.keys(now).find((index) => index in before);
                const moved = same === undefined ? NaN : before[same] - now[same];
                return moved >= low && moved <= high;
            }""" % _PAGE_TOPS,
            arg=[viewer.element_handle(), before, low, high],
        )

    def test_reading_keys_move_only_the_focused_reader(self):
        server, page = self._start(width=1900)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        page.evaluate("id => { prksNavigate('#/works/' + encodeURIComponent(id), { target: 'tile' }); }", server.ids["work_a"])
        viewer = page.locator(".prks-tile--main " + _VIEWER)
        other = page.locator(".prks-tile:not(.prks-tile--main) " + _VIEWER)
        for reader in (viewer, other):
            reader.locator(".prks-pdf-page").first.wait_for()
        pages = viewer.locator(".prks-pdf-viewport")
        pages.click(position={"x": 60, "y": 60})
        page.wait_for_function("node => document.activeElement === node", arg=pages.element_handle())
        start, still = self._page_tops(viewer), self._page_tops(other)

        page.keyboard.press("ArrowDown")
        self._wait_moved(viewer, start, 59, 61)
        page.keyboard.press("ArrowUp")
        self._wait_moved(viewer, start, -1, 1)
        height = pages.bounding_box()["height"]
        for forward, back in (("PageDown", "PageUp"), ("Space", "Shift+Space")):
            page.keyboard.press(forward)
            self._wait_moved(viewer, start, height * 0.85, height * 0.95)
            page.keyboard.press(back)
            self._wait_moved(viewer, start, -1, 1)
        number = viewer.locator(".prks-pdf-toolbar input").first
        page.keyboard.press("End")
        self._wait_page(viewer, 5)
        self.assertEqual(number.input_value(), "5")
        page.keyboard.press("Home")
        self._wait_moved(viewer, start, -1, 1)
        self.assertEqual(self._page_tops(other), still)

        number.focus()
        for key in ("End", "Home", "ArrowDown", "PageDown"):
            page.keyboard.press(key)
        page.evaluate("() => new Promise(requestAnimationFrame)")
        self._wait_moved(viewer, start, -1, 1)

        page.keyboard.press("Escape")
        pages.focus()
        page.keyboard.press("Shift+Tab")
        self.assertFalse(pages.evaluate("node => node === document.activeElement"))
        page.keyboard.press("Tab")
        self.assertTrue(pages.evaluate("node => node === document.activeElement"))
        page.keyboard.press("End")
        self._wait_page(viewer, 5)

    def test_a_pdf_opens_with_the_zoom_that_was_used_last(self):
        server, page = self._start(width=1900)
        work_a, work_b = server.ids["work_a"], server.ids["work_b"]
        self._open_work(page, work_b, WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        fit = self._zoom(viewer)
        viewer.get_by_role("button", name="Zoom in").click()
        page.wait_for_function("([node, fit]) => node.textContent !== fit", arg=[
            viewer.locator(".prks-pdf-toolbar__zoom-pct").element_handle(), fit,
        ])
        chosen = self._zoom(viewer)

        self._open_work(page, work_a, WORK_A_TITLE)
        self.assertEqual(self._zoom(viewer), fit)
        self._open_work(page, work_b, WORK_B_TITLE)
        self.assertEqual(self._zoom(viewer), chosen)
        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        self.assertEqual(self._zoom(viewer), chosen)

        viewer.locator(".prks-pdf-toolbar__zoom").click()
        viewer.get_by_role("menuitem", name="Fit width").click()
        page.wait_for_function("([node, fit]) => node.textContent === fit", arg=[
            viewer.locator(".prks-pdf-toolbar__zoom-pct").element_handle(), fit,
        ])
        self._open_work(page, work_a, WORK_A_TITLE)
        page.set_viewport_size({"width": 1500, "height": 900})
        self._open_work(page, work_b, WORK_B_TITLE)
        narrow = self._zoom(viewer)
        self.assertLess(int(narrow.rstrip("%")), int(fit.rstrip("%")))
        page.set_viewport_size({"width": 1900, "height": 900})
        page.wait_for_function("([node, fit]) => node.textContent === fit", arg=[
            viewer.locator(".prks-pdf-toolbar__zoom-pct").element_handle(), fit,
        ])

    def test_outline_jump_ends_the_last_page_restore(self):
        server, page = self._start(width=2000)
        work_id = server.ids["work_b"]
        self._stopped_at(page, work_id, 4)
        self._open_work(page, work_id, WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        self._wait_page(viewer, 4)
        viewer.locator(_OUTLINE_BUTTON).click()
        self._wait_focus(page, "Chapter 1.2")
        page.keyboard.press("ArrowUp")
        self._wait_focus(page, "Chapter 1.1")
        page.keyboard.press("Enter")
        self._wait_page(viewer, 2)
        # prks-allow-wait-for-timeout: absence window for the last-page restore retry
        page.wait_for_timeout(1000)
        self.assertEqual(self._current_page(viewer), 2)

    def test_paging_right_after_the_last_page_restore_is_kept(self):
        server, page = self._start(width=2000)
        work_id = server.ids["work_b"]
        self._stopped_at(page, work_id, 4)
        self._open_work(page, work_id, WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        self._wait_page(viewer, 4)
        viewer.get_by_role("button", name="Next page").click()
        self._wait_page(viewer, 5)
        viewer.get_by_role("button", name="Previous page").click()
        self._wait_page(viewer, 4)
        viewer.get_by_role("button", name="Previous page").click()
        self._wait_page(viewer, 3)
        # prks-allow-wait-for-timeout: absence window for a late last-page restore
        page.wait_for_timeout(1000)
        self.assertEqual(self._current_page(viewer), 3)

    def test_outline_and_find_bar_share_a_viewer_just_above_the_breakpoint(self):
        server, page = self._start(width=1550)
        # The default Notes width follows the workspace; pin it so the viewer lands near the breakpoint.
        page.evaluate("id => localStorage.setItem('prks.workNotesSideWidth.' + id, '280')", server.ids["work_b"])
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        host = viewer.locator(".prks-pdf-viewer")
        width = host.evaluate("(el) => el.clientWidth")
        self.assertTrue(640 <= width <= 720, width)
        viewer.locator(_OUTLINE_BUTTON).click()
        panel = viewer.locator('[data-prks-role="pdf-outline"]')
        panel.wait_for(state="visible")
        page.keyboard.press("Control+f")
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        query.wait_for(state="visible")
        query.fill("no such phrase")
        viewer.locator(".prks-pdf-search__count").filter(has_text="No matches").wait_for()
        self.assertTrue(panel.is_visible())
        reach = page.evaluate(
            """([query, panel]) => {
                const q = query.getBoundingClientRect();
                // Inset past the rounded corners.
                const points = [
                    [q.left + 4, q.top + 4], [q.right - 4, q.top + 4],
                    [q.left + 4, q.bottom - 4], [q.right - 4, q.bottom - 4],
                    [q.left + q.width / 2, q.top + q.height / 2],
                ];
                return {
                    clear: q.left >= panel.getBoundingClientRect().right,
                    hits: points.every(([x, y]) => document.elementFromPoint(x, y) === query),
                };
            }""",
            [query.element_handle(), panel.element_handle()],
        )
        self.assertEqual(reach, {"clear": True, "hits": True})

    def _follow_annotation_link(self, page, markup, **click):
        notes = page.locator(".work-notes-editor-wrap:visible")
        notes.locator(".cm-editor").evaluate("(editor, text) => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.setValue(text)", markup)
        # The device opens the next note in Preview too.
        if not notes.locator(".editor-preview-active").count():
            notes.locator(".editor-toolbar .preview").click()
        notes.locator(".editor-preview-active a.wiki-link-pdf-ann").click(**click)

    def test_an_annotation_link_in_another_works_notes_opens_that_work_at_the_annotation(self):
        from playwright.sync_api import expect

        from backend.domain.annotations import annotation_commands
        from tests.e2e.library_store import library_for

        server, page = self._start()
        work_a, work_b = server.ids["work_a"], server.ids["work_b"]
        box = {"origin": {"x": 72, "y": 90}, "size": {"width": 160, "height": 14}}
        library_for(server).run(annotation_commands.replace_all, work_b, [{
            "id": "far-note", "type": 9, "pageIndex": 3, "contents": "Far", "color": "#FFCD45",
            "rect": box, "segmentRects": [box]}], base_set_revision=0)
        self._open_work(page, work_b, WORK_B_TITLE)
        self._leave_on_another_page(page)

        self._open_work(page, work_a, WORK_A_TITLE)
        self._follow_annotation_link(page, "[[pdf:gone|Lost]]")
        expect(page.locator("#prks-modal-confirm-title")).to_have_text("Annotation not found")
        # The lookup of the missing annotation is this test's own 404.
        self.collector.console_errors.remove(next(e for e in self.collector.console_errors if "/annotations/gone" in e))
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()

        self._follow_annotation_link(page, "[[pdf:far-note|Far]]")
        self._expect_annotation_page(page, work_b)

        self._open_work(page, work_a, WORK_A_TITLE)
        self._follow_annotation_link(page, "[[pdf:far-note|Far]]", modifiers=["ControlOrMeta"])
        tab = page.locator("#prks-workspace-tabs [role='tab']").nth(1)
        tab.wait_for(timeout=8000)
        self.assertIn(work_a, page.evaluate("location.hash"), "the reader stays on this Work")
        tab.click()
        self._expect_annotation_page(page, work_b)

        # A split that does not fit leaves the file in a background tab.
        self._leave_on_another_page(page)
        size = page.viewport_size
        page.set_viewport_size({"width": 740, "height": 800})
        self._open_work(page, work_a, WORK_A_TITLE)
        page.locator(".work-notes-toggle-btn[aria-expanded='false']:visible").click()
        self._follow_annotation_link(page, "[[pdf:far-note|Far]]", modifiers=["Alt"])
        page.locator("#prks-workspace-tabs [role='tab']").nth(2).click()
        self._expect_annotation_page(page, work_b)
        page.set_viewport_size(size)

        self._open_work(page, work_a, WORK_A_TITLE)
        self._follow_annotation_link(page, "[[pdf:far-note|Far]]", modifiers=["Alt"])
        panes = page.locator(_VIEWER + ":visible")
        expect(panes).to_have_count(2)
        panes.nth(1).locator(".prks-pdf-page").first.wait_for()
        self._wait_page(panes.nth(1), 4)

    def _leave_on_another_page(self, page):
        viewer = page.locator(_VIEWER + ":visible")
        viewer.evaluate(_pdf_js("pdf.viewer.goToPage(2)"))
        page.wait_for_function(_pdf_js("pdf.pageSession.pageNumber === 2"), arg=viewer.element_handle())

    def _expect_annotation_page(self, page, work_id):
        page.wait_for_function("(id) => location.hash === '#/works/' + id", arg=work_id)
        shown = page.locator(_VIEWER + ":visible")
        shown.locator(".prks-pdf-page").first.wait_for()
        self._wait_page(shown, 4)
        # The remembered page can also be 4: the jump also opens the annotation.
        page.locator('[data-prks-role="pdf-annotation-popup"][data-prks-annotation-id="far-note"]:visible').wait_for()

    def test_find_in_document_counts_and_steps_through_matches(self):
        server, page = self._start()
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("Control+f")
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        query.wait_for(state="visible")
        self.assertTrue(query.evaluate("(el) => el === document.activeElement"))
        count = viewer.locator(".prks-pdf-search__count")

        page_input = viewer.locator('[aria-label="Page number"]').element_handle()
        self.assertEqual(self._current_page(viewer), 1)

        def match_on(label, page_number):
            count.filter(has_text=label).wait_for()
            self._wait_page(viewer, page_number)
            page.wait_for_function("([el, v]) => el.value === v", arg=[page_input, str(page_number)])

        query.fill("quokka")
        match_on("1 of 2", 2)
        viewer.locator('[aria-label="Next match"]').click()
        match_on("2 of 2", 4)
        query.press("Shift+Enter")
        match_on("1 of 2", 2)
        query.press("Shift+Enter")
        match_on("2 of 2", 4)
        query.press("Enter")
        match_on("1 of 2", 2)

        query.fill("no such phrase")
        count.filter(has_text="No matches").wait_for()
        self.assertTrue(viewer.locator('[aria-label="Next match"]').is_disabled())

        query.press("Escape")
        viewer.locator('[data-prks-role="pdf-search"]').wait_for(state="hidden")
        self.assertTrue(viewer.locator(".prks-pdf-viewport").evaluate("(el) => el === document.activeElement"))

    def test_find_opens_from_a_focused_pane_a_clicked_page_and_the_toolbar(self):
        server, page = self._start()
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        search = viewer.locator('[data-prks-role="pdf-search"]')
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        is_focused = "(el) => el === document.activeElement"

        # Workspace focus restore focuses the pane, outside the viewer.
        viewer.evaluate("""(root) => {
            const tile = root.closest('.prks-tile[data-prks-tab-id]');
            document.activeElement.blur();
            window.prksWorkspaceApplyRestoredFocus(tile.getAttribute('data-prks-tab-id'));
        }""")
        self.assertTrue(page.evaluate("() => document.activeElement.matches('.prks-tile')"))
        page.keyboard.press("Control+f")
        query.wait_for(state="visible")
        self.assertTrue(query.evaluate(is_focused))
        query.press("Escape")
        search.wait_for(state="hidden")

        viewer.locator(".prks-pdf-page").first.click(position={"x": 40, "y": 40})
        page.keyboard.press("Control+f")
        query.wait_for(state="visible")
        self.assertTrue(query.evaluate(is_focused))
        viewer.locator('[aria-label="Close find"]').click()
        search.wait_for(state="hidden")
        self.assertTrue(viewer.locator(".prks-pdf-viewport").evaluate(is_focused))

        viewer.locator('.prks-pdf-toolbar [aria-label="Find in document"]').click()
        query.wait_for(state="visible")
        self.assertTrue(query.evaluate(is_focused))
        query.fill("quokka")
        viewer.locator(".prks-pdf-search__count").filter(has_text="1 of 2").wait_for()
        self._wait_page(viewer, 2)

    def test_find_reveals_each_query_and_step_but_not_on_rerender(self):
        server, page = self._start()
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("Control+f")
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        query.wait_for(state="visible")
        count = viewer.locator(".prks-pdf-search__count")
        go_to = _pdf_js("pdf.viewer.goToPage(5)")

        query.fill("quokka once")
        count.filter(has_text="1 of 1").wait_for()
        self._wait_page(viewer, 2)
        query.fill("quokka again")
        count.filter(has_text="1 of 1").wait_for()
        self._wait_page(viewer, 4)

        viewer.evaluate(go_to)
        self._wait_page(viewer, 5)
        query.press("Enter")
        self._wait_page(viewer, 4)
        viewer.evaluate(go_to)
        self._wait_page(viewer, 5)
        query.press("Shift+Enter")
        self._wait_page(viewer, 4)

        viewer.evaluate(go_to)
        self._wait_page(viewer, 5)
        viewer.evaluate(_pdf_js("(pdf.viewer.setMutationEnabled(false), pdf.viewer.setMutationEnabled(true), true)"))
        # prks-allow-wait-for-timeout: absence window for a jump back to the active match
        page.wait_for_timeout(1000)
        self.assertEqual(self._current_page(viewer), 5)

    def test_the_end_of_a_long_scan_does_not_move_the_reader_back_to_the_first_match(self):
        server, page = self._start(seed_fn=seed_long_search_library)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("Control+f")
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        query.wait_for(state="visible")
        count = viewer.locator(".prks-pdf-search__count")

        query.fill("wombat lantern")
        self._wait_page(viewer, 2)
        # One task: the scan cannot end between the check and the move.
        scanning = viewer.evaluate(
            _pdf_js(
                "(root.querySelector('.prks-pdf-search__count').textContent.trim() !== '1 of 1')"
                " && (pdf.viewer.goToPage(5), true)"
            )
        )
        self.assertTrue(scanning, "the scan ended before the reader moved")
        self._wait_page(viewer, 5)
        count.filter(has_text="1 of 1").wait_for(timeout=60000)
        # prks-allow-wait-for-timeout: absence window for a jump back to the first match
        page.wait_for_timeout(1000)
        self.assertEqual(self._current_page(viewer), 5)

    def test_standalone_find_reveals_a_query_retyped_with_a_trailing_space(self):
        server, page = self._start()
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.evaluate(_pdf_js("(pdf.viewer.setSearchDriver(null), true)"))
        viewer.locator('.prks-pdf-toolbar [aria-label="Find in document"]').click()
        query = viewer.locator('[data-prks-role="pdf-search-query"]')
        query.wait_for(state="visible")
        # Both edits land in one task, so the second reaches EmbedPDF while the first search runs.
        query.evaluate("""(el) => {
            const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            for (const value of ['quokka again', 'quokka again ']) {
                set.call(el, value);
                el.dispatchEvent(new Event('input', { bubbles: true }));
            }
        }""")
        viewer.locator(".prks-pdf-search__count").filter(has_text="1 of 1").wait_for()
        self._wait_page(viewer, 4)

    def _map_shares(self, viewer, selector):
        """Where the parts of the map start and end, from 0 to 1."""
        return viewer.evaluate("""(root, selector) => {
            const strip = root.querySelector('.prks-pdf-map__strip').getBoundingClientRect();
            return [...root.querySelectorAll(selector)].map((el) => {
                const rect = el.getBoundingClientRect();
                return [(rect.top - strip.top) / strip.height, (rect.bottom - strip.top) / strip.height];
            });
        }""", selector)

    def _point_at(self, page, viewer, share, click=False):
        box = viewer.locator(".prks-pdf-map__strip").bounding_box()
        (page.mouse.click if click else page.mouse.move)(box["x"] + box["width"] / 2, box["y"] + box["height"] * share)

    def test_the_map_shows_the_book_and_leads_there_and_back(self):
        server, page = self._start(seed_fn=seed_mapped_book_library)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-map__mark").nth(1).wait_for()
        viewer.locator(".prks-pdf-map__chapter").nth(2).wait_for()
        chapters = self._map_shares(viewer, ".prks-pdf-map__chapter")
        for got, want in zip(chapters, ((0, 0.25), (0.25, 0.75), (0.75, 1)), strict=True):
            self.assertAlmostEqual(got[0], want[0], delta=0.006)
            self.assertAlmostEqual(got[1], want[1], delta=0.006)
        marks = self._map_shares(viewer, ".prks-pdf-map__mark")
        for (top, _bottom), want in zip(marks, (20.5 / 40, 35.5 / 40), strict=True):
            self.assertAlmostEqual(top, want, delta=0.01)
        self.assertLess(self._map_shares(viewer, ".prks-pdf-map__view")[0][0], 0.01)
        # The strip stands beside the pages and never on them.
        self.assertTrue(viewer.evaluate("""(root) =>
            root.querySelector('.prks-pdf-viewport').getBoundingClientRect().right
                <= root.querySelector('.prks-pdf-map__strip').getBoundingClientRect().left"""))
        self.assertEqual(viewer.locator(".prks-pdf-map").get_attribute("aria-hidden"), "true")

        card = viewer.locator(".prks-pdf-map__card")
        self._point_at(page, viewer, marks[0][0] + 0.002)
        card.filter(has_text="Sentence of page").wait_for()
        self.assertEqual(card.inner_text().split("\n"), ["Second part", "Page 21", "Sentence of page"])
        self._point_at(page, viewer, 0.91)
        card.filter(has_text="Third part").filter(has_text="Page 37").wait_for()

        self._point_at(page, viewer, marks[0][0] + 0.002, click=True)
        self._wait_page(viewer, 21)
        page.wait_for_function(
            "(root) => Math.abs(parseFloat(root.querySelector('.prks-pdf-map__view').style.top) - 50) < 3",
            arg=viewer.element_handle(),
        )
        self.assertTrue(viewer.locator(".prks-pdf-viewport").evaluate("(el) => el === document.activeElement"))
        viewer.locator(".prks-pdf-back button").click()
        self._wait_page(viewer, 1)
        self._point_at(page, viewer, 0.91, click=True)
        self._wait_page(viewer, 37)
        page.keyboard.press("Alt+ArrowLeft")
        self._wait_page(viewer, 1)

    def test_a_text_selection_that_ends_on_the_map_stays_a_selection(self):
        server, page = self._start(seed_fn=seed_mapped_book_library)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-map__mark").nth(1).wait_for()
        viewer.locator('.prks-pdf-toolbar [aria-label="Pointer"]').click()
        sheet = viewer.locator(".prks-pdf-page").first.bounding_box()
        strip = viewer.locator(".prks-pdf-map__strip").bounding_box()
        y = sheet["y"] + sheet["height"] * (392 / 842)
        page.mouse.move(sheet["x"] + sheet["width"] * (74 / 595), y)
        page.mouse.down()
        page.mouse.move(strip["x"] + strip["width"] / 2, y, steps=12)
        page.mouse.up()
        viewer.locator(".prks-pdf-selection-popup").wait_for()
        self.assertEqual(self._current_page(viewer), 1)

    def test_a_mark_of_the_map_shows_its_text_on_an_enlarged_page(self):
        server, page = self._start(seed_fn=seed_mapped_book_library)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-map__mark").nth(1).wait_for()
        # The middle of the marked text, in the 595 points of its page.
        text_in_view = """(root) => {
            const view = root.querySelector('.prks-pdf-viewport').getBoundingClientRect();
            const page = root.querySelector('.prks-pdf-page')?.getBoundingClientRect();
            const x = page ? page.left + page.width * (119 / 595) : -1;
            return x > view.left && x < view.right;
        }"""
        viewer.evaluate(_pdf_js("(pdf.viewer.setZoom(3), true)"))
        viewer.evaluate(_pdf_js("(pdf.viewer.scrollBy(5000, 0), true)"))
        page.wait_for_function(f"(root) => !({text_in_view})(root)", arg=viewer.element_handle())
        self._point_at(page, viewer, self._map_shares(viewer, ".prks-pdf-map__mark")[0][0] + 0.002, click=True)
        self._wait_page(viewer, 21)
        page.wait_for_function(text_in_view, arg=viewer.element_handle())

    def test_the_map_shows_the_results_while_find_is_open(self):
        server, page = self._start(seed_fn=seed_mapped_book_library)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        viewer.locator(".prks-pdf-map__mark").nth(1).wait_for()
        results = viewer.locator(".prks-pdf-map__result")
        self.assertEqual(results.count(), 0)
        viewer.locator('.prks-pdf-toolbar [aria-label="Find in document"]').click()
        viewer.locator('[data-prks-role="pdf-search-query"]').fill("wombat")
        viewer.locator(".prks-pdf-search__count").filter(has_text="1 of 2").wait_for()
        results.nth(1).wait_for()
        shares = self._map_shares(viewer, ".prks-pdf-map__result")
        self.assertAlmostEqual(shares[0][0], 5.5 / 40, delta=0.01)
        self.assertAlmostEqual(shares[1][0], 25.5 / 40, delta=0.01)
        self._point_at(page, viewer, shares[1][0], click=True)
        self._wait_page(viewer, 26)
        viewer.locator(".prks-pdf-search__count").filter(has_text="2 of 2").wait_for()
        self.assertEqual(results.nth(1).get_attribute("data-prks-current"), "true")
        viewer.locator('.prks-pdf-search [aria-label="Close find"]').click()
        results.first.wait_for(state="detached")
        self.assertEqual(viewer.locator(".prks-pdf-map__mark").count(), 2)

    def test_the_map_can_be_switched_off_and_is_only_in_long_files_on_large_screens(self):
        server, page = self._start(seed_fn=seed_mapped_book_library)
        self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        viewer = page.locator(_VIEWER)
        strip = viewer.locator(".prks-pdf-map__strip")
        toggle = viewer.locator('[data-prks-role="pdf-map-toggle"]')
        more = viewer.locator(".prks-pdf-toolbar__more > button")
        strip.wait_for()
        with_map = viewer.locator(".prks-pdf-viewport").evaluate("(el) => el.clientWidth")
        more.click()
        self.assertEqual(toggle.get_attribute("aria-pressed"), "true")
        toggle.click()
        strip.wait_for(state="detached")
        self.assertEqual(viewer.locator(".prks-pdf-viewport").evaluate("(el) => el.clientWidth"), with_map + 26)

        page.reload()
        _wait_pdf_viewer(page)
        more.click()
        self.assertEqual(toggle.get_attribute("aria-pressed"), "false")
        self.assertEqual(strip.count(), 0)
        toggle.click()
        strip.wait_for()

        page.set_viewport_size({"width": 390, "height": 844})
        strip.wait_for(state="detached")
        more.click()
        viewer.locator('[data-prks-role="pdf-select-sentences"]').wait_for()
        self.assertEqual(toggle.count(), 0)
        page.keyboard.press("Escape")
        page.set_viewport_size({"width": 844, "height": 390})
        self.assertEqual(strip.count(), 0)
        page.set_viewport_size({"width": 1400, "height": 900})
        strip.wait_for()

        self._open_work(page, server.ids["work_a"], WORK_A_TITLE)
        more.click()
        viewer.locator('[data-prks-role="pdf-select-sentences"]').wait_for()
        self.assertEqual((strip.count(), toggle.count()), (0, 0))


if __name__ == "__main__":
    unittest.main()
