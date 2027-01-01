"""Processing queue HTTP request/response DTOs (``docs/postgresql-architecture.md`` §11.5).

Shape and JSON types only. The queue is served by the PostgreSQL
(``PRKS_AUTH``) runtime alone; the rules live in
``backend/domain/processing``. An upload's body is the raw PDF, so it has no
model here: its metadata travels in headers (``backend/api/processing.py``).

The draft PATCH passes the JSON object to the domain, which keeps only the
draft fields it knows, stringifies and trims their values, and refuses an
unknown folder, person, tag, role type, or draft status. ``status`` is the
legacy spelling of ``status_draft``. The role and tag models keep the names
the retired path-based inbox gave them, so the published schema is unchanged.
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from backend.api_contract.pictures import PictureFormat
from backend.api_contract.recordings import MediaFormat
from backend.api_contract.sources import SourceItemRequest

ProcessingDraftStatus = Literal["Planned", "In Progress", "Completed", "Paused", "Not Started"]

# The domain stringifies and trims every non-null draft value it keeps,
# arrays and objects included.
DraftValue = str | int | float | bool | None | list[Any] | dict[str, Any]

# A role or tag entry that is not an object is skipped by the domain.
SkippedEntry = str | int | float | bool | None | list[Any]


class ProcessingFileRole(BaseModel):
    """A staged person role, in inbox order."""

    model_config = ConfigDict(extra="forbid")

    person_id: str
    person_name: str
    role_type: str
    order_index: int
    credit_name: str = Field(description="The name as credited on the Work; empty when none.")


class ProcessingFileTag(BaseModel):
    """A staged tag."""

    model_config = ConfigDict(extra="forbid")

    id: str
    name: str
    # Tag columns are nullable with defaults.
    color: str | None
    created_at: str | None


class ProcessingFileRoleInput(BaseModel):
    """A staged role as the endpoint accepts it.

    An item without a person or role type is skipped. A duplicate
    person/role pair keeps its first position.
    """

    model_config = ConfigDict(extra="ignore")

    person_id: DraftValue = None
    role_type: DraftValue = Field(
        default=None,
        description="A People role type (domain-checked).",
    )
    credit_name: str | None = Field(default=None, description="The name as credited; at most 500 UTF-8 bytes.")


class ProcessingFileTagInput(BaseModel):
    """A staged tag as the endpoint accepts it. ``tag_id`` is read when ``id`` is empty."""

    model_config = ConfigDict(extra="ignore")

    id: DraftValue = None
    tag_id: DraftValue = None


ProcessingItemStatus = Literal["ready", "imported", "deleted"]


class ProcessingItemDraft(BaseModel):
    """The Work a ``ready`` item will become, as the user drafts it."""

    model_config = ConfigDict(extra="forbid")

    title: str
    status_draft: ProcessingDraftStatus
    published_date: str
    abstract: str
    source_url: str
    author_text: str
    year: str
    publisher: str
    location: str
    edition: str
    journal: str
    volume: str
    issue: str
    pages: str
    isbn: str
    doi: str
    doc_type: str
    private_notes: str
    thumb_page: int | None
    # Empty when the import goes to "Uncategorized".
    target_folder_id: str
    roles: list[ProcessingFileRole]
    tags: list[ProcessingFileTag]


class ProcessingItemPdf(BaseModel):
    """What the PDF or e-book says about itself. Empty text and null stand for what it does not say."""

    model_config = ConfigDict(extra="forbid")

    state: Literal["read", "protected", "unreadable"]
    page_count: int | None
    title: str
    author_text: str = Field(description="The names, joined with `; `.")
    year: str
    doi: str
    first_line: str = Field(description="The first line of text on its first pages.")
    has_text: bool = Field(description="False: its first pages hold no text, as in a scan.")
    isbn: str
    publisher: str


class ProcessingItem(BaseModel):
    """One queue item: a ``ready`` item with its draft, or an ``imported`` or ``deleted`` marker."""

    model_config = ConfigDict(extra="forbid")

    id: str
    original_filename: str
    sha256: str
    byte_size: int
    media_format: MediaFormat | PictureFormat | Literal["epub", "txt", "md", "bin"] | None = Field(
        description="The format of a sound file, video, picture, e-book or text; null for a PDF. `bin`: another file, which went to a Work.")
    status: ProcessingItemStatus
    revision: int
    created_at: str
    updated_at: str
    imported_at: str | None
    # Null on an imported marker once its Work was deleted.
    imported_work_id: str | None
    deleted_at: str | None
    # Null on a marker, and until the server has read the PDF or e-book.
    pdf: ProcessingItemPdf | None
    # Null on a marker.
    draft: ProcessingItemDraft | None


class ProcessingItemPage(BaseModel):
    """GET /api/processing-items: one page of ``ready`` items, oldest upload first."""

    model_config = ConfigDict(extra="forbid")

    items: list[ProcessingItem]
    next_cursor: str | None = Field(description="Pass as `cursor` for the next page; null on the last.")


class DuplicateItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    original_filename: str


class DuplicateWork(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    title: str


class ProcessingDuplicates(BaseModel):
    """Other ``ready`` items and Works of this Library with the same bytes: a warning only.

    Each list names at most ten (items oldest first, Works by id); ``more_*``
    says whether there are more.
    """

    model_config = ConfigDict(extra="forbid")

    items: list[DuplicateItem] = Field(max_length=10)
    works: list[DuplicateWork] = Field(max_length=10)
    more_items: bool
    more_works: bool


class ProcessingItemUploaded(BaseModel):
    """POST /api/processing-items: the item (201 created, 200 for a used Idempotency-Key)."""

    model_config = ConfigDict(extra="forbid")

    item: ProcessingItem
    created: bool
    duplicates: ProcessingDuplicates


class ProcessingItemUpdateRequest(BaseModel):
    """PATCH /api/processing-items/{id}. ``revision`` is required; omit a field to leave it unchanged.

    Draft values are stringified and trimmed. ``thumb_page`` keeps a page
    number from 1 to 2147483647 and clears anything else. An empty
    ``target_folder_id`` clears it. ``roles`` and ``tags`` replace the
    drafted list; ``null`` leaves it unchanged.
    """

    model_config = ConfigDict(extra="ignore")

    revision: int = Field(ge=0, description="The item's revision the edit was made against.")
    title: DraftValue = None
    status_draft: DraftValue = Field(default=None, description="One of the draft statuses (domain-checked).")
    status: DraftValue = Field(default=None, description="Legacy alias of status_draft.")
    published_date: DraftValue = None
    abstract: DraftValue = None
    source_url: DraftValue = None
    author_text: DraftValue = None
    year: DraftValue = None
    publisher: DraftValue = None
    location: DraftValue = None
    edition: DraftValue = None
    journal: DraftValue = None
    volume: DraftValue = None
    issue: DraftValue = None
    pages: DraftValue = None
    isbn: DraftValue = None
    doi: DraftValue = None
    doc_type: DraftValue = None
    private_notes: DraftValue = None
    thumb_page: DraftValue = None
    target_folder_id: DraftValue = None
    roles: list[ProcessingFileRoleInput | SkippedEntry] | None = None
    tags: list[ProcessingFileTagInput | SkippedEntry] | None = None


class ProcessingItemImported(BaseModel):
    """POST /api/processing-items/{id}/import: the Work and its title (201 created, 200 for an import already done)."""

    model_config = ConfigDict(extra="forbid")

    item_id: str
    work_id: str
    title: str
    created: bool


class ProcessingSavedFrom(SourceItemRequest):
    version: str = Field(default="", max_length=100)
    rights: str = Field(default="", max_length=500, description="As the source stated them.")


class ProcessingNewCredit(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    position: int = Field(ge=0, description="Its place among all credits of the Work, those of the draft included.")
    role_type: str
    credit_name: str = Field(default="", description="The name as credited on the Work; empty when none.")


class ProcessingNewPerson(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    first_name: str = ""
    last_name: str = ""
    credits: list[ProcessingNewCredit] = Field(min_length=1, max_length=20)

    @model_validator(mode="after")
    def _named(self) -> ProcessingNewPerson:
        if not (self.first_name.strip() or self.last_name.strip()):
            raise ValueError("A new person needs a name.")
        return self


class ProcessingPageItem(BaseModel):
    """An item whose picture becomes a further page."""

    model_config = ConfigDict(extra="ignore", strict=True)

    id: str
    revision: int = Field(ge=0, description="The revision the caller knows; refused when the item was edited since.")


class ProcessingItemImportRequest(BaseModel):
    """POST /api/processing-items/{id}/import: what a form chose. The body may be left out."""

    model_config = ConfigDict(extra="ignore", strict=True)

    target_folder_id: str | None = Field(default=None, description=(
        "File the Work in this Folder (\"\": Uncategorized) instead of the draft's target; refused when the "
        "Folder is gone."))
    person_ids: list[str] = Field(default=[], description=(
        "People the draft's roles must still credit; refused when a Person was deleted."))
    tag_ids: list[str] = Field(default=[], description=(
        "Tags the draft must still link; refused when a Tag was deleted."))
    new_people: list[ProcessingNewPerson] = Field(default=[], max_length=200, description=(
        "People to create and credit in the transaction that creates the Work. A refused import creates none."))
    revision: int | None = Field(default=None, ge=0, description=(
        "The draft revision the caller wrote; refused when the draft changed since, also for an item imported "
        "from another revision."))
    page_items: list[ProcessingPageItem] = Field(default=[], max_length=1999, description=(
        "Items whose pictures follow the picture of this one as further pages, in this order. All of them are "
        "imported, or none."))
    work_id: str | None = Field(default=None, description=(
        "Give the file to this Work, which has none, instead of making a new Work. Its details stay and the draft "
        "is dropped. A Work that plays an item of an outside source takes a PDF of that item in place of the player."))
    saved_from: ProcessingSavedFrom | None = Field(default=None, description=(
        "Where the person got this PDF, for a source that lets no program take it. A PDF that PRKS downloaded keeps "
        "what PRKS wrote down."))


class ProcessingSourceRequest(SourceItemRequest):
    """POST /api/processing-items/from-source: one PDF of an item of an outside source."""

    file: str = Field(min_length=1, max_length=1000, description="The PDF's name inside the item.")


# The browser sends a longer list in parts of this size (tests/test_contract_parity.py compares its copy).
IMPORT_BATCH_MAX = 500


class ProcessingImportRequest(BaseModel):
    """POST /api/processing-items/import: the items to import, each in its own transaction, in order."""

    model_config = ConfigDict(extra="forbid")

    item_ids: list[str] = Field(min_length=1, max_length=IMPORT_BATCH_MAX)


class ProcessingImportResult(BaseModel):
    """One item's outcome: ``work_id`` and its ``title`` when it imported, else ``code`` (and ``item`` when there is one)."""

    model_config = ConfigDict(extra="forbid")

    item_id: str
    ok: bool
    work_id: str | None
    title: str | None
    created: bool
    code: str | None
    message: str | None
    item: ProcessingItem | None


class ProcessingImportResults(BaseModel):
    model_config = ConfigDict(extra="forbid")

    results: list[ProcessingImportResult]


class ProcessingItemRefusal(BaseModel):
    """Every refusal on these routes.

    The queue's own refusals and admission's authorization refusals carry
    ``code`` and ``message`` (and ``item``, as it now is, when there is
    one). Refusals decided before admission or the route (Host, Origin, the
    JSON body reader, an unavailable database) carry ``error`` alone.
    """

    model_config = ConfigDict(extra="forbid")

    error: str
    code: str | None = None
    message: str | None = None
    item: ProcessingItem | None = None
