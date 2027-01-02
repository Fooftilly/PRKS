"""What PRKS reads of an EPUB on the server: its details, its text for Search and its cover (#2374).

Each read runs in a restricted child (``backend.runtime.restricted_process``).
The child opens the ZIP archive with the standard library, inflates one entry
at a time to a fixed limit, and never writes an entry to a path that the
archive names. A package document may name the document type of
its standard, and is refused when it declares something in it. No script
runs, no address is fetched, and no entry is served: the reader in the browser
takes the book from the stored file.

A book with encrypted text is ``protected``. PRKS does not decrypt it. Books
whose fonts alone are obfuscated, as the EPUB standard allows, are readable.
"""

from __future__ import annotations

import os
import posixpath
import re
import sys
import tempfile
import zipfile
from dataclasses import dataclass, replace
from html.parser import HTMLParser
from typing import Any, Final, Iterator, Optional
from urllib.parse import unquote
from xml.etree import ElementTree

from backend.media import pdf_thumbnail
from backend.pdf import pdf_facts, pdf_text
from backend.runtime import restricted_process

FACTS_SECONDS: Final = 30.0
TEXT_SECONDS: Final = 120.0
COVER_SECONDS: Final = 20.0

MAX_ENTRIES: Final = 50_000
MAX_SECTIONS: Final = 2000
MAX_XML_BYTES: Final = 16 * 1024 * 1024
MAX_SECTION_BYTES: Final = 32 * 1024 * 1024
MAX_COVER_BYTES: Final = 32 * 1024 * 1024
MAX_COVER_PIXELS: Final = 60_000_000
_MAX_IMAGE_BYTES: Final = 16 * 1024 * 1024
_COVER_FORMATS: Final = ("JPEG", "PNG", "WEBP", "GIF")
#: The text is looked for in as many sections; a cover, a title page and an imprint often have none.
_FIRST_SECTIONS: Final = 8

_CONTAINER: Final = "META-INF/container.xml"
_ENCRYPTION: Final = "META-INF/encryption.xml"
_APPLE_PROTECTION: Final = "META-INF/sinf.xml"
_FONT_OBFUSCATION: Final = frozenset({
    "http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC",
})
_OPF: Final = "{http://www.idpf.org/2007/opf}"
_DC: Final = "{http://purl.org/dc/elements/1.1/}"
_DECLARES = re.compile(rb"<!\s*(?:ENTITY|DOCTYPE[^>\[]*\[)", re.IGNORECASE)
_ENCODING = re.compile(rb"""<\?xml[^>]*encoding=["']([A-Za-z0-9._-]{1,40})["']""")
_YEAR = re.compile(r"(?<!\d)(1[4-9]\d\d|20\d\d)(?!\d)")
_BREAKS: Final = frozenset((
    "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt", "figcaption", "figure", "footer",
    "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table",
    "td", "th", "tr", "ul"))
# The reader has the same number (`LONGEST_MARK` of `features/book/section.ts`).
_LONGEST_MARK: Final = 40
# The reader has the same list (`NOTES` of `features/book/section.ts`): it shows them where a book hides them.
_NOTES: Final = frozenset(("footnote", "endnote", "footnotes", "endnotes", "rearnote", "rearnotes"))
_EMPTY: Final = frozenset(("area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"))
_DISPLAY = re.compile(r"(?:^|;)\s*display\s*:\s*([a-z-]+)[^;]*?(!\s*important)?\s*(?=;|$)", re.IGNORECASE)
_NO_TEXT: Final = frozenset(("head", "script", "style", "template", "noscript", "iframe", "object"))


class Damaged(Exception):
    """The file is not a book that PRKS can read."""


class Protected(Exception):
    """The text of the book is encrypted."""


@dataclass(frozen=True)
class Item:
    name: str
    media_type: str
    properties: tuple[str, ...]


@dataclass(frozen=True)
class Package:
    root: ElementTree.Element
    items: dict[str, Item]
    sections: tuple[Item, ...]


# -- the archive ---------------------------------------------------------------------


def _bytes(book: zipfile.ZipFile, name: str, most: int) -> bytes:
    """One entry, inflated to at most ``most`` bytes."""
    try:
        with book.open(name) as entry:
            data = entry.read(most + 1)
    except Exception:
        raise Damaged() from None
    if len(data) > most:
        raise Damaged()
    return data


def _xml(book: zipfile.ZipFile, name: str) -> ElementTree.Element:
    data = _bytes(book, name, MAX_XML_BYTES)
    # UTF-16 hides the declaration from the search; no real package uses it.
    if _DECLARES.search(data) or b"\x00" in data:
        raise Damaged()
    try:
        return ElementTree.fromstring(data)
    except (ElementTree.ParseError, ValueError, LookupError):
        raise Damaged() from None


def _path(base: str, href: str) -> str:
    """The entry that ``href`` in the entry ``base`` names."""
    path = unquote(href.partition("#")[0].partition("?")[0])
    return posixpath.normpath(posixpath.join(posixpath.dirname(base), path)).lstrip("/")


def _check_protection(book: zipfile.ZipFile) -> None:
    names = set(book.namelist())
    if _APPLE_PROTECTION in names:
        raise Protected()
    if _ENCRYPTION not in names:
        return
    for data in _xml(book, _ENCRYPTION).iter():
        if data.tag.endswith("}EncryptedData"):
            methods = [one.get("Algorithm") for one in data if one.tag.endswith("}EncryptionMethod")]
            if not methods or any(method not in _FONT_OBFUSCATION for method in methods):
                raise Protected()


def read_package(book: zipfile.ZipFile) -> Package:
    if len(book.infolist()) > MAX_ENTRIES:
        raise Damaged()
    _check_protection(book)
    roots = [one.get("full-path") for one in _xml(book, _CONTAINER).iter() if one.tag.endswith("}rootfile")]
    if not roots or not roots[0]:
        raise Damaged()
    base = roots[0]
    root = _xml(book, base)
    items: dict[str, Item] = {}
    for one in root.iter(_OPF + "item"):
        key, href = one.get("id"), one.get("href")
        if key and href:
            items[key] = Item(_path(base, href), one.get("media-type") or "", tuple((one.get("properties") or "").split()))
    sections = [items[key] for one in root.iter(_OPF + "itemref") if (key := one.get("idref") or "") in items]
    if not sections or len(sections) > MAX_SECTIONS:
        raise Damaged()
    return Package(root, items, tuple(sections))


# -- text ----------------------------------------------------------------------------


def _is_page_mark(attrs: list[tuple[str, Optional[str]]]) -> bool:
    return any((name == "epub:type" and "pagebreak" in (value or "").split()) or (name == "role" and value == "doc-pagebreak")
               for name, value in attrs)


def _is_hidden(attrs: list[tuple[str, Optional[str]]]) -> bool:
    """Whether the element itself says that it is not shown. The style sheets of the book are not read here."""
    values = {name: value or "" for name, value in attrs}
    if not _NOTES.isdisjoint(values.get("epub:type", "").split()):
        return False
    said = _DISPLAY.findall(re.sub(r"/\*.*?\*/", "", values.get("style", ""), flags=re.DOTALL))
    if said:
        return ([one for one in said if one[1]] or said)[-1][0].lower() == "none"
    return "hidden" in values


class _Text(HTMLParser):
    """The text of a page that a reader shows; a block ends a line, and the number of a printed page is no text."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.images: list[str] = []
        self._hidden = 0
        self._unseen = ""
        self._unseen_depth = 0
        self._mark = ""
        self._mark_from = 0
        self._mark_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        if self._unseen == tag == "p":
            # A paragraph holds no other one: old HTML does not end the first.
            self._unseen = ""
        if self._unseen:
            self._unseen_depth += tag == self._unseen
        elif tag not in _EMPTY and _is_hidden(attrs):
            self._unseen, self._unseen_depth = tag, 1
        if tag in _NO_TEXT:
            self._hidden += 1
        elif tag in _BREAKS and not self._unseen:
            self.parts.append("\n")
        elif tag in ("img", "image"):
            self.images.extend(value for name, value in attrs if value and name in ("src", "href", "xlink:href"))
        if self._mark:
            self._mark_depth += tag == self._mark
        elif tag not in ("hr", "br", "img") and _is_page_mark(attrs):
            self._mark, self._mark_from, self._mark_depth = tag, len(self.parts), 1

    def handle_endtag(self, tag: str) -> None:
        if tag == self._mark:
            self._mark_depth -= 1
            if not self._mark_depth:
                self._mark = ""
                if len("".join(self.parts[self._mark_from:]).strip()) <= _LONGEST_MARK:
                    del self.parts[self._mark_from:]
        if tag in _NO_TEXT:
            self._hidden = max(0, self._hidden - 1)
        elif tag in _BREAKS and not self._unseen:
            self.parts.append("\n")
        if tag == self._unseen:
            self._unseen_depth -= 1
            if not self._unseen_depth:
                self._unseen = ""

    def handle_data(self, data: str) -> None:
        if not self._hidden and not self._unseen:
            self.parts.append(data)


def _decoded(data: bytes) -> str:
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return data.decode("utf-16", "replace")
    named = _ENCODING.match(data.removeprefix(b"\xef\xbb\xbf")[:200])
    try:
        return data.decode(named.group(1).decode("ascii") if named else "utf-8-sig", "replace")
    except LookupError:
        return data.decode("utf-8-sig", "replace")


def _page(book: zipfile.ZipFile, section: Item) -> tuple[str, list[str]]:
    """The text of one section, and what its pictures are named."""
    parser = _Text()
    parser.feed(_decoded(_bytes(book, section.name, MAX_SECTION_BYTES)))
    parser.close()
    lines = (" ".join(line.split()) for line in "".join(parser.parts).split("\n"))
    text = "\n".join(line for line in lines if line)
    return text.replace("\x00", "").encode("utf-8", "replace").decode("utf-8"), parser.images


def _pages(book: zipfile.ZipFile, package: Package) -> Iterator[str]:
    """The text of each section. A section that cannot be read has none: the others are still found."""
    for section in package.sections:
        try:
            yield _page(book, section)[0]
        except Damaged:
            yield ""


def _whole_text(book: zipfile.ZipFile, package: Package, most: int) -> dict[str, Any]:
    parts: list[str] = []
    total, read = 0, 0
    for text in _pages(book, package):
        read += 1
        if text:
            parts.append(text)
            total += len(text) + 1
        if total > most:
            break
    joined = "\n".join(parts)
    text = joined[:most]
    return {"text": text if text.strip() else "", "empty": not text.strip(),
            "truncated": len(joined) > most or read < len(package.sections), "pages": len(package.sections)}


# -- details -------------------------------------------------------------------------


def _said(root: ElementTree.Element, name: str) -> list[ElementTree.Element]:
    return [one for one in root.iter(_DC + name) if (one.text or "").strip()]


def _roles(root: ElementTree.Element, one: ElementTree.Element) -> list[str]:
    """The MARC roles that a creator has, as EPUB 2 or EPUB 3 writes them."""
    role = one.get(_OPF + "role")
    refines = "#" + (one.get("id") or "")
    return ([role] if role else []) + [
        (meta.text or "").strip() for meta in root.iter(_OPF + "meta")
        if meta.get("property") == "role" and refines != "#" and meta.get("refines") == refines]


def _isbn(value: str) -> str:
    """The ISBN in an identifier, or "". Its check digit must fit: a publisher's own number is no ISBN."""
    digits = re.sub(r"^(?:urn:)?isbn[:\s]*|[\s-]", "", value.strip(), flags=re.IGNORECASE).upper()
    if re.fullmatch(r"97[89]\d{10}", digits):
        return digits if sum(int(char) * (3 if at % 2 else 1) for at, char in enumerate(digits)) % 10 == 0 else ""
    if re.fullmatch(r"\d{9}[\dX]", digits):
        total = sum((10 - at) * (10 if char == "X" else int(char)) for at, char in enumerate(digits))
        return digits if total % 11 == 0 else ""
    return ""


def _facts(book: zipfile.ZipFile, package: Package) -> tuple[pdf_facts.PdfFacts, list[str]]:
    """The facts without a title, and the values that may be one."""
    root = package.root
    creators = [(one.text or "", _roles(root, one)) for one in _said(root, "creator")]
    dates = [one for one in _said(root, "date") if one.get(_OPF + "event") in (None, "publication")]
    year = next((found.group(1) for one in dates if (found := _YEAR.search(one.text or ""))), "")
    names = [one.text or "" for one in _said(root, "identifier")]
    first = replace(package, sections=package.sections[:_FIRST_SECTIONS])
    line = next((line for text in _pages(book, first) if (line := pdf_facts.first_line(text))), "")
    return pdf_facts.PdfFacts(
        author_text=pdf_facts.authors_of(name for name, roles in creators if not roles or "aut" in roles),
        year=year,
        doi=next((doi for name in names if (doi := pdf_facts.doi_of(name))), ""),
        isbn=next((isbn for name in names if (isbn := _isbn(name))), ""),
        publisher=next((pdf_facts.clean(one.text, pdf_facts.MAX_LINE_CHARS) for one in _said(root, "publisher")), ""),
        first_line=line, has_text=bool(line),
    ), [pdf_facts.clean(one.text, pdf_facts.MAX_TITLE_CHARS) for one in _said(root, "title")]


# -- the cover -----------------------------------------------------------------------


def _cover_name(book: zipfile.ZipFile, package: Package) -> Optional[str]:
    """The entry of the cover: what the package names, else the picture of a first page without text."""
    items = package.items.values()
    named = next((item.name for item in items if "cover-image" in item.properties), None)
    if named:
        return named
    for meta in package.root.iter(_OPF + "meta"):
        item = package.items.get(meta.get("content") or "") if meta.get("name") == "cover" else None
        if item is not None and item.media_type.startswith("image/"):
            return item.name
    section = package.sections[0]
    text, images = _page(book, section)
    return _path(section.name, images[0]) if images and len(text) < 200 else None


def _write_cover(book: zipfile.ZipFile, package: Package, target: str) -> bool:
    from io import BytesIO

    from PIL import Image, ImageOps

    name = _cover_name(book, package)
    if name is None:
        return False
    with Image.open(BytesIO(_bytes(book, name, MAX_COVER_BYTES)), formats=_COVER_FORMATS) as picture:
        if picture.width * picture.height > MAX_COVER_PIXELS:
            return False
        picture.draft("RGB", (1120, 2240))
        picture.load()
        shown = ImageOps.exif_transpose(picture).convert("RGBA")
    shown.thumbnail((int(pdf_thumbnail.TARGET_WIDTH), 1120), Image.Resampling.LANCZOS)
    image = pdf_thumbnail.card_webp(shown)
    if image is None:
        return False
    with open(target, "wb") as out:
        out.write(image)
    return True


# -- the parent's side ----------------------------------------------------------------


def _run(command: str, path: str, seconds: float, *, most: int = 0, output_to: Optional[str] = None) -> restricted_process.Outcome:
    source = os.path.abspath(path)
    outcome = restricted_process.run(
        "backend.media.epub", [command, source, str(most)], reads=[source], output_to=output_to,
        limits=restricted_process.Limits(seconds=seconds, memory_bytes=1024 * 1024 * 1024,
                                         output_bytes=_MAX_IMAGE_BYTES))
    if outcome.status == "unconfined" or outcome.result.get("unavailable"):
        raise restricted_process.ProcessingUnavailable()
    return outcome


def read_facts(path: str, filename: str, timeout: float = FACTS_SECONDS) -> pdf_facts.PdfFacts:
    """What the book says about itself, as :func:`backend.pdf.pdf_facts.read` does for a PDF."""
    outcome = _run("facts", path, timeout)
    found = pdf_facts.from_stored(outcome.result.get("facts")) if outcome.status == "ok" else None
    if found is None:
        return pdf_facts.PdfFacts("unreadable")
    return replace(found, title=pdf_facts.first_title(outcome.result.get("titles"), filename))


def extract_text(path: str, most: int, timeout: float = TEXT_SECONDS) -> pdf_text.PDFTextExtraction:
    """The text of the whole book; :class:`~backend.pdf.pdf_text.PDFTextExtractionError` when it cannot be read."""
    outcome = _run("text", path, timeout, most=most)
    if outcome.status == "timeout":
        raise pdf_text.PDFTextExtractionError("extraction_timeout")
    if outcome.result.get("failed"):
        raise pdf_text.PDFTextExtractionError("protected" if outcome.result.get("protected") else "damaged_book")
    found = pdf_text.checked_extraction(outcome.result, most) if outcome.status == "ok" else None
    if found is None:
        raise pdf_text.PDFTextExtractionError("extractor_crashed")
    return found


def cover_bounded(path: str) -> pdf_thumbnail.Thumbnail:
    """The cover at the size of a card; ``failed`` for a book without one."""
    with tempfile.TemporaryDirectory(prefix="prks-cover-") as scratch:
        target = os.path.join(scratch, "image")
        try:
            outcome = _run("cover", path, COVER_SECONDS, output_to=target)
        except restricted_process.ProcessingUnavailable:
            return pdf_thumbnail.Thumbnail("unavailable")
        if outcome.status != "ok" or outcome.output is None or not outcome.result.get("ok"):
            return pdf_thumbnail.Thumbnail("failed")
        with open(target, "rb") as handle:
            image = handle.read()
    return pdf_thumbnail.Thumbnail("ok" if image else "failed", image, "webp", page_count=1)


# -- the child -----------------------------------------------------------------------


def _open_book(path: str) -> zipfile.ZipFile:
    """Many tools write the names as UTF-8 and do not say so."""
    try:
        return zipfile.ZipFile(path, metadata_encoding="utf-8")
    except UnicodeDecodeError:
        return zipfile.ZipFile(path)


def _answer(command: str, path: str, most: int) -> dict[str, Any]:
    with _open_book(path) as book:
        package = read_package(book)
        if command == "facts":
            facts, titles = _facts(book, package)
            return {"facts": facts.as_dict(), "titles": titles}
        if command == "text":
            return _whole_text(book, package, most)
        return {"ok": _write_cover(book, package, restricted_process.OUTPUT_NAME)}


def _child_main(argv: list[str]) -> None:
    """``python -m backend.media.epub COMMAND BOOK CHARACTERS``; the cover goes to ``OUTPUT_NAME``."""
    command, path, most = argv
    try:
        from PIL import Image, ImageOps  # noqa: F401

        Image.init()
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    try:
        result = _answer(command, path, int(most))
    except Protected:
        result = {"facts": pdf_facts.PdfFacts("protected").as_dict(), "failed": True, "protected": True}
    except Exception:
        result = {"facts": pdf_facts.PdfFacts("unreadable").as_dict(), "failed": True}
    restricted_process.write_result(result)


if __name__ == "__main__":
    _child_main(sys.argv[1:])
