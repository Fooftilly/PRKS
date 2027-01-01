"""Work merge foundations on PostgreSQL (L-W-2 #631).

What ``MERGE_WORKS`` is built on (its writes are ``test_work_merge``): the
lifecycle of a merged-away id and the ``WORK_MERGED`` refusal of the sync
gate; the merge plan (validation, locks, isolation and the rows it reads);
the relationship registry against the live foreign keys; the ownership
invariants a merge relies on; and the peer-table writers' isolation.
"""

from __future__ import annotations

import contextlib
import os
import threading
import uuid
from typing import Any, Callable, Iterator, Optional, TypeVar
from unittest import mock

from backend.sync import envelope
from backend.db.database import Isolation
from backend.db.errors import DatabaseError
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.works import commands, lifecycle, merge, work_commands
from backend.domain.entity_ids import generate
from backend.library import PostgresLibrary
from tests import acting_context as facade_context
from backend.sync import protocol
from tests.pg.test_works_sync import SyncTestCase, create_payload
from tests.narrowing import require
from backend.domain.organization import folder_commands
from backend.domain.organization import tag_commands
from backend.domain.people import role_commands
from tests import people_fixtures
from tests import works_fixtures

T = TypeVar("T")
_PROJECT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def new_work_id() -> str:
    return "W-" + uuid.uuid4().hex.upper()


class MergeTestCase(SyncTestCase):
    def merged(self, source: str, target: str) -> None:
        """Record ``source`` as merged into ``target`` and delete it, as the merge will."""
        def run(scope: LibraryScope) -> None:
            lifecycle.mark_merged(scope, source, target)
            commands.delete_work(scope, source)

        self.command(run)

    def merged_as(self, ctx: RequestContext, source: str, target: str) -> None:
        def run(scope: LibraryScope) -> None:
            lifecycle.mark_merged(scope, source, target)
            commands.delete_work(scope, source)

        self.command(run, ctx)

    def command(self, fn: Callable[[LibraryScope], T], ctx: Optional[RequestContext] = None,
                isolation: Isolation = Isolation.SERIALIZABLE) -> T:
        return library_command(self.db, ctx or self.actor.context, Capability.EDIT_LIBRARY, fn,
                               isolation=isolation)

    def prepare(self, source: str, target: str, ctx: Optional[RequestContext] = None) -> merge.MergePlan:
        return self.command(lambda scope: merge.prepare(scope, source, target), ctx)

    def refused(self, source: str, target: str, ctx: Optional[RequestContext] = None) -> tuple[int, dict]:
        with self.assertRaises(merge.MergeRefused) as caught:
            self.prepare(source, target, ctx)
        return caught.exception.status, caught.exception.result

    def add_manifestation(self, work_id: str, title: Optional[str] = None) -> str:
        manifestation_id = "MF-" + uuid.uuid4().hex.upper()
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id, title) VALUES (%s, %s, %s, %s)",
                 (self.actor.library_id, manifestation_id, work_id, title))
        return manifestation_id

    @contextlib.contextmanager
    def refused_by(self, sqlstate: str) -> Iterator[None]:
        with self.assertRaises(DatabaseError) as caught:
            yield
        self.assertEqual(caught.exception.sqlstate, sqlstate)

    def snapshot(self) -> dict[str, list[dict[str, Any]]]:
        tables = ("works", "manifestations", "assets", "work_notes", "work_tags", "roles", "folder_files",
                  "playlist_items", "argument_sources", "entity_revisions", "sync_work_lifecycle")
        return {table: self.sql(f"SELECT * FROM prks.{table} ORDER BY 1, 2, 3") for table in tables}


class LifecycleTests(MergeTestCase):
    def resolve(self, work_id: str) -> dict[str, Any]:
        return self.command(lambda scope: lifecycle.resolve(scope, work_id), isolation=Isolation.READ_COMMITTED)

    def test_live_unknown_and_merged_ids(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Source"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Target")
        self.assertEqual(self.resolve(source), {"state": lifecycle.ACTIVE})
        self.assertEqual(self.resolve(new_work_id()), {"state": lifecycle.UNKNOWN})
        self.merged(source, target)
        self.assertEqual(self.resolve(source), {"state": lifecycle.MERGED, "target_work_id": target})
        self.assertEqual(self.resolve(target), {"state": lifecycle.ACTIVE})

    def test_a_merge_flattens_the_works_merged_into_its_source(self) -> None:
        first, second, third = (works_fixtures.add_work(self.db, self.ctx, self.storage, title) for title in ("A", "B", "C"))
        self.merged(first, second)
        self.merged(second, third)
        rows = self.sql("SELECT work_id, target_work_id FROM prks.sync_work_lifecycle ORDER BY work_id")
        self.assertEqual({row["work_id"]: row["target_work_id"] for row in rows}, {first: third, second: third})
        self.assertEqual(self.resolve(first), {"state": lifecycle.MERGED, "target_work_id": third})

    def test_an_unflattened_chain_resolves_to_its_end_and_a_cycle_fails(self) -> None:
        a, b, c = new_work_id(), new_work_id(), new_work_id()
        library = self.actor.library_id
        self.sql("INSERT INTO prks.sync_work_lifecycle (library_id, work_id, state, target_work_id)"
                 " VALUES (%s, %s, 'merged', %s), (%s, %s, 'merged', %s)", (library, a, b, library, b, c))
        self.assertEqual(self.resolve(a), {"state": lifecycle.MERGED, "target_work_id": c})
        self.sql("INSERT INTO prks.sync_work_lifecycle (library_id, work_id, state, target_work_id)"
                 " VALUES (%s, %s, 'merged', %s)", (library, c, a))
        with self.assertRaisesRegex(RuntimeError, "cycle"):
            self.resolve(a)

    def test_another_librarys_merged_id_is_unknown(self) -> None:
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Their target")
        self.merged_as(other.context, source, target)
        self.assertEqual(self.resolve(source), {"state": lifecycle.UNKNOWN})

    def test_a_work_is_merged_away_once_and_never_into_itself(self) -> None:
        source, target, other = (works_fixtures.add_work(self.db, self.ctx, self.storage, title) for title in ("S", "T", "O"))
        self.merged(source, target)
        with self.refused_by("23505"):
            self.command(lambda scope: lifecycle.mark_merged(scope, source, other))
        with self.assertRaises(ValueError):
            self.command(lambda scope: lifecycle.mark_merged(scope, target, target))


class SyncGateTests(MergeTestCase):
    def test_every_operation_naming_a_merged_work_is_refused_and_ledgered(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Source"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Target")
        tag = tag_commands.create(self.db, self.ctx, "Tag")["id"]
        self.merged(source, target)
        before = self.snapshot()
        expected = (409, {"code": "WORK_MERGED", "work_id": source, "target_work_id": target})
        operations = [
            ("SET_WORK_METADATA_FIELD", {"field": "title", "value": "Stale"}, 0),
            ("SET_WORK_RESEARCH_NOTE", {"text": "stale note"}, 0),
            ("SET_WORK_PRIVATE_NOTE", {"text": "stale"}, 0),
            ("MARK_WORK_OPENED", {}, None),
            ("ADD_WORK_TAG", {"tag_id": tag}, 0),
            ("DELETE_WORK", {}, None),
            ("CREATE_WORK", create_payload(), None),  # the id is never reused
        ]
        for operation, payload, base in operations:
            with self.subTest(operation=operation):
                data = self.envelope(operation, source, payload, base)
                self.assertEqual(self.send(data), expected)
                self.assertEqual(self.send(data), expected)  # replayed from the ledger
        self.assertEqual(self.snapshot(), before)  # nothing reached the target
        ledger = self.ledger()
        self.assertEqual(len(ledger), len(operations))
        self.assertTrue(all(row["status"] == "WORK_MERGED" and row["http_status"] == 409 for row in ledger))

    def test_a_merged_works_operation_is_refused_even_while_its_dependency_is_pending(self) -> None:
        source, target, live = (works_fixtures.add_work(self.db, self.ctx, self.storage, t) for t in ("Source", "Target", "Live"))
        self.merged(source, target)
        pending = str(uuid.uuid4())  # a valid op_id the server has not acknowledged
        data = self.envelope("SET_WORK_METADATA_FIELD", source, {"field": "title", "value": "Stale"}, 0,
                             depends_on=[pending])
        expected = (409, {"code": "WORK_MERGED", "work_id": source, "target_work_id": target})
        self.assertEqual(self.send(data), expected)
        self.assertEqual(self.send(data), expected)  # replayed from the ledger
        (row,) = self.ledger()
        self.assertEqual((row["op_id"], row["status"], row["http_status"]), (data["op_id"], "WORK_MERGED", 409))
        # A live Work's operation still waits for its dependency, and is not ledgered.
        waiting = self.envelope("SET_WORK_METADATA_FIELD", live, {"field": "title", "value": "Later"}, 0,
                                depends_on=[pending])
        self.assertEqual(self.send(waiting), (400, {"code": "UNSATISFIED_DEPENDENCY"}))
        self.assertEqual(len(self.ledger()), 1)
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, live))["title"], "Live")

    def test_playlist_reorder_with_a_merged_payload_work_is_terminal_and_ledgered(self) -> None:
        # REORDER_PLAYLIST_ITEMS has entity_type=playlist and a Playlist id
        # in the envelope; the Work ids only appear inside work_ids.
        source, target, live = (works_fixtures.add_work(self.db, self.ctx, self.storage, t) for t in ("Source", "Target", "Live"))
        self.merged(source, target)
        playlist_id = generate("PL")
        create = self.envelope("CREATE_PLAYLIST", playlist_id, {
            "title": "Reorder", "description": "", "original_url": "",
        }, entity_type="playlist")
        self.assertEqual(self.send(create)[1]["code"], "ACKNOWLEDGED")
        before = self.snapshot()
        pending = str(uuid.uuid4())
        expected = (409, {"code": "WORK_MERGED", "work_id": source, "target_work_id": target})
        # A duplicate payload Work is guarded once and the merged refusal
        # takes precedence over a pending dependency, before any reorder.
        stale = self.envelope("REORDER_PLAYLIST_ITEMS", playlist_id,
                              {"work_ids": [live, source, source]}, 0,
                              entity_type="playlist", depends_on=[pending])
        self.assertEqual(self.send(stale), expected)
        self.assertEqual(self.send(stale), expected)  # exact terminal replay
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.sql("SELECT * FROM prks.playlist_items WHERE playlist_id = %s",
                                  (playlist_id,)), [])
        ledger = self.ledger()
        matches = [row for row in ledger if row["op_id"] == stale["op_id"]]
        self.assertEqual(len(matches), 1)
        self.assertEqual((matches[0]["status"], matches[0]["http_status"]), ("WORK_MERGED", 409))
        # A normal Playlist operation does not acquire a terminal refusal
        # merely because its entity_type is Playlist.
        normal = self.envelope("REORDER_PLAYLIST_ITEMS", playlist_id,
                               {"work_ids": []}, 0, entity_type="playlist")
        status, result = self.send(normal)
        self.assertEqual((status, result["code"]), (200, "ACKNOWLEDGED"))

    def test_a_live_work_is_held_against_a_merge_while_an_operation_applies(self) -> None:
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Live")
        held, release = threading.Event(), threading.Event()

        def hold(scope: LibraryScope) -> None:
            self.assertIsNone(lifecycle.guard(scope, work_id))
            held.set()
            release.wait(30)

        thread = threading.Thread(target=lambda: self.command(hold, isolation=Isolation.READ_COMMITTED))
        thread.start()
        try:
            self.assertTrue(held.wait(30))
            with self.refused_by("55P03"):
                self.sql("SELECT id FROM prks.works WHERE id = %s FOR UPDATE NOWAIT", (work_id,))
        finally:
            release.set()
            thread.join(30)
        self.assertEqual(len(self.sql("SELECT id FROM prks.works WHERE id = %s FOR UPDATE NOWAIT", (work_id,))), 1)

    def test_a_create_of_an_id_another_library_merged_away_is_refused(self) -> None:
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Their target")
        self.merged_as(other.context, source, target)
        with self.assertRaises(AccessRefused) as caught:
            self.send(self.envelope("CREATE_WORK", source, create_payload()))
        self.assertIs(caught.exception.refusal, Refusal.FORBIDDEN)
        self.assertEqual(self.ledger(), [])
        self.assertEqual(self.sql("SELECT id FROM prks.works WHERE id = %s", (source,)), [])
        # Any other operation reads it as an id that exists nowhere.
        self.assertEqual(self.send(self.envelope("MARK_WORK_OPENED", source, {}))[1]["code"],
                         self.send(self.envelope("MARK_WORK_OPENED", new_work_id(), {}))[1]["code"])

    def test_two_deletes_of_one_work_queue_at_the_gate_instead_of_deadlocking(self) -> None:
        # Both holding FOR KEY SHARE and upgrading to delete_work's FOR UPDATE
        # would deadlock (40P01), and a READ COMMITTED delete answers 503.
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Deleted twice")
        entered, release = threading.Event(), threading.Event()
        delete_work = commands.delete_work

        def first_waits(scope: LibraryScope, target: str) -> Any:
            if not entered.is_set():
                entered.set()
                release.wait(30)
            return delete_work(scope, target)

        results: dict[str, tuple[int, dict[str, Any]]] = {}

        def send(name: str) -> None:
            results[name] = self.send(self.envelope("DELETE_WORK", work_id, {}))

        with mock.patch.object(commands, "delete_work", first_waits):
            first = threading.Thread(target=send, args=("first",))
            first.start()
            self.assertTrue(entered.wait(30))
            second = threading.Thread(target=send, args=("second",))
            second.start()
            try:
                self.wait_for_lock_waiter()  # the second waits for the first's lock
            finally:
                release.set()
                first.join(30)
                second.join(30)
        self.assertEqual(results["first"][0], 200, results)
        self.assertNotEqual(results["second"][0], 503, results)
        self.assertEqual(self.sql("SELECT id FROM prks.works WHERE id = %s", (work_id,)), [])

    def test_only_the_delete_and_the_merge_take_the_work_for_update_at_the_gate(self) -> None:
        self.assertEqual(lifecycle.LOCKS_FOR_UPDATE, frozenset({"DELETE_WORK", "MERGE_WORKS"}))
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Live")
        held, release = threading.Event(), threading.Event()

        def hold(scope: LibraryScope) -> None:
            self.assertIsNone(lifecycle.guard(scope, work_id, "DELETE_WORK"))
            held.set()
            release.wait(30)

        thread = threading.Thread(target=lambda: self.command(hold, isolation=Isolation.READ_COMMITTED))
        thread.start()
        try:
            self.assertTrue(held.wait(30))
            with self.refused_by("55P03"):
                self.sql("SELECT id FROM prks.works WHERE id = %s FOR KEY SHARE NOWAIT", (work_id,))
        finally:
            release.set()
            thread.join(30)


class PrepareRefusalTests(MergeTestCase):
    def test_a_self_merge_a_missing_work_and_another_librarys_work_are_refused(self) -> None:
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Work")
        self.assertEqual(self.refused(work_id, work_id),
                         (400, {"code": "MERGE_SAME_WORK", "work_id": work_id}))
        missing = new_work_id()
        self.assertEqual(self.refused(missing, work_id), (404, {"code": "ENTITY_NOT_FOUND", "work_id": missing}))
        self.assertEqual(self.refused(work_id, missing), (404, {"code": "ENTITY_NOT_FOUND", "work_id": missing}))
        with facade_context.acting_as(self.other_actor().context):
            theirs = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs")
        # Indistinguishable from an id that exists nowhere.
        self.assertEqual(self.refused(theirs, work_id), (404, {"code": "ENTITY_NOT_FOUND", "work_id": theirs}))
        self.assertEqual(self.refused(work_id, theirs), (404, {"code": "ENTITY_NOT_FOUND", "work_id": theirs}))

    def test_a_merged_source_or_target_is_refused_with_its_target(self) -> None:
        gone, survivor, other = (works_fixtures.add_work(self.db, self.ctx, self.storage, title) for title in ("Gone", "Survivor", "Other"))
        self.merged(gone, survivor)
        merged = (409, {"code": "WORK_MERGED", "work_id": gone, "target_work_id": survivor})
        self.assertEqual(self.refused(gone, other), merged)
        self.assertEqual(self.refused(other, gone), merged)

    def test_a_deleted_work_reads_as_missing(self) -> None:
        deleted, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Deleted"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Target")
        work_commands.delete(self.db, self.ctx, deleted)
        self.assertEqual(self.refused(deleted, target), (404, {"code": "ENTITY_NOT_FOUND", "work_id": deleted}))

    def test_it_runs_only_serializable(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "S"), works_fixtures.add_work(self.db, self.ctx, self.storage, "T")
        with self.assertRaisesRegex(RuntimeError, "SERIALIZABLE"):
            self.command(lambda scope: merge.prepare(scope, source, target), isolation=Isolation.READ_COMMITTED)

    def test_authorization_and_the_epoch_are_checked_first(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "S"), works_fixtures.add_work(self.db, self.ctx, self.storage, "T")
        with self.assertRaises(AccessRefused) as caught:
            self.prepare(source, target, self.reader_context())
        self.assertIs(caught.exception.refusal, Refusal.FORBIDDEN)
        self.sql("UPDATE prks.libraries SET epoch = epoch + 1 WHERE id = %s", (self.actor.library_id,))
        with self.assertRaises(AccessRefused) as caught:
            self.prepare(source, target)
        self.assertIs(caught.exception.refusal, Refusal.LIBRARY_EPOCH_CHANGED)


class PlanTests(MergeTestCase):
    def primary(self, work_id: str) -> str:
        return str(self.sql("SELECT primary_manifestation_id AS m FROM prks.works WHERE id = %s", (work_id,))[0]["m"])

    def test_the_plan_reads_every_affected_row_and_writes_nothing(self) -> None:
        source = works_fixtures.add_work(self.db, self.ctx, self.storage, "Source title", author_text="Source, A.")
        target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Target title", abstract="Target abstract", author_text="Target, B.")
        own_title = self.add_manifestation(source, title="Its own title")
        shared, only_source = tag_commands.create(self.db, self.ctx, "Shared")["id"], tag_commands.create(self.db, self.ctx, "Only")["id"]
        for work_id, tag in ((source, shared), (target, shared), (source, only_source)):
            tag_commands.tag_work(self.db, self.ctx, work_id, tag)
        same, moved, colliding = (people_fixtures.add_person(self.db, self.ctx, name, "Person") for name in ("Same", "Moved", "Two"))
        role_commands.add(self.db, self.ctx, same, source, "Author", "S. Person")
        role_commands.add(self.db, self.ctx, same, target, "Author", "S. Person")
        role_commands.add(self.db, self.ctx, moved, source, "Editor")
        role_commands.add(self.db, self.ctx, colliding, source, "Author", "One spelling")
        role_commands.add(self.db, self.ctx, colliding, target, "Author", "Another spelling")
        here, there = folder_commands.create(self.db, self.ctx, "Here"), folder_commands.create(self.db, self.ctx, "There")
        folder_commands.move_work(self.db, self.ctx, source, here)
        folder_commands.move_work(self.db, self.ctx, target, there)
        work_commands.update_metadata(self.db, self.ctx, source, {"text_content": "Source research", "private_notes": "mine",
                                                   "status": "Completed"})
        work_commands.update_metadata(self.db, self.ctx, target, {"text_content": "Target research"})
        work_commands.mark_opened(self.db, self.ctx, target)
        before = self.snapshot()

        plan = self.prepare(source, target)

        self.assertEqual(self.snapshot(), before)
        self.assertEqual((plan.source_id, plan.target_id), (source, target))
        self.assertEqual(set(plan.manifestation_ids), {self.primary(source), own_title})
        # The inherited title is frozen; the empty inherited abstract cannot be.
        self.assertEqual(plan.frozen, ((self.primary(source), "title", "Source title", "Target title"),))
        self.assertEqual(set(plan.shows_target), {(self.primary(source), "abstract", "Target abstract"),
                                                  (own_title, "abstract", "Target abstract")})
        self.assertEqual((plan.tags_added, plan.tags_collapsed), ((only_source,), (shared,)))
        self.assertEqual(plan.roles_moved, ((moved, "Editor"),))
        self.assertEqual(plan.roles_collapsed, ((same, "Author"),))
        self.assertEqual(plan.role_collisions, (merge.RoleCollision(colliding, "Author", "One spelling",
                                                                    "Another spelling"),))
        self.assertEqual(len(plan.blocked), 1)
        self.assertIn("manifestation_credit_overrides", plan.blocked[0])
        self.assertEqual((plan.folder.source, plan.folder.target), (here, there))
        self.assertEqual(plan.notes["research"], merge.Side("Source research", "Target research"))
        self.assertEqual(plan.notes["private"], merge.Side("mine", ""))
        self.assertEqual(plan.status, merge.Side("Completed", "Not Started"))
        self.assertEqual(plan.author_text, merge.Side("Source, A.", "Target, B."))
        self.assertIsNotNone(plan.last_opened_at)
        self.assertEqual(plan.choices, ("folder", "note:research", "status", "author_text"))
        # Every fixed scope of the source, and the ones it advanced.
        self.assertTrue(set(commands.work_scopes(source)) <= set(plan.source_scopes))
        edited = {(row["scope_type"], row["scope_id"]) for row in self.sql(
            "SELECT scope_type, scope_id FROM prks.entity_revisions WHERE scope_id LIKE %s OR scope_id = %s",
            (f'["{source}"%', source))}
        self.assertTrue(edited and edited <= set(plan.source_scopes))
        self.assertFalse(any(target in scope_id for _, scope_id in plan.source_scopes))

    def test_the_plan_names_every_citing_argument_and_the_citations_that_collapse(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Source"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Target")
        pinned = self.add_manifestation(source)
        both, only_source, pinned_only, only_target = (
            "A-" + uuid.uuid4().hex.upper() for _ in range(4))
        for argument_id in (both, only_source, pinned_only, only_target):
            self.sql("INSERT INTO prks.arguments (library_id, id, name, kind) VALUES (%s, %s, 'A', 'argument')",
                     (self.actor.library_id, argument_id))
        cite = ("INSERT INTO prks.argument_sources (library_id, argument_id, order_index, work_id,"
                " manifestation_id, pages) VALUES (%s, %s, %s, %s, %s, %s)")
        for argument_id, order, work_id, manifestation_id, pages in (
                (both, 0, source, None, "514a"), (both, 1, target, None, "514a"),
                (both, 2, source, None, "12"), (only_source, 0, source, None, ""),
                (pinned_only, 0, source, pinned, ""), (pinned_only, 1, target, None, ""),
                (only_target, 0, target, None, "")):
            self.sql(cite, (self.actor.library_id, argument_id, order, work_id, manifestation_id, pages))

        plan = self.prepare(source, target)

        self.assertEqual(set(plan.citing_arguments), {both, only_source, pinned_only})
        # A pinned citation keeps its Version, so only Work-level twins collapse.
        self.assertEqual(plan.citations_collapsed, ((both, "514a"),))

    def test_a_plain_pair_has_nothing_to_choose_and_nothing_blocked(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "Same"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Same")
        plan = self.prepare(source, target)
        self.assertEqual((plan.frozen, plan.shows_target, plan.choices, plan.blocked), ((), (), (), ()))
        self.assertEqual(plan.manifestation_ids, (self.primary(source),))

    def test_a_free_text_author_on_one_side_is_kept_without_a_choice(self) -> None:
        for source_text, target_text in (("Only, S.", ""), ("", "Only, T.")):
            with self.subTest(source=source_text, target=target_text):
                source = works_fixtures.add_work(self.db, self.ctx, self.storage, "S", author_text=source_text)
                target = works_fixtures.add_work(self.db, self.ctx, self.storage, "T", author_text=target_text)
                plan = self.prepare(source, target)
                self.assertEqual(plan.author_text, merge.Side(source_text, target_text))
                self.assertNotIn("author_text", plan.choices)

    def test_the_plan_lists_every_declined_work_pair_naming_the_source(self) -> None:
        source, target, other, unrelated = (works_fixtures.add_work(self.db, self.ctx, self.storage, t) for t in ("S", "T", "O", "U"))
        manifestations = sorted((self.primary(source), self.primary(target)))
        rows = [("work", *sorted((source, target))), ("work", *sorted((source, other))),
                ("work", *sorted((other, unrelated))), ("manifestation", *manifestations)]
        for entity_type, low, high in rows:
            self.sql("INSERT INTO prks.duplicate_decisions (library_id, entity_type, low_id, high_id, decision)"
                     " VALUES (%s, %s, %s, %s, 'not_duplicate')", (self.actor.library_id, entity_type, low, high))
        plan = self.prepare(source, target)
        self.assertEqual(set(plan.duplicate_decisions),
                         {tuple(sorted((source, target))), tuple(sorted((source, other)))})
        self.assertEqual(self.prepare(unrelated, target).duplicate_decisions, (tuple(sorted((other, unrelated))),))

    def test_two_merges_of_one_pair_queue_on_the_works(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "S"), works_fixtures.add_work(self.db, self.ctx, self.storage, "T")
        held, release = threading.Event(), threading.Event()

        def hold(scope: LibraryScope) -> None:
            merge.prepare(scope, source, target)
            held.set()
            release.wait(30)

        thread = threading.Thread(target=lambda: self.command(hold))
        thread.start()
        try:
            self.assertTrue(held.wait(30))
            for work_id in (source, target):
                with self.refused_by("55P03"):
                    self.sql("SELECT id FROM prks.works WHERE id = %s FOR KEY SHARE NOWAIT", (work_id,))
        finally:
            release.set()
            thread.join(30)

    def test_a_tag_added_after_the_snapshot_fails_the_merge_and_its_retry_sees_it(self) -> None:
        # §7.1: a row that joins the source after the merge read the set is
        # caught by SSI, because the writer is SERIALIZABLE (PEER_WRITERS).
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "S"), works_fixtures.add_work(self.db, self.ctx, self.storage, "T")
        tag = tag_commands.create(self.db, self.ctx, "Late")["id"]
        snapshot_taken, added = threading.Event(), threading.Event()
        plans: list[merge.MergePlan] = []

        def run(scope: LibraryScope) -> None:
            if not plans:
                snapshot_taken.set()
                added.wait(30)
            plan = merge.prepare(scope, source, target)
            plans.append(plan)
            # The merge's first write to the source (§10.4 step 2 releases its pointers).
            scope.execute("UPDATE prks.works SET updated_at = now() WHERE library_id = %(library_id)s"
                          " AND id = %(work_id)s", {"work_id": source})

        thread = threading.Thread(target=lambda: self.command(run))
        thread.start()
        try:
            self.assertTrue(snapshot_taken.wait(30))
            tag_commands.tag_work(self.db, self.ctx, source, tag)
        finally:
            added.set()
            thread.join(60)
        self.assertEqual(len(plans), 2, "the first attempt must fail with 40001 and be retried")
        self.assertEqual(plans[0].tags_added, ())
        self.assertEqual(plans[1].tags_added, (tag,))


class RegistryTests(MergeTestCase):
    _FOREIGN_KEYS = """
    SELECT c.conname, src.relname AS table_name, ref.relname AS referenced,
           c.confupdtype::text AS on_update, c.confdeltype::text AS on_delete,
           ARRAY(SELECT a.attname::text FROM unnest(c.conkey) AS k(n)
                 JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS columns
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_class ref ON ref.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = ref.relnamespace
    WHERE c.contype = 'f' AND n.nspname = 'prks' AND ref.relname IN ('works', 'manifestations', 'assets')
    """

    def keys(self) -> dict[str, dict[str, Any]]:
        return {row["conname"]: row for row in self.sql(self._FOREIGN_KEYS)}

    def test_every_foreign_key_to_a_work_manifestation_or_asset_is_classified(self) -> None:
        live = {(row["table_name"], name, row["referenced"]) for name, row in self.keys().items()}
        registered = {(r.table, r.constraint, r.references) for r in merge.RELATIONSHIPS}
        self.assertEqual(live, registered,
                         "a table holding Work, Manifestation or Asset rows needs a merge disposition")

    def test_the_declared_cascades_are_the_schemas(self) -> None:
        keys = self.keys()
        for relationship in merge.RELATIONSHIPS:
            key = keys[relationship.constraint]
            with self.subTest(constraint=relationship.constraint):
                if relationship.on_source_delete is merge.OnSourceDelete.CASCADE:
                    self.assertEqual(key["on_delete"], "c")
                elif relationship.on_source_delete is merge.OnSourceDelete.REFUSED:
                    self.assertIn(key["on_delete"], ("a", "r"))
                elif relationship.on_source_delete is merge.OnSourceDelete.SET_NULL:
                    self.assertEqual(key["on_delete"], "n")
                if relationship.disposition is merge.Disposition.FOLLOWS and "work_id" in key["columns"]:
                    self.assertEqual(key["on_update"], "c")  # the Work moves with the parent

    def test_deferred_tables_do_not_exist_yet(self) -> None:
        # When a lane adds one, this fails until the merge says what it does with it.
        for deferred in merge.DEFERRED:
            with self.subTest(table=deferred.table):
                found = self.sql("SELECT to_regclass(%s) AS oid", ("prks." + deferred.table,))[0]["oid"]
                self.assertIsNone(found)

    def test_unkeyed_tables_exist_and_name_works_without_a_foreign_key(self) -> None:
        # The foreign-key test cannot see these, so they are listed by hand.
        for unkeyed in merge.UNKEYED:
            with self.subTest(table=unkeyed.table):
                self.assertIsNotNone(self.sql("SELECT to_regclass(%s) AS oid",
                                              ("prks." + unkeyed.table,))[0]["oid"])
                self.assertEqual(self.sql(
                    "SELECT count(*) AS n FROM pg_constraint c JOIN pg_class src ON src.oid = c.conrelid"
                    " JOIN pg_class ref ON ref.oid = c.confrelid WHERE c.contype = 'f' AND src.relname = %s"
                    " AND ref.relname IN ('works', 'manifestations', 'assets')", (unkeyed.table,))[0]["n"], 0)

    def test_the_peer_tables_are_the_architectures(self) -> None:
        # docs/postgresql-architecture.md §7.1, less the tables still deferred.
        self.assertEqual({r.table for r in merge.RELATIONSHIPS if r.peer},
                         {"manifestations", "work_notes", "work_tags", "folder_files", "playlist_items", "roles",
                          "argument_sources", "processing_items", "research_project_links", "place_links"})


class IsolationTests(MergeTestCase):
    def test_every_peer_table_writer_runs_serializable(self) -> None:
        for operation in sorted(merge.PEER_WRITERS):
            with self.subTest(operation=operation):
                self.assertIs(protocol._HANDLERS[operation].isolation, Isolation.SERIALIZABLE)

    def test_a_note_written_through_the_work_patch_runs_serializable(self) -> None:
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Noted")
        seen: list[Isolation] = []
        real = work_commands.library_command

        def traced(*args: Any, **kwargs: Any) -> Any:
            seen.append(kwargs.get("isolation", Isolation.READ_COMMITTED))
            return real(*args, **kwargs)

        with mock.patch.object(work_commands, "library_command", traced):
            work_commands.update_metadata(self.db, self.ctx, work_id, {"text_content": "A note"})
            work_commands.update_metadata(self.db, self.ctx, work_id, {"title": "Renamed"})
        self.assertEqual(seen, [Isolation.SERIALIZABLE, Isolation.READ_COMMITTED])


class OwnershipTests(MergeTestCase):
    """The database facts a merge's writes rely on (§4.1): no partial state commits."""

    def test_a_work_cannot_lose_its_primary_manifestation(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "S"), works_fixtures.add_work(self.db, self.ctx, self.storage, "T")

        def move_primary(scope: LibraryScope) -> None:
            scope.execute("UPDATE prks.manifestations SET work_id = %(target)s WHERE library_id = %(library_id)s"
                          " AND work_id = %(source)s", {"source": source, "target": target})

        with self.refused_by("23503"):
            self.command(move_primary)  # checked at COMMIT: the source's pointer names a moved row
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, source))["id"], source)

    def test_a_work_with_manifestations_cannot_be_deleted(self) -> None:
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        with self.refused_by("23503"):
            self.command(lambda scope: scope.execute(
                "DELETE FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s",
                {"work_id": work_id}))
        self.assertIsNotNone(work_commands.detail(self.db, self.ctx, work_id))

    def test_a_manifestation_cannot_move_to_another_librarys_work(self) -> None:
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Mine")
        with facade_context.acting_as(self.other_actor().context):
            theirs = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs")
        extra = self.add_manifestation(work_id)
        with self.refused_by("23503"):
            self.command(lambda scope: scope.execute(
                "UPDATE prks.manifestations SET work_id = %(theirs)s"
                " WHERE library_id = %(library_id)s AND id = %(extra)s",
                {"theirs": theirs, "extra": extra}))

    def test_a_moved_manifestation_carries_its_assets_and_scoped_roles(self) -> None:
        source = works_fixtures.add_work(self.db, self.ctx, self.storage, "S")
        target = works_fixtures.add_work(self.db, self.ctx, self.storage, "T")
        extra = self.add_manifestation(source)
        asset = "AS-" + uuid.uuid4().hex.upper()
        self.sql("INSERT INTO prks.assets (library_id, id, manifestation_id, work_id, kind, provider, provider_id,"
                 " url) VALUES (%s, %s, %s, %s, 'external_stream', 'youtube', 'abcdefghijk',"
                 " 'https://www.youtube.com/watch?v=abcdefghijk')", (self.actor.library_id, asset, extra, source))
        person = people_fixtures.add_person(self.db, self.ctx, "A", "Person")
        self.sql("INSERT INTO prks.roles (library_id, work_id, person_id, role_type, order_index, manifestation_id)"
                 " VALUES (%s, %s, %s, 'Translator', 0, %s)", (self.actor.library_id, source, person, extra))
        self.command(lambda scope: scope.execute(
            "UPDATE prks.manifestations SET work_id = %(target)s"
            " WHERE library_id = %(library_id)s AND id = %(extra)s",
            {"target": target, "extra": extra}))
        self.assertEqual(self.sql("SELECT work_id FROM prks.assets WHERE id = %s", (asset,))[0]["work_id"], target)
        self.assertEqual(self.sql("SELECT work_id FROM prks.roles WHERE manifestation_id = %s", (extra,))[0]["work_id"],
                         target)

    def test_a_failure_after_the_first_merge_write_leaves_both_works(self) -> None:
        source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "S"), works_fixtures.add_work(self.db, self.ctx, self.storage, "T")
        before = self.snapshot()

        def partial(scope: LibraryScope) -> None:
            merge.prepare(scope, source, target)
            lifecycle.mark_merged(scope, source, target)
            scope.execute("UPDATE prks.works SET primary_manifestation_id = primary_manifestation_id"
                          " WHERE library_id = %(library_id)s AND id = %(work_id)s", {"work_id": source})
            raise RuntimeError("injected")

        with self.assertRaisesRegex(RuntimeError, "injected"):
            self.command(partial)
        self.assertEqual(self.snapshot(), before)


class EntryPointTests(MergeTestCase):
    def test_the_merge_is_reached_only_through_its_command_operation_and_routes(self) -> None:
        self.assertIn("MERGE_WORKS", envelope.supported_operations())
        self.assertIs(protocol._HANDLERS["MERGE_WORKS"].isolation, Isolation.SERIALIZABLE)
        self.assertFalse(hasattr(PostgresLibrary, "merge_works"))
        callers = []
        for root in ("backend", "server.py", "prks_app.py"):
            path = os.path.join(_PROJECT, root)
            files = [path] if os.path.isfile(path) else [
                os.path.join(folder, name) for folder, _, names in os.walk(path) for name in names
                if name.endswith(".py")]
            for file in files:
                if file.endswith(os.path.join("works", "merge.py")):
                    continue
                with open(file, encoding="utf-8") as handle:
                    text = handle.read()
                if "merge.prepare(" in text or "merge.merge(" in text:
                    callers.append(os.path.relpath(file, _PROJECT))
        self.assertEqual(sorted(callers), [os.path.join("backend", "domain", "works", "work_commands.py"),
                                           os.path.join("backend", "sync", "handlers", "work_lifecycle.py")])
