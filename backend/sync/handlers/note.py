"""``CREATE_NOTE``, ``SET_NOTE_FIELD`` and ``DELETE_NOTE`` (#2346).

Validated by :mod:`backend.domain.notes.rules` and decided by
:mod:`backend.domain.notes.notes`, READ COMMITTED behind the Note's row lock.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.notes import notes, rules
from backend.sync.families import STALE, Environment, FamilyHandler, Result


def apply_create(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
    del received_at, env
    try:
        return notes.create(scope, op["entity_id"], op["payload"])
    except notes.ForeignNoteId:
        # Ids are unique across Libraries: refused, and not ledgered.
        raise AccessRefused(Refusal.FORBIDDEN) from None


def apply_field(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
    del received_at, env
    payload = op["payload"]
    return notes.set_field(scope, op["entity_id"], payload["field"], payload["value"], op["base_revision"])


def apply_delete(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
    del received_at, env
    # Deleting a Note that is already gone is convergence.
    return 200, {"note_id": op["entity_id"], "code": "ACKNOWLEDGED", "changed": notes.delete(scope, op["entity_id"])}


CREATE_HANDLER = FamilyHandler(rules.validate_create, apply_create)
FIELD_HANDLER = FamilyHandler(rules.validate_field, apply_field, refusals=STALE)
DELETE_HANDLER = FamilyHandler(rules.validate_delete, apply_delete)
