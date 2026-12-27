"""A readable copy of a damaged PDF.

PyMuPDF rebuilds the object table of a file that lost its end, which qpdf
refuses without a trailer. The copy holds the pages whose content can still
be read, in their order. It is written by a restricted child process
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
    """Write a repaired copy of ``src_path`` to ``dst_path``; the number of its pages.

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
        damaged.select(readable)
        damaged.save(restricted_process.OUTPUT_NAME, garbage=3, deflate=True)
        return len(readable)


def _reads(document: Any, number: int) -> bool:
    """Whether the page can be drawn and is more than an empty place in the page tree."""
    try:
        page = document.load_page(number)
        return bool(page.get_contents()) and page.get_displaylist() is not None and page.read_contents() != b""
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
