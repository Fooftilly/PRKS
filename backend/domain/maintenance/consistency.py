"""The read-only Library consistency check (``prks admin check-consistency``).

One ``REPEATABLE READ READ ONLY`` snapshot of one Library, read by a fixed
set of statements. It reports rows that break a rule no constraint can
state, and repairs nothing.

Each finding names an invariant, an entity id and whether it is *pending*:

- **confirmed**: no queued or running job will correct the row.
- **pending**: a job that corrects it is queued or running, or the search
  folding rebuild is due. A derived index that is behind its canonical rows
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
- ``research_index_stale``: a Work whose index is not its current note's.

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

_ACTIVE_JOB: LiteralString = """
  SELECT 1 FROM prks.jobs j
  JOIN prks.libraries l ON l.id = j.library_id AND l.epoch = j.library_epoch
  WHERE j.library_id = %(library_id)s AND j.state IN ('queued', 'running')
"""
_REBUILD_OF: LiteralString = _ACTIVE_JOB + " AND j.kind = %(rebuild)s AND j.payload->'scopes' ? "
_SEARCH_REBUILD: LiteralString = "EXISTS (" + _REBUILD_OF + "'search')"
_SEARCH_REPAIR: LiteralString = (
    "(" + _SEARCH_REBUILD + " OR EXISTS (" + _ACTIVE_JOB + " AND j.kind = %(repair)s))"
)
_FOLDING_DUE: LiteralString = """
EXISTS (SELECT 1 FROM prks.libraries l
        WHERE l.id = %(library_id)s AND l.search_folding IS DISTINCT FROM prks.search_folding())
"""
_REINDEX_OF_WORK: LiteralString = (
    "(EXISTS (" + _REBUILD_OF + "'research') OR EXISTS ("
    + _ACTIVE_JOB + " AND j.kind = %(reindex)s AND j.payload->>'work_id' = d.work_id))"
)

_MERGED_LIVE: LiteralString = """
SELECT s.work_id AS entity_id, false AS pending
FROM prks.sync_work_lifecycle s
JOIN prks.works w ON w.library_id = s.library_id AND w.id = s.work_id
WHERE s.library_id = %(library_id)s AND s.state = 'merged'
"""
_SEARCH_MISSING: LiteralString = """
SELECT w.id AS entity_id, """ + _SEARCH_REPAIR + """ AS pending
FROM prks.works w
WHERE w.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM derived.work_search s WHERE s.library_id = w.library_id AND s.work_id = w.id)
"""
_SEARCH_ORPHANED: LiteralString = """
SELECT s.work_id AS entity_id, """ + _SEARCH_REPAIR + """ AS pending
FROM derived.work_search s
WHERE s.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM prks.works w WHERE w.library_id = s.library_id AND w.id = s.work_id)
"""
_SEARCH_STALE: LiteralString = (
    "SELECT stale.work_id AS entity_id, (" + _SEARCH_REBUILD + " OR " + _FOLDING_DUE + ") AS pending FROM ("
    + refresh.STALE_SQL + ") stale"
)
_TEXT_ORPHANED: LiteralString = """
SELECT DISTINCT t.asset_id AS entity_id, EXISTS (""" + _REBUILD_OF + """'text') AS pending
FROM derived.asset_text t
WHERE t.library_id = %(library_id)s
  AND NOT EXISTS (SELECT 1 FROM prks.assets a
                  WHERE a.library_id = t.library_id AND a.id = t.asset_id
                    AND a.content_sha256 = t.content_sha256)
"""
_RESEARCH_ORPHANED: LiteralString = """
SELECT d.work_id AS entity_id, """ + _REINDEX_OF_WORK + """ AS pending
FROM (SELECT library_id, work_id FROM derived.concept_mentions WHERE library_id = %(library_id)s
      UNION
      SELECT library_id, work_id FROM derived.argument_mentions WHERE library_id = %(library_id)s
      UNION
      SELECT library_id, work_id FROM derived.work_note_state WHERE library_id = %(library_id)s) d
WHERE NOT EXISTS (SELECT 1 FROM prks.works w WHERE w.library_id = d.library_id AND w.id = d.work_id)
"""
_RESEARCH_STALE: LiteralString = """
SELECT d.work_id AS entity_id, """ + _REINDEX_OF_WORK + """ AS pending
FROM (SELECT w.id AS work_id, """ + reindex.PENDING_EXPRESSION + """ AS behind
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
    """Read every invariant of ``library_id`` in ``tx``, which has entered that Library."""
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
