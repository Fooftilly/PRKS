"""PDF page-label wire shapes (#446).

Shape and JSON types only. What a range may hold and the label of a page are
``backend/domain/page_labels/rules.py``, which refuses with its own
``{error, code}``.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.boundary import omittable

_FORBID = ConfigDict(extra="forbid")
_IGNORE = ConfigDict(extra="ignore")

Style = Literal["none", "decimal", "roman_lower", "roman_upper", "alpha_lower", "alpha_upper"]


class PageLabelRange(BaseModel):
    """One numbering rule: it labels its page and every later page up to the next range."""

    model_config = _FORBID

    page_index: int = Field(ge=0, description="The first page of the range, by position in the file, from 0.")
    style: Style = Field(description="How the number is written; ``none`` leaves the prefix alone.")
    prefix: str = Field(default="", max_length=64, description="Text before the number.")
    first_number: int = Field(default=1, ge=1, le=100000, description="The number of the range's first page.")


class PageLabels(BaseModel):
    """``GET`` and ``PUT /api/works/{id}/page-labels``: what the Work's PDF shows as page labels."""

    model_config = _FORBID

    work_id: str
    asset_id: str
    page_count: Optional[int] = Field(description="Pages in the file; null when it cannot be read as a PDF.")
    revision: int = Field(description="Send it back as ``base_revision``.")
    document_version: str = Field(
        pattern="^[0-9a-f]{16}$",
        description="Names the uploaded file. Send it back as ``base_document_version``.")
    source: Literal["custom", "pdf", "none"] = Field(
        description="``custom``: the user's mapping. ``pdf``: the labels of the uploaded file. "
                    "``none``: the file has none.")
    ranges: list[PageLabelRange] = Field(description="The mapping shown, in page order.")
    native_ranges: list[PageLabelRange] = Field(description="The labels of the uploaded file.")
    write_to_pdf: bool = Field(description="Whether the user's mapping is written into the stored PDF.")
    pdf_current: bool = Field(description="Whether the stored PDF already holds the labels it should.")


class PageLabelsSaveRequest(BaseModel):
    model_config = _IGNORE

    base_revision: int = Field(ge=0, description="The ``revision`` the mapping was read at.")
    base_document_version: str = Field(description="The ``document_version`` the mapping was read for.")
    ranges: Optional[list[PageLabelRange]] = Field(
        description="The user's mapping; ``[]`` shows no labels, null goes back to the file's own.")
    write_to_pdf: bool = omittable("Write the mapping into the stored PDF. Left out: as it was (true at first).")


class PageLabelsRefused(BaseModel):
    model_config = _FORBID

    error: str
    code: Literal["PAGE_LABELS_INVALID", "PAGE_LABELS_UNREADABLE"]


class PageLabelsStale(BaseModel):
    model_config = _FORBID

    error: str
    code: Literal["PAGE_LABELS_STALE"]
