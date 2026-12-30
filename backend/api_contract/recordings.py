"""Recording HTTP DTOs (#2370). The limits of the numbers are the domain's."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

MediaFormat = Literal["mp3", "m4a", "ogg", "flac", "wav", "mp4", "webm", "mov", "mkv"]


class TimeMark(BaseModel):
    """A named moment of a recording."""

    model_config = ConfigDict(extra="forbid")

    id: str
    at_ms: int = Field(..., ge=0)
    name: str = Field(..., description="One line; empty when the mark has only its time.")
    revision: int = Field(..., ge=1)


class TranscriptName(BaseModel):
    """A transcript of a recording without its text."""

    model_config = ConfigDict(extra="forbid")

    id: str
    name: str = Field(..., description="The name of the added file, which can end in a language: `talk.sr.vtt`.")
    revision: int = Field(..., ge=1)


class TranscriptCue(BaseModel):
    """What is said in one part of a recording."""

    model_config = ConfigDict(extra="forbid")

    at_ms: Optional[int] = Field(None, ge=0, description="Null where the added file has no time.")
    end_ms: Optional[int] = Field(None, ge=0)
    text: str = Field(..., min_length=1)


class Transcript(TranscriptName):
    cues: list[TranscriptCue] = Field(description="In the order of their times.")


class RecordingState(BaseModel):
    """What can change of a recording. A client shows the state with the highest ``changed`` that it got."""

    model_config = ConfigDict(extra="forbid")

    changed: int = Field(description="When the measures, the marks or the transcripts changed last. 0 before the first change.")
    duration_ms: Optional[int] = Field(description="Null until a browser has measured the file.")
    cover: Optional[str] = Field(description="The picture that stands for a video, for `GET /api/remote-images`.")
    marks: list[TimeMark] = Field(description="In the order of their times.")
    transcripts: list[TranscriptName] = Field(description="The first added comes first.")


class Recording(RecordingState):
    """The sound file or video of a Work, and what PRKS knows of it."""

    model_config = ConfigDict(extra="forbid")

    url: str = Field(description="Where its bytes are, with `Range` support. It changes with the bytes.")
    format: MediaFormat
    content_type: str
    byte_size: int
    left_out: bool = Field(description="The backup that was restored was made without this file, so there are no bytes.")
    bars: Optional[list[int]] = Field(
        description="The loudness of equal parts of the recording, 0 to 255 each. Null when no browser could read it.")


class RecordingMeasureRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    duration_ms: int = Field(..., ge=1)
    bars: Optional[list[int]] = Field(None, min_length=1, max_length=2000)


class RecordingCoverRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    picture_id: str = Field(..., pattern="^[0-9a-f]{32}$")
    chosen: bool = Field(True, description="False for the picture that a browser took by itself: an earlier cover stays.")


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


class TranscriptRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1, max_length=255)
    cues: list[TranscriptCue] = Field(..., min_length=1, max_length=20000)
    revision: Optional[int] = Field(None, ge=1, description="The revision to replace; null for a new transcript.")


class TranscriptConflict(BaseModel):
    """Not kept. ``recording`` has the transcripts as they are after ``TRANSCRIPT_CHANGED``, and is null otherwise."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["TRANSCRIPT_CHANGED", "TOO_MANY_TRANSCRIPTS"]
    recording: Optional[RecordingState]
