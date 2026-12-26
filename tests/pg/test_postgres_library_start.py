"""A web process serves its Library from PostgreSQL, the only backend (PG-C1 #640, PG-C2 #641).

``python prks_app.py --testing`` runs as a real process: it binds the
PostgreSQL facade, never opens or creates a SQLite catalogue, and its routes
read and write ``prks.*``. The retired ``PRKS_LIBRARY_BACKEND`` is refused
whatever its value (``backend.library_backend``), and so is a root that
still holds a pre-0.8 SQLite catalogue.
"""

from __future__ import annotations

import base64
import contextlib
import http.client
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from typing import Any, Iterator, Optional

from backend.api_contract.operation import EPOCH_SCHEMA
from backend.storage import root_binding
from backend.storage.config import StorageConfig
from backend.web.routing import MUTATION_METHODS, REQUEST_KEY_HEADER
from tests.pg.harness import fixture_rows
from tests.pg.test_readiness import _free_port, _wait_for
from tests.pg.test_root_pairing import RootPairingTestCase
from tests.narrowing import require

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_CATALOGUES = ("prks_data.db", "prks_data_testing.db")


class PostgresLibraryStartTests(RootPairingTestCase):
    def migrated(self) -> str:
        name = self.harness.create_database("pglib")
        self.addCleanup(self.harness.drop_database, name)
        return name

    def environment(self, name: Optional[str], **extra: str) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_") or k == "PRKS_TEST_DATABASE_URL"}
        env["PRKS_EMBEDDED_WORKER"] = "0"
        if name is not None:
            env.update({"PRKS_AUTH": "loopback-owner", "PRKS_DATABASE_URL": self.harness.conninfo(name)})
        env.update(extra)
        return env

    def web(self, env: dict[str, str], root: str, port: int) -> subprocess.Popen[str]:
        return subprocess.Popen(
            [sys.executable, "prks_app.py", "--testing", "--storage-root", root, "--port", str(port)],
            cwd=_PROJECT_DIR, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
        )

    def stop(self, proc: subprocess.Popen[str]) -> None:
        proc.send_signal(signal.SIGTERM)
        _out, err = proc.communicate(timeout=60)
        self.assertEqual(proc.returncode, 0, err)

    def refused_start(self, env: dict[str, str], root: str) -> str:
        proc = self.web(env, root, _free_port())
        _out, err = proc.communicate(timeout=120)
        self.assertEqual(proc.returncode, 2, err)
        return err

    def bootstrapped(self, name: str, root: str) -> None:
        lease = root_binding.acquire_shared_root_lease(root)
        try:
            self.bootstrap(name, root, lease=lease)
        finally:
            lease.release()
        self.close(name)

    @contextlib.contextmanager
    def serving(self, **extra: str) -> Iterator[tuple[str, str, int, dict[str, str]]]:
        """A ready PostgreSQL web process: its database, root, port and the headers a mutation sends."""
        name = self.migrated()
        root = self.new_root()
        self.bootstrapped(name, root)
        with self.started(name, root, **extra) as (port, headers):
            yield name, root, port, headers

    @contextlib.contextmanager
    def started(self, name: str, root: str, **extra: str) -> Iterator[tuple[int, dict[str, str]]]:
        """One more web process on a bootstrapped Library: its port and mutation headers."""
        port = _free_port()
        proc = self.web(self.environment(name, **extra), root, port)
        try:
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            _status, session, _headers = self.call(port, "GET", "/api/session")
            yield port, {"Origin": f"http://127.0.0.1:{port}",
                         "PRKS-Library-Epoch": str(session["library"]["epoch"])}
        finally:
            self.stop(proc)

    def call(self, port: int, method: str, path: str, body: Any = None,
             headers: Optional[dict[str, str]] = None) -> tuple[int, Any, dict[str, str]]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            sent = dict(headers or {})
            if method in MUTATION_METHODS:
                sent.setdefault(REQUEST_KEY_HEADER, str(uuid.uuid4()))
            payload = None
            if isinstance(body, bytes):
                payload = body
                sent["Content-Type"] = "application/pdf"
            elif body is not None:
                payload = json.dumps(body).encode("utf-8")
                sent["Content-Type"] = "application/json"
            conn.request(method, path, body=payload, headers=sent)
            res = conn.getresponse()
            raw = res.read()
            sent_back = {k.lower(): v for k, v in res.getheaders()}
            if not raw:
                return res.status, None, sent_back
            if "json" not in sent_back.get("content-type", "json"):
                return res.status, raw.decode("utf-8", "replace"), sent_back
            return res.status, json.loads(raw), sent_back
        finally:
            conn.close()

    def test_the_web_process_serves_works_from_postgresql(self) -> None:
        name = self.migrated()
        root = self.new_root()
        self.bootstrapped(name, root)
        port = _free_port()
        proc = self.web(self.environment(name), root, port)
        try:
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            status, session, _headers = self.call(port, "GET", "/api/session")
            self.assertEqual(status, 200, session)
            epoch = str(session["library"]["epoch"])
            self.assertEqual(session["library"]["content"], "postgres")
            status, created, _headers = self.call(
                port, "POST", "/api/works", {"title": "Served from PostgreSQL"},
                {"Origin": f"http://127.0.0.1:{port}", "PRKS-Library-Epoch": epoch},
            )
            self.assertIn(status, (200, 201), created)
            status, works, _headers = self.call(port, "GET", "/api/works")
            self.assertEqual(status, 200, works)
            self.assertEqual([w["title"] for w in works], ["Served from PostgreSQL"])
            db = self.db(name)
            rows = fixture_rows(db, "SELECT title FROM prks.works")
            self.assertEqual([r["title"] for r in rows], ["Served from PostgreSQL"])
            origin = {"Origin": f"http://127.0.0.1:{port}", "PRKS-Library-Epoch": epoch}
            # The backup routes are PostgreSQL's: a token nothing published names is unknown,
            # and the SQLite catalogue is never created (checked after the run).
            status, refused, _headers = self.call(port, "GET", "/api/backups/download?token=" + "0" * 32)
            self.assertEqual((status, refused["reason"]), (404, "unknown_token"))
            status, refused, _headers = self.call(port, "POST", "/api/backups/restore",
                                                  {"token": "0" * 32, "confirm": "RESTORE"}, origin)
            self.assertEqual((status, refused["reason"]), (400, "unknown_token"))
            # A file on the shared root is never addressed by its name: the retired route is gone.
            pdfs = StorageConfig.for_testing(root).pdfs_dir
            os.makedirs(pdfs, exist_ok=True)
            with open(os.path.join(pdfs, "loose.pdf"), "wb") as handle:
                handle.write(b"%PDF-1.4\nloose\n%%EOF\n")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
            try:
                conn.request("GET", "/api/pdfs/loose.pdf")
                res = conn.getresponse()
                res.read()
                self.assertEqual(res.status, 404)
            finally:
                conn.close()
        finally:
            self.stop(proc)
        for catalogue in _CATALOGUES:
            self.assertFalse(os.path.lexists(os.path.join(root, catalogue)), catalogue)

    def test_sync_operations_apply_through_postgresql(self) -> None:
        with self.serving() as (name, root, port, headers):
            status, created, _headers = self.call(port, "POST", "/api/works", {"title": "Synced"}, headers)
            self.assertIn(status, (200, 201), created)
            work_id = created["id"]
            device = str(uuid.uuid4())  # a browser the server has never seen

            def op(operation: str, payload: dict[str, Any], base: int) -> dict[str, Any]:
                return {"op_id": str(uuid.uuid4()), "device_id": device, "operation": operation,
                        "entity_type": "work", "entity_id": work_id, "payload": payload,
                        "base_revision": base, "occurred_at": "2026-11-06T10:00:00Z",
                        "created_at": "2026-11-06T10:00:00Z", "depends_on": []}

            title = op("SET_WORK_METADATA_FIELD", {"field": "title", "value": "Renamed offline"}, 0)
            status, acked, _headers = self.call(port, "POST", "/api/sync/operations", title, headers)
            self.assertEqual((status, acked["code"]), (200, "ACKNOWLEDGED"), acked)
            acked_title = acked
            # A replay answers from the ledger.
            self.assertEqual(self.call(port, "POST", "/api/sync/operations", title, headers)[:2],
                             (200, acked))
            status, work, _headers = self.call(port, "GET", f"/api/works/{work_id}")
            self.assertEqual((status, work["title"]), (200, "Renamed offline"))
            # The note ACK carries the refs, still pending: no worker runs here.
            note = op("SET_WORK_RESEARCH_NOTE", {"text": "[[concept:Ethics]]"}, 0)
            status, acked, _headers = self.call(port, "POST", "/api/sync/operations", note, headers)
            self.assertEqual((status, acked["code"]), (200, "ACKNOWLEDGED"), acked)
            self.assertEqual(acked["research_refs"], {"concepts": [], "arguments": [], "pending": True})
            # A stale epoch is refused before anything is applied (§11.4).
            stale = dict(headers, **{"PRKS-Library-Epoch": str(int(headers["PRKS-Library-Epoch"]) + 1)})
            retitle = op("SET_WORK_METADATA_FIELD", {"field": "title", "value": "Stale"}, 1)
            status, refused, _headers = self.call(port, "POST", "/api/sync/operations", retitle, stale)
            self.assertEqual(status, 409, refused)
            # A retry of a ledgered op (a lost ACK) replays at any epoch claim.
            self.assertEqual(self.call(port, "POST", "/api/sync/operations", title, stale)[:2],
                             (200, acked_title))
            # A new op without a claim is still refused by the protocol's fence.
            unclaimed = {k: v for k, v in headers.items() if k != "PRKS-Library-Epoch"}
            status, refused, _headers = self.call(port, "POST", "/api/sync/operations", retitle, unclaimed)
            self.assertEqual((status, refused["code"]), (400, "LIBRARY_EPOCH_REQUIRED"), refused)
            self.assertEqual(self.call(port, "GET", f"/api/works/{work_id}")[1]["title"], "Renamed offline")
            db = self.db(name)
            rows = fixture_rows(db,
                "SELECT d.user_id, count(o.op_id) AS ops FROM prks.devices d"
                " JOIN prks.sync_operations o ON o.user_id = d.user_id AND o.device_id = d.id"
                " WHERE d.id = %s GROUP BY d.user_id",
                (device,))
            self.assertEqual([r["ops"] for r in rows], [2])

    def test_work_routes_read_through_the_facade(self) -> None:
        with self.serving() as (name, root, port, headers):
            _status, created, _headers = self.call(port, "POST", "/api/works", {"title": "Work"}, headers)
            work_id = created["id"]
            status, people, _headers = self.call(port, "GET", f"/api/works/{work_id}/people-state")
            self.assertEqual(status, 200, people)
            status, source, _headers = self.call(port, "GET", f"/api/works/{work_id}/source-state")
            self.assertEqual((status, source["work_id"], source["revision"], source["source_url"]),
                             (200, work_id, 0, ""))
            # An echoed file_path is dropped; the rest of the patch applies.
            status, _body, _headers = self.call(port, "PATCH", f"/api/works/{work_id}",
                                                {"title": "Patched", "file_path": ""}, headers)
            self.assertEqual(status, 200)
            self.assertEqual(self.call(port, "GET", f"/api/works/{work_id}")[1]["title"], "Patched")
            # Changing it is not ported: a 501, never a SQLite fallback.
            status, refused, _headers = self.call(port, "PATCH", f"/api/works/{work_id}",
                                                  {"file_path": "/api/pdfs/elsewhere.pdf"}, headers)
            self.assertEqual((status, refused["code"]), (501, "not_ported"), refused)
            _status, folder, _headers = self.call(port, "POST", "/api/folders", {"title": "Shelf"}, headers)
            # The refusal comes before any part of the PATCH commits: a folder
            # move sent with a retarget is not applied behind the 501.
            before = self.call(port, "GET", f"/api/works/{work_id}/folder-state")[1]
            status, refused, _headers = self.call(
                port, "PATCH", f"/api/works/{work_id}",
                {"folder_id": folder["id"], "file_path": "/api/pdfs/elsewhere.pdf"}, headers)
            self.assertEqual((status, refused["code"]), (501, "not_ported"), refused)
            self.assertEqual(self.call(port, "GET", f"/api/works/{work_id}/folder-state")[1], before)
            self.assertNotEqual(before.get("folder_id"), folder["id"], before)
            # Both exist, so the facade decides: a filed Work stays in its one folder.
            status, body, _headers = self.call(port, "POST", f"/api/folders/{folder['id']}/works",
                                               {"work_id": work_id}, headers)
            self.assertEqual((status, body), (409, {"error": "This file is already in another folder."}))
            self.assertEqual(self.call(port, "POST", "/api/folders/F-missing/works",
                                       {"work_id": work_id}, headers)[0], 404)
            self.assertEqual(self.call(port, "POST", f"/api/folders/{folder['id']}/works",
                                       {"work_id": "W-" + "0" * 32}, headers)[0], 404)

    def test_sqlite_only_routes_never_reach_the_catalogue(self) -> None:
        """The legacy inbox is retired (404); SQLite-only maintenance is a 501."""
        name = self.migrated()
        root = self.new_root()
        self.bootstrapped(name, root)
        port = _free_port()
        proc = self.web(self.environment(name), root, port)
        try:
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            _status, session, _headers = self.call(port, "GET", "/api/session")
            headers = {"Origin": f"http://127.0.0.1:{port}",
                       "PRKS-Library-Epoch": str(session["library"]["epoch"])}
            self.assertEqual(self.call(port, "GET", "/api/processing-files")[0], 404)
            self.assertEqual(self.call(port, "GET", "/api/processing-files/a.pdf/pdf")[0], 404)
            self.assertEqual(self.call(port, "PATCH", "/api/processing-files/a.pdf",
                                       {"title": "T"}, headers)[0], 404)
            self.assertEqual(self.call(port, "POST", "/api/processing-files/a.pdf/import",
                                       {}, headers)[0], 404)
            status, refused, _headers = self.call(port, "POST", "/api/works/linearize-existing-pdfs",
                                                  {}, headers)
            self.assertEqual((status, refused["code"]), (501, "not_ported"), refused)
            # The queue that replaces the inbox answers on the same process.
            status, page, _headers = self.call(port, "GET", "/api/processing-items")
            self.assertEqual((status, page["items"]), (200, []), page)
        finally:
            self.stop(proc)

    def test_pdf_works_upload_replace_and_delete_through_postgresql(self) -> None:
        with self.serving() as (name, root, port, headers):
            first = b"%PDF-1.7\n% first upload\n%%EOF\n"
            work_id = self.pdf_work(port, first, headers)
            status, work, _headers = self.call(port, "GET", f"/api/works/{work_id}")
            self.assertEqual(status, 200, work)
            self.assertTrue(work["file_path"].startswith(f"/api/assets/{work['primary_asset_id']}/content?v="),
                            work["file_path"])
            self.assertEqual(self.pdf(port, work["file_path"]), first)
            second = b"%PDF-1.7\n% replaced\n%%EOF\n"
            status, replaced, _headers = self.call(port, "POST", f"/api/works/{work_id}/pdf", second, headers)
            self.assertEqual((status, replaced["status"]), (200, "success"), replaced)
            self.assertEqual(self.pdf(port, replaced["file_path"]), second)
            status, missing, _headers = self.call(port, "POST", f"/api/works/W-{'0' * 32}/pdf", second, headers)
            self.assertEqual((status, missing), (404, {"error": "Work not found"}))
            # A Work without a managed PDF is told apart from a missing one.
            _status, bare, _headers = self.call(port, "POST", "/api/works", {"title": "No PDF"}, headers)
            status, refused, _headers = self.call(port, "POST", f"/api/works/{bare['id']}/pdf", second, headers)
            self.assertEqual((status, refused), (404, {"error": "Work has no managed PDF"}))
            self.assertEqual(self.call(port, "DELETE", f"/api/works/{bare['id']}", None, headers)[0], 200)
            status, _body, _headers = self.call(port, "DELETE", f"/api/works/{work_id}", None, headers)
            self.assertEqual(status, 200)
            db = self.db(name)
            self.assertEqual(fixture_rows(db, "SELECT count(*) AS n FROM prks.works")[0]["n"], 0)

    def pdf_work(self, port: int, data: bytes, headers: dict[str, str]) -> str:
        """A Work made from ``data`` through Files for Processing; its id."""
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            conn.request("POST", "/api/processing-items", body=data, headers={
                **headers, "Content-Type": "application/pdf", "Idempotency-Key": uuid.uuid4().hex,
                "PRKS-Filename": "paper.pdf"})
            res = conn.getresponse()
            uploaded = json.loads(res.read())
            self.assertEqual(res.status, 201, uploaded)
        finally:
            conn.close()
        item = uploaded["item"]
        status, edited, _headers = self.call(port, "PATCH", f"/api/processing-items/{item['id']}",
                                             {"revision": item["revision"], "title": "Uploaded"}, headers)
        self.assertEqual(status, 200, edited)
        status, imported, _headers = self.call(port, "POST", f"/api/processing-items/{item['id']}/import", {},
                                               headers)
        self.assertEqual(status, 201, imported)
        return imported["work_id"]

    def pdf(self, port: int, path: str) -> bytes:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            conn.request("GET", path)
            res = conn.getresponse()
            body = res.read()
            self.assertEqual(res.status, 200, path)
            return body
        finally:
            conn.close()

    def test_a_stalled_restore_body_holds_nothing_back(self) -> None:
        with self.serving() as (_name, _root, port, headers):
            stalled = socket.create_connection(("127.0.0.1", port), timeout=30)
            try:
                head = [f"POST /api/backups/restore HTTP/1.1", f"Host: 127.0.0.1:{port}",
                        "Content-Type: application/json", "Content-Length: 100"]
                head += [f"{key}: {value}" for key, value in headers.items()]
                # The headers arrive, the body never does.
                stalled.sendall(("\r\n".join(head) + "\r\n\r\n").encode("ascii"))
                status, works, _headers = self.call(port, "GET", "/api/works")
                self.assertEqual(status, 200, works)
                status, created, _headers = self.call(port, "POST", "/api/works", {"title": "Not blocked"},
                                                      headers)
                self.assertIn(status, (200, 201), created)
            finally:
                stalled.close()

    def test_backup_and_restore_round_trip_and_fence_the_old_epoch(self) -> None:
        with self.serving(PRKS_EMBEDDED_WORKER="1") as (name, root, port, headers):
            old_epoch = headers["PRKS-Library-Epoch"]
            _status, kept, _headers = self.call(port, "POST", "/api/works", {"title": "In the backup"}, headers)
            lines = self.ndjson(port, "/api/backups/progress", headers)
            ready = lines[-1]
            self.assertEqual(ready["phase"], "ready", lines)
            archive = self.raw(port, "GET", "/api/backups/download?token=" + ready["token"])
            self.assertGreater(len(archive), 0)
            # A Work made after the backup goes away with the restore.
            _status, later, _headers = self.call(port, "POST", "/api/works", {"title": "After it"}, headers)
            staged = self.raw_json(port, "/api/backups/stage", archive, headers)
            self.assertEqual((staged["verified"], staged["summary"]["works"]), (True, 1), staged)
            _status, overview, _headers = self.call(port, "GET", "/api/backups", None, headers)
            self.assertEqual((overview["library"]["works"], overview["last_backup"]["created_by"] is not None),
                             (2, True), overview)
            self.assertLess(staged["summary"]["created_at"], overview["library"]["changed_at"])
            status, restored, response_headers = self.call(
                port, "POST", "/api/backups/restore", {"token": staged["token"], "confirm": "RESTORE"}, headers)
            self.assertEqual((status, restored["status"]), (200, "restored"), restored)
            self.assertEqual(response_headers.get("prks-library-epoch"), str(restored["epoch"]))
            self.assertRegex(response_headers["prks-library-epoch"], EPOCH_SCHEMA["pattern"])
            self.assertNotEqual(str(restored["epoch"]), old_epoch)
            _status, works, _headers = self.call(port, "GET", "/api/works")
            self.assertEqual([w["id"] for w in works], [kept["id"]])
            # A tab that still holds the old epoch is refused before anything is written (§11.4).
            status, refused, _headers = self.call(port, "PATCH", f"/api/works/{kept['id']}",
                                                  {"title": "Written before the restore"}, headers)
            self.assertEqual((status, refused.get("code")), (409, "LIBRARY_EPOCH_CHANGED"), refused)
            self.assertEqual(self.call(port, "GET", f"/api/works/{kept['id']}")[1]["title"], "In the backup")
            # The staged token was used up.
            status, _body, _headers = self.call(port, "POST", "/api/backups/restore",
                                                {"token": staged["token"], "confirm": "RESTORE"},
                                                dict(headers, **{"PRKS-Library-Epoch": str(restored["epoch"])}))
            self.assertEqual(status, 400)
            del later
            with open(os.path.join(root, "prks-security.log"), encoding="utf-8") as handle:
                events = [json.loads(line) for line in handle]
            backups = [(e["event"], e["outcome"], e.get("reason")) for e in events if e["event"].startswith("backup.")]
            self.assertEqual(backups, [("backup.create", "success", None), ("backup.download", "success", None),
                                       ("backup.upload", "success", None), ("backup.restore", "success", None),
                                       ("backup.restore", "refused", "unknown_token")])
            self.assertTrue(all(e.get("actor") and e.get("library") for e in events if e["event"].startswith("backup.")))
        for catalogue in _CATALOGUES:
            self.assertFalse(os.path.lexists(os.path.join(root, catalogue)), catalogue)

    def test_a_restore_in_one_web_process_fences_the_other(self) -> None:
        """Two web processes on one Library (#1331): what one restores, the
        other reads, and a write the other admitted at the old epoch is
        refused, with no state shared between the two processes."""
        with (self.serving(PRKS_EMBEDDED_WORKER="1") as (name, root, port_a, headers_a),
              self.started(name, root) as (port_b, headers_b)):
            self.assertEqual(headers_a["PRKS-Library-Epoch"], headers_b["PRKS-Library-Epoch"])
            _status, kept, _headers = self.call(port_a, "POST", "/api/works", {"title": "In the backup"}, headers_a)
            ready = self.ndjson(port_a, "/api/backups/progress", headers_a)[-1]
            self.assertEqual(ready["phase"], "ready")
            archive = self.raw(port_a, "GET", "/api/backups/download?token=" + ready["token"])
            status, later, _headers = self.call(port_b, "POST", "/api/works", {"title": "After it"}, headers_b)
            self.assertIn(status, (200, 201), later)
            self.assertEqual(len(self.call(port_a, "GET", "/api/works")[1]), 2)
            staged = self.raw_json(port_a, "/api/backups/stage", archive, headers_a)
            status, restored, _headers = self.call(
                port_a, "POST", "/api/backups/restore", {"token": staged["token"], "confirm": "RESTORE"}, headers_a)
            self.assertEqual((status, restored["status"]), (200, "restored"), restored)
            # The other process reads the restored Library at once...
            self.assertEqual([w["id"] for w in self.call(port_b, "GET", "/api/works")[1]], [kept["id"]])
            # ...refuses its old epoch before writing anything...
            status, refused, _headers = self.call(port_b, "PATCH", f"/api/works/{kept['id']}",
                                                  {"title": "Written at the old epoch"}, headers_b)
            self.assertEqual((status, refused.get("code")), (409, "LIBRARY_EPOCH_CHANGED"), refused)
            self.assertEqual(self.call(port_b, "GET", f"/api/works/{kept['id']}")[1]["title"], "In the backup")
            # ...and takes writes at the new one.
            fresh = dict(headers_b, **{"PRKS-Library-Epoch": str(restored["epoch"])})
            status, _body, _headers = self.call(port_b, "PATCH", f"/api/works/{kept['id']}",
                                                {"title": "Written after"}, fresh)
            self.assertEqual(status, 200, _body)
            self.assertEqual(self.call(port_a, "GET", f"/api/works/{kept['id']}")[1]["title"], "Written after")

    def test_a_backup_in_one_web_process_keeps_its_snapshot_while_the_other_writes(self) -> None:
        with (self.serving(PRKS_EMBEDDED_WORKER="1") as (name, root, port_a, headers_a),
              self.started(name, root) as (port_b, headers_b)):
            for n in range(3):
                self.call(port_a, "POST", "/api/works", {"title": f"Before {n}"}, headers_a)
            stop, writing = threading.Event(), threading.Event()
            written: list[int] = []

            def write() -> None:
                while not stop.is_set():
                    status, _body, _headers = self.call(port_b, "POST", "/api/works",
                                                        {"title": f"During {len(written)}"}, headers_b)
                    written.append(status)
                    writing.set()

            writer = threading.Thread(target=write, daemon=True)
            writer.start()
            try:
                # The backup starts only once the other process is writing,
                # and that process keeps writing until a few Works have been
                # committed after the backup is ready.
                self.assertTrue(writing.wait(30))
                before_backup = len(written)
                ready = self.ndjson(port_a, "/api/backups/progress", headers_a)[-1]
                when_ready = len(written)
                deadline = time.monotonic() + 30
                while len(written) < when_ready + 3 and time.monotonic() < deadline:
                    time.sleep(0.05)
            finally:
                stop.set()
                writer.join(30)
            self.assertFalse(writer.is_alive())
            self.assertEqual(ready["phase"], "ready")
            self.assertTrue(written and all(status in (200, 201) for status in written), written)
            self.assertGreaterEqual(len(written), when_ready + 3, written)
            archive = self.raw(port_a, "GET", "/api/backups/download?token=" + ready["token"])
            staged = self.raw_json(port_b, "/api/backups/stage", archive, headers_b)
            self.assertTrue(staged["verified"], staged)
            self.assertEqual(len(self.call(port_b, "GET", "/api/works")[1]), 3 + len(written))
            # One snapshot: every Work committed before the backup was asked
            # for, none answered after it was ready (one write may have been
            # in flight then: committed before the snapshot, answered after).
            in_archive = staged["summary"]["works"] - 3
            self.assertGreaterEqual(in_archive, before_backup)
            self.assertLessEqual(in_archive, when_ready + 1)

    def test_one_field_edited_from_two_web_processes_is_acknowledged_once(self) -> None:
        with (self.serving() as (name, root, port_a, headers_a),
              self.started(name, root) as (port_b, headers_b)):
            _status, work, _headers = self.call(port_a, "POST", "/api/works", {"title": "Shared"}, headers_a)
            together = threading.Barrier(2, timeout=10)
            answers: dict[int, tuple[int, Any]] = {}

            def edit(port: int, headers: dict[str, str], title: str) -> None:
                op = {"op_id": str(uuid.uuid4()), "device_id": str(uuid.uuid4()),
                      "operation": "SET_WORK_METADATA_FIELD", "entity_type": "work", "entity_id": work["id"],
                      "payload": {"field": "title", "value": title}, "base_revision": 0,
                      "occurred_at": "2026-11-21T10:00:00Z", "created_at": "2026-11-21T10:00:00Z",
                      "depends_on": []}
                together.wait()
                status, body, _headers = self.call(port, "POST", "/api/sync/operations", op, headers)
                answers[port] = (status, body)

            editors = [threading.Thread(target=edit, args=args, daemon=True)
                       for args in ((port_a, headers_a, "From A"), (port_b, headers_b, "From B"))]
            for editor in editors:
                editor.start()
            for editor in editors:
                editor.join(30)
            codes = sorted((status, body["code"]) for status, body in answers.values())
            self.assertEqual(codes, [(200, "ACKNOWLEDGED"), (409, "REVISION_CONFLICT")], answers)
            winner = next(port for port, (status, _body) in answers.items() if status == 200)
            title = "From A" if winner == port_a else "From B"
            for port in (port_a, port_b):
                self.assertEqual(self.call(port, "GET", f"/api/works/{work['id']}")[1]["title"], title)

    def ndjson(self, port: int, path: str, headers: dict[str, str]) -> list[dict[str, Any]]:
        body = self.raw(port, "POST", path, b"{}", dict(headers, **{"Content-Type": "application/json"}))
        return [json.loads(line) for line in body.decode("utf-8").splitlines() if line.strip()]

    def raw_json(self, port: int, path: str, payload: bytes, headers: dict[str, str]) -> dict[str, Any]:
        body = self.raw(port, "POST", path, payload, dict(headers, **{"Content-Type": "application/octet-stream"}))
        return json.loads(body)

    def raw(self, port: int, method: str, path: str, payload: Optional[bytes] = None,
            headers: Optional[dict[str, str]] = None) -> bytes:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
        try:
            conn.request(method, path, body=payload, headers=headers or {})
            res = conn.getresponse()
            body = res.read()
            self.assertEqual(res.status, 200, body[:500])
            return body
        finally:
            conn.close()

    def test_the_retired_selection_is_refused_whatever_its_value(self) -> None:
        name = self.migrated()
        for value in ("postgres", "sqlite", ""):
            with self.subTest(value=value):
                root = os.path.join(self.tmp, f"never-opened-{value or 'blank'}")
                err = self.refused_start(self.environment(name, PRKS_LIBRARY_BACKEND=value), root)
                self.assertIn("PRKS_LIBRARY_BACKEND is no longer read", err)
                self.assertIn("Remove PRKS_LIBRARY_BACKEND", err)
                # Refused before the root was selected, let alone created.
                self.assertFalse(os.path.exists(root))

    def test_refused_root_exits_cleanly_before_touching_storage(self) -> None:
        # Moved from tests/test_storage_root_binding.py: the database is
        # checked before the root is opened, so the run needs one.
        name = self.migrated()
        foreign = os.path.join(self.tmp, "foreign")
        os.mkdir(foreign)
        open(os.path.join(foreign, "holiday.jpg"), "w").close()
        ignored = os.path.join(self.tmp, "ignored")
        env = self.environment(name, PRKS_TESTING="1", PRKS_STORAGE=ignored)
        err = self.refused_start(env, foreign)
        self.assertIn("PRKS cannot open its storage root", err)
        self.assertIn("does not look like a PRKS library", err)
        self.assertNotIn("Traceback", err)
        self.assertEqual(os.listdir(foreign), ["holiday.jpg"])
        # --storage-root won over PRKS_STORAGE: the env root was never created.
        self.assertFalse(os.path.exists(ignored))

    def test_an_unreachable_testing_database_names_the_local_server(self) -> None:
        env = self.environment(None, PRKS_DATABASE_URL="postgresql://nobody@127.0.0.1:1/none?connect_timeout=2")
        err = self.refused_start(env, self.new_root())
        self.assertIn("scripts/dev-postgres", err)

    def test_a_root_holding_a_sqlite_catalogue_is_refused(self) -> None:
        name = self.migrated()
        root = self.new_root()
        self.bootstrapped(name, root)
        with open(os.path.join(root, "prks_data_testing.db"), "wb"):
            pass
        err = self.refused_start(self.environment(name), root)
        self.assertIn("holds a pre-0.8 SQLite Library", err)
