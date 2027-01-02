"""PDF annotations and a Work's PDF bytes for one actor: what ``backend/api/annotations.py`` calls (PG-C3 #642).

Reads run in one :func:`~backend.domain.identity.library_scope.library_query`
snapshot (``READ_LIBRARY``); commands in one READ COMMITTED
:func:`~backend.domain.identity.library_scope.library_command` transaction
(``EDIT_LIBRARY``) holding the Asset row lock (§7.1, §7.4). The decisions
are :mod:`backend.domain.annotations.store`,
:mod:`~backend.domain.annotations.operations`,
:mod:`~backend.domain.annotations.materialize` and
:mod:`backend.domain.objects.replace`; their differences from SQLite are
listed in :mod:`backend.domain.annotations.operations`.

Writing a Work's PDF (:func:`materialize_pdf`, :func:`replace_pdf`) checks the
Work, and a materialization claim, for an actor who may edit before anything
is written; the bytes go to fresh keys (``ingest.store_pdf``); then one
command adopts them under the Work and Asset locks, so the route takes no
process lock. A refused write's keys are claimed for cleanup. The Persons the
bytes mention are then linked as ``Mentioned``, each in its own SERIALIZABLE
command, best effort, as on SQLite. A refusal raises ``LookupError`` for a
missing Work or one without a managed PDF and ``ValueError`` with its code
otherwise (``ANNOTATION_MATERIALIZATION_STALE`` for a stale claim,
``ANNOTATION_DOCUMENT_REPLACED`` for a render of a replaced document).
"""

from __future__ import annotations

from backend.domain.objects.content_url import asset_content_url
import contextlib
import json
import logging
import os
import tempfile
from typing import Any, Callable, Iterator, List, NoReturn, Optional, TypeVar, Union

from backend.db.database import Database, Isolation
from backend.domain.annotations import materialize, operations, store
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.objects import ingest, lifecycle, malware_scan, replace
from backend.domain.page_labels import materialize as page_labels
from backend.domain.page_labels.rules import UNREADABLE as LABELS_UNREADABLE, PageLabelsRefused
from backend.domain.works import lifecycle as work_lifecycle
from backend.runtime.log_safety import safe_error_type, safe_log_id
from backend.pdf.pdf_annotations import parse_annotations_json
from backend.pdf.pdf_materialization import DOCUMENT_REPLACED_CODE
from backend.pdf.pdf_page_labels import PageLabelsUnreadable
from backend.storage.objects import StorageBackend, StorageObjectError, Writer, readable_path

T = TypeVar("T")
LOGGER = logging.getLogger("prks.objects")

STATE_KEYS = ("work_id", "annotations", "known_absent")
# A slower read records every annotation as missing rather than hold the export.
ANNOTATION_NAMES_TIMEOUT_SECONDS = 60


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T], *,
             serializable: bool = False) -> T:
    isolation = Isolation.SERIALIZABLE if serializable else Isolation.READ_COMMITTED
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn, isolation=isolation)


def _raise_refused(refused: str) -> NoReturn:
    if refused == materialize.NOT_FOUND:
        raise LookupError(refused)
    if refused == LABELS_UNREADABLE:
        raise PageLabelsRefused("The page labels cannot be kept: this file cannot be read as a PDF.", refused)
    raise ValueError(refused)


def annotations_json(db: Database, ctx: RequestContext, work_id: str) -> str:
    """The Work's annotations as a JSON array string (``[]`` for a missing Work)."""
    return json.dumps(library_query(db, ctx, lambda scope: store.work_annotations(scope, work_id)))


def state(db: Database, ctx: RequestContext, work_id: str) -> Optional[dict[str, Any]]:
    """The annotations' revision state (a subset of :func:`snapshot`), ``None`` for a missing Work."""
    taken = snapshot(db, ctx, work_id)
    if taken is None:
        return None
    return {key: taken[key] for key in STATE_KEYS}


def snapshot(db: Database, ctx: RequestContext, work_id: str, asset_id: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Values, revisions and set revisions from one snapshot, ``None`` for a missing Work or a PDF that it does not have."""
    return library_query(db, ctx, lambda scope: store.snapshot(scope, work_id, asset_id))


def locations(db: Database, ctx: RequestContext, annotation_id: str,
              work_id: Optional[str] = None) -> tuple[list[dict[str, Any]], Optional[str]]:
    """The Works that show an annotation with this id, with its page in each, and what ``work_id`` names now.

    The named Work comes first. An id that was merged away names the Work that was kept.
    """
    def read(scope: LibraryScope) -> tuple[list[dict[str, Any]], Optional[str]]:
        named = None
        if work_id is not None:
            state = work_lifecycle.resolve(scope, work_id)
            named = {work_lifecycle.ACTIVE: work_id,
                     work_lifecycle.MERGED: state.get("target_work_id")}.get(state["state"])
        return store.locations(scope, annotation_id, named), named

    return library_query(db, ctx, read)


def materialization(db: Database, ctx: RequestContext, work_id: str) -> Optional[dict[str, Any]]:
    """Whether the stored bytes embed the current annotation set, ``None`` for a missing Work."""
    return library_query(db, ctx, lambda scope: store.materialization(scope, work_id))


def adopt(db: Database, ctx: RequestContext, work_id: str, viewer_items: Any, document: store.Document) -> dict[str, Any]:
    """Adopt the user markup only the PDF bytes hold (``operations.adopt``)."""
    return _command(db, ctx, lambda scope: operations.adopt(scope, work_id, viewer_items, document))


def replace_all(db: Database, ctx: RequestContext, work_id: str, items: List[dict], *,
                base_set_revision: Any = None, asset_id: Optional[str] = None) -> int:
    """The legacy full-list replace of the PDF ``asset_id`` at ``base_set_revision``; the new set revision."""
    return _command(db, ctx, lambda scope: operations.replace_all(scope, work_id, items, base_set_revision, asset_id))


def save(db: Database, ctx: RequestContext, work_id: str, raw_json: Any, *,
         base_set_revision: Any = None, asset_id: Optional[str] = None) -> int:
    """:func:`replace_all` with the list parsed from ``raw_json`` (``WorkAnnotationError`` if malformed)."""
    items = parse_annotations_json(raw_json)
    return replace_all(db, ctx, work_id, items, base_set_revision=base_set_revision, asset_id=asset_id)


def materialize_pdf(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str,
                    write: Writer, claimed_revision: Any, document: store.Document) -> dict[str, Any]:
    """Store the viewer's render of ``document`` as the Work's bytes at ``claimed_revision``.

    Records the annotations of that set whose name the bytes do not hold.

    One command rechecks the claim under the Work and Asset locks and adopts
    the bytes (:func:`backend.domain.annotations.materialize.commit`).
    """
    checked = library_query(db, ctx, lambda scope: materialize.check_claim(scope, work_id, claimed_revision, document),
                            capability=Capability.EDIT_LIBRARY)
    if isinstance(checked, str):
        _raise_refused(checked)
    written = _store_pdf(db, ctx, storage, "annotated.pdf", write, "work-pdf-materialize")
    labels = _labels(storage, written)
    names = _annotation_names(storage, written)
    done = _command(db, ctx, lambda scope: materialize.commit(scope, storage, work_id, written, claimed_revision,
                                                              document, names))
    if isinstance(done, str):
        _raise_refused(done)
    _mention(db, ctx, work_id, labels)
    # ``export_*`` name the bytes as uploaded; ``content_*`` the stored
    # working file, which linearization may have rewritten. The viewer
    # compares the export to tell its own document from a replacement.
    return {"work_id": work_id, "file_path": asset_content_url(done.asset_id, done.sha256),
            "content_sha256": done.sha256, "byte_size": done.size,
            "export_sha256": written.source.sha256, "export_byte_size": written.source.size,
            "materialized_pdf_annotation_revision": done.revision,
            "canonical_annotation_set_revision": done.revision, "stale": False,
            "pdf_missing_annotation_ids": list(done.missing)}


def replace_pdf(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str,
                write: Writer, *, shown: Optional[str] = None, keep_page_labels: bool = False) -> dict[str, Any]:
    """Replace the Work's managed PDF with the document ``write`` produces.

    ``shown`` is the content URL of the document the person chose to replace:
    another one stays (``ANNOTATION_DOCUMENT_REPLACED``).

    One command adopts the bytes under the Work and Asset locks
    (:func:`backend.domain.objects.replace.commit`), which also queues the new
    bytes' ``text.extract`` (L-S-1). Raises ``PageLabelsRefused`` when
    ``keep_page_labels`` has a mapping to keep and the document cannot be
    read as a PDF.
    """
    refused = library_query(db, ctx, lambda scope: replace.check(scope, work_id, shown),
                            capability=Capability.EDIT_LIBRARY)
    if refused is not None:
        _raise_refused(refused)
    written = _store_pdf(db, ctx, storage, "replaced.pdf", write, "work-pdf-overwrite")
    labels = _labels(storage, written)
    new_labels = _page_labels(storage, written) if keep_page_labels else None
    done = _command(db, ctx, lambda scope: replace.commit(scope, storage, work_id, written, shown=shown,
                                                          keep_page_labels=keep_page_labels,
                                                          new_labels=new_labels))
    if isinstance(done, str):
        _raise_refused(done)
    _mention(db, ctx, work_id, labels)
    return replace.result(done)


def add_pdf(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str,
            write: Writer) -> dict[str, Any]:
    """Give a Work without a file the document ``write`` produces (:func:`works.commands.add_file`).

    Raises ``LookupError`` for a missing Work, and ``ValueError`` with
    ``WORK_HAS_FILE`` when the Work has a file or a video already.
    """
    from backend.domain.entity_ids import generate
    from backend.domain.works import commands, metadata

    refused = library_query(db, ctx, lambda scope: commands.refuse_file(
        metadata.target(scope, work_id, for_update=False)), capability=Capability.EDIT_LIBRARY)
    if refused is not None:
        _raise_refused(refused)
    written = _store_pdf(db, ctx, storage, "added.pdf", write, "work-pdf-add")
    labels = _labels(storage, written)
    asset_id = generate("AS")

    def commit(scope: LibraryScope) -> Optional[str]:
        code = commands.add_file(scope, work_id, asset_id, written.managed_file(), storage)
        return None if code is None else replace.refuse(scope, written, code)

    refused = _command(db, ctx, commit)
    if refused is not None:
        _raise_refused(refused)
    _mention(db, ctx, work_id, labels)
    return replace.result(replace.Replaced(
        work_id, asset_id, written.working.key.name, None, written.working.sha256, written.source.sha256,
        written.working.size, 0, 0, ()))


def repair_pdf(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str,
               shown: str) -> dict[str, Any]:
    """Show a repaired copy of the Work's damaged PDF; the uploaded file stays as its source.

    The answer of :func:`replace_pdf` with ``pages``, the number of pages that
    can be read. ``shown`` is the content URL of the document that did not
    open. Raises ``pdf_repair.NotRepairable`` when nothing can be read,
    ``MalwareRefused`` when the malware scan refuses the copy, and
    ``ValueError`` with ``DOCUMENT_REPLACED_CODE`` when the Work has other
    bytes now: another file, or the copy an earlier call made.
    """
    from backend.pdf import pdf_repair

    source = library_query(db, ctx, lambda scope: (replace.check(scope, work_id, shown)
                                                   or replace.pristine(scope, storage, work_id)),
                           capability=Capability.EDIT_LIBRARY)
    if isinstance(source, str):
        _raise_refused(source)
    with tempfile.TemporaryDirectory(prefix="prks-repair-") as scratch:
        copy = os.path.join(scratch, "repaired.pdf")
        with readable_path(storage, source.key) as path:
            pages = pdf_repair.repair_to(path, copy)
        working = ingest.store_copy(storage, "repaired.pdf", copy)
    with _refused_bytes_claimed(db, ctx):
        malware_scan.screen(storage, working.key, context="work-pdf-repair")
    written = ingest.IngestedPdf(source=source, working=working, linearize="repaired")
    labels = _page_labels(storage, ingest.IngestedPdf(source=working, working=working, linearize="repaired"))

    def commit(scope: LibraryScope) -> Union[replace.Replaced, str]:
        # The source is compared under the locks a replacement takes, so none can land after it.
        target = store.lock_for_rewrite(scope, work_id)
        if replace.refusal(target, shown) or replace.pristine(scope, storage, work_id) != source:
            lifecycle.release(scope, working.key)
            return DOCUMENT_REPLACED_CODE
        return replace.commit(scope, storage, work_id, written, keep_page_labels=True, new_labels=labels,
                              repaired=True)

    done = _command(db, ctx, commit)
    if isinstance(done, str):
        _raise_refused(done)
    return {**replace.result(done), "pages": pages}


def _store_pdf(db: Database, ctx: RequestContext, storage: StorageBackend, file_name: str, write: Writer,
               context: str) -> ingest.IngestedPdf:
    with _refused_bytes_claimed(db, ctx):
        return ingest.store_pdf(storage, file_name, write, context=context)


@contextlib.contextmanager
def _refused_bytes_claimed(db: Database, ctx: RequestContext) -> Iterator[None]:
    """Claim the new bytes that the malware scan refuses in this block, and let the refusal through."""
    try:
        yield
    except malware_scan.MalwareRefused as refused:
        lifecycle.release_refused(lambda fn: _command(db, ctx, fn), refused.key)
        raise


def _page_labels(storage: StorageBackend, written: ingest.IngestedPdf) -> Optional[page_labels.Native]:
    """The upload's page count and page labels; None when it cannot be read as a PDF."""
    try:
        return page_labels.read_upload(storage, written.source.key)
    except PageLabelsUnreadable:
        return None


def _labels(storage: StorageBackend, written: ingest.IngestedPdf) -> list[str]:
    """The names the raw bytes mention, read before the command can release the raw key."""
    try:
        return replace.stored_labels(storage, written.source.key)
    except (OSError, StorageObjectError) as exc:
        LOGGER.warning("pdf_mentions_read_failed error_type=%s", safe_error_type(exc))
        return []


def _annotation_names(storage: StorageBackend, written: ingest.IngestedPdf) -> Optional[frozenset[str]]:
    """The annotation names the stored working file holds; None when it cannot be read."""
    from backend.pdf.pdf_text import annotation_names_bounded

    try:
        with readable_path(storage, written.working.key) as path:
            return annotation_names_bounded(path, ANNOTATION_NAMES_TIMEOUT_SECONDS)
    except (OSError, StorageObjectError) as exc:
        LOGGER.warning("pdf_annotation_names_read_failed error_type=%s", safe_error_type(exc))
        return None


def _mention(db: Database, ctx: RequestContext, work_id: str, labels: List[str]) -> None:
    """SQLite's ``_sync_mentioned_roles``: each label in its own command, a failure skipped."""
    for label in labels:
        try:
            _command(db, ctx, lambda scope, label=label: replace.mention(scope, work_id, label),
                     serializable=True)
        except Exception as exc:  # noqa: BLE001 - best effort, as on SQLite
            LOGGER.warning("pdf_mentioned_role_failed work_id=%s error_type=%s",
                           safe_log_id(work_id), safe_error_type(exc))
