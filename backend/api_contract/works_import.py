"""Metadata intake wire shapes: BibTeX and RIS import and DOI and ISBN lookup (#1597).

``/api/works/import-preview``, ``/api/works/import`` and ``/api/works/lookup``.
Shape and JSON types only. ``backend.domain.works.bib_import`` and
``backend.domain.works.lookup`` refuse a malformed body, an unknown format or
identifier, a file too large and an entry that cannot be imported with their
own message and ``code``.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

_FORBID = ConfigDict(extra="forbid")
_IGNORE = ConfigDict(extra="ignore")

ImportFormat = Literal["bibtex", "ris"]


class ImportPreviewRequest(BaseModel):
    """The file to read: its format and its whole text."""

    model_config = _IGNORE

    format: ImportFormat
    text: str = Field(description="The file's text, at most 5 MiB of characters and 500 entries.")


class ImportedFields(BaseModel):
    """The new Work's fields; a field the entry has no value for is left out."""

    model_config = _FORBID

    title: str
    doc_type: str
    author_text: Optional[str] = Field(None, description="Authors, ``;``-separated.")
    year: Optional[str] = None
    published_date: Optional[str] = None
    publisher: Optional[str] = None
    location: Optional[str] = Field(None, description="Places, ``;``-separated.")
    edition: Optional[str] = None
    journal: Optional[str] = None
    volume: Optional[str] = None
    issue: Optional[str] = None
    pages: Optional[str] = None
    isbn: Optional[str] = None
    doi: Optional[str] = None
    source_url: Optional[str] = None
    urldate: Optional[str] = None
    abstract: Optional[str] = None


class ImportDuplicateWork(BaseModel):
    """The Work of this Library an entry matches."""

    model_config = _FORBID

    work_id: str
    title: str
    identifier: Literal["doi", "isbn"]


class ImportProbableWork(BaseModel):
    """The Work of this Library with an entry's title, year and first author."""

    model_config = _FORBID

    work_id: str
    title: str


class ImportTag(BaseModel):
    """The Tag a keyword becomes: one with the same words, or a new one (``tag_id`` null)."""

    model_config = _FORBID

    keyword: str
    name: str
    tag_id: Optional[str]
    similar: Optional[str] = Field(description="For a new Tag, a name that is only a few letters apart.")


class ImportAuthor(BaseModel):
    """An author as People knows them. Only a ``known`` one can be linked."""

    model_config = _FORBID

    name: str
    standing: Literal["known", "several", "similar", "new"]
    person_id: Optional[str]
    person: Optional[str] = Field(description="The known person's name, or the first similar one.")


class ImportEntry(BaseModel):
    model_config = _FORBID

    number: int = Field(description="The entry's place in the file, from 1.")
    line: int = Field(description="The line the entry starts on.")
    key: str = Field(description="The citation key (BibTeX) or ID (RIS); empty when none.")
    entry_type: str = Field(description="The entry type as the file writes it.")
    fields: ImportedFields
    skipped: list[str] = Field(description="The file's fields PRKS does not import.")
    keyword_fields: list[str] = Field(description="The skipped fields that ``tags`` holds whole.")
    tags: list[ImportTag] = Field(description="The Tags that ``keywords_as_tags`` gives the Work.")
    authors: list[ImportAuthor] = Field(description="What ``link_authors`` does with each author.")
    unknown_codes: list[str] = Field(description="The LaTeX commands PRKS does not know, kept in the fields as written.")
    duplicate: Optional[ImportDuplicateWork] = Field(description="A Work with the same DOI or ISBN.")
    duplicate_of_entry: Optional[int] = Field(description="An earlier entry with the same DOI or ISBN.")
    probable: Optional[ImportProbableWork] = Field(
        description="A Work that is probably this entry. The entry can still be imported.")
    probable_of_entry: Optional[int] = Field(
        description="An earlier entry that is probably the same. The entry can still be imported.")


class ImportEntryError(BaseModel):
    """An entry that cannot be imported, or text outside any entry (``number`` null)."""

    model_config = _FORBID

    number: Optional[int]
    line: int
    key: str
    message: str


class ImportPreview(BaseModel):
    model_config = _FORBID

    format: ImportFormat
    entries: list[ImportEntry]
    errors: list[ImportEntryError]


class ImportRequest(ImportPreviewRequest):
    """The previewed file again, with the entry numbers to create."""

    entries: list[int] = Field(..., min_length=1)
    folder_id: str = Field("", description="The Folder of the new Works; empty for Uncategorized.")
    new_folder: str = Field("", description="The title of a new Folder for them, in place of ``folder_id``.")
    keywords_as_tags: bool = False
    link_authors: bool = Field(False, description="Link authors who are exactly one Person. Creates nobody.")


class ImportCreated(BaseModel):
    model_config = _FORBID

    number: int
    work_id: str


class ImportFolder(BaseModel):
    model_config = _FORBID

    id: str
    title: str


class ImportResult(BaseModel):
    model_config = _FORBID

    created: list[ImportCreated] = Field(description="The new Works, in entry order.")
    folder: ImportFolder


class ImportDuplicateEntry(BaseModel):
    """A chosen entry that matches a Work (``work_id``) or another chosen entry (``entry``)."""

    model_config = _FORBID

    number: int
    work_id: Optional[str] = None
    entry: Optional[int] = None


class ImportConflictRefusal(BaseModel):
    """``409``: nothing was created."""

    model_config = _FORBID

    error: str
    code: Literal["IMPORT_DUPLICATE"]
    duplicates: list[ImportDuplicateEntry]


class LookupRequest(BaseModel):
    """One identifier to look up: a DOI at Crossref or an ISBN at Open Library."""

    model_config = _IGNORE

    kind: Literal["doi", "isbn"]
    value: str


class LookupService(BaseModel):
    model_config = _FORBID

    name: str = Field(description="The service the lookup asked: Crossref or Open Library.")
    host: str


class LookupResult(BaseModel):
    """The service's record as Work fields, without the identifier looked up. Nothing was saved."""

    model_config = _FORBID

    kind: Literal["doi", "isbn"]
    service: LookupService
    fields: ImportedFields
