"""``prks admin reset-password`` (#1781): operator recovery of a forgotten password."""

from __future__ import annotations

import io
import json
import os
from typing import Optional
from unittest import mock

import psycopg

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseUnavailableError
from backend.domain.identity import admin, credentials, passwords, sessions
from backend.domain.identity.root_pairing import OwnerSpec
from tests.pg.harness import fetch_one
from tests.pg.test_root_pairing import OWNER, RootPairingTestCase

NEW = "the operator chose this long passphrase"


class ResetPasswordTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.database(), self.new_root("lib")
        self.bootstrap(self.name, self.root, owner=OwnerSpec("Owner", "Owner", "Library", OWNER.password_hash))

    def open_db(self) -> Database:
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0))
        self.addCleanup(db.close)
        return db

    def sql(self, query: str) -> tuple:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            return fetch_one(conn.execute(query))  # type: ignore[arg-type]

    def secret_file(self, text: str) -> str:
        path = os.path.join(self.tmp, "secret")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text + "\n")
        os.chmod(path, 0o600)
        return path

    def run_cli(self, login: str, *, file_text: Optional[str] = NEW,
                prompts: Optional[list[str]] = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        argv = ["reset-password", login, "--root", self.root, "--testing"]
        if file_text is not None:
            argv += ["--password-file", self.secret_file(file_text)]
        answers = list(prompts or [])
        code = admin.main(
            argv, environ={}, stdin=io.StringIO(), stdout=out, stderr=err,
            prompt=(lambda _label: answers.pop(0)) if prompts is not None else None,
            open_database=lambda _env: self.open_db(),
        )
        return code, out.getvalue(), err.getvalue()

    def open_session(self) -> None:
        db = self.open_db()
        user, lib = self.sql("SELECT user_id, library_id FROM prks.library_memberships")
        db.command(lambda tx: sessions.create_session(tx, user_id=user, library_id=lib))

    def test_sets_the_password_and_ends_every_session(self) -> None:
        self.open_session()
        self.open_session()
        code, out, err = self.run_cli("owner")
        self.assertEqual((code, err), (admin.EXIT_OK, ""))
        self.assertIn("signed out 2 sessions", out)
        self.assertNotIn(NEW, out)
        stored = self.sql("SELECT password_hash FROM prks.users")[0]
        self.assertTrue(passwords.verify_password(stored, NEW))
        self.assertEqual(self.sql("SELECT count(*) FROM prks.sessions WHERE revoked_at IS NULL")[0], 0)

    def test_a_prompted_password_is_asked_twice(self) -> None:
        code, _out, err = self.run_cli("owner", file_text=None, prompts=[NEW, NEW + "x"])
        self.assertEqual((code, err.strip()), (admin.EXIT_REFUSED, "reset-password: The two passwords differ."))
        code, _out, _err = self.run_cli("owner", file_text=None, prompts=[NEW, NEW])
        self.assertEqual(code, admin.EXIT_OK)

    def test_a_database_failure_after_the_root_opened_is_one_failure_event(self) -> None:
        with mock.patch.object(credentials, "_reset_password", side_effect=DatabaseUnavailableError()), \
                self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("owner")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertIn("could not be reached", err)
        self.assertEqual([(line["event"], line["outcome"], line["reason"])
                          for line in map(json.loads, (record.getMessage() for record in logs.records))],
                         [("auth.password_reset", "failure", "unavailable")])

    def test_refusals_change_nothing(self) -> None:
        before = self.sql("SELECT password_hash FROM prks.users")[0]
        cases = {
            "short": "at least 15 characters",
            "123456789qwerty": "breached passwords",
            "Owner Library 2026": "too close to the login",
        }
        for candidate, message in cases.items():
            with self.subTest(candidate=candidate):
                code, out, err = self.run_cli("owner", file_text=candidate)
                self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
                self.assertIn(message, err)
                self.assertNotIn(candidate, err)
        code, _out, err = self.run_cli("nobody")
        self.assertEqual((code, err), (admin.EXIT_REFUSED, "reset-password: No enabled account has that login.\n"))
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("UPDATE prks.users SET disabled_at = now()")
        code, _out, _err = self.run_cli("owner")
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertEqual(self.sql("SELECT password_hash FROM prks.users")[0], before)
