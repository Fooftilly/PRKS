"""The page-label range model: validation, canonical form and the label of a page (#446).

A range ``{page_index, style, prefix, first_number}`` is one rule of a PDF
``/PageLabels`` number tree (ISO 32000-2 §12.4.2). It labels its page and
every later page up to the next range: ``prefix`` followed by the page's
number in ``style``, counted from ``first_number``. Style ``none`` has no
number, so every page of the range carries ``prefix`` alone, and an empty
prefix leaves the pages without a label. Pages before the first range have
no label either.

A label never identifies a page: two pages may carry the same one.
``frontend-app/src/features/page-labels/model.ts`` formats the same labels in the browser;
``tests/fixtures/page_label_vectors.json`` holds both to one answer.
"""

from __future__ import annotations

import bisect
import re
from dataclasses import dataclass
from typing import Any, Iterable, Optional, Sequence

STYLES = ("none", "decimal", "roman_lower", "roman_upper", "alpha_lower", "alpha_upper")
MAX_RANGES = 2000
MAX_PREFIX_CHARS = 64
MAX_FIRST_NUMBER = 100_000

INVALID = "PAGE_LABELS_INVALID"
UNREADABLE = "PAGE_LABELS_UNREADABLE"

_FIELDS = frozenset({"page_index", "style", "prefix", "first_number"})
# Controls, NUL, lone surrogates and the line and paragraph separators.
_UNSTORABLE = re.compile("[\x00-\x1f\x7f-\x9f  \ud800-\udfff]")
_ROMAN = ((1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"), (90, "xc"),
          (50, "l"), (40, "xl"), (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i"))


class PageLabelsRefused(ValueError):
    """A mapping PRKS does not store; ``code`` is the answer's code."""

    def __init__(self, message: str, code: str = INVALID) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Range:
    page_index: int
    style: str
    prefix: str = ""
    first_number: int = 1

    @property
    def blank(self) -> bool:
        return self.style == "none" and not self.prefix

    def wire(self) -> dict[str, Any]:
        return {"page_index": self.page_index, "style": self.style, "prefix": self.prefix,
                "first_number": self.first_number}


Ranges = tuple[Range, ...]


def _whole(value: Any) -> Optional[int]:
    """A JSON whole number; ``True`` and ``1.5`` are not one."""
    if type(value) is int:
        return value
    if type(value) is float and value.is_integer():
        return int(value)
    return None


def _one(value: Any, page_count: Optional[int]) -> Range:
    if not isinstance(value, dict) or not set(value) <= _FIELDS:
        raise PageLabelsRefused("A range has page_index, style, prefix and first_number.")
    page_index = _whole(value.get("page_index"))
    if page_index is None or page_index < 0 or (page_count is not None and page_index >= page_count):
        raise PageLabelsRefused("A range starts on a page of the PDF.")
    style = value.get("style")
    if style not in STYLES:
        raise PageLabelsRefused("Unknown numbering style.")
    prefix = value.get("prefix", "")
    if not isinstance(prefix, str) or len(prefix) > MAX_PREFIX_CHARS or _UNSTORABLE.search(prefix):
        raise PageLabelsRefused(f"A prefix is at most {MAX_PREFIX_CHARS} printable characters.")
    first = _whole(value.get("first_number", 1))
    if first is None or not 1 <= first <= MAX_FIRST_NUMBER:
        raise PageLabelsRefused(f"A range starts at a number from 1 to {MAX_FIRST_NUMBER}.")
    return Range(page_index, style, prefix, 1 if style == "none" else first)


def parse(value: Any, page_count: Optional[int] = None) -> Ranges:
    """The ranges a client sent, in page order; refuses anything else."""
    if not isinstance(value, list):
        raise PageLabelsRefused("ranges is a list.")
    if len(value) > MAX_RANGES:
        raise PageLabelsRefused(f"A PDF has at most {MAX_RANGES} numbering ranges.")
    ranges = sorted((_one(item, page_count) for item in value), key=lambda r: r.page_index)
    for before, after in zip(ranges, ranges[1:]):
        if before.page_index == after.page_index:
            raise PageLabelsRefused("Two ranges start on the same page.")
    return tuple(ranges)


def stored(value: Any) -> Ranges:
    """Ranges read back from a row; a row holds only what :func:`parse` accepted."""
    return parse(value if isinstance(value, list) else [])


def wire(ranges: Iterable[Range]) -> list[dict[str, Any]]:
    return [r.wire() for r in ranges]


def _continues(before: Range, after: Range) -> bool:
    """Whether ``after`` gives its pages the labels ``before`` already gives them."""
    if (after.style, after.prefix) != (before.style, before.prefix):
        return False
    return after.style == "none" or after.first_number == before.first_number + after.page_index - before.page_index


def pdf_form(ranges: Sequence[Range]) -> Ranges:
    """The ranges as a PDF holds them: the comparable form of a mapping.

    A number tree labels page 0, so a mapping that starts later gets a blank
    range first. A range that only continues the range before it changes
    nothing and is dropped; a mapping that labels no page is ``()``, a PDF
    without ``/PageLabels``.
    """
    out: list[Range] = []
    if not ranges or ranges[0].page_index > 0:
        out.append(Range(0, "none"))
    for item in ranges:
        if out and _continues(out[-1], item):
            continue
        out.append(item)
    return () if all(item.blank for item in out) else tuple(out)


def _roman(number: int) -> str:
    parts = []
    for value, text in _ROMAN:
        count, number = divmod(number, value)
        parts.append(text * count)
    return "".join(parts)


def _alpha(number: int) -> str:
    """``a`` to ``z``, then ``aa`` to ``zz``, and so on (the PDF rule, not base 26)."""
    repeat, letter = divmod(number - 1, 26)
    return chr(ord("a") + letter) * (repeat + 1)


def numeral(style: str, number: int) -> str:
    if style == "decimal":
        return str(number)
    if style == "roman_lower":
        return _roman(number)
    if style == "roman_upper":
        return _roman(number).upper()
    if style == "alpha_lower":
        return _alpha(number)
    if style == "alpha_upper":
        return _alpha(number).upper()
    return ""


def label(ranges: Sequence[Range], page: int) -> str:
    """The label of one page; ``""`` for a page without one. ``ranges`` are in page order."""
    at = bisect.bisect_right([item.page_index for item in ranges], page) - 1
    if at < 0:
        return ""
    item = ranges[at]
    return item.prefix + numeral(item.style, item.first_number + page - item.page_index)


def listed(ranges: Sequence[Range], page_count: int, chars: int) -> Optional[list[str]]:
    """The label of each page; None as soon as the labels together pass ``chars`` characters.

    An alphabetic label grows by one letter every 26 numbers, so a whole
    long document can hold far more text than any answer may carry.
    """
    out = [""] * min(page_count, ranges[0].page_index if ranges else page_count)
    for position, item in enumerate(ranges):
        end = ranges[position + 1].page_index if position + 1 < len(ranges) else page_count
        for page in range(item.page_index, min(end, page_count)):
            text = item.prefix + numeral(item.style, item.first_number + page - item.page_index)
            chars -= len(text)
            if chars < 0:
                return None
            out.append(text)
    return out


def labels(ranges: Sequence[Range], page_count: int) -> list[str]:
    """The label of each page, by page index; ``""`` for a page without one."""
    out = [""] * page_count
    for position, item in enumerate(ranges):
        end = ranges[position + 1].page_index if position + 1 < len(ranges) else page_count
        for page in range(item.page_index, min(end, page_count)):
            out[page] = item.prefix + numeral(item.style, item.first_number + page - item.page_index)
    return out


_PDF_STYLE = {"none": "", "decimal": "D", "roman_upper": "R", "roman_lower": "r",
              "alpha_upper": "A", "alpha_lower": "a"}
_OUR_STYLE = {code: style for style, code in _PDF_STYLE.items()}

PdfRule = tuple[int, str, str, int]


def to_pdf_rules(ranges: Sequence[Range]) -> list[PdfRule]:
    """The rules ``backend.pdf.pdf_page_labels.write`` takes."""
    return [(r.page_index, _PDF_STYLE[r.style], r.prefix, r.first_number) for r in ranges]


def in_force(found: Sequence[PdfRule], page_count: int) -> list[PdfRule]:
    """A PDF's own rules as they label its pages, with no limit of a row applied.

    Two files hold the same labels when these are equal: a rule past the
    last page labels nothing, and a start number counts only with a
    numbering style and from 1 up.
    """
    return [(page_index, code, prefix, first if code and first > 1 else 1)
            for page_index, code, prefix, first in found if page_index < page_count]


def _from_pdf(found: Sequence[PdfRule], page_count: int) -> tuple[Ranges, bool]:
    """A PDF's rules as ranges, and whether the ranges give every page the label the rules give it."""
    exact = True
    by_page: dict[int, Range] = {}
    last = -1
    for page_index, code, prefix, first in found:
        if not 0 <= page_index < page_count:
            exact = False
            continue
        style = _OUR_STYLE.get(code)
        text = _UNSTORABLE.sub("", prefix)[:MAX_PREFIX_CHARS]
        number = 1 if style in (None, "none") else min(max(first, 1), MAX_FIRST_NUMBER)
        if style is None or text != prefix or (style != "none" and number != first) or page_index <= last:
            exact = False
        last = max(last, page_index)
        by_page[page_index] = Range(page_index, style or "none", text, number)
    out: list[Range] = []
    for page_index in sorted(by_page):
        if not (out and _continues(out[-1], by_page[page_index])):
            out.append(by_page[page_index])
    # pdf_form adds a blank first rule to a mapping that starts late: it is no range of that mapping.
    if out and out[0].blank:
        del out[0]
    if len(out) > MAX_RANGES:
        return (), False
    return tuple(out), exact


def from_pdf_rules(found: Sequence[PdfRule], page_count: int) -> Ranges:
    """A PDF's own rules as ranges PRKS stores.

    A file is not refused for its labels: a rule past the last page is
    dropped, a prefix is cut to what a row holds and a start number is
    brought into range. A rule that only continues the rule before it is
    not a range of its own, and neither is a first rule that labels
    nothing. A file that still has more than ``MAX_RANGES``
    ranges has no labels here: a part of them would label its later pages
    wrongly.
    """
    return _from_pdf(found, page_count)[0]


def held_in_pdf(found: Sequence[PdfRule], page_count: int) -> Optional[Ranges]:
    """The mapping a PDF's rules are, as :func:`pdf_form` gives it.

    None when :func:`from_pdf_rules` had to drop or change a rule: those
    bytes hold labels no row can, so they never equal a wanted mapping.
    """
    ranges, exact = _from_pdf(found, page_count)
    return pdf_form(ranges) if exact else None


def within(ranges: Sequence[Range], page_count: int) -> Ranges:
    """``ranges`` without those that start past the last page."""
    return tuple(r for r in ranges if r.page_index < page_count)
