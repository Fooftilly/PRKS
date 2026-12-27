"""Checks a running PRKS behind the documented Caddy proxy (D4), from outside.

Run by scripts/ci/test_proxy_compose.sh. Standard library only: the CI host
runs it with ``python3 -I``.

``up`` checks the proxy with PRKS behind it: headers on every kind of answer,
the plain-HTTP redirect and refusals, request framing, and the TLS versions,
suites and key exchange. ``down`` checks the answer Caddy writes itself while
PRKS is unreachable. Each failed check is printed; the exit status is 1 if
any failed.
"""
from __future__ import annotations

import argparse
import gzip
import socket
import ssl
import sys
import time
import warnings
from dataclasses import dataclass
from typing import Optional, Union

HSTS = "max-age=31536000; includeSubDomains"
#: The headers every answer carries, from PRKS or from the proxy.
ANY_ANSWER = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
}
#: The policy the documented Caddyfile sends on the answers Caddy writes.
PROXY_POLICY = "default-src 'none'; frame-ancestors 'none'; sandbox"
TIMEOUT = 10
READ_SECONDS = 30
MAX_ANSWER_BYTES = 1 << 20


@dataclass(frozen=True)
class Alert:
    """A TLS alert the proxy sent, by OpenSSL's reason name."""

    reason: str


@dataclass
class Answer:
    status: int
    fields: list[tuple[str, str]]
    body: bytes

    def all(self, name: str) -> list[str]:
        return [value for key, value in self.fields if key == name]


class Checks:
    def __init__(self, args: argparse.Namespace) -> None:
        self.name: str = args.name
        self.address: str = args.address
        self.https_port: int = args.https_port
        self.http_port: int = args.http_port
        self.ca: str = args.ca
        self.failures: list[str] = []

    def check(self, ok: bool, what: str) -> None:
        print(("ok: " if ok else "FAIL: ") + what)
        if not ok:
            self.failures.append(what)

    # -- transport -------------------------------------------------------------------

    def context(self, *, alpn: Optional[list[str]] = None) -> ssl.SSLContext:
        ctx = ssl.create_default_context(cafile=self.ca)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        if alpn:
            ctx.set_alpn_protocols(alpn)
        return ctx

    def raw(self, data: bytes, *, tls: bool = True) -> tuple[bytes, bool]:
        """Send DATA on one connection; the bytes read, and whether the server closed it.

        A read timeout ends the read but is not a close. A peer that keeps
        sending past READ_SECONDS or MAX_ANSWER_BYTES fails the check.
        """
        sock: socket.socket = socket.create_connection(
            (self.address, self.https_port if tls else self.http_port), timeout=TIMEOUT
        )
        if tls:
            sock = self.context(alpn=["http/1.1"]).wrap_socket(sock, server_hostname=self.name)
        received = b""
        deadline = time.monotonic() + READ_SECONDS
        with sock:
            sock.sendall(data)
            try:
                while chunk := sock.recv(65536):
                    received += chunk
                    if len(received) > MAX_ANSWER_BYTES or time.monotonic() > deadline:
                        raise AssertionError(f"answer still arriving after {len(received)} bytes")
            except TimeoutError:
                return received, False
            except ConnectionResetError:
                pass
        return received, True

    def request(self, method: str, path: str, *, tls: bool = True, fields: tuple[tuple[str, str], ...] = (),
                body: bytes = b"") -> Answer:
        head = f"{method} {path} HTTP/1.1\r\nHost: {self.name}\r\nConnection: close\r\n"
        head += "".join(f"{key}: {value}\r\n" for key, value in fields)
        if body or method == "POST":
            head += f"Content-Length: {len(body)}\r\n"
        received, closed = self.raw(head.encode("latin-1") + b"\r\n" + body, tls=tls)
        # The request asks to close; a read that timed out may hold a cut answer.
        if not closed:
            raise AssertionError(f"{method} {path}: the server did not close the connection")
        answers = parse(received, head_only=method == "HEAD")
        if len(answers) != 1:
            raise AssertionError(f"{method} {path}: {len(answers)} answers")
        return answers[0]

    def handshake(self, *, version: ssl.TLSVersion, ciphers: str = "DEFAULT") -> Union[str, Alert]:
        """The negotiated suite, or the alert with which the proxy refuses the offer.

        The client offers old versions and weak suites too (security level 0),
        so a refusal is the proxy's, never the client's own.
        """
        ctx = self.context()
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            ctx.minimum_version = ctx.maximum_version = version
        ctx.set_ciphers(f"{ciphers}:@SECLEVEL=0")  # NOSONAR python:S5547 -- offers weak suites to prove the proxy refuses them
        try:
            with socket.create_connection((self.address, self.https_port), timeout=TIMEOUT) as sock:
                with ctx.wrap_socket(sock, server_hostname=self.name) as tls:
                    suite = tls.cipher()
                    return suite[0] if suite else ""
        except ssl.SSLError as exc:
            if str(exc.reason).startswith(("TLSV1_ALERT_", "SSLV3_ALERT_")):
                return Alert(str(exc.reason))
            raise

    # -- checks ----------------------------------------------------------------------

    def headers(self, answer: Answer, what: str, *, proxy: bool, hsts: bool) -> None:
        for name, value in ANY_ANSWER.items():
            self.check(answer.all(name) == [value], f"{what}: exactly one {name}: {value}")
        policies = answer.all("content-security-policy")
        self.check(len(policies) == 1 and "frame-ancestors 'none'" in policies[0],
                   f"{what}: exactly one Content-Security-Policy with frame-ancestors 'none'")
        if proxy:
            self.check(policies == [PROXY_POLICY], f"{what}: the proxy's sandboxed policy")
        expected = [HSTS] if hsts else []
        self.check(answer.all("strict-transport-security") == expected,
                   f"{what}: Strict-Transport-Security {'once' if hsts else 'absent'}")

    def up(self) -> None:
        # Without this field Caddy asks PRKS for gzip itself, unpacks the page and sends it chunked.
        page = self.request("GET", "/", fields=(("Accept-Encoding", "gzip"),))
        self.check(page.all("content-encoding") == ["gzip"], "HTTPS page: gzipped by PRKS, once")
        self.check(page.status == 200 and b"<html" in gzip.decompress(page.body).lower(),
                   "HTTPS GET / serves the PRKS page")
        self.headers(page, "HTTPS page", proxy=False, hsts=True)
        self.check(page.all("cross-origin-opener-policy") == ["same-origin"], "HTTPS page: COOP once")
        # Before first-run setup only /api/setup answers; every other API path is 503.
        for method, path, status in (
            ("GET", "/healthz", 200),
            ("GET", "/api/tags", 503),
            ("GET", "/no-such-file.js", 404),
            ("POST", "/api/auth/login", 503),
        ):
            answer = self.request(method, path)
            self.check(answer.status == status, f"HTTPS {method} {path}: {status} from PRKS (got {answer.status})")
            self.headers(answer, f"HTTPS {method} {path}", proxy=False, hsts=True)

        for method, path in (("GET", "/works?q=1"), ("HEAD", "/")):
            answer = self.request(method, path, tls=False)
            location = f"https://{self.name}{path}"
            self.check(answer.status == 308 and answer.all("location") == [location],
                       f"HTTP {method} {path}: 308 to {location} (got {answer.status} {answer.all('location')})")
            self.headers(answer, f"HTTP {method} {path}", proxy=True, hsts=False)
        for method, path in (("GET", "/api/tags"), ("GET", "/api"), ("POST", "/"), ("POST", "/csp-report"),
                             ("PUT", "/api/works/x")):
            answer = self.request(method, path, tls=False)
            self.check(answer.status == 403 and not answer.all("location"),
                       f"HTTP {method} {path}: 403, no redirect (got {answer.status})")
            self.headers(answer, f"HTTP {method} {path}", proxy=True, hsts=False)

        self.framing()
        self.tls()

    def down(self) -> None:
        answer = self.request("GET", "/api/tags?q=proxy-check")
        self.check(answer.status == 502, f"HTTPS GET with PRKS stopped: 502 from the proxy (got {answer.status})")
        self.headers(answer, "proxy 502", proxy=True, hsts=True)

    def framing(self) -> None:
        """Each hop finds the same request boundaries (no request smuggling).

        The proxy either refuses an ambiguous request or frames it by
        ``Transfer-Encoding`` (RFC 9112) and sends PRKS that framing alone.
        The request after the chunked body is then the client's own second
        request, answered by PRKS. Later requests on other connections must
        each get their own answer: a hop that framed differently would leave
        bytes on the shared upstream connection.
        """
        # Connection: close ends a connection the proxy keeps open after the two answers.
        smuggled = (f"GET /proxy-check-smuggled.js HTTP/1.1\r\nHost: {self.name}\r\n"
                    "Connection: close\r\n\r\n").encode("latin-1")
        chunked = b"0\r\n\r\n" + smuggled
        # PRKS answers 411 only when no Content-Length reaches it.
        head = (f"POST /csp-report HTTP/1.1\r\nHost: {self.name}\r\n"
                "Content-Type: application/csp-report\r\n").encode("latin-1")
        by_chunks: Optional[tuple[int, bytes]] = None
        bad_request = (400, b"400 Bad Request")
        cases: dict[str, tuple[bytes, Optional[tuple[int, bytes]]]] = {
            "Content-Length and Transfer-Encoding": (head + f"Content-Length: {len(chunked)}\r\n"
                                                     "Transfer-Encoding: chunked\r\n\r\n".encode("latin-1") + chunked,
                                                     by_chunks),
            "Transfer-Encoding and Content-Length": (head + b"Transfer-Encoding: chunked\r\n"
                                                     + f"Content-Length: {len(chunked)}\r\n\r\n".encode("latin-1")
                                                     + chunked, by_chunks),
            "two Content-Length values": (head + b"Content-Length: 0\r\n"
                                          + f"Content-Length: {len(smuggled)}\r\n\r\n".encode("latin-1") + smuggled,
                                          bad_request),
            "a space before the colon": (head + f"Content-Length: {len(chunked)}\r\n"
                                         "Transfer-Encoding : chunked\r\n\r\n".encode("latin-1") + chunked,
                                         (400, b"400 Bad Request: invalid header name")),
            "Transfer-Encoding: identity, chunked": (head + f"Content-Length: {len(chunked)}\r\n"
                                                     "Transfer-Encoding: identity, chunked\r\n\r\n".encode("latin-1")
                                                     + chunked, (501, b"Unsupported transfer encoding")),
            "a CR inside a field value": (f"GET /healthz HTTP/1.1\r\nHost: {self.name}\r\n".encode("latin-1")
                                          + b"X-Check: a\rb\r\n\r\n", bad_request),
        }
        for what, (data, expected) in cases.items():
            received, closed = self.raw(data)
            answers = parse(received)
            statuses = [answer.status for answer in answers]
            self.check(closed, f"framing, {what}: the proxy closes the connection")
            if expected is None:
                # The report without its length, then PRKS's 404 for the missing file.
                self.check(statuses == [411, 404],
                           f"framing, {what}: framed by Transfer-Encoding (got {statuses})")
            else:
                self.check(len(answers) == 1 and proxy_refusal(answers[0], *expected),
                           f"framing, {what}: the proxy's fixed {expected[0]} refusal (got {statuses})")
            followers = [self.request("GET", "/healthz").status for _ in range(3)]
            self.check(followers == [200, 200, 200], f"framing, {what}: the next requests get their own answer")

    def tls(self) -> None:
        for version in (ssl.TLSVersion.TLSv1, ssl.TLSVersion.TLSv1_1):
            # A handshake failure would only show that no offered suite matched.
            answer = self.handshake(version=version)
            self.check(answer == Alert("TLSV1_ALERT_PROTOCOL_VERSION"),
                       f"TLS: {version.name} refused with a protocol version alert ({answer})")
        suite = self.handshake(version=ssl.TLSVersion.TLSv1_3)
        self.check(isinstance(suite, str), f"TLS: TLS 1.3 accepted ({suite})")
        suite = self.handshake(version=ssl.TLSVersion.TLSv1_2)
        self.check(isinstance(suite, str) and suite.startswith("ECDHE-") and ("GCM" in suite or "CHACHA20" in suite),
                   f"TLS: TLS 1.2 negotiates an ECDHE AEAD suite ({suite})")
        for ciphers, what in (
            ("ECDHE+AES+SHA1:ECDHE+AES+SHA256:ECDHE+AES+SHA384:!AESGCM", "ECDHE with CBC"),
            ("kRSA", "static RSA key exchange"),
            ("kDHE", "finite-field DHE"),
            ("NULL", "NULL encryption"),
            ("aNULL", "anonymous key exchange"),
            ("3DES", "3DES"),
            ("RC4", "RC4"),
        ):
            if not client_offers(ciphers):
                # No evidence either way: this client's OpenSSL cannot send such a suite.
                print(f"skip: TLS 1.2: this client cannot offer {what}")
                continue
            answer = self.handshake(version=ssl.TLSVersion.TLSv1_2, ciphers=ciphers)
            self.check(isinstance(answer, Alert), f"TLS 1.2: {what} refused ({answer})")


def client_offers(ciphers: str) -> bool:
    """Whether this client's OpenSSL can offer a TLS 1.2 suite of CIPHERS."""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    try:
        ctx.set_ciphers(f"{ciphers}:@SECLEVEL=0")  # NOSONAR python:S5547 -- only lists suites; no connection
    except ssl.SSLError:
        return False
    return any(suite["protocol"] != "TLSv1.3" for suite in ctx.get_ciphers())


def proxy_refusal(answer: Answer, status: int, body: bytes) -> bool:
    """Go's HTTP server inside Caddy refuses a request it cannot parse before Caddy runs.

    That answer is fixed: plain text naming the error and no other header.
    """
    return (answer.status == status and answer.body == body
            and sorted(answer.fields) == [("connection", "close"), ("content-type", "text/plain; charset=utf-8")])


def parse(data: bytes, *, head_only: bool = False) -> list[Answer]:
    """The HTTP/1.1 answers in DATA, in order."""
    answers: list[Answer] = []
    while data:
        head, sep, rest = data.partition(b"\r\n\r\n")
        if not sep:
            raise AssertionError(f"incomplete answer: {data[:80]!r}")
        lines = head.decode("latin-1").split("\r\n")
        status = int(lines[0].split(" ", 2)[1])
        fields = [(key.strip().lower(), value.strip()) for key, _, value in (line.partition(":") for line in lines[1:])]
        lengths = [value for key, value in fields if key == "content-length"]
        if any(key == "transfer-encoding" for key, _ in fields):
            raise AssertionError("chunked answers are not expected from these requests")
        if head_only or status in (204, 304):
            length = 0
        elif lengths:
            length = int(lengths[0])
        else:  # framed by the end of the connection
            length = len(rest)
        if len(rest) < length:
            raise AssertionError(f"body cut at {len(rest)} of {length} bytes: {head[:80]!r}")
        answers.append(Answer(status, fields, rest[:length]))
        data = rest[length:]
    return answers


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("up", "down"))
    parser.add_argument("--ca", required=True, help="the proxy's root certificate (PEM)")
    parser.add_argument("--name", required=True, help="the PRKS host name")
    parser.add_argument("--address", default="127.0.0.1")
    parser.add_argument("--https-port", type=int, default=443)
    parser.add_argument("--http-port", type=int, default=80)
    args = parser.parse_args(argv)
    checks = Checks(args)
    if args.phase == "up":
        checks.up()
    else:
        checks.down()
    if checks.failures:
        print(f"{len(checks.failures)} proxy checks failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
