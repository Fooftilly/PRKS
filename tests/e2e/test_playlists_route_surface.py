"""Playlists index/detail keeps its Vue host across a same-tab refresh.

Uses the real workspace coordinator (prksRenderTabRoute), not only the session
bridge. Also checks the empty-index New Playlist control (#84).
"""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import (
    StorageConfig,
    seed_playlists_library,
)
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.fixtures import open_library
from tests.acting_context import current_context


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class PlaylistsRouteSurfaceTests(unittest.TestCase):
    def start(self, seed=seed_playlists_library):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page

    def test_index_host_survives_same_tab_refresh(self):
        _server, page = self.start()
        page.evaluate("() => prksNavigate('#/playlists')")
        page.wait_for_selector("#prks-playlists-header-new", timeout=15000)
        page.wait_for_selector(".playlists-page__list-item", timeout=15000)
        host_before = page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                if (host) host.setAttribute('data-prks-surface-marker', 'playlists-host');
                return {
                    marker: host ? host.getAttribute('data-prks-surface-marker') : '',
                    view: !!(tile && tile.querySelector('[data-prks-playlists-index-view]')),
                };
            }"""
        )
        self.assertTrue(host_before["view"])
        self.assertEqual(host_before["marker"], "playlists-host")
        before_generation = page.evaluate("() => prksGetMainTabContext().generation")
        page.evaluate(
            """() => {
                const ctx = prksGetMainTabContext();
                return prksRenderTabRoute(ctx, '#/playlists', {
                    leaveApproved: true,
                    internalRefresh: true,
                });
            }"""
        )
        page.wait_for_function(
            """(before) => {
                const ctx = prksGetMainTabContext();
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                return !!(
                    ctx && ctx.generation > before &&
                    host &&
                    host.getAttribute('data-prks-surface-marker') === 'playlists-host' &&
                    tile.querySelector('[data-prks-playlists-index-view]') &&
                    document.querySelector('#prks-playlists-header-new')
                );
            }""",
            arg=before_generation,
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-playlists-index-view]").count(),
            1,
        )

    def test_phone_search_edit_and_keep_draft_without_opening_details(self):
        server, page = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("() => prksNavigate('#/playlists')")
        search = page.locator("#prks-playlists-search")
        search.fill("missing")
        page.get_by_text("No playlists match your search.").wait_for()
        self.assertEqual(page.locator("#prks-playlists-empty-new").count(), 0)
        search.press("Escape")
        self.assertEqual(search.input_value(), "")
        self.assertEqual(page.locator(".playlists-page__list-item").count(), 2)
        search.fill("  CACHED  ")
        search.press("Enter")
        toggle = page.locator("#prks-playlist-toggle-edit")
        toggle.click()
        self.assertTrue(page.url.endswith("#/playlists/" + server.ids["playlist_a"]))
        self.assertTrue(page.locator(".prks-playlist-item__row").first.evaluate("""row => {
            const actions = ['up', 'down', 'rename', 'remove'];
            return row.scrollWidth <= row.clientWidth && actions.every(action => {
                const button = row.querySelector('[data-pl-' + action + ']');
                return button && button.offsetWidth >= 44 && button.offsetHeight >= 44;
            });
        }"""))
        page.locator("[data-pl-rename]").first.click()
        rename = page.locator(".prks-playlist-item__rename-input")
        rename.wait_for()
        self.assertTrue(rename.evaluate("""input => {
            const row = input.closest('.prks-playlist-item__row');
            const buttons = [...row.querySelectorAll('button')];
            return input.clientWidth > row.clientWidth * 0.8 &&
                row.scrollWidth <= row.clientWidth && buttons.length === 2 &&
                row.querySelector('[data-pl-rename-save]') && row.querySelector('[data-pl-rename-cancel]') &&
                buttons.every(b => b.offsetWidth >= 44 && b.offsetHeight >= 44);
        }"""))
        page.locator("[data-pl-rename-cancel]").click()
        title = page.locator("#prks-playlist-edit-title")
        title.fill("Draft title")
        page.evaluate("() => { prksNavigate('#/playlists'); }")
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(title.input_value(), "Draft title")
        toggle.click()
        title.wait_for(state="detached")
        page.locator(".prks-page-title", has_text="Draft title").wait_for()
        self.assertEqual(toggle.get_attribute("aria-expanded"), "false")

    def test_detail_host_survives_same_tab_refresh(self):
        server, page = self.start()
        playlist_id = server.ids["playlist_a"]
        page.evaluate(
            "id => prksNavigate('#/playlists/' + encodeURIComponent(id))",
            playlist_id,
        )
        page.wait_for_selector(".prks-playlist-detail", timeout=15000)
        page.wait_for_selector("#prks-playlist-delete-btn", timeout=15000)
        page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                if (host) host.setAttribute('data-prks-surface-marker', 'playlist-detail-host');
            }"""
        )
        before_generation = page.evaluate("() => prksGetMainTabContext().generation")
        page.evaluate(
            """id => {
                const ctx = prksGetMainTabContext();
                return prksRenderTabRoute(ctx, '#/playlists/' + encodeURIComponent(id), {
                    leaveApproved: true,
                    internalRefresh: true,
                });
            }""",
            playlist_id,
        )
        page.wait_for_function(
            """(before) => {
                const ctx = prksGetMainTabContext();
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                return !!(
                    ctx && ctx.generation > before &&
                    host &&
                    host.getAttribute('data-prks-surface-marker') === 'playlist-detail-host' &&
                    tile.querySelector('[data-prks-playlist-detail-view]') &&
                    document.querySelector('#prks-playlist-delete-btn')
                );
            }""",
            arg=before_generation,
            timeout=15000,
        )

    def test_playlists_need_no_details_panel(self):
        from playwright.sync_api import expect

        server, page = self.start()
        panel = page.locator("#right-panel")
        page.evaluate("() => { prksNavigate('#/playlists'); }")
        expect(page.locator("#prks-playlists-header-new")).to_be_visible()
        expect(panel).to_be_hidden()
        hint = page.locator(".playlists-page__hint")
        hint.focus()
        page.keyboard.press("Enter")
        expect(page.locator("#prks-hint-popover")).to_contain_text("A playlist keeps videos in order")
        page.keyboard.press("Escape")
        expect(page.locator("#prks-hint-popover")).to_be_hidden()
        # Closed again before the frame that places it.
        shown = page.evaluate(
            """async () => {
                document.querySelector('.playlists-page__hint').click();
                document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
                return !document.getElementById('prks-hint-popover').classList.contains('hidden');
            }"""
        )
        self.assertFalse(shown)

        page.evaluate("id => { prksNavigate('#/playlists/' + id); }", server.ids["playlist_a"])
        edit = page.locator("#prks-playlist-toggle-edit")
        edit.click()
        page.locator("#prks-playlist-edit-original-url").fill("https://example.test/course")
        expect(panel).to_be_hidden()
        page.locator("#prks-playlist-edit-save").click()
        address = page.locator('[data-prks-role="playlist-original-url"] a')
        expect(address).to_have_attribute("href", "https://example.test/course")
        expect(panel).to_be_hidden()
        page.reload()
        expect(address).to_be_visible()
        expect(panel).to_be_hidden()

    def test_done_saves_the_fields_of_a_playlist(self):
        from playwright.sync_api import expect

        server, page = self.start()
        page.evaluate("id => { prksNavigate('#/playlists/' + id); }", server.ids["playlist_a"])
        page.locator("#prks-playlist-toggle-edit").click()
        page.locator("#prks-playlist-edit-title").fill("Lectures in order")
        page.locator("#prks-playlist-toggle-edit").click()
        expect(page.locator(".prks-playlist-detail .prks-page-title")).to_have_text("Lectures in order")
        expect(page.locator("#prks-playlist-edit-title")).to_have_count(0)
        page.reload()
        expect(page.locator(".prks-playlist-detail .prks-page-title")).to_have_text("Lectures in order")

    def test_untrusted_tag_colors_render_without_injected_css(self):
        """Exercise the real classic renderers in Chromium, without source evaluation."""
        _server, page = self.start()
        observed = page.evaluate(
            """() => {
                const tag = { id: 'T1', name: 'Example', color: 'red;position:fixed;inset:0;z-index:9999' };
                // The accent is a class's rule (prksCssVarClass: no inline style
                // under the CSP), so it is read from the computed style.
                const renderAccent = (html) => {
                    const host = document.createElement('div');
                    host.innerHTML = html;
                    document.body.appendChild(host);
                    const chip = host.querySelector('.work-tag-chip');
                    const computed = getComputedStyle(chip);
                    const out = {
                        accent: computed.getPropertyValue('--tag-accent').trim(),
                        styleAttribute: chip.getAttribute('style'),
                        position: computed.position,
                    };
                    host.remove();
                    return out;
                };
                return {
                    folder: renderAccent(renderFolderTagsChipsHtml({ id: 'F1', tags: [tag] })),
                    work: renderAccent(renderWorkTagsChips({ id: 'W1', tags: [tag] })),
                    valid: renderAccent(renderWorkTagsChips({
                        id: 'W1', tags: [{ ...tag, color: '#123abc' }],
                    })),
                };
            }"""
        )
        for kind in ("folder", "work"):
            self.assertEqual(observed[kind]["accent"], "#6d6cf7")
            self.assertIsNone(observed[kind]["styleAttribute"])
            self.assertNotEqual(observed[kind]["position"], "fixed")
        self.assertEqual(observed["valid"]["accent"], "#123abc")

    def test_empty_index_offers_new_playlist_in_the_page(self):
        from backend.domain.organization import playlist_commands
        def empty(root):
            ids = seed_playlists_library(root)
            db = open_library(StorageConfig.for_testing(root))
            playlist_commands.delete(db.database, current_context(), ids["playlist_a"])
            playlist_commands.delete(db.database, current_context(), ids["playlist_b"])
            return ids

        _server, page = self.start(empty)
        page.evaluate("() => prksNavigate('#/playlists')")
        page.wait_for_selector("#prks-playlists-header-new", timeout=15000)
        page.wait_for_selector("#prks-playlists-empty-new", timeout=15000)
        body = page.locator(".prks-tile--main").inner_text()
        self.assertIn("No playlists yet.", body)
        self.assertIn("New Playlist", page.locator("#prks-playlists-header-new").inner_text())
        self.assertIn("New Playlist", page.locator("#prks-playlists-empty-new").inner_text())
        self.assertEqual(page.locator("#prks-playlists-empty-new").count(), 1)

    def test_secondary_new_playlist_navigates_only_that_owner(self):
        server, page = self.start()
        person = server.ids["person"]
        playlist_id = server.ids["playlist_a"]
        page.evaluate("(id) => prksNavigate('#/people/' + id)", person)
        page.wait_for_selector(".prks-tile--main .person-profile", timeout=15000)
        main_hash = page.evaluate("() => location.hash")
        page.evaluate(
            "(id) => prksNavigate('#/playlists/' + encodeURIComponent(id), { target: 'tile' })",
            playlist_id,
        )
        page.wait_for_selector(".prks-tile--secondary .prks-playlist-detail", timeout=15000)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(
                    snap && snap.mode === 'tiled' &&
                    snap.secondaryTree && snap.secondaryTree.tabId
                );
            }"""
        )
        secondary_id = page.evaluate(
            "() => window.prksWorkspaceSnapshot().secondaryTree.tabId"
        )
        page.evaluate(
            """(tabId) => {
                const ctx = prksGetTabContext(tabId);
                return prksRenderTabRoute(ctx, '#/playlists', { leaveApproved: true });
            }""",
            secondary_id,
        )
        page.wait_for_function(
            """(tabId) => {
                const ctx = prksGetTabContext(tabId);
                const route = ctx && ctx.lastResolvedRoute;
                const tile = document.querySelector('.prks-tile--secondary');
                return !!(
                    route && route.name === 'playlists' &&
                    tile && tile.querySelector('#prks-playlists-header-new')
                );
            }""",
            arg=secondary_id,
            timeout=15000,
        )
        main_name = page.evaluate(
            """() => {
                const main = prksGetMainTabContext();
                const route = main && (main.lastResolvedRoute || main.route);
                return route ? route.name : '';
            }"""
        )
        self.assertEqual(main_name, "person")
        page.locator(".prks-tile--secondary #prks-playlists-header-new").click()
        page.wait_for_selector("#playlist-modal:not(.hidden)", timeout=10000)
        page.fill("#playlist-title", "Secondary created playlist")
        page.click("#save-playlist-btn")
        page.wait_for_function(
            """(tabId) => {
                const ctx = prksGetTabContext(tabId);
                const route = ctx && ctx.lastResolvedRoute;
                return !!(
                    route &&
                    route.name === 'playlist-detail' &&
                    String(route.canonicalHash || '').indexOf('#/playlists/') === 0
                );
            }""",
            arg=secondary_id,
            timeout=15000,
        )
        page.wait_for_selector(".prks-tile--secondary .prks-playlist-detail", timeout=15000)
        self.assertEqual(page.evaluate("() => location.hash"), main_hash)
        main_after = page.evaluate(
            """() => {
                const main = prksGetMainTabContext();
                const route = main && (main.lastResolvedRoute || main.route);
                return route ? route.name : '';
            }"""
        )
        self.assertNotEqual(main_after, "playlist-detail")
        self.assertEqual(page.locator(".prks-tile--main .prks-playlist-detail").count(), 0)
        self.assertEqual(page.locator(".prks-tile--secondary .prks-playlist-detail").count(), 1)
        self.assertGreater(page.locator(".prks-tile--main .person-profile").count(), 0)
