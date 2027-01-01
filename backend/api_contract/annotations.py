"""PDF annotations and Work PDF bytes wire shapes (#1431).

Shape and JSON types only. The rows are the queries of
``backend/domain/annotations``; an annotation's normalization, the set
revisions and the materialization claim stay in that package and
``backend/pdf``, which refuse with their own ``{error, code}``.
"""

from __future__ import annotations

from typing import Any, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.boundary import omittable

_FORBID = ConfigDict(extra="forbid")
# A request names the fields it sends; the routes ignore keys they do not know.
_IGNORE = ConfigDict(extra="ignore")


class PdfAnnotation(BaseModel):
    """One stored annotation as the viewer creates it: the canonical columns and its geometry keys."""

    model_config = ConfigDict(extra="allow")

    id: str
    type: Union[str, int] = Field(description="The viewer's type: a PDF subtype number (9: highlight), or its name.")
    contents: str
    pageIndex: Optional[int]
    color: str
    updated_at: str = omittable("When it was last stored, ``YYYY-MM-DD HH:MM:SS`` UTC.")


class HighlightAuthor(BaseModel):
    """A credit of the Work: ``linked_people`` of a Work summary."""

    model_config = _IGNORE

    person_id: str
    role_type: str
    credit_name: str
    first_name: str
    last_name: str


class HighlightWork(BaseModel):
    """What a quote from the Work names it by."""

    model_config = _FORBID

    id: str
    title: str
    author_text: Optional[str]
    year: Optional[str]
    published_date: Optional[str]
    linked_people: list[HighlightAuthor]


class HighlightPassage(BaseModel):
    """What a Passage shows in a row of its own."""

    model_config = _FORBID

    title: str
    text: str
    page_index: int
    page_label: str
    chapter: Optional[str] = Field(description="As for a highlight.")
    text_state: Literal["read", "earlier"]


class Highlight(BaseModel):
    """One marked text of a file: a highlight, an underline, a squiggly line or a strikeout."""

    model_config = _FORBID

    id: str = Field(description="The annotation, or the Passage for the type ``passage``.")
    passage_id: str = Field(description="The newest Passage kept from it, only with ``passages=1``; empty when none.")
    passage: Optional[HighlightPassage] = Field(description=(
        "That Passage, for a browser whose unsent change takes the highlight away; null for the type ``passage``."))
    work_id: str
    type: str = Field(description="The PDF subtype number (9: highlight), its name, or ``passage``.")
    page_index: int
    page_label: str = Field(description="The label the page shows; empty when it has none or PRKS has not read it.")
    chapter: Optional[str] = Field(description="The chapter of a book, empty when it has no name; null for a page of a PDF.")
    color: str
    meaning: str = Field(description="The id of its meaning in the setting ``highlight_meanings``; empty when none.")
    comment: str
    text: str = Field(description="The marked text; empty when the PDF has no text there, as in a scan.")
    text_state: Literal["read", "unread", "failed", "earlier"] = Field(description=(
        "``unread``: the text at this place is not read yet. ``failed``: PRKS could not read the PDF there. ``earlier``: the text is that of a file that was "
        "replaced since."))
    revision: int = Field(description="The revision of the annotation that this row shows.")


class HighlightList(BaseModel):
    """``GET /api/highlights``."""

    model_config = _FORBID

    highlights: list[Highlight] = Field(description="By title of the Work, then in page order.")
    works: list[HighlightWork] = Field(description="The Works of these highlights.")
    total: int = Field(description="How many highlights match, before ``limit`` and ``offset``.")


class AnnotationLocation(BaseModel):
    model_config = _FORBID

    work_id: str
    page_index: Optional[int] = Field(description="The page, from 0; null when it is not known.")


class AnnotationLocations(BaseModel):
    """``GET /api/annotations/{id}``: where the annotations with one id are."""

    model_config = _FORBID

    locations: list[AnnotationLocation] = Field(
        description="Empty only when ``work_id`` names a merged Work and no Work has the annotation.")
    named_work_id: Optional[str] = Field(
        description="The Work that ``work_id`` names now: after a merge, the Work that was kept. "
                    "Null when the Library has no such Work, or none was named.")


class AnnotationRevision(BaseModel):
    model_config = _FORBID

    annotation_id: str
    revision: int


class AnnotationsState(BaseModel):
    """``GET /api/works/{id}/annotations-state``: each annotation's revision, tombstones included."""

    model_config = _FORBID

    work_id: str
    annotations: list[AnnotationRevision]
    known_absent: dict[str, int] = Field(
        description="Deleted annotation ids whose revision is kept: id -> revision.")


class AnnotationsSnapshot(AnnotationsState):
    """``GET /api/works/{id}/annotations-snapshot``: the annotations, their revisions and the set revisions."""

    items: list[PdfAnnotation]
    canonical_annotation_set_revision: int
    materialized_pdf_annotation_revision: int
    pdf_missing_annotation_ids: list[str] = Field(
        description="Annotations of the materialized set whose name the PDF bytes do not hold.")
    file_path: str = Field(description="``/api/assets/<id>/content?v=<version>``, empty without a managed PDF.")
    source_sha256: Optional[str] = Field(
        description="The document the annotations belong to: the bytes as uploaded. A replacement changes it; "
                    "a stored rendering does not.")


class Materialization(BaseModel):
    """``GET /api/works/{id}/pdf-materialization``: whether the PDF bytes hold the current set."""

    model_config = _FORBID

    work_id: str
    canonical_annotation_set_revision: int
    materialized_pdf_annotation_revision: int
    stale: bool
    pdf_missing_annotation_ids: list[str] = Field(
        description="Annotations of the materialized set whose name the PDF bytes do not hold.")
    code: Optional[Literal["ANNOTATION_MATERIALIZATION_STALE"]] = Field(description="Set when stale.")


class AnnotationList(BaseModel):
    """``GET /api/works/{id}/annotations``: the list as one JSON text (``[]`` for a missing Work)."""

    model_config = _FORBID

    work_id: str
    annotations_json: str


class AnnotationsReplaceRequest(BaseModel):
    model_config = _IGNORE

    annotations_json: str = Field(description="The whole list, as the JSON text of an array.")
    canonical_annotation_set_revision: int = Field(description="The set revision the list was edited at.")
    asset_id: str = Field(pattern="^AS-[0-9A-Za-z-]{1,64}$", description="The PDF the list belongs to.")


class AnnotationsReplaced(BaseModel):
    model_config = _FORBID

    status: Literal["saved"]
    path: Literal["legacy-full-list"]
    canonical_annotation_set_revision: int


class AdoptRequest(BaseModel):
    model_config = _IGNORE

    viewer_annotations: list[Any] = Field(description="The annotations the viewer read from the PDF bytes.")
    asset_id: str = Field(pattern="^AS-[0-9A-Za-z-]{1,64}$", description="The file the viewer shows.")
    source_sha256: str = Field(pattern="^[0-9a-f]{64}$", description=(
        "The document the viewer shows, as the annotations snapshot names it."))


class PdfRepairRequest(BaseModel):
    model_config = _IGNORE

    file_path: str = Field(max_length=200, description=(
        "The content URL of the document that did not open, with its version, as the Work names it."))


class Adopted(BaseModel):
    """The user markup only the bytes held, now stored; the rest counted by why it was skipped."""

    model_config = _FORBID

    work_id: str
    adopted: list[str]
    adopted_count: int
    skipped_existing: int
    skipped_non_user: int
    skipped_known_absent: int


class _PdfWritten(BaseModel):
    model_config = _FORBID

    status: Literal["success"]
    work_id: str
    file_path: str = Field(description="``/api/assets/<id>/content?v=<version>``.")
    content_sha256: str = Field(description="The stored working file (linearization may rewrite it).")
    byte_size: int
    canonical_annotation_set_revision: int
    materialized_pdf_annotation_revision: int
    stale: bool
    pdf_missing_annotation_ids: list[str] = Field(
        description="Annotations of the materialized set whose name the PDF bytes do not hold.")


class PdfReplaced(_PdfWritten):
    """The Work's PDF was replaced."""

    ingest_sha256: str = Field(description="The bytes as uploaded.")


class PdfMaterialized(_PdfWritten):
    """The viewer's annotated PDF is the Work's bytes at the claimed set revision."""

    export_sha256: str = Field(description="The bytes as uploaded.")
    export_byte_size: int


PdfWritten = Union[PdfReplaced, PdfMaterialized]


class PdfRepaired(PdfReplaced):
    """``POST /api/works/{id}/pdf/repair``: the repaired copy the Work now shows."""

    pages: int = Field(description="The pages that can be read. A lost page between them is blank in the copy.")


class MaterializationStale(BaseModel):
    """The claimed set revision is not the current one, or the rendered document was replaced."""

    model_config = _FORBID

    error: str
    code: Literal["ANNOTATION_MATERIALIZATION_STALE", "ANNOTATION_DOCUMENT_REPLACED"]
    canonical_annotation_set_revision: Optional[int]
    materialized_pdf_annotation_revision: Optional[int]
