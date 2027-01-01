"""The video sites PRKS knows: which addresses name a video, and which video.

A video is ``provider`` and ``provider_id``, read from an address by this one
parser. ``frontend-app/src/domain/video-sites.ts`` holds the same rules for the
browser, and ``tests/fixtures/video_sites.json`` checks both. Every address
PRKS sends or loads (the page, the oEmbed question, the player) is built from
the identifier, never copied from what a person or a site gave.

An outside source with a player (``backend.domain.sources``) is a provider
too: the functions below answer for both.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Optional
from urllib.parse import parse_qs, quote, urlsplit

from backend.domain.sources import registry
from backend.domain.sources.interface import MAX_ID_CHARS

MAX_PROVIDER_ID_CHARS = MAX_ID_CHARS
_PROVIDER_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,%d}" % MAX_PROVIDER_ID_CHARS)


@dataclass(frozen=True)
class _Address:
    host: str
    parts: tuple[str, ...]
    query: dict[str, list[str]]

    def part(self, index: int) -> str:
        return self.parts[index].strip() if index < len(self.parts) else ""

    def value(self, name: str) -> str:
        return (self.query.get(name) or [""])[0].strip()


@dataclass(frozen=True)
class Site:
    name: str
    hosts: frozenset[str]
    #: The identifier an address of ``hosts`` names, or "".
    read: Callable[[_Address], str]
    #: What an identifier of this site looks like.
    pattern: re.Pattern[str]
    page: Callable[[str], str]
    #: Where the site answers what a video is called; the page's address follows, encoded.
    oembed: str
    #: The only origin its player is loaded from.
    player: str


def _youtube(at: _Address) -> str:
    if at.host == "youtu.be":
        return at.part(0)
    return at.value("v") or (at.part(1) if at.part(0) in ("embed", "shorts", "live") else "")


_VIMEO_CODE = re.compile(r"[0-9a-f]{6,20}")


def _vimeo(at: _Address) -> str:
    """``<number>``, or ``<number>-<code>``: an unlisted video plays only with its second code."""
    code = at.value("h")
    if at.host == "player.vimeo.com":
        number = at.part(1) if at.part(0) == "video" else ""
    elif at.part(0) in ("album", "showcase", "groups") and at.part(2) in ("video", "videos"):
        number = at.part(3)
    elif at.part(0) == "channels":
        number = at.part(2)
    else:
        number, code = at.part(0), code or at.part(1)
    return f"{number}-{code}" if _VIMEO_CODE.fullmatch(code) else number


def _dailymotion(at: _Address) -> str:
    if at.host == "dai.ly":
        named = at.part(0)
    elif at.host == "geo.dailymotion.com":
        named = at.value("video") if at.part(0).startswith("player") else ""
    else:
        start = 1 if at.part(0) == "embed" else 0
        named = at.part(start + 1) if at.part(start) == "video" else ""
    return named.split("_", 1)[0]


def _ted(at: _Address) -> str:
    if at.part(0) != "talks":
        return ""
    return at.part(3 if at.part(1) == "lang" else 1).lower()


SITES: dict[str, Site] = {
    "youtube": Site(
        "YouTube", frozenset({"youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"}), _youtube,
        _PROVIDER_ID_RE, lambda id: "https://www.youtube.com/watch?v=" + id,
        "https://www.youtube.com/oembed?format=json&url=", "https://www.youtube.com"),
    "vimeo": Site(
        "Vimeo", frozenset({"vimeo.com", "www.vimeo.com", "player.vimeo.com"}), _vimeo,
        re.compile(r"[0-9]{1,20}(?:-[0-9a-f]{6,20})?"), lambda id: "https://vimeo.com/" + id.replace("-", "/"),
        "https://vimeo.com/api/oembed.json?url=", "https://player.vimeo.com"),
    "dailymotion": Site(
        "Dailymotion", frozenset({"dailymotion.com", "www.dailymotion.com", "geo.dailymotion.com", "dai.ly"}),
        _dailymotion, re.compile(r"[A-Za-z0-9]{1,40}"), lambda id: "https://www.dailymotion.com/video/" + id,
        "https://www.dailymotion.com/services/oembed?format=json&url=", "https://geo.dailymotion.com"),
    "ted": Site(
        "TED", frozenset({"ted.com", "www.ted.com", "embed.ted.com"}), _ted,
        re.compile(r"[a-z0-9_-]{1,200}"), lambda id: "https://www.ted.com/talks/" + id,
        "https://www.ted.com/services/v1/oembed.json?url=", "https://embed.ted.com"),
}


def is_video_id(provider: object, value: object) -> bool:
    """Whether ``value`` is an identifier of something the player of ``provider`` shows."""
    if not isinstance(provider, str) or not isinstance(value, str):
        return False
    source = registry.SOURCES.get(provider)
    if source is not None:
        return source.player is not None and source.is_id(value)
    site = SITES.get(provider)
    return site is not None and bool(site.pattern.fullmatch(value))


def read_video(url: object) -> Optional[tuple[str, str]]:
    """The ``(provider, provider_id)`` an http(s) address names, or None.

    Hosts are compared whole: ``notyoutube.com`` and ``youtube.com.example.org``
    are other sites.
    """
    named = registry.read_address(url)
    if named is not None:
        return named if is_video_id(*named) else None
    try:
        parsed = urlsplit(str(url or "").strip())
        host = (parsed.hostname or "").lower()
        query = parse_qs(parsed.query, keep_blank_values=True)
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    for provider, site in SITES.items():
        if host in site.hosts:
            parts = tuple(part for part in parsed.path.split("/") if part)
            video_id = site.read(_Address(host, parts, query))
            return (provider, video_id) if is_video_id(provider, video_id) else None
    return None


def keeps_doc_type(provider: str) -> bool:
    """Whether what ``provider`` shows can be a book, and so is cited as its document type says."""
    source = registry.SOURCES.get(provider)
    return source is not None and source.keeps_doc_type


#: Every site with a player that PRKS knows.
PLAYER_PROVIDERS = (*SITES, *(source.id for source in registry.SOURCES.values() if source.player is not None))


def is_player_host(host: str) -> bool:
    """Whether ``host`` belongs to a site whose player PRKS knows."""
    return any(host in site.hosts for site in SITES.values()) or \
        any(host in source.hosts for source in registry.SOURCES.values() if source.player is not None)


def player_origins() -> tuple[str, ...]:
    """The only origins that a page of PRKS may frame."""
    return (*(site.player for site in SITES.values()),
            *(source.player.origin for source in registry.SOURCES.values() if source.player is not None))


def oembed_url(provider: str, video_id: str) -> str:
    """The question to the site, built from the identifier alone."""
    site = SITES[provider]
    return site.oembed + quote(site.page(video_id), safe="")
