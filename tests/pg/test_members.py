"""Accounts and Library membership commands (#1791; ``backend/domain/identity/members.py``)."""

from __future__ import annotations

import threading
import uuid
from typing import Any
from unittest import mock

from backend.domain.identity import members, setup_codes
from backend.domain.identity.authorization import Capability, Refusal
from backend.domain.identity.library_scope import library_command
from backend.domain.identity.members import MemberRefused
from backend.domain.identity.request_context import RequestContext
from backend.domain.request_outcomes import RequestKey
from tests.pg.identity_fixtures import PASSWORD
from tests.pg.scope_fixtures import Paused, ScopeTestCase, bump

NEW_PASSWORD = "a long unremarkable sentence of words"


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
            "UNION ALL SELECT 'c', user_id || encode(token_sha256, 'hex') FROM prks.password_setup_codes "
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
                lambda: members.new_setup_code(self.db, ctx, self.owner_id),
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
        new = members.new_setup_code(self.db, self.owner_ctx, user_id)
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

        reset = members.new_setup_code(self.db, self.owner_ctx, user_id)
        self.assertEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,)), password)
        self.assertEqual((self.live(user_id), self.device_count(user_id)), (1, 1))

        self.assertEqual(setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD + " again").outcome,
                         setup_codes.SetOutcome.SET)
        self.assertNotEqual(self.run_sql("SELECT password_hash FROM prks.users WHERE id = %s", (user_id,)), password)
        self.assertEqual((self.live(user_id), self.device_count(user_id)), (0, 0))
        self.assertEqual(setup_codes.set_password(self.db, reset.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def test_an_owner_issues_no_code_for_their_own_account(self) -> None:
        before = self.state()
        self.refused("own_account", lambda: members.new_setup_code(self.db, self.owner_ctx, self.owner_id))
        self.assertEqual(self.state(), before)

    def test_joining_another_library_deletes_the_outstanding_code(self) -> None:
        _, issued = self.created()
        self.assertTrue(members.operator_add_member(self.db, "Alice", self.lib_b, "reader"))
        self.assertEqual(setup_codes.set_password(self.db, issued.code.reveal(), NEW_PASSWORD).outcome,
                         setup_codes.SetOutcome.CODE_INVALID)

    def test_an_expired_code_and_a_refused_password(self) -> None:
        user_id, issued = self.created()
        refused = setup_codes.set_password(self.db, issued.code.reveal(), "Alice")
        self.assertEqual((refused.outcome, refused.refusal),
                         (setup_codes.SetOutcome.PASSWORD_REFUSED, "password_too_short"))
        self.run_sql("UPDATE prks.password_setup_codes SET created_at = now() - interval '4 days', "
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
        self.refused("account_shared", lambda: members.new_setup_code(self.db, self.owner_ctx, user_id))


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
            lambda: members.new_setup_code(self.db, self.owner_ctx, other),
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
