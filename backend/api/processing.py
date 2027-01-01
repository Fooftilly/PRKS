"""Processing queue HTTP controller (``docs/postgresql-architecture.md`` §11.5; L-PR-1 #636).

Routes, served by the PostgreSQL (``PRKS_AUTH``) runtime alone:

- ``GET /api/processing-items?limit=&cursor=``: one page of ``ready`` items.
- ``POST /api/processing-items``: upload one PDF, sound file, video, picture, e-book or text (raw body, below).
- ``POST /api/processing-items/from-source``: take one PDF of an outside source.
- ``GET /api/processing-items/{id}``: the item or marker.
- ``PATCH /api/processing-items/{id}``: edit the draft at ``revision``.
- ``DELETE /api/processing-items/{id}``: remove a ``ready`` item.
- ``GET``/``HEAD /api/processing-items/{id}/pdf`` and ``/sound``: the uploaded bytes, with ``Range``.
- ``GET /api/processing-items/{id}/thumbnail``: a picture of its first page.
- ``POST /api/processing-items/{id}/import``: import one item.
- ``POST /api/processing-items/import`` ``{"item_ids": [...]}``: a result per item.

An upload's body is the file itself (``Content-Type: application/pdf``, or the
type of a sound format in ``backend.domain.objects.media_files``) with
``Content-Length``, a client-minted ``Idempotency-Key`` and the original
filename, percent-encoded UTF-8, in ``PRKS-Filename``. The route reads its
own body (``Body.STREAM``), so every answer that leaves the body unread
(admission, a header refusal, a used key, a refused body) carries
``Connection: close``. The upload holds a request thread while it
streams, so the body must arrive within a bound:
each read waits at most ``UPLOAD_IDLE_SECONDS``, and the whole body must
arrive by a deadline set from its declared length. A stalled or trickling
upload is answered 408 and its connection closed (``backend.web.upload_body``).

Each command runs through :mod:`backend.domain.processing.commands` for the
admitted :class:`~backend.domain.identity.request_context.RequestContext`, so
it is authorized, maintenance-checked and epoch-fenced in its own
transaction. ``AccessRefused`` and mapped database errors propagate to the
dispatcher, which answers them as every PostgreSQL route does. The domain
modules are imported when a route runs.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable
from dataclasses import replace
from typing import TYPE_CHECKING, Any, Optional
from urllib.parse import parse_qs, unquote

from backend.api.pdfs import MEDIA_TYPES, PDF_RANGE_REPLIES, RANGE, range_replies
from backend.api.sources import retry_header
from backend.api_contract.boundary import parse_request
from backend.api_contract.operation import ATTACHMENT, BINARY, PDF, Header, Operation, Param, Reply, body, error, ok
from backend.api_contract.processing_items import (
    IMPORT_BATCH_MAX,
    ProcessingImportRequest,
    ProcessingImportResults,
    ProcessingItem,
    ProcessingItemImported,
    ProcessingItemImportRequest,
    ProcessingItemPage,
    ProcessingItemRefusal,
    ProcessingItemUpdateRequest,
    ProcessingItemUploaded,
    ProcessingSourceRequest,
)
from backend.domain.objects.media_files import BOOKS, FORMATS, PICTURES, SOUNDS, TEXTS, VIDEOS
from backend.media.picture_tiles import MAX_PIXELS
from backend.runtime.log_safety import safe_log_label
from backend.storage.objects import PartialGone
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Cost, Outcome, route
from backend.web.upload_body import (
    PdfHeadRefused, TimedBody, UploadTimedOut, body_refused, file_head, single_header,
)

if TYPE_CHECKING:
    from backend.domain.processing.commands import Uploaded
    from backend.library import PostgresLibrary
    from backend.storage.objects import LocalFilesystemStorage

LOGGER = logging.getLogger("prks.api.processing")

COLLECTION = "/api/processing-items"
BATCH_IMPORT = COLLECTION + "/import"
FROM_SOURCE = COLLECTION + "/from-source"
FILENAME_HEADER = "PRKS-Filename"
FOLDER_HEADER = "PRKS-Folder-Id"
WORK_HEADER = "PRKS-Work-Id"
IDEMPOTENCY_HEADER = "Idempotency-Key"

_MESSAGES = {
    "ENTITY_NOT_FOUND": "No such processing item.",
    "PROCESSING_ITEM_IMPORTED": "The item has already been imported.",
    "PROCESSING_ITEM_DELETED": "The item has been deleted.",
    "IMPORTED_WORK_DELETED": "The item was imported, and its Work has since been deleted.",
    "REVISION_CONFLICT": "The item changed since that revision.",
    "FOLDER_NOT_FOUND": "The chosen folder no longer exists.",
    "PERSON_NOT_FOUND": "A person on this file no longer exists.",
    "TAG_NOT_FOUND": "A tag on this file no longer exists.",
    "WORK_NOT_FOUND": "That file no longer exists.",
    "WORK_HAS_FILE": "That file has a source already.",
    "WORK_PAGES_FULL": "A source has room for 2,000 pictures.",
    "TOO_MANY_FILES": "A source has room for 200 further files.",
    "PROCESSING_PAGE_CHANGED": "Somebody worked on one of these pictures in Files for Processing. Import it there.",
    "PROCESSING_NOT_A_PDF": "The upload is not a PDF.",
    "PROCESSING_NOT_THE_SOUND": "The upload is not the kind of sound file that it was sent as.",
    "PROCESSING_NOT_THE_VIDEO": "The upload is not the kind of video that it was sent as.",
    "PROCESSING_NOT_THE_EBOOK": "The upload is not an EPUB, as it was sent.",
    "PROCESSING_NOT_THE_TEXT": "The upload is not a text, as it was sent.",
    "PROCESSING_NOT_THE_PICTURE": "The upload is not the kind of picture that it was sent as.",
    "PROCESSING_PICTURE_UNREADABLE": "PRKS cannot read this picture. It can be damaged.",
    "PROCESSING_PICTURE_TOO_LARGE": f"The picture has more than {MAX_PIXELS // 1_000_000} megapixels.",
    "PROCESSING_PICTURE_NO_MEMORY": "This server has too little memory for a picture of this size.",
    "PROCESSING_PICTURE_NOT_CHECKED": "PRKS cannot check pictures now. Try again later.",
    "PROCESSING_UPLOAD_TOO_LARGE": "The upload is larger than the upload limit.",
    "PROCESSING_UPLOAD_INCOMPLETE": "The upload ended before Content-Length bytes.",
    "STORAGE_FULL": "The disk of the server has too little free space for this file. Nothing was saved.",
    "UPLOAD_NOT_THERE": "The server has another part of this file. Ask what it has, and go on from there.",
    "PROCESSING_UPLOAD_TIMEOUT": "The upload stalled or was too slow; send it again.",
    "THUMBNAIL_UNAVAILABLE": "The first page cannot be shown.",
    "SOURCE_FILE_NOT_OFFERED": "The source does not offer this PDF for download.",
    "SOURCE_UNAVAILABLE": "The source did not send the PDF. Nothing was saved.",
    "SOURCE_BUSY": "The source asks to wait. Nothing was saved.",
    "PROCESSING_OBJECT_MISSING": "The item's stored file is missing.",
    "PROCESSING_OBJECT_UNREADABLE": "The item's stored file could not be read. Import it again later.",
}
_UPLOAD_STATUS = {
    "PROCESSING_NOT_A_PDF": 415,
    "PROCESSING_NOT_THE_SOUND": 415,
    "PROCESSING_NOT_THE_VIDEO": 415,
    "PROCESSING_NOT_THE_EBOOK": 415,
    "PROCESSING_NOT_THE_TEXT": 415,
    "PROCESSING_NOT_THE_PICTURE": 415,
    "PROCESSING_PICTURE_UNREADABLE": 422,
    "PROCESSING_PICTURE_TOO_LARGE": 422,
    "PROCESSING_PICTURE_NO_MEMORY": 422,
    "PROCESSING_PICTURE_NOT_CHECKED": 503,
    "PROCESSING_UPLOAD_TOO_LARGE": 413,
    "PROCESSING_UPLOAD_INCOMPLETE": 400,
    "STORAGE_FULL": 507,
}


def _library(req: Request) -> "PostgresLibrary":
    """The served PostgreSQL Library (an admitted context is required)."""
    if req.context is None:
        raise RuntimeError("route reached without an admitted request context")
    return req.library


def _storage(library: "PostgresLibrary") -> "LocalFilesystemStorage":
    from backend.storage.objects import LocalFilesystemStorage

    if library.storage is None:
        raise RuntimeError("this PostgreSQL library has no data root")
    return LocalFilesystemStorage.for_config(library.storage)


def _item_id(req: Request) -> str:
    return unquote(req.params["item_id"])


# -- answers ------------------------------------------------------------------------


def _error(req: Request, status: int, code: str, message: Optional[str] = None,
           item: Optional[dict[str, Any]] = None, headers: Iterable[tuple[str, str]] = ()) -> Response:
    body: dict[str, Any] = {"error": code, "code": code, "message": message or _MESSAGES.get(code, code)}
    if item is not None:
        body["item"] = item
    return json_response(req, status, body, headers=headers)


def _invalid(req: Request, message: str) -> Response:
    return _error(req, 400, "VALIDATION_ERROR", message)


def _refused(req: Request, exc: Any) -> Response:
    """An ``items.Refused``: 404 for no item, else 409 with the item as it now is."""
    return _error(req, 404 if exc.code == "ENTITY_NOT_FOUND" else 409, exc.code, item=exc.item)


# -- reads --------------------------------------------------------------------------


def _page_args(query: str) -> tuple[int, Optional[str]]:
    from backend.domain.processing import items

    params = parse_qs(query, keep_blank_values=True)
    raw_limit = params.get("limit", [None])[-1]
    limit = items.DEFAULT_PAGE_SIZE
    if raw_limit is not None:
        if not raw_limit.isdigit() or len(raw_limit) > 6:
            raise ValueError(f"limit must be between 1 and {items.MAX_PAGE_SIZE}.")
        limit = int(raw_limit)
    cursor = params.get("cursor", [None])[-1]
    return limit, cursor or None


def queue(req: Request) -> Response:
    """``GET /api/processing-items``: one page of ``ready`` items."""
    from backend.domain.processing import commands

    library = _library(req)
    try:
        limit, cursor = _page_args(req.query_string)
        found, next_cursor = commands.queue(library.database, req.ctx, limit=limit, after=cursor)
    except ValueError as exc:
        return _invalid(req, str(exc))
    return json_response(req, 200, {"items": found, "next_cursor": next_cursor})


def item(req: Request) -> Response:
    from backend.domain.processing import commands

    found_item = commands.item(_library(req).database, req.ctx, _item_id(req))
    if found_item is None:
        return _error(req, 404, "ENTITY_NOT_FOUND")
    return json_response(req, 200, found_item)


def pdf(req: Request) -> Response:
    """``GET``/``HEAD`` of a ``ready`` item's PDF as uploaded; 404 for another file, a marker or no item."""
    from backend.domain.processing import commands

    library = _library(req)
    found = commands.preview(library.database, req.ctx, _item_id(req))
    return _stored(req, found and (found[0], found[1], None))


def sound(req: Request) -> Response:
    """``GET``/``HEAD`` of a ``ready`` item's sound file, video or text; 404 for another file, a marker or no item."""
    from backend.domain.processing import commands

    library = _library(req)
    found = commands.media(library.database, req.ctx, _item_id(req))
    return _stored(req, found if found and found[2] in {**SOUNDS, **VIDEOS, **TEXTS} else None)


def _stored(req: Request, found: Optional[tuple[Any, int, Optional[str]]]) -> Response:
    from backend.api.pdfs import file_response
    from backend.storage.objects import ObjectNotFound

    if found is None:
        return _error(req, 404, "ENTITY_NOT_FOUND")
    key, size, media_format = found
    try:
        # Opened before the headers: an object already removed (the item was
        # deleted or imported and cleaned since the read) is a 404, not a cut stream.
        stream = _storage(_library(req)).open_read(key)
    except ObjectNotFound:
        return _error(req, 404, "ENTITY_NOT_FOUND")
    return file_response(req, int(size), stream, media_format)


def thumbnail(req: Request) -> Response:
    """``GET``: a card-sized picture of page 1 of a ``ready`` item, of the picture that it is, or of the cover of an e-book; 404 for a marker or no item."""
    from backend.api import thumbnails
    from backend.domain.processing import commands

    library, item_id = _library(req), _item_id(req)

    def found() -> Any:
        return commands.preview(library.database, req.ctx, item_id)

    media = commands.media(library.database, req.ctx, item_id)
    if media is not None and media[2] in PICTURES:
        return thumbnails.small_picture(req, media[0]) or _error(req, 404, "THUMBNAIL_UNAVAILABLE")
    if media is not None and media[2] in BOOKS:
        shown = thumbnails.first_page(
            req, item_id, media[0], lambda: commands.media(library.database, req.ctx, item_id) is not None, book=True)
        return shown or _error(req, 404, "THUMBNAIL_UNAVAILABLE")
    held = found()
    if held is None:
        return _error(req, 404, "ENTITY_NOT_FOUND")
    shown = thumbnails.first_page(req, item_id, held[0], lambda: found() is not None)
    return shown or _error(req, 404, "THUMBNAIL_UNAVAILABLE")


def _drop_thumbnails(req: Request, item_ids: Iterable[str]) -> None:
    """An imported or deleted item's picture goes; the Work renders its own."""
    from backend.media.derived_caches import prks_delete_pdf_thumbnails_for_work_id

    for item_id in item_ids:
        prks_delete_pdf_thumbnails_for_work_id(item_id, req.app.thumbs_dir)


# -- upload -------------------------------------------------------------------------


def upload(req: Request) -> Response:
    """``POST /api/processing-items``: one PDF, sound file, video, picture, e-book or text into the queue (§11.5 "Upload")."""
    from backend.domain.processing import commands, limits

    library = _library(req)
    try:
        content_length, media_type = file_head(req, ("application/pdf", *FORMATS))
    except PdfHeadRefused as refused:
        if refused.reason == "length_required":
            return _error(req, 411, "PROCESSING_LENGTH_REQUIRED", "Send the file with Content-Length.")
        if refused.reason == "invalid_length":
            return _invalid(req, "Invalid Content-Length.")
        return _error(req, 415, "unsupported_media_type", "Send a PDF as application/pdf, and a sound file, video, picture, e-book or text as its own type.")
    upload_key = single_header(req, IDEMPOTENCY_HEADER)
    raw_name = single_header(req, FILENAME_HEADER) or ""
    try:
        filename = unquote(raw_name, errors="strict")
    except UnicodeDecodeError:
        return _invalid(req, f"{FILENAME_HEADER} must be percent-encoded UTF-8.")
    previous_timeout = req.body.gettimeout()
    try:
        return into_queue(req, lambda: commands.upload(
            library.database, req.ctx, _storage(library),
            upload_key=upload_key or "", filename=filename,
            body=TimedBody(req.body, content_length),
            content_length=content_length, max_bytes=limits.max_bytes(limits.kind_of(FORMATS.get(media_type))),
            folder_id=(single_header(req, FOLDER_HEADER) or "").strip(), media_format=FORMATS.get(media_type),
            cache_dir=req.app.thumbs_dir, work_id=(single_header(req, WORK_HEADER) or "").strip()))
    finally:
        req.body.settimeout(previous_timeout)


def into_queue(req: Request, upload: "Callable[[], Uploaded]") -> Response:
    """The answer to one file into the queue, whichever way its bytes came."""
    from backend.domain.objects import malware_scan
    from backend.domain.objects.lifecycle import ObjectMissing
    from backend.domain.processing import items, uploads

    try:
        uploaded = upload()
    except UploadTimedOut:
        # The body is unread, so this answer closes the connection.
        LOGGER.warning("processing_upload_timed_out")
        return _error(req, 408, "PROCESSING_UPLOAD_TIMEOUT")
    except uploads.UploadRefused as exc:
        return upload_refused(req, exc.code)
    except malware_scan.MalwareRefused as exc:
        return _error(req, exc.status, exc.code, exc.message)
    except items.Refused as exc:
        return _refused(req, exc)
    except ObjectMissing:
        return _error(req, 409, "PROCESSING_OBJECT_MISSING")
    except PartialGone:
        return _error(req, 409, "UPLOAD_NOT_THERE")
    except ValueError as exc:
        return _invalid(req, str(exc))
    LOGGER.info("processing_item_uploaded created=%s",
                safe_log_label("true" if uploaded.created else "false"))
    return json_response(req, 201 if uploaded.created else 200,
                         {"item": uploaded.item, "created": uploaded.created, "duplicates": uploaded.duplicates})


def upload_refused(req: Request, code: str) -> Response:
    if code == "PROCESSING_UPLOAD_TOO_LARGE":
        body_refused(req, "request_too_large")
    return _error(req, _UPLOAD_STATUS[code], code)


def from_source(req: Request) -> Response:
    """``POST /api/processing-items/from-source``: a PDF of an outside source into the queue (``docs/sources.md``).

    The same item as an upload of that file, under the same kind of key: a
    used key is answered without another download, and a download that
    breaks registers nothing.
    """
    from backend.domain.objects import malware_scan
    from backend.domain.objects.lifecycle import ObjectMissing
    from backend.domain.processing import commands, items, limits, uploads
    from backend.domain.sources import registry
    from backend.domain.sources.interface import NotOffered, Unavailable, Wait
    from backend.runtime.outbound import DownloadBroken

    wanted, _refusal = parse_request(ProcessingSourceRequest, req.data)
    source = registry.SOURCES.get(wanted.source) if wanted is not None else None
    if wanted is None or source is None or not source.is_id(wanted.id):
        return _invalid(req, "The request names no item of a source PRKS knows.")
    library = _library(req)
    upload_key = single_header(req, IDEMPOTENCY_HEADER) or ""
    try:
        found = commands.uploaded(library.database, req.ctx, upload_key)
        if found is None:
            with registry.take_pdf(source, wanted.id, wanted.file) as (body, saved_from):
                found = commands.upload(
                    library.database, req.ctx, _storage(library), upload_key=upload_key, filename=wanted.file,
                    body=body, content_length=body.length, max_bytes=limits.max_bytes("pdf"), saved_from=saved_from)
    except NotOffered:
        return _error(req, 409, "SOURCE_FILE_NOT_OFFERED")
    except Wait as wait:
        return _error(req, 503, "SOURCE_BUSY", headers=retry_header(wait))
    except (Unavailable, DownloadBroken):
        LOGGER.warning("processing_source_download_failed source=%s", source.id)
        return _error(req, 502, "SOURCE_UNAVAILABLE")
    except uploads.UploadRefused as exc:
        return _error(req, 502, "SOURCE_UNAVAILABLE") if exc.code == uploads.INCOMPLETE \
            else _error(req, _UPLOAD_STATUS[exc.code], exc.code)
    except malware_scan.MalwareRefused as exc:
        return _error(req, exc.status, exc.code, exc.message)
    except items.Refused as exc:
        return _refused(req, exc)
    except ObjectMissing:
        return _error(req, 409, "PROCESSING_OBJECT_MISSING")
    except ValueError as exc:
        return _invalid(req, str(exc))
    LOGGER.info("processing_item_from_source source=%s created=%s", source.id,
                safe_log_label("true" if found.created else "false"))
    return json_response(req, 201 if found.created else 200,
                         {"item": found.item, "created": found.created, "duplicates": found.duplicates})


# -- edit, delete, import -----------------------------------------------------------


def edit(req: Request) -> Response:
    from backend.domain.processing import commands, items

    fields = dict(req.data)
    revision = fields.pop("revision", None)
    try:
        updated = commands.edit(_library(req).database, req.ctx, _item_id(req), revision, fields)
    except items.Refused as exc:
        return _refused(req, exc)
    except ValueError as exc:
        return _invalid(req, str(exc))
    return json_response(req, 200, updated)


def delete(req: Request) -> Response:
    from backend.domain.processing import commands, items

    raw_revision = req.query_value("revision")
    if raw_revision and not (raw_revision.isascii() and raw_revision.isdigit() and len(raw_revision) < 10):
        return _invalid(req, "The revision is not valid.")
    try:
        marker = commands.delete(_library(req).database, req.ctx, _item_id(req), int(raw_revision) if raw_revision else None)
    except items.Refused as exc:
        return _refused(req, exc)
    _drop_thumbnails(req, [marker["id"]])
    return json_response(req, 200, marker)


def import_one(req: Request) -> Response:
    from backend.domain.objects.lifecycle import ObjectMissing
    from backend.domain.processing import commands, imports, items
    from backend.domain.sources import registry

    wanted, _refusal = parse_request(ProcessingItemImportRequest, req.data)
    if wanted is None:
        return _invalid(req, "The import request is not valid.")
    folder_id = wanted.target_folder_id
    chosen = imports.Chosen(
        wanted.revision, None if folder_id is None else folder_id.strip(), tuple(wanted.person_ids),
        tuple(wanted.tag_ids), tuple(
            imports.NewPerson(one.first_name.strip(), one.last_name.strip(), tuple(
                imports.NewCredit(credit.position, credit.role_type, credit.credit_name) for credit in one.credits))
            for one in wanted.new_people), wanted.work_id, tuple((one.id, one.revision) for one in wanted.page_items))
    library = _library(req)
    try:
        if (origin := wanted.saved_from) is not None:
            chosen = replace(chosen, saved_from=registry.stated(origin.source, origin.id, origin.version, origin.rights))
        done = commands.import_one(library.database, req.ctx, _storage(library), _item_id(req), chosen)
    except items.Refused as exc:
        return _refused(req, exc)
    except ObjectMissing:
        return _error(req, 409, "PROCESSING_OBJECT_MISSING")
    except ValueError as exc:
        return _invalid(req, str(exc))
    _drop_thumbnails(req, [done.item_id])
    return json_response(req, 201 if done.created else 200,
                         {"item_id": done.item_id, "work_id": done.work_id, "title": done.title,
                          "created": done.created})


def import_batch(req: Request) -> Response:
    from backend.domain.processing import commands

    data = req.data
    if set(data) - {"item_ids"}:
        # ProcessingImportRequest forbids other keys; the served schema says so too.
        return _invalid(req, "Only item_ids may be sent.")
    ids = data.get("item_ids")
    if not isinstance(ids, list) or not ids or not all(isinstance(one, str) for one in ids):
        return _invalid(req, "item_ids must be a non-empty array of item ids.")
    if len(ids) > IMPORT_BATCH_MAX:
        return _invalid(req, f"At most {IMPORT_BATCH_MAX} items per import.")
    library = _library(req)
    results = commands.import_many(library.database, req.ctx, _storage(library), ids)
    _drop_thumbnails(req, [one.item_id for one in results if one.ok])
    return json_response(req, 200, {"results": [
        {"item_id": one.item_id, "ok": one.ok, "work_id": one.work_id, "title": one.title, "created": one.created,
         "code": one.code, "message": one.message or (None if one.ok else _MESSAGES.get(one.code or "", one.code)),
         "item": one.item}
        for one in results
    ]})


_TAG = "processing-items"


def _refusal(description: str) -> Reply:
    """Every refusal here is ``ProcessingItemRefusal``: ``{error[, code, message, item]}``."""
    return error(description, ProcessingItemRefusal)


_NOT_FOUND = _refusal("No such item in this Library (ENTITY_NOT_FOUND).")
_PDF = Operation(
    "getProcessingItemPdf", "A ready item's PDF as uploaded, with Range support", _TAG,
    {**PDF_RANGE_REPLIES, 404: _refusal("No ready item with that id (ENTITY_NOT_FOUND).")},
    params=(RANGE,))
_SOUND = Operation(
    "getProcessingItemSound", "A ready item's sound file, video or text as uploaded, with Range support", _TAG,
    {**range_replies((*SOUNDS.values(), *VIDEOS.values(), *TEXTS.values())), 404: _refusal("No ready item with a sound file, video or text by that id (ENTITY_NOT_FOUND).")},
    params=(RANGE,))

ROUTES = (
    route("GET", COLLECTION, queue, contract=Operation(
        "listProcessingItems", "One page of the queue: ready items, oldest upload first", _TAG,
        {200: ok(ProcessingItemPage, "The page."),
         400: _refusal("A limit out of range or a malformed cursor (VALIDATION_ERROR).")},
        params=(Param("limit", schema={"type": "integer", "minimum": 1, "maximum": 500, "default": 100}),
                Param("cursor", description="The previous page's `next_cursor`.")))),
    route("POST", COLLECTION, upload, Body.STREAM, outcome=Outcome.UNPROTECTED, cost=Cost.RENDER, contract=Operation(
        "uploadProcessingItem", "Upload one PDF, sound file, video, picture, e-book or text into the queue", _TAG,
        {200: ok(ProcessingItemUploaded, "The key was used: its item."),
         201: ok(ProcessingItemUploaded, "The item was created."),
         400: _refusal("A bad Idempotency-Key, filename or Content-Length (VALIDATION_ERROR), or a body "
                       "shorter than Content-Length (PROCESSING_UPLOAD_INCOMPLETE)."),
         408: _refusal("The body stalled for 30 seconds, or did not arrive within 60 seconds plus its "
                       "length at 256 KiB/s (PROCESSING_UPLOAD_TIMEOUT)."),
         409: _refusal("The key's item was deleted (PROCESSING_ITEM_DELETED), or the uploaded bytes are "
                       "missing or no longer match the upload's size or version, and no item was registered "
                       "(PROCESSING_OBJECT_MISSING)."),
         411: _refusal("No Content-Length (PROCESSING_LENGTH_REQUIRED)."),
         413: _refusal("Larger than the upload limit (PROCESSING_UPLOAD_TOO_LARGE)."),
         415: _refusal("Not sent as a PDF, sound file, video, picture, e-book or text (unsupported_media_type), or the body does not start "
                       "as such a file does (PROCESSING_NOT_A_PDF, PROCESSING_NOT_THE_SOUND, PROCESSING_NOT_THE_VIDEO, "
                       "PROCESSING_NOT_THE_PICTURE, PROCESSING_NOT_THE_EBOOK, "
                       "PROCESSING_NOT_THE_TEXT)."),
         422: _refusal("The malware scanner detected the file (MALWARE_DETECTED), or the picture cannot be decoded "
                       "(PROCESSING_PICTURE_UNREADABLE) or has too many pixels (PROCESSING_PICTURE_TOO_LARGE), "
                       "or the memory of this server is too small for it (PROCESSING_PICTURE_NO_MEMORY); "
                       "no item was registered."),
         503: _refusal("Scanning is required and the file got no clean verdict (MALWARE_SCAN_INCOMPLETE), or the "
                       "server cannot decode pictures now (PROCESSING_PICTURE_NOT_CHECKED); no item was registered."),
         507: _refusal("The disk has too little free space (STORAGE_FULL); nothing was saved.")},
        request=body(BINARY, media_type=PDF, alternatives=tuple((one, BINARY) for one in MEDIA_TYPES)),
        params=(Param("Idempotency-Key", "header", {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,128}$"},
                      required=True,
                      description="Minted by the client per file: 1-128 of `A-Z a-z 0-9 . _ : -`."),
                Param("PRKS-Filename", "header",
                      description="The original filename, percent-encoded UTF-8; display only."),
                Param("PRKS-Folder-Id", "header",
                      description="The Folder the new draft starts with. A Folder this Library does not "
                                  "have is left out, and the item is registered without one."),
                Param("PRKS-Work-Id", "header",
                      description="The Work that gets the file beside its main file. The item is imported at once and "
                                  "never waits. Only such an upload can be `application/octet-stream`: any other file."),
                Param("Content-Length", "header", {"type": "integer", "minimum": 5}, required=True)),
        description="The body is the file. A used `Idempotency-Key` answers with its item without reading "
                    "the body. Any answer sent before the whole body was read carries "
                    "`Connection: close`. Duplicates by content are a warning only.")),
    route("POST", FROM_SOURCE, from_source, outcome=Outcome.IDEMPOTENT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "takeSourcePdf", "Download one PDF of an outside source into the queue", _TAG,
        {200: ok(ProcessingItemUploaded, "The key was used: its item."),
         201: ok(ProcessingItemUploaded, "The item was created."),
         400: _refusal("A bad Idempotency-Key, source, identifier or file name (VALIDATION_ERROR)."),
         409: _refusal("The source does not offer this PDF for download (SOURCE_FILE_NOT_OFFERED), the key's "
                       "item was deleted (PROCESSING_ITEM_DELETED), or the stored bytes are missing (PROCESSING_OBJECT_MISSING)."),
         413: _refusal("Larger than the upload limit (PROCESSING_UPLOAD_TOO_LARGE)."),
         415: _refusal("The file does not start with %PDF- (PROCESSING_NOT_A_PDF)."),
         422: _refusal("The malware scanner detected the file; no item was registered (MALWARE_DETECTED)."),
         502: _refusal("The source did not answer or the download broke; no item was registered (SOURCE_UNAVAILABLE)."),
         503: _refusal("The source asks to wait (SOURCE_BUSY), or scanning is required and the file got no clean "
                       "verdict (MALWARE_SCAN_INCOMPLETE); no item was registered."),
         507: _refusal("The disk has too little free space (STORAGE_FULL); nothing was saved.")},
        request=body(ProcessingSourceRequest),
        params=(Param("Idempotency-Key", "header", {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,128}$"},
                      required=True, description="As for an upload: send it again to repeat a download that failed."),),
        description="The answer comes when the whole file is stored, which can take minutes.")),
    route("POST", BATCH_IMPORT, import_batch, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "importProcessingItems", "Import several items, each in its own transaction", _TAG,
        {200: ok(ProcessingImportResults, "A result per item, in order."),
         400: _refusal("item_ids missing, empty, not strings, or more than 500, or another key sent "
                       "(VALIDATION_ERROR).")},
        request=body(ProcessingImportRequest),
        description="One item's failure never affects another's: each has its own result.")),
    route("GET", COLLECTION + "/{item_id}", item, contract=Operation(
        "getProcessingItem", "An item, or the marker an import or delete left", _TAG,
        {200: ok(ProcessingItem, "The item."), 404: _NOT_FOUND})),
    route("PATCH", COLLECTION + "/{item_id}", edit, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateProcessingItem", "Edit a ready item's draft at its revision", _TAG,
        {200: ok(ProcessingItem, "The item, one revision on."),
         400: _refusal("No or a bad revision, or a refused draft value, tag or role type (VALIDATION_ERROR)."),
         404: _NOT_FOUND,
         409: _refusal("A stale revision (REVISION_CONFLICT), a target Folder or Person that does not exist "
                       "(FOLDER_NOT_FOUND, PERSON_NOT_FOUND, TAG_NOT_FOUND), or a marker (PROCESSING_ITEM_IMPORTED, "
                       "PROCESSING_ITEM_DELETED); `item` is the item as it now is.")},
        request=body(ProcessingItemUpdateRequest))),
    route("DELETE", COLLECTION + "/{item_id}", delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteProcessingItem", "Remove a ready item; deleting it again changes nothing", _TAG,
        {200: ok(ProcessingItem, "The deleted marker."), 404: _NOT_FOUND,
         400: _refusal("A bad revision (VALIDATION_ERROR)."),
         409: _refusal("The item was imported (PROCESSING_ITEM_IMPORTED), or edited since the revision "
                       "(REVISION_CONFLICT).")},
        params=(Param("revision", description="Remove it only when it is still at this revision."),))),
    route("GET", COLLECTION + "/{item_id}/pdf", pdf, contract=_PDF),
    route("HEAD", COLLECTION + "/{item_id}/pdf", pdf, contract=_PDF.head()),
    route("GET", COLLECTION + "/{item_id}/sound", sound, contract=_SOUND),
    route("HEAD", COLLECTION + "/{item_id}/sound", sound, contract=_SOUND.head()),
    route("GET", COLLECTION + "/{item_id}/thumbnail", thumbnail, cost=Cost.RENDER, contract=Operation(
        "getProcessingItemThumbnail", "A card-sized picture of the first page of a ready item's PDF", _TAG,
        {200: ok(BINARY, "The page as WebP (JPEG or PNG when WebP encoding is unavailable).",
                 media_type=("image/webp", "image/jpeg", "image/png"), headers=ATTACHMENT),
         404: _refusal("No ready item with that id (ENTITY_NOT_FOUND), or a page that cannot be rendered "
                       "(THUMBNAIL_UNAVAILABLE).")})),
    route("POST", COLLECTION + "/{item_id}/import", import_one, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "importProcessingItem", "Turn a ready item into a Work, in one transaction", _TAG,
        {200: ok(ProcessingItemImported, "Imported before: its Work."),
         201: ok(ProcessingItemImported, "Imported."),
         400: _refusal("A refused draft value (VALIDATION_ERROR), or a body that is not a JSON object "
                       "(invalid_request)."),
         404: _NOT_FOUND,
         409: _refusal("A deleted item (PROCESSING_ITEM_DELETED), an imported item whose Work was deleted "
                       "(IMPORTED_WORK_DELETED), a chosen Folder that is gone (FOLDER_NOT_FOUND), a "
                       "named Person or Tag whose role or link is gone (PERSON_NOT_FOUND, TAG_NOT_FOUND), a "
                       "chosen Work that is gone (WORK_NOT_FOUND) or has a file (WORK_HAS_FILE) or 2,000 pictures (WORK_PAGES_FULL), an item that "
                       "another Work got (PROCESSING_ITEM_IMPORTED), a further page that was edited (PROCESSING_PAGE_CHANGED), a "
                       "draft changed since the named revision (REVISION_CONFLICT), or missing bytes "
                       "(PROCESSING_OBJECT_MISSING), or a sound that the request calls the PDF of an outside "
                       "source (PROCESSING_NOT_A_PDF).")},
        request=body(ProcessingItemImportRequest, "A JSON object; may be left out.", required=False),
        description="A retry of a finished import answers with the same Work and creates nothing.")),
)
