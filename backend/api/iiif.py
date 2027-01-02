"""HTTP controller of the sources whose pages stay on the server of a library (IIIF, #2373).

The browser asks PRKS for every picture, and PRKS asks the library: the page
policy (CSP) lets the browser load nothing from another host, and the library
does not learn who reads. Tiles are passed on and not stored. The small copy of
a page is kept in the derived cache, so a list of Works asks no library again.
:mod:`backend.api.pictures` serves the stored pictures, with the same answers.
"""

from __future__ import annotations

import base64
import io
import logging
import os
from typing import TYPE_CHECKING, Optional
from urllib.parse import quote

from backend.api.common import objects, typed_body
from backend.api.thumbnails import image_answer
from backend.api_contract.operation import ATTACHMENT, BINARY, Operation, Param, body, error, ok
from backend.api_contract.pictures import IiifHits, IiifRequest, IiifSource, PicturePages, PictureSize
from backend.domain.works import iiif_images, iiif_manifest
from backend.media import picture_cache, picture_tiles
from backend.media.derived_cache_publish import publish_derived_cache_bytes
from backend.media.derived_caches import prks_thumb_cache_stem
from backend.runtime.log_safety import safe_error_type
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Cost, Outcome, route

if TYPE_CHECKING:
    from backend.domain.works.iiif_sources import Page

LOGGER = logging.getLogger("prks.server")

_TYPES = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}
_MEDIA = tuple(_TYPES.values())
_REFUSALS = {
    "IIIF_NOT_AN_ADDRESS": (400, "Not the https address of a IIIF manifest."),
    "IIIF_NOT_A_MANIFEST": (422, "There is no IIIF manifest at this address."),
    "IIIF_COLLECTION": (422, "This address lists several sources. Open one of them."),
    "IIIF_NO_PAGES": (422, "The manifest has no pictures."),
    "IIIF_TOO_MANY_PAGES": (422, f"A source has at most {iiif_manifest.PAGES_MAX} pages."),
    "ENTITY_NOT_FOUND": (404, "Work not found"),
    "WORK_HAS_FILE": (409, "The Work has a file already."),
}


def _unavailable(req: Request) -> Response:
    return json_response(req, 502, {"error": "The library did not answer.", "code": "IIIF_UNAVAILABLE"})


def _not_found(req: Request) -> Response:
    return json_response(req, 404, {"error": "Picture not found"})


# -- the source -------------------------------------------------------------------------


def _preview(page: iiif_manifest.Page) -> Optional[str]:
    picture = iiif_images.Picture(page.image, page.version, page.width, page.height, page.small)
    try:
        found = iiif_images.small(picture, 0)
    except iiif_images.Unavailable:
        return None
    return f"data:{_TYPES[found.format]};base64,{base64.b64encode(found.data).decode('ascii')}"


def describe(req: Request) -> Response:
    from backend.domain.works import iiif_sources

    sent, refusal = typed_body(req, IiifRequest)
    if refusal is not None:
        return refusal
    try:
        url, source = iiif_sources.describe(sent["url"])
    except iiif_sources.Refused as refused:
        return _refused(req, refused.code)
    except iiif_images.Unavailable:
        LOGGER.info("works_iiif_source outcome=unavailable")
        return _unavailable(req)
    return json_response(req, 200, {
        "manifest_url": url, "fields": source.fields, "holder": source.holder, "shelfmark": source.shelfmark,
        "rights_url": source.rights_url, "rights_note": source.rights_note, "homepage": source.homepage,
        "page_count": len(source.pages), "left_out": source.left_out,
        "may_keep": any(iiif_manifest.may_keep(source.rights_url, page.rights) for page in source.pages),
        "may_search": bool(source.search), "picture": _preview(source.pages[0]),
    })


def _refused(req: Request, code: str) -> Response:
    status, message = _REFUSALS[code]
    return json_response(req, status, {"error": message, "code": code})


def _pages(req: Request, work_id: str) -> Response:
    from backend.domain.works import pictures

    return json_response(req, 200, {"pages": pictures.pages_of_work(*req.actor, work_id)})


def add(req: Request) -> Response:
    from backend.domain.works import iiif_sources, pictures

    sent, refusal = typed_body(req, IiifRequest)
    if refusal is not None:
        return refusal
    work_id = req.params["work_id"]
    try:
        iiif_sources.add(*req.actor, work_id, sent["url"])
    except iiif_sources.Refused as refused:
        return _refused(req, refused.code)
    except iiif_images.Unavailable:
        return _unavailable(req)
    cover = pictures.cover(*req.actor, work_id)
    if cover is not None and cover[1] is None:
        # Now, while the library answers: the cover then comes from the cache.
        small_page(req, cover[0], cover[2])
    return _pages(req, work_id)


def search(req: Request) -> Response:
    from backend.domain.works import iiif_sources

    try:
        found = iiif_sources.search(*req.actor, req.params["work_id"], req.query_value("q"))
    except iiif_images.Unavailable:
        return _unavailable(req)
    if found is None:
        return json_response(req, 404, {"error": "The Library has no such source with a search of its library."})
    return json_response(req, 200, found)


# -- the pictures -----------------------------------------------------------------------


def _page(req: Request) -> "Optional[Page]":
    from backend.domain.works import iiif_sources

    return iiif_sources.page(*req.actor, req.params["asset_id"])


def size(req: Request) -> Response:
    page = _page(req)
    if page is None:
        return _not_found(req)
    try:
        found = iiif_images.size(page.picture)
    except iiif_images.Unavailable:
        return _unavailable(req)
    return json_response(req, 200, {"width": found.width, "height": found.height, "tile": found.tile, "tile_height": found.tile_height,
                                    "scales": list(found.scales),
                                    "frames": 1, "place": "none", "has_copy": False})


def _number(text: str) -> int:
    return int(text) if text.isascii() and text.isdigit() and len(text) < 6 else -1


def tile(req: Request) -> Response:
    page = _page(req)
    if page is None:
        return _not_found(req)
    level, column, row = (_number(req.params[name]) for name in ("level", "column", "row"))
    try:
        found = iiif_images.tile(page.picture, level, column, row)
    except iiif_images.Unavailable:
        return _unavailable(req)
    return _not_found(req) if found is None else image_answer(found[0], _TYPES[found[1]])


def small(req: Request) -> Response:
    turn = _number(req.query_value("turn") or "0")
    if turn not in picture_tiles.TURNS:
        return json_response(req, 400, {"error": "turn must be 0, 90, 180 or 270."})
    return small_page(req, req.params["asset_id"], turn) or _not_found(req)


def small_page(req: Request, asset_id: str, turn: int) -> Optional[Response]:
    """The small copy of a page that stays at a library, from the cache or the library; None when neither has it."""
    from backend.domain.works import iiif_sources

    page = iiif_sources.page(*req.actor, asset_id)
    if page is None:
        return None
    cached = _cached(req, page, asset_id, turn)
    if cached is not None:
        return cached
    try:
        found = iiif_images.small(page.picture, turn)
    except iiif_images.Unavailable:
        return None
    if not found.original:
        try:
            publish_derived_cache_bytes(req.app.thumbs_dir, f"{_stem(page, asset_id, turn)}.{found.format}", found.data)
        except OSError as failed:
            LOGGER.warning("iiif_small_cache_failed error_type=%s", safe_error_type(failed))
    return image_answer(found.data, _TYPES[found.format])


def cover(req: Request, asset_id: str, turn: int) -> Optional[Response]:
    """The cached small copy of a page, else the address that fetches it; None for no such page.

    Only the route of that address waits for a place for outbound requests:
    the covers of files in PRKS never wait for a slow library.
    """
    from backend.domain.works import iiif_sources

    page = iiif_sources.page(*req.actor, asset_id)
    if page is None:
        return None
    return _cached(req, page, asset_id, turn) or Response(
        307, [("Location", f"/api/assets/{quote(asset_id, safe='')}/iiif-picture/small?turn={turn}")])


def _stem(page: Page, asset_id: str, turn: int) -> str:
    return prks_thumb_cache_stem(page.work_id, 1 + turn, asset_id, source=page.picture.address)


def _cached(req: Request, page: Page, asset_id: str, turn: int) -> Optional[Response]:
    for media_format in _TYPES:
        try:
            with open(os.path.join(req.app.thumbs_dir, f"{_stem(page, asset_id, turn)}.{media_format}"), "rb") as cached:
                return image_answer(cached.read(), _TYPES[media_format])
        except OSError:
            continue
    return None


def keep(req: Request) -> Response:
    """Store the picture of one page, when the terms of the library let anyone keep it."""
    from backend.domain.identity.authorization import Capability
    from backend.domain.objects import malware_scan
    from backend.domain.objects.lifecycle import ObjectMissing
    from backend.domain.processing import limits, uploads
    from backend.domain.works import iiif_sources

    asset_id = req.params["asset_id"]
    database, ctx = req.actor
    page = iiif_sources.page(database, ctx, asset_id, Capability.EDIT_LIBRARY)
    if page is None:
        return _not_found(req)
    if not page.may_keep:
        return json_response(req, 409, {"error": "The terms of the library do not let everyone keep a copy.",
                                        "code": "IIIF_NOT_FREE"})
    store = objects(req)
    try:
        found, media_format = iiif_images.whole(page.picture)
        stored = uploads.store(store, f"{asset_id}.{media_format}", io.BytesIO(found), len(found),
                               limits.max_bytes("picture"), media_format)
    except iiif_images.Unavailable:
        return _unavailable(req)
    except uploads.UploadRefused as refused:
        return json_response(req, 507 if refused.code == uploads.STORAGE_FULL else 422,
                             {"error": "PRKS cannot store this picture.", "code": refused.code})
    except malware_scan.MalwareRefused as refused:
        iiif_sources.release(database, ctx, refused.key)
        return json_response(req, refused.status, {"error": refused.message, "code": refused.code})
    kept = False
    try:
        if picture_cache.make_tiles(store, stored.key, req.app.thumbs_dir) != picture_tiles.OK:
            return json_response(req, 422, {"error": "PRKS cannot store this picture.", "code": "PROCESSING_PICTURE_UNREADABLE"})
        work_id = iiif_sources.keep(database, ctx, store, asset_id, stored, media_format)
        kept = True
    except (iiif_sources.NoSuchPage, ObjectMissing):
        return _not_found(req)
    finally:
        if not kept:
            iiif_sources.release(database, ctx, stored.key)
    return _pages(req, work_id)


_PICTURE = "/api/assets/{asset_id}/iiif-picture"
_WORK = "/api/works/{work_id}"
_NO_PICTURE = error("The Library has no such page that stays at a library.")
_NO_ANSWER = error("The library did not answer (`IIIF_UNAVAILABLE`).")
_IMAGE = {200: ok(BINARY, "The picture as the library sent it.", media_type=_MEDIA, headers=ATTACHMENT), 404: _NO_PICTURE}
_NO_MANIFEST = {
    400: error("No https address (`IIIF_NOT_AN_ADDRESS`)."),
    422: error("No manifest (`IIIF_NOT_A_MANIFEST`), a list of several (`IIIF_COLLECTION`), one without pictures "
               "(`IIIF_NO_PAGES`), or one with too many pages (`IIIF_TOO_MANY_PAGES`)."),
    502: _NO_ANSWER}

ROUTES = (
    route("POST", "/api/works/iiif-source", describe, outcome=Outcome.NO_EFFECT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "describeIiifSource", "What a library says about a manuscript, a map or a book (IIIF)", "works",
        {200: ok(IiifSource, "The record, the terms and the first page. Nothing was saved."), **_NO_MANIFEST},
        request=body(IiifRequest),
        description="Sends one request from the server to the library, and one for the picture. Needs the right to edit.")),
    route("PUT", _WORK + "/iiif-source", add, outcome=Outcome.IDEMPOTENT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "addIiifSource", "Give a Work without a file the pages of a IIIF manifest", "works",
        {200: ok(PicturePages, "The pages. The same manifest again changes nothing."), **_NO_MANIFEST,
         404: error("The Library has no such Work."), 409: error("The Work has a file already (`WORK_HAS_FILE`).")},
        request=body(IiifRequest),
        description="PRKS stores the list of the pages and none of the pictures.")),
    route("GET", _WORK + "/iiif-search", search, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "searchIiifSource", "Ask the library for words in its text of the pages", "works",
        {200: ok(IiifHits, "At most 200 places, in the order of the library."),
         404: error("No such Work, or its library has no search."), 502: _NO_ANSWER},
        params=(Param("q", schema={"type": "string"}, description="The words. The library sees them."),))),
    route("GET", _PICTURE, size, fetches=True, cost=Cost.FETCH, contract=Operation(
        "getIiifPictureSize", "The size of a page that stays at a library, and of its tiles", "works",
        {200: ok(PictureSize, "What a viewer needs to ask for tiles."), 404: _NO_PICTURE, 502: _NO_ANSWER})),
    route("GET", _PICTURE + "/small", small, fetches=True, cost=Cost.FETCH, contract=Operation(
        "getSmallIiifPicture", "A small copy of a whole page that stays at a library", "works",
        {**_IMAGE, 400: error("A turn that is not 0, 90, 180 or 270."),
         404: error("No such page, or the library does not send a small copy of it.")},
        params=(Param("turn", description="Degrees to the right."),))),
    route("GET", _PICTURE + "/{level}/{column}/{row}", tile, fetches=True, cost=Cost.FETCH, contract=Operation(
        "getIiifPictureTile", "One tile of a page that stays at a library", "works", {**_IMAGE, 502: _NO_ANSWER})),
    route("PUT", _PICTURE + "/file", keep, Body.NONE, outcome=Outcome.IDEMPOTENT, fetches=True, cost=Cost.PICTURE, contract=Operation(
        "keepIiifPicture", "Store the picture of one page in PRKS", "works",
        {200: ok(PicturePages, "The pages as they are now."), 404: _NO_PICTURE,
         409: error("The terms do not let everyone keep a copy (`IIIF_NOT_FREE`)."),
         422: error("The picture cannot be read, is too large, or the malware scanner refused it."),
         502: _NO_ANSWER, 503: error("Scanning is required and gave no clean verdict (`MALWARE_SCAN_INCOMPLETE`)."),
         507: error("The disk has too little free space (`STORAGE_FULL`).")},
        description="The page keeps its id, so everything that is marked and written on it stays.")),
)
