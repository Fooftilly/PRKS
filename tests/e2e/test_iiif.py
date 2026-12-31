"""Pages that stay at a library (IIIF, #2373): from the address to the pages, and without the library."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.iiif_pages import LibraryRoutes
from tests.iiif_library import MANIFEST, Library, manifest3


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class LibraryPagesTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, self.context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.now = self.page.locator("[data-page-now]")

    def create(self) -> None:
        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        page.locator("#work-source-address").fill(MANIFEST)
        page.locator("[data-look-up-source]").click()
        page.locator("[data-prks-library-details]").get_by_text("Book of Hours").wait_for()
        self.assertEqual(page.locator("#work-title").input_value(), "Book of Hours")
        page.locator("#save-work-btn").click()
        page.locator("[data-library-line]").wait_for()

    def drawn(self) -> None:
        """The tiles of the open page are on the screen."""
        self.page.wait_for_function("""() => {
            const canvas = document.querySelector('.work-pictures__view canvas');
            return !!canvas?.width && canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3] === 255;
        }""")

    def test_a_manuscript_opens_from_its_address_and_can_be_read_without_the_library(self) -> None:
        page = self.page
        routes = LibraryRoutes(page, self.server)
        self.create()
        self.now.get_by_text("Page 1 of 3 · 1r").wait_for()
        self.drawn()
        line = page.locator("[data-library-line]")
        self.assertIn("Example Library", line.inner_text())
        self.assertIn("Public domain", line.inner_text())
        page.locator("[data-panel]").click()
        search = page.locator("[data-library-search]")
        search.locator("input").fill("arca")
        page.keyboard.press("Enter")
        search.get_by_role("button", name="Page 2").click()
        self.now.get_by_text("Page 2 of 3").wait_for()
        page.locator("[data-region-draft]").wait_for()
        page.locator("[data-transcribe]").click()
        page.locator("[data-picture-panel] textarea").fill("In principio")
        page.locator("[data-picture-panel]").get_by_role("button", name="Save").click()
        page.locator("[data-transcription]").wait_for()
        routes.found.gone = True
        page.reload()
        page.locator(".work-pictures__problem").get_by_text("can still be read").wait_for()
        page.locator("[data-transcription]", has_text="In principio").wait_for()
        routes.found.gone = False
        page.locator(".work-pictures__problem button").click()
        self.drawn()

    def test_five_hundred_pages_open_and_ask_only_for_what_is_seen(self) -> None:
        page = self.page
        routes = LibraryRoutes(page, self.server, Library(manifest3(500)))
        self.create()
        self.now.get_by_text("Page 1 of 500").wait_for()
        self.drawn()
        routes.found.asked.clear()
        page.reload()
        self.drawn()
        self.assertLess(len(routes.found.asked), 80)
        page.locator("[data-page]").first.focus()
        page.keyboard.press("End")
        self.now.get_by_text("Page 500 of 500 · 250v").wait_for()
        self.drawn()
