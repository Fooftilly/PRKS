"""Restore R0 (archive checks) and R1 (staging) (L-B-1 #639; §11.4, §13.3).

§13.3 "Restore archive containment": absolute, drive, ``..``, backslash and
duplicate members, links and special entries, members outside the layout or
missing from it, and tampered bytes are refused before anything is staged.
The resource bounds stay, and a valid archive of very compressible content
passes them while a hostile over-ratio member does not (SQLite audit #986).
Format 1 and newer formats are refused with a clear message, and so is an
archive of another schema.

§13.3 "Restore staging isolation": staging builds ``restore_<run>`` from the
live tables and leaves them untouched, recomputes generated keys, maps the
Library, users and devices (into the same and into a new instance), checks
every foreign key against the staged parents (a parent missing from the
archive is refused even when it still exists live), refuses entity IDs held
by another Library, maps a device to the mapped user's device of the same
id whoever else here uses that id, never writes ``prks.devices``, and stages objects under ``restore_run_objects``: written
when missing, reused when identical, refused when different.
"""

from __future__ import annotations

import csv
import sys
import hashlib
import io
import json
import os
import shutil
import tempfile
import uuid
import zipfile
from types import SimpleNamespace
from unittest import mock
from collections.abc import Callable
from typing import Any, Optional

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.maintenance import archive as r0
from backend.domain.maintenance import staging
from backend.domain.maintenance.archive import ArchiveRefused, Limits
from backend.domain.entity_ids import generate
from backend.domain.maintenance.connection import maintenance_connection
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey
from tests.pg.facade_context import provision_actor
from tests.pg.harness import fixture_rows
from tests.pg.test_backup_export import BackupTestCase
from tests.request_keys import test_key
from backend.domain.organization import tag_commands
from backend.domain.projects import commands as project_commands
from backend.domain.works import work_commands


csv.field_size_limit(sys.maxsize)


def rewrite(path: str, out: str, *, change: Optional[dict[str, Optional[bytes]]] = None,
            extra: Optional[dict[str, bytes]] = None, fix_manifest: bool = True,
            manifest_edit: Optional[Callable[[dict[str, Any]], None]] = None,
            info_edit: Optional[Callable[[zipfile.ZipInfo], None]] = None,
            compress: Optional[set[str]] = None) -> str:
    """A copy of an archive with members changed (None drops one), added, or the manifest edited."""
    change = change or {}
    with zipfile.ZipFile(path) as source:
        members = {name: source.read(name) for name in source.namelist()}
    manifest = json.loads(members.pop("manifest.json"))
    for name, data in change.items():
        if data is None:
            members.pop(name, None)
        else:
            members[name] = data
    if fix_manifest:
        for name, data in members.items():
            entry = _entry(manifest, name)
            if entry is not None:
                entry["size"] = len(data)
                entry["sha256"] = hashlib.sha256(data).hexdigest()
                if "rows" in entry:
                    entry["rows"] = max(0, len(list(csv.reader(io.StringIO(data.decode())))) - 1)
    if manifest_edit is not None:
        manifest_edit(manifest)
    members["manifest.json"] = json.dumps(manifest).encode()
    members.update(extra or {})
    with zipfile.ZipFile(out, "w") as target:
        for name, data in members.items():
            info = zipfile.ZipInfo(name)
            info.compress_type = zipfile.ZIP_DEFLATED if compress and name in compress else zipfile.ZIP_STORED
            if info_edit is not None:
                info_edit(info)
            target.writestr(info, data)
    return out


def _entry(manifest: dict[str, Any], name: str) -> Optional[dict[str, Any]]:
    if name.startswith("db/"):
        return manifest["tables"].get("prks." + name[3:-4])
    if name == "identities/users.csv":
        return manifest["identities"]["users"]
    if name == "identities/devices.csv":
        return manifest["identities"]["devices"]
    if name.startswith("objects/"):
        return manifest["objects"].get(name[len("objects/"):])
    return None


class StagingTestCase(BackupTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.staging_dir = tempfile.mkdtemp(prefix="prks-pg-restore-")
        self.addCleanup(shutil.rmtree, self.staging_dir, True)

    def path(self, name: str) -> str:
        return os.path.join(self.staging_dir, name)

    def refused(self, path: str, reason: str, **kwargs: Any) -> ArchiveRefused:
        with self.assertRaises(ArchiveRefused) as caught:
            r0.open_archive(path, staging_dir=self.staging_dir, **kwargs)
        self.assertEqual(caught.exception.reason, reason, caught.exception.message)
        return caught.exception

    def run_row(self, db: Optional[Database] = None, library_id: Optional[str] = None) -> uuid.UUID:
        rows = fixture_rows(db or self.db, "INSERT INTO prks.restore_runs (library_id) VALUES (%s) RETURNING id",
                            (library_id or self.actor.library_id,))
        return rows[0]["id"]

    def stage(self, path: str, *, conninfo: Optional[str] = None, library_id: Optional[str] = None,
              owner: Optional[str] = None, db: Optional[Database] = None,
              storage: Any = "default") -> staging.Staged:
        archive = r0.open_archive(path, staging_dir=self.staging_dir)
        self.addCleanup(archive.close)
        run_id = self.run_row(db, library_id)
        with maintenance_connection(conninfo or self.conninfo) as conn:
            r0.check_schema(conn, archive)
            try:
                return staging.stage(conn, archive, run_id=run_id,
                                     target_library_id=library_id or self.actor.library_id,
                                     owner_user_id=owner or self.actor.user_id,
                                     storage=self.objects if storage == "default" else storage)
            except BaseException:
                staging.drop_staging(conn, run_id)
                raise

    def staged(self, result: staging.Staged, table: str, db: Optional[Database] = None) -> list[dict[str, Any]]:
        query = f"SELECT * FROM {result.schema}.{table}"
        return (db or self.db).command(lambda tx: tx.execute(query.encode()).fetchall())


class ArchiveContainmentTests(StagingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.create(self.put(b"%PDF-one"))
        self.good = self.backup().path

    def test_a_first_party_archive_passes(self) -> None:
        archive = r0.open_archive(self.good, staging_dir=self.staging_dir)
        self.assertEqual(archive.library_id, self.actor.library_id)
        self.assertEqual(len(archive.objects), 1)

    def test_unsafe_member_names_are_refused(self) -> None:
        for bad in ("/etc/passwd", "C:/x", "objects/../x", "./manifest2", "a\\b", "db//works.csv", "dir/"):
            with self.subTest(name=bad):
                out = rewrite(self.good, self.path("bad.zip"), extra={bad: b"x"})
                self.refused(out, "unsafe_archive_path")

    def test_links_and_special_entries_are_refused(self) -> None:
        def as_symlink(info: zipfile.ZipInfo) -> None:
            if info.filename == "db/works.csv":
                info.external_attr = 0o120777 << 16

        self.refused(rewrite(self.good, self.path("link.zip"), info_edit=as_symlink), "unsafe_archive_entry")

    def test_duplicate_members_are_refused(self) -> None:
        out = rewrite(self.good, self.path("dup.zip"))
        with zipfile.ZipFile(out, "a") as archive, self.assertWarns(UserWarning):
            archive.writestr("db/works.csv", b"again")
        self.refused(out, "duplicate_entry")

    def test_members_outside_the_layout_or_missing_are_refused(self) -> None:
        self.refused(rewrite(self.good, self.path("extra.zip"), extra={"db/evil.csv": b"x"}), "layout")
        self.refused(rewrite(self.good, self.path("missing.zip"), change={"db/works.csv": None},
                             fix_manifest=False), "layout")

    def test_tampered_bytes_are_refused(self) -> None:
        with zipfile.ZipFile(self.good) as source:
            works = source.read("db/works.csv")
        out = rewrite(self.good, self.path("tamper.zip"), change={"db/works.csv": works.replace(b"Created", b"Cr3ated")},
                      fix_manifest=False)
        self.refused(out, "hash_mismatch")

    def test_compression_bounds_pass_first_party_output_and_refuse_bombs(self) -> None:
        # Very compressible content stays stored in a first-party archive, so
        # its ratio is 1 however compressible it is.
        self.sql("UPDATE prks.works SET abstract = %s", ("a" * 2_000_000,))
        compressible = self.backup().path
        r0.open_archive(compressible, staging_dir=self.staging_dir)
        # The same bytes deflated by a hostile writer exceed the ratio limit.
        bomb = rewrite(compressible, self.path("bomb.zip"), compress={"db/works.csv"})
        self.refused(bomb, "compression_ratio")

    def test_entry_count_size_and_free_space_bounds(self) -> None:
        self.refused(self.good, "too_many_entries", limits=Limits(max_entries=5))
        self.refused(self.good, "too_large", limits=Limits(max_uncompressed_bytes=100))
        self.refused(self.good, "disk_space", free_bytes=lambda _path: 1024)

    def test_format_1_and_newer_formats_are_refused_clearly(self) -> None:
        def version(n: int) -> Callable[[dict[str, Any]], None]:
            return lambda manifest: manifest.__setitem__("format_version", n)

        error = self.refused(rewrite(self.good, self.path("v1.zip"), manifest_edit=version(1)), "format_1")
        self.assertIn("SQLite", error.message)
        self.refused(rewrite(self.good, self.path("v3.zip"), manifest_edit=version(3)), "format_newer")
        self.refused(rewrite(self.good, self.path("other.zip"),
                             manifest_edit=lambda m: m.__setitem__("format", "zip")), "not_a_backup")
        with open(self.path("plain.txt"), "wb") as handle:
            handle.write(b"not a zip")
        self.refused(self.path("plain.txt"), "not_a_backup")

    def test_an_archive_of_another_schema_is_refused(self) -> None:
        def drop_column(manifest: dict[str, Any]) -> None:
            manifest["interchange"]["prks.works"] = manifest["interchange"]["prks.works"][:-1]

        def other_fingerprint(manifest: dict[str, Any]) -> None:
            manifest["schema_fingerprint"] = "0" * 64

        for name, edit in (("cols.zip", drop_column), ("fp.zip", other_fingerprint)):
            with self.subTest(case=name):
                archive = r0.open_archive(rewrite(self.good, self.path(name), manifest_edit=edit),
                                          staging_dir=self.staging_dir)
                with maintenance_connection(self.conninfo) as conn, self.assertRaises(ArchiveRefused) as caught:
                    r0.check_schema(conn, archive)
                self.assertEqual(caught.exception.reason, "schema_mismatch")


    def test_encrypted_or_corrupt_members_are_refused_as_unreadable(self) -> None:
        encrypted = rewrite(self.good, self.path("enc.zip"))
        with open(encrypted, "r+b") as handle:  # set the "encrypted" flag of works.csv's directory entry
            raw = handle.read()
            entry = raw.index(b"PK\x01\x02")
            while raw[entry + 46:entry + 46 + len(b"db/works.csv")] != b"db/works.csv":
                entry = raw.index(b"PK\x01\x02", entry + 4)
            handle.seek(entry + 8)
            handle.write((int.from_bytes(raw[entry + 8:entry + 10], "little") | 0x1).to_bytes(2, "little"))
        self.refused(encrypted, "not_a_backup")
        deflated = rewrite(self.good, self.path("deflate.zip"), compress={"db/works.csv"})
        with zipfile.ZipFile(deflated) as source:
            info = source.getinfo("db/works.csv")
        with open(deflated, "r+b") as handle:  # the compressed bytes become an invalid deflate stream
            handle.seek(info.header_offset + 26)
            name_len, extra_len = int.from_bytes(handle.read(2), "little"), int.from_bytes(handle.read(2), "little")
            handle.seek(info.header_offset + 30 + name_len + extra_len)
            handle.write(b"\xff" * info.compress_size)
        self.refused(deflated, "not_a_backup")

    def test_a_zero_length_read_of_a_member_returns_nothing_and_refuses_nothing(self) -> None:
        archive = r0.open_archive(self.good, staging_dir=self.staging_dir)
        self.addCleanup(archive.close)
        member = archive.tables["prks.works"]
        with archive.open_member(member) as handle:
            self.assertEqual(handle.read(0), b"")
            data = b""
            while chunk := handle.read(7):
                data += chunk
        self.assertEqual(len(data), member.size)

    def test_refusals_never_echo_the_manifests_own_text(self) -> None:
        secret = "Private Diary Title"
        error = self.refused(rewrite(self.good, self.path("v.zip"),
                                     manifest_edit=lambda m: m.__setitem__("format_version", secret)), "manifest")
        self.assertNotIn(secret, error.message)

        def other_schema(manifest: dict[str, Any]) -> None:
            manifest["schema_version"] = secret
            manifest["schema_fingerprint"] = "0" * 64

        archive = r0.open_archive(rewrite(self.good, self.path("s.zip"), manifest_edit=other_schema),
                                  staging_dir=self.staging_dir)
        self.addCleanup(archive.close)
        with maintenance_connection(self.conninfo) as conn, self.assertRaises(ArchiveRefused) as caught:
            r0.check_schema(conn, archive)
        self.assertNotIn(secret, caught.exception.message)


class StagingTests(StagingTestCase):
    def test_a_file_put_in_the_archives_path_after_r0_is_never_read(self) -> None:
        self.create(self.put(b"%PDF-pinned"))
        result = self.backup()
        archive = r0.open_archive(result.path, staging_dir=self.staging_dir)
        self.addCleanup(archive.close)
        works = source_text(result.path, "db/works.csv")
        os.replace(rewrite(result.path, self.path("swap.zip"),
                           change={"db/works.csv": works.replace("Created", "Swapped").encode()}), result.path)
        run_id = self.run_row()
        with maintenance_connection(self.conninfo) as conn:
            r0.check_schema(conn, archive)
            staged = staging.stage(conn, archive, run_id=run_id, target_library_id=self.actor.library_id,
                                   owner_user_id=self.actor.user_id, storage=self.objects)
        self.addCleanup(self.drop, staged)
        self.assertNotIn("Swapped", json.dumps(self.staged(staged, "works"), default=str))

    def test_member_bytes_changed_in_place_after_r0_are_refused(self) -> None:
        # The object is larger than the archive file's read buffer, so the
        # bytes R0 hashed are not still buffered when staging reads works.csv
        # again. Python 3.14 sizes that buffer max(min(st_blksize, 8 MiB),
        # io.DEFAULT_BUFFER_SIZE): 128 KiB by default, more on some filesystems.
        blksize = getattr(os.stat(self.out), "st_blksize", 0)  # absent on Windows
        buffer = max(min(blksize, 8 * 1024 * 1024), io.DEFAULT_BUFFER_SIZE)
        self.create(self.put(b"%PDF-in place " + os.urandom(2 * buffer)))
        result = self.backup()
        archive = r0.open_archive(result.path, staging_dir=self.staging_dir)
        self.addCleanup(archive.close)
        with open(result.path, "r+b") as handle:
            raw = handle.read()
            at = raw.index(b"Created")
            handle.seek(at)
            handle.write(b"Cr3ated")
        run_id = self.run_row()
        with maintenance_connection(self.conninfo) as conn, self.assertRaises(ArchiveRefused) as caught:
            r0.check_schema(conn, archive)
            try:
                staging.stage(conn, archive, run_id=run_id, target_library_id=self.actor.library_id,
                              owner_user_id=self.actor.user_id, storage=self.objects)
            finally:
                staging.drop_staging(conn, run_id)
        # The ZIP's own CRC or the manifest hash catches it, whichever ends the read first.
        self.assertIn(caught.exception.reason, {"hash_mismatch", "not_a_backup"})

    def test_a_users_count_other_than_the_manifests_is_refused(self) -> None:
        self.create(self.put())
        result = self.backup()

        def more_users(manifest: dict[str, Any]) -> None:
            manifest["identities"]["users"]["rows"] += 1

        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(rewrite(result.path, self.path("users.zip"), manifest_edit=more_users))
        self.assertEqual(caught.exception.reason, "row_count")

    def test_the_lease_is_renewed_while_a_member_streams(self) -> None:
        from backend.domain.maintenance.format import IO_CHUNK_SIZE

        self.create(self.put(b"%PDF-" + os.urandom(4 * IO_CHUNK_SIZE)))
        result = self.backup()
        for key in list(self.objects.iter_keys("asset-objects")):
            self.objects.delete(key)
        hashing = mock.Mock()
        archive = r0.open_archive(result.path, staging_dir=self.staging_dir, renew=hashing)
        self.addCleanup(archive.close)
        self.assertGreaterEqual(hashing.call_count, 4)
        calls: list[str] = []
        real_put = self.objects.put_new

        def put_new(*args: Any, **kwargs: Any) -> Any:
            calls.append("put")
            return real_put(*args, **kwargs)

        run_id = self.run_row()
        with maintenance_connection(self.conninfo) as conn, \
                mock.patch.object(self.objects, "put_new", side_effect=put_new):
            r0.check_schema(conn, archive)
            staged = staging.stage(conn, archive, run_id=run_id, target_library_id=self.actor.library_id,
                                   owner_user_id=self.actor.user_id, storage=self.objects,
                                   renew=lambda: calls.append("renew"))
        self.addCleanup(self.drop, staged)
        # Renewed per chunk inside the one object's write, not only after it.
        after_put = calls[calls.index("put") + 1:]
        self.assertGreaterEqual(after_put.count("renew"), 5)

    def test_staging_rebuilds_the_library_beside_the_live_tables(self) -> None:
        obj = self.put(b"%PDF-staged")
        work_id = self.create(obj)
        tag = tag_commands.create(self.db, self.ctx, "Philosophy")
        tag_commands.tag_work(self.db, self.ctx, work_id, tag["id"])
        self.ledger_row(self.actor, work_id)
        result = self.backup()
        before = self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"]
        staged = self.stage(result.path)
        self.addCleanup(self.drop, staged)
        self.assertEqual([w["id"] for w in self.staged(staged, "works")], [work_id])
        (tag_row,) = self.staged(staged, "tags")
        live_key = self.sql("SELECT name_key FROM prks.tags WHERE id = %s", (tag["id"],))[0]["name_key"]
        self.assertEqual(tag_row["name_key"], live_key)  # recomputed, never exported
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"], before)
        self.assertEqual((staged.new_devices, staged.objects_written, staged.objects_reused), (0, 0, 1))
        self.assertEqual(self.sql("SELECT namespace, name FROM prks.restore_run_objects WHERE run_id = %s",
                                  (staged.run_id,)), [{"namespace": "asset-objects", "name": obj.key.name}])

    def drop(self, staged: staging.Staged) -> None:
        with maintenance_connection(self.conninfo) as conn:
            staging.drop_staging(conn, staged.run_id)
            staging.drop_staging(conn, staged.run_id)  # idempotent
        self.assertEqual(self.sql("SELECT count(*) AS n FROM pg_namespace WHERE nspname = %s",
                                  (staged.schema,))[0]["n"], 0)

    def test_a_missing_object_is_written_and_a_different_one_is_never_overwritten(self) -> None:
        obj = self.put(b"%PDF-original")
        self.create(obj)
        result = self.backup()
        self.objects.delete(obj.key)
        staged = self.stage(result.path)
        self.addCleanup(self.drop, staged)
        self.assertEqual(staged.objects_written, 1)
        with self.objects.open_read(obj.key) as handle:
            self.assertEqual(handle.read(), b"%PDF-original")
        self.objects.delete(obj.key)
        self.objects.put_new(obj.key, lambda stream: stream.write(b"%PDF-imposter"))
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(result.path)
        self.assertEqual(caught.exception.reason, "object_conflict")
        with self.objects.open_read(obj.key) as handle:
            self.assertEqual(handle.read(), b"%PDF-imposter")

    def test_a_parent_missing_from_the_archive_is_refused_even_if_it_exists_live(self) -> None:
        work_id = self.create(self.put())
        tag = tag_commands.create(self.db, self.ctx, "Kept live")
        tag_commands.tag_work(self.db, self.ctx, work_id, tag["id"])
        result = self.backup()
        with zipfile.ZipFile(result.path) as source:
            tags = source.read("db/tags.csv").decode()
        header = tags.splitlines()[0] + "\n"
        keys = source_text(result.path, "db/tag_keys.csv").splitlines()[0] + "\n"
        lifecycle = source_text(result.path, "db/sync_tag_lifecycle.csv").splitlines()[0] + "\n"
        out = rewrite(result.path, self.path("orphan.zip"), change={
            "db/tags.csv": header.encode(), "db/tag_keys.csv": keys.encode(),
            "db/sync_tag_lifecycle.csv": lifecycle.encode()})
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(out)
        self.assertEqual(caught.exception.reason, "foreign_key")
        self.assertIn("prks.work_tags", caught.exception.message)

    def test_a_question_hierarchy_cycle_is_refused(self) -> None:
        project = project_commands.create(self.db, self.ctx, {"title": "Inquiry"}, test_key("POST /api/projects"))["id"]
        route = "POST /api/projects/{project_id}/questions"
        first = project_commands.create_question(self.db, self.ctx, project, {"statement": "Why?"}, test_key(route))
        project_commands.create_question(self.db, self.ctx, project,
                                         {"statement": "How?", "parent_question_id": first["id"]}, test_key(route))
        result = self.backup()
        self.stage(result.path)
        text = source_text(result.path, "db/research_questions.csv")
        child = next(row for row in csv.DictReader(io.StringIO(text)) if row["parent_question_id"])["id"]
        root = f"{first['id']},{project},,"
        self.assertEqual(text.count(root), 1)
        text = text.replace(root, f"{first['id']},{project},{child},")
        out = rewrite(result.path, self.path("cycle.zip"), change={"db/research_questions.csv": text.encode()})
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(out)
        self.assertEqual(caught.exception.reason, "hierarchy_cycle")
        self.assertIn("prks.research_questions", caught.exception.message)

    def test_ids_still_held_by_another_library_are_refused(self) -> None:
        self.create(self.put())
        result = self.backup()
        other = self.other_actor()
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(result.path, library_id=other.library_id, owner=other.user_id)
        self.assertEqual(caught.exception.reason, "ids_in_other_library")

    def test_staging_reads_every_member_through_one_open_archive(self) -> None:
        for n in range(3):
            self.create(self.put(b"%PDF-" + bytes([65 + n])))
        result = self.backup()
        for key in list(self.objects.iter_keys("asset-objects")):
            self.objects.delete(key)  # every object is written from the archive
        real = zipfile.ZipFile
        with mock.patch.object(r0.zipfile, "ZipFile", side_effect=real) as opened:
            staged = self.stage(result.path)
        self.addCleanup(self.drop, staged)
        self.assertEqual(staged.objects_written, 3)
        self.assertEqual(opened.call_count, 1)  # R0 validates it, and staging reads that same handle

    def test_the_lease_is_renewed_while_a_present_object_is_verified(self) -> None:
        from backend.domain.maintenance.format import IO_CHUNK_SIZE

        self.create(self.put(b"%PDF-" + os.urandom(4 * IO_CHUNK_SIZE)))
        result = self.backup()  # the object stays present, so staging verifies and reuses it
        archive = r0.open_archive(result.path, staging_dir=self.staging_dir)
        self.addCleanup(archive.close)
        calls: list[str] = []
        real_open = self.objects.open_read

        def open_read(*args: Any, **kwargs: Any) -> Any:
            calls.append("open")
            return real_open(*args, **kwargs)

        run_id = self.run_row()
        with maintenance_connection(self.conninfo) as conn, \
                mock.patch.object(self.objects, "open_read", side_effect=open_read):
            r0.check_schema(conn, archive)
            staged = staging.stage(conn, archive, run_id=run_id, target_library_id=self.actor.library_id,
                                   owner_user_id=self.actor.user_id, storage=self.objects,
                                   renew=lambda: calls.append("renew"))
        self.addCleanup(self.drop, staged)
        self.assertEqual(staged.objects_reused, 1)
        self.assertGreaterEqual(calls[calls.index("open") + 1:].count("renew"), 5)

    def held_elsewhere(self, path: str) -> None:
        """Staging refuses before it records or touches the key."""
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(path)
        self.assertEqual(caught.exception.reason, "object_in_other_library")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.restore_run_objects")[0]["n"], 0)

    def test_the_lease_is_renewed_between_the_checks_of_missing_objects(self) -> None:
        keys = [StorageKey(NAMESPACE_ASSET_OBJECTS, f"{n}.mp3") for n in range(3)]
        seen: list[str] = []

        def stat(key: StorageKey) -> None:
            seen.append("stat")

        left = {key: staging.LeftOut(size=1, sha256="0" * 64) for key in keys}
        storage: Any = SimpleNamespace(stat=stat)
        self.assertEqual(staging.with_absent(storage, left, lambda: seen.append("renew"), len), 3)
        self.assertEqual(seen, ["renew", "stat"] * 3)

    def test_an_asset_object_another_library_names_is_never_reused(self) -> None:
        obj = self.put(b"%PDF-shared bytes")
        work_id = self.create(obj)
        result = self.backup()
        work_commands.delete(self.db, self.ctx, work_id)
        self.sql("DELETE FROM prks.object_cleanup_claims WHERE name = %s", (obj.key.name,))
        other = self.other_actor()
        self.create(obj, ctx=other.context)  # Library B now owns the key, with the same bytes
        self.held_elsewhere(result.path)

    def test_an_object_another_library_released_is_never_reused(self) -> None:
        obj = self.put(b"%PDF-released bytes")
        work_id = self.create(obj)
        result = self.backup()
        work_commands.delete(self.db, self.ctx, work_id)
        other = self.other_actor()
        self.sql("UPDATE prks.object_cleanup_claims SET library_id = %s WHERE name = %s",
                 (other.library_id, obj.key.name))
        self.held_elsewhere(result.path)

    def test_a_portrait_another_library_names_is_never_reused(self) -> None:
        from tests.pg.test_objects_lifecycle import key
        from backend.storage.objects import NAMESPACE_PORTRAITS

        portrait = key("P-portrait.webp", NAMESPACE_PORTRAITS)
        info = self.objects.put_new(portrait, lambda stream: stream.write(b"RIFF\x04\x00\x00\x00WEBPVP8 "), hash=True)
        person_sql = ("INSERT INTO prks.persons (library_id, id, last_name, image_url, portrait_locator, "
                      "portrait_sha256, portrait_byte_size, portrait_source_url) "
                      "VALUES (%s, %s, 'X', 'https://example.test/p.webp', %s, %s, %s, 'https://example.test/p.webp')")
        mine = generate("P")
        self.sql(person_sql, (self.actor.library_id, mine, portrait.name, info.sha256, info.size))
        result = self.backup()
        self.sql("UPDATE prks.persons SET image_url = '', portrait_locator = NULL, portrait_sha256 = NULL, "
                 "portrait_byte_size = NULL, portrait_source_url = NULL WHERE id = %s", (mine,))
        other = self.other_actor()
        self.sql(person_sql, (other.library_id, generate("P"), portrait.name, info.sha256, info.size))
        self.held_elsewhere(result.path)

    def test_an_object_another_librarys_restore_is_staging_is_never_reused(self) -> None:
        obj = self.put(b"%PDF-contested bytes")
        self.create(obj)
        result = self.backup()
        other = self.other_actor()
        run = self.run_row(library_id=other.library_id)
        self.sql("INSERT INTO prks.restore_run_objects (run_id, namespace, name) VALUES (%s, %s, %s)",
                 (run, obj.key.namespace, obj.key.name))
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(result.path)
        self.assertEqual(caught.exception.reason, "object_in_other_library")

    def test_a_partial_global_key_held_by_another_library_is_refused(self) -> None:
        obj = self.put(b"%PDF-upload")
        item_sql = ("INSERT INTO prks.processing_items (library_id, id, original_filename, object_locator, sha256, "
                    "byte_size, upload_key) VALUES (%s, %s, 'a.pdf', %s, %s, %s, %s)")
        mine = generate("PI")
        self.sql(item_sql, (self.actor.library_id, mine, obj.key.name, obj.sha256, obj.size, "up-1"))
        result = self.backup()
        # The upload left this Library and another one now holds its key (ready items only are unique).
        self.sql("UPDATE prks.processing_items SET status = 'deleted', object_locator = NULL, deleted_at = now() "
                 "WHERE id = %s", (mine,))
        other = self.other_actor()
        self.sql(item_sql, (other.library_id, generate("PI"), obj.key.name, obj.sha256, obj.size, "up-2"))
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(result.path)
        self.assertEqual(caught.exception.reason, "ids_in_other_library")

    def test_library_scoped_keys_shared_with_another_library_are_no_collision(self) -> None:
        other = self.other_actor()
        for library_id in (self.actor.library_id, other.library_id):
            self.sql("INSERT INTO prks.library_settings (library_id, key, value) VALUES (%s, 'theme', 'dark')",
                     (library_id,))
        result = self.backup()  # verified by staging, so this alone fails on a false collision
        staged = self.stage(result.path)
        self.addCleanup(self.drop, staged)
        self.assertEqual([r["key"] for r in self.staged(staged, "library_settings")], ["theme"])

    def test_a_device_id_another_account_uses_here_stays_the_mapped_users(self) -> None:
        self.ledger_row(self.actor)
        self.ledger_row(self.actor, "W-2")
        result = self.backup()
        other = self.other_actor()
        self.sql("DELETE FROM prks.sync_operations")
        self.sql("UPDATE prks.devices SET user_id = %s WHERE id = %s", (other.user_id, self.actor.device_id))
        staged = self.stage(result.path)
        self.addCleanup(self.drop, staged)
        self.assertEqual(staged.new_devices, 1)
        self.assertEqual([(op["user_id"], op["device_id"]) for op in self.staged(staged, "sync_operations")],
                         [(self.actor.user_id, self.actor.device_id)] * 2)

    def test_a_ledger_row_naming_a_device_of_another_archive_user_is_refused(self) -> None:
        other = self.other_actor()
        self.ledger_row(self.actor)
        self.ledger_row(SimpleNamespace(library_id=self.actor.library_id, device_id=other.device_id,
                                        user_id=other.user_id), "W-2")
        result = self.backup()
        devices = source_text(result.path, "identities/devices.csv").replace(other.user_id, self.actor.user_id)
        moved = rewrite(result.path, self.path("moved.zip"), change={"identities/devices.csv": devices.encode()})
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(moved)
        self.assertEqual(caught.exception.reason, "identity")


    def test_rows_must_name_exactly_the_archives_objects(self) -> None:
        obj = self.put(b"%PDF-referenced")
        self.create(obj)
        result = self.backup()
        member = f"objects/asset-objects/{obj.key.name}"

        def drop_entry(manifest: dict[str, Any]) -> None:
            manifest["objects"].pop(f"asset-objects/{obj.key.name}")

        missing = rewrite(result.path, self.path("missing.zip"), change={member: None}, manifest_edit=drop_entry)
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(missing)
        self.assertEqual(caught.exception.reason, "object_missing")

        stray = b"%PDF-stray"

        def add_entry(manifest: dict[str, Any]) -> None:
            manifest["objects"]["asset-objects/stray.pdf"] = {
                "size": len(stray), "sha256": hashlib.sha256(stray).hexdigest()}

        extra = rewrite(result.path, self.path("extra.zip"), manifest_edit=add_entry,
                        extra={"objects/asset-objects/stray.pdf": stray})
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(extra)
        self.assertEqual(caught.exception.reason, "object_unreferenced")

        assets = source_text(result.path, "db/assets.csv").replace(obj.sha256, hashlib.sha256(b"other").hexdigest())
        mismatch = rewrite(result.path, self.path("mismatch.zip"), change={"db/assets.csv": assets.encode()})
        with self.assertRaises(ArchiveRefused) as caught:
            self.stage(mismatch)
        self.assertEqual(caught.exception.reason, "object_mismatch")

    def test_an_object_that_is_not_the_type_its_name_declares_is_refused(self) -> None:
        from tests.pg.test_objects_lifecycle import key
        from backend.storage.objects import NAMESPACE_PORTRAITS, NAMESPACE_REMOTE_IMAGES

        pdf = self.put(b"%PDF-1.7 a real document")
        self.create(pdf)
        webp, jpeg = b"RIFF\x10\x00\x00\x00WEBPVP8 tail", b"\xff\xd8\xff\xe0 a jpeg image"
        portrait = key("P-portrait.webp", NAMESPACE_PORTRAITS)
        portrait_info = self.objects.put_new(portrait, lambda stream: stream.write(webp), hash=True)
        self.sql("INSERT INTO prks.persons (library_id, id, last_name, image_url, portrait_locator, portrait_sha256, "
                 "portrait_byte_size, portrait_source_url) VALUES (%s, %s, 'X', 'https://example.test/p', %s, %s, %s, "
                 "'https://example.test/p')",
                 (self.actor.library_id, generate("P"), portrait.name, portrait_info.sha256, portrait_info.size))
        saved = key("saved.jpg", NAMESPACE_REMOTE_IMAGES)
        saved_info = self.objects.put_new(saved, lambda stream: stream.write(jpeg), hash=True)
        self.sql("INSERT INTO prks.remote_images (library_id, source_url, locator, sha256, byte_size) "
                 "VALUES (%s, 'https://example.test/i', %s, %s, %s)",
                 (self.actor.library_id, saved.name, saved_info.sha256, saved_info.size))
        result = self.backup()
        staged = self.stage(result.path)  # a backup whose objects are what their names say stages
        self.drop(staged)
        for stored_key in (pdf.key, portrait, saved):  # each archive below would be written, not compared
            self.objects.delete(stored_key)

        def swapped(member: str, good: bytes, bad: bytes, table: str) -> str:
            self.assertEqual(len(bad), len(good))  # only the hash changes in the rows
            rows = source_text(result.path, table).replace(hashlib.sha256(good).hexdigest(),
                                                            hashlib.sha256(bad).hexdigest())
            return rewrite(result.path, self.path(f"{hashlib.sha256(bad).hexdigest()}.zip"),
                           change={member: bad, table: rows.encode()})

        cases = {
            "html as a PDF": swapped(f"objects/asset-objects/{pdf.key.name}", b"%PDF-1.7 a real document",
                                     b"<html><script>alert(1)</script>"[:24], "db/assets.csv"),
            "a PDF as a WebP portrait": swapped(f"objects/portraits/{portrait.name}", webp,
                                                b"%PDF-1.7 not an image"[:len(webp)], "db/persons.csv"),
            "a JPEG under a WebP name": swapped(f"objects/portraits/{portrait.name}", webp,
                                                (b"\xff\xd8\xff" + b"x" * 30)[:len(webp)], "db/persons.csv"),
            "SVG as a saved JPEG": swapped(f"objects/remote-images/{saved.name}", jpeg,
                                           b"<svg onload=alert(1)>  "[:len(jpeg)], "db/remote_images.csv"),
        }
        renamed = pdf.key.name[:-len(".pdf")] + ".html"

        def rename_entry(manifest: dict[str, Any]) -> None:
            manifest["objects"][f"asset-objects/{renamed}"] = manifest["objects"].pop(f"asset-objects/{pdf.key.name}")

        cases["a PDF under a name that is not .pdf"] = rewrite(
            result.path, self.path("renamed.zip"), manifest_edit=rename_entry,
            change={f"objects/asset-objects/{pdf.key.name}": None,
                    "db/assets.csv": source_text(result.path, "db/assets.csv").replace(pdf.key.name, renamed).encode()},
            extra={f"objects/asset-objects/{renamed}": b"%PDF-1.7 a real document"})
        for case, archive in cases.items():
            with self.subTest(case):
                with self.assertRaises(ArchiveRefused) as caught:
                    self.stage(archive)
                self.assertEqual(caught.exception.reason, "object_type")
                self.assertEqual([k for k in (pdf.key, portrait, saved) if self.objects.stat(k) is not None], [])

    def test_a_sound_file_is_what_its_name_says(self) -> None:
        for name, head, holds in (("1_ab_talk.mp3", b"ID3\x04" + b"\0" * 8, True), ("1_ab_talk.mp3", b"<html><body>", False),
                                  ("1_ab_talk.flac", b"ID3\x04" + b"\0" * 8, False), ("1_ab_talk.exe", b"ID3\x04" + b"\0" * 8, False)):
            with self.subTest(name=name, head=head):
                self.assertIs(staging._declared_type_holds(StorageKey(NAMESPACE_ASSET_OBJECTS, name), head), holds)

    def test_role_tiebreaks_are_renumbered_from_the_live_sequence_in_order(self) -> None:
        work_id = self.create(self.put())
        people = [generate("P") for _ in range(3)]
        for person_id in people:
            self.sql("INSERT INTO prks.persons (library_id, id, last_name) VALUES (%s, %s, 'X')",
                     (self.actor.library_id, person_id))
        for person_id in reversed(people):  # all tie on order_index; seq alone orders them
            self.sql("INSERT INTO prks.roles (library_id, work_id, person_id, role_type, order_index) "
                     "VALUES (%s, %s, %s, 'Author', 0)", (self.actor.library_id, work_id, person_id))
        archived = [r["person_id"] for r in self.sql("SELECT person_id FROM prks.roles ORDER BY seq")]
        live_seqs = {r["seq"] for r in self.sql("SELECT seq FROM prks.roles")}
        result = self.backup()
        staged = self.stage(result.path)
        self.addCleanup(self.drop, staged)
        rows = sorted(self.staged(staged, "roles"), key=lambda r: r["seq"])
        self.assertEqual([r["person_id"] for r in rows], archived)
        self.assertFalse({r["seq"] for r in rows} & live_seqs)  # no other Library's value can be hit
        later = self.sql("SELECT nextval(pg_get_serial_sequence('prks.roles', 'seq')) AS v")[0]["v"]
        self.assertGreater(later, max(r["seq"] for r in rows))  # R4 needs no setval

class NewInstanceTests(StagingTestCase):
    def target(self) -> tuple[Database, Any, LocalFilesystemStorage, str]:
        name = self.harness.create_database("target")
        self.addCleanup(self.harness.drop_database, name)
        target_db = Database(DatabaseConfig(conninfo=self.harness.conninfo(name), role="test",
                                            pool_min=0, pool_max=4))
        self.addCleanup(target_db.close)
        target = provision_actor(target_db, name="New")
        root = tempfile.mkdtemp(prefix="prks-pg-target-")
        self.addCleanup(shutil.rmtree, root, True)
        return target_db, target, LocalFilesystemStorage(root), name

    def test_a_restore_into_a_new_instance_maps_library_users_and_devices(self) -> None:
        obj = self.put(b"%PDF-travelling")
        work_id = self.create(obj)
        self.ledger_row(self.actor, work_id)
        result = self.backup()
        target_db, target, target_objects, name = self.target()
        devices_before = target_db.command(lambda tx: tx.execute("SELECT count(*) AS n FROM prks.devices")
                                           .fetchall())[0]["n"]
        staged = self.stage(result.path, conninfo=self.harness.conninfo(name), library_id=target.library_id,
                            owner=target.user_id, db=target_db, storage=target_objects)
        works = self.staged(staged, "works", target_db)
        self.assertEqual([(w["id"], w["library_id"]) for w in works], [(work_id, target.library_id)])
        (op,) = self.staged(staged, "sync_operations", target_db)
        self.assertEqual((op["user_id"], op["library_id"]), (target.user_id, target.library_id))
        self.assertEqual(op["device_id"], self.actor.device_id)
        self.assertEqual(staged.new_devices, 1)
        self.assertEqual(staged.objects_written, 1)
        self.assertIsNotNone(target_objects.stat(StorageKey("asset-objects", obj.key.name)))
        # Staging never writes prks.devices: R4 inserts new devices.
        self.assertEqual(target_db.command(lambda tx: tx.execute("SELECT count(*) AS n FROM prks.devices")
                                           .fetchall())[0]["n"], devices_before)

    def test_archive_users_mapped_to_one_user_share_its_device_of_the_same_id(self) -> None:
        other = self.other_actor()
        self.sql("INSERT INTO prks.devices (id, user_id) VALUES (%s, %s)", (self.actor.device_id, other.user_id))
        self.ledger_row(self.actor)
        self.ledger_row(SimpleNamespace(library_id=self.actor.library_id, device_id=self.actor.device_id,
                                        user_id=other.user_id), "W-2")
        result = self.backup()
        self.assertEqual(len(self.rows(result, "identities/devices.csv")), 2)
        target_db, target, target_objects, name = self.target()
        staged = self.stage(result.path, conninfo=self.harness.conninfo(name), library_id=target.library_id,
                            owner=target.user_id, db=target_db, storage=target_objects)
        self.assertEqual(staged.new_devices, 1)
        self.assertEqual([(op["user_id"], op["device_id"]) for op in self.staged(staged, "sync_operations", target_db)],
                         [(target.user_id, self.actor.device_id)] * 2)

    def test_archive_users_mapped_to_one_user_keep_the_newest_list_of_pins(self) -> None:
        for record, actor, day in (("W-1", self.actor, 1), ("W-2", self.other_actor(), 3), ("W-3", self.other_actor(), 2)):
            self.sql("INSERT INTO prks.pin_lists (library_id, user_id, pins, changed_at) VALUES (%s, %s, "
                     "jsonb_build_array(jsonb_build_object('type', 'work', 'id', %s::text)), make_timestamptz(2026, 5, %s, 0, 0, 0))",
                     (self.actor.library_id, actor.user_id, record, day))
        result = self.backup()
        target_db, target, target_objects, name = self.target()
        staged = self.stage(result.path, conninfo=self.harness.conninfo(name), library_id=target.library_id,
                            owner=target.user_id, db=target_db, storage=target_objects)
        self.assertEqual([(row["user_id"], row["pins"]) for row in self.staged(staged, "pin_lists", target_db)],
                         [(target.user_id, [{"type": "work", "id": "W-2"}])])

    def test_archive_users_mapped_to_one_user_keep_the_newest_place_in_a_file(self) -> None:
        self.create(self.put(b"%PDF-read"))
        others = [self.other_actor(), self.other_actor()]
        for page, actor, day in ((5, self.actor, 1), (9, others[0], 3), (7, others[1], 2)):
            self.sql("INSERT INTO prks.reading_places (library_id, asset_id, user_id, page, read_at) "
                     "SELECT library_id, id, %s, %s, make_timestamptz(2026, 5, %s, 0, 0, 0) FROM prks.assets",
                     (actor.user_id, page, day))
        result = self.backup()
        target_db, target, target_objects, name = self.target()
        staged = self.stage(result.path, conninfo=self.harness.conninfo(name), library_id=target.library_id,
                            owner=target.user_id, db=target_db, storage=target_objects)
        self.assertEqual([(row["user_id"], row["page"]) for row in self.staged(staged, "reading_places", target_db)],
                         [(target.user_id, 9)])


def source_text(path: str, name: str) -> str:
    with zipfile.ZipFile(path) as source:
        return source.read(name).decode()
