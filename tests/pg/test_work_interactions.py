"""Work lifecycle interactions across Folders, Playlists, Tags, People, Recent, Search and the research index (#391).

Each scenario builds one connected Work (filed, listed, tagged, credited,
opened, with a Research Note that names a Concept and an Argument) and a
bystander Work that shares its Tag, Playlist, Person and Concept. It then
takes one row of a covering array over four dimensions:

- ``operation``: a Work operation, or an operation on an entity the Work is
  linked to;
- ``target``: the Work is live, deleted, or deleted and created again under
  its id;
- ``jobs``: the queued jobs ran before the operation, or are still queued;
- ``delivery``: the operation is sent once, sent again at once, or sent
  again after another operation (a lost response).

``PAIRS`` holds every pair of values of those dimensions. ``TRIPLES`` holds
every combination of operation, target and jobs for the operations whose
effect a job finishes, with the deliveries taken in turn.

After each scenario's operation (:mod:`tests.pg.library_invariants`):

- the answer is the one :data:`ANSWERS` states for the row;
- an operation naming a deleted Work changes no table;
- a repeated send answers as the first and changes nothing;
- the consistency check confirms no inconsistency, and every read names
  live entities only, while jobs may still be queued;
- once the jobs ran, the check finds nothing and a full ``derived.rebuild``
  changes no derived row.

:class:`SequenceTests` runs seeded sequences of the same operations over one
small Library and runs single jobs between them. A failure reports the row,
or the seed and the steps so far.
"""

from __future__ import annotations

import random
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Callable
from unittest import mock

from backend.domain.organization import folder_commands, playlist_commands, tag_commands
from backend.domain.research import index_commands
from backend.domain.works import work_commands
from tests import acting_context as facade_context
from tests import interaction_evidence
from tests import pairwise
from tests.narrowing import require

from tests.pg.facade_context import provision_actor
from tests.pg.library_invariants import LibraryInvariants
from tests.pg.sync_ledger_cases import Envelope, World, person_payload, unique
from tests.pg.test_sync_ledger import LedgerTestCase

WORK_OPERATIONS = ("title", "note", "tag", "untag", "folder", "playlist", "opened", "credit", "delete")
LINKED_OPERATIONS = ("rename_person", "delete_tag", "delete_playlist", "rename_concept")
DIMENSIONS: dict[str, tuple[str, ...]] = {
    "operation": WORK_OPERATIONS + LINKED_OPERATIONS,
    "target": ("live", "deleted", "recreated"),
    "jobs": ("settled", "queued"),
    "delivery": ("once", "repeated", "repeated_later"),
}
# The operations whose effect a job finishes: the research index follows the note and the Work.
INDEXED_OPERATIONS = ("note", "delete", "rename_concept")
PAIRS = pairwise.covering_rows(DIMENSIONS)
_INDEXED = {"operation": INDEXED_OPERATIONS, "target": DIMENSIONS["target"], "jobs": DIMENSIONS["jobs"]}
TRIPLES = [{**row, "delivery": DIMENSIONS["delivery"][index % len(DIMENSIONS["delivery"])]}
           for index, row in enumerate(pairwise.covering_rows(_INDEXED, strength=3))]

SEEDS = range(391_000, 391_004)
interaction_evidence.expect(__name__, (
    *({"array": "pairs", **row} for row in PAIRS),
    *({"array": "triples", **row} for row in TRIPLES),
    *({"array": "sequences", "seed": seed} for seed in SEEDS),
    {"check": "the_rows_hold_every_supported_pair"},
    {"check": "a_read_that_names_a_work_of_another_library_fails"},
))

ACK, ACK_UNCHANGED = (200, "ACKNOWLEDGED", True), (200, "ACKNOWLEDGED", False)
GONE = (404, "ENTITY_NOT_FOUND")
# What each operation answers by the state of the Work, once its base revision is current.
ANSWERS: dict[str, dict[str, tuple[Any, ...]]] = {
    "title": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "note": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "tag": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "untag": {"live": ACK, "deleted": GONE, "recreated": ACK_UNCHANGED},
    "folder": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "playlist": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "opened": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "credit": {"live": ACK, "deleted": GONE, "recreated": ACK},
    "delete": {"live": ACK, "deleted": ACK_UNCHANGED, "recreated": ACK},
    "rename_person": {"live": ACK, "deleted": ACK, "recreated": ACK},
    "delete_tag": {"live": ACK, "deleted": ACK, "recreated": ACK},
    "delete_playlist": {"live": ACK, "deleted": ACK, "recreated": ACK},
    "rename_concept": {"live": ACK, "deleted": ACK, "recreated": ACK},
}
_CONFLICTS = ("REVISION_CONFLICT", "SOURCE_REVISION_CONFLICT")


@dataclass
class Scene:
    """One connected Work and the entities it shares with a bystander Work."""

    subject: str
    bystander: str
    folder: str
    other_folder: str
    playlist: str
    other_playlist: str
    tag: str
    other_tag: str
    person: str
    other_person: str
    concept: str
    concept_name: str
    argument: str


class InteractionTestCase(LedgerTestCase, LibraryInvariants):  # pyright: ignore[reportIncompatibleMethodOverride]
    maxDiff = None

    @contextmanager
    def new_library(self) -> Iterator[None]:
        """Act in a new, empty Library: a scenario reads and rebuilds only what it made."""
        previous = self.actor, self.device
        actor = provision_actor(self.db)
        self.actor, self.device = actor, str(actor.context.device_id)
        try:
            with facade_context.acting_as(actor.context):
                yield
        finally:
            self.actor, self.device = previous

    # -- sending ---------------------------------------------------------------------

    def send_current(self, data: Envelope) -> tuple[Envelope, tuple[int, dict[str, Any]]]:
        """Send ``data``; on a revision conflict send it again from the revision the server reports.

        Answers the envelope that got the final answer, as a client that
        rebases a stale edit would send it.
        """
        answer = self.send(data)
        for _ in range(3):
            if answer[1].get("code") not in _CONFLICTS:
                break
            revision = answer[1].get("current_revision", answer[1].get("server_revision"))
            self.assertIsInstance(revision, int, answer)
            data = dict(data, op_id=str(uuid.uuid4()), base_revision=revision)
            answer = self.send(data)
        return data, answer

    def acked(self, data: Envelope) -> dict[str, Any]:
        _, (status, result) = self.send_current(data)
        self.assertEqual((status, result.get("code")), (200, "ACKNOWLEDGED"), (data["operation"], result))
        return result

    # -- the scene ---------------------------------------------------------------------

    def note_text(self, scene: Scene) -> str:
        return f"On [[concept:{scene.concept_name}]], see [[argument:{scene.argument}|the claim]] and [[work:{scene.bystander}|the other file]]."

    def connect(self, w: World, scene: Scene, work_id: str) -> None:
        for data in (
            w.op("ADD_WORK_TAG", work_id, {"tag_id": scene.tag}, 0),
            w.role_op("ADD_WORK_PERSON_ROLE", work_id, scene.person, 0),
            w.op("SET_WORK_RESEARCH_NOTE", work_id, {"text": self.note_text(scene)}, 0),
            w.op("MARK_WORK_OPENED", work_id, {}),
        ):
            self.acked(data)

    def scene(self) -> Scene:
        w = self.world()
        concept_name = unique("Virtue")
        scene = Scene(
            subject="", bystander="", folder=w.folder(), other_folder=w.folder(), playlist=w.playlist(),
            other_playlist=w.playlist(), tag=w.tag(), other_tag=w.tag(), person=w.person(),
            other_person=w.person(), concept=w.concept(concept_name), concept_name=concept_name,
            argument=w.argument())
        for name in ("subject", "bystander"):
            data = w.create_work_op(title=unique(name.title()), folder_id=scene.folder,
                                    playlist_id=scene.playlist)
            self.acked(data)
            setattr(scene, name, data["entity_id"])
            self.connect(w, scene, data["entity_id"])
        return scene

    def enter(self, scene: Scene, target: str) -> None:
        """Bring the subject Work to ``target``."""
        w = self.world()
        if target != "live":
            self.acked(w.op("DELETE_WORK", scene.subject, {}))
        if target == "recreated":
            self.acked(w.create_work_op(scene.subject, title=unique("Subject again")))

    def operation(self, name: str, scene: Scene) -> Envelope:
        w, work_id = self.world(), scene.subject
        builders: dict[str, Callable[[], Envelope]] = {
            "title": lambda: w.field_op(work_id, "title", unique("Retitled"), 0),
            "note": lambda: w.op("SET_WORK_RESEARCH_NOTE", work_id,
                                 {"text": self.note_text(scene) + " Again [[concept:" + scene.concept_name + "]]."}, 0),
            "tag": lambda: w.op("ADD_WORK_TAG", work_id, {"tag_id": scene.other_tag}, 0),
            "untag": lambda: w.op("REMOVE_WORK_TAG", work_id, {"tag_id": scene.tag}, 0),
            "folder": lambda: w.op("SET_WORK_FOLDER", work_id, {"folder_id": scene.other_folder}, 0),
            "playlist": lambda: w.op("SET_WORK_PLAYLIST", work_id, {"playlist_id": scene.other_playlist}, 0),
            "opened": lambda: w.op("MARK_WORK_OPENED", work_id, {}, occurred_at="2026-09-12T10:00:00Z"),
            "credit": lambda: w.role_op("ADD_WORK_PERSON_ROLE", work_id, scene.other_person, 0),
            "delete": lambda: w.op("DELETE_WORK", work_id, {}),
            "rename_person": lambda: w.op("SET_PERSON_METADATA_FIELD", scene.person,
                                          {"field": "last_name", "value": unique("Renamed")}, 0),
            "delete_tag": lambda: w.op("DELETE_TAG", scene.tag, {}),
            "delete_playlist": lambda: w.op("DELETE_PLAYLIST", scene.playlist, {}),
            "rename_concept": lambda: w.op("SET_CONCEPT_IDENTITY", scene.concept,
                                           {"name": unique("Renamed virtue"), "aliases": []}, 0),
        }
        return builders[name]()

    # -- one row -----------------------------------------------------------------------

    def assert_answer(self, row: pairwise.Row, answer: tuple[int, dict[str, Any]], where: Any) -> None:
        expected = ANSWERS[row["operation"]][row["target"]]
        status, result = answer
        self.assertEqual((status, result.get("code")), expected[:2], (where, result))
        if len(expected) == 3:
            self.assertIs(result.get("changed", True), expected[2], (where, result))

    def assert_the_effect_is_read(self, row: pairwise.Row, scene: Scene, where: Any) -> None:
        """The reads show what the operation did, and the bystander Work keeps its place."""
        db, ctx, subject = self.db, self.ctx, scene.subject

        def names(answer: Any, text: str) -> bool:
            return text in repr(answer)

        def work() -> Any:
            return require(work_commands.detail(db, ctx, subject))

        def folder(folder_id: str) -> Any:
            return require(folder_commands.detail(db, ctx, folder_id))

        def playlist(playlist_id: str) -> Any:
            return require(playlist_commands.detail(db, ctx, playlist_id))

        operation = row["operation"]
        bystander = require(work_commands.detail(db, ctx, scene.bystander))
        self.assertTrue(names(folder(scene.folder), scene.bystander), where)
        if operation != "delete_playlist":
            self.assertTrue(names(playlist(scene.playlist), scene.bystander), where)
        if operation != "delete_tag":
            self.assertTrue(names(bystander, scene.tag), where)
        if operation == "rename_person":
            self.assertTrue(names(bystander, "Renamed"), where)
        elif operation == "rename_concept":
            self.assertTrue(names(index_commands.graph(db, ctx, include_people=True), "Renamed virtue"), where)
        elif operation == "delete_tag":
            self.assertFalse(names(bystander, scene.tag), where)
            self.assertFalse(names(tag_commands.usage(db, ctx), scene.tag), where)
        elif operation == "delete_playlist":
            self.assertIsNone(playlist_commands.detail(db, ctx, scene.playlist), where)
            self.assertFalse(names(playlist_commands.catalog(db, ctx), scene.playlist), where)
            self.assertFalse(names(bystander, scene.playlist), where)
        if operation not in WORK_OPERATIONS or row["target"] == "deleted":
            return
        if operation == "delete":
            self.assertIsNone(work_commands.detail(db, ctx, subject), where)
            for name, answer in self.read_answers(folders=(scene.folder, scene.other_folder),
                                                  playlists=(scene.playlist, scene.other_playlist)).items():
                self.assertFalse(names(answer, subject), (where, name))
        elif operation == "title":
            self.assertTrue(names(work(), "Retitled"), where)
            self.assertTrue(names(work_commands.catalog(db, ctx), "Retitled"), where)
        elif operation == "note":
            self.assertTrue(names(work(), "Again [[concept:"), where)
        elif operation == "tag":
            self.assertTrue(names(work(), scene.other_tag), where)
        elif operation == "untag":
            self.assertFalse(names(work(), scene.tag), where)
        elif operation == "folder":
            self.assertTrue(names(folder(scene.other_folder), subject), where)
            self.assertFalse(names(folder(scene.folder), subject), where)
            self.assertTrue(names(work(), scene.other_folder), where)
        elif operation == "playlist":
            self.assertTrue(names(playlist(scene.other_playlist), subject), where)
            self.assertFalse(names(playlist(scene.playlist), subject), where)
        elif operation == "opened":
            self.assertTrue(names(work_commands.recent_browse(db, ctx), subject), where)
        elif operation == "credit":
            self.assertTrue(names(work(), scene.other_person), where)

    def run_row(self, row: pairwise.Row) -> None:
        where = dict(row)
        with self.new_library():
            self.run_row_in_this_library(row, where)

    def run_row_in_this_library(self, row: pairwise.Row, where: Any) -> None:
        scene = self.scene()
        if row["jobs"] == "settled":
            self.run_jobs()
        self.enter(scene, row["target"])
        if row["jobs"] == "settled":
            self.run_jobs()
        self.assertEqual(self.reindex_is_queued(scene.subject), row["jobs"] == "queued", where)
        before = self.library_state()
        data, answer = self.send_current(self.operation(row["operation"], scene))
        effect = self.effect(before, self.library_state())
        self.assert_answer(row, answer, where)
        if row["target"] == "deleted" and row["operation"] in WORK_OPERATIONS:
            self.assertEqual((effect.tables, effect.moved), (frozenset(), {}), where)
        if row["delivery"] == "repeated_later":
            self.acked(self.world().field_op(scene.bystander, "title", unique("Bystander retitled"), 0))
        if row["delivery"] != "once":
            again, repeated = self.observe(self.send, data)
            self.assertEqual(again, self.ledgered(data, answer), where)
            self.assert_untouched(repeated)
        self.assert_consistent(where, settled=False)
        reads = {"terms": ("Subject", "Bystander", "Renamed"), "folders": (scene.folder, scene.other_folder),
                 "playlists": (scene.playlist, scene.other_playlist)}
        self.assert_reads_name_live_entities(where, **reads)
        self.assert_the_effect_is_read(row, scene, where)
        self.run_jobs()
        self.assert_consistent(where, settled=True)
        self.assert_reads_name_live_entities(where, **reads)
        self.assert_the_effect_is_read(row, scene, where)
        self.assert_a_rebuild_changes_nothing(where)


class PairwiseTests(InteractionTestCase):
    @interaction_evidence.case(__name__, check="the_rows_hold_every_supported_pair")
    def test_the_rows_hold_every_supported_pair(self) -> None:
        self.assertEqual(pairwise.uncovered(DIMENSIONS, PAIRS), set())
        self.assertEqual(pairwise.unsupported(DIMENSIONS), set())
        self.assertEqual(set(ANSWERS), set(DIMENSIONS["operation"]))

    def test_every_pair_of_operation_target_jobs_and_delivery(self) -> None:
        for index, row in enumerate(PAIRS):
            with self.subTest(row=index, **row), interaction_evidence.case(__name__, array="pairs", **row):
                self.run_row(row)


class ReadAssertionTests(InteractionTestCase):
    @interaction_evidence.case(__name__, check="a_read_that_names_a_work_of_another_library_fails")
    def test_a_read_that_names_a_work_of_another_library_fails(self) -> None:
        with self.new_library():
            foreign = self.scene().subject
        own = self.scene().subject
        self.assertIn(own, self.live_ids())
        self.assertNotIn(foreign, self.live_ids())
        with mock.patch.object(self, "read_answers", return_value={"works.catalog": [{"id": foreign}]}), \
                self.assertRaises(AssertionError):
            self.assert_reads_name_live_entities("a foreign Work")


class IndexedOperationTests(InteractionTestCase):
    def test_every_operation_target_and_jobs_triple_for_the_operations_a_job_finishes(self) -> None:
        self.assertEqual(pairwise.uncovered(_INDEXED, TRIPLES, strength=3), set())
        for index, row in enumerate(TRIPLES):
            with self.subTest(row=index, **row), interaction_evidence.case(__name__, array="triples", **row):
                self.run_row(row)


STEPS = 16


class SequenceTests(InteractionTestCase):
    def test_seeded_sequences_keep_the_invariants_with_jobs_run_one_at_a_time(self) -> None:
        sent = 0
        for seed in SEEDS:
            with self.new_library(), interaction_evidence.case(__name__, array="sequences", seed=seed):
                sent += self.run_sequence(seed)
        self.assertGreater(sent, len(SEEDS) * STEPS // 3)

    def run_sequence(self, seed: int) -> int:
        operations = DIMENSIONS["operation"]
        sent = 0
        rng = random.Random(seed)
        scenes = [self.scene(), self.scene()]
        steps: list[str] = []
        delivered: list[tuple[Envelope, tuple[int, dict[str, Any]]]] = []
        for _ in range(STEPS):
            where = (seed, steps)
            roll = rng.random()
            if roll < 0.2:
                steps.append("run one job" if self.run_one_job() is not None else "no job to run")
            elif roll < 0.35 and delivered:
                data, first = rng.choice(delivered)
                steps.append(f"repeat {data['operation']}")
                again, repeated = self.observe(self.send, data)
                self.assertEqual(again, self.ledgered(data, first), where)
                self.assert_untouched(repeated)
            elif roll < 0.45:
                index = rng.randrange(len(scenes))
                steps.append(f"create scene {index} Work again")
                self.send_current(self.world().create_work_op(scenes[index].subject,
                                                              title=unique("Subject again")))
            else:
                index, name = rng.randrange(len(scenes)), rng.choice(operations)
                steps.append(f"{name} on scene {index}")
                delivered.append(self.send_current(self.operation(name, scenes[index])))
                sent += 1
            self.assert_consistent(where, settled=False)
            self.assert_reads_name_live_entities(
                where, terms=("Subject",), folders=[scene.folder for scene in scenes],
                playlists=[scene.playlist for scene in scenes])
        where = (seed, steps)
        self.run_jobs()
        self.assert_consistent(where, settled=True)
        self.assert_a_rebuild_changes_nothing(where)
        return sent
