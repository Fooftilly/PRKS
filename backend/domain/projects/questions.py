"""Research questions and open problems of a Project (#315).

A question belongs to one Project and may have a parent in the same Project
(a subquestion). The parent chain is acyclic: a move checks it under the
Project lock. Deleting a question deletes its subquestions and the links of
each. ``order_index`` orders a Project's questions as one list; a client
draws the tree from it and ``parent_question_id``. A reorder changes the
order of the questions under one parent and keeps the places they hold in
the list. A reorder may name a kind: then the list holds only the questions
of that kind under the parent. A move puts one question after another of
its list, or first, and needs no base: it reads the list under the Project
lock.

A question's ``revision`` starts at 0 and advances by one on every change of
its fields. An edit names the revision it opened on; any other is
``revision_conflict`` (409).
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.projects import projects, rules
from backend.domain.projects.rules import ProjectError

NOT_FOUND = ("question_not_found", "Question not found.", 404)
PARENT_NOT_FOUND = ("parent_not_found", "The parent question is not in this Research Project.", 400)
CYCLE = ("parent_cycle", "A question cannot be placed under itself or one of its subquestions.", 409)
TOO_MANY = ("too_many_questions", "This Research Project has the maximum number of questions.", 409)
CHANGED_ELSEWHERE = ("revision_conflict",
                     "This question changed in another tab or on another device after you started editing.", 409)
BAD_ORDER = ("invalid_order", "The new order must name each question of the base order once.", 400)
ORDER_CHANGED = ("order_changed", "The order of the questions changed in another place.", 409)

_COLUMNS: LiteralString = """
q.id, q.parent_question_id, q.kind, q.statement, q.notes, q.state, q.resolution, q.order_index, q.revision,
to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
to_char(q.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
"""
_OF_PROJECT_SQL: LiteralString = (
    "SELECT " + _COLUMNS + " FROM prks.research_questions q"
    " WHERE q.library_id = %(library_id)s AND q.project_id = %(project_id)s"
    " ORDER BY q.order_index, q.id COLLATE \"C\""
)
_ONE_SQL: LiteralString = (
    "SELECT " + _COLUMNS + " FROM prks.research_questions q"
    " WHERE q.library_id = %(library_id)s AND q.project_id = %(project_id)s AND q.id = %(question_id)s"
)
_SIBLINGS_SQL: LiteralString = """
SELECT id, order_index FROM prks.research_questions
WHERE library_id = %(library_id)s AND project_id = %(project_id)s
  AND parent_question_id IS NOT DISTINCT FROM %(parent_question_id)s
  AND (%(kind)s::text IS NULL OR kind = %(kind)s::text)
ORDER BY order_index, id COLLATE "C"
"""
_PARENTS_SQL: LiteralString = """
SELECT id, parent_question_id FROM prks.research_questions
WHERE library_id = %(library_id)s AND project_id = %(project_id)s
ORDER BY order_index, id COLLATE "C"
"""
_COUNT_SQL: LiteralString = """
SELECT count(*) AS n, COALESCE(max(order_index) + 1, 0) AS next_index FROM prks.research_questions
WHERE library_id = %(library_id)s AND project_id = %(project_id)s
"""
_INSERT_SQL: LiteralString = """
INSERT INTO prks.research_questions
  (library_id, id, project_id, parent_question_id, kind, statement, notes, state, resolution, order_index)
VALUES (%(library_id)s, %(question_id)s, %(project_id)s, %(parent_question_id)s, %(kind)s, %(statement)s,
        %(notes)s, %(state)s, %(resolution)s, %(order_index)s)
ON CONFLICT (id) DO NOTHING
RETURNING id
"""
_UPDATE_SQL: LiteralString = """
UPDATE prks.research_questions
SET parent_question_id = %(parent_question_id)s, kind = %(kind)s, statement = %(statement)s, notes = %(notes)s,
    state = %(state)s, resolution = %(resolution)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(question_id)s
"""
_ORDER_SQL: LiteralString = """
UPDATE prks.research_questions q SET order_index = o.order_index
FROM unnest(%(ids)s::text[], %(places)s::integer[]) AS o(id, order_index)
WHERE q.library_id = %(library_id)s AND q.project_id = %(project_id)s AND q.id = o.id
  AND q.order_index <> o.order_index
"""
_DELETE_SQL: LiteralString = """
DELETE FROM prks.research_questions
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(question_id)s
"""

_DEFAULTS = {"notes": "", "state": "open", "resolution": "", "parent_question_id": None}


def of_project(scope: LibraryScope, project_id: str) -> list[dict[str, Any]]:
    return [dict(row) for row in scope.execute(_OF_PROJECT_SQL, {"project_id": project_id})]


def one(scope: LibraryScope, project_id: str, question_id: str) -> Optional[dict[str, Any]]:
    if not projects.usable(question_id):
        return None
    found = scope.execute(_ONE_SQL, {"project_id": project_id, "question_id": question_id}).fetchone()
    return None if found is None else dict(found)


def _is_id_list(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(i, str) for i in value)


def _parents(scope: LibraryScope, project_id: str) -> dict[str, Optional[str]]:
    return {str(r["id"]): r["parent_question_id"] for r in scope.execute(_PARENTS_SQL, {"project_id": project_id})}


def _check_parent(parents: dict[str, Optional[str]], question_id: Optional[str], parent_id: Optional[str]) -> None:
    if parent_id is None:
        return
    if parent_id not in parents:
        raise projects.refuse(PARENT_NOT_FOUND)
    seen: set[str] = set()
    at: Optional[str] = parent_id
    while at is not None and at not in seen:
        if at == question_id:
            raise projects.refuse(CYCLE)
        seen.add(at)
        at = parents.get(at)


def new_values(fields: dict[str, Any]) -> dict[str, Any]:
    """The stored fields of a new question from ``fields`` (``statement`` required)."""
    values = {name: rules.question_field(name, fields[name]) for name in rules.QUESTION_FIELDS if name in fields}
    if "statement" not in values:
        raise ProjectError("invalid_statement", "Statement is required.")
    return {**_DEFAULTS, "kind": "question", **values}


def add(scope: LibraryScope, project_id: str, question_id: str, values: dict[str, Any]) -> bool:
    """Store a new question at the end of the Project's list. The caller holds the Project.

    False when the Project already holds the id. Raises
    :class:`~backend.domain.projects.projects.ForeignId` for an id held elsewhere.
    """
    if one(scope, project_id, question_id) is not None:
        return False
    counts = scope.execute(_COUNT_SQL, {"project_id": project_id}).fetchone()
    assert counts is not None
    if int(counts["n"]) >= rules.QUESTIONS_MAX:
        raise projects.refuse(TOO_MANY)
    _check_parent(_parents(scope, project_id), None, values["parent_question_id"])
    stored = scope.execute(_INSERT_SQL, {"project_id": project_id, "question_id": question_id,
                                         "order_index": int(counts["next_index"]), **values}).fetchone()
    if stored is None:
        raise projects.ForeignId(question_id)
    return True


def create(scope: LibraryScope, project_id: str, question_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    """A new question at the end of the Project's list; the new question.

    The request ledger keeps this answer for a replay, so it holds the
    question only, never the Project.
    """
    values = new_values(fields)
    projects.lock(scope, project_id)
    add(scope, project_id, question_id, values)
    created = one(scope, project_id, question_id)
    assert created is not None
    return created


_NAMES = ("parent_question_id", "kind", "statement", "notes", "state", "resolution")


def changes_of(fields: dict[str, Any]) -> dict[str, Any]:
    """The canonical value of each question field ``fields`` names; refuses none."""
    changes = {name: rules.question_field(name, fields[name]) for name in rules.QUESTION_FIELDS if name in fields}
    if not changes:
        raise ProjectError("nothing_to_update", "Nothing to update.")
    return changes


def differs(current: dict[str, Any], changes: dict[str, Any]) -> bool:
    return any(current[name] != value for name, value in changes.items())


def write(scope: LibraryScope, project_id: str, current: dict[str, Any], changes: dict[str, Any]) -> bool:
    """Apply ``changes`` to the question read as ``current``; True when it changed.

    The caller holds the Project. Refuses a parent outside the Project or
    under the question itself.
    """
    if not differs(current, changes):
        return False
    question_id = str(current["id"])
    after = {**{name: current[name] for name in _NAMES}, **changes}
    if after["parent_question_id"] != current["parent_question_id"]:
        _check_parent(_parents(scope, project_id), question_id, after["parent_question_id"])
    scope.execute(_UPDATE_SQL, {"project_id": project_id, "question_id": question_id, **after})
    return True


def update(scope: LibraryScope, project_id: str, question_id: str, base_revision: Any,
           fields: dict[str, Any]) -> dict[str, Any]:
    """Change the fields given, on the revision the editor opened; the Project's detail."""
    base = rules.base_revision(base_revision)
    changes = changes_of(fields)
    projects.lock(scope, project_id)
    current = one(scope, project_id, question_id)
    if current is None:
        raise projects.refuse(NOT_FOUND)
    if base != int(current["revision"]):
        raise projects.refuse(CHANGED_ELSEWHERE)
    write(scope, project_id, current, changes)
    return projects.detail_or_refuse(scope, project_id)


def move(scope: LibraryScope, project_id: str, question_id: str, after_id: Optional[str],
         kind: Optional[str]) -> bool:
    """Put the question after ``after_id`` in its list, or first; True when the order changed.

    The list is the questions under the question's parent, of ``kind`` when
    given. The caller holds the Project. Refuses (``order_changed``) when the
    list does not hold both questions.
    """
    current = one(scope, project_id, question_id)
    if current is None:
        raise projects.refuse(NOT_FOUND)
    siblings = scope.execute(_SIBLINGS_SQL, {"project_id": project_id, "kind": kind,
                                             "parent_question_id": current["parent_question_id"]}).fetchall()
    ids = [str(row["id"]) for row in siblings]
    if question_id not in ids or (after_id is not None and after_id not in ids):
        raise projects.refuse(ORDER_CHANGED)
    rest = [i for i in ids if i != question_id]
    at = 0 if after_id is None else rest.index(after_id) + 1
    desired = rest[:at] + [question_id] + rest[at:]
    if desired == ids:
        return False
    places = [int(row["order_index"]) for row in siblings]
    scope.execute(_ORDER_SQL, {"project_id": project_id, "ids": desired, "places": places})
    return True


def reorder(scope: LibraryScope, project_id: str, parent_id: Any, kind: Any, question_ids: Any,
            base_question_ids: Any) -> dict[str, Any]:
    """Put the questions under ``parent_id`` (None: the top level), of ``kind`` when given, in the order given.

    ``base_question_ids`` is that list as the client showed it, and the new
    order names each of its questions once. When the current list is another
    one, the answer is ``order_changed``, unless it already is the new order.
    """
    if parent_id is not None and not isinstance(parent_id, str):
        raise projects.refuse(BAD_ORDER)
    if kind is not None:
        kind = rules.question_field("kind", kind)
    if (not _is_id_list(question_ids) or not _is_id_list(base_question_ids)
            or len(set(question_ids)) != len(question_ids) or sorted(question_ids) != sorted(base_question_ids)):
        raise projects.refuse(BAD_ORDER)
    projects.lock(scope, project_id)
    if parent_id is not None and one(scope, project_id, parent_id) is None:
        raise projects.refuse(PARENT_NOT_FOUND)
    siblings = scope.execute(_SIBLINGS_SQL, {"project_id": project_id, "parent_question_id": parent_id,
                                             "kind": kind}).fetchall()
    current = [str(row["id"]) for row in siblings]
    if current != question_ids:
        if current != base_question_ids:
            raise projects.refuse(ORDER_CHANGED)
        places = [int(row["order_index"]) for row in siblings]
        scope.execute(_ORDER_SQL, {"project_id": project_id, "ids": question_ids, "places": places})
    return projects.detail_or_refuse(scope, project_id)


def remove(scope: LibraryScope, project_id: str, question_id: str) -> bool:
    """Delete the question, its subquestions and their links; False when it is gone. The caller holds the Project."""
    if one(scope, project_id, question_id) is None:
        return False
    scope.execute(_DELETE_SQL, {"project_id": project_id, "question_id": question_id})
    return True


def delete(scope: LibraryScope, project_id: str, question_id: str) -> dict[str, Any]:
    """Delete the question, its subquestions and their links; the Project's detail."""
    projects.lock(scope, project_id)
    if not remove(scope, project_id, question_id):
        raise projects.refuse(NOT_FOUND)
    return projects.detail_or_refuse(scope, project_id)
