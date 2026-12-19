"""``GET /readyz`` of a PostgreSQL web process (§12.3; L-D-1 #630).

Ready only with a reachable pool, the code's schema, setup ``ready`` and the
opened root still paired with equal start generations: a ``migrate`` killed
between its database bump and its marker write keeps ``web`` not ready until
the next start reconciles the marker.
"""

from __future__ import annotations

import contextlib
import io
import http.client
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from typing import Any

import psycopg
from psycopg.conninfo import make_conninfo

import prks_app

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.identity import root_pairing
from backend.runtime.readiness import PostgresReadiness
from backend.storage import root_binding, root_marker
from backend.storage.config import StorageConfig
from tests.pg.test_root_pairing import Crash, RootPairingTestCase, crash_at
from tests.install_tree import install_tree
from tests.narrowing import require

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class ReadinessTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name = self.database()
        self.root = self.new_root()
        lease = root_binding.acquire_shared_root_lease(self.root)
        try:
            self.bootstrap(self.name, self.root, lease=lease)
            started = self.start(self.name, self.root, lease=lease)  # this web's own start
        finally:
            lease.release()
        assert started.instance_id is not None
        self.instance_id = started.instance_id

    def readiness(self, root: str | None = None) -> PostgresReadiness:
        return PostgresReadiness(self.db(self.name), instance_id=self.instance_id, root=root or self.root)

    def execute(self, sql: str) -> None:
        # The owner: these fixtures change the ledger and the schema, which web cannot.
        owner = make_conninfo(self.harness.owner_conninfo(self.name), options="-c prks.scope=instance")
        with psycopg.connect(owner, autocommit=True) as conn:
            conn.execute(sql)  # type: ignore[arg-type]  # fixed test statements

    def test_ready_after_this_process_started(self) -> None:
        readiness = self.readiness()
        self.assertIsNone(readiness.not_ready_reason())
        self.assertTrue(readiness.ready())

    def test_a_crashed_bump_elsewhere_is_not_ready_until_a_start_reconciles_it(self) -> None:
        readiness = self.readiness()
        lease = root_binding.acquire_shared_root_lease(self.root)
        self.addCleanup(lease.release)
        with self.assertRaises(Crash):
            self.start(self.name, self.root, lease=lease, faults=crash_at(root_pairing.FAULT_AFTER_DATABASE_BUMP))
        self.assertEqual(readiness.not_ready_reason(), "start_generation_unreconciled")
        self.assertFalse(readiness.ready())
        reconciled = self.start(self.name, self.root, lease=lease)
        self.assertTrue(reconciled.reconciled)
        self.assertTrue(readiness.ready())

    def test_another_processs_completed_start_keeps_it_ready(self) -> None:
        readiness = self.readiness()
        self.start(self.name, self.root)  # a worker or migrate starting beside it
        self.assertTrue(readiness.ready())

    def test_a_pending_or_changed_schema_is_not_ready(self) -> None:
        readiness = self.readiness()
        self.execute(
            "DELETE FROM prks.schema_migrations WHERE version = "
            "(SELECT max(version) FROM prks.schema_migrations)"
        )
        self.assertEqual(readiness.not_ready_reason(), "schema_pending")
        self.execute("INSERT INTO prks.schema_migrations (version, name, sha256) VALUES (999, 'future', repeat('a', 64))")
        self.assertEqual(readiness.not_ready_reason(), "schema_mismatch")

    def test_a_privilege_refusal_is_one_control_refusal_per_not_ready_spell(self) -> None:
        from unittest import mock

        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        readiness = self.readiness()
        self.addCleanup(self.execute, "GRANT SELECT ON prks.schema_migrations TO prks_runtime")
        with mock.patch.object(security_events, "record") as record:
            self.assertTrue(readiness.ready())
            self.execute("REVOKE SELECT ON prks.schema_migrations FROM prks_runtime")
            self.assertEqual([readiness.ready(), readiness.ready()], [False, False])
            self.execute("GRANT SELECT ON prks.schema_migrations TO prks_runtime")
            self.assertTrue(readiness.ready())
            self.execute("REVOKE SELECT ON prks.schema_migrations FROM prks_runtime")
            self.assertFalse(readiness.ready())
        self.assertEqual(readiness.not_ready_reason(), "database_privilege")
        self.assertEqual(record.call_args_list,
                         [mock.call(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege")] * 2)

    def test_setup_not_ready_is_not_ready(self) -> None:
        readiness = self.readiness()
        self.execute("ALTER TABLE prks.instance DISABLE TRIGGER ALL")
        self.execute("UPDATE prks.instance SET setup_state = 'bootstrapping'")
        self.assertEqual(readiness.not_ready_reason(), "setup_pending")

    def test_a_root_that_is_no_longer_this_ones_is_not_ready(self) -> None:
        other = self.new_root("other")
        self.assertEqual(self.readiness(other).not_ready_reason(), "root_pairing_mismatch")
        os.replace(root_marker.marker_path(self.root), os.path.join(self.tmp, "kept-marker"))
        self.assertEqual(self.readiness().not_ready_reason(), "root_unmarked")

    def test_a_busy_pool_answers_not_ready_within_the_probe_bound(self) -> None:
        busy = Database(
            DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0, pool_max=1)
        )
        self.addCleanup(busy.close)
        readiness = PostgresReadiness(busy, instance_id=self.instance_id, root=self.root)
        self.assertIsNone(readiness.not_ready_reason())
        holding, release = threading.Event(), threading.Event()

        def hold(_tx: Any) -> None:
            holding.set()
            release.wait(30)

        holder = threading.Thread(target=busy.query, args=(hold,))
        holder.start()
        self.addCleanup(holder.join, 30)
        self.addCleanup(release.set)
        self.assertTrue(holding.wait(10))
        started = time.monotonic()
        self.assertEqual(readiness.not_ready_reason(), "database_unavailable")
        self.assertLess(time.monotonic() - started, 3.0)

    def test_an_unreachable_database_is_not_ready(self) -> None:
        unreachable = Database(
            DatabaseConfig(
                conninfo="postgresql://prks@127.0.0.1:1/prks?connect_timeout=1",
                role="test",
                pool_min=0,
                pool_timeout_seconds=1.0,
            )
        )
        self.addCleanup(unreachable.close)
        readiness = PostgresReadiness(unreachable, instance_id=self.instance_id, root=self.root)
        self.assertEqual(readiness.not_ready_reason(), "database_unavailable")
        self.assertFalse(readiness.ready())


class WebProcessTests(RootPairingTestCase):
    """``python prks_app.py --testing`` with ``PRKS_AUTH``, as a real process."""

    def migrated(self) -> str:
        name = self.harness.create_database("web", empty=True)
        self.addCleanup(self.harness.drop_database, name)
        from backend.db.migrate import migrate

        migrate(self.harness.owner_conninfo(name))
        return name

    def environment(self, name: str, auth: str = "loopback-owner") -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_") or k == "PRKS_TEST_DATABASE_URL"}
        env.update({
            "PRKS_AUTH": auth,
            "PRKS_DATABASE_URL": self.harness.conninfo(name),
            "PRKS_TESTING_OWNER_DATABASE_URL": self.harness.owner_conninfo(name),
            "PRKS_EMBEDDED_WORKER": "0",
        })
        return env

    def spawn(self, name: str, *args: str, auth: str = "loopback-owner") -> subprocess.Popen[str]:
        return subprocess.Popen(
            [sys.executable, "prks_app.py", *args],
            cwd=_PROJECT_DIR, env=self.environment(name, auth),
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
        )

    def web(self, name: str, root: str, port: int, auth: str = "loopback-owner") -> subprocess.Popen[str]:
        return self.spawn(name, "--testing", "--storage-root", root, "--port", str(port), auth=auth)

    def stop(self, proc: subprocess.Popen[str]) -> str:
        proc.send_signal(signal.SIGTERM)
        _out, err = proc.communicate(timeout=60)
        self.assertEqual(proc.returncode, 0, err)
        return err

    def bootstrapped(self, name: str, root: str) -> None:
        lease = root_binding.acquire_shared_root_lease(root)
        try:
            self.bootstrap(name, root, lease=lease)
        finally:
            lease.release()
        self.close(name)

    def test_web_answers_readyz_once_its_start_check_passed(self) -> None:
        name = self.migrated()
        root = self.new_root()
        self.bootstrapped(name, root)
        port = _free_port()
        proc = self.web(name, root, port)
        try:
            status = _wait_for(port, "/readyz", proc)
            self.assertEqual(status, 200)
            self.assertEqual(self.db_state(name), self.marker(root).start_state)
            self.assertEqual(self.db_state(name).generation, 2)  # bootstrap, then this start
        finally:
            self.stop(proc)

    def test_a_worker_migrate_and_a_second_web_run_beside_web_on_the_shared_lease(self) -> None:
        name = self.migrated()
        root = self.new_root()
        self.bootstrapped(name, root)
        port = _free_port()
        web = self.web(name, root, port)
        worker: subprocess.Popen[str] | None = None
        try:
            self.assertEqual(_wait_for(port, "/readyz", web), 200)
            worker = self.spawn(name, "worker", "--testing", "--storage-root", root)
            deadline = time.monotonic() + 60
            while self.db_state(name).generation < 3:
                self.assertIsNone(worker.poll(), "the worker exited beside web")
                self.assertLess(time.monotonic(), deadline, "the worker never bumped")
                time.sleep(0.2)
            migrate = subprocess.run(
                [sys.executable, "prks_app.py", "migrate", "--testing", "--storage-root", root],
                cwd=_PROJECT_DIR, env=self.environment(name), capture_output=True, text=True, timeout=120,
            )
            self.assertEqual(migrate.returncode, 0, migrate.stderr)
            self.assertIn("start generation 4", migrate.stdout)
            # Every start elsewhere completed, so web stays ready.
            self.assertEqual(_wait_for(port, "/readyz", web), 200)
            # A second web serves beside it, and its start leaves the first ready.
            second_port = _free_port()
            second = self.web(name, root, second_port)
            try:
                self.assertEqual(_wait_for(second_port, "/readyz", second), 200)
                self.assertEqual(_wait_for(port, "/readyz", web), 200)
            finally:
                self.stop(second)
        finally:
            if worker is not None:
                self.stop(worker)
            self.stop(web)

    def test_a_first_run_web_binds_the_root_and_waits_for_setup(self) -> None:
        # Password sign-in waits for setup; a loopback-owner testing web sets
        # itself up instead (test_a_first_loopback_owner_testing_web_sets_itself_up).
        name = self.migrated()
        root = os.path.join(self.tmp, "first-run")
        port = _free_port()
        proc = self.web(name, root, port, auth="session")
        try:
            deadline = time.monotonic() + 60
            while not os.path.exists(root_marker.marker_path(root)):
                self.assertIsNone(proc.poll(), "web exited instead of binding the root")
                self.assertLess(time.monotonic(), deadline, "web never bound the root")
                time.sleep(0.2)
            time.sleep(1.0)
            self.assertIsNone(proc.poll(), "web exited instead of waiting for setup")
            self.assertIsNone(self.marker(root).instance_id)  # nothing claimed, nothing served
            self.bootstrapped(name, root)
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            # The claim is generation 1; web's start after setup is the one bump.
            self.assertEqual(self.db_state(name).generation, 2)
            self.assertEqual(self.db_state(name), self.marker(root).start_state)
        finally:
            err = self.stop(proc)
        self.assertIn("waiting for setup", err)

    def test_a_first_loopback_owner_testing_web_sets_itself_up(self) -> None:
        name = self.migrated()
        root = os.path.join(self.tmp, "first-testing-run")
        port = _free_port()
        proc = self.web(name, root, port)
        try:
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            with psycopg.connect(self.harness.fixture_conninfo(name)) as conn:
                instance_id, testing = require(conn.execute("SELECT id, testing FROM prks.instance").fetchone())
            self.assertTrue(testing)
            self.assertEqual(self.marker(root).instance_id, instance_id)
            # Bootstrap's root claim is this start's one bump.
            self.assertEqual(self.db_state(name).generation, 1)
            self.assertEqual(self.db_state(name), self.marker(root).start_state)
        finally:
            err = self.stop(proc)
        self.assertNotIn("waiting for setup", err)

    def test_a_stop_while_waiting_for_setup_exits_0(self) -> None:
        name = self.migrated()
        root = self.new_root()
        proc = self.web(name, root, _free_port(), auth="session")
        assert proc.stderr is not None
        # The start reports the roles' password expiries and its JSON process log lines first.
        line = proc.stderr.readline()
        while line.startswith(("PRKS: The password of ", "{")):
            line = proc.stderr.readline()
        self.assertIn("waiting for setup", line)
        err = self.stop(proc)
        self.assertIn("stopped while waiting for setup", err)
        # Both of its locks are gone.
        root_binding.open_storage_root(StorageConfig.for_testing(root), register=False).release()

    # --- a non-container start without --testing (#612) --------------------------

    def production_env(self, name: str, home: str) -> dict[str, str]:
        env = self.environment(name, auth="session")
        # The bootstrap configuration file and anything else per-user stay
        # in this test's own home, never the real one.
        env["HOME"] = home
        env["XDG_CONFIG_HOME"] = os.path.join(home, ".config")
        return env

    def serve(self, name: str, root: str, port: int, home: str) -> subprocess.Popen[str]:
        tree = install_tree(os.path.join(home, "prks"))
        return subprocess.Popen(
            [sys.executable, "prks_app.py", "--storage-root", root, "--port", str(port)],
            cwd=tree, env=self.production_env(name, home),
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
        )

    def request(
        self, port: int, method: str, path: str, body: dict[str, Any] | None = None,
        cookie: str | None = None,
    ) -> tuple[int, dict[str, Any], str]:
        import json

        headers = {"Origin": f"http://127.0.0.1:{port}", "Host": f"127.0.0.1:{port}"}
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body)
        if cookie:
            headers["Cookie"] = cookie
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            conn.request(method, path, body=payload, headers=headers)
            response = conn.getresponse()
            raw = response.read()
            set_cookie = response.getheader("Set-Cookie") or ""
            try:
                data = json.loads(raw) if raw else {}
            except ValueError:
                data = {}
            return response.status, data, set_cookie
        finally:
            conn.close()

    def sign_in_with_a_new_passkey(self, port: int, code: str, password: str) -> str:
        """Spend the owner's one-time code on a software passkey, then sign in with both steps."""
        import http.cookiejar

        from scripts.ci import passkey_client

        files = os.path.join(self.tmp, "client")
        os.mkdir(files)
        for name, text in (("code", code), ("password", password)):
            with open(os.path.join(files, name), "w", encoding="utf-8") as f:
                f.write(text)
        common = ["--origin", f"http://localhost:{port}", "--state", os.path.join(files, "passkey.json"),
                  "--password-file", os.path.join(files, "password")]
        jar = os.path.join(files, "jar")
        self.assertEqual(passkey_client.main(["enroll", *common, "--code-file", os.path.join(files, "code")]), 0)
        self.assertEqual(passkey_client.main(["sign-in", *common, "--login", "owner", "--jar", jar]), 0)
        cookies = http.cookiejar.MozillaCookieJar(jar)
        cookies.load(ignore_discard=True, ignore_expires=True)
        return next(f"{c.name}={c.value}" for c in cookies if c.name == "prks_session")

    def test_production_start_sets_up_in_the_browser_and_restarts_ready(self) -> None:
        from backend.domain.identity import bootstrap_tokens

        name = self.migrated()
        root = os.path.join(self.tmp, "library")  # new: the start creates and marks it
        home = os.path.join(self.tmp, "home")
        os.mkdir(home)
        port = _free_port()
        proc = self.serve(name, root, port, home)
        try:
            self.assertEqual(_wait_for(port, "/api/setup", proc), 200)
            self.assertEqual(self.request(port, "GET", "/api/setup")[1], {"state": "unconfigured", "storage": "fixed"})
            self.assertEqual(self.request(port, "GET", "/api/works")[0], 503)
            self.assertTrue(require(root_marker.read_marker(root)).bindable)
            token = bootstrap_tokens.issue_token(self.db(name)).token.reveal()
            self.close(name)
            status, body, set_cookie = self.request(port, "POST", "/api/setup", {
                "token": token, "login": "owner", "password": "production first run passphrase",
                "library_name": "Home Library",
            })
            self.assertEqual(status, 200, body)
            self.assertEqual((body["state"], body["created"]), ("ready", True))
            self.assertNotIn("prks_session=", set_cookie)  # setup signs nobody in
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            cookie = self.sign_in_with_a_new_passkey(port, body["setup_code"], "production first run passphrase")
            self.assertEqual(self.request(port, "GET", "/api/works", cookie=cookie)[0], 200)
        finally:
            self.stop(proc)
        with psycopg.connect(self.harness.fixture_conninfo(name)) as conn:
            self.assertEqual(conn.execute("SELECT testing FROM prks.instance").fetchone(), (False,))

        proc = self.serve(name, root, port, home)
        try:
            self.assertEqual(_wait_for(port, "/readyz", proc), 200)
            self.assertEqual(self.request(port, "GET", "/api/setup")[1], {"state": "ready", "storage": "fixed"})
            again = self.request(port, "POST", "/api/setup", {
                "token": token, "login": "intruder", "password": "another passphrase here",
            })
            self.assertEqual((again[0], again[1].get("error")), (409, "already_ready"))
            self.assertEqual(self.request(port, "GET", "/api/works", cookie=cookie)[0], 200)
            self.assertEqual(self.request(port, "GET", "/api/works")[0], 401)
        finally:
            self.stop(proc)


class SchemaOnStartTests(RootPairingTestCase):
    """web verifies the schema; only a --testing start with an owner connection applies it (#1789)."""

    def empty(self) -> tuple[str, Database]:
        name = self.harness.create_database("mos", empty=True)
        self.addCleanup(self.harness.drop_database, name)
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(name), role="test", pool_min=0))
        self.addCleanup(db.close)
        return name, db

    def applied(self, name: str) -> bool:
        with psycopg.connect(self.harness.owner_conninfo(name)) as conn:
            row = conn.execute("SELECT to_regclass('prks.schema_migrations') IS NOT NULL").fetchone()
        return bool(row and row[0])

    def test_a_start_never_applies_the_schema_without_an_owner_connection(self) -> None:
        name, db = self.empty()
        with contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit) as ctx:
            prks_app.schema_on_start(db, None)
        self.assertEqual(ctx.exception.code, 2)
        self.assertIn("run migrate", err.getvalue())
        self.assertFalse(self.applied(name))

    def test_a_testing_start_applies_the_schema_as_the_owner(self) -> None:
        name, db = self.empty()
        prks_app.schema_on_start(db, self.harness.owner_conninfo(name), testing=True)
        self.assertTrue(self.applied(name))

    def test_a_start_as_the_owner_is_refused(self) -> None:
        name = self.database("mos")
        db = Database(DatabaseConfig(conninfo=self.harness.owner_conninfo(name), role="test", pool_min=0))
        self.addCleanup(db.close)
        with contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit) as ctx:
            prks_app.schema_on_start(db, None)
        self.assertEqual(ctx.exception.code, 2)
        self.assertIn("prks_runtime", err.getvalue())

    def test_a_start_runs_on_exactly_this_codes_schema_only(self) -> None:
        name = self.database("mos")
        db = self.db(name)
        prks_app.schema_on_start(db, None)  # current: passes
        with psycopg.connect(self.harness.owner_conninfo(name), autocommit=True) as conn:
            conn.execute(
                "INSERT INTO prks.schema_migrations (version, name, sha256) "
                "VALUES (999, 'future', repeat('a', 64))"
            )
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
            prks_app.schema_on_start(db, None)
        self.assertEqual(ctx.exception.code, 2)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_for(port: int, path: str, proc: subprocess.Popen[str], timeout: float = 90.0) -> int:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise AssertionError(f"web exited with {proc.returncode}: {proc.stderr.read() if proc.stderr else ''}")
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
            conn.request("GET", path)
            status = conn.getresponse().status
            conn.close()
            if status == 200:
                return status
        except OSError:
            pass
        time.sleep(0.05)
    raise AssertionError(f"{path} never answered 200")
