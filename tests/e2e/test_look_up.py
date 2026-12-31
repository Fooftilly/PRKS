"""A word of the PDF in the dictionary, at the word (#2349)."""
from __future__ import annotations

import os
import unittest

from tests.e2e import test_app as app
from tests.e2e.fixtures import WORK_B_TITLE, _reading_document, seed_dictionary_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.pdf_readiness import _wait_pdf_text_at, _wait_pdf_viewer


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


_PW = None
_BROWSER = None


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    global _PW, _BROWSER
    try:
        if _BROWSER is not None:
            _BROWSER.close()
    finally:
        if _PW is not None:
            _PW.stop()
        _PW = None
        _BROWSER = None


def word_band(word: str) -> dict:
    """Where ``word`` stands on the first page, as parts of the page."""
    doc = _reading_document()
    try:
        page = doc[0]
        x0, y0, x1, y1 = next([float(edge) for edge in found[:4]] for found in page.get_text("words") if found[4] == word)
        return {"fx0": x0 / page.rect.width, "fx1": x1 / page.rect.width, "fy": (y0 + y1) / 2 / page.rect.height}
    finally:
        doc.close()


class LookUpTests(unittest.TestCase):
    def open(self):
        self.server = AppServer(seed_fn=seed_dictionary_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        page, self.context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        app._open_work_from_home(page, WORK_B_TITLE)
        _wait_pdf_viewer(page)
        app._wait_pdf_annotation_durable(page)
        return page

    def ask(self, page, word):
        geo = app._pdf_selection_geometry(page, word_band(word))
        button = page.locator(".prks-pdf-selection-popup").get_by_role("button", name=f"Look up “{word}”")
        x, y = (geo["sx"] + geo["ex"]) / 2, (geo["sy"] + geo["ey"]) / 2
        _wait_pdf_text_at(page, x, y)
        page.mouse.dblclick(x, y)
        button.click()
        card = page.get_by_role("dialog", name=f"“{word}” in the dictionary")
        card.wait_for()
        return card

    def focus_is(self, page, selector):
        page.wait_for_function("(selector) => document.activeElement?.matches(selector)", arg=selector)

    def test_the_card_explains_the_word_and_leads_to_the_library(self):
        page = self.open()
        card = self.ask(page, "harbour")
        self.focus_is(page, ".prks-look-up")
        card.get_by_text("A place where ships lie safely.").wait_for()
        for text in ("/ˈhɑːbə/ · noun", "To give shelter to.", "Wiktionary, stored in PRKS"):
            self.assertIn(text, card.inner_text())
        self.assertNotIn("luka", card.inner_text())
        self.assertEqual(card.get_by_text("Of a harbour.").count(), 0)
        card.get_by_text("To give shelter to.").click(click_count=3)
        self.assertEqual(page.evaluate("getSelection().toString().trim()"), "To give shelter to.")
        self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=self.server.origin)
        page.keyboard.press("ControlOrMeta+c")
        self.assertEqual(page.evaluate("navigator.clipboard.readText()").strip(), "To give shelter to.")
        card.get_by_role("button", name="1 more entry").click()
        card.get_by_text("Of a harbour.").wait_for()

        # The word stays selected, and Escape goes back to the button that opened the card.
        page.keyboard.press("Escape")
        card.wait_for(state="detached")
        self.focus_is(page, "[data-prks-look-up] button")
        page.keyboard.press("Enter")
        card.wait_for()

        card.get_by_role("button", name="New Concept “harbour”").click()
        dialog = page.locator("#prks-modal-confirm")
        self.assertEqual(dialog.get_by_role("textbox").input_value(), "harbour")
        dialog.get_by_role("textbox").press("Enter")
        card.get_by_role("link", name="Concept: harbour").wait_for()
        self.assertIn("/works/" + self.server.ids["work_b"], page.url)
        card.get_by_role("button", name="Close").click()
        card.wait_for(state="detached")
        self.ask(page, "harbour").get_by_role("link", name="Concept: harbour").click()
        page.wait_for_url("**/#/concepts/**")

    def test_the_language_of_the_file_decides_which_dictionary_comes_first(self):
        page = self.open()
        senses = ["A group of ships.", "The same letters in another language."]

        def shown():
            card = self.ask(page, "fleet")
            card.get_by_text(senses[0]).wait_for()
            text = card.inner_text()
            card.get_by_role("button", name="Close").click()
            card.wait_for(state="detached")
            return sorted(senses, key=text.index)

        self.assertEqual(shown(), senses)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-language").select_option(label="Croatian")
        page.locator("#save-work-metadata-btn").click()
        page.locator("#panel-content").get_by_text("Croatian", exact=True).wait_for(state="attached")
        wait_for_async(page, """async (id) => {
            await prksSync.wake();
            return (await (await fetch('/api/works/' + id)).json()).language === 'hr';
        }""", arg=self.server.ids["work_b"])
        page.reload()
        _wait_pdf_viewer(page)
        app._wait_pdf_annotation_durable(page)
        self.assertEqual(shown(), senses[::-1])

    def test_the_keyboard_looks_up_the_last_word_and_a_missing_word_offers_the_nearest(self):
        page = self.open()
        press = page.keyboard.press
        page.locator(".prks-pdf-viewport").focus()
        press("s")
        page.locator("[data-prks-role='pdf-sentence-said']", has_text="fleet of the coast.").wait_for(state="attached")
        press("Enter")
        page.get_by_role("button", name="Look up “coast”").focus()
        press("Enter")
        card = page.get_by_role("dialog", name="“coast” in the dictionary")
        card.get_by_text("No entry for “coast”.").wait_for()
        card.get_by_role("button", name="coastal").focus()
        press("Enter")
        card.get_by_text("Near the sea.").click()
        self.focus_is(page, ".prks-look-up")
        # A press in the card does not end the selection by sentence, and its keys do not change it.
        press("ArrowLeft")
        press("Escape")
        self.focus_is(page, "[data-prks-look-up] button")
        self.assertEqual(page.locator("[data-prks-role='pdf-sentence-said']").inner_text().strip()[-6:], "coast.")
        press("Escape")
        self.focus_is(page, ".prks-pdf-viewport")

    def test_without_an_answer_the_card_says_so_and_tries_again(self):
        page = self.open()
        page.route("**/api/dictionaries/word?*", lambda route: route.abort("internetdisconnected"))
        card = self.ask(page, "harbour")
        card.get_by_text("Looking up a word needs a connection to PRKS.").wait_for()
        page.unroute_all()
        card.get_by_role("button", name="Try again").click()
        card.get_by_text("A place where ships lie safely.").wait_for()

    def test_the_card_is_whole_in_a_small_reader(self):
        page = self.open()
        page.set_viewport_size({"width": 390, "height": 844})
        # The reader fits its pages to the new width first.
        page.wait_for_function("() => document.querySelector('.prks-pdf-page').getBoundingClientRect().right <= 390")
        card = self.ask(page, "harbour")
        card.get_by_text("A place where ships lie safely.").wait_for()
        is_whole = """() => {
            const [card, pages] = ['.prks-pdf-floating-card', '.prks-pdf-viewport']
                .map((selector) => document.querySelector(selector).getBoundingClientRect())
            const notes = document.querySelector('.work-notes-pane').getBoundingClientRect()
            return card.left >= pages.left && card.right <= pages.right && card.top >= pages.top && card.bottom <= notes.top
        }"""
        page.wait_for_function(is_whole)
        page.set_viewport_size({"width": 340, "height": 700})
        page.wait_for_function(is_whole)


if __name__ == "__main__":
    unittest.main()
