"""Limits typed into a search with "!": the list, the labels and the hints."""
from __future__ import annotations

import os
import re
import unittest

from tests.e2e.fixtures import open_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


def _seed(root: str) -> dict:
    from backend.domain.identity.authorization import Capability
    from backend.domain.identity.library_scope import library_command
    from backend.domain.notes import notes
    from backend.domain.organization import tag_commands
    from backend.domain.works import work_commands
    from backend.storage.config import StorageConfig
    from tests import works_fixtures
    from tests.acting_context import current_context

    db = open_library(StorageConfig.for_testing(root))
    ctx = current_context()

    def work(title: str, **fields) -> str:
        return works_fixtures.add_work(db.database, ctx, db.storage, title, **fields)

    ids = {
        "bat": work("What Is It Like to Be a Bat?", author_text="Thomas Nagel", year="1974", journal="The Philosophical Review",
                    status="Planned", abstract="Consciousness makes the problem hard."),
        "nowhere": work("The View from Nowhere", author_text="Thomas Nagel", year="1986", doc_type="book",
                        status="In Progress", abstract="Consciousness and the objective world."),
        "explained": work("Consciousness Explained", author_text="Daniel Dennett", year="1991", doc_type="book"),
    }
    tag = tag_commands.create(db.database, ctx, "qualia")["id"]
    tag_commands.tag_work(db.database, ctx, ids["bat"], tag)
    work_commands.update_metadata(db.database, ctx, ids["bat"], {"text_content": "First line.\n\nThe explanatory gap stays open."})
    ids["note"] = "N-%032X" % 1
    library_command(db.database, ctx, Capability.EDIT_LIBRARY, lambda scope: notes.create(scope, ids["note"], {
        "title": "Against the gap", "text": "Nothing yet.\n\nIs the explanatory gap *real*?"}))
    return ids


class SearchBangTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(seed_fn=_seed)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        self.main = self.page.locator(".prks-tile--main")
        self.field = self.main.locator(".search-query input")
        self.list = self.main.get_by_role("listbox", name="Search in one place")

    def go(self, address: str) -> None:
        self.page.evaluate("(to) => { prksNavigate(to); }", address)

    def expect_files(self, *names: str) -> None:
        from playwright.sync_api import expect

        links = self.main.locator("[data-prks-search-results] [data-work-id]")
        expect(links).to_have_count(len(names))
        for name in names:
            expect(self.main.locator(f"[data-prks-search-results] [data-work-id='{self.server.ids[name]}']")).to_be_visible()

    def test_the_list_completes_a_bang_with_the_keyboard(self):
        from playwright.sync_api import expect

        self.go("#/search?any=1&q=consciousness")
        self.expect_files("bat", "nowhere", "explained")
        self.field.press("End")
        self.field.press_sequentially(" !")
        expect(self.list.get_by_role("option")).to_have_count(9)
        expect(self.field).to_have_attribute("aria-expanded", "true")
        self.field.press("ArrowDown")
        active = self.list.locator("[aria-selected=true]")
        expect(active).to_contain_text("!y !year")
        self.assertEqual(self.field.get_attribute("aria-activedescendant"), active.get_attribute("id"))

        self.field.press_sequentially("a")
        expect(self.list.get_by_role("option")).to_have_count(1)
        self.field.press("Tab")
        expect(self.field).to_have_value("consciousness !a ")
        expect(self.field).to_be_focused()
        expect(self.list).to_be_hidden()
        self.field.press_sequentially("nagel !y 1970-1980")
        self.field.press("Enter")
        self.expect_files("bat")

    def test_escape_closes_the_list_and_keeps_the_text(self):
        from playwright.sync_api import expect

        self.go("#/search?any=1&q=nagel")
        self.field.press("End")
        self.field.press_sequentially(" !")
        expect(self.list).to_be_visible()
        self.field.press("Escape")
        expect(self.list).to_be_hidden()
        expect(self.field).to_have_value("nagel !")
        self.field.press_sequentially("t")
        expect(self.list).to_be_hidden()
        self.field.press("Backspace")
        self.field.press("Backspace")
        self.field.press_sequentially("!t")
        self.list.get_by_role("option", name="!t !tag").click()
        expect(self.field).to_have_value("nagel !t ")
        expect(self.field).to_be_focused()

    def test_each_bang_is_a_label_that_can_go(self):
        from playwright.sync_api import expect

        self.go("#/search?any=1&q=consciousness%20!a%20nagel%20!type%20book")
        self.expect_files("nowhere")
        labels = self.main.get_by_role("group", name="Applied search filters").get_by_role("button")
        expect(labels).to_have_text(["consciousness", "nagel", "book"])
        labels.filter(has_text="book").click()
        expect(self.field).to_have_value("consciousness !a nagel")
        self.expect_files("bat", "nowhere")
        self.main.get_by_role("button", name="Remove Search all fields filter for consciousness").click()
        expect(self.field).to_have_value("!a nagel")
        self.expect_files("bat", "nowhere")
        self.main.get_by_role("button", name="Remove Author filter for nagel").click()
        expect(self.field).to_have_value("")

    def test_a_search_with_bangs_is_kept_as_a_view(self):
        from playwright.sync_api import expect

        self.go("#/search?any=1&q=!t%20qualia%20!s%20planned")
        self.expect_files("bat")
        self.main.locator("#prks-save-view-btn").click()
        dialog = self.page.get_by_role("dialog", name=re.compile("View"))
        dialog.get_by_role("textbox", name="Name").fill("To read on qualia")
        dialog.get_by_role("button", name="Save", exact=False).last.click()
        expect(self.main.get_by_role("heading", name="To read on qualia")).to_be_visible()
        self.expect_files("bat")
        self.main.get_by_role("link", name="Open as Search").click()
        expect(self.field).to_have_value("!t qualia !s planned")

    def test_notes_of_both_kinds_open_where_the_words_are(self):
        from playwright.sync_api import expect

        self.go("#/search?any=1&q=!n%20explanatory%20gap")
        tab = self.main.get_by_role("tab", name="Notes")
        expect(tab).to_have_attribute("aria-selected", "true")
        expect(tab).to_have_text("Notes 2")
        rows = self.main.locator(".search-note")
        expect(rows.first).to_contain_text("Against the gap")
        expect(rows.first.locator("mark")).to_have_text(["gap", "explanatory gap"])
        expect(rows.nth(1).locator(".search-note__text")).to_have_text("The explanatory gap stays open.")
        for at, editor in ((0, "[data-prks-note-page]"), (1, ".work-notes-pane")):
            rows.nth(at).get_by_role("link").click()
            found = self.main.locator(f"{editor} .notes-find-hit").first
            expect(found).to_be_visible()
            self.page.go_back()
            expect(tab).to_have_attribute("aria-selected", "true")
        tab.press("ArrowRight")
        expect(self.main.get_by_role("tab", name="Files")).to_be_focused()
        self.expect_files("bat")
        self.go("#/search?any=1&q=!n%20gap%20!a%20nagel")
        expect(rows).to_have_count(1)

    def test_an_exclamation_mark_that_is_no_bang_is_text(self):
        from playwright.sync_api import expect

        hint = self.main.locator("[data-search-bang-hints]")
        self.go("#/search?any=1&q=nowhere!")
        self.expect_files("nowhere")
        expect(hint).to_have_count(0)
        self.go("#/search?any=1&q=!nowhere")
        self.expect_files("nowhere")
        expect(hint).to_have_text("There is no limit “!nowhere”. It is searched as text.")
        self.go("#/search?any=1&q=nagel%20!y%20soon")
        expect(hint).to_have_text("“soon” is not a year or a span such as 1970-1980.")

    def test_search_or_jump_reads_bangs_too(self):
        from playwright.sync_api import expect

        self.page.keyboard.press("Control+k")
        palette = self.page.get_by_role("dialog", name="Search or jump")
        field = palette.get_by_role("combobox")
        field.press_sequentially("!")
        options = palette.get_by_role("option")
        expect(options).to_have_count(9)
        self.page.locator('.prks-command-palette [role="option"]').filter(has_text="!y").click()
        expect(field).to_have_value("!y ")
        expect(field).to_be_focused()
        field.fill("!")
        field.press("Escape")
        expect(palette).to_be_visible()
        expect(options.filter(has_text="!author")).to_have_count(0)
        field.fill("")
        field.press_sequentially("!a")
        expect(options).to_have_count(1)
        field.press("Tab")
        expect(field).to_have_value("!a ")
        expect(field).to_be_focused()
        field.press_sequentially("dennett")
        expect(options).to_have_count(2)
        expect(options.first).to_contain_text("Consciousness Explained")
        field.fill("!n explanatory gap")
        note = options.filter(has_text="Against the gap")
        expect(note).to_be_visible()
        expect(options.filter(has_text="What Is It Like")).to_be_visible()
        field.fill("!a dennett")
        expect(options.first).to_contain_text("Consciousness Explained")
        field.press("End")
        field.press("Enter")
        self.expect_files("explained")
        expect(self.field).to_have_value("!a dennett")


if __name__ == "__main__":
    unittest.main()
