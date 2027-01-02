"""The shared outbound client (``backend.runtime.outbound``) against local test servers.

No test leaves this host: an HTTPS connection to a provider reaches a local
plain-HTTP server, and its TLS handshake does nothing.
"""

from __future__ import annotations

import ast
import asyncio
import http.client
import io
import socket
import threading
import time
import unittest
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any, Iterator, Optional
from unittest import mock

from backend.domain.works import video_details
from backend.media import person_image
from backend.runtime import outbound

PROVIDER = "provider.example"
_ROOT = Path(__file__).resolve().parents[1]
_CLIENT_MODULES = {"http.client", "urllib.request", "requests", "httpx", "urllib3", "aiohttp", "pycurl"}


def _service(**overrides: Any) -> outbound.Service:
    options: dict[str, Any] = dict(hosts=(PROVIDER,), timeout_seconds=2, max_answer_bytes=1024, concurrency=2,
                                   accept="application/json", user_agent="PRKS test")
    options.update(overrides)
    return outbound.Service("Test provider", **options)


class LocalServer:
    """Answers each connection with the next scripted reply; records each request head."""

    def __init__(self, test: unittest.TestCase, *replies: bytes, trickle: float = 0.0) -> None:
        self._listener = socket.create_server(("127.0.0.1", 0))
        self.address = self._listener.getsockname()
        self.requests: list[bytes] = []
        self._replies = list(replies)
        self._trickle = trickle
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()
        test.addCleanup(self.close)

    def _serve(self) -> None:
        for reply in self._replies:
            try:
                conn, _ = self._listener.accept()
            except OSError:
                return
            with conn:
                head = b""
                while b"\r\n\r\n" not in head:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    head += chunk
                self.requests.append(head)
                try:
                    if self._trickle:
                        for index in range(len(reply)):
                            conn.sendall(reply[index:index + 1])
                            time.sleep(self._trickle)
                    else:
                        conn.sendall(reply)
                except OSError:
                    pass

    def close(self) -> None:
        # Wakes an accept() that no request came to.
        with suppress(OSError):
            self._listener.shutdown(socket.SHUT_RDWR)
        self._listener.close()
        self._thread.join(5)


def _answer(status: str, body: bytes = b"", *headers: str) -> bytes:
    head = [f"HTTP/1.1 {status}", "Content-Type: application/json", f"Content-Length: {len(body)}",
            "Connection: close", *headers]
    return ("\r\n".join(head) + "\r\n\r\n").encode() + body


class _Cleartext:
    """A TLS socket in name only: the handshake does nothing."""

    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock

    def __getattr__(self, name: str) -> Any:
        return getattr(self._sock, name)

    def do_handshake(self) -> None:
        pass


class _NoTLS:
    def wrap_socket(self, sock: socket.socket, **kwargs: Any) -> _Cleartext:
        return _Cleartext(sock)


@contextmanager
def _reaching(server: Optional[LocalServer], names: Optional[dict[str, list[str]]] = None) -> Iterator[list[str]]:
    """Every HTTPS connection reaches ``server`` in plain HTTP; yields the hosts asked for.

    ``names`` gives hosts the addresses the client's check sees before it connects.
    """
    hosts: list[str] = []

    class Plain(http.client.HTTPConnection):
        def __init__(self, host: str, *, context: object = None, **kwargs: Any) -> None:
            super().__init__(host, **kwargs)
            hosts.append(host)

    def connect(address: Any, deadline: float, check: Any = lambda records: records) -> socket.socket:
        check([(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 443)) for ip in (names or {}).get(address[0], [])])
        if server is None:
            raise AssertionError("no connection was expected")
        return socket.create_connection(server.address, outbound.remaining(deadline))

    with mock.patch("http.client.HTTPSConnection", Plain), \
            mock.patch.object(outbound, "_open_socket", connect), \
            mock.patch.object(outbound, "_tls_context", _NoTLS), \
            mock.patch("urllib.request.getproxies", return_value={}):
        yield hosts


class FetchTests(unittest.TestCase):
    def test_a_url_the_service_may_not_send_opens_no_connection(self) -> None:
        service = _service()
        refused = [
            "http://provider.example/x", "https://other.example/x", "https://provider.example.evil/x",
            "https://provider.example:8443/x", "https://user@provider.example/x", "file:///etc/passwd",
            "https://provider.example/" + "a" * (outbound.MAX_URL_BYTES - 25 + 1),
            "https://provider.example/\ud800",
        ]
        with _reaching(None) as hosts:
            for url in refused:
                with self.subTest(url=url[:60]), self.assertRaises(ValueError):
                    outbound.fetch(service, url)
        self.assertEqual(hosts, [])

    def test_the_longest_url_is_sent(self) -> None:
        url = "https://provider.example/" + "a" * (outbound.MAX_URL_BYTES - 25)
        self.assertEqual(len(url.encode()), outbound.MAX_URL_BYTES)
        server = LocalServer(self, _answer("200 OK", b"{}"))
        with _reaching(server):
            self.assertEqual(outbound.fetch(_service(), url), b"{}")

    def test_the_request_carries_only_its_own_fields(self) -> None:
        server = LocalServer(self, _answer("200 OK", b"{}"))
        with _reaching(server) as hosts:
            outbound.fetch(_service(), "https://provider.example/works/x")
        self.assertEqual(hosts, [PROVIDER])
        lines = server.requests[0].decode().split("\r\n")
        self.assertEqual(lines[0], "GET /works/x HTTP/1.1")
        names = sorted(line.split(":", 1)[0].lower() for line in lines[1:] if line)
        self.assertEqual(names, ["accept", "accept-encoding", "connection", "host", "user-agent"])

    def test_a_redirect_is_not_followed(self) -> None:
        server = LocalServer(self, _answer("302 Found", b"", "Location: https://provider.example/next"),
                             _answer("200 OK", b"{}"))
        with _reaching(server), self.assertRaises(OSError) as caught:
            outbound.fetch(_service(), "https://provider.example/first")
        self.assertIn("302", str(caught.exception))
        self.assertEqual(len(server.requests), 1)

    def test_status_codes(self) -> None:
        server = LocalServer(self, _answer("404 Not Found"), _answer("503 Service Unavailable"))
        with _reaching(server):
            self.assertIsNone(outbound.fetch(_service(), "https://provider.example/missing"))
            with self.assertRaises(OSError):
                outbound.fetch(_service(), "https://provider.example/busy")

    def test_an_answer_over_the_bound_is_refused(self) -> None:
        service = _service(max_answer_bytes=16)
        server = LocalServer(self, _answer("200 OK", b"x" * 16), _answer("200 OK", b"x" * 17),
                             b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n" + b"y" * 4096)
        with _reaching(server):
            self.assertEqual(outbound.fetch(service, "https://provider.example/a"), b"x" * 16)
            with self.assertRaises(OSError):
                outbound.fetch(service, "https://provider.example/b")
            with self.assertRaises(OSError):
                outbound.fetch(service, "https://provider.example/c")

    def test_a_large_answer_is_read_in_pieces(self) -> None:
        body = bytes(range(256)) * 3
        server = LocalServer(self, _answer("200 OK", body, "Last-Modified: Fri, 30 Oct 2026 23:09:26 GMT"))
        with _reaching(server), outbound.opened(_service(), "https://provider.example/file") as answer:
            assert answer is not None
            self.assertEqual((answer.length, answer.modified), (768, "Fri, 30 Oct 2026 23:09:26 GMT"))
            pieces = []
            while piece := answer.read(500):
                pieces.append(piece)
                self.assertEqual(answer.position, sum(map(len, pieces)))
        self.assertEqual(([len(piece) for piece in pieces], b"".join(pieces)), ([500, 268], body))

    def test_an_answer_in_pieces_is_refused_past_the_bound_and_when_it_is_cut_off(self) -> None:
        cut = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n" + b"x" * 8
        endless = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n" + b"y" * 4096
        for reply, reason in ((cut, "cut off"), (endless, "too large")):
            with self.subTest(reason), _reaching(LocalServer(self, reply)), \
                    self.assertRaisesRegex(OSError, reason), \
                    outbound.opened(_service(max_answer_bytes=64), "https://provider.example/file") as answer:
                assert answer is not None
                while answer.read(16):
                    pass

    def test_a_trickling_answer_stops_at_the_deadline(self) -> None:
        # Each byte arrives well inside the per-read timeout, so only a total deadline ends the read.
        reply = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n" + b" " * 40
        server = LocalServer(self, reply, trickle=0.05)
        started = time.monotonic()
        with _reaching(server), self.assertRaises(OSError):
            outbound.fetch(_service(timeout_seconds=0.5), "https://provider.example/slow")
        self.assertLess(time.monotonic() - started, 2)

    def test_an_answer_that_goes_silent_ends_long_before_the_deadline(self) -> None:
        done = threading.Event()
        self.addCleanup(done.set)

        class Silent(LocalServer):
            def _serve(self) -> None:
                conn, _ = self._listener.accept()
                with conn:
                    conn.recv(65536)
                    conn.sendall(_answer("200 OK", b"x" * 900)[:-300])
                    done.wait(10)

        started = time.monotonic()
        with _reaching(Silent(self)), mock.patch.object(outbound, "SILENCE_SECONDS", 0.2), \
                self.assertRaises(OSError):
            outbound.fetch(_service(timeout_seconds=60), "https://provider.example/silent")
        self.assertLess(time.monotonic() - started, 5)

    def test_a_broken_answer_is_an_os_error(self) -> None:
        opener = mock.Mock()
        broken = io.BytesIO(b"")
        broken.read = mock.Mock(side_effect=http.client.IncompleteRead(b"{"))  # type: ignore[method-assign]
        headers = http.client.HTTPMessage()
        headers["Content-Type"] = "application/json"
        broken.headers = headers  # type: ignore[attr-defined]
        opener.open.return_value.__enter__ = mock.Mock(return_value=broken)
        opener.open.return_value.__exit__ = mock.Mock(return_value=False)
        with mock.patch("urllib.request.build_opener", return_value=opener):
            with self.assertRaises(OSError):
                outbound.fetch(_service(), "https://provider.example/x")
            opener.open.side_effect = http.client.BadStatusLine("HTTP/9")
            with self.assertRaises(OSError):
                outbound.fetch(_service(), "https://provider.example/x")
        self.assertLessEqual(opener.open.call_args.kwargs["timeout"], 2)

    def test_a_download_follows_only_the_redirects_of_its_service(self) -> None:
        service = _service(accept="application/pdf", redirect_to=".provider.example")
        there = _answer("302 Found", b"", "Location: https://ia1.provider.example/f.pdf")
        pdf = b"HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: 5\r\nConnection: close\r\n\r\n%PDF-"
        server = LocalServer(self, there, pdf)
        with _reaching(server) as hosts, \
                outbound.download(service, "https://provider.example/f.pdf") as body:
            self.assertEqual((body.length, body.read(99), body.read(99)), (5, b"%PDF-", b""))
        self.assertEqual(hosts, [PROVIDER, "ia1.provider.example"])
        self.assertTrue(server.requests[1].startswith(b"GET /f.pdf "))

        for location in ("https://evil.example/f.pdf", "https://evilprovider.example/f.pdf", "http://ia1.provider.example/f.pdf",
                         "https://u@ia1.provider.example/f.pdf", "https://ia1.provider.example:8443/f.pdf", "file:///etc/passwd"):
            answer = _answer("302 Found", b"", "Location: " + location)
            with self.subTest(location=location), _reaching(LocalServer(self, answer)) as hosts, self.assertRaises(OSError):
                with outbound.download(service, "https://provider.example/f.pdf"):
                    self.fail("opened")
            self.assertEqual(hosts, [PROVIDER])
        with _reaching(LocalServer(self, *[there] * 4)) as hosts, self.assertRaises(OSError):
            with outbound.download(service, "https://provider.example/f.pdf"):
                self.fail("opened")
        self.assertEqual(len(hosts), 3)

    def test_a_download_needs_the_right_answer_and_reports_a_broken_one(self) -> None:
        service = _service(accept="application/pdf", redirect_to=".provider.example")
        head = b"HTTP/1.1 200 OK\r\nConnection: close\r\n"
        for refused in (_answer("404 Not Found"), _answer("200 OK", b"%PDF-"), head + b"Content-Type: application/pdf\r\n\r\n%PDF-"):
            with self.subTest(refused=refused), _reaching(LocalServer(self, refused)), self.assertRaises(OSError):
                with outbound.download(service, "https://provider.example/f.pdf"):
                    self.fail("opened")
        slow = head + b"Content-Type: application/pdf\r\nContent-Length: 900\r\n\r\n" + b"x" * 900
        with _reaching(LocalServer(self, slow, trickle=0.02)), self.assertRaises(outbound.DownloadBroken):
            with outbound.download(_service(accept="application/pdf", timeout_seconds=4), "https://provider.example/f.pdf") as body:
                while body.read(900):
                    pass
                self.fail("ended")

    def test_the_size_of_a_file_is_asked_for_without_the_file(self) -> None:
        found = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n%s\r\n"
        for reply, size in (((found % "Content-Length: 2201700\r\n").encode(), 2201700), ((found % "").encode(), 0),
                            (_answer("404 Not Found"), None)):
            server = LocalServer(self, reply)
            with self.subTest(size=size), _reaching(server):
                self.assertEqual(outbound.length(_service(), "https://provider.example/x"), size)
            self.assertTrue(server.requests[0].startswith(b"HEAD /x "))

    def test_through_a_proxy_tls_checks_the_service_host(self) -> None:
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        requests: list[bytes] = []

        def proxy() -> None:
            conn, _ = listener.accept()
            with conn:
                requests.append(conn.recv(65536))
                conn.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                conn.recv(1)

        thread = threading.Thread(target=proxy, daemon=True)
        thread.start()
        server_hostnames: list[str] = []

        def start_tls(_watchdog: object, _context: object, sock: socket.socket, server_hostname: str,
                      _silence: float) -> None:
            server_hostnames.append(server_hostname)
            sock.close()
            raise OSError("no TLS in this test")

        proxy_url = "http://127.0.0.1:%d" % listener.getsockname()[1]
        with mock.patch("urllib.request.getproxies", return_value={"https": proxy_url}), \
                mock.patch("urllib.request.proxy_bypass", return_value=False), \
                mock.patch.object(outbound.SocketDeadlineWatchdog, "start_tls", start_tls):
            with self.assertRaises(OSError):
                outbound.fetch(_service(), "https://provider.example/works/x")
        thread.join(5)
        self.assertTrue(requests[0].startswith(b"CONNECT provider.example:443 "))
        self.assertEqual(server_hostnames, [PROVIDER])


    def test_another_content_type_is_refused(self) -> None:
        body = b'{"title": "T"}'
        reply = (b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n"
                 % len(body)) + body
        server = LocalServer(self, reply)
        with _reaching(server), self.assertRaises(OSError) as caught:
            outbound.fetch(_service(), "https://provider.example/x")
        self.assertIn("text/plain", str(caught.exception))
        server = LocalServer(self, _answer("200 OK", body).replace(
            b"application/json", b"application/json; charset=utf-8"))
        with _reaching(server):
            self.assertEqual(outbound.fetch(_service(), "https://provider.example/x"), body)


PUBLIC, PRIVATE, TAILNET = "93.184.215.14", "192.168.1.9", "100.100.4.4"


class VisitTests(unittest.TestCase):
    def test_only_a_site_on_the_web_is_an_address(self) -> None:
        for url in ("http://site.example/", "https://site.example:8443/", "https://me@site.example/", "https://localhost/",
                    "https://127.0.0.1/", "https://[::1]/", "https://2130706433/", "https://a..example/", "file:///etc/passwd",
                    "https://site.example;frame-src/", "javascript:alert(1)", "https://site.example/" + "a" * 2048,
                    "https://site.example/" + "é" * 400):
            with self.subTest(url=url[:50]), self.assertRaises(ValueError):
                outbound.site_url(url)
        self.assertEqual(outbound.site_url('https://Bücher.example/a "{id}"?q=é#part'),
                         "https://xn--bcher-kva.example/a%20%22%7Bid%7D%22?q=%C3%A9")

    def test_an_address_that_is_not_public_gets_no_request(self) -> None:
        for ip in (PRIVATE, TAILNET, "127.0.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:192.168.1.9", "0.0.0.0"):
            server = LocalServer(self, _answer("200 OK"))
            # One private address among public ones is enough: the browser or a second lookup could take it.
            with self.subTest(ip=ip), _reaching(server, {"site.example": [PUBLIC, ip]}), self.assertRaises(outbound.NotPublic):
                outbound.visit(_service(), "https://site.example/", types=("application/json",))
            self.assertEqual(server.requests, [])

    def test_the_owners_network_is_for_the_named_host_and_never_this_machine(self) -> None:
        for ip in (PRIVATE, TAILNET, "fd00::1"):
            with self.subTest(ip=ip), _reaching(LocalServer(self, _answer("200 OK", b"{}")), {"site.example": [ip]}):
                self.assertEqual(outbound.visit(_service(), "https://site.example/", types=("application/json",), own_network="site.example").body, b"{}")
        for host, ip in (("other.example", PRIVATE), ("site.example", "127.0.0.1"), ("site.example", "169.254.169.254")):
            with self.subTest(host=host, ip=ip), _reaching(LocalServer(self), {host: [ip]}), \
                    self.assertRaises(outbound.NotPublic):
                outbound.visit(_service(), f"https://{host}/", types=("application/json",), own_network="site.example")

    def test_each_redirect_is_checked_again(self) -> None:
        names = {"site.example": [PUBLIC], "www.site.example": [PUBLIC], "inside.example": [PRIVATE]}
        server = LocalServer(self, _answer("302 Found", b"", "Location: https://www.site.example/v/1"),
                             _answer("200 OK", b"{}", "X-Frame-Options: DENY"))
        with _reaching(server, names):
            answer = outbound.visit(_service(), "https://site.example/v", types=("application/json",))
        self.assertEqual((answer.url, answer.status, answer.headers["X-Frame-Options"]),
                         ("https://www.site.example/v/1", 200, "DENY"))
        for location, error in (("https://inside.example/", outbound.NotPublic), ("http://site.example/", OSError),
                                ("https://site.example/loop", OSError)):
            server = LocalServer(self, *[_answer("302 Found", b"", f"Location: {location}")] * 4)
            with self.subTest(location=location), _reaching(server, names), self.assertRaises(error):
                outbound.visit(_service(), "https://site.example/", types=("application/json",))

    def test_an_error_page_and_the_start_of_a_long_page_are_answers(self) -> None:
        with _reaching(LocalServer(self, _answer("404 Not Found", b"no")), {"site.example": [PUBLIC]}):
            self.assertEqual(outbound.visit(_service(), "https://site.example/", types=("application/json",)).status, 404)
        with _reaching(LocalServer(self, _answer("200 OK", b"x" * 5000)), {"site.example": [PUBLIC]}):
            self.assertEqual(len(outbound.visit(_service(), "https://site.example/", types=("application/json",)).body), 1024)

    def test_a_body_of_another_type_is_not_read(self) -> None:
        with _reaching(LocalServer(self, _answer("200 OK", b"{}")), {"site.example": [PUBLIC]}):
            answer = outbound.visit(_service(), "https://site.example/", types=("text/html",))
        self.assertEqual((answer.status, answer.body), (200, b""))


class DeadlineTests(unittest.TestCase):
    def test_a_name_lookup_that_does_not_answer_stops_at_the_deadline(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)

        def stalled(*args: Any, **kwargs: Any) -> Any:
            release.wait(10)
            return []

        started = time.monotonic()
        with self.assertRaises(OSError):
            outbound.resolve("provider.example", 443, started + 0.2, stalled)
        self.assertLess(time.monotonic() - started, 1)

    def test_every_address_shares_one_deadline(self) -> None:
        records = [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, 443))
                   for address in ("192.0.2.1", "192.0.2.2", "192.0.2.3")]
        timeouts: list[float] = []

        class Unanswered:
            def __init__(self, *args: Any) -> None:
                self._timeout = 0.0

            def settimeout(self, timeout: float) -> None:
                self._timeout = timeout
                timeouts.append(timeout)

            def connect(self, sockaddr: Any) -> None:
                time.sleep(self._timeout)
                raise TimeoutError("timed out")

            def close(self) -> None:
                pass

        started = time.monotonic()
        with mock.patch.object(outbound, "resolve", return_value=records), \
                mock.patch.object(outbound.socket, "socket", Unanswered), self.assertRaises(OSError):
            outbound._open_socket(("provider.example", 443), started + 0.4)
        self.assertLess(time.monotonic() - started, 0.7)
        self.assertLessEqual(sum(timeouts), 0.45)


    def test_an_address_family_without_a_socket_falls_through_to_the_next(self) -> None:
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        records = [(socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("::1", 443, 0, 0)),
                   (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", listener.getsockname())]
        real = socket.socket

        def no_ipv6(family: int, *args: Any) -> socket.socket:
            if family == socket.AF_INET6:
                raise OSError("Address family not supported by protocol")
            return real(family, *args)

        with mock.patch.object(outbound, "resolve", return_value=records), \
                mock.patch.object(outbound.socket, "socket", no_ipv6):
            sock = outbound._open_socket(("provider.example", 443), time.monotonic() + 2)
        self.addCleanup(sock.close)
        self.assertEqual(sock.getpeername(), listener.getsockname())

    def test_a_lookup_thread_that_cannot_start_gives_its_place_back(self) -> None:
        with mock.patch.object(outbound.threading.Thread, "start", side_effect=RuntimeError("can't start new thread")):
            for _ in range(outbound.RESOLVING + 1):
                with self.assertRaises(OSError):
                    outbound.resolve("provider.example", 443, time.monotonic() + 0.2, socket.getaddrinfo)
        answer = [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("192.0.2.1", 443))]
        self.assertEqual(outbound.resolve("provider.example", 443, time.monotonic() + 2, lambda *a, **k: answer),
                         answer)


class SlotTests(unittest.TestCase):
    def test_a_full_service_waits_until_the_slot_wait_bound_then_sends_nothing(self) -> None:
        service = _service(concurrency=1)
        held, release = threading.Event(), threading.Event()
        self.enterContext(mock.patch.object(outbound, "SLOT_WAIT_SECONDS", 0.3))

        def hold() -> None:
            with service.slot():
                held.set()
                release.wait(10)

        holder = threading.Thread(target=hold, daemon=True)
        holder.start()
        self.assertTrue(held.wait(5))
        started = time.monotonic()
        with _reaching(None) as hosts, self.assertRaises(outbound.Busy):
            outbound.fetch(service, "https://provider.example/x")
        self.assertGreaterEqual(time.monotonic() - started, 0.25)
        self.assertEqual(hosts, [])
        release.set()
        holder.join(5)
        server = LocalServer(self, _answer("200 OK", b"{}"))
        with _reaching(server):
            self.assertEqual(outbound.fetch(service, "https://provider.example/x"), b"{}")

    def test_a_waiting_request_takes_the_slot_when_it_frees(self) -> None:
        service = _service(concurrency=1, timeout_seconds=5)
        held, release = threading.Event(), threading.Event()

        def hold() -> None:
            with service.slot():
                held.set()
                release.wait(10)

        holder = threading.Thread(target=hold, daemon=True)
        holder.start()
        self.assertTrue(held.wait(5))
        threading.Timer(0.2, release.set).start()
        server = LocalServer(self, _answer("200 OK", b"{}"))
        with _reaching(server):
            self.assertEqual(outbound.fetch(service, "https://provider.example/x"), b"{}")
        holder.join(5)

    def test_the_deadline_starts_when_the_slot_is_held(self) -> None:
        service = _service(concurrency=1, timeout_seconds=0.5)
        held, release = threading.Event(), threading.Event()

        def hold() -> None:
            with service.slot():
                held.set()
                release.wait(10)

        holder = threading.Thread(target=hold, daemon=True)
        holder.start()
        self.assertTrue(held.wait(5))
        threading.Timer(0.6, release.set).start()
        with service.slot() as deadline:
            self.assertGreater(deadline - time.monotonic(), 0.4)
        holder.join(5)

    def test_a_failed_request_gives_its_slot_back(self) -> None:
        service = _service(concurrency=1)
        server = LocalServer(self, _answer("503 Service Unavailable"), _answer("503 Service Unavailable"))
        with _reaching(server):
            for _ in range(2):
                with self.assertRaises(OSError) as caught:
                    outbound.fetch(service, "https://provider.example/x")
                self.assertNotIsInstance(caught.exception, outbound.Busy)
        # One request per call: a failure is never retried.
        self.assertEqual(len(server.requests), 2)

    def test_a_full_image_service_fetches_nothing(self) -> None:
        images = outbound.Service("Remote images", timeout_seconds=0.2, max_answer_bytes=1024, concurrency=1,
                                  accept="image/*", user_agent="PRKS test")
        with mock.patch.object(outbound, "SLOT_WAIT_SECONDS", 0.2), images.slot(), \
                mock.patch.object(person_image, "IMAGES", images), \
                mock.patch.object(person_image, "_getaddrinfo") as resolve, \
                mock.patch.object(person_image, "_create_socket") as create:
            self.assertIsNone(person_image.fetch_and_prepare("https://example.com/a.jpg"))
        resolve.assert_not_called()
        create.assert_not_called()

    def test_requests_that_wait_or_send_hold_at_most_their_share_of_the_http_threads(self) -> None:
        outbound.share_workers(4)
        self.addCleanup(outbound.share_workers, 16)
        first, second, third = (_service(concurrency=1, timeout_seconds=10) for _ in range(3))
        release = threading.Event()
        self.addCleanup(release.set)
        holding = threading.Semaphore(0)

        def hold(service: outbound.Service) -> None:
            with service.slot():
                holding.release()
                release.wait(10)

        def wait_for(service: outbound.Service) -> None:
            holding.release()
            with service.slot():
                pass

        threads = [threading.Thread(target=hold, args=(first,), daemon=True),
                   threading.Thread(target=hold, args=(second,), daemon=True)]
        for thread in threads:
            thread.start()
        for _ in threads:
            self.assertTrue(holding.acquire(timeout=5))
        waiter = threading.Thread(target=wait_for, args=(first,), daemon=True)
        waiter.start()
        self.assertTrue(holding.acquire(timeout=5))
        time.sleep(0.2)
        started = time.monotonic()
        with _reaching(None) as hosts, self.assertRaises(outbound.Busy):
            outbound.fetch(third, "https://provider.example/x")
        self.assertLess(time.monotonic() - started, 0.2)
        self.assertEqual(hosts, [])
        release.set()
        for thread in (*threads, waiter):
            thread.join(5)
        server = LocalServer(self, _answer("200 OK", b"{}"))
        with _reaching(server):
            self.assertEqual(outbound.fetch(third, "https://provider.example/x"), b"{}")


class ShareTests(unittest.TestCase):
    def test_a_waiting_request_gets_the_place_a_request_thread_gives_back(self) -> None:
        share = outbound.Share(1)
        self.assertTrue(share.take_now())

        async def wait() -> bool:
            waiter = asyncio.ensure_future(share.take())
            await asyncio.sleep(0.05)
            waiting = not waiter.done()
            giver = threading.Thread(target=share.give)
            giver.start()
            await asyncio.wait_for(waiter, 5)
            giver.join(5)
            return waiting

        self.assertTrue(asyncio.run(wait()))
        self.assertFalse(share.take_now())
        share.give()
        self.assertTrue(share.take_now())

    def test_a_cancelled_wait_holds_no_place(self) -> None:
        share = outbound.Share(1)
        self.assertTrue(share.take_now())

        async def cancel(handed: bool) -> None:
            waiter = asyncio.ensure_future(share.take())
            await asyncio.sleep(0)
            if handed:
                share.give()  # the place is on its way to the waiter
            waiter.cancel()
            await asyncio.gather(waiter, return_exceptions=True)
            await asyncio.sleep(0)

        asyncio.run(cancel(handed=False))
        share.give()
        self.assertTrue(share.take_now())
        asyncio.run(cancel(handed=True))
        self.assertTrue(share.take_now())
        self.assertFalse(share.take_now())

    def test_a_request_that_holds_its_place_takes_none_for_its_fetches(self) -> None:
        share = outbound.share_workers(4)
        self.addCleanup(outbound.share_workers, 16)
        while share.take_now():
            pass
        service = _service(concurrency=1)
        with outbound.holding_share(), service.slot():
            pass
        with self.assertRaises(outbound.Busy), service.slot():
            pass


class OembedTests(unittest.TestCase):
    URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

    def test_the_answer_is_read_from_the_provider(self) -> None:
        server = LocalServer(self, _answer("200 OK", b'{"title": "T"}'))
        with _reaching(server) as hosts:
            self.assertEqual(video_details.video_details(self.URL), video_details.VideoDetails(title="T"))
        self.assertEqual(hosts, ["www.youtube.com"])
        self.assertTrue(server.requests[0].startswith(b"GET /oembed?format=json&url=https%3A%2F%2Fwww.youtube.com"))

    def test_a_redirect_is_not_followed(self) -> None:
        server = LocalServer(self, _answer("301 Moved", b"", "Location: https://www.youtube.com/elsewhere"),
                             _answer("200 OK", b'{"title": "T"}'))
        with _reaching(server):
            self.assertIsNone(video_details.video_details(self.URL))
        self.assertEqual(len(server.requests), 1)

    def test_an_endless_answer_is_bounded(self) -> None:
        body = b'{"title": "' + b"x" * video_details.SERVICES["youtube"].max_answer_bytes + b'"}'
        server = LocalServer(self, b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n" + body)
        with _reaching(server):
            self.assertIsNone(video_details.video_details(self.URL))



def _http_clients(source: str) -> set[str]:
    """The HTTP client modules ``source`` imports, and ``socket.create_connection`` when it calls it."""
    found: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names if alias.name in _CLIENT_MODULES)
        elif isinstance(node, ast.ImportFrom) and node.module:
            if node.module in _CLIENT_MODULES:
                found.add(node.module)
            found.update(f"{node.module}.{alias.name}" for alias in node.names
                         if f"{node.module}.{alias.name}" in _CLIENT_MODULES)
        elif isinstance(node, ast.Attribute) and node.attr == "create_connection" and \
                isinstance(node.value, ast.Name) and node.value.id == "socket":
            found.add("socket.create_connection")
    return found


class OutboundOwnerTests(unittest.TestCase):
    def test_the_routes_that_exist_to_fetch_wait_for_the_share(self) -> None:
        from backend.web.app import served_routes

        self.assertEqual({(one.method, one.pattern) for one in served_routes().routes if one.fetches}, {
            ("GET", "/api/remote-images"),
            ("GET", "/api/persons/{person_id}/profile-image"),
            ("POST", "/api/works/lookup"),
            ("POST", "/api/works/iiif-source"),
            ("PUT", "/api/works/{work_id}/iiif-source"),
            ("GET", "/api/works/{work_id}/iiif-search"),
            ("GET", "/api/assets/{asset_id}/iiif-picture"),
            ("GET", "/api/assets/{asset_id}/iiif-picture/small"),
            ("GET", "/api/assets/{asset_id}/iiif-picture/{level}/{column}/{row}"),
            ("PUT", "/api/assets/{asset_id}/iiif-picture/file"),
            ("POST", "/api/sources/describe"),
            ("POST", "/api/processing-items/from-source"),
            ("POST", "/api/works/video-details"),
            ("POST", "/api/player-sites"),
            ("POST", "/api/player-sites/check"),
        })

    def test_only_the_two_outbound_clients_open_http_connections(self) -> None:
        """A new outbound feature uses ``outbound.fetch`` or the image client, never its own HTTP client."""
        owners = {}
        for path in sorted((_ROOT / "backend").rglob("*.py")) + [_ROOT / "prks_app.py"]:
            clients = _http_clients(path.read_text(encoding="utf-8"))
            if clients:
                owners[path.relative_to(_ROOT).as_posix()] = clients
        self.assertEqual(sorted(owners), ["backend/media/person_image.py", "backend/runtime/outbound.py"])

    def test_the_scan_finds_each_way_to_reach_a_client(self) -> None:
        for source in ("import urllib.request", "from urllib import request", "from urllib.request import urlopen",
                       "import http.client as h", "from http import client", "import requests",
                       "from httpx import Client", "socket.create_connection(('h', 1))"):
            with self.subTest(source=source):
                self.assertTrue(_http_clients(source))
        for source in ("import urllib.parse", "from http import HTTPStatus", "import socket", "import json"):
            with self.subTest(source=source):
                self.assertFalse(_http_clients(source))


if __name__ == "__main__":
    unittest.main()
