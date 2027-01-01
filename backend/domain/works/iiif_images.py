"""The pictures of a IIIF source, asked from the image service of their library (#2373).

A page is one image service (versions 1 to 3), or one plain picture. PRKS
gives its own viewer the same numbers as for a stored picture: level 0 has the
full size, and each next level half of it. :func:`size` reads ``info.json``
once in a while and keeps it in memory. :func:`tile`, :func:`small` and
:func:`whole` build one address each, so a browser never names an address.

Every address was checked as one of a site when its manifest was read, and
``outbound.visit`` checks each connection again. The bytes are passed on as
they are, but only when they start as a JPEG, PNG or WebP.
"""

from __future__ import annotations

import json
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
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
_SIDE_MOST = 1_000_000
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
class Size:
    version: int
    width: int
    height: int
    tile: int
    levels: int
    #: Whether the service cuts any part and size; else only what ``info.json`` lists.
    any_size: bool
    #: The ready sizes that ``info.json`` lists, the smallest first.
    ready: tuple[tuple[int, int], ...] = ()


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


def _factors(raw: object) -> int:
    """How many of 1, 2, 4, 8 … the service lists without a gap."""
    listed, levels = {one for one in _list(raw) if type(one) is int}, 0
    while 1 << levels in listed:
        levels += 1
    return levels


def _halvings(width: int, height: int, tile: int) -> int:
    levels = 1
    while max(width, height) > tile << (levels - 1):
        levels += 1
    return levels


def read_info(info: object, version: int) -> Size:
    """What ``info.json`` says; :class:`Unavailable` when it is none."""
    said = _dict(info)
    width, height = _side(said.get("width")), _side(said.get("height"))
    if not width or not height:
        raise Unavailable
    profile = said.get("profile")
    level = str(_list(profile)[0] if _list(profile) else profile)
    any_size = not level.endswith(("level0", "level0.json", "#level0"))
    tiles = _dict(next(iter(_list(said.get("tiles"))), None))
    if version == 1:
        tiles = {"width": said.get("tile_width"), "height": said.get("tile_height"), "scaleFactors": said.get("scale_factors")}
    tile = _side(tiles.get("width"), _TILE_MOST)
    square = tile and tiles.get("height") in (None, tile)
    if any_size:
        # Parts of a size that the service has ready come faster.
        tile = tile if square and tile >= 128 else _TILE
        levels = _halvings(width, height, tile)
    elif square and (levels := _factors(tiles.get("scaleFactors"))):
        pass
    else:
        tile, levels = max(width, height), 1
    ready = sorted((wide, high) for wide, high in (
        (_side(_dict(one).get("width")), _side(_dict(one).get("height"))) for one in _list(said.get("sizes"))) if wide and high)
    return Size(version, width, height, tile, levels, any_size, tuple(ready))


_sizes: "OrderedDict[str, tuple[float, Size]]" = OrderedDict()
_sizes_guard = threading.Lock()


def size(picture: Picture) -> Size:
    if not picture.version:
        return Size(0, picture.width, picture.height, max(picture.width, picture.height), 1, False)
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
    if not 0 <= level < found.levels or column < 0 or row < 0:
        return None
    scale = 1 << level
    step = found.tile * scale
    left, top = column * step, row * step
    if left >= found.width or top >= found.height:
        return None
    if not found.version:
        return picture.address
    wide, high = min(step, found.width - left), min(step, found.height - top)
    all_of_it = wide == found.width and high == found.height
    if all_of_it and not level:
        return _full(picture.address, found.version)
    region = "full" if all_of_it else f"{left},{top},{wide},{high}"
    # Rounded up, as the viewer counts the pixels of a level.
    return _address(picture.address, found.version, region, -(-wide // scale), -(-high // scale))


def tile(picture: Picture, level: int, column: int, row: int) -> Optional[tuple[bytes, str]]:
    url = tile_address(picture, size(picture), level, column, row)
    return None if url is None else _picture(url)


def _fitting(width: int, height: int) -> tuple[int, int]:
    share = min(1.0, SMALL[0] / width, SMALL[1] / height)
    return max(1, round(width * share)), max(1, round(height * share))


@dataclass(frozen=True)
class Small:
    data: bytes
    format: str
    #: It is the picture in its full size, which PRKS stores only when the terms allow it (``iiif_sources.keep``).
    original: bool


def small(picture: Picture, turn: int) -> Small:
    """A small copy of the whole page. A turned one needs a service that turns."""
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
        ready = _fitting(found.width, found.height)
    if ready is None or ready == asked:
        raise Unavailable
    return Small(*_picture(_address(picture.address, picture.version, "full", *ready)),
                 ready == (found.width, found.height))


def whole(picture: Picture) -> tuple[bytes, str]:
    """The picture as large as the library gives it."""
    return _picture(_whole_address(picture), WHOLE)
