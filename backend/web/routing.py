"""The route table: ``(method, pattern) -> handler(request) -> Response`` (#1424).

Each family declares its routes in ``backend/api/<family>.py`` as a
``ROUTES`` tuple of :class:`Route`; :mod:`backend.api` joins them into the
served :class:`RouteTable`. A pattern is a path whose ``{name}`` segments
match one non-empty segment (as sent, not percent-decoded) and whose last
segment may be ``{name:path}``, the rest of the path. Literal segments win
over parameters, so ``/api/tags/merge`` is never ``/api/tags/{tag_id}``.

The table answers 404 for a path no route has and 405 (with ``Allow``) for
a path whose routes take other methods.

A route's ``body`` says how the dispatcher reads the request body before
the handler runs: ``JSON`` parses one JSON object (``Request.json``) and
refuses anything else with 400 (:mod:`backend.web.dispatch`), ``NONE``
reads nothing, and ``STREAM`` leaves the body to the handler (uploads);
an answer that leaves body unread closes the connection.

A route's ``contract`` (:class:`backend.api_contract.operation.Operation`)
is its wire contract; :mod:`backend.api_contract.openapi` builds the one
OpenAPI document from the table (#1431).

Every mutation route (POST, PUT, PATCH, DELETE) declares its ``outcome``:
what a client may do when its answer never arrives (#822, see
``docs/mutation-coordinator-stall-design.md``).
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Callable, Iterable, Optional, Union

from backend.web.http import Request, Response

if TYPE_CHECKING:
    from backend.api_contract.operation import Operation

Handler = Callable[[Request], Response]


class Body(enum.Enum):
    NONE = "none"
    JSON = "json"
    STREAM = "stream"


_BODY_METHODS = frozenset({"POST", "PUT", "PATCH"})
MUTATION_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

REQUEST_KEY_HEADER = "PRKS-Request-Key"


class Cost(enum.Enum):
    """Costly work a route does, bounded per session before the request gets a thread (``backend.web.session_share``)."""

    SEARCH = "search"
    RENDER = "render"
    """A PDF read or render in a restricted child: a thumbnail, page labels, a PDF write."""
    FETCH = "fetch"
    LOOKUP = "lookup"
    """An outbound fetch that a person waits for: background image fetches never hold its places."""
    PICTURE = "picture"
    """A picture that a person pastes: each holds megabytes, and many pixels while it is written again."""


class Outcome(enum.Enum):
    """How a client learns the outcome of a mutation whose answer was lost."""

    KEYED = "keyed"
    """Carries ``PRKS-Request-Key``. The effect and its outcome row commit
    together; the same key answers the recorded outcome, and closing the key
    decides an outcome that is still unknown (:mod:`backend.domain.request_outcomes`)."""
    DURABLE_OP = "durable_op"
    """A durable sync operation: its op id and the sync ledger decide it."""
    IDEMPOTENT = "idempotent"
    """Sending it again leaves the same state: it sets, replaces or removes,
    or a revision it names refuses a repeat."""
    NO_EFFECT = "no_effect"
    """Changes no Library data (previews, lookups, diagnostics)."""
    UNPROTECTED = "unprotected"
    """No recovery contract yet. A client never resends it and never starts
    a dependent write while its outcome is unknown."""


@dataclass(frozen=True)
class Segment:
    literal: Optional[str]  # None: a parameter
    name: str = ""
    rest: bool = False  # {name:path}: the rest of the path


def compile_pattern(pattern: str) -> tuple[Segment, ...]:
    """The segments of ``pattern``; a bad pattern raises ``ValueError``."""
    if not pattern.startswith("/"):
        raise ValueError(f"route pattern must start with '/': {pattern!r}")
    segments: list[Segment] = []
    parts = pattern.split("/")[1:]
    for index, part in enumerate(parts):
        if part.startswith("{") and part.endswith("}"):
            name, _, kind = part[1:-1].partition(":")
            if kind not in ("", "path") or not name.isidentifier():
                raise ValueError(f"bad route parameter {part!r} in {pattern!r}")
            if kind == "path" and index != len(parts) - 1:
                raise ValueError(f"{{{name}:path}} must be the last segment of {pattern!r}")
            segments.append(Segment(None, name, rest=kind == "path"))
        else:
            if "{" in part or "}" in part:
                raise ValueError(f"bad route segment {part!r} in {pattern!r}")
            segments.append(Segment(part))
    return tuple(segments)


Shape = tuple[tuple[str, ...], ...]


@dataclass(frozen=True)
class Route:
    """One route. ``body`` defaults to ``JSON`` for POST/PUT/PATCH, else ``NONE``."""

    method: str
    pattern: str
    handler: Handler
    body: Optional[Body] = None
    contract: Optional[Operation] = field(default=None, compare=False)
    outcome: Optional[Outcome] = None
    recalls_outcome: bool = False
    """Admission leaves the epoch fence to the route, which answers a recorded outcome first.

    Always true for a ``KEYED`` route: a recorded outcome is final, and a
    restore keeps it, so maintenance or an epoch change must not hide it."""
    step_up: bool = False
    """Every `authorize` of the request refuses a session without a recent passkey or recovery code (``step_up_required``)."""
    fetches: bool = False
    """The route exists to send outbound requests: the server gives its request a thread only once it holds a place of the outbound share (``backend.runtime.outbound.Share``)."""
    cost: Optional[Cost] = None
    """The costly work of the route; a fetching route is ``Cost.FETCH``."""
    segments: tuple[Segment, ...] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "method", self.method.upper())
        object.__setattr__(self, "segments", compile_pattern(self.pattern))
        if (self.method in MUTATION_METHODS) != (self.outcome is not None):
            raise ValueError(f"{self.method} {self.pattern}: a mutation route declares its outcome, no other route does")
        if self.body is None:
            object.__setattr__(self, "body", Body.JSON if self.method in _BODY_METHODS else Body.NONE)
        if self.outcome is Outcome.KEYED:
            object.__setattr__(self, "recalls_outcome", True)
        if self.fetches and self.cost is None:
            object.__setattr__(self, "cost", Cost.FETCH)

    @property
    def body_kind(self) -> Body:
        assert self.body is not None
        return self.body

    def match(self, parts: list[str]) -> Optional[dict[str, str]]:
        """The parameters when the path's segments ``parts`` match, else ``None``."""
        params: dict[str, str] = {}
        segments = self.segments
        for index, segment in enumerate(segments):
            if segment.rest:
                rest = "/".join(parts[index:])
                if index >= len(parts) or not rest:
                    return None
                params[segment.name] = rest
                return params
            if index >= len(parts):
                return None
            part = parts[index]
            if segment.literal is not None:
                if part != segment.literal:
                    return None
            elif not part:
                return None
            else:
                params[segment.name] = part
        return params if len(parts) == len(segments) else None

    def shape(self) -> Shape:
        """The pattern with parameter names left out: routes of one shape share a path.

        Each segment is tagged, so a literal ``*`` or an empty literal never
        shares a key with a parameter.
        """
        return tuple(("literal", s.literal) if s.literal is not None else (("rest",) if s.rest else ("param",))
                     for s in self.segments)

    def rank(self) -> tuple[int, ...]:
        """Sort key: literal segments before parameters, a rest parameter last."""
        return tuple(0 if s.literal is not None else (2 if s.rest else 1) for s in self.segments)


def route(method: str, pattern: str, handler: Handler, body: Optional[Body] = None, *,
          contract: Optional[Operation] = None, outcome: Optional[Outcome] = None,
          recalls_outcome: bool = False, step_up: bool = False, fetches: bool = False,
          cost: Optional[Cost] = None) -> Route:
    return Route(method, pattern, handler, body, contract, outcome, recalls_outcome, step_up, fetches, cost)


@dataclass(frozen=True)
class Match:
    route: Route
    params: dict[str, str]


@dataclass(frozen=True)
class NoRoute:
    """No route takes the path (404) or none takes the method (405, ``allowed`` set)."""

    allowed: tuple[str, ...] = ()


class RouteTable:
    """Every served route; :meth:`resolve` finds one for a method and path."""

    def __init__(self, routes: Iterable[Route]) -> None:
        self.routes: tuple[Route, ...] = tuple(sorted(routes, key=Route.rank))
        seen: set[tuple[str, Shape]] = set()
        for one in self.routes:
            key = (one.method, one.shape())
            if key in seen:
                raise ValueError(f"duplicate route {one.method} {one.pattern}")
            seen.add(key)

    def resolve(self, method: str, path: str) -> Union[Match, NoRoute]:
        # The most specific pattern that takes the path owns it: a literal
        # endpoint such as /api/works/bulk never falls through to the methods
        # of /api/works/{work_id}, and its Allow names only its own methods.
        parts = path.split("/")[1:]
        allowed: list[str] = []
        owner: Optional[Shape] = None
        for one in self.routes:
            params = one.match(parts)
            if params is None:
                continue
            if owner is None:
                owner = one.shape()
            elif one.shape() != owner:
                continue
            if one.method == method:
                return Match(one, params)
            if one.method not in allowed:
                allowed.append(one.method)
        return NoRoute(tuple(allowed))
