"""Linear [[label]] extraction from PDF bytes (ReDoS-safe)."""

from __future__ import annotations

import random
import unittest

from backend.pdf.pdf_byte_mentions import (
    iter_double_bracket_inners,
    iter_double_bracket_inners_chunked,
    iter_pdf_mentioned_labels_chunked,
    normalize_pdf_mentioned_label,
)


class PdfByteMentionsTests(unittest.TestCase):
    def test_extracts_simple_labels(self) -> None:
        data = b"hello [[Ada Lovelace]] and [[Curie]] end"
        self.assertEqual(
            list(iter_pdf_mentioned_labels_chunked([data])),
            ["Ada Lovelace", "Curie"],
        )

    def test_skips_nested_or_broken_brackets(self) -> None:
        data = b"[[a[[b]] [[ok]] [[x]y]]"
        self.assertEqual(list(iter_pdf_mentioned_labels_chunked([data])), ["ok"])

    def test_unclosed_open_is_ignored(self) -> None:
        data = b"[[" + (b"[[a" * 5000)
        self.assertEqual(list(iter_double_bracket_inners(data)), [])

    def test_oversized_inner_skipped(self) -> None:
        data = b"[[" + (b"a" * 500) + b"]] [[Bob]]"
        self.assertEqual(list(iter_pdf_mentioned_labels_chunked([data])), ["Bob"])

    def test_normalize_strips_and_filters(self) -> None:
        self.assertEqual(normalize_pdf_mentioned_label(b"  Ann-Marie  "), "Ann-Marie")
        self.assertEqual(normalize_pdf_mentioned_label(b"A@B#C"), "ABC")
        self.assertEqual(normalize_pdf_mentioned_label(b"   "), "")

    def test_custom_raw_byte_limit_is_inclusive(self) -> None:
        # The bound is on raw bytes, not decoded Unicode characters.
        payload = "é".encode("utf-8") * 100  # exactly 200 bytes
        data = b"[[" + payload + b"]] [[After]]"
        self.assertEqual(list(iter_double_bracket_inners(data)), [payload, b"After"])
        self.assertEqual(list(iter_pdf_mentioned_labels_chunked([data])), ["é" * 100, "After"])

        too_large = b"[[" + payload + b"x]] [[Next]]"
        self.assertEqual(list(iter_double_bracket_inners(too_large)), [b"Next"])

        limited = b"[[AB]] [[C]] [[]]"
        self.assertEqual(
            list(iter_double_bracket_inners(limited, max_inner=1)), [b"C", b""]
        )
        self.assertEqual(
            list(iter_double_bracket_inners(limited, max_inner=0)), [b""]
        )
        self.assertEqual(
            list(iter_double_bracket_inners(limited, max_inner=-1)), []
        )

    def test_invalid_utf8_and_empty_filtered_labels_do_not_hide_later_mentions(self) -> None:
        data = b"[[\xff\xfe]] [[!@#$]] [[A@B]] [[Ren\xc3\xa9]] [[After]]"
        self.assertEqual(
            list(iter_pdf_mentioned_labels_chunked([data])), ["AB", "René", "After"]
        )
        self.assertEqual(normalize_pdf_mentioned_label(b"\xff\xfe"), "")
        self.assertEqual(normalize_pdf_mentioned_label(b"!@#$"), "")
        self.assertEqual(normalize_pdf_mentioned_label(b" -- "), "--")

    def test_pathological_prefix_stays_linear(self) -> None:
        # Former ReDoS shape: many '[[a' without closing. Must finish quickly.
        data = b"[[" + (b"[[a" * 20000)
        self.assertEqual(list(iter_double_bracket_inners(data)), [])


    def test_chunked_scan_finds_markers_split_across_chunks(self) -> None:
        data = b"x [[Ada Lovelace]] y [[Curie]]"
        for size in range(1, len(data) + 1):
            chunks = [data[i:i + size] for i in range(0, len(data), size)]
            with self.subTest(size=size):
                self.assertEqual(list(iter_pdf_mentioned_labels_chunked(chunks)), ["Ada Lovelace", "Curie"])

    def test_chunked_scan_matches_the_whole_buffer_scan(self) -> None:
        rng = random.Random(635)
        for _ in range(20000):
            data = bytes(rng.choice(b"[]ab ") for _ in range(rng.randint(0, 40)))
            max_inner = rng.randint(0, 6)
            cuts = sorted(rng.sample(range(len(data) + 1), rng.randint(0, min(len(data) + 1, 6))))
            chunks = [data[a:b] for a, b in zip([0, *cuts], [*cuts, len(data)])]
            self.assertEqual(list(iter_double_bracket_inners_chunked(chunks, max_inner=max_inner)),
                             list(iter_double_bracket_inners(data, max_inner=max_inner)), (data, chunks))

    def test_chunked_scan_does_not_keep_an_oversized_inner(self) -> None:
        chunks = [b"[[", *([b"a" * 1000] * 1000), b"]] [[ok]]"]
        self.assertEqual(list(iter_double_bracket_inners_chunked(chunks)), [b"ok"])


if __name__ == "__main__":
    unittest.main()
