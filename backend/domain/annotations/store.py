"""Annotation rows, revisions and reads on PostgreSQL (L-A-1 #635).

**Target.** The Work-addressed API names a Work; its annotations are those of
the Work's primary Manifestation's primary Asset when that Asset is a managed
PDF or an e-book (:class:`Target`). A Work without one has no annotations and
cannot get any. The annotations of an e-book are never written into its bytes,
and its page index counts the sections. Identity is ``(asset_id, id)``: one viewer id on two Assets (two copies
of a PDF) names two annotations, so an operation can only ever reach the
Asset its Work resolves to.

**Revisions.** Each annotation's conflict unit is the scope
``asset-annotation/[asset_id, id]`` (``docs/work-identity-model.md`` §14.2,
the Asset-owned form of SQLite's ``pdf-annotation/[work_id, id]``), with
SQLite's rules: a create leaves it at 0, only a change or a delete advances
it, and a deleted annotation's scope stays as its tombstone. The Asset's
``canonical_annotation_set_revision`` advances once per command that changes
the set. Scopes keyed by the Asset follow it through a Work merge untouched.

**Locks.** Every write takes the Work row ``FOR NO KEY UPDATE`` (the order
every Works command uses) and then the Asset row ``FOR UPDATE`` (§7.4), so
the writes on one Asset's annotations are serialized and each decides on
committed state: revisions are read under that lock and a scope row is
locked only to advance it. A Work delete takes the Work ``FOR UPDATE`` and
so waits for, or is waited for by, any annotation write. A materialization
(:mod:`backend.domain.annotations.materialize`) takes the Work ``FOR UPDATE``
from the start, as ``lifecycle.replace_object`` does.
"""

from __future__ import annotations

import itertools
import json
import re
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, LiteralString, Optional

from backend.domain.annotations import marked_text, search_words
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects.content_url import asset_content_url
from backend.domain.works import revisions
from backend.pdf.pdf_annotations import WorkAnnotationError, reconstruct_annotation
from backend.pdf.pdf_materialization import STALE_CODE

SCOPE_TYPE = "asset-annotation"
NO_PDF = "work_pdf_not_found"
_MALFORMED = "malformed_annotation_payload"
_MAX_ID_CHARS = 200
_MAX_PAGE_INDEX = 2**31 - 1

_LOCK_WORK: LiteralString = (
    "SELECT id FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s FOR NO KEY UPDATE"
)
# A materialization rewrites the Asset's bytes: it takes the Work row the way
# ``lifecycle.replace_object`` does, never upgrading a weaker lock it holds.
_LOCK_WORK_FOR_REWRITE: LiteralString = (
    "SELECT id FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s FOR UPDATE"
)
_WORK_EXISTS: LiteralString = (
    "SELECT id FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s"
)
_PRIMARY_FILE: LiteralString = """
SELECT a.id FROM prks.works w
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
JOIN prks.assets a
  ON a.library_id = m.library_id AND a.id = m.primary_asset_id AND a.manifestation_id = m.id
WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s AND a.kind = ANY(%(kinds)s::text[])
"""
_NAMED_FILE: LiteralString = """
SELECT id FROM prks.assets
WHERE library_id = %(library_id)s AND work_id = %(work_id)s AND id = %(asset_id)s AND kind = ANY(%(kinds)s::text[])
"""
_ASSET_REVISIONS: LiteralString = """
SELECT canonical_annotation_set_revision AS canonical, materialized_pdf_annotation_revision AS materialized,
       pdf_missing_annotation_ids AS missing, content_sha256, document_sha256 AS source_sha256
FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s
"""
_COLUMNS: LiteralString = """
SELECT id, type, content, page_index, color, geometry::text AS geometry_json,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
FROM prks.annotations
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
# SQLite's order: page, NULL first, then id by byte.
_ROWS: LiteralString = _COLUMNS + ' ORDER BY page_index ASC NULLS FIRST, id COLLATE "C"'
_ROW: LiteralString = _COLUMNS + " AND id = %(annotation_id)s"
# One viewer id can name annotations of several files: the one stored first is the original.
_LOCATIONS: LiteralString = """
SELECT n.work_id, n.page_index
FROM prks.annotations n
JOIN prks.works w ON w.library_id = n.library_id AND w.id = n.work_id
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.primary_asset_id = n.asset_id
WHERE n.library_id = %(library_id)s AND n.id = %(annotation_id)s
ORDER BY (n.work_id = %(first_work_id)s) IS TRUE DESC, n.created_at, n.asset_id COLLATE "C"
LIMIT 20
"""
# A highlight of a PDF gets its text from the file by a job. The reader of a book sends it along.
_QUOTE: LiteralString = """(SELECT left(%(quote)s::text, 10000) FROM prks.assets
    WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind <> 'managed_file')"""
_INSERT: LiteralString = """
INSERT INTO prks.annotations (library_id, asset_id, id, work_id, type, content, page_index, color, geometry, marked_text)
VALUES (%(library_id)s, %(asset_id)s, %(annotation_id)s, %(work_id)s, %(type)s, %(content)s,
        %(page_index)s, %(color)s, %(geometry)s::jsonb, COALESCE(""" + _QUOTE + """, ''))
"""
_SAME_PLACE: LiteralString = """(page_index IS NOT DISTINCT FROM %(page_index)s
          AND prks.marked_rects(type, geometry) IS NOT DISTINCT FROM prks.marked_rects(%(type)s, %(geometry)s::jsonb))"""
_UPDATE: LiteralString = """
UPDATE prks.annotations
SET type = %(type)s, content = %(content)s, page_index = %(page_index)s, color = %(color)s,
    marked_text = COALESCE(""" + _QUOTE + """, CASE WHEN """ + _SAME_PLACE + """ THEN marked_text ELSE '' END),
    marked_sha256 = CASE WHEN """ + _SAME_PLACE + """ THEN marked_sha256 END,
    marked_failed = marked_failed AND """ + _SAME_PLACE + """,
    geometry = %(geometry)s::jsonb, updated_at = now()
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(annotation_id)s
"""
_DELETE: LiteralString = """
DELETE FROM prks.annotations
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(annotation_id)s
"""
_BUMP_SET: LiteralString = """
UPDATE prks.assets
SET canonical_annotation_set_revision = canonical_annotation_set_revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(asset_id)s
RETURNING canonical_annotation_set_revision AS canonical
"""
_TOMBSTONES: LiteralString = """
SELECT scope_id, revision FROM prks.entity_revisions
WHERE library_id = %(library_id)s AND scope_type = %(scope_type)s
  AND left(scope_id, %(prefix_len)s) = %(prefix)s AND revision > 0
"""
_WORK_ANNOTATIONS: LiteralString = """
SELECT asset_id, id FROM prks.annotations
WHERE library_id = %(library_id)s AND work_id = %(work_id)s
"""
_DELETE_WORK_ANNOTATIONS: LiteralString = (
    "DELETE FROM prks.annotations WHERE library_id = %(library_id)s AND work_id = %(work_id)s"
)
_ASSET_ANNOTATIONS: LiteralString = """
SELECT asset_id, id FROM prks.annotations
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_DELETE_ASSET_ANNOTATIONS: LiteralString = (
    "DELETE FROM prks.annotations WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s"
)
_WORK_ASSETS: LiteralString = (
    'SELECT id FROM prks.assets WHERE library_id = %(library_id)s AND work_id = %(work_id)s ORDER BY id COLLATE "C"'
)
_ADVANCE_ASSET_SCOPES: LiteralString = """
UPDATE prks.entity_revisions SET revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND scope_type = %(scope_type)s
  AND left(scope_id, %(prefix_len)s) = %(prefix)s
"""


def scope_id(asset_id: str, annotation_id: str) -> str:
    """``[asset_id, annotation_id]`` in SQLite's canonical JSON form."""
    return json.dumps([asset_id, annotation_id], ensure_ascii=True, separators=(",", ":"))


def _scope_prefix(asset_id: str) -> dict[str, Any]:
    # Asset ids never contain a quote, so the prefix cannot reach another Asset.
    prefix = '["' + asset_id + '",'
    return {"scope_type": SCOPE_TYPE, "prefix": prefix, "prefix_len": len(prefix)}


@dataclass(frozen=True)
class Document:
    """What a viewer shows. Two files of one Work can hold the same bytes, so the hash alone does not name it."""

    asset_id: str
    source_sha256: str


@dataclass(frozen=True)
class Target:
    """The Asset a Work's annotations live on, its two set revisions and its document.

    ``source_sha256`` names the document: a replacement or a repair changes it, a
    rewrite of the working bytes (materialization, page labels) does not.
    """

    work_id: str
    asset_id: Optional[str]  # None: the Work has no managed PDF
    canonical: int = 0
    materialized: int = 0
    missing: tuple[str, ...] = ()  # annotations of the materialized set the bytes lack
    content_sha256: Optional[str] = None
    source_sha256: Optional[str] = None

    @property
    def document(self) -> Optional[Document]:
        return Document(self.asset_id, self.source_sha256) if self.asset_id and self.source_sha256 else None

    def params(self, **more: Any) -> dict[str, Any]:
        return {"work_id": self.work_id, "asset_id": self.asset_id, **more}


def _resolve(scope: LibraryScope, work_id: str, *, lock: bool, named: Optional[str] = None, books: bool = False) -> Target:
    kinds = ["managed_file", "book_file", "text_file"] if books else ["managed_file"]
    row = scope.execute(_PRIMARY_FILE if named is None else _NAMED_FILE,
                        {"work_id": work_id, "asset_id": named, "kinds": kinds}).fetchone()
    if row is None:
        return Target(work_id, None)
    asset_id = str(row["id"])
    query = _ASSET_REVISIONS + " FOR UPDATE" if lock else _ASSET_REVISIONS
    found = scope.execute(query, {"asset_id": asset_id}).fetchone()
    if found is None:  # pragma: no cover - the Work row is held and the Asset is its primary
        raise RuntimeError("the primary Asset vanished under its Work's lock")
    return Target(work_id, asset_id, int(found["canonical"]), int(found["materialized"]),
                  tuple(found["missing"] or ()), found["content_sha256"], found["source_sha256"])


def read_target(scope: LibraryScope, work_id: str, named: Optional[str] = None, *, books: bool = False) -> Optional[Target]:
    """The Work's annotation target in this snapshot; None when there is no such Work. ``named``: as for :func:`lock_target`.

    Only a caller that never writes or reads PDF bytes may ask for ``books``."""
    if scope.execute(_WORK_EXISTS, {"work_id": work_id}).fetchone() is None:
        return None
    return _resolve(scope, work_id, lock=False, named=named, books=books)


def lock_target(scope: LibraryScope, work_id: str, named: Optional[str] = None, *, books: bool = False) -> Optional[Target]:
    """Lock the Work, then its Asset, for a write; None when there is no such Work. ``named``: this file of the Work, not the main one."""
    if scope.execute(_LOCK_WORK, {"work_id": work_id}).fetchone() is None:
        return None
    return _resolve(scope, work_id, lock=True, named=named, books=books)


def lock_for_rewrite(scope: LibraryScope, work_id: str) -> Optional[Target]:
    """Lock the Work ``FOR UPDATE``, then its Asset, for a rewrite of the bytes; None when there is no such Work."""
    if scope.execute(_LOCK_WORK_FOR_REWRITE, {"work_id": work_id}).fetchone() is None:
        return None
    return _resolve(scope, work_id, lock=True)


def is_main(scope: LibraryScope, target: Target) -> bool:
    row = scope.execute(_PRIMARY_FILE, {"work_id": target.work_id, "kinds": ["managed_file", "book_file", "text_file"]}).fetchone()
    return row is not None and str(row["id"]) == target.asset_id


def require_pdf(target: Target) -> str:
    if target.asset_id is None:
        raise WorkAnnotationError(NO_PDF, "Work has no managed PDF.", 404)
    return target.asset_id


def locations(scope: LibraryScope, annotation_id: str, first_work_id: Optional[str]) -> list[dict[str, Any]]:
    """The Works whose reader shows an annotation with this id, and its page in each."""
    return [dict(row) for row in scope.execute(
        _LOCATIONS, {"annotation_id": annotation_id, "first_work_id": first_work_id})]


_WALK_DONE = object()
_UNSTORABLE_TEXT = re.compile("[\x00\ud800-\udfff]")


def _holds_unstorable_text(value: Any) -> bool:
    """NUL or a lone surrogate in any text, keys included.

    Iterative with one iterator per open container, so any depth is walked
    and auxiliary memory is bounded by depth, not by width.
    """
    stack: list[Iterator[Any]] = [iter((value,))]
    while stack:
        item = next(stack[-1], _WALK_DONE)
        if item is _WALK_DONE:
            stack.pop()
        elif isinstance(item, str):
            if _UNSTORABLE_TEXT.search(item):
                return True
        elif isinstance(item, dict):
            stack.append(itertools.chain.from_iterable(item.items()))
        elif isinstance(item, list):
            stack.append(iter(item))
    return False


def check_storable(normalized: dict[str, Any]) -> None:
    """Refuse what PostgreSQL cannot hold (SQLite stores it).

    NUL or a lone surrogate in any text (``text`` and ``jsonb`` refuse NUL;
    psycopg cannot encode a surrogate, a 500 before), an id over 200
    characters (the sync families' bound, ``annotations.rules``), and a page
    index beyond ``integer``.
    """
    page = normalized["page_index"]
    if (_holds_unstorable_text(normalized) or len(normalized["id"]) > _MAX_ID_CHARS
            or (page is not None and page > _MAX_PAGE_INDEX)):
        raise WorkAnnotationError(_MALFORMED, "Annotation cannot be stored.")


def _values(normalized: dict[str, Any]) -> dict[str, Any]:
    custom = normalized["geometry"].get("custom")
    quote = custom.get("quote") if isinstance(custom, dict) else None
    return {"quote": quote if isinstance(quote, str) else None,
            "annotation_id": normalized["id"], "type": normalized["type"], "content": normalized["content"],
            "page_index": normalized["page_index"], "color": normalized["color"],
            "geometry": json.dumps(normalized["geometry"], allow_nan=False)}


def asset_annotations(scope: LibraryScope, asset_id: str) -> list[dict[str, Any]]:
    """The Asset's annotations as the API returns them, in SQLite's order."""
    return [reconstruct_annotation(row) for row in scope.execute(_ROWS, {"asset_id": asset_id}).fetchall()]


def work_annotations(scope: LibraryScope, work_id: str) -> list[dict[str, Any]]:
    """The Work's annotations (its primary PDF's or e-book's); none for a missing Work or another file."""
    target = read_target(scope, work_id, books=True)
    if target is None or target.asset_id is None:
        return []
    return asset_annotations(scope, target.asset_id)


def current(scope: LibraryScope, asset_id: str, annotation_id: str) -> Optional[dict[str, Any]]:
    row = scope.execute(_ROW, {"asset_id": asset_id, "annotation_id": annotation_id}).fetchone()
    return None if row is None else reconstruct_annotation(row)


def revision(scope: LibraryScope, asset_id: str, annotation_id: str) -> int:
    key = scope_id(asset_id, annotation_id)
    return revisions.read(scope, SCOPE_TYPE, [key])[key]


def advance(scope: LibraryScope, asset_id: str, annotation_id: str) -> int:
    key = scope_id(asset_id, annotation_id)
    revisions.lock(scope, SCOPE_TYPE, key)
    return revisions.advance(scope, SCOPE_TYPE, key)


def insert(scope: LibraryScope, target: Target, normalized: dict[str, Any]) -> dict[str, Any]:
    """Construction: insert one normalized annotation; its revision stays 0."""
    check_storable(normalized)
    values = _values(normalized)
    scope.execute(_INSERT, target.params(**values))
    return reconstruct_annotation({"id": normalized["id"], "type": normalized["type"],
                                   "content": normalized["content"], "page_index": normalized["page_index"],
                                   "color": normalized["color"], "geometry_json": values["geometry"],
                                   "updated_at": None})


def update(scope: LibraryScope, target: Target, normalized: dict[str, Any]) -> int:
    """Rewrite one present annotation and advance its revision."""
    check_storable(normalized)
    scope.execute(_UPDATE, target.params(**_values(normalized)))
    return advance(scope, require_pdf(target), normalized["id"])


def delete(scope: LibraryScope, target: Target, annotation_id: str) -> Optional[int]:
    """Delete one annotation and advance its revision; None when it is absent."""
    asset_id = require_pdf(target)
    if scope.execute(_DELETE, target.params(annotation_id=annotation_id)).rowcount == 0:
        return None
    return advance(scope, asset_id, annotation_id)


def bump_set(scope: LibraryScope, target: Target) -> int:
    """Advance the Asset's canonical set revision after a change; returns it.

    Queues the read of the text under marks that have none yet, and writes
    the words that Search compares.
    """
    row = scope.execute(_BUMP_SET, target.params()).fetchone()
    if row is None:  # pragma: no cover - the Asset row is locked by this transaction
        raise RuntimeError("bump_set() needs the Asset locked first")
    asset_id = require_pdf(target)
    marked_text.queue_unread(scope, asset_id)
    search_words.refresh(scope, [asset_id])
    revisions.touch_works(scope, [target.work_id])
    return int(row["canonical"])


def snapshot(scope: LibraryScope, work_id: str, named: Optional[str] = None) -> Optional[dict[str, Any]]:
    """``get_work_annotations_snapshot``: values, revisions and set revisions from one snapshot.

    ``named``: a PDF of the Work in place of the main one; None when the Work has no such PDF.
    """
    target = read_target(scope, work_id, named, books=True)
    if target is None or (named is not None and target.asset_id is None):
        return None
    items: list[dict[str, Any]] = []
    present: list[dict[str, Any]] = []
    known_absent: dict[str, int] = {}
    if target.asset_id is not None:
        items = asset_annotations(scope, target.asset_id)
        ids = [str(item["id"]) for item in items]
        found = revisions.read(scope, SCOPE_TYPE, [scope_id(target.asset_id, i) for i in ids])
        present = [{"annotation_id": i, "revision": found[scope_id(target.asset_id, i)]} for i in ids]
        live = set(ids)
        for row in scope.execute(_TOMBSTONES, _scope_prefix(target.asset_id)).fetchall():
            annotation_id = json.loads(row["scope_id"])[1]
            if annotation_id not in live:
                known_absent[annotation_id] = int(row["revision"])
    return {"work_id": work_id, "items": items, "annotations": present, "known_absent": known_absent,
            "canonical_annotation_set_revision": target.canonical,
            "materialized_pdf_annotation_revision": target.materialized,
            "pdf_missing_annotation_ids": list(target.missing),
            "file_path": asset_content_url(target.asset_id, target.content_sha256) if target.asset_id else "",
            "source_sha256": target.source_sha256}


def materialization(scope: LibraryScope, work_id: str) -> Optional[dict[str, Any]]:
    """``get_work_pdf_materialization``: whether the stored bytes embed the current set."""
    target = read_target(scope, work_id)
    if target is None:
        return None
    stale = target.canonical > target.materialized
    return {"work_id": work_id, "canonical_annotation_set_revision": target.canonical,
            "materialized_pdf_annotation_revision": target.materialized, "stale": stale,
            "pdf_missing_annotation_ids": list(target.missing), "code": STALE_CODE if stale else None}


def release_asset(scope: LibraryScope, asset_id: str) -> None:
    """As :func:`release_work`, for one file whose Work stays. The caller holds the Work."""
    present = scope.execute(_ASSET_ANNOTATIONS, {"asset_id": asset_id}).fetchall()
    revisions.lock_many(scope, [(SCOPE_TYPE, scope_id(asset_id, str(row["id"]))) for row in present])
    scope.execute(_DELETE_ASSET_ANNOTATIONS, {"asset_id": asset_id})
    scope.execute(_ADVANCE_ASSET_SCOPES, _scope_prefix(asset_id))


def release_work(scope: LibraryScope, work_id: str) -> None:
    """Delete a Work's annotations before its Assets, leaving tombstones (§5.2).

    Called by the Work delete with the Work row held ``FOR UPDATE``. Every
    scope of the Work's Assets ends one revision on, an annotation never
    edited included (its row is ensured first), so the deleted state is
    recorded for every annotation the Work had.
    """
    present = scope.execute(_WORK_ANNOTATIONS, {"work_id": work_id}).fetchall()
    revisions.lock_many(scope, [(SCOPE_TYPE, scope_id(str(row["asset_id"]), str(row["id"]))) for row in present])
    scope.execute(_DELETE_WORK_ANNOTATIONS, {"work_id": work_id})
    for row in scope.execute(_WORK_ASSETS, {"work_id": work_id}).fetchall():
        scope.execute(_ADVANCE_ASSET_SCOPES, _scope_prefix(str(row["id"])))
