"""The colors of the highlighter and what they mean (#2259)."""
from __future__ import annotations

import os
import unittest

from tests.e2e import test_app as app
from tests.e2e import test_offline as offline
from tests.e2e.fixtures import (
    IMPORTED_HIGHLIGHT_COMMENT,
    WORK_A_TITLE,
    WORK_B_TITLE,
    seed_imported_highlight_library,
    seed_library,
)
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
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


CLAIM, EVIDENCE, DEFINITION, QUESTION = "#ffcd45", "#86efac", "#93c5fd", "#f9a8d4"

_MARKS = """() => {
    const pdf = prksGetFocusedTabContext()?.getResource('pdf');
    return pdf?.viewer ? pdf.viewer.getAnnotations().map(({ raw }) => [raw.color, raw.custom?.prksMeaning || null]) : [];
}"""


class HighlightMeaningTests(unittest.TestCase):
    def _open(self, title=WORK_A_TITLE, seed_fn=seed_library, service_workers="block"):
        self.server = AppServer(seed_fn=seed_fn)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.work_id = self.server.ids["work_a" if title == WORK_A_TITLE else "work_b"]
        page, self.context, self.collector = open_app_page(
            _BROWSER, self.server.origin, service_workers=service_workers)
        self.addCleanup(self.context.close)
        if service_workers == "allow":
            offline._wait_sw_active(page)
        app._open_work_from_home(page, title)
        self._ready(page)
        return page

    def _ready(self, page):
        _wait_pdf_viewer(page)
        app._wait_pdf_annotation_durable(page)

    def _saved(self, page):
        """The reader takes no change while PRKS writes the file."""
        app._wait_pdf_annotation_ops_drained(page, self.work_id)
        app._wait_pdf_materialized(page, self.work_id)
        app._wait_pdf_annotation_durable(page)

    def _select(self, page, word):
        band = app._pdf_text_band_fractions(word, word)
        geo = app._pdf_selection_geometry(page, {**band, "fx0": band["fx0"] + 0.002, "fx1": band["fx1"] - 0.045})
        page.mouse.move(geo["ex"], geo["ey"])
        page.mouse.down()
        page.mouse.move(geo["sx"], geo["sy"], steps=12)
        page.mouse.up()
        page.locator(".prks-pdf-selection-popup").wait_for(state="visible")

    def _wait_marks(self, page, marks):
        page.wait_for_function(
            "([read, marks]) => JSON.stringify((%s)()) === JSON.stringify(marks)" % _MARKS, arg=["", marks]
        )

    def _wait_server(self, page, marks):
        wait_for_async(
            page,
            """async ([workId, marks]) => {
                const answer = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
                const held = (await answer.json()).items.map((it) => [it.color, it.custom?.prksMeaning || null]);
                return JSON.stringify(held.sort()) === JSON.stringify(marks.sort());
            }""",
            arg=[self.work_id, marks],
            message="the server never stored the meanings",
        )

    def _popup(self, page):
        popup = page.locator('[data-prks-role="pdf-annotation-popup"]')
        popup.wait_for(state="visible")
        return popup

    def test_a_color_marks_the_text_and_can_be_changed_undone_and_filtered(self):
        page = self._open()
        self._select(page, 0)
        colors = page.get_by_role("group", name="Highlight as")
        self.assertEqual(colors.get_by_role("button").all_inner_texts(), ["Claim", "Evidence", "Definition", "Question"])
        self.assertEqual(colors.locator("[aria-pressed=true]").inner_text(), "Claim")
        colors.get_by_role("button", name="Evidence").click()
        self._wait_marks(page, [[EVIDENCE, "evidence"]])
        self._wait_server(page, [[EVIDENCE, "evidence"]])
        self._saved(page)
        self.assertEqual([a["subject"] for a in app._managed_pdf_annotations(page, self.work_id)], ["Evidence"])

        popup = self._popup(page)
        self.assertTrue(popup.get_by_role("radio", name="Evidence").is_checked())
        popup.get_by_role("textbox").fill("Not saved yet")
        popup.get_by_text("Question", exact=True).click()
        self._wait_marks(page, [[QUESTION, "question"]])
        self._wait_server(page, [[QUESTION, "question"]])
        self.assertEqual(popup.get_by_role("textbox").input_value(), "Not saved yet")
        popup.get_by_role("textbox").fill("")
        self._saved(page)

        page.evaluate("() => %s.undo()" % app._FOCUSED_VIEWER)
        self._wait_marks(page, [[EVIDENCE, "evidence"]])
        self._wait_server(page, [[EVIDENCE, "evidence"]])
        page.wait_for_function(
            """() => document.querySelector('[data-prks-role="pdf-annotation-popup"] input:checked')?.value === 'evidence'"""
        )
        popup.get_by_text("No meaning", exact=True).click()
        self._wait_marks(page, [[EVIDENCE, None]])
        self._wait_server(page, [[EVIDENCE, None]])
        self._saved(page)
        self.assertEqual([a["subject"] for a in app._managed_pdf_annotations(page, self.work_id)], [""])
        # The color did not change, and still it is one step of undo.
        page.evaluate("() => %s.undo()" % app._FOCUSED_VIEWER)
        self._wait_marks(page, [[EVIDENCE, "evidence"]])
        self._wait_server(page, [[EVIDENCE, "evidence"]])
        self._saved(page)
        page.evaluate("() => %s.redo()" % app._FOCUSED_VIEWER)
        self._wait_marks(page, [[EVIDENCE, None]])
        self._wait_server(page, [[EVIDENCE, None]])
        self._saved(page)
        # A choice after an undo starts from what the highlight shows.
        page.evaluate("() => %s.undo()" % app._FOCUSED_VIEWER)
        self._wait_marks(page, [[EVIDENCE, "evidence"]])
        self._wait_server(page, [[EVIDENCE, "evidence"]])
        self._saved(page)
        popup.get_by_text("No meaning", exact=True).click()
        self._wait_marks(page, [[EVIDENCE, None]])
        self._wait_server(page, [[EVIDENCE, None]])
        self._saved(page)
        self.assertEqual([a["subject"] for a in app._managed_pdf_annotations(page, self.work_id)], [""])
        app._close_annotation_popup(page)

        # Highlight without a choice takes the color used last.
        self._select(page, 1)
        page.locator(".prks-pdf-selection-popup [aria-label='Highlight']").click()
        self._wait_marks(page, [[EVIDENCE, None], [EVIDENCE, "evidence"]])
        self._saved(page)
        app._close_annotation_popup(page)

        app._open_focused_pdf_annotation_drawer(page)
        app._wait_annotation_list_rendered(page, 2)
        only = page.get_by_role("group", name="Show highlights by meaning").get_by_role("button", name="Evidence, 1")
        only.click()
        rows = page.locator(".annotation-row")
        self.assertEqual(rows.count(), 1)
        self.assertEqual(rows.locator(".annotation-row__meaning").inner_text(), "Evidence")
        only.click()
        self.assertEqual(rows.count(), 2)

        page.reload(wait_until="domcontentloaded")
        self._ready(page)
        self._wait_marks(page, [[EVIDENCE, None], [EVIDENCE, "evidence"]])
        self.collector.assert_clean()

    def test_a_digit_marks_the_text_without_a_connection(self):
        page = self._open(service_workers="allow")
        # Without a stored copy of the file the reader takes no change offline.
        offline._wait_pdf_whole_file_cached(page, self.server.ids["pdf_path"])
        self._select(page, 0)
        self.context.set_offline(True)
        page.keyboard.press("3")
        self._wait_marks(page, [[DEFINITION, "definition"]])
        self.assertTrue(self._popup(page).get_by_role("radio", name="Definition").is_checked())
        app._close_annotation_popup(page)
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("1")
        self.assertEqual(page.evaluate(_MARKS), [[DEFINITION, "definition"]], "without a selection a digit does nothing")
        self.context.set_offline(False)
        self._wait_server(page, [[DEFINITION, "definition"]])

    def test_a_highlight_from_another_program_gets_a_meaning_only_from_the_user(self):
        page = self._open(WORK_B_TITLE, seed_imported_highlight_library)
        page.wait_for_function("() => (%s)().length === 1" % _MARKS)
        ((color, meaning),) = page.evaluate(_MARKS)
        self.assertIsNone(meaning)
        app._open_focused_pdf_annotation_drawer(page)
        app._wait_annotation_list_rendered(page, 1)
        self.assertEqual(page.get_by_role("group", name="Show highlights by meaning").count(), 0)
        page.locator(".annotation-row__edit-comment").click()
        popup = self._popup(page)
        self.assertTrue(popup.get_by_role("radio", name="No meaning").is_checked())
        self.assertNotEqual(color, CLAIM)
        popup.get_by_text("Claim", exact=True).click()
        self._wait_marks(page, [[CLAIM, "claim"]])
        self._wait_server(page, [[CLAIM, "claim"]])
        self.assertEqual(popup.get_by_role("textbox").input_value(), IMPORTED_HIGHLIGHT_COMMENT)
        self.collector.assert_clean()

    def test_an_owner_changes_the_colors_in_settings_and_the_reader_follows(self):
        page = self._open()
        page.evaluate("() => openModal('settings-modal')")
        page.get_by_role("tab", name="Reading & layout").click()
        section = page.locator("section", has=page.get_by_role("heading", name="Highlight colors"))
        with page.expect_response(lambda answer: answer.request.method == "PATCH" and answer.ok):
            section.get_by_role("textbox").first.fill("Thesis")
        section.get_by_role("button", name="Color and icon of Thesis").click()
        section.get_by_role("radio", name="Green (in use)").wait_for(state="attached")
        with page.expect_response(lambda answer: answer.request.method == "PATCH" and answer.ok):
            section.get_by_role("radio", name="Teal").check(force=True)
        with page.expect_response(lambda answer: answer.request.method == "PATCH" and answer.ok):
            section.get_by_role("button", name="Remove Question").click()
        section.get_by_role("status").get_by_text("“Question” is removed").wait_for()
        page.keyboard.press("Escape")
        self._select(page, 0)
        colors = page.get_by_role("group", name="Highlight as").get_by_role("button")
        self.assertEqual(colors.all_inner_texts(), ["Thesis", "Evidence", "Definition"])
        page.keyboard.press("1")
        self._wait_marks(page, [["#5eead4", "claim"]])
        self._saved(page)
        page.reload(wait_until="domcontentloaded")
        self._ready(page)
        self._wait_marks(page, [["#5eead4", "claim"]])
        self.assertTrue(page.evaluate("() => prksHighlightMeanings.read()[0].name === 'Thesis'"))
        self.collector.assert_clean()
