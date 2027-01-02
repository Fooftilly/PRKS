"""Pages that stay at a library (IIIF, #2373): from the address to the pages, and without the library."""
from __future__ import annotations

import os
import re
import unittest

from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import open_app_page, require_chromium
from tests.e2e.iiif_pages import server_with_library
from tests.iiif_library import INFO, MANIFEST, Library, manifest3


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
        self.library = Library()
        self.server = server_with_library(self, self.library, seed_fn=seed_playlists_library)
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
        self.library.gone = True
        page.reload()
        page.locator(".work-pictures__problem").get_by_text("can still be read").wait_for()
        page.locator("[data-transcription]", has_text="In principio").wait_for()
        self.library.gone = False
        page.locator(".work-pictures__problem button").click()
        self.drawn()

    def test_a_library_with_ready_tiles_only_is_shown_from_them(self) -> None:
        self.library.info = {**INFO, "profile": "level0", "tiles": [{"width": 1024, "height": 512, "scaleFactors": [1, 2, 8]}]}
        self.create()
        self.drawn()
        with self.page.expect_response(re.compile(r"/0/\d+/\d+$")):
            self.page.locator("[data-zoom]").click()
        self.page.locator("[data-zoom]", has_text="100%").wait_for()
        self.page.locator("[data-fit]").click()
        # The upper left quarter of the page has its color also at the seams of the tiles.
        self.page.wait_for_function("""() => {
            const canvas = document.querySelector('.work-pictures__view canvas');
            const pen = canvas.getContext('2d', { willReadFrequently: true });
            const dark = (x, y) => pen.getImageData(Math.round(canvas.width * x), Math.round(canvas.height * y), 1, 1).data[1] < 120;
            return dark(0.45, 0.45) && !dark(0.45, 0.55) && !dark(0.55, 0.45);
        }""")
        asked = [url.split("/image/1/")[1] for url in self.library.asked if "/image/1/" in url and url.endswith("default.jpg")]
        tiles = [one for one in asked if not one.startswith("full/")]
        self.assertTrue(tiles, self.library.asked)
        ready = {f"{x},{y},{min(1024 * scale, 2600 - x)},{min(512 * scale, 3900 - y)}"
                 for scale in (1, 2, 8) for x in range(0, 2600, 1024 * scale) for y in range(0, 3900, 512 * scale)} | {"full"}
        self.assertEqual([one for one in asked if one.split("/")[0] not in ready], [])

    def test_five_hundred_pages_open_and_ask_only_for_what_is_seen(self) -> None:
        page = self.page
        self.library.manifest = manifest3(500)
        self.create()
        self.now.get_by_text("Page 1 of 500").wait_for()
        self.drawn()
        self.library.asked.clear()
        page.reload()
        self.drawn()
        self.assertLess(len(self.library.asked), 80)
        page.locator("[data-page]").first.focus()
        page.keyboard.press("End")
        self.now.get_by_text("Page 500 of 500 · 250v").wait_for()
        self.drawn()
