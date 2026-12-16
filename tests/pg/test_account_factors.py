"""A signed-in user's passkeys, recovery codes and step-up (#1782 part 2)."""

from __future__ import annotations

import dataclasses
import threading
import uuid
from typing import Any, Optional
from unittest import mock

from backend.domain.identity import account_factors, credentials, login as login_module, sessions
from backend.domain.identity.account_factors import FactorOutcome
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.identity.login import LoginOutcome
from backend.domain.identity.sessions import ValidSession
from tests.pg.identity_fixtures import ORIGIN, PASSWORD, RP, IdentityTestCase
from tests.software_authenticator import UP, SoftwareAuthenticator, b64url


class AccountFactorsTestCase(IdentityTestCase):
    def signed_in(self, login_name: str = "Owner") -> ValidSession:
        self.run_sql("DELETE FROM prks.login_attempts")
        result = self.login(login_name)
        self.assertIs(result.outcome, LoginOutcome.SUCCEEDED)
        assert result.session is not None
        valid = sessions.resolve_session(self.db, result.session.token.reveal())
        assert valid is not None
        return valid

    def expire_step_up(self, session: ValidSession) -> None:
        self.run_sql("UPDATE prks.sessions SET stepped_up_at = now() - interval '6 minutes' WHERE id = %s",
                     (session.session_id,))

    def step_up(self, session: ValidSession, **answer: Any) -> account_factors.FactorResult:
        begun = account_factors.begin_step_up(self.db, session, RP)
        self.assertIs(begun.outcome, FactorOutcome.DONE)
        assert begun.options is not None
        ids = [entry["id"] for entry in begun.options["allowCredentials"]]
        response = self.authenticator_for(ids).get(begun.options, **answer)
        return account_factors.step_up(self.db, session, RP, response)

    def register(self, session: ValidSession, name: Any = None, **answer: Any) -> account_factors.FactorResult:
        begun = account_factors.begin_add_passkey(self.db, session, RP)
        self.assertIs(begun.outcome, FactorOutcome.DONE, begun.outcome)
        assert begun.options is not None
        authenticator = SoftwareAuthenticator(ORIGIN)
        response = authenticator.create(begun.options, **answer)
        result = account_factors.add_passkey(self.db, session, RP, response, name)
        if result.outcome is FactorOutcome.DONE:
            self.authenticators[b64url(authenticator.credential_id)] = authenticator
        return result

    def passkey_ids(self, user_id: str) -> list[uuid.UUID]:
        return [row["id"] for row in self.run_sql("SELECT id FROM prks.passkeys WHERE user_id = %s ORDER BY id",
                                                  (user_id,))]

    def factor_state(self) -> str:
        rows = self.run_sql(
            "SELECT string_agg(x, ',' ORDER BY x) AS s FROM ("
            " SELECT id::text || name || sign_count AS x FROM prks.passkeys"
            " UNION ALL SELECT encode(code_sha256, 'hex') FROM prks.recovery_codes) AS t")
        return rows[0]["s"] or ""


class StepUpTests(AccountFactorsTestCase):
    def test_a_sign_in_steps_up_and_the_step_up_runs_out(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        listed = account_factors.factors(self.db, session)
        assert listed is not None
        self.assertEqual(len(listed.passkeys), 1)
        self.assertTrue(0 < listed.step_up_seconds_left <= 300)
        self.expire_step_up(session)
        listed = account_factors.factors(self.db, session)
        assert listed is not None
        self.assertEqual(listed.step_up_seconds_left, 0)

    def test_the_transaction_that_does_the_work_checks_the_step_up_again(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        ctx = RequestContext.for_session(session, step_up=True)

        def admin_read() -> None:
            library_query(self.db, ctx, lambda scope: None, capability=Capability.ADMIN_LIBRARY)

        admin_read()
        # Admitted while the proof was fresh; it runs out before the work's transaction.
        self.expire_step_up(session)
        with self.assertRaises(AccessRefused) as refused:
            admin_read()
        self.assertIs(refused.exception.refusal, Refusal.STEP_UP_REQUIRED)
        library_query(self.db, RequestContext.for_session(session), lambda scope: None,
                      capability=Capability.ADMIN_LIBRARY)
        self.user("Editor", library=session.library_id, role="editor")
        editor_session = self.signed_in("Editor")
        self.expire_step_up(editor_session)
        editor = RequestContext.for_session(editor_session, step_up=True)
        with self.assertRaises(AccessRefused) as forbidden:
            library_query(self.db, editor, lambda scope: None, capability=Capability.ADMIN_LIBRARY)
        self.assertIs(forbidden.exception.refusal, Refusal.FORBIDDEN)

    def test_a_password_change_gives_a_session_without_step_up(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        changed = credentials.change_password(self.db, session, PASSWORD, "another long enough passphrase",
                                              hasher=self.hasher)
        assert changed.session is not None
        fresh = sessions.resolve_session(self.db, changed.session.token.reveal())
        assert fresh is not None
        listed = account_factors.factors(self.db, fresh)
        assert listed is not None
        self.assertEqual(listed.step_up_seconds_left, 0)

    def test_a_passkey_answer_steps_the_session_up(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        self.expire_step_up(session)
        result = self.step_up(session)
        self.assertIs(result.outcome, FactorOutcome.DONE)
        self.assertEqual(result.step_up_seconds_left, 300)
        listed = account_factors.factors(self.db, session)
        assert listed is not None
        self.assertTrue(listed.step_up_seconds_left > 290)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.session_ceremonies")[0]["n"], 0)

    def test_a_refused_answer_does_not_step_up_and_ends_the_ceremony(self) -> None:
        user_id = self.user("Owner")
        other = self.user("Other")
        session = self.signed_in()
        cases: dict[str, Any] = {
            "another origin": {"origin": "https://evil.example"},
            "another challenge": {"challenge": b64url(b"x" * 32)},
            "no user verification": {"flags": UP},
            "a cross-origin frame": {"client_extra": {"crossOrigin": True, "topOrigin": "https://evil.example"}},
            "another account's handle": {"user_handle": other.encode("ascii")},
        }
        for case, answer in cases.items():
            with self.subTest(case=case):
                self.expire_step_up(session)
                result = self.step_up(session, **answer)
                self.assertIs(result.outcome, FactorOutcome.PASSKEY_REFUSED)
                listed = account_factors.factors(self.db, session)
                assert listed is not None
                self.assertEqual(listed.step_up_seconds_left, 0)
                self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.session_ceremonies")[0]["n"], 0)
        with self.subTest(case="another account's passkey"):
            begun = account_factors.begin_step_up(self.db, session, RP)
            assert begun.options is not None
            stranger = self.authenticator_for(
                [b64url(bytes(row["credential_id"])) for row in self.run_sql(
                    "SELECT credential_id FROM prks.passkeys WHERE user_id = %s", (other,))])
            refused = account_factors.step_up(self.db, session, RP, stranger.get(begun.options))
            self.assertIs(refused.outcome, FactorOutcome.PASSKEY_REFUSED)
        self.assertEqual(len(self.passkey_ids(user_id)), 1)

    def test_a_step_up_challenge_is_answered_once_by_its_own_session_before_it_expires(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        other_browser = self.signed_in()
        begun = account_factors.begin_step_up(self.db, session, RP)
        assert begun.options is not None
        authenticator = self.authenticator_for([e["id"] for e in begun.options["allowCredentials"]])
        with self.subTest(case="another session"):
            refused = account_factors.step_up(self.db, other_browser, RP, authenticator.get(begun.options))
            self.assertIs(refused.outcome, FactorOutcome.CEREMONY_EXPIRED)
        answer = authenticator.get(begun.options)
        self.assertIs(account_factors.step_up(self.db, session, RP, answer).outcome, FactorOutcome.DONE)
        with self.subTest(case="a replay"):
            self.assertIs(account_factors.step_up(self.db, session, RP, answer).outcome,
                          FactorOutcome.CEREMONY_EXPIRED)
        with self.subTest(case="past its time"):
            begun = account_factors.begin_step_up(self.db, session, RP)
            assert begun.options is not None
            self.run_sql("UPDATE prks.session_ceremonies SET expires_at = created_at + interval '1 microsecond',"
                         " created_at = created_at - interval '1 hour'")
            self.assertIs(account_factors.step_up(self.db, session, RP, authenticator.get(begun.options)).outcome,
                          FactorOutcome.CEREMONY_EXPIRED)
        with self.subTest(case="a registration ceremony"):
            begun = account_factors.begin_add_passkey(self.db, session, RP)
            assert begun.options is not None
            answer = authenticator.get({"challenge": begun.options["challenge"], "rpId": RP.rp_id})
            self.assertIs(account_factors.step_up(self.db, session, RP, answer).outcome,
                          FactorOutcome.CEREMONY_EXPIRED)

    def test_an_ended_session_or_a_disabled_account_changes_nothing(self) -> None:
        user_id = self.user("Owner")
        for case in ("revoked", "disabled"):
            with self.subTest(case=case):
                self.run_sql("UPDATE prks.users SET disabled_at = NULL")
                session = self.signed_in()
                before = self.factor_state()
                if case == "revoked":
                    self.run_sql("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s", (session.session_id,))
                else:
                    self.run_sql("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (user_id,))
                passkey_id = self.passkey_ids(user_id)[0]
                for result in (
                    account_factors.begin_step_up(self.db, session, RP),
                    account_factors.begin_add_passkey(self.db, session, RP),
                    account_factors.rename_passkey(self.db, session, passkey_id, "New"),
                    account_factors.remove_passkey(self.db, session, passkey_id),
                    account_factors.new_recovery_codes(self.db, session, None),
                ):
                    self.assertIs(result.outcome, FactorOutcome.NOT_AUTHENTICATED)
                self.assertEqual(self.factor_state(), before)
                if case == "revoked":
                    self.assertIsNone(account_factors.factors(self.db, session))

    def test_a_session_presented_for_another_library_changes_nothing(self) -> None:
        user_id = self.user("Owner")
        session = self.signed_in()
        elsewhere = "LIB-" + "E" * 32
        self.run_sql("INSERT INTO prks.libraries (id, name) VALUES (%s, 'Elsewhere')", (elsewhere,))
        self.run_sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner')",
                     (elsewhere, user_id))
        wrong = dataclasses.replace(session, library_id=elsewhere)
        before = self.factor_state()
        passkey_id = self.passkey_ids(user_id)[0]
        for result in (
            account_factors.begin_step_up(self.db, wrong, RP),
            account_factors.begin_add_passkey(self.db, wrong, RP),
            account_factors.rename_passkey(self.db, wrong, passkey_id, "New"),
            account_factors.remove_passkey(self.db, wrong, passkey_id),
            account_factors.new_recovery_codes(self.db, wrong, None),
        ):
            self.assertIs(result.outcome, FactorOutcome.NOT_AUTHENTICATED)
        self.assertIsNone(account_factors.factors(self.db, wrong))
        self.assertEqual(self.factor_state(), before)
        begun_add = account_factors.begin_add_passkey(self.db, session, RP)
        assert begun_add.options is not None
        created = SoftwareAuthenticator(ORIGIN).create(begun_add.options)
        self.assertIs(account_factors.add_passkey(self.db, wrong, RP, created, "Elsewhere").outcome,
                      FactorOutcome.NOT_AUTHENTICATED)
        self.assertEqual(self.passkey_ids(user_id), [passkey_id])
        self.assertIs(account_factors.add_passkey(self.db, session, RP, created).outcome, FactorOutcome.CEREMONY_EXPIRED)
        self.expire_step_up(session)
        begun = account_factors.begin_step_up(self.db, session, RP)
        assert begun.options is not None
        answer = self.authenticator_for([e["id"] for e in begun.options["allowCredentials"]]).get(begun.options)
        self.assertIs(account_factors.step_up(self.db, wrong, RP, answer).outcome, FactorOutcome.NOT_AUTHENTICATED)
        self.assertEqual(self.run_sql("SELECT stepped_up_at < now() - interval '5 minutes' AS old FROM prks.sessions"
                                      " WHERE id = %s", (session.session_id,))[0]["old"], True)


class ChangeTests(AccountFactorsTestCase):
    def test_changes_that_need_a_step_up_are_refused_without_one(self) -> None:
        user_id = self.user("Owner")
        self.add_passkey(user_id)
        session = self.signed_in()
        self.expire_step_up(session)
        before = self.factor_state()
        passkey_id = self.passkey_ids(user_id)[0]
        for result in (
            account_factors.begin_add_passkey(self.db, session, RP),
            account_factors.remove_passkey(self.db, session, passkey_id),
            account_factors.new_recovery_codes(self.db, session, None),
        ):
            self.assertIs(result.outcome, FactorOutcome.STEP_UP_REQUIRED)
        self.assertEqual(self.factor_state(), before)
        with self.subTest(case="a registration begun while stepped up"):
            self.run_sql("UPDATE prks.sessions SET stepped_up_at = now() WHERE id = %s", (session.session_id,))
            begun = account_factors.begin_add_passkey(self.db, session, RP)
            assert begun.options is not None
            self.expire_step_up(session)
            answer = SoftwareAuthenticator(ORIGIN).create(begun.options)
            self.assertIs(account_factors.add_passkey(self.db, session, RP, answer).outcome,
                          FactorOutcome.STEP_UP_REQUIRED)
            self.assertEqual(self.factor_state(), before)
        with self.subTest(case="a rename needs none"):
            renamed = account_factors.rename_passkey(self.db, session, passkey_id, "  Laptop  ")
            self.assertIs(renamed.outcome, FactorOutcome.DONE)
            assert renamed.passkey is not None
            self.assertEqual(renamed.passkey.name, "Laptop")

    def test_another_passkey_signs_in_and_cannot_be_registered_twice(self) -> None:
        user_id = self.user("Owner")
        session = self.signed_in()
        begun = account_factors.begin_add_passkey(self.db, session, RP)
        assert begun.options is not None
        existing = {b64url(bytes(row["credential_id"])) for row in self.run_sql(
            "SELECT credential_id FROM prks.passkeys WHERE user_id = %s", (user_id,))}
        self.assertEqual({entry["id"] for entry in begun.options["excludeCredentials"]}, existing)
        self.assertEqual(begun.options["authenticatorSelection"]["userVerification"], "required")
        authenticator = SoftwareAuthenticator(ORIGIN)
        answer = authenticator.create(begun.options)
        added = account_factors.add_passkey(self.db, session, RP, answer, "Security key")
        self.assertIs(added.outcome, FactorOutcome.DONE)
        assert added.passkey is not None
        self.assertEqual(added.passkey.name, "Security key")
        with self.subTest(case="a replay"):
            self.assertIs(account_factors.add_passkey(self.db, session, RP, answer).outcome,
                          FactorOutcome.CEREMONY_EXPIRED)
        with self.subTest(case="the same credential in a new ceremony"):
            again = account_factors.begin_add_passkey(self.db, session, RP)
            assert again.options is not None
            self.assertIs(account_factors.add_passkey(self.db, session, RP, authenticator.create(again.options)).outcome,
                          FactorOutcome.PASSKEY_REFUSED)
        self.assertEqual(len(self.passkey_ids(user_id)), 2)
        # Only the new passkey answers this sign-in.
        self.authenticators = {b64url(authenticator.credential_id): authenticator}
        self.assertIs(self.login().outcome, LoginOutcome.SUCCEEDED)

    def test_a_refused_registration_adds_nothing(self) -> None:
        user_id = self.user("Owner")
        session = self.signed_in()
        cases: dict[str, Any] = {
            "another origin": {"origin": "https://evil.example"},
            "another challenge": {"challenge": b64url(b"x" * 32)},
            "no user verification": {"flags": 0x41},
        }
        for case, answer in cases.items():
            with self.subTest(case=case):
                self.assertIs(self.register(session, **answer).outcome, FactorOutcome.PASSKEY_REFUSED)
        with self.subTest(case="a name too long"):
            begun = account_factors.begin_add_passkey(self.db, session, RP)
            assert begun.options is not None
            answer = SoftwareAuthenticator(ORIGIN).create(begun.options)
            result = account_factors.add_passkey(self.db, session, RP, answer, "x" * 101)
            self.assertIs(result.outcome, FactorOutcome.INVALID_NAME)
            # The refusal answered the ceremony: the same credential cannot come back with a better name.
            self.assertIs(account_factors.add_passkey(self.db, session, RP, answer, "Key").outcome,
                          FactorOutcome.CEREMONY_EXPIRED)
        with self.subTest(case="no ceremony"):
            self.run_sql("DELETE FROM prks.session_ceremonies")
            answer = SoftwareAuthenticator(ORIGIN).create({"challenge": b64url(b"y" * 32), "rp": {"id": RP.rp_id},
                                                           "user": {"id": b64url(user_id.encode())}})
            self.assertIs(account_factors.add_passkey(self.db, session, RP, answer).outcome,
                          FactorOutcome.CEREMONY_EXPIRED)
        self.assertEqual(len(self.passkey_ids(user_id)), 1)

    def test_the_number_of_passkeys_is_bounded(self) -> None:
        user_id = self.user("Owner")
        session = self.signed_in()
        for _ in range(account_factors.MAX_PASSKEYS - 1):
            self.add_passkey(user_id)
        self.assertIs(account_factors.begin_add_passkey(self.db, session, RP).outcome,
                      FactorOutcome.TOO_MANY_PASSKEYS)

    def test_the_last_passkey_stays_and_a_removed_one_no_longer_signs_in(self) -> None:
        user_id = self.user("Owner")
        stranger = self.user("Stranger")
        session = self.signed_in()
        only = self.passkey_ids(user_id)[0]
        self.assertIs(account_factors.remove_passkey(self.db, session, only).outcome, FactorOutcome.LAST_PASSKEY)
        self.assertIs(account_factors.remove_passkey(self.db, session, self.passkey_ids(stranger)[0]).outcome,
                      FactorOutcome.NOT_FOUND)
        self.assertIs(account_factors.rename_passkey(self.db, session, self.passkey_ids(stranger)[0], "Mine").outcome,
                      FactorOutcome.NOT_FOUND)
        self.assertIs(self.register(session).outcome, FactorOutcome.DONE)
        removed_key = self.authenticator_for([b64url(bytes(row["credential_id"])) for row in self.run_sql(
            "SELECT credential_id FROM prks.passkeys WHERE id = %s", (only,))])
        self.assertIs(account_factors.remove_passkey(self.db, session, only).outcome, FactorOutcome.DONE)
        self.assertEqual(len(self.passkey_ids(user_id)), 1)
        self.authenticators = {b64url(removed_key.credential_id): removed_key}
        first = self.login_password()
        assert first.pending is not None
        answer = removed_key.get({"challenge": b64url(first.pending.challenge), "rpId": RP.rp_id})
        refused = login_module.finish(self.db, first.pending.token.reveal(), rp=RP, passkey_answer=answer)
        self.assertIs(refused.outcome, LoginOutcome.PASSKEY_REFUSED)

    def test_two_browsers_removing_both_passkeys_at_once_keep_one(self) -> None:
        user_id = self.user("Owner")
        self.add_passkey(user_id)
        first_browser, second_browser = self.signed_in(), self.signed_in()
        first_key, second_key = self.passkey_ids(user_id)
        holding, release = threading.Event(), threading.Event()
        stored = account_factors.stored_passkeys
        results: dict[str, Any] = {}

        def pausing(tx: Any, owner: str) -> Any:
            keys = stored(tx, owner)
            if threading.current_thread().name == "first":
                holding.set()
                release.wait(10)
            return keys

        def remove(name: str, session: ValidSession, passkey_id: uuid.UUID) -> None:
            try:
                results[name] = account_factors.remove_passkey(self.db, session, passkey_id).outcome
            except BaseException as exc:  # noqa: BLE001 - reported by the assertion below
                results[name] = exc

        with mock.patch.object(account_factors, "stored_passkeys", pausing):
            first = threading.Thread(target=remove, args=("first", first_browser, first_key), name="first")
            first.start()
            self.assertTrue(holding.wait(10))
            second = threading.Thread(target=remove, args=("second", second_browser, second_key), name="second")
            second.start()
            for _ in range(200):
                if self.run_sql("SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid "
                                "WHERE NOT l.granted AND a.datname = current_database()"):
                    break
                threading.Event().wait(0.05)
            else:
                self.fail("the second removal never waited for the first")
            release.set()
            first.join(10)
            second.join(10)
        self.assertEqual(results, {"first": FactorOutcome.DONE, "second": FactorOutcome.LAST_PASSKEY})
        self.assertEqual(self.passkey_ids(user_id), [second_key])

    def current_set(self, session: ValidSession) -> Optional[uuid.UUID]:
        listed = account_factors.factors(self.db, session)
        assert listed is not None
        return listed.recovery_codes_set

    def test_new_recovery_codes_replace_every_earlier_one(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        self.assertIsNone(self.current_set(session))
        first = account_factors.new_recovery_codes(self.db, session, None)
        first_set = self.current_set(session)
        self.assertEqual(first.recovery_codes_set, first_set)
        second = account_factors.new_recovery_codes(self.db, session, first_set)
        assert first.recovery_codes is not None and second.recovery_codes is not None
        self.assertEqual(len(second.recovery_codes), 10)
        self.assertFalse(set(first.recovery_codes) & set(second.recovery_codes))
        listed = account_factors.factors(self.db, session)
        assert listed is not None
        self.assertEqual(listed.recovery_codes_left, 10)
        self.assertNotIn(listed.recovery_codes_set, (None, first_set))
        for code, outcome in ((first.recovery_codes[0], LoginOutcome.RECOVERY_CODE_INVALID),
                              (second.recovery_codes[0], LoginOutcome.SUCCEEDED)):
            with self.subTest(code=outcome):
                self.run_sql("DELETE FROM prks.login_attempts")
                pending = self.login_password().pending
                assert pending is not None
                result = login_module.finish(self.db, pending.token.reveal(), recovery_code=code)
                self.assertIs(result.outcome, outcome)
        for code in (*first.recovery_codes, *second.recovery_codes):
            self.assertNotIn(code, self.logs.getvalue())
            self.assertNotIn(code.replace("-", ""), self.everything_stored())

    def test_a_repeated_replacement_keeps_the_set_it_made(self) -> None:
        self.user("Owner")
        session = self.signed_in()
        made = account_factors.new_recovery_codes(self.db, session, None)
        assert made.recovery_codes is not None
        made_set = self.current_set(session)
        state = self.factor_state()
        # The same request delivered again, and one that read the set before an earlier replacement.
        for replaces in (None, uuid.uuid4()):
            with self.subTest(replaces=replaces):
                again = account_factors.new_recovery_codes(self.db, session, replaces)
                self.assertEqual((again.outcome, again.recovery_codes), (FactorOutcome.RECOVERY_CODES_CHANGED, None))
                self.assertEqual((self.factor_state(), self.current_set(session)), (state, made_set))
        self.assertIn('"outcome":"refused","process":"unknown","reason":"recovery_codes_changed"', self.logs.getvalue())
        self.run_sql("DELETE FROM prks.login_attempts")
        pending = self.login_password().pending
        assert pending is not None
        self.assertIs(login_module.finish(self.db, pending.token.reveal(), recovery_code=made.recovery_codes[0]).outcome,
                      LoginOutcome.SUCCEEDED)

    def test_a_name_must_be_printable_and_short(self) -> None:
        user_id = self.user("Owner")
        session = self.signed_in()
        passkey_id = self.passkey_ids(user_id)[0]
        for name in ("", "   ", "x" * 101, "tab\there", None, 5):
            with self.subTest(name=name):
                self.assertIs(account_factors.rename_passkey(self.db, session, passkey_id, name).outcome,
                              FactorOutcome.INVALID_NAME)
        self.assertEqual(self.run_sql("SELECT name FROM prks.passkeys WHERE id = %s", (passkey_id,))[0]["name"],
                         "Test")
        with self.subTest(case="a refused name starts no registration"):
            for name in ("x" * 101, "tab\there", "line\nbreak", "no\u00a0break", 5):
                self.assertIs(account_factors.begin_add_passkey(self.db, session, RP, name).outcome,
                              FactorOutcome.INVALID_NAME)
            self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.session_ceremonies")[0]["n"], 0)
            self.assertIs(account_factors.begin_add_passkey(self.db, session, RP, "  Phone ").outcome,
                          FactorOutcome.DONE)
