"""The letters of a Markdown or plain text file. Nothing here reads a structure in it.

``frontend-app/src/features/text-file/decode.ts`` finds the encoding by the same rules, so that Search has the
words that the reader shows.
"""

from __future__ import annotations

import codecs
from typing import Final

# Letters that Central European files have where Western ones have other signs, and the reverse.
_CENTRAL: Final = frozenset(b"\x8a\x8d\x8e\x9a\x9d\x9e\xb3\xb9\xc6\xc8\xd0\xe6\xe8\xf0\xf8")
_WESTERN: Final = frozenset(b"\xc0\xca\xcc\xd1\xd2\xe0\xe5\xea\xec\xf1\xf2\xfb")
_LOOKED_AT: Final = 1_000_000
#: The most bytes that one letter has in an encoding named here.
_WIDEST: Final = 4


def _code_page(data: bytes) -> str:
    """Of a text that is not UTF-8: Cyrillic words are runs of high bytes, Latin ones have single accents."""
    high = sum(byte >= 0x80 for byte in data)
    runs = sum(one >= 0xC0 and two >= 0xC0 for one, two in zip(data, data[1:]))
    if runs > high / 2:
        return "cp1251"
    central, western = sum(byte in _CENTRAL for byte in data), sum(byte in _WESTERN for byte in data)
    return "cp1250" if central > western else "cp1252"


def encoding_of(data: bytes, *, cut: bool) -> str:
    """``cut``: the file goes on after ``data``, so the last letter can miss a part."""
    if data.startswith(codecs.BOM_UTF16_LE):
        return "utf-16-le"
    if data.startswith(codecs.BOM_UTF16_BE):
        return "utf-16-be"
    start = data[:2000]
    if start[1::2].count(0) > len(start) / 5:
        return "utf-16-le"
    if start[::2].count(0) > len(start) / 5:
        return "utf-16-be"
    try:
        codecs.getincrementaldecoder("utf-8")().decode(data, final=not cut)
        return "utf-8"
    except UnicodeDecodeError:
        return _code_page(data[:_LOOKED_AT])


def read(path: str, most: int) -> tuple[str, bool]:
    """The first ``most`` letters of the file, and whether it has more."""
    with open(path, "rb") as handle:
        data = handle.read(most * _WIDEST)
        more = bool(handle.read(1))
    text = codecs.getincrementaldecoder(encoding_of(data, cut=more))("replace").decode(data, final=not more)
    text = text.removeprefix("\ufeff").replace("\x00", " ")
    return text[:most], more or len(text) > most
