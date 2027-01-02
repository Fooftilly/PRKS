"""Recording HTTP controller (#2370): the length, the sound shape, the cover, the marks and the transcripts of a sound file or video.

``GET /api/works/:id`` answers them with the Work, without the text of the transcripts, and ``/api/assets/:id/content``
sends the bytes. The domain module is imported when a route runs.
"""

from __future__ import annotations

from typing import Any, Callable

from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.api_contract.recordings import (
    RecordingCoverRequest,
    RecordingMeasureRequest,
    RecordingState,
    TimeMarkConflict,
    TimeMarkRequest,
    Transcript,
    TranscriptConflict,
    TranscriptRequest,
)
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def _answer(req: Request, run: Callable[[], Any]) -> Response:
    from backend.domain.works import recordings, transcripts

    try:
        return json_response(req, 200, run())
    except recordings.Invalid as refused:
        return json_response(req, 400, {"error": str(refused)})
    except recordings.NoSuchRecording:
        return json_response(req, 404, {"error": "Recording not found"})
    except recordings.TooManyMarks:
        return json_response(req, 409, {"error": f"A recording has at most {recordings.MARKS_MAX} marks.",
                                        "code": "TOO_MANY_MARKS", "recording": None})
    except recordings.MarkChanged as changed:
        return json_response(req, 409, {"error": "The mark changed.", "code": "MARK_CHANGED",
                                        "recording": changed.recording})
    except transcripts.NoSuchTranscript:
        return json_response(req, 404, {"error": "Transcript not found"})
    except transcripts.TooManyTranscripts:
        return json_response(req, 409, {
            "error": f"A recording has at most {transcripts.TRANSCRIPTS_MAX} transcripts.",
            "code": "TOO_MANY_TRANSCRIPTS", "recording": None})
    except transcripts.TranscriptChanged as changed:
        return json_response(req, 409, {"error": "The transcript changed.", "code": "TRANSCRIPT_CHANGED",
                                        "recording": changed.recording})


def measure(req: Request) -> Response:
    from backend.domain.works import recordings

    return _answer(req, lambda: recordings.measure(
        *req.actor, req.params["asset_id"], req.data.get("duration_ms"), req.data.get("bars")))


def cover(req: Request) -> Response:
    from backend.domain.works import recordings

    return _answer(req, lambda: recordings.set_cover(
        *req.actor, req.params["asset_id"], req.data.get("picture_id"), req.data.get("chosen", True)))


def put_mark(req: Request) -> Response:
    from backend.domain.works import recordings

    return _answer(req, lambda: recordings.put_mark(
        *req.actor, req.params["asset_id"], req.params["mark_id"], req.data.get("at_ms"), req.data.get("name"),
        req.data.get("revision")))


def _delete(req: Request, run: Callable[[int], dict[str, Any]]) -> Response:
    revision = req.query_value("revision") or ""
    if not (revision.isascii() and revision.isdigit() and len(revision) < 16):
        return json_response(req, 400, {"error": "The revision is not valid."})

    return _answer(req, lambda: run(int(revision)))


def delete_mark(req: Request) -> Response:
    from backend.domain.works import recordings

    return _delete(req, lambda revision: recordings.delete_mark(
        *req.actor, req.params["asset_id"], req.params["mark_id"], revision))


def read_transcript(req: Request) -> Response:
    from backend.domain.works import transcripts

    return _answer(req, lambda: transcripts.read(*req.actor, req.params["asset_id"], req.params["transcript_id"]))


def put_transcript(req: Request) -> Response:
    from backend.domain.works import transcripts

    return _answer(req, lambda: transcripts.put(
        *req.actor, req.params["asset_id"], req.params["transcript_id"], req.data.get("name"), req.data.get("cues"),
        req.data.get("revision")))


def delete_transcript(req: Request) -> Response:
    from backend.domain.works import transcripts

    return _delete(req, lambda revision: transcripts.delete(
        *req.actor, req.params["asset_id"], req.params["transcript_id"], revision))


_NOT_FOUND = error("The Library has no such sound file or video.")
_MARK = "/api/assets/{asset_id}/marks/{mark_id}"
_TRANSCRIPT = "/api/assets/{asset_id}/transcripts/{transcript_id}"
_REVISION = (Param("revision", required=True, description="The revision that the client shows."),)

ROUTES = (
    route("PUT", "/api/assets/{asset_id}/recording", measure, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "measureRecording", "Keep the length and the sound shape of a recording", "works",
        {200: ok(RecordingState, "Kept."), 400: error("A number out of range."), 404: _NOT_FOUND},
        request=body(RecordingMeasureRequest),
        description="A browser measures the file, because it can decode what it plays. Without ``bars``, the ones that "
                    "are kept stay.")),
    route("PUT", "/api/assets/{asset_id}/cover", cover, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "setVideoCover", "Make a saved picture the cover of a video", "works",
        {200: ok(RecordingState, "Kept."), 400: error("A bad id, or the Library has no such picture."), 404: _NOT_FOUND},
        request=body(RecordingCoverRequest),
        description="A browser takes the picture from the video and saves it with ``PUT /api/note-images/{picture_id}`` "
                    "first. A sound file keeps no cover.")),
    route("PUT", _MARK, put_mark, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putTimeMark", "Make or change a named moment of a recording", "works",
        {200: ok(RecordingState, "Kept."), 400: error("A bad id, time or name."), 404: _NOT_FOUND,
         409: error("Another write came first (`MARK_CHANGED`), or the recording has too many marks "
                    "(`TOO_MANY_MARKS`).", TimeMarkConflict)},
        request=body(TimeMarkRequest),
        description="The client names the id, so a request whose answer was lost can be sent again. The id of a "
                    "deleted mark is never used again (`MARK_CHANGED`).")),
    route("DELETE", _MARK, delete_mark, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteTimeMark", "Delete a named moment of a recording; deleting it again changes nothing", "works",
        {200: ok(RecordingState, "It is gone."), 400: error("A bad revision."), 404: _NOT_FOUND,
         409: error("The mark was changed since that revision.", TimeMarkConflict)},
        params=_REVISION)),
    route("GET", _TRANSCRIPT, read_transcript, contract=Operation(
        "readTranscript", "Read what is said in a recording", "works",
        {200: ok(Transcript, "The transcript."), 404: error("The file has no such transcript.")})),
    route("PUT", _TRANSCRIPT, put_transcript, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "putTranscript", "Add or replace a transcript of a recording", "works",
        {200: ok(RecordingState, "Kept."), 400: error("A bad id, name, time or text."),
         404: _NOT_FOUND,
         409: error("Another write came first (`TRANSCRIPT_CHANGED`), or the recording has too many transcripts "
                    "(`TOO_MANY_TRANSCRIPTS`).", TranscriptConflict)},
        request=body(TranscriptRequest),
        description="The client reads the subtitle or text file and names the id, so a request whose answer was lost "
                    "can be sent again. The text comes into the search a moment later.")),
    route("DELETE", _TRANSCRIPT, delete_transcript, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteTranscript", "Delete a transcript of a recording; deleting it again changes nothing", "works",
        {200: ok(RecordingState, "It is gone."), 400: error("A bad revision."), 404: _NOT_FOUND,
         409: error("The transcript was changed since that revision.", TranscriptConflict)}, params=_REVISION)),
)
