"""The one OpenAPI 3.1 document, built from the route table (#1431).

Every route of ``backend.api.ROUTES`` that declares a ``contract``
(:class:`backend.api_contract.operation.Operation`) is one operation here.
Schemas are generated from the Pydantic boundary models in
``backend/api_contract/``, so a route, its models and its description come
from one declaration. ``GET /api/openapi.json`` serves this document and
``docs/api/openapi.json`` is its checked-in copy (the TypeScript types and
the Schemathesis runs read that file).

The builder adds the answers every route of a kind can send, so routes
declare only their own:

- a JSON body route: ``400 invalid_request`` (not one JSON object),
  ``411 length_required`` (sent with ``Transfer-Encoding``), ``413 request_too_large`` and ``415 unsupported_media_type``
  (``backend.web.dispatch.read_json_body``);
- an ``/api/`` route: admission (``backend/api/session.py``): ``401``
  without a live session, ``403`` without the capability or from another
  Origin (or ``step_up_required`` on a route that needs a step-up), ``503`` when the Library is unavailable or in maintenance; a
  mutation also ``400 LIBRARY_EPOCH_REQUIRED`` and ``409`` for another
  Library epoch.
"""

from __future__ import annotations

import functools
from typing import Any, Callable, Iterable, Optional

from pydantic import BaseModel, TypeAdapter

from backend.api_contract.errors import ApiErrorEnvelope
from backend.api_contract.operation import EPOCH_SCHEMA, JSON, Operation, Param, Reply, RequestBody, Schema
from backend.domain.identity.secret_tokens import HOST_PREFIX, SESSION_COOKIE, SIGN_IN_COOKIE
from backend.web.routing import REQUEST_KEY_HEADER, Outcome, compile_pattern

CONTRACT_VERSION = "0.2.0"
REF = "#/components/schemas/{model}"

EPOCH_HEADER = "PRKS-Library-Epoch"
SESSION_SCHEME = "session"
HTTPS_SESSION_SCHEME = "httpsSession"
SIGN_IN_SCHEME = "signIn"
HTTPS_SIGN_IN_SCHEME = "httpsSignIn"

# The answers every route of a kind can send: components.responses.
_SHARED: dict[str, str] = {
    "InvalidRequest": "The body is not one JSON object, or not JSON (invalid_request).",
    "LengthRequired": "The body was sent with Transfer-Encoding, not Content-Length (length_required).",
    "RequestTooLarge": "The body is larger than the JSON body limit (request_too_large).",
    "UnsupportedMediaType": "No or another Content-Type than application/json (unsupported_media_type).",
    "NotAuthenticated": "No live session (not_authenticated).",
    "Forbidden": "The session's role lacks the route's capability, or the Origin is not allowed.",
    "ForbiddenOrStepUp": ("The session's role lacks the route's capability, the Origin is not allowed, or no "
                          "passkey or recovery code was proved in the last 5 minutes (step_up_required: "
                          "POST /api/account/step-up, then send it again)."),
    "Unavailable": "The Library is unavailable (unavailable).",
    "UnavailableOrMaintenance": "The Library is unavailable or in maintenance (unavailable, MAINTENANCE).",
    "EpochRequired": "No or a malformed PRKS-Library-Epoch header (LIBRARY_EPOCH_REQUIRED).",
    "BadRequest": ("The body is not one JSON object, or not JSON (invalid_request), or no or a "
                   "malformed PRKS-Library-Epoch header (LIBRARY_EPOCH_REQUIRED)."),
    "EpochChanged": "PRKS-Library-Epoch names another epoch than the Library's (LIBRARY_EPOCH_CHANGED).",
}


# The body of every shared answer.
_ENVELOPE = {"$ref": REF.format(model="ApiErrorEnvelope")}


class SchemaConflict(ValueError):
    """Two different schemas were published under one component name."""


class _Components:
    def __init__(self) -> None:
        self.schemas: dict[str, Any] = {}

    def _add(self, name: str, body: dict[str, Any]) -> None:
        body = {k: v for k, v in body.items() if k != "title"}  # the component name says it
        known = self.schemas.get(name)
        if known is not None and known != body:
            raise SchemaConflict(f"two different schemas are named {name!r}")
        self.schemas[name] = body

    def _fold(self, schema: dict[str, Any]) -> dict[str, Any]:
        for name, body in (schema.pop("$defs", None) or {}).items():
            self._add(name, body)
        return schema

    def ref(self, spec: Schema) -> dict[str, Any]:
        """The JSON Schema for ``spec``, its named models folded into components."""
        if isinstance(spec, dict):
            return dict(spec)
        if isinstance(spec, type) and issubclass(spec, BaseModel):
            schema = self._fold(spec.model_json_schema(ref_template=REF))
            name = spec.__name__
            self._add(name, schema)
            return {"$ref": REF.format(model=name)}
        return self._fold(TypeAdapter(spec).json_schema(ref_template=REF))


def openapi_path(pattern: str) -> str:
    """The OpenAPI path of a route pattern: ``{name:path}`` is ``{name}``."""
    return _template(pattern, lambda name: "{" + name + "}")


def _template(pattern: str, parameter: Callable[[str], str]) -> str:
    return "/" + "/".join(one.literal if one.literal is not None else parameter(one.name)
                          for one in compile_pattern(pattern))


def _content(components: _Components, media_type: str | tuple[str, ...], spec: Schema) -> dict[str, Any]:
    schema = components.ref(spec)
    types = (media_type,) if isinstance(media_type, str) else media_type
    return {one: {"schema": dict(schema)} for one in types}


def _reply(components: _Components, reply: Reply) -> dict[str, Any]:
    out: dict[str, Any] = {"description": reply.description}
    if reply.headers:
        out["headers"] = {name: {"description": h.description, "schema": dict(h.schema),
                                 **({"required": True} if h.required else {})}
                          for name, h in reply.headers.items()}
    if reply.schema is not None:
        out["content"] = _content(components, reply.media_type, reply.schema)
        if reply.line_schema is not None:
            for media in out["content"].values():
                media["x-line-schema"] = components.ref(reply.line_schema)
    return out


_OPTIONAL_JSON = "Left out, the request still sends Content-Type: application/json (else 415)."


def _request(components: _Components, request: RequestBody) -> dict[str, Any]:
    content = _content(components, request.media_type, request.schema)
    for media_type, schema in request.alternatives:
        content.update(_content(components, media_type, schema))
    out: dict[str, Any] = {"required": request.required, "content": content}
    description = request.description
    if not request.required and request.media_type == JSON:
        # The dispatcher reads an optional JSON body only under the JSON Content-Type (#1424).
        description = (f"{description} " if description else "") + _OPTIONAL_JSON
    if description:
        out["description"] = description
    return out


def _is_api(route: Any) -> bool:
    return route.pattern == "/api" or route.pattern.startswith("/api/")


def _shared_for(route: Any, admission: bool) -> dict[str, str]:
    """``status -> components.responses name`` this route can send besides its own.

    ``admission``: a path admission answers itself (``backend.api.identity``),
    which declares its own refusals; only the JSON body gate is shared.
    """
    from backend.api.session import epoch_fenced, fills_derived_cache
    from backend.web.routing import Body

    shared: dict[str, str] = {}
    if _is_api(route) and not admission:
        shared.update({"401": "NotAuthenticated", "403": "Forbidden", "503": "Unavailable"})
        if getattr(route, "step_up", False):
            shared["403"] = "ForbiddenOrStepUp"
        if epoch_fenced(route.method, route.pattern):  # library_command: the maintenance lock and epoch fence
            shared.update({"400": "EpochRequired", "409": "EpochChanged", "503": "UnavailableOrMaintenance"})
        elif fills_derived_cache(route.method, route.pattern):  # a miss fills the cache through library_command
            shared["503"] = "UnavailableOrMaintenance"
    if route.body_kind is Body.JSON:
        bad = "BadRequest" if shared.get("400") == "EpochRequired" else "InvalidRequest"
        shared.update({"400": bad, "411": "LengthRequired", "413": "RequestTooLarge", "415": "UnsupportedMediaType"})
    return shared


def _epoch_param(route: Any) -> tuple[Param, ...]:
    """``PRKS-Library-Epoch`` on each mutation admission holds to the Library epoch."""
    from backend.api.session import epoch_fenced, ledgered

    if not (route.pattern.startswith("/api/") and epoch_fenced(route.method, route.pattern)):
        return ()
    if ledgered(route.pattern):
        return (Param(EPOCH_HEADER, "header", EPOCH_SCHEMA, required=False, description=(
            "The Library epoch the client acted on. A new operation without it, or with another "
            "epoch, is refused; a replay of a ledgered op_id answers its ledgered result.")),)
    if getattr(route, "recalls_outcome", False):
        return (Param(EPOCH_HEADER, "header", EPOCH_SCHEMA, required=False, description=(
            "The Library epoch the client acted on. A request without it, or with another epoch, is "
            "refused unless its key has a recorded outcome, which is answered in any epoch.")),)
    return (Param(EPOCH_HEADER, "header", EPOCH_SCHEMA, required=True,
                  description="The Library epoch the client acted on (LIBRARY_EPOCH_REQUIRED, "
                              "LIBRARY_EPOCH_CHANGED)."),)


def _request_key_params(route: Any) -> list[Param]:
    if getattr(route, "outcome", None) is not Outcome.KEYED:
        return []
    return [Param(REQUEST_KEY_HEADER, "header", {"type": "string", "format": "uuid"}, required=True, description=(
        "A UUID the client makes for this request and keeps across retries. The same key and body "
        "answer the recorded outcome and change nothing; another body is refused REQUEST_KEY_REUSED; "
        "a closed key is refused REQUEST_CLOSED (POST /api/request-outcomes/{request_key}/close).")),]


def _security(route: Any, contract: Operation) -> list[dict[str, list[str]]]:
    if not _is_api(route) or contract.session == "none":  # the health probes, the password step and setup
        return []
    if contract.session == "sign_in":
        return [{SIGN_IN_SCHEME: []}, {HTTPS_SIGN_IN_SCHEME: []}]
    either = [{SESSION_SCHEME: []}, {HTTPS_SESSION_SCHEME: []}]
    return [*either, {}] if contract.session == "optional" else either


def _operation(components: _Components, route: Any, contract: Operation, shared: set[str],
               admission: bool) -> dict[str, Any]:
    out: dict[str, Any] = {"operationId": contract.id, "summary": contract.summary, "tags": [contract.tag]}
    if contract.description:
        out["description"] = contract.description
    if getattr(route, "outcome", None) is not None:
        out["x-prks-outcome"] = route.outcome.value
    params = [*contract.params, *(() if admission else (*_epoch_param(route), *_request_key_params(route)))]
    if params:
        out["parameters"] = [
            {"name": p.name, "in": p.where, "required": p.required, "schema": dict(p.schema),
             **({"description": p.description} if p.description else {})}
            for p in params
        ]
    if contract.request is not None:
        out["requestBody"] = _request(components, contract.request)
    responses = {str(status): _reply(components, reply) for status, reply in contract.responses.items()}
    for status, name in _shared_for(route, admission).items():
        if status in responses:
            own = responses[status]
            if "$ref" not in own and route.method != "HEAD":  # the route's own answer, and the shared one
                own["description"] = f"{own['description']} Also: {_SHARED[name]}"
                media = (own.get("content") or {}).get("application/json")
                if media is not None and media["schema"] != _ENVELOPE:
                    media["schema"] = {"anyOf": [media["schema"], dict(_ENVELOPE)]}
            continue
        if route.method == "HEAD":
            responses[status] = {"description": _SHARED[name]}  # a HEAD answer has no body
        else:
            responses[status] = {"$ref": f"#/components/responses/{name}"}
            shared.add(name)
    out["responses"] = dict(sorted(responses.items()))
    out["security"] = _security(route, contract)
    return out


def build_document(routes: Iterable[Any], admission: Iterable[Any] = ()) -> dict[str, Any]:
    """The OpenAPI document of ``routes`` and of the ``admission`` paths (answered before routing).

    A route without a contract is refused (``ValueError``).
    """
    admission = tuple(admission)
    answered_first = {id(one) for one in admission}
    components = _Components()
    components.ref(ApiErrorEnvelope)
    paths: dict[str, dict[str, Any]] = {}
    seen_ids: dict[str, str] = {}
    tags: set[str] = set()
    shared: set[str] = set()
    templates: dict[str, str] = {}
    for route in sorted((*routes, *admission), key=lambda r: (openapi_path(r.pattern), r.method)):
        contract: Optional[Operation] = route.contract
        where = f"{route.method} {route.pattern}"
        if contract is None:
            raise ValueError(f"{where} declares no contract")
        if contract.id in seen_ids:
            raise ValueError(f"operationId {contract.id!r} is used by {seen_ids[contract.id]} and {where}")
        seen_ids[contract.id] = where
        tags.add(contract.tag)
        path = openapi_path(route.pattern)
        template = _template(route.pattern, lambda _name: "{}")
        if templates.setdefault(template, path) != path:
            raise ValueError(f"{where} uses {path!r}, a template equivalent to {templates[template]!r}")
        item = paths.setdefault(path, {})
        if route.method.lower() in item:
            raise ValueError(f"{where} duplicates an operation at {path!r}")
        names = [one.name for one in compile_pattern(route.pattern) if one.literal is None]
        if names and "parameters" not in item:
            item["parameters"] = [{"name": n, "in": "path", "required": True, "schema": {"type": "string"}}
                                  for n in names]
        item[route.method.lower()] = _operation(components, route, contract, shared, id(route) in answered_first)
    return {
        "openapi": "3.1.0",
        "info": {
            "title": "PRKS API",
            "version": CONTRACT_VERSION,
            "description": (
                "The PRKS HTTP API, generated from the route table (backend/api) and the "
                "Pydantic boundary models (backend/api_contract). Every /api/ request needs "
                "a live session, except sign-in, sign-out and setup. Sign-in has two steps: POST "
                "/api/login checks the password and sets a short-lived waiting cookie; POST "
                "/api/login/passkey or /api/login/recovery then creates the session. A "
                "Library mutation also sends the PRKS-Library-Epoch header. Each operation's "
                "security and parameters say what it needs. Every answer is sent Cache-Control: "
                "no-store, and every answer that is not an HTML page carries the CSP sandbox "
                "directive."
            ),
        },
        "tags": [{"name": tag} for tag in sorted(tags)],
        "paths": paths,
        "components": {
            "schemas": dict(sorted(components.schemas.items())),
            "securitySchemes": {
                SESSION_SCHEME: {
                    "type": "apiKey", "in": "cookie", "name": SESSION_COOKIE,
                    "description": "The session cookie POST /api/login/passkey or /api/login/recovery sets over "
                                   "plain HTTP on loopback.",
                },
                HTTPS_SESSION_SCHEME: {
                    "type": "apiKey", "in": "cookie", "name": HOST_PREFIX + SESSION_COOKIE,
                    "description": "The session cookie POST /api/login/passkey or /api/login/recovery sets under "
                                   "HTTPS. "
                                   "An HTTPS server refuses the unprefixed name.",
                },
                SIGN_IN_SCHEME: {
                    "type": "apiKey", "in": "cookie", "name": SIGN_IN_COOKIE,
                    "description": "The waiting sign-in cookie POST /api/login sets over plain HTTP on loopback "
                                   "after the password. Five minutes, one use; not a session.",
                },
                HTTPS_SIGN_IN_SCHEME: {
                    "type": "apiKey", "in": "cookie", "name": HOST_PREFIX + SIGN_IN_COOKIE,
                    "description": "The waiting sign-in cookie POST /api/login sets under HTTPS after the "
                                   "password. Five minutes, one use; not a session. An HTTPS server refuses the "
                                   "unprefixed name.",
                },
            },
            "responses": {
                name: {"description": text,
                       "content": {"application/json": {"schema": dict(_ENVELOPE)}}}
                for name, text in _SHARED.items() if name in shared
            },
        },
    }


@functools.cache
def openapi_document() -> dict[str, Any]:
    """The served document: ``backend.api.ROUTES``. Callers must not change it."""
    from backend.api import ROUTES
    from backend.api.identity import IDENTITY_ROUTES

    return build_document(ROUTES, IDENTITY_ROUTES)
