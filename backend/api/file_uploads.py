"""Uploads in parts, and the room for them (#2364).

- ``GET /api/storage-space``: the free space and the limits, asked before an upload.
- ``GET /api/storage-use``: the space by kind of file and the largest files, for the owner.
- ``GET /api/file-uploads/{upload_id}``: how much of the file the server has.
- ``PUT /api/file-uploads/{upload_id}?offset=&size=&type=&generation=``: the next part.
- ``POST /api/file-uploads/{upload_id}/finish``: the complete file into Files for Processing.
- ``DELETE /api/file-uploads/{upload_id}``: forget the parts.

The client names the upload, by the file and not by the attempt: after an
interruption it asks what the server has and goes on from there. A name is only
valid for its own account in its own Library. The parts are a write temporary
of the storage backend, so nothing in the database names them, and the stale
sweep removes an upload that nobody continues for a day.
"""

from __future__ import annotations

from typing import Optional
from urllib.parse import unquote

from backend.api.processing import (
    FOLDER_HEADER, WORK_HEADER, IDEMPOTENCY_HEADER, _error, _invalid, _library, _refusal, _storage, into_queue, upload_refused,
)
from backend.api_contract.boundary import parse_request
from backend.api_contract.operation import BINARY, Operation, Param, body, ok
from backend.api_contract.processing_items import ProcessingItemUploaded
from backend.api_contract.storage import StorageSpace, StorageUse, UploadFinishRequest, UploadProgress
from backend.domain.objects.media_files import CONTENT_TYPES, FORMATS
from backend.storage.objects import PartialGone
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Cost, Outcome, route
from backend.web.upload_body import PdfHeadRefused, TimedBody, UploadTimedOut, file_head, single_header

SPACE = "/api/storage-space"
USE = "/api/storage-use"
ONE = "/api/file-uploads/{upload_id}"
PDF_TYPE = "application/pdf"
PART_TYPE = "application/octet-stream"


def storage_space(req: Request) -> Response:
    from backend.domain.processing import commands, limits, uploads

    library = _library(req)
    commands.may_upload(library.database, req.ctx)
    space = _storage(library).space()
    return json_response(req, 200, {
        "free_bytes": max(0, space.free - space.reserve), "total_bytes": space.total, "part_bytes": uploads.PART_BYTES,
        "limits": {kind: limits.max_bytes(kind) for kind in limits.SETTINGS}})


def storage_use(req: Request) -> Response:
    from backend.domain.objects.usage import storage_use as use

    library = _library(req)
    return json_response(req, 200, use(library.database, req.ctx, _storage(library)))


def _upload_id(req: Request) -> str:
    return unquote(req.params["upload_id"])


def _whole(raw: str) -> int:
    if not raw.isascii() or not raw.isdigit() or len(raw) > 16:
        raise ValueError("offset and size are whole numbers.")
    return int(raw)


def _format(media_type: str) -> Optional[str]:
    if media_type != PDF_TYPE and media_type not in FORMATS:
        raise ValueError("The type is not one of a PDF, sound file, video, picture, e-book or text.")
    return FORMATS.get(media_type)


def received(req: Request) -> Response:
    from backend.domain.processing import commands

    library = _library(req)
    try:
        found = commands.received(library.database, req.ctx, _storage(library), _upload_id(req), check=req.query_value("check") == "1")
    except PartialGone:
        return _error(req, 409, "UPLOAD_NOT_THERE")
    except ValueError as exc:
        return _invalid(req, str(exc))
    return json_response(req, 200, {"received": found.received, "busy": found.busy, "generation": found.generation or None, "crc32": found.crc32})


def part(req: Request) -> Response:
    from backend.domain.processing import commands, uploads

    library = _library(req)
    try:
        length, _ = file_head(req, (PART_TYPE,))
    except PdfHeadRefused as refused:
        if refused.reason == "length_required":
            return _error(req, 411, "PROCESSING_LENGTH_REQUIRED", "Send the part with Content-Length.")
        if refused.reason == "invalid_length":
            return _invalid(req, "Invalid Content-Length.")
        return _error(req, 415, "unsupported_media_type", f"Send a part as {PART_TYPE}.")

    def read() -> bytes:
        timed, data = TimedBody(req.body, length), bytearray()
        while len(data) < length and (chunk := timed.read(length - len(data))):
            data += chunk
        return bytes(data)

    previous_timeout = req.body.gettimeout()
    try:
        added = commands.add_part(
            library.database, req.ctx, _storage(library), _upload_id(req), offset=_whole(req.query_value("offset")),
            size=_whole(req.query_value("size")), length=length, media_format=_format(req.query_value("type")),
            generation=req.query_value("generation"), takes=req.query_value("takes"), read=read)
    except UploadTimedOut:
        return _error(req, 408, "PROCESSING_UPLOAD_TIMEOUT")
    except uploads.UploadRefused as exc:
        return upload_refused(req, exc.code)
    except PartialGone:
        return _error(req, 409, "UPLOAD_NOT_THERE")
    except ValueError as exc:
        return _invalid(req, str(exc))
    finally:
        req.body.settimeout(previous_timeout)
    return json_response(req, 200, {"received": added.received, "busy": added.busy, "generation": added.generation, "crc32": None})


def finish(req: Request) -> Response:
    from backend.domain.processing import commands

    wanted, _refusal_reason = parse_request(UploadFinishRequest, req.data)
    if wanted is None:
        return _invalid(req, "The request is not valid.")
    library = _library(req)
    return into_queue(req, lambda: commands.finish_parts(
        library.database, req.ctx, _storage(library), _upload_id(req), generation=wanted.generation,
        upload_key=single_header(req, IDEMPOTENCY_HEADER) or "", filename=wanted.filename, size=wanted.size,
        folder_id=(single_header(req, FOLDER_HEADER) or "").strip(), media_format=_format(wanted.media_type), cache_dir=req.app.thumbs_dir,
        work_id=(single_header(req, WORK_HEADER) or "").strip()))


def forget(req: Request) -> Response:
    from backend.domain.processing import commands

    library = _library(req)
    try:
        left = commands.drop_parts(library.database, req.ctx, _storage(library), _upload_id(req), req.query_value("generation"))
    except ValueError as exc:
        return _invalid(req, str(exc))
    return json_response(req, 200, {"received": left.received, "busy": left.busy, "generation": left.generation or None, "crc32": None})


_TAG = "processing-items"
_GENERATION = {"type": "string", "pattern": "^[0-9a-f]{32}$"}
_BYTES = {"type": "integer", "minimum": 0}
_NOT_THERE = "The server has another number of bytes or those of another generation, or another request works on the upload (UPLOAD_NOT_THERE)."
_BAD_ID = _refusal("A bad upload id (VALIDATION_ERROR).")
_FULL = _refusal("The disk has too little free space (STORAGE_FULL).")

ROUTES = (
    route("GET", SPACE, storage_space, contract=Operation(
        "getStorageSpace", "The room for uploads, and the largest file of each kind", _TAG,
        {200: ok(StorageSpace, "The space and the limits.")})),
    route("GET", USE, storage_use, contract=Operation(
        "getStorageUse", "The space that the Library's files use", "settings",
        {200: ok(StorageUse, "The space by kind of file, and the largest files.")})),
    route("GET", ONE, received, contract=Operation(
        "getFileUpload", "How much of an upload in parts the server has", _TAG,
        {200: ok(UploadProgress, "What is stored; 0 for an upload that it does not know."), 400: _BAD_ID,
         409: _refusal("With ``check``: another request works on the upload now (UPLOAD_NOT_THERE).")},
        params=(Param("check", description="``1`` also answers the CRC-32 of the stored bytes."),))),
    route("PUT", ONE, part, Body.STREAM, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "addFileUploadPart", "Add the next part of an upload", _TAG,
        {200: ok(UploadProgress, "The part is stored."),
         400: _refusal("A part that is not inside the file, is too large, or ended early "
                       "(VALIDATION_ERROR, PROCESSING_UPLOAD_INCOMPLETE)."),
         408: _refusal("The body stalled or was too slow (PROCESSING_UPLOAD_TIMEOUT)."),
         409: _refusal(_NOT_THERE),
         411: _refusal("No Content-Length (PROCESSING_LENGTH_REQUIRED)."),
         413: _refusal("The file is larger than the limit for its kind (PROCESSING_UPLOAD_TOO_LARGE)."),
         415: _refusal("The part has another content type (unsupported_media_type), or the first part does not start as such a "
                       "file does (PROCESSING_NOT_A_PDF, PROCESSING_NOT_THE_SOUND, PROCESSING_NOT_THE_VIDEO, "
                       "PROCESSING_NOT_THE_PICTURE, PROCESSING_NOT_THE_EBOOK, "
                       "PROCESSING_NOT_THE_TEXT)."),
         507: _FULL},
        request=body(BINARY, media_type=PART_TYPE),
        params=(Param("offset", schema=_BYTES, required=True, description="How many bytes come before the part; 0 starts again."),
                Param("size", schema=_BYTES, required=True, description="The size of the whole file."),
                Param("type", schema={"type": "string", "enum": [PDF_TYPE, *CONTENT_TYPES.values()]}, required=True,
                      description="The content type of the whole file."),
                Param("generation", schema=_GENERATION, required=True,
                      description="What the client chose for its file, at random: two files can have one upload id."),
                Param("takes", schema=_GENERATION, description="The generation of the stored bytes, when the client has compared "
                      "their checksum with its file. They are of ``generation`` from now on."),
                Param("Content-Length", "header", {"type": "integer", "minimum": 1}, required=True)),
        description="The size and the free space are checked before a byte is read.")),
    route("POST", ONE + "/finish", finish, outcome=Outcome.IDEMPOTENT, cost=Cost.RENDER, contract=Operation(
        "finishFileUpload", "Put the complete upload into the queue", _TAG,
        {200: ok(ProcessingItemUploaded, "The key was used: its item."),
         201: ok(ProcessingItemUploaded, "The item was created."),
         400: _refusal("A bad request, upload id or Idempotency-Key (VALIDATION_ERROR)."),
         409: _refusal(_NOT_THERE + " Or as for one upload: PROCESSING_ITEM_DELETED, PROCESSING_OBJECT_MISSING."),
         413: _refusal("The file is larger than the limit for its kind (PROCESSING_UPLOAD_TOO_LARGE)."),
         415: _refusal("The file is not of its declared kind."),
         422: _refusal("As for one upload: MALWARE_DETECTED, PROCESSING_PICTURE_UNREADABLE, PROCESSING_PICTURE_TOO_LARGE."),
         503: _refusal("As for one upload: MALWARE_SCAN_INCOMPLETE, PROCESSING_PICTURE_NOT_CHECKED."),
         507: _FULL},
        request=body(UploadFinishRequest),
        params=(Param("Idempotency-Key", "header", {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,128}$"}, required=True,
                      description="As for one upload: send it again when the answer was lost."),
                Param("PRKS-Folder-Id", "header", description="As for one upload: the Folder the new draft starts with."),
                Param("PRKS-Work-Id", "header", description="As for one upload: the Work that gets it as a further file.")))),
    route("DELETE", ONE, forget, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "forgetFileUpload", "Remove the parts of an upload", _TAG,
        {200: ok(UploadProgress, "Nothing of this generation is left, or with ``busy`` another request works on the upload, so the parts stay. Nobody "
                 "continues them, and they go by themselves after 24 hours."), 400: _BAD_ID},
        params=(Param("generation", schema=_GENERATION, required=True, description="The parts of another one stay."),))),
)
