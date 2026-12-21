"""Passkeys at sign-in, recovery codes and the first passkey of a code spend (#1782)."""

from __future__ import annotations

import base64
import json
import threading
from typing import Any, Callable
from unittest import mock

from backend.domain.identity import account_notices, login as login_module, members, setup_codes
from backend.domain.identity.login import LoginOutcome
from backend.domain.identity.login_limiter import account_key
from backend.domain.identity.setup_codes import OptionsOutcome, SetOutcome
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import ORIGIN, RP, IdentityTestCase
from tests.software_authenticator import UP, SoftwareAuthenticator, b64url

NEW_PASSWORD = "a brand new long passphrase"


class SignInTests(IdentityTestCase):
    def login_password(self, *args: Any, **kwargs: Any) -> Any:
        # Every refused second step was a counted password attempt; these tests make more than a limit allows.
        self.run_sql("DELETE FROM prks.login_attempts")
        return super().login_password(*args, **kwargs)

    def rows(self, table: str) -> int:
        return self.run_sql(f"SELECT count(*) AS n FROM prks.{table}")[0]["n"]  # noqa: S608 - fixed names

    def test_a_right_password_signs_nothing_in_until_a_passkey_answers(self) -> None:
        self.user("Owner")
        first = self.login_password()
        self.assertIs(first.outcome, LoginOutcome.PASSKEY_REQUIRED)
        self.assertEqual((first.public_reason, first.http_status), ("passkey_required", 200))
        self.assertIsNone(first.session)
        self.assertIsNone(first.device_token)
        self.assertEqual((self.rows("sessions"), self.rows("login_device_tokens"), self.rows("pending_sign_ins")),
                         (0, 0, 1))
        # The attempt stays counted until the second step.
        self.assertEqual(self.attempts()[account_key("owner")], 1)
        done = self.finish_with_passkey(first)
        self.assertIs(done.outcome, LoginOutcome.SUCCEEDED)
        self.assertEqual((self.rows("sessions"), self.rows("login_device_tokens"), self.rows("pending_sign_ins")),
                         (1, 1, 0))
        self.assertNotIn(account_key("owner"), self.attempts())

    def test_an_account_without_a_passkey_cannot_sign_in(self) -> None:
        self.user("Owner", passkey=False)
        result = self.login_password()
        self.assertIs(result.outcome, LoginOutcome.PASSKEY_MISSING)
        self.assertEqual((result.public_reason, result.http_status), ("passkey_setup_required", 403))
        self.assertEqual(self.rows("pending_sign_ins"), 0)
        self.assertEqual(self.attempts()[account_key("owner")], 1)

    def test_answers_that_prove_no_passkey_end_the_sign_in(self) -> None:
        user_id = self.user("Owner")
        other = self.user("Other")
        stranger = SoftwareAuthenticator(ORIGIN)
        cases: dict[str, Any] = {
            "another origin": {"origin": "https://evil.example"},
            "another challenge": {"challenge": b64url(b"x" * 32)},
            "no user verification": {"flags": UP},
            "a cross-origin frame": {"client_extra": {"crossOrigin": True, "topOrigin": "https://evil.example"}},
            "another account's handle": {"user_handle": other.encode("ascii")},
        }
        for case, answer in cases.items():
            with self.subTest(case=case):
                first = self.login_password()
                refused = self.finish_with_passkey(first, **answer)
                self.assertIs(refused.outcome, LoginOutcome.PASSKEY_REFUSED)
                self.assertEqual((refused.public_reason, refused.http_status), ("passkey_refused", 401))
                self.assertEqual((self.rows("sessions"), self.rows("pending_sign_ins")), (0, 0))
        with self.subTest(case="a passkey the account does not have"):
            first = self.login_password()
            assert first.pending is not None
            answer = stranger.get({"challenge": b64url(first.pending.challenge), "rpId": RP.rp_id})
            refused = login_module.finish(self.db, first.pending.token.reveal(), rp=RP, passkey_answer=answer)
            self.assertIs(refused.outcome, LoginOutcome.PASSKEY_REFUSED)
        with self.subTest(case="a signature for another relying party"):
            first = self.login_password()
            assert first.pending is not None
            answer = self.authenticator_for(first.pending.credential_ids).get(
                {"challenge": b64url(first.pending.challenge), "rpId": "evil.example"})
            refused = login_module.finish(self.db, first.pending.token.reveal(), rp=RP, passkey_answer=answer)
            self.assertIs(refused.outcome, LoginOutcome.PASSKEY_REFUSED)
        self.assertEqual(self.rows("sessions"), 0)
        self.assertEqual(self.run_sql("SELECT sign_count FROM prks.passkeys WHERE user_id = %s", (user_id,)),
                         [{"sign_count": 0}])

    def test_a_signature_counter_that_does_not_grow_is_refused(self) -> None:
        self.user("Owner")
        self.assertIs(self.login().outcome, LoginOutcome.SUCCEEDED)
        stalled = self.finish_with_passkey(self.login_password(), counter_step=0)
        self.assertIs(stalled.outcome, LoginOutcome.PASSKEY_REFUSED)
        self.assertIs(self.login().outcome, LoginOutcome.SUCCEEDED)
        self.assertEqual(self.run_sql("SELECT sign_count FROM prks.passkeys"), [{"sign_count": 2}])

    def test_a_waiting_sign_in_takes_one_answer(self) -> None:
        self.user("Owner")
        first = self.login_password()
        assert first.pending is not None
        options = {"challenge": b64url(first.pending.challenge), "rpId": RP.rp_id}
        answer = self.authenticator_for(first.pending.credential_ids).get(options)
        token = first.pending.token.reveal()
        self.assertIs(login_module.finish(self.db, token, rp=RP, passkey_answer=answer).outcome,
                      LoginOutcome.SUCCEEDED)
        replay = login_module.finish(self.db, token, rp=RP, passkey_answer=answer)
        self.assertEqual((replay.outcome, replay.public_reason), (LoginOutcome.SIGN_IN_EXPIRED, "sign_in_expired"))
        for cookie in (None, "", "x" * 43 + "!", "A" * 43):
            with self.subTest(cookie=cookie):
                self.assertIs(login_module.finish(self.db, cookie, rp=RP, passkey_answer=answer).outcome,
                              LoginOutcome.SIGN_IN_EXPIRED)
        self.assertEqual(self.rows("sessions"), 1)

    def race(self, *calls: Callable[[Any], Any]) -> list[Any]:
        """Run ``calls`` at once, each on its own connection, and return their results."""
        db = self.open_db(pool_max=len(calls) + 1)
        start = threading.Barrier(len(calls), timeout=30)
        results: list[Any] = []
        errors: list[BaseException] = []

        def run(call: Callable[[Any], Any]) -> None:
            try:
                start.wait()
                results.append(call(db))
            except BaseException as exc:  # noqa: BLE001 - reported below
                errors.append(exc)

        threads = [threading.Thread(target=run, args=(call,)) for call in calls]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        self.assertEqual(errors, [])
        return results

    def test_one_waiting_sign_in_answered_twice_at_once_signs_in_once(self) -> None:
        self.user("Owner")
        first = self.login_password()
        assert first.pending is not None
        options = {"challenge": b64url(first.pending.challenge), "rpId": RP.rp_id}
        answer = self.authenticator_for(first.pending.credential_ids).get(options)
        token = first.pending.token.reveal()
        both = self.race(*[lambda db: login_module.finish(db, token, rp=RP, passkey_answer=answer)] * 2)
        self.assertEqual(sorted(r.outcome.value for r in both), ["sign_in_expired", "succeeded"])
        self.assertEqual((self.rows("sessions"), self.rows("pending_sign_ins")), (1, 0))

    def test_one_recovery_code_sent_by_two_sign_ins_at_once_signs_in_once(self) -> None:
        user_id = self.user("Owner")
        code = self.db.command(lambda tx: login_module.recovery_codes.replace(tx, user_id))[0]
        tokens = []
        for _ in range(2):
            first = self.login_password()
            assert first.pending is not None
            tokens.append(first.pending.token.reveal())
        both = self.race(*[
            lambda db, token=token: login_module.finish(db, token, recovery_code=code) for token in tokens
        ])
        self.assertEqual(sorted(r.outcome.value for r in both), ["recovery_code_invalid", "succeeded"])
        self.assertEqual((self.rows("sessions"), self.rows("recovery_codes")), (1, 9))

    def test_a_waiting_sign_in_expires(self) -> None:
        self.user("Owner")
        first = self.login_password()
        self.run_sql("UPDATE prks.pending_sign_ins SET created_at = now() - interval '10 minutes',"
                     " expires_at = now() - interval '1 second'")
        self.assertIs(self.finish_with_passkey(first).outcome, LoginOutcome.SIGN_IN_EXPIRED)
        self.assertEqual((self.rows("sessions"), self.rows("pending_sign_ins")), (0, 0))

    def test_a_password_change_or_a_disable_between_the_steps_refuses_the_sign_in(self) -> None:
        changes = {
            "password": "UPDATE prks.users SET password_hash = 'changed' WHERE id = %s",
            "disabled": "UPDATE prks.users SET disabled_at = now() WHERE id = %s",
        }
        for case, statement in changes.items():
            with self.subTest(case=case):
                user_id = self.user(case)
                first = self.login_password(case)
                self.run_sql(statement, (user_id,))
                refused = self.finish_with_passkey(first)
                self.assertEqual((refused.outcome, refused.public_reason),
                                 (LoginOutcome.INVALID_CREDENTIALS, "invalid_credentials"))
                self.assertEqual(self.rows("sessions"), 0)

    def test_a_consumed_device_undoes_the_counter_and_the_recovery_code(self) -> None:
        user_id = self.user("Owner")
        device = self.login().device_token
        assert device is not None
        codes = self.db.command(lambda tx: login_module.recovery_codes.replace(tx, user_id))
        with mock.patch.object(login_module, "issue_device_token", return_value=None):
            by_passkey = self.finish_with_passkey(self.login_password(device_cookie=device.reveal()))
            first = self.login_password(device_cookie=device.reveal())
            assert first.pending is not None
            by_code = login_module.finish(self.db, first.pending.token.reveal(), recovery_code=codes[0])
        self.assertIs(by_passkey.outcome, LoginOutcome.DEVICE_REPLACED)
        self.assertIs(by_code.outcome, LoginOutcome.DEVICE_REPLACED)
        self.assertEqual(self.run_sql("SELECT sign_count FROM prks.passkeys"), [{"sign_count": 1}])
        self.assertEqual(self.rows("recovery_codes"), 10)
        self.assertEqual(self.rows("sessions"), 1)

    def test_a_recovery_code_signs_in_once(self) -> None:
        user_id = self.user("Owner")
        codes = self.db.command(lambda tx: login_module.recovery_codes.replace(tx, user_id))
        self.assertEqual(len(set(codes)), 10)
        for code in codes:
            self.assertRegex(code, r"^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$")
        stored = "\n".join(r["h"] for r in self.run_sql("SELECT encode(code_sha256, 'hex') AS h FROM prks.recovery_codes"))
        self.assertNotIn(codes[0].replace("-", ""), stored)

        def finish(text: Any) -> Any:
            first = self.login_password()
            assert first.pending is not None
            return login_module.finish(self.db, first.pending.token.reveal(), recovery_code=text)

        with self.assertLogs("prks.security", level="INFO") as logs:
            used = finish(" " + codes[0].lower().replace("-", " ") + " ")
        self.assertEqual((used.outcome, used.recovery_codes_left), (LoginOutcome.SUCCEEDED, 9))
        event = json.loads(logs.records[-1].getMessage())
        self.assertEqual((event["event"], event["outcome"], event["reason"]), ("auth.sign_in", "success",
                                                                              "recovery_code"))
        self.assertNotIn(codes[0], "\n".join(r.getMessage() for r in logs.records))
        for text in (codes[0], "", "0" * 24, "x" * 200, codes[1] + "0"):
            with self.subTest(text=text):
                refused = finish(text)
                self.assertEqual((refused.outcome, refused.public_reason),
                                 (LoginOutcome.RECOVERY_CODE_INVALID, "recovery_code_invalid"))
        other = self.user("Other")
        other_codes = self.db.command(lambda tx: login_module.recovery_codes.replace(tx, other))
        self.assertIs(finish(other_codes[0]).outcome, LoginOutcome.RECOVERY_CODE_INVALID)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.recovery_codes WHERE user_id = %s",
                                      (user_id,)), [{"n": 9}])


class FirstPasskeyTests(IdentityTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.owner = self.user("Owner")
        self.lib = self.run_sql("SELECT library_id FROM prks.library_memberships")[0]["library_id"]
        self.member = self.user("Alice", password=None, passkey=False, library=self.lib, role="editor")
        self.code = self.db.command(lambda tx: setup_codes.issue(tx.execute, self.member)).code.reveal()

    def options(self) -> dict[str, Any]:
        result = setup_codes.passkey_options(self.db, self.code, NEW_PASSWORD, RP)
        self.assertIs(result.outcome, OptionsOutcome.OPTIONS)
        assert result.options is not None
        return result.options

    def challenge(self) -> Any:
        return self.run_sql("SELECT passkey_challenge FROM prks.account_setup_codes")[0]["passkey_challenge"]

    def test_a_privilege_refusal_a_code_step_answers_itself_is_one_control_refusal(self) -> None:
        import psycopg

        from backend.db.errors import DatabaseUnavailableError, map_database_error
        from backend.runtime import security_events
        from backend.runtime.security_events import Event

        cause = psycopg.errors.InsufficientPrivilege()
        refused = map_database_error(cause)
        refused.__cause__ = cause
        steps: dict[str, Callable[[], object]] = {
            "holder": lambda: setup_codes.passkey_options(self.db, self.code, NEW_PASSWORD, RP),
            "options": lambda: setup_codes.passkey_options(self.db, self.code, NEW_PASSWORD, RP),
            "spend holder": lambda: setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP),
            "spend": lambda: setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP),
            "first owner code": lambda: setup_codes.issue_for_new_owner(self.db, self.member),
        }
        for step, call in steps.items():
            for failure, control in ((refused, 1), (DatabaseUnavailableError(sqlstate="57P01"), 0)):
                with self.subTest(step=step, control=control):
                    if "holder" in step:
                        failing = mock.patch.object(setup_codes, "_holder", side_effect=failure)
                    else:
                        failing = mock.patch.object(self.db, "command", side_effect=failure)
                    with failing, mock.patch.object(security_events, "record") as record:
                        try:
                            call()
                        except type(failure):
                            self.assertEqual(step, "first owner code")
                    controls = [c for c in record.call_args_list if c.args[0] is Event.CONTROL_REFUSED]
                    self.assertEqual(len(controls), control, record.call_args_list)
                    if control:
                        self.assertEqual(controls[0].kwargs["reason"], "database_privilege")

    def test_the_options_ask_for_user_verification_for_this_account(self) -> None:
        options = self.options()
        self.assertEqual((options["rp"]["id"], options["user"]["name"], options["user"]["id"]),
                         ("prks.test", "Alice", b64url(self.member.encode("ascii"))))
        self.assertEqual(options["authenticatorSelection"]["userVerification"], "required")
        self.assertEqual([p["alg"] for p in options["pubKeyCredParams"]], [-7, -8, -257])
        self.assertEqual(options["attestation"], "none")
        self.assertEqual(bytes(self.challenge()), base64.urlsafe_b64decode(options["challenge"] + "="))
        self.assertIs(setup_codes.passkey_options(self.db, "A" * 43, NEW_PASSWORD, RP).outcome, OptionsOutcome.CODE_INVALID)
        self.assertIs(setup_codes.passkey_options(self.db, None, NEW_PASSWORD, RP).outcome, OptionsOutcome.CODE_INVALID)

    def test_a_refused_password_gets_no_options_and_stores_no_challenge(self) -> None:
        cases = {
            None: "password_empty",
            "short": "password_too_short",
            "Alice Alice Alice 2024": "password_context",
            "passwordpassword": "password_common",
        }
        for password, reason in cases.items():
            with self.subTest(reason=reason):
                with self.assertLogs("prks.security", level="INFO") as logs:
                    result = setup_codes.passkey_options(self.db, self.code, password, RP)
                self.assertEqual((result.outcome, result.refusal, result.options),
                                 (OptionsOutcome.PASSWORD_REFUSED, reason, None))
                self.assertIsNone(self.challenge())
                event, = [json.loads(r.getMessage()) for r in logs.records]
                self.assertEqual((event["event"], event["outcome"], event["reason"], event["actor"]),
                                 ("auth.password_setup", "refused", reason, self.member))
                if password and password not in reason:
                    self.assertNotIn(password, logs.output[0])
        # A wrong code is refused before the password is read.
        self.assertIs(setup_codes.passkey_options(self.db, "A" * 43, "short", RP).outcome,
                      OptionsOutcome.CODE_INVALID)
        self.assertIs(self.spend_code(self.code, NEW_PASSWORD).outcome, SetOutcome.SET)

    def test_a_new_code_drops_the_challenge_of_the_one_it_replaces(self) -> None:
        old_options = self.options()
        self.assertIsNotNone(self.challenge())
        self.code = self.db.command(lambda tx: setup_codes.issue(tx.execute, self.member)).code.reveal()
        self.assertIsNone(self.challenge())
        answer = SoftwareAuthenticator(ORIGIN).create(old_options)
        refused = setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP, passkey=answer)
        self.assertIs(refused.outcome, SetOutcome.PASSKEY_REFUSED)
        self.assertIs(self.spend_code(self.code, NEW_PASSWORD).outcome, SetOutcome.SET)

    def test_a_spend_without_a_passkey_changes_nothing_and_keeps_the_code(self) -> None:
        refused = setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP)
        self.assertEqual((refused.outcome, refused.http_status), (SetOutcome.PASSKEY_REQUIRED, 400))
        self.assertEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (self.member,)),
                         [{"password_hash": None}])
        self.assertIs(self.spend_code(self.code, NEW_PASSWORD).outcome, SetOutcome.SET)

    def test_a_refused_registration_clears_the_challenge_and_keeps_the_code(self) -> None:
        cases: dict[str, Any] = {
            "another origin": {"origin": "https://evil.example"},
            "another challenge": {"challenge": b64url(b"y" * 32)},
            "no user verification": {"flags": UP | 0x40},
        }
        for case, answer in cases.items():
            with self.subTest(case=case):
                options = self.options()
                bad = SoftwareAuthenticator(ORIGIN).create(options, **answer)
                refused = setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP, passkey=bad)
                self.assertIs(refused.outcome, SetOutcome.PASSKEY_REFUSED)
                self.assertIsNone(self.challenge())
        with self.subTest(case="an answer after the challenge was cleared"):
            good = SoftwareAuthenticator(ORIGIN).create(self.options())
            self.run_sql("UPDATE prks.account_setup_codes SET passkey_challenge = NULL")
            refused = setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP, passkey=good)
            self.assertIs(refused.outcome, SetOutcome.PASSKEY_REFUSED)
        with self.subTest(case="a credential another account registered"):
            taken = next(iter(self.authenticators.values()))
            copy = SoftwareAuthenticator(ORIGIN, credential_id=taken.credential_id)
            refused = setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP,
                                               passkey=copy.create(self.options()))
            self.assertIs(refused.outcome, SetOutcome.PASSKEY_REFUSED)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.passkeys WHERE user_id = %s", (self.member,)),
                         [{"n": 0}])
        self.assertIs(self.spend_code(self.code, NEW_PASSWORD).outcome, SetOutcome.SET)

    def test_the_spend_stores_the_passkey_and_shows_recovery_codes_once(self) -> None:
        authenticator = SoftwareAuthenticator(ORIGIN)
        answer = authenticator.create(self.options())
        with self.assertLogs("prks.security", level="INFO") as logs:
            done = setup_codes.set_password(self.db, self.code, NEW_PASSWORD, rp=RP, passkey=answer,
                                            passkey_name="  Work   laptop ")
        self.assertIs(done.outcome, SetOutcome.SET)
        assert done.recovery_codes is not None
        self.assertEqual(len(done.recovery_codes), 10)
        self.assertNotIn("recovery_codes=('", repr(done))
        event = json.loads(logs.records[-1].getMessage())
        self.assertEqual((event["event"], event["reason"]), ("auth.password_setup", "passkey_added"))
        stored = self.run_sql("SELECT credential_id, name, sign_count FROM prks.passkeys WHERE user_id = %s",
                              (self.member,))
        self.assertEqual([(bytes(r["credential_id"]), r["name"]) for r in stored],
                         [(authenticator.credential_id, "Work laptop")])
        self.authenticators[b64url(authenticator.credential_id)] = authenticator
        self.assertIs(self.login("Alice", NEW_PASSWORD).outcome, LoginOutcome.SUCCEEDED)

    def test_a_reset_code_keeps_the_passkeys(self) -> None:
        self.assertIs(self.spend_code(self.code, NEW_PASSWORD).outcome, SetOutcome.SET)
        reset = self.db.command(lambda tx: setup_codes.issue(tx.execute, self.member)).code.reveal()
        self.assertIs(setup_codes.passkey_options(self.db, reset, NEW_PASSWORD + " two", RP).outcome, OptionsOutcome.NOT_NEEDED)
        stranger = SoftwareAuthenticator(ORIGIN)
        done = setup_codes.set_password(self.db, reset, NEW_PASSWORD + " two", rp=RP,
                                        passkey=stranger.create({"rp": {"id": "prks.test"}, "user": {"id": "AA"},
                                                                 "challenge": b64url(b"z" * 32)}))
        self.assertEqual((done.outcome, done.recovery_codes), (SetOutcome.SET, None))
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.passkeys WHERE user_id = %s", (self.member,)),
                         [{"n": 1}])

    def test_the_operator_resets_passkeys_and_the_holder_registers_a_new_one(self) -> None:
        self.assertIs(self.spend_code(self.code, NEW_PASSWORD).outcome, SetOutcome.SET)
        self.db.command(lambda tx: login_module.recovery_codes.replace(tx, self.member))
        self.assertIs(self.login("Alice", NEW_PASSWORD).outcome, LoginOutcome.SUCCEEDED)
        self.login_password("Alice", NEW_PASSWORD)
        before = self.run_sql("SELECT count(*) AS n FROM prks.passkeys WHERE user_id <> %s", (self.member,))
        issued = members.operator_reset_passkeys(self.db, "alice")
        for table in ("passkeys", "recovery_codes", "pending_sign_ins", "login_device_tokens"):
            with self.subTest(table=table):
                self.assertEqual(self.run_sql(f"SELECT count(*) AS n FROM prks.{table} WHERE user_id = %s",  # noqa: S608
                                              (self.member,)), [{"n": 0}])
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE user_id = %s"
                                      " AND revoked_at IS NULL", (self.member,)), [{"n": 0}])
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.passkeys WHERE user_id <> %s", (self.member,)),
                         before)
        self.assertIs(self.login_password("Alice", NEW_PASSWORD).outcome, LoginOutcome.PASSKEY_MISSING)
        code = issued.code.reveal()
        self.assertIs(setup_codes.set_password(self.db, code, NEW_PASSWORD, rp=RP).outcome,
                      SetOutcome.PASSKEY_REQUIRED)
        self.assertIs(self.spend_code(code, NEW_PASSWORD).outcome, SetOutcome.SET)
        self.assertIs(self.login("Alice", NEW_PASSWORD).outcome, LoginOutcome.SUCCEEDED)
        self.assertEqual(
            {notice.kind.value: notice.count for notice in self.db.query(
                lambda tx: account_notices.read(tx, self.member))},
            {"sign_in_failed": 1, "passkeys_reset": 1},
        )


class PasskeyHttpTests(HttpAuthTestCase):
    def test_the_password_answer_sets_only_the_waiting_sign_in_cookie(self) -> None:
        self.serve()
        first = self.sign_in_password()
        self.assertEqual((first.status, first.body["signed_in"]), (200, False))
        options = first.body["passkey"]
        self.assertEqual((options["rpId"], options["userVerification"]), ("127.0.0.1", "required"))
        self.assertEqual(sorted(first.cookies), ["prks_sign_in"])
        cookie = first.cookies["prks_sign_in"]
        self.assertEqual((cookie["max-age"], cookie["samesite"], cookie["path"]), ("300", "Strict", "/"))
        self.assertIn("httponly", cookie)
        self.assertEqual(first.header("Cache-Control"), ["no-store"])
        done = self.answer_passkey(first)
        self.assertEqual(done.status, 200, done.raw)
        self.assertEqual(done.cookies["prks_sign_in"]["value"], "")
        self.assertIn("prks_session", done.cookies)

    def test_second_step_refusals(self) -> None:
        self.serve()
        no_cookie = self.call("POST", "/api/login/passkey", body={"credential": {}})
        self.assertEqual((no_cookie.status, no_cookie.body), (401, {"error": "sign_in_expired"}))
        first = self.sign_in_password()
        elsewhere = self.answer_passkey(first, answer={"origin": "http://localhost:1"})
        self.assertEqual((elsewhere.status, elsewhere.body), (401, {"error": "passkey_refused"}))
        again = self.answer_passkey(first)
        self.assertEqual((again.status, again.body), (401, {"error": "sign_in_expired"}))
        malformed = self.call("POST", "/api/login/recovery", body={"code": 5}, cookies=self.sign_in_cookie(
            self.sign_in_password()))
        self.assertEqual((malformed.status, malformed.body), (400, {"error": "invalid_request"}))
        self.assertEqual(malformed.cookies["prks_sign_in"]["value"], "")
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions"), [{"n": 0}])

    def test_a_recovery_code_signs_in_over_http(self) -> None:
        self.serve()
        codes = self.db.command(lambda tx: login_module.recovery_codes.replace(tx, self.owner))
        first = self.sign_in_password()
        done = self.call("POST", "/api/login/recovery", body={"code": codes[3]}, cookies=self.sign_in_cookie(first))
        self.assertEqual((done.status, done.body["recovery_codes_left"]), (200, 9), done.raw)
        self.assertIn("prks_session", done.cookies)

    def test_a_failure_while_answering_keeps_the_recovery_code(self) -> None:
        self.serve()
        codes = self.db.command(lambda tx: login_module.recovery_codes.replace(tx, self.owner))
        first = self.sign_in_password()
        with mock.patch.object(login_module, "_VIEW_SQL", "SELECT 1 / 0"):
            failed = self.call("POST", "/api/login/recovery", body={"code": codes[0]},
                               cookies=self.sign_in_cookie(first))
        self.assertEqual((failed.status, failed.body), (503, {"error": "unavailable"}), failed.raw)
        self.assertNotIn("prks_session", failed.cookies)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions"), [{"n": 0}])
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.recovery_codes"), [{"n": 10}])
        # The waiting sign-in stays used up; a fresh password step spends the same code.
        again = self.call("POST", "/api/login/recovery", body={"code": codes[0]}, cookies=self.sign_in_cookie(first))
        self.assertEqual((again.status, again.body), (401, {"error": "sign_in_expired"}))
        done = self.call("POST", "/api/login/recovery", body={"code": codes[0]},
                         cookies=self.sign_in_cookie(self.sign_in_password()))
        self.assertEqual((done.status, done.body["recovery_codes_left"]), (200, 9), done.raw)
        self.assertIn("prks_session", done.cookies)

    def test_a_second_sign_in_ends_the_browsers_earlier_session(self) -> None:
        self.serve()
        first = self.answer_passkey(self.sign_in_password())
        earlier = first.cookies["prks_session"]["value"]
        second = self.answer_passkey(self.sign_in_password(), cookies={"prks_session": earlier})
        self.assertEqual(second.status, 200, second.raw)
        self.assertEqual(self.call("GET", "/api/session", cookies={"prks_session": earlier}).status, 401)
        self.assertEqual(self.call("GET", "/api/session", cookies={
            "prks_session": second.cookies["prks_session"]["value"]}).status, 200)

    def test_an_account_without_a_passkey_is_told_to_set_one_up(self) -> None:
        self.serve()
        self.user("Alice", library=self.lib, role="editor", passkey=False)
        res = self.sign_in_password("Alice")
        self.assertEqual((res.status, res.body, res.cookies), (403, {"error": "passkey_setup_required"}, {}))
        wrong = self.sign_in_password("Alice", "not the passphrase at all")
        self.assertEqual((wrong.status, wrong.body), (401, {"error": "invalid_credentials"}))

    def test_the_setup_passkey_options_need_a_live_code(self) -> None:
        self.serve()
        member = self.user("Alice", password=None, library=self.lib, role="editor", passkey=False)
        code = self.db.command(lambda tx: setup_codes.issue(tx.execute, member)).code.reveal()
        res = self.call("POST", "/api/account/setup/passkey", body={"code": code, "new_password": NEW_PASSWORD})
        self.assertEqual((res.status, res.body["passkey"]["rp"]["id"]), (200, "127.0.0.1"))
        refused = self.call("POST", "/api/account/setup/passkey", body={"code": "A" * 43, "new_password": NEW_PASSWORD})
        self.assertEqual((refused.status, refused.body), (403, {"error": "setup_code_invalid"}))
        stored = "SELECT passkey_challenge FROM prks.account_setup_codes WHERE user_id = %s"
        challenge = self.run_sql(stored, (member,))
        weak = self.call("POST", "/api/account/setup/passkey", body={"code": code, "new_password": "short"})
        self.assertEqual((weak.status, weak.body), (400, {"error": "password_refused", "reason": "password_too_short"}))
        self.assertEqual(self.run_sql(stored, (member,)), challenge)
        spent = self.spend(code, NEW_PASSWORD)
        self.assertEqual((spent.status, len(spent.body["recovery_codes"])), (200, 10))
        self.assertEqual(self.sign_in("Alice", NEW_PASSWORD).status, 200)
        self.assertEqual(self.call("POST", "/api/account/setup/passkey", body={"code": code, "new_password": NEW_PASSWORD}).status, 403)

