"""The admin-events follower passes on only complete admin lines of the security log."""

from __future__ import annotations

import errno
import fcntl
import io
import json
import logging
import os
import tempfile
import time
import unittest
from datetime import datetime
from unittest import mock

from backend.runtime import security_events
from backend.runtime import security_log_follow
from backend.runtime.security_log_follow import Follower


def _writer(path: str, day: str) -> security_events._FileHandler:
    moment = datetime.fromisoformat(f"{day}T12:00:00+00:00")
    handler = security_events._FileHandler(path, days=5, budget=64 << 20, clock=lambda: moment)
    handler.setFormatter(logging.Formatter("%(message)s"))
    return handler


def _line(event: str, process: str, day: str = "2026-12-12") -> str:
    return json.dumps({"time": f"{day}T12:00:00.000Z", "event": event, "outcome": "success", "process": process})


def _emit(handler: logging.Handler, event: str, process: str) -> None:
    handler.handle(logging.makeLogRecord({"msg": _line(event, process), "levelno": logging.INFO}))


def _same_day(path: str) -> None:
    """Give the file the writer's day again: a write stamps it, and the follower must not see a rotation here."""
    moment = datetime.fromisoformat("2026-12-12T12:00:00+00:00").timestamp()
    os.utime(path, (moment, moment))


def _admin_lines(*paths: str) -> list[bytes]:
    lines: list[bytes] = []
    for path in paths:
        with open(path, "rb") as handle:
            lines += [line for line in handle if json.loads(line)["process"] == "admin"]
    return lines


class FollowerTests(unittest.TestCase):
    def setUp(self) -> None:
        security_events.detach()
        self.addCleanup(security_events.detach)
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.path = os.path.join(work.name, security_events.FILE_NAME)
        self.out = io.BytesIO()
        self.follower = Follower(self.path, self.out)
        self.addCleanup(self.follower.close)

    def forwarded(self) -> list[bytes]:
        return self.out.getvalue().splitlines(keepends=True)

    def test_an_unfinished_line_that_the_writer_cuts_is_never_forwarded(self) -> None:
        writer = _writer(self.path, "2026-12-12")
        _emit(writer, "account.setup_code", "admin")
        # A crash cut this admin line short; the next write removes it.
        with open(self.path, "ab") as handle:
            handle.write(_line("auth.sign_out", "admin").encode()[:55])
        _same_day(self.path)

        self.follower.poll()
        self.assertEqual(len(self.forwarded()), 1)

        _emit(writer, "account.password_reset", "admin")
        _emit(writer, "auth.sign_in", "web")
        _emit(writer, "member.remove", "admin")
        self.follower.poll()

        self.assertEqual(self.forwarded(), _admin_lines(self.path))
        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()],
                         ["account.setup_code", "account.password_reset", "member.remove"])

    def test_a_partial_admin_line_waits_until_its_newline(self) -> None:
        _emit(_writer(self.path, "2026-12-12"), "auth.sign_in", "web")
        line = _line("member.remove", "admin").encode()
        with open(self.path, "ab") as handle:
            handle.write(line[:30])
        _same_day(self.path)
        self.follower.poll()
        self.assertEqual(self.forwarded(), [])

        with open(self.path, "ab") as handle:
            handle.write(line[30:] + b"\n")
        self.follower.poll()
        self.assertEqual(self.forwarded(), [line + b"\n"])

    def test_lines_written_before_a_rotation_are_forwarded_once_in_order(self) -> None:
        first = _writer(self.path, "2026-12-12")
        _emit(first, "account.setup_code", "admin")
        self.follower.poll()
        _emit(first, "account.password_reset", "admin")
        # The next day's first write renames the file before it appends.
        _emit(_writer(self.path, "2026-12-13"), "member.remove", "admin")
        self.follower.poll()
        self.follower.poll()

        self.assertEqual(self.forwarded(), _admin_lines(self.path + ".2026-12-12", self.path))
        self.assertEqual(len(self.forwarded()), 3)

    def test_it_waits_for_the_log_to_exist(self) -> None:
        self.follower.poll()
        self.assertEqual(self.forwarded(), [])
        _emit(_writer(self.path, "2026-12-12"), "member.remove", "admin")
        self.follower.poll()
        self.assertEqual(self.forwarded(), _admin_lines(self.path))

    def test_it_writes_after_it_releases_the_lock(self) -> None:
        _emit(_writer(self.path, "2026-12-12"), "member.remove", "admin")
        path = self.path

        class _Checking(io.BytesIO):
            def write(self, data: object) -> int:
                # A writer must get the lock while the follower writes to a stdout that may stall.
                fd = os.open(path + ".lock", os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(fd)
                return super().write(data)  # type: ignore[arg-type]

        out = _Checking()
        follower = Follower(self.path, out)
        self.addCleanup(follower.close)
        follower.poll()
        self.assertEqual(out.getvalue().splitlines(keepends=True), _admin_lines(self.path))

    def test_the_capacity_line_of_any_process_is_forwarded(self) -> None:
        moment = datetime.fromisoformat("2026-12-12T12:00:00+00:00")
        writer = security_events._FileHandler(self.path, days=1, budget=16 << 10, clock=lambda: moment)
        writer.setFormatter(logging.Formatter("%(message)s"))
        for _ in range(200):
            _emit(writer, "auth.sign_in", "web")
        self.follower.poll()

        with open(self.path, "rb") as handle:
            last = handle.read().splitlines(keepends=True)[-1]
        self.assertEqual(json.loads(last)["event"], "log.capacity")
        self.assertEqual(self.forwarded(), [last])

    def test_a_writer_appends_while_a_long_replay_parses(self) -> None:
        writer = _writer(self.path, "2026-12-12")
        for _ in range(40):
            _emit(writer, "auth.sign_in", "web")
        forwarded = security_log_follow._forwarded
        waits: list[float] = []

        def parse_then_write(line: bytes) -> bool:
            if not waits:
                started = time.monotonic()
                _emit(writer, "member.remove", "admin")
                waits.append(time.monotonic() - started)
            return forwarded(line)

        with mock.patch.object(security_log_follow, "_LOCKED_READ", 1024), \
                mock.patch.object(security_log_follow, "_forwarded", parse_then_write):
            self.follower.poll()

        self.assertLess(waits[0], 1.0)
        self.assertEqual(self.forwarded(), _admin_lines(self.path))
        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()], ["member.remove"])

    def test_two_rotations_between_polls_forward_each_line_once(self) -> None:
        _emit(_writer(self.path, "2026-12-14"), "account.setup_code", "admin")
        self.follower.poll()
        _emit(_writer(self.path, "2026-12-15"), "member.remove", "admin")
        _emit(_writer(self.path, "2026-12-16"), "auth.sign_in", "web")
        _emit(_writer(self.path, "2026-12-16"), "account.password_reset", "admin")
        for _ in range(3):
            self.follower.poll()

        self.assertEqual(self.forwarded(), _admin_lines(
            self.path + ".2026-12-14", self.path + ".2026-12-15", self.path))
        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()],
                         ["account.setup_code", "member.remove", "account.password_reset"])

    def test_copies_renamed_before_the_start_are_not_replayed(self) -> None:
        _emit(_writer(self.path, "2026-12-14"), "account.setup_code", "admin")
        _emit(_writer(self.path, "2026-12-15"), "member.remove", "admin")
        self.follower.poll()
        _emit(_writer(self.path, "2026-12-16"), "account.password_reset", "admin")
        self.follower.poll()

        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()],
                         ["member.remove", "account.password_reset"])

    def test_a_first_file_renamed_before_its_first_read_is_forwarded(self) -> None:
        self.follower.poll()
        _emit(_writer(self.path, "2026-12-14"), "setup.complete", "admin")
        _emit(_writer(self.path, "2026-12-15"), "auth.sign_in", "web")
        for _ in range(3):
            self.follower.poll()

        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()], ["setup.complete"])

    def test_a_numbered_copy_after_the_clock_went_back_is_forwarded_once(self) -> None:
        _emit(_writer(self.path, "2026-12-14"), "account.setup_code", "admin")
        self.follower.poll()
        _emit(_writer(self.path, "2026-12-15"), "member.add", "admin")
        _emit(_writer(self.path, "2026-12-14"), "member.remove", "admin")
        _emit(_writer(self.path, "2026-12-15"), "account.password_reset", "admin")
        for _ in range(3):
            self.follower.poll()

        self.assertTrue(os.path.exists(self.path + ".2026-12-14.2"))
        # Copies are read by day, then copy number: the 2026-12-14 copy comes first, whatever was renamed first.
        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()],
                         ["account.setup_code", "member.remove", "member.add", "account.password_reset"])

    def test_a_copy_is_forwarded_while_the_writer_cannot_create_the_next_file(self) -> None:
        _emit(_writer(self.path, "2026-12-14"), "account.setup_code", "admin")
        self.follower.poll()
        _emit(_writer(self.path, "2026-12-15"), "member.remove", "admin")
        create = security_events._open_owner_only

        def disk_full(path: str, flags: int = security_events._OPEN_FLAGS) -> int:
            if flags & os.O_CREAT:
                raise OSError(errno.ENOSPC, "no space")
            return create(path, flags)

        with mock.patch.object(security_events, "_open_owner_only", disk_full):
            _emit(_writer(self.path, "2026-12-16"), "auth.sign_in", "web")
        self.assertFalse(os.path.exists(self.path))
        for _ in range(3):
            self.follower.poll()
        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()],
                         ["account.setup_code", "member.remove"])

        _emit(_writer(self.path, "2026-12-16"), "account.password_reset", "admin")
        self.follower.poll()
        self.assertEqual([json.loads(line)["event"] for line in self.forwarded()],
                         ["account.setup_code", "member.remove", "account.password_reset"])


if __name__ == "__main__":
    unittest.main()
