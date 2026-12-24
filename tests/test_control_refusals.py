"""A security control that refuses an outbound connection records ``control.refused`` (#1787, ASVS 16.3.4)."""

from __future__ import annotations

import datetime as dt
import io
import os
import socket
import ssl
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest import mock

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.api import works as works_api
from backend.domain.objects import malware_scan
from backend.domain.objects.malware_scan import ClamdAddress, ClamdScanner, Verdict
from backend.domain.works import lookup
from backend.media import person_image
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event, Outcome
from backend.runtime.socket_deadline import SocketDeadlineWatchdog, certificate_refused


def _self_signed(directory: str) -> tuple[str, str]:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(days=1))
            .not_valid_after(now + dt.timedelta(days=30))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
            .sign(key, hashes.SHA256()))
    cert_file, key_file = os.path.join(directory, "cert.pem"), os.path.join(directory, "key.pem")
    with open(cert_file, "wb") as out:
        out.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(key_file, "wb") as out:
        out.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                    serialization.NoEncryption()))
    return cert_file, key_file


class _UntrustedServer:
    """A TLS listener for one handshake, with a certificate no system CA signed."""

    def __init__(self, test: unittest.TestCase) -> None:
        directory = tempfile.TemporaryDirectory()
        test.addCleanup(directory.cleanup)
        cert_file, key_file = _self_signed(directory.name)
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
            conn.settimeout(10)
            try:
                with self.context.wrap_socket(conn, server_side=True):
                    pass
            except (OSError, ssl.SSLError):
                pass
            return


class ControlRefusalTests(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.object(security_events, "record")
        self.record = patcher.start()
        self.addCleanup(patcher.stop)

    def assert_refused(self, reason: str) -> None:
        self.record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED, reason=reason)

    def test_certificate_refused_sees_the_error_inside_a_urllib_error(self) -> None:
        verify = ssl.SSLCertVerificationError("self-signed certificate")
        self.assertTrue(certificate_refused(verify))
        self.assertTrue(certificate_refused(urllib.error.URLError(verify)))
        self.assertFalse(certificate_refused(urllib.error.URLError(ConnectionRefusedError())))
        self.assertFalse(certificate_refused(ssl.SSLError("handshake failure")))
        self.assertFalse(certificate_refused(TimeoutError()))

    def test_a_clamd_certificate_that_fails_verification(self) -> None:
        server = _UntrustedServer(self)
        scanner = ClamdScanner(ClamdAddress("tls", host="127.0.0.1", port=server.port), 5)
        self.assertEqual(scanner.scan(io.BytesIO(b"x")).verdict, Verdict.UNAVAILABLE)
        self.assert_refused("clamd_tls")

    def test_a_clamd_that_does_not_answer_is_no_control_refusal(self) -> None:
        with socket.create_server(("127.0.0.1", 0)) as unused:
            port = unused.getsockname()[1]
        scanner = ClamdScanner(ClamdAddress("tls", host="127.0.0.1", port=port), 2)
        self.assertEqual(scanner.scan(io.BytesIO(b"x")).verdict, Verdict.UNAVAILABLE)
        self.record.assert_not_called()

    def test_a_tcp_clamd_name_that_resolves_off_this_host(self) -> None:
        scanner = ClamdScanner(ClamdAddress("tcp", host="clamd.test", port=3310), 2)
        off_host = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.10", 3310))]
        with mock.patch.object(malware_scan, "_resolve", return_value=off_host):
            self.assertEqual(scanner.scan(io.BytesIO(b"x")).verdict, Verdict.UNAVAILABLE)
        self.assert_refused("clamd_address")

    def test_a_lookup_service_certificate_that_fails_verification(self) -> None:
        def refused(_url: str) -> bytes:
            raise urllib.error.URLError(ssl.SSLCertVerificationError("unable to get local issuer certificate"))

        with self.assertRaises(lookup.LookupRefused):
            lookup.lookup("doi", "10.1000/xyz", refused)
        self.assert_refused("lookup_tls")

    def test_a_lookup_service_that_is_down_is_no_control_refusal(self) -> None:
        def down(_url: str) -> bytes:
            raise urllib.error.URLError(ConnectionRefusedError())

        with self.assertRaises(lookup.LookupRefused):
            lookup.lookup("doi", "10.1000/xyz", down)
        self.record.assert_not_called()

    def test_an_oembed_certificate_that_fails_verification(self) -> None:
        error = urllib.error.URLError(ssl.SSLCertVerificationError("certificate has expired"))
        with mock.patch.object(outbound._DeadlineHTTPSHandler, "https_open", side_effect=error), \
                mock.patch("urllib.request.getproxies", return_value={}):
            self.assertIsNone(works_api.fetch_youtube_oembed("https://www.youtube.com/watch?v=dQw4w9WgXcQ"))
        self.assert_refused("oembed_tls")

    def test_an_image_host_certificate_that_fails_verification(self) -> None:
        server = _UntrustedServer(self)
        sock = socket.create_connection(("127.0.0.1", server.port), timeout=5)
        self.addCleanup(sock.close)
        watchdog = SocketDeadlineWatchdog(time.monotonic() + 5)
        self.assertTrue(watchdog.arm(sock))
        self.addCleanup(watchdog.cancel)
        self.assertIsNone(person_image._wrap_tls(watchdog, sock, "localhost"))
        self.assert_refused("image_tls")


if __name__ == "__main__":
    unittest.main()
