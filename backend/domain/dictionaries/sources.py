"""The dictionaries PRKS can download, and where each one comes from (#2349)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType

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


def url_of(language: str) -> str:
    return f"https://{HOST}{SOURCES[language].path}"
