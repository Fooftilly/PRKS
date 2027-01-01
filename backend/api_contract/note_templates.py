"""Note template HTTP DTOs (#2386). The rules of a name and a text are the domain's."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class NoteTemplate(BaseModel):
    """One template of the signed-in user."""

    model_config = ConfigDict(extra="forbid")

    id: str
    name: str
    body: str = Field(..., description="Markdown. The browser fills `{{title}}`, `{{author}}`, `{{year}}` and `{{date}}`.")
    revision: int = Field(..., ge=0, description="Advanced by every update; an edit sends it back as `base_revision`.")
    updated_at: str


class NoteTemplateCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str
    body: str


class NoteTemplateUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    base_revision: int = Field(..., ge=0, description="The `revision` the edit was opened on.")
    name: str
    body: str


class NoteTemplateDeleted(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["deleted"]
