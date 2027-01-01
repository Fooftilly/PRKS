"""Bangs: limits typed into the text of a search, such as ``consciousness !a nagel !y 1970-1980`` (#2269).

A bang is ``!`` with one of the names of :data:`NAMES`, a word of its own
outside quotation marks. It applies to the text after it, up to the next
bang, and a Work must hold every clause. Clauses of one kind of which a Work
has a single value (:data:`SINGLE`) are alternatives: ``!s planned !s paused``.
A bang without text limits nothing. Any other word with an exclamation mark is
text of the search.

``frontend-app/src/features/search/bangs.ts`` parses the same text for the
labels of the Search page. ``tests/fixtures/search_bangs.json`` holds both to
one answer.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.search import queries, text
from backend.domain.works.metadata_rules import DOC_TYPES, WORK_STATUSES

NAMES = {
    "a": "author", "author": "author",
    "y": "year", "year": "year",
    "j": "journal", "journal": "journal",
    "t": "tag", "tag": "tag",
    "n": "notes", "notes": "notes",
    "h": "highlights", "highlights": "highlights",
    "pdf": "pdf",
    "s": "status", "status": "status",
    "type": "type",
    "format": "format",
}
SINGLE = frozenset({"year", "status", "type", "format"})
# Each clause is a query of its own.
MAX_CLAUSES = 12

_BANG = re.compile(r"(?<!\S)!([A-Za-z]+)(?!\S)")


@dataclass(frozen=True)
class Clause:
    kind: str
    value: str


@dataclass(frozen=True)
class Search:
    """The text of a search before its first bang, and its clauses."""

    text: str
    clauses: list[Clause]


def parse(written: str) -> Search:
    quoted = [match.span() for match in queries.PHRASE.finditer(written)]
    found = [match for match in _BANG.finditer(written)
             if match[1].lower() in NAMES and not any(start < match.start() < end for start, end in quoted)]
    if not found:
        return Search(written.strip(), [])
    ends = [match.start() for match in found[1:]] + [len(written)]
    clauses = [Clause(NAMES[match[1].lower()], written[match.end():end].strip())
               for match, end in zip(found, ends, strict=True)]
    return Search(written[:found[0].start()].strip(), [clause for clause in clauses if clause.value])


# -- years ----------------------------------------------------------------------------

_YEAR = r"([0-9]{1,4})(?:\s*(BCE?|CE|AD))?"
_SPAN = re.compile(rf"(?:{_YEAR})?\s*[-\u2013\u2014]\s*(?:{_YEAR})?|{_YEAR}", re.IGNORECASE)
_FIRST_YEAR = re.compile(rf"(?<![0-9]){_YEAR}(?![0-9])", re.IGNORECASE)
_ALWAYS = 10_000


def _year(digits: str, era: Optional[str]) -> int:
    return -int(digits) if era and era.upper() in ("BC", "BCE") else int(digits)


def year_span(value: str) -> Optional[tuple[int, int]]:
    """``1974``, ``1970-1980``, ``1970-``, ``-1980``, ``1998-99`` or ``400-350 BCE`` as its first and last year."""
    match = _SPAN.fullmatch(value.strip())
    if match is None or not any(match.group(1, 3, 5)):
        return None
    start, start_era, end, end_era, only, only_era = match.groups()
    if only:
        return _year(only, only_era), _year(only, only_era)
    if start and end and not start_era:
        start_era = end_era
        if len(end) < len(start) and not end_era:
            end = start[:len(start) - len(end)] + end
    span = (_year(start, start_era) if start else -_ALWAYS, _year(end, end_era) if end else _ALWAYS)
    return span if span[0] <= span[1] else None


def _stored_span(year: str, published_date: str) -> Optional[tuple[int, int]]:
    """The years of a Year, whose text is free (``c. 1970``, ``1998-1999``), else of a date: ``2001-12`` is a month of 2001."""
    span = year_span(year)
    if span is not None:
        return span
    first = _FIRST_YEAR.search(year or published_date)
    if first is None:
        return None
    only = _year(first[1], first[2])
    return only, only


# -- names of a status, a type or a format --------------------------------------------------------

STATUS_NAMES = {name: (name,) for name in WORK_STATUSES}
TYPE_NAMES = {name: (name,) for name in DOC_TYPES} | {
    "inbook": ("inbook", "chapter"),
    "incollection": ("incollection", "in collection"),
    "inproceedings": ("inproceedings", "in proceedings", "conference paper"),
    "mastersthesis": ("mastersthesis", "master's thesis", "masters thesis", "thesis"),
    "phdthesis": ("phdthesis", "phd thesis", "thesis", "dissertation"),
    "techreport": ("techreport", "technical report", "report"),
    "audio": ("audio", "recording"),
    "archival": ("archival", "archive document", "archive"),
    "film": ("film", "movie"),
    "lecture": ("lecture", "talk"),
}
#: What a Work is made of; each Work has one. ``frontend-app/src/domain/work-format.ts`` says the same of a row.
FORMAT_NAMES = {
    "pdf": ("pdf",),
    "video": ("video",),
    "sound": ("sound", "audio", "recording"),
    "pictures": ("pictures", "picture", "photos", "scan"),
    "ebook": ("ebook", "e book", "epub"),
    "text": ("text", "text file", "markdown"),
    "paper": ("paper", "on paper"),
    "none": ("none", "no file", "without a file"),
}


def named(names: dict[str, tuple[str, ...]], value: str) -> list[str]:
    """The keys of ``names`` that ``value`` names whole, else those with a name that starts with it."""
    wanted = " ".join(re.split(r"[\s_-]+", value.strip().strip('"').lower().replace("\u2019", "'")))
    if not wanted:
        return []
    whole = [key for key, all_names in names.items() if wanted in (name.lower() for name in all_names)]
    return whole or [key for key, all_names in names.items() if any(name.lower().startswith(wanted) for name in all_names)]


# -- the Works of a clause --------------------------------------------------------------

# Every word and phrase of a clause, as `queries` compares one with a field.
PART: LiteralString = r"""
WITH part AS MATERIALIZED (
  SELECT ARRAY['%%' || prks.like_escape(prks.search_token(t)) || '%%',
               '%%' || prks.like_escape(prks.search_token(prks.search_dj(t))) || '%%',
               '%%' || prks.like_escape(prks.search_norm(t)) || '%%'] AS needle,
         to_tsquery('prks.prks_search'::regconfig, prks.tsquery_word(t)) AS tq, NULL::text[] AS phrase
  FROM unnest(%(words)s::text[]) AS t
  WHERE prks.search_token(t) <> ''
  UNION ALL
  SELECT NULL, NULL, prks.phrase_patterns(p) FROM unnest(%(phrases)s::text[]) AS p
  WHERE prks.phrase_patterns(p) IS NOT NULL
)
"""
# The folded text of derived.work_search decides first: folding a field again
# is only for the few Works that hold the word anywhere.
_AUTHOR_SQL: LiteralString = PART + """
SELECT w.id AS work_id
FROM prks.works w
JOIN derived.work_search s ON s.library_id = w.library_id AND s.work_id = w.id
WHERE w.library_id = %(library_id)s
  AND (SELECT bool_and(CASE WHEN part.phrase IS NULL
         THEN (s.doc @@ part.tq AND ts_filter(s.doc, '{b}') @@ part.tq) OR s.people_norm LIKE ANY (part.needle)
           OR (s.text_norm LIKE ANY (part.needle) AND prks.search_spellings(w.author_text) LIKE ANY (part.needle))
         ELSE s.phrases LIKE ANY (part.phrase) AND prks.search_holds(
           concat_ws(E'\n', s.people_norm, prks.search_spellings(w.author_text)), NULL, NULL, part.phrase) END) FROM part)
"""
_JOURNAL_SQL: LiteralString = PART + """
SELECT w.id AS work_id
FROM prks.works w
JOIN derived.work_search s ON s.library_id = w.library_id AND s.work_id = w.id
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
WHERE w.library_id = %(library_id)s AND m.journal <> ''
  AND (SELECT bool_and(CASE WHEN part.phrase IS NULL THEN s.doc @@ part.tq OR s.details_norm LIKE ANY (part.needle)
                            ELSE s.phrases LIKE ANY (part.phrase) END
                       AND prks.search_holds(prks.search_spellings(m.journal), part.needle, part.tq, part.phrase)) FROM part)
"""
# One name of the Tag, its own or an alias, holds the whole clause.
_TAG_SQL: LiteralString = PART + """
SELECT DISTINCT wt.work_id
FROM (
  SELECT t.id, t.name FROM prks.tags t WHERE t.library_id = %(library_id)s
  UNION ALL
  SELECT a.tag_id, a.alias FROM prks.tag_aliases a WHERE a.library_id = %(library_id)s
) label
JOIN prks.work_tags wt ON wt.library_id = %(library_id)s AND wt.tag_id = label.id
WHERE (SELECT bool_and(prks.search_holds(prks.search_spellings(label.name), part.needle, part.tq, part.phrase)) FROM part)
"""
_NOTES_SQL: LiteralString = PART + """
SELECT n.work_id
FROM prks.work_notes n
JOIN derived.work_search s ON s.library_id = n.library_id AND s.work_id = n.work_id
WHERE n.library_id = %(library_id)s AND n.kind = 'research' AND n.body <> ''
  AND (SELECT bool_and(CASE WHEN part.phrase IS NULL
         THEN (s.doc @@ part.tq AND ts_filter(s.doc, '{d}') @@ part.tq)
           OR (s.text_norm LIKE ANY (part.needle) AND prks.search_spellings(n.body) LIKE ANY (part.needle))
         ELSE s.phrases LIKE ANY (part.phrase) AND prks.search_phrase(n.body) LIKE ANY (part.phrase) END) FROM part)
"""
_YEARS_SQL: LiteralString = """
SELECT w.id AS work_id, btrim(m.year) AS year, coalesce(m.published_date, '') AS published_date
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
WHERE w.library_id = %(library_id)s AND (m.year <> '' OR m.published_date <> '')
"""
_STATUS_SQL: LiteralString = """
SELECT w.id AS work_id FROM prks.works w
WHERE w.library_id = %(library_id)s AND w.status = ANY(%(names)s::text[])
"""
_TYPE_SQL: LiteralString = """
SELECT w.id AS work_id
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
WHERE w.library_id = %(library_id)s AND coalesce(nullif(m.doc_type, ''), 'misc') = ANY(%(names)s::text[])
"""
_FORMAT_SQL: LiteralString = """
SELECT w.id AS work_id
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
LEFT JOIN prks.assets a ON a.library_id = m.library_id AND a.id = m.primary_asset_id
WHERE w.library_id = %(library_id)s
  AND CASE a.kind
        WHEN 'managed_file' THEN 'pdf'
        WHEN 'external_stream' THEN 'video'
        WHEN 'video_file' THEN 'video'
        WHEN 'media_file' THEN 'sound'
        WHEN 'picture_file' THEN 'pictures'
        WHEN 'iiif_picture' THEN 'pictures'
        WHEN 'book_file' THEN 'ebook'
        WHEN 'text_file' THEN 'text'
        ELSE CASE w.copy_kind WHEN 'paper' THEN 'paper' ELSE 'none' END
      END = ANY(%(names)s::text[])
"""
_BY_NAME: dict[str, tuple[dict[str, tuple[str, ...]], LiteralString]] = {
    "status": (STATUS_NAMES, _STATUS_SQL), "type": (TYPE_NAMES, _TYPE_SQL), "format": (FORMAT_NAMES, _FORMAT_SQL),
}
_BY_TEXT: dict[str, LiteralString] = {"author": _AUTHOR_SQL, "journal": _JOURNAL_SQL, "tag": _TAG_SQL, "notes": _NOTES_SQL}


def _years(scope: LibraryScope, value: str) -> set[str]:
    wanted = year_span(value)
    if wanted is None:
        return set()
    spans: dict[tuple[str, str], Optional[tuple[int, int]]] = {}
    found: set[str] = set()
    for row in scope.execute(_YEARS_SQL):
        written = (str(row["year"]), str(row["published_date"]))
        if written not in spans:
            spans[written] = _stored_span(*written)
        span = spans[written]
        if span is not None and span[0] <= wanted[1] and wanted[0] <= span[1]:
            found.add(str(row["work_id"]))
    return found


def _clause_work_ids(scope: LibraryScope, clause: Clause) -> set[str]:
    if clause.kind == "year":
        return _years(scope, clause.value)
    if clause.kind == "pdf":
        return set(text.file_text_matches(scope, clause.value, limit=None, kinds=("managed_file", "book_file", "text_file")))
    if clause.kind == "highlights":
        from backend.domain.annotations import highlights

        return highlights.work_ids_with(scope, clause.value)
    if clause.kind in _BY_NAME:
        names, sql = _BY_NAME[clause.kind]
        rows = scope.execute(sql, {"names": named(names, clause.value)})
    else:
        query = queries.parse_query(clause.value)
        rows = scope.execute(_BY_TEXT[clause.kind], {"words": query.words, "phrases": query.phrases})
    return {str(row["work_id"]) for row in rows}


def check_number(clauses: list[Clause]) -> None:
    """Raises :class:`~backend.domain.search.queries.QueryRefused` for more clauses than a search can have."""
    if len(clauses) > MAX_CLAUSES:
        raise queries.QueryRefused(f"The search has more than {MAX_CLAUSES} limits.", "QUERY_TOO_COMPLEX")


def work_ids(scope: LibraryScope, clauses: list[Clause]) -> set[str]:
    """The Works that hold every clause; ``clauses`` is not empty."""
    check_number(clauses)
    groups: dict[str, set[str]] = {}
    for at, clause in enumerate(clauses):
        group = clause.kind if clause.kind in SINGLE else str(at)
        groups.setdefault(group, set()).update(_clause_work_ids(scope, clause))
    return set.intersection(*groups.values())
