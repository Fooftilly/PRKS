"""The job worker: wakeups, idle tick, graceful stop and the §11.1 start (L-J-1 #627, PR 2/3)."""

from __future__ import annotations

import contextlib
import io
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from datetime import timedelta
from types import SimpleNamespace
from typing import Any, Optional
from unittest import mock
from unittest.mock import patch

import psycopg
from psycopg import sql

from backend.db import tls_check
from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseUnavailableError
from backend.db.migrate import SCHEMA_DIR, migrate
from backend.db.role_expiry import LOGIN_REFUSED
from backend.domain.identity import root_pairing
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.jobs import diagnostics, prune, queue
from backend.jobs import worker as worker_module
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import MAINTENANCE_DELAY, JobRun, run_job
from backend.jobs.worker import EXIT_OK, EXIT_REFUSED, Worker, WorkerSettings, main
from backend.storage import root_binding, root_marker
from backend.storage.config import StorageConfig
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey
from tests.pg.jobs_fixtures import LEASE, JobsTestCase
from tests.pg.harness import fixture_rows, owner_execute
from tests.pg.test_root_pairing import Crash, RootPairingTestCase, crash_at
from tests.narrowing import require

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
INSERT_EFFECT = "INSERT INTO prks.instance_effects (note) VALUES (%s)"
WAIT = 30.0  # an upper bound for something that happens promptly; never slept


def wait_until(predicate: Any, what: str, timeout: float = WAIT) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.01)


class WorkerTestCase(JobsTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.owner_sql("CREATE TABLE prks.instance_effects (note text NOT NULL); "
                       "GRANT SELECT, INSERT, DELETE ON prks.instance_effects TO prks_runtime")

    def effects(self) -> list[str]:
        return [row["note"] for row in self.run_sql("SELECT note FROM prks.instance_effects ORDER BY note")]

    def start_worker(self, registry: Optional[HandlerRegistry] = None, **settings: Any) -> Worker:
        settings.setdefault("lease", LEASE)
        settings.setdefault("poll", timedelta(milliseconds=50))
        worker = Worker(
            self.db, name="worker", registry=registry or self.registry, settings=WorkerSettings(**settings)
        )
        thread, _result, error = self.in_thread(worker.run)

        def stop() -> None:
            worker.stop()
            thread.join(WAIT)
            self.assertEqual(error, [])

        self.addCleanup(stop)
        self.assertTrue(worker.started.wait(WAIT))
        self.worker_thread = thread
        return worker

    def stop_worker(self, worker: Worker) -> None:
        worker.stop()
        self.worker_thread.join(WAIT)
        self.assertFalse(self.worker_thread.is_alive())

    def blocking_handler(self, kind: str = "test.instance") -> tuple[threading.Event, threading.Event]:
        """A handler that waits for ``go`` and then writes one fenced effect."""
        inside, go = threading.Event(), threading.Event()

        def handler(run: JobRun) -> None:
            inside.set()
            go.wait(WAIT)
            run.command(lambda tx: tx.execute(INSERT_EFFECT, ("done",)))

        self.registry.register(kind, handler)
        return inside, go


class WakeupTests(WorkerTestCase):
    def test_a_notify_wakes_an_idle_worker_without_waiting_for_the_poll(self) -> None:
        ran = threading.Event()
        self.registry.register("test.instance", lambda _run: ran.set())
        worker = self.start_worker(poll=timedelta(hours=1))
        self.assertTrue(worker.idle.wait(WAIT))
        self.enqueue_instance()  # NOTIFY at commit
        self.assertTrue(ran.wait(WAIT))  # an hour-long poll never fired
        wait_until(lambda: worker.stats.snapshot()["succeeded"] == 1, "the success to be counted")

    def test_the_poll_claims_a_job_whose_notify_was_missed(self) -> None:
        ran = threading.Event()
        self.registry.register("test.instance", lambda _run: ran.set())
        worker = self.start_worker()
        self.assertTrue(worker.idle.wait(WAIT))
        # Inserted without NOTIFY, as if the notification had been lost.
        self.run_sql("INSERT INTO prks.jobs (kind) VALUES ('test.instance')")
        self.assertTrue(ran.wait(WAIT))

    def test_a_job_refused_by_a_library_in_maintenance_does_not_wait_out_the_poll(self) -> None:
        ran = threading.Event()
        refusals = [AccessRefused(Refusal.MAINTENANCE)]

        def handler(_run: JobRun) -> None:
            if refusals:
                raise refusals.pop()
            ran.set()

        self.registry.register("test.instance", handler)
        worker = self.start_worker(poll=timedelta(hours=1))
        self.assertTrue(worker.idle.wait(WAIT))
        self.enqueue_instance()
        self.assertTrue(ran.wait(WAIT))
        wait_until(lambda: worker.stats.snapshot()["succeeded"] == 1, "the success to be counted")
        self.assertEqual(worker.stats.snapshot()["released"], 1)

    def test_a_notification_before_the_refused_job_is_due_does_not_send_it_back_to_the_poll(self) -> None:
        ran, refused = threading.Event(), threading.Event()

        def handler(_run: JobRun) -> None:
            if not refused.is_set():
                refused.set()
                raise AccessRefused(Refusal.MAINTENANCE)
            ran.set()

        self.registry.register("test.instance", handler)
        worker = self.start_worker(poll=timedelta(hours=1))
        self.assertTrue(worker.idle.wait(WAIT))
        self.enqueue_instance()
        wait_until(lambda: worker.stats.snapshot()["released"] == 1 and worker.idle.is_set(),
                   "the worker to wait for the refused job")
        self.run_sql("SELECT pg_notify('prks_jobs', '')")
        self.assertTrue(ran.wait(WAIT))

    def test_idle_work_that_outlasts_the_delay_of_a_refused_job_is_followed_by_a_claim(self) -> None:
        ran, refused = threading.Event(), threading.Event()

        def handler(_run: JobRun) -> None:
            if not refused.is_set():
                refused.set()
                raise AccessRefused(Refusal.MAINTENANCE)
            ran.set()

        self.registry.register("test.instance", handler)
        worker = self.start_worker(poll=timedelta(hours=1))
        self.assertTrue(worker.idle.wait(WAIT))
        idle_tick = worker._idle_tick

        def slow_idle_tick() -> None:
            idle_tick()
            if worker.stats.snapshot()["released"] and not ran.is_set():
                time.sleep(MAINTENANCE_DELAY.total_seconds() + 0.1)

        with mock.patch.object(worker, "_idle_tick", slow_idle_tick):
            self.enqueue_instance()
            self.assertTrue(ran.wait(WAIT))

    def test_jobs_run_one_after_another_and_are_counted(self) -> None:
        def fail(_run: JobRun) -> None:
            raise ValueError("boom")

        self.registry.register("test.ok", lambda _run: None)
        self.registry.register("test.fail", fail)
        for _ in range(3):
            self.enqueue_instance(kind="test.ok")
        failing = self.enqueue_instance(kind="test.fail", max_attempts=1)
        worker = self.start_worker()
        wait_until(lambda: self.state(failing) == "failed", "the failing job")  # type: ignore[arg-type]
        # The worker counts an outcome after it commits the job's state.
        wait_until(lambda: worker.stats.snapshot()["succeeded"] == 3, "three successes")
        wait_until(lambda: worker.stats.snapshot()["failed"] == 1, "the failure to be counted")
        stats = worker.stats.snapshot()
        self.assertEqual((stats["claimed"], stats["failed"], stats["lost"]), (4, 1, 0))

    def test_an_unreachable_database_is_counted_and_retried_not_fatal(self) -> None:
        ran = threading.Event()
        self.registry.register("test.instance", lambda _run: ran.set())
        real = queue.claim
        calls = {"n": 0}

        def flaky(*args: Any, **kwargs: Any) -> Any:
            calls["n"] += 1
            if calls["n"] <= 2:
                raise DatabaseUnavailableError()
            return real(*args, **kwargs)

        self.enqueue_instance()
        with patch.object(queue, "claim", flaky):
            worker = self.start_worker()
            self.assertTrue(ran.wait(WAIT))
        self.assertEqual(worker.stats.snapshot()["errors"], 2)


class IdleTickTests(WorkerTestCase):
    def test_the_idle_tick_reaps_exhausted_runs(self) -> None:
        crashed = self.enqueue_instance(kind="test.crash", singleton_key="k", max_attempts=1)
        job = self.claim("dead")
        assert job is not None and crashed is not None
        self.expire(crashed)
        worker = self.start_worker()
        wait_until(lambda: self.state(crashed) == "failed", "the reaper")
        self.assertEqual(self.row(crashed)["last_error"], "lease_expired")
        self.assertEqual(worker.stats.snapshot()["reaped"], 1)

    def test_a_privilege_refusal_in_a_worker_step_is_one_control_refusal(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event

        self.owner_sql("REVOKE SELECT ON prks.instance_effects FROM prks_runtime")
        def read_effects(db: Database) -> None:
            db.query(lambda tx: tx.execute("SELECT note FROM prks.instance_effects").fetchall())

        self.registry.add_idle_task(read_effects)
        worker = Worker(self.db, name="worker", registry=self.registry, settings=WorkerSettings(lease=LEASE))
        with mock.patch.object(security_events, "record", wraps=security_events.record) as record:
            worker._idle_tick()
        self.assertEqual([(call.args[0], call.kwargs) for call in record.call_args_list],
                         [(Event.CONTROL_REFUSED, {"reason": "database_privilege", "actor": None, "library": None})])
        self.assertEqual(worker.stats.snapshot()["errors"], 1)

    def test_the_idle_tasks_run_once_before_the_first_claim(self) -> None:
        order: list[str] = []
        inside, go = self.blocking_handler()
        self.registry.add_idle_task(lambda _db: order.append("idle"))
        self.enqueue_instance()
        self.start_worker(poll=timedelta(hours=1))
        self.assertTrue(inside.wait(WAIT))
        order.append("job")
        go.set()
        self.assertEqual(order[:2], ["idle", "job"], "startup recovery waited behind the first job")

    def test_prune_is_enqueued_once_per_interval_by_any_number_of_idle_ticks(self) -> None:
        from backend.domain.identity import cleanup

        self.registry.register(prune.PRUNE_KIND, prune.prune_jobs)
        self.registry.register(cleanup.KIND, cleanup.prune_identity)
        kinds = [prune.PRUNE_KIND, cleanup.KIND]
        worker = self.start_worker()
        wait_until(
            lambda: self.run_sql(
                "SELECT count(*) AS n FROM prks.jobs WHERE kind = ANY(%s) AND state = 'succeeded'", (kinds,),
            )[0]["n"] == 2,
            "one run of each prune",
        )
        ticks = 0
        while ticks < 5:  # several more idle ticks
            worker.idle.clear()
            self.assertTrue(worker.idle.wait(WAIT))
            ticks += 1
        rows = self.run_sql("SELECT kind, state FROM prks.jobs ORDER BY kind")
        self.assertEqual([(row["kind"], row["state"]) for row in rows],
                         [(prune.PRUNE_KIND, "succeeded"), (cleanup.KIND, "succeeded")])

    def test_a_worker_that_never_runs_out_of_jobs_still_ticks_between_them(self) -> None:
        ticks: list[float] = []

        def busy(run: JobRun) -> None:
            run.command(lambda tx: queue.enqueue(tx, "test.busy"))  # the queue never empties

        self.registry.register("test.busy", busy)
        self.registry.add_idle_task(lambda db: ticks.append(time.monotonic()))
        self.enqueue_instance(kind="test.busy")
        # A poll much longer than one job, so ticking after every job would show.
        worker = self.start_worker(poll=timedelta(milliseconds=300))
        # The first tick is the startup pass before the first claim; the rest are between jobs.
        wait_until(lambda: len(ticks) >= 4, "idle tasks between jobs")
        self.assertFalse(worker.idle.is_set(), "the worker never went idle")
        between = len(ticks) - 1
        self.assertGreater(worker.stats.snapshot()["claimed"], between, "at most one tick per poll interval")

    def test_a_worker_without_the_prune_handler_enqueues_no_prune(self) -> None:
        worker = self.start_worker()
        self.assertTrue(worker.idle.wait(WAIT))
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.jobs")[0]["n"], 0)


class PruneTests(WorkerTestCase):
    def finished(self, state: str, days: float) -> Any:
        rows = self.run_sql(
            "INSERT INTO prks.jobs (kind, state, attempts, finished_at) "
            "VALUES ('test.old', %s, 1, CASE WHEN %s THEN now() - make_interval(secs => %s) END) RETURNING id",
            (state, state in ("succeeded", "failed", "cancelled"), days * 86400),
        )
        return rows[0]["id"]

    def test_prune_deletes_old_succeeded_and_cancelled_jobs_only_in_batches(self) -> None:
        old = [self.finished("succeeded", 8) for _ in range(5)] + [self.finished("cancelled", 30)]
        kept = [
            self.finished("succeeded", 6),
            self.finished("cancelled", 1),
            self.finished("failed", 30),
            self.finished("queued", 30),
        ]
        registry = HandlerRegistry()
        registry.register(prune.PRUNE_KIND, prune.prune_jobs)
        job_id = self.enqueue_instance(kind=prune.PRUNE_KIND, priority=10)
        job = self.claim()
        assert job is not None and job.id == job_id
        with patch.object(prune, "BATCH", 2):
            self.assertIs(run_job(self.db, job, registry=registry, lease=LEASE).value, "succeeded")
        remaining = {row["id"] for row in self.run_sql("SELECT id FROM prks.jobs")}
        self.assertEqual(remaining & set(old), set())
        self.assertEqual(remaining, set(kept) | {job_id})
        self.assertEqual(self.row(job_id)["progress"], {"deleted": 6})  # type: ignore[arg-type]

    def test_a_job_handler_postgresql_refuses_for_privilege_is_one_control_refusal(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event

        self.finished("succeeded", 8)
        self.owner_sql("REVOKE DELETE ON prks.jobs FROM prks_runtime")
        registry = HandlerRegistry()
        registry.register(prune.PRUNE_KIND, prune.prune_jobs)
        job_id = self.enqueue_instance(kind=prune.PRUNE_KIND, priority=10)
        job = self.claim()
        assert job is not None and job.id == job_id
        worker = Worker(self.db, name="worker", registry=registry, settings=WorkerSettings(lease=LEASE))
        with patch.object(security_events, "record", wraps=security_events.record) as record:
            worker._run(job)
        self.assertEqual([(call.args[0], call.kwargs) for call in record.call_args_list],
                         [(Event.CONTROL_REFUSED, {"reason": "database_privilege", "actor": None, "library": None})])
        self.assertEqual(self.row(job.id)["last_error"], "DATABASE_ERROR")


    def test_a_refused_outcome_or_release_names_the_job_account_and_library(self) -> None:
        import dataclasses

        from backend.db.errors import DatabaseError
        from backend.runtime import security_events
        from backend.runtime.security_events import Event

        class Refused(Exception):
            sqlstate = "42501"

        def refused(*args: Any, **kwargs: Any) -> Any:
            raise DatabaseError("DATABASE_ERROR", "refused", http_status=500) from Refused()

        self.enqueue_instance(kind="test.instance")
        claimed = self.claim()
        assert claimed is not None
        job = dataclasses.replace(claimed, created_by="U-OWNER", library_id="LIB-ONE")
        worker = Worker(self.db, name="worker", registry=self.registry, settings=WorkerSettings(lease=LEASE))
        for step, patched in (("outcome", patch.object(worker_module, "run_job", refused)),
                              ("release", patch.object(queue, "release", refused))):
            with self.subTest(step=step):
                with patched, patch.object(security_events, "record") as record, \
                        self.assertLogs(worker_module.LOGGER, "WARNING"):
                    if step == "outcome":
                        worker._run(job)
                    else:
                        worker._release(job)
                self.assertEqual([(call.args[0], call.kwargs) for call in record.call_args_list],
                                 [(Event.CONTROL_REFUSED,
                                   {"reason": "database_privilege", "actor": "U-OWNER", "library": "LIB-ONE"})])

    def test_a_job_run_names_its_account_and_library_on_every_operational_line(self) -> None:
        import dataclasses
        import json
        import logging

        from backend.runtime import log_config, security_events

        lines: list[str] = []

        class Lines(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                lines.append(self.format(record))

        handler = Lines()
        handler.setFormatter(log_config.OperationalFormatter())
        logger = logging.getLogger("prks.jobs")
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        self.addCleanup(logger.setLevel, logger.level)
        logger.setLevel(logging.INFO)
        beat = threading.Event()

        def handler_fn(run: JobRun) -> None:
            logging.getLogger("prks.jobs").warning("probe_in_handler")
            self.assertTrue(beat.wait(WAIT))

        def failed_beat(run: JobRun, progress: Any = None) -> None:
            beat.set()
            raise RuntimeError("beat")

        registry = HandlerRegistry()
        registry.register("test.instance", handler_fn)
        self.enqueue_instance(kind="test.instance")
        claimed = self.claim()
        assert claimed is not None
        job = dataclasses.replace(claimed, created_by="U-OWNER", library_id="LIB-ONE")
        with patch.object(JobRun, "heartbeat", failed_beat):
            outcome = run_job(self.db, job, registry=registry, lease=LEASE, heartbeat_every=timedelta(milliseconds=10))
        self.assertIs(outcome.value, "succeeded")
        messages = {json.loads(line)["message"].split(" ", 1)[0]: json.loads(line) for line in lines}
        for message in ("probe_in_handler", "job_heartbeat_failed", "job_succeeded"):
            with self.subTest(message=message):
                self.assertEqual((messages[message]["actor"], messages[message]["library"]), ("U-OWNER", "LIB-ONE"))
        self.assertNotIn("actor", security_events.log_context())

    def test_a_worker_names_the_job_account_and_library_when_it_cannot_record_or_releases_it(self) -> None:
        import dataclasses
        import json
        import logging

        from backend.runtime import log_config, security_events

        lines: list[str] = []

        class Lines(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                lines.append(self.format(record))

        handler = Lines()
        handler.setFormatter(log_config.OperationalFormatter())
        logger = logging.getLogger("prks.jobs")
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)

        def unavailable(*args: Any, **kwargs: Any) -> Any:
            raise DatabaseUnavailableError()

        self.enqueue_instance(kind="test.instance")
        claimed = self.claim()
        assert claimed is not None
        job = dataclasses.replace(claimed, created_by="U-OWNER", library_id="LIB-ONE")
        worker = Worker(self.db, name="worker", registry=self.registry, settings=WorkerSettings(lease=LEASE))
        cases = (("record", "worker_error step=record", lambda: worker._run(job),
                  patch.multiple(queue, complete=unavailable, fail=unavailable)),
                 ("release", "worker_error step=release", lambda: worker._release(job),
                  patch.object(queue, "release", unavailable)),
                 ("released", "job_released", lambda: worker._release(job), contextlib.nullcontext()))
        for name, message, act, patched in cases:
            with self.subTest(case=name):
                lines.clear()
                with patched:
                    act()
                logged = [json.loads(line) for line in lines if json.loads(line)["message"].startswith(message)]
                self.assertEqual(len(logged), 1, lines)
                self.assertEqual((logged[0]["actor"], logged[0]["library"]), ("U-OWNER", "LIB-ONE"))
                self.assertIn(f"job_id={job.id}", logged[0]["message"])
        self.assertNotIn("actor", security_events.log_context())

    def test_a_start_wait_records_a_privilege_refusal_once_per_wait_not_per_poll(self) -> None:
        from backend.domain.identity.authorization import record_privilege_refusal
        from backend.runtime import security_events

        class Refused(Exception):
            sqlstate = "42501"

        def refused(reason: str, *, privilege: bool, retryable: bool = True) -> worker_module.StartRefused:
            if privilege:
                record_privilege_refusal(Refused(), None, None)
            return worker_module.StartRefused(reason, "refused", retryable=retryable)

        polls = iter([
            ("database_unavailable", True), ("database_unavailable", True), ("database_unavailable", True),
            ("root_unbound", False),
            ("database_unavailable", True), ("database_unavailable", True),
        ])

        def check() -> bool:
            step = next(polls, None)
            if step is None:
                return True
            raise refused(step[0], privilege=step[1])

        worker = Worker(self.db, name="worker", registry=self.registry,
                        settings=WorkerSettings(lease=LEASE, poll=timedelta(milliseconds=1)), start_check=check)
        with patch.object(security_events, "record") as record, self.assertLogs(worker_module.LOGGER, "WARNING"):
            self.assertTrue(worker._wait_until_started())
        self.assertEqual(record.call_count, 2)

        def ends_the_wait() -> bool:
            raise refused("database_unavailable", privilege=True, retryable=False)

        worker = Worker(self.db, name="worker", registry=self.registry,
                        settings=WorkerSettings(lease=LEASE, poll=timedelta(milliseconds=1)), start_check=ends_the_wait)
        with patch.object(security_events, "record") as record, self.assertRaises(worker_module.StartRefused):
            worker._wait_until_started()
        self.assertEqual(record.call_count, 1)


class GracefulStopTests(WorkerTestCase):
    def test_a_running_job_finishes_and_nothing_more_is_claimed(self) -> None:
        inside, go = self.blocking_handler()
        first = self.enqueue_instance()
        worker = self.start_worker()
        self.assertTrue(inside.wait(WAIT))
        second = self.enqueue_instance()
        stopper = threading.Thread(target=worker.stop)
        stopper.start()
        stopper.join(WAIT)
        go.set()
        self.worker_thread.join(WAIT)
        self.assertFalse(self.worker_thread.is_alive())
        self.assertEqual(self.effects(), ["done"])
        self.assertEqual((self.state(first), self.state(second)), ("succeeded", "queued"))  # type: ignore[arg-type]

    def test_a_stop_while_the_listener_cannot_connect_does_not_wait_out_the_poll(self) -> None:
        def never_listens(listener: Any) -> None:
            listener._closing.wait()

        with patch.object(worker_module._Listener, "_loop", never_listens):
            worker = self.start_worker(poll=timedelta(hours=1))
            began = time.monotonic()
            self.stop_worker(worker)
        self.assertLess(time.monotonic() - began, WAIT)

    def test_a_job_claimed_after_the_stop_is_released_without_starting(self) -> None:
        ran = threading.Event()
        self.registry.register("test.instance", lambda _run: ran.set())
        in_claim, resume = threading.Event(), threading.Event()
        real_claim = queue.claim

        def paused_claim(*args: Any, **kwargs: Any) -> Any:
            job = real_claim(*args, **kwargs)
            if job is not None:
                in_claim.set()
                resume.wait(WAIT)
            return job

        job_id = self.enqueue_instance()
        with patch.object(queue, "claim", side_effect=paused_claim):
            worker = self.start_worker()
            self.assertTrue(in_claim.wait(WAIT))
            worker.stop()  # the claim has the job but has not returned it
            resume.set()
            self.worker_thread.join(WAIT)
        self.assertFalse(self.worker_thread.is_alive())
        self.assertFalse(ran.is_set())
        row = self.row(job_id)  # type: ignore[arg-type]
        self.assertEqual((row["state"], row["attempts"], row["lease_id"]), ("queued", 0, None))
        self.assertEqual(worker.stats.snapshot()["released"], 1)

    def test_a_stop_while_the_job_thread_starts_gives_the_job_back_unstarted(self) -> None:
        # The stop lands after the claim returned, just before the job thread
        # runs: the job has not begun, so it gets no grace period.
        ran = threading.Event()
        self.registry.register("test.instance", lambda _run: ran.set())
        holder: dict[str, Worker] = {}
        real_start = threading.Thread.start

        def start(thread: threading.Thread) -> None:
            if thread.name == "prks-job":
                holder["worker"].stop()
            real_start(thread)

        with patch.object(threading.Thread, "start", start):
            holder["worker"] = worker = self.start_worker()
            job_id = self.enqueue_instance()
            self.worker_thread.join(WAIT)
        self.assertFalse(self.worker_thread.is_alive())
        self.assertFalse(ran.is_set())
        row = self.row(job_id)  # type: ignore[arg-type]
        self.assertEqual((row["state"], row["attempts"], row["lease_id"]), ("queued", 0, None))
        self.assertEqual(worker.stats.snapshot()["released"], 1)

    def test_a_stop_is_not_held_by_a_listener_stuck_connecting(self) -> None:
        unblock = threading.Event()
        self.addCleanup(unblock.set)
        real_connect = tls_check.CheckedConnection.connect

        def connect(*args: Any, **kwargs: Any) -> Any:
            if kwargs.get("application_name") == worker_module.LISTEN_APPLICATION_NAME:
                unblock.wait(WAIT)  # a connect the network never answers
                raise psycopg.OperationalError("gave up")
            return real_connect(*args, **kwargs)

        with patch.object(tls_check.CheckedConnection, "connect", connect):
            worker = self.start_worker()
            began = time.monotonic()
            worker.stop()
            self.worker_thread.join(3)  # the listener close waits at most 2 s
            self.assertFalse(self.worker_thread.is_alive())
        self.assertLess(time.monotonic() - began, 3)

    def test_a_signal_while_the_main_thread_holds_the_stop_events_locks_cannot_deadlock(self) -> None:
        # A handler interrupts the main thread between bytecodes, possibly
        # inside an Event's own wait() or set(): it must take none of their
        # locks. Here this (main) thread holds them all when both signals land.
        worker = Worker(self.db, name="worker", registry=self.registry, settings=WorkerSettings(lease=LEASE))
        signals = worker_module.SignalStop()
        signals.install()
        self.addCleanup(signals.restore)
        events = (worker._stop, worker._wake, worker._job_done)
        for event in events:
            event._cond.acquire()  # type: ignore[attr-defined]
        try:
            os.kill(os.getpid(), signal.SIGTERM)
            os.kill(os.getpid(), signal.SIGINT)  # a second signal, mid-shutdown
        finally:
            for event in events:
                event._cond.release()  # type: ignore[attr-defined]
        self.assertEqual(signals.requested, [signal.SIGTERM, signal.SIGINT])
        self.assertFalse(worker.stopping)  # stop() runs later, as ordinary code

    def test_the_listener_connect_has_a_timeout(self) -> None:
        listener = worker_module._Listener("dbname=x", threading.Event(), retry=1)
        with patch.object(tls_check.CheckedConnection, "connect") as connect:
            listener._connect()
        self.assertEqual(connect.call_args.kwargs["connect_timeout"], worker_module.LISTEN_CONNECT_TIMEOUT)

    def test_a_job_past_the_deadline_is_released_and_reclaimed_once(self) -> None:
        inside, go = self.blocking_handler()
        job_id = self.enqueue_instance()
        worker = self.start_worker(stop_grace=timedelta(milliseconds=100))
        self.assertTrue(inside.wait(WAIT))
        self.stop_worker(worker)  # returns after the grace period, without the job
        row = self.row(job_id)  # type: ignore[arg-type]
        self.assertEqual((row["state"], row["attempts"], row["lease_id"]), ("queued", 0, None))
        self.assertEqual(worker.stats.snapshot()["released"], 1)
        again = self.claim("next")
        assert again is not None
        self.assertEqual((again.id, again.attempts), (job_id, 1))
        self.assertIsNone(self.claim("third"))
        # The abandoned handler resumes: its fenced write is refused.
        go.set()
        wait_until(lambda: worker.stats.snapshot()["lost"] == 1, "the abandoned handler to finish")
        self.assertEqual(self.effects(), [])

    def test_a_release_that_fails_still_abandons_the_run(self) -> None:
        # The handler's own transaction or an outage can make the release fail:
        # the run is marked lost anyway, so its heartbeat stops and it writes nothing.
        inside, go = self.blocking_handler()
        job_id = self.enqueue_instance()
        worker = self.start_worker(stop_grace=timedelta(0))
        self.assertTrue(inside.wait(WAIT))
        with patch.object(queue, "release", side_effect=DatabaseUnavailableError()):
            self.stop_worker(worker)
        self.assertEqual(worker.stats.snapshot()["errors"], 1)
        go.set()
        wait_until(lambda: worker.stats.snapshot()["lost"] == 1, "the abandoned handler to finish")
        self.assertEqual(self.effects(), [])
        row = self.row(job_id)  # type: ignore[arg-type]
        self.assertEqual(row["state"], "running")  # left for its lease to expire

    def test_an_abandoned_run_that_stops_on_lost_is_neither_completed_nor_failed(self) -> None:
        # Its lease still matches until it expires: stopping as ``lost`` asks
        # must not record the unfinished run succeeded, or spend an attempt.
        for ending in ("return", "raise"):
            with self.subTest(ending=ending):
                inside, go = threading.Event(), threading.Event()

                def handler(
                    run: JobRun, ending: str = ending,
                    inside: threading.Event = inside, go: threading.Event = go,
                ) -> None:
                    inside.set()
                    go.wait(WAIT)
                    if run.lost:
                        if ending == "raise":
                            raise RuntimeError("stopped")
                        return
                    run.command(lambda tx: tx.execute(INSERT_EFFECT, ("done",)))

                self.registry.register(f"test.{ending}", handler)
                job_id = self.enqueue_instance(kind=f"test.{ending}")
                worker = self.start_worker(stop_grace=timedelta(0))
                self.assertTrue(inside.wait(WAIT))
                with patch.object(queue, "release", side_effect=DatabaseUnavailableError()):
                    self.stop_worker(worker)
                go.set()
                wait_until(lambda w=worker: w.stats.snapshot()["lost"] == 1, "the abandoned handler to finish")
                row = self.row(job_id)  # type: ignore[arg-type]
                self.assertEqual((row["state"], row["attempts"], row["last_error"]), ("running", 1, None))
                self.assertEqual(self.effects(), [])
                self.run_sql("UPDATE prks.jobs SET state = 'cancelled', lease_id = NULL, locked_by = NULL, locked_until = NULL, finished_at = now() WHERE state = 'running'")

    def test_sigterm_lets_the_running_job_finish_then_the_process_exits(self) -> None:
        go_file = os.path.join(self.tmp_dir(), "go")
        job_id = self.enqueue_instance(kind="test.child", payload={"go": go_file})
        child = subprocess.Popen(
            [sys.executable, "-m", "tests.pg.worker_child", self.harness.conninfo(self.name)],
            cwd=_PROJECT_DIR, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: child.poll() is None and child.kill())
        assert child.stdout is not None
        self.assertEqual(child.stdout.readline().strip(), "running")
        child.send_signal(signal.SIGTERM)
        with open(go_file, "w", encoding="utf-8"):
            pass
        _out, err = child.communicate(timeout=WAIT)
        self.assertEqual(child.returncode, 0, err)
        self.assertEqual(self.state(job_id), "succeeded")  # type: ignore[arg-type]
        self.assertEqual(self.effects(), ["child"])

    def tmp_dir(self) -> str:
        path = tempfile.mkdtemp(prefix="prks-worker-")
        self.addCleanup(shutil.rmtree, path, True)
        return path


class DiagnosticsTests(WorkerTestCase):
    def test_queue_depth_counts_and_ages_by_kind_and_state_only(self) -> None:
        self.enqueue_instance(kind="test.a")
        self.enqueue_instance(kind="test.a", payload={"title": "Secret Title"})
        self.enqueue_library(kind="test.b")
        self.run_sql("UPDATE prks.jobs SET created_at = now() - interval '90 seconds' WHERE kind = 'test.b'")
        depth = diagnostics.queue_depth(self.db)
        self.assertEqual([(d.kind, d.state, d.count) for d in depth], [("test.a", "queued", 2), ("test.b", "queued", 1)])
        self.assertGreaterEqual(depth[1].oldest_age_seconds, 90)
        self.assertNotIn("Secret", repr(depth))
        self.assertNotIn(self.lib_a, repr(depth))

    def test_unknown_counters_are_refused(self) -> None:
        stats = diagnostics.WorkerStats()
        with self.assertRaises(ValueError):
            stats.add("payload")
        self.assertEqual(set(stats.snapshot()), set(diagnostics.COUNTERS))


class SettingsTests(WorkerTestCase):
    def test_non_positive_intervals_are_refused(self) -> None:
        for kwargs in ({"lease": timedelta(0)}, {"poll": timedelta(0)}, {"prune_every": timedelta(-1)},
                       {"stop_grace": timedelta(seconds=-1)}):
            with self.subTest(**{k: str(v) for k, v in kwargs.items()}), self.assertRaises(ValueError):
                WorkerSettings(**kwargs)  # pyright: ignore[reportArgumentType]


# --- prks worker and the §11.1 start -------------------------------------------------


class WorkerStartTests(RootPairingTestCase):
    def worker_main(
        self, name: str, root: str, registry: HandlerRegistry, *extra: str, schema_dir: str = SCHEMA_DIR,
        attach_security_log: Any = None,
    ) -> dict[str, Any]:
        """Run ``prks worker`` on a thread; returns its worker, thread, exit code and stderr."""
        state: dict[str, Any] = {"stderr": io.StringIO(), "exit": []}
        made = threading.Event()

        def run_worker(worker: Worker) -> None:
            state["worker"] = worker
            made.set()
            worker.run()

        def open_database(_env: Any) -> Database:
            return Database(DatabaseConfig(conninfo=self.harness.conninfo(name), role="worker", pool_min=0))

        def body() -> None:
            state["exit"].append(
                main(
                    ["--root", root, "--testing", *extra],
                    environ={},
                    stderr=state["stderr"],
                    open_database=open_database,
                    settings=WorkerSettings(lease=LEASE, poll=timedelta(milliseconds=50)),
                    registry=registry,
                    run_worker=run_worker,
                    schema_dir=schema_dir,
                    **({} if attach_security_log is None else {"attach_security_log": attach_security_log}),
                )
            )
            made.set()

        thread = threading.Thread(target=body)
        thread.start()
        state["thread"] = thread
        self.addCleanup(self.stop_main, state)
        self.assertTrue(made.wait(WAIT))
        return state

    def test_a_worker_waits_for_web_to_bind_the_root_and_creates_nothing_meanwhile(self) -> None:
        # A first run: the worker may start before web has created and bound the root.
        name = self.database()
        registry, ran = self.counting_registry()
        root = os.path.join(self.tmp, "first-run")
        with self.assertLogs("prks.jobs", "WARNING") as logs:
            state = self.worker_main(name, root, registry)
            worker = state["worker"]

            def waiting(reason: str) -> bool:
                return any(f"worker_waiting reason={reason}" in line for line in logs.output)

            wait_until(lambda: waiting("root_missing"), "the worker to wait for the root")
            os.mkdir(root)  # there, but not bound yet (an empty mount, or a mistyped path)
            wait_until(lambda: waiting("root_unbound"), "the worker to wait for the marker")
            self.assertEqual(os.listdir(root), [])  # no .prks-maintenance/ in it
            os.rmdir(root)
            self.new_root("first-run")  # web binds the root
            wait_until(lambda: waiting("setup_pending"), "the worker to wait for setup")
        self.assertFalse(worker.started.is_set())
        job_id = self.enqueue(name)
        self.bootstrap(name, root)
        self.assertTrue(worker.started.wait(WAIT))
        self.assertTrue(ran.wait(WAIT))
        wait_until(lambda: self.job_state(name, job_id) == "succeeded", "the job to finish")
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_a_worker_reports_its_role_expiry_and_a_refused_login_while_the_schema_is_pending(self) -> None:
        name = self.database()
        schema_dir = os.path.join(self.tmp, "schema")
        shutil.copytree(SCHEMA_DIR, schema_dir)
        with open(os.path.join(schema_dir, "990_not_applied.sql"), "w", encoding="utf-8") as out:
            out.write("SELECT 1;\n")
        refused = psycopg.OperationalError("connection failed", pgconn=SimpleNamespace(used_password=True))  # type: ignore[arg-type]
        with self.assertLogs("prks.credentials", "INFO") as credentials, \
                self.assertLogs("prks.jobs", "WARNING") as logs:
            state = self.worker_main(name, os.path.join(self.tmp, "unused"), HandlerRegistry(), schema_dir=schema_dir)

            def waited(line: str) -> int:
                return sum(line in logged for logged in logs.output)

            wait_until(lambda: waited("worker_waiting reason=pending") == 1, "the worker to wait for the schema")
            self.assertIn("credential_expiry The password of the database role PRKS signs in as", "\n".join(credentials.output))
            with patch.object(psycopg, "connect", side_effect=refused) as expired, \
                    patch.object(tls_check.CheckedConnection, "connect", expired):  # VALID UNTIL passed
                wait_until(lambda: waited(LOGIN_REFUSED) == 1, "the worker to name a possible expiry")
                wait_until(lambda: expired.call_count >= 4, "more polls of the refused login")
                self.assertEqual(waited("worker_waiting reason=database_unavailable"), 1)
                self.assertEqual(waited(LOGIN_REFUSED), 1)
            wait_until(lambda: waited("worker_waiting reason=pending") == 2, "the renewed role to sign in again")
        self.assertFalse(state["worker"].started.is_set())
        self.assertEqual(waited(LOGIN_REFUSED), 1)

    def stop_main(self, state: dict[str, Any]) -> None:
        worker = state.get("worker")
        if worker is not None:
            worker.stop()
        state["thread"].join(WAIT)

    def finish(self, state: dict[str, Any]) -> int:
        self.stop_main(state)
        self.assertFalse(state["thread"].is_alive())
        return int(state["exit"][0])

    def counting_registry(self) -> tuple[HandlerRegistry, threading.Event]:
        ran = threading.Event()
        registry = HandlerRegistry()
        registry.register("test.instance", lambda _run: ran.set())
        return registry, ran

    def enqueue(self, name: str) -> Any:
        return self.db(name).command(lambda tx: queue.enqueue(tx, "test.instance"))

    def job_state(self, name: str, job_id: Any) -> str:
        return str(
            fixture_rows(self.db(name), "SELECT state FROM prks.jobs WHERE id = %s", (job_id,))[0]["state"]
        )

    def bootstrapped(self) -> tuple[str, str]:
        name, root = self.database(), self.new_root()
        lease = root_binding.acquire_shared_root_lease(root)
        try:
            self.bootstrap(name, root, lease=lease)
        finally:
            lease.release()
        return name, root

    def orphan_claim(self, name: str, root: str) -> StorageKey:
        """A stored object in ``root`` and a cleanup claim for it."""
        stored = StorageKey(NAMESPACE_ASSET_OBJECTS, "orphan.pdf")
        LocalFilesystemStorage(root).put_new(stored, lambda stream: stream.write(b"bytes"))
        fixture_rows(self.db(name), "INSERT INTO prks.object_cleanup_claims (namespace, name) VALUES (%s, %s)",
                     (stored.namespace, stored.name))
        return stored

    def test_object_maintenance_is_bound_to_the_paired_root_once_the_start_check_passes(self) -> None:
        name, root = self.bootstrapped()
        stored = self.orphan_claim(name, root)
        registry, _ran = self.counting_registry()
        with self.assertLogs("prks.objects", "INFO") as logs:
            state = self.worker_main(name, root, registry)
            wait_until(lambda: LocalFilesystemStorage(root).stat(stored) is None, "the claim to be settled")
        self.assertIn("object_maintenance_attached", "\n".join(logs.output))
        self.assertEqual(registry.kinds(), {"test.instance"}, "the caller's registry is left as it was")
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_a_root_holding_a_sqlite_catalogue_gets_no_object_maintenance(self) -> None:
        name, root = self.bootstrapped()
        stored = self.orphan_claim(name, root)
        open(os.path.join(root, "prks_data.db"), "wb").close()
        registry, ran = self.counting_registry()
        job_id = self.enqueue(name)
        with self.assertLogs("prks.objects", "WARNING") as logs:
            state = self.worker_main(name, root, registry)
            self.assertTrue(ran.wait(WAIT))
            wait_until(lambda: self.job_state(name, job_id) == "succeeded", "the job to finish")
            self.assertTrue(state["worker"].idle.wait(WAIT))
        self.assertIn("object_maintenance_disabled reason=sqlite_catalogue", "\n".join(logs.output))
        kinds = fixture_rows(self.db(name), "SELECT kind FROM prks.jobs WHERE kind LIKE 'objects.%%'")
        self.assertEqual(kinds, [])
        self.assertIsNotNone(LocalFilesystemStorage(root).stat(stored))
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_a_worker_started_before_bootstrap_claims_nothing_then_checks_and_bumps(self) -> None:
        name, root = self.database(), self.new_root()
        job_id = self.enqueue(name)
        registry, ran = self.counting_registry()
        with patch.object(root_pairing, "start_process", wraps=root_pairing.start_process) as checks:
            state = self.worker_main(name, root, registry)
            worker = state["worker"]
            # Unconfigured, then bootstrapping (a claim that stopped half-way): no claim.
            wait_until(lambda: checks.call_count >= 3, "several start checks")
            self.assertFalse(worker.started.is_set())
            with self.assertRaises(Crash):
                self.bootstrap(name, root, faults=crash_at(root_pairing.FAULT_AFTER_CLAIM))
            self.assertEqual(self.instance(name)["setup_state"], "bootstrapping")  # type: ignore[index]
            seen = checks.call_count
            wait_until(lambda: checks.call_count >= seen + 3, "more start checks")
            self.assertFalse(worker.started.is_set())
        self.assertEqual(self.job_state(name, job_id), "queued")
        self.bootstrap(name, root)  # setup is ready at generation 1
        self.assertTrue(worker.started.wait(WAIT))
        self.assertTrue(ran.wait(WAIT))
        self.assert_paired(name, root, 2)  # the worker's own bump
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_the_security_log_joins_the_root_only_after_the_start_check_pairs_it(self) -> None:
        name, root = self.database(), self.new_root()
        registry, _ran = self.counting_registry()
        attach = mock.Mock()
        with patch.object(root_pairing, "start_process", wraps=root_pairing.start_process) as checks:
            state = self.worker_main(name, root, registry, attach_security_log=attach)
            wait_until(lambda: checks.call_count >= 3, "several start checks")
            attach.assert_not_called()
        self.bootstrap(name, root)
        self.assertTrue(state["worker"].started.wait(WAIT))
        self.assertTrue(state["worker"].idle.wait(WAIT))
        attach.assert_called_once_with(os.path.realpath(root))
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_a_worker_for_a_foreign_root_is_refused_and_claims_nothing(self) -> None:
        name, _root = self.bootstrapped()
        other = self.new_root("other")
        job_id = self.enqueue(name)
        registry, ran = self.counting_registry()
        attach = mock.Mock()
        state = self.worker_main(name, other, registry, attach_security_log=attach)
        state["thread"].join(WAIT)
        self.assertEqual(state["exit"], [EXIT_REFUSED])
        self.assertIn("belongs to storage root", state["stderr"].getvalue())
        self.assertNotIn(self.harness.conninfo(name), state["stderr"].getvalue())
        self.assertFalse(ran.is_set())
        self.assertEqual(self.job_state(name, job_id), "queued")
        attach.assert_not_called()
        # Its shared lease is gone: an exclusive holder can take the root.
        root_binding.open_storage_root(StorageConfig.for_testing(other), register=False).release()

    def test_a_worker_after_a_failed_web_reconcile_gets_past_the_start_key_and_reconciles(self) -> None:
        name, root = self.bootstrapped()
        with self.assertRaises(Crash):
            self.start(name, root, faults=crash_at(root_pairing.FAULT_AFTER_DATABASE_BUMP))
        with patch.object(root_marker, "replace_file_atomically", side_effect=OSError("read-only")):
            self.refused("marker_write_failed", self.start, name, root)
        registry, ran = self.counting_registry()
        self.enqueue(name)
        state = self.worker_main(name, root, registry)
        self.assertTrue(state["worker"].started.wait(WAIT))
        self.assertTrue(ran.wait(WAIT))
        self.assert_paired(name, root, 3)  # reconciled to 2, then bumped
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_a_retryable_refusal_waits_and_retries(self) -> None:
        name, root = self.bootstrapped()
        registry, ran = self.counting_registry()
        self.enqueue(name)
        failing = patch.object(root_marker, "replace_file_atomically", side_effect=OSError("full"))
        failing.start()
        try:
            with patch.object(root_pairing, "start_process", wraps=root_pairing.start_process) as checks:
                state = self.worker_main(name, root, registry)
                wait_until(lambda: checks.call_count >= 3, "several start checks")
                self.assertFalse(state["worker"].started.is_set())
        finally:
            failing.stop()
        self.assertTrue(state["worker"].started.wait(WAIT))
        self.assertTrue(ran.wait(WAIT))
        self.assertEqual(self.finish(state), EXIT_OK)

    def schema_with_pending_file(self) -> str:
        directory = tempfile.mkdtemp(prefix="prks-schema-")
        self.addCleanup(shutil.rmtree, directory, True)
        for entry in os.listdir(SCHEMA_DIR):
            if entry.endswith(".sql"):
                shutil.copy(os.path.join(SCHEMA_DIR, entry), directory)
        with open(os.path.join(directory, "990_later.sql"), "w", encoding="utf-8") as handle:
            handle.write("CREATE TABLE prks.later (id int);\n")
        return directory

    def test_a_worker_newer_than_the_schema_waits_for_migrate_without_bumping(self) -> None:
        name, root = self.bootstrapped()
        before = self.db_state(name)
        job_id = self.enqueue(name)
        registry, ran = self.counting_registry()
        directory = self.schema_with_pending_file()
        with patch.object(worker_module, "verify_schema", wraps=worker_module.verify_schema) as checks:
            state = self.worker_main(name, root, registry, schema_dir=directory)
            wait_until(lambda: checks.call_count >= 3, "several schema checks")
            self.assertFalse(state["worker"].started.is_set())
            self.assertEqual(self.job_state(name, job_id), "queued")
            self.assertEqual(self.db_state(name), before)  # no bump against the old schema
            migrate(self.harness.owner_conninfo(name), directory=directory)
            self.assertTrue(state["worker"].started.wait(WAIT))
        self.assertTrue(ran.wait(WAIT))
        self.assert_paired(name, root, before.generation + 1)
        self.assertEqual(self.finish(state), EXIT_OK)

    def test_a_worker_older_than_the_schema_is_refused_and_claims_nothing(self) -> None:
        name, root = self.bootstrapped()
        before = self.db_state(name)
        job_id = self.enqueue(name)
        owner_execute(self.harness, name, sql.SQL(
            "INSERT INTO prks.schema_migrations (version, name, sha256) VALUES (999, 'future', {})"
        ).format(sql.Literal("0" * 64)))
        registry, ran = self.counting_registry()
        state = self.worker_main(name, root, registry)
        state["thread"].join(WAIT)
        self.assertEqual(state["exit"], [EXIT_REFUSED])
        self.assertIn("newer than this PRKS", state["stderr"].getvalue())
        self.assertFalse(ran.is_set())
        self.assertEqual(self.job_state(name, job_id), "queued")
        self.assertEqual(self.db_state(name), before)

    def test_a_root_held_exclusively_is_refused(self) -> None:
        name, root = self.bootstrapped()
        held = root_binding.open_storage_root(StorageConfig.for_testing(root), register=False)
        self.addCleanup(held.release)
        registry, _ran = self.counting_registry()
        state = self.worker_main(name, root, registry)
        state["thread"].join(WAIT)
        self.assertEqual(state["exit"], [EXIT_REFUSED])
        self.assertIn("root_in_use", state["stderr"].getvalue())
