"""The Work merge on PostgreSQL (L-W-2 #631, #1596).

``MERGE_WORKS(source → target)`` (``docs/work-identity-model.md`` §10.4)
moves everything the source owns to the target and retires the source's id.
The preview and the merge are one function each, both in the merge's own
SERIALIZABLE transaction:

- :func:`prepare` validates the pair, locks both Works, and reads every
  affected row and revision scope into a :class:`MergePlan`. It writes
  nothing. :func:`describe` is the plan as the user reads it, with its
  :func:`token`.
- :func:`merge` prepares the plan again, refuses it when it is blocked or
  is not the plan the user confirmed (the token differs), applies the
  user's choices (``lifecycle_rules.MERGE_CHOICES``), and writes §10.4 steps 1-6 (:func:`_write`).

What it is built on:

- :data:`RELATIONSHIPS`: every table that holds a row of a Work, a
  Manifestation or an Asset, what a merge does with it, and whether deleting
  the source would cascade it away (so the merge must move it first) or
  refuse. A schema test compares it with the live foreign keys, so a lane
  that adds such a table fails until it says what a merge does with it.
- :data:`UNKEYED`: the tables that name a Work by id without a foreign key,
  so no schema test can find them, and what a merge does with each.
- :data:`DEFERRED`: the tables the merge must handle that do not exist on
  PostgreSQL yet, with the slice that brings each. The same test fails when
  one appears. A plan that would need one is :attr:`MergePlan.blocked` and
  refused ``MERGE_BLOCKED``.
- :data:`PEER_WRITERS`: the operations that add rows to a peer table the
  merge reads as a set (``docs/postgresql-architecture.md`` §7.1). Each must
  run SERIALIZABLE, or a row could join the source after ``prepare`` read it
  and be lost when the source is deleted (``work_tags`` and Work-scoped
  ``roles`` cascade).

**Roles.** ``source`` is merged away: its id gets ``sync_work_lifecycle(merged,
target)`` (:func:`backend.domain.works.lifecycle.mark_merged`), every pending
operation naming it is refused ``WORK_MERGED`` (the sync gate,
:func:`~backend.domain.works.lifecycle.guard`), and its revision scopes are
tombstoned. ``target`` survives with its id, its primary and citation
Manifestations, and its revisions, which advance for what the merge changes.
Reads of the source's id follow the redirect (``work_commands.detail``,
``wiki_links``); writes never do.

**Transaction.** :func:`prepare` refuses to run outside SERIALIZABLE. It locks
both Works ``FOR UPDATE`` in id order (``COLLATE "C"``), the first rows it
takes, so two merges of overlapping Works queue rather than deadlock, and
every writer of either Work, which holds the Work row (``FOR KEY SHARE`` at
least, which every foreign-key insert takes), conflicts with it: it finished
before (and this transaction fails ``40001`` and is retried by
``library_command``) or waits for the merge. A peer row that joins without
touching the Work row is caught by SSI, because every peer writer is
SERIALIZABLE (:data:`PEER_WRITERS`).

**Credits.** A credit collision (§10.4 step 4) needs
``manifestation_credit_overrides`` (#60 Slice K), so a plan that has one is
:attr:`MergePlan.blocked`.
"""

from __future__ import annotations

import enum
import hashlib
import json
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.processing import imports
from backend.domain.works import commands, lifecycle, lifecycle_rules, map_places, metadata_rules, revisions
from backend.domain.works import facts as work_facts

if TYPE_CHECKING:
    from backend.domain.projects.links import SourceLink


class Disposition(enum.Enum):
    """What a merge does with a row of the source."""

    MOVED = "re-pointed to the target by the merge (UPDATE … SET work_id)"
    FOLLOWS = "follows its Manifestation or Asset by ON UPDATE CASCADE"
    UNION = "unioned into the target; identical rows collapse"
    TARGET_WINS = "the target's is kept unless the user picks the source's"
    USER_CHOICE = "the user chooses: keep the target's, the source's, or both with a separator"
    RELEASED = "the source's pointer is released before its Manifestations move; the target's stays"


class OnSourceDelete(enum.Enum):
    """What deleting the source Work (or a Manifestation) does to a row left behind."""

    CASCADE = "deleted with it: the merge must move the row first or lose it"
    REFUSED = "the delete fails: a forgotten row aborts the merge"
    NOT_REACHED = "not reached: the row's parent is moved, never deleted"
    SET_NULL = "kept with its reference cleared: the merge must move the row first or lose the link"


@dataclass(frozen=True)
class Relationship:
    table: str
    constraint: str
    references: str  # the referenced table in prks: works, manifestations or assets
    disposition: Disposition
    on_source_delete: OnSourceDelete
    owner: str
    peer: bool  # read as a set by the merge (§7.1 peer table)


RELATIONSHIPS: tuple[Relationship, ...] = (
    Relationship("works", "works_primary_manifestation_fkey", "manifestations", Disposition.RELEASED,
                 OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("works", "works_citation_manifestation_fkey", "manifestations", Disposition.RELEASED,
                 OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("manifestations", "manifestations_work_fkey", "works", Disposition.MOVED,
                 OnSourceDelete.REFUSED, "L-W-1", peer=True),
    Relationship("manifestations", "manifestations_primary_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("assets", "assets_manifestation_fkey", "manifestations", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "L-W-1 (catalogue), L-A-1 (objects)", peer=False),
    Relationship("assets", "assets_derived_from_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("assets", "assets_supersedes_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("manifestation_relations", "manifestation_relations_from_fkey", "manifestations",
                 Disposition.FOLLOWS, OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("manifestation_relations", "manifestation_relations_to_fkey", "manifestations",
                 Disposition.FOLLOWS, OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("manifestation_identifiers", "manifestation_identifiers_manifestation_fkey",
                 "manifestations", Disposition.FOLLOWS, OnSourceDelete.NOT_REACHED, "L-W-1", peer=False),
    Relationship("work_notes", "work_notes_work_fkey", "works", Disposition.USER_CHOICE,
                 OnSourceDelete.REFUSED, "L-W-1", peer=True),
    Relationship("roles", "roles_work_fkey", "works", Disposition.UNION,
                 OnSourceDelete.CASCADE, "L-P-1", peer=True),
    Relationship("roles", "roles_manifestation_fkey", "manifestations", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "L-P-1", peer=True),
    Relationship("work_tags", "work_tags_work_fkey", "works", Disposition.UNION,
                 OnSourceDelete.CASCADE, "L-O-1", peer=True),
    Relationship("folder_files", "folder_files_work_fkey", "works", Disposition.TARGET_WINS,
                 OnSourceDelete.REFUSED, "L-O-1", peer=True),
    Relationship("playlist_items", "playlist_items_work_fkey", "works", Disposition.TARGET_WINS,
                 OnSourceDelete.REFUSED, "L-O-1", peer=True),
    # Work-level citations are re-pointed; only exactly identical ones collapse, and
    # every changed Argument's argument-sources revision advances (#60 §8.5).
    Relationship("argument_sources", "argument_sources_work_fkey", "works", Disposition.UNION,
                 OnSourceDelete.REFUSED, "L-R-1", peer=True),
    Relationship("argument_sources", "argument_sources_manifestation_fkey", "manifestations",
                 Disposition.FOLLOWS, OnSourceDelete.NOT_REACHED, "L-R-1", peer=True),
    # Nothing to do: an annotation, and its asset-annotation scope, follow the Asset.
    Relationship("annotations", "annotations_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "L-A-1", peer=False),
    # Nothing to do: page labels belong to the file and follow the Asset.
    Relationship("asset_page_labels", "asset_page_labels_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#446", peer=False),
    # Nothing to do: the name of a further file follows it.
    Relationship("more_files", "more_files_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2376", peer=False),
    # Nothing to do: a reading place names a page of one file and follows the Asset.
    Relationship("reading_places", "reading_places_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#730", peer=False),
    # Nothing to do: the length, the sound shape, the marks and the transcripts belong to one file and follow the Asset.
    Relationship("recordings", "recordings_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2370", peer=False),
    Relationship("time_marks", "time_marks_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2370", peer=False),
    Relationship("transcripts", "transcripts_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2370", peer=False),
    # Nothing to do: a page follows its picture, and its place counts among the pictures of its Manifestation.
    Relationship("picture_pages", "picture_pages_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2371", peer=False),
    # Nothing to do: what is marked and written on a picture follows it.
    Relationship("picture_regions", "picture_regions_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2371", peer=False),
    # Nothing to do: where a source of pictures came from, and its tours, follow its Manifestation.
    Relationship("iiif_sources", "iiif_sources_manifestation_fkey", "manifestations", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2373", peer=False),
    Relationship("iiif_pages", "iiif_pages_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2373", peer=False),
    Relationship("picture_tours", "picture_tours_manifestation_fkey", "manifestations", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2373", peer=False),
    # Equal links collapse into the target's.
    Relationship("place_links", "place_links_work_fkey", "works", Disposition.UNION,
                 OnSourceDelete.CASCADE, "#2372", peer=True),
    Relationship("picture_texts", "picture_texts_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#2371", peer=False),
    # Nothing to do: a Passage quotes one file and follows the Asset.
    Relationship("passages", "passages_asset_fkey", "assets", Disposition.FOLLOWS,
                 OnSourceDelete.NOT_REACHED, "#50", peer=False),
    # An import's provenance: the Work a Processing item became (§11.5).
    Relationship("processing_items", "processing_items_imported_work_fkey", "works", Disposition.MOVED,
                 OnSourceDelete.SET_NULL, "L-PR-1", peer=True),
    # Equal links collapse into the target's, keeping both notes.
    Relationship("research_project_links", "research_project_links_work_fkey", "works", Disposition.UNION,
                 OnSourceDelete.CASCADE, "#315", peer=True),
)


@dataclass(frozen=True)
class Deferred:
    table: str
    owner: str
    what_the_merge_does: str


DEFERRED: tuple[Deferred, ...] = (
    Deferred("manifestation_credit_overrides", "#60 Slice K (after 0.8)",
             "freezes the source's spelling of a colliding Work-scoped credit on each moved Version "
             "(§10.4 step 4)"),
)

@dataclass(frozen=True)
class Unkeyed:
    table: str
    columns: str
    owner: str
    what_the_merge_does: str


UNKEYED: tuple[Unkeyed, ...] = (
    Unkeyed("duplicate_decisions", "low_id, high_id (entity_type 'work')", "Works (#60)",
            "revisits every declined pair naming the source, which is merged away (§10.5); "
            "Manifestation and Asset ids survive a Work merge, so only Work pairs are read"),
)

# Operations that add rows to a peer table of the Work merge, or move a row
# onto a Work (§7.1). Each must be SERIALIZABLE.
PEER_WRITERS: frozenset[str] = frozenset({
    "CREATE_WORK",              # manifestations, work_notes
    "SET_WORK_RESEARCH_NOTE",   # work_notes
    "SET_WORK_PRIVATE_NOTE",    # work_notes
    "ADD_WORK_TAG",             # work_tags
    "MERGE_TAG",                # work_tags
    "SET_WORK_FOLDER",          # folder_files
    "SET_WORK_PLAYLIST",        # playlist_items
    "ADD_WORK_PERSON_ROLE",     # roles
    "CREATE_ARGUMENT",          # argument_sources
    "SET_ARGUMENT_SOURCES",     # argument_sources
    "MERGE_WORKS",              # every peer table, onto the target
})
# A Processing import (processing_items.imported_work_id) and a Research
# Project link add are no sync operations, and no link of a place on a map is; their transactions are
# SERIALIZABLE (``processing.commands``, ``projects.commands.add_link``, ``map_places``).


class MergeRefused(Exception):
    """The terminal refusal of a merge request: ``status`` and ``result``, as a family returns them."""

    def __init__(self, status: int, result: dict[str, Any]) -> None:
        super().__init__(result["code"])
        self.status = status
        self.result = result


@dataclass(frozen=True)
class Side:
    """One value of each Work, when the two differ."""

    source: Any
    target: Any

    @property
    def differs(self) -> bool:
        return self.source != self.target


@dataclass(frozen=True)
class RoleCollision:
    person_id: str
    role_type: str
    source_credit: Optional[str]
    target_credit: Optional[str]


# One citation, as (work, Version or None, pages, Passage or None).
Cited = tuple[str, Optional[str], str, Optional[str]]


def _repoint(argument_id: str, before: list[Cited], source_id: str, target_id: str,
             collapsed: list[tuple[str, str]]) -> tuple[int, ...]:
    """The positions that stay once the source's rows are the target's: a Work-level row equal to an earlier one collapses."""
    after: list[Cited] = []
    kept: list[int] = []
    for position, (work_id, manifestation_id, pages, passage_id) in enumerate(before):
        row = (target_id if work_id == source_id else work_id, manifestation_id, pages, passage_id)
        if manifestation_id is None and row in after:
            collapsed.append((argument_id, pages))
            continue
        after.append(row)
        kept.append(position)
    return tuple(kept)


@dataclass(frozen=True)
class MergePlan:
    """Everything a merge of ``source_id`` into ``target_id`` would change, read in one snapshot."""

    source_id: str
    target_id: str
    # Moved to the target (§10.4 step 3), with their Assets and Manifestation-scoped roles.
    manifestation_ids: tuple[str, ...]
    # (Manifestation, field, source value, target value): inherited values that
    # change with the move, written as overrides unless the user lets the
    # Version inherit the target's (:func:`version_choice`).
    frozen: tuple[tuple[str, str, str, str], ...]
    # (Manifestation, field, target value): the source's value is empty, so the
    # Version will show the target's.
    shows_target: tuple[tuple[str, str, str], ...]
    asset_count: int
    manifestation_role_count: int
    tags_added: tuple[str, ...]
    tags_collapsed: tuple[str, ...]
    roles_moved: tuple[tuple[str, str], ...]       # (person, role_type)
    roles_collapsed: tuple[tuple[str, str], ...]
    role_collisions: tuple[RoleCollision, ...]
    # Arguments citing the source (any Version): each list changes, so each
    # argument-sources revision advances.
    citing_arguments: tuple[str, ...]
    # (argument, pages): Work-level citations of the source that become equal
    # to an earlier one, which collapse.
    citations_collapsed: tuple[tuple[str, str], ...]
    # (argument, its list now, the positions that stay): each citing
    # Argument's whole ordered list.
    citation_lists: tuple[tuple[str, tuple[Cited, ...], tuple[int, ...]], ...]
    folder: Side
    playlist: Side
    notes: dict[str, Side]                          # "research" / "private" -> bodies ("" when absent)
    status: Side
    # Work-owned free text (§5), and BibTeX's author when no Author is linked
    # (citation.py), so it never disappears with the source: the source's
    # value is kept when the target has none ("" when absent).
    author_text: Side
    quote_permission: Side
    # (place, return date) of each paper copy; None for a Work that has none.
    paper: Side
    # Both sides' own words, joined when they differ: nothing the user wrote goes with the source.
    summary: str
    last_opened_at: Any                             # the max of the two
    source_scopes: tuple[tuple[str, str], ...]      # tombstoned with the source
    # (low_id, high_id): declined Work pairs naming the source (UNKEYED, §10.5).
    duplicate_decisions: tuple[tuple[str, str], ...]
    # Processing items whose import made the source, re-pointed to the target.
    imported_items: tuple[str, ...]
    # Research Project links to the source, re-pointed to the target or collapsed into its equal link.
    project_links: tuple[SourceLink, ...] = field(default=())
    blocked: tuple[str, ...] = field(default=())

    @property
    def choices(self) -> tuple[str, ...]:
        """The decisions the user makes in the preview: values on which the two Works differ."""
        named: list[str] = []
        if self.folder.differs and self.folder.source is not None and self.folder.target is not None:
            named.append("folder")
        if self.playlist.differs and self.playlist.source is not None and self.playlist.target is not None:
            named.append("playlist")
        named.extend("note:" + kind for kind, side in sorted(self.notes.items())
                     if side.differs and side.source and side.target)
        if self.status.differs:
            named.append("status")
        if self.author_text.differs and self.author_text.source and self.author_text.target:
            named.append("author_text")
        # What one person allowed must not go away unseen.
        if self.quote_permission.differs and self.quote_permission.source and self.quote_permission.target:
            named.append("quote_permission")
        if self.paper.differs and _has_details(self.paper.source) and _has_details(self.paper.target):
            named.append("paper")
        return tuple(named)


def _paper_copy(work: dict[str, Any]) -> Optional[tuple[str, str]]:
    return (str(work["copy_place"]), str(work["borrowed_until"])) if work["copy_kind"] else None


def _has_details(copy: Optional[tuple[str, str]]) -> bool:
    return copy is not None and copy != ("", "")


_ISOLATION: LiteralString = "SELECT current_setting('transaction_isolation') AS level"
# Every Work-owned column but hide_pdf_link_annotations and citation_style,
# preferences on which the target wins without a choice (§10.4).
_LOCK_PAIR: LiteralString = """
SELECT id, title, abstract, my_summary, status, author_text, copy_kind, copy_place, borrowed_until, quote_permission,
       last_opened_at
FROM prks.works
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C"
FOR UPDATE
"""
_MANIFESTATIONS: LiteralString = """
SELECT id, title, abstract FROM prks.manifestations
WHERE library_id = %(library_id)s AND work_id = %(work_id)s
ORDER BY id COLLATE "C"
"""
_COUNTS: LiteralString = """
SELECT (SELECT count(*) FROM prks.assets WHERE library_id = %(library_id)s AND work_id = %(work_id)s) AS assets,
       (SELECT count(*) FROM prks.roles WHERE library_id = %(library_id)s AND work_id = %(work_id)s
          AND manifestation_id IS NOT NULL) AS manifestation_roles
"""
_TAGS: LiteralString = """
SELECT tag_id, work_id = %(target)s AS on_target FROM prks.work_tags
WHERE library_id = %(library_id)s AND work_id = ANY(ARRAY[%(source)s, %(target)s])
ORDER BY tag_id COLLATE "C"
"""
_WORK_ROLES: LiteralString = """
SELECT person_id, role_type, credit_name, work_id = %(target)s AS on_target FROM prks.roles
WHERE library_id = %(library_id)s AND work_id = ANY(ARRAY[%(source)s, %(target)s])
  AND manifestation_id IS NULL
ORDER BY person_id COLLATE "C", role_type COLLATE "C"
"""
_CITING: LiteralString = """
SELECT argument_id FROM prks.argument_sources
WHERE library_id = %(library_id)s AND work_id = %(source)s
GROUP BY argument_id
ORDER BY argument_id COLLATE "C"
"""
_FOLDERS: LiteralString = """
SELECT work_id, folder_id FROM prks.folder_files
WHERE library_id = %(library_id)s AND work_id = ANY(ARRAY[%(source)s, %(target)s])
"""
_PLAYLISTS: LiteralString = """
SELECT work_id, playlist_id FROM prks.playlist_items
WHERE library_id = %(library_id)s AND work_id = ANY(ARRAY[%(source)s, %(target)s])
"""
_NOTES: LiteralString = """
SELECT work_id, kind, body FROM prks.work_notes
WHERE library_id = %(library_id)s AND work_id = ANY(ARRAY[%(source)s, %(target)s])
"""
_DECISIONS: LiteralString = """
SELECT low_id, high_id FROM prks.duplicate_decisions
WHERE library_id = %(library_id)s AND entity_type = 'work'
  AND (low_id = %(work_id)s OR high_id = %(work_id)s)
ORDER BY low_id COLLATE "C", high_id COLLATE "C"
"""
# The tombstone_work_scopes predicate, read: every scope row the source owns.
_SOURCE_SCOPES: LiteralString = """
SELECT scope_type, scope_id FROM prks.entity_revisions
WHERE library_id = %(library_id)s
  AND (scope_id = %(work_id)s
       OR scope_id = %(array_scope)s
       OR left(scope_id, %(prefix_len)s) = %(array_prefix)s)
"""


def prepare(scope: LibraryScope, source_id: str, target_id: str) -> MergePlan:
    """Validate and lock the pair and read the merge's plan; writes nothing.

    Raises :class:`MergeRefused`: ``MERGE_SAME_WORK`` (400) for a Work merged
    into itself; ``WORK_MERGED`` (409, with ``target_work_id``) when either
    id was merged away; ``ENTITY_NOT_FOUND`` (404, ``work_id``) when either is
    not a Work of this Library, which is all an id of another Library ever
    reads as. Raises ``RuntimeError`` outside a SERIALIZABLE transaction.
    """
    level = scope.execute_unscoped(_ISOLATION).fetchone()
    if level is None or level["level"] != "serializable":
        raise RuntimeError("a Work merge runs SERIALIZABLE (docs/postgresql-architecture.md §7.1)")
    if source_id == target_id:
        raise MergeRefused(400, {"code": "MERGE_SAME_WORK", "work_id": source_id})
    rows = {str(row["id"]): row for row in scope.execute(_LOCK_PAIR, {"ids": [source_id, target_id]})}
    for work_id in (source_id, target_id):
        if work_id not in rows:
            state = lifecycle.resolve(scope, work_id)
            if state["state"] == lifecycle.MERGED:
                status, result = lifecycle.refusal(work_id, state["target_work_id"])
                raise MergeRefused(status, result)
            raise MergeRefused(404, {"code": "ENTITY_NOT_FOUND", "work_id": work_id})
    source, target = rows[source_id], rows[target_id]
    pair = {"source": source_id, "target": target_id}

    manifestations = scope.execute(_MANIFESTATIONS, {"work_id": source_id}).fetchall()
    frozen: list[tuple[str, str, str, str]] = []
    shows_target: list[tuple[str, str, str]] = []
    for row in manifestations:
        for name in ("title", "abstract"):
            if row[name] is not None:
                continue  # an override of its own stays
            inherited, after = source[name] or "", target[name] or ""
            if inherited == after:
                continue
            if inherited:
                frozen.append((str(row["id"]), name, inherited, after))
            else:
                shows_target.append((str(row["id"]), name, after))
    counts = scope.execute(_COUNTS, {"work_id": source_id}).fetchone()
    assert counts is not None

    tags: dict[str, set[bool]] = {}
    for row in scope.execute(_TAGS, pair):
        tags.setdefault(str(row["tag_id"]), set()).add(bool(row["on_target"]))
    roles: dict[tuple[str, str], dict[bool, Optional[str]]] = {}
    for row in scope.execute(_WORK_ROLES, pair):
        key = (str(row["person_id"]), str(row["role_type"]))
        roles.setdefault(key, {})[bool(row["on_target"])] = row["credit_name"]
    moved = tuple(key for key, sides in roles.items() if set(sides) == {False})
    collapsed = tuple(key for key, sides in roles.items()
                      if set(sides) == {False, True} and sides[False] == sides[True])
    collisions = tuple(RoleCollision(person, role, sides[False], sides[True])
                       for (person, role), sides in roles.items()
                       if set(sides) == {False, True} and sides[False] != sides[True])

    from backend.domain.projects import links as project_links
    from backend.domain.research import arguments
    from backend.domain.works import more_files

    citing = tuple(str(row["argument_id"]) for row in scope.execute(_CITING, pair))
    collapsed_citations: list[tuple[str, str]] = []
    citation_lists: list[tuple[str, tuple[Cited, ...], tuple[int, ...]]] = []
    for argument_id in citing:
        before: list[Cited] = [(c.work_id, c.manifestation_id, c.pages, c.passage_id)
                               for c in arguments.citation_rows(scope, argument_id)]
        kept = _repoint(argument_id, before, source_id, target_id, collapsed_citations)
        citation_lists.append((argument_id, tuple(before), kept))

    def sides(sql: LiteralString, column: str) -> Side:
        found = {str(row["work_id"]): row[column] for row in scope.execute(sql, pair)}
        return Side(found.get(source_id), found.get(target_id))

    notes: dict[str, dict[str, str]] = {"research": {}, "private": {}}
    for row in scope.execute(_NOTES, pair):
        notes[str(row["kind"])][str(row["work_id"])] = str(row["body"])
    opened = [value for value in (source["last_opened_at"], target["last_opened_at"]) if value is not None]
    array_prefix = '["' + source_id + '",'
    scope_rows = scope.execute(_SOURCE_SCOPES, {
        "work_id": source_id, "array_scope": '["' + source_id + '"]',
        "array_prefix": array_prefix, "prefix_len": len(array_prefix),
    }).fetchall()
    source_scopes = sorted({(str(row["scope_type"]), str(row["scope_id"])) for row in scope_rows}
                           | set(commands.work_scopes(source_id)))
    blocked = ("manifestation_credit_overrides (#60 Slice K): a Work-scoped credit differs",) if collisions else ()
    if more_files.count(scope, [source_id, target_id]) > more_files.FILES_MAX:
        blocked += (more_files.FULL,)
    return MergePlan(
        source_id=source_id, target_id=target_id,
        manifestation_ids=tuple(str(row["id"]) for row in manifestations),
        frozen=tuple(frozen), shows_target=tuple(shows_target),
        asset_count=int(counts["assets"]), manifestation_role_count=int(counts["manifestation_roles"]),
        tags_added=tuple(tag for tag, where in tags.items() if where == {False}),
        tags_collapsed=tuple(tag for tag, where in tags.items() if where == {False, True}),
        roles_moved=moved, roles_collapsed=collapsed, role_collisions=collisions,
        citing_arguments=citing, citations_collapsed=tuple(collapsed_citations),
        citation_lists=tuple(citation_lists),
        folder=sides(_FOLDERS, "folder_id"), playlist=sides(_PLAYLISTS, "playlist_id"),
        notes={kind: Side(by_work.get(source_id, ""), by_work.get(target_id, ""))
               for kind, by_work in notes.items()},
        status=Side(source["status"], target["status"]),
        author_text=Side(source["author_text"] or "", target["author_text"] or ""),
        quote_permission=Side(source["quote_permission"], target["quote_permission"]),
        paper=Side(_paper_copy(source), _paper_copy(target)),
        summary=_joined_summary(str(source["my_summary"]), str(target["my_summary"])),
        last_opened_at=max(opened) if opened else None,
        source_scopes=tuple(source_scopes),
        duplicate_decisions=tuple((str(row["low_id"]), str(row["high_id"]))
                                  for row in scope.execute(_DECISIONS, {"work_id": source_id})),
        imported_items=imports.imported_from(scope, source_id),
        project_links=project_links.source_links(scope, "work_id", source_id, target_id),
        blocked=blocked,
    )


# -- the preview ------------------------------------------------------------------

NOTE_SEPARATOR = "\n\n---\n\n"
_EXCERPT_CHARS = 200


def _joined_summary(source: str, target: str) -> str:
    return target if source in ("", target) else "\n\n".join(filter(None, (target, source)))


def _plan_facts(plan: MergePlan) -> dict[str, Any]:
    """What the user confirms: every value the merge reads, by id.

    ``last_opened_at`` is left out: an open of either Work between the
    preview and the confirmation changes nothing the user decides.
    """
    return {
        "source_id": plan.source_id, "target_id": plan.target_id,
        "manifestation_ids": list(plan.manifestation_ids),
        "frozen": [list(item) for item in plan.frozen],
        "shows_target": [list(item) for item in plan.shows_target],
        "asset_count": plan.asset_count, "manifestation_role_count": plan.manifestation_role_count,
        "tags_added": list(plan.tags_added), "tags_collapsed": list(plan.tags_collapsed),
        "roles_moved": [list(item) for item in plan.roles_moved],
        "roles_collapsed": [list(item) for item in plan.roles_collapsed],
        "role_collisions": [[c.person_id, c.role_type, c.source_credit, c.target_credit]
                            for c in plan.role_collisions],
        "citing_arguments": list(plan.citing_arguments),
        "citations_collapsed": [list(item) for item in plan.citations_collapsed],
        "citation_lists": [[argument_id, [list(row) for row in before]]
                           for argument_id, before, _ in plan.citation_lists],
        "folder": [plan.folder.source, plan.folder.target],
        "playlist": [plan.playlist.source, plan.playlist.target],
        "notes": {kind: [side.source, side.target] for kind, side in sorted(plan.notes.items())},
        "status": [plan.status.source, plan.status.target],
        "author_text": [plan.author_text.source, plan.author_text.target],
        "quote_permission": [plan.quote_permission.source, plan.quote_permission.target],
        "paper": [plan.paper.source, plan.paper.target],
        "summary": plan.summary,
        "duplicate_decisions": [list(item) for item in plan.duplicate_decisions],
        "imported_items": list(plan.imported_items),
        "project_links": [list(item) for item in plan.project_links],
        "blocked": list(plan.blocked),
    }


def token(plan: MergePlan) -> str:
    """The plan's fingerprint: a merge confirmed on one plan never applies another."""
    text = json.dumps(_plan_facts(plan), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(text.encode()).hexdigest()


_WORK_TITLES: LiteralString = """
SELECT id, title AS name FROM prks.works WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""
_TAG_NAMES: LiteralString = """
SELECT id, name FROM prks.tags WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""
_PERSON_NAMES: LiteralString = """
SELECT id, btrim(first_name || ' ' || last_name) AS name FROM prks.persons
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""
_FOLDER_TITLES: LiteralString = """
SELECT id, title AS name FROM prks.folders WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""
_PLAYLIST_TITLES: LiteralString = """
SELECT id, title AS name FROM prks.playlists WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""
_ARGUMENT_NAMES: LiteralString = """
SELECT id, name FROM prks.arguments WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""


def _names(scope: LibraryScope, sql: LiteralString, ids: Iterable[Optional[str]]) -> dict[str, str]:
    wanted = sorted({value for value in ids if value})
    if not wanted:
        return {}
    return {str(row["id"]): str(row["name"] or "") for row in scope.execute(sql, {"ids": wanted})}


def describe(scope: LibraryScope, plan: MergePlan) -> dict[str, Any]:
    """The preview the user confirms: the plan with names, its choices and its :func:`token`."""
    works = _names(scope, _WORK_TITLES, [plan.source_id, plan.target_id])
    about = work_facts.facts(scope, [plan.source_id, plan.target_id])
    tags = _names(scope, _TAG_NAMES, [*plan.tags_added, *plan.tags_collapsed])
    people = _names(scope, _PERSON_NAMES, [person for person, _ in (*plan.roles_moved, *plan.roles_collapsed)]
                    + [c.person_id for c in plan.role_collisions])
    folder_titles = _names(scope, _FOLDER_TITLES, [plan.folder.source, plan.folder.target])
    playlist_titles = _names(scope, _PLAYLIST_TITLES, [plan.playlist.source, plan.playlist.target])
    argument_names = _names(scope, _ARGUMENT_NAMES, plan.citing_arguments)

    def placed(side: Side, titles: dict[str, str]) -> dict[str, Any]:
        return {name: None if value is None else {"id": value, "title": titles.get(value, "")}
                for name, value in (("source", side.source), ("target", side.target))}

    def paper(copy: Optional[tuple[str, str]]) -> Optional[dict[str, str]]:
        return None if copy is None else {"copy_place": copy[0], "borrowed_until": copy[1]}

    def note(side: Side) -> dict[str, Any]:
        return {name: {"chars": len(value), "excerpt": value[:_EXCERPT_CHARS], "text": value}
                for name, value in (("source", side.source), ("target", side.target))}

    def role(person: str, role_type: str) -> dict[str, Any]:
        return {"person_id": person, "name": people.get(person, ""), "role_type": role_type}

    return {
        "source": {**about[plan.source_id], "title": works.get(plan.source_id, "")},
        "target": {**about[plan.target_id], "title": works.get(plan.target_id, "")},
        "plan_token": token(plan),
        "choices": list(plan.choices),
        "blocked": list(plan.blocked),
        "versions": {
            "moved": len(plan.manifestation_ids), "files": plan.asset_count,
            "version_credits": plan.manifestation_role_count,
            "frozen": [{"manifestation_id": mid, "field": name, "value": value, "target_value": after,
                        "choice": version_choice(mid, name)}
                       for mid, name, value, after in plan.frozen],
            "shows_target": [{"manifestation_id": mid, "field": name, "target_value": after}
                             for mid, name, after in plan.shows_target],
        },
        "tags": {"added": [{"id": tag, "name": tags.get(tag, "")} for tag in plan.tags_added],
                 "collapsed": [{"id": tag, "name": tags.get(tag, "")} for tag in plan.tags_collapsed]},
        "roles": {"moved": [role(*key) for key in plan.roles_moved],
                  "collapsed": [role(*key) for key in plan.roles_collapsed],
                  "collisions": [{**role(c.person_id, c.role_type), "source_credit": c.source_credit,
                                  "target_credit": c.target_credit} for c in plan.role_collisions]},
        "citations": {"arguments": [{"id": aid, "name": argument_names.get(aid, "")}
                                    for aid in plan.citing_arguments],
                      "collapsed": [{"argument_id": aid, "pages": pages}
                                    for aid, pages in plan.citations_collapsed]},
        "folder": placed(plan.folder, folder_titles),
        "playlist": placed(plan.playlist, playlist_titles),
        "notes": {kind: note(side) for kind, side in sorted(plan.notes.items())},
        "status": {"source": plan.status.source, "target": plan.status.target},
        "author_text": {"source": plan.author_text.source, "target": plan.author_text.target},
        "quote_permission": {"source": plan.quote_permission.source, "target": plan.quote_permission.target},
        "paper": {"source": paper(plan.paper.source), "target": paper(plan.paper.target)},
        "declined_duplicates": len(plan.duplicate_decisions),
        "imported_items": len(plan.imported_items),
    }


def version_choice(manifestation_id: str, name: str) -> str:
    """The optional choice that lets a moved Version inherit the target's ``name``."""
    return f"version:{manifestation_id}:{name}"


def check_choices(choices: object) -> dict[str, str]:
    """The choices, shaped; raises ``ValueError`` for an unknown name or answer."""
    return lifecycle_rules.canonical_merge_choices(choices)


# -- the merge --------------------------------------------------------------------


@dataclass(frozen=True)
class Outcome:
    """What the merge leaves on the target."""

    frozen: tuple[tuple[str, str, str], ...]        # (Manifestation, field, value) to write
    folder_id: Optional[str]
    playlist_id: Optional[str]
    notes: dict[str, str]
    status: str
    author_text: str
    quote_permission: str
    paper: Optional[tuple[str, str]]


def _decide(plan: MergePlan, choices: dict[str, str]) -> Outcome:
    missing = [name for name in plan.choices if name not in choices]
    if missing:
        raise MergeRefused(400, {"code": "MERGE_CHOICE_REQUIRED", "work_id": plan.source_id,
                                 "target_work_id": plan.target_id, "choices": missing})

    def pick(name: str, side: Side) -> Any:
        if name in plan.choices:
            return side.source if choices[name] == "source" else side.target
        # One side only, or the two agree: what is set is kept.
        return side.target if side.target not in (None, "") else side.source

    notes: dict[str, str] = {}
    for kind, side in plan.notes.items():
        name = "note:" + kind
        if name in plan.choices and choices[name] == "both":
            notes[kind] = side.target + NOTE_SEPARATOR + side.source
        else:
            notes[kind] = pick(name, side)
    from backend.domain.works import notes as work_notes

    for kind, body in sorted(notes.items()):
        try:
            work_notes.validate(kind, body)
        except ValueError:
            raise MergeRefused(400, {"code": "MERGE_NOTE_TOO_LONG", "work_id": plan.source_id,
                                     "target_work_id": plan.target_id, "note": kind}) from None
    if len(plan.summary.encode("utf-8")) > metadata_rules.MAX_SUMMARY_UTF8_BYTES:
        raise MergeRefused(400, {"code": "MERGE_SUMMARY_TOO_LONG", "work_id": plan.source_id,
                                 "target_work_id": plan.target_id})
    status = plan.status.source if "status" in plan.choices and choices["status"] == "source" \
        else plan.status.target
    if "paper" in plan.choices:
        paper = pick("paper", plan.paper)
    else:
        paper = next((copy for copy in (plan.paper.target, plan.paper.source) if _has_details(copy)),
                     plan.paper.target or plan.paper.source)
    frozen = tuple((mid, name, value) for mid, name, value, _ in plan.frozen
                   if choices.get(version_choice(mid, name), "source") == "source")
    return Outcome(frozen=frozen, folder_id=pick("folder", plan.folder), playlist_id=pick("playlist", plan.playlist),
                   notes=notes, status=status, author_text=pick("author_text", plan.author_text),
                   quote_permission=pick("quote_permission", plan.quote_permission), paper=paper)


def merge(scope: LibraryScope, source_id: str, target_id: str, plan_token: str,
          choices: dict[str, str]) -> dict[str, Any]:
    """Merge ``source_id`` into ``target_id`` as the user confirmed it; the result fields.

    Raises :class:`MergeRefused`: :func:`prepare`'s refusals; ``MERGE_BLOCKED``
    (409) for a plan that needs a table PostgreSQL does not have yet
    (:data:`DEFERRED`); ``MERGE_PLAN_CHANGED`` (409, with the new
    ``plan_token``) when the plan is no longer the one confirmed;
    ``MERGE_CHOICE_REQUIRED`` (400) when a decision of the plan has no answer;
    ``MERGE_NOTE_TOO_LONG`` (400) when the joined notes exceed a note's limit;
    ``MERGE_SUMMARY_TOO_LONG`` (400) when the joined summaries exceed theirs;
    ``MERGE_LINK_NOTE_TOO_LONG`` (400) when two Research Project links would
    join notes past a link note's limit.
    """
    plan = prepare(scope, source_id, target_id)
    pair = {"work_id": source_id, "target_work_id": target_id}
    if plan.blocked:
        raise MergeRefused(409, {"code": "MERGE_BLOCKED", **pair, "blocked": list(plan.blocked)})
    current = token(plan)
    if plan_token != current:
        raise MergeRefused(409, {"code": "MERGE_PLAN_CHANGED", **pair, "plan_token": current})
    outcome = _decide(plan, choices)  # every refusal comes before the first write
    from backend.domain.projects import links as project_links

    if plan.project_links and (long := project_links.long_note(scope, "work_id", source_id, target_id)):
        raise MergeRefused(400, {"code": "MERGE_LINK_NOTE_TOO_LONG", **pair, **long})
    _write(scope, plan, outcome)
    return {**pair, "manifestations_moved": len(plan.manifestation_ids)}


_FREEZE: dict[str, LiteralString] = {
    "title": "UPDATE prks.manifestations SET title = %(value)s, updated_at = now()"
             " WHERE library_id = %(library_id)s AND id = %(manifestation_id)s AND title IS NULL",
    "abstract": "UPDATE prks.manifestations SET abstract = %(value)s, updated_at = now()"
                " WHERE library_id = %(library_id)s AND id = %(manifestation_id)s AND abstract IS NULL",
}
MANIFESTATION_FIELD_SCOPE_TYPE = "manifestation-field"
_MOVE_MANIFESTATIONS: LiteralString = """
UPDATE prks.manifestations SET work_id = %(target)s, updated_at = now()
WHERE library_id = %(library_id)s AND work_id = %(source)s
"""
# The further files of the source came with its Versions.
_FILES_CHANGED: LiteralString = """
UPDATE prks.works SET files_changed_at = clock_timestamp() WHERE library_id = %(library_id)s AND id = %(target)s
"""
_MOVE_TAGS: LiteralString = """
UPDATE prks.work_tags SET work_id = %(target)s
WHERE library_id = %(library_id)s AND work_id = %(source)s AND tag_id = ANY(%(tags)s::text[])
"""
_SOURCE_ROLES: LiteralString = """
SELECT person_id, role_type FROM prks.roles
WHERE library_id = %(library_id)s AND work_id = %(source)s AND manifestation_id IS NULL
ORDER BY order_index, seq
"""
_MOVE_ROLE: LiteralString = """
UPDATE prks.roles SET work_id = %(target)s, order_index = %(order_index)s
WHERE library_id = %(library_id)s AND work_id = %(source)s AND manifestation_id IS NULL
  AND person_id = %(person_id)s AND role_type = %(role_type)s
"""
_NEXT_ROLE_ORDER: LiteralString = """
SELECT COALESCE(max(order_index), -1) + 1 AS n FROM prks.roles
WHERE library_id = %(library_id)s AND work_id = %(target)s
"""
_LOCK_ARGUMENTS: LiteralString = """
SELECT id FROM prks.arguments WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C" FOR NO KEY UPDATE
"""
_DROP_DECISIONS: LiteralString = """
DELETE FROM prks.duplicate_decisions
WHERE library_id = %(library_id)s AND entity_type = 'work' AND (low_id = %(source)s OR high_id = %(source)s)
"""
_OPENED: LiteralString = """
UPDATE prks.works SET last_opened_at = %(opened)s
WHERE library_id = %(library_id)s AND id = %(target)s
  AND (last_opened_at IS NULL OR last_opened_at < %(opened)s)
"""
_DELETE_SOURCE: tuple[LiteralString, ...] = (
    "DELETE FROM prks.work_tags WHERE library_id = %(library_id)s AND work_id = %(source)s",
    "DELETE FROM prks.roles WHERE library_id = %(library_id)s AND work_id = %(source)s",
    "DELETE FROM prks.work_notes WHERE library_id = %(library_id)s AND work_id = %(source)s",
    "DELETE FROM prks.works WHERE library_id = %(library_id)s AND id = %(source)s",
)


def _write(scope: LibraryScope, plan: MergePlan, outcome: Outcome) -> None:
    """§10.4 steps 1-6 on the locked pair, after :func:`prepare` read ``plan``.

    The source's primary and citation pointers (step 2) are deferred keys
    checked at COMMIT, when the source row is gone, so they are not cleared
    first.
    """
    from backend.domain.activity import pins
    from backend.domain.organization import folders, links, playlists
    from backend.domain.people import roles
    from backend.domain.projects import links as project_links
    from backend.domain.research import arguments, reindex
    from backend.domain.search import refresh as search_refresh
    from backend.domain.works import metadata, notes

    source, target = plan.source_id, plan.target_id
    pair = {"source": source, "target": target}
    # 1. The source's id is retired.
    lifecycle.mark_merged(scope, source, target)
    # Moving a Version cascades into its pinned citations, so the citing
    # Arguments are locked first, as every citation list writer does.
    if plan.citing_arguments:
        scope.execute(_LOCK_ARGUMENTS, {"ids": sorted(plan.citing_arguments)}).fetchall()
    # 3. Freeze the inherited values that would change, then move the Versions.
    for manifestation_id, name, value in outcome.frozen:
        scope_id = json.dumps([manifestation_id, name], separators=(",", ":"))
        revisions.lock(scope, MANIFESTATION_FIELD_SCOPE_TYPE, scope_id)
        scope.execute(_FREEZE[name], {"manifestation_id": manifestation_id, "value": value})
        revisions.advance(scope, MANIFESTATION_FIELD_SCOPE_TYPE, scope_id)
    scope.execute(_MOVE_MANIFESTATIONS, pair)
    scope.execute(_FILES_CHANGED, pair)
    # 4. Re-point the Work-level rows.
    if plan.tags_added:
        scope.execute(_MOVE_TAGS, {**pair, "tags": list(plan.tags_added)})
        _advance_all(scope, [(links.WORK.scope_type, links.WORK.scope_id(target, tag))
                                        for tag in plan.tags_added])
    moved_roles = set(plan.roles_moved)
    if moved_roles:
        next_row = scope.execute(_NEXT_ROLE_ORDER, pair).fetchone()
        order = int(next_row["n"]) if next_row is not None else 0
        for row in scope.execute(_SOURCE_ROLES, pair).fetchall():
            key = (str(row["person_id"]), str(row["role_type"]))
            if key in moved_roles:
                scope.execute(_MOVE_ROLE, {**pair, "person_id": key[0], "role_type": key[1],
                                           "order_index": order})
                order += 1
        _advance_all(scope, [roles.Role(target, person, role_type).revision_scope()
                                        for person, role_type in moved_roles])
    if plan.citing_arguments:
        for argument_id, _, kept in plan.citation_lists:
            arguments.repoint_citations(scope, argument_id, source, target, kept)
        arguments.advance_sources(scope, sorted(plan.citing_arguments))
    if plan.imported_items:
        imports.repoint(scope, source, target)
    if plan.project_links:
        project_links.move_work(scope, source, target)
    map_places.move_links(scope, "work", source, target)
    pins.follow_merge(scope, "work", source, target)
    if plan.duplicate_decisions:
        scope.execute(_DROP_DECISIONS, pair)
    folders.release_work(scope, source)
    playlists.hold_for_works(scope, (source, target), outcome.playlist_id or "")
    playlists.release_work(scope, source)
    folders.set_work_folder(scope, target, outcome.folder_id or "")
    playlists.set_work_playlist(scope, target, outcome.playlist_id or "")
    for kind, body in sorted(outcome.notes.items()):
        notes.set_note(scope, target, kind, body)
    row = metadata.target(scope, target, for_update=True)
    if row is None:  # pragma: no cover - prepare holds the target FOR UPDATE
        raise RuntimeError("the merge target vanished under its lock")
    metadata.set_synced_field(scope, row, "status", outcome.status)
    metadata.set_synced_field(scope, row, "author_text", outcome.author_text)
    metadata.set_synced_field(scope, row, "quote_permission", outcome.quote_permission)
    if outcome.paper is not None:
        place, until = outcome.paper
        for name, value in (("copy_kind", "paper"), ("copy_place", place), ("borrowed_until", until)):
            metadata.set_synced_field(scope, row, name, value)
    metadata.set_synced_field(scope, row, "my_summary", plan.summary)
    if plan.last_opened_at is not None:
        scope.execute(_OPENED, {**pair, "opened": plan.last_opened_at})
    # 5. Delete the source and tombstone its scopes.
    for statement in _DELETE_SOURCE:
        scope.execute(statement, pair)
    revisions.lock_many(scope, commands.work_scopes(source))
    revisions.tombstone_work_scopes(scope, source)
    # 6. Derived state follows once this commits.
    search_refresh.refresh_work_search(scope, [source, target])
    reindex.enqueue(scope, source)
    reindex.enqueue(scope, target)


def _advance_all(scope: LibraryScope, scopes: list[tuple[str, str]]) -> None:
    revisions.lock_many(scope, scopes)
    revisions.advance_many(scope, scopes)
