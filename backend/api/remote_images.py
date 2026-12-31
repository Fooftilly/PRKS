"""Saved remote images HTTP controller (#1351).

``GET /api/remote-images?url=<URL>`` serves the Library's saved copy
of a remote image its content names: a video File's thumbnail or a figure in
a note. A copy saved from an ``http`` URL is served; PRKS fetches only
``https``. The page loads every such image from here, never from the other
site (CSP ``img-src 'self'``).

On a miss an editor fetches the URL and saves the copy in one command, at
the epoch admission read (``backend.api.session``: an ``<img>`` sends none),
as the portrait route does. Only a request the PRKS page sent
(``Sec-Fetch-Site: same-origin``) saves: a GET from anywhere else changes
nothing. A miss fetches only for a request the browser marks as sent by the
PRKS page or the user (``same-origin`` or ``none``). A reader never writes
(§9.4): its miss, a ``none`` miss, and a fill a restore fenced, serve the
fetched bytes uncached. A URL the Library does not name, a miss PRKS never
fetches (not a public https URL), another sender's miss, and a fetch that
fails are ``404``. The commands are
``backend.domain.objects.remote_images``.

``PUT /api/note-images/{picture_id}`` saves a picture pasted into a note, under an
id the client makes, and answers the URL that names it in the note's Markdown; the ``GET`` above serves it. Its
bytes are decoded and written again in the restricted child, as a fetched
image is, so no metadata of the original (a place, a device) is kept.
"""

from __future__ import annotations

import logging
from typing import Any, Mapping, Optional

from backend.api.common import objects
from backend.api.persons import image_response
from backend.runtime.log_safety import safe_log_id
from backend.media.person_image import (
    PRKS_PORTRAIT_MAX_DIMENSION,
    PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES,
    PRKS_PORTRAIT_MAX_SOURCE_PIXELS,
    PortraitImage,
    fetch_and_prepare,
    transcode_bounded,
)
from backend.api_contract.note_images import NoteImage
from backend.api_contract.operation import (
    ATTACHMENT, BINARY, IF_NONE_MATCH, Header, Operation, Param, Reply, body, error, ok,
)
from backend.web.http import Request, Response, json_response, not_modified
from backend.web.routing import Body, Cost, Outcome, route
from backend.web.upload_body import TimedBody, UploadTimedOut, body_refused, single_header

LOGGER = logging.getLogger("prks.server")

PATH = "/api/remote-images"
PASTED_PATH = "/api/note-images/{picture_id}"
_PASTED_TYPES = ("image/webp", "image/jpeg", "image/png")
MAX_PASTED_BYTES = PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES


def _prepare(url: str) -> Any:
    from backend.domain.objects import remote_images
    from backend.domain.sources.registry import limit_of

    # ``fetch_and_prepare`` is looked up when called, so a test's patch of
    # this module's binding is the one used.
    return fetch_and_prepare(url, remote_images.MAX_EDGE, limit=limit_of(url))


def _unavailable(req: Request) -> Response:
    """The route's own 404 (JSON), so an ``<img>`` error is told apart from an unknown path."""
    return json_response(req, 404, {"error": "Image not available", "code": "IMAGE_NOT_AVAILABLE"})


def _saved(req: Request, copy: Mapping[str, Any]) -> Response:
    """A saved copy, validated by its hash: a 304 when the client holds those bytes."""
    etag = '"%s"' % copy["sha256"]
    if req.if_none_match(etag):
        return not_modified(etag, vary=False)
    return image_response(copy["body"], copy["subtype"], etag=etag)


def remote_image(req: Request) -> Response:
    from backend.domain.identity.authorization import AccessRefused, Refusal, record_refusal
    from backend.domain.objects import remote_images

    values = req.query.get("url") or []
    url = remote_images.normalize_url(values[0]) if len(values) == 1 else None
    if url is None:
        return _unavailable(req)
    database, ctx = req.actor
    store = objects(req)
    cached = remote_images.saved(database, ctx, store, url)
    if cached is not None:
        return _saved(req, cached)
    if not remote_images.fetchable(url):
        return _unavailable(req)
    if not req.page_or_user_fetch():
        # Only the PRKS page or the user may make PRKS fetch, even uncached.
        return _unavailable(req)
    if req.same_origin_fetch():
        try:
            fresh = remote_images.save(database, ctx, store, url, _prepare)
        except AccessRefused as exc:
            # A reader may not save, and a restore since admission fences the
            # save: either way a URL the Library names is served uncached.
            if exc.refusal not in (Refusal.FORBIDDEN, Refusal.LIBRARY_EPOCH_CHANGED):
                raise
            record_refusal(exc.refusal, ctx.user_id, ctx.library_id)
        else:
            if fresh is None:
                LOGGER.info("remote_image_unavailable request_id=%s", safe_log_id(req.request_id))
                return _unavailable(req)
            if "sha256" in fresh:
                return _saved(req, fresh)
            return image_response(fresh["body"], fresh["subtype"])
    prepared = _prepare(url) if remote_images.is_named(database, ctx, url) else None
    if prepared is None:
        LOGGER.info("remote_image_unavailable request_id=%s", safe_log_id(req.request_id))
        return _unavailable(req)
    return image_response(prepared.body, prepared.subtype)


def _refused(req: Request, status: int, code: str, message: str, event: Optional[str] = None) -> Response:
    if event is not None:
        body_refused(req, event)
    return json_response(req, status, {"error": message, "code": code})


def _whole_body(req: Request, length: int) -> Optional[bytes]:
    """The body, or None when it ends before ``length`` bytes."""
    timed, data = TimedBody(req.body, length), bytearray()
    while len(data) < length:
        chunk = timed.read(length - len(data))
        if not chunk:
            return None
        data.extend(chunk)
    return bytes(data)


def paste_image(req: Request) -> Response:
    from backend.domain.objects import pasted_pictures, remote_images

    picture_id = req.params["picture_id"]
    if not pasted_pictures.ID.fullmatch(picture_id):
        return _refused(req, 400, "invalid_request", "The id of a picture is 32 hexadecimal digits.")
    media_type = (single_header(req, "Content-Type") or "").split(";", 1)[0].strip().lower()
    if media_type not in _PASTED_TYPES:
        return _refused(req, 415, "unsupported_media_type", "Send the picture as WebP, JPEG or PNG.",
                        "unsupported_media_type")
    raw_length = single_header(req, "Content-Length")
    if req.headers.get_all("Transfer-Encoding") or raw_length is None:
        return _refused(req, 411, "NOTE_IMAGE_LENGTH_REQUIRED", "Send the picture with Content-Length.",
                        "length_required")
    if not raw_length.isascii() or not raw_length.isdigit() or len(raw_length) > 19:
        return _refused(req, 400, "invalid_request", "Invalid Content-Length.", "invalid_content_length")
    if int(raw_length) > MAX_PASTED_BYTES:
        return _refused(req, 413, "NOTE_IMAGE_TOO_LARGE", "The picture is too large.", "request_too_large")
    previous_timeout = req.body.gettimeout()
    try:
        raw = _whole_body(req, int(raw_length))
    except UploadTimedOut:
        return _refused(req, 408, "NOTE_IMAGE_TIMEOUT", "The picture did not arrive in time.")
    finally:
        req.body.settimeout(previous_timeout)
    if raw is None:
        return _refused(req, 400, "NOTE_IMAGE_INCOMPLETE", "The picture did not arrive whole.")
    encoded = transcode_bounded(raw, media_type, PRKS_PORTRAIT_MAX_DIMENSION)
    if encoded is None:
        return _refused(req, 422, "NOTE_IMAGE_UNREADABLE", "The picture cannot be read.")
    database, ctx = req.actor
    url = remote_images.save_pasted(database, ctx, objects(req), picture_id, PortraitImage(*encoded))
    return json_response(req, 200, {"url": url})


ROUTES = (
    route("PUT", PASTED_PATH, paste_image, Body.STREAM, outcome=Outcome.IDEMPOTENT, cost=Cost.PICTURE,
          contract=Operation(
        "saveNoteImage", "Save a picture pasted into a note", "remote-images",
        {200: ok(NoteImage, "Saved, now or by an earlier request with this id."),
         400: error("A bad id or Content-Length (invalid_request), or a body shorter than it (NOTE_IMAGE_INCOMPLETE)."),
         408: error("The body stalled for 30 seconds, or did not arrive within 60 seconds plus its length at "
                    "256 KiB/s (NOTE_IMAGE_TIMEOUT)."),
         411: error("No Content-Length (NOTE_IMAGE_LENGTH_REQUIRED)."),
         413: error(f"Larger than {MAX_PASTED_BYTES} bytes (NOTE_IMAGE_TOO_LARGE)."),
         415: error("Not sent as WebP, JPEG or PNG (unsupported_media_type)."),
         422: error(f"Not a still picture of at most {PRKS_PORTRAIT_MAX_SOURCE_PIXELS} pixels and "
                    f"{PRKS_PORTRAIT_MAX_DIMENSION} on a side (NOTE_IMAGE_UNREADABLE).")},
        request=body(BINARY, media_type=_PASTED_TYPES[0],
                     alternatives=tuple((kind, BINARY) for kind in _PASTED_TYPES[1:])),
        params=(Param("Content-Length", "header", {"type": "integer", "minimum": 1}, required=True),),
        description="The body is the picture. It is written again as WebP or JPEG without its metadata. While no "
                    "content of the Library names the URL, the picture is kept for 30 days.")),
    route("GET", PATH, remote_image, fetches=True, contract=Operation(
        "getRemoteImage", "The Library's saved copy of a remote image it names", "remote-images",
        {200: ok(BINARY, "The image.", media_type=("image/jpeg", "image/webp"),
                 headers={**ATTACHMENT, "ETag": Header("The saved copy's SHA-256, when saved.")}),
         304: Reply("The client holds the saved copy's bytes.", headers={"ETag": Header("Its SHA-256.")}),
         404: error("A URL the Library does not name, a miss that is not a public https URL, a miss from "
                    "another sender, or a failed fetch (IMAGE_NOT_AVAILABLE).")},
        params=(Param("url", required=True, description="The image's URL as the Library names it: https, or http "
                      "for a copy saved from one."),
                IF_NONE_MATCH),
        description="A miss fetches only for a request from the PRKS page or the user (`Sec-Fetch-Site: "
                    "same-origin` or `none`); any other miss is a 404 and fetches nothing. An editor's same-origin "
                    "request saves the copy; a reader's request and the user's own navigation are served it "
                    "uncached.")),
)
