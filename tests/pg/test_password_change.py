"""Password change over HTTP and operator reset (#1781; ``backend/domain/identity/credentials.py``)."""

from __future__ import annotations

import threading
import time
from typing import Any
from unittest import mock

import psycopg

from backend.domain.identity import credentials, passwords
from backend.domain.identity.login_limiter import LoginLimits
from backend.domain.identity.password_policy import PasswordRefused
from backend.domain.identity.secret_tokens import SessionToken
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import PASSWORD, IdentityTestCase

NEW = "a brand new passphrase for this account"
IDLE_SOON = "UPDATE prks.sessions SET expires_at = clock_timestamp() + interval '1 second' WHERE id = %s"
MAXIMUM_SOON = ("UPDATE prks.sessions SET created_at = clock_timestamp() - interval '30 days' + interval '1 second'"
                " WHERE id = %s")
PATH = "/api/account/password"


class PasswordChangeHttpTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()

    def change(self, cookies: Any, current: object = PASSWORD, new: object = NEW, **kwargs: Any):
        return self.call("POST", PATH, body={"current_password": current, "new_password": new},
                         cookies=cookies, **kwargs)

    def stored_hash(self, user_id: str) -> str:
        return self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,))[0]["password_hash"]

    def test_a_change_ends_every_session_and_keeps_this_browser_signed_in(self) -> None:
        other = self.session_cookie()
        mine = self.session_cookie()
        self.sign_in()  # a login device on file
        res = self.change(mine)
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(res.body, {"changed": True})
        fresh = {"prks_session": res.cookies["prks_session"]["value"]}
        self.assertNotEqual(fresh, mine)
        for old in (mine, other):
            self.assertEqual(self.call("GET", "/api/session", cookies=old).status, 401)
        self.assertEqual(self.call("GET", "/api/session", cookies=fresh).status, 200)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.login_device_tokens")[0]["n"], 0)
        self.assertEqual(self.sign_in().status, 401)
        self.assertEqual(self.sign_in(password=NEW).status, 200)
        self.assertNotIn(NEW, self.logs.getvalue())
        self.assertNotIn(NEW, res.text)

    def test_a_wrong_current_password_changes_nothing_and_counts(self) -> None:
        cookies = self.session_cookie()
        before = self.stored_hash(self.owner)
        res = self.change(cookies, current="not the passphrase at all")
        self.assertEqual((res.status, res.body), (403, {"error": "current_password_invalid"}))
        self.assertEqual(self.stored_hash(self.owner), before)
        self.assertEqual(self.call("GET", "/api/session", cookies=cookies).status, 200)
        # The sign-in counted the address once; the change counts only under reauth.
        self.assertEqual(self.attempts(), {"ip:127.0.0.1": 1, f"reauth:{self.owner}": 1})

    def test_the_current_password_is_refused_as_the_new_one(self) -> None:
        cookies = self.session_cookie()
        before = self.stored_hash(self.owner)
        res = self.change(cookies, new=PASSWORD)
        self.assertEqual((res.status, res.body), (400, {"error": "password_refused", "reason": "password_unchanged"}))
        self.assertEqual(self.stored_hash(self.owner), before)
        self.assertEqual(self.call("GET", "/api/session", cookies=cookies).status, 200)

    def test_a_sign_in_lockout_does_not_block_a_change(self) -> None:
        self.serve(self.settings(limits=LoginLimits(account=2)))
        cookies = self.session_cookie()
        for _ in range(3):
            self.sign_in(password="wrong wrong wrong!")
        self.assertEqual(self.sign_in().status, 429)
        res = self.change(cookies)
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(self.attempts().get("acct:owner"), None)

    def test_a_refused_new_password_changes_nothing(self) -> None:
        cookies = self.session_cookie()
        before = self.stored_hash(self.owner)
        cases = {"short": "password_too_short", "123456789qwerty": "password_common",
                 "Owner Owner Owner 1": "password_context", "owner-owner-owner!": "password_context", "": "password_empty",
                 "x" * 1025: "password_too_long", "tab\there passphrase": "password_invalid"}
        for new, reason in cases.items():
            with self.subTest(reason=reason):
                res = self.change(cookies, new=new)
                self.assertEqual((res.status, res.body), (400, {"error": "password_refused", "reason": reason}))
        self.assertEqual(self.stored_hash(self.owner), before)
        self.assertEqual(self.call("GET", "/api/session", cookies=cookies).status, 200)

    def test_throttled_after_the_account_limit_across_sessions(self) -> None:
        self.serve(self.settings(limits=LoginLimits(account=2)))
        cookies, other = self.session_cookie(), self.session_cookie()
        for each in (cookies, other):
            self.assertEqual(self.change(each, current="wrong wrong wrong!").status, 403)
        checked = self.hasher.verifies
        res = self.change(cookies)
        self.assertEqual(res.status, 429)
        self.assertTrue(res.header("Retry-After"))
        self.assertEqual(self.hasher.verifies, checked)  # refused before any Argon2 check
        self.assertTrue(passwords.verify_password(self.stored_hash(self.owner), PASSWORD))

    def test_refused_without_a_session_or_from_another_origin(self) -> None:
        before = self.stored_hash(self.owner)
        self.assertEqual(self.change(None).status, 401)
        cookies = self.session_cookie()
        self.assertEqual(self.change(cookies, origin="http://evil.example").status, 403)
        res = self.call("GET", PATH, cookies=cookies)
        self.assertEqual((res.status, res.header("Allow")), (405, ["POST"]))
        res = self.call("POST", "/api/session", cookies=cookies)
        self.assertEqual((res.status, res.header("Allow")), (405, ["GET, HEAD"]))
        self.assertEqual(self.call("POST", PATH, body=["x"], cookies=cookies).status, 400)
        self.assertEqual(self.stored_hash(self.owner), before)

    def test_a_reader_changes_only_their_own_password(self) -> None:
        reader = self.user("Reader", library=self.lib, role="reader")
        owner_hash = self.stored_hash(self.owner)
        res = self.change(self.session_cookie("Reader"))
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(self.stored_hash(self.owner), owner_hash)
        self.assertTrue(passwords.verify_password(self.stored_hash(reader), NEW))

    def test_a_session_of_another_library_is_refused(self) -> None:
        elsewhere = self.user("Elsewhere")  # a member of another Library only
        before = self.stored_hash(elsewhere)
        token = SessionToken.new()
        other_lib = self.run_sql(
            "SELECT library_id FROM prks.library_memberships WHERE user_id = %s", (elsewhere,))[0]["library_id"]
        self.run_sql(
            "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at) "
            "VALUES (%s, %s, %s, now() + interval '1 day')", (token.digest, elsewhere, other_lib))
        self.assertEqual(self.change({"prks_session": token.reveal()}).status, 401)
        self.assertEqual(self.stored_hash(elsewhere), before)

    def test_loopback_owner_mode_has_no_password_change(self) -> None:
        from backend.domain.identity.web_start import AuthMode

        self.serve(self.settings(mode=AuthMode.LOOPBACK_OWNER))
        self.assertEqual(self.change(None).status, 404)


class PasswordChangeDomainTests(IdentityTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.owner = self.user("Owner")
        self.lib = self.run_sql(
            "SELECT library_id FROM prks.library_memberships WHERE user_id = %s", (self.owner,))[0]["library_id"]

    def session(self) -> Any:
        from backend.domain.identity import sessions

        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=self.owner, library_id=self.lib))
        return sessions.resolve_session(self.db, new.token.reveal())

    def change(self, session: Any, new: str = NEW) -> credentials.ChangeResult:
        return credentials.change_password(self.db, session, PASSWORD, new, hasher=self.hasher)

    def stored_hash(self) -> str:
        return self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (self.owner,))[0]["password_hash"]

    def wait_until(self, what: str, condition: Any) -> None:
        deadline = time.monotonic() + 30
        while not condition():
            if time.monotonic() > deadline:
                self.fail(f"timed out waiting for {what}")
            time.sleep(0.01)

    def test_a_session_ended_before_the_write_changes_nothing(self) -> None:
        session = self.session()
        real = passwords.hash_password

        def sign_out_meanwhile(password: str, **kwargs: Any) -> str:
            self.run_sql("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s", (session.session_id,))
            return real(password, **kwargs)

        before = self.everything_stored()
        with mock.patch.object(passwords, "hash_password", side_effect=sign_out_meanwhile):
            result = self.change(session)
        self.assertIs(result.outcome, credentials.ChangeOutcome.NOT_AUTHENTICATED)
        self.assertIsNone(result.session)
        self.assertTrue(passwords.verify_password(self.stored_hash(), PASSWORD))
        self.assertEqual(
            self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL")[0]["n"], 0)
        self.assertNotEqual(self.everything_stored(), before)  # only the sign-out and the reauth count

    def through_expiry(self, ends_soon: str, act: Any) -> list[Any]:
        """Run ``act(session)`` while a second connection holds the session row and the session ends."""
        session = self.session()
        self.run_sql(ends_soon, (session.session_id,))
        results: list[Any] = []
        with psycopg.connect(self.harness.fixture_conninfo(self.name), autocommit=True) as blocker:
            blocker.execute("BEGIN")
            blocker.execute("SELECT 1 FROM prks.sessions WHERE id = %s FOR UPDATE", (session.session_id,))
            thread = threading.Thread(target=lambda: results.append(act(session)))
            thread.start()
            self.wait_until("the change to wait on the session row", lambda: bool(self.run_sql(
                "SELECT 1 FROM pg_locks WHERE NOT granted"
                " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")))
            self.wait_until("the session to end", lambda: bool(self.run_sql(
                "SELECT 1 FROM prks.sessions WHERE id = %s AND least(expires_at, created_at + interval '30 days')"
                " < clock_timestamp()", (session.session_id,))))
            blocker.execute("ROLLBACK")  # released without changing the row
            thread.join(30)
        return results

    def change_through_expiry(self, ends_soon: str) -> None:
        before = self.stored_hash()
        results = self.through_expiry(ends_soon, self.change)
        self.assertEqual([r.outcome for r in results], [credentials.ChangeOutcome.NOT_AUTHENTICATED])
        self.assertEqual(self.stored_hash(), before)
        self.assertEqual(self.run_sql(
            "SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL"
            " AND least(expires_at, created_at + interval '30 days') > clock_timestamp()")[0]["n"], 0)

    def test_a_session_that_goes_idle_during_the_lock_wait_changes_nothing(self) -> None:
        self.change_through_expiry(IDLE_SOON)

    def test_a_session_that_reaches_its_maximum_during_the_lock_wait_changes_nothing(self) -> None:
        self.change_through_expiry(MAXIMUM_SOON)

    def test_a_session_that_ends_during_the_lock_wait_ends_no_other_session(self) -> None:
        other = self.session()
        for ends_soon in (IDLE_SOON, MAXIMUM_SOON):
            with self.subTest(ends_soon=ends_soon):
                results = self.through_expiry(ends_soon, lambda session: credentials.end_own_sessions(
                    self.db, session, PASSWORD, target=None, hasher=self.hasher))
                self.assertEqual([r.outcome for r in results], [credentials.EndOutcome.NOT_AUTHENTICATED])
                self.assertEqual(self.run_sql(
                    "SELECT revoked_at FROM prks.sessions WHERE id = %s", (other.session_id,)), [{"revoked_at": None}])

    def test_a_change_and_a_request_on_the_same_session_do_not_deadlock(self) -> None:
        session = self.session()
        results: list[credentials.ChangeResult] = []
        with psycopg.connect(self.harness.fixture_conninfo(self.name), autocommit=True) as request:
            request.execute("BEGIN")
            # Authorization's order: the session, then its user.
            request.execute("SELECT 1 FROM prks.sessions WHERE id = %s FOR SHARE", (session.session_id,))
            thread = threading.Thread(target=lambda: results.append(self.change(session)))
            thread.start()
            self.wait_until("the change to wait on the session row", lambda: bool(self.run_sql(
                "SELECT 1 FROM pg_locks WHERE NOT granted"
                " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")))
            request.execute("SET LOCAL lock_timeout = '10s'")
            request.execute("SELECT 1 FROM prks.users WHERE id = %s FOR SHARE", (self.owner,))
            request.execute("COMMIT")
            thread.join(30)
        self.assertEqual([r.outcome for r in results], [credentials.ChangeOutcome.CHANGED])

    def test_two_browsers_ending_each_others_session_do_not_deadlock(self) -> None:
        first, second = self.session(), self.session()
        real = credentials._session_still_live
        arrived: list[object] = []

        def both_or_one_waiting(*args: Any, **kwargs: Any) -> bool:
            live = real(*args, **kwargs)
            arrived.append(args[1])
            # Hold this session's lock until the other request holds its own or waits on a lock.
            self.wait_until("the other request", lambda: len(arrived) == 2 or bool(self.run_sql(
                "SELECT 1 FROM pg_locks WHERE NOT granted"
                " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")))
            return live

        def end(mine: Any, theirs: Any) -> credentials.EndResult:
            return credentials.end_own_sessions(self.db, mine, PASSWORD, target=theirs.session_id, hasher=self.hasher)

        results: list[credentials.EndResult] = []
        with mock.patch.object(credentials, "_session_still_live", side_effect=both_or_one_waiting):
            threads = [threading.Thread(target=lambda: results.append(end(first, second))),
                       threading.Thread(target=lambda: results.append(end(second, first)))]
            for t in threads:
                t.start()
            for t in threads:
                t.join(30)
        self.assertEqual(sorted(r.outcome.value for r in results), ["ended", "not_authenticated"])

    def end_sessions_during_a_change(self, login_name: Any) -> None:
        from backend.domain.identity import sessions

        session = self.session()
        changes: list[credentials.ChangeResult] = []
        ended: list[Any] = []
        waiting = ("SELECT count(*) AS n FROM pg_locks WHERE NOT granted"
                   " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")
        with psycopg.connect(self.harness.fixture_conninfo(self.name), autocommit=True) as blocker:
            blocker.execute("BEGIN")
            blocker.execute("SELECT 1 FROM prks.users WHERE id = %s FOR SHARE", (self.owner,))
            change = threading.Thread(target=lambda: changes.append(self.change(session)))
            change.start()
            self.wait_until("the change to hold the sessions", lambda: self.run_sql(waiting)[0]["n"] == 1)
            end = threading.Thread(target=lambda: ended.append(sessions.end_sessions(self.db, login_name)))
            end.start()
            self.wait_until("the operator to wait on the sessions", lambda: self.run_sql(waiting)[0]["n"] == 2)
            blocker.execute("ROLLBACK")
            change.join(30)
            end.join(30)
        self.assertEqual([r.outcome for r in changes], [credentials.ChangeOutcome.CHANGED])
        replacement = changes[0].session
        assert replacement is not None
        self.assertEqual([result.count for result in ended], [1])
        self.assertIsNone(sessions.resolve_session(self.db, replacement.token.reveal()))
        self.assertEqual(
            self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL")[0]["n"], 0)

    def test_ending_the_account_sessions_during_a_change_ends_the_new_session(self) -> None:
        self.end_sessions_during_a_change("Owner")

    def test_ending_every_session_during_a_change_ends_the_new_session(self) -> None:
        self.end_sessions_during_a_change(None)

    def test_a_concurrent_change_wins_and_the_other_writes_nothing(self) -> None:
        first, second = self.session(), self.session()
        barrier = threading.Barrier(2, timeout=30)
        real = passwords.hash_password

        def slow_hash(password: str, **kwargs: Any) -> str:
            result = real(password, **kwargs)
            barrier.wait()
            return result

        results: dict[str, credentials.ChangeResult] = {}
        with mock.patch.object(passwords, "hash_password", side_effect=slow_hash):
            threads = [
                threading.Thread(target=lambda: results.__setitem__("a", self.change(first, NEW))),
                threading.Thread(target=lambda: results.__setitem__("b", self.change(second, NEW + " two"))),
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        outcomes = sorted(r.outcome.value for r in results.values())
        self.assertEqual(outcomes, ["changed", "password_changed"])
        winner = next(k for k, r in results.items() if r.outcome is credentials.ChangeOutcome.CHANGED)
        stored = self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (self.owner,))[0]["password_hash"]
        self.assertTrue(passwords.verify_password(stored, NEW if winner == "a" else NEW + " two"))
        live = self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL")[0]["n"]
        self.assertEqual(live, 1)

    def test_a_disabled_account_cannot_change(self) -> None:
        session = self.session()
        self.run_sql("UPDATE prks.users SET disabled_at = now()")
        self.assertIs(self.change(session).outcome, credentials.ChangeOutcome.NOT_AUTHENTICATED)

    def test_reset_sets_the_password_and_ends_every_session(self) -> None:
        self.session()
        self.session()
        self.run_sql("INSERT INTO prks.login_attempts (key, attempts, window_start) VALUES ('acct:owner', 5, now()), "
                     "(%s, 5, now())", (f"reauth:{self.owner}",))
        self.assertEqual(credentials.reset_password(self.db, "OWNER", NEW, hasher=self.hasher), 2)
        stored = self.run_sql("SELECT password_hash FROM prks.users")[0]["password_hash"]
        self.assertTrue(passwords.verify_password(stored, NEW))
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL")[0]["n"], 0)
        self.assertEqual(self.attempts(), {})

    def test_a_session_past_its_maximum_lifetime_before_the_write_changes_nothing(self) -> None:
        session = self.session()
        real = passwords.hash_password

        def age_meanwhile(password: str, **kwargs: Any) -> str:
            self.run_sql("UPDATE prks.sessions SET created_at = now() - interval '31 days' WHERE id = %s",
                         (session.session_id,))
            return real(password, **kwargs)

        with mock.patch.object(passwords, "hash_password", side_effect=age_meanwhile):
            result = self.change(session)
        self.assertIs(result.outcome, credentials.ChangeOutcome.NOT_AUTHENTICATED)
        self.assertTrue(passwords.verify_password(self.stored_hash(), PASSWORD))

    def test_a_session_past_its_idle_limit_before_the_write_changes_nothing(self) -> None:
        session = self.session()
        real = passwords.hash_password

        def idle_meanwhile(password: str, **kwargs: Any) -> str:
            # The stored expiry stays ahead, as after a renewal by a process with a longer idle limit.
            self.run_sql("UPDATE prks.sessions SET last_used_at = now() - interval '8 days', "
                         "expires_at = now() + interval '1 day' WHERE id = %s", (session.session_id,))
            return real(password, **kwargs)

        with mock.patch.object(passwords, "hash_password", side_effect=idle_meanwhile):
            result = self.change(session)
        self.assertIs(result.outcome, credentials.ChangeOutcome.NOT_AUTHENTICATED)
        self.assertTrue(passwords.verify_password(self.stored_hash(), PASSWORD))

    def test_reset_refuses_the_current_password_but_recovers_an_unusable_hash(self) -> None:
        self.session()
        before = self.everything_stored()
        with self.assertRaises(PasswordRefused) as caught:
            credentials.reset_password(self.db, "Owner", PASSWORD, hasher=self.hasher)
        self.assertEqual(caught.exception.reason, "password_unchanged")
        self.assertEqual(self.everything_stored(), before)
        self.run_sql("UPDATE prks.users SET password_hash = 'not an argon2 hash' WHERE id = %s", (self.owner,))
        self.assertEqual(credentials.reset_password(self.db, "Owner", PASSWORD, hasher=self.hasher), 1)
        self.assertTrue(passwords.verify_password(self.stored_hash(), PASSWORD))

    def test_reset_refuses_a_weak_password_and_an_unknown_or_disabled_account(self) -> None:
        before = self.everything_stored()
        with self.assertRaises(PasswordRefused) as caught:
            credentials.reset_password(self.db, "Owner", "Owner-Owner-Owner 1", hasher=self.hasher)
        self.assertEqual(caught.exception.reason, "password_context")
        self.assertIsNone(credentials.reset_password(self.db, "Nobody", NEW, hasher=self.hasher))
        self.run_sql("UPDATE prks.users SET disabled_at = now()")
        disabled = self.everything_stored()
        self.assertIsNone(credentials.reset_password(self.db, "Owner", NEW, hasher=self.hasher))
        self.assertEqual(self.everything_stored(), disabled)
        self.assertNotEqual(before, disabled)
