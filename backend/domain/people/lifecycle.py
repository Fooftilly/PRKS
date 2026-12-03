"""Merged-away Person ids and ``PERSON_MERGED`` (#807).

``prks.person_merges`` outlives the Person row. A live Person has no row; a
row names the Person its id was merged into, and is written by the Person
merge in the transaction that deletes the source (:func:`mark_merged`).

The rule this module carries: **an operation naming a merged-away Person is
refused with ``PERSON_MERGED`` and the target, never applied to the target**.
The source's revisions say nothing about the target's, so a redirect would
either accept a stale write or report a false conflict. Reads may follow the
redirect (``queries.person_detail``).

Every Person operation locks the Person row before it decides, and a merge
deletes that row, so the refusal belongs where an operation finds its Person
missing (:func:`refusal_if_merged`): a merge that committed first is read
there, and one in flight holds the row until it commits.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope

MERGED_CODE = "PERSON_MERGED"
MERGED_STATUS = 409

# One statement, so the chain is one snapshot. mark_merged keeps chains one
# step long; this does not rely on it.
_RESOLVE: LiteralString = """
WITH RECURSIVE chain (person_id, target_person_id, depth) AS (
  SELECT person_id, target_person_id, 0 FROM prks.person_merges
  WHERE library_id = %(library_id)s AND person_id = %(person_id)s
  UNION ALL
  SELECT m.person_id, m.target_person_id, c.depth + 1
  FROM chain c
  JOIN prks.person_merges m ON m.library_id = %(library_id)s AND m.person_id = c.target_person_id
) CYCLE person_id SET looped USING path
SELECT target_person_id, looped FROM chain
ORDER BY looped DESC, depth DESC
LIMIT 1
"""
_MARK_MERGED: LiteralString = """
INSERT INTO prks.person_merges (library_id, person_id, target_person_id)
VALUES (%(library_id)s, %(source)s, %(target)s)
"""
_FLATTEN: LiteralString = """
UPDATE prks.person_merges SET target_person_id = %(target)s
WHERE library_id = %(library_id)s AND target_person_id = %(source)s
"""


def merged_into(scope: LibraryScope, person_id: str) -> Optional[str]:
    """The Person ``person_id`` was merged into, at the end of its chain; None when it was not.

    Whether or not that Person still exists: the id stays merged. An id of
    another Library reads as not merged.
    """
    row = scope.execute(_RESOLVE, {"person_id": person_id}).fetchone()
    if row is None:
        return None
    if row["looped"]:
        raise RuntimeError("Person merge cycle")
    return str(row["target_person_id"])


def refusal(person_id: str, target_person_id: str,
            result: Optional[dict[str, Any]] = None) -> tuple[int, dict[str, Any]]:
    """The terminal result of an operation that names a merged-away Person, on top of its ``result``."""
    return MERGED_STATUS, {**(result or {}), "code": MERGED_CODE, "person_id": person_id,
                           "target_person_id": target_person_id}


def refusal_if_merged(scope: LibraryScope, person_id: str,
                      result: Optional[dict[str, Any]] = None) -> Optional[tuple[int, dict[str, Any]]]:
    """:func:`refusal` when ``person_id``, which the caller found missing, was merged away."""
    target = merged_into(scope, person_id)
    return None if target is None else refusal(person_id, target, result)


def mark_merged(scope: LibraryScope, source: str, target: str) -> None:
    """Record that ``source`` was merged into ``target``, in the merge's transaction.

    Persons merged into ``source`` earlier now name ``target``. The insert
    fails (``person_merges_pkey``) if ``source`` was merged before.
    """
    if source == target:
        raise ValueError("a Person is not merged into itself")
    params = {"source": source, "target": target}
    scope.execute(_FLATTEN, params)
    scope.execute(_MARK_MERGED, params)
