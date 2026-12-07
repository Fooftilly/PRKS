"""The Passage operations for one actor: what ``backend/api/passages.py`` calls (#50).

A read runs in one :func:`~backend.domain.identity.library_scope.library_query`
snapshot (``READ_LIBRARY``); a write is one
:func:`~backend.domain.identity.library_scope.library_command` transaction
needing ``EDIT_LIBRARY``, fenced by maintenance and the epoch. A create is
keyed (``request_outcomes.keyed``): the same request key answers the first
create. Refusals are :class:`~backend.domain.passages.rules.PassageError`
and ``AccessRefused``.
"""

from __future__ import annotations

from typing import Any, Callable, Optional, TypeVar

from backend.db.database import Database
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.page_labels import commands as page_labels
from backend.domain.passages import passages
from backend.domain.request_outcomes import RequestKey
from backend.storage.objects import StorageBackend

T = TypeVar("T")

PASSAGE_PREFIX = "PS"


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T]) -> T:
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn)


def _id(value: Optional[str]) -> str:
    return (value or "").strip()


def _with_current_labels(db: Database, ctx: RequestContext, storage: StorageBackend,
                         rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Each Passage with the labels its pages show now, beside the labels captured."""
    shown: dict[str, list[str]] = {}
    for item in rows:
        asset_id = item["asset_id"]
        if asset_id not in shown:
            pages = page_labels.of_asset(db, ctx, storage, asset_id)
            shown[asset_id] = [] if pages is None else pages[1]
        # A replaced file's pages are another document's.
        labels = shown[asset_id] if item["source_state"] == "current" else []
        for edge in ("start", "end"):
            index = item["page_index_" + edge]
            item["current_page_label_" + edge] = labels[index] if index < len(labels) else ""
    return rows


def of_work(db: Database, ctx: RequestContext, storage: StorageBackend,
            work_id: Optional[str]) -> Optional[list[dict[str, Any]]]:
    wid = _id(work_id)
    found = library_query(db, ctx, lambda scope: passages.of_work(scope, wid))
    return None if found is None else _with_current_labels(db, ctx, storage, found)


def detail(db: Database, ctx: RequestContext, storage: StorageBackend,
           passage_id: Optional[str]) -> Optional[dict[str, Any]]:
    pid = _id(passage_id)
    item = library_query(db, ctx, lambda scope: passages.row(scope, pid))
    return None if item is None else _with_current_labels(db, ctx, storage, [item])[0]


def create(db: Database, ctx: RequestContext, storage: StorageBackend, body: dict[str, Any],
           key: RequestKey) -> dict[str, Any]:
    from backend.domain import request_outcomes

    passage_id = generate(PASSAGE_PREFIX)
    asset_id = body.get("asset_id")
    # Read before the transaction: it can open the file.
    pages = page_labels.of_asset(db, ctx, storage, asset_id) if passages.usable(asset_id) else None

    def run(scope: LibraryScope) -> dict[str, Any]:
        item = passages.create(scope, passage_id, body, pages)
        # At capture the pages show the labels captured.
        return {**item, "current_page_label_start": item["page_label_start"],
                "current_page_label_end": item["page_label_end"]}

    return _command(db, ctx, lambda scope: request_outcomes.keyed(scope, ctx, key, run))


def update(db: Database, ctx: RequestContext, storage: StorageBackend, passage_id: Optional[str],
           base_revision: Any, fields: dict[str, Any]) -> dict[str, Any]:
    pid = _id(passage_id)
    item = _command(db, ctx, lambda scope: passages.update(scope, pid, base_revision, fields))
    return _with_current_labels(db, ctx, storage, [item])[0]


def delete(db: Database, ctx: RequestContext, passage_id: Optional[str]) -> None:
    pid = _id(passage_id)
    _command(db, ctx, lambda scope: passages.delete(scope, pid))
