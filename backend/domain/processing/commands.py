"""The Processing queue's operations for one actor (§11.5): what the HTTP routes call.

Each runs its Library transactions through
:func:`~backend.domain.identity.library_scope.library_command` or
:func:`~backend.domain.identity.library_scope.library_query`, so every one is
authorized and fenced by maintenance and the epoch. Refusals are
:class:`~backend.domain.processing.items.Refused`,
:class:`~backend.domain.processing.uploads.UploadRefused`,
``AccessRefused`` and ``ValueError``.
"""

from __future__ import annotations

import hashlib
import logging
import re
from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import Any, Callable, Optional, TypeVar, cast

from backend.db.database import Database, Isolation
from backend.db.errors import DatabaseError
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import AccessRefused, Capability, record_privilege_refusal, record_refusal
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects import ingest, lifecycle, malware_scan, media_files
from backend.domain.objects.lifecycle import ObjectMissing
from backend.domain.processing import imports, items, limits, uploads
from backend.domain.sources.registry import SavedFrom
from backend.media import picture_cache, picture_tiles
from backend.runtime.log_safety import safe_error_type
from backend.storage.objects import PartialGone, PartialWrites, StorageBackend, StorageObjectError

LOGGER = logging.getLogger("prks.processing")

T = TypeVar("T")


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T], *,
             serializable: bool = False) -> T:
    isolation = Isolation.SERIALIZABLE if serializable else Isolation.READ_COMMITTED
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn, isolation=isolation)


def queue(db: Database, ctx: RequestContext, *, limit: int = items.DEFAULT_PAGE_SIZE,
          after: Optional[str] = None) -> tuple[list[dict[str, Any]], Optional[str]]:
    """One page of the queue and the opaque cursor of the next (None on the last page)."""
    cursor = items.Cursor.decode(after) if after is not None else None
    page = library_query(db, ctx, lambda scope: items.queue(scope, limit=limit, after=cursor))
    return page.items, page.next.encode() if page.next is not None else None


def item(db: Database, ctx: RequestContext, item_id: str) -> Optional[dict[str, Any]]:
    return library_query(db, ctx, lambda scope: items.item(scope, item_id))


def preview(db: Database, ctx: RequestContext, item_id: str) -> Any:
    """``(key, size, sha256)`` of a ``ready`` item's PDF; None for a sound, a marker or no item."""
    return library_query(db, ctx, lambda scope: items.object_of(scope, item_id))


def media(db: Database, ctx: RequestContext, item_id: str) -> Any:
    """``(key, size, format)`` of a ``ready`` item's sound file, video, picture or e-book; None for a PDF, a marker or no item."""
    return library_query(db, ctx, lambda scope: items.media_of(scope, item_id))


# -- upload -------------------------------------------------------------------------


_PICTURE_REFUSALS = {picture_tiles.FAILED: uploads.PICTURE_UNREADABLE,
                     picture_tiles.TOO_LARGE: uploads.PICTURE_TOO_LARGE,
                     picture_tiles.NO_MEMORY: uploads.PICTURE_NO_MEMORY,
                     picture_tiles.UNAVAILABLE: uploads.PICTURE_NOT_CHECKED}
# The server cannot check the file now.
_LATER = frozenset({uploads.PICTURE_NOT_CHECKED, malware_scan.INCOMPLETE_CODE})


@dataclass(frozen=True)
class Uploaded:
    """An upload's answer; ``body_read`` is False when it was decided before the body was read."""

    item: dict[str, Any]
    created: bool
    duplicates: dict[str, Any]
    body_read: bool


def _answer(found: uploads.Registered, body_read: bool) -> Uploaded:
    if found.item["status"] == items.DELETED:
        raise items.Refused(items.ITEM_DELETED, found.item)
    return Uploaded(found.item, found.created, found.duplicates, body_read)


def uploaded(db: Database, ctx: RequestContext, upload_key: str) -> Optional[Uploaded]:
    """The answer for an upload key that was used, or None; the actor's edit right is checked as for an upload."""
    upload_key = uploads.check_upload_key(upload_key)
    found = _command(db, ctx, lambda scope: uploads.existing(scope, upload_key))
    return None if found is None else _answer(found, False)


def upload(db: Database, ctx: RequestContext, storage: StorageBackend, *, upload_key: str, filename: str,
           body: ingest.PdfBody, content_length: int, max_bytes: int, item_id: Optional[str] = None,
           folder_id: str = "", media_format: Optional[str] = None, cache_dir: str = "",
           saved_from: Optional[SavedFrom] = None,
           work_id: str = "") -> Uploaded:
    """One file into the queue (§11.5 steps 1-5): a PDF, or a sound file or picture of ``media_format``.

    Before reading the body: the key and filename are checked, the actor's
    edit right, maintenance and the epoch are checked by a command that also
    looks the key up, and a used key is answered from its item (a deleted
    marker is refused ``PROCESSING_ITEM_DELETED``). Any refusal raised
    before the store has read nothing of ``body``. A picture is decoded once,
    which makes its copies for the screen in ``cache_dir``: one that cannot be
    decoded is refused.

    With ``work_id`` the file does not wait in the queue: the same command puts
    it beside the main file of that Work.
    """
    upload_key = uploads.check_upload_key(upload_key)
    filename = uploads.display_filename(filename)
    uploads.check_length(content_length, max_bytes, media_format)
    return _keep(db, ctx, storage, lambda: uploads.store(storage, filename, body, content_length, max_bytes, media_format),
                 upload_key=upload_key, filename=filename, item_id=item_id or generate("PI"), folder_id=folder_id,
                 media_format=media_format, cache_dir=cache_dir, work_id=work_id,
                 saved_from=saved_from)


def _keep(db: Database, ctx: RequestContext, storage: StorageBackend, store: Callable[[], lifecycle.StoredObject], *,
          upload_key: str, filename: str, item_id: str, folder_id: str, media_format: Optional[str],
          cache_dir: str, work_id: str, saved_from: Optional[SavedFrom] = None) -> Uploaded:
    if not work_id and media_format in media_files.OTHERS:
        raise ValueError("A file of this type needs the Work that it belongs to.")

    def before(scope: LibraryScope) -> Optional[uploads.Registered]:
        found = uploads.existing(scope, upload_key)
        if found is None and work_id:
            imports.refuse_beside(scope, work_id)
        return found if found is None or not work_id else _beside(scope, storage, found, work_id, asset_id)

    asset_id = generate("AS")
    found = _command(db, ctx, before)
    if found is not None:
        return _answer(found, False)
    try:
        stored = store()
    except malware_scan.MalwareRefused as refused:
        lifecycle.release_refused(lambda fn: _command(db, ctx, fn), refused.key)
        raise
    if media_format in media_files.PICTURES:
        made = picture_cache.make_tiles(storage, stored.key, cache_dir)
        if made != picture_tiles.OK:
            lifecycle.release_refused(lambda fn: _command(db, ctx, fn), stored.key)
            raise uploads.UploadRefused(_PICTURE_REFUSALS[made])

    def register(scope: LibraryScope) -> uploads.Registered:
        made = uploads.register(
            scope, storage, stored, item_id=item_id, upload_key=upload_key, filename=filename,
            uploaded_by=ctx.user_id, folder_id=folder_id, media_format=media_format, saved_from=saved_from)
        return _beside(scope, storage, made, work_id, asset_id) if work_id else made

    try:
        return _answer(_command(db, ctx, register), True)
    except items.Refused:
        # The Work went, or got its last file, while the bytes came: nothing names them.
        lifecycle.release_refused(lambda fn: _command(db, ctx, fn), stored.key)
        raise


def _beside(scope: LibraryScope, storage: StorageBackend, made: uploads.Registered, work_id: str,
            asset_id: str) -> uploads.Registered:
    """The item with its file put beside the main file of the Work, unless an earlier request did that."""
    if made.item["status"] == items.READY:
        made = replace(made, item=imports.put_beside(scope, storage, made.item["id"], work_id, asset_id))
    elif made.item["status"] == items.IMPORTED and made.item["imported_work_id"] != work_id:
        raise items.Refused(items.ITEM_IMPORTED, made.item)
    return made


# -- an upload in parts ---------------------------------------------------------------


def _partial(ctx: RequestContext, upload_id: str) -> str:
    """The partial write of the actor's own upload: another account or Library never names the same one."""
    assert ctx.library_id is not None and ctx.user_id is not None
    named = "\0".join((ctx.library_id, ctx.user_id, uploads.check_upload_key(upload_id)))
    return hashlib.sha256(named.encode("utf-8")).hexdigest()


def _generation(value: str) -> str:
    if not re.fullmatch("[0-9a-f]{32}", value):
        raise ValueError("A generation has 32 hexadecimal digits.")
    return value


@dataclass(frozen=True)
class Received:
    """``busy``: another request adds a part now, or makes the item of the complete file."""

    received: int
    busy: bool
    generation: str
    crc32: Optional[int] = None


def may_upload(db: Database, ctx: RequestContext) -> None:
    """Refuse an account that may not add files; for a read, which names no epoch."""
    library_query(db, ctx, lambda scope: None, capability=Capability.EDIT_LIBRARY)


def _fenced(db: Database, ctx: RequestContext) -> None:
    _command(db, ctx, lambda scope: None)


def received(db: Database, ctx: RequestContext, storage: PartialWrites, upload_id: str, *, check: bool = False) -> Received:
    """How much of an upload in parts the server has, so that a client can go on after it; with ``check`` also
    the CRC-32 of these bytes, which tells the client whether they are of its file."""
    partial = _partial(ctx, upload_id)
    may_upload(db, ctx)
    if check:
        size, generation, crc32 = storage.partial_sum(partial)
        return Received(size, storage.partial_busy(partial), generation, crc32)
    size, generation = storage.partial_state(partial)
    return Received(size, storage.partial_busy(partial), generation)


def add_part(db: Database, ctx: RequestContext, storage: PartialWrites, upload_id: str, *, offset: int, size: int,
             length: int, media_format: Optional[str], generation: str, takes: str, read: Callable[[], bytes]) -> Received:
    """Add the ``length`` bytes that ``read`` gives after the first ``offset`` of a file of ``size`` bytes.

    Another file can have the same upload id. So these first bytes must be of ``generation``, which the client
    chose for its file, or of ``takes``, whose checksum it has compared.

    Everything that can refuse the file is asked before a byte is read: its
    size, and with the first part the room for all of it.
    """
    partial = _partial(ctx, upload_id)
    uploads.check_length(size, limits.max_bytes(limits.kind_of(media_format)), media_format)
    if not 0 < length <= uploads.PART_BYTES or offset < 0 or offset + length > size:
        raise ValueError("The part is not inside the file.")
    generation, takes = _generation(generation), takes and _generation(takes)
    _fenced(db, ctx)
    uploads.room_for(storage, size - offset)
    if offset and storage.partial_state(partial) not in ((offset, generation), (offset, takes)):
        raise PartialGone("it holds other bytes")
    data = read()
    if len(data) != length:
        raise uploads.UploadRefused(uploads.INCOMPLETE)
    if not offset:
        uploads.check_kind(media_format, data)
    return Received(storage.append_partial(partial, offset, data, generation, takes), False, generation)


def finish_parts(db: Database, ctx: RequestContext, storage: PartialWrites, upload_id: str, *, generation: str, upload_key: str,
                 filename: str, size: int, folder_id: str, media_format: Optional[str], cache_dir: str,
                 work_id: str = "") -> Uploaded:
    """The complete upload into the queue, as :func:`upload` puts a body there.

    The parts stay until the item names the file, or the file is refused for good: when the database fails, the
    same request makes the item later.
    """
    partial, upload_key = _partial(ctx, upload_id), uploads.check_upload_key(upload_key)
    generation, filename = _generation(generation), uploads.display_filename(filename)
    uploads.check_length(size, limits.max_bytes(limits.kind_of(media_format)), media_format)
    try:
        done = _keep(db, ctx, cast(StorageBackend, storage),
                     lambda: uploads.store_parts(storage, partial, generation, filename, size, media_format),
                     upload_key=upload_key, filename=filename, item_id=generate("PI"), folder_id=folder_id,
                     media_format=media_format, cache_dir=cache_dir, work_id=work_id)
    except (malware_scan.MalwareRefused, uploads.UploadRefused) as refused:
        if refused.code not in _LATER:
            _drop_quietly(storage, partial, generation)
        raise
    _drop_quietly(storage, partial, generation)
    return done


def _drop_quietly(storage: PartialWrites, partial: str, generation: str) -> None:
    """What stays is removed by the stale sweep."""
    try:
        storage.drop_partial(partial, generation)
    except (OSError, StorageObjectError) as exc:
        LOGGER.warning("processing_parts_not_dropped error_type=%s", safe_error_type(exc))


def drop_parts(db: Database, ctx: RequestContext, storage: PartialWrites, upload_id: str, generation: str) -> Received:
    """What is left: nothing, or what another request works on now."""
    partial, generation = _partial(ctx, upload_id), _generation(generation)
    _fenced(db, ctx)
    if storage.drop_partial(partial, generation):
        return Received(0, False, "")
    size, held = storage.partial_state(partial)
    return Received(size, True, held)


# -- edit and delete ----------------------------------------------------------------


def edit(db: Database, ctx: RequestContext, item_id: str, revision: Any, fields: Any) -> dict[str, Any]:
    """The draft edit at ``revision``; SERIALIZABLE when it sets tags (§7.1)."""
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 0:
        raise ValueError("revision must be a non-negative integer.")
    request = items.parse_update(fields)
    return _command(db, ctx, lambda scope: items.update(scope, item_id, revision, request),
                    serializable=request.tags is not None)


def delete(db: Database, ctx: RequestContext, item_id: str, revision: Optional[int] = None) -> dict[str, Any]:
    return _command(db, ctx, lambda scope: items.delete(scope, item_id, revision))


# -- import -------------------------------------------------------------------------


def import_one(db: Database, ctx: RequestContext, storage: StorageBackend, item_id: str,
               chosen: imports.Chosen = imports.Chosen()) -> imports.Imported:
    ids = imports.NewIds.mint(len(chosen.new_people), len(chosen.page_item_ids))
    return _command(db, ctx, lambda scope: imports.import_item(scope, storage, item_id, ids, chosen),
                    serializable=True)


@dataclass(frozen=True)
class ItemResult:
    """One item's outcome in a batch: the Work, or the refusal and what it says."""

    item_id: str
    work_id: Optional[str] = None
    title: Optional[str] = None
    created: bool = False
    code: Optional[str] = None
    message: Optional[str] = None
    item: Optional[dict[str, Any]] = None

    @property
    def ok(self) -> bool:
        return self.code is None


def import_many(db: Database, ctx: RequestContext, storage: StorageBackend,
                item_ids: Sequence[str]) -> list[ItemResult]:
    """Import each item in its own transaction, in the order given; a result per item.

    One item's failure never affects another's: each refusal, database error
    or storage read error is reported for its item and the batch goes on. An
    id given twice is imported once and answered twice (the second as a replay).
    """
    results: list[ItemResult] = []
    for item_id in item_ids:
        try:
            done = import_one(db, ctx, storage, item_id)
        except items.Refused as exc:
            results.append(ItemResult(item_id, code=exc.code, item=exc.item))
        except AccessRefused as exc:
            if ctx.session_id is not None:
                record_refusal(exc.refusal, ctx.user_id, ctx.library_id)
            results.append(ItemResult(item_id, code=exc.refusal.code, message=exc.refusal.message))
        except ObjectMissing as exc:
            results.append(ItemResult(item_id, code="PROCESSING_OBJECT_MISSING", message=str(exc)))
        except ValueError as exc:
            results.append(ItemResult(item_id, code="VALIDATION_ERROR", message=str(exc)))
        except DatabaseError as exc:
            # A refused write or an exhausted retry: the item's own failure.
            record_privilege_refusal(exc, ctx.user_id, ctx.library_id)
            results.append(ItemResult(item_id, code=exc.code, message=exc.message))
        except OSError as exc:
            # The import's only file access is the stat that adopts the item's object.
            LOGGER.warning("processing_import_storage_failed error_type=%s", safe_error_type(exc))
            results.append(ItemResult(item_id, code="PROCESSING_OBJECT_UNREADABLE"))
        else:
            results.append(ItemResult(item_id, work_id=done.work_id, title=done.title, created=done.created))
    return results
