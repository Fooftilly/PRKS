"""Backup and restore entry points: ``backup.create``, recovery task, ``prks admin backup|restore`` (L-B-1 #639).

The job is queued by an ``ADMIN_LIBRARY`` command (owners only, once per
Library at a time) and writes a verified archive into the root's private
archive directory; the idle task recovers expired runs and removes archives
no published run owns. The admin commands back up and restore after the
start check, and a restore through the CLI round-trips a Library.
"""

from __future__ import annotations

import errno
import io
import os
import shutil
import tempfile
import threading
import time
import stat
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock

import psycopg

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseError
from backend.domain.identity import admin
from backend.domain.identity.authorization import AccessRefused
from backend.domain.maintenance import jobs as backup_jobs
from backend.domain.maintenance import backup, restore, staged
from backend.domain.objects import jobs as object_jobs
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs import runner
from backend.jobs.runner import JobRun
from backend.runtime.security_events import Event, Outcome as SecurityOutcome
from tests.pg.facade_context import provision_actor
from tests.pg.test_backup_export import BackupTestCase
from tests.pg.test_root_pairing import OWNER, RootPairingTestCase


def _privilege_refused_restore() -> restore.RestoreFailed:
    class Refused(Exception):
        sqlstate = "42501"

    try:
        raise restore.RestoreFailed("restore_failed", "refused") from Refused()
    except restore.RestoreFailed as failed:
        return failed


class BackupJobTests(BackupTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.lane = backup_jobs.BackupMaintenance(self.objects, self.storage.root,
                                                  recover_every=timedelta(0))

    def claim_backup_job(self) -> JobRun:
        self.sql("DELETE FROM prks.jobs WHERE kind <> %s", (backup_jobs.BACKUP_KIND,))
        job = queue.claim(self.db, "test", lease=timedelta(minutes=5))
        assert job is not None
        return JobRun(self.db, job, lease=timedelta(minutes=5))

    def test_an_owner_queues_one_backup_and_the_handler_publishes_it(self) -> None:
        obj = self.put(b"%PDF-backed up")
        self.create(obj)
        first = backup_jobs.request_backup(self.db, self.actor.context)
        self.assertIsNotNone(first)
        self.assertIsNone(backup_jobs.request_backup(self.db, self.actor.context))
        run = self.claim_backup_job()
        self.lane.backup(run)
        (published,) = self.runs()
        self.assertEqual(published["state"], "published")
        directory = backup_jobs.archive_dir(self.storage.root)
        self.assertEqual(stat.S_IMODE(os.stat(directory).st_mode), 0o700)
        name = f"{published['id']}.prks-backup"
        self.assertEqual(os.listdir(directory), [name])
        progress = self.sql("SELECT progress FROM prks.jobs WHERE id = %s", (first,))[0]["progress"]
        self.assertEqual(progress["backup_run"], str(published["id"]))

    def test_a_final_heartbeat_failure_after_publication_keeps_the_success_event(self) -> None:
        self.assertIsNotNone(backup_jobs.request_backup(self.db, self.actor.context))
        run = self.claim_backup_job()
        lost = DatabaseError("UNAVAILABLE", "lost", http_status=503)

        def beat(progress: Any = None) -> None:
            if progress is not None:
                raise lost

        with mock.patch.object(run, "heartbeat", side_effect=beat), \
                mock.patch.object(backup_jobs.security_events, "record") as record:
            with self.assertRaises(DatabaseError) as caught:
                self.lane.backup(run)
        self.assertIs(caught.exception, lost)
        user, library = self.actor.context.user_id, self.actor.library_id
        self.assertEqual(record.call_args_list, [
            mock.call(Event.ACCESS_GRANTED, SecurityOutcome.SUCCESS, reason="admin_library", actor=user,
                      library=library),
            mock.call(Event.BACKUP_CREATE, SecurityOutcome.SUCCESS, actor=user, library=library),
        ])
        self.assertEqual([r["state"] for r in self.runs()], ["published"])

    def test_a_failed_lease_read_before_the_backup_is_one_failure(self) -> None:
        from backend.db.errors import DatabaseUnavailableError
        from backend.domain.identity.request_context import RequestContext

        registry = HandlerRegistry()
        registry.register(backup_jobs.BACKUP_KIND, self.lane.backup)
        for answer, events in (
            (DatabaseUnavailableError(), [(Event.BACKUP_CREATE, SecurityOutcome.FAILURE, "unavailable")]),
            (None, []),
        ):
            with self.subTest(answer=answer):
                self.sql("DELETE FROM prks.jobs")
                job_id = backup_jobs.request_backup(self.db, self.actor.context)
                run = self.claim_backup_job()
                read = mock.Mock(side_effect=answer, return_value=None)
                with mock.patch.object(RequestContext, "for_job", read), \
                        mock.patch.object(backup_jobs.security_events, "record") as record:
                    runner.run_job(self.db, run.job, registry=registry, lease=timedelta(minutes=5))
                read.assert_called_once()
                self.assertEqual([(call.args[0], call.args[1], call.kwargs.get("reason"))
                                  for call in record.call_args_list], events)
                for call in record.call_args_list:
                    self.assertEqual((call.kwargs["actor"], call.kwargs["library"]),
                                     (self.actor.context.user_id, self.actor.library_id))
                if events:
                    self.assertEqual(self.sql("SELECT state FROM prks.jobs WHERE id = %s", (job_id,))[0]["state"],
                                     "failed")
                self.assertEqual(self.runs(), [])

    def test_a_statement_postgresql_refuses_for_privilege_is_one_control_refusal(self) -> None:
        class Refused(Exception):
            sqlstate = "42501"

        def chained(outer: Exception, cause: Exception) -> Exception:
            outer.__cause__ = cause
            return outer

        failures = (
            (chained(backup.BackupFailed("database", "refused"), Refused()), 1),
            (Refused(), 1),
            (chained(backup.BackupFailed("database", "lost"), DatabaseError("UNAVAILABLE", "lost", http_status=503)),
             0),
        )
        user, library = self.actor.context.user_id, self.actor.library_id
        for failure, control in failures:
            with self.subTest(failure=failure, control=control):
                self.sql("DELETE FROM prks.jobs")
                self.assertIsNotNone(backup_jobs.request_backup(self.db, self.actor.context))
                run = self.claim_backup_job()
                registry = HandlerRegistry()
                registry.register(backup_jobs.BACKUP_KIND, self.lane.backup)
                with mock.patch.object(backup, "write_backup", side_effect=failure), \
                        mock.patch.object(backup_jobs.security_events, "record") as record:
                    outcome = runner.run_job(self.db, run.job, registry=registry, lease=timedelta(minutes=5))
                self.assertIsNot(outcome, runner.Outcome.SUCCEEDED)
                events = [call.args[0] for call in record.call_args_list]
                self.assertEqual(events.count(Event.BACKUP_CREATE), 1, record.call_args_list)
                self.assertEqual(events.count(Event.CONTROL_REFUSED), control, record.call_args_list)
                if control:
                    record.assert_any_call(Event.CONTROL_REFUSED, SecurityOutcome.REFUSED, reason="database_privilege",
                                           actor=user, library=library)

    def assert_refused_with_no_archive(self, run: JobRun) -> None:
        with self.assertRaises(backup.BackupFailed) as caught:
            self.lane.backup(run)
        self.assertEqual(caught.exception.reason, "originator_refused")
        self.assertEqual([(r["state"], r["error_code"]) for r in self.runs()], [("failed", "originator_refused")])
        self.assertEqual(os.listdir(backup_jobs.archive_dir(self.storage.root)), [])

    def test_an_originator_who_lost_ownership_before_the_claim_gets_no_archive(self) -> None:
        owner = self.actor.context.user_id
        library = self.actor.library_id
        # The originator stays owner of another Library: only this Library's role may count.
        elsewhere = "LIB-" + "E" * 32
        self.sql("INSERT INTO prks.libraries (id, name) VALUES (%s, 'Elsewhere')", (elsewhere,))
        self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner')",
                 (elsewhere, owner))
        changes = {
            "demoted": ("UPDATE prks.library_memberships SET role = 'editor' WHERE library_id = %s AND user_id = %s",
                        (library, owner)),
            "disabled": ("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (owner,)),
            # Last: the removal ends the actor's session with the membership.
            "removed": ("DELETE FROM prks.library_memberships WHERE library_id = %s AND user_id = %s",
                        (library, owner)),
        }
        for name, (change, params) in changes.items():
            with self.subTest(change=name):
                self.sql("DELETE FROM prks.backup_runs")
                self.assertIsNotNone(backup_jobs.request_backup(self.db, self.actor.context))
                self.sql(change, params)
                try:
                    run = self.claim_backup_job()
                    with mock.patch.object(run, "heartbeat") as beat, \
                            mock.patch.object(backup_jobs.security_events, "record") as record:
                        self.assert_refused_with_no_archive(run)
                    beat.assert_not_called()  # refused before the backup read anything
                    self.assertNotIn(Event.ACCESS_GRANTED, [call.args[0] for call in record.call_args_list])
                    self.assertEqual(
                        self.sql("SELECT role FROM prks.library_memberships WHERE library_id = %s AND user_id = %s",
                                 (elsewhere, owner)),
                        [{"role": "owner"}])
                finally:
                    self.sql("DELETE FROM prks.jobs")
                    self.sql("UPDATE prks.users SET disabled_at = NULL WHERE id = %s", (owner,))
                    self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner') "
                             "ON CONFLICT (library_id, user_id) DO UPDATE SET role = 'owner'",
                             (library, owner))

    def change_at_first_phase(self, statement: str, params: Any, changed: list[bool]) -> Any:
        def start(run: JobRun) -> None:
            real = run.heartbeat

            def beat(*args: Any) -> None:
                if not changed:
                    self.sql(statement, params)
                    changed.append(True)
                real(*args)

            run.heartbeat = beat  # type: ignore[method-assign]

        return start

    def test_an_originator_who_loses_ownership_during_the_backup_gets_no_archive(self) -> None:
        self.create(self.put(b"%PDF-read before the change"))
        owner = self.actor.context.user_id
        library = self.actor.library_id
        # Another owner who can sign in keeps the Library administered, so only the originator's authority changes.
        other = "U-" + "B" * 32
        self.sql("INSERT INTO prks.users (id, login_name, display_name, password_hash) VALUES (%s, 'other', 'Other', %s)",
                 (other, OWNER.password_hash))
        self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner')",
                 (library, other))
        registry = HandlerRegistry()
        registry.register(backup_jobs.BACKUP_KIND, self.lane.backup)
        changes = {
            "demoted": ("UPDATE prks.library_memberships SET role = 'reader' WHERE library_id = %s AND user_id = %s",
                        (library, owner)),
            "disabled": ("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (owner,)),
            # Last: the removal ends the actor's session with the membership.
            "removed": ("DELETE FROM prks.library_memberships WHERE library_id = %s AND user_id = %s",
                        (library, owner)),
        }
        for name, (change, params) in changes.items():
            with self.subTest(change=name):
                self.sql("DELETE FROM prks.backup_runs")
                job_id = backup_jobs.request_backup(self.db, self.actor.context)
                self.assertIsNotNone(job_id)
                self.sql("DELETE FROM prks.jobs WHERE kind <> %s", (backup_jobs.BACKUP_KIND,))
                job = queue.claim(self.db, "test", lease=timedelta(minutes=5))
                assert job is not None
                changed: list[bool] = []
                try:
                    with mock.patch.object(backup_jobs.security_events, "record") as record:
                        outcome = runner.run_job(self.db, job, registry=registry, lease=timedelta(minutes=5),
                                                 heartbeat_every=timedelta(hours=1),
                                                 on_start=self.change_at_first_phase(change, params, changed))
                    self.assertEqual(record.call_args_list, [
                        mock.call(Event.ACCESS_GRANTED, SecurityOutcome.SUCCESS, reason="admin_library",
                                  actor=owner, library=library),
                        mock.call(Event.BACKUP_CREATE, SecurityOutcome.REFUSED, reason="originator_refused",
                                  actor=owner, library=library),
                    ])
                    self.assertEqual(changed, [True])  # the change came after the start check
                    self.assertIs(outcome, runner.Outcome.FAILED)
                    self.assertEqual(
                        self.sql("SELECT state, last_error, progress FROM prks.jobs WHERE id = %s", (job_id,)),
                        [{"state": "failed", "last_error": "BackupFailed", "progress": None}])
                    self.assertEqual([(r["state"], r["error_code"]) for r in self.runs()],
                                     [("failed", "originator_refused")])
                    self.assertEqual(os.listdir(backup_jobs.archive_dir(self.storage.root)), [])
                finally:
                    self.sql("DELETE FROM prks.jobs")
                    self.sql("UPDATE prks.users SET disabled_at = NULL WHERE id = %s", (owner,))
                    self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner') "
                             "ON CONFLICT (library_id, user_id) DO UPDATE SET role = 'owner'",
                             (library, owner))

    def test_a_refused_backup_whose_archive_cannot_be_removed_stays_refused_and_is_never_offered(self) -> None:
        directory = backup_jobs.archive_dir(self.storage.root)
        self.assertIsNotNone(backup_jobs.request_backup(self.db, self.actor.context))
        run = self.claim_backup_job()
        refused = backup.BackupFailed("originator_refused", "refused")
        unlink = os.unlink

        def undeletable_archive(path: str) -> None:
            if os.path.dirname(path) == directory:
                raise OSError(errno.EROFS, "Read-only file system", path)
            unlink(path)

        # The second check runs in the publish transaction, once the archive is complete.
        with mock.patch.object(backup, "_check_originator", side_effect=[None, refused]), \
                mock.patch.object(backup.os, "unlink", side_effect=undeletable_archive), \
                mock.patch.object(backup_jobs.security_events, "record") as record, \
                self.assertLogs(backup_jobs.LOGGER, "WARNING"), \
                self.assertRaises(backup.BackupFailed) as caught:
            self.lane.backup(run)
        self.assertIs(caught.exception, refused)
        self.assertEqual([call for call in record.call_args_list if call.args[0] is Event.BACKUP_CREATE], [
            mock.call(Event.BACKUP_CREATE, SecurityOutcome.REFUSED, reason="originator_refused",
                      actor=self.actor.context.user_id, library=self.actor.library_id)])
        (failed,) = self.runs()
        self.assertEqual((failed["state"], failed["error_code"]), ("failed", "originator_refused"))
        self.assertEqual(os.listdir(directory), [f"{failed['id']}.prks-backup"])
        self.assertIsNone(
            backup_jobs.published_archive(self.db, self.actor.context, self.storage.root, failed["id"]))
        self.lane.tick(self.db)
        self.assertEqual(os.listdir(directory), [])

    def test_a_backup_job_without_an_originator_runs_nothing(self) -> None:
        self.assertIsNotNone(backup_jobs.request_backup(self.db, self.actor.context))
        self.sql("UPDATE prks.jobs SET created_by = NULL")
        run = self.claim_backup_job()
        with self.assertRaises(ValueError):
            self.lane.backup(run)
        self.assertEqual(self.runs(), [])

    def test_a_backup_requested_while_one_runs_is_not_queued_again(self) -> None:
        first = backup_jobs.request_backup(self.db, self.actor.context)
        run = self.claim_backup_job()
        self.assertEqual(run.job.id, first)
        self.assertIsNone(backup_jobs.request_backup(self.db, self.actor.context))
        self.lane.backup(run)
        self.assertTrue(queue.complete(self.db, run.job))
        self.assertIsNotNone(backup_jobs.request_backup(self.db, self.actor.context))

    def test_a_request_racing_another_through_its_claim_queues_nothing(self) -> None:
        # A checks and finds nothing, B queues a backup and a worker claims it,
        # then A inserts: without the request lock A's job would be a second backup.
        checked, resume = threading.Event(), threading.Event()
        enqueue = queue.enqueue_library_job
        results: dict[str, Any] = {}
        errors: dict[str, BaseException] = {}

        def paused_enqueue(*args: Any, **kwargs: Any) -> Any:
            if threading.current_thread().name == "A":
                checked.set()
                resume.wait(30)
            return enqueue(*args, **kwargs)

        def request(name: str) -> None:
            try:
                results[name] = backup_jobs.request_backup(self.db, self.actor.context)
            except BaseException as error:  # surfaced below; a thread would swallow it
                errors[name] = error

        with mock.patch.object(backup_jobs.queue, "enqueue_library_job", side_effect=paused_enqueue):
            a = threading.Thread(target=request, args=("A",), name="A")
            a.start()
            self.assertTrue(checked.wait(30))
            b = threading.Thread(target=request, args=("B",), name="B")
            b.start()
            deadline = time.monotonic() + 5
            while b.is_alive() and not self.request_lock_waiters() and time.monotonic() < deadline:
                time.sleep(0.01)
            if not b.is_alive():  # B got through while A was between its check and insert
                self.claim_backup_job()
            resume.set()
            a.join(30)
            b.join(30)
        self.assertFalse(a.is_alive() or b.is_alive(), "both requests must finish")
        self.assertEqual(errors, {})
        self.assertEqual(set(results), {"A", "B"})
        jobs = self.sql("SELECT state FROM prks.jobs WHERE kind = %s", (backup_jobs.BACKUP_KIND,))
        self.assertEqual(len(jobs), 1, f"one backup, not one per request: {results}")
        self.assertEqual(sum(value is not None for value in results.values()), 1)

    def request_lock_waiters(self) -> int:
        return int(self.sql("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                            " AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")[0]["n"])

    def test_readers_cannot_queue_a_backup(self) -> None:
        with self.assertRaises(AccessRefused):
            backup_jobs.request_backup(self.db, self.reader_context())

    def test_attach_registers_the_job_and_the_idle_task(self) -> None:
        registry = HandlerRegistry()
        backup_jobs.attach(registry, self.objects, self.storage.root)
        self.assertIn(backup_jobs.BACKUP_KIND, registry.kinds())
        self.assertEqual(len(registry.idle_tasks()), 1)

    def test_a_database_outage_in_recovery_is_a_database_error_the_worker_survives(self) -> None:
        down = psycopg.OperationalError("connection refused")
        with mock.patch.object(backup_jobs, "recover_now", side_effect=down):
            with self.assertRaises(DatabaseError) as caught:
                self.lane.tick(self.db)
        self.assertIs(caught.exception.__cause__, down)
        with mock.patch.object(backup_jobs, "recover_now", side_effect=PermissionError("denied")):
            self.lane.tick(self.db)  # logged; the next interval retries
        self.lane.tick(self.db)

    def test_the_idle_task_recovers_runs_and_removes_unpublished_archives(self) -> None:
        directory = backup_jobs.archive_dir(self.storage.root)
        published = self.backup(library_id=None)
        os.replace(published.path, os.path.join(directory, os.path.basename(published.path)))
        crashed = self.sql("INSERT INTO prks.backup_runs (library_id, locked_until) "
                           "VALUES (%s, now() - interval '1 s') RETURNING id", (self.actor.library_id,))[0]["id"]
        unknown = uuid.uuid4()
        for run_id in (crashed, unknown):
            with open(os.path.join(directory, f"{run_id}.prks-backup"), "wb") as handle:
                handle.write(b"partial")
        with open(os.path.join(directory, "notes.txt"), "wb") as handle:
            handle.write(b"not ours")
        self.lane.tick(self.db)
        self.assertEqual(sorted(os.listdir(directory)),
                         sorted([os.path.basename(published.path), "notes.txt"]))
        states = {row["id"]: row["state"] for row in self.runs()}
        self.assertEqual(states[crashed], "failed")


    def test_a_published_archive_is_offered_and_kept_for_24_hours_only(self) -> None:
        kept, run_id = self.published_archive_file()
        self.assertEqual(self.offered(run_id), kept)
        stranger = provision_actor(self.db, name="Other")
        self.assertIsNone(backup_jobs.published_archive(self.db, stranger.context, self.storage.root, run_id))
        self.finished(run_id, "23 hours 59 minutes")
        self.assertEqual(self.offered(run_id), kept)
        self.lane.tick(self.db)
        self.assertTrue(os.path.exists(kept))
        self.finished(run_id, "24 hours 1 minute")
        self.assertIsNone(backup_jobs.published_archive(self.db, self.actor.context, self.storage.root, run_id))
        self.lane.tick(self.db)
        self.assertFalse(os.path.exists(kept))
        self.assertEqual({row["id"]: row["state"] for row in self.runs()}[run_id], "published")

    def test_a_failed_archive_removal_leaves_every_other_removal_running(self) -> None:
        kept, run_id = self.published_archive_file()
        self.finished(run_id, "25 hours")
        orphan = os.path.join(os.path.dirname(kept), f"ffffffff-ffff-4fff-bfff-{'f' * 12}.prks-backup")
        abandoned_copy = os.path.join(backup_jobs.restore_dir(self.storage.root), f"{uuid.uuid4()}.upload")
        old_upload = staged.staged_path(self.storage.root, "e" * 32, "U-1")
        for path in (orphan, abandoned_copy, old_upload):
            with open(path, "wb") as handle:
                handle.write(b"x")
        two_hours_ago = time.time() - 2 * 60 * 60
        os.utime(old_upload, (two_hours_ago, two_hours_ago))
        unlink = os.unlink

        def undeletable_first_archive(path: str) -> None:
            if path == kept:
                raise PermissionError(13, "Permission denied", path)
            unlink(path)

        with mock.patch.object(backup_jobs.os, "unlink", side_effect=undeletable_first_archive), \
                self.assertLogs(backup_jobs.LOGGER, "WARNING") as logs:
            self.lane.tick(self.db)
        self.assertEqual([os.path.exists(path) for path in (kept, orphan, abandoned_copy, old_upload)],
                         [True, False, False, False])
        self.assertEqual(logs.output, [f"WARNING:{backup_jobs.LOGGER.name}:maintenance_sweep_incomplete "
                                       "sweep=archives reason=EACCES count=1"])
        self.lane.tick(self.db)
        self.assertFalse(os.path.exists(kept))

    def offered(self, run_id: uuid.UUID) -> str:
        archive = backup_jobs.published_archive(self.db, self.actor.context, self.storage.root, run_id)
        assert archive is not None
        return archive.path

    def published_archive_file(self) -> tuple[str, uuid.UUID]:
        published = self.backup(library_id=None)
        kept = os.path.join(backup_jobs.archive_dir(self.storage.root), os.path.basename(published.path))
        os.replace(published.path, kept)
        return kept, uuid.UUID(os.path.basename(kept).split(".")[0])

    def finished(self, run_id: uuid.UUID, age: str) -> None:
        self.sql("UPDATE prks.backup_runs SET finished_at = now() - %s::interval WHERE id = %s", (age, run_id))


class RestoreCopyTests(BackupTestCase):
    def test_a_live_copy_is_kept_and_a_dead_ones_copy_is_removed(self) -> None:
        source = os.path.join(self.staging_root(), "archive.prks-backup")
        with open(source, "wb") as handle:
            handle.write(b"archive bytes")
        directory = backup_jobs.restore_dir(self.storage.root)
        with backup_jobs.private_copy(source, self.storage.root) as private:
            self.assertEqual(os.path.dirname(private), directory)
            self.assertEqual(stat.S_IMODE(os.stat(private).st_mode), 0o600)
            with open(private, "rb") as handle:
                self.assertEqual(handle.read(), b"archive bytes")
            self.assertEqual(backup_jobs.prune_restore_copies(self.storage.root), 0)
            self.assertTrue(os.path.exists(private))
        self.assertEqual(os.listdir(directory), [])
        # A copy whose process died before its cleanup holds no lock.
        stranded = os.path.join(directory, f"{uuid.uuid4()}.upload")
        with open(stranded, "wb") as handle:
            handle.write(b"left behind")
        with open(os.path.join(directory, "notes.txt"), "wb") as handle:
            handle.write(b"not ours")
        backup_jobs.recover_now(self.conninfo, self.storage.root)
        self.assertEqual(os.listdir(directory), ["notes.txt"])

    def test_the_maintenance_pass_keeps_a_staged_upload_for_one_hour_only(self) -> None:
        older = staged.staged_path(self.storage.root, "0" * 32, "U-1")
        younger = staged.staged_path(self.storage.root, "1" * 32, "U-1")
        for path, minutes in ((older, 61), (younger, 59)):
            with open(path, "wb") as handle:
                handle.write(b"staged")
            moment = time.time() - minutes * 60
            os.utime(path, (moment, moment))
        self.assertEqual((staged.find_staged(self.storage.root, "0" * 32, "U-1"),
                          staged.find_staged(self.storage.root, "1" * 32, "U-1")), (None, younger))
        backup_jobs.recover_now(self.conninfo, self.storage.root)
        self.assertEqual(os.listdir(staged.staged_dir(self.storage.root)), [os.path.basename(younger)])

    def staging_root(self) -> str:
        path = tempfile.mkdtemp(prefix="prks-pg-copy-")
        self.addCleanup(shutil.rmtree, path, True)
        return path


class AdminBackupRestoreTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.database(), self.new_root("lib")
        self.boot = self.bootstrap(self.name, self.root)
        self.out = os.path.join(self.tmp, "out")
        os.mkdir(self.out)

    def open_db(self) -> Database:
        return Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0))

    def run_cli(self, *argv: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(admin.security_events, "record", wraps=admin.security_events.record) as record:
            code = admin.main([*argv, "--root", self.root, "--testing"], environ={}, stdout=out, stderr=err,
                              open_database=lambda _env: self.open_db())
        self.events = [(call.args[0], call.args[1], call.kwargs.get("reason"), call.kwargs.get("library"),
                        call.kwargs.get("actor")) for call in record.call_args_list
                       if call.args[0] in (Event.BACKUP_CREATE, Event.BACKUP_RESTORE, Event.CONTROL_REFUSED)]
        return code, out.getvalue(), err.getvalue()

    def sql(self, statement: str, params: Any = None) -> list[Any]:
        with psycopg.connect(self.harness.fixture_conninfo(self.name), autocommit=True) as conn:
            cursor = conn.execute(statement.encode(), params)
            return cursor.fetchall() if cursor.description else []

    def test_backup_then_restore_round_trips_the_library(self) -> None:
        self.sql("INSERT INTO prks.library_settings (library_id, key, value) VALUES (%s, 'theme', 'Before')",
                 (self.boot.library_id,))
        code, out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual((code, err), (admin.EXIT_OK, ""), err)
        self.assertEqual(self.events, [(Event.BACKUP_CREATE, SecurityOutcome.SUCCESS, None, self.boot.library_id,
                                        None)])
        (archive,) = os.listdir(self.out)
        self.assertIn(archive, out)
        self.sql("UPDATE prks.library_settings SET value = 'After'")
        code, out, err = self.run_cli("restore", "--library", self.boot.library_id,
                                      "--archive", os.path.join(self.out, archive), "--owner", OWNER.login_name)
        self.assertEqual((code, err), (admin.EXIT_OK, ""), err)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.SUCCESS, None, self.boot.library_id,
                                        None)])
        self.assertIn("epoch 2", out)
        self.assertEqual(self.sql("SELECT value FROM prks.library_settings"), [("Before",)])
        # The private copy is gone; nothing is left in the restore staging directory.
        self.assertEqual(os.listdir(os.path.join(self.root, ".prks-maintenance", "restore")), [])

    def test_a_committed_restore_stays_a_success_when_its_copy_cannot_be_removed(self) -> None:
        self.sql("INSERT INTO prks.library_settings (library_id, key, value) VALUES (%s, 'theme', 'Before')",
                 (self.boot.library_id,))
        code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual(code, admin.EXIT_OK, err)
        (archive,) = os.listdir(self.out)
        self.sql("UPDATE prks.library_settings SET value = 'After'")
        copies = os.path.join(self.root, ".prks-maintenance", "restore")
        unlink = os.unlink

        def failing_copy_removal(path: str) -> None:
            if os.path.dirname(path) == copies and path.endswith(".upload"):
                raise OSError(errno.EIO, "I/O error", path)
            unlink(path)

        with mock.patch.object(backup_jobs.os, "unlink", side_effect=failing_copy_removal), \
                self.assertLogs(backup_jobs.LOGGER, "WARNING") as logs:
            code, out, err = self.run_cli("restore", "--library", self.boot.library_id,
                                          "--archive", os.path.join(self.out, archive), "--owner", OWNER.login_name)
        self.assertEqual((code, err), (admin.EXIT_OK, ""), err)
        self.assertIn("epoch 2", out)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.SUCCESS, None, self.boot.library_id,
                                        None)])
        self.assertEqual(self.sql("SELECT value FROM prks.library_settings"), [("Before",)])
        self.assertEqual(self.sql("SELECT state FROM prks.restore_runs"), [("committed",)])
        self.assertEqual(logs.output, [f"WARNING:{backup_jobs.LOGGER.name}:restore_copy_remove_failed error_type=OSError"])
        self.assertEqual(backup_jobs.prune_restore_copies(self.root), 1)
        self.assertEqual(os.listdir(copies), [])

    def test_a_root_holding_a_sqlite_catalogue_refuses_both_commands_and_records_it(self) -> None:
        code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual(code, admin.EXIT_OK, err)
        (archive,) = os.listdir(self.out)
        with open(os.path.join(self.root, object_jobs.SQLITE_CATALOGUES[0]), "wb"):
            pass
        for command, extra, event in (
                ("backup", ("--out", self.out), Event.BACKUP_CREATE),
                ("restore", ("--archive", os.path.join(self.out, archive), "--owner", OWNER.login_name),
                 Event.BACKUP_RESTORE)):
            with self.subTest(command=command):
                code, _out, err = self.run_cli(command, "--library", self.boot.library_id, *extra)
                self.assertEqual(code, admin.EXIT_REFUSED, err)
                self.assertIn("SQLite catalogue", err)
                self.assertEqual(self.events, [(event, SecurityOutcome.REFUSED, "sqlite_catalogue",
                                                self.boot.library_id, None)])
        self.assertEqual(os.listdir(self.out), [archive])

    def test_a_committed_restore_stays_a_success_when_its_archive_cannot_be_closed(self) -> None:
        from backend.domain.maintenance.archive import Archive

        self.sql("INSERT INTO prks.library_settings (library_id, key, value) VALUES (%s, 'theme', 'Before')",
                 (self.boot.library_id,))
        code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual(code, admin.EXIT_OK, err)
        (archive,) = os.listdir(self.out)
        self.sql("UPDATE prks.library_settings SET value = 'After'")
        close = Archive.close

        def failing_close(opened: Archive) -> None:
            close(opened)
            raise OSError(errno.EIO, "I/O error")

        with mock.patch.object(Archive, "close", failing_close), \
                self.assertLogs(restore.LOGGER, "WARNING") as logs:
            code, out, err = self.run_cli("restore", "--library", self.boot.library_id,
                                          "--archive", os.path.join(self.out, archive), "--owner", OWNER.login_name)
        self.assertEqual((code, err), (admin.EXIT_OK, ""), err)
        self.assertIn("epoch 2", out)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.SUCCESS, None, self.boot.library_id,
                                        None)])
        self.assertEqual(self.sql("SELECT value FROM prks.library_settings"), [("Before",)])
        self.assertEqual(self.sql("SELECT state FROM prks.restore_runs"), [("committed",)])
        self.assertIn(f"WARNING:{restore.LOGGER.name}:restore_archive_close_failed error_type=OSError", logs.output)

    def pairing(self, name: str, root: str) -> tuple[Any, bytes, list[Any]]:
        tokens = self.sql_in(name, "SELECT id, consumed_at, revoked_at FROM prks.bootstrap_tokens ORDER BY id")
        return self.instance(name), self.marker_bytes(root), tokens

    def sql_in(self, name: str, statement: str) -> list[Any]:
        with psycopg.connect(self.harness.conninfo(name), autocommit=True) as conn:
            return conn.execute(statement.encode()).fetchall()

    def restore_into(self, name: str, root: str, library_id: str, user_id: str, archive: str) -> None:
        storage = object_jobs.root_storage(root)
        assert storage is not None
        result = restore.restore_library(self.harness.conninfo(name), storage, archive, library_id,
                                         owner_user_id=user_id, staging_dir=backup_jobs.restore_dir(root))
        self.assertEqual(result.epoch, 2)

    def test_a_restore_never_touches_setup_the_root_claim_or_the_start_generation(self) -> None:
        # §13.3 bootstrap tests (moved from #626): same instance and a new one.
        code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual(code, admin.EXIT_OK, err)
        (archive,) = os.listdir(self.out)
        path = os.path.join(self.out, archive)
        before = self.pairing(self.name, self.root)
        self.assertEqual(before[0]["setup_state"], "ready")
        self.restore_into(self.name, self.root, self.boot.library_id, self.boot.user_id, path)
        self.assertEqual(self.pairing(self.name, self.root), before)

        other_name, other_root = self.database("other"), self.new_root("other")
        other = self.bootstrap(other_name, other_root)
        other_before = self.pairing(other_name, other_root)
        self.restore_into(other_name, other_root, other.library_id, other.user_id, path)
        self.assertEqual(self.pairing(other_name, other_root), other_before)
        self.assertEqual(self.pairing(self.name, self.root), before)

    def test_restore_refusals_name_the_reason(self) -> None:
        code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual(code, admin.EXIT_OK, err)
        (archive,) = os.listdir(self.out)
        path = os.path.join(self.out, archive)
        code, _out, err = self.run_cli("restore", "--library", self.boot.library_id, "--archive", path,
                                       "--owner", "nobody")
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn("No account has that login.", err)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.REFUSED, "no_account",
                                        self.boot.library_id, None)])
        code, _out, err = self.run_cli("restore", "--library", "PrivateResearch", "--archive", path,
                                       "--owner", "nobody")
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.REFUSED, "no_account", None, None)])
        # A database failure in the owner lookup is not a missing login.
        with mock.patch.object(admin, "_OWNER_ID_SQL", "SELECT missing_column FROM prks.users WHERE %s IS NULL"):
            code, _out, err = self.run_cli("restore", "--library", self.boot.library_id, "--archive", path,
                                           "--owner", OWNER.login_name)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn("The database could not be reached", err)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.FAILURE, "internal_error",
                                        self.boot.library_id, None)])
        with mock.patch.object(restore, "restore_library", side_effect=_privilege_refused_restore()):
            code, _out, err = self.run_cli("restore", "--library", self.boot.library_id, "--archive", path,
                                           "--owner", OWNER.login_name)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertEqual(self.events, [
            (Event.BACKUP_RESTORE, SecurityOutcome.FAILURE, "restore_failed", self.boot.library_id, None),
            (Event.CONTROL_REFUSED, SecurityOutcome.REFUSED, "database_privilege", self.boot.library_id, None)])
        self.sql("UPDATE prks.libraries SET maintenance = 'rebuild', maintenance_run = gen_random_uuid()")
        code, _out, err = self.run_cli("restore", "--library", self.boot.library_id, "--archive", path,
                                       "--owner", OWNER.login_name)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn("(MAINTENANCE)", err)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.FAILURE, "MAINTENANCE",
                                        self.boot.library_id, None)])
        code, _out, err = self.run_cli("restore", "--library", self.boot.library_id,
                                       "--archive", os.path.join(self.out, "missing"), "--owner", OWNER.login_name)
        self.assertEqual(code, admin.EXIT_USAGE)

    def test_a_full_disk_while_copying_the_archive_is_a_clean_refusal(self) -> None:
        code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual(code, admin.EXIT_OK, err)
        (archive,) = os.listdir(self.out)

        def disk_full(*_args: Any, **_kwargs: Any) -> None:
            raise OSError(errno.ENOSPC, "No space left on device", "/secret/path")

        with mock.patch.object(backup_jobs.shutil, "copyfileobj", side_effect=disk_full):
            code, _out, err = self.run_cli("restore", "--library", self.boot.library_id,
                                           "--archive", os.path.join(self.out, archive), "--owner", OWNER.login_name)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn("could not be copied into the data root (ENOSPC)", err)
        self.assertEqual(self.events, [(Event.BACKUP_RESTORE, SecurityOutcome.FAILURE, "ENOSPC",
                                        self.boot.library_id, None)])
        self.assertNotIn("/secret/path", err)
        self.assertEqual(os.listdir(backup_jobs.restore_dir(self.root)), [])
        self.assertEqual(self.sql("SELECT count(*) FROM prks.restore_runs")[0][0], 0)

    def test_a_failed_backup_whose_archive_cannot_be_removed_prints_its_own_refusal(self) -> None:
        unlink = os.unlink

        def undeletable_archive(path: str) -> None:
            if os.path.dirname(path) == os.path.realpath(self.out):
                raise PermissionError(errno.EACCES, "Permission denied", path)
            unlink(path)

        with mock.patch.object(backup, "_verify_archive", side_effect=backup.BackupFailed("verify", "Not readable.")), \
                mock.patch.object(backup.os, "unlink", side_effect=undeletable_archive), \
                self.assertLogs(backup_jobs.LOGGER, "WARNING"):
            code, out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", self.out)
        self.assertEqual((code, out, err.strip()), (admin.EXIT_REFUSED, "", "backup: Not readable."))
        self.assertEqual(self.events, [(Event.BACKUP_CREATE, SecurityOutcome.FAILURE, "verify", self.boot.library_id,
                                        None)])
        self.assertEqual(self.sql("SELECT state, error_code FROM prks.backup_runs"), [("failed", "verify")])

    def test_backup_refuses_the_directories_the_worker_sweeps(self) -> None:
        for managed in (backup_jobs.archive_dir(self.root), backup_jobs.restore_dir(self.root),
                        os.path.join(self.root, backup_jobs.MAINTENANCE_DIRNAME)):
            with self.subTest(managed=managed):
                code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", managed)
                self.assertEqual(code, admin.EXIT_USAGE)
                self.assertIn(".prks-maintenance", err)
                self.assertEqual(os.listdir(backup_jobs.archive_dir(self.root)), [])
        self.assertEqual(self.events, [])

    def test_backup_refuses_another_spelling_of_the_swept_directory(self) -> None:
        from unittest import mock

        # A case-insensitive volume keeps the spelling it was given; an unresolved "." stands in for that here.
        alias = os.path.join(self.root, ".", os.path.relpath(backup_jobs.archive_dir(self.root), self.root))
        with mock.patch.object(admin.os.path, "realpath", side_effect=lambda path: path):
            code, _out, err = self.run_cli("backup", "--library", self.boot.library_id, "--out", alias)
        self.assertEqual(code, admin.EXIT_USAGE)
        self.assertIn(".prks-maintenance", err)
        self.assertEqual(os.listdir(backup_jobs.archive_dir(self.root)), [])

    def test_backup_refuses_a_missing_out_directory_and_an_unknown_library(self) -> None:
        code, _out, _err = self.run_cli("backup", "--library", self.boot.library_id,
                                        "--out", os.path.join(self.out, "nope"))
        self.assertEqual(code, admin.EXIT_USAGE)
        code, _out, err = self.run_cli("backup", "--library", "LIB-" + "0" * 32, "--out", self.out)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn("does not exist", err)
        ((event, outcome, _reason, library, actor),) = self.events
        self.assertEqual((event, outcome, library, actor),
                         (Event.BACKUP_CREATE, SecurityOutcome.FAILURE, "LIB-" + "0" * 32, None))
        code, _out, err = self.run_cli("backup", "--library", "not-a-library", "--out", self.out)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn("That is not a Library id.", err)
        self.assertEqual(self.events, [(Event.BACKUP_CREATE, SecurityOutcome.REFUSED, "invalid_library", None, None)])
