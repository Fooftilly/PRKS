"""The dictionaries of a Library, and the word a reader looks up (#2349).

A Library's owner adds and removes dictionaries (``ADMIN_LIBRARY``); every
member looks words up (``READ_LIBRARY``). A lookup reads this database only:
nothing about the reading leaves the server, and the word is never logged.

**A lookup** compares :func:`prks.search_norm` keys, so "Uzročnog", "узрочног"
and "uzrocnog" are one word. An entry matches by its word or by an inflected
form. The language of the file comes first, then entries spelled exactly as
asked, then the language of the app. A row that is only a form
("existeth") leads to its word. When nothing matches, the nearest words are
those that share the longest beginning.

Definitions are in English, the language of the source. An English word also
shows its translations when the app itself is in Serbo-Croatian.
"""

from __future__ import annotations

import re
import unicodedata
import uuid
from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.db.library_isolation import InstanceScope
from backend.domain.dictionaries import sources
from backend.domain.dictionaries.load import ATTEMPTS, KIND
from backend.domain.dictionaries.wiktionary import MAX_WORD, is_cyrillic
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.search import search_commands
from backend.jobs import queue

MAX_ENTRIES = 6
MAX_TRANSLATIONS = 6
MAX_NEAREST = 5
#: A shorter beginning would match half the dictionary.
MIN_BEGINNING = 3

_LIST: LiteralString = """
SELECT d.language, d.state, d.error, d.read_bytes, d.total_bytes, d.entries, d.published,
       CASE WHEN d.state = 'ready' THEN pg_total_relation_size(('prks.dictionary_entries_' || d.language)::regclass)
       END AS stored_bytes,
       d.job_id
  FROM prks.library_dictionaries u JOIN prks.dictionaries d ON d.language = u.language
 WHERE u.library_id = %(library_id)s
"""
_JOB_LIVES: LiteralString = "SELECT 1 FROM prks.jobs WHERE id = %s AND state IN ('queued', 'running')"
_LOCK: LiteralString = "SELECT pg_advisory_xact_lock(hashtextextended('prks.dictionaries', 0))"
_STATE: LiteralString = "SELECT state, job_id FROM prks.dictionaries WHERE language = %s FOR UPDATE"
_BEGIN: LiteralString = """
INSERT INTO prks.dictionaries (language, state, job_id) VALUES (%(language)s, 'loading', %(job_id)s)
ON CONFLICT (language) DO UPDATE SET state = 'loading', job_id = EXCLUDED.job_id, error = NULL,
       read_bytes = 0, total_bytes = NULL, entries = 0, published = NULL
"""
_USE: LiteralString = """
INSERT INTO prks.library_dictionaries (library_id, language) VALUES (%(library_id)s, %(language)s)
ON CONFLICT DO NOTHING
"""
_LEAVE: LiteralString = """
DELETE FROM prks.library_dictionaries WHERE library_id = %(library_id)s AND language = %(language)s
RETURNING language
"""
_USED: LiteralString = "SELECT 1 FROM prks.library_dictionaries WHERE language = %s LIMIT 1"
_CLEAR: LiteralString = "SELECT prks.clear_dictionary(%s)"
_DROP: LiteralString = "DELETE FROM prks.dictionaries WHERE language = %s"

_COLUMNS: LiteralString = "e.language, e.position, e.word, e.kind, e.sound, e.senses, e.translations, e.lemmas"
_READABLE: LiteralString = """
  JOIN prks.dictionaries d ON d.language = e.language AND d.state = 'ready'
  JOIN prks.library_dictionaries u ON u.language = d.language AND u.library_id = %(library_id)s
"""
_MATCHES: LiteralString = "SELECT " + _COLUMNS + """,
       (e.word = %(word)s) AS same, (e.head = prks.search_norm(%(word)s)) AS own
  FROM prks.dictionary_entries e """ + _READABLE + """
 WHERE e.keys @> ARRAY[prks.search_norm(%(word)s)]
 ORDER BY (e.language IS NOT DISTINCT FROM %(file)s) DESC, same DESC, own DESC,
          (e.language IS NOT DISTINCT FROM %(app)s) DESC, e.position
 LIMIT 40
"""
_LEMMAS: LiteralString = "SELECT " + _COLUMNS + """
  FROM prks.dictionary_entries e """ + _READABLE + """
 WHERE e.language = %(language)s AND e.word = ANY (%(words)s) AND cardinality(e.senses) > 0
   AND e.head IN (SELECT prks.search_norm(w) FROM unnest(%(words)s::text[]) w)
 ORDER BY (e.kind = %(kind)s) DESC, e.position
 LIMIT 12
"""
_TRANSLATED: LiteralString = """
SELECT e.word FROM prks.dictionary_entries e """ + _READABLE + """
 WHERE e.language = 'sh' AND e.meanings @> ARRAY[prks.search_norm(%(word)s)] AND e.kind = %(kind)s
 ORDER BY cardinality(e.meanings), e.position
 LIMIT 40
"""
_NEAREST: LiteralString = """
SELECT DISTINCT ON (length(e.head), e.head) e.language, e.word FROM prks.dictionary_entries e """ + _READABLE + """
 WHERE e.head >= %(from)s AND e.head < %(to)s AND cardinality(e.senses) > 0
 ORDER BY length(e.head), e.head, e.position
 LIMIT 20
"""
_FILE_LANGUAGE: LiteralString = """
SELECT m.language FROM prks.works w
  JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
 WHERE w.library_id = %(library_id)s AND w.id = %(work_id)s
"""
_READY: LiteralString = """
SELECT d.language FROM prks.library_dictionaries u JOIN prks.dictionaries d ON d.language = u.language
 WHERE u.library_id = %(library_id)s AND d.state = 'ready'
 ORDER BY d.language
"""
_NORM: LiteralString = "SELECT prks.search_norm(%s) AS key"


class DictionaryRefused(ValueError):
    """The request names no dictionary or no word that PRKS can look up."""


def _known(language: str) -> str:
    if language not in sources.SOURCES:
        raise DictionaryRefused("No such dictionary.")
    return language


def _listed(scope: LibraryScope) -> list[dict[str, Any]]:
    used = {row["language"]: row for row in scope.execute(_LIST).fetchall()}
    loading = [row for row in used.values() if row["state"] == "loading"]
    stopped = set()
    if loading:
        with scope.instance_scope(InstanceScope.DICTIONARIES):
            stopped = {row["language"] for row in loading
                       if scope.execute_unscoped(_JOB_LIVES, (row["job_id"],)).fetchone() is None}
    listed = []
    for language, source in sources.SOURCES.items():
        row = used.get(language)
        state = "available" if row is None else "failed" if language in stopped else row["state"]
        listed.append({
            "language": language,
            "state": state,
            "error": "stopped" if language in stopped else row["error"] if row else None,
            "download_bytes": source.download_bytes,
            "stored_bytes": (row and row["stored_bytes"]) or source.stored_bytes,
            "read_bytes": row["read_bytes"] if row and state == "loading" else 0,
            "total_bytes": (row and row["total_bytes"]) or source.download_bytes,
            "entries": row["entries"] if row and state == "ready" else 0,
            "published": row["published"].date().isoformat() if row and row["published"] else None,
        })
    return listed


def _add(scope: LibraryScope, language: str) -> list[dict[str, Any]]:
    scope.execute_unscoped(_LOCK)
    row = scope.execute_unscoped(_STATE, (language,)).fetchone()
    live = False
    if row is not None and row["state"] == "loading":
        with scope.instance_scope(InstanceScope.DICTIONARIES):
            live = scope.execute_unscoped(_JOB_LIVES, (row["job_id"],)).fetchone() is not None
    if row is None or not (live or row["state"] == "ready"):
        # After every other job: a large dictionary keeps the worker busy for minutes.
        job_id = queue.enqueue_instance_job_for_library(
            scope, KIND, {"language": language}, singleton_key=KIND, priority=-10, max_attempts=ATTEMPTS)
        if not isinstance(job_id, uuid.UUID):  # pragma: no cover - only a dedupe key can coalesce
            raise RuntimeError("the dictionary job was not queued")
        scope.execute_unscoped(_BEGIN, {"language": language, "job_id": job_id})
    scope.execute(_USE, {"language": language})
    return _listed(scope)


def _remove(scope: LibraryScope, language: str) -> list[dict[str, Any]]:
    scope.execute_unscoped(_LOCK)
    if scope.execute(_LEAVE, {"language": language}).fetchone() is not None:
        with scope.instance_scope(InstanceScope.DICTIONARIES):
            used = scope.execute_unscoped(_USED, (language,)).fetchone() is not None
        if not used:
            scope.execute_unscoped(_DROP, (language,))
            scope.execute_unscoped(_CLEAR, (language,))
    return _listed(scope)


def clean_word(text: str) -> str:
    """The word or short phrase of a selection: without the punctuation around it, and joined over a line break."""
    joined = re.sub(r"[\u00ad]|(?<=\w)[-\u2010]\s*\n\s*", "", text)
    word = " ".join(joined.split())
    while word and not word[0].isalnum() and unicodedata.category(word[0])[0] != "M":
        word = word[1:]
    while word and not word[-1].isalnum() and unicodedata.category(word[-1])[0] != "M":
        word = word[:-1]
    if not word or len(word) > MAX_WORD:
        raise DictionaryRefused("Select one word or a short phrase.")
    return word


def _in_script_of(word: str, rows: list[Any]) -> list[Any]:
    """Serbo-Croatian words have an entry in each script: the one of ``word``, when there is one."""
    fitting = [row for row in rows if is_cyrillic(row["word"]) == is_cyrillic(word)]
    kept = {row["language"] for row in fitting}
    return [row for row in rows if row in fitting or row["language"] not in kept]


def _file_dictionary(scope: LibraryScope, work_id: str) -> Optional[str]:
    row = scope.execute(_FILE_LANGUAGE, {"work_id": work_id}).fetchone() if work_id else None
    return sources.dictionary_of(row["language"]) if row and row["language"] else None


def _look_up(scope: LibraryScope, word: str, work_id: str, app: Optional[str]) -> dict[str, Any]:
    file = _file_dictionary(scope, work_id)
    rows = _in_script_of(word, scope.execute(_MATCHES, {"word": word, "file": file, "app": app}).fetchall())
    found: dict[tuple[str, int], dict[str, Any]] = {}
    for row in rows:
        if row["senses"]:
            found.setdefault((row["language"], row["position"]), row)
            continue
        lemmas = scope.execute(_LEMMAS, {
            "language": row["language"], "words": row["lemmas"], "kind": row["kind"]}).fetchall()
        # "went" is a form of the verb "go", not of the noun.
        for lemma in [one for one in lemmas if one["kind"] == row["kind"]] or lemmas:
            found.setdefault((lemma["language"], lemma["position"]), lemma)
    entries = [_entry(scope, row, app) for row in list(found.values())[:MAX_ENTRIES]]
    return {
        "word": word, "entries": entries, "nearest": [] if entries else _nearest(scope, word, file or app),
        "dictionaries": [row["language"] for row in scope.execute(_READY).fetchall()],
        "files": search_commands.files_with(scope, word),
    }


def _entry(scope: LibraryScope, row: Any, app: Optional[str]) -> dict[str, Any]:
    translations: list[str] = []
    if row["language"] == "en" and app == "sh":
        translations = list(row["translations"])
        more = scope.execute(_TRANSLATED, {"word": row["word"], "kind": row["kind"]}).fetchall()
        known = {word.casefold() for word in translations}
        for other in more:
            if not is_cyrillic(other["word"]) and other["word"].casefold() not in known:
                known.add(other["word"].casefold())
                translations.append(other["word"])
    return {"language": row["language"], "word": row["word"], "kind": row["kind"], "sound": row["sound"],
            "senses": row["senses"], "translations": translations[:MAX_TRANSLATIONS]}


def _nearest(scope: LibraryScope, word: str, first: Optional[str]) -> list[dict[str, Any]]:
    answer = scope.execute_unscoped(_NORM, (word,)).fetchone()
    key = str(answer["key"]) if answer else ""
    for length in range(len(key), max(MIN_BEGINNING, len(key) * 2 // 3) - 1, -1):
        start = key[:length]
        rows = _in_script_of(word, scope.execute(
            _NEAREST, {"from": start, "to": start[:-1] + chr(ord(start[-1]) + 1)}).fetchall()) if start else []
        if rows:
            rows.sort(key=lambda row: row["language"] != first)
            return [{"language": row["language"], "word": row["word"]} for row in rows[:MAX_NEAREST]]
    return []


# --- commands for ``backend/api/dictionaries.py`` ---------------------------------------


def listed(db: Database, ctx: RequestContext) -> list[dict[str, Any]]:
    return library_query(db, ctx, _listed)


def added(db: Database, ctx: RequestContext, language: str) -> list[dict[str, Any]]:
    _known(language)
    return library_command(db, ctx, Capability.ADMIN_LIBRARY, lambda scope: _add(scope, language))


def removed(db: Database, ctx: RequestContext, language: str) -> list[dict[str, Any]]:
    _known(language)
    return library_command(db, ctx, Capability.ADMIN_LIBRARY, lambda scope: _remove(scope, language))


def looked_up(db: Database, ctx: RequestContext, text: str, *, work_id: str = "", app_language: str = "") -> dict[str, Any]:
    word = clean_word(text)
    app = sources.dictionary_of(app_language)
    return library_query(db, ctx, lambda scope: _look_up(scope, word, work_id, app))
