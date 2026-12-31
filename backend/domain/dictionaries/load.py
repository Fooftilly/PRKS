"""The job that downloads a dictionary and stores its entries (#2349).

The file is read as a stream: nothing of it is kept on disk but the inflected
forms that wait for their word, in a temporary file. Entries are written in
batches, each in its own transaction fenced by the job's lease, so the lease
can be renewed between them; readers see a dictionary only when it is
``ready``. A run starts from an empty dictionary, so a run after a crash
repeats nothing.

The row of ``prks.dictionaries`` names the one job that may write. When the
dictionary is removed, or removed and downloaded again, the next batch of the
old run finds that out and the run ends.
"""

from __future__ import annotations

import errno
import json
import logging
import tempfile
import zlib
from collections.abc import Iterable, Iterator
from email.utils import parsedate_to_datetime
from typing import IO, Any, LiteralString, Optional

from backend.db.database import Transaction
from backend.db.errors import DatabaseError
from backend.domain.dictionaries import sources, wiktionary
from backend.jobs.handlers import handler
from backend.jobs.runner import JobRun
from backend.runtime import outbound
from backend.runtime.log_safety import safe_error_type

KIND = "dictionaries.load"
ATTEMPTS = 3
BATCH = 1000
#: The longest line is 2 MB ("water" with all its translations).
MAX_LINE_BYTES = 16 * 1024 * 1024
MAX_FILE_BYTES = 12 * 1024 ** 3
MAX_ENTRIES = 3_000_000
#: Fewer broken lines than this are left out; more mean that the file is not what PRKS expects.
MAX_BROKEN_LINES = 100
_PIECE = 256 * 1024

DICTIONARIES = outbound.Service(
    "Dictionaries", hosts=(sources.HOST,), timeout_seconds=2 * 60 * 60, max_answer_bytes=1536 * 1024 * 1024,
    concurrency=1, accept="application/octet-stream", user_agent="PRKS")

LOGGER = logging.getLogger("prks.dictionaries")

_OWN: LiteralString = "SELECT 1 FROM prks.dictionaries WHERE language = %s AND job_id = %s FOR UPDATE"
_START: LiteralString = """
UPDATE prks.dictionaries SET state = 'loading', error = NULL, read_bytes = 0, total_bytes = NULL, entries = 0,
       published = NULL
 WHERE language = %s
"""
_PROGRESS: LiteralString = """
UPDATE prks.dictionaries SET read_bytes = %(read)s, total_bytes = %(total)s, published = %(published)s,
       entries = entries + %(added)s
 WHERE language = %(language)s
"""
_READY: LiteralString = "UPDATE prks.dictionaries SET state = 'ready' WHERE language = %s"
_FAILED: LiteralString = """
UPDATE prks.dictionaries SET state = 'failed', error = %s, entries = 0 WHERE language = %s
"""
_CLEAR: LiteralString = "SELECT prks.clear_dictionary(%s)"
_ROWS: LiteralString = """
SELECT r.* FROM jsonb_to_recordset(%(rows)s::jsonb)
       AS r(position integer, word text, kind text, sound text, senses text[], translations text[],
            meanings text[], lemmas text[], forms text[])
"""
_INSERT: LiteralString = """
INSERT INTO prks.dictionary_entries (language, position, word, head, kind, sound, senses, translations, meanings,
                                     lemmas, keys)
SELECT %(language)s, r.position, r.word, prks.search_norm(r.word), r.kind, r.sound, r.senses, r.translations,
       ARRAY(SELECT DISTINCT prks.search_norm(m) FROM unnest(r.meanings) m), r.lemmas,
       ARRAY(SELECT DISTINCT prks.search_norm(f) FROM unnest(r.word || r.forms) f)
  FROM (""" + _ROWS + """) r
"""
# A form that each of its words already lists as the same part of speech needs no row of its own.
_INSERT_FORMS: LiteralString = _INSERT + """
 WHERE EXISTS (
   SELECT 1 FROM unnest(r.lemmas) l
    WHERE NOT EXISTS (
     SELECT 1 FROM prks.dictionary_entries e
      WHERE e.language = %(language)s AND e.head = prks.search_norm(l) AND e.kind = r.kind
        AND prks.search_norm(r.word) = ANY (e.keys) AND cardinality(e.senses) > 0))
"""


class Broken(Exception):
    """The downloaded file is not a dictionary PRKS can read."""


class Removed(Exception):
    """The dictionary was removed, or another job loads it now."""


def lines(answer: outbound.Answer) -> Iterator[bytes]:
    """The lines of a gzip body, unpacked piece by piece and bounded in length and in sum."""
    unpack = zlib.decompressobj(wbits=31)
    total = 0
    rest = b""
    inside = False
    while piece := answer.read(_PIECE):
        while piece:
            inside = True
            text = unpack.decompress(piece, _PIECE * 4)
            piece = unpack.unconsumed_tail
            if unpack.eof:
                # A gzip file may hold several members, one after the other.
                piece = unpack.unused_data
                unpack = zlib.decompressobj(wbits=31)
                inside = False
            total += len(text)
            if total > MAX_FILE_BYTES:
                raise Broken
            *whole, rest = (rest + text).split(b"\n")
            if len(rest) > MAX_LINE_BYTES:
                raise Broken
            yield from whole
    if inside:
        raise Broken
    if rest:
        yield rest


def _entries(answer: outbound.Answer) -> Iterator[wiktionary.Entry]:
    broken = 0
    for line in lines(answer):
        if not line.strip():
            continue
        try:
            entry = wiktionary.entry(line)
        except (ValueError, RecursionError):
            broken += 1
            if broken > MAX_BROKEN_LINES:
                raise Broken from None
            continue
        if entry is not None:
            yield entry


class _Load:
    def __init__(self, run: JobRun, language: str) -> None:
        self.run = run
        self.language = language
        self.position = 0
        self.published: Any = None

    def write(self, fn: Any) -> Any:
        def owned(tx: Transaction) -> Any:
            if tx.execute(_OWN, (self.language, self.run.job.id)).fetchone() is None:
                raise Removed
            return fn(tx)
        return self.run.command(owned)

    def start(self) -> None:
        def begin(tx: Transaction) -> None:
            tx.execute(_CLEAR, (self.language,))
            tx.execute(_START, (self.language,))
        self.write(begin)

    def store(self, batch: list[dict[str, Any]], answer: outbound.Answer, *, forms: bool = False) -> None:
        if not batch:
            return
        query = _INSERT_FORMS if forms else _INSERT
        params = {"language": self.language, "rows": json.dumps(batch, ensure_ascii=False)}

        def insert(tx: Transaction) -> None:
            added = tx.execute(query, params).rowcount
            tx.execute(_PROGRESS, {"language": self.language, "read": answer.position, "total": answer.length,
                                   "published": self.published, "added": added})
        self.write(insert)

    def numbered(self, entry: wiktionary.Entry) -> dict[str, Any]:
        self.position += 1
        if self.position > MAX_ENTRIES:
            raise Broken
        return {"position": self.position, "word": entry.word, "kind": entry.kind, "sound": entry.sound,
                "senses": entry.senses, "translations": entry.translations, "meanings": entry.meanings,
                "lemmas": entry.lemmas, "forms": entry.forms}

    def all(self, answer: outbound.Answer, waiting: IO[str]) -> None:
        self.published = _date(answer.modified)
        batch: list[dict[str, Any]] = []
        for entry in _entries(answer):
            row = self.numbered(entry)
            if entry.lemmas:
                waiting.write(json.dumps(row) + "\n")
                continue
            batch.append(row)
            if len(batch) == BATCH:
                self.store(batch, answer)
                batch = []
        self.store(batch, answer)
        if not self.position:
            raise Broken
        waiting.seek(0)
        for forms in _batches(waiting):
            self.store(forms, answer, forms=True)
        self.write(lambda tx: tx.execute(_READY, (self.language,)))

    def failed(self, error: str) -> None:
        def record(tx: Transaction) -> None:
            tx.execute(_CLEAR, (self.language,))
            tx.execute(_FAILED, (error, self.language))
        self.write(record)


def _batches(waiting: Iterable[str]) -> Iterator[list[dict[str, Any]]]:
    batch: list[dict[str, Any]] = []
    for line in waiting:
        batch.append(json.loads(line))
        if len(batch) == BATCH:
            yield batch
            batch = []
    if batch:
        yield batch


def _date(value: Optional[str]) -> Any:
    try:
        return parsedate_to_datetime(value) if value else None
    except ValueError:
        return None


@handler(KIND)
def load(run: JobRun) -> None:
    language = str(run.payload.get("language"))
    if language not in sources.SOURCES:
        return
    job = _Load(run, language)
    try:
        job.start()
        try:
            # The worker holds no HTTP thread, so it takes no place of their share.
            with outbound.holding_share(), outbound.opened(DICTIONARIES, sources.url_of(language)) as answer:
                if answer is None:
                    raise Broken
                with tempfile.TemporaryFile("w+", encoding="utf-8") as waiting:
                    job.all(answer, waiting)
        except (Broken, zlib.error) as error:
            _refused(job, "broken", error)
        except DatabaseError as error:
            _refused(job, "storage", error)
        except OSError as error:
            _refused(job, "storage" if error.errno in (errno.ENOSPC, errno.EDQUOT) else "unreachable", error)
    except Removed:
        LOGGER.info("dictionary_load_ended language=%s reason=removed", language)


def _refused(job: _Load, code: str, error: BaseException) -> None:
    job.run.check()
    LOGGER.warning("dictionary_load_failed language=%s reason=%s error=%s", job.language, code, safe_error_type(error))
    job.failed(code)
