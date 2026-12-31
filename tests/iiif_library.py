"""A library with a IIIF server, for tests: it answers ``outbound.visit`` from memory, and no test reaches a real one."""

from __future__ import annotations

import io
import json
import re
from collections.abc import Container, Iterator
from contextlib import contextmanager
from email.message import Message
from typing import Any, Optional
from unittest import mock

from PIL import Image

from backend.domain.works import iiif_images
from backend.runtime import outbound

HOST = "https://library.example"
MANIFEST = HOST + "/ms-7/manifest"
FREE = "http://creativecommons.org/publicdomain/mark/1.0/"
SIDE = (2600, 3900)


def _service(base: str, version: int, level: int) -> dict[str, Any]:
    if version == 3:
        return {"id": base, "type": "ImageService3", "profile": f"level{level}"}
    return {"@id": base, "@context": "http://iiif.io/api/image/2/context.json",
            "profile": f"http://iiif.io/api/image/2/level{level}.json"}


def manifest3(pages: int = 3, *, rights: str = FREE, search: bool = True, level: int = 2) -> dict[str, Any]:
    items = []
    for number in range(1, pages + 1):
        base = f"{HOST}/image/{number}"
        items.append({
            "id": f"{HOST}/canvas/{number}", "type": "Canvas", "label": {"none": [f"{(number + 1) // 2}{'rv'[(number + 1) % 2]}"]},
            "width": SIDE[0] * 2, "height": SIDE[1] * 2,
            "items": [{"type": "AnnotationPage", "items": [{"type": "Annotation", "motivation": "painting", "body": {
                "id": base + "/full/max/0/default.jpg", "type": "Image", "width": SIDE[0], "height": SIDE[1],
                "service": [_service(base, 3, level)]}}]}],
        })
    return {
        "@context": "http://iiif.io/api/presentation/3/context.json", "id": MANIFEST, "type": "Manifest",
        "label": {"de": ["Hs. 7"], "en": ["MS 7"]},
        "metadata": [
            {"label": {"en": ["Title"]}, "value": {"en": ["Book of <i>Hours</i>"]}},
            {"label": {"en": ["Author(s)"]}, "value": {"none": ["Hugo, von Sankt Victor -- (GND: 118554530)"]}},
            {"label": {"en": ["Date"]}, "value": {"en": ["around 1420"]}},
            {"label": {"en": ["Place of Origin (English)"]}, "value": {"en": ["Bruges"]}},
            {"label": {"en": ["Shelfmark"]}, "value": {"en": ["MS 7"]}}],
        "provider": [{"type": "Agent", "label": {"en": ["Example Library", "1 Old Street"]}}],
        "requiredStatement": {"label": {"en": ["Attribution"]}, "value": {"en": ["Example Library, MS 7"]}},
        "rights": rights, "homepage": [{"id": HOST + "/ms-7", "type": "Text", "format": "text/html"}],
        "service": [{"id": HOST + "/ms-7/search", "type": "SearchService2"}] if search else [],
        "items": items,
    }


def manifest2(pages: int = 2) -> dict[str, Any]:
    return {
        "@context": "http://iiif.io/api/presentation/2/context.json", "@id": MANIFEST, "@type": "sc:Manifest",
        "label": "Atlas (Clm 5)", "attribution": "Old State Library", "license": "http://rightsstatements.org/vocab/InC/1.0/",
        "metadata": [{"label": [{"@language": "de", "@value": "Datierung"}, {"@language": "en", "@value": "Date"}], "value": "1688-01-01"},
                     {"label": "Published", "value": "Murnau : Lux, [1951]"}],
        "related": {"@id": "http://library.example/atlas"},
        "service": {"@id": HOST + "/atlas/search", "profile": "http://iiif.io/api/search/1/search"},
        "sequences": [{"canvases": [{
            "@id": f"{HOST}/canvas/{number}", "@type": "sc:Canvas", "label": " - ", "width": 1000, "height": 1500,
            "images": [{"resource": {"@type": "oa:Choice", "default": {
                "@id": f"http://library.example/image/{number}/full/full/0/default.jpg", "@type": "dctypes:Image", "width": 1000,
                "height": 1500, "service": _service(f"http://library.example/image/{number}", 2, 2)}, "item": []}}],
        } for number in range(1, pages + 1)]}],
    }


INFO: dict[str, Any] = {
    "@context": "http://iiif.io/api/image/3/context.json", "type": "ImageService3", "profile": "level2", "width": SIDE[0], "height": SIDE[1],
    "tiles": [{"width": 1024, "scaleFactors": [1, 2, 4]}], "sizes": [{"width": 325, "height": 488}]}

HITS = {"type": "AnnotationPage", "items": [
    {"id": HOST + "/hit/1", "type": "Annotation", "body": {"type": "TextualBody", "value": "arca"},
     "target": HOST + "/canvas/2#xywh=520,780,1040,390"},
    {"id": HOST + "/hit/2", "type": "Annotation", "body": {"value": "arca"}, "target": HOST + "/canvas/99#xywh=1,1,1,1"}],
    "annotations": [{"items": [{"target": {"type": "SpecificResource", "source": HOST + "/hit/1", "selector": [
        {"type": "TextQuoteSelector", "prefix": "in ", "exact": "arca", "suffix": " Noe"}]}}]}]}

_IMAGE = re.compile(re.escape(HOST) + r"/image/(\d+)/(full|\d+,\d+,\d+,\d+)/(full|max|\d+,\d*)/(\d+)/(?:default|native)\.jpg")


def drawn(number: int, width: int, height: int) -> bytes:
    """A page whose upper left quarter has a color of its own."""
    page = Image.new("RGB", (width, height), (240, 232, 214))
    page.paste(((number * 70) % 200, 60, 90), (0, 0, max(1, width // 2), max(1, height // 2)))
    out = io.BytesIO()
    page.save(out, "JPEG", quality=70)
    return out.getvalue()


class Library:
    def __init__(self, manifest: Any = None) -> None:
        self.manifest = manifest3() if manifest is None else manifest
        self.info: Any = INFO
        self.asked: list[str] = []
        self.gone = False
        #: Address -> status, content type and body, before the usual answers.
        self.other: dict[str, tuple[int, str, bytes]] = {}

    def _answer(self, url: str) -> tuple[int, str, bytes]:
        if url in self.other:
            return self.other[url]
        if url == MANIFEST:
            return 200, "application/ld+json", json.dumps(self.manifest).encode()
        if url.endswith("/info.json"):
            return 200, "application/json", json.dumps(self.info).encode()
        if "/search?q=" in url:
            return 200, "application/json", json.dumps(HITS).encode()
        picture = _IMAGE.fullmatch(url)
        if picture is None:
            return 404, "text/html", b"no"
        region, size = picture[2], picture[3]
        whole = SIDE if region == "full" else (int(region.split(",")[2]), int(region.split(",")[3]))
        if size in ("full", "max"):
            wide, high = whole
        else:
            first, _comma, second = size.partition(",")
            wide = int(first)
            high = int(second) if second else round(whole[1] * wide / whole[0])
        return 200, "image/jpeg", drawn(int(picture[1]), *((high, wide) if picture[4] in ("90", "270") else (wide, high)))

    def visit(self, service: outbound.Service, url: str, *, types: Container[str], own_network: str = "") -> outbound.Visit:
        url = outbound.site_url(url)
        self.asked.append(url)
        if self.gone:
            raise OSError("no route")
        status, content_type, body = self._answer(url)
        headers = Message()
        headers["Content-Type"] = content_type
        headers["Content-Length"] = str(len(body))
        return outbound.Visit(url, status, headers, body[:service.max_answer_bytes] if content_type in types else b"")


@contextmanager
def library(found: Optional[Library] = None) -> Iterator[Library]:
    found = found or Library()
    iiif_images._sizes.clear()
    with mock.patch.object(outbound, "visit", found.visit):
        yield found
