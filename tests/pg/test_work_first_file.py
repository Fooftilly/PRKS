"""A Work without a file gets one, and a damaged file gets a readable copy (#2202, #2312).

``POST /api/works/{id}/pdf?first=true`` and an import of a processing item
into a Work give the Work its PDF and keep everything else of it. Neither
replaces a file that is there. ``POST /api/works/{id}/pdf/repair`` shows the
pages that can still be read, and keeps the uploaded bytes.
"""

from __future__ import annotations

import io
import os
from typing import Any, Optional
from unittest import mock
from urllib.parse import quote

import pymupdf

from backend.domain.annotations import annotation_commands
from backend.domain.entity_ids import generate
from backend.domain.objects import lifecycle, malware_scan
from backend.domain.objects.lifecycle import Settled
from backend.domain.works import commands
from backend.pdf import pdf_repair
from backend.runtime import restricted_process
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage
from tests.narrowing import require
from tests.pg.harness import fixture_rows
from tests.pg.http_fixtures import Response
from tests.pg.test_http_processing import ProcessingHttpTestCase
from tests.pg.test_objects_replace import sha
from tests.test_malware_scan import StubScanner


def pages(count: int, blank: tuple[int, ...] = ()) -> bytes:
    with pymupdf.open() as document:
        for number in range(count):
            page = document.new_page()
            if number + 1 in blank:
                continue
            for line in range(40):
                page.insert_text((72, 72 + line * 15), f"Page {number + 1}, line {line + 1} of the text")
        out = io.BytesIO()
        document.save(out, deflate=True)
        return out.getvalue()


class FirstFileTestCase(ProcessingHttpTestCase):
    def setUp(self) -> None:
        super().setUp()
        patched = mock.patch.dict(os.environ, {"PRKS_PDF_LINEARIZE": "0"})
        patched.start()
        self.addCleanup(patched.stop)

    def work(self, **fields: Any) -> str:
        body = self.send("POST", "/api/works", {"title": "From a citation list", "year": "1781", **fields})
        self.assertEqual(body.status, 200, body.raw)
        return str(body.body["id"])

    def video(self) -> str:
        return self.work(source_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ", source_kind="video")

    def add(self, work_id: str, data: bytes, query: str = "?first=true") -> Response:
        return self.send("POST", f"/api/works/{work_id}/pdf{query}", data)

    def detail(self, work_id: str) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{work_id}"))

    def revision(self, work_id: str) -> Optional[int]:
        rows = self.sql("SELECT revision FROM prks.entity_revisions WHERE scope_type = 'work-source'"
                        " AND scope_id LIKE %s", (f"%{work_id}%",))
        return rows[0]["revision"] if rows else None

    def sql(self, query: Any, params: Any = None) -> list[Any]:
        return fixture_rows(self.db, query, params)

    def objects(self) -> LocalFilesystemStorage:
        return LocalFilesystemStorage.for_config(require(self.app.storage))

    def names(self) -> set[str]:
        return {key.name for key in self.objects().iter_keys(NAMESPACE_ASSET_OBJECTS)}

    def settle_all(self) -> Any:
        return lifecycle.retry_claims(self.db, self.objects())

    def shown(self, work_id: str) -> bytes:
        return self.get(self.detail(work_id)["file_path"]).raw


class AddPdfTests(FirstFileTestCase):
    def test_a_work_without_a_file_gets_the_pdf_and_keeps_its_details(self) -> None:
        work_id, data = self.work(), pages(2)
        before = self.detail(work_id)
        body = self.ok(self.add(work_id, data))
        after = self.detail(work_id)
        self.assertEqual((after["file_path"], self.shown(work_id)), (body["file_path"], data))
        self.assertEqual([after[name] for name in ("title", "year", "text_content")],
                         [before[name] for name in ("title", "year", "text_content")])
        self.assertEqual(self.revision(work_id), 1)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.jobs WHERE kind = 'text.extract'")[0]["n"], 1)

    def test_a_file_that_is_there_is_never_replaced(self) -> None:
        work_id, first = self.work(), pages(1)
        self.ok(self.add(work_id, first))
        for holder in (work_id, self.video()):
            before = self.detail(holder)
            refused = self.add(holder, pages(3))
            self.assertEqual((refused.status, refused.body["code"]), (409, "WORK_HAS_FILE"), refused.raw)
            self.assertEqual(self.detail(holder), before)
        self.assertEqual(self.shown(work_id), first)

    def test_a_file_added_while_the_bytes_arrive_stays_and_the_late_one_is_removed(self) -> None:
        work_id, first = self.work(), pages(1)
        real = commands.refuse_file
        calls: list[None] = []

        def another_session(row: Any, *saved_from: Any) -> Optional[str]:
            found = real(row, *saved_from)
            if not calls:
                calls.append(None)
                self.ok(self.add(work_id, first))
            return found

        with mock.patch.object(commands, "refuse_file", another_session):
            late = self.add(work_id, pages(3))
        self.assertEqual((late.status, late.body["code"]), (409, "WORK_HAS_FILE"), late.raw)
        self.assertEqual(self.shown(work_id), first)
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})

    def test_a_refused_upload_leaves_the_work_unchanged(self) -> None:
        work_id = self.work()
        before = self.detail(work_id)
        for data, query, status in ((b"<html>not a pdf</html>", "?first=true", 415), (pages(1), "", 404),
                                    (pages(1), "?first=yes", 400), (pages(1), "?first=true&keep_page_labels=true", 400),
                                    (pages(1), "?replaces=paper.pdf", 400),
                                    (pages(1), f"?replaces=/api/assets/{generate('AS')}/content", 400)):
            self.assertEqual(self.add(work_id, data, query).status, status, query)
        self.assertEqual(self.add(generate("W"), pages(1)).status, 404)
        self.assertEqual(self.detail(work_id), before)


class ProcessingItemTests(FirstFileTestCase):
    def import_into(self, item: dict[str, Any], work_id: str, **more: Any) -> Response:
        return self.send("POST", f"/api/processing-items/{item['id']}/import", {"work_id": work_id, **more})

    def test_a_work_takes_the_file_of_a_processing_item_once(self) -> None:
        work_id, data = self.work(), pages(2)
        item = self.upload(data)
        for _attempt in range(2):
            body = self.ok(self.import_into(item, work_id))
            self.assertEqual(body, {"item_id": item["id"], "work_id": work_id, "title": "From a citation list",
                                    "created": False})
        self.assertEqual((self.shown(work_id), self.detail(work_id)["year"]), (data, "1781"))
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"], 1)
        self.refused(self.import_into(item, self.work()), 409, "PROCESSING_ITEM_IMPORTED")

    def test_a_retry_with_the_revision_answers_the_first_import(self) -> None:
        work_id, item = self.work(), self.upload(pages(1))
        first = self.ok(self.import_into(item, work_id, revision=item["revision"]))
        self.assertEqual(self.ok(self.import_into(item, work_id, revision=item["revision"])), first)
        # A new Work is another choice.
        self.refused(self.send("POST", f"/api/processing-items/{item['id']}/import", {"revision": item["revision"]}),
                     409, "REVISION_CONFLICT")

    def test_an_item_stays_in_the_queue_when_the_work_cannot_take_it(self) -> None:
        item = self.upload(pages(1))
        self.refused(self.import_into(item, self.video()), 409, "WORK_HAS_FILE")
        self.refused(self.import_into(item, generate("W")), 409, "WORK_NOT_FOUND")
        self.assertEqual([one["id"] for one in self.ok(self.get("/api/processing-items"))["items"]], [item["id"]])


class RepairTests(FirstFileTestCase):
    def repair(self, work_id: str, shown: Optional[str] = None) -> Response:
        return self.send("POST", f"/api/works/{work_id}/pdf/repair",
                         {"file_path": shown or self.detail(work_id)["file_path"]})

    def test_a_repaired_copy_is_shown_and_the_uploaded_file_stays(self) -> None:
        whole = pages(12)
        damaged = whole[:int(len(whole) * 0.66)]
        work_id = self.work()
        self.ok(self.add(work_id, damaged))
        body = self.ok(self.repair(work_id))
        self.assertTrue(0 < body["pages"] < 12, body)
        with pymupdf.open(stream=self.shown(work_id), filetype="pdf") as copy:
            self.assertEqual(copy.page_count, body["pages"])
            for number in range(copy.page_count):
                self.assertIn(f"Page {number + 1}, line 1 ", copy.load_page(number).get_text())
        (asset,) = self.sql("SELECT source_locator, ingest_sha256 FROM prks.assets WHERE work_id = %s", (work_id,))
        self.assertEqual(asset["ingest_sha256"], sha(damaged))
        self.assertIn(asset["source_locator"], self.names())
        self.settle_all()
        self.assertIn(asset["source_locator"], self.names())

    def text_of_pages(self, work_id: str) -> list[str]:
        with pymupdf.open(stream=self.shown(work_id), filetype="pdf") as copy:
            return [str(copy.load_page(number).get_text())[:7].strip() for number in range(copy.page_count)]

    def test_a_blank_page_stays_and_a_lost_page_leaves_its_place(self) -> None:
        whole = pages(8, blank=(2, 7))
        lost = whole.index(b"/Type/Page/", whole.index(b"/Type/Page/", whole.index(b"/Type/Page/") + 1) + 1)
        self.assertGreater(lost, 0)
        damaged = whole[:lost] + b"X" * 40 + whole[lost + 40:-300]
        work_id = self.work()
        self.ok(self.add(work_id, damaged))
        self.assertEqual(self.ok(self.repair(work_id))["pages"], 7)
        self.assertEqual(self.text_of_pages(work_id),
                         ["Page 1,", "", "", "Page 4,", "Page 5,", "Page 6,", "", "Page 8,"])

    def test_a_file_that_arrives_during_a_repair_stays(self) -> None:
        whole, other = pages(12), pages(3)
        work_id = self.work()
        self.ok(self.add(work_id, whole[:int(len(whole) * 0.66)]))
        lock = annotation_commands.store.lock_for_rewrite
        replaced: list[int] = []

        def late(scope: Any, locked: str) -> Any:
            if not replaced:
                replaced.append(0)
                replaced[0] = self.add(work_id, other, "").status
            return lock(scope, locked)

        with mock.patch.object(annotation_commands.store, "lock_for_rewrite", side_effect=late):
            refused = self.repair(work_id)
        self.assertEqual((refused.status, refused.body["code"]), (409, "ANNOTATION_DOCUMENT_REPLACED"))
        self.assertEqual((replaced, self.shown(work_id)), ([200], other))
        self.settle_all()
        self.assertEqual(self.shown(work_id), other)

    def test_a_page_that_shows_an_earlier_document_changes_nothing(self) -> None:
        work_id, other = self.work(), pages(3)
        shown = self.ok(self.add(work_id, pages(12)[:4000]))["file_path"]
        self.ok(self.add(work_id, other, f"?replaces={quote(shown, safe='')}"))
        before = self.detail(work_id), self.sql("SELECT canonical_annotation_set_revision FROM prks.assets")
        for late in (self.repair(work_id, shown), self.add(work_id, pages(1), f"?replaces={quote(shown, safe='')}")):
            self.assertEqual((late.status, late.body["code"]), (409, "ANNOTATION_DOCUMENT_REPLACED"), late.raw)
        self.assertEqual((self.detail(work_id), self.sql("SELECT canonical_annotation_set_revision FROM prks.assets")),
                         before)
        self.assertEqual(self.shown(work_id), other)

    def test_a_repair_sent_again_is_refused_and_keeps_the_copy(self) -> None:
        whole = pages(12)
        work_id = self.work()
        shown = self.ok(self.add(work_id, whole[:int(len(whole) * 0.66)]))["file_path"]
        self.ok(self.repair(work_id, shown))
        copy = self.detail(work_id)
        again = self.repair(work_id, shown)
        self.assertEqual((again.status, again.body["code"]), (409, "ANNOTATION_DOCUMENT_REPLACED"), again.raw)
        self.assertEqual(self.detail(work_id), copy)

    def test_a_copy_the_malware_scan_refuses_changes_nothing_and_is_deleted(self) -> None:
        whole = pages(12)
        work_id = self.work()
        self.ok(self.add(work_id, whole[:int(len(whole) * 0.66)]))
        before, names = self.detail(work_id), self.names()
        for verdict, status, code in ((malware_scan.Verdict.DETECTED, 422, "MALWARE_DETECTED"),
                                      (malware_scan.Verdict.UNAVAILABLE, 503, "MALWARE_SCAN_INCOMPLETE")):
            required = malware_scan.Settings(malware_scan.Mode.REQUIRED, StubScanner(verdict))
            with self.subTest(code=code), mock.patch.object(malware_scan, "_settings", required):
                refused = self.repair(work_id)
                self.assertEqual((refused.status, refused.body["code"]), (status, code), refused.raw)
                self.assertEqual(self.detail(work_id), before)
                written = self.names() - names
                self.assertEqual(len(written), 1)
                self.assertLessEqual(written, {row["name"] for row in self.sql(
                    "SELECT name FROM prks.object_cleanup_claims")})
                self.settle_all()
                self.assertEqual(self.names(), names)
        self.ok(self.repair(work_id))

    def test_a_viewer_of_the_damaged_file_cannot_write_its_pages_over_the_copy(self) -> None:
        whole = pages(12)
        work_id = self.work()
        self.ok(self.add(work_id, whole[:int(len(whole) * 0.66)]))

        def source() -> str:
            return str(self.ok(self.get(f"/api/works/{work_id}/annotations-snapshot"))["source_sha256"])

        opened = source()
        labels = self.ok(self.get(f"/api/works/{work_id}/page-labels"))
        self.ok(self.repair(work_id))
        now = self.ok(self.get(f"/api/works/{work_id}/annotations-snapshot"))
        repaired = str(now["source_sha256"])
        self.assertNotEqual(repaired, opened)
        self.assertNotEqual(self.ok(self.get(f"/api/works/{work_id}/page-labels"))["document_version"],
                            labels["document_version"])
        copy = self.shown(work_id)
        revision = now["canonical_annotation_set_revision"]

        def export(rendered: str) -> Response:
            return self.send("POST", f"/api/works/{work_id}/pdf?materialized_annotation_set_revision={revision}"
                                     f"&asset_id={now['file_path'].split('/')[3]}&source_sha256={rendered}", pages(12))

        late = export(opened)
        self.assertEqual((late.status, late.body["code"]), (409, "ANNOTATION_DOCUMENT_REPLACED"), late.raw)
        self.assertEqual(self.shown(work_id), copy)
        self.ok(export(repaired))
        self.assertEqual(source(), repaired)
        self.ok(self.add(work_id, whole, ""))
        self.assertEqual(source(), sha(whole))

    def test_a_file_without_a_readable_page_stays_as_it_is(self) -> None:
        damaged = pages(12)[:400]
        work_id = self.work()
        self.ok(self.add(work_id, damaged))
        before = self.detail(work_id)
        refused = self.repair(work_id)
        self.assertEqual((refused.status, refused.body.get("code")), (422, "PDF_NOT_REPAIRABLE"), refused.raw)
        self.assertEqual((self.detail(work_id), self.shown(work_id)), (before, damaged))

    def test_a_repair_needs_a_pdf_and_a_host_that_can_read_it(self) -> None:
        work_id = self.work()
        shown = self.ok(self.add(work_id, pages(1)))["file_path"]
        self.assertEqual(self.repair(self.work(), shown).status, 404)
        for body in ({}, {"file_path": 7}, {"file_path": shown.partition("?")[0]}):
            self.assertEqual(self.send("POST", f"/api/works/{work_id}/pdf/repair", body).status, 400, body)
        with mock.patch.object(pdf_repair.restricted_process, "run",
                               return_value=restricted_process.Outcome("unconfined", {}, None, None)):
            self.assertEqual(self.repair(work_id).status, 503)
