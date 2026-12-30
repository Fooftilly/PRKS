"""One header for every list page, and one width for lists and records."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_long_lists_library
from tests.e2e.harness import AppServer, PageCollector, require_chromium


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


# Each list with what its header holds here, where every list has rows but Projects and Saved Views.
_LISTS = {
    "#/recent": "title count search actions",
    "#/progress?status=Not%20Started": "title count search actions",
    "#/processing-files": "title actions",
    "#/projects": "title actions",
    "#/concepts": "title count search actions",
    "#/positions": "title count search actions",
    "#/arguments": "title count search actions",
    "#/folders": "title count search actions",
    "#/people": "title count search actions",
    "#/people/role/Author": "title actions",
    "#/people/groups": "title count search actions",
    "#/playlists": "title count search actions",
    "#/tags": "title count search actions",
    "#/publishers": "title count search actions",
    "#/types": "title count",
    "#/views": "title",
}

_HEADER = """() => {
    const header = document.querySelector('.prks-tile--main .prks-list-header')
    const box = el => el.getBoundingClientRect()
    const shown = el => el && el.getClientRects().length && box(el).width
    const parts = {
        title: header.querySelector('h1'),
        count: header.querySelector('.prks-scope-line:not(:empty), .prks-page-summary'),
        search: header.querySelector('input'),
        actions: [...header.querySelectorAll('.page-header__actions button')].filter(shown).at(-1),
    }
    const found = Object.entries(parts).filter(([, el]) => shown(el))
    return {
        icon: !!header.querySelector('h1 svg'),
        title: parts.title.innerText.trim(),
        parts: found.map(([name]) => name).join(' '),
        lefts: found.map(([, el]) => box(el).left),
        middles: found.map(([, el]) => (box(el).top + box(el).bottom) / 2),
        right: box(found.at(-1)[1]).right - box(header).right,
        fits: header.scrollWidth <= header.clientWidth,
        overlap: found.some(([, a], i) => found.slice(i + 1).some(([, b]) => {
            const x = box(a), y = box(b)
            return x.left < y.right - 1 && y.left < x.right - 1 && x.top < y.bottom - 1 && y.top < x.bottom - 1
        })),
    }
}"""

_CONTENT = """() => {
    const box = document.querySelector('.prks-tile--main .prks-tab-root').getBoundingClientRect()
    const main = document.getElementById('main-content').getBoundingClientRect()
    return {left: Math.round(box.left - main.left), right: Math.round(main.right - box.right), width: Math.round(box.width)}
}"""


class ListHeaderTests(unittest.TestCase):
    """Issues #2194 and #2342."""

    def start(self, width=1440, height=900):
        self.server = AppServer(seed_fn=seed_long_lists_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        assert _BROWSER is not None
        context = _BROWSER.new_context(viewport={"width": width, "height": height}, service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        self.addCleanup(PageCollector(page, self.server.origin).assert_clean)
        self.page = page
        page.goto(self.server.origin + "/#/works/" + self.server.ids["work_without_file"], wait_until="domcontentloaded")
        self.shown("Long work 30")
        # Recent has a search from two files on.
        second = page.evaluate(
            "() => fetch('/api/works').then(r => r.json()).then(body => (body.items || body).find(w => w.title === 'Long work 29').id)")
        self.show("#/works/" + second, "Long work 29")
        return page

    def shown(self, title):
        from playwright.sync_api import expect

        expect(self.page.locator(".prks-tile--main")).to_contain_text(title)

    def show(self, route, title):
        self.page.evaluate("route => { prksNavigate(route); }", route)
        self.shown(title)

    def open_list(self, route):
        self.page.evaluate("route => { prksNavigate(route); }", route)
        self.page.wait_for_function(
            "([route, parts]) => { if (location.hash !== route || !document.querySelector('.prks-tile--main .prks-list-header'))"
            f" return false; const header = ({_HEADER})(); return header.parts === parts && header.icon }}",
            arg=[route, _LISTS[route]], timeout=15000)
        return self.page.evaluate(_HEADER)

    def test_every_list_has_its_sidebar_name_and_the_same_order_of_parts(self):
        page = self.start()
        for route in _LISTS:
            with self.subTest(route):
                header = self.open_list(route)
                link = page.locator(f'#sidebar a.nav-link[href="{route}"]').first
                self.assertEqual(header["title"], link.evaluate("a => a.querySelector('span:not([aria-hidden])').textContent.trim()"))
                self.assertEqual(header["lefts"], sorted(header["lefts"]))
                self.assertLess(max(header["middles"]) - min(header["middles"]), 4)
                if "actions" in header["parts"] or "search" in header["parts"]:
                    self.assertLess(abs(header["right"]), 1.5)

    def test_the_header_fits_a_tablet_and_a_phone(self):
        page = self.start()
        for width, height in ((820, 1180), (390, 844)):
            page.set_viewport_size({"width": width, "height": height})
            for route in _LISTS:
                with self.subTest(route=route, width=width):
                    header = self.open_list(route)
                    self.assertTrue(header["fits"])
                    self.assertFalse(header["overlap"])

    def test_lists_and_records_have_one_width_and_a_file_the_whole_window(self):
        page = self.start()
        ids = self.server.ids
        for width in (1920, 2560, 3440):
            page.set_viewport_size({"width": width, "height": 1000})
            for route in ("#/folders", "#/recent", "#/people", "#/people/groups", "#/tags", "#/projects", "#/views", "#/playlists"):
                with self.subTest(route=route, width=width):
                    self.open_list(route)
                    content = page.evaluate(_CONTENT)
                    self.assertEqual(content["width"], 1260)
                    self.assertLessEqual(abs(content["left"] - content["right"]), 12)
            for route, title in (("#/folders/" + ids["folder"], "Long folder"), ("#/people/groups/" + ids["group"], "Long group")):
                with self.subTest(route=route, width=width):
                    self.show(route, title)
                    page.wait_for_function(f"() => ({_CONTENT})().width === 1260")
            for route, title in (("#/works/" + ids["work_without_file"], "Long work 30"), ("#/graph", "Graph")):
                with self.subTest(route=route, width=width):
                    self.show(route, title)
                    page.wait_for_function(f"() => ({_CONTENT})().left < 40 && ({_CONTENT})().right < 40")

    def test_the_publisher_name_opens_from_the_header_with_the_keyboard(self):
        from playwright.sync_api import expect

        page = self.start()
        self.open_list("#/publishers")
        name = page.get_by_role("textbox", name="New publisher name")
        create = page.get_by_role("button", name="New publisher")
        expect(name).to_have_count(0)
        create.press("Enter")
        expect(name).to_be_focused()
        name.fill("Harbour Press")
        name.press("Enter")
        expect(page.locator(".publishers-page__name", has_text="Harbour Press")).to_be_visible()
        expect(name).to_have_value("")
        name.press("Escape")
        expect(name).to_have_count(0)
        expect(create).to_be_focused()


if __name__ == "__main__":
    unittest.main()
