"""The text under the marks of a PDF: what a highlight or an underline covers.

A mark is a page index and rectangles in page space (points from the top-left
corner of the crop box, y down, before the page is turned), the space the
viewer stores annotations in. A character belongs to a mark when its centre
lies in one of the rectangles, which is the viewer's rule for a Passage too
(``charRangesUnder`` in ``tools/pdf-viewer/src/passage-selection.ts``).

:func:`marked_texts_bounded` reads in a restricted child process, like
``backend.pdf.pdf_text``.
"""

from __future__ import annotations

import json
import os
import re
import sys
import unicodedata
from collections.abc import Sequence
from typing import Any, Optional

from backend.pdf.pdf_text import PDFTextExtractionError, PDFTextExtractorBusy, PDFTextExtractorUnavailable, child_reason
from backend.runtime import restricted_process
from backend.runtime.log_safety import safe_error_type

Box = tuple[float, float, float, float]
Mark = tuple[int, Sequence[Box]]

MAX_TEXT_CHARS = 10_000
TIMEOUT_SECONDS = 120
_MARKS_NAME = "marks.json"
_BYTES_PER_CHAR = 12  # json escapes one character to at most this many
_HYPHENS = "-\u2010\u00ad"
_BROKEN_WORD = re.compile(rf"([^\W\d_]+)[{_HYPHENS}]$")
_FIRST_WORD = re.compile(r"[^\W_]+")


def marked_texts_bounded(pdf_path: str, marks: Sequence[Mark], timeout: float = TIMEOUT_SECONDS) -> list[Optional[str]]:
    """The text under each mark, in order; ``""`` where the PDF has none, None on a page that cannot be read.

    Raises like ``pdf_text.extract_pdf_bounded``: ``PDFTextExtractionError``
    for a PDF that cannot be read.
    """
    path = os.path.abspath(pdf_path)
    try:
        outcome = restricted_process.run(
            "backend.pdf.pdf_marked_text", [path], reads=[path],
            limits=restricted_process.Limits(
                seconds=timeout, result_bytes=1024 + len(marks) * (MAX_TEXT_CHARS * _BYTES_PER_CHAR + 8)),
            files={_MARKS_NAME: json.dumps(marks).encode("ascii")})
    except restricted_process.ChildBusy:
        raise PDFTextExtractorBusy() from None
    if outcome.status == "unconfined" or outcome.result.get("unavailable"):
        raise PDFTextExtractorUnavailable()
    if outcome.status == "timeout":
        raise PDFTextExtractionError("extraction_timeout")
    texts = outcome.result.get("texts")
    if outcome.status != "ok" or not isinstance(texts, list) or len(texts) != len(marks) \
            or not all(text is None or isinstance(text, str) and len(text) <= MAX_TEXT_CHARS for text in texts):
        raise PDFTextExtractionError(child_reason(outcome.result.get("error")))
    return texts


def join_lines(lines: Sequence[str], page_text: str = "") -> str:
    """Lines of running text as one line.

    A word divided at a line end is put together again. Its hyphen stays when
    the next line starts with a capital or a digit, or when ``page_text`` has
    the word with a hyphen.
    """
    out = ""
    for line in (" ".join(raw.split()) for raw in lines):
        if not line:
            continue
        broken, after = _BROKEN_WORD.search(out), _FIRST_WORD.match(line)
        if broken is None or after is None:
            out = f"{out} {line}" if out else line
            continue
        whole = rf"(?<![^\W_]){re.escape(broken[1])}[-\u2010]{re.escape(after[0])}(?![^\W_])"
        keep = not after[0][0].islower() or re.search(whole, page_text, re.IGNORECASE) is not None
        out = out[:-1] + ("-" if keep else "") + line
    return out


def storable(text: str) -> str:
    """``text`` without control characters and lone surrogates, cut at :data:`MAX_TEXT_CHARS` with an ellipsis."""
    clean = "".join(char for char in text if unicodedata.category(char) not in ("Cc", "Cs")).strip()
    return clean if len(clean) <= MAX_TEXT_CHARS else clean[: MAX_TEXT_CHARS - 1].rstrip() + "…"


def _marked_texts(pdf_path: str, marks: Sequence[Mark]) -> list[Optional[str]]:
    import pymupdf

    texts: list[Optional[str]] = [""] * len(marks)
    by_page: dict[int, list[int]] = {}
    for at, (page_index, _boxes) in enumerate(marks):
        by_page.setdefault(page_index, []).append(at)
    with pymupdf.open(pdf_path) as doc:
        for page_index in sorted(by_page):
            if not 0 <= page_index < len(doc):
                continue
            # Without the flag for ligatures "ﬁ" is read as two letters.
            try:
                page: Any = doc.load_page(page_index).get_text("rawdict", flags=pymupdf.TEXT_PRESERVE_WHITESPACE)
            except Exception:
                for at in by_page[page_index]:
                    texts[at] = None
                continue
            lines = [([(str(char["c"]), char["bbox"]) for span in line["spans"] for char in span["chars"]], line["bbox"])
                     for block in page["blocks"] for line in block.get("lines", ())]
            page_text = "\n".join("".join(char for char, _bbox in chars) for chars, _bbox in lines)
            for at in by_page[page_index]:
                texts[at] = storable(join_lines([_under(chars, bbox, marks[at][1]) for chars, bbox in lines], page_text))
    return texts


def _under(chars: Sequence[tuple[str, Box]], line: Box, boxes: Sequence[Box]) -> str:
    near = [box for box in boxes if box[0] <= line[2] and box[2] >= line[0] and box[1] <= line[3] and box[3] >= line[1]]
    if not near:
        return ""
    found = []
    for char, (x0, y0, x1, y1) in chars:
        x, y = (x0 + x1) / 2, (y0 + y1) / 2
        if any(box[0] <= x <= box[2] and box[1] <= y <= box[3] for box in near):
            found.append(char)
    return "".join(found)


def _child_main(pdf_path: str) -> None:
    result: dict[str, Any]
    try:
        import pymupdf  # noqa: F401
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    try:
        with open(_MARKS_NAME, encoding="ascii") as handle:
            marks = json.load(handle)
        result = {"texts": _marked_texts(pdf_path, marks)}
    except Exception as exc:
        result = {"error": safe_error_type(exc)}
    restricted_process.write_result(result)


def boxes_of(segments: Any) -> Optional[list[Box]]:
    """The rectangles of stored ``segmentRects``; None when there is none a text can lie in."""
    boxes: list[Box] = []
    for segment in segments if isinstance(segments, list) else ():
        try:
            x, y = float(segment["origin"]["x"]), float(segment["origin"]["y"])
            width, height = float(segment["size"]["width"]), float(segment["size"]["height"])
        except (KeyError, TypeError, ValueError, OverflowError):
            continue
        if width > 0 and height > 0:
            boxes.append((x, y, x + width, y + height))
    return boxes or None


if __name__ == "__main__":
    _child_main(sys.argv[1])
