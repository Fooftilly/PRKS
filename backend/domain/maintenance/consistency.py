"""The read-only Library consistency check (``prks admin check-consistency``).

One ``REPEATABLE READ READ ONLY`` snapshot of one Library, read by a fixed
set of statements. It reports rows that break a rule no constraint can
state, and repairs nothing.

Each finding names an invariant, an entity id and whether it is *pending*:

- **confirmed**: no job that can still run will correct the row.
- **pending**: a job that corrects it is queued or running and still
  reaches the row. A rebuild that refolds the Library reaches every row. A derived index that is behind its canonical rows
  is a valid state until that job ends.

The invariants:

- the three Works rules of :mod:`backend.domain.works.integrity`;
- ``merged_work_id_live``: a Work id recorded as merged away is a live Work;
- ``search_row_missing``, ``search_row_orphaned``: a Work without a
  ``derived.work_search`` row, a row without a Work;
- ``search_row_stale``: a row that differs from what
  :func:`backend.domain.search.refresh.refresh_work_search` writes now;
- ``asset_text_orphaned``: extracted text of no Asset, or of bytes the Asset
  no longer holds;
- ``research_index_orphaned``: Research Note index rows of no Work;
- ``research_index_stale``: a Work whose index state is not its current
  note's hash, or that has mention rows and no index state. The check does
  not parse a note: mention rows under a current hash are taken as correct.

Findings carry ids only, never titles, notes, names or paths.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from typing import LiteralString

from backend.db.database import Database, Transaction
from backend.db.library_isolation import enter_library
from backend.domain.research import reindex
from backend.domain.search import rebuild, refresh
from backend.domain.works.integrity import INTEGRITY_SQL
from backend.jobs import queue

_ACTIVE_JOB: LiteralString = """
  SELECT 1 FROM prks.jobs j
  JOIN prks.libraries l ON l.id = j.library_id AND l.epoch = j.library_epoch
  WHERE j.library_id = %(library_id)s AND """ + queue.WILL_RUN + """
"""
_DONE: LiteralString = "coalesce(j.payload->'done', '[]'::jsonb)"


def _rebuild_reaches(scope: LiteralString, entity: LiteralString | None = None) -> LiteralString:
    """Whether an active rebuild still corrects ``scope``, for the row of ``entity`` when it walks by id.

    The stored cursor is the one of the first scope not yet done, and a scope
    removes its orphaned rows when it ends.
    """
    reaches: LiteralString = (
        _ACTIVE_JOB + " AND j.kind = %(rebuild)s AND j.payload->'scopes' ? '" + scope
        + "' AND NOT " + _DONE + " ? '" + scope + "'")
    if entity is not None:
        walked: LiteralString = "j.payload->>'cursor' IS NULL OR " + entity + " COLLATE \"C\" > j.payload->>'cursor'"
        for earlier in rebuild.SCOPES[:rebuild.SCOPES.index(scope)]:
            walked += " OR (j.payload->'scopes' ? '" + earlier + "' AND NOT " + _DONE + " ? '" + earlier + "')"
        reaches += " AND (" + walked + ")"
    return "EXISTS (" + reaches + ")"


_SEARCH_REPAIR_JOB: LiteralString = "EXISTS (" + _ACTIVE_JOB + " AND j.kind = %(repair)s)"
_FOLDING_DUE: LiteralString = """
EXISTS (SELECT 1 FROM prks.libraries l
        WHERE l.id = %(library_id)s AND l.search_folding IS DISTINCT FROM prks.search_folding())
"""
# A rebuild of both folding scopes that started under another folding walks every scope again.
_FOLDING_REBUILD: LiteralString = (
    "EXISTS (" + _ACTIVE_JOB + """ AND j.kind = %(rebuild)s AND j.payload->'scopes' ?& ARRAY['search', 'text']
             AND j.payload->>'folding' IS DISTINCT FROM prks.search_folding())"""
)
_REINDEX_OF_WORK: LiteralString = (
    "EXISTS (" + _ACTIVE_JOB + " AND j.kind = %(reindex)s AND j.payload->>'work_id' = d.work_id)"
)

_MERGED_LIVE: LiteralString = """
SELECT s.work_id AS entity_id, false AS pending
FROM prks.sync_work_lifecycle s
JOIN prks.works w ON w.library_id = s.library_id AND w.id = s.work_id
WHERE s.library_id = %(library_id)s AND s.state = 'merged'
"""
_SEARCH_MISSING: LiteralString = """
SELECT w.id AS entity_id, (""" + _rebuild_reaches("search", "w.id") + " OR " + _SEARCH_REPAIR_JOB + """) AS pending
FROM prks.works w
WHERE w.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM derived.work_search s WHERE s.library_id = w.library_id AND s.work_id = w.id)
"""
_SEARCH_ORPHANED: LiteralString = """
SELECT s.work_id AS entity_id, (""" + _rebuild_reaches("search") + " OR " + _SEARCH_REPAIR_JOB + """) AS pending
FROM derived.work_search s
WHERE s.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM prks.works w WHERE w.library_id = s.library_id AND w.id = s.work_id)
"""
_SEARCH_STALE: LiteralString = (
    "SELECT stale.work_id AS entity_id, (" + _rebuild_reaches("search", "stale.work_id")
    + " OR (" + _FOLDING_DUE + " AND " + _FOLDING_REBUILD + ")) AS pending FROM ("
    + refresh.STALE_SQL + ") stale"
)
_TEXT_ORPHANED: LiteralString = """
SELECT DISTINCT t.asset_id AS entity_id, """ + _rebuild_reaches("text") + """ AS pending
FROM derived.asset_text t
WHERE t.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM prks.assets a
                  WHERE a.library_id = t.library_id AND a.id = t.asset_id
                    AND a.content_sha256 = t.content_sha256)
"""
_RESEARCH_ORPHANED: LiteralString = """
SELECT d.work_id AS entity_id, (""" + _rebuild_reaches("research") + " OR " + _REINDEX_OF_WORK + """) AS pending
FROM (SELECT library_id, work_id FROM derived.concept_mentions WHERE library_id = %(library_id)s
      UNION
      SELECT library_id, work_id FROM derived.argument_mentions WHERE library_id = %(library_id)s
      UNION
      SELECT library_id, work_id FROM derived.work_note_state WHERE library_id = %(library_id)s) d
WHERE NOT EXISTS (SELECT 1 FROM prks.works w WHERE w.library_id = d.library_id AND w.id = d.work_id)
"""
_MENTIONED: LiteralString = """(EXISTS (SELECT 1 FROM derived.concept_mentions m
                 WHERE m.library_id = w.library_id AND m.work_id = w.id)
         OR EXISTS (SELECT 1 FROM derived.argument_mentions m
                    WHERE m.library_id = w.library_id AND m.work_id = w.id))"""
_RESEARCH_STALE: LiteralString = """
SELECT d.work_id AS entity_id, (""" + _rebuild_reaches("research", "d.work_id") + " OR " + _REINDEX_OF_WORK + """) AS pending
FROM (SELECT w.id AS work_id, (""" + reindex.PENDING_EXPRESSION + """ OR (s.work_id IS NULL AND """ + _MENTIONED + """)) AS behind
      FROM prks.works w
      LEFT JOIN prks.work_notes n ON n.library_id = w.library_id AND n.work_id = w.id AND n.kind = 'research'
      LEFT JOIN derived.work_note_state s ON s.library_id = w.library_id AND s.work_id = w.id
      WHERE w.library_id = %(library_id)s) d
WHERE d.behind
"""
_WORKS_INTEGRITY: LiteralString = "SELECT entity_id, rule FROM (" + INTEGRITY_SQL + ") broken"

_CHECKS: tuple[tuple[str, LiteralString], ...] = (
    ("merged_work_id_live", _MERGED_LIVE),
    ("search_row_missing", _SEARCH_MISSING),
    ("search_row_orphaned", _SEARCH_ORPHANED),
    ("search_row_stale", _SEARCH_STALE),
    ("asset_text_orphaned", _TEXT_ORPHANED),
    ("research_index_orphaned", _RESEARCH_ORPHANED),
    ("research_index_stale", _RESEARCH_STALE),
)
WORKS_INVARIANTS = ("work_without_primary_manifestation", "active_assets_without_primary_asset",
                    "primary_asset_not_active")
INVARIANTS = WORKS_INVARIANTS + tuple(name for name, _ in _CHECKS)


@dataclass(frozen=True, order=True)
class Finding:
    invariant: str
    entity_id: str
    pending: bool


@dataclass(frozen=True)
class Report:
    findings: tuple[Finding, ...]

    @property
    def confirmed(self) -> tuple[Finding, ...]:
        return tuple(finding for finding in self.findings if not finding.pending)

    @property
    def pending(self) -> tuple[Finding, ...]:
        return tuple(finding for finding in self.findings if finding.pending)

    def counts(self, *, pending: bool) -> dict[str, int]:
        """Findings per invariant, for the ones with any; ids are left out."""
        return dict(sorted(Counter(f.invariant for f in self.findings if f.pending is pending).items()))


def check_library(tx: Transaction, library_id: str) -> Report:
    """Read every invariant of ``library_id`` in ``tx``, which has entered that Library.

    A host command has no admitted actor for a ``LibraryScope``, so each
    statement MUST name ``library_id`` itself; row-level security holds the
    transaction to the entered Library.
    """
    params = {"library_id": library_id, "rebuild": rebuild.KIND, "repair": rebuild.REPAIR_KIND,
              "reindex": reindex.KIND}
    findings = [Finding(str(row["rule"]), str(row["entity_id"]), False)
                for row in tx.execute(_WORKS_INTEGRITY, params).fetchall()]
    for invariant, statement in _CHECKS:
        findings += [Finding(invariant, str(row["entity_id"]), bool(row["pending"]))
                     for row in tx.execute(statement, params).fetchall()]
    return Report(tuple(sorted(findings)))


def check(db: Database, library_id: str) -> Report:
    """The Library's report from one read-only snapshot."""
    def read(tx: Transaction) -> Report:
        enter_library(tx, library_id)
        return check_library(tx, library_id)

    return db.query(read)
