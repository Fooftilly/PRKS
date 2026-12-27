"""``backup.download`` records one outcome per download, after the first bytes leave (#1787)."""

from __future__ import annotations

import contextlib
import os
import tempfile
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest import mock
from urllib.parse import quote

from backend.api import maintenance
from backend.domain.maintenance.jobs import PublishedArchive
from backend.runtime.security_events import Event, Outcome


class DownloadEventTests(unittest.TestCase):
    def setUp(self) -> None:
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.path = os.path.join(work.name, "run.prks-backup")
        with open(self.path, "wb") as handle:
            handle.write(b"x" * (65536 + 10))
        self.req = SimpleNamespace(app=SimpleNamespace(require_storage=lambda: SimpleNamespace(root=work.name)),
                                   library=object(), ctx=SimpleNamespace(user_id="U-1", library_id="LIB-1"),
                                   query_value=lambda name: {"token": "token", "utc_offset": "60"}[name], request_id="r")
        patcher = mock.patch.object(maintenance, "_record")
        self.record = patcher.start()
        self.addCleanup(patcher.stop)

    def download(self, path: Any = None) -> Any:
        with mock.patch.object(maintenance, "archive_for_download", return_value=PublishedArchive(
                path or self.path, "Библиотека", datetime(2026, 12, 26, 19, 48, tzinfo=timezone.utc))):
            return maintenance.download(self.req)  # type: ignore[arg-type]

    def outcomes(self) -> list[tuple[Any, ...]]:
        return [call.args[:2] + call.args[3:] for call in self.record.call_args_list]

    def test_the_file_is_named_after_the_library_and_the_local_time(self) -> None:
        response = self.download()
        response.cleanup()
        disposition = dict(response.headers)["Content-Disposition"]
        self.assertIn(f"filename*=UTF-8''{quote('Библиотека 2026-12-26 2048.prks-backup')}", disposition)

    def test_a_whole_download_is_one_success(self) -> None:
        response = self.download()
        sent: list[bytes] = []
        try:
            response.stream(sent.append)
        finally:
            response.cleanup()
        self.assertEqual(b"".join(sent), b"x" * (65536 + 10))
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.SUCCESS)])

    def test_a_first_write_that_fails_is_a_failure_and_raises(self) -> None:
        response = self.download()

        def gone(_data: bytes) -> None:
            raise BrokenPipeError("client disconnected")

        try:
            with self.assertRaises(BrokenPipeError):
                response.stream(gone)
        finally:
            response.cleanup()
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.FAILURE, "transfer_failed")])

    def test_a_disconnect_after_the_first_bytes_adds_no_second_outcome(self) -> None:
        response = self.download()
        writes: list[int] = []

        def write(_data: bytes) -> None:
            writes.append(1)
            if len(writes) > 1:
                raise BrokenPipeError("client disconnected")

        try:
            with self.assertRaises(BrokenPipeError):
                response.stream(write)
        finally:
            response.cleanup()
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.SUCCESS)])

    def test_an_archive_that_cannot_be_opened_is_a_failure(self) -> None:
        with self.assertRaises(OSError):
            self.download(os.path.dirname(self.path))
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.FAILURE, "file_unavailable")])

    def test_an_archive_the_sweep_removed_after_the_lookup_is_not_available(self) -> None:
        captured: list[tuple[int, Any]] = []
        with mock.patch.object(maintenance, "json_response",
                               side_effect=lambda _req, status, body: captured.append((status, body))):
            self.download(self.path + ".swept")
        self.assertEqual([(status, body["reason"]) for status, body in captured], [(404, "unknown_token")])
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.FAILURE, "unknown_token")])

    def test_an_empty_archive_is_a_failed_transfer(self) -> None:
        with open(self.path, "wb"):
            pass
        response = self.download()
        sent: list[bytes] = []
        try:
            response.stream(sent.append)
        finally:
            response.cleanup()
        self.assertEqual(sent, [])
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.FAILURE, "transfer_failed")])

    def test_an_archive_directory_that_cannot_be_read_is_a_failure_and_raises(self) -> None:
        with mock.patch.object(maintenance, "archive_for_download", side_effect=PermissionError("denied")), \
                self.assertRaises(PermissionError):
            maintenance.download(self.req)  # type: ignore[arg-type]
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.FAILURE, "file_unavailable")])

    def test_a_refused_lookup_records_no_download_outcome(self) -> None:
        from backend.domain.identity.authorization import AccessRefused, Refusal

        refused = AccessRefused(Refusal.FORBIDDEN)
        with mock.patch.object(maintenance, "archive_for_download", side_effect=refused), \
                self.assertRaises(AccessRefused):
            maintenance.download(self.req)  # type: ignore[arg-type]
        self.assertEqual(self.outcomes(), [])


class RestoreLookupEventTests(unittest.TestCase):
    def test_an_upload_the_sweep_removed_after_the_lookup_is_an_unknown_token(self) -> None:
        from backend.domain.maintenance import jobs as backup_jobs
        from backend.domain.maintenance import staged
        from backend.domain.objects import jobs as object_jobs

        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1", step_up=False, session_id=None, epoch=1)
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.object(maintenance, "_record") as record, \
                mock.patch.object(backup_jobs, "authorize_admin"), \
                mock.patch.object(staged, "find_staged", side_effect=[os.path.join(root, "swept.staged"), None]), \
                mock.patch.object(object_jobs, "root_storage", return_value=object()):
            status, body, epoch = maintenance.restore_staged(
                SimpleNamespace(database=None), ctx, root, {"token": "t", "confirm": maintenance.CONFIRM})
        self.assertEqual((status, body["reason"], epoch), (400, "unknown_token", None))
        self.assertEqual([call.args[:2] + call.args[3:] for call in record.call_args_list],
                         [(Event.BACKUP_RESTORE, Outcome.REFUSED, "unknown_token")])

    def test_a_staging_directory_that_cannot_be_read_is_a_failure_and_raises(self) -> None:
        from backend.domain.maintenance import jobs as backup_jobs
        from backend.domain.maintenance import staged

        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1")
        with mock.patch.object(maintenance, "_record") as record, \
                mock.patch.object(backup_jobs, "authorize_admin"), \
                mock.patch.object(staged, "find_staged", side_effect=PermissionError("denied")), \
                self.assertRaises(PermissionError):
            maintenance.restore_staged(SimpleNamespace(database=None), ctx, "/nonexistent",
                                       {"token": "t", "confirm": maintenance.CONFIRM})
        self.assertEqual([call.args[:2] + call.args[3:] for call in record.call_args_list],
                         [(Event.BACKUP_RESTORE, Outcome.FAILURE, "file_unavailable")])

    def test_a_refused_statement_under_a_lost_upload_is_still_a_control_refusal(self) -> None:
        from contextlib import contextmanager

        from backend.domain.maintenance import jobs as backup_jobs
        from backend.domain.maintenance import restore, staged
        from backend.domain.objects import jobs as object_jobs
        from backend.runtime import security_events

        class Refused(Exception):
            sqlstate = "42501"

        @contextmanager
        def lost(_archive: str, _root: str) -> Any:
            try:
                raise restore.RestoreFailed("restore_failed", "refused") from Refused()
            except restore.RestoreFailed as failed:
                raise backup_jobs.StagedLost() from failed
            yield ""

        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1", step_up=False, session_id=None, epoch=1)
        with mock.patch.object(maintenance, "_record") as record, \
                mock.patch.object(security_events, "record") as event, \
                mock.patch.object(backup_jobs, "authorize_admin"), \
                mock.patch.object(staged, "find_staged", return_value="/staged/archive"), \
                mock.patch.object(object_jobs, "root_storage", return_value=object()), \
                mock.patch.object(backup_jobs, "held_staged", lost):
            status, body, _epoch = maintenance.restore_staged(
                SimpleNamespace(database=None), ctx, "/nonexistent", {"token": "t", "confirm": maintenance.CONFIRM})
        self.assertEqual((status, body["reason"]), (507, "staged_lost"))
        self.assertEqual([call.args[:2] + call.args[3:] for call in record.call_args_list],
                         [(Event.BACKUP_RESTORE, Outcome.FAILURE, "staged_lost")])
        event.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege",
                                      actor="U-1", library="LIB-1")


def _stat_refused(path: str) -> Any:
    """``os.stat`` that raises PermissionError for ``path`` only."""
    real = os.stat

    def stat(target: Any, *args: Any, **kwargs: Any) -> Any:
        if os.fspath(target) == path:
            raise PermissionError("denied")
        return real(target, *args, **kwargs)

    return mock.patch("os.stat", stat)


class StatFailureTests(unittest.TestCase):
    """A stat error after the token matched is a storage failure, not an unknown token."""

    def setUp(self) -> None:
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = work.name
        self.token = "0" * 32

    def test_a_restore_whose_staged_file_cannot_be_checked_is_a_failure(self) -> None:
        from backend.domain.maintenance import jobs as backup_jobs
        from backend.domain.maintenance import staged
        from backend.domain.objects import jobs as object_jobs

        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1")
        path = os.path.join(staged.staged_dir(self.root), staged._staged_name(self.token, "U-1"))
        open(path, "wb").close()
        body = {"token": self.token, "confirm": maintenance.CONFIRM}
        for refused in (False, True):
            with self.subTest(refused=refused), \
                    mock.patch.object(maintenance, "_record") as record, \
                    mock.patch.object(backup_jobs, "authorize_admin"), \
                    mock.patch.object(object_jobs, "root_storage", return_value=None), \
                    (_stat_refused(path) if refused else contextlib.nullcontext()):
                if refused:
                    with self.assertRaises(PermissionError):
                        maintenance.restore_staged(SimpleNamespace(database=None), ctx, self.root, body)
                else:
                    maintenance.restore_staged(SimpleNamespace(database=None), ctx, self.root, body)
                self.assertEqual([call.args[3] for call in record.call_args_list],
                                 ["file_unavailable"] if refused else ["sqlite_catalogue"])

    def test_a_published_archive_that_cannot_be_checked_raises_and_a_missing_one_is_none(self) -> None:
        import uuid

        from backend.domain.maintenance import jobs as backup_jobs

        run_id = uuid.UUID(self.token)
        made = datetime(2026, 12, 26, tzinfo=timezone.utc)
        path = os.path.join(backup_jobs.archive_dir(self.root), f"{run_id}{backup_jobs.BACKUP_EXTENSION}")
        with mock.patch.object(backup_jobs, "library_query", return_value={
                "state": "published", "expired": False, "library_name": "Mine", "started_at": made}):
            self.assertIsNone(backup_jobs.published_archive(None, None, self.root, run_id))  # type: ignore[arg-type]
            open(path, "wb").close()
            self.assertEqual(backup_jobs.published_archive(None, None, self.root, run_id),  # type: ignore[arg-type]
                             PublishedArchive(path, "Mine", made))
            with _stat_refused(path), self.assertRaises(PermissionError):
                backup_jobs.published_archive(None, None, self.root, run_id)  # type: ignore[arg-type]
