"""Restore a format-2 archive over a Library: R0 to R5 and recovery (L-B-1 #639; §11.4).

:func:`restore_library` runs every phase on one dedicated maintenance
connection (:func:`connection.maintenance_connection`; never pooled):

- **Setup.** Under the Library row lock: the Library exists, the restoring
  user owns it, it is not in maintenance and, with ``step_up_session``, that
  session still holds a fresh step-up proof; a ``restore_runs`` row with a
  lease is inserted. A second autocommit connection renews the lease (and
  records the phase) while the main connection sits in R1's long
  transaction; a lease that has already expired is never renewed, so a run
  that stalled past it is fenced (``lease_lost``).
- **R0 / R1.** :func:`archive.open_archive`, :func:`archive.check_schema` and
  :func:`staging.stage` (objects included). Nothing is visible to others.
- **R2 Enter.** One transaction sets ``maintenance = 'restore'`` and
  ``maintenance_run`` only if no maintenance is active, no backup run holds a
  live lease and this run still holds its own.
- **R3 Drain.** One short transaction with ``lock_timeout`` takes the
  Library's maintenance lock and then its objects lock, both exclusive and
  session level; the run must still own the flag; every staged key is
  re-checked for existence and size and a missing one is rewritten from the
  archive. A missing one that the archive left out stays missing: R4 records
  it in ``prks.left_out_objects``.
- **R4 Commit.** One SERIALIZABLE transaction (bounded retry on ``40001`` and
  ``40P01``): ownership and the live lease under ``FOR UPDATE``; the derived
  and content rows of the Library are replaced by the staged ones (devices
  marked new first); every object the old catalogue named and the new one
  does not gets a ``hold`` claim; the Library's jobs are cancelled; the epoch
  advances and the flag clears; ``derived.rebuild``, a cleanup pass, the
  orphan sweep, the saved remote images' prune and the page-label writes the
  restored bytes still lack are enqueued; the run is marked committed.

  Cleanup claims: R4 replaces the Library's ordinary claims with the
  archive's, but **keeps every existing ``hold`` claim**, merging by key
  (``hold`` wins). A hold is released only by an explicit discard decision,
  so restoring an older archive a second time never frees the objects an
  earlier restore set aside.
- **R5 Release.** On an abort after R2, one owner-fenced transaction clears
  the flag (epoch unchanged) and fails the run; before R2 the run is simply
  failed. Then, on every path, the advisory locks are released, the staging
  schema is dropped and the connection is closed. The locks go first: R4's
  commit wakes the job worker, and a job refuses while the restore still
  holds the Library's lock.

:func:`recover` is the startup and maintenance-reaper half (§11.4, "Crash
recovery"): it fails runs whose lease expired, clearing a restore's flag
only under ``pg_try_advisory_xact_lock`` on the Library key (a restore that
reached R3 holds that lock, so it is left alone), and drops every
``restore_<id>`` schema whose run is no longer live.

The archive is read by path in R1 and again in R3, so the caller passes a
private copy in the maintenance area, never a path another user can swap.
"""

from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Callable, Collection, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, LiteralString, Optional

import psycopg
from psycopg import errors, sql

from backend.db import tls_check
from backend.db.database import Isolation, Transaction
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity.authorization import AccessRefused, Refusal, record_privilege_refusal
from backend.domain.identity.sessions import STEP_UP_WINDOW
from backend.domain.maintenance import tables
from backend.domain.maintenance.archive import Archive, ArchiveRefused, Limits, Member, open_archive, check_schema
from backend.domain.maintenance.connection import maintenance_connection, release_locks
from backend.domain.maintenance.format import IO_CHUNK_SIZE, is_library_id
from backend.domain.maintenance.staging import STAGING_PREFIX, drop_staging, stage, still_absent, with_absent
from backend.domain.objects import jobs as object_jobs
from backend.domain.objects import left_out, remote_images
from backend.domain.objects.left_out import LeftOut
from backend.domain.objects.lifecycle import OBJECT_LOCK_SQL
from backend.domain.page_labels import materialize as page_labels
from backend.domain.processing import facts as processing_facts
from backend.domain.search import rebuild
from backend.runtime.log_safety import safe_error_type
from backend.storage.objects import ObjectExists, StorageBackend, StorageKey, StorageObjectError, WriteSink

LOGGER = logging.getLogger("prks.maintenance")

DEFAULT_LEASE_SECONDS = 300
DEFAULT_DRAIN_TIMEOUT_SECONDS = 30.0
SERIALIZATION_RETRIES = 3
SUPERSEDED = "restore_superseded"

PHASE_VALIDATE = "validate"
PHASE_STAGE = "stage"
PHASE_ENTER = "enter"
PHASE_DRAIN = "drain"
PHASE_COMMIT = "commit"
PHASE_RELEASE = "release"

# Hook names (tests pause or fail there).
HOOK_STAGED = "staged"          # after R1, before R2
HOOK_ENTERED = "entered"        # after R2, before R3
HOOK_DRAINED = "drained"        # after R3, before R4
HOOK_COMMITTING = "committing"  # inside R4, before the run is marked committed

_RETRYABLE = (errors.SerializationFailure, errors.DeadlockDetected)


class RestoreFailed(Exception):
    """A restore that did not commit; ``reason`` is a short code, ``message`` safe to show the owner."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message


@dataclass(frozen=True)
class RestoreResult:
    run_id: uuid.UUID
    library_id: str
    epoch: int
    new_devices: int
    objects_written: int
    objects_reused: int
    objects_held: int
    objects_left_out: int


# -- run bookkeeping --------------------------------------------------------------------------


@contextmanager
def _across_libraries(conn: psycopg.Connection[Any]) -> Iterator[None]:
    with conn.transaction(), enter_instance_scope(conn, InstanceScope.RESTORE):
        yield


_START_SQL: LiteralString = """
SELECT l.maintenance, l.epoch,
       EXISTS (SELECT 1 FROM prks.library_memberships m
                WHERE m.library_id = l.id AND m.user_id = %(user_id)s AND m.role = 'owner') AS is_owner
  FROM prks.libraries l WHERE l.id = %(library_id)s FOR NO KEY UPDATE
"""
_PROOF_SQL: LiteralString = """
SELECT s.stepped_up_at
  FROM prks.sessions s
 WHERE s.id = %(session_id)s AND s.user_id = %(user_id)s AND s.library_id = %(library_id)s
   AND s.revoked_at IS NULL
   FOR SHARE
"""
_INSERT_RUN_SQL: LiteralString = (
    "INSERT INTO prks.restore_runs (library_id, locked_until) "
    "VALUES (%s, now() + make_interval(secs => %s)) RETURNING id"
)
_RENEW_SQL: LiteralString = (
    "UPDATE prks.restore_runs SET locked_until = now() + make_interval(secs => %s), phase = %s "
    "WHERE id = %s AND state = 'running' AND locked_until > now()"
)
_FAIL_RUN_SQL: LiteralString = (
    "UPDATE prks.restore_runs SET state = 'failed', finished_at = now(), error_code = %s, "
    "error_message = left(%s, 2000) WHERE id = %s AND state = 'running'"
)


def start_run(conn: psycopg.Connection[Any], library_id: str, owner_user_id: str,
               lease_seconds: int, expected_epoch: Optional[int],
               step_up_session: Optional[uuid.UUID]) -> uuid.UUID:
    with _across_libraries(conn):
        row = conn.execute(_START_SQL, {"library_id": library_id, "user_id": owner_user_id}).fetchone()
        if row is None:
            raise RestoreFailed("library_missing", "The Library does not exist.")
        if not row[2]:
            raise RestoreFailed("forbidden", "Only an owner of the Library can restore it.")
        if step_up_session is not None:
            proof = conn.execute(_PROOF_SQL, {"session_id": step_up_session,
                                              "user_id": owner_user_id, "library_id": library_id}).fetchone()
            if proof is None or proof[0] is None:
                raise AccessRefused(Refusal.STEP_UP_REQUIRED)
            # A separate statement: the locking SELECT may evaluate its target list before the lock wait.
            fresh = conn.execute("SELECT %s > clock_timestamp()", (proof[0] + STEP_UP_WINDOW,)).fetchone()
            if fresh is None or not fresh[0]:
                raise AccessRefused(Refusal.STEP_UP_REQUIRED)
        if row[0] is not None:
            raise RestoreFailed("MAINTENANCE", "The Library is under maintenance; try the restore again later.")
        _check_epoch(row[1], expected_epoch)
        run = conn.execute(_INSERT_RUN_SQL, (library_id, lease_seconds)).fetchone()
        assert run is not None
        return run[0]


class Lease:
    """Renews the run's lease (and records its phase) on a second autocommit connection."""

    def __init__(self, conn: psycopg.Connection[Any], run_id: uuid.UUID, seconds: int,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self._conn = conn
        self._run_id = run_id
        self._seconds = seconds
        self._clock = clock
        self._renewed = clock()
        self.phase = PHASE_VALIDATE

    def enter(self, phase: str) -> None:
        self.phase = phase
        self._renew()

    def tick(self) -> None:
        if self._clock() - self._renewed >= self._seconds / 3:
            self._renew()

    def _renew(self) -> None:
        with _across_libraries(self._conn):
            renewed = self._conn.execute(_RENEW_SQL, (self._seconds, self.phase, self._run_id)).rowcount
        if renewed != 1:
            raise RestoreFailed("lease_lost", "The restore run lost its lease.")
        self._renewed = self._clock()


# -- R2 ---------------------------------------------------------------------------------------

_ENTER_SQL: LiteralString = """
UPDATE prks.libraries SET maintenance = 'restore', maintenance_run = %(run)s
 WHERE id = %(library_id)s AND maintenance IS NULL
   AND NOT EXISTS (SELECT 1 FROM prks.backup_runs b
                    WHERE b.library_id = %(library_id)s AND b.state = 'running' AND b.locked_until > now())
   AND EXISTS (SELECT 1 FROM prks.restore_runs r
                WHERE r.id = %(run)s AND r.state = 'running' AND r.locked_until > now())
"""
_ENTER_REFUSAL_SQL: LiteralString = """
SELECT l.maintenance IS NOT NULL AS in_maintenance,
       EXISTS (SELECT 1 FROM prks.backup_runs b
                WHERE b.library_id = l.id AND b.state = 'running' AND b.locked_until > now()) AS backing_up
  FROM prks.libraries l WHERE l.id = %(library_id)s
"""


_LOCK_LIBRARY_ROW_SQL: LiteralString = (
    "SELECT epoch FROM prks.libraries WHERE id = %(library_id)s FOR NO KEY UPDATE"
)


def _check_epoch(current: int, expected: Optional[int]) -> None:
    """Refuse a restore the caller prepared against another epoch (§11.4).

    A restore admitted at epoch N must not replace a Library another restore
    has already moved past N: the caller never saw that Library.
    """
    if expected is not None and current != expected:
        raise RestoreFailed("LIBRARY_EPOCH_CHANGED",
                            "The Library changed since this page loaded; reload it and try again.")


def _enter(conn: psycopg.Connection[Any], library_id: str, run_id: uuid.UUID,
           expected_epoch: Optional[int]) -> None:
    params = {"run": run_id, "library_id": library_id}
    with _across_libraries(conn):
        # Wait for the Library row first: a backup's start holds it while it
        # inserts its run, and a statement that waited on the lock still
        # reads its subqueries from the snapshot it began with. The UPDATE
        # below starts after the wait, so it sees a run committed meanwhile.
        # The epoch is checked under the same row lock that sets the flag, so
        # no other restore can commit between the check and the entry.
        locked = conn.execute(_LOCK_LIBRARY_ROW_SQL, params).fetchone()
        if locked is not None:
            _check_epoch(locked[0], expected_epoch)
        if conn.execute(_ENTER_SQL, params).rowcount == 1:
            return
        row = conn.execute(_ENTER_REFUSAL_SQL, params).fetchone()
    if row is None:
        raise RestoreFailed("library_missing", "The Library does not exist.")
    if row[0]:
        raise RestoreFailed("MAINTENANCE", "The Library is under maintenance; try the restore again later.")
    if row[1]:
        raise RestoreFailed("backup_running", "A backup of the Library is running; try the restore again later.")
    raise RestoreFailed("lease_lost", "The restore run lost its lease.")


# -- R3 ---------------------------------------------------------------------------------------

_LIBRARY_LOCK_SQL: LiteralString = "SELECT pg_advisory_lock(hashtextextended('prks.library:' || %s, 0))"
_OBJECTS_LOCK_SQL: LiteralString = "SELECT pg_advisory_lock(hashtextextended('prks.objects:' || %s, 0))"
_OWNS_FLAG_SQL: LiteralString = (
    "SELECT 1 FROM prks.libraries WHERE id = %s AND maintenance = 'restore' AND maintenance_run = %s"
)
_STAGED_KEYS_SQL: LiteralString = (
    "SELECT namespace, name FROM prks.restore_run_objects WHERE run_id = %s ORDER BY namespace, name"
)


def _drain(conn: psycopg.Connection[Any], library_id: str, run_id: uuid.UUID, timeout_seconds: float) -> None:
    try:
        with conn.transaction():
            conn.execute(sql.SQL("SET LOCAL lock_timeout = {}").format(
                sql.Literal(f"{max(1, int(timeout_seconds * 1000))}ms")))
            conn.execute(_LIBRARY_LOCK_SQL, (library_id,))
            conn.execute(_OBJECTS_LOCK_SQL, (library_id,))
    except errors.LockNotAvailable:
        raise RestoreFailed("drain_timeout", "Work on the Library did not finish in time; "
                                             "try the restore again later.") from None
    if conn.execute(_OWNS_FLAG_SQL, (library_id, run_id)).fetchone() is None:
        raise RestoreFailed("lease_lost", "The restore run lost its lease.")


def _recheck_objects(conn: psycopg.Connection[Any], archive: Archive, storage: StorageBackend,
                     run_id: uuid.UUID, unseen: Collection[StorageKey], renew: Callable[[], None]) -> dict[StorageKey, LeftOut]:
    """Every staged key exists with the archive's size; a missing one is written again (§11.4 R3).

    Returns the files that the archive left out and that are missing, or were in R1 (``unseen``): nobody compared their
    bytes with the archive yet.
    """
    absent: dict[StorageKey, LeftOut] = {}
    for namespace, name in conn.execute(_STAGED_KEYS_SQL, (run_id,)).fetchall():
        obj_key = StorageKey(namespace, name)
        member = archive.objects.get(obj_key)
        expected = member or archive.left_out.get(obj_key)
        if expected is None:
            raise RestoreFailed("internal", "A staged object is not in the backup.")
        info = storage.stat(obj_key)
        if member is None and (info is None or obj_key in unseen):
            absent[obj_key] = archive.left_out[obj_key]
        elif info is None:
            assert member is not None
            _rewrite(archive, storage, obj_key, member, renew)
        elif info.size != expected.size:
            raise RestoreFailed("object_conflict", "A stored object of the backup changed during the restore.")
        renew()
    return absent


def _rewrite(archive: Archive, storage: StorageBackend, obj_key: StorageKey, member: Member,
             renew: Callable[[], None]) -> None:
    def write(stream: WriteSink) -> None:
        with archive.open_member(member) as handle:
            while True:
                chunk = handle.read(IO_CHUNK_SIZE)
                if not chunk:
                    break
                stream.write(chunk)
                renew()

    try:
        info = storage.put_new(obj_key, write, hash=True)
    except ObjectExists:
        found = storage.stat(obj_key)
        if found is None or found.size != member.size:
            raise RestoreFailed("object_conflict",
                                "A stored object of the backup changed during the restore.") from None
        return
    if info.sha256 != member.sha256 or info.size != member.size:
        raise RestoreFailed("object_conflict", "A backup object did not write back intact.")


# -- R4 ---------------------------------------------------------------------------------------

_LOCK_FOR_COMMIT_SQL: LiteralString = """
SELECT l.epoch
  FROM prks.libraries l
 WHERE l.id = %(library_id)s AND l.maintenance = 'restore' AND l.maintenance_run = %(run)s
   FOR UPDATE
"""
_LOCK_RUN_SQL: LiteralString = """
SELECT 1 FROM prks.restore_runs
 WHERE id = %(run)s AND state = 'running' AND locked_until > now() FOR UPDATE
"""
# The Library's object keys, by the catalogue columns the reference check reads.
_KEYS_SQL: LiteralString = """
SELECT 'asset-objects' AS namespace, storage_locator AS name FROM {s}.assets
 WHERE library_id = {lib} AND storage_locator IS NOT NULL
UNION
SELECT 'asset-objects', source_locator FROM {s}.assets WHERE library_id = {lib} AND source_locator IS NOT NULL
UNION
SELECT 'asset-objects', object_locator FROM {s}.processing_items
 WHERE library_id = {lib} AND object_locator IS NOT NULL
UNION
SELECT 'portraits', portrait_locator FROM {s}.persons WHERE library_id = {lib} AND portrait_locator IS NOT NULL
UNION
SELECT 'remote-images', locator FROM {s}.remote_images WHERE library_id = {lib}
"""
# A file that the Library named and the data root did not have holds nothing that a claim could keep.
_FORGET_ABSENT_SQL: LiteralString = """
DELETE FROM _restore_old_keys WHERE namespace = 'asset-objects' AND name = ANY (%(names)s)
"""
_CLEAR_LEFT_OUT_SQL: LiteralString = "DELETE FROM prks.left_out_objects WHERE library_id = %(library_id)s"
_CLAIMS_TABLE = "prks.object_cleanup_claims"
_CANCEL_JOBS_SQL: LiteralString = """
UPDATE prks.jobs SET state = 'cancelled', lease_id = NULL, locked_by = NULL, locked_until = NULL,
       finished_at = now(), last_error = %(error)s
 WHERE library_id = %(library_id)s AND state IN ('queued', 'running')
"""
_ADVANCE_SQL: LiteralString = """
UPDATE prks.libraries SET epoch = epoch + 1, maintenance = NULL, maintenance_run = NULL, search_folding = NULL
 WHERE id = %(library_id)s RETURNING epoch
"""
_COMMIT_RUN_SQL: LiteralString = (
    "UPDATE prks.restore_runs SET state = 'committed', phase = 'commit', finished_at = now() "
    "WHERE id = %s AND state = 'running'"
)
_FORGET_STAGED_SQL: LiteralString = "DELETE FROM prks.restore_run_objects WHERE run_id = %s"
# Defense in depth for lifecycle.adopt()'s fence: no staged key may be named
# or claimed by another Library when R4 makes this Library name it.
_STAGED_HELD_ELSEWHERE_SQL: LiteralString = """
SELECT 1 FROM prks.restore_run_objects o
WHERE o.run_id = %(run)s AND (
  EXISTS (SELECT 1 FROM prks.object_cleanup_claims c
          WHERE c.namespace = o.namespace AND c.name = o.name AND c.library_id <> %(library_id)s)
  OR (o.namespace = 'asset-objects' AND (
        EXISTS (SELECT 1 FROM prks.assets a WHERE a.library_id <> %(library_id)s
                AND (a.storage_locator = o.name OR a.source_locator = o.name))
        OR EXISTS (SELECT 1 FROM prks.processing_items p WHERE p.library_id <> %(library_id)s
                   AND p.object_locator = o.name)))
  OR (o.namespace = 'portraits' AND EXISTS (
        SELECT 1 FROM prks.persons pe WHERE pe.library_id <> %(library_id)s AND pe.portrait_locator = o.name))
  OR (o.namespace = 'remote-images' AND EXISTS (
        SELECT 1 FROM prks.remote_images ri WHERE ri.library_id <> %(library_id)s AND ri.locator = o.name)))
LIMIT 1
"""


def _columns(conn: psycopg.Connection[Any], table: str) -> sql.Composable:
    return sql.SQL(", ").join(sql.Identifier(c.name) for c in tables.exported_columns(conn, table))


def _replace_rows(conn: psycopg.Connection[Any], schema: str, library_id: str) -> None:
    lib = sql.Literal(library_id)
    for table in sorted(tables.BACKUP_DERIVED_TABLES):
        conn.execute(sql.SQL("DELETE FROM {} WHERE library_id = {}").format(
            sql.Identifier(*tables.split_name(table)), lib))
    for table in reversed(tables.BACKUP_CONTENT_TABLES):
        target = sql.Identifier(*tables.split_name(table))
        if table == _CLAIMS_TABLE:
            # Holds outlive every restore (module docstring).
            conn.execute(sql.SQL("DELETE FROM {} WHERE library_id = {} AND NOT hold").format(target, lib))
        else:
            conn.execute(sql.SQL("DELETE FROM {} WHERE library_id = {}").format(target, lib))
    # The user's browser may have registered the same device since R1.
    conn.execute(sql.SQL(
        "INSERT INTO prks.devices (id, user_id, label, first_seen, last_seen) "
        "SELECT device_id, user_id, label, first_seen, first_seen FROM {} WHERE is_new "
        "ON CONFLICT (user_id, id) DO NOTHING").format(
            sql.Identifier(schema, "_map_devices")))
    for table in tables.BACKUP_CONTENT_TABLES:
        _, name = tables.split_name(table)
        columns = _columns(conn, table)
        staged = sql.Identifier(schema, name)
        if table == _CLAIMS_TABLE:
            conn.execute(sql.SQL(
                "INSERT INTO prks.object_cleanup_claims AS c ({c}) SELECT {c} FROM {s} "
                "ON CONFLICT (namespace, name) DO UPDATE SET "
                "library_id = coalesce(c.library_id, EXCLUDED.library_id), "
                "hold = c.hold OR EXCLUDED.hold").format(c=columns, s=staged))
        else:
            conn.execute(sql.SQL("INSERT INTO {t} ({c}) SELECT {c} FROM {s}").format(
                t=sql.Identifier(*tables.split_name(table)), c=columns, s=staged))


def _hold_replaced(conn: psycopg.Connection[Any], library_id: str) -> int:
    """A ``hold`` claim for every key the old catalogue named and the restored one does not."""
    new_keys = sql.SQL(_KEYS_SQL).format(s=sql.Identifier("prks"), lib=sql.Literal(library_id))
    cursor = conn.execute(sql.SQL(
        "INSERT INTO prks.object_cleanup_claims (namespace, name, library_id, hold) "
        "SELECT o.namespace, o.name, {lib}, true FROM _restore_old_keys o "
        "WHERE (o.namespace, o.name) NOT IN (SELECT namespace, name FROM ({new}) n) "
        "ON CONFLICT (namespace, name) DO UPDATE SET hold = true, library_id = EXCLUDED.library_id").format(
            lib=sql.Literal(library_id), new=new_keys))
    return cursor.rowcount


def _commit(conn: psycopg.Connection[Any], storage: StorageBackend, schema: str, library_id: str, run_id: uuid.UUID,
            hook: Callable[[], None], actor: Optional[str],
            absent: dict[StorageKey, LeftOut]) -> tuple[int, int, int]:
    params = {"library_id": library_id, "run": run_id}
    with conn.transaction():
        conn.execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
        with enter_instance_scope(conn, InstanceScope.RESTORE):
            return _replace(conn, storage, schema, library_id, run_id, hook, params, actor, absent)


def _replace(conn: psycopg.Connection[Any], storage: StorageBackend, schema: str, library_id: str, run_id: uuid.UUID,
             hook: Callable[[], None], params: dict[str, Any], actor: Optional[str],
             absent: dict[StorageKey, LeftOut]) -> tuple[int, int, int]:
    row = conn.execute(_LOCK_FOR_COMMIT_SQL, params).fetchone()
    if row is None or conn.execute(_LOCK_RUN_SQL, params).fetchone() is None:
        raise RestoreFailed("lease_lost", "The restore run lost its lease.")
    if conn.execute(_STAGED_HELD_ELSEWHERE_SQL, params).fetchone() is not None:
        raise RestoreFailed("object_in_other_library",
                            "Another library here holds a stored object of this backup.")
    old_keys = sql.SQL(_KEYS_SQL).format(s=sql.Identifier("prks"), lib=sql.Literal(library_id))
    conn.execute(sql.SQL("CREATE TEMP TABLE _restore_old_keys ON COMMIT DROP AS {}").format(old_keys))
    # A restore that failed after R1 can have stored a file whose row still says that it is absent.
    conn.execute(_FORGET_ABSENT_SQL, {"names": [
        key.name for key in left_out.recorded(conn.execute, library_id) if storage.stat(key) is None]})
    still_absent(conn.execute, storage, absent)
    _replace_rows(conn, schema, library_id)
    conn.execute(_CLEAR_LEFT_OUT_SQL, params)
    left_out.add(conn.execute, library_id, absent)
    held = _hold_replaced(conn, library_id)
    conn.execute(_CANCEL_JOBS_SQL, {"library_id": library_id, "error": SUPERSEDED})
    advanced = conn.execute(_ADVANCE_SQL, params).fetchone()
    assert advanced is not None
    epoch = int(advanced[0])
    tx = Transaction(conn, isolation=Isolation.SERIALIZABLE, read_only=False, attempt=1)
    try:
        # The one-off jobs act for the restore's account; the recurring prune acts for none.
        rebuild.enqueue_for_host(tx, library_id, epoch, actor=actor)
        object_jobs.enqueue_cleanup(tx)
        object_jobs.enqueue_sweep(tx)
        remote_images.enqueue_prune_for_host(tx, library_id, epoch)
        page_labels.enqueue_for_host(tx, library_id, epoch, actor=actor)
        processing_facts.enqueue_for_host(tx, library_id, epoch, actor=actor)
    finally:
        tx.close()
    conn.execute(_FORGET_STAGED_SQL, (run_id,))
    hook()
    conn.execute(_COMMIT_RUN_SQL, (run_id,))
    return epoch, held, len(absent)


def _commit_with_retry(conn: psycopg.Connection[Any], storage: StorageBackend, schema: str, library_id: str, run_id: uuid.UUID,
                       hook: Callable[[], None], renew: Callable[[], None],
                       actor: Optional[str], absent: dict[StorageKey, LeftOut]) -> tuple[int, int, int]:
    for attempt in range(1, SERIALIZATION_RETRIES + 1):
        try:
            return _commit(conn, storage, schema, library_id, run_id, hook, actor, absent)
        except _RETRYABLE:
            if attempt == SERIALIZATION_RETRIES:
                raise
            renew()
    raise AssertionError("unreachable")


# -- R5 ---------------------------------------------------------------------------------------

_FINALIZE_LOCK_SQL: LiteralString = """
SELECT maintenance = 'restore' AND maintenance_run IS NOT DISTINCT FROM %(run)s AS owned
  FROM prks.libraries WHERE id = %(library_id)s FOR UPDATE
"""
_CLEAR_FLAG_SQL: LiteralString = (
    "UPDATE prks.libraries SET maintenance = NULL, maintenance_run = NULL WHERE id = %(library_id)s"
)


def _finalize_abort(conn: psycopg.Connection[Any], library_id: str, run_id: uuid.UUID, entered: bool,
                    reason: str, message: str) -> None:
    """Abort finalization: clear the flag only if this run owns it, and fail the run (§11.4)."""
    with _across_libraries(conn):
        if entered:
            row = conn.execute(_FINALIZE_LOCK_SQL, {"library_id": library_id, "run": run_id}).fetchone()
            if row is not None and row[0]:
                conn.execute(_CLEAR_FLAG_SQL, {"library_id": library_id})
        conn.execute(_FAIL_RUN_SQL, (reason[:64], message, run_id))


def failure(exc: BaseException) -> tuple[str, str]:
    if isinstance(exc, RestoreFailed):
        return exc.reason, exc.message
    if isinstance(exc, ArchiveRefused):
        return exc.reason, exc.message
    if isinstance(exc, psycopg.Error):
        code = exc.sqlstate or "database"
        return code, f"The restore failed in the database ({code}); the Library was not changed."
    return "internal", "The restore failed; the Library was not changed."


def abort_run(conn: psycopg.Connection[Any], library_id: str, run_id: uuid.UUID, exc: BaseException,
              actor: Optional[str], *, entered: bool = False) -> None:
    """Fail the run with the reason of ``exc``, then release what it holds."""
    try:
        _finalize_abort(conn, library_id, run_id, entered, *failure(exc))
    except psycopg.Error as cleanup:
        # The flag (if set) stays until the lease expires; recover() clears it.
        record_privilege_refusal(cleanup, actor, library_id)
    release_run(conn, run_id, actor, library_id)


# -- the run ----------------------------------------------------------------------------------


def restore_library(
    conninfo: str,
    storage: StorageBackend,
    archive_path: str,
    library_id: str,
    *,
    owner_user_id: str,
    staging_dir: str,
    limits: Limits = Limits(),
    lease_seconds: int = DEFAULT_LEASE_SECONDS,
    drain_timeout_seconds: float = DEFAULT_DRAIN_TIMEOUT_SECONDS,
    hooks: Optional[dict[str, Callable[[], None]]] = None,
    expected_epoch: Optional[int] = None,
    step_up_session: Optional[uuid.UUID] = None,
    actor: Optional[str] = None,
) -> RestoreResult:
    """Restore ``archive_path`` over ``library_id``; see the module docstring.

    With ``expected_epoch`` (the epoch the caller acted on) the restore is
    refused with ``LIBRARY_EPOCH_CHANGED`` when the Library is at another
    epoch, both before the run starts and under the row lock that enters R2.

    With ``step_up_session`` the run starts only while that session's
    step-up proof is fresh, checked after the Library row lock; otherwise
    :class:`AccessRefused` (``STEP_UP_REQUIRED``) and nothing is changed.

    Raises :class:`RestoreFailed` (the run is marked failed with the same
    reason) unless R4 committed. ``hooks`` maps a ``HOOK_*`` name to a
    callable run when the restore reaches it. ``actor`` is the account whose
    request the restore serves, or None for the host operator: a cleanup
    statement PostgreSQL refuses for a privilege is recorded in its name,
    and the one-off follow-up jobs act for it.
    """
    hooks = hooks or {}

    def reach(name: str) -> None:
        hook = hooks.get(name)
        if hook is not None:
            hook()

    # A malformed ``library_id`` is a lookup that fails; it never goes into an event.
    event_library = library_id if is_library_id(library_id) else None
    with maintenance_connection(conninfo, actor=actor, library_id=event_library) as conn, \
            lease_connection(conninfo, actor, event_library) as side:
        run_id = start_run(conn, library_id, owner_user_id, lease_seconds, expected_epoch, step_up_session)
        lease = Lease(side, run_id, lease_seconds)
        entered = False
        archive: Optional[Archive] = None
        try:
            archive = open_archive(archive_path, staging_dir=staging_dir, limits=limits, renew=lease.tick)
            check_schema(conn, archive)
            lease.enter(PHASE_STAGE)
            staged = stage(conn, archive, run_id=run_id, target_library_id=library_id,
                           owner_user_id=owner_user_id, storage=storage, renew=lease.tick)
            reach(HOOK_STAGED)
            lease.enter(PHASE_ENTER)
            _enter(conn, library_id, run_id, expected_epoch)
            entered = True
            reach(HOOK_ENTERED)
            lease.enter(PHASE_DRAIN)
            _drain(conn, library_id, run_id, drain_timeout_seconds)
            absent = _recheck_objects(conn, archive, storage, run_id, staged.absent, lease.tick)
            reach(HOOK_DRAINED)
            lease.enter(PHASE_COMMIT)
            epoch, held, missing = with_absent(storage, absent, lease.tick, lambda files: _commit_with_retry(
                conn, storage, staged.schema, library_id, run_id, lambda: reach(HOOK_COMMITTING), lease.tick, actor, files))
        except BaseException as exc:
            reason, message = failure(exc)
            abort_run(conn, library_id, run_id, exc, actor, entered=entered)
            if isinstance(exc, (RestoreFailed, KeyboardInterrupt, SystemExit)):
                raise
            raise RestoreFailed(reason, message) from exc
        finally:
            if archive is not None:
                _close_archive(archive)
        release_run(conn, run_id, actor, library_id)
        return RestoreResult(run_id=run_id, library_id=library_id, epoch=epoch,
                             new_devices=staged.new_devices, objects_written=staged.objects_written,
                             objects_reused=staged.objects_reused, objects_held=held,
                             objects_left_out=missing)


def _close_archive(archive: Archive) -> None:
    """Close the validated ZipFile R0 kept open; never raises, since the restore's outcome is decided."""
    try:
        archive.close()
    except OSError as exc:
        LOGGER.warning("restore_archive_close_failed error_type=%s", safe_error_type(exc))


@contextmanager
def lease_connection(conninfo: str, actor: Optional[str],
                     library: Optional[str]) -> Iterator[psycopg.Connection[Any]]:
    with tls_check.connect(conninfo, actor=actor, library=library, autocommit=True,
                           application_name="prks-maintenance-lease") as conn:
        yield conn


def release_run(conn: psycopg.Connection[Any], run_id: uuid.UUID, actor: Optional[str], library_id: str) -> None:
    """R5: release the locks, then drop the staging schema; best effort."""
    try:
        if conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
            conn.rollback()
        release_locks(conn, actor, library_id)
        if conn.closed:
            return  # recover() drops the schema.
        drop_staging(conn, run_id)
    except psycopg.Error as exc:
        # recover() drops the schema.
        record_privilege_refusal(exc, actor, library_id)


# -- recovery ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class Recovered:
    restores_failed: int
    flags_cleared: int
    backups_failed: int
    schemas_dropped: int


_EXPIRED_RESTORES_SQL: LiteralString = (
    "SELECT id, library_id FROM prks.restore_runs WHERE state = 'running' AND locked_until <= now() ORDER BY id"
)
_TRY_LIBRARY_LOCK_SQL: LiteralString = (
    "SELECT pg_try_advisory_xact_lock(hashtextextended('prks.library:' || %s, 0))"
)
_EXPIRE_RESTORE_SQL: LiteralString = (
    "UPDATE prks.restore_runs SET state = 'failed', finished_at = now(), error_code = 'lease_expired', "
    "error_message = 'The restore stopped before it finished.' "
    "WHERE id = %s AND state = 'running' AND locked_until <= now()"
)
_EXPIRE_BACKUPS_SQL: LiteralString = (
    "UPDATE prks.backup_runs SET state = 'failed', finished_at = now(), error_code = 'lease_expired', "
    "error_message = 'The backup stopped before it finished.' "
    "WHERE state = 'running' AND locked_until <= now()"
)
_STAGING_SCHEMAS_SQL: LiteralString = (
    "SELECT nspname FROM pg_namespace WHERE nspname ~ '^restore_[0-9a-f]{32}$' ORDER BY nspname"
)
_LIVE_RUN_SQL: LiteralString = """
SELECT EXISTS (SELECT 1 FROM prks.restore_runs WHERE id = %(run)s AND state = 'running')
    OR EXISTS (SELECT 1 FROM prks.backup_runs WHERE id = %(run)s AND state = 'running')
"""


def _expire_restore(conn: psycopg.Connection[Any], run_id: uuid.UUID, library_id: str) -> tuple[bool, bool]:
    """(failed, cleared): fail one expired run, clearing its flag only under the Library's lock."""
    with _across_libraries(conn):
        locked = conn.execute(_TRY_LIBRARY_LOCK_SQL, (library_id,)).fetchone()
        if locked is None or not locked[0]:
            return False, False  # A restore past R3 still holds it: leave the run alone.
        row = conn.execute(_FINALIZE_LOCK_SQL, {"library_id": library_id, "run": run_id}).fetchone()
        if conn.execute(_EXPIRE_RESTORE_SQL, (run_id,)).rowcount != 1:
            return False, False
        cleared = row is not None and bool(row[0])
        if cleared:
            conn.execute(_CLEAR_FLAG_SQL, {"library_id": library_id})
        return True, cleared


_STAGED_BY_SQL: LiteralString = "SELECT 1 FROM prks.restore_run_objects WHERE run_id = %s AND namespace = %s AND name = %s"


def _settle_stored(conn: psycopg.Connection[Any], storage: StorageBackend, run_id: uuid.UUID, library_id: str) -> None:
    """A run that stopped after it stored a file left the row that calls the file absent, or a file that is not that of the row."""
    with _across_libraries(conn):
        recorded = left_out.recorded(conn.execute, library_id)
    for key, file in recorded.items():
        try:
            _settle_file(conn, storage, run_id, library_id, key, file)
        except (OSError, StorageObjectError) as exc:
            LOGGER.warning("restore_left_out_not_checked error_type=%s", safe_error_type(exc))


def _settle_file(conn: psycopg.Connection[Any], storage: StorageBackend, run_id: uuid.UUID, library_id: str,
                 key: StorageKey, file: LeftOut) -> None:
    found = storage.stat(key)
    if found is None:
        return
    same = storage.verify(key, file.sha256) if found.size == file.size else False
    if same is None:
        return
    with conn.transaction(), enter_instance_scope(conn, InstanceScope.RESTORE):
        conn.execute(OBJECT_LOCK_SQL, (str(key),))
        now = storage.stat(key)
        if now is None or now.version != found.version or left_out.recorded(conn.execute, library_id, [key]).get(key) != file:
            return
        if same:
            left_out.forget(conn.execute, library_id, [key])
        elif conn.execute(_STAGED_BY_SQL, (run_id, key.namespace, key.name)).fetchone() is not None:
            # No live record has these bytes, and the right ones could never be restored beside them.
            storage.delete(key)


def recover(conn: psycopg.Connection[Any], storage: Optional[StorageBackend] = None) -> Recovered:
    """Startup and maintenance-reaper recovery on an autocommit connection; idempotent."""
    failed = cleared = 0
    with _across_libraries(conn):
        expired = conn.execute(_EXPIRED_RESTORES_SQL).fetchall()
    for run_id, library_id in expired:
        if storage is not None:
            _settle_stored(conn, storage, run_id, library_id)
        did_fail, did_clear = _expire_restore(conn, run_id, library_id)
        failed += did_fail
        cleared += did_clear
    with _across_libraries(conn):
        backups = conn.execute(_EXPIRE_BACKUPS_SQL).rowcount
    dropped = 0
    for (schema,) in conn.execute(_STAGING_SCHEMAS_SQL).fetchall():
        run_id = uuid.UUID(hex=schema[len(STAGING_PREFIX):])
        with _across_libraries(conn):
            live = conn.execute(_LIVE_RUN_SQL, {"run": run_id}).fetchone()
        if live is not None and live[0]:
            continue
        drop_staging(conn, run_id)
        dropped += 1
    return Recovered(restores_failed=failed, flags_cleared=cleared, backups_failed=backups,
                     schemas_dropped=dropped)


__all__ = [
    "RestoreFailed", "RestoreResult", "Recovered", "restore_library", "recover",
    "DEFAULT_LEASE_SECONDS", "DEFAULT_DRAIN_TIMEOUT_SECONDS",
]
