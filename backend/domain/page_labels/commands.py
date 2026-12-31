"""An Asset's page labels for one actor: what ``backend/api/page_labels.py`` calls (#446).

:func:`read` answers what the Work's PDF shows; :func:`save` stores the
user's mapping, or with ``ranges: null`` goes back to the PDF's own labels.
Both name a Work and act on its managed-PDF Asset.

Native labels are read from the pristine bytes outside any transaction and
only until a row holds them. :func:`save` writes the row in one READ
COMMITTED command under the Work and Asset locks, refuses a
``base_revision`` that is not the row's revision (``PAGE_LABELS_STALE``),
and enqueues ``pdf.page_labels``, which writes the labels into the working
bytes (:mod:`.materialize`). The answer never waits for that write.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Any, Optional

from backend.db.database import Database
from backend.domain.annotations import store as annotation_store
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.page_labels import materialize, rules, store
from backend.domain.page_labels.materialize import Native
from backend.domain.page_labels.rules import UNREADABLE, PageLabelsRefused
from backend.pdf.pdf_page_labels import PageLabelsUnreadable
from backend.storage.objects import StorageBackend, StorageObjectError

STALE = "PAGE_LABELS_STALE"
NO_WORK = "work_not_found"
NO_PDF = "work_pdf_not_found"

Seen = tuple[Optional[store.Asset], Optional[store.Labels], bool]


class NotFound(LookupError):
    """No such Work (``NO_WORK``), or it has no managed PDF (``NO_PDF``)."""


class Stale(ValueError):
    """The mapping, or the document, changed since the client read it."""


def _seen(scope: LibraryScope, work_id: str) -> Seen:
    target = annotation_store.read_target(scope, work_id)
    if target is None or target.asset_id is None:
        return None, None, target is not None
    asset = store.read_asset(scope, target.asset_id)
    return asset, None if asset is None else store.read_labels(scope, target.asset_id), True


def _require(seen: Seen) -> store.Asset:
    asset, _labels, work_exists = seen
    if asset is None:
        raise NotFound(NO_PDF if work_exists else NO_WORK)
    return asset


def _native(storage: StorageBackend, asset: store.Asset) -> Optional[Native]:
    """The document's own labels; None when the file cannot be read as a PDF."""
    try:
        return materialize.read_native(storage, asset)
    except PageLabelsUnreadable:
        return None


def _document_version(asset: store.Asset) -> str:
    """Names one upload into the Asset, or its repaired copy.

    Made from the upload's object, which no later upload reuses: the same
    bytes uploaded again are another document, with its own mapping.
    """
    return hashlib.sha256(f"{asset.asset_id}:{asset.upload_locator}:{asset.document_sha256}".encode()).hexdigest()[:16]


def _seen_with_native(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str,
                      capability: Capability) -> tuple[Seen, Optional[Native]]:
    """The Asset, its row and, while no row holds them, its native labels.

    A replacement between the two reads removes the object the first read
    named: the Asset is read once more. A second failure is the store's.
    """
    for last in (False, True):
        seen = library_query(db, ctx, lambda scope: _seen(scope, work_id), capability=capability)
        asset, labels, _ = seen
        if asset is None or (labels is not None and labels.native_current(asset)):
            return seen, None
        try:
            return seen, _native(storage, asset)
        except StorageObjectError:
            if last:
                raise
    raise AssertionError("unreachable")  # pragma: no cover


def _answer(asset: store.Asset, labels: Optional[store.Labels], native: Optional[Native]) -> dict[str, Any]:
    if labels is not None and labels.native_current(asset):
        page_count: Optional[int] = labels.page_count
        native_ranges, custom = labels.native, labels.custom
    else:
        page_count, native_ranges = native if native is not None else (None, ())
        kept = None if labels is None else labels.custom
        # A mapping whose row lags the document shows without the ranges the document has no page for.
        custom = None if kept is None or page_count is None else rules.within(kept, page_count)
    shown = native_ranges if custom is None else custom
    return {
        "work_id": asset.work_id,
        "asset_id": asset.asset_id,
        "page_count": page_count,
        "revision": 0 if labels is None else labels.revision,
        "document_version": _document_version(asset),
        "source": "custom" if custom is not None else ("pdf" if native_ranges else "none"),
        "ranges": rules.wire(shown),
        "native_ranges": rules.wire(native_ranges),
        # Every writer that replaces working bytes leaves a row: without one they are the upload's.
        "pdf_current": labels is None or labels.materialized(asset),
    }


@dataclass(frozen=True)
class AssetPages:
    """One Asset's pages as one read saw them."""

    #: None for an e-book.
    page_count: Optional[int]
    #: The mapping in force. A label is made only when asked for: a whole document's can be too long to hold.
    ranges: rules.Ranges
    #: What :func:`pages_version` answers while the document and its mapping are these.
    version: tuple[str, str, int]
    #: The working bytes the same read saw on the Asset.
    content_sha256: str

    def label(self, page: int) -> str:
        return rules.label(self.ranges, page) if self.page_count is not None and 0 <= page < self.page_count else ""

    def listed(self, chars: int) -> Optional[list[str]]:
        """The label of each page; None when they together pass ``chars`` characters."""
        return [] if self.page_count is None else rules.listed(self.ranges, self.page_count, chars)


def _version(asset: store.Asset, labels: Optional[store.Labels]) -> tuple[str, str, int]:
    return asset.document_sha256, _document_version(asset), 0 if labels is None else labels.revision


def pages_version(scope: LibraryScope, asset_id: str) -> Optional[tuple[str, str, int]]:
    """Names the Asset's document and mapping revision; None when the Asset is absent.

    Under the Asset's row lock it stays true until COMMIT: every writer of
    the document or the mapping holds that row.
    """
    asset = store.read_asset(scope, asset_id)
    if asset is None:
        book = store.read_book(scope, asset_id)
        return None if book is None else _book_version(book)
    return _version(asset, store.read_labels(scope, asset_id))


def _book_version(book: tuple[str, str]) -> tuple[str, str, int]:
    return book[0], book[0], 0


def of_asset(db: Database, ctx: RequestContext, storage: StorageBackend, asset_id: str) -> Optional[AssetPages]:
    """One Asset's pages; None when the Asset is absent or its file cannot be read as a PDF. An e-book has none, only its version."""
    def seen(scope: LibraryScope) -> tuple[Optional[store.Asset], Optional[store.Labels]]:
        asset = store.read_asset(scope, asset_id)
        return asset, None if asset is None else store.read_labels(scope, asset_id)

    for last in (False, True):
        asset, labels = library_query(db, ctx, seen)
        if asset is None:
            book = library_query(db, ctx, lambda scope: store.read_book(scope, asset_id))
            return None if book is None else AssetPages(None, (), _book_version(book), book[1])
        native = None
        if labels is None or not labels.native_current(asset):
            try:
                native = _native(storage, asset)
            except StorageObjectError:
                if last:
                    raise
                continue
        answer = _answer(asset, labels, native)
        if answer["page_count"] is None:
            return None
        return AssetPages(answer["page_count"], rules.parse(answer["ranges"]), _version(asset, labels),
                          asset.content_sha256)
    raise AssertionError("unreachable")  # pragma: no cover


def read(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str) -> dict[str, Any]:
    """What the Work's PDF shows as page labels; raises :class:`NotFound`."""
    seen, native = _seen_with_native(db, ctx, storage, work_id, Capability.READ_LIBRARY)
    _asset, labels, _ = seen
    return _answer(_require(seen), labels, native)


def save(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str,
         data: dict[str, Any]) -> dict[str, Any]:
    """Store the mapping ``data`` names at ``data["base_revision"]``; the new state.

    Raises :class:`NotFound`, :class:`~.rules.PageLabelsRefused` for a
    malformed mapping or an unreadable PDF, and :class:`Stale`.
    """
    base = data.get("base_revision")
    if type(base) is not int or base < 0:
        raise PageLabelsRefused("base_revision is the revision the mapping was read at.")
    document = data.get("base_document_version")
    if not isinstance(document, str):
        raise PageLabelsRefused("base_document_version is the document_version the mapping was read for.")
    if "ranges" not in data:
        raise PageLabelsRefused("ranges is a list, or null for the PDF's own labels.")
    seen, native = _seen_with_native(db, ctx, storage, work_id, Capability.EDIT_LIBRARY)
    asset, labels, _ = seen
    asset = _require(seen)
    if document != _document_version(asset):
        raise Stale(STALE)
    if labels is not None and labels.native_current(asset):
        page_count = labels.page_count
    else:
        if native is None:
            raise PageLabelsRefused("This file cannot be read as a PDF.", UNREADABLE)
        page_count = native[0]
    custom = None if data["ranges"] is None else rules.parse(data["ranges"], page_count)

    def write(scope: LibraryScope) -> dict[str, Any]:
        now = store.work_asset(scope, work_id, lock=True)
        if now is None:
            raise NotFound(NO_PDF)
        held = store.read_labels(scope, now.asset_id)
        if (now.asset_id != asset.asset_id or now.document_sha256 != asset.document_sha256
                or _document_version(now) != document or base != (0 if held is None else held.revision)):
            raise Stale(STALE)
        if held is None or not held.native_current(now):
            if native is None:
                raise Stale(STALE)
            store.save_native(scope, now, *native)
            held = store.read_labels(scope, now.asset_id)
            assert held is not None
        if custom != held.custom or held.revision == 0:
            store.set_custom(scope, now, custom)
            held = store.read_labels(scope, now.asset_id)
            assert held is not None
        if not held.materialized(now):
            materialize.enqueue(scope, now.asset_id)
        return _answer(now, held, None)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, write)
