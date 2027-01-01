"""HTTP controller of the sources that are made of pictures (#2371): their pages, what is
marked and written on them, and the copies for the screen.

``GET /api/works/:id`` answers the pages with the Work, and ``/api/assets/:id/content`` sends the original. A copy
is made in a restricted child (``backend.media.picture_tiles``). The domain module is imported when a route runs.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, BinaryIO, Optional

from backend.api.common import objects
from backend.api.pdfs import file_answer
from backend.api.thumbnails import image_answer
from backend.api_contract.operation import ATTACHMENT, BINARY, Operation, Param, body, error, ok
from backend.api_contract.pictures import (
    MapPlaces,
    PageAnswer,
    PageTranscriptions,
    PicturePages,
    PicturePagesConflict,
    PicturePagesRequest,
    PictureSize,
    RegionConflict,
    RegionDraft,
    SamePlace,
    TranscriptionConflict,
    TranscriptionDraft,
)
from backend.media import picture_cache, picture_tiles
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Cost, Outcome, route

if TYPE_CHECKING:
    from collections.abc import Callable

JPEG = "image/jpeg"


def _shown(req: Request, answer: "Callable[[BinaryIO], Optional[Response]]") -> Response:
    """What ``answer`` makes of the tile file of the picture; 404 when there is no such picture or part."""
    from backend.domain.works import pictures

    missing = json_response(req, 404, {"error": "Picture not found"})
    name = pictures.stored_name(*req.actor, req.params["asset_id"])
    if name is None:
        return missing
    tiles = picture_cache.open_tiles(objects(req), StorageKey(NAMESPACE_ASSET_OBJECTS, name), req.app.thumbs_dir)
    if tiles is None:
        return json_response(req, 503, {"error": "PRKS cannot show this picture now."})
    try:
        found = answer(tiles) or missing
    except BaseException:
        tiles.close()
        raise
    if found.cleanup is None:
        tiles.close()
    return found


def size(req: Request) -> Response:
    def answer(tiles: BinaryIO) -> Response:
        index = picture_tiles.read_index(tiles)
        return json_response(req, 200, {"width": index.width, "height": index.height, "tile": picture_tiles.TILE,
                                        "tile_height": picture_tiles.TILE, "scales": [1 << level for level in range(len(index.levels))], "frames": index.frames,
                                        "place": index.place, "has_copy": index.copy > 0})

    return _shown(req, answer)


def _number(text: str, digits: int = 5) -> int:
    return int(text) if text.isascii() and text.isdigit() and len(text) <= digits else -1


def tile(req: Request) -> Response:
    level, column, row = (_number(req.params[name]) for name in ("level", "column", "row"))

    def answer(tiles: BinaryIO) -> Optional[Response]:
        found = picture_tiles.tile(tiles, level, column, row)
        return None if found is None else image_answer(found, JPEG)

    return _shown(req, answer)


def small(req: Request) -> Response:
    turn = _number(req.query_value("turn") or "0")
    if turn not in picture_tiles.TURNS:
        return json_response(req, 400, {"error": "turn must be 0, 90, 180 or 270."})
    return _shown(req, lambda tiles: image_answer(picture_tiles.small(tiles, turn), JPEG))


def copy(req: Request) -> Response:
    def answer(tiles: BinaryIO) -> Optional[Response]:
        length = picture_tiles.seek_copy(tiles)
        return file_answer(tiles, length, JPEG, "picture.jpeg") if length else None

    return _shown(req, answer)


def arrange(req: Request) -> Response:
    from backend.domain.works import pictures

    try:
        return json_response(req, 200, {"pages": pictures.arrange(
            *req.actor, req.params["work_id"], req.data.get("base"), req.data.get("pages"))})
    except pictures.Invalid as refused:
        return json_response(req, 400, {"error": str(refused)})
    except pictures.NoSuchPictures:
        return json_response(req, 404, {"error": "The Library has no such source of pictures."})
    except pictures.PagesChanged as changed:
        return json_response(req, 409, {"error": "The pages changed.", "code": "PAGES_CHANGED", "pages": changed.now})


def _answer(req: Request, work: "Callable[[], object]") -> Response:
    """The answer of a region or transcription command; ``work`` gives the body of a success."""
    from backend.domain.works import map_places
    from backend.domain.works import picture_regions as regions

    try:
        return json_response(req, 200, work())
    except map_places.NoSuchPlace:
        return json_response(req, 404, {"error": "Place not found"})
    except map_places.NoSuchTarget:
        return json_response(req, 404, {"error": "The Library has no such record."})
    except map_places.TooManyLinks:
        return json_response(req, 409, {
            "error": f"A place has at most {map_places.LINKS_MAX} links.", "code": "TOO_MANY_LINKS"})
    except regions.Invalid as refused:
        return json_response(req, 400, {"error": str(refused)})
    except regions.NoSuchPictures:
        return json_response(req, 404, {"error": "Picture not found"})
    except regions.TooManyRegions:
        return json_response(req, 409, {
            "error": f"A picture has at most {regions.REGIONS_MAX} regions.", "code": "TOO_MANY_REGIONS"})
    except regions.TooMuchText:
        return json_response(req, 409, {
            "error": f"The names and comments on the pages of one file have at most {regions.MARKS_CHARS:,} characters.",
            "code": "TOO_MUCH_REGION_TEXT"})
    except regions.RegionChanged as changed:
        return json_response(req, 409, {"error": "The region changed.", "code": "REGION_CHANGED", "pages": changed.pages})
    except regions.TextChanged as changed:
        return json_response(req, 409, {"error": "The transcription changed.", "code": "TRANSCRIPTION_CHANGED",
                                        **changed.now, "pages": changed.pages})


def put_region(req: Request) -> Response:
    from backend.domain.works import picture_regions as regions

    return _answer(req, lambda: {"pages": regions.put_region(
        *req.actor, req.params["asset_id"], req.params["region_id"], req.data)})


def delete_region(req: Request) -> Response:
    from backend.domain.works import picture_regions as regions

    try:
        revision = int(req.query_value("revision") or "")
    except ValueError:
        return json_response(req, 400, {"error": "revision must be a number."})
    return _answer(req, lambda: {"pages": regions.delete_region(
        *req.actor, req.params["asset_id"], req.params["region_id"], revision)})


def write_transcription(req: Request) -> Response:
    from backend.domain.works import picture_regions as regions

    return _answer(req, lambda: {"pages": regions.write_text(
        *req.actor, req.params["asset_id"], req.data.get("text"), req.data.get("revision"))})


def read_transcriptions(req: Request) -> Response:
    from backend.domain.works import picture_regions as regions

    return _answer(req, lambda: {"transcriptions": regions.texts(
        *req.actor, req.params["work_id"], [one for one in (req.query_value("pages") or "").split(",") if one])})


def add_place_link(req: Request) -> Response:
    from backend.domain.works import map_places

    kind = req.params["kind"]
    if kind not in map_places.KINDS:
        return json_response(req, 400, {"error": "A place leads to a work, a person, a concept or a project."})
    return _answer(req, lambda: {"pages": map_places.add_link(
        *req.actor, req.params["asset_id"], req.params["region_id"], kind, req.params["target_id"])})


def remove_place_link(req: Request) -> Response:
    from backend.domain.works import map_places

    kind = req.params["kind"]
    if kind not in map_places.KINDS:
        return json_response(req, 400, {"error": "A place leads to a work, a person, a concept or a project."})
    return _answer(req, lambda: {"pages": map_places.remove_link(
        *req.actor, req.params["asset_id"], req.params["region_id"], kind, req.params["target_id"])})


def same_place(req: Request) -> Response:
    from backend.domain.works import map_places

    other = req.data.get("region_id", False)
    if other is not None and not isinstance(other, str):
        return json_response(req, 400, {"error": "region_id must be the id of a place, or null."})
    return _answer(req, lambda: {"pages": map_places.join(*req.actor, req.params["asset_id"], req.params["region_id"], other)})


def find_places(req: Request) -> Response:
    from backend.domain.works import map_places

    kind, target_id = req.query_value("kind"), req.query_value("id")
    most = _number(req.query_value("limit") or str(map_places.LISTED_MAX))
    if not 0 < most <= map_places.LISTED_MAX:
        return json_response(req, 400, {"error": f"limit must be a number from 1 to {map_places.LISTED_MAX}."})
    after = _number(req.query_value("offset") or "0", digits=9)
    if after < 0:
        return json_response(req, 400, {"error": "offset must be a number from 0."})
    if not kind:
        return json_response(req, 200, map_places.listed(*req.actor, None, most, after))
    if kind not in map_places.LISTED_KINDS or not target_id:
        return json_response(req, 400, {"error": "kind must be work, person, concept, project or place, with the id of one."})
    return json_response(req, 200, map_places.listed(*req.actor, (kind, target_id), most, after))


_PICTURE = "/api/assets/{asset_id}/picture"
_REGION = "/api/assets/{asset_id}/regions/{region_id}"
_PLACE_LINK = _REGION + "/links/{kind}/{target_id}"
_NOT_FOUND = error("The Library has no such picture.")
_LINK_ANSWERS = {
    200: ok(PageAnswer, "The pages of this map as they are now."), 400: error("The kind or the id is not valid."),
    404: error("The picture has no such place, or the Library no such record."),
    409: error("The place has too many links (`TOO_MANY_LINKS`). Nothing is changed.", RegionConflict)}
_UNAVAILABLE = error("The server cannot decode pictures now.")
_JPEG = {200: ok(BINARY, "A JPEG.", media_type=JPEG, headers=ATTACHMENT), 404: _NOT_FOUND, 503: _UNAVAILABLE}

ROUTES = (
    route("GET", _PICTURE, size, cost=Cost.RENDER, contract=Operation(
        "getPictureSize", "The size of a picture and of its tiles", "works",
        {200: ok(PictureSize, "What a viewer needs to ask for tiles."), 404: _NOT_FOUND, 503: _UNAVAILABLE})),
    route("GET", _PICTURE + "/small", small, cost=Cost.RENDER, contract=Operation(
        "getSmallPicture", "A small copy of a whole picture", "works",
        {**_JPEG, 400: error("A turn that is not 0, 90, 180 or 270.")},
        params=(Param("turn", description="Degrees to the right."),))),
    route("GET", _PICTURE + "/copy", copy, cost=Cost.RENDER, contract=Operation(
        "getPictureCopy", "A copy of a picture without the place where it was taken", "works",
        {**_JPEG, 404: error("The Library has no such picture, or the picture does not hold a place.")},
        description="A JPEG of the full size. It has none of the other data of the camera either.")),
    route("GET", _PICTURE + "/{level}/{column}/{row}", tile, cost=Cost.RENDER, contract=Operation(
        "getPictureTile", "One tile of a picture", "works", _JPEG)),
    route("PUT", "/api/works/{work_id}/pages", arrange, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "arrangePicturePages", "Order, turn and delete the pages of a source of pictures", "works",
        {200: ok(PicturePages, "The pages as they are now."), 400: error("No pages, or pages that ``base`` does not have."),
         404: error("The Library has no such source of pictures."),
         409: error("The pages are not ``base`` any more. Nothing is changed.", PicturePagesConflict)},
        request=body(PicturePagesRequest),
        description="New pages come through Files for Processing: import the item with ``work_id``.")),
    route("PUT", _REGION, put_region, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putPictureRegion", "Mark a region of a picture, or change one", "works",
        {200: ok(PageAnswer, "The pages as they are now."), 400: error("The id or a field is not valid."), 404: _NOT_FOUND,
         409: error("Another write came first (`REGION_CHANGED`), or the picture has too many regions "
                    "(`TOO_MANY_REGIONS`), or the file too much text in them (`TOO_MUCH_REGION_TEXT`). Nothing is changed.", RegionConflict)},
        request=body(RegionDraft), description="The client makes the id of a region: `RG-` and 32 hexadecimal digits.")),
    route("DELETE", _REGION, delete_region, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deletePictureRegion", "Delete a region of a picture; deleting it again changes nothing", "works",
        {200: ok(PageAnswer, "The pages as they are now."), 400: error("The revision is not a number."), 404: _NOT_FOUND,
         409: error("The region was changed since that revision.", RegionConflict)},
        params=(Param("revision", required=True, description="The revision that the client shows."),))),
    route("PUT", _PLACE_LINK, add_place_link, Body.NONE, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "addPlaceLink", "Let a place on a map lead to a file, a person, a concept or a project", "works", _LINK_ANSWERS)),
    route("DELETE", _PLACE_LINK, remove_place_link, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "removePlaceLink", "Take a link from a place on a map; removing it again changes nothing", "works", _LINK_ANSWERS)),
    route("PUT", _REGION + "/same", same_place, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putSamePlace", "Say that two places on maps are the same one, or that a place is no other", "works", _LINK_ANSWERS,
        request=body(SamePlace), description="Places that are the same have the links of all of them.")),
    route("GET", "/api/map-places", find_places, contract=Operation(
        "listMapPlaces", "The places on maps, those that lead to one record, or the same place on other maps", "works",
        {200: ok(MapPlaces, "The places."), 400: error("An unknown kind, no id, or a limit or an offset that is not possible.")},
        params=(Param("kind", description="``work``, ``person``, ``concept``, ``project`` or ``place``. Without it: every place by name."),
                Param("id", description="The record, or the region of the place, with ``kind``."),
                Param("limit", description="The most places to answer; 2000 without it, and never more."),
                Param("offset", description="How many places to leave out at the start; none without it.")))),
    route("PUT", "/api/assets/{asset_id}/transcription", write_transcription, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putPictureTranscription", "Keep the text that a user typed from a picture", "works",
        {200: ok(PageAnswer, "The pages as they are now."), 400: error("The text or the revision is not valid."), 404: _NOT_FOUND,
         409: error("Another text came first. Nothing is changed.", TranscriptionConflict)},
        request=body(TranscriptionDraft))),
    route("GET", "/api/works/{work_id}/transcriptions", read_transcriptions, contract=Operation(
        "listPictureTranscriptions", "The texts that users typed from the pages of a source of pictures", "works",
        {200: ok(PageTranscriptions, "The texts."), 400: error("No pages, or too many."), 404: error("The Library has no such Work.")},
        params=(Param("pages", required=True, description="The Asset ids of at most 100 pages, with commas."),))),
)
