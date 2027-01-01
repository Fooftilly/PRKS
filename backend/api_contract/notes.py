"""The wire shapes of Notes."""

from __future__ import annotations

from typing import Literal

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


class FoundNote(BaseModel):
    """A note that holds the words of a search."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["note", "work"] = Field(description="``note``: a free Note. ``work``: the notes of a file.")
    id: str = Field(description="The Note, or the Work whose notes they are.")
    title: str = Field(description="Empty for a Note or a Work without a title.")
    excerpt: str = Field(description="The start of the text, as written.")
    text: str = Field(description="The first line of the text that holds the most of the words, as written. "
                                  "Of a long line, a part with them.")
    in_text: bool = Field(description="Whether the text holds any of them, and not only the title.")


class FoundNotes(BaseModel):
    """``GET /api/search/notes``."""

    model_config = ConfigDict(extra="forbid")

    notes: list[FoundNote]
    total: int
