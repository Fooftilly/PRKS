"""HathiTrust, the shared digital library of many research libraries.

The rules, as known on 2026-12-31 (hathitrust.org/acceptable-use and
hathitrust.org/bib_api): programs may ask the Bibliographic API for single
records and may not download pages, text or PDFs. So PRKS asks only that API,
shows no picture of a page, and a person downloads the PDF. The pages of the
site block programs, so nothing here reads them.
"""

from __future__ import annotations

import json
import re
from typing import Any, Optional, cast
from urllib.parse import quote
from xml.etree.ElementTree import Element  # nosec B405 - a type; `records.xml_root` parses

from backend.domain.sources.interface import USER_AGENT, AddressRule, Item, Medium, Source, View, WhyNot
from backend.domain.sources.records import xml_root
from backend.domain.works import lookup
from backend.runtime import outbound

# The API names no number. It is for single questions, so PRKS asks slowly.
LIMIT = outbound.Limit("hathitrust", at_once=1, seconds_between=1)
#: The record of a journal lists each of its volumes: that of Nature, with 1,330 volumes, has 1 MiB.
RECORD = outbound.Service("HathiTrust", hosts=("catalog.hathitrust.org",), timeout_seconds=20, max_answer_bytes=8 * 1024 * 1024,
                          concurrency=1, accept="application/json", user_agent=USER_AGENT, limit=LIMIT)

_MARC = "{http://www.loc.gov/MARC21/slim}"

#: The rights codes that open a volume outside one country or the other. Any other code says it in `usRightsString`.
_VIEWS: dict[str, View] = {"pdus": "us", "icus": "not_us"}
_RIGHTS = {
    "pd": "public", "cc-zero": "public", "pdus": "Public domain in the United States", "ic": "In copyright", "op": "In copyright",
    "icus": "In copyright in the United States", "ic-world": "In copyright, open by permission", "orph": "In copyright",
}


def _objects(value: Any) -> list[dict[str, Any]]:
    """The JSON objects of a list."""
    return [cast(dict[str, Any], one) for one in cast(list[Any], value) if isinstance(one, dict)] if isinstance(value, list) else []


def _parts(record: Element, tag: str) -> list[dict[str, str]]:
    """Each field ``tag`` of a MARC record, with the first of each of its parts."""
    out: list[dict[str, str]] = []
    for one in record.findall(f"{_MARC}datafield[@tag='{tag}']"):
        parts: dict[str, str] = {}
        for part in one.findall(_MARC + "subfield"):
            parts.setdefault(part.get("code") or "", " ".join((part.text or "").split()))
        out.append(parts)
    return out


def _control(record: Element, tag: str) -> str:
    return record.findtext(f"{_MARC}controlfield[@tag='{tag}']") or ""


def _bare(text: str) -> str:
    """A part without the signs that a catalog writes before the next part."""
    return text.strip(" ,:;/=")


def _ended(text: str) -> str:
    """A name or a title without the stop that ends the field, but with that of an initial or "Jr."."""
    return re.sub(r"(?<=[^ .]{3})\.$", "", _bare(text))


def _names(record: Element, tag: str) -> list[str]:
    """The name of each field ``tag``, with the number of a ruler or the offices below a government, which stand in ``b``."""
    return [_ended(" ".join(" ".join((part.text or "").split()) for part in one.findall(_MARC + "subfield") if part.get("code") in ("a", "b")))
            for one in record.findall(f"{_MARC}datafield[@tag='{tag}']")]


def _authors(record: Element) -> str:
    names = _names(record, "100")
    names += [name for name, one in zip(_names(record, "700"), _parts(record, "700"), strict=True) if one.get("4") == "aut" or re.match(r"(?:joint )?author\b", one.get("e", ""))]
    if not any(names):
        names = _names(record, "110")
    return "" if any(";" in name for name in names) else "; ".join(dict.fromkeys(filter(None, names)))


def _year(record: Element, volume: str) -> str:
    """The year of the volume, only when the record has one."""
    fixed = _control(record, "008")
    # s: one date, t: with that of the copyright, r: of a reprint, e: with the day.
    if fixed[6:7] not in ("s", "t", "r", "e") or not re.fullmatch(r"[0-9]{4}", fixed[7:11]):
        return ""
    printed = " ".join(one.get("c", "") for one in [*_parts(record, "260"), *_parts(record, "264")])
    return "" if volume and re.search(r"[0-9]{4} ?-", printed) else fixed[7:11]


def _pages(record: Element) -> Optional[int]:
    found = [match for one in _parts(record, "300") for match in re.findall(r"([0-9]{1,5}) p(?:ages?)?\b(?!\.? ?l)", one.get("a", ""))]
    return int(found[0]) if len(found) == 1 else None


def _kind(record: Element) -> tuple[Medium, str]:
    """The medium and the document type, from the kind of record and whether it is a journal."""
    leader = record.findtext(_MARC + "leader") or ""
    if leader[6:7] == "t":
        return "other", "unpublished"
    return ("book", "book") if leader[6:7] == "a" and leader[7:8] in ("a", "c", "d", "m") else ("other", "misc")


def _fields(record: Element, volume: str, doc_type: str) -> dict[str, str]:
    title = next(iter(_parts(record, "245")), {})
    named = _ended(" ".join(filter(None, (title.get(part, "") for part in "anpb"))))
    printed = next(iter([*_parts(record, "260"), *_parts(record, "264")]), {})
    place, publisher = (_bare(re.sub(r"[\[\]]", "", printed.get(part, ""))) for part in "ab")
    isbn = next((one["a"].split(" ")[0] for one in _parts(record, "020") if one.get("a")), "")
    return lookup.kept_fields({
        "title": ", ".join(filter(None, (named, volume))), "doc_type": doc_type, "author_text": _authors(record),
        # "S.l." and "s.n." say that the book names no place and no publisher.
        "publisher": "" if re.fullmatch(r"s\. ?n\.?", publisher, re.I) else publisher,
        "location": "" if re.fullmatch(r"s\. ?l\.?", place, re.I) else place,
        "year": _year(record, volume), "isbn": "" if volume else isbn,
    })


def _rights(code: str) -> str:
    licence = re.fullmatch(r"cc-([a-z-]+)-([0-9]\.[0-9])", code)
    return f"CC {licence[1].upper()} {licence[2]}" if licence else _RIGHTS.get(code, "")


def describe(identifier: str) -> Optional[Item]:
    by_record = identifier.isdigit()
    body = outbound.fetch(RECORD, "https://catalog.hathitrust.org/api/volumes/full/"
                          + ("recordnumber/" if by_record else "htid/") + quote(identifier, safe="/:") + ".json")
    if body is None:
        return None
    said = json.loads(body)
    if not isinstance(said, dict):
        raise ValueError("no record")
    answer = cast(dict[str, Any], said)
    volumes = [one for one in _objects(answer.get("items")) if SOURCE.is_id(one.get("htid"))]
    if not volumes and not answer.get("records") and not answer.get("items"):
        return None
    if by_record:
        # A record of one volume is that volume.
        volume = volumes[0] if len(volumes) == 1 else None
    else:
        volume = next((one for one in volumes if one["htid"] == identifier), None)
        if volume is None:
            raise ValueError("another item")
    number = str(volume.get("fromRecord")) if volume else identifier.zfill(9)
    known = cast(dict[str, Any], answer["records"]).get(number) if isinstance(answer.get("records"), dict) else None
    if not isinstance(known, dict):
        raise ValueError("no record")
    record = xml_root(str(cast(dict[str, Any], known).get("marc-xml") or "").encode()).find(_MARC + "record")
    if record is None or _control(record, "001").strip() != number:
        raise ValueError("another record")
    medium, doc_type = _kind(record)
    if volume is None:
        return Item(number, medium, _fields(record, "", doc_type), why_not="volume")
    name, code = str(volume["htid"]), str(volume.get("rightsCode") or "")
    numbered = lookup.plain_text(volume.get("enumcron") or "")
    view: View = _VIEWS.get(code) or ("full" if volume.get("usRightsString") == "Full view" else "search")
    digitized = next((one.get("s", "") for one in _parts(record, "974") if one.get("u") == name), "")
    why: WhyNot = "search_only" if view == "search" else "members" if digitized.lower() in ("google", "") else "not_by_program"
    return Item(name, medium, _fields(record, numbered, doc_type), _rights(code), pages=None if numbered else _pages(record),
                saving="none" if view == "search" else "by_hand", why_not=why, view=view)


#: The library that a volume is from: ``mdp`` is the University of Michigan.
_FROM = r"[a-z][a-z0-9]{1,9}"
#: The University of Michigan gives its own books handles under 2027 too.
_LINK = rf"2027/(?!(?:heb|fulcrum|spo)\.)({_FROM})"

SOURCE = Source(
    id="hathitrust", name="HathiTrust", hosts=("babel.hathitrust.org", "catalog.hathitrust.org", "hdl.handle.net"),
    addresses=(
        # The viewer, its search and its sign-in.
        AddressRule(r"(?:cgi|[Ss]hcgi)/(?:pt|ssd)(?:/search)?", "{query}", query="id"),
        AddressRule(r"Record/([0-9]{6,9})(?:\.[a-z]+)?", "{1}"),
        # The permanent links.
        AddressRule(rf"{_LINK}\.ark%3A/([0-9]{{5}}/[A-Za-z0-9]+)", "{1}.ark:/{2}"),
        AddressRule(rf"{_LINK}\.%24([A-Za-z0-9]+)", "{1}.${2}"),
        AddressRule(rf"{_LINK}\.([A-Za-z0-9._-]+)", "{1}.{2}"),
    ),
    pattern=rf"{_FROM}\.(?:ark:/[0-9]{{5}}/[A-Za-z0-9]{{1,40}}|[$]?[A-Za-z0-9._-]{{1,64}})|[0-9]{{6,9}}",
    page="https://babel.hathitrust.org/cgi/pt?id={id}",
    other_pages=((r"[0-9]+", "https://catalog.hathitrust.org/Record/{id}"),),
    limit=LIMIT, services=(RECORD,), describe=describe, saving="by_hand",
)
