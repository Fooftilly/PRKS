"""The layout of the Edit metadata form at desktop, tablet and phone widths."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium
from tests.e2e.pdf_readiness import _wait_pdf_viewer

LONG_TITLE = ("A title that a reader copies from the first page of an article " * 2)[:120].strip().ljust(120, "x")
STATUSES = ["Not Started", "Planned", "In Progress", "Completed", "Paused"]


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class WorkMetadataFormTests(unittest.TestCase):
    def open_form(self, width, height):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids["work_b"])
        _wait_pdf_viewer(page)
        # Below this width the note takes the place of Details.
        if width <= 1300:
            page.locator("#prks-mobile-details-btn").click()
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.wait_for_function(
            "() => { const b = document.getElementById('save-work-metadata-btn'); return b && !b.disabled; }")
        page.locator("details.work-publication > summary").click()
        page.locator("#meta-journal").wait_for()
        return page

    def box(self, page, selector):
        box = page.locator(selector).first.bounding_box()
        assert box is not None, selector
        return box

    def assert_title_visible(self, page):
        page.fill("#meta-title", LONG_TITLE)
        page.wait_for_function(
            "() => { const f = document.getElementById('meta-title');"
            " return f.value.length === 120 && f.clientHeight + 2 >= f.scrollHeight; }")

    def assert_status_names(self, page):
        labels = page.locator(".work-meta-editor .prks-segmented__btn-label")
        self.assertEqual([text.strip() for text in labels.all_inner_texts()], STATUSES)
        self.assertEqual(
            page.locator(".work-meta-editor .prks-segmented__btn").evaluate_all(
                "buttons => buttons.filter(b => b.scrollWidth > b.clientWidth + 1).length"), 0)

    def test_wide_window_shows_the_form_in_two_columns_beside_the_first_page(self):
        page = self.open_form(1440, 900)
        self.assert_title_visible(page)
        self.assert_status_names(page)
        self.assertLessEqual(self.box(page, ".work-meta-editor")["height"], 2 * 900)

        year, publisher = self.box(page, "#meta-year"), self.box(page, "#meta-publisher")
        self.assertAlmostEqual(year["y"], publisher["y"], delta=1)
        volume, pages = self.box(page, "#meta-volume"), self.box(page, "#meta-pages")
        self.assertAlmostEqual(volume["y"], pages["y"], delta=1)

        panel = self.box(page, "#right-panel")
        first = self.box(page, ".prks-pdf-page")
        self.assertGreaterEqual(panel["width"], 700)
        self.assertGreaterEqual(first["x"], 0)
        self.assertLessEqual(first["x"] + first["width"], panel["x"] + 1)

        page.locator(".work-meta-editor__sticky-actions button", has_text="Close").click()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function("() => document.getElementById('right-panel').offsetWidth < 400")

    def test_form_takes_the_width_of_a_collapsed_sidebar(self):
        page = self.open_form(1150, 800)
        before = self.box(page, "#right-panel")["width"]
        page.locator(".ribbon-rail-toggle").click()
        page.wait_for_function("was => document.getElementById('right-panel').offsetWidth > was + 100", arg=before)
        self.assertGreaterEqual(self.box(page, "#main-content")["width"], 479)
        self.assertAlmostEqual(self.box(page, "#meta-year")["y"], self.box(page, "#meta-publisher")["y"], delta=1)

    def test_title_stays_one_line_of_text(self):
        page = self.open_form(1440, 900)
        title = page.locator("#meta-title")
        title.fill("First part")
        title.press("End")
        title.press("Enter")
        self.assertEqual(title.input_value(), "First part")
        title.fill("First part\nsecond part")
        self.assertEqual(title.input_value(), "First part second part")
        title.press("Control+Enter")
        page.locator("[data-prks-role='work-identity-sync']", has_text="All changes synced").wait_for()

    def test_small_windows_keep_one_column(self):
        for width, height in ((820, 1180), (390, 844)):
            with self.subTest(width=width):
                page = self.open_form(width, height)
                self.assert_title_visible(page)
                self.assert_status_names(page)
                self.assertGreater(self.box(page, "#meta-publisher")["y"], self.box(page, "#meta-year")["y"] + 20)
                self.assertGreater(self.box(page, "#meta-pages")["y"], self.box(page, "#meta-volume")["y"] + 20)
                self.assertGreater(self.box(page, "#meta-doi")["y"], self.box(page, "#meta-isbn")["y"] + 20)
                self.assertLessEqual(self.box(page, "#right-panel")["width"], 420)
