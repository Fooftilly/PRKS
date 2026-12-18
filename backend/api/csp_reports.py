"""``POST /csp-report``: Content Security Policy violation reports (ASVS 3.4.7).

Public: a browser sends reports without a session. A report becomes one
``csp.violation`` security event that names only the violated directive,
never a URL, a sample or a source position, since those can hold page or
research text. At most :data:`REPORTS_PER_WINDOW` reports per process and
hour are recorded; the rest are answered alike and counted in the error log.
"""

from __future__ import annotations

import atexit
import json
import logging
import threading
import time
from collections.abc import Callable
from typing import Any, Optional

from backend.api_contract.operation import Header, Operation, Param, Reply, body, plain
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from backend.web.dispatch import decode_json
from backend.web.http import Request, Response, error_response
from backend.web.routing import Body, route
from backend.web.routing import Outcome as RouteOutcome
from backend.web.upload_body import TimedBody, UploadTimedOut, single_header

LOGGER = logging.getLogger("prks.server")

PATH = "/csp-report"
ENDPOINT = "csp"
MAX_REPORT_BYTES = 16 * 1024
# Anyone can send reports: a day of them must stay a small part of the smallest daily log share.
REPORTS_PER_WINDOW = 60
WINDOW_SECONDS = 3600.0

# report-uri sends application/csp-report; report-to sends application/reports+json.
_LEGACY = "application/csp-report"
_REPORTING = "application/reports+json"
_DIRECTIVES = frozenset({
    "default-src", "script-src", "script-src-elem", "script-src-attr", "style-src", "style-src-elem",
    "style-src-attr", "img-src", "font-src", "connect-src", "worker-src", "media-src", "frame-src",
    "child-src", "manifest-src", "object-src", "base-uri", "form-action", "frame-ancestors",
})


class _Budget:
    """A fixed one-hour window per process: enough to see a pattern, too few to fill the log."""

    def __init__(self, clock: Callable[[], float] = time.monotonic,
                 timer: Callable[[float, Callable[[], None]], Any] = threading.Timer) -> None:
        self._clock = clock
        self._timer = timer
        self._lock = threading.Lock()
        self._start = clock()
        self._used = 0
        self._dropped = 0
        self._flush_pending = False

    def take(self) -> bool:
        with self._lock:
            now = self._clock()
            ended = 0
            if now - self._start >= WINDOW_SECONDS:
                ended, self._dropped = self._dropped, 0
                self._start, self._used, self._flush_pending = now, 0, False
            if self._used < REPORTS_PER_WINDOW:
                self._used += 1
                taken = True
            else:
                self._dropped += 1
                taken = False
                if not self._flush_pending:
                    self._schedule_flush(now)
        _report(ended)
        return taken

    def _schedule_flush(self, now: float) -> None:
        """Log the count when the window ends, also when no report follows. The caller holds ``_lock``."""
        flush = self._timer(self._start + WINDOW_SECONDS - now, self.window_ended)
        flush.daemon = True
        try:
            flush.start()
        except RuntimeError:
            # No thread can start now: the next drop tries again, and the exit flush logs what is left.
            return
        self._flush_pending = True

    def window_ended(self) -> None:
        with self._lock:
            if self._clock() - self._start < WINDOW_SECONDS:
                return
            ended, self._dropped, self._flush_pending = self._dropped, 0, False
        _report(ended)

    def close(self) -> None:
        """Log the drops of the current window (process exit)."""
        with self._lock:
            ended, self._dropped = self._dropped, 0
        _report(ended)


def _report(dropped: int) -> None:
    if dropped:
        LOGGER.error("csp_reports_dropped count=%s", dropped)


_BUDGET = _Budget()
atexit.register(_BUDGET.close)


def directives(document: object, media_type: str) -> Optional[list[str]]:
    """The directive each report in ``document`` names, or ``None`` when it is not a report."""
    if media_type == _LEGACY:
        if not isinstance(document, dict) or not isinstance(document.get("csp-report"), dict):
            return None
        report = document["csp-report"]
        if not _texts(report, "effective-directive", "violated-directive"):
            return None
        return [_directive(report.get("effective-directive") or report.get("violated-directive"))]
    if not isinstance(document, list):
        return None
    found = []
    for item in document:
        if not isinstance(item, dict) or not isinstance(item.get("body"), dict):
            return None
        if not _texts(item, "type") or not _texts(item["body"], "effectiveDirective"):
            return None
        if item.get("type") == "csp-violation":
            found.append(_directive(item["body"].get("effectiveDirective")))
    return found


def _texts(fields: dict[str, object], *names: str) -> bool:
    """Whether each of ``names`` is a string or absent, as the published schemas require."""
    return all(isinstance(fields.get(name, ""), str) for name in names)


def _directive(value: object) -> str:
    # A violated-directive can carry the whole directive with its sources.
    name = value.split(maxsplit=1)[0].lower() if isinstance(value, str) and value.strip() else ""
    return name if name in _DIRECTIVES else "other"


def _media_type(req: Request) -> Optional[str]:
    raw = single_header(req, "Content-Type")
    if raw is None:
        return None
    kind = raw.split(";", 1)[0].strip().lower()
    return kind if kind in (_LEGACY, _REPORTING) else None


def csp_report(req: Request) -> Response:
    security_events.skip_input_refusal()
    media_type = _media_type(req)
    if media_type is None:
        return error_response(415, "Unsupported Media Type")
    lengths = req.headers.get_all("Content-Length")
    if not lengths:
        return error_response(411, "Length Required")
    raw = single_header(req, "Content-Length")
    if raw is None or not raw.isascii() or not raw.isdigit() or len(raw) > 19:
        return error_response(400, "Bad Request")
    length = int(raw)
    if length > MAX_REPORT_BYTES:
        return error_response(413, "Payload Too Large")
    timed, data = TimedBody(req.body, length), bytearray()
    try:
        while len(data) < length:
            chunk = timed.read(length - len(data))
            if not chunk:
                return error_response(400, "Bad Request")
            data.extend(chunk)
        found = directives(decode_json(bytes(data)), media_type)
    except UploadTimedOut:
        return error_response(408, "Request Timeout")
    except (ValueError, OSError):
        found = None
    if found is None:
        return error_response(400, "Bad Request")
    for name in found:
        if _BUDGET.take():
            security_events.record(Event.CSP_VIOLATION, Outcome.REFUSED, reason=name)
    return Response(204, [("Cache-Control", "no-store")], b"")


_DIRECTIVE_TEXT = {"type": "string"}
LEGACY_REPORT = {
    "type": "object", "required": ["csp-report"],
    "properties": {"csp-report": {"type": "object", "properties": {
        "effective-directive": _DIRECTIVE_TEXT, "violated-directive": _DIRECTIVE_TEXT}}},
}
REPORT_LIST = {
    "type": "array",
    "items": {"type": "object", "required": ["body"], "properties": {
        "type": {"type": "string", "description": "Only csp-violation reports are recorded."},
        "body": {"type": "object", "properties": {"effectiveDirective": _DIRECTIVE_TEXT}}}},
}

_CONTRACT = Operation(
    "cspReport", "Receive a Content Security Policy violation report", "probes",
    {204: Reply("Received. Each report is one csp.violation event naming the directive, within the "
                "per-process limit.", headers={"Cache-Control": Header("Always no-store.")}),
     400: plain("Not a report, an invalid or conflicting Content-Length, or the body ended before Content-Length."),
     408: plain("The body stalled."),
     411: plain("No Content-Length."),
     413: plain(f"Larger than {MAX_REPORT_BYTES} bytes."),
     415: plain("Not application/csp-report or application/reports+json.")},
    request=body(LEGACY_REPORT, "A report-uri report (application/csp-report) or a Reporting API list "
                 "(application/reports+json).", media_type=_LEGACY, alternatives=((_REPORTING, REPORT_LIST),)),
    params=(Param("Content-Length", "header", {"type": "integer", "minimum": 0}, required=True),),
    description="Public: no session. The browser sends it for the report-uri and report-to directives.")

ROUTES = (
    route("POST", PATH, csp_report, Body.STREAM, outcome=RouteOutcome.NO_EFFECT, contract=_CONTRACT),
)
