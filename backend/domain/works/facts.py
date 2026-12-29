"""What tells two Works of one title apart: when, where and how much is in each (#2261).

The merge dialog shows these facts in its search list and beside both files.
"""

from __future__ import annotations

from typing import Any, LiteralString

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext

# The PDF viewer stores its numeric subtype; an adopted PDF can hold its name.
_FACTS: LiteralString = """
SELECT w.id, to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
       f.id AS folder_id, f.title AS folder_title, p.page_count AS pages,
       coalesce(notes.words, 0) AS note_words, coalesce(marks.highlights, 0) AS highlights,
       coalesce(marks.other_marks, 0) AS other_marks, coalesce(tagged.tags, 0) AS tags
FROM prks.works w
LEFT JOIN prks.folder_files ff ON ff.library_id = w.library_id AND ff.work_id = w.id
LEFT JOIN prks.folders f ON f.library_id = ff.library_id AND f.id = ff.folder_id
LEFT JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
LEFT JOIN prks.assets a ON a.library_id = m.library_id AND a.id = m.primary_asset_id AND a.manifestation_id = m.id
LEFT JOIN derived.asset_text p
  ON p.library_id = a.library_id AND p.asset_id = a.id AND p.content_sha256 = a.content_sha256
LEFT JOIN (
  SELECT work_id, sum(regexp_count(body, '\\S+')) AS words FROM prks.work_notes
  WHERE library_id = %(library_id)s AND work_id = ANY(%(work_ids)s::text[])
  GROUP BY work_id
) notes ON notes.work_id = w.id
LEFT JOIN (
  SELECT work_id, count(*) AS tags FROM prks.work_tags
  WHERE library_id = %(library_id)s AND work_id = ANY(%(work_ids)s::text[])
  GROUP BY work_id
) tagged ON tagged.work_id = w.id
LEFT JOIN (
  SELECT work_id, count(*) FILTER (WHERE markup) AS highlights, count(*) FILTER (WHERE NOT markup) AS other_marks
  FROM (SELECT work_id, type ~* '^(9|10|11|12|highlight|underline|squiggly|strike(out)?)$' AS markup
        FROM prks.annotations WHERE library_id = %(library_id)s AND work_id = ANY(%(work_ids)s::text[])) AS each
  GROUP BY work_id
) marks ON marks.work_id = w.id
WHERE w.library_id = %(library_id)s AND w.id = ANY(%(work_ids)s::text[])
"""


def facts(scope: LibraryScope, work_ids: list[str]) -> dict[str, dict[str, Any]]:
    """The facts of each given Work of this Library, by id."""
    return {row["id"]: {
        "id": row["id"],
        "created_at": row["created_at"],
        "folder": None if row["folder_id"] is None else {"id": row["folder_id"], "title": row["folder_title"]},
        "pages": row["pages"],
        "note_words": int(row["note_words"]),
        "highlights": row["highlights"],
        "other_marks": row["other_marks"],
        "tags": row["tags"],
    } for row in scope.execute(_FACTS, {"work_ids": work_ids})}


def read(db: Database, ctx: RequestContext, work_ids: list[str]) -> list[dict[str, Any]]:
    """The facts of ``work_ids`` in that order; a Work that is not here is left out."""
    found = library_query(db, ctx, lambda scope: facts(scope, work_ids), capability=Capability.EDIT_LIBRARY)
    return [found[work_id] for work_id in dict.fromkeys(work_ids) if work_id in found]
