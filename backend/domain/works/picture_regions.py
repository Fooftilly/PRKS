"""What a user marks and writes on the pages of a source of pictures (#2371): regions and transcriptions.

A region is a rectangle or a free shape on one picture, with a number, a color
and a comment. With a name it is a place on a map, which can also be a point
(:mod:`backend.domain.works.map_places` has its links). A transcription is the text of one picture. A client writes
either one whole and names the revision that it changed, so a repeated request
changes nothing and an edit never replaces another person's. Every write
answers all pages (:func:`pictures.pages_of`), with the regions of its own
picture: a page then shows the newest answer, and never puts one region of an
older answer into it.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any, LiteralString, Optional

from backend.db.database import Database, Isolation
from backend.domain import request_outcomes
from backend.domain.entity_ids import generate, is_distributed
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.search import text as search_text
from backend.domain.search.refresh import refresh_work_search
from backend.domain.settings.highlight_meanings import COLORS
from backend.domain.works import map_places, metadata, revisions
from backend.domain.works.pictures import Invalid, NoSuchPictures, pages_of

REGION_PREFIX = "RG"
PLACE_PREFIX = "PL"
REGIONS_MAX = 500
COMMENT_MAX = 5000
NAME_MAX = 200
TEXT_MAX = 100_000
NUMBERS_MAX = 1000
# Each change of a name or comment writes the search row of the file again, with those of all its pages.
MARKS_CHARS = 500_000
TEXTS_PAGES_MAX = 100
# One answer ends with the text that reaches this many characters.
TEXTS_CHARS = 500_000
# A tenth of a pixel in a picture that is 10,000 pixels wide.
_DIGITS = 5

_CONTROL_IN_COMMENT = re.compile("[\x00-\x09\x0b-\x1f\x7f\ud800-\udfff]")
_CONTROL_IN_NAME = re.compile("[\x00-\x1f\x7f\ud800-\udfff]")
_CONTROL_IN_TEXT = re.compile("[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]")

_PICTURE_SQL: LiteralString = """
SELECT m.work_id, m.id AS manifestation_id, m.primary_asset_id FROM prks.assets a
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind IN ('picture_file', 'iiif_picture')
"""
_REGION_SQL: LiteralString = """
SELECT shape, points, color, name, comment, revision FROM prks.picture_regions
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(region_id)s
"""
_COUNT_SQL: LiteralString = """
SELECT count(*) AS n FROM prks.picture_regions WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_MARKS_SQL: LiteralString = """
SELECT coalesce(sum(char_length(r.name) + char_length(r.comment)), 0) AS chars FROM prks.assets a
JOIN prks.picture_regions r ON r.library_id = a.library_id AND r.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s AND r.id <> %(region_id)s
"""
_ADD_SQL: LiteralString = """
INSERT INTO prks.picture_regions (library_id, id, asset_id, number, shape, points, color, name, place_id, comment)
SELECT %(library_id)s, %(region_id)s, %(asset_id)s, coalesce(max(number), 0) + 1, %(shape)s, %(points)s::jsonb, %(color)s,
       %(name)s, %(place_id)s, %(comment)s
FROM prks.picture_regions WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
ON CONFLICT (id) DO NOTHING
RETURNING id
"""
_CHANGE_SQL: LiteralString = """
UPDATE prks.picture_regions
SET shape = %(shape)s, points = %(points)s::jsonb, color = %(color)s, name = %(name)s,
    place_id = CASE WHEN %(name)s <> '' THEN coalesce(place_id, %(place_id)s) END,
    comment = %(comment)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(region_id)s
RETURNING id
"""
_NO_LINKS_SQL: LiteralString = """
DELETE FROM prks.place_links WHERE library_id = %(library_id)s AND region_id = %(region_id)s
"""
_DELETE_SQL: LiteralString = """
DELETE FROM prks.picture_regions WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND id = %(region_id)s
"""
_TEXT_SQL: LiteralString = """
SELECT text, revision FROM prks.picture_texts WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""
_WRITE_SQL: LiteralString = """
INSERT INTO prks.picture_texts AS held (library_id, asset_id, text) VALUES (%(library_id)s, %(asset_id)s, %(text)s)
ON CONFLICT (asset_id) DO UPDATE SET text = EXCLUDED.text, revision = held.revision + 1, updated_at = now()
WHERE held.library_id = %(library_id)s
"""
_TEXTS_SQL: LiteralString = """
SELECT asset_id, text, revision FROM (
  SELECT t.asset_id, t.text, t.revision, r.nth, sum(char_length(t.text)) OVER (ORDER BY r.nth) - char_length(t.text) AS before
  FROM prks.works w
  JOIN prks.assets a ON a.library_id = w.library_id AND a.manifestation_id = w.primary_manifestation_id
  JOIN prks.picture_pages p ON p.library_id = a.library_id AND p.asset_id = a.id
  JOIN prks.picture_texts t ON t.library_id = a.library_id AND t.asset_id = a.id
  JOIN unnest(%(asset_ids)s::text[]) WITH ORDINALITY AS r(asset_id, nth) ON r.asset_id = a.id
  WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s
) AS asked WHERE before < %(most)s ORDER BY nth
"""
_WORK_SQL: LiteralString = "SELECT 1 FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s"
# clock_timestamp(), because the Work is locked by now: of two changes, the later one has the later time.
_CHANGED_SQL: LiteralString = """
UPDATE prks.picture_pages SET updated_at = clock_timestamp() WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""


class TooManyRegions(Exception):
    """The picture has :data:`REGIONS_MAX` regions."""


class TooMuchText(Exception):
    """The names and comments on the pages of the file have :data:`MARKS_CHARS` characters."""


class _OnOtherMaps(Exception):
    """The command changes other maps too, so it has to lock them first."""


class RegionChanged(Exception):
    """The region is not the one that the client changed; ``pages`` has it as it is, or without it."""

    def __init__(self, pages: list[dict[str, Any]]) -> None:
        super().__init__("the region changed")
        self.pages = pages


class TextChanged(Exception):
    """Another text came first; ``now`` is that text with its revision, and ``pages`` are the pages."""

    def __init__(self, now: dict[str, Any], pages: list[dict[str, Any]]) -> None:
        super().__init__("the transcription changed")
        self.now = now
        self.pages = pages


def _hold(scope: LibraryScope, asset_id: str) -> dict[str, Any]:
    """The picture with its Work, which is locked: two new regions wait for each other, so their numbers differ."""
    found = scope.execute(_PICTURE_SQL, {"asset_id": asset_id}).fetchone()
    if found is None or not metadata.lock_work(scope, found["work_id"]):
        raise NoSuchPictures
    # Again, because the holder before could delete the picture or put another one first.
    row = scope.execute(_PICTURE_SQL, {"asset_id": asset_id}).fetchone()
    if row is None or row["work_id"] != found["work_id"]:
        raise NoSuchPictures
    return dict(row)


def _command(db: Database, ctx: RequestContext, region_id: str, run: Callable[[LibraryScope, bool], list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Run a change of a region. One that other maps show too locks all of them in one order, as the commands of
    :mod:`map_places` do. SERIALIZABLE runs it again when a map joined meanwhile; most regions are on one map, and
    their writers wait for each other instead.
    """
    try:
        return library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: run(scope, False))
    except _OnOtherMaps:
        def together(scope: LibraryScope) -> list[dict[str, Any]]:
            map_places.lock_maps(scope, region_id)
            return run(scope, True)

        return library_command(db, ctx, Capability.EDIT_LIBRARY, together, isolation=Isolation.SERIALIZABLE)


def _tell_peers(scope: LibraryScope, region_id: str, locked: bool) -> None:
    """The other maps show the name of the place, which the caller changes now. ``locked`` says that it has locked them."""
    if peers := map_places.peers_of(scope, region_id):
        if not locked:
            raise _OnOtherMaps
        map_places.tell(scope, peers)


def _changed(scope: LibraryScope, held: dict[str, Any], asset_id: str) -> list[dict[str, Any]]:
    scope.execute(_CHANGED_SQL, {"asset_id": asset_id})
    revisions.touch_works(scope, [held["work_id"]])
    return pages_of(scope, held["manifestation_id"], [asset_id])


def _revision(value: Any, least: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not least <= value < 2**53:
        raise Invalid("The revision is not valid.")
    return value


def _points(shape: Any, value: Any) -> list[float]:
    if shape not in ("rect", "free", "point"):
        raise Invalid("shape must be rect, free or point.")
    if not isinstance(value, list) or len(value) > NUMBERS_MAX or any(
            isinstance(one, bool) or not isinstance(one, (int, float)) or not 0 <= one <= 1 for one in value):
        raise Invalid(f"points must be a list of at most {NUMBERS_MAX} numbers from 0 to 1.")
    points = [round(float(one), _DIGITS) for one in value]
    if shape == "rect":
        if len(points) != 4 or points[0] >= points[2] or points[1] >= points[3]:
            raise Invalid("A rect has its upper left and its lower right corner.")
    elif shape == "point":
        if len(points) != 2:
            raise Invalid("A point has one x and one y.")
    elif len(points) < 6 or len(points) % 2:
        raise Invalid("A free shape has at least three points.")
    return points


def put_region(db: Database, ctx: RequestContext, asset_id: str, region_id: str, draft: dict[str, Any]) -> list[dict[str, Any]]:
    """Make the region, or change the one at ``draft["revision"]``, which is None for a new one; the pages as they are now."""
    if not is_distributed(region_id, REGION_PREFIX):
        raise Invalid("The id of a region is RG- and 32 hexadecimal digits.")
    color, comment = draft.get("color"), draft.get("comment")
    if color not in COLORS:
        raise Invalid("The color is not one that PRKS offers.")
    if not isinstance(comment, str) or len(comment.strip()) > COMMENT_MAX or _CONTROL_IN_COMMENT.search(comment):
        raise Invalid(f"comment must be text of at most {COMMENT_MAX} characters.")
    name = " ".join(written.split()) if isinstance(written := draft.get("name", ""), str) else None
    if name is None or len(name) > NAME_MAX or _CONTROL_IN_NAME.search(name):
        raise Invalid(f"name must be text of at most {NAME_MAX} characters.")
    if draft.get("shape") == "point" and not name:
        raise Invalid("A point needs a name.")
    wanted = {"shape": draft.get("shape"), "points": _points(draft.get("shape"), draft.get("points")), "color": color,
              "name": name, "comment": comment.strip()}
    base = None if draft.get("revision") is None else _revision(draft["revision"], 1)
    values = {**wanted, "points": json.dumps(wanted["points"]), "asset_id": asset_id, "region_id": region_id,
              "place_id": generate(PLACE_PREFIX) if name else None}

    def run(scope: LibraryScope, locked: bool) -> list[dict[str, Any]]:
        held = _hold(scope, asset_id)
        now = scope.execute(_REGION_SQL, values).fetchone()
        if now is not None and {name: now[name] for name in wanted} == wanted:
            return pages_of(scope, held["manifestation_id"], [asset_id])
        if (None if now is None else now["revision"]) != base:
            raise RegionChanged(pages_of(scope, held["manifestation_id"], [asset_id]))
        if now is None:
            if not request_outcomes.first_time(scope, ctx, region_id):
                raise RegionChanged(pages_of(scope, held["manifestation_id"], [asset_id]))
            count = scope.execute(_COUNT_SQL, values).fetchone()
            if count is not None and count["n"] >= REGIONS_MAX:
                raise TooManyRegions
        if len(name) + len(wanted["comment"]) > (0 if now is None else len(now["name"]) + len(now["comment"])):
            others = scope.execute(_MARKS_SQL, {**values, "manifestation_id": held["manifestation_id"]}).fetchone()
            if others is not None and others["chars"] + len(name) + len(wanted["comment"]) > MARKS_CHARS:
                raise TooMuchText
        if now is not None and now["name"] not in ("", name):
            _tell_peers(scope, region_id, locked)
        if scope.execute(_ADD_SQL if now is None else _CHANGE_SQL, values).fetchone() is None:
            # Another picture has a region with this id.
            raise RegionChanged(pages_of(scope, held["manifestation_id"], [asset_id]))
        if now is not None and now["name"] and not name:
            scope.execute(_NO_LINKS_SQL, values)
        if now is None or (now["name"], now["comment"]) != (name, wanted["comment"]):
            refresh_work_search(scope, [held["work_id"]])
        return _changed(scope, held, asset_id)

    return _command(db, ctx, region_id, run)


def delete_region(db: Database, ctx: RequestContext, asset_id: str, region_id: str, revision: int) -> list[dict[str, Any]]:
    """Delete the region that is at ``revision``; one that is gone already changes nothing. The pages as they are now."""

    def run(scope: LibraryScope, locked: bool) -> list[dict[str, Any]]:
        held = _hold(scope, asset_id)
        values = {"asset_id": asset_id, "region_id": region_id}
        now = scope.execute(_REGION_SQL, values).fetchone()
        if now is None:
            return pages_of(scope, held["manifestation_id"], [asset_id])
        if now["revision"] != revision:
            raise RegionChanged(pages_of(scope, held["manifestation_id"], [asset_id]))
        if now["name"]:
            _tell_peers(scope, region_id, locked)
        scope.execute(_DELETE_SQL, values)
        refresh_work_search(scope, [held["work_id"]])
        return _changed(scope, held, asset_id)

    return _command(db, ctx, region_id, run)


def write_text(db: Database, ctx: RequestContext, asset_id: str, text: Any, revision: Any) -> list[dict[str, Any]]:
    """Keep the transcription of a picture over the one at ``revision``, which is 0 before the first; the pages as they are now."""
    if isinstance(text, str):
        text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not isinstance(text, str) or len(text) > TEXT_MAX or _CONTROL_IN_TEXT.search(text):
        raise Invalid(f"text must have at most {TEXT_MAX} characters, and no control characters.")
    base = _revision(revision, 0)

    def run(scope: LibraryScope) -> list[dict[str, Any]]:
        held = _hold(scope, asset_id)
        row: Optional[Any] = scope.execute(_TEXT_SQL, {"asset_id": asset_id}).fetchone()
        now = {"text": "", "revision": 0} if row is None else dict(row)
        if now["text"] == text:
            return pages_of(scope, held["manifestation_id"], [asset_id])
        if now["revision"] != base:
            raise TextChanged(now, pages_of(scope, held["manifestation_id"], [asset_id]))
        scope.execute(_WRITE_SQL, {"asset_id": asset_id, "text": text})
        search_text.written_text_changed(scope, held["primary_asset_id"])
        return _changed(scope, held, asset_id)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def texts(db: Database, ctx: RequestContext, work_id: str, asset_ids: list[str]) -> list[dict[str, Any]]:
    """The transcriptions of these pages of a Work, in the order asked, up to :data:`TEXTS_CHARS`; the caller asks again for the rest."""
    if not 0 < len(asset_ids) <= TEXTS_PAGES_MAX or len(set(asset_ids)) != len(asset_ids):
        raise Invalid(f"pages must name 1 to {TEXTS_PAGES_MAX} different pages.")

    def read(scope: LibraryScope) -> list[dict[str, Any]]:
        values = {"work_id": work_id}
        if scope.execute(_WORK_SQL, values).fetchone() is None:
            raise NoSuchPictures
        return [dict(row) for row in scope.execute(_TEXTS_SQL, {**values, "asset_ids": asset_ids, "most": TEXTS_CHARS})]

    return library_query(db, ctx, read)
