"""Wire shapes of the outside sources (``docs/sources.md``)."""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.domain.sources.interface import MAX_ID_CHARS, Medium, Saving, View, WhyNot

_FORBID = ConfigDict(extra="forbid")


class SourceItemRequest(BaseModel):
    model_config = _FORBID

    source: str = Field(max_length=64, description="The source, such as ``archive``.")
    id: str = Field(max_length=MAX_ID_CHARS, description="Its identifier, as read from an address.")


class SourcePdf(BaseModel):
    model_config = _FORBID

    name: str = Field(description="For ``POST /api/processing-items/from-source``.")
    title: str
    size: int = Field(description="In bytes, 0 when the source does not say.")


class SourcePart(BaseModel):
    model_config = _FORBID

    id: str = Field(description="The identifier of this one recording or volume, for a Work that plays it.")
    name: str
    title: str
    seconds: Optional[int]


class SourceItem(BaseModel):
    model_config = _FORBID

    source: str
    id: str
    url: str = Field(description="The item's page.")
    medium: Medium
    fields: dict[str, str] = Field(description="Work fields the record fills, as a lookup answers them.")
    rights: str = Field(description="``public``, a Creative Commons licence such as ``CC BY 4.0``, the source's own "
                                    "words, or empty when it says nothing.")
    version: str = Field(description="The exact version of the PDFs, empty when the source has none.")
    pages: Optional[int]
    parts: list[SourcePart]
    pdfs: list[SourcePdf]
    saving: Saving = Field(description="How a PDF of this item may come into PRKS.")
    why_not: WhyNot = Field(description="Why PRKS does not save it by itself; empty when it does.")
    view: View = Field(description="Who can read the whole item at the source: everybody (``full``), only people in the United "
                                   "States (``us``) or only people elsewhere (``not_us``), or nobody (``search``). Empty when the "
                                   "source has no such difference.")
    playable: bool = Field(description="Whether the source's player shows this item.")
    picture_url: str = Field(description="The picture's address, for ``thumb_url``, or empty.")
    picture: Optional[str] = Field(description="A small copy of the picture as a ``data:`` URL.")
