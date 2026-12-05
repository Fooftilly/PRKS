"""Page-label rows on PostgreSQL (#446): ``prks.asset_page_labels``.

**Target.** The Work-addressed API names a Work; its labels are those of the
Work's primary managed-PDF Asset, the Asset its annotations live on
(``annotations.store``). A Work without one has no labels.

**Native labels.** The labels of the pristine upload are read from its bytes
and kept on the row with the ``ingest_sha256`` they were read from. A
replacement changes that hash, so the row's native labels are stale until
they are read again (:func:`save_native`).

**Revisions.** ``revision`` advances once per change to what the Asset shows
or writes into its bytes. The working bytes embed the labels of
``materialized_revision`` only while the Asset's ``content_sha256`` is still
``materialized_sha256``.

**Locks.** A write takes the Work row, then the Asset row ``FOR UPDATE``
(``annotations.store.lock_target``, the order every writer of an Asset's
state takes), and decides on what it reads under that lock.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, LiteralString, Optional

from backend.domain.annotations import store as annotation_store
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.page_labels import rules
from backend.domain.page_labels.rules import Ranges

_ASSET: LiteralString = """
SELECT a.id, a.work_id, a.storage_locator, a.source_locator, a.content_sha256, a.ingest_sha256
FROM prks.assets a
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind = 'managed_file'
"""
_ROW: LiteralString = """
SELECT native_sha256, page_count, native_ranges, custom_ranges, revision,
       materialized_revision, materialized_sha256
FROM prks.asset_page_labels
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_UPSERT_NATIVE: LiteralString = """
INSERT INTO prks.asset_page_labels AS l (library_id, asset_id, native_sha256, page_count, native_ranges)
VALUES (%(library_id)s, %(asset_id)s, %(sha256)s, %(page_count)s, %(native)s::jsonb)
ON CONFLICT (asset_id) DO UPDATE
SET native_sha256 = EXCLUDED.native_sha256, page_count = EXCLUDED.page_count,
    native_ranges = EXCLUDED.native_ranges, updated_at = now(),
    revision = l.revision + CASE WHEN l.native_sha256 IS NULL THEN 0 ELSE 1 END
WHERE l.library_id = %(library_id)s
"""
_ADD_UNREAD: LiteralString = """
INSERT INTO prks.asset_page_labels (library_id, asset_id) VALUES (%(library_id)s, %(asset_id)s)
ON CONFLICT (asset_id) DO NOTHING
"""
_SET_CUSTOM: LiteralString = """
UPDATE prks.asset_page_labels
SET custom_ranges = %(custom)s::jsonb, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_MARK: LiteralString = """
UPDATE prks.asset_page_labels
SET materialized_revision = %(revision)s, materialized_sha256 = %(sha256)s, updated_at = now()
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_DELETE: LiteralString = (
    "DELETE FROM prks.asset_page_labels WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s"
)
_HAS_ROW: LiteralString = (
    "SELECT 1 FROM prks.asset_page_labels WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s"
)
_TOUCH_WORK: LiteralString = (
    "UPDATE prks.works SET updated_at = now() WHERE library_id = %(library_id)s AND id = %(work_id)s"
)


@dataclass(frozen=True)
class Asset:
    """The managed-PDF Asset labels belong to, and the objects that hold its bytes."""

    asset_id: str
    work_id: str
    storage_locator: str
    source_locator: Optional[str]
    content_sha256: str
    ingest_sha256: str

    @property
    def pristine_locator(self) -> str:
        """The object native labels are read from.

        The kept source, else the working object: a rewrite keeps the
        upload as the source (``lifecycle.replace_object``), so without one
        the working bytes are the upload.
        """
        return self.source_locator or self.storage_locator


@dataclass(frozen=True)
class Labels:
    """One Asset's row. ``native_sha256`` is empty and ``page_count`` 0 until the pristine bytes are read."""

    native_sha256: str
    page_count: int
    native: Ranges
    custom: Optional[Ranges]
    revision: int
    materialized_revision: int
    materialized_sha256: Optional[str]

    @property
    def shown(self) -> Ranges:
        return self.native if self.custom is None else self.custom

    @property
    def for_pdf(self) -> Ranges:
        """The mapping the working bytes hold."""
        return rules.pdf_form(self.shown)

    def native_current(self, asset: Asset) -> bool:
        return self.native_sha256 == asset.ingest_sha256

    def materialized(self, asset: Asset) -> bool:
        return self.materialized_revision == self.revision and self.materialized_sha256 == asset.content_sha256


def read_asset(scope: LibraryScope, asset_id: str, *, lock: bool = False) -> Optional[Asset]:
    row = scope.execute(_ASSET + " FOR UPDATE" if lock else _ASSET, {"asset_id": asset_id}).fetchone()
    if row is None:
        return None
    return Asset(str(row["id"]), str(row["work_id"]), str(row["storage_locator"]),
                 None if row["source_locator"] is None else str(row["source_locator"]),
                 str(row["content_sha256"]), str(row["ingest_sha256"]))


def read_labels(scope: LibraryScope, asset_id: str) -> Optional[Labels]:
    row = scope.execute(_ROW, {"asset_id": asset_id}).fetchone()
    if row is None:
        return None
    custom = row["custom_ranges"]
    return Labels(str(row["native_sha256"] or ""), int(row["page_count"] or 0), rules.stored(row["native_ranges"]),
                  None if custom is None else rules.stored(custom),
                  int(row["revision"]), int(row["materialized_revision"]),
                  None if row["materialized_sha256"] is None else str(row["materialized_sha256"]))


def work_asset(scope: LibraryScope, work_id: str, *, lock: bool = False) -> Optional[Asset]:
    """The Work's managed-PDF Asset; None for a missing Work or one without a managed PDF.

    ``lock`` takes the Work row and then the Asset row for a write.
    """
    target = (annotation_store.lock_target if lock else annotation_store.read_target)(scope, work_id)
    if target is None or target.asset_id is None:
        return None
    return read_asset(scope, target.asset_id)


def lock_asset(scope: LibraryScope, seen: Asset, *, rewrite: bool = False) -> Optional[Asset]:
    """Lock ``seen``'s Work and then the Asset for a write; None when the Asset is gone or left that Work.

    A merged Work's Asset is not the primary one of the Work that holds it now.
    """
    lock = annotation_store.lock_for_rewrite if rewrite else annotation_store.lock_target
    if lock(scope, seen.work_id) is None:
        return None
    asset = read_asset(scope, seen.asset_id, lock=True)
    return None if asset is None or asset.work_id != seen.work_id else asset


def _json(ranges: Ranges) -> str:
    return json.dumps(rules.wire(ranges), ensure_ascii=False, separators=(",", ":"))


def add_unread(scope: LibraryScope, asset_id: str) -> None:
    """Give the Asset a row when it has none: its working bytes are then not taken as current."""
    scope.execute(_ADD_UNREAD, {"asset_id": asset_id})


def save_native(scope: LibraryScope, asset: Asset, page_count: int, native: Ranges) -> None:
    """Record the labels read from the bytes ``asset.ingest_sha256``; a re-read advances the revision."""
    scope.execute(_UPSERT_NATIVE, {"asset_id": asset.asset_id, "sha256": asset.ingest_sha256,
                                   "page_count": page_count, "native": _json(native)})


def set_custom(scope: LibraryScope, asset: Asset, custom: Optional[Ranges]) -> None:
    scope.execute(_SET_CUSTOM, {"asset_id": asset.asset_id, "custom": None if custom is None else _json(custom)})
    scope.execute(_TOUCH_WORK, {"work_id": asset.work_id})


def mark_materialized(scope: LibraryScope, asset_id: str, revision: int, sha256: str) -> None:
    scope.execute(_MARK, {"asset_id": asset_id, "revision": revision, "sha256": sha256})


def has_labels(scope: LibraryScope, asset_id: str) -> bool:
    return scope.execute(_HAS_ROW, {"asset_id": asset_id}).fetchone() is not None


def drop(scope: LibraryScope, asset_id: str) -> None:
    scope.execute(_DELETE, {"asset_id": asset_id})
