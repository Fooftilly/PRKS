"""The signed-in user's own sessions (#1783; ``GET /api/account/sessions``, ``POST /api/account/sessions/end``)."""

from __future__ import annotations

import uuid
from typing import Any, Optional
from unittest import mock

from backend.domain.identity import passwords
from backend.domain.identity.login_limiter import LoginLimits
from backend.domain.identity.session_device import device_name
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import PASSWORD

LIST = "/api/account/sessions"
END = "/api/account/sessions/end"


PHONE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
         "Version/26.1 Mobile/15E148 Safari/604.1")


class SessionDeviceTests(HttpAuthTestCase):
    """What the list says about the device of a session, and the user's own name for it (#2296)."""

    def setUp(self) -> None:
        super().setUp()
        self.serve()

    def enter(self, login: str = "Owner", *, trusted: Any = None, agent: str = PHONE,
              device: Optional[str] = None) -> dict[str, str]:
        """Signs in; the session and login-device cookies."""
        kwargs: dict[str, Any] = {"headers": [("User-Agent", agent)]}
        if device is not None:
            kwargs["cookies"] = {"prks_login_device": device}
        res = self.answer_passkey(self.sign_in_password(login, **kwargs), trusted=trusted, **kwargs)
        self.assertEqual(res.status, 200, res.raw)
        return {name: res.cookies[name]["value"] for name in ("prks_session", "prks_login_device")}

    def own(self, cookies: dict[str, str]) -> dict[str, Any]:
        rows = self.call("GET", LIST, cookies=cookies).body["sessions"]
        return next(row for row in rows if row["current"])

    def rename(self, cookies: dict[str, str], session_id: str, body: Any):
        return self.call("PATCH", f"{LIST}/{session_id}", body=body, cookies=cookies)

    def test_a_session_names_its_browser_system_and_trust_and_never_the_header(self) -> None:
        for trusted, stored in ((True, True), (False, False), (None, None)):
            with self.subTest(trusted=trusted):
                row = self.own(self.enter(trusted=trusted))
                self.assertEqual((row["browser"], row["system"], row["trusted"], row["name"]),
                                 ("Safari", "iPhone", stored, None))
        unknown = self.own(self.enter(agent="curl/8.0"))
        self.assertEqual((unknown["browser"], unknown["system"]), (None, None))
        dump = str(self.run_sql("SELECT * FROM prks.sessions")) + str(self.run_sql("SELECT * FROM prks.login_device_tokens"))
        self.assertNotIn("AppleWebKit", dump)
        self.assertNotIn("26_1", dump)

    def test_a_name_stays_for_the_next_sign_in_from_the_same_browser_only(self) -> None:
        first = self.enter()
        named = self.rename(first, self.own(first)["id"], {"name": "  My phone "})
        self.assertEqual((named.status, named.body["name"], named.body["current"]), (200, "My phone", True))
        again = self.enter(device=first["prks_login_device"])
        self.assertEqual(self.own(again)["name"], "My phone")
        self.assertIsNone(self.own(self.enter())["name"])
        removed = self.rename(again, self.own(again)["id"], {"name": ""})
        self.assertEqual((removed.status, removed.body["name"]), (200, None))
        self.assertIsNone(self.own(self.enter(device=again["prks_login_device"]))["name"])

    def test_a_password_change_keeps_the_device_of_this_browser(self) -> None:
        cookies = self.enter(trusted=True)
        self.rename(cookies, self.own(cookies)["id"], {"name": "My phone"})
        changed = self.call("POST", "/api/account/password", cookies=cookies,
                            body={"current_password": PASSWORD, "new_password": "another long pass phrase 7"})
        self.assertEqual(changed.status, 200, changed.raw)
        row = self.own({"prks_session": changed.cookies["prks_session"]["value"]})
        self.assertEqual((row["browser"], row["system"], row["trusted"], row["name"]),
                         ("Safari", "iPhone", True, "My phone"))

    def test_a_name_is_checked_and_belongs_to_the_users_own_live_session(self) -> None:
        mine = self.enter()
        own_id = self.own(mine)["id"]
        for body, status, error in (({"name": "x" * 61}, 400, "invalid_name"), ({"name": "a\nb"}, 400, "invalid_name"),
                                    ({"name": 7}, 400, "invalid_name"), ({}, 400, "invalid_request")):
            with self.subTest(body=body):
                res = self.rename(mine, own_id, body)
                self.assertEqual((res.status, res.body["error"]), (status, error))
        self.user("Reader", library=self.lib, role="reader")
        reader = self.enter("Reader")
        self.assertEqual(self.rename(reader, self.own(reader)["id"], {"name": "Tablet"}).status, 200)
        for cookies, target in ((reader, own_id), (mine, self.own(reader)["id"]), (mine, str(uuid.uuid4())), (mine, "x")):
            with self.subTest(target=target):
                res = self.rename(cookies, target, {"name": "Not mine"})
                self.assertEqual((res.status, res.body), (404, {"error": "session_not_found"}))
        self.assertIsNone(self.own(mine)["name"])
        self.assertEqual(self.own(reader)["name"], "Tablet")
        self.run_sql("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s", (own_id,))
        self.assertEqual(self.rename(mine, own_id, {"name": "Late"}).status, 401)

    def test_a_sign_out_while_a_name_is_on_its_way_stops_it(self) -> None:
        mine, other = self.enter(), self.enter()
        own_id, other_id = self.own(mine)["id"], self.own(other)["id"]

        def sign_out_first(raw: object) -> Optional[str]:
            self.run_sql("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s", (own_id,))
            return device_name(raw)

        with mock.patch("backend.api.session.device_name", side_effect=sign_out_first):
            res = self.rename(mine, other_id, {"name": "Late"})
        self.assertEqual((res.status, res.body["error"]), (401, "not_authenticated"))
        self.assertIsNone(self.own(other)["name"])

    def test_the_owner_sees_the_device_of_a_member_but_not_the_members_name_for_it(self) -> None:
        member = self.user("Reader", library=self.lib, role="reader")
        reader = self.enter("Reader", trusted=False)
        self.rename(reader, self.own(reader)["id"], {"name": "Private name"})
        res = self.call("GET", f"/api/members/{member}/sessions", cookies=self.enter())
        self.assertNotIn(b"Private name", res.raw)
        row = res.body["sessions"][0]
        self.assertEqual((row["browser"], row["system"], row["trusted"]), ("Safari", "iPhone", False))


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
        self.assertEqual(set(rows[0]), {"id", "created_at", "last_used_at", "expires_at", "current",
                                        "browser", "system", "trusted", "name"})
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
        named = self.call("PATCH", f"{LIST}/{uuid.uuid4()}", body={"name": "Desk"})
        self.assertEqual((named.status, named.body), (404, {"error": "not_found"}))
