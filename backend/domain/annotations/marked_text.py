"""The text under a highlight: ``annotations.read_text`` and ``prks.annotations.marked_text`` (#2332).

A text markup (highlight, underline, squiggly, strikeout) keeps the text it
marks. The job reads it from the stored PDF with the stored rectangles, so
marks made in the viewer, made offline, adopted from another program and
restored from a backup all get it the same way. The text is content, not a
derived value: a replaced PDF cannot give it again.

``marked_sha256`` names the document (the Asset's ``document_sha256``) the text
was read from:

- NULL: not read yet at this place. A create leaves it so, and a change of the
  page or the rectangles sets it back and drops the text (``store._UPDATE``).
- the Asset's document: current. An empty text is an answer, such as for a
  scan, unless ``marked_failed`` says that the read failed. A failed mark is
  not read again by the next job, only by a rebuild of the text
  (``read_asset(again=True)``), so a PDF that breaks the reader costs one read.
- another one: the text belongs to an earlier file, and stays. An empty text
  is read again, since the new file may have one.

The columns are not part of the annotation the sync protocol carries: no
revision, set revision or ``updated_at`` moves when they are written, so a read
never conflicts with an edit.

**Who enqueues.** Every command that leaves an annotation unread
(:func:`queue_unread` in ``store.bump_set`` and ``objects.replace.commit``), in
its own transaction. As for ``text.extract`` a queued twin is not coalesced; a
job that finds nothing unread opens no file.

**The write** holds the Asset row ``FOR SHARE`` and leaves out what changed
since the read: everything when the document was replaced, else the marks whose
page or rectangles moved. The change that moved them queued its own job.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Sequence
from functools import partial
from typing import Any, LiteralString, Optional

from backend.domain.annotations import search_words
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import JobRun
from backend.pdf.pdf_marked_text import Mark, boxes_of
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageBackend, StorageKey, readable_path

LOGGER = logging.getLogger("prks.annotations.marked_text")

KIND = "annotations.read_text"
# One child reads this many marks: it bounds the size of its answer.
BATCH = 200

Reader = Callable[[str, Sequence[Mark]], list[Optional[str]]]

UNREAD: LiteralString = """
n.page_index IS NOT NULL AND prks.marked_rects(n.type, n.geometry) IS NOT NULL
AND (n.marked_sha256 IS NULL OR (n.marked_text = '' AND n.marked_sha256 IS DISTINCT FROM a.document_sha256))
"""
_FAILED_AGAIN: LiteralString = """
UPDATE prks.annotations SET marked_sha256 = NULL, marked_failed = false
WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s AND marked_failed
"""
_HAS_UNREAD: LiteralString = """
SELECT 1
FROM prks.assets a JOIN prks.annotations n ON n.library_id = a.library_id AND n.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind = 'managed_file'
  AND a.document_sha256 IS NOT NULL AND """ + UNREAD + " LIMIT 1"
_UNREAD_ROWS: LiteralString = """
SELECT n.id, n.page_index, prks.marked_rects(n.type, n.geometry) AS segments, a.storage_locator, a.document_sha256
FROM prks.assets a JOIN prks.annotations n ON n.library_id = a.library_id AND n.asset_id = a.id
WHERE a.library_id = %(library_id)s AND a.id = %(asset_id)s AND a.kind = 'managed_file'
  AND a.document_sha256 IS NOT NULL AND a.storage_locator IS NOT NULL AND """ + UNREAD + """
ORDER BY n.page_index, n.id COLLATE "C"
LIMIT %(batch)s
"""
_LOCK_ASSET: LiteralString = """
SELECT document_sha256 FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s
FOR SHARE
"""
_WRITE: LiteralString = """
UPDATE prks.annotations n
SET marked_text = COALESCE(r.marked_text, ''), marked_sha256 = %(sha256)s, marked_failed = r.marked_text IS NULL
FROM jsonb_to_recordset(%(read)s::jsonb) AS r(id text, page_index integer, segments jsonb, marked_text text)
WHERE n.library_id = %(library_id)s AND n.asset_id = %(asset_id)s AND n.id = r.id
  AND n.page_index = r.page_index AND prks.marked_rects(n.type, n.geometry) = r.segments
  AND (n.marked_sha256 IS DISTINCT FROM %(sha256)s OR (n.marked_failed AND r.marked_text IS NOT NULL))
"""


def queue_unread(scope: LibraryScope, asset_id: str) -> None:
    """Queue the read when the Asset has a mark without its text."""
    if scope.execute(_HAS_UNREAD, {"asset_id": asset_id}).fetchone() is not None:
        queue.enqueue_library_job(scope, KIND, {"asset_id": asset_id})


def read_marks(path: str, marks: Sequence[Mark]) -> list[Optional[str]]:
    from backend.pdf.pdf_marked_text import marked_texts_bounded

    return marked_texts_bounded(path, marks)


def _write(scope: LibraryScope, asset_id: str, sha256: str, rows: list[dict[str, Any]]) -> int:
    # Two jobs can read one mark: a failure must not replace the text that the other found.
    asset = scope.execute(_LOCK_ASSET, {"asset_id": asset_id}).fetchone()
    if asset is None or asset["document_sha256"] != sha256:
        return 0
    written = scope.execute(_WRITE, {"asset_id": asset_id, "sha256": sha256, "read": json.dumps(rows)}).rowcount
    search_words.refresh(scope, [asset_id])
    return written


def read_asset(run: JobRun, storage: StorageBackend, asset_id: str, reader: Reader = read_marks, *,
               again: bool = False) -> None:
    """Read the text of every unread mark of the Asset, and with ``again`` of those that failed.

    A page or a PDF that cannot be read leaves its marks failed. An extractor
    that is not installed raises, and the job is tried again.
    """
    from backend.pdf.pdf_text import PDFTextExtractionError

    def unread(scope: LibraryScope) -> list[dict[str, Any]]:
        return [dict(row) for row in scope.execute(_UNREAD_ROWS, {"asset_id": asset_id, "batch": BATCH})]

    if again:
        run.check()
        run.library_command(Capability.EDIT_LIBRARY, lambda scope: scope.execute(_FAILED_AGAIN, {"asset_id": asset_id}))
    while True:
        run.check()
        rows = run.library_command(Capability.EDIT_LIBRARY, unread)
        if not rows:
            return
        sha256, locator = str(rows[0]["document_sha256"]), str(rows[0]["storage_locator"])
        marks: list[Mark] = [(int(row["page_index"]), boxes_of(row["segments"]) or []) for row in rows]
        texts: list[Optional[str]]
        try:
            with readable_path(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, locator)) as path:
                texts = reader(path, marks)
        except PDFTextExtractionError as exc:
            LOGGER.info("marked_text_read_failed reason=%s", exc.reason)
            texts = [None] * len(marks)
        read = [{"id": row["id"], "page_index": row["page_index"], "segments": row["segments"], "marked_text": text}
                for row, text in zip(rows, texts, strict=True)]
        run.check()
        if run.library_command(Capability.EDIT_LIBRARY, partial(_write, asset_id=asset_id, sha256=sha256, rows=read)) == 0:
            return


class MarkedText:
    """The ``annotations.read_text`` handler of one worker, bound to its data root's storage."""

    def __init__(self, storage: StorageBackend, reader: Reader = read_marks) -> None:
        self.storage = storage
        self.reader = reader

    def handle(self, run: JobRun) -> None:
        asset_id = run.payload.get("asset_id")
        if not isinstance(asset_id, str) or not asset_id:
            raise ValueError(f"{KIND} needs an asset_id")
        read_asset(run, self.storage, asset_id, self.reader)


def attach(registry: HandlerRegistry, storage: StorageBackend) -> MarkedText:
    """Register the job on a worker's own registry, reading from ``storage``."""
    handler = MarkedText(storage)
    registry.register(KIND, handler.handle)
    return handler
