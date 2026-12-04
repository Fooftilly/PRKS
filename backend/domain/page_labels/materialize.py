"""Write an Asset's page labels into its working PDF bytes (#446; §11.2 "Rewrite").

The labels a reader sees come from the row, never from the bytes. This
module makes the bytes agree, so a download or another PDF reader shows the
same labels. It is the ``pdf.page_labels`` job, enqueued by every command
that changes the row or gives the Asset new working bytes.

:func:`run` works in passes, each on committed state:

1. Read the Asset and its row. Without a row there is nothing to write.
2. Native labels read from other bytes than the Asset's ``ingest_sha256``
   (a replacement that kept the mapping) are read again first.
3. Bytes whose hash and revision the row already records are current.
4. Otherwise read the labels the working bytes hold. When they are the
   wanted ones, only the row is marked.
5. Otherwise write a copy with the wanted labels through
   ``objects.ingest.store_pdf`` (fresh keys, hashed, linearized like every
   upload) and adopt it with ``lifecycle.replace_object``.

**Commit.** One READ COMMITTED Library command locks the Work ``FOR UPDATE``
and its Asset (the order annotation materialization and replacement take)
and commits only when the Asset still names the object the pass read and
the row still has the revision it read. Anything else (an annotation
materialization or a replacement landed, the mapping changed) claims the new
keys and the pass runs again, so neither writer's bytes are lost.

**What a rewrite keeps.** ``/PageLabels`` is a catalog entry: page count,
order, boxes and annotation objects are copied unchanged, so the Asset's
annotation set revisions stay as they are. The object it replaces is kept
as ``source_locator`` while it is still the upload itself, so the pristine
bytes survive; a kept source is never touched.
"""

from __future__ import annotations

import logging
import os
import shutil
import tempfile
from typing import Callable, LiteralString, Optional, TypeVar

from backend.db.database import Transaction
from backend.domain.annotations import store as annotation_store
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects import ingest, lifecycle
from backend.domain.page_labels import rules, store
from backend.domain.page_labels.rules import Ranges
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import JobRun
from backend.pdf import pdf_page_labels
from backend.storage.objects import (
    IO_CHUNK_SIZE,
    NAMESPACE_ASSET_OBJECTS,
    StorageBackend,
    StorageKey,
    WriteSink,
    readable_path,
)

T = TypeVar("T")
LOGGER = logging.getLogger("prks.objects")

KIND = "pdf.page_labels"
# Passes one run makes before it leaves the rest to the job's retry.
MAX_PASSES = 4

Command = Callable[[Callable[[LibraryScope], T]], T]
State = tuple[store.Asset, store.Labels]


class Contended(RuntimeError):
    """Other writers kept changing the Asset; the job is retried."""


def enqueue(scope: LibraryScope, asset_id: str) -> None:
    """One job per committed change.

    Never coalesced into a queued job: that job can run and finish on
    committed state before this transaction commits, and nothing would
    write this change.
    """
    queue.enqueue_library_job(scope, KIND, {"asset_id": asset_id})


_STALE_ASSETS: LiteralString = """
SELECT l.asset_id FROM prks.asset_page_labels l
JOIN prks.assets a ON a.library_id = l.library_id AND a.id = l.asset_id
WHERE l.library_id = %(library_id)s
  AND (l.materialized_revision <> l.revision OR l.materialized_sha256 IS DISTINCT FROM a.content_sha256
       OR l.native_sha256 <> a.ingest_sha256)
ORDER BY l.asset_id COLLATE "C"
"""


def enqueue_for_host(tx: Transaction, library_id: str, epoch: int) -> None:
    """From a restore's commit: one job per restored Asset whose bytes lag its row.

    The restore cancelled the jobs of the replaced Library, and a backup
    taken before a job ran carries the row ahead of the bytes.
    """
    for row in tx.execute(_STALE_ASSETS, {"library_id": library_id}).fetchall():
        asset_id = str(row["asset_id"])
        queue.enqueue_library_job_for_host(tx, library_id, epoch, KIND, {"asset_id": asset_id})


def bytes_rewritten(scope: LibraryScope, asset_id: str) -> None:
    """Another writer gave the Asset new working bytes: check their labels."""
    if store.has_labels(scope, asset_id):
        enqueue(scope, asset_id)


def document_replaced(scope: LibraryScope, asset_id: str, *, keep: bool) -> None:
    """The Asset holds another document now.

    Its mapping belonged to the old document's pages and is dropped unless
    the user chose to ``keep`` it.
    """
    if not store.has_labels(scope, asset_id):
        return
    if keep:
        enqueue(scope, asset_id)
    else:
        store.drop(scope, asset_id)


def read_native(storage: StorageBackend, asset: store.Asset) -> tuple[int, Ranges]:
    """``(page_count, ranges)`` of the Asset's pristine bytes."""
    with readable_path(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, asset.pristine_locator)) as path:
        page_count, found = pdf_page_labels.read(path)
    return page_count, rules.from_pdf_rules(found, page_count)


def refresh_native(scope: LibraryScope, seen: store.Asset, page_count: int, native: Ranges) -> bool:
    """Store ``native`` as read from ``seen``'s bytes; False when the Asset holds other bytes by now.

    A mapping kept across a replacement loses the ranges the new document
    has no page for.
    """
    asset = store.work_asset(scope, seen.work_id, lock=True)
    if asset is None or asset.asset_id != seen.asset_id or asset.ingest_sha256 != seen.ingest_sha256:
        return False
    labels = store.read_labels(scope, asset.asset_id)
    if labels is not None and labels.native_current(asset):
        return True
    store.save_native(scope, asset, page_count, native)
    if labels is not None and labels.custom is not None:
        store.set_custom(scope, asset, rules.within(labels.custom, page_count), labels.write_to_pdf)
    return True


def _state(scope: LibraryScope, asset_id: str) -> Optional[State]:
    asset = store.read_asset(scope, asset_id)
    labels = None if asset is None else store.read_labels(scope, asset_id)
    return None if asset is None or labels is None else (asset, labels)


def _labeled(storage: StorageBackend, path: str, wanted: Ranges) -> ingest.IngestedPdf:
    with tempfile.TemporaryDirectory(prefix="prks-page-labels-") as scratch:
        out = os.path.join(scratch, "labeled.pdf")
        pdf_page_labels.write(path, out, rules.to_pdf_rules(wanted))

        def copy(sink: WriteSink) -> None:
            with open(out, "rb") as handle:
                shutil.copyfileobj(handle, sink, IO_CHUNK_SIZE)

        return ingest.store_pdf(storage, "labeled.pdf", copy, context="work-pdf-page-labels")


def _release(scope: LibraryScope, written: Optional[ingest.IngestedPdf]) -> None:
    if written is not None:
        for key in sorted({written.source.key, written.working.key}, key=str):
            lifecycle.release(scope, key)


def commit(scope: LibraryScope, storage: StorageBackend, seen: State,
           written: Optional[ingest.IngestedPdf]) -> bool:
    """Record that the bytes hold ``seen``'s revision, adopting ``written`` when given.

    False (the new keys claimed, nothing else changed) when the Asset or its
    row is not what ``seen`` read.
    """
    was, labels = seen
    target = annotation_store.lock_for_rewrite(scope, was.work_id)
    asset = None if target is None or target.asset_id != was.asset_id else store.read_asset(scope, was.asset_id)
    now = None if asset is None else store.read_labels(scope, was.asset_id)
    if (asset is None or now is None or asset.storage_locator != was.storage_locator
            or asset.content_sha256 != was.content_sha256 or now.revision != labels.revision
            or not now.native_current(asset)):
        _release(scope, written)
        return False
    if written is None:
        store.mark_materialized(scope, asset.asset_id, labels.revision, asset.content_sha256)
        return True
    try:
        lifecycle.replace_object(scope, storage, asset.asset_id, written.working,
                                 made_from=was.storage_locator)
    except lifecycle.WorkingObjectMoved:  # pragma: no cover - the locator was compared under the lock
        _release(scope, written)
        return False
    if written.source.key != written.working.key:
        lifecycle.release(scope, written.source.key)
    store.mark_materialized(scope, asset.asset_id, labels.revision, written.working.sha256)
    return True


def _one_pass(command: Command, storage: StorageBackend, asset_id: str) -> Optional[str]:
    """One pass of :func:`run`: its outcome, or None when another pass is needed."""
    state = command(lambda scope: _state(scope, asset_id))
    if state is None:
        return "none"
    asset, labels = state
    if not labels.native_current(asset):
        page_count, native = read_native(storage, asset)
        command(lambda scope: refresh_native(scope, asset, page_count, native))
        return None
    if labels.materialized(asset):
        return "current"
    wanted = labels.for_pdf
    with readable_path(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, asset.storage_locator)) as path:
        page_count, found = pdf_page_labels.read(path)
        written = None if rules.held_in_pdf(found, page_count) == wanted else _labeled(storage, path, wanted)
    if not command(lambda scope: commit(scope, storage, state, written)):
        return None
    return "marked" if written is None else "written"


def run(command: Command, storage: StorageBackend, asset_id: str) -> str:
    """Bring the Asset's working bytes to its labels; ``none``, ``current``, ``marked`` or ``written``.

    ``command`` runs a function in one Library command that may edit. Raises
    ``pdf_page_labels.PageLabelsUnreadable`` for bytes PyMuPDF cannot open
    and :class:`Contended` when every pass lost to another writer.
    """
    for _ in range(MAX_PASSES):
        outcome = _one_pass(command, storage, asset_id)
        if outcome is not None:
            return outcome
    raise Contended()


class PageLabelWriter:
    """The ``pdf.page_labels`` handler of one worker, bound to its data root's storage."""

    def __init__(self, storage: StorageBackend) -> None:
        self.storage = storage

    def handle(self, job: JobRun) -> None:
        asset_id = job.payload.get("asset_id")
        if not isinstance(asset_id, str) or not asset_id:
            raise ValueError("pdf.page_labels needs an asset_id")
        outcome = run(lambda fn: job.library_command(Capability.EDIT_LIBRARY, fn), self.storage, asset_id)
        LOGGER.info("page_labels_materialized outcome=%s", outcome)


def attach(registry: HandlerRegistry, storage: StorageBackend) -> PageLabelWriter:
    """Register ``pdf.page_labels`` on a worker's own registry, writing through ``storage``."""
    writer = PageLabelWriter(storage)
    registry.register(KIND, writer.handle)
    return writer
