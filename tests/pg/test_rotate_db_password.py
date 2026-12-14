"""PostgreSQL stores the verifier ``scripts/rotate-db-password`` sends as it is, never as a plain password."""

from __future__ import annotations

import re
import secrets
import unittest
from typing import LiteralString, cast

import psycopg
from psycopg import sql

from tests.pg.harness import get_harness
from tests.test_rotate_db_password import NEW, SCRIPT, run_helper


class StoredVerifierTests(unittest.TestCase):
    def test_postgresql_keeps_the_verifier(self) -> None:
        harness = get_harness()
        name = harness.create_database("rotate", empty=True)
        self.addCleanup(harness.drop_database, name)
        role = f"prks_rotate_{secrets.token_hex(4)}"
        verifier = run_helper("verifier", "4096", stdin=f"{NEW}\n").stdout.strip()
        with psycopg.connect(harness.admin_conninfo(name), autocommit=True) as conn:
            conn.execute(sql.SQL("CREATE ROLE {} LOGIN").format(sql.Identifier(role)))
            try:
                conn.execute(sql.SQL("ALTER ROLE {} PASSWORD {}").format(sql.Identifier(role), sql.Literal(verifier)))
                row = conn.execute("SELECT rolpassword FROM pg_authid WHERE rolname = %s", (role,)).fetchone()
            finally:
                conn.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
        self.assertEqual(row, (verifier,))


    def test_the_comparison_agrees_with_libpq_or_says_unknown(self) -> None:
        harness = get_harness()
        name = harness.create_database("rotate", empty=True)
        self.addCleanup(harness.drop_database, name)
        with psycopg.connect(harness.admin_conninfo(name), autocommit=True) as conn:
            conn.execute("SET scram_iterations = 8192")
            for password, expected in ((NEW, "match"), ("\u2168", "unknown"), ("pässwörd", "unknown")):
                with self.subTest(password=password):
                    # libpq applies SASLprep and the session's scram_iterations, as PostgreSQL does.
                    stored = conn.pgconn.encrypt_password(password.encode(), b"prks", b"scram-sha-256").decode()
                    self.assertTrue(stored.startswith("SCRAM-SHA-256$8192:"))
                    done = run_helper("matches", "password", stdin=f"{stored}\n{password}\n")
                    self.assertEqual(done.stdout.strip(), expected)
            # A prepared password matches only its prepared form; raw bytes would wrongly say mismatch.
            stored = conn.pgconn.encrypt_password("\u2168".encode(), b"prks", b"scram-sha-256").decode()
            self.assertEqual(run_helper("matches", "password", stdin=f"{stored}\nIX\n").stdout.strip(), "match")

    def test_a_verifier_made_with_the_server_iterations_is_stored_as_sent(self) -> None:
        harness = get_harness()
        name = harness.create_database("rotate", empty=True)
        self.addCleanup(harness.drop_database, name)
        role = f"prks_rotate_{secrets.token_hex(4)}"
        with psycopg.connect(harness.admin_conninfo(name), autocommit=True) as conn:
            conn.execute("SET scram_iterations = 8192")
            iterations = conn.execute("SHOW scram_iterations").fetchone()
            assert iterations is not None
            verifier = run_helper("verifier", iterations[0], stdin=f"{NEW}\n").stdout.strip()
            conn.execute(sql.SQL("CREATE ROLE {} LOGIN").format(sql.Identifier(role)))
            try:
                conn.execute(sql.SQL("ALTER ROLE {} PASSWORD {}").format(sql.Identifier(role), sql.Literal(verifier)))
                row = conn.execute("SELECT rolpassword FROM pg_authid WHERE rolname = %s", (role,)).fetchone()
            finally:
                conn.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
        assert row is not None
        self.assertTrue(row[0].startswith("SCRAM-SHA-256$8192:"))
        self.assertEqual(run_helper("matches", "password", stdin=f"{row[0]}\n{NEW}\n").stdout.strip(), "match")

    def test_the_password_change_commits_durably_under_asynchronous_commit(self) -> None:
        text = SCRIPT.read_text(encoding="utf-8")
        match = re.search(r"read -r -d '' durable_commit <<'SQL' \|\| true\n(.*?)\nSQL\n", text, re.S)
        assert match is not None
        durable = cast(LiteralString, match.group(1))
        harness = get_harness()
        name = harness.create_database("rotate", empty=True)
        self.addCleanup(harness.drop_database, name)
        with psycopg.connect(harness.admin_conninfo(name)) as conn:
            for configured, during in (("off", "local"), ("on", "on"), ("remote_apply", "remote_apply")):
                with self.subTest(synchronous_commit=configured):
                    conn.execute(sql.SQL("SET synchronous_commit = {}").format(sql.Literal(configured)))
                    conn.commit()
                    conn.execute(durable)
                    self.assertEqual(conn.execute("SHOW synchronous_commit").fetchone(), (during,))
                    conn.rollback()
            # The guard refuses on the connection itself when nothing raised the setting.
            conn.execute("SET synchronous_commit = off")
            conn.commit()
            with self.assertRaises(psycopg.errors.RaiseException):
                conn.execute(durable[durable.index("DO $$"):])
            conn.rollback()


if __name__ == "__main__":
    unittest.main()
