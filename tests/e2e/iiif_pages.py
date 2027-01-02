"""A library with a IIIF server for browser tests: PRKS asks it over its own routes, and it answers from the test process."""

from __future__ import annotations

import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from tests.e2e.harness import AppServer
from tests.e2e.server_with_library import PORT
from tests.iiif_library import Library

SCRIPT = Path(__file__).with_name("server_with_library.py")


def server_with_library(test, found: Library, **options) -> AppServer:
    """A server, not started yet, that finds ``found`` at every address of a library. ``found.gone`` makes it silent."""

    class Answers(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            url = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)["url"][0]
            try:
                status, content_type, body = found.answer(url)
            except OSError:
                # No answer at all: PRKS's side of the connection ends.
                self.close_connection = True
                return
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    answers = ThreadingHTTPServer(("127.0.0.1", 0), Answers)
    threading.Thread(target=answers.serve_forever, daemon=True).start()
    test.addCleanup(answers.server_close)
    test.addCleanup(answers.shutdown)
    return AppServer(script=SCRIPT, extra_env={PORT: str(answers.server_address[1])}, **options)
