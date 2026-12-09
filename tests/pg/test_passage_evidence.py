"""A Passage as evidence in a Research Project (#50, #315).

A Project link names a Passage by id: the link carries the reading, the
Passage the quote. The link follows the Passage through a delete.
"""

from __future__ import annotations

from typing import Any

from backend.domain.annotations import annotation_commands
from backend.domain.identity.library_scope import library_query
from backend.domain.projects import commands as project_commands
from backend.domain.projects import links
from backend.domain.works import work_commands
from tests.pg.test_annotations_materialize import writing
from tests.pg.test_page_labels import pdf
from tests.pg.test_passages import PassageTestCase
from tests.request_keys import test_key as request_key


class PassageEvidenceTests(PassageTestCase):
    def project(self, title: str = "Voluntary action") -> str:
        return str(self.ok("POST", "/api/projects", {"title": title}, 201)["id"])

    def question(self, project_id: str, statement: str = "Is the gap real?") -> str:
        return str(self.ok("POST", f"/api/projects/{project_id}/questions", {"statement": statement}, 201)["id"])

    def captured(self, asset_id: str, first: int = 3, **more: Any) -> dict[str, Any]:
        return self.ok("POST", "/api/passages", self.body(asset_id, first, **more), 201)

    def link(self, project_id: str, passage_id: str, status: int = 201, **fields: Any) -> dict[str, Any]:
        return self.ok("POST", f"/api/projects/{project_id}/links",
                       {"target": {"type": "passage", "id": passage_id}, **fields}, status)

    def test_a_link_names_a_passage_and_reads_its_quote_and_place(self) -> None:
        work_id, asset_id = self.book()
        passage = self.captured(asset_id, title="  The mixed   act ")
        untitled = self.captured(asset_id, 4, quote="x" * 200)
        pid = self.project()
        qid = self.question(pid)

        self.link(pid, passage["id"], question_id=qid, role="supports", note="My reading.")
        detail = self.link(pid, untitled["id"])
        first, second = detail["links"]
        self.assertEqual((first["role"], first["note"], first["locator"]), ("supports", "My reading.", ""))
        self.assertEqual(first["target"], {
            "type": "passage", "id": passage["id"], "label": "The mixed act", "passage": {
                "title": "The mixed act", "quote": "page 3", "work_id": work_id, "work_title": "Book",
                "asset_id": asset_id, "asset_state": "active", "asset_primary": True,
                "source_sha256": passage["source_sha256"],
                "source_state": "current", "page_index_start": 3, "page_index_end": 3,
                "page_label_start": "1", "page_label_end": "1"}})
        self.assertEqual(second["target"]["label"], "x" * 80)
        self.assertEqual(second["target"]["passage"]["quote"], "x" * 200)

        refs = self.ok("GET", f"/api/projects/references?type=passage&id={passage['id']}")
        self.assertEqual([(r["project_id"], r["question_id"], r["role"]) for r in refs], [(pid, qid, "supports")])

    def test_a_link_tells_whether_the_file_still_holds_the_passage(self) -> None:
        work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        pid = self.project()
        self.link(pid, passage["id"])
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(2, text="other")))
        shown = self.ok("GET", f"/api/projects/{pid}")["links"][0]["target"]["passage"]
        self.assertEqual((shown["source_state"], shown["source_sha256"]), ("replaced", passage["source_sha256"]))

    def test_a_link_tells_whether_the_work_opens_the_file_of_the_passage(self) -> None:
        source, asset_id = self.book()
        target = self.add(pdf(2), "other.pdf")
        passage = self.captured(asset_id)
        pid = self.project()
        self.link(pid, passage["id"])
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  request_key("POST /api/works/{work_id}/merge"))
        shown = self.ok("GET", f"/api/projects/{pid}")["links"][0]["target"]["passage"]
        self.assertEqual((shown["work_id"], shown["asset_id"], shown["asset_primary"]), (target, asset_id, False))

    def test_the_same_link_again_is_the_stored_link(self) -> None:
        _work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        pid = self.project()
        first = self.link(pid, passage["id"])
        again = self.link(pid, passage["id"], 200)
        self.assertEqual([l["id"] for l in again["links"]], [l["id"] for l in first["links"]])

    def test_a_passage_link_has_no_locator_and_needs_a_passage(self) -> None:
        _work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        pid = self.project()
        target = {"type": "passage", "id": passage["id"]}
        self.refused(400, "invalid_locator", "POST", f"/api/projects/{pid}/links", {"target": target, "locator": "p. 3"})
        self.refused(404, "target_not_found", "POST", f"/api/projects/{pid}/links",
                     {"target": {"type": "passage", "id": "PS-" + "0" * 32}})
        link = self.link(pid, passage["id"])["links"][0]
        self.refused(400, "invalid_locator", "PATCH", f"/api/projects/{pid}/links/{link['id']}",
                     {"locator": "p. 3", "base_revision": link["revision"]})

    def test_a_link_goes_with_its_passage(self) -> None:
        work_id, asset_id = self.book()
        kept, gone = self.captured(asset_id), self.captured(asset_id, 4)
        pid = self.project()
        self.link(pid, kept["id"])
        self.link(pid, gone["id"])
        self.ok("DELETE", f"/api/passages/{gone['id']}")
        self.assertEqual([l["target"]["id"] for l in self.ok("GET", f"/api/projects/{pid}")["links"]], [kept["id"]])
        work_commands.delete(self.db, self.ctx, work_id)
        self.assertEqual(self.ok("GET", f"/api/projects/{pid}")["links"], [])

    def test_the_graph_joins_the_project_to_the_work_a_passage_quotes(self) -> None:
        work_id, asset_id = self.book()
        first, second = self.captured(asset_id), self.captured(asset_id, 4)
        pid = self.project()
        qid = self.question(pid)
        self.link(pid, first["id"], question_id=qid, role="supports")
        self.link(pid, second["id"], question_id=qid, role="contrary")
        self.ok("POST", f"/api/projects/{pid}/links", {"target": {"type": "work", "id": work_id}}, 201)
        layer = self.ok("GET", "/api/projects/graph")
        self.assertEqual([(e["source"], e["target"], e["roles"], e["count"]) for e in layer["edges"]],
                         [(f"project:{pid}", f"work:{work_id}", ["contrary", "related", "supports"], 3)])
        self.assertEqual(sorted(n["id"] for n in layer["nodes"]), [f"project:{pid}", f"work:{work_id}"])

    def test_another_library_reads_no_passage_evidence(self) -> None:
        work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        pid = self.project()
        qid = self.question(pid)
        self.link(pid, passage["id"], question_id=qid, role="supports", note="My reading.")
        mine = self.ok("GET", f"/api/projects/{pid}")
        layer = self.ok("GET", "/api/projects/graph")
        other = self.other_actor().context

        self.assertIsNone(project_commands.detail(self.db, other, pid))
        self.assertEqual(library_query(self.db, other, lambda scope: links.of_project(scope, pid)), [])
        self.assertEqual(project_commands.references(self.db, other, "passage", passage["id"]), [])
        theirs = project_commands.graph_layer(self.db, other)
        self.assertEqual((theirs["nodes"], theirs["edges"]), ([], []))

        self.assertEqual(self.ok("GET", f"/api/projects/{pid}"), mine)
        self.assertEqual(self.ok("GET", "/api/projects/graph"), layer)
        self.assertEqual([r["project_id"] for r in self.ok("GET", f"/api/projects/references?type=passage&id={passage['id']}")],
                         [pid])
        self.assertIn(f"work:{work_id}", [n["id"] for n in layer["nodes"]])
