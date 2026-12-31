"""Pure safeguards for the one-route/one-method Schemathesis scan."""
from __future__ import annotations

import copy
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend.api_contract.openapi import openapi_document
from scripts.ci.scheduled_report import ScanDidNotRun, parse_schemathesis
from scripts.ci.schemathesis_readonly import (
    CLI_TIMEOUT, DOCUMENT, MAX_EXAMPLES, METHOD, OPERATION, ROUTE,
    command, findings_of, read_json, scoped_contract, write_summary,
)


class SchemathesisReadonlyContracts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.generated = openapi_document()
        cls.checked = json.loads(DOCUMENT.read_text(encoding="utf-8"))

    def test_checked_in_published_contract_can_be_narrowed_without_mutations(self):
        selected = scoped_contract(self.checked, self.generated)
        self.assertEqual(set(selected["paths"]), {ROUTE})
        self.assertEqual(set(selected["paths"][ROUTE]), {"get"})
        self.assertEqual(selected["paths"][ROUTE]["get"]["operationId"], OPERATION)
        self.assertEqual(self.generated, openapi_document())
        self.assertIn("post", self.generated["paths"][ROUTE])
        self.assertIn("/api/publishers/{publisher_id}", self.generated["paths"])

    def test_drift_fails_before_any_http_fuzzing(self):
        drift = copy.deepcopy(self.generated)
        drift["info"]["version"] = "wrong"
        with self.assertRaisesRegex(ValueError, "differs"):
            scoped_contract(self.checked, drift)
        drift = copy.deepcopy(self.generated)
        drift["paths"][ROUTE]["get"]["operationId"] = "different"
        with self.assertRaisesRegex(ValueError, "differs"):
            scoped_contract(drift, drift)

    def test_cli_has_hard_method_operation_seed_and_request_caps(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "read-only.json"
            path.write_text("{}", encoding="utf-8")
            args = command(path, "http://127.0.0.1:50271", "st")
            self.assertIn("--include-operation-id", args)
            self.assertEqual(args[args.index("--include-operation-id") + 1], OPERATION)
            self.assertEqual(args[args.index("--include-method") + 1], METHOD)
            self.assertEqual(args[args.index("--max-examples") + 1], str(MAX_EXAMPLES))
            self.assertNotIn("--max-time", args)
            self.assertEqual(args[args.index("--phases") + 1], "examples,fuzzing")
            self.assertLessEqual(MAX_EXAMPLES, 25)
            self.assertLessEqual(CLI_TIMEOUT, 90)
            self.assertIn("--max-failures", args)
            self.assertEqual(args[args.index("--generation-allow-x00") + 1], "false")
            self.assertIn("--max-redirects", args)
            self.assertIn("--seed", args)
            for forbidden in ("POST", "PATCH", "DELETE", "stateful", "coverage"):
                self.assertNotIn(forbidden, args)
            with self.assertRaisesRegex(ValueError, "loopback"):
                command(path, "https://localhost:9000", "st")

    def test_http_probes_reject_unlisted_paths_and_remote_origin(self):
        with self.assertRaisesRegex(ValueError, "loopback"):
            read_json("https://example.com", "/api/publishers?used=1")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            read_json("http://127.0.0.1:5000", "/api/works")

    def test_a_scan_that_never_tested_the_api_has_no_findings_and_is_incomplete(self):
        location = "GET /api/publishers"
        for labels in (["cli_option"], ["schema_loading", "network_error"], []):
            with self.subTest(labels=labels):
                self.assertIsNone(findings_of(labels, location))
        self.assertEqual(findings_of(["cli_option", "unexpected_status"], location),
                         [("unexpected_status", location)])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "summary.json"
            with mock.patch.dict(os.environ, {"PRKS_SCHEMATHESIS_SUMMARY": str(path)}):
                write_summary([], complete=False)
                with self.assertRaises(ScanDidNotRun):
                    parse_schemathesis(path.read_bytes())
                write_summary([("unexpected_status", location)])
                self.assertEqual(parse_schemathesis(path.read_bytes()), {("unexpected_status", location)})


if __name__ == "__main__":
    unittest.main()
