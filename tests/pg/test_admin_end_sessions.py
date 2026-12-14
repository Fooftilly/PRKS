"""``prks admin end-sessions`` (#1783): the host operator signs browsers out."""

from __future__ import annotations

import io
import json
from unittest import mock

import psycopg

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseUnavailableError
from backend.domain.identity import admin, sessions
from backend.domain.identity.root_pairing import OwnerSpec
from tests.pg.harness import fetch_one
from tests.pg.test_root_pairing import OWNER, RootPairingTestCase


class EndSessionsTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.database(), self.new_root("lib")
        self.bootstrap(self.name, self.root, owner=OwnerSpec("Owner", "Owner", "Library", OWNER.password_hash))

    def open_db(self) -> Database:
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0))
        self.addCleanup(db.close)
        return db

    def live_sessions(self) -> int:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            return fetch_one(conn.execute("SELECT count(*) FROM prks.sessions WHERE revoked_at IS NULL"))[0]  # type: ignore[arg-type]

    def open_session(self) -> None:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            user, lib = fetch_one(conn.execute("SELECT user_id, library_id FROM prks.library_memberships"))  # type: ignore[arg-type]
        self.open_db().command(lambda tx: sessions.create_session(tx, user_id=user, library_id=lib))

    def run_cli(self, *who: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        code = admin.main(
            ["end-sessions", *who, "--root", self.root, "--testing"], environ={}, stdin=io.StringIO(),
            stdout=out, stderr=err, open_database=lambda _env: self.open_db(),
        )
        return code, out.getvalue(), err.getvalue()

    def test_one_account(self) -> None:
        self.open_session()
        self.open_session()
        self.assertEqual(self.run_cli("OWNER"), (admin.EXIT_OK, "Signed out 2 sessions.\n", ""))
        self.assertEqual(self.live_sessions(), 0)
        self.assertEqual(self.run_cli("owner"), (admin.EXIT_OK, "Signed out 0 sessions.\n", ""))

    def test_every_account(self) -> None:
        self.open_session()
        self.assertEqual(self.run_cli("--all"), (admin.EXIT_OK, "Signed out 1 session.\n", ""))
        self.assertEqual(self.live_sessions(), 0)

    def test_an_unknown_login_changes_nothing(self) -> None:
        self.open_session()
        for login in ("nobody", "\x00"):
            with self.subTest(login=login):
                code, out, err = self.run_cli(login)
                self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
                self.assertEqual(err, "end-sessions: No account has that login.\n")
        self.assertEqual(self.live_sessions(), 1)

    def test_a_database_failure_after_the_root_opened_is_one_failure_event(self) -> None:
        self.open_session()
        with mock.patch.object(sessions, "end_sessions", side_effect=DatabaseUnavailableError()), \
                self.assertLogs("prks.security", level="INFO") as logs:
            code, out, err = self.run_cli("owner")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertEqual(err, "end-sessions: The database could not be reached; nothing was changed.\n")
        self.assertEqual([(line["event"], line["outcome"], line["reason"])
                          for line in map(json.loads, (record.getMessage() for record in logs.records))],
                         [("auth.sessions_end", "failure", "unavailable")])
        self.assertEqual(self.live_sessions(), 1)

    def test_a_database_not_paired_with_the_root_is_refused(self) -> None:
        self.open_session()
        other = self.new_root("other")
        out, err = io.StringIO(), io.StringIO()
        code = admin.main(
            ["end-sessions", "--all", "--root", other, "--testing"], environ={}, stdin=io.StringIO(),
            stdout=out, stderr=err, open_database=lambda _env: self.open_db(),
        )
        self.assertEqual(code, admin.EXIT_REFUSED)
        self.assertEqual(self.live_sessions(), 1)
