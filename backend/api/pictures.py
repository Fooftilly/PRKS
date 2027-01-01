"""HTTP controller of the sources that are made of pictures (#2371): their pages, and the copies for the screen.

``GET /api/works/:id`` answers the pages with the Work, and ``/api/assets/:id/content`` sends the original. A copy
is made in a restricted child (``backend.media.picture_tiles``). The domain module is imported when a route runs.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, BinaryIO, Optional

from backend.api.common import objects
from backend.api.thumbnails import image_answer
from backend.api_contract.operation import ATTACHMENT, BINARY, Operation, Param, body, error, ok
from backend.api_contract.pictures import PicturePages, PicturePagesConflict, PicturePagesRequest, PictureSize
from backend.media import picture_cache, picture_tiles
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, Outcome, route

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
    with tiles:
        return answer(tiles) or missing


def size(req: Request) -> Response:
    def answer(tiles: BinaryIO) -> Response:
        index = picture_tiles.read_index(tiles)
        return json_response(req, 200, {"width": index.width, "height": index.height, "tile": picture_tiles.TILE,
                                        "levels": len(index.levels), "frames": index.frames})

    return _shown(req, answer)


def _number(text: str) -> int:
    return int(text) if text.isascii() and text.isdigit() and len(text) < 6 else -1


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


_PICTURE = "/api/assets/{asset_id}/picture"
_NOT_FOUND = error("The Library has no such picture.")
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
    route("GET", _PICTURE + "/{level}/{column}/{row}", tile, cost=Cost.RENDER, contract=Operation(
        "getPictureTile", "One tile of a picture", "works", _JPEG)),
    route("PUT", "/api/works/{work_id}/pages", arrange, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "arrangePicturePages", "Order, turn and delete the pages of a source of pictures", "works",
        {200: ok(PicturePages, "The pages as they are now."), 400: error("No pages, or pages that ``base`` does not have."),
         404: error("The Library has no such source of pictures."),
         409: error("The pages are not ``base`` any more. Nothing is changed.", PicturePagesConflict)},
        request=body(PicturePagesRequest),
        description="New pages come through Files for Processing: import the item with ``work_id``.")),
)
