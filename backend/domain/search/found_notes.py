"""The notes that hold the words of a search: free Notes and the notes of files (``GET /api/search/notes``).

A text before ``!n`` and the other bangs are about files. With a text, a free
Note must hold it too; any other bang leaves the free Notes out.
"""

from __future__ import annotations

import re
from typing import Any, LiteralString

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.notes import index
from backend.domain.notes.rules import EXCERPT_CHARS
from backend.domain.search import bangs, queries, search_commands

DEFAULT_LIMIT = 50
MAX_LIMIT = 200
# As much of a text is searched for the line to show.
_READ_CHARS = 200_000
# A longer line is shown in parts, each of which starts with the end of the one before it.
_LINE_CHARS = 4_000
_SHARED_CHARS = queries.MAX_QUERY_CHARS

_PAGE_SQL: LiteralString = bangs.PART + """, phrased AS MATERIALIZED (
  SELECT prks.phrase_patterns(p) AS phrase FROM unnest(%(every_phrase)s::text[]) AS p WHERE prks.phrase_patterns(p) IS NOT NULL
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
  SELECT * FROM found ORDER BY updated_at DESC, kind, id COLLATE "C" LIMIT %(limit)s OFFSET %(offset)s
)
SELECT page.kind, page.id, page.title, left(page.body, %(excerpt)s) AS excerpt, number.total, coalesce(best.line, '') AS text,
       best.line IS NOT NULL OR EXISTS (
         SELECT 1 FROM part WHERE CASE WHEN part.phrase IS NULL THEN prks.search_spellings(page.body) LIKE ANY (part.needle)
                                       ELSE prks.search_phrase(page.body) LIKE ANY (part.phrase) END) AS in_text
FROM (SELECT count(*) AS total FROM found) number
LEFT JOIN page ON true
LEFT JOIN LATERAL (
  SELECT piece.line
  FROM regexp_split_to_table(left(page.body, %(read)s), E'[\\r\\n]+') WITH ORDINALITY AS l (line, at)
  CROSS JOIN LATERAL generate_series(1, greatest(length(l.line) - %(shared)s, 1), %(line)s - %(shared)s) AS start
  -- OFFSET 0: a line is folded once, and not for each part of the query.
  CROSS JOIN LATERAL (
    SELECT cut.line, prks.search_spellings(cut.line) AS folded
    FROM (SELECT substr(l.line, start, %(line)s) AS line) cut OFFSET 0
  ) piece
  JOIN part ON prks.search_holds(piece.folded, part.needle, part.tq, part.phrase)
  GROUP BY l.at, start, piece.line
  ORDER BY sum(coalesce(cardinality(string_to_array(btrim(part.phrase[1], '%% '), ' ')), 1)) DESC, l.at, start
  LIMIT 1
) best ON true
ORDER BY page.updated_at DESC, page.kind, page.id COLLATE "C"
"""


def _words(query: queries.Query) -> list[str]:
    """All words of the query. A phrase does not hold the punctuation between its own."""
    return query.words + [word for phrase in query.phrases for word in re.split(r"[\W_]+", phrase) if word]


def _read(scope: LibraryScope, search: str, any_mode: bool, free: bool, limit: int, offset: int) -> dict[str, Any]:
    words, allowed = search_commands.part_of(scope, search, "notes", any_mode)
    parsed = bangs.parse(search)
    query = queries.parse_query(words)
    works = bangs.work_ids(scope, [bangs.Clause("notes", words)]) if query.tokens and not free else set()
    everywhere = queries.parse_query(words if words == parsed.text else f"{parsed.text} {words}".strip())
    only_notes = all(clause.kind == "notes" for clause in parsed.clauses)
    # To compile the query takes longer than to run it.
    scope.execute_unscoped("SELECT set_config('jit', 'off', true)")
    rows = scope.execute(_PAGE_SQL, {
        "words": query.words, "phrases": query.phrases, "every_phrase": everywhere.phrases,
        "notes": index.with_words(scope, _words(everywhere)) if only_notes else [],
        "works": sorted(works if allowed is None else works & allowed),
        "limit": limit, "offset": offset, "excerpt": EXCERPT_CHARS, "line": _LINE_CHARS, "shared": _SHARED_CHARS, "read": _READ_CHARS,
    }).fetchall()
    return {"total": int(rows[0]["total"]),
            "notes": [{name: row[name] for name in ("kind", "id", "title", "excerpt", "text", "in_text")}
                      for row in rows if row["id"] is not None]}


def found_notes(db: Database, ctx: RequestContext, search: str, any_mode: bool = False, *,
                free: bool = False, limit: int = DEFAULT_LIMIT, offset: int = 0) -> dict[str, Any]:
    """A part of the notes of a search with bangs, the one changed last first, and how many there are.

    ``free``: only free Notes. Raises :class:`~backend.domain.search.queries.QueryRefused` for a search past a limit.
    """
    queries.split_query(search)
    return library_query(db, ctx, lambda scope: _read(scope, search, any_mode, free, limit, offset))
