"""Passages on PostgreSQL (#50).

A Passage through the served routes: what the server derives from the Asset,
what it refuses, and what stays as captured through a title edit, a
correction, an annotation delete, a page-label change, a rewrite of the
working bytes, a PDF replacement, a Work merge and a Work delete.
``test_restore_round_trip`` carries Passages through a backup.
"""

from __future__ import annotations

import contextvars
import threading
import time
from dataclasses import replace
from typing import Any, Callable, Optional
from unittest import mock

from backend.domain.annotations import annotation_commands
from backend.domain.annotations import store as annotation_store
from backend.domain.identity.authorization import AccessRefused
from backend.domain.page_labels import commands as page_label_commands
from backend.domain.page_labels import rules as page_label_rules
from backend.domain.passages import commands as passage_commands
from backend.domain.passages import passages, rules
from backend.domain.request_outcomes import RequestKeyReused
from backend.domain.works import merge, work_commands
from backend.pdf.pdf_page_labels import PageLabelsUnavailable
from backend.storage.objects import StorageObjectError
from tests.pg.test_annotations import HIGHLIGHT
from tests.pg.test_annotations_materialize import writing
from tests import works_fixtures
from tests.pg.test_page_labels import ROMAN, PageLabelTestCase, native, pdf
from tests.request_keys import test_key
from tests.route_calls import call_route

_MISSING = "PS-" + "0" * 32
_SOURCE = ("asset_id", "source_sha256", "page_index_start", "page_index_end", "page_label_start",
           "page_label_end", "quote", "prefix", "suffix", "geometry", "capture_method", "capture_detail")


def marks(*pages: int) -> list[dict[str, Any]]:
    return [{"page_index": page, "rects": [[40, 45, 120, 65]]} for page in pages]


class PassageTestCase(PageLabelTestCase):
    def call(self, method: str, target: str, body: Any = None, request_key: Optional[str] = None) -> tuple[int, Any]:
        return call_route(self.library, method, target, body, request_key=request_key)

    def ok(self, method: str, target: str, body: Any = None, status: int = 200) -> Any:
        got, answer = self.call(method, target, body)
        self.assertEqual(got, status, answer)
        return answer

    def refused(self, status: int, code: str, method: str, target: str, body: Any = None) -> None:
        got, answer = self.call(method, target, body)
        self.assertEqual((got, answer.get("code")), (status, code), answer)

    def book(self) -> tuple[str, str]:
        """``(work_id, asset_id)`` of a seven-page PDF: ``i``-``iii``, then ``1``-``4``."""
        work_id = self.add(pdf(7, native((0, "r", "", 1), (3, "D", "", 1))))
        return work_id, self.asset(work_id)["id"]

    def body(self, asset_id: str, first: int = 3, last: Optional[int] = None, **more: Any) -> dict[str, Any]:
        last = first if last is None else last
        return {"asset_id": asset_id, "base_document_version": self.document(asset_id),
                "page_index_start": first, "page_index_end": last, "quote": "page 3", "geometry": marks(*sorted({first, last})), "capture_method": "pdf_text", **more}

    def document(self, asset_id: str) -> str:
        """The ``document_version`` the page-label read names for the Asset's file now."""
        found = self.sql("SELECT work_id FROM prks.assets WHERE id = %s", (asset_id,)) if "\x00" not in asset_id else []
        return self.read_labels(found[0]["work_id"])["document_version"] if found else "0" * 16

    def reading(self, version: tuple[str, str, int]) -> Callable[..., Any]:
        """A read of the pages that names ``version`` for what it saw."""
        real = page_label_commands.of_asset

        def of_asset(*args: Any) -> Any:
            seen = real(*args)
            assert seen is not None
            return replace(seen, version=version)

        return of_asset

    def capture(self, asset_id: str, first: int = 3, last: Optional[int] = None, **more: Any) -> dict[str, Any]:
        return self.ok("POST", "/api/passages", self.body(asset_id, first, last, **more), 201)

    def passage(self, passage_id: str) -> dict[str, Any]:
        return self.ok("GET", f"/api/passages/{passage_id}")

    def ingested(self, asset_id: str) -> str:
        return self.sql("SELECT ingest_sha256 FROM prks.assets WHERE id = %s", (asset_id,))[0]["ingest_sha256"]

    def stored(self) -> int:
        return self.sql("SELECT count(*) AS n FROM prks.passages")[0]["n"]

    def source(self, passage: dict[str, Any]) -> dict[str, Any]:
        return {name: passage[name] for name in _SOURCE}


class CaptureTests(PassageTestCase):
    def test_the_server_derives_the_source_identity_and_the_labels(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id, 2, 3, quote="  page 2\npage 3 ", prefix="before ", suffix=" after",
                            title="  The   turn ", work_id="W-" + "F" * 32, manifestation_id="MF-" + "F" * 32,
                            source_sha256="0" * 64, page_label_start="99")
        self.assertRegex(made["id"], r"^PS-[0-9A-F]{32}$")
        (manifestation,) = self.sql("SELECT manifestation_id AS id FROM prks.assets WHERE id = %s", (asset_id,))
        self.assertEqual(
            {name: made[name] for name in ("work_id", "manifestation_id", "asset_id", "asset_state",
                                           "source_sha256", "source_state")},
            {"work_id": work_id, "manifestation_id": manifestation["id"], "asset_id": asset_id,
             "asset_state": "active", "source_sha256": self.ingested(asset_id), "source_state": "current"})
        self.assertEqual((made["page_label_start"], made["page_label_end"], made["current_page_label_start"],
                          made["current_page_label_end"]), ("iii", "1", "iii", "1"))
        self.assertEqual((made["quote"], made["prefix"], made["suffix"], made["title"]),
                         ("  page 2\npage 3 ", "before ", " after", "The turn"))
        self.assertEqual(made["geometry"], [{"page_index": 2, "rects": [[40.0, 45.0, 120.0, 65.0]]},
                                            {"page_index": 3, "rects": [[40.0, 45.0, 120.0, 65.0]]}])
        self.assertEqual((made["capture_method"], made["capture_detail"], made["annotation_id"],
                          made["corrects_passage_id"], made["corrected_by"], made["revision"]),
                         ("pdf_text", {}, None, None, [], 0))
        self.assertEqual(self.passage(made["id"]), made)
        self.assertEqual(self.ok("GET", f"/api/works/{work_id}/passages"), [made])
        self.assertIsNone(self.row(work_id), "a capture stores no label row")

    def test_a_file_names_its_document_and_the_label_of_each_page(self) -> None:
        work_id, asset_id = self.book()
        self.assertEqual(self.ok("GET", f"/api/assets/{asset_id}/pages"), {
            "asset_id": asset_id, "document_version": self.read_labels(work_id)["document_version"],
            "source_sha256": self.ingested(asset_id),
            "content_url": self.ok("GET", f"/api/works/{work_id}")["file_path"],
            "page_count": 7, "page_labels": ["i", "ii", "iii", "1", "2", "3", "4"]})
        self.refused(404, "not_found", "GET", "/api/assets/AS-" + "0" * 32 + "/pages")
        with mock.patch.object(page_label_commands, "_native", side_effect=StorageObjectError("gone")):
            self.refused(409, "source_unreadable", "GET", f"/api/assets/{self.asset(self.add(pdf(1), 'b.pdf'))['id']}/pages")

    def test_a_file_deleted_during_the_pages_read_is_not_found(self) -> None:
        work_id, asset_id = self.book()
        real = page_label_commands.of_asset

        def deleting(*args: Any) -> Any:
            work_commands.delete(self.db, self.ctx, work_id)
            return real(*args)

        with mock.patch.object(page_label_commands, "of_asset", deleting):
            self.refused(404, "not_found", "GET", f"/api/assets/{asset_id}/pages")

    def test_labels_too_long_to_list_are_left_out_of_the_read_and_still_captured(self) -> None:
        _work_id, asset_id = self.book()
        with mock.patch.object(rules, "LISTED_LABEL_CHARS_MAX", 10):
            self.assertEqual(self.ok("GET", f"/api/assets/{asset_id}/pages")["page_labels"],
                             ["i", "ii", "iii", "1", "2", "3", "4"])
        with mock.patch.object(rules, "LISTED_LABEL_CHARS_MAX", 9):
            read = self.ok("GET", f"/api/assets/{asset_id}/pages")
            self.assertEqual((read["page_count"], read["page_labels"]), (7, []))
            self.assertEqual(self.capture(asset_id, 1)["page_label_start"], "ii")

    def test_no_read_makes_the_label_of_every_page(self) -> None:
        work_id, asset_id = self.book()
        whole = mock.patch.object(page_label_rules, "labels", side_effect=AssertionError("every label made"))
        with whole, mock.patch.object(rules, "LISTED_LABEL_CHARS_MAX", 9):
            self.assertEqual(self.ok("GET", f"/api/assets/{asset_id}/pages")["page_labels"], [])
            made = self.capture(asset_id, 4)
            self.assertEqual((made["page_label_start"], made["current_page_label_start"]), ("2", "2"))
            self.assertEqual(self.passage(made["id"])["current_page_label_start"], "2")
            self.assertEqual(len(self.ok("GET", f"/api/works/{work_id}/passages")), 1)

    def test_passages_of_a_work_are_listed_by_file_and_page(self) -> None:
        work_id, asset_id = self.book()
        late, early = self.capture(asset_id, 5), self.capture(asset_id, 0, capture_method="transcription")
        self.assertEqual([item["id"] for item in self.ok("GET", f"/api/works/{work_id}/passages")],
                         [early["id"], late["id"]])
        self.assertEqual(early["capture_method"], "transcription")
        self.assertEqual(self.ok("GET", f"/api/works/{self.add(pdf(2), 'other.pdf')}/passages"), [])
        self.refused(404, "not_found", "GET", "/api/works/W-" + "0" * 32 + "/passages")
        self.refused(404, "not_found", "GET", f"/api/passages/{_MISSING}")

    def test_passages_made_in_one_second_are_listed_by_id(self) -> None:
        work_id, asset_id = self.book()
        first, second = sorted((self.capture(asset_id, 2), self.capture(asset_id, 2)), key=lambda item: item["id"])
        self.sql("UPDATE prks.passages SET created_at = date_trunc('second', now()) + "
                 "CASE WHEN id = %s THEN interval '0.9 seconds' ELSE interval '0.1 seconds' END "
                 "WHERE id IN (%s, %s)", (first["id"], first["id"], second["id"]))
        listed = self.ok("GET", f"/api/works/{work_id}/passages")
        self.assertEqual(listed[0]["created_at"], listed[1]["created_at"])
        self.assertEqual([item["id"] for item in listed], [first["id"], second["id"]],
                         "a client orders the listed second, then the id")

    def test_the_ids_of_a_works_passages_are_listed_without_their_text(self) -> None:
        work_id, asset_id = self.book()
        made = sorted((self.capture(asset_id, 2)["id"], self.capture(asset_id, 0)["id"]))
        self.assertEqual(self.ok("GET", f"/api/works/{work_id}/passage-ids"), {"ids": made})
        self.assertEqual(self.ok("GET", f"/api/works/{self.add(pdf(2), 'other.pdf')}/passage-ids"), {"ids": []})
        self.refused(404, "not_found", "GET", "/api/works/W-" + "0" * 32 + "/passage-ids")
        other = self.other_actor().context
        self.assertIsNone(passage_commands.ids_of_work(self.db, other, work_id))

    def test_each_library_reads_only_the_pages_of_its_own_files(self) -> None:
        _work_id, asset_id = self.book()
        other = self.other_actor().context
        theirs = self.asset(works_fixtures.add_work_with_pdf(self.db, other, self.storage, "theirs.pdf",
                                                             lambda sink: sink.write(pdf(2)), title="Theirs"))["id"]
        mine = self.ok("GET", f"/api/assets/{asset_id}/pages")
        seen = passage_commands.pages(self.db, other, self.objects, theirs)
        assert seen is not None
        self.assertEqual((seen["asset_id"], seen["source_sha256"], seen["page_count"]),
                         (theirs, self.ingested(theirs), 2))
        self.assertIn(theirs, seen["content_url"])
        self.assertNotEqual(seen["source_sha256"], mine["source_sha256"])
        self.assertIsNone(passage_commands.pages(self.db, other, self.objects, asset_id))
        self.refused(404, "not_found", "GET", f"/api/assets/{theirs}/pages")
        self.assertEqual(self.ok("GET", f"/api/assets/{asset_id}/pages"), mine)

    def test_another_library_cannot_list_the_passages_of_a_work(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id)
        other = self.other_actor().context
        self.assertIsNone(passage_commands.of_work(self.db, other, self.objects, work_id))
        self.assertEqual([item["id"] for item in self.ok("GET", f"/api/works/{work_id}/passages")], [made["id"]])

    def test_the_same_request_key_answers_the_first_capture(self) -> None:
        _work_id, asset_id = self.book()
        key = "5f0c8d0e-0000-4000-8000-000000000001"
        status, first = self.call("POST", "/api/passages", self.body(asset_id), request_key=key)
        again = self.call("POST", "/api/passages", self.body(asset_id), request_key=key)
        self.assertEqual((status, again[1]["id"]), (201, first["id"]))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.passages")[0]["n"], 1)
        with self.assertRaises(RequestKeyReused):
            self.call("POST", "/api/passages", self.body(asset_id, 4), request_key=key)

    def test_a_capture_is_refused_for_a_source_it_cannot_anchor(self) -> None:
        work_id, asset_id = self.book()
        self.refused(404, "source_not_found", "POST", "/api/passages", self.body("AS-" + "0" * 32))
        self.refused(404, "source_not_found", "POST", "/api/passages", self.body("not an id"))
        broken = self.asset(self.add(b"%PDF-1.4\nnot really a document", "broken.pdf"))["id"]
        self.refused(409, "source_unreadable", "POST", "/api/passages", self.body(broken, 0))
        self.sql("UPDATE prks.assets SET state = 'trashed' WHERE id = %s", (asset_id,))
        self.refused(409, "source_unavailable", "POST", "/api/passages", self.body(asset_id))
        self.sql("UPDATE prks.assets SET state = 'active' WHERE id = %s", (asset_id,))
        self.assertEqual(self.ok("GET", f"/api/works/{work_id}/passages"), [])

    def test_pages_geometry_text_and_capture_method_are_checked(self) -> None:
        _work_id, asset_id = self.book()
        cases: list[tuple[int, str, dict[str, Any]]] = [
            (400, "page_out_of_range", self.body(asset_id, 7)),
            (400, "page_out_of_range", self.body(asset_id, 6, 7)),
            (400, "invalid_pages", self.body(asset_id, 3, 2, geometry=marks(2, 3))),
            (400, "invalid_pages", self.body(asset_id, -1, 0, geometry=marks(0))),
            (400, "invalid_geometry", self.body(asset_id, geometry=[])),
            (400, "invalid_geometry", self.body(asset_id, geometry=marks(4))),
            (400, "invalid_geometry", self.body(asset_id, 2, 4, geometry=marks(2, 3))),
            (400, "invalid_geometry", self.body(asset_id, 2, 3, geometry=marks(3, 2))),
            (400, "invalid_geometry", self.body(asset_id, geometry=[{"page_index": 3, "rects": []}])),
            (400, "invalid_geometry", self.body(asset_id, geometry=[{"page_index": 3, "rects": [[5, 5, 5, 9]]}])),
            (400, "invalid_geometry", self.body(asset_id, geometry=[{"page_index": 3, "rects": [[0, 0, 1e7, 9]]}])),
            (400, "invalid_geometry", self.body(asset_id, geometry=[
                {"page_index": 3, "rects": [[0, 0, 1, 1]] * (rules.RECTS_MAX + 1)}])),
            (400, "invalid_quote", self.body(asset_id, quote=" \n ")),
            (400, "invalid_quote", self.body(asset_id, quote="x" * (rules.QUOTE_MAX + 1))),
            (400, "invalid_quote", self.body(asset_id, quote="a\x07b")),
            (400, "invalid_request", self.body(asset_id, quote="a\x00b")),
            (400, "invalid_request", self.body("not an id\x00")),
            (400, "invalid_prefix", self.body(asset_id, prefix="x" * (rules.CONTEXT_MAX + 1))),
            (400, "invalid_suffix", self.body(asset_id, suffix="a\x07")),
            (400, "invalid_title", self.body(asset_id, title="x" * (rules.TITLE_MAX + 1))),
            (400, "invalid_capture_method", self.body(asset_id, capture_method="guess")),
            (400, "capture_method_unavailable", self.body(asset_id, capture_method="ocr")),
            (400, "invalid_capture_detail", self.body(asset_id, capture_detail={"engine": "x"})),
        ]
        for status, code, body in cases:
            with self.subTest(code=code, body={k: v for k, v in body.items() if k != "quote"}):
                self.refused(status, code, "POST", "/api/passages", body)
        for body in ({k: v for k, v in self.body(asset_id).items() if k != "quote"},
                     self.body(asset_id, page_index_start="3"),
                     self.body(asset_id, geometry=[{"page_index": 3, "rects": [[0, 0, 1, 1]], "more": 1}])):
            self.assertEqual(self.call("POST", "/api/passages", body)[0], 400)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.passages")[0]["n"], 0)
        self.assertEqual(self.capture(asset_id, quote="x" * rules.QUOTE_MAX)["quote"], "x" * rules.QUOTE_MAX)

    def test_a_coordinate_outside_the_float_range_is_refused(self) -> None:
        for huge in (10 ** 400, -(10 ** 400)):
            with self.assertRaises(rules.PassageError) as refusal:
                rules.geometry([{"page_index": 3, "rects": [[40, 45, huge, 65]]}], 3, 3)
            self.assertEqual(refusal.exception.code, "invalid_geometry")

    def test_a_file_holds_a_bounded_number_of_passages(self) -> None:
        _work_id, asset_id = self.book()
        self.capture(asset_id)
        old, rules.PASSAGES_PER_ASSET_MAX = rules.PASSAGES_PER_ASSET_MAX, 1
        self.addCleanup(setattr, rules, "PASSAGES_PER_ASSET_MAX", old)
        self.refused(409, "too_many_passages", "POST", "/api/passages", self.body(asset_id))

    def test_another_library_and_a_reader_change_nothing(self) -> None:
        _work_id, asset_id = self.book()
        made = self.capture(asset_id)
        reader = self.member_context("reader")
        seen = passage_commands.detail(self.db, reader, self.objects, made["id"])
        assert seen is not None
        self.assertEqual(seen["id"], made["id"])
        with self.assertRaises(AccessRefused):
            passage_commands.update(self.db, reader, self.objects, made["id"], 0, {"title": "x"})
        with self.assertRaises(AccessRefused):
            passage_commands.delete(self.db, reader, made["id"])
        with self.assertRaises(AccessRefused):
            passage_commands.create(self.db, reader, self.objects, self.body(asset_id),
                                    test_key("POST /api/passages"))


class CaptureRaceTests(PassageTestCase):
    def between_read_and_capture(self, change: Callable[[], Any]) -> list[Any]:
        """Runs ``change`` once, after the first read of the pages and before its transaction; the reads."""
        real = page_label_commands.of_asset
        reads: list[Any] = []

        def of_asset(*args: Any) -> Any:
            seen = real(*args)
            if not reads:
                change()
            reads.append(seen)
            return seen

        patcher = mock.patch.object(page_label_commands, "of_asset", of_asset)
        patcher.start()
        self.addCleanup(patcher.stop)
        return reads

    def test_a_file_replaced_during_the_capture_refuses_it(self) -> None:
        work_id, asset_id = self.book()
        reads = self.between_read_and_capture(lambda: annotation_commands.replace_pdf(
            self.db, self.ctx, self.objects, work_id, writing(pdf(7, text="other"))))
        self.refused(409, "source_changed", "POST", "/api/passages", self.body(asset_id, 6))
        self.assertEqual((len(reads), self.stored()), (1, 0))
        made = self.capture(asset_id, 1)
        self.assertEqual((made["source_state"], made["source_sha256"]), ("current", self.ingested(asset_id)))

    def test_a_selection_made_on_a_file_since_replaced_is_refused(self) -> None:
        work_id, asset_id = self.book()
        selected = self.body(asset_id)
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(7, text="other")))
        self.refused(409, "source_changed", "POST", "/api/passages", selected)
        self.refused(400, "invalid_base_document_version", "POST", "/api/passages",
                     {**selected, "base_document_version": ""})
        self.assertEqual(self.stored(), 0)

    def test_a_file_that_cannot_be_opened_refuses_the_capture_and_records_nothing(self) -> None:
        _work_id, asset_id = self.book()
        key = "5f0c8d0e-0000-4000-8000-000000000002"
        body = self.body(asset_id)
        with mock.patch.object(page_label_commands, "of_asset", side_effect=StorageObjectError("gone")):
            status, answer = self.call("POST", "/api/passages", body, request_key=key)
            self.assertEqual((status, answer.get("code"), self.stored()), (409, "source_unreadable", 0), answer)
            self.sql("UPDATE prks.assets SET state = 'trashed' WHERE id = %s", (asset_id,))
            self.refused(409, "source_unavailable", "POST", "/api/passages", body)
            self.sql("UPDATE prks.assets SET state = 'active' WHERE id = %s", (asset_id,))
        self.assertEqual(self.call("POST", "/api/passages", body, request_key=key)[0], 201)

    def test_labels_saved_during_the_capture_are_the_labels_captured(self) -> None:
        work_id, asset_id = self.book()
        reads = self.between_read_and_capture(lambda: self.save(
            work_id, [{"page_index": 0, "style": "decimal", "prefix": "A-", "first_number": 10}]))
        self.assertEqual(self.capture(asset_id, 2)["page_label_start"], "A-12")
        self.assertEqual(len(reads), 2)

    def test_a_file_that_changes_at_every_read_refuses_the_capture(self) -> None:
        _work_id, asset_id = self.book()
        with mock.patch.object(page_label_commands, "of_asset", self.reading(("other", "document", 0))):
            self.refused(409, "source_changed", "POST", "/api/passages", self.body(asset_id))
        self.assertEqual(self.stored(), 0)

    def test_a_label_longer_than_a_title_is_captured(self) -> None:
        work_id, asset_id = self.book()
        self.save(work_id, [{"page_index": 0, "style": "alpha_lower", "prefix": "", "first_number": 6000}])
        made = self.capture(asset_id, 0)
        self.assertEqual((len(made["page_label_start"]), made["page_label_start"]),
                         (231, self.passage(made["id"])["current_page_label_start"]))

    def test_a_second_capture_waits_for_the_first_and_then_counts_it(self) -> None:
        _work_id, asset_id = self.book()
        old, rules.PASSAGES_PER_ASSET_MAX = rules.PASSAGES_PER_ASSET_MAX, 1
        self.addCleanup(setattr, rules, "PASSAGES_PER_ASSET_MAX", old)
        real = passages.row_or_refuse
        inserted, release = threading.Event(), threading.Event()

        def pausing(*args: Any) -> Any:
            if not inserted.is_set():
                inserted.set()
                release.wait(10)
            return real(*args)

        answers: dict[str, Any] = {}

        def capture(name: str) -> threading.Thread:
            def run() -> None:
                try:
                    answers[name] = passage_commands.create(self.db, self.ctx, self.objects, self.body(asset_id),
                                                            test_key("POST /api/passages"))["source_state"]
                except rules.PassageError as refusal:
                    answers[name] = refusal.code
                except BaseException as error:  # noqa: BLE001 - reported to the test thread
                    answers[name] = error

            # The storage of the acting Library is bound to the test's context.
            thread = threading.Thread(target=contextvars.copy_context().run, args=(run,), name=name)
            thread.start()
            return thread

        with mock.patch.object(passages, "row_or_refuse", pausing):
            threads = [capture("first")]
            self.assertTrue(inserted.wait(10), answers)
            threads.append(capture("second"))
            deadline = time.monotonic() + 10
            waiting = 0
            while not waiting and time.monotonic() < deadline:
                waiting = self.sql("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database()"
                                   " AND wait_event_type = 'Lock'")[0]["n"]
                time.sleep(0.02)
            release.set()
            for thread in threads:
                thread.join(10)
        self.assertEqual(waiting, 1, "the second capture did not wait for the file's row")
        self.assertEqual((answers, self.stored()), ({"first": "current", "second": "too_many_passages"}, 1))

    def test_a_capture_from_an_annotation_waits_for_a_work_delete_without_a_deadlock(self) -> None:
        work_id, asset_id = self.book()
        self.assertEqual(self.create(work_id, HIGHLIGHT)[0], 200)
        body = self.body(asset_id, annotation_id=HIGHLIGHT["id"])
        real = annotation_store.release_work
        released, resume = threading.Event(), threading.Event()

        def pausing(*args: Any) -> None:
            real(*args)
            released.set()
            resume.wait(10)

        answers: dict[str, Any] = {}

        def start(name: str, act: Callable[[], Any]) -> threading.Thread:
            def run() -> None:
                try:
                    answers[name] = act()
                except rules.PassageError as refusal:
                    answers[name] = refusal.code
                except BaseException as error:  # noqa: BLE001 - reported to the test thread
                    answers[name] = error

            thread = threading.Thread(target=contextvars.copy_context().run, args=(run,), name=name)
            thread.start()
            return thread

        def deadlocks() -> int:
            return self.sql("SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()")[0]["n"]

        before = deadlocks()
        with mock.patch.object(annotation_store, "release_work", pausing):
            threads = [start("delete", lambda: work_commands.delete(self.db, self.ctx, work_id))]
            self.assertTrue(released.wait(10), answers)
            threads.append(start("capture", lambda: passage_commands.create(
                self.db, self.ctx, self.objects, body, test_key("POST /api/passages"))["id"]))
            deadline = time.monotonic() + 10
            waiting = 0
            while not waiting and time.monotonic() < deadline:
                waiting = self.sql("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database()"
                                   " AND wait_event_type = 'Lock'")[0]["n"]
                time.sleep(0.02)
            resume.set()
            for thread in threads:
                thread.join(10)
        self.assertEqual(waiting, 1, "the capture did not wait for the Work delete")
        self.assertEqual((answers.get("capture"), self.stored()), ("source_not_found", 0), answers)
        self.assertNotIsInstance(answers.get("delete"), BaseException, answers)
        # pg_stat_database is flushed after the transactions end.
        time.sleep(1.2)
        self.assertEqual(deadlocks(), before)

    def test_a_capture_that_waits_for_a_merge_lands_on_the_work_that_keeps_the_file(self) -> None:
        source, asset_id = self.book()
        target = self.add(pdf(2), "other.pdf")
        body = self.body(asset_id)
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        real = merge._write
        written, resume = threading.Event(), threading.Event()

        def pausing(*args: Any) -> None:
            real(*args)
            written.set()
            resume.wait(10)

        answers: dict[str, Any] = {}

        def start(name: str, act: Callable[[], Any]) -> threading.Thread:
            def run() -> None:
                try:
                    answers[name] = act()
                except rules.PassageError as refusal:
                    answers[name] = refusal.code
                except BaseException as error:  # noqa: BLE001 - reported to the test thread
                    answers[name] = error

            thread = threading.Thread(target=contextvars.copy_context().run, args=(run,), name=name)
            thread.start()
            return thread

        with mock.patch.object(merge, "_write", pausing):
            threads = [start("merge", lambda: work_commands.merge_works(
                self.db, self.ctx, source, target, preview["plan_token"],
                {name: "target" for name in preview["choices"]}, test_key("POST /api/works/{work_id}/merge")))]
            self.assertTrue(written.wait(10), answers)
            threads.append(start("capture", lambda: passage_commands.create(
                self.db, self.ctx, self.objects, body, test_key("POST /api/passages"))))
            deadline = time.monotonic() + 10
            waiting = 0
            while not waiting and time.monotonic() < deadline:
                waiting = self.sql("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database()"
                                   " AND wait_event_type = 'Lock'")[0]["n"]
                time.sleep(0.02)
            resume.set()
            for thread in threads:
                thread.join(10)
        self.assertEqual(waiting, 1, "the capture did not wait for the merge")
        made = answers.get("capture")
        assert isinstance(made, dict), answers
        self.assertEqual((made["work_id"], made["asset_id"]), (target, asset_id))


class EditTests(PassageTestCase):
    def test_only_the_title_changes_and_only_on_the_revision_read(self) -> None:
        _work_id, asset_id = self.book()
        made = self.capture(asset_id)
        target = f"/api/passages/{made['id']}"
        named = self.ok("PATCH", target, {"base_revision": 0, "title": " Key   passage ", "quote": "Other words",
                                          "page_index_start": 0, "asset_id": "AS-" + "0" * 32})
        self.assertEqual((named["title"], named["revision"]), ("Key passage", 1))
        self.assertEqual(self.source(named), self.source(made))
        self.refused(409, "revision_conflict", "PATCH", target, {"base_revision": 0, "title": "Stale"})
        self.assertEqual(self.ok("PATCH", target, {"base_revision": 1, "title": "Key passage"})["revision"], 1)
        self.refused(400, "nothing_to_update", "PATCH", target, {"base_revision": 1})
        self.refused(400, "invalid_title", "PATCH", target, {"base_revision": 1, "title": "x" * 241})
        self.refused(404, "not_found", "PATCH", f"/api/passages/{_MISSING}", {"base_revision": 0, "title": "x"})
        self.assertEqual(self.ok("DELETE", target), {"status": "deleted"})
        self.refused(404, "not_found", "DELETE", target)
        self.refused(404, "not_found", "GET", target)

    def test_a_correction_is_a_new_passage_on_the_same_file(self) -> None:
        _work_id, asset_id = self.book()
        wrong = self.capture(asset_id, quote="pgae 3")
        right = self.capture(asset_id, corrects_passage_id=wrong["id"])
        self.assertEqual(right["corrects_passage_id"], wrong["id"])
        kept = self.passage(wrong["id"])
        self.assertEqual((kept["quote"], kept["corrected_by"], kept["revision"]), ("pgae 3", [right["id"]], 0))

        other = self.asset(self.add(pdf(4), "other.pdf"))["id"]
        self.refused(404, "corrected_passage_not_found", "POST", "/api/passages",
                     self.body(other, corrects_passage_id=wrong["id"]))
        self.refused(404, "corrected_passage_not_found", "POST", "/api/passages",
                     self.body(asset_id, corrects_passage_id=_MISSING))

        self.ok("DELETE", f"/api/passages/{wrong['id']}")
        after = self.passage(right["id"])
        self.assertIsNone(after["corrects_passage_id"])
        self.assertEqual(self.source(after), self.source(right))


class SourceChangeTests(PassageTestCase):
    def test_deleting_the_annotation_it_came_from_keeps_the_passage(self) -> None:
        work_id, asset_id = self.book()
        self.assertEqual(self.create(work_id, HIGHLIGHT)[0], 200)
        made = self.capture(asset_id, annotation_id=HIGHLIGHT["id"])
        self.assertEqual(made["annotation_id"], HIGHLIGHT["id"])
        self.refused(404, "annotation_not_found", "POST", "/api/passages", self.body(asset_id, annotation_id="gone"))
        self.assertEqual(self.send(self.op("DELETE_PDF_ANNOTATION", work_id, HIGHLIGHT, 0))[0], 200)
        after = self.passage(made["id"])
        self.assertIsNone(after["annotation_id"])
        self.assertEqual(self.source(after), self.source(made))

    def test_new_page_labels_show_beside_the_labels_captured(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id, 2, 3)
        self.save(work_id, [{"page_index": 0, "style": "decimal", "prefix": "A-", "first_number": 10}])
        after = self.passage(made["id"])
        self.assertEqual((after["page_label_start"], after["page_label_end"]), ("iii", "1"))
        self.assertEqual((after["current_page_label_start"], after["current_page_label_end"]), ("A-12", "A-13"))
        self.assertEqual(self.source(after), self.source(made))
        self.assertEqual(self.capture(asset_id, 2)["page_label_start"], "A-12")

    def test_rewrites_of_the_working_bytes_leave_the_passage_current(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id)
        before = self.asset(work_id)["content_sha256"]
        self.save(work_id, [ROMAN])
        self.assertEqual(self.write_labels(work_id), "written")
        labeled = self.asset(work_id)["content_sha256"]
        self.materialize(work_id, self.edited(work_id), pdf(7, text="rendered", highlight=True))
        self.assertEqual(len({before, labeled, self.asset(work_id)["content_sha256"]}), 3)
        self.assertEqual(self.ingested(asset_id), made["source_sha256"])
        after = self.passage(made["id"])
        self.assertEqual((self.source(after), after["source_state"]), (self.source(made), "current"))

    def test_a_replaced_file_keeps_the_passage_and_marks_its_source_replaced(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id, 2, 3)
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(2, text="other")))
        self.assertEqual(self.asset(work_id)["id"], asset_id)
        after = self.passage(made["id"])
        self.assertEqual(self.source(after), self.source(made))
        self.assertEqual((after["source_state"], after["current_page_label_start"], after["current_page_label_end"]),
                         ("replaced", "", ""))
        self.refused(400, "page_out_of_range", "POST", "/api/passages", self.body(asset_id, 3))
        again = self.capture(asset_id, 1)
        self.assertEqual((again["source_state"], again["source_sha256"]),
                         ("current", self.ingested(asset_id)))
        self.assertNotEqual(again["source_sha256"], made["source_sha256"])

    def test_a_passage_reads_when_the_labels_shown_now_cannot_be_derived(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id, 2, 3)
        for revision, failure in enumerate((StorageObjectError("gone"), PageLabelsUnavailable())):
            with self.subTest(failure=type(failure).__name__), \
                    mock.patch.object(page_label_commands, "of_asset", side_effect=failure):
                after = self.passage(made["id"])
                self.assertEqual(self.source(after), self.source(made))
                self.assertEqual((after["current_page_label_start"], after["current_page_label_end"]), ("", ""))
                renamed = self.ok("PATCH", f"/api/passages/{made['id']}",
                                  {"base_revision": revision, "title": f"Kept {revision}"})
                self.assertEqual((renamed["title"], renamed["revision"]), (f"Kept {revision}", revision + 1))
                self.assertEqual(len(self.ok("GET", f"/api/works/{work_id}/passages")), 1)

    def test_a_file_replaced_during_a_read_shows_none_of_its_labels(self) -> None:
        _work_id, asset_id = self.book()
        made = self.capture(asset_id, 2, 3)
        with mock.patch.object(page_label_commands, "of_asset", self.reading(("f" * 64, "document", 0))):
            after = self.passage(made["id"])
        self.assertEqual((after["source_state"], after["current_page_label_start"], after["current_page_label_end"]),
                         ("replaced", "", ""))
        self.assertEqual(self.source(after), self.source(made))

    def test_a_replaced_passage_reads_without_opening_the_file(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id, 2, 3)
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(2, text="other")))
        with mock.patch.object(page_label_commands, "of_asset") as of_asset:
            self.assertEqual(self.passage(made["id"])["source_state"], "replaced")
        of_asset.assert_not_called()

    def test_a_work_merge_moves_the_passage_with_its_file(self) -> None:
        source, asset_id = self.book()
        target = self.add(pdf(2), "other.pdf")
        made = self.capture(asset_id)
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))
        after = self.passage(made["id"])
        self.assertEqual((after["work_id"], after["manifestation_id"]), (target, made["manifestation_id"]))
        self.assertEqual((self.source(after), after["source_state"], after["current_page_label_start"]),
                         (self.source(made), "current", "1"))
        self.assertEqual([item["id"] for item in self.ok("GET", f"/api/works/{target}/passages")], [made["id"]])

    def test_a_file_that_a_merge_moved_names_its_document_for_a_correction(self) -> None:
        source, asset_id = self.book()
        target = self.add(pdf(2), "other.pdf")
        made = self.capture(asset_id)
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))
        pages = self.ok("GET", f"/api/assets/{asset_id}/pages")
        self.assertNotEqual(pages["document_version"], self.read_labels(target)["document_version"])
        again = self.ok("POST", "/api/passages", {
            **self.body(asset_id, corrects_passage_id=made["id"]),
            "base_document_version": pages["document_version"]}, 201)
        self.assertEqual((again["work_id"], again["corrects_passage_id"]), (target, made["id"]))

    def test_deleting_the_work_deletes_its_passages(self) -> None:
        work_id, asset_id = self.book()
        made = self.capture(asset_id)
        self.capture(asset_id, corrects_passage_id=made["id"])
        work_commands.delete(self.db, self.ctx, work_id)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.passages")[0]["n"], 0)
        self.refused(404, "not_found", "GET", f"/api/passages/{made['id']}")
