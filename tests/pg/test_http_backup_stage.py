"""``POST /api/backups/stage`` and ``/restore`` on the PostgreSQL Library (PG-C1 #640, PG-C2 #641).

The staged upload's body is read with the Processing upload's idle timeout
and deadline: a stalled client is answered ``408`` and stages nothing. A body refused before
or after it is read stages nothing, and a restore needs the confirmation and
a token this user staged. The whole backup, stage and restore round trip is
``tests/pg/test_postgres_library_start.py``.
"""

from __future__ import annotations

import contextlib
import http.client
import json
import os
import socket
import time
from unittest import mock

import psycopg

from backend.db import tls_check
from backend.domain.maintenance import jobs as backup_jobs
from backend.domain.maintenance import staged
from backend.web import upload_body
from backend.runtime.security_events import LOGGER_NAME
from tests.pg.http_fixtures import Response
from tests.pg.test_security_event_wiring import _Events
from tests.pg.test_http_processing import ProcessingHttpTestCase


class BackupStageHttpTests(ProcessingHttpTestCase):
    def setUp(self) -> None:
        super().setUp()
        import logging

        self.events = _Events()
        logger = logging.getLogger(LOGGER_NAME)
        logger.addHandler(self.events)
        previous = logger.level
        logger.setLevel(logging.INFO)
        self.addCleanup(logger.setLevel, previous)
        self.addCleanup(logger.removeHandler, self.events)

    def backup_events(self) -> list[tuple[str, str, object]]:
        return [(line["event"], line["outcome"], line.get("reason")) for line in self.events.lines
                if line["event"].startswith("backup.")]

    def _stalled_stage(self) -> tuple[bytes, float]:
        head = (
            f"POST /api/backups/stage HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
            f"Origin: {self.origin}\r\nCookie: prks_session={self.cookies['prks_session']}\r\n"
            f"PRKS-Library-Epoch: {self.library_epoch()}\r\n"
            "Content-Type: application/octet-stream\r\nContent-Length: 1000000\r\n\r\n"
        ).encode()
        started = time.monotonic()
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(head + b"PK\x03\x04" + b"0" * 36)
            raw = sock.recv(65536)
            while chunk := sock.recv(65536):
                raw += chunk
        return raw, time.monotonic() - started

    def test_a_stalled_stage_upload_times_out_and_stages_nothing(self) -> None:
        with mock.patch.object(upload_body, "UPLOAD_IDLE_SECONDS", 0.5):
            raw, elapsed = self._stalled_stage()

        status_line, _, rest = raw.partition(b"\r\n")
        self.assertIn(b" 408 ", status_line)
        self.assertEqual(json.loads(rest.partition(b"\r\n\r\n")[2])["reason"], "upload_timeout")
        self.assertIn(b"connection: close", rest.lower())
        self.assertLess(elapsed, 5)
        assert self.app.storage is not None
        directory = staged.staged_dir(self.app.storage.root)
        self.assertEqual(os.listdir(directory) if os.path.isdir(directory) else [], [])
        self.assertEqual(self.backup_events(), [("backup.upload", "failure", "upload_timeout")])

    def stage(self, data: bytes, content_type: str = "application/octet-stream") -> Response:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.putrequest("POST", "/api/backups/stage", skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", f"127.0.0.1:{self.port}")
            for name, value in self._request_headers("POST", self.cookies, [], self.origin, self.library_epoch()):
                conn.putheader(name, value)
            conn.putheader("Content-Type", content_type)
            conn.putheader("Content-Length", str(len(data)))
            conn.endheaders(data)
            res = conn.getresponse()
            return Response(res.status, list(res.getheaders()), res.read())
        finally:
            conn.close()

    def staged_files(self) -> list[str]:
        assert self.app.storage is not None
        directory = staged.staged_dir(self.app.storage.root)
        return os.listdir(directory) if os.path.isdir(directory) else []

    def test_refusals_before_the_body_stage_nothing(self) -> None:
        self.assertEqual(self.stage(b"PK\x03\x04", content_type="text/plain").status, 415)
        with mock.patch("backend.api.maintenance.backup_max_upload_bytes", return_value=3):
            res = self.stage(b"PK\x03\x04")
        self.assertEqual((res.status, res.body), (413, {"error": "request_too_large"}))
        self.assertEqual(self.staged_files(), [])

    def test_a_body_that_is_not_a_backup_is_refused_and_staged_nothing(self) -> None:
        res = self.stage(b"this is not a zip archive")
        self.assertEqual(res.status, 400, res.raw)
        self.assertTrue(res.body["reason"], res.raw)
        self.assertEqual(self.staged_files(), [])
        self.assertEqual(self.backup_events(), [("backup.upload", "refused", res.body["reason"])])
        self.assertEqual((self.events.lines[-1]["actor"], self.events.lines[-1]["library"]), (self.owner, self.lib))

    def test_a_restore_needs_the_confirmation_and_a_staged_token(self) -> None:
        token = "0" * 32
        res = self.send("POST", "/api/backups/restore", {"token": token})
        self.assertEqual((res.status, res.body["reason"]), (400, "confirmation_required"), res.raw)
        res = self.send("POST", "/api/backups/restore", {"token": token, "confirm": "RESTORE"})
        self.assertEqual((res.status, res.body["reason"]), (400, "unknown_token"), res.raw)
        self.assertEqual(self.staged_files(), [])
        self.assertEqual(self.backup_events(), [("backup.restore", "refused", "confirmation_required"),
                                                ("backup.restore", "refused", "unknown_token")])

    def held(self, *_args: object) -> "contextlib.AbstractContextManager[str]":
        return contextlib.nullcontext("held.prks-backup")

    def test_a_maintenance_connection_failure_is_unavailable(self) -> None:
        refused = psycopg.OperationalError("connection refused")
        with mock.patch.object(tls_check.CheckedConnection, "connect", side_effect=refused):
            self.assertEqual(self.stage(b"PK\x03\x04").status, 500)
            with mock.patch.object(staged, "find_staged", return_value="staged"), \
                    mock.patch.object(backup_jobs, "held_staged", self.held):
                res = self.send("POST", "/api/backups/restore", {"token": "0" * 32, "confirm": "RESTORE"})
        self.assertEqual(res.status, 500, res.raw)
        self.assertEqual(self.backup_events(), [("backup.upload", "failure", "unavailable"),
                                                ("backup.restore", "failure", "unavailable")])
        self.assertEqual(self.staged_files(), [])

    def test_a_restore_postgresql_refuses_for_privilege_is_one_control_refusal(self) -> None:
        from backend.domain.maintenance import restore

        cause = psycopg.errors.InsufficientPrivilege()

        def refused(*_args: object, **_kwargs: object) -> None:
            raise restore.RestoreFailed("42501", "The restore failed in the database (42501).") from cause

        with mock.patch.object(staged, "find_staged", return_value="staged"), \
                mock.patch.object(backup_jobs, "held_staged", self.held), \
                mock.patch.object(restore, "restore_library", side_effect=refused):
            res = self.send("POST", "/api/backups/restore", {"token": "0" * 32, "confirm": "RESTORE"})
        self.assertEqual((res.status, res.body["reason"]), (409, "42501"), res.raw)
        found = [line for line in self.events.lines if line["event"] == "control.refused"]
        self.assertEqual([(line["reason"], line["actor"], line["library"]) for line in found],
                         [("database_privilege", self.owner, self.lib)])

    def backup_jobs(self) -> int:
        return int(self.run_sql("SELECT count(*) AS n FROM prks.jobs WHERE kind = %s",
                                (backup_jobs.BACKUP_KIND,))[0]["n"])

    def test_reads_and_malformed_requests_never_start_a_backup(self) -> None:
        self.assertNotEqual(self.get("/api/backups/download").status, 200)
        self.assertNotEqual(self.get("/api/backups/download?token=" + "0" * 32).status, 200)
        self.assertNotEqual(self.get("/api/backups/progress").status, 200)
        res = self.call("POST", "/api/backups/progress", cookies=self.cookies, epoch=self.library_epoch(),
                        headers=[("Content-Type", "text/plain")])
        self.assertEqual(res.status, 415, res.raw)
        self.assertEqual(self.backup_jobs(), 0)
