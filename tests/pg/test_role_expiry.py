"""The start reads the password expiry (VALID UNTIL) of the role it signed in as (#1789)."""

from __future__ import annotations

import unittest
from datetime import datetime, timezone

import psycopg
from psycopg import sql

from backend.db.migrate import migrate, verify_schema
from backend.runtime.credential_expiry import role_notice
from tests.pg.harness import get_harness


class RoleExpiryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.harness = get_harness()
        self.name = self.harness.create_database("expiry")
        self.addCleanup(self.harness.drop_database, self.name)
        self.addCleanup(self.set_valid_until, self.harness.runtime, "infinity")
        self.addCleanup(self.set_valid_until, self.harness.owner, "infinity")

    def set_valid_until(self, role: str, value: str) -> None:
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            conn.execute(sql.SQL("ALTER ROLE {} VALID UNTIL {}").format(sql.Identifier(role), sql.Literal(value)))

    def test_the_runtime_start_reads_the_expiry_of_its_own_role(self) -> None:
        self.set_valid_until(self.harness.runtime, "2031-05-06 07:08:09+00")
        expiry = verify_schema(self.harness.conninfo(self.name))
        self.assertEqual(expiry.role, self.harness.runtime)
        self.assertEqual(expiry.valid_until, datetime(2031, 5, 6, 7, 8, 9, tzinfo=timezone.utc))
        self.assertLess(abs((expiry.now - datetime.now(timezone.utc)).total_seconds()), 60)
        self.assertFalse(role_notice(expiry).warning)

    def test_the_migration_reads_the_expiry_of_the_owner_role(self) -> None:
        self.set_valid_until(self.harness.owner, "2031-01-01 00:00:00+00")
        result = migrate(self.harness.owner_conninfo(self.name))
        assert result.credential is not None
        self.assertEqual(result.credential.role, self.harness.owner)
        self.assertEqual(result.credential.valid_until, datetime(2031, 1, 1, tzinfo=timezone.utc))

    def test_infinity_reads_as_no_expiry(self) -> None:
        self.set_valid_until(self.harness.runtime, "infinity")
        expiry = verify_schema(self.harness.conninfo(self.name))
        self.assertIsNone(expiry.valid_until)
        self.assertIn("has no expiry", role_notice(expiry).text)

    def test_a_role_close_to_its_expiry_gets_a_warning(self) -> None:
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            soon = conn.execute("SELECT (now() + interval '10 days')::text").fetchone()
        assert soon is not None
        self.set_valid_until(self.harness.runtime, soon[0])
        notice = role_notice(verify_schema(self.harness.conninfo(self.name)))
        self.assertTrue(notice.warning)
        self.assertIn("in 10 days", notice.text)


if __name__ == "__main__":
    unittest.main()
