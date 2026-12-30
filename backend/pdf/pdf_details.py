"""Write a copy of a PDF that carries bibliographic details (#2247).

The document information dictionary and the XMP packet of the copy get the
given values; every other key, property and object stays. A field without a
value keeps what the file says. PRKS becomes the Producer, and the XMP
history names it and the Producer it replaces.

PyMuPDF and the XML parser run in a restricted child process
(``backend.runtime.restricted_process``): the file and its XMP packet are
untrusted.
"""

from __future__ import annotations

import json
import os
import re
import sys
import xml.etree.ElementTree as ET  # nosec B405 - parsed only in the confined child, without a DTD
from dataclasses import asdict, dataclass
from typing import Any, Optional

from backend.runtime import restricted_process

TIMEOUT_SECONDS = 60.0
_DETAILS_NAME = "details.json"

SIGNED = "signed"
PROTECTED = "protected"
UNREADABLE = "unreadable"


class DetailsUnavailable(restricted_process.ProcessingUnavailable):
    """PyMuPDF cannot be imported, or the host cannot confine it."""


class DetailsRefused(Exception):
    """The file cannot carry details: ``reason`` is SIGNED, PROTECTED or UNREADABLE."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class Details:
    """What the copy says. An empty value leaves the field of the file as it is."""

    producer: str
    written_at: str  # UTC, ``YYYY-MM-DDTHH:MM:SSZ``
    title: str = ""
    creators: tuple[str, ...] = ()
    description: str = ""
    subjects: tuple[str, ...] = ()
    date: str = ""
    publisher: str = ""
    publication: str = ""
    volume: str = ""
    number: str = ""
    pages: str = ""
    doi: str = ""


_NS = {
    "x": "adobe:ns:meta/",
    "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "dc": "http://purl.org/dc/elements/1.1/",
    # A namespace name, compared as text and never opened.
    "prism": "http://prismstandard.org/namespaces/basic/2.0/",  # NOSONAR python:S5332
    "pdf": "http://ns.adobe.com/pdf/1.3/",
    "xmp": "http://ns.adobe.com/xap/1.0/",
    "xmpMM": "http://ns.adobe.com/xap/1.0/mm/",
    "stEvt": "http://ns.adobe.com/xap/1.0/sType/ResourceEvent#",
}
_XML_LANG = "{http://www.w3.org/XML/1998/namespace}lang"
_PACKET = ('<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n', '\n<?xpacket end="w"?>')
_LIST_SEPARATOR = "; "


def _q(name: str) -> str:
    prefix, local = name.split(":")
    return f"{{{_NS[prefix]}}}{local}"


class _Packet(ET.TreeBuilder):
    """Keeps the prefixes of the file for the namespaces PRKS does not write itself."""

    def start_ns(self, prefix: str, uri: str) -> None:
        if prefix and uri not in _NS.values() and prefix not in _NS and not re.fullmatch(r"ns\d+", prefix):
            ET.register_namespace(prefix, uri)


def _parse_packet(packet: str) -> Optional[ET.Element]:
    """The ``rdf:RDF`` element of an XMP packet; None when there is no usable one."""
    if not packet.strip() or "<!DOCTYPE" in packet or "<!ENTITY" in packet:
        return None
    try:
        parser = ET.XMLParser(target=_Packet())  # nosec B314 - see the import
        parser.feed(packet.strip().encode())
        root: ET.Element = parser.close()
    except (ET.ParseError, ValueError):
        return None
    return root if root.tag == _q("rdf:RDF") else root.find(_q("rdf:RDF"))


def _array(kind: str, values: tuple[str, ...], *, lang: bool = False) -> ET.Element:
    array = ET.Element(_q(f"rdf:{kind}"))
    for value in values:
        item = ET.SubElement(array, _q("rdf:li"), {_XML_LANG: "x-default"} if lang else {})
        item.text = value
    return array


def _properties(details: Details) -> dict[str, str | ET.Element]:
    text = {
        "dc:title": _array("Alt", (details.title,), lang=True) if details.title else "",
        "dc:creator": _array("Seq", details.creators) if details.creators else "",
        "dc:description": _array("Alt", (details.description,), lang=True) if details.description else "",
        "dc:subject": _array("Bag", details.subjects) if details.subjects else "",
        "pdf:Keywords": _LIST_SEPARATOR.join(details.subjects),
        "dc:date": _array("Seq", (details.date,)) if details.date else "",
        "dc:publisher": _array("Bag", (details.publisher,)) if details.publisher else "",
        "prism:publicationName": details.publication,
        "prism:volume": details.volume,
        "prism:number": details.number,
        "prism:pageRange": details.pages,
        "prism:doi": details.doi,
        "pdf:Producer": details.producer,
        "xmp:ModifyDate": details.written_at,
        "xmp:MetadataDate": details.written_at,
    }
    return {name: value for name, value in text.items() if isinstance(value, ET.Element) or value}


def _event(action: str, agent: str, when: str = "") -> ET.Element:
    item = ET.Element(_q("rdf:li"), {_q("rdf:parseType"): "Resource"})
    for name, value in (("action", action), ("when", when), ("softwareAgent", agent)):
        if value:
            ET.SubElement(item, _q(f"stEvt:{name}")).text = value
    return item


def merged_packet(packet: str, details: Details, old_producer: str) -> str:
    """``packet`` with the details in place of its own values for the same properties."""
    for prefix, uri in _NS.items():
        ET.register_namespace(prefix, uri)
    rdf = _parse_packet(packet)
    if rdf is None:
        rdf = ET.Element(_q("rdf:RDF"))
    properties = _properties(details)
    names = {_q(name) for name in properties}
    history = ET.Element(_q("rdf:Seq"))
    producer = _q("pdf:Producer")
    if not old_producer:
        old_producer = next((said.strip() for one in rdf.findall(_q("rdf:Description"))
                             if (said := one.get(producer) or one.findtext(producer))), "")
    for description in rdf.findall(_q("rdf:Description")):
        for name in names & set(description.attrib):
            del description.attrib[name]
        for child in list(description):
            if child.tag == _q("xmpMM:History"):
                history.extend(child.findall(f"{_q('rdf:Seq')}/{_q('rdf:li')}"))
            elif child.tag not in names:
                continue
            description.remove(child)
    if old_producer and old_producer != details.producer:
        history.append(_event("produced", old_producer))
    history.append(_event("saved", details.producer, details.written_at))

    own = ET.SubElement(rdf, _q("rdf:Description"), {_q("rdf:about"): _about(rdf)})
    for name, value in properties.items():
        element = ET.SubElement(own, _q(name))
        if isinstance(value, ET.Element):
            element.append(value)
        else:
            element.text = value
    ET.SubElement(own, _q("xmpMM:History")).append(history)
    meta = ET.Element(_q("x:xmpmeta"))
    meta.append(rdf)
    return ET.tostring(meta, encoding="unicode").join(_PACKET)


def _about(rdf: ET.Element) -> str:
    """Every ``rdf:Description`` of a packet names the same resource."""
    first = rdf.find(_q("rdf:Description"))
    return "" if first is None else first.get(_q("rdf:about"), "")


def _is_signed(doc: Any) -> bool:
    if doc.xref_get_key(doc.pdf_catalog(), "Perms")[0] != "null":
        return True
    return any(doc.xref_get_key(xref, "ByteRange")[0] == "array" for xref in range(1, doc.xref_length()))


def _info(doc: Any) -> int:
    """The object number of the document information dictionary, made when the file has none."""
    kind, value = doc.xref_get_key(-1, "Info")
    if kind == "xref":
        return int(value.split()[0])
    xref = int(doc.get_new_xref())
    doc.update_object(xref, "<<>>")
    doc.xref_set_key(-1, "Info", f"{xref} 0 R")
    return xref


def _write(source: str, target: str, details: Details) -> None:
    import pymupdf

    try:
        doc = pymupdf.open(source, filetype="pdf")
    except Exception:
        raise DetailsRefused(UNREADABLE) from None
    try:
        if doc.needs_pass or (doc.metadata or {}).get("encryption"):
            raise DetailsRefused(PROTECTED)
        try:
            if not doc.is_pdf or doc.page_count < 1:
                raise DetailsRefused(UNREADABLE)
            if _is_signed(doc):
                raise DetailsRefused(SIGNED)
            old_producer = str((doc.metadata or {}).get("producer") or "").strip()
            packet = merged_packet(doc.get_xml_metadata() or "", details, old_producer)
            info = _info(doc)
            for key, value in (
                ("Title", details.title),
                ("Author", _LIST_SEPARATOR.join(details.creators)),
                ("Subject", details.description),
                ("Keywords", _LIST_SEPARATOR.join(details.subjects)),
                ("Producer", details.producer),
                ("ModDate", "D:" + re.sub(r"[-:T]", "", details.written_at)),
            ):
                if value:
                    doc.xref_set_key(info, key, pymupdf.get_pdf_str(value))
            doc.set_xml_metadata(packet)
            # A plain full write keeps every page, annotation and structure object as it is.
            doc.save(target, garbage=0, clean=False, deflate=False)
        except DetailsRefused:
            raise
        except Exception:
            raise DetailsRefused(UNREADABLE) from None
    finally:
        doc.close()


def write(source: str, target: str, details: Details, timeout: float = TIMEOUT_SECONDS) -> None:
    """Write the PDF at ``source`` to ``target`` with ``details``. ``source`` is only read.

    Raises :class:`DetailsRefused` and :class:`DetailsUnavailable`.
    """
    path = os.path.abspath(source)
    outcome = restricted_process.run(
        "backend.pdf.pdf_details", [path], reads=[path], limits=restricted_process.Limits.rewrite(timeout, path),
        files={_DETAILS_NAME: json.dumps(asdict(details)).encode()}, output_to=os.path.abspath(target))
    if outcome.status == "unconfined" or outcome.result.get("unavailable"):
        raise DetailsUnavailable()
    refused = outcome.result.get("refused")
    if refused in (SIGNED, PROTECTED):
        raise DetailsRefused(refused)
    if outcome.status != "ok" or refused or outcome.output is None:
        raise DetailsRefused(UNREADABLE)


def _child_main(argv: list[str]) -> None:
    """``... SOURCE``: the details and the written PDF are in the working directory, its scratch."""
    try:
        import pymupdf  # noqa: F401
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    with open(_DETAILS_NAME, encoding="utf-8") as handle:
        given = json.load(handle)
    details = Details(**{**given, "creators": tuple(given["creators"]), "subjects": tuple(given["subjects"])})
    try:
        _write(argv[0], restricted_process.OUTPUT_NAME, details)
    except DetailsRefused as refused:
        restricted_process.write_result({"refused": refused.reason})
        return
    restricted_process.write_result({"written": True})


if __name__ == "__main__":
    _child_main(sys.argv[1:])
