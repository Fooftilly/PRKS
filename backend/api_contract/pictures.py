"""HTTP DTOs of the sources that are made of pictures (#2371). The limits are the domain's."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

PictureFormat = Literal["jpg", "png", "webp", "gif", "bmp", "tif", "avif", "heic"]
Turn = Literal[0, 90, 180, 270]


class PicturePage(BaseModel):
    """One page: a stored picture, which never changes, and how it is shown."""

    model_config = ConfigDict(extra="forbid")

    asset_id: str
    url: str = Field(description="Where the original bytes are, with `Range` support.")
    name: str = Field(description="The name that the file had where it came from.")
    format: PictureFormat
    byte_size: int
    turn: Turn = Field(description="Degrees to the right, after what the file itself says.")
    placed: int = Field(description="When the page got its place, in microseconds. Of two answers for one Work, the one "
                                    "with the newest page is the newer one.")


class PageArrangement(BaseModel):
    model_config = ConfigDict(extra="ignore")

    asset_id: str
    turn: Turn


class PicturePagesRequest(BaseModel):
    """PUT /api/works/{id}/pages."""

    model_config = ConfigDict(extra="ignore")

    base: list[PageArrangement] = Field(min_length=1, description="The pages as the client shows them.")
    pages: list[PageArrangement] = Field(
        min_length=1, description="The pages in their new order. A page of ``base`` that is not here is deleted with its file.")


class PicturePages(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pages: list[PicturePage]


class PicturePagesConflict(BaseModel):
    """Another write came first. ``pages`` is what the source has now."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["PAGES_CHANGED"]
    pages: list[PicturePage]


class PictureSize(BaseModel):
    """What a viewer needs to ask for the tiles of a picture."""

    model_config = ConfigDict(extra="forbid")

    width: int = Field(description="Pixels, with the picture upright and before the turn of its page.")
    height: int
    tile: int = Field(description="The width and height of a tile. The last one of a row or column can be smaller.")
    levels: int = Field(description="Level 0 has the full size, and each next one half of it, rounded up.")
    frames: int = Field(description="The pictures that the file holds. PRKS shows the first one.")
