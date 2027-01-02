"""Every PRKS setting in one place: scope, default, validation, secrecy.

This is the configuration contract. Each :class:`Setting` names one key,
where it lives (its :class:`Scope`), who reads it, its default, whether it is
a secret, and whether a change needs a restart. ``docs/configuration-reference.md``
is generated from it (``python -m backend.runtime.config_reference --write``), and
tests keep both in step with the code: every ``PRKS_*`` name the backend
reads must be listed here, and every Compose variable in ``.env.example``.

Scopes (#612):

- ``deployment``: the host's environment, read once at process start.
  Only the operator changes it (environment, Compose ``.env``, a secret
  file), never the browser; a change takes effect after a restart.
- ``compose``: read by ``docker-compose.yml`` itself, not by PRKS.
- ``library``: stored in PostgreSQL per Library, edited in Settings by the
  Library's owner; takes effect at once and follows the Library in backups.
- ``retired``: no longer read. A process that finds one set refuses to start,
  so a stale deployment never runs with a setting silently ignored.
- ``internal``: test and packaging plumbing, not for operators.

Validation: :func:`problems` checks every set ``deployment`` or ``internal`` value whose
:attr:`Setting.check` is defined, and flags every set ``retired`` key. Every
role runs it before it touches the database, the storage root or the network
(``prks_app.refuse_invalid_environment``), so an invalid value stops the
process with exit status 2 instead of falling back to a default. Settings
without a ``check`` are validated just as strictly by the module that parses
them (named in ``owner``), also before anything is served.

Nothing here reads a secret's value beyond whether it is set.
"""

from __future__ import annotations

import argparse
import math
import os
import sys
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
from enum import Enum
from typing import Optional

from backend.runtime import switches


class Scope(Enum):
    DEPLOYMENT = "deployment"
    COMPOSE = "compose"
    LIBRARY = "library"
    RETIRED = "retired"
    INTERNAL = "internal"


Check = Callable[[str], Optional[str]]

# logging.getLevelName knows these names; WARN and FATAL are its aliases.
_LOG_LEVELS = ("DEBUG", "INFO", "WARNING", "WARN", "ERROR", "CRITICAL", "FATAL", "NOTSET")


def boolean(text: str) -> Optional[str]:
    return switches.RULE if switches.read_switch(text) is None else None


def zero_or_one(text: str) -> Optional[str]:
    return None if text.strip() in ("0", "1") else "must be 0 or 1"


def integer(low: int, high: Optional[int] = None) -> Check:
    def check(text: str) -> Optional[str]:
        try:
            value = int(text.strip(), 10)
        except ValueError:
            value = None
        if value is None or value < low or (high is not None and value > high):
            return f"must be a whole number from {low}" + (f" to {high}" if high is not None else " up")
        return None

    return check


def number(low: float, high: float) -> Check:
    def check(text: str) -> Optional[str]:
        try:
            value = float(text.strip())
        except ValueError:
            value = math.nan
        if not math.isfinite(value) or not low <= value <= high:
            return f"must be a number from {low:g} to {high:g}"
        return None

    return check


def trusted_hosts(text: str) -> Optional[str]:
    from backend.web.hosts import parse_trusted_hosts

    try:
        parse_trusted_hosts(text)
    except ValueError:
        return "must be host names separated by commas (no ports, paths or wildcards)"
    return None


def log_level(text: str) -> Optional[str]:
    return None if text.strip().upper() in _LOG_LEVELS else "must be one of " + ", ".join(_LOG_LEVELS)


@dataclass(frozen=True)
class Setting:
    key: str
    scope: Scope
    summary: str
    default: str = "unset"
    roles: tuple[str, ...] = ()
    secret: bool = False
    # A deployment value is read at start: a change needs a restart.
    restart: bool = True
    check: Optional[Check] = None
    # The module that parses (and, without ``check``, validates) it.
    owner: str = ""
    # A path on the host: the browser shows only that it is set (#612).
    host_path: bool = False

    @property
    def editable_in_browser(self) -> bool:
        return self.scope is Scope.LIBRARY


_ALL_ROLES = ("serve", "migrate", "worker", "admin")
_D = Scope.DEPLOYMENT

SETTINGS: tuple[Setting, ...] = (
    # --- storage and database ---------------------------------------------------------
    Setting("PRKS_STORAGE", _D, "The data root: managed PDFs, portraits, thumbnails and the root marker.",
            "data/ (testing: data_testing/)", ("serve", "migrate", "worker"), owner="backend.storage.config", host_path=True),
    Setting("PRKS_CONFIG_FILE", _D, "Path of the bootstrap configuration file; its directory also holds "
            "the bootstrap-token file. Ignored in testing mode.",
            "the platform configuration directory", ("serve", "migrate", "worker", "admin"),
            owner="backend.storage.resolver", host_path=True),
    Setting("PRKS_DATABASE_URL", _D, "PostgreSQL connection string. Set this or PRKS_DATABASE_URL_FILE. migrate "
            "connects as the schema owner; serve, worker and admin as a member of prks_runtime.",
            "none (testing: the scripts/dev-postgres server)", _ALL_ROLES, secret=True,
            owner="backend.db.config"),
    Setting("PRKS_DATABASE_URL_FILE", _D, "File holding the connection string (a Compose secret). Preferred.",
            "unset", _ALL_ROLES, owner="backend.db.config", host_path=True),
    Setting("PRKS_DB_POOL_MAX", _D, "Largest connection pool of the web process and of migrate.",
            "10", ("serve", "migrate"), owner="backend.db.config"),
    Setting("PRKS_TESTING_OWNER_DATABASE_URL", _D, "--testing only: the schema owner's connection string, "
            "with which serve applies the schema and --reset-db empties the database.",
            "none (with the default database: its owner on the scripts/dev-postgres server)", ("serve", "migrate"),
            secret=True, owner="backend.db.config"),
    # --- web server and sign-in -------------------------------------------------------
    Setting("PRKS_AUTH", _D, "session (password sign-in) or loopback-owner (testing on loopback only).",
            "session (testing: loopback-owner)", ("serve",), owner="backend.domain.identity.web_start"),
    Setting("PRKS_EMBEDDED_WORKER", _D, "1 runs a job worker inside the web process; 0 leaves jobs to a worker.",
            "1", ("serve",), check=zero_or_one, owner="backend.jobs.embedded"),
    Setting("PRKS_HTTP_THREADS", _D, "Requests that run PRKS work at the same time, 1 to 256.",
            "16", ("serve",), owner="backend.web.settings"),
    Setting("PRKS_TLS_CERT_FILE", _D, "PEM certificate chain; with PRKS_TLS_KEY_FILE PRKS serves HTTPS itself.",
            "unset", ("serve",), owner="backend.web.settings", host_path=True),
    Setting("PRKS_TLS_KEY_FILE", _D, "Unencrypted PEM private key for PRKS_TLS_CERT_FILE.",
            "unset", ("serve",), owner="backend.web.settings", host_path=True),
    Setting("PRKS_PUBLIC_ORIGIN", _D, "The origin browsers use behind an HTTPS reverse proxy.",
            "the request's own origin", ("serve",), owner="backend.domain.identity.web_start"),
    Setting("PRKS_TRUSTED_PROXIES", _D, "Proxy addresses or networks whose X-Forwarded-For is believed.",
            "none", ("serve",), owner="backend.domain.identity.login_limiter"),
    Setting("PRKS_TRUSTED_HOSTS", _D, "Extra Host header names the server accepts, comma-separated.",
            "none", ("serve",), check=trusted_hosts, owner="backend.web.hosts"),
    Setting("PRKS_SESSION_IDLE_MINUTES", _D, "Minutes a session stays valid without use, 1 to 60.",
            "60", ("serve",), owner="backend.domain.identity.sessions"),
    Setting("PRKS_SESSION_MAX_HOURS", _D, "Hours a session stays valid after sign-in, however often it is used, 1 to 24.",
            "24", ("serve",), owner="backend.domain.identity.sessions"),
    Setting("PRKS_LOGIN_WINDOW_SECONDS", _D, "Length of the sign-in rate-limit window.",
            "900", ("serve",), owner="backend.domain.identity.login_limiter"),
    Setting("PRKS_LOGIN_ACCOUNT_LIMIT", _D, "Sign-in attempts per account per window from an unknown device.",
            "5", ("serve",), owner="backend.domain.identity.login_limiter"),
    Setting("PRKS_LOGIN_ADDRESS_LIMIT", _D, "Sign-in attempts per client address per window.",
            "20", ("serve",), owner="backend.domain.identity.login_limiter"),
    Setting("PRKS_LOGIN_DEVICE_LIMIT", _D, "Sign-in attempts per known sign-in device per window.",
            "5", ("serve",), owner="backend.domain.identity.login_limiter"),
    Setting("PRKS_BOOTSTRAP_TOKEN_FILE", _D, "An owner-only file holding the setup token an installer chose.",
            "unset", ("admin",), owner="backend.domain.identity.admin", host_path=True),
    # --- logging and diagnostics ------------------------------------------------------
    Setting("PRKS_LOG_LEVEL", _D, "Process log (stderr) level of every command.", "INFO",
            (*_ALL_ROLES, "storage", "config"), check=log_level,
            owner="backend.runtime.log_config"),
    Setting("PRKS_LOG_FILE_LEVEL", _D, "Persistent file log level.", "ERROR", ("serve",), check=log_level,
            owner="backend.runtime.log_config"),
    Setting("PRKS_LOG_RETENTION_DAYS", _D, "Rotated persistent log copies to keep, 1 to 3650.", "7", ("serve",),
            check=integer(1, 3650), owner="backend.runtime.log_config"),
    Setting("PRKS_LOG_FILE", _D, "Path of the rotating error log.", "<data root>/prks-errors.log", ("serve",),
            owner="backend.storage.config", host_path=True),
    Setting("PRKS_SECURITY_LOG_RETENTION_DAYS", _D, "Daily security event log copies to keep "
            "(<data root>/prks-security.log), 1 to 3650. The web service stores it for the root; an admin command "
            "applies the stored value and refuses the file when its own explicit value differs.", "90", ("serve", "admin"),
            check=integer(1, 3650), owner="backend.runtime.security_events"),
    Setting("PRKS_SECURITY_LOG_MAX_BYTES", _D, "Bytes the security event log and its copies may use. Each "
            "retained day and today get an equal share, at least 1 MiB; a full day's later events reach "
            "stderr only. Stored for the root like PRKS_SECURITY_LOG_RETENTION_DAYS.", "1073741824", ("serve", "admin"),
            check=integer(2 << 20, 1 << 40), owner="backend.runtime.security_events"),
    Setting("PRKS_PERF_SLOW_MS", _D, "API request duration counted as slow, 10 to 60000 ms.", "250", ("serve",),
            check=number(10, 60000), owner="backend.runtime.performance"),
    Setting("PRKS_PERF_LOG_SLOW", _D, "Log a privacy-safe slow_request line for slow API requests.", "off",
            ("serve",), check=boolean, owner="backend.runtime.performance"),
    # --- files and processing ---------------------------------------------------------
    Setting("PRKS_BACKUP_MAX_UPLOAD_BYTES", _D, "Largest uploaded .prks-backup restore archive, in bytes.",
            "68719476736 (64 GiB)", ("serve",), check=integer(1), owner="backend.domain.maintenance.upload"),
    *(Setting(name, _D, f"Largest {kind} that one upload may bring, in bytes.", "2147483648 (2 GiB)", ("serve",),
              check=integer(1), owner="backend.domain.processing.limits")
      for name, kind in (("PRKS_MAX_PDF_BYTES", "PDF"), ("PRKS_MAX_SOUND_BYTES", "sound file"),
                         ("PRKS_MAX_VIDEO_BYTES", "video"),
                         ("PRKS_MAX_PICTURE_BYTES", "picture"),
                         ("PRKS_MAX_EBOOK_BYTES", "e-book"),
                         ("PRKS_MAX_OTHER_FILE_BYTES", "other file of a source"))),
    Setting("PRKS_MAX_TEXT_BYTES", _D, "Largest Markdown or text file that one upload may bring, in bytes.", "52428800 (50 MiB)",
            ("serve",), check=integer(1), owner="backend.domain.processing.limits"),
    Setting("PRKS_PDF_LINEARIZE", _D, "Linearize PDFs on import. Unset: on when qpdf is installed.",
            "auto", ("serve", "worker"), check=boolean, owner="backend.pdf.pdf_linearize"),
    Setting("PRKS_DOCUMENT_MEMORY_BYTES", _D, "Address space the document parsers of one process may hold "
            "together; a parser waits for room. Each has at most 2 GiB, and a large picture needs up to 16 bytes for "
            "each pixel. Unset: a quarter of the process's memory limit.",
            "a quarter of the cgroup or machine memory", ("serve", "worker"), check=integer(256 * 1024 * 1024),
            owner="backend.runtime.restricted_process"),
    Setting("PRKS_MALWARE_SCAN", _D, "off, on (a detection refuses the file) or required (only a clean scan "
            "keeps it). Uploaded PDFs are scanned by clamd.", "off", ("serve", "worker"),
            owner="backend.domain.objects.malware_scan"),
    Setting("PRKS_CLAMD_ADDRESS", _D, "clamd to scan with: unix:/PATH, tcp://LOOPBACK:PORT or tls://HOST:PORT.",
            "unset", ("serve", "worker"), owner="backend.domain.objects.malware_scan", host_path=True),
    Setting("PRKS_CLAMD_CA_FILE", _D, "PEM CA bundle that signs the tls:// clamd endpoint. Unset: system CAs.",
            "unset", ("serve", "worker"), owner="backend.domain.objects.malware_scan", host_path=True),
    Setting("PRKS_CLAMD_TIMEOUT_SECONDS", _D, "Longest one scan may take, 1 to 3600; a longer one has failed.",
            "120", ("serve", "worker"), owner="backend.domain.objects.malware_scan"),
    Setting("PRKS_THUMB_LOSSLESS", _D, "Lossless thumbnail cache encoding (debugging).", "off", ("serve",),
            check=boolean, owner="backend.api.thumbnails"),
    # --- compose (.env) ---------------------------------------------------------------
    Setting("UID", Scope.COMPOSE, "Host user the PRKS containers run as.", "1000", ("compose",)),
    Setting("GID", Scope.COMPOSE, "Host group the PRKS containers run as.", "1000", ("compose",)),
    Setting("PRKS_DATA_DIR", Scope.COMPOSE, "Host directory mounted at /data as the data root.", "./data",
            ("compose",)),
    Setting("PRKS_DB_ADMIN_PASSWORD_FILE", Scope.COMPOSE, "Owner-only file with the PostgreSQL superuser's "
            "password (db only; never PRKS's).", "./secrets/db_admin_password", ("compose",)),
    Setting("PRKS_DB_OWNER_PASSWORD_FILE", Scope.COMPOSE, "Owner-only file with the password of prks_owner, "
            "the schema owner migrate connects as (db only).", "./secrets/db_owner_password", ("compose",)),
    Setting("PRKS_DB_PASSWORD_FILE", Scope.COMPOSE, "Owner-only file with the password of prks, the runtime "
            "role web and worker connect as (db only).", "./secrets/db_password", ("compose",)),
    Setting("PRKS_DB_ROLE_VALID_DAYS", Scope.COMPOSE, "Days until the passwords of prks and prks_owner expire, "
            "1 to 3650: set when the db volume is created and at each scripts/rotate-db-password run. Each start "
            "warns 30 days ahead.", "365", ("compose",)),
    Setting("PRKS_DB_OWNER_URL_FILE", Scope.COMPOSE, "Owner-only file with the schema owner's database URL "
            "(the prks_owner_database_url secret, migrate only).", "./secrets/owner_database_url", ("compose",)),
    Setting("PRKS_DB_URL_FILE", Scope.COMPOSE, "Owner-only file with the runtime role's database URL (the "
            "prks_database_url secret, web and worker).", "./secrets/database_url", ("compose",)),
    Setting("PRKS_PUBLISH_HOST", Scope.COMPOSE, "Host address the web port is published on.", "127.0.0.1",
            ("compose",)),
    Setting("PRKS_PUBLISH_PORT", Scope.COMPOSE, "Host port the web port is published on.", "8080", ("compose",)),
    Setting("PRKS_LOG_FORWARD_ADDRESS", Scope.COMPOSE, "Only with compose.log-forwarding.yml: host:port of the "
            "TLS syslog server that receives the service logs and the admin events.", "unset", ("compose",)),
    Setting("PRKS_LOG_FORWARD_CA_FILE", Scope.COMPOSE, "Only with compose.log-forwarding.yml: host file with "
            "the CA certificate that signs the log server's certificate.", "unset", ("compose",)),
    Setting("PRKS_TLS_DIR", Scope.COMPOSE, "Host directory with cert.pem and key.pem; web serves HTTPS from them.",
            "./secrets/tls", ("compose",)),
    # --- library (Settings) -----------------------------------------------------------
    Setting("annotation_author", Scope.LIBRARY, "Author name written into PDF annotations.", "empty",
            restart=False, owner="backend.domain.settings.app_settings"),
    Setting("bibtex_export_fields", Scope.LIBRARY, "Fields included in BibTeX export.", "every field",
            restart=False, owner="backend.domain.settings.app_settings"),
    Setting("citation_style", Scope.LIBRARY, "The Library's default citation style.", "the built-in default",
            restart=False, owner="backend.domain.settings.app_settings"),
    Setting("highlight_meanings", Scope.LIBRARY, "What the highlight colors mean: name, icon and color of each.",
            "Claim, Evidence, Definition and Question", restart=False, owner="backend.domain.settings.app_settings"),
    # --- retired ----------------------------------------------------------------------
    Setting("PRKS_LIBRARY_BACKEND", Scope.RETIRED, "PostgreSQL is the only Library backend (PG-C2 #641); its database is PRKS_DATABASE_URL.",
            owner="prks_app"),
    Setting("PRKS_FOR_PROCESSING_DIR", Scope.RETIRED, "Files for Processing live in the Library (PG-C2 #641).",
            owner="backend.storage.config"),
    Setting("PRKS_SESSION_IDLE_DAYS", Scope.RETIRED, "Sessions follow AAL2 limits: use PRKS_SESSION_IDLE_MINUTES.",
            owner="backend.domain.identity.sessions"),
    Setting("PRKS_SESSION_MAX_DAYS", Scope.RETIRED, "Sessions follow AAL2 limits: use PRKS_SESSION_MAX_HOURS.",
            owner="backend.domain.identity.sessions"),
    # --- internal ---------------------------------------------------------------------
    Setting("PRKS_TESTING", Scope.INTERNAL, "Set by --testing: testing paths, port 8070, stricter checks.",
            "off", _ALL_ROLES, check=boolean, owner="backend.storage.config"),
    Setting("PRKS_CONTAINER", Scope.INTERNAL, "Set by the Docker image: tailors dependency-gate advice.",
            "off", _ALL_ROLES, owner="backend.runtime.dependency_check"),
    Setting("PRKS_E2E", Scope.INTERNAL, "Browser E2E harness marker.", "off", ("serve",),
            owner="backend.runtime.startup_profile"),
    Setting("PRKS_E2E_STARTUP_PROFILE", Scope.INTERNAL, "Browser E2E startup-phase profiling.", "off", ("serve",),
            owner="backend.runtime.startup_profile"),
)

BY_KEY: dict[str, Setting] = {setting.key: setting for setting in SETTINGS}


def in_scope(scope: Scope) -> tuple[Setting, ...]:
    return tuple(setting for setting in SETTINGS if setting.scope is scope)


def problems(environ: Mapping[str, str]) -> list[str]:
    """Every invalid set deployment or internal value and every set retired key, as fixed text.

    A message names the variable and what it must be, never its value (a
    value can be a secret typed into the wrong variable).
    """
    found: list[str] = []
    for setting in SETTINGS:
        raw = environ.get(setting.key)
        if raw is None:
            continue
        if setting.scope is Scope.RETIRED:
            found.append(
                f"{setting.key} is no longer read: {setting.summary} Remove {setting.key} from the "
                "environment (and from any .env or Compose file that sets it)."
            )
            continue
        if setting.scope not in (Scope.DEPLOYMENT, Scope.INTERNAL) or setting.check is None or not raw.strip():
            continue
        problem = setting.check(raw)
        if problem is not None:
            found.append(f"{setting.key} {problem}.")
    return found


@dataclass(frozen=True)
class Effective:
    key: str
    shown: str
    source: str  # "environment" or "default"


def effective(
    environ: Mapping[str, str], invalid: Collection[str] = (), unchecked: Collection[str] = ()
) -> list[Effective]:
    """The deployment settings as this environment sets them.

    A secret shows only that it is set, and an invalid value only that it is
    invalid (it may be a secret typed into the wrong variable). ``invalid``
    names the keys their owner's parser refused (settings without a ``check``);
    ``unchecked`` names the keys that parser could not reach because another
    of its problems stopped it, shown as ``(not checked)`` and never echoed.
    """
    rows: list[Effective] = []
    for setting in in_scope(Scope.DEPLOYMENT):
        raw = (environ.get(setting.key) or "").strip()
        if not raw:
            rows.append(Effective(setting.key, setting.default, "default"))
        elif setting.secret:
            rows.append(Effective(setting.key, "(set, hidden)", "environment"))
        elif setting.key in invalid or (setting.check is not None and setting.check(raw) is not None):
            rows.append(Effective(setting.key, "(invalid)", "environment"))
        elif setting.key in unchecked:
            rows.append(Effective(setting.key, "(not checked)", "environment"))
        else:
            rows.append(Effective(setting.key, raw, "environment"))
    return rows


def browser_view(environ: Mapping[str, str]) -> list[Effective]:
    """The deployment settings as Settings shows them to the Library owner (#612).

    Read-only: they come from the host and the browser can never change
    them. Stricter than :func:`effective`: a secret shows only that it is
    set and a host path only that it is set, so neither leaves the host.
    """
    rows: list[Effective] = []
    for row in effective(environ):
        setting = BY_KEY[row.key]
        if row.source == "environment" and setting.host_path:
            row = Effective(row.key, "set on the host", row.source)
        rows.append(row)
    return rows


# --- the generated reference ------------------------------------------------------------

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DOC_PATH = os.path.join(_REPO_ROOT, "docs", "configuration-reference.md")

_SCOPE_TEXT = {
    Scope.DEPLOYMENT: (
        "Deployment (environment)",
        "Set in the host's environment, Compose `.env` or a secret file, by whoever runs PRKS. Read once "
        "at start: a change needs a restart. The browser can never change them. An invalid value stops the "
        "process with exit status 2; nothing falls back to a default.",
    ),
    Scope.COMPOSE: (
        "Compose (`.env`)",
        "Read by `docker-compose.yml` itself; `.env.example` lists them. The `PRKS_LOG_FORWARD_*` keys are read "
        "only by the optional `compose.log-forwarding.yml` that `docs/security-events.md` (Forwarding) gives. Never put a password or a database URL in "
        "`.env`.",
    ),
    Scope.LIBRARY: (
        "Library (Settings)",
        "Stored in PostgreSQL per Library and edited in Settings by the Library's owner. A change applies at "
        "once and follows the Library in its backups.",
    ),
    Scope.RETIRED: (
        "Retired",
        "No longer read. A process that finds one set refuses to start; remove it.",
    ),
    Scope.INTERNAL: (
        "Internal",
        "Set by PRKS's own tooling (`--testing`, the Docker image, the E2E harness). Not for operators. "
        "`PRKS_TESTING` takes the words of every on/off setting; any other value stops the process with exit "
        "status 2.",
    ),
}


def _cell(text: str) -> str:
    return text.replace("|", "\\|")


def render_reference() -> str:
    lines = [
        "# Configuration reference",
        "",
        "<!-- Generated by `python -m backend.runtime.config_reference --write` from backend/runtime/config_reference.py."
        " Do not edit by hand. -->",
        "",
        "Every setting PRKS knows, by where it lives (#612). Browser-local preferences (theme, layout,"
        " workspace tabs) stay in each browser and are not listed here. Detailed behavior of each deployment"
        " setting is on the wiki's Configuration and Operations page.",
        "",
        "Check a deployment before starting it with `python prks_app.py config check`: it validates every"
        " setting the way a start does and prints the effective values and where each comes from, with"
        " secrets hidden. It checks the data root read-only (its path and placement) without leasing, marking"
        " or creating it: a start can still refuse a root for its filesystem or its contents.",
        "",
        "A small computer needs 2 GB of memory for the Compose stack (database, web and worker). With 100 PDFs"
        " added at once (20 to 1,000 pages each, 108 MB together), then searched and backed up, the three services"
        " held at most 320 MB beside the file cache. The document parsers of web and of worker can each hold"
        " more for a harder PDF, by default up to a quarter of the memory (`PRKS_DOCUMENT_MEMORY_BYTES`).",
        "",
    ]
    for scope in Scope:
        title, text = _SCOPE_TEXT[scope]
        lines += [f"## {title}", "", text, ""]
        rows = in_scope(scope)
        if scope is Scope.RETIRED:
            lines += ["| Key | Why |", "| --- | --- |"]
            lines += [f"| `{s.key}` | {_cell(s.summary)} |" for s in rows]
        elif scope is Scope.COMPOSE:
            lines += ["| Key | Default | Purpose |", "| --- | --- | --- |"]
            lines += [f"| `{s.key}` | {_cell(s.default)} | {_cell(s.summary)} |" for s in rows]
        else:
            lines += ["| Key | Read by | Default | Secret | Purpose |", "| --- | --- | --- | --- | --- |"]
            for s in rows:
                read_by = ", ".join(f"`{role}`" for role in s.roles) or "Settings"
                lines.append(
                    f"| `{s.key}` | {read_by} | {_cell(s.default)} | {'yes' if s.secret else 'no'} |"
                    f" {_cell(s.summary)} |"
                )
        lines.append("")
    return "\n".join(lines)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m backend.runtime.config_reference")
    parser.add_argument("--write", action="store_true", help=f"write {DOC_PATH}")
    args = parser.parse_args(argv)
    text = render_reference()
    if args.write:
        with open(DOC_PATH, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        return 0
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
