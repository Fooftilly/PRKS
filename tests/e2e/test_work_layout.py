"""What stands beside a file: the Details button, the notes at a width that is short for both, and the layouts."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_library
from tests.e2e.harness import AppServer, PageCollector, require_chromium
from tests.e2e.pdf_readiness import _wait_pdf_viewer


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


_NOTE_EDITOR = "() => prksGetFocusedTabContext()?.getResource('workNotes')?.editor?.codemirror"


class WorkLayoutTests(unittest.TestCase):
    """Issues #2175, #2176 and #2193."""

    def start(self, width=1440, height=900):
        self.server = AppServer(seed_fn=seed_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        assert _BROWSER is not None
        context = _BROWSER.new_context(viewport={"width": width, "height": height}, service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        self.addCleanup(PageCollector(page, self.server.origin).assert_clean)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        self.page = page
        self.panel = page.locator("#right-panel")
        self.button = page.get_by_role("button", name="Details panel")
        self.layouts = page.get_by_role("group", name="Layout of the file")
        self.editor = page.locator(".work-notes-pane .cm-editor")
        self.open("work_a", WORK_A_TITLE)
        return page

    def open(self, work, title):
        self.page.wait_for_function("() => typeof prksNavigate === 'function'")
        self.page.evaluate("id => { prksNavigate('#/works/' + id); }", self.server.ids[work])
        self.page.wait_for_function("t => document.body.innerText.includes(t)", arg=title)
        _wait_pdf_viewer(self.page)
        self.page.wait_for_function(_NOTE_EDITOR)

    def reload(self):
        self.page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(self.page)
        self.page.wait_for_function(_NOTE_EDITOR)

    def expect_layout(self, name):
        from playwright.sync_api import expect

        expect(self.layouts.locator('[aria-pressed="true"]')).to_have_text([name] if name else [])

    def test_the_details_button_closes_the_panel_on_every_page_and_keeps_an_edit(self):
        from playwright.sync_api import expect

        page = self.start()
        expect(self.button).to_have_attribute("aria-expanded", "true")
        self.panel.get_by_role("button", name="Edit metadata").click()
        title = self.panel.get_by_role("textbox", name="Title", exact=True)
        title.fill("A title that is not saved")
        self.button.press("Enter")
        expect(self.panel).to_be_hidden()
        expect(self.button).to_be_focused()
        expect(self.button).to_have_attribute("aria-expanded", "false")
        self.button.press("Enter")
        expect(title).to_have_value("A title that is not saved")
        title.fill(WORK_A_TITLE)
        self.panel.get_by_role("button", name="Close", exact=True).last.click()

        self.button.click()
        self.open("work_b", WORK_B_TITLE)
        expect(self.panel).to_be_hidden()
        page.evaluate("id => { prksNavigate('#/people/' + id); }", self.server.ids["person"])
        page.locator(".person-profile__summary").wait_for()
        expect(self.panel).to_be_hidden()
        page.reload(wait_until="domcontentloaded")
        page.locator(".person-profile__summary").wait_for()
        expect(self.panel).to_be_hidden()
        self.button.click()
        expect(self.panel).to_be_visible()

    def test_notes_stand_beside_the_pdf_where_only_details_took_the_room(self):
        from playwright.sync_api import expect

        for width, height in ((1280, 800), (1024, 768)):
            with self.subTest(width=width):
                page = self.start(width, height)
                pdf = page.locator('[data-prks-role="pdf-viewer"]').bounding_box()
                note = self.editor.bounding_box()
                assert pdf is not None and note is not None
                self.assertGreater(note["x"], pdf["x"] + pdf["width"])
                expect(self.panel).to_be_hidden()
                # A page without notes has the room.
                page.evaluate("id => { prksNavigate('#/people/' + id); }", self.server.ids["person"])
                expect(self.panel).to_be_visible()
                self.open("work_a", WORK_A_TITLE)
                expect(self.panel).to_be_hidden()
                # What the user opens stays open.
                self.button.click()
                expect(self.panel).to_be_visible()
                self.reload()
                expect(self.panel).to_be_visible()
                # What the user closes stays closed, also where the panel would open by itself.
                self.button.click()
                expect(self.panel).to_be_hidden()
                page.evaluate("id => { prksNavigate('#/people/' + id); }", self.server.ids["person"])
                page.locator(".person-profile__summary").wait_for()
                expect(self.panel).to_be_hidden()
                self.button.click()
                expect(self.panel).to_be_visible()
                self.open("work_a", WORK_A_TITLE)
                expect(self.panel).to_be_hidden()

    def test_f8_changes_the_layout_and_keeps_the_page_the_text_and_the_caret(self):
        from playwright.sync_api import expect

        page = self.start()
        self.expect_layout("Everything")
        number = page.get_by_role("textbox", name="Page number")
        number.fill("2")
        number.press("Enter")
        expect(number).to_have_value("2")
        page.evaluate(f"() => {{ const cm = ({_NOTE_EDITOR})(); cm.focus(); cm.setCursor({{ line: 0, ch: 7 }}); }}")
        page.keyboard.type("new ")
        page.keyboard.press("F8")
        self.expect_layout("Read")
        expect(self.editor).to_be_hidden()
        expect(self.panel).to_be_hidden()
        expect(page.get_by_role("region", name="PDF pages")).to_be_focused()
        expect(number).to_have_value("2")
        page.keyboard.press("F8")
        self.expect_layout("Read + notes")
        expect(self.editor).to_be_visible()
        expect(self.panel).to_be_hidden()
        self.assertEqual(page.evaluate(
            f"() => {{ const cm = ({_NOTE_EDITOR})(); return [cm.getLine(0), cm.getCursor().ch, cm.hasFocus()]; }}"),
            ["Initialnew  research notes.", 11, True])
        expect(number).to_have_value("2")
        page.keyboard.press("F8")
        self.expect_layout("Everything")
        expect(self.panel).to_be_visible()
        page.keyboard.press("Shift+F8")
        self.expect_layout("Read + notes")

        self.layouts.get_by_role("button", name="Read", exact=True).click()
        self.open("work_b", WORK_B_TITLE)
        self.expect_layout("Read")
        self.reload()
        self.expect_layout("Read")
        # The Notes control still works for one file, and the panel is there on other pages.
        page.locator('[data-prks-role="work-notes-collapse-btn"]').click()
        self.expect_layout("Read + notes")
        page.evaluate("id => { prksNavigate('#/people/' + id); }", self.server.ids["person"])
        expect(self.panel).to_be_visible()
        expect(self.layouts).to_have_count(0)
        self.open("work_a", WORK_A_TITLE)
        self.expect_layout("Read")

    def test_a_layout_reaches_a_file_that_waits_in_another_tab(self):
        page = self.start()
        page.evaluate("id => prksNavigate('#/works/' + id, { target: 'new-tab' })", self.server.ids["work_b"])
        page.wait_for_function("t => document.querySelector('.work-pdf-pane') && document.body.innerText.includes(t)", arg=WORK_B_TITLE)
        _wait_pdf_viewer(page)
        self.expect_layout("Everything")
        self.layouts.get_by_role("button", name="Read", exact=True).click()
        self.expect_layout("Read")
        page.get_by_role("tab", name=WORK_A_TITLE).click()
        self.expect_layout("Read")
        self.layouts.get_by_role("button", name="Read + notes").click()
        page.get_by_role("tab", name=WORK_B_TITLE).click()
        self.expect_layout("Read + notes")

    def test_the_details_button_is_the_newer_choice_after_a_layout(self):
        from playwright.sync_api import expect

        page = self.start()
        self.layouts.get_by_role("button", name="Read + notes").click()
        self.layouts.get_by_role("button", name="Everything").click()
        page.evaluate("id => { prksNavigate('#/people/' + id); }", self.server.ids["person"])
        page.locator(".person-profile__summary").wait_for()
        self.button.click()
        self.open("work_b", WORK_B_TITLE)
        expect(self.panel).to_be_hidden()

    def test_layouts_work_when_the_browser_refuses_to_store_them(self):
        from playwright.sync_api import expect

        page = self.start()
        page.evaluate("""() => {
            const refuse = () => { throw new DOMException('no storage', 'QuotaExceededError'); };
            Storage.prototype.setItem = refuse;
            Storage.prototype.removeItem = refuse;
        }""")
        self.layouts.get_by_role("button", name="Read", exact=True).click()
        self.expect_layout("Read")
        self.open("work_b", WORK_B_TITLE)
        self.expect_layout("Read")
        self.layouts.get_by_role("button", name="Read + notes").click()
        self.expect_layout("Read + notes")
        self.button.click()
        expect(self.panel).to_be_visible()

    def test_f8_does_not_reach_the_file_under_the_command_palette(self):
        page = self.start()
        page.keyboard.press("Control+k")
        page.locator(".prks-command-palette").wait_for()
        page.keyboard.press("F8")
        page.keyboard.press("Escape")
        page.locator(".prks-command-palette").wait_for(state="hidden")
        self.expect_layout("Everything")

    def test_in_split_view_the_layout_is_for_the_focused_pane(self):
        page = self.start()
        page.evaluate("id => prksNavigate('#/works/' + id, { target: 'tile' })", self.server.ids["work_b"])
        page.wait_for_function("() => document.querySelectorAll('.work-workspace').length === 2")
        page.locator(".prks-tile--main .prks-pdf-viewport").click()
        self.layouts.get_by_role("button", name="Read", exact=True).click()
        self.expect_layout("Read")
        self.assertEqual(page.locator(".prks-tile--main .work-workspace--notes-collapsed").count(), 1)
        self.assertEqual(page.locator(".work-workspace--notes-collapsed").count(), 1)

    def test_a_phone_starts_with_the_file_and_has_the_layouts_in_the_menu(self):
        from playwright.sync_api import expect

        page = self.start(390, 844)
        expect(self.editor).to_be_hidden()
        page.locator("#prks-workspace-tab-overflow").click()
        expect(page.get_by_role("menuitemradio", name="Read", exact=True)).to_be_checked()
        notes = page.get_by_role("menuitemradio", name="Read + notes")
        for _ in range(page.get_by_role("menu").locator("button").count()):
            page.keyboard.press("ArrowDown")
            if notes.evaluate("el => el === document.activeElement"):
                break
        expect(notes).to_be_focused()
        page.keyboard.press("Enter")
        expect(self.editor).to_be_visible()
        self.open("work_b", WORK_B_TITLE)
        expect(self.editor).to_be_hidden()


if __name__ == "__main__":
    unittest.main()
