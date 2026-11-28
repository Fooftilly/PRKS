"""A structural check that an exported string is exactly one BibTeX entry.

BibTeX balances braces without regard to a preceding backslash, so ``\\{``
counts like ``{`` here too. An entry is valid only when it is a header, then
``  name = {value},`` fields whose value closes exactly at its ``},``, then
the closing brace as the last character.
"""

from __future__ import annotations

import re
import unittest

_HEADER = re.compile(r"@([a-z]+)\{([\w\-.:]+),\n")
_FIELD = re.compile(r"  [a-z]+ = \{")


def assert_one_bibtex_entry(case: unittest.TestCase, entry: str) -> str:
    """Fail ``case`` unless ``entry`` is one well-formed entry; returns its key."""
    header = _HEADER.match(entry)
    case.assertIsNotNone(header, f"no entry header in {entry!r}")
    assert header is not None
    index = header.end()
    while index < len(entry) - 1:
        field = _FIELD.match(entry, index)
        case.assertIsNotNone(field, f"stray text at {index} in {entry!r}")
        assert field is not None
        index, depth = field.end(), 1
        while depth:
            case.assertLess(index, len(entry), f"field never closes in {entry!r}")
            depth += {"{": 1, "}": -1}.get(entry[index], 0)
            index += 1
        case.assertEqual(entry[index:index + 2], ",\n", f"field closes early at {index} in {entry!r}")
        index += 2
    case.assertEqual(entry[index:], "}", f"entry does not close at its end: {entry!r}")
    return header.group(2)


def _split_top_level(text: str, separator: re.Pattern[str]) -> list[str]:
    parts, depth, start, index = [], 0, 0, 0
    while index < len(text):
        found = separator.match(text, index) if depth == 0 else None
        if found:
            parts.append(text[start:index])
            index = start = found.end()
            continue
        depth += {"{": 1, "}": -1}.get(text[index], 0)
        index += 1
    parts.append(text[start:])
    return parts


def bibtex_name_parts(value: str) -> list[list[str]]:
    """The comma parts of each name in a name-list field value, split as BibTeX does:
    at the word "and" and at commas, both outside braces."""
    names = _split_top_level(value, re.compile(r"\s+and\s+", re.IGNORECASE))
    return [[part.strip() for part in _split_top_level(name, re.compile(","))] for name in names]
