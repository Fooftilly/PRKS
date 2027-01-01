"""The text of files for search: ``text.extract`` and ``derived.asset_text`` (L-S-1 #637; §8.3, §12.1).

The text of a managed PDF Asset or an e-book is extracted by a job, never in the
request that stores the bytes, into ``derived.asset_text``, keyed by the
Asset and the ``content_sha256`` of the bytes it was read from. A row is
never served for other bytes, and the canonical tables never hold the
text (``backend/AGENTS.md``, PDF text index).

**Who enqueues.** Every command that gives a managed-file Asset new bytes
calls :func:`content_changed` in its own transaction, after it switched
``content_sha256``: a Work create with a managed PDF
(``commands.insert_asset``), a replacement (``objects.replace.commit``)
and a materialization (``objects.lifecycle.replace_object``). It deletes
the Asset's rows for any other hash and enqueues one ``text.extract`` job
for the Asset. Jobs are never coalesced, for the reason
``research.reindex_work`` gives: a queued twin could run before the
enqueuing transaction commits and read the old bytes. A Work delete calls
:func:`drop_assets` after its Assets are deleted.

**The job** (:func:`extract_asset`) reads the Asset in one snapshot and
returns early when the Asset is gone, is not a managed file, or already has
this extractor's row for its current hash (a retried or duplicate job). It
then extracts the text outside any transaction, which can take long, and
writes in a second, READ COMMITTED transaction (:func:`write_text`):

1. the Asset row ``FOR SHARE``: a delete or content switch in flight is
   waited for, and one that starts later waits for this transaction;
2. when the Asset is gone or its ``content_sha256`` is no longer the one
   extracted, nothing is written;
3. otherwise the row for that hash is upserted.

So an extraction that locks first commits its row before the delete or
switch removes it (both delete after taking their own lock on the Asset),
and one that locks second writes nothing: no stale row survives.

**Outcomes.** A PDF PyMuPDF cannot read is an outcome, not an empty
document: its row has status ``failed`` and no text, and it is not retried
(the bytes will not change under the same hash). A document with no text
is ``empty``. An extraction that runs past ``EXTRACT_TIMEOUT_SECONDS`` or
whose child process dies is ``failed`` too (logged as
``extraction_timeout`` / ``extractor_crashed``), so a pathological PDF is
not retried forever. An extractor that is not installed fails the job, which the
queue retries, so a missing dependency never records an outcome.

**The document.** ``doc`` (``prks.asset_search_doc``) is ``strip(to_tsvector(...))`` of the folded
text and of the words its lines break: prefix matching needs the lexemes only, and dropping positions keeps
a long PDF under the ``tsvector`` size limit. A text whose lexemes still
exceed the limit is halved until they fit and is marked ``truncated``.
``phrases`` holds the words in their order, for the phrases of a query.

**Transcripts.** The text of a sound file is the text of its transcripts
(``prks.transcripts``, #2370), under the hash of the sound file. Its bytes do
not change with a transcript, so every change of one queues the job
(:func:`written_text_changed`), and the job always reads them again
(:func:`_index_written`). The text of a source of pictures is that of all its
pages (``prks.picture_texts``, #2371) in their order. It stands with the first
page, so a change of the first page or of the order queues the job too.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any, LiteralString, NamedTuple, Optional

from backend.db.errors import DatabaseError
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import JobRun
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageBackend, StorageKey, readable_path

LOGGER = logging.getLogger("prks.search.text")

KIND = "text.extract"
# Bump when the extracted text of the same bytes would change; a row of an
# older version is then stale and re-extracted by the rebuild. Version 2
# reads the same text as version 1, so while this is 2 most version 1 rows
# stay current (CURRENT_ROW).
EXTRACTOR_VERSION = 2
MAX_CHARS = 2_000_000
# A tsvector holds at most 1 MiB; a text whose lexemes exceed it is halved
# at most this many times before the job gives up.
MAX_HALVINGS = 8
_TOO_LONG = "54000"  # program_limit_exceeded


class Extracted(NamedTuple):
    text: str
    truncated: bool
    pages: Optional[int]


Extractor = Callable[[str], Extracted]


# -- the commands' side ----------------------------------------------------------------

_DELETE_OTHER_HASHES: LiteralString = """
DELETE FROM derived.asset_text
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s
  AND content_sha256 IS DISTINCT FROM %(sha256)s
"""


def content_changed(scope: LibraryScope, asset_id: str, sha256: Optional[str]) -> None:
    """The Asset now holds the bytes ``sha256``: drop rows of other bytes, queue the extraction.

    Called by the command that switched ``content_sha256``, after it took
    its lock on the Asset row.
    """
    scope.execute(_DELETE_OTHER_HASHES, {"asset_id": asset_id, "sha256": sha256})
    queue.enqueue_library_job(scope, KIND, {"asset_id": asset_id})


_DELETE_ASSETS: LiteralString = """
DELETE FROM derived.asset_text
WHERE library_id = %(library_id)s AND asset_id = ANY(%(asset_ids)s::text[])
"""


def written_text_changed(scope: LibraryScope, asset_id: str) -> None:
    """What a user wrote for the sound file, or for the pictures of which it is the first, changed: queue the job."""
    queue.enqueue_library_job(scope, KIND, {"asset_id": asset_id})


def drop_assets(scope: LibraryScope, asset_ids: list[str]) -> None:
    """Delete the rows of Assets the caller has just deleted (after the delete, see the module docs)."""
    if asset_ids:
        scope.execute(_DELETE_ASSETS, {"asset_ids": asset_ids})


# -- the job ---------------------------------------------------------------------------

# Version 1 could drop the truncated flag of a row that filled MAX_CHARS or
# came out empty (#1041). Only such a row is read again; its other rows stay
# until the version moves past 2.
CURRENT_ROW: LiteralString = """
t.content_sha256 = a.content_sha256
AND (t.extractor_version = %(version)s
     OR (t.extractor_version = 1 AND %(version)s = 2 AND (t.truncated OR t.status = 'failed'
         OR (t.status = 'indexed' AND char_length(t.text) < %(max_chars)s))))
"""

_ASSET: LiteralString = """
SELECT a.kind, a.storage_locator, a.content_sha256,
       EXISTS (SELECT 1 FROM derived.asset_text t
               WHERE t.library_id = %(library_id)s AND t.asset_id = a.id
                 AND """ + CURRENT_ROW + """) AS done
FROM prks.assets a
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind IN ('managed_file', 'book_file', 'text_file')
"""
_LOCK_ASSET: LiteralString = """
SELECT content_sha256 FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s
FOR SHARE
"""
# The "." keeps a word that one part breaks with "-" apart from the next part.
_UPSERT: LiteralString = """
INSERT INTO derived.asset_text AS t
  (library_id, asset_id, content_sha256, extractor_version, status, truncated, page_count, text, doc, phrases)
VALUES (%(library_id)s, %(asset_id)s, %(sha256)s, %(version)s, %(status)s, %(truncated)s, %(pages)s, %(text)s,
        prks.asset_search_doc(array_to_string(%(parts)s::text[], E'\n.\n')),
        (SELECT string_agg(prks.asset_search_phrases(part), E'\n') FROM unnest(%(parts)s::text[]) AS part))
ON CONFLICT (asset_id, content_sha256) DO UPDATE
SET extractor_version = EXCLUDED.extractor_version, status = EXCLUDED.status,
    truncated = EXCLUDED.truncated, page_count = EXCLUDED.page_count, text = EXCLUDED.text, doc = EXCLUDED.doc,
    phrases = EXCLUDED.phrases, updated_at = now()
WHERE t.library_id = %(library_id)s
"""


def write_text(scope: LibraryScope, asset_id: str, sha256: str, status: str, text: str,
               truncated: bool, pages: Optional[int]) -> bool:
    """Store one extraction outcome for ``sha256``; False (nothing written) when the bytes moved on."""
    row = scope.execute(_LOCK_ASSET, {"asset_id": asset_id}).fetchone()
    if row is None or row["content_sha256"] != sha256:
        return False
    scope.execute(_UPSERT, {"asset_id": asset_id, "sha256": sha256, "version": EXTRACTOR_VERSION,
                            "status": status, "truncated": truncated, "pages": pages, "text": text,
                            "parts": [text]})
    return True


# FOR NO KEY UPDATE, not FOR SHARE: two jobs of one file wait for each other,
# so the later one cannot read the text first and write last.
_LOCK_SOUND: LiteralString = """
SELECT content_sha256 FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind IN ('media_file', 'video_file')
FOR NO KEY UPDATE
"""
_LOCK_PICTURE: LiteralString = """
SELECT content_sha256, manifestation_id FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind IN ('picture_file', 'iiif_picture')
FOR NO KEY UPDATE
"""
# The first page holds the text of all. Which one that is can change while the
# lock waits, so this statement reads it and not the one that locks.
_PICTURE_TEXT: LiteralString = """
SELECT t.text FROM prks.picture_texts t
JOIN prks.picture_pages p ON p.library_id = t.library_id AND p.asset_id = t.asset_id
JOIN prks.assets a ON a.library_id = t.library_id AND a.id = t.asset_id
JOIN prks.manifestations m ON m.library_id = a.library_id AND m.id = a.manifestation_id
WHERE t.library_id = %(library_id)s AND m.id = %(manifestation_id)s AND m.primary_asset_id = %(asset_id)s AND t.text <> ''
ORDER BY p.position, p.asset_id COLLATE "C"
"""
_TRANSCRIPT_TEXT: LiteralString = """
SELECT (SELECT string_agg(cue->>'text', E'\n' ORDER BY at)
        FROM jsonb_array_elements(t.cues) WITH ORDINALITY AS c(cue, at)) AS text
FROM prks.transcripts t
WHERE t.library_id = %(library_id)s AND t.asset_id = %(asset_id)s
ORDER BY t.created_at, t.id COLLATE "C"
"""


def _share(texts: list[str], most: int) -> list[str]:
    """The start of each text, so that all fit in ``most`` characters: what a short one leaves goes to the others."""
    left, limits = most - len(texts) + 1, [0] * len(texts)
    for done, at in enumerate(sorted(range(len(texts)), key=lambda at: len(texts[at]))):
        limits[at] = min(len(texts[at]), left // (len(texts) - done))
        left -= limits[at]
    return [text[:limit] for text, limit in zip(texts, limits)]


def _index_written(scope: LibraryScope, asset_id: str, most: int) -> Optional[str]:
    """Store what users wrote for a sound file or a source of pictures, at most ``most`` characters; None for another file."""
    asset = scope.execute(_LOCK_SOUND, {"asset_id": asset_id}).fetchone()
    if asset is not None:
        rows = scope.execute(_TRANSCRIPT_TEXT, {"asset_id": asset_id}).fetchall()
    else:
        asset = scope.execute(_LOCK_PICTURE, {"asset_id": asset_id}).fetchone()
        if asset is None:
            return None
        rows = scope.execute(_PICTURE_TEXT, {"asset_id": asset_id, "manifestation_id": asset["manifestation_id"]}).fetchall()
    texts = [row["text"] for row in rows]
    if not texts:
        drop_assets(scope, [asset_id])
        return "empty"
    parts = _share(texts, most)
    scope.execute(_UPSERT, {"asset_id": asset_id, "sha256": asset["content_sha256"], "version": EXTRACTOR_VERSION,
                            "status": "indexed", "truncated": parts != texts, "pages": None,
                            "text": "\n".join(parts), "parts": parts})
    return "indexed"


def extract_pdf(path: str) -> Extracted:
    """What the text index stores of the PDF at ``path`` (``backend.pdf.pdf_text.extract_pdf_bounded``)."""
    from backend.pdf.pdf_text import extract_pdf_bounded as extract

    found = extract(path, MAX_CHARS)
    return Extracted("" if found.empty else found.text, found.truncated, found.pages)


def extract_book(path: str) -> Extracted:
    from backend.media.epub import extract_text

    found = extract_text(path, MAX_CHARS)
    return Extracted(found.text, found.truncated, found.pages)


def extract_text_file(path: str) -> Extracted:
    from backend.media.text_file import read

    text, truncated = read(path, MAX_CHARS)
    return Extracted(text, truncated, None)


def extract_asset(run: JobRun, storage: StorageBackend, asset_id: str,
                  extractor: Extractor = extract_pdf) -> Optional[str]:
    """The ``text.extract`` job for one Asset; the status written, or None when nothing was.

    Raises the extractor's ``PDFTextExtractorUnavailable`` (the job is
    retried) and lets a storage error fail the job the same way.
    """
    from backend.pdf.pdf_text import PDFTextExtractionError

    asset = run.library_command(Capability.EDIT_LIBRARY, lambda scope: _read_asset(scope, asset_id))
    if asset is None:
        return _read_written(run, asset_id)
    if asset["done"] or not asset["storage_locator"] or not asset["content_sha256"]:
        return None
    sha256 = str(asset["content_sha256"])
    key = StorageKey(NAMESPACE_ASSET_OBJECTS, str(asset["storage_locator"]))
    try:
        with readable_path(storage, key) as path:
            text, truncated, pages = {"book_file": extract_book, "text_file": extract_text_file}.get(asset["kind"], extractor)(path)
        status = "indexed" if text.strip() else "empty"
    except PDFTextExtractionError as exc:
        LOGGER.info("text_extract_failed reason=%s", exc.reason)
        text, truncated, pages, status = "", False, None, "failed"
    if status != "indexed":
        # An empty prefix of a longer document keeps its truncated flag.
        text, truncated = "", truncated and status == "empty"
    for _ in range(MAX_HALVINGS + 1):
        run.check()
        try:
            written = run.library_command(
                Capability.EDIT_LIBRARY,
                lambda scope, text=text, truncated=truncated: write_text(
                    scope, asset_id, sha256, status, text, truncated, pages))
        except DatabaseError as exc:
            if exc.sqlstate != _TOO_LONG or not text:
                raise
            text, truncated = text[: len(text) // 2], True
            continue
        return status if written else None
    raise RuntimeError("the extracted text does not fit a tsvector")


def _read_written(run: JobRun, asset_id: str) -> Optional[str]:
    most = MAX_CHARS
    for _ in range(MAX_HALVINGS + 1):
        run.check()
        try:
            return run.library_command(
                Capability.EDIT_LIBRARY, lambda scope, most=most: _index_written(scope, asset_id, most))
        except DatabaseError as exc:
            if exc.sqlstate != _TOO_LONG:
                raise
            most //= 2
    raise RuntimeError("the written text does not fit a tsvector")


def _read_asset(scope: LibraryScope, asset_id: str) -> Optional[dict[str, Any]]:
    row = scope.execute(_ASSET, {"asset_id": asset_id, "version": EXTRACTOR_VERSION,
                                 "max_chars": MAX_CHARS}).fetchone()
    return None if row is None else dict(row)


class TextExtraction:
    """The ``text.extract`` handler of one worker, bound to its data root's storage."""

    def __init__(self, storage: StorageBackend, extractor: Extractor = extract_pdf) -> None:
        self.storage = storage
        self.extractor = extractor

    def handle(self, run: JobRun) -> None:
        asset_id = run.payload.get("asset_id")
        if not isinstance(asset_id, str) or not asset_id:
            raise ValueError("text.extract needs an asset_id")
        extract_asset(run, self.storage, asset_id, self.extractor)


def attach(registry: HandlerRegistry, storage: StorageBackend) -> TextExtraction:
    """Register ``text.extract`` on a worker's own registry, reading from ``storage``."""
    extraction = TextExtraction(storage)
    registry.register(KIND, extraction.handle)
    return extraction


# -- reads -----------------------------------------------------------------------------

_WITHOUT_TEXT_SQL: LiteralString = """
SELECT 1
FROM prks.assets a
JOIN derived.asset_text t ON t.library_id = a.library_id AND t.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s
  AND t.status = 'empty' AND NOT t.truncated AND """ + CURRENT_ROW


def without_text(scope: LibraryScope, asset_id: str) -> bool:
    """True when the Asset's current bytes were read to the end and hold no text, as a scan does."""
    return scope.execute(_WITHOUT_TEXT_SQL, {
        "asset_id": asset_id, "version": EXTRACTOR_VERSION, "max_chars": MAX_CHARS}).fetchone() is not None


# The Works whose primary file is of one of ``kinds`` and whose text, read by
# this extractor version, holds every token as a prefix (``/api/search``'s any
# mode, through ``search_commands``), and every phrase.
# ``doc`` keeps no positions, so a rank could not tell matches apart: they
# come most recently updated first.
_PDF_TEXT_SQL: LiteralString = """
WITH q AS (
  SELECT to_tsquery('prks.prks_search'::regconfig,
                    string_agg(prks.tsquery_word(t), ' & ' ORDER BY i)) AS query
  FROM unnest(%(tokens)s::text[]) WITH ORDINALITY AS u(t, i)
),
phrase AS MATERIALIZED (
  SELECT prks.phrase_patterns(p) AS patterns FROM unnest(%(phrases)s::text[]) AS p
)
SELECT w.id AS work_id, a.kind
FROM q, prks.works w
JOIN prks.manifestations m
  ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id AND m.work_id = w.id
JOIN prks.assets a
  ON a.library_id = m.library_id AND a.id = m.primary_asset_id AND a.manifestation_id = m.id
JOIN derived.asset_text t
  ON t.library_id = a.library_id AND t.asset_id = a.id AND t.content_sha256 = a.content_sha256
WHERE w.library_id = %(library_id)s AND a.kind = ANY(%(kinds)s::text[]) AND t.status = 'indexed'
  AND (t.extractor_version = %(version)s OR (t.extractor_version = 1 AND %(version)s = 2))
  AND t.doc @@ q.query
  AND NOT EXISTS (SELECT 1 FROM phrase WHERE NOT (t.phrases LIKE ANY (phrase.patterns)))
ORDER BY w.updated_at DESC, w.id COLLATE "C"
LIMIT %(limit)s
"""


# What ``matches`` calls the text of a file of each kind.
TEXT_FIELDS = {"managed_file": "pdf", "media_file": "transcript", "video_file": "transcript", "picture_file": "transcription",
               "iiif_picture": "transcription", "book_file": "book", "text_file": "text"}


def file_text_matches(scope: LibraryScope, text: str, limit: Optional[int] = 2000,
                      kinds: tuple[str, ...] = tuple(TEXT_FIELDS)) -> dict[str, str]:
    """The Works whose file holds the free-text query (every token as a prefix, every phrase), each with its field."""
    from backend.domain.search.queries import parse_query

    query = parse_query(text)
    if not query.tokens:
        return {}
    rows = scope.execute(_PDF_TEXT_SQL, {"tokens": query.tokens, "phrases": query.phrases, "version": EXTRACTOR_VERSION,
                                         "kinds": list(kinds), "limit": None if limit is None else max(1, limit)})
    return {str(row["work_id"]): TEXT_FIELDS[row["kind"]] for row in rows}
