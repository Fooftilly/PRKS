"""Which service an address or a number belongs to, whether it is well formed, and its one spelling.

``schemes.json`` holds the services as data. The browser reads the same data
(``frontend-app/src/domain/identifier-schemes.ts``, written by
``scripts/write_sources.py``), and ``tests/fixtures/identifiers.json`` holds
the cases that both sides must read alike.

Each entry of ``schemes.json``:

``key``, ``for``
    The stable name, and what the number is for: ``person`` or ``file``.
``pattern``
    A whole number in its one spelling.
``address``
    The page of a number. ``{0}`` is the number, ``{1}`` … are the groups of ``pattern``.
``addresses``
    What the service's addresses look like: ``at`` matches ``host/path`` with
    the path percent-decoded, and ``id`` is made of its groups and of
    ``{query}``, the value of the query field ``query``.
``labels``
    Words that can stand before a number, such as ``doi:``.
``bare``
    Which numbers name the service without a label; "" when a number alone says nothing.
``check``
    The rule of the last digit.
``docs``
    Where the service, or Wikidata for a service without a description, describes the number.

A pattern uses only what Python and JavaScript read alike: ``[0-9]`` for a
digit, no flag and no named group. The first entry that fits wins, so
``orcid``, whose numbers are a part of the ISNI numbers, stands before ``isni``.

``web`` is every other address. :func:`recognize` never answers it: an
address of no known service is for the caller to keep or to refuse.
"""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote, unquote

from backend.domain.works.identifiers import isbn13s

#: Longer text or a longer page is no identifier. The limit keeps every pattern fast.
MAX_CHARS = 2048
WEB = "web"


@dataclass(frozen=True)
class Address:
    at: re.Pattern[str]
    id: str
    query: str


@dataclass(frozen=True)
class Scheme:
    key: str
    kind: str
    pattern: re.Pattern[str]
    address: str
    addresses: tuple[Address, ...]
    labels: tuple[str, ...]
    bare: Optional[re.Pattern[str]]
    check: str


def rules() -> list[dict[str, Any]]:
    return json.loads(Path(__file__).with_name("schemes.json").read_text(encoding="utf-8"))


def _scheme(rule: dict[str, Any]) -> Scheme:
    return Scheme(
        key=rule["key"], kind=rule["for"], pattern=re.compile(rule["pattern"]), address=rule["address"],
        addresses=tuple(Address(re.compile(one["at"]), one["id"], one["query"]) for one in rule["addresses"]),
        labels=tuple(rule["labels"]), bare=re.compile(rule["bare"]) if rule["bare"] else None, check=rule["check"])


SCHEMES = {rule["key"]: _scheme(rule) for rule in rules()}

#: Controls, lone surrogates, and signs that are invisible or turn the direction of text.
_HIDDEN = re.compile("[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ud800-\udfff]")
_SPACES = " \t\r\n\u00a0"
_SEPARATORS = re.compile("[- \u00a0\u2010-\u2015]")
_ADDRESS = re.compile(r"(?:[Hh][Tt][Tt][Pp][Ss]?://)?([A-Za-z0-9.-]+)(?::(?:80|443))?/([^?#\\]*)(?:\?([^#]*))?(?:#.*)?")
_WEB = re.compile(r"([Hh][Tt][Tt][Pp][Ss]?)://([^/?#@\\:\[\]<>^|%\s.]+(?:\.[^/?#@\\:\[\]<>^|%\s.]+)*\.?)(:[0-9]{1,5})?([/?#]\S*)?")
#: A host that ends like this is an IPv4 address or, for a browser, no address at all.
_NUMERIC = re.compile(r"(?:.*\.)?(?:[0-9]+|0x[0-9a-f]*)\.?")
_BYTE = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"
_IPV4 = re.compile(rf"{_BYTE}(?:\.{_BYTE}){{3}}\.?")
_ISBN = re.compile("[0-9]{9}[0-9Xx]|97[89][0-9]{10}")
#: A browser opens another path than such an address names.
_STEP = re.compile(r"(?:^|/)(?:\.|%2[Ee]){1,2}(?:/|$)")
#: A browser would leave out a part `.` or `..` of a path, so the slash before it is no separator.
_DOT_PART = re.compile(r"/(?=\.\.?(?:/|$))")
_BAD_ESCAPE = re.compile("%(?![0-9A-Fa-f]{2})")
_LABEL_END = re.compile("[ \u00a0]*:[ \u00a0]*|[ \u00a0]+")
_PLACE = re.compile(r"\{(\w+)\}")
_UPPER = str.maketrans("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _clean(text: str) -> str:
    """``text`` without space at its ends; "" when it can be no identifier."""
    if len(text) > MAX_CHARS:
        return ""
    kept = text.strip(_SPACES)
    return "" if _HIDDEN.search(kept) else kept


def _decoded(text: str) -> str:
    """``text`` percent-decoded once; "" when that is no text or hides a sign."""
    if _BAD_ESCAPE.search(text):
        return ""
    try:
        plain = unquote(text, errors="strict")
    except UnicodeDecodeError:
        return ""
    return "" if _HIDDEN.search(plain) else plain


def _field(query: str, name: str) -> str:
    for part in query.split("&"):
        key, _, value = part.partition("=")
        if key == name:
            return _decoded(value.replace("+", " "))
    return ""


def _isbn(text: str) -> str:
    digits = _SEPARATORS.sub("", text)
    found = isbn13s(digits) if _ISBN.fullmatch(digits) else []
    return found[0] if found else ""


def _arxiv(text: str) -> str:
    """Without the version and the subject class: arXiv answers ``math.GT/0309136`` with ``math/0309136``."""
    text = re.sub(r" ?\[[A-Za-z.-]+\]$", "", text)
    return re.sub(r"\.[a-z]{2}/", "/", re.sub(r"[Vv][0-9]+$", "", text).translate(_LOWER), count=1)


def _wikipedia(text: str) -> str:
    language, _, title = unicodedata.normalize("NFC", text).partition(":")
    title = re.sub("[_ \u00a0]+", "_", title).strip("_")
    language = language.translate(_LOWER)
    # A capital letter can join the mark after it.
    return unicodedata.normalize("NFC", f"{language}:{_capital(title[:1], language)}{title[1:]}")


def _capital(letter: str, language: str) -> str:
    """The first letter of a title as Wikipedia writes it: one letter stays one, and Georgian has no capitals."""
    if letter == "i" and language in ("az", "tr"):
        return "\u0130"
    upper = letter.upper()
    return letter if len(upper) != 1 or "\u10d0" <= letter <= "\u10ff" else upper


def _loc(text: str) -> str:
    """The Library of Congress prints ``n 79-21164`` for ``n79021164``."""
    text = re.sub("[ \u00a0]", "", text).translate(_LOWER)
    parts = re.fullmatch(r"([a-z]+)([0-9]{2}|[0-9]{4})-([0-9]{1,6})", text)
    return f"{parts[1]}{parts[2]}{parts[3].zfill(6)}" if parts else text


def _spelled(key: str, text: str) -> str:
    match key:
        case "doi":
            return text.lower()
        case "isbn":
            return _isbn(text)
        case "arxiv":
            return _arxiv(text)
        case "wikipedia":
            return _wikipedia(text)
        case "loc":
            return _loc(text)
        case "orcid":
            digits = _SEPARATORS.sub("", text).translate(_UPPER)
            return "-".join(digits[at:at + 4] for at in range(0, len(digits), 4))
        case "isni":
            return _SEPARATORS.sub("", text).translate(_UPPER)
        case "wikidata" | "openalex":
            return text.translate(_UPPER)
        case "sep" | "iep" | "philpeople":
            return text.translate(_LOWER)
        case _:
            return text


def _mod_11_2(digits: str) -> bool:
    """ISO 7064 MOD 11-2: finds each wrong digit and each swap of two neighbours."""
    total = 0
    for digit in digits[:-1]:
        total = (total + int(digit)) * 2
    return "0123456789X"[(12 - total % 11) % 11] == digits[-1]


def _number(scheme: Scheme, text: str) -> Optional[str]:
    number = _spelled(scheme.key, text)
    if not scheme.pattern.fullmatch(number):
        return None
    if scheme.check == "mod11-2" and not _mod_11_2(number.replace("-", "")):
        return None
    return number if len(_page(scheme, number)) <= MAX_CHARS else None


def _page(scheme: Scheme, number: str) -> str:
    found = scheme.pattern.fullmatch(number)
    assert found is not None
    return _filled(scheme.address, {at: _DOT_PART.sub("%2F", quote(value, safe="/:!'()*~")) for at, value in _groups(found).items()})


def _filled(template: str, values: dict[str, str]) -> str:
    return _PLACE.sub(lambda place: values.get(place[1], ""), template)


def _groups(match: re.Match[str]) -> dict[str, str]:
    return {str(at): match[at] or "" for at in range(len(match.groups()) + 1)}


def _in_address(text: str) -> Optional[tuple[str, str]]:
    """The service of an address and the number in it, which can be none of the service's."""
    parts = _ADDRESS.fullmatch(text)
    path = _decoded(parts[2]) if parts and not _STEP.search(parts[2]) else ""
    if not parts or not path:
        return None
    place = f"{parts[1].translate(_LOWER)}/{path}"
    for scheme in SCHEMES.values():
        for address in scheme.addresses:
            found = address.at.fullmatch(place)
            if found:
                query = _field(parts[3] or "", address.query) if address.query else ""
                return scheme.key, _filled(address.id, {**_groups(found), "query": query})
    return None


def _labelled(scheme: Scheme, text: str) -> str:
    """What stands after a label of ``scheme``; "" without one."""
    lowered = text.translate(_LOWER)
    for label in scheme.labels:
        end = _LABEL_END.match(text, len(label)) if lowered.startswith(label) else None
        if end:
            return text[end.end():]
    return ""


def _web(text: str) -> Optional[str]:
    parts = _WEB.fullmatch(text)
    if not parts:
        return None
    scheme, host, port, rest = parts[1].translate(_LOWER), parts[2].translate(_LOWER), parts[3] or "", parts[4] or ""
    if int(port[1:] or 0) > 65535 or (_NUMERIC.fullmatch(host) and not _IPV4.fullmatch(host)):
        return None
    if port == {"http": ":80", "https": ":443"}[scheme]:
        port = ""
    return f"{scheme}://{host}{port}{rest if rest.startswith('/') else '/' + rest}"


def recognize(text: str) -> Optional[tuple[str, str]]:
    """The service and the number that ``text`` names as an address, with a label or alone."""
    text = _clean(text)
    if not text:
        return None
    linked = _in_address(text)
    if linked:
        number = _number(SCHEMES[linked[0]], linked[1])
        return (linked[0], number) if number else None
    for scheme in SCHEMES.values():
        rest = _labelled(scheme, text)
        number = _number(scheme, rest) if rest else None
        if number:
            return scheme.key, number
    for scheme in SCHEMES.values():
        number = _number(scheme, text) if scheme.bare else None
        if number and scheme.bare and scheme.bare.fullmatch(number):
            return scheme.key, number
    return None


def normalize(service: str, number: str) -> Optional[str]:
    """The one spelling of a number, or of an address, of ``service``; None when it is not well formed."""
    text = _clean(number)
    if not text:
        return None
    if service == WEB:
        return _web(text)
    scheme = SCHEMES[service]
    linked = _in_address(text)
    if linked:
        return _number(scheme, linked[1]) if linked[0] == service else None
    return _number(scheme, _labelled(scheme, text) or text)


def address(service: str, number: str) -> Optional[str]:
    """The page of a number at ``service``; None when the number is not well formed."""
    spelled = normalize(service, number)
    if spelled is None or service == WEB:
        return spelled
    return _page(SCHEMES[service], spelled)
