"""The wire shapes of Notes."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field


class NoteSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    title: str = Field(description="Empty for a Note without a title.")
    excerpt: str = Field(description="The start of the text, as written.")
    created_at: str
    updated_at: str


class NoteDetail(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    title: str = Field(description="Empty for a Note without a title.")
    text: str
    created_at: str
    updated_at: str
    title_revision: int = Field(description="The base of the next `SET_NOTE_FIELD` of the title.")
    text_revision: int = Field(description="The base of the next `SET_NOTE_FIELD` of the text.")
