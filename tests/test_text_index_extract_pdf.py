"""``extract_pdf``: linear page bookkeeping (#100) and the truncated flag (#1041).

These tests drive ``extract_pdf`` against a synthetic ``pymupdf`` module, so
they can count how often each page string is measured and which pages are read.
"""

import sys
import types
import unittest
from typing import Callable, Iterator, List, Optional, Sequence
from unittest.mock import patch

from backend.runtime.log_safety import safe_error_type
from backend.pdf.pdf_text import (
    PDFTextExtraction,
    PDFTextExtractionError,
    PDFTextExtractorUnavailable,
    extract_pdf,
)


class _CountingStr(str):
    """A page string that records every ``len()`` (and truthiness) probe."""

    calls: int

    def __new__(cls, value: str) -> "_CountingStr":
        obj = super().__new__(cls, value)
        obj.calls = 0
        return obj

    def __len__(self) -> int:
        self.calls += 1
        return super().__len__()


class _FakePage:
    def __init__(self, text: Optional[str], on_get_text: Optional[Callable[[], None]] = None):
        self._text = text
        self._on_get_text = on_get_text
        self.get_text_calls: List[str] = []

    def get_text(self, kind: str) -> Optional[str]:
        self.get_text_calls.append(kind)
        if self._on_get_text is not None:
            self._on_get_text()
        return self._text


class _FakeDoc:
    def __init__(self, pages: Sequence[_FakePage]):
        self._pages = list(pages)
        self.pages_yielded = 0

    def __enter__(self) -> "_FakeDoc":
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def __len__(self) -> int:
        return len(self._pages)

    def load_page(self, index: int) -> _FakePage:
        self.pages_yielded += 1
        return self._pages[index]


def _fake_pymupdf(doc: _FakeDoc) -> types.ModuleType:
    module = types.ModuleType("pymupdf")
    setattr(module, "open", lambda _path: doc)
    return module


def _run(page_texts: Sequence[Optional[str]], max_chars: int):
    pages = [_FakePage(t) for t in page_texts]
    doc = _FakeDoc(pages)
    with patch.dict(sys.modules, {"pymupdf": _fake_pymupdf(doc)}):
        result = extract_pdf("synthetic.pdf", max_chars=max_chars)
    return result, doc, pages


class ExtractPdfLinearBookkeepingTests(unittest.TestCase):
    def test_each_page_is_measured_a_constant_number_of_times(self):
        page_count = 400
        texts = [_CountingStr("x") for _ in range(page_count)]
        result, doc, _pages = _run(texts, max_chars=10**9)

        self.assertEqual(doc.pages_yielded, page_count)
        self.assertEqual(len(result.text), 2 * page_count - 1)
        # The old ``sum(len(p) for p in parts)`` measured page i on every later
        # iteration (page 0 would be measured page_count times; ~n^2/2 total).
        # A running counter measures each page O(1) times (len + truthiness).
        per_page = [t.calls for t in texts]
        self.assertLessEqual(max(per_page), 2, per_page[:5])
        self.assertLessEqual(sum(per_page), 2 * page_count)

    def test_stops_iterating_once_limit_reached(self):
        texts = ["abc"] * 10
        result, doc, pages = _run(texts, max_chars=7)
        # 3 + 3 = 6 < 7, 9 >= 7 → stop after the third page.
        self.assertEqual(doc.pages_yielded, 3)
        self.assertEqual([p.get_text_calls for p in pages[:3]], [["text"]] * 3)
        self.assertEqual(pages[3].get_text_calls, [])
        self.assertEqual(result, PDFTextExtraction(text="abc\nabc", empty=False, truncated=True, pages=10))


class ExtractPdfResultTests(unittest.TestCase):
    def extract(self, texts: Sequence[Optional[str]], max_chars: int) -> PDFTextExtraction:
        return _run(texts, max_chars)[0]

    def test_empty_document(self):
        self.assertEqual(self.extract([], 10), PDFTextExtraction("", True, False, 0))

    def test_pages_below_the_limit(self):
        self.assertEqual(self.extract(["hello"], 10), PDFTextExtraction("hello", False, False, 1))
        self.assertEqual(self.extract(["ab", "cd", "ef"], 10), PDFTextExtraction("ab\ncd\nef", False, False, 3))

    def test_a_page_at_the_limit_with_pages_left_is_truncated(self):
        self.assertEqual(self.extract(["abcde", "zzz"], 5), PDFTextExtraction("abcde", False, True, 2))

    def test_a_last_page_ending_at_the_limit_is_complete(self):
        self.assertEqual(self.extract(["abcde"], 5), PDFTextExtraction("abcde", False, False, 1))
        self.assertEqual(self.extract(["ab", "cde"], 5), PDFTextExtraction("ab\ncd", False, True, 2))

    def test_a_blank_prefix_with_pages_left_is_empty_and_truncated(self):
        self.assertEqual(self.extract(["     ", "text"], 5), PDFTextExtraction("", True, True, 2))
        self.assertEqual(self.extract(["     "], 5), PDFTextExtraction("", True, False, 1))

    def test_the_limit_reached_by_page_text_with_separators_past_it(self):
        # Page text sums to exactly 6 (stop); the separators push the join to 7.
        self.assertEqual(self.extract(["abc", "def", "never"], 6), PDFTextExtraction("abc\nde", False, True, 3))

    def test_the_limit_exceeded_on_a_later_page(self):
        self.assertEqual(self.extract(["ab", "cd", "efghij", "never"], 7), PDFTextExtraction("ab\ncd\ne", False, True, 4))

    def test_separators_do_not_count_toward_the_stop(self):
        # The join exceeds max_chars long before page text does; all pages are
        # still read because only page characters drive the stop check.
        texts = ["a"] * 6
        result, doc, _pages = _run(texts, max_chars=6)
        self.assertEqual(doc.pages_yielded, 6)
        self.assertEqual(result, PDFTextExtraction("a\na\na\n", False, True, 6))

    def test_many_short_pages(self):
        texts = ["p%d" % i for i in range(500)]
        self.assertEqual(self.extract(texts, 10**6), PDFTextExtraction("\n".join(texts), False, False, len(texts)))
        self.assertEqual(self.extract(texts, 777), PDFTextExtraction("\n".join(texts)[:777], False, True, len(texts)))

    def test_empty_and_none_pages(self):
        texts: List[Optional[str]] = [None, ""] * 200
        self.assertEqual(self.extract(texts, 5), PDFTextExtraction("", True, False, len(texts)))
        self.assertEqual(self.extract(texts + ["tail"], 5), PDFTextExtraction("", True, True, len(texts + ["tail"])))

    def test_whitespace_only_text_is_empty(self):
        self.assertEqual(self.extract([" ", "\n", "\t"], 100), PDFTextExtraction("", True, False, 3))


class ExtractPdfErrorMappingTests(unittest.TestCase):
    def test_unavailable_when_pymupdf_import_fails(self):
        with patch.dict(sys.modules, {"pymupdf": None}):
            with self.assertRaises(PDFTextExtractorUnavailable):
                extract_pdf("synthetic.pdf")

    def test_page_error_maps_to_extraction_error(self):
        def boom() -> None:
            raise ValueError("private detail")

        doc = _FakeDoc([_FakePage("ok"), _FakePage("x", on_get_text=boom)])
        with patch.dict(sys.modules, {"pymupdf": _fake_pymupdf(doc)}):
            with self.assertRaises(PDFTextExtractionError) as ctx:
                extract_pdf("synthetic.pdf")
        self.assertEqual(ctx.exception.reason, safe_error_type(ValueError("x")))

    def test_a_damaged_page_past_the_cap_is_never_loaded(self):
        class DamagedTail(_FakeDoc):
            def load_page(self, index: int) -> _FakePage:
                if index >= 2:
                    raise ValueError("damaged page")
                return super().load_page(index)

        doc = DamagedTail([_FakePage("abc"), _FakePage("def"), _FakePage("never")])
        with patch.dict(sys.modules, {"pymupdf": _fake_pymupdf(doc)}):
            result = extract_pdf("synthetic.pdf", max_chars=6)
        self.assertEqual(result, PDFTextExtraction("abc\nde", False, True, 3))


if __name__ == "__main__":
    unittest.main()
