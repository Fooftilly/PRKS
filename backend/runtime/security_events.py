"""Security events: the one interface that records them (#1787, ``docs/security-events.md``).

Each event is one JSON line on the ``prks.security`` logger: UTC time, the
event name, its outcome, a fixed reason code and opaque ids. A caller can
pass nothing else, so research content, credentials, URLs, paths and client
addresses cannot reach it. Events go to stderr from process start, and to
the owner-only ``prks-security.log`` in the storage root once the process
has proven the root belongs to its database. The log level settings do not
filter them. The file keeps ``PRKS_SECURITY_LOG_RETENTION_DAYS`` daily copies
within ``PRKS_SECURITY_LOG_MAX_BYTES``, counted over the files kept: each day
gets an equal share. The web service stores these two settings beside the
file (``prks-security.log.policy``) and every writer of the root applies the
stored values; a writer whose own explicit setting differs records to stderr
only. A day that fills its share, or finds the whole budget
used, ends with one ``log.capacity`` line while later events still reach
stderr.

A caller records an outcome after the decision that owns it is final: after
the commit that applied a change, or after the refusal was decided.
Recording never raises: a failed write is reported once on the error log,
and the operation goes on.
"""

from __future__ import annotations

import atexit
import contextlib
import contextvars
import json
import logging
import os
import re
import stat
import sys
import threading
import time
from datetime import date, datetime, timedelta, timezone
from enum import Enum
from time import monotonic as _monotonic
from typing import Callable, Iterator, Mapping, NamedTuple, Optional

from backend.storage.file_lock import ExclusiveFileLock, LockBusy, LockUnavailable
from backend.storage.fs_durability import replace_file_atomically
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
_POLICY_SUFFIX = ".policy"
_POLICY_MAX_BYTES = 256
_LOCK_WAIT_SECONDS = 2.0
# A file that could not be attached for a passing reason is tried again on a
# later event, after this delay; each failure doubles it up to the cap.
_RETRY_FIRST_SECONDS = 1.0
_RETRY_MAX_SECONDS = 60.0
_ANY_POLICY = object()
_UNREAD_POLICY = object()

_LOGGER = logging.getLogger(LOGGER_NAME)
_ERRORS = logging.getLogger("prks.security_events")
_REQUEST_ID: contextvars.ContextVar[str] = contextvars.ContextVar("prks_security_request_id", default="")
# The signed-in actor and Library an authorization of this request named (or the running job's), and
# whether the request already has a request.refused event. A pool thread keeps its context between requests, so begin_request resets both.
_REQUEST_ACTOR: contextvars.ContextVar[tuple[Optional[str], Optional[str]]] = contextvars.ContextVar(
    "prks_security_request_actor", default=(None, None)
)
_REQUEST_REFUSED: contextvars.ContextVar[bool] = contextvars.ContextVar("prks_security_request_refused", default=False)
_LOCK = threading.Lock()


class _Revision(NamedTuple):
    identity: tuple[int, int, int, int, int]
    policy: "Policy"


class _State:
    process = "unknown"
    sets_policy = False
    environ: Mapping[str, str] = os.environ
    stderr: Optional[logging.Handler] = None
    file: Optional[logging.Handler] = None
    file_path: Optional[str] = None
    write_failed = False
    full_reported = False
    prune_failed = False
    policy_conflict = False
    # (root, settings, the stored revision read before the first attach)
    pending: Optional[tuple[str, Mapping[str, str], object]] = None
    retry_at = 0.0
    retry_delay = _RETRY_FIRST_SECONDS
    attempt = 0
    exit_flush = False


_STATE = _State()


class Event(Enum):
    SIGN_IN = "auth.sign_in"
    SIGN_OUT = "auth.sign_out"
    PASSWORD_CHANGE = "auth.password_change"
    SESSIONS_END = "auth.sessions_end"
    LOGIN_UNLOCK = "auth.login_unlock"
    PASSWORD_SETUP = "auth.password_setup"
    STEP_UP = "auth.step_up"
    PASSKEY_ADD = "auth.passkey_add"
    PASSKEY_REMOVE = "auth.passkey_remove"
    RECOVERY_CODES = "auth.recovery_codes"
    ACCOUNT_CREATE = "account.create"
    ACCOUNT_DISABLE = "account.disable"
    ACCOUNT_ENABLE = "account.enable"
    SETUP_CODE_ISSUE = "account.setup_code"
    MEMBER_ADD = "member.add"
    MEMBER_ROLE = "member.role"
    MEMBER_REMOVE = "member.remove"
    ACCESS_REFUSED = "access.refused"
    ACCESS_GRANTED = "access.granted"
    SETUP_TOKEN_ISSUE = "setup.token_issue"
    SETUP_COMPLETE = "setup.complete"
    SETUP_CHOOSE_FOLDER = "setup.choose_folder"
    LOG_CAPACITY = "log.capacity"
    REQUEST_REFUSED = "request.refused"
    BACKUP_CREATE = "backup.create"
    BACKUP_DOWNLOAD = "backup.download"
    BACKUP_UPLOAD = "backup.upload"
    BACKUP_RESTORE = "backup.restore"
    BACKUP_BRING_BACK = "backup.bring_back"
    CONTROL_REFUSED = "control.refused"
    CONFIG_CHANGE = "config.change"
    CSP_VIOLATION = "csp.violation"


class Outcome(Enum):
    SUCCESS = "success"
    FAILURE = "failure"  # attempted, and it did not succeed
    REFUSED = "refused"  # a control refused it before it ran


class Policy(NamedTuple):
    days: int
    budget: int


def _whole_in(raw: str, low: int, high: int) -> Optional[int]:
    """The number ``raw`` names when it is a whole number from ``low`` to ``high``; None otherwise."""
    if not (raw.isascii() and raw.isdigit()):
        return None
    # Only the significant digits go to int(): a padded string can pass its conversion limit.
    significant = raw.lstrip("0") or "0"
    if len(significant) > len(str(high)):
        return None
    value = int(significant)
    return value if low <= value <= high else None


def _explicit_days(environ: Mapping[str, str]) -> Optional[int]:
    raw = (environ.get(ENV_RETENTION_DAYS) or "").strip()
    if not raw:
        return None
    days = _whole_in(raw, 1, MAX_RETENTION_DAYS)
    if days is None:
        raise ValueError(f"{ENV_RETENTION_DAYS} must be a whole number of days from 1 to {MAX_RETENTION_DAYS}.")
    return days


def _explicit_bytes(environ: Mapping[str, str]) -> Optional[int]:
    raw = (environ.get(ENV_MAX_BYTES) or "").strip()
    if not raw:
        return None
    size = _whole_in(raw, 2 * MIN_DAILY_BYTES, MAX_MAX_BYTES)
    if size is None:
        raise ValueError(f"{ENV_MAX_BYTES} must be a whole number of bytes from {2 * MIN_DAILY_BYTES} to {MAX_MAX_BYTES}.")
    return size


def _checked(days: int, budget: int) -> Policy:
    if budget // (days + 1) < MIN_DAILY_BYTES:
        raise ValueError(
            f"{ENV_MAX_BYTES} must give each of the {ENV_RETENTION_DAYS} days and today at least "
            f"{MIN_DAILY_BYTES} bytes."
        )
    return Policy(days, budget)


def _own_policy(days: Optional[int], budget: Optional[int]) -> Policy:
    return _checked(DEFAULT_RETENTION_DAYS if days is None else days, DEFAULT_MAX_BYTES if budget is None else budget)


def retention_days(environ: Mapping[str, str]) -> int:
    days = _explicit_days(environ)
    return DEFAULT_RETENTION_DAYS if days is None else days


def max_bytes(environ: Mapping[str, str], days: int) -> int:
    budget = _explicit_bytes(environ)
    return _checked(days, DEFAULT_MAX_BYTES if budget is None else budget).budget


def check_settings(environ: Mapping[str, str], *, combined: bool = True) -> None:
    """Raise ``ValueError`` with the fix when the retention settings are invalid.

    ``combined=False`` checks each setting alone: a process that applies the
    root's stored policy checks the pair it uses when it attaches the file.
    """
    days, budget = _explicit_days(environ), _explicit_bytes(environ)
    if combined:
        _own_policy(days, budget)


def _parse_stored(raw: bytes) -> Policy:
    found = json.loads(raw)
    if not isinstance(found, dict) or set(found) != {"retention_days", "max_bytes"}:
        raise ValueError("unknown fields")
    days, budget = found["retention_days"], found["max_bytes"]
    if type(days) is not int or type(budget) is not int:
        raise ValueError("not whole numbers")
    if not (1 <= days <= MAX_RETENTION_DAYS and 2 * MIN_DAILY_BYTES <= budget <= MAX_MAX_BYTES):
        raise ValueError("out of range")
    return _checked(days, budget)


# CRITICAL, the highest level PRKS_LOG_LEVEL accepts: no log level setting hides
# that the security record is incomplete.
def _write_failed() -> None:
    with _LOCK:
        first = not _STATE.write_failed
        _STATE.write_failed = True
    if first:
        _ERRORS.critical("security_event_not_recorded")


def _prune_failed() -> None:
    with _LOCK:
        first = not _STATE.prune_failed
        _STATE.prune_failed = True
    if first:
        _ERRORS.critical("security_event_log_prune_failed")


def _policy_conflict(stored: Policy) -> None:
    with _LOCK:
        first = not _STATE.policy_conflict
        _STATE.policy_conflict = True
    if first:
        _ERRORS.critical(
            "security_event_log_policy_conflict stored_days=%s stored_bytes=%s", stored.days, stored.budget
        )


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


class _PolicyConflict(Exception):
    """The stored policy differs from a setting this writer gave explicitly."""

    def __init__(self, stored: "Policy") -> None:
        super().__init__()
        self.stored = stored


def _conflicts(explicit: tuple[Optional[int], Optional[int]], stored: "Policy") -> bool:
    days, budget = explicit
    return (days is not None and days != stored.days) or (budget is not None and budget != stored.budget)


# O_NONBLOCK: a FIFO without a reader fails at once instead of blocking.
_SAFE_FLAGS = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
_OPEN_FLAGS = os.O_RDWR | os.O_APPEND | os.O_CREAT | _SAFE_FLAGS
_ARCHIVE = re.compile(re.escape(FILE_NAME) + r"\.(\d{4}-\d{2}-\d{2})(?:\.[1-9]\d*)?")
_CAPACITY_MARK = b'"event":"log.capacity"'


def _open_owner_only(path: str, flags: int = _OPEN_FLAGS) -> int:
    """A descriptor for ``path``: a regular file with one name, owned by this user, owner-only."""
    fd = os.open(path, flags, 0o600)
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
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("the security event log accepted no bytes")
        view = view[written:]


def _end_of_last_line(fd: int, st: os.stat_result) -> int:
    """Cut the file after its last complete line and return the new size.

    A write cut short (a crash, a full disk) leaves part of a line; the next
    line would join it. The cut keeps the modification time: it names the
    file's day.
    """
    size = end = st.st_size
    while end:
        start = max(0, end - (1 << 16))
        chunk = _read_at(fd, end - start, start)
        newline = chunk.rfind(b"\n")
        if newline >= 0:
            end = start + newline + 1
            break
        end = start
    if end != size:
        os.ftruncate(fd, end)
        os.utime(fd, ns=(st.st_atime_ns, st.st_mtime_ns))
    return end


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class _NotDurable(OSError):
    """The policy file was replaced, but its directory sync failed."""

    def __init__(self, replaced: Optional[Policy]) -> None:
        super().__init__("the security event log policy is not durable")
        self.replaced = replaced


class _FileHandler(logging.Handler):
    """``prks-security.log`` in one storage root, shared by every PRKS process of that root.

    One process-shared lock (``prks-security.log.lock``) covers the whole
    write: the rollover, the budget check and the append. Every write
    stamps the file's modification time with the handler's clock, so the
    current file belongs to the UTC day of its last write, whatever time
    its lines carry. Another day renames it to
    ``prks-security.log.YYYY-MM-DD`` (``.YYYY-MM-DD.2`` and up when the
    clock went back and that day is kept already) and deletes archives
    older than the retention. The budget counts the bytes the files hold now, archives
    included, so a lowered budget is honoured without deleting anything.
    A day whose share or the whole budget is used ends with one
    ``log.capacity`` line; that line is the latch every process reads.
    """

    def __init__(self, path: str, *, days: int, budget: int, clock: Callable[[], datetime] = _utc_now) -> None:
        super().__init__()
        self.path = path
        self.policy_path = path + _POLICY_SUFFIX
        self._apply(Policy(days, budget))
        self._clock = clock
        # A writer that does not set the policy: its explicit settings, checked against the stored policy on every write.
        self._explicit: tuple[Optional[int], Optional[int]] = (None, None)
        # This writer stored a policy that differs from the one it found.
        self.replaced_policy = False
        self.policy_durable = True
        self.addFilter(_RepeatFilter())

    def _apply(self, policy: Policy) -> None:
        self.days, self.budget = policy
        self.daily_bytes = policy.budget // (policy.days + 1)

    def stored_policy(self) -> Optional[Policy]:
        """The policy the web service stored for this root, or None before it stored one."""
        revision = self.stored_revision()
        return None if revision is None else revision.policy

    def stored_revision(self) -> Optional["_Revision"]:
        """The stored policy and the identity of the file that holds it, or None before one is stored."""
        try:
            fd = _open_owner_only(self.policy_path, os.O_RDONLY | _SAFE_FLAGS)
        except FileNotFoundError:
            return None
        identity = (0, 0, 0, 0, 0)
        try:
            st = os.fstat(fd)
            # Every store renames a new file into place, so a new store changes this.
            identity = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
            raw = _read_at(fd, st.st_size, 0) if st.st_size <= _POLICY_MAX_BYTES else b""
        except _ShortRead:
            raw = b""
        finally:
            os.close(fd)
        try:
            if not raw:
                raise ValueError("empty, too large or read short")
            return _Revision(identity, _parse_stored(raw))
        except ValueError as exc:
            raise _Refused("the security event log policy is not valid") from exc

    def store_policy(self, policy: Policy) -> Optional[Policy]:
        """Store ``policy`` for every writer of this root; return the one it replaced."""
        stored = self.stored_policy()
        if stored != policy:
            data = json.dumps({"retention_days": policy.days, "max_bytes": policy.budget}).encode("ascii")
            if not replace_file_atomically(self.policy_path, data):
                raise _NotDurable(stored)
        return stored

    def open_with_policy(
        self, days: Optional[int], budget: Optional[int], sets_policy: bool, *, replaces: object = _ANY_POLICY,
    ) -> Optional[Policy]:
        """Settle the policy and check the file opens; return the stored policy when an explicit setting conflicts.

        ``days`` and ``budget`` are this process's explicit settings (None: not
        set). A setter replaces only the stored revision ``replaces`` names
        (None: no file; any by default); a policy stored since is a conflict.
        Raises ``OSError`` unless an event could be written now.
        """
        conflict = None
        with self._locked():
            if sets_policy:
                try:
                    own = _own_policy(days, budget)
                except ValueError as exc:
                    raise _Refused("the security event log settings are not valid") from exc
                if replaces is not _ANY_POLICY:
                    current = self.stored_revision()
                    if current is not None and current.policy != own and (
                            not isinstance(replaces, _Revision) or current.identity != replaces.identity):
                        return current.policy
                try:
                    replaced = self.store_policy(own)
                except _NotDurable as exc:
                    # The new policy is in place; only its directory entry may not survive a crash.
                    self._note_replaced(exc.replaced, own, durable=False)
                    raise
                self._note_replaced(replaced, own, durable=True)
            else:
                self._explicit = (days, budget)
                stored = self.stored_policy()
                if stored is None:
                    try:
                        self._apply(_own_policy(days, budget))
                    except ValueError as exc:
                        raise _Refused("the security event log settings are not valid") from exc
                else:
                    if _conflicts(self._explicit, stored):
                        conflict = stored
                    self._apply(stored)
            os.close(_open_owner_only(self.path))
        return conflict

    def _note_replaced(self, replaced: Optional[Policy], own: Policy, *, durable: bool) -> None:
        if replaced is None or replaced == own:
            return
        self.replaced_policy = True
        self.policy_durable = durable
        _ERRORS.warning(
            "security_event_log_policy_changed days=%s->%s bytes=%s->%s",
            replaced.days, own.days, replaced.budget, own.budget,
        )
        if not durable:
            _ERRORS.warning("security_event_log_policy_not_durable")

    def _locked(self, deadline: Optional[float] = None) -> ExclusiveFileLock:
        wait = _LOCK_WAIT_SECONDS if deadline is None else max(0.0, deadline - time.monotonic())
        try:
            return ExclusiveFileLock.acquire(self.path + _LOCK_SUFFIX, timeout=wait)
        except (LockBusy, LockUnavailable) as exc:
            raise OSError("the security event log lock is not available") from exc

    def handle(self, record: logging.LogRecord) -> bool:
        """Like ``logging.Handler.handle``, but one deadline bounds both lock waits.

        Each caller queued on the handler lock would otherwise start its own
        full wait for the file lock only after the caller before it gave up.
        """
        checked = self.filter(record)
        if not checked:
            return False
        if isinstance(checked, logging.LogRecord):
            record = checked
        deadline = time.monotonic() + _LOCK_WAIT_SECONDS
        lock = self.lock
        if lock is None or not lock.acquire(timeout=_LOCK_WAIT_SECONDS):
            _REPEATS.release(getattr(record, "repeat_token", None))
            _write_failed()
            return True
        try:
            self._emit_until(record, deadline)
        finally:
            lock.release()
        return True

    def emit(self, record: logging.LogRecord) -> None:
        self._emit_until(record, time.monotonic() + _LOCK_WAIT_SECONDS)

    def _emit_until(self, record: logging.LogRecord, deadline: float) -> None:
        token = getattr(record, "repeat_token", None)
        batch = _REPEATS.claim(token)
        try:
            full = self._write_with(record, token, batch, deadline)
        finally:
            _REPEATS.settle(batch)
        if full is None:
            return
        if full:
            _file_full()
        elif _STATE.full_reported:
            with _LOCK:
                _STATE.full_reported = False

    def _write_with(
        self, record: logging.LogRecord, token: Optional[int], batch: list[_Due], deadline: float
    ) -> Optional[bool]:
        """Write ``record`` after the repeat lines of ``batch``; None when nothing was written."""
        if token is not None:
            lines = _repeat_lines(batch) + ([str(record.msg)] if record.msg else [])
            if not lines:
                return None
            record = logging.makeLogRecord({**record.__dict__, "msg": "\n".join(lines), "repeat_token": None})
        try:
            data = (self.format(record) + "\n").encode("utf-8")
            with self._locked(deadline):
                return self._append(data)
        except _PolicyConflict as exc:
            _REPEATS.give_back(batch)
            _policy_conflict(exc.stored)
        except Exception:
            _REPEATS.give_back(batch)
            _write_failed()
        return None

    def _append(self, data: bytes) -> bool:
        """Append ``data`` unless the budget is used; True when it was not written."""
        stored = self.stored_policy()
        if stored is not None:
            if _conflicts(self._explicit, stored):
                raise _PolicyConflict(stored)
            self._apply(stored)
        now = self._clock().astimezone(timezone.utc)
        today = now.date().isoformat()
        self._roll_over(today)
        self._prune(today)
        fd = _open_owner_only(self.path)
        try:
            return self._write(fd, data, today)
        finally:
            # The lines are written or not by now: an error here must not make a caller retry them.
            with contextlib.suppress(OSError):
                os.utime(fd, (now.timestamp(), now.timestamp()))
            try:
                os.close(fd)
            except OSError:
                # Linux can report a failed write first on close: the lines may be lost.
                _write_failed()

    def _write(self, fd: int, data: bytes, today: str) -> bool:
        size = _end_of_last_line(fd, os.fstat(fd))
        kept = self._kept()
        earlier_today = [(path, length) for path, day, length in kept if day == today]
        # A copy of today (the clock went back) counts in today's share, and its capacity line still ends the day.
        if (size and _CAPACITY_MARK in _last_line(fd, size)) or any(
                _ends_with_capacity(path) for path, _length in earlier_today):
            return True
        today_bytes = size + sum(length for _path, length in earlier_today)
        total = size + sum(length for _path, _day, length in kept)
        room_today = self.daily_bytes - _CAPACITY_RESERVE - today_bytes
        room_total = self.budget - _CAPACITY_RESERVE - total
        room = min(room_today, room_total)
        if len(data) <= room:
            full = False
        else:
            reason = "daily_share_full" if room_total >= len(data) else "budget_full"
            marker = (line(Event.LOG_CAPACITY, Outcome.FAILURE, reason=reason) + "\n").encode("utf-8")
            # A batch of repeat lines keeps the whole lines that fit before the marker.
            cut = data.rfind(b"\n", 0, max(room, 0))
            data = data[:cut + 1] + marker
            full = True
            if len(data) > self.budget - total:
                data = marker
                if len(data) > self.budget - total:
                    return True
        try:
            _write_all(fd, data)
        except BaseException:
            with contextlib.suppress(OSError):
                os.ftruncate(fd, size)
            raise
        return full

    def _roll_over(self, today: str) -> None:
        """Rename a file of another day to a copy of that day; a day kept twice gets a numbered copy.

        One rename moves the file, so a retry never repeats a line. A day
        after today (the clock went back) is moved too, so today never
        inherits that day's capacity line.
        """
        try:
            fd = _open_owner_only(self.path, os.O_RDWR | _SAFE_FLAGS)
        except FileNotFoundError:
            return
        try:
            st = os.fstat(fd)
            if _end_of_last_line(fd, st) == 0:
                return
            day = datetime.fromtimestamp(st.st_mtime, timezone.utc).date().isoformat()
            if day == today:
                return
            dated = f"{self.path}.{day}"
            copy = 1
            while os.path.lexists(dated):
                copy += 1
                dated = f"{self.path}.{day}.{copy}"
            os.rename(self.path, dated)
            moved = os.lstat(dated)
            if (moved.st_dev, moved.st_ino) != (st.st_dev, st.st_ino):
                raise _Refused("the security event log changed during the rollover")
        finally:
            os.close(fd)

    def _prune(self, today: str) -> None:
        """Delete the copies past the retention, on every write, so a failed delete is retried."""
        oldest = (date.fromisoformat(today) - timedelta(days=self.days)).isoformat()
        for path, day, _length in self._kept():
            if day < oldest:
                try:
                    os.unlink(path)
                except FileNotFoundError:
                    pass
                except OSError:
                    _prune_failed()

    def _kept(self) -> list[tuple[str, str, int]]:
        """(path, day, size) of each regular copy."""
        folder = os.path.dirname(self.path)
        found = []
        for name in os.listdir(folder):
            match = _ARCHIVE.fullmatch(name)
            if match:
                path = os.path.join(folder, name)
                with contextlib.suppress(FileNotFoundError):
                    st = os.lstat(path)
                    if stat.S_ISREG(st.st_mode):
                        found.append((path, match.group(1), st.st_size))
        return found


def _ends_with_capacity(path: str) -> bool:
    try:
        fd = os.open(path, os.O_RDONLY | _SAFE_FLAGS)
    except FileNotFoundError:
        return False
    try:
        size = os.fstat(fd).st_size
        return bool(size) and _CAPACITY_MARK in _last_line(fd, size)
    finally:
        os.close(fd)


class _ShortRead(OSError):
    pass


def _read_at(fd: int, size: int, offset: int) -> bytes:
    """Read exactly ``size`` bytes; a read may return fewer without an error."""
    parts = []
    while size:
        if hasattr(os, "pread"):
            part = os.pread(fd, size, offset)
        else:
            os.lseek(fd, offset, os.SEEK_SET)
            part = os.read(fd, size)
        if not part:
            raise _ShortRead("the file ended before the bytes its size names")
        parts.append(part)
        size -= len(part)
        offset += len(part)
    return b"".join(parts)


def _last_line(fd: int, size: int) -> bytes:
    tail = _read_at(fd, min(size, 1024), max(0, size - 1024))
    return tail.rstrip(b"\n").rsplit(b"\n", 1)[-1]


def _add(handler: logging.Handler) -> None:
    handler.setFormatter(_Line())
    _LOGGER.addHandler(handler)
    _LOGGER.setLevel(logging.INFO)
    _LOGGER.propagate = False


def configure(process: str, *, sets_log_policy: bool = False, environ: Mapping[str, str] = os.environ) -> None:
    """Name this process in every event and send events to stderr. Idempotent.

    ``environ`` holds this process's retention settings. ``sets_log_policy``:
    they become the root's stored policy when it attaches the file (the web
    service).
    """
    with _LOCK:
        _STATE.process = safe_log_label(process)
        _STATE.sets_policy = sets_log_policy
        _STATE.environ = environ
        if _STATE.stderr is None:
            _STATE.stderr = _StderrHandler(sys.stderr)
            _add(_STATE.stderr)
            if not _STATE.exit_flush:
                atexit.register(flush_repeats)
                _STATE.exit_flush = True


def attach_file(root: str, environ: Optional[Mapping[str, str]] = None) -> bool:
    """Also write events to ``root/prks-security.log``: owner-only, rotated daily. Idempotent.

    A file that cannot be opened is reported like a failed write and leaves
    stderr recording; the process goes on. Returns whether the file is attached.
    A process that does not set the policy applies the stored one; when its own
    explicit setting differs, the file is not attached. A failure that can
    pass (a busy lock, an I/O error) is tried again on later events, with a
    growing delay; a refusal or a conflict is not.
    """
    settings = _STATE.environ if environ is None else environ
    return _attach(root, settings)


def _attach(root: str, settings: Mapping[str, str], *, replaces: object = _ANY_POLICY) -> bool:
    """Open the file outside ``_LOCK``; publish it only while this attempt is still the newest one."""
    path = os.path.join(root, FILE_NAME)
    with _LOCK:
        _STATE.attempt += 1
        attempt = _STATE.attempt
        if _STATE.file_path == path:
            _STATE.pending = None
            return True
        if _STATE.file is not None:
            _LOGGER.removeHandler(_STATE.file)
            _STATE.file.close()
            _STATE.file = None
            _STATE.file_path = None
        sets_policy = _STATE.sets_policy
    conflict: Optional[Policy] = None
    attached = passing = False
    handler = _FileHandler(path, days=DEFAULT_RETENTION_DAYS, budget=DEFAULT_MAX_BYTES)
    baseline: object = replaces
    if sets_policy and replaces is _ANY_POLICY:
        # Read before the attempt: a store after it must not become the one a retry replaces.
        baseline = _UNREAD_POLICY
        with contextlib.suppress(OSError):
            baseline = handler.stored_revision()
    try:
        days, budget = _explicit_days(settings), _explicit_bytes(settings)
        conflict = handler.open_with_policy(days, budget, sets_policy, replaces=replaces)
    except (ValueError, _Refused):
        pass
    except OSError:
        passing = True
    else:
        attached = conflict is None
    with _LOCK:
        superseded = attempt != _STATE.attempt
        if not superseded:
            _publish(handler, path, root, settings, baseline, attached=attached, passing=passing)
    if superseded:
        handler.close()
        _record_policy_change(handler)
        return False
    if conflict is not None:
        _policy_conflict(conflict)
    elif not attached:
        _write_failed()
    # The policy is stored before the file opens: a failed open still changed it.
    _record_policy_change(handler)
    return attached


def _record_policy_change(handler: _FileHandler) -> None:
    if handler.replaced_policy:
        reason = "security_log_policy" if handler.policy_durable else "security_log_policy_not_durable"
        record(Event.CONFIG_CHANGE, Outcome.SUCCESS, reason=reason)


def _publish(
    handler: _FileHandler, path: str, root: str, settings: Mapping[str, str], baseline: object,
    *, attached: bool, passing: bool,
) -> None:
    """Install the newest attempt's handler and retry state. The caller holds ``_LOCK``."""
    if attached:
        _STATE.file = handler
        _STATE.file_path = path
        _add(handler)
    if passing:
        again = _STATE.pending is not None and _STATE.pending[0] == root
        delay = _STATE.retry_delay if again else _RETRY_FIRST_SECONDS
        first = _STATE.pending[2] if _STATE.pending is not None and again else baseline
        _STATE.pending = (root, settings, first)
        _STATE.retry_at = _monotonic() + delay
        _STATE.retry_delay = min(delay * 2, _RETRY_MAX_SECONDS)
    else:
        _STATE.pending = None
        _STATE.retry_delay = _RETRY_FIRST_SECONDS


def _retry_attach() -> None:
    """Attach the file a passing failure kept from this process, once its delay is over.

    The file is opened outside ``_LOCK``, so other events go on to stderr
    meanwhile. A setter replaces only the policy file it read before its
    first attach; a policy stored since is a conflict.
    """
    with _LOCK:
        pending = _STATE.pending
        if pending is None or _monotonic() < _STATE.retry_at:
            return
        # One thread retries; the others record to stderr meanwhile.
        _STATE.retry_at = float("inf")
    root, settings, seen = pending
    _attach(root, settings, replaces=seen)


def detach() -> None:
    """Remove every handler (tests)."""
    global _REPEATS
    _REPEATS.close()
    _REPEATS = _Repeats()
    with _LOCK:
        for handler in (_STATE.stderr, _STATE.file):
            if handler is not None:
                _LOGGER.removeHandler(handler)
                if handler is _STATE.file:
                    handler.close()
        _STATE.stderr = _STATE.file = None
        _LOGGER.propagate = True
        _STATE.file_path = None
        _STATE.process = "unknown"
        _STATE.write_failed = False
        _STATE.full_reported = False
        _STATE.prune_failed = False
        _STATE.policy_conflict = False
        _STATE.sets_policy = False
        _STATE.environ = os.environ
        _STATE.pending = None
        _STATE.retry_at = 0.0
        _STATE.retry_delay = _RETRY_FIRST_SECONDS
        _STATE.attempt += 1


def begin_request(request_id: str) -> None:
    """Correlate the events recorded on this thread with one HTTP request."""
    _REQUEST_ID.set(safe_log_id(request_id) if request_id else "")
    _REQUEST_ACTOR.set((None, None))
    _REQUEST_REFUSED.set(False)


def end_request() -> None:
    _REQUEST_ID.set("")
    _REQUEST_ACTOR.set((None, None))
    _REQUEST_REFUSED.set(False)


def note_request_actor(actor: Optional[str], library: Optional[str]) -> None:
    """The signed-in actor and Library of this request, for an event recorded later without them."""
    _REQUEST_ACTOR.set((actor, library))


@contextlib.contextmanager
def acting_for(actor: Optional[str], library: Optional[str]) -> Iterator[None]:
    """Name ``actor`` and ``library`` in the operational lines logged in this block (a job run)."""
    token = _REQUEST_ACTOR.set((actor, library))
    try:
        yield
    finally:
        _REQUEST_ACTOR.reset(token)


def log_context() -> dict[str, str]:
    """The process, request id, actor and Library an operational log line names."""
    actor, library = _REQUEST_ACTOR.get()
    fields = {"process": _STATE.process}
    for name, value in (("request_id", _REQUEST_ID.get() or None), ("actor", _id(actor)),
                        ("library", _id(library))):
        if value is not None:
            fields[name] = value
    return fields


def skip_input_refusal() -> None:
    """This request's ``400`` answer is no ``invalid_input`` event: the route answers anyone, so its refusals stay unrecorded."""
    _REQUEST_REFUSED.set(True)


def record_input_refusal() -> None:
    """A request answered 400 is a ``request.refused`` event (``invalid_input``) unless it recorded a refusal or failure."""
    if _REQUEST_REFUSED.get():
        return
    actor, library = _REQUEST_ACTOR.get()
    record(Event.REQUEST_REFUSED, Outcome.REFUSED, reason="invalid_input", actor=actor, library=library)


def _id(value: object) -> Optional[str]:
    if value is None:
        return None
    text = safe_log_id(str(value))
    return None if text == "unknown" else text


# (event, outcome, reason, actor, target, library), each value already filtered.
_Key = tuple[str, str, Optional[str], Optional[str], Optional[str], Optional[str]]


def _key(event: Event, outcome: Outcome, reason: Optional[str], actor: object, target: object,
         library: object) -> _Key:
    return (event.value, outcome.value, None if reason is None else safe_log_label(reason),
            _id(actor), _id(target), _id(library))


def _time(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _render(key: _Key, moment: datetime, *, request_id: str = "",
            repeated: Optional[tuple[int, datetime]] = None) -> str:
    event, outcome, reason, actor, target, library = key
    fields: dict[str, object] = {"time": _time(moment), "event": event, "outcome": outcome,
                                 "process": _STATE.process}
    if reason is not None:
        fields["reason"] = reason
    for name, value in (("actor", actor), ("target", target), ("library", library)):
        if value is not None:
            fields[name] = value
    if request_id:
        fields["request_id"] = request_id
    if repeated is not None:
        fields["repeated"], since = repeated[0], repeated[1]
        fields["since"] = _time(since)
    return json.dumps(fields, ensure_ascii=True, separators=(",", ":"))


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
    return _render(_key(event, outcome, reason, actor, target, library), now or datetime.now(timezone.utc),
                   request_id=_REQUEST_ID.get())


class _Window:
    __slots__ = ("started", "written", "left_out", "first", "last")

    def __init__(self, started: float) -> None:
        self.started = started
        self.written = 0
        self.left_out = 0
        self.first: Optional[datetime] = None
        self.last: Optional[datetime] = None


# (key, events left out, first left out, last left out)
_Due = tuple[_Key, int, datetime, datetime]


class _Repeats:
    """The file takes at most ``REPEAT_BURST`` events with the same fields per ``REPEAT_WINDOW_SECONDS``.

    An event anyone can cause without signing in (``_unsigned``) gets
    ``ANONYMOUS_REPEAT_BURST`` per ``ANONYMOUS_REPEAT_WINDOW_SECONDS`` instead. The rest of the window becomes one
    line with ``repeated`` and ``since``, written when the window ends, so a
    flood of one event cannot fill the day's share. stderr keeps every event.
    A key past ``REPEAT_KEYS_MAX`` is written every time, except an unsigned one.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # One dict per window length, each in the order its windows started.
        self._lanes: dict[float, dict[_Key, _Window]] = {}
        # Batches an event's writer took and has not written yet; the exit flush writes those left.
        self._taken: dict[int, list[_Due]] = {}
        # Batches a writer gave back unwritten; the next take or event writer takes them first.
        self._returned: list[_Due] = []
        # The timer tries returned batches again from here, so a file that keeps failing is not retried in a loop.
        self._retry_at = 0.0
        self._next_token = 0
        self._flusher: Optional[threading.Thread] = None
        self._closed = False
        # A batch is taken and written under this lock, so the exit flush cannot pass one in flight.
        self._writing = threading.Lock()
        # Batches event writers claimed and are still writing; the exit flush waits for them.
        self._in_flight = 0
        self._settled = threading.Condition(self._lock)

    def admit(self, key: _Key, now: datetime) -> tuple[bool, Optional[int]]:
        """Whether to write this event now, and the token of the repeat lines due first (see ``claim``)."""
        with self._lock:
            mono = _monotonic()
            token = self._hold(self._take_returned() + self._due(mono))
            length, burst = _repeat_rule(key)
            lane = self._lanes.setdefault(length, {})
            window = lane.get(key)
            if window is None:
                # Unsigned events have one key per reason and account, so the cap never needs to
                # cover them, and signed-in traffic that fills it cannot lift their limit.
                if not _unsigned(key) and sum(map(len, self._lanes.values())) >= REPEAT_KEYS_MAX:
                    return True, token
                window = lane[key] = _Window(mono)
            if window.written < burst:
                window.written += 1
                return True, token
            # Writers can arrive out of time order.
            window.first = now if window.first is None else min(window.first, now)
            window.last = now if window.last is None else max(window.last, now)
            window.left_out += 1
            self._wake_flusher()
            return False, token

    def hold(self, due: list[_Due]) -> Optional[int]:
        with self._lock:
            return self._hold(due)

    def _hold(self, due: list[_Due]) -> Optional[int]:
        if not due:
            return None
        self._next_token += 1
        self._taken[self._next_token] = due
        return self._next_token

    def claim(self, token: Optional[int]) -> list[_Due]:
        """The batch ``admit`` held under ``token``; empty when the exit flush wrote it already."""
        if token is None:
            return []
        with self._lock:
            batch = self._taken.pop(token, [])
            if batch:
                self._in_flight += 1
            return batch

    def settle(self, batch: list[_Due]) -> None:
        """End the write of a claimed batch, after it was written or given back."""
        if not batch:
            return
        with self._lock:
            self._in_flight -= 1
            self._settled.notify_all()

    def release(self, token: Optional[int]) -> None:
        """Give back the batch held under ``token`` when its writer could not write it."""
        if token is None:
            return
        with self._lock:
            batch = self._taken.pop(token, [])
        self.give_back(batch)

    def give_back(self, batch: list[_Due]) -> None:
        """Keep a claimed batch whose write failed for the next writer or the timer."""
        if not batch:
            return
        with self._lock:
            self._retry_at = _monotonic() + REPEAT_RETRY_SECONDS
            room = REPEAT_KEYS_MAX - len(self._returned)
            self._returned.extend(batch[:room])
            dropped = len(batch) > room
            if self._returned:
                self._wake_flusher()
        if dropped:
            _write_failed()

    def _take_returned(self) -> list[_Due]:
        returned, self._returned = self._returned, []
        return returned

    def take(self, *, everything: bool = False) -> list[_Due]:
        with self._lock:
            due = self._take_returned()
            if everything:
                for batch in self._taken.values():
                    due.extend(batch)
                self._taken.clear()
            return due + self._due(float("inf") if everything else _monotonic())

    def flush(self, *, everything: bool = False, wait: float = -1) -> None:
        """Write the ended windows (all with ``everything``); waits at most ``wait`` seconds for a batch in flight."""
        deadline = None if wait < 0 else _monotonic() + wait
        held = self._writing.acquire(timeout=wait)
        try:
            if everything:
                with self._lock:
                    self._settled.wait_for(
                        lambda: self._in_flight == 0,
                        None if deadline is None else max(0.0, deadline - _monotonic()),
                    )
            _write_repeats(self.take(everything=everything))
        finally:
            if held:
                self._writing.release()

    def close(self) -> list[_Due]:
        with self._lock:
            self._closed = True
            return self._due(float("inf"))

    def _due(self, mono: float) -> list[_Due]:
        due: list[_Due] = []
        for length, lane in self._lanes.items():
            # The ended windows of a lane come first.
            while lane:
                key, window = next(iter(lane.items()))
                if mono - window.started < length:
                    break
                if window.left_out and window.first is not None and window.last is not None:
                    due.append((key, window.left_out, window.first, window.last))
                del lane[key]
        return due

    def _wake_flusher(self) -> None:
        """Start the timer that writes ended windows. The caller holds ``_lock``."""
        if self._flusher is None and not self._closed:
            flusher = threading.Thread(target=self._flush_until_idle, name="prks-security-repeats", daemon=True)
            try:
                flusher.start()
            except RuntimeError:
                # The next repeat tries again; the exit flush writes what is left meanwhile.
                return
            self._flusher = flusher

    def _next_end(self) -> Optional[float]:
        ends = [w.started + length for length, lane in self._lanes.items() for w in lane.values() if w.left_out]
        if self._returned:
            ends.append(self._retry_at)
        return min(ends) if ends else None

    def _flush_until_idle(self) -> None:
        while True:
            with self._lock:
                end = None if self._closed else self._next_end()
                if end is None:
                    self._flusher = None
                    return
                wait = end - _monotonic()
            if wait > 0:
                time.sleep(min(wait, 1.0))
                continue
            self.flush()


REPEAT_WINDOW_SECONDS = 60.0
# Anyone can cause a refusal with no actor: a day of them must stay a small part of the smallest daily share.
ANONYMOUS_REPEAT_WINDOW_SECONDS = 3600.0
ANONYMOUS_REPEAT_BURST = 5
REPEAT_RETRY_SECONDS = 1.0
REPEAT_BURST = 20
REPEAT_KEYS_MAX = 4096
_REPEATS = _Repeats()


# Events anyone can cause without signing in, also when they name the account a typed login matched.
_UNSIGNED_EVENTS = frozenset({Event.SIGN_IN.value, Event.SETUP_COMPLETE.value, Event.SETUP_CHOOSE_FOLDER.value,
                              Event.CSP_VIOLATION.value})


def _unsigned(key: _Key) -> bool:
    event, outcome, _reason, actor, _target, _library = key
    if outcome == Outcome.SUCCESS.value:
        return False
    if event == Event.REQUEST_REFUSED.value:
        return actor is None
    return event in _UNSIGNED_EVENTS


def _repeat_rule(key: _Key) -> tuple[float, int]:
    """The window length and the events the file takes per window for ``key``."""
    if _unsigned(key):
        return ANONYMOUS_REPEAT_WINDOW_SECONDS, ANONYMOUS_REPEAT_BURST
    return REPEAT_WINDOW_SECONDS, REPEAT_BURST


def _repeat_lines(due: list[_Due]) -> list[str]:
    return [_render(key, last, repeated=(count, first)) for key, count, first, last in due]


def _write_repeats(due: list[_Due]) -> None:
    if not due:
        return
    with _LOCK:
        handler = _STATE.file
    if handler is None:
        return
    record = logging.LogRecord(LOGGER_NAME, logging.INFO, __file__, 0, "", None, None)
    record.repeat_token = _REPEATS.hold(due)
    handler.handle(record)


_EXIT_WAIT_SECONDS = 2 * _LOCK_WAIT_SECONDS


def flush_repeats() -> None:
    """Write every pending repeat line now (process exit)."""
    _REPEATS.flush(everything=True, wait=_EXIT_WAIT_SECONDS)


class _RepeatFilter(logging.Filter):
    """Holds back the file's copy of a repeated event; puts due repeat lines before the next one."""

    def filter(self, record: logging.LogRecord) -> "bool | logging.LogRecord":
        key = getattr(record, "security_key", None)
        if key is None:
            return True
        write, token = _REPEATS.admit(key, datetime.fromtimestamp(record.created, timezone.utc))
        if token is None:
            return record if write else False
        # The handler claims the batch when it writes, so the exit flush can write a batch never claimed.
        held = logging.makeLogRecord(record.__dict__)
        held.msg = str(record.msg) if write else ""
        held.args = None
        held.repeat_token = token
        return held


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
    # A control refusal (a database address refused for TLS, a statement refused for privilege) says
    # nothing about the request's fields, so a 400 after it still records invalid_input.
    if outcome is not Outcome.SUCCESS and event is not Event.CONTROL_REFUSED:
        _REQUEST_REFUSED.set(True)
    try:
        _retry_attach()
        key = _key(event, outcome, reason, actor, target, library)
        _LOGGER.info(_render(key, datetime.now(timezone.utc), request_id=_REQUEST_ID.get()),
                     extra={"security_key": key})
    except Exception:
        _write_failed()
