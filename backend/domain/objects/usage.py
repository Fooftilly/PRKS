"""The space that the files of a Library use, by kind, and the largest of them (#2364).

Stored bytes are counted once, also when several rows name the same object. A
PDF that PRKS keeps beside its working copy counts with it. The catalogue does
not record the size of that second copy, so the store is asked for it. A file
that a backup left out uses no space and is listed apart.
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any, Final, LiteralString

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects.media_files import BOOKS, OTHERS, PICTURES, TEXTS, VIDEOS
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, InvalidStorageKey, StorageBackend, StorageKey, StorageObjectError

KINDS: Final = ("pdf", "ebook", "text", "video", "sound", "picture", "file", "other")
LARGEST: Final = 10

_FILES_SQL: LiteralString = """
SELECT a.storage_locator AS name, a.source_locator AS source, a.byte_size AS size, a.media_format, w.id AS work_id, w.title
  FROM prks.assets a JOIN prks.works w ON w.library_id = a.library_id AND w.id = a.work_id
 WHERE a.library_id = %(library_id)s AND a.storage_locator IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM prks.left_out_objects l WHERE l.library_id = a.library_id AND l.name = a.storage_locator)
UNION ALL
SELECT i.object_locator, NULL, i.byte_size, i.media_format, NULL, i.original_filename
  FROM prks.processing_items i
 WHERE i.library_id = %(library_id)s AND i.object_locator IS NOT NULL AND i.status = 'ready'
"""
_LEFT_OUT_SQL: LiteralString = """
SELECT w.id AS work_id, w.title, sum(l.byte_size)::bigint AS bytes
  FROM prks.left_out_objects l
  JOIN prks.assets a ON a.library_id = l.library_id AND a.storage_locator = l.name
  JOIN prks.works w ON w.library_id = a.library_id AND w.id = a.work_id
 WHERE l.library_id = %(library_id)s
 GROUP BY w.id, w.title
 ORDER BY lower(w.title), w.id COLLATE "C"
"""
_OTHER_SQL: LiteralString = """
SELECT count(*) AS files, COALESCE(sum(size), 0)::bigint AS bytes FROM (
  SELECT DISTINCT portrait_locator, portrait_byte_size AS size
    FROM prks.persons WHERE library_id = %(library_id)s AND portrait_locator IS NOT NULL
  UNION ALL
  SELECT DISTINCT locator, byte_size FROM prks.remote_images WHERE library_id = %(library_id)s) AS images
"""


def _stored_size(storage: StorageBackend, name: str) -> int:
    try:
        info = storage.stat(StorageKey(NAMESPACE_ASSET_OBJECTS, name))
    except (InvalidStorageKey, StorageObjectError, OSError):
        info = None
    return 0 if info is None else info.size


def _kind(media_format: str | None) -> str:
    if media_format is None:
        return "pdf"
    if media_format in PICTURES:
        return "picture"
    if media_format in BOOKS:
        return "ebook"
    if media_format in TEXTS:
        return "text"
    if media_format in OTHERS:
        return "file"
    return "video" if media_format in VIDEOS else "sound"


def storage_use(db: Database, ctx: RequestContext, storage: StorageBackend) -> dict[str, Any]:
    files, other, left_out = library_query(
        db, ctx, lambda scope: (scope.execute(_FILES_SQL).fetchall(), scope.execute(_OTHER_SQL).fetchone(),
                                scope.execute(_LEFT_OUT_SQL).fetchall()),
        capability=Capability.ADMIN_LIBRARY)
    assert other is not None
    counts: dict[str, int] = defaultdict(int)
    total: dict[str, int] = defaultdict(int)
    owners: dict[tuple[str | None, str], dict[str, Any]] = {}
    counted: set[str] = set()
    for row in files:
        kind = _kind(row["media_format"])
        size = 0
        for name, recorded in ((row["name"], row["size"]), (row["source"], None)):
            if name is None:
                continue
            stored = int(recorded) if recorded is not None else _stored_size(storage, name)
            size += stored
            if name not in counted:
                counted.add(name)
                total[kind] += stored
        counts[kind] += 1
        # A source of pictures has one entry for all its pages.
        owner = (row["work_id"], row["work_id"] or row["name"])
        held = owners.setdefault(owner, {"work_id": row["work_id"], "title": row["title"], "kind": kind, "bytes": 0})
        held["bytes"] += size
    counts["other"], total["other"] = int(other["files"]), int(other["bytes"])
    largest = sorted(owners.values(), key=lambda one: (-one["bytes"], one["title"]))[:LARGEST]
    return {"kinds": [{"kind": kind, "files": counts[kind], "bytes": total[kind]} for kind in KINDS], "largest": largest,
            "left_out": [dict(row) for row in left_out]}
