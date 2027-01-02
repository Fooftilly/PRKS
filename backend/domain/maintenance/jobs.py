"""The ``backup.create`` job and the backup/restore recovery task (L-B-1 #639; §11.4, §12.1).

- :func:`request_backup` enqueues ``backup.create`` for the actor's Library in
  an ``ADMIN_LIBRARY`` command, so it is authorized, maintenance-checked and
  epoch-fenced like every command; one is queued or running per Library at a
  time (its dedupe and singleton keys).
- :meth:`BackupMaintenance.backup` is its handler: it confirms the lease,
  then runs :func:`backup.write_backup` into the data root's private archive
  directory (:func:`archive_dir`), heartbeating at every phase, and records
  the ``backup_runs`` id in the job's progress. The job reads the whole
  Library with job authority for the owner who asked for it, so the backup
  checks at its start and in its publish transaction that this account is
  still an enabled owner; otherwise it fails and publishes nothing. The backup holds its own
  run lease; the job's lease only decides which worker runs it.
- :meth:`BackupMaintenance.tick`, the worker's idle task, runs
  :func:`restore.recover` at most once per :data:`RECOVER_EVERY` (expired
  restore and backup runs, stale staging schemas) and deletes archive files
  whose backup run did not publish them, and restore inputs no live restore
  holds (:func:`private_copy`, :func:`held_staged`). The worker runs it once
  at startup, before its first claim.

The archive directory is ``<root>/.prks-maintenance/backups``, ``0700``;
archives are named by their run and created ``0600`` with exclusive create.
A restore reads its archive from ``<root>/.prks-maintenance/restore``: a
private copy for ``prks admin restore``, or the staged upload moved there for
the web restore. The restoring process locks it for as long as it is there,
so a crashed restore's file is removed by the next pass and a live one never
is.
"""

from __future__ import annotations

import contextlib
import errno
import logging
import os
import re
import shutil
import threading
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, LiteralString, Optional

import psycopg

from backend.db.database import Database
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.db.errors import DatabaseError, failure_reason, map_database_error
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.maintenance import backup, restore, staged
from backend.domain.maintenance.connection import maintenance_connection
from backend.domain.maintenance.format import BACKUP_EXTENSION
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from backend.version import PRKS_VERSION
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.queue import LeaseLost
from backend.jobs.runner import JobRun
from backend.storage.file_lock import ExclusiveFileLock, LockBusy, LockUnavailable
from backend.runtime.log_safety import safe_error_type
from backend.storage.fs_durability import fsync_directories
from backend.storage.objects import StorageBackend

BACKUP_KIND = "backup.create"
RECOVER_EVERY = timedelta(minutes=1)
ARCHIVE_LIFETIME = timedelta(hours=24)
MAINTENANCE_DIRNAME = ".prks-maintenance"
ARCHIVE_DIRNAME = os.path.join(MAINTENANCE_DIRNAME, "backups")
RESTORE_DIRNAME = os.path.join(MAINTENANCE_DIRNAME, "restore")
_COPY_SUFFIX = ".upload"
_COPY_CHUNK = 1024 * 1024

LOGGER = logging.getLogger("prks.maintenance")

_ARCHIVE_NAME_RE = re.compile(r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"
                              + re.escape(BACKUP_EXTENSION) + r"$")
_RUN_STATE_SQL: LiteralString = (
    "SELECT state, finished_at <= now() - make_interval(secs => %(lifetime)s) AS expired"
    " FROM prks.backup_runs WHERE id = %(run_id)s"
)
_REQUEST_LOCK_SQL: LiteralString = "SELECT pg_advisory_xact_lock(hashtextextended('prks.backup_request:' || %s, 0))"
_ACTIVE_BACKUP_SQL: LiteralString = (
    "SELECT 1 FROM prks.jobs WHERE library_id = %(library_id)s AND kind = %(kind)s"
    " AND state IN ('queued', 'running') LIMIT 1"
)
_ACTIVE_BACKUP_JOB_SQL: LiteralString = (
    "SELECT id, payload FROM prks.jobs WHERE library_id = %(library_id)s AND kind = %(kind)s"
    " AND state IN ('queued', 'running') ORDER BY created_at LIMIT 1"
)
_JOB_STATUS_SQL: LiteralString = (
    "SELECT state, progress FROM prks.jobs WHERE library_id = %(library_id)s AND id = %(job_id)s"
)
_LIBRARY_RUN_SQL: LiteralString = (
    "SELECT b.state, b.finished_at <= now() - make_interval(secs => %(lifetime)s) AS expired, b.started_at,"
    " l.name AS library_name FROM prks.backup_runs b JOIN prks.libraries l ON l.id = b.library_id"
    " WHERE b.library_id = %(library_id)s AND b.id = %(run_id)s"
)


def archive_dir(root: str) -> str:
    """``<root>/.prks-maintenance/backups``, created ``0700`` if missing."""
    path = os.path.join(root, ARCHIVE_DIRNAME)
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def restore_dir(root: str) -> str:
    """``<root>/.prks-maintenance/restore``, created ``0700`` if missing."""
    path = os.path.join(root, RESTORE_DIRNAME)
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


class CopyFailed(Exception):
    """The private restore copy could not be made; ``reason`` is an errno or lock code, never a path."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class StagedLost(Exception):
    """A restore that did not commit could not move the staged upload back; its token no longer resolves."""


def _copy_reason(exc: BaseException) -> str:
    if isinstance(exc, LockUnavailable):
        return exc.reason
    if isinstance(exc, OSError) and exc.errno is not None:
        return errno.errorcode.get(exc.errno, "EIO")
    return "copy_failed"


@contextlib.contextmanager
def private_copy(path: str, root: str) -> Iterator[str]:
    """A ``0600`` copy of ``path`` in :func:`restore_dir`, so it cannot change underneath a restore.

    The copy is locked from the moment it exists until it is removed on exit,
    so :func:`prune_restore_copies` removes only the copies of a process that
    died before its own cleanup. Raises :class:`CopyFailed` when the copy
    cannot be made (a full disk, a permission, a lock refusal), with any
    partial copy removed; errors from the body pass through unchanged, and a
    copy that cannot be removed on exit is logged, never raised.
    """
    try:
        target = os.path.join(restore_dir(root), f"{uuid.uuid4()}{_COPY_SUFFIX}")
        lock = ExclusiveFileLock.acquire(target)  # creates the file 0600, locked
    except (OSError, LockBusy, LockUnavailable) as exc:
        raise CopyFailed(_copy_reason(exc)) from exc
    try:
        try:
            try:
                fd = os.open(target, os.O_WRONLY | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0))
                with os.fdopen(fd, "wb") as out, open(path, "rb") as source:
                    shutil.copyfileobj(source, out, _COPY_CHUNK)
            except OSError as exc:
                raise CopyFailed(_copy_reason(exc)) from exc
            yield target
        finally:
            _remove_copy(target)
    finally:
        lock.release()


def _remove_copy(target: str) -> None:
    # The restore may have committed, so a copy left behind never changes its outcome; the next sweep removes it.
    try:
        os.unlink(target)
    except FileNotFoundError:
        pass
    except OSError as exc:
        LOGGER.warning("restore_copy_remove_failed error_type=%s", safe_error_type(exc))


@contextlib.contextmanager
def held_staged(path: str, root: str) -> Iterator[str]:
    """Move the staged archive ``path`` into :func:`restore_dir` for one restore, and back on exit.

    A move is one rename, so even a large archive is ready at once, and a
    restore refused before its run starts (a step-up that ran out) can be
    sent again without a new copy. The file is locked before it moves and
    until it is back, so :func:`prune_restore_copies` leaves it alone and a
    second restore of the same token is refused. Raises :class:`CopyFailed`
    when the file cannot be locked (``lock_busy`` while a sweep or another
    restore holds it) or moved. An error from the body passes
    through unchanged, unless the file cannot move back: then
    :class:`StagedLost` replaces it, caused by it.
    """
    try:
        lock = ExclusiveFileLock.acquire(path, create=False)
    except LockBusy as exc:
        raise CopyFailed("lock_busy") from exc
    except LockUnavailable as exc:
        raise CopyFailed(_copy_reason(exc)) from exc
    try:
        try:
            directories = (os.path.dirname(path), restore_dir(root))
            target = os.path.join(directories[1], f"{uuid.uuid4()}{_COPY_SUFFIX}")
            os.rename(path, target)
        except OSError as exc:
            raise CopyFailed(_copy_reason(exc)) from exc
        _sync_move(directories)
        try:
            yield target
        except Exception as exc:
            if not _move_back(target, path, directories):
                raise StagedLost() from exc
            raise
        else:
            # A committed restore discards the upload, so a failed move back changes nothing for it.
            _move_back(target, path, directories)
    finally:
        lock.release()


def _move_back(target: str, path: str, directories: tuple[str, str]) -> bool:
    try:
        os.rename(target, path)
    except OSError as exc:
        # Unlocked by the caller, so the next prune pass removes it.
        LOGGER.warning("restore_staged_return_failed error_type=%s", safe_error_type(exc))
        return False
    _sync_move(directories)
    return True


def _sync_move(directories: tuple[str, str]) -> None:
    # The lock holds until the move is durable; a failed sync weakens it but never fails the restore.
    if not fsync_directories(*directories):
        LOGGER.warning("restore_staged_sync_failed")


def prune_restore_copies(root: str) -> int:
    """Delete private restore copies whose restoring process is gone (no one holds their lock)."""
    directory = os.path.join(root, RESTORE_DIRNAME)
    removed = 0
    failures = staged.SweepFailures("restore_copies")
    names = sorted(os.listdir(directory)) if os.path.isdir(directory) else []
    for name in names:
        if not name.endswith(_COPY_SUFFIX):
            continue
        path = os.path.join(directory, name)
        try:
            lock = ExclusiveFileLock.acquire(path, create=False)
        except LockBusy:
            continue  # a live restore holds it
        except LockUnavailable as exc:
            if exc.reason != "lock_file_missing":
                failures.add(exc)
            continue
        try:
            os.unlink(path)
            removed += 1
        except FileNotFoundError:
            pass
        except OSError as exc:
            failures.add(exc)
        finally:
            lock.release()
    failures.report()
    return removed


def request_backup(db: Database, ctx: RequestContext, *, without_recordings: bool = False) -> Optional[uuid.UUID]:
    """Queue a backup of the actor's Library; None when one is already queued or running.

    The dedupe key only matches a queued job, so the check for a queued or
    running one comes first, under a per-Library transaction lock: a request
    that waited on another sees its job whether a worker has claimed it yet
    or not.
    """
    def enqueue(scope: LibraryScope) -> Optional[uuid.UUID]:
        # Requests of one Library take turns, so the check below always sees a
        # competing request's job (READ COMMITTED: a fresh snapshot after the wait).
        scope.execute_unscoped(_REQUEST_LOCK_SQL, (scope.library_id,))
        if scope.execute(_ACTIVE_BACKUP_SQL, {"kind": BACKUP_KIND}).fetchone() is not None:
            return None
        key = f"backup:{scope.library_id}"
        return queue.enqueue_library_job(scope, BACKUP_KIND, {"without_recordings": without_recordings}, dedupe_key=key, singleton_key=key, max_attempts=1)

    return library_command(db, ctx, Capability.ADMIN_LIBRARY, enqueue)


def authorize_admin(db: Database, ctx: RequestContext) -> None:
    """Refuse anyone who may not administer the actor's Library (raises ``AccessRefused``)."""
    library_query(db, ctx, lambda scope: None, capability=Capability.ADMIN_LIBRARY)


def active_backup_job(db: Database, ctx: RequestContext) -> Optional[tuple[uuid.UUID, bool]]:
    """The actor's Library's queued or running ``backup.create`` job and whether it leaves out recordings, or None."""
    row = library_query(db, ctx, lambda scope: scope.execute(
        _ACTIVE_BACKUP_JOB_SQL, {"kind": BACKUP_KIND}).fetchone(), capability=Capability.ADMIN_LIBRARY)
    return (row["id"], _without_recordings(row["payload"])) if row is not None else None


def _without_recordings(payload: Mapping[str, Any]) -> bool:
    return payload.get("without_recordings") is True


def backup_job_status(db: Database, ctx: RequestContext,
                      job_id: uuid.UUID) -> Optional[tuple[str, dict[str, Any]]]:
    """``(state, progress)`` of a job of the actor's Library, or None when it is gone."""
    row = library_query(db, ctx, lambda scope: scope.execute(
        _JOB_STATUS_SQL, {"job_id": job_id}).fetchone(), capability=Capability.ADMIN_LIBRARY)
    return (row["state"], row["progress"] or {}) if row is not None else None


@dataclass(frozen=True)
class PublishedArchive:
    path: str
    library_name: str
    made: datetime


def published_archive(db: Database, ctx: RequestContext, root: str, run_id: uuid.UUID) -> Optional[PublishedArchive]:
    """The archive of a ``published`` backup run of the actor's Library younger than :data:`ARCHIVE_LIFETIME`, or None."""
    row = library_query(db, ctx, lambda scope: scope.execute(
        _LIBRARY_RUN_SQL, {"run_id": run_id, "lifetime": ARCHIVE_LIFETIME.total_seconds()}).fetchone(),
        capability=Capability.ADMIN_LIBRARY)
    if row is None or row["state"] != "published" or row["expired"]:
        return None
    path = os.path.join(archive_dir(root), f"{run_id}{BACKUP_EXTENSION}")
    if not staged.regular_file(path):
        return None
    return PublishedArchive(path, row["library_name"], row["started_at"])


def prune_archives(conninfo: str, directory: str) -> int:
    """Delete archive files whose backup run is not ``published`` (failed, crashed or unknown) or is past :data:`ARCHIVE_LIFETIME`."""
    removed = 0
    failures = staged.SweepFailures("archives")
    names = sorted(os.listdir(directory)) if os.path.isdir(directory) else []
    with maintenance_connection(conninfo) as conn:
        for name in names:
            match = _ARCHIVE_NAME_RE.fullmatch(name)
            if match is None:
                continue
            with conn.transaction(), enter_instance_scope(conn, InstanceScope.BACKUP):
                row = conn.execute(_RUN_STATE_SQL, {"run_id": uuid.UUID(match.group(1)),
                                                    "lifetime": ARCHIVE_LIFETIME.total_seconds()}).fetchone()
            if row is not None and (row[0] == "running" or (row[0] == "published" and not row[1])):
                continue
            try:
                os.unlink(os.path.join(directory, name))
                removed += 1
            except FileNotFoundError:
                pass
            except OSError as exc:
                failures.add(exc)
    failures.report()
    return removed


def recover_now(conninfo: str, root: Optional[str] = None, storage: Optional[StorageBackend] = None) -> restore.Recovered:
    """One recovery pass (startup and the idle task)."""
    with maintenance_connection(conninfo) as conn:
        recovered = restore.recover(conn, storage)
    if root is not None:
        _sweep("restore_copies", lambda: prune_restore_copies(root))
        _sweep("staged", lambda: staged.prune_staged(root))
        # Last, so a database error here comes after the file sweeps.
        _sweep("archives", lambda: prune_archives(conninfo, archive_dir(root)))
    return recovered


def _sweep(name: str, prune: Callable[[], int]) -> None:
    # A directory that cannot be listed must not keep the files of the others.
    try:
        prune()
    except OSError as exc:
        LOGGER.warning("maintenance_sweep_failed sweep=%s error_type=%s", name, safe_error_type(exc))


class BackupMaintenance:
    """The backup lane of one worker, bound to its paired data root."""

    def __init__(self, storage: StorageBackend, root: str, *, recover_every: timedelta = RECOVER_EVERY) -> None:
        self.storage = storage
        self.root = root
        self._recover_every = recover_every.total_seconds()
        self._last_recover: Optional[float] = None
        self._lock = threading.Lock()

    def backup(self, run: JobRun) -> None:
        """The ``backup.create`` handler."""
        library_id = run.job.library_id
        if library_id is None:
            raise ValueError("backup.create is a Library job")
        originator = run.job.created_by
        if originator is None:
            raise ValueError("backup.create acts for the account that asked for it")
        try:
            run.context()  # the lease is still this worker's
        except LeaseLost:
            raise  # another worker holds the job: this one made no attempt
        except Exception as exc:
            security_events.record(Event.BACKUP_CREATE, Outcome.FAILURE, reason=failure_reason(exc), actor=originator,
                                   library=library_id)
            raise

        def beat() -> None:
            run.heartbeat()

        hooks = {phase: beat for phase in (backup.PHASE_LOCKED, backup.PHASE_SNAPSHOT,
                                           backup.PHASE_OBJECTS, backup.PHASE_VERIFY)}
        try:
            result = backup.write_backup(run.db.config.conninfo, self.storage, library_id, archive_dir(self.root),
                                         prks_version=PRKS_VERSION, originator=originator, hooks=hooks,
                                         without_recordings=_without_recordings(run.payload))
        except backup.BackupFailed as exc:
            outcome = Outcome.REFUSED if exc.reason == "originator_refused" else Outcome.FAILURE
            security_events.record(Event.BACKUP_CREATE, outcome, reason=exc.reason, actor=originator,
                                   library=library_id)
            raise
        except Exception as exc:
            security_events.record(Event.BACKUP_CREATE, Outcome.FAILURE, reason=failure_reason(exc), actor=originator,
                                   library=library_id)
            raise
        security_events.record(Event.BACKUP_CREATE, Outcome.SUCCESS, actor=originator, library=library_id)
        run.heartbeat({"backup_run": str(result.run_id), "archive_bytes": result.size,
                       "left_out_files": len(result.manifest["left_out"])})

    def tick(self, db: Database) -> None:
        """The idle task: one recovery pass at most once per interval."""
        now = time.monotonic()
        with self._lock:
            if self._last_recover is not None and now - self._last_recover < self._recover_every:
                return
            self._last_recover = now
        try:
            recovered = recover_now(db.config.conninfo, self.root, self.storage)
        except psycopg.Error as exc:
            # The worker reports a DatabaseError and keeps running; the next
            # interval retries. A raw driver error would end its loop.
            raise map_database_error(exc) from exc
        except OSError as exc:
            LOGGER.warning("maintenance_recover_files_failed error=%s", type(exc).__name__)
            return
        if recovered != restore.Recovered(0, 0, 0, 0):
            LOGGER.info("maintenance_recovered restores_failed=%d flags_cleared=%d backups_failed=%d "
                        "schemas_dropped=%d", recovered.restores_failed, recovered.flags_cleared,
                        recovered.backups_failed, recovered.schemas_dropped)


def attach(registry: HandlerRegistry, storage: StorageBackend, root: str) -> BackupMaintenance:
    """Register ``backup.create`` and the recovery task on the worker's own ``registry``."""
    maintenance = BackupMaintenance(storage, root)
    registry.register(BACKUP_KIND, maintenance.backup)
    registry.add_idle_task(maintenance.tick)
    return maintenance
