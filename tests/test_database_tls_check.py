"""A PostgreSQL connection libpq refuses for TLS is a ``control.refused`` event (#1787, ASVS 16.3.4).

The fake servers make the bundled libpq refuse for real, so a libpq whose text changes fails here.
"""

from __future__ import annotations

import datetime as dt
import ipaddress
import locale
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
                        self.stop.wait(3)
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
                    elif self.reply == b"S-tls1.2":
                        capped = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                        capped.load_cert_chain(*self.pair)
                        capped.maximum_version = ssl.TLSVersion.TLSv1_2
                        with capped.wrap_socket(conn, server_side=True) as tls:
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

    def conninfo(self, server: _FakeServer, root: str, extra: str = "") -> str:
        return (f"host=127.0.0.1 port={server.port} dbname=prks user=prks sslmode=verify-full "
                f"sslrootcert={root} connect_timeout=2 {extra}")

    def connect(self, conninfo: str, **ids: Optional[str]) -> None:
        with self.assertRaises(psycopg.OperationalError):
            tls_check.connect(conninfo, **ids)

    def assert_tls_event(self, actor: Optional[str] = None, library: Optional[str] = None) -> None:
        self.record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_tls",
                                            actor=actor, library=library)

    def test_libpq_tls_refusals_are_events(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        ca, leaf, leaf_key, crl = _ca_leaf_and_crl(directory.name, revoked=True)
        cases = (
            ("untrusted certificate", b"S", self.cert, self.key, self.untrusted_root, ""),
            ("server refuses TLS", b"N", self.cert, self.key, self.cert, ""),
            ("another host name", b"S", self.cert, self.key, self.cert, "host=localhost hostaddr=127.0.0.1"),
            ("protocol version", b"S-tls1.1", self.cert, self.key, self.cert, ""),
            ("below the connection's minimum version", b"S-tls1.2", self.cert, self.key, self.cert,
             "ssl_min_protocol_version=TLSv1.3"),
            ("direct TLS to a plain server", b"S", self.cert, self.key, self.cert, "sslnegotiation=direct"),
            ("revoked certificate", b"S", leaf, leaf_key, ca, f"sslcrl={crl}"),
        )
        for name, reply, cert, key, root, extra in cases:
            with self.subTest(name):
                self.record.reset_mock()
                self.connect(self.conninfo(_FakeServer(self, reply, cert, key), root, extra))
                self.assert_tls_event()

    def test_other_connection_failures_are_no_events(self) -> None:
        with socket.create_server(("127.0.0.1", 0)) as unused:
            closed_port = unused.getsockname()[1]
        cases = (
            ("verified, then the server hangs up", b"S", self.cert, ""),
            ("TLS 1.2 within the connection's bounds", b"S-tls1.2", self.cert, ""),
            ("server error during the TLS request", b"E", self.cert, ""),
            ("server closes before replying", b"", self.cert, ""),
            ("server stays silent", b"silent", self.cert, ""),
            ("root file missing", b"S", "/nonexistent/root.crt", ""),
        )
        for name, reply, root, extra in cases:
            with self.subTest(name):
                self.record.reset_mock()
                self.connect(self.conninfo(_FakeServer(self, reply, self.cert, self.key), root, extra))
                self.record.assert_not_called()
        self.connect(f"host=127.0.0.1 port={closed_port} sslmode=verify-full sslrootcert={self.cert}")
        self.record.assert_not_called()

    def test_connect_names_the_actor_and_library(self) -> None:
        self.connect(self.conninfo(_FakeServer(self, b"N", self.cert, self.key), self.cert),
                     actor="U-1", library="L-1")
        self.assert_tls_event("U-1", "L-1")

    def test_a_wait_records_one_event(self) -> None:
        conninfo = self.conninfo(_FakeServer(self, b"N", self.cert, self.key), self.cert)
        recorded: set[str] = set()
        for _ in range(3):
            with tls_check.tls_failures_once(recorded):
                self.connect(conninfo)
        self.assert_tls_event()
        self.connect(conninfo)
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

    def test_a_process_keeps_libpq_messages_untranslated(self) -> None:
        self.assertEqual(locale.setlocale(locale.LC_MESSAGES), "C")


if __name__ == "__main__":
    unittest.main()
