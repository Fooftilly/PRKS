"""``CREATE_PASSAGE``, ``SET_PASSAGE_FIELDS`` and ``DELETE_PASSAGE`` on PostgreSQL (#50).

Validated and decided by :mod:`backend.domain.passages.operations`. READ
COMMITTED: a create holds the Asset row, an edit and a delete the Passage
row.

A create needs the file's page count and page labels, and a file with no
saved labels is opened to read them. That read runs before the transaction
(``read``); the create compares it with the Asset under its lock and asks
for a new read when the labels moved.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Optional

from backend.db.database import Database
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.identity.request_context import RequestContext
from backend.domain.page_labels import commands as page_labels
from backend.domain.passages import operations, passages
from backend.storage.objects import StorageObjectError
from backend.sync.families import STALE, Environment, FamilyHandler, Reread, Result


def _pages(database: Database, ctx: RequestContext, op: dict[str, Any],
           env: Environment) -> Optional[page_labels.AssetPages]:
    if env.storage is None:
        return None
    try:
        return page_labels.of_asset(database, ctx, env.storage, op["payload"]["asset_id"])
    except StorageObjectError:
        return None


def _create(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
    del received_at
    seen: Optional[page_labels.AssetPages] = env.reading
    passage_id, asset_id = op["entity_id"], op["payload"]["asset_id"]
    pages, version = (None, None) if seen is None else ((seen.page_count, seen.label), seen.version)
    try:
        return operations.apply_create(scope, passage_id, op["payload"], pages, version,
                                       lambda scope: page_labels.pages_version(scope, asset_id))
    except operations.ForeignPassageId:
        # Ids are unique across Libraries: refused, and not ledgered.
        raise AccessRefused(Refusal.FORBIDDEN) from None
    except passages.SourceMoved:
        code = passages.SOURCE_CHANGED[0].upper()
        raise Reread(passages.SOURCE_CHANGED[2], {"passage_id": passage_id, "code": code}) from None


def _fields(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
    del received_at, env
    return operations.apply_fields(scope, op["entity_id"], op["payload"]["fields"], op["base_revision"])


def _delete(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
    del received_at, env
    return operations.apply_delete(scope, op["entity_id"])


CREATE_HANDLER = FamilyHandler(operations.validate_create, _create, read_fn=_pages, refusals=frozenset({
    "ANNOTATION_NOT_FOUND", "CORRECTED_PASSAGE_NOT_FOUND", "PAGE_OUT_OF_RANGE", "SOURCE_CHANGED", "SOURCE_NOT_FOUND",
    "SOURCE_UNAVAILABLE", "SOURCE_UNREADABLE", "TOO_MANY_PASSAGES"}))
FIELDS_HANDLER = FamilyHandler(operations.validate_fields, _fields, refusals=STALE)
DELETE_HANDLER = FamilyHandler(operations.validate_delete, _delete)
