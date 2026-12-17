"""A PostgreSQL server that fails the TLS check is a ``control.refused`` event (#1787, ASVS 16.3.4)."""

from __future__ import annotations

import datetime as dt
import ipaddress
import os
import socket
import ssl
import tempfile
import threading
import unittest
import warnings
from typing import Optional
from unittest import mock

import psycopg
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.db import tls_check
from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.db.errors import DatabaseError
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from tests.tls_certificate import self_signed


def _pem(path: str, data: bytes) -> str:
    with open(path, "wb") as out:
        out.write(data)
    return path


def _ca_leaf_and_crl(directory: str, revoked: bool) -> tuple[str, str, str, str]:
    """``(ca_file, leaf_file, leaf_key_file, crl_file)``: a CA, its leaf for 127.0.0.1, and the CA's CRL."""
    now = dt.datetime.now(dt.timezone.utc)
    ca_key, leaf_key = ec.generate_private_key(ec.SECP256R1()), ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "PRKS test CA")])
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name).public_key(ca_key.public_key())
          .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(days=1))
          .not_valid_after(now + dt.timedelta(days=1))
          .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
          .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), critical=True)
          .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
          .sign(ca_key, hashes.SHA256()))
    leaf = (x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")]))
            .issuer_name(ca_name).public_key(leaf_key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(days=1)).not_valid_after(now + dt.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
            .sign(ca_key, hashes.SHA256()))
    crl = (x509.CertificateRevocationListBuilder().issuer_name(ca_name)
           .last_update(now - dt.timedelta(hours=1)).next_update(now + dt.timedelta(days=1))
           .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
           .add_extension(x509.CRLNumber(1), critical=False))
    if revoked:
        crl = crl.add_revoked_certificate(x509.RevokedCertificateBuilder().serial_number(leaf.serial_number)
                                          .revocation_date(now - dt.timedelta(minutes=5)).build())
    pem = serialization.Encoding.PEM
    key_bytes = leaf_key.private_bytes(pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    return (_pem(os.path.join(directory, "ca.pem"), ca.public_bytes(pem)),
            _pem(os.path.join(directory, "leaf.pem"), leaf.public_bytes(pem)),
            _pem(os.path.join(directory, "leaf-key.pem"), key_bytes),
            _pem(os.path.join(directory, "root.crl"), crl.sign(ca_key, hashes.SHA256()).public_bytes(pem)))


class _FakeServer:
    """Answers the PostgreSQL SSLRequest with ``reply``, then serves the TLS handshake on ``b"S"``."""

    def __init__(self, test: unittest.TestCase, reply: bytes, cert_file: str, key_file: str) -> None:
        self.reply = reply
        self.pair = (cert_file, key_file)
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.load_cert_chain(cert_file, key_file)
        self.sock = socket.create_server(("127.0.0.1", 0))
        self.sock.settimeout(0.1)
        self.port = self.sock.getsockname()[1]
        self.stop = threading.Event()
        thread = threading.Thread(target=self.serve, daemon=True)
        thread.start()
        test.addCleanup(self.sock.close)
        test.addCleanup(thread.join, 10)
        test.addCleanup(self.stop.set)

    def serve(self) -> None:
        while not self.stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            with conn:
                conn.settimeout(10)
                try:
                    conn.recv(8)
                    if self.reply == b"silent":
                        self.stop.wait(5)
                        continue
                    conn.sendall(self.reply)
                    if self.reply == b"S-tls1.1":
                        old = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                        old.load_cert_chain(*self.pair)
                        with warnings.catch_warnings():
                            warnings.simplefilter("ignore", DeprecationWarning)  # an old protocol on purpose
                            old.minimum_version = old.maximum_version = ssl.TLSVersion.TLSv1_1
                        with old.wrap_socket(conn, server_side=True) as tls:
                            tls.recv(1)
                    elif self.reply == b"S":
                        with self.context.wrap_socket(conn, server_side=True) as tls:
                            tls.recv(1)
                except (OSError, ssl.SSLError):
                    pass


class DatabaseTlsCheckTests(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.object(security_events, "record")
        self.record = patcher.start()
        self.addCleanup(patcher.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        served = os.path.join(directory.name, "served")
        other = os.path.join(directory.name, "other")
        os.mkdir(served)
        os.mkdir(other)
        self.cert, self.key = self_signed(served)
        self.untrusted_root, _ = self_signed(other)

    def conninfo(self, server: _FakeServer, root: str, sslmode: str = "verify-full",
                 host: Optional[str] = None) -> str:
        return (f"host={host or '127.0.0.1'} port={server.port} dbname=prks user=prks "
                f"sslmode={sslmode} sslrootcert={root} connect_timeout=5")

    def assert_tls_event(self) -> None:
        self.record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_tls",
                                            actor=None, library=None)

    def test_a_certificate_the_root_does_not_sign(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        conninfo = self.conninfo(server, self.untrusted_root)
        self.assertTrue(tls_check.server_fails_tls(conninfo))
        tls_check.record_tls_failure(conninfo)
        self.assert_tls_event()

    def test_a_server_that_refuses_tls(self) -> None:
        server = _FakeServer(self, b"N", self.cert, self.key)
        self.assertTrue(tls_check.server_fails_tls(self.conninfo(server, self.cert)))

    def test_libpq_defaults_from_the_environment_apply(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        conninfo = f"host=127.0.0.1 port={server.port} dbname=prks user=prks connect_timeout=5"
        with mock.patch.dict(os.environ, {"PGSSLMODE": "verify-full", "PGSSLROOTCERT": self.untrusted_root}):
            self.assertTrue(tls_check.server_fails_tls(conninfo))
        with mock.patch.dict(os.environ, {"PGSSLMODE": "verify-full", "PGSSLROOTCERT": self.cert}):
            self.assertFalse(tls_check.server_fails_tls(conninfo))
        with mock.patch.dict(os.environ, {"PGSSLMODE": "verify-full", "PGSSLROOTCERT": self.cert}):
            self.assertTrue(tls_check.server_fails_tls(conninfo + f" sslrootcert={self.untrusted_root}"))

    def test_a_certificate_for_another_host_name(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        self.assertTrue(tls_check.server_fails_tls(
            self.conninfo(server, self.cert, host="localhost") + " hostaddr=127.0.0.1"))

    def test_a_verified_certificate_is_no_event(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        conninfo = self.conninfo(server, self.cert)
        self.assertFalse(tls_check.server_fails_tls(conninfo))
        tls_check.record_tls_failure(conninfo)
        self.record.assert_not_called()

    def test_only_verify_full_is_checked(self) -> None:
        server = _FakeServer(self, b"N", self.cert, self.key)
        for mode in ("disable", "prefer", "require", "verify-ca"):
            with self.subTest(mode=mode):
                self.assertFalse(tls_check.server_fails_tls(self.conninfo(server, self.cert, sslmode=mode)))

    def test_a_socket_host_and_an_unreadable_root_are_no_event(self) -> None:
        self.assertFalse(tls_check.server_fails_tls(
            "host=/tmp port=5432 dbname=prks sslmode=verify-full sslrootcert=/nonexistent"))
        server = _FakeServer(self, b"N", self.cert, self.key)
        self.assertFalse(tls_check.server_fails_tls(self.conninfo(server, "/nonexistent/root.crt")))

    def test_a_closed_port_is_no_event(self) -> None:
        with socket.create_server(("127.0.0.1", 0)) as unused:
            port = unused.getsockname()[1]
        self.assertFalse(tls_check.server_fails_tls(
            f"host=127.0.0.1 port={port} sslmode=verify-full sslrootcert={self.cert}"))

    def test_a_silent_server_is_no_event(self) -> None:
        server = _FakeServer(self, b"silent", self.cert, self.key)
        with mock.patch.object(tls_check, "CHECK_SECONDS", 0.5):
            self.assertFalse(tls_check.server_fails_tls(self.conninfo(server, self.cert)))

    def test_a_reply_other_than_s_or_n_is_no_event(self) -> None:
        for reply in (b"", b"E"):
            with self.subTest(reply=reply):
                server = _FakeServer(self, reply, self.cert, self.key)
                self.assertFalse(tls_check.server_fails_tls(self.conninfo(server, self.cert)))

    def test_a_handshake_the_server_fails_after_s(self) -> None:
        server = _FakeServer(self, b"S-tls1.1", self.cert, self.key)
        self.assertTrue(tls_check.server_fails_tls(self.conninfo(server, self.cert)))

    def test_connect_names_the_actor_and_library(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        with self.assertRaises(psycopg.OperationalError):
            tls_check.connect(self.conninfo(server, self.untrusted_root), actor="U-1", library="L-1")
        self.record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_tls",
                                            actor="U-1", library="L-1")

    def test_a_connection_libpq_refuses_records_the_event_and_raises(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        with self.assertRaises(psycopg.OperationalError):
            tls_check.connect(self.conninfo(server, self.untrusted_root))
        self.assert_tls_event()

    def test_the_pool_connection_class_records_the_event_and_raises(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        with self.assertRaises(psycopg.OperationalError):
            tls_check.PooledConnection.connect(self.conninfo(server, self.untrusted_root))
        self.assert_tls_event()

    def test_a_failed_check_never_raises_and_logs_only_the_error_type(self) -> None:
        with mock.patch.object(tls_check, "server_fails_tls", side_effect=RuntimeError("secret-text")), \
                self.assertLogs(tls_check.LOGGER, "WARNING") as logs:
            tls_check.record_tls_failure("host=127.0.0.1 sslmode=verify-full password=secret-text")
        self.record.assert_not_called()
        self.assertEqual(logs.output, ["WARNING:backend.db.tls_check:database_tls_check_failed error=RuntimeError"])

    def crl_server(self, revoked: bool) -> tuple[_FakeServer, str, str]:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        ca, leaf, key, crl = _ca_leaf_and_crl(directory.name, revoked)
        return _FakeServer(self, b"S", leaf, key), ca, crl

    def test_a_revoked_certificate_in_the_named_crl(self) -> None:
        server, ca, crl = self.crl_server(revoked=True)
        self.assertTrue(tls_check.server_fails_tls(self.conninfo(server, ca) + f" sslcrl={crl}"))
        self.assertFalse(tls_check.server_fails_tls(self.conninfo(server, ca)))

    def test_a_crl_that_revokes_nothing_passes(self) -> None:
        server, ca, crl = self.crl_server(revoked=False)
        self.assertFalse(tls_check.server_fails_tls(self.conninfo(server, ca) + f" sslcrl={crl}"))

    def test_the_default_crl_of_libpq_applies(self) -> None:
        server, ca, crl = self.crl_server(revoked=True)
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        os.mkdir(os.path.join(home.name, ".postgresql"))
        os.rename(crl, os.path.join(home.name, ".postgresql", "root.crl"))
        with mock.patch.dict(os.environ, {"HOME": home.name}):
            self.assertTrue(tls_check.server_fails_tls(self.conninfo(server, ca)))

    def test_one_deadline_covers_every_host(self) -> None:
        clock = iter([0.0, 0.0, 4.0, 6.0])
        timeouts: list[float] = []

        def silent(address: tuple[str, int], timeout: float) -> socket.socket:
            timeouts.append(timeout)
            raise TimeoutError()

        with mock.patch.object(tls_check.time, "monotonic", lambda: next(clock)), \
                mock.patch.object(tls_check.socket, "create_connection", silent):
            self.assertFalse(tls_check.server_fails_tls(
                f"host=127.0.0.1,127.0.0.2,127.0.0.3 port=5432 sslmode=verify-full sslrootcert={self.cert}"))
        self.assertEqual(timeouts, [tls_check.CHECK_SECONDS, tls_check.CHECK_SECONDS - 4.0])

    def test_a_wait_records_one_event(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        conninfo = self.conninfo(server, self.untrusted_root)
        recorded: set[str] = set()
        for _ in range(3):
            with tls_check.tls_failures_once(recorded):
                tls_check.record_tls_failure(conninfo)
        self.assert_tls_event()
        tls_check.record_tls_failure(conninfo)
        self.assertEqual(self.record.call_count, 2)

    def test_the_pool_and_the_lock_connection_record_the_event(self) -> None:
        server = _FakeServer(self, b"S", self.cert, self.key)
        config = DatabaseConfig(conninfo=self.conninfo(server, self.untrusted_root), pool_timeout_seconds=2.0)
        with self.assertRaises(DatabaseError):
            Database(config)
        self.record.assert_any_call(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_tls",
                                    actor=None, library=None)
        self.record.reset_mock()
        database = Database(config, open_pool=False)
        with self.assertRaises(DatabaseError):
            with database.session_lock("prks-test"):
                pass
        self.assert_tls_event()


if __name__ == "__main__":
    unittest.main()
