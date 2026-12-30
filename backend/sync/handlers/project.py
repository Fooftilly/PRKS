"""The Research Project operations on PostgreSQL (#315).

Validated by ``backend/domain/projects/sync_rules.py`` and decided by
:mod:`backend.domain.projects.operations`, result for result.

Creation is construction: the id is client-minted, and a create of an id
the Project already holds acknowledges it (``changed: false``). An id held
elsewhere is refused unledgered, as for a Position.

Isolation (§7.1): ``research_project_links`` is a peer table of the Work
and Person merges, so an add and a link edit run SERIALIZABLE. Every other
operation runs READ COMMITTED behind the Project's row lock.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Callable, Optional

from backend.db.database import Isolation
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.projects import operations, projects
from backend.domain.projects import sync_rules as rules
from backend.sync.families import STALE, Environment, FamilyHandler, Result

Decide = Callable[[LibraryScope, dict[str, Any]], Result]


def _family(validate: Callable[[dict[str, Any]], None], decide: Decide,
            isolation: Isolation = Isolation.READ_COMMITTED,
            refusals: frozenset[str] = frozenset()) -> FamilyHandler:
    def apply(scope: LibraryScope, op: dict[str, Any], received_at: datetime, env: Environment) -> Result:
        del received_at, env
        try:
            return decide(scope, op)
        except projects.ForeignId:
            # Ids are unique across Libraries: refused, and not ledgered.
            raise AccessRefused(Refusal.FORBIDDEN) from None

    return FamilyHandler(validate, apply, isolation=isolation, refusals=refusals)


def merged_link_target(scope: LibraryScope, op: dict[str, Any]) -> Optional[Result]:
    """The ``WORK_MERGED`` refusal of a ``CREATE_PROJECT_LINK`` that names a merged-away Work, or None."""
    return operations.merged_link_target(scope, op["entity_id"], op["payload"], op["operation"])


CREATE_PROJECT = _family(rules.validate_create_project,
                         lambda scope, op: operations.create_project(scope, op["entity_id"], op["payload"]))
SET_PROJECT = _family(rules.validate_set_project,
                      lambda scope, op: operations.set_project(scope, op["entity_id"], op["payload"]["fields"],
                                                               op["base_revision"]), refusals=STALE)
DELETE_PROJECT = _family(rules.validate_delete_project,
                         lambda scope, op: operations.delete_project(scope, op["entity_id"]))
CREATE_QUESTION = _family(rules.validate_create_question,
                          lambda scope, op: operations.create_question(scope, op["entity_id"], op["payload"]),
                          refusals=frozenset({"PROJECT_NOT_FOUND", "TOO_MANY_QUESTIONS", "PARENT_NOT_FOUND"}))
SET_QUESTION = _family(rules.validate_set_question,
                       lambda scope, op: operations.set_question(scope, op["entity_id"], op["payload"],
                                                                 op["base_revision"]),
                       refusals=STALE | {"PARENT_NOT_FOUND", "PARENT_CYCLE"})
MOVE_QUESTION = _family(rules.validate_move_question,
                        lambda scope, op: operations.move_question(scope, op["entity_id"], op["payload"]),
                        refusals=frozenset({"ENTITY_NOT_FOUND", "ORDER_CHANGED"}))
DELETE_QUESTION = _family(rules.validate_delete_question,
                          lambda scope, op: operations.delete_question(scope, op["entity_id"], op["payload"]))
CREATE_LINK = _family(rules.validate_create_link,
                   lambda scope, op: operations.create_link(scope, op["entity_id"], op["payload"], op["operation"]),
                   Isolation.SERIALIZABLE, frozenset({"PROJECT_NOT_FOUND", "QUESTION_NOT_FOUND", "TARGET_NOT_FOUND",
                                                      "DUPLICATE_LINK", "TOO_MANY_LINKS"}))
SET_LINK = _family(rules.validate_set_link,
                   lambda scope, op: operations.set_link(scope, op["entity_id"], op["payload"],
                                                         op["base_revision"]),
                   Isolation.SERIALIZABLE, STALE | {"INVALID_ROLE", "INVALID_LOCATOR", "DUPLICATE_LINK"})
MOVE_LINK = _family(rules.validate_move_link,
                    lambda scope, op: operations.move_link(scope, op["entity_id"], op["payload"]),
                    Isolation.SERIALIZABLE, frozenset({"ENTITY_NOT_FOUND", "INVALID_TARGET", "TARGET_NOT_FOUND",
                                                       "NOT_A_CORRECTION", "DUPLICATE_LINK"}))
DELETE_LINK = _family(rules.validate_delete_link,
                      lambda scope, op: operations.delete_link(scope, op["entity_id"], op["payload"],
                                                                    op["base_revision"]))
