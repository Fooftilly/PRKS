"""OpenAPI breaking-change report (scripts/ci/openapi_breaking.py, #1519)."""
from __future__ import annotations

import copy
import io
import json
import os
import re
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from scripts.ci import openapi_breaking as report

ROOT = Path(__file__).resolve().parents[1]


def _document() -> dict:
    """A small document with a $ref, a nested object, an array and anyOf."""
    return {
        "openapi": "3.1.0",
        "paths": {
            "/api/items": {
                "get": {
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": {"$ref": "#/components/schemas/ItemList"}
                                }
                            },
                        },
                        "404": {"description": "missing"},
                    }
                },
                "post": {
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/ItemCreate"}
                            }
                        },
                    },
                    "responses": {"201": {"$ref": "#/components/responses/Created"}},
                },
            },
            "/api/items/{item_id}": {
                "parameters": [{"name": "item_id", "in": "path", "required": True}],
                "delete": {"responses": {"204": {"description": "gone"}}},
            },
        },
        "components": {
            "responses": {
                "Created": {
                    "description": "made",
                    "content": {
                        "application/json": {"schema": {"$ref": "#/components/schemas/Item"}}
                    },
                }
            },
            "schemas": {
                "ItemList": {
                    "type": "object",
                    "properties": {
                        "items": {"type": "array", "items": {"$ref": "#/components/schemas/Item"}},
                        "total": {"type": "integer"},
                    },
                    "required": ["items", "total"],
                },
                "Item": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "title": {"anyOf": [{"type": "string"}, {"type": "null"}]},
                        "parent": {
                            "anyOf": [{"$ref": "#/components/schemas/Item"}, {"type": "null"}]
                        },
                        "owner": {
                            "type": "object",
                            "properties": {"name": {"type": "string"}},
                            "required": ["name"],
                        },
                    },
                    "required": ["id", "title", "owner"],
                },
                "ItemCreate": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string"},
                        "note": {"type": "string"},
                        "meta": {
                            "type": "object",
                            "properties": {"source": {"type": "string"}},
                        },
                    },
                    "required": ["title"],
                },
            },
        },
    }


def _changes(edit) -> list[tuple[str, str, str]]:
    old = _document()
    new = copy.deepcopy(old)
    edit(new)
    return [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)]


class BreakingChangeTests(unittest.TestCase):
    def test_same_document_has_no_change(self):
        self.assertEqual(_changes(lambda d: None), [])

    def test_the_checked_in_document_against_itself(self):
        document = json.loads((ROOT / report.DOCUMENT).read_text(encoding="utf-8"))
        self.assertEqual(report.breaking_changes(document, copy.deepcopy(document)), [])

    def test_removed_path(self):
        def edit(d):
            del d["paths"]["/api/items/{item_id}"]

        self.assertEqual(_changes(edit), [("Removed path", "/api/items/{item_id}", "")])

    def test_removed_operation(self):
        def edit(d):
            del d["paths"]["/api/items"]["post"]

        self.assertEqual(_changes(edit), [("Removed operation", "POST /api/items", "")])

    def test_removed_2xx_response(self):
        def edit(d):
            d["paths"]["/api/items/{item_id}"]["delete"]["responses"] = {"200": {"description": "x"}}

        self.assertEqual(
            _changes(edit), [("Removed 2xx response", "DELETE /api/items/{item_id}", "204")]
        )

    def test_removed_response_field_through_refs_and_arrays(self):
        def edit(d):
            del d["components"]["schemas"]["Item"]["properties"]["owner"]["properties"]["name"]

        self.assertEqual(
            _changes(edit),
            [
                # The walk stops at the recursive ``parent`` reference.
                ("Removed response field", "GET /api/items", "200 `items[].owner.name`"),
                ("Removed response field", "POST /api/items", "201 `owner.name`"),
            ],
        )

    def test_response_field_no_longer_required(self):
        def edit(d):
            d["components"]["schemas"]["ItemList"]["required"] = ["items"]

        self.assertEqual(
            _changes(edit),
            [("Response field no longer required", "GET /api/items", "200 `total`")],
        )

    def test_new_required_request_field(self):
        def edit(d):
            d["components"]["schemas"]["ItemCreate"]["required"] = ["title", "note"]
            d["components"]["schemas"]["ItemCreate"]["properties"]["kind"] = {"type": "string"}
            d["components"]["schemas"]["ItemCreate"]["required"].append("kind")

        self.assertEqual(
            _changes(edit),
            [
                ("New required request field", "POST /api/items", "`kind`"),
                ("New required request field", "POST /api/items", "`note`"),
            ],
        )

    def test_required_field_inside_an_optional_object_is_not_required(self):
        def edit(d):
            d["components"]["schemas"]["ItemCreate"]["properties"]["meta"]["required"] = ["source"]

        self.assertEqual(_changes(edit), [])

    def test_new_required_field_in_a_required_map_value(self):
        old = _document()
        schema = old["components"]["schemas"]["ItemCreate"]
        schema["properties"]["labels"] = {
            "type": "object",
            "additionalProperties": {
                "type": "object",
                "properties": {"color": {"type": "string"}, "rank": {"type": "integer"}},
                "required": ["color"],
            },
        }
        schema["required"].append("labels")
        new = copy.deepcopy(old)
        labels = new["components"]["schemas"]["ItemCreate"]["properties"]["labels"]
        labels["additionalProperties"]["required"] = ["color", "rank"]
        self.assertEqual(
            [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)],
            [("New required request field", "POST /api/items", "`labels.*.rank`")],
        )

    def test_request_body_now_required(self):
        def edit(d):
            d["paths"]["/api/items/{item_id}"]["delete"]["requestBody"] = {
                "required": True,
                "content": {"application/json": {"schema": {"type": "object"}}},
            }

        self.assertEqual(
            _changes(edit), [("Request body now required", "DELETE /api/items/{item_id}", "")]
        )

    def test_compatible_changes_are_not_reported(self):
        def edit(d):
            schemas = d["components"]["schemas"]
            schemas["Item"]["properties"]["added"] = {"type": "string"}
            schemas["Item"]["required"].append("added")
            schemas["ItemCreate"]["required"] = []
            schemas["ItemCreate"]["properties"]["extra"] = {"type": "string"}
            d["paths"]["/api/new"] = {"get": {"responses": {"200": {"description": "x"}}}}
            d["paths"]["/api/items"]["get"]["responses"].pop("404")
            d["paths"]["/api/items/{item_id}"]["delete"]["parameters"] = [
                {"name": "PRKS-Library-Epoch", "in": "header", "required": True}
            ]

        self.assertEqual(_changes(edit), [])


def _checked_in() -> dict:
    return json.loads((ROOT / report.DOCUMENT).read_text(encoding="utf-8"))


def _real_changes(edit) -> list[tuple[str, str, str]]:
    old = _checked_in()
    new = copy.deepcopy(old)
    edit(new["components"]["schemas"], new)
    return [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)]


class AlternativeTests(unittest.TestCase):
    """Each oneOf / anyOf alternative is compared on its own (review of #1529)."""

    def test_citations_variant_labels(self):
        document = _checked_in()
        schema = document["paths"]["/api/citations"]["post"]["responses"]["200"]["content"][
            "application/json"
        ]["schema"]
        found = report.fields(document, schema, chain_required=False)
        self.assertEqual(found.variants, {"{format=bibtex}.", "{format=csl-json}."})
        self.assertTrue(found.fields["{format=bibtex}.missing"])
        self.assertTrue(found.fields["{format=csl-json}.missing"])
        self.assertEqual(found.incomplete, set())

    def test_shared_field_optional_in_one_citations_branch(self):
        def edit(schemas, _document):
            schemas["CitationsBibtex"]["required"].remove("missing")

        self.assertEqual(
            _real_changes(edit),
            [
                (
                    "Response field no longer required",
                    "POST /api/citations",
                    "200 `{format=bibtex}.missing`",
                )
            ],
        )

    def test_shared_field_removed_from_one_citations_branch(self):
        def edit(schemas, _document):
            del schemas["CitationsBibtex"]["properties"]["missing"]
            schemas["CitationsBibtex"]["required"].remove("missing")

        self.assertEqual(
            _real_changes(edit),
            [("Removed response field", "POST /api/citations", "200 `{format=bibtex}.missing`")],
        )

    def test_new_required_field_in_one_bulk_request_variant(self):
        def edit(schemas, _document):
            schemas["BulkMoveFolder"]["properties"]["reason"] = {"type": "string"}
            schemas["BulkMoveFolder"]["required"].append("reason")

        self.assertEqual(
            _real_changes(edit),
            [
                (
                    "New required request field",
                    "POST /api/works/bulk",
                    "`{action=move_folder}.reason`",
                )
            ],
        )

    def test_added_request_and_dropped_response_variants_break_no_client(self):
        def edit(schemas, document):
            body = document["paths"]["/api/works/bulk"]["post"]["requestBody"]["content"][
                "application/json"
            ]["schema"]
            schemas["BulkRename"] = {
                "type": "object",
                "properties": {"action": {"const": "rename"}, "title": {"type": "string"}},
                "required": ["action", "title"],
            }
            body["oneOf"].append({"$ref": "#/components/schemas/BulkRename"})
            body["discriminator"]["mapping"]["rename"] = "#/components/schemas/BulkRename"
            response = document["paths"]["/api/citations"]["post"]["responses"]["200"]["content"][
                "application/json"
            ]["schema"]
            response["oneOf"] = [{"$ref": "#/components/schemas/CitationsCslJson"}]
            del response["discriminator"]["mapping"]["bibtex"]

        self.assertEqual(_real_changes(edit), [])

    def test_alternatives_without_a_label_are_not_compared(self):
        old = _document()
        old["paths"]["/api/items"]["get"]["responses"]["200"]["content"]["application/json"][
            "schema"
        ] = {
            "anyOf": [
                {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]},
                {"type": "object", "properties": {"b": {"type": "string"}}, "required": ["b"]},
            ]
        }
        changes = report.breaking_changes(old, copy.deepcopy(old))
        self.assertEqual(
            [(c.kind, c.operation, c.detail) for c in changes],
            [(report.INCOMPLETE, "GET /api/items", "200 `(body)`")],
        )
        text = report.summary(changes, "abc1234")
        self.assertIn("No change found", text)
        self.assertIn("The comparison is incomplete here:", text)

    def test_all_of_combines_its_parts(self):
        old = _document()
        old["components"]["schemas"]["ItemList"] = {
            "allOf": [
                {"type": "object", "properties": {"total": {"type": "integer"}}, "required": ["total"]},
                {"type": "object", "properties": {"next": {"type": "string"}}},
            ]
        }
        found = report.fields(old, {"$ref": "#/components/schemas/ItemList"}, chain_required=False)
        self.assertEqual(found.fields, {"total": True, "next": False})
        self.assertEqual(found.variants, set())


class SummaryTests(unittest.TestCase):
    def test_summary_lists_changes(self):
        text = report.summary([report.Change("Removed path", "/api/x")], "abc123")
        self.assertIn("1 change(s) may break an existing client", text)
        self.assertIn("- **Removed path** `/api/x`", text)
        self.assertIn("never fails the pull request", text)

    def test_summary_without_changes(self):
        self.assertIn("No change found", report.summary([], "abc123"))

    def test_main_writes_the_job_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = Path(tmp) / "old.json"
            new = Path(tmp) / "new.json"
            document = _document()
            old.write_text(json.dumps(document), encoding="utf-8")
            del document["paths"]["/api/items/{item_id}"]
            new.write_text(json.dumps(document), encoding="utf-8")
            summary = Path(tmp) / "summary.md"
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(summary)}):
                with redirect_stdout(io.StringIO()):
                    code = report.main(["--old", str(old), "--new", str(new)])
            self.assertEqual(code, 0)
            self.assertIn("**Removed path** `/api/items/{item_id}`", summary.read_text(encoding="utf-8"))

    def test_option_like_revision_is_refused(self):
        for revision in ("--output=/tmp/x", "-p", "", "origin/master", "HEAD", "abc12", "ABCDEF1"):
            with self.subTest(revision=revision):
                with self.assertRaisesRegex(ValueError, "MUST be a hexadecimal commit id"):
                    report._document_at(ROOT, revision)

    def test_option_like_base_reports_and_exits_zero(self):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": "", "GITHUB_EVENT_PATH": ""}):
            with redirect_stdout(out):
                code = report.main(["--base=--output=/tmp/x"])
        self.assertEqual(code, 0)
        self.assertIn("refused revision", out.getvalue())

    def test_main_never_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            broken = Path(tmp) / "broken.json"
            broken.write_text("{", encoding="utf-8")
            out = io.StringIO()
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}):
                with redirect_stdout(out):
                    code = report.main(["--old", str(broken), "--new", str(broken)])
            self.assertEqual(code, 0)
            self.assertIn("did not run", out.getvalue())


class WorkflowStepTests(unittest.TestCase):
    def test_test_gate_step_is_advisory(self):
        workflow = (ROOT / ".github/workflows/test-gate.yml").read_text(encoding="utf-8")
        match = re.search(
            r"- name: Report OpenAPI breaking changes \(advisory\)\n(?P<body>(?: {8}.*\n|\n)+)",
            workflow,
        )
        if match is None:
            self.fail("test-gate.yml has no OpenAPI breaking-change step")
        body = match.group("body")
        self.assertIn("continue-on-error: true", body)
        self.assertIn('python scripts/ci/openapi_breaking.py --base "$PRKS_PR_BASE_SHA"', body)


if __name__ == "__main__":
    unittest.main()
