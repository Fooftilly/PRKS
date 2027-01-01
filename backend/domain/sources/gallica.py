"""Gallica, the digital library of the National Library of France (BnF).

The rules, read on 2026-12-31 (api.bnf.fr/fr/conditions-dutilisation-et-quotas-des-api-gallica):
programs ask the gateway openapi.bnf.fr, at most 150 times a minute in all and 50
times for pictures, and wait after a 429. Those pages name no address for a PDF, and
the site of Gallica blocks programs. So a person downloads the PDF, and PRKS
offers this only when the record says that the item is in the public domain.
"""

from __future__ import annotations

import re
from typing import Optional
from urllib.parse import quote
from xml.etree.ElementTree import Element  # nosec B405 - a type; `records.xml_root` parses

from backend.domain.sources.interface import USER_AGENT, AddressRule, Item, Medium, Saving, Source, WhyNot
from backend.domain.sources.records import xml_root
from backend.domain.works import lookup
from backend.runtime import outbound

# The picture of an item counts too, so the lower number holds for both.
LIMIT = outbound.Limit("gallica", at_once=2, seconds_between=1.2)
RECORD = outbound.Service("Gallica", hosts=("openapi.bnf.fr",), timeout_seconds=15, max_answer_bytes=2 * 1024 * 1024,
                          concurrency=2, accept="application/xml", user_agent=USER_AGENT, limit=LIMIT)

_DC = "{http://purl.org/dc/elements/1.1/}"
_LANG = "{http://www.w3.org/XML/1998/namespace}lang"
_ARK = "oai:bnf.fr:gallica/ark:/12148/"

#: What the record calls the kinds that are no plain "other": the medium and the document type.
_KINDS: dict[str, tuple[Medium, str]] = {
    "monographies": ("book", "book"), "audio": ("audio", "online"), "videos": ("video", "online"),
    "manuscrits": ("other", "unpublished"),
}
_PUBLIC = ("domaine public", "public domain")

#: A name in a record: ``Tadjo, Véronique (1955-....). Auteur du texte. Illustrateur``.
_NAME = re.compile(r"(.+?)(?: \([^()]*\d\d[^()]*\).*|\. (?:Auteur|Autrice)\b.*|\. [^.]+)?")


def _values(record: Element, name: str) -> list[str]:
    values = (" ".join((one.text or "").split()) for one in record.findall(_DC + name))
    return [value for value in values if value]


def _authors(record: Element) -> str:
    named = _values(record, "creator") or [one for one in _values(record, "contributor") if re.search(r"\. (?:Auteur|Autrice)\b", one)]
    if any(len(one) > 300 for one in named):
        return ""
    names = list(dict.fromkeys(match[1] for match in map(_NAME.fullmatch, named) if match))
    return "" if any(";" in name or name.count(",") > 1 for name in names) else "; ".join(names)


def _fields(record: Element, kind: str) -> dict[str, str]:
    # After " / " the title page names the people.
    title = next(iter(_values(record, "title")), "").split(" / ", 1)[0]
    if kind == "periodiques:fascicules":
        # All issues of a periodical have its title; the first description is the day.
        title = ", ".join(filter(None, (title, next(iter(_values(record, "description")), ""))))
    publisher = re.fullmatch(r"(.*?) ?(?:\(([^()]*)\))?", next(iter(_values(record, "publisher")), ""))
    date = next(iter(_values(record, "date")), "")
    # "1846-1858" are the years of a whole set, and "191." is a decade.
    when = re.fullmatch(r"([0-9]{4})(-[0-9]{2}-[0-9]{2})?", date)
    isbn = next((one[5:] for one in _values(record, "identifier") if one.startswith("ISBN ")), "")
    return lookup.kept_fields({
        "title": title, "doc_type": _KINDS.get(kind, ("other", "misc"))[1], "author_text": _authors(record),
        "publisher": (publisher[1] or "") if publisher else "", "location": (publisher[2] or "") if publisher else "",
        "year": when[1] if when else "", "published_date": lookup.whole_day_text(date) if when and when[2] else "", "isbn": isbn,
    })


def _rights(record: Element) -> tuple[str, bool]:
    """The rights as :class:`Item` holds them, and whether the record says "public domain"."""
    said = [(" ".join((one.text or "").split()), one.get(_LANG)) for one in record.findall(_DC + "rights")]
    public = any(text.lower() in _PUBLIC for text, _ in said)
    if public and all(text.lower() in _PUBLIC for text, _ in said):
        return "public", True
    # Each statement stands there in French and again in English.
    french = [text for text, language in said if language != "eng"] or [text for text, _ in said]
    return "; ".join(text.rstrip(" .") for text in french if text)[:300], public


def _pages(record: Element) -> Optional[int]:
    """The pages of a single volume. "Nombre total de vues" counts pictures, with the cover."""
    found = [match for match in (re.match(r"1 vol\. \((?:[^()]*[^()0-9])?([0-9]{1,5}) p\.\)", one) for one in _values(record, "format")) if match]
    return int(found[0][1]) if found else None


def describe(identifier: str) -> Optional[Item]:
    name = identifier.split("/", 1)[0]
    body = outbound.fetch(RECORD, "https://openapi.bnf.fr/document/oaidc/gallica/1.0.0/OAIRecord?ark=" + quote(name, safe=""))
    if body is None:
        return None
    answer = xml_root(body)
    header, record = answer.find("notice/record/header"), answer.find("notice/record/metadata/*")
    if header is None or record is None:
        raise ValueError("no record")
    named = " ".join((header.findtext("identifier") or "").split()).removeprefix(_ARK)
    if named.split("/", 1)[0] != name or not SOURCE.is_id(named):
        raise ValueError("another item")
    kind = next((one.text.split(":typedoc:", 1)[1] for one in header.findall("setSpec") if one.text and ":typedoc:" in one.text), "")
    medium = _KINDS.get(kind, ("other", ""))[0]
    rights, public = _rights(record)
    why: WhyNot = "not_by_program"
    if kind == "periodiques:titres":
        why = "issue"
    elif medium in ("audio", "video"):
        why = "no_pdf"
    elif answer.findtext("visibility_rights", "").strip() != "all":
        why = "closed"
    elif not public:
        why = "not_public"
    saving: Saving = "by_hand" if why == "not_by_program" else "none"
    return Item(
        # The address of one day of a periodical keeps its day.
        identifier if why == "issue" and "/" in identifier else named, medium, _fields(record, kind), rights, pages=_pages(record), saving=saving, why_not=why,
        # A periodical has no picture of its own.
        picture_url="" if why == "issue" else f"https://openapi.bnf.fr/image/gallica/1.0.0/ark:/12148/{name}.lowres")


_NAME_OF_ARK = r"[a-z][a-z0-9]{5,39}"

SOURCE = Source(
    id="gallica", name="Gallica", hosts=("gallica.bnf.fr", "openapi.bnf.fr"),
    addresses=(
        # A periodical: all of its issues, those of a year, or that of a day.
        AddressRule(rf"ark%3A/?12148/({_NAME_OF_ARK}/date[0-9]{{0,8}})(?:[^0-9].*)?", "{1}"),
        # `.item`, `.texteImage`, `.pdf` and `/f12.image` are views and pages of one document.
        AddressRule(rf"ark%3A/?12148/({_NAME_OF_ARK})(?:[./].*)?", "{1}"),
    ),
    # `cb…` alone is a record of the catalog of the BnF, and with `/date` a periodical of Gallica.
    written=(AddressRule(rf"ark:/?12148/({_NAME_OF_ARK}/date[0-9]{{0,8}})(?:[^0-9 ][^ ]*)?", "{1}"),
             AddressRule(r"ark:/?12148/(b[a-z0-9]{5,39})(?:[./][^ ]*)?", "{1}")),
    pattern=rf"{_NAME_OF_ARK}(?:/date[0-9]{{0,8}})?",
    page="https://gallica.bnf.fr/ark:/12148/{id}", limit=LIMIT, services=(RECORD,), describe=describe, saving="by_hand",
)
