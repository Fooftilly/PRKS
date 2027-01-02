"""A Passage as evidence: of a Research Project link (#50, #315) and of an Argument (#2244).

A Project link names a Passage by id: the link carries the reading, the
Passage the quote. The link follows the Passage through a delete. A citation
of an Argument keeps its Work and its pages when its Passage goes.
"""

from __future__ import annotations

from typing import Any

from backend.domain.annotations import annotation_commands
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command, library_query
from backend.domain.projects import commands as project_commands
from backend.domain.projects import links
from backend.domain.research import argument_commands, arguments
from backend.domain.research.rules import ResearchError
from backend.domain.works import work_commands
from tests import acting_context as facade_context
from tests import works_fixtures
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
                "page_label_start": "1", "page_label_end": "1", "chapter": None}})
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

    def move_op(self, project_id: str, link_id: str, passage_id: str, **changes: Any) -> dict[str, Any]:
        return self.envelope("MOVE_PROJECT_LINK", link_id, {"project_id": project_id, "passage_id": passage_id},
                             None, entity_type="project-link", **changes)

    def test_a_link_moves_to_the_passage_that_corrects_its_passage(self) -> None:
        _work_id, asset_id = self.book()
        wrong = self.captured(asset_id, title="Wrong")
        right = self.captured(asset_id, 4, title="Right", corrects_passage_id=wrong["id"])
        pid = self.project()
        qid = self.question(pid)
        link = self.link(pid, wrong["id"], question_id=qid, role="contrary", note="My reading.")["links"][0]
        kept = next(row for row in self.link(pid, wrong["id"])["links"] if row["id"] != link["id"])

        status, answer = self.send(self.move_op(pid, link["id"], right["id"]))
        self.assertEqual((status, answer), (200, {"link_id": link["id"], "project_id": pid, "code": "ACKNOWLEDGED",
                                                  "changed": True, "server_revision": 1}))
        links = {row["id"]: row for row in self.ok("GET", f"/api/projects/{pid}")["links"]}
        moved = links[link["id"]]
        self.assertEqual((moved["question_id"], moved["role"], moved["note"], moved["revision"]),
                         (qid, "contrary", "My reading.", 1))
        self.assertEqual((moved["target"]["id"], moved["target"]["label"]), (right["id"], "Right"))
        self.assertEqual(links[kept["id"]]["target"]["id"], wrong["id"], "only the chosen link moves")

        status, again = self.send(self.move_op(pid, link["id"], right["id"]))
        self.assertEqual((status, again["code"], again["changed"]), (200, "ACKNOWLEDGED", False))
        refs = self.ok("GET", f"/api/projects/references?type=passage&id={right['id']}")
        self.assertEqual([r["link_id"] for r in refs], [link["id"]])

    def test_a_link_moves_only_to_a_correction_of_its_passage(self) -> None:
        work_id, asset_id = self.book()
        wrong = self.captured(asset_id, title="Wrong")
        right = self.captured(asset_id, 4, corrects_passage_id=wrong["id"])
        other = self.captured(asset_id, 5)
        pid = self.project()
        link = self.link(pid, wrong["id"])["links"][0]
        work_link = self.ok("POST", f"/api/projects/{pid}/links", {"target": {"type": "work", "id": work_id}},
                            201)["links"]
        work_link_id = next(row["id"] for row in work_link if row["target"]["type"] == "work")
        refusals = [
            (self.move_op(pid, link["id"], other["id"]), 400, "NOT_A_CORRECTION"),
            (self.move_op(pid, work_link_id, right["id"]), 400, "INVALID_TARGET"),
            (self.move_op(pid, link["id"], "PS-" + "0" * 32), 404, "TARGET_NOT_FOUND"),
            (self.move_op(pid, "RL-" + "0" * 32, right["id"]), 404, "ENTITY_NOT_FOUND"),
        ]
        for data, status, code in refusals:
            with self.subTest(code=code):
                got, result = self.send(data)
                self.assertEqual((got, result["code"]), (status, code), result)
        # The correction already has that link: the move would make a second one.
        self.link(pid, right["id"])
        got, result = self.send(self.move_op(pid, link["id"], right["id"]))
        self.assertEqual((got, result["code"]), (409, "DUPLICATE_LINK"), result)
        self.assertEqual(self.ok("GET", f"/api/projects/{pid}")["links"][0]["revision"], 0)

    def test_what_a_move_envelope_may_not_hold(self) -> None:
        pid, link_id, passage_id = "RP-" + "1" * 32, "RL-" + "2" * 32, "PS-" + "3" * 32
        invalid = [
            self.move_op(pid, link_id, "W-1"),
            self.move_op("RP-1", link_id, passage_id),
            self.move_op(pid, "PS-" + "4" * 32, passage_id),
            dict(self.move_op(pid, link_id, passage_id), payload={"project_id": pid}),
            dict(self.move_op(pid, link_id, passage_id), payload={"project_id": pid, "passage_id": passage_id,
                                                                    "role": "supports"}),
        ]
        for data in invalid:
            with self.subTest(payload=data["payload"], entity=data["entity_id"]):
                self.assertEqual(self.send(data), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.send(dict(self.move_op(pid, link_id, passage_id), base_revision=0)),
                         (400, {"code": "INVALID_BASE_REVISION"}))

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


class CitedPassageTests(PassageTestCase):
    def captured(self, asset_id: str, first: int = 3) -> str:
        return str(self.ok("POST", "/api/passages", self.body(asset_id, first), 201)["id"])

    def argument(self, *sources: dict[str, Any], status: int = 201) -> dict[str, Any]:
        return self.ok("POST", "/api/arguments", {"name": "Claim", "kind": "argument", "sources": list(sources)}, status)

    def rows(self, argument_id: str) -> list[tuple[str, str, Any, Any]]:
        return [(row["work_id"], row["pages"], row["manifestation_id"], row["passage_id"]) for row in self.sql(
            "SELECT work_id, pages, manifestation_id, passage_id FROM prks.argument_sources WHERE argument_id = %s"
            " ORDER BY order_index", (argument_id,))]

    def version(self, asset_id: str) -> str:
        return str(self.sql("SELECT manifestation_id AS id FROM prks.assets WHERE id = %s", (asset_id,))[0]["id"])

    def revision(self, argument_id: str) -> int:
        return int(self.ok("GET", f"/api/arguments/{argument_id}/sync-state")["sources"]["revision"])

    def sources_op(self, argument_id: str, sources: list[Any], base: int) -> dict[str, Any]:
        return self.envelope("SET_ARGUMENT_SOURCES", argument_id, {"sources": sources}, base, entity_type="argument")

    def test_a_citation_shows_the_passage_it_quotes(self) -> None:
        work_id, asset_id = self.book()
        first, second = self.captured(asset_id), self.captured(asset_id, 4)
        made = self.argument({"work_id": work_id, "pages": "1", "passage_id": first}, {"work_id": work_id, "pages": ""},
                             {"work_id": work_id, "pages": "2", "passage_id": second})
        quoting, plain, _other = made["sources"]
        self.assertEqual((quoting["passage_id"], quoting["manifestation_id"]), (first, self.version(asset_id)))
        self.assertEqual({key: quoting["passage"][key] for key in (
            "quote", "work_id", "asset_id", "asset_primary", "source_state", "page_index_start", "page_label_start")},
            {"quote": "page 3", "work_id": work_id, "asset_id": asset_id, "asset_primary": True,
             "source_state": "current", "page_index_start": 3, "page_label_start": "1"})
        self.assertEqual((plain["passage_id"], plain["passage"]), (None, None))
        self.assertEqual(self.ok("GET", "/api/arguments")[0]["sources"], made["sources"])

    def test_a_citation_of_a_repaired_file_is_of_the_document_that_is_shown(self) -> None:
        work_id, asset_id = self.book()
        before = self.captured(asset_id)
        self.sql("UPDATE prks.assets SET source_locator = 'pristine.pdf', repaired_sha256 = %s WHERE id = %s",
                 ("b" * 64, asset_id))
        after = self.captured(asset_id, 4)
        made = self.argument(*({"work_id": work_id, "pages": page, "passage_id": passage}
                               for page, passage in (("1", before), ("2", after))))
        self.assertEqual([source["passage"]["source_state"] for source in made["sources"]], ["replaced", "current"])

    def test_a_list_names_a_passage_of_its_work_once(self) -> None:
        work_id, asset_id = self.book()
        other_work = self.add(pdf(2), "other.pdf")
        passage = self.captured(asset_id)
        quoting = {"work_id": work_id, "pages": "", "passage_id": passage}
        for status, code, sources in (
                (400, "invalid_sources", [quoting, {**quoting, "pages": "3"}]),
                (400, "invalid_sources", [{**quoting, "passage_id": 3}]),
                (404, "argument_source_passage_not_found", [{**quoting, "work_id": other_work}]),
                (404, "argument_source_passage_not_found", [{**quoting, "passage_id": "PS-" + "0" * 32}]),
                (409, "argument_source_version_mismatch",
                 [{**quoting, "manifestation_id": self.sql(
                     "INSERT INTO prks.manifestations (library_id, id, work_id) VALUES (%s, %s, %s) RETURNING id",
                     (self.actor.library_id, "MF-" + "A" * 32, work_id))[0]["id"]}])):
            with self.subTest(code=code, sources=str(sources)[:80]):
                self.refused(status, code, "POST", "/api/arguments",
                             {"name": "Claim", "kind": "argument", "sources": sources})
        pinned = self.argument({**quoting, "manifestation_id": self.version(asset_id)})
        unnamed = self.argument({**quoting, "manifestation_id": None})
        for made in (pinned, unnamed):
            self.assertEqual(self.rows(made["id"]), [(work_id, "", self.version(asset_id), passage)])

    def test_another_library_cannot_cite_the_passage(self) -> None:
        _work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        other = self.other_actor().context
        with facade_context.acting_as(other):
            theirs = works_fixtures.add_work(self.db, other, self.storage, "Theirs")
        with self.assertRaises(ResearchError) as caught:
            argument_commands.create(self.db, other, name="Claim", kind="argument",
                                     sources=[{"work_id": theirs, "pages": "", "passage_id": passage}])
        self.assertEqual(caught.exception.code, "argument_source_passage_not_found")

    def test_another_library_neither_reads_nor_changes_the_citation(self) -> None:
        work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        argument = self.argument({"work_id": work_id, "pages": "1", "passage_id": passage},
                                 {"work_id": work_id, "pages": "1"})["id"]
        mine, revision = self.ok("GET", f"/api/arguments/{argument}"), self.revision(argument)
        other = self.other_actor().context
        self.assertEqual(argument_commands.catalog(self.db, other), [])
        self.assertIsNone(argument_commands.detail(self.db, other, argument))

        library_command(self.db, other, Capability.EDIT_LIBRARY, lambda scope: arguments.release_passages(scope, [passage]))
        with facade_context.acting_as(other):
            source, target = (works_fixtures.add_work(self.db, other, self.storage, title) for title in ("A", "B"))
            theirs = argument_commands.create(self.db, other, name="Theirs", kind="argument",
                                              sources=[{"work_id": source, "pages": ""}])["id"]
        preview = work_commands.merge_preview(self.db, other, source, target)
        work_commands.merge_works(self.db, other, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  request_key("POST /api/works/{work_id}/merge"))
        self.assertEqual(self.rows(theirs), [(target, "", None, None)])
        self.assertEqual((self.ok("GET", f"/api/arguments/{argument}"), self.revision(argument)), (mine, revision))

    def test_a_citation_that_loses_its_quote_keeps_its_version(self) -> None:
        work_id, asset_id = self.book()
        first, second = self.captured(asset_id), self.captured(asset_id, 4)
        version = self.version(asset_id)
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id) VALUES (%s, %s, %s) RETURNING id",
                 (self.actor.library_id, "MF-" + "A" * 32, work_id))
        quoting, kept = ({"work_id": work_id, "pages": page, "passage_id": passage}
                         for page, passage in (("1", first), ("2", second)))
        argument = self.argument(quoting, kept)["id"]
        self.refused(409, "argument_source_version_required", "PUT", f"/api/arguments/{argument}/sources",
                     {"sources": [quoting, kept, {"work_id": work_id, "pages": "2"}]})
        self.ok("PUT", f"/api/arguments/{argument}/sources", {"sources": [{"work_id": work_id, "pages": "1"}, kept]})
        self.assertEqual(self.rows(argument), [(work_id, "1", version, None), (work_id, "2", version, second)])

    def test_the_citation_stays_when_its_passage_goes(self) -> None:
        work_id, asset_id = self.book()
        passage, kept = self.captured(asset_id), self.captured(asset_id, 4)
        version = self.version(asset_id)
        quoting = {"work_id": work_id, "pages": "1", "passage_id": passage}
        first = self.argument(quoting, {"work_id": work_id, "pages": "2", "passage_id": kept})["id"]
        # The same Work and pages twice: once quoting, once not.
        second = self.argument({"work_id": work_id, "pages": "1"}, quoting)["id"]
        untouched = self.argument({"work_id": work_id, "pages": "2", "passage_id": kept})["id"]

        self.ok("DELETE", f"/api/passages/{passage}")
        self.assertEqual(self.rows(first), [(work_id, "1", version, None), (work_id, "2", version, kept)])
        self.assertEqual(self.rows(second), [(work_id, "1", version, None)])
        self.assertEqual([self.revision(one) for one in (first, second, untouched)], [1, 1, 0])

        work_commands.delete(self.db, self.ctx, work_id)
        self.assertEqual((self.rows(first), self.rows(untouched)), ([], []))

    def test_the_citation_follows_its_passage_through_a_merge(self) -> None:
        source, asset_id = self.book()
        target = self.add(pdf(2), "other.pdf")
        passage = self.captured(asset_id)
        argument = self.argument({"work_id": source, "pages": "1", "passage_id": passage},
                                 {"work_id": source, "pages": "1"}, {"work_id": target, "pages": ""})["id"]
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  request_key("POST /api/works/{work_id}/merge"))
        version = self.version(asset_id)
        self.assertEqual(self.rows(argument),
                         [(target, "1", version, passage), (target, "1", version, None), (target, "", None, None)])

    def test_a_device_sends_a_quoting_citation(self) -> None:
        work_id, asset_id = self.book()
        passage = self.captured(asset_id)
        argument = self.argument()["id"]
        quoting = {"work_id": work_id, "pages": "1", "passage_id": passage}
        wanted = [{"work_id": work_id, "pages": "1"}, quoting]
        self.assertEqual(self.send(self.sources_op(argument, wanted, 0)),
                         (200, {"argument_id": argument, "code": "ACKNOWLEDGED", "changed": True, "server_revision": 1}))
        # A stale base agrees with the same Passage, and conflicts without it.
        self.assertEqual(self.send(self.sources_op(argument, wanted, 0))[1]["changed"], False)
        self.assertEqual(self.send(self.sources_op(argument, wanted[:1], 0))[1]["code"], "REVISION_CONFLICT")
        missing = {**quoting, "passage_id": "PS-" + "0" * 32}
        self.assertEqual(self.send(self.sources_op(argument, [missing], 1)),
                         (404, {"argument_id": argument, "code": "ARGUMENT_SOURCE_PASSAGE_NOT_FOUND"}))
        for bad in ([quoting, {**quoting, "pages": "2"}], [{**quoting, "passage_id": None}],
                    [{**quoting, "passage_id": "PS-1"}], [{**quoting, "passage_id": f" {passage}"}],
                    [{"work_id": work_id, "pages": "1"}] * 2):
            with self.subTest(sources=str(bad)[:90]):
                self.assertEqual(self.send(self.sources_op(argument, bad, 1)), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.rows(argument)[1][3], passage)
