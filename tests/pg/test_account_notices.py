"""Security notices to an account's holder (ASVS 6.3.5, 6.3.7)."""

from __future__ import annotations

from typing import Any
from unittest import mock

from backend.db.errors import DatabaseUnavailableError
from backend.domain.identity import account_notices, credentials, login as login_module, members, setup_codes
from backend.domain.identity.account_factors import FactorOutcome
from backend.domain.identity.account_notices import Notice
from backend.domain.identity.login import LoginOutcome
from backend.domain.identity.login_limiter import ClientAddress
from tests.pg.identity_fixtures import PASSWORD, IdentityTestCase
from tests.pg.test_account_factors import AccountFactorsTestCase

NEW_PASSWORD = "another long enough passphrase"


def kinds(found: account_notices.Notices) -> dict[str, int]:
    return {notice.kind.value: notice.count for notice in found.notices}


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
        assert result.notices is not None and result.notices.through is not None
        self.assertEqual(kinds(result.notices), {"sign_in_failed": 1})
        notice = result.notices.notices[0]
        self.assertEqual(notice.first_at, notice.last_at)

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


class AccountChangeNoticeTests(NoticeTestCase):
    def test_a_password_change_is_a_notice(self) -> None:
        owner = self.user("Owner")
        session = self.signed_in()
        changed = credentials.change_password(self.db, session, PASSWORD, NEW_PASSWORD, hasher=self.hasher)
        self.assertIs(changed.outcome, credentials.ChangeOutcome.CHANGED)
        refused = credentials.change_password(self.db, session, "wrong", NEW_PASSWORD + " x", hasher=self.hasher)
        self.assertIsNot(refused.outcome, credentials.ChangeOutcome.CHANGED)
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


class DismissTests(NoticeTestCase):
    def test_a_dismissal_keeps_a_notice_written_after_the_read(self) -> None:
        owner = self.user("Owner")
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.PASSKEY_ADDED))
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.NEW_DEVICE))
        through = self.db.query(lambda tx: account_notices.read(tx, owner)).through
        assert through is not None
        self.db.command(lambda tx: account_notices.add(tx, owner, Notice.NEW_DEVICE))
        self.assertEqual(self.db.command(lambda tx: account_notices.dismiss(tx, owner, through)), 1)
        self.assertEqual(self.notices(owner), {"new_device": 2})

    def test_a_dismissal_touches_only_its_own_account(self) -> None:
        owner = self.user("Owner")
        other = self.user("Other")
        for user_id in (owner, other):
            self.db.command(lambda tx, user_id=user_id: account_notices.add(tx, user_id, Notice.PASSKEY_ADDED))
        through = self.db.query(lambda tx: account_notices.read(tx, other)).through
        assert through is not None
        self.db.command(lambda tx: account_notices.dismiss(tx, owner, through))
        self.assertEqual((self.notices(owner), self.notices(other)), ({}, {"passkey_added": 1}))


class PruneTests(IdentityTestCase):
    def test_prune_deletes_notices_past_their_lifetime_only(self) -> None:
        owner = self.user("Owner")
        for n, (kind, age) in enumerate((("passkey_added", "91 days"), ("new_device", "89 days"))):
            self.run_sql("INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
                         " VALUES (%s, %s, 1, now() - %s::interval, now() - %s::interval, %s)",
                         (owner, kind, age, age, n + 1))
        self.assertEqual(self.db.command(lambda tx: account_notices.prune_notices(tx, 10)), (1, 1))
        self.assertEqual(self.run_sql("SELECT kind FROM prks.account_notices"), [{"kind": "new_device"}])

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

