"""The Processing queue's HTTP routes (L-PR-1 #636; ``docs/postgresql-architecture.md`` §11.5).

``backend/api/processing.py`` served from PostgreSQL the way the cutover will
bind it (:class:`~backend.library.PostgresLibrary` as ``server.db``): a
signed-in owner uploads raw PDFs with an ``Idempotency-Key``, pages the
queue, edits drafts at a revision, previews the bytes with ``Range``, imports
one item or a batch, and deletes. Answers decided before the body was read
close the connection and never wait for the body. The domain's races and
lifecycle are covered by ``tests/pg/test_processing_queue.py``; these tests
cover the HTTP adaptation.
"""

from __future__ import annotations

import http.client
import io
import json
import os
import socket
import tempfile
import time
import uuid
from contextlib import contextmanager
from typing import Any, Iterator, Optional
from unittest import mock
from urllib.parse import quote

from backend.runtime.security_events import Event, Outcome
from backend.api import processing as processing_api
from backend.domain.objects import lifecycle, malware_scan
from backend.domain.processing import limits
from backend.domain.works import internet_archive
from backend.media import pdf_thumbnail
from backend.runtime import outbound
from backend.web import upload_body
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey
from backend.api_contract import processing_items as contract
from backend.library import PostgresLibrary
from tests.narrowing import require
from tests.pg.harness import fixture_rows
from tests.pg.http_fixtures import HttpAuthTestCase, Response
from tests.test_malware_scan import StubScanner
from tests.test_pdf_facts import pdf_file

_MISSING = "PI-" + "0" * 32


def pdf(label: str = "a") -> bytes:
    return b"%PDF-1.4\n% " + label.encode() + b"\n" + b"0" * 64 + b"\n%%EOF\n"


def _conform(body: dict[str, Any]) -> None:
    """Validate a queue answer against its wire model (backend/api_contract/processing_items.py)."""
    if "results" in body:
        contract.ProcessingImportResults.model_validate(body)
    elif "next_cursor" in body:
        contract.ProcessingItemPage.model_validate(body)
    elif "duplicates" in body:
        contract.ProcessingItemUploaded.model_validate(body)
    elif "work_id" in body and "item_id" in body:
        contract.ProcessingItemImported.model_validate(body)
    elif str(body.get("id", "")).startswith("PI-"):
        contract.ProcessingItem.model_validate(body)


class ProcessingHttpTestCase(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        module = self.app
        previous = module.library
        self.addCleanup(setattr, module, "library", previous)
        module.library = PostgresLibrary(self.db, storage=module.storage)
        self.serve()
        self.cookies = self.session_cookie()

    # -- requests ----------------------------------------------------------------------

    def get(self, path: str, cookies: Optional[dict[str, str]] = None,
            headers: Optional[list[tuple[str, str]]] = None) -> Response:
        return self.call("GET", path, cookies=cookies or self.cookies, headers=headers)

    def send(self, method: str, path: str, body: Any = None,
             cookies: Optional[dict[str, str]] = None) -> Response:
        return self.call(method, path, body=body, cookies=cookies or self.cookies, epoch=self.library_epoch())

    def raw_upload(self, data: bytes, *, key: Optional[str] = "", filename: Optional[str] = "paper.pdf",
                   content_type: Optional[str] = "application/pdf", length: Optional[int] = None,
                   send_body: bool = True, epoch: Any = "", cookies: Optional[dict[str, str]] = None,
                   folder_id: Optional[str] = None) -> Response:
        """``POST /api/processing-items`` with exactly the given headers; ``send_body=False`` sends none."""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.putrequest("POST", processing_api.COLLECTION, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", f"127.0.0.1:{self.port}")
            headers = self._request_headers("POST", cookies or self.cookies, [], self.origin,
                                            self.library_epoch() if epoch == "" else epoch)
            for name, value in headers:
                conn.putheader(name, value)
            if key is not None:
                conn.putheader("Idempotency-Key", key or uuid.uuid4().hex)
            if filename is not None:
                conn.putheader("PRKS-Filename", quote(filename))
            if folder_id is not None:
                conn.putheader("PRKS-Folder-Id", folder_id)
            if content_type is not None:
                conn.putheader("Content-Type", content_type)
            conn.putheader("Content-Length", str(len(data) if length is None else length))
            conn.endheaders(data if send_body else None)
            res = conn.getresponse()
            return Response(res.status, list(res.getheaders()), res.read())
        finally:
            conn.close()

    def upload(self, data: Optional[bytes] = None, **kwargs: Any) -> dict[str, Any]:
        res = self.raw_upload(data or pdf(uuid.uuid4().hex), **kwargs)
        self.assertEqual(res.status, 201, res.raw)
        return res.body["item"]

    def ok(self, res: Response, status: int = 200) -> Any:
        self.assertEqual(res.status, status, (res.raw, self.logs.getvalue()[-3000:]))
        if res.header("Content-Type")[:1] == ["application/json; charset=utf-8"] and isinstance(res.body, dict):
            _conform(res.body)
        return res.body

    def not_an_object(self, res: Response) -> None:
        """The dispatcher's common refusal of a body that is not a JSON object (#1424)."""
        self.assertEqual((res.status, res.body), (400, {"error": "JSON object body required",
                                                       "code": "invalid_request"}), res.raw)

    def refused(self, res: Response, status: int, code: str) -> dict[str, Any]:
        self.assertEqual(res.status, status, res.raw)
        self.assertEqual(res.body["code"], code, res.raw)
        refusal = contract.ProcessingItemRefusal.model_validate(res.body)
        self.assertIsNotNone(refusal.message, res.raw)
        return res.body

    def assert_closes(self, res: Response) -> None:
        self.assertEqual([value.lower() for value in res.header("Connection")], ["close"])


class UploadTests(ProcessingHttpTestCase):
    def test_an_upload_creates_an_item_and_a_replay_answers_it_without_reading_the_body(self) -> None:
        data = pdf("one")
        key = uuid.uuid4().hex
        res = self.raw_upload(data, key=key, filename="Über paper.pdf")
        body = self.ok(res, 201)
        item = body["item"]
        self.assertTrue(body["created"])
        self.assertEqual(body["duplicates"], {"items": [], "works": [], "more_items": False, "more_works": False})
        self.assertEqual((item["status"], item["original_filename"], item["byte_size"], item["revision"]),
                         ("ready", "Über paper.pdf", len(data), 0))
        self.assertEqual(item["draft"]["title"], "")
        self.assertEqual(res.header("Connection"), [])

        # The body is never sent: the answer must not wait for it.
        replay = self.raw_upload(data, key=key, send_body=False)
        self.assertEqual(self.ok(replay)["item"]["id"], item["id"])
        self.assertFalse(replay.body["created"])
        self.assert_closes(replay)
        self.assertEqual(self.ok(self.get(f"/api/processing-items/{item['id']}"))["id"], item["id"])

    def test_same_bytes_under_another_key_are_a_new_item_with_a_duplicate_warning(self) -> None:
        data = pdf("same")
        first = self.upload(data, filename="paper.pdf")
        res = self.ok(self.raw_upload(data, filename="paper.pdf"), 201)
        self.assertNotEqual(res["item"]["id"], first["id"])
        self.assertEqual(res["duplicates"]["items"], [{"id": first["id"], "original_filename": "paper.pdf"}])

    def test_refusals_before_the_body_close_the_connection(self) -> None:
        data = pdf()
        cases = [
            (self.raw_upload(data, content_type="application/json", send_body=False), 415,
             "unsupported_media_type"),
            (self.raw_upload(data, key=None, send_body=False), 400, "VALIDATION_ERROR"),
            (self.raw_upload(data, key="bad key!", send_body=False), 400, "VALIDATION_ERROR"),
            (self.raw_upload(data, length=3, send_body=False), 415, "PROCESSING_NOT_A_PDF"),
            (self.raw_upload(data, epoch=None, send_body=False), 400, "LIBRARY_EPOCH_REQUIRED"),
        ]
        for res, status, code in cases:
            with self.subTest(code=code):
                self.refused(res, status, code)
                self.assert_closes(res)
        with mock.patch.dict(os.environ, {"PRKS_MAX_PDF_BYTES": "10"}), \
                mock.patch("backend.web.upload_body.security_events.record") as record:
            res = self.raw_upload(data, send_body=False)
        self.refused(res, 413, "PROCESSING_UPLOAD_TOO_LARGE")
        refused = [call for call in record.call_args_list if call.args[0] is Event.REQUEST_REFUSED]
        self.assertEqual(refused, [mock.call(Event.REQUEST_REFUSED, Outcome.REFUSED, reason="request_too_large",
                                             actor=mock.ANY, library=mock.ANY)])
        self.assertIsNotNone(refused[0].kwargs["actor"])
        self.assert_closes(res)
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])

    def test_a_filename_that_is_not_utf8_is_refused(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.putrequest("POST", processing_api.COLLECTION, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", f"127.0.0.1:{self.port}")
            for name, value in self._request_headers("POST", self.cookies, [], self.origin, self.library_epoch()):
                conn.putheader(name, value)
            conn.putheader("Idempotency-Key", uuid.uuid4().hex)
            conn.putheader("PRKS-Filename", "%FF.pdf")
            conn.putheader("Content-Type", "application/pdf")
            conn.putheader("Content-Length", "100")
            conn.endheaders()
            reply = conn.getresponse()
            self.assertEqual(reply.status, 400)
            self.assertEqual(json.loads(reply.read())["code"], "VALIDATION_ERROR")
        finally:
            conn.close()

    def test_the_malware_scan_policy_decides_what_is_kept(self) -> None:
        Mode, Verdict = malware_scan.Mode, malware_scan.Verdict
        cases = [
            (Mode.REQUIRED, Verdict.DETECTED, 422, malware_scan.DETECTED_CODE),
            (Mode.ON, Verdict.DETECTED, 422, malware_scan.DETECTED_CODE),
            (Mode.REQUIRED, Verdict.UNAVAILABLE, 503, malware_scan.INCOMPLETE_CODE),
            (Mode.REQUIRED, Verdict.FAILED, 503, malware_scan.INCOMPLETE_CODE),
            (Mode.REQUIRED, Verdict.UNKNOWN, 503, malware_scan.INCOMPLETE_CODE),
        ]
        for mode, verdict, status, code in cases:
            with self.subTest(mode=mode, verdict=verdict):
                scanner = StubScanner(verdict)
                data = pdf(uuid.uuid4().hex)
                with mock.patch.object(malware_scan, "_settings", malware_scan.Settings(mode, scanner)):
                    self.refused(self.raw_upload(data), status, code)
                self.assertEqual(scanner.scanned, [data])
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])
        claimed = [StorageKey(NAMESPACE_ASSET_OBJECTS, str(row["name"]))
                   for row in self.run_sql("SELECT name FROM prks.object_cleanup_claims")]
        self.assertEqual(len(claimed), len(cases))
        for mode, verdict in ((Mode.REQUIRED, Verdict.CLEAN), (Mode.ON, Verdict.UNAVAILABLE)):
            with self.subTest(mode=mode, verdict=verdict), \
                    mock.patch.object(malware_scan, "_settings", malware_scan.Settings(mode, StubScanner(verdict))):
                self.upload()
        self.assertEqual(len(self.run_sql("SELECT name FROM prks.object_cleanup_claims")), len(cases))
        objects = LocalFilesystemStorage.for_config(require(self.app.storage))
        for key in claimed:
            self.assertIsNotNone(objects.stat(key))
            self.assertEqual(lifecycle.settle(self.db, objects, key), lifecycle.Settled.REMOVED)
            self.assertIsNone(objects.stat(key))

    def test_no_filename_uses_the_fallback(self) -> None:
        item = self.upload(filename=None)
        self.assertEqual(item["original_filename"], "upload.pdf")

    def test_a_body_that_is_not_a_pdf_or_ends_early_is_refused_and_leaves_no_item(self) -> None:
        self.refused(self.raw_upload(b"<html>not a pdf</html>"), 415, "PROCESSING_NOT_A_PDF")
        # Declares more than it sends, then stops writing.
        head = (
            f"POST {processing_api.COLLECTION} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
            f"Origin: {self.origin}\r\nCookie: prks_session={self.cookies['prks_session']}\r\n"
            f"PRKS-Library-Epoch: {self.library_epoch()}\r\nIdempotency-Key: {uuid.uuid4().hex}\r\n"
            "Content-Type: application/pdf\r\nContent-Length: 500\r\n\r\n"
        ).encode()
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(head + pdf()[:40])
            sock.shutdown(socket.SHUT_WR)
            raw = b""
            while chunk := sock.recv(65536):
                raw += chunk
        # Uvicorn treats the client's end of writing as a disconnect: the
        # upload is abandoned and no answer is sent.
        self.assertEqual(raw, b"")
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])

    def _stalled_upload(self, trickle: bool) -> tuple[bytes, float]:
        """Declare a large body, send its start, then stall (or trickle a byte at a time)."""
        head = (
            f"POST {processing_api.COLLECTION} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
            f"Origin: {self.origin}\r\nCookie: prks_session={self.cookies['prks_session']}\r\n"
            f"PRKS-Library-Epoch: {self.library_epoch()}\r\nIdempotency-Key: {uuid.uuid4().hex}\r\n"
            "Content-Type: application/pdf\r\nContent-Length: 1000000\r\n\r\n"
        ).encode()
        started = time.monotonic()
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(head + pdf()[:40])
            if trickle:
                sock.settimeout(0.1)
                raw = b""
                while not raw:
                    try:
                        raw = sock.recv(65536)
                    except TimeoutError:
                        sock.sendall(b"0")
                sock.settimeout(10)
            else:
                raw = sock.recv(65536)
            while chunk := sock.recv(65536):
                raw += chunk
        return raw, time.monotonic() - started

    def assert_timed_out(self, raw: bytes) -> None:
        status_line, _, rest = raw.partition(b"\r\n")
        self.assertIn(b" 408 ", status_line)
        body = json.loads(rest.partition(b"\r\n\r\n")[2])
        contract.ProcessingItemRefusal.model_validate(body)
        self.assertEqual(body["code"], "PROCESSING_UPLOAD_TIMEOUT")
        self.assertIn(b"connection: close", rest.lower())
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])

    def test_a_stalled_upload_times_out(self) -> None:
        with mock.patch.object(upload_body, "UPLOAD_IDLE_SECONDS", 0.5):
            raw, elapsed = self._stalled_upload(trickle=False)
        self.assert_timed_out(raw)
        self.assertLess(elapsed, 5)

    def test_a_trickling_upload_misses_its_deadline(self) -> None:
        # Each read gets a byte well within the idle timeout; only the deadline ends it.
        with mock.patch.multiple(upload_body, UPLOAD_IDLE_SECONDS=5.0, UPLOAD_GRACE_SECONDS=0.6,
                                 UPLOAD_MIN_BYTES_PER_SECOND=10**12):
            raw, elapsed = self._stalled_upload(trickle=True)
        self.assert_timed_out(raw)
        self.assertLess(elapsed, 4)

    def test_a_deleted_key_is_refused_on_replay(self) -> None:
        key = uuid.uuid4().hex
        item = self.upload(key=key)
        self.ok(self.send("DELETE", f"/api/processing-items/{item['id']}"))
        res = self.refused(self.raw_upload(pdf(), key=key, send_body=False), 409, "PROCESSING_ITEM_DELETED")
        self.assertEqual(res["item"]["status"], "deleted")


class FromArchiveTests(ProcessingHttpTestCase):
    """``POST /api/processing-items/from-archive`` (#2368): the archive is replaced."""

    PATH = processing_api.FROM_ARCHIVE

    def take(self, key: str, body: Any = None, cookies: Optional[dict[str, str]] = None) -> Response:
        return self.call("POST", self.PATH, body=body or {"identifier": "harbour", "file": "a b.pdf"},
                         cookies=cookies or self.cookies, epoch=self.library_epoch(), headers=[("Idempotency-Key", key)])

    def archive(self, sent: Any, length: Optional[int] = None) -> Any:
        """Opens ``sent``: the bytes, or the exception of the open."""
        @contextmanager
        def open_pdf(identifier: str, name: str) -> Iterator[Any]:
            self.asked.append((identifier, name))
            if isinstance(sent, Exception):
                raise sent
            yield outbound.Download(sent if hasattr(sent, "read") else io.BytesIO(sent), length or len(sent), "archive"), length or len(sent)
        self.asked: list[tuple[str, str]] = []
        return mock.patch.object(internet_archive, "open_pdf", open_pdf)

    def items(self) -> list[Any]:
        return self.ok(self.get(processing_api.COLLECTION))["items"]

    def test_a_pdf_is_taken_once_for_a_key(self) -> None:
        data = pdf("archive")
        with self.archive(data):
            first = self.ok(self.take("k1"), 201)
            again = self.ok(self.take("k1"))
        self.assertEqual((first["item"]["original_filename"], first["item"]["byte_size"], first["item"]["status"]),
                         ("a b.pdf", len(data), "ready"))
        self.assertEqual((again["item"]["id"], again["created"]), (first["item"]["id"], False))
        self.assertEqual(self.asked, [("harbour", "a b.pdf")])

    def test_a_download_that_breaks_leaves_nothing_and_the_same_key_repeats_it(self) -> None:
        data = pdf("archive")
        stalled = mock.Mock(read=mock.Mock(side_effect=[data[:5], TimeoutError()]))
        for sent, length in ((data[:20], len(data)), (stalled, len(data)), (internet_archive.Unavailable(), None)):
            with self.subTest(sent=sent), self.archive(sent, length):
                self.refused(self.take("k2"), 502, "ARCHIVE_UNAVAILABLE")
            self.assertEqual(self.items(), [])
        with self.archive(data):
            self.ok(self.take("k2"), 201)

    def test_refusals(self) -> None:
        with self.archive(internet_archive.NotFree()):
            self.refused(self.take("k3"), 409, "ARCHIVE_FILE_NOT_FREE")
        with self.archive(b"<html>Sign in"):
            self.refused(self.take("k3"), 415, "PROCESSING_NOT_A_PDF")
        with self.archive(pdf(), limits.DEFAULT_MAX_BYTES + 1):
            self.refused(self.take("k3"), 413, "PROCESSING_UPLOAD_TOO_LARGE")
        with self.archive(pdf()):
            for body in ({"identifier": "../x", "file": "a.pdf"}, {"identifier": "x", "file": ""}, {"identifier": "x"},
                         {"identifier": "x", "file": "a.pdf", "url": "https://evil.example"}):
                with self.subTest(body=body):
                    self.refused(self.take("k3", body), 400, "VALIDATION_ERROR")
            self.assertEqual(self.take("bad key").status, 400)
        self.assertEqual((self.asked, self.items()), ([], []))

    def test_a_reader_downloads_nothing(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        with self.archive(pdf()):
            self.assertEqual(self.take("k4", cookies=self.session_cookie("Reader")).status, 403)
        self.assertEqual(self.asked, [])


class QueueTests(ProcessingHttpTestCase):
    def test_a_delete_for_a_revision_keeps_an_edited_item(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        self.ok(self.send("PATCH", path, {"revision": 0, "title": "Mine"}))
        for bad in ("x", "-1", "9" * 12):
            self.refused(self.send("DELETE", f"{path}?revision={bad}"), 400, "VALIDATION_ERROR")
        refused = self.refused(self.send("DELETE", f"{path}?revision=0"), 409, "REVISION_CONFLICT")
        self.assertEqual((refused["code"], refused["item"]["draft"]["title"]), ("REVISION_CONFLICT", "Mine"))
        self.assertEqual(self.ok(self.send("DELETE", f"{path}?revision=1"))["status"], "deleted")
        self.assertEqual(self.ok(self.send("DELETE", f"{path}?revision=0"))["status"], "deleted")

    def test_pages(self) -> None:
        ids = [self.upload()["id"] for _ in range(3)]
        first = self.ok(self.get("/api/processing-items?limit=2"))
        self.assertEqual([one["id"] for one in first["items"]], ids[:2])
        self.assertIsNotNone(first["next_cursor"])
        second = self.ok(self.get(f"/api/processing-items?limit=2&cursor={quote(first['next_cursor'])}"))
        self.assertEqual(([one["id"] for one in second["items"]], second["next_cursor"]), (ids[2:], None))
        for query in ("limit=0", "limit=501", "limit=x", "cursor=nope"):
            with self.subTest(query=query):
                self.refused(self.get(f"/api/processing-items?{query}"), 400, "VALIDATION_ERROR")

    def test_markers_are_not_listed_but_are_readable(self) -> None:
        kept = self.upload()
        gone = self.upload()
        self.ok(self.send("DELETE", f"/api/processing-items/{gone['id']}"))
        self.assertEqual([one["id"] for one in self.ok(self.get("/api/processing-items"))["items"]], [kept["id"]])
        self.assertEqual(self.ok(self.get(f"/api/processing-items/{gone['id']}"))["status"], "deleted")
        self.refused(self.get(f"/api/processing-items/{_MISSING}"), 404, "ENTITY_NOT_FOUND")

    def test_edit_at_a_revision(self) -> None:
        item = self.upload()
        tag = self.ok(self.add_tag(self.cookies))
        path = f"/api/processing-items/{item['id']}"
        self.refused(self.send("PATCH", path, {"title": "No revision"}), 400, "VALIDATION_ERROR")
        edited = self.ok(self.send("PATCH", path, {"revision": 0, "title": " Title ", "tags": [{"id": tag["id"]}]}))
        self.assertEqual((edited["revision"], edited["draft"]["title"]), (1, "Title"))
        self.assertEqual([one["id"] for one in edited["draft"]["tags"]], [tag["id"]])
        stale = self.refused(self.send("PATCH", path, {"revision": 0, "title": "Lost"}), 409, "REVISION_CONFLICT")
        self.assertEqual(stale["item"]["draft"]["title"], "Title")
        self.refused(self.send("PATCH", path, {"revision": 1, "status_draft": "Nope"}), 400, "VALIDATION_ERROR")
        self.refused(self.send("PATCH", f"/api/processing-items/{_MISSING}", {"revision": 0}), 404,
                     "ENTITY_NOT_FOUND")

    def test_preview_with_range_and_head(self) -> None:
        data = pdf("preview")
        item = self.upload(data)
        path = f"/api/processing-items/{item['id']}/pdf"
        whole = self.get(path)
        self.assertEqual((whole.status, whole.raw, whole.header("Content-Type")), (200, data, ["application/pdf"]))
        part = self.get(path, headers=[("Range", "bytes=0-4")])
        self.assertEqual((part.status, part.raw), (206, b"%PDF-"))
        self.assertEqual(part.header("Content-Range"), [f"bytes 0-4/{len(data)}"])
        head = self.call("HEAD", path, cookies=self.cookies)
        self.assertEqual((head.status, head.header("Content-Length"), head.raw), (200, [str(len(data))], b""))
        self.assertEqual(self.get(path, headers=[("Range", f"bytes={len(data)}-")]).status, 416)
        tail = self.get(path, headers=[("Range", "bytes=-3")])
        self.assertEqual((tail.status, tail.raw), (206, data[-3:]))
        # Ignored, not refused (RFC 9110 §14): several ranges, or an invalid one.
        for ignored in ("bytes=0-1,4-5", "bytes=5-3", "bytes=+0-4"):
            with self.subTest(range=ignored):
                answer = self.get(path, headers=[("Range", ignored)])
                self.assertEqual((answer.status, answer.raw), (200, data))
        # Two Range field lines are one list of two ranges: ignored too.
        twice = self.get(path, headers=[("Range", "bytes=0-1"), ("Range", "bytes=4-5")])
        self.assertEqual((twice.status, twice.raw), (200, data))
        self.ok(self.send("DELETE", f"/api/processing-items/{item['id']}"))
        self.refused(self.get(path), 404, "ENTITY_NOT_FOUND")
        self.assertEqual(self.call("HEAD", path, cookies=self.cookies).status, 404)
        # Read off the socket: a HEAD refusal has headers only.
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall((f"HEAD {path} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                          f"Cookie: prks_session={self.cookies['prks_session']}\r\n\r\n").encode())
            raw = b""
            while chunk := sock.recv(65536):
                raw += chunk
        head, _, body = raw.partition(b"\r\n\r\n")
        self.assertIn(b" 404 ", head.split(b"\r\n", 1)[0])
        self.assertNotIn(b"Content-Length: 0\r\n", head + b"\r\n")
        self.assertEqual(body, b"")


class ImportAndDeleteTests(ProcessingHttpTestCase):
    def test_an_upload_starts_its_draft_with_the_named_folder_or_without_one_that_is_gone(self) -> None:
        folder = self.ok(self.send("POST", "/api/folders", {"title": "Harbour"}))["id"]
        item = self.upload(folder_id=folder)
        self.assertEqual((item["draft"]["target_folder_id"], item["revision"]), (folder, 0))
        self.ok(self.send("DELETE", f"/api/folders/{folder}"))
        self.assertEqual(self.upload(folder_id=folder)["draft"]["target_folder_id"], "")

    def test_the_picture_of_a_queued_pdf_is_kept_until_the_item_leaves(self) -> None:
        with tempfile.TemporaryDirectory() as folder, open(pdf_file(folder, pages=("Page",)), "rb") as handle:
            data = handle.read()
        thumbs = self.app.thumbs_dir

        def kept(item_id: str) -> list[str]:
            return [name for name in (os.listdir(thumbs) if os.path.isdir(thumbs) else []) if name.startswith(item_id)]

        imported, deleted = self.upload(data), self.upload(data)
        for item in (imported, deleted):
            path = f"/api/processing-items/{item['id']}"
            first = self.get(path + "/thumbnail")
            self.assertEqual((first.status, first.header("Content-Type")), (200, ["image/webp"]))
            self.assertEqual(len(kept(item["id"])), 1)
            with mock.patch.object(pdf_thumbnail, "render_bounded") as render:
                self.assertEqual(self.get(path + "/thumbnail").raw, first.raw)
            render.assert_not_called()
        self.ok(self.send("POST", f"/api/processing-items/{imported['id']}/import", {}), 201)
        self.ok(self.send("DELETE", f"/api/processing-items/{deleted['id']}"))
        for item in (imported, deleted):
            self.assertEqual(kept(item["id"]), [])
            self.refused(self.get(f"/api/processing-items/{item['id']}/thumbnail"), 404, "ENTITY_NOT_FOUND")

    def test_a_picture_rendered_while_the_item_was_deleted_is_not_kept(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"

        def render(*_args: Any) -> pdf_thumbnail.Thumbnail:
            self.ok(self.send("DELETE", path))
            return pdf_thumbnail.Thumbnail("ok", b"image", "webp", 1)

        with mock.patch.object(pdf_thumbnail, "render_bounded", side_effect=render):
            self.assertEqual(self.get(path + "/thumbnail").status, 404)
        self.assertEqual([name for name in os.listdir(self.app.thumbs_dir) if name.startswith(item["id"])], [])

    def test_import_once_then_replay(self) -> None:
        item = self.upload(filename="Paper Title.pdf")
        path = f"/api/processing-items/{item['id']}"
        done = self.ok(self.send("POST", f"{path}/import", {}), 201)
        self.assertEqual((done["item_id"], done["title"], done["created"]), (item["id"], "Paper Title", True))
        again = self.ok(self.send("POST", f"{path}/import", {}))
        self.assertEqual((again["work_id"], again["created"]), (done["work_id"], False))
        work = self.ok(self.get(f"/api/works/{done['work_id']}"))
        self.assertEqual(work["title"], "Paper Title")
        marker = self.ok(self.get(path))
        self.assertEqual((marker["status"], marker["imported_work_id"], marker["draft"]),
                         ("imported", done["work_id"], None))
        self.refused(self.send("PATCH", path, {"revision": marker["revision"], "title": "x"}), 409,
                     "PROCESSING_ITEM_IMPORTED")
        self.refused(self.send("DELETE", path), 409, "PROCESSING_ITEM_IMPORTED")
        self.refused(self.get(f"{path}/pdf"), 404, "ENTITY_NOT_FOUND")

    def test_an_import_files_into_the_chosen_folder_or_refuses_when_it_is_gone(self) -> None:
        folder = self.ok(self.send("POST", "/api/folders", {"title": "Chosen"}))["id"]
        other = self.ok(self.send("POST", "/api/folders", {"title": "Draft's"}))["id"]
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        self.ok(self.send("PATCH", path, {"revision": item["revision"], "target_folder_id": other}))
        done = self.ok(self.send("POST", f"{path}/import", {"target_folder_id": folder}), 201)
        self.assertEqual(self.ok(self.get(f"/api/works/{done['work_id']}"))["folder_id"], folder)

        gone = self.upload()
        gone_path = f"/api/processing-items/{gone['id']}"
        self.ok(self.send("PATCH", gone_path, {"revision": gone["revision"], "target_folder_id": other}))
        self.ok(self.send("DELETE", f"/api/folders/{other}"))
        refused = self.refused(self.send("POST", f"{gone_path}/import", {"target_folder_id": other}), 409,
                               "FOLDER_NOT_FOUND")
        self.assertEqual(refused["item"]["status"], "ready")
        self.assertEqual(self.ok(self.get(gone_path))["status"], "ready")
        self.assertEqual(self.ok(self.send("POST", f"{gone_path}/import", {"target_folder_id": 7}), 400)["code"],
                         "VALIDATION_ERROR")

    def test_an_import_refuses_when_a_named_person_is_gone(self) -> None:
        kept = self.ok(self.send("POST", "/api/persons", {"first_name": "Kept", "last_name": "Person"}))["id"]
        gone = self.ok(self.send("POST", "/api/persons", {"first_name": "Gone", "last_name": "Person"}))["id"]
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        self.ok(self.send("PATCH", path, {"revision": item["revision"], "roles": [
            {"person_id": kept, "role_type": "Author"}, {"person_id": gone, "role_type": "Editor"}]}))
        self.ok(self.send("DELETE", f"/api/persons/{gone}"))
        refused = self.refused(self.send("POST", f"{path}/import", {"person_ids": [kept, gone]}), 409,
                               "PERSON_NOT_FOUND")
        self.assertEqual(refused["item"]["status"], "ready")
        self.assertEqual(self.ok(self.send("POST", f"{path}/import", {"person_ids": "x"}), 400)["code"],
                         "VALIDATION_ERROR")
        work = self.ok(self.send("POST", f"{path}/import", {"person_ids": [kept]}), 201)["work_id"]
        self.assertEqual([one["id"] for one in self.ok(self.get(f"/api/works/{work}"))["roles"]], [kept])

    def test_an_import_creates_the_forms_new_people_with_the_work(self) -> None:
        known = self.ok(self.send("POST", "/api/persons", {"first_name": "Known", "last_name": "Person"}))["id"]
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        draft = self.ok(self.send("PATCH", path, {"revision": item["revision"], "roles": [
            {"person_id": known, "role_type": "Author", "credit_name": ""}]}))
        chosen = {"revision": draft["revision"], "person_ids": [known], "new_people": [
            {"first_name": "Ana", "last_name": "Čolić", "credits": [
                {"position": 0, "role_type": "Author", "credit_name": "A. Čolić"},
                {"position": 2, "role_type": "Editor"}]}]}
        done = self.ok(self.send("POST", f"{path}/import", chosen), 201)
        roles = self.ok(self.get(f"/api/works/{done['work_id']}"))["roles"]
        created = roles[0]["id"]
        self.assertEqual([(one["id"], one["role_type"]) for one in roles],
                         [(created, "Author"), (known, "Author"), (created, "Editor")])
        person = self.ok(self.get(f"/api/persons/{created}"))
        self.assertEqual((person["first_name"], person["last_name"], person["aliases"]),
                         ("Ana", "Čolić", "A. Čolić"))

        # The same choice again answers with the same Work and creates nobody.
        self.assertEqual(self.ok(self.send("POST", f"{path}/import", chosen))["work_id"], done["work_id"])
        others = {**chosen, "new_people": [{**chosen["new_people"][0], "last_name": "Colic"}]}
        self.refused(self.send("POST", f"{path}/import", others), 409, "REVISION_CONFLICT")
        self.assertEqual(len(self.people_named("Ana")), 1)

    def test_a_refused_import_creates_none_of_its_new_people(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        person = {"first_name": "Never", "last_name": "Kept", "credits": [{"position": 0, "role_type": "Author"}]}
        self.refused(self.send("POST", f"{path}/import", {"new_people": [person], "target_folder_id": "F-GONE"}), 409,
                     "FOLDER_NOT_FOUND")
        for wrong in ({**person, "first_name": " ", "last_name": ""}, {**person, "credits": []},
                      {**person, "credits": [{"position": 0, "role_type": "Singer"}]},
                      {**person, "credits": [{"position": 0, "role_type": "Author", "credit_name": "x" * 501}]}):
            with self.subTest(wrong=wrong):
                self.refused(self.send("POST", f"{path}/import", {"new_people": [person, wrong]}), 400,
                             "VALIDATION_ERROR")
        self.assertEqual(self.people_named("Never"), [])
        self.assertEqual(self.ok(self.get(path))["status"], "ready")

    def people_named(self, first_name: str) -> list[dict[str, Any]]:
        return [one for one in self.ok(self.get("/api/persons")) if one["first_name"] == first_name]

    def test_an_import_refuses_when_a_named_tag_is_gone(self) -> None:
        kept = self.ok(self.add_tag(self.cookies, "kept"))["id"]
        gone = self.ok(self.add_tag(self.cookies, "gone"))["id"]
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        self.ok(self.send("PATCH", path, {"revision": item["revision"], "tags": [{"id": kept}, {"id": gone}]}))
        self.ok(self.send("DELETE", f"/api/tags/{gone}"))
        refused = self.refused(self.send("POST", f"{path}/import", {"tag_ids": [kept, gone]}), 409, "TAG_NOT_FOUND")
        self.assertEqual(refused["item"]["status"], "ready")
        work = self.ok(self.send("POST", f"{path}/import", {"tag_ids": [kept]}), 201)["work_id"]
        self.assertEqual([one["id"] for one in self.ok(self.get(f"/api/works/{work}"))["tags"]], [kept])

    def test_an_import_refuses_a_draft_changed_since_the_named_revision(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        mine = self.ok(self.send("PATCH", path, {"revision": item["revision"], "title": "Mine"}))["revision"]
        theirs = self.ok(self.send("PATCH", path, {"revision": mine, "title": "Theirs"}))["revision"]
        refused = self.refused(self.send("POST", f"{path}/import", {"revision": mine}), 409, "REVISION_CONFLICT")
        self.assertEqual((refused["item"]["status"], refused["item"]["revision"]), ("ready", theirs))
        self.assertEqual(self.ok(self.send("POST", f"{path}/import", {"revision": True}), 400)["code"],
                         "VALIDATION_ERROR")
        done = self.ok(self.send("POST", f"{path}/import", {"revision": theirs}), 201)
        # A replay names the revision it imported; another one was not its import.
        self.assertEqual(self.ok(self.send("POST", f"{path}/import", {"revision": theirs}))["work_id"],
                         done["work_id"])
        self.refused(self.send("POST", f"{path}/import", {"revision": mine}), 409, "REVISION_CONFLICT")

    def test_a_form_import_replays_only_its_own_choice(self) -> None:
        folder = self.ok(self.send("POST", "/api/folders", {"title": "Chosen"}))["id"]
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        mine = self.ok(self.send("PATCH", path, {"revision": item["revision"], "target_folder_id": folder}))["revision"]
        # The chosen Folder goes without a new draft revision; the queue imports the item.
        self.ok(self.send("DELETE", f"/api/folders/{folder}"))
        queued = self.ok(self.send("POST", f"{path}/import", {}), 201)
        refused = self.refused(self.send("POST", f"{path}/import", {"revision": mine, "target_folder_id": folder}),
                               409, "REVISION_CONFLICT")
        self.assertEqual((refused["item"]["status"], refused["item"]["imported_work_id"]),
                         ("imported", queued["work_id"]))

        other = self.upload()
        other_path = f"/api/processing-items/{other['id']}"
        done = self.ok(self.send("POST", f"{other_path}/import", {"revision": other["revision"],
                                                                  "target_folder_id": ""}), 201)
        again = self.ok(self.send("POST", f"{other_path}/import", {"revision": other["revision"],
                                                                   "target_folder_id": ""}))
        self.assertEqual((again["work_id"], again["created"]), (done["work_id"], False))
        self.refused(self.send("POST", f"{other_path}/import", {"revision": other["revision"]}), 409,
                     "REVISION_CONFLICT")

    def test_delete_is_idempotent_and_refuses_import(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        marker = self.ok(self.send("DELETE", path))
        self.assertEqual((marker["status"], marker["draft"]), ("deleted", None))
        self.assertEqual(self.ok(self.send("DELETE", path))["status"], "deleted")
        self.refused(self.send("POST", f"{path}/import", {}), 409, "PROCESSING_ITEM_DELETED")
        self.refused(self.send("DELETE", f"/api/processing-items/{_MISSING}"), 404, "ENTITY_NOT_FOUND")

    def test_a_batch_answers_each_item(self) -> None:
        first = self.upload()
        deleted = self.upload()
        second = self.upload()
        self.ok(self.send("DELETE", f"/api/processing-items/{deleted['id']}"))
        ids = [first["id"], deleted["id"], _MISSING, second["id"], first["id"]]
        results = self.ok(self.send("POST", "/api/processing-items/import", {"item_ids": ids}))["results"]
        self.assertEqual([(one["item_id"], one["ok"], one["created"], one["code"]) for one in results], [
            (first["id"], True, True, None),
            (deleted["id"], False, False, "PROCESSING_ITEM_DELETED"),
            (_MISSING, False, False, "ENTITY_NOT_FOUND"),
            (second["id"], True, True, None),
            (first["id"], True, False, None),
        ])
        self.assertEqual(results[1]["item"]["status"], "deleted")
        self.assertEqual(results[0]["work_id"], results[4]["work_id"])
        # A batch sent again answers the Works it made and makes no more.
        again = self.ok(self.send("POST", "/api/processing-items/import", {"item_ids": ids}))["results"]
        self.assertEqual([(one["ok"], one["created"], one["work_id"], one["code"]) for one in again],
                         [(one["ok"], False, one["work_id"], one["code"]) for one in results])
        for body in ({}, {"item_ids": []}, {"item_ids": [1]}, {"item_ids": ["x"] * 501}):
            with self.subTest(body=str(body)[:40]):
                self.refused(self.send("POST", "/api/processing-items/import", body), 400, "VALIDATION_ERROR")

    def test_a_storage_error_on_one_item_leaves_the_batch_its_results(self) -> None:
        ids = [self.upload(pdf(label))["id"] for label in ("a", "b", "c")]
        before = self.ok(self.get(f"/api/processing-items/{ids[1]}"))
        (row,) = fixture_rows(self.db, "SELECT object_locator FROM prks.processing_items WHERE id = %s", (ids[1],))
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, row["object_locator"])
        real = LocalFilesystemStorage.stat

        def stat(storage: LocalFilesystemStorage, asked: StorageKey) -> Any:
            if asked == key:
                raise PermissionError(13, "Permission denied", "/private/root/secret.pdf")
            return real(storage, asked)

        with mock.patch.object(LocalFilesystemStorage, "stat", stat):
            results = self.ok(self.send("POST", "/api/processing-items/import", {"item_ids": ids}))["results"]
        self.assertEqual([(one["item_id"], one["ok"], one["created"]) for one in results],
                         [(ids[0], True, True), (ids[1], False, False), (ids[2], True, True)])
        self.assertEqual(results[1], {
            "item_id": ids[1], "ok": False, "work_id": None, "title": None, "created": False,
            "code": "PROCESSING_OBJECT_UNREADABLE",
            "message": "The item's stored file could not be read. Import it again later.", "item": None})
        self.assertEqual(self.ok(self.get(f"/api/processing-items/{ids[1]}")), before)

        again = self.ok(self.send("POST", "/api/processing-items/import", {"item_ids": ids}))["results"]
        self.assertEqual([(one["ok"], one["created"]) for one in again], [(True, False), (True, True), (True, False)])
        self.assertEqual([again[0]["work_id"], again[2]["work_id"]], [results[0]["work_id"], results[2]["work_id"]])
        (works,) = fixture_rows(self.db, "SELECT count(*) AS n FROM prks.works")
        self.assertEqual(works["n"], 3)


class AccessTests(ProcessingHttpTestCase):
    def test_a_reader_lists_and_previews_and_is_refused_every_write(self) -> None:
        item = self.upload()
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        self.assertEqual(len(self.ok(self.get("/api/processing-items", cookies=reader))["items"]), 1)
        self.assertEqual(self.get(f"/api/processing-items/{item['id']}/pdf", cookies=reader).status, 200)
        path = f"/api/processing-items/{item['id']}"
        refused = [
            self.raw_upload(pdf(), cookies=reader, send_body=False),
            self.send("PATCH", path, {"revision": 0, "title": "x"}, cookies=reader),
            self.send("DELETE", path, cookies=reader),
            self.send("POST", f"{path}/import", {}, cookies=reader),
        ]
        for res in refused:
            self.assertEqual(res.status, 403, res.raw)
        self.assert_closes(refused[0])
        self.assertEqual(self.ok(self.get(path))["status"], "ready")

    def test_the_openapi_document_is_served(self) -> None:
        doc = self.ok(self.get("/api/openapi.json"))
        self.assertIn("/api/processing-items/{item_id}/import", doc["paths"])


class RequestSchemaParityTests(ProcessingHttpTestCase):
    """The served OpenAPI document and the live routes accept and refuse the same write bodies.

    Each payload is validated with openapi-core against
    ``/api/openapi.json`` as served, then sent to the live
    route. Where the domain refuses a value the schema leaves open
    (``status_draft``), the case says so.
    """

    def setUp(self) -> None:
        super().setUp()
        from backend.api_contract.openapi import openapi_document
        from tests.openapi_api import served_openapi

        self.assertEqual(self.ok(self.get("/api/openapi.json")), openapi_document())
        self.api = served_openapi()

    def schema_accepts(self, method: str, path: str, body: Any, *, raw: Optional[bytes] = None) -> bool:
        from openapi_core.testing import MockRequest

        data = raw if raw is not None else (None if body is None else json.dumps(body).encode("utf-8"))
        request = MockRequest(cookies={"prks_session": "token"}, host_url=self.origin, method=method.lower(), path=path, data=data,
                              headers={"PRKS-Library-Epoch": "1"}, content_type="application/json")
        try:
            self.api.validate_request(request)
        except Exception:  # noqa: BLE001 - any validation failure means "refused"
            return False
        return True

    def parity(self, method: str, path: str, body: Any, *, valid: bool) -> Response:
        """Assert the schema's verdict on ``body``, send it, and return the live answer."""
        self.assertEqual(self.schema_accepts(method, path, body), valid, body)
        return self.send(method, path, body)

    def test_patch_bodies_agree(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        person = self.ok(self.send("POST", "/api/persons", {"first_name": "Parity", "last_name": "Person"}))["id"]
        tag = self.ok(self.add_tag(self.cookies))["id"]
        # Unknown keys, top-level and nested, are ignored by both; scalars are stringified and trimmed.
        edited = self.ok(self.parity("PATCH", path, {
            "revision": 0, "title": "  Parity  ", "year": 1999, "abs_path": "/elsewhere.pdf",
            "roles": [{"person_id": person, "role_type": "Author", "extra": 1}],
            "tags": [{"id": tag, "extra": True}],
        }, valid=True))
        self.assertEqual((edited["draft"]["title"], edited["draft"]["year"]), ("Parity", "1999"))
        self.assertEqual([one["person_id"] for one in edited["draft"]["roles"]], [person])
        self.assertEqual([one["id"] for one in edited["draft"]["tags"]], [tag])
        # Arrays in draft fields are stringified too.
        edited = self.ok(self.parity("PATCH", path, {"revision": 1, "publisher": ["x"]}, valid=True))
        self.assertEqual(edited["draft"]["publisher"], "['x']")
        # null roles and tags leave them unchanged.
        edited = self.ok(self.parity("PATCH", path, {"revision": 2, "roles": None, "tags": None}, valid=True))
        self.assertEqual([one["person_id"] for one in edited["draft"]["roles"]], [person])
        self.assertEqual([one["id"] for one in edited["draft"]["tags"]], [tag])
        # Entries that are not objects are skipped by both.
        edited = self.ok(self.parity("PATCH", path, {
            "revision": 3, "roles": [None, "Author", [1], {"person_id": person, "role_type": "Author"}],
            "tags": [None, 7],
        }, valid=True))
        self.assertEqual([one["person_id"] for one in edited["draft"]["roles"]], [person])
        self.assertEqual(edited["draft"]["tags"], [])
        # `status` is the legacy spelling of `status_draft`; a page below 1 clears the thumbnail page.
        edited = self.ok(self.parity("PATCH", path, {"revision": 4, "status": "Paused", "thumb_page": 0},
                                     valid=True))
        self.assertEqual((edited["draft"]["status_draft"], edited["draft"]["thumb_page"]), ("Paused", None))
        # A page the column cannot hold is no page, never a database error.
        edited = self.ok(self.parity("PATCH", path, {"revision": 5, "thumb_page": 3}, valid=True))
        self.assertEqual(edited["draft"]["thumb_page"], 3)
        edited = self.ok(self.parity("PATCH", path, {"revision": 6, "thumb_page": 2147483648}, valid=True))
        self.assertIsNone(edited["draft"]["thumb_page"])
        edited = self.ok(self.parity("PATCH", path, {"revision": 7, "thumb_page": "9" * 5000}, valid=True))
        self.assertIsNone(edited["draft"]["thumb_page"])
        # The schema leaves status_draft open; the domain refuses an unknown status.
        self.refused(self.parity("PATCH", path, {"revision": 8, "status_draft": "Nope"}, valid=True), 400,
                     "VALIDATION_ERROR")
        # Refused by both: no or a bad revision, roles or tags that are not arrays, a body that is not an object.
        for body in (
            {"title": "No revision"},
            {"revision": -1},
            {"revision": "5"},
            {"revision": True},
            {"revision": 1.5},
            {"revision": 8, "roles": "Author"},
            {"revision": 8, "tags": {"id": tag}},
        ):
            with self.subTest(body=body):
                self.refused(self.parity("PATCH", path, body, valid=False), 400, "VALIDATION_ERROR")
        # A body that is not an object is the dispatcher's common refusal (#1424).
        self.not_an_object(self.parity("PATCH", path, ["title"], valid=False))
        self.assertEqual(self.ok(self.get(path))["revision"], 8)

    def test_import_bodies_agree(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}/import"
        # The single import takes any JSON object and ignores it; anything
        # else is the dispatcher's common refusal (#1424).
        self.ok(self.parity("POST", path, {}, valid=True), 201)
        again = self.ok(self.parity("POST", path, {"ignored": 1}, valid=True))
        self.assertFalse(again["created"])
        for body in ([1], "x"):
            with self.subTest(body=body):
                self.not_an_object(self.parity("POST", path, body, valid=False))
        second = self.upload()
        batch = "/api/processing-items/import"
        results = self.ok(self.parity("POST", batch, {"item_ids": [second["id"]]}, valid=True))["results"]
        self.assertEqual([(one["item_id"], one["ok"]) for one in results], [(second["id"], True)])
        for body in ({}, {"item_ids": []}, {"item_ids": [1]}, {"item_ids": "x"}, {"item_ids": ["x"] * 501},
                     {"item_ids": [second["id"]], "extra": 1}):
            with self.subTest(body=str(body)[:40]):
                self.refused(self.parity("POST", batch, body, valid=False), 400, "VALIDATION_ERROR")
        self.not_an_object(self.parity("POST", batch, [second["id"]], valid=False))

    def test_no_write_omits_its_json_body(self) -> None:
        item = self.upload()
        path = f"/api/processing-items/{item['id']}"
        for method, write_path in (("PATCH", path), ("POST", f"{path}/import"),
                                   ("POST", "/api/processing-items/import")):
            # The single import reads no body, so its contract marks the body optional;
            # the others require one. Every write still needs the JSON Content-Type.
            optional = write_path == f"{path}/import"
            for raw in (None, b""):
                with self.subTest(method=method, path=write_path, raw=raw):
                    self.assertEqual(self.schema_accepts(method, write_path, None, raw=raw), optional)
            with self.subTest(method=method, path=write_path, live=True):
                res = self.call(method, write_path, cookies=self.cookies, epoch=self.library_epoch())
                self.assertEqual(res.status, 415, res.raw)
        self.assertEqual(self.ok(self.get(path))["status"], "ready")
        # With the JSON Content-Type, the single import's empty body reaches the route.
        def empty_import() -> Any:
            return self.call("POST", f"{path}/import", cookies=self.cookies, epoch=self.library_epoch(),
                             headers=[("Content-Type", "application/json")])
        first = empty_import()
        self.assertEqual(first.status, 201, first.raw)
        self.assertTrue(first.body["created"])
        # A retry with the same empty body answers 200 with the same Work.
        again = empty_import()
        self.assertEqual(again.status, 200, again.raw)
        self.assertFalse(again.body["created"])
        self.assertEqual(again.body["work_id"], first.body["work_id"])


class ServerWithoutAuthTests(HttpAuthTestCase):
    def test_a_server_without_auth_serves_no_queue_route(self) -> None:
        """Without identity (``prks_app`` always starts it) admission refuses every queue route: 503."""
        self.serve(auth=None)
        self.assertEqual(self.call("GET", "/api/processing-items").status, 503)
        res = self.call("POST", "/api/processing-items", headers=[("Content-Type", "application/pdf")])
        self.assertEqual(res.status, 503)
        self.assertEqual(self.call("HEAD", f"/api/processing-items/{_MISSING}/pdf").status, 503)
        res = self.call("POST", f"/api/processing-items/{_MISSING}/import")
        self.assertEqual(res.status, 503)
        self.assertEqual(res.body, {"error": "identity_not_started"})
