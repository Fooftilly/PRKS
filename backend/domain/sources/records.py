"""What several adapters read alike: XML from outside, and a licence by its address."""

from __future__ import annotations

import re
from typing import Any
from xml.etree import ElementTree  # nosec B405 - only builds the tree; `xml_root` parses without a DTD
from xml.parsers import expat  # nosec B407 - `xml_root` refuses every DTD, so no entity can be declared

_MOST_DEPTH = 50


def xml_root(body: bytes) -> ElementTree.Element:
    """The root of an XML answer, or ``ValueError``.

    A document with a DTD is refused, so there are no entities and nothing is
    loaded from another address. The size is the bound of the service.
    """
    builder = ElementTree.TreeBuilder()
    parser = expat.ParserCreate(namespace_separator="}")
    parser.buffer_text = True
    depth = 0

    def name(text: str) -> str:
        return "{" + text if "}" in text else text

    def start(tag: str, attributes: dict[str, str]) -> None:
        nonlocal depth
        depth += 1
        if depth > _MOST_DEPTH:
            raise ValueError("XML nested too deep")
        builder.start(name(tag), {name(key): value for key, value in attributes.items()})

    def end(tag: str) -> None:
        nonlocal depth
        depth -= 1
        builder.end(name(tag))

    def refuse(*_: Any) -> None:
        raise ValueError("XML with a DTD")

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = builder.data
    parser.StartDoctypeDeclHandler = refuse
    try:
        parser.Parse(body, True)
    except expat.ExpatError:
        raise ValueError("not XML") from None
    return builder.close()


_LICENCE = re.compile(r"https?://(?:www\.)?creativecommons\.org/(licenses|publicdomain)/([a-z+-]+)(?:/(\d\.\d))?", re.I)


def creative_commons(address: str) -> str:
    """``public``, or a name such as ``CC BY-NC 4.0``; "" for an address of no Creative Commons licence."""
    found = _LICENCE.match(address)
    if found is None:
        return ""
    kind, name, version = found.groups()
    if kind.lower() == "publicdomain" or name.lower() == "publicdomain":
        return "public"
    return f"CC {name.upper()}{' ' + version if version else ''}"
