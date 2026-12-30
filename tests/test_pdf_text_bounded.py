"""Time-bounded PDF text extraction in a child process (#1321).

``extract_pdf_bounded`` runs ``extract_pdf`` in ``python -m backend.pdf.pdf_text``
as a restricted child and kills it after a timeout. A timeout or a child that leaves no result is a
per-PDF ``PDFTextExtractionError``, never an empty document; a child without
PyMuPDF, or a host that cannot confine it, is ``PDFTextExtractorUnavailable``
so the job is retried.
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from typing import Any
from unittest import mock

from backend.pdf import pdf_text
from backend.runtime import restricted_process
from backend.pdf.pdf_text import (
    PDFTextExtractionError,
    PDFTextExtractorUnavailable,
    extract_pdf_bounded,
    same_pages_bounded,
)

try:
    import pymupdf  # noqa: F401

    HAVE_PYMUPDF = True
except ImportError:  # pragma: no cover - CI installs it
    HAVE_PYMUPDF = False


def _child(status: str, result: Any = None):
    """A stand-in for ``restricted_process.run`` that ends with ``status`` and ``result``."""
    return mock.patch.object(pdf_text.restricted_process, "run",
                             return_value=restricted_process.Outcome(status, result or {}))


class BoundedExtractionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.pdf = os.path.join(self.scratch.name, "a.pdf")
        with open(self.pdf, "wb") as handle:
            handle.write(b"%PDF-1.4 placeholder")

    def reason(self, **kwargs: Any) -> str:
        with self.assertRaises(PDFTextExtractionError) as caught:
            extract_pdf_bounded(self.pdf, **kwargs)
        return caught.exception.reason

    def test_a_child_past_the_timeout_is_killed_and_failed(self) -> None:
        # A real child: starting Python alone takes longer than this bound.
        self.assertEqual(self.reason(timeout=0.001), "extraction_timeout")

    def test_the_child_reads_only_the_pdf_within_the_timeout(self) -> None:
        with _child("ok", {"text": "x", "empty": False, "truncated": False, "pages": 1}) as run:
            extract_pdf_bounded(self.pdf, max_chars=7)
        self.assertEqual(run.call_args.args, ("backend.pdf.pdf_text", ["extract", self.pdf, "7"]))
        self.assertEqual(run.call_args.kwargs["reads"], [self.pdf])
        self.assertEqual(run.call_args.kwargs["limits"].seconds, pdf_text.EXTRACT_TIMEOUT_SECONDS)

    def test_a_child_that_leaves_no_result_is_failed_not_empty(self) -> None:
        with _child("crashed"):
            self.assertEqual(self.reason(), "extractor_crashed")

    def test_a_child_without_pymupdf_means_the_extractor_is_unavailable(self) -> None:
        with _child("ok", {"unavailable": True}), self.assertRaises(PDFTextExtractorUnavailable):
            extract_pdf_bounded(self.pdf)

    def test_a_host_that_cannot_confine_the_child_cannot_extract(self) -> None:
        with _child("unconfined"), self.assertRaises(PDFTextExtractorUnavailable):
            extract_pdf_bounded(self.pdf)

    def test_a_child_error_keeps_its_reason(self) -> None:
        with _child("ok", {"error": "FileDataError"}):
            self.assertEqual(self.reason(), "FileDataError")

    def test_a_malformed_result_is_a_crash_of_that_document(self) -> None:
        good = {"text": "words", "empty": False, "truncated": False, "pages": 1}
        for changed in ({"text": None}, {"text": ["words"]}, {"text": "\ud800"}, {"text": "a\x00b"},
                        {"text": "longer than the bound"}, {"empty": "no"}, {"truncated": 0},
                        {"pages": None}, {"pages": True}, {"pages": -1}, {"pages": 2**31},
                        {"error": {"a": 1}}, {"error": "two\nlines"}):
            with self.subTest(changed=changed), _child("ok", good | changed):
                self.assertEqual(self.reason(max_chars=10), "extractor_crashed")
        with _child("ok", {}):
            self.assertEqual(self.reason(), "extractor_crashed")

    def test_annotation_names_that_are_not_strings_are_unknown(self) -> None:
        with _child("ok", {"names": ["a", ["b"]]}):
            self.assertIsNone(pdf_text.annotation_names_bounded(self.pdf, 30))

    def test_a_comparison_answers_false_when_the_host_cannot_confine(self) -> None:
        with _child("unconfined"):
            self.assertFalse(same_pages_bounded(self.pdf, self.pdf, 30))

    def test_names_nothing_read_are_unavailable_not_unknown(self) -> None:
        for status, result in (("unconfined", {}), ("ok", {"unavailable": True})):
            with self.subTest(status=status), _child(status, result), \
                    self.assertRaises(PDFTextExtractorUnavailable):
                pdf_text.annotation_names_bounded(self.pdf, 30)

    def test_no_free_child_is_busy_for_every_caller(self) -> None:
        busy = mock.patch.object(pdf_text.restricted_process, "run", side_effect=restricted_process.ChildBusy)
        with busy:
            for call in (lambda: extract_pdf_bounded(self.pdf),
                         lambda: pdf_text.annotation_names_bounded(self.pdf, 30),
                         lambda: same_pages_bounded(self.pdf, self.pdf, 30)):
                with self.subTest(call=call), self.assertRaises(pdf_text.PDFTextExtractorBusy):
                    call()


@unittest.skipUnless(HAVE_PYMUPDF, "PyMuPDF is not installed")
class BoundedExtractionRoundTripTests(unittest.TestCase):
    def setUp(self) -> None:
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)

    def write(self, name: str, data: bytes) -> str:
        path = os.path.join(self.scratch.name, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def test_the_child_returns_what_extract_pdf_returns(self) -> None:
        import pymupdf

        doc = pymupdf.open()
        doc.new_page().insert_text((72, 72), "bounded words")
        path = self.write("ok.pdf", doc.tobytes())
        doc.close()
        self.assertEqual(extract_pdf_bounded(path), pdf_text.extract_pdf(path))
        self.assertEqual(extract_pdf_bounded(path, max_chars=3).text, "bou")

    def pdf(self, name: str, pages: list[str]) -> str:
        import pymupdf

        doc = pymupdf.open()
        for text in pages:
            doc.new_page().insert_text((72, 72), text)
        path = self.write(name, doc.tobytes())
        doc.close()
        return path

    def test_the_page_comparison_needs_the_same_count_and_text(self) -> None:
        source = self.pdf("source.pdf", ["one", "two"])
        self.assertTrue(same_pages_bounded(source, self.pdf("same.pdf", ["one", "two"]), 30))
        self.assertFalse(same_pages_bounded(source, self.pdf("fewer.pdf", ["one"]), 30))
        self.assertFalse(same_pages_bounded(source, self.pdf("other.pdf", ["one", "too"]), 30))
        self.assertFalse(same_pages_bounded(source, self.write("bad.pdf", b"%PDF-1.4 junk"), 30))

    def drawn(self, name: str, *, drawing: bool = False, image: bool = False,
              annot: bool = False, link: bool = False, field: bool = False,
              outline: bool = False, attachment: bytes | bool = False, shift_objects: int = 0) -> str:
        """One page with the same text; optionally a red drawing, an image, a note or a link."""
        import pymupdf

        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text((72, 72), "same words")
        if drawing:
            page.draw_rect(pymupdf.Rect(100, 200, 400, 500), color=(1, 0, 0), fill=(1, 0, 0))
        if image:
            pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 8, 8), False)
            pixmap.clear_with(40)
            page.insert_image(pymupdf.Rect(100, 200, 300, 400), pixmap=pixmap)
        if annot:
            page.add_text_annot((300, 100), "a reader's note")
        for _ in range(shift_objects):
            doc.get_new_xref()  # later objects get other numbers
        if link:
            page.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(72, 60, 200, 80),
                              "uri": "https://example.invalid/"})
        if field:
            # A blank, borderless field: it renders nothing and has no text.
            widget = pymupdf.Widget()
            for attribute, value in (("field_name", "approval"),
                                     ("field_type", getattr(pymupdf, "PDF_WIDGET_TYPE_TEXT")),
                                     ("rect", pymupdf.Rect(300, 600, 500, 620)), ("border_width", 0)):
                setattr(widget, attribute, value)
            page.add_widget(widget)
        if outline:
            doc.set_toc([[1, "Chapter", 1]])
        if attachment:
            doc.embfile_add("data.csv", attachment if isinstance(attachment, bytes) else b"a,b\n1,2\n")
        path = self.write(name, doc.tobytes())
        doc.close()
        return path

    def test_equal_text_with_lost_visual_content_is_not_the_same_page(self) -> None:
        bare = self.drawn("bare.pdf")
        self.assertTrue(same_pages_bounded(bare, self.drawn("bare-again.pdf"), 30))
        for lost in ("drawing", "image", "annot", "link", "field", "outline", "attachment"):
            with self.subTest(lost=lost):
                full = self.drawn(f"{lost}.pdf", **{lost: True})
                self.assertEqual(pdf_text.extract_pdf(full).text.strip(), "same words")
                self.assertFalse(same_pages_bounded(full, bare, 30))

    def test_an_attachment_with_the_same_name_and_size_but_other_bytes_differs(self) -> None:
        first = self.drawn("bank-a.pdf", attachment=b"BANK=1234\n")
        second = self.drawn("bank-b.pdf", attachment=b"BANK=9999\n")
        self.assertTrue(same_pages_bounded(first, self.drawn("bank-a2.pdf", attachment=b"BANK=1234\n"), 30))
        self.assertFalse(same_pages_bounded(first, second, 30))

    def test_the_same_link_under_another_object_number_is_the_same_page(self) -> None:
        import pymupdf

        first = self.drawn("link-a.pdf", link=True)
        second = self.drawn("link-b.pdf", link=True, shift_objects=3)
        xrefs = []
        for path in (first, second):
            with pymupdf.open(path) as doc:
                xrefs.append(doc[0].get_links()[0]["xref"])
        self.assertNotEqual(xrefs[0], xrefs[1])
        self.assertTrue(same_pages_bounded(first, second, 30))

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf is not installed")
    def test_a_real_qpdf_linearization_of_links_and_notes_is_the_same_page(self) -> None:
        source = self.drawn("rich.pdf", drawing=True, image=True, annot=True, link=True, field=True,
                            outline=True, attachment=True)
        copy = source + ".lin"
        subprocess.run(["qpdf", "--linearize", source, copy], check=True)  # nosec B603 B607 - fixture
        self.assertTrue(same_pages_bounded(source, copy, 30))

    def test_a_scan_that_lost_its_image_is_not_the_same_page(self) -> None:
        import pymupdf

        def scan(name: str, shade: int) -> str:
            doc = pymupdf.open()
            pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 8, 8), False)
            pixmap.clear_with(shade)
            doc.new_page().insert_image(pymupdf.Rect(0, 0, 595, 842), pixmap=pixmap)
            path = self.write(name, doc.tobytes())
            doc.close()
            return path

        blank = self.write("blank.pdf", self.blank_pdf())
        self.assertTrue(pdf_text.extract_pdf(scan("scan.pdf", 30)).empty)
        self.assertFalse(same_pages_bounded(scan("scan.pdf", 30), blank, 30))

    def blank_pdf(self) -> bytes:
        import pymupdf

        doc = pymupdf.open()
        doc.new_page()
        data = doc.tobytes()
        doc.close()
        return data

    def test_a_page_comparison_past_its_bound_answers_false(self) -> None:
        source = self.pdf("source.pdf", ["one"])
        self.assertFalse(same_pages_bounded(source, source, 0.001))

    def test_an_unreadable_pdf_fails_with_the_child_reason(self) -> None:
        path = self.write("bad.pdf", b"%PDF-1.4 not a pdf")
        with self.assertRaises(PDFTextExtractionError) as caught:
            extract_pdf_bounded(path)
        self.assertNotIn(caught.exception.reason, ("extraction_timeout", "extractor_crashed"))

    def test_the_annotation_names_are_the_nm_entries_of_every_page(self) -> None:
        import pymupdf

        doc = pymupdf.open()
        for name in ("first", "second"):
            annot = doc.new_page().add_highlight_annot(pymupdf.Rect(10, 10, 90, 25))
            doc.xref_set_key(annot.xref, "NM", pymupdf.get_pdf_str(name))
        path = self.write("names.pdf", doc.tobytes())
        doc.close()
        self.assertEqual(pdf_text.annotation_names_bounded(path, 60), frozenset({"first", "second"}))

    def test_the_annotation_names_result_is_bounded(self) -> None:
        import pymupdf

        from backend.domain.annotations.rules import MAX_ANNOTATION_ID_CHARS

        self.assertEqual(pdf_text.MAX_ANNOTATION_NAME_CHARS, MAX_ANNOTATION_ID_CHARS)
        doc = pymupdf.open()
        page = doc.new_page()
        for index, name in enumerate(("a", "b", "x" * (MAX_ANNOTATION_ID_CHARS + 1))):
            annot = page.add_highlight_annot(pymupdf.Rect(10, 10 + 20 * index, 90, 25 + 20 * index))
            doc.xref_set_key(annot.xref, "NM", pymupdf.get_pdf_str(name))
        path = self.write("many.pdf", doc.tobytes())
        doc.close()
        self.assertEqual(pdf_text._annotation_names(path), ["a", "b"])
        with mock.patch.object(pdf_text, "MAX_ANNOTATION_NAMES_BYTES", 4), self.assertRaises(ValueError):
            pdf_text._annotation_names(path)

    def test_annotation_names_of_an_unreadable_or_slow_pdf_are_unknown(self) -> None:
        self.assertIsNone(pdf_text.annotation_names_bounded(self.write("bad.pdf", b"%PDF-1.4 not a pdf"), 60))
        self.assertIsNone(pdf_text.annotation_names_bounded(self.pdf("slow.pdf", ["one"]), 0.001))


if __name__ == "__main__":
    unittest.main()
