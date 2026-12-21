"""``prks admin unlock-login`` (§9.3, §11.1; L-ID-1 #626, PR 3/5).

The command changes data, so it runs the start check and bump against the
bound data root first, and refuses a database that is not paired with it.
"""

from __future__ import annotations

import io
import json
import os
import threading
from unittest import mock
from typing import Any, Optional

import psycopg

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseConfigError, DatabaseUnavailableError
from backend.domain.identity import admin, login_limiter
from backend.domain.identity.login_limiter import LoginLimits
from backend.domain.identity.root_pairing import OwnerSpec
from backend.runtime import security_events
from tests.pg.harness import fetch_one
from tests.pg.test_root_pairing import OWNER, RootPairingTestCase

ACCT = "acct:strasse owner"
KEYS = [ACCT, "ip:192.0.2.1", "dev:" + "ab" * 32, "acct:someone else"]


class UnlockLoginTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.paired("lib")
        self.count_attempts(self.name)

    def paired(self, label: str) -> tuple[str, str]:
        name, root = self.database(), self.new_root(label)
        owner = OwnerSpec("Straße Owner", "Owner", "Library", OWNER.password_hash)
        self.bootstrap(name, root, owner=owner)
        return name, root

    def count_attempts(self, name: str) -> None:
        for _ in range(6):
            login_limiter.count_attempt(self.db(name), KEYS, LoginLimits())

    def attempts(self, name: str) -> dict[str, int]:
        with psycopg.connect(self.harness.conninfo(name)) as conn:
            return dict(conn.execute("SELECT key, attempts FROM prks.login_attempts").fetchall())

    def generation(self, name: str) -> int:
        with psycopg.connect(self.harness.conninfo(name)) as conn:
            return int(fetch_one(conn.execute("SELECT start_generation FROM prks.instance"))[0])

    def open_db(self, name: str) -> Database:
        return Database(DatabaseConfig(conninfo=self.harness.conninfo(name), role="test", pool_min=0))

    def run_cli(self, *argv: str, name: Optional[str] = None, root: Optional[str] = None,
                open_database: Any = None, environ: Optional[dict[str, str]] = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        target = name or self.name
        code = admin.main(
            ["unlock-login", *argv, "--root", root or self.root, "--testing"],
            environ=environ or {},
            stdout=out,
            stderr=err,
            open_database=open_database or (lambda _env: self.open_db(target)),
        )
        return code, out.getvalue(), err.getvalue()

    # -- a paired root ------------------------------------------------------

    def test_clears_only_the_account_row_after_the_start_check_and_bump(self) -> None:
        before = self.generation(self.name)
        code, out, err = self.run_cli("  STRASSE   owner ")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertIn("Cleared", out)
        self.assertEqual(set(self.attempts(self.name)), set(KEYS) - {ACCT})
        self.assertEqual(self.generation(self.name), before + 1)  # a data-changing start bumps
        self.assertEqual(self.marker(self.root).start_state.generation, before + 1)

    def test_a_second_unlock_has_nothing_to_clear(self) -> None:
        self.run_cli("Straße Owner")
        code, out, _err = self.run_cli("Straße Owner")
        self.assertEqual(code, admin.EXIT_OK)
        self.assertIn("nothing to clear", out)

    def test_an_unknown_login_is_refused_and_changes_nothing(self) -> None:
        for login in ("someone else", "", "\udcff"):
            with self.subTest(login=login):
                code, out, err = self.run_cli(login)
                self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
                self.assertEqual(err, "unlock-login: No account has that login.\n")
        self.assertEqual(len(self.attempts(self.name)), 4)

    # -- a root that is not this database's --------------------------------

    def assert_refused_unchanged(self, code: int, err: str, name: str) -> None:
        self.assertEqual(code, admin.EXIT_REFUSED, err)
        self.assertTrue(err.startswith("unlock-login: "), err)
        self.assertNotIn(self.tmp, err)  # no path, connection string or secret
        self.assertNotIn("postgres", err.lower())
        self.assertEqual(self.attempts(name)[ACCT], 6)

    def test_refusals_release_the_root_lease_and_start_key(self) -> None:
        _other_name, other_root = self.paired("other")
        for _ in range(3):
            code, _out, err = self.run_cli("Straße Owner", root=other_root)
            self.assert_refused_unchanged(code, err, self.name)
        # Nothing is left held: the paired run, and an exclusive start, both go through.
        code, _out, err = self.run_cli("Straße Owner")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.start(self.name, self.root)

    def test_a_root_paired_with_another_database_is_refused(self) -> None:
        _other_name, other_root = self.paired("other")
        before = self.marker_bytes(other_root)
        code, _out, err = self.run_cli("Straße Owner", root=other_root)
        self.assert_refused_unchanged(code, err, self.name)
        self.assertEqual(self.marker_bytes(other_root), before)

    def test_the_unlock_is_recorded_in_this_root_only_with_its_account(self) -> None:
        _other_name, other_root = self.paired("other")
        security_events.detach()
        self.addCleanup(security_events.detach)
        for root in (self.root, other_root):
            os.remove(os.path.join(root, security_events.FILE_NAME))
        code, _out, err = self.run_cli("Straße Owner", root=other_root)
        self.assert_refused_unchanged(code, err, self.name)
        self.assertFalse(os.path.lexists(os.path.join(other_root, security_events.FILE_NAME)))
        code, _out, err = self.run_cli("Straße Owner")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        with open(os.path.join(self.root, security_events.FILE_NAME), encoding="utf-8") as handle:
            lines = [json.loads(line) for line in handle]
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            owner_id = str(fetch_one(conn.execute("SELECT id FROM prks.users"))[0])
        self.assertEqual([(line["event"], line["reason"], line["target"]) for line in lines],
                         [("auth.login_unlock", "cleared", owner_id)])
        self.assertNotIn("Owner", json.dumps(lines))

    def test_a_partial_setting_is_checked_against_the_stored_log_policy(self) -> None:
        log = os.path.join(self.root, security_events.FILE_NAME)
        policy = log + ".policy"
        with open(policy, "w", encoding="utf-8") as handle:
            json.dump({"retention_days": 1, "max_bytes": 2 << 20}, handle)
        os.chmod(policy, 0o600)
        os.remove(log)
        days, budget = security_events.ENV_RETENTION_DAYS, security_events.ENV_MAX_BYTES
        cases = (({budget: str(2 << 20)}, True), ({days: "1"}, True), ({budget: str(4 << 20)}, False))
        for environ, attached in cases:
            with self.subTest(environ=environ):
                security_events.detach()
                self.addCleanup(security_events.detach)
                written = len(open(log, encoding="utf-8").readlines()) if os.path.exists(log) else 0
                with self.assertNoLogs("prks.security_events", level="CRITICAL") if attached else \
                        self.assertLogs("prks.security_events", level="CRITICAL"):
                    code, _out, err = self.run_cli("Straße Owner", environ=environ)
                self.assertEqual((code, err), (admin.EXIT_OK, ""))
                now = len(open(log, encoding="utf-8").readlines()) if os.path.exists(log) else 0
                self.assertEqual(now, written + (1 if attached else 0))

    def test_the_event_is_recorded_before_the_root_lease_is_released(self) -> None:
        order: list[str] = []
        acquire = admin.acquire_shared_root_lease

        def acquire_noting_release(*args: Any, **kwargs: Any) -> Any:
            lease = acquire(*args, **kwargs)
            release = lease.release
            lease.release = lambda: (order.append("release"), release())[1]
            return lease

        record = security_events.record
        with mock.patch.object(admin, "acquire_shared_root_lease", acquire_noting_release), \
                mock.patch.object(security_events, "record",
                                  lambda *a, **k: (order.append("record"), record(*a, **k))):
            code, _out, err = self.run_cli("Straße Owner")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertEqual(order, ["record", "release"])

    def test_a_stale_copy_of_the_database_is_refused(self) -> None:
        stale = self.copy_of(self.name)  # taken before the next start
        self.start(self.name, self.root)  # the real database moves the root on
        code, _out, err = self.run_cli("Straße Owner", name=stale)
        self.assert_refused_unchanged(code, err, stale)

    def test_a_relocated_root_keeps_its_pairing_and_the_command_starts(self) -> None:
        moved = self.relocated(self.root)
        before = self.generation(self.name)
        code, _out, err = self.run_cli("Straße Owner", root=moved)
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertNotIn(ACCT, self.attempts(self.name))
        self.assert_paired(self.name, moved, before + 1)

    def test_an_unbound_or_missing_root_is_refused(self) -> None:
        for root in (self.tmp + "/no-such-root", self.tmp):
            with self.subTest(root=root):
                code, _out, err = self.run_cli("Straße Owner", root=root)
                self.assert_refused_unchanged(code, err, self.name)
                self.assertIn("is not bound", err)

    def test_a_testing_mismatch_is_refused(self) -> None:
        out, err = io.StringIO(), io.StringIO()
        code = admin.main(
            ["unlock-login", "Straße Owner", "--root", self.root],  # no --testing
            environ={}, stdout=out, stderr=err, open_database=lambda _env: self.open_db(self.name),
        )
        self.assert_refused_unchanged(code, err.getvalue(), self.name)

    def test_setup_not_complete_is_refused(self) -> None:
        name, root = self.database(), self.new_root("pending")
        with psycopg.connect(self.harness.conninfo(name)) as conn:
            conn.execute(
                "INSERT INTO prks.login_attempts (key, attempts, window_start) VALUES (%s, 6, now())",
                (ACCT,),
            )
        code, _out, err = self.run_cli("Straße Owner", name=name, root=root)
        self.assert_refused_unchanged(code, err, name)

    # -- failures -----------------------------------------------------------

    def test_database_failures_are_refusals(self) -> None:
        class Broken(Database):
            def command(self, *_args: Any, **_kwargs: Any) -> Any:
                raise DatabaseUnavailableError()

        broken = Broken(self.open_db(self.name).config)
        self.addCleanup(broken.close)
        with self.assertLogs("prks.security", level="INFO") as logs:
            code, _out, err = self.run_cli("Straße Owner", open_database=lambda _env: broken)
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertEqual(err, "unlock-login: The database could not be reached; nothing was changed.\n")
        self.assertEqual([(line["event"], line["outcome"], line["reason"])
                          for line in map(json.loads, (record.getMessage() for record in logs.records))],
                         [("auth.login_unlock", "failure", "unavailable")])
        self.assertEqual(self.attempts(self.name)[ACCT], 6)

        def unconfigured(_env: Any) -> Database:
            raise DatabaseConfigError("database_url_missing", "PRKS_DATABASE_URL is not set.")

        code, _out, err = self.run_cli("x", open_database=unconfigured)
        self.assertEqual((code, err), (admin.EXIT_USAGE, "unlock-login: PRKS_DATABASE_URL is not set.\n"))

    def test_a_privilege_refusal_in_an_operator_command_is_one_control_refusal(self) -> None:
        from backend.db.errors import map_database_error
        from backend.runtime.security_events import Event

        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            library = str(fetch_one(conn.execute("SELECT id FROM prks.libraries"))[0])

        def privilege() -> Exception:
            cause = psycopg.errors.InsufficientPrivilege()
            try:
                raise map_database_error(cause) from cause
            except Exception as exc:  # the cause chain is what the check walks
                return exc

        commands = [
            (["unlock-login", "Straße Owner"], "backend.domain.identity.login_limiter.unlock_account", None),
            (["end-sessions", "Straße Owner"], "backend.domain.identity.sessions.end_sessions", None),
            (["reset-password", "Straße Owner"], "backend.domain.identity.members.operator_issue_code", None),
            (["rebuild-derived"], "backend.domain.search.rebuild.library_ids", None),
            (["check-consistency"], "backend.domain.search.rebuild.library_ids", None),
        ]
        for given, named in ((library, library), ("SampleLibrary", None)):  # operator text is not an id
            commands += [
                (["set-role", "Straße Owner", "--library", given, "--role", "editor"],
                 "backend.domain.identity.members.operator_set_role", named),
                (["rebuild-derived", "--library", given], "backend.domain.search.rebuild.library_ids", named),
                (["check-consistency", "--library", given], "backend.domain.search.rebuild.library_ids", named),
            ]
        for argv, target, named in commands:
            for failure, control in ((privilege, 1), (DatabaseUnavailableError, 0)):
                with self.subTest(argv=argv, control=control):
                    with mock.patch(target, side_effect=failure()), \
                            mock.patch.object(security_events, "record", wraps=security_events.record) as record:
                        code = admin.main([*argv, "--root", self.root, "--testing"], environ={},
                                          stdout=io.StringIO(), stderr=io.StringIO(),
                                          open_database=lambda _env: self.open_db(self.name))
                    self.assertEqual(code, admin.EXIT_REFUSED)
                    controls = [call for call in record.call_args_list if call.args[0] == Event.CONTROL_REFUSED]
                    self.assertEqual(len(controls), control, record.call_args_list)
                    for call in controls:
                        self.assertEqual(call.kwargs["reason"], "database_privilege")
                        self.assertIsNone(call.kwargs["actor"])
                        self.assertEqual(call.kwargs["library"], named)

    def test_a_start_postgresql_refuses_for_privilege_is_one_control_refusal(self) -> None:
        from backend.runtime.security_events import Event

        with psycopg.connect(self.harness.fixture_conninfo(self.name), autocommit=True) as conn:
            conn.execute("REVOKE UPDATE ON prks.instance FROM prks_runtime")
        before = self.generation(self.name)
        with mock.patch.object(security_events, "record", wraps=security_events.record) as record:
            code, _out, err = self.run_cli("Straße Owner")
        self.assertEqual(code, admin.EXIT_REFUSED, err)
        self.assertIn("Cannot record the start generation", err)
        self.assertEqual([(call.args[0], call.kwargs) for call in record.call_args_list],
                         [(Event.CONTROL_REFUSED, {"reason": "database_privilege", "actor": None, "library": None})])
        self.assertEqual(self.generation(self.name), before)
        self.assertEqual(self.attempts(self.name)[ACCT], 6)

    def test_usage_errors(self) -> None:
        for argv in (["unlock-login"], ["unlock-login", "Straße Owner"]):  # login, then --root missing
            with self.subTest(argv=argv):
                code = admin.main(argv, environ={}, stdout=io.StringIO(), stderr=io.StringIO(),
                                  open_database=lambda _env: self.open_db(self.name))
                self.assertEqual(code, admin.EXIT_USAGE)

    def test_unlock_during_a_guessing_campaign_never_fails(self) -> None:
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test",
                                     pool_min=0, pool_max=8))
        self.addCleanup(db.close)
        stop = threading.Event()
        errors: list[BaseException] = []

        def guess() -> None:
            while not stop.is_set():
                try:
                    login_limiter.count_attempt(db, [ACCT], LoginLimits())
                except BaseException as exc:  # noqa: BLE001 - recorded for the assertion
                    errors.append(exc)

        threads = [threading.Thread(target=guess) for _ in range(4)]
        for thread in threads:
            thread.start()
        try:
            codes = [self.run_cli("Straße Owner")[0] for _ in range(5)]
        finally:
            stop.set()
            for thread in threads:
                thread.join(30)
        self.assertEqual(errors, [])
        self.assertEqual(set(codes), {admin.EXIT_OK})
