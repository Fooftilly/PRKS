"""The Research Project sync operations on PostgreSQL (#315).

What each operation answers, that a sync edit and an HTTP edit share one
revision, dependent operations of one device, exact replay, moves from two
devices, operations that arrive after a delete or a merge, and what an
envelope may hold.
"""

from __future__ import annotations

import uuid
from typing import Any, Optional

from backend.domain.entity_ids import generate
from backend.domain.projects import sync_rules
from backend.domain.works import work_commands
from backend.sync import envelope as envelope_rules
from tests.pg.sync_ledger_cases import link_payload, project_payload, question_payload
from tests.pg.test_projects import ProjectTestCase
from tests.pg.test_works_sync import SyncTestCase
from tests.request_keys import test_key


class ProjectSyncTestCase(SyncTestCase, ProjectTestCase):  # pyright: ignore[reportIncompatibleMethodOverride]  # MRO picks the first base
    def op(self, operation: str, entity_id: str, payload: dict[str, Any], base: Optional[int] = None,
           **changes: Any) -> dict[str, Any]:
        return self.envelope(operation, entity_id, payload, base,
                             entity_type=envelope_rules._ENTITY_TYPES[operation], **changes)

    def acked(self, data: dict[str, Any], changed: bool = True) -> dict[str, Any]:
        status, result = self.send(data)
        self.assertEqual((status, result["code"], result["changed"]), (200, "ACKNOWLEDGED", changed), result)
        return result

    def answers(self, data: dict[str, Any], status: int, code: str) -> dict[str, Any]:
        got, result = self.send(data)
        self.assertEqual((got, result["code"]), (status, code), result)
        return result

    def new_project(self, **fields: Any) -> str:
        project_id = generate("RP")
        self.acked(self.op("CREATE_PROJECT", project_id, {**project_payload(), **fields}))
        return project_id

    def new_question(self, project_id: str, parent_id: Optional[str] = None, **fields: Any) -> str:
        question_id = generate("RQ")
        self.acked(self.op("CREATE_PROJECT_QUESTION", question_id,
                           {**question_payload(project_id, parent_id), **fields}))
        return question_id

    def new_link(self, project_id: str, work_id: str, question_id: Optional[str] = None, **fields: Any) -> str:
        link_id = generate("RL")
        self.acked(self.op("CREATE_PROJECT_LINK", link_id, {**link_payload(project_id, work_id, question_id),
                                                            **fields}))
        return link_id

    def detail(self, project_id: str) -> dict[str, Any]:
        return self.ok("GET", f"/api/projects/{project_id}")

    def order(self, project_id: str) -> list[str]:
        return [question["id"] for question in self.detail(project_id)["questions"]]

    def set_question(self, project_id: str, question_id: str, fields: dict[str, Any], base: int) -> dict[str, Any]:
        return self.op("SET_PROJECT_QUESTION_FIELDS", question_id, {"project_id": project_id, "fields": fields},
                       base)

    def move(self, project_id: str, question_id: str, after: Optional[str],
             kind: Optional[str] = None) -> dict[str, Any]:
        return self.op("MOVE_PROJECT_QUESTION", question_id,
                       {"project_id": project_id, "after_question_id": after, "kind": kind})


class AnswerTests(ProjectSyncTestCase):
    def test_project_create_edit_and_delete(self) -> None:
        project_id = generate("RP")
        create = self.op("CREATE_PROJECT", project_id, {**project_payload(), "title": "  Voluntary   action "})
        self.assertEqual(self.send(create),
                         (200, {"project_id": project_id, "code": "ACKNOWLEDGED", "changed": True}))
        again = dict(create, op_id=str(uuid.uuid4()))
        self.assertEqual(self.send(again),
                         (200, {"project_id": project_id, "code": "ACKNOWLEDGED", "changed": False}))
        stored = self.detail(project_id)
        self.assertEqual((stored["title"], stored["state"], stored["revision"]), ("Voluntary action", "active", 0))

        edit = self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"state": "paused", "purpose": "Why?"}}, 0)
        self.assertEqual(self.send(edit), (200, {"project_id": project_id, "code": "ACKNOWLEDGED", "changed": True,
                                                 "server_revision": 1}))
        stored = self.detail(project_id)
        self.assertEqual((stored["state"], stored["purpose"], stored["revision"]), ("paused", "Why?", 1))

        delete = self.op("DELETE_PROJECT", project_id, {})
        self.assertEqual(self.send(delete), (200, {"project_id": project_id, "code": "ACKNOWLEDGED", "changed": True}))
        self.acked(dict(delete, op_id=str(uuid.uuid4())), changed=False)
        self.assertEqual(self.send(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"state": "active"}}, 1)),
                         (404, {"project_id": project_id, "code": "ENTITY_NOT_FOUND"}))

    def test_a_stale_edit_converges_or_conflicts_and_a_future_base_is_refused(self) -> None:
        project_id = self.new_project()
        self.acked(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"purpose": "First"}}, 0))
        same = self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"purpose": "First"}}, 0)
        self.assertEqual(self.send(same), (200, {"project_id": project_id, "code": "ACKNOWLEDGED", "changed": False,
                                                 "server_revision": 1}))
        late = self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"purpose": "Late", "scope": ""}}, 0)
        self.assertEqual(self.send(late), (409, {"project_id": project_id, "code": "REVISION_CONFLICT",
                                                 "current_revision": 1, "fields": ["purpose"]}))
        ahead = self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"purpose": "Ahead"}}, 5)
        self.assertEqual(self.send(ahead), (400, {"project_id": project_id, "code": "FUTURE_REVISION",
                                                  "current_revision": 1}))
        self.assertEqual(self.detail(project_id)["purpose"], "First")

    def test_a_project_gets_a_color_and_a_symbol_and_loses_them(self) -> None:
        project_id = self.new_project()
        self.acked(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"color": "olive", "symbol": "atom"}}, 0))
        stored = self.detail(project_id)
        self.assertEqual((stored["color"], stored["symbol"]), ("olive", "atom"))
        self.acked(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"color": "", "symbol": ""}}, 1))
        stored = self.detail(project_id)
        self.assertEqual((stored["color"], stored["symbol"]), ("", ""))
        for fields in ({"color": "#967824"}, {"symbol": "telescope"}, {"color": None}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                sync_rules.validate_set_project(self.op("SET_PROJECT_FIELDS", project_id, {"fields": fields}, 2))

    def test_question_create_edit_move_and_delete(self) -> None:
        project_id = self.new_project()
        question_id = generate("RQ")
        create = self.op("CREATE_PROJECT_QUESTION", question_id,
                         {**question_payload(project_id), "statement": " What  is   it? "})
        answer = {"question_id": question_id, "project_id": project_id, "code": "ACKNOWLEDGED"}
        self.assertEqual(self.send(create), (200, {**answer, "changed": True}))
        self.assertEqual(self.send(dict(create, op_id=str(uuid.uuid4()))), (200, {**answer, "changed": False}))
        child = self.new_question(project_id, question_id)
        stored = {question["id"]: question for question in self.detail(project_id)["questions"]}
        self.assertEqual((stored[question_id]["statement"], stored[child]["parent_question_id"]),
                         ("What is it?", question_id))

        edit = self.set_question(project_id, question_id, {"state": "resolved", "resolution": "Done."}, 0)
        self.assertEqual(self.send(edit), (200, {**answer, "changed": True, "server_revision": 1}))
        late = self.set_question(project_id, question_id, {"state": "deferred"}, 0)
        self.assertEqual(self.send(late), (409, {"question_id": question_id, "project_id": project_id,
                                                 "code": "REVISION_CONFLICT", "current_revision": 1,
                                                 "fields": ["state"]}))
        cycle = self.set_question(project_id, question_id, {"parent_question_id": child}, 1)
        self.assertEqual(self.answers(cycle, 409, "PARENT_CYCLE")["question_id"], question_id)
        missing = self.set_question(project_id, question_id, {"parent_question_id": generate("RQ")}, 1)
        self.answers(missing, 400, "PARENT_NOT_FOUND")
        self.assertEqual(self.detail(project_id)["questions"][0]["revision"], 1)

        second = self.new_question(project_id)
        self.assertEqual(self.send(self.move(project_id, second, None)), (200, {
            "question_id": second, "project_id": project_id, "code": "ACKNOWLEDGED", "changed": True}))
        self.assertEqual(self.order(project_id), [second, child, question_id])
        self.acked(self.move(project_id, second, None), changed=False)

        delete = self.op("DELETE_PROJECT_QUESTION", question_id, {"project_id": project_id})
        self.assertEqual(self.send(delete), (200, {**answer, "changed": True}))
        self.acked(dict(delete, op_id=str(uuid.uuid4())), changed=False)
        self.assertEqual(self.order(project_id), [second])
        self.answers(self.set_question(project_id, child, {"notes": "Late"}, 0), 404, "ENTITY_NOT_FOUND")
        self.answers(self.move(project_id, child, None), 404, "ENTITY_NOT_FOUND")

    def test_link_create_edit_and_delete(self) -> None:
        project_id, work_id = self.new_project(), self.work("Nicomachean Ethics")
        question_id = self.new_question(project_id)
        link_id = generate("RL")
        payload = {**link_payload(project_id, work_id, question_id), "role": "supports", "locator": " 1109b30 "}
        create = self.op("CREATE_PROJECT_LINK", link_id, payload)
        answer = {"link_id": link_id, "project_id": project_id, "code": "ACKNOWLEDGED"}
        self.assertEqual(self.send(create), (200, {**answer, "changed": True, "stored_link_id": link_id}))
        self.assertEqual(self.send(dict(create, op_id=str(uuid.uuid4()))),
                         (200, {**answer, "changed": False, "stored_link_id": link_id}))
        # The same link under another id is the stored link; another note is a refusal.
        twin = generate("RL")
        self.assertEqual(self.send(self.op("CREATE_PROJECT_LINK", twin, payload)), (200, {
            "link_id": twin, "project_id": project_id, "code": "ACKNOWLEDGED", "changed": False,
            "stored_link_id": link_id}))
        self.answers(self.op("CREATE_PROJECT_LINK", generate("RL"), {**payload, "note": "Mine"}), 409,
                     "DUPLICATE_LINK")
        stored = self.detail(project_id)["links"]
        self.assertEqual([(link["id"], link["role"], link["locator"], link["revision"]) for link in stored],
                         [(link_id, "supports", "1109b30", 0)])

        def edit(fields: dict[str, Any], base: int, target: str = link_id) -> dict[str, Any]:
            return self.op("SET_PROJECT_LINK_FIELDS", target, {"project_id": project_id, "fields": fields}, base)

        self.assertEqual(self.send(edit({"note": "The definition."}, 0)),
                         (200, {**answer, "changed": True, "server_revision": 1}))
        self.assertEqual(self.send(edit({"note": "Late"}, 0)), (409, {
            "link_id": link_id, "project_id": project_id, "code": "REVISION_CONFLICT", "current_revision": 1,
            "fields": ["note"]}))
        other = self.new_link(project_id, work_id, question_id, role="contrary", locator="1109b30")
        self.answers(edit({"role": "supports"}, 0, other), 409, "DUPLICATE_LINK")
        overview = self.new_link(project_id, work_id)
        self.answers(edit({"role": "answer"}, 0, overview), 400, "INVALID_ROLE")
        concept = self.new_link(project_id, work_id, question_id,
                                target={"type": "concept", "id": self.concept_id()})
        self.answers(edit({"locator": "p. 3"}, 0, concept), 400, "INVALID_LOCATOR")

        undo = self.op("DELETE_PROJECT_LINK", link_id, {"project_id": project_id}, 0)
        self.assertEqual(self.send(undo), (200, {**answer, "changed": False, "link_kept": True}))
        self.acked(self.op("DELETE_PROJECT_LINK", overview, {"project_id": project_id}, 0))
        self.acked(self.op("DELETE_PROJECT_LINK", overview, {"project_id": project_id}, 0), changed=False)
        delete = self.op("DELETE_PROJECT_LINK", link_id, {"project_id": project_id})
        self.assertEqual(self.send(delete), (200, {**answer, "changed": True}))
        self.acked(dict(delete, op_id=str(uuid.uuid4())), changed=False)
        self.answers(edit({"note": "Gone"}, 1), 404, "ENTITY_NOT_FOUND")

    def concept_id(self) -> str:
        concept_id = generate("C")
        status, result = self.send(self.envelope("CREATE_CONCEPT", concept_id, {
            "name": "Voluntary " + uuid.uuid4().hex[:6], "description": ""}, entity_type="concept"))
        self.assertEqual((status, result["code"]), (200, "ACKNOWLEDGED"), result)
        return concept_id

    def test_a_refused_create_names_what_is_missing_or_full(self) -> None:
        project_id = self.new_project()
        self.answers(self.op("CREATE_PROJECT_QUESTION", generate("RQ"), question_payload(generate("RP"))), 404,
                     "PROJECT_NOT_FOUND")
        self.answers(self.op("CREATE_PROJECT_QUESTION", generate("RQ"),
                             question_payload(project_id, generate("RQ"))), 400, "PARENT_NOT_FOUND")
        work_id = self.work("Work")
        self.answers(self.op("CREATE_PROJECT_LINK", generate("RL"), link_payload(generate("RP"), work_id)), 404,
                     "PROJECT_NOT_FOUND")
        self.answers(self.op("CREATE_PROJECT_LINK", generate("RL"),
                             link_payload(project_id, work_id, generate("RQ"))), 404, "QUESTION_NOT_FOUND")
        self.answers(self.op("CREATE_PROJECT_LINK", generate("RL"), link_payload(project_id, generate("W"))), 404,
                     "TARGET_NOT_FOUND")
        self.assertEqual((self.count("research_questions"), self.count("research_project_links")), (0, 0))


class RevisionParityTests(ProjectSyncTestCase):
    def test_http_and_sync_edits_share_each_records_revision(self) -> None:
        project_id, work_id = self.new_project(), self.work("Work")
        question_id = self.new_question(project_id)
        link_id = self.new_link(project_id, work_id, question_id)

        self.ok("PATCH", f"/api/projects/{project_id}", {"base_revision": 0, "scope": "Book III"})
        self.answers(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"scope": "Book II"}}, 0), 409,
                     "REVISION_CONFLICT")
        self.acked(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"scope": "Book II"}}, 1))
        self.refused(409, "revision_conflict", "PATCH", f"/api/projects/{project_id}",
                     {"base_revision": 1, "scope": "Book I"})

        self.ok("PATCH", f"/api/projects/{project_id}/questions/{question_id}",
                {"base_revision": 0, "notes": "By HTTP"})
        self.answers(self.set_question(project_id, question_id, {"notes": "By sync"}, 0), 409, "REVISION_CONFLICT")
        self.acked(self.set_question(project_id, question_id, {"notes": "By sync"}, 1))
        self.refused(409, "revision_conflict", "PATCH", f"/api/projects/{project_id}/questions/{question_id}",
                     {"base_revision": 1, "notes": "Late"})

        self.ok("PATCH", f"/api/projects/{project_id}/links/{link_id}", {"base_revision": 0, "note": "By HTTP"})
        edit = self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id,
                                                            "fields": {"note": "By sync"}}, 1)
        self.assertEqual(self.acked(edit)["server_revision"], 2)
        self.refused(409, "revision_conflict", "PATCH", f"/api/projects/{project_id}/links/{link_id}",
                     {"base_revision": 1, "note": "Late"})

    def test_an_http_record_takes_sync_operations(self) -> None:
        created = self.project("Made by HTTP")
        question = self.question(created["id"], "Asked by HTTP")
        self.acked(self.set_question(created["id"], question["id"], {"state": "partly_answered"}, 0))
        self.acked(self.op("SET_PROJECT_FIELDS", created["id"], {"fields": {"title": "Renamed by sync"}}, 0))
        stored = self.detail(created["id"])
        self.assertEqual((stored["title"], stored["revision"], stored["questions"][0]["state"]),
                         ("Renamed by sync", 1, "partly_answered"))


class DependencyTests(ProjectSyncTestCase):
    def test_a_chain_made_offline_applies_in_order_and_not_before(self) -> None:
        work_id = self.work("Work")
        project_id, question_id, child_id, link_id = generate("RP"), generate("RQ"), generate("RQ"), generate("RL")
        project = self.op("CREATE_PROJECT", project_id, project_payload())
        question = self.op("CREATE_PROJECT_QUESTION", question_id, question_payload(project_id),
                           depends_on=[project["op_id"]])
        child = self.op("CREATE_PROJECT_QUESTION", child_id, question_payload(project_id, question_id),
                        depends_on=[project["op_id"], question["op_id"]])
        link = self.op("CREATE_PROJECT_LINK", link_id, link_payload(project_id, work_id, child_id),
                       depends_on=[project["op_id"], child["op_id"]])
        edit = dict(self.set_question(project_id, child_id, {"notes": "Typed offline"}, 0),
                    depends_on=[child["op_id"]])
        move = dict(self.move(project_id, child_id, None), depends_on=[child["op_id"]])

        for early in (link, child, question, edit, move):
            self.assertEqual(self.send(early), (400, {"code": "UNSATISFIED_DEPENDENCY"}))
        self.assertEqual((self.count("research_projects"), len(self.ledger())), (0, 0))
        for data in (project, question, child, link, edit):
            self.acked(data)
        self.acked(move, changed=False)
        stored = self.detail(project_id)
        self.assertEqual([q["id"] for q in stored["questions"]], [question_id, child_id])
        self.assertEqual((stored["questions"][1]["notes"], stored["links"][0]["question_id"]),
                         ("Typed offline", child_id))

    def test_a_lost_response_replays_the_stored_answer_and_applies_once(self) -> None:
        project_id = self.new_project()
        question = self.op("CREATE_PROJECT_QUESTION", generate("RQ"), question_payload(project_id))
        first = self.send(question)
        edit = self.set_question(project_id, question["entity_id"], {"notes": "Once"}, 0)
        answer = self.send(edit)
        self.ok("PATCH", f"/api/projects/{project_id}/questions/{question['entity_id']}",
                {"base_revision": 1, "notes": "Then elsewhere"})
        # The retries answer what was stored, also after the record moved on.
        self.assertEqual((self.send(question), self.send(edit)), (first, answer))
        stored = self.detail(project_id)["questions"]
        self.assertEqual([(q["notes"], q["revision"]) for q in stored], [("Then elsewhere", 2)])
        self.assertEqual(self.send(dict(edit, payload={"project_id": project_id, "fields": {"notes": "Other"}})),
                         (409, {"code": "OP_ID_REUSE"}))


class MoveTests(ProjectSyncTestCase):
    def test_moves_of_different_questions_from_two_devices_both_apply(self) -> None:
        project_id = self.new_project()
        a, b, c, d = (self.new_question(project_id) for _ in range(4))
        # Each device saw a, b, c, d.
        self.acked(self.move(project_id, d, None))
        self.acked(self.move(project_id, a, c))
        self.assertEqual(self.order(project_id), [d, b, c, a])

    def test_a_move_keeps_the_places_of_its_list_and_reads_its_kind(self) -> None:
        project_id = self.new_project()
        first = self.new_question(project_id)
        problem = self.new_question(project_id, kind="open_problem")
        child = self.new_question(project_id, first)
        last = self.new_question(project_id)
        self.acked(self.move(project_id, last, None, "question"))
        self.assertEqual(self.order(project_id), [last, problem, child, first])
        self.answers(self.move(project_id, last, problem, "question"), 409, "ORDER_CHANGED")
        self.answers(self.move(project_id, problem, None, "question"), 409, "ORDER_CHANGED")
        self.answers(self.move(project_id, first, child), 409, "ORDER_CHANGED")
        self.acked(self.move(project_id, last, problem))
        self.assertEqual(self.order(project_id), [problem, last, child, first])

    def test_a_move_after_a_question_deleted_elsewhere_is_refused_and_changes_nothing(self) -> None:
        project_id = self.new_project()
        a, b, c = (self.new_question(project_id) for _ in range(3))
        self.ok("DELETE", f"/api/projects/{project_id}/questions/{b}")
        self.assertEqual(self.send(self.move(project_id, a, b)), (409, {
            "question_id": a, "project_id": project_id, "code": "ORDER_CHANGED"}))
        self.assertEqual(self.order(project_id), [a, c])

    def test_a_move_after_a_reparent_elsewhere_uses_the_new_list(self) -> None:
        project_id = self.new_project()
        a, b, c = (self.new_question(project_id) for _ in range(3))
        self.acked(self.set_question(project_id, c, {"parent_question_id": a}, 0))
        self.answers(self.move(project_id, c, b), 409, "ORDER_CHANGED")
        self.acked(self.move(project_id, b, None))
        self.assertEqual(self.order(project_id), [b, a, c])


class LateOperationTests(ProjectSyncTestCase):
    def test_operations_that_arrive_after_the_project_was_deleted(self) -> None:
        project_id, work_id = self.new_project(), self.work("Work")
        question_id = self.new_question(project_id)
        link_id = self.new_link(project_id, work_id, question_id)
        self.ok("DELETE", f"/api/projects/{project_id}")

        self.answers(self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"title": "Late"}}, 0), 404,
                     "ENTITY_NOT_FOUND")
        self.answers(self.set_question(project_id, question_id, {"notes": "Late"}, 0), 404, "ENTITY_NOT_FOUND")
        self.answers(self.move(project_id, question_id, None), 404, "ENTITY_NOT_FOUND")
        self.answers(self.op("CREATE_PROJECT_QUESTION", generate("RQ"), question_payload(project_id)), 404,
                     "PROJECT_NOT_FOUND")
        self.answers(self.op("CREATE_PROJECT_LINK", generate("RL"), link_payload(project_id, work_id)), 404,
                     "PROJECT_NOT_FOUND")
        self.answers(self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id,
                                                                   "fields": {"note": "Late"}}, 0), 404,
                     "ENTITY_NOT_FOUND")
        for operation, entity_id in (("DELETE_PROJECT_QUESTION", question_id), ("DELETE_PROJECT_LINK", link_id)):
            self.acked(self.op(operation, entity_id, {"project_id": project_id}), changed=False)
        self.acked(self.op("DELETE_PROJECT", project_id, {}), changed=False)

    def test_a_deleted_question_takes_its_subquestions_and_their_links(self) -> None:
        project_id, work_id = self.new_project(), self.work("Work")
        parent = self.new_question(project_id)
        child = self.new_question(project_id, parent)
        link_id = self.new_link(project_id, work_id, child)
        self.acked(self.op("DELETE_PROJECT_QUESTION", parent, {"project_id": project_id}))
        self.assertEqual((self.count("research_questions"), self.count("research_project_links")), (0, 0))
        self.answers(self.op("CREATE_PROJECT_LINK", generate("RL"), link_payload(project_id, work_id, child)), 404,
                     "QUESTION_NOT_FOUND")
        self.acked(self.op("DELETE_PROJECT_LINK", link_id, {"project_id": project_id}), changed=False)

    def test_a_link_follows_a_deleted_record_and_a_late_edit_finds_none(self) -> None:
        project_id, work_id = self.new_project(), self.work("Work")
        link_id = self.new_link(project_id, work_id)
        self.acked(self.envelope("DELETE_WORK", work_id, {}))
        self.assertEqual(self.detail(project_id)["links"], [])
        self.answers(self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id,
                                                                   "fields": {"note": "Late"}}, 0), 404,
                     "ENTITY_NOT_FOUND")

    def merge(self, source: str, target: str) -> None:
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))

    def test_a_link_to_a_work_merged_away_is_refused_with_the_work_kept(self) -> None:
        project_id = self.new_project()
        source, target = self.work("Source"), self.work("Target")
        link_id = generate("RL")
        late = self.op("CREATE_PROJECT_LINK", link_id, link_payload(project_id, source))
        self.merge(source, target)
        self.assertEqual(self.send(late), (409, {"link_id": link_id, "project_id": project_id,
                                                 "code": "WORK_MERGED", "work_id": source,
                                                 "target_work_id": target}))
        self.assertEqual(self.detail(project_id)["links"], [])
        self.new_link(project_id, target)

    def test_a_link_to_a_work_merged_away_is_refused_before_its_dependencies(self) -> None:
        project_id = self.new_project()
        source, target = self.work("Source"), self.work("Target")
        never = self.op("CREATE_PROJECT", generate("RP"), project_payload())["op_id"]
        merged_id, live_id = generate("RL"), generate("RL")
        late = self.op("CREATE_PROJECT_LINK", merged_id, link_payload(project_id, source), depends_on=[never])
        live = self.op("CREATE_PROJECT_LINK", live_id, link_payload(project_id, target), depends_on=[never])
        self.merge(source, target)
        self.assertEqual(self.send(late), (409, {"link_id": merged_id, "project_id": project_id,
                                                 "code": "WORK_MERGED", "work_id": source,
                                                 "target_work_id": target}))
        self.assertEqual(self.send(live), (400, {"code": "UNSATISFIED_DEPENDENCY"}))

    def test_an_edit_made_before_a_merge_moved_the_link_conflicts(self) -> None:
        project_id = self.new_project()
        source, target = self.work("Source"), self.work("Target")
        link_id = self.new_link(project_id, source)
        late = self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id,
                                                            "fields": {"note": "Read before the merge"}}, 0)
        self.merge(source, target)
        moved = self.detail(project_id)["links"][0]
        self.assertEqual((moved["id"], moved["target"]["id"], moved["revision"]), (link_id, target, 1))
        self.assertEqual(self.send(late), (409, {"link_id": link_id, "project_id": project_id,
                                                 "code": "REVISION_CONFLICT", "current_revision": 1,
                                                 "fields": ["note"]}))
        self.acked(dict(late, op_id=str(uuid.uuid4()), base_revision=1))
        self.assertEqual(self.detail(project_id)["links"][0]["note"], "Read before the merge")


class EnvelopeTests(ProjectSyncTestCase):
    def refuses(self, code: str, data: dict[str, Any]) -> None:
        self.assertEqual(self.send(data), (400, {"code": code}))

    def test_what_an_envelope_may_not_hold(self) -> None:
        project_id, question_id, link_id = generate("RP"), generate("RQ"), generate("RL")
        invalid = [
            self.op("CREATE_PROJECT", "RP-1234ABCD", project_payload()),
            self.op("CREATE_PROJECT", generate("RQ"), project_payload()),
            self.op("CREATE_PROJECT", project_id, {**project_payload(), "title": "  "}),
            self.op("CREATE_PROJECT", project_id, {**project_payload(), "state": "open"}),
            self.op("CREATE_PROJECT", project_id, {"title": "Short"}),
            self.op("CREATE_PROJECT", project_id, {**project_payload(), "owner": "x"}),
            self.op("SET_PROJECT_FIELDS", project_id, {"fields": {}}, 0),
            self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"revision": 3}}, 0),
            self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"title": ""}}, 0),
            self.op("SET_PROJECT_FIELDS", project_id, {"title": "Flat"}, 0),
            self.op("DELETE_PROJECT", project_id, {"project_id": project_id}),
            self.op("CREATE_PROJECT_QUESTION", question_id, {**question_payload(project_id), "kind": "claim"}),
            self.op("CREATE_PROJECT_QUESTION", question_id, question_payload("RP-1")),
            self.op("CREATE_PROJECT_QUESTION", question_id, question_payload(project_id, "Q-1")),
            self.set_question(project_id, question_id, {"parent_question_id": "Q-1"}, 0),
            self.set_question(project_id, question_id, {"order_index": 2}, 0),
            self.move(project_id, question_id, question_id),
            self.move(project_id, question_id, None, "claim"),
            self.op("DELETE_PROJECT_QUESTION", question_id, {}),
            self.op("CREATE_PROJECT_LINK", link_id, {**link_payload(project_id, "W-1"), "role": "answer"}),
            self.op("CREATE_PROJECT_LINK", link_id, {**link_payload(project_id, "W-1"), "locator": None}),
            self.op("CREATE_PROJECT_LINK", link_id, {**link_payload(project_id, "W-1"),
                                                     "target": {"type": "event", "id": "E-1"}}),
            self.op("CREATE_PROJECT_LINK", link_id, {**link_payload(project_id, "W-1"),
                                                     "target": {"type": "work", "id": "W-1", "label": "x"}}),
            self.op("CREATE_PROJECT_LINK", link_id, {**link_payload(project_id, "C-1", question_id),
                                                     "target": {"type": "concept", "id": "C-1"},
                                                     "locator": "p. 3"}),
            self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id, "fields": {"target": "W-2"}}, 0),
            self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id, "fields": {"note": None}}, 0),
            self.op("DELETE_PROJECT_LINK", link_id, {"project_id": "RP-1"}),
        ]
        for data in invalid:
            with self.subTest(operation=data["operation"], payload=data["payload"]):
                self.refuses("INVALID_ENVELOPE", data)
        bases = [
            self.op("CREATE_PROJECT", project_id, project_payload(), 0),
            self.op("SET_PROJECT_FIELDS", project_id, {"fields": {"title": "T"}}),
            self.op("DELETE_PROJECT", project_id, {}, 0),
            self.set_question(project_id, question_id, {"notes": ""}, None),  # type: ignore[arg-type]
            dict(self.move(project_id, question_id, None), base_revision=0),
            self.op("SET_PROJECT_LINK_FIELDS", link_id, {"project_id": project_id, "fields": {"note": ""}}),
        ]
        for data in bases:
            with self.subTest(operation=data["operation"]):
                self.refuses("INVALID_BASE_REVISION", data)
        self.assertEqual(len(self.ledger()), 0)
