"""Research questions and open problems of a Project (#315).

A question belongs to one Project and may have a parent in the same Project
(a subquestion). The parent chain is acyclic: a move checks it under the
Project lock. Deleting a question deletes its subquestions and the links of
each. ``order_index`` orders a Project's questions as one list; a client
draws the tree from it and ``parent_question_id``.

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
BAD_ORDER = ("invalid_order", "The order must list every question of the Research Project once.", 400)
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
"""
_UPDATE_SQL: LiteralString = """
UPDATE prks.research_questions
SET parent_question_id = %(parent_question_id)s, kind = %(kind)s, statement = %(statement)s, notes = %(notes)s,
    state = %(state)s, resolution = %(resolution)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(question_id)s
"""
_ORDER_SQL: LiteralString = """
UPDATE prks.research_questions q SET order_index = o.ordinality - 1
FROM unnest(%(ids)s::text[]) WITH ORDINALITY AS o(id, ordinality)
WHERE q.library_id = %(library_id)s AND q.project_id = %(project_id)s AND q.id = o.id
  AND q.order_index <> o.ordinality - 1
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


def create(scope: LibraryScope, project_id: str, question_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    """A new question at the end of the Project's list; the Project's detail."""
    values = {name: rules.question_field(name, fields[name]) for name in rules.QUESTION_FIELDS if name in fields}
    if "statement" not in values:
        raise ProjectError("invalid_statement", "Statement is required.")
    values = {**_DEFAULTS, "kind": "question", **values}
    projects.lock(scope, project_id)
    counts = scope.execute(_COUNT_SQL, {"project_id": project_id}).fetchone()
    assert counts is not None
    if int(counts["n"]) >= rules.QUESTIONS_MAX:
        raise projects.refuse(TOO_MANY)
    _check_parent(_parents(scope, project_id), None, values["parent_question_id"])
    scope.execute(_INSERT_SQL, {"project_id": project_id, "question_id": question_id,
                                "order_index": int(counts["next_index"]), **values})
    return projects.detail_or_refuse(scope, project_id)


def update(scope: LibraryScope, project_id: str, question_id: str, base_revision: Any,
           fields: dict[str, Any]) -> dict[str, Any]:
    """Change the fields given, on the revision the editor opened; the Project's detail."""
    base = rules.base_revision(base_revision)
    changes = {name: rules.question_field(name, fields[name]) for name in rules.QUESTION_FIELDS if name in fields}
    if not changes:
        raise ProjectError("nothing_to_update", "Nothing to update.")
    projects.lock(scope, project_id)
    current = one(scope, project_id, question_id)
    if current is None:
        raise projects.refuse(NOT_FOUND)
    if base != int(current["revision"]):
        raise projects.refuse(CHANGED_ELSEWHERE)
    names = ("parent_question_id", "kind", "statement", "notes", "state", "resolution")
    before = {name: current[name] for name in names}
    after = {**before, **changes}
    if after["parent_question_id"] != before["parent_question_id"]:
        _check_parent(_parents(scope, project_id), question_id, after["parent_question_id"])
    if after != before:
        scope.execute(_UPDATE_SQL, {"project_id": project_id, "question_id": question_id, **after})
    return projects.detail_or_refuse(scope, project_id)


def reorder(scope: LibraryScope, project_id: str, question_ids: Any, base_question_ids: Any) -> dict[str, Any]:
    """Put the Project's questions in the order given, which names each exactly once.

    ``base_question_ids`` is the order the client showed. Another current
    order is ``order_changed``, unless it already is the order given.
    """
    if not _is_id_list(question_ids) or not _is_id_list(base_question_ids):
        raise projects.refuse(BAD_ORDER)
    projects.lock(scope, project_id)
    current = list(_parents(scope, project_id))
    if len(set(question_ids)) != len(question_ids) or set(question_ids) != set(current):
        raise projects.refuse(BAD_ORDER)
    if current != question_ids and current != base_question_ids:
        raise projects.refuse(ORDER_CHANGED)
    scope.execute(_ORDER_SQL, {"project_id": project_id, "ids": question_ids})
    return projects.detail_or_refuse(scope, project_id)


def delete(scope: LibraryScope, project_id: str, question_id: str) -> dict[str, Any]:
    """Delete the question, its subquestions and their links; the Project's detail."""
    projects.lock(scope, project_id)
    if one(scope, project_id, question_id) is None:
        raise projects.refuse(NOT_FOUND)
    scope.execute(_DELETE_SQL, {"project_id": project_id, "question_id": question_id})
    return projects.detail_or_refuse(scope, project_id)
