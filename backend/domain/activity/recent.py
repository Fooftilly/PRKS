"""The records a member opened last and their last searches (#2389).

Every row belongs to one member: a change needs ``KEEP_OWN_STATE``, which every
role holds, and every statement filters by the acting user. A device that was
offline sends how long ago something happened, so no answer depends on its
clock. The tables are in ``backend/db/schema/196_recent_activity.sql``.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, LiteralString

from backend.db.database import Database
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.saved_views.rules import SavedViewError, normalize_saved_view_search

RECORDS_KEPT = 30
SEARCHES_KEPT = 10
# The largest value of the column.
RESULTS_MAX = 2**31 - 1
# Ten years: an older entry says nothing about what somebody did last.
AGE_MAX_MS = 10 * 366 * 24 * 60 * 60 * 1000

_RECORDS_SQL: LiteralString = """
SELECT r.type, r.record_id AS id, COALESCE(w.title, p.title) AS title, place.page,
       to_char(r.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
  FROM prks.recent_records r
  LEFT JOIN prks.works w ON r.type = 'work' AND w.library_id = %(library_id)s AND w.id = r.record_id
  LEFT JOIN prks.manifestations m ON m.library_id = %(library_id)s AND m.id = w.primary_manifestation_id
  LEFT JOIN prks.reading_places place
    ON place.library_id = %(library_id)s AND place.asset_id = m.primary_asset_id AND place.user_id = %(user_id)s
  LEFT JOIN prks.research_projects p ON r.type = 'project' AND p.library_id = %(library_id)s AND p.id = r.record_id
 WHERE r.library_id = %(library_id)s AND r.user_id = %(user_id)s AND COALESCE(w.id, p.id) IS NOT NULL
 ORDER BY r.opened_at DESC, r.type, r.record_id
"""
_SEARCHES_SQL: LiteralString = """
SELECT mode, q, tag, author, publisher, copy_kind, copy_place, results,
       to_char(searched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
  FROM prks.recent_searches
 WHERE library_id = %(library_id)s AND user_id = %(user_id)s
 ORDER BY searched_at DESC, search_md5
"""
_KEEPS_SQL: LiteralString = (
    "SELECT keeps_searches, to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')"
    " AS changed_at FROM prks.recent_activity WHERE library_id = %(library_id)s AND user_id = %(user_id)s")
# The first statement of a change: the row lock orders the member's changes.
_CHANGE_SQL: LiteralString = """
INSERT INTO prks.recent_activity AS held (library_id, user_id, keeps_searches, searches_cleared_at, changed_at)
VALUES (%(library_id)s, %(user_id)s, COALESCE(%(keep)s::boolean, true),
        CASE WHEN NOT %(keep)s::boolean THEN now()
             ELSE now() - %(clear_age_ms)s::bigint * interval '1 millisecond' END,
        clock_timestamp())
ON CONFLICT (library_id, user_id) DO UPDATE
   SET keeps_searches = COALESCE(%(keep)s::boolean, held.keeps_searches),
       searches_cleared_at = GREATEST(held.searches_cleared_at, EXCLUDED.searches_cleared_at,
         CASE WHEN %(keep)s::boolean AND NOT held.keeps_searches
              THEN now() - %(keep_age_ms)s * interval '1 millisecond' END),
       changed_at = GREATEST(clock_timestamp(), held.changed_at + interval '1 microsecond')
"""
_OPENED_SQL: LiteralString = """
INSERT INTO prks.recent_records AS held (library_id, user_id, type, record_id, opened_at)
SELECT %(library_id)s, %(user_id)s, %(type)s, %(id)s, now() - %(age_ms)s * interval '1 millisecond'
 WHERE EXISTS (SELECT 1 FROM prks.works WHERE %(type)s = 'work' AND library_id = %(library_id)s AND id = %(id)s)
    OR EXISTS (SELECT 1 FROM prks.research_projects
                WHERE %(type)s = 'project' AND library_id = %(library_id)s AND id = %(id)s)
ON CONFLICT (library_id, user_id, type, record_id) DO UPDATE
   SET opened_at = GREATEST(EXCLUDED.opened_at, held.opened_at)
"""
_SEARCHED_SQL: LiteralString = """
INSERT INTO prks.recent_searches AS held (library_id, user_id, mode, q, tag, author, publisher, copy_kind, copy_place,
  results, searched_at)
SELECT %(library_id)s, %(user_id)s, %(mode)s, %(q)s, %(tag)s, %(author)s, %(publisher)s, %(copy_kind)s, %(copy_place)s,
       %(results)s,
       now() - %(age_ms)s * interval '1 millisecond'
  FROM prks.recent_activity m
 WHERE m.library_id = %(library_id)s AND m.user_id = %(user_id)s AND m.keeps_searches
   AND (m.searches_cleared_at IS NULL OR now() - %(age_ms)s * interval '1 millisecond' > m.searches_cleared_at)
ON CONFLICT (library_id, user_id, search_md5) DO UPDATE
   SET results = CASE WHEN EXCLUDED.searched_at >= held.searched_at THEN EXCLUDED.results ELSE held.results END,
       searched_at = GREATEST(EXCLUDED.searched_at, held.searched_at)
"""
_CLEAR_SQL: LiteralString = """
DELETE FROM prks.recent_searches s
 USING prks.recent_activity m
 WHERE m.library_id = %(library_id)s AND m.user_id = %(user_id)s
   AND s.library_id = %(library_id)s AND s.user_id = %(user_id)s AND s.searched_at <= m.searches_cleared_at
"""
_TRIM_RECORDS_SQL: LiteralString = """
DELETE FROM prks.recent_records r
 USING (SELECT type, record_id FROM prks.recent_records WHERE library_id = %(library_id)s AND user_id = %(user_id)s
         ORDER BY opened_at DESC, type, record_id OFFSET %(kept)s) old
 WHERE r.library_id = %(library_id)s AND r.user_id = %(user_id)s AND r.type = old.type AND r.record_id = old.record_id
"""
_TRIM_SEARCHES_SQL: LiteralString = """
DELETE FROM prks.recent_searches s
 USING (SELECT search_md5 FROM prks.recent_searches WHERE library_id = %(library_id)s AND user_id = %(user_id)s
         ORDER BY searched_at DESC, search_md5 OFFSET %(kept)s) old
 WHERE s.library_id = %(library_id)s AND s.user_id = %(user_id)s AND s.search_md5 = old.search_md5
"""


class ActivityRefused(ValueError):
    """The request holds a value the server cannot keep."""


class OtherMember(Exception):
    """The activity belongs to another account than the acting one."""


def _whole(value: Any, name: str, most: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= most:
        raise ActivityRefused(f"{name} must be a whole number from 0 to {most}.")
    return value


def _rows(value: Any, name: str, most: int) -> Sequence[dict[str, Any]]:
    if value is None:
        return ()
    if not isinstance(value, list) or len(value) > most or not all(isinstance(row, dict) for row in value):
        raise ActivityRefused(f"{name} must be a list of at most {most} entries.")
    return value


def _opened(row: dict[str, Any]) -> dict[str, Any]:
    record_type, record_id = row.get("type"), row.get("id")
    if record_type not in ("work", "project"):
        raise ActivityRefused("type must be work or project.")
    if not isinstance(record_id, str) or not record_id or len(record_id) > 100 or "\x00" in record_id:
        raise ActivityRefused("id must name a record.")
    return {"type": record_type, "id": record_id, "age_ms": _whole(row.get("age_ms"), "age_ms", AGE_MAX_MS)}


def _searched(row: dict[str, Any]) -> dict[str, Any]:
    try:
        search = normalize_saved_view_search(row.get("search"))
    except SavedViewError as refused:
        raise ActivityRefused(str(refused)) from None
    return {**search, "results": _whole(row.get("results"), "results", RESULTS_MAX),
            "age_ms": _whole(row.get("age_ms"), "age_ms", AGE_MAX_MS)}


def _listed(scope: LibraryScope) -> dict[str, Any]:
    if scope.actor is None:
        raise AccessRefused(Refusal.FORBIDDEN)
    mine = {"user_id": scope.actor}
    keeps = scope.execute(_KEEPS_SQL, mine).fetchone()
    return {
        "user_id": scope.actor,
        "records": [dict(row) for row in scope.execute(_RECORDS_SQL, mine).fetchall()],
        "searches": [
            {"search": {name: row[name] for name in (
                "mode", "q", "tag", "author", "publisher", "copy_kind", "copy_place")},
             "results": row["results"], "at": row["at"]}
            for row in scope.execute(_SEARCHES_SQL, mine).fetchall()],
        "keep_searches": bool(keeps is None or keeps["keeps_searches"]),
        "changed_at": keeps["changed_at"] if keeps else "",
    }


def listed(db: Database, ctx: RequestContext) -> dict[str, Any]:
    """What the acting member did last, the newest first. A record that is gone is left out."""
    return library_query(db, ctx, _listed)


def update(db: Database, ctx: RequestContext, change: dict[str, Any]) -> dict[str, Any]:
    """Add what the member did, after an asked-for clear; the list as it is then."""
    opened = [_opened(row) for row in _rows(change.get("opened"), "opened", RECORDS_KEPT)]
    searched = [_searched(row) for row in _rows(change.get("searched"), "searched", SEARCHES_KEPT)]
    cleared = change.get("cleared_age_ms")
    clear_age = None if cleared is None else _whole(cleared, "cleared_age_ms", AGE_MAX_MS)
    keep_age = _whole(change.get("keep_age_ms") or 0, "keep_age_ms", AGE_MAX_MS)
    keep = change.get("keep_searches")
    if keep is not None and not isinstance(keep, bool):
        raise ActivityRefused("keep_searches must be true or false.")

    def run(scope: LibraryScope) -> dict[str, Any]:
        if scope.actor is None:
            raise AccessRefused(Refusal.FORBIDDEN)
        if change.get("user_id") != scope.actor:
            raise OtherMember
        mine = {"user_id": scope.actor}
        scope.execute(_CHANGE_SQL, {**mine, "keep": keep, "keep_age_ms": keep_age, "clear_age_ms": clear_age})
        scope.execute(_CLEAR_SQL, mine)
        for row in opened:
            scope.execute(_OPENED_SQL, {**mine, **row})
        for row in searched:
            scope.execute(_SEARCHED_SQL, {**mine, **row})
        scope.execute(_TRIM_RECORDS_SQL, {**mine, "kept": RECORDS_KEPT})
        scope.execute(_TRIM_SEARCHES_SQL, {**mine, "kept": SEARCHES_KEPT})
        return _listed(scope)

    return library_command(db, ctx, Capability.KEEP_OWN_STATE, run)
