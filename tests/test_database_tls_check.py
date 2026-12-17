"""A PostgreSQL server that fails the TLS check is a ``control.refused`` event (#1787, ASVS 16.3.4)."""

from __future__ import annotations

import os
import socket
import ssl
import tempfile
import threading
import unittest
from typing import Optional
from unittest import mock

import psycopg

from backend.db import tls_check
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from tests.tls_certificate import self_signed


class _FakeServer:
    """Answers the PostgreSQL SSLRequest with ``reply``, then serves the TLS handshake on ``b"S"``."""

    def __init__(self, test: unittest.TestCase, reply: bytes, cert_file: str, key_file: str) -> None:
        self.reply = reply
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
                    conn.sendall(self.reply)
                    if self.reply == b"S":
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
        self.record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_tls")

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

    def test_a_server_that_does_not_answer_is_no_event(self) -> None:
        with socket.create_server(("127.0.0.1", 0)) as unused:
            port = unused.getsockname()[1]
        self.assertFalse(tls_check.server_fails_tls(
            f"host=127.0.0.1 port={port} sslmode=verify-full sslrootcert={self.cert}"))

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

    def test_a_failed_check_never_raises(self) -> None:
        with mock.patch.object(tls_check, "server_fails_tls", side_effect=RuntimeError("boom")):
            tls_check.record_tls_failure("host=127.0.0.1 sslmode=verify-full")
        self.record.assert_not_called()


if __name__ == "__main__":
    unittest.main()
