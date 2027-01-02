"""What PRKS keeps of a recording, a sound file or a video: its length, the shape of its sound, its cover and its marks.

The browser that adds a file measures it, because it can decode every format
that it plays; the server decodes no sound and no video. The cover of a video is
a picture of it that a browser saved as a pasted picture. A mark is a named moment of one
Asset. A client writes a mark whole and names the revision that it changed, so
a repeated request changes nothing and an edit never replaces another person's.
"""

from __future__ import annotations

import re
from typing import Any, LiteralString, Mapping, Optional

from backend.db.database import Database
from backend.domain import request_outcomes
from backend.domain.entity_ids import is_distributed
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects import media_files, pasted_pictures
from backend.domain.objects.content_url import asset_content_url
from backend.domain.works import revisions

MARK_PREFIX = "MK"
# The largest value of the columns.
TIME_MAX_MS = 2**31 - 1
BARS_MAX = 2000
NAME_MAX = 200
MARKS_MAX = 1000

_CONTROL = re.compile("[\x00-\x1f\x7f\ud800-\udfff]")

_KNOWN_SQL: LiteralString = """
SELECT duration_ms, (extract(epoch FROM changed_at) * 1000000)::bigint AS changed FROM prks.recordings WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_COVER_SQL: LiteralString = """
SELECT thumb_url FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s
"""
_SAVED_PICTURE_SQL: LiteralString = """
SELECT 1 FROM prks.remote_images WHERE library_id = %(library_id)s AND source_url = %(url)s FOR UPDATE
"""
_SET_COVER_SQL: LiteralString = """
UPDATE prks.assets SET thumb_url = %(url)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind = 'video_file' AND thumb_url IS DISTINCT FROM %(url)s
  AND (%(chosen)s OR thumb_url IS NULL)
RETURNING id
"""
_TRANSCRIPTS_SQL: LiteralString = """
SELECT id, name, revision FROM prks.transcripts
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
ORDER BY created_at, id COLLATE "C"
"""
_BARS_SQL: LiteralString = """
SELECT bars FROM prks.recordings WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_LEFT_OUT_SQL: LiteralString = """
SELECT 1 FROM prks.left_out_objects l JOIN prks.assets a ON a.library_id = l.library_id AND a.storage_locator = l.name
WHERE l.library_id = %(library_id)s AND a.id = %(asset_id)s
"""
_MARKS_SQL: LiteralString = """
SELECT id, at_ms, name, revision FROM prks.time_marks
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
ORDER BY at_ms, id COLLATE "C"
"""
# The Work first, as every Works command locks. Two new marks wait for each other here, so MARKS_MAX holds.
_LOCK_WORK_SQL: LiteralString = """
SELECT w.id AS work_id FROM prks.works w
JOIN prks.assets a ON a.library_id = w.library_id AND a.work_id = w.id
WHERE w.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind IN ('media_file', 'video_file')
FOR NO KEY UPDATE OF w
"""
_MEASURE_SQL: LiteralString = """
INSERT INTO prks.recordings AS held (library_id, asset_id, duration_ms, bars)
VALUES (%(library_id)s, %(asset_id)s, %(duration_ms)s, %(bars)s)
ON CONFLICT (asset_id) DO UPDATE SET duration_ms = EXCLUDED.duration_ms, bars = coalesce(EXCLUDED.bars, held.bars)
WHERE held.library_id = %(library_id)s
"""
# clock_timestamp(), because the Work is locked by now: of two changes, the later one has the later time.
_CHANGED_SQL: LiteralString = """
INSERT INTO prks.recordings AS held (library_id, asset_id) VALUES (%(library_id)s, %(asset_id)s)
ON CONFLICT (asset_id) DO UPDATE SET changed_at = clock_timestamp() WHERE held.library_id = %(library_id)s
"""
_MARK_SQL: LiteralString = """
SELECT id, at_ms, name, revision FROM prks.time_marks
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(mark_id)s
"""
_ADD_MARK_SQL: LiteralString = """
INSERT INTO prks.time_marks (library_id, id, asset_id, at_ms, name)
SELECT %(library_id)s, %(mark_id)s, %(asset_id)s, %(at_ms)s, %(name)s
WHERE (SELECT count(*) FROM prks.time_marks WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s) < %(most)s
ON CONFLICT (id) DO NOTHING
RETURNING id, at_ms, name, revision
"""
_CHANGE_MARK_SQL: LiteralString = """
UPDATE prks.time_marks SET at_ms = %(at_ms)s, name = %(name)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(mark_id)s
RETURNING id, at_ms, name, revision
"""
_DELETE_MARK_SQL: LiteralString = """
DELETE FROM prks.time_marks WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(mark_id)s
"""


class Invalid(ValueError):
    """A length, a loudness, a time or a name that PRKS cannot keep."""


class NoSuchRecording(LookupError):
    """The Library has no such sound file or video."""


class TooManyMarks(Exception):
    """The file has :data:`MARKS_MAX` marks."""


class MarkChanged(Exception):
    """The mark is not the one that the client changed; ``recording`` is :func:`state`, where it is or is gone."""

    def __init__(self, recording: dict[str, Any]) -> None:
        super().__init__("the mark changed")
        self.recording = recording


def of_work(scope: LibraryScope, core: Mapping[str, Any]) -> Optional[dict[str, Any]]:
    """The recording of a Work's core row (``projection.work_core``), with its marks; None for another file."""
    if core["source_kind"] not in ("audio", "video_file"):
        return None
    return measures(scope, {**core, "id": core["primary_asset_id"]})


def measures(scope: LibraryScope, asset: Mapping[str, Any]) -> dict[str, Any]:
    """The recording of the row of a sound file or video."""
    asset_id, media_format = asset["id"], asset["media_format"]
    bars = _bars(scope, asset_id)
    return {
        "url": asset_content_url(asset_id, asset["content_sha256"]),
        "format": media_format,
        "content_type": media_files.CONTENT_TYPES[media_format],
        "byte_size": int(asset["byte_size"]),
        "left_out": scope.execute(_LEFT_OUT_SQL, {"asset_id": asset_id}).fetchone() is not None,
        "bars": None if bars is None else list(bars),
        **state(scope, asset_id),
    }


def _bars(scope: LibraryScope, asset_id: str) -> Optional[bytes]:
    row = scope.execute(_BARS_SQL, {"asset_id": asset_id}).fetchone()
    return None if row is None or row["bars"] is None else bytes(row["bars"])


def _whole(value: Any, name: str, least: int, most: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not least <= value <= most:
        raise Invalid(f"{name} must be a whole number from {least} to {most}.")
    return value


def hold(scope: LibraryScope, asset_id: str) -> str:
    """Lock the Work of a sound file or video for a change of what belongs to the file; its id."""
    row = scope.execute(_LOCK_WORK_SQL, {"asset_id": asset_id}).fetchone()
    if row is None:
        raise NoSuchRecording
    return str(row["work_id"])


def state(scope: LibraryScope, asset_id: str) -> dict[str, Any]:
    """What can change of a recording. Every write answers all of it: a page then shows the newest answer, and never
    puts one mark or transcript of an older answer into it."""
    asset = {"asset_id": asset_id}
    known = scope.execute(_KNOWN_SQL, asset).fetchone()
    cover = scope.execute(_COVER_SQL, asset).fetchone()
    return {
        "changed": known["changed"] if known else 0,
        "duration_ms": known["duration_ms"] if known else None,
        "cover": cover["thumb_url"] if cover else None,
        "marks": [dict(row) for row in scope.execute(_MARKS_SQL, asset)],
        "transcripts": [dict(row) for row in scope.execute(_TRANSCRIPTS_SQL, asset)],
    }


def changed(scope: LibraryScope, work_id: str, asset_id: str) -> dict[str, Any]:
    """:func:`state` after a change, while :func:`hold` holds the Work."""
    scope.execute(_CHANGED_SQL, {"asset_id": asset_id})
    revisions.touch_works(scope, [work_id])
    return state(scope, asset_id)


def measure(db: Database, ctx: RequestContext, asset_id: str, duration_ms: Any, bars: Any) -> dict[str, Any]:
    """Keep the length and, when the browser could read it, the loudness of a recording; its :func:`state`."""
    length = _whole(duration_ms, "duration_ms", 1, TIME_MAX_MS)
    if bars is not None and not (isinstance(bars, list) and 1 <= len(bars) <= BARS_MAX):
        raise Invalid(f"bars must be a list of 1 to {BARS_MAX} numbers.")
    shape = None if bars is None else bytes(_whole(bar, "A bar", 0, 255) for bar in bars)

    def run(scope: LibraryScope) -> dict[str, Any]:
        work_id = hold(scope, asset_id)
        now = state(scope, asset_id)
        if now["duration_ms"] == length and (shape is None or _bars(scope, asset_id) == shape):
            return now
        scope.execute(_MEASURE_SQL, {"asset_id": asset_id, "duration_ms": length, "bars": shape})
        return changed(scope, work_id, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def set_cover(db: Database, ctx: RequestContext, asset_id: str, picture_id: Any, chosen: Any) -> dict[str, Any]:
    """Make a saved pasted picture the cover of a video; its :func:`state`.

    Without ``chosen`` it is the picture that a browser took by itself, and an earlier cover stays."""
    if not isinstance(picture_id, str) or not pasted_pictures.ID.fullmatch(picture_id):
        raise Invalid("The id of a picture is 32 hexadecimal digits.")
    if not isinstance(chosen, bool):
        raise Invalid("chosen must be true or false.")
    values = {"asset_id": asset_id, "url": pasted_pictures.URL_PREFIX + picture_id, "chosen": chosen}

    def run(scope: LibraryScope) -> dict[str, Any]:
        work_id = hold(scope, asset_id)
        if scope.execute(_SAVED_PICTURE_SQL, values).fetchone() is None:
            raise Invalid("The Library has no such picture.")
        if scope.execute(_SET_COVER_SQL, values).fetchone() is None:
            return state(scope, asset_id)
        pasted_pictures.keep_named(scope, values["url"])
        return changed(scope, work_id, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def _mark_name(value: Any) -> str:
    name = value.strip() if isinstance(value, str) else None
    if name is None or len(name) > NAME_MAX or _CONTROL.search(name):
        raise Invalid(f"name must be one line of at most {NAME_MAX} characters.")
    return name


def put_mark(db: Database, ctx: RequestContext, asset_id: str, mark_id: str, at_ms: Any, name: Any,
             revision: Any) -> dict[str, Any]:
    """Make the mark, or change the one that is at ``revision``; ``revision`` is None for a new mark.

    The answer is :func:`state`."""
    if not is_distributed(mark_id, MARK_PREFIX):
        raise Invalid("The id of a mark is MK- and 32 hexadecimal digits.")
    values = {"asset_id": asset_id, "mark_id": mark_id, "at_ms": _whole(at_ms, "at_ms", 0, TIME_MAX_MS),
              "name": _mark_name(name), "most": MARKS_MAX}
    base = None if revision is None else _whole(revision, "revision", 1, 2**53)

    def run(scope: LibraryScope) -> dict[str, Any]:
        work_id = hold(scope, asset_id)
        now = scope.execute(_MARK_SQL, values).fetchone()
        if now is not None and (now["at_ms"], now["name"]) == (values["at_ms"], values["name"]):
            return state(scope, asset_id)
        if (None if now is None else now["revision"]) != base:
            raise MarkChanged(state(scope, asset_id))
        if now is None and not request_outcomes.first_time(scope, ctx, mark_id):
            raise MarkChanged(state(scope, asset_id))
        kept = scope.execute(_ADD_MARK_SQL if now is None else _CHANGE_MARK_SQL, values).fetchone()
        if kept is None:
            if len(scope.execute(_MARKS_SQL, values).fetchall()) >= MARKS_MAX:
                raise TooManyMarks
            # Another file has a mark with this id.
            raise MarkChanged(state(scope, asset_id))
        return changed(scope, work_id, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def delete_mark(db: Database, ctx: RequestContext, asset_id: str, mark_id: str, revision: int) -> dict[str, Any]:
    """Delete the mark that is at ``revision``; one that is gone already changes nothing. The answer is :func:`state`."""

    def run(scope: LibraryScope) -> dict[str, Any]:
        work_id = hold(scope, asset_id)
        values = {"asset_id": asset_id, "mark_id": mark_id}
        now = scope.execute(_MARK_SQL, values).fetchone()
        if now is None:
            return state(scope, asset_id)
        if now["revision"] != revision:
            raise MarkChanged(state(scope, asset_id))
        scope.execute(_DELETE_MARK_SQL, values)
        return changed(scope, work_id, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)
