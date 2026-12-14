"""Security events: the one interface that records them (#1787, ``docs/security-events.md``).

Each event is one JSON line on the ``prks.security`` logger: UTC time, the
event name, its outcome, a fixed reason code and opaque ids. A caller can
pass nothing else, so research content, credentials, URLs, paths and client
addresses cannot reach it. Events go to stderr from process start, and to
the owner-only ``prks-security.log`` in the storage root once the process
has proven the root belongs to its database. The log level settings do not
filter them. The file keeps ``PRKS_SECURITY_LOG_RETENTION_DAYS`` daily copies
within ``PRKS_SECURITY_LOG_MAX_BYTES``: each day gets an equal share, and a
day that fills its share ends with one ``log.capacity`` line while its
later events still reach stderr.

A caller records an outcome after the decision that owns it is final: after
the commit that applied a change, or after the refusal was decided.
Recording never raises: a failed write is reported once on the error log,
and the operation goes on.
"""

from __future__ import annotations

import contextvars
import json
import logging
import os
import stat
import sys
import threading
from datetime import datetime, timezone
from enum import Enum
from logging.handlers import TimedRotatingFileHandler
from typing import Mapping, Optional

from backend.runtime.log_config import OwnerOnlyTimedRotatingFileHandler, chmod_owner_only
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


class _FileHandler(OwnerOnlyTimedRotatingFileHandler):
    """The owner-only daily file, opened only as a regular file with one name and capped per day."""

    def __init__(self, path: str, *, days: int, budget: int) -> None:
        self.daily_bytes = budget // (days + 1)
        # Not OwnerOnlyTimedRotatingFileHandler.__init__: it resolves a symlink,
        # and this file is never opened through one.
        TimedRotatingFileHandler.__init__(
            self, path, when="midnight", interval=1, utc=True, backupCount=days, encoding="utf-8"
        )

    def _open(self):  # type: ignore[no-untyped-def]
        if os.name != "posix":
            return super()._open()
        # O_NONBLOCK: a FIFO without a reader fails at once instead of blocking.
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        fd = os.open(self.baseFilename, flags, 0o600)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                raise OSError("the security event log is not a regular file with one name")
            os.set_blocking(fd, True)
            stream = os.fdopen(fd, "a", encoding=self.encoding, errors=getattr(self, "errors", None))
        except Exception:
            os.close(fd)
            raise
        chmod_owner_only(self.baseFilename)
        return stream

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._reopen_if_moved()
            if self.shouldRollover(record):
                self.doRollover()
                with _LOCK:
                    _STATE.full_reported = False
            if self.stream is None:
                self.stream = self._open()
            size = os.fstat(self.stream.fileno()).st_size
            text = self.format(record) + self.terminator
        except Exception:
            self.handleError(record)
            return
        limit = self.daily_bytes - _CAPACITY_RESERVE
        if size + len(text) > limit:
            if size <= limit:
                full = line(Event.LOG_CAPACITY, Outcome.FAILURE, reason="daily_share_full") + self.terminator
                self._write(full, record)
            _file_full()
            return
        self._write(text, record)

    def _write(self, text: str, record: logging.LogRecord) -> None:
        try:
            assert self.stream is not None
            self.stream.write(text)
            self.flush()
        except Exception:
            self.handleError(record)

    def handleError(self, record: logging.LogRecord) -> None:
        _write_failed()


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
        try:
            handler = _FileHandler(path, days=days, budget=budget)
        except OSError:
            handler = None
        else:
            _STATE.file = handler
            _STATE.file_path = path
            _add(handler)
    if handler is None:
        _write_failed()
        return False
    chmod_owner_only(path, report=True)
    return True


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
