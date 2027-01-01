"""Processing items: reads, the draft edit and delete (§11.5; ``160_processing.sql``).

Every function runs in the caller's Library command or query. An item's
public form carries its draft (fields, roles by ``order_index`` then
creation, tags by name) while it is ``ready``, and ``draft: None`` once it
is a marker. A refusal is :class:`Refused`, with the item as it now is when
the caller needs it (a revision conflict, a marker); a request that breaks a
field rule is ``ValueError``.
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects import lifecycle
from backend.domain.organization import folders
from backend.domain.works import metadata_rules, new_work
from backend.pdf import pdf_facts
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey

READY = "ready"
IMPORTED = "imported"
DELETED = "deleted"

NOT_FOUND = "ENTITY_NOT_FOUND"
ITEM_IMPORTED = "PROCESSING_ITEM_IMPORTED"
PAGE_CHANGED = "PROCESSING_PAGE_CHANGED"
ITEM_DELETED = "PROCESSING_ITEM_DELETED"
WORK_DELETED = "IMPORTED_WORK_DELETED"
REVISION_CONFLICT = "REVISION_CONFLICT"
FOLDER_NOT_FOUND = "FOLDER_NOT_FOUND"
PERSON_NOT_FOUND = "PERSON_NOT_FOUND"
TAG_NOT_FOUND = "TAG_NOT_FOUND"
WORK_NOT_FOUND = "WORK_NOT_FOUND"

TEXT_FIELDS: tuple[LiteralString, ...] = (
    "title", "published_date", "abstract", "source_url", "author_text", "year", "publisher",
    "location", "edition", "journal", "volume", "issue", "pages", "isbn", "doi", "private_notes",
)
DRAFT_FIELDS: tuple[LiteralString, ...] = (*TEXT_FIELDS, "status_draft", "doc_type", "thumb_page",
                                           "target_folder_id")
DRAFT_STATUSES = ("Planned", "In Progress", "Completed", "Paused", "Not Started")
DEFAULT_PAGE_SIZE = 100
MAX_PAGE_SIZE = 500


class Refused(Exception):
    """The command changed nothing: ``code`` says why, ``item`` is the item as it now is (or None)."""

    def __init__(self, code: str, item: Optional[dict[str, Any]] = None) -> None:
        super().__init__(code)
        self.code = code
        self.item = item


_TIMESTAMP: LiteralString = "'YYYY-MM-DD HH24:MI:SS'"
_ITEM_COLUMNS: LiteralString = (
    "i.id, i.original_filename, i.object_locator, i.sha256, i.byte_size, i.media_format, i.status, i.revision,"
    " i.upload_key, i.imported_work_id, i.pdf_facts, i.created_at AS position_at,"
    " to_char(i.created_at AT TIME ZONE 'UTC', " + _TIMESTAMP + ") AS created_at,"
    " to_char(i.updated_at AT TIME ZONE 'UTC', " + _TIMESTAMP + ") AS updated_at,"
    " to_char(i.imported_at AT TIME ZONE 'UTC', " + _TIMESTAMP + ") AS imported_at,"
    " to_char(i.deleted_at AT TIME ZONE 'UTC', " + _TIMESTAMP + ") AS deleted_at"
)
_DRAFT_COLUMNS: LiteralString = (
    "d.title, d.status_draft, d.published_date, d.abstract, d.source_url, d.author_text, d.year,"
    " d.publisher, d.location, d.edition, d.journal, d.volume, d.issue, d.pages, d.isbn, d.doi,"
    " d.doc_type, d.private_notes, d.thumb_page, d.target_folder_id"
)
_SELECT: LiteralString = (
    "SELECT " + _ITEM_COLUMNS + ", d.item_id AS draft_id, " + _DRAFT_COLUMNS
    + " FROM prks.processing_items i"
    " LEFT JOIN prks.processing_item_drafts d ON d.library_id = i.library_id AND d.item_id = i.id"
    " WHERE i.library_id = %(library_id)s"
)
# The queue's pages: keyset on (created_at, id), so an upload or a removal
# between pages neither repeats nor skips an item that stays. The row
# comparison is an index bound on processing_items_ready, so a deep page
# seeks rather than scanning the pages before it.
_PAGE_ORDER: LiteralString = " ORDER BY i.created_at, i.id COLLATE \"C\" LIMIT %(limit)s"
FIRST_PAGE_SQL: LiteralString = _SELECT + " AND i.status = 'ready'" + _PAGE_ORDER
NEXT_PAGE_SQL: LiteralString = (
    _SELECT + " AND i.status = 'ready'"
    " AND (i.created_at, i.id COLLATE \"C\") > (%(after_at)s::timestamptz, %(after_id)s::text)" + _PAGE_ORDER
)
_ONE_SQL: LiteralString = _SELECT + " AND i.id = %(item_id)s"
# Shared with an upload replay: import and delete take the item FOR UPDATE,
# so a replay waits for them and then answers with what they committed.
_SHARE_BY_UPLOAD_KEY_SQL: LiteralString = """
SELECT id FROM prks.processing_items
WHERE library_id = %(library_id)s AND upload_key = %(upload_key)s
FOR KEY SHARE
"""
# An edit holds the item against import and delete; those change `status`,
# a key column (the draft's key), so they take the stronger lock.
_LOCK_FOR_EDIT_SQL: LiteralString = """
SELECT id, status, revision FROM prks.processing_items
WHERE library_id = %(library_id)s AND id = %(item_id)s
FOR NO KEY UPDATE
"""
_LOCK_FOR_STATUS_SQL: LiteralString = """
SELECT id, status, revision, object_locator, imported_work_id, imported_choice FROM prks.processing_items
WHERE library_id = %(library_id)s AND id = %(item_id)s
FOR UPDATE
"""
_ROLES_SQL: LiteralString = """
SELECT r.item_id, p.id AS person_id, p.first_name, p.last_name, r.role_type, r.order_index, r.credit_name
FROM prks.processing_item_roles r
JOIN prks.persons p ON p.library_id = r.library_id AND p.id = r.person_id
WHERE r.library_id = %(library_id)s AND r.item_id = ANY(%(item_ids)s::text[])
ORDER BY r.item_id COLLATE "C", r.order_index, r.seq
"""
# As every Tag listing: ASCII-only case folding, then bytes.
_TAGS_SQL: LiteralString = """
SELECT it.item_id, t.id, t.name, t.color,
       to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at
FROM prks.processing_item_tags it
JOIN prks.tags t ON t.library_id = it.library_id AND t.id = it.tag_id
WHERE it.library_id = %(library_id)s AND it.item_id = ANY(%(item_ids)s::text[])
ORDER BY it.item_id COLLATE "C",
         t.name COLLATE prks.name_order,
         t.id COLLATE "C"
"""
# Held until COMMIT, so a Person or Tag cannot be deleted under a link written here.
_PERSONS_SQL: LiteralString = """
SELECT id FROM prks.persons WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C" FOR KEY SHARE
"""
_TAG_IDS_SQL: LiteralString = """
SELECT id FROM prks.tags WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C" FOR KEY SHARE
"""
_CLEAR_ROLES_SQL: LiteralString = """
DELETE FROM prks.processing_item_roles WHERE library_id = %(library_id)s AND item_id = %(item_id)s
"""
_INSERT_ROLES_SQL: LiteralString = """
INSERT INTO prks.processing_item_roles (library_id, item_id, person_id, role_type, order_index, credit_name)
SELECT %(library_id)s, %(item_id)s, person_id, role_type, order_index, credit_name
FROM unnest(%(persons)s::text[], %(types)s::text[], %(orders)s::integer[], %(credits)s::text[])
     WITH ORDINALITY AS wanted(person_id, role_type, order_index, credit_name, n)
ORDER BY n
"""
_CLEAR_TAGS_SQL: LiteralString = """
DELETE FROM prks.processing_item_tags WHERE library_id = %(library_id)s AND item_id = %(item_id)s
"""
_INSERT_TAGS_SQL: LiteralString = """
INSERT INTO prks.processing_item_tags (library_id, item_id, tag_id)
SELECT %(library_id)s, %(item_id)s, tag_id FROM unnest(%(tags)s::text[]) AS wanted(tag_id)
ON CONFLICT DO NOTHING
"""
_BUMP_SQL: LiteralString = """
UPDATE prks.processing_items SET revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(item_id)s
"""
_TAGGED_SQL: LiteralString = """
SELECT DISTINCT item_id FROM prks.processing_item_tags
WHERE library_id = %(library_id)s AND tag_id = %(tag_id)s
"""
_LOCK_ITEMS_SQL: LiteralString = """
SELECT id FROM prks.processing_items
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C" FOR NO KEY UPDATE
"""
_MOVE_TAG_SQL: LiteralString = """
INSERT INTO prks.processing_item_tags (library_id, item_id, tag_id)
SELECT library_id, item_id, %(target)s FROM prks.processing_item_tags
WHERE library_id = %(library_id)s AND tag_id = %(source)s
ON CONFLICT DO NOTHING
"""
_DROP_TAG_SQL: LiteralString = """
DELETE FROM prks.processing_item_tags WHERE library_id = %(library_id)s AND tag_id = %(tag_id)s
RETURNING item_id
"""
_BUMP_ITEMS_SQL: LiteralString = """
UPDATE prks.processing_items SET revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""
_PERSON_DRAFTS_SQL: LiteralString = """
SELECT DISTINCT item_id FROM prks.processing_item_roles
WHERE library_id = %(library_id)s AND person_id = %(person_id)s
"""
_PERSON_ROLES_SQL: LiteralString = """
SELECT item_id, role_type, bool_or(person_id = %(target)s) AS on_target,
       max(credit_name) FILTER (WHERE person_id = %(source)s) AS source_credit,
       max(credit_name) FILTER (WHERE person_id = %(target)s) AS target_credit
FROM prks.processing_item_roles
WHERE library_id = %(library_id)s AND person_id = ANY(ARRAY[%(source)s, %(target)s])
GROUP BY item_id, role_type
HAVING bool_or(person_id = %(source)s)
ORDER BY item_id COLLATE "C", role_type COLLATE "C"
"""
_FILL_PERSON_CREDITS_SQL: LiteralString = """
UPDATE prks.processing_item_roles AS r SET credit_name = k.credit_name
FROM unnest(%(item_ids)s::text[], %(role_types)s::text[], %(credit_names)s::text[])
     AS k(item_id, role_type, credit_name)
WHERE r.library_id = %(library_id)s AND r.person_id = %(target)s AND r.item_id = k.item_id
  AND r.role_type = k.role_type
"""
_DROP_SHARED_PERSON_ROLES_SQL: LiteralString = """
DELETE FROM prks.processing_item_roles AS r
USING unnest(%(item_ids)s::text[], %(role_types)s::text[]) AS k(item_id, role_type)
WHERE r.library_id = %(library_id)s AND r.person_id = %(source)s AND r.item_id = k.item_id
  AND r.role_type = k.role_type
"""
_MOVE_PERSON_ROLES_SQL: LiteralString = """
UPDATE prks.processing_item_roles SET person_id = %(target)s
WHERE library_id = %(library_id)s AND person_id = %(source)s
"""
# The draft goes first: its key refuses the status change while it exists.
# Its roles and tags cascade with it.
DROP_DRAFT_SQL: LiteralString = """
DELETE FROM prks.processing_item_drafts WHERE library_id = %(library_id)s AND item_id = %(item_id)s
"""
_MARK_DELETED_SQL: LiteralString = """
UPDATE prks.processing_items
SET status = 'deleted', deleted_at = now(), object_locator = NULL, pdf_facts = NULL, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(item_id)s
"""
# One statement per field; each column name comes from this table, never from the request.
_FIELD_SQL: dict[str, LiteralString] = {
    field: "UPDATE prks.processing_item_drafts SET " + field + " = %(value)s"
           " WHERE library_id = %(library_id)s AND item_id = %(item_id)s"
    for field in DRAFT_FIELDS
}


# -- reads ----------------------------------------------------------------------


def _role_public(row: Any) -> dict[str, Any]:
    first = (row["first_name"] or "").strip()
    last = (row["last_name"] or "").strip()
    name = " ".join(part for part in (first, last) if part).strip() or row["person_id"] or "Unknown"
    return {"person_id": row["person_id"], "person_name": name, "role_type": row["role_type"],
            "order_index": row["order_index"], "credit_name": row["credit_name"]}


def _tag_public(row: Any) -> dict[str, Any]:
    return {"id": row["id"], "name": row["name"], "color": row["color"], "created_at": row["created_at"]}


def _grouped(scope: LibraryScope, query: LiteralString, convert: Any,
             item_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = defaultdict(list)
    if item_ids:
        for row in scope.execute(query, {"item_ids": item_ids}):
            out[str(row["item_id"])].append(convert(row))
    return out


def _public(row: Any, roles: list[dict[str, Any]], tags: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": row["id"],
        "original_filename": row["original_filename"],
        "sha256": row["sha256"],
        "byte_size": int(row["byte_size"]),
        "media_format": row["media_format"],
        "status": row["status"],
        "revision": int(row["revision"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "imported_at": row["imported_at"],
        "imported_work_id": row["imported_work_id"],
        "deleted_at": row["deleted_at"],
        "pdf": None,
        "draft": None,
    }
    if row["draft_id"] is not None:
        draft: dict[str, Any] = {field: row[field] for field in TEXT_FIELDS}
        draft.update(status_draft=row["status_draft"], doc_type=row["doc_type"], thumb_page=row["thumb_page"],
                     target_folder_id=row["target_folder_id"] or "", roles=roles, tags=tags)
        out["draft"] = draft
        facts = pdf_facts.from_stored(row["pdf_facts"])
        out["pdf"] = facts.as_dict() if facts else None
    return out


def _publish(scope: LibraryScope, rows: list[Any]) -> list[dict[str, Any]]:
    drafted = [str(row["id"]) for row in rows if row["draft_id"] is not None]
    roles = _grouped(scope, _ROLES_SQL, _role_public, drafted)
    tags = _grouped(scope, _TAGS_SQL, _tag_public, drafted)
    return [_public(row, roles.get(str(row["id"]), []), tags.get(str(row["id"]), [])) for row in rows]


_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_CURSOR_RE = re.compile(r"^(\d{1,20})~(PI-[0-9A-F]{32})$")


@dataclass(frozen=True)
class Cursor:
    """Where a queue page ended: the last item's upload time and id. Opaque to clients."""

    created_at: datetime
    item_id: str

    def encode(self) -> str:
        return f"{(self.created_at - _EPOCH) // timedelta(microseconds=1)}~{self.item_id}"

    @classmethod
    def decode(cls, text: str) -> Cursor:
        match = _CURSOR_RE.fullmatch(text or "")
        if match is None:
            raise ValueError("Invalid queue cursor.")
        try:
            return cls(_EPOCH + timedelta(microseconds=int(match.group(1))), match.group(2))
        except OverflowError as exc:  # past datetime's range: never a cursor PRKS issued
            raise ValueError("Invalid queue cursor.") from exc


@dataclass(frozen=True)
class Page:
    """At most ``limit`` ready items, and the cursor of the next page (None on the last)."""

    items: list[dict[str, Any]]
    next: Optional[Cursor]


def queue(scope: LibraryScope, *, limit: int = DEFAULT_PAGE_SIZE, after: Optional[Cursor] = None) -> Page:
    """One page of the queue: ``ready`` items, oldest upload first, after ``after``. Markers are not listed.

    The read is bounded: at most ``limit`` (1 to :data:`MAX_PAGE_SIZE`) items
    with their drafts.
    """
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_PAGE_SIZE:
        raise ValueError(f"limit must be between 1 and {MAX_PAGE_SIZE}.")
    if after is None:
        rows = scope.execute(FIRST_PAGE_SQL, {"limit": limit + 1}).fetchall()
    else:
        rows = scope.execute(NEXT_PAGE_SQL, {"after_at": after.created_at, "after_id": after.item_id,
                                             "limit": limit + 1}).fetchall()
    more = len(rows) > limit
    rows = rows[:limit]
    last = rows[-1] if more else None
    return Page(_publish(scope, rows),
                Cursor(last["position_at"], str(last["id"])) if last is not None else None)


def item(scope: LibraryScope, item_id: str) -> Optional[dict[str, Any]]:
    """One item in any state, or None when this Library has none with that id."""
    row = scope.execute(_ONE_SQL, {"item_id": item_id}).fetchone()
    return None if row is None else _publish(scope, [row])[0]


def by_upload_key(scope: LibraryScope, upload_key: str) -> Optional[dict[str, Any]]:
    """The item holding ``upload_key``, read after any import or delete of it has finished."""
    row = scope.execute(_SHARE_BY_UPLOAD_KEY_SQL, {"upload_key": upload_key}).fetchone()
    return None if row is None else item(scope, str(row["id"]))


def object_of(scope: LibraryScope, item_id: str) -> Optional[tuple[StorageKey, int, str]]:
    """A ``ready`` item's PDF, its size and hash for the preview; None for a sound, a marker or no item."""
    row = scope.execute(_ONE_SQL, {"item_id": item_id}).fetchone()
    if row is None or row["object_locator"] is None or row["media_format"] is not None:
        return None
    return StorageKey(NAMESPACE_ASSET_OBJECTS, str(row["object_locator"])), int(row["byte_size"]), str(row["sha256"])


def media_of(scope: LibraryScope, item_id: str) -> Optional[tuple[StorageKey, int, str]]:
    """A ``ready`` item's sound file, video, picture or e-book, its size and format; None for a PDF, a marker or no item."""
    row = scope.execute(_ONE_SQL, {"item_id": item_id}).fetchone()
    if row is None or row["object_locator"] is None or row["media_format"] is None:
        return None
    return StorageKey(NAMESPACE_ASSET_OBJECTS, str(row["object_locator"])), int(row["byte_size"]), str(row["media_format"])


def refuse_marker(found: dict[str, Any]) -> None:
    """Raise the refusal a marker answers to an edit or a delete; nothing for a ``ready`` item."""
    if found["status"] == IMPORTED:
        raise Refused(ITEM_IMPORTED, found)
    if found["status"] == DELETED:
        raise Refused(ITEM_DELETED, found)


# -- edit -------------------------------------------------------------------------


@dataclass(frozen=True)
class Update:
    """A draft edit, checked before anything is read: the fields, and roles and tags when given."""

    fields: dict[str, Any]
    roles: Optional[list[Any]]
    tags: Optional[list[Any]]


def parse_update(fields: Any) -> Update:
    """A draft edit: allow-list, ``status`` alias, normalization.

    Unknown keys are ignored. Raises ``ValueError`` for an invalid status or
    a NUL in a value (PostgreSQL text cannot hold it).
    """
    from backend.domain.works.metadata_rules import normalize_doc_type

    if not isinstance(fields, dict):
        raise ValueError("JSON object body required.")
    updates = dict(fields)
    roles = updates.pop("roles", None)
    tags = updates.pop("tags", None)
    if "status" in updates and "status_draft" not in updates:
        updates["status_draft"] = updates.pop("status")
    updates = {key: value for key, value in updates.items() if key in DRAFT_FIELDS}
    if "doc_type" in updates:
        updates["doc_type"] = normalize_doc_type(updates.get("doc_type"))
    if "status_draft" in updates:
        status = str(updates.get("status_draft") or "").strip()
        if status not in DRAFT_STATUSES:
            raise ValueError("Invalid status_draft value.")
        updates["status_draft"] = status
    if "thumb_page" in updates:
        updates["thumb_page"] = metadata_rules.thumb_page_or_none(updates.get("thumb_page"))
    if "target_folder_id" in updates:
        raw = updates.get("target_folder_id")
        updates["target_folder_id"] = None if raw is None or str(raw).strip() == "" else str(raw).strip()
    for key in list(updates):
        if key in ("thumb_page", "target_folder_id"):
            continue
        updates[key] = "" if updates[key] is None else str(updates[key]).strip()
    for value in updates.values():
        if isinstance(value, str) and "\x00" in value:
            raise ValueError("Processing item fields cannot contain NUL.")
    new_work.check({key: value for key, value in updates.items() if key in TEXT_FIELDS})
    if roles is not None and not isinstance(roles, list):
        raise ValueError("roles must be an array.")
    if tags is not None and not isinstance(tags, list):
        raise ValueError("tags must be an array.")
    return Update(updates, roles, tags)


def _existing(scope: LibraryScope, query: LiteralString, ids: Iterable[str]) -> set[str]:
    wanted = sorted(set(ids))
    if not wanted:
        return set()
    return {str(row["id"]) for row in scope.execute(query, {"ids": wanted})}


def _wanted_roles(scope: LibraryScope, item_id: str, roles: list[Any]) -> list[tuple[str, str, int, str]]:
    """The roles to stage, in payload order: (person, role_type, payload index, credit name)."""
    from backend.domain.people.role_rules import PEOPLE_ROLE_TYPE_SET, validate_credit_name

    candidates = [(index, str(role.get("person_id") or "").strip(), str(role.get("role_type") or "").strip(),
                   role.get("credit_name") or "")
                  for index, role in enumerate(roles) if isinstance(role, dict)]
    candidates = [entry for entry in candidates if entry[1] and entry[2]]
    for _index, _person, role_type, credit in candidates:
        if role_type not in PEOPLE_ROLE_TYPE_SET:
            raise ValueError(f"Unsupported role_type: {role_type}")
        validate_credit_name(credit)
        if "\x00" in credit:
            raise ValueError("Processing item fields cannot contain NUL.")
    found = _existing(scope, _PERSONS_SQL, (entry[1] for entry in candidates))
    normalized: list[tuple[str, str, int, str]] = []
    seen: set[tuple[str, str]] = set()
    for index, person_id, role_type, credit in candidates:
        if person_id not in found:
            raise Refused(PERSON_NOT_FOUND, item(scope, item_id))
        if (person_id, role_type) in seen:
            continue
        seen.add((person_id, role_type))
        normalized.append((person_id, role_type, index, credit))
    return normalized


def _wanted_tags(scope: LibraryScope, item_id: str, tags: list[Any]) -> list[str]:
    """The Tags to stage, in payload order, each once."""
    candidates = [str(entry.get("id") or entry.get("tag_id") or "").strip()
                  for entry in tags if isinstance(entry, dict)]
    candidates = [tag_id for tag_id in candidates if tag_id]
    found = _existing(scope, _TAG_IDS_SQL, candidates)
    wanted: list[str] = []
    for tag_id in candidates:
        if tag_id in wanted:
            continue
        if tag_id not in found:
            raise Refused(TAG_NOT_FOUND, item(scope, item_id))
        wanted.append(tag_id)
    return wanted


def update(scope: LibraryScope, item_id: str, revision: int, request: Update) -> dict[str, Any]:
    """Apply ``request`` to the draft of the item at ``revision``; the item after the edit.

    All or nothing, and the revision advances once. Lock order
    (``__init__``): a target Folder ``FOR KEY SHARE``, the item ``FOR NO KEY
    UPDATE``, then the named Persons and Tags ``FOR KEY SHARE``. Refused with
    ``NOT_FOUND``, a marker's code whatever the revision,
    ``REVISION_CONFLICT``, or ``FOLDER_NOT_FOUND`` / ``PERSON_NOT_FOUND`` /
    ``TAG_NOT_FOUND`` for a Folder, Person or Tag that does not exist (with the current item). Adding a tag link writes
    a peer table of the Tag merge, so the caller runs the edit SERIALIZABLE
    when ``request.tags`` is given (§7.1).
    """
    target = request.fields.get("target_folder_id")
    folder_held = target is None or folders.share(scope, target)
    row = scope.execute(_LOCK_FOR_EDIT_SQL, {"item_id": item_id}).fetchone()
    if row is None:
        raise Refused(NOT_FOUND)
    if row["status"] != READY:
        current = item(scope, item_id)
        assert current is not None
        refuse_marker(current)
    if int(row["revision"]) != revision:
        raise Refused(REVISION_CONFLICT, item(scope, item_id))
    if not folder_held:
        raise Refused(FOLDER_NOT_FOUND, item(scope, item_id))
    roles = _wanted_roles(scope, item_id, request.roles) if request.roles is not None else None
    tags = _wanted_tags(scope, item_id, request.tags) if request.tags is not None else None
    for field in sorted(request.fields):
        scope.execute(_FIELD_SQL[field], {"item_id": item_id, "value": request.fields[field]})
    if roles is not None:
        scope.execute(_CLEAR_ROLES_SQL, {"item_id": item_id})
        if roles:
            scope.execute(_INSERT_ROLES_SQL, {"item_id": item_id, "persons": [r[0] for r in roles],
                                              "types": [r[1] for r in roles], "orders": [r[2] for r in roles],
                                              "credits": [r[3] for r in roles]})
    if tags is not None:
        scope.execute(_CLEAR_TAGS_SQL, {"item_id": item_id})
        if tags:
            scope.execute(_INSERT_TAGS_SQL, {"item_id": item_id, "tags": tags})
    scope.execute(_BUMP_SQL, {"item_id": item_id})
    after = item(scope, item_id)
    assert after is not None
    return after


# -- delete -----------------------------------------------------------------------


def lock_for_status(scope: LibraryScope, item_id: str) -> Optional[dict[str, Any]]:
    """The item row ``FOR UPDATE``, as import and delete take it; None when there is none."""
    row = scope.execute(_LOCK_FOR_STATUS_SQL, {"item_id": item_id}).fetchone()
    return None if row is None else dict(row)


def delete(scope: LibraryScope, item_id: str, revision: Optional[int] = None) -> dict[str, Any]:
    """Turn a ``ready`` item into a deleted marker and release its key; the marker.

    The draft goes with its roles and tags, and ``objects.cleanup`` deletes
    the bytes once nothing names them. Deleting a deleted marker again
    returns it unchanged; an imported marker is refused
    (``PROCESSING_ITEM_IMPORTED``). With ``revision``, a ready item somebody
    edited since is kept (``REVISION_CONFLICT``).
    """
    row = lock_for_status(scope, item_id)
    if row is None:
        raise Refused(NOT_FOUND)
    if row["status"] == READY:
        if revision is not None and int(row["revision"]) != revision:
            raise Refused(REVISION_CONFLICT, item(scope, item_id))
        scope.execute(DROP_DRAFT_SQL, {"item_id": item_id})
        scope.execute(_MARK_DELETED_SQL, {"item_id": item_id})
        lifecycle.release(scope, StorageKey(NAMESPACE_ASSET_OBJECTS, str(row["object_locator"])))
    current = item(scope, item_id)
    assert current is not None
    if current["status"] == IMPORTED:
        raise Refused(ITEM_IMPORTED, current)
    return current


def hold_tagged(scope: LibraryScope, tag_id: str) -> None:
    """Lock the drafts that carry ``tag_id``, as an edit does, before the Tag is locked."""
    ids = sorted(str(row["item_id"]) for row in scope.execute(_TAGGED_SQL, {"tag_id": tag_id}))
    if ids:
        scope.execute(_LOCK_ITEMS_SQL, {"ids": ids}).fetchall()


def retag(scope: LibraryScope, source: str, target: str) -> None:
    """Move the drafts' ``source`` Tag to ``target`` and advance each draft that changed.

    An edit replaces the whole tag list, so one made before the move must
    see a new revision, or it would drop ``target``.
    """
    scope.execute(_MOVE_TAG_SQL, {"source": source, "target": target})
    moved = sorted({str(row["item_id"]) for row in scope.execute(_DROP_TAG_SQL, {"tag_id": source})})
    if moved:
        scope.execute(_BUMP_ITEMS_SQL, {"ids": moved})


@dataclass(frozen=True)
class PersonRole:
    """One draft role a Person merge moves: whether the target already holds
    it, and the source's printed name when the target's role has none."""

    item_id: str
    role_type: str
    on_target: bool
    credit_name: Optional[str]


def hold_person_drafts(scope: LibraryScope, person_id: str) -> None:
    """Lock the drafts that credit ``person_id``, as an edit does, before the Persons are locked."""
    ids = sorted(str(row["item_id"]) for row in scope.execute(_PERSON_DRAFTS_SQL, {"person_id": person_id}))
    if ids:
        scope.execute(_LOCK_ITEMS_SQL, {"ids": ids}).fetchall()


def person_roles(scope: LibraryScope, source: str, target: str) -> tuple[PersonRole, ...]:
    """The draft roles of ``source``, as merging it into ``target`` would change them."""
    return tuple(
        PersonRole(str(row["item_id"]), str(row["role_type"]), bool(row["on_target"]),
                   str(row["source_credit"]) if row["on_target"] and row["source_credit"]
                   and not row["target_credit"] else None)
        for row in scope.execute(_PERSON_ROLES_SQL, {"source": source, "target": target}))


def move_person(scope: LibraryScope, source: str, target: str, moved: Sequence[PersonRole]) -> None:
    """Credit ``target`` with the draft roles of ``source`` and advance each draft.

    A role both hold stays the target's and keeps the source's printed name
    when it has none. An edit replaces the whole role list, so one made before
    the move must see a new revision, or it would put ``source`` back.
    """
    if not moved:
        return
    pair = {"source": source, "target": target}
    fills = [role for role in moved if role.credit_name is not None]
    if fills:
        scope.execute(_FILL_PERSON_CREDITS_SQL, {**pair, "item_ids": [r.item_id for r in fills],
                                                 "role_types": [r.role_type for r in fills],
                                                 "credit_names": [r.credit_name for r in fills]})
    shared = [role for role in moved if role.on_target]
    if shared:
        scope.execute(_DROP_SHARED_PERSON_ROLES_SQL, {**pair, "item_ids": [r.item_id for r in shared],
                                                      "role_types": [r.role_type for r in shared]})
    scope.execute(_MOVE_PERSON_ROLES_SQL, pair)
    scope.execute(_BUMP_ITEMS_SQL, {"ids": sorted({role.item_id for role in moved})})


def untag(scope: LibraryScope, tag_id: str) -> None:
    """Remove a deleted Tag from every draft.

    No revision moves: a stale edit that names the Tag is refused, and one
    that does not has nothing to restore.
    """
    scope.execute(_DROP_TAG_SQL, {"tag_id": tag_id})
