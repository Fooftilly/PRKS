"""Stored Asset bytes: ``GET``/``HEAD /api/assets/<asset id>/content`` (#1427).

The PDF viewer reads a Work's managed PDF with ``Range`` requests (required
for HTTP/1.1 WASM PDF engines) and the player of a recording jumps with them, so
:func:`file_response` answers ``206`` for
one satisfiable range, ``416`` for an unsatisfiable one and ``200`` for the
whole file; the Processing queue's preview uses it too.

The Asset id is the identity: the route finds the storage key the acting
Library's Asset names (an id from another Library reads as missing) and
streams the bytes from the Library's ``StorageBackend``. The URL a Work
reports carries ``?v=<sha256 head>`` so it changes with the bytes
(``backend/domain/objects/content_url.py``).

``GET /api/works/<work id>/pdf-copy`` and ``/pdf-original`` are the files a
user takes away (#2247): a copy that carries the Work's details, and the
bytes as they were uploaded. ``/pdf-details`` says what the copy would carry.
"""

from __future__ import annotations

import io
import logging
import os
import re
import tempfile
from typing import BinaryIO, Optional

from backend.api_contract.operation import ATTACHMENT, BINARY, PDF, Header, Operation, Param, Reply, error, ok, plain
from backend.api_contract.works import PdfDetails
from backend.domain.objects.media_files import CONTENT_TYPES, OTHERS, PICTURES
from backend.web.byte_range import parse_byte_range
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    InvalidStorageKey,
    ObjectNotFound,
    StorageBackend,
    StorageKey,
    StorageObjectError,
)
from backend.web.http import Request, Response, Write, attachment, error_response, json_response
from backend.web.routing import Cost, route

LOGGER = logging.getLogger("prks.server")

CHUNK_BYTES = 65536
_FILE = (("Content-Type", "application/pdf"), ("Accept-Ranges", "bytes"), attachment("document.pdf"))


def _safe_name(name: str, media_format: str) -> str:
    """A file is saved under the name it came with, less what no file system or header takes, and its true ending.
    PRKS does not know the format of any other file, so that one keeps the ending it has."""
    stem, ending = os.path.splitext(name)
    if not re.fullmatch(r"\.\w{1,10}", ending, re.ASCII):
        stem, ending = name, ""
    stem = re.sub(r"[^\w .()-]+", "_", stem).strip(" .")[:120]
    if media_format in OTHERS:
        return (stem or "file") + ending
    return f"{stem or 'picture'}.{media_format}"


def _file_headers(media_format: Optional[str], name: str) -> tuple[tuple[str, str], ...]:
    if media_format is None:
        return (*_FILE[:2], attachment(_safe_name(name, "pdf"))) if name else _FILE
    return (("Content-Type", CONTENT_TYPES[media_format]), ("Accept-Ranges", "bytes"),
            attachment(_safe_name(name, media_format) if name or media_format in PICTURES else f"recording.{media_format}"))


def _skip_to(stream: BinaryIO, offset: int) -> None:
    """Position a read stream at ``offset``: seek when it can, else read and discard."""
    if stream.seekable():
        stream.seek(offset)
        return
    while offset > 0:
        chunk = stream.read(min(CHUNK_BYTES, offset))
        if not chunk:
            return
        offset -= len(chunk)


def _send(stream: BinaryIO, length: int, write: Write) -> None:
    while length > 0:
        chunk = stream.read(min(CHUNK_BYTES, length))
        if not chunk:
            return
        write(chunk)
        length -= len(chunk)


def file_response(req: Request, file_size: int, stream: BinaryIO, media_format: Optional[str] = None,
                  name: str = "") -> Response:
    """``file_size`` bytes of a PDF, or of a sound file or picture of ``media_format``, read from ``stream`` (positioned at 0), with ``Range`` support.

    The response owns ``stream`` and closes it once sent.
    """
    # Repeated field lines are one comma-separated list (RFC 9110 §5.3).
    answer = parse_byte_range(", ".join(req.headers.get_all("Range")) or None, file_size)
    fields = req.log_fields()
    file_headers = _file_headers(media_format, name)
    if answer.status == 416:
        stream.close()
        return Response(416, [("Content-Range", f"bytes */{file_size}")])
    if answer.status == 206:
        start, length = answer.start, answer.end - answer.start + 1
        LOGGER.debug(
            "file_stream mode=partial method=%s route=%s start=%s end=%s file_size=%s request_id=%s",
            fields["method"], fields["route"], answer.start, answer.end, file_size, fields["request_id"],
        )
        headers = [*file_headers, ("Content-Length", str(length)),
                   ("Content-Range", f"bytes {answer.start}-{answer.end}/{file_size}")]
        status = 206
    else:
        start, length = 0, file_size
        LOGGER.debug(
            "file_stream mode=full method=%s route=%s file_size=%s request_id=%s",
            fields["method"], fields["route"], file_size, fields["request_id"],
        )
        headers = [*file_headers, ("Content-Length", str(file_size))]
        status = 200

    def send(write: Write) -> None:
        if start:
            _skip_to(stream, start)
        _send(stream, length, write)

    return Response(status, headers, stream=send, cleanup=stream.close)


def _open_object(store: StorageBackend, key: StorageKey) -> tuple[BinaryIO, int]:
    """The object's stream and byte size; the caller closes the stream."""
    stream = store.open_read(key)
    try:
        if stream.seekable():
            return stream, _object_size(stream)
        info = store.stat(key)
        if info is None:
            raise ObjectNotFound("key does not exist")
        return stream, info.size
    except (StorageObjectError, OSError):
        stream.close()
        raise


def _object_size(stream: BinaryIO) -> int:
    """The byte size of an open object stream, read from the stream itself."""
    end = stream.seek(0, io.SEEK_END)
    stream.seek(0)
    return end


def asset_content(req: Request) -> Response:
    """``GET``/``HEAD /api/assets/<asset id>/content``: a managed Asset's bytes in the acting Library.

    A ``?v=`` that no longer names the Asset's bytes is 404: a viewer or a
    cache holding an earlier version never receives newer bytes (or ranges
    of them) under the older URL.
    """
    from backend.api.common import objects
    from backend.domain.works import work_commands

    versions = req.query.get("v") or [None]
    if len(versions) > 1:
        return error_response(404, "File not found")
    locator, media_format, name = work_commands.asset_file(*req.actor, req.params["asset_id"], versions[0]) or (None, None, "")
    try:
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, locator) if locator else None
    except InvalidStorageKey:
        key = None
    if key is None:
        return error_response(404, "File not found")
    try:
        stream, file_size = _open_object(objects(req), key)
    except (StorageObjectError, OSError):
        return error_response(404, "File not found")
    return file_response(req, file_size, stream, media_format, name)


def file_answer(stream: BinaryIO, file_size: int, mime: str, name: str) -> Response:
    """The next ``file_size`` bytes of ``stream`` as a download. The response owns ``stream`` and closes it once sent."""
    headers = [("Content-Type", mime), attachment(name), ("Content-Length", str(file_size))]
    return Response(200, headers, stream=lambda write: _send(stream, file_size, write), cleanup=stream.close)


def _no_pdf(req: Request) -> Response:
    return json_response(req, 404, {"error": "Work not found, or it has no stored PDF"})


_COPY_REFUSALS = {
    "signed": "This PDF is signed. A changed copy would lose the signature.",
    "protected": "This PDF is protected, so PRKS cannot write its details into a copy.",
    "unreadable": "PRKS cannot read this file, so it cannot write details into a copy.",
}


def pdf_copy(req: Request) -> Response:
    """``GET /api/works/<id>/pdf-copy``: a copy of the stored PDF that carries the Work's details."""
    from backend.api.common import objects
    from backend.domain.works import pdf_copy as copies
    from backend.pdf.pdf_details import DetailsRefused

    with_tags = req.query.get("tags") == ["include"]
    # The open file outlives its directory and is gone once the answer is sent.
    with tempfile.TemporaryDirectory(prefix="prks-pdf-copy-") as directory:
        try:
            path, name = copies.write_copy(
                *req.actor, objects(req), req.params["work_id"], with_tags=with_tags, directory=directory)
        except copies.NotFound:
            return _no_pdf(req)
        except DetailsRefused as refused:
            return json_response(req, 409, {
                "error": _COPY_REFUSALS[refused.reason], "code": f"PDF_COPY_{refused.reason.upper()}"})
        stream = open(path, "rb")
    return file_answer(stream, os.fstat(stream.fileno()).st_size, PDF, name)


def pdf_details(req: Request) -> Response:
    """``GET /api/works/<id>/pdf-details``: what a copy made now would say, before it is made."""
    from backend.domain.works import pdf_copy as copies

    try:
        said = copies.details(*req.actor, req.params["work_id"])
    except copies.NotFound:
        return _no_pdf(req)
    return json_response(req, 200, {
        "title": said.title, "authors": said.creators, "abstract": said.description, "tags": said.subjects,
        "date": said.date, "journal": said.publication, "volume": said.volume, "issue": said.number,
        "pages": said.pages, "publisher": said.publisher, "doi": said.doi})


def pdf_original(req: Request) -> Response:
    """``GET /api/works/<id>/pdf-original``: the PDF as it was uploaded."""
    from backend.api.common import objects
    from backend.domain.works import pdf_copy as copies

    try:
        key, name = copies.original(*req.actor, req.params["work_id"])
        stream, file_size = _open_object(objects(req), key)
    except (copies.NotFound, StorageObjectError, OSError):
        return _no_pdf(req)
    return file_answer(stream, file_size, PDF, name)


_LENGTH = Header("The bytes in this answer.", {"type": "integer", "minimum": 0}, required=True)
_ACCEPT_RANGES = Header("Always `bytes`.", {"type": "string", "enum": ["bytes"]}, required=True)


def range_replies(media_type: str | tuple[str, ...]) -> dict[int, Reply]:
    """The answers of :func:`file_response`."""
    return {
        200: ok(BINARY, "The whole file.", media_type=media_type, headers={
            "Accept-Ranges": _ACCEPT_RANGES, **ATTACHMENT, "Content-Length": _LENGTH}),
        206: ok(BINARY, "The requested range.", media_type=media_type, headers={
            "Accept-Ranges": _ACCEPT_RANGES, **ATTACHMENT, "Content-Length": _LENGTH,
            "Content-Range": Header("The range sent, as `bytes <first>-<last>/<size>`.", required=True)}),
        416: Reply("The range is outside the file.", headers={
            "Content-Range": Header("The file size, as `bytes */<size>`.", required=True)}),
    }


#: Shared by every route that streams a PDF through :func:`file_response`.
PDF_RANGE_REPLIES = range_replies(PDF)
MEDIA_TYPES = tuple(CONTENT_TYPES.values())
RANGE = Param("Range", "header", description=(
    "One byte range: `bytes=<first>-[<last>]`, or `bytes=-<suffix length>` for the last bytes."))

VERSION = Param("v", description=(
    "The content version that the Work names: the first 16 hex digits of the bytes' SHA-256. "
    "A version that no longer names the Asset's bytes is 404."))

_PDF = Operation(
    "getAssetContent", "A stored Asset's bytes in this Library, with Range support", "works",
    {**range_replies((PDF, *MEDIA_TYPES)), 404: plain(
        "No stored Asset of this Library by that id, or `v` no longer names its bytes.")},
    params=(RANGE, VERSION))

_DOWNLOAD = ok(BINARY, "The file.", media_type=PDF, headers={**ATTACHMENT, "Content-Length": _LENGTH})
_NO_PDF = error("No such Work, or it has no stored PDF.")

ROUTES = (
    route("GET", "/api/assets/{asset_id}/content", asset_content, contract=_PDF),
    route("HEAD", "/api/assets/{asset_id}/content", asset_content, contract=_PDF.head()),
    route("GET", "/api/works/{work_id}/pdf-copy", pdf_copy, cost=Cost.RENDER, contract=Operation(
        "downloadPdfCopy", "A copy of a Work's PDF that carries the Work's details", "works",
        {200: _DOWNLOAD, 404: _NO_PDF,
         409: error("The file is signed, protected or not readable, so no copy was made "
                    "(PDF_COPY_SIGNED, PDF_COPY_PROTECTED, PDF_COPY_UNREADABLE).")},
        params=(Param("tags", schema={"type": "string", "enum": ["include"]},
                      description="`include` writes the Tags too. Without it the copy never names them."),),
        description="The title, authors, abstract and tags go into the document information and the XMP packet; the "
                    "date, journal, volume, issue, pages, DOI and publisher only into the XMP packet, because the "
                    "document information has no field for them. The stored files do not change.")),
    route("GET", "/api/works/{work_id}/pdf-details", pdf_details, contract=Operation(
        "getPdfDetails", "The details that a copy of a Work's PDF would carry", "works",
        {200: ok(PdfDetails, "The details, as they are written. An empty value is not written."), 404: _NO_PDF})),
    route("GET", "/api/works/{work_id}/pdf-original", pdf_original, contract=Operation(
        "downloadPdfOriginal", "A Work's PDF as it was uploaded", "works",
        {200: _DOWNLOAD, 404: _NO_PDF})),
)
