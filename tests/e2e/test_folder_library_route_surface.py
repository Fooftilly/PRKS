"""Folder Library Vue surface: retain refresh + #170 preview teardown.

Uses the real workspace/TabContext coordinator path (prksRenderTabRoute).
"""
from __future__ import annotations

import os
import unittest

from backend.storage.config import StorageConfig
from tests.acting_context import current_context
from tests.e2e.fixtures import open_library, seed_folders_library, seed_graph_context_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


def seed_accented_names(storage_root: str) -> dict:
    from backend.domain.organization import folder_commands
    from tests import works_fixtures

    ids = seed_folders_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))
    ids["accented"] = works_fixtures.add_work(
        db.database, current_context(), db.storage,
        "Šta je svest? Čulno iskustvo i žiža pažnje", status="Not Started", doc_type="book")
    for title in ("Škola", "Skolastika", "Skola"):
        ids[title] = folder_commands.create(db.database, current_context(), title, "", None)
    return ids


class FolderLibraryRouteSurfaceTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_graph_context_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page, context

    def test_folder_filter_survives_same_tab_library_refresh(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/folders')")
        page.wait_for_selector("[data-prks-folder-library-view]", timeout=15000)
        page.wait_for_selector("#prks-folder-library-search", timeout=15000)

        host_before = page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                if (host) host.setAttribute('data-prks-surface-marker', 'folder-library-host');
                return {
                    marker: host ? host.getAttribute('data-prks-surface-marker') : '',
                    view: !!(tile && tile.querySelector('[data-prks-folder-library-view]')),
                };
            }"""
        )
        self.assertTrue(host_before["view"])
        self.assertEqual(host_before["marker"], "folder-library-host")

        search = page.locator("#prks-folder-library-search")
        search.fill("zzz-nonexistent-folder-query")
        page.wait_for_function(
            """() => {
                const input = document.querySelector('#prks-folder-library-search');
                return !!(input && input.value === 'zzz-nonexistent-folder-query');
            }"""
        )

        refresh = """() => {
            const ctx = prksGetMainTabContext();
            return prksRenderTabRoute(ctx, '#/folders', {
                leaveApproved: true,
                internalRefresh: true,
            });
        }"""
        page.evaluate(
            """() => {
                const play = window.prksPlayPageEnterAnimation;
                window.__pageEnters = 0;
                window.prksPlayPageEnterAnimation = (root) => { window.__pageEnters += 1; play(root); };
            }"""
        )
        page.evaluate(refresh)
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                const search = document.querySelector('#prks-folder-library-search');
                return !!(
                    host &&
                    host.getAttribute('data-prks-surface-marker') === 'folder-library-host' &&
                    search &&
                    search.value === 'zzz-nonexistent-folder-query' &&
                    tile.querySelector('[data-prks-folder-library-view]')
                );
            }""",
            timeout=15000,
        )
        self.assertEqual(
            page.locator("#prks-folder-library-search").input_value(),
            "zzz-nonexistent-folder-query",
        )
        self.assertEqual(page.evaluate("() => window.__pageEnters"), 0, "a refresh in place does not animate")

        self.assertTrue(page.evaluate("() => !!window.__prksFolderDashboardState"))
        page.evaluate("() => { window.prksEffectiveFolderRows = () => Promise.reject(new Error('read failed')); }")
        page.evaluate(refresh)
        page.locator(".prks-tile--main [data-prks-folder-library-view]").wait_for(state="detached")
        self.assertFalse(
            page.evaluate("() => !!window.__prksFolderDashboardState"),
            "the error page that replaces the library also unmounts it",
        )

    def test_recently_added_preview_released_when_switching_to_folders_tab(self):
        """#170: Folders ↔ Recently Added must dismiss body-mounted quick preview."""
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/folders')")
        page.wait_for_selector("[data-prks-folder-library-view]", timeout=15000)

        page.locator('.prks-folder-library__tab-btn[data-tab="recently-added"]').click()
        page.wait_for_selector("#prks-folder-library-recently-added", timeout=15000)

        # Seed a visible body-mounted preview owned by a card inside Recently
        # Added so scoped release (root.contains(source)) models the real path.
        seeded = page.evaluate(
            """() => {
                const pane = document.querySelector('#prks-folder-library-recently-added');
                if (!pane) return { visible: false, owned: false };
                let el = document.getElementById('prks-work-thumb-preview');
                if (!el) {
                    el = document.createElement('div');
                    el.id = 'prks-work-thumb-preview';
                    document.body.appendChild(el);
                }
                el.hidden = false;
                el.style.display = 'block';
                el.textContent = 'stale-preview';
                const source = document.createElement('img');
                source.setAttribute('data-prks-e2e-preview-source', '1');
                pane.appendChild(source);
                window.__prksWorkThumbPreviewSource = source;
                return {
                    visible: !el.hidden && el.style.display !== 'none',
                    owned: !!(pane.contains(source)),
                };
            }"""
        )
        self.assertTrue(seeded["visible"])
        self.assertTrue(seeded["owned"])

        page.locator('.prks-folder-library__tab-btn[data-tab="folders"]').click()
        page.wait_for_function(
            """() => {
                const foldersPane = document.querySelector('[data-pane="folders"]');
                const preview = document.getElementById('prks-work-thumb-preview');
                const foldersVisible = foldersPane && !foldersPane.classList.contains('is-hidden');
                const previewGone = !preview || preview.hidden || preview.style.display === 'none';
                return !!(foldersVisible && previewGone);
            }""",
            timeout=15000,
        )

    def test_leaving_folder_library_dismisses_vue_surface(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/folders')")
        page.wait_for_selector("[data-prks-folder-library-view]", timeout=15000)

        page.evaluate("() => prksNavigate('#/concepts')")
        page.wait_for_function(
            """() => !document.querySelector('.prks-tile--main [data-prks-folder-library-view]')""",
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-folder-library-view]").count(),
            0,
        )

    def test_restored_filter_survives_folder_round_trip(self):
        """#1034: a claimed session filter stays on the pane after leave/return, and tree icons hydrate."""
        server = AppServer(seed_fn=seed_folders_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        page.evaluate(
            "() => sessionStorage.setItem('prks-folder-library-filter', 'E2E Parent')"
        )
        page.reload()
        page.wait_for_function(
            """() => {
                const input = document.querySelector('#prks-folder-library-search');
                const host = document.querySelector('.prks-tile--main [data-prks-folder-tree-host]');
                return !!(
                    input && input.value === 'E2E Parent' &&
                    host && host.querySelector('.prks-folder-tree__icon svg, .prks-folder-tree__toggle svg')
                );
            }""",
            timeout=15000,
        )
        parent_id = server.ids["folder_parent"]
        href = page.evaluate(
            "id => '#/folders/' + encodeURIComponent(id)",
            parent_id,
        )
        page.locator(
            f'.prks-tile--main [data-prks-folder-tree-host] a[href="{href}"]'
        ).click()
        page.wait_for_function(
            """() => {
                const host = document.querySelector(
                    '.prks-tile--main [data-prks-folder-detail-tree-host]'
                );
                return !!(
                    host &&
                    host.querySelector('.prks-folder-tree__row') &&
                    host.querySelector('.prks-folder-tree__icon svg, .prks-folder-tree__toggle svg')
                );
            }""",
            timeout=15000,
        )
        page.locator(".prks-tile--main .prks-folder-detail__tree-all").click()
        page.wait_for_function(
            """() => {
                const input = document.querySelector('#prks-folder-library-search');
                const host = document.querySelector('.prks-tile--main [data-prks-folder-tree-host]');
                return !!(
                    input && input.value === 'E2E Parent' &&
                    host && host.querySelector('.prks-folder-tree__icon svg, .prks-folder-tree__toggle svg')
                );
            }""",
            timeout=15000,
        )

    def test_filters_find_accented_names_typed_without_accents(self):
        """The page filters fold names as Search does, and offer the spelling typed first."""
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_accented_names)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        page.evaluate("() => prksNavigate('#/folders')")
        main = page.locator(".prks-tile--main")
        main.locator("#prks-folder-library-search").fill("skola")
        expect(main.locator("[data-prks-folder-tree-host] .prks-folder-tree__row")).to_have_count(3)

        main.locator('.prks-folder-library__tab-btn[data-tab="recently-added"]').click()
        cards = main.locator("#prks-folder-library-recently-added .project-card--work-card")
        for query in ("culno", "Čulno", "sta je svest"):
            main.locator("#prks-folder-library-files-search").fill(query)
            expect(cards).to_have_count(1)
            expect(cards).to_have_attribute("data-work-id", server.ids["accented"])

        page.evaluate("id => prksNavigate('#/folders/' + id)", server.ids["folder_parent"])
        page.set_viewport_size({"width": 390, "height": 844})
        main.locator(".prks-folder-nav__trigger").click()
        page.locator(".prks-folder-nav__filter-input").fill("skola")
        expect(page.locator(".prks-folder-nav__option-title")).to_have_text(["Skola", "Škola", "Skolastika"])
