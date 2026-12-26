"""Running one claimed job: outcomes, heartbeat and lease/epoch fencing (§12.1, §11.4; L-J-1 #627)."""

from __future__ import annotations

import threading
import time
from datetime import timedelta
from typing import Any

import psycopg

from backend.domain.identity.authorization import AccessRefused, Capability
from backend.jobs import queue
from backend.jobs.queue import LeaseLost
from backend.jobs.runner import MAINTENANCE_DELAY, JobRun, Outcome, run_job
from tests.pg.jobs_fixtures import LEASE, NO_BACKOFF, SET_KIND, JobsTestCase, set_revision

INSERT_EFFECT = "INSERT INTO prks.instance_effects (note) VALUES (%s)"


class RunnerTestCase(JobsTestCase):
    def setUp(self) -> None:
        super().setUp()
        # An instance-level table for instance-job side effects (test database only).
        self.owner_sql("CREATE TABLE prks.instance_effects (note text NOT NULL); "
                       "GRANT SELECT, INSERT, DELETE ON prks.instance_effects TO prks_runtime")

    def effects(self) -> list[str]:
        return [row["note"] for row in self.run_sql("SELECT note FROM prks.instance_effects ORDER BY note")]

    def run_one(self, job: Any, **kwargs: Any) -> Outcome:
        kwargs.setdefault("lease", LEASE)
        return run_job(self.db, job, registry=self.registry, **kwargs)

    def steal(self, job_id: Any) -> Any:
        """Another worker reclaims the job after its lease ran out."""
        self.expire(job_id)
        other = self.claim("thief")
        self.assertIsNotNone(other)
        return other


class OutcomeTests(RunnerTestCase):
    def test_an_instance_job_commits_its_fenced_command_and_succeeds(self) -> None:
        def handler(run: JobRun) -> None:
            run.command(lambda tx: tx.execute(INSERT_EFFECT, (run.payload["note"],)))

        self.registry.register("test.instance", handler)
        job_id = self.enqueue_instance(payload={"note": "done"})
        job = self.claim()
        assert job is not None
        self.assertIs(self.run_one(job), Outcome.SUCCEEDED)
        self.assertEqual(self.effects(), ["done"])
        self.assertEqual(self.state(job_id), "succeeded")  # type: ignore[arg-type]

    def test_a_library_job_writes_through_its_job_context(self) -> None:
        self.enqueue_library(payload={"scope_id": "a2", "value": 11})
        job = self.claim()
        assert job is not None
        self.assertIs(self.run_one(job), Outcome.SUCCEEDED)
        self.assertEqual(self.revisions()[(self.lib_a, "a2")], 11)
        self.assertEqual(self.revisions()[(self.lib_b, "b1")], 1)

    def test_a_handler_error_is_a_handled_failure_recorded_as_a_code(self) -> None:
        secret = "Secret Title of /home/someone/private.pdf"

        def handler(_run: JobRun) -> None:
            raise ValueError(secret)

        self.registry.register("test.instance", handler)
        job_id = self.enqueue_instance(max_attempts=2)
        job = self.claim()
        assert job is not None
        self.assertIs(self.run_one(job, backoff=NO_BACKOFF), Outcome.RETRYING)
        self.assertEqual(self.row(job_id)["last_error"], "ValueError")  # type: ignore[arg-type]
        again = self.claim()
        assert again is not None
        self.assertIs(self.run_one(again), Outcome.FAILED)
        self.assertEqual(self.state(job_id), "failed")  # type: ignore[arg-type]
        logged = self.logs.getvalue()
        self.assertIn("job_retrying", logged)
        self.assertIn("job_failed", logged)
        self.assertNotIn("Secret", logged)
        self.assertNotIn("private", logged)

    def test_a_library_in_maintenance_gives_the_job_back_without_spending_an_attempt(self) -> None:
        job_id = self.enqueue_library(max_attempts=1)
        job = self.claim()
        assert job is not None and job_id is not None
        with psycopg.connect(self.harness.conninfo(self.name), autocommit=True) as holder:
            holder.execute("SELECT pg_advisory_lock(hashtextextended('prks.library:' || %s, 0))", (self.lib_a,))
            self.assertIs(self.run_one(job), Outcome.RELEASED)
        row = self.row(job_id)
        self.assertEqual((row["state"], row["attempts"], row["last_error"]), ("queued", 0, "MAINTENANCE"))
        (due,) = self.run_sql("SELECT run_after - now() AS wait FROM prks.jobs WHERE id = %s", (job_id,))
        self.assertLessEqual(due["wait"], MAINTENANCE_DELAY)
        self.run_sql("UPDATE prks.jobs SET run_after = now() WHERE id = %s", (job_id,))
        again = self.claim()
        assert again is not None
        self.assertIs(self.run_one(again), Outcome.SUCCEEDED)

    def test_an_unknown_kind_is_a_handled_failure(self) -> None:
        job_id = self.enqueue_instance(kind="test.nobody", max_attempts=1)
        job = self.claim()
        assert job is not None
        self.assertIs(self.run_one(job), Outcome.FAILED)
        self.assertEqual(self.row(job_id)["last_error"], "unknown_kind")  # type: ignore[arg-type]

    def test_an_instance_job_cannot_take_a_library_context_and_vice_versa(self) -> None:
        seen: list[str] = []

        def instance_handler(run: JobRun) -> None:
            try:
                run.context()
            except ValueError:
                seen.append("no context")

        def library_handler(run: JobRun) -> None:
            try:
                run.command(lambda tx: None)
            except ValueError:
                seen.append("no instance command")

        self.registry.register("test.instance", instance_handler)
        self.registry.register("test.lib", library_handler)
        self.enqueue_instance()
        self.enqueue_library(kind="test.lib")
        while (job := self.claim()) is not None:
            self.assertIs(self.run_one(job), Outcome.SUCCEEDED)
        self.assertEqual(sorted(seen), ["no context", "no instance command"])


    def test_a_non_positive_lease_or_heartbeat_interval_is_refused_before_running(self) -> None:
        ran: list[bool] = []
        self.registry.register("test.instance", lambda _run: ran.append(True))
        self.enqueue_instance()
        job = self.claim()
        assert job is not None
        for kwargs in (
            {"heartbeat_every": timedelta(0)},
            {"heartbeat_every": timedelta(seconds=-1)},
            {"lease": timedelta(0)},
            {"lease": timedelta(microseconds=1)},  # a third of it rounds to zero
        ):
            with self.subTest(**{k: str(v) for k, v in kwargs.items()}), self.assertRaises(ValueError):
                self.run_one(job, **kwargs)
        self.assertEqual(ran, [])
        self.assertEqual(self.state(job.id), "running")


class FencingTests(RunnerTestCase):
    def pause_in(self, kind: str, body: Any) -> tuple[threading.Event, threading.Event]:
        inside, go = threading.Event(), threading.Event()

        def handler(run: JobRun) -> None:
            inside.set()
            if not go.wait(30):
                raise TimeoutError()
            body(run)

        self.registry.register(kind, handler)
        return inside, go

    def test_a_worker_whose_job_was_reclaimed_writes_nothing_and_records_nothing(self) -> None:
        inside, go = self.pause_in("test.lib", set_revision)
        job_id = self.enqueue_library(kind="test.lib", payload={"scope_id": "a1", "value": 99})
        job = self.claim("slow")
        assert job is not None
        thread, result, error = self.in_thread(lambda: self.run_one(job, heartbeat_every=timedelta(hours=1)))
        self.assertTrue(inside.wait(30))
        thief = self.steal(job_id)
        before = self.row(job_id)  # type: ignore[arg-type]
        go.set()
        thread.join(30)
        self.assertEqual((error, result), ([], [Outcome.LOST]))
        self.assertEqual(self.revisions()[(self.lib_a, "a1")], 1)
        self.assertEqual(self.row(job_id), before)  # type: ignore[arg-type]
        self.assertEqual(before["lease_id"], thief.lease_id)

    def test_an_instance_command_after_the_lease_was_lost_writes_nothing(self) -> None:
        lost: list[bool] = []

        def write(run: JobRun) -> None:
            try:
                run.command(lambda tx: tx.execute(INSERT_EFFECT, ("stale",)))
            except LeaseLost:
                lost.append(run.lost)
                raise

        inside, go = self.pause_in("test.instance", write)
        job_id = self.enqueue_instance()
        job = self.claim("slow")
        assert job is not None
        thread, result, _error = self.in_thread(lambda: self.run_one(job, heartbeat_every=timedelta(hours=1)))
        self.assertTrue(inside.wait(30))
        self.steal(job_id)
        go.set()
        thread.join(30)
        self.assertEqual((result, lost), ([Outcome.LOST], [True]))
        self.assertEqual(self.effects(), [])

    def blocked_command(self, job: Any) -> tuple[threading.Thread, list[object], list[BaseException]]:
        """Start the job's fenced write; it waits on a row lock someone else holds."""
        run = JobRun(self.db, job, lease=LEASE)
        if job.library_id is None:
            write: Any = lambda: run.command(lambda tx: tx.execute(INSERT_EFFECT, ("stale",)))
        else:
            write = lambda: set_revision(run)
        thread, result, error = self.in_thread(write)
        deadline = time.monotonic() + 30
        while self.lock_waiters() == 0:
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)
        return thread, result, error

    def test_a_lease_that_expires_while_the_command_waits_for_the_row_lock_writes_nothing(self) -> None:
        # The lease is checked only once the row lock is granted, by the clock
        # at that moment. The holder does not modify the row, so PostgreSQL
        # does not re-evaluate the statement on a newer row version.
        for library in (False, True):
            with self.subTest(library_job=library):
                self.expire_while_blocked(library)
            # Settle it either way, so the next case does not reclaim it.
            self.run_sql(
                "UPDATE prks.jobs SET state = 'cancelled', lease_id = NULL, locked_by = NULL, "
                "locked_until = NULL, finished_at = now() WHERE state = 'running'"
            )

    def expire_while_blocked(self, library: bool) -> None:
        if library:
            self.enqueue_library(payload={"scope_id": "a1", "value": 99})
        else:
            self.enqueue_instance()
        job = queue.claim(self.db, "w1", lease=timedelta(seconds=2))
        assert job is not None
        holder = self.open_tx()
        holder.execute("SELECT 1 FROM prks.jobs WHERE id = %s FOR UPDATE", (job.id,))
        thread, result, error = self.blocked_command(job)
        # The command started while the lease was valid; let it run out during the wait.
        live = self.run_sql("SELECT locked_until > clock_timestamp() AS live FROM prks.jobs WHERE id = %s", (job.id,))
        self.assertTrue(live[0]["live"])
        deadline = time.monotonic() + 30
        while self.run_sql(
            "SELECT locked_until > clock_timestamp() AS live FROM prks.jobs WHERE id = %s", (job.id,)
        )[0]["live"]:
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        holder.rollback()
        thread.join(30)
        self.assertEqual(result, [])
        self.assertEqual(len(error), 1)
        self.assertIsInstance(error[0], AccessRefused if library else LeaseLost)
        if library:
            self.assertEqual(self.revisions()[(self.lib_a, "a1")], 1)
        else:
            self.assertEqual(self.effects(), [])

    def test_a_lease_expired_by_the_lock_holder_writes_nothing(self) -> None:
        # The holder moves locked_until into the past and commits while the command waits.
        self.enqueue_instance()
        job = self.claim()
        assert job is not None
        holder = self.open_tx()
        holder.execute(
            "UPDATE prks.jobs SET locked_until = now() - interval '1 second' WHERE id = %s", (job.id,)
        )
        thread, result, error = self.blocked_command(job)
        holder.commit()
        thread.join(30)
        self.assertEqual((result, [type(e) for e in error]), ([], [LeaseLost]))
        self.assertEqual(self.effects(), [])

    def test_a_restore_during_a_job_fences_its_later_commands_and_completion(self) -> None:
        inside, go = self.pause_in("test.lib", set_revision)
        job_id = self.enqueue_library(kind="test.lib", payload={"scope_id": "a1", "value": 42})
        job = self.claim()
        assert job is not None
        thread, result, _error = self.in_thread(lambda: self.run_one(job, heartbeat_every=timedelta(hours=1)))
        self.assertTrue(inside.wait(30))
        # R4: the epoch moves on and the Library's jobs are cancelled.
        self.restore()
        self.run_sql(
            "UPDATE prks.jobs SET state = 'cancelled', lease_id = NULL, locked_by = NULL, locked_until = NULL, "
            "last_error = 'restore_superseded', finished_at = now() WHERE library_id = %s AND state IN ('queued', 'running')", (self.lib_a,),
        )
        go.set()
        thread.join(30)
        self.assertEqual(result, [Outcome.LOST])
        self.assertEqual(self.revisions()[(self.lib_a, "a1")], 1)
        row = self.row(job_id)  # type: ignore[arg-type]
        self.assertEqual((row["state"], row["last_error"]), ("cancelled", "restore_superseded"))

    def test_a_restore_alone_fences_a_job_of_the_old_epoch(self) -> None:
        # Even if a job of the old epoch was not cancelled, its commands are
        # refused, and it ends cancelled rather than queued forever.
        inside, go = self.pause_in("test.lib", set_revision)
        self.enqueue_library(kind="test.lib", dedupe_key="d", payload={"scope_id": "a1", "value": 42})
        job = self.claim()
        assert job is not None
        thread, result, _error = self.in_thread(
            lambda: self.run_one(job, heartbeat_every=timedelta(hours=1), backoff=NO_BACKOFF)
        )
        self.assertTrue(inside.wait(30))
        self.restore()
        go.set()
        thread.join(30)
        self.assertEqual(result, [Outcome.CANCELLED])
        row = self.row(job.id)
        self.assertEqual((row["state"], row["last_error"]), ("cancelled", "LIBRARY_EPOCH_CHANGED"))
        self.assertEqual(self.revisions()[(self.lib_a, "a1")], 1)
        # The same work enqueued in the new epoch is not coalesced into the old row.
        fresh = self.enqueue_library(kind="test.lib", dedupe_key="d", payload={"scope_id": "a1", "value": 43})
        self.assertIsNotNone(fresh)
        again = self.claim()
        assert again is not None
        self.assertEqual(again.id, fresh)


class GrantEventTests(RunnerTestCase):
    def grants(self, record: Any) -> list[tuple[Any, ...]]:
        from backend.runtime.security_events import Event
        from backend.runtime.security_events import Outcome as SecurityOutcome

        grants = [call for call in record.call_args_list if call.args[0] is Event.ACCESS_GRANTED]
        self.assertEqual([call.args[1] for call in grants], [SecurityOutcome.SUCCESS] * len(grants))
        return [(call.kwargs["reason"], call.kwargs["actor"], call.kwargs["library"]) for call in grants]

    def test_a_library_job_records_its_grant_once_per_attempt(self) -> None:
        from unittest import mock

        from backend.runtime import security_events

        def handler(run: JobRun) -> None:
            set_revision(run)
            set_revision(run)

        self.registry.register("test.lib", handler)
        self.enqueue_library(kind="test.lib", payload={"scope_id": "a1", "value": 5})
        job = self.claim()
        assert job is not None
        with mock.patch.object(security_events, "record") as record:
            outcome = self.run_one(job)
        self.assertEqual(outcome, Outcome.SUCCEEDED, self.row(job.id)["last_error"])
        owner = self.owner_of(self.lib_a)
        self.assertEqual(job.created_by, owner)
        self.assertEqual(self.grants(record), [("edit_library", owner, self.lib_a)])

    def test_a_retried_job_records_a_grant_for_each_attempt(self) -> None:
        from unittest import mock

        from backend.runtime import security_events

        attempts: list[int] = []

        def handler(run: JobRun) -> None:
            set_revision(run)
            attempts.append(1)
            if len(attempts) == 1:
                raise RuntimeError("first attempt fails after its check")

        self.registry.register("test.lib", handler)
        self.enqueue_library(kind="test.lib", payload={"scope_id": "a1", "value": 5})
        owner = self.owner_of(self.lib_a)
        with mock.patch.object(security_events, "record") as record:
            first = self.claim()
            assert first is not None
            self.assertEqual(self.run_one(first, backoff=NO_BACKOFF), Outcome.RETRYING)
            again = self.claim()
            assert again is not None and again.id == first.id
            self.assertEqual(self.run_one(again, backoff=NO_BACKOFF), Outcome.SUCCEEDED,
                             self.row(again.id)["last_error"])
        self.assertEqual(self.grants(record), [("edit_library", owner, self.lib_a)] * 2)

    def test_a_job_queued_by_a_job_names_the_same_account(self) -> None:
        from unittest import mock

        from backend.runtime import security_events

        def chain(run: JobRun) -> None:
            run.library_command(Capability.EDIT_LIBRARY, lambda scope: queue.enqueue_library_job(
                scope, SET_KIND, {"scope_id": "a1", "value": 9}))

        self.registry.register("test.chain", chain)
        self.enqueue_library(kind="test.chain")
        first = self.claim()
        assert first is not None
        self.assertEqual(self.run_one(first), Outcome.SUCCEEDED, self.row(first.id)["last_error"])
        second = self.claim()
        assert second is not None
        owner = self.owner_of(self.lib_a)
        self.assertEqual((second.kind, second.created_by), (SET_KIND, owner))
        with mock.patch.object(security_events, "record") as record:
            self.assertEqual(self.run_one(second), Outcome.SUCCEEDED, self.row(second.id)["last_error"])
        self.assertEqual(self.grants(record), [("edit_library", owner, self.lib_a)])

    def test_a_host_queued_job_names_no_account(self) -> None:
        from unittest import mock

        from backend.runtime import security_events

        def enqueue(tx: Any) -> Any:
            row = tx.execute("SELECT epoch FROM prks.libraries WHERE id = %s FOR SHARE", (self.lib_a,)).fetchone()
            return queue.enqueue_library_job_for_host(tx, self.lib_a, int(row["epoch"]), SET_KIND,
                                                      {"scope_id": "a1", "value": 3})

        self.db.command(enqueue)
        job = self.claim()
        assert job is not None
        self.assertIsNone(job.created_by)
        with mock.patch.object(security_events, "record") as record:
            self.assertEqual(self.run_one(job), Outcome.SUCCEEDED, self.row(job.id)["last_error"])
        self.assertEqual(self.grants(record), [("edit_library", None, self.lib_a)])

    def test_a_fenced_attempt_records_no_grant(self) -> None:
        from unittest import mock

        from backend.runtime import security_events

        inside, go = threading.Event(), threading.Event()

        def handler(run: JobRun) -> None:
            inside.set()
            if not go.wait(30):
                raise TimeoutError()
            set_revision(run)

        self.registry.register("test.lib", handler)
        self.enqueue_library(kind="test.lib", payload={"scope_id": "a1", "value": 42})
        job = self.claim()
        assert job is not None
        with mock.patch.object(security_events, "record") as record:
            thread, result, _error = self.in_thread(
                lambda: self.run_one(job, heartbeat_every=timedelta(hours=1), backoff=NO_BACKOFF))
            self.assertTrue(inside.wait(30))
            self.restore()
            go.set()
            thread.join(30)
        self.assertEqual(result, [Outcome.CANCELLED])
        self.assertEqual(self.grants(record), [])


class HeartbeatTests(RunnerTestCase):
    def locked_until(self, job_id: Any) -> Any:
        return self.row(job_id)["locked_until"]

    def test_the_heartbeat_keeps_a_long_job_leased(self) -> None:
        extended = threading.Event()

        def long_job(run: JobRun) -> None:
            first = self.locked_until(run.job.id)
            deadline = time.monotonic() + 30
            while self.locked_until(run.job.id) <= first:
                if time.monotonic() > deadline:
                    raise TimeoutError()
                time.sleep(0.02)
            extended.set()

        self.registry.register("test.instance", long_job)
        self.enqueue_instance()
        job = self.claim()
        assert job is not None
        self.assertIs(self.run_one(job, heartbeat_every=timedelta(milliseconds=20)), Outcome.SUCCEEDED)
        self.assertTrue(extended.is_set())

    def test_a_heartbeat_postgresql_refuses_for_privilege_is_a_control_refusal(self) -> None:
        from unittest import mock

        from backend.runtime import security_events
        from backend.runtime.security_events import Event

        refused = threading.Event()

        def record(event: Event, *_args: Any, **_kwargs: Any) -> None:
            if event is Event.CONTROL_REFUSED:
                refused.set()

        def waits_for_a_beat(_run: JobRun) -> None:
            self.assertTrue(refused.wait(30))
            self.owner_sql("GRANT UPDATE ON prks.jobs TO prks_runtime")

        self.registry.register("test.instance", waits_for_a_beat)
        self.enqueue_library(kind="test.instance")
        job = self.claim()
        assert job is not None
        self.owner_sql("REVOKE UPDATE ON prks.jobs FROM prks_runtime")
        with mock.patch.object(security_events, "record", side_effect=record) as recorded:
            self.assertIs(self.run_one(job, heartbeat_every=timedelta(milliseconds=20)), Outcome.SUCCEEDED)
        recorded.assert_any_call(Event.CONTROL_REFUSED, security_events.Outcome.REFUSED, reason="database_privilege",
                                 actor=job.created_by, library=self.lib_a)

    def test_progress_is_reported_between_transactions_and_refused_inside_one(self) -> None:
        refused: list[str] = []

        def batched(run: JobRun) -> None:
            def inside(_tx_or_scope: object) -> None:
                try:
                    run.heartbeat({"done": 0})
                except RuntimeError:
                    refused.append("refused")

            if run.job.library_id is None:
                run.command(inside)
            else:
                run.library_command(Capability.EDIT_LIBRARY, inside)
            run.heartbeat({"done": 1})  # between transactions: no wait on its own lock

        self.registry.register("test.instance", batched)
        self.registry.register("test.lib", batched)
        instance_id = self.enqueue_instance()
        library_id = self.enqueue_library(kind="test.lib")
        started = time.monotonic()
        while (job := self.claim()) is not None:
            self.assertIs(self.run_one(job, heartbeat_every=timedelta(hours=1)), Outcome.SUCCEEDED)
        self.assertLess(time.monotonic() - started, 5)  # never waited out lock_timeout
        self.assertEqual(refused, ["refused", "refused"])
        for job_id in (instance_id, library_id):
            self.assertEqual(self.row(job_id)["progress"], {"done": 1})  # type: ignore[arg-type]

    def test_the_heartbeat_tells_the_handler_its_lease_is_gone(self) -> None:
        stolen = threading.Event()

        def cooperative(run: JobRun) -> None:
            self.assertTrue(stolen.wait(30))
            deadline = time.monotonic() + 30
            while not run.lost:
                if time.monotonic() > deadline:
                    raise TimeoutError()
                time.sleep(0.02)
            run.check()  # raises LeaseLost

        self.registry.register("test.instance", cooperative)
        job_id = self.enqueue_instance()
        job = self.claim()
        assert job is not None
        thread, result, _error = self.in_thread(
            lambda: self.run_one(job, heartbeat_every=timedelta(milliseconds=20))
        )
        # steal() expires the lease and then reclaims it in two statements; a
        # 20 ms heartbeat landing between them renews the lease and the claim
        # finds nothing. Reclaim in one statement, as claim() does once expired.
        reclaimed = self.run_sql(
            "UPDATE prks.jobs SET lease_id = gen_random_uuid(), locked_by = 'thief', "
            "attempts = attempts + 1, locked_until = now() + interval '1 hour' "
            "WHERE id = %s AND state = 'running' RETURNING id",
            (job_id,),
        )
        self.assertEqual(len(reclaimed), 1)
        stolen.set()
        thread.join(30)
        self.assertEqual(result, [Outcome.LOST])
        self.assertEqual(self.row(job_id)["locked_by"], "thief")  # type: ignore[arg-type]

