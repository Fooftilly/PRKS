"""Library members HTTP controller: ``/api/members`` (#1791).

Every route is Library administration (``backend/api/session.py`` admits
only ``ADMIN_LIBRARY``), and every mutation is epoch-fenced. The commands in
``backend/domain/identity/members.py`` open the transactions and keep the
rules: last enabled owner, members of this Library only, shared accounts
left to the host operator.

- ``GET /api/members``: the members, by login.
- ``POST /api/members`` ``{"login", "display_name"?, "role"}`` with a
  ``PRKS-Request-Key``: creates an account without a password and answers
  ``201`` with the member and its one-time ``setup_code``. The same key and
  body again answer ``200`` with the member only: the code is never
  recorded. A lost code is replaced with ``POST …/setup-code``.
- ``POST /api/members/:id/setup-code`` with a ``PRKS-Request-Key``: a new
  one-time code with which the member chooses a password: the first one, or
  a new one after they forgot it. ``201`` with the code; the earlier code
  stops working; the current password, sessions and login devices stay
  valid until the code is spent. The same key again answers ``200`` with
  the expiry only and issues no other code.
- ``PATCH /api/members/:id`` ``{"role"}``; ``DELETE /api/members/:id``;
  ``POST /api/members/:id/disable`` and ``…/enable``.

Refusals are ``{"error": code}``: ``invalid_request`` (400, with ``field``),
``not_found`` (404), and ``login_taken``, ``last_owner``, ``own_account``,
``account_shared``, ``account_disabled``, ``one_owner`` (409: a
loopback-owner testing instance grants no other owner), and
``membership_changed`` (409: the member's sessions kept changing while the
command ran; nothing was changed, and the same request can be sent again).
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Optional

from backend.api_contract.members import (
    CreateMemberRequest,
    MemberAnswer,
    MemberCreated,
    MemberList,
    MemberRefusal,
    MemberRemoved,
    SetRoleRequest,
    SetupCodeAnswer,
    SetupCodeIssued,
)
from backend.api_contract.operation import Operation, body, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Outcome, route

PATH = "/api/members"
_ONE = PATH + "/{user_id}"


def _refusal(req: Request, exc: Any) -> Response:
    answer: dict[str, Any] = {"error": exc.code}
    if exc.field is not None:
        answer["field"] = exc.field
    return json_response(req, exc.status, answer)


def _answer(req: Request, status: int, fn: Callable[[], dict[str, Any]], *,
            cache_control: Optional[str] = None) -> Response:
    from backend.domain.identity.members import MemberRefused

    try:
        return json_response(req, status, fn(), cache_control=cache_control)
    except MemberRefused as exc:
        return _refusal(req, exc)


def _fresh_or_replayed(req: Request, fn: Callable[[], dict[str, Any]]) -> Response:
    """201 with the code; 200 with the recorded answer, without it, for a replay. Never stored by a cache."""
    response = _answer(req, 201, fn, cache_control="no-store")
    if response.status == 201 and req.keyed.replayed:
        response.status = 200
    return response


def _one_owner(req: Request) -> bool:
    """A loopback-owner testing instance serves exactly one owner."""
    from backend.domain.identity.web_start import AuthMode

    auth = req.app.auth
    return auth is not None and auth.mode is AuthMode.LOOPBACK_OWNER


def list_members(req: Request) -> Response:
    from backend.domain.identity import members

    return json_response(req, 200, {"members": members.list_members(*req.actor)})


def create(req: Request) -> Response:
    from backend.domain.identity import members

    def run() -> dict[str, Any]:
        created = members.create_account(*req.actor, req.data, req.keyed, one_owner=_one_owner(req))
        if created.code is None:
            return created.answer
        return {**created.answer, "setup_code": created.code.code.reveal()}

    return _fresh_or_replayed(req, run)


def setup_code(req: Request) -> Response:
    from backend.domain.identity import members

    def run() -> dict[str, Any]:
        issued = members.new_setup_code(*req.actor, req.params["user_id"], req.keyed)
        if issued.code is None:
            return issued.answer
        return {**issued.answer, "setup_code": issued.code.code.reveal()}

    return _fresh_or_replayed(req, run)


def set_role(req: Request) -> Response:
    from backend.domain.identity import members

    return _answer(req, 200, lambda: {"member": members.set_role(*req.actor, req.params["user_id"], req.data,
                                                                 one_owner=_one_owner(req))})


def remove(req: Request) -> Response:
    from backend.domain.identity import members

    user_id = req.params["user_id"]

    def run() -> dict[str, Any]:
        members.remove_member(*req.actor, user_id)
        return {"removed": user_id}

    return _answer(req, 200, run)


def disable(req: Request) -> Response:
    from backend.domain.identity import members

    return _answer(req, 200, lambda: {"member": members.set_disabled(*req.actor, req.params["user_id"], True)})


def enable(req: Request) -> Response:
    from backend.domain.identity import members

    return _answer(req, 200, lambda: {"member": members.set_disabled(*req.actor, req.params["user_id"], False,
                                                                     one_owner=_one_owner(req))})


_TAG = "members"
_OWNER = "Needs the Library owner."
_400 = error("A field is missing or refused (invalid_request, with field).", MemberRefusal)
_400_KEYED = error("A field is missing or refused (invalid_request, with field), or the PRKS-Request-Key header "
                   "is not one UUID (invalid_request).", MemberRefusal)
_404 = error("No member of this Library has that id (not_found).", MemberRefusal)


def _409(text: str) -> Any:
    return error(text, MemberRefusal)


ROUTES = (
    route("GET", PATH, list_members, contract=Operation(
        "listMembers", "The Library's members", _TAG,
        {200: ok(MemberList, "By login.")}, description=_OWNER)),
    route("POST", PATH, create, outcome=Outcome.KEYED, step_up=True, contract=Operation(
        "createMember", "Create an account in this Library", _TAG,
        {201: ok(MemberCreated, "Created, without a password; the setup code is shown once."),
         200: ok(MemberAnswer, "The same request key and body again: the member, without a code; nothing changed."),
         400: _400_KEYED,
         409: _409("Another account has that login (login_taken), a loopback-owner testing instance grants no "
                   "other owner (one_owner), or the request key was used for another request (REQUEST_KEY_REUSED) "
                   "or closed (REQUEST_CLOSED).")},
        request=body(CreateMemberRequest),
        description=_OWNER + " The holder of the code chooses the password (POST /api/account/setup).")),
    route("PATCH", _ONE, set_role, outcome=Outcome.IDEMPOTENT, step_up=True, contract=Operation(
        "setMemberRole", "Change a member's role", _TAG,
        {200: ok(MemberAnswer, "The member now; a lower role ended their sessions in this Library."),
         400: _400, 404: _404,
         409: _409("It would leave the Library without an enabled owner who has a password and a passkey (last_owner), "
                   "a loopback-owner testing instance grants no other owner (one_owner), "
                   "or the member's sessions kept changing (membership_changed: nothing changed, send it again).")},
        request=body(SetRoleRequest), description=_OWNER)),
    route("DELETE", _ONE, remove, outcome=Outcome.IDEMPOTENT, step_up=True, contract=Operation(
        "removeMember", "Remove a member from this Library", _TAG,
        {200: ok(MemberRemoved, "Removed; their sessions in this Library ended."),
         404: _404,
         409: _409("It would leave the Library without an enabled owner who has a password and a passkey (last_owner), "
                   "or the member's sessions kept changing (membership_changed: nothing changed, send it again).")},
        description=_OWNER)),
    route("POST", _ONE + "/setup-code", setup_code, Body.NONE, outcome=Outcome.KEYED, step_up=True, contract=Operation(
        "newMemberSetupCode", "Issue a member a one-time code to choose a password", _TAG,
        {201: ok(SetupCodeIssued, "A new code; the earlier one no longer works. Spending it sets a new password "
                  "and ends every session and login device of the account."),
         200: ok(SetupCodeAnswer, "The same request key again: the expiry, without a code; nothing changed."),
         400: error("The PRKS-Request-Key header is not one UUID (invalid_request).", MemberRefusal),
         404: _404,
         409: _409("It is your own account (own_account), it is disabled (account_disabled) or it belongs to "
                   "another Library too (account_shared); the member's sessions kept changing "
                   "(membership_changed: nothing changed, the same key can be sent again); or the request key "
                   "was used for another request (REQUEST_KEY_REUSED) or closed (REQUEST_CLOSED).")},
        description=_OWNER)),
    route("POST", _ONE + "/disable", disable, Body.NONE, outcome=Outcome.IDEMPOTENT, step_up=True, contract=Operation(
        "disableMember", "Disable a member's account", _TAG,
        {200: ok(MemberAnswer, "Disabled: every session and login device of the account ended."),
         404: _404,
         409: _409("It is your own account (own_account), it would leave the Library without an enabled "
                   "owner who has a password and a passkey (last_owner), it belongs to another Library too (account_shared), "
                   "or the member's sessions kept changing (membership_changed: nothing changed, send it again).")},
        description=_OWNER)),
    route("POST", _ONE + "/enable", enable, Body.NONE, outcome=Outcome.IDEMPOTENT, step_up=True, contract=Operation(
        "enableMember", "Re-enable a member's account", _TAG,
        {200: ok(MemberAnswer, "Enabled; earlier sessions stay ended."),
         404: _404,
         409: _409("It belongs to another Library too (account_shared), or it is an owner and a loopback-owner "
                   "testing instance serves no other owner (one_owner), or the member's sessions kept changing "
                   "(membership_changed: nothing changed, send it again).")},
        description=_OWNER)),
)
