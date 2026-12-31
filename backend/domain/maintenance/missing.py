"""What a backup of this Library holds that the Library lacks, and what comes back with it (#2257).

Read only. The archive's tables are read straight from the file and compared
with the Library by id. Each selectable entry gets a state:

- ``missing``: the Library has no such id; it can be brought back.
- ``same``, ``older``, ``newer``: the Library has it, and the backup's copy
  carries the same, an older or a newer change date. It is never changed.
- ``merged``: the id was merged into another entry, which stands for it.
- ``name_taken``: the Library lacks the id, but another entry holds the name
  that has to be unique; that entry stands for it.

An entry *needs* the entries it names: a file its people, tags, folder and
playlist, the concepts and arguments its Research Note links to, and what its places on a map link to; a note those its text
links to (a link to a file, a person or a note is only text, and works again when that entry
is back); a folder its parent and tags; a concept its parents; an argument its
targets and sources; a project what it links to. :func:`plan` closes a choice
over the needs that are missing. A need that is merged or whose name is taken
is replaced by the entry that stands for it.
"""

from __future__ import annotations

import csv
import io
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from itertools import chain
from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.maintenance.archive import Archive, ArchiveRefused, BoundedReader
from backend.domain.maintenance.format import IO_CHUNK_SIZE
from backend.domain.research.research_markup import parse_research_markup

WORK, FOLDER, PLAYLIST, PERSON, GROUP = "work", "folder", "playlist", "person", "person_group"
CONCEPT, POSITION, ARGUMENT, PROJECT, NOTE, TAG = "concept", "position", "argument", "project", "note", "tag"
# A tag only comes back with what it is on.
KINDS: tuple[str, ...] = (WORK, FOLDER, PLAYLIST, PERSON, GROUP, CONCEPT, POSITION, ARGUMENT, PROJECT,
                          NOTE)

MISSING, SAME, OLDER, NEWER, MERGED, NAME_TAKEN = "missing", "same", "older", "newer", "merged", "name_taken"

# csv's own bound is 128 KiB a field, and an abstract may be longer. The archive bounds each member.
_MAX_FIELD = 64 * 1024 * 1024

Key = tuple[str, str]


class NotMissing(Exception):
    """A chosen entry is not in the backup, or the Library has it."""


@dataclass(frozen=True)
class Entry:
    kind: str
    id: str
    title: str
    changed_at: str
    # A folder's or group's parent, which a unique name depends on.
    parent_id: Optional[str] = None


@dataclass
class Contents:
    """The archive's entries and what each names."""

    entries: dict[Key, Entry] = field(default_factory=dict)
    needs: dict[Key, list[Key]] = field(default_factory=lambda: defaultdict(list))
    # The concept names in a file's Research Note or a note, and the concept that holds each key in the backup.
    note_concepts: dict[Key, frozenset[str]] = field(default_factory=dict)
    concept_keys: dict[str, str] = field(default_factory=dict)


@dataclass
class Present:
    """The Library's side of the comparison."""

    changed: dict[Key, Any] = field(default_factory=dict)
    merged: dict[Key, str] = field(default_factory=dict)
    # Unique names, as the archive's entries would hold them: (kind, parent, key) to the holder.
    names: dict[tuple[str, Optional[str], str], str] = field(default_factory=dict)
    name_keys: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class Plan:
    """``added``: the ids to insert. ``stands_for``: an archive entry to the Library's own one."""

    added: Mapping[str, frozenset[str]]
    stands_for: Mapping[Key, str]


class _Text(io.RawIOBase):
    def __init__(self, member: BoundedReader) -> None:
        self._member = member

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        data = self._member.read(len(buffer))
        buffer[:len(data)] = data
        return len(data)


def rows(archive: Archive, table: str, columns: Sequence[str]) -> Iterator[tuple[str, ...]]:
    """The named columns of one archived table; NULL reads as an empty string."""
    csv.field_size_limit(max(csv.field_size_limit(), _MAX_FIELD))
    with archive.open_member(archive.tables[table]) as member:
        text = io.TextIOWrapper(io.BufferedReader(_Text(member), IO_CHUNK_SIZE), encoding="utf-8", newline="")
        try:
            reader = csv.reader(text, strict=True)
            header = next(reader, [])
            at = [header.index(column) for column in columns]
            for row in reader:
                yield tuple(row[index] for index in at)
        except (csv.Error, UnicodeDecodeError, ValueError, IndexError):
            raise ArchiveRefused("not_a_backup", "This file is not a readable PRKS backup.") from None


# kind, table, title columns, date column, parent column
_ENTRIES: tuple[tuple[str, str, tuple[str, ...], str, Optional[str]], ...] = (
    (WORK, "prks.works", ("title",), "updated_at", None),
    (FOLDER, "prks.folders", ("title",), "updated_at", "parent_id"),
    (PLAYLIST, "prks.playlists", ("title",), "updated_at", None),
    (PERSON, "prks.persons", ("first_name", "last_name"), "updated_at", None),
    (GROUP, "prks.person_groups", ("name",), "updated_at", "parent_id"),
    (CONCEPT, "prks.concepts", ("name",), "updated_at", None),
    (POSITION, "prks.positions", ("name",), "updated_at", None),
    (ARGUMENT, "prks.arguments", ("name",), "updated_at", None),
    (PROJECT, "prks.research_projects", ("title",), "updated_at", None),
    (NOTE, "prks.notes", ("title",), "updated_at", None),
    (TAG, "prks.tags", ("name",), "created_at", None),
)
# table, (kind, column) that needs, (kind, column) that is needed
_NEEDS: tuple[tuple[str, tuple[str, str], tuple[tuple[str, str], ...]], ...] = (
    ("prks.roles", (WORK, "work_id"), ((PERSON, "person_id"),)),
    ("prks.work_tags", (WORK, "work_id"), ((TAG, "tag_id"),)),
    ("prks.folder_files", (WORK, "work_id"), ((FOLDER, "folder_id"),)),
    ("prks.playlist_items", (WORK, "work_id"), ((PLAYLIST, "playlist_id"),)),
    ("prks.folder_tags", (FOLDER, "folder_id"), ((TAG, "tag_id"),)),
    ("prks.concept_parents", (CONCEPT, "child_concept_id"), ((CONCEPT, "parent_concept_id"),)),
    ("prks.argument_target_positions", (ARGUMENT, "argument_id"), ((POSITION, "position_id"),)),
    ("prks.argument_target_arguments", (ARGUMENT, "argument_id"), ((ARGUMENT, "target_argument_id"),)),
    ("prks.argument_sources", (ARGUMENT, "argument_id"), ((WORK, "work_id"),)),
    ("prks.research_project_links", (PROJECT, "project_id"), (
        (WORK, "work_id"), (PERSON, "person_id"), (CONCEPT, "concept_id"), (POSITION, "position_id"),
        (ARGUMENT, "argument_id"), (NOTE, "note_id"))),
)


def read_contents(archive: Archive) -> Contents:
    found = Contents()
    for kind, table, titles, date, parent in _ENTRIES:
        for row in rows(archive, table, ("id", date, *titles, *((parent,) if parent else ()))):
            title = " ".join(part for part in row[2:2 + len(titles)] if part)
            parent_id = (row[-1] or None) if parent else None
            key = (kind, row[0])
            found.entries[key] = Entry(kind, row[0], title, row[1], parent_id)
            if parent_id:
                found.needs[key].append((kind, parent_id))
    for table, (owner, owner_column), targets in _NEEDS:
        for row in rows(archive, table, (owner_column, *(column for _, column in targets))):
            for (kind, _), target in zip(targets, row[1:]):
                if target:
                    found.needs[(owner, row[0])].append((kind, target))
    passage_works = {row[0]: row[1] for row in rows(archive, "prks.passages", ("id", "work_id"))}
    question_projects = {row[0]: row[1] for row in rows(archive, "prks.research_questions", ("id", "project_id"))}
    for project_id, passage_id, question_id in rows(
            archive, "prks.research_project_links", ("project_id", "passage_id", "linked_question_id")):
        if passage_id in passage_works:
            found.needs[(PROJECT, project_id)].append((WORK, passage_works[passage_id]))
        if question_id in question_projects:
            found.needs[(PROJECT, project_id)].append((PROJECT, question_projects[question_id]))
    asset_works = {row[0]: row[1] for row in rows(archive, "prks.assets", ("id", "work_id"))}
    region_works = {row[0]: asset_works.get(row[1]) for row in rows(archive, "prks.picture_regions", ("id", "asset_id"))}
    for region_id, *targets in rows(archive, "prks.place_links", ("region_id", "work_id", "person_id", "concept_id", "project_id")):
        if map_id := region_works.get(region_id):
            found.needs[(WORK, map_id)] += [(kind, target) for kind, target in zip((WORK, PERSON, CONCEPT, PROJECT), targets) if target]
    for key, body in chain(
            (((WORK, work_id), body) for work_id, kind, body in rows(archive, "prks.work_notes", ("work_id", "kind", "body"))
             if kind == "research"),
            (((NOTE, note_id), body) for note_id, body in rows(archive, "prks.notes", ("id", "body")))):
        markup = parse_research_markup(body)
        found.needs[key] += [(ARGUMENT, ref.argument_id) for ref in markup.argument_refs]
        if markup.concept_refs:
            found.note_concepts[key] = frozenset(ref.name for ref in markup.concept_refs)
    for key_text, concept_id in rows(archive, "prks.concept_keys", ("key", "concept_id")):
        found.concept_keys[key_text] = concept_id
    return found


_PRESENT: LiteralString = """
SELECT 'work' AS kind, id, updated_at AS changed_at FROM prks.works WHERE library_id = %(library_id)s
UNION ALL SELECT 'folder', id, updated_at FROM prks.folders WHERE library_id = %(library_id)s
UNION ALL SELECT 'playlist', id, updated_at FROM prks.playlists WHERE library_id = %(library_id)s
UNION ALL SELECT 'person', id, updated_at FROM prks.persons WHERE library_id = %(library_id)s
UNION ALL SELECT 'person_group', id, updated_at FROM prks.person_groups WHERE library_id = %(library_id)s
UNION ALL SELECT 'concept', id, updated_at FROM prks.concepts WHERE library_id = %(library_id)s
UNION ALL SELECT 'position', id, updated_at FROM prks.positions WHERE library_id = %(library_id)s
UNION ALL SELECT 'argument', id, updated_at FROM prks.arguments WHERE library_id = %(library_id)s
UNION ALL SELECT 'project', id, updated_at FROM prks.research_projects WHERE library_id = %(library_id)s
UNION ALL SELECT 'note', id, updated_at FROM prks.notes WHERE library_id = %(library_id)s
UNION ALL SELECT 'tag', id, created_at FROM prks.tags WHERE library_id = %(library_id)s
"""
_MERGED: LiteralString = """
SELECT 'work' AS kind, work_id AS id, target_work_id AS target FROM prks.sync_work_lifecycle
 WHERE library_id = %(library_id)s AND state = 'merged'
UNION ALL SELECT 'person', person_id, target_person_id FROM prks.person_merges WHERE library_id = %(library_id)s
UNION ALL SELECT 'tag', tag_id, target_tag_id FROM prks.sync_tag_lifecycle
 WHERE library_id = %(library_id)s AND state = 'merged'
"""
_NAMES: LiteralString = """
SELECT 'folder' AS kind, parent_id, title_key AS key, id FROM prks.folders WHERE library_id = %(library_id)s
UNION ALL SELECT 'person_group', NULL, name_key, id FROM prks.person_groups WHERE library_id = %(library_id)s
UNION ALL SELECT 'concept', NULL, key, concept_id FROM prks.concept_keys WHERE library_id = %(library_id)s
UNION ALL SELECT 'tag', NULL, key, tag_id FROM prks.tag_keys WHERE library_id = %(library_id)s
"""
_NAME_KEYS: LiteralString = """
SELECT n.name, prks.identity_key(n.name) AS key FROM unnest(%(names)s::text[]) AS n (name)
WHERE %(library_id)s::text IS NOT NULL
"""
_UNIQUE_NAMES = frozenset({FOLDER, GROUP, CONCEPT, TAG})


def read_present(scope: LibraryScope, contents: Contents) -> Present:
    present = Present()
    for row in scope.execute(_PRESENT).fetchall():
        present.changed[(row["kind"], row["id"])] = row["changed_at"]
    for row in scope.execute(_MERGED).fetchall():
        present.merged[(row["kind"], row["id"])] = row["target"]
    for row in scope.execute(_NAMES).fetchall():
        present.names[(row["kind"], row["parent_id"], row["key"])] = row["id"]
    names = sorted({entry.title for key, entry in contents.entries.items()
                    if entry.kind in _UNIQUE_NAMES and key not in present.changed}
                   .union(*(names for key, names in contents.note_concepts.items() if key not in present.changed)))
    for row in scope.execute(_NAME_KEYS, {"names": names}).fetchall():
        present.name_keys[row["name"]] = row["key"]
    return present


class Comparison:
    """The archive against the Library: each entry's state, and a choice closed over its needs."""

    def __init__(self, contents: Contents, present: Present) -> None:
        self._contents = contents
        self._present = present
        self._known: dict[Key, tuple[str, Optional[str]]] = {}

    def resolve(self, key: Key) -> tuple[str, Optional[str]]:
        """``(state, the Library's entry that stands for it)``; the second is None while it is missing."""
        known = self._known.get(key)
        if known is None:
            self._known[key] = (MISSING, None)  # a parent loop ends here
            known = self._known[key] = self._resolve(key)
        return known

    def _resolve(self, key: Key) -> tuple[str, Optional[str]]:
        kind, entity_id = key
        entry = self._contents.entries.get(key)
        if key in self._present.changed:
            return (self._age(key, entry) if entry else SAME), entity_id
        if key in self._present.merged:
            # A merged identity stays retired, also when the entry it went into is deleted.
            target = self._merged_into(key)
            return MERGED, target[1] if target in self._present.changed else None
        if entry is None or kind not in _UNIQUE_NAMES:
            return MISSING, None
        parent = None
        if kind == FOLDER and entry.parent_id:
            parent = self.resolve((kind, entry.parent_id))[1]
            if parent is None:
                return MISSING, None  # nothing is in a folder that is missing too
        holder = self._present.names.get((kind, parent, self._present.name_keys.get(entry.title, "")))
        return (MISSING, None) if holder is None else (NAME_TAKEN, holder)

    def _merged_into(self, key: Key) -> Key:
        seen = {key}
        while (target := self._present.merged.get(key)) is not None and (key[0], target) not in seen:
            key = (key[0], target)
            seen.add(key)
        return key

    def _age(self, key: Key, entry: Entry) -> str:
        mine = self._present.changed[key]
        try:
            theirs = datetime.fromisoformat(entry.changed_at)
            return SAME if theirs == mine else OLDER if theirs < mine else NEWER
        except (TypeError, ValueError):
            raise ArchiveRefused("not_a_backup", "This file is not a readable PRKS backup.") from None

    def missing_needs(self, key: Key) -> list[Key]:
        concepts = (self._contents.concept_keys.get(self._present.name_keys.get(name, ""))
                    for name in self._contents.note_concepts.get(key, ()))
        needs = [*map(self._merged_into, self._contents.needs.get(key, ())),
                 *((CONCEPT, concept) for concept in concepts if concept)]
        return sorted({need for need in needs
                       if need != key and need in self._contents.entries and self.resolve(need)[0] == MISSING})

    def listing(self) -> list[dict[str, Any]]:
        """Every entry by kind and title; a missing one names what else comes back with it."""
        out = []
        for key, entry in self._contents.entries.items():
            state = self.resolve(key)[0]
            out.append({"kind": entry.kind, "id": entry.id, "title": entry.title,
                        "changed_at": datetime.fromisoformat(entry.changed_at).isoformat(), "state": state,
                        "needs": [{"kind": kind, "id": need} for kind, need in self.missing_needs(key)]
                        if state == MISSING else []})
        return out

    def plan(self, chosen: Iterable[Key]) -> Plan:
        """The closure of ``chosen``; raises :class:`NotMissing` when one of them is not missing."""
        added: dict[str, set[str]] = {kind: set() for kind in (*KINDS, TAG)}
        waiting = list(chosen)
        if any(key not in self._contents.entries or self.resolve(key)[0] != MISSING for key in waiting):
            raise NotMissing
        while waiting:
            key = waiting.pop()
            if key[1] in added[key[0]]:
                continue
            added[key[0]].add(key[1])
            waiting += self.missing_needs(key)
        stands_for = {key: other for key in self._contents.entries if (other := self.resolve(key)[1]) is not None}
        for key in self._present.merged:
            kind, target = self._merged_into(key)
            if target in added[kind]:
                stands_for[key] = target
        self._share_folders(added[FOLDER], stands_for)
        return Plan({kind: frozenset(ids) for kind, ids in added.items()}, stands_for)

    def _share_folders(self, added: set[str], stands_for: dict[Key, str]) -> None:
        """Two added folders can come under one parent with one name: the first stands for the other."""
        held: dict[tuple[Optional[str], str], str] = {}
        waiting = sorted(added)
        while waiting:
            later = []
            for folder_id in waiting:
                entry = self._contents.entries[(FOLDER, folder_id)]
                if entry.parent_id in waiting:
                    later.append(folder_id)
                    continue
                parent = stands_for.get((FOLDER, entry.parent_id), entry.parent_id) if entry.parent_id else None
                name = (parent, self._present.name_keys[entry.title])
                first = held.setdefault(name, folder_id)
                if first != folder_id:
                    added.discard(folder_id)
                    stands_for[(FOLDER, folder_id)] = first
            if len(later) == len(waiting):
                raise ArchiveRefused("hierarchy_cycle", "The backup's folders form a cycle.")
            waiting = later


def compare(archive: Archive) -> Callable[[LibraryScope], Comparison]:
    """Reads the archive now; the result reads the Library in the caller's transaction."""
    contents = read_contents(archive)
    return lambda scope: Comparison(contents, read_present(scope, contents))
