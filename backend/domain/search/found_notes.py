"""The notes that hold the words of a search: free Notes and the notes of files (``GET /api/search/notes``).

A text before ``!n`` and the other bangs are about files. With a text, a free
Note must hold it too; any other bang leaves the free Notes out.
"""

from __future__ import annotations

from typing import Any, LiteralString

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.notes import index
from backend.domain.notes.rules import EXCERPT_CHARS
from backend.domain.search import bangs, queries, search_commands

LIMIT = 200
# As much of a text is searched for the line to show.
_READ_CHARS = 200_000
_LINE_CHARS = 4_000

_PAGE_SQL: LiteralString = bangs.PART + """, phrased AS MATERIALIZED (
  SELECT phrase FROM part WHERE phrase IS NOT NULL
), found AS (
  SELECT 'note' AS kind, n.id, n.title, n.body, n.updated_at
  FROM prks.notes n
  WHERE n.library_id = %(library_id)s AND n.id = ANY(%(notes)s::text[])
    AND NOT EXISTS (SELECT 1 FROM phrased WHERE prks.search_phrase(n.title) NOT LIKE ALL (phrased.phrase)
                                            AND prks.search_phrase(n.body) NOT LIKE ALL (phrased.phrase))
  UNION ALL
  SELECT 'work', w.id, coalesce(m.title, w.title), n.body, n.updated_at
  FROM prks.work_notes n
  JOIN prks.works w ON w.library_id = n.library_id AND w.id = n.work_id
  LEFT JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
  WHERE n.library_id = %(library_id)s AND n.kind = 'research' AND n.work_id = ANY(%(works)s::text[])
), page AS (
  SELECT *, count(*) OVER () AS total FROM found ORDER BY updated_at DESC, kind, id COLLATE "C" LIMIT %(limit)s
)
SELECT page.kind, page.id, page.title, left(page.body, %(excerpt)s) AS excerpt, page.total, coalesce(best.line, '') AS text
FROM page
LEFT JOIN LATERAL (
  SELECT left(l.line, %(line)s) AS line
  FROM regexp_split_to_table(left(page.body, %(read)s), E'[\\r\\n]+') WITH ORDINALITY AS l (line, at)
  CROSS JOIN LATERAL (SELECT count(*) AS held FROM part
                      WHERE prks.search_holds(prks.search_spellings(l.line), part.needle, part.tq, part.phrase)) words
  WHERE words.held > 0
  ORDER BY words.held DESC, l.at
  LIMIT 1
) best ON true
ORDER BY page.updated_at DESC, page.kind, page.id COLLATE "C"
"""


def _read(scope: LibraryScope, search: str) -> dict[str, Any]:
    words, allowed = search_commands.part_of(scope, search, "notes")
    parsed = bangs.parse(search)
    query = queries.parse_query(words)
    works = bangs.work_ids(scope, [bangs.Clause("notes", words)]) if query.tokens else set()
    everywhere = words if words == parsed.text else f"{parsed.text} {words}".strip()
    only_notes = all(clause.kind == "notes" for clause in parsed.clauses)
    rows = scope.execute(_PAGE_SQL, {
        "words": query.words, "phrases": queries.parse_query(everywhere).phrases,
        "notes": index.search(scope, everywhere) if only_notes else [],
        "works": sorted(works if allowed is None else works & allowed),
        "limit": LIMIT, "excerpt": EXCERPT_CHARS, "line": _LINE_CHARS, "read": _READ_CHARS,
    }).fetchall()
    return {"total": int(rows[0]["total"]) if rows else 0,
            "notes": [{name: row[name] for name in ("kind", "id", "title", "excerpt", "text")} for row in rows]}


def found_notes(db: Database, ctx: RequestContext, search: str) -> dict[str, Any]:
    """The first :data:`LIMIT` notes of a search with bangs, the one changed last first, and how many there are.

    Raises :class:`~backend.domain.search.queries.QueryRefused` for a search past a limit.
    """
    queries.split_query(search)
    return library_query(db, ctx, lambda scope: _read(scope, search))
