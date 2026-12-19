"""Browser sessions and secret tokens (§9.3; L-ID-1 #626, PR 3/5)."""

from __future__ import annotations

import pickle
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

import psycopg

from backend.domain.identity import sessions
from backend.domain.identity.secret_tokens import LoginDeviceToken, SessionToken
from backend.domain.identity.sessions import SessionConfigError
from tests.pg.identity_fixtures import IdentityTestCase, dst_crossing_idle


class SecretTokenTests(unittest.TestCase):
    def test_tokens_are_256_bit_and_never_print_their_value(self) -> None:
        token = SessionToken.new()
        value = token.reveal()
        self.assertEqual(len(value), 43)
        self.assertEqual(len(token.digest), 32)
        self.assertNotIn(value, repr(token) + str(token) + f"{token}")
        with self.assertRaises(TypeError):
            pickle.dumps(token)
        self.assertNotEqual(SessionToken.new(), token)
        self.assertEqual(SessionToken.parse(value), token)

    def test_parse_refuses_anything_prks_did_not_issue(self) -> None:
        for value in (None, b"x" * 43, "", "x" * 42, "x" * 44, "!" * 43, "x" * 42 + "\n"):
            with self.subTest(value=value):
                self.assertIsNone(SessionToken.parse(value))

    def test_session_and_device_tokens_never_compare_equal(self) -> None:
        value = SessionToken.new().reveal()
        self.assertNotEqual(SessionToken(value), LoginDeviceToken(value))


class LifetimeSettingTests(unittest.TestCase):
    def test_idle_minutes_and_maximum_hours_stay_within_aal2(self) -> None:
        self.assertEqual(
            sessions.lifetime_from_env({}),
            sessions.SessionLifetime(idle=timedelta(hours=1), maximum=timedelta(hours=24)),
        )
        got = sessions.lifetime_from_env({"PRKS_SESSION_IDLE_MINUTES": "15", "PRKS_SESSION_MAX_HOURS": "8"})
        self.assertEqual(got, sessions.SessionLifetime(idle=timedelta(minutes=15), maximum=timedelta(hours=8)))
        for name, longer in (("PRKS_SESSION_IDLE_MINUTES", "61"), ("PRKS_SESSION_MAX_HOURS", "25")):
            for text in ("0", longer, "1.5", "week"):
                with self.subTest(name=name, text=text), self.assertRaises(SessionConfigError):
                    sessions.lifetime_from_env({name: text})

    def test_idle_must_not_outlast_the_maximum(self) -> None:
        with self.assertRaisesRegex(SessionConfigError, "PRKS_SESSION_IDLE_MINUTES must not be longer"):
            sessions.SessionLifetime(idle=timedelta(hours=2), maximum=timedelta(hours=1))


class SessionTests(IdentityTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.library_id = self.library()
        self.user_id = self.user("Owner", library=self.library_id)

    def new(self, lifetime: sessions.SessionLifetime = sessions.DEFAULT_LIFETIME) -> sessions.NewSession:
        return self.db.command(
            lambda tx: sessions.create_session(
                tx, user_id=self.user_id, library_id=self.library_id, lifetime=lifetime
            )
        )

    def row(self, session: sessions.NewSession) -> dict[str, Any]:
        return self.run_sql(
            "SELECT last_used_at, expires_at, revoked_at, expires_at - created_at AS idle "
            "FROM prks.sessions WHERE id = %s",
            (session.session_id,),
        )[0]

    def test_utc_session_setting_on_pooled_connections(self) -> None:
        self.assertEqual(
            self.run_sql("SELECT current_setting('TimeZone') AS zone"),
            [{"zone": "UTC"}],
        )

    def test_create_expiry_is_exact_seconds_even_across_dst(self) -> None:
        now = self.run_sql("SELECT clock_timestamp() AS t")[0]["t"]
        idle = dst_crossing_idle(now)
        with self.in_dst_timezone():
            self.assertEqual(
                self.run_sql("SELECT current_setting('TimeZone') AS zone"),
                [{"zone": "Europe/Berlin"}],
            )
            created = self.new(sessions.SessionLifetime(idle, idle))
        self.assertEqual(self.row(created)["idle"], idle)

    def test_renewal_expiry_is_exact_seconds_even_across_dst(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET last_used_at = now() - interval '2 minutes', "
            "expires_at = now() + interval '5 minutes' WHERE id = %s",
            (created.session_id,),
        )
        now = self.run_sql("SELECT clock_timestamp() AS t")[0]["t"]
        idle = dst_crossing_idle(now)
        with self.in_dst_timezone():
            renewed = sessions.resolve_session(
                self.db, created.token.reveal(), lifetime=sessions.SessionLifetime(idle, idle * 2)
            )
        self.assertIsNotNone(renewed)
        row = self.row(created)
        self.assertEqual(row["expires_at"] - row["last_used_at"], idle)

    def test_create_and_resolve(self) -> None:
        created = self.new()
        self.assertEqual(self.row(created)["idle"], timedelta(hours=1))
        resolved = sessions.resolve_session(self.db, created.token.reveal())
        assert resolved is not None
        self.assertEqual(
            (resolved.session_id, resolved.user_id, resolved.library_id),
            (created.session_id, self.user_id, self.library_id),
        )
        stored = self.run_sql("SELECT token_sha256 FROM prks.sessions")[0]["token_sha256"]
        self.assertEqual(bytes(stored), created.token.digest)

    def test_unknown_and_malformed_cookies_resolve_to_nothing(self) -> None:
        self.new()
        for cookie in (None, "", "garbage", SessionToken.new().reveal()):
            with self.subTest(cookie=cookie):
                self.assertIsNone(sessions.resolve_session(self.db, cookie))

    def test_a_renewed_session_is_not_renewed_again_within_a_minute(self) -> None:
        # Two clock readings in one renewal differ only sometimes: repeat to catch it.
        for attempt in range(50):
            with self.subTest(attempt=attempt):
                created = self.new()
                self.run_sql(
                    "UPDATE prks.sessions SET last_used_at = now() - interval '2 minutes' WHERE id = %s",
                    (created.session_id,),
                )
                self.assertIsNotNone(sessions.resolve_session(self.db, created.token.reveal()))
                renewed = self.row(created)
                self.assertEqual(renewed["expires_at"] - renewed["last_used_at"], timedelta(hours=1))
                self.assertIsNotNone(sessions.resolve_session(self.db, created.token.reveal()))
                self.assertEqual(self.row(created), renewed)

    def test_a_session_in_use_outlives_a_one_minute_idle_limit(self) -> None:
        lifetime = sessions.SessionLifetime(idle=timedelta(minutes=1), maximum=timedelta(hours=1))
        created = self.new(lifetime)
        for _ in range(3):  # each use is 40 seconds after the last: never idle for a minute
            self.run_sql(
                "UPDATE prks.sessions SET last_used_at = last_used_at - interval '40 seconds', "
                "expires_at = expires_at - interval '40 seconds', "
                "created_at = created_at - interval '40 seconds' WHERE id = %s",
                (created.session_id,),
            )
            self.assertIsNotNone(sessions.resolve_session(self.db, created.token.reveal(), lifetime=lifetime))
            row = self.row(created)
            self.assertEqual(row["expires_at"] - row["last_used_at"], timedelta(minutes=1))
            left = self.run_sql("SELECT expires_at - now() AS left FROM prks.sessions WHERE id = %s",
                                (created.session_id,))[0]["left"]
            self.assertGreater(left, timedelta(seconds=50))

    def test_use_slides_the_expiry_at_most_once_a_minute(self) -> None:
        created = self.new()
        before = self.row(created)
        sessions.resolve_session(self.db, created.token.reveal())
        self.assertEqual(self.row(created), before)  # used within a minute: no write
        self.run_sql(
            "UPDATE prks.sessions SET last_used_at = now() - interval '30 minutes', "
            "expires_at = now() + interval '30 minutes' WHERE id = %s",
            (created.session_id,),
        )
        renewed = sessions.resolve_session(self.db, created.token.reveal())
        assert renewed is not None
        after = self.row(created)
        self.assertGreater(after["expires_at"], before["expires_at"])  # type: ignore[operator]
        self.assertEqual(renewed.expires_at, after["expires_at"])
        remaining = self.run_sql(
            "SELECT expires_at - now() AS left FROM prks.sessions WHERE id = %s", (created.session_id,)
        )[0]["left"]
        self.assertGreater(remaining, timedelta(minutes=59))

    def test_a_configured_idle_period_is_used(self) -> None:
        lifetime = sessions.SessionLifetime(idle=timedelta(minutes=30), maximum=timedelta(hours=2))
        created = self.new(lifetime)
        self.assertEqual(self.row(created)["idle"], timedelta(minutes=30))
        self.run_sql(
            "UPDATE prks.sessions SET last_used_at = now() - interval '2 minutes' WHERE id = %s",
            (created.session_id,),
        )
        sessions.resolve_session(self.db, created.token.reveal(), lifetime=lifetime)
        left = self.run_sql(
            "SELECT expires_at - now() AS left FROM prks.sessions WHERE id = %s", (created.session_id,)
        )[0]["left"]
        self.assertLessEqual(left, timedelta(minutes=30))

    def test_expired_sessions_are_refused_and_not_renewed(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET expires_at = now() - interval '1 second', "
            "last_used_at = now() - interval '31 days' WHERE id = %s",
            (created.session_id,),
        )
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()))
        self.assertLess(self.row(created)["expires_at"], self.run_sql("SELECT now() AS n")[0]["n"])  # type: ignore[operator]

    def test_sign_out_revokes(self) -> None:
        created = self.new()
        other = self.new()
        revoked = sessions.revoke_session(self.db, created.token.reveal())
        self.assertTrue(revoked is not None and revoked.live)
        self.assertFalse(sessions.revoke_session(self.db, created.token.reveal()))
        self.assertFalse(sessions.revoke_session(self.db, "garbage"))
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()))
        self.assertIsNotNone(sessions.resolve_session(self.db, other.token.reveal()))

    def test_signing_out_of_an_expired_or_disabled_session_revokes_it_as_not_live(self) -> None:
        expired, idle, disabled = self.new(), self.new(), self.new()
        self.run_sql("UPDATE prks.sessions SET expires_at = now() - interval '1 second' WHERE id = %s",
                     (expired.session_id,))
        self.run_sql("UPDATE prks.sessions SET last_used_at = now() - interval '30 days' WHERE id = %s",
                     (idle.session_id,))
        for created in (expired, idle):
            revoked = sessions.revoke_session(self.db, created.token.reveal())
            self.assertEqual(revoked.live if revoked else None, False)
        self.run_sql("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (self.user_id,))
        revoked = sessions.revoke_session(self.db, disabled.token.reveal())
        self.assertEqual(revoked.live if revoked else None, False)
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL"), [{"n": 0}])

    def test_revoke_every_session_of_a_user(self) -> None:
        first, second = self.new(), self.new()
        self.assertEqual(self.db.command(lambda tx: sessions.revoke_user_sessions(tx, self.user_id)), 2)
        for created in (first, second):
            self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()))

    def test_a_disabled_user_or_a_removed_membership_ends_the_session(self) -> None:
        created = self.new()
        self.run_sql("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (self.user_id,))
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()))
        self.run_sql("UPDATE prks.users SET disabled_at = NULL WHERE id = %s", (self.user_id,))
        self.assertIsNotNone(sessions.resolve_session(self.db, created.token.reveal()))
        self.run_sql("DELETE FROM prks.library_memberships WHERE user_id = %s", (self.user_id,))
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions"), [{"n": 0}])

    def test_a_session_needs_a_membership(self) -> None:
        from backend.db.errors import DatabaseError

        with self.assertRaises(DatabaseError):
            self.db.command(
                lambda tx: sessions.create_session(tx, user_id=self.user_id, library_id=self.library())
            )

    def test_concurrent_use_and_sign_out(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET last_used_at = now() - interval '2 minutes' WHERE id = %s",
            (created.session_id,),
        )
        db = self.open_db(pool_max=12)
        barrier = threading.Barrier(11)
        errors: list[BaseException] = []

        def use() -> None:
            barrier.wait()
            try:
                sessions.resolve_session(db, created.token.reveal())
            except BaseException as exc:  # noqa: BLE001 - recorded for the assertion
                errors.append(exc)

        def sign_out() -> None:
            barrier.wait()
            sessions.revoke_session(db, created.token.reveal())

        threads = [threading.Thread(target=use) for _ in range(10)] + [threading.Thread(target=sign_out)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        self.assertEqual(errors, [])
        self.assertIsNotNone(self.row(created)["revoked_at"])
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()))

    def test_the_identity_prune_job_deletes_ended_rows_in_batches_and_keeps_live_ones(self) -> None:
        from unittest import mock

        from backend.domain.identity import cleanup
        from backend.jobs import queue
        from backend.jobs.handlers import HandlerRegistry
        from backend.jobs.runner import run_job

        live = self.new()
        ended = [self.new() for _ in range(3)]
        self.run_sql("UPDATE prks.sessions SET expires_at = now() - interval '1 second' WHERE id = ANY(%s)",
                     ([e.session_id for e in ended[:2]],))
        sessions.revoke_session(self.db, ended[2].token.reveal())
        self.run_sql("INSERT INTO prks.session_ceremonies (session_id, purpose, challenge, expires_at)"
                     " VALUES (%s, 'step_up', %s, now() + interval '5 minutes')", (ended[0].session_id, b"c" * 32))
        for n, (created, expires) in enumerate((("10 minutes", "5 minutes"), ("1 minute", "-4 minutes"))):
            self.run_sql("INSERT INTO prks.pending_sign_ins (token_sha256, user_id, challenge, password_hash,"
                         " gating_key, created_at, expires_at) VALUES (%s, %s, %s, 'x', 'acct:owner',"
                         " now() - %s::interval, now() - %s::interval)",
                         (bytes([n]) * 32, self.user_id, b"c" * 32, created, expires))
        for n, age in enumerate(("366 days", "367 days", "1 day")):
            self.run_sql("INSERT INTO prks.login_device_tokens (token_sha256, user_id, created_at, last_used_at)"
                         " VALUES (%s, %s, now() - %s::interval, now() - %s::interval)",
                         (bytes([n + 10]) * 32, self.user_id, age, age))
        for key, age in (("ip:192.0.2.1", "25 hours"), ("acct:owner", "2 days"), ("dev:ab", "1 minute")):
            self.run_sql("INSERT INTO prks.login_attempts (key, attempts, window_start)"
                         " VALUES (%s, 3, now() - %s::interval)", (key, age))
        for n, (kind, age) in enumerate((("passkey_added", "91 days"), ("new_device", "100 days"),
                                         ("password_changed", "89 days"))):
            self.run_sql("INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
                         " VALUES (%s, %s, 1, now() - %s::interval, now() - %s::interval, %s)",
                         (self.user_id, kind, age, age, n + 1))
        job_id = self.db.command(lambda tx: queue.enqueue(tx, cleanup.KIND, dedupe_key=cleanup.KIND,
                                                          singleton_key=cleanup.KIND))
        job = queue.claim(self.db, "test-worker")
        assert job is not None and job.id == job_id
        registry = HandlerRegistry()
        registry.register(cleanup.KIND, cleanup.prune_identity)
        limits: list[tuple[str, int]] = []

        def spy(step: Any) -> Any:
            def counted(tx: Any, limit: int) -> Any:
                limits.append((step.__name__, limit))
                return step(tx, limit)
            return counted

        with mock.patch.object(cleanup, "BATCH", 2), \
                mock.patch.object(cleanup, "_STEPS", tuple(spy(step) for step in cleanup._STEPS)):
            self.assertEqual(run_job(self.db, job, registry=registry, lease=timedelta(minutes=1)).value, "succeeded")
        self.assertEqual({limit for _name, limit in limits}, {2})
        self.assertEqual({name for name, _limit in limits},
                         {"prune_sessions", "prune_pending_sign_ins", "prune_device_tokens", "prune_windows",
                          "prune_notices"})
        self.assertEqual([r["id"] for r in self.run_sql("SELECT id FROM prks.sessions")], [live.session_id])
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.session_ceremonies")[0]["n"], 0)
        self.assertEqual([bytes(r["token_sha256"]) for r in self.run_sql(
            "SELECT token_sha256 FROM prks.pending_sign_ins")], [bytes([1]) * 32])
        self.assertEqual([bytes(r["token_sha256"]) for r in self.run_sql(
            "SELECT token_sha256 FROM prks.login_device_tokens")], [bytes([12]) * 32])
        self.assertEqual([r["key"] for r in self.run_sql("SELECT key FROM prks.login_attempts")], ["dev:ab"])
        # The waiting sign-in that timed out is a notice to its account.
        self.assertEqual(self.run_sql("SELECT kind, count FROM prks.account_notices ORDER BY kind"),
                         [{"kind": "password_changed", "count": 1}, {"kind": "second_step_missed", "count": 1}])
        self.assertEqual(self.run_sql("SELECT progress FROM prks.jobs WHERE id = %s", (job_id,))[0]["progress"],
                         {"deleted": 3 + 1 + 2 + 2 + 2})

    def test_prune_deletes_expired_and_revoked_sessions_only(self) -> None:
        live, expired, revoked = self.new(), self.new(), self.new()
        self.run_sql(
            "UPDATE prks.sessions SET expires_at = now() - interval '1 second' WHERE id = %s",
            (expired.session_id,),
        )
        sessions.revoke_session(self.db, revoked.token.reveal())
        self.assertEqual(self.db.command(lambda tx: sessions.prune_sessions(tx, 1)), (1, 1))
        self.assertEqual(self.db.command(lambda tx: sessions.prune_sessions(tx, 10)), (1, 1))
        left = self.run_sql("SELECT id FROM prks.sessions")
        self.assertEqual([row["id"] for row in left], [live.session_id])

    def test_renewal_never_passes_the_maximum_lifetime(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET created_at = now() - interval '23 hours 30 minutes', "
            "last_used_at = now() - interval '2 minutes' WHERE id = %s",
            (created.session_id,),
        )
        renewed = sessions.resolve_session(self.db, created.token.reveal())
        assert renewed is not None
        row = self.run_sql(
            "SELECT expires_at, created_at + interval '24 hours' AS cap FROM prks.sessions WHERE id = %s",
            (created.session_id,),
        )[0]
        self.assertEqual(row["expires_at"], row["cap"])
        self.assertEqual(renewed.expires_at, row["cap"])

    def test_a_session_past_the_maximum_is_refused_even_when_used(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET created_at = now() - interval '24 hours 1 second' WHERE id = %s",
            (created.session_id,),
        )
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()))

    def test_a_lower_maximum_ends_older_sessions_at_once(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET created_at = now() - interval '3 hours' WHERE id = %s",
            (created.session_id,),
        )
        shorter = sessions.SessionLifetime(idle=timedelta(hours=1), maximum=timedelta(hours=2))
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal(), lifetime=shorter))
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()), "a higher maximum revived it")

    def test_a_shorter_idle_limit_ends_a_session_made_under_a_longer_one(self) -> None:
        shorter = sessions.SessionLifetime(idle=timedelta(minutes=30), maximum=timedelta(hours=24))
        sessions.apply_lifetime(self.db, shorter)
        created = self.new()  # by a process that still has the longer idle limit
        self.run_sql(
            "UPDATE prks.sessions SET last_used_at = now() - interval '45 minutes' WHERE id = %s",
            (created.session_id,),
        )
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal(), lifetime=shorter))
        stored = self.run_sql(
            "SELECT expires_at <= last_used_at + interval '30 minutes' AS capped FROM prks.sessions WHERE id = %s",
            (created.session_id,),
        )[0]["capped"]
        self.assertTrue(stored)
        self.assertIsNone(sessions.resolve_session(self.db, created.token.reveal()), "a longer idle limit revived it")

    def test_a_start_stores_the_configured_limits_in_every_session(self) -> None:
        old, idle, fresh = self.new(), self.new(), self.new()
        self.run_sql("UPDATE prks.sessions SET created_at = now() - interval '3 hours' WHERE id = %s",
                     (old.session_id,))
        self.run_sql("UPDATE prks.sessions SET last_used_at = now() - interval '45 minutes' WHERE id = %s",
                     (idle.session_id,))
        shorter = sessions.SessionLifetime(idle=timedelta(minutes=30), maximum=timedelta(hours=2))
        self.assertEqual(sessions.apply_lifetime(self.db, shorter), 3)
        self.assertEqual(sessions.apply_lifetime(self.db, sessions.DEFAULT_LIFETIME), 0)
        for ended in (old, idle):
            self.assertIsNone(sessions.resolve_session(self.db, ended.token.reveal()))
        resolved = sessions.resolve_session(self.db, fresh.token.reveal())
        assert resolved is not None
        self.assertLessEqual(resolved.expires_at - datetime.now(timezone.utc), timedelta(minutes=30))

    def test_the_reported_expiry_honours_a_lower_maximum(self) -> None:
        created = self.new()
        self.run_sql(
            "UPDATE prks.sessions SET created_at = now() - interval '100 minutes' WHERE id = %s",
            (created.session_id,),
        )
        shorter = sessions.SessionLifetime(idle=timedelta(hours=1), maximum=timedelta(hours=2))
        resolved = sessions.resolve_session(self.db, created.token.reveal(), lifetime=shorter)
        assert resolved is not None
        cap = self.run_sql(
            "SELECT created_at + interval '2 hours' AS cap FROM prks.sessions WHERE id = %s",
            (created.session_id,),
        )[0]["cap"]
        self.assertEqual(resolved.expires_at, cap)

    def test_a_lower_maximum_is_stored_for_authorization_on_the_next_use(self) -> None:
        created = self.new()  # used just now, so no idle renewal is due
        self.run_sql(
            "UPDATE prks.sessions SET created_at = now() - interval '90 minutes', "
            "expires_at = now() + interval '1 hour' WHERE id = %s",
            (created.session_id,),
        )
        shorter = sessions.SessionLifetime(idle=timedelta(hours=1), maximum=timedelta(hours=2))
        self.assertIsNotNone(sessions.resolve_session(self.db, created.token.reveal(), lifetime=shorter))
        stored = self.run_sql(
            "SELECT expires_at <= created_at + interval '2 hours' AS capped FROM prks.sessions WHERE id = %s",
            (created.session_id,),
        )[0]["capped"]
        self.assertTrue(stored)

    def assert_locks_sessions_in_id_order(self, operation: Callable[[], object], expire: bool) -> None:
        first, second = self.new(), self.new()  # ids follow creation order
        # A new row version for the first session puts the second one first in a heap scan.
        self.run_sql("UPDATE prks.sessions SET last_used_at = last_used_at WHERE id = %s", (first.session_id,))
        if expire:
            self.run_sql("UPDATE prks.sessions SET expires_at = now() - interval '1 second'")
        waiting = ("SELECT count(*) AS n FROM pg_locks WHERE NOT granted"
                   " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")
        conninfo = self.harness.fixture_conninfo(self.name)
        with psycopg.connect(conninfo, autocommit=True) as blocker, psycopg.connect(conninfo) as probe:
            blocker.execute("BEGIN")
            blocker.execute("SELECT 1 FROM prks.sessions WHERE id = %s FOR NO KEY UPDATE", (first.session_id,))
            worker = threading.Thread(target=operation)
            worker.start()
            deadline = time.monotonic() + 30
            while self.run_sql(waiting)[0]["n"] == 0:
                self.assertLess(time.monotonic(), deadline, "the operation never waited for the first session")
                time.sleep(0.01)
            try:
                probe.execute("SELECT 1 FROM prks.sessions WHERE id = %s FOR NO KEY UPDATE NOWAIT",
                              (second.session_id,))
            except psycopg.errors.LockNotAvailable:
                self.fail("the operation locked a later session before the first one")
            finally:
                probe.rollback()
                blocker.execute("ROLLBACK")
                worker.join(30)

    def test_a_start_locks_sessions_in_id_order(self) -> None:
        shorter = sessions.SessionLifetime(idle=timedelta(hours=1), maximum=timedelta(hours=2))
        self.assert_locks_sessions_in_id_order(lambda: sessions.apply_lifetime(self.db, shorter), expire=False)

    def test_pruning_locks_sessions_in_id_order(self) -> None:
        self.assert_locks_sessions_in_id_order(lambda: self.db.command(lambda tx: sessions.prune_sessions(tx, 100)), expire=True)

    def test_end_sessions_of_one_account_or_all(self) -> None:
        other_user = self.user("Reader", library=self.library_id)
        mine = self.new()
        theirs = self.db.command(
            lambda tx: sessions.create_session(tx, user_id=other_user, library_id=self.library_id)
        )
        self.assertIsNone(sessions.end_sessions(self.db, "nobody"))
        self.assertEqual(sessions.end_sessions(self.db, "OWNER"), sessions.EndedSessions(self.user_id, 1))
        self.assertIsNone(sessions.resolve_session(self.db, mine.token.reveal()))
        self.assertIsNotNone(sessions.resolve_session(self.db, theirs.token.reveal()))
        self.assertEqual(sessions.end_sessions(self.db, "owner"), sessions.EndedSessions(self.user_id, 0))
        self.assertEqual(sessions.end_sessions(self.db, None), sessions.EndedSessions(None, 1))
        self.assertIsNone(sessions.resolve_session(self.db, theirs.token.reveal()))

    def test_end_sessions_counts_only_live_sessions(self) -> None:
        expired, live = self.new(), self.new()
        self.run_sql("UPDATE prks.sessions SET expires_at = now() - interval '1 day' WHERE id = %s",
                     (expired.session_id,))
        ended = sessions.end_sessions(self.db, "owner")
        self.assertEqual(ended.count if ended else None, 1)
        self.assertIsNone(sessions.resolve_session(self.db, live.token.reveal()))
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL"), [{"n": 0}])
