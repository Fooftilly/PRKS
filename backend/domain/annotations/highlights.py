"""The highlights of one file, a Project, a Folder or the Library: ``GET /api/highlights`` (#2333).

A highlight here is a text markup (``prks.marked_rects``) on the file its Work shows, the primary managed PDF. Highlights come by the title of
their Work, then in page order.

The search compares each word, folded as everywhere in Search, with the marked
text and the comment (``prks.search_norm``). A word of punctuation alone is
left out, and a search of nothing else finds nothing. It reads the text of every
highlight in the scope, without an index: about 1.7 s for 10,000 highlights.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.domain.annotations import marked_text, store
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.page_labels import rules as page_labels
from backend.domain.works import projection, revisions
from backend.domain.works import queries as work_queries

DEFAULT_LIMIT = 50
MAX_LIMIT = 200

_SCOPES: dict[str, LiteralString] = {
    "work_id": " AND w.id = %(scope_id)s",
    "folder_id": """ AND w.id IN (SELECT f.work_id FROM prks.folder_files f
             WHERE f.library_id = %(library_id)s AND f.folder_id = %(scope_id)s)""",
    # A Project refers to a Work itself or to a Passage of it.
    "project_id": """ AND w.id IN (
      SELECT COALESCE(l.work_id, p.work_id) FROM prks.research_project_links l
      LEFT JOIN prks.passages p ON p.library_id = l.library_id AND p.id = l.passage_id
      WHERE l.library_id = %(library_id)s AND l.project_id = %(scope_id)s)""",
}
_MEANING: LiteralString = " AND n.geometry->'custom'->>'prksMeaning' = %(meaning)s"
_WORDS: LiteralString = r"""
 AND (SELECT bool_and(folded.value LIKE '%%' || prks.like_escape(prks.search_token(t)) || '%%'
                      OR folded.value LIKE '%%' || prks.like_escape(prks.search_token(prks.search_dj(t))) || '%%')
      FROM (SELECT prks.search_norm(prks.search_words(n.marked_text || ' ' || n.content)) AS value OFFSET 0) folded,
           unnest(%(tokens)s::text[]) AS t
      WHERE prks.search_token(t) <> '')
"""
_FOUND: LiteralString = """
SELECT n.id, n.work_id, n.asset_id, a.document_sha256, n.type, n.page_index, n.color, n.content AS comment, n.marked_text AS text,
       CASE WHEN """ + marked_text.UNREAD + """ THEN 'unread'
            WHEN n.marked_failed THEN 'failed'
            WHEN n.marked_sha256 IS DISTINCT FROM a.document_sha256 THEN 'earlier'
            ELSE 'read' END AS text_state,
       COALESCE(n.geometry->'custom'->>'prksMeaning', '') AS meaning,
       COALESCE(m.title, w.title) AS work_title,
       marked.rects#>'{0,origin,y}' AS y, marked.rects#>'{0,origin,x}' AS x
FROM prks.works w
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
JOIN prks.assets a
  ON a.library_id = m.library_id AND a.id = m.primary_asset_id AND a.manifestation_id = m.id
JOIN prks.annotations n ON n.library_id = a.library_id AND n.asset_id = a.id
CROSS JOIN LATERAL (SELECT prks.marked_rects(n.type, n.geometry) AS rects) marked
WHERE w.library_id = %(library_id)s AND a.kind = 'managed_file' AND a.state = 'active'
  AND n.page_index IS NOT NULL AND marked.rects IS NOT NULL
"""
_PAGE_START: LiteralString = "WITH found AS MATERIALIZED ("
_PAGE_END: LiteralString = """
)
SELECT f.id, f.work_id, f.asset_id, f.type, f.page_index, f.color, f.comment, f.text, f.text_state, f.meaning,
       CASE WHEN l.native_sha256 = f.document_sha256 AND f.page_index < l.page_count
            THEN COALESCE(l.custom_ranges, l.native_ranges) END AS labels, t.total
FROM (SELECT count(*) AS total FROM found) t
LEFT JOIN LATERAL (
  SELECT * FROM found
  ORDER BY work_title COLLATE prks.name_order, work_id COLLATE "C", page_index, y, x, id COLLATE "C"
  LIMIT %(limit)s OFFSET %(offset)s
) f ON true
LEFT JOIN prks.asset_page_labels l ON l.library_id = %(library_id)s AND l.asset_id = f.asset_id
ORDER BY f.work_title COLLATE prks.name_order, f.work_id COLLATE "C", f.page_index, f.y, f.x, f.id COLLATE "C"
"""
_WORK_FIELDS = ("id", "title", "author_text", "year", "published_date", "linked_people")


def _page_label(row: Any) -> str:
    ranges = row["labels"]
    return "" if ranges is None else page_labels.label(page_labels.stored(ranges), int(row["page_index"]))


def _read(scope: LibraryScope, where: Optional[tuple[str, str]], tokens: list[str], meaning: str,
          limit: int, offset: int) -> dict[str, Any]:
    query = _PAGE_START + _FOUND
    params: dict[str, Any] = {"limit": limit, "offset": offset}
    if where is not None:
        query += _SCOPES[where[0]]
        params["scope_id"] = where[1]
    if meaning:
        query += _MEANING
        params["meaning"] = meaning
    if tokens:
        query += _WORDS
        params["tokens"] = tokens
    rows = scope.execute(query + _PAGE_END, params).fetchall()
    found = [row for row in rows if row["id"] is not None]
    cores = work_queries.works_by_ids(scope, sorted({str(row["work_id"]) for row in found}))
    keys = {(row["asset_id"], row["id"]): store.scope_id(row["asset_id"], row["id"]) for row in found}
    held = revisions.read(scope, store.SCOPE_TYPE, list(keys.values()))
    works = {work_id: projection.work_summary(core) for work_id, core in cores.items()}
    return {
        "total": int(rows[0]["total"]),
        "highlights": [{
            "id": row["id"], "work_id": row["work_id"], "type": row["type"], "page_index": row["page_index"],
            "page_label": _page_label(row), "color": row["color"], "meaning": row["meaning"],
            "comment": row["comment"], "text": row["text"], "text_state": row["text_state"],
            "revision": held[keys[row["asset_id"], row["id"]]],
        } for row in found],
        "works": [{name: work[name] for name in _WORK_FIELDS} for work in works.values()],
    }


def highlights(db: Database, ctx: RequestContext, *, where: Optional[tuple[str, str]] = None, q: str = "",
               meaning: str = "", limit: int = DEFAULT_LIMIT, offset: int = 0) -> dict[str, Any]:
    """One part of the highlights in ``where`` (a field of :data:`_SCOPES` and its id), with the total count.

    An unknown record has no highlights. Raises ``search.queries.QueryRefused``
    for a search past a limit.
    """
    from backend.domain.search import queries

    tokens = queries.split_query(q)
    return library_query(db, ctx, lambda scope: _read(scope, where, tokens, meaning, limit, offset))
