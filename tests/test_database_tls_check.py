"""A PostgreSQL connection libpq refuses for TLS is a ``control.refused`` event (#1787, ASVS 16.3.4).

The fake servers make the bundled libpq refuse for real, so a libpq whose text changes fails here.
"""

from __future__ import annotations

import datetime as dt
import ipaddress
import locale
import os
import shutil
import socket
import ssl
import tempfile
import threading
import unittest
import uuid
from types import SimpleNamespace
from typing import Any, Optional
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
from backend.domain import request_outcomes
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
    """Answers the PostgreSQL SSLRequest with ``reply`` (None: stays silent), then serves TLS after ``b"S"``.

    ``direct`` serves TLS at once, as a server reached with ``sslnegotiation=direct``, without ALPN.
    ``signed_in`` answers the startup message over TLS with AuthenticationOk, without asking for a
    client certificate; ``ready`` adds ReadyForQuery, so the connection opens. ``fallback`` answers
    the SSLRequest with ``reply`` and a startup message without TLS with AuthenticationOk and
    ReadyForQuery, as a server that also accepts plain connections.
    """

    def __init__(self, test: unittest.TestCase, reply: Optional[bytes], cert_file: str, key_file: str, *,
                 tls_min: Optional[ssl.TLSVersion] = None, tls_max: Optional[ssl.TLSVersion] = None,
                 plain: bool = False, direct: bool = False, signed_in: bool = False,
                 ready: bool = False, fallback: bool = False) -> None:
        self.reply = reply
        self.plain = plain
        self.direct = direct
        self.signed_in = signed_in
        self.ready = ready
        self.fallback = fallback
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.load_cert_chain(cert_file, key_file)
        self.context.minimum_version = tls_min or ssl.TLSVersion.TLSv1_2
        if tls_max is not None:
            self.context.maximum_version = tls_max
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
                    if self.direct:
                        with self.context.wrap_socket(conn, server_side=True) as tls:
                            tls.recv(1)
                        continue
                    request = conn.recv(8)
                    if self.fallback and (request[4:8] != _SSL_REQUEST_CODE or self.reply == b"N"):
                        if request[4:8] == _SSL_REQUEST_CODE:
                            conn.sendall(b"N")
                            conn.recv(4096)
                        conn.sendall(_AUTHENTICATION_OK + _READY_FOR_QUERY)
                        while conn.recv(4096):
                            pass
                        continue
                    if self.reply is None:
                        self.stop.wait(3)
                        continue
                    conn.sendall(self.reply)
                    if self.plain:
                        while conn.recv(4096):  # unread client bytes at close would reset the reply
                            pass
                    elif self.reply == b"S":
                        with self.context.wrap_socket(conn, server_side=True) as tls:
                            tls.recv(8192)
                            if self.signed_in:
                                tls.sendall(_AUTHENTICATION_OK + (_READY_FOR_QUERY if self.ready else b""))
                                tls.recv(1)
                except (OSError, ssl.SSLError):
                    pass


def _missing_database(name: str) -> bytes:
    """The ErrorResponse a server sends for a missing database."""
    fields = b"".join(code + text.encode() + b"\0" for code, text in (
        (b"S", "FATAL"), (b"V", "FATAL"), (b"C", "3D000"), (b"M", f'database "{name}" does not exist')))
    body = fields + b"\0"
    return b"E" + (len(body) + 4).to_bytes(4, "big") + body


_AUTHENTICATION_OK = b"R" + (8).to_bytes(4, "big") + (0).to_bytes(4, "big")
_SSL_REQUEST_CODE = (80877103).to_bytes(4, "big")
_READY_FOR_QUERY = b"Z" + (5).to_bytes(4, "big") + b"I"
_MISSING_ALPN_DATABASE = _missing_database("ALPN")
_LOOKALIKE = "x failed: SSL error: certificate verify failed"


class DatabaseTlsCheckTests(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.object(security_events, "record")
        self.record = patcher.start()
        self.addCleanup(patcher.stop)
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        # libpq reads ~/.postgresql and PG* defaults; the developer's own must not change a case.
        clean = {name: value for name, value in os.environ.items() if not name.startswith("PG")}
        self.home = home.name
        environ = mock.patch.dict(os.environ, {**clean, "HOME": home.name}, clear=True)
        environ.start()
        self.addCleanup(environ.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        served = os.path.join(directory.name, "served")
        other = os.path.join(directory.name, "other")
        os.mkdir(served)
        os.mkdir(other)
        self.cert, self.key = self_signed(served)
        self.untrusted_root, self.untrusted_key = self_signed(other)
        client = os.path.join(directory.name, "client")
        os.mkdir(client)
        self.client_cert, client_key = self_signed(client)
        os.chmod(client_key, 0o600)
        self.client = f"sslcert={self.client_cert} sslkey={client_key}"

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
        tls12, tls13 = ssl.TLSVersion.TLSv1_2, ssl.TLSVersion.TLSv1_3
        cases: tuple[tuple[str, Optional[bytes], str, str, str, str, dict[str, Any]], ...] = (
            ("untrusted certificate", b"S", self.cert, self.key, self.untrusted_root, "", {}),
            ("server refuses TLS", b"N", self.cert, self.key, self.cert, "", {}),
            ("another host name", b"S", self.cert, self.key, self.cert, "host=localhost hostaddr=127.0.0.1", {}),
            ("server below the connection's minimum", b"S", self.cert, self.key, self.cert,
             "ssl_min_protocol_version=TLSv1.3", {"tls_max": tls12}),
            ("server above the connection's maximum", b"S", self.cert, self.key, self.cert,
             "ssl_max_protocol_version=TLSv1.2", {"tls_min": tls13}),
            ("direct TLS to a plain server", b"E\x00\x00\x00\x08junk", self.cert, self.key, self.cert, "sslnegotiation=direct",
             {"plain": True}),
            ("revoked certificate", b"S", leaf, leaf_key, ca, f"sslcrl={crl}", {}),
            ("direct TLS without ALPN", None, self.cert, self.key, self.cert, "sslnegotiation=direct",
             {"direct": True}),
            ("server never asks for the required client certificate", b"S", self.cert, self.key, self.cert,
             f"{self.client} sslcertmode=require", {"signed_in": True}),
        )
        for name, reply, cert, key, root, extra, bounds in cases:
            with self.subTest(name):
                self.record.reset_mock()
                self.connect(self.conninfo(_FakeServer(self, reply, cert, key, **bounds), root, extra))
                self.assert_tls_event()

    def test_an_abandoned_attempt_closes_its_socket(self) -> None:
        connect_start = psycopg.pq.PGconn.connect_start
        started: list[Any] = []

        def recorded(conninfo: bytes) -> Any:
            started.append(connect_start(conninfo))
            return started[-1]

        conninfo = self.conninfo(_FakeServer(self, None, self.cert, self.key), self.cert)
        with mock.patch.object(tls_check.pq, "PGconn", SimpleNamespace(connect_start=recorded)):
            attempt = tls_check._polled_connect(conninfo)
            next(attempt)
        self.assertNotEqual(started[0].status, psycopg.pq.ConnStatus.BAD)
        attempt.close()
        self.assertEqual(started[0].status, psycopg.pq.ConnStatus.BAD)

    def test_other_connection_failures_are_no_events(self) -> None:
        with socket.create_server(("127.0.0.1", 0)) as unused:
            closed_port = unused.getsockname()[1]
        tls12 = ssl.TLSVersion.TLSv1_2
        cases: tuple[tuple[str, Optional[bytes], str, str, dict[str, Any]], ...] = (
            ("verified, then the server hangs up", b"S", self.cert, "", {}),
            ("TLS 1.2 server within the connection's bounds", b"S", self.cert, "ssl_min_protocol_version=TLSv1.2",
             {"tls_max": tls12}),
            ("server error during the TLS request", b"E", self.cert, "", {}),
            ("server closes before replying", b"", self.cert, "", {}),
            ("server stays silent", None, self.cert, "", {}),
            ("root file missing", b"S", "/nonexistent/root.crt", "", {}),
            ("root file missing in a directory named ALPN", b"S", "/nonexistent/ALPN/root.crt", "", {}),
            ("client certificate allowed, not asked for", b"S", self.cert, f"{self.client} sslcertmode=allow",
             {"signed_in": True}),
            ("no database named ALPN, without TLS", _MISSING_ALPN_DATABASE, self.cert, "sslmode=disable dbname=ALPN",
             {"plain": True}),
            ("no database named like a TLS refusal, without TLS", _missing_database(_LOOKALIKE), self.cert,
             f"sslmode=disable dbname='{_LOOKALIKE}'", {"plain": True}),
        )
        for name, reply, root, extra, bounds in cases:
            with self.subTest(name):
                self.record.reset_mock()
                self.connect(self.conninfo(_FakeServer(self, reply, self.cert, self.key, **bounds), root, extra))
                self.record.assert_not_called()
        self.connect(f"host=127.0.0.1 port={closed_port} sslmode=verify-full sslrootcert={self.cert}")
        self.record.assert_not_called()

    def test_a_refused_address_is_recorded_when_the_next_one_connects(self) -> None:
        refused = _FakeServer(self, b"S", self.untrusted_root, self.untrusted_key)
        following = _FakeServer(self, b"S", self.cert, self.key, signed_in=True, ready=True)
        with tls_check.connect(f"host=127.0.0.1,127.0.0.1 port={refused.port},{following.port} dbname=prks "
                               f"user=prks sslmode=verify-full sslrootcert={self.cert} connect_timeout=2",
                               actor="U-1", library="L-1") as conn:
            self.assertEqual(conn.info.port, following.port)
        self.assert_tls_event("U-1", "L-1")

    def test_a_refused_handshake_counts_when_libpq_retries_without_tls(self) -> None:
        os.mkdir(os.path.join(self.home, ".postgresql"))
        shutil.copy(self.untrusted_root, os.path.join(self.home, ".postgresql", "root.crt"))
        cases: tuple[tuple[str, str, dict[str, Any], int], ...] = (
            ("untrusted certificate, sslmode=prefer", "sslmode=prefer", {}, 1),
            ("server below the minimum, sslmode=prefer", "sslmode=prefer ssl_min_protocol_version=TLSv1.3",
             {"tls_max": ssl.TLSVersion.TLSv1_2}, 1),
            ("server without TLS, sslmode=prefer", "sslmode=prefer", {"reply": b"N"}, 0),
            ("plain connection", "sslmode=disable", {}, 0),
        )
        for name, extra, options, events in cases:
            with self.subTest(name):
                self.record.reset_mock()
                server = _FakeServer(self, options.pop("reply", b"S"), self.cert, self.key, fallback=True, **options)
                with tls_check.connect(f"host=127.0.0.1 port={server.port} dbname=prks user=prks connect_timeout=2 "
                                       f"{extra}", actor="U-1", library="L-1") as conn:
                    self.assertFalse(conn.pgconn.ssl_in_use)
                if events:
                    self.assert_tls_event("U-1", "L-1")
                else:
                    self.record.assert_not_called()

    def test_one_connect_records_one_event_for_every_refused_address(self) -> None:
        first, second = (_FakeServer(self, b"N", self.cert, self.key) for _ in range(2))
        self.connect(f"host=127.0.0.1,127.0.0.1 port={first.port},{second.port} dbname=prks user=prks "
                     f"sslmode=verify-full sslrootcert={self.cert} connect_timeout=2")
        self.assert_tls_event()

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
        self.record.reset_mock()
        ctx = SimpleNamespace(user_id="U-1", library_id="L-1")
        with self.assertRaises(DatabaseError):
            with request_outcomes.held(database, ctx, "key"):  # type: ignore[arg-type]
                pass
        self.assert_tls_event("U-1", "L-1")

    def test_backup_and_restore_side_connections_name_their_ids_once_per_run(self) -> None:
        from backend.domain.maintenance import backup, restore

        conninfo = self.conninfo(_FakeServer(self, b"N", self.cert, self.key), self.cert)
        run, library = uuid.uuid4(), str(uuid.uuid4())
        lease = backup._Lease(conninfo, library, run, 0, originator="U-1")
        for first, second in ((lease.tick, None), (None, lease.tick)):
            with self.subTest(lease_first=first is not None):
                self.record.reset_mock()
                with tls_check.tls_failures_once(set()):
                    for step in (first, lambda: backup._fail_run(conninfo, library, run, "io", "x", "U-1"), second):
                        if step is None:
                            continue
                        try:
                            step()
                        except psycopg.OperationalError:
                            pass
                self.assert_tls_event("U-1", library)
        self.record.reset_mock()
        with self.assertRaises(psycopg.OperationalError):
            with restore._side_connection(conninfo, "U-2", library):
                pass
        self.assert_tls_event("U-2", library)

    def test_the_worker_listener_records_one_event_per_outage(self) -> None:
        from backend.jobs import worker

        conninfo = self.conninfo(_FakeServer(self, b"N", self.cert, self.key), self.cert)
        attempts = threading.Semaphore(0)
        connect = worker._Listener._connect

        def counted(listener: worker._Listener) -> psycopg.Connection[Any]:
            attempts.release()
            return connect(listener)

        with mock.patch.object(worker._Listener, "_connect", counted):
            listener = worker._Listener(conninfo, threading.Event(), retry=0.01)
            listener.start()
            for _ in range(4):
                self.assertTrue(attempts.acquire(timeout=10))
            listener.close()
        self.assert_tls_event()

    def test_a_process_keeps_libpq_messages_untranslated(self) -> None:
        self.assertEqual(locale.setlocale(locale.LC_MESSAGES), "C")


if __name__ == "__main__":
    unittest.main()
