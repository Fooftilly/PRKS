"""Search and Saved View detail share one Vue result boundary.

Uses the real workspace/TabContext path and the real search API. Owner and
stale-generation isolation that can be proven with mocked owners lives in the
search and saved-views Vitest files.
"""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


_MAIN_RESULT_IDS = """(root) => {
    const tile = document.querySelector('.prks-tile--main');
    const view = tile && tile.querySelector(root);
    const results = view && view.querySelector('[data-prks-search-results]');
    return Array.from(results ? results.querySelectorAll('[data-work-id]') : [])
        .map((node) => node.getAttribute('data-work-id'));
}"""


def _seed_tag_search(root: str) -> dict:
    from backend.domain.organization import tag_commands
    from backend.storage.config import StorageConfig
    from tests.acting_context import current_context

    ids = seed_library(root)
    db = open_library(StorageConfig.for_testing(root))
    tag = tag_commands.create(db.database, current_context(), "Reading")["id"]
    for work in (ids["work_a"], ids["work_b"]):
        tag_commands.tag_work(db.database, current_context(), work, tag)
    return ids


class SearchSavedViewsRouteSurfaceTests(unittest.TestCase):
    def start(self, seed=seed_library):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page

    def hold_bulk_refresh(self, page, server):
        result = page.locator(f".prks-tile--main [data-work-id='{server.ids['work_b']}']")
        page.locator(".prks-tile--main .prks-work-select-btn").click()
        result.locator(".work-card__checkbox").check()
        page.locator('[data-bulk-open="status"]').click()
        sheet = page.locator("#prks-bulk-sheet")
        sheet.locator('[data-value="In Progress"]').click()
        return self.apply_and_hold_search(page, server, sheet)

    def apply_and_hold_search(self, page, server, sheet):
        held = []
        pattern = server.origin + "/api/search?**"
        page.route(pattern, lambda route: held.append(route), times=1)
        with page.expect_request(pattern):
            sheet.locator("[data-bulk-apply]").click()
        page.locator(".prks-tile--main #prks-save-view-btn[aria-busy=true]").wait_for(timeout=10000)
        self.assertEqual(len(held), 1)
        return held[0]

    def test_bulk_tag_removal_blocks_stale_selection_until_results_refresh(self):
        server, page = self.start(_seed_tag_search)
        work_a, work_b = server.ids["work_a"], server.ids["work_b"]
        page.evaluate("() => prksNavigate('#/search?tag=Reading')")
        main = page.locator(".prks-tile--main")
        select = main.locator(".prks-work-select-btn")
        removed = main.locator(f"[data-work-id='{work_a}']")
        select.click()
        removed.locator(".work-card__checkbox").check()
        page.locator('[data-bulk-open="tags"]').click()
        sheet = page.locator("#prks-bulk-sheet")
        sheet.locator('[data-tag-op="remove"]').click()
        sheet.get_by_role("checkbox", name="Reading").check()
        refresh = self.apply_and_hold_search(page, server, sheet)
        self.assertTrue(removed.is_visible())
        self.assertTrue(select.is_disabled())
        select.evaluate("button => button.click()")
        page.evaluate("() => { prksWorkSelectionEnter(); prksWorkSelectionSelectAllVisible(); }")
        self.assertFalse(page.evaluate("() => prksWorkSelectionIsActive()"))
        self.assertEqual(page.evaluate("() => prksWorkSelectionGetIds()"), [])
        refresh.continue_()
        removed.wait_for(state="detached")
        select.click()
        page.locator("[data-bulk-select-all]").click()
        page.locator('[data-bulk-open="status"]').click()
        sheet.locator('[data-value="In Progress"]').click()
        with page.expect_request(server.origin + "/api/works/bulk") as request:
            sheet.locator("[data-bulk-apply]").click()
        self.assertEqual(request.value.post_data_json["work_ids"], [work_b])
        main.locator(f"[data-work-id='{work_b}'] .status-badge", has_text="In Progress").wait_for()

    def test_navigation_supersedes_a_pending_search_refresh(self):
        server, page = self.start()
        page.evaluate("() => prksNavigate('#/search?q=Related')")
        page.locator(".prks-tile--main #search-q-input").fill("draft")
        refresh = self.hold_bulk_refresh(page, server)
        page.evaluate("() => prksNavigate('#/search?q=Research')")
        refresh.continue_()
        page.locator(f".prks-tile--main [data-work-id='{server.ids['work_a']}']").wait_for()
        self.assertEqual(page.locator(".prks-tile--main #search-q-input").input_value(), "Research")
        self.assertTrue(page.locator(".prks-tile--main #search-run-btn").is_enabled())
        self.assertTrue(page.locator(".prks-tile--main #prks-save-view-btn").is_enabled())

    def test_a_failed_search_offers_a_retry_instead_of_no_results(self):
        server, page = self.start()
        view_id = page.evaluate("""async () => (await prksSavedViewRecords.create({
            name: 'Related files',
            search: { mode: 'advanced', q: 'Related', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' },
        }, crypto.randomUUID())).id""")
        result = page.locator(f".prks-tile--main [data-work-id='{server.ids['work_b']}']")
        failed = page.locator(".prks-tile--main [data-prks-search-failed]")
        pattern = server.origin + "/api/search?**"
        for route in ("#/search?q=Related", f"#/views/{view_id}"):
            with self.subTest(route=route):
                page.route(pattern, lambda call: call.fulfill(status=500, body="{}"), times=1)
                page.evaluate("hash => prksNavigate(hash)", route)
                failed.wait_for(timeout=15000)
                self.assertEqual(result.count(), 0)
                self.assertNotIn("No results", page.locator(".prks-tile--main").inner_text())
                self.assertEqual(page.locator(".api-warning-banner").count(), 0)
                failed.get_by_role("button", name="Retry").click()
                result.wait_for(timeout=15000)
                self.assertEqual(failed.count(), 0)

    def test_a_tag_leads_to_its_folders_and_files(self):
        from playwright.sync_api import expect

        server, page = self.start()
        page.evaluate("""async (work) => {
            const post = async (path, body) => (await prksRequest(path, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
            const both = (await post('/api/tags', { name: 'Both' })).id;
            const only = (await post('/api/tags', { name: 'Only folder' })).id;
            const parent = (await post('/api/folders', { title: 'Shelf' })).id;
            const folder = (await post('/api/folders', { title: 'Drafts', parent_id: parent })).id;
            for (const tag_id of [both, only]) await post(`/api/folders/${folder}/tags`, { tag_id });
            await post(`/api/works/${work}/tags`, { tag_id: both });
        }""", server.ids["work_a"])
        main = page.locator(".prks-tile--main")
        folder = main.locator("[data-prks-search-view] .prks-folder-tree__link")
        page.evaluate("() => prksNavigate('#/tags')")
        main.locator("[data-prks-route='#/search?tag=Both']").first.click()
        expect(folder).to_contain_text("Shelf → Drafts")
        main.locator(f"[data-work-id='{server.ids['work_a']}']").wait_for()
        expect(main.locator(".prks-scope-line")).to_have_text("2 results")

        page.evaluate("() => prksNavigate('#/tags')")
        main.locator("[data-prks-route='#/search?tag=Only%20folder']").first.click()
        expect(main.locator("[data-prks-search-results]")).to_have_text("No files have this tag.")
        folder.click()
        expect(main.locator(".prks-page-title")).to_contain_text("Drafts")

    def test_all_fields_finds_a_journal_and_a_tag_and_a_phrase_and_names_the_field(self):
        from playwright.sync_api import expect

        server, page = self.start()
        work, other = server.ids["work_a"], server.ids["work_b"]
        page.evaluate("""async ([work, other]) => {
            const send = async (method, path, body) => (await prksRequest(path, {
                method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
            await send('PATCH', `/api/works/${work}`, { journal: 'The Philosophical Review', abstract: 'A theory of minds.' });
            await send('PATCH', `/api/works/${other}`, { journal: 'Mind', abstract: 'Minds of a theory.' });
            const tag = (await send('POST', '/api/tags', { name: 'consciousness' })).id;
            await send('POST', `/api/tags/${tag}/aliases`, { alias: 'awareness' });
            await send('POST', `/api/works/${work}/tags`, { tag_id: tag });
        }""", [work, other])
        main = page.locator(".prks-tile--main")
        cards = main.locator("[data-prks-search-results] .project-card--work-card")
        context = cards.locator(".work-card__context")

        page.evaluate("() => prksNavigate('#/search?any=1&q=philosophical%20review')")
        expect(cards).to_have_count(1)
        expect(cards).to_have_attribute("data-work-id", work)
        expect(context).to_have_text("Journal: The Philosophical Review")
        expect(context.locator("mark")).to_have_text("Philosophical Review")

        query = main.locator("#search-any-input")
        for text, line in (("awareness", "Tag: consciousness (also awareness)"),
                           ("\u201ctheory of minds\u201d", "In the abstract"), ('"theory of minds"', "In the abstract")):
            with self.subTest(text=text):
                query.fill(text)
                query.press("Enter")
                expect(main.locator(".search-heading h1")).to_contain_text(text.strip('"'))
                expect(cards).to_have_count(1)
                expect(cards).to_have_attribute("data-work-id", work)
                expect(context).to_have_text(line)

        main.locator("#prks-save-view-btn").click()
        page.wait_for_selector("#saved-view-modal[data-prks-dialog-ready]")
        page.locator("#saved-view-name").fill("Minds")
        page.locator("#saved-view-name").press("Enter")
        page.wait_for_selector("#saved-view-modal", state="hidden")
        page.evaluate("() => prksNavigate('#/search?any=1&q=%22theory%20of%20minds')")
        expect(cards).to_have_count(2)
        page.evaluate("() => prksNavigate('#/views')")
        main.get_by_role("link", name="Minds").first.click()
        expect(cards).to_have_count(1)
        expect(context).to_have_text("In the abstract")

    def test_a_search_opened_from_a_saved_view_updates_that_view(self):
        from playwright.sync_api import expect

        _server, page = self.start()
        view = page.evaluate("""async () => {
            const search = { mode: 'advanced', q: 'Related', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' };
            return await prksSavedViewRecords.create({ name: 'Relations', search }, crypto.randomUUID());
        }""")
        main = page.locator(".prks-tile--main")
        update = main.get_by_role("button", name="Update view")
        query = main.locator("#search-q-input")

        page.evaluate("id => prksNavigate('#/views/' + id)", view["id"])
        expect(main.locator(".saved-view-detail__summary")).to_have_text("Keywords: Related")
        expect(main.locator(".saved-view-detail .prks-scope-line").first).to_contain_text("result")
        main.get_by_role("link", name="Open as Search").click()
        expect(main.locator("[data-search-source-view] a")).to_have_text("Relations")
        for scheme, colour in (("light", "rgb(77, 76, 205)"), ("dark", "rgb(165, 180, 252)")):
            page.emulate_media(color_scheme=scheme)
            expect(main.locator("[data-search-source-view] a")).to_have_css("color", colour)
        expect(main.get_by_role("button", name="Save as new view")).to_be_visible()
        expect(update).to_have_count(0)

        # Another device renames the view and changes its search before these criteria are submitted.
        page.evaluate("""view => prksRequest('/api/saved-views/' + view.id, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Kinship', search: { ...view.search, q: 'Elsewhere' }, base_revision: view.revision }),
        })""", view)
        query.fill("Related Work")
        query.press("Enter")
        expect(update).to_be_enabled()
        query.fill("Not submitted")
        expect(update).to_be_disabled()
        query.fill("Related Work")

        update.click()
        expect(main.locator("[data-search-update-error]")).to_contain_text("It now searches for Keywords: Elsewhere.")
        expect(main.locator("[data-search-source-view] a")).to_have_text("Kinship")
        update.click()
        expect(main.locator(".saved-view-detail .prks-page-title")).to_have_text("Kinship")
        expect(main.locator(".saved-view-detail__summary")).to_have_text("Keywords: Related Work")
        self.assertEqual(page.evaluate("() => prksSavedViewRecords.list().then(views => views.length)"), 1)

    def test_search_save_view_detail_and_delete_round_trip(self):
        server, page = self.start()
        work_b = server.ids["work_b"]
        person = server.ids["person"]

        page.evaluate("() => prksNavigate('#/search?q=Related')")
        page.wait_for_selector(
            f".prks-tile--main [data-prks-search-view] [data-work-id='{work_b}']",
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-search-view] .prks-page-title").inner_text(),
            "Search results for “Related”",
        )
        search_ids = page.evaluate(_MAIN_RESULT_IDS, "[data-prks-search-view]")
        self.assertIn(work_b, search_ids)

        # A narrow search keeps both modes and the query reachable. Switching
        # only edits the draft, so the displayed results stay put until submit.
        original = page.viewport_size
        assert original is not None
        page.set_viewport_size({"width": 320, "height": 720})
        header = page.locator(".prks-tile--main .page-header--search")
        self.assertTrue(header.evaluate("el => el.scrollWidth <= el.clientWidth"))
        self.assertGreaterEqual(header.locator(".prks-page-title").evaluate("el => el.offsetWidth"), 240)
        clear = header.locator('[data-search-remove="q"]')
        self.assertTrue(clear.is_visible())
        self.assertIn("Related", clear.get_attribute("title"))
        self.assertTrue(clear.evaluate("el => el.getBoundingClientRect().right <= innerWidth"))
        self.assertEqual(header.locator(".search-criteria__value, [data-search-clear]").count(), 0)
        self.assertTrue(header.evaluate("""el => {
            const title = el.querySelector('h1').getBoundingClientRect()
            const clear = el.querySelector('[data-search-remove]').getBoundingClientRect()
            return title.right <= clear.left && title.top < clear.bottom && clear.top < title.bottom
        }"""))
        header.locator("#search-q-input").fill("Related Work")
        header.locator("#search-author-input").fill("Unsubmitted")
        for name in ("All fields", "Advanced"):
            button = header.get_by_role("button", name=name, exact=True)
            self.assertGreaterEqual(button.evaluate("el => el.offsetHeight"), 44)
            button.click()
            if name == "All fields":
                # Apply a real bulk update and wait for the refreshed result
                # before checking the draft query and hidden Advanced filter.
                result = page.locator(f".prks-tile--main [data-work-id='{work_b}']")
                refresh = self.hold_bulk_refresh(page, server)
                submit = header.locator("#search-run-btn")
                save = header.locator("#prks-save-view-btn")
                self.assertTrue(submit.is_disabled())
                self.assertTrue(save.is_disabled())
                self.assertEqual(header.locator(".prks-scope-line").inner_text(), "Loading…")
                header.locator("#search-any-input").press("Enter")
                self.assertEqual(page.evaluate("() => location.hash"), "#/search?q=Related")
                refresh.continue_()
                result.locator(".status-badge", has_text="In Progress").wait_for(state="attached")
                self.assertTrue(submit.is_enabled())
                self.assertTrue(save.is_enabled())
                self.assertTrue(header.locator("#search-any-input").is_visible())
                self.assertEqual(header.locator("#search-any-input").input_value(), "Related Work")
            self.assertEqual(button.get_attribute("aria-pressed"), "true")
            self.assertEqual(page.evaluate(_MAIN_RESULT_IDS, "[data-prks-search-view]"), search_ids)
        self.assertEqual(header.locator("#search-author-input").input_value(), "Unsubmitted")
        header.locator("#search-author-input").fill("")
        page.set_viewport_size(original)

        # Submitting the form re-runs the route on the same Main owner.
        query = page.locator(".prks-tile--main #search-q-input")
        self.assertEqual(query.input_value(), "Related Work")
        query.press("Enter")
        page.wait_for_function("() => location.hash === '#/search?q=Related+Work'")
        page.wait_for_selector(
            f".prks-tile--main [data-prks-search-view] [data-work-id='{work_b}']",
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main #search-q-input").input_value(), "Related Work"
        )
        search_ids = page.evaluate(_MAIN_RESULT_IDS, "[data-prks-search-view]")

        page.set_viewport_size({"width": 320, "height": 720})
        page.locator(".prks-tile--main #prks-save-view-btn").click()
        page.wait_for_selector("#saved-view-modal:not(.hidden)", timeout=15000)
        self.assertEqual(page.locator("#saved-view-q").input_value(), "Related Work")
        # The criteria that the dialog brings are not a change of the user.
        page.wait_for_selector("#saved-view-modal[data-prks-dialog-ready]")
        page.keyboard.press("Escape")
        page.wait_for_selector("#saved-view-modal", state="hidden")
        page.locator(".prks-tile--main #prks-save-view-btn").click()
        page.wait_for_selector("#saved-view-modal[data-prks-dialog-ready]")
        page.locator("#saved-view-name").fill("Typed, not saved")
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm-cancel").click()
        self.assertEqual(page.locator("#saved-view-name").input_value(), "Typed, not saved")
        modes = page.get_by_role("radiogroup", name="Search mode")
        self.assertEqual(modes.get_by_role("radio").count(), 3)
        self.assertTrue(modes.evaluate("el => el.scrollWidth <= el.clientWidth"))
        advanced = modes.get_by_role("radio", name="Advanced")
        self.assertTrue(advanced.is_checked())
        advanced.press("ArrowRight")
        self.assertTrue(modes.get_by_role("radio", name="Tag").is_checked())
        self.assertTrue(page.locator("#saved-view-tag").is_visible())
        # Selection must remain distinguishable without color or the focus ring.
        page.locator("#saved-view-tag").focus()
        self.assertTrue(
            modes.evaluate(
                """group => {
                    const weight = radio => Number(getComputedStyle(radio.labels[0]).fontWeight)
                    const selected = weight(group.querySelector('input:checked'))
                    return [...group.querySelectorAll('input:not(:checked)')]
                        .every(radio => weight(radio) < selected)
                }"""
            )
        )
        modes.get_by_role("radio", name="Tag").press("ArrowLeft")
        self.assertEqual(page.locator("#saved-view-q").input_value(), "Related Work")
        page.locator("#saved-view-name").fill("E2E Saved Search")
        page.locator("#save-saved-view-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/views/') === 0")
        page.wait_for_selector(
            f".prks-tile--main .saved-view-detail [data-work-id='{work_b}']",
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main .saved-view-detail .prks-page-title").inner_text(),
            "E2E Saved Search",
        )
        self.assertEqual(page.evaluate(_MAIN_RESULT_IDS, ".saved-view-detail"), search_ids)
        self.assertEqual(
            page.locator(".prks-tile--main .saved-view-detail a", has_text="Open as Search").get_attribute("href"),
            "#/search?q=Related+Work&view=" + page.evaluate("() => location.hash.split('/').pop()") + "&rev=0",
        )

        actions = page.locator(".prks-tile--main .saved-view-detail .page-header__actions")
        actions.locator(".prks-work-select-btn").wait_for()
        self.assertTrue(actions.evaluate("el => el.scrollWidth <= el.clientWidth"))
        self.assertTrue(actions.evaluate("el => el.offsetHeight <= 48"))
        self.assertTrue(actions.get_by_role("link", name="Open as Search").is_visible())
        page.set_viewport_size(original)
        # A split opens only after the workspace has left its narrow layout.
        page.wait_for_function("() => window.prksWorkspaceIsNarrowFallback() === false")

        # A Secondary navigation leaves the Main Saved View tree alone.
        page.evaluate(
            """() => {
                const view = document.querySelector('.prks-tile--main .saved-view-detail');
                if (view) view.setAttribute('data-prks-surface-marker', 'main-view');
            }"""
        )
        page.evaluate("(id) => prksNavigate('#/people/' + id, { target: 'tile' })", person)
        page.wait_for_selector(".prks-tile--secondary .person-profile", timeout=15000)
        self.assertEqual(
            page.locator(".prks-tile--main .saved-view-detail").get_attribute("data-prks-surface-marker"),
            "main-view",
        )
        self.assertEqual(page.locator(".prks-tile--secondary .saved-view-detail").count(), 0)

        view_hash = page.evaluate("() => location.hash")

        # The index reads the list itself; Edit opens the shared modal from a
        # fresh record read, and the save refreshes the list.
        page.evaluate("() => prksNavigate('#/views')")
        row = page.locator(".prks-tile--main .saved-views-page__list-item", has_text="E2E Saved Search")
        row.wait_for(timeout=15000)
        self.assertEqual(row.get_by_role("link").count(), 1)
        self.assertEqual(row.get_by_role("link").get_attribute("href"), view_hash)
        row.locator("[data-sv-index-edit]").click()
        page.wait_for_selector("#saved-view-modal:not(.hidden)", timeout=15000)
        self.assertEqual(page.locator("#saved-view-name").input_value(), "E2E Saved Search")
        page.locator("#saved-view-name").fill("E2E Renamed Search")
        page.locator("#save-saved-view-btn").click()
        page.wait_for_selector("#saved-view-modal", state="hidden", timeout=15000)
        page.locator(
            ".prks-tile--main .saved-views-page__list-item", has_text="E2E Renamed Search"
        ).wait_for(timeout=15000)
        self.assertEqual(
            page.locator(".prks-tile--main .saved-views-page__list-item").count(), 1
        )

        page.evaluate("(hash) => prksNavigate(hash)", view_hash)
        page.wait_for_selector(".prks-tile--main .saved-view-detail .prks-page-title", timeout=15000)
        self.assertEqual(
            page.locator(".prks-tile--main .saved-view-detail .prks-page-title").inner_text(),
            "E2E Renamed Search",
        )

        # An open detail follows writes made by any other surface through the
        # shared records service: a rename re-resolves it in place and a
        # delete leaves it not-found, with no navigation. (Saved View routes
        # are Main-only, so the other surface writes through the bridge.)
        view_id = view_hash.rsplit("/", 1)[1]
        page.evaluate(
            """async (id) => window.prksSavedViewRecords.update(id, {
                name: 'E2E Cross-Surface Search',
                search: { mode: 'all', q: 'Related Work', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' },
            }, (await window.prksSavedViewRecords.get(id)).revision)""",
            view_id,
        )
        page.wait_for_function(
            """() => {
                const title = document.querySelector('.prks-tile--main .saved-view-detail .prks-page-title');
                return !!title && title.textContent.trim() === 'E2E Cross-Surface Search';
            }""",
            timeout=15000,
        )
        self.assertEqual(page.evaluate("() => location.hash"), view_hash)
        page.evaluate("(id) => window.prksSavedViewRecords.remove(id)", view_id)
        page.wait_for_selector(
            ".prks-tile--main [data-prks-saved-view-not-found]", timeout=15000
        )
        self.assertEqual(page.evaluate("() => location.hash"), view_hash)

        # Deleting from the detail itself still sends that owner to the index.
        second_id = page.evaluate(
            """async () => (await window.prksSavedViewRecords.create({
                name: 'E2E Second Search',
                search: { mode: 'all', q: 'Related Work', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' },
            }, crypto.randomUUID())).id"""
        )
        # A write that lands while the detail's search read is still loading
        # is not missed: the detail re-resolves without another write.
        held = []

        def hold_first_search(route):
            if held:
                route.continue_()
            else:
                held.append(route)

        page.route("**/api/search?**", hold_first_search)
        with page.expect_request(lambda request: "/api/search?" in request.url, timeout=15000) as search:
            page.evaluate(
                "(id) => { void prksNavigate('#/views/' + encodeURIComponent(id)); }", second_id
            )
        self.assertIn("any=1", search.value.url, "an all-fields view searches all fields")
        page.evaluate(
            """async (id) => window.prksSavedViewRecords.update(id, {
                name: 'E2E Second Renamed',
                search: { mode: 'all', q: 'Related Work', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' },
            }, (await window.prksSavedViewRecords.get(id)).revision)""",
            second_id,
        )
        self.assertEqual(len(held), 1)
        held[0].continue_()
        page.wait_for_function(
            """() => {
                const title = document.querySelector('.prks-tile--main .saved-view-detail .prks-page-title');
                return !!title && title.textContent.trim() === 'E2E Second Renamed';
            }""",
            timeout=15000,
        )
        page.unroute("**/api/search?**", hold_first_search)

        page.route("**/api/saved-views/unreadable", lambda route: route.fulfill(status=500, json={"error": "x"}))
        page.evaluate("() => { void prksNavigate('#/views/unreadable'); }")
        page.locator(".prks-tile--main [data-prks-saved-view-load-error]").wait_for()
        self.assertEqual(page.locator("[data-prks-saved-view-not-found]").count(), 0)
        page.evaluate("(id) => { void prksNavigate('#/views/' + encodeURIComponent(id)); }", second_id)

        page.locator(".prks-tile--main #prks-saved-view-delete").click()
        page.wait_for_selector("#prks-modal-confirm-ok", state="visible", timeout=15000)
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function("() => location.hash === '#/views'")
        page.wait_for_selector(".prks-tile--main .saved-views-page__empty", timeout=15000)
        self.assertEqual(
            page.locator(".prks-tile--main .saved-views-page__list-item").count(), 0
        )
        self.assertIn(
            "No Saved Views yet.",
            page.locator(".prks-tile--main .saved-views-page").inner_text(),
        )

if __name__ == "__main__":
    unittest.main()
