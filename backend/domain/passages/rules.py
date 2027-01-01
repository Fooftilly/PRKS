"""Passage field rules (#50). Pure: no store.

The bounds are ``190_passages.sql``'s, in characters. The quote and its
context are kept exactly as captured; only ``title`` is canonicalized.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any, Optional

QUOTE_MAX = 10_000
CONTEXT_MAX = 200
TITLE_MAX = 240
# One selection: its pages and rectangles stay one bounded answer.
PAGES_MAX = 50
RECTS_MAX = 500
COORDINATE_MAX = 1_000_000.0
DETAIL_BYTES_MAX = 4000
SECTION_CHARS_MAX = 1_000_000_000
# PRKS opens no e-book with more (`MAX_SECTIONS` of `backend/media/epub.py`).
SECTIONS_MAX = 2000
PLACE_TEXT_MAX = 500
# One Asset's Passages stay one bounded read.
PASSAGES_PER_ASSET_MAX = 5000
# A read lists the labels of a file's pages only up to this many characters.
LISTED_LABEL_CHARS_MAX = 1_000_000

# How the quote text was obtained. A method owns the keys of `capture_detail`.
CAPTURE_DETAIL_KEYS: dict[str, tuple[str, ...]] = {
    "pdf_text": (),
    "transcription": (),
    "reader_text": ("start", "end", "cfi", "chapter", "page_start", "page_end"),
}
CAPTURE_METHODS = tuple(CAPTURE_DETAIL_KEYS)
# Named so that a client learns the method exists and is not served yet.
RESERVED_CAPTURE_METHODS = ("ocr",)

_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_LINE_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class PassageError(ValueError):
    """A refused Passage request: a stable ``code``, a message and its HTTP status."""

    def __init__(self, code: str, message: str, http_status: int = 400):
        super().__init__(message)
        self.code = code
        self.http_status = http_status


def _text(raw: Any, *, field: str, max_len: int) -> str:
    if not isinstance(raw, str):
        raise PassageError("invalid_" + field, f"{field.capitalize()} must be a string.")
    if _CONTROL_RE.search(raw):
        raise PassageError("invalid_" + field, f"{field.capitalize()} contains invalid characters.")
    if len(raw) > max_len:
        raise PassageError("invalid_" + field, f"{field.capitalize()} is too long.")
    return raw


def quote(raw: Any) -> str:
    """The captured text, unchanged."""
    text = _text(raw, field="quote", max_len=QUOTE_MAX)
    if not text.strip():
        raise PassageError("invalid_quote", "Quote is required.")
    return text


def context(raw: Any, *, field: str) -> str:
    """The text before or after the quote, unchanged; ``""`` is none."""
    return _text(raw, field=field, max_len=CONTEXT_MAX)


def title(raw: Any) -> str:
    """The researcher's one-line handle, canonical; ``""`` is none."""
    if not isinstance(raw, str):
        raise PassageError("invalid_title", "Title must be a string.")
    if _LINE_CONTROL_RE.search(raw.replace("\t", " ").replace("\n", " ").replace("\r", " ")):
        raise PassageError("invalid_title", "Title contains invalid characters.")
    text = " ".join(raw.split())
    if len(text) > TITLE_MAX:
        raise PassageError("invalid_title", "Title is too long.")
    return text


def _whole(raw: Any) -> Optional[int]:
    return raw if isinstance(raw, int) and not isinstance(raw, bool) else None


def pages(start: Any, end: Any, page_count: int) -> tuple[int, int]:
    """The first and last page index, inside ``page_count``."""
    first, last = _whole(start), _whole(end)
    if first is None or last is None or first < 0 or last < first or last - first >= PAGES_MAX:
        raise PassageError("invalid_pages", "The pages of a Passage are a short ascending range of page indexes.")
    if last >= page_count:
        raise PassageError("page_out_of_range", "The file has no such page.")
    return first, last


def section(first: int, last: int, detail: dict[str, Any]) -> tuple[str, str]:
    """The printed pages that a capture from an e-book names, "" for none.

    Its page index is the number of a section, and one selection lies in one.
    """
    start, end = _whole(detail.get("start")), _whole(detail.get("end"))
    if first != last or start is None or end is None or not 0 <= start < end <= SECTION_CHARS_MAX:
        raise PassageError("invalid_capture_detail", "A text in an e-book has a first and a last character in one section.")
    texts = [_text(detail.get(name, ""), field="capture_detail", max_len=PLACE_TEXT_MAX)
             for name in ("cfi", "chapter", "page_start", "page_end")]
    return texts[2], texts[3]


def _rect(raw: Any) -> list[float]:
    if not isinstance(raw, list) or len(raw) != 4:
        raise PassageError("invalid_geometry", "A rectangle is four numbers.")
    out: list[float] = []
    for value in raw:
        # isfinite raises for an int past the float range, so the bound is checked first.
        if isinstance(value, bool) or not isinstance(value, (int, float)) or abs(value) > COORDINATE_MAX \
                or not math.isfinite(value):
            raise PassageError("invalid_geometry", "A rectangle is four numbers.")
        out.append(round(float(value), 3))
    if out[0] >= out[2] or out[1] >= out[3]:
        raise PassageError("invalid_geometry", "A rectangle has its first corner before its second.")
    return out


def geometry(raw: Any, first: int, last: int, method: str = "pdf_text") -> list[dict[str, Any]]:
    """The marked rectangles by page: ascending pages from ``first`` to ``last``, each with a rectangle.

    The text of an e-book flows, so it has none."""
    if method == "reader_text":
        if raw != []:
            raise PassageError("invalid_geometry", "A text in an e-book has no rectangles.")
        return []
    if not isinstance(raw, list) or not raw:
        raise PassageError("invalid_geometry", "Geometry is a list of pages with rectangles.")
    out: list[dict[str, Any]] = []
    total = 0
    for entry in raw:
        if not isinstance(entry, dict) or set(entry) != {"page_index", "rects"}:
            raise PassageError("invalid_geometry", "Geometry is a list of pages with rectangles.")
        page, rects = _whole(entry["page_index"]), entry["rects"]
        if page is None or not first <= page <= last or (out and page <= out[-1]["page_index"]):
            raise PassageError("invalid_geometry", "Geometry pages ascend inside the Passage's pages.")
        if not isinstance(rects, list) or not rects:
            raise PassageError("invalid_geometry", "A geometry page has a rectangle.")
        total += len(rects)
        if total > RECTS_MAX:
            raise PassageError("invalid_geometry", "Geometry has too many rectangles.")
        out.append({"page_index": page, "rects": [_rect(rect) for rect in rects]})
    if out[0]["page_index"] != first or out[-1]["page_index"] != last:
        raise PassageError("invalid_geometry", "Geometry marks the first and the last page of the Passage.")
    return out


def capture(method: Any, detail: Any) -> tuple[str, dict[str, Any]]:
    """The capture method and the detail it owns."""
    if method in RESERVED_CAPTURE_METHODS:
        raise PassageError("capture_method_unavailable", "PRKS does not accept this capture method yet.")
    if not isinstance(method, str) or method not in CAPTURE_DETAIL_KEYS:
        raise PassageError("invalid_capture_method", "Capture method is not known.")
    if not isinstance(detail, dict) or set(detail) - set(CAPTURE_DETAIL_KEYS[method]) \
            or len(json.dumps(detail)) > DETAIL_BYTES_MAX:
        raise PassageError("invalid_capture_detail", "Capture detail does not fit the capture method.")
    return method, detail


def base_revision(raw: Any) -> int:
    value = _whole(raw)
    if value is None or value < 0:
        raise PassageError("invalid_base_revision", "base_revision must be a whole number.")
    return value


def base_document_version(raw: Any) -> str:
    """The ``document_version`` the selection was made on."""
    if not isinstance(raw, str) or not raw or _LINE_CONTROL_RE.search(raw):
        raise PassageError("invalid_base_document_version",
                           "base_document_version is the document_version the selection was made on.")
    return raw
