"""Passages HTTP request/response DTOs (#50).

Shape and JSON types only. Text bounds, page bounds, geometry rules, capture
methods, source ownership and revisions are domain refusals
(``backend/domain/passages``).
"""
from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.boundary import omittable

CaptureMethod = Literal["pdf_text", "transcription", "reader_text"]
AssetState = Literal["active", "trashed"]
SourceState = Literal["current", "replaced"]


class PassageGeometryPage(BaseModel):
    """The rectangles marked on one page, in the file's page coordinates."""

    model_config = ConfigDict(extra="forbid")

    page_index: int = Field(..., ge=0)
    rects: list[list[float]] = Field(..., description="Each rectangle is `[x0, y0, x1, y1]`. The server stores "
                                                      "each coordinate rounded to three decimal places and "
                                                      "checks the corner order after rounding.")


class Passage(BaseModel):
    """A quotation anchored to one place in one file.

    The source fields (file, hash, pages, captured labels, text, geometry, capture method) stay as
    captured. `title` is edited. `annotation_id` and `corrects_passage_id` clear when the record they
    name is deleted. `work_id`, `manifestation_id`, `asset_state`, `source_state`, the current labels
    and `corrected_by` are read now.
    """

    model_config = ConfigDict(extra="forbid")

    id: str
    work_id: str = Field(..., description="The Work of the file, as it is now.")
    manifestation_id: str = Field(..., description="The Version of the file, as it is now.")
    asset_id: str = Field(..., description="The file the Passage was captured on. It never changes.")
    asset_state: AssetState
    source_sha256: Optional[str] = Field(
        ..., description="SHA-256 of the file's bytes as ingested, when PRKS recorded it at capture. "
                         "Null: the file is identified by `asset_id` only.")
    source_state: SourceState = Field(
        ..., description="`current`: the file holds the document the Passage was captured on. `replaced`: "
                         "another document replaced it; the pages and geometry no longer apply to the file.")
    page_index_start: int = Field(..., ge=0)
    page_index_end: int = Field(..., ge=0)
    page_label_start: str = Field(..., description="The label the first page showed at capture; empty for none.")
    page_label_end: str = Field(..., description="The label the last page showed at capture; empty for none.")
    current_page_label_start: str = Field(
        ..., description="The label the first page shows now; empty for none or for a replaced file.")
    current_page_label_end: str = Field(
        ..., description="The label the last page shows now; empty for none or for a replaced file.")
    quote: str
    prefix: str = Field(..., description="Text before the quote in the source.")
    suffix: str = Field(..., description="Text after the quote in the source.")
    geometry: list[PassageGeometryPage]
    capture_method: CaptureMethod = Field(
        ..., description="`pdf_text`: the PDF's text layer. `transcription`: typed by the researcher. "
                         "`reader_text`: the text of an e-book, as its reader shows it.")
    capture_detail: dict[str, Any]
    annotation_id: Optional[str] = Field(..., description="The annotation the Passage was made from, while it exists.")
    corrects_passage_id: Optional[str] = Field(
        ..., description="An earlier capture on the same file that this Passage corrects, while it exists.")
    corrected_by: list[str] = Field(..., description="The Passages that correct this one, oldest first.")
    title: str
    revision: int = Field(..., ge=0, description="Advanced by every change of `title`; an edit sends it back "
                                                 "as `base_revision`.")
    created_at: str
    updated_at: str


class AssetPages(BaseModel):
    """``GET /api/assets/{id}/pages``: what a capture on the file names and checks its pages against."""

    asset_id: str
    document_version: str = Field(..., description="Names the document the file holds now; a capture sends it "
                                                   "back as `base_document_version`.")
    source_sha256: str = Field(..., description="The `source_sha256` of a Passage captured on this document.")
    content_url: str = Field(..., description="Serves the bytes that hold this document now. A reader that shows "
                                              "other bytes MUST NOT capture with this `document_version`.")
    page_count: Optional[int] = Field(..., ge=1, description="Null for an e-book: its reader counts the sections.")
    page_labels: list[str] = Field(..., description="The label each page shows now, by page index. Empty when "
                                                     "the labels together are longer than 1,000,000 characters; "
                                                     "a capture still stores the labels of its pages.")


class PassageCreateRequest(BaseModel):
    """``POST /api/passages``. The Work, the Version, the source hash and the page labels come from the server."""

    model_config = ConfigDict(extra="ignore")

    asset_id: str
    base_document_version: str = Field(
        ..., description="The `document_version` of the file's page labels when the selection was made. A file "
                         "that holds another document now refuses the capture (`source_changed`).")
    page_index_start: int
    page_index_end: int
    quote: str
    geometry: list[PassageGeometryPage]
    capture_method: str = Field(..., description="`pdf_text`, `transcription` or `reader_text`.")
    capture_detail: dict[str, Any] = omittable("What the capture method records. `reader_text` has `start` and `end`, the characters in the "
                                                "section that `page_index_start` counts, `cfi`, `chapter`, and the printed pages "
                                                "`page_start` and `page_end`. The other methods have none.")
    prefix: str = omittable()
    suffix: str = omittable()
    title: str = omittable()
    annotation_id: Optional[str] = Field(default=None, description="An annotation of the same file.")
    corrects_passage_id: Optional[str] = Field(default=None, description="A Passage of the same file.")


class PassageUpdateRequest(BaseModel):
    """``PATCH /api/passages/{id}``: the title only."""

    model_config = ConfigDict(extra="ignore")

    base_revision: int = Field(..., ge=0)
    title: str = omittable()


class WorkPassageIds(BaseModel):
    """``GET /api/works/{id}/passage-ids``: what a delete of the Work removes, without reading its files."""

    model_config = ConfigDict(extra="forbid")

    ids: list[str]


class PassageDeleted(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: str = Field(..., pattern=r"^deleted$")
