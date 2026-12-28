"""The side-effect contract of deleting a Work (#1461): what changes, and what does not.

The Work is connected to every feature a delete reaches: it holds a managed
PDF with an annotation and extracted text, sits in a Folder and a Playlist,
carries a Tag and a credit, was opened, has a Research Note that names a
Concept and an Argument, and is cited by an Argument. A bystander Work
shares its Folder, Playlist, Tag, Person and Concept.

The contract, checked row by row over every table of the schema:

- every row that names the Work, its Version or its File is removed in the
  delete's transaction, except its revisions (tombstones), the ledger, and
  the Research Note index, which the queued ``research.reindex_work`` clears;
- the only other rows that change are the Playlist the Work leaves (its row
  and the positions after the Work), one ``research.reindex_work`` job, one
  ``objects.cleanup`` job and one cleanup claim per stored file;
- each revision scope that names the Work or its File, each fixed scope of
  the Work, the Playlist's order and each citing Argument's sources advance
  by exactly one; no other revision moves;
- the stored bytes stay until the cleanup job runs; it then removes them,
  settles each claim and keeps the files of another Work;
- a delete that fails before its commit changes nothing, and the same
  operation sent again then applies whole;
- the delete command of the HTTP route and the ``DELETE_WORK`` operation
  change the same rows; ``tests/pg/test_server_api_core.py`` sends the route.

A table added to the schema is covered without a change here: a row of it
that names the Work and survives, or changes without naming it, fails.
"""

from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass
from typing import Any
from unittest import mock

from backend.domain.works import commands, revisions, work_commands
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey
from tests import interaction_evidence
from tests.narrowing import require
from tests.pg.sync_ledger_cases import source
from tests.pg.test_work_interactions import InteractionTestCase, Scene

Rows = dict[str, Counter[str]]
# Rows that name a deleted Work on purpose: its tombstones, the operations it was sent, the jobs that ran for it.
_KEEP = frozenset({"entity_revisions", "sync_operations", "jobs"})
_INDEX = frozenset({"derived.work_note_state", "derived.concept_mentions", "derived.argument_mentions",
                    "derived.note_links"})


@dataclass(frozen=True)
class Connected:
    scene: Scene
    work: str
    names: tuple[str, ...]
    """The ids of the Work, its Versions and its Files."""
    stored: tuple[str, ...]
    citing: str


class DeleteContractTestCase(InteractionTestCase):
    def rows(self) -> Rows:
        tables = sorted(self.catalog_tables())
        union = " UNION ALL ".join(
            f"SELECT '{name}' AS t, x::text AS r FROM {name if '.' in name else 'prks.' + name} x"
            for name in tables)
        found: Rows = {name: Counter() for name in tables}
        for row in self.sql(union):
            found[row["t"]][row["r"]] += 1
        return found

    def connected(self) -> Connected:
        """A Work every feature names, after its jobs ran; it is first in its Playlist."""
        w = self.world()
        work, _annotation = w.annotated_work()
        scene = self.scene_with(work)
        citing = w.argument_op(sources=[source(work, "1-2")])
        self.acked(citing)
        self.assertEqual(self.failed_jobs(), [])
        ids = self.sql("SELECT m.id AS version, a.id AS file, a.storage_locator AS stored FROM prks.manifestations m"
                       " JOIN prks.assets a ON a.library_id = m.library_id AND a.manifestation_id = m.id"
                       " WHERE m.work_id = %s", (work,))
        return Connected(scene, work, (work, *(row["version"] for row in ids), *(row["file"] for row in ids)),
                         tuple(row["stored"] for row in ids), citing["entity_id"])

    def scene_with(self, work: str) -> Scene:
        """A scene whose subject is ``work``, filed and listed before the bystander."""
        w = self.world()
        scene = self.scene()
        self.acked(w.op("DELETE_WORK", scene.subject, {}))
        scene.subject = work
        self.acked(w.op("SET_WORK_FOLDER", work, {"folder_id": scene.folder}, 0))
        self.acked(w.op("SET_WORK_PLAYLIST", work, {"playlist_id": scene.playlist}, 0))
        self.acked(w.op("REORDER_PLAYLIST_ITEMS", scene.playlist, {"work_ids": [work, scene.bystander]}, 0))
        self.connect(w, scene, work)
        return scene

    def failed_jobs(self) -> list[Any]:
        return [outcome for outcome in self.run_jobs() if outcome.value != "succeeded"]

    def names(self, row: str, connected: Connected) -> bool:
        return any(name in row for name in connected.names)

    def objects(self) -> LocalFilesystemStorage:
        return LocalFilesystemStorage.for_config(self.storage)

    def stored_now(self, connected: Connected) -> list[bool]:
        return [self.objects().stat(StorageKey(NAMESPACE_ASSET_OBJECTS, name)) is not None
                for name in connected.stored]

    def stored_files_of(self, work: str) -> list[bool]:
        stored = self.sql("SELECT a.storage_locator FROM prks.assets a JOIN prks.manifestations m"
                          " ON m.library_id = a.library_id AND m.id = a.manifestation_id WHERE m.work_id = %s", (work,))
        return [self.objects().stat(StorageKey(NAMESPACE_ASSET_OBJECTS, row["storage_locator"])) is not None
                for row in stored]

    def held_revisions(self) -> dict[tuple[str, str], int]:
        return {(row["scope_type"], row["scope_id"]): int(row["revision"]) for row in self.sql(
            "SELECT scope_type, scope_id, revision FROM prks.entity_revisions WHERE library_id = %s",
            (self.actor.library_id,))}

    def expected_revisions(self, connected: Connected) -> dict[tuple[str, str], int]:
        """Every revision of the Library as a delete of the Work leaves it."""
        held = self.held_revisions()
        advanced = {key for key in held if any(name in key[1] for name in connected.names)}
        advanced |= set(commands.work_scopes(connected.work))
        advanced |= {("playlist-order", connected.scene.playlist), ("argument-sources", connected.citing)}
        advanced |= {("asset-annotation", json.dumps([row["asset_id"], row["id"]], separators=(",", ":")))
                     for row in self.sql("SELECT asset_id, id FROM prks.annotations WHERE work_id = %s",
                                         (connected.work,))}
        return {key: held.get(key, 0) + (key in advanced) for key in set(held) | advanced}

    def assert_contract(self, connected: Connected, before: Rows, after: Rows,
                        expected_revisions: dict[tuple[str, str], int]) -> None:
        scene = connected.scene
        for table in sorted(before):
            removed, added = before[table] - after[table], after[table] - before[table]
            if table == "entity_revisions":
                continue
            for row in after[table]:
                if table not in _KEEP | _INDEX:
                    self.assertFalse(self.names(row, connected), (table, "a row still names the Work"))
            unnamed_removed = [row for row in removed if not self.names(row, connected)]
            unnamed_added = [row for row in added if not self.names(row, connected)]
            if table in ("playlists", "playlist_items"):
                self.assertTrue(all(scene.playlist in row for row in unnamed_removed + unnamed_added), table)
            elif table == "jobs":
                self.assertEqual(unnamed_removed, [], table)
                self.assertEqual(sorted(row.split(",")[3] for row in added),
                                 ["objects.cleanup", "research.reindex_work"])
            elif table == "object_cleanup_claims":
                self.assertEqual(unnamed_removed, [], table)
                self.assertEqual(len(added), len(connected.stored))
                self.assertTrue(all(any(name in row for name in connected.stored) for row in added), table)
            elif table == "sync_operations":
                self.assertEqual(unnamed_removed, [], table)
            else:
                self.assertEqual((table, unnamed_removed, unnamed_added), (table, [], []))
        self.assertEqual(self.held_revisions(), expected_revisions)
        positions = self.sql("SELECT position FROM prks.playlist_items WHERE playlist_id = %s ORDER BY position",
                             (scene.playlist,))
        self.assertEqual([row["position"] for row in positions], list(range(1, len(positions) + 1)))


class DeleteContractTests(DeleteContractTestCase):
    @interaction_evidence.case(__name__, contract="the_operation_changes_exactly_the_contracted_rows")
    def test_the_operation_changes_exactly_the_contracted_rows(self) -> None:
        connected = self.connected()
        kept, _annotation = self.world().annotated_work()
        bystander = require(work_commands.detail(self.db, self.ctx, connected.scene.bystander))
        before = self.rows()
        expected = self.expected_revisions(connected)
        answer = self.send(self.world().op("DELETE_WORK", connected.work, {}))
        self.assertEqual((answer[0], answer[1]["code"], answer[1]["changed"]), (200, "ACKNOWLEDGED", True))
        self.assert_contract(connected, before, self.rows(), expected)
        self.assertEqual(self.stored_now(connected), [True] * len(connected.stored))
        self.assert_consistent("after the delete", settled=False)
        self.assertEqual(self.failed_jobs(), [])
        for table, rows in self.rows().items():
            if table not in _KEEP:
                self.assertEqual([row for row in rows if self.names(row, connected)], [], table)
        self.assertEqual(self.stored_now(connected), [False] * len(connected.stored))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.object_cleanup_claims"), [{"n": 0}])
        self.assertEqual(self.stored_files_of(kept), [True])
        self.assert_consistent("after the jobs", settled=True)
        self.assert_a_rebuild_changes_nothing("after the jobs")
        after = require(work_commands.detail(self.db, self.ctx, connected.scene.bystander))
        self.assertEqual({key: value for key, value in after.items() if key != "playlist_position"},
                         {key: value for key, value in bystander.items() if key != "playlist_position"})

    @interaction_evidence.case(__name__, contract="a_delete_that_fails_before_its_commit_changes_nothing_and_the_retry_applies_whole")
    def test_a_delete_that_fails_before_its_commit_changes_nothing_and_the_retry_applies_whole(self) -> None:
        connected = self.connected()
        before = self.rows()
        expected = self.expected_revisions(connected)
        data = self.world().op("DELETE_WORK", connected.work, {})
        with mock.patch.object(revisions, "tombstone_work_scopes", side_effect=RuntimeError("planted")), \
                self.assertRaises(RuntimeError):
            self.send(data)
        self.assertEqual(self.rows(), before)
        self.assertEqual(self.stored_now(connected), [True] * len(connected.stored))
        answer = self.send(data)
        self.assertEqual((answer[0], answer[1]["changed"]), (200, True))
        self.assert_contract(connected, before, self.rows(), expected)
        again, effect = self.observe(self.send, data)
        self.assertEqual(again, self.ledgered(data, answer))
        self.assert_untouched(effect)

    @interaction_evidence.case(__name__, contract="the_delete_command_changes_the_same_rows_as_the_operation")
    def test_the_delete_command_changes_the_same_rows_as_the_operation(self) -> None:
        def effect_of(delete: Any) -> tuple[dict[str, tuple[int, int]], Counter[str]]:
            connected = self.connected()
            before, revisions_before = self.rows(), self.held_revisions()
            expected = self.expected_revisions(connected)
            delete(connected.work)
            after = self.rows()
            self.assert_contract(connected, before, after, expected)
            changed = {table: (sum((before[table] - after[table]).values()),
                               sum((after[table] - before[table]).values()))
                       for table in before if table != "sync_operations" and before[table] != after[table]}
            return changed, Counter(key[0] for key, revision in expected.items() if revision != revisions_before.get(key, 0))

        by_operation = effect_of(lambda work: self.acked(self.world().op("DELETE_WORK", work, {})))
        by_command = effect_of(lambda work: self.assertIsNotNone(work_commands.delete(self.db, self.ctx, work)))
        self.assertEqual(by_command, by_operation)


interaction_evidence.expect(__name__, ({"contract": name.removeprefix("test_")}
                                       for name in vars(DeleteContractTests) if name.startswith("test_")))
