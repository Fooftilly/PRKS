"""PDF page labels in a real browser: the reader's page box, the outline and the numbering editor (#446)."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import PAGE_LABELS, WORK_A_TITLE, WORK_B_TITLE, seed_page_labels_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.pdf_readiness import _wait_pdf_viewer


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
_INPUT = ".prks-pdf-toolbar__page-input"
_POSITION = ".prks-pdf-toolbar__page-total"
_OPENER = "button.prks-pdf-toolbar__page-position"
_MENU = ".prks-pdf-toolbar__page-menu"
_DIALOG = "#page-labels-modal"

_STATE = """async (id) => {
    const answer = await fetch('/api/works/' + encodeURIComponent(id) + '/page-labels');
    return answer.json();
}"""

_SAVE = """async ([id, ranges]) => {
    const path = '/api/works/' + encodeURIComponent(id) + '/page-labels';
    const held = await (await fetch(path)).json();
    const answer = await prksRequest(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            base_revision: held.revision, base_document_version: held.document_version, ranges,
        }),
    });
    return answer.status;
}"""


class PdfPageLabelTests(unittest.TestCase):
    def _start(self):
        server = AppServer(seed_fn=seed_page_labels_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.set_viewport_size({"width": 2000, "height": 900})
        return server, page

    def _open_work(self, page, work_id, title):
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", work_id)
        page.wait_for_function("t => document.body.innerText.indexOf(t) !== -1", arg=title)
        _wait_pdf_viewer(page)
        return page.locator(_VIEWER)

    def _wait_box(self, viewer, label, position):
        """The page box shows ``label`` and the PDF position ``position``."""
        viewer.page.wait_for_function(
            """([root, label, position]) => {
                const input = root.querySelector('%s');
                const total = root.querySelector('%s');
                return !!input && !!total && document.activeElement !== input
                    && input.value === label && total.textContent === position;
            }""" % (_INPUT, _POSITION),
            arg=[viewer.element_handle(), label, position],
        )

    def _wait_written(self, page, work_id):
        wait_for_async(
            page, "async (id) => (await (" + _STATE + ")(id)).pdf_current === true", arg=work_id,
            message="PRKS did not write the page labels into the stored PDF",
        )

    def _type(self, viewer, text):
        box = viewer.locator(_INPUT)
        box.click()
        box.fill(text)
        box.press("Enter")

    def test_reader_shows_the_pdf_labels_and_goes_to_a_label_or_a_position(self):
        server, page = self._start()
        viewer = self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        box = viewer.locator(_INPUT)
        self._wait_box(viewer, "i", "PDF 1 / 5")
        self.assertEqual(box.get_attribute("aria-label"), "Page label")
        self.assertEqual(viewer.locator(_POSITION).inner_text(), "PDF 1 / 5")

        self._type(viewer, "2")
        self._wait_box(viewer, "2", "PDF 4 / 5")
        # A number is a label; # names the position.
        self._type(viewer, "#2")
        self._wait_box(viewer, "ii", "PDF 2 / 5")

        self._type(viewer, "1")
        choices = viewer.get_by_role("menu", name="Pages").get_by_role("menuitem")
        choices.first.wait_for(state="visible")
        self.assertEqual(choices.all_inner_texts(), ["1 · PDF page 3", "1 · PDF page 5"])
        box.press("ArrowDown")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        self._wait_box(viewer, "1", "PDF 5 / 5")
        self.assertEqual(viewer.locator(_MENU).count(), 0)

        self._type(viewer, "xiv")
        missing = viewer.locator(_MENU + '[role="status"]')
        missing.wait_for(state="visible")
        self.assertIn("No page has the label “xiv”", missing.inner_text())
        self.assertEqual(box.get_attribute("aria-invalid"), "true")
        box.press("Escape")
        self._wait_box(viewer, "1", "PDF 5 / 5")

        # No page has the label 4: the number does not go to PDF page 4.
        self._type(viewer, "4")
        missing.wait_for(state="visible")
        self.assertIn("No page has the label “4”", missing.inner_text())
        box.press("Escape")
        self._wait_box(viewer, "1", "PDF 5 / 5")

        viewer.locator('.prks-pdf-toolbar [aria-label="Outline"]').click()
        panel = viewer.locator('[data-prks-role="pdf-outline"]')
        panel.wait_for(state="visible")
        pages = panel.locator('[role="treeitem"][aria-level="1"] > .prks-pdf-outline__row .prks-pdf-outline__page')
        pages.first.wait_for(state="visible")
        self.assertEqual(pages.all_inner_texts(), [PAGE_LABELS[0], PAGE_LABELS[4]])
        self.assertEqual(pages.first.get_attribute("aria-label"), "page i, PDF page 1")

    def test_a_label_that_reads_as_a_position_asks_which_page(self):
        server, page = self._start()
        work_id = server.ids["work_a"]
        # PDF page 1 has the label #2 and PDF page 2 has the label #3.
        marks = [{"page_index": 0, "style": "decimal", "prefix": "#", "first_number": 2}]
        self.assertEqual(page.evaluate(_SAVE, [work_id, marks]), 200)
        self._wait_written(page, work_id)
        viewer = self._open_work(page, work_id, WORK_A_TITLE)
        box = viewer.locator(_INPUT)
        self._wait_box(viewer, "#2", "PDF 1 / 2")

        box.click()
        page.wait_for_function("(el) => document.activeElement === el", arg=box.element_handle())
        viewer.locator(".prks-pdf-toolbar__title").click()
        page.wait_for_function("(el) => document.activeElement !== el", arg=box.element_handle())
        self._wait_box(viewer, "#2", "PDF 1 / 2")

        self._type(viewer, "#2")
        choices = viewer.locator(_MENU + ' [role="menuitem"]')
        choices.first.wait_for(state="visible")
        self.assertEqual(choices.all_inner_texts(), ["#2 · PDF page 1", "#3 · PDF page 2"])
        choices.nth(1).click()
        self._wait_box(viewer, "#3", "PDF 2 / 2")

        self._type(viewer, "#3")
        self._wait_box(viewer, "#3", "PDF 2 / 2")
        self.assertEqual(viewer.locator(_MENU).count(), 0)

    def test_labels_that_arrive_while_the_page_box_has_focus_do_not_move_an_untouched_box(self):
        server, page = self._start()
        held = []

        def hold(route):
            held.append(route)

        page.route("**/api/works/*/page-labels", hold)
        viewer = self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        box = viewer.locator(_INPUT)
        self._wait_box(viewer, "1", "5")
        self._type(viewer, "2")
        self._wait_box(viewer, "2", "5")
        box.click()
        page.wait_for_function("(el) => document.activeElement === el", arg=box.element_handle())
        for route in held:
            route.continue_()
        page.unroute("**/api/works/*/page-labels", hold)
        # The labels are here: 2 is now the label of PDF page 4.
        page.wait_for_function(
            "(root) => root.querySelector('%s').textContent === 'PDF 2 / 5'" % _POSITION,
            arg=viewer.element_handle(),
        )
        viewer.locator(".prks-pdf-toolbar__title").click()
        self._wait_box(viewer, "ii", "PDF 2 / 5")

    def test_a_reader_beside_the_notes_fits_its_toolbar_and_opens_page_numbering(self):
        server, page = self._start()
        page.set_viewport_size({"width": 1400, "height": 900})
        for work, title in (("work_a", WORK_A_TITLE), ("work_b", WORK_B_TITLE)):
            with self.subTest(work=work):
                # The default Notes width follows the workspace; pin it so the reader lands in this band.
                page.evaluate("id => localStorage.setItem('prks.workNotesSideWidth.' + id, '280')", server.ids[work])
                viewer = self._open_work(page, server.ids[work], title)
                page.wait_for_function(
                    "(root) => { const box = root.querySelector('.prks-pdf-viewer');"
                    " return !!box && box.clientWidth > 520 && box.clientWidth <= 640; }",
                    arg=viewer.element_handle(),
                )
                if work == "work_a":
                    viewer.locator(".prks-pdf-toolbar__title").wait_for()
                else:
                    self._wait_box(viewer, "i", "PDF 1 / 5")
                    viewer.locator(".prks-pdf-toolbar__page-wide").first.wait_for(state="hidden")
                    self.assertEqual(viewer.evaluate(
                        "(root) => getComputedStyle(root.querySelector('%s'), '::before').content" % _POSITION
                    ), '"#"')
                self.assertTrue(viewer.evaluate(
                    "(root) => { const bar = root.querySelector('.prks-pdf-toolbar');"
                    " return bar.scrollWidth <= bar.clientWidth; }"
                ))
                opener = viewer.locator(_OPENER)
                opener.click()
                page.wait_for_selector(_DIALOG + '[data-prks-dialog-ready="true"]')
                page.keyboard.press("Escape")
                page.locator(_DIALOG).wait_for(state="hidden")
                page.wait_for_function("(el) => document.activeElement === el", arg=opener.element_handle())

    def test_a_phone_shows_every_toolbar_control(self):
        # parity: phone-toolbar
        server, page = self._start()
        for width in (390, 320):
            with self.subTest(width=width):
                page.set_viewport_size({"width": width, "height": 844})
                viewer = self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
                self._wait_box(viewer, "i", "PDF 1 / 5")
                # A reader opens in preview mode, whose toolbar has other controls.
                viewer.get_by_role("button", name="More tools").wait_for()
                cut = viewer.locator(".prks-pdf-toolbar").evaluate("""bar => {
                    const box = bar.getBoundingClientRect();
                    return [...bar.querySelectorAll('button, input')].filter(el => {
                        const r = el.getBoundingClientRect();
                        return r.width && (r.left < box.left - 1 || r.right > Math.min(box.right, innerWidth) + 1
                            || r.top < box.top - 1 || r.bottom > box.bottom + 1);
                    }).map(el => el.getAttribute('aria-label'));
                }""")
                self.assertEqual(cut, [])
                viewer.get_by_role("button", name="More tools").click()
                viewer.locator('.prks-pdf-toolbar__menu [aria-label="Highlight"]').wait_for()
                page.keyboard.press("Escape")

    def test_a_phone_shows_the_title_beside_back_and_one_toolbar_row(self):
        # parity: phone-toolbar
        server, page = self._start()
        page.set_viewport_size({"width": 1280, "height": 844})
        viewer = self._open_work(page, server.ids["work_b"], WORK_B_TITLE)
        self._wait_box(viewer, "i", "PDF 1 / 5")
        above = page.locator(".prks-nav-back-row--work .prks-nav-back-row__title")
        inside = viewer.locator(".prks-pdf-toolbar__title")
        self.assertEqual((above.is_visible(), inside.is_visible()), (False, True))

        for width in (390, 360, 340):
            with self.subTest(width=width):
                page.set_viewport_size({"width": width, "height": 844})
                above.wait_for()
                # A reader opens in preview mode, whose toolbar has other controls.
                viewer.get_by_role("button", name="More tools").wait_for()
                self.assertEqual((above.inner_text(), inside.is_visible()), (WORK_B_TITLE, False))
                controls = viewer.locator(".prks-pdf-toolbar").evaluate(
                    "bar => [...bar.querySelectorAll('button, input')].filter(el => el.offsetParent)"
                    ".map(el => [el.getAttribute('aria-label'), el.getBoundingClientRect().top])"
                )
                self.assertEqual(len({top for _label, top in controls}), 1, controls)

        zoom = viewer.locator(".prks-pdf-toolbar__zoom")
        percent = "() => parseInt(document.querySelector('%s .prks-pdf-toolbar__zoom-pct').textContent, 10)" % _VIEWER
        start = page.evaluate(percent)
        zoom.click()
        viewer.get_by_role("menuitem", name="Zoom in").click()
        page.wait_for_function("before => (%s)() > before" % percent, arg=start)
        larger = page.evaluate(percent)
        viewer.get_by_role("menuitem", name="Zoom out").click()
        page.wait_for_function("before => (%s)() < before" % percent, arg=larger)
        page.keyboard.press("Escape")

        viewer.get_by_role("button", name="More tools").click()
        self.assertEqual(
            viewer.locator(".prks-pdf-toolbar__menu button").all_inner_texts(),
            ["Previous page", "Next page", "Pointer", "Pan", "Highlight", "Underline", "Undo", "Redo", "Download PDF",
             "Select by sentence"],
        )
        previous = viewer.get_by_role("button", name="Previous page")
        self.assertTrue(previous.is_disabled())
        viewer.get_by_role("button", name="Next page").click()
        self._wait_box(viewer, "ii", "PDF 2 / 5")
        previous.click()
        self._wait_box(viewer, "i", "PDF 1 / 5")

    def test_editor_numbers_from_the_current_page_and_writes_the_pdf(self):
        server, page = self._start()
        work_id = server.ids["work_a"]
        viewer = self._open_work(page, work_id, WORK_A_TITLE)
        box = viewer.locator(_INPUT)
        self._wait_box(viewer, "1", "2")
        self.assertEqual(box.get_attribute("aria-label"), "Page number")

        self._type(viewer, "2")
        self._wait_box(viewer, "2", "2")
        opener = viewer.locator(_OPENER)
        opener.click()
        dialog = page.locator(_DIALOG)
        page.wait_for_selector(_DIALOG + '[data-prks-dialog-ready="true"]')
        self.assertIn("PDF page 2 of 2", dialog.locator('[data-prks-role="page-labels-here"]').inner_text())
        self.assertEqual(dialog.locator('[data-prks-role="page-labels-ranges"]').count(), 0)

        # Return by keyboard so the focus ring is painted even after a pointer open.
        number_here = dialog.locator("#page-labels-number-here-btn")
        number_here.press("Tab")
        page.keyboard.press("Shift+Tab")
        self.assertTrue(number_here.evaluate("""button => {
            const style = getComputedStyle(button);
            if (!button.matches(':focus-visible') || !parseFloat(style.outlineWidth)) return false;
            const left = button.getBoundingClientRect().left
                - parseFloat(style.outlineWidth) - parseFloat(style.outlineOffset);
            for (let parent = button.parentElement; parent; parent = parent.parentElement) {
                if (getComputedStyle(parent).overflowX !== 'visible'
                    && left < parent.getBoundingClientRect().left + parent.clientLeft) return false;
            }
            return true;
        }"""), "The first action needs a visible, unclipped left focus ring")
        number_here.click()
        preview = dialog.locator('[data-prks-role="page-labels-preview"] > li')
        page.wait_for_function(
            "(root) => root.querySelectorAll('[data-prks-role=page-labels-preview] > li').length === 2",
            arg=dialog.element_handle(),
        )
        self.assertEqual(preview.all_inner_texts(), ["PDF page 1: no label", "PDF page 2: 1"])
        self.assertEqual(dialog.locator("input[type=checkbox]").count(), 0)
        dialog.locator("#page-labels-save-btn").click()
        dialog.wait_for(state="hidden")

        self._wait_box(viewer, "1", "PDF 2 / 2")
        self.assertEqual(box.get_attribute("aria-label"), "Page label")
        page.wait_for_function("(el) => document.activeElement === el", arg=opener.element_handle())
        self._type(viewer, "#1")
        self._wait_box(viewer, "", "PDF 1 / 2")

        saved = page.evaluate(_STATE, work_id)
        self.assertEqual((saved["source"], saved["revision"]), ("custom", 1))
        self.assertEqual(saved["ranges"], [{"page_index": 1, "style": "decimal", "prefix": "", "first_number": 1}])
        # The job that writes the labels into the stored PDF finishes on its own.
        self._wait_written(page, work_id)

        # A reload reads the labels from PRKS again.
        page.reload()
        viewer = self._open_work(page, work_id, WORK_A_TITLE)
        self._type(viewer, "1")
        self._wait_box(viewer, "1", "PDF 2 / 2")
