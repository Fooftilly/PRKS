"""The outside sources of PRKS, and the questions the rest of the server asks them.

A new source is one module and one line in :data:`SOURCES`
(``docs/sources.md``).
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Optional
from urllib.parse import parse_qs, quote, unquote, urlsplit

from backend.domain.sources import arxiv, gallica, hathitrust, internet_archive
from backend.domain.sources.interface import Item, NotOffered, Source, Unavailable, Wait
from backend.domain.works.identifiers import doi_key
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event, Outcome
from backend.runtime.socket_deadline import certificate_refused

LOGGER = logging.getLogger("prks.sources")

SOURCES: dict[str, Source] = {
    source.id: source for source in (internet_archive.SOURCE, arxiv.SOURCE, gallica.SOURCE, hathitrust.SOURCE)}


def _part(text: str) -> str:
    """One part of a path in the one spelling both parsers use, or ""."""
    try:
        return quote(unquote(text, errors="strict"), safe="")
    except UnicodeError:
        return ""


def limit_of(address: str) -> Optional[outbound.Limit]:
    """The limit of the source that ``address`` is at, so that a picture counts as a request to it."""
    try:
        host = urlsplit(address.strip()).hostname
    except ValueError:
        return None
    return next((one.limit for one in SOURCES.values() if host in one.hosts), None)


def read_address(address: object) -> Optional[tuple[str, str]]:
    """The ``(source, identifier)`` an http(s) address names, or None. Hosts are compared whole."""
    try:
        parsed = urlsplit(str(address or "").strip())
        host = (parsed.hostname or "").lower()
        query = parse_qs(parsed.query.replace(";", "&"), keep_blank_values=True)
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    source = next((one for one in SOURCES.values() if host in one.hosts), None)
    if source is None:
        return None
    path = "/".join(_part(part) for part in parsed.path.split("/") if part)
    for rule in source.addresses:
        match = re.fullmatch(rule.path, path)
        if match is None:
            continue
        found = {str(number): text or "" for number, text in enumerate(match.groups(), 1)}
        found["query"] = (query.get(rule.query) or [""])[0].strip()
        identifier = re.sub(r"\{(\w+)\}", lambda named, found=found: found.get(named[1], ""), rule.id)
        return (source.id, identifier) if source.is_id(identifier) else None
    return None


def read_doi(value: object) -> Optional[tuple[str, str]]:
    """The ``(source, identifier)`` of a DOI that a source gives to its own items, in any spelling, or None."""
    doi = doi_key(value)
    if doi is None:
        return None
    for source in SOURCES.values():
        for rule in source.written:
            match = re.fullmatch(rule.path, doi)
            if match is not None:
                identifier = re.sub(r"\{(\w+)\}", lambda named, match=match: match[int(named[1])] or "", rule.id)
                return (source.id, identifier) if source.is_id(identifier) else None
    return None


_BUSY_SECONDS = 30.0


def _ask_failed(exc: Exception) -> Unavailable:
    if certificate_refused(exc):
        security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="source_tls")
    if isinstance(exc, outbound.Paused):
        return Wait(exc.seconds)
    # Every place of the limit was in use for the whole wait, such as by a long download.
    return Wait(_BUSY_SECONDS) if isinstance(exc, outbound.Busy) else Unavailable()


def describe(source: Source, identifier: str) -> Optional[Item]:
    """What the source says about the item of ``identifier``; None when it has no such public item."""
    try:
        found = source.describe(source.item_of(identifier))
    except (OSError, ValueError, RecursionError) as exc:
        raise _ask_failed(exc) from None
    if found is not None and found.picture_url and urlsplit(found.picture_url).hostname not in source.hosts:
        raise Unavailable
    return found


@dataclass(frozen=True)
class SavedFrom:
    """Where a saved PDF came from, as the source stated it at that time."""

    source: str
    id: str
    version: str = ""
    rights: str = ""

    def is_of(self, provider: object, identifier: object) -> bool:
        """Whether ``identifier`` of ``provider`` is the item this PDF is of, or a part of it."""
        source = SOURCES.get(self.source)
        return source is not None and provider == source.id and isinstance(identifier, str) \
            and source.item_of(identifier) == source.item_of(self.id)

    def columns(self) -> dict[str, Optional[str]]:
        """The columns of ``prks.assets`` that say it."""
        return {"origin_source": self.source, "origin_ref": self.id, "origin_url": SOURCES[self.source].page_of(self.id),
                "origin_version": self.version or None, "origin_rights": self.rights or None}


def stated(source: str, identifier: str, version: str, rights: str) -> SavedFrom:
    """Where a person says a PDF is from: only for a source that lets no program take it. ``ValueError`` otherwise."""
    known = SOURCES.get(source)
    if known is None or known.saving != "by_hand" or not known.is_id(identifier) or "\x00" in version + rights:
        raise ValueError("saved_from names no item of a source whose PDFs are saved by hand.")
    return SavedFrom(known.id, identifier, " ".join(version.split()), " ".join(rights.split()))


NOT_SAVED_FROM: dict[str, Optional[str]] = {
    "origin_source": None, "origin_ref": None, "origin_url": None, "origin_version": None, "origin_rights": None}


@contextmanager
def take_pdf(source: Source, identifier: str, name: str) -> Iterator[tuple[outbound.Download, SavedFrom]]:
    """The PDF ``name`` of an item as a stream, and where it is from.

    The source is asked again first, so only what it offers now is
    downloaded, whatever a browser sent. Raises :class:`NotOffered` for
    anything else and :class:`Unavailable` when the source does not answer.
    A stream that breaks raises :class:`outbound.DownloadBroken`.
    """
    if source.saving != "automatic" or source.open_pdf is None:
        raise NotOffered
    found = describe(source, identifier)
    pdf = next((one for one in found.pdfs if one.name == name), None) if found is not None else None
    if found is None or pdf is None or found.saving != "automatic":
        raise NotOffered
    try:
        opened = source.open_pdf(found, pdf)
        stream = opened.__enter__()
    except (OSError, ValueError) as exc:
        raise _ask_failed(exc) from None
    try:
        yield stream, SavedFrom(source.id, found.id, found.version, found.rights)
    finally:
        opened.__exit__(None, None, None)
