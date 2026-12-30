"""Pasted note picture HTTP response DTO."""
from __future__ import annotations

from pydantic import BaseModel, ConfigDict


class NoteImage(BaseModel):
    """PUT /api/note-images/{picture_id}: the URL that names the picture in a note's Markdown."""

    model_config = ConfigDict(extra="forbid")

    url: str
