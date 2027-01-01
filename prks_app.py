#!/usr/bin/env python3
import argparse
import contextlib
import dataclasses
import functools
import logging
import os
import re
import sys
import time

_IMPORT_STARTED = time.perf_counter()

from backend.runtime.log_config import configure_stderr_logging, setup_logging
from backend.server import DEFAULT_HOST, PORT, bind_storage, run_server
from backend.web.hosts import normalize_listen_host, parse_request_origin
from backend.storage.config import StorageConfig
from backend.storage.errors import StorageRootError
from backend.storage.resolver import bootstrap_config_path
from backend.storage.root_binding import check_root_placement, open_storage_root
from backend.version import PRKS_VERSION


def parse_host(value):
    try:
        return normalize_listen_host(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


ROLES = ("serve", "migrate", "worker", "admin", "config", "storage")


def split_role(argv):
    """``(role, rest)``: the first argument names a role (§12.2); none means ``serve``."""
    if argv and argv[0] in ROLES:
        return argv[0], list(argv[1:])
    return "serve", list(argv)


def _add_root_arguments(parser):
    parser.add_argument(
        "--testing",
        action="store_true",
        help="A disposable testing instance on the testing storage root.",
    )
    parser.add_argument(
        "--storage-root",
        metavar="PATH",
        default=None,
        help="Storage root for this run (as for serve).",
    )


def build_role_parser(role):
    """The arguments of ``migrate`` and ``worker``: they act on the selected storage root."""
    descriptions = {
        "migrate": "Apply the PostgreSQL schema, then check and bump this start against the storage root.",
        "worker": "Run the PostgreSQL job worker on the storage root.",
    }
    parser = argparse.ArgumentParser(prog=f"prks_app.py {role}", description=descriptions[role])
    _add_root_arguments(parser)
    return parser


def build_parser():
    parser = argparse.ArgumentParser(
        description="PRKS — Personal Research Knowledge System",
        epilog=(
            "Roles: serve (the default), migrate, worker, admin. "
            "Run 'prks_app.py ROLE --help' for each."
        ),
    )
    parser.add_argument(
        "--testing",
        action="store_true",
        help=(
            "A disposable testing instance: the data_testing/ root and a testing PostgreSQL "
            "database (PRKS_DATABASE_URL, default: the scripts/dev-postgres server), "
            "signed in as its owner on loopback."
        ),
    )
    parser.add_argument(
        "--reset-db",
        action="store_true",
        help=(
            "With --testing only: after you type RESET, permanently delete the testing "
            "database's PRKS schemas and the testing data root's files, then start on a "
            "new, empty testing instance."
        ),
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help=f"Port to bind the server to (default: {PORT}, or 8070 for --testing).",
    )
    parser.add_argument(
        "--host",
        type=parse_host,
        default=DEFAULT_HOST,
        help=f"Address to bind the server to (default: {DEFAULT_HOST}).",
    )
    parser.add_argument(
        "--storage-root",
        metavar="PATH",
        default=None,
        help=(
            "Storage root for this run. Takes precedence over PRKS_STORAGE and the "
            "bootstrap config file; nothing is persisted."
        ),
    )
    return parser


def _bootstrap_file(config, environ):
    """The bootstrap config file a root must not contain (V11), or None."""
    if config.mode == "testing":
        # Testing mode never consults the bootstrap file (storage-architecture §5.3).
        return None
    try:
        return bootstrap_config_path(environ)
    except StorageRootError:
        # A higher-precedence source won, so this path was never used; an
        # unparseable value names no file that could sit inside the root.
        # (A config_file selection already validated it in from_env.)
        return None


def open_storage(config, *, paired=False):
    """Validate, lease and mark the selected root; exit with a message on refusal.

    ``paired`` (a web process with ``PRKS_AUTH``, paired with PostgreSQL)
    holds the root's lease shared, beside ``worker`` and ``migrate``, and
    leaves the marker's pairing to the start check (L-D-1 #630).
    """
    try:
        # Logging is configured only after the root is open (its log file
        # lives there), so the open's warnings wait for log_binding().
        return open_storage_root(
            config, config_file_path=_bootstrap_file(config, os.environ), defer_logs=True, paired=paired
        )
    except StorageRootError as exc:
        print(f"PRKS cannot open its storage root: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None


def prepare_identity(args, config, environ=None, target=None):
    """``(database, settings)`` of this web process.

    ``target`` is the :class:`backend.db.testing_guard.TestingTarget` that
    ``--reset-db`` just emptied: the start then serves that database, not
    whatever the configured URLs resolve to now.

    Checks the authentication settings, opens the pool and verifies the
    schema (:func:`schema_on_start`), all before the storage
    root is touched; :func:`start_identity` then runs the start check once
    the root is open. A ``--testing`` process defaults ``PRKS_AUTH`` to
    ``loopback-owner`` and the database to the ``scripts/dev-postgres``
    server (:data:`backend.db.config.TESTING_DEFAULT_DATABASE_URL`), and any
    process on a testing root first proves its database is a testing one
    (:func:`refuse_untested_database`). Any refusal exits with status 2.
    """
    env = os.environ if environ is None else environ
    from backend.web.settings import tls_configured
    from backend.db.config import load_database_config, testing_owner_conninfo, with_testing_default
    from backend.db.database import Database
    from backend.db.errors import DatabaseConfigError, DatabaseError, unreachable_reason
    from backend.domain.identity.login_limiter import LimiterConfigError
    from backend.domain.identity.sessions import SessionConfigError
    from backend.domain.identity.web_start import WebAuthConfigError, settings_from_env
    from backend.domain.sources.ledger import DatabaseLedger
    from backend.runtime import outbound

    testing = config.mode == "testing" and bool(args.testing)
    if testing:
        env = with_testing_default(env)
    try:
        owner_conninfo = testing_owner_conninfo(env) if testing else None
    except DatabaseConfigError as exc:
        print(f"PRKS cannot start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None
    try:
        settings = settings_from_env(
            env, testing=testing, host=args.host, tls=tls_configured(env), parse_origin=parse_request_origin,
        )
    except (WebAuthConfigError, LimiterConfigError, SessionConfigError) as exc:
        print(f"PRKS cannot start authentication: {exc}", file=sys.stderr)
        raise SystemExit(2) from None
    try:
        db_config = load_database_config(env, role="web")
    except DatabaseConfigError as exc:
        print(f"PRKS cannot start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None
    if config.mode == "testing":
        # A testing root never meets a real Library: prove the database is a
        # testing one before the schema step or a bootstrap writes to it.
        if owner_conninfo is None:
            db_config = dataclasses.replace(db_config, conninfo=refuse_untested_database(db_config.conninfo))
        else:
            if target is not None:
                owner_conninfo = target.owner_conninfo
                db_config = dataclasses.replace(db_config, conninfo=target.runtime_conninfo)
            target = refuse_untested_pair(db_config.conninfo, owner_conninfo)
            owner_conninfo = target.owner_conninfo
            db_config = dataclasses.replace(db_config, conninfo=target.runtime_conninfo)
    try:
        db = Database(db_config)
    except DatabaseError as exc:
        print(f"PRKS cannot start: {unreachable_reason(exc)}", file=sys.stderr)
        raise SystemExit(2) from None
    schema_on_start(db, owner_conninfo, testing=testing)
    if owner_conninfo is not None:
        # Now that the schema grants the runtime role its reads, it proves the instance too.
        try:
            refuse_untested_database(db_config.conninfo)
        except SystemExit:
            db.close()
            raise
    outbound.use_ledger(DatabaseLedger(db))
    return db, settings


def reset_testing_instance(config, environ=None):
    """``--testing --reset-db``: empty the testing database and data root once the person confirms.

    Returns the reset :class:`backend.db.testing_guard.TestingTarget`, so the
    start that follows serves that database, applies the schema and sets the
    instance up as on a first start; exits 1 when the
    person cancels and 2 on any refusal (``backend.runtime.testing_reset``).
    Dropping the schemas needs the owner connection; without one the start
    could not apply the schema again, so the reset is refused before anything
    is deleted.
    """
    from backend.db.config import load_database_config, testing_owner_conninfo
    from backend.db.errors import DatabaseConfigError
    from backend.runtime.testing_reset import main_reset

    env = os.environ if environ is None else environ
    try:
        conninfo = testing_owner_conninfo(env)
        runtime_conninfo = load_database_config(env, role="web").conninfo
    except DatabaseConfigError as exc:
        print(f"PRKS cannot start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None
    if conninfo is None:
        print(
            "PRKS did not reset the testing instance: --reset-db drops the schema as the database "
            "owner. With PRKS_DATABASE_URL set, set PRKS_TESTING_OWNER_DATABASE_URL to the owner of "
            "that database. Nothing was deleted.",
            file=sys.stderr,
        )
        raise SystemExit(2)
    # Before the confirmation: the reset must empty the database this process then serves.
    target = refuse_untested_pair(runtime_conninfo, conninfo)
    main_reset(target.owner_conninfo, config.root, runtime_conninfo=target.runtime_conninfo)
    return target


def refuse_untested_pair(runtime_conninfo, owner_conninfo):
    """The pinned :class:`backend.db.testing_guard.TestingTarget`; exit 2 unless both URLs reach one testing database.

    A testing process that applies the schema or resets the instance runs it
    before it writes (``backend.db.testing_guard.prove_testing_pair``).
    """
    from backend.db.testing_guard import TestingDatabaseRefused, prove_testing_pair

    try:
        return prove_testing_pair(runtime_conninfo, owner_conninfo)
    except TestingDatabaseRefused as exc:
        from backend.domain.identity.authorization import record_privilege_refusal

        record_privilege_refusal(exc, None, None)
        print(f"PRKS refuses to start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None


def refuse_untested_database(conninfo):
    """``conninfo`` pinned to the server it reached; exit 2 unless that is a testing database.

    Every process on a testing root runs it before it writes to its database,
    and then connects only with the pinned URL (``backend.db.testing_guard``).
    """
    from backend.db.testing_guard import TestingDatabaseRefused, prove_testing_database

    try:
        return prove_testing_database(conninfo)
    except TestingDatabaseRefused as exc:
        from backend.domain.identity.authorization import record_privilege_refusal

        record_privilege_refusal(exc, None, None)
        print(f"PRKS refuses to start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None


class SetupWait:
    """Lets a first-run web process wait for setup instead of exiting (§11.1).

    Each call announces the wait once, then sleeps up to ``poll`` seconds and
    answers whether to check again: false once SIGTERM or SIGINT arrived
    while :meth:`watching`. The handlers only record the signal (see
    ``backend.jobs.worker.SignalStop``).

    ``setup`` starts the browser setup phase (#612) on the first wait: a
    callable returning ``(server, phase)``, the running
    ``backend.server.SetupServer`` and its
    ``backend.domain.identity.web_setup.SetupPhase``. A wait ends early once
    the phase finished setup, and leaving :meth:`watching` stops the server,
    so the normal server can bind the same address. Without it (or when its
    server cannot bind) setup is the CLI's alone (``admin bootstrap``).
    """

    def __init__(self, poll=2.0, *, stderr=None, step=0.1, setup=None, setup_hint="", token_command=""):
        from backend.jobs.worker import SignalStop

        self.poll = poll
        self._step = step
        self._stderr = stderr
        self._signals = SignalStop()
        self._announced = False
        self._setup = setup
        self._setup_hint = setup_hint
        self._token_command = token_command or "python prks_app.py admin bootstrap issue-token --root DATA_ROOT"
        self._server = None
        self._phase = None

    @property
    def stopped(self):
        return bool(self._signals.requested)

    @contextlib.contextmanager
    def watching(self):
        self._signals.install()
        try:
            yield self
        finally:
            self._signals.restore()
            self.close()

    def close(self):
        """Stop the setup server, if one runs, and wait for a setup request it still runs."""
        server, self._server = self._server, None
        if server is not None:
            server.stop()
            if self._phase is not None:
                self._phase.close()

    def _say(self, text):
        print(text, file=self._stderr or sys.stderr)

    def _start_setup(self, setup):
        from backend.web.settings import HttpSettingsError

        try:
            self._server, self._phase = setup()
        except HttpSettingsError as exc:
            print(f"PRKS cannot start its HTTP server: {exc.message}", file=sys.stderr)
            raise SystemExit(2) from None
        except OSError as exc:
            self._say(
                f"PRKS cannot serve its setup page ({exc.strerror or 'bind failed'}); "
                "complete setup with python prks_app.py admin bootstrap (docs/admin-bootstrap.md)."
            )
            return
        self._say(
            "PRKS is waiting for setup. Open "
            f"{self._setup_hint or 'PRKS in a browser'} to set it up there, with a setup token from: "
            f"{self._token_command} (docs/admin-bootstrap.md)."
        )

    def _setup_done(self):
        return self._phase is not None and self._phase.done.is_set()

    @contextlib.contextmanager
    def settled(self):
        """Hold off this process's setup page's bootstrap; yields whether it already ran."""
        if self._phase is None:
            yield False
            return
        with self._phase.settled() as done:
            yield done

    def __call__(self):
        if not self._announced:
            self._announced = True
            if self._setup is not None:
                self._start_setup(self._setup)
            else:
                self._say(
                    "PRKS is waiting for setup to complete (python prks_app.py admin bootstrap; "
                    "docs/admin-bootstrap.md)."
                )
        deadline = time.monotonic() + self.poll
        while not self.stopped and not self._setup_done() and time.monotonic() < deadline:
            time.sleep(self._step)
        return not self.stopped


def setup_url(host, port, *, tls, public_origin=None):
    """The address an operator opens for browser setup, as printed while waiting (#612)."""
    def authority(name):
        return f"[{name}]" if ":" in name else name  # an IPv6 literal

    if public_origin is not None:
        scheme, hostname, origin_port = public_origin
        return f"{scheme}://{authority(hostname)}" + (f":{origin_port}" if origin_port else "") + "/"
    import ipaddress

    scheme = "https" if tls else "http"
    any_address = host in ("0.0.0.0", "::", "")  # nosec B104 - a bind, printed
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    # Browsers refuse an IP address as a passkey relying party.
    if any_address:
        shown = "this computer's address"
    elif literal is None:
        shown = authority(host)
    elif str(literal) in ("127.0.0.1", "::1"):
        shown = "localhost"
    else:
        shown = f"<a host name for {literal}>"
    return f"{scheme}://{shown}:{port}/"


def token_command(root):
    """The command that issues a setup token for this data root, as printed while waiting (#612)."""
    import shlex

    # The interpreter running PRKS (a virtual environment's, say), not whatever ``python`` is.
    return f"{shlex.quote(sys.executable or 'python')} prks_app.py admin bootstrap issue-token --root {shlex.quote(root)}"


def setup_phase_starter(prepared, bound_root, *, host, port, http, testing):
    """The ``setup`` callable of :class:`SetupWait` for this web process (#612)."""
    from backend.domain.identity.web_setup import SetupPhase
    from backend.server import start_setup_server

    db, settings = prepared

    def start():
        phase = SetupPhase(
            db, settings, root=bound_root.root_real, lease=bound_root.lease, testing=testing,
            root_source=bound_root.source,
        )
        return start_setup_server(phase, port=port, host=host, http=http, testing=testing), phase

    return start


def start_identity(prepared, bound_root, *, testing, wait=None):
    """The start check and bump of this web process, under ``bound_root``'s shared lease.

    ``prepared`` comes from :func:`prepare_identity`. While setup is not
    ``ready`` the process waits (``wait``, a :class:`SetupWait`); a stop
    requested meanwhile exits with status 0, and every refusal with 2.
    """
    from backend.db.errors import DatabaseError
    from backend.domain.identity.authorization import record_privilege_refusal
    from backend.domain.identity.errors import RootPairingRefused
    from backend.domain.identity.web_start import start_web_identity

    db, settings = prepared
    try:
        auth = start_web_identity(
            db, settings, root=bound_root.root_real, lease=bound_root.lease,
            testing=testing, wait_for_setup=wait,
            setup_settled=wait.settled if wait is not None else None,
        )
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, None)
        raise
    except RootPairingRefused as exc:
        if wait is not None:
            # A setup request still in flight finishes before its database
            # and root lease go away.
            wait.close()
        db.close()
        bound_root.release()
        if exc.reason == "setup_pending" and wait is not None and wait.stopped:
            print("PRKS stopped while waiting for setup.", file=sys.stderr)
            raise SystemExit(0) from None
        print(f"PRKS refuses to start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None
    if wait is not None and wait.stopped:
        # A stop that arrived during the last check is not lost: the caller
        # still holds the handlers, so it was recorded, and nothing serves.
        wait.close()
        db.close()
        bound_root.release()
        print("PRKS stopped while waiting for setup.", file=sys.stderr)
        raise SystemExit(0)
    return auth


def refuse_sqlite_catalogue(library_database, bound_root):
    """Refuse a data root that still holds a pre-0.8 SQLite catalogue (exit 2).

    Its PDFs and portraits are files the PostgreSQL catalogue does not name,
    so object maintenance would treat them as orphans
    (``backend.domain.objects.jobs``). Pre-1.0 PRKS does not import such a
    Library: use a new data root.
    """
    from backend.domain.objects.jobs import root_refusal

    if root_refusal(bound_root.root_real) is not None:
        library_database.close()
        bound_root.release()
        print(
            "PRKS refuses to start: this data root holds a pre-0.8 SQLite Library, which "
            "this version does not read. Move it aside and start on a new data root.",
            file=sys.stderr,
        )
        raise SystemExit(2)


# The schema refusals that only a new instance fixes (backend.db.migrate).
RECREATE_REASONS = frozenset({"newer_schema", "unknown_schema_file", "schema_file_changed", "out_of_order"})


def schema_on_start(db, owner_conninfo, *, testing=False):
    """Verify the schema before serving (§4.4): web never applies it.

    ``prks_app.py migrate`` applies the schema as the database owner; web
    connects as a runtime role and refuses an owner (§9.4). A ``--testing``
    process first applies it through ``owner_conninfo``
    (:func:`backend.db.config.testing_owner_conninfo`), when it has one.
    Any refusal exits with status 2.
    """
    from backend.db.migrate import MigrationError, migrate, verify_schema
    from backend.db.testing_guard import TestingDatabaseRefused, prove_owner_session

    try:
        if owner_conninfo is not None:
            migrate(owner_conninfo, prove_target=functools.partial(prove_owner_session, runtime_conninfo=db.config.conninfo))
        credentials = verify_schema(db.config.conninfo)
    except TestingDatabaseRefused as exc:
        from backend.domain.identity.authorization import record_privilege_refusal

        record_privilege_refusal(exc, None, None)
        db.close()
        print(f"PRKS refuses to start: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None
    except MigrationError as exc:
        from backend.domain.identity.authorization import record_privilege_refusal

        record_privilege_refusal(exc, None, None)
        db.close()
        message = exc.message
        reason = exc.reason
        if testing and reason == "database_unavailable":
            message += " For --testing, start the local database with scripts/dev-postgres."
        if testing and reason in RECREATE_REASONS:
            message += (
                " For --testing, run prks_app.py --testing --reset-db to delete this testing "
                "instance and start on a new, empty one."
            )
        print(f"PRKS cannot start: {message}", file=sys.stderr)
        raise SystemExit(2) from None
    from backend.runtime.credential_expiry import print_notices, process_certificates, start_notices

    print_notices(start_notices(credentials, process_certificates(os.environ, serves_https=True)), "PRKS: ", sys.stderr)


def readiness_for(auth, root):
    """``GET /readyz`` of the web process (``backend.runtime.readiness``)."""
    from backend.runtime.readiness import PostgresReadiness

    return PostgresReadiness(auth.db, instance_id=auth.instance_id, root=os.path.realpath(root))


def start_jobs(auth, environ=None):
    """The web process's jobs runtime (``backend.jobs.embedded``).

    ``auth`` comes from :func:`start_identity`, whose start check already
    ran: unless ``PRKS_EMBEDDED_WORKER`` is ``0`` it prepares one embedded
    worker, which ``run_server`` starts with the server and stops on
    shutdown (``None`` then). Any refusal exits with status 2.
    """
    env = os.environ if environ is None else environ
    from backend.db.errors import DatabaseConfigError, DatabaseError, unreachable_reason
    from backend.jobs.embedded import EmbeddedWorkerConfigError, web_jobs

    try:
        return web_jobs(auth.db, env)
    except EmbeddedWorkerConfigError as exc:
        print(f"PRKS cannot start its job worker: {exc}", file=sys.stderr)
    except DatabaseConfigError as exc:
        print(f"PRKS cannot start its job worker: {exc.message}", file=sys.stderr)
    except DatabaseError as exc:
        from backend.domain.identity.authorization import record_privilege_refusal

        record_privilege_refusal(exc, None, None)
        print(f"PRKS cannot start its job worker: {unreachable_reason(exc)}", file=sys.stderr)
    auth.db.close()
    raise SystemExit(2)


def refuse_source_checkout(testing, app_file=__file__):
    """Stop ``serve``, ``worker`` and ``migrate`` from a Git checkout unless the run is a testing one.

    A deployment runs a release archive or the container image, which carry
    no source control metadata (ASVS 13.4.1). The check looks beside the
    resolved ``prks_app.py``, the directory Python imports PRKS from, so a
    symlinked launcher does not hide a checkout.
    """
    if testing:
        return
    if os.path.lexists(os.path.join(os.path.dirname(os.path.realpath(app_file)), ".git")):
        print(
            "PRKS refuses to run a Library from a Git checkout. Run a release archive or the "
            "container image, or use --testing for development.",
            file=sys.stderr,
        )
        raise SystemExit(2)


def refuse_unbuilt_frontend():
    """Stop ``serve`` when the frontend is not a valid build.

    A distribution holds its file inventory, and every file must match it. Any
    other tree is a source tree: its build stamp must match its sources.
    """
    from pathlib import Path

    from backend.runtime import frontend_inventory
    from backend.web.app import FRONTEND_DIR

    frontend = Path(FRONTEND_DIR)
    if frontend_inventory.is_distribution(frontend):
        problems = frontend_inventory.problems(frontend)
    elif not (frontend.parent / "scripts" / "build_frontend.py").is_file():
        # A runtime image has no build tooling, so it can only be a distribution.
        problems = [f"missing: frontend/{frontend_inventory.INVENTORY} (restore the complete distribution)"]
    else:
        from scripts.build_frontend import stamp_problems

        problems = stamp_problems(frontend.parent)
    if problems:
        print(
            f"PRKS cannot serve its frontend: the build is not usable ({len(problems)} problem(s), "
            f"first {problems[0]}). Build the frontend with "
            "'python scripts/build_frontend.py' (needs Node 24), or run a release distribution.",
            file=sys.stderr,
        )
        raise SystemExit(2)


def log_version(role):
    """Name the version in the process log of a role that runs for an installation."""
    if role in ("serve", "worker", "migrate"):
        logging.getLogger("prks").info("prks_starting role=%s version=%s", role, PRKS_VERSION)


def run_role(role, argv):
    """``migrate``, ``worker`` or ``admin``: the PostgreSQL roles beside ``serve`` (§12.2)."""
    # Every role fails before any import of the PostgreSQL packages when the
    # Python environment is wrong, as serve does.
    from backend.runtime.dependency_check import ensure_runtime_or_exit

    ensure_runtime_or_exit()
    if role == "admin":
        # The admin commands take their own --root (docs/admin-bootstrap.md).
        from backend.domain.identity import admin

        return admin.main(argv)
    args = build_role_parser(role).parse_args(argv)
    if args.testing:
        enter_testing_mode()
    config = select_config(args)
    root = os.path.realpath(config.root)
    testing = config.mode == "testing"
    refuse_source_checkout(testing)
    from backend.runtime import process_roles, security_events

    # Before the testing check, which records a refused statement. Neither role sets the log policy.
    security_events.configure(role, environ={})
    testing_runtime = None
    open_database = None
    if testing:
        from backend.db.config import load_database_config, testing_owner_conninfo
        from backend.db.errors import DatabaseConfigError

        try:
            conninfo = load_database_config(os.environ, role="web").conninfo
        except DatabaseConfigError:
            conninfo = None  # the role reports the configuration error itself
        owner = None
        if role == "migrate":
            # migrate connects as the owner; a testing process names it apart.
            try:
                owner = testing_owner_conninfo(os.environ)
            except DatabaseConfigError as exc:
                print(f"migrate: {exc.message}", file=sys.stderr)
                return 2
        proven = None
        if conninfo is not None and owner is not None:
            target = refuse_untested_pair(conninfo, owner)
            testing_runtime = target.runtime_conninfo
            proven = target.owner_conninfo
        elif conninfo is not None:
            proven = refuse_untested_database(conninfo)
        if proven is not None:
            open_database = proven_database(proven, "web" if role == "migrate" else "worker")
    if role == "migrate":
        # It never attaches the security log file.
        return process_roles.run_migrate(
            root=root, testing=testing, testing_runtime_conninfo=testing_runtime, open_database=open_database
        )
    configure_malware_scan()
    return process_roles.run_worker(root=root, testing=testing, open_database=open_database,
                                    attach_security_log=security_events.attach_file)


def proven_database(conninfo, role):
    """A database factory for a role: its settings from the environment, on the proven connection.

    The proof pins the URL to the address it reached. That pin is not
    operator input, so it is not checked again as a new URL: the
    environment's URL was checked before the proof.
    """

    def open_database(environ):
        from backend.db.config import load_database_config
        from backend.db.database import Database

        return Database(dataclasses.replace(load_database_config(environ, role=role), conninfo=conninfo))

    return open_database


def enter_testing_mode(environ=None):
    """``--testing``: ``PRKS_TESTING=1`` and, unless one is named, the ``scripts/dev-postgres`` database.

    Every role and the embedded worker's jobs read this one environment, so
    the database is defaulted once, here, before anything opens it.
    """
    from backend.db.config import with_testing_default

    env = os.environ if environ is None else environ
    env["PRKS_TESTING"] = "1"
    env.update(with_testing_default(env))


def configure_malware_scan(environ=None):
    """Fix this process's malware scan policy; exit with status 2 when it is invalid."""
    from backend.domain.objects import malware_scan

    try:
        malware_scan.configure(malware_scan.settings_from_env(os.environ if environ is None else environ))
    except malware_scan.MalwareScanConfigError as exc:
        print(f"PRKS cannot start its malware scan: {exc}", file=sys.stderr)
        raise SystemExit(2) from None


def refuse_invalid_environment(environ=None):
    """Exit with status 2 while any setting is invalid or retired (``backend.runtime.config_reference``, #612).

    Every role runs it first, before the database, the storage root or the
    network: a deployment never runs on a value PRKS would otherwise replace
    with a default, nor with configuration written for an earlier release.
    """
    from backend.runtime.config_reference import problems

    found = problems(os.environ if environ is None else environ)
    if found:
        for problem in found:
            print(f"PRKS cannot start: {problem}", file=sys.stderr)
        print("Check the whole configuration with: python prks_app.py config check", file=sys.stderr)
        raise SystemExit(2)


def run_config(argv, environ=None, *, out=None):
    """``config check``: validate the configuration the way a start does, and show it (#612).

    Runs every parser a ``serve`` start runs before it touches anything
    (settings, storage selection, HTTP, authentication, database), without
    connecting, binding or opening the root. Prints each problem, then the
    effective deployment values and their source, secrets hidden. Exit 0
    when a start would accept the configuration, 2 otherwise.
    """
    from backend.runtime.config_reference import Effective, effective, problems

    parser = argparse.ArgumentParser(
        prog="prks_app.py config", description="Validate and show this deployment's configuration."
    )
    steps = parser.add_subparsers(dest="command", required=True)
    check = steps.add_parser("check", help="validate every setting and print the effective values")
    check.add_argument("--testing", action="store_true", help="check as a --testing run would")
    check.add_argument("--host", type=parse_host, default=DEFAULT_HOST, help="the address serve would bind")
    check.add_argument("--storage-root", metavar="PATH", help="the storage root serve would use")
    args = parser.parse_args(argv)
    env = dict(os.environ if environ is None else environ)
    found = list(problems(env))  # like a start, before --testing sets PRKS_TESTING
    if args.testing:
        env["PRKS_TESTING"] = "1"
    stdout = out or sys.stdout
    storage, delegated, invalid, unchecked = _delegated_checks(env, args)
    found += [problem for problem in delegated if problem not in found]
    for problem in found:
        print(f"problem: {problem}", file=stdout)
    rows = effective(env, invalid, unchecked)
    if storage is not None:
        # The root a start would select: the CLI flag, PRKS_STORAGE, the
        # bootstrap file or a default, whichever wins (§5.2), and whether a
        # start would refuse it. A log file on one of the root's operational
        # files is the log file's problem, not the root's.
        refused = _placement_refused(storage, env)
        log_refused = refused == "log_file_operational"
        source = f"selected by {storage.root_source}" + ("; refused" if refused and not log_refused else "")
        rows = [Effective(row.key, storage.root, source) if row.key == "PRKS_STORAGE"
                else Effective(row.key, "(invalid)", "environment") if log_refused and row.key == "PRKS_LOG_FILE"
                else row for row in rows]
    width = max(len(row.key) for row in rows)
    for row in rows:
        print(f"{row.key.ljust(width)}  {row.shown}  ({row.source})", file=stdout)
    print("configuration: OK" if not found else f"configuration: {len(found)} problem(s)", file=stdout)
    return 0 if not found else 2


def _database_setup_state(environ):
    """The setup state of the database this installation uses (``storage choose``)."""
    import dataclasses

    from backend.db.config import load_database_config
    from backend.db.database import Database
    from backend.domain.identity.web_setup import read_state_if_installed

    def read():
        config = load_database_config(environ, role="worker")
        with Database(dataclasses.replace(config, pool_min=0, pool_max=1)) as db:
            return read_state_if_installed(db)

    return read


def _refusing_unreadable(read):
    """``read``, with a database it cannot read refused in the command's own words."""
    from backend.db.errors import DatabaseError
    from backend.storage.errors import StorageRootRefused

    def guarded():
        try:
            return read()
        except DatabaseError as exc:  # DatabaseConfigError too: no usable settings
            from backend.domain.identity.authorization import record_privilege_refusal

            record_privilege_refusal(exc, None, None)
            raise StorageRootRefused(
                "choose_database_unavailable",
                "PRKS could not read its database to check that setup has not started. "
                "Run the command with the same database settings as PRKS (PRKS_DATABASE_URL).",
            ) from exc

    return guarded


def run_storage(argv, environ=None, *, out=None, err=None, setup_state=None):
    """``storage choose PATH``: pick the Library folder before setup claims it (#720).

    Writes the bootstrap file through its guarded compare-and-set and takes
    effect at the next start (``backend.storage.choose``). Refused once setup
    has paired the current folder, when ``--storage-root`` or
    ``PRKS_STORAGE`` selects the folder, for a folder that already belongs to
    a database ("open another library" is not supported), while a PRKS
    process runs on the current folder, and once the database records that
    setup started (it reads ``PRKS_DATABASE_URL`` like a start; unreachable
    refuses). Exit 0 when recorded, 2 when refused.
    """
    from backend.runtime import security_events
    from backend.storage.choose import choose_root

    # Stderr only: the root is not paired yet, and this command never sets the log policy.
    security_events.configure("storage", environ={})
    parser = argparse.ArgumentParser(
        prog="prks_app.py storage", description="Choose where this installation keeps its Library files."
    )
    steps = parser.add_subparsers(dest="command", required=True)
    choose = steps.add_parser(
        "choose", help="use PATH as the Library folder from the next start (only before setup)"
    )
    choose.add_argument("path", metavar="PATH", help="an empty or new folder, or an unpaired PRKS folder")
    args = parser.parse_args(argv)
    stdout = out or sys.stdout
    stderr = err or sys.stderr
    try:
        env = os.environ if environ is None else environ
        chosen = choose_root(
            args.path, environ=env, setup_state=_refusing_unreadable(setup_state or _database_setup_state(env))
        )
    except StorageRootError as exc:
        print(f"PRKS cannot use that folder: {exc.message}", file=stderr)
        return 2
    kind = "a new Library folder" if chosen.created else "an existing, unpaired Library folder"
    print(f"Library folder: {chosen.root} ({kind}).", file=stdout)
    print("Start PRKS (or restart it) to use it; setup then pairs it with the database.", file=stdout)
    return 0


# The parser a start runs for each owner of a delegated setting (the admin
# token file is read only when a setup needs it, so it is shown as set).
_PARSER_OF_OWNER = {
    "backend.storage.config": "storage",
    "backend.storage.resolver": "storage",
    "backend.web.settings": "http",
    "backend.domain.identity.web_start": "auth",
    "backend.domain.identity.login_limiter": "auth",
    "backend.domain.identity.sessions": "auth",
    "backend.jobs.embedded": "worker",
    "backend.db.config": "database",
    "backend.domain.objects.malware_scan": "malware",
}
# Settings that are valid or invalid only together: each group is probed as one
# (a certificate needs its key; PRKS_STORAGE decides whether the bootstrap file
# is read at all).
_PROBE_GROUPS = (
    ("PRKS_TLS_CERT_FILE", "PRKS_TLS_KEY_FILE"),
    ("PRKS_STORAGE", "PRKS_CONFIG_FILE"),
    ("PRKS_MALWARE_SCAN", "PRKS_CLAMD_ADDRESS", "PRKS_CLAMD_CA_FILE", "PRKS_CLAMD_TIMEOUT_SECONDS"),
)
# What a probe stands on, so a parser reaches the probed value instead of
# stopping at a problem of its own: a loopback address, and a database URL
# unless the probe is of a database source.
_PROBE_HOST = "127.0.0.1"
_DATABASE_SOURCES = frozenset({"PRKS_DATABASE_URL", "PRKS_DATABASE_URL_FILE"})


def _delegated_checks(environ, args):
    """``(storage, problems, invalid keys, unchecked keys)`` from the parsers a start runs.

    A parser stops at its first problem, so each set value that only its
    owner's parser checks is probed on the environment without the other
    such values (dependent values, such as a certificate and its key, as one
    group), on a loopback address and with a stand-in database URL so that
    the parser reaches it. A probe its parser accepts is valid; one that
    changes the parser's problem is invalid, and that problem is named; one
    that leaves the problem as it was could not be reached and is
    ``unchecked``. Refused and unchecked values are never echoed. A last
    pass on the whole environment adds the problems of combinations, and
    every value one of them names is refused too.
    """
    from backend.runtime.config_reference import Scope, in_scope

    delegated = [
        setting.key for setting in in_scope(Scope.DEPLOYMENT)
        if setting.check is None and (environ.get(setting.key) or "").strip()
    ]
    groups = _probe_groups(delegated)
    bare = {key: value for key, value in environ.items() if key not in delegated}
    probe_args = argparse.Namespace(**{**vars(args), "host": _PROBE_HOST})
    found, invalid, unchecked = [], set(), set()
    for group in groups:
        verdict, problem = _probe(group, environ, bare, probe_args)
        if verdict == "invalid":
            invalid.update(group)
            if problem not in found:
                found.append(problem)
        elif verdict == "unchecked":
            unchecked.update(group)
    combined, storage = _parser_problems(environ, args)
    found.extend(problem for problem in combined.values() if problem is not None and problem not in found)
    for group in groups:
        # A value the whole environment's pass names is refused there (a
        # conflict, or a value the probe could not reach), whatever its probe said.
        problem = combined.get(_parser_of(group) or "")
        named = [key for key in group if problem is not None and re.search(rf"\b{key}\b", problem)]
        unchecked.difference_update(named)
        invalid.update(named)
    return storage, found, invalid, unchecked


def _probe_groups(delegated):
    """The set delegated keys as probe groups: each alone, or with the keys it depends on."""
    groups, seen = [], set()
    for key in delegated:
        if key in seen:
            continue
        group = next((g for g in _PROBE_GROUPS if key in g), (key,))
        members = tuple(member for member in group if member in delegated)
        seen.update(members)
        groups.append(members)
    return groups


def _parser_of(group):
    from backend.runtime.config_reference import BY_KEY

    return _PARSER_OF_OWNER.get(BY_KEY[group[0]].owner)


def _probe(group, environ, bare, probe_args):
    """``(verdict, problem)`` for one group: ``valid``, ``invalid`` with its problem, or ``unchecked``."""
    from backend.db.config import TESTING_DEFAULT_DATABASE_URL

    parser = _parser_of(group)
    if parser is None:
        return "valid", None
    # The stand-in is never connected to: the parsers only read it.
    base = bare if _DATABASE_SOURCES.intersection(group) else {
        "PRKS_DATABASE_URL": TESTING_DEFAULT_DATABASE_URL, **bare}
    probe, _ = _parser_problems({**base, **{key: environ[key] for key in group}}, probe_args, log_file=False)
    if probe[parser] is None:
        return "valid", None
    baseline, _ = _parser_problems(base, probe_args, log_file=False)
    if probe[parser] != baseline[parser]:
        return "invalid", probe[parser]
    return "unchecked", None


_STORAGE_PROBLEM = "storage root: "


def _placement_refused(storage, environ):
    """Why a start would refuse the selected root before writing anything, or None."""
    try:
        check_root_placement(storage, config_file_path=_bootstrap_file(storage, environ))
    except StorageRootError as exc:
        return exc.reason
    return None


def _parser_problems(environ, args, *, log_file=True):
    """``({parser: problem or None}, storage)``: each parser a start runs, in its own words (no value echoed).

    ``log_file=False`` skips the log file's operational-alias check: a probe
    sees only part of the environment, so its log path may not be the one a
    start would use.
    """
    from backend.db.config import load_database_config, testing_owner_conninfo, with_testing_default
    from backend.db.errors import DatabaseConfigError
    from backend.domain.identity.login_limiter import LimiterConfigError
    from backend.domain.identity.sessions import SessionConfigError
    from backend.domain.identity.web_start import WebAuthConfigError, settings_from_env
    from backend.domain.objects.malware_scan import MalwareScanConfigError
    from backend.domain.objects.malware_scan import settings_from_env as malware_settings_from_env
    from backend.jobs.embedded import EmbeddedWorkerConfigError, embedded_worker_enabled
    from backend.web.settings import HttpServerSettings, HttpSettingsError, tls_configured

    testing = bool(args.testing)
    found: "dict[str, str | None]" = dict.fromkeys(("storage", "http", "auth", "worker", "database", "malware"))
    storage = None
    try:
        # A set PRKS_FOR_PROCESSING_DIR is reported once, as a retired key.
        storage_env = {key: value for key, value in environ.items() if key != "PRKS_FOR_PROCESSING_DIR"}
        storage = StorageConfig.from_env(cli_root=args.storage_root, environ=storage_env)
        # The read-only checks a bind runs first; nothing is leased or created.
        check_root_placement(
            storage, config_file_path=_bootstrap_file(storage, storage_env), log_file=log_file
        )
    except StorageRootError as exc:
        # The key check reports an invalid PRKS_TESTING in the same words, so it is shown once.
        prefix = {"log_file_operational": "PRKS_LOG_FILE: ", "invalid_testing": ""}.get(exc.reason, _STORAGE_PROBLEM)
        found["storage"] = f"{prefix}{exc.message}"
    try:
        HttpServerSettings.from_env(environ)
    except HttpSettingsError as exc:
        found["http"] = exc.message
    try:
        settings_from_env(
            environ, testing=testing, host=args.host, tls=tls_configured(environ), parse_origin=parse_request_origin
        )
    except (WebAuthConfigError, LimiterConfigError, SessionConfigError) as exc:
        found["auth"] = str(exc)
    try:
        embedded_worker_enabled(environ)
    except EmbeddedWorkerConfigError as exc:
        found["worker"] = str(exc)
    try:
        database_env = with_testing_default(environ) if testing else environ
        load_database_config(database_env, role="web")
        if testing:
            testing_owner_conninfo(database_env)
    except DatabaseConfigError as exc:
        found["database"] = exc.message
    try:
        malware_settings_from_env(environ)
    except MalwareScanConfigError as exc:
        found["malware"] = str(exc)
    from backend.runtime import security_events

    try:
        security_events.check_settings(environ)
    except ValueError as exc:
        found["security_log"] = str(exc)
    return found, storage


def attach_security_log(root):
    """Write security events to the paired root's ``prks-security.log`` too."""
    from backend.runtime import security_events

    security_events.attach_file(root)


def select_config(args):
    """The storage root of a ``migrate`` or ``worker`` role; serve selects its own inline below."""
    try:
        return StorageConfig.from_env(cli_root=args.storage_root)
    except StorageRootError as exc:
        print(f"PRKS cannot select its storage root: {exc.message}", file=sys.stderr)
        raise SystemExit(2) from None


def serve_identity(args, config, identity, http_settings):
    """Open the root, start identity and jobs, and serve; the web pool closes on every exit.

    ``identity`` comes from :func:`prepare_identity`, whose pool is open. A
    refusal at any later step (the root, the start check, setup) still exits
    with its own message and status: the pool is closed here rather than by
    its finaliser at interpreter exit, which joins the pool's threads late
    (on Python 3.13 it held every stop for seconds) and which Python 3.14
    refuses, printing a traceback. Closing twice is harmless.
    """
    from backend.runtime.startup_profile import phase as startup_phase

    from backend.db.role_expiry import read_role_expiries
    from backend.runtime.credential_expiry import CredentialWatch, process_certificates

    library_database = identity[0]
    watch = CredentialWatch(
        lambda: library_database.query(read_role_expiries), process_certificates(os.environ, serves_https=True)
    )
    watch.start()
    try:
        # Held until this process exits: root.lock shared, beside worker and
        # migrate (L-D-1 #630).
        with startup_phase("startup_storage_open"):
            bound_root = open_storage(config, paired=True)
            refuse_sqlite_catalogue(library_database, bound_root)
        port = args.port if args.port is not None else (8070 if args.testing else PORT)
        testing = config.mode == "testing"
        # The start check and bump under that shared lease; a first run waits
        # here until setup is ready, serving only the browser setup page (#612)
        # meanwhile (a --testing run on a fresh database bootstraps its owner
        # instead). Leaving the wait stops the setup server before the normal
        # server binds the same address.
        wait = SetupWait(
            setup=setup_phase_starter(
                identity, bound_root, host=args.host, port=port, http=http_settings, testing=testing
            ),
            setup_hint=setup_url(args.host, port, tls=http_settings.tls, public_origin=identity[1].public_origin),
            token_command=token_command(bound_root.root_real),
        )
        with startup_phase("startup_identity"), wait.watching():
            auth = start_identity(identity, bound_root, testing=testing, wait=wait)
        # Only now is the root proven to be this database's (§11.1).
        attach_security_log(bound_root.root_real)
        with startup_phase("startup_jobs"):
            jobs = start_jobs(auth)
        # Every later open stays beneath the root that was validated and leased,
        # even if a root symlink is retargeted while the process runs.
        config = bound_root.anchor(config)
        with startup_phase("startup_bind"):
            app = bind_storage(config, library_database=library_database)
        with startup_phase("startup_logging"):
            setup_logging(config)
            bound_root.log_binding()
        if jobs is not None:
            # The embedded worker's object maintenance acts on the leased root only.
            with startup_phase("startup_worker_bind"):
                jobs.bind_root(config.root)

        from backend.web.settings import HttpSettingsError

        try:
            run_server(app, port=port, host=args.host, auth=auth, jobs=jobs,
                       readiness=readiness_for(auth, config.root), http=http_settings)
        except HttpSettingsError as exc:
            print(f"PRKS cannot start its HTTP server: {exc.message}", file=sys.stderr)
            raise SystemExit(2) from None
    finally:
        watch.stop()
        library_database.close()


if __name__ == "__main__":
    from backend.runtime.startup_profile import phase as startup_phase, record_imports

    record_imports(_IMPORT_STARTED)
    configure_stderr_logging()
    role, role_argv = split_role(sys.argv[1:])
    if role == "config":
        raise SystemExit(run_config(role_argv))
    if role == "storage":
        raise SystemExit(run_storage(role_argv))
    refuse_invalid_environment()
    log_version(role)
    if role != "serve":
        raise SystemExit(run_role(role, role_argv))
    parser = build_parser()
    args = parser.parse_args(role_argv)
    if args.reset_db and not args.testing:
        parser.error("--reset-db only resets a testing instance: use it with --testing.")
    if args.testing:
        enter_testing_mode()

    # Fail before storage/DB/migrations/server when the Python env is wrong.
    with startup_phase("startup_dependency_gate"):
        from backend.runtime.dependency_check import ensure_runtime_or_exit

        ensure_runtime_or_exit()
        refuse_unbuilt_frontend()

    with startup_phase("startup_config"):
        try:
            config = StorageConfig.from_env(cli_root=args.storage_root)
        except StorageRootError as exc:
            print(f"PRKS cannot select its storage root: {exc.message}", file=sys.stderr)
            raise SystemExit(2) from None
        refuse_source_checkout(config.mode == "testing")
        from backend.runtime import security_events

        try:
            security_events.check_settings(os.environ)
        except ValueError as exc:
            print(f"PRKS cannot keep its security event log: {exc}", file=sys.stderr)
            raise SystemExit(2) from None
        security_events.configure("web", sets_log_policy=True)
        from backend.web.settings import HttpServerSettings, HttpSettingsError

        try:
            http_settings = HttpServerSettings.from_env(os.environ)
        except HttpSettingsError as exc:
            print(f"PRKS cannot start its HTTP server: {exc.message}", file=sys.stderr)
            raise SystemExit(2) from None
        configure_malware_scan()
    reset_target = None
    if args.reset_db:
        # Before the schema step, which refuses a changed schema file.
        reset_target = reset_testing_instance(config)
    # Authentication settings, the pool and the schema, before the root is
    # touched.
    with startup_phase("startup_identity_config"):
        identity = prepare_identity(args, config, target=reset_target)
    serve_identity(args, config, identity, http_settings)
