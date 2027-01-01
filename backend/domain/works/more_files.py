"""The further files of a Work beside its main file (#2376): a supplement, slides, a table, a better scan.

Each is an Asset of the Work's primary Manifestation with the role
``attachment`` and a name in ``prks.more_files``. It is never an entry of its
own. The upload that brings one names the Work
(:func:`backend.domain.processing.commands.upload`), so the file is in the
Work, or nowhere.

Every write holds the Work and answers the whole state. Its ``changed`` only
grows, so a client tells an older answer.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Final, LiteralString, Mapping, Optional

from backend.db.database import Database
from backend.domain.annotations import store as annotation_store
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects import lifecycle, media_files
from backend.domain.objects.content_url import asset_content_url
from backend.domain.passages import passages
from backend.domain.research import arguments
from backend.domain.search import text as search_text
from backend.domain.works import metadata, reading_places, recordings, revisions, source_rules
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageBackend, StorageKey

if TYPE_CHECKING:
    from backend.domain.works.commands import ManagedFile

FILES_MAX = 200
NAME_MAX_BYTES = 1024
FULL = "TOO_MANY_FILES"

PDF_KIND: Final = "managed_file"
_KIND_NAMES: Final = {
    PDF_KIND: "pdf",
    media_files.SOUND_KIND: "sound",
    media_files.VIDEO_KIND: "video",
    media_files.PICTURE_KIND: "picture",
    media_files.BOOK_KIND: "ebook",
    media_files.TEXT_KIND: "text",
    media_files.OTHER_KIND: "file",
}
#: The kinds that can take each other's place as the main file. A source of pictures has pages, not one file.
_MAIN_KINDS: Final = frozenset({PDF_KIND, media_files.SOUND_KIND, media_files.VIDEO_KIND, media_files.BOOK_KIND,
                                    media_files.TEXT_KIND})

_CHANGED_SQL: LiteralString = """
SELECT (extract(epoch FROM files_changed_at) * 1000000)::bigint AS changed FROM prks.works
WHERE library_id = %(library_id)s AND id = %(work_id)s
"""
_FILES_SQL: LiteralString = """
SELECT a.id, a.kind, a.media_format, a.byte_size, a.content_sha256, f.name,
       coalesce(n.count, 0) AS highlights, coalesce(p.count, 0) AS passages,
       md5(concat(n.ids, '/', p.ids)) AS made
FROM prks.assets a
JOIN prks.more_files f ON f.library_id = a.library_id AND f.asset_id = a.id
LEFT JOIN (SELECT one.asset_id, count(*) AS count, jsonb_agg(one.id ORDER BY one.id COLLATE "C") AS ids FROM prks.annotations one
           JOIN prks.assets own ON own.library_id = one.library_id AND own.id = one.asset_id
           WHERE one.library_id = %(library_id)s AND own.work_id = %(work_id)s GROUP BY one.asset_id) n ON n.asset_id = a.id
LEFT JOIN (SELECT one.asset_id, count(*) AS count, jsonb_agg(one.id ORDER BY one.id COLLATE "C") AS ids FROM prks.passages one
           JOIN prks.assets own ON own.library_id = one.library_id AND own.id = one.asset_id
           WHERE one.library_id = %(library_id)s AND own.work_id = %(work_id)s GROUP BY one.asset_id) p ON p.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.work_id = %(work_id)s AND a.role = 'attachment'
ORDER BY a.created_at, a.id COLLATE "C"
"""
# clock_timestamp(), because the Work is locked by now: of two changes, the later one has the later time.
_TOUCH_SQL: LiteralString = """
UPDATE prks.works SET files_changed_at = clock_timestamp() WHERE library_id = %(library_id)s AND id = %(work_id)s
"""
_NAME_SQL: LiteralString = """
INSERT INTO prks.more_files AS f (library_id, asset_id, name) VALUES (%(library_id)s, %(asset_id)s, %(name)s)
ON CONFLICT (asset_id) DO UPDATE SET name = EXCLUDED.name, updated_at = now() WHERE f.library_id = %(library_id)s
"""
_FILE_SQL: LiteralString = """
SELECT kind, storage_locator, source_locator FROM prks.assets
WHERE library_id = %(library_id)s AND work_id = %(work_id)s AND id = %(asset_id)s AND role = 'attachment'
"""
_ELSEWHERE_SQL: LiteralString = "SELECT 1 FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s"
_COUNT_SQL: LiteralString = """
SELECT count(*) AS files FROM prks.assets
WHERE library_id = %(library_id)s AND work_id = ANY (%(work_ids)s) AND role = 'attachment'
"""
_DELETE_SQL: LiteralString = "DELETE FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s"
# The Manifestation too: a file of an edition that was merged into the Work becomes a file of the main one.
_ROLE_SQL: LiteralString = """
UPDATE prks.assets SET role = %(role)s, manifestation_id = %(manifestation_id)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(asset_id)s
"""
# The player of the item whose PDF the file is: it stays on the Manifestation of that PDF.
_REPLACED_SQL: LiteralString = """
UPDATE prks.assets AS old SET manifestation_id = %(manifestation_id)s, updated_at = now()
FROM prks.assets AS new
WHERE new.library_id = %(library_id)s AND new.id = %(asset_id)s AND old.library_id = new.library_id
  AND old.id = new.supersedes_asset_id AND old.manifestation_id <> %(manifestation_id)s
"""
_MAIN_SQL: LiteralString = """
UPDATE prks.manifestations SET primary_asset_id = %(asset_id)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(manifestation_id)s
"""
# A main file keeps no name of its own: the name it came with, else the title of the Work.
_KEEP_NAME_SQL: LiteralString = """
INSERT INTO prks.more_files (library_id, asset_id, name)
SELECT a.library_id, a.id, coalesce(
  (SELECT i.original_filename FROM prks.processing_items i
    WHERE i.library_id = a.library_id AND i.imported_work_id = a.work_id AND i.sha256 = a.ingest_sha256
      AND i.original_filename <> ''
    ORDER BY i.id LIMIT 1),
  coalesce(nullif(%(title)s::text, ''), 'file') || '.' || coalesce(a.media_format, 'pdf'))
FROM prks.assets a WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s
ON CONFLICT (asset_id) DO NOTHING
"""


_RECORDING_KINDS = (media_files.SOUND_KIND, media_files.VIDEO_KIND)


class Invalid(ValueError):
    """A name that no file can have."""


class NoSuchFile(LookupError):
    """The Library has no such Work, or the Work no such further file."""


class NotAMainFile(Exception):
    """The file, or what the Work shows now, cannot change places."""


class FilesChanged(Exception):
    """The files are not the ones that the client shows; ``files`` is what they are."""

    def __init__(self, files: dict[str, Any]) -> None:
        super().__init__("the files changed")
        self.files = files


def state(scope: LibraryScope, work_id: str) -> dict[str, Any]:
    """The further files of a Work that exists, the first added first."""
    # Before the files: a change between the two reads then has a later time than this state says.
    changed = scope.execute(_CHANGED_SQL, {"work_id": work_id}).fetchone()
    assert changed is not None
    return {"changed": changed["changed"], "files": [{
        "asset_id": row["id"],
        "name": row["name"],
        "kind": _KIND_NAMES[row["kind"]],
        "format": row["media_format"],
        "byte_size": int(row["byte_size"]),
        "url": asset_content_url(row["id"], row["content_sha256"]),
        "highlights": int(row["highlights"]),
        "passages": int(row["passages"]),
        "made": row["made"],
        "may_be_main": row["kind"] in _MAIN_KINDS,
        "recording": recordings.measures(scope, row) if row["kind"] in _RECORDING_KINDS else None,
        "reading_place": reading_places.place_of(scope, row["id"]) if row["kind"] in _RECORDING_KINDS else None,
    } for row in scope.execute(_FILES_SQL, {"work_id": work_id}).fetchall()]}


def count(scope: LibraryScope, work_ids: list[str]) -> int:
    row = scope.execute(_COUNT_SQL, {"work_ids": work_ids}).fetchone()
    assert row is not None
    return int(row["files"])


def checked_name(value: Any) -> str:
    if not isinstance(value, str):
        raise Invalid("name must be a text.")
    name = " ".join(value.split())
    if not name or len(name.encode("utf-8")) > NAME_MAX_BYTES:
        raise Invalid(f"A name has 1 to {NAME_MAX_BYTES} bytes.")
    return name


def add(scope: LibraryScope, work_id: str, asset_id: str, file: "ManagedFile", objects: StorageBackend) -> Optional[str]:
    """Put a stored file beside the main file of the Work; a refusal code when it changed nothing."""
    from backend.domain.works import commands

    row = metadata.target(scope, work_id, for_update=True)
    if row is None:
        return commands.WORK_NOT_FOUND
    if count(scope, [work_id]) >= FILES_MAX:
        return FULL
    commands.insert_asset(scope, {"work_id": work_id, "manifestation_id": str(row["manifestation_id"]), "asset_id": asset_id},
                          commands.NewAsset(source=file, attachment=True), objects)
    scope.execute(_NAME_SQL, {"asset_id": asset_id, "name": file.name or "file"})
    _touch(scope, work_id)
    return None


def _touch(scope: LibraryScope, work_id: str) -> None:
    scope.execute(_TOUCH_SQL, {"work_id": work_id})
    revisions.touch_works(scope, [work_id])


def _held(scope: LibraryScope, work_id: str) -> dict[str, Any]:
    row = metadata.target(scope, work_id, for_update=True)
    if row is None:
        raise NoSuchFile
    return row


def _file(scope: LibraryScope, work_id: str, asset_id: str) -> Optional[Mapping[str, Any]]:
    return scope.execute(_FILE_SQL, {"work_id": work_id, "asset_id": asset_id}).fetchone()


def rename(db: Database, ctx: RequestContext, work_id: str, asset_id: str, name: Any, changed: int) -> dict[str, Any]:
    """Refused when the files changed after ``changed``: a request that is sent again would undo a later name."""
    wanted = checked_name(name)

    def run(scope: LibraryScope) -> dict[str, Any]:
        _held(scope, work_id)
        now = state(scope, work_id)
        file = next((one for one in now["files"] if one["asset_id"] == asset_id), None)
        if file is None:
            raise NoSuchFile
        if file["name"] == wanted:
            return now
        if now["changed"] != changed:
            raise FilesChanged(now)
        scope.execute(_NAME_SQL, {"asset_id": asset_id, "name": wanted})
        _touch(scope, work_id)
        return state(scope, work_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def remove(db: Database, ctx: RequestContext, work_id: str, asset_id: str, changed: int, made: str) -> dict[str, Any]:
    """Delete a further file with its highlights and Passages; one that is gone already changes nothing.

    Refused when the files changed after ``changed``, or when other highlights or Passages than those of ``made`` go
    with it: the user confirmed what they saw then. A capture does not advance ``changed``.
    """

    def run(scope: LibraryScope) -> dict[str, Any]:
        _held(scope, work_id)
        now = state(scope, work_id)
        file = _file(scope, work_id, asset_id)
        if file is None:
            # It can be the main file by now.
            if scope.execute(_ELSEWHERE_SQL, {"asset_id": asset_id}).fetchone() is not None:
                raise FilesChanged(now)
            return now
        if now["changed"] != changed or next(one["made"] for one in now["files"] if one["asset_id"] == asset_id) != made:
            raise FilesChanged(now)
        passages.remove_of_asset(scope, asset_id)
        annotation_store.release_asset(scope, asset_id)
        scope.execute(_DELETE_SQL, {"asset_id": asset_id})
        search_text.drop_assets(scope, [asset_id])
        for name in sorted({str(file[key]) for key in ("storage_locator", "source_locator") if file[key] is not None}):
            lifecycle.release(scope, StorageKey(NAMESPACE_ASSET_OBJECTS, name))
        _touch(scope, work_id)
        return state(scope, work_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def use_as_main(db: Database, ctx: RequestContext, work_id: str, asset_id: str, instead_of: Any, changed: int) -> dict[str, Any]:
    """Make a further file the main file, and the main file ``instead_of`` (None: there is none) a further one.

    ``changed`` is of the files that the user saw. Without it, a request that is sent again would undo a later choice
    of the first main file.

    Highlights, page labels and reading places name their Asset, so they stay
    with the file on which they were made.
    """

    def run(scope: LibraryScope) -> dict[str, Any]:
        row = _held(scope, work_id)
        if row["asset_id"] == asset_id:
            return state(scope, work_id)
        file = _file(scope, work_id, asset_id)
        if file is None:
            raise NoSuchFile
        now = state(scope, work_id)
        if row["asset_id"] != instead_of or now["changed"] != changed:
            raise FilesChanged(now)
        if file["kind"] not in _MAIN_KINDS or (row["asset_id"] is not None and row["asset_kind"] not in _MAIN_KINDS):
            raise NotAMainFile
        ids = {"manifestation_id": row["manifestation_id"]}
        if row["asset_id"] is not None:
            scope.execute(_KEEP_NAME_SQL, {"asset_id": row["asset_id"], "title": " ".join(str(row["title"] or "").split())[:200]})
            scope.execute(_ROLE_SQL, {**ids, "asset_id": row["asset_id"], "role": "attachment"})
        scope.execute(_ROLE_SQL, {**ids, "asset_id": asset_id, "role": "document"})
        scope.execute(_REPLACED_SQL, {**ids, "asset_id": asset_id})
        arguments.move_quotes(scope, asset_id, str(row["manifestation_id"]))
        scope.execute(_MAIN_SQL, {**ids, "asset_id": asset_id})
        key = source_rules.scope_key(work_id)
        revisions.lock(scope, source_rules.SCOPE_TYPE, key)
        revisions.advance(scope, source_rules.SCOPE_TYPE, key)
        # The page of the cover is of the file: a change that waited was chosen on the other one.
        cover = metadata.scope_id(work_id, "thumb_page")
        revisions.lock(scope, metadata.SCOPE_TYPE, cover)
        revisions.advance(scope, metadata.SCOPE_TYPE, cover)
        _touch(scope, work_id)
        return state(scope, work_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)
