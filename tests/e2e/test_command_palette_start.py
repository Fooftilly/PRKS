"""Search or jump before typing, its settings and actions, and its key hints (#2389, #2271, #2189)."""
from __future__ import annotations

import os
import re
import unittest

import psycopg

from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.postgres_identity import OWNER_LOGIN, sign_in

_OPTION = "#prks-command-palette [role='option']"


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class CommandPaletteStartTests(unittest.TestCase):
    def start(self, **options):
        server = AppServer(seed_fn=seed_library, **options)
        self.addCleanup(server.stop_later)
        server.start()
        return server, self.browser(server, OWNER_LOGIN if options else None)

    def browser(self, server, login=None):
        if login is None:
            page, context, collector = open_app_page(_BROWSER, server.origin)
            self.addCleanup(context.close)
            self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
            return page
        context = _BROWSER.new_context(service_workers="block")
        self.addCleanup(context.close)
        answer = sign_in(context.request, server.origin, server.library, login)
        self.assertEqual(answer.status, 200, answer.text())
        page = context.new_page()
        page.goto(server.origin + "/")
        page.locator(".prks-folder-library").wait_for()
        return page

    def visit(self, page, hash_, text):
        """Opens a page and waits until the server has it in its list."""
        with page.expect_response(lambda r: r.url.endswith("/api/activity") and r.request.method == "PUT" and r.ok):
            page.evaluate("(hash) => { prksNavigate(hash); }", hash_)
        page.wait_for_function("(text) => document.title.includes(text)", arg=text)

    def open(self, page):
        from playwright.sync_api import expect

        page.keyboard.press("Control+k")
        expect(page.locator("#prks-command-palette-input")).to_be_focused()

    def rows(self, page, group):
        return page.locator("#prks-command-palette").get_by_role("group", name=group).locator("[role='option']")

    def test_the_last_file_is_one_key_away_in_every_browser_also_offline(self):
        from playwright.sync_api import expect

        server, page = self.start()
        work_a, work_b = (f"#/works/{server.ids[name]}" for name in ("work_a", "work_b"))
        self.visit(page, work_a, WORK_A_TITLE)
        self.visit(page, work_b, WORK_B_TITLE)
        self.open(page)
        # The open file is left out.
        first = self.rows(page, "Continue").first
        expect(first).to_contain_text(WORK_A_TITLE)
        expect(first).to_contain_text("today")
        expect(first).to_have_attribute("aria-selected", "true")
        page.keyboard.press("Enter")
        page.wait_for_function("(hash) => location.hash === hash", arg=work_a)

        other = self.browser(server)
        self.open(other)
        expect(self.rows(other, "Continue")).to_have_count(2)
        other.keyboard.press("Escape")
        other.context.set_offline(True)
        self.open(other)
        expect(self.rows(other, "Continue").first).to_contain_text(WORK_A_TITLE)

    def test_a_file_made_and_opened_offline_is_in_continue_after_it_synchronizes(self):
        from playwright.sync_api import expect

        server, page = self.start()
        page.context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.evaluate("""async () => {
            const { create } = await prksSync.store.createWork({
                title: 'Made Offline', status: 'Not Started', abstract: '', author_text: '', year: '', published_date: '',
                urldate: '', private_notes: '', thumb_url: '', folder_id: '', playlist_id: '', roles: [],
                source: { kind: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
            });
            prksNavigate('#/works/' + create.entity_id);
        }""")
        page.wait_for_function("() => document.title.includes('Made Offline')")
        page.evaluate("() => prksNavigate('#/folders')")
        self.open(page)
        expect(self.rows(page, "Continue")).to_have_text([re.compile("Made Offline")])
        page.keyboard.press("Escape")
        with page.expect_response(lambda r: r.url.endswith("/api/activity") and '"work"' in (r.request.post_data or "")):
            page.context.set_offline(False)
            page.evaluate("() => window.dispatchEvent(new Event('online'))")
        other = self.browser(server)
        self.open(other)
        expect(self.rows(other, "Continue")).to_have_text([re.compile("Made Offline")])

    def test_a_search_comes_back_with_its_count_until_it_is_cleared_everywhere(self):
        from playwright.sync_api import expect

        server, page = self.start()
        search = "#/search?any=1&q=alpha"
        with page.expect_response(lambda r: r.url.endswith("/api/activity") and r.request.method == "PUT"):
            page.evaluate("(hash) => { prksNavigate(hash); }", search)
        page.evaluate("() => { prksNavigate('#/folders'); }")
        page.locator(".prks-folder-library").wait_for()
        self.open(page)
        row = self.rows(page, "Last searches").first
        expect(row).to_contain_text("alpha")
        expect(row).to_contain_text("result")
        row.click()
        page.wait_for_function("(hash) => location.hash === hash", arg=search)
        self.open(page)
        clear = page.get_by_role("button", name="Clear last searches")
        # The button is reached with Tab, after the field and Close.
        for _ in range(4):
            if clear.evaluate("(button) => button === document.activeElement"):
                break
            page.keyboard.press("Tab")
        expect(clear).to_be_focused()
        with page.expect_response(lambda r: r.url.endswith("/api/activity") and r.request.method == "PUT" and r.ok):
            page.keyboard.press("Enter")
        expect(clear).to_have_count(0)
        expect(page.locator("#prks-command-palette-input")).to_be_focused()
        other = self.browser(server)
        with other.expect_response(lambda r: r.url.endswith("/api/activity")):
            self.open(other)
        expect(self.rows(other, "Create").first).to_be_visible()
        expect(self.rows(other, "Last searches")).to_have_count(0)

    def test_another_member_sees_nothing_of_it_and_a_reader_gets_no_create(self):
        from playwright.sync_api import expect

        server, page = self.start(auth="session", members=("reader",))
        self.visit(page, f"#/works/{server.ids['work_a']}", WORK_A_TITLE)
        assert server.library is not None
        with psycopg.connect(server.library.fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader' WHERE role = 'editor'")
        reader = self.browser(server, "reader")
        with reader.expect_response(lambda r: r.url.endswith("/api/activity")):
            self.open(reader)
        expect(reader.locator(_OPTION).first).to_contain_text("Recent")
        for group in ("Continue", "Create"):
            expect(self.rows(reader, group)).to_have_count(0)
        reader.keyboard.press("Escape")
        self.visit(reader, f"#/works/{server.ids['work_b']}", WORK_B_TITLE)
        reader.evaluate("() => { prksNavigate('#/folders'); }")
        reader.locator(".prks-folder-library").wait_for()
        self.open(reader)
        expect(self.rows(reader, "Continue")).to_have_count(1)

    def test_settings_pages_and_the_theme_open_by_other_words(self):
        from playwright.sync_api import expect

        _server, page = self.start()
        self.open(page)
        field = page.locator("#prks-command-palette-input")
        field.fill("dark")
        expect(page.locator(_OPTION).first).to_contain_text("Theme: Dark")
        page.keyboard.press("Enter")
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        self.open(page)
        field.fill("password")
        expect(page.locator(_OPTION).first).to_contain_text("Settings › Account")
        page.keyboard.press("Enter")
        expect(page.locator("#prks-settings-tab-account")).to_have_attribute("aria-selected", "true")
        page.locator("#prks-settings-tab-general").click()
        expect(page.locator("[data-prks-theme='dark']")).to_have_attribute("aria-pressed", "true")
        # Without this setting no search is kept.
        with page.expect_response(lambda r: r.url.endswith("/api/activity") and r.request.method == "PUT" and r.ok):
            page.locator("#prks-setting-keep-searches").click()
        expect(page.locator("#prks-setting-keep-searches")).to_have_attribute("aria-checked", "false")

    def test_an_action_says_why_it_is_not_available_offline(self):
        from playwright.sync_api import expect

        _server, page = self.start()
        page.context.set_offline(True)
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        self.open(page)
        page.locator("#prks-command-palette-input").fill("download backup")
        action = page.locator(_OPTION).first
        expect(action).to_contain_text("Needs a connection to PRKS")
        expect(action).to_have_attribute("aria-disabled", "true")
        page.keyboard.press("Enter")
        expect(page.locator("#prks-command-palette")).to_be_visible()

    def test_the_keys_stand_in_boxes_and_the_phone_shows_none(self):
        from playwright.sync_api import expect

        server, page = self.start()
        self.visit(page, f"#/works/{server.ids['work_a']}", WORK_A_TITLE)
        page.evaluate("() => { prksNavigate('#/folders'); }")
        page.locator(".prks-folder-library").wait_for()
        self.open(page)
        hints = page.locator("#prks-command-palette-hints")
        expect(hints.get_by_text("Split")).to_be_visible()
        self.assertGreaterEqual(hints.locator("kbd:visible").count(), 7)
        self.rows(page, "Create").first.hover()
        for _ in range(self.rows(page, "Continue").count()):
            page.keyboard.press("ArrowDown")
        expect(hints.get_by_text("Split")).to_have_count(0)
        for width in (390, 820):
            page.set_viewport_size({"width": width, "height": 844})
            panel = page.locator(".prks-command-palette__panel")
            self.assertTrue(panel.evaluate("(panel) => panel.scrollWidth <= panel.clientWidth"))
        page.set_viewport_size({"width": 390, "height": 844})
        expect(hints.locator("kbd:visible")).to_have_count(0)
