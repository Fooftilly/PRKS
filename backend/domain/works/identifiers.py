"""DOI and ISBN spellings and the keys duplicate detection compares.

A DOI is stored as typed: bare, ``doi:``-labelled or as a resolver URL.
:func:`doi_name` reads the DOI that text names, and :func:`doi_key` folds
it to lower case, since DOIs are case-insensitive. An ISBN field may hold
several ISBNs in either length; :func:`isbn_keys` gives each one as ISBN-13
digits, so an ISBN-10 and its ISBN-13 match.
"""

from __future__ import annotations

import re
import urllib.parse
from typing import Optional

#: "10." registrant "/" suffix with no whitespace or control character.
DOI_RE = re.compile(r"10\.[0-9]+(?:\.[0-9]+)*/[^\s\x00-\x1f\x7f-\x9f]+")
_DOI_LABEL_RE = re.compile(r"doi:\s*", re.IGNORECASE)
_DOI_RESOLVER_RE = re.compile(r"https?://(?:dx\.)?doi\.org/", re.IGNORECASE)
_PERCENT_ESCAPE_RE = re.compile(r"%(?![0-9A-Fa-f]{2})")
# Hyphens and spaces group an ISBN's digits; any other character ends it.
_ISBN_RE = re.compile(r"(?<![0-9Xx])(?:97[89][-\s]?)?[0-9](?:[-\s]?[0-9]){8}[-\s]?[0-9Xx](?![0-9Xx])")


def doi_name(text: str) -> Optional[str]:
    """The DOI that stored ``text`` names, or None when it names none.

    A bare or ``doi:`` DOI is kept as typed, ``%`` included. A resolver URL
    path is percent-decoded once; a query, a fragment or a malformed escape
    makes the URL name no DOI.
    """
    label = _DOI_LABEL_RE.match(text)
    if label:
        return text[label.end():]
    resolver = _DOI_RESOLVER_RE.match(text)
    if not resolver:
        return text
    path = text[resolver.end():]
    if "?" in path or "#" in path or _PERCENT_ESCAPE_RE.search(path):
        return None
    try:
        return urllib.parse.unquote(path, errors="strict")
    except UnicodeDecodeError:
        return None


def doi_key(value: object) -> Optional[str]:
    """The DOI ``value`` names, lower-cased; None when it names no valid DOI."""
    text = str(value or "").strip()
    name = doi_name(text) if text else None
    if name is None or not DOI_RE.fullmatch(name):
        return None
    return name.lower()


def _isbn13(digits: str) -> str:
    if len(digits) == 13:
        return digits
    core = "978" + digits[:9]
    total = sum(int(d) * (1 if i % 2 == 0 else 3) for i, d in enumerate(core))
    return core + str((10 - total % 10) % 10)


def isbn_keys(value: object) -> list[str]:
    """Each ISBN ``value`` holds, as ISBN-13 digits, in order and without repeats.

    A run of ten (the last may be ``X``) or thirteen digits, grouped by
    hyphens or spaces, is one ISBN. The check digit is not verified: a
    mistyped ISBN still matches the same mistyped ISBN.
    """
    keys: list[str] = []
    for found in _ISBN_RE.finditer(str(value or "")):
        digits = re.sub(r"[-\s]", "", found.group()).upper()
        if len(digits) == 13 and "X" in digits:
            continue
        if len(digits) not in (10, 13):
            continue
        key = _isbn13(digits)
        if key not in keys:
            keys.append(key)
    return keys
