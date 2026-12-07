"""Research Projects HTTP controller (#315).

``/api/projects`` (the catalog, create), ``/api/projects/{id}`` (detail,
edit, delete), its questions and links, and
``/api/projects/references?type=&id=`` (the Projects that refer to one
record) and ``/api/projects/graph`` (the Projects layer of the Research
Graph). Every write answers the Project's whole detail. The wire shapes are
``backend/api_contract/projects.py``; a ``ProjectError`` is its own status
with the common envelope. Creates are keyed; edits name the revision they
opened on; link adds are idempotent by the link's identity.

The commands are imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote

from pydantic import BaseModel

from backend.api_contract.boundary import dump_response, parse_request
from backend.api_contract.errors import research_error_envelope
from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.api_contract.projects import (
    LinkCreateRequest,
    LinkUpdateRequest,
    ProjectCreateRequest,
    ProjectDeleted,
    ProjectDetail,
    ProjectGraphLayer,
    ProjectQuestion,
    ProjectReference,
    ProjectSummary,
    ProjectUpdateRequest,
    QuestionCreateRequest,
    QuestionOrderRequest,
    QuestionUpdateRequest,
)
from backend.api_contract.research import GraphTooLarge
from backend.domain.projects.rules import TARGET_TYPES, ProjectError
from backend.domain.research.research_graph import GraphTooLargeError
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def _param(req: Request, name: str) -> str:
    return unquote(req.params[name])


def _refused(req: Request, exc: ProjectError) -> Response:
    return json_response(req, exc.http_status, research_error_envelope(message=str(exc), code=exc.code))


def _fields(req: Request, model: type[BaseModel]) -> tuple[dict[str, Any] | None, Response | None]:
    """The fields the body sends, after the contract's shape check."""
    parsed, err = parse_request(model, req.data)
    if err is not None or parsed is None:
        return None, json_response(req, 400, err)
    return {name: req.data[name] for name in model.model_fields if name in req.data}, None


def catalog(req: Request) -> Response:
    from backend.domain.projects import commands

    return json_response(req, 200, dump_response(ProjectSummary, commands.catalog(*req.actor)))


def detail(req: Request) -> Response:
    from backend.domain.projects import commands

    item = commands.detail(*req.actor, _param(req, "project_id"))
    if item is None:
        return json_response(req, 404, research_error_envelope(message="Research Project not found.",
                                                               code="not_found"))
    return json_response(req, 200, dump_response(ProjectDetail, item))


def references(req: Request) -> Response:
    from backend.domain.projects import commands

    target_type, target_id = req.query_value("type"), req.query_value("id")
    if target_type not in TARGET_TYPES or not target_id:
        return json_response(req, 400, research_error_envelope(
            message="type and id are required.", code="invalid_request"))
    found = commands.references(*req.actor, target_type, target_id)
    return json_response(req, 200, dump_response(ProjectReference, found))


def graph_layer(req: Request) -> Response:
    from backend.domain.projects import commands

    try:
        found = commands.graph_layer(*req.actor)
    except GraphTooLargeError as e:
        return json_response(req, e.http_status, {
            "error": str(e), "code": e.code,
            "node_count": e.extra.get("node_count", 0), "edge_count": e.extra.get("edge_count", 0)})
    return json_response(req, 200, found)


def create(req: Request) -> Response:
    from backend.domain.projects import commands

    fields, refused = _fields(req, ProjectCreateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.create(*req.actor, fields, req.keyed)
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 201, item)


def _with_base(req: Request, model: type[BaseModel]) -> tuple[Any, dict[str, Any] | None, Response | None]:
    fields, refused = _fields(req, model)
    if fields is None:
        return None, None, refused
    return fields.pop("base_revision"), fields, None


def update(req: Request) -> Response:
    from backend.domain.projects import commands

    base, fields, refused = _with_base(req, ProjectUpdateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.update(*req.actor, _param(req, "project_id"), base, fields)
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


def delete(req: Request) -> Response:
    from backend.domain.projects import commands

    try:
        commands.delete(*req.actor, _param(req, "project_id"))
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, dump_response(ProjectDeleted, {"status": "deleted"}))


def create_question(req: Request) -> Response:
    from backend.domain.projects import commands

    fields, refused = _fields(req, QuestionCreateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.create_question(*req.actor, _param(req, "project_id"), fields, req.keyed)
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 201, item)


def update_question(req: Request) -> Response:
    from backend.domain.projects import commands

    base, fields, refused = _with_base(req, QuestionUpdateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.update_question(*req.actor, _param(req, "project_id"), _param(req, "question_id"),
                                        base, fields)
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


def reorder_questions(req: Request) -> Response:
    from backend.domain.projects import commands

    fields, refused = _fields(req, QuestionOrderRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.reorder_questions(*req.actor, _param(req, "project_id"), fields.get("parent_question_id"),
                                          fields.get("kind"), fields["question_ids"], fields["base_question_ids"])
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


def delete_question(req: Request) -> Response:
    from backend.domain.projects import commands

    try:
        item = commands.delete_question(*req.actor, _param(req, "project_id"), _param(req, "question_id"))
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


def add_link(req: Request) -> Response:
    from backend.domain.projects import commands

    fields, refused = _fields(req, LinkCreateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        created, item = commands.add_link(*req.actor, _param(req, "project_id"), fields)
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 201 if created else 200, item)


def update_link(req: Request) -> Response:
    from backend.domain.projects import commands

    base, fields, refused = _with_base(req, LinkUpdateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.update_link(*req.actor, _param(req, "project_id"), _param(req, "link_id"), base, fields)
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


def delete_link(req: Request) -> Response:
    from backend.domain.projects import commands

    try:
        item = commands.delete_link(*req.actor, _param(req, "project_id"), _param(req, "link_id"))
    except ProjectError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


_TAG = "projects"
_ID = "/api/projects/{project_id}"
_QUESTION = _ID + "/questions/{question_id}"
_LINK = _ID + "/links/{link_id}"
_NOT_FOUND = error("No such Research Project (or question, or link).")
_REFUSED = error("Domain refusal: a field's type, bound or allowed value.")
_STALE = error("The record changed since `base_revision` (code `revision_conflict`).")
_DETAIL = ok(ProjectDetail, "The Research Project's detail after the change.")
_REPLAYED = ok(ProjectDetail, "The same request key and body again: the recorded detail; nothing changed.")

ROUTES = (
    route("GET", "/api/projects", catalog, contract=Operation(
        "listProjects", "List Research Projects", _TAG,
        {200: ok(list[ProjectSummary], "Research Projects by title, with question and link counts.")})),
    route("POST", "/api/projects", create, outcome=Outcome.KEYED, contract=Operation(
        "createProject", "Create a Research Project", _TAG,
        {201: ok(ProjectDetail, "Created."), 200: _REPLAYED, 400: _REFUSED},
        request=body(ProjectCreateRequest))),
    route("GET", "/api/projects/references", references, contract=Operation(
        "listProjectReferences", "Research Project links to one record", _TAG,
        {200: ok(list[ProjectReference], "Every link to the record, by Project title. Empty when no Project "
                                          "links it, also when this Library has no such record."),
         400: error("`type` is missing or not a link target type, or `id` is missing or empty.")},
        params=(Param("type", required=True, schema={"type": "string", "enum": list(TARGET_TYPES)}),
                Param("id", required=True)))),
    route("GET", "/api/projects/graph", graph_layer, contract=Operation(
        "getProjectGraphLayer", "The Research Projects layer of the Research Graph", _TAG,
        {200: ok(ProjectGraphLayer, "Every Project, the records its links name, and one edge per pair."),
         413: ok(GraphTooLarge, "Past the node or edge bound (graph_too_large), with the counts.")})),
    route("GET", _ID, detail, contract=Operation(
        "getProject", "Read one Research Project", _TAG,
        {200: ok(ProjectDetail, "The Research Project with its questions and links."), 404: _NOT_FOUND})),
    route("PATCH", _ID, update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateProject", "Edit a Research Project's fields", _TAG,
        {200: _DETAIL, 400: _REFUSED, 404: _NOT_FOUND, 409: _STALE},
        request=body(ProjectUpdateRequest))),
    route("DELETE", _ID, delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteProject", "Delete a Research Project", _TAG,
        {200: ok(ProjectDeleted, "Deleted."), 404: _NOT_FOUND},
        description="Deletes its questions and links, never a Work, Person or research record they name.")),
    route("POST", _ID + "/questions", create_question, outcome=Outcome.KEYED, contract=Operation(
        "createProjectQuestion", "Add a question or open problem", _TAG,
        {201: ok(ProjectQuestion, "The new question. Read the Project for its place in the tree."),
         200: ok(ProjectQuestion, "The same request key and body again: the recorded question; nothing changed."),
         400: _REFUSED, 404: _NOT_FOUND,
         409: error("Parent cycle, or the Project has the maximum number of questions.")},
        request=body(QuestionCreateRequest))),
    route("PUT", _ID + "/questions/order", reorder_questions, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "reorderProjectQuestions", "Order the questions of one list", _TAG,
        {200: _DETAIL, 400: error("The new order does not name each question of the base order once "
                                  "(`invalid_order`), the kind is unknown (`invalid_kind`), or the parent is "
                                  "not in this Project (`parent_not_found`)."),
         404: _NOT_FOUND,
         409: error("The list changed in another place: it is neither the base order nor the new one "
                    "(`order_changed`).")},
        request=body(QuestionOrderRequest))),
    route("PATCH", _QUESTION, update_question, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateProjectQuestion", "Edit a question, its state or its parent", _TAG,
        {200: _DETAIL, 400: _REFUSED, 404: _NOT_FOUND,
         409: error("Stale `base_revision` (`revision_conflict`) or a parent cycle (`parent_cycle`).")},
        request=body(QuestionUpdateRequest))),
    route("DELETE", _QUESTION, delete_question, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteProjectQuestion", "Delete a question with its subquestions", _TAG,
        {200: _DETAIL, 404: _NOT_FOUND})),
    route("POST", _ID + "/links", add_link, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "addProjectLink", "Link a record to a Research Project or one of its questions", _TAG,
        {201: ok(ProjectDetail, "Linked."), 200: ok(ProjectDetail, "The link already existed; nothing changed."),
         400: _REFUSED, 404: error("No such Project, question or record."),
         409: error("The Project has the maximum number of links (`too_many_links`), or an equal link "
                    "has another note (`duplicate_link`).")},
        request=body(LinkCreateRequest))),
    route("PATCH", _LINK, update_link, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateProjectLink", "Edit a link's role, locator or note", _TAG,
        {200: _DETAIL, 400: _REFUSED, 404: _NOT_FOUND,
         409: error("Stale `base_revision` (`revision_conflict`), or an equal link already exists "
                    "(`duplicate_link`).")},
        request=body(LinkUpdateRequest))),
    route("DELETE", _LINK, delete_link, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteProjectLink", "Remove a link", _TAG,
        {200: _DETAIL, 404: error("No such Research Project.")},
        description="Removes the reference only, never the record.")),
)
