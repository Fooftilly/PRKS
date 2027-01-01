"""The PostgreSQL backup and restore routes' rules that need no worker (PG-C1 #640, ``backend.api.maintenance``).

``tests/pg/test_postgres_library_start.py`` drives the round trip through a
real process. These tests cover who may use a route and what a staged
upload is bound to.
"""

from __future__ import annotations

import itertools
import os
import shutil
import tempfile
import time
import unittest
import uuid
from typing import Any
from unittest import mock

import psycopg
from psycopg import sql

from backend.api import maintenance
from backend.api_contract.maintenance import BackupOverview
from backend.domain.maintenance import staged
from backend.domain.maintenance.overview import library_overview
from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.library import PostgresLibrary
from backend.storage.config import StorageConfig
from tests.pg.facade_context import provision_actor
from tests.pg.harness import PostgresHarness, get_harness


class MaintenanceApiTests(unittest.TestCase):
    harness: PostgresHarness

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.harness = get_harness()

    def setUp(self) -> None:
        super().setUp()
        name = self.harness.create_database("maint")
        self.addCleanup(self.harness.drop_database, name)
        self.db_name = name
        self.db = Database(DatabaseConfig(conninfo=self.harness.conninfo(name), role="test", pool_min=0, pool_max=4))
        self.addCleanup(self.db.close)
        self.root = tempfile.mkdtemp(prefix="prks-pg-maint-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.library = PostgresLibrary(self.db, storage=StorageConfig.for_testing(self.root))
        self.owner = provision_actor(self.db)

    def test_a_reader_may_not_stage_restore_or_download(self) -> None:
        reader = provision_actor(self.db, name="Shared", role="reader").context
        received: list[str] = []
        calls = (
            lambda: maintenance.stage_upload(self.library, reader, self.root, received.append),
            lambda: maintenance.restore_staged(self.library, reader, self.root,
                                               {"token": "0" * 32, "confirm": "RESTORE"}),
            lambda: maintenance.archive_for_download(self.library, reader, self.root, "0" * 32),
            lambda: library_overview(self.db, reader),
        )
        for call in calls:
            with self.subTest(call=call), self.assertRaises(AccessRefused) as caught:
                call()
            self.assertIs(caught.exception.refusal, Refusal.FORBIDDEN)
        self.assertEqual(received, [])  # refused before the body is read

    def test_the_overview_names_the_last_backup_and_counts_what_an_archive_counts(self) -> None:
        ctx = self.owner.context
        empty = library_overview(self.db, ctx)
        self.assertEqual(empty, {"last_backup": None, "library": {
            "works": 0, "pdf_files": 0, "persons": 0, "annotations": 0, "changed_at": None},
            "recordings": {"files": 0, "bytes": 0}})
        other = provision_actor(self.db, name="Other").context
        with psycopg.connect(self.harness.fixture_conninfo(self.db_name), autocommit=True) as conn:
            for library in (ctx.library_id, other.library_id):
                conn.execute("INSERT INTO prks.persons (id, library_id, last_name, updated_at)"
                             " VALUES (%s, %s, 'Counted', '2026-12-26 19:00+00')", (f"P-{uuid.uuid4().hex.upper()}", library))
            for library, user, state, made in (
                    (ctx.library_id, ctx.user_id, "published", "2026-12-25 10:00+00"),
                    (ctx.library_id, None, "published", "2026-12-24 10:00+00"),
                    (ctx.library_id, None, "failed", "2026-12-26 10:00+00"),
                    (other.library_id, other.user_id, "published", "2026-12-26 11:00+00")):
                conn.execute("INSERT INTO prks.backup_runs (library_id, requested_by, state, started_at, finished_at,"
                             " archive_bytes, archive_sha256) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                             (library, user, state, made, made, 1 if state == "published" else None,
                              "0" * 64 if state == "published" else None))
            name = conn.execute("SELECT display_name FROM prks.users WHERE id = %s", (ctx.user_id,)).fetchone()
        assert name is not None
        shown = library_overview(self.db, ctx)
        BackupOverview.model_validate(shown)
        self.assertEqual(shown["last_backup"], {"created_at": "2026-12-25T10:00:00+00:00", "created_by": name[0],
                                                "left_out_files": 0})
        self.assertEqual((shown["library"]["persons"], shown["library"]["changed_at"]), (1, "2026-12-26T19:00:00+00:00"))
        # A change that only one table of the backup records.
        with psycopg.connect(self.harness.fixture_conninfo(self.db_name), autocommit=True) as conn:
            for table, title, prefix, moment in (("positions", "name", "P", "2026-12-27"),
                                                 ("research_projects", "title", "RP", "2026-12-28")):
                conn.execute(sql.SQL("INSERT INTO prks.{} (id, library_id, {}, updated_at) VALUES (%s, %s, 'Later', %s)").format(
                    sql.Identifier(table), sql.Identifier(title)), (f"{prefix}-{uuid.uuid4().hex.upper()}", ctx.library_id, moment))
                changed = library_overview(self.db, ctx)["library"]["changed_at"]
                self.assertTrue(changed.startswith(moment), (table, changed))
            for owner, moment in ((other, "2026-12-30"), (ctx, "2026-12-29")):
                conn.execute("INSERT INTO prks.note_templates (id, library_id, user_id, name, body, updated_at)"
                             " VALUES (%s, %s, %s, 'Later', 'Text', %s)",
                             (f"NT-{uuid.uuid4().hex.upper()}", owner.library_id, owner.user_id, moment))
            for owner, moment in ((other, "2026-12-30"), (ctx, "2026-12-29")):
                self.assertEqual(library_overview(self.db, owner)["library"]["changed_at"], f"{moment}T00:00:00+00:00")
            sites = ("INSERT INTO prks.player_sites (library_id, id, page_host, page_form, player_form, updated_at)"
                     " VALUES (%s, 'site-' || md5(%s), 'm.example', '/{id}', 'https://m.example/e/{id}', %s)")
            off = "INSERT INTO prks.player_sites_off (library_id, provider, updated_at) VALUES (%s, 'ted', %s)"
            conn.execute(sites, (other.library_id, other.library_id, "2027-01-02"))
            conn.execute(off, (other.library_id, "2027-01-02"))
            self.assertTrue(library_overview(self.db, ctx)["library"]["changed_at"].startswith("2026-12-29"))
            conn.execute(sites, (ctx.library_id, ctx.library_id, "2026-12-30"))
            self.assertTrue(library_overview(self.db, ctx)["library"]["changed_at"].startswith("2026-12-30"))
            conn.execute(off, (ctx.library_id, "2026-12-31"))
            self.assertTrue(library_overview(self.db, ctx)["library"]["changed_at"].startswith("2026-12-31"))

    def test_a_staged_token_is_bound_to_the_user_who_uploaded_it(self) -> None:
        token = "a" * 32
        assert self.owner.context.user_id is not None
        path = staged.staged_path(self.root, token, self.owner.context.user_id)
        with open(path, "wb") as handle:
            handle.write(b"not read")
        other = provision_actor(self.db, name="Other").context
        status, body, epoch = maintenance.restore_staged(self.library, other, self.root,
                                                         {"token": token, "confirm": "RESTORE"})
        self.assertEqual((status, body["reason"], epoch), (400, "unknown_token", None))
        self.assertTrue(os.path.exists(path))

    def test_a_restore_needs_the_confirmation(self) -> None:
        status, body, _epoch = maintenance.restore_staged(self.library, self.owner.context, self.root,
                                                          {"token": "a" * 32})
        self.assertEqual((status, body["reason"]), (400, "confirmation_required"))

    def test_an_unpublished_run_is_not_downloadable(self) -> None:
        self.assertIsNone(maintenance.archive_for_download(self.library, self.owner.context, self.root,
                                                           "not-a-token"))
        self.assertIsNone(maintenance.archive_for_download(self.library, self.owner.context, self.root,
                                                           "0" * 32))

    def test_the_summary_counts_only_asset_objects_as_files(self) -> None:
        from types import SimpleNamespace

        from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, NAMESPACE_PORTRAITS, StorageKey

        archive = SimpleNamespace(
            manifest={"created_at": "2026-11-09T00:00:00Z"},
            tables={"prks.works": SimpleNamespace(rows=2)},
            objects={StorageKey(NAMESPACE_ASSET_OBJECTS, "a" * 64): None,
                     StorageKey(NAMESPACE_ASSET_OBJECTS, "b" * 64): None,
                     StorageKey(NAMESPACE_PORTRAITS, "c" * 64): None}, left_out={})
        summary = staged.summarize(archive)  # pyright: ignore[reportArgumentType]  # a stand-in archive
        self.assertEqual((summary["works"], summary["pdf_files"], summary["persons"]), (2, 2, None))

    def test_a_timestamp_that_is_not_a_string_is_unknown(self) -> None:
        from types import SimpleNamespace

        from backend.api_contract.maintenance import StagedSummary

        for created_at in (123, None, ["2026"], {"at": 1}):
            archive = SimpleNamespace(manifest={"created_at": created_at},
                                      tables={"prks.works": SimpleNamespace(rows=0)}, objects={}, left_out={})
            summary = staged.summarize(archive)  # pyright: ignore[reportArgumentType]  # a stand-in archive
            with self.subTest(created_at=created_at):
                self.assertIsNone(summary["created_at"])
                StagedSummary.model_validate(summary)

    def test_progress_follows_a_long_backup_until_it_publishes(self) -> None:
        # The token exists only in the ``ready`` line: the stream must not give
        # up on a backup that runs long, however many polls it takes.
        import json

        ctx = self.owner.context
        lines: list[dict[str, Any]] = []
        run = uuid.uuid4()

        def write_line(line: dict[str, Any]) -> None:
            lines.append(line)
            if len(lines) == 50:  # far past any old deadline in polls: the worker finishes
                with psycopg.connect(self.harness.fixture_conninfo(self.db_name), autocommit=True) as conn:
                    conn.execute("UPDATE prks.jobs SET state = 'succeeded', attempts = GREATEST(attempts, 1), lease_id = NULL,"
                               " locked_by = NULL, locked_until = NULL, finished_at = now(), progress = %s::jsonb"
                               " WHERE library_id = %s AND kind = 'backup.create'",
                               (json.dumps({"backup_run": str(run)}), ctx.library_id))

        with mock.patch.object(time, "monotonic", side_effect=itertools.count(0, 3600)):
            maintenance.stream_backup(self.library, ctx, write_line, poll=0)
        self.assertEqual(lines[-1]["phase"], "ready")
        self.assertEqual(lines[-1]["token"], run.hex)
        self.assertFalse(any(line["phase"] == "failed" for line in lines))

    def test_old_staged_uploads_are_pruned(self) -> None:
        old = staged.staged_path(self.root, "b" * 32, "u")
        fresh = staged.staged_path(self.root, "c" * 32, "u")
        for path in (old, fresh):
            with open(path, "wb"):
                pass
        past = time.time() - staged.STAGED_TTL_SECONDS - 5
        os.utime(old, (past, past))
        self.assertEqual(staged.prune_staged(self.root), 1)
        self.assertEqual((os.path.exists(old), os.path.exists(fresh)), (False, True))


if __name__ == "__main__":
    unittest.main()
