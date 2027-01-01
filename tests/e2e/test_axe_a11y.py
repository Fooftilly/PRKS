"""No axe-core finding (WCAG 2.1 A and AA) on the main pages of a synthetic Library."""
from __future__ import annotations

import os
import unittest

from tests.e2e.axe_scan import SHELL, describe, scan
from tests.e2e.fixtures import seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.test_app import _wait_pdf_viewer


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class AccessibilityTests(unittest.TestCase):
    def test_the_main_pages_have_no_axe_finding(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        findings: list[str] = []

        page.locator("#sidebar").wait_for(state="visible")
        shell = scan(page, SHELL)
        self.assertLessEqual({"html-has-lang", "document-title"}, set(shell["ran"]))
        findings += describe("Shell", shell)

        # A scan that misses this button would pass with any page.
        page.evaluate("() => document.querySelector('#sidebar').append(document.createElement('button'))")
        self.assertEqual([found["id"] for found in scan(page, "#sidebar > button:last-child")["violations"]],
                         ["button-name"])
        page.evaluate("() => document.querySelector('#sidebar > button:last-child').remove()")

        page.evaluate("() => window.prksNavigate('#/folders')")
        page.locator("[data-prks-folder-library-view]").wait_for(state="visible")
        findings += describe("Folder library", scan(page, "[data-prks-folder-library-view]"))

        page.evaluate("id => window.prksNavigate('#/works/' + id)", server.ids["work_a"])
        page.locator(".work-detail").first.wait_for(state="visible", timeout=20000)
        page.locator(".CodeMirror").first.wait_for(state="visible", timeout=30000)
        _wait_pdf_viewer(page)
        findings += describe("Work and its PDF viewer", scan(page, ".work-detail"))

        page.locator("button.settings-btn").focus()
        page.keyboard.press("Enter")
        page.locator("#settings-modal:not(.hidden)").wait_for(state="visible")
        findings += describe("Settings", scan(page, "#settings-modal:not(.hidden)"))

        # Focus starts inside the dialog, so Escape has to give it back.
        page.locator("#prks-settings-tab-general").focus()
        self.assertTrue(page.evaluate(
            "() => document.activeElement.matches('#settings-modal:not(.hidden) #prks-settings-tab-general')"))
        page.keyboard.press("Escape")
        page.locator("#settings-modal").wait_for(state="hidden")
        page.wait_for_function("() => document.activeElement?.classList.contains('settings-btn')")

        self.assertEqual(findings, [], "\n".join(["Accessibility findings:", *findings]))


if __name__ == "__main__":
    unittest.main()
