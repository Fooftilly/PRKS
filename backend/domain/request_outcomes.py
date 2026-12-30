"""Request outcomes: the one recovery contract of a keyed mutation (#822).

A keyed route (``Outcome.KEYED``) carries a client-made UUID in the
``PRKS-Request-Key`` header. Its command runs :func:`keyed` inside its own
transaction: the key's row is claimed before the effect and holds the answer
when the transaction commits, so the effect and its outcome commit or roll
back together.

- The same key, user, route and body again answer the recorded outcome and
  change nothing. A concurrent duplicate waits on the row's primary key and
  then answers it.
- The same key with another user, route or body is refused
  ``REQUEST_KEY_REUSED``.
- The dispatcher holds the key (:func:`held`) while the route runs, and
  reads its outcome (:func:`recall`) inside: a duplicate that overlaps the
  first request waits for it, then replays. A replay or a refusal does no
  preparation work (file writes, lookups) and does not depend on state that
  changed since the commit.
- A client that lost the answer closes the key (:func:`close_request`). A
  close waits for a request that holds the key. The first writer of the row wins: a close that comes first makes the request refuse
  ``REQUEST_CLOSED`` and commit nothing, and a request that comes first makes
  the close answer its outcome. After a close, the outcome is final.

A refused or failed request rolls back its claim, so the key stays unused.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from contextlib import AbstractContextManager
from dataclasses import dataclass
from typing import Any, Callable, Iterator, LiteralString, Optional

from psycopg.types.json import Jsonb

from backend.db.database import Database
from backend.db.errors import DatabaseError
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext

CLOSED_CODE = "REQUEST_CLOSED"
REUSED_CODE = "REQUEST_KEY_REUSED"


class RequestClosed(DatabaseError):
    def __init__(self) -> None:
        super().__init__(CLOSED_CODE, "This request was closed before it ran; nothing changed.", http_status=409)


class RequestKeyReused(DatabaseError):
    def __init__(self) -> None:
        super().__init__(REUSED_CODE, "This request key was used for another request.", http_status=409)


@dataclass
class RequestKey:
    """A keyed request as the dispatcher read it.

    ``request_sha256`` covers the route and the JSON body. ``claimed`` is set
    by :func:`keyed` and :func:`recall`; the dispatcher refuses a keyed
    route that answered success without it. ``replayed`` says ``recorded``
    is the answer, so work outside the transaction must not run again.
    """

    key: str
    route: str
    request_sha256: str
    claimed: bool = False
    replayed: bool = False
    recorded: Optional[dict[str, Any]] = None


def parse_key(value: object) -> Optional[str]:
    """The key in canonical form; None when ``value`` is not a UUID."""
    if not isinstance(value, str):
        return None
    try:
        return str(uuid.UUID(value))
    except ValueError:
        return None


# Characters escaped per step: a large upload value is hashed in bounded pieces.
_STRING_SLICE = 1 << 16


def _json_string(value: str) -> Iterator[str]:
    yield '"'
    for start in range(0, len(value), _STRING_SLICE):
        yield json.dumps(value[start:start + _STRING_SLICE], ensure_ascii=False)[1:-1]
    yield '"'


def _canonical_json(value: Any) -> Iterator[str]:
    """``json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)``, in bounded pieces."""
    if isinstance(value, str):
        yield from _json_string(value)
    elif isinstance(value, dict):
        yield "{"
        for index, name in enumerate(sorted(value)):
            if index:
                yield ","
            yield from _json_string(name)
            yield ":"
            yield from _canonical_json(value[name])
        yield "}"
    elif isinstance(value, (list, tuple)):
        yield "["
        for index, item in enumerate(value):
            if index:
                yield ","
            yield from _canonical_json(item)
        yield "]"
    else:
        yield json.dumps(value)


def request_sha256(route: str, params: dict[str, str], body: Any) -> str:
    """SHA-256 of the route, its path parameters and the JSON body, in canonical JSON.

    The JSON is hashed in bounded pieces, so a large upload value is not copied whole.
    """
    digest = hashlib.sha256()
    for chunk in _canonical_json({"route": route, "params": params, "body": body}):
        digest.update(chunk.encode("utf-8"))
    return digest.hexdigest()


_CLAIM: LiteralString = """
INSERT INTO prks.request_outcomes (library_id, request_key, user_id, outcome, route, request_sha256, response)
VALUES (%(library_id)s, %(request_key)s, %(user_id)s, 'committed', %(route)s, %(request_sha256)s, '{}'::jsonb)
ON CONFLICT (library_id, request_key) DO NOTHING
RETURNING request_key
"""
_CLOSE: LiteralString = """
INSERT INTO prks.request_outcomes (library_id, request_key, user_id, outcome)
VALUES (%(library_id)s, %(request_key)s, %(user_id)s, 'closed')
ON CONFLICT (library_id, request_key) DO NOTHING
RETURNING request_key
"""
_RECORDED: LiteralString = """
SELECT user_id, outcome, route, request_sha256, response FROM prks.request_outcomes
WHERE library_id = %(library_id)s AND request_key = %(request_key)s
"""
_ANSWER: LiteralString = """
UPDATE prks.request_outcomes SET response = %(response)s
WHERE library_id = %(library_id)s AND request_key = %(request_key)s
"""


def _recorded(scope: LibraryScope, key: str) -> dict[str, Any]:
    row = scope.execute(_RECORDED, {"request_key": key}).fetchone()
    if row is None:  # pragma: no cover - the conflicting row decided it
        raise RuntimeError("the request key has no outcome")
    return dict(row)


def _replay(row: dict[str, Any], ctx: RequestContext, key: RequestKey) -> dict[str, Any]:
    # Another user's key is refused before its state is told.
    if row["user_id"] != ctx.user_id:
        raise RequestKeyReused()
    if row["outcome"] == "closed":
        raise RequestClosed()
    if (row["route"], row["request_sha256"]) != (key.route, key.request_sha256):
        raise RequestKeyReused()
    key.claimed = True
    key.replayed = True
    key.recorded = dict(row["response"])
    return key.recorded


def held(db: Database, ctx: RequestContext, key: str) -> AbstractContextManager[None]:
    """Hold ``key`` across processes while its request runs, files included; the lock :func:`close` waits on."""
    return db.session_lock(f"prks.request_key:{ctx.library_id}:{key}", actor=ctx.user_id, library=ctx.library_id)


def _read(db: Database, ctx: RequestContext, key: str) -> tuple[Optional[dict[str, Any]], int]:
    """``key``'s row in any epoch and maintenance state, and the epoch of the snapshot that read it."""
    if ctx.user_id is None:
        raise RequestKeyReused()

    def read(scope: LibraryScope) -> tuple[Optional[dict[str, Any]], int]:
        row = scope.execute(_RECORDED, {"request_key": key}).fetchone()
        return (None if row is None else dict(row)), scope.epoch

    return library_query(db, ctx, read, capability=Capability.EDIT_LIBRARY)


def recall(db: Database, ctx: RequestContext, key: RequestKey) -> int:
    """Load ``key``'s recorded answer into it; refuse a closed or reused key. The snapshot's epoch.

    An unused key changes nothing.
    """
    row, epoch = _read(db, ctx, key.key)
    if row is not None:
        _replay(row, ctx, key)
    return epoch


def fence(db: Database, ctx: RequestContext) -> int:
    """The Library epoch, once ``ctx.epoch`` is current and no maintenance runs; else the command's refusal."""
    return library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: scope.epoch)


def keyed(scope: LibraryScope, ctx: RequestContext, key: RequestKey,
          run: Callable[[LibraryScope], dict[str, Any]]) -> dict[str, Any]:
    """``run``'s answer, recorded under ``key`` in this transaction; or the recorded answer of the same request."""
    if ctx.user_id is None:
        raise RequestKeyReused()
    params = {"request_key": key.key, "user_id": ctx.user_id, "route": key.route, "request_sha256": key.request_sha256}
    key.claimed = True
    if scope.execute(_CLAIM, params).fetchone() is None:
        return _replay(_recorded(scope, key.key), ctx, key)
    answer = run(scope)
    scope.execute(_ANSWER, {"request_key": key.key, "response": Jsonb(answer)})
    return answer


def first_time(scope: LibraryScope, ctx: RequestContext, record_id: str) -> bool:
    """Whether the record that the client named ``record_id`` was never made before; a deleted one was.

    For a create that carries its id in place of a request key. The id is
    remembered in this transaction, under the UUID that it ends with.
    """
    if ctx.user_id is None:
        raise RequestKeyReused()
    prefix, _, digits = record_id.partition("-")
    made = {"request_key": str(uuid.UUID(hex=digits)), "user_id": ctx.user_id, "route": f"create {prefix}",
            "request_sha256": hashlib.sha256(record_id.encode("ascii")).hexdigest()}
    return scope.execute(_CLAIM, made).fetchone() is not None


def close(scope: LibraryScope, ctx: RequestContext, key: str) -> dict[str, Any]:
    """The final outcome of ``key``: ``closed``, or ``committed`` with the request's answer."""
    if ctx.user_id is None:
        raise RequestKeyReused()
    if scope.execute(_CLOSE, {"request_key": key, "user_id": ctx.user_id}).fetchone() is not None:
        return {"request_key": key, "outcome": "closed"}
    return _closed_answer(_recorded(scope, key), ctx, key)


def _closed_answer(row: dict[str, Any], ctx: RequestContext, key: str) -> dict[str, Any]:
    if row["user_id"] != ctx.user_id:
        raise RequestKeyReused()
    if row["outcome"] == "closed":
        return {"request_key": key, "outcome": "closed"}
    return {"request_key": key, "outcome": "committed", "route": row["route"], "response": row["response"]}


def close_request(db: Database, ctx: RequestContext, key: str) -> tuple[dict[str, Any], int]:
    """:func:`close` once no request holds ``key``; the answer and the epoch it was decided in.

    The key is held before a pooled connection is borrowed, as a keyed route
    holds it, so a close never waits for the key while it holds the
    connection the request needs to commit. A recorded outcome is read and
    answered in any epoch; only the ``closed`` row a close inserts meets the
    epoch fence.
    """
    with held(db, ctx, key):
        row, epoch = _read(db, ctx, key)
        if row is not None:
            return _closed_answer(row, ctx, key), epoch
        return library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: (close(scope, ctx, key), scope.epoch))
