import contextlib
import json
import logging
import os
import stat
import sys
import time
from datetime import datetime, timezone
from logging.handlers import TimedRotatingFileHandler

from backend.runtime import security_events
from backend.runtime.log_safety import PrivacySafeFormatter, safe_error_type
from backend.storage.file_lock import ExclusiveFileLock, LockBusy, LockUnavailable
from backend.storage.config import StorageConfig


_DEFAULT_ROTATE_WHEN = "midnight"
_DEFAULT_ROTATE_INTERVAL = 1
_DEFAULT_RETENTION_DAYS = 7
_OWNER_ONLY_MODE = 0o600
# How long a rollover waits for another process that is rotating the same log.
_ROTATE_LOCK_WAIT_SECONDS = 5.0
_ROTATE_LOCK_SUFFIX = ".rotate.lock"
LOGGER = logging.getLogger("prks.log_config")


def _level(name: str, default: int) -> int:
    level = logging.getLevelNamesMapping().get((os.environ.get(name) or "").strip().upper())
    return default if level is None else level


def stderr_log_level() -> int:
    """``PRKS_LOG_LEVEL``: the level of the process log of every role."""
    return _level("PRKS_LOG_LEVEL", logging.INFO)


def _resolve_file_log_level() -> int:
    return _level("PRKS_LOG_FILE_LEVEL", logging.ERROR)


def _resolve_retention_days() -> int:
    raw = (os.environ.get("PRKS_LOG_RETENTION_DAYS") or "").strip()
    if not raw:
        return _DEFAULT_RETENTION_DAYS
    try:
        days = int(raw)
    except ValueError:
        return _DEFAULT_RETENTION_DAYS
    return max(1, days)


def chmod_owner_only(path: str, *, report: bool = False) -> None:
    if os.name != "posix":
        return
    try:
        os.chmod(path, _OWNER_ONLY_MODE)
        mode = os.stat(path).st_mode
    except OSError as exc:
        if report:
            LOGGER.error("log_file_mode_failed error_type=%s", safe_error_type(exc))
        return
    if report and (mode & 0o077):
        LOGGER.error("log_file_mode_insecure")


def _log_target(filename) -> str:
    """The file a configured log path writes to: a symlink to a log file, or
    one not created yet, resolves to it; anything else keeps the configured
    path. ``/dev/stderr`` on a pipe resolves to a ``pipe:[...]`` label no
    name can open, so it is opened by the configured path, as before.
    """
    configured = os.path.abspath(os.fspath(filename))
    # One stat decides, so a target another process creates meanwhile can
    # never leave this process rotating the symlink instead of its target.
    try:
        kind = os.stat(configured).st_mode
    except FileNotFoundError:
        return os.path.realpath(configured)
    except OSError:
        return configured
    return os.path.realpath(configured) if stat.S_ISREG(kind) else configured


class OwnerOnlyTimedRotatingFileHandler(TimedRotatingFileHandler):
    """The error log: owner-only, rotated at midnight, shared by processes.

    Several PRKS processes on one root (web processes, ``worker``) write the
    same file, each through its own handler. The stdlib rollover assumes one
    writer: a second process that finds the day already rotated returns
    without reopening, so it keeps writing into the rotated file and retries
    on every record. Here a rollover hard-links the file to its dated name,
    which only one process can do for a given day, and every process reopens
    the log when the name no longer points at the file it holds. The last
    record in the held file decides its day, so each archive holds the day
    it names.

    A configured symlink is resolved once, here: opening, rotating and
    pruning all act on the file it names, so the link itself stays in place.
    """

    def __init__(self, filename, *args, **kwargs):
        super().__init__(_log_target(filename), *args, **kwargs)

    def emit(self, record):
        try:
            self._reopen_if_moved()
        except Exception:
            # The same boundary as the inherited emit: a log that cannot be
            # reopened never fails the caller.
            self.handleError(record)
            return
        super().emit(record)

    def handleError(self, record):
        """Report a failed log write without the record or its traceback.

        The stdlib default prints both to stderr, which would bypass
        ``PrivacySafeFormatter``; only the exception type is reported here.
        """
        if not logging.raiseExceptions:
            return
        notice = logging.LogRecord(LOGGER.name, logging.ERROR, __file__, 0, "prks_log_file_write_failed error_type=%s",
                                   (safe_error_type(sys.exc_info()[1]),), None)
        # When stderr itself is gone there is nothing left to report to.
        with contextlib.suppress(Exception):
            sys.stderr.write(OperationalFormatter().format(notice) + "\n")

    def _reopen_if_moved(self) -> None:
        """Open the log when this handler holds no file, or one another process rotated."""
        if self.stream is not None:
            try:
                held = os.fstat(self.stream.fileno())
            except (OSError, ValueError):
                return
            try:
                if os.path.samestat(held, os.stat(self.baseFilename)):
                    return
            except FileNotFoundError:
                pass
            except OSError:
                return
            self.stream.close()
            # A failed open leaves no closed stream behind: the next record
            # opens the log again.
            self.stream = None
        self.stream = self._open()
        # As for a process that starts on it. A date kept from another file
        # would archive this one under the wrong day.
        self.rolloverAt = self.computeRollover(int(os.fstat(self.stream.fileno()).st_mtime))

    def shouldRollover(self, record):
        """Whether the held file's last record is from an earlier day.

        The kept date alone is not enough: processes that start on one empty
        log all keep that day, whenever its first record comes.
        """
        if not super().shouldRollover(record):
            return False
        if self.stream is None:
            return True
        try:
            held = os.fstat(self.stream.fileno())
        except (OSError, ValueError):
            return True
        now = int(time.time())
        # An empty log has no day to archive.
        self.rolloverAt = self.computeRollover(int(held.st_mtime) if held.st_size else now)
        return now >= self.rolloverAt

    def doRollover(self):
        current = int(time.time())
        t = self.rolloverAt - self.interval
        time_tuple = time.gmtime(t) if self.utc else time.localtime(t)
        if not self.utc:
            dst_now = time.localtime(current)[-1]
            if dst_now != time_tuple[-1]:
                time_tuple = time.localtime(t + (3600 if dst_now else -3600))
        dated = self.rotation_filename(self.baseFilename + "." + time.strftime(self.suffix, time_tuple))
        held = None
        if self.stream:
            try:
                held = os.fstat(self.stream.fileno())
            except (OSError, ValueError):
                held = None
            self.stream.close()
            self.stream = None
        if self._rotate_once(dated, held) and self.backupCount > 0:
            for old in self.getFilesToDelete():
                try:
                    os.remove(old)
                except FileNotFoundError:
                    pass  # another process removed it first
        if not self.delay:
            self.stream = self._open()
        self.rolloverAt = self.computeRollover(current)
        chmod_owner_only(self.baseFilename, report=True)

    def _rotate_once(self, dated: str, held: "os.stat_result | None") -> bool:
        """Give the current log its dated name, under a rotation lock; True when this process did.

        The lock is an OS lock on a file beside the log (``<log>.rotate.lock``),
        never on the log itself, so taking it creates no empty log. Two
        processes rotating at once, due for the same day or for different
        ones, take turns. A process rotates only the file it was writing
        (``held``): the second finds that file already renamed, or the log
        gone or empty, and archives nothing. So records written since the
        first rotation are never archived under another day, no empty
        archive is kept, and no retained archive is pruned for either.
        """
        try:
            lock = ExclusiveFileLock.acquire(self.baseFilename + _ROTATE_LOCK_SUFFIX,
                                             timeout=_ROTATE_LOCK_WAIT_SECONDS)
        except (LockBusy, LockUnavailable):
            return False  # another process is rotating it, or it cannot be locked
        try:
            try:
                current = os.stat(self.baseFilename)
            except OSError:
                return False  # gone: another process is between its rotation and its reopen
            if held is not None and not os.path.samestat(held, current):
                return False  # another process rotated the file this one was writing
            if not stat.S_ISREG(current.st_mode) or current.st_size == 0:
                return False  # nothing to archive, or not a file (``/dev/stderr``)
            if os.path.exists(dated):
                return False  # this day is rotated already, by another process
            try:
                os.link(self.baseFilename, dated)
            except FileExistsError:
                return False
            except OSError:
                # No hard links here: rename instead.
                try:
                    os.rename(self.baseFilename, dated)
                except OSError:
                    return False
                return True
            try:
                os.unlink(self.baseFilename)
            except OSError:
                # Another process still holds it open where that forbids the
                # unlink (Windows): undo, and keep writing to one file today.
                try:
                    os.unlink(dated)
                except OSError:
                    pass
                return False
            return True
        finally:
            lock.release()

    def _open(self):
        if os.name == "posix":
            flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT
            fd = os.open(self.baseFilename, flags, _OWNER_ONLY_MODE)
            try:
                # TimedRotatingFileHandler always opens in "a" mode (it takes
                # no mode argument), which matches O_APPEND above. The literal
                # keeps the stream a TextIOWrapper, as FileHandler._open returns.
                stream = os.fdopen(
                    fd,
                    "a",
                    encoding=self.encoding,
                    errors=getattr(self, "errors", None),
                )
            except Exception:
                os.close(fd)
                raise
            chmod_owner_only(self.baseFilename)
            return stream
        return super()._open()


class OperationalFormatter(PrivacySafeFormatter):
    """One JSON object per line: UTC time, level, logger, the security events' correlation fields, and the message."""

    def format(self, record: logging.LogRecord) -> str:
        moment = datetime.fromtimestamp(record.created, timezone.utc)
        fields: dict[str, str] = {
            "time": moment.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            **security_events.log_context(),
            "message": record.getMessage(),
        }
        if record.exc_info:
            fields["exception"] = self.formatException(record.exc_info).rstrip("\n")
        return json.dumps(fields, ensure_ascii=True, separators=(",", ":"))


def _formatter() -> OperationalFormatter:
    return OperationalFormatter()


def stderr_handler() -> logging.Handler:
    """A stderr handler of the process log: JSON lines, privacy-safe tracebacks."""
    handler = logging.StreamHandler()
    handler.setFormatter(_formatter())
    return handler


def configure_stderr_logging() -> None:
    """The process log: JSON lines on stderr from ``PRKS_LOG_LEVEL`` up. Idempotent.

    Every role calls it at start, before any warning, so no line falls back to the stdlib's plain text.
    """
    root = logging.getLogger()
    # The handler is kept on the root logger, which survives module reloads.
    if getattr(root, "_prks_stderr_handler", None) in root.handlers:
        return
    handler = stderr_handler()
    root.setLevel(stderr_log_level())
    root.addHandler(handler)
    setattr(root, "_prks_stderr_handler", handler)


def setup_logging(config: StorageConfig) -> None:
    """Add the error log file to the process log, once the root is validated."""
    root = logging.getLogger()
    if getattr(root, "_prks_logging_configured", False):
        return

    configure_stderr_logging()
    level = stderr_log_level()
    file_level = _resolve_file_log_level()
    log_file = config.log_file
    retention_days = _resolve_retention_days()
    parent = os.path.dirname(log_file) or "."
    os.makedirs(parent, exist_ok=True)

    formatter = _formatter()

    file_handler = OwnerOnlyTimedRotatingFileHandler(
        log_file,
        when=_DEFAULT_ROTATE_WHEN,
        interval=_DEFAULT_ROTATE_INTERVAL,
        backupCount=retention_days,
        encoding="utf-8",
    )
    file_handler.setLevel(file_level)
    file_handler.setFormatter(formatter)

    root.addHandler(file_handler)
    # A marker on the root logger survives module reloads; Logger has no such attribute.
    setattr(root, "_prks_logging_configured", True)

    chmod_owner_only(log_file, report=True)

    LOGGER.info(
        "logging_initialized level=%s file_level=%s retention_days=%s",
        logging.getLevelName(level),
        logging.getLevelName(file_level),
        retention_days,
    )
