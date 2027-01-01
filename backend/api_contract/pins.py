"""Pinned places HTTP DTOs (#2388). The limits of the values are the domain's."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.looks import LookColor, LookSymbol

PinType = Literal["folder", "project", "saved_view", "person", "playlist", "work"]


class Pin(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: PinType
    id: str
    title: str = Field(..., description="Empty for a record without a name.")
    color: LookColor
    symbol: LookSymbol


class Pins(BaseModel):
    """What the signed-in user pinned, in the order of the sidebar."""

    model_config = ConfigDict(extra="forbid")

    user_id: str = Field(..., description="The account that pinned it.")
    pins: list[Pin]
    changed_at: str = Field(..., description="The last change of the list, UTC with a fixed width. Of two answers, the "
                                             "later one is current.")


class PinnedRecord(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: PinType
    id: str


class PinsUpdated(Pins):
    full: list[PinnedRecord] = Field(..., description="The places that a full list did not take.")


class PinChange(PinnedRecord):
    key: str = Field(..., description="The name of this one change, never used again. A change that comes twice counts once.")
    pinned: bool
    before: Optional[PinnedRecord] = Field(
        default=None, description="The place it goes before, or null for the end. Without it, a pinned place stays where it is.")


class PinsUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    user_id: str = Field(..., description="The account that made the change. The server refuses it for another one.")
    changes: list[PinChange]
