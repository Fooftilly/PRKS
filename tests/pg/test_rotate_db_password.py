"""PostgreSQL stores the verifier ``scripts/rotate-db-password`` sends as it is, never as a plain password."""

from __future__ import annotations

import secrets
import unittest

import psycopg
from psycopg import sql

from tests.pg.harness import get_harness
from tests.test_rotate_db_password import NEW, run_helper


class StoredVerifierTests(unittest.TestCase):
    def test_postgresql_keeps_the_verifier(self) -> None:
        harness = get_harness()
        name = harness.create_database("rotate", empty=True)
        self.addCleanup(harness.drop_database, name)
        role = f"prks_rotate_{secrets.token_hex(4)}"
        verifier = run_helper("verifier", stdin=f"{NEW}\n").stdout.strip()
        with psycopg.connect(harness.admin_conninfo(name), autocommit=True) as conn:
            conn.execute(sql.SQL("CREATE ROLE {} LOGIN").format(sql.Identifier(role)))
            try:
                conn.execute(sql.SQL("ALTER ROLE {} PASSWORD {}").format(sql.Identifier(role), sql.Literal(verifier)))
                row = conn.execute("SELECT rolpassword FROM pg_authid WHERE rolname = %s", (role,)).fetchone()
            finally:
                conn.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
        self.assertEqual(row, (verifier,))


if __name__ == "__main__":
    unittest.main()
