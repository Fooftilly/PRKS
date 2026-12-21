"""``POST /csp-report`` (ASVS 3.4.7): public, bounded, rate-limited, metadata only."""
from __future__ import annotations

import http.client
import io
import json
import os
import sys
import threading
import unittest
from email.message import Message
from types import SimpleNamespace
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


class _Timers:
    """Records each timer the budget starts instead of running it."""

    def __init__(self) -> None:
        self.started: list[tuple[float, Any]] = []

    def __call__(self, delay: float, fn: Any) -> Any:
        recorder = self

        class _Started:
            daemon = False

            def start(self) -> None:
                recorder.started.append((delay, fn))

        return _Started()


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

    def test_the_published_contract_accepts_each_format_under_its_own_media_type(self) -> None:
        from jsonschema import Draft202012Validator

        with open(os.path.join(_PROJECT, "docs", "api", "openapi.json"), encoding="utf-8") as handle:
            spec = json.load(handle)
        content = spec["paths"]["/csp-report"]["post"]["requestBody"]["content"]
        self.assertEqual(set(content), {"application/csp-report", "application/reports+json"})
        for media_type, report, other in (("application/csp-report", LEGACY, REPORTING),
                                          ("application/reports+json", REPORTING, LEGACY)):
            with self.subTest(media_type=media_type):
                validator = Draft202012Validator(content[media_type]["schema"])
                self.assertEqual(list(validator.iter_errors(report)), [])
                self.assertNotEqual(list(validator.iter_errors(other)), [])
                self.assertEqual(self.post(report, media_type)[0], 204)
                self.assertEqual(self.post(other, media_type)[0], 400)
        wrong_types = (
            ("application/csp-report", {"csp-report": {"effective-directive": 7}}),
            ("application/csp-report", {"csp-report": {"violated-directive": ["img-src"]}}),
            ("application/reports+json", [{"type": "csp-violation", "body": {"effectiveDirective": True}}]),
            ("application/reports+json", [{"type": 3, "body": {}}]),
            ("application/reports+json", [REPORTING[0], {"type": "csp-violation", "body": {"effectiveDirective": 1}}]),
        )
        self.record.reset_mock()
        for media_type, report in wrong_types:
            with self.subTest(media_type=media_type, report=report):
                validator = Draft202012Validator(content[media_type]["schema"])
                self.assertNotEqual(list(validator.iter_errors(report)), [])
                self.assertEqual(self.post(report, media_type)[0], 400)
        self.assertEqual(self.recorded(), [])

    def test_another_method_is_405_naming_post(self) -> None:
        for method in ("GET", "HEAD", "PUT", "DELETE"):
            with self.subTest(method=method):
                conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=5)
                try:
                    conn.request(method, "/csp-report")
                    response = conn.getresponse()
                    response.read()
                finally:
                    conn.close()
                self.assertEqual((response.status, response.headers["Allow"]), (405, "POST"))
        self.assertEqual(self.recorded(), [])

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

    def test_a_body_that_ends_before_its_length_is_400_and_takes_no_budget(self) -> None:
        data = json.dumps(LEGACY).encode()
        headers = Message()
        headers["Content-Type"] = "application/csp-report"
        headers["Content-Length"] = str(len(data) + 10)
        body = SimpleNamespace(settimeout=lambda _seconds: None, read1=io.BytesIO(data).read1)
        response = csp_reports.csp_report(SimpleNamespace(headers=headers, body=body))  # type: ignore[arg-type]
        self.assertEqual(response.status, 400)
        self.assertEqual(self.record.call_count, 0)
        self.assertEqual(csp_reports._BUDGET._used, 0)

    def test_a_missing_length_is_411_and_an_invalid_or_repeated_length_is_400(self) -> None:
        data = json.dumps(LEGACY).encode()
        for lengths, expected in (([], 411), (["abc"], 400), (["-1"], 400), (["\u0661"], 400), (["1" * 20], 400),
                                  ([str(len(data)), str(len(data))], 400), ([str(len(data))], 204)):
            with self.subTest(lengths=lengths):
                headers = Message()
                headers["Content-Type"] = "application/csp-report"
                for value in lengths:
                    headers["Content-Length"] = value
                body = SimpleNamespace(settimeout=lambda _seconds: None, read1=io.BytesIO(data).read1)
                response = csp_reports.csp_report(SimpleNamespace(headers=headers, body=body))  # type: ignore[arg-type]
                self.assertEqual(response.status, expected)
                self.assertEqual(csp_reports._BUDGET._used, 1 if expected == 204 else 0)

    def test_the_server_joins_matching_lengths_and_refuses_conflicting_ones(self) -> None:
        data = json.dumps(LEGACY).encode()
        for lengths, expected in (((len(data), len(data)), 204), ((len(data), len(data) + 1), 400)):
            with self.subTest(lengths=lengths):
                conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=5)
                try:
                    conn.putrequest("POST", "/csp-report")
                    conn.putheader("Content-Type", "application/csp-report")
                    for length in lengths:
                        conn.putheader("Content-Length", str(length))
                    # The server refuses conflicting lengths at the head: a body sent after that can meet a reset.
                    conn.endheaders(data if expected == 204 else None)
                    response = conn.getresponse()
                    response.read()
                finally:
                    conn.close()
                self.assertEqual(response.status, expected)
        self.assertEqual(self.record.call_count, 1)

    def test_a_flush_timer_that_cannot_start_keeps_the_count_and_the_next_drop_retries(self) -> None:
        now, timers, failures = [0.0], _Timers(), [RuntimeError("can't start new thread")]

        def timer(delay: float, fn: Any) -> Any:
            started = timers(delay, fn)
            if failures:
                failure = failures.pop()

                def refuse() -> None:
                    raise failure

                started.start = refuse
            return started

        budget = csp_reports._Budget(clock=lambda: now[0], timer=timer)
        with patch.object(csp_reports, "_BUDGET", budget):
            for _ in range(csp_reports.REPORTS_PER_WINDOW + 2):
                self.assertEqual(self.post(LEGACY)[0], 204)
        self.assertEqual(len(timers.started), 1)
        now[0] = 3600.0
        with self.assertLogs("prks.server", "ERROR") as logs:
            timers.started[0][1]()
            budget.close()
        self.assertEqual(logs.output, ["ERROR:prks.server:csp_reports_dropped count=2"])

    def test_reports_past_the_hour_budget_are_answered_and_not_recorded(self) -> None:
        now = [0.0]
        with patch.object(csp_reports, "_BUDGET", csp_reports._Budget(clock=lambda: now[0], timer=_Timers())):
            for _ in range(csp_reports.REPORTS_PER_WINDOW + 5):
                self.assertEqual(self.post(LEGACY)[0], 204)
            self.assertEqual(self.record.call_count, csp_reports.REPORTS_PER_WINDOW)
            now[0] = 3601.0
            with self.assertLogs("prks.server", "ERROR") as logs:
                self.assertEqual(self.post(LEGACY)[0], 204)
        self.assertEqual(logs.output, ["ERROR:prks.server:csp_reports_dropped count=5"])
        self.assertEqual(self.record.call_count, csp_reports.REPORTS_PER_WINDOW + 1)

    def test_drops_are_logged_once_when_the_window_ends_with_no_later_report(self) -> None:
        now, timers = [0.0], _Timers()
        budget = csp_reports._Budget(clock=lambda: now[0], timer=timers)
        with patch.object(csp_reports, "_BUDGET", budget):
            now[0] = 10.0
            for _ in range(csp_reports.REPORTS_PER_WINDOW + 5):
                self.assertEqual(self.post(LEGACY)[0], 204)
        self.assertEqual([delay for delay, _fn in timers.started], [3590.0])
        now[0] = 3600.0
        with self.assertLogs("prks.server", "ERROR") as logs:
            timers.started[0][1]()
            budget.take()
            budget.close()
        self.assertEqual(logs.output, ["ERROR:prks.server:csp_reports_dropped count=5"])

    def test_drops_of_the_current_window_are_logged_at_exit(self) -> None:
        budget = csp_reports._Budget(clock=lambda: 0.0, timer=_Timers())
        for _ in range(csp_reports.REPORTS_PER_WINDOW + 2):
            budget.take()
        with self.assertLogs("prks.server", "ERROR") as logs:
            budget.window_ended()
            budget.close()
            budget.close()
        self.assertEqual(logs.output, ["ERROR:prks.server:csp_reports_dropped count=2"])

    def test_a_day_of_recorded_reports_fits_in_a_small_part_of_the_smallest_daily_share(self) -> None:
        from backend.runtime import security_events

        token = security_events._REQUEST_ID.set("f" * 32)
        try:
            with patch.object(security_events._STATE, "process", "web"):
                longest = max(len(security_events.line(security_events.Event.CSP_VIOLATION,
                                                       security_events.Outcome.REFUSED, reason=name).encode())
                              for name in (*csp_reports._DIRECTIVES, "other"))
        finally:
            security_events._REQUEST_ID.reset(token)
        per_day = 24 * 3600 / csp_reports.WINDOW_SECONDS * csp_reports.REPORTS_PER_WINDOW
        self.assertLessEqual(per_day * longest, security_events.MIN_DAILY_BYTES / 4)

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
