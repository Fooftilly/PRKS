"""Restore R2 to R5 and recovery (L-B-1 #639; §11.4, §13.3).

§13.3 "Restore commit protocol": a committed restore replaces the Library's
rows atomically, advances the epoch, cancels the Library's jobs, holds the
objects only the old catalogue named (and keeps the holds of an earlier
restore), and queues the rebuild, cleanup and sweep in the same transaction.
Every abort after R2 (a fault in R4, ``53100``, a lost lease, a drain
timeout) leaves the Library as it was, clears the flag the run set, and fails
the run with its reason. Recovery fails runs whose lease expired, never
takes over a restore that reached R3, and drops staging schemas of runs that
are no longer live.
"""

from __future__ import annotations

import io
import shutil
import tempfile
import time
import uuid
from collections.abc import Callable
from typing import Any, Optional
from unittest import mock

import psycopg
from psycopg import errors

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.identity.authorization import AccessRefused
from backend.domain.maintenance import backup, restore
from backend.domain.maintenance.connection import maintenance_connection
from backend.domain.maintenance.restore import RestoreFailed, RestoreResult
from backend.domain.maintenance.staging import staging_schema
from backend.domain.objects import lifecycle
from backend.domain.objects.lifecycle import Settled
from backend.domain.processing import commands as processing
from backend.storage.objects import LocalFilesystemStorage, StorageKey
from tests.pg.facade_context import provision_actor
from tests.pg.harness import fixture_rows, instance_scope
from tests.pg.test_backup_export import BackupTestCase
from backend.domain.organization import tag_commands
from backend.domain.works import work_commands


class RestoreTestCase(BackupTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.staging_dir = tempfile.mkdtemp(prefix="prks-pg-restore-")
        self.addCleanup(shutil.rmtree, self.staging_dir, True)

    def restore(self, path: str, *, library_id: Optional[str] = None, owner: Optional[str] = None,
                hooks: Optional[dict[str, Callable[[], None]]] = None, **kwargs: Any) -> RestoreResult:
        return restore.restore_library(
            self.conninfo, self.objects, path, library_id or self.actor.library_id,
            owner_user_id=owner or self.actor.user_id, staging_dir=self.staging_dir, hooks=hooks, **kwargs)

    def refused(self, path: str, reason: str, **kwargs: Any) -> RestoreFailed:
        with self.assertRaises(RestoreFailed) as caught:
            self.restore(path, **kwargs)
        self.assertEqual(caught.exception.reason, reason, caught.exception.message)
        return caught.exception

    def library_row(self, library_id: Optional[str] = None) -> dict[str, Any]:
        return self.sql("SELECT maintenance, maintenance_run, epoch, search_folding FROM prks.libraries "
                        "WHERE id = %s", (library_id or self.actor.library_id,))[0]

    def restore_runs(self) -> list[dict[str, Any]]:
        return self.sql("SELECT id, state, phase, error_code, error_message FROM prks.restore_runs "
                        "ORDER BY started_at")

    def work_ids(self) -> list[str]:
        return [row["id"] for row in self.sql("SELECT id FROM prks.works WHERE library_id = %s ORDER BY id",
                                              (self.actor.library_id,))]

    def staging_schemas(self) -> list[str]:
        return [row["nspname"] for row in self.sql(
            "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'restore\\_%%' ORDER BY nspname")]

    def jobs(self) -> list[dict[str, Any]]:
        return self.sql("SELECT kind, state, library_epoch, last_error FROM prks.jobs ORDER BY created_at, kind")

    def assert_unchanged_after_abort(self, works: list[str], epoch: int, reason: str) -> None:
        self.assertEqual(self.work_ids(), works)
        library = self.library_row()
        self.assertEqual((library["maintenance"], library["maintenance_run"], library["epoch"]),
                         (None, None, epoch))
        (run,) = self.restore_runs()
        self.assertEqual((run["state"], run["error_code"]), ("failed", reason))
        self.assertEqual(self.staging_schemas(), [])
        self.assertEqual(self.advisory_locks(), 0)

    def advisory_locks(self) -> int:
        return int(self.sql("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory'"
                            " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")[0]["n"])

    def recover(self) -> restore.Recovered:
        with maintenance_connection(self.conninfo) as conn:
            return restore.recover(conn)

    def expire_lease(self) -> None:
        self.sql("UPDATE prks.restore_runs SET locked_until = now() - interval '1 second' "
                 "WHERE state = 'running'")


class CommitTests(RestoreTestCase):
    def test_a_refused_staging_drop_after_commit_is_a_control_refusal_and_the_restore_stands(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        archive = self.backup().path
        epoch = self.library_row()["epoch"]
        grant = self.revoke_from_runtime("EXECUTE ON FUNCTION prks.drop_restore_staging(uuid)")
        with mock.patch.object(security_events, "record") as record:
            result = self.restore(archive, actor=self.actor.user_id)
        self.assertEqual((result.epoch, self.library_row()["epoch"]), (epoch + 1, epoch + 1))
        self.assertEqual([run["state"] for run in self.restore_runs()], ["committed"])
        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege",
                                       actor=self.actor.user_id, library=self.actor.library_id)
        self.assertEqual(len(self.staging_schemas()), 1)
        grant()
        self.assertEqual(self.recover().schemas_dropped, 1)

    def test_a_refused_lock_release_is_one_control_refusal_for_the_actor_and_the_restore_stands(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        archive = self.backup().path
        epoch = self.library_row()["epoch"]
        self.refuse_unlock_all()
        with mock.patch.object(security_events, "record") as record:
            result = self.restore(archive, actor=self.actor.user_id)
        self.assertEqual((result.epoch, self.library_row()["epoch"]), (epoch + 1, epoch + 1))
        self.assertEqual([run["state"] for run in self.restore_runs()], ["committed"])
        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege",
                                       actor=self.actor.user_id, library=self.actor.library_id)

    def test_a_refused_lock_release_after_a_malformed_library_names_no_library(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        archive = self.backup().path
        self.refuse_unlock_all()
        for library_id, expected in (("TestLibraryName", None), ("LIB-" + "0" * 32, "LIB-" + "0" * 32)):
            with self.subTest(library_id=library_id), mock.patch.object(security_events, "record") as record:
                self.assertEqual(self.refused(archive, "library_missing", library_id=library_id,
                                              actor=self.actor.user_id).reason, "library_missing")
                record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED,
                                               reason="database_privilege", actor=self.actor.user_id,
                                               library=expected)

    def test_a_refused_lock_release_while_staging_an_upload_is_a_control_refusal_for_the_uploader(self) -> None:
        from backend.domain.maintenance import staged
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        archive = self.backup().path
        root = tempfile.mkdtemp(prefix="prks-pg-stage-")
        self.addCleanup(shutil.rmtree, root, True)
        assert self.actor.user_id is not None

        def receive(path: str) -> None:
            shutil.copyfile(archive, path)

        self.refuse_unlock_all()
        with mock.patch.object(security_events, "record") as record:
            result = staged.stage_archive(self.conninfo, root, self.actor.user_id, self.actor.library_id,
                                          self.staging_dir, receive)
        self.assertIsNotNone(staged.find_staged(root, result.token, self.actor.user_id))
        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege",
                                       actor=self.actor.user_id, library=self.actor.library_id)

    def test_a_restore_replaces_the_library_and_queues_its_follow_up_work(self) -> None:
        kept = self.put(b"%PDF-kept")
        kept_work = self.create(kept)
        tag = tag_commands.create(self.db, self.ctx, "Philosophy")
        tag_commands.tag_work(self.db, self.ctx, kept_work, tag["id"])
        archive = self.backup().path
        tags_then = self.sql("SELECT id, name, name_key FROM prks.tags ORDER BY id")
        # After the backup: a new Work with a new object, an edit, and a delete.
        later = self.put(b"%PDF-later")
        later_work = self.create(later)
        self.sql("UPDATE prks.works SET title = 'Edited' WHERE id = %s", (kept_work,))
        self.sql("DELETE FROM prks.work_tags")
        queued = self.sql("INSERT INTO prks.jobs (library_id, library_epoch, kind) VALUES (%s, 1, 'test.kind') "
                          "RETURNING id", (self.actor.library_id,))[0]["id"]
        running = self.sql("INSERT INTO prks.jobs (library_id, library_epoch, kind, state, attempts, lease_id,"
                           " locked_by, locked_until) VALUES (%s, 1, 'test.kind', 'running', 1,"
                           " gen_random_uuid(), 'w', now() + interval '1 hour') RETURNING id",
                           (self.actor.library_id,))[0]["id"]
        result = self.restore(archive)
        held = self.sql("SELECT state, lease_id, locked_by, locked_until FROM prks.jobs WHERE id = %s", (running,))
        self.assertEqual(held, [{"state": "cancelled", "lease_id": None, "locked_by": None, "locked_until": None}])
        self.assertEqual(self.work_ids(), [kept_work])
        self.assertEqual(self.sql("SELECT title FROM prks.works WHERE id = %s", (kept_work,))[0]["title"],
                         "Created")
        self.assertEqual(self.sql("SELECT id, name, name_key FROM prks.tags ORDER BY id"), tags_then)
        self.assertEqual(len(self.sql("SELECT 1 FROM prks.work_tags")), 1)
        library = self.library_row()
        self.assertEqual((library["maintenance"], library["maintenance_run"], library["epoch"],
                          library["search_folding"]), (None, None, 2, None))
        self.assertEqual(result.epoch, 2)
        # The object only the old catalogue named is held, never cleaned up.
        self.assertEqual(result.objects_held, 1)
        claim = self.claims()[later.key.name]
        self.assertEqual((claim["hold"], claim["library_id"]), (True, self.actor.library_id))
        self.assertNotIn(kept.key.name, self.claims())
        self.assertNotIn(later_work, self.work_ids())
        # The old job is cancelled; the follow-ups are queued at the new epoch.
        self.assertEqual(self.sql("SELECT state, last_error FROM prks.jobs WHERE id = %s", (queued,)),
                         [{"state": "cancelled", "last_error": "restore_superseded"}])
        queued_now = {(row["kind"], row["library_epoch"]) for row in self.jobs() if row["state"] == "queued"}
        self.assertEqual(queued_now, {("derived.rebuild", 2), ("objects.cleanup", None), ("objects.sweep", None)})
        (run,) = self.restore_runs()
        self.assertEqual((run["id"], run["state"], run["phase"], run["error_code"]),
                         (result.run_id, "committed", "commit", None))
        self.assertEqual(self.sql("SELECT 1 FROM prks.restore_run_objects WHERE run_id = %s", (result.run_id,)), [])
        self.assertEqual(self.staging_schemas(), [])
        self.assertEqual(self.advisory_locks(), 0)

    def test_derived_rows_are_deleted_for_the_rebuild(self) -> None:
        work_id = self.create(self.put())
        archive = self.backup().path
        self.sql("INSERT INTO derived.work_search (library_id, work_id, doc, title_norm, people_norm, text_norm) "
                 "VALUES (%s, %s, ''::tsvector, 'x', '', '') ON CONFLICT DO NOTHING", (self.actor.library_id, work_id))
        self.restore(archive)
        self.assertEqual(self.sql("SELECT 1 FROM derived.work_search WHERE library_id = %s",
                                  (self.actor.library_id,)), [])

    def test_holds_survive_a_second_restore_of_the_same_archive(self) -> None:
        self.create(self.put(b"%PDF-archived"))
        archive = self.backup().path
        replaced = self.put(b"%PDF-replaced")
        self.create(replaced)
        self.restore(archive)
        self.assertTrue(self.claims()[replaced.key.name]["hold"])
        # The archive predates the hold, and its catalogue never names the key.
        second = self.restore(archive)
        self.assertEqual(second.epoch, 3)
        self.assertTrue(self.claims()[replaced.key.name]["hold"])
        self.sweep()
        self.assertEqual(lifecycle.retry_claims(self.db, self.objects), {})
        self.assertEqual(self.settle(replaced.key), Settled.HELD)
        self.assertTrue(self.stored(replaced.key.name))

    def restore_over_orphan_claim(self, *, archived_hold: bool, orphan_hold: bool) -> None:
        """An archived Library claim whose key an orphan claim names on the target (#1541)."""
        self.create(self.put(b"%PDF-archived"))
        claimed = self.put(b"%PDF-claimed")
        self.claim(claimed.key, self.actor.library_id, hold=archived_hold)
        archive = self.backup().path
        self.sql("UPDATE prks.object_cleanup_claims SET library_id = NULL, hold = %s WHERE name = %s",
                 (orphan_hold, claimed.key.name))
        self.restore(archive)
        claim = self.claims()[claimed.key.name]
        self.assertEqual((claim["library_id"], claim["hold"]),
                         (self.actor.library_id, archived_hold or orphan_hold))
        exported = self.rows(self.backup(), backup.table_member("prks.object_cleanup_claims"))
        self.assertEqual([(row["name"], row["hold"]) for row in exported],
                         [(claimed.key.name, "t" if archived_hold or orphan_hold else "f")])

    def test_an_archived_claim_takes_over_an_orphan_claim(self) -> None:
        self.restore_over_orphan_claim(archived_hold=False, orphan_hold=False)

    def test_an_archived_hold_takes_over_an_orphan_claim(self) -> None:
        self.restore_over_orphan_claim(archived_hold=True, orphan_hold=False)

    def test_an_orphan_hold_stays_held_when_an_archived_claim_takes_it_over(self) -> None:
        self.restore_over_orphan_claim(archived_hold=False, orphan_hold=True)

    def test_a_staged_object_unlinked_before_the_drain_is_written_again(self) -> None:
        obj = self.put(b"%PDF-reused")
        self.create(obj)
        archive = self.backup().path

        def unlink() -> None:
            self.objects.delete(obj.key)

        self.restore(archive, hooks={restore.HOOK_ENTERED: unlink})
        self.assertTrue(self.objects.verify(obj.key, obj.sha256))

    def test_a_serialization_failure_is_retried(self) -> None:
        self.create(self.put())
        archive = self.backup().path
        attempts: list[int] = []

        def conflict_once() -> None:
            attempts.append(1)
            if len(attempts) == 1:
                raise errors.SerializationFailure("simulated")

        result = self.restore(archive, hooks={restore.HOOK_COMMITTING: conflict_once})
        self.assertEqual(len(attempts), 2)
        self.assertEqual(result.epoch, 2)
        self.assertEqual(self.library_row()["epoch"], 2)

    def test_a_restore_into_a_new_instance_inserts_its_devices(self) -> None:
        obj = self.put(b"%PDF-travelling")
        work_id = self.create(obj)
        self.ledger_row(self.actor, work_id)
        archive = self.backup().path
        name = self.harness.create_database("target")
        self.addCleanup(self.harness.drop_database, name)
        conninfo = self.harness.conninfo(name)
        target_db = Database(DatabaseConfig(conninfo=conninfo, role="test", pool_min=0, pool_max=4))
        self.addCleanup(target_db.close)
        target = provision_actor(target_db, name="New")
        root = tempfile.mkdtemp(prefix="prks-pg-target-")
        self.addCleanup(shutil.rmtree, root, True)
        target_objects = LocalFilesystemStorage(root)
        result = restore.restore_library(conninfo, target_objects, archive, target.library_id,
                                         owner_user_id=target.user_id, staging_dir=self.staging_dir)
        self.assertEqual(result.new_devices, 1)

        def read(statement: str) -> list[dict[str, Any]]:
            return fixture_rows(target_db, statement.encode())

        self.assertEqual(read("SELECT id, library_id FROM prks.works"),
                         [{"id": work_id, "library_id": target.library_id}])
        (op,) = read("SELECT device_id, user_id FROM prks.sync_operations")
        self.assertEqual((op["device_id"], op["user_id"]), (self.actor.device_id, target.user_id))
        (device,) = read(f"SELECT user_id FROM prks.devices WHERE id = '{self.actor.device_id}'")
        self.assertEqual(device["user_id"], target.user_id)
        self.assertIsNotNone(target_objects.stat(StorageKey("asset-objects", obj.key.name)))


    def upload(self, label: str) -> dict[str, Any]:
        data = b"%PDF-1.4\n% " + label.encode() + b"\n%%EOF\n"
        return processing.upload(self.db, self.actor.context, self.objects, upload_key=uuid.uuid4().hex,
                                 filename=f"{label}.pdf", body=io.BytesIO(data), content_length=len(data),
                                 max_bytes=1024 * 1024).item

    def test_queued_imported_and_deleted_processing_items_round_trip(self) -> None:
        queued = self.upload("queued")
        imported = self.upload("imported")
        processing.import_one(self.db, self.actor.context, self.objects, imported["id"])
        deleted = self.upload("deleted")
        processing.delete(self.db, self.actor.context, deleted["id"])
        snapshot = "SELECT id, status, upload_key, object_locator, imported_work_id FROM prks.processing_items ORDER BY id"
        then = self.sql(snapshot)
        queued_key = self.sql("SELECT object_locator FROM prks.processing_items WHERE id = %s",
                              (queued["id"],))[0]["object_locator"]
        archive = self.backup().path
        processing.delete(self.db, self.actor.context, queued["id"])
        later = self.upload("later")
        later_key = self.sql("SELECT object_locator FROM prks.processing_items WHERE id = %s",
                             (later["id"],))[0]["object_locator"]
        self.restore(archive)
        self.assertEqual(self.sql(snapshot), then)
        # The queued item's object is named again; the later upload's is held, never deleted.
        self.assertTrue(self.stored(queued_key))
        # The delete's claim on it was replaced with the archive's claims, which have none.
        self.assertNotIn(queued_key, self.claims())
        self.assertTrue(self.claims()[later_key]["hold"])
        self.sweep()
        self.assertNotIn(queued_key, self.claims())

    def test_a_command_at_the_pre_restore_epoch_is_refused(self) -> None:
        self.create(self.put())
        archive = self.backup().path
        self.restore(archive)
        with self.assertRaises(AccessRefused) as caught:
            tag_commands.create(self.db, self.ctx, "Stale")  # the actor's context still carries epoch 1
        self.assertEqual(caught.exception.refusal.code, "LIBRARY_EPOCH_CHANGED")
        self.assertEqual(self.sql("SELECT 1 FROM prks.tags WHERE name = 'Stale'"), [])


class RefusalTests(RestoreTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create(self.put())
        self.archive = self.backup().path

    def test_only_an_owner_can_restore(self) -> None:
        reader = self.other_actor()
        self.refused(self.archive, "forbidden", owner=reader.user_id)
        self.assertEqual(self.restore_runs(), [])

    def test_a_step_up_that_ran_out_before_the_run_starts_refuses_it(self) -> None:
        def session(proved: str) -> uuid.UUID:
            return self.sql(
                "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at, stepped_up_at) "
                "VALUES (%s, %s, %s, now() + interval '1 hour', " + proved + ") RETURNING id",
                (uuid.uuid4().bytes * 2, self.actor.user_id, self.actor.library_id))[0]["id"]

        for proved in ("NULL", "now() - interval '5 minutes 1 second'"):
            with self.subTest(proved=proved), self.assertRaises(AccessRefused) as caught:
                self.restore(self.archive, step_up_session=session(proved))
            self.assertEqual(caught.exception.refusal.code, "step_up_required")
        ended = session("now()")
        self.sql("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s", (ended,))
        with self.assertRaises(AccessRefused):
            self.restore(self.archive, step_up_session=ended)
        self.assertEqual(self.restore_runs(), [])
        self.assertEqual(self.library_row()["epoch"], 1)
        self.assertEqual(self.restore(self.archive, step_up_session=session("now()")).epoch, 2)

    def test_a_fresh_step_up_in_another_library_does_not_admit_the_restore(self) -> None:
        elsewhere = "LIB-" + "E" * 32
        self.sql("INSERT INTO prks.libraries (id, name) VALUES (%s, 'Elsewhere')", (elsewhere,))
        self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner')",
                 (elsewhere, self.actor.user_id))
        other = self.sql(
            "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at, stepped_up_at) "
            "VALUES (%s, %s, %s, now() + interval '1 hour', now()) RETURNING id",
            (uuid.uuid4().bytes * 2, self.actor.user_id, elsewhere))[0]["id"]
        with self.assertRaises(AccessRefused) as caught:
            self.restore(self.archive, step_up_session=other)
        self.assertEqual(caught.exception.refusal.code, "step_up_required")
        self.assertEqual(self.restore_runs(), [])
        self.assertEqual(self.library_row()["epoch"], 1)
        self.assertEqual(self.work_ids(), [self.work])

    def test_a_step_up_that_runs_out_while_the_run_waits_for_the_session_lock_refuses_it(self) -> None:
        import threading

        proved = self.sql(
            "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at, stepped_up_at) "
            "VALUES (%s, %s, %s, now() + interval '1 hour', now() - interval '4 minutes 59 seconds') "
            "RETURNING id, stepped_up_at + interval '5 minutes' AS deadline",
            (uuid.uuid4().bytes * 2, self.actor.user_id, self.actor.library_id))[0]
        holder = psycopg.connect(self.conninfo)
        self.addCleanup(holder.close)
        instance_scope(holder)
        holder.execute("SELECT 1 FROM prks.sessions WHERE id = %s FOR NO KEY UPDATE", (proved["id"],))
        waited: list[bool] = []

        def release_after_the_proof_runs_out() -> None:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and not waited:
                if self.sql("SELECT count(*) AS n FROM pg_locks WHERE NOT granted "
                            "AND locktype IN ('transactionid', 'tuple')"
                            " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")[0]["n"]:
                    waited.append(True)
                time.sleep(0.01)
            while time.monotonic() < deadline and not self.sql(
                    "SELECT %s < clock_timestamp() AS past", (proved["deadline"],))[0]["past"]:
                time.sleep(0.05)
            holder.rollback()

        releaser = threading.Thread(target=release_after_the_proof_runs_out)
        releaser.start()
        try:
            with self.assertRaises(AccessRefused) as caught:
                self.restore(self.archive, step_up_session=proved["id"])
        finally:
            releaser.join()
        self.assertEqual(waited, [True])
        self.assertEqual(caught.exception.refusal.code, "step_up_required")
        self.assertEqual(self.restore_runs(), [])
        self.assertEqual(self.library_row()["epoch"], 1)

    def test_a_restore_is_refused_while_the_library_is_in_maintenance(self) -> None:
        self.sql("UPDATE prks.libraries SET maintenance = 'rebuild', maintenance_run = %s WHERE id = %s",
                 (uuid.uuid4(), self.actor.library_id))
        self.refused(self.archive, "MAINTENANCE")
        self.assertEqual(self.restore_runs(), [])

    def test_a_running_backup_refuses_r2(self) -> None:
        self.sql("INSERT INTO prks.backup_runs (library_id) VALUES (%s)", (self.actor.library_id,))
        self.refused(self.archive, "backup_running")
        self.assert_unchanged_after_abort([self.work], 1, "backup_running")

    def test_a_backup_that_starts_while_r2_waits_for_the_library_refuses_it(self) -> None:
        import threading

        from backend.domain.maintenance import backup as backup_module

        starting = psycopg.connect(self.conninfo)
        self.addCleanup(starting.close)

        waited: list[bool] = []

        def commit_once_r2_waits() -> None:
            # Commit only after R2 is queued on the row lock, so the test always exercises the wait.
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if self.sql("SELECT count(*) AS n FROM pg_locks WHERE NOT granted "
                            "AND locktype IN ('transactionid', 'tuple')"
                            " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")[0]["n"]:
                    waited.append(True)
                    break
                time.sleep(0.01)
            starting.commit()

        committer = threading.Thread(target=commit_once_r2_waits)

        def backup_starts() -> None:
            # A backup's _start_run, held open: the Library row is locked and its run inserted.
            instance_scope(starting)
            starting.execute(backup_module._START_SQL, (self.actor.library_id,))
            starting.execute(backup_module._INSERT_RUN_SQL, (self.actor.library_id, self.actor.context.user_id, 300))
            committer.start()

        self.refused(self.archive, "backup_running", hooks={restore.HOOK_STAGED: backup_starts})
        committer.join()
        self.assertEqual(waited, [True], "R2 never waited on the Library row")
        self.assertIsNone(self.library_row()["maintenance"])

    def test_a_restore_prepared_at_another_epoch_is_refused_before_its_run(self) -> None:
        self.refused(self.archive, "LIBRARY_EPOCH_CHANGED", expected_epoch=self.library_row()["epoch"] + 1)
        self.assertEqual(self.restore_runs(), [])

    def test_a_restore_that_another_restore_overtakes_is_refused_at_r2(self) -> None:
        epoch = self.library_row()["epoch"]

        def another_restore_commits() -> None:
            # Another restore admitted at the same epoch commits while this one stages.
            self.sql("UPDATE prks.libraries SET epoch = epoch + 1 WHERE id = %s", (self.actor.library_id,))

        self.refused(self.archive, "LIBRARY_EPOCH_CHANGED", expected_epoch=epoch,
                     hooks={restore.HOOK_STAGED: another_restore_commits})
        self.assert_unchanged_after_abort([self.work], epoch + 1, "LIBRARY_EPOCH_CHANGED")

    def test_a_restore_at_the_current_epoch_commits(self) -> None:
        epoch = self.library_row()["epoch"]
        self.assertEqual(self.restore(self.archive, expected_epoch=epoch).epoch, epoch + 1)

    def test_a_backup_whose_lease_expired_does_not_block(self) -> None:
        self.sql("INSERT INTO prks.backup_runs (library_id, locked_until) VALUES (%s, now() - interval '1 s')",
                 (self.actor.library_id,))
        self.assertEqual(self.restore(self.archive).epoch, 2)

    def test_unknown_libraries_are_refused(self) -> None:
        self.refused(self.archive, "library_missing", library_id="LIB-" + "0" * 32)


class ObjectIsolationTests(RestoreTestCase):
    """A key a restore stages stays the restoring Library's until R4 commits it."""

    def setUp(self) -> None:
        super().setUp()
        self.obj = self.put(b"%PDF-older backup")

    def backed_up_then_forgotten(self) -> str:
        """A backup naming the key, which the Library then no longer names or claims."""
        work = self.create(self.obj)
        archive = self.backup().path
        work_commands.delete(self.db, self.ctx, work)
        self.assertIs(self.settle(self.obj.key), Settled.REMOVED)
        self.assertEqual(self.claims(), {})
        return archive

    def test_another_library_cannot_adopt_a_key_staged_for_the_restore(self) -> None:
        archive = self.backed_up_then_forgotten()
        other = self.other_actor()
        refused: list[bool] = []

        def other_library_adopts() -> None:
            # R1 wrote the bytes again; the same key is offered to another Library.
            with self.assertRaises(lifecycle.ObjectMissing):
                self.create(self.obj, ctx=other.context)
            refused.append(True)

        self.restore(archive, hooks={restore.HOOK_STAGED: other_library_adopts})
        self.assertEqual(refused, [True])
        owners = self.sql("SELECT library_id FROM prks.assets WHERE storage_locator = %s", (self.obj.key.name,))
        self.assertEqual([row["library_id"] for row in owners], [self.actor.library_id])

    def test_r4_refuses_a_staged_key_another_library_came_to_hold(self) -> None:
        archive = self.backed_up_then_forgotten()
        other = self.other_actor()

        def other_library_claims() -> None:
            # What adopt()'s fence prevents, written directly: R4 still refuses it.
            self.claim(self.obj.key, other.library_id)

        self.refused(archive, "object_in_other_library", hooks={restore.HOOK_DRAINED: other_library_claims})
        self.assertEqual(self.work_ids(), [])
        self.assertEqual(self.library_row()["maintenance"], None)


class AbortTests(RestoreTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create(self.put())
        self.archive = self.backup().path
        self.later = self.create(self.put(b"%PDF-later"))
        self.before = self.work_ids()

    def test_a_fault_inside_r4_leaves_the_library_as_it_was(self) -> None:
        def fail() -> None:
            raise RuntimeError("injected")

        self.refused(self.archive, "internal", hooks={restore.HOOK_COMMITTING: fail})
        self.assert_unchanged_after_abort(self.before, 1, "internal")
        tag_commands.create(self.db, self.ctx, "Right after")
        # The Library's jobs stay queued, and nothing R4 enqueued survived.
        self.assertEqual({(row["kind"], row["state"], row["library_epoch"]) for row in self.jobs()},
                         {("text.extract", "queued", 1)})

    def test_a_full_disk_in_r4_fails_the_run_with_its_sqlstate(self) -> None:
        def disk_full() -> None:
            raise errors.DiskFull("could not extend file")

        error = self.refused(self.archive, "53100", hooks={restore.HOOK_COMMITTING: disk_full})
        self.assertIn("53100", error.message)
        self.assert_unchanged_after_abort(self.before, 1, "53100")

    def test_a_full_disk_in_r1_fails_the_run_and_drops_the_staging_schema(self) -> None:
        real_stage = restore.stage

        def stage_until_full(conn: Any, *args: Any, **kwargs: Any) -> Any:
            # Leave a schema behind, as a crash between R1 statements could, to prove R5 drops it.
            run_id = kwargs["run_id"]
            conn.execute("SELECT prks.create_restore_staging(%s)", (run_id,))
            raise errors.DiskFull("could not extend file")

        with mock.patch.object(restore, "stage", stage_until_full):
            self.refused(self.archive, "53100")
        self.assertIs(restore.stage, real_stage)
        self.assert_unchanged_after_abort(self.before, 1, "53100")

    def test_a_refused_archive_fails_the_run_before_r2(self) -> None:
        with open(self.archive, "r+b") as handle:
            handle.seek(0)
            handle.write(b"XXXX")
        self.refused(self.archive, "not_a_backup")
        self.assert_unchanged_after_abort(self.before, 1, "not_a_backup")

    def test_a_drain_that_cannot_get_the_library_lock_times_out(self) -> None:
        with psycopg.connect(self.conninfo, autocommit=True) as holder:
            holder.execute("SELECT pg_advisory_lock_shared(hashtextextended('prks.library:' || %s, 0))",
                           (self.actor.library_id,))
            self.refused(self.archive, "drain_timeout", drain_timeout_seconds=0.2)
            holder.execute("SELECT pg_advisory_unlock_all()")
        self.assert_unchanged_after_abort(self.before, 1, "drain_timeout")
        # Abort finalization cleared the flag: an ordinary command goes through at once.
        tag_commands.create(self.db, self.ctx, "Right after")

    def test_commands_are_refused_while_the_flag_is_set(self) -> None:
        seen: dict[str, Any] = {}

        def try_command() -> None:
            try:
                tag_commands.create(self.db, self.ctx, "During")
            except Exception as exc:  # noqa: BLE001 - the admission error type is the Works lane's
                seen["error"] = exc

        self.restore(self.archive, hooks={restore.HOOK_ENTERED: try_command})
        self.assertIn("error", seen)
        self.assertEqual(self.sql("SELECT 1 FROM prks.tags WHERE name = 'During'"), [])


class LeaseTests(RestoreTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create(self.put())
        self.archive = self.backup().path
        self.later = self.create(self.put(b"%PDF-later"))
        self.before = self.work_ids()

    def test_recovery_takes_over_a_run_that_stalled_before_the_drain(self) -> None:
        recovered: dict[str, restore.Recovered] = {}

        def stall() -> None:
            self.expire_lease()
            recovered["r"] = self.recover()

        self.refused(self.archive, "lease_lost", hooks={restore.HOOK_ENTERED: stall})
        self.assertEqual((recovered["r"].restores_failed, recovered["r"].flags_cleared), (1, 1))
        self.assertEqual(self.work_ids(), self.before)
        (run,) = self.restore_runs()
        self.assertEqual((run["state"], run["error_code"]), ("failed", "lease_expired"))
        library = self.library_row()
        self.assertEqual((library["maintenance"], library["epoch"]), (None, 1))

    def test_recovery_never_takes_over_a_run_that_reached_the_drain(self) -> None:
        seen: dict[str, Any] = {}

        def stall() -> None:
            self.expire_lease()
            seen["recovered"] = self.recover()
            seen["flag"] = self.library_row()["maintenance"]

        # The stalled run cannot commit either: its lease is gone.
        self.refused(self.archive, "lease_lost", hooks={restore.HOOK_DRAINED: stall})
        self.assertEqual(seen["recovered"].restores_failed, 0)
        self.assertEqual(seen["flag"], "restore")
        self.assert_unchanged_after_abort(self.before, 1, "lease_lost")

    def test_recovery_after_a_crash_clears_the_flag_and_drops_the_schema(self) -> None:
        run_id = self.sql("INSERT INTO prks.restore_runs (library_id, locked_until) "
                          "VALUES (%s, now() - interval '1 s') RETURNING id", (self.actor.library_id,))[0]["id"]
        self.sql("UPDATE prks.libraries SET maintenance = 'restore', maintenance_run = %s WHERE id = %s",
                 (run_id, self.actor.library_id))
        self.sql("SELECT prks.create_restore_staging(%s)", (run_id,))
        live = self.sql("INSERT INTO prks.restore_runs (library_id) VALUES (%s) RETURNING id",
                        (self.other_actor().library_id,))[0]["id"]
        self.sql("SELECT prks.create_restore_staging(%s)", (live,))
        orphan = uuid.uuid4()
        self.sql("SELECT prks.create_restore_staging(%s)", (orphan,))
        self.sql("INSERT INTO prks.backup_runs (library_id, locked_until) VALUES (%s, now() - interval '1 s')",
                 (self.actor.library_id,))
        result = self.recover()
        self.assertEqual(result, restore.Recovered(restores_failed=1, flags_cleared=1, backups_failed=1,
                                                   schemas_dropped=2))
        self.assertEqual(self.staging_schemas(), [staging_schema(live)])
        self.assertIsNone(self.library_row()["maintenance"])
        self.assertEqual(self.recover(), restore.Recovered(0, 0, 0, 0))


class ImportDuringBackupTests(RestoreTestCase):
    """§11.5: an import commits in one transaction, so the snapshot holds one side of it, whole."""

    def upload(self) -> dict[str, Any]:
        data = b"%PDF-1.4\n% racing\n%%EOF\n"
        return processing.upload(self.db, self.actor.context, self.objects, upload_key=uuid.uuid4().hex,
                                 filename="racing.pdf", body=io.BytesIO(data), content_length=len(data),
                                 max_bytes=1024 * 1024).item

    def back_up_importing_at(self, phase: str) -> tuple[Any, str]:
        item = self.upload()
        locator = self.sql("SELECT object_locator FROM prks.processing_items WHERE id = %s",
                           (item["id"],))[0]["object_locator"]

        def import_now() -> None:
            processing.import_one(self.db, self.actor.context, self.objects, item["id"])

        result = self.backup(hooks={phase: import_now})
        self.assertEqual(self.sql("SELECT status FROM prks.processing_items WHERE id = %s",
                                  (item["id"],))[0]["status"], "imported")
        return result, locator

    def archived(self, result: Any, locator: str) -> tuple[list[str], list[str], bool]:
        items = [row["status"] for row in self.rows(result, "db/processing_items.csv")]
        assets = [row["work_id"] for row in self.rows(result, "db/assets.csv")]
        stored = any(key.endswith("/" + locator) for key in result.manifest["objects"])
        return items, assets, stored

    def test_an_import_committed_before_the_snapshot_is_archived_imported_with_its_asset(self) -> None:
        result, locator = self.back_up_importing_at(backup.PHASE_LOCKED)
        items, assets, stored = self.archived(result, locator)
        self.assertEqual((items, len(assets), stored), (["imported"], 1, True))
        self.assertEqual(self.rows(result, "db/assets.csv")[0]["storage_locator"], locator)

    def test_an_import_committed_after_the_snapshot_is_archived_queued_with_its_object(self) -> None:
        result, locator = self.back_up_importing_at(backup.PHASE_SNAPSHOT)
        items, assets, stored = self.archived(result, locator)
        self.assertEqual((items, assets, stored), (["ready"], [], True))
        # The restored item is ready again, its object present and its upload key reserved.
        self.restore(result.path)
        (row,) = self.sql("SELECT status, object_locator FROM prks.processing_items")
        self.assertEqual((row["status"], row["object_locator"]), ("ready", locator))
        self.assertTrue(self.stored(locator))
        self.assertEqual(self.sql("SELECT 1 FROM prks.assets"), [])
