"""Add to the Library what a backup of it holds and the Library lacks (#2257; §11.4).

:func:`contents` lists the entries of a staged backup beside the Library and
changes nothing. :func:`bring_back` adds the chosen missing entries and what
they need (:mod:`backend.domain.maintenance.missing` decides both), and never
changes an entry the Library has.

A run is a ``restore_runs`` row like a full restore's: the archive is staged
in ``restore_<run>`` with every check of R1, and recovery fails a stopped run
and drops its schema. It differs after that:

- Only the objects of the added entries are staged. A file that the backup
  left out and the data root lacks is recorded, as a restore does.
- The rows are added in one SERIALIZABLE ``ADMIN_LIBRARY`` command, which
  compares the backup with the Library again. There is no maintenance state
  and the epoch stays: devices keep their waiting changes.
- Entries keep their ids. A link comes back when both its ends are in the
  Library afterwards and one of them was added; a link to an entry that was
  merged, or whose name another entry holds now, goes to that entry.
  Tags, concept parents and argument targets come back only with the entry
  that carries them, so an existing entry never gets them.
- Every revision scope that names an added id continues above both the
  Library's tombstone and the backup's own count, so a change based on
  anything older is refused.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, LiteralString, Optional, cast

import psycopg
from psycopg import sql

from backend.db.database import Database, Isolation
from backend.domain.annotations import marked_text, search_words
from backend.domain.identity.authorization import AccessRefused, Capability, record_privilege_refusal
from backend.domain.identity.request_context import RequestContext
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.maintenance import missing, restore, tables
from backend.domain.maintenance.archive import Archive, ArchiveRefused, check_schema, open_archive, require_space
from backend.domain.maintenance.connection import maintenance_connection
from backend.domain.maintenance.restore import RestoreFailed
from backend.domain.maintenance.staging import stage, stage_objects, staging_schema, still_absent, with_absent
from backend.domain.notes import index
from backend.domain.objects import left_out
from backend.domain.objects.left_out import LeftOut
from backend.domain.organization import folder_rules, links, playlist_rules
from backend.domain.page_labels import materialize as page_labels
from backend.domain.people import group_rules, roles
from backend.domain.research import argument_rules, concepts, reindex
from backend.domain.search import refresh as search_refresh
from backend.domain.search import text as search_text
from backend.domain.works import map_places, revisions
from backend.storage.objects import StorageBackend, StorageKey

_CHANGED = ("library_changed", "The Library changed meanwhile; choose the entries again.")


@dataclass(frozen=True)
class BroughtBack:
    """The entries added, by kind."""

    added: Mapping[str, int]


def _same_library(archive: Archive, library_id: Optional[str]) -> None:
    if archive.library_id != library_id:
        raise ArchiveRefused("other_library", "This backup is of another library. "
                                              "Single entries come back only from a backup of the same library.")


def contents(db: Database, ctx: RequestContext, path: str) -> dict[str, Any]:
    """The backup's entries, each with its state in the Library; reads only."""
    with maintenance_connection(db.config.conninfo, actor=ctx.user_id, library_id=ctx.library_id) as conn, \
            open_archive(path, staging_dir=None, hash_members=False) as archive:
        check_schema(conn, archive)
        _same_library(archive, ctx.library_id)
        compare = missing.compare(archive)
    return {"entries": library_query(db, ctx, lambda scope: compare(scope).listing(),
                                     capability=Capability.ADMIN_LIBRARY)}


# -- the rows ---------------------------------------------------------------------------------

_ENTRY_TABLE: LiteralString = """
CREATE TEMP TABLE _entry (kind text NOT NULL, id text NOT NULL, other text NOT NULL, added boolean NOT NULL,
                          PRIMARY KEY (kind, id)) ON COMMIT DROP
"""
_FILL_ENTRIES: LiteralString = """
INSERT INTO _entry (kind, id, other, added)
SELECT * FROM unnest(%(kinds)s::text[], %(ids)s::text[], %(others)s::text[], %(added)s::boolean[])
"""
# A place that is still on another map has the links of today: of an older link, only a record that comes back too is new there.
_OLDER_LINKS: LiteralString = """
DELETE FROM prks.place_links l
USING prks.picture_regions g, prks.assets a, _entry m
WHERE l.library_id = %(library_id)s AND g.library_id = l.library_id AND g.id = l.region_id
  AND a.library_id = g.library_id AND a.id = g.asset_id AND m.kind = 'work' AND m.id = a.work_id AND m.added
  AND NOT EXISTS (SELECT 1 FROM _entry t WHERE t.added AND t.id = coalesce(l.work_id, l.person_id, l.concept_id, l.project_id))
  AND EXISTS (
    SELECT 1 FROM prks.picture_regions o JOIN prks.assets b ON b.library_id = o.library_id AND b.id = o.asset_id
    WHERE o.library_id = g.library_id AND o.place_id = g.place_id
      AND NOT EXISTS (SELECT 1 FROM _entry n WHERE n.kind = 'work' AND n.id = b.work_id AND n.added))
  AND NOT EXISTS (
    SELECT 1 FROM prks.picture_regions o
    JOIN prks.assets b ON b.library_id = o.library_id AND b.id = o.asset_id
    JOIN prks.place_links k ON k.library_id = o.library_id AND k.region_id = o.id
    WHERE o.library_id = g.library_id AND o.place_id = g.place_id
      AND NOT EXISTS (SELECT 1 FROM _entry n WHERE n.kind = 'work' AND n.id = b.work_id AND n.added)
      AND (k.work_id, k.person_id, k.concept_id, k.project_id)
          IS NOT DISTINCT FROM (l.work_id, l.person_id, l.concept_id, l.project_id))
"""
_KEEPS_STYLE: LiteralString = """
CASE WHEN t.citation_style LIKE 'custom-%%' AND NOT EXISTS (
  SELECT 1 FROM prks.citation_styles c WHERE c.library_id = t.library_id AND c.id = t.citation_style)
THEN '' ELSE t.citation_style END
"""
_KNOWN_ASSET: LiteralString = """
(SELECT a.id FROM {s}.assets a WHERE a.library_id = t.library_id AND a.id = t.derived_from_asset_id AND (
   EXISTS (SELECT 1 FROM _entry e WHERE e.kind = 'work' AND e.id = a.work_id AND e.added)
   OR EXISTS (SELECT 1 FROM prks.assets l WHERE l.library_id = a.library_id AND l.id = a.id)))
"""
_KNOWN_MANIFESTATION: LiteralString = """
(SELECT m.id FROM prks.manifestations m
 WHERE m.library_id = t.library_id AND m.id = t.manifestation_id AND m.work_id = w.other)
"""
_KNOWN_PASSAGE: LiteralString = """
(SELECT q.id FROM prks.passages q
 WHERE q.library_id = %(library_id)s AND q.library_id = t.library_id AND q.id = t.passage_id AND q.work_id = w.other)
"""


@dataclass(frozen=True)
class _Copy:
    """One INSERT from a staged table (``t``): its joins and filter, and the columns it changes."""

    table: str
    source: LiteralString
    changed: Mapping[str, LiteralString]
    # A link another entry took the place of stays away; an entry's own row must go in.
    link: bool = False


def _own(table: str, kind: LiteralString, column: LiteralString = "id",
         changed: Optional[Mapping[str, LiteralString]] = None) -> _Copy:
    return _Copy(table, "JOIN _entry e ON e.kind = '" + kind + "' AND e.added AND e.id = t." + column, changed or {})


_WORK_ASSET: LiteralString = ("JOIN {s}.assets a ON a.library_id = t.library_id AND a.id = t.asset_id "
                              "JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = a.work_id")
_WORK_MANIFESTATION: LiteralString = ("JOIN {s}.manifestations m ON m.library_id = %(library_id)s "
                                      "AND m.library_id = t.library_id AND m.id = t.manifestation_id "
                                      "JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = m.work_id")
_PARENT = "(SELECT p.other FROM _entry p WHERE p.kind = e.kind AND p.id = t.parent_id)"


def _fresh(count: LiteralString) -> LiteralString:
    # Nothing keeps the count these rows had when they were deleted, and a form, a queued change or an open PDF
    # can still name it. Edits count by one, so none has reached the milliseconds of now.
    return "greatest(t." + count + " + 1, floor(extract(epoch FROM now()) * 1000)::bigint)"


def _fresh_pair(count: LiteralString, written: LiteralString) -> Mapping[str, LiteralString]:
    """``count`` and the count the stored PDF holds, which stays equal to it or behind it."""
    return {count: _fresh(count),
            written: "CASE WHEN t." + written + " = t." + count + " THEN " + _fresh(count) + " ELSE t." + written + " END"}


_NEXT_REVISION: Mapping[str, LiteralString] = {"revision": _fresh("revision")}
# The backup's remote images (``t``) that the text or the cover of an added entry shows.
_USED_IMAGE: LiteralString = """
WHERE t.library_id = %(library_id)s AND (
   EXISTS (SELECT 1 FROM {s}.work_notes n
               WHERE n.library_id = t.library_id AND n.work_id = ANY (%(added)s) AND strpos(n.body, t.source_url) > 0)
   OR EXISTS (SELECT 1 FROM {s}.notes n
               WHERE n.library_id = t.library_id AND n.id = ANY (%(added)s) AND strpos(n.body, t.source_url) > 0)
   OR EXISTS (SELECT 1 FROM {s}.assets a
               WHERE a.library_id = t.library_id AND a.work_id = ANY (%(added)s)
                 AND split_part(a.thumb_url, '#', 1) = t.source_url)
   OR EXISTS (SELECT 1 FROM {s}.concepts c
               WHERE c.library_id = t.library_id AND c.id = ANY (%(added)s) AND strpos(c.description, t.source_url) > 0)
   OR EXISTS (SELECT 1 FROM {s}.positions c
               WHERE c.library_id = t.library_id AND c.id = ANY (%(added)s) AND strpos(c.description, t.source_url) > 0)
   OR EXISTS (SELECT 1 FROM {s}.arguments c
               WHERE c.library_id = t.library_id AND c.id = ANY (%(added)s) AND strpos(c.main_text, t.source_url) > 0))
"""

# Parents before children, as the keys that are checked at once need them.
_ROWS: tuple[_Copy, ...] = (
    _own("prks.works", "work", changed={
        "citation_style": _KEEPS_STYLE, "files_changed_at": "clock_timestamp()"}),
    _own("prks.manifestations", "work", "work_id"),
    _own("prks.assets", "work", "work_id", {
        "derived_from_asset_id": _KNOWN_ASSET,
        **_fresh_pair("canonical_annotation_set_revision", "materialized_pdf_annotation_revision")}),
    _own("prks.manifestation_relations", "work", "work_id"),
    _Copy("prks.manifestation_identifiers", _WORK_MANIFESTATION, {}),
    _own("prks.work_notes", "work", "work_id"),
    _Copy("prks.duplicate_decisions", """
        WHERE t.entity_type = 'work' AND EXISTS (
          SELECT 1 FROM _entry e WHERE e.kind = 'work' AND e.added AND e.id IN (t.low_id, t.high_id))
        AND 2 = (SELECT count(*) FROM prks.works w WHERE w.library_id = t.library_id AND w.id IN (t.low_id, t.high_id))
    """, {}, link=True),
    _own("prks.persons", "person"),
    _own("prks.person_aliases", "person", "person_id"),
    _own("prks.person_groups", "person_group", changed={"parent_id": _PARENT}),
    _Copy("prks.person_group_members", """
        JOIN _entry g ON g.kind = 'person_group' AND g.id = t.group_id
        JOIN _entry p ON p.kind = 'person' AND p.id = t.person_id WHERE g.added OR p.added
    """, {"group_id": "g.other", "person_id": "p.other"}, link=True),
    _Copy("prks.roles", """
        JOIN _entry w ON w.kind = 'work' AND w.id = t.work_id
        JOIN _entry p ON p.kind = 'person' AND p.id = t.person_id WHERE (w.added OR p.added)
          AND (t.manifestation_id IS NULL OR EXISTS """ + _KNOWN_MANIFESTATION + ")", {
              "work_id": "w.other", "person_id": "p.other", "manifestation_id": _KNOWN_MANIFESTATION}, link=True),
    _own("prks.tags", "tag"),
    _Copy("prks.tag_aliases", """
        JOIN _entry e ON e.kind = 'tag' AND e.added AND e.id = t.tag_id
        WHERE NOT EXISTS (SELECT 1 FROM prks.tag_keys k WHERE k.library_id = t.library_id AND k.key = t.alias_key)
    """, {}),
    _Copy("prks.tag_keys", """
        JOIN _entry e ON e.kind = 'tag' AND e.added AND e.id = t.tag_id
        WHERE t.alias_id IS NULL OR EXISTS (
          SELECT 1 FROM prks.tag_aliases a WHERE a.library_id = t.library_id AND a.id = t.alias_id)
    """, {}),
    _Copy("prks.work_tags", """
        JOIN _entry w ON w.kind = 'work' AND w.added AND w.id = t.work_id
        JOIN _entry g ON g.kind = 'tag' AND g.id = t.tag_id
    """, {"tag_id": "g.other"}, link=True),
    _own("prks.folders", "folder", changed={"parent_id": _PARENT}),
    _Copy("prks.folder_files", """
        JOIN _entry w ON w.kind = 'work' AND w.id = t.work_id
        JOIN _entry f ON f.kind = 'folder' AND f.id = t.folder_id WHERE w.added OR f.added
    """, {"work_id": "w.other", "folder_id": "f.other"}, link=True),
    _Copy("prks.folder_tags", """
        JOIN _entry f ON f.kind = 'folder' AND f.added AND f.id = t.folder_id
        JOIN _entry g ON g.kind = 'tag' AND g.id = t.tag_id
    """, {"tag_id": "g.other"}, link=True),
    _own("prks.playlists", "playlist"),
    # A file that comes back to a playlist the Library has goes to its end, as one that is added does.
    _Copy("prks.playlist_items", """
        JOIN _entry w ON w.kind = 'work' AND w.id = t.work_id
        JOIN _entry l ON l.kind = 'playlist' AND l.id = t.playlist_id WHERE w.added OR l.added
    """, {"work_id": "w.other", "playlist_id": "l.other", "position": """
        CASE WHEN l.added THEN t.position ELSE
          (SELECT coalesce(max(i.position), -1) FROM prks.playlist_items i
            WHERE i.library_id = t.library_id AND i.playlist_id = l.other)
          + row_number() OVER (PARTITION BY l.other ORDER BY t.position, t.work_id) END
    """}, link=True),
    _own("prks.concepts", "concept"),
    _Copy("prks.concept_aliases", """
        JOIN _entry e ON e.kind = 'concept' AND e.added AND e.id = t.concept_id
        WHERE NOT EXISTS (SELECT 1 FROM prks.concept_keys k WHERE k.library_id = t.library_id AND k.key = t.alias_key)
    """, {}),
    _Copy("prks.concept_keys", """
        JOIN _entry e ON e.kind = 'concept' AND e.added AND e.id = t.concept_id
        WHERE t.alias_key IS NULL OR EXISTS (
          SELECT 1 FROM prks.concept_aliases a
           WHERE a.library_id = t.library_id AND a.concept_id = t.concept_id AND a.alias_key = t.alias_key)
    """, {}),
    _Copy("prks.concept_parents", """
        JOIN _entry c ON c.kind = 'concept' AND c.added AND c.id = t.child_concept_id
        JOIN _entry p ON p.kind = 'concept' AND p.id = t.parent_concept_id
    """, {"parent_concept_id": "p.other"}, link=True),
    _own("prks.positions", "position"),
    _own("prks.arguments", "argument"),
    _Copy("prks.argument_target_positions", """
        JOIN _entry a ON a.kind = 'argument' AND a.added AND a.id = t.argument_id
        JOIN _entry p ON p.kind = 'position' AND p.id = t.position_id
    """, {"position_id": "p.other"}, link=True),
    _Copy("prks.argument_target_arguments", """
        JOIN _entry a ON a.kind = 'argument' AND a.added AND a.id = t.argument_id
        JOIN _entry p ON p.kind = 'argument' AND p.id = t.target_argument_id
    """, {"target_argument_id": "p.other"}, link=True),
    _own("prks.annotations", "work", "work_id"),
    _Copy("prks.asset_page_labels", _WORK_ASSET, _fresh_pair("revision", "materialized_revision")),
    _Copy("prks.more_files", _WORK_ASSET, {}),
    _Copy("prks.reading_places", _WORK_ASSET, {}),
    _Copy("prks.recordings", _WORK_ASSET, {"changed_at": "clock_timestamp()"}),
    _Copy("prks.time_marks", _WORK_ASSET, _NEXT_REVISION),
    _Copy("prks.transcripts", _WORK_ASSET, _NEXT_REVISION),
    _Copy("prks.picture_pages", _WORK_ASSET, {"updated_at": "clock_timestamp()"}),
    _Copy("prks.iiif_sources", _WORK_MANIFESTATION, {}),
    _Copy("prks.iiif_pages", _WORK_ASSET, {}),
    _Copy("prks.picture_tours", _WORK_MANIFESTATION, _NEXT_REVISION),
    _Copy("prks.picture_regions", _WORK_ASSET, _NEXT_REVISION),
    _Copy("prks.picture_texts", _WORK_ASSET, _NEXT_REVISION),
    _own("prks.research_projects", "project", changed=_NEXT_REVISION),
    _own("prks.research_questions", "project", "project_id", _NEXT_REVISION),
    _Copy("prks.place_links", """
        JOIN {s}.picture_regions sr ON sr.library_id = t.library_id AND sr.id = t.region_id
        JOIN {s}.assets a ON a.library_id = sr.library_id AND a.id = sr.asset_id
        JOIN _entry m ON m.kind = 'work' AND m.id = a.work_id
        LEFT JOIN _entry w ON w.kind = 'work' AND w.id = t.work_id
        LEFT JOIN _entry p ON p.kind = 'person' AND p.id = t.person_id
        LEFT JOIN _entry c ON c.kind = 'concept' AND c.id = t.concept_id
        LEFT JOIN _entry r ON r.kind = 'project' AND r.id = t.project_id
        WHERE (m.added OR w.added OR p.added OR c.added OR r.added)
          AND num_nonnulls(w.other, p.other, c.other, r.other) = 1
          AND EXISTS (SELECT 1 FROM prks.picture_regions q
                       WHERE q.library_id = t.library_id AND q.id = t.region_id AND q.place_id IS NOT NULL)
    """, {"work_id": "w.other", "person_id": "p.other", "concept_id": "c.other", "project_id": "r.other"}, link=True),
    _own("prks.passages", "work", "work_id", _NEXT_REVISION),
    _Copy("prks.argument_sources", """
        JOIN _entry a ON a.kind = 'argument' AND a.id = t.argument_id
        JOIN _entry w ON w.kind = 'work' AND w.id = t.work_id WHERE (a.added OR w.added)
          AND (t.manifestation_id IS NULL OR EXISTS """ + _KNOWN_MANIFESTATION + ")", {
              "argument_id": "a.other", "work_id": "w.other", "manifestation_id": _KNOWN_MANIFESTATION,
              "passage_id": _KNOWN_PASSAGE, "order_index": """
        CASE WHEN a.added THEN t.order_index ELSE
          (SELECT coalesce(max(o.order_index), -1) FROM prks.argument_sources o
            WHERE o.library_id = t.library_id AND o.argument_id = a.other)
          + row_number() OVER (PARTITION BY a.other ORDER BY t.order_index) END
    """}, link=True),
    _own("prks.notes", "note"),
    _Copy("prks.research_project_links", """
        JOIN _entry r ON r.kind = 'project' AND r.id = t.project_id
        LEFT JOIN _entry w ON w.kind = 'work' AND w.id = t.work_id
        LEFT JOIN _entry p ON p.kind = 'person' AND p.id = t.person_id
        LEFT JOIN _entry c ON c.kind = 'concept' AND c.id = t.concept_id
        LEFT JOIN _entry o ON o.kind = 'position' AND o.id = t.position_id
        LEFT JOIN _entry a ON a.kind = 'argument' AND a.id = t.argument_id
        LEFT JOIN _entry n ON n.kind = 'note' AND n.id = t.note_id
        LEFT JOIN {s}.passages sp ON sp.library_id = t.library_id AND sp.id = t.passage_id
        LEFT JOIN _entry pw ON pw.kind = 'work' AND pw.id = sp.work_id
        LEFT JOIN {s}.research_questions sq ON sq.library_id = t.library_id AND sq.id = t.linked_question_id
        LEFT JOIN _entry qr ON qr.kind = 'project' AND qr.id = sq.project_id
        WHERE (r.added OR w.added OR p.added OR c.added OR o.added OR a.added OR n.added OR pw.added OR qr.added)
          AND num_nonnulls(w.other, p.other, c.other, o.other, a.other, n.other, t.passage_id,
                           t.linked_question_id) = 1
          AND (t.question_id IS NULL OR EXISTS (
            SELECT 1 FROM prks.research_questions q
             WHERE q.library_id = t.library_id AND q.project_id = t.project_id AND q.id = t.question_id))
          AND (t.linked_question_id IS NULL OR EXISTS (
            SELECT 1 FROM prks.research_questions q WHERE q.library_id = t.library_id AND q.id = t.linked_question_id))
          AND (t.passage_id IS NULL OR EXISTS (
            SELECT 1 FROM prks.passages q WHERE q.library_id = t.library_id AND q.id = t.passage_id))
    """, {"work_id": "w.other", "person_id": "p.other", "concept_id": "c.other", "position_id": "o.other",
          "argument_id": "a.other", "note_id": "n.other", **_NEXT_REVISION}, link=True),
    _Copy("prks.remote_images", _USED_IMAGE, {}, link=True),
)

_WORKS_ARE_BACK: LiteralString = """
DELETE FROM prks.sync_work_lifecycle
WHERE library_id = %(library_id)s AND work_id IN (SELECT id FROM _entry WHERE kind = 'work' AND added)
"""
_PERSONS_ARE_BACK: LiteralString = """
DELETE FROM prks.person_merges
WHERE library_id = %(library_id)s AND person_id IN (SELECT id FROM _entry WHERE kind = 'person' AND added)
"""
_TAGS_ARE_BACK: LiteralString = """
INSERT INTO prks.sync_tag_lifecycle (library_id, tag_id, state)
SELECT %(library_id)s, id, 'active' FROM _entry WHERE kind = 'tag' AND added
ON CONFLICT (tag_id) DO UPDATE SET state = 'active', target_tag_id = NULL, changed_at = now()
"""
# The regions of the Library's own maps whose links changed, or whose place is on a map that came back.
_CHANGED_PLACES: LiteralString = """
SELECT r.id FROM prks.picture_regions r
  JOIN prks.assets a ON a.library_id = r.library_id AND a.id = r.asset_id
 WHERE r.library_id = %(library_id)s AND r.place_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM _entry m WHERE m.kind = 'work' AND m.added AND m.id = a.work_id)
   AND (r.id = ANY (%(levelled)s)
     OR EXISTS (SELECT 1 FROM prks.place_links l
                  JOIN _entry e ON e.added AND e.id = coalesce(l.work_id, l.person_id, l.concept_id, l.project_id)
                 WHERE l.library_id = r.library_id AND l.region_id = r.id)
     OR EXISTS (SELECT 1 FROM prks.picture_regions o
                  JOIN prks.assets b ON b.library_id = o.library_id AND b.id = o.asset_id
                  JOIN _entry m ON m.kind = 'work' AND m.added AND m.id = b.work_id
                 WHERE o.library_id = r.library_id AND o.place_id = r.place_id))
"""
_RAISE_REVISIONS: LiteralString = """
WITH named AS (
  SELECT array_agg(id) AS ids FROM (
    SELECT id FROM _entry WHERE added
    UNION ALL SELECT a.id FROM {s}.assets a JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = a.work_id
     WHERE a.library_id = %(library_id)s
    UNION ALL SELECT m.id FROM {s}.manifestations m JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = m.work_id
     WHERE m.library_id = %(library_id)s) i
), both_sides AS (
  SELECT scope_type, scope_id, revision FROM prks.entity_revisions WHERE library_id = %(library_id)s
  UNION ALL SELECT scope_type, scope_id, revision FROM {s}.entity_revisions WHERE library_id = %(library_id)s
)
INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision)
SELECT %(library_id)s, b.scope_type, b.scope_id, max(b.revision) + 1 FROM both_sides b, named
WHERE b.scope_id = ANY (named.ids)
   OR CASE WHEN left(b.scope_id, 1) = '[' THEN b.scope_id::jsonb ?| named.ids ELSE false END
GROUP BY b.scope_type, b.scope_id
ON CONFLICT (library_id, scope_type, scope_id) DO UPDATE SET revision = EXCLUDED.revision, updated_at = now()
"""
# The scopes of the Library's own entries that got a link back, which their ids alone do not name.
_CHANGED_LISTS: LiteralString = """
SELECT %(folder)s AS scope_type, f.work_id AS scope_id FROM prks.folder_files f
  JOIN _entry e ON e.kind = 'folder' AND e.added AND e.id = f.folder_id
 WHERE f.library_id = %(library_id)s
UNION SELECT %(playlist)s, i.work_id FROM prks.playlist_items i
  JOIN _entry e ON e.kind = 'playlist' AND e.added AND e.id = i.playlist_id
 WHERE i.library_id = %(library_id)s
UNION SELECT %(order)s, i.playlist_id FROM prks.playlist_items i
  JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = i.work_id
 WHERE i.library_id = %(library_id)s
UNION SELECT %(sources)s, o.argument_id FROM prks.argument_sources o
  JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = o.work_id
 WHERE o.library_id = %(library_id)s
"""
# The links of the added entries. One that goes to another entry than in the backup has a scope neither side counted.
_LINKS: LiteralString = """
SELECT 'role' AS link, r.work_id AS owner, r.person_id AS member, r.role_type, r.manifestation_id FROM prks.roles r
 WHERE r.library_id = %(library_id)s AND EXISTS (SELECT 1 FROM _entry e WHERE e.added
   AND (e.kind = 'work' AND e.id = r.work_id OR e.kind = 'person' AND e.id = r.person_id))
UNION ALL SELECT 'group', m.group_id, m.person_id, NULL, NULL FROM prks.person_group_members m
 WHERE m.library_id = %(library_id)s AND EXISTS (SELECT 1 FROM _entry e WHERE e.added
   AND (e.kind = 'person_group' AND e.id = m.group_id OR e.kind = 'person' AND e.id = m.person_id))
UNION ALL SELECT 'work_tag', t.work_id, t.tag_id, NULL, NULL FROM prks.work_tags t
  JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = t.work_id WHERE t.library_id = %(library_id)s
UNION ALL SELECT 'folder_tag', t.folder_id, t.tag_id, NULL, NULL FROM prks.folder_tags t
  JOIN _entry e ON e.kind = 'folder' AND e.added AND e.id = t.folder_id WHERE t.library_id = %(library_id)s
"""
_SEARCH_ROWS: LiteralString = """
SELECT id AS work_id FROM _entry WHERE kind = 'work' AND added
UNION SELECT r.work_id FROM prks.roles r JOIN _entry e ON e.kind = 'person' AND e.added AND e.id = r.person_id
 WHERE r.library_id = %(library_id)s
UNION SELECT f.work_id FROM prks.folder_files f JOIN _entry e ON e.kind = 'folder' AND e.added AND e.id = f.folder_id
 WHERE f.library_id = %(library_id)s
"""
_ADDED_ASSETS: LiteralString = """
SELECT a.id, a.kind, a.content_sha256, coalesce(l.revision > l.materialized_revision, false) AS labels_wait
FROM prks.assets a JOIN _entry e ON e.kind = 'work' AND e.added AND e.id = a.work_id
LEFT JOIN prks.asset_page_labels l ON l.library_id = a.library_id AND l.asset_id = a.id
WHERE a.library_id = %(library_id)s
"""
_OBJECTS: LiteralString = """
SELECT 'asset-objects' AS namespace, k.name FROM {s}.assets a
  CROSS JOIN LATERAL (VALUES (a.storage_locator), (a.source_locator)) AS k (name)
 WHERE a.library_id = %(library_id)s AND a.work_id = ANY (%(works)s) AND k.name IS NOT NULL
UNION SELECT 'portraits', portrait_locator FROM {s}.persons
 WHERE library_id = %(library_id)s AND id = ANY (%(persons)s) AND portrait_locator IS NOT NULL
UNION SELECT 'remote-images', t.locator FROM {s}.remote_images t
""" + _USED_IMAGE
_LIVE_RUN: LiteralString = """
SELECT 1 FROM prks.restore_runs
WHERE library_id = %(library_id)s AND id = %(run)s AND state = 'running' AND locked_until > now() FOR UPDATE
"""
_COMMIT_RUN: LiteralString = """
UPDATE prks.restore_runs SET state = 'committed', phase = 'commit', finished_at = now()
WHERE library_id = %(library_id)s AND id = %(run)s
"""
_FORGET_STAGED: LiteralString = "DELETE FROM prks.restore_run_objects WHERE run_id = %(run)s"


def _link_scope(row: Mapping[str, Any]) -> tuple[str, str]:
    link, owner, member = str(row["link"]), str(row["owner"]), str(row["member"])
    if link == "role":
        return roles.Role(owner, member, str(row["role_type"]), row["manifestation_id"]).revision_scope()
    if link == "group":
        return group_rules.MEMBER_SCOPE_TYPE, group_rules.member_scope_key(owner, member)
    kind = links.WORK if link == "work_tag" else links.FOLDER
    return kind.scope_type, kind.scope_id(owner, member)


class _Rows:
    """Adds a plan's rows from the staged tables, inside one Library command."""

    def __init__(self, scope: LibraryScope, schema: str, columns: Mapping[str, Sequence[str]]) -> None:
        self._scope = scope
        self._schema = sql.Identifier(schema)
        self._columns = columns

    def execute(self, query: sql.Composable, params: Optional[Mapping[str, Any]] = None) -> psycopg.Cursor[Any]:
        # The schema's name is the only part that is not written here.
        text = cast(LiteralString, query.as_string())
        return self._scope.execute(text, params)

    def copy(self, rows: _Copy, added: Sequence[str]) -> None:
        live_schema, name = tables.split_name(rows.table)
        values = [sql.SQL(rows.changed[column]).format(s=self._schema) if column in rows.changed
                  else sql.SQL("t.{}").format(sql.Identifier(column)) for column in self._columns[rows.table]]
        self.execute(sql.SQL("INSERT INTO {live} ({columns}) SELECT {values} "
                             "FROM (SELECT * FROM {s}.{staged} WHERE library_id = %(library_id)s) t {source} {conflict}")
                     .format(live=sql.Identifier(live_schema, name), staged=sql.Identifier(name), s=self._schema,
                             columns=sql.SQL(", ").join(sql.Identifier(c) for c in self._columns[rows.table]),
                             values=sql.SQL(", ").join(values), source=sql.SQL(rows.source).format(s=self._schema),
                             conflict=sql.SQL("ON CONFLICT DO NOTHING" if rows.link else "")), {"added": added})

    def add(self, plan: missing.Plan) -> None:
        entries = [(kind, entity_id, entity_id, True) for kind, ids in plan.added.items() for entity_id in ids]
        entries += [(kind, entity_id, other, False) for (kind, entity_id), other in plan.stands_for.items()]
        kinds, ids, others, added = zip(*entries)
        self._scope.execute_unscoped(_ENTRY_TABLE)
        self._scope.execute_unscoped(_FILL_ENTRIES, {
            "kinds": list(kinds), "ids": list(ids), "others": list(others), "added": list(added)})
        if plan.added[missing.CONCEPT]:
            concepts.lock_keys(self._scope)
        self._scope.execute(_WORKS_ARE_BACK)
        self._scope.execute(_PERSONS_ARE_BACK)
        self._scope.execute(_TAGS_ARE_BACK)
        for rows in _ROWS:
            self.copy(rows, _ids(plan))
        self._scope.execute(_OLDER_LINKS)
        levelled = list(map_places.level_links(self._scope))
        map_places.renew(self._scope, [str(row["id"]) for row in self._scope.execute(_CHANGED_PLACES, {"levelled": levelled})])
        self.execute(sql.SQL(_RAISE_REVISIONS).format(s=self._schema))
        lists = self._scope.execute(_CHANGED_LISTS, {
            "folder": folder_rules.WORK_SCOPE_TYPE, "playlist": playlist_rules.WORK_SCOPE_TYPE,
            "order": playlist_rules.ORDER_SCOPE_TYPE, "sources": argument_rules.SOURCES_SCOPE_TYPE}).fetchall()
        changed = [(str(row["scope_type"]), str(row["scope_id"])) for row in lists]
        changed += [_link_scope(row) for row in self._scope.execute(_LINKS).fetchall()]
        revisions.lock_many(self._scope, changed)
        revisions.advance_many(self._scope, changed)

    def derive(self, plan: missing.Plan) -> None:
        """Search rows and notes now; the links of Research Notes, the text of files, text of highlights and page labels by their jobs."""
        search_refresh.refresh_work_search(
            self._scope, [str(row["work_id"]) for row in self._scope.execute(_SEARCH_ROWS).fetchall()])
        for work_id in sorted(plan.added[missing.WORK]):
            reindex.enqueue(self._scope, work_id)
        index.refresh(self._scope, sorted(plan.added[missing.NOTE]))
        concepts.reindex_notes_naming_returned(self._scope, sorted(plan.added[missing.CONCEPT]))
        added = self._scope.execute(_ADDED_ASSETS).fetchall()
        search_words.refresh(self._scope, [str(asset["id"]) for asset in added])
        for asset in added:
            if asset["kind"] in ("managed_file", "book_file", "text_file"):
                search_text.content_changed(self._scope, str(asset["id"]), asset["content_sha256"])
                if asset["kind"] == "managed_file":
                    marked_text.queue_unread(self._scope, str(asset["id"]))
            elif asset["kind"] in ("media_file", "video_file", "picture_file", "iiif_picture"):
                search_text.written_text_changed(self._scope, str(asset["id"]))
            if asset["labels_wait"]:
                page_labels.enqueue(self._scope, str(asset["id"]))


def _ids(plan: missing.Plan) -> list[str]:
    return sorted(entity_id for ids in plan.added.values() for entity_id in ids)


def _objects(conn: psycopg.Connection[Any], schema: str, library_id: str, plan: missing.Plan) -> set[StorageKey]:
    query = sql.SQL(_OBJECTS).format(s=sql.Identifier(schema))
    found = conn.execute(query, {"library_id": library_id, "added": _ids(plan),
                                 "works": sorted(plan.added[missing.WORK]),
                                 "persons": sorted(plan.added[missing.PERSON])}).fetchall()
    return {StorageKey(namespace, name) for namespace, name in found}


# -- the run ----------------------------------------------------------------------------------


def bring_back(db: Database, ctx: RequestContext, storage: StorageBackend, path: str,
               chosen: Iterable[missing.Key], *, staging_dir: str,
               lease_seconds: int = restore.DEFAULT_LEASE_SECONDS) -> BroughtBack:
    """Add the ``chosen`` missing entries of the staged upload at ``path``, and what they need.

    All of them, or nothing. Raises :class:`RestoreFailed` with a stable
    reason, or :class:`AccessRefused`.
    """
    chosen = list(chosen)
    library_id, user_id, conninfo = ctx.library_id, ctx.user_id, db.config.conninfo
    assert library_id is not None and user_id is not None  # the route authorized an owner
    with maintenance_connection(conninfo, actor=user_id, library_id=library_id) as conn, \
            restore.lease_connection(conninfo, user_id, library_id) as side:
        run_id = restore.start_run(conn, library_id, user_id, lease_seconds, ctx.epoch,
                                   ctx.session_id if ctx.step_up else None)
        lease = restore.Lease(side, run_id, lease_seconds)
        try:
            with open_archive(path, staging_dir=None, renew=lease.tick, hash_members=False) as archive:
                check_schema(conn, archive)
                _same_library(archive, library_id)
                compare = missing.compare(archive)
                lease.enter(restore.PHASE_STAGE)
                schema = stage(conn, archive, run_id=run_id, target_library_id=library_id,
                               owner_user_id=user_id, renew=lease.tick).schema
                plan = library_query(db, ctx, lambda scope: compare(scope).plan(chosen),
                                     capability=Capability.ADMIN_LIBRARY)
                objects = _objects(conn, schema, library_id, plan)
                if objects:
                    require_space(staging_dir, sum(archive.objects[key].size for key in objects if key in archive.objects))
                placed = stage_objects(conn, archive, run_id, library_id, storage, lease.tick, objects)
                absent = {key: archive.left_out[key] for key in placed.absent}
                columns = {table: [column.name for column in tables.exported_columns(conn, table)]
                           for table in tables.BACKUP_CONTENT_TABLES}
            lease.enter(restore.PHASE_COMMIT)

            def add(scope: LibraryScope, absent: dict[StorageKey, LeftOut]) -> BroughtBack:
                if scope.execute(_LIVE_RUN, {"run": run_id}).fetchone() is None:
                    raise RestoreFailed("lease_lost", "The restore run lost its lease.")
                # What was staged is what comes back: another plan needs other objects.
                if compare(scope).plan(chosen) != plan:
                    raise RestoreFailed(*_CHANGED)
                rows = _Rows(scope, schema, columns)
                rows.add(plan)
                still_absent(scope.execute_unscoped, storage, absent)
                left_out.add(scope.execute_unscoped, library_id, absent)
                rows.derive(plan)
                scope.execute_unscoped(_FORGET_STAGED, {"run": run_id})
                scope.execute(_COMMIT_RUN, {"run": run_id})
                return BroughtBack({kind: len(ids) for kind, ids in plan.added.items() if ids})

            brought = with_absent(storage, absent, lease.tick, lambda files: library_command(
                db, ctx, Capability.ADMIN_LIBRARY, lambda scope: add(scope, files), isolation=Isolation.SERIALIZABLE))
        except BaseException as exc:
            restore.abort_run(conn, library_id, run_id, exc, user_id)
            if isinstance(exc, missing.NotMissing):
                raise RestoreFailed(*_CHANGED) from None
            if isinstance(exc, (RestoreFailed, AccessRefused, KeyboardInterrupt, SystemExit)):
                raise
            raise RestoreFailed(*restore.failure(exc)) from exc
        restore.release_run(conn, run_id, user_id, library_id)
        return brought


__all__ = ["BroughtBack", "bring_back", "contents"]
