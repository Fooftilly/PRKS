"""The folded words of annotations and Passages: ``derived.annotation_search`` and ``derived.passage_search`` (#2332).

Folding costs about 0.2 ms for one text, too much for each search over a Library
with 10,000 highlights. The rows are a cache of it: :data:`ANNOTATION_WORDS` and
:data:`PASSAGE_WORDS` use a row only when its ``source`` is the hash of the text
stored now. A command that changes such a text calls :func:`refresh` in its
own transaction, and a rebuild of the text folds every row again.
"""

from __future__ import annotations

from typing import LiteralString

from backend.domain.identity.library_scope import LibraryScope

_ANNOTATION_TEXT: LiteralString = "(n.marked_text || ' ' || n.content)"
_PASSAGE_TEXT: LiteralString = "(p.title || ' ' || p.quote)"


def _source(text: LiteralString) -> LiteralString:
    return "sha256(convert_to(" + text + ", 'UTF8'))"


def _fold(text: LiteralString) -> LiteralString:
    return "prks.search_norm(prks.search_words(" + text + "))"


def _words(row: LiteralString, text: LiteralString) -> LiteralString:
    return "CASE WHEN " + row + ".source = " + _source(text) + " THEN " + row + ".words ELSE " + _fold(text) + " END"


# Of the annotation ``n`` with its row ``ns``, and of the Passage ``p`` with ``ps``.
ANNOTATION_WORDS: LiteralString = _words("ns", _ANNOTATION_TEXT)
PASSAGE_WORDS: LiteralString = _words("ps", _PASSAGE_TEXT)
ANNOTATION_ROW: LiteralString = """
LEFT JOIN derived.annotation_search ns
  ON ns.library_id = n.library_id AND ns.asset_id = n.asset_id AND ns.annotation_id = n.id"""
PASSAGE_ROW: LiteralString = """
LEFT JOIN derived.passage_search ps ON ps.library_id = p.library_id AND ps.passage_id = p.id"""

_ON_CONFLICT: LiteralString = (" DO UPDATE SET source = excluded.source, words = excluded.words"
                              " WHERE kept.library_id = %(library_id)s")
# Two edits of one Asset write the same missing rows, so each writes them in one order.
_REFRESH: tuple[LiteralString, ...] = (
    "INSERT INTO derived.annotation_search AS kept (library_id, asset_id, annotation_id, source, words) "
    "SELECT n.library_id, n.asset_id, n.id, " + _source(_ANNOTATION_TEXT) + ", " + _fold(_ANNOTATION_TEXT) + """
FROM prks.annotations n""" + ANNOTATION_ROW + """
WHERE n.library_id = %(library_id)s AND n.asset_id = ANY(%(asset_ids)s::text[])
  AND (%(again)s OR ns.source IS DISTINCT FROM """ + _source(_ANNOTATION_TEXT) + """)
ORDER BY n.asset_id, n.id
ON CONFLICT (asset_id, annotation_id)""" + _ON_CONFLICT,
    "INSERT INTO derived.passage_search AS kept (library_id, passage_id, source, words) "
    "SELECT p.library_id, p.id, " + _source(_PASSAGE_TEXT) + ", " + _fold(_PASSAGE_TEXT) + """
FROM prks.passages p""" + PASSAGE_ROW + """
WHERE p.library_id = %(library_id)s AND p.asset_id = ANY(%(asset_ids)s::text[])
  AND (%(again)s OR ps.source IS DISTINCT FROM """ + _source(_PASSAGE_TEXT) + """)
ORDER BY p.id
ON CONFLICT (passage_id)""" + _ON_CONFLICT,
)


def refresh(scope: LibraryScope, asset_ids: list[str], *, again: bool = False) -> None:
    """Write the rows of these Assets that are missing or old, and with ``again`` all of them."""
    for statement in _REFRESH:
        scope.execute(statement, {"asset_ids": asset_ids, "again": again})
