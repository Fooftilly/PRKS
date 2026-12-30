"""Ledger outcomes for every registered sync operation on PostgreSQL.

:mod:`tests.pg.sync_ledger_cases` builds, per operation, an envelope that
applies a change and, where the family has them, one that applies none and
one that is refused. Each test here sends them and compares the database
before and after: every ``prks`` and ``derived`` table by row contents,
revisions by value (a scope with no row is at 0), the ledger by row and the
devices by id and user.

The precedence ``process_operation`` keeps, pinned by
:class:`PrecedenceTests`:

1. envelope and payload validation, with no database;
2. the job actor (no user) refusal;
3. the ledger lookup: read-authorized, not fenced by epoch, so a stored
   ``op_id`` replays for a reader, in maintenance and after a restore;
4. edit authorization, then maintenance, then the epoch;
5. device registration (a user's first operation from a ``device_id``);
6. the claim, then ``WORK_MERGED``, then dependencies, then the handler.
"""

from __future__ import annotations

import functools
import io
import json
import re
import threading
import unittest
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional
from unittest import mock

from backend.db.errors import ConstraintViolationError
from backend.domain.identity import sessions
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.request_context import RequestContext
from backend.domain.entity_ids import generate
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.organization import folders, links
from backend.domain.people import groups as people_groups, roles
from backend.domain.processing import commands as processing
from backend.domain.research import concepts
from backend.storage.objects import LocalFilesystemStorage
from backend.sync import envelope as rules
from backend.sync import protocol
from backend.sync.families import Environment, Result
from tests import works_fixtures
from tests.pg.facade_context import provision_actor
from tests.pg.harness import instance_scope
from tests.pg.sync_ledger_cases import BY_OPERATION, CASES, REFUSALS, Builder, Case, Envelope, World, unique
from tests.pg.test_tags import OrganizationTestCase
from tests.pg.test_works_sync import SyncTestCase

Rows = dict[str, Counter[str]]
Revisions = dict[tuple[str, str, str], int]

# Compared on their own: the ledger by row, revisions by value, devices by id and user.
_APART = frozenset({"sync_operations", "entity_revisions", "devices"})
_NOW = datetime(2026, 9, 11, 10, tzinfo=timezone.utc)
_SCHEMA = Path(__file__).resolve().parents[2] / "backend" / "db" / "schema"


def schema_tables() -> frozenset[str]:
    """Every table of the schema: ``prks`` ones by bare name, others qualified."""
    text = "".join(path.read_text(encoding="utf-8") for path in sorted(_SCHEMA.glob("*.sql")))
    return frozenset(name if schema == "prks" else f"{schema}.{name}"
                     for schema, name in re.findall(r"CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?([a-z_]+)\.([a-z_]+)", text))


@dataclass(frozen=True)
class State:
    rows: Rows
    revisions: Revisions
    ledger: dict[str, str]
    devices: dict[tuple[str, str], str]


@dataclass(frozen=True)
class Effect:
    tables: frozenset[str]
    moved: dict[tuple[str, str, str], tuple[int, int]]
    """Each revision that changed, by ``(library_id, scope_type, scope_id)``."""
    new_ledger: frozenset[str]
    changed_ledger: frozenset[str]
    devices: frozenset[tuple[str, str]]
    """Each added, changed or removed device, as ``(device_id, user_id)``."""

    @property
    def empty(self) -> bool:
        return not (self.tables or self.moved or self.new_ledger or self.changed_ledger or self.devices)


class LedgerTestCase(SyncTestCase, OrganizationTestCase):  # pyright: ignore[reportIncompatibleMethodOverride]  # MRO picks the first base
    def setUp(self) -> None:
        super().setUp()
        self.env = Environment(storage=works_fixtures.objects(self.storage))
        names = sorted(self.catalog_tables() - _APART)
        self._rows_sql = " UNION ALL ".join(
            f"SELECT '{name}' AS t, md5(x::text) AS h FROM {name if '.' in name else 'prks.' + name} x"
            for name in names)

    # -- observation -------------------------------------------------------------

    def catalog_tables(self) -> frozenset[str]:
        """Every table of the migrated database, named as :func:`schema_tables` names them."""
        rows = self.sql("SELECT table_schema, table_name FROM information_schema.tables"
                        " WHERE table_schema IN ('prks', 'derived') AND table_type = 'BASE TABLE'")
        return frozenset(row["table_name"] if row["table_schema"] == "prks"
                         else f"{row['table_schema']}.{row['table_name']}" for row in rows)

    def library_state(self) -> State:
        def read(tx: Any) -> tuple[list[dict[str, Any]], ...]:
            instance_scope(tx)
            return tuple(tx.execute(query).fetchall() for query in (
                self._rows_sql,
                "SELECT library_id, scope_type, scope_id, revision FROM prks.entity_revisions",
                "SELECT op_id::text AS op_id, md5(x::text) AS h FROM prks.sync_operations x",
                "SELECT id::text AS id, user_id, md5(x::text) AS h FROM prks.devices x",
            ))

        found, revision_rows, ledger_rows, device_rows = self.db.command(read)
        rows: Rows = {}
        for row in found:
            rows.setdefault(row["t"], Counter())[row["h"]] += 1
        revisions = {(row["library_id"], row["scope_type"], row["scope_id"]): int(row["revision"])
                     for row in revision_rows}
        ledger = {row["op_id"]: row["h"] for row in ledger_rows}
        devices = {(row["id"], row["user_id"]): row["h"] for row in device_rows}
        return State(rows, revisions, ledger, devices)

    def effect(self, before: State, after: State) -> Effect:
        tables = frozenset(name for name in set(before.rows) | set(after.rows)
                           if before.rows.get(name, Counter()) != after.rows.get(name, Counter()))
        moved = {key: (before.revisions.get(key, 0), after.revisions.get(key, 0))
                 for key in set(before.revisions) | set(after.revisions)
                 if before.revisions.get(key, 0) != after.revisions.get(key, 0)}
        devices = frozenset(device for device in set(before.devices) | set(after.devices)
                            if before.devices.get(device) != after.devices.get(device))
        return Effect(tables, moved, frozenset(set(after.ledger) - set(before.ledger)),
                      frozenset(op for op in before.ledger if after.ledger.get(op) != before.ledger[op]),
                      devices)

    def observe(self, call: Callable[..., Any], *args: Any) -> tuple[Any, Effect]:
        """``call(*args)``'s answer (or the refusal it raised) and what it changed."""
        before = self.library_state()
        try:
            answer: Any = call(*args)
        except AccessRefused as refused:
            answer = refused
        return answer, self.effect(before, self.library_state())

    def stored(self, op_id: str) -> dict[str, Any]:
        rows = self.sql("SELECT op_id::text AS op_id, library_id, user_id, status, http_status, result"
                        " FROM prks.sync_operations WHERE op_id = %s", (op_id,))
        self.assertEqual(len(rows), 1, op_id)
        return rows[0]

    def ledgered(self, data: Envelope, answer: Result) -> Result:
        """What a replay of ``data`` answers after it first answered ``answer``."""
        if answer[1]["code"] == "WORK_MERGED":
            return answer  # decided before the handler, and ledgered whole
        op = rules.normalize_envelope(data)
        return answer[0], protocol._HANDLERS[op["operation"]].ledgered(op, answer[1])

    # -- actors and Library state --------------------------------------------------

    def context_for(self, user_id: str, role: Optional[str], *, device: Optional[uuid.UUID] = None,
                    library_id: Optional[str] = None) -> RequestContext:
        """A signed-in context of ``user_id`` in this or ``library_id``'s Library (joined as ``role`` unless None)."""
        library_id = library_id or self.actor.library_id
        if role is not None:
            self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, %s)",
                     (library_id, user_id, role))
        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=user_id, library_id=library_id))
        valid = sessions.resolve_session(self.db, new.token.reveal())
        assert valid is not None
        return RequestContext.for_session(valid, epoch=1, device_id=device)

    def member(self, role: str) -> RequestContext:
        other = provision_actor(self.db, name="Member", role="owner")
        return self.context_for(other.user_id, role, device=other.device_id)

    def signed_out(self) -> RequestContext:
        ctx = self.context_for(self.actor.user_id, None, device=self.actor.device_id)
        self.sql("DELETE FROM prks.sessions WHERE id = %s", (ctx.session_id,))
        return ctx

    def job(self) -> RequestContext:
        return RequestContext.for_admin(library_id=self.actor.library_id, epoch=1)

    def set_library(self, **values: Any) -> None:
        for column, value in values.items():
            self.sql(f"UPDATE prks.libraries SET {column} = %s WHERE id = %s", (value, self.actor.library_id))

    def in_maintenance(self, data: Envelope, ctx: Optional[RequestContext] = None) -> Any:
        self.set_library(maintenance="restore")
        try:
            return self.send(data, ctx)
        finally:
            self.set_library(maintenance=None)

    def after_restore(self, data: Envelope, ctx: Optional[RequestContext] = None) -> Any:
        self.set_library(epoch=2)
        try:
            return self.send(data, ctx)
        finally:
            self.set_library(epoch=1)

    def world(self) -> World:
        return World(self)

    def cases(self, kind: str) -> list[tuple[Case, Builder]]:
        return [(case, getattr(case, kind)) for case in CASES if getattr(case, kind) is not None]

    # -- shared assertions ---------------------------------------------------------

    def assert_untouched(self, effect: Effect) -> None:
        self.assertTrue(effect.empty, effect)

    def assert_one_ledger_row(self, data: Envelope, answer: Result, effect: Effect) -> None:
        op_id = rules.normalize_envelope(data)["op_id"]
        self.assertEqual((effect.new_ledger, effect.changed_ledger), (frozenset({op_id}), frozenset()))
        row = self.stored(op_id)
        status, ledgered = self.ledgered(data, answer)
        self.assertEqual((row["status"], row["http_status"], row["result"]),
                         (ledgered["code"], status, ledgered))
        self.assertEqual((row["library_id"], row["user_id"]), (self.actor.library_id, self.actor.user_id))
        self.assertEqual(effect.devices, frozenset())


def _malformed_payload(data: Envelope) -> Envelope:
    return dict(data, payload={**data["payload"], "unexpected": True})


class RegistryTests(unittest.TestCase):
    """The cases cover the protocol, and declare only what exists."""

    def test_every_operation_has_exactly_one_case(self) -> None:
        self.assertEqual(len(BY_OPERATION), len(CASES))
        self.assertEqual(set(BY_OPERATION), set(protocol.supported_operations()))

    def test_declared_tables_exist_and_exclude_what_is_compared_apart(self) -> None:
        tables = schema_tables()
        for case in CASES:
            with self.subTest(operation=case.operation):
                self.assertLessEqual(case.writes, tables - _APART)
                self.assertTrue(case.writes)

    def test_only_these_families_lack_an_answer(self) -> None:
        self.assertEqual({case.operation for case in CASES if case.unchanged is None}, {"MERGE_TAG", "MERGE_WORKS"})
        self.assertEqual({case.operation for case in CASES if case.refused is None},
                         {"CREATE_PLAYLIST", "DELETE_PLAYLIST", "CREATE_PERSON", "DELETE_PERSON_GROUP",
                          "CREATE_POSITION", "DELETE_PASSAGE", "CREATE_PROJECT", "DELETE_PROJECT",
                          "DELETE_PROJECT_QUESTION", "DELETE_PROJECT_LINK", "CREATE_NOTE", "DELETE_NOTE"})
        self.assertEqual(set(REFUSALS), {case.operation for case in CASES if case.refused is not None})

    def test_every_retry_constraint_has_a_race(self) -> None:
        declared = {(name, constraint) for name, handler in protocol._HANDLERS.items()
                    for constraint in handler.retry_constraints}
        self.assertEqual(declared, set(RaceTests.RACES))


class OutcomeTests(LedgerTestCase):
    """The outcome classes, for every operation."""

    def test_a_malformed_envelope_or_payload_writes_nothing_and_burns_no_op_id(self) -> None:
        for case, build in self.cases("change"):
            data = build(self.world())
            for name, bad in (("envelope", dict(data, payload=[])), ("payload", _malformed_payload(data))):
                with self.subTest(operation=case.operation, malformed=name):
                    answer, effect = self.observe(self.send, bad)
                    self.assertEqual(answer[0], 400)
                    self.assertIn(answer[1]["code"], protocol.REFUSAL_CODES)
                    self.assert_untouched(effect)
            with self.subTest(operation=case.operation, then="the same op_id applies"):
                self.assertEqual(self.send(data)[1]["code"], "ACKNOWLEDGED")

    def test_an_access_refusal_writes_nothing(self) -> None:
        reader, signed_out, job = self.member("reader"), self.signed_out(), self.job()
        refusals: list[tuple[str, Refusal, Callable[[Envelope], Any]]] = [
            ("job actor", Refusal.FORBIDDEN, lambda data: self.send(data, job)),
            ("signed out", Refusal.NOT_AUTHENTICATED, lambda data: self.send(data, signed_out)),
            ("reader", Refusal.FORBIDDEN, lambda data: self.send(data, reader)),
            ("maintenance", Refusal.MAINTENANCE, self.in_maintenance),
            ("restored epoch", Refusal.LIBRARY_EPOCH_CHANGED, self.after_restore),
        ]
        for case, build in self.cases("change"):
            data = build(self.world())
            for name, refusal, send in refusals:
                with self.subTest(operation=case.operation, refusal=name):
                    answer, effect = self.observe(send, data)
                    self.assertIsInstance(answer, AccessRefused)
                    self.assertIs(answer.refusal, refusal)
                    self.assert_untouched(effect)
            with self.subTest(operation=case.operation, then="the same op_id applies"):
                self.assertEqual(self.send(data)[1]["code"], "ACKNOWLEDGED")

    def test_an_unsatisfied_dependency_writes_nothing_and_a_later_send_applies(self) -> None:
        for case, build in self.cases("change"):
            with self.subTest(operation=case.operation):
                w = self.world()
                data = build(w)
                dependency = w.op("MARK_WORK_OPENED", w.work(), {})
                waiting = dict(data, depends_on=[dependency["op_id"]])
                answer, effect = self.observe(self.send, waiting)
                self.assertEqual(answer, (400, {"code": "UNSATISFIED_DEPENDENCY"}))
                self.assert_untouched(effect)
                w.acked(dependency)
                self.assertEqual(self.send(waiting)[1]["code"], "ACKNOWLEDGED")

    def test_a_terminal_refusal_ledgers_its_answer_and_changes_nothing(self) -> None:
        for case, build in self.cases("refused"):
            with self.subTest(operation=case.operation):
                data = build(self.world())
                answer, effect = self.observe(self.send, data)
                self.assertNotIsInstance(answer, AccessRefused)
                self.assertEqual((answer[0], answer[1]["code"]), REFUSALS[case.operation], answer)
                self.assertEqual((effect.tables, effect.moved), (frozenset(), {}))
                self.assert_one_ledger_row(data, answer, effect)

    def test_an_application_without_a_change_ledgers_and_changes_nothing(self) -> None:
        for case, build in self.cases("unchanged"):
            with self.subTest(operation=case.operation):
                data = build(self.world())
                answer, effect = self.observe(self.send, data)
                self.assertNotIsInstance(answer, AccessRefused)
                self.assertEqual((answer[0], answer[1]["code"]), (200, "ACKNOWLEDGED"), answer)
                self.assertIs(answer[1].get("changed", False), False)
                self.assertEqual((effect.tables, effect.moved), (frozenset(), {}))
                self.assert_one_ledger_row(data, answer, effect)

    def test_a_change_writes_only_declared_tables_and_advances_exactly_the_declared_scopes(self) -> None:
        for case, build in self.cases("change"):
            with self.subTest(operation=case.operation):
                data = build(self.world())
                answer, effect = self.observe(self.send, data)
                self.assertNotIsInstance(answer, AccessRefused)
                self.assertEqual((answer[0], answer[1]["code"]), (200, "ACKNOWLEDGED"), answer)
                self.assertIs(answer[1].get("changed", True), True)
                self.assertTrue(effect.tables)
                self.assertLessEqual(effect.tables, case.writes)
                self.assertLessEqual({library for library, _, _ in effect.moved}, {self.actor.library_id})
                self.assertEqual({scope_type for _, scope_type, _ in effect.moved}, case.scopes, effect.moved)
                if "field" in data["payload"]:
                    (scope_type,) = case.scopes
                    field = json.dumps([data["entity_id"], data["payload"]["field"]], separators=(",", ":"))
                    self.assertEqual(set(effect.moved), {(self.actor.library_id, scope_type, field)})
                for scope, (was, now) in effect.moved.items():
                    self.assertEqual(now, was + 1, scope)
                self.assert_one_ledger_row(data, answer, effect)

    def test_an_exact_replay_answers_the_stored_result_at_any_epoch(self) -> None:
        for kind in ("change", "unchanged", "refused"):
            for case, build in self.cases(kind):
                with self.subTest(operation=case.operation, kind=kind):
                    data = build(self.world())
                    stored = self.ledgered(data, self.send(data))
                    respelled = dict(reversed(list(data.items())), op_id=data["op_id"].upper(),
                                     occurred_at=data["occurred_at"].replace("Z", "+00:00"))
                    for replay, sent in ((self.send, data), (self.send, respelled), (self.after_restore, data)):
                        answer, effect = self.observe(replay, sent)
                        self.assertEqual(answer, stored)
                        self.assert_untouched(effect)

    def test_an_op_id_reused_for_another_request_library_or_user_discloses_nothing(self) -> None:
        editor, stranger = self.member("editor"), provision_actor(self.db, name="Stranger")
        elsewhere = self.context_for(self.actor.user_id, "editor", device=self.actor.device_id,
                                     library_id=stranger.library_id)
        for case, build in self.cases("change"):
            data = build(self.world())
            self.send(data)
            reuses: list[tuple[str, Envelope, Optional[RequestContext]]] = [
                ("another request", dict(data, occurred_at="2026-09-12T10:00:00Z"), None),
                ("another user", data, editor),
                ("another Library", data, elsewhere),
                ("another user and Library", data, stranger.context),
            ]
            for name, reuse, ctx in reuses:
                with self.subTest(operation=case.operation, reuse=name):
                    answer, effect = self.observe(self.send, reuse, ctx)
                    self.assertEqual(answer, (409, {"code": "OP_ID_REUSE"}))
                    self.assert_untouched(effect)


class PrecedenceTests(LedgerTestCase):
    """When two conditions fail, the earlier check answers (module docstring)."""

    def setUp(self) -> None:
        super().setUp()
        self.w = self.world()

    def title(self) -> Envelope:
        return self.w.field_op(self.w.work(), "title", "Precedence", 0)

    def refused_as(self, call: Callable[[], Any], refusal: Refusal) -> None:
        answer, effect = self.observe(call)
        self.assertIsInstance(answer, AccessRefused)
        self.assertIs(answer.refusal, refusal)
        self.assert_untouched(effect)

    def test_validation_precedes_the_job_actor_and_the_ledger(self) -> None:
        data = self.title()
        self.w.acked(data)
        for ctx in (self.job(), None):
            answer, effect = self.observe(self.send, _malformed_payload(data), ctx)
            self.assertEqual(answer, (400, {"code": "INVALID_ENVELOPE"}))
            self.assert_untouched(effect)

    def test_the_job_actor_is_refused_before_the_ledger(self) -> None:
        data = self.title()
        self.w.acked(data)
        self.refused_as(lambda: self.send(data, self.job()), Refusal.FORBIDDEN)

    def test_the_ledger_lookup_is_read_authorized(self) -> None:
        data, fresh = self.title(), self.title()
        stored = self.send(data)
        self.refused_as(lambda: self.send(data, self.signed_out()), Refusal.NOT_AUTHENTICATED)
        # A member who lost edit rights, maintenance and a restore all replay.
        self.sql("UPDATE prks.library_memberships SET role = 'reader' WHERE user_id = %s", (self.actor.user_id,))
        for replay in (lambda: self.send(data), lambda: self.in_maintenance(data),
                       lambda: self.after_restore(data)):
            answer, effect = self.observe(replay)
            self.assertEqual(answer, stored)
            self.assert_untouched(effect)
        self.refused_as(lambda: self.send(fresh), Refusal.FORBIDDEN)

    def test_authorization_then_maintenance_then_epoch(self) -> None:
        reader, data = self.member("reader"), dict(self.title(), device_id=str(uuid.uuid4()))
        self.set_library(maintenance="restore", epoch=2)
        try:
            self.refused_as(lambda: self.send(data, reader), Refusal.FORBIDDEN)
            self.refused_as(lambda: self.send(data), Refusal.MAINTENANCE)
            self.set_library(maintenance=None)
            self.refused_as(lambda: self.send(data), Refusal.LIBRARY_EPOCH_CHANGED)
        finally:
            self.set_library(maintenance=None, epoch=1)

    def test_a_merged_work_precedes_dependencies_and_dependencies_precede_the_handler(self) -> None:
        missing = str(uuid.uuid4())
        merged = self.w.field_op(self.w.merged_work(), "title", "Late", 0, depends_on=[missing])
        answer, effect = self.observe(self.send, merged)
        self.assertEqual((answer[0], answer[1]["code"]), (409, "WORK_MERGED"))
        self.assert_one_ledger_row(merged, answer, effect)
        stale = BY_OPERATION["SET_WORK_METADATA_FIELD"].refused
        assert stale is not None
        waiting = dict(stale(self.w), depends_on=[missing])
        answer, effect = self.observe(self.send, waiting)
        self.assertEqual(answer, (400, {"code": "UNSATISFIED_DEPENDENCY"}))
        self.assert_untouched(effect)


class SnapshotTests(LedgerTestCase):
    def test_a_revision_is_told_apart_from_the_same_scope_in_another_library(self) -> None:
        other = provision_actor(self.db, name="Other").library_id
        scope = ("work-field", json.dumps(["W-SHARED", "title"], separators=(",", ":")))
        for library in (self.actor.library_id, other):
            self.sql("INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision)"
                     " VALUES (%s, %s, %s, 3)", (library, *scope))
        before = self.library_state()
        self.sql("UPDATE prks.entity_revisions SET revision = 4 WHERE library_id = %s AND scope_type = %s"
                 " AND scope_id = %s", (other, *scope))
        self.assertEqual(self.effect(before, self.library_state()).moved, {(other, *scope): (3, 4)})

    def test_a_revision_0_row_equals_no_row_in_its_own_library(self) -> None:
        other = provision_actor(self.db, name="Other").library_id
        scope = ("work-field", json.dumps(["W-SHARED", "title"], separators=(",", ":")))
        self.sql("INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision)"
                 " VALUES (%s, %s, %s, 2)", (self.actor.library_id, *scope))
        before = self.library_state()
        self.sql("INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision)"
                 " VALUES (%s, %s, %s, 0)", (other, *scope))
        self.assert_untouched(self.effect(before, self.library_state()))


class CatalogTests(LedgerTestCase):
    def test_the_snapshot_covers_every_table_of_the_migrated_database(self) -> None:
        # The migration runner creates its own table outside backend/db/schema.
        self.assertEqual(self.catalog_tables() - schema_tables(), {"schema_migrations"})
        self.assertLessEqual(schema_tables(), self.catalog_tables())


class PermittedWriteTests(LedgerTestCase):
    def test_a_users_first_operation_from_a_device_registers_it_and_nothing_else_outside_the_case(self) -> None:
        for case, build in self.cases("change"):
            with self.subTest(operation=case.operation):
                device = str(uuid.uuid4())
                data = dict(build(self.world()), device_id=device)
                answer, effect = self.observe(self.send, data)
                self.assertEqual(answer[1]["code"], "ACKNOWLEDGED")
                self.assertEqual(effect.devices, frozenset({(device, self.actor.user_id)}))
                self.assertLessEqual(effect.tables, case.writes)

    def test_an_unledgered_refusal_does_not_register_the_device(self) -> None:
        w = self.world()
        data = w.field_op(w.work(), "title", "Waiting", 0, device_id=str(uuid.uuid4()),
                          depends_on=[str(uuid.uuid4())])
        answer, effect = self.observe(self.send, data)
        self.assertEqual(answer, (400, {"code": "UNSATISFIED_DEPENDENCY"}))
        self.assert_untouched(effect)


class ConcurrentClaimTests(LedgerTestCase):
    def both_miss_the_ledger(self) -> tuple[Counter[str], Any]:
        """Hold each send after a ledger lookup that found nothing until the other also has.

        Neither send can then replay early: both claim, and the loser's claim conflicts.
        """
        lookups, calls = threading.Barrier(2, timeout=30), Counter[str]()
        query, claim, replay = protocol.library_query, protocol._claim_and_apply, protocol._replay

        def missed(*args: Any, **kwargs: Any) -> Any:
            seen = query(*args, **kwargs)
            if seen is None:
                lookups.wait()
            return seen

        def counted(name: str, real: Callable[..., Any]) -> Callable[..., Any]:
            def call(*args: Any, **kwargs: Any) -> Any:
                calls[name] += 1
                return real(*args, **kwargs)
            return call

        patches = mock.patch.multiple(protocol, library_query=missed, _claim_and_apply=counted("claim", claim),
                                      _replay=counted("replay", replay))
        return calls, patches

    def test_one_op_id_sent_on_two_connections_applies_once(self) -> None:
        for case, build in self.cases("change"):
            with self.subTest(operation=case.operation):
                data = build(self.world())
                before = self.library_state()
                calls, patches = self.both_miss_the_ledger()
                with patches:
                    answers = self.concurrently([functools.partial(self.send, data)] * 2)
                # A SERIALIZABLE family reruns a claim that failed to serialize.
                self.assertGreaterEqual(calls["claim"], 2)
                self.assertEqual(calls["replay"], 1)
                effect = self.effect(before, self.library_state())
                row = self.stored(rules.normalize_envelope(data)["op_id"])
                for answer in answers:
                    self.assertEqual(self.ledgered(data, answer), (row["http_status"], row["result"]))
                self.assertEqual(row["status"], "ACKNOWLEDGED")
                self.assertEqual(len(effect.new_ledger), 1)
                self.assertLessEqual(effect.tables, case.writes)
                self.assertLessEqual({library for library, _, _ in effect.moved}, {self.actor.library_id})
                for was, now in effect.moved.values():
                    self.assertEqual(now, was + 1)


class RaceTests(LedgerTestCase):
    """A constraint a family names refuses the loser once; its rerun ledgers the answer.

    The holder writes the contested key in a transaction kept open until the
    operation waits on it, so the operation decided on a read that missed it.
    """

    RACES: dict[tuple[str, str], str] = {
        ("SET_FOLDER_FIELD", folders.TITLE_KEY): "TITLE_TAKEN",
        ("SET_PERSON_GROUP_FIELD", "person_groups_library_id_name_key_key"): "NAME_TAKEN",
        ("SET_CONCEPT_IDENTITY", concepts.KEY_INDEX): "CONCEPT_EXISTS",
        ("DELETE_PERSON", "roles_person_fkey"): "PERSON_HAS_LINKS",
        ("MERGE_TAG", "work_tags_tag_fkey"): "ACKNOWLEDGED",
        ("MERGE_TAG", "folder_tags_tag_fkey"): "ACKNOWLEDGED",
        ("MERGE_TAG", "processing_item_tags_tag_fkey"): "ACKNOWLEDGED",
    }

    def setUp(self) -> None:
        super().setUp()
        self.w = self.world()

    def contest(self, operation: str, constraint: str) -> tuple[Callable[[LibraryScope], Any], Envelope, str]:
        """The holder's write, the operation that loses to it and the SQL of the contested Tag link."""
        w = self.w
        if operation == "SET_FOLDER_FIELD":
            taken, loser = unique("Same"), w.folder()
            create = rules.normalize_envelope(w.op("CREATE_FOLDER", generate("F"), {
                "title": taken, "parent_id": "", "description": "", "private_notes": ""}))
            return (lambda scope: protocol._HANDLERS["CREATE_FOLDER"].apply(scope, create, _NOW, self.env),
                    w.op(operation, loser, {"field": "title", "value": taken.upper()}, 0), "")
        if operation == "SET_PERSON_GROUP_FIELD":
            winner, loser, taken = w.group(), w.group(), unique("Circle")
            return (lambda scope: people_groups.set_field(scope, winner, "name", taken),
                    w.op(operation, loser, {"field": "name", "value": taken.upper()}, 0), "")
        if operation == "SET_CONCEPT_IDENTITY":
            loser, taken = w.concept(), unique("Shared")
            # Without the key lock, which makes the edit wait before it reads the owners.
            return (lambda scope: concepts._insert(scope, generate("C"), taken),
                    w.op(operation, loser, {"name": taken.upper(), "aliases": []}, 0), "")
        if operation == "DELETE_PERSON":
            work_id, person_id = w.work(), w.person()
            return (lambda scope: roles.set_role(scope, roles.Role(work_id, person_id, "Author"), True),
                    w.op(operation, person_id, {}), "")
        source_tag, target = w.tag(), w.tag()
        merge = w.op(operation, source_tag, {"target_tag_id": target})
        if constraint == "work_tags_tag_fkey":
            work_id = w.work()
            return (lambda scope: links.apply_operation(scope, links.WORK, work_id, source_tag, True, 0), merge,
                    f"SELECT tag_id FROM prks.work_tags WHERE work_id = '{work_id}'")
        if constraint == "folder_tags_tag_fkey":
            folder_id = w.folder()
            return (lambda scope: links.apply_operation(scope, links.FOLDER, folder_id, source_tag, True, 0), merge,
                    f"SELECT tag_id FROM prks.folder_tags WHERE folder_id = '{folder_id}'")
        item_id = self.processing_item()
        return (lambda scope: scope.execute(
            "INSERT INTO prks.processing_item_tags (library_id, item_id, tag_id)"
            " VALUES (%(library_id)s, %(item_id)s, %(tag_id)s)", {"item_id": item_id, "tag_id": source_tag}),
            merge, f"SELECT tag_id FROM prks.processing_item_tags WHERE item_id = '{item_id}'")

    def processing_item(self) -> str:
        data = b"%PDF-1.4\n% " + uuid.uuid4().hex.encode() + b"\n%%EOF\n"
        uploaded = processing.upload(self.db, self.actor.context, LocalFilesystemStorage.for_config(self.storage),
                                     upload_key=uuid.uuid4().hex, filename="paper.pdf", body=io.BytesIO(data),
                                     content_length=len(data), max_bytes=len(data))
        return str(uploaded.item["id"])

    def counting_attempts(self) -> tuple[list[Optional[str]], Any]:
        """Each transaction attempt's refusing constraint, None for one that committed."""
        attempts: list[Optional[str]] = []
        real = protocol.library_command

        def counted(*args: Any, **kwargs: Any) -> Any:
            try:
                result = real(*args, **kwargs)
            except ConstraintViolationError as violation:
                attempts.append(violation.constraint)
                raise
            attempts.append(None)
            return result

        return attempts, mock.patch.object(protocol, "library_command", counted)

    def test_an_identity_edit_waits_for_a_create_of_its_name_and_decides_once(self) -> None:
        loser, taken = self.w.concept(), unique("Shared")
        create = rules.normalize_envelope(self.w.op("CREATE_CONCEPT", generate("C"),
                                                    {"name": taken, "description": ""}))
        data = self.w.op("SET_CONCEPT_IDENTITY", loser, {"name": taken.upper(), "aliases": []}, 0)
        attempts, counting = self.counting_attempts()
        with counting:
            held, answer = self.race(
                lambda scope: protocol._HANDLERS["CREATE_CONCEPT"].apply(scope, create, _NOW, self.env),
                functools.partial(self.send, data))
        self.assertNotIsInstance(held, BaseException)
        self.assertNotIsInstance(answer, BaseException, answer)
        self.assertEqual(answer[1]["code"], "CONCEPT_EXISTS", answer)
        self.assertEqual(attempts, [None])

    def test_the_loser_runs_once_more_and_ledgers_what_it_then_reads(self) -> None:
        for (operation, constraint), code in self.RACES.items():
            with self.subTest(operation=operation, constraint=constraint):
                holder, data, link = self.contest(operation, constraint)
                attempts, counting = self.counting_attempts()
                with counting:
                    held, answer = self.race(holder, functools.partial(self.send, data))
                self.assertNotIsInstance(held, BaseException)
                self.assertNotIsInstance(answer, BaseException, answer)
                self.assertEqual(answer[1]["code"], code, answer)
                self.assertEqual(attempts, [constraint, None])
                row = self.stored(rules.normalize_envelope(data)["op_id"])
                self.assertEqual((row["status"], row["result"]), (code, self.ledgered(data, answer)[1]))
                if link:
                    self.assertEqual([r["tag_id"] for r in self.sql(link)], [data["payload"]["target_tag_id"]])
