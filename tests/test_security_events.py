"""Security events (#1787): the line format, the file and the failure boundary."""

from __future__ import annotations

import contextlib
import errno
import io
import json
import logging
import logging.handlers
import os
import shutil
import stat
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator
from unittest import mock

from backend.runtime import security_events
from backend.storage.file_lock import ExclusiveFileLock
from backend.runtime.security_events import Event, Outcome


def _seed(path: str, day: str, count: int) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        for _ in range(count):
            handle.write(json.dumps({"time": f"{day}T08:00:00.000Z", "event": "auth.sign_in"}) + "\n")
    os.chmod(path, 0o600)
    written = datetime.fromisoformat(day + "T08:00:00+00:00").timestamp()
    os.utime(path, (written, written))


def _events(path: str) -> list[str]:
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line)["event"] for line in handle]


def _handler(path: str, *, days: int, budget: int, today: str, at: str = "12:00:00") -> "security_events._FileHandler":
    moment = datetime.fromisoformat(f"{today}T{at}+00:00")
    handler = security_events._FileHandler(path, days=days, budget=budget, clock=lambda: moment)
    handler.setFormatter(logging.Formatter("%(message)s"))
    return handler


def _emit(handler: logging.Handler, event: str, *, pad: int = 0) -> None:
    text = json.dumps({"time": "2026-12-12T12:00:00.000Z", "event": event, "pad": "x" * pad})
    handler.handle(logging.makeLogRecord({"msg": text, "levelno": logging.INFO}))


class _Isolated(unittest.TestCase):
    def setUp(self) -> None:
        security_events.detach()
        self.addCleanup(security_events.detach)
        self.addCleanup(security_events.end_request)


class LineTests(_Isolated):
    def test_fields_are_utc_and_fixed(self) -> None:
        security_events.configure("web")
        moment = datetime(2026, 12, 14, 9, 30, 1, 234000, tzinfo=timezone(timedelta(hours=1)))
        fields = json.loads(security_events.line(
            Event.SIGN_IN, Outcome.FAILURE, reason="invalid_credentials", actor="U-1", library="L-1", now=moment,
        ))
        self.assertEqual(fields, {
            "time": "2026-12-14T08:30:01.234Z", "event": "auth.sign_in", "outcome": "failure",
            "process": "web", "reason": "invalid_credentials", "actor": "U-1", "library": "L-1",
        })

    def test_unset_fields_are_left_out(self) -> None:
        fields = json.loads(security_events.line(Event.SETUP_TOKEN_ISSUE, Outcome.SUCCESS))
        self.assertEqual(set(fields), {"time", "event", "outcome", "process"})
        self.assertEqual(fields["process"], "unknown")

    def test_free_values_cannot_inject_text(self) -> None:
        hostile = 'x"}\n{"event":"auth.sign_in","outcome":"success'
        text = security_events.line(Event.ACCESS_REFUSED, Outcome.REFUSED, reason=hostile, actor=hostile,
                                    target="a b", library="\u202e")
        self.assertEqual(text.count("\n"), 0)
        fields = json.loads(text)
        self.assertEqual(fields["reason"], "unknown")
        self.assertEqual((fields["actor"], fields["target"], fields["library"]), ("invalid",) * 3)

    def test_the_request_id_is_added_inside_a_request_only(self) -> None:
        security_events.begin_request("abc123")
        self.assertEqual(json.loads(security_events.line(Event.SIGN_OUT, Outcome.SUCCESS))["request_id"], "abc123")
        security_events.end_request()
        self.assertNotIn("request_id", json.loads(security_events.line(Event.SIGN_OUT, Outcome.SUCCESS)))


class OutputTests(_Isolated):
    def test_stderr_gets_one_line_per_event_whatever_the_log_level(self) -> None:
        stream = io.StringIO()
        with mock.patch("sys.stderr", stream):
            security_events.configure("admin")
        self.addCleanup(logging.getLogger().setLevel, logging.getLogger().level)
        logging.getLogger().setLevel(logging.CRITICAL)
        security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, reason="cleared")
        lines = stream.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(json.loads(lines[0])["process"], "admin")

    def test_configure_twice_adds_one_handler(self) -> None:
        stream = io.StringIO()
        with mock.patch("sys.stderr", stream):
            security_events.configure("web")
            security_events.configure("web")
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS)
        self.assertEqual(len(stream.getvalue().splitlines()), 1)

    def test_the_file_is_owner_only_json_lines(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            self.assertTrue(security_events.attach_file(root, {}))
            path = os.path.join(root, security_events.FILE_NAME)
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
            security_events.detach()
            with open(path, encoding="utf-8") as handle:
                events = [json.loads(line)["event"] for line in handle]
            self.assertEqual(events, ["auth.sign_in", "auth.sign_out"])
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)

    def test_a_new_day_archives_the_file_and_drops_archives_past_the_retention(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-10", 3)
            for day in ("2026-11-01", "2026-12-05", "2026-12-08"):
                _seed(f"{path}.{day}", day, 1)
            handler = _handler(path, days=5, budget=64 << 20, today="2026-12-12")
            _emit(handler, "auth.sign_in")
            self.assertEqual(sorted(os.listdir(root)), sorted([
                security_events.FILE_NAME, f"{security_events.FILE_NAME}.2026-12-08",
                f"{security_events.FILE_NAME}.2026-12-10", f"{security_events.FILE_NAME}.lock"]))
            self.assertEqual(len(_events(f"{path}.2026-12-10")), 3)
            self.assertEqual(_events(path), ["auth.sign_in"])
            # A later write the same day stays in the file.
            _emit(handler, "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_in", "auth.sign_out"])

    def test_a_line_formatted_before_midnight_does_not_hold_the_next_file_on_its_day(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-11", 2)
            late = _handler(path, days=5, budget=64 << 20, today="2026-12-12", at="00:00:01")
            late.handle(logging.makeLogRecord({"msg": json.dumps(
                {"time": "2026-12-11T23:59:59.999Z", "event": "auth.sign_out"}), "levelno": logging.INFO}))
            self.assertEqual(_events(f"{path}.2026-12-11"), ["auth.sign_in", "auth.sign_in"])
            self.assertEqual(_events(path), ["auth.sign_out"])
            _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-13"), "auth.sign_in")
            self.assertEqual(_events(f"{path}.2026-12-12"), ["auth.sign_out"])
            self.assertEqual(_events(path), ["auth.sign_in"])

    def test_a_file_whose_day_is_already_archived_becomes_another_copy_of_that_day(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(f"{path}.2026-12-11", "2026-12-11", 2)
            _seed(f"{path}.2026-12-11.2", "2026-12-11", 1)
            _seed(path, "2026-12-11", 1)  # written after the clock went back
            _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
            self.assertEqual(_events(f"{path}.2026-12-11"), ["auth.sign_in"] * 2)
            self.assertEqual(_events(f"{path}.2026-12-11.2"), ["auth.sign_in"])
            self.assertEqual(_events(f"{path}.2026-12-11.3"), ["auth.sign_in"])
            self.assertEqual(_events(path), ["auth.sign_out"])
            # Every copy leaves with its day.
            _emit(_handler(path, days=1, budget=64 << 20, today="2026-12-14"), "auth.sign_in")
            self.assertEqual([n for n in os.listdir(root) if not n.endswith(".lock")], [security_events.FILE_NAME])

    def test_a_failed_rollover_moves_nothing_and_the_retry_moves_each_line_once(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(f"{path}.2026-12-11", "2026-12-11", 2)
            _seed(path, "2026-12-11", 3)
            handler = _handler(path, days=5, budget=64 << 20, today="2026-12-12")
            with mock.patch("os.rename", side_effect=OSError(5, "I/O error")), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                _emit(handler, "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_in"] * 3)
            self.assertEqual(_events(f"{path}.2026-12-11"), ["auth.sign_in"] * 2)
            _emit(handler, "auth.sign_out")
            _emit(handler, "auth.sign_out")
            kept = [e for n in os.listdir(root) if not n.endswith(".lock") for e in _events(os.path.join(root, n))]
            self.assertEqual(sorted(kept), ["auth.sign_in"] * 5 + ["auth.sign_out"] * 2)

    def test_a_file_from_a_later_day_is_kept_and_today_starts_a_new_file(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            ahead = _handler(path, days=5, budget=6 << 20, today="2026-12-13")
            _emit(ahead, "auth.sign_in", pad=600_000)
            _emit(ahead, "auth.sign_in", pad=600_000)  # fills the day's share
            self.assertEqual(_events(path)[-1], "log.capacity")
            back = _handler(path, days=5, budget=6 << 20, today="2026-12-12")
            with mock.patch.object(security_events._STATE, "full_reported", False):
                _emit(back, "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_out"])
            self.assertEqual(_events(f"{path}.2026-12-13"), ["auth.sign_in", "log.capacity"])

    def test_invalid_retention_is_refused(self) -> None:
        for raw in ("0", "3651", "-1", "7d", "1.5", "٣"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                security_events.retention_days({security_events.ENV_RETENTION_DAYS: raw})


class FailureTests(_Isolated):
    def test_a_failed_write_never_raises_and_is_reported_once(self) -> None:
        class Broken(io.StringIO):
            def write(self, _text: str) -> int:
                raise OSError("disk full")

        with mock.patch("sys.stderr", Broken()):
            security_events.configure("web")
        with self.assertLogs("prks.security_events", level="ERROR") as logs:
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS)
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS)
        self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_not_recorded"])

    def test_a_file_that_cannot_be_opened_keeps_stderr_and_is_reported(self) -> None:
        stream = io.StringIO()
        with mock.patch("sys.stderr", stream):
            security_events.configure("web")
        with tempfile.TemporaryDirectory() as root:
            blocker = os.path.join(root, security_events.FILE_NAME)
            os.mkdir(blocker)
            with self.assertLogs("prks.security_events", level="ERROR") as logs:
                self.assertFalse(security_events.attach_file(root, {}))
            self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_not_recorded"])
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS)
            self.assertEqual(json.loads(stream.getvalue())["event"], "auth.sign_in")
            os.rmdir(blocker)
            self.assertTrue(security_events.attach_file(root, {}))
            self.assertTrue(os.path.isfile(blocker))



class InputRefusalTests(_Isolated):
    def setUp(self) -> None:
        super().setUp()
        self.collected = _Collect()
        logger = logging.getLogger(security_events.LOGGER_NAME)
        logger.addHandler(self.collected)
        previous = logger.level
        logger.setLevel(logging.INFO)
        self.addCleanup(logger.setLevel, previous)
        self.addCleanup(logger.removeHandler, self.collected)

    def refusals(self) -> list[dict[str, object]]:
        found = [json.loads(text) for text in self.collected.messages]
        self.collected.messages.clear()
        return [line for line in found if line["event"] == "request.refused"]

    def test_an_input_refusal_names_the_actor_of_its_request_only(self) -> None:
        security_events.begin_request("a" * 12)
        security_events.note_request_actor("U-1", "L-1")
        security_events.record_input_refusal()
        [line] = self.refusals()
        self.assertEqual((line["reason"], line["actor"], line["library"]), ("invalid_input", "U-1", "L-1"))
        security_events.end_request()
        # The pool thread runs the next request in the same context.
        security_events.begin_request("b" * 12)
        security_events.record_input_refusal()
        [line] = self.refusals()
        self.assertNotIn("actor", line)

    def test_a_request_with_a_refusal_event_records_no_second_one(self) -> None:
        security_events.begin_request("c" * 12)
        security_events.record(Event.REQUEST_REFUSED, Outcome.REFUSED, reason="url_nul")
        security_events.record_input_refusal()
        self.assertEqual([line["reason"] for line in self.refusals()], ["url_nul"])
        security_events.begin_request("d" * 12)
        security_events.record_input_refusal()
        self.assertEqual([line["reason"] for line in self.refusals()], ["invalid_input"])

    def test_a_control_refusal_the_request_recovered_from_keeps_the_input_refusal(self) -> None:
        security_events.begin_request("g" * 12)
        security_events.note_request_actor("U-1", "L-1")
        security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_tls",
                               actor="U-1", library="L-1")
        security_events.record_input_refusal()
        self.assertEqual([(line["reason"], line["actor"]) for line in self.refusals()], [("invalid_input", "U-1")])

    def test_a_request_that_recorded_its_own_refusal_records_no_input_refusal(self) -> None:
        security_events.begin_request("e" * 12)
        security_events.record(Event.SETUP_COMPLETE, Outcome.REFUSED, reason="bootstrap_token_malformed")
        security_events.record_input_refusal()
        self.assertEqual(self.refusals(), [])
        security_events.begin_request("f" * 12)
        security_events.record(Event.ACCESS_GRANTED, Outcome.SUCCESS, reason="read_library", actor="U-1")
        security_events.record_input_refusal()
        self.assertEqual([line["reason"] for line in self.refusals()], ["invalid_input"])


class InventoryTests(unittest.TestCase):
    def test_every_event_is_documented(self) -> None:
        doc = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "docs", "security-events.md")
        with open(doc, encoding="utf-8") as handle:
            text = handle.read()
        for event in Event:
            with self.subTest(event=event.value):
                self.assertIn(f"| `{event.value}` |", text)
        for outcome in Outcome:
            self.assertIn(f"`{outcome.value}`", text)



class _Collect(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())


class NoticeTests(_Isolated):
    def test_the_failure_notice_passes_the_strictest_log_level(self) -> None:
        root_logger = logging.getLogger()
        collect = _Collect()
        root_logger.addHandler(collect)
        previous = root_logger.level
        root_logger.setLevel(logging.CRITICAL)  # PRKS_LOG_LEVEL=CRITICAL
        self.addCleanup(root_logger.setLevel, previous)
        self.addCleanup(root_logger.removeHandler, collect)
        with tempfile.TemporaryDirectory() as root:
            os.mkdir(os.path.join(root, security_events.FILE_NAME))
            self.assertFalse(security_events.attach_file(root, {}))
        self.assertEqual(collect.messages, ["security_event_not_recorded"])


@unittest.skipUnless(os.name == "posix", "POSIX file types")
class TornWriteTests(_Isolated):
    def test_a_write_cut_short_is_removed_and_the_next_line_starts_clean(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            handler = _handler(path, days=5, budget=64 << 20, today="2026-12-12")
            _emit(handler, "auth.sign_in")
            real_write = os.write

            def short_then_full(fd: int, data: object) -> int:
                real_write(fd, bytes(data)[:7])  # type: ignore[call-overload]
                raise OSError(28, "No space left on device")

            with mock.patch("os.write", side_effect=short_then_full), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                _emit(handler, "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_in"])
            _emit(handler, "auth.password_change")
            self.assertEqual(_events(path), ["auth.sign_in", "auth.password_change"])

    def test_a_write_that_takes_no_bytes_fails_instead_of_looping(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            handler = _handler(path, days=5, budget=64 << 20, today="2026-12-12")
            with mock.patch("os.write", return_value=0), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                _emit(handler, "auth.sign_in")
            self.assertEqual(os.path.getsize(path), 0)

    def test_a_restart_after_a_torn_line_drops_only_the_fragment(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-12", 2)
            with open(path, "ab") as handle:
                handle.write(b'{"time":"2026-12-12T09:00')
            written = datetime.fromisoformat("2026-12-12T09:00:00+00:00").timestamp()
            os.utime(path, (written, written))
            _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_in", "auth.sign_in", "auth.sign_out"])

    def test_a_torn_line_is_removed_before_its_day_is_archived(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-11", 1)
            with open(path, "ab") as handle:
                handle.write(b'{"time":')
            written = datetime.fromisoformat("2026-12-11T08:00:00+00:00").timestamp()
            os.utime(path, (written, written))
            _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
            self.assertEqual(_events(f"{path}.2026-12-11"), ["auth.sign_in"])
            self.assertEqual(_events(path), ["auth.sign_out"])


    def test_short_reads_keep_every_complete_line_and_still_drop_a_torn_tail(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-12", 3)
            real_pread = os.pread

            def at_most_five(fd: int, size: int, offset: int) -> bytes:
                return real_pread(fd, min(size, 5), offset)

            with mock.patch("os.pread", side_effect=at_most_five):
                _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_in"] * 3 + ["auth.sign_out"])
            with open(path, "ab") as handle:
                handle.write(b'{"time":')
            written = datetime.fromisoformat("2026-12-12T12:00:00+00:00").timestamp()
            os.utime(path, (written, written))
            with mock.patch("os.pread", side_effect=at_most_five):
                _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.password_change")
            self.assertEqual(_events(path), ["auth.sign_in"] * 3 + ["auth.sign_out", "auth.password_change"])

    def test_a_read_that_ends_early_changes_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-12", 3)
            with open(path, "rb") as handle:
                before = handle.read()
            real_pread = os.pread

            def ends_early(fd: int, size: int, offset: int) -> bytes:
                return real_pread(fd, min(size, 10), offset) if offset == 0 else b""

            with mock.patch("os.pread", side_effect=ends_early), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
            with open(path, "rb") as handle:
                self.assertEqual(handle.read(), before)

    def test_short_reads_still_find_the_capacity_line(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            handler = _handler(path, days=1, budget=8 << 20, today="2026-12-12")
            _emit(handler, "auth.sign_in", pad=(8 << 20) // 2)
            self.assertEqual(_events(path), ["log.capacity"])
            real_pread = os.pread

            def at_most_five(fd: int, size: int, offset: int) -> bytes:
                return real_pread(fd, min(size, 5), offset)

            with mock.patch("os.pread", side_effect=at_most_five):
                _emit(handler, "auth.sign_out")
            self.assertEqual(_events(path), ["log.capacity"])


@unittest.skipUnless(os.name == "posix", "POSIX file types, modes and owners")
class DestinationTests(_Isolated):
    def refused(self, root: str) -> None:
        with self.assertLogs("prks.security_events", level="CRITICAL"):
            self.assertFalse(security_events.attach_file(root, {}))

    def test_a_fifo_is_refused_without_blocking(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            os.mkfifo(os.path.join(root, security_events.FILE_NAME))
            self.refused(root)

    def test_a_symlink_is_refused_and_its_target_untouched(self) -> None:
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as elsewhere:
            target = os.path.join(elsewhere, "other.log")
            with open(target, "w", encoding="utf-8") as handle:
                handle.write("kept\n")
            os.symlink(target, os.path.join(root, security_events.FILE_NAME))
            self.refused(root)
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS)
            with open(target, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), "kept\n")

    def test_a_second_name_for_the_file_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            other = os.path.join(root, "prks-errors.log")
            with open(other, "w", encoding="utf-8"):
                pass
            os.link(other, os.path.join(root, security_events.FILE_NAME))
            self.refused(root)


    def test_a_readable_file_is_made_owner_only(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            with open(path, "w", encoding="utf-8"):
                pass
            os.chmod(path, 0o644)
            self.assertTrue(security_events.attach_file(root, {}))
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)

    def test_a_file_that_cannot_be_made_owner_only_gets_no_event(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            with open(path, "w", encoding="utf-8"):
                pass
            os.chmod(path, 0o644)
            self.assertTrue(security_events.attach_file(root, {}))
            os.chmod(path, 0o644)
            denied = PermissionError(1, "Operation not permitted")
            with mock.patch("os.fchmod", side_effect=denied), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(os.path.getsize(path), 0)

    def test_the_rollover_refuses_what_the_append_refuses(self) -> None:
        for name, unsafe in (("second name", self._second_name), ("symlink", self._symlink),
                             ("another user", self._other_user)):
            with self.subTest(file=name), tempfile.TemporaryDirectory() as root:
                path = os.path.join(root, security_events.FILE_NAME)
                _seed(path, "2026-12-11", 1)
                with unsafe(path), self.assertLogs("prks.security_events", level="CRITICAL"):
                    _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
                self.assertFalse(os.path.lexists(f"{path}.2026-12-11"))
                security_events.detach()

    def test_the_rollover_makes_a_readable_file_owner_only_before_it_keeps_it(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-11", 1)
            os.chmod(path, 0o644)
            _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_out")
            self.assertEqual(stat.S_IMODE(os.stat(f"{path}.2026-12-11").st_mode), 0o600)

    @staticmethod
    @contextlib.contextmanager
    def _second_name(path: str) -> Iterator[None]:
        os.link(path, path + "-other")
        yield

    @staticmethod
    @contextlib.contextmanager
    def _symlink(path: str) -> Iterator[None]:
        os.rename(path, path + "-target")
        os.symlink(path + "-target", path)
        yield

    @staticmethod
    @contextlib.contextmanager
    def _other_user(path: str) -> Iterator[None]:
        with mock.patch("os.geteuid", return_value=os.geteuid() + 1):
            yield

    def test_a_file_of_another_user_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            with open(path, "w", encoding="utf-8"):
                pass
            os.chmod(path, 0o600)
            with mock.patch("os.geteuid", return_value=os.geteuid() + 1):
                self.refused(root)
            self.assertEqual(os.path.getsize(path), 0)


class BudgetTests(_Isolated):
    def test_the_budget_is_validated_against_the_retention(self) -> None:
        days = security_events.ENV_RETENTION_DAYS
        budget = security_events.ENV_MAX_BYTES
        self.assertEqual(security_events.max_bytes({}, 90), 1 << 30)
        for env in ({budget: "1MiB"}, {budget: "-1"}, {budget: str((1 << 40) + 1)},
                    {budget: str(90 << 20), days: "90"}):
            with self.subTest(env=env), self.assertRaises(ValueError):
                security_events.check_settings(env)
        security_events.check_settings({budget: str(91 << 20), days: "90"})

    def test_a_setting_past_the_integer_conversion_limit_gets_the_fixed_message(self) -> None:
        huge = "9" * 5000
        for name, fixed in ((security_events.ENV_RETENTION_DAYS, "whole number of days"),
                            (security_events.ENV_MAX_BYTES, "whole number of bytes")):
            with self.subTest(name), self.assertRaises(ValueError) as caught:
                security_events.check_settings({name: huge})
            self.assertIn(fixed, str(caught.exception))
            self.assertTrue(str(caught.exception).startswith(name))

    def test_a_zero_padded_setting_is_its_number(self) -> None:
        security_events.check_settings({security_events.ENV_RETENTION_DAYS: "00090",
                                        security_events.ENV_MAX_BYTES: "0" * 20 + str(1 << 30)})
        self.assertEqual(security_events.retention_days({security_events.ENV_RETENTION_DAYS: "00090"}), 90)
        padded = "0" * 5000
        self.assertEqual(security_events.retention_days({security_events.ENV_RETENTION_DAYS: padded + "90"}), 90)
        self.assertEqual(security_events._explicit_bytes({security_events.ENV_MAX_BYTES: padded + str(1 << 30)}),
                         1 << 30)

    def test_a_full_day_ends_with_one_capacity_line_and_stderr_keeps_every_event(self) -> None:
        stream = io.StringIO()
        with mock.patch("sys.stderr", stream):
            security_events.configure("web")
        environ = {security_events.ENV_RETENTION_DAYS: "1", security_events.ENV_MAX_BYTES: str(2 << 20)}
        with tempfile.TemporaryDirectory() as root:
            self.assertTrue(security_events.attach_file(root, environ))
            events = 12000  # about 1.2 MB of lines against a 1 MiB daily share
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                for number in range(events):  # distinct actors: a repeated event would collapse
                    security_events.record(Event.SIGN_IN, Outcome.REFUSED, reason="throttled_acct",
                                           actor=f"U-{number}")
            self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_log_full"])
            path = os.path.join(root, security_events.FILE_NAME)
            self.assertLessEqual(os.path.getsize(path), 1 << 20)
            with open(path, encoding="utf-8") as handle:
                lines = [json.loads(line) for line in handle]
            self.assertEqual(lines[-1]["event"], "log.capacity")
            self.assertEqual(sum(line["event"] == "log.capacity" for line in lines), 1)
            self.assertEqual(len(stream.getvalue().splitlines()), events)

    def test_a_batch_that_partly_fits_keeps_its_whole_lines_before_the_capacity_line(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            handler = _handler(path, days=1, budget=8 << 10, today="2026-12-12")  # 4 KiB a day
            batch = [json.dumps({"event": "request.refused", "repeated": 2, "n": n, "pad": "x" * 200})
                     for n in range(20)]
            with self.assertLogs("prks.security_events", level="CRITICAL"):
                handler.handle(logging.makeLogRecord({"msg": "\n".join(batch), "levelno": logging.INFO}))
            with open(path, encoding="utf-8") as handle:
                lines = [json.loads(line) for line in handle]
            kept = [line for line in lines if line["event"] == "request.refused"]
            room = (4 << 10) - security_events._CAPACITY_RESERVE
            fits, used = 0, 0
            for text in batch:
                used += len(text.encode()) + 1
                if used > room:
                    break
                fits += 1
            self.assertEqual(kept, [json.loads(text) for text in batch[:fits]])
            self.assertGreater(fits, 1)
            self.assertEqual([line["n"] for line in kept], list(range(len(kept))))
            self.assertEqual(lines[-1]["event"], "log.capacity")
            self.assertLessEqual(os.path.getsize(path), handler.daily_bytes)

    def test_the_capacity_line_latches_the_day_across_writes_and_restarts(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            handler = _handler(path, days=1, budget=8 << 10, today="2026-12-12")  # 4 KiB a day
            with self.assertLogs("prks.security_events", level="CRITICAL"):
                _emit(handler, "auth.sign_in", pad=2000)
                _emit(handler, "auth.sign_in", pad=2000)  # over the share: the capacity line
                _emit(handler, "auth.sign_out")  # short enough to fit, but the day is closed
                restarted = _handler(path, days=1, budget=8 << 10, today="2026-12-12")
                _emit(restarted, "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_in", "log.capacity"])
            _emit(_handler(path, days=1, budget=8 << 10, today="2026-12-13"), "auth.sign_out")
            self.assertEqual(_events(path), ["auth.sign_out"])

    def test_a_closed_day_stays_closed_when_the_clock_returns_to_it(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)

            def kept() -> list[str]:
                return [event for name in os.listdir(root) if not name.endswith(".lock")
                        for event in _events(os.path.join(root, name))]

            def total() -> int:
                return sum(os.path.getsize(os.path.join(root, name)) for name in os.listdir(root)
                           if not name.endswith(".lock"))

            with self.assertLogs("prks.security_events", level="CRITICAL"):
                for day in ("2026-12-12", "2026-12-13"):  # 4 KiB a day, 8 KiB in all
                    handler = _handler(path, days=1, budget=8 << 10, today=day)
                    _emit(handler, "auth.sign_in", pad=2000)
                    _emit(handler, "auth.sign_in", pad=2000)
                filled = total()
                for _ in range(5):
                    for day in ("2026-12-12", "2026-12-13"):
                        _emit(_handler(path, days=1, budget=8 << 10, today=day), "auth.sign_out")
            self.assertEqual(sorted(kept()), ["auth.sign_in"] * 2 + ["log.capacity"] * 2)
            self.assertEqual(total(), filled)
            self.assertLessEqual(total(), 8 << 10)

    def test_a_copy_of_today_counts_in_today_s_share(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            with open(f"{path}.2026-12-12", "w", encoding="utf-8") as handle:
                handle.write(json.dumps({"event": "auth.sign_in", "pad": "x" * 3000}) + "\n")
            with self.assertLogs("prks.security_events", level="CRITICAL"):
                _emit(_handler(path, days=1, budget=8 << 10, today="2026-12-12"), "auth.sign_in", pad=500)
            self.assertEqual(_events(path), ["log.capacity"])

    def test_the_capacity_line_is_left_out_when_the_budget_has_no_room_for_it(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            with open(f"{path}.2026-12-11", "w", encoding="utf-8") as handle:
                handle.write(json.dumps({"event": "auth.sign_in", "pad": "x" * 8200}) + "\n")
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                _emit(_handler(path, days=1, budget=8 << 10, today="2026-12-12"), "auth.sign_out")
            self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_log_full"])
            self.assertEqual(os.path.getsize(path), 0)

    def test_a_failed_prune_is_retried_on_the_next_write(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            _seed(path, "2026-12-11", 1)
            _seed(f"{path}.2026-12-01", "2026-12-01", 1)
            handler = _handler(path, days=5, budget=64 << 20, today="2026-12-12")
            with mock.patch("os.unlink", side_effect=PermissionError(13, "Permission denied")), \
                    self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                _emit(handler, "auth.sign_out")
            self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_log_prune_failed"])
            self.assertEqual(_events(path), ["auth.sign_out"])  # the event is still kept
            self.assertTrue(os.path.exists(f"{path}.2026-12-01"))
            _emit(handler, "auth.sign_in")
            self.assertFalse(os.path.exists(f"{path}.2026-12-01"))
            self.assertEqual(_events(f"{path}.2026-12-11"), ["auth.sign_in"])

    def test_a_restart_without_a_current_file_prunes_expired_copies(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            for name in (".2026-11-01", ".2026-11-01.2", ".2026-12-10"):
                _seed(path + name, "2026-11-01", 1)
            _emit(_handler(path, days=5, budget=64 << 20, today="2026-12-12"), "auth.sign_in")
            self.assertEqual(sorted(n for n in os.listdir(root) if not n.endswith(".lock")),
                             [security_events.FILE_NAME, security_events.FILE_NAME + ".2026-12-10"])

    def test_files_kept_over_a_lowered_budget_stop_the_file_and_are_kept(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            for day in ("2026-12-10", "2026-12-11"):
                _seed(f"{path}.{day}", day, 60)  # about 4 KiB each
            before = {name: os.path.getsize(os.path.join(root, name)) for name in os.listdir(root)}
            handler = _handler(path, days=3, budget=8 << 10, today="2026-12-12")
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                _emit(handler, "auth.sign_in")
                _emit(handler, "auth.sign_in")
            self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_log_full"])
            with open(path, encoding="utf-8") as handle:
                lines = [json.loads(line) for line in handle]
            self.assertEqual([(line["event"], line["reason"]) for line in lines], [("log.capacity", "budget_full")])
            for name, size in before.items():
                self.assertEqual(os.path.getsize(os.path.join(root, name)), size)

    def test_writers_in_several_processes_share_one_budget_and_one_rollover(self) -> None:
        import multiprocessing

        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            yesterday = (datetime.now(timezone.utc) - timedelta(days=1)).date().isoformat()
            _seed(path, yesterday, 5)
            with open(path, "rb") as handle:
                seeded = handle.read()
            context = multiprocessing.get_context("spawn")
            start = context.Barrier(6)
            workers = [context.Process(target=_write_many, args=(path, start)) for _ in range(6)]
            try:
                for worker in workers:
                    worker.start()
                for worker in workers:
                    worker.join(60)
            finally:
                for worker in workers:
                    if worker.is_alive():
                        worker.kill()
                        worker.join(10)
            self.assertEqual([worker.exitcode for worker in workers], [0] * 6)
            with open(f"{path}.{yesterday}", "rb") as handle:
                self.assertEqual(handle.read(), seeded)
            limit = (64 << 10) // 2 - 1024
            with open(path, encoding="utf-8") as handle:
                lines = [json.loads(line) for line in handle]
            body = sum(len(json.dumps(line, separators=(",", ":"))) + 1 for line in lines[:-1])
            self.assertLessEqual(body, limit)
            self.assertEqual([line["event"] for line in lines].count("log.capacity"), 1)
            self.assertEqual(lines[-1]["event"], "log.capacity")


def _write_many(path: str, start: object) -> None:
    handler = security_events._FileHandler(path, days=1, budget=64 << 10)  # 32 KiB a day
    handler.setFormatter(logging.Formatter("%(message)s"))
    start.wait(30)  # type: ignore[attr-defined]
    for _ in range(60):  # 6 x 60 x about 150 bytes: well over the share
        text = json.dumps({"time": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                           "event": "auth.sign_in", "pad": "x" * 100}, separators=(",", ":"))
        handler.handle(logging.makeLogRecord({"msg": text, "levelno": logging.INFO}))



@unittest.skipUnless(os.name == "posix", "POSIX file types")
class ContentionTests(_Isolated):
    """Writers that wait for a held file lock all finish within one wait."""

    def test_concurrent_events_share_one_bound_while_another_process_holds_the_lock(self) -> None:
        wait = 0.5
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.object(security_events, "_LOCK_WAIT_SECONDS", wait), \
                mock.patch("sys.stderr", io.StringIO()) as stderr:
            path = os.path.join(root, security_events.FILE_NAME)
            security_events.configure("web", sets_log_policy=True)
            self.assertTrue(security_events.attach_file(root, {}))
            took: list[float] = []
            together = threading.Barrier(4, timeout=10)

            def sign_in(actor: str) -> None:
                together.wait()
                started = time.monotonic()
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor=actor)
                took.append(time.monotonic() - started)

            threads = [threading.Thread(target=sign_in, args=(f"U-{n}",)) for n in range(4)]
            with ExclusiveFileLock.acquire(path + ".lock", timeout=1), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(10)
            self.assertEqual(len(took), 4)
            self.assertLess(max(took), 2 * wait)
            self.assertEqual(stderr.getvalue().count('"event":"auth.sign_in"'), 4)
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-0")
            self.assertEqual(_events(path), ["auth.sign_out"])


class OverlappingAttachTests(_Isolated):
    """Of two overlapping attachments for one root, only the newest publishes a handler."""

    def test_an_attempt_overtaken_before_it_publishes_publishes_nothing(self) -> None:
        paused, go = threading.Event(), threading.Event()
        real = security_events._LOCK

        class PauseAfterCheck:
            """Holds the first attempt after its first release of ``_LOCK``: numbered, the file not opened yet."""

            def __init__(self) -> None:
                self.releases = 0
                self.first: "int | None" = None

            def __enter__(self) -> None:
                real.acquire()

            def __exit__(self, *exc: object) -> None:
                real.release()
                if threading.get_ident() != self.first:
                    return
                self.releases += 1
                if self.releases == 1:
                    paused.set()
                    go.wait(10)

        lock = PauseAfterCheck()
        with tempfile.TemporaryDirectory() as root, mock.patch("sys.stderr", io.StringIO()):
            path = os.path.join(root, security_events.FILE_NAME)
            security_events.configure("web", sets_log_policy=True)
            results: list[bool] = []

            def first() -> None:
                lock.first = threading.get_ident()
                results.append(security_events.attach_file(root, {}))

            with mock.patch.object(security_events, "_LOCK", lock):
                older = threading.Thread(target=first)
                older.start()
                self.assertTrue(paused.wait(10))
                self.assertTrue(security_events.attach_file(root, {}))
                go.set()
                older.join(10)
            self.assertEqual(results, [False])
            handlers = [h for h in security_events._LOGGER.handlers
                        if isinstance(h, security_events._FileHandler)]
            self.assertEqual(len(handlers), 1)
            self.assertIs(handlers[0], security_events._STATE.file)
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(_events(path), ["auth.sign_out"])


class RetryTests(_Isolated):
    """A file kept from a process by a passing failure is attached on a later event."""

    def setUp(self) -> None:
        super().setUp()
        self.now = 1000.0
        clock = mock.patch.object(security_events, "_monotonic", side_effect=lambda: self.now)
        wait = mock.patch.object(security_events, "_LOCK_WAIT_SECONDS", 0.05)
        clock.start()
        wait.start()
        self.addCleanup(clock.stop)
        self.addCleanup(wait.stop)

    def start_web(self, root: str, environ: dict[str, str]) -> bool:
        self.stderr = io.StringIO()
        with mock.patch("sys.stderr", self.stderr):
            security_events.configure("web", sets_log_policy=True)
        lock = os.path.join(root, security_events.FILE_NAME + ".lock")
        with ExclusiveFileLock.acquire(lock, timeout=1), \
                self.assertLogs("prks.security_events", level="CRITICAL"):
            return security_events.attach_file(root, environ)

    def test_a_busy_lock_at_start_is_retried_on_a_later_event(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            self.assertFalse(self.start_web(root, {}))
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertFalse(os.path.exists(path))
            self.now += security_events._RETRY_FIRST_SECONDS
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(_events(path), ["auth.sign_out"])
            self.assertIsNone(security_events._STATE.pending)

    def test_each_failed_retry_waits_longer(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(self.start_web(root, {}))
            lock = os.path.join(root, security_events.FILE_NAME + ".lock")
            with ExclusiveFileLock.acquire(lock, timeout=1):
                for delay in (1.0, 2.0, 4.0):
                    self.now += delay
                    security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
                    self.assertEqual(security_events._STATE.retry_at, self.now + 2 * delay)
            self.now += 7.0
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(security_events._STATE.retry_at, 1000.0 + 1 + 2 + 4 + 8)
            self.now += 1.0
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertTrue(os.path.exists(os.path.join(root, security_events.FILE_NAME)))

    def test_a_retry_does_not_replace_a_policy_stored_meanwhile(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            self.assertFalse(self.start_web(root, {security_events.ENV_RETENTION_DAYS: "30"}))
            other = security_events._FileHandler(path, days=1, budget=1)
            other.store_policy(security_events.Policy(365, 1 << 30))
            self.now += security_events._RETRY_FIRST_SECONDS
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertIn("security_event_log_policy_conflict stored_days=365", logs.output[0])
            self.assertEqual(other.stored_policy(), security_events.Policy(365, 1 << 30))
            self.assertFalse(os.path.exists(path))
            self.assertIsNone(security_events._STATE.pending)

    def test_a_retry_does_not_replace_a_policy_stored_while_the_first_attempt_failed(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            older = security_events._FileHandler(path, days=1, budget=1)
            older.store_policy(security_events.Policy(365, 1 << 30))

            def busy_after_a_peer_stored(handler: "security_events._FileHandler") -> object:
                older.store_policy(security_events.Policy(7, 1 << 28))
                raise OSError("the security event log lock is not available")

            with mock.patch("sys.stderr", io.StringIO()):
                security_events.configure("web", sets_log_policy=True)
            with mock.patch.object(security_events._FileHandler, "_locked", busy_after_a_peer_stored), \
                    self.assertLogs("prks.security_events", level="CRITICAL"):
                self.assertFalse(security_events.attach_file(root, {security_events.ENV_RETENTION_DAYS: "90"}))
            self.now += security_events._RETRY_FIRST_SECONDS
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertIn("security_event_log_policy_conflict stored_days=7", logs.output[0])
            self.assertEqual(older.stored_policy(), security_events.Policy(7, 1 << 28))
            self.assertFalse(os.path.exists(path))

    def test_a_retry_replaces_the_policy_stored_before_the_start(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            older = security_events._FileHandler(path, days=1, budget=1)
            older.store_policy(security_events.Policy(365, 1 << 30))
            self.assertFalse(self.start_web(root, {security_events.ENV_RETENTION_DAYS: "90"}))
            self.now += security_events._RETRY_FIRST_SECONDS
            with self.assertLogs("prks.security_events", level="WARNING") as logs:
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(logs.output, ["WARNING:prks.security_events:security_event_log_policy_changed "
                                           f"days=365->90 bytes={1 << 30}->{1 << 30}"])
            self.assertEqual(older.stored_policy(), security_events.Policy(90, 1 << 30))
            self.assertEqual(_events(path), ["config.change", "auth.sign_in"])

    def test_a_policy_change_is_recorded_once_when_the_file_fails_to_open_after_the_store(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            older = security_events._FileHandler(path, days=1, budget=1)
            older.store_policy(security_events.Policy(365, 1 << 30))
            real_open = security_events._open_owner_only
            failures = [OSError("the disk is full")]

            def open_once_failing(target: str, flags: int = security_events._OPEN_FLAGS) -> int:
                if target == path and failures:
                    raise failures.pop()
                return real_open(target, flags)

            self.stderr = io.StringIO()
            with mock.patch("sys.stderr", self.stderr):
                security_events.configure("web", sets_log_policy=True)
                with mock.patch.object(security_events, "_open_owner_only", open_once_failing), \
                        self.assertLogs("prks.security_events", level="WARNING"):
                    self.assertFalse(security_events.attach_file(root, {}))
                self.assertEqual(older.stored_policy(), security_events.Policy(90, 1 << 30))
                self.now += security_events._RETRY_FIRST_SECONDS
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(self.stderr.getvalue().count('"event":"config.change"'), 1)
            self.assertEqual(_events(path), ["auth.sign_in"])

    def test_a_replaced_policy_whose_directory_sync_fails_is_recorded_once(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            older = security_events._FileHandler(path, days=1, budget=1)
            older.store_policy(security_events.Policy(90, 1 << 30))
            self.stderr = io.StringIO()
            with mock.patch("sys.stderr", self.stderr):
                security_events.configure("web", sets_log_policy=True)
                with mock.patch("backend.storage.fs_durability.fsync_directory", return_value=False), \
                        self.assertLogs("prks.security_events", level="WARNING") as logs:
                    self.assertFalse(security_events.attach_file(root, {security_events.ENV_RETENTION_DAYS: "76"}))
                self.assertIn("WARNING:prks.security_events:security_event_log_policy_not_durable", logs.output)
                self.assertEqual(older.stored_policy(), security_events.Policy(76, 1 << 30))
                self.now += security_events._RETRY_FIRST_SECONDS
                security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            changes = [json.loads(line) for line in self.stderr.getvalue().splitlines()
                       if '"event":"config.change"' in line]
            self.assertEqual([(c["outcome"], c["reason"]) for c in changes],
                             [("success", "security_log_policy_not_durable")])
            self.assertEqual(_events(path), ["auth.sign_in"])

    def test_other_events_reach_stderr_while_a_retry_waits_for_the_lock(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(self.start_web(root, {}))
            self.now += security_events._RETRY_FIRST_SECONDS
            waiting = threading.Event()
            real_locked = security_events._FileHandler._locked

            def locked(handler: "security_events._FileHandler", deadline: "float | None" = None) -> object:
                waiting.set()
                return real_locked(handler, deadline)

            lock = os.path.join(root, security_events.FILE_NAME + ".lock")
            retry = threading.Thread(
                target=security_events.record, args=(Event.SIGN_IN, Outcome.SUCCESS), kwargs={"actor": "U-1"})
            with mock.patch.object(security_events, "_LOCK_WAIT_SECONDS", 30), \
                    mock.patch.object(security_events._FileHandler, "_locked", locked):
                try:
                    with ExclusiveFileLock.acquire(lock, timeout=1):
                        retry.start()
                        self.assertTrue(waiting.wait(10))
                        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
                        self.assertIn('"event":"auth.sign_out"', self.stderr.getvalue())
                        self.assertTrue(retry.is_alive())
                finally:
                    if retry.ident is not None:
                        retry.join(40)
            self.assertFalse(retry.is_alive())
            self.assertEqual(_events(os.path.join(root, security_events.FILE_NAME)), ["auth.sign_in"])

    def test_a_retry_stores_the_policy_when_none_is_stored(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            self.assertFalse(self.start_web(root, {security_events.ENV_RETENTION_DAYS: "30"}))
            self.now += security_events._RETRY_FIRST_SECONDS
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(_events(path), ["auth.sign_in"])
            handler = security_events._FileHandler(path, days=1, budget=1)
            self.assertEqual(handler.stored_policy(), security_events.Policy(30, security_events.DEFAULT_MAX_BYTES))

    @unittest.skipUnless(os.name == "posix", "POSIX FIFO")
    def test_a_refusal_is_not_retried(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            os.mkfifo(os.path.join(root, security_events.FILE_NAME))
            with self.assertLogs("prks.security_events", level="CRITICAL"):
                self.assertFalse(security_events.attach_file(root, {}))
            self.assertIsNone(security_events._STATE.pending)


class RepeatTests(_Isolated):
    """The file takes a limited number of one repeated event per window; stderr takes every one."""

    def setUp(self) -> None:
        super().setUp()
        self.now = 1000.0
        clock = mock.patch.object(security_events, "_monotonic", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.stderr = io.StringIO()
        with mock.patch("sys.stderr", self.stderr):
            security_events.configure("web")
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root, True)
        self.assertTrue(security_events.attach_file(root, {}))
        self.path = os.path.join(root, security_events.FILE_NAME)

    def lines(self) -> list[dict[str, object]]:
        with open(self.path, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle]

    def flood(self, count: int, **fields: object) -> None:
        # An admitted request: refusals before admission collapse per hour (see the anonymous test).
        fields.setdefault("actor", "U-1")
        for _ in range(count):
            security_events.record(Event.REQUEST_REFUSED, Outcome.REFUSED, reason="untrusted_host", **fields)

    def test_a_flood_of_one_event_becomes_one_repeat_line_after_its_window(self) -> None:
        burst = security_events.REPEAT_BURST
        self.flood(burst + 5)
        self.assertEqual(len(self.lines()), burst)
        self.assertEqual(len(self.stderr.getvalue().splitlines()), burst + 5)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
        *_, repeat, after = self.lines()
        self.assertEqual((repeat["event"], repeat["reason"], repeat["repeated"]),
                         ("request.refused", "untrusted_host", 5))
        self.assertLessEqual(str(repeat["since"]), str(repeat["time"]))
        self.assertNotIn("repeated", after)
        self.assertEqual(after["event"], "auth.sign_out")
        self.flood(1)
        self.assertEqual(self.lines()[-1].get("repeated"), None)

    def test_a_refusal_with_no_actor_collapses_per_hour(self) -> None:
        burst = security_events.ANONYMOUS_REPEAT_BURST
        self.flood(burst + 5, actor=None)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        self.flood(3, actor=None)
        self.assertEqual(len(self.lines()), burst)
        self.now += security_events.ANONYMOUS_REPEAT_WINDOW_SECONDS
        self.flood(1, actor=None)
        *_, repeat, after = self.lines()
        self.assertEqual((repeat["reason"], repeat["repeated"], "actor" in repeat), ("untrusted_host", 8, False))
        self.assertNotIn("repeated", after)

    def test_refusals_with_no_actor_collapse_when_signed_in_groups_fill_the_tracking_limit(self) -> None:
        from unittest import mock

        with mock.patch.object(security_events, "REPEAT_KEYS_MAX", 3):
            for user in ("U-1", "U-2", "U-3"):
                security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor=user)
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-4")
            burst = security_events.ANONYMOUS_REPEAT_BURST
            self.flood(burst + 5, actor=None)
        refused = [line for line in self.lines() if line["event"] == "request.refused"]
        self.assertEqual(len(refused), burst)

    def test_failed_sign_ins_collapse_per_hour_with_or_without_an_account(self) -> None:
        burst = security_events.ANONYMOUS_REPEAT_BURST
        for actor in (None, "U-1"):
            for _ in range(burst + 5):
                security_events.record(Event.SIGN_IN, Outcome.FAILURE, reason="invalid_credentials", actor=actor)
                security_events.record(Event.SIGN_IN, Outcome.REFUSED, reason="throttled_address", actor=actor)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        self.assertEqual(len(self.lines()), 4 * burst + 1)
        for _ in range(burst + 5):
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, reason="passkey", actor="U-1")
        self.assertEqual(sum(1 for line in self.lines() if line["outcome"] == "success"
                             and line["event"] == "auth.sign_in"), burst + 5)

    def test_csp_reports_collapse_per_hour(self) -> None:
        burst = security_events.ANONYMOUS_REPEAT_BURST
        for _ in range(burst + 5):
            security_events.record(Event.CSP_VIOLATION, Outcome.REFUSED, reason="script-src-elem")
        self.now += security_events.REPEAT_WINDOW_SECONDS
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        self.assertEqual([line["event"] for line in self.lines()].count("csp.violation"), burst)
        self.now += security_events.ANONYMOUS_REPEAT_WINDOW_SECONDS
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        repeat = [line for line in self.lines() if line["event"] == "csp.violation"][-1]
        self.assertEqual((repeat["reason"], repeat["repeated"]), ("script-src-elem", 5))

    def day_of(self, groups: "list[tuple[Event, Outcome, str, str | None]]") -> float:
        """The bytes a day of ``groups`` writes at the hourly limit, with request ids and ``repeated`` lines."""
        moment = datetime(2026, 12, 31, 23, 59, 59, 999000, tzinfo=timezone.utc)
        security_events.begin_request("f" * 12)
        try:
            per_window = sum(
                security_events.ANONYMOUS_REPEAT_BURST * (len(security_events.line(
                    event, outcome, reason=reason, actor=actor, now=moment)) + 1)
                + len(security_events._render(security_events._key(event, outcome, reason, actor, None, None),
                                              moment, repeated=(10**9, moment))) + 1
                for event, outcome, reason, actor in groups)
        finally:
            security_events.end_request()
        return per_window * 24 * 3600 / security_events.ANONYMOUS_REPEAT_WINDOW_SECONDS

    def unsigned_groups(self) -> "list[tuple[Event, Outcome, str, str | None]]":
        from backend.domain.identity.login import LoginOutcome

        # Every request.refused reason a request without a session can cause (docs/security-events.md).
        refusals = ("url_nul", "invalid_host", "untrusted_host", "origin_not_allowed", "https_required",
                    "unsupported_media_type", "length_required", "invalid_content_length", "request_too_large",
                    "invalid_json", "invalid_input")
        failures = [outcome.value for outcome in LoginOutcome
                    if outcome not in (LoginOutcome.SUCCEEDED, LoginOutcome.PASSKEY_REQUIRED, LoginOutcome.THROTTLED)]
        groups: "list[tuple[Event, Outcome, str, str | None]]" = [
            (Event.REQUEST_REFUSED, Outcome.REFUSED, reason, None) for reason in refusals]
        groups += [(Event.SIGN_IN, Outcome.FAILURE, reason, None) for reason in failures]
        groups += [(Event.SIGN_IN, Outcome.REFUSED, f"throttled_{kind}", None)
                   for kind in ("account", "address", "device")]
        return groups

    def csp_day(self) -> float:
        """The bytes one web process writes in a day of CSP reports at its 60 per hour budget."""
        from backend.api import csp_reports

        moment = datetime(2026, 12, 31, 23, 59, 59, 999000, tzinfo=timezone.utc)
        security_events.begin_request("f" * 12)
        try:
            # A repeat line is longer than the event it counts, so the bound takes every line as a repeat line.
            longest = max(len(security_events._render(
                security_events._key(Event.CSP_VIOLATION, Outcome.REFUSED, name, None, None, None),
                moment, repeated=(10**9, moment))) + 1 for name in (*csp_reports._DIRECTIVES, "other"))
        finally:
            security_events.end_request()
        return csp_reports.REPORTS_PER_WINDOW * longest * 24 * 3600 / csp_reports.WINDOW_SECONDS

    def test_a_day_of_events_without_sign_in_fits_half_of_the_smallest_share(self) -> None:
        self.assertLessEqual(self.day_of(self.unsigned_groups()), security_events.MIN_DAILY_BYTES / 2)

    def test_one_web_process_without_sign_in_fits_three_quarters_of_the_smallest_share(self) -> None:
        # Each process counts its own repeats and CSP budget; the daily share is shared by every process.
        per_process = self.day_of(self.unsigned_groups()) + self.csp_day()
        self.assertLessEqual(per_process, security_events.MIN_DAILY_BYTES * 3 / 4)
        # N web processes need a daily share of N x 1.6 MB to keep half for other events; the default covers 7.
        self.assertLessEqual(2 * per_process, 1_600_000)
        default_share = security_events.DEFAULT_MAX_BYTES / (security_events.DEFAULT_RETENTION_DAYS + 1)
        self.assertEqual(int(default_share // 1_600_000), 7)

    def test_a_day_of_failed_sign_ins_for_one_known_login_is_about_120_kb(self) -> None:
        # A login name without its password: a wrong password, then each limiter's refusal.
        actor = "U-" + "a" * 32
        groups: "list[tuple[Event, Outcome, str, str | None]]" = [
            (Event.SIGN_IN, Outcome.FAILURE, "invalid_credentials", actor)]
        groups += [(Event.SIGN_IN, Outcome.REFUSED, f"throttled_{kind}", actor)
                   for kind in ("account", "address", "device")]
        self.assertLessEqual(self.day_of(groups), 125_000)

    def test_events_that_differ_in_any_field_are_counted_apart(self) -> None:
        burst = security_events.REPEAT_BURST
        for number in range(burst + 5):
            security_events.record(Event.ACCESS_REFUSED, Outcome.REFUSED, reason="forbidden", actor=f"U-{number}")
        self.flood(burst)
        self.flood(burst, library="LIB-1")
        self.assertEqual(len(self.lines()), 3 * burst + 5)

    def test_the_repeat_line_is_written_at_exit(self) -> None:
        self.flood(security_events.REPEAT_BURST + 3)
        security_events.flush_repeats()
        self.assertEqual(self.lines()[-1]["repeated"], 3)

    def test_the_exit_flush_waits_for_a_batch_the_flusher_took(self) -> None:
        taken, release = threading.Event(), threading.Event()
        write = security_events._write_repeats

        def paused(due: "list[security_events._Due]") -> None:
            if due and threading.current_thread().name == "prks-security-repeats":
                taken.set()
                release.wait(10)
            write(due)

        with mock.patch.object(security_events, "_write_repeats", paused):
            self.flood(security_events.REPEAT_BURST + 3)
            self.now += security_events.REPEAT_WINDOW_SECONDS
            self.assertTrue(taken.wait(10))
            exiting = threading.Thread(target=security_events.flush_repeats)
            exiting.start()
            exiting.join(0.2)
            self.assertTrue(exiting.is_alive())
            release.set()
            exiting.join(10)
        self.assertEqual([line.get("repeated") for line in self.lines()][-1:], [3])
        self.assertEqual(sum(1 for line in self.lines() if "repeated" in line), 1)

    def test_the_exit_flush_writes_a_batch_an_event_writer_took_but_has_not_written(self) -> None:
        held, release = threading.Event(), threading.Event()
        admit = security_events._REPEATS.admit

        def paused(key: "security_events._Key", now: datetime) -> "tuple[bool, int | None]":
            answer = admit(key, now)
            if answer[1] is not None:
                held.set()
                release.wait(10)
            return answer

        # No flusher: only the event writer may take the ended window.
        with mock.patch.object(security_events._REPEATS, "admit", paused), \
                mock.patch.object(security_events._REPEATS, "_wake_flusher"):
            self.flood(security_events.REPEAT_BURST + 3)
            self.now += security_events.REPEAT_WINDOW_SECONDS
            writer = threading.Thread(target=security_events.record, args=(Event.SIGN_OUT, Outcome.SUCCESS),
                                      kwargs={"actor": "U-1"}, daemon=True)
            writer.start()
            self.assertTrue(held.wait(10))
            started = time.monotonic()
            security_events.flush_repeats()
            self.assertLess(time.monotonic() - started, security_events._EXIT_WAIT_SECONDS + 1)
            self.assertEqual(self.lines()[-1]["repeated"], 3)
            release.set()
            writer.join(10)
        self.assertEqual(sum(1 for line in self.lines() if "repeated" in line), 1)
        self.assertEqual(self.lines()[-1]["event"], "auth.sign_out")

    def test_the_exit_flush_waits_for_an_event_writer_that_is_writing_a_batch(self) -> None:
        appending, release = threading.Event(), threading.Event()
        handler = security_events._STATE.file
        assert isinstance(handler, security_events._FileHandler)
        append = handler._append

        def failing(data: bytes) -> bool:
            if threading.current_thread().name == "writer":
                appending.set()
                release.wait(10)
                raise OSError("disk gone")
            return append(data)

        with mock.patch.object(handler, "_append", failing), \
                mock.patch.object(security_events._REPEATS, "_wake_flusher"):
            self.flood(security_events.REPEAT_BURST + 3)
            self.now += security_events.REPEAT_WINDOW_SECONDS
            writer = threading.Thread(target=security_events.record, args=(Event.SIGN_OUT, Outcome.SUCCESS),
                                      kwargs={"actor": "U-1"}, name="writer", daemon=True)
            writer.start()
            self.assertTrue(appending.wait(10))
            exiting = threading.Thread(target=security_events.flush_repeats)
            exiting.start()
            exiting.join(0.2)
            self.assertTrue(exiting.is_alive())
            release.set()
            writer.join(10)
            exiting.join(10)
        self.assertEqual([line.get("repeated") for line in self.lines()][-1:], [3])

    def hold_the_handler(self) -> "tuple[threading.Event, threading.Thread]":
        """Hold the file handler's lock from another thread until the returned event is set."""
        handler = security_events._STATE.file
        assert handler is not None and handler.lock is not None
        lock = handler.lock
        holding, done = threading.Event(), threading.Event()

        def hold() -> None:
            with lock:
                holding.set()
                done.wait(10)

        holder = threading.Thread(target=hold, daemon=True)
        holder.start()
        self.assertTrue(holding.wait(10))
        return done, holder

    def test_batches_of_timed_out_writers_are_written_once_by_the_next_writer(self) -> None:
        burst = security_events.REPEAT_BURST
        reasons = [f"reason_{number}" for number in range(4)]
        with mock.patch.object(security_events._REPEATS, "_wake_flusher"), \
                mock.patch.object(security_events, "_LOCK_WAIT_SECONDS", 0.05):
            for reason in reasons:
                for _ in range(burst + 2):
                    security_events.record(Event.ACCESS_REFUSED, Outcome.REFUSED, reason=reason)
            self.now += security_events.REPEAT_WINDOW_SECONDS
            done, holder = self.hold_the_handler()
            for _ in range(4):
                security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
                self.assertEqual(security_events._REPEATS._taken, {})
                self.assertEqual(len(security_events._REPEATS._returned), len(reasons))
            done.set()
            holder.join(10)
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        repeats = [line for line in self.lines() if "repeated" in line]
        self.assertEqual(sorted((line["reason"], line["repeated"]) for line in repeats),
                         [(reason, 2) for reason in reasons])
        self.assertEqual(security_events._REPEATS._returned, [])
        self.assertEqual(self.lines()[-1]["actor"], "U-2")

    def test_the_timer_writes_a_batch_a_timed_out_writer_gave_back(self) -> None:
        with mock.patch.object(security_events, "_LOCK_WAIT_SECONDS", 0.05):
            self.flood(security_events.REPEAT_BURST + 3)
            done, holder = self.hold_the_handler()
            self.now += security_events.REPEAT_WINDOW_SECONDS
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
            deadline = time.monotonic() + 10
            while not security_events._REPEATS._returned and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(security_events._REPEATS._returned)
            done.set()
            holder.join(10)
            self.now = security_events._REPEATS._retry_at
            deadline = time.monotonic() + 10
            while not any("repeated" in line for line in self.lines()) and time.monotonic() < deadline:
                time.sleep(0.05)
        self.assertEqual([line["repeated"] for line in self.lines() if "repeated" in line], [3])

    def test_a_batch_whose_write_fails_is_written_by_the_next_writer(self) -> None:
        handler = security_events._STATE.file
        assert isinstance(handler, security_events._FileHandler)
        locked = handler._locked
        failures = [OSError("the security event log lock is not available")]

        def failing_once(deadline: "float | None" = None) -> Any:
            if failures:
                raise failures.pop()
            return locked(deadline)

        with mock.patch.object(security_events._REPEATS, "_wake_flusher"):
            self.flood(security_events.REPEAT_BURST + 3)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        with mock.patch.object(security_events._REPEATS, "_wake_flusher"), \
                mock.patch.object(handler, "_locked", failing_once), \
                mock.patch("sys.stderr", io.StringIO()):
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(len(security_events._REPEATS._returned), 1)
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        repeats = [line["repeated"] for line in self.lines() if "repeated" in line]
        self.assertEqual(repeats, [3])
        self.assertEqual(self.lines()[-1]["actor"], "U-2")
        self.assertEqual(security_events._REPEATS._returned, [])

    def test_a_written_batch_is_not_written_again_when_dating_the_file_fails(self) -> None:
        utime = os.utime

        def failing_touch(target: Any, *args: Any, **kwargs: Any) -> None:
            if isinstance(target, int):
                raise OSError(5, "I/O error")
            utime(target, *args, **kwargs)

        with mock.patch.object(security_events._REPEATS, "_wake_flusher"):
            self.flood(security_events.REPEAT_BURST + 3)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        with mock.patch.object(security_events._REPEATS, "_wake_flusher"), \
                mock.patch.object(security_events.os, "utime", failing_touch):
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        self.assertEqual([line["repeated"] for line in self.lines() if "repeated" in line], [3])
        self.assertEqual(security_events._REPEATS._returned, [])
        self.assertFalse(security_events._STATE.write_failed)

    def test_a_close_error_is_reported_once_and_the_batch_is_not_written_again(self) -> None:
        opened: list[int] = []
        open_log = security_events._open_owner_only
        close = os.close

        def tracked_open(path: str, *args: Any) -> int:
            fd = open_log(path, *args)
            if os.path.basename(path) == security_events.FILE_NAME and not args:  # the append, not the roll-over
                opened.append(fd)
            return fd

        def failing_close(fd: int) -> None:
            close(fd)
            if fd in opened:
                raise OSError(errno.EIO, "I/O error")

        with mock.patch.object(security_events._REPEATS, "_wake_flusher"):
            self.flood(security_events.REPEAT_BURST + 3)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        with mock.patch.object(security_events._REPEATS, "_wake_flusher"), \
                mock.patch.object(security_events, "_open_owner_only", tracked_open), \
                mock.patch.object(security_events.os, "close", failing_close), \
                self.assertLogs("prks.security_events", level="ERROR") as logs:
            security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-1")
        self.assertTrue(opened)
        self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_not_recorded"])
        self.assertTrue(security_events._STATE.write_failed)
        security_events.record(Event.SIGN_OUT, Outcome.SUCCESS, actor="U-2")
        self.assertEqual([line["repeated"] for line in self.lines() if "repeated" in line], [3])
        self.assertEqual(security_events._REPEATS._returned, [])

    def test_the_timer_waits_before_it_tries_a_returned_batch_again(self) -> None:
        moment = datetime.now(timezone.utc)
        with mock.patch.object(security_events._REPEATS, "_wake_flusher"):
            security_events._REPEATS.give_back([(("k",), 1, moment, moment)])  # pyright: ignore[reportArgumentType]
        self.assertEqual(security_events._REPEATS._next_end(), self.now + security_events.REPEAT_RETRY_SECONDS)

    def test_a_failed_timer_start_is_tried_again_on_the_next_repeat(self) -> None:
        start = threading.Thread.start
        failures = [RuntimeError("can't start new thread")]

        def start_once_failing(thread: threading.Thread) -> None:
            if thread.name == "prks-security-repeats" and failures:
                raise failures.pop()
            start(thread)

        with mock.patch.object(threading.Thread, "start", start_once_failing):
            self.flood(security_events.REPEAT_BURST + 1)
            self.assertIsNone(security_events._REPEATS._flusher)
            self.flood(1)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and "repeated" not in self.lines()[-1]:
            time.sleep(0.05)
        self.assertEqual(self.lines()[-1]["repeated"], 2)
        security_events.flush_repeats()
        self.assertEqual(sum(1 for line in self.lines() if "repeated" in line), 1)

    def test_out_of_order_writers_keep_since_before_time(self) -> None:
        key = security_events._key(Event.REQUEST_REFUSED, Outcome.REFUSED, "untrusted_host", "U-1", None, None)
        early = datetime(2026, 12, 16, 16, 29, 24, 76000, tzinfo=timezone.utc)
        for _ in range(security_events.REPEAT_BURST):
            security_events._REPEATS.admit(key, early)
        for moment in (early + timedelta(milliseconds=5), early, early + timedelta(milliseconds=2)):
            self.assertEqual(security_events._REPEATS.admit(key, moment), (False, None))
        security_events.flush_repeats()
        repeat = self.lines()[-1]
        self.assertEqual(repeat["repeated"], 3)
        self.assertEqual((repeat["since"], repeat["time"]), ("2026-12-16T16:29:24.076Z", "2026-12-16T16:29:24.081Z"))

    def test_the_repeat_line_is_written_when_the_window_ends_without_another_event(self) -> None:
        self.flood(security_events.REPEAT_BURST + 2)
        self.now += security_events.REPEAT_WINDOW_SECONDS
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and "repeated" not in self.lines()[-1]:
            time.sleep(0.05)
        self.assertEqual(self.lines()[-1]["repeated"], 2)


class PolicyTests(_Isolated):
    """Every writer of one root applies the policy the web service stored."""

    DAYS = security_events.ENV_RETENTION_DAYS
    BYTES = security_events.ENV_MAX_BYTES

    def writer(self, process: str, root: str, environ: dict[str, str]) -> bool:
        security_events.detach()
        self.stderr = io.StringIO()
        with mock.patch("sys.stderr", self.stderr):
            security_events.configure(process, sets_log_policy=process == "web")
        return security_events.attach_file(root, environ)

    def old_copy(self, root: str, age: int) -> str:
        day = (datetime.now(timezone.utc).date() - timedelta(days=age)).isoformat()
        path = os.path.join(root, f"{security_events.FILE_NAME}.{day}")
        _seed(path, day, 1)
        return path

    def test_a_cli_writer_with_default_settings_keeps_the_web_retention(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            copy = self.old_copy(root, 135)
            self.assertTrue(self.writer("web", root, {self.DAYS: "365"}))
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertTrue(self.writer("admin", root, {}))
            security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, actor="U-1")
            self.assertTrue(os.path.exists(copy))
            self.assertEqual(_events(os.path.join(root, security_events.FILE_NAME)),
                             ["auth.sign_in", "auth.login_unlock"])

    def test_a_cli_writer_with_default_settings_keeps_the_web_budget(self) -> None:
        stored = {self.DAYS: "1", self.BYTES: str(2 << 20)}
        with tempfile.TemporaryDirectory() as root:
            self.assertTrue(self.writer("web", root, stored))
            self.assertTrue(self.writer("admin", root, {}))
            with self.assertLogs("prks.security_events", level="CRITICAL"):
                for number in range(12000):  # about 1.2 MB against the stored 1 MiB daily share
                    security_events.record(Event.SIGN_IN, Outcome.REFUSED, reason="throttled_acct",
                                           actor=f"U-{number}")
            self.assertLessEqual(os.path.getsize(os.path.join(root, security_events.FILE_NAME)), 1 << 20)

    def test_an_explicit_conflicting_setting_records_to_stderr_only(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            copy = self.old_copy(root, 135)
            self.assertTrue(self.writer("web", root, {self.DAYS: "365"}))
            for environ in ({self.DAYS: "90"}, {self.BYTES: str(512 << 20)}):
                with self.subTest(environ=environ):
                    with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                        self.assertFalse(self.writer("admin", root, environ))
                    self.assertEqual(logs.output, [
                        "CRITICAL:prks.security_events:security_event_log_policy_conflict "
                        f"stored_days=365 stored_bytes={1 << 30}"])
                    security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, actor="U-1")
                    self.assertIn('"event":"auth.login_unlock"', self.stderr.getvalue())
                    self.assertTrue(os.path.exists(copy))
                    self.assertEqual(_events(os.path.join(root, security_events.FILE_NAME)), [])
            self.assertTrue(self.writer("admin", root, {self.DAYS: "365", self.BYTES: str(1 << 30)}))

    def test_an_attached_writer_checks_its_explicit_setting_against_a_policy_stored_later(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            copy = self.old_copy(root, 135)
            self.assertTrue(self.writer("web", root, {self.DAYS: "365"}))
            self.assertTrue(self.writer("admin", root, {self.DAYS: "365"}))
            peer = security_events._FileHandler(path, days=1, budget=1)
            peer.store_policy(security_events.Policy(90, 1 << 30))
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, actor="U-1")
            self.assertEqual(logs.output, [
                "CRITICAL:prks.security_events:security_event_log_policy_conflict "
                f"stored_days=90 stored_bytes={1 << 30}"])
            self.assertIn('"event":"auth.login_unlock"', self.stderr.getvalue())
            self.assertTrue(os.path.exists(copy))
            self.assertEqual(_events(path), [])

    def test_the_worker_follows_the_stored_policy_whatever_its_environment_says(self) -> None:
        import prks_app

        days = {self.DAYS: "30"}
        for stored_first, environ in ((True, days), (False, days), (True, {self.DAYS: "not a number"})):
            with self.subTest(stored_first=stored_first, environ=environ), tempfile.TemporaryDirectory() as root:
                security_events.detach()
                path = os.path.join(root, security_events.FILE_NAME)
                peer = security_events._FileHandler(path, days=1, budget=1)
                if stored_first:
                    peer.store_policy(security_events.Policy(90, 1 << 30))

                later = security_events.Policy(30 if stored_first else 90, 1 << 30)

                def run_worker(peer: security_events._FileHandler = peer, later: security_events.Policy = later,
                               root: str = root, **kwargs: object) -> int:
                    attach = kwargs["attach_security_log"]
                    assert callable(attach)
                    self.assertTrue(attach(root))
                    peer.store_policy(later)
                    security_events.record(Event.BACKUP_CREATE, Outcome.SUCCESS, library="L-1")
                    return 0

                env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
                with mock.patch.dict(os.environ, {**env, **environ}, clear=True), \
                        mock.patch("backend.runtime.dependency_check.ensure_runtime_or_exit"), \
                        mock.patch.object(prks_app, "refuse_source_checkout"), \
                        mock.patch.object(prks_app, "refuse_untested_database", return_value=None), \
                        mock.patch.object(prks_app, "configure_malware_scan"), \
                        mock.patch("logging.basicConfig"), \
                        mock.patch("backend.db.config.testing_owner_conninfo", return_value=None), \
                        mock.patch("backend.runtime.process_roles.run_worker", side_effect=run_worker), \
                        mock.patch("sys.stderr", io.StringIO()):
                    self.assertEqual(prks_app.run_role("worker", ["--testing", "--storage-root", root]), 0)
                self.assertEqual(_events(path), ["backup.create"])

    def test_an_attached_writer_without_settings_follows_a_policy_stored_later(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, security_events.FILE_NAME)
            copy = self.old_copy(root, 135)
            self.assertTrue(self.writer("web", root, {self.DAYS: "365"}))
            self.assertTrue(self.writer("admin", root, {}))
            peer = security_events._FileHandler(path, days=1, budget=1)
            peer.store_policy(security_events.Policy(90, 1 << 30))
            security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, actor="U-1")
            self.assertFalse(os.path.exists(copy))
            self.assertEqual(_events(path), ["auth.login_unlock"])

    def test_the_web_service_changes_the_stored_policy_and_says_so(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            copy = self.old_copy(root, 135)
            self.assertTrue(self.writer("web", root, {self.DAYS: "365"}))
            with self.assertLogs("prks.security_events", level="WARNING") as logs:
                self.assertTrue(self.writer("web", root, {}))
            self.assertEqual(logs.output, [
                f"WARNING:prks.security_events:security_event_log_policy_changed days=365->90 "
                f"bytes={1 << 30}->{1 << 30}"])
            policy = os.path.join(root, security_events.FILE_NAME + ".policy")
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(os.stat(policy).st_mode), 0o600)
            security_events.record(Event.SIGN_IN, Outcome.SUCCESS, actor="U-1")
            self.assertFalse(os.path.exists(copy))

    def test_without_a_stored_policy_a_cli_writer_uses_its_own(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            copy = self.old_copy(root, 135)
            self.assertTrue(self.writer("admin", root, {}))
            security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, actor="U-1")
            self.assertFalse(os.path.exists(copy))
            self.assertFalse(os.path.exists(os.path.join(root, security_events.FILE_NAME + ".policy")))

    def test_a_damaged_policy_file_records_to_stderr_only(self) -> None:
        damaged = (
            '{"retention_days": 0, "max_bytes": 1}',
            '{"retention_days": "", "max_bytes": 1073741824}',
            '{"retention_days": "365", "max_bytes": 1073741824}',
            '{"retention_days": true, "max_bytes": 1073741824}',
            '{"retention_days": 365.0, "max_bytes": 1073741824}',
            '{"max_bytes": 1073741824}',
            '{"retention_days": 365, "max_bytes": 1073741824, "extra": 1}',
            '{"retention_days": 365, "max_bytes": 2097152}',
            '{"retention_days": 365, "max_bytes": 1073741824}' + " " * 300 + "garbage",
            "",
        )
        for text in damaged:
            with self.subTest(text=text[:60]), tempfile.TemporaryDirectory() as root:
                copy = self.old_copy(root, 135)
                policy = os.path.join(root, security_events.FILE_NAME + ".policy")
                with open(policy, "w", encoding="utf-8") as handle:
                    handle.write(text)
                os.chmod(policy, 0o600)
                with self.assertLogs("prks.security_events", level="CRITICAL"):
                    self.assertFalse(self.writer("admin", root, {}))
                security_events.record(Event.LOGIN_UNLOCK, Outcome.SUCCESS, actor="U-1")
                self.assertIn('"event":"auth.login_unlock"', self.stderr.getvalue())
                self.assertTrue(os.path.exists(copy))
                self.assertFalse(os.path.exists(os.path.join(root, security_events.FILE_NAME)))
                with open(policy, encoding="utf-8") as handle:
                    self.assertEqual(handle.read(), text)

    def test_a_partial_setting_that_matches_the_stored_policy_is_used(self) -> None:
        stored = {self.DAYS: "1", self.BYTES: str(2 << 20)}
        for environ, attached in (({self.BYTES: str(2 << 20)}, True), ({self.DAYS: "1"}, True),
                                  ({self.BYTES: str(4 << 20)}, False), ({self.DAYS: "2"}, False)):
            with self.subTest(environ=environ), tempfile.TemporaryDirectory() as root:
                self.assertTrue(self.writer("web", root, stored))
                security_events.check_settings(environ, combined=False)
                self.assertEqual(self.writer("admin", root, environ), attached)
        with self.assertRaises(ValueError):
            security_events.check_settings({self.BYTES: str(2 << 20)})
        with self.assertRaises(ValueError):
            security_events.check_settings({self.BYTES: "1"}, combined=False)


if __name__ == "__main__":
    unittest.main()
