"""Research Note mentions and ``research.reindex_work`` on PostgreSQL (L-R-1 #634; §8.4).

The derived index is rebuilt by a job each Research Note change enqueues in
its own transaction. These tests run the jobs explicitly (claim, run) and
pause a reindex inside its transaction with events, never with sleeps: a
note edit, a first note and a Work delete each overlap a paused reindex,
and a stale job runs after its Work is gone. They also cover the markup a
note's mentions come from, Concept auto-creation, repeated jobs, the
Research-ACK fence and Library isolation.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial
from typing import Any
from unittest import mock

from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.research import concepts, reindex
from backend.domain.works import commands, notes
from backend.jobs import queue
from backend.jobs.runner import Outcome, run_job
from tests import acting_context as facade_context
from backend.domain.research.rules import ResearchError
from tests.pg.jobs_fixtures import LEASE
from tests.pg.test_arguments_sync import ResearchSyncTestCase
from tests.narrowing import require
from backend.domain.research import argument_commands
from backend.domain.research import concept_commands
from backend.domain.research import note_commands
from backend.domain.works import work_commands
from tests import works_fixtures


class ResearchIndexTestCase(ResearchSyncTestCase):
    def run_jobs(self) -> list[Outcome]:
        """Claim and run every runnable job, in queue order."""
        outcomes = []
        while True:
            job = queue.claim(self.db, "test-worker", lease=LEASE)
            if job is None:
                return outcomes
            outcomes.append(run_job(self.db, job, lease=LEASE))

    def queued(self) -> list[str]:
        rows = self.sql("SELECT payload->>'work_id' AS work_id FROM prks.jobs"
                        " WHERE kind = %s AND state = 'queued' ORDER BY created_at, id", (reindex.KIND,))
        return [row["work_id"] for row in rows]

    def mentions(self, work_id: str) -> dict[str, Any]:
        """The Work's derived rows: Concept and Argument mentions, and the note state's hash."""
        concepts = self.sql("SELECT concept_id, start_offset, end_offset FROM derived.concept_mentions"
                            " WHERE work_id = %s ORDER BY start_offset", (work_id,))
        arguments = self.sql("SELECT argument_id, start_offset, end_offset FROM derived.argument_mentions"
                             " WHERE work_id = %s ORDER BY start_offset", (work_id,))
        state = self.sql("SELECT content_hash FROM derived.work_note_state WHERE work_id = %s", (work_id,))
        return {"concepts": [(r["concept_id"], r["start_offset"], r["end_offset"]) for r in concepts],
                "arguments": [(r["argument_id"], r["start_offset"], r["end_offset"]) for r in arguments],
                "state": state[0]["content_hash"] if state else None}

    def derived_rows(self, work_id: str) -> int:
        return sum(int(self.sql(f"SELECT count(*) AS n FROM derived.{table} WHERE work_id = %s",
                                (work_id,))[0]["n"])
                   for table in ("concept_mentions", "argument_mentions", "note_links", "work_note_state"))

    def refs(self, work_id: str, ctx: RequestContext | None = None) -> Any:
        return library_query(self.db, ctx or self.actor.context,
                             lambda scope: reindex.research_refs(scope, work_id))

    def concept_ids(self) -> dict[str, str]:
        return {row["name"]: row["id"] for row in concept_commands.catalog(self.db, self.ctx)}

    @contextmanager
    def paused_reindex(self, work_id: str) -> Iterator[None]:
        """A reindex of ``work_id`` that has written its rows and holds its transaction open.

        The block runs while it is paused; on leaving, the reindex commits.
        """
        held, release = threading.Event(), threading.Event()
        errors: list[BaseException] = []

        def hold(scope: LibraryScope) -> None:
            reindex.reindex_work(scope, work_id)
            held.set()
            release.wait(10)

        def run() -> None:
            try:
                library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY, hold)
            except BaseException as exc:  # noqa: BLE001 - reported to the test thread
                errors.append(exc)
                held.set()

        thread = threading.Thread(target=run)
        thread.start()
        try:
            self.assertTrue(held.wait(10))
            yield
        finally:
            release.set()
            thread.join(10)
        self.assertEqual(errors, [])

    def in_thread(self, fn: Callable[[], Any]) -> tuple[threading.Thread, list[Any]]:
        out: list[Any] = []

        def run() -> None:
            try:
                out.append(fn())
            except BaseException as exc:  # noqa: BLE001 - reported to the test thread
                out.append(exc)

        thread = threading.Thread(target=run)
        thread.start()
        return thread, out


class MentionTests(ResearchIndexTestCase):
    def test_concept_and_argument_references_become_mentions(self) -> None:
        ethics = self.concept("Ethics")
        concept_commands.replace_aliases(self.db, self.ctx, ethics, ["Morals"])
        argument = self.argument("Claim")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        text = (f"On [[concept:ethics]] and [[concept:MORALS]], see [[argument:{argument}|the claim]];"
                " `[[concept:Code]]` and \\[[concept:Escaped]] are not references; [[argument:A-gone]].")
        self.research_note(work, text)
        self.assertEqual(self.mentions(work), {"concepts": [], "arguments": [], "state": None})
        self.assertEqual(self.queued(), [work])
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        found = self.mentions(work)
        first, second = text.index("[[concept:ethics]]"), text.index("[[concept:MORALS]]")
        claim = text.index("[[argument:")
        self.assertEqual(found["concepts"], [(ethics, first, first + len("[[concept:ethics]]")),
                                             (ethics, second, second + len("[[concept:MORALS]]"))])
        gone = text.index("[[argument:A-gone]]")
        # Argument references are recorded as written, as on SQLite.
        self.assertEqual(found["arguments"], [
            (argument, claim, claim + len(f"[[argument:{argument}|the claim]]")),
            ("A-gone", gone, gone + len("[[argument:A-gone]]"))])
        self.assertEqual(found["state"], reindex.content_hash(text))
        self.assertEqual(self.refs(work), {
            "concepts": [{"id": ethics, "name": "Ethics", "aliases": ["Morals"]}],
            "arguments": [{"id": argument, "name": "Claim"}], "pending": False})

    def test_a_name_that_changes_hands_moves_the_mentions_of_stored_notes(self) -> None:
        ethics = self.concept("Ethics")
        concept_commands.replace_aliases(self.db, self.ctx, ethics, ["Morals", "Virtue"])
        named, other, plain = (works_fixtures.add_work(self.db, self.ctx, self.storage, title) for title in "ABC")
        self.research_note(named, "[[concept:MORALS]] `[[concept:Code]]`")
        self.research_note(other, "[[concept:Ethics]] [[concept:virtue]]")
        self.research_note(plain, "`[[concept:Morals]]`")
        self.run_jobs()

        def mentioned() -> list[str]:
            return [row[0] for row in self.mentions(named)["concepts"]]

        self.assertEqual(mentioned(), [ethics])
        concept_commands.replace_aliases(self.db, self.ctx, ethics, ["Virtue"])
        self.assertEqual(self.queued(), [named], "only the note that names the alias")
        self.run_jobs()
        self.assertEqual(mentioned(), [])
        concept_commands.replace_aliases(self.db, self.ctx, ethics, ["Virtue", "Morals"])
        self.assertEqual(self.queued(), [named], "the name is given back")
        self.run_jobs()
        self.assertEqual(mentioned(), [ethics])
        concept_commands.replace_aliases(self.db, self.ctx, ethics, ["Virtue"])
        self.run_jobs()
        morals = self.concept("Morals")
        self.run_jobs()
        self.assertEqual(mentioned(), [morals])
        concept_commands.update(self.db, self.ctx, morals, name="Mores")
        self.assertEqual(self.queued(), [], "a rename keeps the old name as an alias")
        concept_commands.replace_aliases(self.db, self.ctx, morals, [])
        self.run_jobs()
        # The same name comes back with another note that creates it.
        self.research_note(plain, "[[concept:Morals]] [[concept:New]]")
        self.run_jobs()
        self.assertEqual(mentioned(), [self.concept_ids()["Morals"]])

    def test_an_alias_edit_waits_for_a_reindex_that_read_the_old_names(self) -> None:
        ethics = self.concept("Ethics")
        concept_commands.replace_aliases(self.db, self.ctx, ethics, ["Morals"])
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Morals]]")
        with self.paused_reindex(work):
            thread = threading.Thread(target=concept_commands.replace_aliases, args=(self.db, self.ctx, ethics, []))
            thread.start()
            thread.join(0.3)
            self.assertTrue(thread.is_alive(), "the edit cannot see these mentions yet")
        thread.join(10)
        self.run_jobs()
        self.assertEqual(self.mentions(work)["concepts"], [])

    def test_a_note_creates_the_concepts_it_names_once_each(self) -> None:
        existing = self.concept("Virtue")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:  New   idea ]] [[concept:virtue]] [[concept:NEW IDEA]]"
                                 " `[[concept:Code]]`")
        concepts = self.concept_ids()
        self.assertEqual(sorted(concepts), ["New idea", "Virtue"])
        self.assertEqual(concepts["Virtue"], existing)
        # No revision is advanced for an auto-created Concept (as on SQLite).
        self.assertEqual(self.state(concepts["New idea"])["identity_revision"], 0)
        self.run_jobs()
        self.assertEqual([row[0] for row in self.mentions(work)["concepts"]],
                         [concepts["New idea"], existing, concepts["New idea"]])
        # A note left as it was enqueues nothing and creates nothing.
        self.research_note(work, "[[concept:  New   idea ]] [[concept:virtue]] [[concept:NEW IDEA]]"
                                 " `[[concept:Code]]`")
        self.assertEqual(self.queued(), [])
        self.assertEqual(len(self.concept_ids()), 2)

    def test_a_patch_and_a_sync_research_note_share_concepts_revision_and_index(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        note_commands.save(self.db, self.ctx, work, "See [[concept:Culture Industry]].")
        self.assertEqual(require(work_commands.notes_state(self.db, self.ctx, work))["research_note_revision"], 1)
        status, result = self.send(self.envelope("SET_WORK_RESEARCH_NOTE", work,
                                                 {"text": "Also [[concept:Mass Culture]]."}, 1,
                                                 entity_type="work"))
        self.assertEqual((status, result["code"], result["changed"]), (200, "ACKNOWLEDGED", True))
        concepts = self.concept_ids()
        self.assertEqual(sorted(concepts), ["Culture Industry", "Mass Culture"])
        self.run_jobs()
        self.assertEqual([row[0] for row in self.mentions(work)["concepts"]], [concepts["Mass Culture"]])
        self.assertEqual([row["id"] for row in self.refs(work)["concepts"]], [concepts["Mass Culture"]])

    def test_a_private_note_creates_no_concept_and_no_mention(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        status, _ = self.send(self.envelope("SET_WORK_PRIVATE_NOTE", work,
                                            {"text": "Remind me: [[concept:Should Not Exist]]."}, 0,
                                            entity_type="work"))
        self.assertEqual(status, 200)
        self.run_jobs()
        self.assertEqual((self.concept_ids(), self.mentions(work)["concepts"]), ({}, []))
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, work))["private_notes"], "Remind me: [[concept:Should Not Exist]].")

    def test_a_failed_note_write_rolls_back_its_concepts_and_job(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")

        def failing(scope: LibraryScope) -> None:
            notes.set_note(scope, work, notes.RESEARCH, "[[concept:Rolled back]]")
            raise RuntimeError("after the note")

        with self.assertRaises(RuntimeError):
            self.run_command(failing)
        self.assertEqual((self.concept_ids(), self.queued()), ({}, []))

    def test_a_work_created_with_a_note_and_a_cleared_note_are_indexed(self) -> None:
        ethics = self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W", text_content="[[concept:Ethics]]")
        self.assertEqual(self.refs(work)["pending"], True)
        self.run_jobs()
        self.assertEqual(self.mentions(work)["concepts"], [(ethics, 0, 18)])
        self.research_note(work, "")
        self.assertEqual(self.refs(work)["pending"], True)
        self.run_jobs()
        self.assertEqual(self.mentions(work), {"concepts": [], "arguments": [], "state": reindex.content_hash("")})
        self.assertEqual(self.refs(work), {"concepts": [], "arguments": [], "pending": False})
        # A Work created with a note naming an unknown Concept creates it, as a note write does.
        novel = works_fixtures.add_work(self.db, self.ctx, self.storage, "Novel", text_content="[[concept:Novel topic]]")
        self.run_jobs()
        self.assertEqual(self.mentions(novel)["concepts"], [(self.concept_ids()["Novel topic"], 0, 23)])
        # A Work never given a note has nothing to wait for.
        self.assertEqual(self.refs(works_fixtures.add_work(self.db, self.ctx, self.storage, "Plain"))["pending"], False)
        self.assertIsNone(self.refs("W-" + "0" * 32))


class JobTests(ResearchIndexTestCase):
    def test_running_the_job_again_or_twice_changes_nothing(self) -> None:
        ethics = self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Ethics]] and [[concept:Ethics]]")
        self.research_note(work, "[[concept:Ethics]] once")
        self.assertEqual(self.queued(), [work, work])  # never coalesced
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED, Outcome.SUCCEEDED])
        settled = self.mentions(work)
        self.assertEqual(settled["concepts"], [(ethics, 0, 18)])
        for _ in range(2):
            library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY,
                            lambda scope: reindex.reindex_work(scope, work))
            self.assertEqual(self.mentions(work), settled)

    def test_a_job_run_again_after_its_commit_changes_nothing(self) -> None:
        self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Ethics]]")
        job = queue.claim(self.db, "lost-worker", lease=LEASE)
        assert job is not None
        self.assertIs(run_job(self.db, job, lease=LEASE), Outcome.SUCCEEDED)
        before = self.mentions(work)
        # At-least-once: a worker that committed and then lost its job runs it again.
        self.sql("UPDATE prks.jobs SET state = 'queued', lease_id = NULL, locked_by = NULL,"
                 " locked_until = NULL, finished_at = NULL WHERE id = %s", (job.id,))
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(self.mentions(work), before)

    def test_a_job_without_a_work_id_fails(self) -> None:
        library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY,
                        lambda scope: queue.enqueue_library_job(scope, reindex.KIND, {}, max_attempts=1))
        self.assertEqual(self.run_jobs(), [Outcome.FAILED])
        self.assertEqual(self.sql("SELECT last_error FROM prks.jobs WHERE kind = %s", (reindex.KIND,))[0]
                         ["last_error"], "ValueError")


class ConcurrencyTests(ResearchIndexTestCase):
    def test_a_note_edited_while_a_reindex_of_the_old_note_is_paused(self) -> None:
        old, new = self.concept("Old"), self.concept("New")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Old]]")
        self.run_jobs()
        with self.paused_reindex(work):
            # The edit waits for the paused reindex, which holds the note FOR SHARE.
            thread, out = self.in_thread(lambda: self.research_note(work, "[[concept:New]]"))
            self.wait_for_lock_waiter()
            self.assertEqual(out, [])
        thread.join(10)
        self.assertEqual(out, [None])
        self.assertEqual(self.mentions(work)["concepts"], [(old, 0, 15)])  # the paused one committed
        self.run_jobs()
        self.assertEqual(self.mentions(work)["concepts"], [(new, 0, 15)])
        self.assertEqual(self.mentions(work)["state"], reindex.content_hash("[[concept:New]]"))

    def test_a_first_note_created_while_a_reindex_that_found_no_note_is_paused(self) -> None:
        ethics = self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        with self.paused_reindex(work):
            # No note row to wait on: the note commits while the reindex is open.
            self.research_note(work, "[[concept:Ethics]]")
        self.assertEqual(self.mentions(work)["concepts"], [])
        self.assertEqual(self.refs(work)["pending"], True)
        self.run_jobs()
        self.assertEqual(self.mentions(work)["concepts"], [(ethics, 0, 18)])
        self.assertEqual(self.refs(work)["pending"], False)

    def test_a_work_deleted_while_a_reindex_of_it_is_paused_leaves_no_rows(self) -> None:
        self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Ethics]]")
        with self.paused_reindex(work):
            # The delete waits for the Work row the reindex holds FOR KEY SHARE.
            thread, out = self.in_thread(lambda: self.run_command(lambda scope: commands.delete_work(scope, work)))
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(out[0].work_id if out else None, work)
        self.assertGreater(self.derived_rows(work), 0)  # the paused reindex committed its rows
        self.run_jobs()
        self.assertEqual(self.derived_rows(work), 0)

    def test_a_reindex_that_starts_during_a_delete_writes_nothing(self) -> None:
        self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Ethics]]")
        self.run_jobs()

        def delete(scope: LibraryScope) -> Any:
            return commands.delete_work(scope, work)

        holder, contender = self.race(delete, lambda: library_command(
            self.db, self.actor.context, Capability.EDIT_LIBRARY,
            lambda scope: reindex.reindex_work(scope, work)))
        self.assertEqual(holder.work_id, work)
        self.assertIs(contender, False)  # it waited for the delete, then found the Work gone
        self.assertEqual(self.derived_rows(work), 0)
        self.run_jobs()
        self.assertEqual(self.derived_rows(work), 0)

    def test_a_stale_reindex_after_the_delete_cannot_recreate_rows(self) -> None:
        self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Ethics]]")
        stale = queue.claim(self.db, "slow-worker", lease=LEASE)  # the note's job, not yet run
        assert stale is not None
        work_commands.delete(self.db, self.ctx, work)
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])  # the delete's job
        self.assertIs(run_job(self.db, stale, lease=LEASE), Outcome.SUCCEEDED)
        self.assertEqual(self.derived_rows(work), 0)

    @contextmanager
    def note_paused_at_its_hold(self, work_id: str, text: str, *, before: bool) -> Iterator[list[Any]]:
        """A note write paused just ``before`` (or after) it holds the Concepts it names.

        The block runs while it is paused; on leaving, the write resumes and
        commits. Yields the write's outcome list (``[None]`` once it committed).
        """
        paused, resume = threading.Event(), threading.Event()
        share_keys = concepts._share_keys
        calls = 0

        def pausing(scope: LibraryScope, keys: list[str]) -> set[str]:
            nonlocal calls
            calls += 1
            if calls == 1 and before:
                paused.set()
                resume.wait(10)
            held = share_keys(scope, keys)
            if calls == 1 and not before:
                paused.set()
                resume.wait(10)
            return held

        with mock.patch.object(concepts, "_share_keys", pausing):
            writer, out = self.in_thread(lambda: self.research_note(work_id, text))
            try:
                self.assertTrue(paused.wait(10))
                yield out
            finally:
                resume.set()
                writer.join(10)

    def delete_concept_as_actor(self, concept_id: str) -> Any:
        with facade_context.acting_as(self.actor.context):
            return concept_commands.delete(self.db, self.ctx, concept_id)

    def test_a_concept_delete_after_a_note_write_holds_it_is_refused(self) -> None:
        topic = self.concept("Topic")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        with self.note_paused_at_its_hold(work, "[[concept:Topic]]", before=False) as written:
            # The note has resolved Topic by holding it: the delete waits for the note.
            deleter, deleted = self.in_thread(lambda: self.delete_concept_as_actor(topic))
            self.wait_for_lock_waiter()
            self.assertEqual(deleted, [])
        deleter.join(10)
        self.assertEqual(written, [None])
        self.assertIsInstance(deleted[0], ResearchError)
        self.assertEqual(deleted[0].code, "concept_in_use")
        self.run_jobs()
        self.assertEqual(self.mentions(work)["concepts"], [(topic, 0, 17)])
        self.assertEqual(self.refs(work)["pending"], False)

    def test_a_concept_deleted_before_a_note_write_holds_it_is_created_again(self) -> None:
        topic = self.concept("Topic")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        with self.note_paused_at_its_hold(work, "[[concept:Topic]]", before=True) as written:
            # The note has parsed its references but holds nothing yet: the delete commits.
            concept_commands.delete(self.db, self.ctx, topic)
            self.assertEqual(written, [])
        self.assertEqual(written, [None])
        recreated = self.concept_ids()["Topic"]
        self.assertNotEqual(recreated, topic)
        self.run_jobs()
        self.assertEqual(self.mentions(work)["concepts"], [(recreated, 0, 17)])
        self.assertEqual(self.refs(work)["pending"], False)

    def test_a_note_creating_several_concepts_and_a_rename_take_the_key_lock_first(self) -> None:
        # The note writes keys "a" and "z"; a rename to "Z" with alias "A" wants
        # both. Taking them in opposite orders on the key index would deadlock,
        # so the rename waits on the Library's key lock before it writes any.
        other = self.concept("Other")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        held, release = threading.Event(), threading.Event()

        def note(scope: LibraryScope) -> None:
            notes.set_note(scope, work, notes.RESEARCH, "[[concept:A]] [[concept:Z]]")
            held.set()
            release.wait(10)

        writer, written = self.in_thread(lambda: self.run_command(note))
        try:
            self.assertTrue(held.wait(10))
            renamer, renamed = self.in_thread(lambda: self.run_command(
                lambda scope: concepts.set_identity(scope, other, "Z", ["A"])))
            self.wait_for_advisory_waiter()
        finally:
            release.set()
        writer.join(10)
        renamer.join(10)
        self.assertEqual(written, [None])
        self.assertIsInstance(renamed[0], ResearchError)
        self.assertEqual(renamed[0].code, "concept_exists")
        self.assertEqual(sorted(self.concept_ids()), ["A", "Other", "Z"])

    def wait_for_advisory_waiter(self) -> None:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            rows = self.sql("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database()"
                            " AND wait_event_type = 'Lock' AND wait_event = 'advisory'")
            if rows[0]["n"]:
                return
            time.sleep(0.02)
        self.fail("the rename never waited on the key lock")


class FenceTests(ResearchIndexTestCase):
    def test_the_research_ack_does_not_wait_for_the_index(self) -> None:
        ethics = self.concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        data = self.envelope("SET_WORK_RESEARCH_NOTE", work, {"text": "[[concept:Ethics]]"}, 0,
                             entity_type="work")
        acked = self.send(data)
        self.assertEqual(acked, (200, {"work_id": work, "note_kind": "work-research-note",
                                       "code": "ACKNOWLEDGED", "changed": True, "server_revision": 1,
                                       "value_omitted": True}))
        # Committed with the note: the views wait on the fence until the job ran.
        self.assertEqual(self.queued(), [work])
        self.assertEqual(self.refs(work), {"concepts": [], "arguments": [], "pending": True})
        self.run_jobs()
        self.assertEqual(self.refs(work), {"concepts": [{"id": ethics, "name": "Ethics", "aliases": []}],
                                           "arguments": [], "pending": False})
        # A replay answers from the ledger: no second job, the index unchanged.
        self.assertEqual(self.send(data), acked)
        self.assertEqual(self.queued(), [])
        # The same body under a new op_id changes nothing and enqueues nothing.
        same = self.envelope("SET_WORK_RESEARCH_NOTE", work, {"text": "[[concept:Ethics]]"}, 1,
                             entity_type="work")
        self.assertEqual(self.send(same)[1]["changed"], False)
        self.assertEqual(self.queued(), [])
        self.assertEqual(self.refs(work)["pending"], False)


class IsolationTests(ResearchIndexTestCase):
    def test_libraries_index_their_own_notes(self) -> None:
        ours = works_fixtures.add_work(self.db, self.ctx, self.storage, "Ours")
        self.research_note(ours, "[[concept:Shared name]]")
        other = self.other_actor()
        from tests import acting_context as facade_context

        with facade_context.acting_as(other.context):
            theirs = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs")
            library_command(self.db, other.context, Capability.EDIT_LIBRARY,
                            lambda scope: notes.set_note(scope, theirs, notes.RESEARCH, "[[concept:Shared name]]"))
            their_concept = self.concept_ids()["Shared name"]
            self.assertIsNone(self.refs(ours, other.context))
        our_concept = self.concept_ids()["Shared name"]
        self.assertNotEqual(our_concept, their_concept)  # one per Library
        self.run_jobs()
        self.assertEqual(self.mentions(ours)["concepts"], [(our_concept, 0, 23)])
        self.assertEqual(self.mentions(theirs)["concepts"], [(their_concept, 0, 23)])
        self.assertIsNone(self.refs(theirs))
        # A job of this Library naming another Library's Work finds no Work and touches nothing.
        library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY,
                        lambda scope: reindex.enqueue(scope, theirs))
        self.run_jobs()
        self.assertEqual(self.mentions(theirs)["concepts"], [(their_concept, 0, 23)])
        self.assertEqual(self.sql("SELECT library_id FROM derived.work_note_state WHERE work_id = %s",
                                  (theirs,))[0]["library_id"], other.library_id)


class EncodedReferenceTests(ResearchIndexTestCase):
    def test_an_escaped_concept_delimiter_indexes_one_full_name(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Escaped Concept")
        self.research_note(work, "See [[concept-encoded:Category%5D%5D%20Theory]] here.")
        self.run_jobs()
        concepts = self.concept_ids()
        self.assertEqual(list(concepts), ["Category]] Theory"])
        self.assertEqual([row[0] for row in self.mentions(work)["concepts"]], [concepts["Category]] Theory"]])
        self.assertEqual([row["id"] for row in self.refs(work)["concepts"]], [concepts["Category]] Theory"]])

    def test_the_content_hash_names_the_text(self) -> None:
        # SHA-256 of the UTF-8 text, so the stored hash is stable across processes.
        self.assertEqual(reindex.content_hash("abc"),
                         "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        self.assertNotEqual(reindex.content_hash("abc"), reindex.content_hash("abd"))


class ResearchNetworkTests(ResearchIndexTestCase):
    """Concepts named by notes, the hierarchy, verdicts and cycles (the retired ``tests/test_research_network.py``)."""

    def mention_count(self, concept_id: str) -> int:
        return int(self.sql("SELECT count(*) AS n FROM derived.concept_mentions WHERE concept_id = %s",
                            (concept_id,))[0]["n"])

    def test_a_note_creates_its_concept_once_whatever_the_spelling(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Dialectic")
        self.research_note(work, "Adorno's account of [[concept:Culture Industry]] depends upon standardization.")
        (concept,) = concept_commands.catalog(self.db, self.ctx)
        self.assertEqual((concept["name"], concept["description"]), ("Culture Industry", ""))
        self.research_note(work, "Same idea as [[concept:culture industry]] and [[concept:  Culture   Industry  ]].")
        self.assertEqual([item["id"] for item in concept_commands.catalog(self.db, self.ctx)], [concept["id"]])
        self.assertIn("[[concept:culture industry]]", require(work_commands.detail(self.db, self.ctx, work))["text_content"])

    def test_the_last_reference_going_keeps_the_concept(self) -> None:
        a, b = works_fixtures.add_work(self.db, self.ctx, self.storage, "A"), works_fixtures.add_work(self.db, self.ctx, self.storage, "B")
        self.research_note(a, "See [[concept:Culture Industry]].")
        self.research_note(b, "Also [[concept:Culture Industry]].")
        self.run_jobs()
        (concept,) = concept_commands.catalog(self.db, self.ctx)
        self.assertEqual(self.mention_count(concept["id"]), 2)
        self.research_note(a, "No concept here.")
        self.run_jobs()
        self.assertEqual(self.mention_count(concept["id"]), 1)
        self.research_note(b, "Gone.")
        self.run_jobs()
        self.assertEqual(self.mention_count(concept["id"]), 0)
        self.assertIsNotNone(concept_commands.detail(self.db, self.ctx, concept["id"]))

    def test_renames_aliases_and_collisions(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Culture Industry]]")
        (concept,) = concept_commands.catalog(self.db, self.ctx)
        concept_commands.update(self.db, self.ctx, concept["id"], name="Cultural Industry")
        item = concept_commands.detail(self.db, self.ctx, concept["id"])
        assert item is not None
        self.assertEqual((item["name"], item["aliases"]), ("Cultural Industry", ["Culture Industry"]))
        self.research_note(work, "still [[concept:Culture Industry]]")
        self.assertEqual(len(concept_commands.catalog(self.db, self.ctx)), 1)
        # A capitalization-only rename changes the display name and adds no alias.
        other = self.concept("Mass Culture")
        concept_commands.update(self.db, self.ctx, other, name="MASS CULTURE")
        self.assertEqual((require(concept_commands.detail(self.db, self.ctx, other))["name"], require(concept_commands.detail(self.db, self.ctx, other))["aliases"]),
                         ("MASS CULTURE", []))
        self.refused("concept_exists", partial(concept_commands.update, self.db, self.ctx), other, name="Cultural Industry")
        self.assertEqual(require(concept_commands.detail(self.db, self.ctx, other))["name"], "MASS CULTURE")
        # An alias resolves a note to its Concept.
        concept_commands.replace_aliases(self.db, self.ctx, other, ["Kulturindustrie"])
        self.research_note(work, "[[concept:Kulturindustrie]]")
        self.assertEqual(len(concept_commands.catalog(self.db, self.ctx)), 2)

    def test_parents_and_cycles(self) -> None:
        a, b, c = self.concept("Critical Theory"), self.concept("Mass Culture"), self.concept("Culture Industry")
        concept_commands.replace_parents(self.db, self.ctx, c, [a, b])
        self.assertEqual({p["id"] for p in require(concept_commands.detail(self.db, self.ctx, c))["parents"]}, {a, b})
        concept_commands.replace_parents(self.db, self.ctx, b, [a])
        self.refused("concept_cycle", partial(concept_commands.replace_parents, self.db, self.ctx), a, [c])
        self.refused("concept_cycle", partial(concept_commands.replace_parents, self.db, self.ctx), a, [a])

    def test_a_referenced_concept_refuses_its_delete_whatever_the_index_says(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:Culture Industry]]")
        (concept,) = concept_commands.catalog(self.db, self.ctx)
        # The reindex job has not run: the canonical note is the guard, not the index.
        self.assertEqual(self.mention_count(concept["id"]), 0)
        error = self.refused("concept_in_use", partial(concept_commands.delete, self.db, self.ctx), concept["id"])
        self.assertEqual(error.http_status, 409)
        self.run_jobs()
        self.refused("concept_in_use", partial(concept_commands.delete, self.db, self.ctx), concept["id"])
        self.assertIsNotNone(concept_commands.detail(self.db, self.ctx, concept["id"]))

    def test_code_escapes_private_notes_and_unknown_arguments_create_nothing(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "code `[[concept:Culture Industry]]` and \\[[concept:Mass Culture]] [[argument:A-MISSING]]")
        work_commands.update_metadata(self.db, self.ctx, work, {"private_notes": "[[concept:Secret Idea]]"})
        self.research_note(work, "public prose only")
        self.assertEqual((concept_commands.catalog(self.db, self.ctx), argument_commands.catalog(self.db, self.ctx)), ([], []))

    def test_argument_sources_targets_responses_and_cycles(self) -> None:
        w1, w2 = works_fixtures.add_work(self.db, self.ctx, self.storage, "Work One"), works_fixtures.add_work(self.db, self.ctx, self.storage, "Work Two")
        pos = self.position("Mass-produced culture necessarily standardizes experience.")
        a = argument_commands.create(self.db, self.ctx, name="Standardization argument", kind="argument", main_text="Adorno argues cultural commodities become standardized.", sources=[{"work_id": w1, "pages": "94–136"}, {"work_id": w2, "pages": "§3"}], targets=[{"type": "position", "id": pos, "verdict_id": "supports"}])
        self.assertEqual((a["kind"], len(a["sources"]), a["sources"][0]["pages"], a["targets"][0]["verdict_id"]),
                         ("argument", 2, "94–136", "supports"))
        stance = argument_commands.create(self.db, self.ctx, name="Holds the position", kind="stance", targets=[{"type": "position", "id": pos, "verdict_id": "holds"}])
        self.assertEqual(stance["kind"], "stance")
        b = self.argument("Habermas response", targets=[{"type": "argument", "id": a["id"], "verdict_id": "opposes"}])
        self.assertEqual(require(argument_commands.detail(self.db, self.ctx, a["id"]))["responses"][0]["id"], b)
        self.refused("argument_cycle", partial(argument_commands.replace_targets, self.db, self.ctx), a["id"],
                     [{"type": "argument", "id": a["id"], "verdict_id": "supports"}])
        self.refused("argument_cycle", partial(argument_commands.replace_targets, self.db, self.ctx), a["id"],
                     [{"type": "argument", "id": b, "verdict_id": "supports"}])
        c = self.argument("C")
        argument_commands.replace_targets(self.db, self.ctx, b, [{"type": "argument", "id": c, "verdict_id": "qualifies"}])
        argument_commands.replace_targets(self.db, self.ctx, a["id"], [{"type": "argument", "id": b, "verdict_id": "qualifies"}])
        self.refused("argument_cycle", partial(argument_commands.replace_targets, self.db, self.ctx), c,
                     [{"type": "argument", "id": a["id"], "verdict_id": "supports"}])
        with self.assertRaises(ResearchError) as caught:
            argument_commands.create(self.db, self.ctx, name="No verdict", kind="argument", targets=[{"type": "position", "id": pos}])
        self.assertIn("verdict", caught.exception.code)

    def test_a_noted_or_answered_argument_refuses_its_delete_whatever_the_index_says(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        argument = self.argument("Linked")
        self.research_note(work, "See [[argument:%s|label]]." % argument)
        self.refused("argument_in_use", partial(argument_commands.delete, self.db, self.ctx), argument)  # before the reindex
        self.run_jobs()
        self.refused("argument_in_use", partial(argument_commands.delete, self.db, self.ctx), argument)
        self.research_note(work, "")
        self.run_jobs()
        other = self.argument("Response", targets=[{"type": "argument", "id": argument, "verdict_id": "opposes"}])
        self.refused("argument_targeted", partial(argument_commands.delete, self.db, self.ctx), argument)
        self.assertIsNotNone(argument_commands.detail(self.db, self.ctx, other))

    def test_logs_never_carry_a_concept_name(self) -> None:
        records: list[logging.LogRecord] = []

        class Collect(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                records.append(record)

        handler = Collect(level=logging.DEBUG)
        root = logging.getLogger()
        previous = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        try:
            self.concept("Culture Industry SECRETNAME")
        finally:
            root.removeHandler(handler)
            root.setLevel(previous)
        self.assertNotIn("SECRETNAME", "\n".join(record.getMessage() for record in records))
