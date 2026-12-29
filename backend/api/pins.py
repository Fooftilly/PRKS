"""Pinned places HTTP controller (#2388): ``GET`` and ``PUT /api/pins``.

The domain module is imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from backend.api_contract.operation import Operation, body, error, ok
from backend.api_contract.pins import Pins, PinsUpdated, PinsUpdateRequest
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def listed(req: Request) -> Response:
    from backend.domain.activity import pins

    return json_response(req, 200, pins.listed(*req.actor))


def update(req: Request) -> Response:
    from backend.domain.activity import pins

    try:
        now = pins.update(*req.actor, req.data.get("user_id"), req.data.get("changes"))
    except pins.PinRefused as refused:
        return json_response(req, 400, {"error": str(refused)})
    except pins.OtherMember:
        return json_response(req, 409, {"error": "Another account pinned this."})
    return json_response(req, 200, now)


ROUTES = (
    route("GET", "/api/pins", listed, contract=Operation(
        "getPins", "What the signed-in user pinned to the sidebar", "pins",
        {200: ok(Pins, "In the order of the sidebar, with the names the records have now.")})),
    route("PUT", "/api/pins", update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updatePins", "Pin, unpin or move places of the signed-in user", "pins",
        {200: ok(PinsUpdated, "The list as it is now."),
         400: error("A value that PRKS cannot keep."),
         409: error("Another account than the signed-in one made the change. Nothing is kept.")},
        request=body(PinsUpdateRequest),
        description="Every member may keep their own, also a reader. The changes apply in their order. A record that is "
                    "gone is left out, and so is a place that does not fit any more.")),
)
