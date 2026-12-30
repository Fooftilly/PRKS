"""What makes two records the same publication.

Shared by the citation import (``bib_import``) and the check of a file that
is being added (``alike``): identifiers match by key, titles and names by
their words without case, accents and punctuation.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Optional, Sequence

from backend.domain.works.credits import whole_author_list
from backend.domain.works.identifiers import doi_key, isbn_keys

PART_TYPES = frozenset({"inbook", "incollection", "inproceedings"})


def identifier_keys(fields: dict[str, str]) -> list[tuple[str, str]]:
    keys: list[tuple[str, str]] = []
    doi = doi_key(fields.get("doi"))
    if doi:
        keys.append(("doi", doi))
    if fields.get("doc_type") not in PART_TYPES:
        keys.extend(("isbn", key) for key in isbn_keys(fields.get("isbn")))
    return keys


# Letters that no accent makes, so that decomposition leaves them.
_BASE_LETTERS = str.maketrans({"\u0111": "d", "\u00f0": "d", "\u0142": "l", "\u00f8": "o", "\u0127": "h",
                               "\u0131": "i", "\u00e6": "ae", "\u0153": "oe", "\u00fe": "th"})
_NOT_WORD_RE = re.compile(r"[\W_]+")
_YEAR_RE = re.compile(r"\d{4}")


def words(value: Optional[str]) -> str:
    """``value`` without case, accents and punctuation: its words, one space apart."""
    letters = unicodedata.normalize("NFKD", (value or "").casefold())
    plain = "".join(c for c in letters if not unicodedata.combining(c)).translate(_BASE_LETTERS)
    return _NOT_WORD_RE.sub(" ", plain).strip()


def family(name: Optional[str]) -> str:
    """The last word of a ``Family, Given`` or ``Given Family`` name's family part."""
    return words((name or "").split(",", 1)[0]).rpartition(" ")[2]


@dataclass(frozen=True)
class Citation:
    """What tells one publication from another when it has no shared identifier."""

    title: str
    year: str
    authors: frozenset[str]
    parts: tuple[str, str, str]

    @classmethod
    def read(cls, title: Optional[str], fields: dict[str, Optional[str]], linked: Sequence[str] = ()) -> Citation:
        written = fields.get("year") or fields.get("published_date") or ""
        year = _YEAR_RE.search(written)
        text = fields.get("author_text")
        whole = whole_author_list(text, linked)
        first = whole[0] if whole else None
        # Without a whole list the text and the linked People were edited apart, and either can be right.
        names = ((linked[first] if isinstance(first, int) else first,) if whole
                 else ((text or "").split(";")[0], *linked[:1]))
        return cls(words(title), year.group() if year else words(written), frozenset(filter(None, map(family, names))),
                   (doi_key(fields.get("doi")) or "", words(fields.get("volume")), words(fields.get("issue"))))

    def matches(self, other: Citation) -> bool:
        """Whether two of one title and year are probably one publication."""
        return ((bool(self.authors & other.authors) or self.authors == other.authors)
                and not any(mine and theirs and mine != theirs
                            for mine, theirs in zip(self.parts, other.parts)))
