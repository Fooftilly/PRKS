"""The start reads the password expiry (VALID UNTIL) of its role and of the database owner (#1789)."""

from __future__ import annotations

import unittest
from datetime import datetime, timezone

import psycopg
from psycopg import sql

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.migrate import migrate, verify_schema
from backend.db.role_expiry import RoleExpiry, read_role_expiries
from backend.runtime.credential_expiry import Certificates, CredentialWatch, role_notice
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

    def runtime_expiry(self, conninfo: str) -> RoleExpiry:
        own, _owner = verify_schema(conninfo)
        self.assertTrue(own.signed_in)
        return own

    def test_the_runtime_start_reads_the_expiry_of_its_own_role(self) -> None:
        self.set_valid_until(self.harness.runtime, "2031-05-06 07:08:09+00")
        expiry = self.runtime_expiry(self.harness.conninfo(self.name))
        self.assertEqual(expiry.role, self.harness.runtime)
        self.assertEqual(expiry.valid_until, "2031-05-06 07:08 UTC")
        assert expiry.seconds_left is not None
        expected = (datetime(2031, 5, 6, 7, 8, 9, tzinfo=timezone.utc) - datetime.now(timezone.utc)).total_seconds()
        self.assertLess(abs(expiry.seconds_left - expected), 60)
        self.assertFalse(role_notice(expiry).warning)

    def test_the_migration_reads_the_expiry_of_the_owner_role(self) -> None:
        self.set_valid_until(self.harness.owner, "2031-01-01 00:00:00+00")
        result = migrate(self.harness.owner_conninfo(self.name))
        (own,) = result.credentials  # the owner signed in: one role
        self.assertEqual((own.role, own.signed_in, own.owns_database), (self.harness.owner, True, True))
        self.assertEqual(own.valid_until, "2031-01-01 00:00 UTC")

    def test_a_runtime_session_reads_the_expiry_of_the_migration_owner_between_deployments(self) -> None:
        self.set_valid_until(self.harness.runtime, "2031-05-06 07:08:09+00")
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            soon = conn.execute("SELECT (now() + interval '12 days')::text").fetchone()
        assert soon is not None
        self.set_valid_until(self.harness.owner, soon[0])
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name)))
        self.addCleanup(db.close)
        own, owner = db.query(read_role_expiries)
        self.assertEqual((own.role, own.signed_in, own.owns_database), (self.harness.runtime, True, False))
        self.assertEqual((owner.role, owner.signed_in, owner.owns_database), (self.harness.owner, False, True))
        notice = role_notice(owner)
        self.assertTrue(notice.warning)
        self.assertIn("The password of the login role that owns the PRKS database expires on", notice.text)
        self.assertIn("in 12 days", notice.text)
        self.assertNotIn(self.harness.owner, notice.text)
        self.assertNotIn(self.harness.runtime, role_notice(own).text)
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            conn.execute(sql.SQL("ALTER ROLE {} NOLOGIN").format(sql.Identifier(self.harness.owner)))
        self.addCleanup(self.set_login, self.harness.owner)
        self.assertEqual([e.role for e in db.query(read_role_expiries)], [self.harness.runtime])

    def test_a_past_owner_deadline_reads_as_expired_until_the_role_is_renewed(self) -> None:
        self.set_valid_until(self.harness.runtime, "infinity")
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            past = conn.execute("SELECT (now() - interval '45 days')::text").fetchone()
        assert past is not None
        self.set_valid_until(self.harness.owner, past[0])
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name)))
        self.addCleanup(db.close)
        watch = CredentialWatch(lambda: db.query(read_role_expiries), Certificates())
        with self.assertLogs("prks.credentials", "INFO") as logged:
            watch.report()
        self.assertIn("The password of the login role that owns the PRKS database expired on", "\n".join(logged.output))
        self.assertIn("Renew it now", "\n".join(logged.output))
        self.assertNotIn("in 0 days", "\n".join(logged.output))
        self.set_valid_until(self.harness.owner, "2031-01-01 00:00:00+00")
        self.assertEqual(watch.check(), [])

    def set_login(self, role: str) -> None:
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            conn.execute(sql.SQL("ALTER ROLE {} LOGIN").format(sql.Identifier(role)))

    def test_infinity_reads_as_no_expiry(self) -> None:
        self.set_valid_until(self.harness.runtime, "infinity")
        expiry = self.runtime_expiry(self.harness.conninfo(self.name))
        self.assertIsNone(expiry.valid_until)
        self.assertIn("has no expiry", role_notice(expiry).text)

    def test_a_deadline_beyond_python_datetimes_reads_in_a_positive_offset_time_zone(self) -> None:
        self.set_valid_until(self.harness.runtime, "9999-12-31 23:59:59+00")
        conninfo = self.harness.conninfo(self.name) + " options='-c TimeZone=Europe/Podgorica'"
        expiry = self.runtime_expiry(conninfo)
        self.assertEqual(expiry.valid_until, "9999-12-31 23:59 UTC")
        assert expiry.seconds_left is not None
        self.assertGreater(expiry.seconds_left, 200 * 365 * 86400)
        self.assertIn("expires on 9999-12-31 23:59 UTC", role_notice(expiry).text)

    def test_the_daily_watch_reads_the_expiry_through_the_pool(self) -> None:
        self.set_valid_until(self.harness.runtime, "2031-05-06 07:08:09+00")
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name)))
        self.addCleanup(db.close)
        expiry = db.query(read_role_expiries)[0]
        self.assertEqual((expiry.role, expiry.valid_until), (self.harness.runtime, "2031-05-06 07:08 UTC"))
        assert expiry.seconds_left is not None
        self.assertGreater(expiry.seconds_left, 0)

    def test_a_role_close_to_its_expiry_gets_a_warning(self) -> None:
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            soon = conn.execute("SELECT (now() + interval '10 days')::text").fetchone()
        assert soon is not None
        self.set_valid_until(self.harness.runtime, soon[0])
        notice = role_notice(self.runtime_expiry(self.harness.conninfo(self.name)))
        self.assertTrue(notice.warning)
        self.assertIn("in 10 days", notice.text)


if __name__ == "__main__":
    unittest.main()
