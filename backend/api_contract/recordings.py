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


class Recording(BaseModel):
    """The sound file of a Work, and what PRKS knows of it."""

    model_config = ConfigDict(extra="forbid")

    url: str = Field(description="Where its bytes are, with `Range` support. It changes with the bytes.")
    format: MediaFormat
    content_type: str
    byte_size: int
    duration_ms: Optional[int] = Field(description="Null until a browser has measured the file.")
    bars: Optional[list[int]] = Field(
        description="The loudness of equal parts of the recording, 0 to 255 each. Null when no browser could read it.")
    marks: list[TimeMark] = Field(description="In the order of their times.")
    changed: int = Field(description="When its measures or marks changed last. Of two answers, the one with the higher "
                                     "number is newer. 0 before the first change.")


class RecordingMeasureRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    duration_ms: int = Field(..., ge=1)
    bars: Optional[list[int]] = Field(None, min_length=1, max_length=2000)


class TimeMarkRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    at_ms: int = Field(..., ge=0)
    name: str = Field(..., max_length=200)
    revision: Optional[int] = Field(None, ge=1, description="The revision that the client changed; null for a new mark.")


class RecordingKept(BaseModel):
    model_config = ConfigDict(extra="forbid")

    changed: int = Field(description="`changed` of the recording, as it is now.")


class TimeMarkKept(RecordingKept):
    mark: TimeMark


class TimeMarkConflict(BaseModel):
    """The mark was not kept. After ``MARK_CHANGED``, ``mark`` is what it is now, or null when it is gone."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["MARK_CHANGED", "TOO_MANY_MARKS"]
    mark: Optional[TimeMark]
