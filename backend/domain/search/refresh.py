"""The one write path of ``derived.work_search`` (L-S-1 #637; ``docs/postgresql-architecture.md`` §8.3).

A Work's search row is derived from its displayed title (the primary
Manifestation's override, else the Work's), its free-text author credit, the
names and aliases of the people credited on it (Work-scoped roles and those
of its primary Manifestation, the credits SQLite searches), its displayed
abstract, the user's summary, its bibliographic details, its Tags with their
aliases, the names and comments of the regions and places on its pictures and its Research Note. The Private Note is not searched, as on
SQLite.

Commands that change any of those inputs, ``rebuild-derived`` and the repair
job all write the rows through :func:`refresh_work_search`, in the caller's
transaction (READ COMMITTED):

1. the given Works that still exist are locked ``FOR KEY SHARE`` in id
   order, and the rows of given ids whose Work is gone are deleted;
2. a missing row is inserted (``ON CONFLICT DO NOTHING``) only for a Work
   locked in step 1, never for one that is gone;
3. the rows are locked ``FOR UPDATE`` in ``work_id`` order;
4. one ``UPDATE … FROM`` recomputes them from the canonical tables.

The key-share lock orders a refresh against ``DELETE_WORK``
(:func:`backend.domain.works.commands.delete_work`, which deletes the Work
and then its row): a delete that starts first makes step 1 wait and then
skip the Work, and a refresh that locks first makes the delete wait for its
commit, after which the delete removes the row. So a refresh whose list
still names a deleted Work never recreates its row. Step 4's statement takes
its snapshot after the step 3 locks are granted, so it sees every refresh of
these rows committed before it, and a later change of their inputs waits at
step 3 and recomputes after it: a stale projection never overwrites a newer
one, whichever writer is slower.

All folding happens in SQL (``prks.search_fold``, ``prks.search_spellings``), so
indexed text and query tokens use PostgreSQL's one Unicode implementation.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope

_LOCK_WORKS: LiteralString = """
SELECT id FROM prks.works
WHERE library_id = %(library_id)s AND id = ANY(%(work_ids)s::text[])
ORDER BY id
FOR KEY SHARE
"""
_DELETE_GONE: LiteralString = """
DELETE FROM derived.work_search
WHERE library_id = %(library_id)s AND work_id = ANY(%(work_ids)s::text[])
  AND NOT (work_id = ANY(%(locked)s::text[]))
"""
_ENSURE_ROWS: LiteralString = """
INSERT INTO derived.work_search (library_id, work_id, doc, title_norm, people_norm, text_norm)
SELECT %(library_id)s, id, ''::tsvector, '', '', '' FROM unnest(%(locked)s::text[]) AS id
ON CONFLICT (work_id) DO NOTHING
"""
_LOCK_ROWS: LiteralString = """
SELECT work_id FROM derived.work_search
WHERE library_id = %(library_id)s AND work_id = ANY(%(locked)s::text[])
ORDER BY work_id
FOR UPDATE
"""
# The inputs, read under the locks above. People are the credits SQLite
# searches (``work_projection.credits_scope_sql``): Work-scoped roles and
# those of the primary Manifestation. Each person contributes the trimmed
# "first last" name and each alias, one per line, so a substring needle
# (whose whitespace the query side collapses to single spaces) never spans
# two people.
_SOURCE: LiteralString = """
  SELECT w.id,
         coalesce(m.title, w.title) AS title,
         prks.work_details(m.subtitle, m.journal, m.publisher, m.location, m.year, m.isbn, m.doi,
                           concat_ws(E'\\n', nullif(m.archive_name, ''), nullif(m.archive_collection, '')), (
           SELECT string_agg(concat_ws(E'\\n', nullif(r.name, ''), nullif(r.comment, '')), E'\\n' ORDER BY r.name = '', r.number, r.id)
           FROM prks.assets a
           JOIN prks.picture_regions r ON r.library_id = a.library_id AND r.asset_id = a.id
           WHERE a.library_id = m.library_id AND a.manifestation_id = m.id
         ), (
           SELECT string_agg(label, E'\\n' ORDER BY label COLLATE "C")
           FROM (
             SELECT t.name AS label
             FROM prks.work_tags wt
             JOIN prks.tags t ON t.library_id = wt.library_id AND t.id = wt.tag_id
             WHERE wt.library_id = w.library_id AND wt.work_id = w.id
             UNION
             SELECT a.alias
             FROM prks.work_tags wt
             JOIN prks.tag_aliases a ON a.library_id = wt.library_id AND a.tag_id = wt.tag_id
             WHERE wt.library_id = w.library_id AND wt.work_id = w.id
           ) labels
         )) AS details,
         coalesce(w.author_text, '') AS author_text,
         coalesce(m.abstract, w.abstract, '') AS abstract,
         w.my_summary,
         coalesce(n.body, '') AS notes,
         coalesce((
           SELECT string_agg(name, E'\\n' ORDER BY name COLLATE "C")
           FROM (
             SELECT DISTINCT btrim(p.first_name || ' ' || p.last_name) AS name
             FROM prks.roles r
             JOIN prks.persons p ON p.library_id = r.library_id AND p.id = r.person_id
             WHERE r.library_id = w.library_id AND r.work_id = w.id
               AND (r.manifestation_id IS NULL OR r.manifestation_id = w.primary_manifestation_id)
             UNION
             SELECT a.alias
             FROM prks.roles r
             JOIN prks.person_aliases a ON a.library_id = r.library_id AND a.person_id = r.person_id
             WHERE r.library_id = w.library_id AND r.work_id = w.id
               AND (r.manifestation_id IS NULL OR r.manifestation_id = w.primary_manifestation_id)
           ) names
           WHERE name <> ''
         ), '') AS people
  FROM prks.works w
  JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
  LEFT JOIN prks.work_notes n ON n.library_id = w.library_id AND n.work_id = w.id AND n.kind = 'research'
  WHERE w.library_id = %(library_id)s
"""
_RECOMPUTE: LiteralString = "WITH src AS (" + _SOURCE + """  AND w.id = ANY(%(locked)s::text[])
)
UPDATE derived.work_search s
SET doc = prks.work_search_doc(src.title, src.people, src.author_text, src.details, src.abstract, src.my_summary, src.notes),
    title_norm = prks.search_spellings(src.title),
    people_norm = prks.search_spellings(src.people),
    details_norm = prks.search_spellings(src.details),
    text_norm = prks.work_search_text(src.title, src.author_text, src.details, src.abstract, src.my_summary, src.notes),
    phrases = prks.work_search_phrases(src.title, src.people, src.author_text, src.details, src.abstract, src.my_summary, src.notes),
    updated_at = now()
FROM src
WHERE s.library_id = %(library_id)s AND s.work_id = src.id
"""
# The rows a recompute would change. It reads the inputs _RECOMPUTE writes from, so the two cannot differ.
STALE_SQL: LiteralString = "WITH src AS (" + _SOURCE + """)
SELECT s.work_id
FROM derived.work_search s
JOIN src ON src.id = s.work_id
WHERE s.library_id = %(library_id)s
  AND (s.doc IS DISTINCT FROM
         prks.work_search_doc(src.title, src.people, src.author_text, src.details, src.abstract, src.my_summary, src.notes)
       OR s.title_norm IS DISTINCT FROM prks.search_spellings(src.title)
       OR s.people_norm IS DISTINCT FROM prks.search_spellings(src.people)
       OR s.details_norm IS DISTINCT FROM prks.search_spellings(src.details)
       OR s.text_norm IS DISTINCT FROM
         prks.work_search_text(src.title, src.author_text, src.details, src.abstract, src.my_summary, src.notes)
       OR s.phrases IS DISTINCT FROM
         prks.work_search_phrases(src.title, src.people, src.author_text, src.details, src.abstract, src.my_summary, src.notes))
ORDER BY s.work_id COLLATE "C"
"""


def refresh_work_search(scope: LibraryScope, work_ids: Iterable[str]) -> list[str]:
    """Bring the rows of ``work_ids`` up to date in the caller's transaction.

    Returns the ids of the Works that exist (and now have a current row), in
    id order. Ids of Works that are gone, or of another Library, have no row
    afterwards.
    """
    ids = sorted({str(work_id) for work_id in work_ids})
    if not ids:
        return []
    locked = [str(row["id"]) for row in scope.execute(_LOCK_WORKS, {"work_ids": ids}).fetchall()]
    scope.execute(_DELETE_GONE, {"work_ids": ids, "locked": locked})
    if not locked:
        return []
    params = {"locked": locked}
    scope.execute(_ENSURE_ROWS, params)
    scope.execute(_LOCK_ROWS, params).fetchall()
    scope.execute(_RECOMPUTE, params)
    return locked


_PERSON_WORKS: LiteralString = (
    "SELECT DISTINCT work_id FROM prks.roles WHERE library_id = %(library_id)s AND person_id = %(person_id)s"
)

# The inputs a Person contributes to the rows of the Works it is credited on.
PERSON_FIELDS = frozenset({"first_name", "last_name", "aliases"})


def refresh_person_works(scope: LibraryScope, person_id: str) -> list[str]:
    """Refresh every Work linked to the Person, after its name or aliases changed (§8.3, fan-out).

    The caller holds the Person row ``FOR NO KEY UPDATE`` (``persons.lock``)
    before it collects the Works, and a role link or unlink holds it ``FOR
    SHARE`` before it refreshes its Work, so the two queue: whichever runs
    second reads the other's committed links or name, and every linked Work
    ends with the new name.
    """
    rows = scope.execute(_PERSON_WORKS, {"person_id": person_id}).fetchall()
    return refresh_work_search(scope, [str(row["work_id"]) for row in rows])


_TAG_WORKS: LiteralString = (
    "SELECT work_id FROM prks.work_tags WHERE library_id = %(library_id)s AND tag_id = %(tag_id)s"
)


def refresh_tag_works(scope: LibraryScope, tag_id: str) -> list[str]:
    """Refresh every Work with the Tag, after its aliases changed.

    The caller holds the Tag row against a new link, as
    :func:`refresh_person_works` needs its Person held.
    """
    rows = scope.execute(_TAG_WORKS, {"tag_id": tag_id}).fetchall()
    return refresh_work_search(scope, [str(row["work_id"]) for row in rows])


# A Work created in this transaction: its row from the values it inserted,
# with no read. Nothing else can name the Work's row before this COMMIT (a
# refresh skips a Work it cannot see), and a create has no people and no Tags
# yet (its initial roles and each Tag refresh the row), no Version title, no summary, and
# only the notes given.
_INSERT_CREATED: LiteralString = """
INSERT INTO derived.work_search (library_id, work_id, doc, title_norm, people_norm, details_norm, text_norm, phrases)
SELECT %(library_id)s, %(work_id)s,
       prks.work_search_doc(%(title)s, '', %(author_text)s, details, %(abstract)s, '', %(notes)s),
       prks.search_spellings(%(title)s), '', prks.search_spellings(details),
       prks.work_search_text(%(title)s, %(author_text)s, details, %(abstract)s, '', %(notes)s),
       prks.work_search_phrases(%(title)s, '', %(author_text)s, details, %(abstract)s, '', %(notes)s)
FROM prks.work_details(NULL, %(journal)s, %(publisher)s, %(location)s, %(year)s, %(isbn)s, %(doi)s,
                       concat_ws(E'\\n', nullif(%(archive_name)s, ''), nullif(%(archive_collection)s, '')), NULL, NULL) AS details
"""
# The bibliographic fields prks.work_details reads.
DETAIL_FIELDS = ("journal", "publisher", "location", "year", "isbn", "doi", "archive_name", "archive_collection")


def insert_created_work(scope: LibraryScope, work_id: str, *, title: str, author_text: Optional[str],
                        abstract: Optional[str], research_note: Optional[str],
                        bibliographic: Mapping[str, Optional[str]]) -> None:
    """Write the row of a Work created in the caller's transaction.

    ``create_work`` runs SERIALIZABLE, and the refresh's reads (the row's
    unique index, the Version, roles and notes of the Work) would make
    concurrent creates conflict on shared index pages; a create needs none
    of them, so it computes the row from what it inserted.
    """
    scope.execute(_INSERT_CREATED, {
        "work_id": work_id, "title": title, "author_text": author_text or "", "abstract": abstract or "",
        "notes": research_note or "", **{name: bibliographic.get(name) for name in DETAIL_FIELDS}})


_DELETE_ROW: LiteralString = (
    "DELETE FROM derived.work_search WHERE library_id = %(library_id)s AND work_id = %(work_id)s"
)


def drop_work(scope: LibraryScope, work_id: str) -> None:
    """Delete a Work's row; ``DELETE_WORK`` calls it after deleting the Work (§8.3)."""
    scope.execute(_DELETE_ROW, {"work_id": work_id})
