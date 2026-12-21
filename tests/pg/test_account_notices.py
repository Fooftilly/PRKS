"""Security notices to an account's holder (ASVS 6.3.5, 6.3.7)."""

from __future__ import annotations

import threading
import time
from typing import Any, Callable
from unittest import mock

from backend.db.errors import DatabaseUnavailableError
from backend.domain.identity import account_notices, credentials, login as login_module, members, passwords, setup_codes
from backend.domain.identity.account_factors import FactorOutcome
from backend.domain.identity.account_notices import Notice
from backend.domain.identity.login import LoginOutcome
from backend.domain.identity.login_limiter import ClientAddress
from backend.domain.identity.secret_tokens import SignInToken
from tests.pg.identity_fixtures import PASSWORD, IdentityTestCase
from tests.pg.test_account_factors import AccountFactorsTestCase

NEW_PASSWORD = "another long enough passphrase"


def kinds(found: account_notices.Notices) -> dict[str, int]:
    return {notice.kind.value: notice.count for notice in found}


class NoticeTestCase(AccountFactorsTestCase):
    def notices(self, user_id: str) -> dict[str, int]:
        return kinds(self.db.query(lambda tx: account_notices.read(tx, user_id)))

    def other_client(self, n: int) -> ClientAddress:
        return ClientAddress.resolve(f"198.51.100.{n}")


class SignInNoticeTests(NoticeTestCase):
    def test_refused_sign_ins_are_counted_for_the_enabled_account_only(self) -> None:
        owner = self.user("Owner")
        gone = self.user("Gone", disabled=True)
        lonely = self.user("Lonely", library=None)
        for n in range(2):
            self.login_password(password="wrong", client=self.other_client(n))
        self.login_password("Gone", PASSWORD, client=self.other_client(5))
        self.login_password("Nobody", PASSWORD, client=self.other_client(6))
        self.login_password("Lonely", PASSWORD, client=self.other_client(7))
        self.assertEqual(self.notices(owner), {"sign_in_failed": 2})
        self.assertEqual(self.notices(gone), {})
        # A right password without a Library is refused like a wrong one, and counted alike.
        self.assertEqual(self.notices(lonely), {"sign_in_failed": 1})
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.account_notices"), [{"n": 2}])

    def test_a_throttled_attempt_is_not_counted(self) -> None:
        owner = self.user("Owner")
        for n in range(7):
            self.login_password(password="wrong", client=self.other_client(n))
        self.assertEqual(self.notices(owner), {"sign_in_failed": 5})

    def test_a_failed_notice_write_keeps_the_answer(self) -> None:
        self.user("Owner")
        with mock.patch.object(account_notices, "add_failed_sign_in", side_effect=DatabaseUnavailableError()):
            result = self.login_password(password="wrong")
        self.assertEqual((result.public_reason, result.http_status), ("invalid_credentials", 401))

    def test_the_sign_in_shows_what_happened_since_the_last_one(self) -> None:
        owner = self.user("Owner")
        self.login_password(password="wrong", client=self.other_client(1))
        result = self.login()
        self.assertIs(result.outcome, LoginOutcome.SUCCEEDED)
        assert result.notices is not None
        self.assertEqual(kinds(result.notices), {"sign_in_failed": 1})
        notice = result.notices[0]
        self.assertEqual(notice.first_at, notice.last_at)

    def test_refusals_found_again_under_the_account_lock_are_counted(self) -> None:
        owner = self.user("Owner")

        def change_password() -> None:
            self.hasher.on_verify = None
            new_hash = passwords.hash_password("a different passphrase", hasher=self.hasher)
            self.run_sql("UPDATE prks.users SET password_hash = %s WHERE id = %s", (new_hash, owner))

        self.hasher.on_verify = change_password
        self.assertIs(self.login_password(client=self.other_client(1)).outcome, LoginOutcome.INVALID_CREDENTIALS)
        self.assertEqual(self.notices(owner), {"sign_in_failed": 1})

        def leave() -> None:
            self.hasher.on_verify = None
            self.run_sql("DELETE FROM prks.library_memberships WHERE user_id = %s", (owner,))

        self.hasher.on_verify = leave
        self.assertIs(self.login_password("Owner", "a different passphrase", client=self.other_client(2)).outcome,
                      LoginOutcome.NO_LIBRARY)
        self.assertEqual(self.notices(owner), {"sign_in_failed": 2})

    def test_a_missed_second_step_keeps_its_expiry_time(self) -> None:
        owner = self.user("Owner")
        self.login_password()
        self.run_sql("UPDATE prks.pending_sign_ins SET created_at = now() - interval '47 minutes',"
                     " expires_at = now() - interval '42 minutes'")
        expired = self.run_sql("SELECT expires_at FROM prks.pending_sign_ins")[0]["expires_at"]
        result = self.login()
        assert result.notices is not None
        missed = result.notices[0]
        self.assertEqual((missed.kind, missed.first_at, missed.last_at), (Notice.SECOND_STEP_MISSED, expired, expired))

    def test_a_late_answer_counts_at_the_expiry_time(self) -> None:
        owner = self.user("Owner")
        late = self.login_password()
        self.run_sql("UPDATE prks.pending_sign_ins SET created_at = now() - interval '47 minutes',"
                     " expires_at = now() - interval '42 minutes'")
        expired = self.run_sql("SELECT expires_at FROM prks.pending_sign_ins")[0]["expires_at"]
        self.assertIs(self.finish_with_passkey(late).outcome, LoginOutcome.SIGN_IN_EXPIRED)
        rows: Any = self.run_sql("SELECT kind, first_at, last_at FROM prks.account_notices WHERE user_id = %s",
                                 (owner,))
        self.assertEqual(rows, [{"kind": "second_step_missed", "first_at": expired, "last_at": expired}])

    def test_a_refused_second_step_is_a_notice(self) -> None:
        owner = self.user("Owner")
        first = self.login_password()
        refused = self.finish_with_passkey(first, origin="https://elsewhere.test")
        self.assertIs(refused.outcome, LoginOutcome.PASSKEY_REFUSED)
        coded = self.login_password()
        assert coded.pending is not None
        wrong = login_module.finish(self.db, coded.pending.token.reveal(), recovery_code="AAAA-BBBB-CCCC")
        self.assertIs(wrong.outcome, LoginOutcome.RECOVERY_CODE_INVALID)
        self.assertEqual(self.notices(owner), {"second_step_missed": 2})

    def test_a_second_step_that_never_came_is_a_notice(self) -> None:
        owner = self.user("Owner")
        late = self.login_password()
        abandoned = self.login_password()
        assert late.pending is not None and abandoned.pending is not None
        self.run_sql("UPDATE prks.pending_sign_ins SET created_at = now() - interval '10 minutes',"
                     " expires_at = now() - interval '5 minutes'")
        # An answer after the time is one; the next password step finds the other.
        self.assertIs(self.finish_with_passkey(late).outcome, LoginOutcome.SIGN_IN_EXPIRED)
        self.assertEqual(self.notices(owner), {"second_step_missed": 1})
        result = self.login()
        self.assertIs(result.outcome, LoginOutcome.SUCCEEDED)
        assert result.notices is not None
        self.assertEqual(kinds(result.notices), {"second_step_missed": 2})
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.pending_sign_ins"), [{"n": 0}])

    def test_a_new_browser_of_a_used_account_is_a_notice_after_its_own_answer(self) -> None:
        owner = self.user("Owner")
        first = self.login()
        assert first.notices is not None and first.device_token is not None
        # The account's first browser is no surprise.
        self.assertEqual((kinds(first.notices), self.notices(owner)), ({}, {}))
        known = self.login(device_cookie=first.device_token.reveal())
        self.assertEqual(self.notices(owner), {})
        assert known.notices is not None
        other = self.login(client=self.other_client(1))
        assert other.notices is not None
        self.assertEqual(kinds(other.notices), {})
        self.assertEqual(self.notices(owner), {"new_device": 1})


    def test_a_new_browser_after_the_only_device_expired_is_no_notice(self) -> None:
        owner = self.user("Owner")
        self.login()
        self.run_sql("UPDATE prks.login_device_tokens SET created_at = now() - interval '365 days 10 minutes'")
        self.login(client=self.other_client(1))
        self.assertEqual(self.notices(owner), {})

class AccountChangeNoticeTests(NoticeTestCase):
    def test_a_password_change_is_a_notice(self) -> None:
        owner = self.user("Owner")
        session = self.signed_in()
        refused = credentials.change_password(self.db, session, "wrong", NEW_PASSWORD, hasher=self.hasher)
        self.assertIs(refused.outcome, credentials.ChangeOutcome.CURRENT_PASSWORD_INVALID)
        self.assertEqual(self.notices(owner), {})
        changed = credentials.change_password(self.db, session, PASSWORD, NEW_PASSWORD, hasher=self.hasher)
        self.assertIs(changed.outcome, credentials.ChangeOutcome.CHANGED)
        self.assertEqual(self.notices(owner), {"password_changed": 1})

    def test_passkey_and_recovery_code_changes_are_notices(self) -> None:
        owner = self.user("Owner")
        session = self.signed_in()
        added = self.register(session)
        self.assertIs(added.outcome, FactorOutcome.DONE)
        assert added.passkey is not None
        from backend.domain.identity import account_factors

        self.assertIs(account_factors.remove_passkey(self.db, session, added.passkey.passkey_id).outcome,
                      FactorOutcome.DONE)
        self.assertIs(account_factors.new_recovery_codes(self.db, session, None).outcome, FactorOutcome.DONE)
        # A refused change writes nothing.
        self.assertIs(account_factors.new_recovery_codes(self.db, session, None).outcome,
                      FactorOutcome.RECOVERY_CODES_CHANGED)
        self.assertEqual(self.notices(owner),
                         {"passkey_added": 1, "passkey_removed": 1, "recovery_codes_replaced": 1})

    def test_a_code_reset_is_a_notice_but_a_first_passkey_enrollment_is_not(self) -> None:
        owner = self.user("Owner")
        # A new owner has the password from setup and enrolls with a code; so does a new member, without one.
        fresh = self.user("Fresh", passkey=False)
        member = self.user("Member", password=None, passkey=False)
        for user_id in (owner, fresh, member):
            code = self.db.command(lambda tx, user_id=user_id: setup_codes.issue(tx.execute, user_id))
            self.assertIs(self.spend_code(code.code.reveal(), NEW_PASSWORD, hasher=self.hasher).outcome,
                          setup_codes.SetOutcome.SET)
        self.assertEqual(self.notices(owner), {"password_reset": 1})
        self.assertEqual((self.notices(fresh), self.notices(member)), ({}, {}))

    def test_an_operator_passkey_reset_is_a_notice(self) -> None:
        owner = self.user("Owner")
        issued = members.operator_reset_passkeys(self.db, "Owner")
        self.assertIs(self.spend_code(issued.code.reveal(), NEW_PASSWORD, hasher=self.hasher).outcome,
                      setup_codes.SetOutcome.SET)
        self.assertEqual(self.notices(owner), {"passkeys_reset": 1})


    def test_an_operator_reset_counts_the_waits_already_past_their_time(self) -> None:
        owner = self.user("Owner")
        for n in range(3):
            self.login_password()
        self.run_sql("UPDATE prks.pending_sign_ins SET created_at = now() - interval '10 minutes',"
                     " expires_at = now() - interval '5 minutes' WHERE token_sha256 IN"
                     " (SELECT token_sha256 FROM prks.pending_sign_ins ORDER BY created_at LIMIT 2)")
        members.operator_reset_passkeys(self.db, "Owner")
        self.assertEqual(self.notices(owner), {"passkeys_reset": 1, "second_step_missed": 2})
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.pending_sign_ins"), [{"n": 0}])

    def test_a_repeat_after_the_lifetime_starts_the_notice_again(self) -> None:
        owner = self.user("Owner")
        self.run_sql("INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
                     " VALUES (%s, 'password_changed', 4, now() - interval '200 days',"
                     " now() - interval '91 days', 1)", (owner,))
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.PASSWORD_CHANGED))
        rows: Any = self.run_sql("SELECT count, first_at = last_at AS one, last_at > now() - interval '1 minute'"
                                 " AS fresh FROM prks.account_notices")
        self.assertEqual(rows, [{"count": 1, "one": True, "fresh": True}])


class DismissTests(NoticeTestCase):
    def versions(self, user_id: str) -> list[int]:
        return [notice.version for notice in self.db.query(lambda tx: account_notices.read(tx, user_id))]

    def test_a_dismissal_keeps_a_notice_repeated_after_the_read(self) -> None:
        owner = self.user("Owner")
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.PASSKEY_ADDED))
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.NEW_DEVICE))
        shown = self.versions(owner)
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.NEW_DEVICE))
        self.assertEqual(self.db.command(lambda tx: account_notices.dismiss(tx, owner, shown)), 1)
        self.assertEqual(self.notices(owner), {"new_device": 2})

    def test_a_dismissal_keeps_an_older_version_that_commits_after_the_read(self) -> None:
        owner = self.user("Owner")
        db = self.open_db()
        written, release = threading.Event(), threading.Event()

        def late(tx: Any) -> None:
            account_notices.add(tx, owner, Notice.PASSWORD_CHANGED)
            written.set()
            release.wait(30)

        writer = threading.Thread(target=lambda: db.command(late))
        writer.start()
        try:
            self.assertTrue(written.wait(30))
            self.db.command(lambda tx: account_notices.add(tx, owner, Notice.NEW_DEVICE))
            shown = self.versions(owner)
        finally:
            release.set()
            writer.join(30)
        self.assertEqual(self.db.command(lambda tx: account_notices.dismiss(tx, owner, shown)), 1)
        self.assertEqual(self.notices(owner), {"password_changed": 1})

    def test_a_dismissal_touches_only_its_own_account(self) -> None:
        owner = self.user("Owner")
        other = self.user("Other")
        for user_id in (owner, other):
            self.db.command(lambda tx, user_id=user_id: account_notices.add(tx, user_id, Notice.PASSKEY_ADDED))
        shown = self.versions(other)
        self.assertEqual(self.db.command(lambda tx: account_notices.dismiss(tx, owner, shown)), 0)
        self.assertEqual((self.notices(owner), self.notices(other)), ({"passkey_added": 1}, {"passkey_added": 1}))


class PruneTests(IdentityTestCase):
    def test_prune_deletes_notices_past_their_lifetime_only(self) -> None:
        owner = self.user("Owner")
        for n, (kind, age) in enumerate((("passkey_added", "91 days"), ("new_device", "89 days"))):
            self.run_sql("INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
                         " VALUES (%s, %s, 1, now() - %s::interval, now() - %s::interval, %s)",
                         (owner, kind, age, age, n + 1))
        # The read leaves out a notice past its lifetime before the prune deletes it.
        self.assertEqual([notice.kind for notice in self.db.query(lambda tx: account_notices.read(tx, owner))],
                         [Notice.NEW_DEVICE])
        self.assertEqual(self.db.command(lambda tx: account_notices.prune_notices(tx, 10)), (1, 1))
        self.assertEqual(self.run_sql("SELECT kind FROM prks.account_notices"), [{"kind": "new_device"}])

    def test_an_older_missed_step_found_later_widens_the_notice_times(self) -> None:
        owner = self.user("Owner")
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.SECOND_STEP_MISSED))
        self.run_sql("INSERT INTO prks.pending_sign_ins (token_sha256, user_id, challenge, password_hash,"
                     " gating_key, created_at, expires_at) VALUES (%s, %s, %s, 'x', 'acct:owner',"
                     " now() - interval '2 hours 5 minutes', now() - interval '2 hours')",
                     (b"o" * 32, owner, b"c" * 32))
        before: Any = self.run_sql("SELECT last_at FROM prks.account_notices")
        expired = self.run_sql("SELECT expires_at FROM prks.pending_sign_ins")[0]["expires_at"]
        self.assertEqual(self.db.command(lambda tx: login_module.prune_pending_sign_ins(tx, 10)), (1, 1))
        rows: Any = self.run_sql("SELECT count, first_at, last_at FROM prks.account_notices")
        self.assertEqual(rows, [{"count": 2, "first_at": expired, "last_at": before[0]["last_at"]}])

    def test_a_pruned_waiting_sign_in_counts_per_account(self) -> None:
        owner = self.user("Owner")
        for n in range(3):
            self.run_sql("INSERT INTO prks.pending_sign_ins (token_sha256, user_id, challenge, password_hash,"
                         " gating_key, created_at, expires_at) VALUES (%s, %s, %s, 'x', 'acct:owner',"
                         " now() - interval '10 minutes', now() - interval '5 minutes')",
                         (bytes([n]) * 32, owner, b"c" * 32))
        self.assertEqual(self.db.command(lambda tx: login_module.prune_pending_sign_ins(tx, 10)), (3, 3))
        rows: Any = self.run_sql("SELECT kind, count FROM prks.account_notices")
        self.assertEqual(rows, [{"kind": "second_step_missed", "count": 3}])


class LockOrderTests(IdentityTestCase):
    """A sign-in holds the user row while it deletes that user's expired waits and writes their notice."""

    def expired_wait(self, user_id: str) -> SignInToken:
        token = SignInToken.new()
        self.run_sql("INSERT INTO prks.pending_sign_ins (token_sha256, user_id, challenge, password_hash,"
                     " gating_key, created_at, expires_at) VALUES (%s, %s, %s, 'x', 'acct:owner',"
                     " now() - interval '10 minutes', now() - interval '5 minutes')",
                     (token.digest, user_id, b"c" * 32))
        return token

    def another_backend_waits(self) -> bool:
        waiting = ("SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)"
                   " WHERE NOT l.granted AND a.datname = current_database() AND a.pid <> pg_backend_pid()")
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.run_sql(waiting):
                return True
            time.sleep(0.01)
        return False

    def race_with_a_sign_in(self, user_id: str, other: Callable[[Any], Any]) -> list[Any]:
        """Run ``other`` while a sign-in holds the user row, then let the sign-in delete the expired waits."""
        db = self.open_db()
        locked, release = threading.Event(), threading.Event()
        results: list[Any] = []
        errors: list[BaseException] = []

        def sign_in(tx: Any) -> None:
            tx.execute("SELECT 1 FROM prks.users WHERE id = %s FOR UPDATE", (user_id,))
            locked.set()
            release.wait(30)
            tx.execute("WITH missed AS (DELETE FROM prks.pending_sign_ins WHERE user_id = %s AND expires_at <= now()"
                       " RETURNING user_id, expires_at) " + account_notices.MISSED_SECOND_STEPS_SQL, (user_id,))

        def guarded(work: Callable[[], Any]) -> Callable[[], None]:
            def run() -> None:
                try:
                    results.append(work())
                except BaseException as exc:  # noqa: BLE001 - the main thread reports it
                    errors.append(exc)
            return run

        signing_in = threading.Thread(target=guarded(lambda: db.command(sign_in)))
        signing_in.start()
        self.assertTrue(locked.wait(30))
        racer = threading.Thread(target=guarded(lambda: other(db)))
        try:
            racer.start()
            self.assertTrue(self.another_backend_waits(), "the racing statement never waited on the user row")
        finally:
            release.set()
            signing_in.join(30)
            racer.join(30)
        self.assertEqual(errors, [])
        return [result for result in results if result is not None]

    def test_the_prune_waits_for_the_sign_in_without_a_deadlock(self) -> None:
        owner = self.user("Owner")
        self.expired_wait(owner)
        pruned = self.race_with_a_sign_in(
            owner, lambda db: db.command(lambda tx: login_module.prune_pending_sign_ins(tx, 10)))
        self.assertEqual(pruned, [(1, 0)])
        self.assertEqual(self.run_sql("SELECT kind, count FROM prks.account_notices"),
                         [{"kind": "second_step_missed", "count": 1}])

    def test_a_late_answer_waits_for_the_sign_in_without_a_deadlock(self) -> None:
        owner = self.user("Owner")
        token = self.expired_wait(owner)
        taken = self.race_with_a_sign_in(owner, lambda db: login_module._take_pending(db, token))
        self.assertEqual(taken, [])
        self.assertEqual(self.run_sql("SELECT kind, count FROM prks.account_notices"),
                         [{"kind": "second_step_missed", "count": 1}])


class ResetLockOrderTests(LockOrderTests):
    """An operator reset writes two kinds of notice under the user row lock; a dismissal or prune waits for it."""

    def notice(self, user_id: str, kind: Notice, age: str) -> None:
        self.run_sql("INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
                     " VALUES (%s, %s, 1, now() - %s::interval, now() - %s::interval,"
                     " nextval('prks.account_notice_seq'))", (user_id, kind.value, age, age))

    def race_with_a_reset(self, other: Callable[[Any], Any]) -> Any:
        """Run ``other`` while the reset has written its missed-step notice but not its reset notice."""
        db = self.open_db()
        paused, release = threading.Event(), threading.Event()
        real_add = account_notices.add
        results: list[Any] = []
        errors: list[BaseException] = []

        def add(tx: Any, user_id: str, kind: Notice, at: Any = None) -> None:
            if kind is Notice.PASSKEYS_RESET:
                paused.set()
                release.wait(30)
            real_add(tx, user_id, kind, at)

        def guarded(work: Callable[[], Any]) -> Callable[[], None]:
            def run() -> None:
                try:
                    results.append(work())
                except BaseException as exc:  # noqa: BLE001 - the main thread reports it
                    errors.append(exc)
            return run

        with mock.patch.object(account_notices, "add", add):
            resetting = threading.Thread(target=guarded(lambda: members.operator_reset_passkeys(self.db, "Owner")))
            resetting.start()
            racer = threading.Thread(target=guarded(lambda: other(db)))
            try:
                self.assertTrue(paused.wait(30))
                racer.start()
                self.assertTrue(self.another_backend_waits(), "the racing statement never waited")
            finally:
                release.set()
                resetting.join(30)
                racer.join(30)
        self.assertEqual(errors, [])
        return [result for result in results if not isinstance(result, setup_codes.IssuedCode)]

    def test_a_dismissal_waits_for_a_repeated_reset_without_a_deadlock(self) -> None:
        owner = self.user("Owner")
        self.notice(owner, Notice.PASSKEYS_RESET, "2 days")
        self.notice(owner, Notice.SECOND_STEP_MISSED, "1 day")
        shown = [notice.version for notice in self.db.query(lambda tx: account_notices.read(tx, owner))]
        self.expired_wait(owner)
        dismissed = self.race_with_a_reset(
            lambda db: db.command(lambda tx: account_notices.dismiss(tx, owner, shown)))
        self.assertEqual(dismissed, [0])
        self.assertEqual(kinds(self.db.query(lambda tx: account_notices.read(tx, owner))),
                         {"passkeys_reset": 2, "second_step_missed": 2})

    def test_the_notice_prune_waits_for_a_reset_without_a_deadlock(self) -> None:
        owner = self.user("Owner")
        self.notice(owner, Notice.PASSKEYS_RESET, "100 days")
        self.notice(owner, Notice.SECOND_STEP_MISSED, "95 days")
        self.expired_wait(owner)
        pruned = self.race_with_a_reset(lambda db: db.command(lambda tx: account_notices.prune_notices(tx, 10)))
        self.assertEqual(len(pruned), 1)
        self.assertEqual(pruned[0][1], 0)
        self.assertEqual(kinds(self.db.query(lambda tx: account_notices.read(tx, owner))),
                         {"passkeys_reset": 1, "second_step_missed": 1})
