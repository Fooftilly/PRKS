"""Read and write a PDF's native ``/PageLabels`` with PyMuPDF (#446).

No store and no managed path: the callers hand in local files and publish
the output through ``backend.domain.objects.ingest.store_pdf``. A rule is
``(page_index, style, prefix, first_number)`` with the PDF style name
(``D``, ``R``, ``r``, ``A``, ``a``, or ``""`` for no number).

:func:`read` and :func:`write` run PyMuPDF in a child process that is
killed after ``TIMEOUT_SECONDS``: a damaged file can hold MuPDF for an
unbounded time, and the caller is an API request or the job worker.

Writing changes the document catalog only. Pages, their order, their boxes
and their annotations are copied as they are.
"""

from __future__ import annotations

import json
import os
import subprocess  # nosec B404 - runs this module's own reader, no shell
import sys
import tempfile
from pathlib import Path
from typing import Any, Sequence

Rule = tuple[int, str, str, int]
PDF_STYLES = frozenset({"D", "R", "r", "A", "a"})

# PyMuPDF reads and rewrites an ordinary book in well under a second.
TIMEOUT_SECONDS = 30.0

_PACKAGE_ROOT = str(Path(__file__).resolve().parents[2])
_RESULT_NAME = "result.json"


class PageLabelsUnavailable(Exception):
    """PyMuPDF cannot be imported."""


class PageLabelsUnreadable(Exception):
    """The file is not a PDF PyMuPDF can open without a password."""


class PageLabelsTimeout(PageLabelsUnreadable):
    """PyMuPDF did not finish with the file in ``TIMEOUT_SECONDS``, or died on it."""


def _open(path: str):
    try:
        import pymupdf
    except Exception:
        raise PageLabelsUnavailable() from None
    try:
        doc = pymupdf.open(path, filetype="pdf")
    except Exception:
        raise PageLabelsUnreadable() from None
    if doc.needs_pass or not doc.is_pdf or doc.page_count < 1:
        doc.close()
        raise PageLabelsUnreadable()
    return doc


def _read(path: str) -> tuple[int, list[Rule]]:
    doc = _open(path)
    try:
        try:
            found = doc.get_page_labels()
        except Exception:
            raise PageLabelsUnreadable() from None
        rules: dict[int, Rule] = {}
        for item in found:
            page_index = item.get("startpage")
            if type(page_index) is not int or page_index < 0:
                continue
            style = item.get("style", "")
            prefix = item.get("prefix", "")
            first = item.get("firstpagenum", 1)
            rules[page_index] = (page_index, style if style in PDF_STYLES else "",
                                 prefix if isinstance(prefix, str) else "",
                                 first if type(first) is int else 1)
        return doc.page_count, [rules[index] for index in sorted(rules)]
    finally:
        doc.close()


def _write(source: str, target: str, rules: Sequence[Rule]) -> None:
    doc = _open(source)
    try:
        try:
            if rules:
                doc.set_page_labels([{"startpage": page_index, "style": style, "prefix": prefix,
                                      "firstpagenum": first} for page_index, style, prefix, first in rules])
            else:
                doc.xref_set_key(doc.pdf_catalog(), "PageLabels", "null")
            # A plain full write: no garbage collection, no stream rewrite,
            # so every page and annotation object keeps its content.
            doc.save(target, garbage=0, clean=False, deflate=False)
        except Exception:
            raise PageLabelsUnreadable() from None
    finally:
        doc.close()


def _run_child(args: list[str], timeout: float) -> dict[str, Any]:
    """Run ``python -m backend.pdf.pdf_page_labels *args`` and return its JSON result.

    The result goes through a file in a fresh scratch directory, not
    stdout, because MuPDF writes its own messages to stdout.
    """
    with tempfile.TemporaryDirectory(prefix="prks-page-labels-") as scratch:
        env = dict(os.environ)
        env["PYTHONPATH"] = os.pathsep.join(p for p in (_PACKAGE_ROOT, env.get("PYTHONPATH")) if p)
        try:
            subprocess.run(  # nosec B603 - fixed argv, no shell
                [sys.executable, "-m", "backend.pdf.pdf_page_labels", *args],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                cwd=scratch, env=env, check=False, timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            raise PageLabelsTimeout() from None
        try:
            with open(os.path.join(scratch, _RESULT_NAME), encoding="utf-8") as handle:
                result = json.load(handle)
        except (OSError, ValueError):
            raise PageLabelsTimeout() from None
    if not isinstance(result, dict):
        raise PageLabelsTimeout()
    if result.get("unavailable"):
        raise PageLabelsUnavailable()
    if result.get("unreadable"):
        raise PageLabelsUnreadable()
    return result


def read(path: str, timeout: float = TIMEOUT_SECONDS) -> tuple[int, list[Rule]]:
    """``(page_count, rules)`` of the PDF at ``path``, rules in page order.

    Raises :class:`PageLabelsUnreadable` (:class:`PageLabelsTimeout` when
    the child was killed or died) and :class:`PageLabelsUnavailable`.
    """
    result = _run_child(["read", os.path.abspath(path)], timeout)
    return int(result["page_count"]), [(int(i), str(style), str(prefix), int(first))
                                       for i, style, prefix, first in result["rules"]]


def write(source: str, target: str, rules: Sequence[Rule], timeout: float = TIMEOUT_SECONDS) -> None:
    """Write the PDF at ``source`` to ``target`` with ``rules`` as its only page labels.

    No rules removes ``/PageLabels``. ``source`` is not modified. Raises as
    :func:`read` does; a failed write leaves no usable ``target``.
    """
    with tempfile.TemporaryDirectory(prefix="prks-page-labels-rules-") as scratch:
        rules_path = os.path.join(scratch, "rules.json")
        with open(rules_path, "w", encoding="utf-8") as handle:
            json.dump([list(rule) for rule in rules], handle)
        try:
            _run_child(["write", os.path.abspath(source), os.path.abspath(target), rules_path], timeout)
        except PageLabelsUnreadable:
            try:
                os.unlink(target)
            except OSError:
                pass
            raise


def _child_main(argv: list[str]) -> int:
    """``... read PDF`` or ``... write SOURCE TARGET RULES_JSON``; the result is ``_RESULT_NAME`` in the cwd."""
    result: dict[str, Any]
    try:
        if argv[0] == "read":
            page_count, rules = _read(argv[1])
            result = {"page_count": page_count, "rules": [list(rule) for rule in rules]}
        else:
            with open(argv[3], encoding="utf-8") as handle:
                rules = [(int(i), str(style), str(prefix), int(first))
                         for i, style, prefix, first in json.load(handle)]
            _write(argv[1], argv[2], rules)
            result = {"written": True}
    except PageLabelsUnavailable:
        result = {"unavailable": True}
    except PageLabelsUnreadable:
        result = {"unreadable": True}
    with open(_RESULT_NAME, "w", encoding="utf-8") as handle:
        json.dump(result, handle)
    return 0


if __name__ == "__main__":
    sys.exit(_child_main(sys.argv[1:]))
