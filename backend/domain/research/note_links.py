"""Which Research Notes link to a Work or a Person (#2318).

``derived.note_links`` holds each ``[[…]]`` link as written. A link by id
reaches the record, or the one its id was merged into. A link by name reaches
what the notes preview opens for it (``prksWikiLinkTarget``), decided here at
read time, because another record's title or name can change it:

- the one Work with that title, without regard to case;
- else the one Person with that display name;
- else, when no display name fits, the one Person with that last name.

A name that several records share reaches none of them.
"""

from __future__ import annotations

from typing import Any, Literal, LiteralString

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.research import reindex
from backend.domain.search import rebuild
from backend.jobs import queue

RecordKind = Literal["work", "person"]

_LAST: LiteralString = "lower(btrim(last_name) COLLATE pg_unicode_fast)"
_FULL: LiteralString = "lower(btrim(btrim(first_name) || ' ' || last_name) COLLATE pg_unicode_fast)"
_TITLE: LiteralString = "lower(btrim(coalesce(m.title, w.title)) COLLATE pg_unicode_fast)"

_NAMES_SQL: dict[RecordKind, LiteralString] = {
    "work": "SELECT ARRAY[" + _TITLE + """] AS names FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
WHERE w.library_id = %(library_id)s AND w.id = %(id)s
""",
    "person": "SELECT ARRAY[" + _FULL + ", " + _LAST + """] AS names FROM prks.persons
WHERE library_id = %(library_id)s AND id = %(id)s
""",
}
_MERGED_SQL: dict[RecordKind, LiteralString] = {
    "work": """
SELECT work_id AS id FROM prks.sync_work_lifecycle
WHERE library_id = %(library_id)s AND state = 'merged' AND target_work_id = %(id)s
""",
    "person": """
SELECT person_id AS id FROM prks.person_merges
WHERE library_id = %(library_id)s AND target_person_id = %(id)s
""",
}
_LINKS_SQL: LiteralString = """
SELECT l.work_id, l.start_offset, l.end_offset, l.target_kind, l.target
FROM (SELECT * FROM derived.note_links
      WHERE library_id = %(library_id)s AND target_kind = %(kind)s
        AND md5(target) = ANY(SELECT md5(id) FROM unnest(%(ids)s::text[]) AS id) AND target = ANY(%(ids)s)
      UNION ALL
      SELECT * FROM derived.note_links
      WHERE library_id = %(library_id)s AND target_kind = 'name'
        AND md5(target) = ANY(SELECT md5(name) FROM unnest(%(names)s::text[]) AS name) AND target = ANY(%(names)s)) l
JOIN prks.work_notes n ON n.library_id = %(library_id)s AND n.work_id = l.work_id AND n.kind = 'research'
WHERE l.work_id <> %(id)s
ORDER BY n.updated_at DESC, l.work_id COLLATE "C", l.start_offset
"""
_TITLED_SQL: LiteralString = "SELECT w.id, " + _TITLE + """ AS name FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
WHERE w.library_id = %(library_id)s AND """ + _TITLE + " = ANY(%(names)s)"
_NAMED_SQL: LiteralString = "SELECT id, " + _FULL + " AS full_name, " + _LAST + """ AS last_name FROM prks.persons
WHERE library_id = %(library_id)s AND (""" + _FULL + " = ANY(%(names)s) OR " + _LAST + " = ANY(%(names)s))"
_PENDING_SQL: LiteralString = """
SELECT EXISTS (
  SELECT 1 FROM prks.jobs j JOIN prks.libraries l ON l.id = j.library_id AND l.epoch = j.library_epoch
  WHERE j.library_id = %(library_id)s AND """ + queue.WILL_RUN + """
    AND (j.kind = %(reindex)s OR (j.kind = %(rebuild)s AND j.payload->'scopes' ? 'research'
         AND NOT coalesce(j.payload->'done', '[]'::jsonb) ? 'research'))) AS pending"""


def _opened_by(scope: LibraryScope, kind: RecordKind, record_id: str, names: list[str]) -> set[str]:
    """The ``names`` (lower case) whose link opens the record."""
    titled: dict[str, list[str]] = {}
    for row in scope.execute(_TITLED_SQL, {"names": names}):
        titled.setdefault(str(row["name"]), []).append(str(row["id"]))
    if kind == "work":
        return {name for name in names if titled.get(name) == [record_id]}
    full: dict[str, list[str]] = {}
    last: dict[str, list[str]] = {}
    for row in scope.execute(_NAMED_SQL, {"names": names}):
        full.setdefault(str(row["full_name"]), []).append(str(row["id"]))
        last.setdefault(str(row["last_name"]), []).append(str(row["id"]))
    return {name for name in names if name not in titled and (full.get(name) or last.get(name)) == [record_id]}


def mentions(scope: LibraryScope, kind: RecordKind, record_id: str) -> dict[str, Any]:
    """``{pending, mentions}``: the notes that link to the record, the one changed last first.

    A Work's links to itself are left out. ``pending`` is true while a saved
    note or a rebuild waits for its index, so the answer can still change.
    """
    params: dict[str, Any] = {"id": record_id}
    pending = scope.execute(_PENDING_SQL, {"reindex": reindex.KIND, "rebuild": rebuild.KIND}).fetchone()
    answer: dict[str, Any] = {"pending": bool(pending and pending["pending"]), "mentions": []}
    record = scope.execute(_NAMES_SQL[kind], params).fetchone()
    if record is None:
        return answer
    names = sorted({str(name) for name in record["names"] if name})
    ids = [record_id, *(str(row["id"]) for row in scope.execute(_MERGED_SQL[kind], params))]
    links = scope.execute(_LINKS_SQL, {**params, "kind": kind, "ids": ids, "names": names}).fetchall()
    if any(link["target_kind"] == "name" for link in links):
        opened = _opened_by(scope, kind, record_id, names)
        links = [link for link in links if link["target_kind"] != "name" or link["target"] in opened]
    answer["mentions"] = reindex.occurrences(scope, links)
    return answer


def note_mentions(db: Database, ctx: RequestContext, kind: RecordKind, record_id: str) -> dict[str, Any]:
    return library_query(db, ctx, lambda scope: mentions(scope, kind, record_id))
