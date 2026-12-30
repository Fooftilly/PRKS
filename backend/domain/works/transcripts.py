"""The transcripts of a sound file, or the subtitles of a video (#2370): what is said, each part with its time.

The browser reads the `.srt`, `.vtt` or text file and sends the parts, because
the user sees there what it found. A file can have one transcript for each
language. The client names the id and the revision that it changed, as for a
mark (:mod:`backend.domain.works.recordings`), so a repeated request changes
nothing. Every change queues ``text.extract``, which puts the text into the
search (:mod:`backend.domain.search.text`).
"""

from __future__ import annotations

import json
import re
from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.domain import request_outcomes
from backend.domain.entity_ids import is_distributed
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.search import text as search_text
from backend.domain.works.recordings import TIME_MAX_MS, Invalid, NoSuchRecording, changed, hold, state

TRANSCRIPT_PREFIX = "TR"
TRANSCRIPTS_MAX = 20
CUES_MAX = 20_000
NAME_MAX = 255
# As much text of a file as the search holds.
TEXT_MAX = search_text.MAX_CHARS

_CONTROL = re.compile("[\x00-\x1f\x7f\ud800-\udfff]")
_CONTROL_IN_TEXT = re.compile("[\x00-\x09\x0b-\x1f\x7f\ud800-\udfff]")

_READ_SQL: LiteralString = """
SELECT id, name, revision, cues FROM prks.transcripts
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(transcript_id)s
"""
_NOW_SQL: LiteralString = """
SELECT id, name, revision, name = %(name)s AND cues = %(cues)s::jsonb AS same FROM prks.transcripts
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(transcript_id)s
"""
_ADD_SQL: LiteralString = """
INSERT INTO prks.transcripts (library_id, id, asset_id, name, cues)
SELECT %(library_id)s, %(transcript_id)s, %(asset_id)s, %(name)s, %(cues)s::jsonb
WHERE (SELECT count(*) FROM prks.transcripts WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s) < %(most)s
ON CONFLICT (id) DO NOTHING
RETURNING id, name, revision
"""
_CHANGE_SQL: LiteralString = """
UPDATE prks.transcripts SET name = %(name)s, cues = %(cues)s::jsonb, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(transcript_id)s
RETURNING id, name, revision
"""
_DELETE_SQL: LiteralString = """
DELETE FROM prks.transcripts
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(transcript_id)s
"""


class TooManyTranscripts(Exception):
    """The file has :data:`TRANSCRIPTS_MAX` transcripts."""


class NoSuchTranscript(LookupError):
    """The file has no such transcript."""


class TranscriptChanged(Exception):
    """The transcript is not the one that the client changed; ``recording`` tells what it is now."""

    def __init__(self, recording: dict[str, Any]) -> None:
        super().__init__("the transcript changed")
        self.recording = recording


def _time(value: Any, least: int) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not least <= value <= TIME_MAX_MS:
        raise Invalid("The times of a transcript must be whole milliseconds in ascending order.")
    return value


def _cues(value: Any) -> str:
    """The parts as the JSON that is stored."""
    if not isinstance(value, list) or not 1 <= len(value) <= CUES_MAX:
        raise Invalid(f"A transcript has 1 to {CUES_MAX} parts.")
    out, size, last = [], 0, 0
    for cue in value:
        said = cue.get("text") if isinstance(cue, dict) else None
        if not isinstance(said, str) or not said.strip() or _CONTROL_IN_TEXT.search(said):
            raise Invalid("Each part of a transcript needs text without control characters.")
        at = _time(cue.get("at_ms"), last)
        end = None if at is None else _time(cue.get("end_ms"), at)
        last = last if at is None else at
        size += len(said)
        out.append({"at_ms": at, "end_ms": end, "text": said.strip()})
    if size > TEXT_MAX:
        raise Invalid(f"A transcript has at most {TEXT_MAX} characters.")
    return json.dumps(out, ensure_ascii=False)


def _name(value: Any) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if not name or len(name) > NAME_MAX or _CONTROL.search(name):
        raise Invalid(f"The name of a transcript is one line of at most {NAME_MAX} characters.")
    return name


def read(db: Database, ctx: RequestContext, asset_id: str, transcript_id: str) -> dict[str, Any]:
    """One transcript with its parts."""
    row = library_query(db, ctx, lambda scope: scope.execute(
        _READ_SQL, {"asset_id": asset_id, "transcript_id": transcript_id}).fetchone())
    if row is None:
        raise NoSuchTranscript
    return dict(row)


def put(db: Database, ctx: RequestContext, asset_id: str, transcript_id: str, name: Any, cues: Any,
        revision: Any) -> dict[str, Any]:
    """Add the transcript, or replace the one that is at ``revision``; ``revision`` is None for a new one.

    The answer is :func:`recordings.state`."""
    if not is_distributed(transcript_id, TRANSCRIPT_PREFIX):
        raise Invalid("The id of a transcript is TR- and 32 hexadecimal digits.")
    if revision is not None and (isinstance(revision, bool) or not isinstance(revision, int)):
        raise Invalid("revision must be a whole number.")
    values = {"asset_id": asset_id, "transcript_id": transcript_id, "name": _name(name), "cues": _cues(cues),
              "most": TRANSCRIPTS_MAX}

    def run(scope: LibraryScope) -> dict[str, Any]:
        work_id = hold(scope, asset_id)
        row = scope.execute(_NOW_SQL, values).fetchone()
        if row is not None and row["same"]:
            return state(scope, asset_id)
        if (None if row is None else row["revision"]) != revision:
            raise TranscriptChanged(state(scope, asset_id))
        if row is None and not request_outcomes.first_time(scope, ctx, transcript_id):
            raise TranscriptChanged(state(scope, asset_id))
        kept = scope.execute(_ADD_SQL if row is None else _CHANGE_SQL, values).fetchone()
        if kept is None:
            shown = state(scope, asset_id)
            if len(shown["transcripts"]) >= TRANSCRIPTS_MAX:
                raise TooManyTranscripts
            # Another file has a transcript with this id.
            raise TranscriptChanged(shown)
        return _changed(scope, work_id, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def delete(db: Database, ctx: RequestContext, asset_id: str, transcript_id: str, revision: int) -> dict[str, Any]:
    """Delete the transcript that is at ``revision``; one that is gone already changes nothing.

    The answer is :func:`recordings.state`."""

    def run(scope: LibraryScope) -> dict[str, Any]:
        work_id = hold(scope, asset_id)
        shown = state(scope, asset_id)
        now = next((one for one in shown["transcripts"] if one["id"] == transcript_id), None)
        if now is None:
            return shown
        if now["revision"] != revision:
            raise TranscriptChanged(shown)
        scope.execute(_DELETE_SQL, {"asset_id": asset_id, "transcript_id": transcript_id})
        return _changed(scope, work_id, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def _changed(scope: LibraryScope, work_id: str, asset_id: str) -> dict[str, Any]:
    search_text.written_text_changed(scope, asset_id)
    return changed(scope, work_id, asset_id)


__all__ = ["Invalid", "NoSuchRecording", "NoSuchTranscript", "TooManyTranscripts", "TranscriptChanged",
           "delete", "put", "read"]
