import json
import logging
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
from contextlib import contextmanager


_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from run_tests import apply_isolated_test_env

apply_isolated_test_env(_PROJECT_DIR)

from backend.runtime import log_config, security_events
from backend.runtime.log_config import OperationalFormatter, configure_stderr_logging, setup_logging
from backend.storage.config import StorageConfig


@contextmanager
def _env(*, testing=None, storage=None, log_file=None):
    keys = ("PRKS_TESTING", "PRKS_STORAGE", "PRKS_LOG_FILE")
    old = {k: os.environ.get(k) for k in keys}
    try:
        if testing is None:
            os.environ.pop("PRKS_TESTING", None)
        else:
            os.environ["PRKS_TESTING"] = testing
        if storage is None:
            os.environ.pop("PRKS_STORAGE", None)
        else:
            os.environ["PRKS_STORAGE"] = storage
        if log_file is None:
            os.environ.pop("PRKS_LOG_FILE", None)
        else:
            os.environ["PRKS_LOG_FILE"] = log_file
        yield
    finally:
        for key, value in old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


@contextmanager
def _local_time_zone(name):
    if not hasattr(time, "tzset"):
        raise unittest.SkipTest("time.tzset is POSIX only")
    old = os.environ.get("TZ")
    os.environ["TZ"] = name
    time.tzset()
    try:
        yield
    finally:
        if old is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = old
        time.tzset()


@contextmanager
def _isolated_logging():
    root = logging.getLogger()
    saved_handlers = list(root.handlers)
    saved_level = root.level
    saved_configured = getattr(root, "_prks_logging_configured", False)
    setattr(root, "_prks_logging_configured", False)
    try:
        yield lambda: [h for h in root.handlers if h not in saved_handlers]
    finally:
        created = [h for h in root.handlers if h not in saved_handlers]
        for handler in created:
            root.removeHandler(handler)
            handler.close()
        root.handlers = list(saved_handlers)
        root.setLevel(saved_level)
        setattr(root, "_prks_logging_configured", saved_configured)


class TestSetupLogging(unittest.TestCase):
    def test_basename_only_log_file_succeeds(self):
        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            old_cwd = os.getcwd()
            try:
                os.chdir(tmp)
                with _env(testing="1", storage=tmp, log_file="prks-errors.log"):
                    cfg = StorageConfig.from_env()
                    with _isolated_logging():
                        setup_logging(cfg)
                self.assertTrue(os.path.isfile(os.path.join(tmp, "prks-errors.log")))
            finally:
                os.chdir(old_cwd)

    def test_nested_temp_log_path_succeeds(self):
        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            log_file = os.path.join(tmp, "nested", "prks-errors.log")
            with _env(testing="1", storage=tmp, log_file=log_file):
                cfg = StorageConfig.from_env()
                with _isolated_logging():
                    setup_logging(cfg)
    def test_logging_initialized_omits_log_file_path(self):
        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            private_root = os.path.join(tmp, "PRIVATE_X9Q7")
            os.makedirs(private_root)
            log_file = os.path.join(private_root, "prks-errors.log")
            with _env(testing="1", storage=tmp, log_file=log_file):
                cfg = StorageConfig.from_env()
                with _isolated_logging():
                    with self.assertLogs("prks.log_config", level="INFO") as cm:
                        setup_logging(cfg)
            joined = "\n".join(cm.output)
            self.assertIn("logging_initialized", joined)
            self.assertIn("retention_days=", joined)
            self.assertNotIn("log_file=", joined)
            self.assertNotIn(private_root, joined)
            self.assertNotIn("PRIVATE_X9Q7", joined)

    def test_times_are_utc_with_a_zone(self):
        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            with _env(testing="1", storage=tmp, log_file=os.path.join(tmp, "prks-errors.log")):
                cfg = StorageConfig.from_env()
                with _isolated_logging() as added:
                    setup_logging(cfg)
                    formatters = [h.formatter for h in added()]
            self.assertEqual(len(formatters), 2)
            record = logging.LogRecord("prks.test", logging.INFO, __file__, 1, "m", None, None)
            record.created = 0.25
            with _local_time_zone("Asia/Tokyo"), mock.patch.object(security_events._STATE, "process", "web"):
                for formatter in formatters:
                    assert formatter is not None
                    self.assertEqual(json.loads(formatter.format(record)),
                                     {"time": "1970-01-01T00:00:00.250Z", "level": "INFO", "logger": "prks.test",
                                      "process": "web", "message": "m"})

    def test_a_line_names_the_request_account_and_library_while_the_request_runs(self):
        formatter = OperationalFormatter()
        record = logging.LogRecord("prks.test", logging.ERROR, __file__, 1, "slow_request status=%s", (500,), None)
        security_events.begin_request("5e6f7a8b9c0d")
        try:
            self.assertEqual(json.loads(formatter.format(record))["request_id"], "5e6f7a8b9c0d")
            self.assertNotIn("actor", json.loads(formatter.format(record)))
            security_events.note_request_actor("U-1A2B", "LIB-3C4D")
            self.assertEqual(json.loads(formatter.format(record))["library"], "LIB-3C4D")
            security_events.note_request_actor("U-1A2B", "LIB 3C4D")
            line = json.loads(formatter.format(record))
        finally:
            security_events.end_request()
        self.assertEqual((line["actor"], line["library"], line["message"]),
                         ("U-1A2B", "invalid", "slow_request status=500"))
        self.assertEqual(set(json.loads(formatter.format(record))), {"time", "level", "logger", "process", "message"})

    def test_a_job_names_its_account_and_library_only_inside_its_block(self):
        formatter = OperationalFormatter()
        record = logging.LogRecord("prks.jobs", logging.WARNING, __file__, 1, "job_failed", None, None)
        with security_events.acting_for("U-1A2B", "LIB-3C4D"):
            line = json.loads(formatter.format(record))
        with security_events.acting_for("U-1A2B", None):
            self.assertNotIn("library", json.loads(formatter.format(record)))
        self.assertEqual((line["actor"], line["library"]), ("U-1A2B", "LIB-3C4D"))
        self.assertNotIn("actor", json.loads(formatter.format(record)))

    def test_a_message_or_traceback_stays_on_one_line_without_exception_text(self):
        formatter = OperationalFormatter()
        try:
            raise ValueError("PRIVATE_X9Q7")
        except ValueError:
            record = logging.LogRecord("prks.test", logging.ERROR, __file__, 1, "a\nfake_line level=INFO", None,
                                       sys.exc_info())
        text = formatter.format(record)
        self.assertNotIn("\n", text)
        self.assertNotIn("PRIVATE_X9Q7", text)
        line = json.loads(text)
        self.assertEqual(line["message"], "a\nfake_line level=INFO")
        self.assertTrue(line["exception"].startswith("Traceback:\n"))
        self.assertTrue(line["exception"].endswith("\nValueError"))

    def test_a_level_setting_that_names_no_level_keeps_the_default(self):
        for value, expected in (("BASIC_FORMAT", logging.INFO), ("warn", logging.WARNING), ("", logging.INFO)):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"PRKS_LOG_LEVEL": value}):
                self.assertEqual(log_config.stderr_log_level(), expected)
                with _isolated_logging():
                    configure_stderr_logging()
                    self.assertEqual(logging.getLogger().level, expected)

    def test_the_error_log_joins_the_stderr_handler_without_a_second_one(self):
        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            with _env(testing="1", storage=tmp, log_file=os.path.join(tmp, "prks-errors.log")):
                cfg = StorageConfig.from_env()
                with _isolated_logging() as added:
                    configure_stderr_logging()
                    configure_stderr_logging()
                    self.assertEqual(len(added()), 1)
                    setup_logging(cfg)
                    handlers = added()
        self.assertEqual(sorted(type(h).__name__ for h in handlers),
                         ["OwnerOnlyTimedRotatingFileHandler", "StreamHandler"])

    def test_every_entry_point_writes_json_before_its_command_runs(self):
        # A fresh process: nothing configured logging before the entry point.
        program = (
            "import logging, runpy, sys\n"
            "sys.argv = [sys.argv[1]] + sys.argv[2:]\n"
            "try:\n"
            "    runpy.run_path(sys.argv[0], run_name='__main__') if sys.argv[0].endswith('.py') "
            "else runpy.run_module(sys.argv[0], run_name='__main__')\n"
            "except SystemExit:\n"
            "    pass\n"
            "logging.getLogger('prks.security_events').warning('security_event_log_policy_conflict')\n"
        )
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
        for entry in (["prks_app.py", "storage", "--help"], ["prks_app.py", "admin", "--help"],
                      ["prks_app.py", "worker", "--help"], ["backend.domain.identity.admin", "--help"]):
            with self.subTest(entry=entry):
                done = subprocess.run([sys.executable, "-c", program, *entry], cwd=_PROJECT_DIR, env=env,
                                      capture_output=True, text=True, timeout=120)
                last = done.stderr.strip().splitlines()[-1]
                line = json.loads(last)
                self.assertEqual((line["level"], line["message"]), ("WARNING", "security_event_log_policy_conflict"))

    def test_posix_log_file_is_owner_only(self):
        if os.name != "posix":
            self.skipTest("POSIX file modes")
        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            log_file = os.path.join(tmp, "prks-errors.log")
            with _env(testing="1", storage=tmp, log_file=log_file):
                cfg = StorageConfig.from_env()
                with _isolated_logging():
                    setup_logging(cfg)
                    mode = os.stat(log_file).st_mode
                    self.assertEqual(mode & 0o077, 0)
                    from logging.handlers import TimedRotatingFileHandler

                    handlers = [
                        h
                        for h in logging.getLogger().handlers
                        if isinstance(h, TimedRotatingFileHandler)
                    ]
                    self.assertTrue(handlers)
                    handlers[0].doRollover()
                    self.assertTrue(os.path.isfile(log_file))
                    self.assertEqual(os.stat(log_file).st_mode & 0o077, 0)

    def test_handlers_use_privacy_safe_formatter(self):
        from backend.runtime.log_safety import PrivacySafeFormatter

        with tempfile.TemporaryDirectory(prefix="prks-log-") as tmp:
            log_file = os.path.join(tmp, "prks-errors.log")
            with _env(testing="1", storage=tmp, log_file=log_file):
                cfg = StorageConfig.from_env()
                with _isolated_logging() as added:
                    setup_logging(cfg)
                    self.assertTrue(added())
                    for handler in added():
                        self.assertIsInstance(handler.formatter, PrivacySafeFormatter)



class SharedLogRotationTests(unittest.TestCase):
    """Two processes' handlers on one error log (web processes beside each other)."""

    def setUp(self):
        from backend.runtime.log_config import OwnerOnlyTimedRotatingFileHandler

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = os.path.join(tmp.name, "prks-errors.log")
        self.handlers = [OwnerOnlyTimedRotatingFileHandler(self.path, when="midnight", backupCount=7,
                                                            encoding="utf-8") for _ in range(2)]
        for handler in self.handlers:
            handler.setFormatter(logging.Formatter("%(message)s"))
            self.addCleanup(handler.close)

    def write(self, handler, message):
        handler.handle(logging.LogRecord("prks", logging.ERROR, __file__, 1, message, None, None))

    def read(self, path):
        with open(path, encoding="utf-8") as handle:
            return handle.read().split()

    def midnight_passed(self, *handlers, path=None):
        """The log's last record is from yesterday, and each handler's rollover is due."""
        yesterday = time.time() - 86400
        os.utime(path or self.path, (yesterday, yesterday))
        for handler in handlers:
            handler.rolloverAt = 0

    def dated(self):
        return sorted(name for name in os.listdir(os.path.dirname(self.path))
                      if name not in ("prks-errors.log", "prks-errors.log.rotate.lock"))

    def test_a_day_is_rotated_once_and_every_process_follows_the_new_file(self):
        first, second = self.handlers
        self.write(first, "a1")
        self.write(second, "b1")
        self.midnight_passed(first, second)
        self.write(first, "a2")  # rotates
        self.write(second, "b2")  # finds the day rotated: reopens, rotates nothing
        self.write(first, "a3")
        (dated,) = self.dated()
        self.assertEqual(self.read(os.path.join(os.path.dirname(self.path), dated)), ["a1", "b1"])
        self.assertEqual(self.read(self.path), ["a2", "b2", "a3"])
        self.assertGreater(second.rolloverAt, 0)

    def test_a_process_reopens_the_log_another_rotated_before_its_own_midnight(self):
        first, second = self.handlers
        self.write(first, "a1")
        self.write(second, "b1")
        self.midnight_passed(first)
        self.write(first, "a2")
        self.write(second, "b2")  # its own rollover is not due, but its file was rotated away
        (dated,) = self.dated()
        self.assertEqual(self.read(os.path.join(os.path.dirname(self.path), dated)), ["a1", "b1"])
        self.assertEqual(self.read(self.path), ["a2", "b2"])

    def test_a_late_writer_archives_the_log_another_started_on_an_earlier_day(self):
        from unittest import mock

        from backend.runtime import log_config

        def noon(day):
            return time.mktime((2025, 12, day, 12, 0, 0, 0, 0, -1))

        def write_on(day, handler, message):
            with mock.patch.object(log_config.time, "time", lambda: noon(day)):
                self.write(handler, message)
            os.utime(self.path, (noon(day), noon(day)))

        first, second = self.handlers
        for handler in self.handlers:
            handler.backupCount = 2
            handler.rolloverAt = handler.computeRollover(int(noon(1)))
        write_on(1, first, "a1")
        write_on(1, second, "b1")
        write_on(3, first, "a3")
        write_on(4, second, "b4")
        write_on(4, first, "a4")
        write_on(9, first, "a9")
        write_on(9, second, "b9")
        folder = os.path.dirname(self.path)
        # Two archives are kept, so the first day's is pruned.
        self.assertEqual({name: self.read(os.path.join(folder, name)) for name in self.dated()},
                         {"prks-errors.log.2025-12-03": ["a3"], "prks-errors.log.2025-12-04": ["b4", "a4"]})
        self.assertEqual(self.read(self.path), ["a9", "b9"])

    def test_a_reopen_after_a_failed_one_takes_over_the_day_of_the_log_it_opens(self):
        from unittest import mock

        from backend.runtime import log_config

        def write_on(day, handler, message):
            noon = time.mktime((2025, 12, day, 12, 0, 0, 0, 0, -1))
            with mock.patch.object(log_config.time, "time", lambda: noon):
                self.write(handler, message)
            os.utime(self.path, (noon, noon))

        first, second = self.handlers
        for handler in self.handlers:
            handler.rolloverAt = handler.computeRollover(
                int(time.mktime((2025, 12, 1, 12, 0, 0, 0, 0, -1))))
        write_on(1, first, "a1")
        write_on(1, second, "b1")
        write_on(3, first, "a3")
        with (mock.patch.object(second, "_open", side_effect=OSError("gone")),
              mock.patch("sys.stderr")):
            write_on(3, second, "dropped")
        write_on(4, second, "b4")
        write_on(4, first, "a4")
        folder = os.path.dirname(self.path)
        self.assertEqual({name: self.read(os.path.join(folder, name)) for name in self.dated()},
                         {"prks-errors.log.2025-12-01": ["a1", "b1"], "prks-errors.log.2025-12-03": ["a3"]})
        self.assertEqual(self.read(self.path), ["b4", "a4"])

    def test_the_first_lines_in_an_empty_shared_log_stay_in_the_current_log(self):
        from unittest import mock

        from backend.runtime import log_config

        def noon(day):
            return time.mktime((2025, 12, day, 12, 0, 0, 0, 0, -1))

        def write_on(day, handler, message):
            with mock.patch.object(log_config.time, "time", lambda: noon(day)):
                self.write(handler, message)
            os.utime(self.path, (noon(day), noon(day)))

        first, second = self.handlers
        os.utime(self.path, (noon(1), noon(1)))
        for handler in self.handlers:
            handler.rolloverAt = handler.computeRollover(int(noon(1)))
        write_on(4, first, "a4")
        write_on(4, second, "b4")
        self.assertEqual(self.dated(), [])
        self.assertEqual(self.read(self.path), ["a4", "b4"])
        write_on(5, second, "b5")
        write_on(5, first, "a5")
        self.assertEqual(self.dated(), ["prks-errors.log.2025-12-04"])
        self.assertEqual(self.read(os.path.join(os.path.dirname(self.path), "prks-errors.log.2025-12-04")), ["a4", "b4"])
        self.assertEqual(self.read(self.path), ["b5", "a5"])

    def test_an_archive_names_its_day_when_the_clock_changes_before_the_next_record(self):
        def noon(month, day):
            return time.mktime((2026, month, day, 12, 0, 0, 0, 0, -1))

        # The clock changes on 8 March and 1 November in New York, and at midnight on 6 September in Santiago.
        for zone, wrote, writes_next in (("America/New_York", (3, 6), (3, 9)), ("America/New_York", (3, 8), (3, 9)),
                                         ("America/New_York", (10, 30), (11, 2)), ("America/New_York", (11, 1), (11, 2)),
                                         ("America/Santiago", (9, 5), (9, 7)), ("America/Santiago", (4, 4), (4, 6))):
            with self.subTest(zone=zone, wrote=wrote), _local_time_zone(zone):
                for name in os.listdir(os.path.dirname(self.path)):
                    if name != "prks-errors.log":
                        os.remove(os.path.join(os.path.dirname(self.path), name))
                handler = self.handlers[0]
                self.write(handler, "quiet")
                os.utime(self.path, (noon(*wrote), noon(*wrote)))
                handler.rolloverAt = 0
                with mock.patch.object(log_config.time, "time", lambda now=noon(*writes_next): now):
                    self.write(handler, "next")
                self.assertEqual(self.dated(), ["prks-errors.log.2026-%02d-%02d" % wrote])
                self.assertEqual(self.read(self.path), ["next"])

    def test_rotations_due_for_different_days_keep_every_record_and_no_empty_archive(self):
        import threading
        from unittest import mock

        from backend.runtime import log_config

        folder = os.path.dirname(self.path)
        for day in ("2026-11-16", "2026-11-17"):  # two days already kept
            with open(f"{self.path}.{day}", "w", encoding="utf-8") as handle:
                handle.write(f"old-{day}\n")
        first, second = self.handlers
        for handler in self.handlers:
            handler.backupCount = 2
        self.write(first, "a1")
        self.write(second, "b1")
        # A quiet writer is still due for an earlier day than a busy one.
        noon = time.mktime((2026, 11, 19, 12, 0, 0, 0, 0, -1))
        os.utime(self.path, (noon, noon))
        first.rolloverAt = second.rolloverAt = 0
        due = [int(time.mktime((2026, 11, 21, 0, 0, 0, 0, 0, -1)))]  # would archive 2026-11-20
        compute = second.computeRollover
        moved = mock.patch.object(second, "computeRollover", lambda moment: due.pop() if due else compute(moment))
        moved.start()
        self.addCleanup(moved.stop)
        real_link, real_acquire = os.link, log_config.ExclusiveFileLock.acquire
        other = threading.Thread(target=self.write, args=(second, "b2"))
        waiting, populated = threading.Event(), threading.Event()

        def acquire(path, **kwargs):
            if threading.current_thread() is other:
                waiting.set()
                # Its turn comes only once the first has rotated and written
                # to the new log, so the new file is not empty: only the file
                # identity tells the second that its own file is rotated.
                self.assertTrue(populated.wait(5))
            return real_acquire(path, **kwargs)

        def link_then_let_the_other_rotate(src, dst):
            real_link(src, dst)
            if not other.is_alive() and not waiting.is_set():
                # The other process asks to rotate while this one is between
                # its link and its unlink: it waits for the lock, then takes it.
                other.start()
                self.assertTrue(waiting.wait(5))

        with (mock.patch("backend.runtime.log_config.os.link", link_then_let_the_other_rotate),
              mock.patch.object(log_config.ExclusiveFileLock, "acquire", acquire)):
            try:
                self.write(first, "a2")
                self.assertEqual(self.read(self.path), ["a2"])
            finally:
                populated.set()
                if other.is_alive() or waiting.is_set():
                    other.join(10)
        self.assertFalse(other.is_alive())
        self.write(second, "b3")
        # One archive for the day that had records; the older kept day is not
        # pruned to make room for an empty one.
        self.assertEqual(self.dated(), ["prks-errors.log.2026-11-17", "prks-errors.log.2026-11-19"])
        self.assertEqual(self.read(os.path.join(folder, "prks-errors.log.2026-11-19")), ["a1", "b1"])
        self.assertEqual(sorted(self.read(self.path)), ["a2", "b2", "b3"])

    def test_a_failed_reopen_drops_one_record_and_the_next_one_reopens(self):
        from unittest import mock

        first, second = self.handlers
        self.write(first, "a1")
        self.write(second, "b1")
        self.midnight_passed(first)
        self.write(first, "a2")  # rotates: the second now holds the rotated file
        import io

        stderr = io.StringIO()
        with (mock.patch.object(second, "_open", side_effect=OSError("/private/path gone")),
              mock.patch("sys.stderr", stderr)):
            self.write(second, "lost secret title")  # contained, not raised to the caller
        # Reported by type only: neither the record nor the error text leaks.
        self.assertEqual(stderr.getvalue().count("\n"), 1)
        notice = json.loads(stderr.getvalue())
        self.assertEqual((notice["level"], notice["logger"], notice["message"]),
                         ("ERROR", "prks.log_config", "prks_log_file_write_failed error_type=OSError"))
        self.assertIsNone(second.stream)
        self.write(second, "b2")
        self.assertEqual(self.read(self.path), ["a2", "b2"])

    @unittest.skipUnless(sys.platform.startswith("linux"), "/dev/stderr on a pipe is Linux behaviour")
    def test_a_log_sent_to_piped_stderr_is_written_there(self):
        import subprocess

        script = (
            "import logging\n"
            "from backend.runtime.log_config import OwnerOnlyTimedRotatingFileHandler as H\n"
            "h = H('/dev/stderr', when='midnight', backupCount=7, encoding='utf-8')\n"
            "h.setFormatter(logging.Formatter('%(message)s'))\n"
            "h.handle(logging.LogRecord('prks', logging.ERROR, 'x', 1, 'on-the-pipe', None, None))\n"
            "h.rolloverAt = 0\n"
            "h.handle(logging.LogRecord('prks', logging.ERROR, 'x', 1, 'after-midnight', None, None))\n"
            "h.close()\n"
        )
        done = subprocess.run([sys.executable, "-c", script], cwd=os.path.dirname(os.path.dirname(__file__)),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, check=False)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stderr.decode().split(), ["on-the-pipe", "after-midnight"])

    def test_a_symlink_to_a_log_not_created_yet_resolves_to_its_target(self):
        from unittest import mock

        from backend.runtime import log_config

        folder = os.path.dirname(self.path)
        target = os.path.join(folder, "later.log")
        link = os.path.join(folder, "link.log")
        os.symlink(target, link)
        real_stat, created = os.stat, []

        def target_appears_after_the_check(path, *args, **kwargs):
            try:
                return real_stat(path, *args, **kwargs)
            finally:
                if not created:
                    created.append(path)
                    open(target, "w").close()  # another process creates it now

        with mock.patch("backend.runtime.log_config.os.stat", target_appears_after_the_check):
            self.assertEqual(log_config._log_target(link), os.path.realpath(target))

    def test_a_symlinked_log_is_rotated_where_it_points_and_the_link_stays(self):
        from backend.runtime import log_config

        folder = os.path.dirname(self.path)
        target = os.path.join(folder, "real", "errors.log")
        os.makedirs(os.path.dirname(target))
        link = os.path.join(folder, "current.log")
        os.symlink(target, link)
        handler = log_config.OwnerOnlyTimedRotatingFileHandler(link, when="midnight", backupCount=7, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(message)s"))
        self.addCleanup(handler.close)
        self.write(handler, "before")
        self.midnight_passed(handler, path=target)
        self.write(handler, "after")
        self.assertTrue(os.path.islink(link))
        self.assertEqual(self.read(link), ["after"])
        (dated,) = [name for name in os.listdir(os.path.dirname(target)) if name not in ("errors.log", "errors.log.rotate.lock")]
        self.assertEqual(self.read(os.path.join(os.path.dirname(target), dated)), ["before"])
