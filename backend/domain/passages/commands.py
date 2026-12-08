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
from backend.domain.objects.content_url import asset_content_url
from backend.domain.page_labels import commands as page_labels
from backend.domain.passages import passages, rules
from backend.domain.request_outcomes import RequestKey
from backend.storage.objects import StorageBackend, StorageObjectError

T = TypeVar("T")

PASSAGE_PREFIX = "PS"
#: Reads of the pages before a create gives up on an Asset that keeps changing.
_PAGE_READS = 3


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T]) -> T:
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn)


def _id(value: Optional[str]) -> str:
    return (value or "").strip()


def _with_current_labels(db: Database, ctx: RequestContext, storage: StorageBackend,
                         rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Each Passage with the labels its pages show now, beside the labels captured."""
    shown: dict[str, Optional[page_labels.AssetPages]] = {}
    for item in rows:
        asset_id = item["asset_id"]
        # A replaced file's pages are another document's.
        current = item["source_state"] == "current"
        if current and asset_id not in shown:
            try:
                shown[asset_id] = page_labels.of_asset(db, ctx, storage, asset_id)
            except StorageObjectError:
                # The stored Passage is still true; only the derived labels are unknown.
                shown[asset_id] = None
        pages = shown[asset_id] if current else None
        if pages is not None and pages.version[0] != str(item["source_sha256"]):
            # The file was replaced after the Passage was read.
            item["source_state"], pages = "replaced", None
        labels = [] if pages is None else pages.labels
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


def pages(db: Database, ctx: RequestContext, storage: StorageBackend,
          asset_id: Optional[str]) -> Optional[dict[str, Any]]:
    """What a capture on the file reads first; None when the Asset is absent."""
    aid = _id(asset_id)
    if not passages.usable(aid) or library_query(db, ctx, lambda scope: page_labels.pages_version(scope, aid)) is None:
        return None
    try:
        seen = page_labels.of_asset(db, ctx, storage, aid)
    except StorageObjectError:
        seen = None
    if seen is None:
        raise passages.refuse(passages.SOURCE_UNREADABLE)
    listed = sum(map(len, seen.labels)) <= rules.LISTED_LABEL_CHARS_MAX
    return {"asset_id": aid, "document_version": seen.version[1], "source_sha256": seen.version[0],
            "content_url": asset_content_url(aid, seen.content_sha256), "page_count": seen.page_count,
            "page_labels": seen.labels if listed else []}


def create(db: Database, ctx: RequestContext, storage: StorageBackend, body: dict[str, Any],
           key: RequestKey) -> dict[str, Any]:
    from backend.domain import request_outcomes

    passage_id = generate(PASSAGE_PREFIX)
    named = body.get("asset_id")
    asset_id: str = named if isinstance(named, str) and passages.usable(named) else ""
    for _ in range(_PAGE_READS):
        # Read before the transaction: it can open the file.
        try:
            seen = page_labels.of_asset(db, ctx, storage, asset_id) if asset_id else None
        except StorageObjectError:
            seen = None

        def run(scope: LibraryScope, seen: Optional[page_labels.AssetPages] = seen) -> dict[str, Any]:
            pages, version = (None, None) if seen is None else ((seen.page_count, seen.labels), seen.version)
            item = passages.create(scope, passage_id, body, pages, version,
                                   lambda scope: page_labels.pages_version(scope, asset_id))
            # At capture the pages show the labels captured.
            return {**item, "current_page_label_start": item["page_label_start"],
                    "current_page_label_end": item["page_label_end"]}

        try:
            return _command(db, ctx, lambda scope: request_outcomes.keyed(scope, ctx, key, run))
        except passages.SourceMoved:
            continue
    raise passages.refuse(passages.SOURCE_CHANGED)


def update(db: Database, ctx: RequestContext, storage: StorageBackend, passage_id: Optional[str],
           base_revision: Any, fields: dict[str, Any]) -> dict[str, Any]:
    pid = _id(passage_id)
    item = _command(db, ctx, lambda scope: passages.update(scope, pid, base_revision, fields))
    return _with_current_labels(db, ctx, storage, [item])[0]


def delete(db: Database, ctx: RequestContext, passage_id: Optional[str]) -> None:
    pid = _id(passage_id)
    _command(db, ctx, lambda scope: passages.delete(scope, pid))
