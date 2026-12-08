"""The Research Project operations for one actor: what ``backend/api/projects.py`` calls (#315).

A read runs in one :func:`~backend.domain.identity.library_scope.library_query`
snapshot (``READ_LIBRARY``); a write is one
:func:`~backend.domain.identity.library_scope.library_command` transaction
needing ``EDIT_LIBRARY``, fenced by maintenance and the epoch. A create is
keyed (``request_outcomes.keyed``): the same request key answers the first
create. Writes that add or rekey a link run SERIALIZABLE (see ``links``). Refusals are
:class:`~backend.domain.projects.rules.ProjectError` and ``AccessRefused``.
"""

from __future__ import annotations

from typing import Any, Callable, Optional, TypeVar

from backend.db.database import Database, Isolation
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.projects import links, projects, questions
from backend.domain.request_outcomes import RequestKey

T = TypeVar("T")

PROJECT_PREFIX = "RP"
QUESTION_PREFIX = "RQ"
LINK_PREFIX = "RL"


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T], *,
             serializable: bool = False) -> T:
    isolation = Isolation.SERIALIZABLE if serializable else Isolation.READ_COMMITTED
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn, isolation=isolation)


def _keyed(db: Database, ctx: RequestContext, key: RequestKey,
           run: Callable[[LibraryScope], dict[str, Any]]) -> dict[str, Any]:
    from backend.domain import request_outcomes

    return _command(db, ctx, lambda scope: request_outcomes.keyed(scope, ctx, key, run))


def _id(value: Optional[str]) -> str:
    return (value or "").strip()


def catalog(db: Database, ctx: RequestContext) -> list[dict[str, Any]]:
    return library_query(db, ctx, projects.catalog)


def detail(db: Database, ctx: RequestContext, project_id: Optional[str]) -> Optional[dict[str, Any]]:
    pid = _id(project_id)
    if not pid:
        return None
    return library_query(db, ctx, lambda scope: projects.detail(scope, pid))


def references(db: Database, ctx: RequestContext, target_type: str, target_id: str) -> list[dict[str, Any]]:
    return library_query(db, ctx, lambda scope: links.references(scope, target_type, _id(target_id)))


def graph_layer(db: Database, ctx: RequestContext) -> dict[str, Any]:
    """The Projects layer of the Research Graph; raises ``GraphTooLargeError`` past the graph's bounds."""
    from backend.domain.projects import graph

    return library_query(db, ctx, graph.layer)


def create(db: Database, ctx: RequestContext, fields: dict[str, Any], key: RequestKey) -> dict[str, Any]:
    project_id = generate(PROJECT_PREFIX)
    return _keyed(db, ctx, key, lambda scope: projects.create(scope, project_id, fields))


def update(db: Database, ctx: RequestContext, project_id: Optional[str], base_revision: Any,
           fields: dict[str, Any]) -> dict[str, Any]:
    pid = _id(project_id)
    return _command(db, ctx, lambda scope: projects.update(scope, pid, base_revision, fields))


def delete(db: Database, ctx: RequestContext, project_id: Optional[str]) -> None:
    pid = _id(project_id)
    _command(db, ctx, lambda scope: projects.delete(scope, pid))


def create_question(db: Database, ctx: RequestContext, project_id: Optional[str], fields: dict[str, Any],
                    key: RequestKey) -> dict[str, Any]:
    pid, question_id = _id(project_id), generate(QUESTION_PREFIX)
    return _keyed(db, ctx, key, lambda scope: questions.create(scope, pid, question_id, fields))


def update_question(db: Database, ctx: RequestContext, project_id: Optional[str], question_id: Optional[str],
                    base_revision: Any, fields: dict[str, Any]) -> dict[str, Any]:
    pid, qid = _id(project_id), _id(question_id)
    return _command(db, ctx, lambda scope: questions.update(scope, pid, qid, base_revision, fields))


def reorder_questions(db: Database, ctx: RequestContext, project_id: Optional[str], parent_question_id: Any,
                      kind: Any, question_ids: Any, base_question_ids: Any) -> dict[str, Any]:
    pid = _id(project_id)
    return _command(db, ctx, lambda scope: questions.reorder(scope, pid, parent_question_id, kind, question_ids,
                                                             base_question_ids))


def delete_question(db: Database, ctx: RequestContext, project_id: Optional[str],
                    question_id: Optional[str]) -> dict[str, Any]:
    pid, qid = _id(project_id), _id(question_id)
    return _command(db, ctx, lambda scope: questions.delete(scope, pid, qid))


def add_link(db: Database, ctx: RequestContext, project_id: Optional[str],
             body: dict[str, Any]) -> tuple[bool, dict[str, Any]]:
    pid, link_id = _id(project_id), generate(LINK_PREFIX)
    return _command(db, ctx, lambda scope: links.add(scope, pid, link_id, body), serializable=True)


def update_link(db: Database, ctx: RequestContext, project_id: Optional[str], link_id: Optional[str],
                base_revision: Any, body: dict[str, Any]) -> dict[str, Any]:
    pid, lid = _id(project_id), _id(link_id)
    return _command(db, ctx, lambda scope: links.update(scope, pid, lid, base_revision, body), serializable=True)


def delete_link(db: Database, ctx: RequestContext, project_id: Optional[str],
                link_id: Optional[str]) -> dict[str, Any]:
    pid, lid = _id(project_id), _id(link_id)
    return _command(db, ctx, lambda scope: links.delete(scope, pid, lid))
