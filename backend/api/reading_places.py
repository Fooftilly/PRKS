"""Reading place HTTP controller (#730): ``PUT /api/assets/:id/reading-place``.

``GET /api/works/:id`` answers the place, so the reader opens on it at once.
The domain module is imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from backend.api_contract.operation import Operation, body, error, ok
from backend.api_contract.reading_places import ReadingPlace, ReadingPlaceSaveRequest
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def save(req: Request) -> Response:
    from backend.domain.works import reading_places

    try:
        kept = reading_places.save(*req.actor, req.params["asset_id"], req.data.get("user_id"),
                                   req.data.get("page"), req.data.get("age_ms"))
    except reading_places.PlaceRefused as refused:
        return json_response(req, 400, {"error": str(refused)})
    except reading_places.OtherReader:
        return json_response(req, 409, {"error": "Another account read this page."})
    except reading_places.NoSuchPdf:
        return json_response(req, 404, {"error": "File not found"})
    return json_response(req, 200, kept)


ROUTES = (
    route("PUT", "/api/assets/{asset_id}/reading-place", save, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "saveReadingPlace", "Keep where the signed-in user stopped in a PDF, a recording or a source of pictures", "works",
        {200: ok(ReadingPlace, "The place that is kept now. It is another one when a newer place was saved before."),
         400: error("A page or an age that is no whole number, or out of range."),
         404: error("The Library has no such PDF, recording or picture."),
         409: error("Another account than the signed-in one read the page. Nothing is kept.")},
        request=body(ReadingPlaceSaveRequest),
        description="Every member of the Library may keep a place, also a reader. No route shows it to "
                    "another member; a backup of the Library holds it. A page can go out while its tab "
                    "closes, with no time to read the session, so it names its account. ``age_ms`` counts from the moment of "
                    "the request, so a client that sends a place again names the age it has then.")),
)
