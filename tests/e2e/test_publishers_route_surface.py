"""Publishers route surface opens #/publishers in the main pane.

Busy labels, refresh failures, and stale owners stay in the Publishers Vitest
files. This module proves the page mounts from the route and that its typed
client and query cache round-trip real writes through the server.
"""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class PublishersRouteSurfaceTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        self.work_id = server.ids["work_a"]
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return page

    def test_publishers_page_mounts_from_the_route(self):
        page = self.start()
        page.evaluate("() => prksNavigate('#/publishers')")
        page.wait_for_selector(
            ".prks-tile--main [data-prks-publishers-page]",
            timeout=15000,
        )
        title = page.locator(".prks-tile--main .prks-page-title").inner_text()
        self.assertEqual(title, "Publishers")
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-publishers-page]").count(),
            1,
        )

    def test_create_alias_and_delete_round_trip_through_the_server(self):
        page = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("() => prksNavigate('#/publishers')")
        main = ".prks-tile--main [data-prks-publishers-page]"
        page.wait_for_selector(f"{main} #publishers-page-cloud", timeout=15000)
        page.click(f"{main} #publishers-page-new")
        page.fill(f"{main} #publishers-page-new-name", "E2E Round Trip Press")
        page.click(f"{main} #publishers-page-add-btn")
        row = page.locator(f"{main} .publishers-page__list-item", has_text="E2E Round Trip Press")
        row.wait_for(timeout=15000)
        self.assertEqual(page.input_value(f"{main} #publishers-page-new-name"), "")

        row.locator(".publishers-page__alias-btn").click()
        page.fill(f"{main} #publishers-page-alias-input", "E2E RTP")
        page.click(f"{main} #publishers-page-alias-add-btn")
        page.wait_for_selector(f'{main} [data-publisher-alias-remove="E2E RTP"]', timeout=15000)
        self.assertEqual(row.locator(".publishers-page__list-stats").inner_text(), "0 files · 1 alias")

        page.fill(f"{main} #publishers-page-name-input", "E2E Renamed Press")
        page.click(f"{main} #publishers-page-rename-btn")
        row = page.locator(f"{main} .publishers-page__list-item", has_text="E2E Renamed Press")
        row.wait_for(timeout=15000)
        self.assertEqual(row.locator(".publishers-page__list-stats").inner_text(), "0 files · 1 alias")

        # Force the alias list to overflow at the taller keyboard height.
        for n in range(8):
            alias = f"Press imprint {n}"
            page.fill(f"{main} #publishers-page-alias-input", alias)
            page.click(f"{main} #publishers-page-alias-add-btn")
            page.wait_for_selector(f'{main} [data-publisher-alias-remove="{alias}"]', timeout=15000)

        # A software keyboard may shrink and pan only the visual viewport.
        # The layout remains 320 x 720, so 100dvh alone cannot pass this check.
        editor = page.locator(f"{main} #publishers-page-alias-modal")
        editor.locator("#publishers-page-alias-input").focus()
        self.assertTrue(editor.evaluate("""dialog => {
            const viewport = window.visualViewport
            try {
                Object.defineProperty(viewport, 'height', {value: 420, configurable: true})
                viewport.dispatchEvent(new Event('resize'))
                Object.defineProperty(viewport, 'offsetTop', {value: 52, configurable: true})
                viewport.dispatchEvent(new Event('scroll'))
                const last = [...dialog.querySelectorAll('[data-publisher-alias-remove]')].at(-1)
                last.scrollIntoView({block: 'nearest', behavior: 'instant'})
                const records = dialog.querySelector('.tags-page-alias-records')
                if (records.scrollHeight <= records.clientHeight || records.scrollTop <= 0) return false
                const controls = [last, dialog.querySelector('#publishers-page-alias-add-btn')]
                const visible = el => {
                    const rect = el.getBoundingClientRect()
                    return rect.top >= 52 && rect.bottom <= 472
                }
                const field = dialog.querySelector('#publishers-page-alias-input')
                if (!visible(dialog) || !visible(field) || !controls.every(visible) ||
                    parseFloat(getComputedStyle(field).fontSize) < 16) return false

                // With only 240px left the records and input share one scrollport.
                Object.defineProperty(viewport, 'height', {value: 240, configurable: true})
                viewport.dispatchEvent(new Event('resize'))
                const body = dialog.querySelector('.modal-body')
                last.scrollIntoView({block: 'nearest', behavior: 'instant'})
                const bottom = last.getBoundingClientRect().bottom
                return records.scrollHeight <= records.clientHeight && body.scrollTop > 0 &&
                    bottom <= 292 && last.getBoundingClientRect().top >= 52
            } finally {
                delete viewport.height
                delete viewport.offsetTop
                viewport.dispatchEvent(new Event('resize'))
            }
        }"""))

        # At high browser zoom, each action must fit inside the scrollport
        # and stay clear of the ribbon, fixed dialog header and bottom nav.
        page.set_viewport_size({"width": 320, "height": 256})
        self.assertGreaterEqual(editor.locator(".modal-body").evaluate("body => body.clientHeight"), 88)
        for selector in (
            "#publishers-page-alias-input",
            "#publishers-page-alias-add-btn",
            '[data-publisher-alias-remove="E2E RTP"]',
            "#publishers-page-delete-btn",
            "#publishers-page-alias-modal-close",
        ):
            self.assertTrue(editor.locator(selector).evaluate("""control => {
                control.scrollIntoView({block: 'center', behavior: 'instant'})
                const rect = control.getBoundingClientRect()
                const x = rect.left + rect.width / 2
                return [rect.top + 1, rect.bottom - 1].every(y =>
                    control.contains(document.elementFromPoint(x, y)))
            }"""), selector)

        # Close stays available while the body scrolls.
        page.set_viewport_size({"width": 320, "height": 480})
        page.click(f"{main} #publishers-page-alias-modal-close", timeout=5000)
        page.set_viewport_size({"width": 320, "height": 720})
        page.fill(f"{main} #publishers-page-filter", "e2e rtp")
        self.assertIn("E2E RTP", row.locator(".publishers-page__match").inner_text())
        self.assertTrue(row.evaluate("""row => {
            const edit = row.querySelector('.publishers-page__alias-btn').getBoundingClientRect()
            const main = row.querySelector('.publishers-page__list-main').getBoundingClientRect()
            return main.right <= edit.left && edit.width >= 44 && edit.height >= 44
                && row.scrollWidth <= row.clientWidth
        }"""))
        row.locator(".publishers-page__alias-btn").click()
        page.click(f"{main} #publishers-page-delete-btn")
        page.click("#prks-modal-confirm-ok")
        row.wait_for(state="detached", timeout=15000)
        self.assertEqual(page.locator(f"{main} #publishers-page-alias-modal").count(), 0)
        listed = page.evaluate(
            "async () => (await (await fetch('/api/publishers?used=1')).json()).map((p) => p.name)"
        )
        self.assertNotIn("E2E Round Trip Press", listed)

    def test_a_publisher_that_a_file_uses_cannot_be_deleted(self):
        page = self.start()
        page.evaluate("() => prksNavigate('#/publishers')")
        main = ".prks-tile--main [data-prks-publishers-page]"
        page.wait_for_selector(f"{main} #publishers-page-cloud", timeout=15000)
        page.click(f"{main} #publishers-page-new")
        page.fill(f"{main} #publishers-page-new-name", "Synthetic Press")
        page.click(f"{main} #publishers-page-add-btn")
        row = page.locator(f"{main} .publishers-page__list-item", has_text="Synthetic Press")
        row.locator(".publishers-page__alias-btn").click()
        delete = page.locator(f"{main} #publishers-page-delete-btn")
        self.assertTrue(delete.is_enabled())
        # A file gets this publisher while the dialog is open.
        self.assertEqual(page.evaluate("""async id => (await prksRequest('/api/works/' + id, {
            method: 'PATCH', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({publisher: 'synthetic press'}),
        })).status""", self.work_id), 200)
        delete.click()
        page.click("#prks-modal-confirm-ok")
        page.locator(f"{main} #publishers-page-delete-error").wait_for()
        page.locator(f"{main} #publishers-page-delete-blocked").wait_for()
        self.assertTrue(delete.is_disabled())
        self.assertIn("1 file uses it", delete.get_attribute("title") or "")
        self.assertEqual(row.locator(".publishers-page__list-stats").inner_text(), "1 file")
