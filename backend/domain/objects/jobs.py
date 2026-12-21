"""Object maintenance jobs: cleanup retries and the orphan sweep (§11.2, §11.3, §12.1; L-A-1 #635).

Two instance jobs, each a singleton (one runs at a time, whichever worker
claims it) and each bounded:

- ``objects.cleanup`` settles at most :data:`CLEANUP_BATCH` due claims
  (:func:`cleanup_pass`). A claim it cannot settle (a backup holds its
  Library, the references are unknown, the delete failed) is stamped and is
  due again :data:`RETRY_AFTER` later. When the batch was full and claims
  are still due, the pass enqueues the next one.
- ``objects.sweep`` examines at most :data:`SWEEP_BATCH` stored keys
  (:func:`sweep_pass`) and records a claim for each one older than the grace
  period that nothing names. It never deletes an object: the claims are
  settled by the cleanup job. The pass that reaches the end of the listing
  also removes up to :data:`SWEEP_BATCH` stale write temporaries per
  namespace (``.prks-write-*.tmp`` a killed write left, never a key): it
  lists them outside any transaction, then removes them inside a fenced one;
  any left over go in the next cycle. When keys are left, the pass enqueues the next one with a
  cursor (the namespace and the last key name examined) in its payload;
  :meth:`~backend.storage.objects.StorageBackend.list_keys` returns a
  bounded page in name order after a name, so the next pass resumes after it.

**Unreadable keys.** A key whose ``stat`` fails with an ``OSError`` is not a
missing one: it is counted, never claimed, and the pass goes on. The payload
carries up to :data:`REVISIT_LIMIT` such keys to the end of the listing, where
the cycle waits for a revisit: a pass that lists nothing and examines only
those keys, at the delays of :data:`REVISIT_AFTER`. A cycle that still has an
unreadable key after the last revisit, or had more than it could carry, ends
with ``{"complete": false}``; the next cycle examines every key again. When
the namespace itself cannot be read (:func:`_check_namespace`), the pass fails
and the job's retry applies.

**Fencing.** Every transaction of a pass runs through
:meth:`~backend.jobs.runner.JobRun.command`, which locks the job row with its
lease first: a run whose lease was reclaimed, reaped, released or cancelled,
or has expired, commits nothing, and since a settle deletes the bytes (and
the completing sweep its stale temporaries) inside that transaction, it
deletes nothing either. The per-object lock, the claim
row lock and the Library objects lock are the ones :func:`lifecycle.settle_tx`
and :func:`lifecycle.claim_orphan` take. A pass stopped half-way is repeated
safely: a settled claim is gone, a stamped one is not due yet, and a sweep
claim is recorded at most once.

**Scheduling.** :func:`lifecycle.release` enqueues ``objects.cleanup`` in the
command that records a claim. The rest comes from :meth:`ObjectMaintenance.tick`,
the worker's idle task, at most once per :data:`SCHEDULE_EVERY` per worker,
in one transaction that holds an advisory lock so concurrent workers decide
in turn:

- ``objects.cleanup`` when a claim is due and no cleanup job is queued or
  running (claims left by a restart, claims stamped by an earlier pass);
- ``objects.sweep`` when no sweep job is queued or running and no sweep
  cycle ended in the last :data:`SWEEP_EVERY`. A cycle ends when its last
  pass succeeds having reached the end of the listing with no revisit left; a
  cycle cut short by a failed pass starts again from the beginning at the
  next tick.

So an idle instance with nothing to settle enqueues nothing, and a missed
NOTIFY is covered by the worker's poll.

**The data root.** :func:`attach` binds both jobs to a worker's paired and
leased root, on that worker's own copy of the registry. It refuses a root
that holds a SQLite catalogue (:data:`SQLITE_CATALOGUES`): until the
cutover, a ``PRKS_AUTH`` web process keeps its Library in SQLite on the same
root, and its PDFs and portraits are in the directories the sweep lists but
the PostgreSQL catalogue does not name. Each pass checks the root again
before it touches anything.
"""

from __future__ import annotations

import logging
import os
import threading
import time
import uuid
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, LiteralString, Optional, cast

from backend.db.database import Database, Transaction
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.objects import lifecycle
from backend.domain.objects.lifecycle import CLEANUP_KIND, Settled
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import JobRun
from backend.runtime.log_safety import safe_error_type
from backend.storage.paths import SQLITE_CATALOGUES
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    NAMESPACE_PORTRAITS,
    NAMESPACE_REMOTE_IMAGES,
    InvalidStorageKey,
    LocalFilesystemStorage,
    StorageBackend,
    StorageKey,
    StorageObjectError,
)

SWEEP_KIND = "objects.sweep"
CLEANUP_BATCH = 100
SWEEP_BATCH = 1000
RETRY_AFTER = timedelta(minutes=10)
SWEEP_EVERY = timedelta(days=7)
SCHEDULE_EVERY = timedelta(minutes=1)
HEARTBEAT_EVERY = 25
# The delay before each revisit of a sweep cycle's unreadable keys. Their sum
# stays below SWEEP_EVERY: a waiting revisit holds back the next cycle.
REVISIT_AFTER = (timedelta(minutes=10), timedelta(hours=1), timedelta(hours=6), timedelta(hours=24))
REVISIT_LIMIT = 100
# The sweep's order; a cursor names one of these.
SWEEP_NAMESPACES = (NAMESPACE_ASSET_OBJECTS, NAMESPACE_PORTRAITS, NAMESPACE_REMOTE_IMAGES)

LOGGER = logging.getLogger("prks.objects")

_SCHEDULE_LOCK: LiteralString = "SELECT pg_advisory_xact_lock(hashtextextended('prks.objects:schedule', 0))"
_CLAIM_DUE: LiteralString = """
SELECT EXISTS (
  SELECT 1 FROM prks.object_cleanup_claims
  WHERE NOT hold AND (last_attempt_at IS NULL
                      OR last_attempt_at <= clock_timestamp() - make_interval(secs => %(retry_after)s))
) AS due
"""
_ACTIVE: LiteralString = """
SELECT EXISTS (SELECT 1 FROM prks.jobs WHERE kind = %(kind)s AND state IN ('queued', 'running')) AS active
"""
# A sweep cycle ended recently: its last pass succeeded and said whether the
# cycle is complete. A cycle still running or cut short did not.
# ``jobs.prune`` keeps a finished job for ``prune.RETENTION``, which is no
# shorter than :data:`SWEEP_EVERY`.
_RECENT: LiteralString = """
SELECT EXISTS (
  SELECT 1 FROM prks.jobs
  WHERE kind = %(kind)s AND state = 'succeeded' AND progress ? 'complete'
    AND finished_at > now() - make_interval(secs => %(every)s)
) AS recent
"""


class ObjectsRootRefused(RuntimeError):
    """The data root holds files the PostgreSQL catalogue does not own; no pass runs on it."""


def root_refusal(root: str) -> Optional[str]:
    """Why object maintenance must not run on ``root`` (a reason code), or None."""
    for name in SQLITE_CATALOGUES:
        if os.path.lexists(os.path.join(root, name)):
            return "sqlite_catalogue"
    return None


def _flag(tx: Transaction, sql: LiteralString, params: Mapping[str, Any], column: str) -> bool:
    with enter_instance_scope(tx, InstanceScope.OBJECT_LIFECYCLE):
        row = tx.execute(sql, params).fetchone()
    return bool(row is not None and row[column])


def enqueue_cleanup(tx: Transaction) -> Optional[uuid.UUID]:
    """Queue a cleanup pass; ``None`` when one is queued already."""
    return queue.enqueue(tx, CLEANUP_KIND, dedupe_key=CLEANUP_KIND, singleton_key=CLEANUP_KIND)


@dataclass(frozen=True)
class SweepStep:
    """Where a sweep pass resumes and the unreadable keys its cycle still owes (the job payload)."""

    after: Optional[StorageKey] = None
    # 0 while the cycle lists keys, then the number of the revisit.
    revisit: int = 0
    unreadable: tuple[StorageKey, ...] = ()
    # Unreadable keys beyond the ones carried; only the next cycle examines them again.
    untracked: int = 0

    def payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if self.after is not None:
            payload.update(namespace=self.after.namespace, after=self.after.name)
        if self.revisit:
            payload["revisit"] = self.revisit
        if self.unreadable:
            payload["unreadable"] = [[key.namespace, key.name] for key in self.unreadable]
        if self.untracked:
            payload["untracked"] = self.untracked
        return payload

    @classmethod
    def parse(cls, payload: Mapping[str, Any]) -> SweepStep:
        if not payload:
            return cls()
        position = {"revisit"} if "revisit" in payload else {"namespace", "after"}
        revisit, untracked = payload.get("revisit", 0), payload.get("untracked", 0)
        if (not position <= set(payload) <= position | {"unreadable", "untracked"}
                or type(revisit) is not int or type(untracked) is not int or untracked < 0):
            raise ValueError("not a sweep payload")
        unreadable = _keys(payload.get("unreadable", []))
        if "revisit" in payload and not (1 <= revisit <= len(REVISIT_AFTER) and unreadable):
            raise ValueError("a sweep revisit is a known round and its keys")
        return cls(after=None if revisit else StorageKey(payload["namespace"], payload["after"]), revisit=revisit,
                   unreadable=unreadable, untracked=untracked)


def _keys(listed: Any) -> tuple[StorageKey, ...]:
    if not isinstance(listed, list) or len(cast(list[Any], listed)) > REVISIT_LIMIT:
        raise ValueError("not a bounded list of keys")
    keys: list[StorageKey] = []
    for item in cast(list[Any], listed):
        if not isinstance(item, list) or len(cast(list[Any], item)) != 2:
            raise ValueError("a key is a namespace and a name")
        keys.append(StorageKey(*cast(list[Any], item)))
    return tuple(keys)


def enqueue_sweep(tx: Transaction, step: SweepStep = SweepStep()) -> Optional[uuid.UUID]:
    """Queue a sweep pass (from the start, or at ``step``); ``None`` when one is queued already."""
    return queue.enqueue(
        tx, SWEEP_KIND, step.payload(), dedupe_key=SWEEP_KIND, singleton_key=SWEEP_KIND, priority=-5
    )


def _enqueue_revisit(tx: Transaction, step: SweepStep, queued_by: uuid.UUID) -> None:
    """Queue the revisit ``step`` for the pass ``queued_by``, once if that pass is repeated.

    Not under the whole sweep's dedupe key: a sweep requested while a revisit
    waits must run, and must keep the unreadable keys it finds itself.
    """
    queue.enqueue(tx, SWEEP_KIND, step.payload(), dedupe_key=f"{SWEEP_KIND}:revisit:{queued_by}",
                  singleton_key=SWEEP_KIND, priority=-5, delay=REVISIT_AFTER[step.revisit - 1])


def schedule(tx: Transaction, *, retry_after: timedelta = RETRY_AFTER,
             sweep_every: timedelta = SWEEP_EVERY) -> list[str]:
    """Enqueue the maintenance that is due (see the module docs); the kinds enqueued."""
    tx.execute(_SCHEDULE_LOCK)
    enqueued: list[str] = []
    if (_flag(tx, _CLAIM_DUE, {"retry_after": retry_after.total_seconds()}, "due")
            and not _flag(tx, _ACTIVE, {"kind": CLEANUP_KIND}, "active")
            and enqueue_cleanup(tx) is not None):
        enqueued.append(CLEANUP_KIND)
    if (not _flag(tx, _ACTIVE, {"kind": SWEEP_KIND}, "active")
            and not _flag(tx, _RECENT, {"kind": SWEEP_KIND, "every": sweep_every.total_seconds()}, "recent")
            and enqueue_sweep(tx) is not None):
        enqueued.append(SWEEP_KIND)
    return enqueued


def cleanup_pass(run: JobRun, storage: StorageBackend, *, limit: int = CLEANUP_BATCH,
                 retry_after: timedelta = RETRY_AFTER) -> Counter[Settled]:
    """Settle at most ``limit`` due claims, each in its own fenced transaction; the outcomes.

    Enqueues the next pass when the batch was full and a claim is still due.
    """
    keys = run.command(lambda tx: lifecycle.due_claim_keys(tx, limit=limit, retry_after=retry_after))
    outcomes: Counter[Settled] = Counter()
    for examined, (namespace, name) in enumerate(keys, 1):
        run.check()
        try:
            key = StorageKey(namespace, name)
        except InvalidStorageKey:
            # Never a key PRKS wrote: stamped, so it rotates behind the valid claims.
            LOGGER.warning("object_cleanup_invalid_claim namespace=%s", namespace)
            run.command(lambda tx, namespace=namespace, name=name: lifecycle.note_attempt(tx, namespace, name))
            outcomes[Settled.FAILED] += 1
        else:
            outcomes[run.command(lambda tx, key=key: lifecycle.settle_tx(tx, storage, key))] += 1
        if examined % HEARTBEAT_EVERY == 0:
            run.heartbeat({"examined": examined})
    if len(keys) == limit:
        params = {"retry_after": retry_after.total_seconds()}
        run.command(lambda tx: _flag(tx, _CLAIM_DUE, params, "due") and enqueue_cleanup(tx))
    run.heartbeat({"examined": len(keys)})
    return outcomes


def _check_namespace(storage: StorageBackend, namespace: str) -> None:
    """Raise when ``namespace`` itself cannot be read: then even a key that was never stored fails its ``stat``."""
    storage.stat(StorageKey(namespace, f"absent-{uuid.uuid4().hex}"))


class _SweepRun:
    """One sweep pass: what it examined and claimed, and the unreadable keys its cycle owes."""

    def __init__(self, run: JobRun, storage: StorageBackend, cutoff: float, *, carry: int,
                 unreadable: tuple[StorageKey, ...] = (), untracked: int = 0) -> None:
        self._run = run
        self._storage = storage
        self._cutoff = cutoff
        self._carry = carry
        self._unreadable = list(unreadable)
        self._untracked = untracked
        self.examined = self.claimed = 0

    def examine(self, key: StorageKey) -> None:
        self._run.check()
        self.examined += 1
        try:
            info = self._storage.stat(key)
        except StorageObjectError:
            info = None
        except OSError as exc:
            _check_namespace(self._storage, key.namespace)
            LOGGER.warning("object_sweep_key_unreadable namespace=%s error=%s", key.namespace, safe_error_type(exc))
            if len(self._unreadable) < self._carry:
                self._unreadable.append(key)
            else:
                self._untracked += 1
            info = None
        if info is not None and info.modified_at is not None and info.modified_at <= self._cutoff:
            if self._run.command(lambda tx: lifecycle.claim_orphan(tx, key)):
                self.claimed += 1
        if self.examined % HEARTBEAT_EVERY == 0:
            self.report()

    def report(self, **ended: bool) -> None:
        self._run.heartbeat({"examined": self.examined, "claimed": self.claimed,
                             "unreadable": len(self._unreadable) + self._untracked, **ended})

    def resume_after(self, key: StorageKey) -> None:
        """Queue the next listing pass."""
        step = SweepStep(after=key, unreadable=tuple(self._unreadable), untracked=self._untracked)
        self._run.command(lambda tx: enqueue_sweep(tx, step))
        self.report()

    def end_round(self, revisit: int) -> None:
        """After the listing (0) or a revisit: queue the next revisit, or end the cycle."""
        if self._unreadable and revisit < len(REVISIT_AFTER):
            step = SweepStep(revisit=revisit + 1, unreadable=tuple(self._unreadable), untracked=self._untracked)
            self._run.command(lambda tx: _enqueue_revisit(tx, step, self._run.job.id))
            self.report()
            return
        owed = len(self._unreadable) + self._untracked
        if owed:
            LOGGER.warning("object_sweep_incomplete unreadable=%d", owed)
        self.report(complete=not owed)


def sweep_pass(run: JobRun, storage: StorageBackend, *, grace: timedelta = lifecycle.DEFAULT_SWEEP_GRACE,
               batch: int = SWEEP_BATCH) -> int:
    """Claim the orphans among at most ``batch`` stored keys after the payload's cursor; how many.

    Each namespace is read with one bounded
    :meth:`~backend.storage.objects.StorageBackend.list_keys` call, so a pass
    holds at most ``batch + 1`` names. Listing and ``stat`` change nothing;
    each claim is its own fenced transaction that checks the references under
    the per-object lock. A key younger than ``grace`` is left alone (a write
    may still adopt it). When keys are left, the next pass is enqueued with
    this pass's last key; the pass that reaches the end lists up to ``batch``
    stale write temporaries per namespace outside any transaction
    (``lifecycle.stale_temporaries``), removes them in one fenced command
    (``lifecycle.remove_temporaries``), so no transaction stays open over the
    directory scan. It then queues a revisit of the cycle's unreadable keys,
    or records ``complete`` in its progress, which ends the sweep cycle. A
    revisit pass examines the payload's keys instead of a listing.
    """
    if grace < timedelta(0):
        raise ValueError("grace must not be negative")
    if batch < 1:
        raise ValueError("batch must be at least 1")
    step = SweepStep.parse(run.payload)
    cutoff = time.time() - grace.total_seconds()
    carry = min(batch, REVISIT_LIMIT)
    if step.revisit:
        sweep = _SweepRun(run, storage, cutoff, carry=carry, untracked=step.untracked)
        for key in step.unreadable:
            sweep.examine(key)
        sweep.end_round(step.revisit)
        return sweep.claimed
    sweep = _SweepRun(run, storage, cutoff, carry=carry, unreadable=step.unreadable, untracked=step.untracked)
    last = step.after
    start = 0 if last is None else SWEEP_NAMESPACES.index(last.namespace)
    for namespace in SWEEP_NAMESPACES[start:]:
        after = last.name if last is not None and namespace == last.namespace else None
        remaining = batch - sweep.examined
        keys = storage.list_keys(namespace, after=after, limit=remaining + 1)
        for key in keys[:remaining]:
            sweep.examine(key)
            last = key
        if len(keys) > remaining and last is not None:
            sweep.resume_after(last)
            return sweep.claimed
    for namespace in SWEEP_NAMESPACES:
        # The scan reads only, so it runs outside any transaction; the bounded
        # removal is fenced like a settle: a run that lost its lease removes nothing.
        run.check()
        names = lifecycle.stale_temporaries(storage, namespace, cutoff, limit=batch)
        if names:
            run.command(lambda tx, namespace=namespace, names=names: lifecycle.remove_temporaries(
                storage, namespace, names, cutoff))
    sweep.end_round(0)
    return sweep.claimed


class ObjectMaintenance:
    """The objects lane of one worker: its handlers and its idle task, bound to one data root."""

    def __init__(self, storage: StorageBackend, root: str, *,
                 schedule_every: timedelta = SCHEDULE_EVERY) -> None:
        self.storage = storage
        self.root = root
        self._schedule_every = schedule_every.total_seconds()
        self._last_schedule: Optional[float] = None
        self._lock = threading.Lock()

    def _check_root(self) -> None:
        reason = root_refusal(self.root)
        if reason is not None:
            raise ObjectsRootRefused(reason)

    def cleanup(self, run: JobRun) -> None:
        """The ``objects.cleanup`` handler."""
        self._check_root()
        cleanup_pass(run, self.storage)

    def sweep(self, run: JobRun) -> None:
        """The ``objects.sweep`` handler."""
        self._check_root()
        sweep_pass(run, self.storage)

    def tick(self, db: Database) -> None:
        """The idle task: :func:`schedule`, at most once per interval, never on a refused root."""
        now = time.monotonic()
        with self._lock:
            if self._last_schedule is not None and now - self._last_schedule < self._schedule_every:
                return
            if root_refusal(self.root) is not None:
                return
            enqueued = db.command(schedule)
            self._last_schedule = now
        if enqueued:
            LOGGER.info("object_maintenance_scheduled kinds=%s", ",".join(enqueued))


def root_storage(root: str) -> Optional[StorageBackend]:
    """The object store of the paired ``root`` (the one this lane uses); None when :func:`root_refusal` refuses it."""
    if root_refusal(root) is not None:
        return None
    return LocalFilesystemStorage(root)


def attach(registry: HandlerRegistry, root: str) -> Optional[ObjectMaintenance]:
    """Register the objects lane on ``registry`` for the paired, leased ``root``; None when refused.

    ``registry`` is the worker's own copy (:meth:`HandlerRegistry.copy`):
    the handlers act on this root only.
    """
    reason = root_refusal(root)
    if reason is not None:
        LOGGER.warning("object_maintenance_disabled reason=%s", reason)
        return None
    maintenance = ObjectMaintenance(LocalFilesystemStorage(root), root)
    registry.register(CLEANUP_KIND, maintenance.cleanup)
    registry.register(SWEEP_KIND, maintenance.sweep)
    registry.add_idle_task(maintenance.tick)
    LOGGER.info("object_maintenance_attached")
    return maintenance
