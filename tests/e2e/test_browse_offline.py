"""Offline browse catalogs: #/progress, #/types, #/types/:type, #/recent and
Home -> Recently added.

Three INDEPENDENT projections back these routes. The central thing under test
is that independence: opening a Work is a canonical mutation -- an explicit
one, `POST /api/works/:id/opened`, since `GET /api/works/:id` is a pure read --
and it must cost the Recent cache alone, never the Progress/Types/
Recently-added caches. A single `works:index` carrying `last_opened_at` would
have made one open drop four offline surfaces.
"""
import json
import os
import unittest
from urllib.parse import urlparse

from tests.e2e import test_offline as o
from tests.e2e.fixtures import (
    FOLDER_PARENT_TITLE,
    FOLDER_TAG_NAME,
    PLAYLIST_VIDEO_ONE_TITLE,
    PLAYLIST_VIDEO_TWO_TITLE,
    WORK_A_TITLE,
    WORK_B_TITLE,
    open_library,
    seed_folders_library,
)
from tests.e2e.harness import AppServer, PageCollector, open_app_page, require_chromium


def _seed_bulk_selection(storage_root: str) -> dict:
    """One selectable Work without a PDF or a background thumbnail request."""
    from backend.storage.config import StorageConfig
    from tests import works_fixtures
    from tests.acting_context import current_context

    db = open_library(StorageConfig.for_testing(storage_root))
    work = works_fixtures.add_work(db.database, current_context(), db.storage, WORK_A_TITLE, status="In Progress")
    return {"work_a": work}


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()

BROWSE_KEYS = ('works-browse:index', 'recent:index', 'recently-added:index')
BROWSE_DOMAINS = ('works-browse', 'recent', 'recently-added')


class BrowseOfflineTests(unittest.TestCase):
    def start(self, seed=seed_folders_library):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        return server, page, context, collector

    # ---- helpers ------------------------------------------------------------

    def progress(self, page, status='In Progress'):
        page.evaluate("s => prksNavigate('#/progress?status=' + encodeURIComponent(s))", status)

    def types(self, page):
        page.evaluate("() => prksNavigate('#/types')")

    def type_detail(self, page, doc_type='book'):
        page.evaluate("t => prksNavigate('#/types/' + encodeURIComponent(t))", doc_type)

    def recent(self, page):
        page.evaluate("() => prksNavigate('#/recent')")

    def recently_added(self, page):
        page.evaluate("() => prksNavigate('#/folders')")
        page.wait_for_selector('.prks-folder-library__tab-btn[data-tab="recently-added"]')
        page.evaluate("() => prksSwitchFolderLibraryTab('recently-added')")

    def cache_all(self, page, ids):
        """Warm independent browse projections from stable canonical state.

        Opening a Work queues MARK_WORK_OPENED asynchronously. Its ACK changes
        Recent's coherence generation and can invalidate a GET/cache write
        already in progress. The Recent snapshot must therefore be fetched
        AFTER that ACK has retired, not raced against it on a repeated subtest.
        """
        self.progress(page)
        o._wait_list_cached(page, 'works-browse:index')

        with page.expect_response(
            lambda response: (
                urlparse(response.url).path == '/api/sync/operations'
                and response.request.method == 'POST'
                and (response.request.post_data_json or {}).get('operation') == 'MARK_WORK_OPENED'
                and (response.request.post_data_json or {}).get('entity_id') == ids['work_a']
            ),
        ) as opened:
            o._open_work_from_home(page, WORK_A_TITLE)
        self.assertEqual(
            opened.value.status, 200,
            'Work-open sync returned HTTP %d before Recent warm-up' % opened.value.status,
        )
        self.assertEqual(opened.value.json().get('code'), 'ACKNOWLEDGED',
                         'Work-open event must be acknowledged before Recent warm-up')
        o._wait_entity_cached(page, 'work', ids['work_a'])
        o._drain_durable(page, message='Work-open operation did not retire before Recent warm-up')

        # Separate route/presentation, network and IndexedDB stages. A failed
        # cache publication is not repaired by simply raising the timeout.
        with page.expect_response(
            lambda response: (
                response.request.method == 'GET'
                and urlparse(response.url).path == '/api/recent'
            ),
        ) as recent:
            self.recent(page)
        page.wait_for_function(
            "() => location.hash === '#/recent' && !!window.prksGetFocusedTabContext()"
        )
        self.assertTrue(recent.value.ok,
                        'Recent projection GET returned HTTP %d' % recent.value.status)
        try:
            o._wait_list_cached(page, 'recent:index')
        except AssertionError as error:
            stage = page.evaluate(
                """async () => {
                    const rows = await createPrksOfflineStore().getList('recent:index');
                    const pending = await prksSync.store.listOperations();
                    return {
                        route: location.hash,
                        recentGeneration: prksOfflineDomainGeneration('recent'),
                        recentBlocked: prksOfflineIsDomainBlocked('recent'),
                        indexedDbHasRecent: !!rows,
                        outstandingOperations: pending.map(op => ({
                            operation: op.operation, status: op.status
                        })),
                    };
                }"""
            )
            raise AssertionError(
                'Recent GET returned HTTP %d but cache publication failed: %r' %
                (recent.value.status, stage)
            ) from error

        page.evaluate("() => prksNavigate('#/folders')")
        o._wait_list_cached(page, 'folders:index')
        self.recently_added(page)
        o._wait_list_cached(page, 'recently-added:index')

    def generations(self, page):
        return {d: o._domain_generation(page, d) for d in BROWSE_DOMAINS}

    def changed(self, page, before, expected):
        for domain, generation in before.items():
            with self.subTest(domain=domain):
                if domain in expected:
                    self.assertGreater(o._domain_generation(page, domain), generation)
                else:
                    self.assertEqual(o._domain_generation(page, domain), generation)

    def acknowledged(self, page):
        page.evaluate("""async () => {
            const deadline = Date.now() + 30000;
            while (Date.now() < deadline) {
                const rows = await prksSync.store.listOperations();
                if (!rows.some(op => op.status !== 'conflict')) return;
                await new Promise(r => setTimeout(r, 100));
            }
        }""")

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate("async () => { try { await prksRequest('/api/settings'); } catch (_) {} }")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'offline'")

    def all_paths(self, page):
        seen = []
        page.on('request', lambda req: seen.append(urlparse(req.url).path))
        return seen

    # ---- cached rendering ---------------------------------------------------

    def test_a_card_click_selects_and_a_failed_status_change_says_so(self):
        def seed(root):
            _seed_bulk_selection(root)
            return _seed_bulk_selection(root)

        _, page, _, _ = self.start(seed)
        self.progress(page)
        page.locator(".prks-work-select-btn:visible").first.click()
        cards = page.locator(".project-card--work-card:visible")
        route = page.evaluate("() => location.hash")
        cards.nth(0).locator(".card-title").click()
        cards.nth(1).locator(".work-card__thumb").click()
        checked = page.locator(".work-card__checkbox:checked")
        self.assertEqual(checked.count(), 2)
        cards.nth(1).locator(".card-title").click(modifiers=["ControlOrMeta"])
        page.wait_for_function("() => document.querySelectorAll('#prks-workspace-tabs [role=tab]').length === 2")
        self.assertEqual((checked.count(), page.evaluate("() => location.hash")), (2, route))

        page.locator('[data-bulk-open="status"]').click()
        page.locator(".prks-bulk-sheet__body [data-value='Paused']").click()
        apply = page.locator("[data-bulk-apply]")
        error = page.locator(".prks-bulk-sheet__error")
        page.route("**/api/works/bulk", lambda route: route.fulfill(
            status=500, content_type="application/json", body='{"error": "internal detail"}'))
        apply.click()
        error.get_by_text("Could not update the selected files.", exact=True).wait_for()
        page.unroute("**/api/works/bulk")
        page.route("**/api/works/bulk", lambda route: route.abort())
        apply.click()
        error.get_by_text("PRKS did not answer.").wait_for()
        self.assertEqual(checked.count(), 2)

    def test_bulk_tags_fit_above_a_panned_keyboard(self):
        from backend.domain.organization import tag_commands
        from backend.storage.config import StorageConfig
        from tests.acting_context import current_context

        def seed(root):
            ids = _seed_bulk_selection(root)
            db = open_library(StorageConfig.for_testing(root))
            for index in range(12):
                tag_commands.create(db.database, current_context(), f"Habitat {index}", "#4868a0")
            return ids

        _, page, _, _ = self.start(seed)
        page.set_viewport_size({"width": 320, "height": 720})
        self.progress(page)
        page.locator(".prks-work-select-btn:visible").first.click()
        page.locator(".work-card__checkbox:visible").first.check()
        selected = page.locator(".work-card__checkbox:checked").first
        self.assertTrue(selected.get_attribute("aria-describedby"))
        self.assertEqual(
            selected.get_attribute("aria-describedby"),
            selected.evaluate("el => el.closest('[data-work-id]').querySelector('.work-card__link').getAttribute('aria-describedby')"),
        )
        page.locator("[data-bulk-more]").click()
        page.locator('[data-bulk-more-item="tags"]').click()
        panel = page.locator(".prks-bulk-sheet__panel")
        panel.get_by_role("checkbox").first.check()
        panel.get_by_role("searchbox").fill("habitat")
        self.assertTrue(panel.evaluate("""panel => {
            const viewport = window.visualViewport;
            try {
                Object.defineProperty(viewport, 'height', {value: 380, configurable: true});
                viewport.dispatchEvent(new Event('resize'));
                Object.defineProperty(viewport, 'offsetTop', {value: 48, configurable: true});
                viewport.dispatchEvent(new Event('scroll'));
                const list = panel.querySelector('.prks-bulk-choice-list');
                list.scrollTop = list.scrollHeight;
                const visible = el => {
                    const rect = el.getBoundingClientRect();
                    return rect.top >= 48 && rect.bottom <= 428;
                };
                return list.scrollTop > 0 && list.clientHeight >= 44 && visible(list.lastElementChild)
                    && visible(panel.querySelector('[data-bulk-search]'))
                    && visible(panel.querySelector('[data-bulk-apply]'))
                    && panel.scrollHeight <= panel.clientHeight;
            } finally {
                delete viewport.height;
                delete viewport.offsetTop;
                viewport.dispatchEvent(new Event('resize'));
            }
        }"""))
        self.assertTrue(panel.locator("[data-bulk-apply]").is_enabled())

    def test_bulk_controls_keep_local_digits_and_tablet_touch_targets(self):
        server = AppServer(seed_fn=_seed_bulk_selection)
        self.addCleanup(server.stop_later)
        server.start()
        context = _BROWSER.new_context(
            locale="fa-IR", has_touch=True, viewport={"width": 390, "height": 844},
            service_workers="block",
        )
        self.addCleanup(context.close)
        page = context.new_page()
        collector = PageCollector(page, server.origin)
        self.addCleanup(collector.assert_clean)
        page.goto(server.origin + "/#/progress?status=In%20Progress", wait_until="domcontentloaded")
        controls = page.locator(".prks-tile--main .prks-list-header .page-header__actions")
        select = controls.locator(".prks-work-select-btn")
        select.wait_for()
        buttons = controls.locator("button:visible")
        self.assertEqual(buttons.count(), 3)
        self.assertTrue(buttons.evaluate_all("""items => {
            const boxes = items.map(b => b.getBoundingClientRect())
            return boxes.every(b => b.width >= 44 && b.height >= 44 &&
                Math.abs(b.top - boxes[0].top) <= 2 && b.right <= innerWidth)
        }"""))
        controls.locator('[data-value="List"]').tap()
        page.locator(".prks-tile--main .work-browse-collection--list").wait_for()
        active_list = controls.locator('[data-value="List"][aria-checked="true"]')
        active_list.wait_for()
        active_list.locator("svg").wait_for()
        self.assertTrue(controls.evaluate("""group => {
            const weight = checked => parseFloat(getComputedStyle(
                group.querySelector('[aria-checked="' + checked + '"] svg')
            ).strokeWidth)
            return weight(true) > weight(false)
        }"""))
        select.tap()
        page.locator(".work-card__checkbox:visible").first.check()
        bar = page.locator("#prks-bulk-toolbar")
        self.assertTrue(bar.locator("[data-bulk-number]").is_visible())
        self.assertEqual(bar.locator("[data-bulk-number]").text_content(), "۱")
        self.assertIn("۱", bar.locator("[data-bulk-count]").text_content() or "")

        page.set_viewport_size({"width": 1024, "height": 768})
        self.assertTrue(page.evaluate("matchMedia('(pointer: coarse)').matches"))
        sizes = bar.locator("button:visible").evaluate_all(
            "buttons => buttons.map(b => [b.offsetWidth, b.offsetHeight])"
        )
        self.assertEqual(len(sizes), 9)
        for width, height in sizes:
            self.assertGreaterEqual(min(width, height), 44)

    def test_bulk_folder_search_prioritizes_names_and_confirms_the_full_path(self):
        from backend.domain.organization import folder_commands
        from backend.storage.config import StorageConfig
        from tests.acting_context import current_context

        def seed(root):
            ids = _seed_bulk_selection(root)
            db = open_library(StorageConfig.for_testing(root))
            ctx = current_context()
            folder_commands.create(db.database, ctx, "Annual marsh survey", "", None)
            parent = folder_commands.create(db.database, ctx, "West", "", None)
            marsh = folder_commands.create(db.database, ctx, "Marsh", "", parent)
            folder_commands.create(db.database, ctx, "Tides", "", marsh)
            folder_commands.create(db.database, ctx, "Marsh birds", "", None)
            return ids

        _, page, _, _ = self.start(seed)
        self.progress(page)
        page.locator(".prks-work-select-btn:visible").first.click()
        page.locator(".work-card__checkbox:visible").first.check()
        page.locator('[data-bulk-open="folder"]').click()
        sheet = page.locator("#prks-bulk-sheet")
        search = sheet.get_by_role("searchbox")
        search.fill("marsh")
        names = sheet.locator("label:visible .prks-bulk-folder-label")
        self.assertEqual(names.all_text_contents(), ["Marsh", "Marsh birds", "Annual marsh survey", "Tides"])
        search.press("ArrowDown")
        self.assertTrue(sheet.get_by_role("radio").first.evaluate("el => el === document.activeElement"))
        self.assertTrue(sheet.locator("[data-bulk-apply]").is_disabled())
        page.keyboard.press("Space")
        self.assertIn("West → Marsh", sheet.locator(".prks-bulk-sheet__confirm").inner_text())
        search.fill("west → marsh → tides")
        self.assertEqual(names.all_text_contents(), ["Tides"])
        self.assertTrue(sheet.locator("[data-bulk-apply]").is_disabled())
        search.fill("")
        self.assertEqual(names.nth(1).inner_text(), "Annual marsh survey")

    def test_bulk_tag_alias_focus_and_selected_review(self):
        from backend.domain.organization import tag_commands
        from backend.storage.config import StorageConfig
        from tests.acting_context import current_context

        def seed(root):
            ids = _seed_bulk_selection(root)
            db = open_library(StorageConfig.for_testing(root))
            ctx = current_context()
            tag_commands.create(db.database, ctx, "Annual marsh habitat survey", "#4868a0")
            tid = tag_commands.create(db.database, ctx, "Wetlands", "#4868a0")["id"]
            tag_commands.add_alias(db.database, ctx, tid, "Marsh habitat")
            for name in ("Skola", "Škola"):
                tag_commands.create(db.database, ctx, name, "#4868a0")
            ids["wetlands"] = tid
            return ids

        server, page, _, _ = self.start(seed)
        self.progress(page)
        page.locator(".prks-work-select-btn:visible").first.click()
        page.locator(".work-card__checkbox:visible").first.check()
        page.locator('[data-bulk-open="tags"]').click()
        sheet = page.locator("#prks-bulk-sheet")
        search = sheet.get_by_role("searchbox")
        names = sheet.locator("label:visible .prks-bulk-tag-label")
        for typed, order in (("Škola", ["Škola", "Skola"]), ("skola", ["Skola", "Škola"])):
            search.fill(typed)
            self.assertEqual(names.all_text_contents(), order)
        search.fill("MARSH   habitat")
        match = sheet.get_by_role("checkbox").first
        self.assertEqual(match.get_attribute("value"), server.ids["wetlands"])
        self.assertEqual(sheet.locator("label:visible [data-tag-alias]").first.inner_text(), "Marsh habitat")
        search.press("ArrowDown")
        page.keyboard.press("Space")
        self.assertTrue(match.is_checked())
        self.assertTrue(match.evaluate("el => el === document.activeElement"))
        search.fill("annual")
        sheet.get_by_role("checkbox").check()
        sheet.locator("[data-bulk-review]").click()
        self.assertEqual(sheet.get_by_role("checkbox", checked=True).count(), 2)
        self.assertTrue(sheet.get_by_role("checkbox", name="Wetlands", exact=True).is_checked())
        self.assertTrue(sheet.locator("[data-bulk-apply]").is_enabled())

    def test_bulk_choice_search_uses_cached_paths_and_keeps_checked_tags(self):
        server, page, context, _c = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("() => fetchTags({requireAvailable: true})")
        self.progress(page)
        page.locator(".prks-work-select-btn:visible").first.click()
        page.locator(".work-card__checkbox:visible").first.check()
        self.offline(page, context)
        panel = page.locator("#prks-bulk-sheet")
        search = panel.get_by_role("searchbox")
        apply = panel.locator("[data-bulk-apply]")
        folder_button = page.locator('[data-bulk-open="folder"]')
        folder_button.click()
        search.wait_for()
        seen = self.all_paths(page)
        search.fill(FOLDER_PARENT_TITLE)
        child = panel.locator(f'input[value="{server.ids["folder_child"]}"]')
        child.check()
        self.assertTrue(apply.is_enabled())
        search.fill("unknown destination")
        child.wait_for(state="detached")
        self.assertTrue(apply.is_disabled())
        panel.get_by_role("button", name="Clear search").click()
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        page.keyboard.press("Escape")
        self.assertTrue(folder_button.evaluate("el => el === document.activeElement"))
        self.assertNotIn("/api/folders", seen)

        page.locator("[data-bulk-more]").click()
        page.locator('[data-bulk-more-item="tags"]').click()
        tag = panel.get_by_role("checkbox", name=FOLDER_TAG_NAME)
        tag.check()
        self.assertEqual(search.get_attribute("aria-label"), "Search tags…")
        self.assertEqual(search.get_attribute("placeholder"), "Search tags…")
        seen.clear()
        search.fill("unrelated")
        self.assertFalse(tag.is_visible())
        panel.get_by_role("button", name="Show selected").click()
        self.assertTrue(tag.is_checked())
        self.assertTrue(apply.is_enabled())
        self.assertNotIn("/api/tags", seen)

        # Hold the call before the real offline guard presents its alert.
        page.evaluate("""() => {
            const submit = window.bulkUpdateWorks;
            window.bulkUpdateWorks = async payload => {
                await new Promise(resolve => { window.releaseBulk = resolve; });
                window.bulkUpdateWorks = submit;
                prksOfflineNoteRequestFailure();
                return submit(payload);
            };
        }""")
        apply.press("Enter")
        self.assertTrue(apply.is_disabled())
        self.assertTrue(panel.evaluate("el => el.contains(document.activeElement)"))
        page.keyboard.press("Tab")
        self.assertTrue(panel.evaluate("el => el.contains(document.activeElement)"))
        page.evaluate("() => window.releaseBulk()")
        ok = page.locator("#prks-modal-confirm-ok")
        page.locator("#prks-modal-confirm-ok:focus").wait_for()
        page.keyboard.press("Tab")
        self.assertTrue(ok.evaluate("el => el === document.activeElement"))
        ok.click()
        panel.get_by_role("alert").wait_for()
        panel.locator(":focus").wait_for()
        self.assertTrue(apply.is_enabled())
        page.keyboard.press("Shift+Tab")
        self.assertTrue(panel.evaluate("el => el.contains(document.activeElement)"))
        self.assertNotIn("/api/works/bulk", seen)

    @staticmethod
    def seed_survey_folder(root):
        from backend.domain.organization import folder_commands
        from backend.storage.config import StorageConfig
        from tests import works_fixtures
        from tests.acting_context import current_context

        db = open_library(StorageConfig.for_testing(root))
        ctx = current_context()
        folder = folder_commands.create(db.database, ctx, "Coast", "", None)
        works = []
        for number in range(7):
            work = works_fixtures.add_work(db.database, ctx, db.storage, f"Survey {number}")
            folder_commands.file_work(db.database, ctx, folder, work)
            works.append(work)
        return {"folder": folder, "works": works}

    def test_bulk_review_keeps_hidden_files_visible_and_changes_only_selection(self):
        server, page, _, _ = self.start(self.seed_survey_folder)
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("id => prksNavigate('#/folders/' + id)", server.ids["folder"])
        page.locator(".prks-work-select-btn:visible").first.click()
        page.locator("[data-bulk-more]").click()
        page.locator('[data-bulk-more-item="all"]').click()
        page.locator(".folder-file-search").fill("Survey 1")
        review = page.locator('[data-bulk-open="review"]')
        visible = review.locator("[data-bulk-number]").inner_text()
        named = page.get_by_role("button", name=review.locator("[data-bulk-count]").text_content(), exact=True)
        self.assertEqual(named.count(), 1)
        self.assertTrue(named.evaluate("el => el.matches('[data-bulk-open=\"review\"]')"))
        self.assertIn(visible, review.locator("[data-bulk-count]").text_content())
        self.assertEqual(review.get_attribute("title"), "Review 7 files")
        sheet = page.locator("#prks-bulk-sheet")
        seen = self.all_paths(page)
        review.click()
        self.assertEqual(sheet.locator(".prks-bulk-file__note").count(), 6)
        sheet.get_by_role("checkbox", name="Survey 0").uncheck()
        page.keyboard.press("Escape")
        self.assertTrue(review.evaluate("el => el === document.activeElement"))
        self.assertEqual(len(page.evaluate("prksWorkSelectionGetIds()")), 7)

        review.press("Enter")
        search = sheet.get_by_role("searchbox")
        search.fill("survey 0")
        sheet.get_by_role("checkbox").uncheck()
        search.fill("survey 1")
        self.assertTrue(sheet.get_by_role("checkbox").is_checked())
        sheet.get_by_role("button", name="Keep 6 files").click()
        self.assertEqual(set(page.evaluate("prksWorkSelectionGetIds()")), set(server.ids["works"][1:]))
        page.locator(".folder-file-search").fill("")
        self.assertEqual(page.locator(".work-card__checkbox:checked").count(), 6)
        page.locator('[data-bulk-open="status"]').click()
        sheet.get_by_role("button", name="Completed").click()
        self.assertIn("6 files", sheet.locator(".prks-bulk-sheet__confirm").inner_text())
        self.assertNotIn("/api/works/bulk", seen)

    def test_bulk_review_calls_a_file_hidden_only_when_no_pane_shows_it(self):
        server, page, _, _ = self.start(self.seed_survey_folder)
        page.set_viewport_size({"width": 1440, "height": 900})
        page.evaluate("id => prksNavigate('#/folders/' + id)", server.ids["folder"])
        page.locator(".prks-tile--main .folder-file-search").wait_for()
        page.evaluate("id => prksNavigate('#/folders/' + id, { target: 'tile' })", server.ids["folder"])
        page.locator(".prks-tile--secondary .folder-file-search").fill("Survey 1")
        page.locator(".prks-tile--main .prks-work-select-btn").click()
        page.locator("[data-bulk-select-all]").click()
        review = page.locator('[data-bulk-open="review"]')
        sheet = page.locator("#prks-bulk-sheet")

        review.click()
        sheet.get_by_role("checkbox", name="Survey 0").wait_for()
        self.assertEqual(sheet.locator(".prks-bulk-file__note").count(), 0)
        page.keyboard.press("Escape")

        page.locator(".prks-tile--main .folder-file-search").fill("Survey 1")
        review.click()
        sheet.get_by_role("checkbox", name="Survey 0").wait_for()
        self.assertEqual(sheet.locator(".prks-bulk-file__note").count(), 6)
        page.keyboard.press("Escape")

        def checkbox(tile):
            card = page.locator(tile + " .project-card--work-card", has_text="Survey 1")
            return card.locator(".work-card__checkbox")

        checkbox(".prks-tile--main").uncheck()
        self.assertFalse(checkbox(".prks-tile--secondary").is_checked())

    def test_progress_shortcuts_follow_main_pane_width(self):
        server, page, _context, _collector = self.start(seed=_seed_bulk_selection)
        page.set_viewport_size({"width": 1440, "height": 900})
        self.progress(page)
        nav = page.locator(".prks-tile--main .progress-nav")
        nav.locator("a svg").nth(4).wait_for()
        self.assertEqual(nav.locator(".progress-nav__label:visible").count(), 5)

        page.evaluate("id => prksNavigate('#/works/' + id, { target: 'tile' })", server.ids["work_a"])
        splitter = page.locator(".prks-workspace-canvas > .prks-splitter")
        splitter.press("Home")
        self.assertGreater(page.locator("#main-content").evaluate("el => el.clientWidth"), 680)
        self.assertLess(nav.evaluate("el => el.clientWidth"), 680)
        self.assertEqual(nav.locator(".progress-nav__label:visible").count(), 0)
        counts = nav.locator(".progress-nav__count:visible")
        self.assertEqual(counts.all_text_contents(), ["0", "0", "1", "0", "0"])
        self.assertTrue(counts.evaluate_all("""items => items.every(item =>
            item.getBoundingClientRect().top === items[0].getBoundingClientRect().top)"""))
        splitter.press("End")
        self.assertEqual(nav.locator(".progress-nav__label:visible").count(), 5)

    def test_progress_renders_offline_from_the_cached_catalog(self):
        server, page, context, _c = self.start()
        self.progress(page)
        o._wait_list_cached(page, 'works-browse:index')
        self.offline(page, context)
        seen = self.all_paths(page)
        self.progress(page)
        o._wait_offline_banner(page)
        text = o._content_text(page)
        self.assertIn(WORK_A_TITLE, text)
        # work_b is 'Not Started', so it must not appear under 'In Progress'.
        self.assertNotIn(WORK_B_TITLE, text)
        # Switch directly from the cached list, without opening the sidebar.
        page.set_viewport_size({"width": 320, "height": 720})
        shortcuts = page.locator(".prks-tile--main .progress-nav a")
        self.assertTrue(shortcuts.evaluate_all("""links => {
            const boxes = links.map(link => link.getBoundingClientRect());
            return boxes.length === 5 && boxes.every(box =>
                box.width >= 44 && box.height >= 44 && box.top === boxes[0].top &&
                box.left >= 0 && box.right <= innerWidth);
        }"""))
        current = page.locator('.prks-tile--main .progress-nav a[aria-current="page"]')
        self.assertTrue(current.evaluate("link => link.classList.contains('prks-segmented__btn--active')"))
        self.assertEqual(current.evaluate("link => getComputedStyle(link).boxShadow"), "none")
        target = page.locator('.prks-tile--main .progress-nav a[href="#/progress?status=Not%20Started"]')
        target.press("Enter")
        page.locator('.prks-tile--main .progress-nav a[aria-current="page"][href$="Not%20Started"]').wait_for()
        o._wait_offline_banner(page)
        text = o._content_text(page)
        self.assertIn(WORK_B_TITLE, text)
        self.assertNotIn(WORK_A_TITLE, text)
        # Filtering is a pure local projection of the cached catalog.
        self.assertEqual([p for p in seen if p.startswith('/api/works/')], [])

    def test_filtering_file_type_preserves_bulk_selection_and_scopes_select_all(self):
        server, page, _context, _collector = self.start()
        page.set_viewport_size({"width": 390, "height": 844})
        self.type_detail(page, "online")
        main = page.locator(".prks-tile--main")
        search = main.locator(".prks-collection-filter input")
        first = server.ids["playlist_video_one"]
        second = server.ids["playlist_video_two"]
        search.fill(PLAYLIST_VIDEO_ONE_TITLE)
        search.press("Enter")
        main.locator(f'[data-work-id="{first}"] .work-card__link:focus').wait_for()
        main.locator(".prks-work-select-btn").click()
        page.locator("[data-bulk-more]").click()
        page.locator('[data-bulk-more-item="all"]').click()
        self.assertEqual(page.evaluate("prksWorkSelectionGetIds()"), [first])
        search.fill(PLAYLIST_VIDEO_TWO_TITLE)
        search.press("Enter")
        main.locator(f'[data-work-id="{second}"] .work-card__checkbox:focus').wait_for()
        page.keyboard.press("Space")
        search.press("Escape")
        self.assertEqual(search.input_value(), "")
        self.assertCountEqual(page.evaluate("prksWorkSelectionGetIds()"), [first, second])
        search.press("Escape")
        self.assertFalse(page.evaluate("prksWorkSelectionIsActive()"))

    def test_types_and_type_detail_render_offline_from_one_cache(self):
        server, page, context, _c = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        # Visiting Types alone must warm the same catalog Type detail uses.
        self.types(page)
        o._wait_list_cached(page, 'works-browse:index')
        self.offline(page, context)
        self.types(page)
        o._wait_offline_banner(page)
        self.assertIn('File Types', o._content_text(page))
        book = page.locator('.prks-tile--main a[href="#/types/book"]')
        book.focus()
        page.keyboard.press("Enter")
        page.wait_for_selector(".prks-tile--main [data-prks-types-detail]")
        self.assertEqual(page.evaluate("location.hash"), "#/types/book")
        o._wait_offline_banner(page)
        detail = o._content_text(page)
        self.assertIn(WORK_A_TITLE, detail)
        self.assertNotIn(WORK_B_TITLE, detail)

    def test_recent_renders_offline_from_its_own_snapshot(self):
        server, page, context, _c = self.start()
        ids = server.ids
        # The Work-open ACK bumps Recent's generation; fetch Recent after it
        # retires, or its cache write is refused (see cache_all). The open is
        # recorded fire-and-forget, so an empty outbox alone can mean it is not
        # stored YET: wait for its acknowledgement first, as cache_all does.
        with page.expect_response(
            lambda response: (
                urlparse(response.url).path == '/api/sync/operations'
                and response.request.method == 'POST'
                and (response.request.post_data_json or {}).get('operation') == 'MARK_WORK_OPENED'
                and (response.request.post_data_json or {}).get('entity_id') == ids['work_a']
            ),
        ) as opened:
            o._open_work_from_home(page, WORK_A_TITLE)
        self.assertEqual(opened.value.json().get('code'), 'ACKNOWLEDGED',
                         'Work-open event must be acknowledged before Recent warm-up')
        o._wait_entity_cached(page, 'work', ids['work_a'])
        o._drain_durable(page, message='Work-open operation did not retire before Recent warm-up')
        self.recent(page)
        o._wait_list_cached(page, 'recent:index')
        self.offline(page, context)
        self.recent(page)
        o._wait_offline_banner(page)
        text = o._content_text(page)
        self.assertIn(WORK_A_TITLE, text)
        page.set_viewport_size({"width": 320, "height": 720})
        page.locator('.prks-tile--main .work-browse-mode [data-value="List"]').click()
        page.locator('.prks-tile--main .work-browse-collection--list').wait_for()
        card = page.locator('.prks-tile--main .work-card__link', has_text=WORK_A_TITLE).first
        self.check_card_date(card, "Last opened: ")

    def test_recently_added_renders_offline_and_is_no_longer_disabled(self):
        server, page, context, _c = self.start()
        page.evaluate("() => prksNavigate('#/folders')")
        o._wait_list_cached(page, 'folders:index')
        self.recently_added(page)
        o._wait_list_cached(page, 'recently-added:index')
        self.offline(page, context)
        page.evaluate("() => prksNavigate('#/folders')")
        o._wait_offline_banner(page)
        tab = page.locator('.prks-folder-library__tab-btn[data-tab="recently-added"]')
        self.assertFalse(tab.is_disabled(), 'Recently added is cached now')
        page.evaluate("() => prksSwitchFolderLibraryTab('recently-added')")
        # Wait for the actual cached Recently Added pane, not a fixed 700ms
        # after the tab switch. Check the title and date in that pane.
        page.wait_for_function(
            """title => {
                const pane = document.querySelector('[data-pane="recently-added"]');
                const text = pane && pane.textContent || '';
                return !!pane && pane.getAttribute('aria-hidden') === 'false'
                    && text.includes(title) && !!pane.querySelector('.work-card__timestamp');
            }""",
            arg=WORK_A_TITLE,
        )
        text = o._content_text(page)
        self.assertIn(WORK_A_TITLE, text)
        card = page.locator('#prks-folder-library-recently-added .work-card__link', has_text=WORK_A_TITLE).first
        self.check_card_date(card, "Added ")

    def check_card_date(self, card, prefix):
        stamp = card.locator('.work-card__timestamp')
        icon = stamp.locator('svg')
        icon.wait_for()
        date = stamp.locator('.work-card__date')
        date.wait_for()
        value = date.inner_text()
        self.assertTrue(value.strip())
        self.assertEqual(stamp.inner_text(), value)
        description = prefix + value
        from playwright.sync_api import expect
        expect(card).to_have_accessible_name(card.locator('.card-title').inner_text())
        facts = [card.locator(part).inner_text() for part in ('.work-card__meta', '.status-badge', '.prks-doc-type')]
        expect(card).to_have_accessible_description(' '.join([*facts, description]))
        self.assertEqual(stamp.get_attribute('title'), description)
        self.assertTrue(stamp.evaluate("el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight"))
        icon.evaluate("svg => svg.remove()")
        self.assertEqual(stamp.inner_text(), description)

    def test_cached_browse_routes_request_no_thumbnails(self):
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        self.offline(page, context)
        seen = self.all_paths(page)
        for go in (self.progress, self.type_detail, self.recent):
            go(page)
            o._wait_offline_banner(page)
        self.recently_added(page)
        page.wait_for_timeout(700)
        self.assertEqual([p for p in seen if 'thumbnail' in p], [])

    # ---- unavailable vs empty ----------------------------------------------

    def test_missing_snapshots_report_unavailable_not_an_empty_library(self):
        server, page, context, _c = self.start()
        self.offline(page, context)
        for go, label in (
            (self.progress, 'Progress not available offline'),
            (self.types, 'Types not available offline'),
            (self.recent, 'Recently opened not available offline'),
        ):
            with self.subTest(label=label):
                page.evaluate("() => prksNavigate('#/concepts')")
                page.wait_for_timeout(200)
                go(page)
                o._wait_offline_unavailable(page)
                self.assertIn(label, o._content_text(page))

    def test_cached_empty_catalog_is_a_legitimate_empty_state(self):
        server, page, context, _c = self.start()
        self.progress(page)
        o._wait_list_cached(page, 'works-browse:index')
        page.evaluate("() => window.createPrksOfflineStore().putList('works-browse:index', [])")
        page.wait_for_timeout(250)
        self.offline(page, context)
        self.progress(page)
        o._wait_offline_banner(page)
        text = o._content_text(page)
        self.assertNotIn('Progress not available offline', text)
        self.assertIn('No files with this progress status yet.', text)

    def test_missing_recently_added_snapshot_reports_its_own_state(self):
        server, page, context, _c = self.start()
        page.evaluate("() => prksNavigate('#/folders')")
        o._wait_list_cached(page, 'folders:index')
        self.offline(page, context)
        page.evaluate("() => prksNavigate('#/folders')")
        o._wait_offline_banner(page)
        page.evaluate("() => prksSwitchFolderLibraryTab('recently-added')")
        # The read-through must first fail at the transport layer, so wait on
        # the rendered outcome rather than a fixed delay.
        page.wait_for_function(
            """() => {
                const p = document.querySelector('#prks-folder-library-recently-added');
                return !!p && p.textContent.indexOf('not available offline') !== -1;
            }""",
            timeout=20000,
        )

    # ---- independence: the reason there are three caches --------------------

    def test_opening_a_work_costs_recent_alone(self):
        """The defining property of this milestone. A single catalog carrying
        last_opened_at would drop Progress, Types and Recently added here."""
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        before = self.generations(page)

        o._open_work_from_home(page, WORK_B_TITLE)
        o._wait_entity_cached(page, 'work', ids['work_b'])
        # Recent follows the acknowledgement of the open.
        page.wait_for_function("g => prksOfflineDomainGeneration('recent') > g",
                               arg=before['recent'])
        self.acknowledged(page)

        self.changed(page, before, {'recent'})
        # The other two snapshots are still on the device and still serve.
        self.assertIsNotNone(o._cached_list(page, 'works-browse:index'))
        self.assertIsNotNone(o._cached_list(page, 'recently-added:index'))
        self.offline(page, context)
        self.progress(page)
        o._wait_offline_banner(page)
        self.assertIn(WORK_A_TITLE, o._content_text(page))

    def test_internal_refreshes_never_record_an_open(self):
        """The regression this milestone exists for.

        `GET /api/works/:id` used to stamp `last_opened_at`, so every internal
        refresh after a save silently reordered Recent -- while the UI left
        `recent:index` eligible, because it correctly believed a tag or folder
        edit had nothing to do with Recent. Each case below drives the REAL UI
        path, refresh read included.
        """
        server, page, context, _c = self.start()
        ids = server.ids
        tag_id = page.evaluate(
            """async () => {
                const res = await prksRequest('/api/tags', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: 'Browse Open Probe Tag' }),
                });
                return (await res.json()).id;
            }"""
        )
        cases = (
            ('folder move', """async ([wid, fid]) => {
                    await patchWorkFolder(wid, fid);
                    const deadline = Date.now() + 30000;
                    while (Date.now() < deadline) {
                        const rows = await prksSync.store.listOperations();
                        if (!rows.some(op => op.status !== 'conflict')) break;
                        await new Promise(r => setTimeout(r, 100));
                    }
                    const remaining = await prksSync.store.listOperations();
                    if (remaining.length) throw new Error('Folder mutation did not acknowledge');
                    await fetchWorkDetails(wid);
                }""", ['work_a', 'folder_child']),
            ('tag add', """async ([wid, tid]) => {
                    const response = await prksRequest('/api/works/' + encodeURIComponent(wid) + '/tags', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ tag_id: tid }),
                    });
                    if (!response.ok) throw new Error('Tag add returned HTTP ' + response.status);
                    await fetchWorkDetails(wid);
                }""", ['work_a', None]),
            # Patch `status`, not `title`: renaming would break the
            # title-based card lookup the next iteration uses.
            ('metadata save', """async ([wid]) => {
                    const response = await prksRequest('/api/works/' + encodeURIComponent(wid), {
                        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ status: 'Paused' }),
                    });
                    if (!response.ok) throw new Error('Metadata save returned HTTP ' + response.status);
                    await fetchWorkDetails(wid);
                }""", ['work_a', None]),
            ('playlist set', """async ([wid, plid]) => {
                    await addWorkToPlaylist(plid, wid);
                    await fetchWorkDetails(wid);
                }""", ['work_b', 'playlist_b']),
        )
        # A single acknowledged foreground Work-open establishes the Recent
        # snapshot before any internal refresh. Reopening the Work before each
        # subtest creates extra MARK_WORK_OPENED intents and can conceal a
        # stale/evicted Recent snapshot caused by an earlier mutation.
        self.cache_all(page, ids)
        # Playlist membership writes require the acknowledged Work revision.
        # Prime only that base, using a pure read (never a foreground Work-open).
        page.evaluate(
            "id => { void prksReadWorkPlaylistState(id).catch(() => {}); }",
            ids['work_b'],
        )
        o._wait_entity_cached(page, 'work-playlist-state', ids['work_b'])
        initial_recent = o._cached_list(page, 'recent:index')
        self.assertIsNotNone(initial_recent)
        baseline = [
            (row['id'], row['last_opened_at'])
            for row in initial_recent['value']
        ]
        for label, script, keys in cases:
            with self.subTest(case=label):
                before = self.generations(page)
                preexisting = o._cached_list(page, 'recent:index')
                self.assertIsNotNone(
                    preexisting,
                    '%s evicted Recent before the next internal refresh' % label,
                )
                self.assertEqual(
                    [(row['id'], row['last_opened_at']) for row in preexisting['value']],
                    baseline,
                    '%s started with an unexpectedly replaced Recent snapshot' % label,
                )
                arg = [ids.get(keys[0]), tag_id if keys[1] is None else ids.get(keys[1])]
                page.evaluate(script, arg)
                o._drain_durable(page, message='%s mutation never acknowledged' % label)
                # The mutation must actually occur. Otherwise a broken/no-op
                # wrapper can satisfy every Recent-cache non-invalidation check.
                updated_work = page.evaluate("id => fetchWorkDetails(id)", arg[0])
                self.assertIsNotNone(updated_work, label)
                if label == 'folder move':
                    self.assertEqual(updated_work.get('folder_id'), ids['folder_child'])
                elif label == 'tag add':
                    self.assertTrue(
                        any(str(tag.get('id')) == str(tag_id)
                            for tag in updated_work.get('tags', [])),
                        'tag add did not modify the Work',
                    )
                elif label == 'metadata save':
                    self.assertEqual(updated_work.get('status'), 'Paused')
                elif label == 'playlist set':
                    self.assertEqual(updated_work.get('playlist_id'), ids['playlist_b'])
                # This test also asserts a negative effect (no recent open).
                # A bounded observation window covers delayed requests/ACKs.
                page.wait_for_timeout(400)

                # Asserting only on the client generation cannot detect this
                # bug: the defect IS that the client stays unaware while the
                # server representation moves. The real invariant is that the
                # snapshot the device still considers eligible matches what
                # the server would serve right now.
                envelope = o._cached_list(page, 'recent:index')
                self.assertIsNotNone(envelope, label)
                cached = envelope['value']
                self.assertEqual(
                    [(row['id'], row['last_opened_at']) for row in cached],
                    baseline,
                    '%s altered the original cached Recent rows' % label,
                )
                fresh = page.evaluate(
                    """async () => {
                        const res = await prksRequest('/api/recent');
                        return await res.json();
                    }"""
                )
                self.assertEqual(
                    [(r['id'], r['last_opened_at']) for r in cached],
                    [(r['id'], r['last_opened_at']) for r in fresh],
                    "%s changed the server's Recent while recent:index stayed eligible" % label,
                )
                self.assertEqual(
                    o._domain_generation(page, 'recent'), before['recent'],
                    "%s recorded an open" % label,
                )

    def test_a_genuine_foreground_open_does_record_one(self):
        """The other half: the explicit event must still fire for real opens.

        It now travels the durable semantic queue rather than its own endpoint,
        so the same path serves an online open and one made from cache while
        PRKS is unreachable."""
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        before = self.generations(page)
        seen = []
        page.on('request', lambda req: seen.append(urlparse(req.url).path)
                if req.method == 'POST' else None)

        o._open_work_from_home(page, WORK_B_TITLE)
        o._wait_entity_cached(page, 'work', ids['work_b'])
        page.wait_for_function(
            "(g) => window.prksOfflineDomainGeneration('recent') > g",
            arg=before['recent'], timeout=20000,
        )
        self.assertIn('/api/sync/operations', seen)
        ledger = page.evaluate(
            """async () => {
                const res = await prksRequest('/api/recent');
                return await res.json();
            }"""
        )
        self.assertEqual(ledger[0]['id'], ids['work_b'], 'the open reordered the server Recent')
        # Acknowledgement reconciles the cached list in place rather than
        # dropping it, so Recent stays available offline straight afterwards.
        cached = o._cached_list(page, 'recent:index')
        self.assertIsNotNone(cached)
        self.assertEqual(cached['value'][0]['id'], ids['work_b'])
        # ... and still only Recent.
        self.changed(page, before, {'recent'})

    def test_folder_move_stales_recently_added_alone(self):
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        before = self.generations(page)
        page.evaluate("async ([wid, fid]) => { await patchWorkFolder(wid, fid); }",
                      [ids['work_a'], ids['folder_child']])
        # Filing is durable now, so coherence follows the acknowledgement.
        self.acknowledged(page)
        # Only Recently added carries folder_id; Progress/Types never render it.
        self.changed(page, before, {'recently-added'})

    def test_display_changes_stale_all_three_projections(self):
        server, page, context, _c = self.start()
        ids = server.ids
        for hook, label in (
            ("prksMarkWorkTitleChanged(id)", 'metadata'),
            ("prksMarkWorkRoleChanged(id, 'Author')", 'author role'),
            ("prksMarkWorkRoleChanged(id, 'Editor')", 'editor role'),
        ):
            with self.subTest(hook=label):
                self.cache_all(page, ids)
                before = self.generations(page)
                page.evaluate("id => %s" % hook, ids['work_a'])
                self.changed(page, before, set(BROWSE_DOMAINS))

    def test_non_display_role_and_unrelated_mutations_keep_browse_caches(self):
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        before = self.generations(page)
        page.evaluate(
            """async ([wid, cid]) => {
                prksMarkWorkRoleChanged(wid, 'Reviewer');
                await updateConcept(cid, { description: 'Browse-irrelevant edit.' });
                await createPosition({ name: 'Browse-irrelevant position' });
            }""",
            [ids['work_a'], ids['concept_child']],
        )
        self.changed(page, before, set())
        for key in BROWSE_KEYS:
            self.assertIsNotNone(o._cached_list(page, key), key)

    # ---- cache safety -------------------------------------------------------

    def test_malformed_authoritative_payloads_never_poison_the_cache(self):
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        good = {k: o._cached_list(page, k) for k in BROWSE_KEYS}
        for key in BROWSE_KEYS:
            self.assertIsNotNone(good[key], key)

        # Each row is invalid for its own projection: no abstract_excerpt, no
        # last_opened_at, no folder_id respectively.
        cases = (
            ('**/api/works**', [{'id': 'W-1', 'title': 'x'}], 'works-browse:index', self.progress),
            ('**/api/recent', [{'id': 'W-1', 'title': 'x'}], 'recent:index', self.recent),
            ('**/api/recently-added', [{'id': 'W-1', 'title': 'x', 'created_at': '2026-01-01'}],
             'recently-added:index', self.recently_added),
        )
        for pattern, body, key, go in cases:
            with self.subTest(key=key):
                payload = json.dumps(body)

                # Playwright calls handlers as (route, request); binding the
                # body through a default arg would be clobbered by `request`.
                def bad(route, _request=None, _payload=payload):
                    route.fulfill(status=200, content_type='application/json', body=_payload)

                page.route(pattern, bad)
                try:
                    go(page)
                    page.wait_for_timeout(900)
                    self.assertEqual(o._cached_list(page, key), good[key], key)
                finally:
                    o._safe_unroute(page, pattern, bad)

    def test_corrupted_cached_snapshots_are_discarded_before_rendering(self):
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)
        page.evaluate(
            """() => {
                const store = window.createPrksOfflineStore();
                return Promise.all([
                    // no abstract_excerpt
                    store.putList('works-browse:index', [{ id: 'W-x', title: 'Bad' }]),
                    // last_opened_at missing
                    store.putList('recent:index', [{ id: 'W-x', title: 'Bad' }]),
                    // folder_id absent must not read as "unfiled"
                    store.putList('recently-added:index',
                        [{ id: 'W-x', title: 'Bad', created_at: '2026-01-01' }]),
                ]);
            }"""
        )
        page.wait_for_timeout(250)
        # Corrupting the store directly does not bump any coherence
        # generation, so the tab's in-memory Recently-added copy would still
        # (correctly) win. Drop it to model the real case: a fresh mount that
        # finds a corrupted snapshot.
        page.evaluate("() => { window.__prksFolderDashboardState = null; }")
        self.offline(page, context)

        self.progress(page)
        o._wait_offline_unavailable(page)
        o._wait_list_uncached(page, 'works-browse:index')
        self.recent(page)
        o._wait_offline_unavailable(page)
        o._wait_list_uncached(page, 'recent:index')
        self.recently_added(page)
        page.wait_for_function(
            """() => {
                const p = document.querySelector('#prks-folder-library-recently-added');
                return !!p && p.textContent.indexOf('not available offline') !== -1;
            }""",
            timeout=20000,
        )

    def test_reachable_server_errors_are_not_disguised_as_offline(self):
        server, page, context, _c = self.start()
        ids = server.ids
        self.cache_all(page, ids)

        def boom(route):
            route.fulfill(status=500, content_type='application/json',
                          body=json.dumps({'error': 'server exploded'}))

        page.route('**/api/works?projection=browse', boom)
        self.addCleanup(lambda: o._safe_unroute(page, '**/api/works?projection=browse', boom))
        self.progress(page)
        page.wait_for_timeout(800)
        self.assertNotIn('Offline · cached', o._content_text(page))
        self.assertIsNotNone(o._cached_list(page, 'works-browse:index'))

    def test_browse_index_does_not_prefetch_work_details(self):
        server, page, context, _c = self.start()
        seen = self.all_paths(page)
        self.progress(page)
        o._wait_list_cached(page, 'works-browse:index')
        self.types(page)
        # Thumbnails are an ordinary online render; what must not happen is
        # pulling each Work's DETAIL behind a catalog render.
        details = [p for p in seen
                   if p.startswith('/api/works/') and not p.endswith('/thumbnail')]
        self.assertFalse(details, details)


if __name__ == '__main__':
    unittest.main()
