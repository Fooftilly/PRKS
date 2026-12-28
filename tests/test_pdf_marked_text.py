"""The text under the marks of a PDF (``backend/pdf/pdf_marked_text.py``), read in a restricted child."""

import os
import tempfile
import unittest
from typing import Any
from unittest import mock

import pymupdf

from backend.pdf import pdf_marked_text
from backend.pdf.pdf_marked_text import MAX_TEXT_CHARS, boxes_of, join_lines, marked_texts_bounded, storable
from backend.pdf.pdf_text import PDFTextExtractionError, PDFTextExtractorBusy, PDFTextExtractorUnavailable
from backend.runtime import restricted_process

FIRST_LINE = (70.0, 90.0, 300.0, 104.0)
SECOND_LINE = (70.0, 110.0, 300.0, 124.0)


def _child(status: str, result: Any = None):
    return mock.patch.object(pdf_marked_text.restricted_process, "run",
                             return_value=restricted_process.Outcome(status, result or {}))


class MarkedTextTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.path = os.path.join(scratch.name, "a.pdf")

    def pdf(self, *lines: str, crop: Any = None, rotation: int = 0) -> str:
        doc = pymupdf.open()
        page = doc.new_page(width=600, height=800)
        for at, line in enumerate(lines):
            page.insert_text((72, 100 + 20 * at), line)
        if crop is not None:
            page.set_cropbox(pymupdf.Rect(crop))
        page.set_rotation(rotation)
        doc.save(self.path)
        doc.close()
        return self.path

    def test_only_the_characters_under_the_rectangles_are_read(self) -> None:
        path = self.pdf("Nothing else counts here", "The second line")
        self.assertEqual(marked_texts_bounded(path, [
            (0, [SECOND_LINE]), (0, [FIRST_LINE, SECOND_LINE]), (0, [(70, 90, 112, 104)]), (0, [(400, 400, 500, 500)]),
            (7, [FIRST_LINE]),
        ]), ["The second line", "Nothing else counts here The second line", "Nothing", "", ""])

    def test_rectangles_are_measured_from_the_crop_box_before_the_page_is_turned(self) -> None:
        for rotation in (0, 90, 180, 270):
            with self.subTest(rotation=rotation):
                path = self.pdf("Cropped and turned", crop=(50, 60, 500, 700), rotation=rotation)
                self.assertEqual(marked_texts_bounded(path, [(0, [(20, 30, 250, 44)])]), ["Cropped and turned"])

    def test_a_page_without_text_gives_none(self) -> None:
        self.assertEqual(marked_texts_bounded(self.pdf(), [(0, [FIRST_LINE])]), [""])

    def test_a_page_that_cannot_be_read_does_not_cost_the_others(self) -> None:
        doc = pymupdf.open()
        for text in ("Good page", "Bad page"):
            doc.new_page(width=600, height=800).insert_text((72, 100), text)
        doc.save(self.path)
        doc.close()
        load = pymupdf.Document.load_page
        with mock.patch.object(pymupdf.Document, "load_page", lambda doc, at: load(doc, at) if at == 0 else 1 / 0):
            found = pdf_marked_text._marked_texts(self.path, [(1, [FIRST_LINE]), (0, [FIRST_LINE])])
        self.assertEqual(found, [None, "Good page"])

    def test_a_file_that_is_no_pdf_is_a_failure_of_that_file(self) -> None:
        with open(self.path, "wb") as handle:
            handle.write(b"not a pdf")
        with self.assertRaises(PDFTextExtractionError):
            marked_texts_bounded(self.path, [(0, [FIRST_LINE])])

    def test_a_child_that_gives_no_usable_answer_is_never_an_empty_text(self) -> None:
        marks = [(0, [FIRST_LINE])]
        for status, result, reason in (("timeout", None, "extraction_timeout"), ("crashed", None, "extractor_crashed"),
                                       ("ok", {"texts": []}, "extractor_crashed"), ("ok", {"texts": [5]}, "extractor_crashed"),
                                       ("ok", {"error": "FzErrorFormat"}, "FzErrorFormat"),
                                       ("ok", {"error": "words of the\nfile"}, "extractor_crashed"),
                                       ("ok", {"texts": ["x" * (MAX_TEXT_CHARS + 1)]}, "extractor_crashed")):
            with self.subTest(status=status, result=str(result)[:20]), _child(status, result):
                with self.assertRaises(PDFTextExtractionError) as caught:
                    marked_texts_bounded("a.pdf", marks)
                self.assertEqual(caught.exception.reason, reason)
        for status, result in (("unconfined", None), ("ok", {"unavailable": True})):
            with self.subTest(status=status), _child(status, result), self.assertRaises(PDFTextExtractorUnavailable):
                marked_texts_bounded("a.pdf", marks)
        with mock.patch.object(pdf_marked_text.restricted_process, "run", side_effect=restricted_process.ChildBusy()):
            with self.assertRaises(PDFTextExtractorBusy):
                marked_texts_bounded("a.pdf", marks)


class JoinTests(unittest.TestCase):
    def test_lines_become_one_text(self) -> None:
        self.assertEqual(join_lines(["  explaining ", "", "the functions"]), "explaining the functions")

    def test_a_divided_word_is_put_together(self) -> None:
        for hyphen in ("-", "\u2010", "\u00ad"):
            with self.subTest(hyphen=hyphen):
                self.assertEqual(join_lines([f"the expe{hyphen}", "rience of red"]), "the experience of red")

    def test_a_hyphen_of_the_word_itself_stays(self) -> None:
        self.assertEqual(join_lines(["a well-", "known case"], "It is well-known that\na well-\nknown case"),
                         "a well-known case")
        self.assertEqual(join_lines(["the Anglo-", "American view"]), "the Anglo-American view")

    def test_a_dash_between_words_is_no_divided_word(self) -> None:
        self.assertEqual(join_lines(["the pages 4 -", "at least"]), "the pages 4 - at least")

    def test_a_long_text_is_cut_and_shows_it(self) -> None:
        cut = storable("a" * (MAX_TEXT_CHARS + 5))
        self.assertEqual((len(cut), cut[-2:]), (MAX_TEXT_CHARS, "a…"))

    def test_what_the_database_cannot_hold_is_left_out(self) -> None:
        self.assertEqual(storable("a\x00b\ud800c\x07"), "abc")

    def test_a_rectangle_without_a_size_is_left_out(self) -> None:
        good = {"origin": {"x": 1, "y": 2}, "size": {"width": 3, "height": 4}}
        self.assertEqual(boxes_of([good, {"origin": {"x": 1}}, {**good, "size": {"width": 0, "height": 4}}, None]),
                         [(1, 2, 4, 6)])
        self.assertIsNone(boxes_of("no"))


if __name__ == "__main__":
    unittest.main()
