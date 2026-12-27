"""Focus, headings, tree keys and forced colours over whole pages."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import (
    FOLDER_CHILD_TITLE,
    FOLDER_PARENT_TITLE,
    FOLDER_UNVISITED_TITLE,
    WORK_A_TITLE,
    seed_folders_library,
)
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


# How far the outline of the focused control reaches past the first parent that clips it.
_CLIPPED_OUTLINE = """() => {
    const el = document.activeElement;
    // The editor keeps its caret in a hidden text field, and the caret shows the place.
    if (!el || el === document.body || el.matches('iframe, .CodeMirror textarea')) return null;
    let ring = el;
    for (let up = 0; ring && up < 4 && getComputedStyle(ring).outlineStyle === 'none'; up++) ring = ring.parentElement;
    const name = el.tagName.toLowerCase() + '#' + el.id + '.' + el.className;
    const style = getComputedStyle(ring || el);
    if (style.outlineStyle === 'none') return name + ' has no outline';
    const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    const box = ring.getBoundingClientRect();
    if (box.right < 0 || box.left > innerWidth) return name + ' is outside the window';
    for (let clip = ring.parentElement; clip && clip !== document.body; clip = clip.parentElement) {
        const parent = getComputedStyle(clip);
        if (parent.overflowX !== 'visible' || parent.overflowY !== 'visible') {
            const edge = clip.getBoundingClientRect();
            const room = parseFloat(parent.overflowClipMargin) || 0;
            const past = Math.max(
                edge.left - room - box.left + reach, box.right + reach - edge.right - room,
                edge.top - room - box.top + reach, box.bottom + reach - edge.bottom - room);
            if (past > 1) return name + ' is cut by ' + past.toFixed(1) + 'px';
        }
        if (parent.position === 'fixed') break;
    }
    return null;
}"""


def _seed(storage_root: str) -> dict:
    from backend.storage.config import StorageConfig
    from tests import people_fixtures
    from tests.acting_context import current_context
    from tests.e2e.fixtures import open_library

    ids = seed_folders_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))
    ids["person_without_biography"] = people_fixtures.add_person(
        db.database, current_context(), "Only", "References", link_wikipedia="https://example.com/wiki/only")
    return ids


_BROWSER_COLOURED_LINKS = """links => links.filter(link => link.checkVisibility()
    && ['rgb(0, 0, 238)', 'rgb(158, 158, 255)'].includes(getComputedStyle(link).color)).map(link => link.outerHTML)"""


class KeyboardNavigationTests(unittest.TestCase):
    def start(self, width=1440, height=900):
        server = AppServer(seed_fn=_seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, browser_context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(browser_context.close)
        self.addCleanup(collector.assert_clean)
        page.set_viewport_size({"width": width, "height": height})
        return server.ids, page

    def open(self, page, hash_, heading):
        page.evaluate("hash => { prksNavigate(hash); }", hash_)
        page.locator("#page-content h1", has_text=heading).first.wait_for(state="attached")

    def test_the_focus_follows_a_page_and_returns_to_the_opened_entry(self):
        from playwright.sync_api import expect

        ids, page = self.start()
        main = page.locator("#main-content")
        self.open(page, "#/folders/" + ids["folder_parent"], FOLDER_PARENT_TITLE)
        work = main.locator("a.work-card__link[href='#/works/%s']" % ids["work_a"])
        work.focus()
        page.keyboard.press("Enter")
        title = main.locator("h1", has_text=WORK_A_TITLE)
        expect(title).to_be_focused()
        page.go_back()
        expect(work).to_be_focused()
        expect(work).to_be_in_viewport()

        child = main.locator("a[data-tree-row='%s']" % ids["folder_child"])
        parent = main.locator("a[data-tree-row='%s']" % ids["folder_parent"])
        if parent.get_attribute("aria-expanded") != "true":
            page.locator("#main-content .prks-folder-tree__toggle").first.click()
        child.click()
        heading = main.locator("h1", has_text=FOLDER_CHILD_TITLE)
        expect(heading).to_be_focused()
        self.assertFalse(heading.evaluate("el => el.matches(':focus-visible')"), "a click shows no outline")

        # The folder tree and the list of subfolders both link to this folder.
        self.open(page, "#/folders/" + ids["folder_parent"], FOLDER_PARENT_TITLE)
        subfolder = main.locator(".prks-folder-tree--detail-subfolders a[href='#/folders/%s']" % ids["folder_child"])
        subfolder.click()
        expect(heading).to_be_focused()
        page.go_back()
        expect(subfolder).to_be_focused()

        self.open(page, "#/people", "People")
        person = main.locator("a[href='#/people/%s']" % ids["person"]).first
        person.click()
        main.locator("[data-prks-person-detail-view] .prks-nav-back").click()
        expect(person).to_be_focused()

        # A search in the page is not a new page.
        self.open(page, "#/search?q=work", "Search")
        query = page.locator("#search-q-input")
        query.fill("research")
        query.press("Enter")
        page.wait_for_function("() => location.hash.includes('research')")
        expect(query).to_be_focused()

    def test_the_focus_stays_in_the_pane_that_opened_a_page(self):
        from playwright.sync_api import expect

        ids, page = self.start(width=1500)
        self.open(page, "#/folders/" + ids["folder_unvisited"], FOLDER_UNVISITED_TITLE)
        page.evaluate("hash => { prksNavigate(hash, { target: 'tile' }); }", "#/folders/" + ids["folder_parent"])
        side = page.locator(".prks-tile--secondary")
        side.locator("h1", has_text=FOLDER_PARENT_TITLE).wait_for()
        self.assertEqual(page.locator("#page-content h1:visible").count(), 2)
        child = side.locator(".prks-folder-tree--detail-subfolders a").first
        child.focus()
        page.keyboard.press("Enter")
        expect(side.locator("h1", has_text=FOLDER_CHILD_TITLE)).to_be_focused()
        expect(page.locator(".prks-tile--main h1")).to_have_text(FOLDER_UNVISITED_TITLE)

    def test_every_page_has_one_title_no_skipped_heading_level_and_no_unstyled_link(self):
        ids, page = self.start()
        pages = {
            "#/folders": "Folder Library",
            "#/folders/" + ids["folder_parent"]: FOLDER_PARENT_TITLE,
            "#/works/" + ids["work_a"]: WORK_A_TITLE,
            "#/people": "People",
            "#/people/" + ids["person"]: "",
            "#/people/" + ids["person_without_biography"]: "Only References",
            "#/recent": "Recent",
            "#/types/book": "Files",
            "#/progress?status=In%20Progress": "In Progress",
            "#/playlists": "Playlists",
            "#/projects": "Research Projects",
            "#/concepts": "Concepts",
            "#/positions": "Positions",
            "#/arguments": "Arguments",
            "#/graph": "Graph",
            "#/tags": "tags",
            "#/publishers": "Publishers",
            "#/views": "Saved Views",
            "#/search?q=work": "Search",
            "#/processing-files": "Files for Processing",
        }
        for hash_, heading in pages.items():
            with self.subTest(hash_):
                self.open(page, hash_, heading)
                levels = page.locator("#main-content :is(h1, h2, h3, h4, h5, h6)").evaluate_all(
                    "all => all.map(h => Number(h.tagName[1]))")
                self.assertEqual((levels[0], levels.count(1)), (1, 1), levels)
                self.assertTrue(all(after - before <= 1 for before, after in zip(levels, levels[1:])), levels)
                self.assertEqual(page.locator("a[href]").evaluate_all(_BROWSER_COLOURED_LINKS), [])
        self.assertEqual(page.locator("#page-content").evaluate("el => el.ownerDocument.querySelectorAll('h1').length"), 1)

    def test_every_control_shows_its_whole_focus_outline(self):
        ids, page = self.start()
        pages = [
            ("#/folders", "Folder Library"),
            ("#/folders/" + ids["folder_parent"], FOLDER_PARENT_TITLE),
            ("#/people", "People"),
            ("#/works/" + ids["work_a"], WORK_A_TITLE),
        ]
        for size in ({"width": 1440, "height": 900}, {"width": 390, "height": 844}):
            page.set_viewport_size(size)
            if size["width"] < 900:
                page.locator("#sidebar").wait_for(state="hidden")
            for hash_, heading in pages:
                with self.subTest(page=hash_, **size):
                    self.open(page, hash_, heading)
                    if hash_.startswith("#/works/"):
                        page.locator(".CodeMirror").wait_for(state="attached")
                    page.locator("#main-content").get_by_role("heading", level=1).evaluate(
                        "el => { el.tabIndex = -1; el.focus(); }")
                    found = []
                    for _ in range(25):
                        page.keyboard.press("Tab")
                        problem = page.evaluate(_CLIPPED_OUTLINE)
                        if problem:
                            found.append(problem)
                    self.assertEqual(found, [])

    def test_the_folder_tree_is_one_tab_stop_with_arrow_keys(self):
        from playwright.sync_api import expect

        ids, page = self.start()
        for hash_, heading in (("#/folders", "Folder Library"), ("#/folders/" + ids["folder_unvisited"], FOLDER_UNVISITED_TITLE)):
            with self.subTest(hash_):
                self.open(page, hash_, heading)
                tree = page.locator("#main-content").get_by_role("tree")
                rows = tree.get_by_role("treeitem")
                parent = tree.locator("[data-tree-row='%s']" % ids["folder_parent"])
                child = tree.locator("[data-tree-row='%s']" % ids["folder_child"])
                parent.focus()
                if parent.get_attribute("aria-expanded") == "true":
                    page.keyboard.press("ArrowLeft")
                expect(parent).to_have_attribute("aria-expanded", "false")
                page.keyboard.press("ArrowRight")
                expect(parent).to_have_attribute("aria-expanded", "true")
                page.keyboard.press("ArrowRight")
                expect(child).to_be_focused()
                self.assertEqual(child.get_attribute("aria-level"), "2")
                page.keyboard.press("ArrowLeft")
                expect(parent).to_be_focused()
                page.keyboard.press("End")
                expect(rows.last).to_be_focused()
                page.keyboard.press("Home")
                expect(rows.first).to_be_focused()
                page.keyboard.press("Shift+Tab")
                self.assertFalse(tree.evaluate("el => el.contains(document.activeElement)"))
                page.keyboard.press("Tab")
                expect(rows.first).to_be_focused()
                page.keyboard.press("Tab")
                self.assertFalse(tree.evaluate("el => el.contains(document.activeElement)"))
                child.focus()
                page.keyboard.press("Enter")
                expect(page.locator("#main-content h1", has_text=FOLDER_CHILD_TITLE)).to_be_focused()

    def test_forced_colours_fill_the_selected_items(self):
        ids, page = self.start()
        page.emulate_media(forced_colors="active")
        fill = """el => {
            const probe = document.createElement('i');
            probe.style.cssText = 'forced-color-adjust:none;background:Highlight';
            document.body.append(probe);
            const wanted = getComputedStyle(probe).backgroundColor;
            probe.remove();
            // A colour can still be in transition.
            return Promise.all(el.getAnimations().map(a => a.finished)).then(() => getComputedStyle(el).backgroundColor === wanted);
        }"""
        self.open(page, "#/folders/" + ids["folder_parent"], FOLDER_PARENT_TITLE)
        page.locator("#main-content .work-browse-mode").wait_for()
        for selected, other in (
            ("#sidebar a[aria-current]", "#sidebar a:not([aria-current])"),
            (".prks-folder-tree__link[aria-current]", ".prks-folder-tree__link:not([aria-current])"),
            (".prks-workspace-tab [aria-selected='true']", "#prks-workspace-new-tab"),
            (".work-browse-mode [aria-checked='true']", ".work-browse-mode [aria-checked='false']"),
        ):
            with self.subTest(selected):
                self.assertTrue(page.locator(selected).first.evaluate(fill))
                self.assertFalse(page.locator(other).first.evaluate(fill))
        self.open(page, "#/works/" + ids["work_a"], WORK_A_TITLE)
        tool = page.locator(".prks-pdf-toolbar button[aria-pressed='true']").first
        tool.wait_for()
        self.assertTrue(tool.evaluate(fill))
        tool.focus()
        page.keyboard.press("Shift+Tab")
        page.keyboard.press("Tab")
        ring = tool.evaluate("el => { const s = getComputedStyle(el); return [s.outlineStyle, s.outlineColor !== s.backgroundColor]; }")
        self.assertEqual(ring, ["solid", True])


if __name__ == "__main__":
    unittest.main()
