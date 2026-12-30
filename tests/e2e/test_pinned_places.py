"""Places pinned to the sidebar (#2388)."""
from __future__ import annotations

import os
import unittest

import psycopg

from tests.e2e.fixtures import WORK_A_TITLE, open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.postgres_identity import OWNER_LOGIN, sign_in
from tests.narrowing import require

FOLDER = "Harbour records"
PROJECT = "Coast thesis"


def _seed(root):
    from backend.domain.organization import folder_commands
    from backend.domain.projects import commands as project_commands
    from backend.storage.config import StorageConfig
    from tests.acting_context import current_context
    from tests.request_keys import test_key

    ids = seed_library(root)
    db = open_library(StorageConfig.for_testing(root))
    ctx = current_context()
    project = project_commands.create(db.database, ctx, {"title": PROJECT}, test_key("POST /api/projects"))
    return {**ids, "folder": folder_commands.create(db.database, ctx, FOLDER),
            "project": project["id"] if isinstance(project, dict) else project}


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class PinnedPlacesTests(unittest.TestCase):
    def start(self, **options):
        server = AppServer(seed_fn=_seed, **options)
        self.addCleanup(server.stop_later)
        server.start()
        return server

    def browser(self, server):
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return page

    def signed_in(self, server, login, **options):
        context = _BROWSER.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        answer = sign_in(context.request, server.origin, server.library, login)
        self.assertEqual(answer.status, 200, answer.text())
        page = context.new_page()
        page.goto(server.origin + "/")
        page.locator(".prks-folder-library").wait_for()
        return page

    def rows(self, page):
        return page.locator("#sidebar .pinned-places__row")

    def pin_page(self, page, hash_, title):
        page.evaluate("(hash) => { prksNavigate(hash); }", hash_)
        page.wait_for_function("(title) => document.title.includes(title)", arg=title)
        button = page.locator(".prks-pin-button").locator("visible=true").first
        with page.expect_response(lambda r: r.url.endswith("/api/pins") and r.request.method == "PUT" and r.ok):
            button.click()

    def saved(self, page):
        return page.expect_response(lambda r: r.url.endswith("/api/pins") and r.request.method == "PUT" and r.ok)

    def pin_three(self, server, page):
        ids = server.ids
        self.pin_page(page, f"#/folders/{ids['folder']}", FOLDER)
        self.pin_page(page, f"#/projects/{ids['project']}", PROJECT)
        self.pin_page(page, f"#/works/{ids['work_a']}", WORK_A_TITLE)

    def test_pins_are_in_every_browser_and_the_open_one_is_current(self):
        from playwright.sync_api import expect

        server = self.start()
        page = self.browser(server)
        expect(page.locator("#sidebar")).not_to_contain_text("Pinned")
        self.pin_three(server, page)
        expect(self.rows(page)).to_have_text([FOLDER, PROJECT, WORK_A_TITLE])

        other = self.browser(server)
        expect(self.rows(other)).to_have_text([FOLDER, PROJECT, WORK_A_TITLE])
        self.rows(other).nth(0).locator("a").click()
        expect(other.locator("#sidebar [aria-current='page']")).to_have_text([FOLDER])
        expect(other.locator(".prks-tile--main .prks-pin-button").first).to_have_attribute("aria-pressed", "true")

        other.keyboard.press("Control+k")
        pinned = other.locator("#prks-command-palette").get_by_role("group", name="Pinned").locator("[role='option']")
        expect(pinned).to_have_count(3)
        expect(pinned.nth(0)).to_contain_text(FOLDER)
        with self.saved(page):
            page.locator(".prks-pin-button").locator("visible=true").first.click()
        other.evaluate("() => prksPins.refresh()")
        expect(pinned).to_have_count(2)

    def test_the_menu_and_a_drag_change_the_order(self):
        from playwright.sync_api import expect

        server = self.start()
        page = self.browser(server)
        self.pin_three(server, page)
        rows = self.rows(page)
        rows.nth(0).locator("a").focus()
        page.keyboard.press("Shift+F10")
        expect(page.locator("[data-pin-menu='up']")).to_have_count(0)
        with self.saved(page):
            page.locator("[data-pin-menu='down']").click()
        expect(rows).to_have_text([PROJECT, FOLDER, WORK_A_TITLE])
        expect(rows.nth(1).locator("a")).to_be_focused()

        start = require(rows.nth(2).bounding_box())
        end = require(rows.nth(0).bounding_box())
        page.mouse.move(start["x"] + 60, start["y"] + 15)
        page.mouse.down()
        page.mouse.move(start["x"] + 60, start["y"] + 5, steps=3)
        page.mouse.move(end["x"] + 60, end["y"] + 4, steps=8)
        with self.saved(page):
            page.mouse.up()
        expect(rows).to_have_text([WORK_A_TITLE, PROJECT, FOLDER])

        rows.nth(1).click(button="right")
        with self.saved(page):
            page.locator("[data-pin-menu='unpin']").click()
        page.reload()
        expect(rows).to_have_text([WORK_A_TITLE, FOLDER])

    def test_a_pin_made_offline_is_sent_later(self):
        from playwright.sync_api import expect

        server = self.start()
        page = self.browser(server)
        self.pin_page(page, f"#/folders/{server.ids['folder']}", FOLDER)
        page.context.set_offline(True)
        page.locator(".prks-tile--main .prks-pin-button").first.click()
        expect(self.rows(page)).to_have_count(0)
        page.locator(".prks-tile--main .prks-pin-button").first.click()
        expect(self.rows(page)).to_have_text([FOLDER])
        self.rows(page).get_by_role("link").press("Shift+F10")
        page.locator("[data-pin-menu='unpin']").press("Enter")
        expect(self.rows(page)).to_have_count(0)
        expect(page.locator("#sidebar .nav-menu .nav-link:not([data-pin] *)").first).to_be_focused()
        page.locator(".prks-tile--main .prks-pin-button").first.click()
        page.locator(".prks-tile--main .prks-pin-button").first.click()
        with self.saved(page):
            page.context.set_offline(False)
        other = self.browser(server)
        self.pin_page(other, f"#/projects/{server.ids['project']}", PROJECT)
        expect(self.rows(other)).to_have_text([PROJECT])

    def test_a_reader_has_pins_of_their_own_also_on_a_phone(self):
        from playwright.sync_api import expect

        server = self.start(auth="session", members=("reader",))
        self.pin_page(self.signed_in(server, OWNER_LOGIN), f"#/projects/{server.ids['project']}", PROJECT)
        with psycopg.connect(require(server.library).fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader' WHERE role = 'editor'")
        page = self.signed_in(server, "reader", viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
        self.pin_page(page, f"#/folders/{server.ids['folder']}", FOLDER)
        page.locator(".prks-quick-nav [aria-controls=sidebar]").tap()
        expect(self.rows(page)).to_have_text([FOLDER])
        box = require(self.rows(page).nth(0).bounding_box())
        self.assertGreaterEqual(box["height"], 44)
        page.locator("#sidebar .pinned-places__row button").tap()
        expect(page.locator("[data-pin-menu='unpin']")).to_be_visible()

    def test_the_rail_shows_the_first_four_only_in_a_high_window(self):
        from playwright.sync_api import expect

        server = self.start()
        page = self.browser(server)
        self.pin_three(server, page)
        page.set_viewport_size({"width": 820, "height": 1180})
        rail = page.locator(".prks-quick-nav .rail-pin")
        expect(rail).to_have_text([FOLDER, PROJECT, WORK_A_TITLE])
        expect(rail.nth(0)).to_be_visible()
        page.set_viewport_size({"width": 820, "height": 700})
        expect(rail.nth(0)).to_be_hidden()
