"""What the Notes say about other records: search text and references (#2346).

``derived.free_notes`` has one row for each Note. The command that changes a
Note writes the row in its own transaction (:func:`refresh`), so a read finds
the current text, except while ``derived.rebuild`` fills the table after a
restore.

The row says which Notes to read. Each occurrence, with its snippet, comes
from the Note's text. A Concept is matched by name at read time, through the
Library's Concept keys, so a rename needs no new index.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Collection, Iterable
from typing import Any, LiteralString

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.notes.rules import EXCERPT_CHARS
from backend.domain.research.research_markup import (
    RecordLink,
    ResearchMarkup,
    canonical_concept_name,
    parse_research_markup,
)
from backend.domain.research.rules import note_snippet
from backend.domain.search.queries import split_query

_LOCK_SQL: LiteralString = """
SELECT id, body FROM prks.notes WHERE library_id = %(library_id)s AND id = %(note_id)s FOR SHARE
"""
_VALUES: LiteralString = """prks.search_spellings(n.title) AS title_norm,
       prks.search_norm(prks.search_words(concat_ws(' ', nullif(n.title, ''), nullif(n.body, '')))) AS text_norm"""
_WRITE_SQL: LiteralString = """
INSERT INTO derived.free_notes (library_id, note_id, title_norm, text_norm, links)
SELECT n.library_id, n.id, """ + _VALUES + """, %(links)s
FROM prks.notes n WHERE n.library_id = %(library_id)s AND n.id = %(note_id)s
ON CONFLICT (note_id) DO UPDATE
SET title_norm = EXCLUDED.title_norm, text_norm = EXCLUDED.text_norm, links = EXCLUDED.links
WHERE free_notes.library_id = %(library_id)s
"""
_DELETE_SQL: LiteralString = "DELETE FROM derived.free_notes WHERE library_id = %(library_id)s AND note_id = %(note_id)s"
ORPHANS_SQL: LiteralString = """
DELETE FROM derived.free_notes f
WHERE f.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM prks.notes n WHERE n.library_id = f.library_id AND n.id = f.note_id)
"""
# The Notes without a row, or with the row of another text.
STALE_SQL: LiteralString = """
SELECT v.id FROM (SELECT n.library_id, n.id, """ + _VALUES + """ FROM prks.notes n
                  WHERE n.library_id = %(library_id)s) v
LEFT JOIN derived.free_notes f ON f.library_id = v.library_id AND f.note_id = v.id
WHERE f.title_norm IS DISTINCT FROM v.title_norm OR f.text_norm IS DISTINCT FROM v.text_norm
"""

_NAMING_SQL: LiteralString = """
SELECT n.id, n.title, n.body FROM derived.free_notes f
JOIN prks.notes n ON n.library_id = f.library_id AND n.id = f.note_id
WHERE f.library_id = %(library_id)s AND f.links && %(links)s::text[]
ORDER BY n.updated_at DESC, n.id COLLATE "C"
"""
_CONCEPT_LINKS_SQL: LiteralString = """
SELECT DISTINCT l.link FROM derived.free_notes f CROSS JOIN LATERAL unnest(f.links) AS l (link)
WHERE f.library_id = %(library_id)s AND starts_with(l.link, 'concept:')
  AND prks.identity_key(substr(l.link, 9)) IN (
    SELECT key FROM prks.concept_keys WHERE library_id = %(library_id)s AND concept_id = %(concept_id)s)
"""
_CONCEPT_COUNTS_SQL: LiteralString = """
SELECT k.concept_id AS record_id, sum(l.n) AS count
FROM (SELECT u.link, count(*) AS n FROM derived.free_notes f CROSS JOIN LATERAL unnest(f.links) AS u (link)
      WHERE f.library_id = %(library_id)s AND starts_with(u.link, 'concept:') GROUP BY u.link) l
JOIN prks.concept_keys k ON k.library_id = %(library_id)s AND k.key = prks.identity_key(substr(l.link, 9))
GROUP BY k.concept_id
"""
_ARGUMENT_COUNTS_SQL: LiteralString = """
SELECT a.id AS record_id, count(*) AS count
FROM derived.free_notes f CROSS JOIN LATERAL unnest(f.links) AS u (link)
JOIN prks.arguments a ON a.library_id = f.library_id AND a.id = substr(u.link, 10)
WHERE f.library_id = %(library_id)s AND starts_with(u.link, 'argument:')
GROUP BY a.id
"""
# Every word in the title or the text, each in either spelling of its "đ"
# (docs/postgresql-architecture.md §8.3). The first word is the index condition.
# Punctuation goes from the ends of a word only: the stored text keeps "o'reilly".
_SEARCH_SQL: LiteralString = r"""
WITH patterns AS (
  SELECT array_agg('%%' || prks.like_escape(d) || '%%' ORDER BY i) AS p,
         array_agg('%%' || prks.like_escape(dj) || '%%' ORDER BY i) AS q
  FROM (SELECT regexp_replace(prks.search_norm(t), '^[[:punct:]]+|[[:punct:]]+$', '', 'g') AS d,
               regexp_replace(prks.search_norm(prks.search_dj(t)), '^[[:punct:]]+|[[:punct:]]+$', '', 'g') AS dj, i
        FROM unnest(%(tokens)s::text[]) WITH ORDINALITY AS u (t, i)) cleaned
  WHERE d <> ''
)
SELECT f.note_id
FROM derived.free_notes f
JOIN prks.notes n ON n.library_id = f.library_id AND n.id = f.note_id
CROSS JOIN patterns
WHERE f.library_id = %(library_id)s
  AND (f.text_norm LIKE p[1] OR f.text_norm LIKE q[1])
  AND NOT EXISTS (SELECT 1 FROM unnest(p, q) AS word (d, dj)
                  WHERE f.text_norm NOT LIKE word.d AND f.text_norm NOT LIKE word.dj)
ORDER BY (NOT EXISTS (SELECT 1 FROM unnest(p, q) AS word (d, dj)
                      WHERE f.title_norm NOT LIKE word.d AND f.title_norm NOT LIKE word.dj)) DESC,
         n.updated_at DESC, f.note_id COLLATE "C"
"""


def _name(name: str) -> str:
    return "name:" + hashlib.md5(name.encode("utf-8"), usedforsecurity=False).hexdigest()


def _link(link: RecordLink) -> str:
    return _name(link.target) if link.kind == "name" else f"{link.kind}:{link.target}"


def _links(markup: ResearchMarkup) -> list[str]:
    found = [(ref.start, "concept:" + canonical_concept_name(ref.name)) for ref in markup.concept_refs]
    found += [(ref.start, "argument:" + ref.argument_id) for ref in markup.argument_refs]
    found += [(link.start, _link(link)) for link in markup.record_links]
    return [link for _, link in sorted(found)]


def refresh(scope: LibraryScope, note_ids: Iterable[str]) -> None:
    """Write the rows of the given Notes from their text; a Note that is gone gets none."""
    for note_id in note_ids:
        note = scope.execute(_LOCK_SQL, {"note_id": note_id}).fetchone()
        if note is not None:
            scope.execute(_WRITE_SQL, {"note_id": note_id, "links": _links(parse_research_markup(str(note["body"])))})


def forget(scope: LibraryScope, note_id: str) -> None:
    scope.execute(_DELETE_SQL, {"note_id": note_id})


Spans = Callable[[ResearchMarkup], list[tuple[int, int]]]


def _mentions(scope: LibraryScope, links: Collection[str], spans: Spans) -> list[dict[str, Any]]:
    """``{note_id, title, excerpt, occurrences}`` of each Note that names one of ``links``, the one changed last first."""
    if not links:
        return []
    found = []
    for note in scope.execute(_NAMING_SQL, {"links": sorted(links)}):
        body = str(note["body"])
        occurrences = []
        for start, end in spans(parse_research_markup(body)):
            snippet, snippet_start = note_snippet(body, start, end)
            occurrences.append({"start": start, "end": end, "snippet": snippet, "snippet_start": snippet_start})
        if occurrences:
            found.append({"note_id": str(note["id"]), "title": str(note["title"]), "excerpt": body[:EXCERPT_CHARS],
                          "occurrences": occurrences})
    return found


def linking(scope: LibraryScope, kind: str, ids: Collection[str], names: Collection[str]) -> list[dict[str, Any]]:
    """The Notes that link to a Work, a Person or a Note by one of ``ids`` or lower-case ``names``."""
    return _mentions(
        scope, {f"{kind}:{one}" for one in ids} | {_name(name) for name in names},
        lambda markup: [(link.start, link.end) for link in markup.record_links
                        if link.target in (names if link.kind == "name" else ids if link.kind == kind else ())])


def naming_concept(scope: LibraryScope, concept_id: str) -> list[dict[str, Any]]:
    links = {str(row["link"]) for row in scope.execute(_CONCEPT_LINKS_SQL, {"concept_id": concept_id})}
    return _mentions(scope, links, lambda markup: [
        (ref.start, ref.end) for ref in markup.concept_refs
        if "concept:" + canonical_concept_name(ref.name) in links])


def naming_argument(scope: LibraryScope, argument_id: str) -> list[dict[str, Any]]:
    return _mentions(scope, {"argument:" + argument_id}, lambda markup: [
        (ref.start, ref.end) for ref in markup.argument_refs if ref.argument_id == argument_id])


def _counts(scope: LibraryScope, statement: LiteralString) -> dict[str, int]:
    return {str(row["record_id"]): int(row["count"]) for row in scope.execute(statement)}


def concept_counts(scope: LibraryScope) -> dict[str, int]:
    """Concept id -> how often the Notes name it."""
    return _counts(scope, _CONCEPT_COUNTS_SQL)


def argument_counts(scope: LibraryScope) -> dict[str, int]:
    """Argument id -> how often the Notes name it."""
    return _counts(scope, _ARGUMENT_COUNTS_SQL)


def search(scope: LibraryScope, text: str) -> list[str]:
    """The Notes that hold every word of ``text``: title matches first, then the one changed last.

    Raises :class:`~backend.domain.search.queries.QueryRefused` for a query past a limit.
    """
    return with_words(scope, split_query(text))


def with_words(scope: LibraryScope, tokens: list[str]) -> list[str]:
    """:func:`search` for words that are already apart."""
    return [str(row["note_id"]) for row in scope.execute(_SEARCH_SQL, {"tokens": tokens})] if tokens else []
