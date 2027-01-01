"""Import: a ``ready`` item becomes a Work in one transaction (§11.5 "Import").

:func:`import_item` runs in the caller's SERIALIZABLE Library command (§7.1:
the Work create and the Tag links are peer-table writes of the Work and Tag
merges), which retries it whole on a serialization failure. Nothing is
written or moved outside the database, so a retry repeats nothing, and the
ids of what it creates are fixed by the caller (:class:`NewIds`).

The item's key becomes the Asset's ``storage_locator``: ``create_work``
adopts it (the per-object lock, the stat), the Asset names it, and the item
stops naming it before COMMIT, so cleanup sees one of the two references at
every moment. A failure rolls everything back; the item, its draft and its
object stay as they were and the error is not stored.
"""

from __future__ import annotations

import hashlib
import json
import os
from collections.abc import Sequence
from dataclasses import asdict, dataclass, replace
from typing import TYPE_CHECKING, Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.objects.media_files import PICTURES
from backend.domain.processing import items, uploads
from backend.domain.sources.registry import SavedFrom
from backend.storage.objects import StorageBackend

if TYPE_CHECKING:
    from backend.domain.people import roles

_DRAFT_SQL: LiteralString = """
SELECT title, status_draft, published_date, abstract, source_url, author_text, year, publisher, location,
       edition, journal, volume, issue, pages, isbn, doi, doc_type, private_notes, thumb_page, target_folder_id
FROM prks.processing_item_drafts WHERE library_id = %(library_id)s AND item_id = %(item_id)s
"""
_WORK_TITLE_SQL: LiteralString = "SELECT title FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s"
_ITEM_SQL: LiteralString = """
SELECT original_filename, object_locator, sha256, byte_size, media_format, saved_from, created_at FROM prks.processing_items
WHERE library_id = %(library_id)s AND id = %(item_id)s
"""
_ROLES_SQL: LiteralString = """
SELECT person_id, role_type, order_index, credit_name FROM prks.processing_item_roles
WHERE library_id = %(library_id)s AND item_id = %(item_id)s
ORDER BY order_index, seq
"""
_TAGS_SQL: LiteralString = """
SELECT tag_id FROM prks.processing_item_tags
WHERE library_id = %(library_id)s AND item_id = %(item_id)s
ORDER BY tag_id COLLATE "C"
"""
_MARK_IMPORTED_SQL: LiteralString = """
UPDATE prks.processing_items
SET status = 'imported', imported_at = now(), imported_work_id = %(work_id)s, object_locator = NULL,
    pdf_facts = NULL, saved_from = NULL, imported_choice = %(choice)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(item_id)s
"""
_IMPORTED_FROM_SQL: LiteralString = """
SELECT id FROM prks.processing_items
WHERE library_id = %(library_id)s AND imported_work_id = %(work_id)s
ORDER BY id COLLATE "C"
"""
_REPOINT_SQL: LiteralString = """
UPDATE prks.processing_items SET imported_work_id = %(target)s
WHERE library_id = %(library_id)s AND imported_work_id = %(source)s
"""
_DRAFT_TEXT: tuple[str, ...] = (
    "title", "abstract", "author_text", "private_notes", "year", "published_date", "edition", "publisher",
    "location", "journal", "volume", "issue", "pages", "isbn", "doi",
)


@dataclass(frozen=True)
class NewIds:
    """The ids an import creates, minted once by the caller so a retry reuses them."""

    work_id: str
    manifestation_id: str
    asset_id: str
    folder_id: str  # used only when "Uncategorized" must be created
    person_ids: Sequence[str] = ()  # one for each of ``Chosen.new_people``
    page_asset_ids: Sequence[str] = ()  # one for each of ``Chosen.page_items``

    @classmethod
    def mint(cls, new_people: int = 0, pages: int = 0) -> NewIds:
        from backend.domain.entity_ids import generate

        return cls(generate("W"), generate("MF"), generate("AS"), generate("F"),
                   tuple(generate("P") for _ in range(new_people)), tuple(generate("AS") for _ in range(pages)))


@dataclass(frozen=True)
class NewCredit:
    """A credit of a new Person; ``position`` is its place among all credits of the Work."""

    position: int
    role_type: str
    credit_name: str = ""


@dataclass(frozen=True)
class NewPerson:
    """A Person the import creates together with the Work that credits them."""

    first_name: str
    last_name: str
    credits: Sequence[NewCredit]


@dataclass(frozen=True)
class Chosen:
    """What a form chose for its import. A Folder or Person gone since, or a
    draft written since ``revision``, refuses the import."""

    revision: Optional[int] = None
    folder_id: Optional[str] = None  # "": "Uncategorized"; None: the draft's target
    person_ids: Sequence[str] = ()
    tag_ids: Sequence[str] = ()
    new_people: Sequence[NewPerson] = ()
    work_id: Optional[str] = None  # the Work that takes the file; None: a new Work
    page_items: Sequence[tuple[str, int]] = ()  # the further pages after the item's own: an item and its revision
    saved_from: Optional[SavedFrom] = None  # where the person says the PDF is from (``by_hand``)

    def digest(self) -> Optional[str]:
        """What an import records of a form's choice; None without a revision (a queue import)."""
        if self.revision is None:
            return None
        chosen = [self.revision, self.folder_id, sorted(self.person_ids), sorted(self.tag_ids),
                  [[one.first_name, one.last_name, [[c.position, c.role_type, c.credit_name] for c in one.credits]]
                   for one in self.new_people], self.work_id,
                  None if self.saved_from is None else asdict(self.saved_from),
                  *([[page_id for page_id, _ in self.page_items]] if self.page_items else [])]
        return hashlib.sha256(json.dumps(chosen, separators=(",", ":")).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Imported:
    """The Work an item became; ``created`` is False for a replay of a finished import."""

    item_id: str
    work_id: str
    title: str
    created: bool


def _new_work(ids: NewIds, row: dict[str, Any], draft: dict[str, Any]) -> Any:
    """The Work the draft describes, with the item's object as its managed file."""
    from backend.domain.works import commands, new_work

    filename = str(row["original_filename"] or "")
    fields = new_work.new_work_fields(
        status=draft["status_draft"], doc_type=draft["doc_type"], thumb_page=draft["thumb_page"],
        **{name: draft[name] for name in _DRAFT_TEXT})
    # A PDF's source URL is provenance, kept as given, never a video identity.
    return new_work.record(
        fields, asset=commands.NewAsset(source=_file_of(row), thumb_page=draft["thumb_page"]),
        url=draft["source_url"], work_id=ids.work_id, manifestation_id=ids.manifestation_id,
        asset_id=ids.asset_id, fallback_title=os.path.splitext(filename)[0])


def _file_of(row: dict[str, Any]) -> Any:
    """The item's stored object as a Work's managed file."""
    from backend.domain.works import commands

    saved_from = row["saved_from"]
    return commands.ManagedFile(
        storage_locator=str(row["object_locator"]), sha256=str(row["sha256"]), byte_size=int(row["byte_size"]),
        origin="processing_import", ingest_sha256=str(row["sha256"]), media_format=row["media_format"],
        name=str(row["original_filename"]),
        saved_from=None if saved_from is None else SavedFrom(**saved_from), saved_at=row["created_at"])


def _done(scope: LibraryScope, item_id: str, work_id: str, choice: Optional[str]) -> None:
    scope.execute(items.DROP_DRAFT_SQL, {"item_id": item_id})
    scope.execute(_MARK_IMPORTED_SQL, {"item_id": item_id, "work_id": work_id, "choice": choice})


def _further_pages(scope: LibraryScope, item_id: str, first: dict[str, Any],
                   page_items: Sequence[tuple[str, int]]) -> list[dict[str, Any]]:
    """The items of the further pages, locked in the order of their ids.

    Refused unless each is a ``ready`` picture that nobody edited: its draft is dropped.
    """
    if not page_items:
        return []
    revisions = dict(page_items)
    if len({item_id, *revisions}) != len(page_items) + 1:
        raise ValueError("page_items names an item twice.")
    found: dict[str, dict[str, Any]] = {}
    for page_id in sorted(revisions):
        locked = items.lock_for_status(scope, page_id)
        if locked is None:
            raise items.Refused(items.NOT_FOUND)
        if locked["status"] != items.READY:
            raise items.Refused(items.ITEM_DELETED if locked["status"] == items.DELETED else items.ITEM_IMPORTED,
                                items.item(scope, page_id))
        if locked["revision"] != revisions[page_id]:
            raise items.Refused(items.PAGE_CHANGED, items.item(scope, page_id))
        found[page_id] = {**dict(scope.execute(_ITEM_SQL, {"item_id": page_id}).fetchone() or {}), "id": page_id}
    pages = [found[page_id] for page_id, _ in page_items]
    if any(page["media_format"] not in PICTURES for page in (first, *pages)):
        raise ValueError("Only pictures can be the pages of one source.")
    return pages


def _same_pages(scope: LibraryScope, item_id: str, work_id: str, page_items: Sequence[tuple[str, int]]) -> None:
    """A repeated import has changed nothing only when its further pages are in the Work too."""
    for page_id in sorted(dict(page_items)):
        page = items.lock_for_status(scope, page_id)
        if page is None:
            raise items.Refused(items.NOT_FOUND)
        if page["status"] != items.IMPORTED or str(page["imported_work_id"]) != work_id:
            raise items.Refused(items.ITEM_IMPORTED, items.item(scope, item_id))


def _add_pages(scope: LibraryScope, storage: StorageBackend, work_id: str, ids: NewIds,
               pages: Sequence[dict[str, Any]]) -> None:
    from backend.domain.works import commands

    if not pages:
        return
    files = [(asset_id, _file_of(page)) for asset_id, page in zip(ids.page_asset_ids, pages, strict=True)]
    refused = commands.add_pages(scope, work_id, files, storage)
    if refused is not None:
        raise items.Refused(refused, items.item(scope, pages[0]["id"]))
    for page in pages:
        _done(scope, page["id"], work_id, None)


def _give_to_work(scope: LibraryScope, storage: StorageBackend, item_id: str, ids: NewIds, row: dict[str, Any],
                  work_id: str, choice: Optional[str]) -> Imported:
    """Make the item's file the file of a Work that has none; the Work's details stay, the draft's are dropped."""
    from backend.domain.works import commands

    refused = commands.add_file(scope, work_id, ids.asset_id, _file_of(row), storage)
    if refused is not None:
        code = items.WORK_NOT_FOUND if refused == commands.WORK_NOT_FOUND else refused
        raise items.Refused(code, items.item(scope, item_id))
    _done(scope, item_id, work_id, choice)
    (work,) = scope.execute(_WORK_TITLE_SQL, {"work_id": work_id})
    return Imported(item_id, work_id, str(work["title"]), False)


def refuse_beside(scope: LibraryScope, work_id: str) -> None:
    """Refuse a further file before its bytes come: the Work is gone."""
    if scope.execute(_WORK_TITLE_SQL, {"work_id": work_id}).fetchone() is None:
        raise items.Refused(items.WORK_NOT_FOUND)


def put_beside(scope: LibraryScope, storage: StorageBackend, item_id: str, work_id: str, asset_id: str) -> dict[str, Any]:
    """Put the file of a ``ready`` item beside the main file of a Work; the item, imported."""
    from backend.domain.works import commands, more_files

    items.lock_for_status(scope, item_id)
    row = dict(scope.execute(_ITEM_SQL, {"item_id": item_id}).fetchone() or {})
    refused = more_files.add(scope, work_id, asset_id, _file_of(row), storage)
    if refused is not None:
        raise items.Refused(items.WORK_NOT_FOUND if refused == commands.WORK_NOT_FOUND else refused)
    _done(scope, item_id, work_id, None)
    done = items.item(scope, item_id)
    assert done is not None
    return done


def _create_people(scope: LibraryScope, people: Sequence[NewPerson],
                   person_ids: Sequence[str]) -> list[tuple[int, roles.InitialRole]]:
    """Create the form's new People; their credits with the place of each."""
    from backend.domain.people import persons, role_rules, roles

    placed: list[tuple[int, roles.InitialRole]] = []
    for new, person_id in zip(people, person_ids, strict=True):
        persons.create_person(scope, person_id, persons.canonical_fields(
            {"first_name": new.first_name, "last_name": new.last_name}))
        for credit in new.credits:
            role_rules.validate_role_type(credit.role_type)
            role_rules.validate_credit_name(credit.credit_name)
            placed.append((credit.position, roles.InitialRole(person_id, credit.role_type, 0, credit.credit_name)))
    return sorted(placed, key=lambda one: one[0])


def import_item(scope: LibraryScope, storage: StorageBackend, item_id: str, ids: NewIds,
                chosen: Chosen = Chosen()) -> Imported:
    """Import the item, or answer for an import already done (§11.5 steps 1-5).

    A chosen Folder files the Work, and refuses with ``FOLDER_NOT_FOUND``
    when it is gone; without one, the draft's target is used. A chosen
    Person whose staged role is gone refuses with ``PERSON_NOT_FOUND``, a
    chosen Tag whose staged link is gone with ``TAG_NOT_FOUND``. The
    chosen new People are created with the Work, or not at all. A
    chosen revision refuses ``REVISION_CONFLICT`` when the draft changed
    since, and for an item that another import (with other choices, or the
    queue's) made.

    A chosen Work takes the item's file instead of a new Work: only its bytes
    are used, and the draft is dropped. Refused with ``WORK_NOT_FOUND``, with
    ``WORK_HAS_FILE`` when it has a file or a video, and with
    ``PROCESSING_ITEM_IMPORTED`` for an item that went to another Work.

    Further items are the next pages of a source of pictures: all of them
    are imported as the one Work, or none.

    Only a PDF can be the PDF of an outside source: ``PROCESSING_NOT_A_PDF``.

    Lock order: the item ``FOR UPDATE``, the items of further pages by id, the target Folder ``FOR KEY SHARE``
    (or "Uncategorized"), then the Work create's, the roles', the Tag links'
    and the filing's own orders. Refused with ``NOT_FOUND``,
    ``PROCESSING_ITEM_DELETED``, or ``IMPORTED_WORK_DELETED`` for an
    imported marker whose Work is gone.
    """
    from backend.domain.organization import folders, links
    from backend.domain.people import roles
    from backend.domain.works import commands

    locked = items.lock_for_status(scope, item_id)
    if locked is None:
        raise items.Refused(items.NOT_FOUND)
    imported = locked["status"] == items.IMPORTED
    if imported and locked["imported_work_id"] is None:
        raise items.Refused(items.WORK_DELETED, items.item(scope, item_id))
    if locked["status"] == items.DELETED:
        raise items.Refused(items.ITEM_DELETED, items.item(scope, item_id))
    # The import itself advanced the revision once.
    if chosen.revision is not None and locked["revision"] != chosen.revision + imported:
        raise items.Refused(items.REVISION_CONFLICT, items.item(scope, item_id))
    if imported:
        # Another import of the same revision (the queue's, or another form's) is not this form's.
        if chosen.revision is not None and locked["imported_choice"] != chosen.digest():
            raise items.Refused(items.REVISION_CONFLICT, items.item(scope, item_id))
        work_id = str(locked["imported_work_id"])
        if chosen.work_id not in (None, work_id):
            raise items.Refused(items.ITEM_IMPORTED, items.item(scope, item_id))
        _same_pages(scope, item_id, work_id, chosen.page_items)
        (work,) = scope.execute(_WORK_TITLE_SQL, {"work_id": work_id})
        return Imported(item_id, work_id, str(work["title"]), False)
    row = scope.execute(_ITEM_SQL, {"item_id": item_id}).fetchone()
    draft = scope.execute(_DRAFT_SQL, {"item_id": item_id}).fetchone()
    if row is None or draft is None:  # pragma: no cover - a ready item has both, under the lock
        raise RuntimeError("a ready item has no draft")
    further = _further_pages(scope, item_id, dict(row), chosen.page_items)
    if chosen.saved_from is not None and row["media_format"] is not None:
        raise items.Refused(uploads.NOT_A_PDF, items.item(scope, item_id))
    if row["saved_from"] is None and chosen.saved_from is not None:
        row = {**row, "saved_from": asdict(chosen.saved_from)}
    if chosen.work_id is not None:
        given = _give_to_work(scope, storage, item_id, ids, dict(row), chosen.work_id, chosen.digest())
        _add_pages(scope, storage, chosen.work_id, ids, further)
        return given
    folder_id = chosen.folder_id
    if folder_id and not folders.share(scope, folder_id):
        raise items.Refused(items.FOLDER_NOT_FOUND, items.item(scope, item_id))
    target = draft["target_folder_id"] if folder_id is None else folder_id
    # Without a chosen Folder, one deleted since the draft named it leaves the Work in "Uncategorized".
    filed = target if target and (folder_id or folders.share(scope, target)) else folders.ensure_uncategorized(
        scope, ids.folder_id)
    staged = scope.execute(_ROLES_SQL, {"item_id": item_id}).fetchall()
    staged_tags = scope.execute(_TAGS_SQL, {"item_id": item_id}).fetchall()
    # Deleting a Person or Tag deletes what is staged for it, without a new draft revision.
    if not set(chosen.person_ids) <= {str(role["person_id"]) for role in staged}:
        raise items.Refused(items.PERSON_NOT_FOUND, items.item(scope, item_id))
    if not set(chosen.tag_ids) <= {str(tag["tag_id"]) for tag in staged_tags}:
        raise items.Refused(items.TAG_NOT_FOUND, items.item(scope, item_id))
    new = _new_work(ids, dict(row), dict(draft))
    work_id = commands.create_work(scope, new, objects=storage)
    if work_id is None:  # pragma: no cover - only an ``if_absent`` create returns None
        raise RuntimeError("the Work create returned no id")
    credits = [roles.InitialRole(str(role["person_id"]), str(role["role_type"]), int(role["order_index"]),
                                 str(role["credit_name"])) for role in staged]
    if chosen.new_people:
        for position, credit in _create_people(scope, chosen.new_people, ids.person_ids):
            credits.insert(position, credit)
        credits = [replace(credit, order_index=index) for index, credit in enumerate(credits)]
    roles.insert_initial_roles(scope, work_id, credits, skip_invalid=True)
    for tag in staged_tags:
        links.edit(scope, links.WORK, work_id, str(tag["tag_id"]), True)
    folders.file_new_work(scope, work_id, filed)
    _done(scope, item_id, work_id, chosen.digest())
    _add_pages(scope, storage, work_id, ids, further)
    return Imported(item_id, work_id, new.title, True)


def imported_from(scope: LibraryScope, work_id: str) -> tuple[str, ...]:
    """The items imported as ``work_id``."""
    return tuple(str(row["id"]) for row in scope.execute(_IMPORTED_FROM_SQL, {"work_id": work_id}))


def repoint(scope: LibraryScope, source: str, target: str) -> None:
    """The items imported as ``source`` name ``target``, which ``source`` was merged into.

    No revision moves: an imported item takes no edit, and a replayed import
    answers with the Work it names.
    """
    scope.execute(_REPOINT_SQL, {"source": source, "target": target})
