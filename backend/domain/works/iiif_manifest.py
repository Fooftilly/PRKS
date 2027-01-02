"""What an IIIF manifest says about a manuscript, a map or a book of another library (#2373).

:func:`read` takes the JSON of version 2 or 3 of the Presentation API and gives
one :class:`Source`: what a Work and its citation take over, and the pages in
order. A page names an image service, or one plain picture when there is none.
Nothing is fetched here, and every text and address is of the outside: texts
become plain, and an address must be one that PRKS may visit
(``outbound.site_url``), so a page never leads to a host inside the network.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from typing import Any, Literal, Optional, cast

from backend.domain.works import lookup
from backend.runtime import outbound

PAGES_MAX = 2000
NAME_MAX = 200
#: So much of a side of a page can stay empty beside its picture.
_EDGE = 0.02
_NOTE_MAX = 1000

#: The version of an image service, or 0 for a plain picture.
Version = Literal[0, 1, 2, 3]


class NotAManifest(ValueError):
    """``code`` says why the answer is no source with pages."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Page:
    name: str
    #: The base of the image service, or the picture itself.
    image: str
    version: Version
    #: The size that the manifest gives; 0 when it gives none.
    width: int
    height: int
    #: A small picture that the library offers, or "".
    small: str
    #: The name of the page inside the manifest, which a search in its text answers with.
    canvas: str
    #: What a place on the canvas is counted in.
    canvas_width: int = 0
    canvas_height: int = 0
    #: What the page or its picture says of its own terms: of several statements one that is not :func:`free`; or "".
    rights: str = ""


@dataclass(frozen=True)
class Source:
    fields: dict[str, str]
    #: The institution that holds the original.
    holder: str
    shelfmark: str
    #: The address of a licence or a statement of rights, or "".
    rights_url: str
    #: The terms in the words of the library.
    rights_note: str
    #: The page about the original on the site of the library, or "".
    homepage: str
    #: The search in the text, or "".
    search: str
    search_version: int
    pages: tuple[Page, ...] = field(default=())
    #: Places of the list without one picture of the whole page that PRKS can show. The other pages keep their names and numbers.
    left_out: int = 0


# -- reading JSON of either version -----------------------------------------------------


def _dict(value: object) -> dict[str, Any]:
    return cast("dict[str, Any]", value) if isinstance(value, dict) else {}


def _list(value: object) -> list[Any]:
    if isinstance(value, list):
        return cast("list[Any]", value)
    return [] if value is None or value == "" else [value]


def _line(value: object) -> str:
    """PostgreSQL cannot store a text with a NUL, so such a text is left out."""
    text = lookup.plain_text(value)
    return "" if "\0" in text else text


def _text(value: object) -> str:
    """One line of plain text: ``"…"``, ``{"@value": "…"}`` or ``{"en": ["…"]}``, or a list of them. English first."""
    if isinstance(value, dict):
        if "@value" in value:
            return _line(value["@value"])
        of = cast("dict[str, Any]", value)
        named = next((of[name] for name in ("en", "none", "@none") if name in of), next(iter(of.values()), None))
        return "; ".join(filter(None, map(_line, _list(named))))
    if not isinstance(value, list):
        return _line(value)
    many = cast("list[Any]", value)
    if any(isinstance(one, dict) and "@language" in one for one in many):
        english = [one for one in many if isinstance(one, dict) and str(one.get("@language", "")).startswith("en")]
        return _text((english or many)[0])
    return "; ".join(filter(None, map(_text, many)))


def _id(value: object) -> str:
    if isinstance(value, str):
        return value
    of = _dict(value)
    found = of.get("@id") or of.get("id")
    return found if isinstance(found, str) else ""


def _address(value: object) -> str:
    """The https address of ``value``, or "". Many older manifests still say ``http:``."""
    try:
        return outbound.site_url(re.sub(r"^http:", "https:", _id(value).strip()))
    except ValueError:
        return ""


def _whole(value: object) -> int:
    return value if type(value) is int and 0 < value < 2**31 else 0


# -- what the source is -----------------------------------------------------------------

_LABELS = {
    "title": ("title", "titel", "titre", "titolo", "título"),
    "author": ("author", "authors", "creator", "creators", "contributor", "contributors", "artist", "cartographer", "autor", "verfasser",
               "auteur", "auteurs", "créateur", "autore", "autori"),
    "date": ("date", "dates", "date statement", "date of origin", "date created", "date of publication", "publication date", "published",
             "issued", "created", "publication/creation", "origin date", "datum", "datierung", "erscheinungsjahr", "entstehungszeit", "date d'édition",
             "data", "datazione", "fecha"),
    "place": ("place of origin", "place of publication", "origin place", "origin", "entstehungsort", "erscheinungsort", "lieu d'origine"),
    "holder": ("holding institution", "repository", "current repository", "library", "institution", "owner", "besitzende institution",
               "bibliothek", "bibliothèque", "biblioteca", "conservation institution"),
    "shelfmark": ("shelfmark", "call number", "shelf mark", "shelf-mark", "inventory number", "accession number", "signatur", "cote",
                  "segnatura", "signatura"),
}
_WHICH = {label: name for name, labels in _LABELS.items() for label in labels}


def _said(manifest: dict[str, Any]) -> dict[str, str]:
    """The first value of each kind in the table that the library shows to a reader."""
    found: dict[str, str] = {}
    for row in map(_dict, _list(manifest.get("metadata"))):
        label = re.sub(r"\s*\([^()]*\)$", "", _text(row.get("label"))).rstrip(": ").lower()
        name = _WHICH.get(label)
        if name and name not in found and (value := _text(row.get("value"))):
            found[name] = value
    return found


_AUTHORITY = re.compile(r"\s*(?:--\s*)?\((?:GND|VIAF|ISNI|LCCN)[^()]*\)\s*$")


def _authors(value: str) -> str:
    return lookup.creators([_AUTHORITY.sub("", one) for one in value.split("; ") if one])


def _year(value: str) -> str:
    """``1400``, or the words for a time that is no year, such as ``around 990-1000``."""
    if len(value) <= 50 and re.search(r"\d", value) and not re.search(r"[:;\[]", value):
        whole = re.fullmatch(r"(\d{3,4})(?:-\d{2}-\d{2}.*)?", value)
        return whole.group(1) if whole else value
    found = re.search(r"(?<!\d)\d{4}(?!\d)", value)
    return found.group() if found else ""


def _holder(manifest: dict[str, Any], said: dict[str, str]) -> str:
    # The first line is the name; some libraries put their address in the next ones.
    provider = next((_text(_dict(one).get("label")).split("; ")[0] for one in _list(manifest.get("provider"))), "")
    if said.get("holder") or provider:
        return said.get("holder") or provider
    credit = _text(manifest.get("attribution"))
    return credit if len(credit) <= 80 else ""


def _rights_note(manifest: dict[str, Any]) -> str:
    required = _dict(manifest.get("requiredStatement"))
    return (_text(required.get("value")) or _text(manifest.get("attribution")))[:_NOTE_MAX]


def _homepage(manifest: dict[str, Any]) -> str:
    for name in ("homepage", "related"):
        if found := next(filter(None, map(_address, _list(manifest.get(name)))), ""):
            return found
    pages = [one for one in _list(manifest.get("rendering")) if _dict(one).get("format") == "text/html"]
    return next(filter(None, map(_address, pages)), "")


def _search(manifest: dict[str, Any]) -> tuple[str, int]:
    for service in [*_list(manifest.get("service")), *_list(manifest.get("services"))]:
        of = _dict(service)
        kind = str(of.get("type") or of.get("@type") or "")
        profile = str(of.get("profile") or "")
        if kind == "SearchService2":
            version = 2
        elif kind == "SearchService1" or re.search(r"iiif\.io/api/search/[01]/(?:search|$)", profile):
            version = 1
        else:
            continue
        if address := _address(of):
            return address, version
    return "", 0


# -- the pages --------------------------------------------------------------------------


def _service(body: dict[str, Any]) -> tuple[str, Version]:
    """The image service of a picture, the newest version first."""
    found: dict[int, str] = {}
    for service in map(_dict, _list(body.get("service"))):
        said = " ".join(str(service.get(name) or "") for name in ("type", "@type", "@context")) + " " + str(service.get("profile") or "")
        known = re.search(r"ImageService([123])|/api/image/([123])/|/image-api/(1)\.", said)
        # A service without a version is of the time when there was only one kind.
        version = int(next(filter(None, known.groups()))) if known else 2 if "image" in said.lower() else 0
        address = _address(service).rstrip("/")
        if version and address:
            found.setdefault(version, address)
    if not found:
        return "", 0
    newest = max(found)
    return found[newest], cast(Version, newest)


def _takes_all(selector: dict[str, Any]) -> bool:
    """Whether the page shows the whole picture as it stands. PRKS cannot show a part of one, so such a page is left out."""
    return (str(selector.get("type") or selector.get("@type") or "").removeprefix("iiif:") == "ImageApiSelector"
            and selector.get("region") in (None, "full") and str(selector.get("rotation") or "0") == "0")


def _picture(value: object) -> tuple[dict[str, Any], list[str]]:
    """The picture of an annotation, and its terms with those around it. Of several to choose from, the library shows the first."""
    body = _dict(next(iter(_list(value)), None))
    kind = str(body.get("type") or body.get("@type") or "")
    if kind == "oa:Choice":
        inner = body.get("default")
    elif kind == "Choice":
        inner = body.get("items")
    elif kind == "SpecificResource":
        inner = body.get("source") if all(map(_takes_all, map(_dict, _list(body.get("selector"))))) else None
    else:
        return body, _statements(body)
    picture, terms = _picture(inner)
    return picture, [*_statements(body), *terms]


def _bodies(canvas: dict[str, Any]) -> Iterator[tuple[dict[str, Any], list[str], dict[str, Any]]]:
    """The pictures of the page, each with its terms and the annotation that puts it there."""
    for image in map(_dict, _list(canvas.get("images"))):
        yield *_picture(image.get("resource")), image
    for page in map(_dict, _list(canvas.get("items"))):
        for annotation in map(_dict, _list(page.get("items"))):
            yield *_picture(annotation.get("body")), annotation


_PART = re.compile(r"xywh=(pixel:|percent:)?" + ",".join([r"(\d{1,9}(?:\.\d{1,9})?)"] * 4))


def _covers(annotation: dict[str, Any], canvas: dict[str, Any]) -> bool:
    """Whether the picture fills the page, but for a small edge. Else a place on the page is no place in the picture."""
    target = next(iter(_list(annotation.get("target") or annotation.get("on"))), None)
    of = _dict(target)
    selector = next(iter(_list(of.get("selector"))), None)
    _canvas, _hash, part = _id(of.get("source") or of.get("full") or target).partition("#")
    if selector is not None:
        part = str(_dict(selector).get("value") or "?")
    if not part:
        return True
    found = _PART.fullmatch(part)
    if found is None:
        return False
    sides = (100, 100) if found[1] == "percent:" else (_whole(canvas.get("width")), _whole(canvas.get("height")))
    left, top, width, height = (float(one) for one in found.groups()[1:])
    return all(side and start <= side * _EDGE and side * (1 - _EDGE) <= start + length <= side * (1 + _EDGE)
               for side, start, length in ((sides[0], left, width), (sides[1], top, height)))


def _page(canvas: dict[str, Any], number: int) -> Optional[Page]:
    for body, terms, annotation in _bodies(canvas):
        if not _covers(annotation, canvas):
            continue
        kind = str(body.get("type") or body.get("@type") or "Image")
        if not kind.endswith("Image"):
            continue
        image, version = _service(body)
        if not image:
            image, version = _address(body), 0
        if image:
            name, canvas_id = _text(canvas.get("label")), _id(canvas)
            size = _whole(body.get("width")), _whole(body.get("height"))
            if not all(size):
                # The size of the page is in units of its own. An image service tells the pixels when PRKS asks.
                size = (0, 0) if version else (_whole(canvas.get("width")), _whole(canvas.get("height")))
            return Page(name=name[:NAME_MAX] if name.strip("-– ") else str(number), image=image, version=version,
                        width=size[0], height=size[1],
                        small=_address(next(iter(_list(canvas.get("thumbnail"))), None)), canvas=canvas_id if outbound.url_fits(canvas_id) else "",
                        canvas_width=_whole(canvas.get("width")), canvas_height=_whole(canvas.get("height")),
                        rights=_strictest([*_statements(canvas), *_statements(annotation), *terms]))
    return None


def _pages(manifest: dict[str, Any]) -> tuple[tuple[Page, ...], int]:
    """The pages, and how many places of the list have none."""
    first = _dict(next(iter(_list(manifest.get("sequences"))), None))
    canvases = _list(first.get("canvases")) or _list(manifest.get("items"))
    if len(canvases) > PAGES_MAX:
        raise NotAManifest("IIIF_TOO_MANY_PAGES")
    found = [_page(_dict(canvas), number) for number, canvas in enumerate(canvases, 1)]
    pages = tuple(page for page in found if page is not None and (page.version or (page.width and page.height)))
    return pages, len(canvases) - len(pages)


def read(raw: object) -> Source:
    """What the manifest says; :class:`NotAManifest` for anything else."""
    manifest = _dict(raw)
    kind = str(manifest.get("type") or manifest.get("@type") or "").removeprefix("sc:")
    if kind == "Collection":
        raise NotAManifest("IIIF_COLLECTION")
    if kind != "Manifest":
        raise NotAManifest("IIIF_NOT_A_MANIFEST")
    pages, left_out = _pages(manifest)
    rights_url = _rights_address(manifest)
    if not rights_url and (unread := _strictest(_statements(manifest))):
        # Terms without an address that PRKS can show still hold for each page.
        pages = tuple(replace(page, rights=_strictest([unread, page.rights])) for page in pages)
    if not pages:
        raise NotAManifest("IIIF_NO_PAGES")
    said = _said(manifest)
    search, search_version = _search(manifest)
    return Source(
        fields=lookup.kept_fields({
            "title": said.get("title") or _text(manifest.get("label")), "author_text": _authors(said.get("author", "")),
            "year": _year(said.get("date", "")), "location": said.get("place", ""), "doc_type": "archival"}),
        holder=_holder(manifest, said)[:NAME_MAX], shelfmark=said.get("shelfmark", "")[:NAME_MAX],
        rights_url=rights_url, rights_note=_rights_note(manifest), homepage=_homepage(manifest),
        search=search, search_version=search_version, pages=pages, left_out=left_out)


def _rights_address(manifest: dict[str, Any]) -> str:
    """The address as the library writes it: the ones of Creative Commons and RightsStatements.org begin with ``http:``."""
    found = _strictest(_statements(manifest))
    return found if re.fullmatch(r"https?://[^\s\"'<>]{1,500}", found) else ""


def _statements(of: dict[str, Any]) -> list[str]:
    """What a manifest, a page or a picture names as its terms. One without an address is a statement too."""
    return [re.sub(r"[^!-~]", "?", _id(one).strip())[:500] or "?" for name in ("rights", "license") for one in _list(of.get(name))]


def _strictest(statements: list[str]) -> str:
    return next((one for one in statements if not free(one)), statements[0] if statements else "")


_FREE = re.compile(
    r"https?://(?:(?:www\.)?creativecommons\.org/(?:"
    # A ported licence of an older version names its country, and any of them its language.
    r"licenses/(?:by(?:-nc)?(?:-nd|-sa)?|nc(?:-sa)?|sa)/(?:1\.0|2\.0|2\.5|3\.0|4\.0)(?:/[a-z]{2,8})?"
    r"|publicdomain/(?:zero|mark)/1\.0)(?:/(?:deed|legalcode)(?:\.[a-z_-]{2,8})?)?/?"
    r"|(?:www\.)?rightsstatements\.org/(?:vocab|page)/(?:NoC-US|NoC-NC|NKC)/[0-9.]+/?)", re.I)


def free(rights_url: str) -> bool:
    """Whether the terms let anyone keep a copy: Creative Commons, the public domain, or no known copyright."""
    return _FREE.fullmatch(rights_url) is not None


def may_keep(source: str, page: str) -> bool:
    """Whether anyone may keep a copy of a page, by the terms of its source and its own; each can be empty, not both."""
    said = [one for one in (source, page) if one]
    return bool(said) and all(map(free, said))


# -- a search in the text ---------------------------------------------------------------


@dataclass(frozen=True)
class Hit:
    canvas: str
    before: str
    match: str
    after: str
    #: Left, top, width and height on the canvas, or None for the whole page.
    box: Optional[tuple[float, float, float, float]]


_HIT_TEXT = 200
_NUMBER = r"(\d{1,9}(?:\.\d{1,9})?)"
_BOX = re.compile(r"xywh=(?:pixel:)?" + ",".join([_NUMBER] * 4))


def _spot(target: object) -> tuple[str, Optional[tuple[float, float, float, float]]]:
    of = _dict(target)
    whole = _id(of.get("source") or of.get("full") or target)
    selector = _dict(next(iter(_list(of.get("selector"))), None))
    canvas, _hash, part = whole.partition("#")
    found = _BOX.search(part or str(selector.get("value") or ""))
    return canvas, cast("tuple[float, float, float, float]", tuple(map(float, found.groups()))) if found else None


def _quoted(value: object, *, end: bool = False) -> str:
    text = _text(value)
    if text and isinstance(value, str):
        # The space between these words and the found ones.
        text = " " * value[0].isspace() + text + " " * value[-1].isspace()
    return text[-_HIT_TEXT:] if end else text[:_HIT_TEXT]


def read_hits(answer: object, version: int) -> list[Hit]:
    """The places that a search service of version 1 or 2 names, in its order, with the words around each."""
    said = _dict(answer)
    around: dict[str, tuple[str, str, str]] = {}
    if version == 2:
        for page in map(_dict, _list(said.get("annotations"))):
            for one in map(_dict, _list(page.get("items"))):
                target = _dict(one.get("target"))
                quote = _dict(next(iter(_list(target.get("selector"))), None))
                around.setdefault(_id(target.get("source")), (
                    _quoted(quote.get("prefix"), end=True), _quoted(quote.get("exact")), _quoted(quote.get("suffix"))))
        rows = [(_id(one), one.get("target"), _dict(next(iter(_list(one.get("body"))), None)).get("value"))
                for one in map(_dict, _list(said.get("items")))]
    else:
        for one in map(_dict, _list(said.get("hits"))):
            for name in map(_id, _list(one.get("annotations"))):
                around.setdefault(name, (_quoted(one.get("before"), end=True), _quoted(one.get("match")), _quoted(one.get("after"))))
        rows = [(_id(one), one.get("on"), _dict(next(iter(_list(one.get("resource"))), None)).get("chars"))
                for one in map(_dict, _list(said.get("resources")))]
    hits: list[Hit] = []
    for name, target, words in rows:
        canvas, box = _spot(target)
        before, match, after = around.get(name, ("", "", ""))
        if canvas:
            hits.append(Hit(canvas, before, match or _quoted(words), after, box))
    return hits


def has_more(answer: object) -> bool:
    said = _dict(answer)
    return bool(said.get("next") or _dict(said.get("within")).get("next"))
