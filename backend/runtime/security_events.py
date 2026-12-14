"""Security events: the one interface that records them (#1787, ``docs/security-events.md``).

Each event is one JSON line on the ``prks.security`` logger: UTC time, the
event name, its outcome, a fixed reason code and opaque ids. A caller can
pass nothing else, so research content, credentials, URLs, paths and client
addresses cannot reach it. Events go to stderr from process start, and to
the owner-only ``prks-security.log`` in the storage root once the process
has proven the root belongs to its database. The log level settings do not
filter them. The file keeps ``PRKS_SECURITY_LOG_RETENTION_DAYS`` daily copies
within ``PRKS_SECURITY_LOG_MAX_BYTES``, counted over the files kept: each day
gets an equal share. A day that fills its share, or finds the whole budget
used, ends with one ``log.capacity`` line while later events still reach
stderr.

A caller records an outcome after the decision that owns it is final: after
the commit that applied a change, or after the refusal was decided.
Recording never raises: a failed write is reported once on the error log,
and the operation goes on.
"""

from __future__ import annotations

import contextlib
import contextvars
import json
import logging
import os
import re
import stat
import sys
import threading
from datetime import date, datetime, timedelta, timezone
from enum import Enum
from typing import Callable, Mapping, Optional

from backend.storage.file_lock import ExclusiveFileLock, LockBusy, LockUnavailable
from backend.storage.fs_durability import fsync_open_file
from backend.runtime.log_safety import safe_log_id, safe_log_label
from backend.storage.root_marker import SECURITY_LOG_NAME as FILE_NAME

LOGGER_NAME = "prks.security"
ENV_RETENTION_DAYS = "PRKS_SECURITY_LOG_RETENTION_DAYS"
DEFAULT_RETENTION_DAYS = 90
MAX_RETENTION_DAYS = 3650
ENV_MAX_BYTES = "PRKS_SECURITY_LOG_MAX_BYTES"
DEFAULT_MAX_BYTES = 1 << 30
MIN_DAILY_BYTES = 1 << 20
MAX_MAX_BYTES = 1 << 40
# Room kept in each day's share for the line that says the share is full.
_CAPACITY_RESERVE = 1024
_LOCK_SUFFIX = ".lock"
_LOCK_WAIT_SECONDS = 2.0

_LOGGER = logging.getLogger(LOGGER_NAME)
_ERRORS = logging.getLogger("prks.security_events")
_REQUEST_ID: contextvars.ContextVar[str] = contextvars.ContextVar("prks_security_request_id", default="")
_LOCK = threading.Lock()


class _State:
    process = "unknown"
    stderr: Optional[logging.Handler] = None
    file: Optional[logging.Handler] = None
    file_path: Optional[str] = None
    write_failed = False
    full_reported = False


_STATE = _State()


class Event(Enum):
    SIGN_IN = "auth.sign_in"
    SIGN_OUT = "auth.sign_out"
    PASSWORD_CHANGE = "auth.password_change"
    PASSWORD_RESET = "auth.password_reset"
    SESSIONS_END = "auth.sessions_end"
    LOGIN_UNLOCK = "auth.login_unlock"
    ACCESS_REFUSED = "access.refused"
    SETUP_TOKEN_ISSUE = "setup.token_issue"
    SETUP_COMPLETE = "setup.complete"
    SETUP_CHOOSE_FOLDER = "setup.choose_folder"
    LOG_CAPACITY = "log.capacity"


class Outcome(Enum):
    SUCCESS = "success"
    FAILURE = "failure"  # attempted, and it did not succeed
    REFUSED = "refused"  # a control refused it before it ran


def retention_days(environ: Mapping[str, str]) -> int:
    raw = (environ.get(ENV_RETENTION_DAYS) or "").strip()
    if not raw:
        return DEFAULT_RETENTION_DAYS
    if not (raw.isascii() and raw.isdigit()) or not 1 <= int(raw) <= MAX_RETENTION_DAYS:
        raise ValueError(f"{ENV_RETENTION_DAYS} must be a whole number of days from 1 to {MAX_RETENTION_DAYS}.")
    return int(raw)


def max_bytes(environ: Mapping[str, str], days: int) -> int:
    raw = (environ.get(ENV_MAX_BYTES) or "").strip()
    if not raw:
        value = DEFAULT_MAX_BYTES
    elif raw.isascii() and raw.isdigit() and int(raw) <= MAX_MAX_BYTES:
        value = int(raw)
    else:
        raise ValueError(f"{ENV_MAX_BYTES} must be a whole number of bytes up to {MAX_MAX_BYTES}.")
    if value // (days + 1) < MIN_DAILY_BYTES:
        raise ValueError(
            f"{ENV_MAX_BYTES} must give each of the {ENV_RETENTION_DAYS} days and today at least "
            f"{MIN_DAILY_BYTES} bytes."
        )
    return value


def check_settings(environ: Mapping[str, str]) -> None:
    """Raise ``ValueError`` with the fix when the retention settings are invalid."""
    max_bytes(environ, retention_days(environ))


# CRITICAL, the highest level PRKS_LOG_LEVEL accepts: no log level setting hides
# that the security record is incomplete.
def _write_failed() -> None:
    with _LOCK:
        first = not _STATE.write_failed
        _STATE.write_failed = True
    if first:
        _ERRORS.critical("security_event_not_recorded")


def _file_full() -> None:
    with _LOCK:
        first = not _STATE.full_reported
        _STATE.full_reported = True
    if first:
        _ERRORS.critical("security_event_log_full")


class _Line(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return str(record.msg)


class _StderrHandler(logging.StreamHandler):
    def handleError(self, record: logging.LogRecord) -> None:
        _write_failed()


class _Refused(OSError):
    """The file exists but is not a safe destination."""


_OPEN_FLAGS = (os.O_RDWR | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
               | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0))
_ARCHIVE = re.compile(re.escape(FILE_NAME) + r"\.(\d{4}-\d{2}-\d{2})")
_CAPACITY_MARK = b'"event":"log.capacity"'


def _open_owner_only(path: str) -> int:
    """A descriptor for appending to ``path``: a regular file with one name, owned by this user, owner-only.

    O_NONBLOCK: a FIFO without a reader fails at once instead of blocking.
    """
    fd = os.open(path, _OPEN_FLAGS, 0o600)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            raise _Refused("the security event log is not a regular file with one name")
        if os.name == "posix":
            if st.st_uid != os.geteuid():
                raise _Refused("the security event log belongs to another user")
            if st.st_mode & 0o077:
                os.fchmod(fd, 0o600)
                if os.fstat(fd).st_mode & 0o077:
                    raise _Refused("the security event log cannot be made owner-only")
            os.set_blocking(fd, True)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class _FileHandler(logging.Handler):
    """``prks-security.log`` in one storage root, shared by every PRKS process of that root.

    One process-shared lock (``prks-security.log.lock``) covers the whole
    write: the rollover, the budget check and the append. Every write
    stamps the file's modification time with the handler's clock, so the
    current file belongs to the UTC day of its last write, whatever time
    its lines carry. A later day archives it as
    ``prks-security.log.YYYY-MM-DD`` and deletes archives older than the
    retention. The budget counts the bytes the files hold now, archives
    included, so a lowered budget is honoured without deleting anything.
    A day whose share or the whole budget is used ends with one
    ``log.capacity`` line; that line is the latch every process reads.
    """

    def __init__(self, path: str, *, days: int, budget: int, clock: Callable[[], datetime] = _utc_now) -> None:
        super().__init__()
        self.path = path
        self.days = days
        self.budget = budget
        self.daily_bytes = budget // (days + 1)
        self._clock = clock

    def probe(self) -> None:
        """Raise ``OSError`` unless an event could be written now."""
        with self._locked():
            os.close(_open_owner_only(self.path))

    def _locked(self) -> ExclusiveFileLock:
        try:
            return ExclusiveFileLock.acquire(self.path + _LOCK_SUFFIX, timeout=_LOCK_WAIT_SECONDS)
        except (LockBusy, LockUnavailable) as exc:
            raise OSError("the security event log lock is not available") from exc

    def emit(self, record: logging.LogRecord) -> None:
        try:
            data = (self.format(record) + "\n").encode("utf-8")
            with self._locked():
                full = self._append(data)
        except Exception:
            _write_failed()
            return
        if full:
            _file_full()
        elif _STATE.full_reported:
            with _LOCK:
                _STATE.full_reported = False

    def _append(self, data: bytes) -> bool:
        """Append ``data`` unless the budget is used; True when it was not written."""
        now = self._clock().astimezone(timezone.utc)
        self._roll_over(now.date().isoformat())
        fd = _open_owner_only(self.path)
        try:
            size = os.fstat(fd).st_size
            if size and _CAPACITY_MARK in _last_line(fd, size):
                return True
            total = size + self._archived_bytes()
            room_today = self.daily_bytes - _CAPACITY_RESERVE - size
            room_total = self.budget - _CAPACITY_RESERVE - total
            if len(data) <= min(room_today, room_total):
                _write_all(fd, data)
                full = False
            else:
                reason = "daily_share_full" if room_total >= len(data) else "budget_full"
                _write_all(fd, (line(Event.LOG_CAPACITY, Outcome.FAILURE, reason=reason) + "\n").encode("utf-8"))
                full = True
            os.utime(fd, (now.timestamp(), now.timestamp()))
            return full
        finally:
            os.close(fd)

    def _roll_over(self, today: str) -> None:
        try:
            fd = os.open(self.path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        except FileNotFoundError:
            return
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise _Refused("the security event log is not a regular file")
            if st.st_size == 0:
                return
            day = datetime.fromtimestamp(st.st_mtime, timezone.utc).date().isoformat()
            if day >= today:
                return
            dated = f"{self.path}.{day}"
            if os.path.lexists(dated):
                _append_to_archive(fd, dated)
        finally:
            os.close(fd)
        if os.path.lexists(dated):
            os.unlink(self.path)
        else:
            os.rename(self.path, dated)
        oldest = (date.fromisoformat(today) - timedelta(days=self.days)).isoformat()
        for name, archived in self._archives():
            if archived < oldest:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(os.path.join(os.path.dirname(self.path), name))

    def _archives(self) -> list[tuple[str, str]]:
        found = []
        for name in os.listdir(os.path.dirname(self.path)):
            match = _ARCHIVE.fullmatch(name)
            if match:
                found.append((name, match.group(1)))
        return found

    def _archived_bytes(self) -> int:
        total = 0
        for name, _day in self._archives():
            with contextlib.suppress(FileNotFoundError):
                st = os.lstat(os.path.join(os.path.dirname(self.path), name))
                if stat.S_ISREG(st.st_mode):
                    total += st.st_size
        return total


def _read_at(fd: int, size: int, offset: int) -> bytes:
    if hasattr(os, "pread"):
        return os.pread(fd, size, offset)
    os.lseek(fd, offset, os.SEEK_SET)
    return os.read(fd, size)


def _append_to_archive(fd: int, dated: str) -> None:
    """Add the current file to an archive of its day that already exists (a clock that went back)."""
    target = _open_owner_only(dated)
    try:
        offset = 0
        while chunk := _read_at(fd, 1 << 16, offset):
            _write_all(target, chunk)
            offset += len(chunk)
        fsync_open_file(target)
    finally:
        os.close(target)


def _last_line(fd: int, size: int) -> bytes:
    tail = _read_at(fd, min(size, 1024), max(0, size - 1024))
    return tail.rstrip(b"\n").rsplit(b"\n", 1)[-1]


def _add(handler: logging.Handler) -> None:
    handler.setFormatter(_Line())
    _LOGGER.addHandler(handler)
    _LOGGER.setLevel(logging.INFO)
    _LOGGER.propagate = False


def configure(process: str) -> None:
    """Name this process in every event and send events to stderr. Idempotent."""
    with _LOCK:
        _STATE.process = safe_log_label(process)
        if _STATE.stderr is None:
            _STATE.stderr = _StderrHandler(sys.stderr)
            _add(_STATE.stderr)


def attach_file(root: str, environ: Mapping[str, str] = os.environ) -> bool:
    """Also write events to ``root/prks-security.log``: owner-only, rotated daily. Idempotent.

    A file that cannot be opened is reported like a failed write and leaves
    stderr recording; the process goes on. Returns whether the file is attached.
    """
    path = os.path.join(root, FILE_NAME)
    days = retention_days(environ)
    budget = max_bytes(environ, days)
    with _LOCK:
        if _STATE.file_path == path:
            return True
        if _STATE.file is not None:
            _LOGGER.removeHandler(_STATE.file)
            _STATE.file.close()
            _STATE.file = None
            _STATE.file_path = None
        handler = _FileHandler(path, days=days, budget=budget)
        try:
            handler.probe()
        except OSError:
            attached = False
        else:
            _STATE.file = handler
            _STATE.file_path = path
            _add(handler)
            attached = True
    if not attached:
        _write_failed()
    return attached


def detach() -> None:
    """Remove every handler (tests)."""
    with _LOCK:
        for handler in (_STATE.stderr, _STATE.file):
            if handler is not None:
                _LOGGER.removeHandler(handler)
                if handler is _STATE.file:
                    handler.close()
        _STATE.stderr = _STATE.file = None
        _STATE.file_path = None
        _STATE.process = "unknown"
        _STATE.write_failed = False
        _STATE.full_reported = False


def begin_request(request_id: str) -> None:
    """Correlate the events recorded on this thread with one HTTP request."""
    _REQUEST_ID.set(safe_log_id(request_id) if request_id else "")


def end_request() -> None:
    _REQUEST_ID.set("")


def _id(value: object) -> Optional[str]:
    if value is None:
        return None
    text = safe_log_id(str(value))
    return None if text == "unknown" else text


def line(
    event: Event,
    outcome: Outcome,
    *,
    reason: Optional[str] = None,
    actor: object = None,
    target: object = None,
    library: object = None,
    now: Optional[datetime] = None,
) -> str:
    """The JSON line for one event. Every free value passes a fixed-alphabet filter first."""
    moment = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    fields: dict[str, object] = {
        "time": moment.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "event": event.value,
        "outcome": outcome.value,
        "process": _STATE.process,
    }
    if reason is not None:
        fields["reason"] = safe_log_label(reason)
    for name, value in (("actor", actor), ("target", target), ("library", library)):
        safe = _id(value)
        if safe is not None:
            fields[name] = safe
    request_id = _REQUEST_ID.get()
    if request_id:
        fields["request_id"] = request_id
    return json.dumps(fields, ensure_ascii=True, separators=(",", ":"))


def record(
    event: Event,
    outcome: Outcome,
    *,
    reason: Optional[str] = None,
    actor: object = None,
    target: object = None,
    library: object = None,
) -> None:
    """Record one event. Never raises."""
    try:
        _LOGGER.info(line(event, outcome, reason=reason, actor=actor, target=target, library=library))
    except Exception:
        _write_failed()
