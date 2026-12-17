"""``prks admin reset-password`` (#1781, #1791): a one-time code for a forgotten password."""

from __future__ import annotations

import io
import json
import re
from typing import Any
from unittest import mock

import psycopg

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseUnavailableError
from backend.domain.identity import admin, members, passwords, sessions, setup_codes
from backend.domain.identity.root_pairing import OwnerSpec
from tests.pg.harness import fetch_one
from tests.pg.test_root_pairing import OWNER, RootPairingTestCase
from tests.software_authenticator import SoftwareAuthenticator

NEW = "the holder chose this long passphrase"


class ResetPasswordTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.database(), self.new_root("lib")
        self.bootstrap(self.name, self.root, owner=OwnerSpec("Owner", "Owner", "Library", OWNER.password_hash))
        # The owner registered a passkey with their setup code; a reset keeps it.
        self.authenticator = SoftwareAuthenticator("https://prks.test")
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            conn.execute("INSERT INTO prks.passkeys (user_id, credential_id, public_key, name)"
                         " SELECT id, %s, %s, 'Laptop' FROM prks.users",
                         (self.authenticator.credential_id, self.authenticator.cose_key))

    def open_db(self) -> Database:
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0))
        self.addCleanup(db.close)
        return db

    def sql(self, query: str) -> tuple:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            return fetch_one(conn.execute(query))  # type: ignore[arg-type]

    def events(self, logs: Any) -> list[dict[str, Any]]:
        return [json.loads(record.getMessage()) for record in logs.records]

    def run_cli(self, login: str, command: str = "reset-password") -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        code = admin.main(
            [command, login, "--root", self.root, "--testing"], environ={}, stdin=io.StringIO(),
            stdout=out, stderr=err, open_database=lambda _env: self.open_db(),
        )
        return code, out.getvalue(), err.getvalue()

    def open_session(self) -> None:
        db = self.open_db()
        user, lib = self.sql("SELECT user_id, library_id FROM prks.library_memberships")
        db.command(lambda tx: sessions.create_session(tx, user_id=user, library_id=lib))

    def printed_code(self, out: str) -> str:
        match = re.search(r"^One-time code: (\S+)$", out, re.M)
        assert match is not None, out
        return match.group(1)

    def limiter_keys(self) -> list[str]:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            return [row[0] for row in conn.execute("SELECT key FROM prks.login_attempts ORDER BY key").fetchall()]

    def test_prints_a_code_that_changes_nothing_until_its_holder_spends_it(self) -> None:
        self.open_session()
        before = self.sql("SELECT password_hash FROM prks.users")[0]
        user_id = self.sql("SELECT id FROM prks.users")[0]
        seeded = sorted(["acct:owner", f"reauth:{user_id}", "ip:192.0.2.0/24"])
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            for key in seeded:
                conn.execute("INSERT INTO prks.login_attempts (key, attempts, window_start) VALUES (%s, 5, now())",
                             (key,))
        with self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("owner")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        printed = self.printed_code(out)
        (event,) = self.events(logs)
        self.assertEqual({k: v for k, v in event.items() if k != "time"},
                         {"event": "account.setup_code", "outcome": "success", "process": "admin",
                          "reason": "operator", "target": user_id})
        self.assertNotIn(printed, logs.records[0].getMessage())
        self.assertIn("Set up with a code", out)
        self.assertEqual(self.sql("SELECT password_hash FROM prks.users")[0], before)
        self.assertEqual(self.sql("SELECT count(*) FROM prks.sessions WHERE revoked_at IS NULL")[0], 1)
        self.assertEqual(self.limiter_keys(), seeded)

        result = setup_codes.set_password(self.open_db(), printed, NEW)
        self.assertEqual(result.outcome, setup_codes.SetOutcome.SET)
        # The spend clears this account's sign-in and reauthentication counts, not another client's.
        self.assertEqual(self.limiter_keys(), ["ip:192.0.2.0/24"])
        self.assertTrue(passwords.verify_password(self.sql("SELECT password_hash FROM prks.users")[0], NEW))
        self.assertEqual(self.sql("SELECT count(*) FROM prks.sessions WHERE revoked_at IS NULL")[0], 0)
        self.assertEqual(setup_codes.set_password(self.open_db(), printed, NEW + " again").outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def test_the_code_spends_only_a_password_the_policy_accepts_for_this_account(self) -> None:
        self.open_session()
        before = self.sql("SELECT password_hash FROM prks.users")[0]
        printed = self.printed_code(self.run_cli("owner")[1])
        db = self.open_db()
        cases = {"short": "password_too_short", "123456789qwerty": "password_common",
                 "Owner Owner Owner 1": "password_context", "library-library-library!": "password_context"}
        for candidate, reason in cases.items():
            with self.subTest(reason=reason, candidate=candidate):
                result = setup_codes.set_password(db, printed, candidate)
                self.assertEqual((result.outcome, result.refusal), (setup_codes.SetOutcome.PASSWORD_REFUSED, reason))
                self.assertEqual(self.sql("SELECT password_hash FROM prks.users")[0], before)
                self.assertEqual(self.sql("SELECT count(*) FROM prks.sessions WHERE revoked_at IS NULL")[0], 1)
        self.assertEqual(setup_codes.set_password(db, printed, NEW).outcome, setup_codes.SetOutcome.SET)
        self.assertTrue(passwords.verify_password(self.sql("SELECT password_hash FROM prks.users")[0], NEW))

    def test_a_new_code_replaces_the_earlier_one(self) -> None:
        first = self.printed_code(self.run_cli("owner")[1])
        second = self.printed_code(self.run_cli("owner")[1])
        self.assertNotEqual(first, second)
        self.assertEqual(setup_codes.set_password(self.open_db(), first, NEW).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)
        self.assertEqual(self.sql("SELECT count(*) FROM prks.account_setup_codes")[0], 1)

    def test_a_database_failure_after_the_root_opened_is_one_refusal(self) -> None:
        with self.assertLogs("prks.security", level="INFO") as logs, \
                mock.patch.object(members, "enter_instance_scope", side_effect=DatabaseUnavailableError()):
            code, out, err = self.run_cli("owner")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertIn("could not be reached", err)
        events = [json.loads(record.getMessage()) for record in logs.records]
        self.assertEqual([(e["event"], e["outcome"], e.get("reason"), e.get("target")) for e in events],
                         [("account.setup_code", "failure", "unavailable", None)])

    def test_a_code_spent_on_the_current_password_still_ends_access(self) -> None:
        db = self.open_db()
        setup_codes.set_password(db, self.printed_code(self.run_cli("owner")[1]), NEW)
        printed = self.printed_code(self.run_cli("owner")[1])
        self.assertEqual(setup_codes.set_password(db, printed, NEW).outcome, setup_codes.SetOutcome.SET)
        self.assertEqual(setup_codes.set_password(db, printed, NEW).outcome, setup_codes.SetOutcome.CODE_INVALID)
        self.assertTrue(passwords.verify_password(self.sql("SELECT password_hash FROM prks.users")[0], NEW))
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("UPDATE prks.users SET password_hash = 'not an argon2 hash'")
        printed = self.printed_code(self.run_cli("owner")[1])
        self.assertEqual(setup_codes.set_password(db, printed, NEW).outcome, setup_codes.SetOutcome.SET)
        self.assertTrue(passwords.verify_password(self.sql("SELECT password_hash FROM prks.users")[0], NEW))

    def test_an_unknown_or_disabled_account_gets_no_code(self) -> None:
        with self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("nobody")
        self.assertEqual((code, out, err), (admin.EXIT_REFUSED, "", "reset-password: No account has that login.\n"))
        (event,) = self.events(logs)
        self.assertEqual({k: v for k, v in event.items() if k != "time"},
                         {"event": "account.setup_code", "outcome": "refused", "process": "admin",
                          "reason": "not_found"})
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("UPDATE prks.users SET disabled_at = now()")
        with self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("owner")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertIn("disabled", err)
        self.assertEqual(self.sql("SELECT count(*) FROM prks.account_setup_codes")[0], 0)
        self.assertIn(("account.setup_code", "refused", "account_disabled"),
                      [(line["event"], line["outcome"], line["reason"])
                       for line in map(json.loads, (record.getMessage() for record in logs.records))])

    def test_reset_passkeys_forgets_them_signs_out_and_prints_a_code(self) -> None:
        self.open_session()
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            conn.execute("INSERT INTO prks.recovery_codes (user_id, code_sha256, set_id)"
                         " SELECT id, %s, gen_random_uuid() FROM prks.users",
                         (b"r" * 32,))
        user_id = self.sql("SELECT id FROM prks.users")[0]
        with self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("owner", "reset-passkeys")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        printed = self.printed_code(out)
        self.assertIn("register a new passkey", out)
        self.assertEqual(self.sql("SELECT (SELECT count(*) FROM prks.passkeys), (SELECT count(*) FROM"
                                  " prks.recovery_codes), (SELECT count(*) FROM prks.sessions WHERE revoked_at IS NULL)"),
                         (0, 0, 0))
        (event,) = self.events(logs)
        self.assertEqual({k: v for k, v in event.items() if k != "time"},
                         {"event": "account.setup_code", "outcome": "success", "process": "admin",
                          "reason": "passkeys_reset", "target": user_id})
        self.assertNotIn(printed, logs.output[0])
        refused = setup_codes.set_password(self.open_db(), printed, NEW)
        self.assertIs(refused.outcome, setup_codes.SetOutcome.PASSKEY_REQUIRED)
        for login, text in (("nobody", "No account has that login.\n"),):
            with self.subTest(login=login):
                self.assertEqual(self.run_cli(login, "reset-passkeys")[2], f"reset-passkeys: {text}")

    def test_reset_passkeys_that_keeps_meeting_new_sessions_changes_nothing(self) -> None:
        self.open_session()
        before = self.sql("SELECT (SELECT count(*) FROM prks.passkeys), (SELECT count(*) FROM prks.sessions"
                          " WHERE revoked_at IS NULL), (SELECT count(*) FROM prks.account_setup_codes)")
        # Every attempt finds a session it did not lock, as a sign-in committed in between would add.
        outgrown = "SELECT id FROM prks.sessions WHERE user_id = %s UNION ALL SELECT gen_random_uuid()"
        with mock.patch.object(members, "_LIVE_SESSIONS_SQL", outgrown), \
                self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("owner", "reset-passkeys")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertEqual(err, "reset-passkeys: The account signed in again while it was being reset;"
                              " nothing was changed. Run the command again.\n")
        self.assertEqual([(e["event"], e["outcome"], e["reason"]) for e in self.events(logs)],
                         [("account.setup_code", "refused", "membership_changed")])
        self.assertEqual(self.sql("SELECT (SELECT count(*) FROM prks.passkeys), (SELECT count(*) FROM prks.sessions"
                                  " WHERE revoked_at IS NULL), (SELECT count(*) FROM prks.account_setup_codes)"),
                         before)

