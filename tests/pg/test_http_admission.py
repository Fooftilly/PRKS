"""Admission of every other ``/api/`` route: authorization, epoch, CSRF, proxies, loopback owner.

§9.3, §9.4, §10.4, §13.3; L-ID-1 #626, PR 5/5. Routes are today's SQLite
routes; admission decides with the PR 4/5 helpers before any of them runs.
``POST /api/tags`` stands for a Library mutation, ``GET /api/tags`` for a read.
"""

from __future__ import annotations

from typing import Any, Optional

import psycopg

from backend.api import session as session_api
from backend.domain.identity import sessions
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LIBRARY_LOCK_KEY_SQL
from backend.domain.identity.login_limiter import TrustedProxies
from backend.domain.identity.request_context import EPOCH_MAX
from backend.domain.identity.web_start import AuthMode
from backend.web.hosts import parse_request_origin
from backend.web.http import Headers
from tests.pg.http_fixtures import HttpAuthTestCase, Response
from tests.narrowing import require


class AdmissionTestCase(HttpAuthTestCase):
    def tags(self) -> int:
        """How many tags the test's Library holds."""
        return self.run_sql("SELECT count(*) AS n FROM prks.tags WHERE library_id = %s", (self.lib,))[0]["n"]

    def assert_refused(self, res: Response, status: int, code: str) -> None:
        self.assertEqual(res.status, status, res.raw)
        self.assertEqual(res.body["error"], code)
        self.assertNotIn(self.lib, res.text)


class AuthorizationTests(AdmissionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()

    def test_removed_membership_refuses_the_next_read_and_write(self) -> None:
        cookies = self.session_cookie()
        self.assertEqual(self.add_tag(cookies).status, 200)
        self.run_sql("DELETE FROM prks.library_memberships")
        before = self.tags()
        self.assert_refused(self.call("GET", "/api/tags", cookies=cookies), 401, "not_authenticated")
        self.assert_refused(self.add_tag(cookies), 401, "not_authenticated")
        self.assertEqual(self.tags(), before)

    def test_demoting_an_editor_refuses_the_next_write(self) -> None:
        self.user("Editor", library=self.lib, role="editor")
        cookies = self.session_cookie("Editor")
        self.assertEqual(self.add_tag(cookies).status, 200)
        self.run_sql("UPDATE prks.library_memberships SET role = 'reader' WHERE role = 'editor'")
        before = self.tags()
        self.assert_refused(self.add_tag(cookies), 403, "forbidden")
        self.assertEqual(self.tags(), before)
        self.assertEqual(self.call("GET", "/api/tags", cookies=cookies).status, 200)
        session = self.call("GET", "/api/session", cookies=cookies)
        self.assertEqual(session.body["library"]["role"], "reader")

    def test_library_administration_needs_the_owner(self) -> None:
        self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        owner = self.session_cookie()
        epoch = self.library_epoch()
        self.assert_refused(
            self.call("PATCH", "/api/settings", body={}, cookies=editor, epoch=epoch), 403, "forbidden"
        )
        self.assert_refused(self.call("GET", "/api/backups/download", cookies=editor), 403, "forbidden")
        res = self.call("PATCH", "/api/settings", body={}, cookies=owner, epoch=epoch)
        self.assertNotIn(res.status, (401, 403))

    def test_other_library_stays_invisible(self) -> None:
        other = self.library("Other")
        self.user("Stranger", library=other, role="owner")
        self.run_sql("UPDATE prks.libraries SET epoch = 7 WHERE id = %s", (other,))
        cookies = self.session_cookie()
        res = self.call(
            "GET", f"/api/session?library_id={other}", cookies=cookies,
            headers=[("PRKS-Library-Id", other)],
        )
        self.assertEqual(res.body["library"]["id"], self.lib)
        self.assertNotIn(other, res.text)
        self.assertNotIn("Other", res.text)
        # The other Library's epoch is not this Library's: refused, and nothing says why beyond that.
        stale = self.add_tag(cookies, epoch=7)
        self.assert_refused(stale, 409, "LIBRARY_EPOCH_CHANGED")
        self.assertNotIn(other, stale.text)

    def test_a_session_never_moves_to_another_library(self) -> None:
        other = self.library("Other")
        self.join(self.owner, other, "owner")
        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=self.owner, library_id=self.lib))
        cookies = {"prks_session": new.token.reveal()}
        self.run_sql("DELETE FROM prks.library_memberships WHERE library_id = %s", (self.lib,))
        # Still a member of Other, but this session was for the Library it lost.
        self.assert_refused(self.call("GET", "/api/session", cookies=cookies), 401, "not_authenticated")
        self.assert_refused(self.add_tag(cookies, epoch=1), 401, "not_authenticated")

    def test_a_reader_exports_citations_without_an_epoch(self) -> None:
        """``POST /api/citations`` is a read: a reader may send it, and it is not epoch-fenced (#41)."""
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        before = self.library_epoch()
        res = self.call("POST", "/api/citations", body={"work_ids": ["W-NONE"], "format": "csl-json"},
                        cookies=reader, epoch=None)
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(res.body, {"format": "csl-json", "items": [], "missing": ["W-NONE"]})
        self.assertEqual(self.library_epoch(), before)
        self.assert_refused(
            self.call("POST", "/api/citations", body={"work_ids": [], "format": "csl-json"}, cookies=None),
            401, "not_authenticated")

    def test_a_valid_session_is_not_authorization(self) -> None:
        cookies = self.session_cookie()
        # The membership row is what authorizes: a reader role refuses the write
        # even though the session itself is untouched.
        self.run_sql("UPDATE prks.library_memberships SET role = 'reader'")
        self.assert_refused(self.add_tag(cookies), 403, "forbidden")

    def test_no_request_input_grants_administration(self) -> None:
        """The actor and its authority come only from the session row and the membership (#695 finding 1)."""
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        epoch = self.library_epoch()
        spoofed = [
            ("X-PRKS-Source", "admin"), ("X-PRKS-Role", "owner"), ("X-PRKS-Capability", "admin_instance"),
            ("X-PRKS-User", self.owner), ("PRKS-Library-Id", self.lib), ("X-Forwarded-User", "Owner"),
            ("Authorization", "Bearer admin"), ("X-PRKS-Session", "admin"),
        ]
        body = {"source": "admin", "role": "owner", "user_id": self.owner, "capability": "admin_instance"}
        query = f"?source=admin&role=owner&user_id={self.owner}&library_id={self.lib}"
        before = self.tags()
        res = self.call("PATCH", "/api/settings" + query, body=body, cookies=reader, epoch=epoch, headers=spoofed)
        self.assert_refused(res, 403, "forbidden")
        self.assert_refused(
            self.call("GET", "/api/backups/download" + query, cookies=reader, headers=spoofed), 403, "forbidden"
        )
        # Without a session the same inputs are nobody at all.
        self.assert_refused(
            self.call("PATCH", "/api/settings" + query, body=body, epoch=epoch, headers=spoofed),
            401, "not_authenticated",
        )
        self.assert_refused(
            self.call("POST", "/api/tags" + query, body={"name": "x", **body}, epoch=epoch, headers=spoofed),
            401, "not_authenticated",
        )
        # A forged cookie in place of the session's token is nobody too.
        for forged in ("admin", self.owner, "0" * 64):
            with self.subTest(cookie=forged):
                self.assert_refused(
                    self.call("PATCH", "/api/settings", body={}, cookies={"prks_session": forged}, epoch=epoch),
                    401, "not_authenticated",
                )
        self.assertEqual(self.tags(), before)

    def test_only_the_served_library_is_reachable(self) -> None:
        """The SQLite store behind admission is one Library's; a session for another is nobody."""
        other = self.library("Other")
        stranger = self.user("Stranger", library=other, role="owner")
        before = self.tags()
        res = self.sign_in("Stranger")
        self.assert_refused(res, 401, "invalid_credentials")
        self.assertEqual(
            self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL",
                         (stranger,))[0]["n"], 0,
        )
        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=stranger, library_id=other))
        cookies = {"prks_session": new.token.reveal()}
        self.assert_refused(self.call("GET", "/api/session", cookies=cookies), 401, "not_authenticated")
        self.assert_refused(self.call("GET", "/api/tags", cookies=cookies), 401, "not_authenticated")
        self.assert_refused(self.add_tag(cookies, epoch=self.library_epoch(other)), 401, "not_authenticated")
        self.assertEqual(self.tags(), before)

    def test_a_session_for_another_library_is_not_renewed(self) -> None:
        other = self.library("Other")
        stranger = self.user("Stranger", library=other, role="owner")
        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=stranger, library_id=other))
        self.run_sql("UPDATE prks.sessions SET last_used_at = now() - interval '2 days' WHERE id = %s",
                     (new.session_id,))
        before = self.run_sql("SELECT last_used_at, expires_at FROM prks.sessions WHERE id = %s", (new.session_id,))
        cookies = {"prks_session": new.token.reveal()}
        self.assert_refused(self.call("GET", "/api/tags", cookies=cookies), 401, "not_authenticated")
        self.assert_refused(self.call("GET", "/api/session", cookies=cookies), 401, "not_authenticated")
        after = self.run_sql("SELECT last_used_at, expires_at FROM prks.sessions WHERE id = %s", (new.session_id,))
        self.assertEqual(after, before)

    def test_a_login_for_another_library_looks_like_a_wrong_password(self) -> None:
        """No session, device token or limiter reset for a Library this server does not serve (#708 review)."""
        other = self.library("Other")
        stranger = self.user("Stranger", library=other, role="owner")
        right = self.sign_in("Stranger")
        wrong = self.sign_in("Stranger", password="not the password")
        for res in (right, wrong):
            self.assert_refused(res, 401, "invalid_credentials")
            self.assertEqual(res.header("Set-Cookie"), [])
        self.assertEqual(right.raw, wrong.raw)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE user_id = %s", (stranger,))[0]["n"], 0)

    def test_a_member_of_several_libraries_signs_in_to_the_served_one(self) -> None:
        other = self.library("Other")
        both = self.user("Both", library=self.lib, role="editor")
        self.join(both, other, "owner")
        res = self.sign_in("Both")
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(res.body["session"]["library"]["id"], self.lib)

    def test_a_login_for_another_library_keeps_the_browsers_session(self) -> None:
        other = self.library("Other")
        self.user("Stranger", library=other, role="owner")
        cookies = self.session_cookie()
        self.assert_refused(self.sign_in("Stranger", cookies=cookies), 401, "invalid_credentials")
        self.assertEqual(self.call("GET", "/api/session", cookies=cookies).status, 200)

    def test_no_route_needs_instance_administration(self) -> None:
        """Instance administration is the host admin CLI's only, so no HTTP route asks for it."""
        paths = ["/api/settings", "/api/backups", "/api/backups/download", "/api/tags", "/api/session",
                 "/api/client-errors", "/api/diagnostics/performance/reset", "/api/admin", "/api/instance"]
        for method in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"):
            for path in paths:
                with self.subTest(method=method, path=path):
                    self.assertIsNot(session_api.route_capability(method, path), Capability.ADMIN_INSTANCE)


class EpochTests(AdmissionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.cookies = self.session_cookie()

    def test_missing_epoch_is_refused_before_writing(self) -> None:
        before = self.tags()
        res = self.call("POST", "/api/tags", body={"name": "no epoch"}, cookies=self.cookies)
        self.assert_refused(res, 400, "LIBRARY_EPOCH_REQUIRED")
        self.assertEqual(self.tags(), before)

    def test_malformed_epochs_are_refused(self) -> None:
        before = self.tags()
        # (Leading and trailing spaces are not part of a header value in HTTP.)
        for value in ("abc", "0", "007", "01", "+1", "-1", "1.0", "1 1", "1e3", "\u00b2", "9" * 19,
                      str(EPOCH_MAX + 1), "1" + "0" * 19):
            with self.subTest(value=value):
                res = self.call(
                    "POST", "/api/tags", body={"name": "x"}, cookies=self.cookies,
                    headers=[("PRKS-Library-Epoch", value)],
                )
                self.assert_refused(res, 400, "LIBRARY_EPOCH_REQUIRED")
        twice = self.call(
            "POST", "/api/tags", body={"name": "x"}, cookies=self.cookies,
            headers=[("PRKS-Library-Epoch", "1"), ("PRKS-Library-Epoch", "1")],
        )
        self.assert_refused(twice, 400, "LIBRARY_EPOCH_REQUIRED")
        self.assertEqual(self.tags(), before)

    def test_stale_and_current_epochs(self) -> None:
        self.run_sql("UPDATE prks.libraries SET epoch = 2")  # a restore committed
        before = self.tags()
        for stale in (1, 3):
            with self.subTest(epoch=stale):
                self.assert_refused(self.add_tag(self.cookies, epoch=stale), 409, "LIBRARY_EPOCH_CHANGED")
        self.assertEqual(self.tags(), before)
        res = self.add_tag(self.cookies, epoch=2)
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(res.header("PRKS-Library-Epoch"), ["2"])
        self.assertEqual(self.tags(), before + 1)

    def test_refusal_precedence(self) -> None:
        """Only an authorized user learns that its epoch is stale (#695 finding 7)."""
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        self.run_sql("UPDATE prks.libraries SET epoch = 2")
        self.assert_refused(self.add_tag({"prks_session": "gone"}, epoch=1), 401, "not_authenticated")
        self.assert_refused(self.add_tag({"prks_session": "gone"}, epoch=None), 401, "not_authenticated")
        self.assert_refused(self.add_tag(reader, epoch=None), 400, "LIBRARY_EPOCH_REQUIRED")
        self.assert_refused(self.add_tag(reader, epoch=1), 403, "forbidden")
        self.assert_refused(self.add_tag(self.cookies, epoch=1), 409, "LIBRARY_EPOCH_CHANGED")
        self.run_sql("UPDATE prks.libraries SET maintenance = 'restore'")
        self.assert_refused(self.add_tag(reader, epoch=1), 403, "forbidden")
        self.assert_refused(self.add_tag(self.cookies, epoch=1), 503, "MAINTENANCE")

    def test_every_positive_bigint_epoch_is_accepted(self) -> None:
        """A 19-digit epoch, up to the largest ``bigint``, fences like any other (#695 finding 5)."""
        for epoch in (10**18, EPOCH_MAX):
            with self.subTest(epoch=epoch):
                self.run_sql("UPDATE prks.libraries SET epoch = %s", (epoch,))
                res = self.add_tag(self.cookies, epoch=epoch)
                self.assertEqual(res.status, 200, res.raw)
                self.assertEqual(res.header("PRKS-Library-Epoch"), [str(epoch)])
                self.assert_refused(self.add_tag(self.cookies, epoch=epoch - 1), 409, "LIBRARY_EPOCH_CHANGED")
                session = self.call("GET", "/api/session", cookies=self.cookies)
                self.assertEqual(session.body["library"]["epoch"], epoch)

    def test_an_optional_json_body_may_be_left_out(self) -> None:
        """The contract marks these bodies optional: an empty JSON body is a 200, under the live check."""
        empty = [("Content-Type", "application/json")]
        settings = self.call("PATCH", "/api/settings", cookies=self.cookies, epoch=1, headers=empty)
        self.assertEqual(settings.status, 200, settings.raw)
        report = self.call("POST", "/api/client-errors", cookies=self.cookies, headers=empty)
        self.assertEqual(report.status, 200, report.raw)

    def test_reads_and_non_library_mutations_take_no_epoch(self) -> None:
        res = self.call("GET", "/api/tags", cookies=self.cookies)
        self.assertEqual(res.status, 200)
        self.assertEqual(res.header("PRKS-Library-Epoch"), ["1"])
        report = self.call(
            "POST", "/api/client-errors", body={"message": "x"}, cookies=self.cookies
        )
        self.assertNotIn(report.status, (400, 401, 403, 409))
        self.assertEqual(self.call("POST", "/api/logout", cookies=self.cookies).status, 200)


class MaintenanceTests(AdmissionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.cookies = self.session_cookie()

    def test_maintenance_flag(self) -> None:
        self.run_sql("UPDATE prks.libraries SET maintenance = 'restore'")
        before = self.tags()
        self.assert_refused(self.add_tag(self.cookies), 503, "MAINTENANCE")
        self.assertEqual(self.tags(), before)
        self.assertEqual(self.call("GET", "/api/tags", cookies=self.cookies).status, 200)
        # Only an authorized actor learns about maintenance.
        self.assert_refused(self.add_tag(None), 401, "not_authenticated")

    def test_restore_holding_the_maintenance_lock(self) -> None:
        with psycopg.connect(self.harness.conninfo(self.name), autocommit=True) as conn:
            conn.execute("SELECT pg_advisory_lock(" + LIBRARY_LOCK_KEY_SQL + ")", (self.lib,))
            before = self.tags()
            self.assert_refused(self.add_tag(self.cookies), 503, "MAINTENANCE")
            self.assertEqual(self.tags(), before)
            self.assertEqual(self.call("GET", "/api/tags", cookies=self.cookies).status, 200)
            conn.execute("UPDATE prks.libraries SET epoch = epoch + 1 WHERE id = %s", (self.lib,))
        # After the restore, the epoch the browser held is stale.
        self.assert_refused(self.add_tag(self.cookies, epoch=1), 409, "LIBRARY_EPOCH_CHANGED")
        self.assertEqual(self.add_tag(self.cookies, epoch=2).status, 200)


class CsrfTests(AdmissionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.cookies = self.session_cookie()

    def tag(self, origin: Any, headers: Optional[list[tuple[str, str]]] = None) -> Response:
        return self.add_tag(self.cookies, origin=origin, headers=headers)

    def test_matching_origin_or_same_origin_fetch(self) -> None:
        self.assertEqual(self.tag(self.origin).status, 200)
        self.assertEqual(self.tag(None, [("Sec-Fetch-Site", "same-origin")]).status, 200)
        self.assertEqual(
            self.tag(self.origin, [("Sec-Fetch-Site", "same-origin")]).status, 200
        )

    def test_cross_origin_and_malformed_requests_are_refused(self) -> None:
        port = self.port
        cases: list[tuple[Any, list[tuple[str, str]]]] = [
            (None, []),
            ("http://evil.example", []),
            (f"http://localhost:{port}", []),  # another origin than the one requested
            ("null", []),
            (f"https://127.0.0.1:{port}", []),  # scheme mismatch
            (f"http://127.0.0.1:{port + 1}", []),
            (f"http://127.0.0.1:{port}/", []),
            (f"http://user@127.0.0.1:{port}", []),
            (self.origin, [("Origin", self.origin)]),  # sent twice
            (self.origin, [("Sec-Fetch-Site", "cross-site")]),
            (self.origin, [("Sec-Fetch-Site", "same-site")]),
            (None, [("Sec-Fetch-Site", "none")]),
            (None, [("Sec-Fetch-Site", "same-origin"), ("Sec-Fetch-Site", "same-origin")]),
        ]
        before = self.tags()
        for origin, headers in cases:
            with self.subTest(origin=origin, headers=headers):
                self.assert_refused(self.tag(origin, headers), 403, "origin_not_allowed")
        self.assertEqual(self.tags(), before)

    def test_the_citation_read_keeps_the_origin_check(self) -> None:
        body = {"work_ids": ["W-NONE"], "format": "csl-json"}
        self.assert_refused(
            self.call("POST", "/api/citations", body=body, cookies=self.cookies, origin="http://evil.example"),
            403, "origin_not_allowed")
        self.assertEqual(self.call("POST", "/api/citations", body=body, cookies=self.cookies).status, 200)

    def test_identity_routes_are_protected_too(self) -> None:
        attempts = self.attempts()
        res = self.sign_in(origin="http://evil.example")
        self.assert_refused(res, 403, "origin_not_allowed")
        self.assertEqual(self.attempts(), attempts, "a refused cross-origin login is not counted")
        self.assert_refused(
            self.call("POST", "/api/logout", cookies=self.cookies, origin="http://evil.example"),
            403, "origin_not_allowed",
        )
        self.assertEqual(self.call("GET", "/api/session", cookies=self.cookies).status, 200)

    def test_public_https_origin(self) -> None:
        self.serve(self.settings(public_origin=("https", "prks.example", None), trusted_proxies=TrustedProxies.parse("127.0.0.1")))
        login = self.sign_in(host="prks.example", origin="https://prks.example")
        self.assertEqual(login.status, 200, login.raw)
        cookies = {"__Host-prks_session": login.cookies["__Host-prks_session"]["value"]}
        ok = self.add_tag(cookies, host="prks.example", origin="https://prks.example")
        self.assertEqual(ok.status, 200, ok.raw)
        for origin in ("http://prks.example", "https://prks.example:8443", "https://evil.example"):
            with self.subTest(origin=origin):
                res = self.add_tag(cookies, host="prks.example", origin=origin)
                self.assert_refused(res, 403, "origin_not_allowed")
        # With a public origin, the server's own plain-http origin is not it either.
        direct = self.add_tag(cookies, origin=self.origin)
        self.assert_refused(direct, 403, "origin_not_allowed")


class ProxyTests(AdmissionTestCase):
    SPOOF = [
        ("X-Forwarded-For", "203.0.113.9"),
        ("X-Forwarded-Host", "evil.example"),
        ("X-Forwarded-Proto", "https"),
        ("Forwarded", "for=203.0.113.9;host=evil.example;proto=https"),
        ("X-Real-IP", "203.0.113.9"),
    ]
    HTTPS: dict[str, Any] = {"host": "prks.example", "origin": "https://prks.example"}

    def behind_proxy(self, trusted: str) -> None:
        self.serve(self.settings(
            public_origin=("https", "prks.example", None), trusted_proxies=TrustedProxies.parse(trusted),
        ))

    def test_forwarded_headers_cannot_enable_plain_http(self) -> None:
        # Each one alone means a proxy is in between: plain HTTP is then no
        # longer the loopback exception, so it is refused, not trusted.
        self.serve()
        cookies = self.session_cookie()
        before = self.attempts()
        for header in self.SPOOF:
            with self.subTest(header=header[0]):
                self.assert_refused(self.sign_in("Nobody", headers=[header]), 403, "https_required")
                self.assert_refused(
                    self.call("GET", "/api/session", cookies=cookies, headers=[header]), 403, "https_required"
                )
                self.assert_refused(self.add_tag(cookies, headers=[header]), 403, "https_required")
        self.assertEqual(self.attempts(), before)

    def test_a_trusted_proxy_forwards_the_address(self) -> None:
        self.behind_proxy("127.0.0.1")
        res = self.sign_in("Nobody", headers=[("X-Forwarded-For", "198.51.100.1, 203.0.113.9")], **self.HTTPS)
        self.assertEqual(res.status, 401, res.raw)
        self.assertEqual(sorted(self.attempts()), ["acct:nobody", "ip:203.0.113.9"])

    def test_behind_a_proxy_only_the_proxy_gets_plain_http(self) -> None:
        # The process trusts 192.0.2.10 only; this test's peer is 127.0.0.1,
        # a direct connection past the proxy.
        self.behind_proxy("192.0.2.10")
        for headers in ([], self.SPOOF):
            with self.subTest(headers=bool(headers)):
                self.assert_refused(self.sign_in(headers=headers, **self.HTTPS), 403, "https_required")
                self.assert_refused(self.call("GET", "/api/session", headers=headers, **self.HTTPS), 403,
                                    "https_required")
        self.assertEqual(sorted(self.attempts()), [])

    def test_forwarded_headers_never_set_the_expected_origin(self) -> None:
        self.behind_proxy("127.0.0.1")
        session = self.sign_in(**self.HTTPS).cookies["__Host-prks_session"]["value"]
        cookies = {"__Host-prks_session": session}
        for origin in ("https://evil.example", f"https://127.0.0.1:{self.port}"):
            res = self.add_tag(cookies, host="prks.example", origin=origin, headers=self.SPOOF)
            self.assert_refused(res, 403, "origin_not_allowed")


class PlainHttpBoundaryTests(AdmissionTestCase):
    def request(self, peer: str, *, headers: Optional[list[tuple[str, str]]] = None,
                scheme: str = "http") -> Any:
        return session_api.HttpRequest(
            method="GET", path="/api/session", headers=Headers(headers or []), peer=peer,
            request_host=("127.0.0.1", self.port), scheme=scheme, parse_origin=parse_request_origin,
            read_json=lambda _session: {},
        )

    def test_a_non_loopback_plain_http_peer_is_refused(self) -> None:
        auth = require(self.serve())
        for peer in ("192.0.2.7", "10.8.0.2", "::ffff:192.0.2.7", "fe80::1%eth0", "not-an-address"):
            with self.subTest(peer=peer):
                outcome = session_api.handle(auth, self.request(peer))
                assert isinstance(outcome, session_api.Reply)
                self.assertEqual((outcome.status, outcome.body["error"]), (403, "https_required"))
        for peer in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            with self.subTest(peer=peer):
                outcome = session_api.handle(auth, self.request(peer))
                assert isinstance(outcome, session_api.Reply)
                self.assertEqual(outcome.status, 401)  # past the transport check, then not signed in

    def test_https_served_by_prks_is_accepted_from_any_peer(self) -> None:
        auth = require(self.serve())
        outcome = session_api.handle(auth, self.request("192.0.2.7", scheme="https"))
        assert isinstance(outcome, session_api.Reply)
        self.assertEqual(outcome.status, 401)

    def test_a_proxy_peer_must_be_trusted(self) -> None:
        auth = require(self.serve(self.settings(
            public_origin=("https", "prks.example", None), trusted_proxies=TrustedProxies.parse("192.0.2.10"),
        )))
        refused = session_api.handle(auth, self.request("192.0.2.11", headers=[("X-Forwarded-Proto", "https")]))
        assert isinstance(refused, session_api.Reply)
        self.assertEqual((refused.status, refused.body["error"]), (403, "https_required"))
        trusted = session_api.handle(auth, self.request("192.0.2.10"))
        assert isinstance(trusted, session_api.Reply)
        self.assertEqual(trusted.status, 401)


class LoopbackOwnerTests(AdmissionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.auth = require(self.serve(self.settings(AuthMode.LOOPBACK_OWNER)))

    def test_requests_act_as_the_owner_with_the_epoch_fence(self) -> None:
        res = self.call("GET", "/api/session")
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(res.body["user"]["id"], self.owner)
        self.assertEqual(res.body["auth_mode"], "loopback-owner")
        self.assertEqual(res.cookies, {}, "the owner's token never leaves the process")
        self.assert_refused(self.call("POST", "/api/tags", body={"name": "x"}), 400, "LIBRARY_EPOCH_REQUIRED")
        self.assertEqual(self.add_tag(None).status, 200)
        self.run_sql("UPDATE prks.libraries SET epoch = 2")
        self.assert_refused(self.add_tag(None, epoch=1), 409, "LIBRARY_EPOCH_CHANGED")

    def test_no_sign_in_routes(self) -> None:
        self.assertEqual(self.sign_in().status, 404)
        self.assertEqual(self.call("POST", "/api/logout").status, 404)

    def test_a_revoked_owner_session_is_replaced_and_a_disabled_owner_is_refused(self) -> None:
        self.assertEqual(self.call("GET", "/api/tags").status, 200)
        self.run_sql("UPDATE prks.sessions SET revoked_at = now()")
        self.assertEqual(self.call("GET", "/api/tags").status, 200)
        self.run_sql("UPDATE prks.users SET disabled_at = now()")
        self.assert_refused(self.call("GET", "/api/tags"), 401, "not_authenticated")

    def test_a_non_loopback_peer_is_nobody(self) -> None:
        headers = Headers()
        request = session_api.HttpRequest(
            method="GET", path="/api/tags", headers=headers, peer="192.0.2.7",
            request_host=("127.0.0.1", self.port), scheme="http", parse_origin=parse_request_origin,
            read_json=lambda _session: {},
        )
        outcome = session_api.handle(self.auth, request)
        assert isinstance(outcome, session_api.Reply)
        self.assertEqual((outcome.status, outcome.body["error"]), (401, "not_authenticated"))
        mapped = session_api.handle(self.auth, session_api.HttpRequest(
            method="GET", path="/api/tags", headers=headers, peer="::ffff:127.0.0.1",
            request_host=("127.0.0.1", self.port), scheme="http", parse_origin=parse_request_origin,
            read_json=lambda _session: {},
        ))
        self.assertIsInstance(mapped, session_api.Admitted)

    def test_only_a_profile_image_read_acts_on_the_epoch_it_read(self) -> None:
        # The portrait fill is a Library command; an <img> sends no epoch, so
        # admission gives that one read the epoch it just read, and no other.
        self.run_sql("UPDATE prks.libraries SET epoch = 3")

        def admitted(path: str, method: str = "GET"):
            outcome = session_api.handle(self.auth, session_api.HttpRequest(
                method=method, path=path, headers=Headers(), peer="127.0.0.1",
                request_host=("127.0.0.1", self.port), scheme="http", parse_origin=parse_request_origin,
                read_json=lambda _session: {},
            ))
            assert isinstance(outcome, session_api.Admitted), outcome
            return outcome

        image = admitted("/api/persons/P-1/profile-image")
        self.assertEqual((image.epoch, image.context.epoch), (3, 3))
        for path in ("/api/persons/P-1", "/api/tags", "/api/persons/P-1/profile-image/x",
                     "/api/persons//profile-image"):
            with self.subTest(path=path):
                self.assertIsNone(admitted(path).context.epoch)
        self.assertIsNone(admitted("/api/persons/P-1/profile-image", method="HEAD").context.epoch)

    def test_only_a_ledgered_route_leaves_the_epoch_fence_to_itself(self) -> None:
        self.run_sql("UPDATE prks.libraries SET epoch = 2")
        headers = Headers([("Origin", f"http://127.0.0.1:{self.port}"), ("PRKS-Library-Epoch", "1")])

        def admit(path: str, route_fences_epoch: bool):
            return session_api.handle(self.auth, session_api.HttpRequest(
                method="POST", path=path, headers=headers, peer="127.0.0.1",
                request_host=("127.0.0.1", self.port), scheme="http", parse_origin=parse_request_origin,
                read_json=lambda _session: {}, route_fences_epoch=route_fences_epoch,
            ))

        # The sync protocol looks up its ledger, then fences: the stale claim travels.
        admitted = admit("/api/sync/operations", True)
        assert isinstance(admitted, session_api.Admitted)
        self.assertEqual((admitted.epoch, admitted.context.epoch), (2, 1))
        # Every other route, and the sync route of a store that does not ledger, is fenced here.
        for path, flag in (("/api/tags", True), ("/api/sync/operations", False)):
            with self.subTest(path=path, route_fences_epoch=flag):
                refused = admit(path, flag)
                assert isinstance(refused, session_api.Reply)
                self.assertEqual((refused.status, refused.body["code"]), (409, "LIBRARY_EPOCH_CHANGED"))
