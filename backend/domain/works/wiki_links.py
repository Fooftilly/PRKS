"""``[[wiki link]]`` resolution on PostgreSQL (L-W-2 #631).

``PRKSDatabase.resolve_wiki_links`` by the same rules, rendered by the shared
``backend.domain.works.rules.render_wiki_links``, in the caller's one ``library_query``
snapshot:

- each distinct target, trimmed at its ends and matched exactly
  (case-sensitive), is looked up once;
- a **Work** matches by id or by its title (``prks.works.title``, the
  canonical title SQLite's ``works.title`` holds), and a Work match wins over
  a Person match; the id of a Work merged away matches the Work it was
  merged into (the merge flattens the chain, so one step reaches it);
- a **Person** matches by id or by last name; the link reads
  ``first_name || ' ' || last_name``;
- when several rows match one target, the **first** wins: SQLite takes the
  lowest ``rowid`` (insertion order), PostgreSQL the earliest ``created_at``,
  then ``id`` in byte order (``COLLATE "C"``). ``created_at`` defaults to
  ``now()``, the creating transaction's *start*, and PostgreSQL keeps no
  insertion order of its own. So the two agree for rows created one
  transaction after another; they can differ for rows whose creating
  transactions overlapped (the later-starting one inserting first) and for
  rows created in one transaction, which share ``created_at`` and fall back
  to their ids, whose order is not their insertion order. Either way the
  choice is deterministic for a given snapshot: the same text renders the
  same links until the matching rows change.

A **record target**, ``[[work:W-…|Title]]`` or ``[[person:P-…|Name]]``, is
none of these: it matches the row of its kind with that id, or the row its id
was merged into, and never a name.

A target holding NUL, which PostgreSQL text cannot hold, matches nothing and
is not sent.

Lookups go in batches of at most ``LOOKUP_CHUNK``
targets, one statement per batch and table, as bound array parameters; the
Person lookup only sees the targets no Work claimed. Each statement has one
branch per way a row can match, so each probes an index (the Library's id
keys, ``works_library_title_md5``, ``persons_library_last_name``) rather
than scanning the Library or other Libraries' rows, and ``DISTINCT ON`` keeps
one row per target. A title is probed by its digest, then compared in full.
Every statement filters by the scope's Library, so nothing of another
Library is found or hinted at.
"""

from __future__ import annotations

from typing import Any, Literal, LiteralString

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.works.rules import RecordTarget, WikiTarget, render_wiki_links

# Distinct targets per lookup statement. The targets bind as one array
# parameter, so the bound keeps a statement's plan and size small, not under a
# variable limit.
LOOKUP_CHUNK = 400

# One branch per way a row can match, so each probes its own index; DISTINCT ON
# then keeps the first row per target. A merged-away id names its target before
# any title that happens to equal it.
_WORKS_SQL: LiteralString = """
SELECT DISTINCT ON (target) target, id, name FROM (
  SELECT id AS target, id, title AS name, created_at, 1 AS rank FROM prks.works
  WHERE library_id = %(library_id)s AND id = ANY(%(targets)s::text[])
  UNION ALL
  SELECT wanted.target, works.id, works.title, works.created_at, 1
  FROM unnest(%(targets)s::text[]) AS wanted(target)
  JOIN prks.works ON works.library_id = %(library_id)s
    AND md5(works.title) = md5(wanted.target) AND works.title = wanted.target
  UNION ALL
  SELECT merged.work_id, works.id, works.title, works.created_at, 0
  FROM prks.sync_work_lifecycle AS merged
  JOIN prks.works ON works.library_id = merged.library_id AND works.id = merged.target_work_id
  WHERE merged.library_id = %(library_id)s AND merged.state = 'merged'
    AND merged.work_id = ANY(%(targets)s::text[])
) AS matched
ORDER BY target, rank, created_at, id COLLATE "C"
"""
_PERSONS_SQL: LiteralString = """
SELECT DISTINCT ON (target) target, id, first_name || ' ' || last_name AS name FROM (
  SELECT id AS target, id, first_name, last_name, created_at FROM prks.persons
  WHERE library_id = %(library_id)s AND id = ANY(%(targets)s::text[])
  UNION ALL
  SELECT last_name, id, first_name, last_name, created_at FROM prks.persons
  WHERE library_id = %(library_id)s AND last_name = ANY(%(targets)s::text[])
) AS matched
ORDER BY target, created_at, id COLLATE "C"
"""
_RECORD_SQL: dict[Literal["works", "people"], LiteralString] = {
    "works": """
SELECT id AS target, id, title AS name FROM prks.works
WHERE library_id = %(library_id)s AND id = ANY(%(targets)s::text[])
UNION ALL
SELECT merged.work_id, works.id, works.title
FROM prks.sync_work_lifecycle AS merged
JOIN prks.works ON works.library_id = merged.library_id AND works.id = merged.target_work_id
WHERE merged.library_id = %(library_id)s AND merged.state = 'merged'
  AND merged.work_id = ANY(%(targets)s::text[])
""",
    "people": """
SELECT id AS target, id, first_name || ' ' || last_name AS name FROM prks.persons
WHERE library_id = %(library_id)s AND id = ANY(%(targets)s::text[])
UNION ALL
SELECT merged.person_id, persons.id, persons.first_name || ' ' || persons.last_name
FROM prks.person_merges AS merged
JOIN prks.persons ON persons.library_id = merged.library_id AND persons.id = merged.target_person_id
WHERE merged.library_id = %(library_id)s AND merged.person_id = ANY(%(targets)s::text[])
""",
}


def _first_matches(scope: LibraryScope, sql: LiteralString, targets: list[str]) -> dict[str, tuple[Any, Any]]:
    chunk = LOOKUP_CHUNK
    found: dict[str, tuple[Any, Any]] = {}
    for start in range(0, len(targets), chunk):
        for row in scope.execute(sql, {"targets": targets[start:start + chunk]}).fetchall():
            found[row["target"]] = (row["id"], row["name"])
    return found


def resolve_targets(scope: LibraryScope, targets: list[WikiTarget]) -> dict[WikiTarget, tuple[str, Any, Any]]:
    """``{target: (kind, id, name)}`` for the targets this Library resolves."""
    plain = [target for target in targets if isinstance(target, str) and "\x00" not in target]
    resolved: dict[WikiTarget, tuple[str, Any, Any]] = {
        target: ("works", *hit) for target, hit in _first_matches(scope, _WORKS_SQL, plain).items()}
    rest = [target for target in plain if target not in resolved]
    for target, hit in _first_matches(scope, _PERSONS_SQL, rest).items():
        resolved[target] = ("people", *hit)
    for kind, sql in _RECORD_SQL.items():
        ids = [target.id for target in targets if isinstance(target, RecordTarget) and target.kind == kind]
        for record_id, hit in _first_matches(scope, sql, ids).items():
            resolved[RecordTarget(kind, record_id)] = (kind, *hit)
    return resolved


def render(scope: LibraryScope, text: str) -> str:
    """``resolve_wiki_links(text)`` read in ``scope``'s snapshot."""
    return render_wiki_links(text, lambda targets: resolve_targets(scope, targets))
