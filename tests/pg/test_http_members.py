"""``/api/members`` and ``POST /api/account/setup`` over HTTP (#1791)."""

from __future__ import annotations

import uuid
from typing import Any
from unittest import mock

from backend.domain.identity import members

from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import PASSWORD

MEMBERS = "/api/members"
SETUP = "/api/account/setup"
NEW_PASSWORD = "a long unremarkable sentence of words"


class HttpMembersTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.cookies = self.session_cookie()

    def send(self, method: str, path: str, body: Any = None, *, cookies: dict[str, str] | None = None,
             headers: list[tuple[str, str]] | None = None):
        epoch = self.library_epoch() if method != "GET" else None
        return self.call(method, path, body=body, cookies=cookies or self.cookies, epoch=epoch, headers=headers)

    def create(self, login: str = "Alice", role: str = "editor") -> dict[str, Any]:
        res = self.send("POST", MEMBERS, {"login": login, "role": role})
        self.assertEqual(res.status, 201, res.raw)
        return res.body

    def alive(self, cookies: dict[str, str]) -> bool:
        return self.call("GET", "/api/session", cookies=cookies).status == 200

    def test_the_owner_creates_an_account_and_its_holder_chooses_the_password(self) -> None:
        created = self.create()
        member, code = created["member"], created["setup_code"]
        self.assertTrue(member["setup_pending"])
        self.assertEqual(self.sign_in("Alice", PASSWORD).status, 401)
        refused = self.spend(code, "Alice")
        self.assertEqual((refused.status, refused.body), (400, {"error": "password_refused",
                                                                 "reason": "password_too_short"}))
        res = self.spend(code, NEW_PASSWORD)
        self.assertEqual((res.status, list(res.body)), (200, ["password_set", "recovery_codes"]))
        self.assertEqual(len(res.body["recovery_codes"]), 10)
        self.assertEqual(res.header("Cache-Control"), ["no-store"])
        self.assertEqual(res.cookies, {})
        self.assertEqual(self.sign_in("Alice", NEW_PASSWORD).status, 200)
        again = self.spend(code, NEW_PASSWORD + " again")
        self.assertEqual((again.status, again.body), (403, {"error": "setup_code_invalid"}))
        listed = self.send("GET", MEMBERS).body["members"]
        self.assertEqual([(m["login"], m["role"], m["setup_pending"]) for m in listed],
                         [("Alice", "editor", False), ("Owner", "owner", False)])

    def test_a_replayed_create_answers_the_member_without_the_code(self) -> None:
        key = [("PRKS-Request-Key", str(uuid.uuid4()))]
        first = self.send("POST", MEMBERS, {"login": "Alice", "role": "reader"}, headers=key)
        second = self.send("POST", MEMBERS, {"login": "Alice", "role": "reader"}, headers=key)
        self.assertEqual(first.status, 201)
        self.assertEqual((second.status, second.body), (200, {"member": first.body["member"]}))
        self.assertNotIn(first.body["setup_code"], second.raw.decode())
        self.assertEqual(first.header("Cache-Control"), ["no-store"])

    def test_a_mutation_needs_the_epoch(self) -> None:
        before = self.send("GET", MEMBERS).body["members"]
        res = self.call("POST", MEMBERS, body={"login": "Alice", "role": "reader"}, cookies=self.cookies,
                        headers=[("PRKS-Request-Key", str(uuid.uuid4()))])
        self.assertEqual((res.status, res.body.get("error")), (400, "LIBRARY_EPOCH_REQUIRED"))
        self.assertEqual(self.send("GET", MEMBERS).body["members"], before)

    def test_a_demoted_member_loses_every_session_on_reads_writes_and_sync(self) -> None:
        user_id = self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        res = self.send("PATCH", f"{MEMBERS}/{user_id}", {"role": "reader"})
        self.assertEqual((res.status, res.body["member"]["role"]), (200, "reader"))
        self.assert_signed_out(editor)

    def test_a_disabled_member_loses_every_session_and_re_enabling_revives_none(self) -> None:
        user_id = self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        res = self.send("POST", f"{MEMBERS}/{user_id}/disable")
        self.assertEqual((res.status, res.body["member"]["disabled"]), (200, True))
        self.assertEqual(self.sign_in("Editor").status, 401)
        self.assertEqual(self.send("POST", f"{MEMBERS}/{user_id}/enable").status, 200)
        self.assert_signed_out(editor)
        self.assertEqual(self.sign_in("Editor").status, 200)

    def test_a_removed_member_loses_every_session(self) -> None:
        user_id = self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        res = self.send("DELETE", f"{MEMBERS}/{user_id}")
        self.assertEqual((res.status, res.body), (200, {"removed": user_id}))
        self.assert_signed_out(editor)
        again = self.send("DELETE", f"{MEMBERS}/{user_id}")
        self.assertEqual((again.status, again.body), (404, {"error": "not_found"}))

    def assert_signed_out(self, cookies: dict[str, str]) -> None:
        tags = self.run_sql("SELECT count(*) AS n FROM prks.tags")[0]["n"]
        operations = self.run_sql("SELECT count(*) AS n FROM prks.sync_operations")[0]["n"]
        self.assertFalse(self.alive(cookies))
        self.assertEqual(self.call("GET", "/api/tags", cookies=cookies).status, 401)
        self.assertEqual(self.send("POST", "/api/tags", {"name": "After"}, cookies=cookies).status, 401)
        queued = {"op_id": str(uuid.uuid4()), "device_id": str(uuid.uuid4()), "operation": "tag.create",
                  "entity_type": "tag", "entity_id": "T-1", "payload": {"name": "Queued"}, "base_revision": 0,
                  "occurred_at": "2026-12-14T00:00:00Z", "created_at": "2026-12-14T00:00:00Z", "depends_on": []}
        self.assertEqual(self.send("POST", "/api/sync/operations", {"operations": [queued]},
                                   cookies=cookies).status, 401)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.tags")[0]["n"], tags)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sync_operations")[0]["n"], operations)

    def test_refusals_answer_their_code_and_change_nothing(self) -> None:
        other = self.user("Other", library=self.library("B"), role="editor")
        before = self.run_sql("SELECT t::text AS r FROM prks.library_memberships t ORDER BY 1")
        cases = (
            ("PATCH", f"{MEMBERS}/{self.owner}", {"role": "reader"}, 409, "last_owner"),
            ("DELETE", f"{MEMBERS}/{self.owner}", None, 409, "last_owner"),
            ("POST", f"{MEMBERS}/{self.owner}/disable", None, 409, "own_account"),
            ("PATCH", f"{MEMBERS}/{other}", {"role": "reader"}, 404, "not_found"),
            ("POST", f"{MEMBERS}/{other}/setup-code", None, 404, "not_found"),
            ("POST", MEMBERS, {"login": "OWNER", "role": "reader"}, 409, "login_taken"),
            ("POST", MEMBERS, {"login": "Bob", "role": "admin"}, 400, "invalid_request"),
        )
        for method, path, body, status, code in cases:
            with self.subTest(method=method, path=path):
                res = self.send(method, path, body)
                self.assertEqual((res.status, res.body["error"]), (status, code))
                self.assertNotIn(other, res.raw.decode())
        self.assertEqual(self.run_sql("SELECT t::text AS r FROM prks.library_memberships t ORDER BY 1"), before)

    def test_a_command_that_keeps_losing_its_locks_changes_nothing_and_can_be_sent_again(self) -> None:
        user_id = self.create()["member"]["user_id"]
        state = "SELECT (SELECT array_agg(t::text ORDER BY t::text) FROM prks.library_memberships t) AS m, " \
                "(SELECT array_agg(t::text ORDER BY t::text) FROM prks.account_setup_codes t) AS c, " \
                "(SELECT count(*) FROM prks.request_outcomes) AS k"
        before = self.run_sql(state)
        key = [("PRKS-Request-Key", str(uuid.uuid4()))]
        sends = (("PATCH", f"{MEMBERS}/{user_id}", {"role": "reader"}, None),
                 ("POST", f"{MEMBERS}/{user_id}/setup-code", None, key))
        with mock.patch.object(members, "_lock_membership", side_effect=members._LocksOutgrown()) as outgrown:
            for method, path, body, headers in sends:
                with self.subTest(method=method, path=path):
                    res = self.send(method, path, body, headers=headers)
                    self.assertEqual((res.status, res.body), (409, {"error": "membership_changed"}))
        self.assertEqual(outgrown.call_count, 2 * members._ATTEMPTS)
        self.assertEqual(self.run_sql(state), before)
        role = self.send("PATCH", f"{MEMBERS}/{user_id}", {"role": "reader"})
        self.assertEqual((role.status, role.body["member"]["role"]), (200, "reader"))
        code = self.send("POST", f"{MEMBERS}/{user_id}/setup-code", headers=key)
        self.assertEqual(code.status, 201, code.raw)
        self.assertEqual(self.spend(code.body["setup_code"], NEW_PASSWORD).status, 200)

    def test_a_new_setup_code_replaces_the_old_one(self) -> None:
        created = self.create()
        user_id = created["member"]["user_id"]
        key = [("PRKS-Request-Key", str(uuid.uuid4()))]
        res = self.send("POST", f"{MEMBERS}/{user_id}/setup-code", headers=key)
        self.assertEqual(res.status, 201)
        replay = self.send("POST", f"{MEMBERS}/{user_id}/setup-code", headers=key)
        self.assertEqual((replay.status, replay.body), (200, {"expires_at": res.body["expires_at"]}))
        self.assertEqual(res.header("Cache-Control"), ["no-store"])
        old = self.spend(created["setup_code"], NEW_PASSWORD)
        self.assertEqual(old.status, 403)
        new = self.spend(res.body["setup_code"], NEW_PASSWORD)
        self.assertEqual(new.status, 200)

    def test_the_owner_resets_a_forgotten_password_and_only_the_member_chooses_the_new_one(self) -> None:
        user_id = self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        res = self.send("POST", f"{MEMBERS}/{user_id}/setup-code")
        self.assertEqual(res.status, 201)
        self.assertTrue(self.alive(editor))
        self.assertEqual(self.sign_in("Editor", PASSWORD).status, 200)

        spent = self.spend(res.body["setup_code"], NEW_PASSWORD)
        # The member has a passkey: the code resets only the password.
        self.assertEqual((spent.status, spent.body), (200, {"password_set": True, "recovery_codes": None}))
        self.assertFalse(self.alive(editor))
        self.assertEqual(self.sign_in("Editor", PASSWORD).status, 401)
        self.assertEqual(self.sign_in("Editor", NEW_PASSWORD).status, 200)
        listed = {m["login"]: m["setup_pending"] for m in self.send("GET", MEMBERS).body["members"]}
        self.assertEqual(listed["Editor"], False)

    def test_a_malformed_setup_request_is_refused(self) -> None:
        for body, status in (([], 400), ({"code": "short", "new_password": NEW_PASSWORD}, 403),
                             ({"code": "A" * 43, "new_password": NEW_PASSWORD}, 403)):
            with self.subTest(body=body):
                self.assertEqual(self.call("POST", SETUP, body=body).status, status)


class LoopbackOwnerTests(HttpAuthTestCase):
    """A loopback-owner testing instance starts only with one owner, so it grants no other."""

    def test_no_other_owner_is_created_or_promoted(self) -> None:
        from backend.domain.identity.web_start import AuthMode

        auth = self.serve(self.settings(mode=AuthMode.LOOPBACK_OWNER))
        editor = self.user("Editor", library=self.lib, role="editor")

        def send(method: str, path: str, body: Any) -> Any:
            return self.call(method, path, body=body, epoch=self.library_epoch())

        before = self.run_sql("SELECT user_id, role FROM prks.library_memberships ORDER BY user_id")
        for method, path, body in (("POST", MEMBERS, {"login": "Alice", "role": "owner"}),
                                   ("PATCH", f"{MEMBERS}/{editor}", {"role": "owner"})):
            with self.subTest(method=method):
                res = send(method, path, body)
                self.assertEqual((res.status, res.body), (409, {"error": "one_owner"}))
        self.assertEqual(self.run_sql("SELECT user_id, role FROM prks.library_memberships ORDER BY user_id"), before)
        self.assertEqual(send("PATCH", f"{MEMBERS}/{editor}", {"role": "reader"}).status, 200)
        self.assertEqual(send("POST", MEMBERS, {"login": "Alice", "role": "editor"}).status, 201)
        assert auth is not None
        self.assertIsNotNone(auth.loopback_session())

    def test_no_disabled_owner_is_re_enabled(self) -> None:
        from backend.domain.identity.web_start import AuthMode

        auth = self.serve(self.settings(mode=AuthMode.LOOPBACK_OWNER))
        old = self.user("Old", library=self.lib, role="owner", disabled=True)
        reader = self.user("Reader", library=self.lib, role="reader", disabled=True)

        def send(method: str, path: str, body: Any = None) -> Any:
            return self.call(method, path, body=body, epoch=self.library_epoch())

        res = send("POST", f"{MEMBERS}/{old}/enable")
        self.assertEqual((res.status, res.body), (409, {"error": "one_owner"}))
        self.assertEqual(self.run_sql("SELECT disabled_at IS NOT NULL AS d FROM prks.users WHERE id = %s",
                                      (old,)), [{"d": True}])
        self.assertEqual(send("POST", f"{MEMBERS}/{reader}/enable").status, 200)
        assert auth is not None
        self.assertIsNotNone(auth.loopback_session())

    def test_an_unchanged_owner_role_and_an_unknown_member_get_their_own_answers(self) -> None:
        from backend.domain.identity.web_start import AuthMode

        self.serve(self.settings(mode=AuthMode.LOOPBACK_OWNER))
        me = next(m["user_id"] for m in self.call("GET", MEMBERS).body["members"] if m["you"])
        res = self.call("PATCH", f"{MEMBERS}/{me}", body={"role": "owner"}, epoch=self.library_epoch())
        self.assertEqual((res.status, res.body["member"]["role"]), (200, "owner"))
        res = self.call("PATCH", f"{MEMBERS}/U-NOBODY", body={"role": "owner"}, epoch=self.library_epoch())
        self.assertEqual((res.status, res.body), (404, {"error": "not_found"}))

class MemberSessionsTests(HttpAuthTestCase):
    """The owner lists and ends a member's sessions (ASVS 7.4.5)."""

    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.cookies = self.session_cookie()
        self.editor = self.user("Editor", library=self.lib, role="editor")

    def listed(self, user_id: str, cookies: dict[str, str] | None = None):
        return self.call("GET", f"{MEMBERS}/{user_id}/sessions", cookies=cookies or self.cookies)

    def end(self, user_id: str, cookies: dict[str, str] | None = None, current: object = PASSWORD, **body: Any):
        return self.call("POST", f"{MEMBERS}/{user_id}/sessions/end",
                         body={"current_password": current, **body}, cookies=cookies or self.cookies)

    def alive(self, cookies: dict[str, str]) -> bool:
        return self.call("GET", "/api/session", cookies=cookies).status == 200

    def revoked(self) -> list[dict[str, Any]]:
        return self.run_sql("SELECT id::text, revoked_at IS NOT NULL AS r FROM prks.sessions ORDER BY id")

    def test_the_owner_lists_and_ends_one_session(self) -> None:
        first, second = self.session_cookie("Editor"), self.session_cookie("Editor")
        rows = self.listed(self.editor).body["sessions"]
        self.assertEqual(len(rows), 2)
        self.assertEqual(set(rows[0]), {"id", "created_at", "last_used_at", "expires_at", "browser", "system", "trusted"})
        res = self.end(self.editor, session_id=rows[0]["id"])
        self.assertEqual((res.status, res.body), (200, {"ended": 1}))
        self.assertEqual(sorted([self.alive(first), self.alive(second)]), [False, True])
        again = self.end(self.editor, session_id=rows[0]["id"])
        self.assertEqual((again.status, again.body), (404, {"error": "session_not_found"}))
        self.assertTrue(self.alive(self.cookies))

    def test_ending_all_keeps_the_owner_and_the_members_other_library(self) -> None:
        member = self.session_cookie("Editor")
        other_lib = self.library("B")
        self.join(self.editor, other_lib, "editor")
        self.run_sql("INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at, browser, system, trusted) "
                     "VALUES (%s, %s, %s, now() + interval '1 day', 'Safari', 'macOS', true)",
                     (uuid.uuid4().bytes * 2, self.editor, other_lib))
        here = self.run_sql("UPDATE prks.sessions SET browser = 'Firefox', system = 'Linux', trusted = false "
                            "WHERE user_id = %s AND library_id = %s RETURNING id::text", (self.editor, self.lib))
        self.assertEqual([(row["id"], row["browser"], row["system"], row["trusted"])
                          for row in self.listed(self.editor).body["sessions"]],
                         [(here[0]["id"], "Firefox", "Linux", False)])
        res = self.end(self.editor, all=True)
        self.assertEqual((res.status, res.body), (200, {"ended": 1}))
        self.assertFalse(self.alive(member))
        self.assertTrue(self.alive(self.cookies))
        live_there = self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE library_id = %s "
                                  "AND revoked_at IS NULL", (other_lib,))
        self.assertEqual(live_there[0]["n"], 1)

    def test_the_owner_never_ends_their_own_asking_session(self) -> None:
        other = self.session_cookie()
        res = self.end(self.owner, all=True)
        self.assertEqual((res.status, res.body), (200, {"ended": 1}))
        self.assertTrue(self.alive(self.cookies))
        self.assertFalse(self.alive(other))

    def test_a_wrong_password_ends_nothing_and_counts_under_reauth(self) -> None:
        member = self.session_cookie("Editor")
        before = self.revoked()
        for current in ("not the passphrase at all", None):
            with self.subTest(current=current):
                res = self.end(self.editor, current=current, all=True)
                self.assertEqual((res.status, res.body), (403, {"error": "current_password_invalid"}))
        self.assertEqual(self.revoked(), before)
        self.assertTrue(self.alive(member))
        self.assertEqual(self.attempts().get(f"reauth:{self.owner}"), 2)

    def test_editors_and_readers_are_refused_before_any_password_check(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        owner_session = self.session_cookie()
        for login in ("Editor", "Reader"):
            cookies = self.session_cookie(login)
            before = self.revoked()
            with self.subTest(login=login):
                self.assertEqual(self.listed(self.owner, cookies).status, 403)
                res = self.end(self.owner, cookies, all=True)
                self.assertEqual((res.status, res.body["error"]), (403, "forbidden"))
                self.assertEqual(self.revoked(), before)
        self.assertTrue(self.alive(owner_session))
        self.assertFalse([key for key in self.attempts() if key.startswith("reauth:")])

    def test_a_member_of_another_library_is_not_found(self) -> None:
        stranger = self.user("Stranger", library=self.library("B"), role="editor")
        self.run_sql("INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at) "
                     "SELECT %s, user_id, library_id, now() + interval '1 day' FROM prks.library_memberships "
                     "WHERE user_id = %s", (uuid.uuid4().bytes * 2, stranger))
        before = self.revoked()
        self.assertEqual((self.listed(stranger).status, self.listed(stranger).body), (404, {"error": "not_found"}))
        res = self.end(stranger, all=True)
        self.assertEqual((res.status, res.body), (404, {"error": "not_found"}))
        self.assertEqual(self.revoked(), before)
