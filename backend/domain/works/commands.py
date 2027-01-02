"""Work create, open and delete on PostgreSQL (L-W-1 #628).

Fields, notes and the source have their own modules (``metadata``,
``notes``, ``source``).

Each command runs inside one
:func:`~backend.domain.identity.library_scope.library_command` transaction (the
caller's), after authorization and the epoch check, and writes only rows of
the scope's Library.

**Create** inserts the Work, its primary Manifestation and, for a source,
the Manifestation's primary Asset in one transaction. The Work's and the
Manifestation's pointers name rows inserted later in the same transaction;
the deferred keys check them at COMMIT. It runs SERIALIZABLE
(``docs/postgresql-architecture.md`` §7.1: creating a Manifestation is a
peer-table write a Work merge must see), so the caller passes fixed ids and
the function is safe to run again on a retry. Construction is not a
mutation of any revision scope: a new Work starts at revision 0 everywhere,
so create writes no revision rows (as on SQLite).
"""

from __future__ import annotations

from backend.domain.objects.content_url import asset_content_url
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, LiteralString, Optional, Sequence

from backend.domain.organization import folder_rules
from backend.domain.organization import playlist_rules
from backend.domain.works import metadata_rules
from backend.domain.works import note_rules
from backend.domain.works import source_rules
from backend.domain.annotations import store as annotation_store
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects import lifecycle, media_files, pasted_pictures
from backend.domain.organization import folders, playlists
from backend.domain.people import roles
from backend.domain.search import refresh as search_refresh
from backend.domain.search import text as search_text
from backend.domain.sources import registry
from backend.domain.works import metadata, pictures, revisions
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageBackend, StorageKey

_INSERT_WORK: LiteralString = """
INSERT INTO prks.works (library_id, id, title, abstract, status, author_text, copy_kind, copy_place,
                        borrowed_until, primary_manifestation_id)
VALUES (%(library_id)s, %(work_id)s, %(title)s, %(abstract)s, %(status)s, %(author_text)s,
        %(copy_kind)s, %(copy_place)s, %(borrowed_until)s, %(manifestation_id)s)
"""
_INSERT_MANIFESTATION: LiteralString = """
INSERT INTO prks.manifestations (library_id, id, work_id, doc_type, year, published_date, edition,
                                 publisher, location, journal, volume, issue, pages, isbn, doi, url,
                                 urldate, primary_asset_id)
VALUES (%(library_id)s, %(manifestation_id)s, %(work_id)s, %(doc_type)s, %(year)s, %(published_date)s,
        %(edition)s, %(publisher)s, %(location)s, %(journal)s, %(volume)s, %(issue)s, %(pages)s,
        %(isbn)s, %(doi)s, %(url)s, %(urldate)s, %(asset_id)s)
"""
_INSERT_ASSET: LiteralString = """
INSERT INTO prks.assets (library_id, id, manifestation_id, work_id, kind, storage_locator,
                         source_locator, provider, provider_id, url, media_type, byte_size,
                         ingest_sha256, content_sha256, origin, thumb_page, thumb_url, media_format, supersedes_asset_id,
                         origin_source, origin_ref, origin_url, origin_version, origin_rights, captured_at, role)
VALUES (%(library_id)s, %(asset_id)s, %(manifestation_id)s, %(work_id)s, %(kind)s, %(storage_locator)s,
        %(source_locator)s, %(provider)s, %(provider_id)s, %(url)s, %(media_type)s, %(byte_size)s,
        %(ingest_sha256)s, %(sha256)s, %(origin)s, %(thumb_page)s, %(thumb_url)s, %(media_format)s,
        %(supersedes)s,
        %(origin_source)s, %(origin_ref)s, %(origin_url)s, %(origin_version)s, %(origin_rights)s, %(captured_at)s,
        %(role)s)
"""
_INSERT_NOTE: LiteralString = """
INSERT INTO prks.work_notes (library_id, work_id, kind, body)
VALUES (%(library_id)s, %(work_id)s, %(kind)s, %(body)s)
"""


@dataclass(frozen=True)
class ManagedFile:
    """Bytes already stored under the managed key ``storage_locator``.

    An ingest (``objects.ingest.IngestedPdf.managed_file``) also passes the
    write's ``version`` token, so adoption refuses bytes replaced since, and,
    when it linearized into a second key, the pristine ``source`` it keeps
    (``source_locator``) and the raw stream's ``ingest_sha256``.
    """

    storage_locator: str
    sha256: str
    byte_size: int
    origin: str = "upload"
    version: Optional[str] = None
    source: Optional[lifecycle.StoredObject] = None
    # SHA-256 of the bytes as received; the working file's own when nothing rewrote them.
    ingest_sha256: Optional[str] = None
    # None: a PDF. Else a format of ``objects.media_files``.
    media_format: Optional[str] = None
    # The name of a picture or a further file where it came from.
    name: str = ""
    #: The outside source it was taken from, and when.
    saved_from: Optional[registry.SavedFrom] = None
    saved_at: Optional[datetime] = None


@dataclass(frozen=True)
class Stream:
    """A canonical external stream (``SET_WORK_SOURCE`` identity)."""

    url: str
    provider: Optional[str]
    provider_id: Optional[str]


@dataclass(frozen=True)
class NewAsset:
    source: ManagedFile | Stream
    media_type: Optional[str] = None
    thumb_page: Optional[int] = None
    thumb_url: Optional[str] = None
    # Else ``document``: the main file, or a page of it.
    attachment: bool = False


@dataclass(frozen=True)
class NewWork:
    """A Work as ``add_work`` creates it; the caller has validated the source."""

    work_id: str
    manifestation_id: str
    title: str
    status: str = "Not Started"
    abstract: Optional[str] = ""
    author_text: Optional[str] = ""
    # ``copy_kind``, ``copy_place``, ``borrowed_until`` (``paper``).
    copy: dict[str, str] = field(default_factory=dict[str, str])
    # Bibliographic fields of the primary Manifestation, stored as given.
    bibliographic: dict[str, Optional[str]] = field(default_factory=dict[str, Optional[str]])
    citation_url: Optional[str] = None
    asset_id: Optional[str] = None
    asset: Optional[NewAsset] = None
    research_note: Optional[str] = None
    private_note: Optional[str] = None


NO_COPY = {"copy_kind": "", "copy_place": "", "borrowed_until": ""}
BIBLIOGRAPHIC_FIELDS: tuple[str, ...] = (
    "doc_type", "year", "published_date", "edition", "publisher", "location", "journal",
    "volume", "issue", "pages", "isbn", "doi", "urldate",
)


_INSERT_WORK_IF_ABSENT: LiteralString = """
INSERT INTO prks.works (library_id, id, title, abstract, status, author_text, copy_kind, copy_place,
                        borrowed_until, primary_manifestation_id)
VALUES (%(library_id)s, %(work_id)s, %(title)s, %(abstract)s, %(status)s, %(author_text)s,
        %(copy_kind)s, %(copy_place)s, %(borrowed_until)s, %(manifestation_id)s)
ON CONFLICT DO NOTHING
RETURNING id
"""


def create_work(scope: LibraryScope, new: NewWork, *, if_absent: bool = False,
                objects: Optional[StorageBackend] = None) -> Optional[str]:
    """Insert ``new``; returns its id. Safe to run again on a SERIALIZABLE retry.

    A managed file's key is adopted first (``objects.lifecycle.adopt``, §11.2),
    so ``objects`` is required for one: the key's per-object lock is held to
    COMMIT and the bytes are confirmed there, so a cleanup settle cannot
    unlink them under the new Asset. A key another Library names is refused
    (``ObjectMissing``), as is one whose bytes are gone.

    ``if_absent`` is for a client-minted id (``CREATE_WORK``): when a Work
    with that id already exists nothing is inserted and None is returned.
    A Work a concurrent transaction committed is not visible to this
    SERIALIZABLE one, so PostgreSQL refuses the insert as a serialization
    failure, and the retry sees the Work. Every unique index arbitrates
    (no conflict target): with ``(id)`` alone, a race lost on
    ``works_library_id_id_key`` raised a unique violation instead.
    """
    if (new.asset is None) != (new.asset_id is None):
        raise ValueError("an Asset needs an id, and an id needs an Asset")
    unknown = set(new.bibliographic) - set(BIBLIOGRAPHIC_FIELDS)
    if unknown:
        raise ValueError("not bibliographic fields: " + ", ".join(sorted(unknown)))
    ids = {"work_id": new.work_id, "manifestation_id": new.manifestation_id, "asset_id": new.asset_id}
    work_row = {**ids, "title": new.title, "abstract": new.abstract, "status": new.status,
                "author_text": new.author_text, **NO_COPY, **new.copy}
    if if_absent:
        if scope.execute(_INSERT_WORK_IF_ABSENT, work_row).fetchone() is None:
            return None
    else:
        scope.execute(_INSERT_WORK, work_row)
    scope.execute(_INSERT_MANIFESTATION, {
        **ids, **{name: new.bibliographic.get(name) for name in BIBLIOGRAPHIC_FIELDS},
        "url": new.citation_url,
    })
    if new.asset is not None:
        insert_asset(scope, ids, new.asset, objects)
    if new.research_note:
        # As every Research Note writer does (``notes``): the Concepts it
        # names are created when missing, and a Concept or Argument delete
        # overlapping this create then sees the note's references. (SQLite's
        # ``add_work`` stores the note without creating them.)
        from backend.domain.research import arguments, concepts, reindex

        concepts.ensure_referenced(scope, new.research_note)
        arguments.share_referenced(scope, new.research_note)
        reindex.enqueue(scope, new.work_id)
    for kind, body in (("research", new.research_note), ("private", new.private_note)):
        if body:
            scope.execute(_INSERT_NOTE, {"work_id": new.work_id, "kind": kind, "body": body})
            pasted_pictures.keep_named(scope, body)
    search_refresh.insert_created_work(scope, new.work_id, title=new.title, author_text=new.author_text,
                                       abstract=new.abstract, research_note=new.research_note,
                                       bibliographic=new.bibliographic)
    return new.work_id


def insert_asset(scope: LibraryScope, ids: dict[str, Optional[str]], asset: NewAsset,
                 objects: Optional[StorageBackend], supersedes: Optional[str] = None, position: int = 0) -> None:
    source = asset.source
    values: dict[str, object] = {
        **ids, **registry.NOT_SAVED_FROM, "captured_at": None, "supersedes": supersedes, "media_type": asset.media_type, "thumb_page": asset.thumb_page,
        "thumb_url": asset.thumb_url, "media_format": None, "role": "attachment" if asset.attachment else "document",
    }
    if isinstance(source, ManagedFile):
        if objects is None:
            raise ValueError("a managed file is adopted through the storage backend")
        working = lifecycle.StoredObject(StorageKey(NAMESPACE_ASSET_OBJECTS, source.storage_locator),
                                         source.byte_size, source.sha256, source.version)
        stored = [working]
        if source.source is not None:
            if source.source.key.namespace != NAMESPACE_ASSET_OBJECTS or source.source.key == working.key:
                raise ValueError("a kept source is another asset object")
            stored.append(source.source)
        # Per-object locks in key order, as every multi-key writer takes them.
        for obj in sorted(stored, key=lambda found: str(found.key)):
            lifecycle.adopt(scope, objects, obj)
        values.update(kind="managed_file" if source.media_format is None else media_files.kind_of(source.media_format),
                      media_format=source.media_format, storage_locator=source.storage_locator,
                      source_locator=source.source.key.name if source.source is not None else None,
                      provider=None, provider_id=None, url=None, byte_size=source.byte_size,
                      sha256=source.sha256, ingest_sha256=source.ingest_sha256 or source.sha256,
                      origin=source.origin)
        if source.saved_from is not None:
            values.update(source.saved_from.columns(), captured_at=source.saved_at)
    else:
        values.update(kind="external_stream", storage_locator=None, source_locator=None,
                      provider=source.provider, provider_id=source.provider_id, url=source.url,
                      byte_size=None, sha256=None, ingest_sha256=None, origin=None)
    scope.execute(_INSERT_ASSET, values)
    if not isinstance(source, ManagedFile):
        return
    if source.media_format is None or source.media_format in {**media_files.BOOKS, **media_files.TEXTS}:
        search_text.content_changed(scope, str(ids["asset_id"]), source.sha256)
    elif source.media_format in media_files.PICTURES and not asset.attachment:
        pictures.add_page(scope, str(ids["asset_id"]), position, source.name)


# -- the first file --------------------------------------------------------------

WORK_NOT_FOUND = "ENTITY_NOT_FOUND"
WORK_HAS_FILE = "WORK_HAS_FILE"
WORK_PAGES_FULL = "WORK_PAGES_FULL"

_SET_PRIMARY_ASSET: LiteralString = """
UPDATE prks.manifestations SET primary_asset_id = %(asset_id)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(manifestation_id)s
"""


def refuse_file(row: Optional[dict[str, Any]], saved_from: Optional[registry.SavedFrom] = None) -> Optional[str]:
    """Why the Work of a ``metadata.target`` row cannot take a first file, or None.

    A Work that plays an item of an outside source takes a PDF of that item.
    """
    if row is None:
        return WORK_NOT_FOUND
    played = row["asset_kind"] == "external_stream" and saved_from is not None \
        and saved_from.is_of(row["provider"], row["provider_id"])
    return None if row["asset_id"] is None or played else WORK_HAS_FILE


def add_file(scope: LibraryScope, work_id: str, asset_id: str, file: ManagedFile,
             objects: StorageBackend) -> Optional[str]:
    """Give a Work without a file its PDF, sound file or picture; a refusal code when it changed nothing.

    A picture also becomes the last page of a Work that is made of pictures (:func:`add_pages`).

    ``WORK_NOT_FOUND`` when the Work is gone, ``WORK_HAS_FILE`` when it has a
    source already: a file that another session added is never replaced here.
    ``WORK_PAGES_FULL`` when a source of pictures has no room for a page.
    The PDF takes the place of the player of the same item (:func:`refuse_file`),
    whose Asset stays as the one it supersedes; its address becomes the Work's.
    The caller claims the keys it stored for a refused file. The Work's other
    rows stay, and its source revision advances (``source_rules``).
    """
    row = metadata.target(scope, work_id, for_update=True)
    refused = refuse_file(row, file.saved_from)
    if row is not None and row["asset_kind"] in media_files.PAGE_KINDS and file.media_format in media_files.PICTURES:
        return add_pages(scope, work_id, [(asset_id, file)], objects)
    if row is None or refused is not None:
        return refused
    ids: dict[str, Optional[str]] = {"work_id": work_id, "manifestation_id": str(row["manifestation_id"]),
                                     "asset_id": asset_id}
    insert_asset(scope, ids, NewAsset(source=file), objects, supersedes=row["asset_id"])
    scope.execute(_SET_PRIMARY_ASSET, ids)
    if row["stream_url"] and (now := metadata.target(scope, work_id, for_update=True)) is not None and not now["url"]:
        metadata.set_synced_field(scope, now, "source_url", str(row["stream_url"]))
    key = source_rules.scope_key(work_id)
    revisions.lock(scope, source_rules.SCOPE_TYPE, key)
    revisions.advance(scope, source_rules.SCOPE_TYPE, key)
    revisions.touch_works(scope, [work_id])
    return None


def add_pages(scope: LibraryScope, work_id: str, files: Sequence[tuple[str, ManagedFile]],
              objects: StorageBackend) -> Optional[str]:
    """Make pictures, each with its new Asset id, the last pages of a Work made of pictures: all, or a refusal code."""
    row = metadata.target(scope, work_id, for_update=True)
    if row is None:
        return WORK_NOT_FOUND
    if row["asset_kind"] not in media_files.PAGE_KINDS:
        return WORK_HAS_FILE
    first = pictures.room(scope, str(row["manifestation_id"]), len(files))
    if first is None:
        return WORK_PAGES_FULL
    for position, (asset_id, file) in enumerate(files, first):
        ids: dict[str, Optional[str]] = {"work_id": work_id, "manifestation_id": str(row["manifestation_id"]),
                                         "asset_id": asset_id}
        insert_asset(scope, ids, NewAsset(source=file), objects, position=position)
    revisions.touch_works(scope, [work_id])
    return None


# -- open events ----------------------------------------------------------------

_LOCK_OPENED: LiteralString = """
SELECT to_char(last_opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS opened,
       date_trunc('milliseconds', last_opened_at) AS opened_at
FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s
FOR NO KEY UPDATE
"""
_SET_OPENED: LiteralString = """
UPDATE prks.works SET last_opened_at = %(moment)s
WHERE library_id = %(library_id)s AND id = %(work_id)s
RETURNING to_char(last_opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS opened
"""


def mark_opened(scope: LibraryScope, work_id: str,
                moment: datetime) -> tuple[bool, bool, Optional[str]]:
    """``open_rules.set_opened_at``: a max-register at millisecond precision.

    Returns ``(work_exists, changed, effective_value)``, the value in
    SQLite's text form. An event at or before the recorded one changes
    nothing; the open is not a revisioned scope, so nothing else advances.
    """
    if moment.tzinfo is None:
        raise ValueError("an open moment needs a time zone")
    moment = moment.astimezone(timezone.utc).replace(
        microsecond=moment.microsecond // 1000 * 1000)
    row = scope.execute(_LOCK_OPENED, {"work_id": work_id}).fetchone()
    if row is None:
        return False, False, None
    if row["opened_at"] is not None and row["opened_at"] >= moment:
        return True, False, row["opened"]
    after = scope.execute(_SET_OPENED, {"work_id": work_id, "moment": moment}).fetchone()
    return True, True, None if after is None else after["opened"]


# -- delete ---------------------------------------------------------------------

_LOCK_FOR_DELETE: LiteralString = (
    "SELECT id FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s FOR UPDATE"
)
# Read after the lock, in its own statement, so the Asset is the committed one
# (see ``metadata.target``).
_PRIMARY_ASSET: LiteralString = """
SELECT a.kind AS asset_kind, a.id AS asset_id, a.storage_locator, a.content_sha256
FROM prks.works w
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
LEFT JOIN prks.assets a
  ON a.library_id = m.library_id AND a.id = m.primary_asset_id AND a.manifestation_id = m.id
WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s
"""
# Rows that own revision scopes never cascade (§5.2), so the delete removes
# each level itself, children first; relations and identifiers go with their
# Manifestation. The pointer keys are deferred, so the order within the
# Work's rows does not matter to them.
_DELETE_WORK_LEVELS: tuple[LiteralString, ...] = (
    "DELETE FROM prks.work_notes WHERE library_id = %(library_id)s AND work_id = %(work_id)s",
    "DELETE FROM prks.assets WHERE library_id = %(library_id)s AND work_id = %(work_id)s",
    "DELETE FROM prks.manifestations WHERE library_id = %(library_id)s AND work_id = %(work_id)s",
    "DELETE FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s",
)
# Every key the Work's Assets name, working and pristine, read before they go.
_WORK_LOCATORS: LiteralString = """
SELECT storage_locator AS name FROM prks.assets
WHERE library_id = %(library_id)s AND work_id = %(work_id)s AND storage_locator IS NOT NULL
UNION
SELECT source_locator FROM prks.assets
WHERE library_id = %(library_id)s AND work_id = %(work_id)s AND source_locator IS NOT NULL
ORDER BY 1
"""
_WORK_ASSETS: LiteralString = (
    "SELECT id FROM prks.assets WHERE library_id = %(library_id)s AND work_id = %(work_id)s"
)
_LOCATOR_STILL_USED: LiteralString = """
SELECT 1 FROM prks.assets
WHERE library_id = %(library_id)s AND storage_locator = %(locator)s
LIMIT 1
"""


@dataclass(frozen=True)
class DeletedWork:
    """What a delete removed, as ``DeletedWorkRecord`` reports it."""

    work_id: str
    file_path: str
    managed_pdf_still_referenced: bool


def work_scopes(work_id: str) -> list[tuple[str, str]]:
    """Every fixed revision scope of a Work: each synchronized field, the source, both notes, its Folder, its Playlist.

    Pair scopes (a Work's roles) are open-ended, so a delete tombstones the
    ones the Work ever held (``tombstone_work_scopes``), as a Person delete
    does for its pairs.
    """
    fields = [(metadata.SCOPE_TYPE, metadata.scope_id(work_id, field))
              for field in sorted(metadata_rules.SYNCED_FIELDS)]
    return [*fields,
            (source_rules.SCOPE_TYPE, source_rules.scope_key(work_id)),
            (note_rules.RESEARCH_SCOPE_TYPE, work_id),
            (note_rules.PRIVATE_SCOPE_TYPE, work_id),
            (folder_rules.WORK_SCOPE_TYPE, work_id),
            (playlist_rules.WORK_SCOPE_TYPE, work_id)]


def delete_work(scope: LibraryScope, work_id: str) -> Optional[DeletedWork]:
    """Delete a Work and everything it owns; None when there is no such Work.

    The Work row is locked first (the order every Works command uses), the
    Work leaves its Folder and its Playlist (``folders.release_work``,
    ``playlists.release_work``, which advances the Playlist's order), its roles
    (``roles.drop_work_roles``, which tombstones their Manifestation scopes),
    its citations (``arguments.release_work``, which advances each citing
    Argument's ``argument-sources``), its annotations (``annotation_store.release_work``,
    which tombstones their scopes), notes, Assets, Manifestations and the Work are deleted level by level
    (relations and identifiers go with their Manifestation), and every
    revision scope of the Work is tombstoned (§5.2): each one this Work ever
    advanced, and every fixed scope (``work_scopes``) even if never edited, so
    a base taken before the delete is stale on a Work recreated under the id.
    A ``research.reindex_work`` enqueued here drops the Work's derived
    mentions once the delete commits (§8.4), and the Work's
    ``derived.work_search`` row and its Assets' ``derived.asset_text`` rows
    are deleted after the Work (§8.3).
    Every stored key of the Work's Assets (working and pristine) that no
    other Asset of the Library names gets a cleanup claim in this
    transaction (``objects.lifecycle.release``, §11.2); the bytes are
    removed later, by a settle that finds nothing naming them. The
    record reports the Work's content URL and whether another Asset
    of the Library still names the same storage key.
    """
    if scope.execute(_LOCK_FOR_DELETE, {"work_id": work_id}).fetchone() is None:
        return None
    row = scope.execute(_PRIMARY_ASSET, {"work_id": work_id}).fetchone()
    if row is None:
        return None
    locator = row["storage_locator"]
    stored = [str(found["name"]) for found in scope.execute(_WORK_LOCATORS, {"work_id": work_id}).fetchall()]
    asset_ids = [str(found["id"]) for found in scope.execute(_WORK_ASSETS, {"work_id": work_id}).fetchall()]
    # Filing is construction (no `work-folder` or `work-playlist` row need
    # exist), so the Folder and Playlist rows go here and the scopes are
    # tombstoned with the fixed ones below.
    folders.release_work(scope, work_id)
    playlists.release_work(scope, work_id)
    # Roles first: a Manifestation-scoped role holds its Manifestation (§5.2).
    roles.drop_work_roles(scope, work_id)
    # Citations too (a pinned one holds its Manifestation), advancing each
    # citing Argument's list.
    from backend.domain.research import arguments, reindex

    arguments.release_work(scope, work_id)
    # Annotations own revision scopes, so they go before their Assets, leaving tombstones.
    annotation_store.release_work(scope, work_id)
    for statement in _DELETE_WORK_LEVELS:
        scope.execute(statement, {"work_id": work_id})
    # Then its search row: a refresh that locked the Work first has committed
    # by now, and a later one finds the Work gone and writes nothing (§8.3).
    search_refresh.drop_work(scope, work_id)
    # And its Assets' PDF text, after the Assets: an extraction holding one
    # FOR SHARE has committed by now, and a later one finds it gone.
    search_text.drop_assets(scope, asset_ids)
    # Its reindex runs after this COMMIT and removes whatever an earlier one
    # wrote (§8.4).
    reindex.enqueue(scope, work_id)
    # A scope no edit ever touched has no row and reads as revision 0, the
    # same base a recreated Work starts from; ensuring the rows first makes
    # the tombstone advance it too, exactly once with the rest (#790).
    revisions.lock_many(scope, work_scopes(work_id))
    revisions.tombstone_work_scopes(scope, work_id)
    still_used = locator is not None and scope.execute(
        _LOCATOR_STILL_USED, {"locator": locator}).fetchone() is not None
    for name in stored:
        lifecycle.release(scope, StorageKey(NAMESPACE_ASSET_OBJECTS, name))
    return DeletedWork(work_id=work_id,
                       file_path=asset_content_url(row["asset_id"], row["content_sha256"]) if locator else "",
                       managed_pdf_still_referenced=still_used)
