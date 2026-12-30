"""Research Projects on PostgreSQL (#315).

Projects, questions and links through the served routes, their refusals,
revisions and Library isolation; links follow their records through delete
and merge. ``test_restore_round_trip`` carries them through a backup.
"""

from __future__ import annotations

import contextvars
import threading
from typing import Any, Callable, Optional
from unittest import mock

from backend.domain.identity.authorization import AccessRefused
from backend.domain.people import person_commands
from backend.domain.people import merge as person_merge
from backend.domain.people.merge import MergeRefused as PersonMergeRefused
from backend.domain.projects import commands as project_commands
from backend.domain.projects import links as project_links
from backend.domain.projects import rules
from backend.domain.request_outcomes import RequestKeyReused
from backend.domain.research import concept_commands, position_commands
from backend.domain.works import work_commands
from backend.domain.works import merge as work_merge
from backend.domain.works.merge import MergeRefused as WorkMergeRefused
from tests import acting_context as facade_context
from tests import people_fixtures, works_fixtures
from tests.pg.test_people_facade import PeopleFacadeTestCase
from tests.request_keys import test_key
from tests.route_calls import call_route

_MISSING_PROJECT = "RP-" + "0" * 32


class ProjectTestCase(PeopleFacadeTestCase):
    def call(self, method: str, target: str, body: Any = None, request_key: Optional[str] = None) -> tuple[int, Any]:
        return call_route(self.library, method, target, body, request_key=request_key)

    def ok(self, method: str, target: str, body: Any = None, status: int = 200) -> Any:
        got, answer = self.call(method, target, body)
        self.assertEqual(got, status, answer)
        return answer

    def project(self, title: str = "Voluntary action", **fields: Any) -> dict[str, Any]:
        return self.ok("POST", "/api/projects", {"title": title, **fields}, 201)

    def question(self, project_id: str, statement: str, **fields: Any) -> dict[str, Any]:
        created = self.ok("POST", f"/api/projects/{project_id}/questions", {"statement": statement, **fields}, 201)
        self.assertEqual(created["statement"], " ".join(statement.split()))
        return created

    def link(self, project_id: str, target_type: str, target_id: str, status: int = 201,
             **fields: Any) -> dict[str, Any]:
        return self.ok("POST", f"/api/projects/{project_id}/links",
                       {"target": {"type": target_type, "id": target_id}, **fields}, status)

    def work(self, title: str) -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title)

    def person(self, first: str, last: str) -> str:
        return people_fixtures.add_person(self.db, self.ctx, first, last)

    def refused(self, status: int, code: str, method: str, target: str, body: Any = None) -> None:
        got, answer = self.call(method, target, body)
        self.assertEqual((got, answer.get("code")), (status, code), answer)


class ProjectCrudTests(ProjectTestCase):
    def test_create_read_edit_and_delete(self) -> None:
        created = self.project("  Voluntary   action ", purpose="What does Aristotle mean?", scope="NE III")
        self.assertRegex(created["id"], r"^RP-[0-9A-F]{32}$")
        self.assertEqual((created["title"], created["purpose"], created["scope"], created["description"],
                          created["state"], created["revision"], created["questions"], created["links"]),
                         ("Voluntary action", "What does Aristotle mean?", "NE III", "", "active", 0, [], []))
        pid = created["id"]
        self.assertEqual(self.ok("GET", f"/api/projects/{pid}"), created)

        edited = self.ok("PATCH", f"/api/projects/{pid}", {"base_revision": 0, "state": "paused",
                                                           "description": "Notes\n\nMore."})
        self.assertEqual((edited["state"], edited["description"], edited["revision"], edited["title"]),
                         ("paused", "Notes\n\nMore.", 1, "Voluntary action"))
        # Nothing differs: no revision moves.
        same = self.ok("PATCH", f"/api/projects/{pid}", {"base_revision": 1, "state": "paused"})
        self.assertEqual(same["revision"], 1)

        catalog = self.ok("GET", "/api/projects")
        self.assertEqual([(p["id"], p["state"], p["question_count"], p["link_count"]) for p in catalog],
                         [(pid, "paused", 0, 0)])
        self.assertEqual(self.ok("DELETE", f"/api/projects/{pid}"), {"status": "deleted"})
        self.assertEqual(self.call("GET", f"/api/projects/{pid}")[0], 404)
        self.assertEqual(self.call("DELETE", f"/api/projects/{pid}")[0], 404)

    def test_catalog_orders_by_title_and_counts_once(self) -> None:
        b = self.project("beta")
        a = self.project("Alpha")
        q = self.question(b["id"], "Why?")
        self.question(b["id"], "Gap", kind="open_problem")
        self.question(b["id"], "Done", state="resolved")
        self.link(b["id"], "question", q["id"], question_id=None)
        rows = self.ok("GET", "/api/projects")
        self.assertEqual([r["id"] for r in rows], [a["id"], b["id"]])
        self.assertEqual({k: rows[1][k] for k in ("question_count", "open_question_count", "open_problem_count",
                                                   "link_count")},
                         {"question_count": 2, "open_question_count": 1, "open_problem_count": 1, "link_count": 1})

    def test_refusals(self) -> None:
        pid = self.project()["id"]
        for body, code in (({"title": "  "}, "invalid_title"), ({"title": "x" * 241}, "invalid_title"),
                           ({"title": "A", "state": "done"}, "invalid_state"),
                           ({"title": "A", "purpose": "bad\x07"}, "invalid_purpose")):
            with self.subTest(body=body):
                self.refused(400, code, "POST", "/api/projects", body)
        self.refused(400, "invalid_request", "POST", "/api/projects", {"title": 3})
        self.refused(400, "invalid_request", "PATCH", f"/api/projects/{pid}", {"title": "x"})
        self.refused(400, "nothing_to_update", "PATCH", f"/api/projects/{pid}", {"base_revision": 0})
        self.refused(404, "not_found", "PATCH", f"/api/projects/{_MISSING_PROJECT}", {"base_revision": 0, "title": "x"})
        self.ok("PATCH", f"/api/projects/{pid}", {"base_revision": 0, "title": "Renamed"})
        self.refused(409, "revision_conflict", "PATCH", f"/api/projects/{pid}", {"base_revision": 0, "title": "Stale"})
        self.assertEqual(self.ok("GET", f"/api/projects/{pid}")["title"], "Renamed")

    def test_a_keyed_create_answers_its_first_create_again(self) -> None:
        key = "8f7c4b0e-0f2a-4b7e-9a51-3c1c4f4b9a11"
        status, first = self.call("POST", "/api/projects", {"title": "Once"}, request_key=key)
        self.assertEqual(status, 201)
        status, again = self.call("POST", "/api/projects", {"title": "Once"}, request_key=key)
        self.assertEqual((status, again), (200, first))
        self.assertEqual(self.count("research_projects"), 1)
        with self.assertRaises(RequestKeyReused):
            self.call("POST", "/api/projects", {"title": "Other"}, request_key=key)


class QuestionTests(ProjectTestCase):
    def test_questions_subquestions_states_and_order(self) -> None:
        pid = self.project()["id"]
        q1 = self.question(pid, "What does voluntary mean?")
        q11 = self.question(pid, "How does ignorance bear on it?", parent_question_id=q1["id"])
        gap = self.question(pid, "No study compares the two translations.", kind="open_problem")
        self.assertEqual((q1["order_index"], q11["order_index"], gap["order_index"]), (0, 1, 2))
        self.assertEqual((q11["parent_question_id"], q11["state"], gap["kind"]), (q1["id"], "open", "open_problem"))

        detail = self.ok("PATCH", f"/api/projects/{pid}/questions/{q1['id']}",
                         {"base_revision": 0, "state": "resolved", "resolution": "See Broadie, ch. 3."})
        resolved = next(q for q in detail["questions"] if q["id"] == q1["id"])
        self.assertEqual((resolved["state"], resolved["resolution"], resolved["revision"]),
                         ("resolved", "See Broadie, ch. 3.", 1))
        self.refused(409, "revision_conflict", "PATCH", f"/api/projects/{pid}/questions/{q1['id']}",
                     {"base_revision": 0, "state": "deferred"})

        top = {"parent_question_id": None}
        move = {**top, "question_ids": [gap["id"], q1["id"]], "base_question_ids": [q1["id"], gap["id"]]}
        detail = self.ok("PUT", f"/api/projects/{pid}/questions/order", move)
        self.assertEqual([q["id"] for q in detail["questions"]], [gap["id"], q11["id"], q1["id"]])
        self.assertEqual(self.ok("PUT", f"/api/projects/{pid}/questions/order", move), detail)
        self.refused(409, "order_changed", "PUT", f"/api/projects/{pid}/questions/order",
                     {**top, "question_ids": [q1["id"], gap["id"]], "base_question_ids": [q1["id"], gap["id"]]})
        self.refused(400, "invalid_order", "PUT", f"/api/projects/{pid}/questions/order",
                     {**top, "question_ids": [gap["id"]], "base_question_ids": [gap["id"], q1["id"]]})
        self.refused(400, "invalid_order", "PUT", f"/api/projects/{pid}/questions/order",
                     {**top, "question_ids": [gap["id"], gap["id"]], "base_question_ids": [gap["id"], q1["id"]]})
        q12 = self.question(pid, "Does force excuse?", parent_question_id=q1["id"])
        children = {"parent_question_id": q1["id"], "question_ids": [q12["id"], q11["id"]],
                    "base_question_ids": [q11["id"], q12["id"]]}
        detail = self.ok("PUT", f"/api/projects/{pid}/questions/order", children)
        self.assertEqual([q["id"] for q in detail["questions"]], [gap["id"], q12["id"], q1["id"], q11["id"]])

        # Moving to the top level, and refusing a cycle.
        detail = self.ok("PATCH", f"/api/projects/{pid}/questions/{q11['id']}",
                         {"base_revision": 0, "parent_question_id": None})
        self.assertIsNone(next(q for q in detail["questions"] if q["id"] == q11["id"])["parent_question_id"])
        self.ok("PATCH", f"/api/projects/{pid}/questions/{q11['id']}", {"base_revision": 1, "parent_question_id": q1["id"]})
        self.refused(409, "parent_cycle", "PATCH", f"/api/projects/{pid}/questions/{q1['id']}",
                     {"base_revision": 1, "parent_question_id": q11["id"]})
        self.refused(409, "parent_cycle", "PATCH", f"/api/projects/{pid}/questions/{q1['id']}",
                     {"base_revision": 1, "parent_question_id": q1["id"]})

    def test_a_reorder_from_a_list_that_changed_elsewhere_is_refused(self) -> None:
        pid = self.project()["id"]
        a, b, c = (self.question(pid, name)["id"] for name in ("A", "B", "C"))
        problem = self.question(pid, "Gap", kind="open_problem")["id"]
        questions = {"kind": "question"}
        detail = self.ok("PUT", f"/api/projects/{pid}/questions/order",
                         {**questions, "question_ids": [a, c, b], "base_question_ids": [a, b, c]})
        self.assertEqual([q["id"] for q in detail["questions"]], [a, c, b, problem])
        shown = [a, c, b]
        self.question(pid, "D")
        self.refused(409, "order_changed", "PUT", f"/api/projects/{pid}/questions/order",
                     {**questions, "question_ids": [c, a, b], "base_question_ids": shown})
        self.question(pid, "Another gap", kind="open_problem")
        self.ok("PUT", f"/api/projects/{pid}/questions/order",
                {**questions, "question_ids": [c, a, b, *self.top_ids(pid, "question")[3:]],
                 "base_question_ids": self.top_ids(pid, "question")})
        before = self.top_ids(pid, "question")
        self.ok("PATCH", f"/api/projects/{pid}/questions/{a}", {"base_revision": 0, "parent_question_id": problem})
        self.refused(409, "order_changed", "PUT", f"/api/projects/{pid}/questions/order",
                     {**questions, "question_ids": list(reversed(before)), "base_question_ids": before})
        self.refused(400, "invalid_kind", "PUT", f"/api/projects/{pid}/questions/order",
                     {"kind": "hypothesis", "question_ids": [], "base_question_ids": []})

    def top_ids(self, project_id: str, kind: str) -> list[str]:
        return [q["id"] for q in self.ok("GET", f"/api/projects/{project_id}")["questions"]
                if q["parent_question_id"] is None and q["kind"] == kind]

    def test_a_parent_must_be_in_the_same_project(self) -> None:
        a, b = self.project("A")["id"], self.project("B")["id"]
        qa = self.question(a, "In A")
        self.refused(400, "parent_not_found", "POST", f"/api/projects/{b}/questions",
                     {"statement": "In B", "parent_question_id": qa["id"]})
        self.refused(404, "question_not_found", "PATCH", f"/api/projects/{b}/questions/{qa['id']}",
                     {"base_revision": 0, "state": "resolved"})

    def test_deleting_a_question_deletes_its_subquestions_and_their_links(self) -> None:
        pid = self.project()["id"]
        parent = self.question(pid, "Parent")
        child = self.question(pid, "Child", parent_question_id=parent["id"])
        other = self.project("Other")["id"]
        oq = self.question(other, "Elsewhere")
        self.link(pid, "concept", concept_commands.create(self.db, self.ctx, "Akrasia")["id"],
                  question_id=child["id"], role="supports")
        self.link(other, "question", child["id"], question_id=oq["id"])
        detail = self.ok("DELETE", f"/api/projects/{pid}/questions/{parent['id']}")
        self.assertEqual((detail["questions"], detail["links"]), ([], []))
        self.assertEqual(self.ok("GET", f"/api/projects/{other}")["links"], [])
        self.assertEqual(self.call("DELETE", f"/api/projects/{pid}/questions/{parent['id']}")[0], 404)

    def test_a_project_holds_a_bounded_number_of_questions(self) -> None:
        pid = self.project()["id"]
        self.question(pid, "First")
        self.addCleanup(setattr, rules, "QUESTIONS_MAX", rules.QUESTIONS_MAX)
        rules.QUESTIONS_MAX = 1
        self.refused(409, "too_many_questions", "POST", f"/api/projects/{pid}/questions", {"statement": "Second"})
        self.question(self.project("Other")["id"], "Elsewhere")
        self.assertEqual([q["statement"] for q in self.ok("GET", f"/api/projects/{pid}")["questions"]], ["First"])

    def test_question_refusals(self) -> None:
        pid = self.project()["id"]
        for body, code in (({"statement": ""}, "invalid_statement"),
                           ({"statement": "Q", "kind": "hypothesis"}, "invalid_kind"),
                           ({"statement": "Q", "state": "answered"}, "invalid_state")):
            with self.subTest(body=body):
                self.refused(400, code, "POST", f"/api/projects/{pid}/questions", body)
        self.refused(404, "not_found", "POST", f"/api/projects/{_MISSING_PROJECT}/questions", {"statement": "Q"})


class LinkTests(ProjectTestCase):
    def test_links_to_every_record_type_with_labels(self) -> None:
        pid = self.project()["id"]
        q = self.question(pid, "Is the gap real?", kind="open_problem")
        other = self.question(self.project("Other")["id"], "Related elsewhere")
        work = self.work("Nicomachean Ethics")
        person = self.person("Sarah", "Broadie")
        concept = concept_commands.create(self.db, self.ctx, "Voluntariness")["id"]
        position = position_commands.create(self.db, self.ctx, "Ignorance excuses")["id"]
        from backend.domain.research import argument_commands
        argument = argument_commands.create(self.db, self.ctx, name="From mixed acts", kind="stance")["id"]

        self.link(pid, "work", work)
        self.link(pid, "person", person)
        self.link(pid, "concept", concept)
        self.link(pid, "position", position, question_id=q["id"], role="supports", note="My reading.")
        self.link(pid, "argument", argument, question_id=q["id"], role="contrary")
        self.link(pid, "work", work, question_id=q["id"], role="supports", locator=" 1110a  1-4 ")
        detail = self.link(pid, "question", other["id"], question_id=q["id"])
        got = [(l["question_id"] is not None, l["role"], l["target"]["type"], l["target"]["label"], l["locator"])
               for l in detail["links"]]
        self.assertEqual(got, [
            (False, "related", "work", "Nicomachean Ethics", ""),
            (False, "related", "person", "Sarah Broadie", ""),
            (False, "related", "concept", "Voluntariness", ""),
            (True, "supports", "position", "Ignorance excuses", ""),
            (True, "contrary", "argument", "From mixed acts", ""),
            (True, "supports", "work", "Nicomachean Ethics", "1110a 1-4"),
            (True, "related", "question", "Related elsewhere", ""),
        ])
        self.assertEqual(detail["links"][3]["note"], "My reading.")
        self.assertEqual(detail["links"][4]["target"]["kind"], "stance")
        self.assertEqual(detail["links"][6]["target"]["project_title"], "Other")

        refs = self.ok("GET", f"/api/projects/references?type=work&id={work}")
        self.assertEqual([(r["project_id"], r["question_id"], r["role"]) for r in refs],
                         [(pid, None, "related"), (pid, q["id"], "supports")])
        self.assertEqual(self.ok("GET", f"/api/projects/references?type=concept&id={position}"), [])
        self.assertEqual(self.call("GET", "/api/projects/references?type=tag&id=x")[0], 400)

        layer = self.ok("GET", "/api/projects/graph")
        self.assertEqual(layer["meta"], {"node_count": len(layer["nodes"]), "edge_count": len(layer["edges"])})
        self.assertEqual([(n["type"], n["label"]) for n in layer["nodes"]], [
            ("argument", "From mixed acts"), ("concept", "Voluntariness"), ("person", "Sarah Broadie"),
            ("position", "Ignorance excuses"), ("project", "Other"), ("project", "Voluntary action"),
            ("work", "Nicomachean Ethics")])
        by_id = {n["id"]: n for n in layer["nodes"]}
        self.assertEqual(by_id[f"project:{pid}"], {
            "id": f"project:{pid}", "record_id": pid, "type": "project", "label": "Voluntary action",
            "route": f"#/projects/{pid}", "state": "active"})
        self.assertEqual(by_id[f"argument:{argument}"]["kind"], "stance")
        self.assertEqual(by_id[f"work:{work}"]["route"], f"#/works/{work}")
        self.assertEqual({(e["target"], tuple(e["roles"]), e["count"]) for e in layer["edges"]}, {
            (f"work:{work}", ("related", "supports"), 2), (f"person:{person}", ("related",), 1),
            (f"concept:{concept}", ("related",), 1), (f"position:{position}", ("supports",), 1),
            (f"argument:{argument}", ("contrary",), 1)})
        self.assertTrue(all(e["source"] == f"project:{pid}" and e["type"] == "project_link" and
                            e["id"] == f"project_link:{e['source']}>{e['target']}" for e in layer["edges"]))

    def test_an_add_is_idempotent_and_links_are_edited_and_removed(self) -> None:
        pid = self.project()["id"]
        q = self.question(pid, "Q")
        work = self.work("Source")
        first = self.link(pid, "work", work, question_id=q["id"], role="supports")
        again = self.link(pid, "work", work, 200, question_id=q["id"], role="supports")
        self.assertEqual(again, first)
        self.refused(409, "duplicate_link", "POST", f"/api/projects/{pid}/links",
                     {"target": {"type": "work", "id": work}, "question_id": q["id"], "role": "supports",
                      "note": "Another reading."})
        link_id = first["links"][0]["id"]
        edited = self.ok("PATCH", f"/api/projects/{pid}/links/{link_id}",
                         {"base_revision": 0, "role": "contrary", "note": "Reads against it.", "locator": "p. 4"})
        self.assertEqual({k: edited["links"][0][k] for k in ("role", "note", "locator", "revision")},
                         {"role": "contrary", "note": "Reads against it.", "locator": "p. 4", "revision": 1})
        self.refused(409, "revision_conflict", "PATCH", f"/api/projects/{pid}/links/{link_id}",
                     {"base_revision": 0, "note": "Stale."})
        self.link(pid, "work", work, question_id=q["id"], role="supports")
        self.refused(409, "duplicate_link", "PATCH", f"/api/projects/{pid}/links/{link_id}",
                     {"base_revision": 1, "role": "supports", "locator": ""})
        after = self.ok("DELETE", f"/api/projects/{pid}/links/{link_id}")
        self.assertEqual([l["role"] for l in after["links"]], ["supports"])
        self.assertEqual(self.ok("DELETE", f"/api/projects/{pid}/links/{link_id}")["links"], after["links"])
        self.assertEqual(works_fixtures.summaries_by_ids(self.db, self.ctx, self.storage, [work])[0]["id"], work)

    def test_a_project_holds_a_bounded_number_of_links(self) -> None:
        pid = self.project()["id"]
        first, second = self.work("First"), self.work("Second")
        stored = self.link(pid, "work", first)
        self.addCleanup(setattr, rules, "LINKS_MAX", rules.LINKS_MAX)
        rules.LINKS_MAX = 1
        self.refused(409, "too_many_links", "POST", f"/api/projects/{pid}/links",
                     {"target": {"type": "work", "id": second}})
        self.assertEqual(self.link(pid, "work", first, 200), stored)
        self.assertEqual([l["target"]["id"] for l in self.ok("GET", f"/api/projects/{pid}")["links"]], [first])

    def test_link_refusals(self) -> None:
        pid = self.project()["id"]
        q = self.question(pid, "Q")
        concept = concept_commands.create(self.db, self.ctx, "C")["id"]
        cases = (
            ({"target": {"type": "concept", "id": concept}, "role": "supports"}, 400, "invalid_role"),
            ({"target": {"type": "concept", "id": concept}, "locator": "p. 1", "question_id": q["id"]},
             400, "invalid_locator"),
            ({"target": {"type": "tag", "id": "T-1"}}, 400, "invalid_target"),
            ({"target": {"type": "question", "id": q["id"]}, "question_id": q["id"]}, 400, "invalid_target"),
            ({"target": {"type": "concept", "id": "C-" + "0" * 32}}, 404, "target_not_found"),
            ({"target": {"type": "concept", "id": concept}, "question_id": "RQ-" + "0" * 32},
             404, "question_not_found"),
            ({"target": {"type": "concept", "id": concept}, "role": "maybe", "question_id": q["id"]},
             400, "invalid_role"),
        )
        for body, status, code in cases:
            with self.subTest(body=body):
                self.refused(status, code, "POST", f"/api/projects/{pid}/links", body)
        link = self.ok("POST", f"/api/projects/{pid}/links", {"target": {"type": "concept", "id": concept}},
                       201)["links"][0]
        self.refused(400, "invalid_role", "PATCH", f"/api/projects/{pid}/links/{link['id']}",
                     {"role": "supports", "base_revision": link["revision"]})
        self.refused(404, "link_not_found", "PATCH", f"/api/projects/{pid}/links/RL-{'0' * 32}",
                     {"base_revision": 0, "note": "x"})

    def test_a_link_follows_its_record_when_the_record_is_deleted(self) -> None:
        pid = self.project()["id"]
        work = self.work("Gone")
        concept = concept_commands.create(self.db, self.ctx, "Gone too")["id"]
        position = position_commands.create(self.db, self.ctx, "Also gone")["id"]
        self.link(pid, "work", work)
        self.link(pid, "concept", concept)
        self.link(pid, "position", position)
        work_commands.delete(self.db, self.ctx, work)
        concept_commands.delete(self.db, self.ctx, concept)
        position_commands.delete(self.db, self.ctx, position)
        self.assertEqual(self.ok("GET", f"/api/projects/{pid}")["links"], [])

    def test_deleting_a_project_never_deletes_a_record(self) -> None:
        pid = self.project()["id"]
        work = self.work("Kept")
        self.link(pid, "work", work)
        self.ok("DELETE", f"/api/projects/{pid}")
        self.assertEqual((self.count("research_project_links"), self.count("works")), (0, 1))


    def race_add(self, note: str) -> tuple[str, str, int, Any]:
        """Add a Work link with ``note`` from a snapshot taken before an equal link with "Mine." commits.

        Answers the Project, the Work, the racing add's attempts and its outcome.
        """
        pid = self.project()["id"]
        work = self.work("Raced")
        snapshot_taken, added = threading.Event(), threading.Event()
        attempts: list[int] = []
        outcome: list[Any] = []
        lock = project_links.projects.lock

        def paused(*args: Any, **kwargs: Any) -> Any:
            if threading.current_thread() is thread:
                attempts.append(len(attempts))
                if len(attempts) == 1:
                    snapshot_taken.set()
                    added.wait(30)
            return lock(*args, **kwargs)

        def add() -> None:
            try:
                outcome.append(project_commands.add_link(
                    self.db, self.ctx, pid, {"target": {"type": "work", "id": work}, "note": note}))
            except BaseException as error:  # noqa: BLE001 - reported by the test thread
                outcome.append(error)

        with mock.patch.object(project_links.projects, "lock", paused):
            thread = threading.Thread(target=contextvars.copy_context().run, args=(add,))
            thread.start()
            try:
                self.assertTrue(snapshot_taken.wait(30), outcome)
                project_commands.add_link(self.db, self.ctx, pid, {"target": {"type": "work", "id": work},
                                                                    "note": "Mine."})
            finally:
                added.set()
                thread.join(60)
        (result,) = outcome
        return pid, work, len(attempts), result

    def test_an_add_that_races_the_same_link_reads_the_stored_one(self) -> None:
        _, work, attempts, (created, detail) = self.race_add("Mine.")
        self.assertEqual(attempts, 2, "the racing add must fail with 40001 and be retried")
        self.assertFalse(created)
        self.assertEqual([(l["target"]["id"], l["note"]) for l in detail["links"]], [(work, "Mine.")])

    def test_an_add_that_races_the_same_link_with_another_note_is_refused(self) -> None:
        _, _, attempts, refused = self.race_add("Theirs.")
        self.assertEqual(attempts, 2, "the racing add must fail with 40001 and be retried")
        self.assertIsInstance(refused, rules.ProjectError)
        self.assertEqual(refused.code, "duplicate_link")


class MergeTests(ProjectTestCase):
    def test_a_work_merge_moves_the_links_and_collapses_equal_ones(self) -> None:
        pid = self.project()["id"]
        q = self.question(pid, "Q")
        source, target = self.work("Source"), self.work("Target")
        self.link(pid, "work", source, question_id=q["id"], role="supports", note="From the copy.")
        self.link(pid, "work", target, question_id=q["id"], role="supports", note="From the edition.")
        self.link(pid, "work", source)
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))
        links = self.ok("GET", f"/api/projects/{pid}")["links"]
        self.assertEqual([(l["target"]["id"], l["role"], l["note"]) for l in links], [
            (target, "supports", "From the edition.\n\n---\n\nFrom the copy."),
            (target, "related", ""),
        ])

    def test_a_merge_that_would_join_notes_past_the_limit_is_refused(self) -> None:
        pid = self.project()["id"]
        source, target = self.work("Source"), self.work("Target")
        self.link(pid, "work", source, note="s" * 10)
        self.link(pid, "work", target, note="t" * rules.LINK_NOTE_MAX)
        ids = {l["target"]["id"]: l["id"] for l in self.ok("GET", f"/api/projects/{pid}")["links"]}
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        with self.assertRaises(WorkMergeRefused) as refused:
            work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                      {name: "target" for name in preview["choices"]},
                                      test_key("POST /api/works/{work_id}/merge"))
        self.assertEqual(refused.exception.result, {
            "code": "MERGE_LINK_NOTE_TOO_LONG", "work_id": source, "target_work_id": target,
            "project_id": pid, "link_ids": [ids[source], ids[target]]})
        notes = sorted((l["target"]["id"], len(l["note"])) for l in self.ok("GET", f"/api/projects/{pid}")["links"])
        self.assertEqual(notes, sorted([(source, 10), (target, rules.LINK_NOTE_MAX)]))

        people = self.person("A.", "Smith"), self.person("Adam", "Smith")
        self.link(pid, "person", people[0], note="a" * 10)
        self.link(pid, "person", people[1], note="b" * rules.LINK_NOTE_MAX)
        ids = {l["target"]["id"]: l["id"] for l in self.ok("GET", f"/api/projects/{pid}")["links"]}
        preview = person_commands.merge_preview(self.db, self.ctx, *people)
        with self.assertRaises(PersonMergeRefused) as refused_person:
            person_commands.merge_persons(self.db, self.ctx, *people, preview["plan_token"],
                                          test_key("POST /api/persons/{person_id}/merge"))
        self.assertEqual(refused_person.exception.result, {
            "code": "MERGE_LINK_NOTE_TOO_LONG", "person_id": people[0], "target_person_id": people[1],
            "project_id": pid, "link_ids": [ids[people[0]], ids[people[1]]]})

    def test_a_link_added_after_the_preview_changes_the_plan(self) -> None:
        pid = self.project()["id"]
        source, target = self.work("Source"), self.work("Target")
        token = work_commands.merge_preview(self.db, self.ctx, source, target)["plan_token"]
        self.link(pid, "work", source)
        self.assertNotEqual(work_commands.merge_preview(self.db, self.ctx, source, target)["plan_token"], token)

    def test_a_person_merge_moves_the_links(self) -> None:
        pid = self.project()["id"]
        source, target = self.person("A.", "Smith"), self.person("Adam", "Smith")
        self.link(pid, "person", source)
        preview = person_commands.merge_preview(self.db, self.ctx, source, target)
        person_commands.merge_persons(self.db, self.ctx, source, target, preview["plan_token"],
                                      test_key("POST /api/persons/{person_id}/merge"))
        self.assertEqual([l["target"]["id"] for l in self.ok("GET", f"/api/projects/{pid}")["links"]], [target])


    def rekey_during_merge(self, target_type: str, source: str, target: str, merge_module: Any, step: str,
                           confirm_merge: Callable[[], Callable[[], Any]]) -> tuple[str, list[BaseException]]:
        """Rekeys a target link into a twin of a source link after the merge command took its snapshot.

        Answers the Project and what the merge raised.
        """
        pid = self.project()["id"]
        q = self.question(pid, "Q")
        self.link(pid, target_type, source, question_id=q["id"], role="supports", note="From the copy.")
        detail = self.link(pid, target_type, target, question_id=q["id"], role="contrary", note="From the edition.")
        edited_id = next(l["id"] for l in detail["links"] if l["target"]["id"] == target)
        run_merge = confirm_merge()
        snapshot_taken, edited = threading.Event(), threading.Event()
        attempts: list[int] = []
        merge_step = getattr(merge_module, step)

        def paused(*args: Any, **kwargs: Any) -> Any:
            attempts.append(len(attempts))
            if len(attempts) == 1:
                snapshot_taken.set()
                edited.wait(30)
            return merge_step(*args, **kwargs)

        failure: list[BaseException] = []

        def merge() -> None:
            try:
                run_merge()
            except BaseException as error:  # noqa: BLE001 - reported by the test thread
                failure.append(error)

        with mock.patch.object(merge_module, step, paused):
            thread = threading.Thread(target=contextvars.copy_context().run, args=(merge,))
            thread.start()
            try:
                self.assertTrue(snapshot_taken.wait(30), failure)
                project_commands.update_link(self.db, self.ctx, pid, edited_id, 0, {"role": "supports"})
            finally:
                edited.set()
                thread.join(60)
        self.assertEqual(len(attempts), 2, "the first attempt must fail with 40001 and be retried")
        return pid, failure

    def test_a_work_merge_refuses_when_a_link_edit_makes_a_twin_after_its_snapshot(self) -> None:
        source, target = self.work("Source"), self.work("Target")

        def merge() -> Any:
            preview = work_commands.merge_preview(self.db, self.ctx, source, target)
            return lambda: work_commands.merge_works(
                self.db, self.ctx, source, target, preview["plan_token"], {name: "target" for name in preview["choices"]},
                test_key("POST /api/works/{work_id}/merge"))

        pid, failure = self.rekey_during_merge("work", source, target, work_merge, "merge", merge)
        self.assertEqual([type(e) for e in failure], [WorkMergeRefused])
        self.assertEqual(failure[0].result["code"], "MERGE_PLAN_CHANGED")  # type: ignore[attr-defined]
        links = self.ok("GET", f"/api/projects/{pid}")["links"]
        self.assertEqual(sorted((l["target"]["id"], l["role"], l["note"]) for l in links),
                         sorted([(source, "supports", "From the copy."), (target, "supports", "From the edition.")]))

    def test_a_person_merge_refuses_when_a_link_edit_makes_a_twin_after_its_snapshot(self) -> None:
        source, target = self.person("A.", "Smith"), self.person("Adam", "Smith")

        def merge() -> Any:
            preview = person_commands.merge_preview(self.db, self.ctx, source, target)
            return lambda: person_commands.merge_persons(
                self.db, self.ctx, source, target, preview["plan_token"], test_key("POST /api/persons/{person_id}/merge"))

        pid, failure = self.rekey_during_merge("person", source, target, person_merge, "apply", merge)
        self.assertEqual([type(e) for e in failure], [PersonMergeRefused])
        self.assertEqual(failure[0].result["code"], "MERGE_PLAN_CHANGED")  # type: ignore[attr-defined]
        links = self.ok("GET", f"/api/projects/{pid}")["links"]
        self.assertEqual(sorted((l["target"]["id"], l["role"], l["note"]) for l in links),
                         sorted([(source, "supports", "From the copy."), (target, "supports", "From the edition.")]))

    def test_an_edit_of_the_kept_link_after_the_preview_changes_the_plan(self) -> None:
        pid = self.project()["id"]
        q = self.question(pid, "Q")
        for kind, source, target, preview in (
                ("work", self.work("Source"), self.work("Target"), work_commands.merge_preview),
                ("person", self.person("A.", "Smith"), self.person("Adam", "Smith"), person_commands.merge_preview)):
            with self.subTest(kind=kind):
                self.link(pid, kind, source, question_id=q["id"], role="supports", note="Copy.")
                detail = self.link(pid, kind, target, question_id=q["id"], role="supports", note="Edition.")
                kept = next(l for l in detail["links"] if l["target"]["id"] == target)
                token = preview(self.db, self.ctx, source, target)["plan_token"]
                self.ok("PATCH", f"/api/projects/{pid}/links/{kept['id']}", {"base_revision": 0, "note": "Revised."})
                self.assertNotEqual(preview(self.db, self.ctx, source, target)["plan_token"], token)

    def test_a_merge_advances_the_revision_of_the_links_it_changes(self) -> None:
        pid = self.project()["id"]
        q = self.question(pid, "Q")
        source, target = self.work("Source"), self.work("Target")
        self.link(pid, "work", source, question_id=q["id"], role="supports", note="Copy.")
        self.link(pid, "work", target, question_id=q["id"], role="supports", note="Edition.")
        self.link(pid, "work", source)
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))
        links = self.ok("GET", f"/api/projects/{pid}")["links"]
        self.assertEqual([(l["role"], l["revision"]) for l in links], [("supports", 1), ("related", 1)])


class IsolationTests(ProjectTestCase):
    def test_another_library_sees_and_changes_nothing(self) -> None:
        pid = self.project()["id"]
        qid = self.question(pid, "Mine")["id"]
        work = self.work("Mine")
        lid = self.link(pid, "work", work, question_id=qid, role="supports", note="Mine.")["links"][0]["id"]
        before = self.ok("GET", f"/api/projects/{pid}")
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            self.assertEqual(self.ok("GET", "/api/projects"), [])
            self.assertEqual(self.call("GET", f"/api/projects/{pid}")[0], 404)
            self.assertEqual(self.call("PATCH", f"/api/projects/{pid}", {"base_revision": 0, "title": "X"})[0], 404)
            self.assertEqual(self.call("PATCH", f"/api/projects/{pid}",
                                       {"base_revision": 0, "color": "olive", "symbol": "atom"})[0], 404)
            self.assertEqual(self.call("DELETE", f"/api/projects/{pid}")[0], 404)
            self.assertEqual(self.call("POST", f"/api/projects/{pid}/questions", {"statement": "X"})[0], 404)
            self.assertEqual(self.call("DELETE", f"/api/projects/{pid}/questions/{qid}")[0], 404)
            self.assertEqual(self.call("PATCH", f"/api/projects/{pid}/questions/{qid}",
                                       {"base_revision": 0, "statement": "X"})[0], 404)
            self.assertEqual(self.call("PUT", f"/api/projects/{pid}/questions/order",
                                       {"question_ids": [qid], "base_question_ids": [qid]})[0], 404)
            self.assertEqual(self.call("POST", f"/api/projects/{pid}/links",
                                       {"target": {"type": "concept", "id": "C-" + "0" * 32}})[0], 404)
            self.assertEqual(self.call("PATCH", f"/api/projects/{pid}/links/{lid}",
                                       {"base_revision": 0, "note": "X"})[0], 404)
            self.assertEqual(self.call("DELETE", f"/api/projects/{pid}/links/{lid}")[0], 404)
            self.assertEqual(self.ok("GET", f"/api/projects/references?type=work&id={work}"), [])
            theirs = self.project("Theirs")["id"]
            self.refused(404, "target_not_found", "POST", f"/api/projects/{theirs}/links",
                         {"target": {"type": "work", "id": work}})
            self.refused(404, "target_not_found", "POST", f"/api/projects/{theirs}/links",
                         {"target": {"type": "question", "id": qid}})
        self.assertEqual([p["id"] for p in self.ok("GET", "/api/projects")], [pid])
        self.assertEqual(self.ok("GET", f"/api/projects/{pid}"), before)

    def test_a_reader_reads_and_cannot_write(self) -> None:
        pid = self.project()["id"]
        reader = self.reader_context()
        self.assertEqual(project_commands.detail(self.db, reader, pid)["id"], pid)  # type: ignore[index]
        with self.assertRaises(AccessRefused):
            project_commands.update(self.db, reader, pid, 0, {"title": "No"})
        with self.assertRaises(AccessRefused):
            project_commands.create(self.db, reader, {"title": "No"}, test_key("POST /api/projects"))
