"""The signed-in user's own sessions (#1783; ``GET /api/account/sessions``, ``POST /api/account/sessions/end``)."""

from __future__ import annotations

import uuid
from typing import Any
from unittest import mock

from backend.domain.identity import passwords
from backend.domain.identity.login_limiter import LoginLimits
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import PASSWORD

LIST = "/api/account/sessions"
END = "/api/account/sessions/end"


class AccountSessionsTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()

    def listed(self, cookies: dict[str, str]) -> list[dict[str, Any]]:
        res = self.call("GET", LIST, cookies=cookies)
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(res.header("Cache-Control"), ["no-store"])
        return res.body["sessions"]

    def end(self, cookies: dict[str, str], current: object = PASSWORD, **body: Any):
        return self.call("POST", END, body={"current_password": current, **body}, cookies=cookies)

    def alive(self, cookies: dict[str, str]) -> bool:
        return self.call("GET", "/api/session", cookies=cookies).status == 200

    def live_count(self, user_id: str) -> int:
        return self.run_sql(
            "SELECT count(*) AS n FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL", (user_id,)
        )[0]["n"]

    def test_the_list_shows_only_the_users_live_sessions_and_marks_this_one(self) -> None:
        mine, other = self.session_cookie(), self.session_cookie()
        ended = self.session_cookie()
        self.call("POST", "/api/logout", cookies=ended)
        idle = self.session_cookie()
        # Past the 1-hour idle limit, though a longer-idle process stored a later expiry.
        self.run_sql("UPDATE prks.sessions SET last_used_at = now() - interval '2 hours', "
                     "expires_at = now() + interval '1 hour' WHERE id = (SELECT id FROM prks.sessions "
                     "ORDER BY created_at DESC, id DESC LIMIT 1)")
        self.user("Reader", library=self.lib, role="reader")
        self.session_cookie("Reader")
        rows = self.listed(mine)
        self.assertEqual(len(rows), 2)
        self.assertEqual(sorted(r["current"] for r in rows), [False, True])
        self.assertEqual(set(rows[0]), {"id", "created_at", "last_used_at", "expires_at", "current"})
        self.assertNotIn(other["prks_session"], str(rows))
        self.assertFalse(self.alive(idle))

    def test_ending_one_other_session(self) -> None:
        mine, other = self.session_cookie(), self.session_cookie()
        target = next(r["id"] for r in self.listed(mine) if not r["current"])
        res = self.end(mine, session_id=target)
        self.assertEqual((res.status, res.body), (200, {"ended": 1, "signed_out": False}))
        self.assertEqual(res.cookies, {})
        self.assertFalse(self.alive(other))
        self.assertTrue(self.alive(mine))

    def test_ending_every_other_session_leaves_this_one_and_other_users(self) -> None:
        mine = self.session_cookie()
        others = [self.session_cookie() for _ in range(2)]
        reader_id = self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        res = self.end(mine, others=True)
        self.assertEqual((res.status, res.body), (200, {"ended": 2, "signed_out": False}))
        self.assertTrue(self.alive(mine))
        self.assertFalse(any(self.alive(c) for c in others))
        self.assertTrue(self.alive(reader))
        self.assertEqual(self.live_count(reader_id), 1)

    def ended_ids(self, cookies: dict[str, str]) -> tuple[str, str]:
        """Two other sessions of the owner: one past its stored expiry, one past the idle limit only."""
        self.session_cookie()
        self.session_cookie()
        ids = [r["id"] for r in self.listed(cookies) if not r["current"]]
        self.run_sql("UPDATE prks.sessions SET expires_at = now() - interval '1 second' WHERE id = %s", (ids[0],))
        # A process with a longer idle limit stored a later expiry.
        self.run_sql("UPDATE prks.sessions SET last_used_at = now() - interval '2 hours', "
                     "expires_at = now() + interval '1 day' WHERE id = %s", (ids[1],))
        return ids[0], ids[1]

    def test_a_session_that_already_ended_is_not_found(self) -> None:
        mine = self.session_cookie()
        for target in self.ended_ids(mine):
            with self.subTest(target=target):
                res = self.end(mine, session_id=target)
                self.assertEqual((res.status, res.body), (404, {"error": "session_not_found"}))
                revoked = self.run_sql("SELECT revoked_at IS NOT NULL AS r FROM prks.sessions WHERE id = %s",
                                       (target,))[0]["r"]
                self.assertTrue(revoked, "an ended session stays revivable under a longer limit")

    def test_ending_every_other_session_counts_only_live_ones(self) -> None:
        mine = self.session_cookie()
        self.ended_ids(mine)
        live = self.session_cookie()
        res = self.end(mine, others=True)
        self.assertEqual((res.status, res.body), (200, {"ended": 1, "signed_out": False}))
        self.assertFalse(self.alive(live))
        self.assertEqual(self.live_count(self.owner), 1)

    def test_ending_this_session_clears_its_cookie(self) -> None:
        mine = self.session_cookie()
        own = next(r["id"] for r in self.listed(mine) if r["current"])
        res = self.end(mine, session_id=own)
        self.assertEqual((res.status, res.body), (200, {"ended": 1, "signed_out": True}))
        self.assertEqual(res.cookies["prks_session"]["max-age"], "0")
        self.assertFalse(self.alive(mine))

    def test_a_wrong_password_ends_nothing_and_counts_under_reauth(self) -> None:
        mine, other = self.session_cookie(), self.session_cookie()
        res = self.end(mine, current="not the passphrase at all", others=True)
        self.assertEqual((res.status, res.body), (403, {"error": "current_password_invalid"}))
        self.assertTrue(self.alive(other))
        self.assertEqual(self.attempts().get(f"reauth:{self.owner}"), 1)

    def test_another_users_or_an_unknown_session_is_not_found(self) -> None:
        mine = self.session_cookie()
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        theirs = next(r["id"] for r in self.listed(reader) if r["current"])
        for target in (theirs, str(uuid.uuid4()), "not-a-uuid"):
            with self.subTest(target=target):
                res = self.end(mine, session_id=target)
                self.assertEqual((res.status, res.body), (404, {"error": "session_not_found"}))
        self.assertTrue(self.alive(reader))

    def test_the_body_names_exactly_one_target(self) -> None:
        mine = self.session_cookie()
        for body in ({}, {"others": True, "session_id": str(uuid.uuid4())}, {"others": False},
                     {"session_id": 7}, {"others": "yes"}):
            with self.subTest(body=body):
                self.assertEqual(self.end(mine, **body).status, 400)
        self.assertEqual(self.call("POST", END, body=["x"], cookies=mine).status, 400)

    def test_throttled_across_sessions_before_any_argon2_check(self) -> None:
        self.serve(self.settings(limits=LoginLimits(account=2)))
        mine, other = self.session_cookie(), self.session_cookie()
        for each in (mine, other):
            self.assertEqual(self.end(each, current="wrong wrong wrong!", others=True).status, 403)
        checked = self.hasher.verifies
        res = self.end(mine, others=True)
        self.assertEqual(res.status, 429)
        self.assertTrue(res.header("Retry-After"))
        self.assertEqual(self.hasher.verifies, checked)
        self.assertTrue(self.alive(other))

    def test_a_session_ended_before_the_write_ends_nothing(self) -> None:
        mine, other = self.session_cookie(), self.session_cookie()
        real = passwords.verify_password

        def sign_out_meanwhile(*args: Any, **kwargs: Any) -> bool:
            self.call("POST", "/api/logout", cookies=mine)
            return real(*args, **kwargs)

        with mock.patch.object(passwords, "verify_password", side_effect=sign_out_meanwhile):
            res = self.end(mine, others=True)
        self.assertEqual((res.status, res.body), (401, {"error": "not_authenticated"}))
        self.assertTrue(self.alive(other))

    def test_refused_without_a_session_with_a_wrong_method_or_origin(self) -> None:
        self.assertEqual(self.call("GET", LIST).status, 401)
        self.assertEqual(self.end({}, others=True).status, 401)
        mine = self.session_cookie()
        res = self.call("POST", LIST, cookies=mine)
        self.assertEqual((res.status, res.header("Allow")), (405, ["GET"]))
        res = self.call("GET", END, cookies=mine)
        self.assertEqual((res.status, res.header("Allow")), (405, ["POST"]))
        self.assertEqual(self.call("POST", END, body={"current_password": PASSWORD, "others": True},
                                   cookies=mine, origin="http://evil.example").status, 403)

    def test_loopback_owner_mode_has_no_session_list(self) -> None:
        from backend.domain.identity.web_start import AuthMode

        self.serve(self.settings(mode=AuthMode.LOOPBACK_OWNER))
        self.assertEqual(self.call("GET", LIST).status, 404)
        self.assertEqual(self.end({}, others=True).status, 404)
