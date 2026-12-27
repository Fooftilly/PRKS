"""Import BibTeX and RIS files as metadata-only Works (#1597).

:func:`preview` reads a file (``bib_import_parse``) and marks each entry
whose DOI or ISBN a Work of this Library already has, or an earlier entry of
the file already has, as a duplicate. An entry with the title, year and first
author of one is marked as a probable duplicate, which the editor may still
import. :func:`commit` reads the same file
again and creates the chosen entries through
``work_commands.insert_without_files``: one SERIALIZABLE transaction, after
the duplicate check runs again inside it, so a refusal creates nothing. The
import is a keyed request (``request_outcomes``): a retry after a lost answer
creates nothing twice.

Both need ``EDIT_LIBRARY``, as a manual edit does, and see only the acting
Library's Works. A DOI matches case-insensitively in any spelling
(``identifiers.doi_key``); an ISBN matches in either length
(``identifiers.isbn_keys``), but only between whole publications: a chapter
or a paper shares its book's ISBN. A probable match ignores case, accents and
punctuation, and is none when both sides give another DOI, volume or issue.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, LiteralString, Optional, cast


from backend.db.database import Database, Isolation
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.request_outcomes import RequestKey
from backend.domain.works import bib_import_parse as parse
from backend.domain.works.identifiers import doi_key, isbn_keys
from backend.domain.works.rules import PRKS_BULK_WORK_MAX

LOGGER = logging.getLogger("prks.server")

FORMATS = ("bibtex", "ris")
#: The most text one file may hold, in characters.
MAX_TEXT_CHARS = 5 * 1024 * 1024
#: The most entries one file may hold.
MAX_ENTRIES = PRKS_BULK_WORK_MAX
_PART_TYPES = frozenset({"inbook", "incollection", "inproceedings"})

_IDENTIFIERS: LiteralString = """
SELECT w.id AS work_id, w.title, m.doi, m.isbn, m.doc_type
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.work_id = w.id
WHERE w.library_id = %(library_id)s
  AND (coalesce(m.doi, '') <> '' OR coalesce(m.isbn, '') <> '')
ORDER BY w.created_at, w.id
"""

_CITATIONS: LiteralString = """
SELECT w.id AS work_id, w.title, w.author_text, m.title AS version_title,
       m.year, m.published_date, m.doi, m.volume, m.issue, a.name AS linked_author
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.work_id = w.id
LEFT JOIN LATERAL (
  SELECT coalesce(r.credit_name, nullif(p.last_name, ''), p.first_name) AS name
  FROM prks.roles r
  JOIN prks.persons p ON p.library_id = r.library_id AND p.id = r.person_id
  WHERE r.library_id = w.library_id AND r.work_id = w.id AND r.role_type = 'Author'
    AND (r.manifestation_id IS NULL OR r.manifestation_id = m.id)
  ORDER BY r.order_index, r.seq
  LIMIT 1
) a ON true
WHERE w.library_id = %(library_id)s
ORDER BY w.created_at, w.id
"""


class ImportRefused(ValueError):
    """A request this import refuses; ``code`` and ``http_status`` are its answer."""

    def __init__(self, message: str, code: str, http_status: int = 400,
                 detail: Optional[dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.http_status = http_status
        self.detail = detail or {}


def _identifier_keys(fields: dict[str, str]) -> list[tuple[str, str]]:
    keys: list[tuple[str, str]] = []
    doi = doi_key(fields.get("doi"))
    if doi:
        keys.append(("doi", doi))
    if fields.get("doc_type") not in _PART_TYPES:
        keys.extend(("isbn", key) for key in isbn_keys(fields.get("isbn")))
    return keys


def _library_identifiers(scope: LibraryScope) -> dict[tuple[str, str], dict[str, str]]:
    """Each DOI and ISBN key of this Library's Works, to the first Work that has it."""
    found: dict[tuple[str, str], dict[str, str]] = {}
    for row in scope.execute(_IDENTIFIERS).fetchall():
        fields = {"doi": row["doi"] or "", "isbn": row["isbn"] or "", "doc_type": row["doc_type"] or ""}
        for key in _identifier_keys(fields):
            found.setdefault(key, {"work_id": str(row["work_id"]), "title": str(row["title"] or ""),
                                   "identifier": key[0]})
    return found


# Letters that no accent makes, so that decomposition leaves them.
_BASE_LETTERS = str.maketrans({"\u0111": "d", "\u00f0": "d", "\u0142": "l", "\u00f8": "o", "\u0127": "h",
                               "\u0131": "i", "\u00e6": "ae", "\u0153": "oe", "\u00fe": "th"})
_NOT_WORD_RE = re.compile(r"[\W_]+")
_YEAR_RE = re.compile(r"\d{4}")


def _words(value: Optional[str]) -> str:
    """``value`` without case, accents and punctuation: its words, one space apart."""
    letters = unicodedata.normalize("NFKD", (value or "").casefold())
    plain = "".join(c for c in letters if not unicodedata.combining(c)).translate(_BASE_LETTERS)
    return _NOT_WORD_RE.sub(" ", plain).strip()


def _family(name: Optional[str]) -> str:
    """The last word of a ``Family, Given`` or ``Given Family`` name's family part."""
    return _words((name or "").split(",", 1)[0]).rpartition(" ")[2]


@dataclass(frozen=True)
class _Citation:
    """What tells one publication from another when it has no shared identifier."""

    title: str
    year: str
    authors: frozenset[str]
    parts: tuple[str, str, str]

    @classmethod
    def read(cls, title: Optional[str], fields: dict[str, Optional[str]], *linked: Optional[str]) -> _Citation:
        written = fields.get("year") or fields.get("published_date") or ""
        year = _YEAR_RE.search(written)
        names = ((fields.get("author_text") or "").split(";")[0], *linked)
        return cls(_words(title), year.group() if year else _words(written), frozenset(filter(None, map(_family, names))),
                   (doi_key(fields.get("doi")) or "", _words(fields.get("volume")), _words(fields.get("issue"))))

    def matches(self, other: _Citation) -> bool:
        """Whether two of one title and year are probably one publication."""
        return ((bool(self.authors & other.authors) or self.authors == other.authors)
                and not any(mine and theirs and mine != theirs
                            for mine, theirs in zip(self.parts, other.parts)))


def _library_citations(scope: LibraryScope) -> list[tuple[_Citation, dict[str, str]]]:
    found: list[tuple[_Citation, dict[str, str]]] = []
    for raw in scope.execute(_CITATIONS).fetchall():
        row = cast(dict[str, Optional[str]], raw)
        work = {"work_id": str(row["work_id"]), "title": str(row["title"] or "")}
        for title in dict.fromkeys(filter(None, (row["title"], row["version_title"]))):
            found.append((_Citation.read(title, row, row["linked_author"]), work))
    return found


def _probable(entries: tuple[parse.ParsedEntry, ...], certain: dict[int, dict[str, Any]],
              library: list[tuple[_Citation, dict[str, str]]]) -> dict[int, dict[str, Any]]:
    """The probable duplicate of each entry that is no certain one, in the shape of :func:`_duplicates`."""
    out: dict[int, dict[str, Any]] = {}
    known: dict[tuple[str, str], list[tuple[_Citation, dict[str, Any]]]] = {}
    for citation, work in library:
        known.setdefault((citation.title, citation.year), []).append((citation, {"work": work}))
    for entry in entries:
        citation = _Citation.read(entry.fields["title"], {**entry.fields})
        if not citation.title:
            continue
        alike = known.setdefault((citation.title, citation.year), [])
        if entry.number not in certain:
            hit = next((found for other, found in alike if citation.matches(other)), None)
            if hit is not None:
                out[entry.number] = hit
        alike.append((citation, {"entry": entry.number}))
    return out


def _request(data: Any) -> tuple[str, str]:
    if not isinstance(data, dict):
        raise ImportRefused("JSON object body required", "invalid_request")
    body = cast(dict[str, Any], data)
    fmt = body.get("format")
    if fmt not in FORMATS:
        raise ImportRefused("Unknown import format.", "IMPORT_FORMAT")
    text = body.get("text")
    if not isinstance(text, str):
        raise ImportRefused("text must be the file's text.", "invalid_request")
    if len(text) > MAX_TEXT_CHARS:
        raise ImportRefused("The file is too large to import.", "IMPORT_TOO_LARGE", 413)
    return fmt, text


def _parsed(fmt: str, text: str) -> parse.ParseResult:
    try:
        return parse.parse_bibtex(text, MAX_ENTRIES) if fmt == "bibtex" else parse.parse_ris(text, MAX_ENTRIES)
    except parse.TooManyEntries:
        raise ImportRefused(f"The file holds more than {MAX_ENTRIES} entries.", "IMPORT_TOO_MANY", 413) from None


def _duplicates(entries: tuple[parse.ParsedEntry, ...] | list[parse.ParsedEntry],
                library: dict[tuple[str, str], dict[str, str]]) -> dict[int, dict[str, Any]]:
    """Each entry's duplicate: ``{"work": …}`` for a Work, ``{"entry": n}`` for an earlier entry."""
    out: dict[int, dict[str, Any]] = {}
    earlier: dict[tuple[str, str], int] = {}
    for entry in entries:
        for key in _identifier_keys(entry.fields):
            if key in library:
                out[entry.number] = {"work": library[key]}
                break
            if key in earlier:
                out.setdefault(entry.number, {"entry": earlier[key]})
        for key in _identifier_keys(entry.fields):
            earlier.setdefault(key, entry.number)
    return out


def _entry_json(entry: parse.ParsedEntry, duplicate: Optional[dict[str, Any]],
                probable: Optional[dict[str, Any]]) -> dict[str, Any]:
    return {
        "number": entry.number,
        "line": entry.line,
        "key": entry.key,
        "entry_type": entry.entry_type,
        "fields": dict(entry.fields),
        "skipped": list(entry.skipped),
        "unknown_codes": list(entry.unknown),
        "duplicate": (duplicate or {}).get("work"),
        "duplicate_of_entry": (duplicate or {}).get("entry"),
        "probable": (probable or {}).get("work"),
        "probable_of_entry": (probable or {}).get("entry"),
    }


def _error_json(error: parse.EntryError) -> dict[str, Any]:
    return {"number": error.number, "line": error.line, "key": error.key, "message": error.message}


def preview(db: Database, ctx: RequestContext, data: Any) -> dict[str, Any]:
    """``POST /api/works/import-preview``: the file's entries, certain and probable duplicates marked, and its failures."""
    fmt, text = _request(data)
    result = _parsed(fmt, text)
    identifiers, citations = library_query(
        db, ctx, lambda scope: (_library_identifiers(scope), _library_citations(scope)),
        capability=Capability.EDIT_LIBRARY)
    duplicates = _duplicates(result.entries, identifiers)
    probable = _probable(result.entries, duplicates, citations)
    return {
        "format": fmt,
        "entries": [_entry_json(entry, duplicates.get(entry.number), probable.get(entry.number))
                    for entry in result.entries],
        "errors": [_error_json(error) for error in result.errors],
    }


def _chosen(data: dict[str, Any], result: parse.ParseResult) -> list[parse.ParsedEntry]:
    raw = data.get("entries")
    if not isinstance(raw, list) or not raw:
        raise ImportRefused("Choose at least one entry to import.", "IMPORT_NOTHING_CHOSEN")
    by_number = {entry.number: entry for entry in result.entries}
    failed = {error.number for error in result.errors}
    numbers: set[int] = set()
    for item in cast(list[Any], raw):
        if not isinstance(item, int) or isinstance(item, bool):
            raise ImportRefused("entries must be entry numbers.", "invalid_request")
        if item in numbers:
            continue
        if item not in by_number:
            message = (f"Entry {item} cannot be imported: it has an error." if item in failed
                       else f"The file has no entry {item}.")
            raise ImportRefused(message, "IMPORT_ENTRY_INVALID")
        numbers.add(item)
    return [by_number[number] for number in sorted(numbers)]


def commit(db: Database, ctx: RequestContext, data: Any, key: RequestKey) -> dict[str, Any]:
    """``POST /api/works/import``: create the chosen entries as Works, all or none, keyed by ``key``.

    ``data`` is the preview's ``format`` and ``text`` with ``entries``, the
    chosen entry numbers. An entry that failed to parse, or that matches a
    Work of this Library or another chosen entry, refuses the whole import.
    """
    from backend.domain import request_outcomes
    from backend.domain.works import new_work, work_commands

    fmt, text = _request(data)
    body = cast(dict[str, Any], data)
    chosen = _chosen(body, _parsed(fmt, text))
    in_file = {number: found["entry"] for number, found in _duplicates(chosen, {}).items()}
    if in_file:
        number = min(in_file)
        raise ImportRefused(f"Entry {number} has the same identifier as entry {in_file[number]}.",
                            "IMPORT_DUPLICATE", 409,
                            {"duplicates": [{"number": n, "entry": e} for n, e in sorted(in_file.items())]})
    works = work_commands.prepare_without_files(
        [new_work.new_work_fields(source_kind="pdf", **entry.fields) for entry in chosen])

    def run(scope: LibraryScope) -> dict[str, Any]:
        found = _duplicates(chosen, _library_identifiers(scope))
        if found:
            raise ImportRefused(
                "An entry matches a Work already in this Library.", "IMPORT_DUPLICATE", 409,
                {"duplicates": [{"number": number, "work_id": hit["work"]["work_id"]}
                                for number, hit in sorted(found.items())]})
        ids = work_commands.insert_without_files(scope, works)
        return {"created": [{"number": entry.number, "work_id": work_id} for entry, work_id in zip(chosen, ids)]}

    answer = library_command(db, ctx, Capability.EDIT_LIBRARY,
                             lambda scope: request_outcomes.keyed(scope, ctx, key, run),
                             isolation=Isolation.SERIALIZABLE)
    LOGGER.info("works_import format=%s created=%s", fmt, len(answer["created"]))
    return answer
