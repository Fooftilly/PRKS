"""Concepts index keeps local search state across same-tab in-place refresh.

Uses the real workspace/TabContext coordinator path (prksRenderTabRoute), not
only the Vue session bridge.
"""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_graph_context_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class ConceptsRouteSurfaceTests(unittest.TestCase):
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

    def test_research_directory_shortcuts_on_a_phone(self):
        _server, page, _context = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        for kind, term in (("concept", "Culture"), ("position", "Unrelated"), ("argument", "Sourced")):
            route = f"#/{kind}s"
            page.evaluate("hash => prksNavigate(hash)", route)
            search = page.locator(f"#prks-{kind}-search")
            search.fill("no-such-record")
            search.press("Escape")
            self.assertEqual(search.input_value(), "")
            self.assertTrue(search.evaluate("input => input === document.activeElement"))
            self.assertTrue(search.evaluate("""input => {
                const root = input.closest('.prks-research-directory');
                return root.scrollWidth <= root.clientWidth;
            }"""))
            search.fill(term)
            link = page.locator(".prks-research-directory a.prks-research-row")
            link.wait_for()
            href = link.get_attribute("href")
            self.assertTrue(href and href.startswith(route + "/"))
            search.press("Enter")
            page.wait_for_function("hash => location.hash === hash", arg=href)

    def test_parents_and_the_definition_are_edited_from_the_page(self):
        _server, page, _context = self.start()
        ids = page.evaluate("""async () => {
            const id = async name => (await createConcept({name})).id;
            return {order: await id('Order'), emergence: await id('Emergence')};
        }""")
        page.evaluate("id => prksNavigate('#/concepts/' + id)", ids["order"])
        page.locator("#prks-concept-edit-aliases").click()
        page.locator(".prks-modal-prompt__input--multiline").fill("Taxis")
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(".research-entity__chips").get_by_text("Taxis").wait_for()
        page.evaluate("id => prksNavigate('#/concepts/' + id)", ids["emergence"])
        parents = page.locator("section[aria-labelledby=prks-concept-parents-h]")
        page.locator("#prks-concept-add-parent").click()
        search = page.locator(".prks-research-picker__q")
        search.fill("Emergence")
        page.locator(".prks-research-picker__list").get_by_text("No results").wait_for()
        search.fill("taxis")
        search.press("Enter")
        parents.get_by_role("link", name="Order").wait_for()
        parents.get_by_role("button", name="Remove Order from the parents").click()
        parents.get_by_text("Top-level concept").wait_for()

        page.locator("#prks-concept-edit-def").click()
        text = page.locator(".prks-modal-prompt__input--multiline")
        text.fill("Whole from parts")
        text.press("Escape")
        unsaved = page.locator("#prks-modal-unsaved-confirm")
        unsaved.get_by_role("button", name="Keep editing").click()
        self.assertEqual(text.input_value(), "Whole from parts")
        self.assertTrue(text.evaluate("el => el === document.activeElement"))
        text.press("Control+Enter")
        page.locator(".research-md").get_by_text("Whole from parts").wait_for()

    def test_index_search_survives_same_tab_concepts_refresh(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/concepts')")
        page.wait_for_selector("#prks-concept-search", timeout=15000)
        page.wait_for_selector("#prks-concept-rows .prks-research-row", timeout=15000)

        host_before = page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                if (host) host.setAttribute('data-prks-surface-marker', 'concepts-host');
                return {
                    marker: host ? host.getAttribute('data-prks-surface-marker') : '',
                    view: !!(tile && tile.querySelector('[data-prks-concepts-index-view]')),
                };
            }"""
        )
        self.assertTrue(host_before["view"])
        self.assertEqual(host_before["marker"], "concepts-host")

        search = page.locator("#prks-concept-search")
        search.fill("zzz-nonexistent-query")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 0"
        )
        self.assertEqual(search.input_value(), "zzz-nonexistent-query")

        page.evaluate(
            """() => {
                window.__pageEnters = 0;
                window.prksPlayPageEnterAnimation = () => { window.__pageEnters += 1; };
                const ctx = prksGetMainTabContext();
                return prksRenderTabRoute(ctx, '#/concepts', {
                    leaveApproved: true,
                    internalRefresh: true,
                });
            }"""
        )
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const host = tile && tile.querySelector('[data-prks-vue-route-host]');
                const search = document.querySelector('#prks-concept-search');
                return !!(
                    host &&
                    host.getAttribute('data-prks-surface-marker') === 'concepts-host' &&
                    search &&
                    search.value === 'zzz-nonexistent-query' &&
                    document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 0
                );
            }""",
            timeout=15000,
        )
        self.assertEqual(page.locator("#prks-concept-search").input_value(), "zzz-nonexistent-query")
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-concepts-index-view]").count(),
            1,
        )
        self.assertEqual(page.evaluate("window.__pageEnters"), 0, "a refresh in place is not a new page")

        page.evaluate("() => prksNavigate('#/progress?status=Not%20Started')")
        page.wait_for_function("() => location.hash.indexOf('#/progress') === 0")
        page.wait_for_function(
            """() => !document.querySelector('.prks-tile--main [data-prks-concepts-index-view]')""",
            timeout=15000,
        )
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-concepts-index-view]").count(),
            0,
        )
        page.wait_for_function("() => window.__pageEnters === 1")

    def test_index_search_is_kept_after_a_result_and_back(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/concepts')")
        rows = page.locator("#prks-concept-rows .prks-research-row")
        rows.first.wait_for()
        name = rows.first.locator(".prks-research-row__title").inner_text()
        page.locator("#prks-concept-search").fill(name)
        shown = rows.count()
        rows.first.click()
        page.wait_for_url("**/#/concepts/*")
        page.go_back()
        page.locator("#prks-concept-search").wait_for()
        self.assertEqual(page.locator("#prks-concept-search").input_value(), name)
        self.assertEqual(rows.count(), shown)

    def _seed_stale_provenance_banner(self, page):
        seeded = page.evaluate(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const root = tile && tile.querySelector('.prks-tab-root');
                const host = root && root.querySelector(':scope > [data-prks-vue-route-host]');
                if (!root || !host) return { ok: false };
                host.setAttribute('data-prks-surface-marker', 'concepts-host');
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
                    detail: !!(tile && tile.querySelector('[data-prks-concept-detail-view]')),
                    banners: root
                        ? root.querySelectorAll('[data-prks-role="offline-provenance-banner"]').length
                        : -1,
                    unavailable: !!(
                        tile && tile.querySelector('[data-prks-role="offline-unavailable"]')
                    ),
                };
            }"""
        )

    def test_retained_concepts_clear_stale_provenance_banner_on_not_found(self):
        """Retained contentDiv must not keep a prior route's offline provenance banner."""
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/concepts')")
        page.wait_for_selector("#prks-concept-search", timeout=15000)
        page.wait_for_selector("#prks-concept-rows .prks-research-row", timeout=15000)

        self._seed_stale_provenance_banner(page)

        page.evaluate("() => prksNavigate('#/concepts/no-such-concept-id-xyz')")
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const title = tile && tile.querySelector('[data-prks-page-state]');
                return !!(title && /Concept not found/i.test(title.textContent || ''));
            }""",
            timeout=15000,
        )
        state = self._retained_banner_state(page)
        self.assertEqual(state["marker"], "concepts-host")
        self.assertTrue(state["detail"])
        self.assertEqual(state["banners"], 0)

    def test_retained_concepts_clear_stale_provenance_banner_on_unavailable(self):
        """Same retained-host clear as not-found, for the offline unavailable outcome."""
        _server, page, context = self.start()
        page.evaluate("() => prksNavigate('#/concepts')")
        page.wait_for_selector("#prks-concept-search", timeout=15000)
        page.wait_for_selector("#prks-concept-rows .prks-research-row", timeout=15000)

        self._seed_stale_provenance_banner(page)

        # Go offline without reload so the Concepts Vue host is retained.
        context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function(
            "() => typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online'",
            timeout=20000,
        )

        page.evaluate("() => prksNavigate('#/concepts/no-such-concept-id-xyz')")
        page.wait_for_function(
            """() => {
                const tile = document.querySelector('.prks-tile--main');
                const title = tile && tile.querySelector('[data-prks-page-state]');
                return !!(title && /not available offline/i.test(title.textContent || ''));
            }""",
            timeout=20000,
        )
        state = self._retained_banner_state(page)
        self.assertEqual(state["marker"], "concepts-host")
        self.assertTrue(state["detail"])
        self.assertTrue(state["unavailable"])
        self.assertEqual(state["banners"], 0)

        # The index without a cached copy is unavailable too.
        self._seed_stale_provenance_banner(page)
        page.evaluate("async () => { await prksOfflineMarkConceptsChanged(); prksNavigate('#/concepts'); }")
        page.wait_for_selector(
            '.prks-tile--main [data-prks-concepts-index-view] [data-prks-role="offline-unavailable"]', timeout=20000)
        state = self._retained_banner_state(page)
        self.assertEqual((state["marker"], state["banners"]), ("concepts-host", 0))
