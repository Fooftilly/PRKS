"""Security events (#1787): the line format, the file and the failure boundary."""

from __future__ import annotations

import io
import json
import logging
import logging.handlers
import os
import stat
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome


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
                                    target="a b", library="‮")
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
        logging.getLogger().setLevel(logging.CRITICAL)
        self.addCleanup(logging.getLogger().setLevel, logging.WARNING)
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

    def test_retention_sets_the_rotated_copies(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            security_events.attach_file(root, {security_events.ENV_RETENTION_DAYS: "30"})
            handler = security_events._STATE.file
            assert isinstance(handler, logging.handlers.TimedRotatingFileHandler)
            self.assertEqual((handler.backupCount, handler.when, handler.utc), (30, "MIDNIGHT", True))
            security_events.detach()
            security_events.attach_file(root, {})
            handler = security_events._STATE.file
            assert isinstance(handler, logging.handlers.TimedRotatingFileHandler)
            self.assertEqual(handler.backupCount, security_events.DEFAULT_RETENTION_DAYS)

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


if __name__ == "__main__":
    unittest.main()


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

    def test_a_full_day_ends_with_one_capacity_line_and_stderr_keeps_every_event(self) -> None:
        stream = io.StringIO()
        with mock.patch("sys.stderr", stream):
            security_events.configure("web")
        environ = {security_events.ENV_RETENTION_DAYS: "1", security_events.ENV_MAX_BYTES: str(2 << 20)}
        with tempfile.TemporaryDirectory() as root:
            self.assertTrue(security_events.attach_file(root, environ))
            events = 12000  # about 1.2 MB of lines against a 1 MiB daily share
            with self.assertLogs("prks.security_events", level="CRITICAL") as logs:
                for _ in range(events):
                    security_events.record(Event.SIGN_IN, Outcome.REFUSED, reason="throttled_acct", actor="U-1")
            self.assertEqual(logs.output, ["CRITICAL:prks.security_events:security_event_log_full"])
            path = os.path.join(root, security_events.FILE_NAME)
            self.assertLessEqual(os.path.getsize(path), 1 << 20)
            with open(path, encoding="utf-8") as handle:
                lines = [json.loads(line) for line in handle]
            self.assertEqual(lines[-1]["event"], "log.capacity")
            self.assertEqual(sum(line["event"] == "log.capacity" for line in lines), 1)
            self.assertEqual(len(stream.getvalue().splitlines()), events)
