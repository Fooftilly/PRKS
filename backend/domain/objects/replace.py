"""Managed-PDF replacement on PostgreSQL (§11.2 "Rewrite"; L-A-1 #635).

A replacement puts a different document in place of a Work's primary
managed PDF. Its bytes are an upload like any other: the caller stores them
with ``objects.ingest.store_pdf`` (the raw stream under one fresh key, its
``ingest_sha256``; a linearized copy under a second, its ``content_sha256``)
and no object is modified in place. :func:`commit` then, in one READ
COMMITTED Library command:

1. locks the Work ``FOR UPDATE`` and its primary managed-PDF Asset
   ``FOR UPDATE`` (``annotations.store.lock_for_rewrite``, the order
   materialization takes);
2. adopts the new keys in key order (``lifecycle.adopt``: the per-object
   lock, and the size and version the write reported);
3. switches ``storage_locator``, ``source_locator``, ``content_sha256``,
   ``ingest_sha256`` and ``byte_size`` to the new document: the upload is
   the new pristine source, kept as ``source_locator`` only when it differs
   from the working key, as at ingest. A repair keeps the damaged upload as
   the source and sets ``repaired_sha256``, so ``document_sha256`` changes
   and a viewer of the damaged file cannot write its pages back;
4. drops the Asset's PDF text of the old bytes and queues the extraction
   of the new (``search.text.content_changed``);
5. records cleanup claims for the old working and source keys
   (``lifecycle.release``), each only when no row of the Library still names
   it, so another Asset's key is never claimed.

A Work that is gone or has no managed PDF is refused after the locks, and
the new keys are claimed in that command. A failure rolls everything back
and leaves the new keys as orphans for the sweep.

**Annotations.** The annotation rows are the Asset's and stay. The new
bytes embed none of them, so the Asset's ``canonical_annotation_set_revision``
advances (a claim made against the old document, by an in-flight
materialization or a save-confirm, is stale from then on) and
``materialized_pdf_annotation_revision`` says what the new bytes hold: the
new canonical revision when the Asset has no annotations (the empty set is
trivially embedded), else 0, so the viewer sees the bytes as stale and
materializes the set into the new document. No annotation is missing from
the new bytes until that materialization says so. A highlight keeps the text
it marked in the old document; one without text is read again
(``annotations.marked_text``).

**Page labels.** The user's page-label mapping numbered the old document's
pages. It is dropped, so the new document shows its own labels, unless the
caller passes ``keep_page_labels`` (the user's explicit choice): then the
mapping stays, loses in this command the ranges the new document has no
page for, and is written into the new bytes (``page_labels.materialize``).
The caller reads the new document's page count and labels before the
command; a mapping is not kept for a document without them
(``PAGE_LABELS_UNREADABLE``, the new keys claimed).

**Mentioned roles.** :func:`mention` is SQLite's best-effort
``_sync_mentioned_roles``: a ``[[label]]`` in the bytes names the first
Person whose full or last name equals it, and that Person is linked to the
Work as ``Mentioned`` unless it already holds the role. The bytes are
scanned in bounded chunks (:func:`stored_labels`) and at most
``MAX_LABELS`` distinct names are linked, so neither an object's size nor its
markup bounds the memory or the commands used.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, LiteralString, Optional, Union

from backend.domain.annotations import marked_text
from backend.domain.annotations import store as annotation_store
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects import lifecycle
from backend.domain.objects.content_url import asset_content_url, is_current_version, parse_content_url
from backend.domain.objects.ingest import IngestedPdf
from backend.domain.page_labels import materialize as page_labels
from backend.domain.page_labels.rules import UNREADABLE
from backend.domain.people import roles
from backend.domain.search import text as search_text
from backend.pdf.pdf_materialization import DOCUMENT_REPLACED_CODE
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageBackend, StorageKey

NOT_FOUND = "ENTITY_NOT_FOUND"
MENTIONED = "Mentioned"
READ_CHUNK = 1 << 20  # bytes per read while scanning for mentions
MAX_LABELS = 1000  # distinct mentions linked per document

_LOCATORS: LiteralString = """
SELECT storage_locator, source_locator FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s
"""
_PRISTINE: LiteralString = """
SELECT coalesce(source_locator, storage_locator) AS name, ingest_sha256 FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s
"""
_HAS_ANNOTATIONS: LiteralString = """
SELECT EXISTS (SELECT 1 FROM prks.annotations
               WHERE library_id = %(library_id)s AND asset_id = %(asset_id)s) AS present
"""
_SWITCH: LiteralString = """
UPDATE prks.assets
SET storage_locator = %(storage_locator)s, source_locator = %(source_locator)s,
    content_sha256 = %(sha256)s, ingest_sha256 = %(ingest_sha256)s, byte_size = %(size)s,
    repaired_sha256 = %(repaired_sha256)s,
    -- only a repaired copy is still the PDF of the outside source
    origin = CASE WHEN %(repaired_sha256)s::text IS NULL THEN 'upload' ELSE origin END,
    origin_source = CASE WHEN %(repaired_sha256)s::text IS NULL THEN NULL ELSE origin_source END,
    origin_ref = CASE WHEN %(repaired_sha256)s::text IS NULL THEN NULL ELSE origin_ref END,
    origin_url = CASE WHEN %(repaired_sha256)s::text IS NULL THEN NULL ELSE origin_url END,
    origin_version = CASE WHEN %(repaired_sha256)s::text IS NULL THEN NULL ELSE origin_version END,
    origin_rights = CASE WHEN %(repaired_sha256)s::text IS NULL THEN NULL ELSE origin_rights END,
    captured_at = CASE WHEN %(repaired_sha256)s::text IS NULL THEN NULL ELSE captured_at END,
    materialized_pdf_annotation_revision = %(materialized)s, pdf_missing_annotation_ids = '[]',
    updated_at = now()
WHERE library_id = %(library_id)s AND id = %(asset_id)s
"""
# SQLite's lookup: full name or last name, the first match. SQLite's first is
# its table order, the order the People were added; IDs are random, so the
# oldest Person stands for it here.
_PERSON_NAMED: LiteralString = """
SELECT id FROM prks.persons
WHERE library_id = %(library_id)s AND (first_name || ' ' || last_name = %(label)s OR last_name = %(label)s)
ORDER BY created_at, id COLLATE "C"
LIMIT 1
"""


@dataclass(frozen=True)
class Replaced:
    """A committed replacement: what the Asset names now and its two set revisions."""

    work_id: str
    asset_id: str
    locator: str
    source_locator: Optional[str]
    sha256: str
    ingest_sha256: str
    size: int
    canonical: int
    materialized: int
    released: tuple[str, ...]  # old keys claimed for cleanup


def refusal(target: Optional[annotation_store.Target], shown: Optional[str]) -> Optional[str]:
    """Why the PDF of ``target`` may not be replaced, or None.

    ``shown`` is the content URL of the document the person decided about:
    ``DOCUMENT_REPLACED_CODE`` when the Work has other bytes now.
    """
    if target is None or target.asset_id is None:
        return NOT_FOUND
    if shown is None:
        return None
    asset_id, version = parse_content_url(shown) or (None, None)
    same = asset_id == target.asset_id and is_current_version(version, target.content_sha256)
    return None if same else DOCUMENT_REPLACED_CODE


def check(scope: LibraryScope, work_id: str, shown: Optional[str] = None) -> Optional[str]:
    """:func:`refusal` for the Work as it is now; reads only."""
    return refusal(annotation_store.read_target(scope, work_id), shown)


def _keys(written: IngestedPdf) -> list[StorageKey]:
    return sorted({written.source.key, written.working.key}, key=str)


def refuse(scope: LibraryScope, written: IngestedPdf, code: str) -> str:
    """``code``, with the keys of the refused upload claimed for cleanup."""
    for key in _keys(written):
        lifecycle.release(scope, key)
    return code


def pristine(scope: LibraryScope, storage: StorageBackend, work_id: str) -> Union[lifecycle.StoredObject, str]:
    """The uploaded bytes of the Work's PDF, or a refusal code; reads only."""
    target = annotation_store.read_target(scope, work_id)
    if target is None or target.asset_id is None:
        return NOT_FOUND
    row = scope.execute(_PRISTINE, {"asset_id": target.asset_id}).fetchone()
    if row is None:  # pragma: no cover - read in the same snapshot
        return NOT_FOUND
    key = StorageKey(NAMESPACE_ASSET_OBJECTS, str(row["name"]))
    info = storage.stat(key)
    if info is None:
        raise lifecycle.ObjectMissing()
    return lifecycle.StoredObject(key, info.size, str(row["ingest_sha256"]), info.version)


def commit(scope: LibraryScope, storage: StorageBackend, work_id: str, written: IngestedPdf, *,
           shown: Optional[str] = None, keep_page_labels: bool = False,
           new_labels: Optional[page_labels.Native] = None, repaired: bool = False) -> Union[Replaced, str]:
    """Make ``written`` the Work's PDF; a refusal code (its keys claimed) when it does not.

    :func:`refusal` for ``shown``. ``UNREADABLE`` when
    ``keep_page_labels`` has a mapping to keep and no ``new_labels``, the
    page count and labels of ``written``, to keep it for. ``repaired`` says that
    ``written`` is a repaired copy of the upload the Work has: ``new_labels``
    is then what the Work shows, because the damaged upload cannot say it.

    Runs in the caller's Library command. Raises ``lifecycle.ObjectMissing``
    (the command rolls back) when a new key is gone or not the bytes written.
    """
    target = annotation_store.lock_for_rewrite(scope, work_id)
    refused = refusal(target, shown)
    if target is None or target.asset_id is None or refused is not None:
        return refuse(scope, written, refused or NOT_FOUND)
    asset_id = target.asset_id
    if keep_page_labels and new_labels is None and page_labels.keeps_mapping(scope, asset_id):
        return refuse(scope, written, UNREADABLE)
    for obj in sorted({written.source, written.working}, key=lambda obj: str(obj.key)):
        lifecycle.adopt(scope, storage, obj)
    old = scope.execute(_LOCATORS, {"asset_id": asset_id}).fetchone()
    if old is None:  # pragma: no cover - the Asset row is locked above
        raise RuntimeError("the Work's managed-PDF Asset vanished under its lock")
    canonical = annotation_store.bump_set(scope, target)
    annotated = scope.execute(_HAS_ANNOTATIONS, {"asset_id": asset_id}).fetchone()
    materialized = 0 if annotated is not None and annotated["present"] else canonical
    source = written.source.key.name if written.source.key != written.working.key else None
    scope.execute(_SWITCH, target.params(
        storage_locator=written.working.key.name, source_locator=source, sha256=written.working.sha256,
        ingest_sha256=written.source.sha256, size=written.working.size, materialized=materialized,
        repaired_sha256=written.working.sha256 if repaired else None))
    search_text.content_changed(scope, asset_id, written.working.sha256)
    marked_text.queue_unread(scope, asset_id)
    page_labels.document_replaced(scope, asset_id, kept=new_labels if keep_page_labels else None,
                                  repaired=repaired)
    new = {written.working.key.name, written.source.key.name}
    stale = sorted({str(name) for name in (old["storage_locator"], old["source_locator"])
                    if name is not None} - new)
    released = tuple(name for name in stale
                     if lifecycle.release(scope, StorageKey(NAMESPACE_ASSET_OBJECTS, name)))
    return Replaced(work_id, asset_id, written.working.key.name, source, written.working.sha256,
                    written.source.sha256, written.working.size, canonical, materialized, released)


def mention(scope: LibraryScope, work_id: str, label: str) -> bool:
    """Link the Person ``label`` names to the Work as ``Mentioned``; whether a role was added."""
    row = scope.execute(_PERSON_NAMED, {"label": label}).fetchone()
    if row is None:
        return False
    person_id = str(row["id"])
    if roles.has_role(scope, work_id, person_id, MENTIONED):
        return False
    return roles.set_role(scope, roles.Role(work_id, person_id, MENTIONED), True)


def stored_labels(storage: StorageBackend, key: StorageKey) -> list[str]:
    """The distinct ``[[label]]`` names in an object's bytes, in first-seen order.

    Streams the object in ``READ_CHUNK`` reads, so memory stays bounded
    whatever its size, and keeps the first ``MAX_LABELS`` names.
    """
    from backend.pdf.pdf_byte_mentions import iter_pdf_mentioned_labels_chunked

    labels: dict[str, None] = {}
    with storage.open_read(key) as handle:
        chunks = iter(lambda: handle.read(READ_CHUNK), b"")
        for label in iter_pdf_mentioned_labels_chunked(chunks):
            labels[label] = None
            if len(labels) >= MAX_LABELS:
                break
    return list(labels)


def result(replaced: Replaced) -> dict[str, Any]:
    """The facade's answer: SQLite's success body with what the Asset now holds."""
    stale = replaced.canonical > replaced.materialized
    return {"status": "success", "work_id": replaced.work_id, "file_path": asset_content_url(replaced.asset_id, replaced.sha256),
            "content_sha256": replaced.sha256, "ingest_sha256": replaced.ingest_sha256,
            "byte_size": replaced.size, "canonical_annotation_set_revision": replaced.canonical,
            "materialized_pdf_annotation_revision": replaced.materialized, "stale": stale,
            "pdf_missing_annotation_ids": []}
