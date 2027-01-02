"""Works of this Library that look like the one being added (#2245).

``POST /api/works/alike`` asks while the form is open. An answer is advice:
nothing is stored, refused or merged. Up to :data:`LIMIT` Works, the surest
first:

- ``file``: the Work holds the same bytes as the uploaded PDF;
- ``same``: the same DOI, ISBN or video, or the same title and the same first
  author or year;
- ``similar``: a title a few letters away, and the same first author or year.

PostgreSQL narrows the candidates and :func:`alike` decides. Parts of one
work look alike to a letter count, so a number, a Roman numeral and a single
letter must be equal, and so must a volume or an issue both records give.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, LiteralString, Literal, Optional, cast

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.sources import registry
from backend.domain.sources.interface import Source
from backend.domain.works import player_sites
from backend.domain.works.publication import Citation, identifier_keys
from backend.domain.works.video_sites import SITES, read_video

LIMIT = 3
_CANDIDATES = 50
# From this length on, every title `similar_titles` accepts passes the trigram limit.
_SHORT_TITLE = 16

Match = Literal["file", "same", "similar"]

# The names of `role_rules.creators`, for the Work `w` and its Manifestation `m`.
LINKED_CREATORS: LiteralString = """
LEFT JOIN LATERAL (
  SELECT coalesce(array_agg(c.name ORDER BY c.order_index, c.seq) FILTER (WHERE c.role_type = 'Author'),
                  array_agg(c.name ORDER BY c.order_index, c.seq) FILTER (WHERE c.role_type = 'Interviewee')) AS names
  FROM (
    SELECT r.role_type, r.order_index, r.seq,
           coalesce(r.credit_name, concat_ws(' ', nullif(p.first_name, ''), nullif(p.last_name, ''))) AS name
    FROM prks.roles r
    JOIN prks.persons p ON p.library_id = r.library_id AND p.id = r.person_id
    WHERE r.library_id = w.library_id AND r.work_id = w.id
      AND (r.manifestation_id IS NULL OR r.manifestation_id = m.id)
  ) c
) a ON true
"""
_WORK: LiteralString = """
SELECT w.id, coalesce(m.title, w.title) AS title, w.author_text, m.year, m.published_date,
       m.doi, m.isbn, m.doc_type, m.volume, m.issue, a.names AS linked_authors,
       f.id AS folder_id, f.title AS folder_title
FROM prks.works w
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
""" + LINKED_CREATORS + """LEFT JOIN prks.folder_files ff ON ff.library_id = w.library_id AND ff.work_id = w.id
LEFT JOIN prks.folders f ON f.library_id = ff.library_id AND f.id = ff.folder_id
WHERE w.library_id = %(library_id)s
"""
_SAME_FILE: LiteralString = _WORK + """
  AND EXISTS (
    SELECT 1 FROM prks.processing_items i
    JOIN prks.assets s ON s.library_id = i.library_id
     AND (s.content_sha256 = i.sha256 OR s.ingest_sha256 = i.sha256)
    WHERE i.library_id = %(library_id)s AND i.id = %(item_id)s AND s.work_id = w.id)
ORDER BY w.created_at, w.id
LIMIT %(limit)s
"""
# Wider than the keys on purpose: a stored DOI can be a percent-encoded URL.
_SAME_IDENTIFIER: LiteralString = _WORK + """
  AND EXISTS (
    SELECT 1 FROM prks.manifestations v
    WHERE v.library_id = w.library_id AND v.work_id = w.id
      AND ((%(doi)s::text IS NOT NULL AND v.doi <> ''
            AND (strpos(lower(v.doi), %(doi)s::text) > 0 OR v.doi ~ '%%|[^ -~]'))
        OR (v.isbn <> '' AND EXISTS (
              SELECT 1 FROM unnest(%(isbn_digits)s::text[]) AS d
              WHERE strpos(upper(regexp_replace(v.isbn, '[^0-9Xx]', '', 'g')), d) > 0))))
ORDER BY w.created_at, w.id
"""
_VERSIONS: LiteralString = """
SELECT work_id, doi, isbn, doc_type FROM prks.manifestations
WHERE library_id = %(library_id)s AND work_id = ANY(%(work_ids)s::text[])
"""
_SAME_VIDEO: LiteralString = _WORK + """
  AND EXISTS (
    SELECT 1 FROM prks.assets s
    CROSS JOIN LATERAL (VALUES (s.provider, s.provider_id), (s.origin_source, s.origin_ref)) AS o (source, id)
    WHERE s.library_id = w.library_id AND s.work_id = w.id AND o.source = %(provider)s
      AND (o.id = ANY(%(provider_ids)s::text[]) OR starts_with(o.id, %(inside)s::text))
    UNION ALL
    SELECT 1 FROM prks.manifestations v
    WHERE v.library_id = w.library_id AND v.work_id = w.id AND v.url = ANY(%(pages)s::text[])
    UNION ALL
    SELECT 1 FROM prks.assets s
    WHERE s.library_id = w.library_id AND s.work_id = w.id AND s.origin_source = %(provider)s AND s.origin_ref ~ %(versions)s::text
    UNION ALL
    SELECT 1 WHERE w.id = ANY(%(named)s::text[])
)
ORDER BY w.created_at, w.id
LIMIT %(limit)s
"""
_THESE: LiteralString = _WORK + """
  AND w.id = ANY(%(work_ids)s::text[])
ORDER BY w.created_at, w.id
LIMIT %(limit)s
"""
# A file keeps the address or the DOI somebody gave it, in any form of the source, also percent-encoded.
# `_named` reads each one, so no limit may cut this list.
_ADDRESSES: LiteralString = """
SELECT v.work_id, v.url, v.doi FROM prks.manifestations v
WHERE v.library_id = %(library_id)s
  AND (strpos(lower(v.url), lower(%(name)s)) > 0 OR strpos(v.url, '%%') > 0
       OR strpos(lower(v.doi), lower(%(name)s)) > 0 OR strpos(v.doi, '%%') > 0)
"""
# Many files can share a title such as "Introduction": those of the author or year come before the limit.
# One swapped pair of letters leaves "Dune" and "Dnue" a single trigram in common, far below the % limit.
_NEAR_TITLE: LiteralString = _WORK + """
  AND w.id IN (
    SELECT s.work_id FROM derived.work_search s
    WHERE s.library_id = %(library_id)s AND (s.title_norm OPERATOR(ext.%%) prks.search_norm(%(title)s)
      OR (%(short)s AND char_length(s.title_norm) <= 64
          AND ext.similarity(s.title_norm, prks.search_norm(%(title)s)) > 0))
    ORDER BY EXISTS (SELECT 1 FROM unnest(%(authors)s::text[]) AS name
                     WHERE strpos(s.people_norm, prks.search_norm(name)) > 0)
          OR EXISTS (SELECT 1 FROM prks.works o CROSS JOIN unnest(%(authors)s::text[]) AS name
                     WHERE o.library_id = s.library_id AND o.id = s.work_id
                       AND strpos(prks.search_norm(o.author_text), prks.search_norm(name)) > 0)
          OR EXISTS (SELECT 1 FROM prks.manifestations y
                     WHERE y.library_id = s.library_id AND y.work_id = s.work_id AND %(year)s <> ''
                       AND strpos(coalesce(nullif(y.year, ''), y.published_date, ''), %(year)s) > 0) DESC,
             ext.similarity(s.title_norm, prks.search_norm(%(title)s)) DESC, s.work_id
    LIMIT %(candidates)s)
ORDER BY w.created_at, w.id
"""

_PART_RE = re.compile(r".*\d.*|[ivxlcdm]+|.", re.DOTALL)


def _edits(a: str, b: str, most: int) -> int:
    """Letters to add, drop, change or swap with a neighbour; ``most + 1`` when more than ``most``."""
    if abs(len(a) - len(b)) > most:
        return most + 1
    before: list[int] = []
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        before, last, row = row, before, [i]
        for j, y in enumerate(b, 1):
            cost = min(before[j] + 1, row[j - 1] + 1, before[j - 1] + (x != y))
            if i > 1 and j > 1 and x == b[j - 2] and y == a[i - 2]:
                cost = min(cost, last[j - 2] + 1)
            row.append(cost)
    return min(row[-1], most + 1)


def similar_titles(a: str, b: str) -> bool:
    """Whether two titles, as :func:`publication.words`, are a few letters apart and no two parts of one work."""
    ours, theirs = a.split(), b.split()
    if "".join(ours) == "".join(theirs):
        return bool(ours)
    if len(ours) != len(theirs):
        return False
    letters = min(len(a), len(b))
    left = 1 if letters < 12 else 2 if letters < 30 else 3
    for x, y in zip(ours, theirs):
        if x == y:
            continue
        if _PART_RE.fullmatch(x) or _PART_RE.fullmatch(y):
            return False
        shorter = min(len(x), len(y))
        if shorter < 4 and len(ours) < 3:
            return False
        most = 2 if shorter >= 8 else 1
        edits = _edits(x, y, most)
        left -= edits
        if edits > most or left < 0:
            return False
    return True


@dataclass(frozen=True)
class Probe:
    """What the form holds so far; an empty field says nothing."""

    title: str = ""
    author: str = ""
    year: str = ""
    doi: str = ""
    isbn: str = ""
    doc_type: str = ""
    volume: str = ""
    issue: str = ""
    item_id: Optional[str] = None
    #: An address of a video or an outside source; two addresses of one item name the same one.
    video_url: str = ""

    def fields(self) -> dict[str, str]:
        return {"author_text": self.author, "year": self.year, "doi": self.doi, "isbn": self.isbn,
                "doc_type": self.doc_type, "volume": self.volume, "issue": self.issue}


def alike(ours: Citation, theirs: Citation) -> Optional[Match]:
    """How a stored record matches the one being added by title, first author and year."""
    if not ours.title or not theirs.title:
        return None
    if not (ours.authors & theirs.authors or (ours.year and ours.year == theirs.year)):
        return None
    doi, volume, issue = (bool(mine and other and mine != other) for mine, other in zip(ours.parts, theirs.parts))
    if volume or issue:
        return None
    if ours.title == theirs.title:
        # Two DOIs of one title are often a preprint and its article.
        return "similar" if doi else "same"
    return "similar" if not doi and similar_titles(ours.title, theirs.title) else None


def _answer(row: dict[str, Any], match: Match) -> dict[str, Any]:
    folder = None if row["folder_id"] is None else {"id": row["folder_id"], "title": row["folder_title"]}
    typed = (row["author_text"] or "").split(";")[0].strip()
    return {"id": row["id"], "title": row["title"] or "", "author": ((row["linked_authors"] or [typed])[0]).strip(),
            "year": str(row["year"] or ""), "folder": folder, "match": match}


def _identified(scope: LibraryScope, probe: Probe) -> list[dict[str, Any]]:
    keys = set(identifier_keys(probe.fields()))
    if not keys:
        return []
    doi = next((key for kind, key in keys if kind == "doi"), None)
    # The nine digits an ISBN-10 and its ISBN-13 share.
    digits = [key[8:] if key.startswith("invalid:") else key[3:12] for kind, key in keys if kind == "isbn"]
    rows = [dict(row) for row in scope.execute(_SAME_IDENTIFIER, {"doi": doi, "isbn_digits": digits})]
    if not rows:
        return []
    having: set[str] = set()
    for version in scope.execute(_VERSIONS, {"work_ids": [row["id"] for row in rows]}):
        fields = {name: version[name] or "" for name in ("doi", "isbn", "doc_type")}
        if keys.intersection(identifier_keys(fields)):
            having.add(version["work_id"])
    return [row for row in rows if row["id"] in having]


def _named(scope: LibraryScope, source: Source, asked: str, whole: str) -> list[str]:
    """The Works whose address or DOI names the item ``asked``, a part of it or another version."""
    def same(named: Optional[tuple[str, str]]) -> bool:
        if named is None or named[0] != source.id or source.without_version(source.item_of(named[1])) != whole:
            return False
        return bool(source.version) or asked == whole or named[1] in (asked, whole)

    rows = scope.execute(_ADDRESSES, {"name": whole.rsplit("/", 1)[-1]})
    return [row["work_id"] for row in rows
            if same(registry.read_address(row["url"])) or same(registry.read_doi(row["url"])) or same(registry.read_doi(row["doi"]))]


def find(scope: LibraryScope, probe: Probe) -> list[dict[str, Any]]:
    """The Works ``probe`` looks like, at most :data:`LIMIT`, the surest match first."""
    found: dict[str, dict[str, Any]] = {}
    if probe.item_id:
        for row in scope.execute(_SAME_FILE, {"item_id": probe.item_id, "limit": LIMIT}):
            found[row["id"]] = _answer(dict(row), "file")
    at_known_site = registry.read_address(probe.video_url) or read_video(probe.video_url)
    named = at_known_site or registry.read_doi(probe.doi)
    if named is not None:
        provider, video_id = named
        source = registry.SOURCES.get(provider)
        # An item holds its parts and its versions: either stands for the other.
        whole = video_id if source is None else source.without_version(source.item_of(video_id))
        ids = list({video_id, whole})
        page = SITES[provider].page if source is None else source.page_of
        for row in scope.execute(_SAME_VIDEO, {
                "provider": provider, "provider_ids": ids, "inside": f"{whole}/" if source is not None and source.has_parts and video_id == whole else None,
                "versions": f"^{re.escape(whole)}(?:{source.version})$" if source is not None and source.version else None,
                "pages": [page(one) for one in ids], "named": [] if source is None else _named(scope, source, video_id, whole), "limit": LIMIT}):
            found.setdefault(row["id"], _answer(dict(row), "same"))
    if at_known_site is None and probe.video_url:
        work_ids = player_sites.holding(scope, probe.video_url)
        for row in scope.execute(_THESE, {"work_ids": work_ids, "limit": LIMIT}) if work_ids else ():
            found.setdefault(row["id"], _answer(dict(row), "same"))
    for row in _identified(scope, probe):
        found.setdefault(row["id"], _answer(row, "same"))
    ours = Citation.read(probe.title, cast(dict[str, Optional[str]], probe.fields()))
    if ours.title and (ours.authors or ours.year):
        similar: list[dict[str, Any]] = []
        for raw in scope.execute(_NEAR_TITLE, {
                "title": probe.title, "authors": sorted(ours.authors), "year": ours.year,
                "short": len(ours.title) < _SHORT_TITLE, "candidates": _CANDIDATES}):
            row = dict(raw)
            match = alike(ours, Citation.read(row["title"], row, row["linked_authors"] or []))
            if match == "same":
                found.setdefault(row["id"], _answer(row, match))
            elif match is not None:
                similar.append(_answer(row, match))
        for answer in similar:
            found.setdefault(answer["id"], answer)
    return list(found.values())[:LIMIT]


def read(db: Database, ctx: RequestContext, probe: Probe) -> list[dict[str, Any]]:
    return library_query(db, ctx, lambda scope: find(scope, probe), capability=Capability.EDIT_LIBRARY)
