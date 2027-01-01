"""Where each member stopped in a file (#730): ``prks.reading_places``.

The place is the page of a PDF, or the second of a recording (#2370), from 1.
In an e-book (#2374) it is the unpacked bytes of each section before and one more for each, and the character in the section.
The place in a source of pictures (#2371) is kept with its first page, and a
save names the picture itself: somebody can have changed the order since the
browser read it.

A place belongs to one member and one Asset, and it is not Library content:
a save needs ``KEEP_OWN_STATE``, which every role holds, and every statement
filters by the acting user. The newest place wins. A device that was offline
sends how long ago the page was read, so no answer depends on its clock.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext

# The largest whole number that a browser counts exactly.
PAGE_MAX = 2**53 - 1
# Ten years: an older place says nothing about where somebody reads now.
AGE_MAX_MS = 10 * 366 * 24 * 60 * 60 * 1000

# Fixed width in UTC, so a client can compare two of them as text.
_PLACE: LiteralString = """page, to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS read_at"""
_READ_SQL: LiteralString = (
    "SELECT " + _PLACE + " FROM prks.reading_places"
    " WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND user_id = %(user_id)s"
)
_HOLD_FILE_SQL: LiteralString = """
SELECT 1 FROM prks.assets WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind IN ('managed_file', 'media_file', 'video_file', 'picture_file', 'iiif_picture', 'book_file', 'text_file')
   FOR KEY SHARE
"""
# An arrangement holds the Work for update and then deletes Assets: the Work is held first here too, and the numbers stay the same until this place is kept.
_HOLD_PICTURES_SQL: LiteralString = """
SELECT a.manifestation_id FROM prks.assets a
JOIN prks.works w ON w.library_id = a.library_id AND w.primary_manifestation_id = a.manifestation_id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind IN ('picture_file', 'iiif_picture')
  FOR SHARE OF w
"""
_NUMBER_SQL: LiteralString = """
SELECT first_id, page FROM (
  SELECT p.asset_id, first_value(p.asset_id) OVER pages AS first_id, row_number() OVER pages AS page
  FROM prks.picture_pages p
  JOIN prks.assets a ON a.library_id = p.library_id AND a.id = p.asset_id
  WHERE p.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s
  WINDOW pages AS (ORDER BY p.position, p.asset_id COLLATE "C")
) numbered WHERE asset_id = %(asset_id)s
"""
_SAVE_SQL: LiteralString = """
INSERT INTO prks.reading_places AS held (library_id, asset_id, user_id, page, read_at)
VALUES (%(library_id)s, %(asset_id)s, %(user_id)s, %(page)s, now() - %(age_ms)s * interval '1 millisecond')
ON CONFLICT (asset_id, user_id) DO UPDATE
   SET page = CASE WHEN EXCLUDED.read_at >= held.read_at THEN EXCLUDED.page ELSE held.page END,
       read_at = GREATEST(EXCLUDED.read_at, held.read_at)
 WHERE held.library_id = %(library_id)s
RETURNING """ + _PLACE


_CLEAR_SQL: LiteralString = """
DELETE FROM prks.reading_places p USING prks.reading_places o
WHERE p.library_id = %(library_id)s AND p.asset_id = %(after)s
  AND o.library_id = p.library_id AND o.asset_id = %(before)s AND o.user_id = p.user_id
"""
# A browser takes a place only when its time is later than the one it knows. The smallest step tells it the
# new number, and any page that was really read later still wins.
_FOLLOW_SQL: LiteralString = """
UPDATE prks.reading_places
SET asset_id = %(after)s, page = coalesce((%(numbers)s::int[])[page], 1), read_at = read_at + interval '1 microsecond'
WHERE library_id = %(library_id)s AND asset_id = %(before)s
"""


class PlaceRefused(ValueError):
    """The page or its age is not a number the server can keep."""


class OtherReader(Exception):
    """The page was read by another account than the acting one."""


class NoSuchPdf(LookupError):
    """The Library has no such file."""


def place_of(scope: LibraryScope, asset_id: str) -> Optional[dict[str, Any]]:
    """The acting user's place in ``asset_id``: ``{page, read_at}``, or ``None``."""
    if scope.actor is None:
        return None
    row = scope.execute(_READ_SQL, {"asset_id": asset_id, "user_id": scope.actor}).fetchone()
    return None if row is None else dict(row)


def follow(scope: LibraryScope, before: str, after: str, numbers: list[int]) -> None:
    """Every member's place in a source of pictures, when its first page or its order changed.

    ``numbers[n - 1]`` is the new number of page ``n``.
    """
    values = {"before": before, "after": after, "numbers": numbers}
    if after != before:
        scope.execute(_CLEAR_SQL, values)
    scope.execute(_FOLLOW_SQL, values)


def _whole(value: Any, name: str, least: int, most: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not least <= value <= most:
        raise PlaceRefused(f"{name} must be a whole number from {least} to {most}.")
    return value


def _where(scope: LibraryScope, asset_id: str) -> dict[str, Any]:
    """The Asset that keeps the place, and for a picture the number that it has now."""
    pictures = scope.execute(_HOLD_PICTURES_SQL, {"asset_id": asset_id}).fetchone()
    file = scope.execute(_HOLD_FILE_SQL, {"asset_id": asset_id}).fetchone()
    if file is None:
        raise NoSuchPdf
    if pictures is None:
        return {"asset_id": asset_id}
    row = scope.execute(_NUMBER_SQL, {"asset_id": asset_id, "manifestation_id": pictures["manifestation_id"]}).fetchone()
    if row is None:
        raise NoSuchPdf
    return {"asset_id": row["first_id"], "page": row["page"]}


def save(db: Database, ctx: RequestContext, asset_id: str, reader: Any, page: Any, age_ms: Any) -> dict[str, Any]:
    """Keep ``page``, which ``reader`` read ``age_ms`` ago, unless a newer place is kept; the place that is kept now.

    For a picture the page is the number that it has now.
    """
    values = {"page": _whole(page, "page", 1, PAGE_MAX), "age_ms": _whole(age_ms, "age_ms", 0, AGE_MAX_MS)}

    def run(scope: LibraryScope) -> dict[str, Any]:
        if scope.actor is None:
            raise AccessRefused(Refusal.FORBIDDEN)
        if reader != scope.actor:
            raise OtherReader
        row = scope.execute(_SAVE_SQL, {**values, **_where(scope, asset_id), "user_id": scope.actor}).fetchone()
        assert row is not None
        return dict(row)

    return library_command(db, ctx, Capability.KEEP_OWN_STATE, run)
