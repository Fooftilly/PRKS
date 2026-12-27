"""The Uvicorn HTTP server (#1329): settings, and the PRKS dispatcher served over ASGI.

These run without PostgreSQL; ``tests/pg/http_fixtures.py`` runs the
PostgreSQL HTTP suites over the same server.
"""
from __future__ import annotations

import asyncio
import itertools
import contextlib
import gzip
import http.client
import json
import logging
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

_PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _PROJECT)
from run_tests import apply_isolated_test_env  # noqa: E402

apply_isolated_test_env(_PROJECT)

from backend import server as server_module  # noqa: E402
from backend.web import dispatch as dispatch_module  # noqa: E402
from backend.web import static as static_module  # noqa: E402
from backend.web.app import FRONTEND_DIR, App  # noqa: E402
from backend.web.http import Response  # noqa: E402
from backend.web import asgi  # noqa: E402
from backend.web.routing import Cost, RouteTable, route  # noqa: E402
from backend.web.settings import (  # noqa: E402
    DEFAULT_THREADS,
    ENV_THREADS,
    ENV_TLS_CERT_FILE,
    ENV_TLS_KEY_FILE,
    HttpServerSettings,
    HttpSettingsError,
    server_tls_context,
)
from tests.tls_certificate import (  # noqa: E402
    ca_signed_chain,
    client_context,
    encrypted_key,
    rsa_self_signed,
    temporary_pair,
)


def _app(**fields):
    """An App with no Library and no identity: every ``/api/`` request answers 503."""
    return App(bind_host="127.0.0.1", trusted_hosts=frozenset(), **fields)


def parse_raw_head(received):
    head, _, body = received.partition(b"\r\n\r\n")
    fields = {}
    for line in head.split(b"\r\n")[1:]:
        name, _, value = line.partition(b":")
        fields[name.strip().lower().decode("latin-1")] = value.strip().decode("latin-1")
    return fields, body


def assert_own_answer_headers(case, headers):
    case.assertEqual(headers.get("cache-control"), "no-store")
    case.assertEqual(headers.get("connection"), "close")
    for name, value in dispatch_module.security_headers(sandbox=True):
        case.assertEqual(headers.get(name.lower()), value)
    case.assertNotIn("cross-origin-opener-policy", headers)


class _Collect(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.NOTSET)
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


class HttpSettingsTests(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(HttpServerSettings.from_env({}), HttpServerSettings(DEFAULT_THREADS))
        self.assertEqual(HttpServerSettings(), HttpServerSettings(DEFAULT_THREADS))

    def test_threads(self):
        self.assertEqual(HttpServerSettings.from_env({ENV_THREADS: " 8 "}), HttpServerSettings(8))

    def test_invalid_threads_refuse(self):
        for env in (
            {ENV_THREADS: "0"},
            {ENV_THREADS: "257"},
            {ENV_THREADS: "-1"},
            {ENV_THREADS: "4.5"},
            {ENV_THREADS: "99999"},
            {ENV_THREADS: "\u00b2"},  # str.isdigit() is True; int() refuses it
        ):
            with self.subTest(env=env), self.assertRaises(HttpSettingsError) as caught:
                HttpServerSettings.from_env(env)
            self.assertIn(ENV_THREADS, caught.exception.message)

    def test_tls_files_are_loaded_together(self):
        cert, key = temporary_pair(self)
        got = HttpServerSettings.from_env({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: f" {key} "})
        self.assertEqual((got.tls, got.tls_cert_file, got.tls_key_file), (True, cert, key))
        self.assertFalse(HttpServerSettings.from_env({}).tls)
        self.assertFalse(HttpServerSettings.from_env({ENV_TLS_CERT_FILE: " ", ENV_TLS_KEY_FILE: ""}).tls)

    def test_a_certificate_key_below_128_bits_refuses_to_start(self):
        directory = tempfile.mkdtemp(prefix="prks-tls-")
        self.addCleanup(shutil.rmtree, directory, True)
        weak = rsa_self_signed(directory, 2048)
        weak_leaf_strong_ca = ca_signed_chain(directory, "rsa:4096", "rsa:2048")
        for cert, key in (weak, weak_leaf_strong_ca):
            with self.subTest(cert=os.path.basename(cert)), self.assertRaises(HttpSettingsError) as caught:
                HttpServerSettings.from_env({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: key})
            self.assertIn(ENV_TLS_CERT_FILE, caught.exception.message)
            self.assertIn("3072", caught.exception.message)
            self.assertNotIn(directory, caught.exception.message)

    def test_a_certificate_replaced_after_start_is_checked_when_a_listener_loads_it(self):
        directory = tempfile.mkdtemp(prefix="prks-tls-")
        self.addCleanup(shutil.rmtree, directory, True)
        cert, key = rsa_self_signed(directory, 3072)
        HttpServerSettings.from_env({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: key})
        weak_cert, weak_key = rsa_self_signed(directory, 2048)
        shutil.copyfile(weak_cert, cert)
        shutil.copyfile(weak_key, key)
        with self.assertRaises(HttpSettingsError) as caught:
            server_tls_context(cert, key)
        self.assertIn("weaker than 128 bits", caught.exception.message)

    def test_a_certificate_that_vanished_refuses_without_its_path(self):
        directory = tempfile.mkdtemp(prefix="prks-tls-")
        self.addCleanup(shutil.rmtree, directory, True)
        cert, key = rsa_self_signed(directory, 3072)
        HttpServerSettings.from_env({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: key})
        os.unlink(cert)
        with self.assertRaises(HttpSettingsError) as caught:
            server_tls_context(cert, key)
        self.assertIn(ENV_TLS_CERT_FILE, caught.exception.message)
        self.assertNotIn(directory, caught.exception.message)

    def test_a_temporary_directory_that_fails_refuses_without_its_path(self):
        directory = tempfile.mkdtemp(prefix="prks-tls-")
        self.addCleanup(shutil.rmtree, directory, True)
        cert, key = rsa_self_signed(directory, 3072)
        denied = PermissionError(13, "Permission denied", os.path.join(directory, "staging"))
        for step in ("create", "remove"):
            patched = (mock.patch("tempfile.mkdtemp", side_effect=denied) if step == "create"
                       else mock.patch("shutil.rmtree", side_effect=denied))
            with self.subTest(step=step), patched, self.assertRaises(HttpSettingsError) as caught:
                server_tls_context(cert, key)
            self.assertIn("temporary directory", caught.exception.message)
            self.assertNotIn(directory, caught.exception.message)

    def test_a_strong_leaf_is_accepted_whatever_its_ca_key(self):
        # Public CAs still sign from 2048-bit RSA intermediates.
        directory = tempfile.mkdtemp(prefix="prks-tls-")
        self.addCleanup(shutil.rmtree, directory, True)
        for cert, key in (rsa_self_signed(directory, 3072), ca_signed_chain(directory, "rsa:2048", "ec")):
            with self.subTest(cert=os.path.basename(cert)):
                got = HttpServerSettings.from_env({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: key})
                self.assertEqual((got.tls_cert_file, got.tls_key_file), (cert, key))

    def test_unusable_tls_settings_refuse_and_name_the_variable(self):
        cert, key = temporary_pair(self)
        missing = os.path.join(os.path.dirname(cert), "absent-secret-name.pem")
        not_pem = os.path.join(os.path.dirname(cert), "not-pem.txt")
        with open(not_pem, "w", encoding="ascii") as handle:
            handle.write("not a certificate\n")
        other_cert, other_key = temporary_pair(self)
        fifo = os.path.join(os.path.dirname(cert), "key.fifo")
        os.mkfifo(fifo)  # opening it would block until a writer came
        locked = encrypted_key(os.path.dirname(key), key)
        empty_locked = encrypted_key(os.path.dirname(key), key, passphrase="")
        cases = (
            ({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: fifo}, ENV_TLS_KEY_FILE),
            # Refused, never a passphrase prompt on the terminal.
            ({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: locked}, ENV_TLS_KEY_FILE),
            # Encrypted with an empty passphrase: Uvicorn would still prompt.
            ({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: empty_locked}, ENV_TLS_KEY_FILE),
            ({ENV_TLS_CERT_FILE: cert}, ENV_TLS_KEY_FILE),
            ({ENV_TLS_KEY_FILE: key}, ENV_TLS_CERT_FILE),
            ({ENV_TLS_CERT_FILE: missing, ENV_TLS_KEY_FILE: key}, ENV_TLS_CERT_FILE),
            ({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: missing}, ENV_TLS_KEY_FILE),
            ({ENV_TLS_CERT_FILE: os.path.dirname(cert), ENV_TLS_KEY_FILE: key}, ENV_TLS_CERT_FILE),
            ({ENV_TLS_CERT_FILE: not_pem, ENV_TLS_KEY_FILE: key}, ENV_TLS_CERT_FILE),
            ({ENV_TLS_CERT_FILE: cert, ENV_TLS_KEY_FILE: other_key}, ENV_TLS_KEY_FILE),
            ({ENV_TLS_CERT_FILE: key, ENV_TLS_KEY_FILE: cert}, ENV_TLS_CERT_FILE),
        )
        for env, variable in cases:
            with self.subTest(env=env), self.assertRaises(HttpSettingsError) as caught:
                HttpServerSettings.from_env(env)
            message = caught.exception.message
            self.assertIn(variable, message)
            # The error names the variable, never the path or the file's text.
            for path in (cert, key, missing, not_pem, other_cert, other_key, locked, fifo):
                self.assertNotIn(path, message)
                self.assertNotIn(os.path.basename(path), message)
            self.assertNotIn("not a certificate", message)
            self.assertIsNone(caught.exception.__cause__)

    def test_make_server_serves_with_uvicorn(self):
        httpd = server_module.make_server(("127.0.0.1", 0), _app())
        httpd.server_close()
        self.assertIsInstance(httpd, asgi.UvicornServing)


def _stop(httpd, thread):
    httpd.shutdown()
    httpd.server_close()
    thread.join(10)


class UvicornTransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Uvicorn polls for its stop, so each stop takes 0.2 s. The next test has a server of its own.
        cls.stops = []
        cls.stopping = ThreadPoolExecutor()
        cls.addClassCleanup(lambda: [stop.result() for stop in cls.stops])

    def setUp(self):
        self.httpd = server_module.make_server(("127.0.0.1", 0), _app(), HttpServerSettings(4))
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(lambda: self.stops.append(self.stopping.submit(_stop, self.httpd, self.thread)))
        self.port = self.httpd.server_address[1]
        self._wait_listening()

    def _start_server(self, threads=4):
        """Another Uvicorn transport, configured like setUp's; returns its port."""
        httpd = server_module.make_server(("127.0.0.1", 0), _app(), HttpServerSettings(threads))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        port = httpd.server_address[1]
        self.other_httpd = httpd
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                if self.request("GET", "/healthz", port=port)[0] == 200:
                    return port
            except OSError:
                time.sleep(0.05)
        self.fail("the second Uvicorn transport did not start")

    def _wait_listening(self):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                status, _, _ = self.request("GET", "/healthz")
                if status == 200:
                    return
            except OSError:
                time.sleep(0.05)
        self.fail("the Uvicorn transport did not start")

    def request(self, method, path, headers=None, body=None, conn=None, port=None):
        own = conn is None
        conn = conn or http.client.HTTPConnection("127.0.0.1", port or self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            return response.status, response.read(), {k.lower(): v for k, v in response.getheaders()}
        finally:
            if own:
                conn.close()

    def test_probe_answers_like_the_stdlib_transport_without_a_server_header(self):
        for method, expected in (("GET", b"ok"), ("HEAD", b"")):
            with self.subTest(method=method):
                status, body, headers = self.request(method, "/healthz")
                self.assertEqual(status, 200)
                self.assertEqual(body, expected)
                self.assertEqual(headers.get("content-length"), "2")
                self.assertEqual(headers.get("cache-control"), "no-store")
                self.assertEqual(headers.get("x-content-type-options"), "nosniff")
                self.assertRegex(headers.get("x-request-id", ""), r"^[0-9a-f]{12}$")
                self.assertNotIn("server", headers)

    def test_api_without_identity_fails_closed(self):
        status, body, headers = self.request("GET", "/api/folders")
        self.assertEqual(status, 503)
        self.assertIn(b"identity_not_started", body)
        self.assertEqual(headers.get("content-type"), "application/json; charset=utf-8")

    def test_untrusted_host_is_refused(self):
        status, _, _ = self.request("GET", "/healthz", headers={"Host": "evil.example"})
        self.assertEqual(status, 421)

    def test_url_holding_nul_is_refused(self):
        status, body, _ = self.request("GET", "/api/works/%00")
        self.assertEqual(status, 400)
        self.assertIn(b"invalid_request", body)

    def test_static_shell_and_spa_fallback(self):
        status, body, headers = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"<html", body.lower())
        self.assertEqual(headers.get("cache-control"), "no-store, max-age=0")
        self.assertEqual(headers.get("content-type"), "text/html; charset=utf-8")
        for path in ("/no/such/route", "/works/W-1", "/notes.v2/view"):
            with self.subTest(path=path):
                status, fallback, _ = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertEqual(fallback, body)

    def test_every_alias_of_the_shell_is_sent_no_store(self):
        for path in ("/index.html", "/%69ndex.html", "/./index.html", "/css/../index.html", "/no/such/route"):
            with self.subTest(path=path):
                status, body, headers = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertIn(b"<html", body.lower())
                self.assertEqual(headers.get("cache-control"), "no-store, max-age=0")
        status, _, headers = self.request("GET", "/css/%73tyle.css")
        self.assertEqual((status, headers.get("cache-control")), (200, "public, max-age=0, must-revalidate"))

    def test_an_unknown_path_named_like_a_file_is_404_not_the_shell(self):
        for path in ("/no/such.css", "/api-like/x.js", "/account/settings.png", "/missing.html", "/x.JSON",
                     "/vendor/missing.pdf", "/vendor/missing.txt", "/vendor/missing.gz", "/js/%6Dissing.md",
                     "/vendor/missing.js/"):
            with self.subTest(path=path):
                status, body, headers = self.request("GET", path)
                self.assertEqual(status, 404)
                self.assertNotIn(b"<html", body.lower())
                self.assertEqual(headers.get("cache-control"), "no-store")
                self.assertEqual(headers.get("content-security-policy"), dispatch_module.SANDBOXED_POLICY)

    def test_the_service_worker_never_caches_the_shell_under_a_missing_file_name(self):
        node = shutil.which("node")
        assert node is not None, "node is required for service worker tests"
        script = """
const sw = require(process.argv[1]);
const puts = [];
const cache = {
    put: async function (request) { puts.push(new URL(request.url).pathname); },
    match: async function () { return undefined; },
};
const handlers = sw.createHandlers({
    pdfCacheName: 'prks-pdf-test',
    caches: { open: async function () { return cache; } },
    fetchImpl: function (request) { return fetch(request.url); },
});
(async function () {
    const statuses = {};
    for (const path of JSON.parse(process.argv[3])) {
        const res = await handlers.handleStatic(new Request(process.argv[2] + path));
        statuses[path] = res.status;
    }
    process.stdout.write(JSON.stringify({ statuses, puts }));
})();
"""
        paths = ["/vendor/missing.pdf", "/vendor/missing.txt", "/vendor/missing.gz", "/js/missing.js",
                 "/css/style.css"]
        proc = subprocess.run(
            [node, "-e", script, os.path.join(FRONTEND_DIR, "sw.source.js"), f"http://127.0.0.1:{self.port}",
             json.dumps(paths)],
            capture_output=True, text=True, timeout=60, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        got = json.loads(proc.stdout)
        self.assertEqual(got["statuses"], {path: 404 for path in paths[:-1]} | {"/css/style.css": 200})
        self.assertEqual(got["puts"], ["/css/style.css"])

    def test_only_the_file_types_the_frontend_ships_are_served(self):
        with tempfile.TemporaryDirectory() as frontend:
            for name, text in (("index.html", "<html>shell"), ("AGENTS.md", "notes"), ("LICENSE", "licence"),
                               ("tool.py", "import os"), ("archive.gz", "gz"), ("engine.wasm", "wasm")):
                with open(os.path.join(frontend, name), "w", encoding="utf-8") as handle:
                    handle.write(text)
            with mock.patch.object(self.httpd.prks_app, "frontend_dir", frontend):
                for path in ("/AGENTS.md", "/LICENSE", "/tool.py", "/archive.gz"):
                    with self.subTest(path=path):
                        status, body, headers = self.request("GET", path)
                        self.assertEqual(status, 404)
                        for forbidden in (b"notes", b"licence", b"import os", b"gz"):
                            self.assertNotIn(forbidden, body)
                        self.assertEqual(headers.get("cache-control"), "no-store")
                status, body, headers = self.request("GET", "/engine.wasm")
                self.assertEqual((status, body, headers.get("content-type")), (200, b"wasm", "application/wasm"))
                self.assertEqual(headers.get("cache-control"), "public, max-age=0, must-revalidate")

    def test_static_files_carry_type_length_cache_and_last_modified(self):
        for path, content_type, cache in (
            ("/css/", None, None),  # a directory without index.html: 404, never a listing
            ("/manifest.webmanifest", "application/manifest+json; charset=utf-8", "public, max-age=3600"),
            ("/favicon.svg", "image/svg+xml; charset=utf-8", "public, max-age=604800, immutable"),
            ("/sw.js", "text/javascript; charset=utf-8", "no-cache"),
            ("/css/style.css", "text/css; charset=utf-8", "public, max-age=0, must-revalidate"),
        ):
            with self.subTest(path=path):
                status, body, headers = self.request("GET", path)
                if content_type is None:
                    self.assertEqual(status, 404)
                    self.assertEqual(headers.get("content-type"), "text/plain; charset=utf-8")
                    self.assertEqual(headers.get("connection"), "close")
                    self.assertEqual(headers.get("cache-control"), "no-store")
                    continue
                self.assertEqual(status, 200)
                self.assertEqual(headers.get("content-type"), content_type)
                self.assertEqual(headers.get("content-length"), str(len(body)))
                self.assertEqual(headers.get("cache-control"), cache)
                self.assertTrue(headers.get("last-modified"))
                with open(os.path.join(FRONTEND_DIR, path.lstrip("/")), "rb") as f:
                    self.assertEqual(body, f.read())

    def test_static_head_has_no_body_and_unchanged_files_answer_304(self):
        status, body, headers = self.request("HEAD", "/favicon.svg")
        self.assertEqual((status, body), (200, b""))
        self.assertGreater(int(headers["content-length"]), 0)
        status, body, _ = self.request("GET", "/favicon.svg", headers={"If-Modified-Since": headers["last-modified"]})
        self.assertEqual((status, body), (304, b""))
        # If-None-Match takes precedence: no 304 from the date alone.
        status, _, _ = self.request(
            "GET", "/favicon.svg", headers={"If-Modified-Since": headers["last-modified"], "If-None-Match": '"x"'}
        )
        self.assertEqual(status, 200)

    def test_text_files_are_sent_gzipped_to_a_client_that_accepts_it(self):
        for path in ("/", "/css/style.css", "/js/app.js", "/favicon.svg", "/manifest.webmanifest"):
            with self.subTest(path=path):
                _, plain, headers = self.request("GET", path)
                self.assertIsNone(headers.get("content-encoding"))
                self.assertEqual(headers.get("vary"), "Accept-Encoding")
                status, body, zipped = self.request("GET", path, headers={"Accept-Encoding": "br, gzip"})
                self.assertEqual((status, zipped.get("content-encoding")), (200, "gzip"))
                self.assertEqual(zipped.get("vary"), "Accept-Encoding")
                self.assertEqual(zipped.get("content-length"), str(len(body)))
                self.assertEqual(gzip.decompress(body), plain)
                for name in ("content-type", "cache-control", "last-modified"):
                    self.assertEqual(zipped.get(name), headers.get(name))
                self.assertNotEqual(zipped.get("etag"), headers.get("etag"))
                _, refused, _ = self.request("GET", path, headers={"Accept-Encoding": "gzip;q=0, *"})
                self.assertEqual(refused, plain)

    def test_files_that_gzip_does_not_shrink_are_sent_as_they_are(self):
        with tempfile.TemporaryDirectory() as frontend:
            for name in ("tiny.js", "picture.png"):
                with open(os.path.join(frontend, name), "wb") as handle:
                    handle.write(b"x" if name == "tiny.js" else b"x" * 5000)
            with mock.patch.object(self.httpd.prks_app, "frontend_dir", frontend):
                for path in ("/tiny.js", "/picture.png"):
                    with self.subTest(path=path):
                        _, body, headers = self.request("GET", path, headers={"Accept-Encoding": "gzip"})
                        self.assertEqual(body.strip(b"x"), b"")
                        self.assertIsNone(headers.get("content-encoding"))
                        self.assertIsNone(headers.get("vary"))
                        self.assertTrue(headers.get("etag"))

    def test_an_entity_tag_names_one_encoding_of_one_version(self):
        with tempfile.TemporaryDirectory() as frontend:
            script = os.path.join(frontend, "app.js")

            def write(text, mtime):
                with open(script, "w", encoding="utf-8") as handle:
                    handle.write(text)
                os.utime(script, (mtime, mtime))

            def get(**headers):
                return self.request("GET", "/app.js", headers={k.replace("_", "-"): v for k, v in headers.items()})

            write("one();\n" * 500, 2_000_000)
            with mock.patch.object(self.httpd.prks_app, "frontend_dir", frontend):
                plain, zipped = get()[2]["etag"], get(Accept_Encoding="gzip")[2]["etag"]
                for tag, accept in ((plain, "identity"), (zipped, "gzip")):
                    status, body, headers = get(If_None_Match=tag, Accept_Encoding=accept)
                    self.assertEqual((status, body, headers.get("etag")), (304, b"", tag))
                    self.assertEqual(headers.get("vary"), "Accept-Encoding")
                    self.assertEqual(headers.get("cache-control"), "public, max-age=0, must-revalidate")
                self.assertEqual(get(If_None_Match=plain, Accept_Encoding="gzip")[0], 200)
                # Another release can hold an older file of the same size.
                write("two();\n" * 500, 1_000_000)
                status, body, headers = get(If_None_Match=zipped, Accept_Encoding="gzip")
                self.assertEqual((status, gzip.decompress(body)), (200, b"two();\n" * 500))
                self.assertNotEqual(headers["etag"], zipped)

    def test_parallel_requests_compress_a_file_once(self):
        with tempfile.TemporaryDirectory() as frontend:
            with open(os.path.join(frontend, "app.js"), "w", encoding="utf-8") as handle:
                handle.write("one();\n" * 20_000)
            compress = gzip.compress
            with (
                mock.patch.object(self.httpd.prks_app, "frontend_dir", frontend),
                mock.patch.object(static_module.gzip, "compress", side_effect=compress) as calls,
                ThreadPoolExecutor(6) as pool,
            ):
                answers = list(pool.map(
                    lambda _: self.request("GET", "/app.js", headers={"Accept-Encoding": "gzip"}), range(12)))
            self.assertEqual({(status, gzip.decompress(body)) for status, body, _ in answers},
                             {(200, b"one();\n" * 20_000)})
            self.assertEqual(calls.call_count, 1)

    def test_two_paths_to_one_file_keep_one_compressed_copy(self):
        # A hard link stands for the many spellings of one path on a file system that ignores case.
        with tempfile.TemporaryDirectory() as frontend:
            with open(os.path.join(frontend, "app.js"), "w", encoding="utf-8") as handle:
                handle.write("one();\n" * 20_000)
            os.link(os.path.join(frontend, "app.js"), os.path.join(frontend, "APP.js"))
            versions = static_module.StaticVersions()
            found = []
            for name in ("app.js", "APP.js", "app.js"):
                with open(os.path.join(frontend, name), "rb") as handle:
                    found.append(versions.of(os.path.join(frontend, name), handle))
                    self.assertEqual(handle.tell(), 0)
            self.assertIs(found[0], found[1])
            self.assertIs(found[0], found[2])

    def test_symlinks_out_of_the_frontend_are_not_followed(self):
        with tempfile.TemporaryDirectory() as frontend, tempfile.TemporaryDirectory() as outside:
            secret = os.path.join(outside, "secret.html")
            with open(secret, "w", encoding="utf-8") as handle:
                handle.write("<html>outside the frontend")
            os.mkdir(os.path.join(frontend, "app"))
            with open(os.path.join(frontend, "app", "index.html"), "w", encoding="utf-8") as handle:
                handle.write("<html>a subdirectory index")
            os.symlink(secret, os.path.join(frontend, "index.html"))
            os.symlink(secret, os.path.join(frontend, "leak.html"))
            with mock.patch.object(self.httpd.prks_app, "frontend_dir", frontend):
                for path in ("/", "/no/such/route", "/index.html", "/leak.html", "/app", "/app/"):
                    with self.subTest(path=path):
                        status, body, _ = self.request("GET", path)
                        self.assertEqual(status, 404)
                        self.assertNotIn(b"outside", body)
                        self.assertNotIn(b"subdirectory", body)
                status, body, _ = self.request("GET", "/app/index.html")
                self.assertEqual((status, body), (200, b"<html>a subdirectory index"))

    def test_a_path_outside_the_frontend_is_404(self):
        status, body, _ = self.request("GET", "/%2e%2e/backend/server.py")
        self.assertEqual(status, 404)
        self.assertNotIn(b"import", body)

    def test_post_outside_api_is_405_and_unknown_method_501(self):
        self.assertEqual(self.request("POST", "/index.html", body=b"{}")[0], 405)
        self.assertEqual(self.request("BREW", "/")[0], 501)

    def test_keep_alive_reuses_one_connection(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(conn.close)
        for _ in range(3):
            self.assertEqual(self.request("GET", "/healthz", conn=conn)[0], 200)

    def test_stalled_clients_do_not_hold_request_threads(self):
        stalled = []
        for _ in range(12):  # three times the thread limit of 4
            sock = socket.create_connection(("127.0.0.1", self.port))
            sock.sendall(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Partial: ")
            stalled.append(sock)
        self.addCleanup(lambda: [s.close() for s in stalled])
        started = time.monotonic()
        self.assertEqual(self.request("GET", "/healthz")[0], 200)
        self.assertLess(time.monotonic() - started, 2)

    def test_disconnect_ends_a_response_only_stream(self):
        # Uvicorn's send() returns silently once the client is gone; the
        # adapter must still raise, or a backup-progress stream keeps its
        # thread and its Library access scope until the job ends.
        ended = threading.Event()

        def stream(request):
            def send(write):
                try:
                    for _ in range(400):  # 20 s if nothing stops it
                        write(b"tick\n")
                        time.sleep(0.05)
                except BrokenPipeError:
                    ended.set()
                    raise

            return Response(200, [("Content-Type", "text/plain")], stream=send)

        with mock.patch.object(asgi, "dispatch", stream):
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
            sock.sendall(b"GET /stream HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            received = b""
            while b"tick" not in received:
                chunk = sock.recv(4096)
                self.assertTrue(chunk, "the stream closed before its first line")
                received += chunk
            sock.close()
            self.assertTrue(ended.wait(3), "the stream kept writing after the client left")

    def test_a_failed_stream_is_logged_with_its_request_account_and_the_next_request_starts_clean(self):
        from backend.runtime import log_config, security_events

        port = self._start_server(threads=1)
        lines: list[str] = []

        class Lines(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                lines.append(self.format(record))

        handler = Lines()
        handler.setFormatter(log_config.OperationalFormatter())
        logging.getLogger().addHandler(handler)
        self.addCleanup(logging.getLogger().removeHandler, handler)

        def failing(request):
            security_events.note_request_actor("U-1A2B", "LIB-3C4D")

            def send(write):
                raise OSError("PRIVATE_X9Q7")

            return Response(200, [("Content-Type", "application/pdf")], stream=send)

        def probe(request):
            logging.getLogger("prks.server").error("probe_after_failure")
            return Response(204, [])

        with mock.patch.object(asgi, "dispatch", failing):
            with contextlib.suppress(http.client.HTTPException, OSError):
                self.request("GET", "/stream", port=port)
        with mock.patch.object(asgi, "dispatch", probe):
            self.assertEqual(self.request("GET", "/probe", port=port)[0], 204)
        logged = {json.loads(line)["message"].split(" ", 1)[0]: json.loads(line) for line in lines}
        failed = logged["http_request_failed"]
        self.assertEqual((failed["actor"], failed["library"]), ("U-1A2B", "LIB-3C4D"))
        self.assertRegex(failed["request_id"], r"^[0-9a-f]{12}$")
        self.assertNotIn("PRIVATE_X9Q7", "\n".join(lines))
        after = logged["probe_after_failure"]
        self.assertNotIn("actor", after)
        self.assertNotEqual(after["request_id"], failed["request_id"])

    def test_disconnect_ends_a_stream_whose_request_body_is_unread(self):
        # A GET route never reads its body. Body chunks it leaves unread must
        # not stop the adapter from seeing the client leave.
        ended = threading.Event()

        def stream(request):
            def send(write):
                try:
                    for _ in range(400):
                        write(b"tick\n")
                        time.sleep(0.05)
                except BrokenPipeError:
                    ended.set()
                    raise

            return Response(200, [("Content-Type", "text/plain")], stream=send)

        with mock.patch.object(asgi, "dispatch", stream):
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
            sock.sendall(
                b"GET /stream HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n"
            )
            for part in (b"hello", b"world", b"again"):
                sock.sendall(b"%x\r\n%s\r\n" % (len(part), part))
                time.sleep(0.05)
            received = b""
            while b"tick" not in received:
                chunk = sock.recv(4096)
                self.assertTrue(chunk, "the stream closed before its first line")
                received += chunk
            sock.close()
            self.assertTrue(ended.wait(3), "the stream kept writing after the client left")

    def test_trace_logging_never_records_request_targets(self):
        root = logging.getLogger()
        handler = _Collect()
        records = handler.records
        old_level = root.level
        root.addHandler(handler)
        root.setLevel(logging.NOTSET)  # PRKS_LOG_LEVEL=NOTSET
        self.addCleanup(root.setLevel, old_level)
        self.addCleanup(root.removeHandler, handler)
        httpd = server_module.make_server(("127.0.0.1", 0), _app(), HttpServerSettings())
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        port = httpd.server_address[1]
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("GET", "/healthz?secret-term=1")
                conn.getresponse().read()
                conn.close()
                break
            except OSError:
                time.sleep(0.05)
        self.assertFalse(
            [r for r in records if "secret-term" in r.getMessage()],
            "a request target reached the logs",
        )

    def test_saturated_threads_queue_requests_instead_of_refusing_them(self):
        # PRKS_HTTP_THREADS bounds PRKS work; limit_concurrency stays unset,
        # so a request over the bound waits for a thread rather than a 503.
        release = threading.Event()
        started = threading.Semaphore(0)
        original = asgi.dispatch

        def slow_or_normal(request):
            if request.path != "/slow":
                return original(request)
            started.release()
            release.wait(10)
            return Response(200, [("Content-Length", "4")], b"slow")

        self.addCleanup(release.set)
        with mock.patch.object(asgi, "dispatch", slow_or_normal):
            slow = [threading.Thread(target=self.request, args=("GET", "/slow"), daemon=True) for _ in range(4)]
            for thread in slow:
                thread.start()
            for _ in slow:  # all four PRKS threads are busy
                self.assertTrue(started.acquire(timeout=5))
            result = {}
            waiting = threading.Thread(
                target=lambda: result.update(status=self.request("GET", "/healthz")[0]), daemon=True
            )
            waiting.start()
            waiting.join(0.5)
            self.assertTrue(waiting.is_alive(), "a fifth request ran while every thread was busy")
            release.set()
            waiting.join(5)
            self.assertEqual(result.get("status"), 200)
            for thread in slow:
                thread.join(5)

    def test_requests_past_the_wait_list_bound_get_503_at_once(self):
        # 4 threads x QUEUE_PER_THREAD (patched to 1) = 4 may wait; the next is refused.
        release = threading.Event()
        started = threading.Semaphore(0)
        original = asgi.dispatch

        def slow_or_normal(request):
            if request.path != "/slow":
                return original(request)
            started.release()
            release.wait(10)
            return Response(200, [("Content-Length", "0")])

        self.addCleanup(release.set)
        with mock.patch.object(asgi, "QUEUE_PER_THREAD", 1):
            port = self._start_server()
        with mock.patch.object(asgi, "dispatch", slow_or_normal):
            busy = [threading.Thread(target=self.request, args=("GET", "/slow", None, None, None, port), daemon=True)
                    for _ in range(4)]
            for thread in busy:
                thread.start()
            for _ in busy:
                self.assertTrue(started.acquire(timeout=5))
            statuses = []
            waiters = [threading.Thread(target=lambda: statuses.append(self.request("GET", "/healthz", port=port)[0]),
                                        daemon=True) for _ in range(4)]
            for thread in waiters:
                thread.start()
            deadline = time.monotonic() + 5
            asgi_app = self.other_httpd.app
            assert asgi_app is not None
            while asgi_app.admitted < 8:  # four running, four waiting
                self.assertLess(time.monotonic(), deadline, "the waiters never reached the wait list")
                time.sleep(0.01)
            status, body, headers = self.request("GET", "/healthz", port=port)
            self.assertEqual(status, 503)
            self.assertIn(b"server_busy", body)
            self.assertEqual(headers.get("retry-after"), "1")
            release.set()
            for thread in busy + waiters:
                thread.join(5)
            self.assertEqual(statuses, [200, 200, 200, 200])

    def test_a_burst_on_free_threads_cannot_pass_the_wait_list_bound(self):
        # Driven at the ASGI level so the burst is exact: every request enters
        # before any slot acquisition has run. 1 thread + 1 waiter admitted.
        async def burst():
            release = asyncio.Event()
            served = []
            statuses = []

            async def hold(scope, receiver, send, shared):
                served.append(scope["path"])
                await release.wait()

            async def receive():
                await asyncio.Event().wait()  # the client never sends or leaves
                return {"type": "http.disconnect"}

            async def send(message):
                if message["type"] == "http.response.start":
                    statuses.append(message["status"])

            with mock.patch.object(asgi, "QUEUE_PER_THREAD", 1):
                app = asgi.PrksAsgiApp(mock.Mock(), 1)
            app._serve = hold
            scope = {"type": "http", "path": "/burst"}
            calls = [asyncio.ensure_future(app(scope, receive, send)) for _ in range(20)]
            await asyncio.sleep(0.2)
            seen = (list(statuses), list(served))
            release.set()
            await asyncio.wait_for(asyncio.gather(*calls), 5)
            return seen, served, app._admitted

        (refused, running), served, admitted = asyncio.run(burst())
        self.assertEqual(refused, [503] * 18)
        self.assertEqual(running, ["/burst"])
        self.assertEqual(served, ["/burst", "/burst"])
        self.assertEqual(admitted, 0)

    def test_fetching_requests_wait_for_the_outbound_share_without_holding_a_thread(self):
        # 4 threads: outbound requests may hold 3. Six fetches arrive before
        # one plain request; three fetches and the plain request run.
        async def burst():
            release = asyncio.Event()
            served = []

            async def hold(scope, receiver, send, shared):
                served.append((scope["path"], shared))
                await release.wait()

            async def receive():
                await asyncio.Event().wait()  # the client never sends or leaves
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            server = mock.Mock()
            server.prks_app.auth = None
            server.prks_app.routes = RouteTable([route("GET", "/api/fetch", mock.Mock(), fetches=True),
                                                 route("GET", "/api/plain", mock.Mock())])
            app = asgi.PrksAsgiApp(server, 4)
            self.addCleanup(asgi.outbound.share_workers, 16)
            app._serve = hold
            def call(path, session):
                # One session each, so the share, not a session's lane, bounds them.
                scope = {"type": "http", "method": "GET", "path": path,
                         "headers": [(b"cookie", b"prks_session=" + session)]}
                return asyncio.ensure_future(app(scope, receive, send))

            calls = [call("/api/fetch", str(n).encode()) for n in range(6)] + [call("/api/plain", b"p")]
            await asyncio.sleep(0.2)
            seen = sorted(served)
            release.set()
            await asyncio.wait_for(asyncio.gather(*calls), 5)
            free = 0
            while app._share.take_now():
                free += 1
            return seen, sorted(served), app._admitted, free

        seen, served, admitted, free = asyncio.run(burst())
        self.assertEqual(seen, [("/api/fetch", True)] * 3 + [("/api/plain", False)])
        self.assertEqual(served, [("/api/fetch", True)] * 6 + [("/api/plain", False)])
        self.assertEqual(admitted, 0)
        self.assertEqual(free, 3)

    def _hold_one_session(self, threads, routes, first, then):
        """Session A sends ``first`` requests, then ``then``; the paths that run while all are held."""
        async def burst():
            release = asyncio.Event()
            served = []

            async def hold(scope, receiver, send, shared):
                served.append(scope["path"])
                await release.wait()

            async def receive():
                await asyncio.Event().wait()
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            server = mock.Mock()
            server.prks_app.auth = None
            server.prks_app.routes = RouteTable(routes)
            app = asgi.PrksAsgiApp(server, threads)
            self.addCleanup(asgi.outbound.share_workers, 16)
            app._serve = hold

            def call(path):
                scope = {"type": "http", "method": "GET", "path": path,
                         "headers": [(b"cookie", b"prks_session=A")]}
                return asyncio.ensure_future(app(scope, receive, send))

            calls = [call(path) for path in first]
            await asyncio.sleep(0.1)
            calls += [call(path) for path in then]
            await asyncio.sleep(0.1)
            seen = sorted(served)
            release.set()
            await asyncio.wait_for(asyncio.gather(*calls), 5)
            return seen, len(served)

        return asyncio.run(burst())

    def test_a_lookup_runs_while_the_same_sessions_image_fetches_wait(self):
        # One session sends eight image fetches, then a lookup. Its images take
        # half the threads (at most six), so the outbound share keeps a place
        # for the lookup.
        routes = [route("GET", "/api/image", mock.Mock(), fetches=True),
                  route("GET", "/api/lookup", mock.Mock(), fetches=True, cost=Cost.LOOKUP)]
        for threads, images in ((4, 2), (8, 4), (9, 4), (16, 6)):
            with self.subTest(threads=threads):
                seen, served = self._hold_one_session(threads, routes, ["/api/image"] * 8, ["/api/lookup"])
                self.assertEqual(seen, ["/api/image"] * images + ["/api/lookup"])
                self.assertEqual(served, 9)

    def test_cached_thumbnails_are_served_while_two_renders_of_the_session_run(self):
        # 16 threads. Two slow renders hold their places; the page's next four
        # thumbnails and an ordinary request still run.
        routes = [route("GET", "/api/thumb", mock.Mock(), cost=Cost.RENDER),
                  route("GET", "/api/works", mock.Mock())]
        seen, served = self._hold_one_session(16, routes, ["/api/thumb"] * 2, ["/api/thumb"] * 4 + ["/api/works"])
        self.assertEqual(seen, ["/api/thumb"] * 6 + ["/api/works"])
        self.assertEqual(served, 7)

    def test_one_sessions_costly_burst_runs_two_at_a_time_and_leaves_threads_to_others(self):
        # 4 threads. Session A sends six searches, then session B one search
        # and one plain request: A runs two searches, B runs both of its.
        async def burst():
            release = asyncio.Event()
            served = []

            async def hold(scope, receiver, send, shared):
                served.append((scope["path"], dict(scope["headers"]).get(b"cookie")))
                await release.wait()

            async def receive():
                await asyncio.Event().wait()
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            server = mock.Mock()
            server.prks_app.auth = None
            server.prks_app.routes = RouteTable([route("GET", "/api/search", mock.Mock(), cost=Cost.SEARCH),
                                                 route("GET", "/api/plain", mock.Mock())])
            app = asgi.PrksAsgiApp(server, 4)
            self.addCleanup(asgi.outbound.share_workers, 16)
            app._serve = hold

            def call(path, cookie):
                scope = {"type": "http", "method": "GET", "path": path,
                         "headers": [(b"cookie", b"prks_session=" + cookie)]}
                return asyncio.ensure_future(app(scope, receive, send))

            calls = [call("/api/search", b"A") for _ in range(6)]
            calls += [call("/api/search", b"B"), call("/api/plain", b"B")]
            await asyncio.sleep(0.2)
            seen = sorted(served)
            release.set()
            await asyncio.wait_for(asyncio.gather(*calls), 5)
            return seen, len(served), app._admitted, app._sessions.lanes

        seen, served, admitted, lanes = asyncio.run(burst())
        self.assertEqual(seen, [("/api/plain", b"prks_session=B"), ("/api/search", b"prks_session=A"),
                                ("/api/search", b"prks_session=A"), ("/api/search", b"prks_session=B")])
        self.assertEqual(served, 8)
        self.assertEqual(admitted, 0)
        self.assertEqual(lanes, 0)

    def test_a_session_over_its_share_of_the_queue_gets_429_at_once(self):
        # 1 thread: 9 requests fit in the server, and one session may hold 7, so a browser's six parallel
        # thumbnails all fit.
        async def burst():
            release = asyncio.Event()
            answers = []

            async def hold(scope, receiver, send, shared):
                await release.wait()

            async def receive():
                await asyncio.Event().wait()
                return {"type": "http.disconnect"}

            def sender(path):
                async def send(message):
                    if message["type"] == "http.response.start":
                        answers.append((path, message["status"], dict(message["headers"]).get(b"retry-after")))
                return send

            server = mock.Mock()
            server.prks_app.auth = None
            server.prks_app.routes = RouteTable([route("GET", "/api/works/{id}/thumbnail", mock.Mock(),
                                                       cost=Cost.RENDER)])
            app = asgi.PrksAsgiApp(server, 1)
            self.addCleanup(asgi.outbound.share_workers, 16)
            app._serve = hold

            fresh = itertools.count()  # a bare cookie that authentication does not read

            def call(cookie):
                path = "/api/works/w/thumbnail"
                scope = {"type": "http", "method": "GET", "path": path, "scheme": "https",
                         "headers": [(b"cookie", b"__Host-prks_session=" + cookie + b"; prks_session=" + str(next(fresh)).encode())]}
                return asyncio.ensure_future(app(scope, receive, sender(cookie.decode())))

            calls = [call(b"A") for _ in range(8)] + [call(b"B")]
            await asyncio.sleep(0.2)
            early = sorted(answers)
            release.set()
            await asyncio.wait_for(asyncio.gather(*calls), 5)
            return early, app._admitted, app._sessions.lanes

        early, admitted, lanes = asyncio.run(burst())
        self.assertEqual(early, [("A", 429, b"1")])
        self.assertEqual(admitted, 0)
        self.assertEqual(lanes, 0)

    def test_a_session_leaves_a_reserve_of_the_server_to_others(self):
        self.assertEqual(
            [asgi.session_bound(asgi.PrksAsgiApp(mock.Mock(), threads)._max_admitted) for threads in (1, 2, 4, 16)],
            [7, 14, 27, 108],
        )

    def test_a_queued_request_whose_client_leaves_mid_body_never_runs(self):
        # Two body messages fill the one-slot queue; the disconnect behind
        # them must still be seen while the request waits for a thread.
        async def scenario():
            release = asyncio.Event()
            served = []

            async def hold(scope, receiver, send, shared):
                served.append(scope["path"])
                if scope["path"] == "/first":
                    await release.wait()

            async def idle():
                await asyncio.Event().wait()
                return {"type": "http.disconnect"}

            messages = [
                {"type": "http.request", "body": b"a" * 1000, "more_body": True},
                {"type": "http.request", "body": b"b" * 1000, "more_body": True},
                {"type": "http.disconnect"},
            ]

            async def leaving():
                if messages:
                    return messages.pop(0)
                return await idle()

            async def send(message):
                pass

            app = asgi.PrksAsgiApp(mock.Mock(), 1)
            app._serve = hold
            first = asyncio.ensure_future(app({"type": "http", "path": "/first"}, idle, send))
            await asyncio.sleep(0.05)
            queued = asyncio.ensure_future(app({"type": "http", "path": "/upload"}, leaving, send))
            await asyncio.sleep(0.1)
            dropped_while_queued = queued.done()
            release.set()
            await first
            await asyncio.wait_for(queued, 2)
            return served, dropped_while_queued, app.admitted

        served, dropped, admitted = asyncio.run(scenario())
        self.assertTrue(dropped, "the request stayed queued after its client left")
        self.assertEqual(served, ["/first"])
        self.assertEqual(admitted, 0)

    def test_a_queued_request_keeps_its_whole_body(self):
        # 1000-byte chunks are merged while queued; 40000-byte ones pass the
        # QUEUED_BODY_BYTES bound, so the receiver waits on the full queue.
        for size in (1000, 40000):
            with self.subTest(chunk=size):
                bodies, expected = asyncio.run(self._queued_upload(size))
                self.assertEqual(bodies, [expected])

    async def _queued_upload(self, size):
        release = asyncio.Event()
        bodies = []

        async def hold(scope, receiver, send, shared):
            if scope["path"] == "/first":
                await release.wait()
                return
            body = b""
            while True:
                message = await receiver.messages.get()
                body += message.get("body", b"")
                if not message.get("more_body", False):
                    break
            bodies.append(body)

        async def idle():
            await asyncio.Event().wait()
            return {"type": "http.disconnect"}

        chunks = [b"a" * size, b"b" * size, b"c" * size]
        messages = [{"type": "http.request", "body": c, "more_body": i < 2} for i, c in enumerate(chunks)]

        async def uploading():
            if messages:
                return messages.pop(0)
            return await idle()

        async def send(message):
            pass

        app = asgi.PrksAsgiApp(mock.Mock(), 1)
        app._serve = hold
        first = asyncio.ensure_future(app({"type": "http", "path": "/first"}, idle, send))
        await asyncio.sleep(0.05)
        queued = asyncio.ensure_future(app({"type": "http", "path": "/upload"}, uploading, send))
        await asyncio.sleep(0.1)
        release.set()
        await first
        await asyncio.wait_for(queued, 2)
        return bodies, b"".join(chunks)

    def test_cancelling_a_queued_request_keeps_the_thread_slot(self):
        async def scenario():
            release = asyncio.Event()
            served = []

            async def hold(scope, receiver, send, shared):
                served.append(scope["path"])
                if scope["path"] == "/first":
                    await release.wait()

            async def receive():
                await asyncio.Event().wait()
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            app = asgi.PrksAsgiApp(mock.Mock(), 1)
            app._serve = hold
            first = asyncio.ensure_future(app({"type": "http", "path": "/first"}, receive, send))
            await asyncio.sleep(0.05)
            queued = asyncio.ensure_future(app({"type": "http", "path": "/cancelled"}, receive, send))
            await asyncio.sleep(0.05)
            queued.cancel()
            release.set()
            await first
            await asyncio.gather(queued, return_exceptions=True)
            await asyncio.wait_for(app({"type": "http", "path": "/after"}, receive, send), 2)
            return served, queued.cancelled(), app._admitted

        served, cancelled, admitted = asyncio.run(scenario())
        self.assertTrue(cancelled, "the cancellation was swallowed")
        self.assertEqual(served, ["/first", "/after"])
        self.assertEqual(admitted, 0)

    def test_a_request_whose_client_leaves_while_queued_never_runs(self):
        release = threading.Event()
        started = threading.Semaphore(0)
        ran = []
        original = asgi.dispatch

        def routes(request):
            if request.path == "/abandoned":
                ran.append(request.path)
            if request.path != "/slow":
                return original(request)
            started.release()
            release.wait(10)
            return Response(200, [("Content-Length", "0")])

        self.addCleanup(release.set)
        with mock.patch.object(asgi, "dispatch", routes):
            busy = [threading.Thread(target=self.request, args=("GET", "/slow"), daemon=True) for _ in range(4)]
            for thread in busy:
                thread.start()
            for _ in busy:  # every thread is held
                self.assertTrue(started.acquire(timeout=5))
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
            sock.sendall(b"GET /abandoned HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            time.sleep(0.3)  # it is waiting for a thread
            sock.close()
            time.sleep(0.3)  # the disconnect reaches the receiver
            release.set()
            for thread in busy:
                thread.join(5)
            self.assertEqual(self.request("GET", "/healthz")[0], 200)
            time.sleep(0.2)
        self.assertEqual(ran, [], "a request ran after its client had left")

    def _head_of(self, size):
        """A ``GET /healthz`` head of exactly ``size`` bytes, in lines of ~900 bytes."""
        head = b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
        index = 0
        while len(head) + 2 < size:
            room = size - len(head) - 2 - len(b"X-H%02d: \r\n" % index)
            head += b"X-H%02d: %s\r\n" % (index, b"v" * max(1, min(900, room)))
            index += 1
        head += b"\r\n"
        self.assertEqual(len(head), size)
        return head

    def _status_of(self, head, piece):
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            try:
                for start in range(0, len(head), piece):
                    sock.sendall(head[start:start + piece])
                    if piece < len(head):
                        time.sleep(0.001)
            except (BrokenPipeError, ConnectionResetError):
                pass  # refused before the head ended; the answer is already sent
            response = b""
            while b"\r\n" not in response:
                try:
                    chunk = sock.recv(4096)
                except ConnectionResetError:
                    break
                if not chunk:
                    break
                response += chunk
            return int(response.split(b" ", 2)[1])
        finally:
            sock.close()

    def test_the_head_limit_does_not_depend_on_how_the_bytes_arrive(self):
        limit = asgi.MAX_REQUEST_HEAD_BYTES
        # Past h11's buffer the head is refused either way: h11 answers 400 if
        # a read leaves it incomplete, PRKS 431 if one read held all of it.
        cases = ((limit - 200, {200}), (limit, {200}), (limit + 1, {431}), (72694, {431}),
                 (3 * limit, {400, 431}))
        for size, expected in cases:
            head = self._head_of(size)
            for piece in (len(head), 4096, 1000):  # at once, then in fragments
                with self.subTest(size=size, piece=piece):
                    self.assertIn(self._status_of(head, piece), expected)

    def test_keep_alive_requests_do_not_wait_for_a_delayed_ack(self):
        # Without TCP_NODELAY on accepted sockets, head and body left as two
        # segments and each keep-alive request took about 40 ms (Linux's
        # delayed ACK); with it, well under a millisecond on loopback.
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            request = b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            took = []
            for _ in range(21):
                started = time.perf_counter()
                sock.sendall(request)
                received = b""
                while not received.endswith(b"ok"):
                    chunk = sock.recv(4096)
                    self.assertTrue(chunk, "the server closed a keep-alive connection")
                    received += chunk
                took.append(time.perf_counter() - started)
        took.sort()
        self.assertLess(took[10], 0.02, f"median keep-alive request took {took[10] * 1000:.1f} ms")

    def test_idle_keep_alive_connections_do_not_refuse_requests(self):
        idle = []
        self.addCleanup(lambda: [c.close() for c in idle])
        for _ in range(40):  # ten times the thread limit
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
            self.assertEqual(self.request("GET", "/healthz", conn=conn)[0], 200)
            idle.append(conn)  # left open, idle, between requests
        started = time.monotonic()
        self.assertEqual(self.request("GET", "/healthz")[0], 200)
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(self.request("GET", "/healthz", conn=idle[0])[0], 200)  # still reusable

    def test_plain_http_responses_do_not_send_hsts(self):
        for path in ("/healthz", "/", "/api/tags"):
            with self.subTest(path=path):
                _, _, headers = self.request("GET", path)
                self.assertNotIn("strict-transport-security", headers)

    def test_a_request_the_parser_refuses_gets_the_security_headers(self):
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: 127.0.0.1\r\n\r\n")
            received = b""
            with contextlib.suppress(OSError):
                while chunk := sock.recv(4096):
                    received += chunk
        head, body = parse_raw_head(received)
        self.assertTrue(received.startswith(b"HTTP/1.1 400"), received[:40])
        self.assertEqual(body, b"Invalid HTTP request received.")
        self.assertNotIn("strict-transport-security", head)
        assert_own_answer_headers(self, head)

    def test_a_request_that_fails_before_its_answer_gets_a_500_with_the_security_headers(self):
        with mock.patch.object(asgi, "finalize", side_effect=RuntimeError("synthetic")):
            status, body, headers = self.request("GET", "/healthz")
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(body), {"error": "internal_error"})
        assert_own_answer_headers(self, headers)

    def test_a_request_whose_thread_cannot_start_gets_a_500_with_the_security_headers(self):
        with mock.patch.object(asgi._Workers, "submit", side_effect=RuntimeError("can't start new thread")):
            status, body, headers = self.request("GET", "/healthz")
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(body), {"error": "internal_error"})
        assert_own_answer_headers(self, headers)

    def test_a_long_request_target_is_414_not_431(self):
        # The request line counts toward the head as well; it is checked first.
        path = "/healthz?" + "a" * 66000
        self.assertEqual(self.request("GET", path)[0], 414)

    def test_too_many_headers_is_431(self):
        headers = {f"X-H{i}": "v" for i in range(101)}
        self.assertEqual(self.request("GET", "/healthz", headers=headers)[0], 431)

    def _closed_within(self, sock, seconds):
        """True once the server closes ``sock`` (EOF) within ``seconds``."""
        sock.settimeout(seconds)
        try:
            return sock.recv(4096) == b""
        except (TimeoutError, socket.timeout):
            return False
        except ConnectionResetError:
            return True

    def test_a_late_request_head_closes_the_connection(self):
        # Uvicorn has no head timeout of its own: without the deadline these
        # connections stayed open for good (docs/http-server.md, Phase C).
        with mock.patch.object(asgi, "REQUEST_HEAD_SECONDS", 0.5):
            for opening in (b"", b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n"):
                with self.subTest(opening=opening), socket.create_connection(("127.0.0.1", self.port)) as sock:
                    sock.sendall(opening)
                    self.assertTrue(self._closed_within(sock, 5), "a late head kept its connection")
            # Meanwhile a whole request is served as usual.
            self.assertEqual(self.request("GET", "/healthz")[0], 200)

    def test_trickling_a_head_does_not_extend_its_deadline(self):
        with mock.patch.object(asgi, "REQUEST_HEAD_SECONDS", 1.0), socket.create_connection(
            ("127.0.0.1", self.port)
        ) as sock:
            started = time.monotonic()
            closed = False
            with contextlib.suppress(OSError):
                for byte in b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: " + b"a" * 60:
                    sock.sendall(bytes([byte]))
                    time.sleep(0.05)
            closed = self._closed_within(sock, 5)
            self.assertTrue(closed)
            self.assertLess(time.monotonic() - started, 4.5)

    def test_the_head_deadline_restarts_after_each_response(self):
        with mock.patch.object(asgi, "REQUEST_HEAD_SECONDS", 0.5):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
            self.addCleanup(conn.close)
            for _ in range(3):  # 0.9 s in all, past one deadline: each restarts it
                time.sleep(0.3)
                self.assertEqual(self.request("GET", "/healthz", conn=conn)[0], 200)
            assert conn.sock is not None
            conn.sock.sendall(b"GET /healthz HTTP/1.1\r\n")  # the next head never finishes
            self.assertTrue(self._closed_within(conn.sock, 5))

    def test_a_slow_response_is_not_cut_by_the_head_deadline(self):
        original = asgi.dispatch

        def slow_or_normal(request):
            if request.path != "/slow":
                return original(request)
            time.sleep(1.5)
            return Response(200, [("Content-Length", "4")], b"slow")

        with mock.patch.object(asgi, "REQUEST_HEAD_SECONDS", 0.5), mock.patch.object(
            asgi, "dispatch", slow_or_normal
        ):
            status, body, _ = self.request("GET", "/slow")
        self.assertEqual((status, body), (200, b"slow"))


class TlsTransportTests(unittest.TestCase):
    """PRKS's own TLS over a real socket, with a throwaway self-signed pair (#1339)."""

    def setUp(self):
        self.serve(*temporary_pair(self))

    def serve(self, cert, key):
        self.cert = cert
        self.httpd = server_module.make_server(
            ("127.0.0.1", 0), _app(), HttpServerSettings(2, tls_cert_file=cert, tls_key_file=key)
        )
        thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.port = self.httpd.server_address[1]
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                if self.request("GET", "/healthz")[0] == 200:
                    return
            except OSError:
                time.sleep(0.05)
        self.fail("the TLS transport did not start")

    def request(self, method, path, headers=None):
        conn = http.client.HTTPSConnection(
            "127.0.0.1", self.port, timeout=10, context=client_context(self.cert)
        )
        try:
            conn.request(method, path, headers=headers or {})
            response = conn.getresponse()
            return response.status, response.read(), {k.lower(): v for k, v in response.getheaders()}
        finally:
            conn.close()

    def test_https_responses_carry_hsts(self):
        for method, path, status in (
            ("GET", "/healthz", 200),
            ("GET", "/", 200),
            ("GET", "/api/tags", 503),
            ("GET", "/no-such/../../file", 404),
        ):
            with self.subTest(path=path):
                got, _, headers = self.request(method, path)
                self.assertEqual(got, status)
                self.assertEqual(headers.get("strict-transport-security"), dispatch_module.HSTS_VALUE)

    def test_a_request_the_parser_refuses_gets_the_security_headers_and_hsts(self):
        raw = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        with client_context(self.cert).wrap_socket(raw, server_hostname="127.0.0.1") as sock:
            sock.sendall(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: 127.0.0.1\r\n\r\n")
            received = b""
            with contextlib.suppress(OSError):
                while chunk := sock.recv(4096):
                    received += chunk
        head, _ = parse_raw_head(received)
        self.assertTrue(received.startswith(b"HTTP/1.1 400"), received[:40])
        self.assertEqual(head.get("strict-transport-security"), dispatch_module.HSTS_VALUE)
        assert_own_answer_headers(self, head)

    def test_the_busy_answer_carries_the_security_headers_and_hsts_over_tls(self):
        for https, expected in ((True, dispatch_module.HSTS_VALUE.encode("ascii")), (False, None)):
            sent = []

            async def send(message, sent=sent):
                sent.append(message)

            asyncio.run(asgi._send_busy(send, https=https))
            headers = dict(sent[0]["headers"])
            with self.subTest(https=https):
                self.assertEqual(sent[0]["status"], 503)
                self.assertEqual(headers.get(b"strict-transport-security"), expected)
                for name, value in dispatch_module.security_headers(sandbox=True):
                    self.assertEqual(headers.get(name.lower().encode("ascii")), value.encode("ascii"))

    def test_the_client_sees_the_configured_certificate(self):
        conn = http.client.HTTPSConnection(
            "127.0.0.1", self.port, timeout=10, context=client_context(self.cert)
        )
        try:
            conn.request("GET", "/healthz")
            self.assertEqual(conn.getresponse().status, 200)
            assert isinstance(conn.sock, ssl.SSLSocket)
            peer = conn.sock.getpeercert()
            assert peer is not None
            self.assertEqual(peer["subject"], ((("commonName", "127.0.0.1"),),))
        finally:
            conn.close()

    def test_only_tls_1_2_and_1_3_with_forward_secret_aead_suites_are_served(self):
        def handshake(context):
            raw = socket.create_connection(("127.0.0.1", self.port), timeout=10)
            with context.wrap_socket(raw, server_hostname="127.0.0.1") as sock:
                return sock.version(), sock.cipher()[0]

        modern = client_context(self.cert)
        version, _ = handshake(modern)
        self.assertEqual(version, "TLSv1.3")

        tls12 = client_context(self.cert)
        tls12.maximum_version = ssl.TLSVersion.TLSv1_2
        version, cipher = handshake(tls12)
        self.assertEqual(version, "TLSv1.2")
        self.assertTrue(cipher.startswith("ECDHE-"), cipher)
        self.assertTrue("GCM" in cipher or "CHACHA20" in cipher, cipher)

        for refused in ("ECDHE-ECDSA-AES128-SHA256", "ECDHE-ECDSA-AES256-SHA384", "ECDHE-ECDSA-AES128-SHA"):
            context = client_context(self.cert)
            context.maximum_version = ssl.TLSVersion.TLSv1_2
            context.set_ciphers(refused)
            with self.subTest(cipher=refused), self.assertRaises(ssl.SSLError):
                handshake(context)

    def test_an_rsa_certificate_serves_ecdhe_and_refuses_static_rsa_key_exchange(self):
        directory = tempfile.mkdtemp(prefix="prks-tls-rsa-")
        self.addCleanup(shutil.rmtree, directory, True)
        self.serve(*rsa_self_signed(directory, 3072))

        def tls12(ciphers):
            context = client_context(self.cert)
            context.maximum_version = ssl.TLSVersion.TLSv1_2
            context.set_ciphers(ciphers)
            raw = socket.create_connection(("127.0.0.1", self.port), timeout=10)
            with context.wrap_socket(raw, server_hostname="127.0.0.1") as sock:
                negotiated = sock.cipher()
                assert negotiated is not None
                return negotiated[0]

        self.assertEqual(tls12("ECDHE-RSA-AES128-GCM-SHA256"), "ECDHE-RSA-AES128-GCM-SHA256")
        for refused in ("AES128-GCM-SHA256", "AES256-GCM-SHA384"):
            with self.subTest(cipher=refused), self.assertRaises(ssl.SSLError):
                tls12(refused)

    def test_plain_http_to_the_tls_port_is_not_served(self):
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            received = b""
            with contextlib.suppress(OSError):
                while chunk := sock.recv(4096):
                    received += chunk
        # The TLS handshake fails: no HTTP response, only the connection closing.
        self.assertFalse(received.startswith(b"HTTP/"), received[:40])


class ShutdownTests(unittest.TestCase):
    def test_shutdown_before_serving_returns(self):
        httpd = server_module.make_server(("127.0.0.1", 0), _app(), HttpServerSettings())
        httpd.shutdown()
        httpd.serve_forever()  # returns at once: a stop was already requested
        httpd.server_close()

    def test_shutdown_waits_for_serving_to_end_and_closes_the_port(self):
        httpd = server_module.make_server(("127.0.0.1", 0), _app(), HttpServerSettings())
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        port = httpd.server_address[1]
        served = False
        deadline = time.monotonic() + 5
        while not served and time.monotonic() < deadline:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
            try:
                conn.request("GET", "/healthz")
                served = conn.getresponse().status == 200
            except OSError:
                time.sleep(0.05)
            finally:
                conn.close()
        self.assertTrue(served, "the server never answered before shutdown")
        httpd.shutdown()
        self.assertFalse(thread.is_alive() and (thread.join(5) or thread.is_alive()))
        httpd.server_close()
        with self.assertRaises(OSError):
            socket.create_connection(("127.0.0.1", port), timeout=1)


    def _serving(self, threads=2):
        httpd = server_module.make_server(("127.0.0.1", 0), _app(), HttpServerSettings(threads))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(httpd.server_close)
        return httpd, thread

    def _slow_get(self, started, seconds):
        original = asgi.dispatch

        def slow_or_normal(request):
            if request.path != "/slow":
                return original(request)
            started.set()
            time.sleep(seconds)
            return Response(200, [("Content-Length", "4")], b"slow")

        return mock.patch.object(asgi, "dispatch", slow_or_normal)

    def _get_slow(self, port, result):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                conn.request("GET", "/slow")
                response = conn.getresponse()
                result.append((response.status, response.read(), {k.lower(): v for k, v in response.getheaders()}))
                return
            except ConnectionRefusedError:
                time.sleep(0.05)
            except OSError as exc:
                result.append(exc)
                return
            finally:
                conn.close()

    def test_a_stop_lets_a_request_in_flight_finish(self):
        started = threading.Event()
        result: list = []
        with self._slow_get(started, 1.0):
            httpd, thread = self._serving()
            client = threading.Thread(target=self._get_slow, args=(httpd.server_address[1], result))
            client.start()
            self.assertTrue(started.wait(5), "the slow request never started")
            began = time.monotonic()
            httpd.shutdown()  # waits for serving to end
            took = time.monotonic() - began
            client.join(10)
        self.assertEqual([answer[:2] for answer in result], [(200, b"slow")])
        self.assertGreater(took, 0.5, "the stop did not wait for the request in flight")
        self.assertFalse(thread.is_alive() and (thread.join(5) or thread.is_alive()))

    def test_a_stop_ends_within_the_grace_when_a_request_outlives_it(self):
        started = threading.Event()
        result: list = []
        with mock.patch.object(asgi, "GRACEFUL_SHUTDOWN_SECONDS", 1), self._slow_get(started, 5.0):
            httpd, thread = self._serving()
            client = threading.Thread(target=self._get_slow, args=(httpd.server_address[1], result))
            client.start()
            self.assertTrue(started.wait(5), "the slow request never started")
            began = time.monotonic()
            httpd.shutdown()
            took = time.monotonic() - began
            client.join(10)
        self.assertLess(took, 4, "the stop waited past its grace for a request")
        self.assertEqual(len(result), 1)
        self.assertIsInstance(result[0], tuple, result[0])
        status, body, headers = result[0]
        self.assertEqual((status, json.loads(body)), (500, {"error": "internal_error"}))
        assert_own_answer_headers(self, headers)
        self.assertFalse(thread.is_alive() and (thread.join(5) or thread.is_alive()))

    def test_a_request_still_queued_when_a_stop_ends_its_grace_gets_the_security_headers(self):
        started = threading.Event()
        running: list = []
        queued: list = []
        with mock.patch.object(asgi, "GRACEFUL_SHUTDOWN_SECONDS", 1), self._slow_get(started, 5.0):
            httpd, thread = self._serving(threads=1)
            port = httpd.server_address[1]
            first = threading.Thread(target=self._get_slow, args=(port, running))
            first.start()
            self.assertTrue(started.wait(5), "the slow request never started")
            second = threading.Thread(target=self._get_slow, args=(port, queued))
            second.start()  # waits for the only thread
            app = httpd.app
            assert app is not None
            deadline = time.monotonic() + 5
            while app.admitted < 2 and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(app.admitted, 2, "the second request was not queued")
            httpd.shutdown()
            first.join(10)
            second.join(10)
        self.assertEqual(len(queued), 1)
        self.assertIsInstance(queued[0], tuple, queued[0])
        status, body, headers = queued[0]
        self.assertEqual((status, json.loads(body)), (500, {"error": "internal_error"}))
        assert_own_answer_headers(self, headers)
        self.assertFalse(thread.is_alive() and (thread.join(5) or thread.is_alive()))

    def test_repeated_servers_leave_no_request_threads_behind(self):
        def request_threads():
            return [t for t in threading.enumerate() if t.name == "prks-http"]

        # Threads an earlier test left winding down may exit meanwhile, so
        # count only the ones this test's servers started.
        before = set(request_threads())
        for _ in range(3):
            httpd, thread = self._serving()
            port = httpd.server_address[1]
            conns = []
            for _ in range(4):  # several at once, so the pool grows past one thread
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                deadline = time.monotonic() + 5
                while True:
                    try:
                        conn.request("GET", "/healthz")
                        break
                    except ConnectionRefusedError:
                        self.assertLess(time.monotonic(), deadline, "the server never answered")
                        time.sleep(0.05)
                        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                conns.append(conn)
            for conn in conns:
                self.assertEqual(conn.getresponse().status, 200)
                conn.close()
            httpd.shutdown()
            thread.join(5)
        def started_here():
            return [t for t in request_threads() if t not in before]

        deadline = time.monotonic() + 5
        while started_here() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(started_here(), [], "request threads outlived their server")

if __name__ == "__main__":
    unittest.main()
