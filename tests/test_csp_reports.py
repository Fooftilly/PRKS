"""``POST /csp-report`` (ASVS 3.4.7): public, bounded, rate-limited, metadata only."""
from __future__ import annotations

import http.client
import json
import os
import sys
import threading
import unittest
from typing import Any
from unittest.mock import patch

_PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _PROJECT)
from run_tests import apply_isolated_test_env  # noqa: E402

apply_isolated_test_env(_PROJECT)

from backend import server as server_module  # noqa: E402
from backend.api import csp_reports  # noqa: E402
from backend.runtime.security_events import Event, Outcome  # noqa: E402
from backend.web import dispatch  # noqa: E402
from backend.web.app import App  # noqa: E402

SECRET = "https://example.test/private-title?q=research%20note"
LEGACY = {"csp-report": {"document-uri": SECRET, "blocked-uri": SECRET, "effective-directive": "script-src-elem",
                         "violated-directive": "script-src-elem 'self'", "script-sample": "alert('note text')",
                         "source-file": SECRET, "line-number": 3}}
REPORTING = [
    {"type": "csp-violation", "url": SECRET, "body": {"documentURL": SECRET, "blockedURL": SECRET,
                                                     "effectiveDirective": "img-src", "sample": "note text"}},
    {"type": "deprecation", "url": SECRET, "body": {"id": "x"}},
    {"type": "csp-violation", "url": SECRET, "body": {"effectiveDirective": "made-up-src"}},
]


class CspReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app = App(bind_host="127.0.0.1", trusted_hosts=frozenset(), auth=object())  # type: ignore[arg-type]
        self.httpd = server_module.make_server(("127.0.0.1", 0), self.app)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.thread.join, 5)
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        budget = patch.object(csp_reports, "_BUDGET", csp_reports._Budget())
        budget.start()
        self.addCleanup(budget.stop)
        record = patch.object(csp_reports.security_events, "record")
        self.record = record.start()
        self.addCleanup(record.stop)
        admit = patch.object(dispatch, "_admit", side_effect=AssertionError("API auth invoked"))
        admit.start()
        self.addCleanup(admit.stop)

    def post(self, body: Any, content_type: str = "application/csp-report",
             headers: dict[str, str] | None = None) -> tuple[int, bytes, Any]:
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=5)
        try:
            conn.request("POST", "/csp-report", body=data,
                         headers={"Content-Type": content_type, **(headers or {})})
            response = conn.getresponse()
            return response.status, response.read(), response.headers
        finally:
            conn.close()

    def recorded(self) -> list[tuple[Any, ...]]:
        return [(call.args[0], call.args[1], call.kwargs) for call in self.record.call_args_list]

    def test_a_report_is_one_event_naming_only_the_directive(self) -> None:
        status, body, headers = self.post(LEGACY)
        self.assertEqual((status, body), (204, b""))
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(self.recorded(), [(Event.CSP_VIOLATION, Outcome.REFUSED, {"reason": "script-src-elem"})])

    def test_reporting_api_lists_record_each_csp_violation(self) -> None:
        status, _body, _headers = self.post(REPORTING, "application/reports+json")
        self.assertEqual(status, 204)
        self.assertEqual([kwargs["reason"] for _e, _o, kwargs in self.recorded()], ["img-src", "other"])
        self.assertNotIn("example.test", repr(self.record.call_args_list))
        self.assertNotIn("note text", repr(self.record.call_args_list))

    def test_a_violated_directive_with_its_sources_keeps_only_the_name(self) -> None:
        self.post({"csp-report": {"violated-directive": "style-src 'self' https://x.test"}})
        self.assertEqual(self.recorded()[0][2], {"reason": "style-src"})

    def test_refusals_record_nothing(self) -> None:
        cases = (
            (LEGACY, "application/json", 415),
            (LEGACY, "text/plain", 415),
            (b"{not json", "application/csp-report", 400),
            (b"[" * 7_000 + b"]" * 7_000, "application/csp-report", 400),
            (json.dumps({**LEGACY, "line": float("nan")}).encode(), "application/csp-report", 400),
            (json.dumps(LEGACY).replace('"script-src-elem"', '"\\ud800"').encode(), "application/csp-report", 400),
            ({"csp-report": "x"}, "application/csp-report", 400),
            ([{"type": "csp-violation"}], "application/reports+json", 400),
            (b"x" * (csp_reports.MAX_REPORT_BYTES + 1), "application/csp-report", 413),
        )
        for body, content_type, expected in cases:
            with self.subTest(content_type=content_type, expected=expected):
                self.assertEqual(self.post(body, content_type)[0], expected)
        self.assertEqual(self.record.call_count, 0)

    def test_reports_past_the_minute_budget_are_answered_and_not_recorded(self) -> None:
        now = [0.0]
        with patch.object(csp_reports, "_BUDGET", csp_reports._Budget(clock=lambda: now[0])):
            for _ in range(csp_reports.REPORTS_PER_MINUTE + 5):
                self.assertEqual(self.post(LEGACY)[0], 204)
            self.assertEqual(self.record.call_count, csp_reports.REPORTS_PER_MINUTE)
            now[0] = 61.0
            with self.assertLogs("prks.server", "WARNING") as logs:
                self.assertEqual(self.post(LEGACY)[0], 204)
        self.assertEqual(logs.output, ["WARNING:prks.server:csp_reports_dropped count=5"])
        self.assertEqual(self.record.call_count, csp_reports.REPORTS_PER_MINUTE + 1)

    def test_every_response_names_the_report_endpoint(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=5)
        try:
            conn.request("GET", "/healthz")
            response = conn.getresponse()
            response.read()
        finally:
            conn.close()
        policy = response.headers["Content-Security-Policy"]
        self.assertIn("report-uri /csp-report", policy)
        self.assertIn("report-to csp", policy)
        self.assertEqual(response.headers["Reporting-Endpoints"], 'csp="/csp-report"')


if __name__ == "__main__":
    unittest.main()
