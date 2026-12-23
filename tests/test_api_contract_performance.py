"""Performance-diagnostics wire contract and the Vue client's lockstep keys."""
from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

from openapi_core.testing import MockRequest, MockResponse
from pydantic import ValidationError

from backend.api_contract.boundary import dump_response
from backend.api_contract.openapi import (
    openapi_document,
)
from backend.api_contract.performance import (
    PerformanceCounters,
    PerformanceDiagnosticsReset,
    PerformanceRequestTotals,
    PerformanceRouteStat,
    PerformanceSnapshot,
    PerformanceSpanStat,
)
from backend.runtime.performance import COUNTER_NAMES, reset, snapshot
from tests.openapi_api import served_openapi

_ROOT = Path(__file__).resolve().parents[1]
_CLIENT = _ROOT / "frontend-app" / "src" / "api" / "performance-diagnostics.ts"
_SRC = _ROOT / "frontend-app" / "src"


def _ts_keys(name: str) -> set[str]:
    text = _CLIENT.read_text(encoding="utf-8")
    match = re.search(rf"export const {name} = \[(.*?)\] as const", text, re.S)
    if match is None:
        raise AssertionError(f"missing {name} in {_CLIENT}")
    return set(re.findall(r"'([^']+)'", match.group(1)))


# Every /api/ operation needs the session cookie (components.securitySchemes).
SESSION = {"prks_session": "token"}


class PerformanceDiagnosticsContractTests(unittest.TestCase):
    def setUp(self):
        reset()

    def test_live_snapshot_matches_the_response_model(self):
        body = dump_response(PerformanceSnapshot, snapshot())
        assert isinstance(body, dict)
        self.assertEqual(body["requests"]["total"], 0)
        self.assertEqual(body["routes"], [])
        self.assertEqual(set(body["counters"]), set(COUNTER_NAMES))

    def test_reset_body_is_exact(self):
        self.assertEqual(
            dump_response(PerformanceDiagnosticsReset, {"status": "reset"}),
            {"status": "reset"},
        )
        status = openapi_document()["components"]["schemas"][
            "PerformanceDiagnosticsReset"
        ]["properties"]["status"]
        self.assertEqual(status.get("const"), "reset")
        self.assertNotIn("pattern", status)
        with self.assertRaises(ValidationError):
            PerformanceDiagnosticsReset.model_validate({"status": "cleared"})

    def test_unknown_snapshot_key_is_refused(self):
        raw = snapshot()
        raw["note"] = "secret"
        with self.assertRaises(ValidationError):
            PerformanceSnapshot.model_validate(raw)

    def test_typescript_keys_match_pydantic_fields(self):
        pairs = (
            ("PERFORMANCE_SNAPSHOT_KEYS", PerformanceSnapshot),
            ("PERFORMANCE_REQUEST_KEYS", PerformanceRequestTotals),
            ("PERFORMANCE_ROUTE_KEYS", PerformanceRouteStat),
            ("PERFORMANCE_SPAN_KEYS", PerformanceSpanStat),
            ("PERFORMANCE_COUNTER_KEYS", PerformanceCounters),
            ("PERFORMANCE_RESET_KEYS", PerformanceDiagnosticsReset),
        )
        for const_name, model in pairs:
            with self.subTest(const_name=const_name):
                self.assertEqual(_ts_keys(const_name), set(model.model_fields))
        self.assertEqual(set(PerformanceCounters.model_fields), set(COUNTER_NAMES))

    def test_reset_operation_requires_json(self):
        document = openapi_document()
        operation = document["paths"]["/api/diagnostics/performance/reset"]["post"]
        request_body = operation["requestBody"]
        self.assertTrue(request_body["required"])
        schema = request_body["content"]["application/json"]["schema"]
        self.assertEqual(
            schema["$ref"],
            "#/components/schemas/PerformanceDiagnosticsResetRequest",
        )
        body_schema = document["components"]["schemas"]["PerformanceDiagnosticsResetRequest"]
        self.assertEqual(body_schema["type"], "object")
        self.assertIs(body_schema["additionalProperties"], False)
        self.assertFalse(body_schema.get("properties"))
        self.assertFalse(body_schema.get("required"))
        error_ref = {"$ref": "#/components/schemas/ApiErrorEnvelope"}
        for status in ("400", "411", "413", "415"):
            response = operation["responses"][status]
            if "$ref" in response:  # a refusal every JSON route shares
                response = document["components"]["responses"][response["$ref"].rsplit("/", 1)[1]]
            self.assertEqual(
                response["content"]["application/json"]["schema"],
                error_ref,
            )
        api = served_openapi()
        api.validate_request(
            MockRequest(
                host_url="http://127.0.0.1", cookies=SESSION,
                method="post",
                path="/api/diagnostics/performance/reset",
                data=b"{}",
            )
        )
        with self.assertRaises(Exception):
            api.validate_request(
                MockRequest(
                    host_url="http://127.0.0.1", cookies=SESSION,
                    method="post",
                    path="/api/diagnostics/performance/reset",
                    data=b"{}",
                    content_type="text/plain",
                )
            )

    def test_vue_slice_does_not_persist_queries_or_add_other_frameworks(self):
        text = "\n".join(
            path.read_text(encoding="utf-8")
            for path in _SRC.rglob("*")
            if path.suffix in {".ts", ".vue"}
        )
        self.assertNotIn("persistQueryClient", text)
        feature = _SRC / "features" / "performance-diagnostics"
        feature_text = "\n".join(
            path.read_text(encoding="utf-8")
            for path in feature.rglob("*")
            if path.suffix in {".ts", ".vue"}
        )
        self.assertNotIn("persistQueryClient", feature_text)
        self.assertNotIn("experimental_createPersister", feature_text)
