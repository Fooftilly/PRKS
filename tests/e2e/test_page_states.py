"""Pages without content: offline, not found, failed and empty, with their shared pictures."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import PERSON_DISPLAY, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.narrowing import require

_PW = None
_BROWSER = None
_STATE = "#page-content [data-prks-page-state='%s']"


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    if _BROWSER is not None:
        _BROWSER.close()
    if _PW is not None:
        _PW.stop()


class PageStateTests(unittest.TestCase):
    def _start(self, seed_fn=seed_library):
        server = AppServer(seed_fn=seed_fn)
        self.addCleanup(server.stop_later)
        server.start()
        self.server = server
        page, context, _collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        page.wait_for_selector("#sidebar")
        return page, context

    def _go(self, page, hash_):
        page.evaluate("h => { prksNavigate(h); }", hash_)

    def test_a_missing_record_names_its_kind_and_leads_on(self):
        from playwright.sync_api import expect

        page, _context = self._start()
        for hash_, text, link in (
            ("#/works/W-gone", "This file is gone", "Open Folders"),
            ("#/people/P-gone", "This person is gone", "Open People"),
            ("#/concepts/C-gone", "This Concept is gone", "Open Concepts"),
            ("#/folders/F-gone", "This folder is gone", "Open Folders"),
        ):
            with self.subTest(hash=hash_):
                self._go(page, hash_)
                state = page.locator(_STATE % "missing", has_text=text)
                expect(state.get_by_role("heading", name="Nothing here", level=1)).to_be_focused()
                expect(state.get_by_role("link", name=link)).to_be_visible()
        state.get_by_role("link", name="Search").click()
        page.locator("#page-content #search-q-input, #page-content #search-any-input").first.wait_for()

    def test_retry_opens_a_page_that_failed(self):
        from playwright.sync_api import expect

        page, _context = self._start()

        def fail(route):
            route.fulfill(status=500, content_type="application/json", body='{"error":"boom"}')

        page.route("**/api/persons", fail)
        self._go(page, "#/people")
        failed = page.locator(_STATE % "failed")
        expect(failed).to_contain_text("We could not open People this time.")
        expect(failed).to_contain_text("server error 500")
        page.unroute("**/api/persons", fail)
        failed.get_by_role("button", name="Retry now").press("Enter")
        page.locator("#page-content").get_by_text(PERSON_DISPLAY).first.wait_for()
        expect(page.locator("#page-content h1")).to_be_focused()

    def test_an_offline_page_loads_when_the_connection_is_back(self):
        from playwright.sync_api import expect

        page, context = self._start()
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")
        context.set_offline(True)
        self._go(page, "#/publishers")
        self._go(page, "#/search?q=text")
        waiting = page.locator(_STATE % "offline")
        expect(waiting).to_contain_text("We will load Search as soon as the connection is back.")
        self.assertTrue(page.title().startswith("Search"))
        context.set_offline(False)
        page.locator("#page-content [data-prks-search-view]").wait_for()
        expect(waiting).to_have_count(0)

    def test_a_new_library_shows_the_first_steps(self):
        from playwright.sync_api import expect

        page, _context = self._start(seed_fn=None)
        content = page.locator("#page-content")
        for hash_ in ("#/folders", "#/recent", "#/types"):
            with self.subTest(hash=hash_):
                self._go(page, hash_)
                expect(content.get_by_role("heading", name="Your library is empty")).to_be_visible()
        content.get_by_role("button", name="New File").click()
        page.locator("#work-modal:not(.hidden)").wait_for()
        page.keyboard.press("Escape")
        content.get_by_role("link", name="Import .bib or .ris").click()
        expect(content.get_by_role("heading", name="Nothing here yet")).to_be_visible()
        self._go(page, "#/graph")
        expect(content.get_by_role("heading", name="Your ideas will meet here")).to_be_visible()
        expect(content.locator("[data-prks-role='graph-fit']")).to_be_hidden()
        self._go(page, "#/search?q=kantt&author=bob")
        content.get_by_role("button", name="Search all fields").click()
        page.wait_for_function("() => location.hash === '#/search?any=1&q=kantt'")

    def test_the_pictures_stand_still_when_the_person_wants_it(self):
        from playwright.sync_api import expect

        page, _context = self._start()
        moving = """() => document.getAnimations().filter(a =>
            a.effect.target.closest('.prks-picture') && a.playState === 'running').length"""
        self._go(page, "#/works/W-gone")
        state = page.locator(_STATE % "missing")
        state.wait_for()
        self.assertGreater(page.evaluate(moving), 0)
        page.emulate_media(reduced_motion="reduce")
        page.wait_for_function(f"() => ({moving})() === 0")
        expect(state.get_by_role("button", name="Stop animations")).to_have_count(0)

        page.locator(".settings-btn").click()
        choice = page.locator("[data-prks-animations-choice='on']")
        choice.click()
        expect(choice).to_have_attribute("aria-pressed", "true")
        self.assertGreater(page.evaluate(moving), 0)
        page.keyboard.press("Escape")
        page.emulate_media(reduced_motion="no-preference")
        state.get_by_role("button", name="Stop animations").click()
        page.wait_for_function(f"() => ({moving})() === 0")
        page.reload()
        state.wait_for()
        page.wait_for_function(f"() => ({moving})() === 0")

    def test_a_switch_hides_the_stop_button_on_this_device(self):
        import psycopg
        from playwright.sync_api import expect

        page, context = self._start()
        with psycopg.connect(require(self.server.library).fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        page.wait_for_selector("#sidebar")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")
        self._go(page, "#/works/W-gone")
        stop = page.locator(_STATE % "missing").get_by_role("button", name="Stop animations")
        expect(stop).to_be_visible()
        other = context.new_page()
        other.goto(self.server.origin + "/#/works/W-gone")
        other_state = other.locator(_STATE % "missing")
        other_stop = other_state.get_by_role("button", name="Stop animations")
        expect(other_stop).to_be_visible()

        context.set_offline(True)
        page.locator(".settings-btn").click()
        switch = page.get_by_role("switch", name="Show “Stop animations” below moving pictures")
        expect(switch).to_have_attribute("aria-checked", "true")
        switch.focus()
        page.keyboard.press("Space")
        expect(switch).to_have_attribute("aria-checked", "false")
        expect(stop).to_have_count(0)
        expect(other_stop).to_have_count(0)
        expect(page.locator("[data-prks-animations-choice='system']")).to_have_attribute("aria-pressed", "true")
        context.set_offline(False)
        other.reload()
        other_state.wait_for()
        expect(other_stop).to_have_count(0)
        switch.click()
        expect(stop).to_be_visible()
        expect(other_stop).to_be_visible()
