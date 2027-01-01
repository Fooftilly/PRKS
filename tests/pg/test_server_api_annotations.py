"""Roles and the legacy annotation handshake over HTTP on the PostgreSQL Library (PG-C2 #641).

A role is added, credited, re-credited and removed. The legacy full-list
annotation route replaces a PDF Work's annotations against the acknowledged
set revision and never marks the PDF materialized; only ``POST /pdf`` with a
current ``materialized_annotation_set_revision`` does, and a stale claim is a
409 that changes nothing. A save is confirmed by its own answer; there is
no save-confirm route (#1331). Byte-only markup is adopted and links are skipped. On PostgreSQL a
Work without a managed PDF has no annotations to store, a viewer id belongs to
each file (no cross-Work conflict), and a plain replace reports what its new
bytes embed.
These replace the matching ``tests/test_server_api.py`` cases.
"""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import urlencode
from unittest import mock

from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_annotations_materialize import rendered
from tests.pg.test_search_text import pdf_bytes
from backend.domain.annotations import annotation_commands
from backend.domain.works import work_commands
from tests.acting_context import current_context
from tests.narrowing import require
from tests.request_keys import test_key


def row(ann_id: str, contents: str) -> dict[str, Any]:
    return {"id": ann_id, "type": 9, "contents": contents, "pageIndex": 0,
            "segmentRects": [{"origin": {"x": 1, "y": 1}, "size": {"width": 2, "height": 2}}],
            "custom": {"prksComment": contents}}


class AnnotationHttpTestCase(ServerApiTestCase):
    def pdf_work(self, title: str) -> str:
        return self.create_pdf_work(title, title, f"{title[:12]}.pdf", status="Planned")["id"]

    def document(self, work_id: str) -> dict[str, str]:
        """The document an open viewer of the Work shows."""
        snapshot = self.ok(self.get(f"/api/works/{work_id}/annotations-snapshot"))
        return {"asset_id": snapshot["file_path"].split("/")[3] if snapshot["file_path"] else "AS-none",
                "source_sha256": snapshot["source_sha256"] or "0" * 64}

    def source(self, work_id: str) -> str:
        return self.document(work_id)["source_sha256"]

    def materialization(self, work_id: str) -> dict[str, Any]:
        with self.acting():
            return require(annotation_commands.materialization(self.facade.database, current_context(), work_id))

    def post_annotations(self, work_id: str, body: dict[str, Any]):
        payload = dict(body)
        if "annotations_json" in payload and "canonical_annotation_set_revision" not in payload:
            payload["canonical_annotation_set_revision"] = int(
                self.materialization(work_id).get("canonical_annotation_set_revision") or 0)
        if "asset_id" not in payload:
            payload["asset_id"] = self.document(work_id)["asset_id"]
        return self.send("POST", f"/api/works/{work_id}/annotations", payload)

    def save(self, work_id: str, items: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
        return self.ok(self.post_annotations(work_id, {"annotations_json": json.dumps(items), **extra}))

    def annotations(self, work_id: str) -> list[dict[str, Any]]:
        payload = self.ok(self.get(f"/api/works/{work_id}/annotations"))
        self.assertEqual(payload.get("work_id"), work_id)
        return json.loads(payload["annotations_json"])

    def materialize(self, work_id: str) -> None:
        tip = self.materialization(work_id)["canonical_annotation_set_revision"]
        self.ok(self.post_pdf(work_id, "materialized", materialized_annotation_set_revision=tip))

    def post_pdf(self, work_id: str, text: str, **query: Any):
        if "materialized_annotation_set_revision" in query:
            query = {**self.document(work_id), **query}
        suffix = "?" + urlencode(query) if query else ""
        return self.send("POST", f"/api/works/{work_id}/pdf{suffix}", pdf_bytes(text))

    def post_adopt(self, work_id: str, items: list[dict[str, Any]], **body: Any):
        return self.send("POST", f"/api/works/{work_id}/annotations/adopt",
                         {"viewer_annotations": items, **self.document(work_id), **body})


class RoleTests(AnnotationHttpTestCase):
    def person(self, first: str, last: str) -> str:
        return self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last}))["id"]

    def bibtex(self, work_id: str) -> str:
        return self.get(f"/api/bibtex/{work_id}").raw.decode("utf-8", errors="replace")

    def test_an_annotation_id_leads_to_the_work_that_shows_it(self) -> None:
        first, second = self.pdf_work("First"), self.pdf_work("Second")
        self.save(second, [{**row("shared", "copy"), "pageIndex": 2}, row("only second", "b")])
        self.save(first, [row("shared", "a")])
        self.assertEqual(self.ok(self.get("/api/annotations/shared"))["locations"],
                         [{"work_id": second, "page_index": 2}, {"work_id": first, "page_index": 0}])
        self.assertEqual(self.ok(self.get("/api/annotations/only%20second"))["locations"],
                         [{"work_id": second, "page_index": 0}])
        named = self.ok(self.get(f"/api/annotations/shared?work_id={first}"))
        self.assertEqual(([one["work_id"] for one in named["locations"]], named["named_work_id"]), ([first, second], first))
        self.save(second, [row("only second", "b")])
        self.assertEqual(self.ok(self.get("/api/annotations/shared"))["locations"],
                         [{"work_id": first, "page_index": 0}])
        self.assertEqual(self.get("/api/annotations/gone").status, 404)

    def test_a_link_that_names_a_merged_work_leads_to_the_work_kept(self) -> None:
        copy, kept, source = self.pdf_work("Copy"), self.pdf_work("Kept"), self.pdf_work("Source")
        for work_id in (copy, kept, source):
            self.save(work_id, [row("shared", "a")])
        with self.acting():
            db, ctx = self.facade.database, current_context()
            preview = work_commands.merge_preview(db, ctx, source, kept)
            work_commands.merge_works(db, ctx, source, kept, preview["plan_token"],
                                      {name: "target" for name in preview["choices"]},
                                      test_key("POST /api/works/{work_id}/merge"))
        found = self.ok(self.get(f"/api/annotations/shared?work_id={source}"))
        self.assertEqual(found, {"named_work_id": kept, "locations": [
            {"work_id": kept, "page_index": 0}, {"work_id": copy, "page_index": 0}]})
        unsent = self.ok(self.get(f"/api/annotations/unsent?work_id={source}"))
        self.assertEqual(unsent, {"named_work_id": kept, "locations": []}, "the caller can hold it for the kept Work")
        self.assertEqual(self.get(f"/api/annotations/unsent?work_id={kept}").status, 404)

    def test_a_role_is_added_and_removed_once_beside_annotations(self) -> None:
        person_id = self.person("Role", "Owner")
        work_id = self.pdf_work("Role Work")
        self.ok(self.send("POST", "/api/roles", {"person_id": person_id, "work_id": work_id, "role_type": "Author"}))
        self.save(work_id, [{"id": "role-work-ann-1", "type": "note", "contents": "hello", "pageIndex": 0,
                             "color": "#fff"}])
        self.assertEqual([item["id"] for item in self.annotations(work_id)], ["role-work-ann-1"])
        query = urlencode({"person_id": person_id, "role_type": "Author", "order_index": "0"})
        self.assertEqual(self.ok(self.send("DELETE", f"/api/works/{work_id}/roles?{query}")).get("status"),
                         "removed")
        self.assertEqual(self.send("DELETE", f"/api/works/{work_id}/roles?{query}").status, 404)

    def test_a_credit_name_is_set_changed_and_cleared(self) -> None:
        person_id = self.person("Mark", "Johnson")
        work_id = self.create_work("Credit API Work", status="Planned")["id"]
        self.ok(self.send("POST", "/api/roles", {"person_id": person_id, "work_id": work_id, "role_type": "Author",
                                                 "credit_name": "Mark S. Johnson"}))
        self.assertIn("author = {Mark S. Johnson}", self.bibtex(work_id))
        patch = {"person_id": person_id, "role_type": "Author", "order_index": 0}
        body = self.ok(self.send("PATCH", f"/api/works/{work_id}/roles", {**patch, "credit_name": "Mark Johnson"}))
        self.assertEqual(body.get("status"), "updated")
        self.assertIn("author = {Mark Johnson}", self.bibtex(work_id))
        self.ok(self.send("PATCH", f"/api/works/{work_id}/roles", {**patch, "credit_name": ""}))
        self.assertIn("author = {Johnson, Mark}", self.bibtex(work_id))
        self.assertIn("Mark S. Johnson", self.ok(self.get(f"/api/persons/{person_id}")).get("aliases") or "")


class LegacyReplaceTests(AnnotationHttpTestCase):
    def test_the_snapshot_keeps_a_numeric_and_a_named_type(self) -> None:
        work_id = self.pdf_work("Ann HTTP Types")
        self.save(work_id, [row("numeric-type", "n"),
                            {"id": "named-type", "type": "note", "contents": "t", "pageIndex": 0}])
        snapshot = self.ok(self.get(f"/api/works/{work_id}/annotations-snapshot"))
        self.assertEqual({item["id"]: item["type"] for item in snapshot["items"]},
                         {"numeric-type": 9, "named-type": "note"})

    def test_a_malformed_or_conflicting_list_changes_nothing(self) -> None:
        work_id = self.pdf_work("Ann HTTP Valid")
        other = self.pdf_work("Ann HTTP Other")
        self.save(work_id, [{"id": "keep", "type": "note", "contents": "hello", "pageIndex": 0}])
        self.assertEqual(self.annotations(work_id)[0]["contents"], "hello")
        cases = [
            {"title": "no-list"},
            {"annotations_json": "{"},
            {"annotations_json": json.dumps({"id": "a"})},
            {"annotations_json": json.dumps("x")},
            {"annotations_json": json.dumps([{"type": "note", "pageIndex": 0}])},
            {"annotations_json": json.dumps([{"id": "dup", "pageIndex": 0}, {"id": "dup", "pageIndex": 1}])},
        ]
        for body in cases:
            with self.subTest(body=body):
                refused = self.refused(self.post_annotations(work_id, body), 400)
                self.assertEqual(refused.get("code"), "malformed_annotation_payload")
                self.assertEqual(self.annotations(work_id)[0]["id"], "keep")
        # SQLite refused a viewer id another Work held (annotation_id_conflict);
        # on PostgreSQL the id belongs to each file, so each Work keeps its own.
        self.save(other, [{"id": "owned-x", "pageIndex": 0, "contents": "other"}])
        self.save(work_id, [{"id": "owned-x", "pageIndex": 0, "contents": "mine"}])
        self.assertEqual([(i["id"], i["contents"]) for i in self.annotations(work_id)], [("owned-x", "mine")])
        self.assertEqual([(i["id"], i["contents"]) for i in self.annotations(other)], [("owned-x", "other")])
        refused = self.refused(self.send("POST", "/api/works/W-MISSING/annotations",
                                         {"annotations_json": "[]", "canonical_annotation_set_revision": 0,
                                          "asset_id": "AS-none"}), 404)
        self.assertEqual(refused.get("code"), "work_not_found")

    def test_text_or_numbers_postgresql_cannot_store_are_refused(self) -> None:
        """``annotations_json`` is parsed again inside the route, past the body
        checks: a lone surrogate reached psycopg (a 500), NaN in a colour was
        stored as "nan", and deep nesting raised RecursionError (a 500)."""
        work_id = self.pdf_work("Ann HTTP Storable")
        self.save(work_id, [{"id": "keep", "type": "note", "contents": "hello", "pageIndex": 0}])
        for raw in ('[{"id":"a1","contents":"x\\ud800","pageIndex":0}]',
                    '[{"id":"a\\ud800","contents":"x","pageIndex":0}]',
                    '[{"id":"a2","pageIndex":0,"custom":{"\\udc00":"k"}}]',
                    '[{"id":"a3","pageIndex":0,"color":NaN}]',
                    '[{"id":"a4","pageIndex":0,"rect":Infinity}]',
                    "[" * 100_000):
            with self.subTest(raw=raw[:60]):
                refused = self.refused(self.post_annotations(work_id, {"annotations_json": raw}), 400)
                self.assertEqual(refused.get("code"), "malformed_annotation_payload")
        self.assertEqual([item["id"] for item in self.annotations(work_id)], ["keep"])
        # A surrogate pair is text: it is stored and read back.
        self.save(work_id, [{"id": "emoji", "contents": "\U0001f600", "pageIndex": 0}])
        self.assertEqual(self.annotations(work_id)[0]["contents"], "\U0001f600")

    def test_a_work_without_a_managed_pdf_stores_no_annotation(self) -> None:
        work_id = self.create_work("Ann No PDF", status="Planned")["id"]
        refused = self.refused(self.post_annotations(work_id, {"annotations_json": json.dumps([row("x", "x")])}),
                               404)
        self.assertEqual(refused.get("code"), "work_pdf_not_found")
        self.assertEqual(self.annotations(work_id), [])

    def test_a_stale_set_revision_is_refused_and_the_base_is_required(self) -> None:
        work_id = self.pdf_work("Ann Stale Set")
        tip = self.save(work_id, [row("stale-a", "first")])["canonical_annotation_set_revision"]
        current = [row("stale-a", "second"), row("stale-b", "new-B")]
        tip2 = self.save(work_id, current)["canonical_annotation_set_revision"]
        self.assertGreater(tip2, tip)
        refused = self.refused(self.post_annotations(work_id, {
            "annotations_json": json.dumps([row("stale-a", "stale-A")]), "canonical_annotation_set_revision": tip}),
            409)
        self.assertEqual(refused.get("code"), "ANNOTATION_SET_STALE")
        self.assertEqual({item["id"]: item["contents"] for item in self.annotations(work_id)},
                         {"stale-a": "second", "stale-b": "new-B"})
        again = self.save(work_id, current, canonical_annotation_set_revision=tip2)
        self.assertEqual(again["canonical_annotation_set_revision"], tip2)
        self.refused(self.send("POST", f"/api/works/{work_id}/annotations",
                               {"annotations_json": json.dumps([row("stale-a", "x")])}), 400)

    def test_a_base_that_is_not_an_integer_refuses_and_changes_nothing(self) -> None:
        work_id = self.pdf_work("Ann Base Kind")
        tip = self.save(work_id, [row("kept", "kept")])["canonical_annotation_set_revision"]
        for base in (None, True, float(tip) + 0.5, str(tip)):
            with self.subTest(base=base):
                refused = self.refused(self.send("POST", f"/api/works/{work_id}/annotations", {
                    "annotations_json": "[]", "canonical_annotation_set_revision": base}), 400)
                self.assertEqual(refused.get("code"), "malformed_annotation_payload")
                self.assertEqual([item["id"] for item in self.annotations(work_id)], ["kept"])

    def test_a_whole_number_written_as_a_fraction_is_an_integer_base(self) -> None:
        work_id = self.pdf_work("Ann Base Float")
        tip = self.save(work_id, [row("kept", "kept")])["canonical_annotation_set_revision"]
        response = self.send("POST", f"/api/works/{work_id}/annotations", {
            "annotations_json": "[]", "canonical_annotation_set_revision": float(tip),
            "asset_id": self.document(work_id)["asset_id"]})
        self.assertEqual(response.status, 200)
        self.assertEqual(self.annotations(work_id), [])

    def test_digits_int_cannot_read_are_malformed_on_both_routes(self) -> None:
        """A superscript or an over-long digit run is a 400 that stores nothing, never a 500."""
        work_id = self.pdf_work("Ann Digits")
        self.save(work_id, [row("kept", "kept")])
        self.materialize(work_id)
        for bad in ({"pageIndex": "\u00b2"}, {"pageIndex": "9" * 5000}, {"pageIndex": "\u0663"},
                    {"type": "\u00b2"}, {"type": "9" * 5000}, {"type": "-\u00b2"}):
            item = {**row("bad", "x"), "type": 9, "segmentRects": [{"x": 1}], **bad}
            with self.subTest(bad={key: value[:4] for key, value in bad.items()}):
                saved = self.post_annotations(work_id, {"annotations_json": json.dumps([item])})
                self.assertEqual(self.refused(saved, 400).get("code"), "malformed_annotation_payload")
                adopted = self.post_adopt(work_id, [item])
                self.assertEqual(self.refused(adopted, 400).get("code"), "malformed_annotation_payload")
                self.assertEqual([kept["id"] for kept in self.annotations(work_id)], ["kept"])
        self.save(work_id, [{**row("kept", "kept"), "type": "9", "pageIndex": "3"}])
        self.assertEqual([(item["type"], item["pageIndex"]) for item in self.annotations(work_id)], [(9, 3)])

    def test_a_stored_type_that_input_refuses_can_still_be_read_and_corrected(self) -> None:
        """The type of a stored row is only compared, never judged as input."""
        work_id = self.pdf_work("Ann Stored Type")
        for stored, read in (("\u0669", 9), ("0" * 20 + "9", 9), ("9" * 20, int("9" * 20)),
                             ("\u00b2", "\u00b2"), ("9" * 5000, "9" * 5000)):
            with self.subTest(stored=stored[:4], length=len(stored)):
                self.save(work_id, [row("a", "first")])
                self.sql("UPDATE prks.annotations SET type = %s", (stored,))
                self.assertEqual([item["type"] for item in self.annotations(work_id)], [read])
                self.save(work_id, [row("a", "corrected")])
                (item,) = self.annotations(work_id)
                self.assertEqual((item["type"], item["contents"]), (row("a", "x")["type"], "corrected"))

    def test_a_refused_save_changes_nothing_and_save_confirm_is_gone(self) -> None:
        """A save's own 200 confirms it (#1331): there is no save-confirm route."""
        work_id = self.pdf_work("Ann Token")
        self.save(work_id, [{"id": "tok", "contents": "ok", "pageIndex": 0}])
        self.refused(self.post_annotations(work_id, {"annotations_json": "{"}), 400)
        self.assertEqual(self.annotations(work_id)[0]["id"], "tok")
        self.assertEqual(self.get(f"/api/works/{work_id}/save-confirm?token=x").status, 404)

    def test_byte_only_markup_is_adopted_and_links_and_replies_are_skipped(self) -> None:
        work_id = self.pdf_work("Ann Adopt")
        meta = {"id": "meta-only", "type": 9, "contents": "m", "pageIndex": 0,
                "segmentRects": [{"origin": {"x": 1, "y": 1}, "size": {"width": 2, "height": 2}}],
                "custom": {"prksComment": "m"}}
        body = self.save(work_id, [meta])
        self.assertNotIn("materialized_pdf_annotation_revision", body)
        self.assertNotIn("stale", body)
        tip = body["canonical_annotation_set_revision"]
        self.ok(self.post_pdf(work_id, "adopt bytes", materialized_annotation_set_revision=tip))
        viewer = [
            {"id": "byte-only", "type": 9, "contents": "b", "pageIndex": 0,
             "segmentRects": [{"origin": {"x": 3, "y": 3}, "size": {"width": 2, "height": 2}}],
             "custom": {"prksComment": "b"}},
            {"id": "link-skip", "type": 2, "uri": "https://example.test/x", "pageIndex": 0},
            {"id": "sticky", "type": 1, "subject": "Sticky Note", "contents": "s", "pageIndex": 0,
             "rect": {"origin": {"x": 8, "y": 8}, "size": {"width": 20, "height": 20}}},
            {"id": "reply", "type": 1, "contents": "r", "inReplyToId": "byte-only", "pageIndex": 0,
             "rect": {"origin": {"x": 8, "y": 8}, "size": {"width": 20, "height": 20}}},
            meta,
        ]
        adopted = self.ok(self.post_adopt(work_id, viewer))
        self.assertEqual((adopted.get("adopted"), adopted.get("skipped_non_user")), (["byte-only", "sticky"], 2))
        self.assertEqual({item["id"] for item in self.annotations(work_id)}, {"meta-only", "byte-only", "sticky"})


class MaterializationClaimTests(AnnotationHttpTestCase):
    def test_a_busy_name_check_answers_503_and_leaves_the_claim_open(self) -> None:
        from backend.pdf import pdf_text

        work_id = self.pdf_work("Busy Check")
        tip = self.save(work_id, [row("busy-ann-1", "hi")])["canonical_annotation_set_revision"]
        with mock.patch.object(pdf_text, "_run_child", side_effect=pdf_text.PDFTextExtractorBusy):
            res = self.post_pdf(work_id, "busy bytes", materialized_annotation_set_revision=tip)
        self.assertEqual((self.refused(res, 503).get("code"), res.header("Retry-After")),
                         ("DOCUMENT_PROCESSING_BUSY", ["5"]))
        self.assertTrue(self.materialization(work_id)["stale"])
        self.ok(self.post_pdf(work_id, "busy bytes", materialized_annotation_set_revision=tip))
        self.assertFalse(self.materialization(work_id)["stale"])

    def test_only_a_pdf_claim_marks_the_bytes_materialized(self) -> None:
        work_id = self.pdf_work("Legacy Mat Order")
        body = self.save(work_id, [row("legacy-ann-1", "hi")])
        tip = body["canonical_annotation_set_revision"]
        self.assertIsInstance(tip, int)
        self.assertGreaterEqual(tip, 1)
        self.assertNotIn("materialized_pdf_annotation_revision", body)
        middle = self.materialization(work_id)
        self.assertTrue(middle["stale"])
        self.assertEqual(middle["canonical_annotation_set_revision"], tip)
        pdf = self.ok(self.post_pdf(work_id, "legacy mark order v2",
                                    materialized_annotation_set_revision=tip))
        self.assertEqual((pdf.get("materialized_pdf_annotation_revision"), pdf.get("canonical_annotation_set_revision"),
                          bool(pdf.get("stale"))), (tip, tip, False))
        done = self.materialization(work_id)
        self.assertEqual(done["canonical_annotation_set_revision"], done["materialized_pdf_annotation_revision"])
        self.assertFalse(done["stale"])
        after = self.save(work_id, [row("legacy-ann-1", "changed")])
        self.assertNotIn("materialized_pdf_annotation_revision", after)
        lagging = self.materialization(work_id)
        self.assertTrue(lagging["stale"])
        self.assertGreater(lagging["canonical_annotation_set_revision"], lagging["materialized_pdf_annotation_revision"])

    def test_an_annotation_save_never_marks_the_bytes(self) -> None:
        work_id = self.pdf_work("Ann Only No Mark")
        pdf = self.ok(self.post_pdf(work_id, "token plant"))
        # A plain replace reports what the new bytes hold: with no annotations
        # yet, the empty set is embedded, so the Work is not stale.
        self.assertEqual((pdf.get("canonical_annotation_set_revision"),
                          pdf.get("materialized_pdf_annotation_revision"), pdf.get("stale")), (1, 1, False))
        before = self.materialization(work_id)
        body = self.save(work_id, [row("only-ann", "x")])
        self.assertIn("canonical_annotation_set_revision", body)
        self.assertNotIn("materialized_pdf_annotation_revision", body)
        self.assertNotIn("stale", body)
        after = self.materialization(work_id)
        self.assertEqual(after["materialized_pdf_annotation_revision"], before["materialized_pdf_annotation_revision"])
        self.assertGreater(after["canonical_annotation_set_revision"], after["materialized_pdf_annotation_revision"])
        self.assertTrue(after["stale"])

    def test_a_later_set_is_never_marked_and_a_stale_claim_is_refused(self) -> None:
        work_id = self.pdf_work("Legacy Token Replay")
        gen_a = self.save(work_id, [row("a1", "first")])["canonical_annotation_set_revision"]
        self.ok(self.post_pdf(work_id, "replay token A bytes",
                              materialized_annotation_set_revision=gen_a))
        body_b = self.save(work_id, [row("a1", "second-B")])
        gen_b = body_b["canonical_annotation_set_revision"]
        self.assertGreater(gen_b, gen_a)
        self.assertNotIn("materialized_pdf_annotation_revision", body_b)
        state = self.materialization(work_id)
        self.assertEqual((state["materialized_pdf_annotation_revision"], state["canonical_annotation_set_revision"],
                          state["stale"]), (gen_a, gen_b, True))
        refused = self.refused(self.post_pdf(work_id, "stale claim A",
                                             materialized_annotation_set_revision=gen_a), 409)
        self.assertEqual(refused.get("code"), "ANNOTATION_MATERIALIZATION_STALE")
        state = self.materialization(work_id)
        self.assertEqual((state["materialized_pdf_annotation_revision"], state["canonical_annotation_set_revision"]),
                         (gen_a, gen_b))

    def test_a_claim_that_is_not_a_whole_number_is_refused_before_the_body(self) -> None:
        work_id = self.pdf_work("Claim Form")
        tip = self.save(work_id, [row("r1", "A")])["canonical_annotation_set_revision"]
        for claim in ("true", f"{tip}.0", "-1", "", "x", "9" * 16):
            with self.subTest(claim=claim):
                self.refused(self.post_pdf(work_id, "bytes", materialized_annotation_set_revision=claim), 400)
        self.assertTrue(self.materialization(work_id)["stale"])
        self.ok(self.post_pdf(work_id, "bytes", materialized_annotation_set_revision=tip))
        self.assertFalse(self.materialization(work_id)["stale"])

    def test_a_render_and_the_document_it_shows_are_named_together(self) -> None:
        work_id = self.pdf_work("Render Source")
        tip = self.save(work_id, [row("r1", "A")])["canonical_annotation_set_revision"]
        asset, source = self.document(work_id).values()
        before = self.ok(self.get(f"/api/works/{work_id}"))["file_path"]
        url = f"/api/works/{work_id}/pdf?"
        claim = f"materialized_annotation_set_revision={tip}"
        for query in (claim, f"asset_id={asset}&source_sha256={source}", f"{claim}&source_sha256={source}", f"{claim}&asset_id={asset}",
                      f"{claim}&asset_id={asset}&source_sha256={source.upper()}", f"{claim}&asset_id=W-1&source_sha256={source}",
                      f"{claim}&asset_id={asset}&source_sha256={source}&source_sha256={source}",
                      "source_sha256=", f"asset_id={asset}"):
            with self.subTest(query=query):
                refused = self.refused(self.send("POST", url + query, pdf_bytes("render")), 400)
                self.assertEqual(refused["error"], "asset_id, source_sha256 and the materialization revision go together")
        self.assertEqual(self.ok(self.get(f"/api/works/{work_id}"))["file_path"], before)

    def test_a_viewer_of_a_replaced_document_cannot_restore_it(self) -> None:
        """#1829: an open viewer of A learns the set revision B's upload made."""
        work_id = self.pdf_work("Two Clients")
        gen = self.save(work_id, [row("r1", "kept")])["canonical_annotation_set_revision"]
        document_a = self.source(work_id)
        self.ok(self.post_pdf(work_id, "A annotated", materialized_annotation_set_revision=gen))
        self.assertEqual(self.source(work_id), document_a, "a stored rendering is the same document")
        self.ok(self.post_pdf(work_id, "document B"))
        snapshot = self.ok(self.get(f"/api/works/{work_id}/annotations-snapshot"))
        self.assertNotEqual(snapshot["source_sha256"], document_a)
        self.assertEqual([item["id"] for item in snapshot["items"]], ["r1"])
        self.assertEqual(snapshot["file_path"], self.ok(self.get(f"/api/works/{work_id}"))["file_path"])
        tip = snapshot["canonical_annotation_set_revision"]
        state, stored = self.materialization(work_id), self.get(snapshot["file_path"]).raw
        refused = self.refused(self.post_pdf(work_id, "A again", materialized_annotation_set_revision=tip,
                                             source_sha256=document_a), 409)
        self.assertEqual((refused["code"], refused["canonical_annotation_set_revision"]),
                         ("ANNOTATION_DOCUMENT_REPLACED", tip))
        self.assertEqual(self.materialization(work_id), state)
        self.assertEqual(self.get(snapshot["file_path"]).raw, stored)
        self.ok(self.post_pdf(work_id, "B annotated", materialized_annotation_set_revision=tip))

    def test_markup_of_a_replaced_document_is_not_adopted(self) -> None:
        """Without stored annotations the new bytes are current, so only the document tells the two apart."""
        work_id = self.pdf_work("Late Adoption")
        document_a = self.source(work_id)
        self.ok(self.post_pdf(work_id, "document B"))
        state = self.materialization(work_id)
        self.assertFalse(state["stale"])
        refused = self.refused(self.post_adopt(work_id, [row("in-a", "A")], source_sha256=document_a), 409)
        self.assertEqual((refused["code"], refused["error"]), (
            "ANNOTATION_DOCUMENT_REPLACED", "The document these annotations come from was replaced."))
        self.assertEqual((self.annotations(work_id), self.materialization(work_id)), ([], state))
        self.assertEqual(self.ok(self.post_adopt(work_id, [row("in-b", "B")]))["adopted"], ["in-b"])

    def test_adoption_names_its_document(self) -> None:
        work_id = self.pdf_work("Adoption Source")
        source = self.source(work_id)
        for bad in (None, 5, "", source.upper(), source + "0", [source]):
            with self.subTest(source=bad):
                refused = self.refused(self.post_adopt(work_id, [row("a", "A")], source_sha256=bad), 400)
                self.assertEqual(refused["code"], "malformed_annotation_payload")
        self.refused(self.send("POST", f"/api/works/{work_id}/annotations/adopt",
                               {"viewer_annotations": [row("a", "A")]}), 400)
        self.assertEqual(self.annotations(work_id), [])

    def test_the_server_records_the_annotations_the_bytes_lack(self) -> None:
        work_id = self.pdf_work("Missing Stamp")
        tip = self.save(work_id, [row("hi-1", "A"), row("stamp-1", "B")])["canonical_annotation_set_revision"]
        done = self.ok(self.send("POST", f"/api/works/{work_id}/pdf?materialized_annotation_set_revision={tip}"
                                         f"&{urlencode(self.document(work_id))}", rendered("hi-1")))
        self.assertEqual((done["stale"], done["pdf_missing_annotation_ids"]), (False, ["stamp-1"]))
        state = self.materialization(work_id)
        self.assertEqual((state["stale"], state["pdf_missing_annotation_ids"]), (False, ["stamp-1"]))

    def test_a_claim_overtaken_by_another_save_is_refused_and_the_current_one_wins(self) -> None:
        work_id = self.pdf_work("Legacy Race Claim")
        gen_a = self.save(work_id, [row("r1", "A")])["canonical_annotation_set_revision"]
        gen_b = self.save(work_id, [row("r1", "B")])["canonical_annotation_set_revision"]
        self.assertGreater(gen_b, gen_a)
        self.refused(self.post_pdf(work_id, "bytes for A",
                                   materialized_annotation_set_revision=gen_a), 409)
        state = self.materialization(work_id)
        self.assertTrue(state["stale"])
        self.assertEqual(state["canonical_annotation_set_revision"], gen_b)
        self.assertLess(state["materialized_pdf_annotation_revision"], gen_b)
        body = self.ok(self.post_pdf(work_id, "bytes for B",
                                     materialized_annotation_set_revision=gen_b))
        self.assertEqual(body.get("materialized_pdf_annotation_revision"), gen_b)
        state = self.materialization(work_id)
        self.assertEqual((state["stale"], state["materialized_pdf_annotation_revision"]), (False, gen_b))

    def test_a_claim_on_a_work_without_a_managed_pdf_is_404_and_records_nothing(self) -> None:
        work_id = self.create_work("No Managed PDF")["id"]
        self.assertEqual(self.ok(self.get(f"/api/works/{work_id}"))["file_path"], "")
        before = self.materialization(work_id)
        res = self.post_pdf(work_id, "orphan bytes",
                            materialized_annotation_set_revision=max(1, int(before["canonical_annotation_set_revision"])))
        self.assertEqual(res.status, 404, res.raw)
        after = self.materialization(work_id)
        for key in ("materialized_pdf_annotation_revision", "canonical_annotation_set_revision"):
            self.assertEqual(after.get(key), before.get(key))
        self.assertEqual(self.post_pdf("W-missing-pdf-lock-probe", "lock probe").status, 404)
