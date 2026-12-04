"""Import BibTeX and RIS files as metadata-only Works (#1597).

:func:`preview` reads a file (``bib_import_parse``) and marks each entry
whose DOI or ISBN a Work of this Library already has, or an earlier entry of
the file already has, as a duplicate. :func:`commit` reads the same file
again and creates the chosen entries through
``work_commands.insert_without_files``: one SERIALIZABLE transaction, after
the duplicate check runs again inside it, so a refusal creates nothing. The
same transaction records the client's import key (``prks.work_imports``), so
a retry after a lost answer creates nothing twice.

Both need ``EDIT_LIBRARY``, as a manual edit does, and see only the acting
Library's Works. A DOI matches case-insensitively in any spelling
(``identifiers.doi_key``); an ISBN matches in either length
(``identifiers.isbn_keys``), but only between whole publications: a chapter
or a paper shares its book's ISBN.
"""

from __future__ import annotations

import hashlib
import json
import logging
import uuid
from typing import Any, LiteralString, Optional, cast

from psycopg.types.json import Jsonb

from backend.db.database import Database, Isolation
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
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


def _entry_json(entry: parse.ParsedEntry, duplicate: Optional[dict[str, Any]]) -> dict[str, Any]:
    return {
        "number": entry.number,
        "line": entry.line,
        "key": entry.key,
        "entry_type": entry.entry_type,
        "fields": dict(entry.fields),
        "skipped": list(entry.skipped),
        "duplicate": (duplicate or {}).get("work"),
        "duplicate_of_entry": (duplicate or {}).get("entry"),
    }


def _error_json(error: parse.EntryError) -> dict[str, Any]:
    return {"number": error.number, "line": error.line, "key": error.key, "message": error.message}


def preview(db: Database, ctx: RequestContext, data: Any) -> dict[str, Any]:
    """``POST /api/works/import-preview``: the file's entries, duplicates marked, and its failures."""
    fmt, text = _request(data)
    result = _parsed(fmt, text)
    library = library_query(db, ctx, _library_identifiers, capability=Capability.EDIT_LIBRARY)
    duplicates = _duplicates(result.entries, library)
    return {
        "format": fmt,
        "entries": [_entry_json(entry, duplicates.get(entry.number)) for entry in result.entries],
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


_RECORDED: LiteralString = """
SELECT user_id, request_sha256, created FROM prks.work_imports
WHERE library_id = %(library_id)s AND import_key = %(import_key)s
"""
_RECORD: LiteralString = """
INSERT INTO prks.work_imports (library_id, user_id, import_key, request_sha256, created)
VALUES (%(library_id)s, %(user_id)s, %(import_key)s, %(request_sha256)s, %(created)s)
"""


def _import_key(data: dict[str, Any]) -> str:
    value = data.get("import_key")
    try:
        return str(uuid.UUID(value)) if isinstance(value, str) else ""
    except ValueError:
        return ""


def _request_sha256(fmt: str, text: str, chosen: list[parse.ParsedEntry]) -> str:
    request = {"format": fmt, "text": text, "entries": [entry.number for entry in chosen]}
    return hashlib.sha256(json.dumps(request, sort_keys=True).encode("utf-8")).hexdigest()


def commit(db: Database, ctx: RequestContext, data: Any) -> dict[str, Any]:
    """``POST /api/works/import``: create the chosen entries as Works, all or none.

    ``data`` is the preview's ``format`` and ``text`` with ``entries``, the
    chosen entry numbers, and ``import_key``, a UUID the client makes for this
    import. An entry that failed to parse, or that matches a Work of this
    Library or another chosen entry, refuses the whole import. A request by the
    same user that repeats an import key with the same file and choice answers
    the first import's Works and creates nothing.
    """
    from backend.domain.works import work_commands

    fmt, text = _request(data)
    body = cast(dict[str, Any], data)
    import_key = _import_key(body)
    if not import_key:
        raise ImportRefused("import_key must be a UUID.", "invalid_request")
    if ctx.user_id is None:
        raise ImportRefused("An import needs a signed-in user.", "invalid_request")
    chosen = _chosen(body, _parsed(fmt, text))
    in_file = {number: found["entry"] for number, found in _duplicates(chosen, {}).items()}
    if in_file:
        number = min(in_file)
        raise ImportRefused(f"Entry {number} has the same identifier as entry {in_file[number]}.",
                            "IMPORT_DUPLICATE", 409,
                            {"duplicates": [{"number": n, "entry": e} for n, e in sorted(in_file.items())]})
    request_sha256 = _request_sha256(fmt, text, chosen)
    key = {"user_id": ctx.user_id, "import_key": import_key}
    works = work_commands.prepare_without_files(
        [work_commands.new_work_fields(source_kind="pdf", **entry.fields) for entry in chosen])

    def run(scope: LibraryScope) -> tuple[list[dict[str, Any]], bool]:
        recorded = scope.execute(_RECORDED, {"import_key": import_key}).fetchone()
        if recorded is not None:
            if recorded["user_id"] != ctx.user_id or recorded["request_sha256"] != request_sha256:
                raise ImportRefused("This import key was used for another import.", "IMPORT_KEY_REUSED", 409,
                                    {"duplicates": []})
            return list(recorded["created"]), False
        found = _duplicates(chosen, _library_identifiers(scope))
        if found:
            raise ImportRefused(
                "An entry matches a Work already in this Library.", "IMPORT_DUPLICATE", 409,
                {"duplicates": [{"number": number, "work_id": hit["work"]["work_id"]}
                                for number, hit in sorted(found.items())]})
        ids = work_commands.insert_without_files(scope, works)
        created = [{"number": entry.number, "work_id": work_id} for entry, work_id in zip(chosen, ids)]
        scope.execute(_RECORD, {**key, "request_sha256": request_sha256, "created": Jsonb(created)})
        return created, True

    created, new = library_command(db, ctx, Capability.EDIT_LIBRARY, run, isolation=Isolation.SERIALIZABLE)
    LOGGER.info("works_import format=%s created=%s replayed=%s", fmt, len(created), not new)
    return {"created": created}
