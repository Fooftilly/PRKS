"""Sources whose pages stay on the server of a library (#2373).

:func:`describe` reads a manifest (:mod:`backend.domain.works.iiif_manifest`)
and changes nothing. :func:`add` reads it again and gives its pages to a Work
that has no file. Each page is an Asset of the kind ``iiif_picture`` with a row
in ``prks.picture_pages``, so regions, transcriptions, places and reading
places are those of any page. The pictures are asked for when somebody looks
at them (:mod:`backend.domain.works.iiif_images`). :func:`keep` stores one page
when the terms of the library let anyone keep it, and :func:`search` asks the
library for words in its text.

No request to a library runs inside a transaction.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any, LiteralString, Mapping, Optional, cast
from urllib.parse import parse_qsl, quote, urlsplit

from backend.db.database import Database
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects import lifecycle, media_files
from backend.domain.search import text as search_text
from backend.domain.works import iiif_images, iiif_manifest, metadata, revisions, source_rules
from backend.runtime import outbound
from backend.storage.objects import StorageBackend, StorageKey

HITS_MAX = 200
QUERY_MAX = 200

NOT_AN_ADDRESS = "IIIF_NOT_AN_ADDRESS"
WORK_NOT_FOUND = "ENTITY_NOT_FOUND"
WORK_HAS_FILE = "WORK_HAS_FILE"


class Refused(Exception):
    """Nothing changed; ``code`` says why."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class NoSuchPage(LookupError):
    """The Library has no such page that stays at a library."""


# -- reading a manifest -----------------------------------------------------------------

_NAMED_IN = re.compile(r"[?&#](?:manifest|manifestId|iiif-content|iiif_content)=([^&#]+)")


def manifest_address(typed: str) -> str:
    """The address of the manifest that ``typed`` names, itself or for a viewer; ``ValueError`` for none."""
    named = _NAMED_IN.search(typed.strip())
    if named:
        inner = parse_qsl("m=" + named.group(1))
        if inner and inner[0][1].startswith(("http://", "https://")):
            typed = inner[0][1]
    return outbound.site_url(re.sub(r"^http:", "https:", typed.strip()))


def describe(typed: str) -> tuple[str, iiif_manifest.Source]:
    """The address and what it says. :class:`Refused` for something else, ``iiif_images.Unavailable`` for no answer."""
    try:
        url = manifest_address(typed)
    except ValueError:
        raise Refused(NOT_AN_ADDRESS) from None
    try:
        return url, iiif_manifest.read(iiif_images.read_json(url, iiif_images.MANIFESTS))
    except iiif_manifest.NotAManifest as refused:
        raise Refused(refused.code) from None


# -- adding the pages -------------------------------------------------------------------

_SOURCE_SQL: LiteralString = """
SELECT manifest_url, holder, rights_url, rights_note, homepage, search_url, search_version, left_out FROM prks.iiif_sources
WHERE library_id = %(library_id)s AND manifestation_id = %(manifestation_id)s
"""
_ADD_SOURCE_SQL: LiteralString = """
INSERT INTO prks.iiif_sources (library_id, manifestation_id, manifest_url, holder, rights_url, rights_note, homepage,
                               search_url, search_version, left_out)
VALUES (%(library_id)s, %(manifestation_id)s, %(manifest_url)s, %(holder)s, %(rights_url)s, %(rights_note)s, %(homepage)s,
        %(search_url)s, %(search_version)s, %(left_out)s)
ON CONFLICT (manifestation_id) DO UPDATE
SET manifest_url = EXCLUDED.manifest_url, holder = EXCLUDED.holder, rights_url = EXCLUDED.rights_url,
    rights_note = EXCLUDED.rights_note, homepage = EXCLUDED.homepage, search_url = EXCLUDED.search_url,
    search_version = EXCLUDED.search_version, left_out = EXCLUDED.left_out, added_at = now()
WHERE prks.iiif_sources.library_id = %(library_id)s
"""
_ADD_ASSETS_SQL: LiteralString = """
INSERT INTO prks.assets (library_id, id, manifestation_id, work_id, kind, url, content_sha256)
SELECT %(library_id)s, one.id, %(manifestation_id)s, %(work_id)s, 'iiif_picture', one.url, one.sha256
FROM unnest(%(ids)s::text[], %(urls)s::text[], %(sha256s)s::text[]) AS one(id, url, sha256)
"""
_ADD_PAGES_SQL: LiteralString = """
INSERT INTO prks.picture_pages (library_id, asset_id, position, name, updated_at)
SELECT %(library_id)s, one.id, one.number - 1, one.name, clock_timestamp()
FROM unnest(%(ids)s::text[], %(names)s::text[]) WITH ORDINALITY AS one(id, name, number)
"""
_ADD_IMAGES_SQL: LiteralString = """
INSERT INTO prks.iiif_pages (library_id, asset_id, version, width, height, small_url, canvas, canvas_width, canvas_height, rights)
SELECT %(library_id)s, one.* FROM unnest(
  %(ids)s::text[], %(versions)s::int[], %(widths)s::int[], %(heights)s::int[], %(smalls)s::text[], %(canvases)s::text[],
  %(canvas_widths)s::int[], %(canvas_heights)s::int[], %(rights)s::text[]) AS one
"""
_FIRST_SQL: LiteralString = """
UPDATE prks.manifestations SET primary_asset_id = %(asset_id)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(manifestation_id)s
"""


def _sha256(address: str) -> str:
    return hashlib.sha256(address.encode("utf-8")).hexdigest()


def _has(scope: LibraryScope, row: Mapping[str, Any], url: str) -> bool:
    """Whether the Work has the pages of this manifest: its answer was lost, and the client asks again."""
    if row["asset_id"] is None:
        return False
    held = scope.execute(_SOURCE_SQL, {"manifestation_id": str(row["manifestation_id"])}).fetchone()
    if held is None or held["manifest_url"] != url or row["asset_kind"] not in media_files.PAGE_KINDS:
        raise Refused(WORK_HAS_FILE)
    return True


def _add(scope: LibraryScope, work_id: str, url: str, source: iiif_manifest.Source) -> None:
    row = metadata.target(scope, work_id, for_update=True)
    if row is None:
        raise Refused(WORK_NOT_FOUND)
    manifestation_id = str(row["manifestation_id"])
    if _has(scope, row, url):
        return
    ids = [generate("AS") for _page in source.pages]
    values: dict[str, Any] = {
        "work_id": work_id, "manifestation_id": manifestation_id, "ids": ids,
        "urls": [page.image for page in source.pages], "sha256s": [_sha256(page.image) for page in source.pages],
        "names": [page.name for page in source.pages], "versions": [page.version for page in source.pages],
        "widths": [page.width for page in source.pages], "heights": [page.height for page in source.pages],
        "smalls": [page.small for page in source.pages], "canvases": [page.canvas for page in source.pages],
        "canvas_widths": [page.canvas_width for page in source.pages],
        "canvas_heights": [page.canvas_height for page in source.pages], "rights": [page.rights for page in source.pages],
    }
    scope.execute(_ADD_SOURCE_SQL, {
        "manifestation_id": manifestation_id, "manifest_url": url, "holder": source.holder, "rights_url": source.rights_url,
        "rights_note": source.rights_note, "homepage": source.homepage, "search_url": source.search,
        "search_version": source.search_version, "left_out": source.left_out})
    for statement in (_ADD_ASSETS_SQL, _ADD_PAGES_SQL, _ADD_IMAGES_SQL):
        scope.execute(statement, values)
    scope.execute(_FIRST_SQL, {"manifestation_id": manifestation_id, "asset_id": ids[0]})
    for field, value in (("archive_name", source.holder), ("archive_collection", source.shelfmark)):
        if value and not metadata.stored_value(row, field):
            metadata.set_synced_field(scope, row, field, value)
    key = source_rules.scope_key(work_id)
    revisions.lock(scope, source_rules.SCOPE_TYPE, key)
    revisions.advance(scope, source_rules.SCOPE_TYPE, key)
    revisions.touch_works(scope, [work_id])


def add(db: Database, ctx: RequestContext, work_id: str, typed: str) -> None:
    """Give the Work the pages of a manifest. The same manifest again changes nothing."""
    try:
        url = manifest_address(typed)
    except ValueError:
        raise Refused(NOT_AN_ADDRESS) from None

    def held(scope: LibraryScope) -> bool:
        row = metadata.target(scope, work_id, for_update=False)
        if row is None:
            raise Refused(WORK_NOT_FOUND)
        return _has(scope, row, url)

    # The library is not asked again: it can be silent by now.
    if library_query(db, ctx, held, capability=Capability.EDIT_LIBRARY):
        return
    url, source = describe(url)
    library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: _add(scope, work_id, url, source))


def of_work(scope: LibraryScope, core: Mapping[str, Any]) -> Optional[dict[str, Any]]:
    """What a client shows of the library of a Work's pages (``projection.work_core``); None for other sources."""
    if core["source_kind"] != "pictures":
        return None
    row = scope.execute(_SOURCE_SQL, {"manifestation_id": core["primary_manifestation_id"]}).fetchone()
    return None if row is None else {
        "manifest_url": row["manifest_url"], "holder": row["holder"], "rights_url": row["rights_url"],
        "rights_note": row["rights_note"], "homepage": row["homepage"], "may_search": bool(row["search_url"]),
        "left_out": row["left_out"],
    }


# -- one page ---------------------------------------------------------------------------

_PAGE_SQL: LiteralString = """
SELECT a.url, a.work_id, i.version, i.width, i.height, i.small_url, i.rights, p.name, s.rights_url
FROM prks.assets a
JOIN prks.iiif_pages i ON i.library_id = a.library_id AND i.asset_id = a.id
JOIN prks.picture_pages p ON p.library_id = a.library_id AND p.asset_id = a.id
LEFT JOIN prks.iiif_sources s ON s.library_id = a.library_id AND s.manifestation_id = a.manifestation_id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind = 'iiif_picture'
"""


@dataclass(frozen=True)
class Page:
    work_id: str
    name: str
    picture: iiif_images.Picture
    may_keep: bool


def _page(row: Optional[Mapping[str, Any]]) -> Optional[Page]:
    return None if row is None else Page(
        str(row["work_id"]), str(row["name"]),
        iiif_images.Picture(str(row["url"]), int(row["version"]), int(row["width"]), int(row["height"]), str(row["small_url"])),
        iiif_manifest.may_keep(row["rights_url"] or "", row["rights"]))


def page(db: Database, ctx: RequestContext, asset_id: str,
         capability: Capability = Capability.READ_LIBRARY) -> Optional[Page]:
    """The page of the acting Library that stays at a library, or None."""
    return library_query(db, ctx, lambda scope: _page(scope.execute(_PAGE_SQL, {"asset_id": asset_id}).fetchone()),
                         capability=capability)


_LOCK_SQL: LiteralString = """
SELECT w.id FROM prks.works w JOIN prks.assets a ON a.library_id = w.library_id AND a.work_id = w.id
WHERE w.library_id = %(library_id)s AND a.id = %(asset_id)s
FOR NO KEY UPDATE OF w
"""
_HELD_SQL: LiteralString = """
SELECT a.work_id, m.primary_asset_id FROM prks.assets a
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s
"""
_KEEP_SQL: LiteralString = """
UPDATE prks.assets SET kind = 'picture_file', url = NULL, origin = 'web_capture', origin_url = url, captured_at = now(),
       storage_locator = %(locator)s, media_format = %(media_format)s, byte_size = %(size)s, ingest_sha256 = %(sha256)s,
       content_sha256 = %(sha256)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind = 'iiif_picture'
RETURNING id
"""
_KEPT_SQL: LiteralString = """
UPDATE prks.picture_pages SET updated_at = clock_timestamp() WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
"""


def keep(db: Database, ctx: RequestContext, storage: StorageBackend, asset_id: str, stored: lifecycle.StoredObject,
         media_format: str) -> str:
    """Make ``stored`` the file of the page; the Work. :class:`NoSuchPage`, and nothing changed, when the page went or has one."""

    def run(scope: LibraryScope) -> str:
        scope.execute(_LOCK_SQL, {"asset_id": asset_id})
        # A statement of its own, so that it sees what the last holder of the lock changed.
        held = scope.execute(_HELD_SQL, {"asset_id": asset_id}).fetchone()
        if held is None:
            raise NoSuchPage
        lifecycle.adopt(scope, storage, stored)
        done = scope.execute(_KEEP_SQL, {"asset_id": asset_id, "locator": stored.key.name, "media_format": media_format,
                                         "size": stored.size, "sha256": stored.sha256}).fetchone()
        if done is None:
            raise NoSuchPage
        scope.execute(_KEPT_SQL, {"asset_id": asset_id})
        if held["primary_asset_id"] == asset_id:
            # Its row of the text index names the hash of the page.
            search_text.written_text_changed(scope, asset_id)
        revisions.touch_works(scope, [str(held["work_id"])])
        return str(held["work_id"])

    return library_command(db, ctx, Capability.EDIT_LIBRARY, run)


def release(db: Database, ctx: RequestContext, key: Optional[StorageKey]) -> None:
    """Claim the bytes of a :func:`keep` that did not come to an end."""
    lifecycle.release_refused(lambda run: library_command(db, ctx, Capability.EDIT_LIBRARY, run), key)


# -- the text of the library ------------------------------------------------------------

_SEARCH_SQL: LiteralString = """
SELECT s.search_url, s.search_version FROM prks.works w
JOIN prks.iiif_sources s ON s.library_id = w.library_id AND s.manifestation_id = w.primary_manifestation_id
WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s AND s.search_url <> ''
"""
_CANVASES_SQL: LiteralString = """
SELECT i.canvas, i.asset_id, i.canvas_width, i.canvas_height FROM prks.works w
JOIN prks.assets a ON a.library_id = w.library_id AND a.manifestation_id = w.primary_manifestation_id
JOIN prks.iiif_pages i ON i.library_id = a.library_id AND i.asset_id = a.id
WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s AND i.canvas = ANY (%(canvases)s)
"""


def search(db: Database, ctx: RequestContext, work_id: str, words: str) -> Optional[dict[str, Any]]:
    """Where the library finds ``words`` in its text of the pages; None when the Work has no such search."""
    words = " ".join(words.split())[:QUERY_MAX]
    asked = library_query(db, ctx, lambda scope: scope.execute(_SEARCH_SQL, {"work_id": work_id}).fetchone())
    if asked is None:
        return None
    if not words:
        return {"hits": [], "more": False}
    url = str(asked["search_url"])
    answer = iiif_images.read_json(f"{url}{'&' if urlsplit(url).query else '?'}q={quote(words, safe='')}")
    found = iiif_manifest.read_hits(answer, int(asked["search_version"]))
    hits = found[:HITS_MAX]
    rows = library_query(db, ctx, lambda scope: scope.execute(_CANVASES_SQL, {
        "work_id": work_id, "canvases": sorted({hit.canvas for hit in hits})}).fetchall())
    pages = {str(row["canvas"]): row for row in rows}
    shown = [{"asset_id": pages[hit.canvas]["asset_id"], "before": hit.before, "match": hit.match, "after": hit.after,
              "box": _box(hit.box, cast("Mapping[str, Any]", pages[hit.canvas]))} for hit in hits if hit.canvas in pages]
    return {"hits": shown, "more": len(found) > HITS_MAX or iiif_manifest.has_more(answer)}


def _box(box: Optional[tuple[float, float, float, float]], canvas: Mapping[str, Any]) -> Optional[list[float]]:
    """Left, top, right and bottom as parts of the page."""
    wide, high = int(canvas["canvas_width"]), int(canvas["canvas_height"])
    if box is None or not wide or not high:
        return None
    left, top, width, height = box
    return [round(min(1.0, max(0.0, part)), 5) for part in (
        left / wide, top / high, (left + width) / wide, (top + height) / high)]
