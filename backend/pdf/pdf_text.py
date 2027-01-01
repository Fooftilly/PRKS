"""PDF text extraction for the text index.

PyMuPDF extraction with its size cap and privacy-safe failure labels, the
per-Work sync result and the empty rebuild summary. No store.

:func:`extract_pdf_bounded` runs :func:`extract_pdf` in a restricted child
process (``backend.runtime.restricted_process``) that is killed after
``EXTRACT_TIMEOUT_SECONDS`` (#1321): a page loop can check a deadline only
between pages, and one slow page would still hold the job worker. A child
that times out or dies without a result is a per-PDF failure
(``extraction_timeout`` / ``extractor_crashed``), never an empty document. A
host that cannot confine the child cannot extract at all, like one without
PyMuPDF.
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from backend.runtime import restricted_process
from backend.runtime.log_safety import safe_error_type

MAX_EXTRACTED_CHARS = 2_000_000

# Wall-time bound for one PDF. PyMuPDF reads ordinary books in seconds; only
# a pathological file gets near this.
EXTRACT_TIMEOUT_SECONDS = 300
# Above the largest result a valid child writes: json escapes one character
# to at most 12 bytes, and extraction keeps at most 2M characters.
_MAX_RESULT_BYTES = 32 * 1024 * 1024
_MAX_PAGES = 2**31 - 1  # what the page_count column holds
_REASON_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,63}")


def child_reason(reported: object) -> str:
    """The reason a restricted child gave, when it is a plain label that a log may hold."""
    known = isinstance(reported, str) and _REASON_RE.fullmatch(reported)
    return str(reported) if known else "extractor_crashed"

MAX_ANNOTATION_NAMES_BYTES = 16 * 1024 * 1024
MAX_ANNOTATION_NAME_CHARS = 200  # keep equal to annotations.rules.MAX_ANNOTATION_ID_CHARS


class PDFTextExtractorUnavailable(restricted_process.ProcessingUnavailable):
    """PyMuPDF cannot be imported; extraction is globally unavailable."""


class PDFTextExtractorBusy(PDFTextExtractorUnavailable, restricted_process.ChildBusy):
    """No child could start in time; the caller retries, nothing is recorded."""


class PDFTextExtractionError(Exception):
    """Per-PDF extraction failed. ``reason`` is a privacy-safe error_type label."""

    def __init__(self, reason: str = "extraction_failed"):
        self.reason = reason or "extraction_failed"


@dataclass(frozen=True)
class PDFTextExtraction:
    text: str
    empty: bool
    truncated: bool
    pages: int


def extract_pdf(
    pdf_path: str, max_chars: int = MAX_EXTRACTED_CHARS
) -> PDFTextExtraction:
    try:
        import pymupdf as fitz
    except Exception:
        raise PDFTextExtractorUnavailable() from None
    parts: List[str] = []
    total_chars = 0
    unread_pages = False
    page_count = 0
    try:
        with fitz.open(pdf_path) as doc:
            page_count = len(doc)
            for index in range(page_count):
                raw = doc.load_page(index).get_text("text") or ""
                # PyMuPDF types every get_text() mode together; "text" is a str.
                page_text = raw if isinstance(raw, str) else ""
                parts.append(page_text)
                # Running total of page text only; the "\n" separators added
                # by the join below are deliberately not counted here.
                total_chars += len(page_text)
                if total_chars >= max_chars:
                    # The count, not the next page: a damaged page past the cap must not fail the read.
                    unread_pages = index + 1 < page_count
                    break
    except PDFTextExtractorUnavailable:
        raise
    except Exception as exc:
        raise PDFTextExtractionError(safe_error_type(exc)) from None
    txt = "\n".join(parts)
    truncated = unread_pages or bool(txt[max_chars:].strip())
    txt = txt[:max_chars]
    if not txt.strip():
        return PDFTextExtraction(text="", empty=True, truncated=truncated, pages=page_count)
    return PDFTextExtraction(text=txt, empty=False, truncated=truncated, pages=page_count)


def _run_child(args: List[str], reads: List[str], timeout: float) -> tuple[str, Dict[str, Any]]:
    """Run ``python -m backend.pdf.pdf_text *args`` restricted to ``reads``.

    ``(status, result)`` with the status of :class:`restricted_process.Outcome`.
    Raises :class:`PDFTextExtractorBusy` when no child could start.
    """
    try:
        outcome = restricted_process.run(
            "backend.pdf.pdf_text", args, reads=reads,
            limits=restricted_process.Limits(seconds=timeout, result_bytes=_MAX_RESULT_BYTES))
    except restricted_process.ChildBusy:
        raise PDFTextExtractorBusy() from None
    return outcome.status, outcome.result


def extract_pdf_bounded(
    pdf_path: str,
    max_chars: int = MAX_EXTRACTED_CHARS,
    timeout: float = EXTRACT_TIMEOUT_SECONDS,
) -> PDFTextExtraction:
    """:func:`extract_pdf` in a child process killed after ``timeout`` seconds.

    Raises :class:`PDFTextExtractorUnavailable` when the child cannot import
    PyMuPDF (:class:`PDFTextExtractorBusy` when no child could start in time)
    and :class:`PDFTextExtractionError` for an unreadable PDF, a
    timeout (``extraction_timeout``) or a child that ends without a usable
    result (``extractor_crashed``).
    """
    path = os.path.abspath(pdf_path)
    outcome, result = _run_child(["extract", path, str(int(max_chars))], [path], timeout)
    if outcome == "unconfined":
        raise PDFTextExtractorUnavailable()
    if outcome == "timeout":
        raise PDFTextExtractionError("extraction_timeout")
    if outcome != "ok":
        raise PDFTextExtractionError("extractor_crashed")
    if result.get("unavailable"):
        raise PDFTextExtractorUnavailable()
    if "error" in result:
        raise PDFTextExtractionError(child_reason(result["error"]))
    found = checked_extraction(result, int(max_chars))
    if found is None:
        raise PDFTextExtractionError("extractor_crashed")
    return found


def checked_extraction(result: Dict[str, Any], max_chars: int) -> Optional[PDFTextExtraction]:
    """The child's extraction, or None when it is not one the database can store."""
    text, empty, truncated, pages = (result.get(name) for name in ("text", "empty", "truncated", "pages"))
    if not isinstance(text, str) or type(empty) is not bool or type(truncated) is not bool \
            or type(pages) is not int or not 0 <= pages <= _MAX_PAGES or len(text) > max_chars or "\x00" in text:
        return None
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return PDFTextExtraction(text=text, empty=empty, truncated=truncated, pages=pages)


def same_pages_bounded(first_path: str, second_path: str, timeout: float) -> bool:
    """Whether both PDFs show the same content (:func:`_pdf_fingerprint`, #1322).

    Runs in a child process killed after ``timeout`` seconds; a timeout, a
    crash, a missing PyMuPDF or an unreadable file all answer False.
    """
    paths = [os.path.abspath(first_path), os.path.abspath(second_path)]
    outcome, result = _run_child(["compare", *paths], paths, timeout)
    return outcome == "ok" and result.get("same") is True


def annotation_names_bounded(pdf_path: str, timeout: float) -> Optional[frozenset[str]]:
    """The ``/NM`` names of the PDF's annotations, or None when it cannot be read.

    Runs in a child process killed after ``timeout`` seconds; a timeout, a
    crash or an unreadable file answer None. Raises
    :class:`PDFTextExtractorUnavailable` when nothing read the file: no child
    could start (:class:`PDFTextExtractorBusy`), the host cannot confine one,
    or PyMuPDF is missing.
    """
    path = os.path.abspath(pdf_path)
    outcome, result = _run_child(["names", path], [path], timeout)
    if outcome == "unconfined" or result.get("unavailable"):
        raise PDFTextExtractorUnavailable()
    names = result.get("names")
    if outcome != "ok" or not isinstance(names, list) or not all(isinstance(name, str) for name in names):
        return None
    return frozenset(names)


def _annotation_names(pdf_path: str) -> List[str]:
    import pymupdf

    names: List[str] = []
    size = 0
    with pymupdf.open(pdf_path) as doc:
        for page in doc:
            for annot in page.annots():
                name = str(annot.info.get("id") or "")
                # Longer names cannot be annotation ids, so they cannot match.
                if not name or len(name) > MAX_ANNOTATION_NAME_CHARS:
                    continue
                size += len(json.dumps(name)) + 1
                if size > MAX_ANNOTATION_NAMES_BYTES:
                    raise ValueError("too many annotation names")
                names.append(name)
    return names


# The semantic properties of a form field (PyMuPDF Widget), not its object number.
_WIDGET_FIELDS = ("field_name", "field_type", "field_value", "field_flags", "field_label", "choice_values")


def _stable(value: Any) -> str:
    return json.dumps(value, sort_keys=True, default=str)


def _pdf_fingerprint(pdf_path: str) -> Dict[str, Any]:
    """What a reader sees and uses in a PDF, without PDF object numbers (a repair may renumber them).

    Per page: size, text, pixels rendered at 72 dpi (text alone misses
    images, drawings and scans), links, annotations and form widgets (blank
    fields render nothing and ``annots()`` skips them). Per document: the
    outline, page labels and embedded files (by name and SHA-256 of their bytes).
    """
    import hashlib

    import pymupdf

    pages: List[Dict[str, Any]] = []
    with pymupdf.open(pdf_path) as doc:
        for page in doc:
            raw = page.get_text("text")
            pixmap = page.get_pixmap(alpha=False)
            pages.append({
                "rect": str(page.rect),
                "text": raw if isinstance(raw, str) else "",
                "pixels": hashlib.sha256(pixmap.samples).hexdigest(),
                "links": sorted(_stable({k: v for k, v in link.items() if k not in ("xref", "id")})
                                for link in page.get_links()),
                "annots": sorted(_stable([annot.type, str(annot.rect), annot.flags, annot.info.get("content", "")])
                                 for annot in page.annots()),
                "widgets": sorted(_stable([str(widget.rect)] + [getattr(widget, name, None) for name in _WIDGET_FIELDS])
                                  for widget in page.widgets()),
            })
        embedded = sorted(_stable([name, hashlib.sha256(doc.embfile_get(name)).hexdigest()])
                          for name in doc.embfile_names())
        return {
            "pages": pages,
            "outline": _stable(doc.get_toc(simple=True)),
            "page_labels": _stable(doc.get_page_labels()),
            "embedded": embedded,
        }


def _child_main(argv: List[str]) -> None:
    """``python -m backend.pdf.pdf_text extract PDF MAX_CHARS``, ``... compare PDF PDF`` or ``... names PDF``.

    Confines itself (:func:`restricted_process.confine_child`) after its
    imports and before it opens a file.
    """
    result: Dict[str, Any]
    try:
        import pymupdf  # noqa: F401
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    if argv[0] == "names":
        try:
            result = {"names": _annotation_names(argv[1])}
        except Exception as exc:
            result = {"error": safe_error_type(exc)}
    elif argv[0] == "compare":
        try:
            result = {"same": _pdf_fingerprint(argv[1]) == _pdf_fingerprint(argv[2])}
        except Exception as exc:
            result = {"same": False, "error": safe_error_type(exc)}
    else:
        try:
            found = extract_pdf(argv[1], int(argv[2]))
            result = {"text": found.text, "empty": found.empty, "truncated": found.truncated,
                      "pages": found.pages}
        except PDFTextExtractorUnavailable:
            result = {"unavailable": True}
        except PDFTextExtractionError as exc:
            result = {"error": exc.reason}
    # A write cut short is not valid JSON, which the parent reads as a crash.
    restricted_process.write_result(result)
    return


def _empty_summary(
    *, extractor_unavailable: bool = False, fts_rebuilt: bool = False
) -> Dict[str, Any]:
    return {
        "processed": 0,
        "indexed": 0,
        "updated": 0,
        "unchanged": 0,
        "empty": 0,
        "truncated": 0,
        "missing": 0,
        "failed": 0,
        "removed_orphans": 0,
        "fts_rebuilt": fts_rebuilt,
        "extractor_unavailable": extractor_unavailable,
        "skipped": 0,
    }


if __name__ == "__main__":
    _child_main(sys.argv[1:])
