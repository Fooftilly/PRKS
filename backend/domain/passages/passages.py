"""Passages: the store (#50; ``docs/passages.md``).

**Identity.** The request names the Asset. The Work, the Manifestation and
``source_sha256`` come from the Asset's row in the create transaction, never
from the request. The captured page labels are what the Asset shows when
the server captures. No statement here changes a Passage's Asset.

**Replaced files.** A PDF replacement or repair (``objects.replace``) puts another
document into the same Asset. A Passage keeps what it captured and reads
``source_state`` ``replaced``: its hash is no longer the Asset's
``document_sha256``, so its pages and geometry describe bytes the Asset no
longer holds.

**Locks.** A create locks the Asset's Work ``FOR NO KEY UPDATE`` (the order
every Works command uses), then holds the Asset row ``FOR NO KEY UPDATE``:
its state, its document, its page labels and the count of its Passages stay
true until COMMIT, and two creates on one Asset run one after the other. The request
names the document the selection was made on; a create on any other
document is ``source_changed``, so a quote never lands on a document it was
not selected from. The pages are read before the transaction, so the create
compares what that read saw with the locked Asset (:class:`SourceMoved`).
An edit and a delete hold the Passage row; the delete then holds the
Arguments that quote it (``arguments.release_passages``).

**Revisions.** ``revision`` starts at 0 and advances by one on every change
of ``title``. An edit names the revision its form opened on; any other is
``revision_conflict`` (409).
"""

from __future__ import annotations

from typing import Any, Callable, Literal, LiteralString, Optional

from psycopg.types.json import Jsonb

from backend.domain.annotations import search_words
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.passages import rules
from backend.domain.passages.rules import PassageError
from backend.domain.research import arguments

NOT_FOUND = ("not_found", "Passage not found.", 404)
SOURCE_NOT_FOUND = ("source_not_found", "The file of this Passage was not found.", 404)
SOURCE_UNAVAILABLE = ("source_unavailable", "A Passage needs a stored file that is not in the trash.", 409)
CORRECTED_NOT_FOUND = ("corrected_passage_not_found", "The Passage to correct is not on this file.", 404)
ANNOTATION_NOT_FOUND = ("annotation_not_found", "The annotation is not on this file.", 404)
SOURCE_UNREADABLE = ("source_unreadable", "This file cannot be read as a PDF.", 409)
SOURCE_CHANGED = ("source_changed", "The file or its page labels changed during the capture. Try again.", 409)
TOO_MANY = ("too_many_passages", "This file has too many Passages.", 409)
CHANGED_ELSEWHERE = ("revision_conflict",
                     "This Passage changed in another tab or on another device after you started editing.", 409)

_ASSET_WORK_SQL: LiteralString = """
SELECT w.id FROM prks.works w
JOIN prks.assets a ON a.library_id = w.library_id AND a.work_id = w.id
WHERE w.library_id = %(library_id)s AND a.id = %(asset_id)s
FOR NO KEY UPDATE OF w
"""
_ASSET_EXISTS_SQL: LiteralString = "SELECT 1 FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s"
_ASSET_SQL: LiteralString = """
SELECT id, work_id, kind, state, document_sha256
FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s FOR NO KEY UPDATE
"""
_COUNT_SQL: LiteralString = (
    "SELECT count(*) AS n FROM prks.passages WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s"
)
_ON_ASSET_SQL: LiteralString = """
SELECT 1 FROM prks.passages
WHERE library_id = %(library_id)s AND id = %(passage_id)s AND asset_id = %(asset_id)s FOR KEY SHARE
"""
_ANNOTATION_SQL: LiteralString = """
SELECT 1 FROM prks.annotations
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(annotation_id)s FOR KEY SHARE
"""
_INSERT_SQL: LiteralString = """
INSERT INTO prks.passages (library_id, id, asset_id, work_id, source_sha256, page_index_start, page_index_end,
                           page_label_start, page_label_end, quote, prefix, suffix, geometry, capture_method,
                           capture_detail, annotation_id, corrects_passage_id, title)
VALUES (%(library_id)s, %(passage_id)s, %(asset_id)s, %(work_id)s, %(source_sha256)s, %(page_index_start)s,
        %(page_index_end)s, %(page_label_start)s, %(page_label_end)s, %(quote)s, %(prefix)s, %(suffix)s,
        %(geometry)s, %(capture_method)s, %(capture_detail)s, %(annotation_id)s, %(corrects_passage_id)s, %(title)s)
ON CONFLICT (id) DO NOTHING
RETURNING id
"""
_COLUMNS: LiteralString = """
SELECT p.id, p.work_id, a.manifestation_id, p.asset_id, a.state AS asset_state, p.source_sha256,
       CASE WHEN p.source_sha256 IS NOT DISTINCT FROM a.document_sha256 THEN 'current' ELSE 'replaced' END
         AS source_state,
       p.page_index_start, p.page_index_end, p.page_label_start, p.page_label_end,
       p.quote, p.prefix, p.suffix, p.geometry, p.capture_method, p.capture_detail,
       p.annotation_id, p.corrects_passage_id,
       COALESCE((SELECT array_agg(c.id ORDER BY c.created_at, c.id COLLATE "C") FROM prks.passages c
                 WHERE c.library_id = p.library_id AND c.corrects_passage_id = p.id), '{}') AS corrected_by,
       p.title, p.revision,
       to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
       to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
FROM prks.passages p
JOIN prks.assets a ON a.library_id = p.library_id AND a.id = p.asset_id
WHERE p.library_id = %(library_id)s
"""
_ROW_SQL: LiteralString = _COLUMNS + " AND p.id = %(passage_id)s"
_OF_WORK_SQL: LiteralString = _COLUMNS + """ AND p.work_id = %(work_id)s
ORDER BY p.asset_id COLLATE "C", p.page_index_start, date_trunc('second', p.created_at), p.id COLLATE "C"
"""
_IDS_OF_WORK_SQL: LiteralString = """
SELECT id FROM prks.passages WHERE library_id = %(library_id)s AND work_id = %(work_id)s ORDER BY id COLLATE "C"
"""
_WORK_SQL: LiteralString = "SELECT 1 FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s"
_HELD_SQL: LiteralString = """
SELECT title, revision FROM prks.passages
WHERE library_id = %(library_id)s AND id = %(passage_id)s
"""
_LOCK_SQL: LiteralString = _HELD_SQL + " FOR UPDATE"
# A key share stays possible: each edit refreshes the search words of all Passages of its Asset.
_EDIT_SQL: LiteralString = _HELD_SQL + " FOR NO KEY UPDATE"
_SHARE_SQL: LiteralString = _HELD_SQL + " FOR KEY SHARE"
_LOCKS: dict[str, LiteralString] = {"share": _SHARE_SQL, "edit": _EDIT_SQL, "delete": _LOCK_SQL}
_UPDATE_SQL: LiteralString = """
UPDATE prks.passages SET title = %(title)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(passage_id)s
RETURNING asset_id
"""
_DELETE_SQL: LiteralString = (
    "DELETE FROM prks.passages WHERE library_id = %(library_id)s AND id = %(passage_id)s"
)
_LOCK_ASSET_SQL: LiteralString = """
SELECT id FROM prks.passages WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
ORDER BY id COLLATE "C" FOR UPDATE
"""
_DELETE_MANY_SQL: LiteralString = (
    "DELETE FROM prks.passages WHERE library_id = %(library_id)s AND id = ANY(%(passage_ids)s)"
)


#: Names an Asset's document and its page-label mapping: ``(ingest hash, document version, mapping revision)``.
Version = tuple[str, str, int]


#: Tries to lock an Asset under its Work while merges keep moving it.
_OWNER_READS = 3


class SourceMoved(Exception):
    """The Asset's page labels changed after the pages were read: read them again."""


class IdTaken(Exception):
    """A Passage holds the id, in this Library or another."""


def refuse(rule: tuple[str, str, int]) -> PassageError:
    return PassageError(*rule)


def usable(entity_id: Any) -> bool:
    # PostgreSQL text cannot hold NUL; no stored id does.
    return isinstance(entity_id, str) and bool(entity_id) and "\x00" not in entity_id


def _locked_asset(scope: LibraryScope, asset_id: Any) -> Optional[Any]:
    """The Asset's row, locked after its Work; None when there is no such Asset."""
    if not usable(asset_id):
        return None
    for _ in range(_OWNER_READS):
        work = scope.execute(_ASSET_WORK_SQL, {"asset_id": asset_id}).fetchone()
        if work is None:
            # A merge that the lock waited for deleted the Work it found: the Asset has another owner now.
            if scope.execute(_ASSET_EXISTS_SQL, {"asset_id": asset_id}).fetchone() is None:
                return None
            continue
        asset = scope.execute(_ASSET_SQL, {"asset_id": asset_id}).fetchone()
        if asset is None:
            return None
        # A merge committed between the two locks moved the Asset to another Work.
        if asset["work_id"] == work["id"]:
            return asset
    raise refuse(SOURCE_CHANGED)


def _plain(found: Any) -> dict[str, Any]:
    item = dict(found)
    item["corrected_by"] = list(item["corrected_by"])
    return item


def row(scope: LibraryScope, passage_id: str) -> Optional[dict[str, Any]]:
    if not usable(passage_id):
        return None
    found = scope.execute(_ROW_SQL, {"passage_id": passage_id}).fetchone()
    return None if found is None else _plain(found)


def row_or_refuse(scope: LibraryScope, passage_id: str) -> dict[str, Any]:
    item = row(scope, passage_id)
    if item is None:
        raise refuse(NOT_FOUND)
    return item


def of_work(scope: LibraryScope, work_id: str) -> Optional[list[dict[str, Any]]]:
    """The Passages on every file of the Work, by file and page; None when the Work is absent."""
    if not usable(work_id) or scope.execute(_WORK_SQL, {"work_id": work_id}).fetchone() is None:
        return None
    return [_plain(found) for found in scope.execute(_OF_WORK_SQL, {"work_id": work_id})]


def ids_of_work(scope: LibraryScope, work_id: str) -> Optional[list[str]]:
    """The ids of the Passages on every file of the Work; None when the Work is absent."""
    if not usable(work_id) or scope.execute(_WORK_SQL, {"work_id": work_id}).fetchone() is None:
        return None
    return [str(found["id"]) for found in scope.execute(_IDS_OF_WORK_SQL, {"work_id": work_id})]


def create(scope: LibraryScope, passage_id: str, body: dict[str, Any],
           pages: Optional[tuple[Optional[int], Callable[[int], str]]], seen: Optional[Version],
           version: Callable[[LibraryScope], Optional[Version]]) -> dict[str, Any]:
    """Capture a Passage on the Asset ``body`` names; the stored Passage.

    ``pages`` is the Asset's page count (None for an e-book, whose sections only its reader counts) and the label a page shows, and
    ``seen`` the version that read named; both None when its file cannot be
    read. ``version`` names the Asset's version under its lock.
    :class:`SourceMoved` when only the page labels differ from ``seen``.
    """
    asset_id = body.get("asset_id")
    quote = rules.quote(body.get("quote"))
    prefix = rules.context(body.get("prefix", ""), field="prefix")
    suffix = rules.context(body.get("suffix", ""), field="suffix")
    title = rules.title(body.get("title", ""))
    method, detail = rules.capture(body.get("capture_method"), body.get("capture_detail", {}))
    document = rules.base_document_version(body.get("base_document_version"))
    asset = _locked_asset(scope, asset_id)
    if asset is None:
        raise refuse(SOURCE_NOT_FOUND)
    if asset["kind"] not in (("book_file", "text_file") if method == "reader_text" else ("managed_file",)) or asset["state"] != "active":
        raise refuse(SOURCE_UNAVAILABLE)
    now = version(scope)
    if now is None or now[1] != document:
        raise refuse(SOURCE_CHANGED)
    if seen is not None and seen != now:
        raise SourceMoved()
    if pages is None:
        raise refuse(SOURCE_UNREADABLE)
    page_count, label = pages
    first, last = rules.pages(body.get("page_index_start"), body.get("page_index_end"), rules.SECTIONS_MAX if page_count is None else page_count)
    geometry = rules.geometry(body.get("geometry"), first, last, method)
    labels = rules.section(first, last, detail) if method == "reader_text" else (label(first), label(last))
    corrects, annotation = body.get("corrects_passage_id"), body.get("annotation_id")
    if corrects is not None and (not usable(corrects) or scope.execute(
            _ON_ASSET_SQL, {"passage_id": corrects, "asset_id": asset_id}).fetchone() is None):
        raise refuse(CORRECTED_NOT_FOUND)
    if annotation is not None and (not usable(annotation) or scope.execute(
            _ANNOTATION_SQL, {"annotation_id": annotation, "asset_id": asset_id}).fetchone() is None):
        raise refuse(ANNOTATION_NOT_FOUND)
    count = scope.execute(_COUNT_SQL, {"asset_id": asset_id}).fetchone()
    assert count is not None
    if int(count["n"]) >= rules.PASSAGES_PER_ASSET_MAX:
        raise refuse(TOO_MANY)
    made = scope.execute(_INSERT_SQL, {
        "passage_id": passage_id, "asset_id": asset_id, "work_id": asset["work_id"],
        "source_sha256": asset["document_sha256"], "page_index_start": first, "page_index_end": last,
        "page_label_start": labels[0], "page_label_end": labels[1],
        "quote": quote, "prefix": prefix, "suffix": suffix, "geometry": Jsonb(geometry),
        "capture_method": method, "capture_detail": Jsonb(detail), "annotation_id": annotation,
        "corrects_passage_id": corrects, "title": title,
    }).fetchone()
    if made is None:
        raise IdTaken(passage_id)
    search_words.refresh(scope, [str(asset_id)])
    return row_or_refuse(scope, passage_id)


def held(
    scope: LibraryScope, passage_id: str, *, lock: Literal["share", "edit", "delete"] = "share",
) -> Optional[tuple[str, int]]:
    """The Passage's title and revision under its row lock; None when this Library holds no such Passage."""
    if not usable(passage_id):
        return None
    found = scope.execute(_LOCKS[lock], {"passage_id": passage_id}).fetchone()
    return None if found is None else (str(found["title"]), int(found["revision"]))


def set_title(scope: LibraryScope, passage_id: str, title: str) -> None:
    asset = scope.execute(_UPDATE_SQL, {"passage_id": passage_id, "title": title}).fetchone()
    if asset is not None:
        search_words.refresh(scope, [str(asset["asset_id"])])


def remove(scope: LibraryScope, passage_id: str) -> None:
    """Delete the Passage held ``FOR UPDATE``; a citation that quotes it keeps its Work and its pages."""
    arguments.release_passages(scope, [passage_id])
    scope.execute(_DELETE_SQL, {"passage_id": passage_id})


def remove_of_asset(scope: LibraryScope, asset_id: str) -> None:
    """Delete every Passage of a file that is being deleted, as :func:`remove` does."""
    ids = [str(row["id"]) for row in scope.execute(_LOCK_ASSET_SQL, {"asset_id": asset_id})]
    if ids:
        arguments.release_passages(scope, ids)
        scope.execute(_DELETE_MANY_SQL, {"passage_ids": ids})


def update(scope: LibraryScope, passage_id: str, base_revision: Any, fields: dict[str, Any]) -> dict[str, Any]:
    """Change ``title`` on the revision the editor opened; the stored Passage."""
    base = rules.base_revision(base_revision)
    if "title" not in fields:
        raise PassageError("nothing_to_update", "Nothing to update.")
    title = rules.title(fields["title"])
    stored = held(scope, passage_id, lock="edit")
    if stored is None:
        raise refuse(NOT_FOUND)
    if base != stored[1]:
        raise refuse(CHANGED_ELSEWHERE)
    if title != stored[0]:
        set_title(scope, passage_id, title)
    return row_or_refuse(scope, passage_id)


def delete(scope: LibraryScope, passage_id: str) -> None:
    """Delete the Passage; a Passage that corrects it stays and names nothing."""
    if held(scope, passage_id, lock="delete") is None:
        raise refuse(NOT_FOUND)
    remove(scope, passage_id)
