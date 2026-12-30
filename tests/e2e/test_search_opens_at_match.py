"""A result that the search found in the PDF or the notes opens at that place."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.pdf_readiness import _wait_pdf_viewer


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


FOUND_PAGES = (8, 15)


def _book(path: str) -> None:
    import pymupdf

    doc = pymupdf.open()
    try:
        for number in range(1, 21):
            page = doc.new_page(width=595, height=842)
            for line in range(30):
                text = "Sediment of the tidal marsh" if number in FOUND_PAGES and line == 20 else f"Page {number}, line {line}"
                page.insert_text((72, 90 + line * 22), text, fontsize=11)
        doc.save(path)
    finally:
        doc.close()


def _seed(root: str) -> dict:
    from backend.domain.identity.authorization import Capability
    from backend.domain.identity.library_scope import library_command
    from backend.domain.research import note_commands
    from backend.domain.search import text as search_text
    from backend.storage.config import StorageConfig
    from tests.acting_context import current_context

    ids = seed_library(root, prepare_related_pdf=_book)
    db = open_library(StorageConfig.for_testing(root))
    note_commands.save(db.database, current_context(), ids["work_a"],
                       "\n\n".join(f"Paragraph {n}." for n in range(120)) + "\n\nBrackish water at the inlet.\n")
    def store_text(scope) -> None:
        asset = scope.execute(
            "SELECT a.id, a.content_sha256 FROM prks.assets a"
            " JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id"
            " WHERE a.library_id = %(library_id)s AND m.work_id = %(work)s AND a.kind = 'managed_file'",
            {"work": ids["work_b"]}).fetchone()
        assert search_text.write_text(scope, asset["id"], asset["content_sha256"], "indexed",
                                      "Sediment of the tidal marsh. " * 2, False, None)

    library_command(db.database, current_context(), Capability.EDIT_LIBRARY, store_text)
    return ids


class SearchOpensAtMatchTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(seed_fn=_seed)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        self.viewer = self.page.locator('[data-prks-role="pdf-viewer"]')
        self.find = self.viewer.get_by_role("textbox", name="Find in document")

    def go(self, address):
        self.page.evaluate("(to) => { prksNavigate(to); }", address)

    def result(self, query, work):
        self.go("#/search?any=1&q=" + query)
        return self.page.locator(f".prks-tile--main [data-prks-search-results] [data-work-id='{self.server.ids[work]}'] a.work-card__link")

    def expect_page(self, number):
        from playwright.sync_api import expect

        expect(self.viewer.get_by_role("textbox", name="Page number")).to_have_value(str(number))

    def test_a_pdf_opens_at_the_first_match_and_keeps_the_remembered_page(self):
        from playwright.sync_api import expect

        file = "#/works/" + self.server.ids["work_b"]
        self.go(file)
        _wait_pdf_viewer(self.page)
        number = self.viewer.get_by_role("textbox", name="Page number")
        number.fill("12")
        number.press("Enter")
        self.expect_page(12)

        self.result("marsh%20sediment", "work_b").click()
        # The words do not stand next to each other in this order, so the longest one is found.
        expect(self.find).to_have_value("sediment")
        expect(self.find).not_to_be_focused()
        self.expect_page(FOUND_PAGES[0])
        count = self.viewer.locator(".prks-pdf-search__count")
        expect(count).to_have_text("1 of 2")
        # A click in the page moves nothing.
        self.viewer.get_by_role("region", name="PDF pages").click(position={"x": 5, "y": 5})
        self.viewer.get_by_role("button", name="Next match").click()
        self.expect_page(FOUND_PAGES[1])
        expect(count).to_have_text("2 of 2")
        expect(self.viewer.get_by_role("button", name="Back to page 12")).to_be_visible()

        self.page.go_back()
        expect(self.page.locator("[data-prks-search-results]")).to_be_visible()
        self.go(file)
        self.expect_page(12)
        expect(self.find).to_be_hidden()

        self.result("tidal", "work_b").click()
        self.expect_page(FOUND_PAGES[0])
        self.viewer.get_by_role("region", name="PDF pages").focus()
        self.page.keyboard.press("End")
        self.expect_page(20)
        self.go("#/recent")
        self.go(file)
        self.expect_page(20)

    def test_the_preview_of_a_result_opens_the_file_at_the_match(self):
        from playwright.sync_api import expect

        self.result("tidal", "work_b").focus()
        self.page.keyboard.press("p")
        self.page.locator("#work-preview-modal").get_by_role("button", name="Open file").click()
        expect(self.find).to_have_value("tidal")
        self.expect_page(FOUND_PAGES[0])

    def test_a_match_in_the_notes_opens_in_the_notes(self):
        from playwright.sync_api import expect

        self.result("brackish", "work_a").click()
        query = self.page.locator("[data-notes-find-query]")
        expect(query).to_have_value("brackish")
        expect(self.page.locator(".notes-find-hit")).to_have_text("Brackish")
        expect(self.page.locator(".notes-find-hit")).to_be_in_viewport()
        expect(self.find).to_be_hidden()

    def test_a_match_in_the_title_opens_the_file_as_before(self):
        from playwright.sync_api import expect

        self.result("Related", "work_b").click()
        _wait_pdf_viewer(self.page)
        self.expect_page(1)
        expect(self.find).to_be_hidden()

    def test_a_result_parked_beside_a_narrow_page_keeps_its_match(self):
        from playwright.sync_api import expect

        self.page.set_viewport_size({"width": 390, "height": 844})
        self.result("tidal", "work_b").click(modifiers=["Alt"])
        self.page.evaluate("() => { const now = Date.now.bind(Date); Date.now = () => now() + 120_000; }")
        self.page.wait_for_function("() => prksWorkspaceSnapshot().tabs.length === 2")
        self.result("brackish", "work_a").click()
        expect(self.page.locator("[data-notes-find-query]")).to_have_value("brackish")
        self.page.evaluate("""(route) => {
            const tab = prksWorkspaceSnapshot().tabs.find((entry) => entry.route === route);
            prksWorkspaceActivateTab(tab.id);
        }""", "#/works/" + self.server.ids["work_b"])
        expect(self.find).to_have_value("tidal")

    def test_a_phone_shows_the_match_and_no_keyboard(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.result("tidal", "work_b").click()
        self.page.wait_for_function("""() => {
            const port = document.querySelector('[data-prks-role="pdf-viewer"] .prks-pdf-viewport')?.getBoundingClientRect();
            const page = [...document.querySelectorAll('.prks-pdf-page')].find((el) => el.getAttribute('aria-label') === 'Page 8')?.getBoundingClientRect();
            return port && page && page.top < port.bottom && page.bottom > port.top;
        }""")
        self.assertFalse(self.page.evaluate("document.activeElement.matches('input, textarea')"))
