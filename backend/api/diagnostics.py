"""Diagnostics and the served API description (#1424).

- ``GET /api/diagnostics/performance``: owner-only, this process's request counters
  (``backend.runtime.performance``); ``POST /api/diagnostics/performance/reset``
  ``{"confirm": ...}`` clears them.
- ``GET /api/diagnostics/jobs``: owner-only job diagnostics (§12.4). A
  server started without jobs answers it like any unknown route.
- ``POST /api/client-errors``: a browser error report, logged as metadata
  only (``backend.runtime.log_safety.client_error_log_fields``).
- ``GET /api/openapi.json``: the OpenAPI document of the route table
  (``backend.api_contract.openapi``, #1431).
- ``GET /api/docs``: owner-only API reference page. Swagger UI
  (``frontend/vendor/swagger-ui/``) renders ``/api/openapi.json``.
"""

from __future__ import annotations

import logging
import math
import threading
import time
from collections.abc import Callable
from typing import Any, Optional

from backend.api_contract.openapi import openapi_document
from backend.api_contract.operation import ApiErrorEnvelope, Header, Operation, Reply, body, error, ok, plain
from backend.api_contract.boundary import dump_response, parse_request
from backend.api_contract.client_errors import ClientErrorLogged, ClientErrorReport
from backend.api_contract.jobs import JobDiagnostics
from backend.api_contract.performance import (
    PerformanceDiagnosticsReset,
    PerformanceDiagnosticsResetRequest,
    PerformanceSnapshot,
)
from backend.runtime.log_safety import client_error_log_fields, format_client_error_log
from backend.runtime.performance import reset as reset_performance
from backend.runtime.performance import snapshot as performance_snapshot
from backend.web.http import Request, Response, bytes_response, error_response, json_response
from backend.web.routing import Outcome, Route, route

LOGGER = logging.getLogger("prks.server")


def performance(req: Request) -> Response:
    return json_response(req, 200, dump_response(PerformanceSnapshot, performance_snapshot()))


def performance_reset(req: Request) -> Response:
    if req.json_absent:
        return json_response(req, 400, {"error": "JSON object body required", "code": "invalid_request"})
    _parsed, err = parse_request(PerformanceDiagnosticsResetRequest, req.data)
    if err is not None:
        return json_response(req, 400, err)
    reset_performance()
    return json_response(req, 200, dump_response(PerformanceDiagnosticsReset, {"status": "reset"}))


def jobs(req: Request) -> Response:
    """Owner-only job diagnostics; ``backend.api.session`` admitted the request for ADMIN_LIBRARY."""
    runtime = req.app.jobs
    if runtime is None:
        return error_response(404, "API endpoint not found")
    body = runtime.diagnostics()
    if body is None:
        return json_response(req, 503, {"error": "unavailable", "code": "unavailable"})
    return json_response(req, 200, dump_response(JobDiagnostics, body))


REPORTS_PER_WINDOW = 30
REPORT_WINDOW_SECONDS = 600


class ReportWindows:
    """Error reports per account in a fixed window, counted in this process (T-API-4)."""

    def __init__(self, limit: int = REPORTS_PER_WINDOW, seconds: float = REPORT_WINDOW_SECONDS,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self._limit = limit
        self._seconds = seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._windows: dict[str, tuple[float, int]] = {}

    def admit(self, account: str) -> Optional[int]:
        """``None`` when the report counts; else the seconds until the account's window ends."""
        now = self._clock()
        with self._lock:
            if len(self._windows) > 1024:
                self._windows = {k: w for k, w in self._windows.items() if now - w[0] < self._seconds}
            start, count = self._windows.get(account, (now, 0))
            if now - start >= self._seconds:
                start, count = now, 0
            if count >= self._limit:
                return max(1, math.ceil(start + self._seconds - now))
            self._windows[account] = (start, count + 1)
            return None


REPORTS = ReportWindows()


def client_error(req: Request) -> Response:
    try:
        payload = client_error_log_fields(req.data)
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})
    wait = REPORTS.admit(req.ctx.user_id or "")
    if wait is not None:
        refused = json_response(req, 429, {"error": "too_many_requests"})
        refused.headers.append(("Retry-After", str(wait)))
        return refused
    LOGGER.error(format_client_error_log(payload, request_id=req.request_id))
    return json_response(req, 200, {"status": "logged", "request_id": req.request_id})


def document(req: Request) -> Response:
    return json_response(req, 200, openapi_document())


# The CSP allows no inline script or style, so the page loads its start-up
# script as a file.
API_DOCS_PAGE = b"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>PRKS API reference</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/vendor/swagger-ui/swagger-ui.css">
<link rel="stylesheet" href="/css/api-docs.css">
</head>
<body>
<main id="prks-api-docs"></main>
<script src="/vendor/swagger-ui/swagger-ui-bundle.js"></script>
<script src="/js/api-docs.js"></script>
</body>
</html>
"""
_HTML = "text/html"


def api_docs(req: Request) -> Response:
    return bytes_response(200, API_DOCS_PAGE, _HTML + "; charset=utf-8")


_TAG = "diagnostics"

ROUTES: tuple[Route, ...] = (
    route("GET", "/api/diagnostics/performance", performance, contract=Operation(
        "getPerformanceDiagnostics", "Runtime performance diagnostics snapshot", _TAG,
        {200: ok(PerformanceSnapshot, "Aggregate in-process measurements.")},
        description="Library owner only.")),
    route("POST", "/api/diagnostics/performance/reset", performance_reset, outcome=Outcome.NO_EFFECT, contract=Operation(
        "resetPerformanceDiagnostics", "Clear the in-process performance window", _TAG,
        {200: ok(PerformanceDiagnosticsReset, "Measurements were reset."),
         400: error("No body, or a body that is not an empty object.")},
        request=body(PerformanceDiagnosticsResetRequest,
                     "Empty JSON object. Additional properties are rejected."))),
    route("GET", "/api/diagnostics/jobs", jobs, contract=Operation(
        "getJobDiagnostics", "Job worker and queue diagnostics", _TAG,
        {200: ok(JobDiagnostics, "The embedded worker's state and process-local counters, and the "
                                 "queue's depth and oldest age by job kind and state."),
         404: plain("The server runs without a jobs runtime (test servers only)."),
         503: error("The database cannot be read (unavailable).")})),
    route("POST", "/api/client-errors", client_error, outcome=Outcome.NO_EFFECT, contract=Operation(
        "reportClientError", "Log a browser error as metadata only", _TAG,
        {200: ok(ClientErrorLogged, "Logged."),
         429: Reply(f"The account sent {REPORTS_PER_WINDOW} reports in {REPORT_WINDOW_SECONDS // 60} minutes "
                    "(too_many_requests); nothing is logged.", ApiErrorEnvelope,
                    headers={"Retry-After": Header("Seconds until the window ends.",
                                                   {"type": "string", "pattern": "^[0-9]+$"}, required=True)})},
        request=body(ClientErrorReport,
                     "Every field is optional, and so is the body; a value the log does not take is "
                     "replaced, never refused.", required=False))),
    route("GET", "/api/openapi.json", document, contract=Operation(
        "getOpenApiDocument", "This OpenAPI document", "meta",
        {200: ok({"type": "object"}, "The OpenAPI 3.1 document of every typed route.")})),
    route("GET", "/api/docs", api_docs, contract=Operation(
        "getApiDocs", "The API reference page", "meta",
        {200: ok({"type": "string"}, "An HTML page that renders this document with Swagger UI.",
                 media_type=_HTML)},
        description="Library owner only.")),
)
