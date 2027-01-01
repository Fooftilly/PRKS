"""The job worker (``docs/postgresql-architecture.md`` §12.1, §12.2, §11.1; L-J-1 #627).

:class:`Worker` is the loop one worker runs: wait until the process may
claim, then claim and run one job at a time until stopped. Between jobs it
waits for a ``NOTIFY prks_jobs`` (every enqueue sends one at COMMIT), with a
poll as the fallback (sooner after a job a Library in maintenance refused), and on each idle tick it runs the reaper, the idle
tasks of its registry (each lane's periodic enqueue) and, at most once per
interval, enqueues the deduplicated ``jobs.prune`` and ``sessions.prune``. A worker that never
runs out of jobs still ticks between them, at most once per poll interval.

**Start.** The worker claims nothing until its start check says so. The
check first verifies the schema (§4.4: the database applied exactly this
code's schema files): while the database is not migrated or a file is
pending it waits, and a schema newer than the code (or a changed, removed or
out-of-order file) stops it. The ``prks worker`` command (:func:`main`) then
joins the root: while it is missing or has no ``prks-root.json`` (``web``
has not bound it yet) the worker waits and creates nothing there; once it
is bound, the worker takes its **shared** ``root.lock`` for the rest of the
run. Only then does it run ``root_pairing.start_process(…, bump=True)``: while setup is ``unconfigured`` or ``bootstrapping``
it reports :attr:`~backend.domain.identity.root_pairing.StartStatus.SETUP_PENDING`,
and the worker checks again on its poll; once setup is ready the check
reconciles and bumps once, the object maintenance jobs are bound to that
paired root (:func:`backend.domain.objects.jobs.attach`, on the worker's own
copy of the registry), as are ``text.extract``
(:func:`backend.domain.search.text.attach`) and ``derived.rebuild`` with
``search.repair`` (:func:`backend.domain.search.rebuild.attach`), which read
through that lane's storage, and the worker starts claiming. A refusal that is
not retryable (a foreign root, a stale copy, a testing mismatch) stops it
before it claims anything.

**Graceful stop** (SIGTERM or SIGINT, or :meth:`Worker.stop`): the worker
claims no further job; the running job may finish within ``stop_grace``.
Past that deadline its lease is released (the job is ``queued`` again at
once, without spending an attempt) and the worker returns; the handler's
later fenced transactions are refused because the lease is gone.

**Errors.** A database that cannot be reached for a claim, the reaper or the
prune enqueue is logged as a code and retried on the next poll; it never
stops the worker.

A web process holds ``root.lock`` shared, so a worker runs beside it. Only
the moment a web process binds a new root runs under the exclusive lease; a
worker that meets it is refused and its next start (Compose restarts it)
joins.
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import socket
import sys
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import timedelta
from types import FrameType
from typing import Any, Optional, TextIO

import psycopg
from psycopg import sql

from backend.db import tls_check
from backend.db.config import load_database_config
from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseConfigError, DatabaseError, unreachable_reason
from backend.db.migrate import SCHEMA_DIR, MigrationError, verify_schema
from backend.db.role_expiry import LOGIN_HINTS, RoleExpiry, read_role_expiries
from backend.runtime.credential_expiry import CredentialWatch, process_certificates
from backend.domain.dictionaries import load as _dictionaries  # noqa: F401  registers dictionaries.load
from backend.domain.identity import cleanup as identity_cleanup  # importing it registers sessions.prune
from backend.domain.identity import root_pairing
from backend.domain.identity.authorization import privilege_refusals_once, record_privilege_refusal
from backend.domain.identity.errors import RootPairingRefused
from backend.domain.maintenance import jobs as backup_jobs
from backend.domain.objects import jobs as object_jobs
from backend.domain.objects import remote_images as _remote_images  # noqa: F401  registers remote_images.prune
from backend.domain.research import reindex as _research_reindex  # noqa: F401  registers research.reindex_work
from backend.domain.page_labels import materialize as page_labels
from backend.domain.processing import facts as processing_facts
from backend.domain.search import rebuild as search_rebuild
from backend.domain.search import text as search_text
from backend.domain.sources.ledger import DatabaseLedger
from backend.domain.annotations import marked_text
from backend.jobs import queue
from backend.jobs.diagnostics import WorkerStats
from backend.jobs.handlers import REGISTRY, HandlerRegistry
from backend.jobs.prune import PRUNE_KIND  # importing it registers jobs.prune
from backend.jobs.queue import DEFAULT_BACKOFF, DEFAULT_LEASE, Backoff, ClaimedJob
from backend.jobs.runner import MAINTENANCE_DELAY, JobRun, Outcome, run_job
from backend.runtime import outbound, security_events
from backend.storage.errors import StorageRootError
from backend.storage.file_lock import SharedFileLock
from backend.storage.root_binding import acquire_shared_root_lease
from backend.storage.root_marker import read_marker

LOGGER = logging.getLogger("prks.jobs")

LISTEN_APPLICATION_NAME = "prks-worker-listen"

_PRUNE_KINDS = (PRUNE_KIND, identity_cleanup.KIND)

# A listener connect gives up after this many seconds, and a stop waits at
# most _LISTEN_CLOSE_WAIT for the listener thread: a hung connect never holds
# a stop (the thread is a daemon and exits once its connect returns).
LISTEN_CONNECT_TIMEOUT = 10
_LISTEN_CLOSE_WAIT = 2.0
# How often a listening connection checks for a stop between notifications.
# Every stop waits up to this long for the listener, so it bounds how fast a
# worker (and a web process with an embedded worker) shuts down. An idle
# check is one socket wait, so a short interval costs nothing measurable.
_LISTEN_STOP_CHECK_SECONDS = 0.1

# The start check: True once the process may claim, False while setup is
# pending; raises StartRefused when the process must not run yet (retryable)
# or at all.
StartCheck = Callable[[], bool]

# Schema states a later ``migrate`` resolves: the worker waits for them.
_SCHEMA_WAIT = frozenset({"not_migrated", "pending", "database_unavailable"})


class StartRefused(Exception):
    """The start check refused; ``reason`` is stable, ``message`` fixed text."""

    def __init__(self, reason: str, message: str, *, retryable: bool) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message
        self.retryable = retryable

_COUNTER = {
    Outcome.SUCCEEDED: "succeeded",
    Outcome.RETRYING: "retried",
    Outcome.RELEASED: "released",
    Outcome.CANCELLED: "cancelled",
    Outcome.FAILED: "failed",
    Outcome.LOST: "lost",
}


@dataclass(frozen=True)
class WorkerSettings:
    lease: timedelta = DEFAULT_LEASE
    poll: timedelta = timedelta(seconds=5)  # the fallback when no NOTIFY arrives
    stop_grace: timedelta = timedelta(seconds=30)
    prune_every: timedelta = timedelta(hours=1)
    backoff: Backoff = DEFAULT_BACKOFF

    def __post_init__(self) -> None:
        for name in ("lease", "poll", "prune_every"):
            if getattr(self, name) <= timedelta(0):
                raise ValueError(f"{name} must be positive")
        if self.stop_grace < timedelta(0):
            raise ValueError("stop_grace must not be negative")


def default_worker_name() -> str:
    """``host:pid``; recorded as ``locked_by`` (no path, no user name)."""
    return f"{socket.gethostname()[:100]}:{os.getpid()}"


class _Listener:
    """``LISTEN prks_jobs`` on a dedicated connection; sets ``wake`` on each notification.

    A pooled connection can be recycled, so the listener owns its own. When
    the connection fails it reconnects on the next poll; meanwhile the
    worker's poll fallback keeps claiming.
    """

    def __init__(self, conninfo: str, wake: threading.Event, *, retry: float) -> None:
        self._conninfo = conninfo
        self._wake = wake
        self._retry = retry
        self._closing = threading.Event()
        self.listening = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="prks-job-listen", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._closing.set()
        self._thread.join(_LISTEN_CLOSE_WAIT)

    def _connect(self) -> psycopg.Connection[Any]:
        return tls_check.connect(
            self._conninfo,
            autocommit=True,
            application_name=LISTEN_APPLICATION_NAME,
            connect_timeout=LISTEN_CONNECT_TIMEOUT,
        )

    def _loop(self) -> None:
        tls_failures: set[str] = set()  # one event per outage, not per retry
        while not self._closing.is_set():
            try:
                with tls_check.tls_failures_once(tls_failures):
                    conn = self._connect()
                tls_failures.clear()
                with conn:
                    conn.execute(sql.SQL("LISTEN {}").format(sql.Identifier(queue.NOTIFY_CHANNEL)))
                    self.listening.set()
                    # A notification sent while the worker was not listening
                    # is covered by the claim that follows any wake.
                    self._wake.set()
                    while not self._closing.is_set():
                        for _ in conn.notifies(timeout=_LISTEN_STOP_CHECK_SECONDS, stop_after=1):
                            self._wake.set()
            except psycopg.Error as exc:
                LOGGER.warning("job_listen_failed error=%s", type(exc).__name__)
            self.listening.clear()
            self._closing.wait(self._retry)


class Worker:
    """Claims and runs jobs, one at a time, until stopped."""

    def __init__(
        self,
        db: Database,
        *,
        name: Optional[str] = None,
        registry: HandlerRegistry = REGISTRY,
        settings: WorkerSettings = WorkerSettings(),
        start_check: Optional[StartCheck] = None,
        stats: Optional[WorkerStats] = None,
    ) -> None:
        self.db = db
        self.name = name or default_worker_name()
        self.registry = registry
        self.settings = settings
        self.stats = stats or WorkerStats()
        self._start_check = start_check
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._job_done = threading.Event()
        # Shared by stop() and the job thread's decision to begin, so a job
        # either begins before the stop (and gets the grace period) or never.
        # Never taken in a signal handler (see SignalStop).
        self._begin_lock = threading.Lock()
        # Monotonic time by which every job that a maintenance refusal gave back is due.
        self._given_back_due: Optional[float] = None
        self._last_prune: Optional[float] = None
        self._last_tick: Optional[float] = None
        self.started = threading.Event()  # the start check passed; the worker claims
        self.idle = threading.Event()  # set while it waits for a NOTIFY or the poll
        # Why the start check is still waiting (a stable reason code), for diagnostics.
        self.waiting_for: Optional[str] = None

    def stop(self) -> None:
        """Claim nothing more; the running job may finish within ``stop_grace``."""
        with self._begin_lock:
            self._stop.set()
        self._wake.set()
        self._job_done.set()

    @property
    def stopping(self) -> bool:
        return self._stop.is_set()

    def run(self) -> None:
        """Run until :meth:`stop`; raises :class:`StartRefused` when the start check refuses."""
        poll = self.settings.poll.total_seconds()
        listener = _Listener(self.db.config.conninfo, self._wake, retry=poll)
        listener.start()
        try:
            if not self._wait_until_started():
                return
            self.started.set()
            # One idle pass before the first claim, so startup recovery (an
            # expired restore's flag, stale staging) never waits behind a job.
            self._idle_tick()
            # The listener sets wake once it listens (a NOTIFY after that is not
            # missed); a stop sets it too, so an unreachable listener can't hold it.
            self._wake.wait(poll)
            while not self._stop.is_set():
                self._wake.clear()
                job = self._claim()
                if job is not None:
                    self._run(job)
                    if self._last_tick is None or time.monotonic() - self._last_tick >= poll:
                        self._idle_tick()  # a busy worker still reaps and schedules
                    continue
                self._idle_tick()
                wait = poll
                if self._given_back_due is not None:
                    # No NOTIFY announces a job that becomes claimable again.
                    wait = min(poll, self._given_back_due - time.monotonic())
                    if wait <= 0:
                        self._given_back_due = None
                        continue
                self.idle.set()
                self._wake.wait(wait)
                self.idle.clear()
        finally:
            listener.close()

    # -- steps --------------------------------------------------------------------

    def _wait_until_started(self) -> bool:
        poll = self.settings.poll.total_seconds()
        waiting_for: Optional[str] = None
        hinted: Optional[str] = None
        refusals: set[tuple[Optional[str], Optional[str]]] = set()
        tls_failures: set[str] = set()
        while not self._stop.is_set():
            if self._start_check is None:
                return True
            hint = None
            before, tls_before = set(refusals), set(tls_failures)
            try:
                with privilege_refusals_once(refusals), tls_check.tls_failures_once(tls_failures):
                    started = self._start_check()
                if started:
                    self.waiting_for = None
                    return True
                reason = "setup_pending"
            except StartRefused as exc:
                if not exc.retryable:
                    raise
                reason = exc.reason
                hint = exc.message if exc.message in LOGIN_HINTS else None
            if reason != waiting_for:  # once per reason, not on every poll
                LOGGER.warning("worker_waiting reason=%s", reason)
                waiting_for = reason
                self.waiting_for = reason
                refusals -= before  # a new wait keeps only what this poll recorded
                tls_failures -= tls_before
            if hint != hinted:  # a login the server may have refused, once until the wait changes
                if hint is not None:
                    LOGGER.warning("worker_waiting %s", hint)
                hinted = hint
            self._stop.wait(poll)
        return False

    def _claim(self) -> Optional[ClaimedJob]:
        try:
            job = queue.claim(self.db, self.name, lease=self.settings.lease)
        except DatabaseError as exc:
            self._error("claim", exc)
            return None
        if job is not None:
            self.stats.add("claimed")
        return job

    def _run(self, job: ClaimedJob) -> None:
        """Run ``job`` on its own thread so a stop can give it a deadline."""
        self._job_done.clear()
        finished = threading.Event()
        started = threading.Event()
        skipped = threading.Event()
        runs: list[JobRun] = []

        def begin(run: JobRun) -> None:
            runs.append(run)
            started.set()

        def body() -> None:
            try:
                with self._begin_lock:
                    if self._stop.is_set():
                        # Stopped before the job began (while it was being
                        # claimed or started): it is given back unstarted.
                        skipped.set()
                        return
                outcome = run_job(
                    self.db, job, registry=self.registry, lease=self.settings.lease,
                    backoff=self.settings.backoff, on_start=begin,
                )
                self.stats.add(_COUNTER[outcome])
                if outcome is Outcome.RELEASED:
                    self._given_back_due = time.monotonic() + MAINTENANCE_DELAY.total_seconds()
            except DatabaseError as exc:  # the outcome could not be recorded; the lease expires
                self._error("record", exc, job)
            finally:
                started.set()
                finished.set()
                self._job_done.set()

        thread = threading.Thread(target=body, name="prks-job", daemon=True)
        thread.start()
        self._job_done.wait()
        # Stopping (or done): a job that began gets its grace period. One that
        # never began finishes at once and is given back unstarted.
        if finished.wait(self.settings.stop_grace.total_seconds()):
            thread.join()
            if skipped.is_set():
                self._release(job)
            return
        started.wait()  # set before the handler runs, so promptly
        # Abandoned whether or not the release is recorded: its heartbeat
        # stops and its fenced transactions are refused from now on, so a
        # lease the release could not clear simply expires.
        for run in runs:
            run.mark_lost()
        self._release(job)

    def _release(self, job: ClaimedJob) -> None:
        with security_events.acting_for(job.created_by, job.library_id):
            self._release_claim(job)

    def _release_claim(self, job: ClaimedJob) -> None:
        try:
            state = queue.release(self.db, job)
        except DatabaseError as exc:
            # The handler may hold the row in its own transaction; the lease
            # then simply expires and the job is reclaimed.
            self._error("release", exc, job)
            return
        if state is not None:
            self.stats.add("released")
        LOGGER.warning(
            "job_released job_id=%s kind=%s state=%s",
            job.id, job.kind, state.value if state is not None else "lost",
        )

    def _idle_tick(self) -> None:
        self._last_tick = time.monotonic()
        try:
            reaped = queue.reap(self.db)
        except DatabaseError as exc:
            self._error("reap", exc)
        else:
            if reaped:
                self.stats.add("reaped", reaped)
                LOGGER.warning("jobs_reaped count=%s", reaped)
        for task in self.registry.idle_tasks():
            try:
                task(self.db)
            except DatabaseError as exc:
                self._error("idle_task", exc)
        now = time.monotonic()
        every = self.settings.prune_every.total_seconds()
        if self._last_prune is not None and now - self._last_prune < every:
            return
        kinds = [kind for kind in _PRUNE_KINDS if self.registry.get(kind) is not None]
        if not kinds:
            return

        def enqueue(tx: Transaction) -> None:
            for kind in kinds:
                queue.enqueue(tx, kind, dedupe_key=kind, singleton_key=kind, priority=-10)

        try:
            self.db.command(enqueue)
        except DatabaseError as exc:
            self._error("prune_enqueue", exc)
            return
        self._last_prune = now

    def _error(self, step: str, exc: DatabaseError, job: Optional[ClaimedJob] = None) -> None:
        self.stats.add("errors")
        if job is None:
            LOGGER.warning("worker_error step=%s error=%s", step, queue.error_code(exc))
        else:
            with security_events.acting_for(job.created_by, job.library_id):
                LOGGER.warning("worker_error step=%s job_id=%s kind=%s error=%s",
                               step, job.id, job.kind, queue.error_code(exc))
        # run_job records a handler's own refusals; these are the worker's steps.
        record_privilege_refusal(exc, None if job is None else job.created_by, None if job is None else job.library_id)


# --- prks worker ----------------------------------------------------------------------

EXIT_OK = 0
EXIT_REFUSED = 1
EXIT_USAGE = 2

DatabaseFactory = Callable[[Mapping[str, str]], Database]


def open_worker_database(environ: Mapping[str, str]) -> Database:
    return Database(load_database_config(environ, role="worker"))


def _check_schema(db: Database, schema_dir: str) -> tuple[RoleExpiry, ...]:
    try:
        return verify_schema(db.config.conninfo, directory=schema_dir)
    except MigrationError as exc:
        record_privilege_refusal(exc, None, None)
        raise StartRefused(exc.reason, exc.message, retryable=exc.reason in _SCHEMA_WAIT) from None


def schema_start_check(db: Database, *, schema_dir: str = SCHEMA_DIR) -> StartCheck:
    """§4.4 alone, for the worker embedded in ``web``.

    The web process ran the §11.1 pairing check and bump itself before it
    opened the root (it holds that root for its lifetime), so its worker
    only waits for the schema this code expects, and never bumps again.
    """

    def check() -> bool:
        _check_schema(db, schema_dir)
        return True

    return check


def root_start_check(
    db: Database,
    *,
    root: JoinedRoot,
    testing: bool,
    schema_dir: str = SCHEMA_DIR,
) -> StartCheck:
    """§4.4 and §11.1 for a worker: the schema check, then the pairing check and bump.

    Waits while the schema is not migrated yet, the root is not bound yet or
    setup is pending; the pairing is never checked or bumped against a
    schema this code does not match.
    """

    def check() -> bool:
        _check_schema(db, schema_dir)
        lease = root.lease()
        try:
            started = root_pairing.start_process(db, root=root.path, lease=lease, testing=testing, bump=True)
        except RootPairingRefused as exc:
            raise StartRefused(exc.reason, exc.message, retryable=exc.retryable) from None
        return started.status is root_pairing.StartStatus.READY

    return check


def _attaching_objects(check: StartCheck, registry: HandlerRegistry, root: JoinedRoot,
                       attach_security_log: Callable[[str], object] = lambda root: None) -> StartCheck:
    """``check``, then (once, before the first claim) the lanes that read the paired root.

    The objects lane (cleanup and sweep), and ``text.extract``,
    ``annotations.read_text``, ``derived.rebuild`` and ``search.repair``, which read the managed PDFs
    through the objects lane's storage (none is attached when the root is
    refused).
    """
    attached = False

    def start() -> bool:
        nonlocal attached
        if not check():
            return False
        if not attached:
            # The start check paired the root with this database: its security log is this worker's.
            attach_security_log(root.path)
            maintenance = object_jobs.attach(registry, root.path)
            if maintenance is not None:
                search_text.attach(registry, maintenance.storage)
                marked_text.attach(registry, maintenance.storage)
                search_rebuild.attach(registry, maintenance.storage)
                page_labels.attach(registry, maintenance.storage)
                processing_facts.attach(registry, maintenance.storage)
                backup_jobs.attach(registry, maintenance.storage, root.path)
            attached = True
        return True

    return start


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="prks worker", description="Run the PRKS job worker.")
    parser.add_argument("--root", required=True, help="the bound PRKS data root")
    parser.add_argument("--testing", action="store_true", help="a disposable testing instance")
    return parser


class SignalStop:
    """SIGTERM/SIGINT handlers that only record the request.

    A handler runs on the main thread between bytecodes, and every Event
    :meth:`Worker.stop` sets takes a plain internal lock that the
    interrupted main thread may hold (inside its own ``wait`` or ``set``),
    so a handler that called ``stop()`` could block forever on its own
    thread's lock. :func:`run_with_signals` turns the request into
    ``stop()`` as ordinary code.
    """

    SIGNALS = (signal.SIGTERM, signal.SIGINT)

    def __init__(self) -> None:
        self.requested: list[int] = []  # list.append takes no Python-level lock
        self._previous: dict[int, Any] = {}

    def install(self) -> None:
        for sig in self.SIGNALS:
            self._previous[sig] = signal.signal(sig, self._handle)

    def restore(self) -> None:
        for sig, previous in self._previous.items():
            signal.signal(sig, previous)
        self._previous.clear()

    def _handle(self, signum: int, _frame: Optional[FrameType]) -> None:
        self.requested.append(signum)


def run_with_signals(worker: Worker, *, check_every: float = 0.1) -> None:
    """Run ``worker`` on its own thread until it stops; must be called on the main thread.

    SIGTERM or SIGINT stops it gracefully. Raises what ``worker.run()``
    raised (a :class:`StartRefused`).
    """
    signals = SignalStop()
    errors: list[BaseException] = []

    def body() -> None:
        try:
            worker.run()
        except BaseException as exc:  # handed to the main thread below
            errors.append(exc)

    thread = threading.Thread(target=body, name="prks-worker")
    signals.install()
    try:
        thread.start()
        while thread.is_alive():
            if signals.requested and not worker.stopping:
                worker.stop()
            thread.join(check_every)
    finally:
        signals.restore()
    if errors:
        raise errors[0]


_ROOT_WAIT = {"root_missing", "root_unbound"}


class JoinedRoot:
    """The data root a worker joins, and its shared lease once the root is bound.

    The web process binds a new root (it creates ``prks-root.json``); a
    worker only joins one. Until the marker is there, :meth:`lease` refuses
    retryably and creates nothing in the directory, so a worker started
    before ``web`` waits, and one given a mistyped root waits with a
    visible reason without touching it. The start check re-reads the marker
    under the lease.
    """

    def __init__(self, path: str) -> None:
        self.path = path
        self._lease: Optional[SharedFileLock] = None

    def lease(self) -> SharedFileLock:
        if self._lease is None:
            reason = self._unbound_reason()
            if reason is not None:
                raise StartRefused(
                    reason, f"The data root cannot be used ({reason}).", retryable=reason in _ROOT_WAIT
                )
            try:
                self._lease = acquire_shared_root_lease(self.path)
            except StorageRootError as exc:
                raise StartRefused(
                    exc.reason, f"The data root cannot be used ({exc.reason}).", retryable=False
                ) from None
        return self._lease

    def release(self) -> None:
        if self._lease is not None:
            self._lease.release()
            self._lease = None

    def _unbound_reason(self) -> Optional[str]:
        if not os.path.isdir(self.path):
            return "root_missing"
        try:
            marker = read_marker(self.path)
        except StorageRootError as exc:
            return exc.reason
        return "root_unbound" if marker is None else None


def main(
    argv: Optional[Sequence[str]] = None,
    *,
    environ: Optional[Mapping[str, str]] = None,
    stderr: Optional[TextIO] = None,
    open_database: Optional[DatabaseFactory] = None,
    settings: WorkerSettings = WorkerSettings(),
    registry: HandlerRegistry = REGISTRY,
    run_worker: Callable[[Worker], None] = run_with_signals,
    schema_dir: str = SCHEMA_DIR,
    attach_security_log: Callable[[str], object] = lambda root: None,
) -> int:
    """``prks worker --root ROOT [--testing]``; returns the exit code.

    Output is fixed text: no connection string, path or driver message.
    """
    env = os.environ if environ is None else environ
    err = stderr or sys.stderr
    try:
        args = _parser().parse_args(list(sys.argv[1:] if argv is None else argv))
    except SystemExit as exc:
        return EXIT_USAGE if exc.code else EXIT_OK
    root = JoinedRoot(os.path.realpath(os.path.abspath(args.root)))
    # This worker's handlers: the process-wide ones, plus the objects lane's
    # once the start check has paired the root they act on.
    worker_registry = registry.copy()
    try:
        db = (open_database or open_worker_database)(env)
    except DatabaseConfigError as exc:
        print(f"prks worker: {exc.message}", file=err)
        return EXIT_USAGE
    except DatabaseError as exc:
        print(f"prks worker: {unreachable_reason(exc)}", file=err)
        return EXIT_REFUSED
    try:
        with db:
            outbound.use_ledger(DatabaseLedger(db))
            worker = Worker(
                db,
                registry=worker_registry,
                settings=settings,
                start_check=_attaching_objects(
                    root_start_check(db, root=root, testing=bool(args.testing), schema_dir=schema_dir),
                    worker_registry, root, attach_security_log,
                ),
            )
            LOGGER.info("worker_starting name=%s", worker.name)
            watch = CredentialWatch(lambda: db.query(read_role_expiries), process_certificates(env, serves_https=False))
            # The pool signed in, so the deadline is readable before the schema is.
            watch.report()
            watch.start()
            try:
                run_worker(worker)
            finally:
                watch.stop()
    except StartRefused as exc:
        print(f"prks worker: {exc.message}", file=err)
        return EXIT_REFUSED
    finally:
        root.release()
    LOGGER.info("worker_stopped")
    return EXIT_OK
