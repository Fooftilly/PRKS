"""The Person operations for one actor: what ``backend/api/persons.py`` calls (PG-C3 #642).

Persons, their profile fields and group set, their revision state and their
cached portrait. A read runs in one
:func:`~backend.domain.identity.library_scope.library_query` snapshot,
authorized for ``READ_LIBRARY`` (reads are not fenced by epoch); a write is
one :func:`~backend.domain.identity.library_scope.library_command`
transaction needing ``EDIT_LIBRARY``, fenced by maintenance and the epoch.
A profile edit naming a group set, a delete, and a merge and its preview
(:mod:`backend.domain.people.merge`) run SERIALIZABLE; the rest run READ
COMMITTED. Refusals are ``ValueError`` with SQLite's message, and
``AccessRefused``.

Portraits (:mod:`backend.domain.objects.portraits`) live in the Library's
managed objects: :func:`portrait` reads the cached one, :func:`cache_portrait`
fetches the Person's ``image_url`` and caches it (a write: ``EDIT_LIBRARY``,
a reader never writes, §9.4), and :func:`clear_portrait` drops it.
:func:`upload_portrait` stores a picture of the user's own in its place, and
:func:`remove_uploaded_portrait` takes that one away. A
profile edit or a delete never deletes a portrait's bytes: it drops the
reference and records a cleanup claim in the same transaction.
"""

from __future__ import annotations

import hashlib
from typing import Any, Callable, NamedTuple, Optional, TypeVar, Union

from backend.db.database import Database, Isolation
from backend.db.errors import ConstraintViolationError
from backend.domain.identity.authorization import Capability, record_grant
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.request_outcomes import RequestKey
from backend.domain.objects import lifecycle as object_lifecycle, portraits
from backend.domain.people import lifecycle, merge, persons, queries
from backend.domain.people.errors import PersonNotFoundError, PortraitChangedError
from backend.domain.entity_ids import generate, is_distributed
from backend.media.person_image import PortraitImage, identify_cached_portrait_subtype
from backend.storage.objects import StorageBackend, StorageObjectError

T = TypeVar("T")

ID_PREFIX = "P"
PROFILE_FIELDS = frozenset({
    "first_name", "last_name", "aliases", "about", "image_url", "link_wikipedia",
    "link_stanford_encyclopedia", "link_iep", "links_other", "birth_date", "death_date",
})


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T], *,
             serializable: bool = False) -> T:
    isolation = Isolation.SERIALIZABLE if serializable else Isolation.READ_COMMITTED
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn, isolation=isolation)


# -- Reads ---------------------------------------------------------------------
def catalog(db: Database, ctx: RequestContext) -> list[dict[str, Any]]:
    return library_query(db, ctx, queries.person_catalog)


def detail(db: Database, ctx: RequestContext, person_id: str) -> Optional[dict[str, Any]]:
    """The Person with its Works and groups; ``None`` when absent.

    An id merged away reads as the Person it was merged into, with
    ``merged_from`` naming the id asked for.
    """
    def read(scope: LibraryScope) -> Optional[dict[str, Any]]:
        found = queries.person_detail(scope, person_id)
        if found is not None:
            return found
        target = lifecycle.merged_into(scope, person_id)
        found = None if target is None else queries.person_detail(scope, target)
        return None if found is None else {**found, "merged_from": person_id}

    return library_query(db, ctx, read)


# -- Writes --------------------------------------------------------------------
def create(db: Database, ctx: RequestContext, fields: dict[str, Any],
           person_id: Optional[str] = None) -> str:
    """A new Person from the profile ``fields`` (absent ones are ``""``); its id."""
    if person_id is None:
        person_id = generate(ID_PREFIX)
    elif not is_distributed(person_id, ID_PREFIX):
        raise ValueError("invalid person id")
    canonical = persons.canonical_fields({name: fields.get(name, "") for name in sorted(PROFILE_FIELDS)})
    new_id = person_id
    _command(db, ctx, lambda scope: persons.create_person(scope, new_id, canonical))
    return new_id


def update_profile(db: Database, ctx: RequestContext, person_id: str, fields: dict[str, Any],
                   group_ids: Any = None) -> None:
    """Profile fields and, when ``group_ids`` is a list, the exact group set, atomically.

    Raises :class:`PersonNotFoundError` when the Person does not exist.
    """
    updates = {name: persons.canonical_field(name, value)
               for name, value in (fields or {}).items() if name in PROFILE_FIELDS}
    if group_ids is None:
        if not _command(db, ctx, lambda scope: persons.update_profile(scope, person_id, updates, None)):
            raise PersonNotFoundError(person_id)
        return
    if not isinstance(group_ids, list):
        raise ValueError("group_ids must be a JSON array")
    clean: list[str] = []
    for group_id in group_ids:
        if not group_id or str(group_id) in clean:
            continue
        clean.append(str(group_id))

    def run(scope: LibraryScope) -> None:
        if not persons.update_profile(scope, person_id, updates, clean):
            raise PersonNotFoundError(person_id)

    _command(db, ctx, run, serializable=True)


def delete_if_unlinked(db: Database, ctx: RequestContext, person_id: str) -> None:
    """Delete a Person no role names; refusals say "not found" or "linked works"."""
    pid = (person_id or "").strip()
    if not pid:
        raise ValueError("Person not found.")
    try:
        deleted, linked = _command(db, ctx, lambda scope: persons.delete_person(scope, pid),
                                   serializable=True)
    except ConstraintViolationError as error:
        if error.constraint != "roles_person_fkey":
            raise
        deleted, linked = False, 1
    if linked:
        raise ValueError("Cannot delete person with linked works.")
    if not deleted:
        raise ValueError("Person not found.")


def merge_preview(db: Database, ctx: RequestContext, source_id: str, target_id: str) -> dict[str, Any]:
    """The merge of ``source_id`` into ``target_id`` as the user would confirm it; writes nothing.

    Raises :class:`~backend.domain.people.merge.MergeRefused`.
    """
    return _command(db, ctx, lambda scope: merge.describe(scope, merge.plan(scope, source_id, target_id)),
                    serializable=True)


def merge_persons(db: Database, ctx: RequestContext, source_id: str, target_id: str,
                  plan_token: str, key: RequestKey) -> dict[str, Any]:
    """Merge ``source_id`` into ``target_id`` on the confirmed plan (``merge.apply``), keyed by ``key``."""
    from backend.domain import request_outcomes

    return _command(db, ctx, lambda scope: request_outcomes.keyed(
        scope, ctx, key, lambda s: {"status": "merged", **merge.apply(s, source_id, target_id, plan_token)}),
        serializable=True)


# -- Portraits -----------------------------------------------------------------
class PortraitRead(NamedTuple):
    """The Person's ``image_url`` ("" for none) and its cached portrait, from one snapshot."""

    source: str
    cached: Optional[dict[str, Any]]


def portrait(db: Database, ctx: RequestContext, objects: StorageBackend, person_id: str) -> PortraitRead:
    """The Person's ``image_url`` and cached portrait: bytes, subtype, hash and size.

    ``cached`` is ``None`` when none is cached. Raises ``LookupError`` when
    there is no such Person. A reference whose bytes are gone, or not the
    recorded size and hash, reads as ``None`` (the caller fetches again) only
    while a fresh read still names that reference and URL: an edit that
    clears or replaces them can release the object before it is read. If the
    reference changes twice, ``source`` is "" so nothing is fetched. The bytes
    are read with a bound, never whole.
    """
    def read(scope: LibraryScope) -> Any:
        url = portraits.source(scope, person_id)
        if url is None:
            return portraits.NOT_FOUND
        return url, portraits.current(scope, person_id)

    def lookup() -> tuple[str, Optional[portraits.Portrait]]:
        found = library_query(db, ctx, read)
        if found == portraits.NOT_FOUND:
            raise LookupError(found)
        return found

    found = lookup()
    for _ in range(2):
        url, current = found
        if current is None:
            return PortraitRead(url, None)
        cached = _read_portrait(objects, current)
        if cached is not None:
            return PortraitRead(url, cached)
        again = lookup()
        if again == found:  # the bytes are gone under an unchanged reference
            return PortraitRead(url, None)
        found = again
    return PortraitRead("", None)


def _read_portrait(objects: StorageBackend, current: portraits.Portrait) -> Optional[dict[str, Any]]:
    try:
        with objects.open_read(current.key) as handle:
            body = handle.read(current.size + 1)
    except (OSError, StorageObjectError):
        return None
    subtype = identify_cached_portrait_subtype(body)
    if len(body) != current.size or subtype is None or hashlib.sha256(body).hexdigest() != current.sha256:
        return None
    return {"body": body, "subtype": subtype, "content_sha256": current.sha256, "byte_size": current.size}


def cache_portrait(db: Database, ctx: RequestContext, objects: StorageBackend, person_id: str,
                   prepare: Callable[[str], Optional[PortraitImage]]) -> Optional[dict[str, Any]]:
    """Fetch the Person's ``image_url``, transcode it and make it the cached portrait.

    The Person and ``EDIT_LIBRARY`` are checked before anything is fetched or
    written; ``prepare`` (normally :func:`backend.media.person_image.fetch_and_prepare`)
    turns the URL into WebP or JPEG bytes; they go to a fresh key; one
    command names it under the Person row lock
    (:func:`backend.domain.objects.portraits.commit`). Returns the portrait
    as :func:`portrait` gives it in ``cached``, or ``None`` when nothing was cached: no
    ``image_url``, a fetch or transcode that failed, or a URL changed while
    fetching (that write's key is claimed). Raises ``LookupError`` when there
    is no such Person.
    """
    url = library_query(db, ctx, lambda scope: portraits.source(scope, person_id),
                        capability=Capability.EDIT_LIBRARY)
    # Admission granted a read; filling the cache is a separate decision.
    record_grant(Capability.EDIT_LIBRARY, ctx.user_id, ctx.library_id)
    if url is None:
        raise LookupError(portraits.NOT_FOUND)
    if not url:
        return None
    image = prepare(url)
    if image is None:
        return None
    stored = portraits.store(objects, image)
    done = _command(db, ctx, lambda scope: portraits.commit(scope, objects, person_id, url, stored))
    if done == portraits.NOT_FOUND:
        raise LookupError(done)
    if not isinstance(done, portraits.Portrait):
        return None
    return {"body": image.body, "subtype": image.subtype, "content_sha256": done.sha256,
            "byte_size": done.size}


def _with_image_url_revision(scope: LibraryScope, person_id: str) -> dict[str, Any]:
    return {**(persons.person(scope, person_id) or {}),
            "image_url_revision": persons.image_url_revision(scope, person_id)}


def upload_portrait(db: Database, ctx: RequestContext, objects: StorageBackend, person_id: str, base_revision: int,
                    prepare: Callable[[], Optional[PortraitImage]]) -> Optional[dict[str, Any]]:
    """Make an uploaded picture the Person's portrait; the profile row, or None for bytes that are no picture.

    ``prepare`` reads and transcodes the upload, and runs only for a Person
    that exists. The upload replaces any earlier portrait and clears
    ``image_url`` in one command. ``base_revision`` is the ``image_url``
    revision the user saw: a later one raises ``PortraitChangedError``,
    unless the Person has this same upload already (a retry). Raises
    ``LookupError`` when there is no such Person.
    """
    if library_query(db, ctx, lambda scope: portraits.source(scope, person_id),
                     capability=Capability.EDIT_LIBRARY) is None:
        raise LookupError(portraits.NOT_FOUND)
    image = prepare()
    if image is None:
        return None
    stored = portraits.store(objects, image)

    def name(scope: LibraryScope) -> Union[dict[str, Any], str]:
        if not persons.lock(scope, person_id):
            object_lifecycle.release(scope, stored.key)
            return portraits.NOT_FOUND
        if persons.image_url_revision(scope, person_id) != base_revision:
            now = portraits.current(scope, person_id)
            object_lifecycle.release(scope, stored.key)
            if now is None or now.source_url or now.sha256 != stored.sha256:
                return portraits.SOURCE_CHANGED
            return _with_image_url_revision(scope, person_id)
        persons.advance_portrait(scope, person_id)
        portraits.commit_upload(scope, objects, person_id, stored)
        return _with_image_url_revision(scope, person_id)

    return _portrait_answer(_command(db, ctx, name))


def remove_uploaded_portrait(db: Database, ctx: RequestContext, person_id: str, base_revision: int) -> dict[str, Any]:
    """Take an uploaded portrait away; one made from ``image_url`` stays. The profile row.

    Raises as :func:`upload_portrait` does.
    """
    def remove(scope: LibraryScope) -> Union[dict[str, Any], str]:
        row = persons.person(scope, person_id) if persons.lock(scope, person_id) else None
        if row is None:
            return portraits.NOT_FOUND
        uploaded = persons.portrait_uploaded(row)
        # A Person without a picture and a URL is what the caller asks for: a retry answers it.
        if (uploaded or row["image_url"]) and persons.image_url_revision(scope, person_id) != base_revision:
            return portraits.SOURCE_CHANGED
        if uploaded:
            portraits.forget(scope, person_id)
            persons.advance_portrait(scope, person_id)
        return _with_image_url_revision(scope, person_id)

    return _portrait_answer(_command(db, ctx, remove))


def _portrait_answer(done: Union[dict[str, Any], str]) -> dict[str, Any]:
    if done == portraits.NOT_FOUND:
        raise LookupError(done)
    if isinstance(done, str):
        raise PortraitChangedError(done)
    return done


def clear_portrait(db: Database, ctx: RequestContext, person_id: str) -> bool:
    """Drop the cached portrait (its key is claimed); whether one was cached.

    Raises ``LookupError`` when there is no such Person.
    """
    cleared = _command(db, ctx, lambda scope: portraits.clear(scope, person_id))
    if cleared == portraits.NOT_FOUND:
        raise LookupError(cleared)
    return bool(cleared)
