"""Read and write a PDF's native ``/PageLabels`` with PyMuPDF (#446).

No store and no managed path: the callers hand in local files and publish
the output through ``backend.domain.objects.ingest.store_pdf``. A rule is
``(page_index, style, prefix, first_number)`` with the PDF style name
(``D``, ``R``, ``r``, ``A``, ``a``, or ``""`` for no number).

:func:`read` and :func:`write` run PyMuPDF in a restricted child process
(``backend.runtime.restricted_process``) that is killed after
``TIMEOUT_SECONDS``: a damaged file can hold MuPDF for an unbounded time,
and the caller is an API request or the job worker. A host that cannot
confine the child raises :class:`PageLabelsUnavailable`.

Writing changes the document catalog only. Pages, their order, their boxes
and their annotations are copied as they are.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any, Optional, Sequence

from backend.runtime import restricted_process

Rule = tuple[int, str, str, int]
PDF_STYLES = frozenset({"D", "R", "r", "A", "a"})

# PyMuPDF reads and rewrites an ordinary book in well under a second.
TIMEOUT_SECONDS = 30.0

_RULES_NAME = "rules.json"


class PageLabelsUnavailable(restricted_process.ProcessingUnavailable):
    """PyMuPDF cannot be imported, or the host cannot confine it."""


class PageLabelsUnreadable(Exception):
    """The file is not a PDF PyMuPDF can open without a password."""


class PageLabelsTimeout(PageLabelsUnreadable):
    """PyMuPDF did not finish with the file in ``TIMEOUT_SECONDS``, or left no usable result."""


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


def _run_child(args: list[str], reads: list[str], limits: restricted_process.Limits,
               rules: Optional[Sequence[Rule]] = None,
               output_to: Optional[str] = None) -> tuple[dict[str, Any], Optional[str]]:
    """Run ``python -m backend.pdf.pdf_page_labels *args`` restricted to ``reads``: its result and output file."""
    files = None if rules is None else {_RULES_NAME: json.dumps([list(rule) for rule in rules]).encode()}
    outcome = restricted_process.run(
        "backend.pdf.pdf_page_labels", args, reads=reads, files=files, limits=limits, output_to=output_to)
    if outcome.status == "unconfined":
        raise PageLabelsUnavailable()
    if outcome.status != "ok":
        raise PageLabelsTimeout()
    result = outcome.result
    if result.get("unavailable"):
        raise PageLabelsUnavailable()
    if result.get("unreadable"):
        raise PageLabelsUnreadable()
    return result, outcome.output


def read(path: str, timeout: float = TIMEOUT_SECONDS) -> tuple[int, list[Rule]]:
    """``(page_count, rules)`` of the PDF at ``path``, rules in page order.

    Raises :class:`PageLabelsUnreadable` (:class:`PageLabelsTimeout` when
    the child was killed or left no usable result) and :class:`PageLabelsUnavailable`.
    """
    source = os.path.abspath(path)
    result, _ = _run_child(["read", source], [source], restricted_process.Limits(seconds=timeout))
    page_count, rules = result.get("page_count"), result.get("rules")
    if type(page_count) is not int or page_count < 1 or not isinstance(rules, list) \
            or not all(_is_rule(rule) for rule in rules):
        raise PageLabelsTimeout()
    return page_count, [(page_index, style, prefix, first) for page_index, style, prefix, first in rules]


def _is_rule(value: Any) -> bool:
    return isinstance(value, list) and [type(part) for part in value] == [int, str, str, int] and value[0] >= 0


def write(source: str, target: str, rules: Sequence[Rule], timeout: float = TIMEOUT_SECONDS) -> None:
    """Write the PDF at ``source`` to ``target`` with ``rules`` as its only page labels.

    No rules removes ``/PageLabels``. ``source`` is not modified. Raises as
    :func:`read` does; a failed write leaves no usable ``target``.
    """
    path = os.path.abspath(source)
    try:
        try:
            limits = restricted_process.Limits.rewrite(timeout, path)
        except OSError:
            raise PageLabelsUnreadable() from None
        _, written = _run_child(["write", path], [path], limits, rules, output_to=os.path.abspath(target))
        if written is None:
            raise PageLabelsTimeout()
    except PageLabelsUnreadable:
        try:
            os.unlink(target)
        except OSError:
            pass
        raise


def _child_main(argv: list[str]) -> None:
    """``... read PDF`` or ``... write SOURCE``.

    Confines itself after its imports. ``_RULES_NAME``, the result and the
    written PDF (``OUTPUT_NAME``) are in the working directory, its scratch.
    """
    result: dict[str, Any]
    try:
        import pymupdf  # noqa: F401
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    try:
        if argv[0] == "read":
            page_count, rules = _read(argv[1])
            result = {"page_count": page_count, "rules": [list(rule) for rule in rules]}
        else:
            with open(_RULES_NAME, encoding="utf-8") as handle:
                rules = [(int(i), str(style), str(prefix), int(first))
                         for i, style, prefix, first in json.load(handle)]
            _write(argv[1], restricted_process.OUTPUT_NAME, rules)
            result = {"written": True}
    except PageLabelsUnavailable:
        result = {"unavailable": True}
    except PageLabelsUnreadable:
        result = {"unreadable": True}
    restricted_process.write_result(result)


if __name__ == "__main__":
    _child_main(sys.argv[1:])
