"""What helps to read a PDF: the way back, the outline mark, fit width, page colors, touch sizes and scans."""
from __future__ import annotations

import os
import time
import unittest

from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_library
from tests.e2e.harness import AppServer, PageCollector, require_chromium
from tests.e2e.pdf_readiness import _wait_pdf_text_at, _wait_pdf_viewer
from tests.e2e.postgres_identity import OWNER_LOGIN, sign_in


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


_VIEWER = '[data-prks-role="pdf-viewer"]'
WIDE_PAGE = 4
LINKED_PAGE = 19


def _book(path: str) -> None:
    """Twenty pages with an outline, a link on page 1 and one page of double width."""
    import pymupdf

    doc = pymupdf.open()
    try:
        for number in range(1, 21):
            page = doc.new_page(width=1190 if number == WIDE_PAGE else 595, height=842)
            for line in range(30):
                page.insert_text((72, 90 + line * 22), f"Page {number}, line {line + 1} of the book", fontsize=11)
        doc.set_toc([[1, "Part One", 1], [2, "Chapter 1", 2], [2, "Chapter 2", 6],
                     [1, "Part Two", 12], [2, "Chapter 3", 13], [2, "Chapter 4", 18]])
        doc[0].insert_link({"kind": pymupdf.LINK_GOTO, "from": pymupdf.Rect(72, 120, 400, 160),
                            "page": LINKED_PAGE - 1, "to": pymupdf.Point(0, 300)})
        doc.save(path)
    finally:
        doc.close()


def _box(locator):
    box = locator.bounding_box()
    assert box is not None, "the element is not shown"
    return box


def _scan(text_pages: int):
    """Three pages: the first `text_pages` have text, the others are a picture of a page."""
    def make(path: str) -> None:
        import pymupdf

        typed = pymupdf.open()
        doc = pymupdf.open()
        try:
            sheet = typed.new_page(width=595, height=842)
            for line in range(30):
                sheet.insert_text((72, 90 + line * 22), "A line that is only a picture", fontsize=11)
            picture = sheet.get_pixmap(dpi=60)
            for number in range(3):
                page = doc.new_page(width=595, height=842)
                if number < text_pages:
                    page.insert_text((72, 90), "Typed words", fontsize=14)
                else:
                    page.insert_image(page.rect, pixmap=picture)
            doc.save(path)
        finally:
            doc.close()
            typed.close()
    return make


class PdfReadingAidsTests(unittest.TestCase):
    def start(self, make_pdf, viewport=(1700, 900), **options):
        self.server = AppServer(seed_fn=lambda root: seed_library(root, prepare_related_pdf=make_pdf))
        self.addCleanup(self.server.stop_later)
        self.server.start()
        assert _BROWSER is not None
        context = _BROWSER.new_context(viewport={"width": viewport[0], "height": viewport[1]},
                                       service_workers="block", **options)
        self.addCleanup(context.close)
        page = context.new_page()
        self.addCleanup(PageCollector(page, self.server.origin).assert_clean)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        self.viewer = page.locator(_VIEWER)
        self.pages = self.viewer.get_by_role("region", name="PDF pages")
        self.open(page, "work_b", WORK_B_TITLE)
        return page

    def open(self, page, work, title):
        page.evaluate("id => { prksNavigate('#/works/' + id); }", self.server.ids[work])
        page.wait_for_function("t => document.body.innerText.includes(t)", arg=title)
        _wait_pdf_viewer(page)

    def expect_page(self, number):
        from playwright.sync_api import expect

        expect(self.viewer.get_by_role("textbox", name="Page number")).to_have_value(str(number))

    def drag_over_text(self, page):
        box = _box(self.pages.locator(".prks-pdf-page").first)
        x, y = box["x"] + box["width"] * 0.2, box["y"] + box["height"] * 0.3
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 150, y, steps=5)
        page.mouse.up()

    def choose_color(self, name):
        self.viewer.get_by_role("button", name="zoom", exact=False).last.focus()
        self.viewer.locator(".prks-pdf-toolbar__zoom").press("Enter")
        self.viewer.get_by_role("menuitemradio", name=name).press("Enter")

    def test_a_link_and_a_typed_page_have_a_way_back(self):
        from playwright.sync_api import expect

        page = self.start(_book)
        address = page.url
        back = self.viewer.get_by_role("button", name="Back to page 1")
        expect(back).to_have_count(0)
        first = self.pages.locator(".prks-pdf-page").first
        before = _box(first)
        self.pages.get_by_role("link").first.click()
        self.expect_page(LINKED_PAGE)
        expect(back).to_be_visible()
        page.keyboard.press("Alt+ArrowLeft")
        self.expect_page(1)
        self.assertAlmostEqual(_box(first)["y"], before["y"], delta=2)
        page.keyboard.press("Alt+ArrowRight")
        self.expect_page(LINKED_PAGE)
        back.click()
        self.expect_page(1)
        expect(back).to_have_count(0)

        field = self.viewer.get_by_role("textbox", name="Page number")
        field.fill("7")
        field.press("Enter")
        self.expect_page(7)
        back.click()
        self.expect_page(1)
        self.assertEqual(page.url, address)

    def test_the_outline_follows_the_reader(self):
        from playwright.sync_api import expect

        page = self.start(_book, viewport=(2000, 900))
        field = self.viewer.get_by_role("textbox", name="Page number")
        field.fill("14")
        field.press("Enter")
        self.expect_page(14)
        self.viewer.get_by_role("button", name="Outline").click()
        current = self.viewer.locator('[role="treeitem"][aria-current="location"]')
        expect(current).to_contain_text("Chapter 3")
        expect(current).to_be_focused()
        expect(self.viewer.get_by_role("treeitem", name="Part One")).to_have_attribute("aria-expanded", "false")
        self.pages.focus()
        page.keyboard.press("End")
        expect(current).to_contain_text("Chapter 4")
        page.keyboard.press("Home")
        expect(current).to_contain_text("Part One")

    def test_fit_width_uses_the_width_of_most_pages(self):
        self.start(_book)
        view = _box(self.pages)
        page_box = _box(self.pages.locator(".prks-pdf-page").first)
        self.assertGreater(page_box["width"], view["width"] * 0.85)
        self.assertLessEqual(page_box["width"], view["width"])

    def sheet(self, number):
        return self.pages.locator(f'[data-prks-page-index="{number - 1}"]')

    def choose(self, name):
        self.viewer.locator(".prks-pdf-toolbar__zoom").click()
        self.viewer.get_by_role("menu").get_by_text(name, exact=True).click()

    def expect_position(self, text):
        from playwright.sync_api import expect

        expect(self.viewer.get_by_role("button", name=f"Page numbering, PDF {text} of 20", exact=True)).to_be_visible()

    def test_the_first_zoom_has_a_limit_and_a_chosen_fit_has_none(self):
        from playwright.sync_api import expect

        page = self.start(_book, viewport=(3440, 1440))
        zoom = self.viewer.locator(".prks-pdf-toolbar__zoom")
        expect(zoom).to_have_text("150%")
        view, sheet = _box(self.pages), _box(self.sheet(1))
        self.assertAlmostEqual(sheet["x"] + sheet["width"] / 2, view["x"] + view["width"] / 2, delta=3)
        self.choose("Fit width")
        expect(zoom).not_to_have_text("150%")
        self.assertGreater(_box(self.sheet(1))["width"], view["width"] * 0.9)
        self.choose("150%")
        page.set_viewport_size({"width": 1200, "height": 900})
        expect(zoom).to_have_text("150%")
        self.choose("Fit width")
        page.wait_for_function("() => Object.entries(localStorage).some(([key, value]) => key.startsWith('prks.readingPlace.') && value.includes('fit-width'))")
        page.set_viewport_size({"width": 3440, "height": 1440})
        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        self.assertGreater(_box(self.sheet(1))["width"], _box(self.pages)["width"] * 0.9)

    def test_two_pages_stand_side_by_side_and_the_choice_is_kept(self):
        from playwright.sync_api import expect

        page = self.start(_book, viewport=(2560, 1000))
        self.choose("Two pages")
        self.expect_position("pages 1–2")
        left, right, view = _box(self.sheet(1)), _box(self.sheet(2)), _box(self.pages)
        self.assertAlmostEqual(left["y"], right["y"], delta=1)
        self.assertGreater(right["x"], left["x"] + left["width"])
        self.assertLessEqual(right["x"] + right["width"], view["x"] + view["width"])

        self.pages.focus()
        page.keyboard.press("PageDown")
        self.expect_position("page 3")
        page.keyboard.press("PageDown")
        self.expect_position("page 4")
        page.keyboard.press("PageDown")
        self.expect_position("pages 5–6")
        page.keyboard.press("PageDown")
        self.expect_position("pages 7–8")
        page.keyboard.press("PageUp")
        self.expect_position("pages 5–6")
        self.viewer.get_by_role("button", name="Next page").click()
        self.expect_position("pages 7–8")
        self.pages.focus()
        page.keyboard.press("End")
        self.expect_position("pages 19–20")
        expect(self.viewer.get_by_role("button", name="Next page")).to_be_disabled()

        self.choose("Two pages with a cover")
        self.pages.focus()
        page.keyboard.press("Home")
        self.expect_position("page 1")
        page.keyboard.press("PageDown")
        self.expect_position("pages 2–3")
        page.wait_for_function("() => Object.entries(localStorage).some(([key, value]) => key.startsWith('prks.readingPlace.') && value.includes('cover') && value.includes('\"page\":2'))")
        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        self.expect_position("pages 2–3")

        page.set_viewport_size({"width": 1000, "height": 1000})
        self.expect_position("page 2")
        self.viewer.locator(".prks-pdf-toolbar__zoom").click()
        cover = self.viewer.get_by_role("menuitemradio", name="Two pages with a cover")
        expect(cover).to_be_disabled()
        expect(cover).to_be_checked()
        expect(cover).to_have_accessible_description("Two pages need a wider pane.")
        page.keyboard.press("Escape")
        page.set_viewport_size({"width": 2560, "height": 1000})
        self.expect_position("pages 2–3")

    def other_browser(self, login=None, goes_offline=False):
        """Another browser of the same account, or of ``login``, on the page of the same file."""
        assert _BROWSER is not None
        context = _BROWSER.new_context(viewport={"width": 1000, "height": 800}, service_workers="block")
        self.addCleanup(context.close)
        if login:
            answer = sign_in(context.request, self.server.origin, self.server.library, login)
            self.assertEqual(answer.status, 200, answer.text())
        page = context.new_page()
        problems = PageCollector(page, self.server.origin)
        if not goes_offline:
            self.addCleanup(problems.assert_clean)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        self.open(page, "work_b", WORK_B_TITLE)
        return page

    def read_page(self, page, number):
        """Goes to a page and waits until the server has it."""
        with page.expect_response(lambda r: r.url.endswith("/reading-place") and r.json()["page"] == number):
            self.go_to(page, number)

    def go_to(self, page, number):
        field = page.locator(_VIEWER).get_by_role("textbox", name="Page number")
        field.fill(str(number))
        field.press("Enter")

    def expect_page_in(self, page, number):
        from playwright.sync_api import expect

        expect(page.locator(_VIEWER).get_by_role("textbox", name="Page number")).to_have_value(str(number))

    def test_another_browser_opens_the_file_where_the_last_one_stopped(self):
        first = self.start(_book)
        self.read_page(first, 12)
        second = self.other_browser()
        self.expect_page_in(second, 12)
        self.read_page(second, 5)
        self.open(first, "work_a", WORK_A_TITLE)
        self.open(first, "work_b", WORK_B_TITLE)
        self.expect_page_in(first, 5)
        first.evaluate("() => localStorage.clear()")
        first.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(first)
        self.expect_page_in(first, 5)

    def test_a_page_that_is_read_again_counts_as_read_now(self):
        self.start(_book)
        first = self.other_browser()
        self.read_page(first, 3)
        page_is = "(page) => prksGetFocusedTabContext().getResource('pdf').pageSession.pageNumber === page"
        with first.expect_request(lambda request: request.url.endswith("/reading-place")
                                  and (request.post_data_json or {}).get("page") == 3) as back:
            self.go_to(first, 4)
            first.wait_for_function(page_is, arg=4)
            self.go_to(first, 3)
            first.wait_for_function(page_is, arg=3)
        # The page counts from its turn: another device can read on while this one waits for more turns.
        self.assertGreaterEqual((back.value.post_data_json or {})["age_ms"], 700)

    def test_a_page_turned_just_before_the_tab_closes_reaches_the_server(self):
        self.start(_book)
        first = self.other_browser()
        self.read_page(first, 3)
        # The save of a page before is still on its way.
        first.route("**/reading-place", lambda route: None if (route.request.post_data_json or {}).get("page") == 5 else route.continue_())
        with first.expect_request("**/reading-place"):
            self.go_to(first, 5)
        self.go_to(first, 9)
        first.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').pageSession.pageNumber === 9")
        # The reader still waits for more turns when the tab closes.
        self.assertIn('"page":5,', first.evaluate(
            "() => Object.entries(localStorage).find(([key]) => key.startsWith('prks.readingPlace.'))[1]"))
        work, context = self.server.ids["work_b"], first.context
        first.close()
        deadline = time.monotonic() + 10
        kept = None
        while kept != 9 and time.monotonic() < deadline:
            kept = context.request.get(f"{self.server.origin}/api/works/{work}").json()["reading_place"]["page"]
        self.assertEqual(kept, 9)

    def test_a_page_read_offline_reaches_the_server_later(self):
        self.start(_book)
        first = self.other_browser(goes_offline=True)
        self.read_page(first, 3)
        first.context.set_offline(True)
        self.go_to(first, 9)
        first.wait_for_function("""() => Object.entries(localStorage).some(([key, value]) =>
            key.startsWith('prks.readingPlace.') && JSON.parse(value).page === 9)""")
        self.expect_page_in(self.other_browser(), 3)
        with first.expect_response(lambda r: r.url.endswith("/reading-place") and r.json()["page"] == 9):
            first.context.set_offline(False)
        self.expect_page_in(self.other_browser(), 9)

    def test_a_reader_has_a_page_of_their_own(self):
        self.server = AppServer(seed_fn=lambda root: seed_library(root, prepare_related_pdf=_book),
                                auth="session", members=("reader",))
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.read_page(self.other_browser(OWNER_LOGIN), 12)
        reader = self.other_browser("reader")
        self.expect_page_in(reader, 1)
        self.read_page(reader, 4)
        self.expect_page_in(self.other_browser("reader"), 4)
        self.expect_page_in(self.other_browser(OWNER_LOGIN), 12)

    def test_the_right_page_of_a_pair_works_like_the_left_one(self):
        from playwright.sync_api import expect

        page = self.start(_book, viewport=(2560, 1000))
        self.choose("Two pages")
        self.expect_position("pages 1–2")
        box = _box(self.sheet(2))
        x, y = box["x"] + box["width"] * 0.15, box["y"] + box["height"] * (107 / 842)
        _wait_pdf_text_at(page, x, y)
        page.mouse.down()
        page.mouse.move(x + 200, y, steps=5)
        page.mouse.up()
        menu = self.viewer.locator(".prks-pdf-floating-menu")
        expect(menu).to_be_visible()
        menu.get_by_role("button", name="Highlight").click()
        expect(self.sheet(2).locator('[style*="mix-blend-mode: multiply"]')).not_to_have_count(0)

        self.viewer.get_by_role("button", name="Find in document").click()
        query = self.viewer.get_by_role("search").get_by_role("textbox")
        query.fill("Page 6, line 2 of")
        query.press("Enter")
        self.expect_position("pages 5–6")
        query.press("Escape")
        self.pages.focus()
        page.keyboard.press("Home")
        self.sheet(1).get_by_role("link").first.click()
        self.expect_position("pages 19–20")
        page.keyboard.press("Alt+ArrowLeft")
        self.expect_position("pages 1–2")

    def test_the_page_color_is_kept_for_each_theme(self):
        from playwright.sync_api import expect

        page = self.start(_book)
        page.evaluate("() => { document.documentElement.dataset.theme = 'light'; }")
        expect(self.pages).to_have_attribute("data-prks-page-color", "white")
        self.choose_color("Warm")
        expect(self.pages).to_have_attribute("data-prks-page-color", "warm")
        page.evaluate("() => { document.documentElement.dataset.theme = 'dark'; }")
        expect(self.pages).to_have_attribute("data-prks-page-color", "white")
        self.choose_color("Dark")
        expect(self.pages).to_have_attribute("data-prks-page-color", "dark")
        sheet = self.pages.locator(".prks-pdf-page").first
        expect(sheet).not_to_have_css("filter", "none")
        page.emulate_media(media="print")
        expect(sheet).to_have_css("filter", "none")
        page.emulate_media(media="screen")
        self.open(page, "work_a", WORK_A_TITLE)
        expect(self.pages).to_have_attribute("data-prks-page-color", "dark")
        page.evaluate("() => { document.documentElement.dataset.theme = 'light'; }")
        expect(self.pages).to_have_attribute("data-prks-page-color", "warm")

    def test_the_toolbar_of_a_phone_has_targets_for_a_finger(self):
        from playwright.sync_api import expect

        page = self.start(_book, viewport=(360, 740), has_touch=True, is_mobile=True)
        toolbar = self.viewer.get_by_role("toolbar", name="PDF reader")
        toolbar.get_by_role("button", name="% zoom").wait_for()
        # The first paint, before the file fits the width, has a longer zoom value.
        page.wait_for_function("""() => new Set([...document.querySelectorAll('.prks-pdf-toolbar button, .prks-pdf-toolbar input')]
            .filter(control => control.getClientRects().length)
            .map(control => Math.round(control.getBoundingClientRect().y))).size === 1""")
        boxes = toolbar.evaluate("""bar => [...bar.querySelectorAll('button, input')]
            .filter(control => control.getClientRects().length)
            .map(control => control.getBoundingClientRect().toJSON())""")
        self.assertGreater(len(boxes), 5)
        for box, following in zip(boxes, boxes[1:]):
            self.assertLessEqual(box["right"], following["left"] + 1)
        for box in boxes:
            self.assertGreaterEqual(box["height"], 44)
            self.assertGreaterEqual(box["width"], 24)
        self.assertLessEqual(boxes[-1]["right"], 360)

        more = toolbar.get_by_role("button", name="More tools")
        more.tap()
        toolbar.get_by_role("menu").get_by_role("button", name="Pan").tap()
        more.tap()
        expect(toolbar.get_by_role("menu").get_by_role("button", name="Pan")).to_have_attribute("aria-pressed", "true")

    def test_a_phone_in_landscape_gives_its_height_to_the_page(self):
        from playwright.sync_api import expect

        page = self.start(_book, viewport=(844, 390), has_touch=True, is_mobile=True)
        # The first paint, before the file fits the width, has a longer zoom value.
        page.wait_for_function("""() => document.querySelector('.prks-pdf-viewport').getBoundingClientRect().top <= 100""")
        more = page.locator(".prks-quick-nav").get_by_role("button", name="More")
        expect(more).to_be_in_viewport(ratio=1)
        for name in ("New File", "Details panel", "New tab"):
            expect(page.locator("#main-content").get_by_role("button", name=name).first).to_be_in_viewport(ratio=0.95)
        more.tap()
        expect(page.locator("#sidebar").get_by_role("link", name="Concepts")).to_be_visible()
        page.keyboard.press("Escape")
        page.locator(".prks-tile--main .prks-nav-back").tap()
        page.wait_for_function("() => location.hash === '#/folders'")

    def test_a_scan_says_that_it_has_no_text(self):
        from playwright.sync_api import expect

        page = self.start(_scan(text_pages=0))
        details = page.locator("#panel-content")
        expect(details.get_by_text("Scan without text. Search does not find its content.")).to_be_visible()
        self.drag_over_text(page)
        hint = self.viewer.locator(".prks-pdf-scan")
        expect(hint).to_contain_text("This PDF is a scan without text.")
        hint.get_by_role("button", name="Close").click()
        expect(hint).to_be_empty()
        self.drag_over_text(page)

        page.keyboard.press("Control+f")
        find = self.viewer.get_by_role("search")
        find.get_by_role("textbox").fill("picture")
        expect(find).to_contain_text("This PDF is a scan without text.")
        expect(find).not_to_contain_text("No matches")
        expect(hint).to_be_empty()
        find.get_by_role("button", name="Transcribe a region").click()
        expect(find).to_be_hidden()
        expect(hint).to_contain_text("Drag a rectangle on the page.")
        self.drag_region(page)
        page.locator("textarea.prks-modal-prompt__input").fill("A line that is only a picture")
        page.get_by_role("button", name="Save as Passage").click()
        expect(details.get_by_text("A line that is only a picture")).to_be_visible()

    def drag_region(self, page):
        box = _box(self.pages.locator(".prks-pdf-page").first)
        page.mouse.move(box["x"] + 60, box["y"] + 80)
        page.mouse.down()
        page.mouse.move(box["x"] + 300, box["y"] + 160, steps=5)
        page.mouse.up()

    def test_find_counts_the_pages_without_text(self):
        from playwright.sync_api import expect

        page = self.start(_scan(text_pages=1))
        self.drag_over_text(page)
        self.viewer.get_by_role("button", name="Find in document").click()
        find = self.viewer.get_by_role("search")
        find.get_by_role("textbox").fill("picture")
        expect(find).to_contain_text("No matches. 2 of 3 pages have no text")
        find.get_by_role("textbox").fill("typed")
        expect(find).to_contain_text("1 of 1")
        expect(find).not_to_contain_text("no text")
        expect(self.viewer.locator(".prks-pdf-scan")).to_be_empty()
        expect(page.locator("#panel-content").get_by_text("Scan without text")).to_have_count(0)


if __name__ == "__main__":
    unittest.main()
