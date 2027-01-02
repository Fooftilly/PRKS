"""A backup that leaves out the recordings, and what the Library says of them after a restore (#2364)."""

from __future__ import annotations

import hashlib
import io
import json
import os
import uuid
import zipfile
from typing import Any
from unittest import mock

from backend.api import maintenance as api
from backend.domain.maintenance import backup, bring_back, restore, staged
from backend.domain.maintenance import jobs as backup_jobs
from backend.domain.maintenance.archive import ArchiveRefused, open_archive
from backend.domain.maintenance.backup import BackupFailed, BackupResult
from backend.domain.maintenance.overview import library_overview
from backend.domain.objects.status import object_counts
from backend.domain.objects.usage import storage_use
from backend.domain.processing import commands as processing
from backend.domain.works import work_commands
from backend.storage.objects import StorageKey, StorageObjectError
from tests.pg.test_restore_commit import RestoreTestCase

SOUND = b"ID3\x04" + b"\0" * 60


class WithoutRecordingsTests(RestoreTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.pdf = self.put(b"%PDF-1.4 a book")
        self.book = self.create(self.pdf)
        self.talk = self.sound("talk.mp3", SOUND)
        self.key = self.key_of(self.talk)

    def waiting(self, name: str, data: bytes) -> dict[str, Any]:
        return processing.upload(self.db, self.ctx, self.objects, upload_key=uuid.uuid4().hex, filename=name,
                                 body=io.BytesIO(data), content_length=len(data), max_bytes=1000,
                                 media_format="mp3").item

    def sound(self, name: str, data: bytes) -> str:
        item = self.waiting(name, data)
        return processing.import_one(self.db, self.ctx, self.objects, item["id"]).work_id

    def key_of(self, work_id: str) -> StorageKey:
        name = self.sql("SELECT storage_locator FROM prks.assets WHERE work_id = %s", (work_id,))[0]["storage_locator"]
        return StorageKey("asset-objects", name)

    def stored_size(self, key: StorageKey) -> int:
        stat = self.objects.stat(key)
        assert stat is not None
        return stat.size

    def recorded(self) -> list[str]:
        return [row["name"] for row in self.sql("SELECT name FROM prks.left_out_objects ORDER BY name")]

    def work(self, work_id: str) -> dict[str, Any]:
        found = work_commands.detail(self.db, self.ctx, work_id)
        assert found is not None
        return found

    def left_out_of(self, work_id: str) -> bool:
        return self.work(work_id)["recording"]["left_out"]

    def moved(self, result: BackupResult) -> None:
        """Restore on a data root that never had the recording."""
        self.objects.delete(self.key)
        self.assertEqual(self.restore(result.path).objects_left_out, 1)

    def test_the_archive_names_the_recordings_and_holds_every_other_file(self) -> None:
        waits = self.waiting("waits.mp3", SOUND + b"1")
        full, small = self.backup(), self.backup(without_recordings=True)
        self.assertEqual(full.manifest["left_out"], {})
        self.assertEqual(set(small.manifest["left_out"]), {str(self.key)})
        self.assertEqual(small.manifest["left_out"][str(self.key)], full.manifest["objects"][str(self.key)])
        self.assertEqual({**small.manifest["objects"], **small.manifest["left_out"]}, full.manifest["objects"])
        self.assertEqual(len(small.manifest["objects"]), 2, "the PDF, and the file that waits")
        self.assertEqual([row["left_out_files"] for row in self.sql(
            "SELECT left_out_files FROM prks.backup_runs ORDER BY started_at")], [0, 1])
        self.assertIsNotNone(waits["id"])
        overview = library_overview(self.db, self.ctx)
        self.assertEqual(overview["last_backup"]["left_out_files"], 1)
        self.assertEqual(overview["recordings"], {"files": 1, "bytes": len(SOUND)})
        with open_archive(small.path, staging_dir=None) as archive:
            self.assertEqual(staged.summarize(archive)["left_out"], {
                "files": 1, "bytes": len(SOUND), "works": 1,
                "titles": [self.work(self.talk)["title"]]})
            self.assertEqual(staged.summarize(archive)["pdf_files"], 3)

    def test_a_library_restored_without_its_recording_names_it_and_is_not_damaged(self) -> None:
        small = self.backup(without_recordings=True)
        work_commands.delete(self.db, self.ctx, self.talk)
        self.moved(small)
        self.assertEqual(self.recorded(), [self.key.name])
        self.assertTrue(self.left_out_of(self.talk))
        self.assertEqual(self.stored_size(self.pdf.key), self.pdf.size)
        counts = object_counts(self.db, self.objects)
        self.assertEqual((counts.referenced, counts.missing), (2, 0))
        use = storage_use(self.db, self.ctx, self.objects)
        self.assertEqual([(row["work_id"], row["bytes"]) for row in use["left_out"]], [(self.talk, len(SOUND))])
        self.assertEqual({row["kind"]: row["files"] for row in use["kinds"]}["sound"], 0)
        self.assertEqual(library_overview(self.db, self.ctx)["recordings"], {"files": 0, "bytes": 0})
        # The next backup, also one with recordings, names the file again.
        self.assertEqual(set(self.backup().manifest["left_out"]), {str(self.key)})

    def test_the_lease_is_renewed_between_recordings_that_are_not_there(self) -> None:
        other = self.key_of(self.sound("walk.mp3", SOUND + b"3"))
        small = self.backup(without_recordings=True)
        self.objects.delete(self.key)
        self.objects.delete(other)
        self.assertEqual(self.restore(small.path).objects_left_out, 2)
        steps: list[str] = []

        def absent(*_args: Any) -> bool:
            steps.append("absent")
            return True

        with mock.patch.object(backup, "_absent", absent), \
                mock.patch.object(backup._Lease, "tick", lambda _self: steps.append("tick")):
            self.assertEqual(len(self.backup().manifest["left_out"]), 2)
        first, second = (at for at, step in enumerate(steps) if step == "absent")
        self.assertIn("tick", steps[first:second])

    def test_a_recording_that_is_lost_still_fails_a_full_backup(self) -> None:
        self.objects.delete(self.key)
        with self.assertRaises(BackupFailed) as caught:
            self.backup()
        self.assertEqual(caught.exception.reason, "object_missing")

    def test_the_data_root_s_own_copy_is_kept(self) -> None:
        small = self.backup(without_recordings=True)
        self.assertEqual(self.restore(small.path).objects_left_out, 0)
        self.assertEqual(self.recorded(), [])
        self.assertFalse(self.left_out_of(self.talk))
        self.assertEqual(self.stored_size(self.key), len(SOUND))

    def test_a_full_backup_brings_the_recording_back(self) -> None:
        full, small = self.backup(), self.backup(without_recordings=True)
        self.moved(small)
        self.assertEqual(self.restore(full.path).objects_left_out, 0)
        self.assertEqual(self.recorded(), [])
        self.assertFalse(self.left_out_of(self.talk))
        self.assertEqual(self.stored_size(self.key), len(SOUND))

    def test_a_replaced_library_holds_no_claim_for_a_file_it_never_had(self) -> None:
        before = self.sound("later.mp3", SOUND + b"2")
        small = self.backup(without_recordings=True)
        work_commands.delete(self.db, self.ctx, before)
        empty = self.backup()
        self.objects.delete(StorageKey("asset-objects", self.sql(
            "SELECT name FROM prks.object_cleanup_claims")[0]["name"]))
        self.restore(small.path)
        self.assertEqual(self.restore(empty.path).objects_held, 0)

    def test_a_recording_that_a_failed_restore_stored_is_there_and_is_held_when_it_is_replaced(self) -> None:
        full, small = self.backup(), self.backup(without_recordings=True)
        work_commands.delete(self.db, self.ctx, self.talk)
        empty = self.backup()
        self.moved(small)

        def fail() -> None:
            raise RuntimeError("stopped")

        with self.assertRaises(restore.RestoreFailed):
            self.restore(full.path, hooks={restore.HOOK_COMMITTING: fail})
        self.assertEqual((self.recorded(), self.stored_size(self.key), self.left_out_of(self.talk)), ([], len(SOUND), False))
        self.assertEqual(self.restore(empty.path).objects_held, 1)
        self.assertEqual(self.sql("SELECT name, hold FROM prks.object_cleanup_claims"), [{"name": self.key.name, "hold": True}])

    def test_an_entry_comes_back_without_its_recording_and_later_with_it(self) -> None:
        full, small = self.backup(), self.backup(without_recordings=True)
        for archive, there in ((small, False), (full, True)):
            with self.subTest(there=there):
                work_commands.delete(self.db, self.ctx, self.talk)
                if self.objects.stat(self.key) is not None:
                    self.objects.delete(self.key)
                bring_back.bring_back(self.db, self.ctx, self.objects, archive.path, [("work", self.talk)],
                                      staging_dir=self.staging_dir)
                self.assertEqual(self.left_out_of(self.talk), not there)
                self.assertEqual(self.objects.stat(self.key) is not None, there)
                self.assertEqual(self.recorded(), [] if there else [self.key.name])

    def rewritten(self, change: Any, without: str = "") -> str:
        source = self.backup(without_recordings=True).path
        path = os.path.join(self.out, "changed.prks-backup")
        with zipfile.ZipFile(source) as old, zipfile.ZipFile(path, "w") as new:
            for info in old.infolist():
                if without and without in info.filename:
                    continue
                data = old.read(info)
                if info.filename == "manifest.json":
                    manifest = json.loads(data)
                    change(manifest)
                    data = json.dumps(manifest).encode()
                new.writestr(info, data)
        return path

    def refused_without(self, name: str) -> None:
        key = f"asset-objects/{name}"

        def leaves_it_out(manifest: dict[str, Any]) -> None:
            entry = manifest["objects"].pop(key)
            manifest["left_out"][key] = {"size": entry["size"], "sha256": entry["sha256"]}

        self.refused(self.rewritten(leaves_it_out, without=name), "object_missing")

    def test_an_archive_that_leaves_out_a_file_that_waits_is_refused(self) -> None:
        self.waiting("waits.mp3", SOUND + b"1")
        self.refused_without(self.sql(
            "SELECT object_locator FROM prks.processing_items WHERE object_locator IS NOT NULL")[0]["object_locator"])

    def test_an_archive_that_leaves_out_the_pdf_of_a_work_under_the_name_of_a_recording_is_refused(self) -> None:
        odd = "1700000000_abcd1234_book.mp3"
        self.objects.put_new(StorageKey("asset-objects", odd), lambda stream: stream.write(SOUND + b"3"))
        self.sql("UPDATE prks.assets SET storage_locator = %s, byte_size = %s, content_sha256 = %s WHERE work_id = %s RETURNING id",
                 (odd, len(SOUND) + 1, hashlib.sha256(SOUND + b"3").hexdigest(), self.book))
        self.refused_without(odd)

    def test_a_download_tells_which_recordings_it_cannot_hold(self) -> None:
        self.moved(self.backup(without_recordings=True))
        library = mock.Mock(database=self.db)
        for without, warnings in ((False, [f"{api.INCOMPLETE_BACKUP} Files: 1."]), (True, [f"{api.WITHOUT_RECORDINGS} Files: 1."])):
            with self.subTest(without=without):
                lines: list[dict[str, Any]] = []
                run = self.backup()
                status = ("succeeded", {"backup_run": str(run.run_id), "left_out_files": len(run.manifest["left_out"])})
                with mock.patch.object(backup_jobs, "request_backup", return_value=uuid.uuid4()), \
                        mock.patch.object(backup_jobs, "backup_job_status", return_value=status):
                    api.stream_backup(library, self.ctx, lines.append, without_recordings=without)
                self.assertEqual((lines[-1]["phase"], lines[-1]["warnings"]), ("ready", warnings))

    def test_an_archive_that_leaves_out_what_it_must_hold_is_refused(self) -> None:
        def names_a_pdf(manifest: dict[str, Any]) -> None:
            manifest["left_out"][str(self.pdf.key)] = {"size": 1, "sha256": "0" * 64}

        def names_a_pdf_only(manifest: dict[str, Any]) -> None:
            manifest["left_out"] = {"asset-objects/other.pdf": {"size": 1, "sha256": "0" * 64}}

        def says_nothing(manifest: dict[str, Any]) -> None:
            manifest["left_out"] = {}

        def names_too_much(manifest: dict[str, Any]) -> None:
            manifest["left_out"]["asset-objects/other.mp3"] = {"size": 1, "sha256": "0" * 64}

        def says_another_size(manifest: dict[str, Any]) -> None:
            manifest["left_out"][str(self.key)]["size"] += 1

        for change, reason in ((names_a_pdf, "manifest"), (names_a_pdf_only, "manifest"),
                               (says_nothing, "object_missing"), (names_too_much, "object_unreferenced"),
                               (says_another_size, "object_mismatch"),
                               (lambda manifest: manifest.update(left_out=[]), "manifest")):
            with self.subTest(change=getattr(change, "__name__", "")):
                self.refused(self.rewritten(change), reason)
        self.assertEqual(self.recorded(), [])

    def test_another_file_under_the_name_is_never_taken(self) -> None:
        small = self.backup(without_recordings=True)
        self.objects.delete(self.key)
        self.objects.put_new(self.key, lambda stream: stream.write(SOUND + b"another"))
        self.refused(small.path, "object_conflict")

    def test_other_bytes_never_take_the_place_of_a_file_that_was_left_out(self) -> None:
        full, small = self.backup(), self.backup(without_recordings=True)
        self.moved(small)
        self.sql("UPDATE prks.left_out_objects SET sha256 = %s RETURNING name", ("0" * 64,))
        self.refused(full.path, "object_conflict")
        self.assertIsNone(self.objects.stat(self.key))
        self.assertEqual(self.recorded(), [self.key.name])

    def test_a_file_that_another_run_stores_before_the_commit_is_not_called_left_out(self) -> None:
        small = self.backup(without_recordings=True)
        staged_objects = bring_back.stage_objects

        def store(data: bytes) -> None:
            self.objects.put_new(self.key, lambda stream: stream.write(data))

        def bring(data: bytes) -> None:
            def stage_then_store(*args: Any) -> Any:
                placed = staged_objects(*args)
                store(data)
                return placed

            with mock.patch.object(bring_back, "stage_objects", stage_then_store):
                bring_back.bring_back(self.db, self.ctx, self.objects, small.path, [("work", self.talk)],
                                      staging_dir=self.staging_dir)

        def whole(data: bytes) -> None:
            result = self.restore(small.path, hooks={restore.HOOK_DRAINED: lambda: store(data)})
            self.assertEqual(result.objects_left_out, 0)

        def early(data: bytes) -> None:
            self.restore(small.path, hooks={restore.HOOK_STAGED: lambda: store(data)})

        def late(data: bytes) -> None:
            """Another run stores it while the commit waits for its lock, and the lease has to be renewed now."""
            waits, stored = restore.still_absent, []

            def comes(*args: Any) -> None:
                if not stored:
                    store(data)
                    stored.append(data)
                waits(*args)

            with mock.patch.object(restore, "still_absent", comes), \
                    mock.patch.object(restore.Lease, "tick", restore.Lease._renew):
                self.restore(small.path)

        for run in (bring, whole, early, late):
            with self.subTest(run=run.__name__):
                if run is bring:
                    work_commands.delete(self.db, self.ctx, self.talk)
                self.objects.delete(self.key)
                with self.assertRaises(restore.RestoreFailed) as caught:
                    run(SOUND[:-1] + b"?")
                self.assertEqual(caught.exception.reason, "object_conflict")
                self.objects.delete(self.key)
                run(SOUND)
                self.assertEqual((self.recorded(), self.left_out_of(self.talk)), ([], False))

    def test_recovery_finds_the_file_that_a_stopped_restore_stored(self) -> None:
        self.moved(self.backup(without_recordings=True))
        for data, recorded in ((SOUND[:-1] + b"?", [self.key.name]), (SOUND, [])):
            with self.subTest(recorded=recorded):
                self.objects.put_new(self.key, lambda stream, data=data: stream.write(data))
                self.stopped_run()
                recovered = backup_jobs.recover_now(self.conninfo, self.storage.root, self.objects)
                self.assertEqual((recovered.restores_failed, self.recorded()), (1, recorded))
                self.objects.delete(self.key)

    def stopped_run(self) -> str:
        [row] = self.sql("INSERT INTO prks.restore_runs (library_id, locked_until) VALUES (%s, now() - interval '1 s') RETURNING id",
                         (self.actor.library_id,))
        return str(row["id"])

    def test_recovery_removes_a_file_that_a_stopped_restore_stored_and_no_record_names(self) -> None:
        self.moved(self.backup(without_recordings=True))
        self.objects.put_new(self.key, lambda stream: stream.write(SOUND[:-1] + b"?"))
        self.sql("INSERT INTO prks.restore_run_objects (run_id, namespace, name) VALUES (%s, %s, %s)",
                 (self.stopped_run(), self.key.namespace, self.key.name))
        with mock.patch.object(type(self.objects), "verify", return_value=None):
            backup_jobs.recover_now(self.conninfo, self.storage.root, self.objects)
        self.assertIsNotNone(self.objects.stat(self.key))
        self.sql("UPDATE prks.restore_runs SET state = 'running', finished_at = NULL, error_code = NULL, error_message = NULL"
                 " WHERE error_code = 'lease_expired'")
        backup_jobs.recover_now(self.conninfo, self.storage.root, self.objects)
        self.assertEqual((self.objects.stat(self.key), self.recorded()), (None, [self.key.name]))

    def test_recovery_ends_the_runs_when_a_file_cannot_be_looked_at(self) -> None:
        self.moved(self.backup(without_recordings=True))
        for problem in (StorageObjectError("no regular file"), OSError("bad disk")):
            self.stopped_run()
            with self.subTest(problem=type(problem).__name__), mock.patch.object(type(self.objects), "stat", side_effect=problem), \
                    self.assertLogs("prks.maintenance", "WARNING"):
                self.assertEqual(backup_jobs.recover_now(self.conninfo, self.storage.root, self.objects).restores_failed, 1)
            self.assertEqual(self.recorded(), [self.key.name])

    def test_a_request_never_follows_a_backup_with_other_contents(self) -> None:
        library, lines = mock.Mock(database=self.db), []
        self.assertIsNotNone(backup_jobs.request_backup(self.db, self.ctx, without_recordings=True))
        api.stream_backup(library, self.ctx, lines.append)
        self.assertEqual([(line["phase"], line["error"]) for line in lines], [("failed", api.OTHER_BACKUP)])
        active = backup_jobs.active_backup_job(self.db, self.ctx)
        assert active is not None
        self.assertTrue(active[1])
