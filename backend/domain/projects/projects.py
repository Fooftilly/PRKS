"""Research Projects: the catalog, the detail read and the Project's own fields (#315).

**Locks.** Every writer of a Project's structure (a question created, moved,
reordered or deleted; a link added) and every field edit holds the Project
row ``FOR NO KEY UPDATE`` first (:func:`lock`), so the order, the size bounds
and the parent checks it reads stay true until COMMIT. A Project delete holds
it ``FOR UPDATE``.

**Revisions.** A Project's ``revision`` starts at 0 and advances by one on
every change of its own fields. An edit names the revision its form opened
on; any other is ``revision_conflict`` (409), so a stale form never replaces
a save made elsewhere. Questions and links do not advance it.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.projects import rules
from backend.domain.projects.rules import ProjectError

NOT_FOUND = ("not_found", "Research Project not found.", 404)
CHANGED_ELSEWHERE = ("revision_conflict",
                     "This Research Project changed in another tab or on another device after you started editing.",
                     409)

# ASCII case folded, then the id: the order every PRKS catalog uses.
_TITLE_ORDER: LiteralString = (
    "translate(p.title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE \"C\","
    " p.id COLLATE \"C\""
)
_COLUMNS: LiteralString = """
p.id, p.title, p.purpose, p.description, p.scope, p.state, p.revision,
to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
"""
_CATALOG_SQL: LiteralString = """
WITH q AS (
  SELECT project_id,
         count(*) FILTER (WHERE kind = 'question') AS question_count,
         count(*) FILTER (WHERE kind = 'question' AND state IN ('open', 'partly_answered')) AS open_question_count,
         count(*) FILTER (WHERE kind = 'open_problem') AS open_problem_count
  FROM prks.research_questions WHERE library_id = %(library_id)s GROUP BY project_id
), l AS (
  SELECT project_id, count(*) AS link_count
  FROM prks.research_project_links WHERE library_id = %(library_id)s GROUP BY project_id
)
SELECT p.id, p.title, p.purpose, p.state, p.revision,
       COALESCE(q.question_count, 0) AS question_count,
       COALESCE(q.open_question_count, 0) AS open_question_count,
       COALESCE(q.open_problem_count, 0) AS open_problem_count,
       COALESCE(l.link_count, 0) AS link_count,
       to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
       to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
FROM prks.research_projects p
LEFT JOIN q ON q.project_id = p.id
LEFT JOIN l ON l.project_id = p.id
WHERE p.library_id = %(library_id)s
ORDER BY """ + _TITLE_ORDER
_ROW_SQL: LiteralString = (
    "SELECT " + _COLUMNS + " FROM prks.research_projects p"
    " WHERE p.library_id = %(library_id)s AND p.id = %(project_id)s"
)
_LOCK_SQL: LiteralString = """
SELECT revision FROM prks.research_projects
WHERE library_id = %(library_id)s AND id = %(project_id)s FOR NO KEY UPDATE
"""
_LOCK_KEY_SQL: LiteralString = """
SELECT revision FROM prks.research_projects
WHERE library_id = %(library_id)s AND id = %(project_id)s FOR UPDATE
"""
_INSERT_SQL: LiteralString = """
INSERT INTO prks.research_projects (library_id, id, title, purpose, description, scope, state)
VALUES (%(library_id)s, %(project_id)s, %(title)s, %(purpose)s, %(description)s, %(scope)s, %(state)s)
"""
_FIELDS_SQL: LiteralString = """
SELECT title, purpose, description, scope, state FROM prks.research_projects
WHERE library_id = %(library_id)s AND id = %(project_id)s
"""
_UPDATE_SQL: LiteralString = """
UPDATE prks.research_projects
SET title = %(title)s, purpose = %(purpose)s, description = %(description)s, scope = %(scope)s,
    state = %(state)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(project_id)s
"""
_DELETE_SQL: LiteralString = (
    "DELETE FROM prks.research_projects WHERE library_id = %(library_id)s AND id = %(project_id)s"
)


def refuse(rule: tuple[str, str, int]) -> ProjectError:
    return ProjectError(*rule)


def usable(entity_id: str) -> bool:
    # PostgreSQL text cannot hold NUL; no stored id does.
    return bool(entity_id) and "\x00" not in entity_id


def lock(scope: LibraryScope, project_id: str, *, key: bool = False) -> int:
    """Hold the Project (``FOR UPDATE`` when ``key``); its revision. Refuses a missing one."""
    found = None
    if usable(project_id):
        found = scope.execute(_LOCK_KEY_SQL if key else _LOCK_SQL, {"project_id": project_id}).fetchone()
    if found is None:
        raise refuse(NOT_FOUND)
    return int(found["revision"])


def catalog(scope: LibraryScope) -> list[dict[str, Any]]:
    """Every Project by title, with its question and link counts."""
    return [dict(row) for row in scope.execute(_CATALOG_SQL)]


def row(scope: LibraryScope, project_id: str) -> Optional[dict[str, Any]]:
    if not usable(project_id):
        return None
    found = scope.execute(_ROW_SQL, {"project_id": project_id}).fetchone()
    return None if found is None else dict(found)


def detail(scope: LibraryScope, project_id: str) -> Optional[dict[str, Any]]:
    """The Project with its questions and links; None when absent."""
    from backend.domain.projects import links, questions

    item = row(scope, project_id)
    if item is None:
        return None
    item["questions"] = questions.of_project(scope, project_id)
    item["links"] = links.of_project(scope, project_id)
    return item


def detail_or_refuse(scope: LibraryScope, project_id: str) -> dict[str, Any]:
    item = detail(scope, project_id)
    if item is None:
        raise refuse(NOT_FOUND)
    return item


def create(scope: LibraryScope, project_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    """A new Project from ``fields`` (``title`` required); its detail."""
    values = {name: rules.project_field(name, fields[name]) for name in rules.PROJECT_FIELDS if name in fields}
    if "title" not in values:
        raise ProjectError("invalid_title", "Title is required.")
    values = {"purpose": "", "description": "", "scope": "", "state": "active", **values}
    scope.execute(_INSERT_SQL, {"project_id": project_id, **values})
    return detail_or_refuse(scope, project_id)


def update(scope: LibraryScope, project_id: str, base_revision: Any, fields: dict[str, Any]) -> dict[str, Any]:
    """Change the fields given, on the revision the editor opened; its detail."""
    base = rules.base_revision(base_revision)
    changes = {name: rules.project_field(name, fields[name]) for name in rules.PROJECT_FIELDS if name in fields}
    if not changes:
        raise ProjectError("nothing_to_update", "Nothing to update.")
    revision = lock(scope, project_id)
    if base != revision:
        raise refuse(CHANGED_ELSEWHERE)
    current = scope.execute(_FIELDS_SQL, {"project_id": project_id}).fetchone()
    assert current is not None
    after = {**dict(current), **changes}
    if after != dict(current):
        scope.execute(_UPDATE_SQL, {"project_id": project_id, **after})
    return detail_or_refuse(scope, project_id)


def delete(scope: LibraryScope, project_id: str) -> None:
    """Delete the Project with its questions and links; never a record they name."""
    lock(scope, project_id, key=True)
    scope.execute(_DELETE_SQL, {"project_id": project_id})
