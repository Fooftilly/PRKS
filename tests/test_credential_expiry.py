"""Advance warnings for credentials that expire (#1789): notices, certificates, the daily watch."""

from __future__ import annotations

import base64
import datetime as dt
import os
import ssl
import shutil
import socket
import struct
import tempfile
import threading
import unittest
from collections.abc import Callable
from types import SimpleNamespace
from unittest import mock

import psycopg
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend import server as server_module
from backend.db import database as database_module
from backend.db import migrate as migrate_module
from backend.db import role_expiry as role_expiry_module
from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseLoginRefusedError, DatabaseUnavailableError, unreachable_reason
from backend.db.migrate import SCHEMA_DIR, MigrationError, verify_schema
from backend.jobs import worker as worker_module
from backend.jobs.worker import StartRefused
from backend.domain.objects.malware_scan import tls_context as scanner_tls_context
from backend.db.role_expiry import LOGIN_REFUSED, NO_ADDRESS_ACCEPTED, RoleExpiry, login_refusal
from backend.web.app import App
from backend.web.settings import HttpServerSettings, served_tls_context
from backend.runtime import credential_expiry
from backend.runtime.credential_expiry import (
    Certificates,
    SERVED_CERTIFICATE,
    UNKNOWN_EXPIRY,
    ca_file_expiry,
    CredentialWatch,
    process_certificates,
    role_notice,
    start_notices,
)

NOW = dt.datetime(2027, 3, 1, 12, 0, tzinfo=dt.timezone.utc)
WAIT_SECONDS = 10


def expiring(role: str, days: float) -> RoleExpiry:
    when = (NOW + dt.timedelta(days=days)).strftime("%Y-%m-%d %H:%M UTC")
    return RoleExpiry(role, when, days * 86400)


def certificate(not_after: dt.datetime) -> bytes:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "prks.test")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(not_after - dt.timedelta(days=400))
            .not_valid_after(not_after).sign(key, hashes.SHA256()))
    return cert.public_bytes(serialization.Encoding.PEM)


def ca_certificate(not_after: dt.datetime) -> bytes:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "prks.test CA")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(not_after - dt.timedelta(days=400))
            .not_valid_after(not_after).add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    return cert.public_bytes(serialization.Encoding.PEM)


def _lines(pem: bytes, change: Callable[[bytes], bytes], delimiters: bool) -> bytes:
    return b"\n".join(change(line) if line and line.startswith(b"-----") == delimiters else line
                      for line in pem.split(b"\n"))


# X509_CERT_AUX trusting the certificate for serverAuth.
_SERVER_AUTH_TRUST = bytes.fromhex("300c300a06082b06010505070301")


def trusted(pem: bytes) -> bytes:
    """``pem`` as an OpenSSL TRUSTED CERTIFICATE block, as ``openssl x509 -addtrust`` writes it."""
    der = x509.load_pem_x509_certificate(pem).public_bytes(serialization.Encoding.DER) + _SERVER_AUTH_TRUST
    lines = [base64.b64encode(der[i:i + 48]) for i in range(0, len(der), 48)]
    return b"-----BEGIN TRUSTED CERTIFICATE-----\n" + b"\n".join(lines) + b"\n-----END TRUSTED CERTIFICATE-----\n"


class RoleNoticeTests(unittest.TestCase):
    def test_a_distant_expiry_is_reported_without_a_warning(self) -> None:
        notice = role_notice(expiring("prks", 365))
        self.assertFalse(notice.warning)
        self.assertIn("prks expires on 2028-02-29 12:00 UTC, in 365 days", notice.text)

    def test_thirty_days_or_less_is_a_warning(self) -> None:
        for days, warns in ((31, False), (30, True), (1, True)):
            with self.subTest(days=days):
                notice = role_notice(expiring("prks_owner", days))
                self.assertEqual(notice.warning, warns)
                self.assertIn(f"in {days} days", notice.text)
        self.assertIn("Rotate it", role_notice(expiring("prks", 3)).text)

    def test_a_passed_deadline_is_reported_as_expired(self) -> None:
        for left in (0.0, -45 * 86400.0):
            with self.subTest(seconds_left=left):
                notice = role_notice(RoleExpiry("prks_owner", "2027-01-15 12:00 UTC", left, signed_in=False,
                                                owns_database=True))
                self.assertTrue(notice.warning)
                self.assertIn("database role prks_owner expired on 2027-01-15 12:00 UTC", notice.text)
                self.assertIn("Renew it now", notice.text)
                self.assertNotIn("days", notice.text)

    def test_a_deadline_beyond_python_datetimes_is_reported(self) -> None:
        notice = role_notice(RoleExpiry("prks", "9999-12-31 23:59 UTC", 251_604_877_075.0))
        self.assertFalse(notice.warning)
        self.assertIn("expires on 9999-12-31 23:59 UTC", notice.text)

    def test_a_role_without_expiry_is_reported(self) -> None:
        notice = role_notice(RoleExpiry("prks", None, None))
        self.assertFalse(notice.warning)
        self.assertIn("prks has no expiry (VALID UNTIL)", notice.text)


    def test_an_operator_role_name_stays_out_of_the_notice(self) -> None:
        cases = (
            (RoleExpiry("alice.smith\nforged", "2031-01-01 00:00 UTC", 5 * 86400), "the database role PRKS signs in as"),
            (RoleExpiry("bob", "2031-01-01 00:00 UTC", 5 * 86400, signed_in=False, owns_database=True),
             "the login role that owns the PRKS database"),
            (RoleExpiry("prks_owner", "2031-01-01 00:00 UTC", 5 * 86400, signed_in=False, owns_database=True),
             "database role prks_owner"),
        )
        for expiry, label in cases:
            with self.subTest(role=expiry.role):
                text = role_notice(expiry).text
                self.assertTrue(text.startswith(f"The password of {label} expires on"))
                if expiry.role != "prks_owner":
                    self.assertNotIn(expiry.role.split("\n")[0], text)
                    self.assertNotIn("\n", text)

    def test_the_daily_check_warns_for_every_role_it_reads(self) -> None:
        owner = RoleExpiry("prks_owner", "2031-01-01 00:00 UTC", 9 * 86400, signed_in=False, owns_database=True)
        watch = CredentialWatch(lambda: [expiring("prks", 200), owner], Certificates(), clock=lambda: NOW)
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            (notice,) = watch.check()
        self.assertIn("database role prks_owner expires on", notice.text)
        self.assertEqual(len(logged.output), 1)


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

    def write_pair(self, directory: str, days: int) -> tuple[str, str]:
        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "prks.test")])
        now = dt.datetime.now(dt.timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(days=1))
                .not_valid_after(now + dt.timedelta(days=days)).sign(key, hashes.SHA256()))
        cert_file, key_file = os.path.join(directory, "cert.pem"), os.path.join(directory, "key.pem")
        with open(cert_file, "wb") as out:
            out.write(cert.public_bytes(serialization.Encoding.PEM))
        with open(key_file, "wb") as out:
            out.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                        serialization.NoEncryption()))
        return cert_file, key_file

    def listen(self, cert_file: str, key_file: str) -> None:
        listener = server_module.make_server(("127.0.0.1", 0), App(bind_host="127.0.0.1", trusted_hosts=frozenset()),
                               HttpServerSettings(2, tls_cert_file=cert_file, tls_key_file=key_file))
        listener.server_close()

    def test_the_watch_follows_the_chain_each_listener_loads(self) -> None:
        self.addCleanup(setattr, SERVED_CERTIFICATE, "_not_after", None)
        certificates = process_certificates({}, serves_https=True)
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        cert_file, key_file = self.write_pair(directory, 180)
        self.listen(cert_file, key_file)  # the setup listener
        self.write_pair(directory, 7)  # renewed while setup waits: no listener loaded it yet
        self.assertEqual(certificates.notices(dt.datetime.now(dt.timezone.utc)), [])
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            self.listen(cert_file, key_file)  # the normal listener after setup
        self.assertIn("PRKS_TLS_CERT_FILE expires on", logged.output[0])
        (notice,) = certificates.notices(dt.datetime.now(dt.timezone.utc))
        self.assertIn("in 7 days", notice.text)
        self.assertNotIn(directory, notice.text)
        self.write_pair(directory, 300)  # replaced while that listener serves the 7-day chain
        self.assertEqual(len(certificates.notices(dt.datetime.now(dt.timezone.utc))), 1)

    def test_a_commented_certificate_after_the_served_leaf_keeps_both_warnings(self) -> None:
        self.addCleanup(setattr, SERVED_CERTIFICATE, "_not_after", None)
        certificates = process_certificates({}, serves_https=True)
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        cert_file, key_file = self.write_pair(directory, 7)
        unused = certificate(dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=2))
        with open(cert_file, "ab") as out:
            out.write(b"".join(b"# " + line + b"\n" for line in unused.splitlines()))
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            self.listen(cert_file, key_file)
        (warning,) = logged.output
        self.assertIn("PRKS_TLS_CERT_FILE expires on", warning)
        self.assertIn("in 7 days", warning)
        (notice,) = certificates.notices(dt.datetime.now(dt.timezone.utc))
        self.assertIn("in 7 days", notice.text)

    def served_chain(self, cert_file: str, key_file: str) -> list[x509.Certificate]:
        """The chain a TLS client receives from the listener's context."""
        context, _chain = served_tls_context(cert_file, key_file)
        with socket.create_server(("127.0.0.1", 0)) as listener:
            port = listener.getsockname()[1]

            def serve() -> None:
                conn, _ = listener.accept()
                context.wrap_socket(conn, server_side=True).close()

            thread = threading.Thread(target=serve)
            thread.start()
            client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            client.minimum_version = ssl.TLSVersion.TLSv1_2
            client.check_hostname = False
            client.verify_mode = ssl.CERT_NONE
            with client.wrap_socket(socket.create_connection(("127.0.0.1", port))) as tls:
                received = [x509.load_der_x509_certificate(cert) for cert in tls.get_unverified_chain()]
            thread.join(WAIT_SECONDS)
        return received

    def test_the_served_deadline_follows_the_chain_a_client_receives(self) -> None:
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        extra = certificate(dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=7))
        for name, block, sent in (("plain", extra, 2), ("trusted", trusted(extra), 1)):
            with self.subTest(encoding=name):
                cert_file, key_file = self.write_pair(directory, 180)
                with open(cert_file, "ab") as out:
                    out.write(block)
                received = self.served_chain(cert_file, key_file)
                self.assertEqual(len(received), sent)
                with open(cert_file, "rb") as handle:
                    expiry = credential_expiry.chain_expiry(handle.read())
                self.assertEqual(expiry, min(c.not_valid_after_utc for c in received))

    def test_a_served_chain_read_without_a_certificate_warns_that_its_expiry_is_unknown(self) -> None:
        served = credential_expiry.ServedCertificate()
        for chain in (b"", b"-----BEGIN CERTIFICATE-----\n!!\n-----END CERTIFICATE-----\n"):
            with self.subTest(chain=chain):
                self.assertIs(credential_expiry.chain_expiry(chain), UNKNOWN_EXPIRY)
                with self.assertLogs("prks.credentials", "WARNING") as logged:
                    served.loaded(chain, NOW)
                self.assertIn("PRKS cannot tell when each certificate in PRKS_TLS_CERT_FILE expires", logged.output[0])
                (notice,) = Certificates(served=served).notices(NOW)
                self.assertTrue(notice.warning)

    def test_the_clamd_ca_file_is_read_again_at_each_check(self) -> None:
        path = self.write(NOW + dt.timedelta(days=5))
        certificates = process_certificates({"PRKS_CLAMD_CA_FILE": path}, serves_https=False)
        self.assertEqual(len(certificates.notices(NOW)), 1)
        with open(path, "wb") as out:
            out.write(certificate(NOW + dt.timedelta(days=300)))
        self.assertEqual(certificates.notices(NOW), [])

    def test_trusted_certificates_count_as_the_tls_loader_reads_them(self) -> None:
        handle, path = tempfile.mkstemp(suffix=".pem")
        os.close(handle)
        self.addCleanup(os.unlink, path)
        certificates = process_certificates({"PRKS_CLAMD_CA_FILE": path}, serves_https=False)
        bundles = {
            "trusted only": [trusted(certificate(NOW + dt.timedelta(days=9)))],
            "trusted earliest": [certificate(NOW + dt.timedelta(days=300)), trusted(certificate(NOW + dt.timedelta(days=9)))],
            "plain earliest": [trusted(certificate(NOW + dt.timedelta(days=300))), certificate(NOW + dt.timedelta(days=9))],
        }
        for name, blocks in bundles.items():
            with self.subTest(bundle=name):
                with open(path, "wb") as out:
                    out.write(b"".join(blocks))
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                context.load_verify_locations(cafile=path)
                self.assertEqual(context.cert_store_stats()["x509"], len(blocks))
                notices = start_notices([RoleExpiry("prks", None, None)], certificates, NOW)
                self.assertIn("PRKS_CLAMD_CA_FILE expires on", notices[1].text)
                self.assertIn("in 9 days", notices[1].text)
                with open(path, "wb") as out:  # replaced: the next check reads the new bundle
                    out.write(b"".join(blocks[:-1]) + trusted(certificate(NOW + dt.timedelta(days=4))))
                (notice,) = certificates.notices(NOW)
                self.assertIn("in 4 days", notice.text)

    def test_the_deadline_is_the_earliest_certificate_the_scanner_loads(self) -> None:
        soon, later = ca_certificate(NOW + dt.timedelta(days=7)), ca_certificate(NOW + dt.timedelta(days=180))
        bundles = {
            "spaces after payload lines": _lines(soon, lambda line: line + b" \t", delimiters=False) + later,
            "spaces after delimiters": _lines(soon, lambda line: line + b"  ", delimiters=True) + later,
            "spaces before payload lines": _lines(soon, lambda line: b" " + line, delimiters=False) + later,
            "CRLF": soon.replace(b"\n", b"\r\n") + later,
            "BOM before each block": b"\xef\xbb\xbf" + soon + b"\xef\xbb\xbf" + later,
            "trusted with spaces": _lines(trusted(soon), lambda line: line + b" ", delimiters=False) + later,
            "comment before BEGIN": b"# " + soon + later,
            "space before BEGIN": b" " + soon + later,
            "no newline after the last block": soon + later.rstrip(b"\n"),
        }
        handle, path = tempfile.mkstemp(suffix=".pem")
        os.close(handle)
        self.addCleanup(os.unlink, path)
        certificates = process_certificates({"PRKS_CLAMD_CA_FILE": path}, serves_https=False)
        for name, data in bundles.items():
            with self.subTest(bundle=name):
                with open(path, "wb") as out:
                    out.write(data)
                loaded = scanner_tls_context(path).get_ca_certs(binary_form=True)
                self.assertTrue(loaded)
                earliest = min(x509.load_der_x509_certificate(der).not_valid_after_utc for der in loaded)
                self.assertEqual(ca_file_expiry(path), earliest)
                notices = start_notices([RoleExpiry("prks", None, None)], certificates, NOW)
                if earliest - NOW < dt.timedelta(days=30):
                    self.assertIn("in 7 days", notices[1].text)
                else:
                    self.assertEqual(len(notices), 1)

    def test_blocks_read_otherwise_than_by_the_loader_give_a_warning(self) -> None:
        path = self.write(NOW + dt.timedelta(days=7), NOW + dt.timedelta(days=180))
        real = credential_expiry._pem_certificates
        with mock.patch.object(credential_expiry, "_pem_certificates", side_effect=lambda data: real(data)[1:]):
            self.assertIs(ca_file_expiry(path), UNKNOWN_EXPIRY)
            (notice,) = Certificates(files=(("PRKS_CLAMD_CA_FILE", path),)).notices(NOW)
        self.assertTrue(notice.warning)
        self.assertIn("PRKS cannot tell when each certificate in PRKS_CLAMD_CA_FILE expires", notice.text)
        self.assertNotIn(path, notice.text)

    def test_a_file_the_tls_loader_refuses_gives_no_notice(self) -> None:
        handle, path = tempfile.mkstemp(suffix=".pem")
        with os.fdopen(handle, "wb") as out:
            out.write(b"-----BEGIN TRUSTED CERTIFICATE-----\nAAAA\n-----END TRUSTED CERTIFICATE-----\n")
        self.addCleanup(os.unlink, path)
        self.assertEqual(Certificates(files=(("PRKS_CLAMD_CA_FILE", path),)).notices(NOW), [])

    def test_a_process_that_serves_no_https_ignores_the_served_certificate(self) -> None:
        self.assertEqual(process_certificates({"PRKS_CLAMD_CA_FILE": ""}, serves_https=False), Certificates())

    def test_the_start_reports_the_role_then_the_certificates(self) -> None:
        path = self.write(NOW + dt.timedelta(days=5))
        certificates = process_certificates({"PRKS_CLAMD_CA_FILE": path}, serves_https=False)
        notices = start_notices([RoleExpiry("prks", None, None)], certificates, NOW)
        self.assertEqual([n.warning for n in notices], [False, True])


class WatchTests(unittest.TestCase):
    def test_a_check_logs_only_warnings(self) -> None:
        watch = CredentialWatch(lambda: [expiring("prks", 4)], Certificates(), clock=lambda: NOW)
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            notices = watch.check()
        self.assertEqual(len(notices), 1)
        self.assertIn("in 4 days", logged.output[0])
        quiet = CredentialWatch(lambda: [RoleExpiry("prks", None, None)], Certificates(), clock=lambda: NOW)
        self.assertEqual(quiet.check(), [])

    def test_a_failed_read_is_logged_by_type_and_the_watch_goes_on(self) -> None:
        def fail() -> list[RoleExpiry]:
            raise psycopg.OperationalError("secret detail")

        watch = CredentialWatch(fail, Certificates(), clock=lambda: NOW)
        with self.assertLogs("prks.credentials", "WARNING") as logged:
            self.assertEqual(watch.check(), [])
        self.assertIn("credential_check_failed step=role error=OperationalError", logged.output[0])
        self.assertNotIn("secret detail", logged.output[0])

    def test_the_start_report_logs_every_notice_and_survives_a_failed_read(self) -> None:
        watch = CredentialWatch(lambda: [expiring("prks", 200)], Certificates(), clock=lambda: NOW)
        with self.assertLogs("prks.credentials", "INFO") as logged:
            (notice,) = watch.report()
        self.assertFalse(notice.warning)
        self.assertIn("INFO:prks.credentials:credential_expiry The password of database role prks expires on",
                      logged.output[0])

        def fail() -> list[RoleExpiry]:
            raise psycopg.OperationalError("secret detail")

        with self.assertLogs("prks.credentials", "WARNING") as logged:
            self.assertEqual(CredentialWatch(fail, Certificates(), clock=lambda: NOW).report(), [])
        self.assertEqual(logged.output, ["WARNING:prks.credentials:credential_check_failed step=role error=OperationalError"])

    def test_the_thread_checks_on_each_interval_and_stops(self) -> None:
        checked = []
        watch = CredentialWatch(lambda: [RoleExpiry("prks", None, None)], Certificates(), every=dt.timedelta(milliseconds=10))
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
                verify_schema("host=127.0.0.1 user=prks password=x dbname=prks")
        return caught.exception

    def test_a_refusal_after_the_password_names_expiry_as_one_possible_cause(self) -> None:
        refused = self.refuse(True)
        # libpq also reports a used password when a connection limit ends the session.
        self.assertEqual(refused.reason, "database_unavailable")
        self.assertEqual(refused.message, LOGIN_REFUSED)
        self.assertIn("VALID UNTIL time may have passed", refused.message)
        self.assertIn("no free connection", refused.message)

    def test_a_worker_waits_out_a_refusal_after_the_password(self) -> None:
        error = psycopg.OperationalError("connection failed", pgconn=SimpleNamespace(used_password=True))  # type: ignore[arg-type]
        db = SimpleNamespace(config=SimpleNamespace(conninfo="host=127.0.0.1 user=prks password=x dbname=prks"))
        with mock.patch.object(migrate_module.psycopg, "connect", side_effect=error):
            with self.assertRaises(StartRefused) as caught:
                worker_module._check_schema(db, SCHEMA_DIR)  # type: ignore[arg-type]
        self.assertTrue(caught.exception.retryable)
        cleared = (RoleExpiry("prks", None, None),)
        with mock.patch.object(worker_module, "verify_schema", return_value=cleared):
            self.assertIs(worker_module._check_schema(db, SCHEMA_DIR), cleared)  # type: ignore[arg-type]

    def test_a_server_that_was_not_reached_stays_unavailable(self) -> None:
        refused = self.refuse(False)
        self.assertEqual(refused.reason, "database_unavailable")
        self.assertEqual(refused.message, "Cannot connect to the database.")

    def test_the_probe_tells_a_refused_login_from_an_unreached_server(self) -> None:
        for used_password in (True, False):
            error = psycopg.OperationalError("connection failed", pgconn=SimpleNamespace(used_password=used_password))  # type: ignore[arg-type]
            with self.subTest(used_password=used_password):
                with mock.patch.object(role_expiry_module.psycopg, "connect", side_effect=error):
                    self.assertEqual(login_refusal("host=127.0.0.1 user=prks password=x dbname=prks"),
                                     LOGIN_REFUSED if used_password else None)


class PoolOpenTests(unittest.TestCase):
    CONFIG = DatabaseConfig(conninfo="host=127.0.0.1 port=1 user=prks dbname=prks connect_timeout=1", pool_timeout_seconds=0.2)

    def open(self, refused: bool) -> DatabaseUnavailableError:
        with mock.patch.object(database_module, "login_refusal", return_value=LOGIN_REFUSED if refused else None) as probe:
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



class _RefusingServer:
    """Speaks just enough PostgreSQL protocol to ask for a password and refuse it, as for an expired role."""

    def __init__(self) -> None:
        self._socket = socket.create_server(("127.0.0.1", 0))
        self.port = self._socket.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while True:
            try:
                client, _ = self._socket.accept()
            except OSError:
                return
            with client:
                try:
                    size = struct.unpack("!I", client.recv(4))[0]
                    client.recv(size - 4)
                    client.sendall(b"R" + struct.pack("!II", 8, 3))  # AuthenticationCleartextPassword
                    client.recv(4096)
                    fields = b"SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0"
                    client.sendall(b"E" + struct.pack("!I", 4 + len(fields)) + fields)
                except OSError:
                    pass

    def close(self) -> None:
        self._socket.close()


def _closed_port() -> int:
    with socket.create_server(("127.0.0.1", 0)) as unused:
        return unused.getsockname()[1]


class MultipleAddressTests(unittest.TestCase):
    """psycopg keeps only the last address's libpq state; the text must not depend on the order."""

    def setUp(self) -> None:
        server = _RefusingServer()
        self.addCleanup(server.close)
        self.refusing, self.closed = server.port, _closed_port()

    def conninfo(self, *ports: int) -> str:
        hosts = ",".join("127.0.0.1" for _ in ports)
        return (f"host={hosts} port={','.join(map(str, ports))} user=prks password=x dbname=prks "
                "sslmode=disable gssencmode=disable connect_timeout=2")

    def test_one_address_that_refuses_the_password_names_the_refused_login(self) -> None:
        with self.assertRaises(MigrationError) as caught:
            verify_schema(self.conninfo(self.refusing))
        self.assertEqual(caught.exception.message, LOGIN_REFUSED)
        with self.assertRaises(DatabaseLoginRefusedError) as refused:
            Database(DatabaseConfig(conninfo=self.conninfo(self.refusing), pool_timeout_seconds=0.5))
        self.assertEqual(unreachable_reason(refused.exception), LOGIN_REFUSED)

    def test_every_order_of_addresses_gets_the_same_text(self) -> None:
        for ports in ((self.refusing, self.closed), (self.closed, self.refusing)):
            with self.subTest(ports=ports):
                with self.assertRaises(MigrationError) as caught:
                    verify_schema(self.conninfo(*ports))
                self.assertEqual(caught.exception.reason, "database_unavailable")
                self.assertEqual(caught.exception.message, NO_ADDRESS_ACCEPTED)
                self.assertIn("VALID UNTIL time may have passed", caught.exception.message)
                with self.assertRaises(DatabaseLoginRefusedError) as refused:
                    Database(DatabaseConfig(conninfo=self.conninfo(*ports), pool_timeout_seconds=0.5))
                self.assertEqual(unreachable_reason(refused.exception), NO_ADDRESS_ACCEPTED)

    def test_one_address_that_is_not_reached_stays_unavailable(self) -> None:
        with self.assertRaises(MigrationError) as caught:
            verify_schema(self.conninfo(self.closed))
        self.assertEqual(caught.exception.message, "Cannot connect to the database.")


if __name__ == "__main__":
    unittest.main()
