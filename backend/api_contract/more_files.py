"""DTOs of the further files of a Work (#2376)."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.reading_places import ReadingPlace
from backend.api_contract.recordings import Recording


class MoreFile(BaseModel):
    """A file beside the main file of a Work."""

    model_config = ConfigDict(extra="forbid")

    asset_id: str
    name: str
    kind: Literal["pdf", "sound", "video", "picture", "ebook", "text", "file"] = Field(
        description="`file`: any other one. The server never reads it, and sends it as `application/octet-stream`.")
    format: Optional[str] = Field(description="Its format as PRKS stored it, such as `md`. The name can say another one.")
    byte_size: int
    url: str = Field(description="Where its bytes are, with `Range` support. It changes with the bytes.")
    highlights: int = Field(description="Highlights that were made while it was the main file. They go with it.")
    passages: int = Field(description="Passages from it. They go with it.")
    made: str = Field(description="Another text when other highlights or Passages belong to the file.")
    may_be_main: bool = Field(description="Whether a file of this kind can be the main file.")
    recording: Optional[Recording] = Field(description="For a sound file or a video.")
    reading_place: Optional[ReadingPlace] = Field(description="Where the signed-in user stopped in a sound file or a video. Null when they did not play it.")


class MoreFiles(BaseModel):
    """The further files of a Work, the first added first."""

    model_config = ConfigDict(extra="forbid")

    changed: int = Field(description="When a file was added, renamed or removed last. It only grows.")
    files: list[MoreFile]


class MoreFileName(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1)
    changed: int = Field(..., description="The ``changed`` of the files that the client shows.")


class MainFileRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    asset_id: str = Field(..., description="The further file that becomes the main file.")
    instead_of: Optional[str] = Field(..., description="The main file that the client shows, or null. It becomes a further file.")
    changed: int = Field(..., description="The ``changed`` of the files that the client shows.")


class MoreFilesConflict(BaseModel):
    model_config = ConfigDict(extra="forbid")

    error: str
    code: str
    more_files: MoreFiles
