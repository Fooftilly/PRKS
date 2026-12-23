"""One field edit's revision outcomes, through each ``SET_*_FIELD`` handler that shares them.

Arguments, Concepts, Positions, Folders, Playlists and Person Groups decide a
base against the stored revision with ``backend.domain.field_revisions``. Each
test sends the same edits to every one of them and spells out the answer, the
revision rows and the entity it leaves.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from backend.domain.entity_ids import generate
from backend.domain.works.metadata_rules import MAX_DURABLE_RESULT_BYTES, serialized_result_bytes
from backend.sync import envelope as rules
from backend.sync import protocol
from tests.pg.sync_ledger_cases import Envelope, World
from tests.pg.test_sync_ledger import LedgerTestCase

_NOW = datetime(2026, 9, 11, 10, tzinfo=timezone.utc)


@dataclass(frozen=True)
class Family:
    operation: str
    make: Callable[[World], str]
    id_key: str
    id_prefix: str
    scope_type: str
    table: str
    field: str
    #: The handler locks the scope before it decides, so the row exists at 0 afterwards.
    ensures_scope: bool = False


FAMILIES = (
    Family("SET_ARGUMENT_FIELD", World.argument, "argument_id", "A", "argument-field", "arguments", "main_text"),
    Family("SET_CONCEPT_FIELD", World.concept, "concept_id", "C", "concept-field", "concepts", "description"),
    Family("SET_POSITION_FIELD", World.position, "position_id", "P", "position-field", "positions", "description"),
    Family("SET_FOLDER_FIELD", World.folder, "folder_id", "F", "folder-field", "folders", "description"),
    Family("SET_FOLDER_FIELD", World.folder, "folder_id", "F", "folder-field", "folders", "private_notes"),
    Family("SET_PLAYLIST_FIELD", World.playlist, "playlist_id", "PL", "playlist-field", "playlists", "description"),
    Family("SET_PERSON_GROUP_FIELD", World.group, "group_id", "PG", "person-group-field", "person_groups",
           "description", ensures_scope=True),
)


class FieldRevisionTests(LedgerTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.w = self.world()

    def edit(self, family: Family, entity_id: str, value: str, base: int) -> Envelope:
        return self.w.op(family.operation, entity_id, {"field": family.field, "value": value}, base)

    def edited(self, family: Family, *values: str) -> str:
        """A new entity whose field took each value in turn, so its revision is ``len(values)``."""
        entity_id = family.make(self.w)
        for base, value in enumerate(values):
            self.assertEqual(self.w.acked(self.edit(family, entity_id, value, base))["server_revision"], base + 1)
        return entity_id

    def scope_rows(self, family: Family, entity_id: str) -> dict[str, int]:
        rows = self.sql("SELECT scope_id, revision FROM prks.entity_revisions"
                        " WHERE scope_type = %s AND scope_id LIKE %s", (family.scope_type, f'["{entity_id}",%'))
        return {json.loads(row["scope_id"])[1]: int(row["revision"]) for row in rows}

    def value(self, family: Family, entity_id: str) -> str:
        (row,) = self.sql(f"SELECT {family.field} AS value FROM prks.{family.table} WHERE id = %s", (entity_id,))
        return row["value"]

    def assert_leaves(self, data: Envelope, answer: tuple[int, dict[str, Any]]) -> None:
        """``data`` answers ``answer``, ledgers it and changes no entity and no revision."""
        actual, effect = self.observe(self.send, data)
        self.assertEqual(actual, answer)
        self.assertEqual((effect.tables, effect.moved), (frozenset(), {}))
        self.assert_one_ledger_row(data, answer, effect)

    def race_edits(self, first: Envelope, second: Envelope) -> tuple[Any, Any]:
        """Both answers; ``first`` commits only once ``second`` waits for its lock."""
        op = rules.normalize_envelope(first)
        handler = protocol._HANDLERS[op["operation"]]
        return self.race(lambda scope: handler.apply(scope, op, _NOW, self.env), lambda: self.send(second))

    def answer(self, family: Family, entity_id: str, code: str, **rest: Any) -> dict[str, Any]:
        return {"code": code, family.id_key: entity_id, "field": family.field, **rest}

    def test_a_future_base_is_refused_whatever_the_value(self) -> None:
        for family in FAMILIES:
            entity_id = self.edited(family, "First")
            for base, value in ((2, "Other"), (2, "First"), (9, "Other")):
                with self.subTest(family.operation, field=family.field, base=base, value=value):
                    self.assert_leaves(self.edit(family, entity_id, value, base), (400, self.answer(
                        family, entity_id, "FUTURE_REVISION", current_revision=1, current_value="First",
                        requested_value=value)))
            self.assertEqual(self.scope_rows(family, entity_id), {family.field: 1})

    def test_a_future_base_on_a_field_never_edited(self) -> None:
        for family in FAMILIES:
            with self.subTest(family.operation, field=family.field):
                entity_id = family.make(self.w)
                self.assert_leaves(self.edit(family, entity_id, "Other", 1), (400, self.answer(
                    family, entity_id, "FUTURE_REVISION", current_revision=0, current_value="",
                    requested_value="Other")))
                self.assertEqual(self.scope_rows(family, entity_id),
                                 {family.field: 0} if family.ensures_scope else {})

    def test_the_current_base_applies_a_change_and_acknowledges_a_no_op(self) -> None:
        for family in FAMILIES:
            with self.subTest(family.operation, field=family.field):
                entity_id = family.make(self.w)
                self.assert_leaves(self.edit(family, entity_id, "", 0), (200, self.answer(
                    family, entity_id, "ACKNOWLEDGED", server_revision=0, changed=False, value_omitted=True)))
                self.assertEqual(self.scope_rows(family, entity_id),
                                 {family.field: 0} if family.ensures_scope else {})
                for base, value in enumerate(("First", "Second")):
                    self.assertEqual(self.send(self.edit(family, entity_id, value, base)), (200, self.answer(
                        family, entity_id, "ACKNOWLEDGED", server_revision=base + 1, changed=True,
                        value_omitted=True)))
                self.assert_leaves(self.edit(family, entity_id, "Second", 2), (200, self.answer(
                    family, entity_id, "ACKNOWLEDGED", server_revision=2, changed=False, value_omitted=True)))
                self.assertEqual((self.value(family, entity_id), self.scope_rows(family, entity_id)),
                                 ("Second", {family.field: 2}))

    def test_a_stale_base_conflicts_only_when_the_values_differ(self) -> None:
        for family in FAMILIES:
            entity_id = self.edited(family, "First", "Second")
            for base in (0, 1):
                with self.subTest(family.operation, field=family.field, base=base):
                    self.assert_leaves(self.edit(family, entity_id, "First", base), (409, self.answer(
                        family, entity_id, "REVISION_CONFLICT", current_revision=2, current_value="Second",
                        requested_value="First")))
                    self.assert_leaves(self.edit(family, entity_id, "Second", base), (200, self.answer(
                        family, entity_id, "ACKNOWLEDGED", server_revision=2, changed=False, value_omitted=True)))
            self.assertEqual((self.value(family, entity_id), self.scope_rows(family, entity_id)),
                             ("Second", {family.field: 2}))

    def test_a_missing_entity_is_not_found_at_any_base(self) -> None:
        for family in FAMILIES:
            for base in (0, 3):
                with self.subTest(family.operation, field=family.field, base=base):
                    missing = generate(family.id_prefix)
                    self.assert_leaves(self.edit(family, missing, "Other", base),
                                       (404, self.answer(family, missing, "ENTITY_NOT_FOUND")))
                    self.assertEqual(self.scope_rows(family, missing), {})

    def test_a_refusal_too_large_to_store_drops_the_values_for_a_bounded_preview(self) -> None:
        held, asked = "h" * 1900, "a" * 1901
        for family in FAMILIES:
            entity_id = self.edited(family, held)
            for base, status, code in ((0, 409, "REVISION_CONFLICT"), (2, 400, "FUTURE_REVISION")):
                with self.subTest(family.operation, field=family.field, code=code):
                    self.assert_leaves(self.edit(family, entity_id, asked, base), (status, self.answer(
                        family, entity_id, code, current_revision=1, current_preview="h" * 400,
                        current_bytes=1900, requested_bytes=1901)))

    def test_a_preview_that_escapes_is_shortened_until_the_result_fits(self) -> None:
        # Research text refuses the control characters that escape to six bytes each.
        held = "\x01" * 1000
        for family in (family for family in FAMILIES if family.table not in ("arguments", "concepts", "positions")):
            with self.subTest(family.operation, field=family.field):
                status, result = self.send(self.edit(family, self.edited(family, held), "Other", 0))
                self.assertEqual((status, result["code"], result["current_bytes"], result["requested_bytes"]),
                                 (409, "REVISION_CONFLICT", 1000, 5))
                self.assertNotIn("current_value", result)
                self.assertNotIn("requested_value", result)
                size = serialized_result_bytes(result)
                self.assertTrue(MAX_DURABLE_RESULT_BYTES - 6 < size <= MAX_DURABLE_RESULT_BYTES, size)
                self.assertEqual(set(result["current_preview"]), {"\x01"})

    def test_an_edit_that_waited_for_another_decides_on_what_that_one_stored(self) -> None:
        for family in FAMILIES:
            for waiting, status, code in (("Mine", 409, "REVISION_CONFLICT"), ("Theirs", 200, "ACKNOWLEDGED")):
                with self.subTest(family.operation, field=family.field, waiting=waiting):
                    entity_id = family.make(self.w)
                    holder, contender = self.race_edits(self.edit(family, entity_id, "Theirs", 0),
                                                        self.edit(family, entity_id, waiting, 0))
                    self.assertEqual(holder, (200, self.answer(
                        family, entity_id, "ACKNOWLEDGED", server_revision=1, changed=True, value_omitted=True)))
                    rest: dict[str, Any] = (
                        {"current_revision": 1, "current_value": "Theirs", "requested_value": "Mine"}
                        if status == 409 else {"server_revision": 1, "changed": False, "value_omitted": True})
                    self.assertEqual(contender, (status, self.answer(family, entity_id, code, **rest)))
                    self.assertEqual((self.value(family, entity_id), self.scope_rows(family, entity_id)),
                                     ("Theirs", {family.field: 1}))
