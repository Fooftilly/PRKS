"""Further files of a source (#2376): adding, showing, a table, a link in the notes, and the main file."""
from __future__ import annotations

import os
import unittest

from backend.domain.annotations import operations
from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.library_store import library_for
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.pg.test_search_text import pdf_bytes

ROWS = 10_000
TABLE = "No.;Ship;Tons\n" + "".join(f"{at};{'Đurđa' if at == 7_000 else 'Neptun'} {at};{at % 500},5\n" for at in range(1, ROWS + 1))

_MAIN_FILES = """(() => {
    const held = [];
    prksForEachLiveTabContext((pane) => { const work = pane.mounted && pane.getEntity('work'); if (work) held.push(work.primary_asset_id); });
    return held;
})()"""


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class MoreFilesTests(unittest.TestCase):
    def test_a_source_gets_files_shows_them_and_changes_its_main_one(self):
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))

        page.locator("#prks-ribbon-new-file").click()
        with page.expect_file_chooser() as chooser:
            page.locator("#work-modal").get_by_role("button", name="choose").click()
        chooser.value.set_files({"name": "Harbour_books.pdf", "mimeType": "application/pdf", "buffer": pdf_bytes("The old scan")})
        expect(page.locator("#work-title")).to_have_value("Harbour books")
        page.locator("#save-work-btn").click()
        card = page.get_by_role("group", name="More files")
        with page.expect_file_chooser() as chooser:
            card.get_by_role("button", name="Add").click()
        chooser.value.set_files([
            {"name": "ships.csv", "mimeType": "text/csv", "buffer": TABLE.encode("windows-1250")},
            {"name": "slides.html", "mimeType": "text/html", "buffer": b"<script>window.ran = true</script>"},
            {"name": "better scan.pdf", "mimeType": "application/pdf", "buffer": pdf_bytes("The better scan")},
        ])
        expect(card.locator("[data-file]")).to_have_count(3)
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        work = page.evaluate("() => String(prksFocusedEntity('work').id)")

        with page.expect_download() as download:
            card.locator("a", has_text="slides.html").click()
        self.assertEqual(download.value.suggested_filename, "slides.html")

        card.get_by_role("button", name="ships.csv Table").click()
        shown = page.get_by_role("region", name="ships.csv")
        grid = shown.get_by_role("grid", name="ships.csv")
        first = grid.get_by_role("row").nth(1)
        expect(shown).to_contain_text("10,000 rows")
        self.assertLess(grid.get_by_role("row").count(), 100)
        grid.get_by_role("button", name="Tons").click()
        expect(first).to_contain_text("0,5")
        grid.get_by_role("button", name="Tons").click()
        expect(first).to_contain_text("499,5")
        grid.focus()
        for key in ("ArrowDown", "ArrowDown", "ArrowRight"):
            page.keyboard.press(key)
        expect(shown.locator("[data-table-cell]")).to_have_text("Neptun 999")
        shown.get_by_role("searchbox", name="Filter rows").fill("djurdja")
        expect(shown).to_contain_text("1 of 10,000 rows")
        expect(first).to_contain_text("Đurđa 7000")

        page.locator(".CodeMirror").first.click()
        page.evaluate("() => prksInsertPlaceInNotes(document.querySelector('.work-file-pane'), String(prksFocusedEntity('work').id))")
        notes = page.locator(".CodeMirror").first
        expect(notes).to_contain_text(f"[[work:{work}#file=AS-")
        expect(notes).to_contain_text("|ships.csv]]")
        shown.get_by_role("button", name="Harbour books").click()
        expect(shown).to_have_count(0)
        expect(page.locator("[data-prks-role='pdf-viewer']")).to_be_visible()

        old = page.evaluate("() => prksFocusedEntity('work').primary_asset_id")
        page.set_viewport_size({"width": 1920, "height": 1000})
        page.evaluate("(work) => prksWorkspaceNavigate(`#/works/${work}`, { target: 'tile' })", work)
        page.wait_for_function(f"() => {_MAIN_FILES}.length === 2")
        page.get_by_role("button", name="Everything").click()
        card.get_by_role("button", name="More for better scan.pdf").click()
        page.get_by_role("menuitem", name="Use as main file").click()
        page.get_by_role("alertdialog").get_by_role("button", name="Use as main file").click()
        expect(card.locator("[data-file]", has_text="Harbour_books.pdf")).to_be_visible()
        expect(card.locator("[data-file]", has_text="better scan.pdf")).to_have_count(0)
        page.wait_for_function("() => prksPdfPageNow(prksGetFocusedTabContext())?.page === 1")
        page.wait_for_function(f"(old) => {{ const held = {_MAIN_FILES}; return held.length === 2 && held[0] === held[1] && held[0] !== old; }}", arg=old)

        # Made on another device while this was the main file, and sent after that: its bytes never get it.
        rect = {"origin": {"x": 72, "y": 72}, "size": {"width": 90, "height": 14}}
        library_for(server).command(lambda scope: operations.apply_create(scope, work, {"annotation_id": "late", "asset_id": old, "annotation": {
            "id": "late", "type": 9, "pageIndex": 0, "contents": "", "color": "#ffcd45", "rect": rect, "segmentRects": [rect]}}))
        page.evaluate("""() => { const mount = window.prksMountPdfPreview;
            window.prksMountPdfPreview = async (...given) => (window.preview = await mount(...given)); }""")
        page.get_by_role("button", name="Everything").click()
        card.get_by_role("button", name="Harbour_books.pdf PDF").click()
        page.wait_for_function("() => window.preview?.getAnnotations().some(({ id }) => id === 'late')")
        expect(page.locator("[data-file-old-highlights]")).to_have_count(0)
        page.locator("[data-file-back]").click()

        card.get_by_role("button", name="More for slides.html").click()
        page.get_by_role("menuitem", name="Delete").click()
        page.get_by_role("alertdialog").get_by_role("button", name="Delete").click()
        expect(card.locator("[data-file]")).to_have_count(2)

        page.evaluate("() => { prksNavigate('#/recent'); }")
        expect(page.locator(".project-card--work-card", has_text="Harbour books")).to_contain_text("2 more files")
        self.assertIsNone(page.evaluate("() => window.ran ?? null"))
