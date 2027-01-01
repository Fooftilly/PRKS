"""The pictures of a IIIF source, asked from the image service of their library (#2373).

A page is one image service (versions 1 to 3), or one plain picture. PRKS
gives its own viewer the same numbers as for a stored picture: the size, the
tiles, and how many times smaller each level is. :func:`size` reads ``info.json``
once in a while and keeps it in memory. :func:`tile`, :func:`small` and
:func:`whole` build one address each, so a browser never names an address.

Every address was checked as one of a site when its manifest was read, and
``outbound.visit`` checks each connection again. The bytes are passed on as
they are, but only when they start as a JPEG, PNG or WebP.
"""

from __future__ import annotations

import json
import math
import struct
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, replace
from typing import Any, NoReturn, Optional, cast

from backend.domain.objects import media_files
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event, Outcome
from backend.runtime.socket_deadline import certificate_refused

USER_AGENT = "PRKS (IIIF pictures; https://github.com/Fooftilly/PRKS)"
_JSON = ("application/json", "application/ld+json", "text/json", "text/plain")
_PICTURES = ("image/jpeg", "image/png", "image/webp")
#: A manifest of 2,000 pages has some MB.
MANIFESTS = outbound.Service("IIIF manifest", timeout_seconds=30, max_answer_bytes=16 * 1024 * 1024, concurrency=2,
                             accept="application/ld+json, application/json;q=0.9", user_agent=USER_AGENT)
ANSWERS = outbound.Service("IIIF answers", timeout_seconds=15, max_answer_bytes=2 * 1024 * 1024, concurrency=6,
                           accept="application/ld+json, application/json;q=0.9", user_agent=USER_AGENT)
TILES = outbound.Service("IIIF tiles", timeout_seconds=20, max_answer_bytes=16 * 1024 * 1024, concurrency=10,
                         accept="image/jpeg, image/png;q=0.8, image/webp;q=0.8", user_agent=USER_AGENT)
WHOLE = outbound.Service("IIIF whole picture", timeout_seconds=180, max_answer_bytes=128 * 1024 * 1024, concurrency=1,
                         accept="image/jpeg, image/png;q=0.8", user_agent=USER_AGENT)

SMALL = (400, 800)
_TILE = 512
_TILE_MOST = 4096
#: A library that gives only smaller pictures would be asked for thousands of them.
_TILE_LEAST = 64
_SIDE_MOST = 1_000_000
_LEVELS_MOST = 32
_KEPT_SIZES = 1024
_KEPT_SECONDS = 3600


class Unavailable(Exception):
    """The library did not answer, or not in a form that PRKS reads."""


@dataclass(frozen=True)
class Picture:
    """Where a page is: ``prks.iiif_pages`` with the address of its Asset."""

    address: str
    #: The version of the image service; 0 for a plain picture.
    version: int
    width: int
    height: int
    small: str = ""


@dataclass(frozen=True)
class Limits:
    """The largest picture that a service makes, in pixels."""

    width: int = _SIDE_MOST
    height: int = _SIDE_MOST
    area: int = _SIDE_MOST ** 2


@dataclass(frozen=True)
class Size:
    version: int
    width: int
    height: int
    tile: int
    tile_height: int
    #: How many times smaller than the full size each level is, in rising order.
    scales: tuple[int, ...]
    #: Whether the service cuts any part and size; else only what ``info.json`` lists.
    any_size: bool
    #: The ready sizes that ``info.json`` lists, the smallest first.
    ready: tuple[tuple[int, int], ...] = ()
    limits: Limits = Limits()


def _failed(error: OSError) -> NoReturn:
    if certificate_refused(error):
        security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="iiif_tls")
    raise Unavailable from None


def _get(service: outbound.Service, url: str, types: tuple[str, ...]) -> bytes:
    try:
        answer = outbound.visit(service, url, types=types)
    except ValueError:
        raise Unavailable from None
    except OSError as error:
        _failed(error)
    said = answer.headers.get("Content-Length") or ""
    # At the limit the body may go on, and a socket that its deadline shut ends early.
    if answer.status != 200 or not answer.body or len(answer.body) >= service.max_answer_bytes \
            or (said.isascii() and said.isdigit() and int(said) != len(answer.body)):
        raise Unavailable
    return answer.body


def read_json(url: str, service: outbound.Service = ANSWERS) -> Any:
    try:
        return json.loads(_get(service, url, _JSON))
    except (ValueError, RecursionError):
        raise Unavailable from None


def format_of(body: bytes) -> Optional[str]:
    return next((name for name in ("jpg", "png", "webp") if media_files.holds(name, body[:media_files.HEAD_BYTES])), None)


def _picture(url: str, service: outbound.Service = TILES) -> tuple[bytes, str]:
    """The bytes and the format of a picture."""
    body = _get(service, url, _PICTURES)
    found = format_of(body)
    if found is None:
        raise Unavailable
    return body, found


# -- info.json --------------------------------------------------------------------------


def _side(value: object, most: int = _SIDE_MOST) -> int:
    return value if type(value) is int and 0 < value <= most else 0


def _dict(value: object) -> dict[str, Any]:
    return cast("dict[str, Any]", value) if isinstance(value, dict) else {}


def _list(value: object) -> list[Any]:
    return cast("list[Any]", value) if isinstance(value, list) else []


def _factors(raw: object) -> tuple[int, ...]:
    return tuple(sorted({one for one in _list(raw) if _side(one)}))[:_LEVELS_MOST]


def _halvings(width: int, height: int, tile: int) -> tuple[int, ...]:
    scales = [1]
    while max(width, height) > tile * scales[-1]:
        scales.append(2 * scales[-1])
    return tuple(scales)


def _limits(said: dict[str, Any], version: int) -> Limits:
    """The largest picture that the service makes. Version 2 says it beside the name of its profile."""
    if version == 2:
        said = {key: value for one in _list(said.get("profile")) for key, value in _dict(one).items()}
    wide = _side(said.get("maxWidth")) or _SIDE_MOST
    return Limits(wide, _side(said.get("maxHeight")) or wide, _side(said.get("maxArea"), _SIDE_MOST ** 2) or _SIDE_MOST ** 2)


def read_info(info: object, version: int) -> Size:
    """What ``info.json`` says; :class:`Unavailable` when it is none."""
    said = _dict(info)
    width, height = _side(said.get("width")), _side(said.get("height"))
    if not width or not height:
        raise Unavailable
    profile = said.get("profile")
    level = str(_list(profile)[0] if _list(profile) else profile)
    limits = _limits(said, version)
    any_size = not level.endswith(("level0", "level0.json", "#level0"))
    tiles = _dict(next(iter(_list(said.get("tiles"))), None))
    if version == 1:
        tiles = {"width": said.get("tile_width"), "height": said.get("tile_height"), "scaleFactors": said.get("scale_factors")}
    tile = _side(tiles.get("width"), _TILE_MOST)
    high = tile if tiles.get("height") is None else _side(tiles.get("height"), _TILE_MOST)
    if any_size:
        # Parts of a size that the service has ready come faster.
        most = min(limits.width, limits.height, math.isqrt(limits.area))
        if most < min(_TILE_LEAST, width, height):
            raise Unavailable
        tile = high = tile if tile == high and 128 <= tile <= most else min(_TILE, most)
        scales = _halvings(width, height, tile)
    elif not (tile and high and (scales := _factors(tiles.get("scaleFactors")))):
        tile, high, scales = width, height, (1,)
    ready = sorted((wide, high) for wide, high in (
        (_side(_dict(one).get("width")), _side(_dict(one).get("height"))) for one in _list(said.get("sizes"))) if wide and high)
    return Size(version, width, height, tile, high, scales, any_size, tuple(ready), limits)


_sizes: "OrderedDict[str, tuple[float, Size]]" = OrderedDict()
_sizes_guard = threading.Lock()


def size(picture: Picture) -> Size:
    if not picture.version:
        return Size(0, picture.width, picture.height, picture.width, picture.height, (1,), False)
    now = time.monotonic()
    with _sizes_guard:
        held = _sizes.get(picture.address)
        if held is not None and held[0] > now:
            _sizes.move_to_end(picture.address)
            return held[1]
    found = read_info(read_json(picture.address + "/info.json"), picture.version)
    with _sizes_guard:
        _sizes[picture.address] = (now + _KEPT_SECONDS, found)
        _sizes.move_to_end(picture.address)
        while len(_sizes) > _KEPT_SIZES:
            _sizes.popitem(last=False)
    return found


# -- addresses --------------------------------------------------------------------------


def _address(base: str, version: int, region: str, wide: int, high: int, turn: int = 0) -> str:
    wanted = f"{wide},{high}" if version == 3 else f"{wide},"
    return f"{base}/{region}/{wanted}/{turn}/{'native' if version == 1 else 'default'}.jpg"


def _full(base: str, version: int) -> str:
    return f"{base}/full/{'max' if version == 3 else 'full'}/0/{'native' if version == 1 else 'default'}.jpg"


def _whole_address(picture: Picture) -> str:
    return _full(picture.address, picture.version) if picture.version else picture.address


def tile_address(picture: Picture, found: Size, level: int, column: int, row: int) -> Optional[str]:
    """The address of a tile, or None outside of the picture."""
    if not 0 <= level < len(found.scales) or column < 0 or row < 0:
        return None
    scale = found.scales[level]
    step_x, step_y = found.tile * scale, found.tile_height * scale
    left, top = column * step_x, row * step_y
    if left >= found.width or top >= found.height:
        return None
    if not found.version:
        return picture.address
    wide, high = min(step_x, found.width - left), min(step_y, found.height - top)
    all_of_it = wide == found.width and high == found.height
    if all_of_it and scale == 1:
        return _full(picture.address, found.version)
    region = "full" if all_of_it else f"{left},{top},{wide},{high}"
    # Rounded up, as the viewer counts the pixels of a level.
    return _address(picture.address, found.version, region, -(-wide // scale), -(-high // scale))


def tile(picture: Picture, level: int, column: int, row: int) -> Optional[tuple[bytes, str]]:
    url = tile_address(picture, size(picture), level, column, row)
    return None if url is None else _picture(url)


def _fitting(width: int, height: int, limits: Limits = Limits()) -> tuple[int, int]:
    share = min(1.0, SMALL[0] / width, SMALL[1] / height)
    share = min(share, limits.width / width, limits.height / height, math.sqrt(limits.area / (width * height)))
    whole_number = round if limits == Limits() else math.floor
    return max(1, whole_number(width * share)), max(1, whole_number(height * share))


@dataclass(frozen=True)
class Small:
    data: bytes
    format: str
    #: It is the picture in its full size, which PRKS stores only when the terms allow it (``iiif_sources.keep``).
    original: bool


#: How a viewer turns a JPEG with this Exif orientation, clockwise; the others are mirrored too.
_TURNS = {1: 0, 6: 90, 3: 180, 8: 270}


def _orientation(exif: bytes) -> Optional[int]:
    """The orientation that an Exif block names, or None for a block that cannot be read."""
    order = {b"II*\0": "<", b"MM\0*": ">"}.get(exif[:4])
    try:
        if order is None:
            return None
        (start,) = struct.unpack_from(order + "I", exif, 4)
        (count,) = struct.unpack_from(order + "H", exif, start)
        for at in range(start + 2, start + 2 + 12 * count, 12):
            tag, kind, _number, value = struct.unpack_from(order + "HHIH", exif, at)
            if tag == 0x0112:
                return value if kind == 3 else None
    except struct.error:
        return None
    return 1


def turned(data: bytes, turn: int) -> bytes:
    """A JPEG that a viewer shows turned clockwise: it says so itself, and its pixels stay as they are."""
    kept, at, orientation = [data[:2]], 2, 1
    while data[at:at + 1] == b"\xff" and data[at + 1:at + 2] not in (b"\xda", b""):
        end = at + 2 + int.from_bytes(data[at + 2:at + 4])
        block = data[at:end]
        if len(block) < 4:
            break
        if block[1] == 0xE1 and block[4:10] == b"Exif\0\0":
            orientation = _orientation(block[10:])
        else:
            kept.append(block)
        at = end
    if data[at:at + 2] != b"\xff\xda" or orientation not in _TURNS:
        raise Unavailable
    whole_turn = (_TURNS[orientation] + turn) % 360
    value = next(name for name, degrees in _TURNS.items() if degrees == whole_turn)
    exif = b"Exif\0\0" + struct.pack(">4sIHHHIHHI", b"MM\0*", 8, 1, 0x0112, 3, 1, value, 0, 0)
    kept.insert(1, b"\xff\xe1" + struct.pack(">H", len(exif) + 2) + exif)
    return b"".join(kept) + data[at:]


def small(picture: Picture, turn: int) -> Small:
    """A small copy of the whole page. When the library does not turn it, a JPEG still can say how it is turned."""
    try:
        return _small(picture, turn)
    except Unavailable:
        if not turn:
            raise
    found = _small(picture, 0)
    if found.format != "jpg":
        raise Unavailable
    return replace(found, data=turned(found.data, turn))


def _small(picture: Picture, turn: int) -> Small:
    asked = None
    if picture.version and picture.width and picture.height:
        # Without `info.json`: a list of pages would ask for one for each.
        asked = _fitting(picture.width, picture.height)
        try:
            return Small(*_picture(_address(picture.address, picture.version, "full", *asked, turn)),
                         asked == (picture.width, picture.height))
        except Unavailable:
            pass
    if turn:
        raise Unavailable
    if picture.small and picture.small != _whole_address(picture):
        return Small(*_picture(picture.small), False)
    if not picture.version:
        return Small(*_picture(picture.address), True)
    found = size(picture)
    ready = next((one for one in found.ready if one[0] >= SMALL[0] // 2), None)
    if found.any_size:
        ready = _fitting(found.width, found.height, found.limits)
    if ready is None or ready == asked:
        raise Unavailable
    return Small(*_picture(_address(picture.address, picture.version, "full", *ready)),
                 ready == (found.width, found.height))


def whole(picture: Picture) -> tuple[bytes, str]:
    """The picture as large as the library gives it."""
    return _picture(_whole_address(picture), WHOLE)
