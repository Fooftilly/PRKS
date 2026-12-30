"""Own activity HTTP controller (#2389): ``GET`` and ``PUT /api/activity``.

The domain module is imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from backend.api_contract.activity import Activity, ActivityUpdateRequest
from backend.api_contract.operation import Operation, body, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def listed(req: Request) -> Response:
    from backend.domain.activity import recent

    return json_response(req, 200, recent.listed(*req.actor))


def update(req: Request) -> Response:
    from backend.domain.activity import recent

    try:
        now = recent.update(*req.actor, req.data)
    except recent.ActivityRefused as refused:
        return json_response(req, 400, {"error": str(refused)})
    except recent.OtherMember:
        return json_response(req, 409, {"error": "Another account did this."})
    return json_response(req, 200, now)


ROUTES = (
    route("GET", "/api/activity", listed, contract=Operation(
        "getActivity", "What the signed-in user opened and searched last", "activity",
        {200: ok(Activity, "The newest first. No route shows it to another member, and no backup holds it.")})),
    route("PUT", "/api/activity", update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateActivity", "Keep what the signed-in user opened and searched", "activity",
        {200: ok(Activity, "The list as it is now."),
         400: error("A value that PRKS cannot keep."),
         409: error("Another account than the signed-in one did it. Nothing is kept.")},
        request=body(ActivityUpdateRequest),
        description="Every member may keep their own, also a reader. Each age counts from the moment of the request, "
                    "so a client that sends an entry again names the age it has then.")),
)
