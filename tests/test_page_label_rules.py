"""The page-label range model (#446): ``backend/domain/page_labels/rules.py``.

The shared vectors hold the Python and the browser formatter to one answer:
the labels ISO 32000-2 §12.4.2 gives (letters repeat past ``z``: ``aa``,
``bb``). A PDF written from the same ranges reads back as the same ranges.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from unittest import mock
from pathlib import Path
from typing import Any

from backend.domain.page_labels import rules
from backend.domain.page_labels.rules import PageLabelsRefused, Range
from backend.pdf import pdf_page_labels

VECTORS = Path(__file__).resolve().parent / "fixtures" / "page_label_vectors.json"


def load_vectors() -> list[dict[str, Any]]:
    return json.loads(VECTORS.read_text(encoding="utf-8"))["vectors"]


def blank_pdf(path: str, pages: int) -> None:
    import pymupdf

    doc = pymupdf.open()
    for _ in range(pages):
        doc.new_page()
    doc.save(path)
    doc.close()


class LabelTests(unittest.TestCase):
    def test_every_vector(self) -> None:
        for vector in load_vectors():
            with self.subTest(vector["name"]):
                ranges = rules.parse(vector["ranges"])
                self.assertEqual(rules.labels(ranges, vector["page_count"]), vector["labels"])

    def test_one_page_label_is_the_label_of_every_vector(self) -> None:
        for vector in load_vectors():
            ranges = rules.parse(vector["ranges"])
            with self.subTest(vector["name"]):
                self.assertEqual([rules.label(ranges, page) for page in range(vector["page_count"])],
                                 vector["labels"])
                self.assertEqual(rules.listed(ranges, vector["page_count"], 10**9), vector["labels"])

    def test_listed_labels_stop_at_the_limit_without_making_the_rest(self) -> None:
        ranges = (Range(0, "decimal", "p", 1),)
        self.assertEqual(rules.listed(ranges, 3, 6), ["p1", "p2", "p3"])
        self.assertIsNone(rules.listed(ranges, 3, 5))
        huge = (Range(0, "alpha_lower", "", rules.MAX_FIRST_NUMBER),)
        # Every label is thousands of letters: the whole list would hold hundreds of millions.
        self.assertIsNone(rules.listed(huge, 100_000, 1_000_000))
        self.assertEqual(len(rules.label(huge, 99_999)), (rules.MAX_FIRST_NUMBER + 99_999 - 1) // 26 + 1)

    def test_a_pdf_written_from_the_ranges_reads_back_as_the_same_ranges(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            for number, vector in enumerate(load_vectors()):
                with self.subTest(vector["name"]):
                    count = vector["page_count"]
                    ranges = rules.within(rules.parse(vector["ranges"]), count)
                    plain, labeled = (os.path.join(scratch, f"{number}-{name}.pdf") for name in ("a", "b"))
                    blank_pdf(plain, count)
                    pdf_page_labels.write(plain, labeled, rules.to_pdf_rules(rules.pdf_form(ranges)))
                    pages, found = pdf_page_labels.read(labeled)
                    self.assertEqual(pages, count)
                    self.assertEqual(rules.pdf_form(rules.from_pdf_rules(found, count)), rules.pdf_form(ranges))


class ParseTests(unittest.TestCase):
    def one(self, **fields: Any) -> dict[str, Any]:
        return {"page_index": 0, "style": "decimal", "prefix": "", "first_number": 1, **fields}

    def test_ranges_come_back_in_page_order(self) -> None:
        parsed = rules.parse([self.one(page_index=4), self.one(page_index=1, style="roman_lower")])
        self.assertEqual([r.page_index for r in parsed], [1, 4])

    def test_style_none_has_no_number(self) -> None:
        self.assertEqual(rules.parse([self.one(style="none", prefix="Cover", first_number=9)]),
                         (Range(0, "none", "Cover", 1),))

    def test_refusals(self) -> None:
        cases = {
            "not a list": {"ranges": 1},
            "not an object": [3],
            "unknown key": [self.one(label="x")],
            "unknown style": [self.one(style="greek")],
            "negative page": [self.one(page_index=-1)],
            "fractional page": [self.one(page_index=1.5)],
            "boolean page": [self.one(page_index=True)],
            "page past the end": [self.one(page_index=10)],
            "zero start": [self.one(first_number=0)],
            "huge start": [self.one(first_number=rules.MAX_FIRST_NUMBER + 1)],
            "long prefix": [self.one(prefix="x" * (rules.MAX_PREFIX_CHARS + 1))],
            "control character": [self.one(prefix="a\nb")],
            "NUL": [self.one(prefix="a\x00")],
            "lone surrogate": [self.one(prefix="\ud800")],
            "prefix not text": [self.one(prefix=4)],
            "two ranges on one page": [self.one(), self.one(style="roman_lower")],
            "too many": [self.one(page_index=n) for n in range(rules.MAX_RANGES + 1)],
        }
        for name, value in cases.items():
            with self.subTest(name), self.assertRaises(PageLabelsRefused) as caught:
                rules.parse(value, 10 if name != "too many" else None)
            self.assertEqual(caught.exception.code, rules.INVALID)


    def test_a_range_starts_on_a_page_of_the_pdf_and_no_two_share_a_page(self) -> None:
        for value, message in (([self.one(page_index=10)], "A range starts on a page of the PDF."),
                               ([self.one(), self.one(style="roman_lower")], "Two ranges start on the same page.")):
            with self.subTest(message), self.assertRaises(PageLabelsRefused) as caught:
                rules.parse(value, 10)
            self.assertEqual(str(caught.exception), message)


class PdfFormTests(unittest.TestCase):
    def test_a_mapping_that_starts_late_gets_a_blank_first_range(self) -> None:
        self.assertEqual(rules.pdf_form((Range(3, "decimal"),)), (Range(0, "none"), Range(3, "decimal")))

    def test_a_mapping_without_labels_is_no_page_labels(self) -> None:
        self.assertEqual(rules.pdf_form(()), ())
        self.assertEqual(rules.pdf_form((Range(0, "none"), Range(2, "none"))), ())

    def test_a_blank_range_after_a_blank_range_is_dropped(self) -> None:
        self.assertEqual(rules.pdf_form((Range(2, "none"), Range(4, "decimal"))),
                         (Range(0, "none"), Range(4, "decimal")))

    def test_a_range_that_continues_the_range_before_it_is_dropped(self) -> None:
        self.assertEqual(rules.pdf_form((Range(0, "decimal"), Range(3, "decimal", "", 4), Range(5, "decimal", "", 1),
                                         Range(6, "none", "Plate"), Range(7, "none", "Plate"))),
                         (Range(0, "decimal"), Range(5, "decimal"), Range(6, "none", "Plate")))


class NativeRuleTests(unittest.TestCase):
    def test_a_files_rules_are_brought_into_what_a_row_holds(self) -> None:
        found = [(0, "Z", "ok", 1), (1, "D", "a\x00b" + "x" * 80, 0), (2, "r", "", 10**9), (9, "D", "", 1)]
        self.assertEqual(rules.from_pdf_rules(found, 5), (
            Range(0, "none", "ok", 1),
            Range(1, "decimal", ("ab" + "x" * 80)[:rules.MAX_PREFIX_CHARS], 1),
            Range(2, "roman_lower", "", rules.MAX_FIRST_NUMBER),
        ))


    def test_rules_a_row_cannot_hold_never_equal_a_mapping(self) -> None:
        exact = [(0, "r", "", 1), (2, "", "Plate", 7), (3, "D", "A-", 4)]
        self.assertEqual(rules.held_in_pdf(exact, 5),
                         (Range(0, "roman_lower"), Range(2, "none", "Plate"), Range(3, "decimal", "A-", 4)))
        self.assertEqual(rules.held_in_pdf([], 5), ())
        for lossy in ([(0, "D", "x" * 65, 1)], [(0, "D", "", 0)], [(0, "D", "", 1), (9, "D", "", 1)],
                      [(0, "D", "a\x00", 1)], [(0, "Z", "", 1)]):
            with self.subTest(found=lossy):
                self.assertIsNone(rules.held_in_pdf(lossy, 5))
        self.assertIsNone(rules.held_in_pdf([(2, "D", "", 1), (0, "r", "", 1)], 5), "rules out of page order")

    def test_one_rule_per_page_of_one_sequence_is_one_range(self) -> None:
        pages = rules.MAX_RANGES + 500
        found = [(index, "D", "", index + 1) for index in range(pages)]
        self.assertEqual(rules.from_pdf_rules(found, pages), (Range(0, "decimal"),))
        self.assertEqual(rules.held_in_pdf(found, pages), (Range(0, "decimal"),))

    def test_a_blank_first_rule_is_not_a_range(self) -> None:
        self.assertEqual(rules.from_pdf_rules([(0, "", "", 1), (2, "D", "", 1)], 5), (Range(2, "decimal"),))
        self.assertEqual(rules.from_pdf_rules([(0, "", "", 1)], 5), ())

    def test_the_most_ranges_a_row_holds_read_back_from_the_pdf(self) -> None:
        pages = rules.MAX_RANGES + 1
        for first in (0, 1):
            with self.subTest(first=first):
                wanted = tuple(Range(index, "decimal") for index in range(first, first + rules.MAX_RANGES))
                found = rules.to_pdf_rules(rules.pdf_form(wanted))
                self.assertEqual(rules.from_pdf_rules(found, pages), wanted)
                self.assertEqual(rules.held_in_pdf(found, pages), rules.pdf_form(wanted))

    def test_a_file_with_more_ranges_than_a_row_holds_has_no_labels(self) -> None:
        many = [(index, "D", "", 1) for index in range(rules.MAX_RANGES + 1)]
        self.assertEqual(rules.from_pdf_rules(many, rules.MAX_RANGES + 1), ())
        self.assertIsNone(rules.held_in_pdf(many, rules.MAX_RANGES + 1))

    def test_a_files_own_rules_in_force_have_no_limit_of_a_row(self) -> None:
        long = "x" * (rules.MAX_PREFIX_CHARS + 1)
        many = [(index, "D", long, rules.MAX_FIRST_NUMBER + 1) for index in range(rules.MAX_RANGES + 1)]
        self.assertEqual(rules.in_force(many, len(many)), many)
        self.assertEqual(rules.in_force([(0, "", "Cover", 7), (1, "r", "", 0), (2, "D", "", 3), (5, "D", "", 1)], 5),
                         [(0, "", "Cover", 1), (1, "r", "", 1), (2, "D", "", 3)])


class PdfFileTests(unittest.TestCase):
    def test_a_read_that_does_not_finish_in_time_is_a_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            path = os.path.join(scratch, "a.pdf")
            blank_pdf(path, 3)
            with self.assertRaises(pdf_page_labels.PageLabelsTimeout):
                pdf_page_labels.read(path, timeout=0.001)
            target = os.path.join(scratch, "b.pdf")
            with self.assertRaises(pdf_page_labels.PageLabelsTimeout):
                pdf_page_labels.write(path, target, [(0, "r", "", 1)], timeout=0.001)
            self.assertFalse(os.path.exists(target))
            self.assertEqual(pdf_page_labels.read(path), (3, []))

    def test_a_file_that_is_not_a_pdf_is_unreadable(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            path = os.path.join(scratch, "x.pdf")
            Path(path).write_bytes(b"not a pdf")
            with self.assertRaises(pdf_page_labels.PageLabelsUnreadable):
                pdf_page_labels.read(path)

    def test_writing_no_rules_removes_the_labels(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            a, b, c = (os.path.join(scratch, name) for name in ("a.pdf", "b.pdf", "c.pdf"))
            blank_pdf(a, 3)
            pdf_page_labels.write(a, b, [(0, "r", "", 1)])
            self.assertEqual(pdf_page_labels.read(b), (3, [(0, "r", "", 1)]))
            pdf_page_labels.write(b, c, [])
            self.assertEqual(pdf_page_labels.read(c), (3, []))
            self.assertEqual(pdf_page_labels.read(a), (3, []))


if __name__ == "__main__":
    unittest.main()


class FailedReadTests(unittest.TestCase):
    """A file that cannot be read as a PDF starts one child per object, not one per request."""

    def setUp(self) -> None:
        from backend.domain.page_labels import materialize
        from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey

        self.materialize = materialize
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        self.storage = LocalFilesystemStorage(tmp.name)
        self.key = StorageKey(NAMESPACE_ASSET_OBJECTS, "damaged.pdf")
        self.storage.put_new(self.key, lambda sink: sink.write(b"%PDF-1.7 damaged"))
        materialize._READS.clear()
        for cache in (materialize._UNREADABLE, materialize._LARGE):
            cache.clear()
            self.addCleanup(cache.clear)

    def reads(self, error: Exception, times: int, raised: type[Exception] | None = None) -> int:
        with mock.patch.object(pdf_page_labels, "read", side_effect=error) as read:
            for _ in range(times):
                with self.assertRaises(raised or type(error)):
                    self.materialize.read_upload(self.storage, self.key)
            return read.call_count

    def test_an_unreadable_file_is_read_once(self) -> None:
        self.assertEqual(self.reads(pdf_page_labels.PageLabelsUnreadable("damaged"), 5), 1)

    def test_each_remembered_failure_is_a_new_exception(self) -> None:
        raised = []
        with mock.patch.object(pdf_page_labels, "read", side_effect=pdf_page_labels.PageLabelsUnreadable("damaged")):
            for _ in range(3):
                with self.assertRaises(pdf_page_labels.PageLabelsUnreadable) as caught:
                    self.materialize.read_upload(self.storage, self.key)
                raised.append(caught.exception)
        self.assertEqual(len({id(error) for error in raised}), 3)
        self.assertEqual({error.args for error in raised}, {("damaged",)})

    def test_a_file_too_large_to_hash_is_read_once(self) -> None:
        with mock.patch.object(self.materialize, "MAX_HASHED_BYTES", 0), \
                mock.patch.object(pdf_page_labels, "read", return_value=(3, [])) as read:
            for _ in range(5):
                self.assertEqual(self.materialize.read_upload(self.storage, self.key)[0], 3)
        self.assertEqual(read.call_count, 1)

    def test_concurrent_first_reads_of_one_file_start_one_child(self) -> None:
        started, release = threading.Event(), threading.Event()

        def slow_read(_path: str) -> tuple[int, list[rules.PdfRule]]:
            started.set()
            release.wait(5)
            return 3, []

        answers: list[int] = []

        def show() -> None:
            answers.append(self.materialize.read_upload(self.storage, self.key)[0])

        with mock.patch.object(pdf_page_labels, "read", side_effect=slow_read) as read:
            first = threading.Thread(target=show)
            first.start()
            self.assertTrue(started.wait(5))
            second = threading.Thread(target=show)
            second.start()
            second.join(0.2)
            self.assertTrue(second.is_alive())
            release.set()
            first.join(5)
            second.join(5)
        self.assertEqual((read.call_count, answers), (1, [3, 3]))

    def test_each_instance_over_one_root_shares_the_memory(self) -> None:
        from backend.storage.objects import LocalFilesystemStorage

        damaged = pdf_page_labels.PageLabelsUnreadable("damaged")
        with mock.patch.object(pdf_page_labels, "read", side_effect=damaged) as read:
            for _ in range(3):
                with self.assertRaises(pdf_page_labels.PageLabelsUnreadable):
                    self.materialize.read_upload(LocalFilesystemStorage(self.root), self.key)
        self.assertEqual(read.call_count, 1)
        self.materialize._UNREADABLE.clear()
        with mock.patch.object(self.materialize, "MAX_HASHED_BYTES", 0), \
                mock.patch.object(pdf_page_labels, "read", return_value=(3, [])) as read:
            for _ in range(3):
                self.assertEqual(self.materialize.read_upload(LocalFilesystemStorage(self.root), self.key)[0], 3)
        self.assertEqual(read.call_count, 1)

    def test_waiters_on_a_busy_read_fail_with_it_after_one_wait(self) -> None:
        from backend.runtime.restricted_process import ChildBusy

        started, release = threading.Event(), threading.Event()

        def busy_read(_path: str) -> tuple[int, list[rules.PdfRule]]:
            started.set()
            release.wait(5)
            raise ChildBusy("busy")

        failures: list[BaseException] = []

        def show() -> None:
            try:
                self.materialize.read_upload(self.storage, self.key)
            except ChildBusy as exc:
                failures.append(exc)

        with mock.patch.object(pdf_page_labels, "read", side_effect=busy_read) as read:
            first = threading.Thread(target=show)
            first.start()
            self.assertTrue(started.wait(5))
            waiters = [threading.Thread(target=show) for _ in range(3)]
            for waiter in waiters:
                waiter.start()
            for waiter in waiters:
                waiter.join(0.1)
            self.assertTrue(all(waiter.is_alive() for waiter in waiters))
            release.set()
            for thread in (first, *waiters):
                thread.join(5)
        self.assertEqual((read.call_count, len(failures), len({id(exc) for exc in failures})), (1, 4, 4))
        self.assertEqual(self.reads(ChildBusy("busy"), 1), 1)

    def test_a_failure_is_remembered_for_its_store_only(self) -> None:
        from backend.storage.objects import LocalFilesystemStorage

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        other = LocalFilesystemStorage(tmp.name)
        other.put_new(self.key, lambda sink: sink.write(b"%PDF-1.7 other"))
        with mock.patch.object(pdf_page_labels, "read",
                               side_effect=[pdf_page_labels.PageLabelsUnreadable("damaged"), (4, [])]):
            with self.assertRaises(pdf_page_labels.PageLabelsUnreadable):
                self.materialize.read_upload(self.storage, self.key)
            self.assertEqual(self.materialize.read_upload(other, self.key)[0], 4)

    def test_a_timeout_busy_or_unavailable_host_is_asked_again(self) -> None:
        from backend.runtime.restricted_process import ChildBusy

        for error in (pdf_page_labels.PageLabelsTimeout("slow"), ChildBusy("busy"),
                      pdf_page_labels.PageLabelsUnavailable("no engine")):
            with self.subTest(error=type(error).__name__):
                self.assertEqual(self.reads(error, 3), 3)
