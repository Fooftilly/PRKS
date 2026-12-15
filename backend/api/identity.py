"""The contracts of the paths admission answers itself (#1431).

``POST /api/login`` (and its ``/passkey`` and ``/recovery`` second steps), ``POST /api/logout``,
``POST /api/account/password``, ``POST /api/account/setup`` (and ``/passkey``) and ``GET /api/session``
(:mod:`backend.api.session`) and ``/api/setup`` (:mod:`backend.api.setup`)
are answered before the route table is consulted, so they are not in
``backend.api.ROUTES``. Their contracts live here, on routes that are never
served, so that the one OpenAPI document covers every ``/api/`` path.
"""

from __future__ import annotations

from backend.api_contract.identity import (
    AccountSessions,
    EndMemberSessionsRequest,
    EndSessionsRequest,
    LoginRequest,
    MemberSessions,
    MemberSessionsEnded,
    PasswordChanged,
    PasswordChangeRequest,
    PasswordSet,
    PasswordSetupRequest,
    PasswordRefusal,
    PasskeySignInRequest,
    PasskeyStep,
    RecoverySignInRequest,
    SessionsEnded,
    SessionState,
    SetupDone,
    SetupPasskeyOptions,
    SetupPasskeyRequest,
    SetupRefusal,
    SetupRequest,
    SetupState,
    SignedIn,
    SignedOut,
    StorageChoiceRequest,
    StorageChosen,
)
from backend.api_contract.errors import ApiErrorEnvelope
from backend.api_contract.operation import Header, Operation, Reply, Schema, body, error, ok
from backend.web.http import Request, Response
from backend.web.routing import Body, Outcome, route


def _answered_by_admission(req: Request) -> Response:  # pragma: no cover - never routed
    raise AssertionError(f"{req.method} {req.path} is answered by admission, not the route table")


_TAG = "identity"
_SIGN_IN_COOKIE = Header("The waiting sign-in cookie (prks_sign_in, __Host-prks_sign_in under HTTPS), five minutes.",
                         required=True)
_SET_COOKIE = Header("The session cookie (prks_session, __Host-prks_session under HTTPS); on a login also the login device cookie.", required=True)
_EPOCH = Header("The Library's current epoch.", required=True)
_RETRY = {"Retry-After": Header("Seconds to wait.", {"type": "string", "pattern": "^[0-9]+$"}, required=True)}
_ORIGIN = error("The Origin or Sec-Fetch-Site is not allowed (origin_not_allowed).")
_UNAVAILABLE = error("The database is unavailable (unavailable).")
_SIGN_IN_UNAVAILABLE = error("The database is unavailable (unavailable), or the server is still in "
                             "first-run setup (setup_pending).")


def _throttled(text: str, schema: Schema = ApiErrorEnvelope) -> Reply:
    return Reply(text, schema, headers=_RETRY)


_SETUP_400 = error("A field is missing or refused (invalid_request, with field and reason), or the token "
                   "is not a bootstrap token (bootstrap_token_malformed).", SetupRefusal)
_SETUP_403 = error("The bootstrap token is wrong or expired (bootstrap_token_invalid, "
                   "bootstrap_token_expired), or the Origin is not allowed (origin_not_allowed).", SetupRefusal)
_SETUP_429 = _throttled("Too many refused tokens (too_many_attempts).", SetupRefusal)

_SESSION_READ = Operation(
    "getSession", "The signed-in session: user, Library, epoch and expiry", _TAG,
    {200: ok(SessionState, "The session, renewed on the server; the cookie is not set again.",
             headers={"PRKS-Library-Epoch": _EPOCH}),
     401: error("No live session (not_authenticated)."),
     403: error("The session's user is no longer a member of the Library."),
     503: _SIGN_IN_UNAVAILABLE},
    session="optional",
    description="In loopback-owner mode every request acts as the owner and needs no cookie.")
_SETUP_READ = Operation(
    "getSetupState", "How far first-run setup is", _TAG,
    {200: ok(SetupState, "The setup state; ready, with storage fixed, once the server serves normally."),
     503: _UNAVAILABLE},
    session="none")

IDENTITY_ROUTES = (
    route("POST", "/api/login", _answered_by_admission, outcome=Outcome.UNPROTECTED, contract=Operation(
        "login", "Check the password of a sign-in to the Library this server serves", _TAG,
        {200: ok(PasskeyStep, "The password is right: answer the passkey options within five minutes "
                              "(POST /api/login/passkey or /api/login/recovery).",
                 headers={"Set-Cookie": _SIGN_IN_COOKIE}),
         400: error("A forwarded client address is malformed (invalid_request)."),
         401: error("Any refused login, alike for every account (invalid_credentials)."),
         403: error("The password is right but the account has no passkey (passkey_setup_required): only a "
                    "one-time code adds one. Or the Origin is not allowed (origin_not_allowed)."),
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         429: _throttled("Too many attempts (too_many_attempts)."),
         503: _SIGN_IN_UNAVAILABLE},
        request=body(LoginRequest), session="none")),
    route("POST", "/api/login/passkey", _answered_by_admission, outcome=Outcome.UNPROTECTED, contract=Operation(
        "loginPasskey", "Finish a sign-in with a passkey", _TAG,
        {200: ok(SignedIn, "Signed in: sets the session and login device cookies, clears the waiting sign-in "
                           "and replaces this browser's earlier session.",
                 headers={"Set-Cookie": _SET_COOKIE, "PRKS-Library-Epoch": _EPOCH}),
         400: error("The body is not an object (invalid_request)."),
         401: error("No waiting sign-in (sign_in_expired), the answer proves no passkey of the account "
                    "(passkey_refused), or the sign-in can no longer finish (invalid_credentials). The waiting "
                    "sign-in ends: start again with the password."),
         403: _ORIGIN,
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         503: _SIGN_IN_UNAVAILABLE},
        request=body(PasskeySignInRequest), session="sign_in")),
    route("POST", "/api/login/recovery", _answered_by_admission, outcome=Outcome.UNPROTECTED, contract=Operation(
        "loginRecoveryCode", "Finish a sign-in with a recovery code instead of a passkey", _TAG,
        {200: ok(SignedIn, "Signed in, and the code is used up; recovery_codes_left says how many remain.",
                 headers={"Set-Cookie": _SET_COOKIE, "PRKS-Library-Epoch": _EPOCH}),
         400: error("The body is not an object, or code is not a string (invalid_request)."),
         401: error("No waiting sign-in (sign_in_expired), not an unused recovery code of the account "
                    "(recovery_code_invalid), or the sign-in can no longer finish (invalid_credentials). The "
                    "waiting sign-in ends: start again with the password."),
         403: _ORIGIN,
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         503: _SIGN_IN_UNAVAILABLE},
        request=body(RecoverySignInRequest), session="sign_in")),
    route("POST", "/api/account/setup/passkey", _answered_by_admission, outcome=Outcome.IDEMPOTENT,
          contract=Operation(
        "setupPasskeyOptions", "Start registering the first passkey with a one-time setup code", _TAG,
        {200: ok(SetupPasskeyOptions, "Registration options for navigator.credentials.create; null when the "
                                      "account has a passkey. A new request replaces the stored challenge."),
         400: error("The body is not an object (invalid_request), or the policy refused the new password "
                    "(password_refused, with reason): no challenge is stored.", PasswordRefusal),
         403: error("The code is unknown, used, replaced or expired, or the account is disabled "
                    "(setup_code_invalid); or the Origin is not allowed (origin_not_allowed)."),
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         503: _SIGN_IN_UNAVAILABLE},
        request=body(SetupPasskeyRequest), session="none")),
    route("POST", "/api/logout", _answered_by_admission, Body.NONE, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "logout", "Sign out: revoke the presented session", _TAG,
        {200: ok(SignedOut, "Signed out (also without a session): clears the session cookie.",
                 headers={"Set-Cookie": _SET_COOKIE}),
         403: _ORIGIN,
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         503: _SIGN_IN_UNAVAILABLE},
        session="optional")),
    route("GET", "/api/members/{user_id}/sessions", _answered_by_admission, contract=Operation(
        "listMemberSessions", "A member's live sessions in this Library", "members",
        {200: ok(MemberSessions, "Most recently used first."),
         401: error("No live session (not_authenticated)."),
         403: error("The signed-in user is not the Library owner (forbidden)."),
         404: error("No member of this Library has that id (not_found), or the server acts as its owner "
                    "without sign-in (loopback-owner mode)."),
         503: _UNAVAILABLE},
        session="required", description="Needs the Library owner.")),
    route("POST", "/api/members/{user_id}/sessions/end", _answered_by_admission, outcome=Outcome.IDEMPOTENT,
          contract=Operation(
        "endMemberSessions", "Sign out one or every session of a member in this Library", "members",
        {200: ok(MemberSessionsEnded, "The live sessions that ended. The owner's own session never ends here."),
         400: error("The body is not an object or names neither one session nor all (invalid_request)."),
         401: error("No live session (not_authenticated)."),
         403: error("The owner's current password is wrong (current_password_invalid), the signed-in user is "
                    "not the Library owner (forbidden), or the Origin is not allowed (origin_not_allowed)."),
         404: error("No member of this Library has that id, or the session is not live (not_found, "
                    "session_not_found); or loopback-owner mode."),
         409: error("The member kept signing in while the sessions were ended (membership_changed): "
                    "nothing ended; send it again."),
         429: _throttled("Too many attempts (too_many_attempts)."),
         503: _UNAVAILABLE},
        request=body(EndMemberSessionsRequest), session="required",
        description="Needs the Library owner and their current password.")),
    route("POST", "/api/account/setup", _answered_by_admission, outcome=Outcome.IDEMPOTENT,
          contract=Operation(
        "setPasswordWithCode", "Choose an account's password with a one-time setup code", _TAG,
        {200: ok(PasswordSet, "Set: the code is used up, and every session and login device of the account "
                              "ended. When the account had no passkey, the new one is stored and its recovery "
                              "codes are in the answer, once. Sign in with the new password and the passkey."),
         400: error("The body is not an object (invalid_request), the policy refused the new password "
                    "(password_refused, with reason), the account has no passkey and none was sent "
                    "(passkey_required), or the passkey answer was refused (passkey_refused: ask for new "
                    "options). The code still works.", PasswordRefusal),
         403: error("The code is unknown, used, replaced or expired, or the account is disabled "
                    "(setup_code_invalid); or the Origin is not allowed (origin_not_allowed)."),
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         503: _SIGN_IN_UNAVAILABLE},
        request=body(PasswordSetupRequest), session="none",
        description="A used code refuses a repeat.")),
    route("POST", "/api/account/password", _answered_by_admission, outcome=Outcome.IDEMPOTENT,
          contract=Operation(
        "changePassword", "Change the signed-in user's password", _TAG,
        {200: ok(PasswordChanged, "Changed: every session of the user ended; a new session cookie is set "
                                  "for this browser.", headers={"Set-Cookie": _SET_COOKIE}),
         400: error("The body is not an object (invalid_request), or the policy refused the new password "
                    "(password_refused, with reason).", PasswordRefusal),
         401: error("No live session (not_authenticated)."),
         403: error("The current password is wrong (current_password_invalid), the session's user is not "
                    "a member, or the Origin is not allowed (origin_not_allowed)."),
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         409: error("Another password change committed first (password_changed); nothing was changed."),
         429: _throttled("Too many attempts (too_many_attempts)."),
         503: _UNAVAILABLE},
        request=body(PasswordChangeRequest), session="required")),
    route("GET", "/api/account/sessions", _answered_by_admission, contract=Operation(
        "listAccountSessions", "List the signed-in user's live sessions", _TAG,
        {200: ok(AccountSessions, "Every live session of the user, most recently used first; not cached."),
         401: error("No live session (not_authenticated)."),
         403: error("The session's user is not a member of the Library."),
         404: error("The server acts as its owner without sign-in (loopback-owner mode)."),
         503: _UNAVAILABLE},
        session="required")),
    route("POST", "/api/account/sessions/end", _answered_by_admission, outcome=Outcome.IDEMPOTENT,
          contract=Operation(
        "endAccountSessions", "Sign out one of the user's sessions, or every other one", _TAG,
        {200: ok(SessionsEnded, "Ended; clears this browser's cookie when its own session was ended.",
                 headers={"Set-Cookie": Header("Clears the session cookie, only when this browser's own "
                                               "session was ended.")}),
         400: error("The body is not an object, or names neither or both of session_id and others "
                    "(invalid_request)."),
         401: error("No live session (not_authenticated)."),
         403: error("The current password is wrong (current_password_invalid), the session's user is not "
                    "a member, or the Origin is not allowed (origin_not_allowed)."),
         404: error("No live session of the user has that id (session_not_found), or the server acts as "
                    "its owner without sign-in (loopback-owner mode)."),
         429: _throttled("Too many attempts (too_many_attempts)."),
         503: _UNAVAILABLE},
        request=body(EndSessionsRequest), session="required")),
    route("GET", "/api/session", _answered_by_admission, contract=_SESSION_READ),
    route("HEAD", "/api/session", _answered_by_admission, contract=_SESSION_READ.head()),
    route("GET", "/api/setup", _answered_by_admission, contract=_SETUP_READ),
    route("HEAD", "/api/setup", _answered_by_admission, contract=_SETUP_READ.head()),
    route("POST", "/api/setup", _answered_by_admission, outcome=Outcome.UNPROTECTED, contract=Operation(
        "completeSetup", "Create the owner and the Library with the bootstrap token", _TAG,
        {200: ok(SetupDone, "Setup is complete; the owner registers a passkey with setup_code on the sign-in "
                            "page, or with an operator's code when setup_code_unavailable is true."),
         400: _SETUP_400, 403: _SETUP_403,
         409: error("Setup is already complete or needs a restart (already_ready, restart_required), another "
                    "attempt is running (setup_busy), or the pairing was refused (setup_refused, with reason "
                    "and message).", SetupRefusal),
         429: _SETUP_429, 503: _UNAVAILABLE},
        request=body(SetupRequest), session="none")),
    route("POST", "/api/setup/storage", _answered_by_admission, outcome=Outcome.UNPROTECTED, contract=Operation(
        "chooseSetupStorage", "Choose the storage folder before setup completes", _TAG,
        {200: ok(StorageChosen, "The folder is recorded; the server must restart to use it."),
         400: _SETUP_400, 403: _SETUP_403,
         409: error("Setup is already complete or needs a restart (already_ready, restart_required), another "
                    "attempt is running (setup_busy), the pairing was refused (setup_refused) or the folder "
                    "was (storage_refused), with reason and message.", SetupRefusal),
         429: _SETUP_429, 503: _UNAVAILABLE},
        request=body(StorageChoiceRequest), session="none")),
)
