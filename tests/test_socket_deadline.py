"""The absolute socket deadline (``backend.runtime.socket_deadline``)."""

from __future__ import annotations

import socket
import ssl
import threading
import time
import unittest
from unittest import mock

from backend.runtime.socket_deadline import SocketDeadlineWatchdog, client_tls_context


class ClientContextTests(unittest.TestCase):
    def test_the_floor_is_tls_1_2_and_a_tls_1_3_system_minimum_stays(self) -> None:
        for started_at, expected in ((ssl.TLSVersion.MINIMUM_SUPPORTED, ssl.TLSVersion.TLSv1_2),
                                     (ssl.TLSVersion.TLSv1_2, ssl.TLSVersion.TLSv1_2),
                                     (ssl.TLSVersion.TLSv1_3, ssl.TLSVersion.TLSv1_3)):
            with self.subTest(started_at=started_at):
                context = ssl.create_default_context()
                context.minimum_version = started_at
                with mock.patch("ssl.create_default_context", return_value=context):
                    self.assertEqual(client_tls_context().minimum_version, expected)
        context = client_tls_context()
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)


class WatchdogTests(unittest.TestCase):
    def stalled_peer(self) -> socket.socket:
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)
        accepted: list[socket.socket] = []
        threading.Thread(target=lambda: accepted.append(server.accept()[0]), daemon=True).start()
        self.addCleanup(lambda: [conn.close() for conn in accepted])
        sock = socket.create_connection(server.getsockname(), timeout=5)
        self.addCleanup(sock.close)
        return sock

    def test_a_socket_given_after_the_deadline_fired_is_shut(self) -> None:
        watchdog = SocketDeadlineWatchdog(time.monotonic() + 0.05)
        self.assertTrue(watchdog.arm(self.stalled_peer()))
        time.sleep(0.2)
        late = self.stalled_peer()
        self.assertFalse(watchdog.retarget(late))
        self.assertEqual(late.fileno(), -1)

    def test_a_stalled_tls_handshake_ends_at_the_deadline(self) -> None:
        sock = self.stalled_peer()
        watchdog = SocketDeadlineWatchdog(time.monotonic() + 0.5)
        self.addCleanup(watchdog.cancel)
        self.assertTrue(watchdog.arm(sock))
        started = time.monotonic()
        with self.assertRaises(OSError):
            watchdog.start_tls(client_tls_context(), sock, "localhost")
        self.assertLess(time.monotonic() - started, 0.9)

    def test_tls_after_the_deadline_never_starts(self) -> None:
        sock = self.stalled_peer()
        watchdog = SocketDeadlineWatchdog(time.monotonic() + 0.05)
        self.assertTrue(watchdog.arm(sock))
        time.sleep(0.2)
        with self.assertRaises(TimeoutError):
            watchdog.start_tls(client_tls_context(), self.stalled_peer(), "localhost")


if __name__ == "__main__":
    unittest.main()
