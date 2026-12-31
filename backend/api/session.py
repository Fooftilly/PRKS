"""HTTP authentication boundary (``docs/postgresql-architecture.md`` §9.3, §9.4, §10.4; L-ID-1 #626).

Every web process uses it (PG-C2 #641; ``PRKS_AUTH`` picks the mode,
:mod:`backend.domain.identity.web_start`). ``backend.web.dispatch`` calls
:func:`handle` once for every ``/api/`` request, before any route runs, and
either runs the route (:class:`Admitted`) or sends the :class:`Reply`.

**Identity routes** (no Library epoch; they act on no Library content):

- ``POST /api/login`` ``{"login", "password"}``: the password step. 200
  ``{"signed_in": false, "passkey": <request options>}`` sets the
  ``prks_sign_in`` cookie (5 minutes, one use); 401 ``invalid_credentials``
  for every refusal that could tell accounts apart; 403
  ``passkey_setup_required`` for a right password on an account without a
  passkey; 429 ``too_many_attempts`` with ``Retry-After``; 503
  ``unavailable``.
- ``POST /api/login/passkey`` ``{"credential"}`` or ``POST
  /api/login/recovery`` ``{"code"}``: the second step, with the
  ``prks_sign_in`` cookie. 200 sets the session cookie and a rotated
  login-device cookie and returns the session payload and the account's
  security notices from before this sign-in (a recovery code adds
  ``recovery_codes_left``); 401 ``sign_in_expired``, ``passkey_refused`` or
  ``recovery_code_invalid``: the browser signs in again from the password.
  Every answer clears the ``prks_sign_in`` cookie.
- ``POST /api/logout``: revokes the presented session and clears its cookie;
  always 200 (signing out twice is not an error).
- ``GET /api/session``: 401 ``not_authenticated``, or the session payload:
  instance, user, Library (id, name, role, ``epoch``) and expiry, the scope
  key of §10.3. It renews the session row; it never sets the cookie.

- ``POST /api/account/password`` ``{"current_password", "new_password"}``:
  the signed-in member changes their own password
  (:func:`credentials.change_password`). 200 ends every session of the user
  and sets a new session cookie for this browser; 403
  ``current_password_invalid``; 400 ``password_refused`` with the policy
  ``reason`` (``password_unchanged`` for the current password); 401 when
  the session ended before the write; 409 ``password_changed`` when another
  change won; 429 ``too_many_attempts`` with ``Retry-After`` (the user's
  ``reauth:`` limiter key, apart from sign-in attempts).

- ``GET /api/account/sessions``: the signed-in user's live sessions, in
  every Library, with ``current`` on the one that asked (``no-store``).
- ``POST /api/account/sessions/end`` ``{"current_password", "session_id"}``
  or ``{"current_password", "others": true}``: after the current password,
  counted as for a change, signs out that session or every other one
  (:func:`credentials.end_own_sessions`). 404 ``session_not_found`` for an id
  that is not a live session of the user. Ending this browser's own session
  clears its cookie.

- ``GET /api/account/notices``: the signed-in user's security notices
  (:mod:`account_notices`), each with the ``version`` that ``POST
  /api/account/notices/dismiss`` ``{"versions"}`` names to delete it.

- ``POST /api/account/setup/passkey`` ``{"code", "new_password"}``: needs
  no session. The passkey creation options for the code's account, or
  ``null`` when the account has a passkey. The password policy runs first,
  so no passkey is made for a password the spend refuses. 403
  ``setup_code_invalid``; 400 ``password_refused`` with the policy ``reason``.
- ``POST /api/account/setup`` ``{"code", "new_password", "passkey"?}``:
  needs no session. The holder of a one-time setup code (:mod:`setup_codes`)
  chooses the account's password. An account without a passkey must send
  the new passkey, and the answer carries its ten recovery codes, shown
  once. Then they sign in. 403 ``setup_code_invalid`` for a code that is
  unknown, used, replaced or expired, or whose account is disabled; 400
  ``password_refused`` with the policy ``reason``, ``passkey_required`` or
  ``passkey_refused`` (the code still works).

- ``GET /api/members/:id/sessions``: the Library owner lists a member's live
  sessions in this Library (``no-store``); 404 ``not_found`` for an id that
  is not a member of it. ``POST /api/members/:id/sessions/end``
  ``{"current_password", "session_id"}`` or ``{"current_password", "all":
  true}``: after the owner's current password, counted under the owner's
  ``reauth:`` key, signs out that session or every one of the member here
  (:func:`credentials.end_member_sessions`); the owner's own session is never
  ended. 404 ``not_found`` for an id that is no member of this Library,
  ``session_not_found`` for a session of the member that is not live; 409
  ``membership_changed`` when the member kept signing in and nothing ended. A reader or editor is refused 403 before any password check.

In loopback-owner mode there is no login, passkey, logout, password change,
session list, password setup or member session list (404); every request acts as the owner.

**Every other ``/api/`` route** needs a live session for the one Library this
process serves (401), then ``authorize()`` for the route's capability in its
own transaction: ``library_query`` for reads and for mutations that change no
Library content, ``library_command`` (maintenance lock, epoch fence) for
Library mutations. A Library mutation must send ``PRKS-Library-Epoch``
exactly once, as a decimal integer from 1 to the largest ``bigint`` without
sign, spaces or leading zeros (400 ``LIBRARY_EPOCH_REQUIRED`` otherwise,
checked before the capability); then, for an authorized actor only,
maintenance is 503 ``MAINTENANCE`` and another epoch than the Library's 409
``LIBRARY_EPOCH_CHANGED``. Admitted responses carry the Library's current
epoch in ``PRKS-Library-Epoch``. Two reads act on the epoch they read: ``GET
/api/persons/<id>/profile-image`` may fill the Person's cached portrait and
``GET /api/remote-images`` a saved remote image, each a Library command, and
an ``<img>`` sends no epoch, so its context carries the
epoch admission read and a restore since then fences the fill.

The admission check runs in its own transaction and commits before the route
runs. The route's Library commands run inside ``library_command`` themselves
and are fenced up to their commit; a refusal they raise is answered as
admission answers it (:func:`route_failure`; "What admission covers" in
``docs/login-security.md``). As with every caller of these
helpers, the route owns its Library predicates (``library_scope`` trust
boundary); nothing here scopes rows.

**CSRF** (every ``/api/`` mutation, the identity routes included): at most one
``Sec-Fetch-Site``, and if present it is ``same-origin``; then either exactly
one ``Origin`` that equals the expected origin, or no ``Origin`` with
``Sec-Fetch-Site: same-origin``. The expected origin is ``PRKS_PUBLIC_ORIGIN``
when it is set (and then only it: a plain-http request to the same host is
cross-origin), otherwise the request's own origin from its validated
``Host``: ``https`` when PRKS served it over its own TLS
(``PRKS_TLS_CERT_FILE``, #1339), ``http`` otherwise. Cookies are ``Secure``
and ``__Host-`` prefixed behind an ``https`` public origin and over PRKS's
own TLS.
The expected origin is never derived from ``X-Forwarded-*``. The only
forwarded value used anywhere is ``X-Forwarded-For`` for the login limiter's
address key, and only from a peer in ``PRKS_TRUSTED_PROXIES``.

Nothing here logs. Tokens leave the process only in ``Set-Cookie``; no reply
body carries a token, a hash or a password.
"""

from __future__ import annotations

import ipaddress
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timezone
from urllib.parse import unquote
from backend.web.http import Headers, cookie_values, same_origin_fetch
from typing import Any, Optional, Union

from backend.db.errors import DatabaseError, TransientDatabaseError
from backend.domain.identity import account_factors, account_notices, credentials, login as login_module, sessions, setup_codes
from backend.domain.identity.account_factors import FactorOutcome, FactorResult, PasskeyInfo
from backend.domain.identity.account_notices import Notice, Notices
from backend.domain.identity.authorization import (
    AccessRefused,
    Capability,
    Refusal,
    record_grant,
    record_privilege_refusal,
    record_refusal,
)
from backend.domain.identity.credentials import ChangeOutcome, EndOutcome
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.login import DEVICE_TOKEN_LIFETIME, LoginOutcome, LoginResult, login
from backend.domain.identity.passkeys import CEREMONY_TIMEOUT, RelyingParty, assertion_options
from backend.domain.identity.login_limiter import ClientAddress
from backend.domain.identity.request_context import RequestContext, parse_epoch
from backend.domain.identity.secret_tokens import (
    COOKIE_PATH,
    HOST_PREFIX,
    LOGIN_DEVICE_COOKIE,
    SESSION_COOKIE,
    SIGN_IN_COOKIE,
)
from backend.domain.identity.session_device import DeviceNameRefused, device_name, device_of
from backend.domain.identity.sessions import ValidSession
from backend.domain.identity.setup_codes import OptionsOutcome, SetOutcome
from backend.domain.identity.web_start import AuthMode, Origin, OriginParser, WebAuth, WebAuthSettings
from backend.runtime import security_events
from backend.runtime.security_events import Event
from backend.runtime.security_events import Outcome as SecurityOutcome

EPOCH_HEADER = "PRKS-Library-Epoch"
LOGIN_PATH = "/api/login"
LOGIN_PASSKEY_PATH = "/api/login/passkey"
LOGIN_RECOVERY_PATH = "/api/login/recovery"
LOGOUT_PATH = "/api/logout"
SESSION_PATH = "/api/session"
PASSWORD_PATH = "/api/account/password"
SESSIONS_PATH = "/api/account/sessions"
END_SESSIONS_PATH = "/api/account/sessions/end"
SETUP_PASSWORD_PATH = "/api/account/setup"
SETUP_PASSKEY_PATH = "/api/account/setup/passkey"
PASSKEYS_PATH = "/api/account/passkeys"
PASSKEY_OPTIONS_PATH = "/api/account/passkeys/options"
RECOVERY_CODES_PATH = "/api/account/recovery-codes"
STEP_UP_PATH = "/api/account/step-up"
STEP_UP_OPTIONS_PATH = "/api/account/step-up/options"
NOTICES_PATH = "/api/account/notices"
DISMISS_NOTICES_PATH = "/api/account/notices/dismiss"

_MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_READ_METHODS = frozenset({"GET", "HEAD"})

# Mutations that change Library administration rather than content.
_ADMIN_MUTATIONS = frozenset({"/api/settings"})
# Importing or deleting a citation style feeds the Library's style setting.
_CITATION_STYLES = "/api/citation-styles"
# The sites whose players the Library shows.
_PLAYER_SITES = "/api/player-sites"
# So is downloading or removing a dictionary: it takes hundreds of megabytes on the server.
_DICTIONARIES = "/api/dictionaries"
# Reads only the Library owner may make.
_ADMIN_READS = frozenset({
    "/api/diagnostics/jobs", "/api/diagnostics/performance", "/api/deployment-settings", "/api/storage-status", "/api/docs",
    "/api/player-sites/test-frame",
})
# Mutations that change no Library content: authorized, never epoch-fenced.
# Mutations whose route looks up its ledger before it fences the epoch.
_LEDGERED_MUTATIONS = frozenset({"/api/sync/operations"})

# Reads that may fill a derived cache in the Library (a Person's portrait,
# fetched from its ``image_url`` on a miss, or a saved remote image). The
# fill is a Library command, so it needs an acted-on epoch, and a browser
# ``<img>`` sends none: admission gives the context the epoch it just read. A restore since then refuses the
# fill (``LIBRARY_EPOCH_CHANGED``), and the route serves the image uncached.
def fills_derived_cache(method: str, path: str) -> bool:
    if method == "GET" and path == "/api/remote-images":
        return True  # a saved copy of a remote image (#1351)
    parts = path.split("/")
    return (method == "GET" and len(parts) == 5 and parts[1:3] == ["api", "persons"]
            and bool(parts[3]) and parts[4] == "profile-image")


# Rows of the signed-in user alone, so a reader may write them.
_READING_PLACE = re.compile(r"/api/assets/[^/]+/reading-place")
_OWN_LISTS = ("/api/activity", "/api/pins")

_NON_LIBRARY_MUTATIONS = {
    "/api/client-errors": Capability.READ_LIBRARY,  # a browser error report, logged only
    "/api/citations": Capability.READ_LIBRARY,  # a read sent as POST: a selection does not fit a URL
    "/api/diagnostics/performance/reset": Capability.ADMIN_LIBRARY,  # process counters
}


def epoch_fenced(method: str, path: str) -> bool:
    """Whether admission holds this ``/api/`` request to the Library epoch (400/409)."""
    return method in _MUTATING_METHODS and path not in _NON_LIBRARY_MUTATIONS


def ledgered(path: str) -> bool:
    """Whether a replay of this mutation answers from its ledger, whatever the epoch."""
    return path in _LEDGERED_MUTATIONS


@dataclass(frozen=True)
class Reply:
    """A response :func:`handle` decided; the route does not run."""

    status: int
    body: dict[str, Any]
    headers: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class Admitted:
    """Run the route; ``epoch`` is the Library's current epoch for the response header.

    ``context`` is the :class:`RequestContext` admission authorized: the
    dispatcher keeps it as ``Request.context`` and every route passes it to
    the domain commands, so a route acts for this session and claimed epoch.
    """

    epoch: int
    context: RequestContext


class _Answered:
    """The body reader already answered the request (bad media type, bad JSON)."""


ANSWERED = _Answered()
Outcome = Union[Reply, Admitted, _Answered]


@dataclass(frozen=True)
class HttpRequest:
    method: str
    path: str
    headers: Headers
    peer: str  # the TCP peer address
    request_host: tuple[str, Optional[int]]  # the validated Host header
    scheme: str  # "https" when PRKS itself served the request over TLS
    parse_origin: OriginParser
    # Reads the JSON body; returns ANSWERED when it already sent a refusal.
    # A refused body names the session the handler resolved (None before one).
    read_json: Callable[[Optional[ValidSession]], object]
    # The route fences the epoch itself, after a ledger lookup (the PostgreSQL
    # sync protocol, §7.3): admission authorizes it but leaves the fence there.
    route_fences_epoch: bool = False
    # The resolved route answers a recorded request outcome before it fences
    # the epoch (``Route.recalls_outcome``).
    recalls_outcome: bool = False
    # The resolved route needs a step-up (``Route.step_up``).
    needs_step_up: bool = False
    # A route matched. An unknown path or method is still authenticated, then answered 404 or 405.
    routed: bool = False

    def all(self, name: str) -> list[str]:
        return self.headers.get_all(name)


# --- replies -------------------------------------------------------------------------------


def _error(status: int, error: str, headers: tuple[tuple[str, str], ...] = ()) -> Reply:
    return Reply(status, {"error": error}, headers)


def _refused(refusal: Refusal) -> Reply:
    return Reply(refusal.http_status, {"error": refusal.code, "code": refusal.code, "message": refusal.message})


_UNAVAILABLE = _error(503, "unavailable")




def refused_request(code: str) -> Reply:
    """403 for a transport or origin refusal before admission, recorded as ``request.refused``."""
    security_events.record(Event.REQUEST_REFUSED, SecurityOutcome.REFUSED, reason=code)
    return _error(403, code)


def database_unavailable(exc: BaseException, session: Optional[ValidSession] = None) -> Reply:
    """503 for a database failure a handler answers itself; a privilege refusal is still a ``control.refused`` event."""
    record_privilege_refusal(exc, None if session is None else session.user_id,
                             None if session is None else session.library_id)
    return _UNAVAILABLE


def _access_refused(refusal: Refusal, session: Optional[ValidSession]) -> Reply:
    if session is not None:
        record_refusal(refusal, session.user_id, session.library_id)
    return _refused(refusal)


def _secure(settings: WebAuthSettings, request: HttpRequest) -> bool:
    """``Secure`` cookies behind an https public origin or over PRKS's own TLS."""
    return settings.secure_cookies or request.scheme == "https"


def cookie_name(settings: WebAuthSettings, request: HttpRequest, base: str) -> str:
    """``__Host-`` under HTTPS: only this origin, over a secure channel, with ``Path=/``, can set it."""
    return HOST_PREFIX + base if _secure(settings, request) else base


def set_cookie(
    settings: WebAuthSettings, request: HttpRequest, base: str, value: str, *, max_age: int
) -> tuple[str, str]:
    parts = [
        f"{cookie_name(settings, request, base)}={value}", f"Path={COOKIE_PATH}",
        f"Max-Age={max(0, max_age)}", "HttpOnly", "SameSite=Strict",
    ]
    if _secure(settings, request):
        parts.append("Secure")
    return ("Set-Cookie", "; ".join(parts))


def session_cookie(settings: WebAuthSettings, request: HttpRequest, token: str) -> tuple[str, str]:
    """The cookie of a session just created. It is set once and lives to the session's maximum lifetime.

    The server enforces the idle period. A renewal never sets the cookie again, so a
    late answer cannot put back a token that a password change or sign-out ended.
    """
    return set_cookie(settings, request, SESSION_COOKIE, token, max_age=int(settings.lifetime.maximum.total_seconds()))


def _cleared_session_cookie(auth: WebAuth, request: HttpRequest) -> tuple[str, str]:
    return set_cookie(auth.settings, request, SESSION_COOKIE, "", max_age=0)


def _device_cookie(auth: WebAuth, request: HttpRequest, token: str) -> tuple[str, str]:
    return set_cookie(
        auth.settings, request, LOGIN_DEVICE_COOKIE, token,
        max_age=int(DEVICE_TOKEN_LIFETIME.total_seconds()),
    )


# --- request inputs ------------------------------------------------------------------------


def cookie(request: HttpRequest, name: str) -> Optional[str]:
    """The one value of cookie ``name``; ``None`` when absent or sent more than once."""
    values = cookie_values(request.all("Cookie"), name)
    return values[0] if len(values) == 1 else None


def _read_cookie(auth: WebAuth, request: HttpRequest, base: str) -> Optional[str]:
    # Under HTTPS only the prefixed name counts: a sibling host or a
    # plain-HTTP response can plant the bare name, never the prefixed one.
    return cookie(request, cookie_name(auth.settings, request, base))


def _default_port(scheme: str) -> int:
    return 443 if scheme == "https" else 80


def _normalized(origin: Origin) -> tuple[str, str, int]:
    scheme, hostname, port = origin
    return scheme, hostname, _default_port(scheme) if port is None else port


def origin_allowed(request: HttpRequest, auth: WebAuth) -> bool:
    """The §9.3 CSRF rule for a mutation (see the module docs)."""
    return origin_matches(request, auth.settings.public_origin)


def origin_matches(request: HttpRequest, public_origin: Optional[Origin]) -> bool:
    """:func:`origin_allowed` for an expected ``public_origin`` (``None``: the request's own)."""
    fetch_sites = request.all("Sec-Fetch-Site")
    same_origin = same_origin_fetch(fetch_sites)
    if fetch_sites and not same_origin:
        return False
    origins = request.all("Origin")
    if not origins:
        return same_origin
    if len(origins) != 1:
        return False
    origin = request.parse_origin(origins[0])
    if origin is None:
        return False
    expected = public_origin
    if expected is None:
        hostname, port = request.request_host
        expected = (request.scheme, hostname, port)
    return _normalized(origin) == _normalized(expected)


def relying_party(request: HttpRequest, auth: WebAuth) -> RelyingParty:
    """The WebAuthn relying party of a request: the host of the expected origin, and only that origin.

    The expected origin is the one the CSRF rule uses, so a passkey answer
    from any other origin is refused like a cross-origin mutation.
    """
    expected = auth.settings.public_origin
    if expected is None:
        hostname, port = request.request_host
        expected = (request.scheme, hostname, port)
    want = _normalized(expected)

    def accepts(origin: str) -> bool:
        parsed = request.parse_origin(origin)
        return parsed is not None and _normalized(parsed) == want

    return RelyingParty(expected[1], accepts)


def _epoch_claim(request: HttpRequest) -> Optional[int]:
    values = request.all(EPOCH_HEADER)
    return parse_epoch(values[0]) if len(values) == 1 else None


def route_capability(method: str, path: str) -> Capability:
    """What a route needs (§9.4): backups, members, settings, imported citation styles, dictionaries, job and performance diagnostics and the API reference are Library administration."""
    for admin in ("/api/backups", "/api/members"):
        if path == admin or path.startswith(admin + "/"):
            return Capability.ADMIN_LIBRARY
    if method in _MUTATING_METHODS:
        if path in _ADMIN_MUTATIONS or path in (_CITATION_STYLES, _PLAYER_SITES) \
                or path.startswith((_CITATION_STYLES + "/", _DICTIONARIES + "/", _PLAYER_SITES + "/")):
            return Capability.ADMIN_LIBRARY
        if method == "PUT" and (path in _OWN_LISTS or _READING_PLACE.fullmatch(path)):
            return Capability.KEEP_OWN_STATE
        return _NON_LIBRARY_MUTATIONS.get(path, Capability.EDIT_LIBRARY)
    if path in _ADMIN_READS:
        return Capability.ADMIN_LIBRARY
    return Capability.READ_LIBRARY


def _peer_address(peer: str) -> Optional[Union[ipaddress.IPv4Address, ipaddress.IPv6Address]]:
    try:
        address = ipaddress.ip_address(peer.split("%", 1)[0])
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _is_loopback_peer(peer: str) -> bool:
    address = _peer_address(peer)
    return address is not None and address.is_loopback


# Headers a proxy adds. Any of them on plain HTTP means the browser is not on
# this host, so they can only take the loopback exception away.
_FORWARDING_HEADERS = ("Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP")


def transport_allowed(settings: WebAuthSettings, request: HttpRequest) -> bool:
    """Whether the request came over a transport password sign-in accepts.

    HTTPS served by PRKS itself; plain HTTP from a ``PRKS_TRUSTED_PROXIES``
    peer behind an https ``PRKS_PUBLIC_ORIGIN``; or plain HTTP under
    exception E1: a loopback peer with no proxy between. The process starts
    plain HTTP only in the last two shapes
    (:func:`~backend.domain.identity.web_start.settings_from_env`); this is
    the per-request check of the same boundary. Forwarded headers never
    widen it.
    """
    if settings.mode is AuthMode.LOOPBACK_OWNER or request.scheme == "https":
        return True
    peer = _peer_address(request.peer)
    if peer is None:
        return False
    if settings.public_origin is not None:
        return settings.trusted_proxies.trusts(peer)
    return peer.is_loopback and not any(request.all(name) for name in _FORWARDING_HEADERS)


def _principal(auth: WebAuth, request: HttpRequest) -> Optional[ValidSession]:
    """Who the request is from: a resolved server-side session for the served Library, or nobody."""
    if auth.mode is AuthMode.LOOPBACK_OWNER:
        # The bind is loopback-only; a peer that is not is refused all the same.
        session = auth.loopback_session() if _is_loopback_peer(request.peer) else None
    else:
        # A session for another Library is nobody here, and is not renewed.
        session = sessions.resolve_session(
            auth.db, _read_cookie(auth, request, SESSION_COOKIE), lifetime=auth.settings.lifetime, library_id=auth.library_id
        )
    # Every route behind admission acts on the one served Library.
    return session if session is not None and session.library_id == auth.library_id else None


# --- identity routes -----------------------------------------------------------------------


def _current_epoch(scope: LibraryScope) -> int:
    return scope.epoch


def _session_payload(auth: WebAuth, session: ValidSession) -> tuple[dict[str, Any], int]:
    """The ``GET /api/session`` body, read in one authorized snapshot."""
    ctx = RequestContext.for_session(session)

    def read(scope: LibraryScope) -> tuple[dict[str, Any], int]:
        library = scope.execute(
            "SELECT name FROM prks.libraries WHERE id = %(library_id)s"
        ).fetchone()
        member = scope.execute(
            "SELECT role FROM prks.library_memberships "
            "WHERE library_id = %(library_id)s AND user_id = %(user_id)s",
            {"user_id": session.user_id},
        ).fetchone()
        user = scope.execute_unscoped(
            "SELECT login_name, display_name FROM prks.users WHERE id = %s", (session.user_id,)
        ).fetchone()
        if library is None or member is None or user is None:  # authorize() just saw all three
            raise AccessRefused(Refusal.NOT_AUTHENTICATED)
        body = {
            "auth_mode": auth.mode.value,
            "instance_id": auth.instance_id,
            "user": {"id": session.user_id, "login": user["login_name"], "display_name": user["display_name"]},
            "library": {
                "id": scope.library_id,
                "name": library["name"],
                "role": member["role"],
                "epoch": scope.epoch,
                "content": auth.library_content,
            },
            "expires_at": session.expires_at.astimezone(timezone.utc).isoformat(),
        }
        return body, scope.epoch

    return library_query(auth.db, ctx, read)


def _get_session(auth: WebAuth, request: HttpRequest) -> Reply:
    session: Optional[ValidSession] = None
    try:
        session = _principal(auth, request)
        if session is None:
            return _refused(Refusal.NOT_AUTHENTICATED)
        body, epoch = _session_payload(auth, session)
    except AccessRefused as exc:
        return _access_refused(exc.refusal, session)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    record_grant(Capability.READ_LIBRARY, session.user_id, session.library_id)
    return Reply(200, body, ((EPOCH_HEADER, str(epoch)),))


def _client(auth: WebAuth, request: HttpRequest) -> ClientAddress:
    return ClientAddress.resolve(
        request.peer, request.all("X-Forwarded-For"), trusted=auth.settings.trusted_proxies
    )


def _login(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    data = request.read_json(None)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    try:
        client = _client(auth, request)
    except ValueError:
        return _error(400, "invalid_request")
    result = login(
        auth.db,
        data.get("login"),
        data.get("password"),
        client=client,
        device_cookie=_read_cookie(auth, request, LOGIN_DEVICE_COOKIE),
        # Only the served Library: any other answers like a wrong password,
        # with no session, device token or limiter reset.
        library_id=auth.library_id,
        limits=auth.settings.limits,
        hasher=auth.hasher,
    )
    if result.outcome is LoginOutcome.THROTTLED:
        return _error(429, result.public_reason, (("Retry-After", str(result.retry_after_seconds or 1)),))
    if result.outcome is not LoginOutcome.PASSKEY_REQUIRED or result.pending is None:
        return _error(result.http_status, result.public_reason)
    pending = result.pending
    options = assertion_options(relying_party(request, auth), challenge=pending.challenge,
                                credential_ids=pending.credential_ids)
    cookie_header = set_cookie(auth.settings, request, SIGN_IN_COOKIE, pending.token.reveal(),
                               max_age=int(CEREMONY_TIMEOUT.total_seconds()))
    return Reply(200, {"signed_in": False, "passkey": options}, (cookie_header,))


def _finish_sign_in(auth: WebAuth, request: HttpRequest, *, recovery: bool) -> Union[Reply, _Answered]:
    """The second step: a passkey answer or a recovery code. The waiting sign-in ends either way."""
    data = request.read_json(None)
    if isinstance(data, _Answered):
        return data
    cleared = set_cookie(auth.settings, request, SIGN_IN_COOKIE, "", max_age=0)
    if not isinstance(data, dict):
        return _error(400, "invalid_request", (cleared,))
    device = device_of(" ".join(request.all("User-Agent")), data.get("trusted"))
    presented = _read_cookie(auth, request, SIGN_IN_COOKIE)
    earlier = _read_cookie(auth, request, SESSION_COOKIE)
    if recovery:
        code = data.get("code")
        if not isinstance(code, str):
            return _error(400, "invalid_request", (cleared,))
        result = login_module.finish(auth.db, presented, recovery_code=code, library_id=auth.library_id,
                                     lifetime=auth.settings.lifetime, earlier_session=earlier, device=device)
    else:
        result = login_module.finish(auth.db, presented, rp=relying_party(request, auth),
                                     passkey_answer=data.get("credential"), library_id=auth.library_id,
                                     lifetime=auth.settings.lifetime, earlier_session=earlier, device=device)
    return _signed_in(auth, request, result, cleared)


def _signed_in(auth: WebAuth, request: HttpRequest, result: LoginResult, cleared: tuple[str, str]) -> Reply:
    """Answer the second step. A success needs no more database work: the sign-in transaction read the view."""
    session, view = result.session, result.view
    if result.outcome is not LoginOutcome.SUCCEEDED or session is None or result.device_token is None or view is None:
        return _error(result.http_status, result.public_reason, (cleared,))
    body: dict[str, Any] = {
        "signed_in": True,
        "session": {
            "auth_mode": auth.mode.value,
            "instance_id": auth.instance_id,
            "user": {"id": session.user_id, "login": view.login, "display_name": view.display_name},
            "library": {
                "id": session.library_id,
                "name": view.library_name,
                "role": view.role,
                "epoch": view.epoch,
                "content": auth.library_content,
            },
            "expires_at": session.expires_at.astimezone(timezone.utc).isoformat(),
        },
    }
    if result.notices is not None:
        body["notices"] = _notices_body(result.notices)
    if result.recovery_codes_left is not None:
        body["recovery_codes_left"] = result.recovery_codes_left
    headers = (cleared, _device_cookie(auth, request, result.device_token.reveal()),
               session_cookie(auth.settings, request, session.token.reveal()), (EPOCH_HEADER, str(view.epoch)))
    return Reply(200, body, headers)


def _logout(auth: WebAuth, request: HttpRequest) -> Reply:
    presented = _read_cookie(auth, request, SESSION_COOKIE)
    if presented is not None:
        try:
            revoked = sessions.revoke_session(auth.db, presented, lifetime=auth.settings.lifetime)
        except DatabaseError as exc:
            security_events.record(Event.SIGN_OUT, SecurityOutcome.FAILURE, reason="unavailable")
            return database_unavailable(exc)
        if revoked is not None and revoked.live:
            security_events.record(Event.SIGN_OUT, SecurityOutcome.SUCCESS, actor=revoked.user_id,
                                   library=revoked.library_id)
    return Reply(200, {"signed_out": True}, (_cleared_session_cookie(auth, request),))


def _change_password(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = request.read_json(session)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    result = credentials.change_password(
        auth.db, session, data.get("current_password"), data.get("new_password"),
        limits=auth.settings.limits, lifetime=auth.settings.lifetime, hasher=auth.hasher,
    )
    if result.outcome is ChangeOutcome.THROTTLED:
        return _error(429, result.outcome.value, (("Retry-After", str(result.retry_after_seconds or 1)),))
    if result.outcome is ChangeOutcome.PASSWORD_REFUSED:
        return Reply(400, {"error": result.outcome.value, "reason": result.refusal})
    if result.outcome is not ChangeOutcome.CHANGED or result.session is None:
        return _error(result.http_status, result.outcome.value)
    token = result.session.token.reveal()
    return Reply(200, {"changed": True}, (session_cookie(auth.settings, request, token),))


def _member_session(auth: WebAuth, request: HttpRequest) -> Union[Reply, ValidSession]:
    session: Optional[ValidSession] = None
    try:
        session = _principal(auth, request)
        if session is None:
            return _refused(Refusal.NOT_AUTHENTICATED)
        # A member of the served Library, as for any other route.
        library_query(auth.db, RequestContext.for_session(session), _current_epoch)
    except AccessRefused as exc:
        return _access_refused(exc.refusal, session)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    record_grant(Capability.READ_LIBRARY, session.user_id, session.library_id)
    return session


def _iso(moment: Any) -> str:
    return moment.astimezone(timezone.utc).isoformat()


def _session_body(row: sessions.SessionInfo) -> dict[str, Any]:
    return {"id": str(row.session_id), "created_at": _iso(row.created_at), "last_used_at": _iso(row.last_used_at),
            "expires_at": _iso(row.expires_at), "browser": row.device.browser, "system": row.device.system,
            "trusted": row.device.trusted}


def _own_session_body(row: sessions.SessionInfo, session: ValidSession) -> dict[str, Any]:
    return {**_session_body(row), "name": row.device.name, "current": row.session_id == session.session_id}


def _list_sessions(auth: WebAuth, request: HttpRequest) -> Reply:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    try:
        rows = sessions.list_user_sessions(auth.db, session.user_id, lifetime=auth.settings.lifetime)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    return Reply(200, {"sessions": [_own_session_body(row, session) for row in rows]})


def _name_session(auth: WebAuth, request: HttpRequest, raw_id: str) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    try:
        session_id = uuid.UUID(unquote(raw_id))
    except ValueError:
        return _error(404, EndOutcome.NOT_FOUND.value)
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    if "name" not in data:
        return _error(400, "invalid_request")
    try:
        name = device_name(data["name"])
    except DeviceNameRefused:
        return _error(400, "invalid_name")
    try:
        result = credentials.name_own_session(auth.db, session, session_id, name, lifetime=auth.settings.lifetime)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    if isinstance(result, EndOutcome):
        return _error(404 if result is EndOutcome.NOT_FOUND else 401, result.value)
    return Reply(200, _own_session_body(result, session))


def _end_sessions(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = request.read_json(session)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    raw_id, others = data.get("session_id"), data.get("others")
    if others is True and raw_id is None:
        target = None
    elif isinstance(raw_id, str) and others in (None, False):
        try:
            target = uuid.UUID(raw_id)
        except ValueError:
            return _error(404, EndOutcome.NOT_FOUND.value)
    else:
        return _error(400, "invalid_request")
    result = credentials.end_own_sessions(
        auth.db, session, data.get("current_password"), target=target,
        limits=auth.settings.limits, lifetime=auth.settings.lifetime, hasher=auth.hasher,
    )
    if result.outcome is EndOutcome.THROTTLED:
        return _error(429, result.outcome.value, (("Retry-After", str(result.retry_after_seconds or 1)),))
    if result.outcome is not EndOutcome.ENDED:
        return _error(result.http_status, result.outcome.value)
    headers = (_cleared_session_cookie(auth, request),) if result.ended_current else ()
    return Reply(200, {"ended": result.ended, "signed_out": result.ended_current}, headers)


def _setup_password(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    data = request.read_json(None)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    result = setup_codes.set_password(
        auth.db, data.get("code"), data.get("new_password"), rp=relying_party(request, auth),
        passkey=data.get("passkey"), passkey_name=data.get("passkey_name"), hasher=auth.hasher,
    )
    if result.outcome is SetOutcome.PASSWORD_REFUSED:
        return Reply(400, {"error": result.outcome.value, "reason": result.refusal})
    if result.outcome is not SetOutcome.SET:
        return _error(result.http_status, result.outcome.value)
    codes = None if result.recovery_codes is None else list(result.recovery_codes)
    return Reply(200, {"password_set": True, "recovery_codes": codes})


def _setup_passkey(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    data = request.read_json(None)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    result = setup_codes.passkey_options(
        auth.db, data.get("code"), data.get("new_password"), relying_party(request, auth),
    )
    if result.outcome is OptionsOutcome.PASSWORD_REFUSED:
        return Reply(400, {"error": result.outcome.value, "reason": result.refusal})
    if result.outcome is OptionsOutcome.CODE_INVALID:
        return _error(403, result.outcome.value)
    if result.outcome is OptionsOutcome.UNAVAILABLE:
        return _UNAVAILABLE
    return Reply(200, {"passkey": result.options})


def _owner_session(auth: WebAuth, request: HttpRequest) -> Union[Reply, ValidSession]:
    session: Optional[ValidSession] = None
    try:
        session = _principal(auth, request)
        if session is None:
            return _refused(Refusal.NOT_AUTHENTICATED)
        library_query(auth.db, RequestContext.for_session(session), _current_epoch,
                      capability=Capability.ADMIN_LIBRARY)
    except AccessRefused as exc:
        return _access_refused(exc.refusal, session)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    record_grant(Capability.ADMIN_LIBRARY, session.user_id, session.library_id)
    return session


def _list_member_sessions(auth: WebAuth, request: HttpRequest, member_id: str) -> Reply:
    session = _owner_session(auth, request)
    if isinstance(session, Reply):
        return session
    try:
        rows = credentials.list_member_sessions(auth.db, session, member_id, lifetime=auth.settings.lifetime)
    except AccessRefused as exc:
        return _access_refused(exc.refusal, session)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    if rows is None:
        return _error(404, "not_found")
    return Reply(200, {"sessions": [_session_body(row) for row in rows]})


def _end_member_sessions(auth: WebAuth, request: HttpRequest, member_id: str) -> Union[Reply, _Answered]:
    session = _owner_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = request.read_json(session)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    raw_id, every = data.get("session_id"), data.get("all")
    if every is True and raw_id is None:
        target = None
    elif isinstance(raw_id, str) and every in (None, False):
        try:
            target = uuid.UUID(raw_id)
        except ValueError:
            return _error(404, EndOutcome.NOT_FOUND.value)
    else:
        return _error(400, "invalid_request")
    try:
        result = credentials.end_member_sessions(
            auth.db, session, data.get("current_password"), member_id, target=target,
            limits=auth.settings.limits, lifetime=auth.settings.lifetime, hasher=auth.hasher,
        )
    except AccessRefused as exc:
        return _access_refused(exc.refusal, session)
    if result.outcome is EndOutcome.THROTTLED:
        return _error(429, result.outcome.value, (("Retry-After", str(result.retry_after_seconds or 1)),))
    if result.outcome is not EndOutcome.ENDED:
        return _error(result.http_status, result.outcome.value)
    return Reply(200, {"ended": result.ended})


# --- passkeys, recovery codes and step-up --------------------------------------------------


def _passkey_body(key: PasskeyInfo) -> dict[str, Any]:
    return {"id": str(key.passkey_id), "name": key.name, "created_at": _iso(key.created_at),
            "last_used_at": None if key.last_used_at is None else _iso(key.last_used_at)}


def _factor_refusal(result: FactorResult) -> Reply:
    return _error(result.http_status, result.outcome.value)


def _list_factors(auth: WebAuth, request: HttpRequest) -> Reply:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    try:
        found = account_factors.factors(auth.db, session, lifetime=auth.settings.lifetime)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    if found is None:
        return _access_refused(Refusal.NOT_AUTHENTICATED, session)
    return Reply(200, {"passkeys": [_passkey_body(key) for key in found.passkeys],
                       "recovery_codes_left": found.recovery_codes_left,
                       "recovery_codes_set": None if found.recovery_codes_set is None else str(found.recovery_codes_set),
                       "step_up_seconds_left": found.step_up_seconds_left})


def _options_reply(result: FactorResult) -> Reply:
    if result.outcome is not FactorOutcome.DONE:
        return _factor_refusal(result)
    return Reply(200, {"passkey": result.options})


def _add_passkey_options(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    return _options_reply(account_factors.begin_add_passkey(
        auth.db, session, relying_party(request, auth), data.get("name"), lifetime=auth.settings.lifetime))


def _step_up_options(auth: WebAuth, request: HttpRequest) -> Reply:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    return _options_reply(account_factors.begin_step_up(
        auth.db, session, relying_party(request, auth), lifetime=auth.settings.lifetime))


def _object_body(request: HttpRequest, session: ValidSession) -> Union[dict[str, Any], Reply, _Answered]:
    data = request.read_json(session)
    if isinstance(data, _Answered):
        return data
    if not isinstance(data, dict):
        return _error(400, "invalid_request")
    return data


def _step_up(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    result = account_factors.step_up(auth.db, session, relying_party(request, auth), data.get("credential"),
                                     lifetime=auth.settings.lifetime)
    if result.outcome is not FactorOutcome.DONE:
        return _factor_refusal(result)
    return Reply(200, {"step_up_seconds_left": result.step_up_seconds_left})


def _add_passkey(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    result = account_factors.add_passkey(auth.db, session, relying_party(request, auth), data.get("credential"),
                                         data.get("name"), lifetime=auth.settings.lifetime)
    if result.outcome is not FactorOutcome.DONE or result.passkey is None:
        return _factor_refusal(result)
    return Reply(201, _passkey_body(result.passkey))


def _one_passkey(auth: WebAuth, request: HttpRequest, raw_id: str) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    try:
        passkey_id = uuid.UUID(unquote(raw_id))
    except ValueError:
        return _error(404, FactorOutcome.NOT_FOUND.value)
    if request.method == "DELETE":
        result = account_factors.remove_passkey(auth.db, session, passkey_id, lifetime=auth.settings.lifetime)
        return _factor_refusal(result) if result.outcome is not FactorOutcome.DONE else Reply(200, {"removed": True})
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    result = account_factors.rename_passkey(auth.db, session, passkey_id, data.get("name"),
                                            lifetime=auth.settings.lifetime)
    if result.outcome is not FactorOutcome.DONE or result.passkey is None:
        return _factor_refusal(result)
    return Reply(200, _passkey_body(result.passkey))


_MISSING = object()


def _set_id(data: dict[str, Any]) -> Any:
    """``replaces``: ``None`` or a set id; ``_MISSING`` when the key is absent or not a UUID."""
    raw = data.get("replaces", _MISSING)
    if raw is None:
        return None
    try:
        return uuid.UUID(raw) if isinstance(raw, str) else _MISSING
    except ValueError:
        return _MISSING


def _new_recovery_codes(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    replaces = _set_id(data)
    if replaces is _MISSING:
        return _error(400, "invalid_request")
    result = account_factors.new_recovery_codes(auth.db, session, replaces, lifetime=auth.settings.lifetime)
    if result.outcome is not FactorOutcome.DONE or result.recovery_codes is None:
        return _factor_refusal(result)
    return Reply(200, {"recovery_codes": list(result.recovery_codes),
                       "recovery_codes_set": str(result.recovery_codes_set), "login": result.login})


def _notice_versions(value: object) -> Optional[list[int]]:
    """``value`` when it names at most one version per kind, each a version the sequence can give out."""
    if not isinstance(value, list) or len(value) > len(Notice):
        return None
    versions: list[int] = []
    for version in value:
        if isinstance(version, bool) or not isinstance(version, int) or not 0 < version <= account_notices.MAX_VERSION:
            return None
        versions.append(version)
    return versions


def _notices_body(found: Notices) -> dict[str, Any]:
    return {"notices": [{"kind": notice.kind.value, "count": notice.count, "first_at": _iso(notice.first_at),
                         "last_at": _iso(notice.last_at), "version": notice.version} for notice in found]}


def _list_notices(auth: WebAuth, request: HttpRequest) -> Reply:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    try:
        found = auth.db.query(lambda tx: account_notices.read(tx, session.user_id))
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    return Reply(200, _notices_body(found))


def _dismiss_notices(auth: WebAuth, request: HttpRequest) -> Union[Reply, _Answered]:
    session = _member_session(auth, request)
    if isinstance(session, Reply):
        return session
    data = _object_body(request, session)
    if not isinstance(data, dict):
        return data
    versions = _notice_versions(data.get("versions"))
    if versions is None:
        return _error(400, "invalid_request")
    try:
        dismissed = auth.db.command(lambda tx: account_notices.dismiss(tx, session.user_id, versions))
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    return Reply(200, {"dismissed": dismissed})


_ONE_PASSKEY = re.compile(r"^/api/account/passkeys/([^/]+)$")
_FACTOR_ROUTES: dict[str, tuple[str, Callable[[WebAuth, HttpRequest], Union[Reply, _Answered]]]] = {
    PASSKEYS_PATH: ("GET, POST", lambda auth, request: (
        _list_factors(auth, request) if request.method == "GET" else _add_passkey(auth, request))),
    PASSKEY_OPTIONS_PATH: ("POST", _add_passkey_options),
    STEP_UP_OPTIONS_PATH: ("POST", _step_up_options),
    STEP_UP_PATH: ("POST", _step_up),
    RECOVERY_CODES_PATH: ("POST", _new_recovery_codes),
    NOTICES_PATH: ("GET", _list_notices),
    DISMISS_NOTICES_PATH: ("POST", _dismiss_notices),
}


def _factor_route(auth: WebAuth, request: HttpRequest) -> Optional[Outcome]:
    path, method = request.path, request.method
    known = _FACTOR_ROUTES.get(path)
    one = None if known is not None else _ONE_PASSKEY.fullmatch(path)
    if known is None and one is None:
        return None
    if auth.mode is AuthMode.LOOPBACK_OWNER:
        return _error(404, "not_found")
    allowed = known[0] if known is not None else "PATCH, DELETE"
    if method not in allowed.split(", "):
        return _error(405, "method_not_allowed", (("Allow", allowed),))
    if known is not None:
        return known[1](auth, request)
    assert one is not None
    return _one_passkey(auth, request, one.group(1))


_ONE_SESSION = re.compile(r"^/api/account/sessions/([^/]+)$")
_MEMBER_SESSIONS = re.compile(r"^/api/members/([^/]+)/sessions(/end)?$")


def _member_sessions_route(auth: WebAuth, request: HttpRequest) -> Optional[Outcome]:
    match = _MEMBER_SESSIONS.fullmatch(request.path)
    if match is None:
        return None
    if auth.mode is AuthMode.LOOPBACK_OWNER:
        return _error(404, "not_found")
    member_id, end = match.group(1), match.group(2)
    if end:
        if request.method != "POST":
            return _error(405, "method_not_allowed", (("Allow", "POST"),))
        return _end_member_sessions(auth, request, member_id)
    if request.method != "GET":
        return _error(405, "method_not_allowed", (("Allow", "GET"),))
    return _list_member_sessions(auth, request, member_id)


def _identity_route(auth: WebAuth, request: HttpRequest) -> Optional[Outcome]:
    path, method = request.path, request.method
    member_sessions = _member_sessions_route(auth, request)
    if member_sessions is not None:
        return member_sessions
    factor = _factor_route(auth, request)
    if factor is not None:
        return factor
    one_session = None if path == END_SESSIONS_PATH else _ONE_SESSION.fullmatch(path)
    if one_session is not None:
        if auth.mode is AuthMode.LOOPBACK_OWNER:
            return _error(404, "not_found")
        if method != "PATCH":
            return _error(405, "method_not_allowed", (("Allow", "PATCH"),))
        return _name_session(auth, request, one_session.group(1))
    if path == SESSION_PATH:
        if method not in _READ_METHODS:
            return _error(405, "method_not_allowed", (("Allow", "GET, HEAD"),))
        return _get_session(auth, request)
    if path not in (LOGIN_PATH, LOGIN_PASSKEY_PATH, LOGIN_RECOVERY_PATH, LOGOUT_PATH, PASSWORD_PATH,
                    SESSIONS_PATH, END_SESSIONS_PATH, SETUP_PASSWORD_PATH, SETUP_PASSKEY_PATH):
        return None
    if auth.mode is AuthMode.LOOPBACK_OWNER:
        return _error(404, "not_found")
    if path == SESSIONS_PATH:
        if method != "GET":
            return _error(405, "method_not_allowed", (("Allow", "GET"),))
        return _list_sessions(auth, request)
    if method != "POST":
        return _error(405, "method_not_allowed", (("Allow", "POST"),))
    if path == PASSWORD_PATH:
        return _change_password(auth, request)
    if path == END_SESSIONS_PATH:
        return _end_sessions(auth, request)
    if path == SETUP_PASSWORD_PATH:
        return _setup_password(auth, request)
    if path == SETUP_PASSKEY_PATH:
        return _setup_passkey(auth, request)
    if path in (LOGIN_PASSKEY_PATH, LOGIN_RECOVERY_PATH):
        return _finish_sign_in(auth, request, recovery=path == LOGIN_RECOVERY_PATH)
    return _login(auth, request) if path == LOGIN_PATH else _logout(auth, request)


# --- admission -----------------------------------------------------------------------------


def _authorized(auth: WebAuth, request: HttpRequest, session: ValidSession, capability: Capability, fenced: bool,
                epoch: Optional[int]) -> Admitted:
    method, path = request.method, request.path
    step_up = request.needs_step_up and auth.mode is AuthMode.SESSION
    if not fenced:
        ctx = RequestContext.for_session(session, step_up=step_up)
        current = library_query(auth.db, ctx, _current_epoch, capability=capability)
        if fills_derived_cache(method, path):
            ctx = RequestContext.for_session(session, epoch=current, step_up=step_up)
        return Admitted(current, ctx)
    if request.route_fences_epoch and (path in _LEDGERED_MUTATIONS or request.recalls_outcome):
        # A replay of a ledgered operation or a recorded request outcome
        # answers whatever the epoch is now; anything else meets the
        # route's own epoch fence, so the claim (None when missing)
        # travels with the context.
        ctx = RequestContext.for_session(session, epoch=epoch, step_up=step_up)
        return Admitted(library_query(auth.db, ctx, _current_epoch, capability=capability), ctx)
    # A missing or malformed claim is None, which library_command refuses
    # (LIBRARY_EPOCH_REQUIRED) before any database work.
    ctx = RequestContext.for_session(session, epoch=epoch, step_up=step_up)
    return Admitted(library_command(auth.db, ctx, capability, _current_epoch), ctx)


def _admit(auth: WebAuth, request: HttpRequest) -> Union[Reply, Admitted]:
    method, path = request.method, request.path
    capability = route_capability(method, path)
    fenced = epoch_fenced(method, path)
    epoch = _epoch_claim(request) if fenced else None
    session: Optional[ValidSession] = None
    try:
        session = _principal(auth, request)
        if session is None:
            return _refused(Refusal.NOT_AUTHENTICATED)
        admitted = _authorized(auth, request, session, capability, fenced, epoch)
    except AccessRefused as exc:
        return _access_refused(exc.refusal, session)
    except DatabaseError as exc:
        return database_unavailable(exc, session)
    if request.routed:
        record_grant(capability, admitted.context.user_id, admitted.context.library_id)
    return admitted


def handle(auth: WebAuth, request: HttpRequest) -> Outcome:
    """Decide one ``/api/`` request: answer it, or admit it to its route."""
    if not transport_allowed(auth.settings, request):
        return refused_request("https_required")
    if request.method in _MUTATING_METHODS and not origin_allowed(request, auth):
        return refused_request("origin_not_allowed")
    identity = _identity_route(auth, request)
    if identity is not None:
        return identity
    return _admit(auth, request)


def record_route_refusal(exc: AccessRefused, ctx: Optional[RequestContext]) -> None:
    """Record a route's refusal as admission records it, also when another failure decides the answer."""
    if ctx is not None and ctx.session_id is not None:
        record_refusal(exc.refusal, ctx.user_id, ctx.library_id)


def route_failure(exc: BaseException, ctx: Optional[RequestContext] = None) -> Optional[Reply]:
    """What an admitted route answers when a PostgreSQL call in it raised ``exc``.

    Admission decided in its own transaction; the route's facade calls
    authorize again in theirs (§9.4), so a membership, maintenance flag or
    Library epoch that changed in between refuses there. That
    :class:`AccessRefused` is answered as admission answers it, and is the
    same ``access.refused`` event when ``ctx`` holds a session. A mapped
    :class:`DatabaseError` (§5.4) is its code and status: a registered
    constraint's domain refusal, or a transient 503 with ``Retry-After``.
    ``None`` for anything else, which the server answers as a logged 500.
    """
    if isinstance(exc, AccessRefused):
        record_route_refusal(exc, ctx)
        return _refused(exc.refusal)
    if isinstance(exc, TransientDatabaseError) or (isinstance(exc, DatabaseError) and exc.http_status < 500):
        headers = (("Retry-After", str(exc.retry_after)),) if exc.retry_after else ()
        return Reply(exc.http_status, {"error": exc.code, "code": exc.code, "message": exc.message}, headers)
    return None
