"""PDF text extraction for the text index.

PyMuPDF extraction with its size cap and privacy-safe failure labels, the
per-Work sync result and the empty rebuild summary. No store.

:func:`extract_pdf_bounded` runs :func:`extract_pdf` in a child process
that is killed after ``EXTRACT_TIMEOUT_SECONDS`` (#1321): a page loop can
check a deadline only between pages, and one slow page would still hold
the job worker. A child that times out or dies without a result is a
per-PDF failure (``extraction_timeout`` / ``extractor_crashed``), never an
empty document.
"""

from __future__ import annotations

import json
import os
import subprocess  # nosec B404 - runs this module's own extractor, no shell
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.runtime.log_safety import safe_error_type

_MAX_EXTRACTED_CHARS = 2_000_000

# Wall-time bound for one PDF. PyMuPDF reads ordinary books in seconds; only
# a pathological file gets near this.
EXTRACT_TIMEOUT_SECONDS = 300
_PACKAGE_ROOT = str(Path(__file__).resolve().parents[2])
_RESULT_NAME = "result.json"
# Above the largest result a valid child writes: json escapes one character
# to at most 12 bytes, and extraction keeps at most 2M characters.
_MAX_RESULT_BYTES = 32 * 1024 * 1024
MAX_ANNOTATION_NAMES_BYTES = 16 * 1024 * 1024
MAX_ANNOTATION_NAME_CHARS = 200  # keep equal to annotations.rules.MAX_ANNOTATION_ID_CHARS


class PDFTextExtractorUnavailable(Exception):
    """PyMuPDF cannot be imported; extraction is globally unavailable."""


class PDFTextExtractionError(Exception):
    """Per-PDF extraction failed. ``reason`` is a privacy-safe error_type label."""

    def __init__(self, reason: str = "extraction_failed"):
        self.reason = reason or "extraction_failed"


@dataclass(frozen=True)
class PDFTextExtraction:
    text: str
    empty: bool
    truncated: bool


def extract_pdf(
    pdf_path: str, max_chars: int = _MAX_EXTRACTED_CHARS
) -> PDFTextExtraction:
    try:
        import pymupdf as fitz
    except Exception:
        raise PDFTextExtractorUnavailable() from None
    parts: List[str] = []
    total_chars = 0
    unread_pages = False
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
        return PDFTextExtraction(text="", empty=True, truncated=truncated)
    return PDFTextExtraction(text=txt, empty=False, truncated=truncated)


def _run_child(args: List[str], timeout: float) -> tuple[str, Dict[str, Any]]:
    """Run ``python -m backend.pdf.pdf_text *args``: ``("ok", result)``, ``("timeout", {})`` or ``("crashed", {})``.

    The child writes its JSON result as ``_RESULT_NAME`` in its working
    directory, a fresh scratch, and imports backend through PYTHONPATH. The
    result goes through a file, not stdout, because MuPDF writes its own
    messages to stdout. A timed-out child is killed and reaped.
    """
    with tempfile.TemporaryDirectory(prefix="prks-pdf-text-") as scratch:
        env = dict(os.environ)
        env["PYTHONPATH"] = os.pathsep.join(p for p in (_PACKAGE_ROOT, env.get("PYTHONPATH")) if p)
        try:
            subprocess.run(  # nosec B603 - fixed argv, no shell
                [sys.executable, "-m", "backend.pdf.pdf_text", *args],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                cwd=scratch,
                env=env,
                check=False,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            return "timeout", {}
        path = os.path.join(scratch, _RESULT_NAME)
        try:
            if os.path.getsize(path) > _MAX_RESULT_BYTES:
                return "crashed", {}
            with open(path, encoding="utf-8") as handle:
                result = json.load(handle)
        except (OSError, ValueError):
            return "crashed", {}
    return ("ok", result) if isinstance(result, dict) else ("crashed", {})


def extract_pdf_bounded(
    pdf_path: str,
    max_chars: int = _MAX_EXTRACTED_CHARS,
    timeout: float = EXTRACT_TIMEOUT_SECONDS,
) -> PDFTextExtraction:
    """:func:`extract_pdf` in a child process killed after ``timeout`` seconds.

    Raises :class:`PDFTextExtractorUnavailable` when the child cannot import
    PyMuPDF and :class:`PDFTextExtractionError` for an unreadable PDF, a
    timeout (``extraction_timeout``) or a child that ends without a result
    (``extractor_crashed``).
    """
    outcome, result = _run_child(["extract", os.path.abspath(pdf_path), str(int(max_chars))], timeout)
    if outcome == "timeout":
        raise PDFTextExtractionError("extraction_timeout")
    if outcome != "ok":
        raise PDFTextExtractionError("extractor_crashed")
    if result.get("unavailable"):
        raise PDFTextExtractorUnavailable()
    if "error" in result:
        raise PDFTextExtractionError(str(result["error"]))
    return PDFTextExtraction(
        text=str(result["text"]), empty=bool(result["empty"]), truncated=bool(result["truncated"])
    )


def same_pages_bounded(first_path: str, second_path: str, timeout: float) -> bool:
    """Whether both PDFs show the same content (:func:`_pdf_fingerprint`, #1322).

    Runs in a child process killed after ``timeout`` seconds; a timeout, a
    crash, a missing PyMuPDF or an unreadable file all answer False.
    """
    outcome, result = _run_child(
        ["compare", os.path.abspath(first_path), os.path.abspath(second_path)], timeout)
    return outcome == "ok" and result.get("same") is True


def annotation_names_bounded(pdf_path: str, timeout: float) -> Optional[frozenset[str]]:
    """The ``/NM`` names of the PDF's annotations, or None when it cannot be read.

    Runs in a child process killed after ``timeout`` seconds; a timeout, a
    crash, a missing PyMuPDF or an unreadable file all answer None.
    """
    outcome, result = _run_child(["names", os.path.abspath(pdf_path)], timeout)
    names = result.get("names")
    if outcome != "ok" or not isinstance(names, list):
        return None
    return frozenset(str(name) for name in names)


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


def _child_main(argv: List[str]) -> int:
    """``python -m backend.pdf.pdf_text extract PDF MAX_CHARS``, ``... compare PDF PDF`` or ``... names PDF``.

    Writes its JSON result as ``_RESULT_NAME`` in the working directory (the
    parent's scratch), never to a path from argv.
    """
    result: Dict[str, Any]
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
            result = {"text": found.text, "empty": found.empty, "truncated": found.truncated}
        except PDFTextExtractorUnavailable:
            result = {"unavailable": True}
        except PDFTextExtractionError as exc:
            result = {"error": exc.reason}
    # Scratch read once by the parent after this process exits; a write cut
    # short is not valid JSON, which the parent reads as a crash.
    with open(_RESULT_NAME, "w", encoding="utf-8") as handle:
        json.dump(result, handle)
    return 0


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
    sys.exit(_child_main(sys.argv[1:]))
