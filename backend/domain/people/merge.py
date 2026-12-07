"""The Person merge on PostgreSQL (#807).

Merging ``source`` into ``target`` keeps ``target`` and retires ``source``:

- Every credit of the source becomes the target's. A credit both hold (one
  Work, role and Version) is kept once, the target's; it takes the source's
  printed name only when it has none.
- The source's groups are added to the target's.
- The source's name and aliases become aliases of the target, except a
  spelling the target already has as its name or an alias.
- The target keeps every profile field it has and fills each empty one from
  the source. The name counts as one field: it is filled only when the target
  has no name at all.
- Processing drafts that credit the source credit the target.
- Research Project links to the source link the target; an equal link
  collapses into the target's.
- The source's id is recorded as merged (:mod:`backend.domain.people.lifecycle`),
  its revision scopes are tombstoned, and its row is deleted.

:func:`plan` validates and locks the pair and reads the
:class:`PersonMergePlan`; it writes nothing. :func:`describe` is the plan as
the user reads it, with its :func:`token`. :func:`apply` reads the plan
again and refuses it when it is not the plan the user confirmed.

**Locks.** In the order every peer writer takes them: the Processing items
whose drafts credit the source, then the groups of either Person, then both
Persons ``FOR UPDATE`` in id order. A role writer holds the Person row before
it writes, so it finished before the merge or finds the source gone. The
merge runs SERIALIZABLE, so a peer row that joined the source after
:func:`plan` read it fails the merge (``40001``, retried) instead of being
lost.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.people import groups, lifecycle, persons, roles
from backend.domain.projects import links as project_links
from backend.domain.projects.links import SourceLink
from backend.domain.people.role_rules import credit_promotable_as_alias, parse_person_aliases
from backend.domain.works import revisions

NAME_FIELDS = ("first_name", "last_name")
# Every profile column but the name, in the order the preview lists them.
OTHER_FIELDS = ("about", "image_url", "birth_date", "death_date", "link_wikipedia",
                "link_stanford_encyclopedia", "link_iep", "links_other")
_EXCERPT_CHARS = 200


class MergeRefused(Exception):
    """The terminal refusal of a merge request: ``status`` and ``result``."""

    def __init__(self, status: int, result: dict[str, Any]) -> None:
        super().__init__(result["code"])
        self.status = status
        self.result = result


@dataclass(frozen=True)
class Credit:
    """One role row's identity, and its printed name (None: none)."""

    work_id: str
    role_type: str
    manifestation_id: Optional[str]
    credit_name: Optional[str]

    @property
    def key(self) -> tuple[str, str, Optional[str]]:
        return self.work_id, self.role_type, self.manifestation_id

    def role(self, person_id: str) -> roles.Role:
        return roles.Role(self.work_id, person_id, self.role_type, self.manifestation_id)


@dataclass(frozen=True)
class PersonMergePlan:
    """Everything a merge of ``source_id`` into ``target_id`` would change, read in one snapshot."""

    source_id: str
    target_id: str
    source: dict[str, Any]                       # the profile rows (persons.person)
    target: dict[str, Any]
    credits_moved: tuple[Credit, ...]             # the source's, with no twin on the target
    # (the source's credit, the target's twin): the twin stays.
    credits_shared: tuple[tuple[Credit, Credit], ...]
    groups_added: tuple[str, ...]
    groups_shared: tuple[str, ...]
    filled: tuple[tuple[str, str], ...]           # (field, the source's value) for an empty target field
    dropped: tuple[tuple[str, str, str], ...]     # (field, the source's value, the target's)
    aliases: str                                  # the target's aliases after the merge
    aliases_added: tuple[str, ...]
    # (item, role type, whether the target holds that role there already,
    # the source's printed name that fills the target's empty one)
    drafts: tuple[tuple[str, str, bool, Optional[str]], ...]
    # Research Project links to the source, re-pointed to the target or collapsed into its equal link.
    project_links: tuple[SourceLink, ...] = ()

    @property
    def credit_fills(self) -> tuple[tuple[Credit, str], ...]:
        """The shared credits that take the source's printed name: (the target's twin, the name)."""
        return tuple((twin, mine.credit_name) for mine, twin in self.credits_shared
                     if twin.credit_name is None and mine.credit_name is not None)


_ISOLATION: LiteralString = "SELECT current_setting('transaction_isolation') AS level"
_DRAFT_ITEMS: LiteralString = """
SELECT DISTINCT item_id FROM prks.processing_item_roles
WHERE library_id = %(library_id)s AND person_id = %(source)s
"""
_LOCK_ITEMS: LiteralString = """
SELECT id FROM prks.processing_items
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C" FOR NO KEY UPDATE
"""
_LOCK_PAIR: LiteralString = """
SELECT id FROM prks.persons
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
ORDER BY id COLLATE "C" FOR UPDATE
"""
_CREDITS: LiteralString = """
SELECT work_id, role_type, manifestation_id, credit_name, person_id = %(target)s AS on_target
FROM prks.roles
WHERE library_id = %(library_id)s AND person_id = ANY(ARRAY[%(source)s, %(target)s])
ORDER BY work_id COLLATE "C", role_type COLLATE "C", manifestation_id COLLATE "C" NULLS FIRST
"""
_DRAFT_ROLES: LiteralString = """
SELECT item_id, role_type, bool_or(person_id = %(target)s) AS on_target,
       max(credit_name) FILTER (WHERE person_id = %(source)s) AS source_credit,
       max(credit_name) FILTER (WHERE person_id = %(target)s) AS target_credit
FROM prks.processing_item_roles
WHERE library_id = %(library_id)s AND person_id = ANY(ARRAY[%(source)s, %(target)s])
GROUP BY item_id, role_type
HAVING bool_or(person_id = %(source)s)
ORDER BY item_id COLLATE "C", role_type COLLATE "C"
"""
# A pure expression: it reads no table, so it has no Library to filter by.
_KEYS: LiteralString = """
SELECT prks.identity_key(text) AS key
FROM unnest(%(texts)s::text[]) WITH ORDINALITY AS given(text, n)
ORDER BY n
"""
_GROUP_NAMES: LiteralString = """
SELECT id, name FROM prks.person_groups WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""


def display_name(row: dict[str, Any]) -> str:
    return ("%s %s" % (str(row["first_name"]).strip(), str(row["last_name"]).strip())).strip()


def _keys(scope: LibraryScope, texts: list[str]) -> list[str]:
    if not texts:
        return []
    return [str(row["key"]) for row in scope.execute_unscoped(_KEYS, {"texts": texts})]


def _merged_aliases(scope: LibraryScope, target_name: str, target_aliases: str,
                    source_name: str, source_aliases: str) -> tuple[str, tuple[str, ...]]:
    """The target's aliases after the merge, and the ones it gains."""
    current = parse_person_aliases(target_aliases)
    offered = [name for name in [source_name] if credit_promotable_as_alias(name)]
    offered += parse_person_aliases(source_aliases)
    keys = _keys(scope, [target_name, *current, *offered])
    taken = set(keys[:1 + len(current)])
    added: list[str] = []
    for alias, key in zip(offered, keys[1 + len(current):]):
        if key and key not in taken:
            taken.add(key)
            added.append(alias)
    return ", ".join(current + added), tuple(added)


def plan(scope: LibraryScope, source_id: str, target_id: str) -> PersonMergePlan:
    """Validate and lock the pair and read the merge's plan; writes nothing.

    Raises :class:`MergeRefused`: ``MERGE_SAME_PERSON`` (400);
    ``PERSON_MERGED`` (409, with ``target_person_id``) when either id was
    merged away; ``ENTITY_NOT_FOUND`` (404, ``person_id``) when either is not
    a Person of this Library. Raises ``RuntimeError`` outside a SERIALIZABLE
    transaction.
    """
    level = scope.execute_unscoped(_ISOLATION).fetchone()
    if level is None or level["level"] != "serializable":
        raise RuntimeError("a Person merge runs SERIALIZABLE")
    if source_id == target_id:
        raise MergeRefused(400, {"code": "MERGE_SAME_PERSON", "person_id": source_id})
    pair = {"source": source_id, "target": target_id}
    items = sorted(str(row["item_id"]) for row in scope.execute(_DRAFT_ITEMS, pair))
    if items:
        scope.execute(_LOCK_ITEMS, {"ids": items}).fetchall()
    groups.lock_groups(scope, sorted(set(groups.groups_of_person(scope, source_id))
                                     | set(groups.groups_of_person(scope, target_id))))
    locked = {str(row["id"]) for row in scope.execute(_LOCK_PAIR, {"ids": [source_id, target_id]})}
    for person_id in (source_id, target_id):
        if person_id not in locked:
            refused = lifecycle.refusal_if_merged(scope, person_id)
            if refused is not None:
                raise MergeRefused(*refused)
            raise MergeRefused(404, {"code": "ENTITY_NOT_FOUND", "person_id": person_id})
    source = persons.person(scope, source_id)
    target = persons.person(scope, target_id)
    if source is None or target is None:  # pragma: no cover - both rows are locked above
        raise RuntimeError("a locked Person vanished")

    mine: dict[tuple[str, str, Optional[str]], Credit] = {}
    theirs: dict[tuple[str, str, Optional[str]], Credit] = {}
    for row in scope.execute(_CREDITS, pair):
        credit = Credit(str(row["work_id"]), str(row["role_type"]),
                        None if row["manifestation_id"] is None else str(row["manifestation_id"]),
                        None if row["credit_name"] is None else str(row["credit_name"]))
        (theirs if row["on_target"] else mine)[credit.key] = credit
    moved = tuple(credit for key, credit in mine.items() if key not in theirs)
    shared = tuple((credit, theirs[key]) for key, credit in mine.items() if key in theirs)

    source_groups = set(groups.groups_of_person(scope, source_id))
    target_groups = set(groups.groups_of_person(scope, target_id))

    filled: list[tuple[str, str]] = []
    dropped: list[tuple[str, str, str]] = []
    if not display_name(target) and display_name(source):
        filled.extend((name, str(source[name])) for name in NAME_FIELDS if str(source[name]))
    for name in OTHER_FIELDS:
        value, kept = str(source[name]), str(target[name])
        if value and not kept:
            filled.append((name, value))
        elif value and value != kept:
            dropped.append((name, value, kept))
    target_name = display_name({**target, **dict(filled)})
    aliases, added = _merged_aliases(scope, target_name, str(target["aliases"]),
                                     display_name(source), str(source["aliases"]))
    drafts = tuple((str(row["item_id"]), str(row["role_type"]), bool(row["on_target"]),
                    str(row["source_credit"]) if row["on_target"] and row["source_credit"]
                    and not row["target_credit"] else None)
                   for row in scope.execute(_DRAFT_ROLES, pair))
    return PersonMergePlan(
        source_id=source_id, target_id=target_id, source=source, target=target,
        credits_moved=moved, credits_shared=shared,
        groups_added=tuple(sorted(source_groups - target_groups)),
        groups_shared=tuple(sorted(source_groups & target_groups)),
        filled=tuple(filled), dropped=tuple(dropped), aliases=aliases, aliases_added=added,
        drafts=drafts,
        project_links=project_links.source_links(scope, "person_id", source_id, target_id),
    )


# -- the preview ------------------------------------------------------------------


def _plan_facts(plan: PersonMergePlan) -> dict[str, Any]:
    """What the user confirms: every value the merge reads."""
    def credit(c: Credit) -> list[Any]:
        return [c.work_id, c.role_type, c.manifestation_id, c.credit_name]

    profile = ("first_name", "last_name", "aliases", *OTHER_FIELDS)
    return {
        "source_id": plan.source_id, "target_id": plan.target_id,
        "source": {name: plan.source[name] for name in profile},
        "target": {name: plan.target[name] for name in profile},
        "credits_moved": [credit(c) for c in plan.credits_moved],
        "credits_shared": [[credit(a), credit(b)] for a, b in plan.credits_shared],
        "groups_added": list(plan.groups_added), "groups_shared": list(plan.groups_shared),
        "drafts": [list(d) for d in plan.drafts],
        "project_links": [list(item) for item in plan.project_links],
    }


def token(plan: PersonMergePlan) -> str:
    """The plan's fingerprint: a merge confirmed on one plan never applies another."""
    text = json.dumps(_plan_facts(plan), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(text.encode()).hexdigest()


def describe(scope: LibraryScope, plan: PersonMergePlan) -> dict[str, Any]:
    """The preview the user confirms: the plan with names and its :func:`token`."""
    named = {str(row["id"]): str(row["name"]) for row in scope.execute(
        _GROUP_NAMES, {"ids": [*plan.groups_added, *plan.groups_shared]})} \
        if plan.groups_added or plan.groups_shared else {}

    def person(person_id: str, row: dict[str, Any]) -> dict[str, Any]:
        return {"id": person_id, "name": display_name(row), "aliases": str(row["aliases"])}

    def group(group_id: str) -> dict[str, Any]:
        return {"id": group_id, "name": named.get(group_id, "")}

    return {
        "source": person(plan.source_id, plan.source),
        "target": person(plan.target_id, plan.target),
        "plan_token": token(plan),
        "credits": {"moved": len(plan.credits_moved), "shared": len(plan.credits_shared),
                    "works": len({c.work_id for c in plan.credits_moved}
                                 | {c.work_id for c, _ in plan.credits_shared})},
        "groups": {"added": [group(g) for g in plan.groups_added],
                   "shared": [group(g) for g in plan.groups_shared]},
        "aliases": {"added": list(plan.aliases_added), "after": plan.aliases},
        "fields": {"filled": [{"field": name, "value": value[:_EXCERPT_CHARS]} for name, value in plan.filled],
                   "dropped": [{"field": name, "value": value[:_EXCERPT_CHARS], "kept": kept[:_EXCERPT_CHARS]}
                               for name, value, kept in plan.dropped]},
        "drafts": len({draft[0] for draft in plan.drafts}),
    }


# -- the merge --------------------------------------------------------------------


_FILL_CREDITS: LiteralString = """
UPDATE prks.roles AS r SET credit_name = k.credit_name
FROM unnest(%(work_ids)s::text[], %(role_types)s::text[], %(manifestation_ids)s::text[],
            %(credit_names)s::text[]) AS k(work_id, role_type, manifestation_id, credit_name)
WHERE r.library_id = %(library_id)s AND r.person_id = %(target)s AND r.work_id = k.work_id
  AND r.role_type = k.role_type AND r.manifestation_id IS NOT DISTINCT FROM k.manifestation_id
"""
_DROP_SHARED_CREDITS: LiteralString = """
DELETE FROM prks.roles AS r
USING unnest(%(work_ids)s::text[], %(role_types)s::text[], %(manifestation_ids)s::text[])
      AS k(work_id, role_type, manifestation_id)
WHERE r.library_id = %(library_id)s AND r.person_id = %(source)s AND r.work_id = k.work_id
  AND r.role_type = k.role_type AND r.manifestation_id IS NOT DISTINCT FROM k.manifestation_id
"""
_MOVE_CREDITS: LiteralString = """
UPDATE prks.roles SET person_id = %(target)s
WHERE library_id = %(library_id)s AND person_id = %(source)s
"""
_FILL_DRAFT_CREDITS: LiteralString = """
UPDATE prks.processing_item_roles AS r SET credit_name = k.credit_name
FROM unnest(%(item_ids)s::text[], %(role_types)s::text[], %(credit_names)s::text[])
     AS k(item_id, role_type, credit_name)
WHERE r.library_id = %(library_id)s AND r.person_id = %(target)s AND r.item_id = k.item_id
  AND r.role_type = k.role_type
"""
_DROP_SHARED_DRAFT_ROLES: LiteralString = """
DELETE FROM prks.processing_item_roles AS r
USING unnest(%(item_ids)s::text[], %(role_types)s::text[]) AS k(item_id, role_type)
WHERE r.library_id = %(library_id)s AND r.person_id = %(source)s AND r.item_id = k.item_id
  AND r.role_type = k.role_type
"""
_MOVE_DRAFT_ROLES: LiteralString = """
UPDATE prks.processing_item_roles SET person_id = %(target)s
WHERE library_id = %(library_id)s AND person_id = %(source)s
"""
_BUMP_ITEMS: LiteralString = """
UPDATE prks.processing_items SET revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])
"""


def apply(scope: LibraryScope, source_id: str, target_id: str, plan_token: str,
) -> dict[str, Any]:
    """Merge ``source_id`` into ``target_id`` as the user confirmed it; the result fields.

    Raises :class:`MergeRefused`: :func:`plan`'s refusals;
    ``MERGE_PLAN_CHANGED`` (409, with the new ``plan_token``) when the plan
    is no longer the one confirmed; ``MERGE_LINK_NOTE_TOO_LONG`` (400) when
    two Research Project links would join notes past a link note's limit.
    """
    found = plan(scope, source_id, target_id)
    pair = {"person_id": source_id, "target_person_id": target_id}
    current = token(found)
    if plan_token != current:
        raise MergeRefused(409, {"code": "MERGE_PLAN_CHANGED", **pair, "plan_token": current})
    if found.project_links and (long := project_links.long_note(scope, "person_id", source_id, target_id)):
        raise MergeRefused(400, {"code": "MERGE_LINK_NOTE_TOO_LONG", **pair, **long})
    _write(scope, found)
    return {**pair, "credits_moved": len(found.credits_moved)}


def _credit_keys(credits: list[Credit]) -> dict[str, list[Any]]:
    return {"work_ids": [c.work_id for c in credits], "role_types": [c.role_type for c in credits],
            "manifestation_ids": [c.manifestation_id for c in credits]}


def _advance_all(scope: LibraryScope, scopes: list[tuple[str, str]]) -> None:
    revisions.lock_many(scope, scopes)
    revisions.advance_many(scope, scopes)


def _write(scope: LibraryScope, plan: PersonMergePlan) -> None:
    from backend.domain.search import refresh as search_refresh

    source, target = plan.source_id, plan.target_id
    pair = {"source": source, "target": target}
    lifecycle.mark_merged(scope, source, target)
    # Credits: a shared one stays the target's; the rest are re-pointed.
    if plan.credit_fills:
        scope.execute(_FILL_CREDITS, {**pair, **_credit_keys([twin for twin, _ in plan.credit_fills]),
                                      "credit_names": [name for _, name in plan.credit_fills]})
    if plan.credits_shared:
        scope.execute(_DROP_SHARED_CREDITS, {**pair, **_credit_keys([mine for mine, _ in plan.credits_shared])})
    scope.execute(_MOVE_CREDITS, pair)
    _advance_all(scope, [c.role(target).revision_scope() for c in plan.credits_moved]
                 + [twin.role(target).revision_scope() for twin, _ in plan.credit_fills])
    for group_id in plan.groups_added:
        groups.set_member(scope, group_id, target, True)
    if plan.drafts:
        fills = [(item_id, role_type, name) for item_id, role_type, _, name in plan.drafts if name is not None]
        if fills:
            scope.execute(_FILL_DRAFT_CREDITS, {**pair, "item_ids": [item for item, _, _ in fills],
                                                "role_types": [role for _, role, _ in fills],
                                                "credit_names": [name for _, _, name in fills]})
        shared = [(item_id, role_type) for item_id, role_type, on_target, _ in plan.drafts if on_target]
        if shared:
            scope.execute(_DROP_SHARED_DRAFT_ROLES, {**pair, "item_ids": [item for item, _ in shared],
                                                     "role_types": [role for _, role in shared]})
        scope.execute(_MOVE_DRAFT_ROLES, pair)
        scope.execute(_BUMP_ITEMS, {"ids": sorted({draft[0] for draft in plan.drafts})})
    for name, value in plan.filled:
        persons.set_field(scope, target, name, value)
    persons.set_field(scope, target, "aliases", plan.aliases)
    if plan.project_links:
        project_links.move_person(scope, source, target)
    # The source holds no credit now: the protected delete removes its
    # memberships and aliases and tombstones its scopes.
    deleted, linked = persons.delete_person(scope, source)
    if not deleted or linked:  # pragma: no cover - plan holds the row and the credits moved above
        raise RuntimeError("the merged Person could not be deleted")
    search_refresh.refresh_person_works(scope, target)
