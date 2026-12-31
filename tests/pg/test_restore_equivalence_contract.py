"""A restored Library equals the Library that was backed up (#1461, #651).

The Library holds the connected Work of ``tests/pg/test_work_delete_contract.py``
with a PDF that has text, and its jobs have run. After the backup every
feature changes: the connected Work is deleted and its bytes are removed, the
bystander is renamed, a Work with a new PDF is added. The contract of the
restore:

- before a job runs, the Library holds no derived row, so no search answers
  from the replaced state; the production consistency check confirms nothing
  and reports the derived rows as pending, and every read names live entities;
- after the jobs, every content table holds the rows of the backup, the bytes
  of each restored File are stored, the derived rows equal those before the
  backup, each list, search and graph read answers what it answered then, the
  check finds nothing and a full rebuild changes no derived row;
- the bytes only the replaced catalogue named are held and stay stored;
- another Library keeps every row in every table, its queued job, its stored
  bytes and its read answers.
"""

from __future__ import annotations

import dataclasses
import shutil
import tempfile
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any, cast

from psycopg import sql

from backend.domain.identity.request_context import RequestContext
from backend.domain.maintenance import backup, consistency, restore, tables
from backend.domain.maintenance.backup import BackupResult
from backend.domain.maintenance.restore import RestoreResult
from backend.domain.objects import jobs as object_jobs
from backend.domain.page_labels import materialize as page_label_jobs
from backend.domain.research import note_links
from backend.domain.search import rebuild, search_commands
from backend.domain.works import work_commands
from backend.jobs.handlers import HandlerRegistry
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey
from backend.version import PRKS_VERSION as VERSION
from tests import acting_context, interaction_evidence, notes_fixtures
from tests.pg.facade_context import Actor, provision_actor
from tests.pg.test_work_delete_contract import Connected
from tests.pg.test_work_pdf_replace_contract import OLD_TEXT, ReplaceContractTestCase

# Identity columns the restore renumbers from the live sequence.
_RENUMBERED = frozenset({"seq"})
_TEXT_TERM = OLD_TEXT.split()[1]
# The connected Work is titled "Paper".
_TERMS = ("paper",)
_CLAIMS = "prks.object_cleanup_claims"
_LATER_TITLE = "Renamed after the backup"


@dataclasses.dataclass(frozen=True)
class Backed:
    connected: Connected
    archive: BackupResult
    content: dict[str, list[tuple[Any, ...]]]
    derived: dict[str, Counter[str]]
    reads: dict[str, Any]
    later_file: str
    """The stored name of the PDF added after the backup."""


class RestoreEquivalenceTestCase(ReplaceContractTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.out = tempfile.mkdtemp(prefix="prks-pg-backup-")
        self.addCleanup(shutil.rmtree, self.out, True)
        self.staging_dir = tempfile.mkdtemp(prefix="prks-pg-restore-")
        self.addCleanup(shutil.rmtree, self.staging_dir, True)

    def job_registry(self) -> HandlerRegistry:
        registry = super().job_registry()
        maintenance = object_jobs.ObjectMaintenance(self.objects(), self.storage.root)
        registry.register(object_jobs.SWEEP_KIND, maintenance.sweep)
        page_label_jobs.attach(registry, self.objects())
        return registry

    # -- observation -----------------------------------------------------------------

    def content_rows(self, table: str) -> list[tuple[Any, ...]]:
        schema, name = tables.split_name(table)
        columns = [row["column_name"] for row in self.sql(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = %s AND table_name = %s"
            " ORDER BY ordinal_position", (schema, name)) if row["column_name"] not in _RENUMBERED]
        query = sql.SQL("SELECT {cols} FROM {table} WHERE library_id = %s ORDER BY {cols}").format(
            cols=sql.SQL(", ").join(sql.SQL("{}::text").format(sql.Identifier(c)) for c in columns),
            table=sql.Identifier(schema, name))
        return [tuple(row.values()) for row in self.sql(query, (self.actor.library_id,))]

    def content(self) -> dict[str, list[tuple[Any, ...]]]:
        return {table: self.content_rows(table) for table in tables.BACKUP_CONTENT_TABLES}

    def reads(self, connected: Connected) -> dict[str, Any]:
        scene = connected.scene
        answers = self.read_answers(terms=_TERMS,
                                    folders=(scene.folder,), playlists=(scene.playlist,))
        answers["search.text"] = search_commands.search(self.db, self.ctx, q=_TEXT_TERM, any_mode=True)
        for work in (connected.work, scene.bystander):
            answers[f"works.detail:{work}"] = work_commands.detail(self.db, self.ctx, work)
            answers[f"works.notes:{work}"] = note_links.note_mentions(self.db, self.ctx, "work", work)["notes"]
        return answers

    def rows_naming(self, library_id: str) -> dict[str, Counter[str]]:
        """Every row of every table that names ``library_id``."""
        return {table: Counter({row: n for row, n in rows.items() if library_id in row})
                for table, rows in self.rows().items()}

    @contextmanager
    def acting(self, actor: Actor, epoch: int = 1) -> Iterator[None]:
        """Act as ``actor`` with the context a browser builds at ``epoch``."""
        previous = self.actor, self.device
        session = SimpleNamespace(user_id=actor.user_id, library_id=actor.library_id,
                                  session_id=actor.context.session_id)
        context = RequestContext.for_session(cast(Any, session), epoch=epoch, device_id=actor.device_id)
        self.actor, self.device = dataclasses.replace(actor, context=context), str(actor.device_id)
        try:
            with acting_context.acting_as(context):
                yield
        finally:
            self.actor, self.device = previous

    # -- the scenario ----------------------------------------------------------------

    def backed_up(self) -> Backed:
        connected = self.connected()
        self.world().passage()
        notes_fixtures.add_note(self.db, self.ctx, "Compare", f"On [[work:{connected.work}]].")
        self.run_jobs()
        self.assert_consistent("before the backup", settled=True)
        content, derived, reads = self.content(), self.derived_rows(), self.reads(connected)
        for name in ("search.text", f"search:{_TERMS[0]}"):
            self.assertIn(connected.work, repr(reads[name]), name)
        self.assertTrue(all(derived.values()), derived)
        archive = backup.write_backup(self.db.config.conninfo, self.objects(), self.actor.library_id, self.out,
                                      prks_version=VERSION, originator=None)
        w, scene = self.world(), connected.scene
        self.acked(w.op("DELETE_WORK", connected.work, {}))
        self.acked(w.field_op(scene.bystander, "title", _LATER_TITLE, 0))
        self.assertIn(scene.bystander, repr(search_commands.search(self.db, self.ctx, q=_LATER_TITLE.split()[0])))
        later = w.pdf_work()
        self.assertEqual(self.failed_jobs(), [])
        self.assertEqual(self.stored_now(connected), [False] * len(connected.stored))
        self.assertNotEqual(self.content(), content)
        (later_file,) = self.sql("SELECT storage_locator FROM prks.assets WHERE work_id = %s", (later,))
        return Backed(connected, archive, content, derived, reads, later_file["storage_locator"])

    def restore(self, backed: Backed) -> RestoreResult:
        return restore.restore_library(
            self.db.config.conninfo, self.objects(), backed.archive.path, self.actor.library_id,
            owner_user_id=self.actor.user_id, staging_dir=self.staging_dir)


class RestoreEquivalenceTests(RestoreEquivalenceTestCase):
    @interaction_evidence.case(__name__, contract="a_restored_library_equals_the_library_that_was_backed_up")
    def test_a_restored_library_equals_the_library_that_was_backed_up(self) -> None:
        backed = self.backed_up()
        restored = self.restore(backed)
        self.assertEqual(restored.objects_written, len(backed.connected.stored))
        self.assertEqual(self.failed_jobs(), [])
        with self.acting(self.actor, restored.epoch):
            after = self.content()
            for table in tables.BACKUP_CONTENT_TABLES:
                kept = [row for row in after[table] if table != _CLAIMS or backed.later_file not in row]
                self.assertEqual(kept, backed.content[table], table)
            self.assertEqual(self.stored_now(backed.connected), [True] * len(backed.connected.stored))
            self.assertEqual(self.derived_rows(), backed.derived)
            reads = self.reads(backed.connected)
            for name, answer in backed.reads.items():
                self.assertEqual(reads[name], answer, name)
            self.assert_consistent("after the jobs", settled=True)
            self.assert_a_rebuild_changes_nothing("after the jobs")
        held = self.sql("SELECT hold FROM prks.object_cleanup_claims WHERE name = %s", (backed.later_file,))
        self.assertEqual(held, [{"hold": True}])
        self.assertIsNotNone(self.objects().stat(StorageKey(NAMESPACE_ASSET_OBJECTS, backed.later_file)))

    @interaction_evidence.case(__name__, contract="a_restored_library_is_pending_and_never_wrong_before_its_jobs_run")
    def test_a_restored_library_is_pending_and_never_wrong_before_its_jobs_run(self) -> None:
        backed = self.backed_up()
        restored = self.restore(backed)
        report = consistency.check(self.db, self.actor.library_id)
        self.assertEqual(report.confirmed, ())
        self.assertNotEqual(report.pending, ())
        for table in sorted(tables.BACKUP_DERIVED_TABLES):
            kept = self.sql(sql.SQL("SELECT 1 FROM {} WHERE library_id = %s").format(
                sql.Identifier(*tables.split_name(table))), (self.actor.library_id,))
            self.assertEqual(kept, [], table)
        with self.acting(self.actor, restored.epoch):
            self.assertEqual(search_commands.search(self.db, self.ctx, q=_LATER_TITLE.split()[0]), [])
            self.assert_reads_name_live_entities("before the jobs", terms=_TERMS)

    @interaction_evidence.case(__name__, contract="a_restore_changes_no_row_of_another_library")
    def test_a_restore_changes_no_row_of_another_library(self) -> None:
        elsewhere = provision_actor(self.db)
        with self.acting(elsewhere):
            other = self.connected()
        backed = self.backed_up()
        with self.acting(elsewhere):
            reads = self.reads(other)
            self.assertEqual(rebuild.request_rebuild(self.db, elsewhere.library_id, rebuild.SCOPES),
                             rebuild.Requested.QUEUED)
        rows = self.rows_naming(elsewhere.library_id)
        self.assertEqual(sum(",derived.rebuild," in row and ",queued," in row for row in rows["jobs"]), 1, rows["jobs"])
        self.restore(backed)
        after = self.rows_naming(elsewhere.library_id)
        for table in sorted(rows):
            self.assertEqual(after[table], rows[table], table)
        self.assertEqual(self.failed_jobs(), [])
        with self.acting(elsewhere):
            self.assertEqual(self.stored_now(other), [True] * len(other.stored))
            self.assertEqual(self.reads(other), reads)
            self.assert_consistent("the other Library", settled=True)


interaction_evidence.expect(__name__, ({"contract": name.removeprefix("test_")}
                                       for name in vars(RestoreEquivalenceTests) if name.startswith("test_")))
