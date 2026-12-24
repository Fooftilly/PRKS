"""A JSON body sent in chunks or cut short never reaches the route (real Uvicorn server, no PostgreSQL)."""

from __future__ import annotations

import json
import os
import socket
import sys
import threading
import unittest
from unittest import mock

_PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _PROJECT)
from run_tests import apply_isolated_test_env  # noqa: E402

apply_isolated_test_env(_PROJECT)

from backend import server as server_module  # noqa: E402
from backend.runtime import security_events  # noqa: E402
from backend.web import dispatch  # noqa: E402
from backend.web.app import App  # noqa: E402
from backend.web.http import Request, Response, json_response  # noqa: E402
from backend.web.routing import Outcome, RouteTable, route  # noqa: E402
from backend.web.settings import HttpServerSettings  # noqa: E402


class JsonFramingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.ran: list[tuple[object, bool]] = []

        def handler(request: Request) -> Response:
            self.ran.append((request.json, request.json_absent))
            return json_response(request, 200, {"ran": True})

        self.admitted = threading.Event()
        self.answered = threading.Event()
        self.answers: list[int] = []
        finalize = dispatch.finalize

        def observed(request: Request, response: Response) -> Response:
            result = finalize(request, response)
            if request.path == "/api/probe":
                self.answers.append(result.status)
                self.answered.set()
            return result

        def admit(_request: Request, _route: object) -> None:
            self.admitted.set()

        recorded = mock.patch.object(security_events, "record")
        for patch in (mock.patch.object(dispatch, "_admit", admit),
                      mock.patch("backend.web.asgi.finalize", observed)):
            patch.start()
            self.addCleanup(patch.stop)
        self.record = recorded.start()
        self.addCleanup(recorded.stop)
        table = RouteTable((route("PATCH", "/api/probe", handler, outcome=Outcome.IDEMPOTENT),))
        app = App(bind_host="127.0.0.1", trusted_hosts=frozenset(), routes=table)
        httpd = server_module.make_server(("127.0.0.1", 0), app, HttpServerSettings(2))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        self.port = httpd.server_address[1]

    def connect(self, framing: str, body: bytes) -> socket.socket:
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        self.addCleanup(sock.close)
        sock.sendall(f"PATCH /api/probe HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n"
                     f"{framing}\r\n".encode() + body)
        return sock

    def exchange(self, framing: str, body: bytes = b"") -> tuple[int, dict[str, object], bool]:
        """The status, the JSON body and whether PRKS closes the connection."""
        sock = self.connect(framing, body)
        with sock.makefile("rb") as stream:
            status = int(stream.readline().split()[1])
            headers = {}
            while line := stream.readline().strip():
                name, _, value = line.decode("latin-1").partition(":")
                headers[name.lower()] = value.strip()
            answer = json.loads(stream.read(int(headers["content-length"])))
        return status, answer, headers.get("connection") == "close"

    def test_a_chunked_body_is_411_and_the_route_does_not_run(self) -> None:
        chunked = b"15\r\n" + b'{"title":"new title"}' + b"\r\n0\r\n\r\n"
        for framing in ("Transfer-Encoding: chunked\r\n", "Transfer-Encoding: chunked\r\nContent-Length: 21\r\n"):
            with self.subTest(framing=framing):
                self.assertEqual(self.exchange(framing, chunked), (411, {"error": "length_required"}, True))
        self.assertEqual(self.ran, [])
        self.assertEqual({call.kwargs["reason"] for call in self.record.call_args_list}, {"length_required"})

    def test_a_body_cut_short_is_refused_and_the_route_does_not_run(self) -> None:
        for body in (b"", b'{"a":1}'):
            with self.subTest(body=body):
                self.admitted.clear()
                self.answered.clear()
                self.answers.clear()
                sock = self.connect("Content-Length: 30\r\n", body)
                self.assertTrue(self.admitted.wait(10))  # PRKS drops a request whose client left before it ran
                sock.shutdown(socket.SHUT_RDWR)
                self.assertTrue(self.answered.wait(10))
                self.assertEqual(self.answers, [400])
        self.assertEqual(self.ran, [])

    def test_a_whole_body_and_no_body_still_run_the_route(self) -> None:
        self.assertEqual(self.exchange("Content-Length: 21\r\n", b'{"title":"new title"}')[0], 200)
        self.assertEqual(self.exchange("Content-Length: 0\r\n")[0], 200)
        self.assertEqual(self.exchange("")[0], 200)
        self.assertEqual(self.ran, [({"title": "new title"}, False), ({}, True), ({}, True)])


if __name__ == "__main__":
    unittest.main()
