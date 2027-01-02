"""What each queued PDF or e-book says about itself, read after its upload (#2246).

:func:`run` is the ``processing.pdf_facts`` job of one item: it reads the
file in a restricted child (``backend.pdf.pdf_facts``, ``backend.media.epub``), stores the answer on
the item, and gives it to the empty fields of a draft nobody has edited yet
(revision 0). An edited draft keeps its fields as they are: a value the user
left empty on purpose is theirs. The fill does not advance the revision, so
the first edit of a page painted before it still applies, and that edit
carries every field the fill can write.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, LiteralString, Optional

from psycopg.types.json import Jsonb

from backend.db.database import Transaction
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects.media_files import BOOKS
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import JobRun
from backend.media import epub
from backend.pdf import pdf_facts
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, ObjectNotFound, StorageBackend, StorageKey, readable_path

LOGGER = logging.getLogger("prks.processing")

KIND = "processing.pdf_facts"

_UNREAD_SQL: LiteralString = """
SELECT object_locator, original_filename, media_format FROM prks.processing_items
WHERE library_id = %(library_id)s AND id = %(item_id)s AND status = 'ready' AND pdf_facts IS NULL
"""
_ALL_UNREAD_SQL: LiteralString = """
SELECT id FROM prks.processing_items
WHERE library_id = %(library_id)s AND status = 'ready' AND pdf_facts IS NULL AND (media_format IS NULL OR media_format = ANY(%(books)s::text[]))
ORDER BY id COLLATE "C"
"""
_STORE_SQL: LiteralString = """
UPDATE prks.processing_items SET pdf_facts = %(facts)s
WHERE library_id = %(library_id)s AND id = %(item_id)s AND status = 'ready' AND pdf_facts IS NULL
RETURNING revision
"""
_FILL_SQL: LiteralString = """
UPDATE prks.processing_item_drafts
SET title = CASE WHEN title = '' THEN %(title)s ELSE title END,
    author_text = CASE WHEN author_text = '' THEN %(author_text)s ELSE author_text END,
    year = CASE WHEN year = '' THEN %(year)s ELSE year END,
    doi = CASE WHEN doi = '' THEN %(doi)s ELSE doi END,
    isbn = CASE WHEN isbn = '' THEN %(isbn)s ELSE isbn END,
    publisher = CASE WHEN publisher = '' THEN %(publisher)s ELSE publisher END
WHERE library_id = %(library_id)s AND item_id = %(item_id)s
"""


def reads(media_format: Optional[str]) -> bool:
    """Whether PRKS reads the details of a file of this format; None is a PDF."""
    return media_format is None or media_format in BOOKS


def enqueue(scope: LibraryScope, item_id: str) -> None:
    queue.enqueue_library_job(scope, KIND, {"item_id": item_id})


def enqueue_for_host(tx: Transaction, library_id: str, epoch: int, *, actor: Optional[str] = None) -> None:
    """From a restore's commit: one job per restored item whose file nobody has read."""
    for row in tx.execute(_ALL_UNREAD_SQL, {"library_id": library_id, "books": list(BOOKS)}).fetchall():
        queue.enqueue_library_job_for_host(tx, library_id, epoch, KIND, {"item_id": str(row["id"])}, actor=actor)


def store(scope: LibraryScope, item_id: str, facts: pdf_facts.PdfFacts) -> bool:
    """Keep ``facts`` on the item, and fill an unedited draft; False when the item is gone or was read."""
    # The row lock of the UPDATE orders this with an edit, an import and a delete.
    row = scope.execute(_STORE_SQL, {"item_id": item_id, "facts": Jsonb(facts.as_dict())}).fetchone()
    if row is None:
        return False
    if int(row["revision"]) == 0:
        scope.execute(_FILL_SQL, {"item_id": item_id, "title": facts.title, "author_text": facts.author_text,
                                  "year": facts.year, "doi": facts.doi, "isbn": facts.isbn,
                                  "publisher": facts.publisher})
    return True


def run(command: Callable[[Callable[[LibraryScope], Any]], Any], storage: StorageBackend, item_id: str) -> str:
    row = command(lambda scope: scope.execute(_UNREAD_SQL, {"item_id": item_id}).fetchone())
    if row is None:
        return "nothing"
    try:
        with readable_path(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, str(row["object_locator"]))) as path:
            name = str(row["original_filename"])
            found = pdf_facts.read(path, name) if row["media_format"] is None else epub.read_facts(path, name)
    except ObjectNotFound:
        return "missing"
    return found.state if command(lambda scope: store(scope, item_id, found)) else "nothing"


class FactsReader:
    """The ``processing.pdf_facts`` handler of one worker, bound to its data root's storage."""

    def __init__(self, storage: StorageBackend) -> None:
        self.storage = storage

    def handle(self, job: JobRun) -> None:
        item_id = job.payload.get("item_id")
        if not isinstance(item_id, str) or not item_id:
            raise ValueError("processing.pdf_facts needs an item_id")
        outcome = run(lambda fn: job.library_command(Capability.EDIT_LIBRARY, fn), self.storage, item_id)
        LOGGER.info("processing_pdf_facts outcome=%s", outcome)


def attach(registry: HandlerRegistry, storage: StorageBackend) -> None:
    registry.register(KIND, FactsReader(storage).handle)
