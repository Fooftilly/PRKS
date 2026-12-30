"""Research Project sync operations decided on PostgreSQL (#315).

Each function is one operation of ``sync_rules`` in the claimant's
transaction and answers ``(status, result)``. It uses the primitives the
HTTP commands use, so a record's ``revision`` advances the same way on both
paths.

**Revisions.** An edit names the revision it read. A newer base is
``FUTURE_REVISION``. An older base whose fields are already stored
acknowledges (``changed: false``); otherwise it is ``REVISION_CONFLICT``
with the fields that differ.

**Convergence.** A create of an id the Project holds, a delete of a record
that is gone and a move that changes no order acknowledge with
``changed: false``.

A refusal is decided before the first write, so a ledgered refusal stores
nothing.
"""

from __future__ import annotations

from typing import Any, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.projects import links, projects, questions
from backend.domain.projects.rules import ProjectError
from backend.domain.works import lifecycle

Result = tuple[int, dict[str, Any]]
ACKNOWLEDGED = "ACKNOWLEDGED"


def _refused(result: dict[str, Any], exc: ProjectError) -> Result:
    result["code"] = exc.code.upper()
    return exc.http_status, result


def _missing(result: dict[str, Any], code: str = "ENTITY_NOT_FOUND") -> Result:
    result["code"] = code
    return 404, result


def _held(scope: LibraryScope, project_id: str) -> bool:
    try:
        projects.lock(scope, project_id)
    except ProjectError:
        return False
    return True


def _stale(result: dict[str, Any], base: int, revision: int, differing: list[str]) -> Optional[Result]:
    if base > revision:
        result.update(code="FUTURE_REVISION", current_revision=revision)
        return 400, result
    if base < revision and differing:
        result.update(code="REVISION_CONFLICT", current_revision=revision, fields=differing)
        return 409, result
    return None


def _acknowledged(result: dict[str, Any], revision: int, changed: bool) -> Result:
    result.update(code=ACKNOWLEDGED, changed=changed, server_revision=revision + int(changed))
    return 200, result


def _differing(current: dict[str, Any], changes: dict[str, Any]) -> list[str]:
    return sorted(name for name, value in changes.items() if current[name] != value)


# -- Projects -----------------------------------------------------------------------


def create_project(scope: LibraryScope, project_id: str, payload: dict[str, Any]) -> Result:
    created = projects.insert(scope, project_id, projects.new_values(payload))
    return 200, {"project_id": project_id, "code": ACKNOWLEDGED, "changed": created}


def set_project(scope: LibraryScope, project_id: str, fields: dict[str, Any], base: int) -> Result:
    result: dict[str, Any] = {"project_id": project_id}
    changes = projects.changes_of(fields)
    try:
        revision = projects.lock(scope, project_id)
    except ProjectError:
        return _missing(result)
    current = projects.fields_of(scope, project_id)
    differing = _differing(current, changes)
    stale = _stale(result, base, revision, differing)
    if stale is not None:
        return stale
    if differing:
        projects.write(scope, project_id, {**current, **changes})
    return _acknowledged(result, revision, bool(differing))


def delete_project(scope: LibraryScope, project_id: str) -> Result:
    try:
        projects.delete(scope, project_id)
        deleted = True
    except ProjectError:
        deleted = False
    return 200, {"project_id": project_id, "code": ACKNOWLEDGED, "changed": deleted}


# -- questions ----------------------------------------------------------------------


def create_question(scope: LibraryScope, question_id: str, payload: dict[str, Any]) -> Result:
    project_id = payload["project_id"]
    result: dict[str, Any] = {"question_id": question_id, "project_id": project_id}
    values = questions.new_values({name: value for name, value in payload.items() if name != "project_id"})
    if not _held(scope, project_id):
        return _missing(result, "PROJECT_NOT_FOUND")
    try:
        created = questions.add(scope, project_id, question_id, values)
    except ProjectError as exc:
        return _refused(result, exc)
    result.update(code=ACKNOWLEDGED, changed=created)
    return 200, result


def set_question(scope: LibraryScope, question_id: str, payload: dict[str, Any], base: int) -> Result:
    project_id = payload["project_id"]
    result: dict[str, Any] = {"question_id": question_id, "project_id": project_id}
    changes = questions.changes_of(payload["fields"])
    current = questions.one(scope, project_id, question_id) if _held(scope, project_id) else None
    if current is None:
        return _missing(result)
    revision = int(current["revision"])
    stale = _stale(result, base, revision, _differing(current, changes))
    if stale is not None:
        return stale
    try:
        changed = questions.write(scope, project_id, current, changes)
    except ProjectError as exc:
        return _refused(result, exc)
    return _acknowledged(result, revision, changed)


def move_question(scope: LibraryScope, question_id: str, payload: dict[str, Any]) -> Result:
    project_id = payload["project_id"]
    result: dict[str, Any] = {"question_id": question_id, "project_id": project_id}
    if not _held(scope, project_id):
        return _missing(result)
    try:
        changed = questions.move(scope, project_id, question_id, payload["after_question_id"], payload["kind"])
    except ProjectError as exc:
        if exc.code == questions.NOT_FOUND[0]:
            return _missing(result)
        return _refused(result, exc)
    result.update(code=ACKNOWLEDGED, changed=changed)
    return 200, result


def delete_question(scope: LibraryScope, question_id: str, payload: dict[str, Any]) -> Result:
    project_id = payload["project_id"]
    deleted = _held(scope, project_id) and questions.remove(scope, project_id, question_id)
    return 200, {"question_id": question_id, "project_id": project_id, "code": ACKNOWLEDGED, "changed": deleted}


# -- links --------------------------------------------------------------------------


def _merged_work(scope: LibraryScope, result: dict[str, Any], new: dict[str, Any],
                 operation: str) -> Optional[Result]:
    if new["target_type"] != "work":
        return None
    merged = lifecycle.guard(scope, new["target_id"], operation)
    if merged is None:
        return None
    status, refusal = merged
    return status, {**result, **refusal}


def merged_link_target(scope: LibraryScope, link_id: str, payload: dict[str, Any],
                       operation: str) -> Optional[Result]:
    """The ``WORK_MERGED`` refusal of a link to a merged-away Work, whatever the operation waits for."""
    # The Project first, the order the HTTP add takes the two. It can be one a dependency still creates.
    _held(scope, payload["project_id"])
    return _merged_work(scope, {"link_id": link_id, "project_id": payload["project_id"]},
                        links.parse(payload), operation)


def create_link(scope: LibraryScope, link_id: str, payload: dict[str, Any], operation: str) -> Result:
    """``stored_link_id`` is the link that now holds this identity: another id when the Project had it."""
    project_id = payload["project_id"]
    result: dict[str, Any] = {"link_id": link_id, "project_id": project_id}
    new = links.parse(payload)
    if not _held(scope, project_id):
        return _missing(result, "PROJECT_NOT_FOUND")
    merged = _merged_work(scope, result, new, operation)
    if merged is not None:
        return merged
    try:
        created, stored_id = links.store(scope, project_id, link_id, new)
    except ProjectError as exc:
        return _refused(result, exc)
    result.update(code=ACKNOWLEDGED, changed=created, stored_link_id=stored_id)
    return 200, result


def set_link(scope: LibraryScope, link_id: str, payload: dict[str, Any], base: int) -> Result:
    project_id = payload["project_id"]
    result: dict[str, Any] = {"link_id": link_id, "project_id": project_id}
    changes = links.changes_of(payload["fields"])
    current = links.held(scope, project_id, link_id) if _held(scope, project_id) else None
    if current is None:
        return _missing(result)
    revision = int(current["revision"])
    stale = _stale(result, base, revision, _differing(current, changes))
    if stale is not None:
        return stale
    try:
        changed = links.write(scope, project_id, current, changes)
    except ProjectError as exc:
        return _refused(result, exc)
    return _acknowledged(result, revision, changed)


def move_link(scope: LibraryScope, link_id: str, payload: dict[str, Any]) -> Result:
    project_id = payload["project_id"]
    result: dict[str, Any] = {"link_id": link_id, "project_id": project_id}
    current = links.held(scope, project_id, link_id) if _held(scope, project_id) else None
    if current is None:
        return _missing(result)
    try:
        changed = links.move_to_correction(scope, project_id, current, payload["passage_id"])
    except ProjectError as exc:
        return _refused(result, exc)
    return _acknowledged(result, int(current["revision"]), changed)


def delete_link(scope: LibraryScope, link_id: str, payload: dict[str, Any], base: Optional[int]) -> Result:
    """With ``base``, a link that changed since stays: ``link_kept``."""
    project_id = payload["project_id"]
    result: dict[str, Any] = {"link_id": link_id, "project_id": project_id, "code": ACKNOWLEDGED, "changed": False}
    if not _held(scope, project_id):
        return 200, result
    if base is not None:
        current = links.held(scope, project_id, link_id)
        if current is not None and int(current["revision"]) != base:
            return 200, {**result, "link_kept": True}
    return 200, {**result, "changed": links.remove(scope, project_id, link_id)}
