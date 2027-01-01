"""Admit one request, run its route and finish its answer (#1424).

The ASGI adapter (:mod:`backend.web.asgi`) calls :func:`begin`,
:func:`dispatch` and :func:`finish` on a request thread for every request:

1. A URL holding NUL is refused (400) before anything else.
2. The Host header must name this server (400 malformed, 421 untrusted).
3. A path outside ``/api/`` is a public route of the table (the probes) or
   a frontend file (``GET``/``HEAD`` only; anything else 405).
4. An ``/api/`` request passes admission (``backend.api.session``; during a
   first run's setup ``backend.api.setup``), which answers the identity
   routes itself and admits every other route with its context.
5. The route table finds the route (404 unknown path, 405 other method),
   the route's body is read (:func:`read_json_body`: one JSON object, else
   one 400/413/415 envelope) and the route runs.
6. A refusal raised in the route is answered as admission answers it, a
   ``NotPortedError`` 501, a ``MalwareRefused`` 422 or 503, a ``ChildBusy`` 503
   with ``Retry-After``, a ``ProcessingUnavailable`` 503, anything else a logged
   500 that names no data.

:func:`finalize` then adds what every answer carries: the security headers
(#1305), HSTS over PRKS's own TLS, ``X-Request-ID``, ``Server-Timing``, the
Library epoch and ``Connection: close`` when request body was left unread.
"""

from __future__ import annotations

import itertools
import json
import logging
import math
import re
from typing import TYPE_CHECKING, Any, NoReturn, Optional, Union
from urllib.parse import unquote

from backend.domain.works.video_sites import player_origins
from backend.runtime import security_events
from backend.runtime.log_safety import safe_error_type, safe_log_id, safe_log_label, safe_route
from backend.runtime.performance import (
    begin_request,
    clear_request,
    finish_request,
    is_excluded_route,
    server_timing_header,
    set_response_bytes,
    set_status,
)
from backend.web.hosts import is_trusted_request_host, json_content_type_allowed, parse_request_host, parse_request_origin
from backend.web.http import Request, Response, error_response, json_response, reply_response
from backend.web.routing import REQUEST_KEY_HEADER, Body, Match, NoRoute, Outcome, Route, RouteTable
from backend.web.static import serve_frontend
from backend.web.upload_body import TimedBody, body_refused

if TYPE_CHECKING:
    from backend.domain.identity.sessions import ValidSession
    from backend.domain.request_outcomes import RequestKey

LOGGER = logging.getLogger("prks.server")

# Sent on every response served over PRKS's own TLS (#1339).
HSTS_VALUE = "max-age=31536000; includeSubDomains"
# Sent on every response (#1305). The policy allows only PRKS's own scripts:
# no inline script or handler, no eval. 'wasm-unsafe-eval' lets the PDF viewer
# compile its PDFium WebAssembly, and blob: workers and images are what that
# viewer makes. No inline style either (ZAP 10055): per-element CSS variables
# go through CSSOM (prksCssVarClass), and the Vue bundle adopts its CSS as a
# constructable stylesheet. Images are PRKS's own too: a video thumbnail or a
# note figure on another site is served as a saved copy (/api/remote-images,
# #1351). The only other sites a page loads are the players of the video
# sites and the outside sources (backend/domain/works/video_sites.py); a player
# of a site the Owner added loads in a page of its own, with its own policy.
# Nothing else may frame PRKS, and no page URL leaves in Referer.
CONTENT_SECURITY_POLICY = "; ".join((
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "media-src 'self' blob:",
    # 'self' is for the frame of a site the Owner added (player_sites.frame_page): it alone may be framed.
    "frame-src 'self' " + " ".join(player_origins()),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    # Browsers that know report-to ignore report-uri; report-to needs HTTPS.
    "report-uri /csp-report",
    "report-to csp",
))
# Data, raw files and errors never run as a page of PRKS's origin when
# opened directly: no script, form, plugin or same-origin access.
SANDBOXED_POLICY = CONTENT_SECURITY_POLICY + "; sandbox"


def security_headers(*, sandbox: bool, framed_policy: Optional[str] = None) -> tuple[tuple[str, str], ...]:
    """The headers every answer carries; ``sandbox`` for an answer that is not a page.

    No other site may load an answer as a subresource (CORP). A page and the
    frontend's files also keep their browsing context group to PRKS's own
    origin (COOP); a sandboxed answer omits it, because browsers refuse to
    show a sandboxed document with COOP. ``framed_policy`` is the policy of
    the one kind of page that PRKS shows in a frame.
    """
    page = () if sandbox else (("Cross-Origin-Opener-Policy", "same-origin"),)
    return (
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "SAMEORIGIN" if framed_policy else "DENY"),
        ("Content-Security-Policy", framed_policy or (SANDBOXED_POLICY if sandbox else CONTENT_SECURITY_POLICY)),
        ("Reporting-Endpoints", 'csp="/csp-report"'),
        ("Referrer-Policy", "no-referrer"),
        ("Cross-Origin-Resource-Policy", "same-origin"),
        *page,
    )


def _is_page(response: Response) -> bool:
    return (response.header("Content-Type") or "").split(";")[0].strip().lower() == "text/html"

#: The largest JSON request body a route reads.
MAX_JSON_BODY_BYTES = 50 * 1024 * 1024
#: The methods PRKS serves; anything else is 501.
METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"})

_UNSTORABLE_TEXT = re.compile("[\x00\ud800-\udfff]")
_JSON_WALK_DONE = object()


# -- request body -------------------------------------------------------------------


class BodyRefused(Exception):
    """The request body was refused; ``response`` says why."""

    def __init__(self, response: Response) -> None:
        super().__init__(response.status)
        self.response = response


def _invalid_request(error: str) -> NoReturn:
    """Refuse a body the route cannot take: the one 400 envelope (``code`` ``invalid_request``)."""
    raise BodyRefused(_bare_json(400, {"error": error, "code": "invalid_request"}))


def _bare_json(status: int, payload: dict[str, Any]) -> Response:
    body = json.dumps(payload).encode("utf-8")
    return Response(status, [("Content-Type", "application/json; charset=utf-8"),
                             ("Vary", "Accept-Encoding"), ("Content-Length", str(len(body)))], body)


def _refuse_non_finite(text: str) -> Any:
    raise ValueError("JSON number out of range")


def _finite_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("JSON number out of range")
    return value


def json_holds_unstorable_text(value: Any) -> bool:
    """NUL or a lone surrogate anywhere in a decoded JSON document (keys included).

    Iterative: the document may be nested as deep as the decoder allows.
    """
    if isinstance(value, str):
        return _UNSTORABLE_TEXT.search(value) is not None
    # One iterator per open container: memory bounded by depth, not width.
    stack: list[Any] = [iter((value,))]
    while stack:
        item = next(stack[-1], _JSON_WALK_DONE)
        if item is _JSON_WALK_DONE:
            stack.pop()
        elif isinstance(item, str):
            if _UNSTORABLE_TEXT.search(item):
                return True
        elif isinstance(item, dict):
            stack.append(itertools.chain.from_iterable(item.items()))
        elif isinstance(item, list):
            stack.append(iter(item))
    return False


def decode_json(payload: bytes | bytearray) -> Any:
    """``payload`` as JSON; ``ValueError`` for anything a route could not store.

    Refused: text that is not UTF-8 JSON, nesting past the decoder's
    recursion limit, ``NaN``/``Infinity`` and numbers past the float range
    (``1e309``; #1304), integers past Python's digit limit, NUL (no
    ``text`` or ``jsonb`` column holds it) and lone surrogates (no column, log
    line or response can carry one).
    """
    try:
        data = json.loads(payload, parse_constant=_refuse_non_finite, parse_float=_finite_float)
    except (ValueError, UnicodeDecodeError, RecursionError) as exc:
        raise ValueError("invalid_json") from exc
    if json_holds_unstorable_text(data):
        raise ValueError("invalid_json")
    return data


def read_json_body(request: Request, session: Optional[ValidSession] = None) -> tuple[Any, bool]:
    """``(document, absent)``: the request's JSON body, read once.

    ``absent`` when neither ``Content-Length`` nor ``Transfer-Encoding`` was
    sent, or ``Content-Length`` is 0. Raises :class:`BodyRefused` for a
    missing or other media type (415), ``Transfer-Encoding`` (411), a bad or
    too large ``Content-Length`` (400/413), a failed or timed-out read, a
    body shorter than its length, or a body that is not JSON (400). The whole read has an absolute deadline, so
    individually timely fragments cannot retain a request worker forever.
    """
    types = request.headers.get_all("Content-Type")
    if len(types) != 1 or not json_content_type_allowed(types[0]):
        LOGGER.info("request_rejected reason=unsupported_media_type request_id=%s",
                    safe_log_id(request.request_id))
        body_refused(request, session=session, reason="unsupported_media_type")
        raise BodyRefused(_bare_json(415, {"error": "unsupported_media_type"}))
    if request.headers.get_all("Transfer-Encoding"):
        body_refused(request, session=session, reason="length_required")
        raise BodyRefused(_bare_json(411, {"error": "length_required"}))
    raw_length = request.headers.get("Content-Length")
    if raw_length is None:
        return {}, True
    try:
        content_length = int(raw_length)
    except (TypeError, ValueError):
        content_length = -1
    if content_length < 0:
        body_refused(request, session=session, reason="invalid_content_length")
        _invalid_request("invalid Content-Length")
    if content_length > MAX_JSON_BODY_BYTES:
        body_refused(request, session=session, reason="request_too_large")
        raise BodyRefused(_bare_json(413, {"error": "request_too_large"}))
    if content_length == 0:
        return {}, True
    try:
        timed = TimedBody(request.body, content_length)
        payload = bytearray()
        while len(payload) < content_length:
            chunk = timed.read(content_length - len(payload))
            if not chunk:
                break
            payload.extend(chunk)
    except Exception:
        _invalid_request("request_read_failed")
    if len(payload) < content_length:
        _invalid_request("request_read_failed")
    try:
        return decode_json(payload), False
    except ValueError:
        body_refused(request, session=session, reason="invalid_json")
        _invalid_request("invalid_json")


def read_json_object(request: Request) -> None:
    """Read a JSON route's body into ``request.json``: an object, or ``{}`` when absent."""
    data, absent = read_json_body(request)
    if not isinstance(data, dict):
        _invalid_request("JSON object body required")
    request.json, request.json_absent = data, absent


# -- the request's lifecycle --------------------------------------------------------


def begin(request: Request) -> None:
    """Start the request's performance record (``/api/`` requests only) and its security event scope."""
    security_events.begin_request(request.request_id or "")
    try:
        path = request.path or "/"
        if path.startswith("/api/"):
            route = safe_route(path)
            begin_request(request.method or "GET", route,
                          excluded=is_excluded_route(route) or is_excluded_route(path))
    except Exception:
        pass


def finish(request: Request) -> None:
    """Close the request's performance record."""
    try:
        finish_request(request_id=request.request_id or "")
    except Exception:
        pass
    try:
        clear_request()
    except Exception:
        pass
    security_events.end_request()


def _rejected(request: Request, status: int, error: str, reason: str) -> Response:
    LOGGER.info("request_rejected reason=%s request_id=%s",
                safe_log_label(reason), safe_log_id(request.request_id))
    return json_response(request, status, {"error": error})


def _refused(request: Request, status: int, error: str, reason: str) -> Response:
    """A request a control refused before any route: also a security event."""
    security_events.record(security_events.Event.REQUEST_REFUSED, security_events.Outcome.REFUSED, reason=reason)
    return _rejected(request, status, error, reason)


def _url_holds_nul(target: str) -> bool:
    """NUL in the request target, raw or after the one percent-decode routes apply.

    One round only: ``%2500`` is the literal text ``%00`` to every route
    (``parse_qs`` and ``unquote`` each decode once), a valid search.
    """
    return "\x00" in target or "\x00" in unquote(target)


def _check_host(request: Request) -> Optional[Response]:
    hosts = request.headers.get_all("Host")
    if len(hosts) != 1:
        return _refused(request, 400, "invalid_host", "invalid_host")
    parsed = parse_request_host(hosts[0])
    if parsed is None:
        return _refused(request, 400, "invalid_host", "invalid_host")
    hostname, _port = parsed
    app = request.app
    if not is_trusted_request_host(hostname, bind_host=app.bind_host, extra_hosts=app.trusted_hosts):
        return _refused(request, 421, "untrusted_host", "untrusted_host")
    request.host = parsed
    return None


def dispatch(request: Request) -> Response:
    """The answer to ``request``, its headers not yet finalized (:func:`finalize`)."""
    if request.method not in METHODS:
        return error_response(501, "Unsupported method")
    if _url_holds_nul(request.target):
        # Before any route or static file: no identifier or query PRKS
        # stores can hold NUL, psycopg refuses to bind one and os.path
        # refuses it for a static file.
        answer = _refused(request, 400, "invalid_request", "url_nul")
        answer.close = True
        return answer
    refused = _check_host(request)
    if refused is not None:
        return refused
    if not request.path.startswith("/api/"):
        return _public(request)
    found = request.app.routes.resolve(request.method, request.path)
    matched = found.route if isinstance(found, Match) else None
    admitted = _admit(request, matched)
    if admitted is not None:
        return admitted
    if not isinstance(found, Match):
        if found.allowed:
            answer = error_response(405, "Method Not Allowed")
            answer.headers.append(("Allow", ", ".join(found.allowed)))
            return answer
        return error_response(404, "API endpoint not found")
    return _run(request, found)


def _public(request: Request) -> Response:
    """A probe (a public route of the table), else a frontend file.

    Only a route outside ``/api/`` answers here: the path is decoded to
    recognize ``/%72eadyz``, so ``/%61pi/...`` decodes to an API path that
    never went through admission and must not reach its handler.
    """
    found = resolve_public(request.app.routes, request.method, request.path)
    if isinstance(found, Match):
        return found.route.handler(request)
    if found.allowed:
        answer = error_response(405, "Method Not Allowed")
        answer.headers.append(("Allow", ", ".join(found.allowed)))
        return answer
    if request.method in ("GET", "HEAD"):
        return serve_frontend(request)
    return error_response(405, "Method Not Allowed")


def api_route(routes: RouteTable, method: str, path: str) -> Optional[Route]:
    """The ``/api/`` route that :func:`dispatch` gives this request, if any."""
    if not path.startswith("/api/"):
        return None
    found = routes.resolve(method, path)
    return found.route if isinstance(found, Match) else None


def resolve_public(routes: RouteTable, method: str, path: str) -> Union[Match, NoRoute]:
    """The public route (a probe) that owns ``path`` outside ``/api/``: decoded, without a trailing slash."""
    normalized = unquote(path).rstrip("/") or "/"
    found = routes.resolve(method, normalized)
    if isinstance(found, Match):
        return NoRoute() if _is_api_pattern(found.route.pattern) else found
    return NoRoute() if _is_api_pattern(normalized) else found


def _is_api_pattern(pattern: str) -> bool:
    return pattern == "/api" or pattern.startswith("/api/")


def _admit(request: Request, route: Optional[Route]) -> Optional[Response]:
    """Authentication admission for an ``/api/`` request (L-ID-1 #626).

    ``None`` to run the route, with ``request.context`` and the epoch set;
    else the answer. ``backend.api.session`` answers the identity routes
    and admits every other route only for a live session with the route's
    capability and, for a Library mutation, the Library's current epoch. A
    server started without identity fails closed: every ``/api/`` request
    is answered 503, never served without an actor (PG-C2 #641).
    """
    from backend.api import session as session_api
    from backend.api import setup as setup_api

    refusal: list[Response] = []

    def read_json(session: Optional[ValidSession]) -> object:
        try:
            data, _absent = read_json_body(request, session)
        except BodyRefused as exc:
            refusal.append(exc.response)
            return session_api.ANSWERED
        return data

    def answered(outcome: Union[session_api.Reply, object, None]) -> Optional[Response]:
        if refusal:
            return refusal[0]
        if isinstance(outcome, session_api.Reply):
            return _session_reply(request, outcome)
        return None

    assert request.host is not None
    http_request = session_api.HttpRequest(
        method=request.method,
        path=request.path,
        headers=request.headers,
        peer=request.peer[0],
        request_host=request.host,
        scheme=request.scheme,
        parse_origin=parse_request_origin,
        read_json=read_json,
        route_fences_epoch=True,
        recalls_outcome=route is not None and route.recalls_outcome,
        needs_step_up=route is not None and route.step_up,
        routed=route is not None,
    )
    app = request.app
    if app.setup is not None:
        # The setup phase of a first run (#612): only /api/setup answers.
        reply = setup_api.handle_setup_phase(app.setup, http_request)
        return answered(reply) or error_response(404, "API endpoint not found")
    if app.auth is None:
        return _rejected(request, 503, "identity_not_started", "identity_not_started")
    reply = setup_api.handle_after_setup(http_request)
    if reply is not None:
        return answered(reply) or error_response(404, "API endpoint not found")
    outcome = session_api.handle(app.auth, http_request)
    if isinstance(outcome, session_api.Admitted):
        request.library_epoch = outcome.epoch
        request.context = outcome.context
        return None
    return answered(outcome) or error_response(404, "API endpoint not found")


def _session_reply(request: Request, reply: Any) -> Response:
    """A ``backend.api.session.Reply``."""
    if reply.status >= 400:
        LOGGER.info("request_rejected reason=%s request_id=%s",
                    safe_log_label(str(reply.body.get("error", ""))), safe_log_id(request.request_id))
    return reply_response(reply.status, reply.body, reply.headers)


def _run(request: Request, found: Match) -> Response:
    request.params = found.params
    try:
        if found.route.body_kind is Body.JSON:
            read_json_object(request)
        if found.route.outcome is Outcome.KEYED:
            answer = run_keyed(request, found)
        else:
            answer = found.route.handler(request)
    except BodyRefused as exc:
        return exc.response
    except Exception as exc:
        return internal_error(request, exc)
    if request.request_key is not None and not request.request_key.claimed and 200 <= answer.status < 300:
        # A keyed route that succeeded without recording its outcome would let a retry repeat it.
        return internal_error(request, RuntimeError("keyed route answered without claiming its request key"))
    return answer


def run_keyed(request: Request, found: Match) -> Response:
    """The keyed route's answer, run while its key is held, so an overlapping duplicate waits and replays.

    Admission left the epoch fence here. A recorded answer is returned
    before it, in the epoch of the snapshot that read it: a replay validates
    nothing and prepares nothing, so maintenance or a restore since the commit
    cannot refuse it. An unused key meets the fence before the route runs.
    """
    from backend.domain import request_outcomes

    key = read_request_key(request, found.route.pattern)
    db, ctx = request.actor
    with request_outcomes.held(db, ctx, key.key):
        epoch = request_outcomes.recall(db, ctx, key)
        if key.recorded is not None:
            request.library_epoch = epoch
            return json_response(request, 200, key.recorded)
        request.library_epoch = request_outcomes.fence(db, ctx)
        return found.route.handler(request)


def read_request_key(request: Request, pattern: str) -> RequestKey:
    """Read a keyed route's ``PRKS-Request-Key`` into ``request.request_key``; 400 without one UUID."""
    from backend.domain import request_outcomes

    values = request.headers.get_all(REQUEST_KEY_HEADER)
    key = request_outcomes.parse_key(values[0].strip()) if len(values) == 1 else None
    if key is None:
        _invalid_request(f"{REQUEST_KEY_HEADER} must be one UUID")
    route = f"{request.method} {pattern}"
    request.request_key = request_outcomes.RequestKey(
        key, route, request_outcomes.request_sha256(route, request.params, request.json))
    return request.request_key


DOCUMENT_PROCESSING_BUSY = "DOCUMENT_PROCESSING_BUSY"
DOCUMENT_PROCESSING_UNAVAILABLE = "DOCUMENT_PROCESSING_UNAVAILABLE"


def document_processing_busy(request: Request) -> Response:
    """503: no document child could start in time; nothing was decided about the file."""
    return json_response(request, 503, {"error": "Document processing is busy. Try again.",
                                        "code": DOCUMENT_PROCESSING_BUSY}, headers=(("Retry-After", "5"),))


def internal_error(request: Request, exc: Optional[BaseException] = None) -> Response:
    """The answer to ``exc`` raised in an admitted route (or a bare 500).

    A refusal or a mapped database error keeps its own status (§5.4, §9.4);
    a documented gap of the PostgreSQL Library is 501, never a fallback
    (PG-C1 #640). Anything else is logged by type and route only.
    """
    if exc is not None and request.context is not None:
        from backend.api import session as session_api
        from backend.domain.identity.authorization import AccessRefused
        from backend.domain.objects.malware_scan import MalwareRefused
        from backend.library import NotPortedError
        from backend.runtime.restricted_process import ChildBusy, ProcessingUnavailable
        from backend.storage.objects import StorageFull

        if isinstance(exc, NotPortedError):
            return not_ported(request, str(exc))
        if isinstance(exc, MalwareRefused):
            return json_response(request, exc.status, {"error": exc.message, "code": exc.code})
        if isinstance(exc, ChildBusy):
            return document_processing_busy(request)
        if isinstance(exc, ProcessingUnavailable):
            return json_response(request, 503, {"error": "This server cannot read documents.",
                                                "code": DOCUMENT_PROCESSING_UNAVAILABLE})
        if isinstance(exc, StorageFull):
            LOGGER.error("storage_full route=%s", request.log_fields()["route"])
            return json_response(request, 507, {"error": "The disk of the server is full. Nothing was saved.",
                                                "code": "STORAGE_FULL"})
        reply = session_api.route_failure(exc, request.context)
        if reply is not None:
            if isinstance(exc, AccessRefused):
                # Admission's epoch may be stale by now (a restore since);
                # the client re-reads it from /api/session.
                request.library_epoch = None
            return _session_reply(request, reply)
    if exc is not None:
        from backend.domain.identity.authorization import record_privilege_refusal

        ctx = request.context
        record_privilege_refusal(exc, None if ctx is None else ctx.user_id, None if ctx is None else ctx.library_id)
    fields = request.log_fields()
    if exc is not None:
        LOGGER.error(
            "unhandled_api_error method=%s route=%s request_id=%s error_type=%s",
            fields["method"], fields["route"], fields["request_id"], safe_error_type(exc),
            exc_info=exc,
        )
    else:
        LOGGER.error("internal_error method=%s route=%s request_id=%s",
                     fields["method"], fields["route"], fields["request_id"])
    return json_response(request, 500, {"error": "internal_error", "request_id": request.request_id})


def not_ported(request: Request, message: str) -> Response:
    """501 ``not_ported``: a route the PostgreSQL Library does not serve yet."""
    return json_response(request, 501, {"error": message, "code": "not_ported", "request_id": request.request_id})


# -- the answer's head --------------------------------------------------------------


def _declares_body(request: Request) -> bool:
    if request.headers.get_all("Transfer-Encoding"):
        return True
    raw = request.headers.get("Content-Length")
    return raw is not None and raw.strip() not in ("", "0")


def finalize(request: Request, response: Response) -> Response:
    """Add the headers every answer carries, and log it (metadata only)."""
    if response.status == 400:
        security_events.record_input_refusal()
    try:
        set_status(int(response.status))
        length = response.header("Content-Length")
        if length is not None:
            set_response_bytes(int(length))
    except Exception:
        pass
    headers = response.headers
    try:
        timing = server_timing_header()
        if timing:
            headers.append(("Server-Timing", timing))
    except Exception:
        pass
    if request.request_id:
        headers.append(("X-Request-ID", request.request_id))
    if request.library_epoch is not None:  # set only by an authenticated process's admission
        from backend.api.session import EPOCH_HEADER

        headers.append((EPOCH_HEADER, str(request.library_epoch)))
    if not response.public:
        # Private answers never enter a browser or shared cache, whatever a handler set.
        headers[:] = [(name, value) for name, value in headers if name.lower() != "cache-control"]
        headers.append(("Cache-Control", "no-store"))
    # Every response declares its own Content-Type; no response may be
    # re-interpreted as HTML by MIME sniffing. Framing, CSP and Referer
    # limits ride on every answer too (#1305).
    headers.extend(security_headers(sandbox=not response.public and not _is_page(response),
                                    framed_policy=response.framed_policy))
    if request.scheme == "https":
        # Served over PRKS's own TLS (#1339): browsers keep to https for a
        # year, on every name below this host too (PRKS needs a host of its own).
        headers.append(("Strict-Transport-Security", HSTS_VALUE))
    if not response.close and _declares_body(request) and not request.body.consumed:
        # Unread body bytes must never be parsed as the next request.
        response.close = True
    if response.close and response.header("Connection") is None:
        headers.append(("Connection", "close"))
    fields = request.log_fields()
    LOGGER.debug("request_access method=%s route=%s status=%s request_id=%s",
                 fields["method"], fields["route"], response.status, fields["request_id"])
    return response
