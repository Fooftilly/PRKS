"""Passages in a real browser: capture from a text selection, the Work panel list, offline and reload (#50)."""
from __future__ import annotations

import base64
import os
import unittest

from tests.e2e import test_offline as o
from tests.e2e.fixtures import (
    READING_FIRST,
    READING_SECOND,
    READING_VERSE,
    WORK_A_TITLE,
    WORK_B_TITLE,
    mixed_pages_words,
    reading_text_end,
    seed_library,
    seed_mixed_pages_library,
    seed_reading_text_library,
)
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.pdf_readiness import _wait_pdf_viewer
from tests.e2e.test_app import _open_details_drawer_if_tiled, _pdf_selection_geometry, _wait_pdf_materialized


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


_CARD = "[data-prks-work-passages]"
_ROW = _CARD + ' [data-prks-role="work-passage"]'
_PASSAGE_SOURCE_READ = "() => { const pdf = prksGetFocusedTabContext().getResource('pdf'); return !!(pdf && pdf.passageSource); }"

_SERVER_ROWS = """async (id) => {
    const answer = await fetch('/api/works/' + encodeURIComponent(id) + '/passages');
    return answer.ok ? answer.json() : null;
}"""

# Moves a point of a page, given as parts of the shown page, toward the middle of the viewport;
# answers its viewport coordinates once it is well inside.
_SHOW_POINT = """([index, fx, fy]) => {
    const viewer = document.querySelector('[data-prks-role="pdf-viewer"]');
    const pageEl = viewer.querySelector('.prks-pdf-page[data-prks-page-index="' + index + '"]');
    const vp = viewer.querySelector('.prks-pdf-viewport');
    if (!vp) return null;
    const vr = vp.getBoundingClientRect();
    let deltaY;
    if (pageEl) {
        const hr = pageEl.getBoundingClientRect();
        const y = hr.top + hr.height * fy;
        if (y > vr.top + vr.height * 0.25 && y < vr.bottom - vr.height * 0.25) {
            return { x: hr.left + hr.width * fx, y };
        }
        deltaY = y - (vr.top + vr.height / 2);
    } else {
        const shown = [...viewer.querySelectorAll('.prks-pdf-page')].map(el => Number(el.dataset.prksPageIndex));
        deltaY = shown.length && Math.max(...shown) < index ? vr.height : -vr.height;
    }
    viewer.querySelector('.prks-pdf-stage-view').dispatchEvent(new WheelEvent('wheel', {
        deltaY, bubbles: true, cancelable: true,
        clientX: vr.left + vr.width / 2, clientY: vr.top + vr.height / 2,
    }));
    return null;
}"""

# The engine gets no message, and so gives no answer, until `__release()`.
_HOLD_ENGINE = """() => {
    const post = Worker.prototype.postMessage;
    const held = [];
    Worker.prototype.postMessage = function (...message) { held.push(() => post.apply(this, message)); };
    window.__held = held;
    window.__release = () => { Worker.prototype.postMessage = post; held.splice(0).forEach((send) => send()); };
}"""

# Viewport coordinates of a point of a page, given as parts of the shown page.
_POINT = """([index, fx, fy]) => {
    const pageEl = document.querySelector('[data-prks-role="pdf-viewer"] .prks-pdf-page[data-prks-page-index="' + index + '"]');
    const hr = pageEl.getBoundingClientRect();
    return { x: hr.left + hr.width * fx, y: hr.top + hr.height * fy };
}"""

_MANAGED_BYTES = """async (workId) => {
    const work = await fetch('/api/works/' + workId, { cache: 'no-store' }).then(r => r.json());
    const res = await fetch(work.file_path, { cache: 'no-store' });
    const bytes = new Uint8Array(await res.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(text);
}"""


def _centre(box):
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


def _inside(point, rects):
    return any(r[0] <= point[0] <= r[2] and r[1] <= point[1] <= r[3] for r in rects)


_WAITING = """() => prksSync.store.listOperations().then(rows =>
    rows.filter(r => r.entity_type === 'passage' && r.status !== 'acknowledged').length)"""


_NOTE = "() => prksGetFocusedTabContext().getResource('workNotes').editor.value()"

# The first Passage of page 1 is in view, below the top of the pages.
_FIRST_PASSAGE_SHOWN = """() => {
    const area = document.querySelector('.prks-pdf-viewport').getBoundingClientRect();
    const page = document.querySelector('.prks-pdf-page');
    const viewer = prksGetFocusedTabContext()?.getResource('pdf')?.viewer;
    if (!page || !viewer || viewer.getCurrentPage() !== 1) return false;
    const box = page.getBoundingClientRect();
    return box.bottom > area.top && box.top < area.bottom;
}"""

# The reader went to a place low on page 1: that place is in view and the top of the page is not.
_LOW_PLACE_SHOWN = """(fy) => {
    const area = document.querySelector('.prks-pdf-viewport').getBoundingClientRect();
    const box = document.querySelector('.prks-pdf-page[data-prks-page-index="0"]')?.getBoundingClientRect();
    const at = box && box.top + box.height * fy;
    return !!box && box.top < area.top - 50 && at > area.top && at < area.bottom;
}"""


class PassageViewerTests(unittest.TestCase):
    def start(self, before_open=None, seed_fn=seed_library, title=WORK_A_TITLE):
        server = AppServer(seed_fn=seed_fn)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers="allow")
        self.addCleanup(context.close)
        # A route handler still running when the context closes fails in the next module's setup.
        self.addCleanup(lambda: page.unroute_all(behavior="ignoreErrors"))
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        if before_open is not None:
            before_open(page)
            o._open_work_from_home(page, title)
            _wait_pdf_viewer(page)
            return server, page, context
        o._open_work_from_home(page, title)
        _wait_pdf_viewer(page)
        _open_details_drawer_if_tiled(page)
        page.locator(_CARD).wait_for()
        # A capture names the document the reader shows.
        page.wait_for_function(_PASSAGE_SOURCE_READ)
        return server, page, context

    def capture(self, page, action="Save as Passage", keyboard=False):
        """Real mouse text selection, then `action` in the selection menu."""
        pointer = page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]')
        pointer.click()
        geo = _pdf_selection_geometry(page)
        page.mouse.move(geo["sx"], geo["sy"])
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"], steps=12)
        page.mouse.up()
        save = page.locator(".prks-pdf-selection-popup [aria-label='%s']" % action)
        save.wait_for(state="visible", timeout=8000)
        if keyboard:
            save.focus()
            page.keyboard.press("Enter")
        else:
            save.click()

    def preview(self, page):
        page.locator(".work-notes-pane .CodeMirror").click()
        page.keyboard.press("F9")

    def show_point(self, page, index, fx, fy):
        """Bring a point of a page well inside the viewport and give its viewport coordinates."""
        handle = page.wait_for_function(_SHOW_POINT, arg=[index, fx, fy], timeout=8000, polling=150)
        return handle.json_value()

    def drag(self, start, end):
        self.page.mouse.move(start["x"], start["y"])
        self.page.mouse.down()
        self.page.mouse.move(end["x"], end["y"], steps=12)
        self.page.mouse.up()

    def settled(self, page):
        wait_for_async(page, "() => (" + _WAITING + ")().then(n => n === 0)", timeout=20000,
                       message="The Passage operations did not settle")

    def test_add_to_project_saves_the_capture_and_links_it_to_the_chosen_project(self):
        _server, page, _context = self.start()
        project_id = page.evaluate("""() => prksSync.store.createProject({ title: 'Late style' })
            .then(op => { prksSync.changed(); return op.entity_id; })""")
        self.capture(page, "Add to Project")
        picker = page.locator("#prks-research-picker")
        picker.get_by_text("Add the Passage to a Research Project").wait_for()
        self.assertTrue(picker.evaluate("""dialog => {
            const quote = dialog.querySelector('.prks-picker-context').getBoundingClientRect()
            const search = dialog.querySelector('input[type="search"]').getBoundingClientRect()
            return quote.height > 0 && quote.bottom <= search.top && Math.abs(quote.left - search.left) < 1
        }"""))
        search = picker.get_by_role("searchbox")
        status = picker.get_by_role("status")
        search.fill("zz no such project")
        self.assertTrue(status.text_content())
        self.assertEqual(status.text_content(), picker.locator(".prks-research-picker__list").text_content())
        search.fill("")
        self.assertEqual(status.text_content(), "")
        picker.locator(".prks-research-picker__item", has_text="Late style").click()
        page.locator(_ROW).wait_for()
        wait_for_async(page, """() => prksSync.store.listOperations()
            .then(rows => rows.every(r => r.status === 'acknowledged'))""", timeout=20000,
                       message="The capture and its link did not settle")
        detail = page.evaluate("""id => fetch('/api/projects/' + encodeURIComponent(id)).then(r => r.json())""",
                               project_id)
        self.assertEqual([(link["question_id"], link["role"], link["target"]["type"]) for link in detail["links"]],
                         [(None, "related", "passage")])
        self.assertEqual(detail["links"][0]["target"]["passage"]["work_title"], WORK_A_TITLE)

    def test_capture_rename_show_and_delete_a_passage(self):
        server, page, _context = self.start()
        work_id = server.ids["work_a"]
        self.assertIn("Select text in the PDF and choose Save as Passage.", page.locator(_CARD).inner_text())

        self.capture(page)
        row = page.locator(_ROW)
        row.wait_for()
        self.settled(page)
        stored = page.evaluate(_SERVER_ROWS, work_id)
        self.assertEqual(len(stored), 1)
        self.assertEqual(stored[0]["capture_method"], "pdf_text")
        self.assertTrue(stored[0]["quote"].strip())
        self.assertEqual(stored[0]["page_index_start"], 0)
        self.assertTrue(stored[0]["geometry"][0]["rects"])
        self.assertIn(stored[0]["quote"].split()[0], row.locator("blockquote").inner_text())
        page.wait_for_function("sel => !document.querySelector(sel).innerText.includes('Waiting to sync')", arg=_ROW)

        row.get_by_role("button", name="Edit the title of").click()
        field = row.locator("input")
        field.fill("On method")
        field.press("Enter")
        row.locator(".prks-work-passages__title", has_text="On method").wait_for()
        self.settled(page)
        self.assertEqual(page.evaluate(_SERVER_ROWS, work_id)[0]["title"], "On method")

        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        _open_details_drawer_if_tiled(page)
        row = page.locator(_ROW)
        row.locator(".prks-work-passages__title", has_text="On method").wait_for()
        page.wait_for_function(_PASSAGE_SOURCE_READ)
        # How the viewer scrolls to a page is its own behavior: here the jump must name the Passage's page.
        page.evaluate("""() => {
            const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
            const goToPage = viewer.goToPage;
            window.__passageJumps = [];
            viewer.goToPage = function (number) { window.__passageJumps.push(number); return goToPage.apply(this, arguments); };
        }""")
        row.get_by_role("button", name="Go to the page of On method").click()
        page.wait_for_function("() => window.__passageJumps.join() === '1'")
        self.assertNotIn("The reader does not show this file now.", page.locator(_CARD).inner_text())

        row.get_by_role("button", name="Delete On method").click()
        page.locator("#prks-modal-confirm-ok", has_text="Delete Passage").click()
        row.wait_for(state="detached")
        self.settled(page)
        self.assertEqual(page.evaluate(_SERVER_ROWS, work_id), [])

    def test_a_saved_passage_goes_into_the_note_and_its_link_leads_back(self):
        _server, page, context = self.start()
        page.locator(".work-notes-pane .CodeMirror").click()
        page.keyboard.press("Control+Home")
        before = page.evaluate(_NOTE)
        self.capture(page, keyboard=True)
        bar = page.locator(".prks-pdf-selection-popup")
        bar.get_by_role("status").get_by_text("Passage saved").wait_for()
        # The button that saved is gone; its place in the menu has the focus.
        page.wait_for_function("() => document.activeElement?.textContent === 'Insert in notes'")
        page.keyboard.press("Enter")
        page.wait_for_function("() => document.activeElement?.closest('.CodeMirror')")
        bar.get_by_role("status").get_by_text("Passage added to your notes").wait_for()
        after = page.evaluate(_NOTE)
        self.assertRegex(after, r"^> Hello[^\n]*\n>\n> \(\[\[passage:PS-[0-9A-F]{32}\|[^\]]*p\. 1\]\]\)\n\n")
        self.assertTrue(after.endswith(before))
        page.keyboard.press("Control+z")
        self.assertEqual(page.evaluate(_NOTE), before)
        page.keyboard.press("Control+Shift+z")
        self.assertEqual(page.evaluate(_NOTE), after)

        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.goToPage(2)")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').viewer.getCurrentPage() === 2")
        # The link answers without a connection too: this device holds the Passage.
        self.settled(page)
        context.set_offline(True)
        self.preview(page)
        page.locator(".work-notes-editor-wrap a[data-passage-id]:visible").first.click()
        page.wait_for_function(_FIRST_PASSAGE_SHOWN)
        context.set_offline(False)

        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.goToPage(2)")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').viewer.getCurrentPage() === 2")
        page.locator(".work-notes-editor-wrap a[data-passage-id]:visible").first.click(modifiers=["ControlOrMeta"])
        page.locator("#prks-workspace-tabs [role='tab']").nth(1).wait_for()
        self.assertEqual(page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.getCurrentPage()"), 2)

    def test_a_saved_passage_becomes_the_source_of_an_argument(self):
        server, page, context = self.start()
        page.evaluate("() => prksSync.store.createArgument({ name: 'Zombies' }).then(() => { prksSync.changed(); })")
        everything_sent = """() => prksSync.store.listOperations()
            .then(rows => rows.every(r => r.status === 'acknowledged'))"""
        self.capture(page, keyboard=True)
        page.wait_for_function("() => document.activeElement?.textContent === 'Insert in notes'")
        page.keyboard.press("Tab")
        page.keyboard.press("Enter")
        picker = page.locator("#prks-research-picker")
        picker.get_by_role("searchbox").fill("zomb")
        picker.locator(".prks-research-picker__default", has_text="Zombies").wait_for()
        page.keyboard.press("Enter")
        status = page.locator(".prks-pdf-selection-popup").get_by_role("status")
        status.get_by_text("Passage is now a source of “Zombies”").wait_for()
        page.wait_for_function("() => document.activeElement?.textContent === 'Insert in notes'")
        wait_for_async(page, everything_sent, timeout=20000, message="The first source did not reach the server")

        # Without a connection a new Argument takes a Passage that waits too.
        page.keyboard.press("Escape")
        context.set_offline(True)
        self.capture(page)
        page.get_by_role("button", name="Use in an argument").click()
        picker.get_by_role("searchbox").fill("Dualism")
        picker.get_by_role("button", name="Create Argument “Dualism”").click()
        status.get_by_text("Passage is now a source of “Dualism”").wait_for()
        page.evaluate("""() => prksSync.store.listOperations().then(rows => {
            prksNavigate('#/arguments/' + rows.find(r => r.payload.name === 'Dualism').entity_id);
        })""")
        source = page.locator('[data-prks-role="argument-source-passage"]')
        source.get_by_text("Hello").wait_for()
        context.set_offline(False)
        wait_for_async(page, everything_sent, timeout=20000, message="The capture and the source did not settle")
        page.reload()
        source.get_by_role("button", name="Go to the page of").click()
        page.wait_for_function("(id) => location.hash === '#/works/' + id", arg=server.ids["work_a"])
        _wait_pdf_viewer(page)

        # The deletion names the Argument, which keeps the file and its page.
        page.locator(_ROW).last.get_by_role("button", name="Delete").click()
        dialog = page.get_by_role("alertdialog")
        dialog.get_by_text("1 Argument or Stance quotes it").wait_for()
        dialog.get_by_role("button", name="Delete Passage").click()
        page.wait_for_function("() => document.querySelectorAll(%r).length === 1" % _ROW)
        self.settled(page)
        left = page.evaluate("""() => fetch('/api/arguments').then(r => r.json()).then(rows =>
            Object.fromEntries(rows.map(a => [a.name, a.sources.map(s => [s.pages, s.passage?.quote ?? null])])))""")
        self.assertEqual(sorted(len([1 for s in left[name] if s[1]]) for name in ("Dualism", "Zombies")), [0, 1])
        self.assertEqual([left[name][0][0] for name in ("Dualism", "Zombies")], ["1", "1"])

    def test_an_insert_opens_a_closed_column_on_the_note_and_not_on_the_comments(self):
        _server, page, _context = self.start()
        self.capture(page)
        page.get_by_role("button", name="Comments", exact=True).click()
        page.locator(".work-notes-pane[data-comments]").wait_for()
        page.locator("[data-prks-role='work-notes-collapse-btn']").click()
        page.locator(".work-workspace--notes-collapsed").wait_for()
        page.locator(".prks-pdf-selection-popup").get_by_role("button", name="Insert in notes").click()
        page.locator(".work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane:not([data-comments]) .CodeMirror").wait_for()

    def test_the_link_in_the_note_of_another_file_opens_the_passage(self):
        server, page, _context = self.start()
        page.locator('[data-prks-role="work-passage-region"]').click()
        page.locator('[data-prks-role="pdf-passage-region"]').first.wait_for()
        start = self.show_point(page, 0, 0.3, 0.7)
        page.mouse.move(start["x"], start["y"])
        page.mouse.down()
        page.mouse.move(start["x"] + 90, start["y"] + 25, steps=6)
        page.mouse.up()
        page.locator("textarea.prks-modal-prompt__input").fill("The greeting in the margin")
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(_ROW).wait_for()
        self.settled(page)
        passage_id = page.evaluate(_SERVER_ROWS, server.ids["work_a"])[0]["id"]
        o._open_work_from_home(page, WORK_B_TITLE)
        page.locator(".work-notes-pane .CodeMirror").click()
        page.keyboard.press("Control+End")
        page.keyboard.insert_text(" See [[passage:%s|the greeting]] and [[passage:PS-%s]]." % (passage_id, "0" * 32))
        self.preview(page)
        links = page.locator(".work-notes-editor-wrap a[data-passage-id]:visible")
        links.nth(1).click()
        alert = page.get_by_role("alertdialog")
        alert.get_by_text("Passage not found").wait_for()
        page.keyboard.press("Escape")
        alert.wait_for(state="detached")
        links.first.click()
        page.wait_for_function("(id) => location.hash === '#/works/' + id", arg=server.ids["work_a"])
        _wait_pdf_viewer(page)
        page.wait_for_function(_LOW_PLACE_SHOWN, arg=0.7)

    def test_a_passage_of_a_highlight_goes_to_the_end_of_an_untouched_note(self):
        _server, page, _context = self.start()
        self.capture(page, "Highlight")
        popup = page.locator('[data-prks-role="pdf-annotation-popup"]')
        popup.get_by_role("button", name="Save as Passage").click()
        popup.get_by_role("status").get_by_text("Passage saved").wait_for()
        before = page.evaluate(_NOTE)
        popup.get_by_role("button", name="Insert in notes").click()
        popup.get_by_role("status").get_by_text("Passage added at the end of your notes").wait_for()
        after = page.evaluate(_NOTE)
        self.assertTrue(after.startswith(before.rstrip("\n")))
        self.assertIn("> Hello", after[len(before.rstrip("\n")):])

    def test_a_passage_never_goes_into_a_code_sample(self):
        _server, page, _context = self.start()
        page.locator(".work-notes-pane .CodeMirror").click()
        page.keyboard.press("ControlOrMeta+End")
        page.keyboard.insert_text("\n\n```\nfirst\nsecond\n```\n\nAfter")
        for _ in range(4):
            page.keyboard.press("ArrowUp")
        self.capture(page)
        before = page.evaluate(_NOTE)
        page.locator(".prks-pdf-selection-popup").get_by_role("button", name="Insert in notes").click()
        page.locator(".prks-pdf-selection-popup").get_by_text("Passage added to your notes").wait_for()
        after = page.evaluate(_NOTE)
        self.assertIn("```\nfirst\nsecond\n```\n\n> Hello", after)
        self.assertTrue(after.endswith("\n\nAfter"))
        page.locator(".work-notes-pane .CodeMirror").click()
        page.keyboard.press("ControlOrMeta+z")
        self.assertEqual(page.evaluate(_NOTE), before)

    def test_the_reader_marks_a_passage_where_it_was_captured_until_it_is_deleted(self):
        server, page, _context = self.start()
        self.capture(page)
        mark = page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-passage-marker').first
        mark.wait_for()
        self.settled(page)
        stored = page.evaluate(_SERVER_ROWS, server.ids["work_a"])
        self.assertEqual(mark.get_attribute("data-prks-passage-id"), stored[0]["id"])

        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        _open_details_drawer_if_tiled(page)
        mark = page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-passage-marker').first
        mark.wait_for()
        # The reader can still scroll to its last position: compare parts of the page, not the screen.
        band = _pdf_selection_geometry(page)["band"]
        part = mark.evaluate("""mark => {
            const box = mark.getBoundingClientRect();
            const page = mark.parentElement.getBoundingClientRect();
            return { x0: (box.left - page.left) / page.width, x1: (box.right - page.left) / page.width,
                y0: (box.top - page.top) / page.height, y1: (box.bottom - page.top) / page.height };
        }""")
        self.assertLessEqual(part["y0"], band["fy"])
        self.assertGreaterEqual(part["y1"], band["fy"])
        self.assertLess(part["x0"], band["fx1"])
        self.assertGreater(part["x1"], band["fx0"])

        row = page.locator(_ROW)
        row.get_by_role("button", name="Delete the Passage").click()
        page.locator("#prks-modal-confirm-ok", has_text="Delete Passage").click()
        row.wait_for(state="detached")
        mark.wait_for(state="detached")

    def test_a_region_is_saved_with_typed_text_as_a_transcription(self):
        server, page, _context = self.start()
        page.locator('[data-prks-role="work-passage-region"]').click()
        page.get_by_text("Drag a rectangle on the page in the PDF.").wait_for()
        cover = page.locator('[data-prks-role="pdf-passage-region"]').first
        cover.wait_for()
        geo = _pdf_selection_geometry(page)
        page.mouse.move(geo["sx"], geo["sy"] - 12)
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"] + 12, steps=6)
        page.mouse.up()
        field = page.locator("textarea.prks-modal-prompt__input")
        field.wait_for()
        field.fill("Typed words of the region")
        page.locator("#prks-modal-confirm-ok").click()

        row = page.locator(_ROW)
        row.wait_for()
        self.settled(page)
        self.assertIn("Typed words of the region", row.locator("blockquote").inner_text())
        self.assertIn("Transcription", row.inner_text())
        stored = page.evaluate(_SERVER_ROWS, server.ids["work_a"])
        self.assertEqual([entry["capture_method"] for entry in stored], ["transcription"])
        self.assertEqual(stored[0]["quote"], "Typed words of the region")
        self.assertEqual(len(stored[0]["geometry"][0]["rects"]), 1)
        self.assertEqual(page.locator('[data-prks-role="pdf-passage-region"]').count(), 0)

    def test_escape_ends_a_region_without_a_capture(self):
        _server, page, _context = self.start()
        page.locator('[data-prks-role="work-passage-region"]').click()
        page.locator('[data-prks-role="pdf-passage-region"]').first.wait_for()
        page.keyboard.press("Escape")
        page.locator('[data-prks-role="pdf-passage-region"]').first.wait_for(state="detached")
        page.wait_for_function("sel => !document.querySelector(sel).innerText.includes('Drag a rectangle')", arg=_CARD)
        self.assertEqual(page.evaluate("(" + _WAITING + ")()"), 0)

    def test_a_region_started_from_notes_only_shows_the_pdf_and_takes_the_focus(self):
        _server, page, _context = self.start()
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        page.locator('[data-prks-role="work-passage-region"]').click()
        cover = page.locator('[data-prks-role="pdf-passage-region"]').first
        cover.wait_for()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(page.locator(".work-pdf-pane").evaluate("el => getComputedStyle(el).visibility"), "visible")
        self.assertTrue(page.evaluate(
            "() => !!document.activeElement.closest('[data-prks-role=\"pdf-viewer\"]')"),
            "the pick takes the focus into the reader")
        page.keyboard.press("Escape")
        cover.wait_for(state="detached")
        self.assertEqual(page.evaluate("(" + _WAITING + ")()"), 0)

    def test_a_region_pick_ends_from_the_card_and_leaves_escape_elsewhere_alone(self):
        _server, page, _context = self.start()
        page.locator('[data-prks-role="work-passage-region"]').click()
        cover = page.locator('[data-prks-role="pdf-passage-region"]').first
        cover.wait_for()
        self.assertTrue(page.evaluate(
            "() => !!document.activeElement.closest('[data-prks-role=\"pdf-viewer\"]')"),
            "the pick takes the focus into the reader")
        page.evaluate("() => document.activeElement.blur()")
        page.keyboard.press("Escape")
        self.assertGreater(page.locator('[data-prks-role="pdf-passage-region"]').count(), 0,
                           "Escape outside the reader leaves the pick")
        page.locator('[data-prks-role="work-passage-region-cancel"]').click()
        cover.wait_for(state="detached")
        page.wait_for_function("sel => !document.querySelector(sel).innerText.includes('Drag a rectangle')", arg=_CARD)
        self.assertEqual(page.evaluate("(" + _WAITING + ")()"), 0)

    def test_a_region_drag_cancelled_with_escape_does_not_start_the_next_pick(self):
        server, page, _context = self.start()
        page.locator('[data-prks-role="work-passage-region"]').click()
        cover = page.locator('[data-prks-role="pdf-passage-region"]').first
        cover.wait_for()
        box = cover.bounding_box()
        page.mouse.move(box["x"] + 4, box["y"] + 4)
        page.mouse.down()
        page.mouse.move(box["x"] + 40, box["y"] + 40, steps=3)
        page.keyboard.press("Escape")
        cover.wait_for(state="detached")
        page.mouse.up()

        page.locator('[data-prks-role="work-passage-region"]').click()
        cover.wait_for()
        geo = _pdf_selection_geometry(page)
        page.mouse.move(geo["sx"], geo["sy"] - 12)
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"] + 12, steps=6)
        page.mouse.up()
        field = page.locator("textarea.prks-modal-prompt__input")
        field.wait_for()
        field.fill("Words of the second pick")
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(_ROW).wait_for()
        self.settled(page)
        stored = page.evaluate(_SERVER_ROWS, server.ids["work_a"])
        rect = stored[0]["geometry"][0]["rects"][0]
        self.assertGreater(rect[1], 40, "the region starts where the second drag began, not at the cancelled one")

    def test_a_cancelled_region_drag_gives_no_region(self):
        _server, page, _context = self.start()
        page.locator('[data-prks-role="work-passage-region"]').click()
        cover = page.locator('[data-prks-role="pdf-passage-region"]').first
        cover.wait_for()
        geo = _pdf_selection_geometry(page)
        page.mouse.move(geo["sx"], geo["sy"] - 12)
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"] + 12, steps=6)
        box = page.locator(".prks-pdf-passage-region__box")
        box.wait_for()
        # A touch screen cancels a drag when a second finger lands or the browser takes the gesture.
        picking = page.evaluate(
            """async ([x, y]) => {
                window.dispatchEvent(new PointerEvent('pointercancel',
                    { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: x, clientY: y, bubbles: true }));
                for (let i = 0; i < 2; i += 1) await new Promise(requestAnimationFrame);
                return !!document.querySelector('[data-prks-role="pdf-passage-region"]');
            }""",
            [geo["ex"], geo["ey"] + 12],
        )
        self.assertTrue(picking, "the pick waits for a drag that ends with a release")
        box.wait_for(state="detached")
        page.mouse.up()
        self.assertEqual(page.locator("textarea.prks-modal-prompt__input").count(), 0)

        page.mouse.move(geo["sx"], geo["sy"] - 12)
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"] + 12, steps=6)
        page.mouse.up()
        page.locator("textarea.prks-modal-prompt__input").wait_for()

    def test_a_region_drag_starts_over_the_selection_menu(self):
        _server, page, _context = self.start()
        page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]').click()
        geo = _pdf_selection_geometry(page)
        page.mouse.move(geo["sx"], geo["sy"])
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"], steps=12)
        page.mouse.up()
        menu = page.locator(".prks-pdf-selection-popup")
        menu.wait_for(state="visible", timeout=8000)

        page.locator('[data-prks-role="work-passage-region"]').click()
        page.locator('[data-prks-role="pdf-passage-region"]').first.wait_for()
        menu.wait_for(state="visible")
        box = menu.bounding_box()
        self.assertTrue(page.evaluate(
            "([x, y]) => !!document.elementFromPoint(x, y).closest('[data-prks-role=\"pdf-passage-region\"]')",
            [box["x"] + box["width"] / 2, box["y"] + box["height"] / 2]),
            "the picker takes the pointer over the selection menu")
        page.mouse.move(box["x"] + 2, box["y"] + 2)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] - 2, box["y"] + box["height"] + 30, steps=6)
        page.mouse.up()
        page.locator("textarea.prks-modal-prompt__input").wait_for()

    def test_a_capture_is_refused_when_the_file_changed_after_the_reader_loaded_it(self):
        # Another upload lands between the reader's bytes and its read of the document:
        # the answer then describes bytes that the reader does not show.
        answers = []

        def other_bytes(route):
            answer = route.fetch()
            body = answer.json()
            body["content_url"] = body["content_url"].split("?v=")[0] + "?v=" + "0" * 16
            answers.append(body)
            route.fulfill(response=answer, json=body)

        _server, page, _context = self.start(
            lambda page: page.route("**/api/assets/*/pages", other_bytes))
        page.wait_for_function(
            "() => performance.getEntriesByType('resource').some(e => /\\/api\\/assets\\/[^/]+\\/pages/.test(e.name))",
            timeout=10000)
        self.assertTrue(answers, "the reader never read the document")
        # The reader's own read settles before this second one does.
        page.evaluate("id => prksReadAssetPages(id).then(() => new Promise(done => setTimeout(done, 0)))",
                      answers[0]["asset_id"])

        self.capture(page)
        page.get_by_text("PRKS has not read this file yet.").wait_for()
        self.assertEqual(page.evaluate("(" + _WAITING + ")()"), 0)

    def test_a_capture_the_server_refuses_keeps_its_text_until_it_is_discarded(self):
        # The capture names a document that the server does not hold for this file.
        def other_document(route):
            answer = route.fetch()
            body = answer.json()
            body["document_version"] = "0" * len(body["document_version"])
            route.fulfill(response=answer, json=body)

        server, page, _context = self.start(
            lambda page: page.route("**/api/assets/*/pages", other_document))
        # A capture before the reader read its document names none, so the server never answers it.
        page.wait_for_function(_PASSAGE_SOURCE_READ)
        self.capture(page)
        refused = page.locator('[data-prks-role="work-passage-refused"]')
        refused.wait_for()
        self.assertIn("The file changed before the server recorded this capture", refused.inner_text())
        self.assertTrue(refused.locator("blockquote").inner_text().strip())
        self.assertEqual(page.locator(_ROW).count(), 0)
        self.assertEqual(page.evaluate(_SERVER_ROWS, server.ids["work_a"]), [])

        refused.locator('[data-prks-role="work-passage-refused-discard"]').click()
        page.get_by_role("button", name="Discard capture").click()
        refused.wait_for(state="detached")
        self.assertEqual(page.evaluate("(" + _WAITING + ")()"), 0)

    def test_a_capture_made_again_corrects_the_first_and_keeps_it(self):
        server, page, _context = self.start()
        self.capture(page)
        first = page.locator(_ROW)
        first.wait_for()
        self.settled(page)

        first.get_by_role("button", name="Capture the Passage").click()
        page.get_by_text("Select the right text in the PDF and choose Save as Passage.").wait_for()
        self.capture(page)
        page.wait_for_function("sel => document.querySelectorAll(sel).length === 2", arg=_ROW)
        self.settled(page)

        stored = page.evaluate(_SERVER_ROWS, server.ids["work_a"])
        self.assertEqual(len(stored), 2)
        earlier = next(entry for entry in stored if entry["corrected_by"])
        later = next(entry for entry in stored if entry["corrects_passage_id"])
        self.assertEqual(later["corrects_passage_id"], earlier["id"])
        self.assertEqual(earlier["corrected_by"], [later["id"]])
        page.get_by_text("A later capture corrects this one").wait_for()
        page.get_by_text("Corrects an earlier capture").wait_for()
        self.assertEqual(page.get_by_text("Select the right text in the PDF").count(), 0)

    def test_chosen_project_links_move_to_the_correction(self):
        server, page, _context = self.start()
        self.capture(page)
        first = page.locator(_ROW).first
        first.wait_for()
        self.settled(page)
        wrong = page.evaluate(_SERVER_ROWS, server.ids["work_a"])[0]["id"]
        projects = page.evaluate("""async (passageId) => {
            const place = { title: '', quote: 'Wrong capture', work_id: '', work_title: '', asset_id: '',
                asset_state: 'active', source_sha256: null, source_state: 'current',
                page_index_start: 0, page_index_end: 0, page_label_start: '1', page_label_end: '1' };
            const ids = [];
            for (const title of ['Late style', 'Fragments']) {
                const id = (await prksSync.store.createProject({ title })).entity_id;
                await prksSync.store.createProjectLink(id, { target: { type: 'passage', id: passageId } },
                    { label: 'Wrong capture', passage: place });
                ids.push(id);
            }
            prksSync.changed();
            return ids;
        }""", wrong)
        first.get_by_role("button", name="Capture the Passage").click()
        self.capture(page)
        page.wait_for_function("sel => document.querySelectorAll(sel).length === 2", arg=_ROW)
        wait_for_async(page, """() => prksSync.store.listOperations()
            .then(rows => rows.every(r => r.status === 'acknowledged'))""", timeout=20000,
                       message="The captures and links did not settle")
        right = next(entry["id"] for entry in page.evaluate(_SERVER_ROWS, server.ids["work_a"])
                     if entry["corrects_passage_id"] == wrong)

        page.locator('[data-prks-role="work-passage-move-links"]').click()
        chooser = page.locator('[data-prks-role="work-passage-move"]')
        chooser.get_by_text("Choose the Research Project links that move to the correction").wait_for()
        chooser.get_by_label("Fragments").check()
        chooser.get_by_role("button", name="Move links").click()
        page.get_by_text("1 Research Project link moves to the correction.").wait_for()
        wait_for_async(page, """() => prksSync.store.listOperations()
            .then(rows => rows.every(r => r.status === 'acknowledged'))""", timeout=20000,
                       message="The move did not settle")
        targets = page.evaluate("""ids => Promise.all(ids.map(id => fetch('/api/projects/' + encodeURIComponent(id))
            .then(r => r.json()).then(detail => detail.links.map(link => link.target.id))))""", projects)
        self.assertEqual(targets, [[wrong], [right]])

    def test_a_highlight_is_saved_as_a_passage_that_names_it(self):
        server, page, _context = self.start()
        work_id = server.ids["work_a"]
        page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]').click()
        geo = _pdf_selection_geometry(page)
        page.mouse.move(geo["sx"], geo["sy"])
        page.mouse.down()
        page.mouse.move(geo["ex"], geo["ey"], steps=12)
        page.mouse.up()
        mark = page.locator(".prks-pdf-selection-popup [aria-label='Highlight']")
        mark.wait_for(state="visible", timeout=8000)
        mark.click()

        popup = page.locator('[data-prks-role="pdf-annotation-popup"]')
        popup.wait_for(state="visible", timeout=8000)
        annotation_id = popup.get_attribute("data-prks-annotation-id")
        popup.locator('[data-prks-role="pdf-annotation-popup-passage"]').click()

        row = page.locator(_ROW)
        row.wait_for()
        self.settled(page)
        stored = page.evaluate(_SERVER_ROWS, work_id)
        self.assertEqual(len(stored), 1)
        self.assertEqual(stored[0]["annotation_id"], annotation_id)
        self.assertEqual(stored[0]["capture_method"], "pdf_text")
        # The drag marks words 0..2 of the fixture: the quote is that text, not text near it.
        self.assertEqual(" ".join(stored[0]["quote"].split()), "Hello page one")
        self.assertTrue(popup.is_visible(), "saving a Passage keeps the comment popup")

    def test_a_passage_keeps_its_captured_label_and_names_the_label_the_page_shows_now(self):
        server, page, _context = self.start()
        work_id = server.ids["work_a"]
        self.capture(page)
        row = page.locator(_ROW).first
        row.wait_for()
        self.settled(page)
        self.assertIn("PDF page 1", row.locator(".prks-work-passages__meta").inner_text())

        viewer = page.locator('[data-prks-role="pdf-viewer"]')
        viewer.locator("button.prks-pdf-toolbar__page-position").click()
        page.wait_for_selector('#page-labels-modal[data-prks-dialog-ready="true"]')
        dialog = page.locator("#page-labels-modal")
        dialog.locator("#page-labels-number-here-btn").click()
        dialog.locator('[id^="page-labels-page-"]').fill("1")
        dialog.locator('[id^="page-labels-first-"]').fill("7")
        dialog.locator("#page-labels-save-btn").click()
        dialog.wait_for(state="hidden")

        page.wait_for_function(
            "sel => document.querySelector(sel).innerText.includes('PDF page 1 · Now page 7')",
            arg=_ROW + " .prks-work-passages__meta")
        stored = page.evaluate(_SERVER_ROWS, work_id)
        self.assertEqual((stored[0]["page_label_start"], stored[0]["current_page_label_start"]), ("", "7"))

    def test_a_capture_made_offline_survives_a_reload_and_reaches_the_server(self):
        server, page, context = self.start()
        work_id = server.ids["work_a"]
        o._wait_entity_cached(page, "work", work_id)
        context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

        self.capture(page)
        row = page.locator(_ROW)
        row.wait_for()
        self.assertIn("Waiting to sync", row.inner_text())
        quote = row.locator("blockquote").inner_text()

        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        _open_details_drawer_if_tiled(page)
        row = page.locator(_ROW)
        row.wait_for()
        self.assertEqual(row.locator("blockquote").inner_text(), quote)
        self.assertIn("Waiting to sync", row.inner_text())

        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")
        self.settled(page)
        stored = page.evaluate(_SERVER_ROWS, work_id)
        self.assertEqual([entry["quote"] for entry in stored], [quote])
        page.wait_for_function("sel => !document.querySelector(sel).innerText.includes('Waiting to sync')", arg=_ROW)

    def test_a_selection_across_pages_of_different_sizes_is_saved_on_both_pages(self):
        server, page, _context = self.start(seed_fn=seed_mixed_pages_library, title=WORK_B_TITLE)
        self.page = page
        words = mixed_pages_words()
        small, wide = words[0], words[1]
        page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]').click()
        # The gap between the pages lies between the two lines.
        self.show_point(page, 1, 0.5, 0.0)
        first = small[0]["shown"]
        last = wide[2]["shown"]
        start = page.evaluate(_POINT, [0, first[0] + 0.002, (first[1] + first[3]) / 2])
        end = page.evaluate(_POINT, [1, last[2] - 0.002, (last[1] + last[3]) / 2])
        self.drag(start, end)
        save = page.locator(".prks-pdf-selection-popup [aria-label='Save as Passage']")
        save.wait_for(state="visible", timeout=8000)
        save.click()
        page.locator(_ROW).wait_for()
        self.settled(page)

        stored = page.evaluate(_SERVER_ROWS, server.ids["work_b"])
        self.assertEqual(len(stored), 1)
        passage = stored[0]
        self.assertEqual((passage["page_index_start"], passage["page_index_end"]), (0, 1))
        self.assertEqual(" ".join(passage["quote"].split()), "Small page closing words Wide page opening")
        geometry = {entry["page_index"]: entry["rects"] for entry in passage["geometry"]}
        self.assertEqual(sorted(geometry), [0, 1])
        for word in small:
            self.assertTrue(_inside(_centre(word["box"]), geometry[0]), word)
        for word in wide[:3]:
            self.assertTrue(_inside(_centre(word["box"]), geometry[1]), word)
        self.assertFalse(_inside(_centre(wide[3]["box"]), geometry[1]), "the last word was not selected")

    def test_copied_text_and_a_passage_have_no_line_breaks_inside_a_paragraph(self):
        server, page, context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        self.page = page
        page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]').click()
        last = reading_text_end()
        toolbar = page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar')
        toolbar.locator("[aria-haspopup='menu']:has(.prks-pdf-toolbar__zoom-pct)").click()
        toolbar.get_by_role("menuitem", name="50%", exact=True).click()
        self.show_point(page, 1, 0.5, 0.0)
        self.drag(page.evaluate(_POINT, [0, 41 / 500, 56 / 400]), page.evaluate(_POINT, [1, last[0] - 0.002, last[1]]))
        words = "\n\n".join([READING_FIRST, READING_SECOND, "\n".join(READING_VERSE)])

        popup = page.locator(".prks-pdf-selection-popup")
        copy = popup.get_by_role("button", name="Copy", exact=True)
        copy.wait_for()

        def copied(act):
            page.evaluate("() => navigator.clipboard.writeText('')")
            act()
            wait_for_async(page, "() => navigator.clipboard.readText().then(text => text !== '')")
            return page.evaluate("() => navigator.clipboard.readText()")

        self.assertEqual(copied(copy.click), words)
        self.assertEqual(copied(lambda: page.keyboard.press("Control+c")), words)
        exact = copied(lambda: copy.click(modifiers=["Shift"]))
        self.assertGreater(exact.count("\n"), 12)
        self.assertEqual(exact.split(), words.split())

        popup.get_by_role("button", name="Save as Passage", exact=True).click()
        page.locator(_ROW).wait_for()
        self.settled(page)
        self.assertEqual(page.evaluate(_SERVER_ROWS, server.ids["work_b"])[0]["quote"], words)

    def said(self, page, text):
        page.locator("[data-prks-role='pdf-sentence-said']", has_text=text).wait_for(state="attached")

    def focus_is(self, page, selector):
        page.wait_for_function("(selector) => document.activeElement?.matches(selector)", arg=selector)

    def test_the_keyboard_selects_sentences_and_highlights_copies_and_saves_them(self):
        server, page, context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        first, second = (READING_SECOND[:97], READING_SECOND[98:])
        pages, press = page.locator(".prks-pdf-viewport"), page.keyboard.press
        frames, menu = page.locator(".prks-pdf-sentence path"), page.locator(".prks-pdf-selection-popup")
        pages.focus()
        press("s")
        self.said(page, READING_FIRST)
        press("ArrowDown")
        self.said(page, first)
        self.assertEqual(frames.count(), 1)
        press("Shift+ArrowDown")
        self.said(page, second[:60])
        self.assertEqual(frames.count(), 2, "each column has its own frame")
        self.assertEqual(menu.count(), 0)
        press("ArrowRight")
        self.said(page, "year,")
        press("ArrowRight")
        self.said(page, "until")
        self.assertEqual(frames.count(), 3, "the selection goes on over the end of the page")
        press("Control+c")
        wait_for_async(page, "([text]) => navigator.clipboard.readText().then(now => now === text)",
                       arg=[READING_SECOND[:READING_SECOND.index("until") + 5]], message="the words were not copied")
        press("Shift+ArrowUp")
        self.said(page, second[:60])
        press("Shift+ArrowUp")
        self.said(page, first)

        press("Enter")
        self.focus_is(page, ".prks-pdf-meanings button")
        press("Escape")
        self.focus_is(page, ".prks-pdf-viewport")
        self.said(page, first)
        press("Enter")
        self.focus_is(page, ".prks-pdf-meanings button")
        press("Enter")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').getAnnotationHints().length === 1")
        self.focus_is(page, ".prks-pdf-viewport")
        self.said(page, first)
        press("ArrowDown")
        self.said(page, second[:60])
        press("2")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').getAnnotationHints().length === 2")
        _wait_pdf_materialized(page, server.ids["work_b"])
        self.focus_is(page, ".prks-pdf-viewport")
        self.assertEqual(page.locator("[data-prks-role='pdf-annotation-popup']").count(), 0)

        press("ArrowDown")
        self.said(page, "until the list was longer")
        press("ArrowDown")
        self.said(page, READING_VERSE[0])
        press("Enter")
        self.focus_is(page, ".prks-pdf-meanings button")
        menu.get_by_role("button", name="Save as Passage", exact=True).focus()
        press("Enter")
        menu.get_by_text("Passage saved").wait_for()
        self.settled(page)
        self.assertEqual(page.evaluate(_SERVER_ROWS, server.ids["work_b"])[0]["quote"], READING_VERSE[0])
        press("Escape")
        self.focus_is(page, ".prks-pdf-viewport")
        self.said(page, READING_VERSE[0])
        press("Escape")
        page.locator("[data-prks-role='pdf-sentence-keys']:empty").wait_for(state="attached")
        self.assertFalse(page.evaluate("() => !!document.querySelector('.prks-pdf-sentence')"))
        before = page.evaluate("() => document.querySelector('.prks-pdf-page').getBoundingClientRect().top")
        press("Home")
        press("ArrowDown")
        page.wait_for_function(
            "(top) => document.querySelector('.prks-pdf-page').getBoundingClientRect().top !== top", arg=before)

    def test_a_digit_right_after_an_arrow_marks_the_next_sentence(self):
        server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        page.evaluate("""() => {
            for (const key of ['ArrowDown', 'ArrowDown', '2']) {
                document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
                    key, code: key === '2' ? 'Digit2' : key, bubbles: true, cancelable: true }));
            }
        }""")
        self.said(page, READING_SECOND[98:158])
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').getAnnotationHints().length === 1")
        wait_for_async(page, """async ([id, start]) => {
            const read = await fetch('/api/highlights?work_id=' + encodeURIComponent(id), { credentials: 'same-origin' });
            const [row] = (await read.json()).highlights;
            return !!row && row.text.startsWith(start);
        }""", arg=[server.ids["work_b"], READING_SECOND[98:140]], message="another sentence was marked")

    def test_a_digit_right_after_the_start_marks_the_first_sentence(self):
        server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        page.evaluate("""() => {
            for (const [key, code] of [['s', 'KeyS'], ['2', 'Digit2']]) {
                document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true }));
            }
        }""")
        self.said(page, READING_FIRST)
        wait_for_async(page, """async ([id, text]) => {
            const read = await fetch('/api/highlights?work_id=' + encodeURIComponent(id), { credentials: 'same-origin' });
            const rows = (await read.json()).highlights;
            return rows.length === 1 && rows[0].text.startsWith(text);
        }""", arg=[server.ids["work_b"], READING_FIRST[:30]], message="the first sentence was not marked")

    def test_the_start_of_a_wide_sentence_stays_in_sight(self):
        _server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.setZoom(5)")
        for key, sentence in (("ArrowDown", READING_SECOND[:97]), ("ArrowDown", READING_SECOND[98:158]), ("ArrowUp", READING_SECOND[:97])):
            page.keyboard.press(key)
            self.said(page, sentence)
            # The frame ends its path at the left end of the first line.
            page.wait_for_function("""() => {
                const path = document.querySelector('.prks-pdf-sentence path');
                const [x, y] = path.getAttribute('d').split('L').at(-1).replace('Z', '').split(' ').map(Number);
                const start = new DOMPoint(x, y).matrixTransform(path.getScreenCTM());
                const pages = document.querySelector('.prks-pdf-viewport').getBoundingClientRect();
                const still = window.lastStart === start.x + ':' + start.y;
                window.lastStart = start.x + ':' + start.y;
                return still && start.x >= pages.left - 3 && start.x < pages.right && start.y >= pages.top - 3 && start.y < pages.bottom;
            }""", polling=250, timeout=8000)

    def test_copy_right_after_an_arrow_copies_the_next_sentence(self):
        server, page, context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        press = """(keys) => keys.map((key) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
            key, code: key === 'c' ? 'KeyC' : key, ctrlKey: key === 'c', bubbles: true, cancelable: true })))"""
        copied = "([text]) => navigator.clipboard.readText().then((now) => now === text)"
        page.evaluate(press, ["ArrowDown", "c", "ArrowDown"])
        self.said(page, READING_SECOND[98:158])
        wait_for_async(page, copied, arg=[READING_SECOND[:97]], message="another sentence was copied")

    def test_digits_that_are_faster_than_the_storing_mark_their_own_sentences(self):
        server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        # The second digit comes while PRKS stores the first highlight, and the arrows go on.
        page.evaluate("""() => {
            const press = (key) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
                key, code: /[0-9]/.test(key) ? `Digit${key}` : key, bubbles: true, cancelable: true }));
            press('1');
            const wait = setInterval(() => {
                if (document.querySelector('.prks-pdf-toolbar__secondary')) return;
                clearInterval(wait);
                ['ArrowDown', '2', 'ArrowDown', '3', 'ArrowDown'].forEach(press);
            }, 1);
        }""")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').getAnnotationHints().length === 3")
        self.said(page, "until the list was longer")
        wait_for_async(page, """async ([id, texts]) => {
            const read = await fetch('/api/highlights?work_id=' + encodeURIComponent(id), { credentials: 'same-origin' });
            const rows = (await read.json()).highlights;
            return texts.every(([start, meaning]) => rows.some((row) => row.text.startsWith(start) && row.meaning === meaning));
        }""", arg=[server.ids["work_b"], [[READING_FIRST[:20], "claim"], [READING_SECOND[:40], "evidence"],
                                             [READING_SECOND[98:140], "definition"]]],
                       message="a digit marked another sentence")
        self.focus_is(page, ".prks-pdf-viewport")

    def test_text_selected_by_hand_stays_when_the_highlight_before_it_is_ready(self):
        _server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        page.evaluate(_HOLD_ENGINE)
        start, end = page.evaluate(_POINT, [0, 271 / 500, 56 / 400]), page.evaluate(_POINT, [0, 400 / 500, 70 / 400])
        page.keyboard.press("1")
        page.wait_for_function("() => window.__held.length > 0")
        page.mouse.move(start["x"], start["y"])
        page.mouse.down()
        page.mouse.move(end["x"], end["y"])
        page.mouse.up()
        page.evaluate("() => window.__release()")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').getAnnotationHints().length === 1")
        page.locator(".prks-pdf-selection-popup").wait_for()

    def test_copy_takes_the_present_sentence_while_an_earlier_one_is_marked(self):
        server, page, context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.setMutationEnabled(false)")
        page.keyboard.press("1")
        page.keyboard.press("ArrowDown")
        self.said(page, READING_SECOND[:97])
        page.evaluate(_HOLD_ENGINE)
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.setMutationEnabled(true)")
        page.wait_for_function("() => window.__held.length > 0")
        page.keyboard.press("Control+c")
        page.evaluate("() => window.__release()")
        wait_for_async(page, "([text]) => navigator.clipboard.readText().then((now) => now === text)",
                       arg=[READING_SECOND[:97]], message="another sentence was copied")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').getAnnotationHints().length === 1")

    def test_a_digit_marks_nothing_from_the_moment_editing_is_locked(self):
        _server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        start, end = page.evaluate(_POINT, [0, 271 / 500, 56 / 400]), page.evaluate(_POINT, [0, 400 / 500, 70 / 400])
        page.mouse.move(start["x"], start["y"])
        page.mouse.down()
        page.mouse.move(end["x"], end["y"])
        page.mouse.up()
        page.locator(".prks-pdf-selection-popup").wait_for()
        page.evaluate("""() => {
            const { viewer } = prksGetFocusedTabContext().getResource('pdf');
            viewer.setMutationEnabled(false);
            document.querySelector('.prks-pdf-viewport').dispatchEvent(new KeyboardEvent('keydown', {
                key: '1', code: 'Digit1', bubbles: true, cancelable: true }));
        }""")
        # The text answers after the mark would have been made: the engine takes both in order.
        wait_for_async(page, """() => prksGetFocusedTabContext().getResource('pdf').viewer
            .readTextUnder(0, [[0, 0, 400, 500]]).then(() => true)""")
        self.assertEqual(page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.getAnnotations().length"), 0)

    def test_it_starts_with_the_sentence_in_view(self):
        _server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.setZoom(4)")
        # The second column at the height of the first sentence. No sentence begins there.
        self.show_point(page, 0, 0.8, 0.16)
        page.locator(".prks-pdf-viewport").hover()
        page.mouse.wheel(5000, 0)
        page.wait_for_function("""() => {
            const right = (selector) => document.querySelector(selector).getBoundingClientRect().right;
            return right('.prks-pdf-page') <= right('.prks-pdf-viewport');
        }""")
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_SECOND[98:158])

    def test_a_whole_page_stays_above_the_notes(self):
        _server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.set_viewport_size({"width": 820, "height": 900})
        page.locator(".work-workspace--notes-drawer").wait_for()
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.setZoom('fit-page')")
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        self.said(page, READING_FIRST)
        for _ in range(6):
            page.keyboard.press("ArrowDown")
        self.said(page, READING_VERSE[2])
        self.sentence_and_keys_are_in_sight(page)
        height = "() => document.querySelector('.prks-pdf-page').getBoundingClientRect().height"
        during = page.evaluate(height)
        page.keyboard.press("Escape")
        page.wait_for_function("(before) => document.querySelector('.prks-pdf-page').getBoundingClientRect().height > before", arg=during)

    def sentence_and_keys_are_in_sight(self, page):
        # Twice at the same place: the pages have stopped.
        page.wait_for_function(
            """() => {
                const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                const still = window.lastFrameTop === box('.prks-pdf-sentence path').top;
                window.lastFrameTop = box('.prks-pdf-sentence path').top;
                if (!still) return false;
                const [frame, keys, notes] = ['.prks-pdf-sentence path', '.prks-pdf-keys', '.work-notes-pane'].map(box);
                return frame.top > box('.prks-pdf-viewport').top && frame.bottom <= keys.top && keys.bottom <= notes.top;
            }""", polling=250)

    def test_the_menu_starts_the_selection_by_sentence_without_the_single_key(self):
        _server, page, _context = self.start(seed_fn=seed_reading_text_library, title=WORK_B_TITLE)
        page.evaluate("() => openModal('shortcuts-modal')")
        page.locator("#prks-setting-single-key-shortcuts").click()
        page.keyboard.press("Escape")
        keys = page.locator("[data-prks-role='pdf-sentence-keys']")
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        page.locator(".prks-pdf-toolbar").get_by_role("button", name="More tools").click()
        self.assertEqual(keys.inner_text(), "")
        page.locator("[data-prks-role='pdf-select-sentences']").click()
        self.said(page, READING_FIRST)
        self.focus_is(page, ".prks-pdf-viewport")
        self.assertIn("Esc End", keys.inner_text().replace("\n", " "))
        page.keyboard.press("ArrowDown")
        self.said(page, READING_SECOND[:97])
        page.locator(".prks-pdf-toolbar").get_by_role("button", name="More tools").click()
        page.locator("[data-prks-role='pdf-select-sentences']").click()
        self.focus_is(page, ".prks-pdf-viewport")
        page.keyboard.press("ArrowDown")
        self.said(page, READING_SECOND[98:158])
        self.show_point(page, 0, 0.8, 0.8)
        at = page.evaluate(_POINT, [0, 0.8, 0.8])
        page.mouse.click(at["x"], at["y"])
        page.locator("[data-prks-role='pdf-sentence-keys']:empty").wait_for(state="attached")

        page.set_viewport_size({"width": 820, "height": 900})
        page.locator(".work-workspace--notes-drawer").wait_for()
        page.locator(".prks-pdf-viewport").focus()
        page.locator(".prks-pdf-toolbar").get_by_role("button", name="More tools").click()
        page.locator("[data-prks-role='pdf-select-sentences']").click()
        self.said(page, READING_FIRST)
        for _ in range(6):
            page.keyboard.press("ArrowDown")
        self.said(page, READING_VERSE[2])
        self.sentence_and_keys_are_in_sight(page)

        page.keyboard.press("Escape")
        page.set_viewport_size({"width": 1440, "height": 900})
        page.locator(".work-workspace--notes-drawer").wait_for(state="detached")
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("Home")
        page.wait_for_function("""() => {
            const top = (selector) => document.querySelector(selector).getBoundingClientRect().top;
            return top('.prks-pdf-page') >= top('.prks-pdf-viewport');
        }""")
        page.locator(".prks-pdf-toolbar").get_by_role("button", name="More tools").click()
        page.locator("[data-prks-role='pdf-select-sentences']").click()
        self.said(page, READING_FIRST)
        for _ in range(6):
            page.keyboard.press("ArrowDown")
        self.said(page, READING_VERSE[2])
        # The notes come over the pages while a sentence is selected.
        page.set_viewport_size({"width": 820, "height": 900})
        page.locator(".work-workspace--notes-drawer").wait_for()
        self.sentence_and_keys_are_in_sight(page)

    def test_a_page_without_text_says_so_instead_of_a_selection(self):
        def blank(path):
            import pymupdf

            with pymupdf.open() as doc:
                doc.new_page()
                doc.save(path)

        _server, page, _context = self.start(
            seed_fn=lambda root: seed_library(root, prepare_related_pdf=blank), title=WORK_B_TITLE)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        page.locator("[data-prks-role='pdf-sentence-keys']", has_text="no text to select").wait_for()
        self.assertEqual(page.locator(".prks-pdf-viewport").get_attribute("role"), "region")

    def test_a_highlight_on_a_turned_page_marks_its_words_in_page_space(self):
        import pymupdf

        server, page, _context = self.start(seed_fn=seed_mixed_pages_library, title=WORK_B_TITLE)
        self.page = page
        work_id = server.ids["work_b"]
        turned = mixed_pages_words()[2]
        chosen = turned[1:3]
        page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]').click()
        top, bottom = chosen[0]["shown"], chosen[1]["shown"]
        x = (top[0] + top[2]) / 2
        self.show_point(page, 2, x, (top[1] + bottom[3]) / 2)
        start = page.evaluate(_POINT, [2, x, top[1] + 0.002])
        end = page.evaluate(_POINT, [2, x, bottom[3] - 0.002])
        self.drag(start, end)
        mark = page.locator(".prks-pdf-selection-popup [aria-label='Highlight']")
        mark.wait_for(state="visible", timeout=8000)
        mark.click()
        popup = page.locator('[data-prks-role="pdf-annotation-popup"]')
        popup.wait_for(state="visible", timeout=8000)
        annotation_id = popup.get_attribute("data-prks-annotation-id")
        popup.locator('[data-prks-role="pdf-annotation-popup-passage"]').click()
        page.locator(_ROW).wait_for()
        self.settled(page)

        stored = page.evaluate(_SERVER_ROWS, work_id)
        self.assertEqual(len(stored), 1)
        passage = stored[0]
        self.assertEqual((passage["page_index_start"], passage["page_index_end"]), (2, 2))
        self.assertEqual(" ".join(passage["quote"].split()), "page sentence")
        rects = passage["geometry"][0]["rects"]
        for word in chosen:
            self.assertTrue(_inside(_centre(word["box"]), rects), word)
        for word in (turned[0], turned[3]):
            self.assertFalse(_inside(_centre(word["box"]), rects), word)

        _wait_pdf_materialized(page, work_id)
        doc = pymupdf.open(stream=base64.b64decode(page.evaluate(_MANAGED_BYTES, work_id)), filetype="pdf")
        try:
            turned_page = doc[2]
            self.assertEqual(turned_page.rotation, 90)
            marks = [a for a in turned_page.annots() if a.info.get("id") == annotation_id]
            self.assertEqual(len(marks), 1)
            # /Rect is in PDF space: y grows upward from the bottom of the unturned page.
            x0, y0, x1, y1 = (float(v) for v in doc.xref_get_key(marks[0].xref, "Rect")[1].strip("[]").split())
            height = turned_page.mediabox.height
            box = [x0, height - y1, x1, height - y0]
            for word in chosen:
                self.assertTrue(_inside(_centre(word["box"]), [box]), (word, box))
            for word in (turned[0], turned[3]):
                self.assertFalse(_inside(_centre(word["box"]), [box]), (word, box))
        finally:
            doc.close()


if __name__ == "__main__":
    unittest.main()
