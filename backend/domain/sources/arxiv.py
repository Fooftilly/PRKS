"""arXiv: preprints, each with numbered versions.

The rules, read on 2026-12-31 (info.arxiv.org/help/api/tou.html): one
request every three seconds and one connection, for all machines together. An
e-print may be stored and used for one's own personal use or for research. To
serve it to others needs its licence, so PRKS shows the licence first, and a
saved copy is for the members of the Library only.

Three requests describe an item. The API (info.arxiv.org/help/api/user-manual.html)
answers the record of the exact version, the OAI record the licence, and a HEAD the size of the PDF.
"""

from __future__ import annotations

import re
import threading
import time
from contextlib import AbstractContextManager
from dataclasses import dataclass
from typing import Optional
from xml.etree.ElementTree import Element  # nosec B405 - a type; `records.xml_root` parses

from backend.domain.sources.interface import USER_AGENT, AddressRule, Item, Pdf, Source
from backend.domain.sources.records import creative_commons, xml_root
from backend.domain.works import lookup
from backend.domain.works.identifiers import doi_key
from backend.runtime import outbound
from backend.runtime.socket_deadline import certificate_refused

LIMIT = outbound.Limit("arxiv", at_once=1, seconds_between=3)
API = outbound.Service("arXiv", hosts=("export.arxiv.org",), timeout_seconds=20, max_answer_bytes=2 * 1024 * 1024,
                       concurrency=1, accept="application/atom+xml", user_agent=USER_AGENT, limit=LIMIT)
LICENCES = outbound.Service("arXiv licences", hosts=("oaipmh.arxiv.org",), timeout_seconds=10,
                            max_answer_bytes=2 * 1024 * 1024, concurrency=1, accept="text/xml", user_agent=USER_AGENT, limit=LIMIT)
#: The answer's own length is the bound that `ingest` checks, so none is set here.
DOWNLOAD = outbound.Service("arXiv PDF", hosts=("arxiv.org",), timeout_seconds=10 * 60, max_answer_bytes=0,
                            concurrency=1, accept="application/pdf", user_agent=USER_AGENT, limit=LIMIT)

_ATOM = "{http://www.w3.org/2005/Atom}"
_ARXIV = "{http://arxiv.org/schemas/atom}"
_RAW = "{http://arxiv.org/OAI/arXivRaw/}"

# Not `\d`, which matches the digits of every script here and only 0-9 in the browser.
_NEW, _OLD, _CLASS, _VERSION = r"[0-9]{4}\.[0-9]{4,5}", r"[0-9]{7}", r"[a-z]+(?:-[a-z]+)*", r"v[1-9][0-9]{0,2}"


@dataclass(frozen=True)
class _More:
    """What the record of the API does not say about one version."""

    rights: str
    #: In bytes, 0 when arXiv did not say; None when this version has no PDF.
    size: Optional[int]


_MORE_SECONDS = 3600
_MORE_ITEMS = 256
_more_lock = threading.Lock()
#: Saving asks for the item again. Its licence and size stay, so they cost arXiv no second request.
_more: dict[str, tuple[float, _More]] = {}


def _text(element: Optional[Element], name: str) -> str:
    """One line. arXiv writes plain text, where ``<`` is a sign of a formula and no markup."""
    return " ".join((element.findtext(name) or "").split()) if element is not None else ""


def _licence(base: str, version: str) -> tuple[str, bool]:
    """The licence of ``version``, "" when arXiv does not say it, and whether the version was withdrawn."""
    body = outbound.fetch(LICENCES, "https://oaipmh.arxiv.org/oai?verb=GetRecord&metadataPrefix=arXivRaw&identifier=oai:arXiv.org:" + base)
    record = xml_root(body).find(f".//{_RAW}arXivRaw") if body is not None else None
    if record is None:
        return "", False
    if _text(record, f"{_RAW}id") != base:
        raise ValueError("another record")
    versions = {one.get("version"): one for one in record.findall(f"{_RAW}version")}
    # The licence is that of the newest version, and an earlier one can have another.
    address = _text(record, f"{_RAW}license") if version in versions and version == list(versions)[-1] else ""
    rights = creative_commons(address)
    if not rights and re.match(r"https?://arxiv\.org/licenses/nonexclusive-distrib/", address):
        rights = "arXiv.org non-exclusive license to distribute"
    # A withdrawal is a version without a source.
    return rights, version in versions and _text(versions[version], f"{_RAW}size") == "0kb"


def _pdf_url(identifier: str) -> str:
    return "https://arxiv.org/pdf/" + identifier


def _told(error: Exception) -> bool:
    """Whether the person hears of it: a refused certificate, or that PRKS must wait, which would leave both parts unknown."""
    return isinstance(error, (outbound.Paused, outbound.Busy)) or certificate_refused(error)


def _ask_more(identifier: str, base: str, version: str) -> _More:
    """The licence and the size. The record is good without them, so a request that fails leaves its part unknown."""
    now = time.monotonic()
    with _more_lock:
        known = _more.get(identifier)
    if known is not None and known[0] > now:
        return known[1]
    rights, withdrawn, size, whole = "", False, 0, True
    try:
        rights, withdrawn = _licence(base, version)
    except (OSError, ValueError) as error:
        if _told(error):
            raise
        whole = False
    if withdrawn:
        size = None
    else:
        try:
            size = outbound.length(DOWNLOAD, _pdf_url(identifier))
        except (OSError, ValueError) as error:
            if _told(error):
                raise
            whole = False
    more = _More(rights, size)
    if whole:
        with _more_lock:
            while len(_more) >= _MORE_ITEMS:
                del _more[next(iter(_more))]
            _more[identifier] = (now + _MORE_SECONDS, more)
    return more


def _fields(entry: Element) -> dict[str, str]:
    names = [_text(author, f"{_ATOM}name") for author in entry.findall(f"{_ATOM}author")]
    # `updated` is the day of this version, and `published` that of the first one.
    day = re.match(r"\d{4}-\d{2}-\d{2}", _text(entry, f"{_ATOM}updated"))
    return lookup.kept_fields({
        "title": _text(entry, f"{_ATOM}title"), "doc_type": "unpublished", "publisher": "arXiv",
        # A comma would turn the name around, and a semicolon would make two of it.
        "author_text": "; ".join(names) if all(names) and not any(sign in name for name in names for sign in ",;") else "",
        "year": day.group()[:4] if day else "", "published_date": lookup.whole_day_text(day.group()) if day else "",
        "abstract": _text(entry, f"{_ATOM}summary"),
        # The DOI of the published article, which finds that article in the Library. A space separates several.
        "doi": next((doi for doi in _text(entry, f"{_ARXIV}doi").split() if doi_key(doi)), ""),
    })


def describe(identifier: str) -> Optional[Item]:
    body = outbound.fetch(API, "https://export.arxiv.org/api/query?id_list=" + identifier)
    if body is None:
        return None
    feed = xml_root(body)
    if feed.tag != f"{_ATOM}feed":
        raise ValueError("no Atom feed")
    entry = feed.find(f"{_ATOM}entry")
    named = _text(entry, f"{_ATOM}id")
    if entry is None or "/api/errors" in named:
        return None
    exact = re.sub(r"^https?://arxiv\.org/abs/", "", named)
    base, version = SOURCE.without_version(exact), exact[len(SOURCE.without_version(exact)):]
    if not SOURCE.is_id(exact) or not version or identifier not in (exact, base):
        raise ValueError("another item")
    more = _ask_more(exact, base, version)
    pdfs = () if more.size is None else (Pdf(exact.replace("/", "-") + ".pdf", size=more.size),)
    return Item(exact, "other", _fields(entry), more.rights, version=version[1:], pdfs=pdfs,
                saving="automatic" if pdfs else "none", why_not="" if pdfs else "no_pdf")


def open_pdf(item: Item, pdf: Pdf) -> AbstractContextManager[outbound.Download]:
    return outbound.download(DOWNLOAD, _pdf_url(item.id))


SOURCE = Source(
    id="arxiv", name="arXiv", hosts=("arxiv.org", "www.arxiv.org", "export.arxiv.org"),
    addresses=(
        AddressRule(rf"(?:abs|pdf|html|format)/({_NEW}(?:{_VERSION})?)(?:\.pdf)?", "{1}"),
        # `math.GT/0309136` is an older spelling of `math/0309136`.
        AddressRule(rf"(?:abs|pdf|html|format)/({_CLASS})(?:\.[A-Za-z-]+)?/({_OLD}(?:{_VERSION})?)(?:\.pdf)?", "{1}/{2}"),
    ),
    written=(
        AddressRule(rf"(?:[aA][rR][xX][iI][vV]: ?)?({_NEW}(?:{_VERSION})?)", "{1}"),
        AddressRule(rf"(?:[aA][rR][xX][iI][vV]: ?)?({_CLASS})(?:\.[A-Za-z-]+)?/({_OLD}(?:{_VERSION})?)", "{1}/{2}"),
        # The DOI that arXiv gives to a preprint. Crossref does not know it.
        AddressRule(rf"(?:(?:https?://)?(?:dx\.)?doi\.org/|[dD][oO][iI]: ?)?10\.48550/[aA][rR][xX][iI][vV]\.({_NEW})", "{1}"),
        AddressRule(rf"(?:(?:https?://)?(?:dx\.)?doi\.org/|[dD][oO][iI]: ?)?10\.48550/[aA][rR][xX][iI][vV]\.({_CLASS})/({_OLD})", "{1}/{2}"),
    ),
    pattern=rf"(?:{_NEW}|{_CLASS}/{_OLD})(?:{_VERSION})?", version=_VERSION,
    page="https://arxiv.org/abs/{id}", limit=LIMIT, services=(API, LICENCES, DOWNLOAD), describe=describe, open_pdf=open_pdf,
    saving="automatic",
)
