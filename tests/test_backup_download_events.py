"""``backup.download`` records one outcome per download, after the first bytes leave (#1787)."""

from __future__ import annotations

import os
import tempfile
import unittest
from types import SimpleNamespace
from typing import Any
from unittest import mock

from backend.api import maintenance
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
                                   query_value=lambda name: "token", request_id="r")
        patcher = mock.patch.object(maintenance, "_record")
        self.record = patcher.start()
        self.addCleanup(patcher.stop)

    def download(self, path: Any = None) -> Any:
        with mock.patch.object(maintenance, "archive_for_download", return_value=path or self.path):
            return maintenance.download(self.req)  # type: ignore[arg-type]

    def outcomes(self) -> list[tuple[Any, ...]]:
        return [call.args[:2] + call.args[3:] for call in self.record.call_args_list]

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
            self.download(self.path + ".gone")
        self.assertEqual(self.outcomes(), [(Event.BACKUP_DOWNLOAD, Outcome.FAILURE, "file_unavailable")])
