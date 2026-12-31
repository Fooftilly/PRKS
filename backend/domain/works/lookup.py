"""DOI and ISBN metadata lookup (#1597).

One explicit request per call, from the server, to one fixed public
service: Crossref's REST API for a DOI, Open Library's Books API for an
ISBN. :data:`SERVICES` names them; Settings shows the same names. Nothing
here runs on its own: the only caller is ``POST /api/works/lookup``, which
a person's click sends.

The identifier is normalized before anything is sent (``identifiers``), so
only a valid DOI or ISBN reaches the service, percent-encoded into a fixed
URL. Redirects are refused, the answer is bounded in size and time, and it
is read as JSON only. The answer becomes Work fields (the names
``new_work.NEW_WORK_DEFAULTS`` uses), without the identifier looked
up; a field over its stored length is left out. Nothing is written: the person reviews the fields and saves
them through the ordinary edit path.
"""

from __future__ import annotations

import json
import re
import urllib.parse
from dataclasses import dataclass
from datetime import date
from html import unescape
from typing import Any, Callable, Optional, cast

from backend.domain.works import metadata_rules
from backend.domain.works.identifiers import DOI_RE, doi_name, isbn13s, isbn_keys
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event, Outcome
from backend.runtime.socket_deadline import certificate_refused

TIMEOUT_SECONDS = 8
MAX_ANSWER_BYTES = 2 * 1024 * 1024
CONCURRENCY = 4
USER_AGENT = "PRKS (metadata lookup; https://github.com/Fooftilly/PRKS)"
KINDS = ("doi", "isbn")


@dataclass(frozen=True)
class Service:
    name: str
    host: str
    docs: str


SERVICES = {
    "doi": Service("Crossref", "api.crossref.org", "https://www.crossref.org/documentation/retrieve-metadata/rest-api/"),
    "isbn": Service("Open Library", "openlibrary.org", "https://openlibrary.org/dev/docs/api/books"),
}


class LookupRefused(ValueError):
    """A lookup that found nothing to show; ``code`` and ``http_status`` are its answer."""

    def __init__(self, message: str, code: str, http_status: int) -> None:
        super().__init__(message)
        self.code = code
        self.http_status = http_status


#: ``fetch(url)`` answers the body of a 200, ``None`` for a 404, and raises
#: ``OSError`` for anything else (no connection, a timeout, another status).
Fetch = Callable[[str], Optional[bytes]]

OUTBOUND = {
    kind: outbound.Service(service.name, hosts=(service.host,), timeout_seconds=TIMEOUT_SECONDS,
                           max_answer_bytes=MAX_ANSWER_BYTES, concurrency=CONCURRENCY,
                           accept="application/json", user_agent=USER_AGENT)
    for kind, service in SERVICES.items()
}


def fetch(url: str) -> Optional[bytes]:
    """GET ``url`` (one of :data:`SERVICES`) through :func:`backend.runtime.outbound.fetch`."""
    host = urllib.parse.urlsplit(url).hostname
    for service in OUTBOUND.values():
        if host in service.hosts:
            return outbound.fetch(service, url)
    raise ValueError("not a lookup service URL")


def service_url(kind: str, value: str) -> str:
    """The one URL a lookup of ``value`` sends; raises :class:`LookupRefused` for an invalid identifier."""
    url = _identifier_url(kind, value)
    if not outbound.url_fits(url):
        raise LookupRefused("That DOI is too long to look up.", "LOOKUP_INVALID", 400)
    return url


def _identifier_url(kind: str, value: str) -> str:
    if kind == "doi":
        name = doi_name(value.strip())
        if name is None or not DOI_RE.fullmatch(name):
            raise LookupRefused("That is not a DOI. A DOI starts with 10. and a slash.", "LOOKUP_INVALID", 400)
        return "https://api.crossref.org/works/" + urllib.parse.quote(name, safe="")
    if kind == "isbn":
        if len(isbn_keys(value)) != 1:
            raise LookupRefused("That is not one ISBN. An ISBN has 10 or 13 digits.", "LOOKUP_INVALID", 400)
        valid = isbn13s(value)
        if not valid:
            raise LookupRefused("That ISBN's last digit does not match the others. Check it for a typo.",
                                "LOOKUP_INVALID", 400)
        return ("https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys="
                + urllib.parse.quote("ISBN:" + valid[0], safe=":"))
    raise LookupRefused("Look up a DOI or an ISBN.", "LOOKUP_INVALID", 400)


def lookup(kind: str, value: str, fetch_url: Optional[Fetch] = None) -> dict[str, Any]:
    """``{"kind", "service", "fields"}`` for one identifier, from one request (``fetch_url``, else :func:`fetch`)."""
    url = service_url(kind, value)
    service = SERVICES[kind]
    unavailable = LookupRefused(f"{service.name} could not be reached. Try again later.", "LOOKUP_UNAVAILABLE", 502)
    try:
        body = (fetch_url or fetch)(url)
    except OSError as exc:
        if certificate_refused(exc):
            security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="lookup_tls")
        raise unavailable from None
    not_found = LookupRefused(f"{service.name} has no record for that {kind.upper()}.", "LOOKUP_NOT_FOUND", 404)
    if body is None:
        raise not_found
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise unavailable from None
    fields = _crossref(data) if kind == "doi" else _open_library(data)
    if fields is None:
        raise not_found
    kept = kept_fields(fields)
    if "title" not in kept:
        raise not_found
    return {"kind": kind, "service": {"name": service.name, "host": service.host}, "fields": kept}


def _fits(name: str, value: str) -> bool:
    if "\x00" in value:
        return False
    if name == "doc_type" or name not in metadata_rules.SYNCED_FIELDS:
        return True
    return bool(metadata_rules.is_valid_field_value(name, value))


def _text(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value)).strip() if isinstance(value, (str, int)) else ""


def plain_text(value: object) -> str:
    """One line of plain text of a value from an outside record."""
    return _markup(value) if isinstance(value, str) else _text(value)


_YEARS_OF_LIFE = re.compile(r",\s*(?:approximately |active |ca?\. ?|b\. ?)?\d{3,4}\??-?(?:\s*(?:approximately |ca?\. ?)?\d{3,4}\??)?$")
_FULL_NAME = re.compile(r"\s*\([^()]*\)")


def creators(named: list[str]) -> str:
    """``author_text`` of the headings of a library, which add the years of life and the full given names."""
    names = [_FULL_NAME.sub("", _YEARS_OF_LIFE.sub("", name)).strip() for name in named]
    return "; ".join(names) if all(names) and not any(";" in n or n.count(",") > 1 for n in names) else ""


def kept_fields(fields: dict[str, str]) -> dict[str, str]:
    """The fields a Work can hold: a value that is empty or too long is left out."""
    return {name: text for name, text in fields.items() if text and _fits(name, text)}


def _first(value: Any) -> str:
    if isinstance(value, list) and value:
        return _text(cast(list[Any], value)[0])
    return _text(value)


def _dict(value: Any) -> dict[str, Any]:
    return cast(dict[str, Any], value) if isinstance(value, dict) else {}


def _list(value: Any) -> list[Any]:
    return cast(list[Any], value) if isinstance(value, list) else []


_CROSSREF_TYPES = {
    "journal-article": "article", "book": "book", "monograph": "book", "edited-book": "book",
    "reference-book": "book", "book-chapter": "incollection", "book-section": "incollection",
    "book-part": "incollection", "reference-entry": "incollection", "proceedings-article": "inproceedings",
    "proceedings": "proceedings", "report": "techreport", "dissertation": "phdthesis",
    "posted-content": "unpublished",
}
_TAG_RE = re.compile(r"<[^>]*>")


def _markup(value: str, between: str = "") -> str:
    """Plain text of a Crossref value that may hold JATS or HTML markup. A tag inside a
    title is inline (``CO<sub>2</sub>``), so it leaves nothing; between an abstract's
    paragraphs it leaves a space."""
    return _text(unescape(_TAG_RE.sub(between, value)))


def _credit(family: str, given: str = "") -> Optional[str]:
    """One name as ``author_text`` holds it: ``Family, Given``, or a family name alone
    with a trailing comma when it has several words; None when a part holds "," or ";"."""
    if any(char in part for part in (family, given) for char in ",;"):
        return None
    if family and given:
        return f"{family}, {given}"
    return f"{family}," if " " in family else family


def _credits(names: list[Optional[str]]) -> str:
    """``author_text`` of ``names``; "" when one of them cannot be held."""
    if any(name is None for name in names):
        return ""
    return "; ".join(name for name in names if name)


def _crossref_name(person: dict[str, Any]) -> Optional[str]:
    family, given = _text(person.get("family")), _text(person.get("given"))
    if family:
        return _credit(family, given)
    # A given name alone, or an organization's name: all of it is the name CSL cites.
    return _credit(given or _text(person.get("name")))


def _open_library_name(name: str) -> Optional[str]:
    """An Open Library author: ``Given Family`` as written, or ``Family, Given`` with one comma."""
    if ";" in name or name.count(",") > 1:
        return None
    return name


def _crossref(data: Any) -> Optional[dict[str, str]]:
    message = _dict(_dict(data).get("message"))
    if not message:
        return None
    fields: dict[str, str] = {
        "title": _markup(_first(message.get("title"))),
        "doc_type": _CROSSREF_TYPES.get(_text(message.get("type")), "misc"),
        "author_text": _credits([_crossref_name(_dict(p)) for p in _list(message.get("author"))]),
        "journal": _markup(_first(message.get("container-title"))),
        "publisher": _text(message.get("publisher")),
        "location": _text(message.get("publisher-location")),
        "volume": _text(message.get("volume")),
        "issue": _text(message.get("issue")),
        "pages": _text(message.get("page")),
        "edition": _text(message.get("edition-number")),
        "isbn": _first(message.get("ISBN")),
        "abstract": _markup(str(message.get("abstract") or ""), between=" "),
    }
    subtitle = _markup(_first(message.get("subtitle")))
    if fields["title"] and subtitle:
        fields["title"] = f"{fields['title']}: {subtitle}"
    date_parts = _list(_dict(message.get("issued")).get("date-parts"))
    parts = [part for part in _list(date_parts[0]) if isinstance(part, int)] if date_parts else []
    if parts:
        fields["year"] = str(parts[0])
        day = _whole_day(parts[0], parts[1], parts[2]) if len(parts) >= 3 else ""
        if day:
            fields["published_date"] = day
        elif len(parts) >= 2 and 1 <= parts[1] <= 12:
            # A month without a day is the Year "YYYY-MM", as the citation import stores it.
            fields["year"] = f"{parts[0]:04d}-{parts[1]:02d}"
    return fields


def _whole_day(year: int, month: int, day: int) -> str:
    """``YYYY-MM-DD``, the form the published date is stored in, or "" for no calendar day."""
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return ""


def whole_day_text(day: str) -> str:
    """``YYYY-MM-DD`` when that day exists, else ""."""
    year, month, number = day.split("-")
    return _whole_day(int(year), int(month), int(number))


_YEAR_RE = re.compile(r"\b(\d{4})\b")


def _open_library(data: Any) -> Optional[dict[str, str]]:
    records = list(_dict(data).values())
    if len(records) != 1:
        return None
    record = _dict(records[0])
    if not record:
        return None
    title = _text(record.get("title"))
    subtitle = _text(record.get("subtitle"))
    publishers = _list(record.get("publishers"))
    year = _YEAR_RE.search(_text(record.get("publish_date")))
    return {
        "title": f"{title}: {subtitle}" if title and subtitle else title,
        "doc_type": "book",
        "author_text": _credits([_open_library_name(_text(_dict(a).get("name"))) for a in _list(record.get("authors"))]),
        "publisher": _text(_dict(publishers[0]).get("name")) if publishers else "",
        # location is a "; " list: a place holding ";" would read as several.
        "location": "; ".join(name for name in (_text(_dict(p).get("name")) for p in _list(record.get("publish_places")))
                              if name and ";" not in name),
        "year": year.group(1) if year else "",
    }
