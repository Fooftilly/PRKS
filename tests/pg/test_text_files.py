"""Markdown and text files as sources (#2375): from the upload to the search, a highlight and a Passage."""

from __future__ import annotations

import uuid
from typing import Any

from backend.domain.search import text as search_text
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import run_job
from backend.storage.objects import LocalFilesystemStorage
from tests.narrowing import require
from tests.pg.jobs_fixtures import LEASE
from tests.pg.server_api_fixtures import ServerApiTestCase

TEXT = "Prepis razgovora\n\nČuvar svetionika je napisao pismo.\n".encode("cp1250")


class TextFileSourceTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create_pdf_work("Razgovor", "", "razgovor.txt", data=TEXT, content_type="text/plain")["id"]

    def shown(self) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{self.work}"))

    def test_a_text_is_a_source_of_its_own_kind(self) -> None:
        shown = self.shown()
        self.assertEqual((shown["source_kind"], shown["file_path"], shown["doc_type"], shown["book"]["format"], shown["book"]["byte_size"]),
                         ("text", "", "misc", "txt", len(TEXT)))
        answer = self.get(shown["book"]["url"])
        self.assertEqual((answer.raw, answer.header("Content-Type"), answer.header("X-Content-Type-Options")),
                         (TEXT, ["text/plain"], ["nosniff"]))
        self.assertEqual([row["title"] for row in self.ok(self.get("/api/search?q=!type%20markdown"))], ["Razgovor"])
        used = {row["kind"]: row["files"] for row in self.ok(self.get("/api/storage-use"))["kinds"]}
        self.assertEqual((used["text"], used["ebook"]), (1, 0))
        self.assertEqual(self.get(f"/api/works/{self.work}/thumbnail").status, 404)

    def test_the_search_finds_the_letters_of_an_old_encoding(self) -> None:
        registry = REGISTRY.copy()
        search_text.attach(registry, LocalFilesystemStorage.for_config(require(self.storage)))
        while (job := queue.claim(self.db, "test-worker", lease=LEASE)) is not None:
            run_job(self.db, job, registry=registry, lease=LEASE)
        for query in ("%C4%8Duvar&any=1", "!pdf%20%C4%8Duvar"):
            (found,) = self.ok(self.get(f"/api/search?q={query}"))
            self.assertEqual((found["title"], [one["field"] for one in found["matches"]]), ("Razgovor", ["text"]))

    def test_words_are_highlighted_and_kept_as_a_passage(self) -> None:
        asset = self.shown()["primary_asset_id"]
        place = {"start": 18, "end": 34, "cfi": ""}
        mark = {"id": "text-mark-1", "type": 9, "contents": "", "pageIndex": 0, "color": "#ffe066", "custom": {"place": place, "quote": "Čuvar svetionika"}}
        self.ok(self.send("POST", "/api/sync/operations", {
            "op_id": str(uuid.uuid4()), "device_id": str(uuid.uuid4()), "entity_type": "work", "entity_id": self.work,
            "operation": "CREATE_PDF_ANNOTATION", "base_revision": None, "payload": {"annotation_id": mark["id"], "annotation": mark},
            "depends_on": [], "occurred_at": "2026-12-14T00:00:00Z", "created_at": "2026-12-14T00:00:00Z"}))
        (kept,) = self.ok(self.get(f"/api/works/{self.work}/annotations-snapshot"))["items"]
        self.assertEqual((kept["id"], kept["custom"]), ("text-mark-1", mark["custom"]))
        version = self.ok(self.get(f"/api/assets/{asset}/pages"))["document_version"]
        made = self.ok(self.send("POST", "/api/passages", {
            "asset_id": asset, "base_document_version": version, "page_index_start": 0, "page_index_end": 0, "quote": "Čuvar svetionika",
            "prefix": "", "suffix": "", "geometry": [], "capture_method": "reader_text",
            "capture_detail": {**place, "chapter": "", "page_start": "", "page_end": ""}}), 201)
        self.assertEqual((made["quote"], made["source_state"]), ("Čuvar svetionika", "current"))

    def test_a_text_of_one_letter_is_a_text(self) -> None:
        for data, name, kind in ((b"a", "a.txt", "text/plain"), ("\ufeffa".encode("utf-16-le"), "a.md", "text/markdown")):
            self.assertEqual(self.upload_pdf(data, name, kind)["byte_size"], len(data))
        self.assertEqual(self.upload_pdf(b"", "empty.txt", "text/plain", status=415)["code"], "PROCESSING_NOT_A_PDF")

    def test_other_bytes_are_refused(self) -> None:
        for data in (b"\x00\x01\x02\x03 no text", b"\xff\xfe\x01\x00\x02\x00\x41\x00", b"\xfe\xff\xdc\x00\xdc\x01\x00\x41"):
            self.assertEqual(self.upload_pdf(data, "a.md", "text/markdown", status=415)["code"], "PROCESSING_NOT_THE_TEXT")

    def test_a_text_beside_the_main_file_can_take_its_place(self) -> None:
        self.ok(self.call(
            "POST", "/api/processing-items", body=b"# Notes\n", content_type="text/markdown", cookies=self.cookies, epoch=self.library_epoch(),
            headers=[("Idempotency-Key", uuid.uuid4().hex), ("PRKS-Filename", "notes.md"), ("PRKS-Work-Id", self.work)]), 201)
        (file,) = self.ok(self.get(f"/api/works/{self.work}"))["more_files"]["files"]
        self.assertEqual((file["kind"], file["format"], file["may_be_main"]), ("text", "md", True))
