"""Copies of a picture for the screen: tiles of every size, and a small whole one (#2371).

:func:`build_bounded` decodes the picture once, in a restricted child, and writes one
file: the JPEG tiles, a copy to share when the file holds the place where a picture
of it was taken or may hold it, then an index of their places, then the length of the index in :data:`TRAILER_BYTES` bytes. Level 0 has the full size and each next
level half of it, down to one tile, so a browser loads only the tiles in view.
The copy to share has the full size and nothing but the picture.
The small picture is kept in all four turns, because a browser cannot turn an
image that it only names by its address.

The file is derived from the stored original, which never changes, and it can
be made again at any time.
"""

from __future__ import annotations

import json
import os
import re
import resource
import sys
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, BinaryIO, Final, Literal, Optional, cast, get_args

from backend.runtime import restricted_process

if TYPE_CHECKING:
    from PIL.Image import Image as Picture
    from PIL.ImageFile import ImageFile

TILE: Final = 512
SMALL: Final = (560, 1120)
TURNS: Final = (0, 90, 180, 270)
MAX_PIXELS: Final = 200_000_000
MAX_SIDE: Final = 65_535
TIMEOUT_SECONDS: Final = 120.0
TRAILER_BYTES: Final = 8
_MAX_INDEX_BYTES: Final = 4 * 1024 * 1024
_MAX_TILES_BYTES: Final = 1024 * 1024 * 1024
_FORMATS: Final = ("JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF", "AVIF", "HEIF")
_QUALITY: Final = 86
_COPY_QUALITY: Final = 95
#: The JPEG encoder of Pillow takes no longer side.
_MAX_COPY_SIDE: Final = 65_500
#: These formats describe the file once. In the others each frame can have a place of its own.
_ONE_DESCRIPTION: Final = ("GIF", "PNG", "WEBP", "AVIF")
_MAX_FRAMES_CHECKED: Final = 2000
_MAX_CHUNKS_CHECKED: Final = 1_000_000

#: Whether any picture of the original holds the place where it was taken. ``unknown``: PRKS could not check all of them.
PlaceState = Literal["none", "held", "unknown"]
_XMP_PLACE = re.compile(
    rb"GPSLatitude|:(?:City|Location|Sublocation|LocationCreated|LocationShown|State|ProvinceState|Country|CountryName)\b")
#: City, sublocation, state and country.
_IPTC_PLACE = {(2, 90), (2, 92), (2, 95), (2, 101)}
#: What decoding needs at least for a pixel: the copy of the codec and that of Pillow.
_DECODE_BYTES: Final = 8

#: What :func:`build_bounded` answers. ``failed``: the picture cannot be read. ``too_large``: over :data:`MAX_PIXELS`.
#: ``no_memory``: a child may not have as much memory as the picture needs. ``unavailable``: this host cannot decode
#: pictures now.
OK, FAILED, TOO_LARGE, NO_MEMORY, UNAVAILABLE = "ok", "failed", "too_large", "no_memory", "unavailable"


@dataclass(frozen=True)
class Index:
    """The size of the picture as it is shown, its frames, and the lengths of the parts of the file."""

    width: int
    height: int
    frames: int
    levels: tuple[tuple[int, ...], ...]
    small: tuple[int, ...]
    place: PlaceState
    #: The length of the copy without the place; 0 when there is none.
    copy: int

    def size(self, level: int) -> tuple[int, int]:
        width, height = self.width, self.height
        for _ in range(level):
            width, height = (width + 1) // 2, (height + 1) // 2
        return width, height

    def grid(self, level: int) -> tuple[int, int]:
        """Columns and rows of tiles."""
        width, height = self.size(level)
        return -(-width // TILE), -(-height // TILE)


def level_count(width: int, height: int) -> int:
    count = 1
    while max(width, height) > TILE:
        width, height = (width + 1) // 2, (height + 1) // 2
        count += 1
    return count


def _index(raw: Any, tiles_bytes: int) -> Index:
    """The index that a child wrote, or ``ValueError`` when it does not describe the file."""

    def whole(value: Any, least: int, most: int) -> int:
        if type(value) is not int or not least <= value <= most:
            raise ValueError("a number of the tile index is out of range")
        return value

    def lengths(value: Any) -> tuple[int, ...]:
        if not isinstance(value, list):
            raise ValueError("a level of the tile index is not a list")
        return tuple(whole(one, 1, tiles_bytes) for one in value)

    if not isinstance(raw, dict) or not isinstance(raw.get("levels"), list) or raw.get("place") not in get_args(PlaceState):
        raise ValueError("the tile index is not an object")
    found = Index(whole(raw.get("width"), 1, MAX_SIDE), whole(raw.get("height"), 1, MAX_SIDE),
                  whole(raw.get("frames"), 1, 2**31), tuple(lengths(level) for level in raw["levels"]),
                  lengths(raw.get("small")), raw["place"], whole(raw.get("copy"), 0, tiles_bytes))
    grids = [found.grid(level) for level in range(len(found.levels))]
    if (len(found.levels) != level_count(found.width, found.height) or len(found.small) != len(TURNS)
            or any(len(level) != columns * rows for level, (columns, rows) in zip(found.levels, grids))
            or sum(map(sum, found.levels)) + sum(found.small) + found.copy != tiles_bytes):
        raise ValueError("the tile index does not fit the tiles")
    return found


def read_index(tiles: BinaryIO) -> Index:
    """The index of an open tile file; ``ValueError`` when the file is not whole."""
    end = tiles.seek(0, os.SEEK_END)
    if end < TRAILER_BYTES:
        raise ValueError("the tile file is cut")
    tiles.seek(end - TRAILER_BYTES)
    length = int.from_bytes(tiles.read(TRAILER_BYTES), "big")
    start = end - TRAILER_BYTES - length
    if start < 0 or length > _MAX_INDEX_BYTES:
        raise ValueError("the tile file is cut")
    tiles.seek(start)
    return _index(json.loads(tiles.read(length)), start)


def tile(tiles: BinaryIO, level: int, column: int, row: int) -> Optional[bytes]:
    """One JPEG tile, or None outside of the picture."""
    index = read_index(tiles)
    if not 0 <= level < len(index.levels):
        return None
    columns, rows = index.grid(level)
    if not (0 <= column < columns and 0 <= row < rows):
        return None
    place = row * columns + column
    start = sum(map(sum, index.levels[:level])) + sum(index.levels[level][:place])
    tiles.seek(start)
    return tiles.read(index.levels[level][place])


def small(tiles: BinaryIO, turn: int) -> bytes:
    """The small whole picture as a JPEG, turned by ``turn`` degrees to the right."""
    index = read_index(tiles)
    place = TURNS.index(turn)
    tiles.seek(sum(map(sum, index.levels)) + sum(index.small[:place]))
    return tiles.read(index.small[place])


def seek_copy(tiles: BinaryIO) -> int:
    """Stand before the shown picture as a JPEG that says nothing about where it was taken, and answer its length.
    0 when the original does not say it either, or is too long for a JPEG."""
    index = read_index(tiles)
    tiles.seek(sum(map(sum, index.levels)) + sum(index.small))
    return index.copy


def build_bounded(picture_path: str, target: str) -> str:
    """Write the tile file of the picture at ``picture_path`` to ``target``; a status of this module."""
    path = os.path.abspath(picture_path)
    try:
        outcome = restricted_process.run(
            "backend.media.picture_tiles", [path], reads=[path], output_to=target,
            limits=restricted_process.Limits(seconds=TIMEOUT_SECONDS, output_bytes=_MAX_TILES_BYTES))
    except restricted_process.ChildBusy:
        return UNAVAILABLE
    if outcome.status == "unconfined" or outcome.result.get("unavailable"):
        return UNAVAILABLE
    if outcome.result.get("too_large"):
        return TOO_LARGE
    if outcome.result.get("no_memory"):
        return NO_MEMORY
    if outcome.status != "ok" or outcome.output is None:
        return FAILED
    with open(target, "rb") as tiles:
        try:
            read_index(tiles)
        except ValueError:
            return FAILED
    return OK


# -- the child ----------------------------------------------------------------------


def _white(picture: Picture) -> int:
    """The value of white in a gray picture with more than 8 bits: a TIFF can use fewer than 16."""
    bits = getattr(picture, "tag_v2", {}).get(258, (16,))[0]
    return (1 << bits) - 1 if 8 < bits < 16 else 65535


def _for_screen(picture: Picture) -> Picture:
    """The picture upright, in sRGB, and on white where it is transparent."""
    from io import BytesIO

    from PIL import Image, ImageCms, ImageOps

    profile = picture.info.get("icc_profile")
    white = _white(picture) if picture.mode.startswith("I;16") else 0
    ImageOps.exif_transpose(picture, in_place=True)
    if picture.mode.startswith("I;16") or picture.mode in ("I", "F"):
        low, high = cast(tuple[float, float], picture.getextrema())
        scale, base = (255 / white, 0) if 255 < high <= white else (255 / max(high - low, 1), low)
        return picture.convert("F").point(lambda value: value * scale - base * scale).convert("RGB")
    if picture.mode in ("RGBA", "LA", "PA") or "transparency" in picture.info:
        clear = picture.convert("RGBA")
        picture = Image.new("RGB", clear.size, (255, 255, 255))
        picture.paste(clear, mask=clear.getchannel("A"))
    if profile and picture.mode in ("RGB", "CMYK", "L"):
        try:
            return ImageCms.profileToProfile(picture, ImageCms.ImageCmsProfile(BytesIO(profile)),
                                             ImageCms.createProfile("sRGB"), outputMode="RGB") or picture
        except (ImageCms.PyCMSError, OSError):
            pass
    return picture if picture.mode == "RGB" else picture.convert("RGB")


def _own_place(picture: Picture) -> PlaceState:
    """Whether the picture holds a latitude, as Exif or as XMP, or the name of a place, as XMP or as IPTC."""
    from PIL import ExifTags, IptcImagePlugin

    xmp = picture.info.get("xmp") or b""
    if isinstance(xmp, str):
        xmp = xmp.encode()
    if ExifTags.GPS.GPSLatitude in picture.getexif().get_ifd(ExifTags.IFD.GPSInfo) or _XMP_PLACE.search(xmp):
        return "held"
    if _IPTC_PLACE & (IptcImagePlugin.getiptcinfo(cast("ImageFile", picture)) or {}).keys():
        return "held"
    # A JPEG can hold more XMP in parts that Pillow does not read.
    return "unknown" if b"HasExtendedXMP" in xmp else "none"


def _describes_after_first_frame(path: str) -> bool:
    """Whether the PNG at ``path`` can hold a place behind the first frame of its animation, where Pillow does not read it."""
    shown = framed = False
    with open(path, "rb") as file:
        file.seek(8)
        for _ in range(_MAX_CHUNKS_CHECKED):
            head = file.read(8)
            if len(head) < 8 or head[4:] == b"IEND":
                return False
            length, kind = int.from_bytes(head[:4], "big"), head[4:]
            if framed and kind == b"eXIf":
                return True
            if framed and kind in (b"iTXt", b"tEXt", b"zTXt"):
                keyword = file.read(min(length, 80))
                if keyword.startswith((b"XML:com.adobe.xmp\0", b"Raw profile type ")):
                    return True
                length -= len(keyword)
            shown = shown or kind == b"IDAT"
            framed = framed or (shown and kind == b"fcTL")
            file.seek(length + 4, os.SEEK_CUR)
    return True


def _place(picture: Picture, path: str, frames: int) -> PlaceState:
    """Whether any frame of the file at ``path``, whose loaded one is ``picture``, holds a place."""
    from PIL import Image

    try:
        own = _own_place(picture)
        if own == "held" or frames == 1:
            return own
        if picture.format in _ONE_DESCRIPTION:
            return "unknown" if picture.format == "PNG" and _describes_after_first_frame(path) else own
        # The shown picture stays at its own frame.
        with Image.open(path, formats=_FORMATS) as again:
            for frame in range(min(frames, _MAX_FRAMES_CHECKED)):
                again.seek(frame)
                found = _own_place(again)
                if found == "held":
                    return found
                own = found if found == "unknown" else own
    except Exception:
        return "unknown"
    return own if frames <= _MAX_FRAMES_CHECKED else "unknown"


def _write_jpeg(picture: Picture, out: BinaryIO, quality: int = _QUALITY) -> int:
    before = out.tell()
    picture.info = {}  # Pillow writes a comment that it finds here.
    picture.save(out, format="JPEG", quality=quality, subsampling=0)
    return out.tell() - before


def write_tiles(picture: Picture, frames: int, out: BinaryIO, *, place: PlaceState = "none") -> None:
    from PIL import Image

    width, height = picture.size
    levels: list[list[int]] = []
    whole = None
    level = picture
    while True:
        if whole is None and level.width <= 4 * SMALL[0] and level.height <= 4 * SMALL[1]:
            whole = level
        levels.append([
            _write_jpeg(level.crop((left, top, min(left + TILE, level.width), min(top + TILE, level.height))), out)
            for top in range(0, level.height, TILE) for left in range(0, level.width, TILE)])
        if max(level.size) <= TILE:
            break
        level = level.reduce(2)
    turned = {0: None, 90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_90}
    lengths = []
    for turn in TURNS:
        way = turned[turn]
        view = (whole or level).copy() if way is None else (whole or level).transpose(way)
        view.thumbnail(SMALL, Image.Resampling.LANCZOS)
        lengths.append(_write_jpeg(view, out))
    copy = _write_jpeg(picture, out, _COPY_QUALITY) if place != "none" and max(picture.size) <= _MAX_COPY_SIDE else 0
    index = json.dumps({"width": width, "height": height, "frames": frames, "levels": levels, "small": lengths, "place": place, "copy": copy},
                       separators=(",", ":")).encode("ascii")
    out.write(index + len(index).to_bytes(TRAILER_BYTES, "big"))


def _child_main(argv: list[str]) -> None:
    """``python -m backend.media.picture_tiles PICTURE``; the tile file goes to ``OUTPUT_NAME``."""
    try:
        import pi_heif
        from PIL import Image, ImageCms, ImageFile, ImageOps  # noqa: F401

        Image.init()
        ImageCms.createProfile("sRGB")
        pi_heif.register_heif_opener(thumbnails=False)
        Image.MAX_IMAGE_PIXELS = None
        ImageFile.LOAD_TRUNCATED_IMAGES = False
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    memory = resource.getrlimit(resource.RLIMIT_AS)[0]
    broken: dict[str, Any] = {"failed": True}
    try:
        with Image.open(argv[0], formats=_FORMATS) as picture:
            if max(picture.size) > MAX_SIDE or picture.width * picture.height > MAX_PIXELS:
                restricted_process.write_result({"too_large": True})
                return
            # Some codecs give another error than MemoryError, or end the process.
            if picture.width * picture.height * _DECODE_BYTES > memory:
                broken = {"no_memory": True}
            restricted_process.write_result(broken)
            frames = int(getattr(picture, "n_frames", 1) or 1)
            picture.load()
            place = _place(picture, argv[0], frames)
            shown = _for_screen(picture)
        with open(restricted_process.OUTPUT_NAME, "wb") as out:
            write_tiles(shown, frames, out, place=place)
        result: dict[str, Any] = {"ok": True}
    except MemoryError:
        result = {"no_memory": True}
    except Exception:
        result = broken
    restricted_process.write_result(result)


if __name__ == "__main__":
    _child_main(sys.argv[1:])
