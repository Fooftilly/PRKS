"""HTTP controller of the tours through a source of pictures (#2373). :mod:`backend.domain.works.picture_tours` has the rules."""

from __future__ import annotations

from typing import TYPE_CHECKING

from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.api_contract.pictures import PictureTours, TourConflict, TourDraft
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route

if TYPE_CHECKING:
    from collections.abc import Callable


def _answer(req: Request, work: "Callable[[], object]") -> Response:
    from backend.domain.works import picture_tours as tours
    from backend.domain.works import pictures

    try:
        return json_response(req, 200, work())
    except pictures.Invalid as refused:
        return json_response(req, 400, {"error": str(refused)})
    except pictures.NoSuchPictures:
        return json_response(req, 404, {"error": "The Library has no such source of pictures."})
    except tours.TooManyTours:
        return json_response(req, 409, {"error": f"A source has at most {tours.TOURS_MAX} tours, and {tours.SOURCE_MAX:,} characters in their steps.", "code": "TOO_MANY_TOURS"})
    except tours.TourChanged as changed:
        return json_response(req, 409, {"error": "The tour changed.", "code": "TOUR_CHANGED", **changed.now})


def put(req: Request) -> Response:
    from backend.domain.works import picture_tours as tours

    return _answer(req, lambda: tours.put(*req.actor, req.params["work_id"], req.params["tour_id"], req.data))


def delete(req: Request) -> Response:
    from backend.domain.works import picture_tours as tours

    try:
        revision = int(req.query_value("revision") or "")
    except ValueError:
        return json_response(req, 400, {"error": "revision must be a number."})
    return _answer(req, lambda: tours.delete(*req.actor, req.params["work_id"], req.params["tour_id"], revision))


_TOUR = "/api/works/{work_id}/tours/{tour_id}"
_NOT_FOUND = error("The Library has no such source of pictures.")
_NOW = ok(PictureTours, "The tours as they are now.")

ROUTES = (
    route("PUT", _TOUR, put, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putPictureTour", "Make a tour through a source of pictures, or change one", "works",
        {200: _NOW, 400: error("The id or a field is not valid, or a step shows a page of another source."), 404: _NOT_FOUND,
         409: error("Another write came first (`TOUR_CHANGED`), or the source has too many tours or too much text in them (`TOO_MANY_TOURS`). "
                    "Nothing is changed.", TourConflict)},
        request=body(TourDraft), description="The client makes the id of a tour: `PT-` and 32 hexadecimal digits.")),
    route("DELETE", _TOUR, delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deletePictureTour", "Delete a tour; deleting it again changes nothing", "works",
        {200: _NOW, 400: error("The revision is not a number."), 404: _NOT_FOUND,
         409: error("The tour was changed since that revision.", TourConflict)},
        params=(Param("revision", required=True, description="The revision that the client shows."),))),
)
