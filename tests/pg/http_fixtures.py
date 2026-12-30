"""A real PRKS HTTP server with PostgreSQL authentication, for the PR 5/5 tests (L-ID-1 #626).

Each test gets a fresh migrated PostgreSQL database (``IdentityTestCase``)
and its own HTTP server (``make_server``) on a free loopback port, configured
the way ``run_server`` configures it, with the PostgreSQL Library of that
database bound to a storage root in a temporary directory (never ``data/``).
"""

from __future__ import annotations

import dataclasses
import http.client
import json
import os
import shutil
import tempfile
import threading
import uuid
from dataclasses import dataclass, field
from collections.abc import Sequence
from typing import Any, Optional
from urllib.parse import quote

from backend.domain.identity.login_limiter import LoginLimits, TrustedProxies
from backend.domain.identity.sessions import DEFAULT_LIFETIME
from backend.domain.identity.web_start import AuthMode, WebAuth, WebAuthSettings
from backend.web.routing import MUTATION_METHODS
from tests.contract_check import ContractCheck
from tests.pg.identity_fixtures import PASSWORD, IdentityTestCase
from tests.software_authenticator import SoftwareAuthenticator
from tests.tls_certificate import client_context, temporary_pair

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


@dataclass
class Response:
    status: int
    headers: list[tuple[str, str]]
    raw: bytes
    cookies: dict[str, dict[str, str]] = field(default_factory=dict)

    @property
    def body(self) -> Any:
        return json.loads(self.raw.decode("utf-8")) if self.raw else None

    def header(self, name: str) -> list[str]:
        return [value for key, value in self.headers if key.lower() == name.lower()]

    @property
    def text(self) -> str:
        """Everything the client received except Set-Cookie (where tokens belong)."""
        lines = [f"{k}: {v}" for k, v in self.headers if k.lower() != "set-cookie"]
        return "\n".join(lines) + "\n" + self.raw.decode("utf-8", "replace")


def _parse_set_cookie(value: str) -> tuple[str, dict[str, str]]:
    first, *attrs = [part.strip() for part in value.split(";")]
    name, _, cookie_value = first.partition("=")
    parsed = {"value": cookie_value}
    for attr in attrs:
        key, _, attr_value = attr.partition("=")
        parsed[key.lower()] = attr_value
    return name, parsed


_SENTINEL: Any = object()
# Sec-Fetch-Site header lists for a GET. A value of None sends no header line.
NOT_PAGE_OR_USER_FETCHES: tuple[list[tuple[str, Optional[str]]], ...] = (
    *([("Sec-Fetch-Site", value)] for value in ("cross-site", "same-site", "", None)),
    [("Sec-Fetch-Site", "same-origin"), ("Sec-Fetch-Site", "same-origin")],
)


class HttpAuthTestCase(IdentityTestCase):
    """Fresh PostgreSQL identity + a PRKS server on its Library per test.

    The server holds each typed route's answers to its OpenAPI contract
    (:mod:`tests.contract_check`); a test that saw an answer outside it fails.
    ``cookies`` is the signed-in session a subclass sets for its helpers.
    """

    cookies: dict[str, str]

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()  # skips without PRKS_TEST_DATABASE_URL
        from run_tests import apply_isolated_test_env

        apply_isolated_test_env(_PROJECT_DIR)
        from backend.storage.config import StorageConfig

        cls._tmpdir = tempfile.mkdtemp(prefix="prks-http-auth-")
        cls._storage = StorageConfig.for_testing(os.path.join(cls._tmpdir, "storage"))
        # Tests place managed PDF files under the root's pdfs directory.
        os.makedirs(cls._storage.pdfs_dir)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls._tmpdir, ignore_errors=True)
        super().tearDownClass()

    def setUp(self) -> None:
        super().setUp()
        # This test's database is a fresh one, so its Library is bound per test.
        from backend.server import bind_storage

        self.app = bind_storage(self._storage, library_database=self.db)
        self.owner = self.user("Owner")
        self.lib = self.run_sql(
            "SELECT library_id FROM prks.library_memberships WHERE user_id = %s", (self.owner,)
        )[0]["library_id"]
        self.instance_id = "IN-" + uuid.uuid4().hex.upper()
        self.port = 0
        self.tls_cert: Optional[str] = None
        self._contract_app: Any = None
        self._contract_check: Optional[ContractCheck] = None

    # -- the server --------------------------------------------------------------------

    def settings(self, mode: AuthMode = AuthMode.SESSION, **kwargs: Any) -> WebAuthSettings:
        kwargs.setdefault("limits", LoginLimits())
        kwargs.setdefault("lifetime", DEFAULT_LIFETIME)
        kwargs.setdefault("trusted_proxies", TrustedProxies())
        return WebAuthSettings(mode=mode, **kwargs)

    def serve(
        self,
        settings: Optional[WebAuthSettings] = None,
        *,
        auth: Any = _SENTINEL,
        jobs: Any = None,
        tls: bool = False,
        threads: Optional[int] = None,
    ) -> Optional[WebAuth]:
        """Start a server on a free loopback port; ``auth=None`` serves without ``PRKS_AUTH``.

        ``jobs`` is the PRKS_AUTH runtime's ``WebJobs`` (job diagnostics), as
        ``run_server`` sets it; its worker is not started here. ``tls`` serves
        HTTPS with a throwaway self-signed certificate, and :meth:`call` then
        speaks HTTPS to it. ``threads`` replaces the default PRKS_HTTP_THREADS.
        """
        from backend.web.settings import HttpServerSettings

        from backend.server import make_server

        if auth is _SENTINEL:
            auth = WebAuth(self.db, settings or self.settings(), self.instance_id, self.lib, hasher=self.hasher)
        http = HttpServerSettings()
        self.tls_cert = None
        if tls:
            cert, key = temporary_pair(self)
            http = HttpServerSettings(tls_cert_file=cert, tls_key_file=key)
            self.tls_cert = cert
        if threads is not None:
            http = dataclasses.replace(http, threads=threads)
        app = self.app
        if self._contract_app is not app:
            check = ContractCheck()
            app.routes = check.wrap(app.routes)
            self._contract_app = app
            self._contract_check = check
            self.addCleanup(self._assert_contract_kept, check)
        app.bind_host = "127.0.0.1"
        app.trusted_hosts = frozenset()
        app.auth = auth
        app.jobs = jobs
        if auth is not None:
            app.trust_public_origin(auth.settings.public_origin)
        httpd = make_server(("127.0.0.1", 0), app, http)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        self.port = httpd.server_address[1]
        self.httpd = httpd
        return auth

    def _assert_contract_kept(self, check: ContractCheck) -> None:
        report = check.report()
        if report is not None:
            self.fail(report)

    @property
    def origin(self) -> str:
        scheme = "https" if self.tls_cert else "http"
        return f"{scheme}://127.0.0.1:{self.port}"

    # -- requests ----------------------------------------------------------------------

    def call(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        cookies: Optional[dict[str, str]] = None,
        headers: Optional[Sequence[tuple[str, Optional[str]]]] = None,
        origin: Optional[str] = _SENTINEL,
        epoch: Any = None,
        host: Optional[str] = None,
        content_type: Optional[str] = None,
    ) -> Response:
        conn: http.client.HTTPConnection
        if self.tls_cert:
            conn = http.client.HTTPSConnection(
                "127.0.0.1", self.port, timeout=30, context=client_context(self.tls_cert)
            )
        else:
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", host or f"127.0.0.1:{self.port}")
            for name, value in self._request_headers(method, cookies, headers, origin, epoch):
                conn.putheader(name, value)
            payload = b""
            if isinstance(body, bytes):
                payload = body
                conn.putheader("Content-Type", content_type or (
                    "image/png" if body.startswith(b"\x89PNG") else "application/pdf"))
            elif body is not None:
                payload = json.dumps(body).encode("utf-8")
                conn.putheader("Content-Type", "application/json")
            if body is not None or method in ("POST", "PUT", "PATCH"):
                conn.putheader("Content-Length", str(len(payload)))
            conn.endheaders(payload or None)
            res = conn.getresponse()
            raw = res.read()
            response = Response(res.status, list(res.getheaders()), raw)
        finally:
            conn.close()
        if self._contract_check is not None:
            # Sign-in, session and setup never reach a route.
            self._contract_check.check_admission(method, path, response.status, response.headers, raw, body)
            self._contract_check.check_sent(method, path, response.status, response.headers)
            self._contract_check.check_private_sent(method, path, response.status, response.headers)
        for name, value in response.headers:
            if name.lower() == "set-cookie":
                cookie_name, parsed = _parse_set_cookie(value)
                response.cookies[cookie_name] = parsed
        return response

    def _request_headers(
        self,
        method: str,
        cookies: Optional[dict[str, str]],
        headers: Optional[Sequence[tuple[str, Optional[str]]]],
        origin: Optional[str],
        epoch: Any,
    ) -> list[tuple[str, str]]:
        out: list[tuple[str, str]] = []
        if method not in ("GET", "HEAD") and origin is not None:
            out.append(("Origin", self.origin if origin is _SENTINEL else origin))
        if cookies:
            out.append(("Cookie", "; ".join(f"{k}={v}" for k, v in cookies.items())))
        if epoch is not None:
            out.append(("PRKS-Library-Epoch", str(epoch)))
        extra = list(headers or [])
        if method in ("GET", "HEAD") and not any(name.lower() == "sec-fetch-site" for name, _ in extra):
            # A read from the PRKS page, as a browser marks it; a test that names its own value keeps it.
            out.append(("Sec-Fetch-Site", "same-origin"))
        # A header named with the value None is not sent: it only suppresses the default above.
        sent = [(name, value) for name, value in extra if value is not None]
        if method in MUTATION_METHODS and not any(name.lower() == "prks-request-key" for name, _ in sent):
            # A fresh key per request, as a client sends; a test that names its own key keeps it.
            out.append(("PRKS-Request-Key", str(uuid.uuid4())))
        return out + sent

    def sign_in_password(self, login: str = "Owner", password: str = PASSWORD, **kwargs: Any) -> Response:
        """The password step alone."""
        return self.call("POST", "/api/login", body={"login": login, "password": password}, **kwargs)

    def sign_in(self, login: str = "Owner", password: str = PASSWORD, **kwargs: Any) -> Response:
        """A whole sign-in: the password, then the account's software passkey when the server asks for it."""
        first = self.sign_in_password(login, password, **kwargs)
        if first.status != 200 or (first.body or {}).get("signed_in") is not False:
            return first
        return self.answer_passkey(first, **kwargs)

    @staticmethod
    def set_cookies(answer: Response) -> dict[str, dict[str, str]]:
        """The cookies an answer set to a value; a cleared cookie keeps nothing."""
        return {name: parsed for name, parsed in answer.cookies.items() if parsed["value"]}

    def spend(self, code: Any, new_password: Any, **kwargs: Any) -> Response:
        """``POST /api/account/setup`` as the sign-in page sends it: with a new software passkey when asked for one."""
        options = self.call("POST", "/api/account/setup/passkey", body={"code": code, "new_password": new_password}, **kwargs)
        body: dict[str, Any] = {"code": code, "new_password": new_password}
        if options.status == 200 and options.body["passkey"] is not None:
            from tests.software_authenticator import b64url

            authenticator = SoftwareAuthenticator(self.origin)
            body["passkey"] = authenticator.create(options.body["passkey"])
            self.authenticators[b64url(authenticator.credential_id)] = authenticator
        return self.call("POST", "/api/account/setup", body=body, **kwargs)

    def sign_in_cookie(self, answer: Response) -> dict[str, str]:
        """The waiting sign-in cookie an answer set."""
        for name, parsed in answer.cookies.items():
            if name.endswith("prks_sign_in"):
                return {name: parsed["value"]}
        raise AssertionError("no waiting sign-in cookie")

    def answer_passkey(self, first: Response, *, cookies: Optional[dict[str, str]] = None,
                       answer: Optional[dict[str, Any]] = None, trusted: Any = None, **kwargs: Any) -> Response:
        options = first.body["passkey"]
        ids = [entry["id"] for entry in options["allowCredentials"]]
        origin = kwargs.get("origin", _SENTINEL)
        answer = {"origin": self.origin if origin in (_SENTINEL, None) else origin, **(answer or {})}
        credential = self.authenticator_for(ids).get(options, **answer)
        kwargs.pop("body", None)
        return self.call("POST", "/api/login/passkey", body={"credential": credential, "trusted": trusted},
                         cookies={**(cookies or {}), **self.sign_in_cookie(first)}, **kwargs)

    def session_cookie(self, login: str = "Owner") -> dict[str, str]:
        res = self.sign_in(login)
        self.assertEqual(res.status, 200, res.raw)
        return {"prks_session": res.cookies["prks_session"]["value"]}

    def library_epoch(self, library_id: Optional[str] = None) -> int:
        return int(
            self.run_sql("SELECT epoch FROM prks.libraries WHERE id = %s", (library_id or self.lib,))[0][
                "epoch"
            ]
        )

    def upload_pdf(self, data: bytes, name: str = "paper.pdf", content_type: str = "application/pdf",
                   status: int = 201) -> dict[str, Any]:
        """``POST /api/processing-items`` as ``self.cookies``: ``data`` into Files for Processing; the new item."""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.putrequest("POST", "/api/processing-items", skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", f"127.0.0.1:{self.port}")
            for header, value in self._request_headers("POST", self.cookies, [], self.origin, self.library_epoch()):
                conn.putheader(header, value)
            conn.putheader("Idempotency-Key", uuid.uuid4().hex)
            conn.putheader("PRKS-Filename", quote(name))
            conn.putheader("Content-Type", content_type)
            conn.putheader("Content-Length", str(len(data)))
            conn.endheaders(data)
            res = conn.getresponse()
            answer = Response(res.status, list(res.getheaders()), res.read())
        finally:
            conn.close()
        if self._contract_check is not None:
            self._contract_check.check_private_sent("POST", "/api/processing-items", answer.status, answer.headers)
        self.assertEqual(answer.status, status, answer.raw[:2000])
        return answer.body["item"] if status == 201 else answer.body

    def create_pdf_work(self, title: str, text: str, name: str = "paper.pdf", *, data: Optional[bytes] = None,
                        content_type: str = "application/pdf", **draft: Any) -> dict[str, Any]:
        """A Work with a PDF, as New File creates it: uploaded, its draft written, imported. ``{"id": ...}``."""
        from tests.pg.test_search_text import pdf_bytes

        item = self.upload_pdf(pdf_bytes(text) if data is None else data, name, content_type)
        for method, path, body in (
                ("PATCH", f"/api/processing-items/{item['id']}", {"revision": item["revision"], "title": title, **draft}),
                ("POST", f"/api/processing-items/{item['id']}/import", {})):
            res = self.call(method, path, body=body, cookies=self.cookies, epoch=self.library_epoch())
            self.assertIn(res.status, (200, 201), res.raw[:2000])
        return {"id": res.body["work_id"]}

    def add_tag(self, cookies: Optional[dict[str, str]], name: str = "T", **kwargs: Any) -> Response:
        kwargs.setdefault("epoch", self.library_epoch())
        return self.call("POST", "/api/tags", body={"name": f"{name}-{uuid.uuid4().hex[:8]}"},
                         cookies=cookies, **kwargs)
