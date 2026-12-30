"""Recording HTTP controller (#2370): the length, the sound shape and the marks of a sound file.

``GET /api/works/:id`` answers them with the Work, and ``/api/assets/:id/content``
sends the bytes. The domain module is imported when a route runs.
"""

from __future__ import annotations

from typing import Any, Callable

from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.api_contract.recordings import (
    RecordingKept,
    RecordingMeasureRequest,
    TimeMark,
    TimeMarkConflict,
    TimeMarkRequest,
)
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def _answer(req: Request, run: Callable[[], Any]) -> Response:
    from backend.domain.works import recordings

    try:
        return json_response(req, 200, run())
    except recordings.Invalid as refused:
        return json_response(req, 400, {"error": str(refused)})
    except recordings.NoSuchRecording:
        return json_response(req, 404, {"error": "Recording not found"})
    except recordings.TooManyMarks:
        return json_response(req, 409, {"error": f"A recording has at most {recordings.MARKS_MAX} marks.",
                                        "code": "TOO_MANY_MARKS", "mark": None})
    except recordings.MarkChanged as changed:
        return json_response(req, 409, {"error": "The mark changed.", "code": "MARK_CHANGED", "mark": changed.now})


def measure(req: Request) -> Response:
    from backend.domain.works import recordings

    def run() -> dict[str, str]:
        recordings.measure(*req.actor, req.params["asset_id"], req.data.get("duration_ms"), req.data.get("bars"))
        return {"status": "ok"}

    return _answer(req, run)


def put_mark(req: Request) -> Response:
    from backend.domain.works import recordings

    return _answer(req, lambda: recordings.put_mark(
        *req.actor, req.params["asset_id"], req.params["mark_id"], req.data.get("at_ms"), req.data.get("name"),
        req.data.get("revision")))


def delete_mark(req: Request) -> Response:
    from backend.domain.works import recordings

    revision = req.query_value("revision") or ""
    if not (revision.isascii() and revision.isdigit() and len(revision) < 16):
        return json_response(req, 400, {"error": "The revision is not valid."})

    def run() -> dict[str, str]:
        recordings.delete_mark(*req.actor, req.params["asset_id"], req.params["mark_id"], int(revision))
        return {"status": "ok"}

    return _answer(req, run)


_NOT_FOUND = error("The Library has no such sound file.")
_MARK = "/api/assets/{asset_id}/marks/{mark_id}"

ROUTES = (
    route("PUT", "/api/assets/{asset_id}/recording", measure, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "measureRecording", "Keep the length and the sound shape of a recording", "works",
        {200: ok(RecordingKept, "Kept."), 400: error("A number out of range."), 404: _NOT_FOUND},
        request=body(RecordingMeasureRequest),
        description="A browser measures the file, because it can decode what it plays. Without ``bars``, the ones that "
                    "are kept stay.")),
    route("PUT", _MARK, put_mark, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putTimeMark", "Make or change a named moment of a recording", "works",
        {200: ok(TimeMark, "The mark as it is now."), 400: error("A bad id, time or name."), 404: _NOT_FOUND,
         409: error("Another write came first (`MARK_CHANGED`), or the recording has too many marks "
                    "(`TOO_MANY_MARKS`).", TimeMarkConflict)},
        request=body(TimeMarkRequest),
        description="The client names the id, so a request whose answer was lost can be sent again.")),
    route("DELETE", _MARK, delete_mark, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteTimeMark", "Delete a named moment of a recording; deleting it again changes nothing", "works",
        {200: ok(RecordingKept, "It is gone."), 400: error("A bad revision."), 404: _NOT_FOUND,
         409: error("The mark was changed since that revision.", TimeMarkConflict)},
        params=(Param("revision", required=True, description="The revision that the client shows."),))),
)
