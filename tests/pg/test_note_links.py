"""The Research Notes that link to a Work or a Person (#2318)."""

from __future__ import annotations

from functools import partial
from typing import Any

from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.research import note_links
from backend.domain.search import rebuild
from backend.domain.works import notes, work_commands
from tests import acting_context, people_fixtures, works_fixtures
from tests.pg.test_research_index import ResearchIndexTestCase


class NoteLinkTests(ResearchIndexTestCase):
    def work(self, title: str) -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title)

    def person(self, first: str, last: str) -> str:
        return people_fixtures.add_person(self.db, self.ctx, first, last)

    def file_with_note(self, title: str, text: str) -> str:
        work = self.work(title)
        self.research_note(work, text)
        self.run_jobs()
        return work

    def answer(self, kind: note_links.RecordKind, record_id: str) -> dict[str, Any]:
        return note_links.note_mentions(self.db, self.actor.context, kind, record_id)

    def sources(self, kind: note_links.RecordKind, record_id: str) -> list[str]:
        return [row["work_id"] for row in self.answer(kind, record_id)["mentions"]]

    def test_links_by_id_and_by_title_are_both_found(self) -> None:
        capital = self.work("Das Kapital")
        by_id = self.file_with_note("Reading one", f"See [[work:{capital}|Das Kapital]] on value.")
        by_title = self.file_with_note("Reading two", "First. [[das kapital|The book]] says so. Again [[Das Kapital]].")
        answer = self.answer("work", capital)
        self.assertFalse(answer["pending"])
        self.assertEqual([(row["work_id"], row["title"], len(row["occurrences"])) for row in answer["mentions"]],
                         [(by_title, "Reading two", 2), (by_id, "Reading one", 1)])
        first = answer["mentions"][0]["occurrences"][0]
        self.assertEqual((first["start"], first["snippet"][first["snippet_start"]:][:24]), (7, "[[das kapital|The book]]"))

    def test_each_library_answers_from_its_own_notes(self) -> None:
        capital, marx = self.work("Das Kapital"), self.person("Karl", "Marx")
        text = f"[[work:{capital}]] [[Das Kapital]] [[person:{marx}]] [[Karl Marx]]"
        reading = self.file_with_note("Reading", text)
        records: list[tuple[note_links.RecordKind, str]] = [("work", capital), ("person", marx)]

        def rows() -> list[dict[str, Any]]:
            return self.sql("SELECT ctid::text, target FROM derived.note_links WHERE work_id = %s", (reading,))

        before = rows()
        self.assertEqual(len(before), 4)
        other = self.other_actor()
        with acting_context.acting_as(other.context):
            theirs = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs")
            # The ids of the first Library, and a text that names its records.
            library_command(self.db, other.context, Capability.EDIT_LIBRARY,
                            lambda scope: notes.set_note(scope, theirs, notes.RESEARCH, text))
        self.run_jobs()
        for kind, record in records:
            self.assertEqual([(row["work_id"], len(row["occurrences"])) for row in self.answer(kind, record)["mentions"]],
                             [(reading, 2)])
            self.assertEqual(note_links.note_mentions(self.db, other.context, kind, record)["mentions"], [])
        self.assertEqual(rows(), before)

    def test_an_edited_note_and_a_new_title_change_the_answer(self) -> None:
        capital = self.work("Das Kapital")
        reading = self.file_with_note("Reading", "On [[Das Kapital]].")
        self.research_note(reading, "On [[Capital]].")
        self.assertTrue(self.answer("work", capital)["pending"])
        self.run_jobs()
        self.assertEqual(self.sources("work", capital), [])
        work_commands.update_metadata(self.db, self.ctx, capital, {"title": "Capital"})
        self.assertEqual(self.sources("work", capital), [reading])

    def test_an_answer_is_pending_until_a_rebuild_has_read_the_notes(self) -> None:
        capital = self.work("Das Kapital")
        reading = self.file_with_note("Reading", "On [[Das Kapital]].")
        for scopes, payload, pending in ((("research",), None, True), (("search",), None, False),
                                         (rebuild.SCOPES, None, True), (rebuild.SCOPES, "research", True),
                                         (("notes",), None, True), (("search", "research"), "research", False)):
            with self.subTest(scopes=scopes, done=payload):
                self.sql("DELETE FROM prks.jobs WHERE library_id = %s", (self.actor.library_id,))
                library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY,
                                partial(rebuild.enqueue, scopes=scopes))
                if payload:
                    self.sql("UPDATE prks.jobs SET payload = jsonb_set(payload, '{done}', to_jsonb(ARRAY[%s::text]))"
                             " WHERE library_id = %s", (payload, self.actor.library_id))
                self.assertEqual(self.answer("work", capital)["pending"], pending)
        self.assertEqual(self.sources("work", capital), [reading])

    def test_a_rebuild_of_another_library_leaves_an_answer_final(self) -> None:
        capital = self.work("Das Kapital")
        self.file_with_note("Reading", "On [[Das Kapital]].")
        other = self.other_actor()
        with acting_context.acting_as(other.context):
            theirs = works_fixtures.add_work(self.db, other.context, self.storage, "Theirs")
        self.run_jobs()
        library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY,
                        partial(rebuild.enqueue, scopes=("research",)))
        jobs = "SELECT id, state, payload FROM prks.jobs WHERE library_id = %s ORDER BY id"
        before = self.sql(jobs, (self.actor.library_id,))
        self.assertTrue(self.answer("work", capital)["pending"])
        self.assertFalse(note_links.note_mentions(self.db, other.context, "work", theirs)["pending"])
        self.assertEqual(self.sql(jobs, (self.actor.library_id,)), before)

    def test_a_title_of_two_works_names_none_of_them(self) -> None:
        one = self.work("Letters")
        reading = self.file_with_note("Reading", f"[[Letters]] and [[work:{one}|Letters]]")
        self.assertEqual(len(self.answer("work", one)["mentions"][0]["occurrences"]), 2)
        two = self.work("letters")
        self.assertEqual(self.sources("work", two), [])
        (left,) = self.answer("work", one)["mentions"]
        self.assertEqual((left["work_id"], [row["start"] for row in left["occurrences"]]), (reading, [16]))

    def test_a_works_links_to_itself_are_left_out(self) -> None:
        reading = self.file_with_note("Reading", "[[Reading]]")
        self.assertEqual(self.sources("work", reading), [])

    def test_people_are_found_by_id_by_full_name_and_by_last_name(self) -> None:
        marx = self.person("Karl", "Marx")
        reading = self.file_with_note("Reading", f"[[person:{marx}]] [[karl marx]] [[MARX]] [[Karl]]")
        (row,) = self.answer("person", marx)["mentions"]
        self.assertEqual((row["work_id"], len(row["occurrences"])), (reading, 3))
        # Two people have the last name now, so it names neither.
        eleanor = self.person("Eleanor", "Marx")
        self.assertEqual(len(self.answer("person", marx)["mentions"][0]["occurrences"]), 2)
        self.assertEqual(self.sources("person", eleanor), [])

    def test_a_display_name_wins_over_a_last_name_and_a_title_over_both(self) -> None:
        plato, family = self.person("", "Plato"), self.person("Ann", "Plato")
        reading = self.file_with_note("Reading", "[[Plato]]")
        self.assertEqual((self.sources("person", plato), self.sources("person", family)), ([reading], []))
        self.work("Plato")
        self.assertEqual(self.sources("person", plato), [])

    def test_an_id_merged_away_reaches_the_record_it_became(self) -> None:
        capital, copy = self.work("Das Kapital"), "W-" + "A" * 32
        marx, twin = self.person("Karl", "Marx"), "P-" + "B" * 32
        self.sql("INSERT INTO prks.sync_work_lifecycle (library_id, work_id, state, target_work_id)"
                 " VALUES (%s, %s, 'merged', %s)", (self.actor.library_id, copy, capital))
        self.sql("INSERT INTO prks.person_merges (library_id, person_id, target_person_id) VALUES (%s, %s, %s)",
                 (self.actor.library_id, twin, marx))
        reading = self.file_with_note("Reading", f"[[work:{copy}|Old]] [[person:{twin}|Old]]")
        self.assertEqual((self.sources("work", capital), self.sources("person", marx)), ([reading], [reading]))

    def test_the_index_goes_with_the_note_and_the_work(self) -> None:
        capital = self.work("Das Kapital")
        reading = self.file_with_note("Reading", "[[Das Kapital]]")
        work_commands.delete(self.db, self.ctx, reading)
        self.assertEqual(self.sources("work", capital), [])

    def test_no_such_record_has_no_mentions(self) -> None:
        self.assertEqual(self.answer("work", "W-none"), {"pending": False, "mentions": [], "notes": []})
        self.assertEqual(self.answer("person", "P-none"), {"pending": False, "mentions": [], "notes": []})
