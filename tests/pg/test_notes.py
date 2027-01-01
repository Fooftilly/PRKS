"""Notes: the sync operations, the reads, the search and what a Note names (#2346)."""

from __future__ import annotations

import uuid
from typing import Any
from urllib.parse import quote

from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.notes import notes
from backend.domain.people import person_commands
from backend.domain.research import argument_commands, concept_commands
from backend.domain.works import work_commands
from tests import acting_context, notes_fixtures, people_fixtures, works_fixtures
from tests.pg.library_invariants import LibraryInvariants
from tests.pg.test_projects_sync import ProjectSyncTestCase
from tests.request_keys import test_key


class NoteTestCase(ProjectSyncTestCase, LibraryInvariants):
    def add(self, title: str, text: str = "") -> str:
        note_id = generate("N")
        self.acked(self.create(note_id, title, text))
        return note_id

    def create(self, note_id: str, title: str, text: str) -> dict[str, Any]:
        return self.op("CREATE_NOTE", note_id, {"title": title, "text": text})

    def set(self, note_id: str, field: str, value: str, base: int) -> dict[str, Any]:
        return self.op("SET_NOTE_FIELD", note_id, {"field": field, "value": value}, base)

    def read(self, note_id: str) -> dict[str, Any]:
        return self.ok("GET", f"/api/notes/{note_id}")

    def titles(self, query: str = "") -> list[str]:
        return [row["title"] for row in self.ok("GET", "/api/notes" + (f"?q={quote(query)}" if query else ""))]


class NoteSyncTests(NoteTestCase):
    def test_create_edit_and_delete(self) -> None:
        note_id = generate("N")
        create = self.create(note_id, "  Three   authors ", "On *value*.\n")
        answer = {"note_id": note_id, "code": "ACKNOWLEDGED"}
        self.assertEqual(self.send(create), (200, {**answer, "changed": True}))
        self.assertEqual(self.send(create), (200, {**answer, "changed": True}))
        again = self.create(note_id, "Other", "Other")
        self.assertEqual(self.send(again), (200, {**answer, "changed": False}))
        read = self.read(note_id)
        self.assertEqual((read["title"], read["text"], read["title_revision"], read["text_revision"]),
                         ("Three authors", "On *value*.\n", 0, 0))
        self.assertEqual(self.send(self.set(note_id, "text", "On price.", 0)), (200, {
            **answer, "field": "text", "server_revision": 1, "changed": True, "value_omitted": True}))
        # The title has its own revision, and can be empty.
        self.acked(self.set(note_id, "title", " ", 0))
        read = self.read(note_id)
        self.assertEqual((read["title"], read["text"], read["title_revision"], read["text_revision"]),
                         ("", "On price.", 1, 1))
        self.acked(self.set(note_id, "text", "On price.", 0), changed=False)

        self.assertEqual(self.send(self.op("DELETE_NOTE", note_id, {})), (200, {**answer, "changed": True}))
        self.acked(self.op("DELETE_NOTE", note_id, {}), changed=False)
        self.assertEqual(self.call("GET", f"/api/notes/{note_id}")[0], 404)
        self.answers(self.set(note_id, "text", "Late", 1), 404, "ENTITY_NOT_FOUND")
        self.assertEqual(self.sql("SELECT 1 FROM derived.free_notes WHERE note_id = %s", (note_id,)), [])
        # A Note created again under the id does not accept a base from before the delete.
        self.acked(self.create(note_id, "Back", "Back"))
        self.answers(self.set(note_id, "text", "Late", 1), 409, "REVISION_CONFLICT")

    def test_a_conflict_of_the_text_reports_sizes_and_never_prose(self) -> None:
        note_id = self.add("Draft", "One")
        self.acked(self.set(note_id, "text", "Two words", 0))
        self.assertEqual(self.send(self.set(note_id, "text", "Três", 0)), (409, {
            "note_id": note_id, "field": "text", "code": "REVISION_CONFLICT", "current_revision": 1,
            "current_bytes": 9, "requested_bytes": 5}))
        self.assertEqual(self.answers(self.set(note_id, "text", "Later", 5), 400, "FUTURE_REVISION")["current_bytes"], 9)
        self.acked(self.set(note_id, "title", "Second", 0))
        conflict = self.answers(self.set(note_id, "title", "Third", 0), 409, "REVISION_CONFLICT")
        self.assertEqual((conflict["current_value"], conflict["requested_value"]), ("Second", "Third"))
        self.assertEqual(self.read(note_id)["text"], "Two words")

    def test_what_an_envelope_may_hold(self) -> None:
        note_id = self.add("Limits")
        self.acked(self.set(note_id, "title", "t" * 240, 0))
        for data in (self.set(note_id, "title", "t" * 241, 1), self.set(note_id, "title", "a\x00b", 1),
                     self.set(note_id, "text", "a\x01b", 0), self.set(note_id, "body", "x", 0),
                     self.create("N-12345678", "", ""), self.create(generate("P"), "", ""),
                     self.op("CREATE_NOTE", generate("N"), {"title": "No text"}),
                     self.op("CREATE_NOTE", generate("N"), {"title": "", "text": ""}, 0),
                     self.op("DELETE_NOTE", note_id, {}, 1)):
            with self.subTest(operation=data["operation"], payload=str(data["payload"])[:40]):
                status, result = self.send(data)
                self.assertEqual((status, result["code"]), (
                    400, "INVALID_BASE_REVISION" if data["base_revision"] is not None
                    and data["operation"] != "SET_NOTE_FIELD" else "INVALID_ENVELOPE"))


class NoteReadTests(NoteTestCase):
    def test_the_list_starts_with_the_note_changed_last(self) -> None:
        first = self.add("First", "x" * 400)
        self.add("Second")
        self.assertEqual(self.titles(), ["Second", "First"])
        self.acked(self.set(first, "text", "y" * 400, 0))
        rows = self.ok("GET", "/api/notes")
        self.assertEqual([(row["title"], len(row["excerpt"])) for row in rows], [("First", 300), ("Second", 0)])

    def test_search_finds_every_word_in_the_title_or_the_text(self) -> None:
        self.add("Reading Marx", "The theory of value.")
        self.add("Value and price", "After Đurić, 100% café.")
        self.add("Letters", "From O’Reilly, www.example.org.")
        for query, found in (("value", ["Value and price", "Reading Marx"]), ("marx VALUE", ["Reading Marx"]),
                             ("djuric cafe", ["Value and price"]), ("Đurić", ["Value and price"]),
                             ("eor", ["Reading Marx"]), ("marx price", []), ("100%", ["Value and price"]), ("!!", []),
                             ("letters", ["Letters"]), ("O'Reilly", ["Letters"]), ("“o’reilly,”", ["Letters"]),
                             ("example.org/", ["Letters"]), ("reillly", [])):
            with self.subTest(query=query):
                self.assertEqual(self.titles(query), found)
        self.assertEqual(self.call("GET", "/api/notes?q=" + "x" * 501)[0], 400)

    def test_an_edit_changes_what_the_search_finds(self) -> None:
        note_id = self.add("Draft", "On rent.")
        self.acked(self.set(note_id, "text", "On wages.", 0))
        self.acked(self.set(note_id, "title", "Plan", 0))
        self.assertEqual([self.titles(query) for query in ("rent", "draft", "wages plan")], [[], [], ["Plan"]])


class NoteMentionTests(NoteTestCase):
    def linking(self, kind: str, record_id: str) -> list[tuple[str, int]]:
        answer = self.ok("GET", f"/api/{kind}/{record_id}/note-mentions")
        return [(note["title"], len(note["occurrences"])) for note in answer["notes"]]

    def test_a_file_a_person_and_a_note_show_the_notes_that_link_to_them(self) -> None:
        capital = works_fixtures.add_work(self.db, self.ctx, self.storage, "Das Kapital")
        marx = people_fixtures.add_person(self.db, self.ctx, "Karl", "Marx")
        plan = self.add("Plan")
        text = f"[[work:{capital}|C]] [[das kapital]] [[person:{marx}]] [[Marx]] [[note:{plan}|Plan]] `[[Marx]]`"
        compare = self.add("Compare", text)
        self.assertEqual(self.linking("works", capital), [("Compare", 2)])
        self.assertEqual(self.linking("persons", marx), [("Compare", 2)])
        self.assertEqual(self.linking("notes", plan), [("Compare", 1)])
        (shown,) = self.ok("GET", f"/api/persons/{marx}/note-mentions")["notes"]
        self.assertEqual(shown["excerpt"], text)
        first = shown["occurrences"][0]
        self.assertEqual((shown["note_id"], text[first["start"]:first["end"]]), (compare, f"[[person:{marx}]]"))
        self.assertTrue(first["snippet"][first["snippet_start"]:].startswith("[[person:"))

        # A name is resolved when it is read: a second record of the name, and a new name, change the answer.
        work_commands.update_metadata(self.db, self.ctx, capital, {"title": "Capital"})
        self.assertEqual(self.linking("works", capital), [("Compare", 1)])
        people_fixtures.add_person(self.db, self.ctx, "Groucho", "Marx")
        self.assertEqual(self.linking("persons", marx), [("Compare", 1)])
        self.acked(self.op("DELETE_NOTE", compare, {}))
        self.assertEqual(self.linking("works", capital), [])

    def test_a_link_to_a_merged_person_reaches_the_one_that_stayed(self) -> None:
        kept = people_fixtures.add_person(self.db, self.ctx, "Karl", "Marx")
        gone = people_fixtures.add_person(self.db, self.ctx, "K.", "Marks")
        self.add("Compare", f"[[person:{gone}]]")
        preview = person_commands.merge_preview(self.db, self.ctx, gone, kept)
        person_commands.merge_persons(self.db, self.ctx, gone, kept, preview["plan_token"],
                                    test_key("POST /api/persons/{person_id}/merge"))
        self.assertEqual(self.linking("persons", kept), [("Compare", 1)])

    def test_a_research_note_links_to_a_note_and_a_note_not_to_itself(self) -> None:
        plan = self.add("Plan")
        self.acked(self.set(plan, "text", f"See [[note:{plan}]].", 0))
        reading = works_fixtures.add_work(self.db, self.ctx, self.storage, "Reading")
        self.acked(self.op("SET_WORK_RESEARCH_NOTE", reading, {"text": f"See [[note:{plan}|Plan]]."}, 0))
        self.run_jobs()
        answer = self.ok("GET", f"/api/notes/{plan}/note-mentions")
        self.assertEqual(([row["work_id"] for row in answer["mentions"]], answer["notes"]), ([reading], []))

    def test_concepts_and_arguments_count_and_list_the_notes_and_stay_while_one_names_them(self) -> None:
        base = argument_commands.create(self.db, self.ctx, name="Base", kind="argument")["id"]
        note_id = self.add("Compare", f"[[concept:Surplus value]] [[concept:surplus  VALUE]] [[argument:{base}|Base]]")
        (concept,) = [row for row in self.ok("GET", "/api/concepts") if row["name"] == "Surplus value"]
        self.assertEqual(concept["mention_count"], 2)
        # A new name keeps the old one as an alias, so the Note goes on naming the Concept.
        concept_commands.update(self.db, self.ctx, concept["id"], name="Mehrwert")
        shown = self.ok("GET", f"/api/concepts/{concept['id']}")
        self.assertEqual((shown["mention_count"], shown["mentions"], [(row["note_id"], len(row["occurrences"]))
                                                                     for row in shown["notes"]]), (2, [], [(note_id, 2)]))
        self.assertEqual([row["mention_count"] for row in self.ok("GET", "/api/arguments")], [1])
        shown = self.ok("GET", f"/api/arguments/{base}")
        self.assertEqual((shown["mention_count"], [row["note_id"] for row in shown["notes"]]), (1, [note_id]))
        self.assertEqual(self.ok("GET", f"/api/arguments/{base}/usage")["mentions"], 1)

        self.answers(self.op("DELETE_CONCEPT", concept["id"], {}), 409, "CONCEPT_IN_USE")
        self.answers(self.op("DELETE_ARGUMENT", base, {}), 409, "ARGUMENT_IN_USE")
        self.acked(self.set(note_id, "text", "", 0))
        self.acked(self.op("DELETE_CONCEPT", concept["id"], {}))
        self.acked(self.op("DELETE_ARGUMENT", base, {}))

    def test_a_project_lists_its_notes(self) -> None:
        project_id, note_id = self.new_project(), self.add("Outline")
        link = self.op("CREATE_PROJECT_LINK", generate("RL"), {
            "project_id": project_id, "question_id": None, "role": "related",
            "target": {"type": "note", "id": note_id}, "locator": "", "note": ""})
        self.acked(link)
        self.acked(dict(link, op_id=str(uuid.uuid4())), changed=False)
        (shown,) = self.detail(project_id)["links"]
        target = shown["target"]
        self.assertEqual((target["type"], target["id"], target["label"]), ("note", note_id, "Outline"))
        (reference,) = self.ok("GET", f"/api/projects/references?type=note&id={note_id}")
        self.assertEqual(reference["project_id"], project_id)
        self.assertEqual(len(self.ok("GET", "/api/projects/graph")["nodes"]), 1)
        self.acked(self.op("DELETE_NOTE", note_id, {}))
        self.assertEqual(self.detail(project_id)["links"], [])

    def test_a_rebuild_writes_the_rows_again(self) -> None:
        plan = self.add("Plan", "On [[concept:Rent]].")
        self.add("Other", f"[[note:{plan}]]")
        rows = "SELECT note_id, title_norm, text_norm, links FROM derived.free_notes ORDER BY note_id"
        before = self.sql(rows)
        self.sql("DELETE FROM derived.free_notes")
        self.assert_a_rebuild_restores(rows, before)

    def assert_a_rebuild_restores(self, rows: str, before: list[dict[str, Any]]) -> None:
        from backend.domain.search import rebuild

        library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, lambda scope: rebuild.enqueue(scope, ["notes"]))
        self.run_jobs()
        self.assertEqual(self.sql(rows), before)


class NoteLibraryTests(NoteTestCase):
    def test_a_library_neither_reads_nor_changes_another_librarys_notes(self) -> None:
        mine = self.add("Mine", "Secret words")
        other = self.other_actor()
        with acting_context.acting_as(other.context):
            theirs = notes_fixtures.add_note(self.db, other.context, "Theirs", f"[[note:{mine}]]")

            def attempt(scope: Any) -> tuple[Any, ...]:
                return (notes.detail(scope, mine), [row["id"] for row in notes.listing(scope)],
                        notes.listing(scope, "secret"), notes.delete(scope, mine),
                        notes.set_field(scope, mine, "text", "Taken", 0)[1]["code"])

            self.assertEqual(library_command(self.db, other.context, Capability.EDIT_LIBRARY, attempt),
                             (None, [theirs], [], False, "ENTITY_NOT_FOUND"))
            with self.assertRaises(notes.ForeignNoteId):
                library_command(self.db, other.context, Capability.EDIT_LIBRARY,
                                lambda scope: notes.create(scope, mine, {"title": "", "text": ""}))
        self.assertEqual(self.read(mine)["text"], "Secret words")
        self.assertEqual(self.ok("GET", f"/api/notes/{mine}/note-mentions")["notes"], [])
        self.add("Beside", f"Local words [[note:{mine}]]")
        self.assertEqual([row["excerpt"] for row in self.ok("GET", f"/api/notes/{mine}/note-mentions")["notes"]],
                         [f"Local words [[note:{mine}]]"])

