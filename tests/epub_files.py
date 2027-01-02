"""EPUB files for tests: a small book of version 2 or 3, and the pieces to break it."""

from __future__ import annotations

import io
import zipfile
from typing import Mapping, Optional

from PIL import Image

CONTAINER = """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"""

PROTECTED = """<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
<enc:EncryptedData><enc:EncryptionMethod Algorithm="%s"/><enc:CipherData><enc:CipherReference URI="%s"/></enc:CipherData>
</enc:EncryptedData></encryption>"""

STYLE = """@import url("https://tracker.example/a.css");
p { text-indent: 1.2em; background: url(https://tracker.example/b.png) } .verse { font-style: italic; position: fixed }"""


def page(title: str, body: str) -> str:
    return ('<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n'
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
            f'<head><title>{title}</title><link rel="stylesheet" type="text/css" href="../style/book.css"/></head>'
            f"<body>{body}</body></html>")


def picture(color: tuple[int, int, int], size: tuple[int, int] = (600, 900)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="JPEG")
    return out.getvalue()


def _prose(name: str, count: int) -> str:
    return "".join(f"<p>{name}, paragraph {at}. The harbour of the town was quiet, and the ships waited for the wind. "
                   "Nobody on the quay asked when it would come.</p>" for at in range(1, count + 1))


FIRST = ('<section epub:type="chapter"><h1 id="one">The Harbour</h1>'
         '<span epub:type="pagebreak" id="page7" title="7"/>'
         "<p>The lighthouse keeper wrote a letter to the marmalade merchant.<a epub:type=\"noteref\" href=\"#n1\">1</a></p>"
         '<p class="verse">Slow is the tide.</p><img src="../images/map.jpg" alt="Map of the harbour"/>'
         f"{_prose('Harbour', 30)}"
         '<span epub:type="pagebreak" id="page8" title="8"/><p>On the next page the wind rises.</p>'
         '<aside epub:type="footnote" id="n1"><p>The letter is lost.</p></aside></section>')
SECOND = (f'<section><h1 id="two">The Mountain</h1><p>Snow lay on the pass. See <a href="one.xhtml#page8">page 8</a>.</p>'
          f"{_prose('Mountain', 30)}</section>")
HOSTILE = ('<h1>Hostile</h1><p onclick="window.hurt=1">Plain words.</p><script>window.hurt=1</script>'
           '<img src="https://tracker.example/pixel.png" onerror="window.hurt=1" alt="Foreign"/>'
           '<iframe src="https://tracker.example/"></iframe><a href="javascript:window.hurt=1">Click</a>'
           '<form action="https://tracker.example/"><input name="password"/></form>'
           '<svg xmlns="http://www.w3.org/2000/svg"><script>window.hurt=1</script></svg>'
           '<object data="https://tracker.example/x"></object>')


def book(*, version: int = 3, metadata: Optional[str] = None, sections: Optional[Mapping[str, str]] = None,
         files: Optional[Mapping[str, str | bytes]] = None, cover: bool = True) -> bytes:
    """A whole EPUB. ``sections`` is the text of each by its file name; ``files`` adds entries or replaces them."""
    texts = dict(sections) if sections is not None else {"one": FIRST, "two": SECOND}
    said = metadata if metadata is not None else (
        '<dc:title>The Marmalade Letters</dc:title><dc:creator id="a">Mira Kos</dc:creator>'
        '<dc:creator id="t">Tom Translator</dc:creator><meta refines="#t" property="role">trl</meta>'
        "<dc:publisher>Harbour Press</dc:publisher><dc:date>2019-04-02</dc:date>"
        '<dc:identifier id="id">urn:isbn:9780306406157</dc:identifier><dc:language>en</dc:language>')
    items = "".join(f'<item id="{name}" href="text/{name}.xhtml" media-type="application/xhtml+xml"/>' for name in texts)
    items += '<item id="css" href="style/book.css" media-type="text/css"/><item id="map" href="images/map.jpg" media-type="image/jpeg"/>'
    if cover:
        items += ('<item id="cover" href="images/cover.jpg" media-type="image/jpeg"'
                  f'{" properties=" + chr(34) + "cover-image" + chr(34) if version == 3 else ""}/>')
    names = list(texts)
    if version == 3:
        items += '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        listed = "".join(f'<li><a href="text/{name}.xhtml">{"The Harbour" if name == "one" else "The Mountain" if name == "two" else name.title()}</a></li>'
                         for name in names)
        contents = {"OEBPS/nav.xhtml": page("Contents", (
            f'<nav epub:type="toc"><h1>Contents</h1><ol>{listed}</ol></nav>'
            + ('<nav epub:type="page-list"><ol><li><a href="text/one.xhtml#page7">7</a></li><li><a href="text/one.xhtml#page8">8</a></li></ol></nav>'
               if "one" in texts else "")))}
        attributes = ""
    else:
        items += '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
        points = "".join(f'<navPoint id="p{at}" playOrder="{at}"><navLabel><text>{name.title()}</text></navLabel>'
                         f'<content src="text/{name}.xhtml"/></navPoint>' for at, name in enumerate(names, 1))
        contents = {"OEBPS/toc.ncx": (
            '<?xml version="1.0"?><!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">'
            f'<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>{points}</navMap></ncx>')}
        attributes = ' toc="ncx"'
        said += '<meta name="cover" content="cover"/>' if cover else ""
    package = (f'<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="{version}.0" unique-identifier="id">'
               f'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">{said}</metadata>'
               f"<manifest>{items}</manifest><spine{attributes}>" + "".join(f'<itemref idref="{name}"/>' for name in names)
               + "</spine></package>")
    entries: dict[str, str | bytes] = {
        "META-INF/container.xml": CONTAINER, "OEBPS/package.opf": package, "OEBPS/style/book.css": STYLE,
        "OEBPS/images/map.jpg": picture((90, 120, 160), (400, 260)), **contents,
        **{f"OEBPS/text/{name}.xhtml": page(name.title(), body) for name, body in texts.items()}}
    if cover:
        entries["OEBPS/images/cover.jpg"] = picture((120, 40, 60))
    entries.update(files or {})
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip")
        for name, data in entries.items():
            archive.writestr(name, data)
    return out.getvalue()
