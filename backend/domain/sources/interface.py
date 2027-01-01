"""What an adapter of an outside source declares and answers (``docs/sources.md``).

A :class:`Source` is data and two functions. The rest of PRKS asks for its
capabilities and never for its name. The rules for addresses are data because
the browser uses the same ones: ``scripts/write_sources.py`` writes them to
``frontend-app/src/domain/generated/sources.ts``.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from typing import Any, Literal, Optional
from urllib.parse import urlsplit

from backend.runtime import outbound

USER_AGENT = "PRKS (outside sources; https://github.com/Fooftilly/PRKS)"

Medium = Literal["book", "video", "audio", "other"]
#: ``automatic``: PRKS may download the PDF. ``by_hand``: a person may, and gives it to PRKS.
Saving = Literal["automatic", "by_hand", "none"]
#: Why PRKS does not save the PDF: the source lends it, keeps it closed, has none, or permits no program to take it;
#: the source does not call it public domain; the item is a whole periodical, and one issue has to be named; the same for
#: a record with several volumes; the source gives the whole PDF to its members only; or it lets people search, but not read.
WhyNot = Literal["", "lent", "closed", "no_pdf", "not_by_program", "not_public", "issue", "volume", "members", "search_only"]
#: Who can read the whole item at the source: everybody, people in the United States only, people elsewhere only, or nobody.
View = Literal["", "full", "us", "not_us", "search"]


class Unavailable(Exception):
    """The source did not answer, or not in a form PRKS reads."""


class Wait(Unavailable):
    """The source, or its limit in PRKS, asks to wait: nothing is asked for ``seconds``."""

    def __init__(self, seconds: float) -> None:
        super().__init__()
        self.seconds = seconds


class NotOffered(Exception):
    """The source does not offer this PDF for download by a program."""


@dataclass(frozen=True)
class AddressRule:
    """One form of address. ``path`` matches the whole path, without the first and the last slash.

    Each part of the path is percent-encoded in one spelling first. ``id`` is
    made of the groups ``{1}``, ``{2}`` … of ``path`` and of ``{query}``, the
    value of the query field ``query``; "&" and ";" end a field. Only what Python and JavaScript read
    alike belongs in a pattern: no named group and no flag.
    """

    path: str
    id: str
    query: str = ""


@dataclass(frozen=True)
class Player:
    """The viewer of the source, for an iframe. The parts of the query stand in this order."""

    #: ``{id}`` is the identifier. Its origin is the only one the player loads from.
    address: str
    #: Added for a whole item, not for one part of it.
    whole: str = ""
    autoplay: str = ""
    #: ``{seconds}`` is the start; "" when the viewer cannot start at a time.
    start: str = ""

    @property
    def origin(self) -> str:
        parts = urlsplit(self.address)
        return f"{parts.scheme}://{parts.netloc}"


@dataclass(frozen=True)
class Pdf:
    #: The name PRKS sends back to take it.
    name: str
    title: str = ""
    #: In bytes, 0 when the source does not say.
    size: int = 0


@dataclass(frozen=True)
class Part:
    """One recording or volume that the player can show alone."""

    #: ``<item>/<part>``, an identifier of the source.
    id: str
    name: str
    title: str = ""
    seconds: Optional[int] = None


@dataclass(frozen=True)
class Item:
    """What a source says about one identifier. All text is plain text."""

    id: str
    medium: Medium
    #: Work fields, as a DOI lookup answers them.
    fields: dict[str, str] = field(default_factory=dict[str, str])
    #: ``public``, a Creative Commons licence such as ``CC BY-NC 4.0``, or the source's own words.
    rights: str = ""
    #: The exact version that ``pdfs`` are of, "" when the source has none.
    version: str = ""
    pages: Optional[int] = None
    parts: tuple[Part, ...] = ()
    pdfs: tuple[Pdf, ...] = ()
    saving: Saving = "none"
    why_not: WhyNot = ""
    #: "" when the source has no such difference between its items.
    view: View = ""
    #: Whether the player shows this item.
    playable: bool = False
    picture_url: str = ""


@dataclass(frozen=True)
class Source:
    id: str
    name: str
    #: Every host an address, the page, the player or a picture of the source can have.
    hosts: tuple[str, ...]
    addresses: tuple[AddressRule, ...]
    #: What a whole identifier looks like.
    pattern: str
    #: The page of an item; ``{id}`` is the identifier.
    page: str
    limit: outbound.Limit
    services: tuple[outbound.Service, ...]
    #: What the source says about an identifier now, None for no such public item.
    describe: Callable[[str], Optional[Item]]
    #: The most the source permits; an :class:`Item` says what is so for it.
    saving: Saving = "none"
    #: The PDF of a ``describe`` answer as a stream. Only with ``automatic``.
    open_pdf: Optional[Callable[[Item, Pdf], AbstractContextManager[outbound.Download]]] = None
    player: Optional[Player] = None
    #: An identifier can be ``<item>/<part>``, and an item holds its parts.
    has_parts: bool = False
    #: Identifiers of another form have another page: each a pattern and a page.
    other_pages: tuple[tuple[str, str], ...] = ()
    #: The name inside a sentence, such as ``the Internet Archive``; "" for ``name``.
    name_in_text: str = ""
    #: The forms that people write without an address, such as ``arXiv:2301.00001``. ``path`` matches the whole text, or the bare DOI in it.
    written: tuple[AddressRule, ...] = ()
    #: What ends an identifier that names one version of the item, as a pattern; "" when there are no versions.
    version: str = ""
    #: An item can be a book or another cited kind, so it keeps a document type of its own.
    keeps_doc_type: bool = False

    def is_id(self, value: object) -> bool:
        return isinstance(value, str) and len(value) <= MAX_ID_CHARS and re.fullmatch(self.pattern, value) is not None

    def item_of(self, identifier: str) -> str:
        """The item an identifier is a part of, or the identifier itself."""
        return identifier.split("/", 1)[0] if self.has_parts else identifier

    def without_version(self, identifier: str) -> str:
        """The identifier that all versions of the item share."""
        return re.sub(f"(?:{self.version})$", "", identifier) if self.version else identifier

    def page_of(self, identifier: str) -> str:
        page = next((page for pattern, page in self.other_pages if re.fullmatch(pattern, identifier)), self.page)
        return page.replace("{id}", identifier)

    def rules(self) -> dict[str, Any]:
        """What the browser needs to read and write addresses without a connection."""
        player = self.player
        return {
            "id": self.id, "name": self.name, "nameInText": self.name_in_text or self.name, "hosts": list(self.hosts),
            "addresses": [{"path": rule.path, "id": rule.id, "query": rule.query} for rule in self.addresses],
            "written": [{"path": rule.path, "id": rule.id} for rule in self.written],
            "pattern": self.pattern, "page": self.page,
            "otherPages": [{"pattern": pattern, "page": page} for pattern, page in self.other_pages], "saving": self.saving, "hasParts": self.has_parts,
            "keepsDocType": self.keeps_doc_type,
            "player": None if player is None else {
                "address": player.address, "whole": player.whole, "autoplay": player.autoplay, "start": player.start},
        }


#: The bound of every identifier: `source_rules.disagreement` reports it
#: exactly, so it must fit the client's durable result. Identifiers are ASCII.
MAX_ID_CHARS = 512
