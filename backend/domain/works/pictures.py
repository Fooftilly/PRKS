"""The pages of a source that is made of pictures (#2371).

A page is an Asset of the Work's primary Manifestation with a row in
``prks.picture_pages``. New pages come from the Processing queue
(:mod:`backend.domain.processing.imports`) or stay on the server of a library
(:mod:`backend.domain.works.iiif_sources`). :func:`arrange` writes the order,
the turns and what is left in one step. The client sends the pages that it
shows, so it never undoes the change of another person, and a repeated request
changes nothing.
"""

from __future__ import annotations

from typing import Any, Iterable, LiteralString, Mapping, Optional

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects import lifecycle, media_files
from backend.domain.objects.content_url import asset_content_url
from backend.domain.search import text as search_text
from backend.domain.search.refresh import refresh_work_search
from backend.domain.works import iiif_manifest, map_places, metadata, reading_places, revisions
from backend.media.picture_tiles import TURNS
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey

PAGES_MAX = 2000

_PAGES_SQL: LiteralString = """
SELECT p.asset_id, p.turn, p.name, (extract(epoch FROM p.updated_at) * 1000000)::bigint AS changed, a.media_format, a.byte_size, a.content_sha256, a.storage_locator,
       coalesce(s.rights_url, '') AS source_rights, coalesce(i.rights, '') AS own_rights
FROM prks.picture_pages p
JOIN prks.assets a ON a.library_id = p.library_id AND a.id = p.asset_id
LEFT JOIN prks.iiif_pages i ON i.library_id = a.library_id AND i.asset_id = a.id
LEFT JOIN prks.iiif_sources s ON s.library_id = a.library_id AND s.manifestation_id = a.manifestation_id
WHERE p.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s
ORDER BY p.position, p.asset_id COLLATE "C"
"""
_REGIONS_SQL: LiteralString = """
SELECT r.asset_id, r.id, r.number, r.shape, r.points, r.color, r.name, r.comment, r.revision
FROM prks.picture_regions r
JOIN prks.assets a ON a.library_id = r.library_id AND a.id = r.asset_id
WHERE r.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s
  AND (%(shown)s::text[] IS NULL OR r.asset_id = ANY (%(shown)s))
ORDER BY r.asset_id COLLATE "C", r.number
"""
_TEXTS_SQL: LiteralString = """
SELECT t.asset_id, t.revision FROM prks.picture_texts t
JOIN prks.assets a ON a.library_id = t.library_id AND a.id = t.asset_id
WHERE t.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s
"""
_ROOM_SQL: LiteralString = """
SELECT count(*) AS n, coalesce(max(p.position) + 1, 0) AS position FROM prks.picture_pages p
JOIN prks.assets a ON a.library_id = p.library_id AND a.id = p.asset_id
WHERE p.library_id = %(library_id)s AND a.manifestation_id = %(manifestation_id)s
"""
# clock_timestamp(), because the Work is locked by now: of two writes, the later one has the later time.
_ADD_SQL: LiteralString = """
INSERT INTO prks.picture_pages (library_id, asset_id, position, name, updated_at)
VALUES (%(library_id)s, %(asset_id)s, %(position)s, %(name)s, clock_timestamp())
"""
_PLACE_SQL: LiteralString = """
UPDATE prks.picture_pages p SET position = wanted.position, turn = wanted.turn, updated_at = clock_timestamp()
FROM unnest(%(asset_ids)s::text[], %(turns)s::int[]) WITH ORDINALITY AS wanted(asset_id, turn, position)
WHERE p.library_id = %(library_id)s AND p.asset_id = wanted.asset_id
"""
_FIRST_SQL: LiteralString = """
UPDATE prks.manifestations SET primary_asset_id = %(asset_id)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(manifestation_id)s
"""
_REMOVE_SQL: LiteralString = "DELETE FROM prks.assets WHERE library_id = %(library_id)s AND id = ANY (%(asset_ids)s)"

_STORED_NAME_SQL: LiteralString = """
SELECT storage_locator FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind = 'picture_file'
"""

_COVER_SQL: LiteralString = """
SELECT a.id, a.storage_locator, p.turn
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
JOIN prks.picture_pages p ON p.library_id = m.library_id AND p.asset_id = m.primary_asset_id
JOIN prks.assets a ON a.library_id = p.library_id AND a.id = p.asset_id
WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s
"""


class Invalid(ValueError):
    """Pages that no source can have."""


class NoSuchPictures(LookupError):
    """The Library has no such Work, or it is not made of pictures."""


class PagesChanged(Exception):
    """The pages are not the ones that the client changed; ``now`` is what they are."""

    def __init__(self, now: list[dict[str, Any]]) -> None:
        super().__init__("the pages changed")
        self.now = now


def pages_of(scope: LibraryScope, manifestation_id: str, concerned: Optional[Iterable[str]] = None) -> list[dict[str, Any]]:
    """The pages in order, as a client reads them, with what is marked on each: on all, or on the Assets
    that ``concerned`` names. ``regions`` is None for the others, which can hold very many.
    """
    shown = None if concerned is None else sorted(concerned)
    values = {"manifestation_id": manifestation_id, "shown": shown}
    # Before the regions: a change between the two reads then has a later time than these pages say.
    pages = scope.execute(_PAGES_SQL, values).fetchall()
    places = map_places.of_manifestation(scope, manifestation_id, shown)
    regions: dict[str, list[dict[str, Any]]] = {}
    for row in scope.execute(_REGIONS_SQL, values):
        region = {**row, **(places.get(row["id"]) or {"links": [], "same": [], "same_total": 0})}
        regions.setdefault(region.pop("asset_id"), []).append(region)
    texts = {row["asset_id"]: row["revision"] for row in scope.execute(_TEXTS_SQL, values)}
    return [{
        "asset_id": row["asset_id"],
        "url": None if row["storage_locator"] is None else asset_content_url(row["asset_id"], row["content_sha256"]),
        "name": row["name"],
        "format": row["media_format"],
        "byte_size": row["byte_size"],
        "turn": row["turn"],
        "changed": row["changed"],
        "may_keep": row["storage_locator"] is None and iiif_manifest.may_keep(row["source_rights"], row["own_rights"]),
        "regions": regions.get(row["asset_id"], []) if shown is None or row["asset_id"] in shown else None,
        "transcription_revision": texts.get(row["asset_id"], 0),
    } for row in pages]


def of_work(scope: LibraryScope, core: Mapping[str, Any]) -> Optional[list[dict[str, Any]]]:
    """The pages of a Work's core row (``projection.work_core``); None for another file."""
    return pages_of(scope, core["primary_manifestation_id"]) if core["source_kind"] == "pictures" else None


def pages_of_work(db: Database, ctx: RequestContext, work_id: str) -> list[dict[str, Any]]:
    def read(scope: LibraryScope) -> list[dict[str, Any]]:
        row = metadata.target(scope, work_id, for_update=False)
        return [] if row is None else pages_of(scope, str(row["manifestation_id"]))

    return library_query(db, ctx, read)


def stored_name(db: Database, ctx: RequestContext, asset_id: str) -> Optional[str]:
    """The storage key name of a picture of the acting Library, or None."""

    def read(scope: LibraryScope) -> Optional[str]:
        row = scope.execute(_STORED_NAME_SQL, {"asset_id": asset_id}).fetchone()
        return None if row is None else str(row["storage_locator"])

    return library_query(db, ctx, read)


def cover(db: Database, ctx: RequestContext, work_id: str) -> Optional[tuple[str, Optional[str], int]]:
    """The Asset, the storage key name (None: the page stays at a library) and the turn of the first page, or None for another Work."""

    def read(scope: LibraryScope) -> Optional[tuple[str, Optional[str], int]]:
        row = scope.execute(_COVER_SQL, {"work_id": work_id}).fetchone()
        return None if row is None else (str(row["id"]), row["storage_locator"], int(row["turn"]))

    return library_query(db, ctx, read)


def room(scope: LibraryScope, manifestation_id: str, more: int) -> Optional[int]:
    """The position of the first of ``more`` new pages, or None when they are too many. The caller holds the Work."""
    (row,) = scope.execute(_ROOM_SQL, {"manifestation_id": manifestation_id})
    return None if row["n"] + more > PAGES_MAX else int(row["position"])


def add_page(scope: LibraryScope, asset_id: str, position: int, name: str) -> None:
    """Make the new Asset a page. The caller holds the Work, or has just made it."""
    scope.execute(_ADD_SQL, {"asset_id": asset_id, "position": position, "name": name})


def _arrangement(value: Any, what: str) -> list[tuple[str, int]]:
    if not isinstance(value, list) or not 1 <= len(value) <= PAGES_MAX:
        raise Invalid(f"{what} must be a list of 1 to {PAGES_MAX} pages.")
    found: list[tuple[str, int]] = []
    for page in value:
        asset_id, turn = (page.get("asset_id"), page.get("turn")) if isinstance(page, dict) else (None, None)
        if not isinstance(asset_id, str) or type(turn) is not int or turn not in TURNS:
            raise Invalid(f"A page of {what} needs asset_id, and turn as 0, 90, 180 or 270.")
        found.append((asset_id, turn))
    if len({asset_id for asset_id, _turn in found}) != len(found):
        raise Invalid(f"{what} names a page twice.")
    return found


def _numbers(before: list[str], after: list[str]) -> list[int]:
    """The new number of each old page. For a deleted page it is the number of the next page that stays, or the last."""
    places = {asset_id: number for number, asset_id in enumerate(after, 1)}
    numbers, following = [0] * len(before), len(after)
    for at in range(len(before) - 1, -1, -1):
        following = places.get(before[at], following)
        numbers[at] = following
    return numbers


def arrange(db: Database, ctx: RequestContext, work_id: str, base: Any, pages: Any) -> list[dict[str, Any]]:
    """Change the pages from ``base`` to ``pages``; what they are now. A page that is left out is deleted,
    unless something on it changed after the ``changed`` that ``base`` has: the user did not see that.
    """
    held, wanted = _arrangement(base, "base"), _arrangement(pages, "pages")
    if not {asset_id for asset_id, _turn in wanted} <= {asset_id for asset_id, _turn in held}:
        raise Invalid("pages names a page that base does not have.")
    kept = [asset_id for asset_id, _turn in wanted]
    seen = {page["asset_id"]: page.get("changed") for page in base if page["asset_id"] not in kept}
    if any(type(changed) is not int for changed in seen.values()):
        raise Invalid("A page of base that is deleted needs changed.")

    def run(scope: LibraryScope, locked: bool) -> list[dict[str, Any]]:
        row = metadata.target(scope, work_id, for_update=True)
        if row is None or row["asset_kind"] not in media_files.PAGE_KINDS:
            raise NoSuchPictures
        manifestation: dict[str, Any] = {"manifestation_id": row["manifestation_id"]}
        locators: dict[str, Optional[str]] = {str(page["asset_id"]): page["storage_locator"] for page in scope.execute(_PAGES_SQL, manifestation)}
        shown = pages_of(scope, manifestation["manifestation_id"])
        now = [(page["asset_id"], page["turn"]) for page in shown]
        if now == wanted:
            return shown
        if now != held or any(seen.get(page["asset_id"], page["changed"]) != page["changed"] for page in shown):
            raise PagesChanged(shown)
        # The other maps show the numbers of these pages.
        _own, others = map_places.shared(scope, work_id)
        if others and not locked:
            raise map_places.OnOtherMaps
        # First, because the Manifestation holds its primary Asset.
        scope.execute(_FIRST_SQL, {**manifestation, "asset_id": kept[0]})
        scope.execute(_PLACE_SQL, {"asset_ids": kept, "turns": [turn for _asset_id, turn in wanted]})
        # Before the delete, which takes the places of a first page along.
        reading_places.follow(scope, shown[0]["asset_id"], kept[0], _numbers([one for one, _turn in held], kept))
        gone = sorted(locators.keys() - set(kept))
        if gone:
            scope.execute(_REMOVE_SQL, {"asset_ids": gone})
            search_text.drop_assets(scope, gone)
            for name in sorted(filter(None, map(locators.get, gone))):
                lifecycle.release(scope, StorageKey(NAMESPACE_ASSET_OBJECTS, name))
            if any(page["regions"] for page in shown if page["asset_id"] in gone):
                refresh_work_search(scope, [work_id])
        if any(page["transcription_revision"] for page in shown):
            for first in {shown[0]["asset_id"], kept[0]} - set(gone):
                search_text.written_text_changed(scope, first)
        if others:
            map_places.tell(scope, sorted(others))
        revisions.touch_works(scope, [work_id])
        return pages_of(scope, manifestation["manifestation_id"])

    return map_places.on_all_maps(db, ctx, lambda scope: map_places.shared(scope, work_id)[0], run)
