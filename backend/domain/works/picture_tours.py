"""Tours through the pages of a source of pictures (#2373): saved views with a title and a note, in an order.

A client writes one tour whole and names the revision that it changed, so a
repeated request changes nothing and an edit never replaces another person's.
Every write answers all tours of the Work and how many times they
changed, so a client never takes an older answer. A step whose page was deleted keeps
its text; a new step needs a page that the source has.
"""

from __future__ import annotations

import json
import math
import re
from collections import Counter
from collections.abc import Mapping
from typing import Any, LiteralString, Optional, cast

from backend.db.database import Database
from backend.domain import request_outcomes
from backend.domain.entity_ids import is_distributed
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.works import revisions
from backend.domain.works.pictures import Invalid, NoSuchPictures

TOUR_PREFIX = "PT"
TOURS_MAX = 100
STEPS_MAX = 200
TITLE_MAX = 200
NOTE_MAX = 2000
#: Characters in the steps of all tours of a source: each read of the source answers all of them.
SOURCE_MAX = 2_000_000
_DIGITS = 5
_SCOPE = "picture-tours"

_CONTROL_IN_LINE = re.compile("[\x00-\x1f\x7f\ud800-\udfff]")
_CONTROL_IN_NOTE = re.compile("[\x00-\x09\x0b-\x1f\x7f\ud800-\udfff]")

_LOCK_SQL: LiteralString = """
SELECT w.primary_manifestation_id AS manifestation_id FROM prks.works w
WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s
FOR NO KEY UPDATE OF w
"""
_PAGES_SQL: LiteralString = """
SELECT p.asset_id FROM prks.assets a JOIN prks.picture_pages p ON p.library_id = a.library_id AND p.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s
"""
_TOURS_SQL: LiteralString = """
SELECT id, title, steps, revision FROM prks.picture_tours
WHERE library_id = %(library_id)s AND manifestation_id = %(manifestation_id)s
ORDER BY created_at, id COLLATE "C"
"""
_ADD_SQL: LiteralString = """
INSERT INTO prks.picture_tours (library_id, id, manifestation_id, title, steps)
VALUES (%(library_id)s, %(tour_id)s, %(manifestation_id)s, %(title)s, %(steps)s::jsonb)
ON CONFLICT (id) DO NOTHING
RETURNING id
"""
_CHANGE_SQL: LiteralString = """
UPDATE prks.picture_tours SET title = %(title)s, steps = %(steps)s::jsonb, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND manifestation_id = %(manifestation_id)s AND id = %(tour_id)s
"""
_DELETE_SQL: LiteralString = """
DELETE FROM prks.picture_tours
WHERE library_id = %(library_id)s AND manifestation_id = %(manifestation_id)s AND id = %(tour_id)s
"""


class TooManyTours(Exception):
    """The source has :data:`TOURS_MAX` tours, or their steps would pass :data:`SOURCE_MAX`."""


class TourChanged(Exception):
    """The tour is not the one that the client changed; ``now`` has it as it is, or without it."""

    def __init__(self, now: dict[str, Any]) -> None:
        super().__init__("the tour changed")
        self.now = now


def _line(value: object, name: str) -> str:
    line = " ".join(value.split()) if isinstance(value, str) else None
    if line is None or len(line) > TITLE_MAX or _CONTROL_IN_LINE.search(line):
        raise Invalid(f"{name} must be one line of at most {TITLE_MAX} characters.")
    return line


def _step(value: object) -> dict[str, Any]:
    step = cast("dict[str, Any]", value) if isinstance(value, dict) else {}
    asset_id, box, note = step.get("asset_id"), step.get("box"), step.get("note")
    if not isinstance(asset_id, str):
        raise Invalid("A step names its page with asset_id.")
    if not isinstance(box, list) or len(box) != 4 or any(
            isinstance(one, bool) or not isinstance(one, (int, float)) or not math.isfinite(one) or not 0 <= one <= 1 for one in box):
        raise Invalid("box must be four numbers from 0 to 1.")
    left, top, right, bottom = (round(float(one), _DIGITS) for one in box)
    if left >= right or top >= bottom:
        raise Invalid("box has the upper left and the lower right corner of the view.")
    if isinstance(note, str):
        note = note.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not isinstance(note, str) or len(note) > NOTE_MAX or _CONTROL_IN_NOTE.search(note):
        raise Invalid(f"note must be text of at most {NOTE_MAX} characters.")
    return {"asset_id": asset_id, "box": [left, top, right, bottom], "title": _line(step.get("title"), "title"), "note": note}


def _wanted(draft: dict[str, Any]) -> tuple[str, list[dict[str, Any]], Optional[int]]:
    title = _line(draft.get("title"), "title")
    if not title:
        raise Invalid("A tour needs a title.")
    steps, revision = draft.get("steps"), draft.get("revision")
    if not isinstance(steps, list) or len(steps) > STEPS_MAX:
        raise Invalid(f"steps must be a list of at most {STEPS_MAX} steps.")
    if revision is not None and (isinstance(revision, bool) or not isinstance(revision, int) or not 1 <= revision < 2**53):
        raise Invalid("The revision is not valid.")
    return title, [_step(one) for one in steps], revision


def _held(scope: LibraryScope, work_id: str) -> str:
    row = scope.execute(_LOCK_SQL, {"work_id": work_id}).fetchone()
    if row is None:
        raise NoSuchPictures
    return str(row["manifestation_id"])


def _state(scope: LibraryScope, work_id: str, manifestation_id: str) -> dict[str, Any]:
    changes = revisions.read(scope, _SCOPE, [work_id])[work_id]
    return {"tours": [dict(row) for row in scope.execute(_TOURS_SQL, {"manifestation_id": manifestation_id})], "changes": changes}


def _changed(scope: LibraryScope, work_id: str, manifestation_id: str) -> dict[str, Any]:
    revisions.lock(scope, _SCOPE, work_id)
    revisions.advance(scope, _SCOPE, work_id)
    revisions.touch_works(scope, [work_id])
    return _state(scope, work_id, manifestation_id)


def of_work(scope: LibraryScope, core: Mapping[str, Any]) -> Optional[dict[str, Any]]:
    """The tours of a source of pictures (``projection.work_core``), the oldest first; None for other sources."""
    return _state(scope, core["id"], core["primary_manifestation_id"]) if core["source_kind"] == "pictures" else None


def put(db: Database, ctx: RequestContext, work_id: str, tour_id: str, draft: dict[str, Any]) -> dict[str, Any]:
    """Make the tour, or change the one at ``draft["revision"]``, which is None for a new one; the tours as they are now."""
    if not is_distributed(tour_id, TOUR_PREFIX):
        raise Invalid("The id of a tour is PT- and 32 hexadecimal digits.")
    title, steps, base = _wanted(draft)

    def run(scope: LibraryScope) -> dict[str, Any]:
        manifestation_id = _held(scope, work_id)
        pages = {row["asset_id"] for row in scope.execute(_PAGES_SQL, {"manifestation_id": manifestation_id})}
        if not pages:
            raise NoSuchPictures
        state = _state(scope, work_id, manifestation_id)
        now = next((one for one in state["tours"] if one["id"] == tour_id), None)
        if now is not None and (now["title"], now["steps"]) == (title, steps):
            return state
        if (None if now is None else now["revision"]) != base:
            raise TourChanged(state)
        # A step of a deleted page stays, and no step can be added to that page.
        gone, kept = (Counter(step["asset_id"] for step in some if step["asset_id"] not in pages) for some in (steps, now["steps"] if now else []))
        if gone - kept:
            raise Invalid("A step shows a page that the source does not have.")
        if sum(len(json.dumps(one)) for one in [steps, *(tour["steps"] for tour in state["tours"] if tour["id"] != tour_id)]) > SOURCE_MAX:
            raise TooManyTours
        values = {"tour_id": tour_id, "manifestation_id": manifestation_id, "title": title, "steps": json.dumps(steps)}
        if now is not None:
            scope.execute(_CHANGE_SQL, values)
        else:
            if not request_outcomes.first_time(scope, ctx, tour_id):
                raise TourChanged(state)
            if len(state["tours"]) >= TOURS_MAX:
                raise TooManyTours
            if scope.execute(_ADD_SQL, values).fetchone() is None:
                # Another source has a tour with this id.
                raise TourChanged(state)
        return _changed(scope, work_id, manifestation_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def delete(db: Database, ctx: RequestContext, work_id: str, tour_id: str, revision: int) -> dict[str, Any]:
    """Delete the tour that is at ``revision``; one that is gone already changes nothing. The tours as they are now."""

    def run(scope: LibraryScope) -> dict[str, Any]:
        manifestation_id = _held(scope, work_id)
        state = _state(scope, work_id, manifestation_id)
        now = next((one for one in state["tours"] if one["id"] == tour_id), None)
        if now is None:
            return state
        if now["revision"] != revision:
            raise TourChanged(state)
        scope.execute(_DELETE_SQL, {"manifestation_id": manifestation_id, "tour_id": tour_id})
        return _changed(scope, work_id, manifestation_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)
