"""Places on maps (#2372): what each one leads to, and which of them are the same place.

A place is a named region of a picture (:mod:`backend.domain.works.picture_regions`).
Its links lead to Works, People, Concepts and Research Projects. A place that
is on several maps is one region on each, with an equal ``place_id``, and all
of them have the same links. A link is written to every one of them, so the
rest keep it when one map is deleted.

A command answers the pages of the picture it names, as the region commands
do. It locks every Work that it changes and runs SERIALIZABLE, because a
merge of Works or People reads the links as a set.
"""

from __future__ import annotations

from collections.abc import Callable, Collection
from typing import Any, Final, LiteralString, Optional, TypeVar

from backend.db.database import Database, Isolation
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.works import revisions

LINKS_MAX = 200
LISTED_MAX = 2000
# An answer about a picture names this many others of each place. The rest comes from :func:`listed`.
SAME_SHOWN = 20
_LINK_PREFIX = "PK"
_PLACE_PREFIX = "PL"

_TITLES: LiteralString = """
LEFT JOIN prks.works w ON w.library_id = l.library_id AND w.id = l.work_id
LEFT JOIN prks.manifestations wm ON wm.library_id = w.library_id AND wm.id = w.primary_manifestation_id
LEFT JOIN prks.persons p ON p.library_id = l.library_id AND p.id = l.person_id
LEFT JOIN prks.concepts c ON c.library_id = l.library_id AND c.id = l.concept_id
LEFT JOIN prks.research_projects rp ON rp.library_id = l.library_id AND rp.id = l.project_id
"""
# The regions of one place have equal links, so each one's own are all.
_LINKS_SQL: LiteralString = """
SELECT region_id, kind, id, title FROM (
  SELECT l.region_id,
         CASE WHEN l.work_id IS NOT NULL THEN 'work' WHEN l.person_id IS NOT NULL THEN 'person'
              WHEN l.concept_id IS NOT NULL THEN 'concept' ELSE 'project' END AS kind,
         coalesce(l.work_id, l.person_id, l.concept_id, l.project_id) AS id,
         coalesce(wm.title, w.title, btrim(p.first_name || ' ' || p.last_name), c.name, rp.title, '') AS title
  FROM prks.assets a
  JOIN prks.picture_regions r ON r.library_id = a.library_id AND r.asset_id = a.id
  JOIN prks.place_links l ON l.library_id = r.library_id AND l.region_id = r.id
""" + _TITLES + """
  WHERE a.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s AND (%(shown)s::text[] IS NULL OR a.id = ANY (%(shown)s))
) found
ORDER BY title COLLATE prks.name_order, id COLLATE "C"
"""
_WHERE_COLUMNS: LiteralString = """
WITH found AS (
SELECT r.id AS region_id, r.name, r.comment, r.number, r.asset_id, m.work_id, m.id AS manifestation_id, coalesce(m.title, w.title) AS title
"""
_WHERE_JOINS: LiteralString = """
JOIN prks.assets a ON a.library_id = r.library_id AND a.id = r.asset_id
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
JOIN prks.works w ON w.library_id = m.library_id AND w.primary_manifestation_id = m.id
"""
# The number of the page is that of its place in the order, as a reader counts.
_WHERE_PAGES: LiteralString = """
), numbered AS (
  SELECT e.asset_id, (row_number() OVER (PARTITION BY a.manifestation_id ORDER BY e.position, e.asset_id COLLATE "C"))::int AS page
  FROM prks.picture_pages e
  JOIN prks.assets a ON a.library_id = e.library_id AND a.id = e.asset_id
  WHERE e.library_id = %(library_id)s AND a.manifestation_id IN (SELECT manifestation_id FROM found)
)
SELECT f.*, n.page, count(*) OVER ()::int AS total FROM found f JOIN numbered n ON n.asset_id = f.asset_id
"""
_MINE_SQL: LiteralString = """
SELECT r.id, r.place_id FROM prks.assets a
JOIN prks.picture_regions r ON r.library_id = a.library_id AND r.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s AND r.place_id IS NOT NULL
  AND (%(shown)s::text[] IS NULL OR a.id = ANY (%(shown)s))
"""
# The first regions of each place, once for all of its regions on the map: of each pair of them it would be a square.
_SAME_SQL: LiteralString = """
WITH ranked AS (
  SELECT r.id AS region_id, r.name, r.asset_id, r.place_id, m.work_id, m.id AS manifestation_id, coalesce(m.title, w.title) AS title,
         count(*) OVER (PARTITION BY r.place_id)::int AS regions,
         row_number() OVER (PARTITION BY r.place_id ORDER BY coalesce(m.title, w.title) COLLATE prks.name_order, r.id COLLATE "C") AS nth
  FROM prks.picture_regions r
""" + _WHERE_JOINS + """
  WHERE r.library_id = %(library_id)s AND r.place_id = ANY (%(place_ids)s)
), found AS (
  SELECT * FROM ranked WHERE regions > 1 AND nth <= %(most)s
""" + _WHERE_PAGES + """
ORDER BY f.place_id COLLATE "C", f.nth
"""
KINDS: Final[dict[str, LiteralString]] = {
    "work": "work_id", "person": "person_id", "concept": "concept_id", "project": "project_id"}
_OF_RECORD_SQL: dict[str, LiteralString] = {
    kind: _WHERE_COLUMNS + """
FROM prks.picture_regions r
""" + _WHERE_JOINS + """
WHERE r.library_id = %(library_id)s AND r.place_id IN (
  SELECT g.place_id FROM prks.place_links l
  JOIN prks.picture_regions g ON g.library_id = l.library_id AND g.id = l.region_id
  WHERE l.library_id = %(library_id)s AND l.""" + column + """ = %(target_id)s)
""" + _WHERE_PAGES + """
ORDER BY f.title COLLATE prks.name_order, f.name COLLATE prks.name_order, f.region_id COLLATE "C"
LIMIT %(most)s OFFSET %(after)s
"""
    for kind, column in KINDS.items()
}
_ELSEWHERE_SQL: LiteralString = _WHERE_COLUMNS + """
FROM prks.picture_regions o
JOIN prks.picture_regions r ON r.library_id = o.library_id AND r.place_id = o.place_id AND r.id <> o.id
""" + _WHERE_JOINS + """
WHERE o.library_id = %(library_id)s AND o.id = %(target_id)s
""" + _WHERE_PAGES + """
ORDER BY f.title COLLATE prks.name_order, f.region_id COLLATE "C"
LIMIT %(most)s OFFSET %(after)s
"""
_ALL_SQL: LiteralString = _WHERE_COLUMNS + """
FROM prks.picture_regions r
""" + _WHERE_JOINS + """
WHERE r.library_id = %(library_id)s AND r.place_id IS NOT NULL
""" + _WHERE_PAGES + """
ORDER BY f.name COLLATE prks.name_order, f.title COLLATE prks.name_order, f.region_id COLLATE "C"
LIMIT %(most)s OFFSET %(after)s
"""

_LISTED_SQL: Final[dict[str, LiteralString]] = {**_OF_RECORD_SQL, "place": _ELSEWHERE_SQL}
LISTED_KINDS: Final[frozenset[str]] = frozenset(_LISTED_SQL)

# Every region of the places that the named ones belong to.
_REGIONS_SQL: LiteralString = """
SELECT r.id, r.place_id, r.asset_id, m.id AS manifestation_id, m.work_id
FROM prks.picture_regions r
JOIN prks.assets a ON a.library_id = r.library_id AND a.id = r.asset_id
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
WHERE r.library_id = %(library_id)s AND r.place_id IN (
  SELECT place_id FROM prks.picture_regions WHERE library_id = %(library_id)s AND id = ANY (%(region_ids)s))
ORDER BY r.id COLLATE "C"
"""
# The regions of the places of which one region has a link that another one lacks.
_UNEVEN_SQL: LiteralString = """
SELECT r.id, r.place_id FROM prks.picture_regions r
WHERE r.library_id = %(library_id)s AND r.place_id IN (
  SELECT g.place_id FROM prks.place_links l
  JOIN prks.picture_regions g ON g.library_id = l.library_id AND g.id = l.region_id
  JOIN prks.picture_regions o ON o.library_id = g.library_id AND o.place_id = g.place_id AND o.id <> g.id
  WHERE l.library_id = %(library_id)s AND NOT EXISTS (
    SELECT 1 FROM prks.place_links t WHERE t.library_id = l.library_id AND t.region_id = o.id
     AND (t.work_id, t.person_id, t.concept_id, t.project_id)
         IS NOT DISTINCT FROM (l.work_id, l.person_id, l.concept_id, l.project_id)))
ORDER BY r.id COLLATE "C"
"""
_LOCK_SQL: LiteralString = """
SELECT id FROM prks.works WHERE library_id = %(library_id)s AND id = ANY (%(work_ids)s) ORDER BY id COLLATE "C" FOR NO KEY UPDATE
"""
# A form or a deletion that did not see the new links is then refused.
_NEXT_SQL: LiteralString = """
UPDATE prks.picture_regions SET revision = revision + 1, updated_at = now() WHERE library_id = %(library_id)s AND id = ANY (%(region_ids)s)
"""
_CHANGED_SQL: LiteralString = """
UPDATE prks.picture_pages SET updated_at = clock_timestamp() WHERE library_id = %(library_id)s AND asset_id = ANY (%(asset_ids)s)
"""
_MAPS_SQL: LiteralString = """
SELECT r.asset_id, m.work_id FROM prks.picture_regions r
JOIN prks.assets a ON a.library_id = r.library_id AND a.id = r.asset_id
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
WHERE r.library_id = %(library_id)s AND r.id = ANY (%(region_ids)s)
"""
_PEERS_SQL: LiteralString = """
SELECT o.id FROM prks.picture_regions r
JOIN prks.picture_regions o ON o.library_id = r.library_id AND o.place_id = r.place_id AND o.asset_id <> r.asset_id
WHERE r.library_id = %(library_id)s AND r.id = %(region_id)s
"""
# The places of one map that other maps have too: its own regions of them, and those of the others.
_SHARED_SQL: LiteralString = """
SELECT r.id AS own, o.id AS other FROM prks.assets a
JOIN prks.picture_regions r ON r.library_id = a.library_id AND r.asset_id = a.id
JOIN prks.picture_regions o ON o.library_id = r.library_id AND o.place_id = r.place_id AND o.id <> r.id
JOIN prks.assets oa ON oa.library_id = o.library_id AND oa.id = o.asset_id AND oa.manifestation_id <> a.manifestation_id
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
WHERE a.library_id = %(library_id)s AND m.work_id = %(work_id)s
"""
_TARGET_SQL: dict[str, LiteralString] = {
    "work": "SELECT 1 FROM prks.works WHERE library_id = %(library_id)s AND id = %(target_id)s FOR KEY SHARE",
    "person": "SELECT 1 FROM prks.persons WHERE library_id = %(library_id)s AND id = %(target_id)s FOR KEY SHARE",
    "concept": "SELECT 1 FROM prks.concepts WHERE library_id = %(library_id)s AND id = %(target_id)s FOR KEY SHARE",
    "project": "SELECT 1 FROM prks.research_projects WHERE library_id = %(library_id)s AND id = %(target_id)s FOR KEY SHARE",
}
_HELD_SQL: LiteralString = """
SELECT region_id, work_id, person_id, concept_id, project_id FROM prks.place_links
WHERE library_id = %(library_id)s AND region_id = ANY (%(region_ids)s)
"""
_ADD_SQL: LiteralString = """
INSERT INTO prks.place_links (library_id, id, region_id, work_id, person_id, concept_id, project_id)
VALUES (%(library_id)s, %(id)s, %(region_id)s, %(work_id)s, %(person_id)s, %(concept_id)s, %(project_id)s)
"""
_REMOVE_SQL: dict[str, LiteralString] = {
    kind: "DELETE FROM prks.place_links WHERE library_id = %(library_id)s AND region_id = ANY (%(region_ids)s) AND "
          + column + " = %(target_id)s RETURNING region_id"
    for kind, column in KINDS.items()
}
_PLACE_SQL: LiteralString = """
UPDATE prks.picture_regions SET place_id = %(place_id)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = ANY (%(region_ids)s)
"""
_TWINS_SQL: dict[str, LiteralString] = {
    kind: "DELETE FROM prks.place_links s USING prks.place_links t WHERE s.library_id = %(library_id)s AND s." + column
          + " = %(source)s AND t.library_id = s.library_id AND t.region_id = s.region_id AND t." + column + " = %(target)s"
          + " RETURNING s.region_id"
    for kind, column in KINDS.items()
}
_MOVE_SQL: dict[str, LiteralString] = {
    kind: "UPDATE prks.place_links SET " + column + " = %(target)s WHERE library_id = %(library_id)s AND "
          + column + " = %(source)s RETURNING region_id"
    for kind, column in KINDS.items()
}

_T = TypeVar("_T")
_Target = tuple[Optional[str], Optional[str], Optional[str], Optional[str]]


class NoSuchPlace(LookupError):
    """The picture has no such place."""


class NoSuchTarget(LookupError):
    """The Library does not have the record or the other place."""


class OnOtherMaps(Exception):
    """The change reaches other maps, and their Works are not locked."""


class TooManyLinks(Exception):
    """The place has :data:`LINKS_MAX` links."""


_ELSEWHERE = ("region_id", "name", "work_id", "title", "page")


def _shown(row: Any) -> dict[str, Any]:
    return {name: row[name] for name in (*_ELSEWHERE, "number", "comment")}


def of_manifestation(scope: LibraryScope, manifestation_id: str, shown: Optional[list[str]]) -> dict[str, dict[str, Any]]:
    """Per place on the pictures ``shown``, or on all: its links, the first :data:`SAME_SHOWN` of the regions that are
    the same place, and how many of these there are."""
    values = {"manifestation_id": manifestation_id, "shown": shown}
    mine = {row["id"]: row["place_id"] for row in scope.execute(_MINE_SQL, values)}
    if not mine:
        return {}
    links: dict[str, list[Any]] = {}
    for row in scope.execute(_LINKS_SQL, values):
        links.setdefault(row["region_id"], []).append({name: row[name] for name in ("kind", "id", "title")})
    places: dict[str, list[Any]] = {}
    # One more, because a region does not name itself.
    for row in scope.execute(_SAME_SQL, {"place_ids": sorted(set(mine.values())), "most": SAME_SHOWN + 1}):
        places.setdefault(row["place_id"], []).append(row)
    found: dict[str, dict[str, Any]] = {}
    for region_id, place_id in mine.items():
        regions = places.get(place_id, [])
        others = [{name: row[name] for name in _ELSEWHERE} for row in regions if row["region_id"] != region_id]
        found[region_id] = {"links": links.get(region_id, []), "same": others[:SAME_SHOWN],
                            "same_total": regions[0]["regions"] - 1 if regions else 0}
    return found


def listed(db: Database, ctx: RequestContext, of: Optional[tuple[str, str]], most: int, after: int = 0) -> dict[str, Any]:
    """At most ``most`` places behind the first ``after``, and how many there are: those that lead to a record (``of``,
    its kind and id), the others that are the same as a place (``place`` and the id of its region), or all by name."""
    query, values = (_ALL_SQL, {}) if of is None else (_LISTED_SQL[of[0]], {"target_id": of[1]})

    def read(scope: LibraryScope) -> dict[str, Any]:
        rows = scope.execute(query, {**values, "most": most, "after": after}).fetchall()
        # Behind the last place there is no row to tell how many there are.
        first = rows or (scope.execute(query, {**values, "most": 1, "after": 0}).fetchall() if after else [])
        return {"places": [_shown(row) for row in rows], "total": first[0]["total"] if first else 0}

    return library_query(db, ctx, read)


def on_all_maps(db: Database, ctx: RequestContext, region_ids: Callable[[LibraryScope], Collection[str]],
                run: Callable[[LibraryScope, bool], _T]) -> _T:
    """Run a change of a map. ``run`` gets False first, and raises :class:`OnOtherMaps` when other maps show what it
    changes. It then runs again with the Works of every map that has one of the places locked, in the order of every
    command here. SERIALIZABLE runs it once more when a map joined meanwhile; most changes are on one map, and their
    writers wait for each other instead.
    """
    try:
        return library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: run(scope, False))
    except OnOtherMaps:
        def together(scope: LibraryScope) -> _T:
            rows = scope.execute(_REGIONS_SQL, {"region_ids": sorted(region_ids(scope))}).fetchall()
            scope.execute(_LOCK_SQL, {"work_ids": sorted({row["work_id"] for row in rows})}).fetchall()
            return run(scope, True)

        return library_command(db, ctx, Capability.EDIT_LIBRARY, together, isolation=Isolation.SERIALIZABLE)


def shared(scope: LibraryScope, work_id: str) -> tuple[set[str], set[str]]:
    """The regions of the Work whose place is on other maps too, and the regions there."""
    rows = scope.execute(_SHARED_SQL, {"work_id": work_id}).fetchall()
    return {row["own"] for row in rows}, {row["other"] for row in rows}


def _hold(scope: LibraryScope, asset_id: str, region_id: str, other: Optional[str] = None) -> tuple[Any, list[Any]]:
    """The named region, and every region of its place and of the place of ``other``. Their Works are locked."""
    ids = [region_id] if other is None else [region_id, other]
    rows = scope.execute(_REGIONS_SQL, {"region_ids": ids}).fetchall()
    own = next((row for row in rows if row["id"] == region_id and row["asset_id"] == asset_id), None)
    if own is None:
        raise NoSuchPlace
    scope.execute(_LOCK_SQL, {"work_ids": sorted({row["work_id"] for row in rows})}).fetchall()
    return own, rows


def renew(scope: LibraryScope, region_ids: Collection[str]) -> None:
    """The links of the regions changed, or where else their place is."""
    if region_ids:
        ids = sorted(region_ids)
        tell(scope, ids)
        scope.execute(_NEXT_SQL, {"region_ids": ids})


def peers_of(scope: LibraryScope, region_id: str) -> list[str]:
    """The regions of the same place on other pictures, which show its name."""
    return [row["id"] for row in scope.execute(_PEERS_SQL, {"region_id": region_id})]


def tell(scope: LibraryScope, region_ids: list[str]) -> None:
    """The pages and Works of the regions are newer than what was answered before."""
    maps = scope.execute(_MAPS_SQL, {"region_ids": region_ids}).fetchall()
    # It locks the Works, and the later change then has the later time.
    revisions.touch_works(scope, [row["work_id"] for row in maps])
    scope.execute(_CHANGED_SQL, {"asset_ids": sorted({row["asset_id"] for row in maps})})


def _changed(scope: LibraryScope, own: Any, regions: list[Any]) -> list[dict[str, Any]]:
    from backend.domain.works.pictures import pages_of

    renew(scope, [row["id"] for row in regions])
    return pages_of(scope, own["manifestation_id"], [own["asset_id"]])


def _give(scope: LibraryScope, regions: list[Any], more: Optional[_Target] = None, *, limited: bool = True) -> set[str]:
    """Every region gets the links of all of them, and ``more``. Which ones got one."""
    held: dict[str, set[_Target]] = {row["id"]: set() for row in regions}
    for row in scope.execute(_HELD_SQL, {"region_ids": list(held)}):
        held[row["region_id"]].add((row["work_id"], row["person_id"], row["concept_id"], row["project_id"]))
    wanted = set().union(*held.values(), [] if more is None else [more])
    missing = [(region_id, target) for region_id, targets in held.items() for target in wanted - targets]
    if limited and missing and len(wanted) > LINKS_MAX:
        raise TooManyLinks
    for region_id, target in missing:
        scope.execute(_ADD_SQL, {"id": generate(_LINK_PREFIX), "region_id": region_id, **dict(zip(KINDS.values(), target))})
    return {region_id for region_id, _target in missing}


def add_link(db: Database, ctx: RequestContext, asset_id: str, region_id: str, kind: str, target_id: str) -> list[dict[str, Any]]:
    """Let the place lead to a record; one it leads to already changes nothing. The pages as they are now."""

    def run(scope: LibraryScope) -> list[dict[str, Any]]:
        own, regions = _hold(scope, asset_id, region_id)
        if scope.execute(_TARGET_SQL[kind], {"target_id": target_id}).fetchone() is None:
            raise NoSuchTarget
        work, person, concept, project = (target_id if name == kind else None for name in KINDS)
        return _changed(scope, own, regions if _give(scope, regions, (work, person, concept, project)) else [])

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run, isolation=Isolation.SERIALIZABLE)


def remove_link(db: Database, ctx: RequestContext, asset_id: str, region_id: str, kind: str, target_id: str) -> list[dict[str, Any]]:
    """Take a link from the place; one that is gone already changes nothing. The pages as they are now."""

    def run(scope: LibraryScope) -> list[dict[str, Any]]:
        own, regions = _hold(scope, asset_id, region_id)
        gone = scope.execute(_REMOVE_SQL[kind], {"region_ids": [row["id"] for row in regions], "target_id": target_id}).fetchall()
        return _changed(scope, own, regions if gone else [])

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run, isolation=Isolation.SERIALIZABLE)


def join(db: Database, ctx: RequestContext, asset_id: str, region_id: str, other: Optional[str]) -> list[dict[str, Any]]:
    """Say that the place is the one of the region ``other``, or with None that it is no other place. The pages as they are now."""

    def run(scope: LibraryScope) -> list[dict[str, Any]]:
        own, regions = _hold(scope, asset_id, region_id, other)
        if other is None:
            if len(regions) > 1:
                scope.execute(_PLACE_SQL, {"place_id": generate(_PLACE_PREFIX), "region_ids": [region_id]})
                return _changed(scope, own, regions)
            return _changed(scope, own, [])
        there = next((row for row in regions if row["id"] == other), None)
        if there is None:
            raise NoSuchTarget
        if there["place_id"] == own["place_id"]:
            return _changed(scope, own, [])
        scope.execute(_PLACE_SQL, {"place_id": there["place_id"], "region_ids": [row["id"] for row in regions]})
        _give(scope, regions)
        return _changed(scope, own, regions)

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run, isolation=Isolation.SERIALIZABLE)


def level_links(scope: LibraryScope) -> set[str]:
    """Every region of a place on several maps gets the links of all of them. Which ones got one. The caller is the bring-back run."""
    places: dict[str, list[Any]] = {}
    for row in scope.execute(_UNEVEN_SQL):
        places.setdefault(row["place_id"], []).append(row)
    return set().union(*(_give(scope, regions, limited=False) for regions in places.values()))


def move_links(scope: LibraryScope, kind: str, source: str, target: str) -> None:
    """The links to a Work or Person that is merged away lead to the one that is kept. The caller is the merge."""
    pair = {"source": source, "target": target}
    renew(scope, {row["region_id"] for query in (_TWINS_SQL[kind], _MOVE_SQL[kind]) for row in scope.execute(query, pair).fetchall()})
