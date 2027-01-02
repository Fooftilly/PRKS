"""Reading place HTTP DTOs (#730). The limits of the numbers are the domain's."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field


class ReadingPlace(BaseModel):
    """Where the signed-in user stopped in one PDF, recording or e-book."""

    model_config = ConfigDict(extra="forbid")

    page: int = Field(..., ge=1, description="The position of the page in the file, or the second of a recording, counted from 1. "
                      "In an e-book: the unpacked bytes of each section before and one more for each, and the character in the section, from 1.")
    read_at: str = Field(..., description="When the page was read: UTC with a fixed width, so two of them compare as text.")


class ReadingPlaceSaveRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    user_id: str = Field(..., description="The account that read the page. The server refuses it for another one.")
    page: int = Field(..., ge=1, description="For a picture PRKS keeps the number that it has now instead: its order can have changed.")
    age_ms: int = Field(..., ge=0, description="How many milliseconds ago the page was read, by the clock of the device.")
