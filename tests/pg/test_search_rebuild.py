"""``derived.rebuild`` and the search repair (L-S-1 #637; §8.6).

A rebuild walks each scope in id order and stores its cursor in the job's
payload with each batch. These tests damage the ``derived`` rows and check
that a rebuild restores exactly what a fresh recompute gives, twice in a
row; that ``text`` keeps extracted text and only extracts what is missing;
that a failed run resumes from its stored cursor; and that commands running
during a rebuild keep their projection. Concurrent work is paused with
events, never with sleeps.
"""

from __future__ import annotations

import threading
from typing import Any
from unittest import mock

from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.search import rebuild, refresh
from backend.domain.search import text as search_text
from backend.domain.works import notes
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import Outcome
from tests import acting_context as facade_context
from backend.pdf.pdf_text import PDFTextExtractorUnavailable
from tests.pg.test_search_text import TextTestCase
from backend.domain.people import role_commands
from tests import notes_fixtures, people_fixtures
from backend.domain.works import work_commands
from tests import works_fixtures


class RebuildTestCase(TextTestCase):
    def registry(self) -> HandlerRegistry:
        registry = super().registry()
        rebuild.attach(registry, self.objects).extractor = self.extract
        return registry

    def enqueue(self, *scopes: str) -> Any:
        return self.command(lambda scope: rebuild.enqueue(scope, scopes or rebuild.SCOPES))

    def rebuild(self, *scopes: str) -> list[Outcome]:
        self.enqueue(*scopes)
        return self.run_jobs()

    def library_with_everything(self) -> list[str]:
        person = people_fixtures.add_person(self.db, self.ctx, "Ada", "Lovelace")
        first = self.pdf_work("Analytical engine", "notes on the engine", "a.pdf")
        role_commands.add(self.db, self.ctx, person, first, "Author")
        second = self.pdf_work("Second paper", "bernoulli numbers", "b.pdf")
        third = works_fixtures.add_work(self.db, self.ctx, self.storage, "Plain record", abstract="An understatement")
        self.command(lambda scope: notes.set_note(scope, third, notes.RESEARCH, "[[concept:Engines]]"))
        self.run_jobs()
        return [first, second, third]

    def snapshot(self) -> dict[str, Any]:
        """Every ``derived`` row of the test Library, without timestamps."""
        return {
            "search": self.sql("SELECT work_id, doc::text AS doc, title_norm, people_norm, text_norm"
                               " FROM derived.work_search ORDER BY work_id"),
            "text": self.sql("SELECT asset_id, content_sha256, extractor_version, status, truncated, text,"
                             " doc::text AS doc, phrases FROM derived.asset_text ORDER BY asset_id"),
            "mentions": self.sql("SELECT work_id, concept_id, start_offset FROM derived.concept_mentions"
                                 " ORDER BY work_id, start_offset"),
            "notes": self.sql("SELECT work_id, content_hash FROM derived.work_note_state ORDER BY work_id"),
        }

    def damage(self, works: list[str]) -> None:
        """Stale, missing and orphaned rows in every scope."""
        self.sql("UPDATE derived.work_search SET doc = ''::tsvector, text_norm = 'stale' WHERE work_id = %s",
                 (works[0],))
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (works[1],))
        self.sql("INSERT INTO derived.work_search (library_id, work_id, doc, title_norm, people_norm, text_norm)"
                 " SELECT library_id, 'gone-work', ''::tsvector, '', '', '' FROM prks.works WHERE id = %s",
                 (works[0],))
        self.sql("UPDATE derived.asset_text SET doc = ''::tsvector")
        self.sql("INSERT INTO derived.asset_text (library_id, asset_id, content_sha256, extractor_version,"
                 " status, doc) SELECT library_id, 'gone-asset', repeat('a', 64), 1, 'empty', ''::tsvector"
                 " FROM prks.works WHERE id = %s", (works[0],))
        self.sql("INSERT INTO derived.asset_text (library_id, asset_id, content_sha256, extractor_version,"
                 " status, doc) SELECT library_id, id, repeat('b', 64), 1, 'empty', ''::tsvector"
                 " FROM prks.assets WHERE library_id = (SELECT library_id FROM prks.works WHERE id = %s)"
                 " ORDER BY id LIMIT 1", (works[0],))  # bytes the Asset no longer has
        self.sql("DELETE FROM derived.concept_mentions")
        self.sql("INSERT INTO derived.work_note_state (library_id, work_id, content_hash)"
                 " SELECT library_id, 'gone-work', 'x' FROM prks.works WHERE id = %s", (works[0],))

    def rebuild_job(self) -> dict[str, Any]:
        [job] = self.sql("SELECT state, payload, dedupe_key, singleton_key FROM prks.jobs WHERE kind = %s",
                         (rebuild.KIND,))
        return job

    def facade_thread(self, call: Any) -> tuple[threading.Thread, list[Any]]:
        """Start a facade ``call`` on its own thread, bound to the test actor; the list gets its result."""
        out: list[Any] = []

        def run() -> None:
            token = facade_context.bind(self.actor.context)
            try:
                out.append(call())
            except BaseException as exc:  # noqa: BLE001 - reported to the test thread
                out.append(exc)
            finally:
                facade_context.unbind(token)

        thread = threading.Thread(target=run)
        thread.start()
        return thread, out

    def make_runnable(self) -> None:
        self.sql("UPDATE prks.jobs SET run_after = now() WHERE state = 'queued'")


class RebuildTests(RebuildTestCase):
    def test_a_full_rebuild_restores_a_fresh_recompute_and_a_second_changes_nothing(self) -> None:
        works = self.library_with_everything()
        self.assertEqual(self.rebuild(), [Outcome.SUCCEEDED])  # a fresh recompute
        fresh = self.snapshot()
        self.assertTrue(fresh["mentions"] and len(fresh["text"]) == 2 and len(fresh["search"]) == 3)
        self.sql("DELETE FROM prks.jobs")
        self.damage(works)
        self.assertNotEqual(self.snapshot(), fresh)
        self.extracted.clear()
        self.assertEqual(self.rebuild(), [Outcome.SUCCEEDED])
        self.assertEqual(self.snapshot(), fresh)
        self.assertEqual(self.extracted, [])  # the stored text was kept
        current = self.scalar("SELECT prks.search_folding()")
        self.assertEqual(self.rebuild_job()["payload"],
                         {"scopes": ["notes", "research", "search", "text"], "done": ["search", "text", "research", "notes"],
                          "cursor": None, "folding": current})
        self.sql("DELETE FROM prks.jobs")
        self.assertEqual(self.rebuild(), [Outcome.SUCCEEDED])
        self.assertEqual(self.snapshot(), fresh)

    def test_only_text_recomputes_doc_without_extracting_again(self) -> None:
        works = self.library_with_everything()
        fresh = self.snapshot()
        self.damage(works)
        self.extracted.clear()
        self.assertEqual(self.rebuild("text"), [Outcome.SUCCEEDED])
        self.assertEqual(self.extracted, [])
        self.assertEqual(self.snapshot()["text"], fresh["text"])
        self.assertNotEqual(self.snapshot()["search"], fresh["search"])  # not this scope
        self.assertEqual(self.found("bernoulli"), [works[1]])

    def test_text_extracts_what_is_missing_and_records_a_corrupt_pdf(self) -> None:
        good = self.pdf_work("Good", "readable words", "g.pdf")
        broken = works_fixtures.add_work(self.db, self.ctx, self.storage, "Broken", file_path=self.store_pdf("x.pdf", b"%PDF-1.4 not a pdf"))
        later = self.pdf_work("Later", "more readable words", "l.pdf")
        self.sql("DELETE FROM prks.jobs")
        self.assertEqual(self.rebuild("text"), [Outcome.SUCCEEDED])
        statuses = {work: [row["status"] for row in self.rows(work)] for work in (good, broken, later)}
        self.assertEqual(statuses, {good: ["indexed"], broken: ["failed"], later: ["indexed"]})
        self.assertEqual(set(self.found("readable")), {good, later})

    def test_text_reads_a_version_1_row_that_may_have_lost_its_flag(self) -> None:
        full = self.pdf_work("Full", "", "f.pdf")
        empty = self.pdf_work("Empty", "", "e.pdf")
        short = self.pdf_work("Short", "", "s.pdf")
        with mock.patch.object(search_text, "MAX_CHARS", 8):
            self.fake = "abcdefgh"
            self.run_jobs()
            self.sql("UPDATE derived.asset_text t SET text = 'abc' FROM prks.assets a"
                     " WHERE a.id = t.asset_id AND a.work_id = %s", (short,))
            self.sql("UPDATE derived.asset_text t SET status = 'empty', text = '' FROM prks.assets a"
                     " WHERE a.id = t.asset_id AND a.work_id = %s", (empty,))
            self.sql("UPDATE derived.asset_text SET extractor_version = 1")
            self.extracted.clear()
            self.fake = ("", True)
            self.assertEqual(self.rebuild("text"), [Outcome.SUCCEEDED])
            self.assertEqual(len(self.extracted), 2)
            self.extracted.clear()
            self.assertEqual(self.rebuild("text"), [Outcome.SUCCEEDED])
            self.assertEqual(self.extracted, [])
        self.assertEqual([(r["status"], r["truncated"]) for r in self.rows(empty)], [("empty", True)])
        self.assertEqual([(r["status"], r["truncated"]) for r in self.rows(full)], [("empty", True)])
        self.assertEqual([r["truncated"] for r in self.rows(short)], [False])

    def test_a_missing_extractor_fails_the_run_which_resumes_from_its_cursor(self) -> None:
        works = [self.pdf_work(f"Paper {i}", f"word{i} text", f"{i}.pdf") for i in range(3)]
        self.sql("DELETE FROM prks.jobs")
        self.sql("DELETE FROM derived.asset_text")
        assets = sorted((self.asset(work)["id"] for work in works), key=lambda a: a.encode())
        calls: list[str] = []

        def extract(path: str) -> search_text.Extracted:
            calls.append(path)
            if len(calls) == 2:
                raise PDFTextExtractorUnavailable()
            return search_text.extract_pdf(path)

        with mock.patch.object(rebuild, "BATCH", 1), mock.patch.object(self, "extract", extract):
            self.assertEqual(self.rebuild("text"), [Outcome.RETRYING])
            job = self.rebuild_job()
            self.assertEqual((job["state"], job["payload"]["cursor"]), ("queued", assets[0]))
            self.make_runnable()
            self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(len(calls), 4)  # the first Asset was not extracted again
        self.assertEqual(self.all_rows(), 3)

    def test_a_work_whose_reindex_fails_fails_the_run_which_resumes_from_its_work(self) -> None:
        works = sorted((works_fixtures.add_work(self.db, self.ctx, self.storage, f"Work {i}") for i in range(3)), key=lambda w: w.encode())
        for work in works:
            self.command(lambda scope, work=work: notes.set_note(scope, work, notes.RESEARCH, "[[concept:C]]"))
        self.run_jobs()
        self.sql("DELETE FROM derived.concept_mentions")
        real = rebuild.reindex.reindex_work
        seen: list[str] = []

        def flaky(scope: LibraryScope, work_id: str) -> bool:
            seen.append(work_id)
            if work_id == works[1] and seen.count(work_id) == 1:
                raise RuntimeError("reindex failed")
            return real(scope, work_id)

        with mock.patch.object(rebuild.reindex, "reindex_work", flaky):
            self.assertEqual(self.rebuild("research"), [Outcome.RETRYING])
            self.assertEqual(self.rebuild_job()["payload"]["cursor"], works[0])
            self.make_runnable()
            self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(seen, [works[0], works[1], works[1], works[2]])
        self.assertEqual(int(self.scalar("SELECT count(*) FROM derived.concept_mentions")), 3)

    def test_a_queued_rebuild_coalesces_and_another_scope_is_its_own_job(self) -> None:
        first = self.enqueue()
        self.assertIsNotNone(first)
        self.assertIsNone(self.enqueue("text", "search", "notes", "research"))
        self.assertIsNotNone(self.enqueue("search"))
        rows = self.sql("SELECT dedupe_key, singleton_key FROM prks.jobs WHERE kind = %s ORDER BY created_at",
                        (rebuild.KIND,))
        library = self.actor.context.library_id
        self.assertEqual([row["dedupe_key"] for row in rows],
                         [f"{library}:notes,research,search,text", f"{library}:search"])
        self.assertEqual({row["singleton_key"] for row in rows}, {f"derived:{library}"})
        with self.assertRaises(ValueError):
            rebuild.scope_key(["search", "everything"])

    def test_another_librarys_rows_are_never_touched(self) -> None:
        self.library_with_everything()
        other = self.other_actor()
        self.bind(other.context)
        theirs = self.pdf_work("Theirs", "their words", "t.pdf")
        library_command(self.db, other.context, Capability.EDIT_LIBRARY,
                        lambda scope: notes.set_note(scope, theirs, notes.RESEARCH, "[[Second paper]]"))
        self.run_jobs()
        self.bind(self.actor.context)
        self.sql("UPDATE derived.work_search SET text_norm = 'theirs, untouched' WHERE work_id = %s", (theirs,))
        links = "SELECT ctid::text, target FROM derived.note_links WHERE work_id = %s"
        before = self.sql(links, (theirs,))
        self.assertEqual([row["target"] for row in before], ["second paper"])
        stale = notes_fixtures.add_note(self.db, other.context, "Theirs", "Their text.")
        self.sql("UPDATE derived.free_notes SET text_norm = 'theirs, untouched' WHERE note_id = %s", (stale,))
        self.sql("INSERT INTO derived.free_notes (library_id, note_id, title_norm, text_norm, links)"
                 " VALUES (%s, %s, '', '', '{}')", (other.context.library_id, generate("N")))
        their_notes = "SELECT ctid::text, note_id, text_norm FROM derived.free_notes ORDER BY note_id"
        free_before = self.sql(their_notes)
        self.rebuild()
        self.assertEqual(self.scalar("SELECT text_norm FROM derived.work_search WHERE work_id = %s", theirs),
                         "theirs, untouched")
        self.assertEqual(self.sql(links, (theirs,)), before)
        self.assertEqual(self.sql(their_notes), free_before)

    def test_the_pdf_text_of_another_library_is_not_folded_again(self) -> None:
        other = self.other_actor()
        self.bind(other.context)
        theirs = self.asset(self.pdf_work("Theirs", "their words", "t.pdf"))["id"]
        self.run_jobs()
        self.bind(self.actor.context)
        mine = self.asset(self.pdf_work("Mine", "my words", "m.pdf"))["id"]
        self.run_jobs()
        self.sql("UPDATE derived.asset_text SET doc = ''::tsvector, phrases = 'stale', updated_at = 'epoch'")
        row = "SELECT phrases, updated_at, doc::text AS doc FROM derived.asset_text WHERE asset_id = %s"
        before = self.sql(row, (theirs,))
        self.assertEqual(before[0]["phrases"], "stale")
        self.command(lambda scope: scope.execute(rebuild._REFOLD, {"asset_ids": [mine, theirs]}))
        self.assertIn("my words", self.sql(row, (mine,))[0]["phrases"])
        self.assertEqual(self.sql(row, (theirs,)), before)
        self.assertEqual(self.rebuild("text"), [Outcome.SUCCEEDED])
        self.assertEqual(self.sql(row, (theirs,)), before)


class ConcurrencyTests(RebuildTestCase):
    """§8.6: commands keep running during a rebuild, and keep their projection."""

    def run_paused_in_search_batch(self, during: Any) -> None:
        """Run a search rebuild whose first batch pauses after its refresh, with its locks held."""
        held, release = threading.Event(), threading.Event()
        real = refresh.refresh_work_search

        def pausing(scope: LibraryScope, work_ids: Any) -> list[str]:
            locked = real(scope, work_ids)
            if not held.is_set():
                held.set()
                release.wait(10)
            return locked

        self.enqueue("search")
        outcomes: list[Any] = []
        with mock.patch.object(rebuild.refresh, "refresh_work_search", pausing):
            thread = threading.Thread(target=lambda: outcomes.extend(self.run_jobs()))
            thread.start()
            try:
                self.assertTrue(held.wait(10))
                during()
            finally:
                release.set()
                thread.join(10)
        # The loop may also run a job the concurrent command queued (a
        # delete's reindex) once that command commits.
        self.assertEqual(self.rebuild_job()["state"], "succeeded")
        self.assertEqual(set(outcomes), {Outcome.SUCCEEDED})

    def test_a_metadata_edit_during_a_batch_waits_and_keeps_its_projection(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Original title")
        self.sql("DELETE FROM prks.jobs")
        edits: list[Any] = []

        def edit() -> None:
            edits.extend(self.facade_thread(
                lambda: work_commands.update_metadata(self.db, self.ctx, work, {"title": "Renamed title"})))
            self.wait_for_lock_waiter()

        self.run_paused_in_search_batch(edit)
        edits[0].join(10)
        self.assertNotIsInstance(edits[1][0], BaseException)
        self.assertTrue(self.matches(work, "renamed"))
        self.assertFalse(self.matches(work, "original"))

    def test_a_work_created_during_a_rebuild_keeps_its_row(self) -> None:
        works_fixtures.add_work(self.db, self.ctx, self.storage, "Existing")
        self.sql("DELETE FROM prks.jobs")
        created: list[str] = []
        self.run_paused_in_search_batch(lambda: created.append(works_fixtures.add_work(self.db, self.ctx, self.storage, "Created meanwhile")))
        self.assertTrue(self.matches(created[0], "created", "meanwhile"))

    def test_a_work_deleted_during_a_rebuild_leaves_no_row(self) -> None:
        doomed = works_fixtures.add_work(self.db, self.ctx, self.storage, "Doomed")
        self.sql("DELETE FROM prks.jobs")
        deleted: list[Any] = []

        def delete() -> None:
            deleted.extend(self.facade_thread(lambda: work_commands.delete(self.db, self.ctx, doomed)))
            self.wait_for_lock_waiter()

        self.run_paused_in_search_batch(delete)
        deleted[0].join(10)
        self.assertNotIsInstance(deleted[1][0], BaseException)
        self.assertIsNone(self.row(doomed))
        self.assertEqual(self.refresh(doomed), [])
        self.assertIsNone(self.row(doomed))

    def test_a_heartbeat_waiting_on_a_batch_lets_the_batch_save_its_cursor(self) -> None:
        """The batch holds its job row ``FOR SHARE`` and then updates it; a heartbeat queued behind it waits."""
        works_fixtures.add_work(self.db, self.ctx, self.storage, "Existing")
        self.sql("DELETE FROM prks.jobs")
        beats: list[Any] = []

        def beat() -> None:
            [row] = self.sql("SELECT id, kind, library_id, library_epoch, lease_id, attempts, max_attempts"
                             " FROM prks.jobs WHERE state = 'running'")
            job = queue.ClaimedJob(payload={}, **row)
            thread = threading.Thread(target=lambda: beats.append(queue.heartbeat(self.db, job)))
            thread.start()
            beats.insert(0, thread)
            self.wait_for_lock_waiter()

        self.run_paused_in_search_batch(beat)  # asserts the run succeeded: no deadlock was detected
        beats[0].join(10)
        self.assertEqual(beats[1:], [True])


class RepairTests(RebuildTestCase):
    def test_a_gap_schedules_a_repair_that_closes_it(self) -> None:
        works = [works_fixtures.add_work(self.db, self.ctx, self.storage, f"Work {i}") for i in range(3)]
        self.assertTrue(self.command(rebuild.consistency).consistent)
        self.assertIsNone(self.command(rebuild.schedule_repair))
        fresh = self.snapshot()["search"]
        self.sql("DELETE FROM derived.work_search WHERE work_id = ANY(%s)", (works[:2],))
        self.sql("INSERT INTO derived.work_search (library_id, work_id, doc, title_norm, people_norm, text_norm)"
                 " SELECT library_id, 'gone-work', ''::tsvector, '', '', '' FROM prks.works WHERE id = %s",
                 (works[2],))
        self.assertEqual(self.command(rebuild.consistency), rebuild.Consistency(missing=2, orphaned=1))
        self.sql("DELETE FROM prks.jobs")
        self.assertIsNotNone(self.command(rebuild.schedule_repair))
        self.assertIsNone(self.command(rebuild.schedule_repair))  # one queued repair per Library
        with mock.patch.object(rebuild, "BATCH", 1):
            self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(self.snapshot()["search"], fresh)
        self.assertTrue(self.command(rebuild.consistency).consistent)


class FoldingTests(RebuildTestCase):
    """§8.6 folding check: a changed folding queues one search and text rebuild, which stores it."""

    def stored(self) -> Any:
        return self.scalar("SELECT search_folding FROM prks.libraries WHERE id = %s",
                           self.actor.context.library_id)

    def current(self) -> str:
        return str(self.scalar("SELECT prks.search_folding()"))

    def set_stored(self, value: str | None) -> None:
        self.sql("UPDATE prks.libraries SET search_folding = %s WHERE id = %s",
                 (value, self.actor.context.library_id))

    def rebuilds(self) -> list[tuple[list[str], str]]:
        rows = self.sql("SELECT payload, state FROM prks.jobs WHERE kind = %s AND library_id = %s"
                        " ORDER BY created_at, id", (rebuild.KIND, self.actor.context.library_id))
        return [(row["payload"]["scopes"], row["state"]) for row in rows]

    def check(self) -> list[str]:
        return rebuild.check_folding(self.db)

    def test_a_new_library_records_the_current_folding(self) -> None:
        self.assertIn(";server=", self.current())
        self.assertEqual(self.stored(), self.current())
        self.assertEqual(self.check(), [])

    def test_a_changed_folding_queues_one_rebuild_that_stores_it(self) -> None:
        self.pdf_work("Paper", "folded words")
        self.run_jobs()
        self.set_stored("rules=old;server=1")
        library = self.actor.context.library_id
        self.assertEqual(self.check(), [library])
        self.assertEqual(self.check(), [])  # the queued rebuild will store the current folding
        self.assertEqual(self.rebuilds(), [(["notes", "search", "text"], "queued")])
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(self.stored(), self.current())
        self.assertEqual(self.sql("SELECT payload->>'folding' AS f FROM prks.jobs WHERE kind = %s",
                                  (rebuild.KIND,))[0]["f"], self.current())
        self.assertEqual(self.check(), [])

    def test_two_processes_checking_together_queue_it_once(self) -> None:
        self.set_stored(None)
        results: list[Any] = []
        start = threading.Barrier(2)

        def run() -> None:
            start.wait(10)
            results.append(self.check())

        threads = [threading.Thread(target=run) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(sorted(len(found) for found in results), [0, 1])
        self.assertEqual(self.rebuilds(), [(["notes", "search", "text"], "queued")])

    def test_a_queued_search_only_rebuild_does_not_suppress_it(self) -> None:
        self.enqueue("search")
        self.set_stored("rules=old;server=1")
        self.assertEqual(len(self.check()), 1)
        self.assertEqual(self.rebuilds(), [(["search"], "queued"), (["notes", "search", "text"], "queued")])

    def test_a_queued_full_rebuild_suppresses_it(self) -> None:
        self.enqueue()
        self.set_stored("rules=old;server=1")
        self.assertEqual(self.check(), [])

    def test_a_running_rebuild_suppresses_it_only_with_the_current_folding(self) -> None:
        self.set_stored("rules=old;server=1")
        self.enqueue(*rebuild.FOLDING_SCOPES)
        library = self.actor.context.library_id
        for folding, queued in (("rules=older;server=0", [library]), (self.current(), [])):
            with self.subTest(folding=folding):
                self.sql("DELETE FROM prks.jobs WHERE payload->'scopes' = '[\"notes\", \"search\", \"text\"]'::jsonb"
                         " AND state = 'queued' AND payload ? 'folding' IS FALSE AND id NOT IN"
                         " (SELECT id FROM prks.jobs WHERE kind = %s ORDER BY created_at LIMIT 1)",
                         (rebuild.KIND,))
                self.sql("UPDATE prks.jobs SET state = 'running', attempts = 1, lease_id = gen_random_uuid(),"
                         " locked_by = 'test', locked_until = now() + interval '1 hour',"
                         " payload = payload || jsonb_build_object('folding', %s::text)"
                         " WHERE kind = %s", (folding, rebuild.KIND))
                self.assertEqual(self.check(), queued)

    def test_a_running_rebuild_that_has_not_captured_a_folding_yet_suppresses_it(self) -> None:
        self.set_stored("rules=old;server=1")
        self.enqueue(*rebuild.FOLDING_SCOPES)
        self.sql("UPDATE prks.jobs SET state = 'running', attempts = 1, lease_id = gen_random_uuid(),"
                 " locked_by = 'test', locked_until = now() + interval '1 hour' WHERE kind = %s", (rebuild.KIND,))
        self.assertEqual(self.check(), [])

    def test_a_resume_under_a_changed_folding_walks_every_scope_again(self) -> None:
        works = [works_fixtures.add_work(self.db, self.ctx, self.storage, f"Work {i}") for i in range(3)]
        self.pdf_work("Paper", "folded words")
        self.run_jobs()
        self.set_stored("rules=old;server=1")
        self.check()
        # A run that got through search under an older folding, then failed:
        # what it already wrote must be written again under the current one.
        self.sql("DELETE FROM derived.work_search")
        self.sql("UPDATE prks.jobs SET payload = payload || jsonb_build_object("
                 "'folding', 'rules=older;server=0', 'done', '[\"search\"]'::jsonb, 'cursor', NULL)"
                 " WHERE kind = %s", (rebuild.KIND,))
        self.assertEqual(self.check(), [])  # the queued resume covers it
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(self.stored(), self.current())
        for work in works:
            self.assertIsNotNone(self.row(work))

    def test_a_failed_or_cancelled_folding_rebuild_leaves_the_folding_and_is_queued_again(self) -> None:
        self.pdf_work("Paper", "words")
        self.run_jobs()
        self.sql("DELETE FROM derived.asset_text")
        self.set_stored("rules=old;server=1")
        self.check()
        with mock.patch.object(self, "fake", PDFTextExtractorUnavailable()):
            self.assertEqual(self.run_jobs(), [Outcome.RETRYING])
        self.assertEqual(self.stored(), "rules=old;server=1")
        self.sql("UPDATE prks.jobs SET state = 'cancelled', finished_at = now() WHERE kind = %s",
                 (rebuild.KIND,))
        self.assertEqual(len(self.check()), 1)  # the next start queues it again
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(self.stored(), self.current())

    def test_the_idle_tick_checks_at_start_and_again_when_the_folding_changes(self) -> None:
        now = [0.0]
        tick = rebuild.SearchMaintenance(clock=lambda: now[0]).tick
        self.sql("DELETE FROM derived.work_search WHERE work_id = %s", (works_fixtures.add_work(self.db, self.ctx, self.storage, "Unindexed"),))
        self.sql("DELETE FROM prks.jobs")
        tick(self.db)  # the start: the consistency count and the folding check
        kinds = [row["kind"] for row in self.sql("SELECT kind FROM prks.jobs ORDER BY created_at")]
        self.assertEqual(kinds, [rebuild.REPAIR_KIND])
        self.sql("DELETE FROM prks.jobs")
        self.set_stored("rules=old;server=1")
        now[0] = 30.0
        tick(self.db)  # within the minute: nothing read
        self.assertEqual(self.rebuilds(), [])
        now[0] = 90.0
        tick(self.db)  # the folding the worker last checked is unchanged: no check
        self.assertEqual(self.rebuilds(), [])
        with mock.patch.object(rebuild, "_CURRENT_FOLDING", "SELECT 'rules=new;server=2' AS folding"):
            now[0] = 200.0
            tick(self.db)  # a restart on a new release, seen on a later tick
        self.assertEqual(self.rebuilds(), [(["notes", "search", "text"], "queued")])
