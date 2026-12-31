"""Hold every live answer of a typed route to its declared contract (#1431).

:func:`checked_routes` wraps each typed route of a :class:`RouteTable` so
that, while a test server serves it:

- the answer's status is one the route's operation documents (its own or a
  shared refusal of ``backend.api_contract.openapi``), with every header that
  status documents as required, and each documented header it sends valid
  against its schema (on HEAD too);
- a JSON answer validates against the documented schema for that status
  (a ``gzip`` Content-Encoding is undone first), and an answer with no body
  is one whose status documents none; a streamed answer is not read, but its
  Content-Type is one the status documents;
- the answer a client got is sent ``Cache-Control: no-store``, and one that
  is not an HTML page carries the CSP ``sandbox`` directive (the page of one
  player on another site has its own policy);
- the JSON body of a request answered with ``2xx`` validates against the
  route's request schema, and a request answered with ``2xx`` without a
  body is one whose body the contract marks optional, so a request model is
  never stricter than what the route accepts.

A violation, or an answer the checker cannot read, is recorded, not
raised, so the route still answers as it would; :class:`ContractCheck` fails the test that saw it. Exceptions a route
raises go to the dispatcher unchecked, and so do the answers the dispatcher
gives before or around a route (admission refusals, the JSON body gate, the
exception mapper): those are the shared ``components.responses``, whose
presence ``tests/test_openapi_document.py`` checks per route.

The paths admission answers itself (sign-in, session, setup) never reach a
route; :meth:`ContractCheck.check_admission` holds the answers a test client
received on them to their contracts.
"""

from __future__ import annotations

import dataclasses
import gzip
import json
import re
from typing import Any, Callable, Literal, Optional

from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

from backend.api.identity import IDENTITY_ROUTES
from backend.api_contract.openapi import openapi_document, openapi_path
from backend.web.app import served_routes
from backend.web.dispatch import CONTENT_SECURITY_POLICY, SANDBOXED_POLICY, resolve_public
from backend.web.http import Request, Response
from backend.web.routing import Match, Route, RouteTable

_ROOT = "urn:prks:openapi"


# Headers the dispatcher adds after the route answers: checked on the answer sent.
_DISPATCHER_HEADERS = frozenset({"prks-library-epoch"})


def _header_value(schema: dict[str, Any], text: str) -> Any:
    """A header is text: an integer schema is checked against the decimal it holds."""
    if schema.get("type") == "integer" and re.fullmatch(r"\s*-?[0-9]+\s*", text):
        return int(text)
    return text

_PLAYER_FRAME = re.compile(r"^GET /api/player-sites/[^/]+(?:/frame)? -> 200$")
# One host in a frame, and nothing else from anywhere.
_PLAYER_POLICY = re.compile(
    r"default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; frame-src https://[a-z0-9.-]+; "
    r"base-uri 'none'; form-action 'none'; frame-ancestors 'self'")


class ContractCheck:
    def __init__(self) -> None:
        self.document = openapi_document()
        self.violations: list[str] = []
        self._table: Optional[RouteTable] = None
        self._served = served_routes()
        self._registry = Registry().with_resource(
            _ROOT, Resource.from_contents(self.document, default_specification=DRAFT202012))
        self._validators: dict[str, Draft202012Validator] = {}
        self._admission = {(one.method, one.pattern): self._operation(one) for one in IDENTITY_ROUTES}

    def _schema_errors(self, schema: dict[str, Any], value: Any) -> list[str]:
        key = json.dumps(schema, sort_keys=True)
        validator = self._validators.get(key)
        if validator is None:
            wrapped = {"$id": "urn:prks:check", "allOf": [_rebase(schema)]}
            validator = Draft202012Validator(wrapped, registry=self._registry)
            self._validators[key] = validator
        return [f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message[:200]}"
                for e in validator.iter_errors(value)][:3]

    def _operation(self, route: Route) -> dict[str, Any]:
        return self.document["paths"][openapi_path(route.pattern)][route.method.lower()]

    def _reply(self, reply: dict[str, Any]) -> dict[str, Any]:
        ref = reply.get("$ref")
        if ref is not None:
            return self.document["components"]["responses"][ref.rsplit("/", 1)[1]]
        return reply

    def check(self, route: Route, request: Request, response: Response) -> None:
        where = f"{route.method} {route.pattern} -> {response.status}"
        try:
            self._check(where, route, request, response)
        except Exception as exc:  # the checker never changes what the route answers
            self.violations.append(f"{where}: could not be checked ({type(exc).__name__}: {exc})")

    def _check(self, where: str, route: Route, request: Request, response: Response) -> None:
        operation = self._operation(route)
        payload = None if response.stream is not None or route.method == "HEAD" else _decoded(response)
        streamed = response.stream is not None and route.method != "HEAD"
        if not self._check_answer(where, operation, response.status, response.header, payload, streamed, "route"):
            return
        body = operation.get("requestBody")
        if body and "application/json" not in body["content"]:
            body = None  # a byte stream (an upload) is not read as JSON
        if 200 <= response.status < 300 and body and request.json_absent and body.get("required"):
            self.violations.append(f"{where}: request had no body, but the contract requires one")
        elif 200 <= response.status < 300 and body and not request.json_absent and request.json is not None:
            schema = body["content"]["application/json"].get("schema")
            if schema is not None:
                for err in self._schema_errors(schema, request.json):
                    self.violations.append(f"{where}: request {err}")

    def _check_answer(self, where: str, operation: dict[str, Any], status: int,
                      header: Callable[[str], Optional[str]], payload: Optional[bytes],
                      streamed: bool = False, which: Literal["all", "route", "dispatcher"] = "all") -> bool:
        """The answer's status, headers and body (``payload`` ``None``: not read); False: undocumented."""
        reply = operation["responses"].get(str(status))
        if reply is None:
            self.violations.append(f"{where}: status not documented")
            return False
        self._check_headers(where, self._reply(reply), header, which)
        content = self._reply(reply).get("content") or {}
        media = (header("Content-Type") or "").split(";", 1)[0].strip().lower()
        if payload is None:
            if streamed and media not in content:
                # A streamed answer is not read here, but its media type is still the documented one.
                self.violations.append(f"{where}: streamed {media or 'answer without Content-Type'} not documented")
            return True
        if payload:
            if media not in content:
                self.violations.append(f"{where}: {media or 'no Content-Type'} not documented")
            elif media == "application/json":
                for err in self._schema_errors(content[media]["schema"], json.loads(payload)):
                    self.violations.append(f"{where}: answer {err}")
        elif "application/json" in content:  # an empty text answer (an empty BibTeX entry) is one
            self.violations.append(f"{where}: no body, but the contract documents JSON")
        elif content and media not in content:
            self.violations.append(f"{where}: empty {media or 'answer without Content-Type'} not documented")
        return True

    def check_admission(self, method: str, path: str, status: int, headers: list[tuple[str, str]],
                        payload: bytes, request_json: Any = None) -> None:
        """An answer to a path admission answers itself (``backend.api.identity``); others are skipped."""
        operation = self._admission.get((method, path.split("?", 1)[0]))
        if operation is None or status == 421:
            # 421: the Host gate refuses before any path is read, as it does for a routed path.
            return
        where = f"{method} {path} -> {status}"

        def header(name: str) -> Optional[str]:
            return next((v for k, v in headers if k.lower() == name.lower()), None)

        try:
            if not self._check_answer(where, operation, status, header, payload):
                return
            body = (operation.get("requestBody") or {}).get("content", {}).get("application/json")
            if 200 <= status < 300 and body is not None and request_json is not None:
                for err in self._schema_errors(body["schema"], request_json):
                    self.violations.append(f"{where}: request {err}")
        except Exception as exc:
            self.violations.append(f"{where}: could not be checked ({type(exc).__name__}: {exc})")

    def _check_headers(self, where: str, reply: dict[str, Any], header: Callable[[str], Optional[str]],
                       which: Literal["all", "route", "dispatcher"] = "all") -> None:
        """Each documented header: present when required, and its value valid against its schema.

        ``which`` "route": the route's own answer, before the dispatcher adds its headers.
        """
        for name, documented in (reply.get("headers") or {}).items():
            added = name.lower() in _DISPATCHER_HEADERS
            if (which == "route" and added) or (which == "dispatcher" and not added):
                continue
            value = header(name)
            if value is None:
                if documented.get("required"):
                    self.violations.append(f"{where}: required header {name} missing")
                continue
            schema = documented.get("schema")
            if schema is not None:
                for err in self._schema_errors(schema, _header_value(schema, value)):
                    self.violations.append(f"{where}: header {name} {err}")

    def _check_private(self, where: str, header: Callable[[str], Optional[str]]) -> None:
        """An answer of the API: ``no-store``, and the sandboxed policy unless it is an HTML page."""
        if header("Cache-Control") != "no-store":
            self.violations.append(f"{where}: Cache-Control {header('Cache-Control')!r}, not no-store")
        page = (header("Content-Type") or "").split(";")[0].strip().lower() == "text/html"
        framed = page and _PLAYER_FRAME.search(where) is not None
        policy = CONTENT_SECURITY_POLICY if page else SANDBOXED_POLICY
        sent = header("Content-Security-Policy") or ""
        if (_PLAYER_POLICY.fullmatch(sent) is None) if framed else (sent != policy):
            kind = "player" if framed else "page" if page else "sandboxed"
            self.violations.append(f"{where}: Content-Security-Policy is not the {kind} policy")

    def check_private_sent(self, method: str, path: str, status: int, headers: list[tuple[str, str]]) -> None:
        """Any answer to an ``/api/`` path or a probe path, refusals and unmatched paths included.

        Only a frontend file the server sent (200 or 304, the shell included) is left out.
        """
        bare = path.split("?", 1)[0]
        if not bare.startswith("/api/"):
            found = resolve_public(self._table or self._served, method, bare)
            if not (isinstance(found, Match) or found.allowed) and method in ("GET", "HEAD") and status in (200, 304):
                return

        def header(name: str) -> Optional[str]:
            return next((v for k, v in headers if k.lower() == name.lower()), None)

        self._check_private(f"{method} {bare} -> {status}", header)

    def check_sent(self, method: str, path: str, status: int, headers: list[tuple[str, str]]) -> None:
        """The headers the dispatcher adds, on the answer a client got from a routed path."""
        if self._table is None:
            return
        match = self._table.resolve(method, path.split("?", 1)[0])
        if not isinstance(match, Match) or match.route.contract is None:
            return
        where = f"{method} {match.route.pattern} -> {status}"

        def header(name: str) -> Optional[str]:
            return next((v for k, v in headers if k.lower() == name.lower()), None)

        reply = self._operation(match.route)["responses"].get(str(status))
        if reply is None:
            return  # reported by the route's own check
        self._check_headers(where, self._reply(reply), header, "dispatcher")

    def wrap(self, table: RouteTable) -> RouteTable:
        self._table = table
        return RouteTable(self._wrap(one) for one in table.routes)

    def _wrap(self, route: Route) -> Route:
        if route.contract is None:
            return route
        handler = route.handler

        def checked(request: Request) -> Response:
            response = handler(request)
            self.check(route, request, response)
            return response

        return dataclasses.replace(route, handler=checked)

    def report(self) -> Optional[str]:
        if not self.violations:
            return None
        return "answers outside the OpenAPI contract:\n  " + "\n  ".join(dict.fromkeys(self.violations))


def _decoded(response: Response) -> bytes:
    """The body as the route meant it: a ``gzip`` Content-Encoding undone."""
    body = response.body or b""
    if body and (response.header("Content-Encoding") or "").strip().lower() == "gzip":
        return gzip.decompress(body)
    return body


def _rebase(schema: Any) -> Any:
    """``#/components/...`` refs point into the document resource."""
    if isinstance(schema, dict):
        return {k: (_ROOT + v if k == "$ref" and isinstance(v, str) and v.startswith("#/") else _rebase(v))
                for k, v in schema.items()}
    if isinstance(schema, list):
        return [_rebase(v) for v in schema]
    return schema
