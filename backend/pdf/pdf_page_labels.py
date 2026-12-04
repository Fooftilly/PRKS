"""Read and write a PDF's native ``/PageLabels`` with PyMuPDF (#446).

No store and no managed path: the callers hand in local files and publish
the output through ``backend.domain.objects.ingest.store_pdf``. A rule is
``(page_index, style, prefix, first_number)`` with the PDF style name
(``D``, ``R``, ``r``, ``A``, ``a``, or ``""`` for no number).

Writing changes the document catalog only. Pages, their order, their boxes
and their annotations are copied as they are.
"""

from __future__ import annotations

from typing import Sequence

Rule = tuple[int, str, str, int]
PDF_STYLES = frozenset({"D", "R", "r", "A", "a"})


class PageLabelsUnavailable(Exception):
    """PyMuPDF cannot be imported."""


class PageLabelsUnreadable(Exception):
    """The file is not a PDF PyMuPDF can open without a password."""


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


def read(path: str) -> tuple[int, list[Rule]]:
    """``(page_count, rules)`` of the PDF at ``path``, rules in page order."""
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


def write(source: str, target: str, rules: Sequence[Rule]) -> None:
    """Write the PDF at ``source`` to ``target`` with ``rules`` as its only page labels.

    No rules removes ``/PageLabels``. ``source`` is not modified.
    """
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
