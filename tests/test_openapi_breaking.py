"""OpenAPI breaking-change report (scripts/ci/openapi_breaking.py, #1519)."""
from __future__ import annotations

import copy
import io
import json
import os
import re
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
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
            owner = d["components"]["schemas"]["Item"]["properties"]["owner"]
            del owner["properties"]["name"]
            owner["required"] = []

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

    def test_response_media_type_removed_takes_its_fields_away(self):
        def edit(d):
            d["paths"]["/api/items"]["get"]["responses"]["200"] = {"description": "ok"}

        changes = _changes(edit)
        self.assertIn(("Removed response field", "GET /api/items", "200 `total`"), changes)
        self.assertIn(("Removed response field", "GET /api/items", "200 `items[].id`"), changes)

    def test_new_request_media_type_or_optional_body_adds_no_required_field(self):
        def edit(d):
            d["paths"]["/api/items"]["post"]["requestBody"]["content"]["multipart/form-data"] = {
                "schema": {
                    "type": "object",
                    "properties": {"file": {"type": "string"}},
                    "required": ["file"],
                }
            }
            d["paths"]["/api/items/{item_id}"]["delete"]["requestBody"] = {
                "required": False,
                "content": {
                    "application/json": {
                        "schema": {
                            "type": "object",
                            "properties": {"reason": {"type": "string"}},
                            "required": ["reason"],
                        }
                    }
                },
            }

        self.assertEqual(_changes(edit), [])

    def test_unmatched_union_is_named_by_its_own_place(self):
        old = _document()
        old["components"]["schemas"]["ItemList"]["properties"]["data"] = {
            "type": "object",
            "properties": {"title": {"type": "string"}, "other": {"type": "string"}},
        }
        new = copy.deepcopy(old)
        new["components"]["schemas"]["ItemList"]["properties"]["data"] = {
            "oneOf": [
                {"type": "object", "properties": {"kind": {"const": "a"}, "x": {"type": "string"}}},
                {"type": "object", "properties": {"kind": {"const": "b"}, "y": {"type": "string"}}},
            ]
        }
        self.assertEqual(
            [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)],
            [(report.INCOMPLETE, "GET /api/items", "200 `data`")],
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
        self.assertEqual(set(found.slots[""]), {"{format=annotated}.", "{format=bibtex}.", "{format=csl-json}."})
        self.assertIn("CitationsBibtex", found.slots[""]["{format=bibtex}."])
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

    def _citations_200(self, document: dict) -> dict:
        return document["paths"]["/api/citations"]["post"]["responses"]["200"]["content"][
            "application/json"
        ]

    def test_lost_media_type_takes_the_fields_of_each_alternative(self):
        old = _checked_in()
        expected = [
            ("Removed response field", "POST /api/citations", f"200 `{report.render_path(path)}`")
            for path in sorted(
                report.fields(old, self._citations_200(old)["schema"], chain_required=False).fields
            )
        ]
        self.assertTrue(any("{format=" in detail for _, _, detail in expected))

        def drop(schemas, document):
            del document["paths"]["/api/citations"]["post"]["responses"]["200"]["content"]

        self.assertEqual(_real_changes(drop), expected)

    def test_surviving_alternative_keeps_its_label(self):
        """Dropping Bibtex alone breaks no client; a change in CSL JSON still shows."""

        def drop(schemas, document):
            response = self._citations_200(document)["schema"]
            response["oneOf"] = [{"$ref": "#/components/schemas/CitationsCslJson"}]
            del response["discriminator"]["mapping"]["bibtex"]

        self.assertEqual(_real_changes(drop), [])
        document = _checked_in()
        drop(document["components"]["schemas"], document)
        found = report.fields(document, self._citations_200(document)["schema"], chain_required=False)
        self.assertEqual(set(found.slots[""]), {"{format=csl-json}."})
        nullable = report.fields(
            document,
            {"anyOf": [{"$ref": "#/components/schemas/CitationsCslJson"}, {"type": "null"}]},
            chain_required=False,
        )
        self.assertFalse(report._has_alternatives(nullable, ""))

        def drop_and_relax(schemas, document):
            drop(schemas, document)
            schemas["CitationsCslJson"]["required"].remove("missing")

        self.assertEqual(
            _real_changes(drop_and_relax),
            [
                (
                    "Response field no longer required",
                    "POST /api/citations",
                    "200 `{format=csl-json}.missing`",
                )
            ],
        )

    def test_union_rewritten_as_a_plain_schema_is_matched_by_identity(self):
        def plain(schemas, document):
            self._citations_200(document)["schema"] = {"$ref": "#/components/schemas/CitationsCslJson"}

        self.assertEqual(_real_changes(plain), [])

        def plain_and_relax(schemas, document):
            plain(schemas, document)
            schemas["CitationsCslJson"]["required"].remove("missing")

        self.assertEqual(
            _real_changes(plain_and_relax),
            [
                (
                    "Response field no longer required",
                    "POST /api/citations",
                    "200 `{format=csl-json}.missing`",
                )
            ],
        )

    def test_union_rewritten_without_any_identity_is_incomplete(self):
        rewrites = {
            "fields": {
                "type": "object",
                "properties": {"missing": {"type": "array"}},
                "required": ["missing"],
            },
            "empty_properties": {"type": "object", "properties": {}},
            "no_properties": {"type": "object"},
        }
        for label, rewrite in rewrites.items():
            with self.subTest(case=label):

                def anonymous(schemas, document, rewrite=rewrite):
                    self._citations_200(document)["schema"] = copy.deepcopy(rewrite)

                changes = _real_changes(anonymous)
                self.assertEqual(
                    sorted({c for c in changes if c[0] == report.INCOMPLETE}),
                    [
                        (report.INCOMPLETE, "POST /api/citations", "200 `{format=annotated}`"),
                        (report.INCOMPLETE, "POST /api/citations", "200 `{format=bibtex}`"),
                        (report.INCOMPLETE, "POST /api/citations", "200 `{format=csl-json}`"),
                    ],
                )
                self.assertEqual([c for c in changes if c[0] != report.INCOMPLETE], [])

    def test_collapsed_request_union_adds_no_required_field(self):
        def collapse(schemas, document):
            document["paths"]["/api/works/bulk"]["post"]["requestBody"]["content"][
                "application/json"
            ]["schema"] = {"$ref": "#/components/schemas/BulkTags"}

        self.assertEqual(_real_changes(collapse), [])

    def test_plain_schema_widened_to_a_union_is_matched(self):
        def widen(d):
            items = d["paths"]["/api/items"]["post"]["requestBody"]["content"]["application/json"]
            items["schema"] = {
                "oneOf": [
                    {"$ref": "#/components/schemas/ItemCreate"},
                    {"type": "object", "properties": {"copy_of": {"type": "string"}},
                     "required": ["copy_of"], "title": "Copy"},
                ]
            }
            created = d["components"]["responses"]["Created"]["content"]["application/json"]
            created["schema"] = {
                "anyOf": [
                    {"$ref": "#/components/schemas/Item"},
                    {"$ref": "#/components/schemas/ItemList"},
                ]
            }

        changes = _changes(widen)
        self.assertEqual([c for c in changes if c[0] != report.INCOMPLETE], [])

    def test_shared_non_distinct_const_does_not_label_alternatives(self):
        """PdfReplaced and PdfMaterialized both have ``status: success``."""
        document = _checked_in()
        schema = document["paths"]["/api/works/{work_id}/pdf"]["post"]["responses"]["200"][
            "content"
        ]["application/json"]["schema"]
        found = report.fields(document, schema, chain_required=False)
        self.assertEqual(set(found.slots[""]), {"{PdfMaterialized}.", "{PdfReplaced}."})

        def relax(schemas, _document):
            schemas["PdfMaterialized"]["required"].remove("content_sha256")

        self.assertEqual(
            _real_changes(relax),
            [
                (
                    "Response field no longer required",
                    "POST /api/works/{work_id}/pdf",
                    "200 `{PdfMaterialized}.content_sha256`",
                )
            ],
        )

    def test_a_shared_const_alone_matches_no_alternative(self):
        def plain(schemas, document):
            document["paths"]["/api/works/{work_id}/pdf"]["post"]["responses"]["200"]["content"][
                "application/json"
            ]["schema"] = {
                "type": "object",
                "properties": {"status": {"const": "success"}, "content_sha256": {"type": "string"}},
            }

        changes = _real_changes(plain)
        self.assertEqual([c for c in changes if c[0] != report.INCOMPLETE], [])
        self.assertEqual(
            sorted({c[2] for c in changes if c[0] == report.INCOMPLETE}),
            ["200 `{PdfMaterialized}`", "200 `{PdfReplaced}`"],
        )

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

    def test_required_only_all_of_part_makes_a_request_field_required(self):
        def edit(d):
            body = d["paths"]["/api/items"]["post"]["requestBody"]["content"]["application/json"]
            body["schema"] = {
                "allOf": [{"$ref": "#/components/schemas/ItemCreate"}, {"required": ["note"]}]
            }

        self.assertEqual(_changes(edit), [("New required request field", "POST /api/items", "`note`")])

    def test_required_only_all_of_part_extends_the_required_chain(self):
        def edit(d):
            d["components"]["schemas"]["ItemCreate"]["properties"]["meta"]["required"] = ["source"]
            body = d["paths"]["/api/items"]["post"]["requestBody"]["content"]["application/json"]
            body["schema"] = {
                "allOf": [{"$ref": "#/components/schemas/ItemCreate"}, {"required": ["meta"]}]
            }

        self.assertEqual(
            _changes(edit),
            [
                ("New required request field", "POST /api/items", "`meta`"),
                ("New required request field", "POST /api/items", "`meta.source`"),
            ],
        )

    def test_nested_required_from_another_all_of_part(self):
        """The property is in one part, its nested ``required`` in another."""

        def edit(d):
            d["components"]["schemas"]["ItemCreate"]["required"].append("meta")
            body = d["paths"]["/api/items"]["post"]["requestBody"]["content"]["application/json"]
            body["schema"] = {
                "allOf": [
                    {"$ref": "#/components/schemas/ItemCreate"},
                    {"properties": {"meta": {"required": ["source"]}}},
                ]
            }

        self.assertEqual(
            _changes(edit),
            [
                ("New required request field", "POST /api/items", "`meta`"),
                ("New required request field", "POST /api/items", "`meta.source`"),
            ],
        )

    def test_item_and_map_constraints_from_several_all_of_parts_combine(self):
        old = _document()
        old["components"]["schemas"]["ItemCreate"]["properties"]["tags"] = {
            "type": "array",
            "items": {"type": "object", "properties": {"name": {"type": "string"}}},
        }
        old["components"]["schemas"]["ItemCreate"]["properties"]["labels"] = {
            "type": "object",
            "additionalProperties": {"type": "object", "properties": {"color": {"type": "string"}}},
        }
        old["components"]["schemas"]["ItemCreate"]["required"] += ["tags", "labels"]
        new = copy.deepcopy(old)
        new["paths"]["/api/items"]["post"]["requestBody"]["content"]["application/json"]["schema"] = {
            "allOf": [
                {"$ref": "#/components/schemas/ItemCreate"},
                {
                    "properties": {
                        "tags": {"items": {"required": ["name"]}},
                        "labels": {"additionalProperties": {"required": ["color"]}},
                    }
                },
            ]
        }
        self.assertEqual(
            [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)],
            [
                ("New required request field", "POST /api/items", "`labels.*.color`"),
                ("New required request field", "POST /api/items", "`tags[].name`"),
            ],
        )

    def test_dropped_required_only_all_of_part_relaxes_a_response_field(self):
        old = _document()
        created = old["components"]["responses"]["Created"]["content"]["application/json"]
        created["schema"] = {
            "allOf": [{"$ref": "#/components/schemas/Item"}, {"required": ["parent"]}]
        }
        new = copy.deepcopy(old)
        new["components"]["responses"]["Created"]["content"]["application/json"]["schema"] = {
            "$ref": "#/components/schemas/Item"
        }
        self.assertEqual(
            [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)],
            [("Response field no longer required", "POST /api/items", "201 `parent`")],
        )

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
        self.assertFalse(report._has_alternatives(found, ""))


def _operation_doc(request: dict, response: dict, schemas: dict) -> dict:
    """One POST with ``request`` as its body and ``response`` as its 200 body."""
    return {
        "openapi": "3.1.0",
        "paths": {
            "/api/x": {
                "post": {
                    "requestBody": {"content": {"application/json": {"schema": request}}},
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {"application/json": {"schema": response}},
                        }
                    },
                }
            }
        },
        "components": {"schemas": schemas},
    }


def _schema_changes(old: dict, new: dict) -> list[tuple[str, str, str]]:
    return [(c.kind, c.operation, c.detail) for c in report.breaking_changes(old, new)]


class SchemaKeywordTests(unittest.TestCase):
    """Schema keywords and names the walk MUST honour (review of #1529)."""

    BASE = {"type": "object", "properties": {"note": {"type": "string"}}}

    def test_required_beside_a_ref_applies_to_its_target(self):
        for wrap in (lambda s: s, lambda s: {"allOf": [s]}):
            with self.subTest(wrapped=wrap({}) != {}):
                old = _operation_doc(wrap({"$ref": "#/components/schemas/Base"}), {}, {"Base": self.BASE})
                new = _operation_doc(
                    wrap({"$ref": "#/components/schemas/Base", "required": ["note"]}),
                    {},
                    {"Base": self.BASE},
                )
                self.assertEqual(
                    _schema_changes(old, new),
                    [("New required request field", "POST /api/x", "`note`")],
                )

    def test_required_name_without_a_property_is_a_field(self):
        old = _operation_doc({"type": "object"}, {}, {})
        new = _operation_doc({"type": "object", "required": ["note"]}, {}, {})
        self.assertEqual(
            _schema_changes(old, new), [("New required request field", "POST /api/x", "`note`")]
        )

    def test_enclosing_required_applies_to_each_alternative(self):
        def union(extra: list) -> dict:
            branch = {
                kind: {
                    "type": "object",
                    "properties": {"kind": {"const": kind}, "token": {"type": "string"}},
                    "required": ["kind"],
                }
                for kind in ("a", "b")
            }
            return {"oneOf": [branch["a"], branch["b"]], "allOf": extra}

        old = _operation_doc(union([]), {}, {})
        new = _operation_doc(union([{"required": ["token"]}]), {}, {})
        self.assertEqual(
            _schema_changes(old, new),
            [
                ("New required request field", "POST /api/x", "`{kind=a}.token`"),
                ("New required request field", "POST /api/x", "`{kind=b}.token`"),
            ],
        )

    def test_dotted_property_name_is_not_a_nested_path(self):
        nested = {
            "type": "object",
            "properties": {"source": {"type": "string"}},
            "required": ["source"],
        }
        old = {"type": "object", "properties": {"meta": nested}, "required": ["meta"]}
        new = copy.deepcopy(old)
        new["properties"]["meta.source"] = {"type": "string"}
        new["required"].append("meta.source")
        self.assertEqual(
            _schema_changes(_operation_doc(old, {}, {}), _operation_doc(new, {}, {})),
            [("New required request field", "POST /api/x", "`meta.source`")],
        )
        self.assertEqual(report.render_path("a%2Eb.[].%2A.c"), "a.b[].*.c")

    def test_each_all_of_part_keeps_its_own_ref_ancestry(self):
        def schemas(required: list) -> dict:
            return {
                "A": {"properties": {"child": {"$ref": "#/components/schemas/B"}}},
                "B": {
                    "type": "object",
                    "properties": {"child": {"type": "object"}, "id": {"type": "string"}},
                    "required": required,
                },
            }

        root = {"allOf": [{"$ref": "#/components/schemas/A"}, {"$ref": "#/components/schemas/B"}]}
        old = _operation_doc({}, root, schemas(["id"]))
        new = _operation_doc({}, root, schemas([]))
        self.assertEqual(
            _schema_changes(old, new),
            [
                ("Response field no longer required", "POST /api/x", "200 `child.id`"),
                ("Response field no longer required", "POST /api/x", "200 `id`"),
            ],
        )

    def test_component_alternative_that_loses_its_last_field(self):
        def schemas(a_properties: dict) -> dict:
            return {
                "A": {"type": "object", "properties": a_properties},
                "B": {"type": "array", "items": {"$ref": "#/components/schemas/C"}},
                "C": {"type": "object", "properties": {"z": {"type": "string"}}},
            }

        union = {"anyOf": [{"$ref": "#/components/schemas/A"}, {"$ref": "#/components/schemas/B"}]}
        old = _operation_doc({}, union, schemas({"x": {"type": "string"}}))
        new = _operation_doc({}, union, schemas({}))
        self.assertEqual(
            _schema_changes(old, new),
            [("Removed response field", "POST /api/x", "200 `{A}.x`")],
        )

    def test_one_target_alternative_never_stands_for_two(self):
        def component(kind: str, field: str) -> dict:
            return {
                "type": "object",
                "properties": {"kind": {"const": kind}, field: {"type": "string"}},
                "required": ["kind", field],
            }

        def refs(*names: str) -> dict:
            return {"oneOf": [{"$ref": f"#/components/schemas/{n}"} for n in names]}

        old = _operation_doc({}, refs("A", "B"), {"A": component("a", "x"), "B": component("b", "y")})
        # A now carries B's constant: both old alternatives name new A.
        new = _operation_doc({}, refs("A", "C"), {"A": component("b", "x"), "C": component("c", "z")})
        self.assertEqual(
            _schema_changes(old, new),
            [
                (report.INCOMPLETE, "POST /api/x", "200 `{kind=a}`"),
                (report.INCOMPLETE, "POST /api/x", "200 `{kind=b}`"),
            ],
        )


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

    def test_base_must_name_a_commit_object(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)

            def git(*argv: str) -> str:
                return subprocess.run(
                    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *argv],
                    cwd=repo, check=True, capture_output=True, text=True,
                ).stdout.strip()

            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "base")
            head = git("rev-parse", "HEAD")
            tree = git("rev-parse", "HEAD^{tree}")
            git("tag", "deadbee")
            self.assertEqual(report._commit(repo, head[:12]), head)
            self.assertIsNone(report._commit(repo, tree))
            if not head.startswith("deadbee"):
                self.assertIsNone(report._commit(repo, "deadbee"))
            self.assertIsNone(report._commit(repo, "0" * 40))

    def test_unavailable_base_is_not_a_missing_document(self):
        out = io.StringIO()
        with mock.patch("scripts.ci.docs_only.effective_base", lambda root, base: base):
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}):
                with redirect_stdout(out):
                    code = report.main(["--base", "0" * 40])
        self.assertEqual(code, 0)
        self.assertIn("is not in this clone", out.getvalue())
        self.assertNotIn("No `docs/api/openapi.json`", out.getvalue())

    def test_invalid_arguments_report_and_exit_zero(self):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}):
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                code = report.main([])
        self.assertEqual(code, 0)
        self.assertIn("arguments are not valid", out.getvalue())
        with redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as raised:
            report.main(["--help"])
        self.assertEqual(raised.exception.code, 0)

    def test_unwritable_job_summary_warns_and_exits_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            document = Path(tmp) / "doc.json"
            document.write_text(json.dumps(_document()), encoding="utf-8")
            missing = Path(tmp) / "absent" / "summary.md"
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(missing)}):
                with redirect_stdout(out), redirect_stderr(err):
                    code = report.main(["--old", str(document), "--new", str(document)])
            self.assertEqual(code, 0)
            self.assertIn("No change found", out.getvalue())
            self.assertIn("not added to the job summary", err.getvalue())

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
        # Without its own limit, a slow step cancels the job.
        self.assertRegex(body, r"\n {8}timeout-minutes: [1-9]\n")
        self.assertIn('python scripts/ci/openapi_breaking.py --base "$PRKS_PR_BASE_SHA"', body)


if __name__ == "__main__":
    unittest.main()
