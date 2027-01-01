"""Uploads into the Processing queue (§11.5 "Upload").

:func:`store` is the storage half and touches no database: it streams one
PDF, sound file, video, picture or e-book into a fresh ``asset-objects`` key through ``put_new``, which
hashes and syncs it before publishing (§11.2). Nothing is linearized: the
original bytes are the item's object and, after import, the Asset's.

:func:`register` is the database half, in one READ COMMITTED Library
command: it adopts the key, inserts the item and its empty draft and queues
the read of what the PDF says about itself (:mod:`.facts`), or,
when a concurrent upload with the same idempotency key committed first,
releases its own key and answers with the winner. Bytes no command adopts
(a refused body, a disconnect, a crash before the insert) are orphans the
sweep claims after its grace period; nothing here deletes.
"""

from __future__ import annotations

import posixpath
import re
from dataclasses import asdict, dataclass
from typing import Any, LiteralString, Optional, cast

from psycopg.types.json import Jsonb

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects import ingest, lifecycle, malware_scan, media_files
from backend.domain.objects.lifecycle import StoredObject
from backend.domain.objects.media_files import BOOKS, PICTURES, TEXTS, VIDEOS
from backend.domain.organization import folders
from backend.domain.processing import facts, items
from backend.domain.sources.registry import SavedFrom
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS, ObjectInfo, PartialWrites, StorageBackend, StorageKey, mint_name,
)

MAX_FILENAME_BYTES = 1024
# A part is held in memory, and a slow line must send one before the body deadline.
PART_BYTES = 4 * 1024 * 1024
UPLOAD_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
FALLBACK_FILENAME = "upload.pdf"

# Refusals of the body. Each leaves at most an unreferenced object.
NOT_A_PDF = "PROCESSING_NOT_A_PDF"
NOT_THE_SOUND = "PROCESSING_NOT_THE_SOUND"
NOT_THE_VIDEO = "PROCESSING_NOT_THE_VIDEO"
NOT_THE_EBOOK = "PROCESSING_NOT_THE_EBOOK"
NOT_THE_TEXT = "PROCESSING_NOT_THE_TEXT"
TOO_LARGE = "PROCESSING_UPLOAD_TOO_LARGE"
INCOMPLETE = "PROCESSING_UPLOAD_INCOMPLETE"
NOT_THE_PICTURE = "PROCESSING_NOT_THE_PICTURE"
PICTURE_UNREADABLE = "PROCESSING_PICTURE_UNREADABLE"
PICTURE_TOO_LARGE = "PROCESSING_PICTURE_TOO_LARGE"
PICTURE_NO_MEMORY = "PROCESSING_PICTURE_NO_MEMORY"
PICTURE_NOT_CHECKED = "PROCESSING_PICTURE_NOT_CHECKED"
STORAGE_FULL = "STORAGE_FULL"

_INSERT_ITEM_SQL: LiteralString = """
INSERT INTO prks.processing_items (library_id, id, original_filename, object_locator, sha256, byte_size,
                                   media_format, upload_key, uploaded_by, saved_from)
VALUES (%(library_id)s, %(item_id)s, %(filename)s, %(locator)s, %(sha256)s, %(size)s, %(media_format)s,
        %(upload_key)s, %(uploaded_by)s, %(saved_from)s)
ON CONFLICT (library_id, upload_key) DO NOTHING
RETURNING id
"""
_INSERT_DRAFT_SQL: LiteralString = """
INSERT INTO prks.processing_item_drafts (library_id, item_id, target_folder_id, doc_type)
VALUES (%(library_id)s, %(item_id)s, %(folder_id)s, %(doc_type)s)
"""
_SAME_ITEMS_SQL: LiteralString = """
SELECT id, original_filename FROM prks.processing_items
WHERE library_id = %(library_id)s AND status = 'ready' AND sha256 = %(sha256)s AND id <> %(item_id)s
ORDER BY created_at, id COLLATE "C"
LIMIT %(limit)s
"""
_SAME_WORKS_SQL: LiteralString = """
SELECT DISTINCT w.id, w.title FROM prks.assets a
JOIN prks.works w ON w.library_id = a.library_id AND w.id = a.work_id
WHERE a.library_id = %(library_id)s AND (a.content_sha256 = %(sha256)s OR a.ingest_sha256 = %(sha256)s)
ORDER BY w.id
LIMIT %(limit)s
"""


class UploadRefused(Exception):
    """The body was refused: ``code`` is one of this module's refusals."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


# A duplicate warning names at most this many items and Works of each kind,
# and says whether there are more: the bytes are allowed however often they repeat.
DUPLICATE_SAMPLE = 10
EMPTY: dict[str, Any] = {"items": [], "works": [], "more_items": False, "more_works": False}


@dataclass(frozen=True)
class Registered:
    """What an upload answers: the item, whether this request created it, and its duplicates."""

    item: dict[str, Any]
    created: bool
    duplicates: dict[str, Any]


def check_upload_key(upload_key: Any) -> str:
    if not isinstance(upload_key, str) or not UPLOAD_KEY_RE.fullmatch(upload_key):
        raise ValueError("Idempotency-Key must be 1-128 letters, digits or . _ : -")
    return upload_key


def display_filename(raw: Any) -> str:
    """The name the user sees: the last path component of what the client sent, never a path."""
    name = posixpath.basename(str(raw or "").replace("\\", "/")).strip()
    if "\x00" in name or any(ord(char) < 32 for char in name):
        raise ValueError("The filename contains control characters.")
    if len(name.encode("utf-8")) > MAX_FILENAME_BYTES:
        raise ValueError("The filename is too long.")
    return name or FALLBACK_FILENAME


_DOC_TYPES: dict[Optional[str], str] = {None: "article", **dict.fromkeys((*PICTURES, *TEXTS), "misc"),
                                       **dict.fromkeys(BOOKS, "book"), **dict.fromkeys(VIDEOS, "film")}
_REFUSALS = {"not_a_pdf": NOT_A_PDF, "too_large": TOO_LARGE, "incomplete": INCOMPLETE}


def check_length(content_length: int, max_bytes: int, media_format: Optional[str] = None) -> None:
    """Refuse a declared size before any byte is read."""
    try:
        ingest.check_pdf_length(content_length, max_bytes, media_format)
    except ingest.PdfBodyRefused as refused:
        raise UploadRefused(_REFUSALS[refused.reason]) from None


def room_for(storage: StorageBackend | PartialWrites, size: int) -> None:
    """Refuse (:data:`STORAGE_FULL`) ``size`` more bytes that the disk cannot take and keep its reserve."""
    if isinstance(storage, PartialWrites):
        space = storage.space()
        if size + space.reserve > space.free:
            raise UploadRefused(STORAGE_FULL)


def _not_the_kind(media_format: str) -> str:
    if media_format in PICTURES:
        return NOT_THE_PICTURE
    if media_format in BOOKS:
        return NOT_THE_EBOOK
    if media_format in TEXTS:
        return NOT_THE_TEXT
    return NOT_THE_VIDEO if media_format in VIDEOS else NOT_THE_SOUND


def check_kind(media_format: Optional[str], head: bytes) -> None:
    """Refuse a file whose first bytes are not those of its declared kind."""
    if media_format is None:
        if not head.startswith(ingest.PDF_MAGIC):
            raise UploadRefused(NOT_A_PDF)
    elif not media_files.holds(media_format, head[:media_files.HEAD_BYTES]):
        raise UploadRefused(_not_the_kind(media_format))


def store_parts(storage: PartialWrites, partial: str, generation: str, filename: str, size: int,
                media_format: Optional[str] = None) -> StoredObject:
    """The complete partial write ``partial`` under a fresh key, as :func:`store` leaves a body.

    Raises :class:`~backend.storage.objects.PartialGone` when it does not hold
    ``size`` bytes of ``generation`` or another request works on it.
    """
    info = storage.put_partial(_fresh_key(filename, media_format), partial, size, generation,
                               lambda handle: check_kind(media_format, handle.read(media_files.HEAD_BYTES)))
    return _screened(cast(StorageBackend, storage), info)


def _fresh_key(filename: str, media_format: Optional[str]) -> StorageKey:
    ending = ".pdf" if media_format is None else f".{media_format}"
    return StorageKey(NAMESPACE_ASSET_OBJECTS, mint_name(NAMESPACE_ASSET_OBJECTS, filename, ending))


def _screened(storage: StorageBackend, info: ObjectInfo) -> StoredObject:
    if info.sha256 is None:  # pragma: no cover - a stored file is hashed by default
        raise RuntimeError("the stored upload has no hash")
    malware_scan.screen(storage, info.key, context="processing-upload")
    return StoredObject(info.key, info.size, info.sha256, info.version)


def store(storage: StorageBackend, filename: str, body: ingest.PdfBody, content_length: int,
          max_bytes: int, media_format: Optional[str] = None) -> StoredObject:
    """Stream exactly ``content_length`` bytes of ``body`` into a fresh key; what was written.

    Refuses (:class:`UploadRefused`, nothing published) what
    :func:`~backend.domain.objects.ingest.pdf_body_writer` refuses, and
    (``malware_scan.MalwareRefused``, nothing adopted) what the malware
    scan policy refuses.
    """
    check_length(content_length, max_bytes, media_format)
    room_for(storage, content_length)
    key = _fresh_key(filename, media_format)
    try:
        info = storage.put_new(key, ingest.pdf_body_writer(body, content_length, max_bytes, media_format=media_format))
    except ingest.PdfBodyRefused as refused:
        if media_format is not None and refused.reason == "not_a_pdf":
            raise UploadRefused(_not_the_kind(media_format)) from None
        raise UploadRefused(_REFUSALS[refused.reason]) from None
    return _screened(storage, info)


def existing(scope: LibraryScope, upload_key: str) -> Registered | None:
    """The answer for an upload key already used, in any state; None when the key is free.

    A deleted marker is answered as it is: the caller refuses it with
    ``PROCESSING_ITEM_DELETED`` once its command has committed.
    """
    found = items.by_upload_key(scope, upload_key)
    if found is None:
        return None
    return Registered(found, False, duplicates(scope, found) if found["status"] == items.READY else EMPTY)


def duplicates(scope: LibraryScope, found: dict[str, Any]) -> dict[str, Any]:
    """Other ``ready`` items and Works of this Library with the same bytes; a warning only.

    Each list is the first :data:`DUPLICATE_SAMPLE` (oldest item first,
    Works by id), with ``more_items`` and ``more_works`` set when there are
    more, so the read stays bounded however often the bytes repeat.
    """
    params = {"sha256": found["sha256"], "item_id": found["id"], "limit": DUPLICATE_SAMPLE + 1}
    same_items = [{"id": row["id"], "original_filename": row["original_filename"]}
                  for row in scope.execute(_SAME_ITEMS_SQL, params)]
    same_works = [{"id": row["id"], "title": row["title"]} for row in scope.execute(_SAME_WORKS_SQL, params)]
    return {
        "items": same_items[:DUPLICATE_SAMPLE],
        "works": same_works[:DUPLICATE_SAMPLE],
        "more_items": len(same_items) > DUPLICATE_SAMPLE,
        "more_works": len(same_works) > DUPLICATE_SAMPLE,
    }


def register(scope: LibraryScope, storage: StorageBackend, obj: StoredObject, *, item_id: str,
             upload_key: str, filename: str, uploaded_by: str | None, folder_id: str = "",
             media_format: Optional[str] = None, saved_from: Optional[SavedFrom] = None) -> Registered:
    """Adopt ``obj`` and insert its item and empty draft; or answer with the item that holds the key.

    Raises ``lifecycle.ObjectMissing`` (nothing committed) when the bytes
    are gone or not the ones written. A lost race commits the release of
    this upload's own key and returns the winner as :func:`existing` does.
    A ``folder_id`` that is gone leaves the draft without a Folder: the file
    is not lost over it.
    """
    if obj.key.namespace != NAMESPACE_ASSET_OBJECTS:
        raise ValueError("an upload lives in the asset-objects namespace")
    # The Folder before the item, the order an edit locks them in.
    held_folder = folder_id if folder_id and folders.share(scope, folder_id) else None
    lifecycle.adopt(scope, storage, obj)
    inserted = scope.execute(_INSERT_ITEM_SQL, {
        "item_id": item_id, "filename": filename, "locator": obj.key.name, "sha256": obj.sha256,
        "size": obj.size, "upload_key": upload_key, "uploaded_by": uploaded_by,
        "media_format": media_format,
        "saved_from": None if saved_from is None else Jsonb(asdict(saved_from)),
    }).fetchone()
    if inserted is None:
        # A concurrent upload with this key committed first: ours is never named.
        lifecycle.release(scope, obj.key)
        found = existing(scope, upload_key)
        if found is None:  # pragma: no cover - the conflicting row is committed and markers stay
            raise RuntimeError("the upload key's item vanished")
        return found
    scope.execute(_INSERT_DRAFT_SQL, {
        "item_id": item_id, "folder_id": held_folder, "doc_type": _DOC_TYPES.get(media_format, "audio")})
    if facts.reads(media_format):
        facts.enqueue(scope, item_id)
    created = items.item(scope, item_id)
    assert created is not None
    return Registered(created, True, duplicates(scope, created))
