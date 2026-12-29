"""PDF page labels on PostgreSQL (#446): the row, the commands and the write into the bytes.

``backend/domain/page_labels``: native labels read from the pristine upload;
the user's mapping stored at a revision; ``pdf.page_labels`` writing the
mapping into fresh working bytes through the managed rewrite path without
touching the pristine source, the pages or the annotations; and what an
annotation materialization, a replacement, a Work delete or an interrupted
write leave behind. Interleavings are fixed by acting from inside the
write of the labeled copy, which runs between a pass's read and its commit.
"""

from __future__ import annotations

import os
import uuid
from typing import Any, Callable, Optional
from unittest import mock

import pymupdf

from backend.domain.annotations import annotation_commands
from backend.domain.identity.authorization import AccessRefused, Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.objects import malware_scan
from backend.domain.annotations import annotation_commands
from backend.domain.page_labels import commands, materialize, rules, store
from backend.domain.page_labels.rules import PageLabelsRefused
from backend.domain.works import work_commands
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey
from tests import works_fixtures
from tests.narrowing import require
from tests.request_keys import test_key
from tests.pg.test_annotations import HIGHLIGHT
from tests.pg.test_annotations_materialize import MaterializeTestCase, writing
from tests.pg.test_works_facade import instance_scope
from tests.test_malware_scan import StubScanner

Rule = dict[str, Any]

ROMAN: Rule = {"page_index": 0, "style": "roman_lower", "prefix": "", "first_number": 1}
BODY: Rule = {"page_index": 3, "style": "decimal", "prefix": "", "first_number": 1}


def rule(page_index: int, style: str = "decimal", prefix: str = "", first_number: int = 1) -> Rule:
    return {"page_index": page_index, "style": style, "prefix": prefix, "first_number": first_number}


def pdf(pages: int = 6, labels: Optional[list[dict[str, Any]]] = None, *, text: str = "page",
        highlight: bool = False) -> bytes:
    """A PDF of ``pages`` pages, each with its own text, optionally with native labels and a highlight."""
    doc = pymupdf.open()
    for number in range(pages):
        page = doc.new_page(width=300 + number, height=400)
        page.insert_text((40, 60), f"{text} {number}")
    if highlight:
        doc[2].add_highlight_annot(pymupdf.Rect(40, 45, 120, 65))
    if labels:
        doc.set_page_labels(labels)
    out = doc.tobytes()
    doc.close()
    return out


def native(*found: tuple[int, str, str, int]) -> list[dict[str, Any]]:
    return [{"startpage": page, "style": style, "prefix": prefix, "firstpagenum": first}
            for page, style, prefix, first in found]


def _box(rect: Any) -> tuple[float, ...]:
    return tuple(round(value, 3) for value in (rect.x0, rect.y0, rect.x1, rect.y1))


def shape(data: bytes) -> dict[str, Any]:
    """What a label write must leave alone: pages, their boxes, text and annotations."""
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        return {
            "pages": doc.page_count,
            "boxes": [(_box(page.mediabox), _box(page.cropbox), page.rotation) for page in doc],
            "text": [page.get_text("text") for page in doc],
            "annotations": [[(a.type[1], _box(a.rect),
                              [tuple(round(v, 3) for v in point) for point in (a.vertices or [])])
                             for a in page.annots()] for page in doc],
        }


def held(data: bytes) -> list[str]:
    """The label of each page as the bytes hold them (``/PageLabels`` read back and formatted)."""
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        count = doc.page_count
        found = [(r["startpage"], r.get("style", ""), r.get("prefix", ""), r.get("firstpagenum", 1))
                 for r in doc.get_page_labels()]
    return rules.labels(rules.from_pdf_rules(found, count), count)


def pdf_rules(data: bytes) -> list[tuple[int, str, str, int]]:
    """The ``/PageLabels`` rules exactly as the bytes hold them."""
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        return [(r["startpage"], r.get("style", ""), r.get("prefix", ""), r.get("firstpagenum", 1))
                for r in doc.get_page_labels()]


class PageLabelTestCase(MaterializeTestCase):
    def add(self, data: bytes, name: str = "book.pdf") -> str:
        return works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, name,
                                                lambda sink: sink.write(data), title="Book")

    def read_labels(self, work_id: str, ctx: Any = None) -> dict[str, Any]:
        return commands.read(self.db, ctx or self.ctx, self.objects, work_id)

    def save(self, work_id: str, ranges: Any, base: Optional[int] = None, ctx: Any = None,
             **more: Any) -> dict[str, Any]:
        seen = self.read_labels(work_id)
        return commands.save(self.db, ctx or self.ctx, self.objects, work_id,
                             {"base_revision": seen["revision"] if base is None else base,
                              "base_document_version": seen["document_version"], "ranges": ranges, **more})

    def command(self, fn: Callable[[Any], Any]) -> Any:
        return library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, fn)

    def write_labels(self, work_id: str) -> str:
        """One ``pdf.page_labels`` run for the Work's Asset."""
        return materialize.run(self.command, self.objects, self.asset(work_id)["id"])

    def working(self, work_id: str) -> bytes:
        return self.read(self.asset(work_id)["storage_locator"])

    def row(self, work_id: str) -> Optional[dict[str, Any]]:
        rows = self.sql("SELECT l.* FROM prks.asset_page_labels l JOIN prks.assets a ON a.id = l.asset_id"
                        " WHERE a.work_id = %s", (work_id,))
        return rows[0] if rows else None

    def forget_jobs(self) -> None:
        self.sql("DELETE FROM prks.jobs")

    def queued(self) -> list[str]:
        return [row["payload"]["asset_id"] for row in self.sql(
            "SELECT payload FROM prks.jobs WHERE kind = %s AND state = 'queued' ORDER BY created_at",
            (materialize.KIND,))]


class RepairedPdfTests(PageLabelTestCase):
    """A repaired copy shows its own page count and labels; its damaged upload cannot say them (#2312)."""

    def damaged(self) -> str:
        whole = pdf(12, native((0, "r", "", 1), (4, "D", "", 1)), text="page " * 200)
        return self.add(whole[:len(whole) // 2])

    def repair(self, work_id: str) -> int:
        shown = require(work_commands.detail(self.db, self.ctx, work_id))["file_path"]
        return int(annotation_commands.repair_pdf(self.db, self.ctx, self.objects, work_id, shown)["pages"])

    def test_the_row_describes_the_copy(self) -> None:
        work_id = self.damaged()
        before = self.read_labels(work_id)
        self.assertEqual(before["page_count"], 12)
        count = self.repair(work_id)
        after = self.read_labels(work_id)
        self.assertTrue(4 < count < 12, count)
        self.assertEqual((after["page_count"], after["source"]), (count, "pdf"))
        self.assertGreater(after["revision"], before["revision"])
        self.assertEqual(self.write_labels(work_id), "marked")
        self.assertEqual(held(self.working(work_id)), ["i", "ii", "iii", "iv", *map(str, range(1, count - 3))])
        self.assertTrue(self.read_labels(work_id)["pdf_current"])

    def test_a_mapping_can_be_set_and_taken_back(self) -> None:
        work_id = self.damaged()
        count = self.repair(work_id)
        self.save(work_id, [rule(0, first_number=100)])
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(0, first_number=100)])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id))[0], "100")
        self.assertEqual(self.repair(work_id), count)
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(0, first_number=100)])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id))[0], "100")
        self.save(work_id, None)
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["i", "ii", "iii", "iv", *map(str, range(1, count - 3))])


class ReadTests(PageLabelTestCase):
    def test_roman_front_matter_and_an_arabic_body_are_read_from_the_file(self) -> None:
        work_id = self.add(pdf(7, native((0, "r", "", 1), (3, "D", "", 1))))
        answer = self.read_labels(work_id)
        self.assertRegex(answer["document_version"], "^[0-9a-f]{16}$")
        self.assertEqual(answer, {
            "work_id": work_id, "asset_id": self.asset(work_id)["id"], "page_count": 7, "revision": 0,
            "document_version": answer["document_version"],
            "source": "pdf", "ranges": [ROMAN, BODY], "native_ranges": [ROMAN, BODY],
            "pdf_current": True})
        self.assertEqual(rules.labels(rules.parse(answer["ranges"]), 7), ["i", "ii", "iii", "1", "2", "3", "4"])
        self.assertIsNone(self.row(work_id), "a read stores nothing")

    def test_a_file_without_labels_has_none_and_is_not_given_its_ordinals(self) -> None:
        answer = self.read_labels(self.add(pdf(3)))
        self.assertEqual((answer["source"], answer["ranges"], answer["page_count"]), ("none", [], 3))

    def test_a_file_that_is_not_a_pdf_reads_without_a_page_count(self) -> None:
        work_id = self.add(b"%PDF-1.4\nnot really a document")
        answer = self.read_labels(work_id)
        self.assertEqual((answer["page_count"], answer["source"], answer["ranges"]), (None, "none", []))
        with self.assertRaises(PageLabelsRefused) as caught:
            self.save(work_id, [rule(0)])
        self.assertEqual(caught.exception.code, commands.UNREADABLE)

    def test_a_file_that_does_not_parse_in_time_reads_without_a_page_count(self) -> None:
        from backend.pdf.pdf_page_labels import PageLabelsTimeout

        work_id = self.add(pdf(3))
        with mock.patch.object(materialize, "read_native", side_effect=PageLabelsTimeout()):
            self.assertIsNone(self.read_labels(work_id)["page_count"])

    def test_a_document_is_read_once_however_often_it_is_shown(self) -> None:
        from backend.pdf import pdf_page_labels
        from backend.pdf.pdf_page_labels import PageLabelsTimeout

        work_id = self.add(pdf(3, native((0, "r", "", 1)), text=uuid.uuid4().hex))
        real = pdf_page_labels.read
        answers: list[Callable[[str], Any]] = [mock.Mock(side_effect=PageLabelsTimeout()), real]
        with mock.patch.object(pdf_page_labels, "read", side_effect=lambda path: answers.pop(0)(path)) as reads:
            self.assertIsNone(self.read_labels(work_id)["page_count"])
            self.assertEqual(self.read_labels(work_id)["page_count"], 3)
            self.assertEqual(self.read_labels(work_id)["ranges"], [rule(0, "roman_lower")])
            self.assertEqual(reads.call_count, 2)

    def test_a_document_with_a_prefix_too_long_to_store_is_read_each_time(self) -> None:
        from backend.pdf import pdf_page_labels

        work_id = self.add(pdf(3, native((0, "D", "x" * (rules.MAX_PREFIX_CHARS + 1), 1)), text=uuid.uuid4().hex))
        with mock.patch.object(pdf_page_labels, "read", wraps=pdf_page_labels.read) as reads:
            self.read_labels(work_id)
            self.read_labels(work_id)
        self.assertEqual(reads.call_count, 2)

    def test_a_document_too_large_to_hash_is_read_once_without_hashing(self) -> None:
        from backend.pdf import pdf_page_labels

        work_id = self.add(pdf(3, native((0, "r", "", 1)), text=uuid.uuid4().hex))
        with mock.patch.object(materialize, "MAX_HASHED_BYTES", 1), \
                mock.patch.object(materialize, "_sha256", side_effect=AssertionError("hashed")), \
                mock.patch.object(pdf_page_labels, "read", wraps=pdf_page_labels.read) as reads:
            self.assertEqual(self.read_labels(work_id)["ranges"], [rule(0, "roman_lower")])
            self.assertEqual(self.read_labels(work_id)["page_count"], 3)
            key = StorageKey(NAMESPACE_ASSET_OBJECTS, self.asset(work_id)["storage_locator"])
            with self.objects.local_path(key) as path:
                os.chmod(path, 0o600)
                with open(path, "wb") as handle:
                    handle.write(pdf(5, native((0, "A", "", 1)), text=uuid.uuid4().hex))
                os.utime(path, ns=(1, 1))
            self.assertEqual(self.read_labels(work_id)["page_count"], 5)
        self.assertEqual(reads.call_count, 2)

    def test_a_read_answers_for_the_bytes_stored_now(self) -> None:
        from backend.storage.objects import ObjectNotFound

        work_id = self.add(pdf(3, native((0, "r", "", 1)), text=uuid.uuid4().hex))
        self.assertEqual(self.read_labels(work_id)["page_count"], 3)
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, self.asset(work_id)["storage_locator"])
        with self.objects.local_path(key) as path:
            os.chmod(path, 0o600)
            with open(path, "wb") as handle:
                handle.write(pdf(5, native((0, "A", "", 1)), text=uuid.uuid4().hex))
            self.assertEqual(self.read_labels(work_id)["page_count"], 5)
            os.remove(path)
        with self.assertRaises(ObjectNotFound):
            self.read_labels(work_id)

    def test_a_store_failure_is_not_reported_as_a_file_without_labels(self) -> None:
        from backend.storage.objects import StorageObjectError

        work_id = self.add(pdf(3, native((0, "r", "", 1))))
        real = materialize.read_native
        with mock.patch.object(materialize, "read_native", side_effect=StorageObjectError()) as failing:
            with self.assertRaises(StorageObjectError):
                self.read_labels(work_id)
            self.assertEqual(failing.call_count, 2)
        # One failure is the object of a document replaced meanwhile: the Asset is read again.
        with mock.patch.object(materialize, "read_native", side_effect=[StorageObjectError(), real(
                self.objects, self.command(lambda scope: store.work_asset(scope, work_id)))]):
            self.assertEqual(self.read_labels(work_id)["ranges"], [rule(0, "roman_lower")])

    def test_a_missing_work_and_a_work_without_a_pdf(self) -> None:
        with self.assertRaises(commands.NotFound) as caught:
            self.read_labels("W-" + "0" * 32)
        self.assertEqual(str(caught.exception), commands.NO_WORK)
        plain = works_fixtures.add_work(self.db, self.ctx, self.storage, "No file")
        for call in (lambda: self.read_labels(plain), lambda: self.save(plain, [], 0)):
            with self.assertRaises(commands.NotFound) as caught:
                call()
            self.assertEqual(str(caught.exception), commands.NO_PDF)

    def test_another_library_reaches_no_labels(self) -> None:
        work_id = self.add(pdf(4))
        self.save(work_id, [rule(1)])
        other = self.other_actor().context
        for call in (lambda: self.read_labels(work_id, other), lambda: self.save(work_id, [], 1, other)):
            with self.assertRaises(commands.NotFound):
                call()
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(1)])

    def test_a_reader_reads_and_cannot_save(self) -> None:
        work_id = self.add(pdf(4))
        reader = self.reader_context()
        self.assertEqual(self.read_labels(work_id, reader)["page_count"], 4)
        with self.assertRaises(AccessRefused):
            self.save(work_id, [rule(1)], 0, reader)
        self.assertIsNone(self.row(work_id))


class SaveTests(PageLabelTestCase):
    def test_unnumbered_scans_before_printed_page_one_take_one_range(self) -> None:
        work_id = self.add(pdf(6))
        answer = self.save(work_id, [rule(4)])
        self.assertEqual((answer["source"], answer["ranges"], answer["revision"], answer["pdf_current"]),
                         ("custom", [rule(4)], 1, False))
        self.assertEqual(rules.labels(rules.parse(answer["ranges"]), 6), ["", "", "", "", "1", "2"])
        self.assertEqual(self.queued(), [self.asset(work_id)["id"]])
        self.assertEqual(self.read_labels(work_id), answer)

    def test_the_first_save_keeps_the_files_own_labels_beside_the_mapping(self) -> None:
        work_id = self.add(pdf(7, native((0, "r", "", 1), (3, "D", "", 1))))
        answer = self.save(work_id, [rule(0, "none", "Cover"), rule(1, "roman_upper")])
        self.assertEqual((answer["native_ranges"], answer["source"]), ([ROMAN, BODY], "custom"))
        row = self.row(work_id)
        assert row is not None
        self.assertEqual((row["native_sha256"], row["page_count"], row["library_id"]),
                         (self.sql("SELECT ingest_sha256 FROM prks.assets")[0]["ingest_sha256"], 7,
                          self.actor.library_id))

    def test_null_goes_back_to_the_files_labels_and_an_empty_list_shows_none(self) -> None:
        work_id = self.add(pdf(7, native((0, "r", "", 1), (3, "D", "", 1))))
        self.save(work_id, [rule(2)])
        cleared = self.save(work_id, [])
        self.assertEqual((cleared["source"], cleared["ranges"], cleared["revision"]), ("custom", [], 2))
        reset = self.save(work_id, None)
        self.assertEqual((reset["source"], reset["ranges"], reset["revision"]), ("pdf", [ROMAN, BODY], 3))

    def test_a_save_that_changes_nothing_keeps_the_revision(self) -> None:
        work_id = self.add(pdf(5))
        first = self.save(work_id, [rule(2)])
        self.assertEqual(self.save(work_id, [rule(2)])["revision"], first["revision"])

    def test_a_stale_base_revision_is_refused_and_changes_nothing(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(2)])
        for base in (0, 2):
            with self.assertRaises(commands.Stale):
                self.save(work_id, [rule(3)], base)
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(2)])

    def test_malformed_requests_are_refused_before_anything_is_stored(self) -> None:
        work_id = self.add(pdf(5))
        document = {"base_document_version": self.read_labels(work_id)["document_version"]}
        bodies: list[dict[str, Any]] = [
            {"ranges": []},
            {"base_revision": "0", "ranges": []},
            {"base_revision": True, "ranges": []},
            {"base_revision": 0},
            {"base_revision": 0, "ranges": [rule(5)]},
            {"base_revision": 0, "ranges": [rule(0), rule(0, "roman_lower")]},
        ]
        for body in bodies:
            with self.subTest(body=body), self.assertRaises(PageLabelsRefused):
                commands.save(self.db, self.ctx, self.objects, work_id, {**document, **body})
        for missing in ({"base_revision": 0, "ranges": []}, {"base_revision": 0, "ranges": [],
                                                              "base_document_version": 7}):
            with self.subTest(body=missing), self.assertRaises(PageLabelsRefused):
                commands.save(self.db, self.ctx, self.objects, work_id, missing)
        self.assertIsNone(self.row(work_id))
        self.assertEqual(self.queued(), [])

    def test_deleting_the_work_deletes_its_labels(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(2)])
        work_commands.delete(self.db, self.ctx, work_id)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.asset_page_labels")[0]["n"], 0)


class WriteTests(PageLabelTestCase):
    def test_the_mapping_is_written_into_new_working_bytes_and_nothing_else_changes(self) -> None:
        data = pdf(6, highlight=True)
        work_id = self.add(data)
        self.create(work_id, HIGHLIGHT)
        before = self.asset(work_id)
        self.save(work_id, [rule(0, "roman_lower"), rule(2), rule(4, "decimal", "A-", 7)])
        self.assertEqual(self.write_labels(work_id), "written")
        after = self.asset(work_id)
        self.assertNotEqual((after["storage_locator"], after["content_sha256"]),
                            (before["storage_locator"], before["content_sha256"]))
        stored = self.working(work_id)
        self.assertEqual(held(stored), ["i", "ii", "1", "2", "A-7", "A-8"])
        self.assertEqual(shape(stored), shape(data))
        self.assertEqual((after["canonical"], after["materialized"]), (before["canonical"], before["materialized"]))
        self.assertEqual(len(self.listed(work_id)), 1)
        self.assertTrue(self.read_labels(work_id)["pdf_current"])
        self.assertEqual(self.write_labels(work_id), "current")

    def test_a_write_the_malware_scan_refuses_claims_its_new_bytes_and_a_retry_writes(self) -> None:
        work_id = self.add(pdf(6))
        self.save(work_id, [rule(0, "roman_lower"), rule(2)])
        before, names, claims = self.asset(work_id), self.names(), self.claims()
        refusing = malware_scan.Settings(malware_scan.Mode.REQUIRED, StubScanner(malware_scan.Verdict.UNAVAILABLE))
        with mock.patch.object(malware_scan, "_settings", refusing), self.assertRaises(malware_scan.MalwareRefused):
            self.write_labels(work_id)
        written = self.names() - names
        self.assertEqual(len(written), 1)
        self.assertEqual(self.claims() - claims, written)
        self.assertEqual(self.asset(work_id)["storage_locator"], before["storage_locator"])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertNotIn(self.asset(work_id)["storage_locator"], written)

    def test_the_pristine_upload_is_kept_unchanged(self) -> None:
        data = pdf(4)
        work_id = self.add(data)
        before = self.asset(work_id)
        self.assertIsNone(before["source_locator"])
        self.save(work_id, [rule(1)])
        self.write_labels(work_id)
        after = self.asset(work_id)
        self.assertEqual(after["source_locator"], before["storage_locator"])
        self.assertEqual(self.read(after["source_locator"]), data)
        self.assertNotIn(before["storage_locator"], self.claims())
        # A second write replaces the labeled copy, never the source.
        self.save(work_id, [rule(2)])
        self.write_labels(work_id)
        last = self.asset(work_id)
        self.assertEqual((last["source_locator"], self.read(last["source_locator"])), (before["storage_locator"], data))
        self.assertIn(after["storage_locator"], self.claims())
        self.assertEqual(held(self.working(work_id)), ["", "", "1", "2"])

    def test_an_annotation_materialization_keeps_the_upload_and_its_labels(self) -> None:
        data = pdf(5, native((0, "r", "", 1), (3, "D", "", 1)))
        work_id = self.add(data)
        before = self.asset(work_id)
        self.assertIsNone(before["source_locator"])
        self.materialize(work_id, self.edited(work_id), pdf(5, text="rendered", highlight=True))
        after = self.asset(work_id)
        self.assertEqual((after["source_locator"], self.read(after["source_locator"])),
                         (before["storage_locator"], data))
        self.settle_all()
        self.assertEqual(self.read(after["source_locator"]), data)
        # The viewer's bytes hold no labels; the upload's are still the Asset's own.
        answer = self.read_labels(work_id)
        self.assertEqual((answer["source"], answer["ranges"], answer["pdf_current"]), ("pdf", [ROMAN, BODY], False))
        self.assertEqual(self.queued(), [after["id"]])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["i", "ii", "iii", "1", "2"])
        answer = self.read_labels(work_id)
        self.assertEqual((answer["source"], answer["ranges"], answer["revision"], answer["pdf_current"]),
                         ("pdf", [ROMAN, BODY], 0, True))

    def test_rewritten_bytes_of_a_file_without_labels_are_checked_and_not_written(self) -> None:
        work_id = self.add(pdf(5))
        self.materialize(work_id, self.edited(work_id), pdf(5, text="rendered", highlight=True))
        rewritten = self.asset(work_id)["storage_locator"]
        self.assertFalse(self.read_labels(work_id)["pdf_current"])
        self.assertEqual(self.write_labels(work_id), "marked")
        answer = self.read_labels(work_id)
        self.assertEqual((answer["source"], answer["revision"], answer["pdf_current"]), ("none", 0, True))
        self.assertEqual(self.asset(work_id)["storage_locator"], rewritten)

    def test_a_save_before_the_check_of_rewritten_bytes_is_stored(self) -> None:
        work_id = self.add(pdf(5, native((0, "r", "", 1), (3, "D", "", 1))))
        self.materialize(work_id, self.edited(work_id), pdf(5, text="rendered", highlight=True))
        seen = self.read_labels(work_id)
        saved = self.save(work_id, [rule(2)], base=seen["revision"])
        self.assertEqual((saved["source"], saved["ranges"], saved["native_ranges"]), ("custom", [rule(2)], [ROMAN, BODY]))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["", "", "1", "2", "3"])

    def test_a_custom_mapping_is_written_over_labels_a_row_cannot_hold(self) -> None:
        long = "x" * (rules.MAX_PREFIX_CHARS + 6)
        work_id = self.add(pdf(3, native((0, "D", long, 1))))
        kept = long[:rules.MAX_PREFIX_CHARS]
        saved = self.save(work_id, [rule(0, "decimal", kept)])
        self.assertEqual((saved["source"], saved["ranges"]), ("custom", [rule(0, "decimal", kept)]))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(pdf_rules(self.working(work_id)), [(0, "D", kept, 1)])
        self.assertEqual(self.write_labels(work_id), "current")

    def test_the_files_own_labels_stay_exact_when_a_row_cannot_hold_them(self) -> None:
        long = "x" * (rules.MAX_PREFIX_CHARS + 1)
        exact = [(0, "D", long, 1)]
        work_id = self.add(pdf(3, native(*exact)))
        upload = self.asset(work_id)["storage_locator"]
        saved = self.save(work_id, None)
        self.assertEqual(saved["ranges"], [rule(0, "decimal", long[:rules.MAX_PREFIX_CHARS])])
        self.assertEqual(self.write_labels(work_id), "marked")
        self.assertEqual(self.asset(work_id)["storage_locator"], upload)
        # Back from a custom mapping, the bytes get the upload's rules, not the row's bounded copy.
        self.save(work_id, [rule(1)])
        self.assertEqual(self.write_labels(work_id), "written")
        self.save(work_id, None)
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(pdf_rules(self.working(work_id)), exact)

    def test_an_annotation_edit_alone_keeps_labels_a_row_cannot_hold(self) -> None:
        long = "x" * (rules.MAX_PREFIX_CHARS + 1)
        exact = [(0, "D", long, 1)]
        work_id = self.add(pdf(3, native(*exact)))
        self.materialize(work_id, self.edited(work_id), pdf(3, native(*exact), text="rendered", highlight=True))
        rendered = self.asset(work_id)["storage_locator"]
        self.assertEqual(self.write_labels(work_id), "marked")
        self.assertEqual(self.asset(work_id)["storage_locator"], rendered)
        self.assertEqual(pdf_rules(self.working(work_id)), exact)
        self.assertTrue(self.read_labels(work_id)["pdf_current"])
        # A rendering that lost the labels gets the upload's rules, not the row's bounded copy.
        self.materialize(work_id, self.edited(work_id), pdf(3, text="rendered again", highlight=True))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(pdf_rules(self.working(work_id)), exact)

    def test_an_annotation_edit_alone_keeps_more_ranges_than_a_row_holds(self) -> None:
        pages = rules.MAX_RANGES + 1
        exact = [(page, "D" if page % 2 else "r", "", 1) for page in range(pages)]
        work_id = self.add(pdf(pages, native(*exact)))
        self.assertEqual(self.read_labels(work_id)["source"], "none")
        self.materialize(work_id, self.edited(work_id), pdf(pages, native(*exact), text="rendered"))
        self.assertEqual(self.write_labels(work_id), "marked")
        self.assertEqual(pdf_rules(self.working(work_id)), exact)
        self.materialize(work_id, self.edited(work_id), pdf(pages, text="rendered again"))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(pdf_rules(self.working(work_id)), exact)

    def test_an_empty_mapping_removes_more_ranges_than_a_row_holds_and_null_brings_them_back(self) -> None:
        pages = rules.MAX_RANGES + 1
        exact = [(page, "D" if page % 2 else "r", "", 1) for page in range(pages)]
        work_id = self.add(pdf(pages, native(*exact)))
        self.save(work_id, [rule(1)])
        self.assertEqual(self.write_labels(work_id), "written")
        saved = self.save(work_id, [])
        self.assertEqual((saved["source"], saved["ranges"], saved["native_ranges"]), ("custom", [], []))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(pdf_rules(self.working(work_id)), [])
        saved = self.save(work_id, None)
        self.assertEqual((saved["source"], saved["ranges"]), ("none", []))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(pdf_rules(self.working(work_id)), exact)

    def test_restarts_and_one_page_labels_round_trip_through_the_bytes(self) -> None:
        mapping = [rule(0, "none", "Cover"), rule(1, "roman_upper", "", 9), rule(3),
                   rule(5, "none", "12a"), rule(6, "decimal", "", 3), rule(8, "alpha_lower", "App. ")]
        work_id = self.add(pdf(10))
        self.save(work_id, mapping)
        self.write_labels(work_id)
        wanted = ["Cover", "IX", "X", "1", "2", "12a", "3", "4", "App. a", "App. b"]
        self.assertEqual(held(self.working(work_id)), wanted)
        asset = store.Asset(self.asset(work_id)["id"], work_id, self.asset(work_id)["storage_locator"], None, "", "", False)
        count, read_back = materialize.read_native(self.objects, asset)
        self.assertEqual((count, rules.wire(read_back)), (10, mapping))

    def test_bytes_that_already_hold_the_labels_are_only_marked(self) -> None:
        work_id = self.add(pdf(5, native((0, "r", "", 1))))
        before = self.asset(work_id)
        self.save(work_id, None)
        self.assertEqual(self.write_labels(work_id), "marked")
        self.assertEqual(self.asset(work_id), before)
        self.assertTrue(self.read_labels(work_id)["pdf_current"])

    def test_every_save_queues_its_write_and_takes_no_opt_out(self) -> None:
        work_id = self.add(pdf(5, native((0, "r", "", 1))))
        answer = self.save(work_id, [rule(2)], write_to_pdf=False)
        self.assertNotIn("write_to_pdf", answer)
        self.assertEqual(self.queued(), [self.asset(work_id)["id"]])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["", "", "1", "2", "3"])

    def test_removing_every_label_removes_page_labels_from_the_bytes(self) -> None:
        work_id = self.add(pdf(3, native((0, "r", "", 1))))
        self.save(work_id, [])
        self.assertEqual(self.write_labels(work_id), "written")
        with pymupdf.open(stream=self.working(work_id), filetype="pdf") as doc:
            self.assertEqual(doc.get_page_labels(), [])

    def test_an_asset_without_a_row_is_left_alone(self) -> None:
        work_id = self.add(pdf(3))
        before = self.asset(work_id)
        self.assertEqual(self.write_labels(work_id), "none")
        self.assertEqual(self.asset(work_id), before)

    def test_the_written_copy_is_linearized_like_an_upload(self) -> None:
        import shutil

        from backend.pdf.pdf_linearize import is_pdf_linearized

        if shutil.which("qpdf") is None:
            self.skipTest("qpdf is not installed")
        work_id = self.add(pdf(4))
        self.save(work_id, [rule(1)])
        with mock.patch.dict(os.environ, {"PRKS_PDF_LINEARIZE": "1"}):
            self.assertEqual(self.write_labels(work_id), "written")
        name = self.asset(work_id)["storage_locator"]
        with self.objects.local_path(StorageKey(NAMESPACE_ASSET_OBJECTS, name)) as path:
            self.assertTrue(is_pdf_linearized(path))
        self.assertEqual(held(self.working(work_id)), ["", "1", "2", "3"])
        # The unlinearized copy was an intermediate of this write.
        self.assertEqual(len(self.claims()), 1)


class MergedWorkTests(PageLabelTestCase):
    def merged(self) -> tuple[str, str]:
        """``(asset_id, work_id)``: a labelled Asset under the Work its own Work was merged into."""
        source, target = self.add(pdf(4)), self.add(pdf(2), "other.pdf")
        self.save(source, [ROMAN])
        moved = self.asset(source)["id"]
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]}, test_key("POST /api/works/{work_id}/merge"))
        (kept,) = self.sql("SELECT m.primary_asset_id AS id FROM prks.works w JOIN prks.manifestations m"
                           " ON m.id = w.primary_manifestation_id WHERE w.id = %s", (target,))
        self.assertNotEqual(kept["id"], moved)
        return moved, target

    def test_a_write_queued_before_a_merge_reaches_the_asset_under_its_new_work(self) -> None:
        moved, target = self.merged()

        self.assertEqual(materialize.run(self.command, self.objects, moved), "written")
        (row,) = self.sql("SELECT work_id, storage_locator FROM prks.assets WHERE id = %s", (moved,))
        self.assertEqual(row["work_id"], target)
        self.assertEqual(held(self.read(row["storage_locator"])), ["i", "ii", "iii", "iv"])
        self.assertEqual(materialize.run(self.command, self.objects, moved), "current")

    def test_a_merged_asset_reads_its_native_labels_again(self) -> None:
        moved, _target = self.merged()
        self.sql("UPDATE prks.asset_page_labels SET native_sha256 = repeat('0', 64) WHERE asset_id = %s", (moved,))

        self.assertEqual(materialize.run(self.command, self.objects, moved), "written")
        (row,) = self.sql("SELECT l.native_sha256 = a.ingest_sha256 AS current FROM prks.asset_page_labels l"
                          " JOIN prks.assets a ON a.id = l.asset_id WHERE a.id = %s", (moved,))
        self.assertTrue(row["current"])


class ConcurrencyTests(PageLabelTestCase):
    def during_the_write(self, act: Callable[[], Any]) -> Any:
        """Patch the labeled-copy write so ``act`` runs once, after the pass read and before it commits."""
        real, done = materialize._labeled, []

        def labeled(*args: Any) -> Any:
            written = real(*args)
            if not done:
                done.append(act())
            return written

        return mock.patch.object(materialize, "_labeled", labeled)

    def test_an_annotation_materialization_during_the_write_is_not_overwritten(self) -> None:
        work_id = self.add(pdf(5))
        canonical = self.edited(work_id)
        self.save(work_id, [rule(1)])
        rendered = pdf(5, text="rendered", highlight=True)
        with self.during_the_write(lambda: self.materialize(work_id, canonical, rendered)):
            self.assertEqual(self.write_labels(work_id), "written")
        after = self.asset(work_id)
        stored = self.working(work_id)
        # The viewer's bytes won the first pass; the second pass labeled them.
        self.assertEqual(shape(stored), shape(rendered))
        self.assertEqual(held(stored), ["", "1", "2", "3", "4"])
        self.assertEqual((after["canonical"], after["materialized"]), (canonical, canonical))
        self.assertTrue(self.read_labels(work_id)["pdf_current"])
        # The copy the first pass wrote was never adopted: it is claimed, and settles.
        self.settle_all()
        self.assertEqual(self.names(), {after["storage_locator"], after["source_locator"]} - {None})

    def test_a_save_gets_its_own_job_while_an_older_job_finishes_on_committed_state(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(1)])
        self.forget_jobs()
        self.save(work_id, [rule(2)])
        self.assertEqual(self.write_labels(work_id), "written")
        older = self.sql("SELECT id FROM prks.jobs WHERE kind = %s AND state = 'queued'", (materialize.KIND,))
        self.assertEqual(len(older), 1)
        real = materialize.enqueue

        def enqueue_then_the_older_job_runs(scope: Any, asset_id: str) -> None:
            real(scope, asset_id)
            # The worker claims the older job now: this save is not committed,
            # so the job sees current bytes, takes no lock, and is done.
            self.assertEqual(self.write_labels(work_id), "current")
            self.sql("DELETE FROM prks.jobs WHERE id = %s", (older[0]["id"],))

        with mock.patch.object(materialize, "enqueue", enqueue_then_the_older_job_runs):
            self.save(work_id, [rule(3, "roman_lower")])
        self.assertEqual(self.queued(), [self.asset(work_id)["id"]])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["", "", "", "i", "ii"])

    def test_a_mapping_saved_during_the_write_is_the_one_written(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(1)])
        with self.during_the_write(lambda: self.save(work_id, [rule(3, "roman_lower")])):
            self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["", "", "", "i", "ii"])
        self.assertTrue(self.read_labels(work_id)["pdf_current"])

    def test_the_viewers_bytes_without_the_labels_get_them_back(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(1)])
        self.write_labels(work_id)
        canonical = self.edited(work_id)
        self.forget_jobs()
        # The viewer rendered from bytes it loaded before the labels were written.
        self.materialize(work_id, canonical, pdf(5, text="rendered", highlight=True))
        self.assertFalse(self.read_labels(work_id)["pdf_current"])
        self.assertEqual(self.queued(), [self.asset(work_id)["id"]])
        self.assertEqual(self.write_labels(work_id), "written")
        after = self.asset(work_id)
        self.assertEqual(held(self.working(work_id)), ["", "1", "2", "3", "4"])
        self.assertEqual((after["canonical"], after["materialized"]), (canonical, canonical))
        self.assertEqual(len(shape(self.working(work_id))["annotations"][2]), 1)

    def test_the_viewers_bytes_with_the_labels_cost_no_second_write(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(1)])
        self.write_labels(work_id)
        canonical = self.edited(work_id)
        rendered = pdf(5, native((0, "", "", 1), (1, "D", "", 1)), text="rendered", highlight=True)
        self.materialize(work_id, canonical, rendered)
        before = self.asset(work_id)
        self.assertEqual(self.write_labels(work_id), "marked")
        self.assertEqual(self.asset(work_id), before)

    def test_a_write_that_stops_before_its_commit_changes_nothing_and_is_done_by_the_next_run(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(1)])
        before = self.asset(work_id)

        def stop(*_args: Any) -> bool:
            raise RuntimeError("the worker stopped")

        with mock.patch.object(materialize, "commit", stop), self.assertRaises(RuntimeError):
            self.write_labels(work_id)
        self.assertEqual(self.asset(work_id), before)
        self.assertFalse(self.read_labels(work_id)["pdf_current"])
        orphans = self.names() - {before["storage_locator"]}
        self.assertEqual(len(orphans), 1)
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["", "1", "2", "3", "4"])
        # Nothing adopted the first copy: the sweep claims it.
        self.sweep()
        self.assertTrue(orphans <= self.claims())

    def test_every_pass_losing_leaves_the_job_to_its_retry(self) -> None:
        work_id = self.add(pdf(5))
        self.save(work_id, [rule(1)])
        real, turn = materialize._labeled, [0]

        def labeled(*args: Any) -> Any:
            written = real(*args)
            turn[0] += 1
            self.save(work_id, [rule(1, "decimal", "", 1 + turn[0])])
            return written

        with mock.patch.object(materialize, "_labeled", labeled), self.assertRaises(materialize.Contended):
            self.write_labels(work_id)
        self.assertEqual(turn[0], materialize.MAX_PASSES)
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id))[1], str(1 + materialize.MAX_PASSES))


class ReplacementTests(PageLabelTestCase):
    def replace(self, work_id: str, data: bytes, **more: Any) -> dict[str, Any]:
        return annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(data), **more)

    def test_a_replacement_drops_the_mapping_and_shows_the_new_files_labels(self) -> None:
        work_id = self.add(pdf(6))
        self.save(work_id, [rule(4)])
        self.write_labels(work_id)
        self.replace(work_id, pdf(3, native((0, "A", "", 1)), text="second edition"))
        self.assertIsNone(self.row(work_id))
        answer = self.read_labels(work_id)
        self.assertEqual((answer["source"], answer["ranges"], answer["page_count"], answer["revision"]),
                         ("pdf", [rule(0, "alpha_upper")], 3, 0))
        self.assertEqual(held(self.working(work_id)), ["A", "B", "C"])

    def test_a_save_made_against_the_replaced_document_is_stale(self) -> None:
        work_id = self.add(pdf(6))
        real = materialize.read_native

        def replaced_meanwhile(*args: Any) -> Any:
            found = real(*args)
            self.replace(work_id, pdf(2, text="second edition"))
            return found

        with mock.patch.object(materialize, "read_native", replaced_meanwhile), self.assertRaises(commands.Stale):
            self.save(work_id, [rule(4)], 0)
        self.assertIsNone(self.row(work_id))

    def test_a_replacement_settled_after_the_path_was_resolved_is_read_again(self) -> None:
        work_id = self.add(pdf(6))
        before = self.read_labels(work_id)
        real = materialize._sha256
        replaced: list[str] = []

        def replaced_first(path: str) -> str:
            if not replaced:
                replaced.append(path)
                self.replace(work_id, pdf(5, text="second edition"))
                self.settle_all()
                self.assertFalse(os.path.exists(path))
            return real(path)

        with mock.patch.object(materialize, "_sha256", replaced_first):
            after = self.read_labels(work_id)
        self.assertEqual(len(replaced), 1)
        self.assertEqual(after["page_count"], 5)
        self.assertNotEqual(after["document_version"], before["document_version"])

    def test_a_mapping_read_from_the_replaced_document_is_stale_at_the_same_revision(self) -> None:
        work_id = self.add(pdf(6))
        before = self.read_labels(work_id)
        self.replace(work_id, pdf(6, text="second edition"))
        after = self.read_labels(work_id)
        self.assertEqual((before["revision"], after["revision"]), (0, 0))
        self.assertNotEqual(before["document_version"], after["document_version"])
        with self.assertRaises(commands.Stale):
            commands.save(self.db, self.ctx, self.objects, work_id,
                          {"base_revision": 0, "base_document_version": before["document_version"],
                           "ranges": [rule(4)]})
        self.assertIsNone(self.row(work_id))
        self.assertEqual(self.save(work_id, [rule(4)])["ranges"], [rule(4)])

    def test_the_same_bytes_uploaded_again_are_another_document(self) -> None:
        data = pdf(6)
        work_id = self.add(data)
        self.save(work_id, [rule(4)])
        open_editor = self.read_labels(work_id)
        self.replace(work_id, data)
        self.save(work_id, [rule(2, "roman_lower")])
        now = self.read_labels(work_id)
        self.assertEqual((open_editor["revision"], now["revision"]), (1, 1))
        self.assertNotEqual(open_editor["document_version"], now["document_version"])
        with self.assertRaises(commands.Stale):
            commands.save(self.db, self.ctx, self.objects, work_id,
                          {"base_revision": 1, "base_document_version": open_editor["document_version"],
                           "ranges": [rule(4)]})
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(2, "roman_lower")])

    def test_a_rewrite_of_the_working_bytes_keeps_the_document_version(self) -> None:
        work_id = self.add(pdf(6, highlight=True))
        before = self.read_labels(work_id)
        self.save(work_id, [rule(4)])
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(self.read_labels(work_id)["document_version"], before["document_version"])

    def test_a_kept_mapping_loses_the_ranges_the_new_document_has_no_page_for(self) -> None:
        work_id = self.add(pdf(6))
        self.save(work_id, [rule(1, "roman_lower"), rule(4)])
        self.write_labels(work_id)
        self.forget_jobs()
        self.replace(work_id, pdf(3, native((0, "A", "", 1)), text="second edition"), keep_page_labels=True)
        self.assertEqual(self.queued(), [self.asset(work_id)["id"]])
        shown = self.read_labels(work_id)
        self.assertEqual((shown["source"], shown["ranges"], shown["native_ranges"], shown["page_count"],
                          shown["pdf_current"]),
                         ("custom", [rule(1, "roman_lower")], [rule(0, "alpha_upper")], 3, False))
        self.assertEqual(self.write_labels(work_id), "written")
        answer = self.read_labels(work_id)
        self.assertEqual((answer["source"], answer["ranges"], answer["native_ranges"], answer["page_count"],
                          answer["pdf_current"]),
                         ("custom", [rule(1, "roman_lower")], [rule(0, "alpha_upper")], 3, True))
        self.assertEqual(held(self.working(work_id)), ["", "i", "ii"])

    def test_a_second_kept_replacement_before_the_job_does_not_bring_a_dropped_range_back(self) -> None:
        work_id = self.add(pdf(6))
        self.save(work_id, [rule(1, "roman_lower"), rule(4)])
        self.write_labels(work_id)
        self.replace(work_id, pdf(3, text="second edition"), keep_page_labels=True)
        kept = self.row(work_id)
        assert kept is not None
        self.assertEqual(kept["custom_ranges"], [rule(1, "roman_lower")])
        self.replace(work_id, pdf(6, native((0, "A", "", 1)), text="third edition"), keep_page_labels=True)
        shown = self.read_labels(work_id)
        self.assertEqual((shown["ranges"], shown["native_ranges"], shown["page_count"], shown["pdf_current"]),
                         ([rule(1, "roman_lower")], [rule(0, "alpha_upper")], 6, False))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(1, "roman_lower")])
        self.assertEqual(held(self.working(work_id)), ["", "i", "ii", "iii", "iv", "v"])

    def test_a_mapping_is_not_kept_for_a_file_whose_pages_cannot_be_read(self) -> None:
        data = pdf(6)
        work_id = self.add(data)
        self.save(work_id, [rule(4)])
        self.write_labels(work_id)
        before, claimed = self.asset(work_id), set(self.claims())
        with self.assertRaises(PageLabelsRefused) as refused:
            self.replace(work_id, b"%PDF-1.4\nnot really a document", keep_page_labels=True)
        self.assertEqual(refused.exception.code, commands.UNREADABLE)
        self.assertEqual(self.asset(work_id), before)
        self.assertEqual(self.read_labels(work_id)["ranges"], [rule(4)])
        self.assertEqual(len(set(self.claims()) - claimed), 1)

    def test_keeping_asks_nothing_of_a_file_when_the_user_set_no_mapping(self) -> None:
        work_id = self.add(pdf(4, native((0, "r", "", 1))))
        self.save(work_id, None)
        self.write_labels(work_id)
        self.replace(work_id, b"%PDF-1.4\nnot really a document", keep_page_labels=True)
        self.assertIsNone(self.row(work_id))
        self.replace(work_id, pdf(3, native((0, "A", "", 1)), text="third edition"), keep_page_labels=True)
        answer = self.read_labels(work_id)
        self.assertEqual((answer["source"], answer["ranges"], answer["revision"], answer["pdf_current"]),
                         ("pdf", [rule(0, "alpha_upper")], 0, True))

    def test_an_edit_before_the_job_starts_from_the_kept_mapping(self) -> None:
        work_id = self.add(pdf(6))
        self.save(work_id, [rule(1, "roman_lower"), rule(4)])
        self.write_labels(work_id)
        self.replace(work_id, pdf(3, text="second edition"), keep_page_labels=True)
        shown = self.read_labels(work_id)
        saved = self.save(work_id, [*shown["ranges"], rule(2)], base=shown["revision"])
        self.assertEqual((saved["source"], saved["ranges"]), ("custom", [rule(1, "roman_lower"), rule(2)]))
        self.assertEqual(self.write_labels(work_id), "written")
        self.assertEqual(held(self.working(work_id)), ["", "i", "1"])

    def test_a_kept_mapping_without_ranges_still_hides_the_new_files_labels(self) -> None:
        work_id = self.add(pdf(4, native((0, "r", "", 1))))
        self.save(work_id, [])
        self.write_labels(work_id)
        self.replace(work_id, pdf(3, native((0, "A", "", 1)), text="second edition"), keep_page_labels=True)
        shown = self.read_labels(work_id)
        self.assertEqual((shown["source"], shown["ranges"], shown["native_ranges"]),
                         ("custom", [], [rule(0, "alpha_upper")]))


class RestoreEnqueueTests(PageLabelTestCase):
    def test_a_restore_enqueues_the_assets_whose_bytes_lag(self) -> None:
        current = self.add(pdf(3), "a.pdf")
        self.save(current, [rule(1)])
        self.write_labels(current)
        lagging = self.add(pdf(4), "b.pdf")
        self.save(lagging, [rule(2)])
        unchecked = self.add(pdf(5), "c.pdf")
        self.materialize(unchecked, self.edited(unchecked), pdf(5, text="rendered", highlight=True))
        self.forget_jobs()
        library_id = self.actor.library_id

        def enqueue(tx: Any) -> None:
            instance_scope(tx)
            materialize.enqueue_for_host(tx, library_id, 0)

        self.db.command(enqueue)
        self.assertEqual(sorted(self.queued()), sorted([self.asset(lagging)["id"], self.asset(unchecked)["id"]]))

    def test_a_restore_enqueues_no_asset_of_another_library(self) -> None:
        other = self.other_actor()
        repaired: dict[str, str] = {}
        for ctx, library_id in ((self.ctx, self.actor.library_id), (other.context, other.library_id)):
            whole = pdf(12, text="page " * 200)
            work_id = works_fixtures.add_work_with_pdf(
                self.db, ctx, self.storage, "damaged.pdf",
                lambda sink, whole=whole: sink.write(whole[:len(whole) // 2]), title="Book")
            shown = require(work_commands.detail(self.db, ctx, work_id))["file_path"]
            annotation_commands.repair_pdf(self.db, ctx, self.objects, work_id, shown)
            repaired[library_id] = self.asset(work_id)["id"]
        for library_id, asset_id in repaired.items():
            self.forget_jobs()

            def enqueue(tx: Any, library_id: str = library_id) -> None:
                instance_scope(tx)
                materialize.enqueue_for_host(tx, library_id, 0)

            self.db.command(enqueue)
            self.assertEqual(self.sql("SELECT library_id, payload->>'asset_id' AS asset_id FROM prks.jobs"),
                             [{"library_id": library_id, "asset_id": asset_id}])

