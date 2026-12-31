"""What a PDF says about itself: title, authors, year, DOI, page count and its first line of text.

No store. The title, the authors and the DOI come from the document
information and the XMP packet; a DOI is also taken from the first page
when that page names exactly one. The year is a publication date of the XMP
packet, never the date the file was made: a scan of an old book is younger
than the book. A value that is clearly not a title or a name (the name of a
Word file, "untitled", an account name) is left out.

:func:`read` runs PyMuPDF and the XML parser in a restricted child process
(``backend.runtime.restricted_process``) that is killed after
``TIMEOUT_SECONDS``. A PDF that cannot be read has the state ``unreadable``
or ``protected`` and no values; only a host that cannot run the child raises.
"""

from __future__ import annotations

import os
import re
import sys
import unicodedata
from dataclasses import asdict, dataclass, replace
from typing import Any, Iterable, Literal, Optional
from xml.etree import ElementTree

from backend.runtime import restricted_process

State = Literal["read", "protected", "unreadable"]
STATES: tuple[State, ...] = ("read", "protected", "unreadable")

TIMEOUT_SECONDS = 30.0
MAX_TITLE_CHARS = 500
MAX_LINE_CHARS = 200
MAX_AUTHORS = 20
MAX_XMP_CHARS = 1024 * 1024
# A cover without text is common; a document without text on its first pages is a scan.
TEXT_PAGES = 5

_DC = "{http://purl.org/dc/elements/1.1/}"
_RDF_LI = "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}li"
_PRISM = re.compile(r"^\{http://prismstandard\.org/namespaces/[^}]*\}(\w+)$")
_PDFX_DOI = re.compile(r"^\{http://ns\.adobe\.com/pdfx/1\.3/\}doi$", re.IGNORECASE)
_DATE_NAMES = ("publicationDate", "coverDate", "onlineDate", "copyrightYear")
_DECLARATION = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)", re.IGNORECASE)
_YEAR = re.compile(r"(?<!\d)(1[4-9]\d\d|20\d\d)(?!\d)")
_DOI = re.compile(r"(?:doi\s*:?\s*|doi\.org/)(10\.[0-9]+(?:\.[0-9]+)*/[^\s\"<>]+)", re.IGNORECASE)
_BARE_DOI = re.compile(r"^10\.[0-9]+(?:\.[0-9]+)*/\S+$")

_NO_TITLE = re.compile(
    r"microsoft (?:word|powerpoint|excel|publisher)\b.*"
    r"|(?:untitled|unbenannt|sans titre|sin título|bez naslova|title|document|doc|draft|print|scan|slide|layout"
    r"|page|cover|binder|presentation|powerpoint presentation|full page photo|no job name|none|null|unknown)"
    r"[\s_.\-]*\d*"
    r"|.*\.(?:docx?|odt|rtf|pdf|tex|dvi|ps|eps|txt|wpd|indd|qxd|qxp|fm|pptx?|xlsx?|html?|cdr|ai|pmd|p65|tiff?|jpe?g|png)"
    r"|(?:pii|doi|isbn|issn)\s*:.*|https?://.*",
    re.IGNORECASE)
_NO_AUTHOR = re.compile(
    r"(?:unknown|anonymous|user|admin|administrator|author|owner|default|guest|none|null|pc|microsoft|windows|dell|hp"
    r"|microsoft office user|adobe|scanner|staff|office|home|student|temp|test)[\s_.\-]*\d*",
    re.IGNORECASE)


@dataclass(frozen=True)
class PdfFacts:
    """Empty text and None stand for what the PDF does not say. ``author_text`` joins the names with ``"; "``."""

    state: State = "read"
    page_count: Optional[int] = None
    title: str = ""
    author_text: str = ""
    year: str = ""
    doi: str = ""
    first_line: str = ""
    has_text: bool = False
    isbn: str = ""
    publisher: str = ""

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def clean(value: object, limit: int) -> str:
    text = "".join(" " if unicodedata.category(char) in ("Cc", "Zl", "Zp") else char for char in str(value or "")
                   if unicodedata.category(char) not in ("Cf", "Cs", "Co", "Cn"))
    return " ".join(unicodedata.normalize("NFC", text).split())[:limit].strip()


def _letters(text: str) -> int:
    return sum(char.isalpha() for char in text)


def _name_key(text: str) -> str:
    return "".join(char for char in text.casefold() if char.isalnum())


def usable_title(value: object, filename: str) -> str:
    """``value`` as a title, or "" when it is no title of the work, such as the file's own name."""
    title = clean(value, MAX_TITLE_CHARS)
    stem = os.path.splitext(filename)[0]
    if _letters(title) < 3 or _NO_TITLE.fullmatch(title) or _name_key(title) in (_name_key(stem), _name_key(filename)):
        return ""
    return title


def _usable_name(name: str) -> bool:
    if _letters(name) < 2 or "@" in name or _NO_AUTHOR.fullmatch(name):
        return False
    # One word in small letters or with digits is an account name.
    return " " in name or not (name.islower() or any(char.isdigit() for char in name))


def names_of(value: object) -> list[str]:
    """The people one author value names. A comma parts names only where each part is a whole name."""
    names: list[str] = []
    for part in re.split(r"\s*;\s*|\s+(?:and|&)\s+", clean(value, 4000)):
        pieces = re.split(r"\s*,\s*", part)
        names.extend(pieces if all(" " in piece for piece in pieces) else [part])
    return [name for one in names if (name := one.strip(" ,;"))]


def authors_of(values: Iterable[object]) -> str:
    names: list[str] = []
    for value in values:
        for name in names_of(value):
            if _usable_name(name) and name not in names:
                names.append(name)
    return "; ".join(names[:MAX_AUTHORS])


def _doi_in(text: str) -> list[str]:
    found: dict[str, str] = {}
    for match in _DOI.finditer(text):
        doi = match.group(1).rstrip(".,;:'’”")
        while doi.endswith((")", "]")) and doi.count(")") + doi.count("]") > doi.count("(") + doi.count("["):
            doi = doi[:-1]
        found.setdefault(doi.lower(), doi)
    return list(found.values())


def doi_of(value: object) -> str:
    text = clean(value, 1000)
    if _BARE_DOI.match(text):
        return text
    found = _doi_in(text)
    return found[0] if found else ""


@dataclass
class _Xmp:
    title: str = ""
    creators: tuple[str, ...] = ()
    year: str = ""
    doi: str = ""


def _items(element: ElementTree.Element) -> list[str]:
    listed = [item.text or "" for item in element.iter(_RDF_LI)]
    return listed or [element.text or ""]


def read_xmp(packet: str) -> _Xmp:
    """What the XMP ``packet`` says; nothing for one that is not well-formed or declares entities."""
    found = _Xmp()
    start = packet.find("<")
    if start < 0 or len(packet) > MAX_XMP_CHARS or _DECLARATION.search(packet):
        return found
    try:
        root = ElementTree.fromstring(packet[start:].rstrip("\x00 \r\n\t"))
    except (ElementTree.ParseError, ValueError):
        return found
    dates: dict[str, str] = {}
    dois: list[str] = []

    def take(name: str, values: list[str]) -> None:
        prism = _PRISM.match(name)
        if name == _DC + "title":
            found.title = found.title or next((value for value in values if value.strip()), "")
        elif name == _DC + "creator":
            found.creators = found.creators or tuple(values)
        elif name == _DC + "date":
            dates.setdefault("dc", " ".join(values))
        elif prism and prism.group(1) in _DATE_NAMES:
            dates.setdefault(prism.group(1), " ".join(values))
        elif name == _DC + "identifier" or _PDFX_DOI.match(name) or (prism and prism.group(1) in ("doi", "url")):
            dois.extend(doi for value in values if (doi := doi_of(value)))

    for element in root.iter():
        for name, value in element.attrib.items():
            take(name, [value])
        if element.tag != _RDF_LI:
            take(element.tag, _items(element))
    for name in (*_DATE_NAMES, "dc"):
        year = _YEAR.search(dates.get(name, ""))
        if year:
            found.year = year.group(1)
            break
    found.doi = dois[0] if dois else ""
    return found


def first_line(text: str) -> str:
    for line in text.splitlines():
        cleaned = clean(line, MAX_LINE_CHARS)
        if _letters(cleaned) >= 3:
            return cleaned
    return ""


def _read(path: str) -> tuple[PdfFacts, list[str]]:
    """The facts without a title, and the values that may be one."""
    import pymupdf

    try:
        doc = pymupdf.open(path, filetype="pdf")
    except Exception:
        return PdfFacts("unreadable"), []
    with doc:
        if doc.needs_pass:
            return PdfFacts("protected"), []
        if not doc.is_pdf or doc.page_count < 1:
            return PdfFacts("unreadable"), []
        facts = PdfFacts(page_count=doc.page_count)
        first_page = ""
        for index in range(min(doc.page_count, TEXT_PAGES)):
            try:
                raw = doc.load_page(index).get_text("text")
            except Exception:  # one damaged page says nothing about the others
                continue
            text = raw if isinstance(raw, str) else ""
            first_page = text if index == 0 else first_page
            line = first_line(text)
            if line:
                facts = replace(facts, first_line=line, has_text=True)
                break
        try:
            info = dict(doc.metadata or {})
            xmp = read_xmp(doc.get_xml_metadata() or "")
        except Exception:
            return facts, []
        on_page = _doi_in(first_page)
        titles = [clean(value, MAX_TITLE_CHARS) for value in (xmp.title, info.get("title"))]
        return replace(
            facts,
            author_text=authors_of(xmp.creators) or authors_of([info.get("author")]),
            year=xmp.year,
            doi=xmp.doi or doi_of(info.get("subject")) or doi_of(info.get("keywords"))
            or (on_page[0] if len(on_page) == 1 else ""),
        ), titles


def first_title(titles: Any, filename: str) -> str:
    """The first of a child's ``titles`` that :func:`usable_title` takes, or ""."""
    if not isinstance(titles, list):
        return ""
    return next((title for one in titles if (title := usable_title(one, filename))), "")


def from_stored(value: Any) -> Optional[PdfFacts]:
    """The facts :meth:`PdfFacts.as_dict` wrote, cut to their limits, or None for a value of another shape."""
    if not isinstance(value, dict) or value.get("state") not in STATES:
        return None
    count, texts = value.get("page_count"), [value.get(name, "") for name in (
        "title", "author_text", "year", "doi", "first_line", "isbn", "publisher")]
    if not (count is None or (type(count) is int and count > 0)) or not all(isinstance(one, str) for one in texts):
        return None
    title, author_text, year, doi, line, isbn, publisher = (clean(one, 4000) for one in texts)
    return PdfFacts(value["state"], count, title[:MAX_TITLE_CHARS], author_text, year[:4], doi[:MAX_LINE_CHARS],
                    line[:MAX_LINE_CHARS], value.get("has_text") is True, isbn[:MAX_LINE_CHARS],
                    publisher[:MAX_LINE_CHARS])


def read(path: str, filename: str, timeout: float = TIMEOUT_SECONDS) -> PdfFacts:
    """What the PDF at ``path`` says; ``filename`` is the name it was uploaded under.

    A file that holds the child past ``timeout``, or that ends it, is
    ``unreadable``. Raises :class:`restricted_process.ProcessingUnavailable`
    where PyMuPDF or the confinement is missing, and
    :class:`restricted_process.ChildBusy` when no child could start in time.
    """
    source = os.path.abspath(path)
    outcome = restricted_process.run("backend.pdf.pdf_facts", [source], reads=[source],
                                     limits=restricted_process.Limits(seconds=timeout))
    if outcome.status == "unconfined" or outcome.result.get("unavailable"):
        raise restricted_process.ProcessingUnavailable()
    found = from_stored(outcome.result.get("facts")) if outcome.status == "ok" else None
    if found is None:
        return PdfFacts("unreadable")
    return replace(found, title=first_title(outcome.result.get("titles"), filename))


def _child_main(argv: list[str]) -> None:
    """``python -m backend.pdf.pdf_facts PDF``: confines itself after its imports, then reads."""
    try:
        import pymupdf  # noqa: F401
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if restricted_process.confine_child():
        facts, titles = _read(argv[0])
        restricted_process.write_result({"facts": facts.as_dict(), "titles": titles})


if __name__ == "__main__":
    _child_main(sys.argv[1:])
