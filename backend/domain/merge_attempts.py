"""Merge attempts: the proven outcome of a Work or Person merge request (#807).

A merge request carries a client-made ``attempt_id``. The merge claims it in
its own transaction (:func:`claim`). A client that lost the answer closes it
(:func:`close`). One primary key decides both: a close that comes first makes
the merge refuse ``MERGE_ATTEMPT_CLOSED``, and a merge that comes first makes
the close answer ``merged``.
"""

from __future__ import annotations

import uuid
from typing import LiteralString, Optional

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext

CLOSED_CODE = "MERGE_ATTEMPT_CLOSED"
CLOSED_STATUS = 409

_DECIDE: LiteralString = """
INSERT INTO prks.merge_attempts (library_id, attempt_id, outcome)
VALUES (%(library_id)s, %(attempt_id)s, %(outcome)s)
ON CONFLICT (library_id, attempt_id) DO NOTHING
RETURNING outcome
"""
_OUTCOME: LiteralString = """
SELECT outcome FROM prks.merge_attempts
WHERE library_id = %(library_id)s AND attempt_id = %(attempt_id)s
"""


def parse(value: object) -> Optional[str]:
    """The attempt id in canonical form; None when ``value`` is not a UUID."""
    if not isinstance(value, str):
        return None
    try:
        return str(uuid.UUID(value))
    except ValueError:
        return None


def claim(scope: LibraryScope, attempt_id: str) -> bool:
    """Records the merge of ``attempt_id``; False when the id was closed or used before."""
    row = scope.execute(_DECIDE, {"attempt_id": attempt_id, "outcome": "merged"}).fetchone()
    return row is not None


def close(scope: LibraryScope, attempt_id: str) -> str:
    """``closed`` unless the attempt merged first: then ``merged``."""
    row = scope.execute(_DECIDE, {"attempt_id": attempt_id, "outcome": "closed"}).fetchone()
    if row is None:
        row = scope.execute(_OUTCOME, {"attempt_id": attempt_id}).fetchone()
    if row is None:  # pragma: no cover - the insert or the conflicting row decided it
        raise RuntimeError("the merge attempt has no outcome")
    return str(row["outcome"])


def close_attempt(db: Database, ctx: RequestContext, attempt_id: str) -> str:
    """:func:`close` in its own transaction."""
    return library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: close(scope, attempt_id))
