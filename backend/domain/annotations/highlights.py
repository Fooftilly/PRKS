"""The highlights of one file, a Project, a Folder or the Library: ``GET /api/highlights`` (#2333).

A highlight here is a text markup (``prks.marked_rects``) on the file its Work shows, the primary managed PDF, or
the marked words of a book. Highlights come by the title of their Work, then in the order of the text.

The search compares each word, folded as everywhere in Search, with the marked
text and the comment (``prks.search_norm``). A word of punctuation alone is
left out, and a search of nothing else finds nothing. It reads the words of every
highlight in the scope, without an index, from ``annotations.search_words``.
A phrase in quotation marks stands in one of the two texts, in this order. Only a
highlight with all its words is read for it.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.domain.annotations import marked_text, search_words, store
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.page_labels import rules as page_labels
from backend.domain.search import queries, search_commands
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
# Each word in the spellings that find it: without its signs, with a second one
# for "đ", and with the signs inside it, as in "o'neil".
_ASKED: LiteralString = r"""
asked AS MATERIALIZED (
  SELECT ARRAY(SELECT '%%' || prks.like_escape(s) || '%%' FROM unnest(ARRAY[
           prks.search_token(t), prks.search_token(prks.search_dj(t)),
           regexp_replace(prks.search_norm(t), '^[[:punct:]]+|[[:punct:]]+$', '', 'g')]) AS s) AS spelled
  FROM (SELECT unnest(%(words)s::text[]) AS t
        UNION ALL
        SELECT regexp_split_to_table(prks.search_fold(q), '[[:punct:][:space:]]+') FROM unnest(%(phrases)s::text[]) AS q) one
  WHERE prks.search_token(t) <> ''),
phrased AS MATERIALIZED (
  SELECT patterns FROM (SELECT prks.phrase_patterns(q) AS patterns FROM unnest(%(phrases)s::text[]) AS q) p
  WHERE patterns IS NOT NULL),
"""
_MATCHING: LiteralString = """
 WHERE CASE WHEN (SELECT bool_and(line.words LIKE ANY (asked.spelled)) FROM asked)
   THEN NOT EXISTS (SELECT 1 FROM phrased WHERE NOT (
     prks.search_phrase(line.text) LIKE ANY (phrased.patterns) OR prks.search_phrase(line.comment) LIKE ANY (phrased.patterns)))
   ELSE false END
"""
_CHAPTER: LiteralString = "CASE WHEN p.capture_method = 'reader_text' THEN COALESCE(p.capture_detail->>'chapter', '') END"
_FOUND: LiteralString = """
SELECT n.id, kept.id AS passage_id, n.work_id, n.asset_id, a.document_sha256, n.type, n.page_index, n.color, n.content AS comment, n.marked_text AS text,
       CASE WHEN a.kind <> 'managed_file' THEN 'read'
            WHEN """ + marked_text.UNREAD + """ THEN 'unread'
            WHEN n.marked_failed THEN 'failed'
            WHEN n.marked_sha256 IS DISTINCT FROM a.document_sha256 THEN 'earlier'
            ELSE 'read' END AS text_state,
       COALESCE(n.geometry->'custom'->>'prksMeaning', '') AS meaning,
       COALESCE(m.title, w.title) AS work_title,
       CASE WHEN a.kind <> 'managed_file' THEN COALESCE(n.geometry->'custom'->>'chapter', '') END AS chapter,
       COALESCE(marked.rects#>'{0,origin,y}', n.geometry#>'{custom,place,start}') AS y, marked.rects#>'{0,origin,x}' AS x,
       """ + search_words.ANNOTATION_WORDS + """ AS words, NULL::text AS own_label, kept.shown AS passage
FROM prks.works w
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
JOIN prks.assets a
  ON a.library_id = m.library_id AND a.id = m.primary_asset_id AND a.manifestation_id = m.id
JOIN prks.annotations n ON n.library_id = a.library_id AND n.asset_id = a.id
""" + search_words.ANNOTATION_ROW + """
CROSS JOIN LATERAL (SELECT prks.marked_rects(n.type, n.geometry) AS rects) marked
LEFT JOIN LATERAL (
  SELECT p.id, jsonb_build_object('title', p.title, 'text', p.quote, 'page_index', p.page_index_start, 'page_label', p.page_label_start,
           'chapter', """ + _CHAPTER + """,
           'text_state', CASE WHEN p.source_sha256 IS DISTINCT FROM a.document_sha256 THEN 'earlier' ELSE 'read' END) AS shown
  FROM prks.passages p
  WHERE %(passages)s AND p.library_id = n.library_id AND p.asset_id = n.asset_id AND p.annotation_id = n.id
  ORDER BY p.created_at DESC, p.id COLLATE "C"
  LIMIT 1
) kept ON true
WHERE w.library_id = %(library_id)s AND a.state = 'active' AND n.page_index IS NOT NULL
  AND CASE WHEN a.kind = 'managed_file' THEN marked.rects IS NOT NULL ELSE n.marked_text <> '' END
"""
# The Passages whose highlight is not found: it does not hold the words that the
# Passage kept, it was deleted, there was none, or the Work shows another file.
_PASSAGES: LiteralString = """
SELECT p.id, p.id AS passage_id, p.work_id, p.asset_id, a.document_sha256, 'passage', p.page_index_start, '', p.title AS comment, p.quote AS text,
       CASE WHEN p.source_sha256 IS DISTINCT FROM a.document_sha256 THEN 'earlier' ELSE 'read' END,
       '', COALESCE(m.title, w.title), """ + _CHAPTER + """, NULL::jsonb, NULL::jsonb, """ + search_words.PASSAGE_WORDS + """ AS words, p.page_label_start, NULL::jsonb
FROM prks.passages p""" + search_words.PASSAGE_ROW + """
JOIN prks.works w ON w.library_id = p.library_id AND w.id = p.work_id
JOIN prks.assets a ON a.library_id = p.library_id AND a.id = p.asset_id
LEFT JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
WHERE p.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM marked h WHERE h.asset_id = p.asset_id AND h.id = p.annotation_id)
"""
_PAGE_END: LiteralString = """
SELECT f.id, f.work_id, f.asset_id, f.type, f.page_index, f.color, f.comment, f.text, f.text_state, f.meaning, f.chapter,
       f.passage_id, f.passage, f.own_label, CASE WHEN l.native_sha256 = f.document_sha256 AND f.page_index < l.page_count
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
    if row["own_label"] is not None:
        return str(row["own_label"])
    ranges = row["labels"]
    return "" if ranges is None else page_labels.label(page_labels.stored(ranges), int(row["page_index"]))


def _found(where: Optional[tuple[str, str]], asked: Optional[queries.Query], meaning: str, passages: bool,
           among: Optional[set[str]] = None) -> tuple[LiteralString, dict[str, Any]]:
    """The query that ends with the rows ``found``, and its values. ``among``: only these Works."""
    params: dict[str, Any] = {"passages": passages}
    within: LiteralString = ""
    if where is not None:
        within = _SCOPES[where[0]]
        params["scope_id"] = where[1]
    if among is not None:
        within += " AND w.id = ANY(%(among)s::text[])"
        params["among"] = sorted(among)
    matching: LiteralString = ""
    query: LiteralString = "WITH "
    if asked is not None:
        matching = _MATCHING
        query += _ASKED
        params["words"] = asked.words
        params["phrases"] = asked.phrases
    query += "highlighted AS MATERIALIZED (" + _FOUND + within
    if meaning:
        query += _MEANING
        params["meaning"] = meaning
    query += "), marked AS MATERIALIZED (SELECT * FROM highlighted line" + matching + ")"
    if passages and not meaning:
        query += ", quoted AS MATERIALIZED (" + _PASSAGES + within + ")"
        query += ", found AS MATERIALIZED (SELECT * FROM marked UNION ALL SELECT * FROM quoted line" + matching + ")"
    else:
        query += ", found AS (SELECT * FROM marked)"
    return query, params


def work_ids_with(scope: LibraryScope, text: str) -> set[str]:
    """The Works with a highlight, its comment or a saved Passage that holds the words of ``text``."""
    query, params = _found(None, queries.parse_query(text), "", True)
    return {str(row["work_id"]) for row in scope.execute(query + " SELECT DISTINCT work_id FROM found", params)}


def _read(scope: LibraryScope, where: Optional[tuple[str, str]], asked: Optional[queries.Query], meaning: str,
          passages: bool, limit: int, offset: int, among: Optional[set[str]] = None) -> dict[str, Any]:
    query, params = _found(where, asked, meaning, passages, among)
    rows = scope.execute(query + _PAGE_END, {**params, "limit": limit, "offset": offset}).fetchall()
    found = [row for row in rows if row["id"] is not None]
    cores = work_queries.works_by_ids(scope, sorted({str(row["work_id"]) for row in found}))
    keys = {(row["asset_id"], row["id"]): store.scope_id(row["asset_id"], row["id"]) for row in found}
    held = revisions.read(scope, store.SCOPE_TYPE, list(keys.values()))
    works = {work_id: projection.work_summary(core) for work_id, core in cores.items()}
    return {
        "total": int(rows[0]["total"]),
        "highlights": [{
            "id": row["id"], "passage_id": row["passage_id"] or "", "passage": row["passage"], "work_id": row["work_id"], "type": row["type"], "page_index": row["page_index"],
            "page_label": _page_label(row), "chapter": row["chapter"], "color": row["color"], "meaning": row["meaning"],
            "comment": row["comment"], "text": row["text"], "text_state": row["text_state"],
            "revision": held[keys[row["asset_id"], row["id"]]],
        } for row in found],
        "works": [{name: work[name] for name in _WORK_FIELDS} for work in works.values()],
    }


def highlights(db: Database, ctx: RequestContext, *, where: Optional[tuple[str, str]] = None, q: str = "",
               search: str = "", any_mode: bool = False, meaning: str = "", passages: bool = False, limit: int = DEFAULT_LIMIT,
               offset: int = 0) -> dict[str, Any]:
    """One part of the highlights in ``where`` (a field of :data:`_SCOPES` and its id), with the total count.

    ``passages`` adds the saved Passages: one of a found highlight belongs to
    its row, and each other one is a row of its own, which has no meaning.

    ``search`` stands for ``q``: the text of a search with its bangs, which say
    what the highlights hold (``!h``, else the text) and which Works they are in.
    ``any_mode`` is its mode, as in ``search_commands.search``.

    An unknown record has no highlights. Raises ``search.queries.QueryRefused``
    for a search past a limit.
    """
    queries.split_query(search)

    def read(scope: LibraryScope) -> dict[str, Any]:
        words, among = search_commands.part_of(scope, search, "highlights", any_mode) if search.strip() else (q, None)
        asked = queries.parse_query(words) if words.strip() or search.strip() else None
        return _read(scope, where, asked, meaning, passages, limit, offset, among)

    return library_query(db, ctx, read)
