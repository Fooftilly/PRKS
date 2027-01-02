"""HTTP DTOs of the sources that are made of pictures (#2371). The limits are the domain's."""

from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.domain.settings.highlight_meanings import Color

PictureFormat = Literal["jpg", "png", "webp", "gif", "bmp", "tif", "avif", "heic"]
Turn = Literal[0, 90, 180, 270]


RegionShape = Literal["rect", "free", "point"]
PlaceTarget = Literal["work", "person", "concept", "project"]
Points = Annotated[list[Annotated[float, Field(ge=0, le=1)]], Field(min_length=2, max_length=1000)]
_POINTS = ("x and y in turn, as parts of the width and the height of the upright picture before the turn of its page. A "
           "``rect`` has its upper left and its lower right corner, a ``free`` shape at least three points, a ``point`` one.")


class RegionDraft(BaseModel):
    """PUT /api/assets/{id}/regions/{id}."""

    model_config = ConfigDict(extra="ignore")

    shape: RegionShape
    points: Points = Field(description=_POINTS)
    color: Color
    name: str = Field(default="", max_length=200, description="A region with a name is a place on a map. A ``point`` needs one.")
    comment: str = Field(max_length=5000)
    revision: Optional[int] = Field(description="The revision of the region that this one replaces, or null for a new region.")


class PlaceLink(BaseModel):
    """A record that a place on a map leads to."""

    model_config = ConfigDict(extra="forbid")

    kind: PlaceTarget
    id: str
    title: str


class PlaceElsewhere(BaseModel):
    """A place, and the map that it is on."""

    model_config = ConfigDict(extra="forbid")

    region_id: str
    name: str
    work_id: str
    title: str = Field(description="The title of the map.")
    page: int = Field(description="The page of the map that has the place, from 1.")


class MapPlace(PlaceElsewhere):
    number: int = Field(description="The number of the place on its page.")
    comment: str


class MapPlaces(BaseModel):
    model_config = ConfigDict(extra="forbid")

    places: list[MapPlace]
    total: int = Field(description="How many there are. More than ``places`` has when ``limit`` cut them.")


class SamePlace(BaseModel):
    """PUT /api/assets/{id}/regions/{id}/same."""

    model_config = ConfigDict(extra="ignore")

    region_id: Optional[str] = Field(description="A place that is the same one, or null when no other is.")


class PictureRegion(BaseModel):
    """A marked part of a picture."""

    model_config = ConfigDict(extra="forbid")

    id: str
    number: int = Field(description="The number on the page. It never changes.")
    shape: RegionShape
    points: Points = Field(description=_POINTS)
    color: Color
    name: str = Field(description="Not empty for a place on a map.")
    comment: str
    revision: int
    links: list[PlaceLink] = Field(description="The records that the place leads to.")
    same: list[PlaceElsewhere] = Field(description="The first of the same place on other maps. All of them have the same links.")
    same_total: int = Field(description="How many there are. `listMapPlaces` has the rest.")


class _Page(BaseModel):

    model_config = ConfigDict(extra="forbid")

    asset_id: str
    url: Optional[str] = Field(description="Where the original bytes are, with `Range` support. Null for a page that stays at a "
                                           "library: ``/api/assets/{id}/iiif-picture`` shows it.")
    name: str = Field(description="The name that the file had where it came from.")
    format: Optional[PictureFormat]
    byte_size: Optional[int]
    turn: Turn = Field(description="Degrees to the right, after what the file itself says.")
    may_keep: bool = Field(description="The page stays at a library, and its terms let anyone keep a copy, so PRKS can store it.")
    changed: int = Field(description="When the page got its place, or something on it changed, in microseconds. Of two "
                                     "answers for one Work, the one with the newest page is the newer one.")
    transcription_revision: int = Field(description="The revision of the text that a user typed from the page; 0 before the first.")


class PicturePage(_Page):
    """One page: a stored picture, which never changes, or one that stays at a library, and how it is shown."""

    regions: list[PictureRegion]


class AnsweredPage(_Page):
    """A page in the answer of a write. Only the pages that the write concerns have their regions."""

    regions: Optional[list[PictureRegion]] = Field(
        description="Null for a page that the write does not concern. The client has its regions, unless ``changed`` is another one.")


class PageArrangement(BaseModel):
    model_config = ConfigDict(extra="ignore")

    asset_id: str
    turn: Turn


class ShownPage(PageArrangement):
    changed: Optional[int] = Field(
        default=None, description="As the page had it. A page that is deleted needs it: a change that the client did not show keeps the page.")


class PicturePagesRequest(BaseModel):
    """PUT /api/works/{id}/pages."""

    model_config = ConfigDict(extra="ignore")

    base: list[ShownPage] = Field(min_length=1, description="The pages as the client shows them.")
    pages: list[PageArrangement] = Field(
        min_length=1, description="The pages in their new order. A page of ``base`` that is not here is deleted with its file.")


class PicturePages(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pages: list[PicturePage]


class PageAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pages: list[AnsweredPage]


class PicturePagesConflict(BaseModel):
    """Another write came first. ``pages`` is what the source has now."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["PAGES_CHANGED"]
    pages: list[PicturePage]


class RegionConflict(BaseModel):
    """The region is not at that revision, or the picture has no room for it. ``pages`` is what the source has now."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["REGION_CHANGED", "TOO_MANY_REGIONS", "TOO_MANY_LINKS", "TOO_MUCH_REGION_TEXT"]
    pages: Optional[list[AnsweredPage]] = Field(default=None, description="Only for `REGION_CHANGED`.")


class TranscriptionDraft(BaseModel):
    """PUT /api/assets/{id}/transcription."""

    model_config = ConfigDict(extra="ignore")

    text: str = Field(max_length=100_000)
    revision: int = Field(ge=0, description="The revision of the text that this one replaces; 0 before the first.")


class PageTranscription(BaseModel):
    """What a user typed from one page."""

    model_config = ConfigDict(extra="forbid")

    asset_id: str
    text: str
    revision: int


class PageTranscriptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    transcriptions: list[PageTranscription] = Field(description=(
        "In the order of `pages`. A page without a text has none. A long answer ends early: ask again for the pages after its last one."))


class TranscriptionConflict(BaseModel):
    """Another text came first. ``text`` and ``revision`` are that one."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["TRANSCRIPTION_CHANGED"]
    text: str
    revision: int
    pages: list[AnsweredPage]


class TourStep(BaseModel):
    """One view of a tour."""

    model_config = ConfigDict(extra="ignore")

    asset_id: str = Field(description="The page. It can be deleted: the step then has only its text.")
    box: Annotated[list[float], Field(min_length=4, max_length=4)] = Field(
        description="Left, top, right and bottom of the view, as parts of the upright picture.")
    title: str = Field(max_length=200)
    note: str = Field(max_length=2000)


class TourDraft(BaseModel):
    """PUT /api/works/{id}/tours/{tour_id}."""

    model_config = ConfigDict(extra="ignore")

    title: str = Field(min_length=1, max_length=200)
    steps: list[TourStep] = Field(max_length=200)
    revision: Optional[int] = Field(description="The revision of the tour that this one replaces, or null for a new tour.")


class PictureTour(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    title: str
    steps: list[TourStep]
    revision: int


class PictureTours(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tours: list[PictureTour] = Field(description="The oldest first.")
    changes: int = Field(description="How many times the tours of this source changed.")


class TourConflict(BaseModel):
    """The tour is not at that revision, or the source has no room for it. ``tours`` is what the source has now."""

    model_config = ConfigDict(extra="forbid")

    error: str
    code: Literal["TOUR_CHANGED", "TOO_MANY_TOURS"]
    tours: Optional[list[PictureTour]] = Field(default=None, description="Left out for `TOO_MANY_TOURS`.")
    changes: Optional[int] = Field(default=None, description="As in ``PictureTours``.")


class PictureSize(BaseModel):
    """What a viewer needs to ask for the tiles of a picture."""

    model_config = ConfigDict(extra="forbid")

    width: int = Field(description="Pixels, with the picture upright and before the turn of its page.")
    height: int
    tile: int = Field(description="The width of a tile. The last one of a row can be smaller.")
    tile_height: int = Field(description="The height of a tile. The last one of a column can be smaller.")
    scales: list[int] = Field(description="How many times smaller than the full size each level is, from level 0 on. Each side is rounded up.")
    frames: int = Field(description="The pictures that the file holds. PRKS shows the first one.")
    place: Literal["none", "held", "unknown"] = Field(description="Whether a picture of the original holds the place where it was taken. ``unknown``: PRKS could not check all of them.")
    has_copy: bool = Field(description="``/picture/copy`` gives the shown picture without the place. False when the original holds none, or has a side of more than 65,500 pixels.")


class IiifRequest(BaseModel):
    """POST /api/works/iiif-source and PUT /api/works/{id}/iiif-source."""

    model_config = ConfigDict(extra="ignore")

    url: str = Field(max_length=4096, description="The address of a IIIF manifest, or of a viewer that names one.")


class IiifSource(BaseModel):
    """What a library says about a manuscript, a map or a book. Nothing was saved."""

    model_config = ConfigDict(extra="forbid")

    manifest_url: str
    fields: dict[str, str] = Field(description="Work fields the manifest fills, as a lookup answers them.")
    holder: str = Field(description="The institution that holds the original, or empty.")
    shelfmark: str
    rights_url: str = Field(description="The address of a licence or a statement of rights, or empty.")
    rights_note: str = Field(description="The terms in the words of the library, or empty.")
    homepage: str = Field(description="The page about the original on the site of the library, or empty.")
    page_count: int
    left_out: int = Field(description="Places of the list without a picture that PRKS can show. They are no pages.")
    may_keep: bool = Field(description="The terms of some page let anyone keep a copy.")
    may_search: bool = Field(description="The library has a search in the text of the pages.")
    picture: Optional[str] = Field(description="A small copy of the first page as a ``data:`` URL.")


class PicturesFrom(BaseModel):
    """The library whose list of pages a source of pictures came from."""

    model_config = ConfigDict(extra="forbid")

    manifest_url: str
    holder: str
    rights_url: str
    rights_note: str
    homepage: str
    may_search: bool = Field(description="``GET /api/works/{id}/iiif-search`` asks the library.")
    left_out: int = Field(description="Places of the list of the library without a picture that PRKS can show. They are no pages.")


class IiifHit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    asset_id: str
    before: str
    match: str
    after: str
    box: Optional[Annotated[list[float], Field(min_length=4, max_length=4)]] = Field(
        description="Left, top, right and bottom as parts of the upright page, or null for the whole page.")


class IiifHits(BaseModel):
    model_config = ConfigDict(extra="forbid")

    hits: list[IiifHit]
    more: bool = Field(description="The library has more places than these.")
