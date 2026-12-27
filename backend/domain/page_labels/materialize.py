"""Write an Asset's page labels into its working PDF bytes (#446; §11.2 "Rewrite").

The labels a reader sees come from the row, never from the bytes. This
module makes the bytes agree, so a download or another PDF reader shows the
same labels. It is the ``pdf.page_labels`` job, enqueued by every command
that changes the row or gives the Asset new working bytes.

:func:`run` works in passes, each on committed state:

1. Read the Asset and its row. Without a row there is nothing to write.
2. Native labels not read from the Asset's upload (a row added for
   rewritten bytes holds none yet) are read first.
3. Bytes whose hash and revision the row already records are current.
4. Otherwise read the labels the working bytes hold. The wanted ones are
   the user's mapping. Without one they are the upload's own rules as the
   pristine bytes hold them, not the row's copy, which
   ``rules.from_pdf_rules`` bounds. Only a repaired PDF takes the row's copy,
   because its damaged upload does not hold the pages it shows. When the bytes hold the wanted labels,
   only the row is marked.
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

import hashlib
import logging
import os
import shutil
import tempfile
import threading
from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable, LiteralString, Optional, Sequence, TypeVar

from backend.db.database import Transaction
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects import ingest, lifecycle, malware_scan
from backend.domain.page_labels import rules, store
from backend.domain.page_labels.rules import PdfRule, Ranges
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import JobRun
from backend.pdf import pdf_page_labels
from backend.pdf.pdf_page_labels import PageLabelsTimeout, PageLabelsUnreadable
from backend.runtime.restricted_process import ChildBusy, ProcessingUnavailable
from backend.storage.objects import (
    IO_CHUNK_SIZE,
    NAMESPACE_ASSET_OBJECTS,
    ObjectNotFound,
    StorageBackend,
    StorageKey,
    StorageObjectError,
    WriteSink,
    readable_path,
)

T = TypeVar("T")
K = TypeVar("K")
V = TypeVar("V")
LOGGER = logging.getLogger("prks.objects")

KIND = "pdf.page_labels"
# Passes one run makes before it leaves the rest to the job's retry.
MAX_PASSES = 4

Command = Callable[[Callable[[LibraryScope], T]], T]
State = tuple[store.Asset, store.Labels]
# A document's page count and its own labels as a row holds them.
Native = tuple[int, Ranges]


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
       OR l.native_sha256 IS DISTINCT FROM a.ingest_sha256)
ORDER BY l.asset_id COLLATE "C"
"""


def enqueue_for_host(tx: Transaction, library_id: str, epoch: int, *, actor: Optional[str] = None) -> None:
    """From a restore's commit: one job per restored Asset whose bytes lag its row.

    The restore cancelled the jobs of the replaced Library, and a backup
    taken before a job ran carries the row ahead of the bytes. ``actor`` is
    the account whose restore queued them.
    """
    for row in tx.execute(_STALE_ASSETS, {"library_id": library_id}).fetchall():
        asset_id = str(row["asset_id"])
        queue.enqueue_library_job_for_host(tx, library_id, epoch, KIND, {"asset_id": asset_id}, actor=actor)


def bytes_rewritten(scope: LibraryScope, asset_id: str) -> None:
    """Another writer gave the Asset new working bytes: check their labels.

    An Asset without a row gets one, so the new bytes are not taken to hold
    the upload's labels before the job has read both.
    """
    store.add_unread(scope, asset_id)
    enqueue(scope, asset_id)


def keeps_mapping(scope: LibraryScope, asset_id: str) -> bool:
    """Whether the Asset has a mapping of the user's, which a replacement can keep."""
    labels = store.read_labels(scope, asset_id)
    return labels is not None and labels.custom is not None


def document_replaced(scope: LibraryScope, asset_id: str, *, kept: Optional[Native] = None,
                      repaired: bool = False) -> None:
    """The Asset holds another document now; the caller holds its locks.

    The row belonged to the old document and is dropped. With ``kept``, the
    new document's page count and labels, the user's mapping stays: here it
    loses the ranges the new document has no page for, so a later
    replacement cannot bring them back. ``repaired`` keeps ``kept`` also
    without a mapping: it describes the copy of a damaged upload, and its
    revision advances, so a client that read the damaged file is stale.
    """
    asset = store.read_asset(scope, asset_id)
    labels = store.read_labels(scope, asset_id)
    if asset is None:
        return
    if repaired and kept is not None:
        custom = None if labels is None or labels.custom is None else rules.within(labels.custom, kept[0])
        store.save_native(scope, asset, *kept)
        store.set_custom(scope, asset, custom)
        enqueue(scope, asset_id)
        return
    if labels is None:
        return
    if kept is None or labels.custom is None:
        store.drop(scope, asset_id)
        return
    _store_native(scope, asset, labels, *kept)
    enqueue(scope, asset_id)


# Labels are a function of the bytes, and each read costs a PDF child process:
# every Work open asks for the native labels until a row holds them. Reads
# are keyed by the hash of the bytes parsed, never by the catalogue's.
_READS: OrderedDict[str, tuple[int, list[PdfRule]]] = OrderedDict()
_READS_LOCK = threading.Lock()
MAX_CACHED_READS = 256
MAX_CACHED_RULES = 1024
# A child read takes about 165 ms whatever the size; hashing takes about
# 0.75 ms per MiB, so a larger file is read without the cache.
MAX_HASHED_BYTES = 64 * 1024 * 1024

# A file too large to hash is named by its size and write time, as a thumbnail
# copy is: without that every passage read of it starts a child.
_LARGE: OrderedDict[tuple[StorageBackend, StorageKey, int, float], tuple[int, list[PdfRule]]] = OrderedDict()
# A file PyMuPDF cannot open fails again on every read, and each read holds a
# request thread and a child slot; nothing stores the failure with the Asset.
# A key names one write-once object, so its failure is remembered. A timeout
# can come from load, so the next read tries again.
_UNREADABLE: OrderedDict[tuple[StorageBackend, StorageKey], "_Unreadable"] = OrderedDict()
_FLIGHTS: dict[tuple[StorageBackend, StorageKey], "_Flight"] = {}
# A busy or unconfined host fails every waiter the same way; a waiter that
# read again would only wait its turn for the same answer.
_SHARED_FAILURES = (PageLabelsUnreadable, ChildBusy, ProcessingUnavailable)


@dataclass(frozen=True)
class _Unreadable:
    args: tuple[object, ...]


class _Flight:
    """One first read of a key; concurrent readers of the key wait for its outcome."""

    def __init__(self) -> None:
        self.done = threading.Event()
        self.found: Optional[tuple[int, list[PdfRule]]] = None
        self.failed: Optional[Exception] = None


def _bounded(found: tuple[int, list[PdfRule]]) -> bool:
    return len(found[1]) <= MAX_CACHED_RULES and all(len(rule[2]) <= rules.MAX_PREFIX_CHARS for rule in found[1])


def _remember(cache: OrderedDict[K, V], key: K, value: V) -> None:
    with _READS_LOCK:
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > MAX_CACHED_READS:
            cache.popitem(last=False)


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(IO_CHUNK_SIZE), b""):
                digest.update(chunk)
    except FileNotFoundError as exc:
        # A replacement can settle the old object after its path was resolved.
        raise ObjectNotFound("key does not exist") from exc
    except OSError as exc:
        raise StorageObjectError(f"object could not be read: {exc.strerror}") from exc
    return digest.hexdigest()


def _read(storage: StorageBackend, key: StorageKey) -> tuple[int, list[PdfRule]]:
    """``pdf_page_labels.read`` of the object at ``key``."""
    entry = (storage, key)
    with _READS_LOCK:
        failed = _UNREADABLE.get(entry)
        flight = None if failed is not None else _FLIGHTS.get(entry)
        leader = failed is None and flight is None
        if flight is None and failed is None:
            flight = _FLIGHTS[entry] = _Flight()
    # Each raise adds its frames to the instance, so no instance is raised twice.
    if failed is not None:
        raise PageLabelsUnreadable(*failed.args)
    assert flight is not None
    if not leader:
        flight.done.wait()
        if flight.found is not None:
            return flight.found[0], list(flight.found[1])
        if flight.failed is not None:
            raise type(flight.failed)(*flight.failed.args)
        return _read(storage, key)
    try:
        flight.found = _read_object(storage, key)
    except _SHARED_FAILURES as exc:
        flight.failed = exc
        if isinstance(exc, PageLabelsUnreadable) and not isinstance(exc, PageLabelsTimeout):
            _remember(_UNREADABLE, entry, _Unreadable(exc.args))
        raise
    finally:
        with _READS_LOCK:
            del _FLIGHTS[entry]
        flight.done.set()
    return flight.found[0], list(flight.found[1])


def _read_object(storage: StorageBackend, key: StorageKey) -> tuple[int, list[PdfRule]]:
    info = storage.stat(key)
    if info is not None and info.size > MAX_HASHED_BYTES:
        large = None if info.modified_at is None else (storage, key, info.size, info.modified_at)
        with _READS_LOCK:
            found = None if large is None else _LARGE.get(large)
            if large is not None and found is not None:
                _LARGE.move_to_end(large)
        if found is None:
            with readable_path(storage, key) as path:
                found = pdf_page_labels.read(path)
            if large is not None and _bounded(found):
                _remember(_LARGE, large, found)
        return found[0], list(found[1])
    with readable_path(storage, key) as path:
        sha256 = _sha256(path)
        with _READS_LOCK:
            found = _READS.get(sha256)
            if found is not None:
                _READS.move_to_end(sha256)
                return found[0], list(found[1])
        found = pdf_page_labels.read(path)
    if _bounded(found):
        _remember(_READS, sha256, found)
    return found[0], list(found[1])


def read_upload(storage: StorageBackend, key: StorageKey) -> Native:
    """``(page_count, ranges)`` of the uploaded PDF at ``key``."""
    page_count, found = _read(storage, key)
    return page_count, rules.from_pdf_rules(found, page_count)


def read_native(storage: StorageBackend, asset: store.Asset) -> Native:
    """``(page_count, ranges)`` of the Asset's pristine bytes."""
    return read_upload(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, asset.pristine_locator))


def _store_native(scope: LibraryScope, asset: store.Asset, labels: Optional[store.Labels],
                  page_count: int, native: Ranges) -> None:
    store.save_native(scope, asset, page_count, native)
    if labels is not None and labels.custom is not None:
        store.set_custom(scope, asset, rules.within(labels.custom, page_count))


def refresh_native(scope: LibraryScope, seen: store.Asset, page_count: int, native: Ranges) -> bool:
    """Store ``native`` as read from ``seen``'s bytes; False when the Asset holds other bytes by now."""
    asset = store.lock_asset(scope, seen)
    if asset is None or asset.ingest_sha256 != seen.ingest_sha256:
        return False
    labels = store.read_labels(scope, asset.asset_id)
    if labels is not None and labels.native_current(asset):
        return True
    _store_native(scope, asset, labels, page_count, native)
    return True


def _own_rules(storage: StorageBackend, asset: store.Asset, labels: store.Labels) -> list[PdfRule]:
    """The document's own labels: what the working bytes hold while the user has set no mapping.

    The row's copy when the upload cannot be read or has another number of
    pages than the row: the working bytes are then a repaired copy of it.
    """
    try:
        page_count, found = _read(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, asset.pristine_locator))
    except PageLabelsTimeout:
        raise
    except PageLabelsUnreadable:
        page_count, found = 0, []
    if page_count != labels.page_count:
        return rules.in_force(rules.to_pdf_rules(rules.pdf_form(labels.native)), labels.page_count)
    return rules.in_force(found, page_count)


def _state(scope: LibraryScope, asset_id: str) -> Optional[State]:
    asset = store.read_asset(scope, asset_id)
    labels = None if asset is None else store.read_labels(scope, asset_id)
    return None if asset is None or labels is None else (asset, labels)


def _labeled(storage: StorageBackend, path: str, wanted: Sequence[PdfRule]) -> ingest.IngestedPdf:
    with tempfile.TemporaryDirectory(prefix="prks-page-labels-") as scratch:
        out = os.path.join(scratch, "labeled.pdf")
        pdf_page_labels.write(path, out, wanted)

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
    asset = store.lock_asset(scope, was, rewrite=True)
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
    custom = labels.custom
    wanted = _own_rules(storage, asset, labels) if custom is None else rules.to_pdf_rules(rules.pdf_form(custom))
    working = StorageKey(NAMESPACE_ASSET_OBJECTS, asset.storage_locator)
    page_count, found = _read(storage, working)
    if custom is None:
        held = rules.in_force(found, page_count) == wanted
    else:
        held = rules.held_in_pdf(found, page_count) == rules.pdf_form(custom)
    written = None
    if not held:
        with readable_path(storage, working) as path:
            try:
                written = _labeled(storage, path, wanted)
            except malware_scan.MalwareRefused as refused:
                lifecycle.release_refused(command, refused.key)
                raise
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
