"""A readable copy of a damaged PDF.

PyMuPDF rebuilds the object table of a file that lost its end, which qpdf
refuses without a trailer. The copy ends at the last page that can still be
read. A lost page before it becomes a blank page, so every other page keeps its
number and its annotations. It is written by a restricted child process
(``backend.runtime.restricted_process``): the file is damaged and untrusted.
"""

from __future__ import annotations

import os
import sys
from typing import Any, List

from backend.runtime import restricted_process
from backend.runtime.log_safety import safe_error_type

REPAIR_TIMEOUT_SECONDS = 120.0


class NotRepairable(Exception):
    """No page of the file can be read, or the repair did not finish."""


def repair_to(src_path: str, dst_path: str, timeout: float = REPAIR_TIMEOUT_SECONDS) -> int:
    """Write a repaired copy of ``src_path`` to ``dst_path``; the number of pages that can be read.

    Raises :class:`NotRepairable`, ``ChildBusy`` when no child could start in
    time, and ``ProcessingUnavailable`` when this host cannot run one.
    """
    source = os.path.abspath(src_path)
    outcome = restricted_process.run(
        "backend.pdf.pdf_repair", [source], reads=[source], output_to=os.path.abspath(dst_path),
        limits=restricted_process.Limits.rewrite(timeout, source))
    if outcome.status == "unconfined" or outcome.result.get("unavailable"):
        raise restricted_process.ProcessingUnavailable()
    pages = outcome.result.get("pages")
    if outcome.status != "ok" or outcome.output is None or type(pages) is not int or pages < 1:
        raise NotRepairable()
    return pages


def _repair(source: str) -> int:
    import pymupdf

    pymupdf.TOOLS.mupdf_display_errors(False)
    with pymupdf.open(source, filetype="pdf") as damaged:
        if damaged.needs_pass:
            return 0
        readable = [number for number in range(damaged.page_count) if _reads(damaged, number)]
        if not readable:
            return 0
        kept = list(range(readable[-1] + 1))
        size = damaged.load_page(readable[0]).rect
        for number in sorted(set(kept) - set(readable)):
            kept[number] = damaged.page_count
            damaged.new_page(-1, width=size.width, height=size.height)
        labels = _labels(damaged)
        damaged.select(kept)
        if labels:
            damaged.set_page_labels([label for label in labels if label["startpage"] < len(kept)])
        damaged.save(restricted_process.OUTPUT_NAME, garbage=3, deflate=True)
        return len(readable)


def _labels(document: Any) -> List[dict[str, Any]]:
    """The page labels, which ``select`` drops; none when they cannot be read."""
    try:
        return list(document.get_page_labels())
    except Exception:
        return []


def _reads(document: Any, number: int) -> bool:
    """Whether the page can be drawn and has its content. A page that never had content is a blank page."""
    try:
        page = document.load_page(number)
        if document.xref_get_key(page.xref, "Type")[1] != "/Page" or page.get_displaylist() is None:
            return False
        if document.xref_get_key(page.xref, "Contents")[0] == "null":
            return True
        streams = page.get_contents()
        return any(document.xref_is_stream(xref) for xref in streams)
    except Exception:
        return False


def _child_main(argv: List[str]) -> None:
    try:
        import pymupdf  # noqa: F401
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    result: dict[str, Any]
    try:
        result = {"pages": _repair(argv[0])}
    except Exception as exc:
        result = {"error": safe_error_type(exc)}
    restricted_process.write_result(result)


if __name__ == "__main__":
    _child_main(sys.argv[1:])
