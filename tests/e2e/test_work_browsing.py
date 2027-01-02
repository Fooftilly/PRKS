"""Work Browsing V1 — shared card/list density, thumb states, preview."""
from __future__ import annotations

import os
import re
import unittest

from backend.storage.config import StorageConfig
from tests.acting_context import current_context
from tests.e2e.fixtures import (
    FOLDER_CHILD_TITLE,
    FOLDER_PARENT_TITLE,
    LONG_LIST_LENGTH,
    WORK_A_TITLE,
    WORK_B_TITLE,
    open_library,
    seed_folders_library,
    seed_long_lists_library,
)
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.narrowing import require


CHAPTERS = ("Chapter 1", "Chapter 2", "Chapter 10", "Chapter 11", "Closing note")


def seed_chapters(storage_root: str) -> dict:
    """One folder with entries without a PDF. The oldest book was added first."""
    from backend.domain.organization import folder_commands
    from tests import works_fixtures

    db = open_library(StorageConfig.for_testing(storage_root))
    ctx = current_context()
    folder = folder_commands.create(db.database, ctx, "Chapters", "", None)
    for title, year in (("Chapter 10", "1999"), ("Chapter 2", "2004"), ("Chapter 11", ""), ("Closing note", "2010"), ("Chapter 1", "1987")):
        work = works_fixtures.add_work(db.database, ctx, db.storage, title, doc_type="article", year=year)
        folder_commands.file_work(db.database, ctx, folder, work)
    return {"folder": folder}


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class WorkBrowsingV1Tests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_folders_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page, server.ids

    def open_folder(self, page, folder_id):
        page.evaluate(
            "id => prksNavigate('#/folders/' + encodeURIComponent(id))",
            folder_id,
        )
        page.wait_for_selector(
            ".prks-tile--main [data-prks-role='folder-detail']", timeout=15000
        )

    def click_list_mode(self, page, *, scope=".prks-tile--main"):
        btn = page.locator(
            f"{scope} [data-prks-role='work-browse-mode'] "
            ".prks-segmented__btn[data-value='List']"
        ).first
        btn.click()
        page.wait_for_selector(
            f"{scope} .work-browse-collection--list", timeout=5000
        )

    def click_cards_mode(self, page, *, scope=".prks-tile--main"):
        btn = page.locator(
            f"{scope} [data-prks-role='work-browse-mode'] "
            ".prks-segmented__btn[data-value='Cards']"
        ).first
        btn.click()
        page.wait_for_selector(
            f"{scope} .work-browse-collection--cards", timeout=5000
        )

    def focus_work_card_link(self, card):
        """Keyboard target is the native work href, not the bulk-selection container."""
        link = card.locator("a.work-card__link").first
        self.assertEqual(link.count(), 1)
        link.focus()

    def test_a_tiled_folder_layout_toggle_takes_arrow_keys(self):
        _server, page, ids = self.start()
        self.open_folder(page, ids["folder_parent"])
        page.evaluate(
            "id => prksNavigate('#/folders/' + encodeURIComponent(id), { target: 'tile' })",
            ids["folder_child"],
        )
        page.wait_for_selector(
            f".prks-tile--secondary .project-card--work-card[data-work-id='{ids['work_b']}']",
            timeout=15000,
        )
        page.wait_for_function("() => document.activeElement?.matches('.prks-tile--secondary')")
        # Each pane renders the toggle with the same hidden input id.
        self.assertEqual(
            page.locator("[data-prks-role='work-browse-mode'] input#prks-work-browse-mode-folder-files").count(), 2
        )
        toggle = page.locator(".prks-tile--secondary [data-prks-role='work-browse-mode']")
        toggle.locator("[role='radio'][aria-checked='true']").focus()
        page.keyboard.press("ArrowRight")
        focused = page.evaluate("() => document.activeElement.dataset.value")
        self.assertEqual(focused, "List")
        self.assertEqual(toggle.locator("[role='radio'][aria-checked='true']").get_attribute("data-value"), "List")
        self.assertEqual(toggle.locator("[role='radio'][tabindex='0']").get_attribute("data-value"), "List")
        page.wait_for_selector(".prks-tile--secondary .work-browse-collection--list", timeout=5000)

    def open_ready_folder(self, page, ids):
        self.open_folder(page, ids["folder_parent"])
        card = page.locator(f".prks-tile--main .project-card--work-card[data-work-id='{ids['work_a']}']")
        card.locator(".work-card__thumb--ready").wait_for(timeout=15000)
        return card

    def test_the_preview_opens_on_request_and_shows_a_page_to_read(self):
        """#2206: nothing opens under the pointer; the button and P open a page of twice the height."""
        from playwright.sync_api import expect

        _server, page, ids = self.start()
        page.set_viewport_size({"width": 1440, "height": 900})
        card = self.open_ready_folder(page, ids)
        link = card.locator("a.work-card__link")
        button = card.locator(".work-card__preview-btn")
        dialog = page.locator("#work-preview-modal")
        expect(button).to_have_css("opacity", "0")

        card.locator(".work-card__thumb").hover()
        expect(button).to_have_css("opacity", "1")
        expect(dialog).to_be_hidden()

        button.click()
        expect(dialog.get_by_role("heading", name=WORK_A_TITLE)).to_be_visible()
        expect(dialog).to_contain_text("PDF page 1")
        image = dialog.locator("img")
        expect(image).to_have_js_property("complete", True)
        shown = image.evaluate("el => [el.getBoundingClientRect().height, el.naturalWidth / el.naturalHeight]")
        on_card = card.locator(".work-card__thumb img").evaluate(
            "(el, ratio) => Math.min(el.clientHeight, el.clientWidth / ratio)", shown[1]
        )
        self.assertGreaterEqual(shown[0], 2 * on_card)
        self.assertGreater(shown[0], 500)
        page.set_viewport_size({"width": 1440, "height": 1300})
        expect(image).to_have_js_property("clientWidth", image.evaluate("el => el.naturalWidth"))
        page.set_viewport_size({"width": 1440, "height": 900})
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(button).to_be_focused()

        link.focus()
        page.keyboard.press("p")
        expect(dialog.get_by_role("button", name="Open file")).to_be_focused()
        page.keyboard.press("p")
        expect(dialog).to_be_hidden()
        expect(link).to_be_focused()

        page.keyboard.press("p")
        expect(dialog).to_be_visible()
        page.mouse.click(5, 450)
        expect(dialog).to_be_hidden()

        page.keyboard.press("p")
        expect(dialog).to_be_visible()
        page.evaluate("history.back()")
        expect(dialog).to_be_hidden()

    def test_open_file_in_the_preview_uses_the_pane_of_the_card(self):
        from playwright.sync_api import expect

        _server, page, ids = self.start()
        self.open_folder(page, ids["folder_child"])
        page.evaluate(
            "id => prksNavigate('#/folders/' + encodeURIComponent(id), { target: 'tile' })", ids["folder_parent"]
        )
        card = page.locator(f".prks-tile--secondary .project-card--work-card[data-work-id='{ids['work_a']}']")
        card.locator(".work-card__thumb--ready").wait_for(timeout=15000)
        card.locator("a.work-card__link").focus()
        page.keyboard.press("p")
        page.locator("#work-preview-modal").get_by_role("button", name="Open file").click()
        expect(page.locator("#work-preview-modal")).to_be_hidden()
        page.locator(".prks-tile--secondary .work-detail").wait_for(timeout=15000)
        expect(page.locator(".prks-tile--main [data-prks-role='folder-detail']")).to_be_visible()

    def test_select_mode_shows_selection_only_on_selected_cards(self):
        """#2205: a card under the pointer keeps its plain fill, and no preview opens."""
        from playwright.sync_api import expect

        _server, page, ids = self.start()
        card = self.open_ready_folder(page, ids)
        page.locator(".prks-tile--main .prks-work-select-btn").first.click()
        checkbox = card.locator(".work-card__checkbox")
        token = """name => {
          const probe = document.body.appendChild(document.createElement('i'));
          probe.style.backgroundColor = `var(${name})`;
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return color;
        }"""
        for theme in ("light", "dark"):
            page.evaluate("theme => { document.documentElement.dataset.theme = theme; }", theme)
            card.locator(".card-title").hover()
            expect(checkbox).not_to_be_checked()
            expect(card).to_have_css("background-color", page.evaluate(token, "--surface"))
            card.locator(".card-title").click()
            expect(checkbox).to_be_checked()
            expect(card).to_have_css("background-color", page.evaluate(token, "--surface-selected"))
            card.locator(".card-title").click()
            expect(checkbox).not_to_be_checked()
        card.locator(".work-card__thumb").hover()
        expect(card.locator(".work-card__preview-btn")).to_be_hidden()
        card.locator("a.work-card__link").focus()
        page.keyboard.press("p")
        expect(page.locator("#work-preview-modal")).to_be_hidden()

    def test_folder_list_open_nav_mode_coherent(self):
        """Acceptance: Folder A list → open → Folder B → mode sticks → cards."""
        server, page, ids = self.start()
        parent = ids["folder_parent"]
        child = ids["folder_child"]

        self.open_folder(page, parent)
        page.wait_for_selector(
            f".prks-tile--main .project-card--work-card[data-work-id='{ids['work_a']}']",
            timeout=10000,
        )
        self.assertTrue(
            page.locator(".prks-tile--main .work-browse-collection--cards").count() >= 1
        )
        self.assertTrue(
            page.locator(
                ".prks-tile--main [data-prks-role='work-browse-mode']"
            ).count()
            >= 1
        )

        self.click_list_mode(page)
        mode = page.evaluate("() => prksGetWorkBrowseMode()")
        self.assertEqual(mode, "list")

        card = page.locator(
            f".prks-tile--main .project-card--work-card[data-work-id='{ids['work_a']}']"
        ).first
        # Open Work via Enter — native href.
        self.focus_work_card_link(card)
        page.keyboard.press("Enter")
        page.wait_for_function(
            "id => location.hash === '#/works/' + encodeURIComponent(id)",
            arg=ids["work_a"],
            timeout=15000,
        )
        page.wait_for_selector(".prks-tile--main .work-detail", timeout=15000)

        # Folder B via in-app Folder detail / Library Nav tree (child).
        self.open_folder(page, child)
        page.wait_for_selector(
            f".prks-tile--main .project-card--work-card[data-work-id='{ids['work_b']}']",
            timeout=10000,
        )
        # Preference survived navigation — still list.
        self.assertEqual(page.evaluate("() => prksGetWorkBrowseMode()"), "list")
        self.assertTrue(
            page.locator(".prks-tile--main .work-browse-collection--list").count() >= 1
        )
        self.assertIn(FOLDER_CHILD_TITLE, page.locator(".prks-tile--main .prks-page-title").first.inner_text())

        self.click_cards_mode(page)
        self.assertEqual(page.evaluate("() => prksGetWorkBrowseMode()"), "cards")
        self.assertTrue(
            page.locator(".prks-tile--main .work-browse-collection--cards").count() >= 1
        )

        # Thumb lifecycle classes exist on PDF cards (loading or ready; not blank ambiguity).
        states = page.evaluate(
            """() => Array.from(
                document.querySelectorAll(
                  '.prks-tile--main .work-card__thumb[data-prks-thumb-state]'
                )
              ).map(el => el.getAttribute('data-prks-thumb-state'))"""
        )
        self.assertTrue(states, "expected thumb state attributes")
        for s in states:
            self.assertIn(s, ("loading", "ready", "error", "empty"))

        # Recent also inherits the shared preference without a second renderer.
        page.evaluate("() => prksNavigate('#/recent')")
        page.wait_for_selector(
            ".prks-tile--main [data-prks-role='work-browse-mode']", timeout=10000
        )
        self.assertEqual(page.evaluate("() => prksGetWorkBrowseMode()"), "cards")
        # work_a was opened earlier — Recent must show its card in the shared collection.
        page.wait_for_selector(
            f".prks-tile--main .work-browse-collection--cards "
            f"[data-work-id='{ids['work_a']}']",
            timeout=10000,
        )

        # Mode switch does not issue a new Works catalog fetch.
        # Switching list↔cards is class-only; prove no /api/works burst.
        self.open_folder(page, parent)
        page.wait_for_selector(".prks-tile--main .work-browse-collection", timeout=10000)

        seen = []

        def on_req(req):
            url = req.url or ""
            if (
                "/api/works" in url
                and "/thumbnail" not in url
                and "/opened" not in url
                and "/metadata-state" not in url
            ):
                seen.append(url)

        page.on("request", on_req)
        self.addCleanup(lambda: page.remove_listener("request", on_req))
        self.click_list_mode(page)
        self.click_cards_mode(page)
        # Let any async mode-change work settle before asserting silence.
        page.evaluate(
            "() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)))"
        )
        self.assertEqual(seen, [], "mode switch must not refetch Works")

        _ = (FOLDER_PARENT_TITLE, WORK_A_TITLE, WORK_B_TITLE)  # titles used via locators/ids


if __name__ == "__main__":
    unittest.main()


LONG_LIST = 804


def seed_large_library(storage_root: str) -> dict:
    """One folder with a long file list, after many folders of its level, and a folder inside it."""
    from backend.domain.organization import folder_commands
    from tests import works_fixtures

    db = open_library(StorageConfig.for_testing(storage_root))
    ctx = current_context()
    for number in range(40):
        folder_commands.create(db.database, ctx, f"Folder {number}")
    folder = folder_commands.create(db.database, ctx, "Zeta")
    inner = folder_commands.create(db.database, ctx, "Zeta inside", "", folder)
    for number in range(1, LONG_LIST + 1):
        title = f"Study {number}" + (" of memory" if number % 100 == 0 else "")
        work = works_fixtures.add_work(db.database, ctx, db.storage, title, status="Not Started", doc_type="article")
        folder_commands.file_work(db.database, ctx, folder, work)
    return {"folder": folder, "inner": inner}


class LongListTests(unittest.TestCase):
    """A long list draws its first files, works on all of them, and keeps its place when the user goes back."""

    def setUp(self):
        self.server = AppServer(seed_fn=seed_large_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()

    def start(self, route):
        page, context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.main = page.locator(".prks-tile--main")
        self.cards = self.main.locator(".project-card--work-card")
        self.go(page, route)
        self.cards.first.wait_for(timeout=15000)
        return page

    def go(self, page, route):
        page.evaluate("route => { prksNavigate(route); }", route)

    def test_all_files_work_when_only_the_first_are_drawn(self):
        from playwright.sync_api import expect

        page = self.start("#/progress?status=Not%20Started")
        expect(self.cards).to_have_count(60)
        end = self.main.locator(".prks-work-list-end")
        expect(end.get_by_role("status")).to_have_text(f"60 of {LONG_LIST} files")

        more = end.get_by_role("button", name="Show more files")
        more.scroll_into_view_if_needed()
        expect(self.cards.nth(100)).to_be_attached()
        drawn = self.cards.count()
        more.press("Enter")
        # More files can come by themselves before the key press.
        focused = """cards => cards.findIndex(card => card.contains(document.activeElement))"""
        expect(self.main.locator(".work-card__link:focus")).to_have_count(1)
        self.assertGreaterEqual(self.cards.evaluate_all(focused), drawn)
        self.assertEqual(self.cards.evaluate_all(focused) % 60, 0)

        search = self.main.get_by_role("searchbox")
        search.fill("memory")
        expect(self.cards).to_have_count(LONG_LIST // 100)
        expect(self.main.locator(".prks-work-list-end")).to_be_hidden()
        search.fill("")
        page.get_by_role("button", name="Select", exact=True).click()
        page.get_by_role("button", name="All", exact=True).click()
        expect(page.locator("#prks-bulk-toolbar [role='status']")).to_have_text(f"{LONG_LIST} selected")

    def test_back_returns_to_the_same_file_and_search_text(self):
        from playwright.sync_api import expect

        page = self.start("#/progress?status=Not%20Started")
        for drawn in (60, 120):
            self.main.locator(".prks-work-list-end").scroll_into_view_if_needed()
            expect(self.cards.nth(drawn)).to_be_attached()
        card = self.cards.nth(150).locator(".work-card__link")
        card.scroll_into_view_if_needed()
        address, before = card.get_attribute("href"), card.bounding_box()
        card.click()
        expect(self.main.get_by_role("heading", level=1)).to_have_text("Study 151")
        page.go_back()
        back = self.main.locator(f'.work-card__link[href="{address}"]')
        expect(back).to_be_focused()
        self.assertAlmostEqual(back.bounding_box()["y"], before["y"], delta=2)

        self.go(page, "#/folders/" + self.server.ids["folder"])
        search = self.main.get_by_role("searchbox", name="Search files")
        search.fill("memory")
        expect(self.cards).to_have_count(LONG_LIST // 100)
        self.cards.nth(5).locator(".work-card__link").click()
        expect(search).to_have_count(0)
        page.go_back()
        expect(search).to_have_value("memory")
        expect(self.cards).to_have_count(LONG_LIST // 100)

        self.go(page, "#/recent")
        expect(self.main.get_by_role("heading", level=1)).to_have_text("Recent")
        self.go(page, "#/folders/" + self.server.ids["folder"])
        expect(search).to_have_value("")
        expect(self.cards).to_have_count(60)

    def test_back_finds_a_file_that_moved_after_the_drawn_ones(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        expect(self.cards).to_have_count(60)
        card = self.cards.first.locator(".work-card__link")
        address = card.get_attribute("href")
        card.click()
        expect(self.main.get_by_role("heading", level=1)).to_contain_text("Study")

        def rename(route):
            answer = route.fetch()
            folder = answer.json()
            next(work for work in folder["works"] if address.endswith(work["id"]))["title"] = "Zettel"
            route.fulfill(response=answer, json=folder)

        page.route("**/api/folders/" + self.server.ids["folder"] + "*", rename)
        page.go_back()
        back = self.main.locator(f'.work-card__link[href="{address}"]')
        expect(back).to_be_focused()
        expect(back).to_be_in_viewport()
        self.assertGreater(self.cards.count(), 700)
        page.unroute_all(behavior="wait")

    def test_a_refresh_keeps_the_search_text_of_now(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        search = self.main.get_by_role("searchbox", name="Search files")
        search.fill("memory")
        self.cards.first.locator(".work-card__link").click()
        expect(search).to_have_count(0)
        page.go_back()
        expect(search).to_have_value("memory")
        search.fill("study 80")
        expect(self.cards).to_have_count(13)
        page.evaluate("() => prksRenderTabRoute(prksGetMainTabContext(), location.hash, { internalRefresh: true })")
        expect(search).to_have_value("study 80")
        expect(self.cards).to_have_count(13)

    def test_back_waits_for_the_recently_added_files(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        self.go(page, "#/folders")
        self.main.get_by_role("tab", name="Recently added").click()
        search = self.main.locator("#prks-folder-library-files-search")
        search.fill("study")
        # Files that were added in the same second come in a random order.
        card = self.cards.filter(has_not_text="of memory").nth(45).locator(".work-card__link")
        card.scroll_into_view_if_needed()
        address, before = card.get_attribute("href"), card.bounding_box()
        card.click()
        expect(self.main.get_by_role("heading", level=1)).to_contain_text("Study")
        held = []
        page.route("**/api/recently-added*", lambda route: held.append(route))
        with page.expect_request("**/api/recently-added*"):
            page.go_back()
        expect(self.main.get_by_role("tab", name="Recently added")).to_be_visible()
        expect(self.cards).to_have_count(0)
        for route in held:
            route.continue_()
        back = self.main.locator(f'.prks-folder-library__pane:not(.is-hidden) .work-card__link[href="{address}"]')
        expect(back).to_be_focused()
        self.assertAlmostEqual(back.bounding_box()["y"], before["y"], delta=2)

        expect(search).to_have_value("study")
        search.fill("memory")
        expect(back).to_have_count(0)
        self.main.get_by_role("tab", name="Folders").click()
        self.go(page, "#/recent")
        expect(self.main.get_by_role("heading", level=1)).to_have_text("Recent")
        self.go(page, "#/folders")
        self.main.get_by_role("tab", name="Recently added").click()
        expect(search).to_have_value("")

    def test_a_tab_chosen_while_the_page_refreshes_stays(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        self.go(page, "#/folders")
        recent = self.main.get_by_role("tab", name="Recently added")
        expect(recent).to_be_visible()
        page.evaluate("""async () => {
            const load = window.fetch;
            window.fetch = (...args) => {
                window.fetch = load;
                document.querySelector('.prks-folder-library__tabs [data-tab="recently-added"]').click();
                return load(...args);
            };
            await prksRenderTabRoute(prksGetMainTabContext(), location.hash);
        }""")
        expect(recent).to_have_attribute("aria-selected", "true")
        expect(self.cards.first).to_be_visible()

    def test_a_place_chosen_while_the_page_refreshes_stays(self):
        page = self.start("#/folders/" + self.server.ids["folder"])
        self.go(page, "#/folders")
        self.main.get_by_role("tab", name="Recently added").click()
        tops = page.evaluate("""async () => {
            const box = () => document.querySelector('.prks-folder-library__pane:not(.is-hidden) .prks-folder-library__scroll');
            const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
            const scroller = () => [box(), document.getElementById('main-content')].find(el => el.scrollHeight > el.clientHeight + 900);
            while (!scroller()) await frame();
            scroller().scrollTop = 200;
            await frame();
            const load = window.fetch;
            window.fetch = async (...args) => {
                window.fetch = load;
                scroller().scrollTop = 800;
                await frame();
                return load(...args);
            };
            await prksRenderTabRoute(prksGetMainTabContext(), location.hash);
            await frame();
            await frame();
            return [scroller().scrollTop, window.fetch === load];
        }""")
        self.assertEqual(tops, [800, True])

    def test_back_opens_the_tab_of_that_visit_of_the_folder_library(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        self.go(page, "#/folders")
        recent, folders = (self.main.get_by_role("tab", name=name) for name in ("Recently added", "Folders"))
        recent.click()
        card = self.cards.first.locator(".work-card__link")
        address = card.get_attribute("href")
        card.click()
        expect(self.main.get_by_role("heading", level=1)).to_contain_text("Study")
        self.go(page, "#/folders")
        folders.click()
        self.go(page, "#/recent")
        expect(self.main.get_by_role("heading", level=1)).to_have_text("Recent")
        page.go_back()
        expect(folders).to_have_attribute("aria-selected", "true")
        page.go_back()
        expect(self.main.get_by_role("heading", level=1)).to_contain_text("Study")
        page.go_back()
        expect(recent).to_have_attribute("aria-selected", "true")
        expect(self.main.locator(f'.prks-folder-library__pane:not(.is-hidden) .work-card__link[href="{address}"]')).to_be_focused()

    def test_each_visit_of_a_list_keeps_its_own_place(self):
        from playwright.sync_api import expect

        folder = "#/folders/" + self.server.ids["folder"]
        page = self.start(folder)
        search = self.main.get_by_role("searchbox", name="Search files")
        for text in ("memory", "study 80"):
            expect(search).to_have_value("")
            search.fill(text)
            self.cards.first.locator(".work-card__link").click()
            expect(search).to_have_count(0)
            if text == "memory":
                self.go(page, folder)
        page.go_back()
        expect(search).to_have_value("study 80")
        page.go_back()
        expect(search).to_have_count(0)
        page.go_back()
        expect(search).to_have_value("memory")

    def test_back_returns_to_the_place_in_the_whole_folder_tree_after_a_filter(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        self.go(page, "#/folders")
        search = self.main.locator("#prks-folder-library-search")
        folders = self.main.locator(".prks-folder-tree__link")
        name = self.main.get_by_role("heading", level=1)
        folder = folders.filter(has_text="Zeta").first
        folder.scroll_into_view_if_needed()
        before = folder.bounding_box()
        folder.click()
        expect(name).to_contain_text("Zeta")
        self.go(page, "#/folders")
        search.fill("Folder 7")
        expect(folders).to_have_count(1)
        folders.click()
        expect(name).to_contain_text("Folder 7")

        page.go_back()
        expect(search).to_have_value("Folder 7")
        page.go_back()
        expect(name).to_contain_text("Zeta")
        page.go_back()
        expect(search).to_have_value("")
        expect(folder).to_be_focused()
        self.assertAlmostEqual(folder.bounding_box()["y"], before["y"], delta=2)

    def test_back_shows_a_file_that_moved_to_the_top_of_recent(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        for number in range(12):
            page.evaluate("id => prksRecordWorkOpened({ id })", self.cards.nth(number).get_attribute("data-work-id"))
        self.go(page, "#/recent")
        card = self.cards.last.locator(".work-card__link")
        card.scroll_into_view_if_needed()
        address = card.get_attribute("href")
        card.click()
        expect(self.main.get_by_role("heading", level=1)).to_contain_text("Study")
        page.go_back()
        back = self.main.locator(f'.work-card__link[href="{address}"]')
        expect(back).to_be_focused()
        expect(back).to_be_in_viewport()

    def test_shift_and_an_arrow_key_pass_the_last_drawn_file(self):
        from playwright.sync_api import expect

        page = self.start("#/progress?status=Not%20Started")
        # Without it, only the keys and the button draw more files.
        page.evaluate("() => { delete window.IntersectionObserver; }")
        self.go(page, "#/folders/" + self.server.ids["folder"])
        expect(self.cards).to_have_count(60)
        page.get_by_role("button", name="Select", exact=True).click()
        self.cards.nth(59).get_by_role("checkbox").focus()
        for number in (60, 61):
            page.keyboard.press("Shift+ArrowDown")
            expect(self.cards.nth(number).get_by_role("checkbox")).to_be_focused()
        expect(page.locator("#prks-bulk-toolbar [role='status']")).to_have_text("3 selected")

    def test_the_folder_list_shows_the_open_folder(self):
        from playwright.sync_api import expect

        page = self.start("#/folders/" + self.server.ids["folder"])
        tree = self.main.locator(".prks-folder-detail__tree-scroll")
        opened = tree.locator('[aria-current="page"]')
        expect(opened).to_contain_text("Zeta")
        expect(opened).to_be_in_viewport(ratio=1)
        self.assertEqual(self.main.locator(".prks-folder-detail__main").evaluate("box => box.scrollTop"), 0)

        place = tree.evaluate("box => box.scrollTop")
        self.assertGreater(place, 0)
        tree.locator(".prks-folder-tree__link", has_text="Folder 39").click()
        expect(opened).to_contain_text("Folder 39")
        self.assertEqual(tree.evaluate("box => box.scrollTop"), place)

        self.go(page, "#/recent")
        expect(self.main.get_by_role("heading", level=1)).to_have_text("Recent")
        self.go(page, "#/folders/" + self.server.ids["inner"])
        expect(opened).to_contain_text("Zeta inside")
        expect(opened).to_be_in_viewport(ratio=1)


class FileOrderTests(unittest.TestCase):
    """One Sort control orders each file list, and a range follows that order."""

    def start(self):
        self.server = AppServer(seed_fn=seed_chapters)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        page, context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return page

    def open(self, page, route):
        page.evaluate("route => { prksNavigate(route); }", route)
        page.locator(".prks-tile--main .prks-work-sort").wait_for(timeout=15000)

    def expect_order(self, page, *titles):
        from playwright.sync_api import expect

        expect(page.locator(".prks-tile--main .card-title")).to_have_text(list(titles))

    def test_a_file_list_keeps_its_own_order(self):
        from playwright.sync_api import expect

        page = self.start()
        folder = "#/folders/" + self.server.ids["folder"]
        self.open(page, folder)
        self.expect_order(page, *CHAPTERS)
        sort = page.get_by_role("combobox", name="Sort by")
        sort.select_option(label="Year")
        self.expect_order(page, "Closing note", "Chapter 2", "Chapter 10", "Chapter 1", "Chapter 11")
        page.get_by_role("button", name="Order: newest first").click()
        self.expect_order(page, "Chapter 1", "Chapter 10", "Chapter 2", "Closing note", "Chapter 11")

        self.open(page, "#/types/article")
        self.expect_order(page, *CHAPTERS)
        page.reload()
        self.open(page, folder)
        expect(sort).to_have_value("year")
        self.expect_order(page, "Chapter 1", "Chapter 10", "Chapter 2", "Closing note", "Chapter 11")

    def test_shift_selects_the_visible_files_between_two_clicks(self):
        from playwright.sync_api import expect

        page = self.start()
        self.open(page, "#/types/article")
        cards = page.locator(".prks-tile--main .project-card--work-card")
        selected = page.locator(".prks-tile--main .work-card__checkbox:checked")
        announced = page.locator("#prks-bulk-toolbar [role='status']")
        page.get_by_role("button", name="Select", exact=True).click()
        cards.nth(0).click()
        cards.nth(3).click(modifiers=["Shift"])
        expect(selected).to_have_count(4)
        expect(announced).to_have_text("4 selected")
        self.assertEqual(page.evaluate("() => String(getSelection())"), "")

        page.get_by_role("button", name="None", exact=True).click()
        page.locator(".prks-tile--main .prks-collection-filter input").fill("Chapter 1")
        expect(cards).to_have_count(3)
        cards.nth(0).click()
        cards.nth(2).locator(".work-card__checkbox").click(modifiers=["Shift"])
        expect(selected).to_have_count(3)

        page.get_by_role("button", name="None", exact=True).click()
        cards.nth(0).click(modifiers=["Shift"])
        expect(selected).to_have_count(1)
        page.get_by_role("button", name="None", exact=True).click()
        cards.nth(0).locator(".work-card__checkbox").focus()
        page.keyboard.press("Shift+ArrowDown")
        expect(selected).to_have_count(2)
        expect(cards.nth(1).locator(".work-card__checkbox")).to_be_focused()

    def test_an_entry_without_a_file_says_so(self):
        from playwright.sync_api import expect

        page = self.start()
        self.open(page, "#/types/article")
        for mode in ("Cards", "List"):
            page.get_by_role("radio", name=mode).click()
            expect(page.locator(f".prks-tile--main .work-browse-collection--{mode.lower()}")).to_be_visible()
            expect(page.locator(".prks-tile--main .work-card__format").first).to_be_visible()
            expect(page.locator(".prks-tile--main .work-card__format").first).to_have_text("No file")


def seed_groups_with_a_member_filter(root):
    from backend.domain.people import group_commands
    from tests import people_fixtures

    database, context = open_library(StorageConfig.for_testing(root)).database, current_context()
    parent = group_commands.create(database, context, "Vienna Circle")
    child = group_commands.create(database, context, "Schlick Seminar", parent)
    for group in (parent, child):
        for name in ("Hahn", "Neurath", "Carnap", "Feigl", "Waismann", "Kraft"):
            group_commands.add_member(database, context, group, people_fixtures.add_person(database, context, "A", name))
    return {"parent": parent, "child": child}


class MemberFilterTests(unittest.TestCase):
    def test_back_restores_the_member_filter_that_has_the_focus(self):
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_groups_with_a_member_filter)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, _ = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        main = page.locator(".prks-tile--main")
        page.evaluate("id => { prksNavigate('#/people/groups/' + id); }", server.ids["child"])
        search = main.get_by_role("searchbox", name="Find a member")
        members = main.locator(".group-detail__members .prks-people-list__link")
        search.fill("carnap")
        expect(members).to_have_count(1)
        page.evaluate("id => { prksNavigate('#/people/groups/' + id); }", server.ids["parent"])
        expect(main.get_by_role("heading", level=1)).to_have_text("Vienna Circle")
        expect(members).to_have_count(6)
        search.fill("neurath")
        expect(search).to_be_focused()
        page.go_back()
        expect(main.get_by_role("heading", level=1)).to_have_text("Schlick Seminar")
        expect(search).to_have_value("carnap")
        expect(members).to_have_text("A Carnap")


def seed_long_lists_and_projects(storage_root: str) -> dict:
    from backend.domain.projects import commands as project_commands
    from tests.request_keys import test_key

    ids = seed_long_lists_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))
    for number in range(1, LONG_LIST_LENGTH + 1):
        project_commands.create(
            db.database, current_context(), {"title": "Project %02d" % number}, test_key("POST /api/projects")
        )
    return ids


class IndexFilterTests(unittest.TestCase):
    """The sidebar opens a list without a filter; Back brings the text back."""

    LISTS = {
        "#/people": "Person",
        "#/concepts": "Concept",
        "#/positions": "Position",
        "#/arguments": "Argument",
        "#/projects": "Project",
    }

    def test_only_back_brings_the_filter_text_of_a_list_back(self):
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_long_lists_and_projects)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        main = page.locator(".prks-tile--main")
        search = main.locator(".prks-name-filter input")

        def open_from_sidebar(route):
            page.evaluate("route => { document.querySelector(`#sidebar a[href='${route}']`).click(); }", route)
            page.wait_for_function("route => location.hash === route", arg=route)

        for route, name in self.LISTS.items():
            with self.subTest(route=route):
                first, second = (main.locator("a", has_text=f"{name} 0{number}").first for number in (1, 2))
                open_from_sidebar(route)
                expect(first).to_be_visible()
                search.fill(name + " 02")
                expect(first).to_be_hidden()
                open_from_sidebar("#/recent")
                expect(main.get_by_role("heading", level=1)).to_have_text("Recent")
                page.go_back()
                expect(search).to_have_value(name + " 02")
                expect(second).to_be_visible()
                expect(first).to_be_hidden()
                open_from_sidebar("#/recent")
                expect(main.get_by_role("heading", level=1)).to_have_text("Recent")
                open_from_sidebar(route)
                expect(first).to_be_visible()
                expect(search).to_have_value("")

    def test_back_restores_the_place_when_the_projects_must_load_again(self):
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_long_lists_and_projects)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, _ = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        main = page.locator(".prks-tile--main")
        search = main.locator(".prks-name-filter input")
        scroll_top = """() => Math.max(
            ...["#main-content", ".prks-tile--main .prks-tile__body"].map(box => document.querySelector(box).scrollTop))"""
        page.clock.install()

        def leave_and_go_back():
            page.evaluate("() => { prksNavigate('#/recent'); }")
            expect(main.get_by_role("heading", level=1)).to_have_text("Recent")
            # The list leaves the memory after five minutes.
            page.clock.fast_forward("06:00")
            with page.expect_response(lambda response: response.url.endswith("/api/projects")):
                page.go_back()

        page.evaluate("() => { prksNavigate('#/projects'); }")
        first = main.locator("a", has_text="Project 01")
        expect(first).to_be_visible()
        main.locator("a", has_text="Project 30").scroll_into_view_if_needed()
        page.wait_for_function(scroll_top)
        place = page.evaluate(scroll_top)
        leave_and_go_back()
        page.wait_for_function("place => Math.abs((%s)() - place) < 2" % scroll_top, arg=place)

        search.fill("Project 02")
        expect(first).to_have_count(0)
        leave_and_go_back()
        expect(main.locator("a", has_text="Project 02")).to_be_visible()
        expect(search).to_have_value("Project 02")
        expect(first).to_have_count(0)


class LongPageScrollTests(unittest.TestCase):
    """The end of a page is in reach of the wheel, whatever box scrolls it."""

    def test_the_wheel_reaches_the_last_row_of_every_list(self):
        server = AppServer(seed_fn=seed_long_lists_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        ids = server.ids
        pages = {
            "#/folders": "Folder ",
            "#/folders/" + ids["folder"]: "Long work ",
            "#/types/article": "Long work ",
            "#/progress": "Long ",
            "#/people": "Person ",
            "#/people/groups": "Group ",
            "#/people/groups/" + ids["group"]: "Person ",
            "#/playlists": "Playlist ",
            "#/playlists/" + ids["playlist"]: "Long video ",
            "#/concepts": "Concept ",
            "#/positions": "Position ",
            "#/arguments": "Argument ",
            "#/publishers": "Publisher ",
        }

        def scroll_to_the_end(route, name):
            page.evaluate("route => prksNavigate(route)", route)
            pane = page.locator(".prks-tile--main .prks-tile__body")
            page.wait_for_function(
                """([name, count]) => document.querySelector('.prks-tile--main .prks-tile__body')
                    .textContent.split(name).length > count""",
                arg=[name, LONG_LIST_LENGTH],
                timeout=15000,
            )
            box = pane.bounding_box()
            view = page.viewport_size
            assert box is not None and view is not None
            # Right of the Folder tree, which is a list of its own.
            pointer = [box["x"] + box["width"] * 0.7, view["height"] * 0.6]
            page.mouse.move(*pointer)
            # A list inside a page scrolls first, and the page after it.
            next_box = """([x, y]) => {
                let box = document.elementFromPoint(x, y);
                while (box && !(/auto|scroll/.test(getComputedStyle(box).overflowY) &&
                    box.scrollTop + box.clientHeight < box.scrollHeight - 1)) box = box.parentElement;
                return box;
            }"""
            while scroller := page.evaluate_handle(next_box, pointer).as_element():
                page.mouse.wheel(0, 100000)
                page.wait_for_function(
                    "box => box.scrollTop + box.clientHeight >= box.scrollHeight - 1", arg=scroller, timeout=5000
                )
            in_view = page.evaluate("""name => {
                const pane = document.querySelector('.prks-tile--main .prks-tile__body');
                const shell = document.querySelector('#main-content').getBoundingClientRect();
                const end = Math.min(pane.getBoundingClientRect().bottom, shell.bottom);
                const rows = [...pane.querySelectorAll('*')].filter((row) =>
                    !row.childElementCount && row.textContent.includes(name) && row.getBoundingClientRect().height);
                const last = rows.at(-1).getBoundingClientRect();
                return last.top >= shell.top && last.top < end;
            }""", name)
            self.assertTrue(in_view, f"The last {name.strip()} stays out of view")

        def least_margin():
            return page.evaluate("""() => Math.min(...['main', 'secondary'].map((pane) => {
                const body = document.querySelector(`.prks-tile--${pane} .prks-tile__body`);
                const left = body.getBoundingClientRect().left;
                const text = [...body.querySelectorAll('h1, h2, h3, a, button')]
                    .map((node) => node.getBoundingClientRect()).filter((box) => box.width > 0);
                return Math.min(...text.map((box) => box.left - left));
            }))""")

        for width, height in ((1440, 900), (390, 844)):
            page.set_viewport_size({"width": width, "height": height})
            for route, name in pages.items():
                with self.subTest(route=route.split("/")[1], width=width):
                    scroll_to_the_end(route, name)

        page.set_viewport_size({"width": 1440, "height": 900})
        page.evaluate("route => prksNavigate(route)", "#/concepts")
        page.evaluate("route => prksNavigate(route, { target: 'tile' })", "#/playlists/" + ids["playlist"])
        page.wait_for_selector(".prks-tile--secondary .prks-nav-back", timeout=15000)
        page.evaluate("() => document.querySelector('.prks-tile--main').focus()")
        for route, name in pages.items():
            with self.subTest(route=route.split("/")[1], split=True):
                scroll_to_the_end(route, name)
                if not route.startswith("#/folders/"):
                    self.assertGreaterEqual(least_margin(), 12)
        for work in ("work_without_file", "video"):
            with self.subTest(work=work):
                page.evaluate("id => prksNavigate('#/works/' + id)", ids[work])
                page.wait_for_selector(".prks-tile--main .work-notes-pane", timeout=15000)
                self.assertGreaterEqual(least_margin(), 12)


class RecordPageHeaderTests(unittest.TestCase):
    def start(self, **options):
        server = AppServer(seed_fn=seed_folders_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, **options)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return page, server.ids

    def test_only_the_arrow_on_the_title_line_goes_back(self):
        page, ids = self.start()
        pages = [
            "#/people/" + ids["person_a"],
            "#/people/groups/" + ids["person_group"],
            "#/concepts/" + ids["concept_child"],
            "#/positions/" + ids["position_a"],
            "#/arguments/" + ids["argument_a"],
            "#/folders/" + ids["folder_parent"],
            "#/playlists/" + ids["playlist_a"],
            "#/types/book",
            "#/works/" + ids["playlist_video_one"],
        ]
        measure = """() => {
            const arrow = document.querySelector('.prks-tile--main .page-header > .prks-nav-back');
            const title = arrow.parentElement.querySelector('h1');
            const text = document.createTreeWalker(title, NodeFilter.SHOW_TEXT, node =>
                node.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP).nextNode();
            const first = document.createRange();
            const at = text.data.search(/\\S/);
            first.setStart(text, at);
            first.setEnd(text, at + 1);
            const a = arrow.getBoundingClientRect(), t = first.getBoundingClientRect();
            return { width: a.width, height: a.height, end: a.right, titleStart: t.left,
                offset: Math.abs(a.top + a.height / 2 - t.top - t.height / 2),
                name: arrow.getAttribute('aria-label'), tooltip: arrow.title };
        }"""
        for width, size in ((390, 44), (1440, 32)):
            page.set_viewport_size({"width": width, "height": 900})
            for route in pages:
                with self.subTest(route=route.split("/")[1], width=width):
                    page.evaluate("route => prksNavigate(route)", route)
                    page.locator(".prks-tile--main .page-header > .prks-nav-back").wait_for()
                    box = page.evaluate(measure)
                    self.assertEqual((box["width"], box["height"]), (size, size))
                    self.assertLessEqual(box["end"], box["titleStart"])
                    self.assertLessEqual(box["offset"], 2)
                    self.assertTrue(box["name"].startswith("Back to "), box["name"])
                    self.assertEqual(box["tooltip"], box["name"])

    def test_a_narrow_page_gives_a_record_name_its_own_row(self):
        page, ids = self.start()
        for width in (390, 360):
            page.set_viewport_size({"width": width, "height": 844})
            for route in ("concepts/" + ids["concept_child"], "positions/" + ids["position_a"], "arguments/" + ids["argument_a"]):
                with self.subTest(route=route.split("/")[0], width=width):
                    page.evaluate("route => prksNavigate(route)", "#/" + route)
                    header = page.locator(".prks-tile--main .prks-record-header")
                    header.locator(".page-header__actions").wait_for()
                    name = header.locator("h1").bounding_box()
                    actions = header.locator(".page-header__actions").bounding_box()
                    row = header.bounding_box()
                    assert name is not None and actions is not None and row is not None
                    self.assertGreaterEqual(actions["y"], name["y"] + name["height"])
                    self.assertGreaterEqual(name["width"], row["width"] - 49)

    def test_the_collapsed_notes_row_shows_the_whole_save_status(self):
        page, ids = self.start()
        for width, height in ((360, 640), (390, 844), (820, 1180)):
            page.set_viewport_size({"width": width, "height": height})
            with self.subTest(width=width):
                page.evaluate("id => prksNavigate('#/works/' + id)", ids["work_a"])
                # The status is painted again while the PDF settles, so one read finds and measures it.
                shown = page.wait_for_function("""selector => {
                    const el = document.querySelector(selector);
                    return el && el.getClientRects().length && {
                        name: el.textContent, text: getComputedStyle(el, '::after').content,
                        fits: el.scrollWidth <= el.clientWidth, end: el.getBoundingClientRect().right,
                        rowEnd: el.closest('.work-notes-pane-header').getBoundingClientRect().right };
                }""", arg=".prks-tile--main .work-workspace--notes-collapsed .work-annotation-sync-status--saved "
                          ".work-annotation-sync-status__label").json_value()
                self.assertEqual(shown["name"], "PDF annotations saved")
                self.assertIn('"Saved"', shown["text"])
                self.assertTrue(shown["fits"])
                self.assertLessEqual(shown["end"], shown["rowEnd"])
                page.evaluate("() => prksNavigate('#/recent')")
                page.locator(".prks-tile--main .work-workspace").wait_for(state="detached")

    def test_status_and_type_look_the_same_on_a_card_in_details_and_in_the_pdf_toolbar(self):
        page, ids = self.start()
        looks = """selector => {
            const el = document.querySelector(selector), style = getComputedStyle(el), before = getComputedStyle(el, '::before');
            return {text: el.innerText.trim(), size: style.fontSize, color: style.color, fill: style.backgroundColor,
                radius: style.borderRadius, capitals: style.textTransform, square: before.backgroundColor, symbol: !!el.querySelector('svg')};
        }"""
        page.set_viewport_size({"width": 2200, "height": 900})
        page.evaluate("id => prksNavigate('#/works/' + id)", ids["work_a"])
        toolbar = page.locator(".prks-pdf-toolbar__type")
        toolbar.wait_for()
        page.locator("#panel-content .status-badge svg").wait_for()
        kinds = [page.evaluate(looks, one) for one in (".prks-pdf-toolbar__type", "#panel-content .prks-doc-type")]
        statuses = [page.evaluate(looks, "#panel-content .status-badge")]
        self.assertTrue(toolbar.evaluate("el => el.scrollWidth <= el.clientWidth"))
        page.evaluate("() => prksNavigate('#/recent')")
        card = f".prks-tile--main .project-card[data-work-id='{ids['work_a']}'] "
        page.locator(card + ".status-badge svg").wait_for()
        kinds.append(page.evaluate(looks, card + ".prks-doc-type"))
        statuses.append(page.evaluate(looks, card + ".status-badge"))
        self.assertEqual(kinds, [kinds[0]] * 3)
        self.assertEqual(statuses, [statuses[0]] * 2)
        kind, status = kinds[0], statuses[0]
        self.assertEqual((kind["text"], kind["fill"], kind["radius"], kind["capitals"]), ("Book", "rgba(0, 0, 0, 0)", "0px", "none"))
        self.assertNotEqual(kind["square"], "rgba(0, 0, 0, 0)")
        self.assertEqual((status["text"], status["radius"], status["capitals"], status["symbol"]), ("In Progress", "0px", "none", True))
        self.assertNotEqual(status["fill"], "rgba(0, 0, 0, 0)")

    def test_the_format_stands_on_the_lower_corner_of_the_cover(self):
        page, ids = self.start()
        page.evaluate("id => prksNavigate('#/works/' + id)", ids["work_a"])
        page.locator(".prks-pdf-toolbar").wait_for()
        page.evaluate("() => prksNavigate('#/recent')")
        card = page.locator(f".prks-tile--main .project-card[data-work-id='{ids['work_a']}']")
        card.wait_for()
        for width in (600, 190):
            with self.subTest(width=width):
                box = card.evaluate("""(el, width) => {
                    el.style.width = width + 'px';
                    const format = el.querySelector('.work-card__format');
                    const badge = format.getBoundingClientRect(), cover = el.querySelector('.work-card__thumb').getBoundingClientRect();
                    return {text: format.innerText, corner: [cover.right - badge.right, cover.bottom - badge.bottom], room: format.scrollWidth <= format.clientWidth};
                }""", width)
                self.assertRegex(box["text"], r"^PDF, [\d.]+ [KM]?B$")
                self.assertTrue(box["room"])
                for gap in box["corner"]:
                    self.assertLessEqual(abs(gap), 1.5)

    def test_example_text_has_the_readable_colour_in_every_field(self):
        page, ids = self.start()
        fields = ".prks-tile--main :is(input, textarea)[placeholder]"
        routes = {route: fields for route in ("#/folders", "#/people", "#/tags", "#/publishers", "#/concepts", "#/progress")}
        routes["#/works/" + ids["work_a"]] = "#panel-content textarea[placeholder]"
        for theme in ("light", "dark"):
            page.evaluate("theme => { document.documentElement.dataset.theme = theme; }", theme)
            for route, field in routes.items():
                with self.subTest(route=route.split("/")[1], theme=theme):
                    page.evaluate("route => prksNavigate(route)", route)
                    if route == "#/publishers":
                        page.locator("#publishers-page-new").click()
                    page.locator(field).first.wait_for()
                    wrong = page.evaluate("""() => {
                        const probe = document.body.appendChild(document.createElement('i'));
                        probe.style.color = 'var(--text-tertiary)';
                        const wanted = getComputedStyle(probe).color;
                        probe.remove();
                        return [...document.querySelectorAll(':is(input, textarea)[placeholder]')].filter(field => {
                            const style = getComputedStyle(field, '::placeholder');
                            return style.color !== wanted || style.opacity !== '1';
                        }).map(field => field.id || field.className);
                    }""")
                    self.assertEqual(wrong, [])


class WorkCitationTests(unittest.TestCase):
    """Citation V1 (#41): the Work panel formats the saved record with the
    vendored citeproc-js and CSL style, served by PRKS under its CSP."""

    def test_the_metadata_disclosure_shows_and_copies_the_formatted_citation(self):
        server = AppServer(seed_fn=seed_folders_library)
        self.addCleanup(server.stop)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        work_a = server.ids["work_a"]
        requests = []
        page.on("request", lambda req: requests.append(req.url))

        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", work_a)
        page.wait_for_selector("#right-panel details.work-details-metadata", timeout=15000)
        page.wait_for_selector("#right-panel [data-prks-role='work-citation']", state="attached", timeout=10000)
        self.assertFalse(
            any(url.endswith("/api/citations") for url in requests),
            "a closed Metadata disclosure reads no citation",
        )

        page.locator("#right-panel details.work-details-metadata > summary").click()
        text = page.locator("#right-panel [data-prks-role='work-citation-text']")
        page.wait_for_function(
            "title => (document.querySelector(\"#right-panel [data-prks-role='work-citation-text']\")"
            " || {}).textContent?.includes(title)",
            arg=WORK_A_TITLE,
            timeout=15000,
        )
        self.assertIn(
            "APA", page.locator("#right-panel [data-prks-role='work-citation-style']").inner_text()
        )
        self.assertNotIn("Formatting", text.inner_text())
        self.assertTrue(any(url.endswith("/vendor/csl/apa.csl") for url in requests))
        self.assertTrue(any(url.endswith("/vendor/citeproc/citeproc.js") for url in requests))

        copy = page.locator("#right-panel [data-prks-role='work-citation-copy']")
        copy.click()
        page.wait_for_function(
            "() => (document.querySelector(\"#right-panel [data-prks-role='work-citation-copy']\")"
            " || {}).textContent?.trim() === 'Copied'",
            timeout=5000,
        )
        copied = page.evaluate("() => navigator.clipboard.readText()")
        self.assertIn(WORK_A_TITLE, copied)

    def test_an_imported_style_is_chosen_in_settings_and_cites_the_work(self):
        """Settings imports a .csl file; choosing it makes the Work cite in it (#41)."""
        server = AppServer(seed_fn=seed_folders_library)
        self.addCleanup(server.stop)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        ieee = os.path.join(root, "frontend", "vendor", "csl", "ieee.csl")
        with open(ieee, encoding="utf-8") as handle:
            house = handle.read().replace(
                "<title>IEEE Reference Guide version 11.29.2023</title>", "<title>House Numbered</title>", 1)

        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-export").click()
        page.set_input_files("[data-prks-role='import-citation-style-file']",
                             {"name": "house.csl", "mimeType": "application/xml", "buffer": house.encode("utf-8")})
        page.locator("[data-prks-role='imported-citation-styles'] [role='status']",
                     has_text="Imported “House Numbered”").wait_for(timeout=15000)
        style_id = page.locator("#prks-citation-style [data-prks-style-id] input").get_attribute("value")
        self.assertRegex(style_id or "", r"^custom-[0-9a-f]{32}$")
        # The picker updates its cache before the PATCH answers, so wait for the saved setting itself.
        with page.expect_response(lambda r: r.request.method == "PATCH" and r.url.endswith("/api/settings")
                                  and r.ok, timeout=10000):
            page.locator('#prks-citation-style [data-prks-style-id] label').click()
        saved = page.evaluate("() => fetch('/api/settings', {credentials: 'same-origin'}).then(r => r.json())")
        self.assertEqual(saved["citation_style"], style_id)
        page.keyboard.press("Escape")
        page.wait_for_selector("#settings-modal.hidden", state="attached")

        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", server.ids["work_a"])
        page.wait_for_selector("#right-panel details.work-details-metadata", timeout=15000)
        page.locator("#right-panel details.work-details-metadata > summary").click()
        page.wait_for_function(
            "() => /^\\[1\\]/.test((document.querySelector(\"#right-panel [data-prks-role='work-citation-text']\")"
            " || {}).textContent?.trim() || '')",
            timeout=15000,
        )
        self.assertEqual(
            page.locator("#right-panel [data-prks-role='work-citation-style']").inner_text().strip(), "House Numbered")


def seed_card_menu(storage_root: str) -> dict:
    """A folder with 90 files, an empty folder, a tag and a project."""
    from backend.domain.organization import folder_commands
    from backend.domain.projects import commands as project_commands
    from backend.domain.organization import tag_commands
    from tests import works_fixtures
    from tests.request_keys import test_key

    db = open_library(StorageConfig.for_testing(storage_root))
    ctx = current_context()
    folder = folder_commands.create(db.database, ctx, "Ports")
    archive = folder_commands.create(db.database, ctx, "Archive")
    for number in range(1, 91):
        work = works_fixtures.add_work(
            db.database, ctx, db.storage, f"Harbour {number:02}", status="Not Started", doc_type="article")
        folder_commands.file_work(db.database, ctx, folder, work)
    project_commands.create(db.database, ctx, {"title": "Coast"}, test_key("POST /api/projects"))
    tag_commands.create(db.database, ctx, "tide")
    return {"folder": folder, "archive": archive, "tag": tag_commands.create(db.database, ctx, "salt")["id"]}


class CardMenuTests(unittest.TestCase):
    """The "…" menu of a file card changes the file in the list."""

    def start(self, **device):
        self.server = AppServer(seed_fn=seed_card_menu)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        if device:
            self.context = _BROWSER.new_context(service_workers="block", **device)
            page = self.context.new_page()
            page.goto(self.server.origin)
            page.wait_for_function("() => typeof prksNavigate === 'function'")
        else:
            page, self.context, _collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(self.context.close)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, []))
        page.evaluate("route => { prksNavigate(route); }", "#/folders/" + self.server.ids["folder"])
        self.cards = page.locator(".prks-tile--main .project-card--work-card")
        self.cards.first.wait_for(timeout=15000)
        self.menu = page.locator("#prks-work-menu")
        self.message = page.locator(".change-message")
        return page

    def card(self, page, number):
        return page.locator(".project-card--work-card", has_text=f"Harbour {number:02}")

    def choose(self, page, entry):
        self.menu.locator(f"[data-work-menu='{entry}']").click()

    def test_a_file_changes_in_its_list_and_the_list_keeps_its_place(self):
        from playwright.sync_api import expect

        page = self.start()
        page.locator(".prks-work-list-end").scroll_into_view_if_needed()
        card = self.card(page, 70)
        card.scroll_into_view_if_needed()
        place = require(card.bounding_box())["y"]
        link = card.locator(".work-card__link")

        card.click(button="right")
        self.menu.locator("[data-work-menu='status']").hover()
        page.locator("[data-work-menu-status='Completed']").click()
        expect(card.locator(".status-badge")).to_have_text("Completed")
        expect(link).to_be_focused()
        self.assertAlmostEqual(require(card.bounding_box())["y"], place, delta=2)

        page.keyboard.press("Shift+F10")
        expect(self.menu.locator("[data-work-menu='open']")).to_be_focused()
        self.choose(page, "tags")
        sheet = page.locator("#prks-bulk-sheet")
        sheet.get_by_label("salt").check()
        sheet.get_by_role("button", name="Apply").click()
        expect(sheet).to_be_hidden()
        expect(link).to_be_focused()
        page.keyboard.press("ContextMenu")
        self.choose(page, "tags")
        expect(sheet.get_by_label("salt")).to_be_checked()
        page.keyboard.press("Escape")
        expect(sheet).to_be_hidden()
        expect(link).to_be_focused()

        page.keyboard.press("Shift+F10")
        self.choose(page, "folder")
        sheet.get_by_label("Archive").check()
        sheet.get_by_role("button", name="Apply").click()
        expect(card).to_have_count(0)
        expect(self.card(page, 71).locator(".work-card__link")).to_be_focused()

        self.card(page, 71).hover()
        self.card(page, 71).locator(".work-card__menu-btn").click()
        self.choose(page, "delete")
        page.get_by_role("alertdialog").get_by_role("button", name="Delete file").click()
        expect(self.card(page, 71)).to_have_count(0)
        expect(self.card(page, 72).locator(".work-card__link")).to_be_focused()

    def test_the_shelf_of_a_folder_follows_the_status_of_its_files(self):
        from playwright.sync_api import expect

        page = self.start()
        folder = self.server.ids["folder"]
        for number in (1, 2):
            card = self.card(page, number)
            card.click(button="right")
            self.menu.locator("[data-work-menu='status']").hover()
            page.locator("[data-work-menu-status='Completed']").click()
            expect(card.locator(".status-badge")).to_have_text("Completed")
            page.evaluate("async () => { await prksSync.settled(5000); prksNavigate('#/folders'); }")
            shelf = page.locator(f".prks-folder-library [data-folder-id='{folder}'] .prks-folder-shelf")
            expect(shelf).to_have_attribute("title", f"90 files: {number} completed, {90 - number} not started")
            page.evaluate("route => { prksNavigate(route); }", "#/folders/" + folder)
            self.cards.first.wait_for()

    def test_a_retry_after_half_a_save_takes_back_a_tag_that_was_saved(self):
        from playwright.sync_api import expect

        page = self.start()
        card = self.card(page, 4)
        card.click(button="right")
        self.choose(page, "tags")
        sheet = page.locator("#prks-bulk-sheet")
        sheet.get_by_label("salt").check()
        sheet.get_by_label("tide").check()
        page.evaluate("""() => {
            const { store } = prksSync, save = store.coalesceWorkTag.bind(store);
            let calls = 0;
            store.coalesceWorkTag = (...given) => ++calls === 2 ? Promise.reject(new Error('full')) : save(...given);
        }""")
        apply = sheet.get_by_role("button", name="Apply")
        apply.click()
        expect(sheet.locator(".prks-bulk-sheet__error")).not_to_be_empty()
        page.evaluate("async () => { await prksSync.settled(5000); }")
        sheet.get_by_label("salt").uncheck()
        sheet.get_by_label("tide").uncheck()
        apply.click()
        expect(sheet).to_be_hidden()
        page.evaluate("async () => { await prksSync.settled(5000); }")
        saved = page.evaluate(
            "async id => (await prksRequest('/api/works/' + id)).json()", card.get_attribute("data-work-id"))
        self.assertEqual(saved["tags"], [])

    def test_a_file_leaves_the_list_of_its_tag_also_when_another_tag_was_not_saved(self):
        from playwright.sync_api import expect

        page = self.start()
        card = self.card(page, 6)
        work = card.get_attribute("data-work-id")
        sheet = page.locator("#prks-bulk-sheet")
        card.click(button="right")
        self.choose(page, "tags")
        sheet.get_by_label("salt").check()
        sheet.get_by_role("button", name="Apply").click()
        expect(sheet).to_be_hidden()
        page.evaluate("async () => { await prksSync.settled(5000); prksNavigate('#/search?tag=salt'); }")
        card = page.locator(f"[data-prks-search-results] [data-work-id='{work}']")
        card.click(button="right")
        self.choose(page, "tags")
        sheet.get_by_label("salt").uncheck()
        sheet.get_by_label("tide").check()
        page.evaluate("""salt => {
            const { store } = prksSync, save = store.coalesceWorkTag.bind(store);
            store.coalesceWorkTag = (work, tag, ...rest) => tag === salt ? save(work, tag, ...rest) : Promise.reject(new Error('full'));
        }""", self.server.ids["tag"])
        sheet.get_by_role("button", name="Apply").click()
        expect(sheet.locator(".prks-bulk-sheet__error")).not_to_be_empty()
        expect(card).to_be_visible()
        sheet.get_by_role("button", name="Cancel").click()
        expect(card).to_have_count(0)

    def test_the_question_before_a_deletion_does_not_open_over_another_page(self):
        page = self.start()
        page.evaluate("""() => {
            window.asked = 0;
            const ask = window.prksConfirmDestructive;
            window.prksConfirmDestructive = (...given) => { window.asked += 1; return ask(...given); };
            window.prksCountNoteMentions = () => new Promise(resolve => { window.answer = resolve; });
        }""")
        self.card(page, 5).click(button="right")
        self.choose(page, "delete")
        page.wait_for_function("() => window.answer")
        page.evaluate("() => { prksNavigate('#/recent'); }")
        page.locator(".prks-tile--main").get_by_role("heading", level=1, name="Recent").wait_for()
        page.evaluate("async () => { window.answer(0); await new Promise(resolve => setTimeout(resolve)); }")
        self.assertEqual(page.evaluate("window.asked"), 0)

    def test_the_menu_saves_offline(self):
        from playwright.sync_api import expect

        page = self.start()
        card = self.card(page, 3)
        card.click(button="right")
        self.choose(page, "tags")
        page.locator("#prks-bulk-sheet").get_by_label("salt").wait_for()
        page.keyboard.press("Escape")
        card.click(button="right")
        self.menu.locator("[data-work-menu='status']").hover()
        page.locator("[data-work-menu-status='Planned']").click()
        expect(card.locator(".status-badge")).to_have_text("Planned")
        page.evaluate("async () => { await prksSync.settled(5000); }")

        self.context.set_offline(True)
        card.click(button="right")
        self.menu.locator("[data-work-menu='status']").hover()
        page.locator("[data-work-menu-status='Paused']").click()
        expect(card.locator(".status-badge")).to_have_text("Paused")
        card.click(button="right")
        self.choose(page, "tags")
        sheet = page.locator("#prks-bulk-sheet")
        sheet.get_by_label("salt").check()
        sheet.get_by_role("button", name="Apply").click()
        expect(sheet).to_be_hidden()
        self.context.set_offline(False)
        page.evaluate("async () => { await prksSync.settled(10000); }")
        work = card.get_attribute("data-work-id")
        saved = page.evaluate("async id => (await prksRequest('/api/works/' + id)).json()", work)
        self.assertEqual((saved["status"], [tag["name"] for tag in saved["tags"]]), ("Paused", ["salt"]))

    def test_other_entries_open_link_select_and_file_in_a_project(self):
        from playwright.sync_api import expect

        page = self.start()
        self.context.grant_permissions(["clipboard-read", "clipboard-write"])
        card = self.card(page, 5)
        work = card.get_attribute("data-work-id")

        card.click(button="right")
        self.choose(page, "link")
        expect(self.message).to_contain_text("Link copied")
        self.assertEqual(page.evaluate("navigator.clipboard.readText()"), f"[[work:{work}|Harbour 05]]")
        card.click(button="right")
        self.choose(page, "citation")
        expect(self.message).to_contain_text("Citation copied")
        self.assertIn("Harbour 05", page.evaluate("navigator.clipboard.readText()"))

        for said in ("File added to Coast", "The file is already in Coast"):
            card.click(button="right")
            self.choose(page, "project")
            page.get_by_role("dialog").get_by_text("Coast", exact=True).click()
            expect(self.message).to_contain_text(said)

        card.click(button="right")
        self.choose(page, "new-tab")
        expect(page.locator(".prks-workspace-tab", has_text="Harbour 05")).to_be_visible()
        expect(card).to_be_visible()

        card.click(button="right")
        self.choose(page, "select")
        expect(page.locator("#prks-bulk-toolbar [role='status']")).to_have_text("1 selected")
        expect(card.locator(".work-card__checkbox")).to_be_focused()
        card.click(button="right")
        expect(self.menu).to_have_count(0)
        page.keyboard.press("Escape")

        card.click(button="right")
        self.choose(page, "open")
        expect(page.locator(".prks-tile--main").get_by_role("heading", level=1)).to_have_text("Harbour 05")

    def test_the_browser_keeps_its_own_menu(self):
        page = self.start()
        kept = """(card, how) => {
            const title = card.querySelector('.card-title');
            getSelection().removeAllRanges();
            if (how === 'marked') getSelection().selectAllChildren(title);
            const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: how === 'shift' });
            return title.dispatchEvent(event);
        }"""
        card = self.cards.first
        self.assertTrue(card.evaluate(kept, "shift"))
        self.assertTrue(card.evaluate(kept, "marked"))
        self.assertEqual(self.menu.count(), 0)
        self.assertFalse(card.evaluate(kept, "plain"))
        self.menu.wait_for()

    def test_a_phone_opens_the_menu_with_the_button_or_a_long_press(self):
        from playwright.sync_api import expect

        page = self.start(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
        inside = """el => { const r = el.getBoundingClientRect();
            return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; }"""
        # This button comes last and moves the cards down.
        page.locator(".prks-work-select-btn").wait_for()
        self.cards.first.locator(".work-card__menu-btn").tap()
        expect(self.menu).to_be_visible()
        self.assertTrue(self.menu.evaluate(inside))
        self.menu.locator("[data-work-menu='status']").tap()
        statuses = page.locator(".prks-work-menu__statuses")
        expect(statuses).to_be_visible()
        self.assertTrue(statuses.evaluate(inside))
        statuses.locator("[data-work-menu-status='Planned']").tap()
        expect(self.cards.first.locator(".status-badge")).to_have_text("Planned")

        box = require(self.cards.first.bounding_box())
        point = {"x": box["x"] + box["width"] / 2, "y": box["y"] + box["height"] / 2}
        address = page.evaluate("location.hash")
        touch = self.context.new_cdp_session(page)
        touch.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [point]})
        expect(self.menu).to_be_visible()
        touch.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        expect(self.menu).to_be_visible()
        self.assertEqual(page.evaluate("location.hash"), address)
