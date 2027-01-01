"""Recording HTTP DTOs (#2370). The limits of the numbers are the domain's."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

MediaFormat = Literal["mp3", "m4a", "ogg", "flac", "wav"]


class TimeMark(BaseModel):
    """A named moment of a recording."""

    model_config = ConfigDict(extra="forbid")

    id: str
    at_ms: int = Field(..., ge=0)
    name: str = Field(..., description="One line; empty when the mark has only its time.")
    revision: int = Field(..., ge=1)


class RecordingState(BaseModel):
    """What can change of a recording. A client shows the state with the highest ``changed`` that it got."""

    model_config = ConfigDict(extra="forbid")

    changed: int = Field(description="When the measures or the marks changed last. 0 before the first change.")
    duration_ms: Optional[int] = Field(description="Null until a browser has measured the file.")
    marks: list[TimeMark] = Field(description="In the order of their times.")


class Recording(RecordingState):
    """The sound file of a Work, and what PRKS knows of it."""

    model_config = ConfigDict(extra="forbid")

    url: str = Field(description="Where its bytes are, with `Range` support. It changes with the bytes.")
    format: MediaFormat
    content_type: str
    byte_size: int
    bars: Optional[list[int]] = Field(
        description="The loudness of equal parts of the recording, 0 to 255 each. Null when no browser could read it.")


class RecordingMeasureRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    duration_ms: int = Field(..., ge=1)
    bars: Optional[list[int]] = Field(None, min_length=1, max_length=2000)


class TimeMarkRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    at_ms: int = Field(..., ge=0)
    name: str = Field(..., max_length=200)
    revision: Optional[int] = Field(None, ge=1, description="The revision that the client changed; null for a new mark.")


class TimeMarkConflict(BaseModel):
    """The mark was not kept. ``recording`` has the marks as they are after ``MARK_CHANGED``, and is null otherwise."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["MARK_CHANGED", "TOO_MANY_MARKS"]
    recording: Optional[RecordingState]
