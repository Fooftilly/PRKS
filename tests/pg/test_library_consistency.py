"""The read-only Library consistency check (``backend/domain/maintenance/consistency.py``; #1461).

Each test plants one synthetic inconsistency with SQL, as no command can,
and reads the report: the invariant, the entity id, and whether a queued job
makes it pending. The check itself changes no row.
"""

from __future__ import annotations

import io
import json
import os
from typing import Any
from unittest import mock

import psycopg
import psycopg.rows

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.entity_ids import generate
from backend.domain.identity import admin, root_pairing
from backend.domain.maintenance import consistency
from backend.domain.maintenance.consistency import Finding
from backend.domain.research import reindex
from backend.domain.search import rebuild
from backend.jobs.runner import JobRun
from backend.storage import root_binding
from tests import notes_fixtures
from tests.pg.facade_context import provision_actor
from tests.pg.test_root_pairing import Crash, RootPairingTestCase, crash_at
from tests.pg.test_work_interactions import InteractionTestCase

_EMPTY_SEARCH_ROW = ("INSERT INTO derived.work_search (library_id, work_id, doc, title_norm, people_norm, text_norm)"
                     " VALUES (%s, %s, ''::tsvector, '', '', '')")


class ReportTests(InteractionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.scene_ = self.scene()
        self.run_jobs()
        self.work = self.scene_.subject

    def report(self) -> consistency.Report:
        return consistency.check(self.db, self.actor.library_id)

    def findings(self) -> list[tuple[str, str, bool]]:
        return [(f.invariant, f.entity_id, f.pending) for f in self.report().findings]

    def queue(self, kind: str, payload: dict[str, Any], state: str = "queued", *,
              attempts: int = 0, lease_seconds: int = 60) -> None:
        """A job row as the queue holds it; a running one holds a lease that ends in ``lease_seconds``."""
        self.sql("DELETE FROM prks.jobs WHERE kind = %s AND library_id = %s", (kind, self.actor.library_id))
        self.sql("INSERT INTO prks.jobs (library_id, library_epoch, kind, payload, state, attempts, max_attempts,"
                 "                       lease_id, locked_by, locked_until, finished_at)"
                 " SELECT id, epoch, %(kind)s, %(payload)s::jsonb, %(state)s, %(attempts)s, 3,"
                 "        CASE WHEN %(state)s = 'running' THEN gen_random_uuid() END,"
                 "        CASE WHEN %(state)s = 'running' THEN 'test' END,"
                 "        CASE WHEN %(state)s = 'running' THEN now() + make_interval(secs => %(lease)s) END,"
                 "        CASE WHEN %(state)s IN ('succeeded', 'failed', 'cancelled') THEN now() END"
                 " FROM prks.libraries WHERE id = %(library_id)s",
                 {"kind": kind, "payload": json.dumps(payload), "state": state, "attempts": attempts,
                  "lease": lease_seconds, "library_id": self.actor.library_id})

    def stale_search_row(self) -> None:
        self.sql("UPDATE derived.work_search SET title_norm = 'other' WHERE work_id = %s", (self.work,))

    def test_a_rebuild_makes_pending_only_what_it_still_reaches(self) -> None:
        self.stale_search_row()
        stale = "search_row_stale"
        for payload, pending in (
            ({"scopes": ["search"], "done": ["search"]}, False),
            ({"scopes": ["search"], "done": [], "cursor": self.work}, False),
            ({"scopes": ["search"], "done": [], "cursor": "W-"}, True),
            ({"scopes": ["search"], "done": [], "cursor": None}, True),
        ):
            with self.subTest(payload=payload):
                self.queue(rebuild.KIND, payload, "running", attempts=1)
                self.assertEqual(self.findings(), [(stale, self.work, pending)])

    def test_a_rebuild_reaches_every_work_of_a_scope_it_has_not_started(self) -> None:
        self.sql("UPDATE derived.work_note_state SET content_hash = 'other' WHERE work_id = %s", (self.work,))
        stale = "research_index_stale"
        for payload, pending in (
            ({"scopes": ["research", "search"], "done": [], "cursor": "W-~"}, True),
            ({"scopes": ["research", "search"], "done": ["search"], "cursor": "W-~"}, False),
            ({"scopes": ["research", "search"], "done": ["search"], "cursor": None}, True),
            ({"scopes": ["research", "search"], "done": ["research", "search"]}, False),
        ):
            with self.subTest(payload=payload):
                self.queue(rebuild.KIND, payload, "running", attempts=1)
                self.assertEqual(self.findings(), [(stale, self.work, pending)])

    def test_a_rebuild_removes_orphaned_rows_until_its_scope_is_done(self) -> None:
        gone = generate("W")
        self.sql(_EMPTY_SEARCH_ROW, (self.actor.library_id, gone))
        self.queue(rebuild.KIND, {"scopes": ["search"], "done": [], "cursor": "W-~"}, "running", attempts=1)
        self.assertEqual(self.findings(), [("search_row_orphaned", gone, True)])
        self.queue(rebuild.KIND, {"scopes": ["search"], "done": ["search"]}, "running", attempts=1)
        self.assertEqual(self.findings(), [("search_row_orphaned", gone, False)])

    def test_a_job_no_worker_can_run_again_makes_nothing_pending(self) -> None:
        self.sql("UPDATE derived.work_note_state SET content_hash = 'other' WHERE work_id = %s", (self.work,))
        stale = "research_index_stale"
        for state, attempts, lease_seconds, pending in (
            ("running", 3, -60, False),
            ("running", 3, 60, True),
            ("running", 2, -60, True),
            ("queued", 3, 0, False),
            ("queued", 2, 0, True),
        ):
            with self.subTest(state=state, attempts=attempts, lease_seconds=lease_seconds):
                self.queue(reindex.KIND, {"work_id": self.work}, state, attempts=attempts,
                           lease_seconds=lease_seconds)
                self.assertEqual(self.findings(), [(stale, self.work, pending)])

    def test_index_rows_of_a_live_work_that_was_never_indexed(self) -> None:
        self.sql("DELETE FROM prks.work_notes WHERE work_id = %s AND kind = 'research'", (self.work,))
        self.sql("DELETE FROM derived.work_note_state WHERE work_id = %s", (self.work,))
        self.assertTrue(self.sql("SELECT 1 FROM derived.concept_mentions WHERE work_id = %s", (self.work,)))
        self.assertIn(("research_index_stale", self.work, False), self.findings())
        self.queue(reindex.KIND, {"work_id": self.work})
        self.assertIn(("research_index_stale", self.work, True), self.findings())

    def test_a_settled_library_has_no_finding(self) -> None:
        self.assertEqual(self.report(), consistency.Report(()))

    def test_the_check_changes_nothing(self) -> None:
        self.sql("UPDATE derived.work_search SET title_norm = 'other' WHERE work_id = %s", (self.work,))
        found, effect = self.observe(self.report)
        self.assertEqual(len(found.confirmed), 1)
        self.assert_untouched(effect)

    def test_a_search_row_that_a_refresh_would_change_is_stale(self) -> None:
        self.sql("UPDATE derived.work_search SET title_norm = 'other' WHERE work_id = %s", (self.work,))
        self.assertEqual(self.findings(), [("search_row_stale", self.work, False)])
        self.queue(rebuild.KIND, {"scopes": ["research"]})
        self.assertEqual(self.findings(), [("search_row_stale", self.work, False)])
        self.queue(rebuild.KIND, {"scopes": ["search", "text"]})
        self.assertEqual(self.findings(), [("search_row_stale", self.work, True)])

    def test_a_due_folding_rebuild_makes_stale_rows_pending_only_while_a_rebuild_can_run(self) -> None:
        self.stale_search_row()
        self.sql("UPDATE prks.libraries SET search_folding = 'older' WHERE id = %s", (self.actor.library_id,))
        stale = "search_row_stale"
        self.assertEqual(self.findings(), [(stale, self.work, False)])
        refold = {"scopes": ["notes", "search", "text"], "done": ["search"], "folding": "older"}
        self.queue(rebuild.KIND, refold)
        self.assertEqual(self.findings(), [(stale, self.work, True)])
        self.queue(rebuild.KIND, {**refold, "scopes": ["research", "search"]})
        self.assertEqual(self.findings(), [(stale, self.work, False)])
        self.queue(rebuild.KIND, refold, "failed", attempts=3)
        self.assertEqual(self.findings(), [(stale, self.work, False)])

    def test_a_rebuild_that_restarts_under_another_folding_reaches_every_scope_again(self) -> None:
        gone = generate("W")
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (self.work,))
        self.sql(_EMPTY_SEARCH_ROW, (self.actor.library_id, gone))
        self.sql("UPDATE derived.work_note_state SET content_hash = 'other' WHERE work_id = %s", (self.work,))
        current = self.sql("SELECT prks.search_folding() AS folding")[0]["folding"]
        ended = {"scopes": ["notes", "research", "search", "text"], "done": ["research", "search"], "cursor": "W-~"}
        for folding, state, attempts, lease_seconds, pending in (
            ("older", "queued", 1, 0, True),
            ("older", "running", 1, -60, True),
            (None, "queued", 0, 0, True),
            ("older", "running", 1, 60, False),
            ("older", "running", 3, -60, False),
            (current, "queued", 1, 0, False),
        ):
            with self.subTest(folding=folding, state=state, attempts=attempts, lease_seconds=lease_seconds):
                payload = ended if folding is None else {**ended, "folding": folding}
                self.queue(rebuild.KIND, payload, state, attempts=attempts, lease_seconds=lease_seconds)
                self.assertEqual(self.findings(), [("research_index_stale", self.work, pending),
                                                   ("search_row_missing", self.work, pending),
                                                   ("search_row_orphaned", gone, pending)])

    def test_a_rebuild_without_both_folding_scopes_keeps_its_progress(self) -> None:
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (self.work,))
        self.queue(rebuild.KIND, {"scopes": ["research", "search"], "done": ["search"], "folding": "older"})
        self.assertEqual(self.findings(), [("search_row_missing", self.work, False)])

    def test_a_missing_and_an_orphaned_search_row(self) -> None:
        gone = generate("W")
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (self.work,))
        self.sql(_EMPTY_SEARCH_ROW, (self.actor.library_id, gone))
        self.assertEqual(self.findings(), [("search_row_missing", self.work, False),
                                           ("search_row_orphaned", gone, False)])
        self.queue(rebuild.REPAIR_KIND, {})
        self.assertEqual(self.findings(), [("search_row_missing", self.work, True),
                                           ("search_row_orphaned", gone, True)])

    def test_a_search_repair_makes_pending_only_the_step_it_has_not_ended(self) -> None:
        gone = generate("W")
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (self.work,))
        self.sql(_EMPTY_SEARCH_ROW, (self.actor.library_id, gone))
        for done, missing, orphaned in (
            ([], True, True),
            (["missing"], False, True),
            (["missing", "orphans"], False, False),
        ):
            for state, attempts in (("running", 1), ("queued", 1)):
                with self.subTest(done=done, state=state):
                    self.queue(rebuild.REPAIR_KIND, {"done": done}, state, attempts=attempts)
                    self.assertEqual(self.findings(), [("search_row_missing", self.work, missing),
                                                       ("search_row_orphaned", gone, orphaned)])

    def test_a_row_that_goes_missing_after_the_last_scan_of_a_running_repair_is_confirmed(self) -> None:
        late = self.scene_.bystander
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (self.work,))
        self.queue(rebuild.REPAIR_KIND, {})
        seen: list[list[tuple[str, str, bool]]] = []
        command = JobRun.library_command

        def before_each_command(run: JobRun, *args: Any, **kwargs: Any) -> Any:
            if seen:
                self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (late,))
            seen.append(self.findings())
            return command(run, *args, **kwargs)

        with mock.patch.object(JobRun, "library_command", before_each_command):
            self.run_jobs()
        self.assertEqual(seen, [[("search_row_missing", self.work, True)],
                                [("search_row_missing", late, False)]])
        self.assertEqual(self.findings(), [("search_row_missing", late, False)])

    def test_a_repair_that_starts_again_keeps_the_steps_it_ended(self) -> None:
        gone = generate("W")
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (self.work,))
        self.sql(_EMPTY_SEARCH_ROW, (self.actor.library_id, gone))
        self.queue(rebuild.REPAIR_KIND, {"done": ["missing"]}, "running", attempts=1, lease_seconds=-60)
        self.run_jobs()
        self.assertEqual(self.findings(), [("search_row_missing", self.work, False)])

    def test_a_note_ahead_of_its_index_is_pending_only_while_its_job_is_queued(self) -> None:
        self.acked(self.world().op("SET_WORK_RESEARCH_NOTE", self.work, {"text": "Other text."}, 0))
        self.assertEqual(self.findings(), [("research_index_stale", self.work, True)])
        self.sql("UPDATE prks.jobs SET state = 'failed', attempts = max_attempts, finished_at = now()"
                 " WHERE kind = %s AND state = 'queued'", (reindex.KIND,))
        self.assertEqual(self.findings(), [("research_index_stale", self.work, False)])

    def test_a_reindex_job_of_another_work_or_an_older_epoch_makes_nothing_pending(self) -> None:
        self.sql("UPDATE derived.work_note_state SET content_hash = 'other' WHERE work_id = %s", (self.work,))
        self.queue(reindex.KIND, {"work_id": self.scene_.bystander})
        self.assertEqual(self.findings(), [("research_index_stale", self.work, False)])
        self.queue(reindex.KIND, {"work_id": self.work})
        self.assertEqual(self.findings(), [("research_index_stale", self.work, True)])
        self.sql("UPDATE prks.jobs SET library_epoch = library_epoch + 1")
        self.assertEqual(self.findings(), [("research_index_stale", self.work, False)])

    def test_index_rows_of_no_work(self) -> None:
        gone = generate("W")
        self.sql("INSERT INTO derived.work_note_state (library_id, work_id, content_hash) VALUES (%s, %s, 'x')",
                 (self.actor.library_id, gone))
        self.sql("INSERT INTO derived.concept_mentions (library_id, work_id, concept_id, start_offset, end_offset)"
                 " VALUES (%s, %s, %s, 0, 1)", (self.actor.library_id, gone, self.scene_.concept))
        self.assertEqual(self.findings(), [("research_index_orphaned", gone, False)])
        self.queue(reindex.KIND, {"work_id": gone}, "running", attempts=1)
        self.assertEqual(self.findings(), [("research_index_orphaned", gone, True)])

    def test_rows_of_notes(self) -> None:
        note, gone = notes_fixtures.add_note(self.db, self.ctx, "Reading Marx", "On value."), generate("N")
        self.assertEqual(self.findings(), [])
        self.sql("UPDATE derived.free_notes SET text_norm = 'other' WHERE note_id = %s", (note,))
        self.sql("INSERT INTO derived.free_notes (library_id, note_id, title_norm, text_norm, links)"
                 " VALUES (%s, %s, '', '', '{}')", (self.actor.library_id, gone))
        self.assertEqual(self.findings(), [("note_row_orphaned", gone, False), ("note_row_stale", note, False)])
        self.sql("DELETE FROM derived.free_notes WHERE note_id = %s", (note,))
        self.queue(rebuild.KIND, {"scopes": ["notes"]})
        self.assertEqual(self.findings(), [("note_row_orphaned", gone, True), ("note_row_stale", note, True)])
        self.run_jobs()
        self.assertEqual(self.findings(), [])

    def test_extracted_text_of_no_asset(self) -> None:
        asset = generate("AS")
        self.sql("INSERT INTO derived.asset_text (library_id, asset_id, content_sha256, extractor_version, status, doc)"
                 " VALUES (%s, %s, %s, 1, 'empty', ''::tsvector)", (self.actor.library_id, asset, "0" * 64))
        self.assertEqual(self.findings(), [("asset_text_orphaned", asset, False)])
        self.queue(rebuild.KIND, {"scopes": ["text"]})
        self.assertEqual(self.findings(), [("asset_text_orphaned", asset, True)])

    def test_a_merged_id_that_is_a_live_work(self) -> None:
        self.sql("INSERT INTO prks.sync_work_lifecycle (library_id, work_id, state, target_work_id)"
                 " VALUES (%s, %s, 'merged', %s)", (self.actor.library_id, self.work, self.scene_.bystander))
        self.assertEqual(self.findings(), [("merged_work_id_live", self.work, False)])

    def test_a_primary_asset_that_is_not_active(self) -> None:
        self.sql("UPDATE prks.assets a SET state = 'trashed' FROM prks.manifestations m"
                 " WHERE m.primary_asset_id = a.id AND m.work_id = %s", (self.work,))
        self.assertEqual([(f.invariant, f.pending) for f in self.report().findings],
                         [("primary_asset_not_active", False)])

    def test_another_librarys_rows_are_not_reported(self) -> None:
        other = provision_actor(self.db)
        self.sql(_EMPTY_SEARCH_ROW, (other.library_id, generate("W")))
        self.sql("INSERT INTO derived.note_links (library_id, work_id, target_kind, target, start_offset, end_offset)"
                 " VALUES (%s, %s, 'name', 'x', 0, 5)", (other.library_id, generate("W")))
        self.sql("INSERT INTO derived.free_notes (library_id, note_id, title_norm, text_norm, links)"
                 " VALUES (%s, %s, '', '', '{}')", (other.library_id, generate("N")))
        stale = notes_fixtures.add_note(self.db, other.context, "Theirs", "Their text.")
        self.sql("UPDATE derived.free_notes SET text_norm = 'other' WHERE note_id = %s", (stale,))
        self.assertEqual(self.report(), consistency.Report(()))
        self.assertEqual([f.invariant for f in consistency.check(self.db, other.library_id).findings],
                         ["note_row_orphaned", "note_row_stale", "research_index_orphaned", "search_row_orphaned"])

    def test_counts_name_invariants_only(self) -> None:
        report = consistency.Report((Finding("search_row_stale", "W-1", False),
                                     Finding("search_row_stale", "W-2", False),
                                     Finding("research_index_stale", "W-1", True)))
        self.assertEqual(report.counts(pending=False), {"search_row_stale": 2})
        self.assertEqual(report.counts(pending=True), {"research_index_stale": 1})
        self.assertLessEqual({f.invariant for f in report.findings}, set(consistency.INVARIANTS))


class CheckConsistencyCommandTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.database(), self.new_root("lib")
        self.bootstrap(self.name, self.root)

    def run_cli(self, *argv: str, name: str | None = None, root: str | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        config = DatabaseConfig(conninfo=self.harness.conninfo(name or self.name), role="test", pool_min=0)
        code = admin.main(["check-consistency", *argv, "--root", root or self.root, "--testing"],
                          environ={}, stdout=out, stderr=err, open_database=lambda _env: Database(config))
        return code, out.getvalue(), err.getvalue()

    def sql(self, statement: str, params: Any = None) -> list[dict[str, Any]]:
        with psycopg.connect(self.harness.fixture_conninfo(self.name), autocommit=True) as conn, \
                conn.cursor(row_factory=psycopg.rows.dict_row) as cur:
            cur.execute(statement.encode(), params)
            return cur.fetchall() if cur.description else []

    def library_id(self) -> str:
        return str(self.sql("SELECT id FROM prks.libraries")[0]["id"])

    def state(self) -> list[dict[str, Any]]:
        return self.sql("SELECT (SELECT start_generation FROM prks.instance) AS generation,"
                        " (SELECT count(*) FROM prks.jobs) AS jobs,"
                        " (SELECT count(*) FROM derived.work_search) AS search_rows")

    def test_a_consistent_library_exits_ok_and_the_command_writes_nothing(self) -> None:
        before = self.state()
        code, out, err = self.run_cli()
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertIn(f"{self.library_id()}: consistent.", out)
        self.assertIn("Stored files: 0 referenced, 0 missing, 0 waiting for cleanup, 0 held.", out)
        self.assertEqual(self.state(), before)

    def test_a_confirmed_finding_exits_refused_and_is_left_in_place(self) -> None:
        library_id = self.library_id()
        self.sql(_EMPTY_SEARCH_ROW, (library_id, generate("W")))
        before = self.state()
        code, out, err = self.run_cli("--library", library_id)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertIn(f"{library_id}: search_row_orphaned: 1 confirmed.", out)
        self.assertIn("1 confirmed finding(s). Nothing was changed.", err)
        self.assertEqual(self.state(), before)

    def test_one_library_is_checked_without_the_stored_files_of_every_library(self) -> None:
        code, out, err = self.run_cli("--library", self.library_id())
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertIn("Stored files: not checked, the count covers every Library.", out)
        self.assertNotIn("referenced", out)

    def test_a_start_that_did_not_finish_is_refused_and_the_marker_is_not_written(self) -> None:
        with self.assertRaises(Crash):
            self.start(self.name, self.root, faults=crash_at(root_pairing.FAULT_AFTER_DATABASE_BUMP))
        marker, before = self.marker_bytes(self.root), self.state()
        code, out, err = self.run_cli()
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertIn("did not finish", err)
        self.assertEqual((self.marker_bytes(self.root), self.state()), (marker, before))

    def test_the_stored_files_are_read_from_the_root_that_was_checked(self) -> None:
        link, elsewhere = self.root + "-link", self.new_root("elsewhere")
        os.symlink(self.root, link)
        self.addCleanup(os.unlink, link)
        real_check = consistency.check

        def retarget(*args: Any) -> consistency.Report:
            os.unlink(link)
            os.symlink(elsewhere, link)
            return real_check(*args)

        with mock.patch.object(consistency, "check", side_effect=retarget), \
                mock.patch.object(admin, "_maintenance_storage", wraps=admin._maintenance_storage) as storage:
            code, _out, err = self.run_cli(root=link)
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        storage.assert_called_once_with(os.path.realpath(self.root))

    def test_a_pending_finding_exits_ok(self) -> None:
        library_id = self.library_id()
        self.sql(_EMPTY_SEARCH_ROW, (library_id, generate("W")))
        self.sql("INSERT INTO prks.jobs (library_id, library_epoch, kind) SELECT id, epoch, %s FROM prks.libraries",
                 (rebuild.REPAIR_KIND,))
        code, out, err = self.run_cli()
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertIn(f"{library_id}: search_row_orphaned: 1 pending (a queued job corrects it).", out)

    def test_an_unknown_library_is_refused(self) -> None:
        code, out, err = self.run_cli("--library", "no-such-library")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertIn("No Library has that id.", err)

    def test_a_root_without_its_lock_file_is_refused_and_gains_no_file(self) -> None:
        maintenance = os.path.join(self.root, root_binding.MAINTENANCE_DIRNAME)
        os.remove(os.path.join(maintenance, root_binding.ROOT_LOCK_NAME))
        kept = sorted(os.listdir(maintenance))
        code, out, err = self.run_cli()
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertIn("lock_file_missing", err)
        self.assertEqual(sorted(os.listdir(maintenance)), kept)

    def test_a_root_whose_setup_is_pending_is_refused(self) -> None:
        name, root = self.database(), self.new_root("pending")
        code, out, err = self.run_cli(name=name, root=root)
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertTrue(err.startswith("check-consistency: "))
