"""The semantic-operation ledger on PostgreSQL (``docs/postgresql-architecture.md`` §7.3).

What every operation family shares, moved from the retired SQLite
``backend/sync/envelope.py`` without changing its meaning
(``docs/local-first-sync.md``): the envelope is normalized by the same
function, so the request hash of an operation is the same bytes it was; a malformed envelope or payload is refused
before the ledger and never burns an ``op_id``; an exception is never
ledgered; an ``op_id`` seen before replays its stored status and body, or is
``OP_ID_REUSE`` when the request differs; dependencies must be acknowledged
operations of the same device (same user and ``device_id``). One refusal is new: a NUL, a lone surrogate,
``NaN`` or an infinity anywhere in the envelope is ``INVALID_ENVELOPE``,
because PostgreSQL text and ``jsonb`` cannot hold them (SQLite stores them).

What changes is how one operation is made exactly-once without SQLite's
single writer:

1. **Ledger before epoch.** An ``op_id`` already in the ledger is looked up
   first, in a read that is not fenced by epoch, and replayed whatever epoch
   it carries: the restored state already contains its effect (§11.4).
2. Otherwise the operation runs in one epoch-fenced
   :func:`~backend.domain.identity.library_scope.library_command`
   transaction, which first claims the ``op_id``
   (``INSERT … ON CONFLICT (op_id) DO NOTHING``). A concurrent duplicate
   waits on the primary key until the claimant commits, then finds the row
   and replays it; if the claimant rolled back, the duplicate owns the
   operation. (A duplicate that commits between the lookup and the claim is
   found by the claim, after the epoch check, so it can be refused
   ``LIBRARY_EPOCH_CHANGED`` once; its retry replays it.)
3. The claimant checks dependencies, applies the family's handler and
   writes the terminal result into its claim before COMMIT. A refusal that
   is not ledgered (an unsatisfied dependency) rolls the claim back. An
   operation on a Work (``entity_type`` ``work``) whose id was merged away
   is not applied: it is ledgered ``WORK_MERGED`` with the target
   (:func:`backend.domain.works.lifecycle.guard`), whatever its family, and
   so is a playlist reorder or a citation list naming one, or a merge into one.
   A Project link to one is ledgered the same way by its handler, which
   takes the Project lock first.
4. When a constraint the family names (``retry_constraints``) refuses the
   transaction, a concurrent writer won a race the index or key arbitrates
   (§7.1). The whole operation runs once more: its claim was rolled back,
   and its reads now see the winner, so it ledgers the domain refusal or
   convergence instead of failing.
5. A family that reads a file does so before the transaction
   (``Handler.read``). When its locks show another state than that read
   (:class:`~backend.sync.families.Reread`), the operation runs again with
   a new read. After three overtaken reads it is refused unledgered.

A ledger row records the Library, the user and the user's device. An
``op_id`` stored for another Library or account is ``OP_ID_REUSE`` and never
discloses its result. Devices are keyed by ``(user_id, device_id)``: the
first operation of a ``device_id`` registers it for the session's user, and
the same ``device_id`` under another user is another device.

Only the operations registered at the bottom run; any other well-formed
operation raises :class:`~backend.library.NotPortedError` (answered 501).
"""

from __future__ import annotations

import itertools
import math
import re
from collections.abc import Iterator
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any, LiteralString, Optional

from psycopg.types.json import Jsonb

from backend.sync import envelope as rules
from backend.db.database import Database
from backend.db.library_isolation import InstanceScope
from backend.db.errors import ConstraintViolationError
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.works import lifecycle
from backend.library import NotPortedError
from backend.sync.families import Environment, Handler, Reread, Result

_HANDLERS: dict[str, Handler] = {}
#: An operation whose every read a concurrent writer overtakes is refused after this many.
_READS = 3


def register(operation: str, handler: Handler) -> None:
    if operation in _HANDLERS:
        raise RuntimeError("duplicate PostgreSQL sync handler: " + operation)
    if operation not in rules.supported_operations():
        raise RuntimeError("not an operation of the sync protocol: " + operation)
    _HANDLERS[operation] = handler


def supported_operations() -> frozenset[str]:
    return frozenset(_HANDLERS)


def refusals(operation: str) -> frozenset[str]:
    """The codes the family of ``operation`` may refuse it with (:attr:`Handler.refusals`)."""
    return _HANDLERS[operation].refusals


class _NotLedgered(Exception):
    """A refusal returned to the client with the claim rolled back."""

    def __init__(self, status: int, result: dict[str, Any]) -> None:
        super().__init__(result.get("code"))
        self.status = status
        self.result = result


_STORED: LiteralString = """
SELECT library_id = %(library_id)s AND user_id = %(user_id)s AS mine,
       request_sha256, http_status, result
FROM prks.sync_operations WHERE op_id = %(op_id)s
"""
_CLAIM: LiteralString = """
INSERT INTO prks.sync_operations (op_id, library_id, device_id, user_id, operation_type, entity_type,
                                  entity_id, request_sha256, status, http_status, result)
VALUES (%(op_id)s, %(library_id)s, %(device_id)s, %(user_id)s, %(operation)s, %(entity_type)s,
        %(entity_id)s, %(digest)s, 'applying', 0, '{}')
ON CONFLICT (op_id) DO NOTHING
RETURNING op_id
"""
_FINISH: LiteralString = """
UPDATE prks.sync_operations SET status = %(status)s, http_status = %(http_status)s, result = %(result)s
WHERE library_id = %(library_id)s AND op_id = %(op_id)s
"""
_DEPENDENCIES: LiteralString = """
SELECT op_id::text AS op_id, user_id, device_id::text AS device_id, status FROM prks.sync_operations
WHERE library_id = %(library_id)s AND op_id = ANY(%(op_ids)s::uuid[])
"""
_REGISTER_DEVICE: LiteralString = (
    "INSERT INTO prks.devices (id, user_id) VALUES (%s, %s) ON CONFLICT (user_id, id) DO NOTHING"
)


def process_operation(database: Database, ctx: RequestContext, data: object,
                      env: Environment) -> Result:
    """Execute one semantic operation exactly once, ever, for ``ctx``.

    Returns ``(http_status, result)`` as ``envelope.process_operation``
    does. Raises :class:`AccessRefused` (nothing written) when the actor may
    not edit the Library or the epoch changed.
    """
    checked = validate_operation(data)
    if not isinstance(checked, dict):
        return checked
    op = checked
    handler = _HANDLERS[op["operation"]]
    if ctx.user_id is None:
        raise AccessRefused(Refusal.FORBIDDEN)  # the ledger records a person, never a job
    digest = bytes.fromhex(rules.request_hash(op))
    received_at = datetime.now(timezone.utc)
    seen = library_query(database, ctx, lambda scope: _stored(scope, ctx, op))
    if seen is not None:
        return _replay(seen, digest)

    violated, reads = False, 0
    while True:
        reads += 1
        attempt = replace(env, reading=handler.read(database, ctx, op, env))

        def run(scope: LibraryScope, attempt: Environment = attempt) -> Result:
            return _claim_and_apply(scope, ctx, op, digest, handler, received_at, attempt)

        try:
            return library_command(database, ctx, Capability.EDIT_LIBRARY, run,
                                   isolation=handler.isolation)
        except _NotLedgered as refusal:
            return refusal.status, refusal.result
        except Reread as overtaken:
            if reads == _READS:
                return overtaken.status, overtaken.result
        except ConstraintViolationError as violation:
            # The arbiter of a race refused this transaction (§7.1); decide
            # again with the winner visible, once.
            if violated or violation.constraint not in handler.retry_constraints:
                raise
            violated = True
            reads -= 1


def validate_operation(data: object) -> dict[str, Any] | Result:
    """The normalized operation, or the 400 that refuses ``data``; no database.

    Everything :func:`process_operation` decides before it reads the ledger:
    the shared envelope, text PostgreSQL can store, and the family's payload
    rules. A refusal names one of :data:`REFUSAL_CODES`. Raises
    :class:`~backend.library.NotPortedError` for a well-formed operation no
    handler implements.
    """
    try:
        op = rules.normalize_envelope(data)
    except ValueError as exc:
        return 400, {"code": _refusal_code(exc)}
    if _unstorable(op):
        return 400, {"code": "INVALID_ENVELOPE"}  # PostgreSQL text and jsonb cannot hold it
    handler = _HANDLERS.get(op["operation"])
    if handler is None:
        raise NotPortedError("sync operation " + op["operation"])
    try:
        handler.validate(op)
    except ValueError as exc:
        return 400, {"code": _refusal_code(exc)}
    return op


# The codes a validator raises; anything else (a ValueError from a library,
# UnicodeError among them) is a malformed envelope, never a code on the wire.
REFUSAL_CODES = frozenset(("INVALID_ENVELOPE", "INVALID_BASE_REVISION"))


def _refusal_code(exc: ValueError) -> str:
    code = exc.args[0] if exc.args else None
    if isinstance(exc, UnicodeError) or not isinstance(code, str) or code not in REFUSAL_CODES:
        return "INVALID_ENVELOPE"
    return code


def _unstorable(value: object) -> bool:
    """NUL, a lone surrogate, NaN or an infinity anywhere: ``jsonb`` holds none.

    JSON's ``\\ud800`` escape decodes to a lone surrogate, which is not
    UTF-8, so psycopg would raise ``UnicodeEncodeError`` mid-transaction; and
    Python's ``json`` reads ``NaN`` and ``Infinity``, which ``jsonb`` refuses
    and a text column would keep as the word ``nan``.
    """
    # Iterative: a payload may be nested deeper than Python recurses.
    stack: list[Iterator[object]] = [iter((value,))]
    while stack:
        item = next(stack[-1], _WALK_DONE)
        if item is _WALK_DONE:
            stack.pop()
        elif isinstance(item, str):
            if "\x00" in item or _SURROGATE.search(item) is not None:
                return True
        elif isinstance(item, float):
            if not math.isfinite(item):
                return True
        elif rules.is_dict(item):
            stack.append(itertools.chain.from_iterable(item.items()))
        elif rules.is_list(item):
            stack.append(iter(item))
    return False


_SURROGATE = re.compile("[\ud800-\udfff]")
_WALK_DONE = object()


def _stored(scope: LibraryScope, ctx: RequestContext, op: dict[str, Any]) -> Optional[dict[str, Any]]:
    with scope.instance_scope(InstanceScope.SYNC_OP_IDS):
        row = scope.execute(_STORED, {"op_id": op["op_id"], "user_id": ctx.user_id}).fetchone()
    return None if row is None else dict(row)


def _replay(seen: dict[str, Any], digest: bytes) -> Result:
    if not seen["mine"] or bytes(seen["request_sha256"]) != digest:
        return 409, {"code": "OP_ID_REUSE"}
    return int(seen["http_status"]), dict(seen["result"])


def _claim_and_apply(scope: LibraryScope, ctx: RequestContext, op: dict[str, Any], digest: bytes,
                     handler: Handler, received_at: datetime, env: Environment) -> Result:
    scope.execute_unscoped(_REGISTER_DEVICE, (op["device_id"], ctx.user_id))
    claimed = scope.execute(_CLAIM, {
        "op_id": op["op_id"], "device_id": op["device_id"], "user_id": ctx.user_id,
        "operation": op["operation"], "entity_type": op["entity_type"],
        "entity_id": op["entity_id"], "digest": digest,
    }).fetchone()
    if claimed is None:
        seen = _stored(scope, ctx, op)
        if seen is None:  # pragma: no cover - the conflicting row is committed and never deleted
            raise RuntimeError("the ledger row that refused the claim is gone")
        return _replay(seen, digest)
    # Before the dependencies: a merged-away Work's operation is terminal
    # whatever it waits for (docs/work-identity-model.md §14.2).
    if op["operation"] == "MERGE_WORKS":
        # Both Works, in the id order the merge locks them, so two merges
        # of overlapping pairs queue instead of deadlocking.
        merged = None
        for work_id in sorted({op["entity_id"], op["payload"]["target_work_id"]}):
            merged = lifecycle.guard(scope, work_id, op["operation"])
            if merged is not None:
                break
    elif op["entity_type"] == "work":
        merged = lifecycle.guard(scope, op["entity_id"], op["operation"])
    else:
        merged = None
    if merged is None and op["operation"] == "REORDER_PLAYLIST_ITEMS":
        # The envelope's entity is the Playlist, but its ordered payload
        # also names Works. Guard each distinct Work *before* dependency
        # checks, locking live ids in stable order so no stale merged id
        # can slip through an otherwise valid Playlist operation.
        for work_id in sorted(set(op["payload"]["work_ids"])):
            merged = lifecycle.guard(scope, work_id, op["operation"])
            if merged is not None:
                break
    if merged is None and op["operation"] in argument.CITING:
        # A citation list names Works the same way (the entity is the
        # Argument); a merged-away one is never cited in the target's place.
        for work_id in argument.cited_work_ids(op):
            merged = lifecycle.guard(scope, work_id, op["operation"])
            if merged is not None:
                break
    if merged is None and op["operation"] == "CREATE_PROJECT_LINK":
        merged = project.merged_link_target(scope, op)
    if merged is None and not _dependencies_satisfied(scope, ctx, op):
        raise _NotLedgered(400, {"code": "UNSATISFIED_DEPENDENCY"})
    if merged is not None:
        # Never applied to the merge target (docs/work-identity-model.md §14.2).
        status, result = merged
        ledgered = result
    else:
        status, result = handler.apply(scope, op, received_at, env)
        ledgered = handler.ledgered(op, result)
    scope.execute(_FINISH, {
        "op_id": op["op_id"], "status": result["code"], "http_status": status,
        "result": Jsonb(ledgered),
    })
    return status, result


def _dependencies_satisfied(scope: LibraryScope, ctx: RequestContext, op: dict[str, Any]) -> bool:
    wanted: list[str] = op["depends_on"]
    if not wanted:
        return True
    rows = scope.execute(_DEPENDENCIES, {"op_ids": wanted}).fetchall()
    found = {str(row["op_id"]): row for row in rows}
    return all(
        dep in found and found[dep]["user_id"] == ctx.user_id and found[dep]["device_id"] == op["device_id"]
        and found[dep]["status"] == rules.ACKNOWLEDGED
        for dep in wanted
    )


# Registration is explicit: the families the server accepts are readable in
# one place.
from backend.sync.handlers import (  # noqa: E402
    argument, concept, folder, note, passage, pdf_annotation, person, person_group, playlist, position, project, tag,
    tag_link,
    work_lifecycle, work_metadata, work_notes, work_open, work_role, work_source,
)

register("MARK_WORK_OPENED", work_open.HANDLER)
register("SET_WORK_METADATA_FIELD", work_metadata.HANDLER)
register("SET_WORK_SOURCE", work_source.HANDLER)
register("CREATE_WORK", work_lifecycle.CREATE_HANDLER)
register("DELETE_WORK", work_lifecycle.DELETE_HANDLER)
register("MERGE_WORKS", work_lifecycle.MERGE_HANDLER)
register("SET_WORK_RESEARCH_NOTE", work_notes.HANDLER)
register("SET_WORK_PRIVATE_NOTE", work_notes.HANDLER)
register("ADD_WORK_PERSON_ROLE", work_role.ADD_HANDLER)
register("REMOVE_WORK_PERSON_ROLE", work_role.HANDLER)
register("SET_WORK_PERSON_ROLE_CREDIT", work_role.HANDLER)
register("CREATE_PERSON", person.CREATE_HANDLER)
register("DELETE_PERSON", person.DELETE_HANDLER)
register("SET_PERSON_METADATA_FIELD", person.FIELD_HANDLER)
register("CREATE_PERSON_GROUP", person_group.CREATE_HANDLER)
register("SET_PERSON_GROUP_FIELD", person_group.FIELD_HANDLER)
register("ADD_PERSON_GROUP_MEMBER", person_group.ADD_MEMBER_HANDLER)
register("REMOVE_PERSON_GROUP_MEMBER", person_group.REMOVE_MEMBER_HANDLER)
register("DELETE_PERSON_GROUP", person_group.DELETE_HANDLER)
register("CREATE_TAG", tag.CREATE_HANDLER)
register("SET_TAG_FIELD", tag.FIELD_HANDLER)
register("DELETE_TAG", tag.DELETE_HANDLER)
register("MERGE_TAG", tag.MERGE_HANDLER)
register("ADD_WORK_TAG", tag_link.ADD_WORK_HANDLER)
register("REMOVE_WORK_TAG", tag_link.REMOVE_WORK_HANDLER)
register("ADD_FOLDER_TAG", tag_link.ADD_FOLDER_HANDLER)
register("REMOVE_FOLDER_TAG", tag_link.REMOVE_FOLDER_HANDLER)
register("CREATE_FOLDER", folder.CREATE_HANDLER)
register("SET_FOLDER_FIELD", folder.FIELD_HANDLER)
register("SET_WORK_FOLDER", folder.WORK_FOLDER_HANDLER)
register("DELETE_FOLDER", folder.DELETE_HANDLER)
register("CREATE_PLAYLIST", playlist.CREATE_HANDLER)
register("SET_PLAYLIST_FIELD", playlist.FIELD_HANDLER)
register("SET_WORK_PLAYLIST", playlist.WORK_PLAYLIST_HANDLER)
register("REORDER_PLAYLIST_ITEMS", playlist.ORDER_HANDLER)
register("DELETE_PLAYLIST", playlist.DELETE_HANDLER)
register("CREATE_CONCEPT", concept.CREATE_HANDLER)
register("SET_CONCEPT_FIELD", concept.FIELD_HANDLER)
register("SET_CONCEPT_IDENTITY", concept.IDENTITY_HANDLER)
register("SET_CONCEPT_PARENTS", concept.PARENTS_HANDLER)
register("DELETE_CONCEPT", concept.DELETE_HANDLER)
register("CREATE_POSITION", position.CREATE_HANDLER)
register("SET_POSITION_FIELD", position.FIELD_HANDLER)
register("DELETE_POSITION", position.DELETE_HANDLER)
register("CREATE_NOTE", note.CREATE_HANDLER)
register("SET_NOTE_FIELD", note.FIELD_HANDLER)
register("DELETE_NOTE", note.DELETE_HANDLER)
register("CREATE_ARGUMENT", argument.CREATE_HANDLER)
register("SET_ARGUMENT_FIELD", argument.FIELD_HANDLER)
register("SET_ARGUMENT_SOURCES", argument.SOURCES_HANDLER)
register("SET_ARGUMENT_TARGETS", argument.TARGETS_HANDLER)
register("DELETE_ARGUMENT", argument.DELETE_HANDLER)
register("CREATE_PROJECT", project.CREATE_PROJECT)
register("SET_PROJECT_FIELDS", project.SET_PROJECT)
register("DELETE_PROJECT", project.DELETE_PROJECT)
register("CREATE_PROJECT_QUESTION", project.CREATE_QUESTION)
register("SET_PROJECT_QUESTION_FIELDS", project.SET_QUESTION)
register("MOVE_PROJECT_QUESTION", project.MOVE_QUESTION)
register("DELETE_PROJECT_QUESTION", project.DELETE_QUESTION)
register("CREATE_PROJECT_LINK", project.CREATE_LINK)
register("SET_PROJECT_LINK_FIELDS", project.SET_LINK)
register("MOVE_PROJECT_LINK", project.MOVE_LINK)
register("DELETE_PROJECT_LINK", project.DELETE_LINK)
register("CREATE_PDF_ANNOTATION", pdf_annotation.CREATE_HANDLER)
register("SET_PDF_ANNOTATION", pdf_annotation.SET_HANDLER)
register("DELETE_PDF_ANNOTATION", pdf_annotation.DELETE_HANDLER)
register("CREATE_PASSAGE", passage.CREATE_HANDLER)
register("SET_PASSAGE_FIELDS", passage.FIELDS_HANDLER)
register("DELETE_PASSAGE", passage.DELETE_HANDLER)
