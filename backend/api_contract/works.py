"""Works wire shapes: ``/api/works``, ``/api/recent``, ``/api/recently-added``, ``/api/search`` (#1431).

Shape and JSON types only. The Work rows are the projections of
``backend/domain/works/projection.py``; statuses, document types, lengths and
the bulk limits stay in ``backend/domain/works``, which refuses them with a
``400`` and its own message.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.boundary import omittable
from backend.api_contract.reading_places import ReadingPlace
from backend.api_contract.more_files import MoreFiles
from backend.api_contract.pictures import PicturePage, PicturesFrom, PictureTours
from backend.api_contract.recordings import Recording
from backend.domain.works.rules import PRKS_BULK_WORK_MAX

_FORBID = ConfigDict(extra="forbid")
# A request names the fields it changes; the routes ignore keys they do not know.
_IGNORE = ConfigDict(extra="ignore")


class LinkedPerson(BaseModel):
    """One credit of the Work's primary Manifestation, in role order."""

    model_config = _FORBID

    person_id: str
    role_type: str
    order_index: int
    canonical_name: str = Field(description="The Person's first and last name.")
    credit_name: str = Field(description="The name as credited on this Work; empty when none.")
    display_name: str = Field(description="The credit name, else the canonical name.")
    first_name: str = Field(description="The Person's first name; empty when none.")
    last_name: str = Field(description="The Person's last name: what a list by author sorts first.")


class _WorkCard(BaseModel):
    """The fields every Work row carries: the browse columns and the people columns."""

    model_config = _FORBID

    id: str
    title: str
    status: str
    doc_type: Optional[str]
    file_path: str = Field(description="``/api/assets/<id>/content?v=<version>`` for a managed PDF, else empty.")
    source_kind: Optional[Literal["pdf", "video", "video_file", "audio", "pictures", "ebook", "text"]]
    source_url: Optional[str]
    thumb_url: Optional[str]
    thumb_page: Optional[int]
    author_text: Optional[str]
    year: Optional[str]
    published_date: Optional[str]
    provider: Optional[str]
    provider_id: Optional[str]
    copy_kind: Literal["", "paper"] = Field(description="``paper``: there is a copy on paper.")
    primary_manifestation_id: str
    primary_asset_id: Optional[str]
    manifestation_count: int
    asset_count: int
    more_file_count: int = Field(description="How many files the Work has beside its main file.")
    duration_ms: Optional[int] = Field(description="How long the sound file or stored video is. Null when it is not measured.")
    picture_count: Optional[int] = Field(description="How many pictures a source of pictures has, else null.")
    created_at: str
    last_opened_at: Optional[str]
    primary_author: Optional[str]
    primary_editor: Optional[str]
    linked_authors: Optional[str] = Field(description="The Authors' display names, comma separated.")
    linked_people: list[LinkedPerson]
    file_size_bytes: Optional[int] = Field(description=(
        "The managed PDF's recorded size (its Asset's ``byte_size``), read from the database, "
        "not the disk; null without one."))


class WorkBrowseRow(_WorkCard):
    """``GET /api/works?projection=browse``: the compact card row."""

    abstract_excerpt: str = Field(description="The abstract's first 100 code points.")
    publisher: Optional[str]


class RecentWork(_WorkCard):
    """``GET /api/recent``: a card row."""


class RecentlyAddedWork(_WorkCard):
    """``GET /api/recently-added``: a card row with its publisher and Folder."""

    publisher: Optional[str]
    folder_id: Optional[str]


class WorkSummary(_WorkCard):
    """``GET /api/works``: the whole summary row. ``GET /api/search`` adds ``matches``."""

    abstract: Optional[str]
    source_mime: Optional[str]
    urldate: Optional[str]
    publisher: Optional[str]
    location: Optional[str]
    edition: Optional[str]
    journal: Optional[str]
    volume: Optional[str]
    issue: Optional[str]
    pages: Optional[str]
    isbn: Optional[str]
    doi: Optional[str]
    updated_at: str
    folder_id: Optional[str] = Field(
        default=None, description="Left out of a Tag filter's rows (``GET /api/search?tag=``).")


class SearchMatch(BaseModel):
    """A field that holds a word of the query."""

    field: Literal["journal", "tag", "subtitle", "publisher", "location", "year", "doi", "isbn", "abstract", "summary",
                   "notes", "pdf", "transcript", "transcription", "book", "text", "copy_place", "archive", "place", "region"]
    text: Optional[str] = Field(description="The value of the field; null for ``abstract``, ``summary``, ``notes``, ``pdf``, ``transcript``, ``transcription``, ``book`` and ``text``.")
    alias: Optional[str] = Field(description="The aliases that hold a word, for a ``tag`` whose name does not hold it.")
    region_id: Optional[str] = Field(None, description="The region with the words, for a ``place`` or a ``region``.")


class SearchResult(WorkSummary):
    """``GET /api/search``: a Work summary and where the search found it."""

    matches: list[SearchMatch] = Field(
        description="The fields that hold a word of ``q``, besides the title and the credits. Empty when there is none.")


WorkCatalog = Union[list[WorkSummary], list[WorkBrowseRow]]


class WorkTag(BaseModel):
    model_config = _FORBID

    id: str
    name: str
    color: Optional[str]
    created_at: str


class WorkRole(BaseModel):
    """A credit on the Work's primary Manifestation: the Person's row and the role."""

    model_config = _FORBID

    id: str
    first_name: Optional[str]
    last_name: Optional[str]
    aliases: Optional[str]
    about: Optional[str]
    birth_date: Optional[str]
    death_date: Optional[str]
    image_url: Optional[str]
    link_wikipedia: Optional[str]
    link_stanford_encyclopedia: Optional[str]
    link_iep: Optional[str]
    links_other: Optional[str]
    portrait: Optional[str] = Field(description="The version of the portrait PRKS holds; null for none.")
    created_at: str
    updated_at: str
    role_type: str
    order_index: int
    credit_name: Optional[str]
    manifestation_id: Optional[str]


class ConceptRef(BaseModel):
    model_config = _FORBID

    id: str
    name: str
    aliases: list[str]


class ArgumentRef(BaseModel):
    model_config = _FORBID

    id: str
    name: str


class ResearchRefs(BaseModel):
    """The Concepts and Arguments the Research Note links to."""

    model_config = _FORBID

    concepts: list[ConceptRef]
    arguments: list[ArgumentRef]
    pending: bool = omittable("True while the research index has not caught up with the note; "
                              "left out when the index could not be read.")


class WorkByteLimitedRevisions(BaseModel):
    """The revisions of the fields whose values only the Work detail carries."""

    model_config = _FORBID

    abstract: int
    author_text: int
    my_summary: int
    source_url: int
    title: int


class BookFile(BaseModel):
    """The e-book, Markdown or text file of a Work. The browser reads it; the server reads its text for Search."""

    model_config = ConfigDict(extra="forbid")

    url: str = Field(description="Where its bytes are, with `Range` support. It changes with the bytes.")
    format: Literal["epub", "txt", "md"]
    byte_size: int


class WorkDetail(BaseModel):
    """``GET /api/works/:id``: the Work with its notes, credits, Tags and annotations."""

    model_config = _FORBID

    id: str
    title: str
    status: str
    abstract: Optional[str]
    my_summary: str = Field(description="The user's own words about the file; empty when none.")
    text_content: str = Field(description="The Research Note (Markdown); empty when none.")
    html_content: str = omittable("The Research Note with its wiki links resolved; left out when empty.")
    private_notes: Optional[str]
    file_path: str
    file_size_bytes: Optional[int]
    pdf_without_text: bool = Field(description=(
        "True when PRKS read the managed PDF and found no text, as in a scan; false until it was read."))
    source_kind: Optional[Literal["pdf", "video", "video_file", "audio", "pictures", "ebook", "text"]]
    source_url: Optional[str]
    source_mime: Optional[str]
    thumb_url: Optional[str]
    thumb_page: Optional[int]
    provider: Optional[str]
    provider_id: Optional[str]
    urldate: Optional[str]
    author_text: Optional[str]
    doc_type: Optional[str]
    year: Optional[str]
    published_date: Optional[str]
    publisher: Optional[str]
    location: Optional[str]
    edition: Optional[str]
    journal: Optional[str]
    volume: Optional[str]
    issue: Optional[str]
    pages: Optional[str]
    isbn: Optional[str]
    doi: Optional[str]
    hide_pdf_link_annotations: Literal[0, 1]
    citation_style: str = Field(description="The Work's citation style id; empty for the Library's.")
    copy_kind: Literal["", "paper"] = Field(description="`paper`: there is a copy on paper.")
    copy_place: str = Field(description="Where the paper copy is; empty when not said.")
    borrowed_until: str = Field(description="`YYYY-MM-DD`, or empty.")
    quote_permission: str = Field(description="What the people recorded allow; empty when not said.")
    archive_name: Optional[str] = Field(description="The archive that has the original.")
    archive_collection: Optional[str]
    archive_box: Optional[str]
    archive_folder: Optional[str]
    canonical_annotation_set_revision: int
    materialized_pdf_annotation_revision: int
    last_opened_at: Optional[str]
    created_at: str
    updated_at: str
    primary_manifestation_id: str
    primary_asset_id: Optional[str]
    manifestation_count: int
    asset_count: int
    more_file_count: int = Field(description="How many files the Work has beside its main file.")
    duration_ms: Optional[int] = Field(description="How long the sound file or stored video is. Null when it is not measured.")
    picture_count: Optional[int] = Field(description="How many pictures a source of pictures has, else null.")
    reading_place: Optional[ReadingPlace] = Field(
        description="Where the signed-in user stopped in the PDF, recording, pictures or e-book. Null when they opened no page yet, or without a stored file.")
    recording: Optional[Recording] = Field(description="The sound file or video of the Work, or null.")
    more_files: MoreFiles
    book: Optional[BookFile] = Field(description="The e-book of the Work, or null.")
    pictures: Optional[list[PicturePage]] = Field(description="The pages of a source of pictures in their order, or null.")
    pictures_from: Optional[PicturesFrom] = Field(description="The library that the pictures came from, or null.")
    picture_tours: Optional[PictureTours] = Field(description="The tours through a source of pictures, or null.")
    folder_id: Optional[str]
    folder_title: Optional[str]
    playlist_id: Optional[str]
    playlist_title: Optional[str]
    roles: list[WorkRole]
    tags: list[WorkTag]
    annotations: str = Field(description="The Work's annotations as a JSON array, in text.")
    arguments: list[Any] = Field(description="Always empty: the linked Arguments are in research_refs.")
    research_refs: ResearchRefs
    field_revisions: WorkByteLimitedRevisions = Field(
        description="Each byte-limited field's revision, read with the values above.")
    research_note_revision: int = Field(description="The revision of text_content, read with it.")
    private_note_revision: int = Field(description="The revision of private_notes, read with it.")
    merged_from: str = omittable("The id asked for, when it was merged into this Work; left out otherwise.")


class MetadataFieldValue(BaseModel):
    """A small field: its revision and its current value."""

    model_config = _FORBID

    revision: int
    value: str = Field(description="The sync wire form: always text, empty when unset.")


class WorkMetadataFields(BaseModel):
    """Every synchronized field but the byte-limited ones, which the Work detail carries."""

    model_config = _FORBID

    borrowed_until: MetadataFieldValue
    citation_style: MetadataFieldValue
    copy_kind: MetadataFieldValue
    copy_place: MetadataFieldValue
    doc_type: MetadataFieldValue
    doi: MetadataFieldValue
    edition: MetadataFieldValue
    isbn: MetadataFieldValue
    issue: MetadataFieldValue
    journal: MetadataFieldValue
    location: MetadataFieldValue
    pages: MetadataFieldValue
    published_date: MetadataFieldValue
    publisher: MetadataFieldValue
    quote_permission: MetadataFieldValue
    archive_name: MetadataFieldValue
    archive_collection: MetadataFieldValue
    archive_box: MetadataFieldValue
    archive_folder: MetadataFieldValue
    status: MetadataFieldValue
    thumb_page: MetadataFieldValue
    volume: MetadataFieldValue
    year: MetadataFieldValue


class WorkMetadataState(BaseModel):
    """``GET /api/works/:id/metadata-state``: each small synchronized field's value and revision."""

    model_config = _FORBID

    work_id: str
    fields: WorkMetadataFields


class WorkSourceState(BaseModel):
    """``GET /api/works/:id/source-state``: the stored source and its revision, from one read."""

    model_config = _FORBID

    work_id: str
    revision: int
    source_kind: Literal["pdf", "video", "video_file", "audio", "pictures", "ebook", "text", ""] = Field(description="Empty: the Work has no Asset.")
    provider: str = Field(description="Empty unless a video.")
    provider_id: str = Field(description="Empty unless a video.")
    source_url: str = Field(description="Empty when unset.")
    thumb_url: Optional[str] = Field(description="Null when the Work has no Asset.")
    urldate: Optional[str]


class WorkNotesState(BaseModel):
    """``GET /api/works/:id/notes-state``: the two notes' revisions (the bodies are on the Work)."""

    model_config = _FORBID

    work_id: str
    research_note_revision: int
    private_note_revision: int


class InitialRole(BaseModel):
    """A credit the new Work is born with; one without a known role type is skipped."""

    model_config = _IGNORE

    person_id: str
    role_type: str = omittable()
    credit_name: Optional[str] = omittable()


class WorkCreateRequest(BaseModel):
    """``POST /api/works``: an upload, an existing managed PDF, a video URL or no file.

    Every field may be left out; an empty title or author of a video is
    filled from its oEmbed answer.
    """

    model_config = _IGNORE

    title: str = omittable()
    status: str = omittable()
    abstract: str = omittable()
    text_content: str = omittable()
    private_notes: Optional[str] = omittable()
    author_text: str = omittable()
    doc_type: str = omittable()
    year: str = omittable()
    published_date: Optional[str] = omittable("Null: none.")
    publisher: str = omittable()
    location: str = omittable()
    edition: str = omittable()
    journal: str = omittable()
    volume: str = omittable()
    issue: str = omittable()
    pages: str = omittable()
    isbn: str = omittable()
    doi: str = omittable()
    file_path: str = omittable("A managed PDF (its ``/api/assets/<id>/content?v=<version>`` URL) the new Work adopts.")
    source_kind: str = omittable("``pdf`` or ``video``; inferred when left out.")
    source_url: str = omittable("The address of a video on a site PRKS knows for a video Work, else the citation URL.")
    source_mime: str = omittable()
    provider: str = omittable()
    provider_id: str = omittable()
    thumb_url: str = omittable()
    thumb_page: Optional[Union[int, str]] = omittable("Not a positive integer: no preferred page.")
    urldate: str = omittable()
    folder_id: Optional[str] = Field(default=None, description="Left out or null: Uncategorized.")
    playlist_id: str = omittable("A Playlist to add the Work to in the same transaction; a deleted Playlist is skipped.")
    roles: list[InitialRole] = omittable()


class WorkCreated(BaseModel):
    model_config = _FORBID

    id: str


class WorkPatch(BaseModel):
    """``PATCH /api/works/:id``: the fields sent change; the others are kept.

    ``file_path`` may only echo the stored path (another one is ``501``); the
    source identity fields are refused (``400``): they change through
    ``SET_WORK_SOURCE``.
    """

    model_config = _IGNORE

    title: str = omittable()
    status: str = omittable()
    abstract: Optional[str] = omittable()
    my_summary: Optional[str] = omittable("The user's own words about the file: at most 64 KiB.")
    text_content: str = omittable("The Research Note (Markdown).")
    private_notes: Optional[str] = omittable()
    author_text: Optional[str] = omittable()
    doc_type: Optional[str] = omittable()
    year: Optional[Union[str, float]] = omittable("A number is stored as its text.")
    published_date: Optional[str] = omittable()
    publisher: Optional[str] = omittable()
    location: Optional[str] = omittable()
    edition: Optional[str] = omittable()
    journal: Optional[str] = omittable()
    volume: Optional[str] = omittable()
    issue: Optional[str] = omittable()
    pages: Optional[str] = omittable()
    isbn: Optional[str] = omittable()
    doi: Optional[str] = omittable()
    urldate: Optional[str] = omittable()
    thumb_page: Optional[Union[int, str]] = omittable()
    source_url: Optional[str] = omittable("Up to 64 KiB. Refused (400) on a video Work: its URL is its "
                                          "source identity, set through SET_WORK_SOURCE.")
    source_mime: Optional[str] = omittable()
    hide_pdf_link_annotations: Union[bool, int, str] = omittable("true, 1 or \"1\"/\"true\"/\"yes\" hide them.")
    citation_style: str = omittable("A style id, or empty for the Library's.")
    copy_kind: str = omittable("`paper`, or empty: there is no copy on paper.")
    copy_place: str = omittable("Where the paper copy is: at most 200 characters.")
    borrowed_until: str = omittable("`YYYY-MM-DD`, or empty.")
    quote_permission: str = omittable("What the people recorded allow: at most 300 characters.")
    archive_name: Optional[str] = omittable("The archive that has the original: at most 200 characters.")
    archive_collection: Optional[str] = omittable("At most 200 characters.")
    archive_box: Optional[str] = omittable("At most 100 characters.")
    archive_folder: Optional[str] = omittable("At most 100 characters.")
    folder_id: Optional[str] = Field(default=None, description="Move to this Folder; null: Uncategorized.")
    file_path: Optional[str] = omittable("Only the stored path, echoed.")


class WorkStatus(BaseModel):
    """``{"status": ...}``: what the request did."""

    model_config = _FORBID

    status: Literal["updated", "deleted", "opened"]


class _BulkWorks(BaseModel):
    model_config = _IGNORE

    work_ids: list[str] = Field(min_length=1, max_length=PRKS_BULK_WORK_MAX, description=(
        f"1 to {PRKS_BULK_WORK_MAX} entries; the limit counts repeats, which then count once."))


class BulkSetStatus(_BulkWorks):
    action: Literal["set_status"]
    status: str = Field(description="The new status, one of the Work statuses.")


class BulkMoveFolder(_BulkWorks):
    action: Literal["move_folder"]
    folder_id: Optional[str] = Field(
        description="The Folder; null: Uncategorized. Required (null included); an empty string is refused.")


class BulkTags(_BulkWorks):
    action: Literal["add_tags", "remove_tags"]
    tag_ids: list[str] = Field(min_length=1, max_length=PRKS_BULK_WORK_MAX, description=(
        f"The Tags to add or remove: 1 to {PRKS_BULK_WORK_MAX} entries; the limit counts repeats."))


BulkWorkRequest = Annotated[Union[BulkSetStatus, BulkMoveFolder, BulkTags], Field(discriminator="action")]
"""``POST /api/works/bulk``: one action on up to ``PRKS_BULK_WORK_MAX`` (500) Works, all or nothing; ``action`` picks the fields."""


class BulkWorkChange(BaseModel):
    """One change a bulk action made; a client undoes it against ``revision``."""

    model_config = _FORBID

    work_id: str
    tag_id: str = omittable("``add_tags`` and ``remove_tags``: the Tag linked or unlinked.")
    previous: str = omittable(
        "``set_status`` and ``move_folder``: the status or Folder id before; an empty string is no Folder.")
    revision: int = Field(description="The revision of the changed value after this change.")


class BulkWorkResult(BaseModel):
    model_config = _FORBID

    status: Literal["updated"]
    action: str
    requested: int = Field(description="The distinct Works named.")
    updated: int = Field(description="Equal to ``requested``: every selected Work, changed or not.")
    changes: list[BulkWorkChange] = Field(description="Only what changed; a Work already in the wanted state is absent.")


class TextRebuildRequest(BaseModel):
    model_config = _IGNORE

    force: bool = omittable("Accepted; asks for nothing more (only what has no current row is re-extracted).")


class TextRebuildQueued(BaseModel):
    """``POST /api/works/reindex-pdf-text``: the rebuild is queued; the counters are zero."""

    model_config = _FORBID

    status: Literal["ok"]
    queued: bool = Field(description="False when a rebuild was already queued.")
    processed: int
    indexed: int
    updated: int
    unchanged: int
    empty: int
    truncated: int
    missing: int
    failed: int
    removed_orphans: int
    skipped: int
    fts_rebuilt: bool
    extractor_unavailable: bool


# -- merge ------------------------------------------------------------------------

WORK_FACTS_MAX = 50


class MergePlace(BaseModel):
    model_config = _FORBID

    id: str
    title: str


MergeChoiceName = Literal["folder", "playlist", "status", "author_text", "quote_permission", "paper", "note:research",
                          "note:private"]


class WorkMergePreviewRequest(BaseModel):
    model_config = _IGNORE

    target_work_id: str


class WorkMergeRequest(BaseModel):
    """``POST /api/works/:id/merge``: the plan the user confirmed, and an answer per decision."""

    model_config = _IGNORE

    target_work_id: str
    plan_token: str = Field(description="The preview's ``plan_token``.")
    choices: dict[str, Literal["source", "target", "both"]] = Field(
        default_factory=dict,
        description="One answer per name in the preview's ``choices``; ``both`` joins the two notes. "
                    "A frozen Version value's ``choice`` may also be answered: ``target`` lets the Version "
                    "inherit the target's value, ``source`` (the default) keeps its own.")


class WorkFacts(BaseModel):
    """What tells a Work apart from another one with the same title."""

    model_config = _FORBID

    id: str
    created_at: str
    folder: Optional[MergePlace]
    pages: Optional[int] = Field(description="Pages of its PDF; null without a PDF or before PRKS has read it.")
    note_words: int
    highlights: int = Field(description="Text marked in its PDFs: highlights, underlines and strikeouts.")
    other_marks: int
    tags: int


class WorkFactsRequest(BaseModel):
    model_config = _IGNORE

    work_ids: list[str] = Field(min_length=1, max_length=WORK_FACTS_MAX)


class WorkFactsList(BaseModel):
    model_config = _FORBID

    works: list[WorkFacts] = Field(description="In the order asked; a Work that is not in this Library is left out.")


class CopyPlaces(BaseModel):
    model_config = _FORBID

    places: list[str]


class ArchiveItemRequest(BaseModel):
    model_config = _IGNORE

    url: str = Field(description="The address of an item of archive.org.")


class ArchivePdf(BaseModel):
    model_config = _FORBID

    name: str = Field(description="The name inside the item, for ``POST /api/processing-items/from-archive``.")
    title: str
    size: int = Field(description="In bytes.")


class ArchiveRecording(BaseModel):
    model_config = _FORBID

    url: str = Field(description="The address of this one recording, for a video Work.")
    name: str
    title: str
    seconds: Optional[int]


class ArchiveItemResult(BaseModel):
    model_config = _FORBID

    identifier: str
    url: str = Field(description="The item's page.")
    medium: Literal["book", "video", "audio", "other"]
    fields: dict[str, str] = Field(description="Work fields the record fills, as a lookup answers them.")
    rights: str = Field(description="``public``, a Creative Commons licence such as ``CC BY 4.0``, the archive's own "
                                    "words, or empty when it says nothing.")
    lend_only: bool = Field(description="The archive only lends this book: there is no PDF to save.")
    pages: Optional[int]
    pdfs: list[ArchivePdf] = Field(description="The PDFs anyone may download.")
    recordings: list[ArchiveRecording]
    picture_url: str = Field(description="The picture's address, for ``thumb_url``.")
    picture: Optional[str] = Field(description="A small copy of the picture as a ``data:`` URL.")


class VideoDetailsRequest(BaseModel):
    model_config = _IGNORE

    url: str = Field(description="The address of a video on a site PRKS knows.")


class VideoDetailsResult(BaseModel):
    model_config = _FORBID

    title: str
    author: str = Field(description="The channel or the speaker.")
    seconds: Optional[int] = Field(description="The length, where the site gives it.")
    picture_url: str = Field(description="The picture's address, for ``thumb_url``, or empty.")
    picture: Optional[str] = Field(description="A small copy of the picture as a ``data:`` URL.")


class AlikeRequest(BaseModel):
    """The form so far. An empty field is not compared."""

    model_config = _IGNORE

    title: str = ""
    author: str = Field("", description="The first author.")
    year: str = ""
    doi: str = ""
    isbn: str = ""
    doc_type: str = ""
    volume: str = ""
    issue: str = ""
    processing_item_id: Optional[str] = Field(None, description="The uploaded PDF, to find a Work with the same bytes.")
    video_url: str = Field("", description="The address of a video, to find a Work with the same video.")


class AlikeWork(BaseModel):
    model_config = _FORBID

    id: str
    title: str
    author: str
    year: str
    folder: Optional[MergePlace]
    match: Literal["file", "same", "similar"] = Field(
        description="``file``: the same bytes. ``same``: the same DOI, ISBN or video, or the same title and first "
                    "author or year. ``similar``: a title a few letters away and the same first author or year.")


class AlikeResult(BaseModel):
    model_config = _FORBID

    works: list[AlikeWork] = Field(description="At most three, the surest match first.")


class MergeWorkRef(WorkFacts):
    title: str


class MergeFrozenValue(BaseModel):
    model_config = _FORBID

    manifestation_id: str
    field: Literal["title", "abstract"]
    value: str
    target_value: str
    choice: str = Field(description="Optional choice name; ``target`` lets the Version inherit ``target_value``.")


class MergeShownValue(BaseModel):
    model_config = _FORBID

    manifestation_id: str
    field: Literal["title", "abstract"]
    target_value: str


class MergeVersions(BaseModel):
    model_config = _FORBID

    moved: int
    files: int
    version_credits: int
    frozen: list[MergeFrozenValue] = Field(description="Inherited values each moved Version keeps as its own.")
    shows_target: list[MergeShownValue] = Field(description="Empty inherited values: the Version shows the target's.")


class MergeNamed(BaseModel):
    model_config = _FORBID

    id: str
    name: str


class MergeTags(BaseModel):
    model_config = _FORBID

    added: list[MergeNamed]
    collapsed: list[MergeNamed]


class MergeRole(BaseModel):
    model_config = _FORBID

    person_id: str
    name: str
    role_type: str


class MergeRoleCollision(MergeRole):
    source_credit: Optional[str]
    target_credit: Optional[str]


class MergeRoles(BaseModel):
    model_config = _FORBID

    moved: list[MergeRole]
    collapsed: list[MergeRole]
    collisions: list[MergeRoleCollision]


class MergeCollapsedCitation(BaseModel):
    model_config = _FORBID

    argument_id: str
    pages: str


class MergeCitations(BaseModel):
    model_config = _FORBID

    arguments: list[MergeNamed]
    collapsed: list[MergeCollapsedCitation]


class MergePlaces(BaseModel):
    model_config = _FORBID

    source: Optional[MergePlace]
    target: Optional[MergePlace]


class MergeNote(BaseModel):
    model_config = _FORBID

    chars: int
    excerpt: str = Field(description="The first 200 characters.")
    text: str = Field(description="The whole note, so the two can be compared before choosing.")


class MergeNotes(BaseModel):
    model_config = _FORBID

    source: MergeNote
    target: MergeNote


class MergeSides(BaseModel):
    model_config = _FORBID

    source: str
    target: str


class MergePaperCopy(BaseModel):
    model_config = _FORBID

    copy_place: str
    borrowed_until: str


class MergePaper(BaseModel):
    """The paper copy of each Work; null for a Work that has none."""

    model_config = _FORBID

    source: Optional[MergePaperCopy]
    target: Optional[MergePaperCopy]


class WorkMergePreview(BaseModel):
    """What merging the source into the target changes, as the user confirms it."""

    model_config = _FORBID

    source: MergeWorkRef
    target: MergeWorkRef
    plan_token: str
    choices: list[MergeChoiceName] = Field(description="The decisions the merge needs an answer for.")
    blocked: list[str] = Field(description="Why the merge cannot run yet; empty when it can.")
    versions: MergeVersions
    tags: MergeTags
    roles: MergeRoles
    citations: MergeCitations
    folder: MergePlaces
    playlist: MergePlaces
    notes: dict[Literal["research", "private"], MergeNotes]
    status: MergeSides
    author_text: MergeSides
    quote_permission: MergeSides
    paper: MergePaper
    declined_duplicates: int
    imported_items: int


class WorkMerged(BaseModel):
    model_config = _FORBID

    status: Literal["merged"]
    work_id: str
    target_work_id: str
    manifestations_moved: int


class WorkMergeRefusal(BaseModel):
    """A refused merge: its ``code`` and the pair."""

    model_config = ConfigDict(extra="allow")

    error: str
    code: str
    project_id: Optional[str] = Field(
        default=None, description="MERGE_LINK_NOTE_TOO_LONG: the Research Project with the notes to shorten.")
    link_ids: Optional[list[str]] = Field(
        default=None, description="MERGE_LINK_NOTE_TOO_LONG: the two links whose notes would join, merged away first.")


class PdfDetails(BaseModel):
    """What a copy of the Work's PDF would say about it; "" or [] for a detail that it does not write."""

    model_config = _FORBID

    title: str
    authors: list[str]
    abstract: str
    tags: list[str]
    date: str = Field(description="A year, a year and month, or a full date.")
    journal: str
    volume: str
    issue: str
    pages: str
    publisher: str
    doi: str
