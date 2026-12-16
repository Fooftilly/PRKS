"""Advance warnings for credentials that expire (#1789): notices, certificates, the daily watch."""

from __future__ import annotations

import datetime as dt
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

import psycopg
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.db import database as database_module
from backend.db import migrate as migrate_module
from backend.db import role_expiry as role_expiry_module
from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseLoginRefusedError, DatabaseUnavailableError, unreachable_reason
from backend.db.migrate import MigrationError, verify_schema
from backend.db.role_expiry import LOGIN_REFUSED, RoleExpiry, login_refused
from backend.runtime import credential_expiry
from backend.runtime.credential_expiry import (
    Certificates,
    CredentialWatch,
    process_certificates,
    role_notice,
    start_notices,
)

NOW = dt.datetime(2027, 3, 1, 12, 0, tzinfo=dt.timezone.utc)


def certificate(not_after: dt.datetime) -> bytes:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "prks.test")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(not_after - dt.timedelta(days=400))
            .not_valid_after(not_after).sign(key, hashes.SHA256()))
    return cert.public_bytes(serialization.Encoding.PEM)


class RoleNoticeTests(unittest.TestCase):
    def test_a_distant_expiry_is_reported_without_a_warning(self) -> None:
        notice = role_notice(RoleExpiry("prks", NOW + dt.timedelta(days=365), NOW))
        self.assertFalse(notice.warning)
        self.assertIn("prks expires on 2028-02-29 12:00 UTC, in 365 days", notice.text)

    def test_thirty_days_or_less_is_a_warning(self) -> None:
        for days, warns in ((31, False), (30, True), (1, True)):
            with self.subTest(days=days):
                notice = role_notice(RoleExpiry("prks_owner", NOW + dt.timedelta(days=days), NOW))
                self.assertEqual(notice.warning, warns)
                self.assertIn(f"in {days} days", notice.text)
        self.assertIn("Rotate it", role_notice(RoleExpiry("prks", NOW + dt.timedelta(days=3), NOW)).text)

    def test_a_role_without_expiry_is_reported(self) -> None:
        notice = role_notice(RoleExpiry("prks", None, NOW))
        self.assertFalse(notice.warning)
        self.assertIn("prks has no expiry (VALID UNTIL)", notice.text)


class CertificateNoticeTests(unittest.TestCase):
    def write(self, *not_after: dt.datetime) -> str:
        handle, path = tempfile.mkstemp(suffix=".pem")
        with os.fdopen(handle, "wb") as out:
            for when in not_after:
                out.write(certificate(when))
        self.addCleanup(os.unlink, path)
        return path

    def test_the_earliest_certificate_of_a_file_decides(self) -> None:
        path = self.write(NOW + dt.timedelta(days=300), NOW + dt.timedelta(days=12))
        (notice,) = Certificates(files=(("PRKS_CLAMD_CA_FILE", path),)).notices(NOW)
        self.assertTrue(notice.warning)
        self.assertIn("PRKS_CLAMD_CA_FILE expires on", notice.text)
        self.assertIn("in 12 days", notice.text)
        self.assertNotIn(path, notice.text)

    def test_an_expired_certificate_and_a_distant_one(self) -> None:
        expired = self.write(NOW - dt.timedelta(days=1))
        distant = self.write(NOW + dt.timedelta(days=31))
        notices = Certificates(files=(("PRKS_TLS_CERT_FILE", expired), ("PRKS_CLAMD_CA_FILE", distant))).notices(NOW)
        self.assertEqual(len(notices), 1)
        self.assertIn("PRKS_TLS_CERT_FILE expired on", notices[0].text)

    def test_an_unreadable_file_gives_no_notice(self) -> None:
        self.assertEqual(Certificates(files=(("PRKS_CLAMD_CA_FILE", "/nonexistent/ca.pem"),)).notices(NOW), [])

    def test_the_served_certificate_is_the_one_read_at_start(self) -> None:
        path = self.write(NOW + dt.timedelta(days=5))
        certificates = process_certificates({"PRKS_TLS_CERT_FILE": f" {path} ", "PRKS_TLS_KEY_FILE": "/k"},
                                            serves_https=True)
        with open(path, "wb") as out:
            out.write(certificate(NOW + dt.timedelta(days=300)))
        (notice,) = certificates.notices(NOW)
        self.assertIn("PRKS_TLS_CERT_FILE expires on", notice.text)
        self.assertIn("in 5 days", notice.text)

    def test_the_clamd_ca_file_is_read_again_at_each_check(self) -> None:
        path = self.write(NOW + dt.timedelta(days=5))
        certificates = process_certificates({"PRKS_CLAMD_CA_FILE": path}, serves_https=False)
        self.assertEqual(len(certificates.notices(NOW)), 1)
        with open(path, "wb") as out:
            out.write(certificate(NOW + dt.timedelta(days=300)))
        self.assertEqual(certificates.notices(NOW), [])

    def test_a_process_that_serves_no_https_ignores_the_tls_certificate(self) -> None:
        path = self.write(NOW + dt.timedelta(days=5))
        env = {"PRKS_TLS_CERT_FILE": path, "PRKS_CLAMD_CA_FILE": ""}
        self.assertEqual(process_certificates(env, serves_https=False), Certificates())

    def test_the_start_reports_the_role_then_the_certificates(self) -> None:
        path = self.write(NOW + dt.timedelta(days=5))
        certificates = process_certificates({"PRKS_TLS_CERT_FILE": path}, serves_https=True)
        notices = start_notices(RoleExpiry("prks", None, NOW), certificates, NOW)
        self.assertEqual([n.warning for n in notices], [False, True])


class WatchTests(unittest.TestCase):
    def test_a_check_logs_only_warnings(self) -> None:
        watch = CredentialWatch(lambda: RoleExpiry("prks", NOW + dt.timedelta(days=4), NOW), Certificates(), clock=lambda: NOW)
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            notices = watch.check()
        self.assertEqual(len(notices), 1)
        self.assertIn("in 4 days", logged.output[0])
        quiet = CredentialWatch(lambda: RoleExpiry("prks", None, NOW), Certificates(), clock=lambda: NOW)
        self.assertEqual(quiet.check(), [])

    def test_a_failed_read_is_logged_by_type_and_the_watch_goes_on(self) -> None:
        def fail() -> RoleExpiry:
            raise psycopg.OperationalError("secret detail")

        watch = CredentialWatch(fail, Certificates(), clock=lambda: NOW)
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            self.assertEqual(watch.check(), [])
        self.assertIn("credential_check_failed step=role error=OperationalError", logged.output[0])
        self.assertNotIn("secret detail", logged.output[0])

    def test_the_thread_checks_on_each_interval_and_stops(self) -> None:
        checked = []
        watch = CredentialWatch(lambda: RoleExpiry("prks", None, NOW), Certificates(), every=dt.timedelta(milliseconds=10))
        with mock.patch.object(watch, "check", side_effect=lambda: checked.append(1)):
            watch.start()
            deadline = dt.datetime.now() + dt.timedelta(seconds=5)
            while len(checked) < 2 and dt.datetime.now() < deadline:
                watch._stopping.wait(0.01)
            watch.stop()
        self.assertGreaterEqual(len(checked), 2)
        self.assertFalse(watch._thread.is_alive())


class RefusedLoginTests(unittest.TestCase):
    def refuse(self, used_password: bool) -> MigrationError:
        error = psycopg.OperationalError("connection failed", pgconn=SimpleNamespace(used_password=used_password))  # type: ignore[arg-type]
        with mock.patch.object(migrate_module.psycopg, "connect", side_effect=error):
            with self.assertRaises(MigrationError) as caught:
                verify_schema("host=db user=prks password=x dbname=prks")
        return caught.exception

    def test_a_login_refused_after_the_password_names_expiry(self) -> None:
        refused = self.refuse(True)
        self.assertEqual(refused.reason, "login_refused")
        self.assertEqual(refused.message, LOGIN_REFUSED)
        self.assertIn("VALID UNTIL", refused.message)

    def test_a_server_that_was_not_reached_stays_unavailable(self) -> None:
        refused = self.refuse(False)
        self.assertEqual(refused.reason, "database_unavailable")
        self.assertEqual(refused.message, "Cannot connect to the database.")

    def test_the_probe_tells_a_refused_login_from_an_unreached_server(self) -> None:
        for used_password in (True, False):
            error = psycopg.OperationalError("connection failed", pgconn=SimpleNamespace(used_password=used_password))  # type: ignore[arg-type]
            with self.subTest(used_password=used_password):
                with mock.patch.object(role_expiry_module.psycopg, "connect", side_effect=error):
                    self.assertIs(login_refused("host=db user=prks password=x dbname=prks"), used_password)


class PoolOpenTests(unittest.TestCase):
    CONFIG = DatabaseConfig(conninfo="host=127.0.0.1 port=1 user=prks dbname=prks connect_timeout=1", pool_timeout_seconds=0.2)

    def open(self, refused: bool) -> DatabaseUnavailableError:
        with mock.patch.object(database_module, "login_refused", return_value=refused) as probe:
            with self.assertRaises(DatabaseUnavailableError) as caught:
                Database(self.CONFIG)
        probe.assert_called_once_with(self.CONFIG.conninfo)
        return caught.exception

    def test_a_pool_that_cannot_log_in_names_the_refused_login(self) -> None:
        refused = self.open(True)
        self.assertIsInstance(refused, DatabaseLoginRefusedError)
        self.assertEqual(unreachable_reason(refused), LOGIN_REFUSED)

    def test_a_pool_that_reaches_no_server_stays_unavailable(self) -> None:
        refused = self.open(False)
        self.assertNotIsInstance(refused, DatabaseLoginRefusedError)
        self.assertEqual(unreachable_reason(refused), "the database cannot be reached.")


if __name__ == "__main__":
    unittest.main()
