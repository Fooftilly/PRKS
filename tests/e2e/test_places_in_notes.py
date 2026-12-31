"""Links in notes to a page of a PDF and to a moment of a video (#2363)."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import StorageConfig, open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.library_store import library_for
from tests.e2e.pdf_readiness import _wait_pdf_viewer

# Speaks the messages of YouTube's player interface: the time on request, and what it was told to do.
PLAYER = """<!DOCTYPE html><title>Player</title><p id="said"></p><script>
const start = Number(new URLSearchParams(location.search).get('start') || 754.4);
addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.event === 'command') said.textContent += message.func + '(' + message.args.join() + ') ';
  if (message.event === 'listening' || message.func === 'seekTo') {
    const currentTime = message.func ? message.args[0] : start;
    parent.postMessage(JSON.stringify({ event: 'infoDelivery', info: { currentTime, duration: 4000 } }), event.origin);
  }
});
</script>"""


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


def _book(path: str) -> None:
    import pymupdf

    doc = pymupdf.open()
    try:
        for number in range(1, 21):
            doc.new_page(width=595, height=842).insert_text((72, 90), f"Page {number}", fontsize=11)
        doc.save(path)
    finally:
        doc.close()


def _seed(root: str) -> dict:
    from backend.domain.research import note_commands
    from tests import works_fixtures
    from tests.acting_context import current_context

    ids = seed_library(root, prepare_related_pdf=_book)
    db = open_library(StorageConfig.for_testing(root))
    ids["video"] = works_fixtures.add_work(
        db.database, current_context(), db.storage, "Lecture on tides", doc_type="online", source_kind="video",
        source_url="https://www.youtube.com/watch?v=e2e0000001", provider="youtube", provider_id="e2e0000001")
    ids["empty"] = works_fixtures.add_work(db.database, current_context(), db.storage, "Tides, second copy")
    note_commands.save(db.database, current_context(), ids["work_a"],
                       f"[[work:{ids['work_b']}#page=15|page 15]] [[work:{ids['work_b']}#page=99|page 99]] "
                       f"[[work:{ids['video']}#t=1:02:03|the arrow]]\n")
    return ids


class PlacesInNotesTests(unittest.TestCase):
    def start(self, width=1400, height=900):
        self.server = AppServer(seed_fn=_seed)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, context, collector = open_app_page(_BROWSER, self.server.origin)
        self.page.set_viewport_size({"width": width, "height": height})
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        self.page.route("https://www.youtube.com/**", lambda route: route.fulfill(content_type="text/html", body=PLAYER))

    def open(self, work):
        self.page.evaluate("to => { prksNavigate(to); }", "#/works/" + self.server.ids[work])
        self.page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id && !!prksGetFocusedTabContext().getResource('workNotes')",
                                    arg=self.server.ids[work])

    def note(self):
        return self.page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.value()")

    def write(self, text):
        self.page.evaluate("text => prksGetFocusedTabContext().getResource('workNotes').editor.value(text)", text)

    def tool(self, name):
        tool = self.page.locator(".prks-tile--focused").get_by_role("button", name=name)
        if not tool.is_visible():
            self.page.locator(".prks-tile--focused .prks-notes-more").click()
        tool.click()

    def preview(self):
        self.page.locator(".prks-tile--focused .editor-toolbar .preview").click()
        return self.page.locator(".prks-tile--main .editor-preview-active")

    def expect_page(self, number, pane=""):
        from playwright.sync_api import expect

        expect(self.page.locator(pane + ' [data-prks-role="pdf-viewer"]').get_by_role("textbox", name="Page number")).to_have_value(str(number))

    def test_a_page_goes_into_the_note_and_the_link_leads_back(self):
        self.start()
        self.open("work_b")
        _wait_pdf_viewer(self.page)
        number = self.page.locator('[data-prks-role="pdf-viewer"]').get_by_role("textbox", name="Page number")
        number.fill("12")
        number.press("Enter")
        self.expect_page(12)
        self.write("See")
        self.page.locator(".CodeMirror textarea").focus()
        self.page.keyboard.press("Control+End")
        self.page.keyboard.press("Alt+Shift+Enter")
        self.assertEqual(self.note(), f"See [[work:{self.server.ids['work_b']}#page=12|page 12]]")
        self.page.keyboard.press("Control+z")
        self.assertEqual(self.note(), "See")
        self.page.keyboard.press("Alt+Shift+Enter")
        number.fill("2")
        number.press("Enter")
        self.expect_page(2)
        self.preview().get_by_role("link", name="page 12").click()
        self.expect_page(12)
        self.assertEqual(self.page.locator(".prks-tile").count(), 1)

    def test_a_moment_goes_into_the_note_and_the_link_moves_the_player(self):
        from playwright.sync_api import expect

        self.start(1700, 950)
        self.open("video")
        self.page.locator("[data-prks-video-play]").click()
        said = self.page.frame_locator(".work-video-pane iframe").locator("#said")
        self.write("The arrow")
        self.page.locator(".CodeMirror textarea").focus()
        self.page.keyboard.press("Control+End")
        video = self.server.ids["video"]

        def insert():
            self.tool("Insert place")
            if self.page.locator("[data-notes-place]").is_visible():
                self.page.keyboard.press("Escape")
                return False
            return True

        for _attempt in range(40):
            if insert():
                break
            expect(said).to_be_attached()
        self.assertEqual(self.note(), f"The arrow [[work:{video}#t=754|12:34]]")
        preview = self.preview()
        preview.get_by_role("link", name="12:34").click()
        expect(said).to_have_text("seekTo(754,true) playVideo()")

    def test_a_link_opens_another_file_beside_the_note_at_the_place(self):
        from playwright.sync_api import expect

        self.start(1700, 950)
        self.open("work_a")
        preview = self.preview()
        link = preview.get_by_role("link", name="page 15")
        self.assertEqual(link.get_attribute("title"), "Page in " + self.server.ids["work_b_title"])
        link.click()
        beside = ".prks-tile:not(.prks-tile--main)"
        self.expect_page(15, beside)
        self.assertEqual(self.page.evaluate("() => location.hash"), "#/works/" + self.server.ids["work_a"])

        preview.get_by_role("link", name="page 99").click()
        dialog = self.page.get_by_role("alertdialog").or_(self.page.get_by_role("dialog"))
        expect(dialog.get_by_text("page 99 is not in this file")).to_be_visible()
        expect(dialog.get_by_text("The PDF has 20 pages. PRKS opened its start.")).to_be_visible()
        dialog.get_by_role("button", name="OK").click()
        self.expect_page(1, beside)

        preview.get_by_role("link", name="the arrow").click()
        frame = self.page.locator(".work-video-pane iframe")
        expect(frame).to_have_attribute("src", "https://www.youtube.com/embed/e2e0000001?start=3723&autoplay=1&enablejsapi=1&origin="
                                        + self.server.origin.replace(":", "%3A").replace("/", "%2F"))

        # Two files with places: the user chooses.
        self.page.locator(".prks-tile--main .work-notes-title").click()
        self.page.locator(".prks-tile--main .editor-toolbar .preview").click()
        self.page.locator(".prks-tile--main .CodeMirror textarea").focus()
        self.page.keyboard.press("Control+End")
        self.page.keyboard.press("Alt+Shift+Enter")
        menu = self.page.get_by_role("group", name="Insert a place from")
        menu.get_by_role("button", name="Lecture on tides 1:02:03").click()
        self.assertTrue(self.note().strip().endswith(f"[[work:{self.server.ids['video']}#t=3723|Lecture on tides, 1:02:03]]"), self.note())

    def test_the_newest_link_wins_while_the_pdf_still_opens(self):
        self.start(1700, 950)
        self.open("work_a")
        self.page.evaluate("""() => {
            const resolve = window.prksResolvePdfAnnotationMutationCapability;
            window.opening = new Promise(go => { window.goOn = go; });
            window.prksResolvePdfAnnotationMutationCapability = async (...args) => {
                await window.opening;
                return resolve(...args);
            };
        }""")
        self.preview().get_by_role("link", name="page 15").click()
        self.page.wait_for_function("""work => {
            prksForEachLiveTabContext(tab => {
                const pdf = tab.getResource('pdf');
                if (pdf?.viewer && String(pdf.workId) === work) window.beside = tab;
            });
            return !!window.beside;
        }""", arg=self.server.ids["work_b"])
        self.page.evaluate("() => { prksShowPdfPage(window.beside, 9); }")
        self.page.evaluate("() => { window.goOn(); }")
        # The mode is set in the same task in which the page of the first link would be shown.
        self.page.wait_for_function("() => window.beside.getResource('pdf').mode === 'work'")
        self.expect_page(9, ".prks-tile:not(.prks-tile--main)")

    def test_the_place_goes_with_a_merged_file_to_the_file_that_opens(self):
        from playwright.sync_api import expect

        from backend.domain.works import work_commands
        from tests.request_keys import test_key

        self.start(1700, 950)
        self.open("work_a")
        link = self.preview().get_by_role("link", name="page 15")
        store = library_for(self.server)
        source, target = self.server.ids["work_b"], self.server.ids["empty"]
        plan = store.run(work_commands.merge_preview, source, target)
        store.run(work_commands.merge_works, source, target, plan["plan_token"],
                  {name: "source" for name in plan["choices"]}, test_key("POST /api/works/{work_id}/merge"))
        link.click()
        expect(self.page.locator(".prks-tile:not(.prks-tile--main)").get_by_role("heading", name="Tides, second copy")).to_be_visible()
        # The other file has no PDF, and says so about the page that was asked for.
        dialog = self.page.get_by_role("alertdialog").or_(self.page.get_by_role("dialog"))
        expect(dialog.get_by_text("page 15 is not in this file")).to_be_visible()

    def test_on_a_phone_the_file_opens_in_the_place_of_the_note(self):
        self.start(390, 844)
        self.open("work_a")
        self.page.evaluate("() => { const w = document.querySelector('.work-workspace');"
                           " if (w.classList.contains('work-workspace--notes-collapsed')) w.querySelector('[data-prks-role=\"work-notes-collapse-btn\"]').click(); }")
        self.preview().get_by_role("link", name="page 15").click()
        self.page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id", arg=self.server.ids["work_b"])
        self.expect_page(15)


if __name__ == "__main__":
    unittest.main()
