"""The Internet Archive (#2368): books, films and sound.

One request, ``https://archive.org/metadata/<identifier>``, answers the
record, the rights, the PDFs and the recordings of an item. The archive
answers a download with a redirect to one of its own machines.
"""

from __future__ import annotations

import json
import re
from contextlib import AbstractContextManager
from typing import Any, Optional, cast
from urllib.parse import quote

from backend.domain.sources.interface import (
    MAX_ID_CHARS, USER_AGENT, AddressRule, Item, Medium, Part, Pdf, Player, Source, Unavailable)
from backend.domain.works import lookup
from backend.runtime import outbound

LIMIT = outbound.Limit("archive", at_once=6)
#: The record of a long concert or a much reviewed book has several MB.
METADATA = outbound.Service("Internet Archive", hosts=("archive.org",), timeout_seconds=20,
                            max_answer_bytes=16 * 1024 * 1024, concurrency=4, accept="application/json",
                            user_agent=USER_AGENT, limit=LIMIT)
#: The answer's own length is the bound that `ingest` checks, so none is set here.
DOWNLOAD = outbound.Service("Internet Archive download", hosts=("archive.org",), timeout_seconds=30 * 60,
                            max_answer_bytes=0, concurrency=2, accept="application/pdf", user_agent=USER_AGENT,
                            limit=LIMIT, redirect_to=".archive.org")

_MEDIA: dict[str, Medium] = {"texts": "book", "movies": "video", "audio": "audio", "etree": "audio"}
_PLAYED = {"video": (".mp4", ".webm", ".ogv", ".m4v", ".mov"), "audio": (".mp3", ".ogg", ".oga", ".m4a", ".flac")}


def _part_id(identifier: str, name: str) -> str:
    """The identifier of one file of an item, or "" when it is too long for one."""
    whole = f"{identifier}/{quote(name, safe='/')}"
    return whole if len(whole) <= MAX_ID_CHARS else ""


def _strings(value: object) -> list[str]:
    values = cast(list[Any], value) if isinstance(value, list) else [value]
    return [text for text in (lookup.plain_text(one) for one in values) if text]


def _first(value: object) -> str:
    return next(iter(_strings(value)), "")


def _whole(value: object) -> int:
    text = _first(value)
    return int(text) if text.isascii() and text.isdigit() and len(text) < 16 else 0


def _seconds(value: object) -> Optional[int]:
    """``507.1``, ``08:26`` or ``1:12:14``."""
    text = _first(value)
    if not re.fullmatch(r"(?:\d{1,3}:){0,2}\d{1,7}(?:\.\d+)?", text):
        return None
    total = 0.0
    for part in text.split(":"):
        total = total * 60 + float(part)
    return round(total) or None


_YEARS_OF_LIFE = re.compile(r",\s*(?:approximately |active |ca?\. ?|b\. ?)?\d{3,4}\??-?(?:\s*(?:approximately |ca?\. ?)?\d{3,4}\??)?$")
_FULL_NAME = re.compile(r" ?\([^()]*\)")


def _creators(value: object) -> str:
    """``author_text``. A library's heading adds the years of life and the full given names."""
    names = [_FULL_NAME.sub("", _YEARS_OF_LIFE.sub("", name)).strip() for name in _strings(value)]
    return "; ".join(names) if all(names) and not any(";" in n or n.count(",") > 1 for n in names) else ""


def _published(value: object) -> tuple[str, str]:
    """``(location, publisher)``: library records write ``London : Griffith & Farran``."""
    text = _first(value)
    place, colon, name = text.partition(":")
    if colon and ":" not in name and ";" not in place and place.strip() and name.strip():
        return place.strip().strip("[]"), name.strip()
    return "", text


_LICENCE = re.compile(r"https?://(?:www\.)?creativecommons\.org/(licenses|publicdomain)/([a-z+-]+)(?:/(\d\.\d))?", re.I)


def _rights(meta: dict[str, Any]) -> str:
    found = _LICENCE.match(_first(meta.get("licenseurl")))
    if found:
        kind, name, version = found.groups()
        if kind.lower() == "publicdomain" or name.lower() == "publicdomain":
            return "public"
        return f"CC {name.upper()}{' ' + version if version else ''}"
    if _first(meta.get("possible-copyright-status")).lower().replace("_", " ") in ("not in copyright", "public domain"):
        return "public"
    return (_first(meta.get("rights")) or _first(meta.get("possible-copyright-status")))[:300]


def _fields(meta: dict[str, Any], medium: Medium) -> dict[str, str]:
    location, publisher = _published(meta.get("publisher"))
    day = re.match(r"\d{4}-\d{2}-\d{2}(?!\d)", _first(meta.get("date")))
    year = re.search(r"(?<!\d)\d{4}(?!\d)", _first(meta.get("date")) or _first(meta.get("year")))
    return lookup.kept_fields({
        "title": _first(meta.get("title")), "doc_type": "book" if medium == "book" else "online",
        "author_text": _creators(meta.get("creator")), "publisher": publisher, "location": location,
        "year": year.group() if year else "", "published_date": lookup.whole_day_text(day.group()) if day else "",
        "isbn": _first(meta.get("isbn")) if medium == "book" else "",
    })


def _files(raw: object) -> list[dict[str, Any]]:
    rows = cast(list[Any], raw) if isinstance(raw, list) else []
    return [row for row in rows if isinstance(row, dict) and isinstance(row.get("name"), str) and row["name"]
            and "\x00" not in row["name"]]


def _scan(row: dict[str, Any]) -> str:
    """The scan a PDF shows. The archive names its own copies ``<scan>_bw.pdf`` and ``<scan>_text.pdf``."""
    name = row["name"][:-len(".pdf")]
    return name if _first(row.get("source")) == "original" else re.sub(r"_(?:bw|text)$", "", name)


def _rank(row: dict[str, Any]) -> int:
    return {"Text PDF": 0, "Additional Text PDF": 1}.get(_first(row.get("format")), 2)


def _pdfs(files: list[dict[str, Any]]) -> tuple[Pdf, ...]:
    open_ones = [row for row in files if row["name"].lower().endswith(".pdf")
                 and _first(row.get("private")).lower() != "true" and "encrypted" not in _first(row.get("format")).lower() and _whole(row.get("size"))]
    # A grayscale or older copy of a scan is no second choice beside the one with text.
    best: dict[str, int] = {}
    for row in open_ones:
        best[_scan(row)] = min(_rank(row), best.get(_scan(row), _rank(row)))
    kept = [row for row in open_ones if _rank(row) == best[_scan(row)]]
    return tuple(Pdf(row["name"], _first(row.get("title")), _whole(row.get("size"))) for row in kept)


def _recordings(files: list[dict[str, Any]], medium: Medium, identifier: str) -> tuple[Part, ...]:
    """One entry for each recording: the archive holds several formats of each.

    Its player also plays files that nobody may download. It knows a recording by the name of the file that was uploaded,
    and leaves out an upload the archive made no copy of when it made copies of others.
    """
    endings = _PLAYED.get(medium)
    if endings is None:
        return ()
    uploads = {row["name"]: row for row in files if _first(row.get("source")) != "derivative"}
    alone: dict[str, dict[str, Any]] = {}
    copied: dict[str, dict[str, Any]] = {}
    for row in files:
        if not row["name"].lower().endswith(endings):
            continue
        if row["name"] in uploads:
            alone[row["name"]] = row
        elif _first(row.get("original")) in uploads:
            copied.setdefault(_first(row.get("original")), row)
    return tuple(Part(_part_id(identifier, name), name, _first(uploads[name].get("title")) or _first(row.get("title")),
                      _seconds(row.get("length")))
                 for name, row in sorted((copied or alone).items()) if _part_id(identifier, name))


def describe(identifier: str) -> Optional[Item]:
    body = outbound.fetch(METADATA, "https://archive.org/metadata/" + quote(identifier, safe=""))
    data = json.loads(body.decode("utf-8", errors="replace")) if body is not None else {}
    if not isinstance(data, dict):
        raise Unavailable
    meta = data.get("metadata")
    if data.get("is_dark") or not isinstance(meta, dict) or not meta:
        return None
    medium = _MEDIA.get(_first(meta.get("mediatype")), "other")
    lent = _first(meta.get("access-restricted-item")).lower() == "true"
    closed = lent or bool(data.get("nodownload"))
    files = _files(data.get("files"))
    pdfs = () if closed else _pdfs(files)
    return Item(
        identifier, medium, _fields(meta, medium), _rights(meta),
        pages=(_whole(meta.get("imagecount")) or None) if medium == "book" else None,
        parts=_recordings(files, medium, identifier), pdfs=pdfs, saving="automatic" if pdfs else "none",
        why_not="" if pdfs else "lent" if lent and medium == "book" else "closed" if closed else "no_pdf",
        playable=medium != "other",
        # The cover, which the archive answers without a redirect.
        picture_url="https://archive.org/services/img/" + quote(identifier, safe=""))


def open_pdf(item: Item, pdf: Pdf) -> AbstractContextManager[outbound.Download]:
    return outbound.download(DOWNLOAD, f"https://archive.org/download/{quote(item.id, safe='')}/{quote(pdf.name, safe='/')}")


SOURCE = Source(
    id="archive", name="Internet Archive", hosts=("archive.org", "www.archive.org"),
    addresses=(
        # `/details/<item>/page/n5` is a place in a book, and a download names a file, not a recording to play.
        AddressRule(r"(?:details|embed)/([^/]+)/(?!page(?:/|$))([^/]+(?:/[^/]+)*)", "{1}/{2}"),
        AddressRule(r"(?:details|embed)/([^/]+)(?:/page(?:/.*)?)?", "{1}"),
        AddressRule(r"(?:download|stream)/([^/]+)(?:/.*)?", "{1}"),
    ),
    pattern=r"(?!.*/\.{1,2}(?:/|$))[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)*",
    page="https://archive.org/details/{id}",
    player=Player("https://archive.org/embed/{id}", whole="playlist=1", autoplay="autoplay=1", start="start={seconds}"),
    limit=LIMIT, services=(METADATA, DOWNLOAD), describe=describe, open_pdf=open_pdf,
    name_in_text="the Internet Archive", saving="automatic", has_parts=True, keeps_doc_type=True,
)
