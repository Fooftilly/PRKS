"""Publishers HTTP controller: ``/api/publishers`` and its aliases (PG-C3 #642).

``GET /api/publishers?used=1`` lists every publisher with its aliases and
Work count (without ``used`` the answer is ``[]``); ``POST`` creates one or
answers the publisher already named so; ``PATCH`` and ``DELETE
/api/publishers/:id`` rename and remove one. ``POST``/``DELETE /api/publishers/:id/aliases`` add and remove
an alias (the alias to remove is the ``alias`` query parameter). The wire
shapes are ``backend/api_contract/publishers.py``; a domain refusal
(``ValueError``) is ``400`` with its message.

The calls go to ``backend/domain/people/publisher_commands`` for the
admitted request's context on the served Library's database. The commands
open the transactions, so authorization stays in ``library_query`` and
``library_command``, and a write's maintenance and epoch fence in
``library_command``.
The commands are imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from backend.api_contract.boundary import dump_response, parse_request
from backend.api_contract.publishers import (
    PublisherAliasAdded,
    PublisherAliasRequest,
    PublisherCreated,
    PublisherCreateRequest,
    PublisherDeleted,
    PublisherInUse,
    PublisherRenamed,
    PublisherRenameRequest,
)
from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def in_use(req: Request) -> Response:
    from backend.domain.people import publisher_commands

    if req.query_value("used") in ("1", "true", "yes"):
        return json_response(req, 200, dump_response(PublisherInUse, publisher_commands.in_use(*req.actor)))
    return json_response(req, 200, [])


def create(req: Request) -> Response:
    from backend.domain.people import publisher_commands

    parsed, err = parse_request(PublisherCreateRequest, req.data)
    if err is not None or parsed is None:
        return json_response(req, 400, err)
    try:
        # Domain already committed on return; send its dict as is
        # (docs/api-contract-boundary.md).
        out = publisher_commands.create(*req.actor, parsed.name)
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})
    return json_response(req, 200, out)


def rename(req: Request) -> Response:
    from backend.domain.people import publisher_commands

    parsed, err = parse_request(PublisherRenameRequest, req.data)
    if err is not None or parsed is None:
        return json_response(req, 400, err)
    try:
        out = publisher_commands.rename(*req.actor, req.params["publisher_id"], parsed.name)
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})
    if out is None:
        return json_response(req, 404, {"error": "publisher not found"})
    return json_response(req, 200, out)


def add_alias(req: Request) -> Response:
    from backend.domain.people import publisher_commands

    parsed, err = parse_request(PublisherAliasRequest, req.data)
    if err is not None or parsed is None:
        return json_response(req, 400, err)
    try:
        publisher_commands.add_alias(*req.actor, req.params["publisher_id"], parsed.alias.strip())
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})
    return json_response(req, 200, {"status": "added"})


def delete_alias(req: Request) -> Response:
    from backend.domain.people import publisher_commands

    # parse_qs already decoded the value once; a second unquote mangled
    # aliases that contain "%" (and turned "%2500" into NUL).
    alias = req.query_value("alias")
    if not alias.strip():
        return json_response(req, 400, {"error": "missing alias"})
    if publisher_commands.delete_alias(*req.actor, req.params["publisher_id"], alias):
        return json_response(req, 200, dump_response(PublisherDeleted, {"status": "deleted"}))
    return json_response(req, 404, {"error": "alias not found"})


def delete(req: Request) -> Response:
    from backend.domain.people import publisher_commands

    try:
        publisher_commands.delete(*req.actor, req.params["publisher_id"])
    except publisher_commands.PublisherInUse:
        return json_response(req, 409, {"error": "A file uses this publisher.", "code": "publisher_in_use"})
    return json_response(req, 200, dump_response(PublisherDeleted, {"status": "deleted"}))


_TAG = "publishers"
_ALIASES = "/api/publishers/{publisher_id}/aliases"

ROUTES = (
    route("GET", "/api/publishers", in_use, contract=Operation(
        "listPublishersInUse", "List canonical Publishers with aliases and Work counts", _TAG,
        {200: ok(list[PublisherInUse], "Publishers ordered by name, case-insensitively.")},
        params=(Param("used", description="`1`, `true`, or `yes` returns the catalog. Any other value "
                                          "returns an empty list."),))),
    route("POST", "/api/publishers", create, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "createPublisher", "Create a canonical Publisher, or return the existing one", _TAG,
        {200: ok(PublisherCreated, "Created or existing Publisher."),
         400: error("Schema or domain refusal (empty name).")},
        request=body(PublisherCreateRequest))),
    route("PATCH", "/api/publishers/{publisher_id}", rename, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "renamePublisher", "Rename a Publisher and keep its aliases", _TAG,
        {200: ok(PublisherRenamed, "Renamed."),
         400: error("Schema or domain refusal (empty name, or a name or alias of another Publisher)."),
         404: error("No such Publisher.")},
        request=body(PublisherRenameRequest),
        description="Works keep their publisher text. A former name that a Work still has, or a Saved View "
                    "searches for, becomes an alias. The new name can be one of the Publisher's own aliases.")),
    route("DELETE", "/api/publishers/{publisher_id}", delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deletePublisher", "Delete a Publisher group and its aliases", _TAG,
        {200: ok(PublisherDeleted, "Deleted."),
         409: error("A Work has the Publisher's name or one of its aliases (code `publisher_in_use`).")},
        description="Deleting a missing id is not an error.")),
    route("POST", _ALIASES, add_alias, outcome=Outcome.UNPROTECTED, contract=Operation(
        "addPublisherAlias", "Add an alternate spelling to a Publisher", _TAG,
        {200: ok(PublisherAliasAdded, "Added, or already an alias of this Publisher."),
         400: error("Schema or domain refusal (empty, unknown Publisher, canonical name, or used elsewhere).")},
        request=body(PublisherAliasRequest))),
    route("DELETE", _ALIASES, delete_alias, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "removePublisherAlias", "Remove an alternate spelling from a Publisher", _TAG,
        {200: ok(PublisherDeleted, "Removed."), 400: error("Missing alias."),
         404: error("This Publisher has no such alias.")},
        params=(Param("alias", required=True),))),
)
