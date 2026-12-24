"""Library backup format 2: export (L-B-1 #639; §11.3, §11.4, §13.3).

The archive layout and manifest, text ``COPY`` of stored columns only, the
Library's rows and nobody else's, credential-free identities, objects copied
under the shared objects lock and checked against the catalogue (a missing,
unreadable or changed object fails the backup: SQLite audit #963), one
snapshot for the whole archive, verification before publish, refusal during
maintenance, and the run row.
"""

from __future__ import annotations

import csv
import errno
import hashlib
import io
import json
import os
import shutil
import tempfile
import threading
import uuid
import zipfile
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any, Optional
from unittest import mock

import psycopg

from backend.domain.maintenance import backup, tables
from backend.domain.maintenance.backup import BackupFailed, BackupResult
from backend.domain.objects import lifecycle
from tests.pg.test_objects_lifecycle import ObjectsTestCase
from backend.storage.objects import StorageKey
from backend.domain.works import work_commands

VERSION = "0.8.0-test"


class BackupTestCase(ObjectsTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.out = tempfile.mkdtemp(prefix="prks-pg-backup-")
        self.addCleanup(shutil.rmtree, self.out, True)

    @property
    def conninfo(self) -> str:
        return self.db.config.conninfo

    def backup(self, library_id: Optional[str] = None, **kwargs: Any) -> BackupResult:
        return backup.write_backup(self.conninfo, self.objects, library_id or self.actor.library_id,
                                   self.out, prks_version=VERSION, **{"originator": None, **kwargs})

    def revoke_from_runtime(self, privilege: str) -> Callable[[], None]:
        """Revoke ``privilege`` from the runtime group until the test ends; the grant back."""
        owner = self.harness.owner_conninfo(self.sql("SELECT current_database() AS name")[0]["name"])

        def run(statement: str) -> None:
            with psycopg.connect(owner, autocommit=True) as conn:
                conn.execute(statement.encode())

        run(f"REVOKE {privilege} FROM prks_runtime")
        self.addCleanup(run, f"GRANT {privilege} TO prks_runtime")
        return lambda: run(f"GRANT {privilege} TO prks_runtime")

    def refuse_unlock_all(self) -> None:
        """Refuse ``pg_advisory_unlock_all()`` to every role but the superuser until the test ends."""
        admin = self.harness.admin_conninfo(self.sql("SELECT current_database() AS name")[0]["name"])

        def run(statement: bytes) -> None:
            with psycopg.connect(admin, autocommit=True) as conn:
                conn.execute(statement)

        run(b"REVOKE EXECUTE ON FUNCTION pg_catalog.pg_advisory_unlock_all() FROM PUBLIC")
        self.addCleanup(run, b"GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_unlock_all() TO PUBLIC")

    def member(self, result: BackupResult, name: str) -> bytes:
        with zipfile.ZipFile(result.path) as archive:
            return archive.read(name)

    def rows(self, result: BackupResult, name: str) -> list[dict[str, str]]:
        return list(csv.DictReader(io.StringIO(self.member(result, name).decode("utf-8"))))

    def runs(self) -> list[dict[str, Any]]:
        return self.sql("SELECT id, state, error_code, archive_bytes, archive_sha256 FROM prks.backup_runs "
                        "ORDER BY started_at")

    def ledger_row(self, actor: Any, entity_id: str = "W-1") -> None:
        self.sql("INSERT INTO prks.sync_operations (op_id, library_id, device_id, user_id, operation_type, "
                 "entity_type, entity_id, request_sha256, status, http_status, result) "
                 "VALUES (%s, %s, %s, %s, 'UPDATE_WORK', 'work', %s, %s, 'applied', 200, '{}')",
                 (uuid.uuid4(), actor.library_id, actor.device_id, actor.user_id, entity_id,
                  hashlib.sha256(b"x").digest()))


class ArchiveLayoutTests(BackupTestCase):
    def test_every_content_table_and_identity_is_a_member_listed_with_its_hash(self) -> None:
        obj = self.put(b"%PDF-1.4 one")
        work_id = self.create(obj)
        result = self.backup()
        manifest = result.manifest
        self.assertEqual(manifest["format"], "prks-backup")
        self.assertEqual(manifest["format_version"], 2)
        self.assertEqual(manifest["library_id"], self.actor.library_id)
        self.assertEqual(manifest["prks_version"], VERSION)
        self.assertRegex(manifest["schema_fingerprint"], r"^[0-9a-f]{64}$")
        self.assertEqual(set(manifest["tables"]), set(tables.BACKUP_CONTENT_TABLES))
        with zipfile.ZipFile(result.path) as archive:
            infos = archive.infolist()
            self.assertEqual(sorted(i.filename for i in infos), sorted(backup.members(manifest)))
            self.assertTrue(all(i.compress_type == zipfile.ZIP_STORED for i in infos))
            self.assertEqual(json.loads(archive.read("manifest.json")), manifest)
            for table, entry in manifest["tables"].items():
                data = archive.read(backup.table_member(table))
                self.assertEqual(hashlib.sha256(data).hexdigest(), entry["sha256"], table)
        works = self.rows(result, "db/works.csv")
        self.assertEqual([w["id"] for w in works], [work_id])
        self.assertEqual(manifest["tables"]["prks.works"]["rows"], 1)
        self.assertEqual(manifest["objects"], {f"asset-objects/{obj.key.name}": {"size": obj.size,
                                                                                 "sha256": obj.sha256}})
        self.assertEqual(self.member(result, f"objects/asset-objects/{obj.key.name}"), b"%PDF-1.4 one")

    def test_the_roots_own_files_never_enter_the_archive(self) -> None:
        """The marker, lease, claim and content locks are operational state, never backup payload."""
        from backend.storage import root_marker

        maintenance = os.path.join(self.storage.root, root_marker.MAINTENANCE_DIRNAME)
        os.makedirs(maintenance, exist_ok=True)
        own = [os.path.join(maintenance, name) for name in
               (root_marker.ROOT_LOCK_NAME, root_marker.CLAIM_LOCK_NAME, root_marker.OPEN_LOCK_NAME)]
        own.append(os.path.join(self.storage.root, root_marker.MARKER_FILENAME))
        for path in own:
            if not os.path.exists(path):
                with open(path, "wb") as handle:
                    handle.write(b"{}")
        self.create(self.put(b"%PDF-1.4 claimed root"))
        result = self.backup()
        with zipfile.ZipFile(result.path) as archive:
            names = archive.namelist()
        self.assertEqual(sorted(names), sorted(backup.members(result.manifest)))
        for name in names:
            self.assertTrue(name in (backup.MANIFEST_NAME, backup.USERS_MEMBER, backup.DEVICES_MEMBER)
                            or name.startswith(("db/", "objects/")), name)
            for path in own:
                self.assertNotIn(os.path.basename(path), name)

    def test_the_interchange_contract_and_csv_headers_name_stored_columns_only(self) -> None:
        self.create(self.put())
        result = self.backup()
        contract = result.manifest["interchange"]
        for table in tables.BACKUP_CONTENT_TABLES:
            header = self.member(result, backup.table_member(table)).decode().splitlines()[0].split(",")
            self.assertEqual(header, [c["column"] for c in contract[table]], table)
        self.assertNotIn("name_key", [c["column"] for c in contract["prks.tags"]])
        self.assertEqual({c["column"]: c["type"] for c in contract["prks.sync_operations"]}["request_sha256"],
                         "bytes")

    def test_values_have_one_textual_form(self) -> None:
        self.create(self.put())
        self.ledger_row(self.actor)
        with mock.patch.dict(os.environ, {"PGTZ": "America/New_York"}):
            result = self.backup()
        (op,) = self.rows(result, "db/sync_operations.csv")
        self.assertTrue(op["applied_at"].endswith("+00"), op["applied_at"])
        self.assertEqual(op["request_sha256"], "\\x" + hashlib.sha256(b"x").hexdigest())

    def test_only_this_librarys_rows_are_exported(self) -> None:
        mine = self.create(self.put(b"%PDF-mine"))
        other = self.other_actor()
        theirs = self.create(self.put(b"%PDF-theirs"), ctx=other.context)
        self.ledger_row(other)
        result = self.backup()
        self.assertEqual([w["id"] for w in self.rows(result, "db/works.csv")], [mine])
        self.assertNotIn(theirs, self.member(result, "db/entity_revisions.csv").decode())
        self.assertEqual(self.rows(result, "db/sync_operations.csv"), [])
        self.assertEqual(len(result.manifest["objects"]), 1)


class IdentityTests(BackupTestCase):
    def test_users_and_devices_named_by_the_ledger_travel_without_credentials(self) -> None:
        self.ledger_row(self.actor)
        self.sql("UPDATE prks.users SET display_name = 'Ana', login_name = 'ana-signs-in' WHERE id = %s",
                 (self.actor.user_id,))
        result = self.backup()
        self.assertEqual(self.rows(result, "identities/users.csv"),
                         [{"archive_user_id": self.actor.user_id, "display_name": "Ana"}])
        (device,) = self.rows(result, "identities/devices.csv")
        self.assertEqual((device["device_id"], device["archive_user_id"]),
                         (str(self.actor.device_id), self.actor.user_id))
        with zipfile.ZipFile(result.path) as archive:
            everything = b"".join(archive.read(n) for n in archive.namelist())
        self.assertNotIn(b"ana-signs-in", everything)
        self.assertNotIn(b"argon2", everything)
        self.assertEqual(result.manifest["identities"]["users"]["rows"], 1)

    def test_a_device_id_is_exported_once_per_user_the_ledger_names_it_for(self) -> None:
        other, bystander = self.other_actor(), self.other_actor()
        for user_id in (other.user_id, bystander.user_id):
            self.sql("INSERT INTO prks.devices (id, user_id) VALUES (%s, %s)", (self.actor.device_id, user_id))
        self.ledger_row(self.actor)
        self.ledger_row(SimpleNamespace(library_id=self.actor.library_id, device_id=self.actor.device_id,
                                        user_id=other.user_id), "W-2")
        result = self.backup()
        self.assertEqual({(d["device_id"], d["archive_user_id"]) for d in self.rows(result, "identities/devices.csv")},
                         {(str(self.actor.device_id), self.actor.user_id), (str(self.actor.device_id), other.user_id)})
        self.assertEqual({u["archive_user_id"] for u in self.rows(result, "identities/users.csv")},
                         {self.actor.user_id, other.user_id})

    def test_identities_named_only_by_another_librarys_rows_are_not_exported(self) -> None:
        bystander = self.other_actor()
        self.sql("INSERT INTO prks.devices (id, user_id) VALUES (%s, %s)", (self.actor.device_id, bystander.user_id))
        self.ledger_row(self.actor)
        self.ledger_row(SimpleNamespace(library_id=bystander.library_id, device_id=self.actor.device_id,
                                        user_id=bystander.user_id))
        result = self.backup()
        self.assertEqual({(d["device_id"], d["archive_user_id"]) for d in self.rows(result, "identities/devices.csv")},
                         {(str(self.actor.device_id), self.actor.user_id)})
        self.assertEqual({u["archive_user_id"] for u in self.rows(result, "identities/users.csv")},
                         {self.actor.user_id})

    def test_a_library_without_attributed_rows_exports_no_identities(self) -> None:
        result = self.backup()
        self.assertEqual(self.rows(result, "identities/users.csv"), [])
        self.assertEqual(self.rows(result, "identities/devices.csv"), [])


class ObjectSafetyTests(BackupTestCase):
    def assert_failed(self, reason: str, **kwargs: Any) -> None:
        with self.assertRaises(BackupFailed) as caught:
            self.backup(**kwargs)
        self.assertEqual(caught.exception.reason, reason)
        (run,) = self.runs()
        self.assertEqual((run["state"], run["error_code"]), ("failed", reason))
        self.assertEqual(os.listdir(self.out), [])

    def test_a_missing_object_fails_the_backup(self) -> None:
        obj = self.put()
        self.create(obj)
        self.objects.delete(obj.key)  # the bytes vanish behind the catalogue's back
        self.assert_failed("object_missing")

    def test_an_unreadable_object_fails_the_backup(self) -> None:
        obj = self.put()
        self.create(obj)
        with mock.patch.object(self.objects, "open_read", side_effect=PermissionError("denied")):
            self.assert_failed("object_unreadable")

    def test_an_object_reader_that_fails_to_close_fails_as_unreadable(self) -> None:
        obj = self.put()
        self.create(obj)
        real = self.objects.open_read

        def closing_badly(key: StorageKey) -> Any:
            handle = real(key)
            close = handle.close

            def failing_close() -> None:
                close()
                raise OSError(5, "Input/output error")

            handle.close = failing_close
            return handle

        with mock.patch.object(self.objects, "open_read", closing_badly):
            self.assert_failed("object_unreadable")

    def test_an_object_whose_bytes_changed_fails_the_backup(self) -> None:
        obj = self.put(b"original bytes")
        self.create(obj)
        changed = io.BytesIO(b"tampered bytes")
        with mock.patch.object(self.objects, "open_read", return_value=changed):
            self.assert_failed("object_changed")

    def test_assets_sharing_an_object_must_record_the_same_contents(self) -> None:
        for column, value in (("content_sha256", hashlib.sha256(b"%PDF-stale").hexdigest()), ("byte_size", 1)):
            for pick in ("min", "max"):  # whichever row the catalogue lists first
                with self.subTest(column=column, stale=pick):
                    self.sql("DELETE FROM prks.backup_runs")
                    obj = self.put(b"%PDF-shared")
                    first, second = self.create(obj), self.create(obj)
                    stale = min(first, second) if pick == "min" else max(first, second)
                    self.sql(f"UPDATE prks.assets SET {column} = %s WHERE work_id = %s", (value, stale))
                    self.assert_failed("object_changed")
                    self.sql(f"UPDATE prks.assets SET {column} = %s WHERE work_id = %s",
                             (obj.sha256 if column == "content_sha256" else obj.size, stale))

    def test_assets_sharing_an_object_with_agreeing_entries_back_up_once(self) -> None:
        obj = self.put(b"%PDF-shared")
        self.create(obj)
        self.create(obj)
        result = self.backup()
        self.assertEqual(list(result.manifest["objects"]), [f"asset-objects/{obj.key.name}"])

    def test_a_stored_object_replaced_by_a_directory_is_unreadable(self) -> None:
        obj = self.put()
        self.create(obj)
        found = self.objects._existing(obj.key)
        assert found is not None
        os.unlink(found[0])
        os.mkdir(found[0])
        self.assert_failed("object_unreadable")

    def test_a_changed_pristine_source_fails_the_backup(self) -> None:
        self.create(self.put(b"%PDF-working"))
        source = self.put(b"%PDF-damaged")  # the source key now holds other bytes than the upload's
        self.sql("UPDATE prks.assets SET source_locator = %s, ingest_sha256 = %s",
                 (source.key.name, hashlib.sha256(b"%PDF-original").hexdigest()))
        self.assert_failed("object_changed")

    def test_a_disk_error_while_writing_is_a_backup_failure(self) -> None:
        self.create(self.put())
        with mock.patch.object(backup, "fsync_open_file", side_effect=OSError(28, "No space left on device")):
            self.assert_failed("io")

    def test_a_refused_failure_record_is_a_control_refusal_and_keeps_the_backup_failure(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        self.create(self.put())
        self.revoke_from_runtime("UPDATE ON prks.backup_runs")
        with mock.patch.object(backup, "fsync_open_file", side_effect=OSError(28, "No space left on device")), \
                mock.patch.object(security_events, "record") as record, self.assertRaises(BackupFailed) as caught:
            self.backup()
        self.assertEqual(caught.exception.reason, "io")
        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege",
                                       actor=None, library=self.actor.library_id)

    def test_a_refused_lock_release_is_a_control_refusal_for_the_originator_and_the_backup_publishes(self) -> None:
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        self.create(self.put())
        self.refuse_unlock_all()
        with mock.patch.object(security_events, "record") as record:
            self.backup(originator=self.actor.user_id)
        self.assertEqual([run["state"] for run in self.runs()], ["published"])
        user, library = self.actor.user_id, self.actor.library_id
        self.assertEqual(record.call_args_list, [
            mock.call(Event.ACCESS_GRANTED, Outcome.SUCCESS, reason="admin_library", actor=user, library=library),
            mock.call(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege", actor=user,
                      library=library),
        ])

    def test_verification_needs_no_free_space_for_the_archives_objects(self) -> None:
        self.create(self.put(b"%PDF-" + b"x" * (4096 - 5)))
        full = os.statvfs_result((4096, 4096, 1, 1, 0, 1, 1, 1, 0, 255))  # no block free
        real = os.statvfs

        def statvfs(path: Any) -> os.statvfs_result:
            return full if os.path.realpath(path) == os.path.realpath(self.out) else real(path)

        with mock.patch.object(os, "statvfs", statvfs):
            result = self.backup()
        self.assertEqual(self.runs()[0]["state"], "published")
        self.assertTrue(os.path.exists(result.path))

    def test_an_unsynced_archive_directory_is_a_backup_failure(self) -> None:
        self.create(self.put())
        with mock.patch.object(backup, "fsync_directory", return_value=False):
            self.assert_failed("io")

    def test_the_archive_is_synced_only_once_its_zip_directory_is_written(self) -> None:
        self.create(self.put())
        complete: list[bool] = []
        real = backup.fsync_open_file

        def check_then_sync(fd: int) -> None:
            with open(f"/proc/self/fd/{fd}", "rb") as handle:
                complete.append(zipfile.is_zipfile(handle))
            real(fd)

        with mock.patch.object(backup, "fsync_open_file", check_then_sync):
            self.backup()
        self.assertEqual(complete, [True])

    def test_the_lease_is_renewed_while_one_large_member_streams(self) -> None:
        self.create(self.put(b"%PDF-" + b"x" * (backup.IO_CHUNK_SIZE * 8 - 5)))
        ticks = iter(range(0, 10**9, 1000))  # every reading is a whole lease later
        renewed: list[float] = []
        real = backup._Lease.tick

        def recording(lease: Any) -> None:
            before = lease._renewed
            real(lease)  # renews in the database; raises lease_lost when the update matches no run
            if lease._renewed != before:
                renewed.append(lease._renewed)

        with mock.patch.object(backup._Lease.__init__, "__defaults__", (lambda: float(next(ticks)),)), \
                mock.patch.object(backup._Lease, "tick", recording):
            result = self.backup()
        # More renewals than members: they also happen between the chunks of one member.
        self.assertGreater(len(renewed), len(list(backup.members(result.manifest))) + 8)

    def test_a_lease_renewal_failure_during_an_object_copy_is_a_database_failure(self) -> None:
        self.create(self.put(b"x" * (backup.IO_CHUNK_SIZE * 4)))
        real = backup._Lease.tick

        def failing_in_objects(lease: Any) -> None:
            if objects_reached:
                raise psycopg.OperationalError("connection lost")
            real(lease)

        objects_reached: list[bool] = []
        with mock.patch.object(backup._Lease, "tick", failing_in_objects):
            self.assert_failed("database", hooks={backup.PHASE_OBJECTS: lambda: objects_reached.append(True)})

    def test_a_failed_listing_never_publishes(self) -> None:
        self.create(self.put())
        with mock.patch.object(self.objects, "stat", side_effect=OSError("I/O error")):
            self.assert_failed("object_unreadable")


class ExclusionTests(BackupTestCase):
    def test_a_backup_is_refused_while_the_library_is_in_maintenance(self) -> None:
        self.sql("UPDATE prks.libraries SET maintenance = 'restore', maintenance_run = %s WHERE id = %s",
                 (uuid.uuid4(), self.actor.library_id))
        with self.assertRaises(BackupFailed) as caught:
            self.backup()
        self.assertEqual(caught.exception.reason, "MAINTENANCE")
        self.assertEqual(self.runs(), [])

    def test_cleanup_skips_the_library_while_a_backup_holds_the_objects_lock(self) -> None:
        obj = self.put()
        work_id = self.create(obj)
        results: dict[str, Any] = {}
        reached = threading.Event()
        release = threading.Event()

        def pause() -> None:
            reached.set()
            release.wait(10)

        thread = threading.Thread(target=lambda: results.setdefault(
            "result", self.backup(hooks={backup.PHASE_OBJECTS: pause})))
        thread.start()
        self.assertTrue(reached.wait(10))
        try:
            # The Work is deleted after the snapshot: its key is now claimed,
            # but settle cannot take the objects lock while the copy runs.
            work_commands.delete(self.db, self.ctx, work_id)
            self.assertEqual(lifecycle.settle(self.db, self.objects, obj.key), lifecycle.Settled.BUSY)
            self.assertTrue(self.stored(obj.key.name))
        finally:
            release.set()
            thread.join(30)
        result = results["result"]
        self.assertIn(f"asset-objects/{obj.key.name}", result.manifest["objects"])
        self.assertEqual(lifecycle.settle(self.db, self.objects, obj.key), lifecycle.Settled.REMOVED)

    def test_the_whole_archive_is_one_snapshot(self) -> None:
        first = self.create(self.put(b"%PDF-first"))
        later: dict[str, str] = {}

        def write_meanwhile() -> None:
            later["work"] = self.create(self.put(b"%PDF-later"))

        # The hook runs after the snapshot transaction's first statement, so
        # the snapshot is already taken when this Work commits.
        result = self.backup(hooks={backup.PHASE_SNAPSHOT: write_meanwhile})
        self.assertEqual([w["id"] for w in self.rows(result, "db/works.csv")], [first])
        self.assertEqual(len(result.manifest["objects"]), 1)
        self.assertEqual(result.manifest["tables"]["prks.assets"]["rows"], 1)
        self.assertIn("work", later)


class RunTests(BackupTestCase):
    def test_a_published_run_records_the_verified_archive(self) -> None:
        result = self.backup()
        (run,) = self.runs()
        with open(result.path, "rb") as handle:
            data = handle.read()
        self.assertEqual((run["id"], run["state"]), (result.run_id, "published"))
        self.assertEqual((run["archive_bytes"], run["archive_sha256"]),
                         (len(data), hashlib.sha256(data).hexdigest()))
        self.assertEqual(os.path.basename(result.path), f"{result.run_id}.prks-backup")
        self.assertEqual(os.stat(result.path).st_mode & 0o777, 0o600)

    def test_an_archive_that_does_not_read_back_is_never_published(self) -> None:
        def corrupt() -> None:
            (name,) = os.listdir(self.out)
            with open(os.path.join(self.out, name), "r+b") as handle:
                data = handle.read()
                at = data.index(b"id,") + 10
                handle.seek(at)
                handle.write(b"#")

        self.create(self.put())
        with self.assertRaises(BackupFailed) as caught:
            self.backup(hooks={backup.PHASE_VERIFY: corrupt})
        self.assertEqual(caught.exception.reason, "verify")
        self.assertEqual(self.runs()[0]["state"], "failed")
        self.assertEqual(os.listdir(self.out), [])

    def test_the_backup_connection_keeps_no_lock_afterwards(self) -> None:
        self.backup()
        held = self.sql("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory'"
                        " AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")[0]["n"]
        self.assertEqual(held, 0)

    def test_a_database_error_fails_the_run(self) -> None:
        with mock.patch.object(backup, "_object_refs", side_effect=psycopg.errors.QueryCanceled("x")):
            with self.assertRaises(BackupFailed) as caught:
                self.backup()
        self.assertEqual(caught.exception.reason, "database")
        self.assertEqual(self.runs()[0]["error_code"], "database")

    def test_a_failed_archive_removal_keeps_the_failure_that_ended_the_backup(self) -> None:
        self.create(self.put())
        refused = BackupFailed("originator_refused", "refused")
        crash = RuntimeError("synthetic")
        cases: list[tuple[Exception, str, Optional[Exception]]] = [
            (refused, "originator_refused", refused),
            (OSError(errno.ENOSPC, "No space left on device"), "io", None),
            (psycopg.errors.QueryCanceled("synthetic"), "database", None),
            (crash, "internal", crash),
        ]
        unlink = os.unlink

        def undeletable_archive(path: str) -> None:
            if os.path.dirname(path) == self.out:
                raise PermissionError(errno.EACCES, "Permission denied", path)
            unlink(path)

        for first, reason, same in cases:
            with self.subTest(reason=reason):
                self.sql("DELETE FROM prks.backup_runs")
                with mock.patch.object(backup.os, "unlink", side_effect=undeletable_archive), \
                        self.assertLogs("prks", "WARNING") as logs:
                    with self.assertRaises(Exception) as caught:
                        self.backup(hooks={backup.PHASE_VERIFY: mock.Mock(side_effect=first)})
                    if same is not None:
                        self.assertIs(caught.exception, same)
                    else:
                        self.assertIsInstance(caught.exception, BackupFailed)
                        self.assertEqual(getattr(caught.exception, "reason", None), reason)
                        self.assertIs(caught.exception.__cause__, first)
                (run,) = self.runs()
                self.assertEqual((run["state"], run["error_code"], run["archive_sha256"]), ("failed", reason, None))
                self.assertEqual(logs.output, ["WARNING:prks.maintenance:backup_archive_remove_failed "
                                               "error_type=PermissionError"])
                self.assertIsNone(logs.records[0].exc_info)
                self.assertEqual(os.listdir(self.out), [f"{run['id']}.prks-backup"])
                unlink(os.path.join(self.out, f"{run['id']}.prks-backup"))

    def test_a_failed_backup_removes_its_archive_or_finds_none_without_a_warning(self) -> None:
        def remove_archive() -> None:
            (name,) = os.listdir(self.out)
            os.unlink(os.path.join(self.out, name))
            raise BackupFailed("verify", "synthetic")

        for name, hook in (("present", mock.Mock(side_effect=BackupFailed("verify", "synthetic"))),
                           ("missing", remove_archive)):
            with self.subTest(archive=name):
                self.sql("DELETE FROM prks.backup_runs")
                with self.assertNoLogs("prks", "WARNING"), self.assertRaises(BackupFailed) as caught:
                    self.backup(hooks={backup.PHASE_VERIFY: hook})
                self.assertEqual(caught.exception.reason, "verify")
                self.assertEqual([(r["state"], r["error_code"]) for r in self.runs()], [("failed", "verify")])
                self.assertEqual(os.listdir(self.out), [])

    def test_unknown_library_ids_are_refused(self) -> None:
        with self.assertRaises(ValueError):
            self.backup("LIB-'; DROP TABLE x; --")
        with self.assertRaises(BackupFailed) as caught:
            self.backup("LIB-" + "F" * 32)
        self.assertEqual(caught.exception.reason, "library_missing")

