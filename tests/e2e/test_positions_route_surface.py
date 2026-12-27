"""Positions index keeps local search state across same-tab in-place refresh.

Uses the real workspace/TabContext coordinator path (prksRenderTabRoute), not
only the Vue session bridge.
"""
from __future__ import annotations

import os
import unittest
from urllib.parse import urlparse

from tests.e2e.fixtures import seed_positions_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class PositionsRouteSurfaceTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_positions_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page, context

    def test_index_search_survives_same_tab_positions_refresh(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/positions')")
        page.wait_for_selector("#prks-position-search", timeout=15000)
        page.wait_for_selector("#prks-position-rows .prks-research-row", timeout=15000)

        host_before = page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                if (host) host.setAttribute('data-prks-surface-marker', 'positions-host');
                return {
                    marker: host ? host.getAttribute('data-prks-surface-marker') : '',
                    view: !!(tile && tile.querySelector('[data-prks-positions-index-view]')),
                };
            }"""
        )
        self.assertTrue(host_before["view"])
        self.assertEqual(host_before["marker"], "positions-host")

        search = page.locator("#prks-position-search")
        search.fill("zzz-nonexistent-query")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-position-rows .prks-research-row').length === 0"
        )
        self.assertIn("No Positions match", page.locator("#prks-position-rows").inner_text())
        self.assertEqual(search.input_value(), "zzz-nonexistent-query")

        page.evaluate(
            """() => {
                const ctx = prksGetMainTabContext();
                return prksRenderTabRoute(ctx, '#/positions', {
                    leaveApproved: true,
                    internalRefresh: true,
                });
            }"""
        )
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                const search = document.querySelector('#prks-position-search');
                return !!(
                    host &&
                    host.getAttribute('data-prks-surface-marker') === 'positions-host' &&
                    search &&
                    search.value === 'zzz-nonexistent-query' &&
                    document.querySelectorAll('#prks-position-rows .prks-research-row').length === 0
                );
            }""",
            timeout=15000,
        )
        self.assertEqual(page.locator("#prks-position-search").input_value(), "zzz-nonexistent-query")
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-positions-index-view]").count(),
            1,
        )

        page.evaluate("() => prksNavigate('#/progress?status=Not%20Started')")
        page.wait_for_function("() => location.hash.indexOf('#/progress') === 0")
        page.wait_for_function(
            """() => !document.querySelector('.prks-tile--main [data-prks-positions-index-view]')""",
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-positions-index-view]").count(),
            0,
        )

    def _seed_stale_provenance_banner(self, page):
        seeded = page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const root = tile && tile.querySelector('.prks-tab-root');
                const host = root && root.querySelector(':scope > [data-prks-vue-route-host]');
                if (!root || !host) return { ok: false };
                host.setAttribute('data-prks-surface-marker', 'positions-host');
                const banner = document.createElement('div');
                banner.setAttribute('data-prks-role', 'offline-provenance-banner');
                banner.className = 'prks-offline-banner';
                banner.textContent = 'Offline · cached index (stale test banner)';
                root.insertBefore(banner, root.firstChild);
                return {
                    ok: true,
                    banners: root.querySelectorAll('[data-prks-role="offline-provenance-banner"]').length,
                };
            }"""
        )
        self.assertTrue(seeded["ok"])
        self.assertEqual(seeded["banners"], 1)

    def _retained_banner_state(self, page):
        return page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const root = tile && tile.querySelector('.prks-tab-root');
                const host = root && root.querySelector(':scope > [data-prks-vue-route-host]');
                return {
                    marker: host ? host.getAttribute('data-prks-surface-marker') : '',
                    detail: !!(tile && tile.querySelector('[data-prks-position-detail-view]')),
                    banners: root
                        ? root.querySelectorAll('[data-prks-role="offline-provenance-banner"]').length
                        : -1,
                    unavailable: !!(
                        tile && tile.querySelector('[data-prks-role="offline-unavailable"]')
                    ),
                };
            }"""
        )

    def test_retained_positions_clear_stale_provenance_banner_on_not_found(self):
        """Retained contentDiv must not keep a prior route's offline provenance banner."""
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/positions')")
        page.wait_for_selector("#prks-position-search", timeout=15000)
        page.wait_for_selector("#prks-position-rows .prks-research-row", timeout=15000)

        self._seed_stale_provenance_banner(page)

        page.evaluate("() => prksNavigate('#/positions/no-such-position-id-xyz')")
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const title = tile && tile.querySelector('.prks-page-title');
                return !!(title && /Position not found/i.test(title.textContent || ''));
            }""",
            timeout=15000,
        )
        state = self._retained_banner_state(page)
        self.assertEqual(state["marker"], "positions-host")
        self.assertTrue(state["detail"])
        self.assertEqual(state["banners"], 0)

    def test_retained_positions_clear_stale_provenance_banner_on_unavailable(self):
        """Same retained-host clear as not-found, for the offline unavailable outcome."""
        _server, page, context = self.start()
        page.evaluate("() => prksNavigate('#/positions')")
        page.wait_for_selector("#prks-position-search", timeout=15000)
        page.wait_for_selector("#prks-position-rows .prks-research-row", timeout=15000)

        self._seed_stale_provenance_banner(page)

        context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function(
            "() => typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online'",
            timeout=20000,
        )

        page.evaluate("() => prksNavigate('#/positions/no-such-position-id-xyz')")
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const title = tile && tile.querySelector('.prks-page-title');
                return !!(title && /not available offline/i.test(title.textContent || ''));
            }""",
            timeout=20000,
        )
        state = self._retained_banner_state(page)
        self.assertEqual(state["marker"], "positions-host")
        self.assertTrue(state["detail"])
        self.assertTrue(state["unavailable"])
        self.assertEqual(state["banners"], 0)

    def test_retained_refresh_error_unmounts_positions_before_retry(self):
        """A same-route Positions refresh that receives a non-404 response must
        unmount the Vue tree before the retry view replaces the host. Later
        leave/destroy must dismiss that surface rather than keep it."""
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/positions')")
        page.wait_for_selector("[data-prks-positions-index-view]", timeout=15000)
        page.wait_for_selector("#prks-position-rows .prks-research-row", timeout=15000)

        def non_404(route):
            path = urlparse(route.request.url).path
            if route.request.method == "GET" and path == "/api/positions":
                route.fulfill(
                    status=500,
                    content_type="application/json",
                    body='{"error":"positions unavailable"}',
                )
                return
            route.fallback()

        page.route("**/api/positions", non_404)
        try:
            page.evaluate(
                """() => {
                    const tile = document.querySelector('.prks-tile--main');
                    const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                    window.__prksPositionsErrorProbe = { host: host, dismisses: 0, steps: [] };
                    const dismiss = window.prksVueDismissRoute;
                    window.prksVueDismissRoute = function (ctx) {
                        const probe = window.__prksPositionsErrorProbe;
                        const saved = probe.host;
                        probe.dismisses += 1;
                        probe.steps.push({
                            step: 'dismiss',
                            view: !!(saved && saved.querySelector('[data-prks-positions-index-view]')),
                            retry: !!document.querySelector('#prks-route-retry'),
                        });
                        const result = dismiss(ctx);
                        probe.steps.push({
                            step: 'dismissed',
                            view: !!(saved && saved.querySelector('[data-prks-positions-index-view]')),
                            retry: !!document.querySelector('#prks-route-retry'),
                        });
                        return result;
                    };
                    const renderError = window.prksRenderRouteError;
                    window.prksRenderRouteError = function () {
                        const probe = window.__prksPositionsErrorProbe;
                        const saved = probe.host;
                        probe.steps.push({
                            step: 'retry',
                            view: !!(saved && saved.querySelector('[data-prks-positions-index-view]')),
                            retry: !!document.querySelector('#prks-route-retry'),
                        });
                        return renderError.apply(this, arguments);
                    };
                }"""
            )
            page.evaluate(
                """() => {
                    const ctx = prksGetMainTabContext();
                    return prksRenderTabRoute(ctx, '#/positions', {
                        leaveApproved: true,
                        internalRefresh: true,
                    });
                }"""
            )
            page.wait_for_selector("#prks-route-retry", timeout=15000)
            report = page.evaluate(
                """() => {
                    const probe = window.__prksPositionsErrorProbe;
                    const ctx = prksGetMainTabContext();
                    const session = ctx && ctx.__prksRouteSurface;
                    return {
                        steps: probe.steps,
                        dismisses: probe.dismisses,
                        cleanupCount: ctx.debugSnapshot().cleanupCount,
                        cleanupArmed: !!ctx.__prksPositionsCleanupArmed,
                        mountedHost: !!(session && session.mountedHost),
                        retry: !!document.querySelector('#prks-route-retry'),
                        viewInDocument: !!document.querySelector('[data-prks-positions-index-view]'),
                        viewOnSavedHost: !!(
                            probe.host && probe.host.querySelector('[data-prks-positions-index-view]')
                        ),
                    };
                }"""
            )
            self.assertGreaterEqual(report["dismisses"], 1)
            self.assertEqual(report["steps"][0]["step"], "dismiss")
            self.assertTrue(report["steps"][0]["view"])
            self.assertFalse(report["steps"][0]["retry"])
            dismissed = next(step for step in report["steps"] if step["step"] == "dismissed")
            retry = next(step for step in report["steps"] if step["step"] == "retry")
            self.assertLess(
                report["steps"].index(dismissed),
                report["steps"].index(retry),
            )
            self.assertFalse(dismissed["view"])
            self.assertFalse(dismissed["retry"])
            self.assertFalse(retry["view"])
            self.assertFalse(retry["retry"])
            self.assertTrue(report["retry"])
            self.assertFalse(report["viewInDocument"])
            self.assertFalse(report["viewOnSavedHost"])
            self.assertFalse(report["mountedHost"])
            self.assertGreater(report["cleanupCount"], 0)
            self.assertTrue(report["cleanupArmed"])

            left = page.evaluate(
                """() => {
                    const probe = window.__prksPositionsErrorProbe;
                    const ctx = prksGetMainTabContext();
                    ctx.destroy();
                    const session = ctx.__prksRouteSurface;
                    return {
                        cleanupArmed: !!ctx.__prksPositionsCleanupArmed,
                        mountedHost: !!(session && session.mountedHost),
                        viewOnSavedHost: !!(
                            probe.host && probe.host.querySelector('[data-prks-positions-index-view]')
                        ),
                        viewInDocument: !!document.querySelector('[data-prks-positions-index-view]'),
                    };
                }"""
            )
            self.assertFalse(left["cleanupArmed"])
            self.assertFalse(left["mountedHost"])
            self.assertFalse(left["viewOnSavedHost"])
            self.assertFalse(left["viewInDocument"])
        finally:
            page.unroute("**/api/positions", non_404)

    def _name(self, page, text, button="#prks-modal-confirm-ok"):
        page.locator(".prks-modal-prompt__input").fill(text)
        page.locator(button).click()

    def test_a_position_is_named_described_answered_and_deleted_from_its_page(self):
        from playwright.sync_api import expect

        server, page, _context = self.start()
        targeted = server.ids["position_a"]
        page.evaluate("() => prksNavigate('#/positions')")

        # A name that differs only in case offers the Position that has it.
        page.locator("#prks-position-new").click()
        self._name(page, server.ids["position_a_name"].upper())
        expect(page.locator("#prks-modal-confirm-title")).to_have_text("This name is already used")
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_url(f"**#/positions/{targeted}")
        page.locator("#prks-position-delete").click()
        expect(page.locator("#prks-modal-confirm-desc")).to_contain_text("still targets this Position")
        page.locator("#prks-modal-confirm-ok").click()

        page.evaluate("() => prksNavigate('#/positions')")
        page.locator("#prks-position-new").click()
        self._name(page, server.ids["position_a_name"])
        page.locator("#prks-modal-confirm-alternative").click()
        title = page.locator(".prks-tile--main [data-prks-position-detail-view] .prks-page-title")
        expect(title).to_have_text(server.ids["position_a_name"])
        own_hash = page.evaluate("() => location.hash")
        self.assertNotIn(targeted, own_hash)

        page.locator("#prks-position-rename").click()
        self._name(page, "Synthetic testimony is reliable")
        expect(title).to_have_text("Synthetic testimony is reliable")
        page.locator("#prks-position-edit-desc").click()
        self._name(page, "A *synthetic* description")
        expect(page.locator("[data-prks-position-detail-view] .research-md em")).to_have_text("synthetic")

        # The new Stance names its target and direction before any reload.
        page.locator("#prks-position-new-stance").click()
        self._name(page, "It holds")
        expect(page.locator("#prks-arg-text")).to_be_focused()
        page.locator("#prks-arg-cancel").click()
        target = page.locator("[data-prks-argument-detail-view] section[aria-labelledby='prks-arg-targets-h'] .prks-research-row")
        expect(target).to_contain_text("Synthetic testimony is reliable")
        expect(target).to_contain_text("Holds")
        page.locator("#prks-arg-response").click()
        self._name(page, "It does not")
        expect(page.locator("#prks-arg-name")).to_have_value("It does not")
        page.locator("#prks-arg-cancel").click()
        expect(target).to_contain_text("It holds")
        expect(target).to_contain_text("Opposes")
        self.assertNotIn("A-", target.inner_text())

        page.evaluate("(hash) => prksNavigate(hash)", own_hash)
        row = page.locator('[data-prks-role="position-argument-link"]')
        expect(row).to_contain_text("It holds")
        page.locator("#prks-position-delete").click()
        expect(page.locator("#prks-modal-confirm-title")).to_have_text("Cannot delete Position")
        page.locator("#prks-modal-confirm-ok").click()

        page.evaluate("(hash) => prksNavigate(hash)", f"#/positions/{server.ids['position_b']}")
        expect(title).to_have_text(server.ids["position_b_name"])
        page.locator("#prks-position-delete").click()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_url("**#/positions")
        expect(page.locator("#prks-position-rows")).not_to_contain_text(server.ids["position_b_name"])
        wait_for_async(
            page, "async (id) => (await fetch('/api/positions/' + id)).status === 404", arg=server.ids["position_b"]
        )
