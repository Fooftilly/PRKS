"""The dictionaries PRKS can download, and where each one comes from (#2349)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Optional

HOST = "kaikki.org"


@dataclass(frozen=True)
class Source:
    path: str
    #: Measured with the files of October 2026, for a reader who decides before the download.
    download_bytes: int
    stored_bytes: int


#: By Wiktionary's language code; ``prks.dictionary_entries`` has one partition for each.
SOURCES: Mapping[str, Source] = MappingProxyType({
    "en": Source("/dictionary/English/kaikki.org-dictionary-English.jsonl.gz", 534_000_000, 340_000_000),
    "sh": Source("/dictionary/Serbo-Croatian/kaikki.org-dictionary-SerboCroatian.jsonl.gz", 34_000_000, 53_000_000),
})


#: The separate codes that Wiktionary's Serbo-Croatian covers.
_SERBO_CROATIAN = frozenset({"sh", "sr", "hr", "bs"})


def dictionary_of(language: str) -> Optional[str]:
    """The dictionary with the words of ``language``, a BCP 47 tag; ``None`` when PRKS has none."""
    base = language.split("-", 1)[0].lower()
    if base in _SERBO_CROATIAN:
        return "sh"
    return base if base in SOURCES else None


def url_of(language: str) -> str:
    return f"https://{HOST}{SOURCES[language].path}"
