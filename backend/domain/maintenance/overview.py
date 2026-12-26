"""What the Backup page shows about a Library: its last backup, and what a restore would replace."""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext

_LAST_BACKUP_SQL: LiteralString = """
SELECT b.started_at, u.display_name
  FROM prks.backup_runs b
  LEFT JOIN prks.users u ON u.id = b.requested_by
 WHERE b.library_id = %(library_id)s AND b.state = 'published'
 ORDER BY b.started_at DESC
 LIMIT 1
"""

# Counts what staged.summarize counts in an archive, so the two can be compared.
_CONTENTS_SQL: LiteralString = """
SELECT (SELECT count(*) FROM prks.works WHERE library_id = %(library_id)s) AS works,
       (SELECT count(*) FROM (
          SELECT storage_locator FROM prks.assets
           WHERE library_id = %(library_id)s AND storage_locator IS NOT NULL
          UNION
          SELECT source_locator FROM prks.assets
           WHERE library_id = %(library_id)s AND source_locator IS NOT NULL
          UNION
          SELECT object_locator FROM prks.processing_items
           WHERE library_id = %(library_id)s AND object_locator IS NOT NULL) AS objects) AS pdf_files,
       (SELECT count(*) FROM prks.persons WHERE library_id = %(library_id)s) AS persons,
       (SELECT count(*) FROM prks.annotations WHERE library_id = %(library_id)s) AS annotations,
       GREATEST((SELECT max(updated_at) FROM prks.entity_revisions WHERE library_id = %(library_id)s),
                (SELECT max(updated_at) FROM prks.works WHERE library_id = %(library_id)s),
                (SELECT max(updated_at) FROM prks.persons WHERE library_id = %(library_id)s),
                (SELECT max(updated_at) FROM prks.annotations WHERE library_id = %(library_id)s)) AS changed_at
"""


def _iso(moment: Any) -> Optional[str]:
    return None if moment is None else moment.isoformat()


def library_overview(db: Database, ctx: RequestContext) -> dict[str, Any]:
    def read(scope: LibraryScope) -> dict[str, Any]:
        last = scope.execute(_LAST_BACKUP_SQL).fetchone()
        contents = scope.execute(_CONTENTS_SQL).fetchone()
        assert contents is not None
        return {
            "last_backup": None if last is None else {
                "created_at": _iso(last["started_at"]), "created_by": last["display_name"]},
            "library": {**contents, "changed_at": _iso(contents["changed_at"])},
        }

    return library_query(db, ctx, read, capability=Capability.ADMIN_LIBRARY)
