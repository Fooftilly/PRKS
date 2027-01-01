"""What the Backup page shows about a Library: its last backup, and what a restore would replace."""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext

_LAST_BACKUP_SQL: LiteralString = """
SELECT b.started_at, b.left_out_files, u.display_name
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
       (SELECT count(*) FROM prks.annotations WHERE library_id = %(library_id)s) AS annotations
"""

# What a backup without recordings leaves out (backup._may_leave_out).
_RECORDINGS_SQL: LiteralString = """
SELECT count(*) AS files, COALESCE(sum(byte_size), 0)::bigint AS bytes FROM (
  SELECT DISTINCT a.storage_locator, a.byte_size
    FROM prks.assets a
   WHERE a.library_id = %(library_id)s AND a.kind IN ('media_file', 'video_file') AND a.storage_locator IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM prks.left_out_objects l
                      WHERE l.library_id = a.library_id AND l.name = a.storage_locator)) AS recordings
"""

# The newest date of the records that a restore replaces.
_LAST_CHANGE_SQL: LiteralString = """
SELECT GREATEST(
         (SELECT max(updated_at) FROM prks.works WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.manifestations WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.assets WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.manifestation_relations WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.manifestation_identifiers WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.work_notes WHERE library_id = %(library_id)s),
         (SELECT max(changed_at) FROM prks.sync_work_lifecycle WHERE library_id = %(library_id)s),
         (SELECT max(decided_at) FROM prks.duplicate_decisions WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.persons WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.roles WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.person_groups WHERE library_id = %(library_id)s),
         (SELECT max(merged_at) FROM prks.person_merges WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.publishers WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.publisher_aliases WHERE library_id = %(library_id)s),
         (SELECT max(changed_at) FROM prks.sync_tag_lifecycle WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.tags WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.tag_aliases WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.folders WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.playlists WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.saved_views WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.library_settings WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.citation_styles WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.player_sites WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.player_sites_off WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.note_templates WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.concepts WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.concept_aliases WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.concept_parents WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.positions WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.arguments WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.argument_target_positions WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.argument_target_arguments WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.argument_sources WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.annotations WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.asset_page_labels WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.more_files WHERE library_id = %(library_id)s),
         (SELECT max(changed_at) FROM prks.recordings WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.time_marks WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.transcripts WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.picture_pages WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.picture_regions WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.picture_texts WHERE library_id = %(library_id)s),
         (SELECT max(added_at) FROM prks.iiif_sources WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.picture_tours WHERE library_id = %(library_id)s),
         (SELECT max(created_at) FROM prks.place_links WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.research_projects WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.research_questions WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.passages WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.notes WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.research_project_links WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.processing_items WHERE library_id = %(library_id)s),
         (SELECT max(updated_at) FROM prks.entity_revisions WHERE library_id = %(library_id)s)) AS changed_at
"""


def _iso(moment: Any) -> Optional[str]:
    return None if moment is None else moment.isoformat()


def library_overview(db: Database, ctx: RequestContext) -> dict[str, Any]:
    def read(scope: LibraryScope) -> dict[str, Any]:
        last = scope.execute(_LAST_BACKUP_SQL).fetchone()
        contents = scope.execute(_CONTENTS_SQL).fetchone()
        changed = scope.execute(_LAST_CHANGE_SQL).fetchone()
        recordings = scope.execute(_RECORDINGS_SQL).fetchone()
        assert recordings is not None
        assert contents is not None and changed is not None
        return {
            "last_backup": None if last is None else {
                "created_at": _iso(last["started_at"]), "created_by": last["display_name"],
                "left_out_files": last["left_out_files"]},
            "library": {**contents, "changed_at": _iso(changed["changed_at"])},
            "recordings": dict(recordings),
        }

    return library_query(db, ctx, read, capability=Capability.ADMIN_LIBRARY)
