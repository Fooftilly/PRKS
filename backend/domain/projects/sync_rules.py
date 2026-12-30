"""Research Project sync operations: what an envelope may hold (#315).

Three record kinds, each an AGGREGATE with one revision:

  * a Project (``CREATE_PROJECT``, ``SET_PROJECT_FIELDS``, ``DELETE_PROJECT``);
  * a question or open problem (``CREATE_PROJECT_QUESTION``,
    ``SET_PROJECT_QUESTION_FIELDS``, ``MOVE_PROJECT_QUESTION``,
    ``DELETE_PROJECT_QUESTION``);
  * a link (``CREATE_PROJECT_LINK``, ``SET_PROJECT_LINK_FIELDS``,
    ``MOVE_PROJECT_LINK``, ``DELETE_PROJECT_LINK``).

One Save of a form is one operation on the record's ``revision``, the one
the Project's detail carries beside the values, so an edit takes both from
one read. The fields are one aggregate because a link's role and locator
are one identity, and a question's state and resolution are one judgement.

A move names the question it goes after and carries no base: an order is
read under the Project lock, and two devices that move different questions
both apply.

Ids are client-minted and distributed, so a question or a link made offline
can name a Project made offline. A question or link operation names its
Project in the payload.
"""

from __future__ import annotations

from typing import Any, Callable

from backend.domain.entity_ids import is_distributed
from backend.domain.projects import links, projects, questions, rules
from backend.domain.projects.rules import ProjectError

PROJECT_PREFIX = "RP"
QUESTION_PREFIX = "RQ"
LINK_PREFIX = "RL"
PASSAGE_PREFIX = "PS"

_PROJECT_CREATE_KEYS = frozenset(rules.PROJECT_CREATE_FIELDS)
_QUESTION_CREATE_KEYS = frozenset(("project_id", *rules.QUESTION_FIELDS))
_LINK_CREATE_KEYS = frozenset(("project_id", "question_id", "role", "target", "locator", "note"))
_MOVE_KEYS = frozenset(("project_id", "after_question_id", "kind"))
_PROJECT_ONLY_KEYS = frozenset(("project_id",))
_LINK_MOVE_KEYS = frozenset(("project_id", "passage_id"))


def _invalid() -> ValueError:
    return ValueError("INVALID_ENVELOPE")


def _no_base(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")


def _base(op: dict[str, Any]) -> None:
    if op["base_revision"] is None:
        raise ValueError("INVALID_BASE_REVISION")


def _id(value: Any, prefix: str) -> None:
    if not is_distributed(value, prefix):
        raise _invalid()


def _optional_id(value: Any, prefix: str) -> None:
    if value is not None:
        _id(value, prefix)


def _canonical(parse: Callable[[dict[str, Any]], Any], fields: dict[str, Any]) -> None:
    try:
        parse(fields)
    except ProjectError:
        raise _invalid() from None


def _fields(op: dict[str, Any], keys: frozenset[str], allowed: tuple[str, ...],
            parse: Callable[[dict[str, Any]], Any]) -> dict[str, Any]:
    payload = op["payload"]
    if frozenset(payload) != keys:
        raise _invalid()
    fields = payload["fields"]
    if not isinstance(fields, dict) or not fields or not set(fields) <= set(allowed):
        raise _invalid()
    _canonical(parse, fields)
    return fields


def validate_create_project(op: dict[str, Any]) -> None:
    _no_base(op)
    _id(op["entity_id"], PROJECT_PREFIX)
    payload = op["payload"]
    if frozenset(payload) != _PROJECT_CREATE_KEYS:
        raise _invalid()
    _canonical(projects.new_values, payload)


def validate_set_project(op: dict[str, Any]) -> None:
    _base(op)
    _fields(op, frozenset(("fields",)), rules.PROJECT_FIELDS, projects.changes_of)


def validate_delete_project(op: dict[str, Any]) -> None:
    _no_base(op)
    if op["payload"] != {}:
        raise _invalid()


def validate_create_question(op: dict[str, Any]) -> None:
    _no_base(op)
    _id(op["entity_id"], QUESTION_PREFIX)
    payload = op["payload"]
    if frozenset(payload) != _QUESTION_CREATE_KEYS:
        raise _invalid()
    _id(payload["project_id"], PROJECT_PREFIX)
    _optional_id(payload["parent_question_id"], QUESTION_PREFIX)
    _canonical(questions.new_values, payload)


def validate_set_question(op: dict[str, Any]) -> None:
    _base(op)
    fields = _fields(op, frozenset(("project_id", "fields")), rules.QUESTION_FIELDS, questions.changes_of)
    _id(op["payload"]["project_id"], PROJECT_PREFIX)
    _optional_id(fields.get("parent_question_id"), QUESTION_PREFIX)


def validate_move_question(op: dict[str, Any]) -> None:
    _no_base(op)
    payload = op["payload"]
    if frozenset(payload) != _MOVE_KEYS:
        raise _invalid()
    _id(payload["project_id"], PROJECT_PREFIX)
    _optional_id(payload["after_question_id"], QUESTION_PREFIX)
    if payload["after_question_id"] == op["entity_id"]:
        raise _invalid()
    if payload["kind"] is not None and payload["kind"] not in rules.QUESTION_KINDS:
        raise _invalid()


def _names_project_only(op: dict[str, Any]) -> None:
    _no_base(op)
    payload = op["payload"]
    if frozenset(payload) != _PROJECT_ONLY_KEYS:
        raise _invalid()
    _id(payload["project_id"], PROJECT_PREFIX)


def validate_delete_question(op: dict[str, Any]) -> None:
    _names_project_only(op)


def validate_create_link(op: dict[str, Any]) -> None:
    _no_base(op)
    _id(op["entity_id"], LINK_PREFIX)
    payload = op["payload"]
    if frozenset(payload) != _LINK_CREATE_KEYS:
        raise _invalid()
    _id(payload["project_id"], PROJECT_PREFIX)
    _optional_id(payload["question_id"], QUESTION_PREFIX)
    target = payload["target"]
    if not isinstance(target, dict) or frozenset(target) != frozenset(("type", "id")):
        raise _invalid()
    if not isinstance(payload["locator"], str) or not isinstance(payload["note"], str):
        raise _invalid()
    _canonical(links.parse, payload)


def validate_set_link(op: dict[str, Any]) -> None:
    _base(op)
    fields = _fields(op, frozenset(("project_id", "fields")), rules.LINK_FIELDS, links.changes_of)
    _id(op["payload"]["project_id"], PROJECT_PREFIX)
    if not all(isinstance(value, str) for value in fields.values()):
        raise _invalid()


def validate_move_link(op: dict[str, Any]) -> None:
    _no_base(op)
    _id(op["entity_id"], LINK_PREFIX)
    payload = op["payload"]
    if frozenset(payload) != _LINK_MOVE_KEYS:
        raise _invalid()
    _id(payload["project_id"], PROJECT_PREFIX)
    _id(payload["passage_id"], PASSAGE_PREFIX)


def validate_delete_link(op: dict[str, Any]) -> None:
    """``base_revision`` is free: with one, a link that changed since stays."""
    _names_project_only({**op, "base_revision": None})
