"""Accounts and Library membership commands (#1791; ``backend/domain/identity/members.py``)."""

from __future__ import annotations

import threading
import uuid
from typing import Any
from unittest import mock

from backend.db.errors import DatabaseError, DatabaseUnavailableError
from backend.domain.identity import credentials, members, sessions, setup_codes
from backend.domain.identity import login as login_module
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import library_command
from backend.domain.identity.login_limiter import ClientAddress
from backend.domain.identity.members import MemberRefused
from backend.domain.identity.request_context import RequestContext
from backend.domain.request_outcomes import RequestKey
from tests.pg.identity_fixtures import PASSWORD, CountingHasher
from tests.pg.scope_fixtures import Paused, ScopeTestCase, bump

NEW_PASSWORD = "a long unremarkable sentence of words"
OTHER_CLIENT = ClientAddress.resolve("198.51.100.7")


def _key() -> RequestKey:
    return RequestKey(str(uuid.uuid4()), "POST /api/members", "0" * 64)


class MembersTestCase(ScopeTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.owner_id = self.member("Owner", "owner")
        self.owner_ctx = self.ctx(self.owner_id)

    def refused(self, code: str, fn: Any) -> None:
        with self.assertRaises(MemberRefused) as caught:
            fn()
        self.assertEqual(caught.exception.code, code)

    def role(self, user_id: str, library_id: str | None = None) -> str | None:
        rows = self.run_sql("SELECT role FROM prks.library_memberships WHERE user_id = %s AND library_id = %s",
                            (user_id, library_id or self.lib_a))
        return rows[0]["role"] if rows else None

    def live(self, user_id: str, library_id: str | None = None) -> int:
        return int(self.run_sql(
            "SELECT count(*) AS n FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL "
            "AND (%s::text IS NULL OR library_id = %s)", (user_id, library_id, library_id))[0]["n"])

    def devices(self, user_id: str) -> int:
        self.run_sql("INSERT INTO prks.login_device_tokens (token_sha256, user_id) VALUES (%s, %s)",
                     (uuid.uuid4().bytes * 2, user_id))
        return 1

    def device_count(self, user_id: str) -> int:
        return int(self.run_sql("SELECT count(*) AS n FROM prks.login_device_tokens WHERE user_id = %s",
                                (user_id,))[0]["n"])

    def lock_waiters(self) -> bool:
        return bool(self.run_sql(
            "SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid "
            "WHERE NOT l.granted AND a.datname = current_database()"))

    def state(self) -> list[dict[str, Any]]:
        return self.run_sql(
            "SELECT 'm' AS t, library_id || user_id || role AS v FROM prks.library_memberships "
            "UNION ALL SELECT 'u', id || coalesce(disabled_at::text, '') || coalesce(password_hash, '') FROM prks.users "
            "UNION ALL SELECT 's', id::text || coalesce(revoked_at::text, '') FROM prks.sessions "
            "UNION ALL SELECT 'd', encode(token_sha256, 'hex') FROM prks.login_device_tokens "
            "UNION ALL SELECT 'c', user_id || encode(token_sha256, 'hex') FROM prks.account_setup_codes "
            "ORDER BY 1, 2")


class CreateAccountTests(MembersTestCase):
    def test_the_account_has_no_password_and_only_the_code_holder_sets_it(self) -> None:
        created = members.create_account(self.db, self.owner_ctx, {"login": "Alice", "role": "editor"}, _key())
        assert created.code is not None
        member = created.answer["member"]
        self.assertEqual((member["role"], member["setup_pending"], member["display_name"]), ("editor", True, "Alice"))
        self.assertNotIn(created.code.code.reveal(), str(self.state()))
        self.assertEqual(self.login("Alice", PASSWORD).outcome.value, "invalid_credentials")
        result = setup_codes.set_password(self.db, created.code.code.reveal(), NEW_PASSWORD, hasher=self.hasher)
        self.assertEqual(result.outcome, setup_codes.SetOutcome.SET)
        self.assertEqual(self.login("Alice", NEW_PASSWORD).outcome.value, "succeeded")
        again = setup_codes.set_password(self.db, created.code.code.reveal(), NEW_PASSWORD + " x", hasher=self.hasher)
        self.assertEqual(again.outcome, setup_codes.SetOutcome.CODE_INVALID)

    def test_a_replayed_request_answers_without_the_code(self) -> None:
        key = _key()
        first = members.create_account(self.db, self.owner_ctx, {"login": "Alice", "role": "reader"}, key)
        replay_key = RequestKey(key.key, key.route, key.request_sha256)
        second = members.create_account(self.db, self.owner_ctx, {"login": "Alice", "role": "reader"}, replay_key)
        self.assertTrue(replay_key.replayed)
        self.assertIsNone(second.code)
        self.assertEqual(second.answer, first.answer)
        recorded = self.run_sql("SELECT response::text AS r FROM prks.request_outcomes")
        assert first.code is not None
        self.assertNotIn(first.code.code.reveal(), str(recorded))

    def test_a_taken_login_and_bad_fields_change_nothing(self) -> None:
        before = self.state()
        for data, code in (({"login": "owner", "role": "editor"}, "login_taken"),
                           ({"login": "Bob", "role": "admin"}, "invalid_request"),
                           ({"login": "", "role": "editor"}, "invalid_request"),
                           ({"login": "Bob", "role": "editor", "display_name": "x" * 201}, "invalid_request")):
            with self.subTest(data=data):
                self.refused(code, lambda data=data: members.create_account(self.db, self.owner_ctx, data, _key()))
        self.assertEqual(self.state(), before)

    def test_editors_and_readers_are_refused_with_no_side_effect(self) -> None:
        for role in ("editor", "reader"):
            ctx = self.ctx(self.member(role.title(), role))
            before = self.state()
            calls = (
                lambda: members.create_account(self.db, ctx, {"login": "X", "role": "owner"}, _key()),
                lambda: members.set_role(self.db, ctx, self.owner_id, {"role": "reader"}),
                lambda: members.remove_member(self.db, ctx, self.owner_id),
                lambda: members.set_disabled(self.db, ctx, self.owner_id, True),
                lambda: members.new_setup_code(self.db, ctx, self.owner_id, _key()),
                lambda: members.list_members(self.db, ctx),
            )
            for call in calls:
                with self.subTest(role=role):
                    self.assert_refused(Refusal.FORBIDDEN, call)
            self.assertEqual(self.state(), before)


class SetupCodeTests(MembersTestCase):
    def created(self) -> tuple[str, setup_codes.IssuedCode]:
        created = members.create_account(self.db, self.owner_ctx, {"login": "Alice", "role": "editor"}, _key())
        assert created.code is not None
        return created.answer["member"]["user_id"], created.code

    def test_a_new_code_replaces_the_old_one(self) -> None:
        user_id, old = self.created()
        issued = members.new_setup_code(self.db, self.owner_ctx, user_id, _key())
        assert issued.code is not None
        new = issued.code
        self.assertEqual(issued.answer, {"expires_at": new.expires_at.isoformat()})
        self.assertEqual(setup_codes.set_password(self.db, old.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)
        self.assertEqual(setup_codes.set_password(self.db, new.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.SET)

    def test_a_member_who_forgot_their_password_gets_a_reset_code(self) -> None:
        user_id, first = self.created()
        setup_codes.set_password(self.db, first.code.reveal(), NEW_PASSWORD)
        self.session_for(user_id)
        self.devices(user_id)
        password = self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,))

        reset = members.new_setup_code(self.db, self.owner_ctx, user_id, _key()).code
        assert reset is not None
        self.assertEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,)), password)
        self.assertEqual((self.live(user_id), self.device_count(user_id)), (1, 1))

        self.assertEqual(setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD + " again").outcome,
                         setup_codes.SetOutcome.SET)
        self.assertNotEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,)), password)
        self.assertEqual((self.live(user_id), self.device_count(user_id)), (0, 0))
        self.assertEqual(setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def test_a_reset_to_the_current_password_tells_the_holder_nothing_and_still_ends_access(self) -> None:
        user_id, first = self.created()
        setup_codes.set_password(self.db, first.code.reveal(), NEW_PASSWORD, hasher=self.hasher)
        self.assertEqual(self.login("Alice", NEW_PASSWORD).outcome.value, "succeeded")
        self.assertEqual(self.live(user_id), 1)
        answers = []
        for password in (NEW_PASSWORD, NEW_PASSWORD + " again"):
            reset = members.new_setup_code(self.db, self.owner_ctx, user_id, _key()).code
            assert reset is not None
            spent = setup_codes.set_password(self.db, reset.code.reveal(), password, hasher=self.hasher)
            answers.append((spent.outcome, spent.refusal))
            self.assertEqual((self.live(user_id), self.device_count(user_id)), (0, 0))
            self.assertEqual(setup_codes.set_password(self.db, reset.code.reveal(), password).outcome,
                             setup_codes.SetOutcome.CODE_INVALID)
            self.assertEqual(self.login("Alice", password).outcome.value, "succeeded")
        self.assertEqual(answers, [(setup_codes.SetOutcome.SET, None)] * 2)

    def test_a_sign_in_that_rehashes_the_password_keeps_the_reset_code_valid(self) -> None:
        user_id, first = self.created()
        setup_codes.set_password(self.db, first.code.reveal(), NEW_PASSWORD, hasher=CountingHasher(time_cost=2))
        reset = members.new_setup_code(self.db, self.owner_ctx, user_id, _key()).code
        assert reset is not None
        before = self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,))
        original = setup_codes._holder

        def read_then_sign_in(*args: Any) -> Any:
            holder = original(*args)
            self.assertEqual(self.login("Alice", NEW_PASSWORD).outcome.value, "succeeded")
            return holder

        with mock.patch.object(setup_codes, "_holder", side_effect=read_then_sign_in):
            spent = setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD + " again",
                                             hasher=self.hasher)
        self.assertEqual(spent.outcome, setup_codes.SetOutcome.SET)
        self.assertNotEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,)), before)
        self.assertEqual(self.login("Alice", NEW_PASSWORD + " again").outcome.value, "succeeded")

    def test_a_sign_in_during_a_redemption_meets_no_password_change_deadlock(self) -> None:
        user_id, first = self.created()
        setup_codes.set_password(self.db, first.code.reveal(), NEW_PASSWORD, hasher=self.hasher)
        self.session_for(user_id)
        reset = members.new_setup_code(self.db, self.owner_ctx, user_id, _key()).code
        assert reset is not None
        original = setup_codes.lock_user_sessions
        changed: list[Any] = []

        def change(session: Any) -> None:
            changed.append(credentials.change_password(self.db, session, NEW_PASSWORD, NEW_PASSWORD + " changed",
                                                       hasher=self.hasher))

        changing = threading.Thread(target=lambda: change(added))
        added: Any = None

        def sign_in_then_change(tx: Any, *args: Any) -> Any:
            nonlocal added
            locked = original(tx, *args)
            if added is None:
                # The new session sorts first: the change locks it, then waits on the sessions held here.
                signed_in = self.session_for(user_id)
                low = uuid.UUID(int=1)
                self.run_sql("UPDATE prks.sessions SET id = %s WHERE id = %s", (low, signed_in.session_id))
                added = type(signed_in)(low, signed_in.user_id, signed_in.library_id, signed_in.expires_at)
                changing.start()
                self.wait_until(lambda: not changing.is_alive() or self.lock_waiters(), "the password change")
            return locked

        with mock.patch.object(setup_codes, "lock_user_sessions", side_effect=sign_in_then_change):
            spent = setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD + " reset",
                                             hasher=self.hasher)
        changing.join(30)
        # The redemption stepped back; the change won and deleted the code.
        self.assertEqual([c.outcome for c in changed], [credentials.ChangeOutcome.CHANGED])
        self.assertEqual(spent.outcome, setup_codes.SetOutcome.CODE_INVALID)
        self.assertEqual(self.login("Alice", NEW_PASSWORD + " changed").outcome.value, "succeeded")

    def test_adding_the_account_to_another_library_waits_for_a_code_being_issued(self) -> None:
        user_id, _ = self.created()
        original = setup_codes.issue
        added: list[bool] = []
        adder = threading.Thread(
            target=lambda: added.append(members.operator_add_member(self.db, "Alice", self.lib_b, "reader")))

        def held(*args: Any, **kwargs: Any) -> Any:
            adder.start()
            self.wait_until(self.lock_waiters, "the new membership to wait")
            return original(*args, **kwargs)

        with mock.patch.object(setup_codes, "issue", side_effect=held):
            issued = members.new_setup_code(self.db, self.owner_ctx, user_id, _key()).code
        adder.join(30)
        assert issued is not None
        self.assertEqual(added, [True])
        self.assertEqual(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def test_an_owner_issues_no_code_for_their_own_account(self) -> None:
        before = self.state()
        self.refused("own_account", lambda: members.new_setup_code(self.db, self.owner_ctx, self.owner_id, _key()))
        self.assertEqual(self.state(), before)

    def test_a_replayed_request_keeps_the_code_it_issued(self) -> None:
        user_id, _ = self.created()
        key = _key()
        first = members.new_setup_code(self.db, self.owner_ctx, user_id, key)
        assert first.code is not None
        replay_key = RequestKey(key.key, key.route, key.request_sha256)
        second = members.new_setup_code(self.db, self.owner_ctx, user_id, replay_key)
        self.assertTrue(replay_key.replayed)
        self.assertIsNone(second.code)
        self.assertEqual(second.answer, first.answer)
        self.assertNotIn(first.code.code.reveal(), str(self.run_sql("SELECT response::text FROM prks.request_outcomes")))
        self.assertEqual(setup_codes.set_password(self.db, first.code.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.SET)

    def test_a_password_set_another_way_ends_the_code(self) -> None:
        user_id, first = self.created()
        setup_codes.set_password(self.db, first.code.reveal(), NEW_PASSWORD, hasher=self.hasher)
        reset = members.new_setup_code(self.db, self.owner_ctx, user_id, _key()).code
        assert reset is not None
        changed = credentials.change_password(self.db, self.session_for(user_id), NEW_PASSWORD, PASSWORD,
                                              hasher=self.hasher)
        self.assertEqual(changed.outcome.value, "changed")
        self.assertEqual(setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD + " again").outcome,
                         setup_codes.SetOutcome.CODE_INVALID)
        self.assertEqual(self.login("Alice", PASSWORD).outcome.value, "succeeded")
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.account_setup_codes WHERE user_id = %s",
                                      (user_id,)), [{"n": 0}])

    def test_joining_another_library_deletes_the_outstanding_code(self) -> None:
        _user_id, issued = self.created()
        self.assertTrue(members.operator_add_member(self.db, "Alice", self.lib_b, "reader"))
        self.assertEqual(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def redeem_while_held(self, command: Any, wrapped: str) -> tuple[Any, setup_codes.SetResult]:
        """Spend the code while ``command`` holds the account's user row and is about to call ``wrapped``.

        Both must finish: one order of the user and code row locks everywhere means no deadlock.
        """
        _user_id, issued = self.created()
        original = getattr(setup_codes, wrapped)
        spent: list[setup_codes.SetResult] = []

        def spend() -> None:
            spent.append(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD, hasher=self.hasher))

        spender = threading.Thread(target=spend)

        def held(*args: Any, **kwargs: Any) -> Any:
            spender.start()
            self.wait_until(self.lock_waiters, "the code spend to wait")
            return original(*args, **kwargs)

        with mock.patch.object(setup_codes, wrapped, side_effect=held):
            result = command(_user_id)
        spender.join(30)
        return result, spent[0]

    def test_a_code_spent_while_the_owner_replaces_it_is_refused_without_deadlock(self) -> None:
        issued, spent = self.redeem_while_held(
            lambda user_id: members.new_setup_code(self.db, self.owner_ctx, user_id, _key()), "issue")
        self.assertIsNotNone(issued.code)
        self.assertEqual(spent.outcome, setup_codes.SetOutcome.CODE_INVALID)

    def test_a_code_spent_while_the_owner_disables_the_account_is_refused_without_deadlock(self) -> None:
        answer, spent = self.redeem_while_held(
            lambda user_id: members.set_disabled(self.db, self.owner_ctx, user_id, True), "revoke")
        self.assertTrue(answer["disabled"])
        self.assertEqual(spent.outcome, setup_codes.SetOutcome.CODE_INVALID)

    def test_an_expired_code_and_a_refused_password(self) -> None:
        user_id, issued = self.created()
        refused = setup_codes.set_password(self.db, issued.code.reveal(), "Alice")
        self.assertEqual((refused.outcome, refused.refusal),
                         (setup_codes.SetOutcome.PASSWORD_REFUSED, "password_too_short"))
        self.run_sql("UPDATE prks.account_setup_codes SET created_at = now() - interval '4 days', "
                     "expires_at = now() - interval '1 second'")
        self.assertEqual(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)
        self.assertEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,)),
                         [{"password_hash": None}])

    def test_a_disabled_account_cannot_use_its_code_and_loses_it(self) -> None:
        user_id, issued = self.created()
        members.set_disabled(self.db, self.owner_ctx, user_id, True)
        self.assertEqual(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)
        members.set_disabled(self.db, self.owner_ctx, user_id, False)
        self.assertEqual(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def test_a_shared_account_gets_no_code_from_one_owner(self) -> None:
        user_id, _ = self.created()
        self.join(user_id, self.lib_b, "reader")
        self.refused("account_shared", lambda: members.new_setup_code(self.db, self.owner_ctx, user_id, _key()))


class RoleTests(MembersTestCase):
    def test_a_demotion_ends_the_sessions_in_this_library_only(self) -> None:
        editor = self.member("Editor", "editor")
        self.join(editor, self.lib_b, "editor")
        here, there = self.ctx(editor), self.ctx(editor, self.lib_b)
        members.set_role(self.db, self.owner_ctx, editor, {"role": "reader"})
        self.assertEqual(self.role(editor), "reader")
        self.assert_refused(Refusal.NOT_AUTHENTICATED,
                            lambda: library_command(self.db, here, Capability.EDIT_LIBRARY, bump("a1")))
        self.assertEqual(library_command(self.db, there, Capability.EDIT_LIBRARY, bump("b1")), 2)
        self.assertEqual(self.role(editor, self.lib_b), "editor")

    def test_a_promotion_keeps_the_sessions(self) -> None:
        reader = self.member("Reader", "reader")
        ctx = self.ctx(reader)
        members.set_role(self.db, self.owner_ctx, reader, {"role": "editor"})
        self.assertEqual(library_command(self.db, ctx, Capability.EDIT_LIBRARY, bump("a1")), 2)

    def test_the_last_enabled_owner_keeps_the_role(self) -> None:
        before = self.state()
        self.refused("last_owner", lambda: members.set_role(self.db, self.owner_ctx, self.owner_id, {"role": "editor"}))
        self.refused("last_owner", lambda: members.remove_member(self.db, self.owner_ctx, self.owner_id))
        self.assertEqual(self.state(), before)
        disabled_owner = self.member("Gone", "owner")
        self.run_sql("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (disabled_owner,))
        self.refused("last_owner", lambda: members.set_role(self.db, self.owner_ctx, self.owner_id, {"role": "editor"}))

    def test_two_owners_demoting_themselves_at_once_leave_one_owner(self) -> None:
        second = self.member("Second", "owner")
        contexts = (self.owner_ctx, self.ctx(second))
        barrier = threading.Barrier(2)
        outcomes: list[str] = []

        def demote(ctx: RequestContext) -> None:
            barrier.wait(10)
            try:
                members.set_role(self.db, ctx, ctx.user_id or "", {"role": "editor"})
                outcomes.append("demoted")
            except MemberRefused as exc:
                outcomes.append(exc.code)

        original = members._check_keeps_owner
        checked: list[str] = []

        def check_then_wait(*args: Any) -> None:
            original(*args)
            checked.append(args[2])
            # Hold this transaction open until the other demotion has checked too, or waits on a lock.
            self.wait_until(lambda: len(checked) == 2 or self.lock_waiters(), "the other demotion")

        threads = [threading.Thread(target=demote, args=(ctx,)) for ctx in contexts]
        with mock.patch.object(members, "_check_keeps_owner", side_effect=check_then_wait):
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
        self.assertEqual(sorted(outcomes), ["demoted", "last_owner"])
        owners = self.run_sql("SELECT count(*) AS n FROM prks.library_memberships WHERE library_id = %s "
                              "AND role = 'owner'", (self.lib_a,))
        self.assertEqual(owners[0]["n"], 1)

    def test_a_change_waits_for_the_members_command_in_flight_and_refuses_the_next(self) -> None:
        changes = {
            "demote": lambda user_id: members.set_role(self.db, self.owner_ctx, user_id, {"role": "reader"}),
            "remove": lambda user_id: members.remove_member(self.db, self.owner_ctx, user_id),
            "disable": lambda user_id: members.set_disabled(self.db, self.owner_ctx, user_id, True),
        }
        for name, change in changes.items():
            with self.subTest(change=name):
                editor = self.member(f"Editor {name}", "editor")
                ctx = self.ctx(editor)
                before = self.revisions()[(self.lib_a, "a1")]
                paused = Paused()
                writer = paused.start(
                    lambda: library_command(self.db, ctx, Capability.EDIT_LIBRARY, paused.hold(bump("a1"))))
                self.assertTrue(paused.inside.wait(10))
                done = threading.Event()
                thread = threading.Thread(target=lambda change=change: (change(editor), done.set()))
                thread.start()
                self.wait_until(self.lock_waiters, "the change to wait")
                self.assertFalse(done.is_set())
                paused.release.set()
                writer.join(10)
                thread.join(10)
                self.assertEqual(paused.result, [before + 1])
                self.assertTrue(done.is_set())
                self.assert_refused(Refusal.NOT_AUTHENTICATED,
                                    lambda: library_command(self.db, ctx, Capability.EDIT_LIBRARY, bump("a1")))
                self.assertEqual(self.revisions()[(self.lib_a, "a1")], before + 1)


class RemoveAndDisableTests(MembersTestCase):
    def test_removal_ends_the_sessions_and_forgets_devices_when_no_library_is_left(self) -> None:
        editor = self.member("Editor", "editor")
        ctx = self.ctx(editor)
        self.devices(editor)
        members.remove_member(self.db, self.owner_ctx, editor)
        self.assertIsNone(self.role(editor))
        self.assert_refused(Refusal.NOT_AUTHENTICATED,
                            lambda: library_command(self.db, ctx, Capability.EDIT_LIBRARY, bump("a1")))
        self.assertEqual(self.device_count(editor), 0)
        self.refused("not_found", lambda: members.remove_member(self.db, self.owner_ctx, editor))

    def test_removal_keeps_the_devices_of_an_account_with_another_library(self) -> None:
        editor = self.member("Editor", "editor")
        self.join(editor, self.lib_b, "reader")
        there = self.ctx(editor, self.lib_b)
        self.devices(editor)
        members.remove_member(self.db, self.owner_ctx, editor)
        self.assertEqual(self.device_count(editor), 1)
        self.assertEqual(len(members.list_members(self.db, self.owner_ctx)), 1)
        self.assertEqual(self.live(editor, self.lib_b), 1)
        self.assertIsNotNone(there)

    def test_two_removals_of_the_last_two_memberships_forget_the_devices(self) -> None:
        editor = self.member("Editor", "editor")
        self.join(editor, self.lib_b, "editor")
        self.devices(editor)
        original = members._other_libraries
        other = threading.Thread(target=lambda: members.operator_remove_member(self.db, "Editor", self.lib_b))
        checks: list[str] = []

        def check_then_wait(*args: Any) -> list[str]:
            found = original(*args)
            if not checks:
                checks.append("first")
                other.start()
                # Hold this removal open until the other one waits on it, or has finished.
                self.wait_until(lambda: not other.is_alive() or self.lock_waiters(), "the other removal")
            return found

        with mock.patch.object(members, "_other_libraries", side_effect=check_then_wait):
            members.operator_remove_member(self.db, "Editor", self.lib_a)
            other.join(30)
        self.assertEqual((self.role(editor), self.role(editor, self.lib_b)), (None, None))
        self.assertEqual(self.device_count(editor), 0)

    def test_a_removal_and_a_sign_in_of_the_member_run_one_at_a_time(self) -> None:
        editor = self.member("Editor", "editor")
        original = login_module.create_session
        removal = threading.Thread(target=lambda: members.remove_member(self.db, self.owner_ctx, editor))

        def wait_then_create(tx: Any, **kwargs: Any) -> Any:
            # The login holds the user row here; the removal starts and waits on it.
            removal.start()
            self.wait_until(lambda: not removal.is_alive() or self.lock_waiters(), "the removal")
            return original(tx, **kwargs)

        with mock.patch.object(login_module, "create_session", side_effect=wait_then_create):
            signed_in = self.login("Editor")
            removal.join(30)
        self.assertEqual(signed_in.outcome, login_module.LoginOutcome.SUCCEEDED)
        self.assertIsNone(self.role(editor))
        self.assertEqual(self.live(editor), 0)

    def test_disable_ends_every_session_and_device_and_enable_revives_none(self) -> None:
        editor = self.member("Editor", "editor")
        ctx = self.ctx(editor)
        self.devices(editor)
        members.set_disabled(self.db, self.owner_ctx, editor, True)
        self.assertEqual((self.live(editor), self.device_count(editor)), (0, 0))
        self.assert_refused(Refusal.NOT_AUTHENTICATED,
                            lambda: library_command(self.db, ctx, Capability.EDIT_LIBRARY, bump("a1")))
        self.assertEqual(self.login("Editor", PASSWORD).outcome.value, "invalid_credentials")
        answer = members.set_disabled(self.db, self.owner_ctx, editor, False)
        self.assertFalse(answer["disabled"])
        self.assert_refused(Refusal.NOT_AUTHENTICATED,
                            lambda: library_command(self.db, ctx, Capability.EDIT_LIBRARY, bump("a1")))
        self.assertEqual(self.revisions()[(self.lib_a, "a1")], 1)

    def test_an_owner_never_disables_their_own_or_a_shared_account(self) -> None:
        shared = self.member("Shared", "editor")
        self.join(shared, self.lib_b, "owner")
        before = self.state()
        self.refused("own_account", lambda: members.set_disabled(self.db, self.owner_ctx, self.owner_id, True))
        self.refused("account_shared", lambda: members.set_disabled(self.db, self.owner_ctx, shared, True))
        self.refused("account_shared", lambda: members.set_disabled(self.db, self.owner_ctx, shared, False))
        self.assertEqual(self.state(), before)


class LoginDeviceAfterAccessEndsTests(MembersTestCase):
    """A login device issued before a disable or a last removal never skips the account limit again."""

    def throttled_device(self, login: str) -> str:
        result = self.login(login)
        assert result.device_token is not None
        for _ in range(6):
            self.login(login, password="wrong", client=OTHER_CLIENT)
        self.assertIs(self.login(login, client=OTHER_CLIENT).outcome, login_module.LoginOutcome.THROTTLED)
        return result.device_token.reveal()

    def assert_refused_without_issuing(self, login: str, user_id: str, device: str) -> None:
        before = (self.live(user_id), self.device_count(user_id))
        result = self.login(login, device_cookie=device)
        self.assertIs(result.outcome, login_module.LoginOutcome.THROTTLED)
        self.assertEqual(result.throttled_kind, "acct")
        self.assertIsNone(result.session)
        self.assertIsNone(result.device_token)
        self.assertEqual((self.live(user_id), self.device_count(user_id)), before)

    def test_a_disable_and_re_enable_leaves_the_old_device_under_the_account_limit(self) -> None:
        editor = self.member("Editor", "editor")
        device = self.throttled_device("Editor")
        members.set_disabled(self.db, self.owner_ctx, editor, True)
        members.set_disabled(self.db, self.owner_ctx, editor, False)
        self.assert_refused_without_issuing("Editor", editor, device)

    def test_a_last_removal_and_re_adding_leaves_the_old_device_under_the_account_limit(self) -> None:
        editor = self.member("Editor", "editor")
        device = self.throttled_device("Editor")
        members.operator_remove_member(self.db, "Editor", self.lib_a)
        self.assertTrue(members.operator_add_member(self.db, "Editor", self.lib_a, "editor"))
        self.assert_refused_without_issuing("Editor", editor, device)


class CrossLibraryTests(MembersTestCase):
    def test_every_command_refuses_a_member_of_another_library_only(self) -> None:
        other = self.member("Other", "editor", self.lib_b)
        other_ctx = self.ctx(other, self.lib_b)
        before = self.state()
        calls = (
            lambda: members.set_role(self.db, self.owner_ctx, other, {"role": "reader"}),
            lambda: members.remove_member(self.db, self.owner_ctx, other),
            lambda: members.set_disabled(self.db, self.owner_ctx, other, True),
            lambda: members.set_disabled(self.db, self.owner_ctx, other, False),
            lambda: members.new_setup_code(self.db, self.owner_ctx, other, _key()),
            lambda: members.set_role(self.db, self.owner_ctx, "U-" + "0" * 32, {"role": "reader"}),
        )
        for call in calls:
            with self.subTest(call=call):
                self.refused("not_found", call)
        self.assertEqual(self.state(), before)
        self.assertNotIn(other, str(members.list_members(self.db, self.owner_ctx)))
        self.assertEqual(library_command(self.db, other_ctx, Capability.EDIT_LIBRARY, bump("b1")), 2)


class OperatorTests(MembersTestCase):
    def test_the_operator_recovers_an_owner(self) -> None:
        editor = self.member("Editor", "editor")
        self.assertTrue(members.operator_set_role(self.db, "Editor", self.lib_a, "owner"))
        self.assertFalse(members.operator_set_role(self.db, "Editor", self.lib_a, "owner"))
        self.assertTrue(members.operator_add_member(self.db, "Editor", self.lib_b, "reader"))
        self.assertEqual(self.role(editor, self.lib_b), "reader")
        self.assertTrue(members.operator_set_disabled(self.db, "Owner", True))
        self.assertEqual(self.live(self.owner_id), 0)
        self.refused("last_owner", lambda: members.operator_set_disabled(self.db, "Editor", True))
        self.assertTrue(members.operator_set_disabled(self.db, "Owner", False))
        self.assertTrue(members.operator_set_disabled(self.db, "Editor", True))
        self.refused("last_owner", lambda: members.operator_remove_member(self.db, "Owner", self.lib_a))
        self.refused("not_found", lambda: members.operator_set_role(self.db, "Nobody", self.lib_a, "owner"))
        self.refused("no_library", lambda: members.operator_add_member(self.db, "Owner", "LIB-" + "0" * 32, "owner"))

    def test_a_disable_starts_again_when_the_account_joined_a_library_meanwhile(self) -> None:
        editor = self.member("Editor", "editor")
        self.member("Owner B", "owner", self.lib_b)
        original = members._disable
        calls: list[Any] = []

        def promoted_first(*args: Any, **kwargs: Any) -> bool:
            if not calls:
                self.join(editor, self.lib_b, "owner")  # committed by another connection
            calls.append(args[2])
            return original(*args, **kwargs)

        with mock.patch.object(members, "_disable", side_effect=promoted_first):
            self.assertTrue(members.operator_set_disabled(self.db, "Editor", True))
        self.assertEqual([sorted(locked) for locked in calls], [[self.lib_a], sorted([self.lib_a, self.lib_b])])

    def test_a_disable_refuses_when_the_memberships_keep_changing(self) -> None:
        self.member("Editor", "editor")
        with mock.patch.object(members, "_disable", side_effect=members._LocksOutgrown()):
            self.refused("membership_changed", lambda: members.operator_set_disabled(self.db, "Editor", True))


class OwnerWhoSignsInTests(MembersTestCase):
    def test_an_owner_without_a_password_does_not_keep_the_library(self) -> None:
        created = members.create_account(self.db, self.owner_ctx, {"login": "Pending", "role": "owner"}, _key())
        assert created.code is not None
        before = self.state()
        self.refused("last_owner", lambda: members.set_role(self.db, self.owner_ctx, self.owner_id, {"role": "editor"}))
        self.refused("last_owner", lambda: members.operator_set_disabled(self.db, "Owner", True))
        self.assertEqual(self.state(), before)
        # Removing the pending owner never leaves the Library without one who signs in.
        pending = created.answer["member"]["user_id"]
        self.assertEqual(members.set_role(self.db, self.owner_ctx, pending, {"role": "reader"})["role"], "reader")
        members.set_role(self.db, self.owner_ctx, pending, {"role": "owner"})
        setup_codes.set_password(self.db, created.code.code.reveal(), NEW_PASSWORD, hasher=self.hasher)
        self.assertEqual(members.set_role(self.db, self.owner_ctx, self.owner_id, {"role": "editor"})["role"], "editor")


class LibraryBoundaryTests(MembersTestCase):
    def test_a_created_account_belongs_to_the_acting_library_only(self) -> None:
        other_owner = self.ctx(self.member("Owner B", "owner", self.lib_b), self.lib_b)
        created = members.create_account(self.db, self.owner_ctx, {"login": "Alice", "role": "editor"}, _key())
        user_id = created.answer["member"]["user_id"]
        self.assertEqual(self.run_sql("SELECT library_id FROM prks.library_memberships WHERE user_id = %s",
                                      (user_id,)), [{"library_id": self.lib_a}])
        self.assertNotIn(user_id, str(members.list_members(self.db, other_owner)))
        for call in (lambda: members.set_role(self.db, other_owner, user_id, {"role": "reader"}),
                     lambda: members.new_setup_code(self.db, other_owner, user_id, _key()),
                     lambda: members.set_disabled(self.db, other_owner, user_id, True)):
            self.refused("not_found", call)

    def test_an_owner_command_waits_for_no_session_of_another_library(self) -> None:
        editor = self.member("Editor", "editor")
        self.join(editor, self.lib_b, "editor")
        there = self.ctx(editor, self.lib_b)
        paused = Paused()
        writer = paused.start(
            lambda: library_command(self.db, there, Capability.EDIT_LIBRARY, paused.hold(bump("b1"))))
        self.assertTrue(paused.inside.wait(10))
        try:
            self.assertEqual(members.set_role(self.db, self.owner_ctx, editor, {"role": "reader"})["role"], "reader")
        finally:
            paused.release.set()
            writer.join(10)
        self.assertEqual(paused.result, [2])


class AuditTests(MembersTestCase):
    def recorded(self, fn: Any) -> list[dict[str, Any]]:
        with mock.patch.object(members.security_events, "record") as record:
            try:
                fn()
            except (MemberRefused, DatabaseError):
                pass
        return [{"event": call.args[0].value, "outcome": call.args[1].value, **call.kwargs}
                for call in record.call_args_list]

    def test_refusals_name_only_what_the_command_found(self) -> None:
        editor = self.member("Editor", "editor")
        unknown = "U-" + "0" * 32
        lib = self.lib_a
        cases = (
            (lambda: members.set_role(self.db, self.owner_ctx, editor, {"role": "admin"}),
             {"event": "member.role", "outcome": "refused", "reason": "invalid_request", "target": None,
              "library": lib}),
            (lambda: members.create_account(self.db, self.owner_ctx, {"login": "", "role": "editor"}, _key()),
             {"event": "account.create", "outcome": "refused", "reason": "invalid_request", "target": None}),
            (lambda: members.set_role(self.db, self.owner_ctx, unknown, {"role": "reader"}),
             {"event": "member.role", "outcome": "refused", "reason": "not_found", "target": None}),
            (lambda: members.remove_member(self.db, self.owner_ctx, self.owner_id),
             {"event": "member.remove", "outcome": "refused", "reason": "last_owner", "target": self.owner_id}),
            (lambda: members.operator_add_member(self.db, "Owner", "secret library name", "owner"),
             {"event": "member.add", "outcome": "refused", "reason": "no_library", "target": None, "library": None}),
            (lambda: members.operator_set_role(self.db, "Nobody", lib, "owner"),
             {"event": "member.role", "outcome": "refused", "reason": "not_found", "target": None, "library": lib}),
            (lambda: members.operator_set_role(self.db, "Editor", lib, "admin"),
             {"event": "member.role", "outcome": "refused", "reason": "invalid_request", "target": None,
              "library": None}),
            (lambda: members.set_role(self.db, self.owner_ctx, editor, {"role": "reader"}),
             {"event": "member.role", "outcome": "success", "reason": None, "target": editor, "library": lib}),
        )
        for call, expected in cases:
            with self.subTest(expected=expected):
                found = self.recorded(call)
                self.assertEqual(len(found), 1, found)
                for name, value in expected.items():
                    self.assertEqual(found[0].get(name), value, found[0])

    def test_a_database_failure_is_recorded_and_raised(self) -> None:
        editor = self.member("Editor", "editor")
        failed = DatabaseUnavailableError()
        cases = (
            ("library_command", lambda: members.set_role(self.db, self.owner_ctx, editor, {"role": "reader"}),
             "member.role"),
            ("library_command", lambda: members.create_account(
                self.db, self.owner_ctx, {"login": "Alice", "role": "editor"}, _key()), "account.create"),
        )
        for name, call, event in cases:
            with self.subTest(event=event), mock.patch.object(members, name, side_effect=failed):
                found = self.recorded(call)
                self.assertEqual([(e["event"], e["outcome"], e["reason"]) for e in found],
                                 [(event, "failure", "unavailable")])
                with self.assertRaises(DatabaseUnavailableError):
                    call()
        with mock.patch.object(self.db, "command", side_effect=failed):
            found = self.recorded(lambda: members.operator_set_disabled(self.db, "Editor", True))
        self.assertEqual([(e["event"], e["outcome"], e["reason"], e["target"]) for e in found],
                         [("account.disable", "failure", "unavailable", None)])


class MemberSessionLockTests(MembersTestCase):
    """The owner's sign-out of a member: locks in one Library, and what its event names (ASVS 7.4.5)."""

    def write_call_pauses(self, pause: Any) -> Any:
        """Patch the owner check so the second call in a thread, the one inside the write, runs ``pause``."""
        original = credentials._as_owner
        calls = threading.local()

        def wrapped(tx: Any, session: Any) -> None:
            original(tx, session)
            calls.n = getattr(calls, "n", 0) + 1
            if calls.n == 2:
                pause()

        return mock.patch.object(credentials, "_as_owner", side_effect=wrapped)

    def run_both(self, first: Any, second: Any) -> list[Any]:
        results: list[Any] = [None, None]

        def run(i: int, fn: Any) -> None:
            results[i] = fn()

        threads = [threading.Thread(target=run, args=(i, fn)) for i, fn in enumerate((first, second))]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        return results

    def test_two_owners_sign_each_other_out_of_two_libraries(self) -> None:
        other = self.member("Other", "owner")
        for user_id in (self.owner_id, other):
            self.join(user_id, self.lib_b, "owner")
        owner_in_a, other_in_b = self.session_for(self.owner_id), self.session_for(other, self.lib_b)
        self.session_for(self.owner_id, self.lib_b)
        self.session_for(other)
        both_inside = threading.Barrier(2, timeout=10)
        with self.write_call_pauses(both_inside.wait):
            ends = self.run_both(
                lambda: credentials.end_member_sessions(self.db, owner_in_a, PASSWORD, other, target=None),
                lambda: credentials.end_member_sessions(self.db, other_in_b, PASSWORD, self.owner_id, target=None))
        self.assertEqual([r.outcome for r in ends], [credentials.EndOutcome.ENDED] * 2)
        self.assertEqual((self.live(other, self.lib_a), self.live(self.owner_id, self.lib_b)), (0, 0))
        self.assertEqual((self.live(self.owner_id, self.lib_a), self.live(other, self.lib_b)), (2, 1))

    def test_an_owner_signs_themselves_out_while_changing_the_password(self) -> None:
        asking = self.session_for(self.owner_id)
        changing = self.session_for(self.owner_id)
        low = uuid.UUID(int=0)
        self.run_sql("UPDATE prks.sessions SET id = %s WHERE id = %s", (low, changing.session_id))
        changing = type(changing)(low, changing.user_id, changing.library_id, changing.expires_at)
        inside, release = threading.Event(), threading.Event()

        def pause() -> None:
            inside.set()
            release.wait(10)

        def change() -> Any:
            self.assertTrue(inside.wait(10))
            try:
                return credentials.change_password(self.db, changing, PASSWORD, NEW_PASSWORD)
            finally:
                release.set()

        def watch() -> None:
            self.wait_until(lambda: release.is_set() or self.lock_waiters(), "the change to wait on a lock")
            release.set()

        watcher = threading.Thread(target=watch)
        with self.write_call_pauses(pause):
            watcher.start()
            ended, changed = self.run_both(
                lambda: credentials.end_member_sessions(self.db, asking, PASSWORD, self.owner_id, target=None),
                change)
        watcher.join(10)
        self.assertEqual(ended.outcome, credentials.EndOutcome.ENDED)
        self.assertNotEqual(changed.outcome, credentials.ChangeOutcome.UNAVAILABLE)

    def test_a_sign_out_and_an_instance_wide_sign_out_run_one_at_a_time(self) -> None:
        editor = self.member("Editor", "editor")
        self.session_for(editor)
        asking = self.session_for(self.owner_id)
        oldest = uuid.UUID(int=0)
        self.run_sql("UPDATE prks.sessions SET id = %s WHERE id = %s", (oldest, asking.session_id))
        asking = type(asking)(oldest, asking.user_id, asking.library_id, asking.expires_at)
        original = credentials._as_owner
        calls: list[int] = []
        errors: list[BaseException] = []

        def end_all() -> None:
            try:
                sessions.end_sessions(self.db, None)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        ending = threading.Thread(target=end_all)

        def end_all_before_authorizing(tx: Any, session: Any) -> None:
            calls.append(1)
            if len(calls) == 2:
                # The write holds its session locks; the other writer locks in id order, oldest first.
                ending.start()
                self.wait_until(lambda: not ending.is_alive() or self.lock_waiters(), "the instance-wide sign-out")
            original(tx, session)

        with mock.patch.object(credentials, "_as_owner", side_effect=end_all_before_authorizing):
            ended = credentials.end_member_sessions(self.db, asking, PASSWORD, editor, target=None)
            ending.join(30)
        self.assertFalse(ending.is_alive())
        self.assertEqual((ended.outcome, errors), (credentials.EndOutcome.ENDED, []))
        self.assertEqual(self.live(editor), 0)

    def sign_in_after_the_session_lock(self, member: str, then: Any, *, times: int) -> Any:
        """Patch the session lock so the member signs in, with a session that sorts first, right after it."""
        original = sessions.lock_library_sessions
        calls: list[int] = []

        def wrapped(tx: Any, *args: Any, **kwargs: Any) -> Any:
            locked = original(tx, *args, **kwargs)
            calls.append(1)
            if len(calls) > times:
                return locked
            added = self.session_for(member)
            self.run_sql("UPDATE prks.sessions SET id = %s WHERE id = %s", (uuid.UUID(int=1), added.session_id))
            then()
            return locked

        return mock.patch.object(sessions, "lock_library_sessions", side_effect=wrapped)

    def test_a_sign_in_after_the_session_lock_meets_no_instance_wide_sign_out(self) -> None:
        editor = self.member("Editor", "editor")
        self.session_for(editor)
        asking = self.session_for(self.owner_id)
        errors: list[BaseException] = []

        def end_all() -> None:
            try:
                sessions.end_sessions(self.db, None)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        ending = threading.Thread(target=end_all)

        def start_ending() -> None:
            # It locks the new, lowest session first, then waits on the sessions the write holds.
            ending.start()
            self.wait_until(lambda: not ending.is_alive() or self.lock_waiters(), "the instance-wide sign-out")

        # The write steps back instead of waiting on the new session; the instance-wide sign-out
        # then ends every session, the owner's that asked too.
        with self.sign_in_after_the_session_lock(editor, start_ending, times=1), \
                self.assertRaises(AccessRefused) as refused:
            credentials.end_member_sessions(self.db, asking, PASSWORD, editor, target=None)
        ending.join(30)
        self.assertFalse(ending.is_alive())
        self.assertEqual((refused.exception.refusal, errors), (Refusal.NOT_AUTHENTICATED, []))
        self.assertEqual((self.live(editor), self.live(self.owner_id)), (0, 0))

    def test_a_member_who_keeps_signing_in_is_refused_and_nothing_ends(self) -> None:
        editor = self.member("Editor", "editor")
        self.session_for(editor)
        asking = self.session_for(self.owner_id)
        added: list[int] = []

        def count() -> None:
            added.append(1)
            self.run_sql("UPDATE prks.sessions SET id = gen_random_uuid() WHERE id = %s", (uuid.UUID(int=1),))

        with self.sign_in_after_the_session_lock(editor, count, times=credentials._SESSION_SET_ATTEMPTS):
            refused = credentials.end_member_sessions(self.db, asking, PASSWORD, editor, target=None)
        self.assertEqual((refused.outcome, refused.http_status), (credentials.EndOutcome.MEMBERSHIP_CHANGED, 409))
        self.assertEqual(len(added), credentials._SESSION_SET_ATTEMPTS)
        self.assertEqual(self.live(editor), 1 + len(added))

    def test_the_sign_out_event_names_only_a_member_found_in_the_library(self) -> None:
        editor = self.member("Editor", "editor")
        outsider = self.member("Outsider", "editor", self.lib_b)
        asking = self.session_for(self.owner_id)
        cases = (
            (outsider, PASSWORD, "not_found", None),
            ("x", PASSWORD, "not_found", None),
            (editor, "not the passphrase at all", "current_password_invalid", None),
            (editor, PASSWORD, "ended", editor),
        )
        for member_id, current, reason, target in cases:
            with self.subTest(reason=reason, member=member_id):
                with mock.patch.object(credentials.security_events, "record") as record:
                    credentials.end_member_sessions(self.db, asking, current, member_id, target=None)
                (call,) = record.call_args_list
                self.assertEqual((call.kwargs["reason"], call.kwargs["target"]),
                                 ("member" if reason == "ended" else reason, target))


class OwnerLockOrderTests(MembersTestCase):
    """Owner commands lock the asking session with the target's sessions, before authorization."""

    def test_owners_of_two_libraries_remove_each_other_at_once(self) -> None:
        other = self.member("Other", "editor")
        self.join(other, self.lib_b, "owner")
        self.join(self.owner_id, self.lib_b, "editor")
        other_ctx = self.ctx(other, self.lib_b)
        both_inside = threading.Barrier(2, timeout=10)
        original = members._remove

        def meet_then_remove(*args: Any) -> None:
            both_inside.wait()
            original(*args)

        errors: list[BaseException] = []

        def run(fn: Any) -> None:
            try:
                fn()
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        with mock.patch.object(members, "_remove", side_effect=meet_then_remove):
            threads = [threading.Thread(target=run, args=(fn,)) for fn in (
                lambda: members.remove_member(self.db, self.owner_ctx, other),
                lambda: members.remove_member(self.db, other_ctx, self.owner_id))]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
        self.assertEqual(errors, [])
        self.assertEqual((self.role(other), self.role(self.owner_id, self.lib_b)), (None, None))

    def test_an_owner_demotes_themselves_while_they_sign_in_elsewhere(self) -> None:
        self.member("Second", "owner")
        original = members._lock_member
        outcomes: list[Any] = []
        errors: list[BaseException] = []

        def sign_in() -> None:
            try:
                outcomes.append(self.login("Owner").outcome)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        login = threading.Thread(target=sign_in)

        def start_sign_in_then_lock(*args: Any, **kwargs: Any) -> Any:
            # Authorization holds the owner's user row here.
            login.start()
            self.wait_until(lambda: not login.is_alive() or self.lock_waiters(), "the sign-in")
            return original(*args, **kwargs)

        with mock.patch.object(members, "_lock_member", side_effect=start_sign_in_then_lock):
            try:
                members.set_role(self.db, self.owner_ctx, self.owner_id, {"role": "editor"})
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)
            login.join(30)
        self.assertEqual(errors, [])
        self.assertEqual(outcomes, [login_module.LoginOutcome.SUCCEEDED])
        self.assertEqual(self.role(self.owner_id), "editor")

    def test_owners_of_two_libraries_change_each_others_shared_account_at_once(self) -> None:
        other = self.member("Other", "editor")
        self.join(other, self.lib_b, "owner")
        self.join(self.owner_id, self.lib_b, "editor")
        other_ctx = self.ctx(other, self.lib_b)
        changes = {
            "disable": lambda ctx, target: members.set_disabled(self.db, ctx, target, True),
            "enable": lambda ctx, target: members.set_disabled(self.db, ctx, target, False),
            "setup code": lambda ctx, target: members.new_setup_code(self.db, ctx, target, _key()),
        }
        original = members._lock_member
        for name, change in changes.items():
            with self.subTest(change=name):
                before = self.state()
                both_inside = threading.Barrier(2, timeout=10)

                def meet_then_lock(*args: Any, **kwargs: Any) -> Any:
                    # Each owner holds their own user row here, from authorization.
                    both_inside.wait()
                    return original(*args, **kwargs)

                errors: list[BaseException] = []

                def run(fn: Any) -> None:
                    try:
                        fn()
                    except BaseException as exc:  # noqa: BLE001 - asserted below
                        errors.append(exc)

                with mock.patch.object(members, "_lock_member", side_effect=meet_then_lock):
                    threads = [threading.Thread(target=run, args=(fn,)) for fn in (
                        lambda change=change: change(self.owner_ctx, other),
                        lambda change=change: change(other_ctx, self.owner_id))]
                    for thread in threads:
                        thread.start()
                    for thread in threads:
                        thread.join(30)
                self.assertEqual([getattr(exc, "code", exc) for exc in errors], ["account_shared"] * 2)
                self.assertEqual(self.state(), before)

    def test_an_operator_disable_ends_a_session_signed_in_after_its_session_lock(self) -> None:
        editor = self.member("Editor", "editor")
        signed_in: list[Any] = []
        errors: list[BaseException] = []

        def attempt(fn: Any) -> None:
            try:
                fn()
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        def sign_in() -> None:
            result = self.login("Editor")
            signed_in.append(result)

        login = threading.Thread(target=attempt, args=(sign_in,))
        changing: list[threading.Thread] = []
        changed: list[Any] = []

        def change_password() -> None:
            valid = sessions.resolve_session(self.db, signed_in[0].session.token.reveal())
            assert valid is not None
            changed.append(credentials.change_password(self.db, valid, PASSWORD, NEW_PASSWORD, hasher=self.hasher))

        original_disable = members._disable

        def sign_in_then_disable(*args: Any, **kwargs: Any) -> Any:
            # The operator holds the account's sessions here, not yet its user row.
            if login.ident is None:
                login.start()
                self.wait_until(lambda: not login.is_alive() or self.lock_waiters(), "the sign-in")
            return original_disable(*args, **kwargs)

        real_nullcontext = members.nullcontext

        def change_then_go_on(*args: Any) -> Any:
            # The operator holds the user row here.
            if not changing and signed_in and signed_in[0].session is not None:
                changing.append(threading.Thread(target=attempt, args=(change_password,)))
                changing[0].start()
                self.wait_until(lambda: not changing[0].is_alive() or self.lock_waiters(), "the password change")
            return real_nullcontext(*args)

        with mock.patch.object(members, "_disable", side_effect=sign_in_then_disable), \
                mock.patch.object(members, "nullcontext", side_effect=change_then_go_on):
            disabled: list[bool] = []
            attempt(lambda: disabled.append(members.operator_set_disabled(self.db, "Editor", True)))
            login.join(30)
            for thread in changing:
                thread.join(30)
        self.assertEqual(errors, [])
        self.assertEqual(disabled, [True])
        self.assertEqual(self.live(editor), 0)
        # A deadlock aborts the password change, which answers unavailable.
        self.assertNotIn(credentials.ChangeOutcome.UNAVAILABLE, [result.outcome for result in changed])

    def test_an_operator_disable_ends_the_session_a_password_change_adds_meanwhile(self) -> None:
        editor = self.member("Editor", "editor")
        valid = self.session_for(editor)
        changed: list[Any] = []
        errors: list[BaseException] = []
        holding = threading.Event()
        original_create = credentials.create_session

        def create_after_the_disable_waits(*args: Any, **kwargs: Any) -> Any:
            # The password change holds the account's sessions and user row here.
            holding.set()
            self.wait_until(self.lock_waiters, "the disable")
            return original_create(*args, **kwargs)

        def change_password() -> None:
            try:
                changed.append(credentials.change_password(self.db, valid, PASSWORD, NEW_PASSWORD,
                                                           hasher=self.hasher))
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        with mock.patch.object(credentials, "create_session", side_effect=create_after_the_disable_waits):
            change = threading.Thread(target=change_password)
            change.start()
            self.assertTrue(holding.wait(10))
            disabled: list[bool] = []
            try:
                disabled.append(members.operator_set_disabled(self.db, "Editor", True))
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)
            change.join(30)
        self.assertEqual(errors, [])
        self.assertEqual(disabled, [True])
        self.assertEqual([result.outcome for result in changed], [credentials.ChangeOutcome.CHANGED])
        self.assertEqual(self.live(editor), 0)

    def _change_password(self, token: str, changed: list[Any], errors: list[BaseException]) -> None:
        valid = sessions.resolve_session(self.db, token)
        if valid is None:
            errors.append(LookupError("the signed-in session is not live"))
            return
        try:
            changed.append(credentials.change_password(self.db, valid, PASSWORD, NEW_PASSWORD, hasher=self.hasher))
        except BaseException as exc:  # noqa: BLE001 - asserted by the caller
            errors.append(exc)

    def test_an_owner_change_ends_a_session_signed_in_after_its_session_lock(self) -> None:
        changes = {
            "demote": lambda target: members.set_role(self.db, self.owner_ctx, target, {"role": "reader"}),
            "disable": lambda target: members.set_disabled(self.db, self.owner_ctx, target, True),
            "remove": lambda target: members.remove_member(self.db, self.owner_ctx, target),
        }
        original_membership = members._lock_membership
        original_sessions = members._lock_target_sessions
        for number, (name, change) in enumerate(changes.items()):
            with self.subTest(change=name):
                editor = self.member(f"Editor{number}", "editor")
                tokens: list[str] = []
                changed: list[Any] = []
                errors: list[BaseException] = []
                changing: list[threading.Thread] = []

                def sign_in_then_lock(*args: Any, editor: str = editor, number: int = number) -> Any:
                    # The owner holds the target's sessions here, not yet the membership.
                    if not tokens:
                        result = self.login(f"Editor{number}")
                        assert result.session is not None
                        tokens.append(result.session.token.reveal())
                    return original_membership(*args)

                def change_then_lock(*args: Any) -> Any:
                    # The owner holds the membership here, not yet the target's sessions again.
                    if tokens and not changing:
                        changing.append(threading.Thread(target=self._change_password,
                                                         args=(tokens[0], changed, errors)))
                        changing[0].start()
                        self.wait_until(lambda: not changing[0].is_alive() or self.lock_waiters(),
                                        "the password change")
                    return original_sessions(*args)

                with mock.patch.object(members, "_lock_membership", side_effect=sign_in_then_lock), \
                        mock.patch.object(members, "_lock_target_sessions", side_effect=change_then_lock):
                    try:
                        change(editor)
                    except BaseException as exc:  # noqa: BLE001 - asserted below
                        errors.append(exc)
                    for thread in changing:
                        thread.join(30)
                self.assertEqual(errors, [])
                # A deadlock aborts the password change, which answers unavailable.
                self.assertNotIn(credentials.ChangeOutcome.UNAVAILABLE, [result.outcome for result in changed])
                self.assertEqual(self.live(editor), 0)

    def test_an_operator_removal_ends_a_session_signed_in_after_its_session_lock(self) -> None:
        editor = self.member("Editor", "editor")
        tokens: list[str] = []
        changed: list[Any] = []
        errors: list[BaseException] = []
        changing: list[threading.Thread] = []
        original_sessions = members._lock_target_sessions
        original_create = credentials.create_session

        def sign_in_and_change(*args: Any) -> Any:
            locked = original_sessions(*args)
            # The operator holds the target's sessions here, not yet the membership.
            if not tokens:
                result = self.login("Editor")
                assert result.session is not None
                tokens.append(result.session.token.reveal())
                changing.append(threading.Thread(target=self._change_password, args=(tokens[0], changed, errors)))
                changing[0].start()
                self.assertTrue(holding.wait(10))
            return locked

        holding = threading.Event()

        def create_after_the_operator_waits(*args: Any, **kwargs: Any) -> Any:
            # The password change holds the new session and the user row here.
            holding.set()
            self.wait_until(self.lock_waiters, "the removal")
            return original_create(*args, **kwargs)

        with mock.patch.object(members, "_lock_target_sessions", side_effect=sign_in_and_change), \
                mock.patch.object(credentials, "create_session", side_effect=create_after_the_operator_waits):
            try:
                members.operator_remove_member(self.db, "Editor", self.lib_a)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)
            for thread in changing:
                thread.join(30)
        self.assertEqual(errors, [])
        self.assertNotIn(credentials.ChangeOutcome.UNAVAILABLE, [result.outcome for result in changed])
        self.assertIsNone(self.role(editor))
        self.assertEqual(self.live(editor), 0)

    def test_a_removal_and_an_instance_wide_sign_out_run_one_at_a_time(self) -> None:
        editor = self.member("Editor", "editor")
        target = self.session_for(editor)
        self.run_sql("UPDATE prks.sessions SET id = %s WHERE id = %s", (uuid.UUID(int=0), target.session_id))
        original = members._remove
        errors: list[BaseException] = []

        def end_all() -> None:
            try:
                sessions.end_sessions(self.db, None)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)

        ending = threading.Thread(target=end_all)

        def wait_then_remove(*args: Any) -> None:
            # Authorization holds the asking session; the sign-out locks the older target session first.
            ending.start()
            self.wait_until(lambda: not ending.is_alive() or self.lock_waiters(), "the instance-wide sign-out")
            original(*args)

        with mock.patch.object(members, "_remove", side_effect=wait_then_remove):
            try:
                members.remove_member(self.db, self.owner_ctx, editor)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                errors.append(exc)
            ending.join(30)
        self.assertFalse(ending.is_alive())
        self.assertEqual(errors, [])
        self.assertIsNone(self.role(editor))
        self.assertEqual(self.live(self.owner_id), 0)
