"""The video sites PRKS knows: which addresses name a video, and which video.

A video is ``provider`` and ``provider_id``, read from an address by this one
parser. ``frontend-app/src/domain/video-sites.ts`` holds the same rules for the
browser, and ``tests/fixtures/video_sites.json`` checks both. Every address
PRKS sends or loads (the page, the oEmbed question, the player) is built from
the identifier, never copied from what a person or a site gave.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Optional
from urllib.parse import parse_qs, quote, unquote, urlsplit

#: The bound of every identifier: `source_rules.disagreement` reports it
#: exactly, so it must fit the client's durable result. Identifiers are ASCII;
#: `%` is only in the file names of the Internet Archive, always as `_name` writes it.
MAX_PROVIDER_ID_CHARS = 512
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
    #: Where the site answers what a video is called; the page's address follows, encoded. "" for no such answer.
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


def _name(part: str) -> str:
    """One part of a path in the one spelling both parsers use, or ""."""
    try:
        return quote(unquote(part, errors="strict"), safe="")
    except UnicodeError:
        return ""


def _archive(at: _Address) -> str:
    """``<item>``, or ``<item>/<file>`` for one recording of several."""
    if at.part(0) not in ("details", "embed", "download", "stream") or not at.part(1):
        return ""
    names = [_name(part) for part in at.parts[2:]]
    # `/details/<item>/page/n5` is a place in a book, and a download names a file, not a recording to play.
    if not names or names[0] == "page" or at.part(0) in ("download", "stream"):
        return at.part(1)
    return "/".join((at.part(1), *names)) if all(names) else ""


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
    # Also books and sound. `internet_archive` reads its records; it has no oEmbed.
    "archive": Site(
        "Internet Archive", frozenset({"archive.org", "www.archive.org"}), _archive,
        re.compile(r"(?=.{1,%d}\Z)(?!.*/\.{1,2}(?:/|\Z))[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/(?:[A-Za-z0-9._~-]|%%[0-9A-F]{2})+)*" % MAX_PROVIDER_ID_CHARS),
        lambda id: "https://archive.org/details/" + id, "", "https://archive.org"),
}


def is_video_id(provider: object, value: object) -> bool:
    """Whether ``value`` is an identifier of a video on the site ``provider``."""
    site = SITES.get(provider) if isinstance(provider, str) else None
    return site is not None and isinstance(value, str) and bool(site.pattern.fullmatch(value))


def read_video(url: object) -> Optional[tuple[str, str]]:
    """The ``(provider, provider_id)`` an http(s) address names, or None.

    Hosts are compared whole: ``notyoutube.com`` and ``youtube.com.example.org``
    are other sites.
    """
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


def oembed_url(provider: str, video_id: str) -> str:
    """The question to the site, built from the identifier alone."""
    site = SITES[provider]
    return site.oembed + quote(site.page(video_id), safe="")
