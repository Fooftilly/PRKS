"""Language preference and translated layout in the real browser.

Lookup, fallback, plural forms and formatting are proven in Vitest
(`frontend-app/src/i18n/`). This keeps the browser boundary: the classic
runtime loading before the Vue bundle, the device preference surviving a
reload, and the shell keeping its layout with the longer pseudo-locale text.
"""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import WORK_A_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


_OVERFLOW = """(selectors) => selectors.flatMap((selector) =>
    [...document.querySelectorAll(selector)]
        .filter((el) => el.getClientRects().length && el.scrollWidth > el.clientWidth + 1)
        .map((el) => selector + ' ' + el.scrollWidth + '>' + el.clientWidth))"""

_UNSEEN = """(selectors) => selectors.filter((selector) =>
    ![...document.querySelectorAll(selector)].some((el) => el.getClientRects().length))"""

# Categories that fetch on open: measure the loaded content, not the loading line.
_LOADED_CONTENT = {
    "storage": "#prks-storage-objects",
    "deployment": "#prks-deployment-summary",
}

_LAYOUT_SELECTORS = [
    "#sidebar",
    "#prks-top-ribbon",
    ".prks-workspace-tabs-shell",
    "#settings-modal",
    "#prks-settings-nav",
    ".prks-settings-section",
]


class LanguageWorkflowTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        self.server = server
        return page

    def reload(self, page):
        page.reload()
        page.wait_for_selector(".prks-folder-library")

    def open_settings(self, page):
        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.wait_for_selector("#prks-settings-language")

    def test_language_choice_persists_on_this_device(self):
        page = self.start()
        self.assertEqual(page.evaluate("() => document.documentElement.lang"), "en")
        self.open_settings(page)
        page.set_viewport_size({"width": 320, "height": 720})
        picker = page.locator("#prks-settings-language")
        active = picker.locator('button[aria-pressed="true"]')
        self.assertEqual(active.get_attribute("value"), "system")
        # Wait for the modal entrance and mobile reflow before measuring touch targets.
        active.click(trial=True)
        for group in (picker, page.locator(".prks-theme-picker")):
            self.assertTrue(group.locator("button").evaluate_all("""buttons => {
                const boxes = buttons.map(b => b.getBoundingClientRect())
                return boxes.length >= 2 && boxes.every(box =>
                    box.left >= 0 && box.right <= innerWidth && box.width >= 44 && box.height >= 44)
            }"""))
        picker.locator('button[value="en"]').click()
        self.assertEqual(active.get_attribute("value"), "en")
        self.assertEqual(page.evaluate("() => localStorage.getItem('prks.locale')"), "en")
        page.set_viewport_size({"width": 1280, "height": 900})
        self.reload(page)
        self.open_settings(page)
        self.assertEqual(active.get_attribute("value"), "en")
        search = page.locator('.prks-settings-search input')
        search.fill("English")
        search.press("ArrowDown")
        self.assertTrue(page.locator('.prks-settings-results button').first.evaluate("e => e === document.activeElement"))
        page.keyboard.press("Escape")
        self.assertTrue(search.evaluate("e => e === document.activeElement && !e.value"))
        self.assertTrue(page.locator("#settings-modal").is_visible())
        search.fill("English")
        page.locator('.prks-settings-results button', has_text="Display language").click()
        page.wait_for_function("() => document.activeElement === document.querySelector('#prks-settings-language [aria-pressed=true]')")
        self.assertEqual(active.get_attribute("value"), "en")
        picker.locator('button[value="system"]').press("Enter")
        self.assertIsNone(page.evaluate("() => localStorage.getItem('prks.locale')"))

    def test_pseudo_locale_keeps_the_shell_layout(self):
        page = self.start()
        page.evaluate("() => localStorage.setItem('prks.locale', 'en-XA')")
        self.reload(page)
        self.assertEqual(page.evaluate("() => document.documentElement.lang"), "en-XA")
        self.open_settings(page)
        current = page.locator('#prks-settings-language button[aria-pressed="true"]')
        self.assertEqual(current.get_attribute("value"), "en-XA")
        self.assertIn("⟦", page.locator("#prks-settings-language-help").inner_text())
        for surface in ("#sidebar", "#prks-top-ribbon", "#prks-settings-nav"):
            self.assertIn("⟦", page.locator(surface).inner_text(), surface)
        tabs = page.locator("#prks-settings-nav .prks-settings-nav__item")
        for index in range(tabs.count()):
            tabs.nth(index).click()
            loaded = _LOADED_CONTENT.get(tabs.nth(index).get_attribute("data-prks-settings-category"))
            if loaded:
                page.locator(loaded).wait_for(state="visible")
            self.assertEqual(page.evaluate(_UNSEEN, _LAYOUT_SELECTORS[:-1]), [], tabs.nth(index).inner_text())
            self.assertEqual(page.evaluate(_OVERFLOW, _LAYOUT_SELECTORS), [], tabs.nth(index).inner_text())
        self.assertIn("⟦", page.locator(".prks-workspace-split-btn__label").inner_text())
        tabs.first.click()
        page.locator('#prks-settings-language button[value="en"]').click()
        self.assertEqual(page.locator('#prks-settings-language button[value="en-XA"]').count(), 0)
        self.assertEqual(page.locator(".prks-workspace-split-btn__label").inner_text(), "Split")
        page.evaluate("() => localStorage.setItem('prks.locale', 'en-XA')")
        page.set_viewport_size({"width": 390, "height": 844})
        self.reload(page)
        narrow = ["#prks-top-ribbon", ".prks-workspace-tabs-shell"]
        self.assertEqual(page.evaluate(_UNSEEN, narrow), [])
        self.assertEqual(page.evaluate(_OVERFLOW, narrow), [])

    def test_pseudo_locale_keeps_the_create_dialogs_readable(self):
        page = self.start()
        page.evaluate("() => localStorage.setItem('prks.locale', 'en-XA')")
        self.reload(page)
        for modal in ("work-modal", "folder-modal", "playlist-modal", "group-modal", "person-modal"):
            page.evaluate("(id) => window.openModal(id)", modal)
            dialog = page.locator(f"#{modal}")
            dialog.wait_for(state="visible")
            self.assertIn("⟦", dialog.locator(".modal-header").inner_text(), modal)
            self.assertIn("⟦", dialog.locator("label").first.inner_text(), modal)
            parts = [f"#{modal} .modal-header", f"#{modal} label:not(.prks-sr-only)", f"#{modal} button"]
            self.assertEqual(page.evaluate(_OVERFLOW, parts), [], modal)
            page.keyboard.press("Escape")
            dialog.wait_for(state="hidden")

    def test_language_change_keeps_route_title_and_repaints_shortcut(self):
        page = self.start()
        page.goto(self.server.origin + "/#/works/" + self.server.ids["work_a"])
        page.wait_for_function("(title) => document.title.includes(title)", arg=WORK_A_TITLE)
        title = page.evaluate("() => document.title")
        hint = page.locator("[data-palette-shortcut-hint]")
        english_hint = hint.inner_text()
        page.evaluate("() => window.prksI18n.setPreference('en-XA')")
        self.assertEqual(page.evaluate("() => document.title"), title)
        page.wait_for_function("() => document.querySelector('[data-palette-shortcut-hint]').textContent.includes('⟦')")
        page.evaluate("() => window.prksI18n.setPreference('en')")
        self.assertEqual(page.evaluate("() => document.title"), title)
        page.wait_for_function("(hint) => document.querySelector('[data-palette-shortcut-hint]').textContent === hint", arg=english_hint)
        self.assertIn(english_hint, page.locator("#prks-command-palette-launch").get_attribute("aria-label"))
