"""PostgreSQL connection configuration (``docs/postgresql-architecture.md`` §4.3).

The connection string comes from ``PRKS_DATABASE_URL`` or from the file named
by ``PRKS_DATABASE_URL_FILE`` (a Compose secret, §12.3), never both. It is a
secret: it is kept out of ``repr``, error messages and logs. Refusals carry a
stable ``reason`` and name only the environment variable.

Session defaults are the request/worker defaults of §4.3, plus the
``search_path`` of §6.1 (``prks, ext``): unqualified names resolve to the
canonical schema, then extensions, never to ``public``. The schemas themselves
come from PG-2's schema files; PostgreSQL skips a ``search_path`` entry that
does not exist yet. Backup, restore and
``rebuild-derived`` use their own dedicated connection with other settings;
that belongs to the lanes that build them, not to this pool configuration.
"""

from __future__ import annotations

import ipaddress
import math
import os
import re
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field

from backend.db.errors import DatabaseConfigError

ENV_DATABASE_URL = "PRKS_DATABASE_URL"
ENV_DATABASE_URL_FILE = "PRKS_DATABASE_URL_FILE"
ENV_POOL_MAX = "PRKS_DB_POOL_MAX"

# The database of a ``--testing`` process that names none: the local
# development server ``scripts/dev-postgres`` starts (``docs/postgresql-architecture.md``
# §12.2). Only a testing process uses it, and the start check refuses it
# unless its instance row says ``testing`` (§11.1).
TESTING_DEFAULT_DATABASE_URL = "postgresql://prks:prks@127.0.0.1:55433/prks_testing"

# The schema owner of that server: a ``--testing`` process applies the schema
# and resets the instance through it. Web, worker and admin commands of a
# deployment never hold an owner connection; only ``migrate`` does (§9.4).
TESTING_OWNER_DATABASE_URL = "postgresql://prks_owner:prks_owner@127.0.0.1:55433/prks_testing"
ENV_TESTING_OWNER_DATABASE_URL = "PRKS_TESTING_OWNER_DATABASE_URL"

# Process roles and their pool ceilings (§4.3). ``test`` is the harness.
DEFAULT_POOL_MAX = {"web": 10, "worker": 4, "test": 4}

# A secret file holds one connection string; anything larger is a mistake.
_MAX_URL_FILE_BYTES = 64 * 1024

# §6.1: canonical data in ``prks``, extensions in ``ext``.
DEFAULT_SEARCH_PATH = ("prks", "ext")
_SCHEMA_NAME_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")


def _finite_positive_pool_seconds(value: float) -> bool:
    """Reject impossible pool intervals without leaking low-level conversion errors."""
    try:
        return math.isfinite(value) and 0 < value <= threading.TIMEOUT_MAX
    except (OverflowError, TypeError, ValueError):
        # A caller can pass an enormous int despite the float annotation.
        return False


@dataclass(frozen=True)
class DatabaseConfig:
    """Connection and pool settings for one process role."""

    conninfo: str = field(repr=False)
    role: str = "web"
    pool_min: int = 1
    pool_max: int = 10
    pool_timeout_seconds: float = 10.0
    max_idle_seconds: float = 300.0
    statement_timeout_ms: int = 30_000
    lock_timeout_ms: int = 5_000
    idle_in_transaction_timeout_ms: int = 60_000
    search_path: tuple[str, ...] = DEFAULT_SEARCH_PATH

    def __post_init__(self) -> None:
        if self.role not in DEFAULT_POOL_MAX:
            raise DatabaseConfigError("invalid_role", "Unknown database process role.")
        if not self.conninfo.strip():
            raise DatabaseConfigError("empty_url", "The database URL is empty.")
        if self.pool_min < 0 or self.pool_max < 1 or self.pool_min > self.pool_max:
            raise DatabaseConfigError("invalid_pool_size", "The database pool size is invalid.")
        if not _finite_positive_pool_seconds(self.pool_timeout_seconds):
            raise DatabaseConfigError("invalid_pool_timeout", "The database pool timeout is invalid.")
        if not _finite_positive_pool_seconds(self.max_idle_seconds):
            raise DatabaseConfigError("invalid_pool_idle", "The database pool idle time is invalid.")
        if not self.search_path or not all(
            _SCHEMA_NAME_RE.fullmatch(schema) for schema in self.search_path
        ):
            raise DatabaseConfigError("invalid_search_path", "The database search_path is invalid.")
        for value in (
            self.statement_timeout_ms,
            self.lock_timeout_ms,
            self.idle_in_transaction_timeout_ms,
        ):
            if value < 0:
                raise DatabaseConfigError("invalid_timeout", "A database timeout is invalid.")

    @property
    def application_name(self) -> str:
        return f"prks-{self.role}"

    def session_settings(self) -> dict[str, str]:
        """Session GUCs every pooled connection sets once (§4.3, §6.1)."""
        return {
            "search_path": ", ".join(self.search_path),
            "TimeZone": "UTC",
            "statement_timeout": str(self.statement_timeout_ms),
            "lock_timeout": str(self.lock_timeout_ms),
            "idle_in_transaction_session_timeout": str(self.idle_in_transaction_timeout_ms),
        }


def _read_url_file(path: str) -> str:
    try:
        with open(path, "rb") as handle:
            raw = handle.read(_MAX_URL_FILE_BYTES + 1)
    except OSError:
        raise DatabaseConfigError(
            "url_file_unreadable",
            f"{ENV_DATABASE_URL_FILE} names a file that cannot be read.",
        ) from None
    if len(raw) > _MAX_URL_FILE_BYTES:
        raise DatabaseConfigError(
            "url_file_too_large",
            f"The file named by {ENV_DATABASE_URL_FILE} is too large.",
        )
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise DatabaseConfigError(
            "url_file_not_utf8",
            f"The file named by {ENV_DATABASE_URL_FILE} is not UTF-8.",
        ) from None
    # Secret files conventionally end with one newline; nothing else is trimmed
    # inside the value.
    return text.strip()


def _validate_conninfo(conninfo: str) -> None:
    """Parse with libpq's rules so a typo fails at start, without echoing the value."""
    from psycopg import ProgrammingError
    from psycopg.conninfo import conninfo_to_dict

    try:
        conninfo_to_dict(conninfo)
    except ProgrammingError:
        raise DatabaseConfigError("invalid_url", "The database URL cannot be parsed.") from None


# Hosts where a plain or unverified connection is accepted (exception E6):
# the private Compose service, loopback and Unix sockets. Every other host
# needs ``sslmode=verify-full``.
COMPOSE_DATABASE_HOST = "db"


def _is_local_host(host: str, hostaddr: str) -> bool:
    if hostaddr:
        return _is_loopback_address(hostaddr)
    if not host or host.startswith(("/", "@")):
        return True
    name = host.lower()
    return name in {"localhost", COMPOSE_DATABASE_HOST} or _is_loopback_address(name)


def _is_loopback_address(text: str) -> bool:
    try:
        return ipaddress.ip_address(text).is_loopback
    except ValueError:
        return False


def effective_parameters(conninfo: str) -> dict[str, str]:
    """The parameters libpq connects with: ``conninfo`` over its defaults, which include ``PG*`` variables."""
    from psycopg import pq
    from psycopg.conninfo import conninfo_to_dict

    given = {key: str(value) for key, value in conninfo_to_dict(conninfo).items() if value is not None}
    defaults = {
        option.keyword.decode(): option.val.decode()
        for option in pq.Conninfo.get_defaults()
        if option.val is not None
    }
    return {**defaults, **given}


def require_verified_tls(conninfo: str, variable: str = ENV_DATABASE_URL) -> str:
    """``conninfo`` as PRKS connects with it; refuse a connection beyond ``db``, loopback or a socket without ``sslmode=verify-full``.

    libpq fills a parameter the URL leaves out from ``PG*`` variables, so the
    check reads its defaults too. A connection service is refused: its file
    can change the host and the TLS mode after this check. Beyond those
    hosts the result sets ``gssencmode=disable``: libpq prefers GSSAPI
    encryption over TLS whatever ``sslmode`` says, and that transport skips
    the certificate check.
    """
    from psycopg.conninfo import make_conninfo

    effective = effective_parameters(conninfo)
    if effective.get("service"):
        raise DatabaseConfigError(
            "service_unsupported",
            f"{variable} uses a connection service. Put the host and sslmode in the URL instead.",
        )
    hosts = effective.get("host", "").split(",")
    hostaddrs = effective.get("hostaddr", "").split(",")
    if hosts == [""]:
        hosts = [""] * len(hostaddrs)
    elif hostaddrs == [""]:
        hostaddrs = [""] * len(hosts)
    local = len(hostaddrs) == len(hosts) and all(
        _is_local_host(host.strip(), hostaddr.strip()) for host, hostaddr in zip(hosts, hostaddrs)
    )
    if local:
        return conninfo
    if effective.get("sslmode") != "verify-full":
        raise DatabaseConfigError(
            "tls_unverified",
            f"{variable} names a database host other than {COMPOSE_DATABASE_HOST}, loopback or a "
            "Unix socket. Add sslmode=verify-full and the server's CA (sslrootcert).",
        )
    if effective.get("gssencmode") == "require":
        raise DatabaseConfigError(
            "gss_unsupported",
            f"{variable} requires GSSAPI encryption. PRKS connects to a database on another host "
            "only over TLS with sslmode=verify-full; remove gssencmode=require.",
        )
    return make_conninfo(conninfo, gssencmode="disable")


def _pool_max(environ: Mapping[str, str], role: str) -> int:
    raw = environ.get(ENV_POOL_MAX)
    if raw is None or raw.strip() == "":
        return DEFAULT_POOL_MAX[role]
    try:
        value = int(raw.strip())
    except ValueError:
        raise DatabaseConfigError("invalid_pool_size", f"{ENV_POOL_MAX} must be an integer.") from None
    if value < 1:
        raise DatabaseConfigError("invalid_pool_size", f"{ENV_POOL_MAX} must be at least 1.")
    return value


def with_testing_default(environ: Mapping[str, str]) -> dict[str, str]:
    """``environ`` with the ``scripts/dev-postgres`` database when it names none.

    For a ``--testing`` process only: a deployment always names its database.
    That sets :data:`TESTING_DEFAULT_DATABASE_URL`. When the runtime URL is
    that one, named or defaulted, and no owner is named, it also sets its
    owner :data:`TESTING_OWNER_DATABASE_URL`. Any other database needs its
    owner named, or a schema applied already.
    """
    env = dict(environ)
    url = (env.get(ENV_DATABASE_URL) or "").strip()
    url_file = (env.get(ENV_DATABASE_URL_FILE) or "").strip()
    if not url and not url_file:
        env[ENV_DATABASE_URL] = url = TESTING_DEFAULT_DATABASE_URL
    if url == TESTING_DEFAULT_DATABASE_URL and not url_file and not (env.get(ENV_TESTING_OWNER_DATABASE_URL) or "").strip():
        env[ENV_TESTING_OWNER_DATABASE_URL] = TESTING_OWNER_DATABASE_URL
    return env


def testing_owner_conninfo(environ: Mapping[str, str]) -> str | None:
    """``PRKS_TESTING_OWNER_DATABASE_URL``: the owner connection of a ``--testing`` process, or ``None``.

    It must name the owner of the database ``PRKS_DATABASE_URL`` names.
    """
    owner = (environ.get(ENV_TESTING_OWNER_DATABASE_URL) or "").strip()
    if not owner:
        return None
    try:
        _validate_conninfo(owner)
    except DatabaseConfigError:
        raise DatabaseConfigError(
            "invalid_owner_url", f"{ENV_TESTING_OWNER_DATABASE_URL} cannot be parsed."
        ) from None
    return require_verified_tls(owner, ENV_TESTING_OWNER_DATABASE_URL)


def load_database_config(
    environ: Mapping[str, str] | None = None,
    *,
    role: str = "web",
) -> DatabaseConfig:
    """Build the configuration for ``role`` from the environment."""
    env = os.environ if environ is None else environ
    if role not in DEFAULT_POOL_MAX:
        raise DatabaseConfigError("invalid_role", "Unknown database process role.")
    url = env.get(ENV_DATABASE_URL)
    url_file = env.get(ENV_DATABASE_URL_FILE)
    has_url = bool(url and url.strip())
    has_file = bool(url_file and url_file.strip())
    if has_url and has_file:
        raise DatabaseConfigError(
            "url_conflict",
            f"Set {ENV_DATABASE_URL} or {ENV_DATABASE_URL_FILE}, not both.",
        )
    if url_file and has_file:
        conninfo = _read_url_file(url_file.strip())
    elif url and has_url:
        conninfo = url.strip()
    else:
        raise DatabaseConfigError(
            "url_missing",
            f"Set {ENV_DATABASE_URL} or {ENV_DATABASE_URL_FILE}.",
        )
    if not conninfo:
        raise DatabaseConfigError("empty_url", "The database URL is empty.")
    _validate_conninfo(conninfo)
    conninfo = require_verified_tls(conninfo, ENV_DATABASE_URL_FILE if has_file else ENV_DATABASE_URL)
    # PRKS_DB_POOL_MAX sizes the web pool only; the worker keeps its own
    # ceiling (§4.3).
    pool_max = _pool_max(env, role) if role == "web" else DEFAULT_POOL_MAX[role]
    return DatabaseConfig(conninfo=conninfo, role=role, pool_min=1, pool_max=pool_max)
