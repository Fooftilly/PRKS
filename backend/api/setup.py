"""``/api/setup``: browser first-run setup over HTTP (#612; :mod:`backend.domain.identity.web_setup`).

While a web process waits for setup it serves the **setup phase**
(:func:`handle_setup_phase`); every ``/api/`` request goes here instead of
through session admission:

- ``GET /api/setup``: ``{"state": "unconfigured" | "bootstrapping" | "ready",
  "storage": "choosable" | "fixed" | "restart_required"}``. Nothing else: no
  path, address, version or configuration value. ``storage`` says whether
  the page may offer to choose the Library folder (#720).
- ``POST /api/setup/storage`` ``{"token", "folder"}``: records ``folder`` as
  the Library folder for the next start (``backend.storage.choose``). 200
  ``{"folder", "created", "restart_required": true}``; afterwards setup is
  refused 409 ``restart_required`` until PRKS restarts. The token is checked
  first, as for setup. 409 ``storage_refused`` with the choice's ``reason``
  and ``message``: only the token holder sees it, and it may name the folder
  they typed.
- ``POST /api/setup`` ``{"token", "login", "display_name"?, "password",
  "library_name"?}``: runs setup. 200 ``{"state": "ready", "created",
  "setup_code"}``: ``setup_code`` is the owner's one-time code, or ``null``
  (no account was created, or the process has no sign-in). The page hands it
  to the sign-in page, where the owner registers a passkey; no session
  exists before that.
  The CSRF rule of every mutation applies (``backend.api.session``).
- Every other ``/api/`` route: 503 ``setup_pending``.

Refusals (``error`` is a stable code; the page picks its own text):

- 400 ``invalid_request`` with ``field`` and ``reason`` for unusable input,
  ``bootstrap_token_malformed`` for a token that cannot be one;
- 403 ``origin_not_allowed``; 403 ``bootstrap_token_invalid`` or
  ``bootstrap_token_expired``;
- 409 ``already_ready``, ``restart_required`` (a folder was chosen), ``setup_busy``, or ``setup_refused`` with the
  bootstrap's ``reason`` and fixed ``message`` (a data root that belongs to
  another database, say);
- 429 ``too_many_attempts`` with ``Retry-After``;
- 503 ``unavailable`` when the database could not be reached (retry).

Once the process serves normally, :func:`handle_after_setup` answers the
same routes: ``GET`` is ``{"state": "ready", "storage": "fixed"}`` and a
``POST`` is 409 ``already_ready``, for any visitor, signed in or not.

Nothing here logs. No reply carries a password or a hash, the only token in
a reply is the owner's setup code, to the bootstrap token holder, and only
the storage choice's replies, to the token holder, name a path.
"""

from __future__ import annotations

from typing import Any, Optional

from backend.api.session import (
    ANSWERED,
    HttpRequest,
    Reply,
    database_unavailable,
    origin_matches,
    refused_request,
    transport_allowed,
)
from backend.domain.identity.errors import RootPairingRefused
from backend.domain.identity.web_setup import (
    STATE_READY,
    STORAGE_FIXED,
    SetupBusy,
    SetupInputError,
    SetupPhase,
    TooManyAttempts,
    parse_request,
)
from backend.db.errors import DatabaseError
from backend.domain.identity import bootstrap_tokens
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from backend.storage.errors import StorageRootError

SETUP_PATH = "/api/setup"
SETUP_STORAGE_PATH = "/api/setup/storage"
MAX_FOLDER_CHARS = 4096

_TOKEN_REFUSALS = frozenset({"bootstrap_token_invalid", "bootstrap_token_expired"})
_UNAVAILABLE = Reply(503, {"error": "unavailable"})


def _error(status: int, error: str, **extra: Any) -> Reply:
    return Reply(status, {"error": error, **extra})


def _state(phase: SetupPhase) -> Reply:
    try:
        return Reply(200, {"state": phase.state(), "storage": phase.storage_choice()})
    except DatabaseError as exc:
        return database_unavailable(exc)


def _refusal(exc: RootPairingRefused) -> Reply:
    if exc.reason in _TOKEN_REFUSALS:
        return _error(403, exc.reason)
    if exc.reason in ("already_ready", "restart_required"):
        return _error(409, exc.reason)
    if exc.retryable or exc.reason == "database_unavailable":
        return _UNAVAILABLE
    # A fixed message naming at most instance and storage root IDs (errors.py).
    return _error(409, "setup_refused", reason=exc.reason, message=exc.message)


def _complete(phase: SetupPhase, request: HttpRequest) -> Optional[Reply]:
    if not origin_matches(request, phase.settings.public_origin):
        return refused_request("origin_not_allowed")
    data = request.read_json(None)
    if data is ANSWERED:
        return None  # the body reader already answered
    try:
        setup = parse_request(data)
    except SetupInputError as exc:
        if exc.reason == "bootstrap_token_malformed":
            security_events.record(Event.SETUP_COMPLETE, Outcome.REFUSED, reason=exc.reason)
            return _error(400, "bootstrap_token_malformed", field="token")
        return _error(400, "invalid_request", field=exc.field, reason=exc.reason)
    try:
        done = phase.complete(setup)
    except TooManyAttempts as exc:
        return Reply(429, {"error": "too_many_attempts"}, (("Retry-After", str(exc.retry_after)),))
    except SetupBusy:
        return _error(409, "setup_busy")
    except RootPairingRefused as exc:
        return _refusal(exc)
    return Reply(
        200,
        {"state": STATE_READY, "created": done.created,
         "setup_code": None if done.code is None else done.code.code.reveal(),
         "setup_code_unavailable": done.code_unavailable},
    )


def _choose(phase: SetupPhase, request: HttpRequest) -> Optional[Reply]:
    if not origin_matches(request, phase.settings.public_origin):
        return refused_request("origin_not_allowed")
    data = request.read_json(None)
    if data is ANSWERED:
        return None
    if not isinstance(data, dict):
        return _error(400, "invalid_request", field="body", reason="invalid_request")
    raw_token = data.get("token")
    if not isinstance(raw_token, str) or not raw_token.strip():
        return _error(400, "invalid_request", field="token", reason="required")
    try:
        token = bootstrap_tokens.parse_token(raw_token)
    except RootPairingRefused:
        security_events.record(Event.SETUP_CHOOSE_FOLDER, Outcome.REFUSED, reason="bootstrap_token_malformed")
        return _error(400, "bootstrap_token_malformed", field="token")
    folder = data.get("folder")
    if not isinstance(folder, str) or not folder.strip():
        return _error(400, "invalid_request", field="folder", reason="required")
    if len(folder) > MAX_FOLDER_CHARS or "\x00" in folder:
        return _error(400, "invalid_request", field="folder", reason="invalid")
    try:
        chosen = phase.choose_folder(token, folder)
    except TooManyAttempts as exc:
        return Reply(429, {"error": "too_many_attempts"}, (("Retry-After", str(exc.retry_after)),))
    except SetupBusy:
        return _error(409, "setup_busy")
    except RootPairingRefused as exc:
        return _refusal(exc)
    except StorageRootError as exc:
        return _error(409, "storage_refused", reason=exc.reason, message=exc.message)
    except DatabaseError as exc:
        return database_unavailable(exc)
    return Reply(200, {"folder": chosen.root, "created": chosen.created, "restart_required": True})


def handle_setup_phase(phase: SetupPhase, request: HttpRequest) -> Optional[Reply]:
    """Answer an ``/api/`` request of the setup phase; ``None`` when the body reader already answered."""
    if request.method == "POST" and not transport_allowed(phase.settings, request):
        return refused_request("https_required")
    if request.path == SETUP_PATH:
        if request.method in ("GET", "HEAD"):
            return _state(phase)
        if request.method == "POST":
            return _complete(phase, request)
        return Reply(405, {"error": "method_not_allowed"}, (("Allow", "GET, HEAD, POST"),))
    if request.path == SETUP_STORAGE_PATH:
        if request.method == "POST":
            return _choose(phase, request)
        return Reply(405, {"error": "method_not_allowed"}, (("Allow", "POST"),))
    return _error(503, "setup_pending")


def handle_after_setup(request: HttpRequest) -> Optional[Reply]:
    """``/api/setup`` and ``/api/setup/storage`` of a process that serves normally; ``None`` for every other route."""
    if request.path == SETUP_STORAGE_PATH:
        if request.method == "POST":
            return _error(409, "already_ready")
        return Reply(405, {"error": "method_not_allowed"}, (("Allow", "POST"),))
    if request.path != SETUP_PATH:
        return None
    if request.method in ("GET", "HEAD"):
        return Reply(200, {"state": STATE_READY, "storage": STORAGE_FIXED})
    if request.method == "POST":
        return _error(409, "already_ready")
    return Reply(405, {"error": "method_not_allowed"}, (("Allow", "GET, HEAD, POST"),))
