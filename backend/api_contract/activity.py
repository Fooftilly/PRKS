"""Own activity HTTP DTOs (#2389). The limits of the values are the domain's."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.saved_views import SavedViewSearch

_AT = "UTC with a fixed width, so two of them compare as text."
_AGE = "How many milliseconds ago it happened, by the clock of the device."


class OpenedRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["work", "project"]
    id: str
    title: str
    page: Optional[int] = Field(..., description="Where the user stopped in the PDF, counted from 1.")
    at: str = Field(..., description=_AT)


class DoneSearch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    search: SavedViewSearch
    results: int = Field(..., ge=0, description="How many files the search found then.")
    at: str = Field(..., description=_AT)


class Activity(BaseModel):
    """What the signed-in user did last, the newest first."""

    model_config = ConfigDict(extra="forbid")

    user_id: str = Field(..., description="The account that did it.")
    records: list[OpenedRecord]
    searches: list[DoneSearch]
    keep_searches: bool
    changed_at: str = Field(..., description="The last change of the list. Of two answers, the later one is current.")


class OpenedRecordInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["work", "project"]
    id: str
    age_ms: int = Field(..., ge=0, description=_AGE)


class DoneSearchInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    search: SavedViewSearch
    results: int = Field(..., ge=0)
    age_ms: int = Field(..., ge=0, description=_AGE)


class ActivityUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    user_id: str = Field(..., description="The account that did it. The server refuses it for another one.")
    opened: list[OpenedRecordInput] = Field(default=[], description="A record that is gone is left out.")
    searched: list[DoneSearchInput] = Field(default=[])
    cleared_age_ms: Optional[int] = Field(
        default=None, ge=0, description="Deletes every search that is at least this old, and keeps none that arrives later.")
    keep_searches: Optional[bool] = Field(default=None, description="False deletes the kept searches and keeps no other.")
    keep_age_ms: Optional[int] = Field(
        default=None, ge=0, description=(
            "How many milliseconds ago `keep_searches` was chosen; now without it."
            " A search from before the switch went back on is not kept."))
