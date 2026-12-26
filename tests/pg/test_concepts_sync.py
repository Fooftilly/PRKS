"""The Concept sync handlers on PostgreSQL (L-R-1 #634).

:class:`AnswerTests` spells out what each Concept operation answers. The
other tests cover races decided by the
key index (and the rerun that ledgers the refusal), the hierarchy lock and
row locks, each held open until the other side waits (§7.1); one ``op_id``
replayed or sent concurrently; a stale operation after a Concept was
deleted and created again under its id; Library isolation and a reader;
and NUL, which PostgreSQL cannot store.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from functools import partial
from typing import Any, Optional

from backend.sync import envelope
from backend.domain.research.concept_rules import MAX_PARENTS, scope_key
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.research import concepts
from backend.domain.research.rules import CONCEPT_DEFINITION_MAX, CONCEPT_NAME_MAX, ResearchError
from backend.domain.entity_ids import generate, is_distributed, is_generated
from backend.domain.research.research_markup import CONCEPT_REF_MAX
from backend.sync.families import FamilyHandler
from backend.sync.handlers import concept as concept_handlers
from tests.pg.answers import AnswerAssertions
from tests.pg.test_concepts import ConceptTestCase, concept_state
from tests.pg.test_works_sync import SyncTestCase
from tests.narrowing import require
from backend.domain.research import concept_commands
from backend.domain.research import note_commands
from tests import works_fixtures


class ConceptSyncTestCase(SyncTestCase, ConceptTestCase):  # pyright: ignore[reportIncompatibleMethodOverride]  # MRO picks the first base
    def envelope(self, operation: str, entity_id: str, payload: dict[str, Any],
                 base: Optional[int] = None, **changes: Any) -> dict[str, Any]:
        changes.setdefault("entity_type", "concept")
        return super().envelope(operation, entity_id, payload, base, **changes)

    def create(self, name: str = "Concept", concept_id: Optional[str] = None,
               description: str = "") -> dict[str, Any]:
        return self.envelope("CREATE_CONCEPT", concept_id or generate("C"),
                             {"name": name, "description": description})

    def create_concept(self, name: str) -> str:
        data = self.create(name)
        status, result = self.send(data)
        self.assertEqual((status, result["code"]), (200, "ACKNOWLEDGED"), result)
        return data["entity_id"]

    def identity_op(self, concept_id: str, name: str, aliases: list[str], base: int) -> dict[str, Any]:
        return self.envelope("SET_CONCEPT_IDENTITY", concept_id, {"name": name, "aliases": aliases}, base)

    def parents_op(self, concept_id: str, parent_ids: list[str], base: int) -> dict[str, Any]:
        return self.envelope("SET_CONCEPT_PARENTS", concept_id, {"parent_ids": parent_ids}, base)

    def applying(self, handler: FamilyHandler, data: dict[str, Any]) -> Any:
        """A holder that applies ``data`` with ``handler`` in the race's open transaction."""
        op = envelope.normalize_envelope(data)
        return lambda scope: handler.apply(scope, op, datetime.now(timezone.utc), self.env)


class CreateTests(ConceptSyncTestCase):
    def test_creation_acknowledges_converges_and_refuses_a_taken_name(self) -> None:
        data = self.create("  Λόγος  ", description="About")
        concept_id = data["entity_id"]
        first = self.send(data)
        self.assertEqual(first, (200, {"concept_id": concept_id, "code": "ACKNOWLEDGED", "changed": True,
                                       "concept": {"id": concept_id, "name": "Λόγος", "description": "About"}}))
        self.assertEqual(self.send(data), first)  # a replay
        again = self.send(self.create("Other", concept_id))
        self.assertEqual((again[1]["changed"], again[1]["concept"]["name"]), (False, "Λόγος"))
        taken = self.create("ΛΌΓΟΣ")
        self.assertEqual(self.send(taken), (409, {"concept_id": taken["entity_id"], "code": "CONCEPT_EXISTS"}))
        self.assertEqual(self.count("concepts"), 1)
        # Construction advances nothing.
        self.assertEqual(self.revisions("concept-identity"), {})

    def test_another_librarys_id_is_refused_unledgered(self) -> None:
        other = self.other_actor()
        theirs = generate("C")
        self.assertEqual(self.send(self.create("Theirs", theirs) | {"device_id": str(other.context.device_id)},
                                   other.context)[0], 200)
        before = len(self.ledger())
        with self.assertRaises(AccessRefused) as caught:
            self.send(self.create("Mine", theirs))
        self.assertIs(caught.exception.refusal, Refusal.FORBIDDEN)
        self.assertEqual((len(self.ledger()), concept_commands.catalog(self.db, self.ctx)), (before, []))
        # The id is decided before the name: a name this Library holds does
        # not turn the foreign id into a ledgered CONCEPT_EXISTS.
        self.create_concept("Taken")
        before = len(self.ledger())
        with self.assertRaises(AccessRefused):
            self.send(self.create("TAKEN", theirs))
        self.assertEqual(len(self.ledger()), before)

    def test_nul_and_malformed_payloads_are_invalid_envelopes(self) -> None:
        for data in (self.create("a\x00b"), self.create("x" * 161), self.create("  "),
                     self.envelope("CREATE_CONCEPT", "C-1", {"name": "A", "description": ""})):
            with self.subTest(name=data["payload"]["name"][:8]):
                self.assertEqual(self.send(data), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.ledger(), [])

    def test_two_creates_of_one_name_make_one_concept(self) -> None:
        first, second = self.create("Drafts"), self.create("DRAFTS")
        holder, contender = self.race(self.applying(concept_handlers.CREATE_HANDLER, first),
                                      lambda: self.send(second))
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual(contender, (409, {"concept_id": second["entity_id"], "code": "CONCEPT_EXISTS"}))
        self.assertEqual(self.count("concepts"), 1)
        self.assert_integrity()

    def test_two_creates_of_one_id_make_one_concept(self) -> None:
        concept_id = generate("C")
        holder, contender = self.race(self.applying(concept_handlers.CREATE_HANDLER, self.create("A", concept_id)),
                                      lambda: self.send(self.create("B", concept_id)))
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual((contender[1]["changed"], contender[1]["concept"]["name"]), (False, "A"))
        self.assertEqual(self.count("concepts"), 1)

    def test_one_create_sent_concurrently_applies_once(self) -> None:
        data = self.create("Once")
        results = self.concurrently([lambda: self.send(data) for _ in range(4)])
        self.assertTrue(all(result == results[0] for result in results), results)
        self.assertEqual((results[0][1]["changed"], self.count("concepts"), len(self.ledger())), (True, 1, 1))


class IdentityTests(ConceptSyncTestCase):
    def test_a_rename_lost_to_a_concurrent_writer_of_the_key_is_ledgered_as_refused(self) -> None:
        first, second = self.create_concept("First"), self.create_concept("Second")
        holder, contender = self.race(self.applying(concept_handlers.IDENTITY_HANDLER,
                                                    self.identity_op(first, "First", ["Shared"], 0)),
                                      lambda: self.send(self.identity_op(second, "SHARED", [], 0)))
        self.assertEqual(holder[1]["aliases"], ["Shared"])
        self.assertEqual(contender, (409, {"concept_id": second, "code": "CONCEPT_EXISTS"}))
        self.assertEqual(self.ledger()[-1]["status"], "CONCEPT_EXISTS")
        self.assertEqual(self.state(second)["identity_revision"], 0)
        self.assert_integrity()

    def test_an_alias_lost_to_a_concurrent_create_is_ledgered_as_refused(self) -> None:
        ethics = self.create_concept("Ethics")
        holder, contender = self.race(self.applying(concept_handlers.CREATE_HANDLER, self.create("Morals")),
                                      lambda: self.send(self.identity_op(ethics, "Ethics", ["MORALS"], 0)))
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual(contender, (409, {"concept_id": ethics, "code": "ALIAS_CONFLICT"}))
        self.assert_integrity()

    def test_a_stale_identity_always_conflicts(self) -> None:
        ethics = self.create_concept("Ethics")
        self.assertEqual(self.send(self.identity_op(ethics, "Morals", [], 0))[1]["aliases"], ["Ethics"])
        stale = self.send(self.identity_op(ethics, "Morals", ["Ethics"], 0))
        self.assertEqual(stale, (409, {"concept_id": ethics, "code": "REVISION_CONFLICT", "current_revision": 1,
                                       "current_value": "Morals", "requested_value": "Morals"}))


class ParentsTests(ConceptSyncTestCase):
    def test_two_parent_changes_that_together_close_a_cycle(self) -> None:
        a, b = self.create_concept("A"), self.create_concept("B")
        holder, contender = self.race(self.applying(concept_handlers.PARENTS_HANDLER, self.parents_op(a, [b], 0)),
                                      lambda: self.send(self.parents_op(b, [a], 0)))
        self.assertEqual(holder[1]["parent_ids"], [b])
        # The contender waited for the hierarchy, then read A's new parent.
        self.assertEqual(contender, (409, {"concept_id": b, "code": "CONCEPT_CYCLE"}))

    def test_a_child_that_comes_or_goes_is_no_conflict_for_the_parents_own_parents(self) -> None:
        top, middle, child = (self.create_concept(name) for name in ("Top", "Middle", "Child"))
        self.assertEqual(self.send(self.parents_op(child, [middle], 0))[0], 200)
        self.assertEqual(self.send(self.parents_op(middle, [top], 0))[1]["code"], "ACKNOWLEDGED")
        self.assertEqual(self.send(self.envelope("DELETE_CONCEPT", child, {}))[0], 200)
        self.assertEqual(self.send(self.parents_op(middle, [], 1))[1]["code"], "ACKNOWLEDGED")

    def test_a_stale_base_with_the_same_set_converges(self) -> None:
        a, b, c = self.create_concept("A"), self.create_concept("B"), self.create_concept("C")
        self.send(self.parents_op(c, [a], 0))
        self.assertEqual(self.send(self.parents_op(c, [a], 0))[1],
                         {"concept_id": c, "code": "ACKNOWLEDGED", "changed": False, "server_revision": 1,
                          "parent_ids": [a]})
        self.assertEqual(self.revisions("concept-parents"), {c: 1})


class DeleteTests(ConceptSyncTestCase):
    def test_in_use_refused_and_absence_converges(self) -> None:
        ethics = self.create_concept("Ethics")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:ethics]]")
        delete = self.envelope("DELETE_CONCEPT", ethics, {})
        self.assertEqual(self.send(delete), (409, {"concept_id": ethics, "code": "CONCEPT_IN_USE"}))
        self.research_note(work, "")
        self.assertEqual(self.send(self.envelope("DELETE_CONCEPT", ethics, {}))[1]["changed"], True)
        self.assertEqual(self.send(self.envelope("DELETE_CONCEPT", ethics, {}))[1]["changed"], False)

    def test_a_base_from_before_a_delete_never_lands_on_a_recreated_concept(self) -> None:
        concept_id = self.create_concept("Ethics")
        self.send(self.envelope("DELETE_CONCEPT", concept_id, {}))
        self.assertEqual(self.send(self.create("Ethics", concept_id))[1]["changed"], True)
        description = self.envelope("SET_CONCEPT_FIELD", concept_id, {"field": "description", "value": "Old"}, 0)
        for data in (description, self.identity_op(concept_id, "Renamed", [], 0),
                     self.parents_op(concept_id, [self.create_concept("Other")], 0)):
            with self.subTest(operation=data["operation"]):
                self.assertEqual(self.send(data)[1]["code"], "REVISION_CONFLICT")
        self.assertEqual(self.revisions("concept-field"), {scope_key(concept_id, "description"): 1})

    def test_a_delete_racing_an_edit_of_the_definition(self) -> None:
        concept_id = self.create_concept("Ethics")
        edit = self.envelope("SET_CONCEPT_FIELD", concept_id, {"field": "description", "value": "New"}, 0)
        holder, contender = self.race(lambda scope: concepts.delete(scope, concept_id), lambda: self.send(edit))
        self.assertEqual(holder, (True, None))
        self.assertEqual(contender, (404, {"concept_id": concept_id, "field": "description",
                                           "code": "ENTITY_NOT_FOUND"}))


class RetiredSqliteCoverageTests(ConceptSyncTestCase):
    """What the retired SQLite ``tests/test_concept_sync.py`` pinned beyond the tests above."""

    def field_op(self, concept_id: str, value: Any, base: Optional[int], field: str = "description") -> dict[str, Any]:
        return self.envelope("SET_CONCEPT_FIELD", concept_id, {"field": field, "value": value}, base)

    def acknowledged(self, data: dict[str, Any]) -> dict[str, Any]:
        status, result = self.send(data)
        self.assertEqual((status, result["code"]), (200, "ACKNOWLEDGED"), result)
        return result

    def test_refused_envelopes_change_nothing_and_are_never_ledgered(self) -> None:
        emergence = self.create_concept("Emergence")
        before = (len(self.ledger()), self.state(emergence))
        for expected, data in (
                *(("INVALID_ENVELOPE", self.create("X", bad)) for bad in ("C-ABCD1234", "emergence", "P-" + "A" * 32)),
                *(("INVALID_ENVELOPE", self.identity_op(emergence, bad, [], 0))
                  for bad in ("   ", "x" * (CONCEPT_NAME_MAX + 1), "Bell\x07 Curve")),
                ("INVALID_ENVELOPE", self.identity_op(emergence, "Emergence", ["Bell\x07 Curve"], 0)),
                *(("INVALID_ENVELOPE", self.field_op(emergence, "x", 0, bad)) for bad in ("name", "aliases", "parents", "id")),
                ("INVALID_ENVELOPE", self.field_op(emergence, "x" * (CONCEPT_DEFINITION_MAX + 1), 0)),
                *(("INVALID_ENVELOPE", self.field_op(emergence, f"form{bad}feed", 0))
                  for bad in ("\x01", "\x08", "\x0b", "\x0c", "\x1b", "\x7f")),
                ("INVALID_ENVELOPE", self.parents_op(emergence, [generate("C") for _ in range(MAX_PARENTS + 1)], 0)),
                ("INVALID_BASE_REVISION", self.identity_op(emergence, "Other", [], 0) | {"base_revision": None}),
                ("INVALID_BASE_REVISION", self.envelope("DELETE_CONCEPT", emergence, {}, 0)),
                ("INVALID_ENVELOPE", self.envelope("DELETE_CONCEPT", emergence, {"cascade": True}))):
            assert data["entity_id"] is not None
            with self.subTest(code=expected, operation=data["operation"], entity_id=data["entity_id"][:12]):
                self.assertEqual(self.send(data), (400, {"code": expected}))
        self.assertEqual((len(self.ledger()), self.state(emergence)), before)

    def test_both_construction_paths_share_identity_normalization_and_shape(self) -> None:
        industry = concept_commands.create(self.db, self.ctx, "  Culture   Industry  ", "  A definition.  ")
        self.assertEqual((industry["name"], industry["aliases"], industry["parents"], industry["children"]),
                         ("Culture Industry", [], [], []))
        self.assertTrue(is_generated(industry["id"], "C"))
        concept_commands.replace_aliases(self.db, self.ctx, industry["id"], ["Holism"])
        for name in ("  culture   INDUSTRY  ", "holism"):
            with self.subTest(name=name):
                self.refused("concept_exists", partial(concept_commands.create, self.db, self.ctx), name)
                data = self.create(name)
                self.assertEqual(self.send(data), (409, {"concept_id": data["entity_id"], "code": "CONCEPT_EXISTS"}))
        data = self.create("  Mass   Culture  ", description="  A definition.  ")
        created = self.acknowledged(data)["concept"]
        self.assertTrue(is_distributed(data["entity_id"], "C"))
        self.assertEqual((created["name"], created["description"]), ("Mass Culture", industry["description"]))
        with self.assertRaises(ResearchError) as caught:
            concept_commands.create(self.db, self.ctx, "x" * (CONCEPT_NAME_MAX + 1))
        self.assertEqual(caught.exception.code, "invalid_name")

    def test_a_note_never_carries_a_name_the_create_would_refuse(self) -> None:
        emergence = concept_commands.create(self.db, self.ctx, "Emergence")["id"]
        concept_commands.replace_aliases(self.db, self.ctx, emergence, ["Self-organization"])
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "A paper")
        with self.assertRaises(ResearchError) as caught:
            note_commands.save(self.db, self.ctx, work, "See [[concept:Bell\x07 Curve]].")
        self.assertEqual(caught.exception.code, "invalid_text")
        self.assertLessEqual(CONCEPT_REF_MAX, CONCEPT_NAME_MAX)
        note_commands.save(self.db, self.ctx, work, "See [[concept:%s]]." % ("x" * (CONCEPT_REF_MAX + 1)))
        note_commands.save(self.db, self.ctx, work, "See [[concept:emergence]] and [[concept:self-organization]].")
        self.assertEqual([row["id"] for row in concept_commands.catalog(self.db, self.ctx)], [emergence])

    def test_the_definition_is_its_own_scope_shared_with_the_ordinary_edit(self) -> None:
        emergence = self.create_concept("Emergence")
        result = self.acknowledged(self.field_op(emergence, "First", 0))
        self.assertEqual((result["server_revision"], result["value_omitted"]), (1, True))
        self.assertEqual(self.send(self.field_op(emergence, "Second", 0))[1]["current_value"], "First")
        self.assertEqual(self.acknowledged(self.field_op(emergence, "First", 0))["changed"], False)
        concept_commands.update(self.db, self.ctx, emergence, description="Changed elsewhere")
        self.assertEqual(self.send(self.field_op(emergence, "Mine", 1))[0], 409)
        state = self.state(emergence)
        self.assertEqual((state["fields"]["description"], state["identity_revision"]),
                         ({"value": "Changed elsewhere", "revision": 2}, 0))

    def test_name_and_aliases_are_one_identity(self) -> None:
        emergence, holism = self.create_concept("Emergence"), self.create_concept("Holism")
        self.assertEqual(self.acknowledged(self.identity_op(emergence, "Emergence", [], 0))["changed"], False)
        self.assertEqual(self.acknowledged(self.identity_op(emergence, "Emergence", ["emergence"], 0))["changed"],
                         False)  # an alias equal to the name is dropped
        result = self.acknowledged(self.identity_op(emergence, "Emergence", ["Self-organization"], 0))
        self.assertEqual(result["server_revision"], 1)
        # A rename or another alias set measured before the alias edit conflicts.
        for name, aliases in (("Emergent behaviour", []), ("Emergence", ["Holism 2"])):
            with self.subTest(name=name, aliases=aliases):
                status, result = self.send(self.identity_op(emergence, name, aliases, 0))
                self.assertEqual((status, result["code"], result["current_value"]),
                                 (409, "REVISION_CONFLICT", "Emergence"))
        result = self.acknowledged(self.identity_op(emergence, "Emergent behaviour", ["Self-organization"], 1))
        self.assertEqual((result["name"], result["aliases"]), ("Emergent behaviour", ["Emergence", "Self-organization"]))
        self.assertEqual(self.send(self.identity_op(emergence, "Holism", [], 2)),
                         (409, {"concept_id": emergence, "code": "CONCEPT_EXISTS"}))
        self.assertEqual(self.send(self.identity_op(emergence, "Emergent behaviour", ["holism"], 2)),
                         (409, {"concept_id": emergence, "code": "ALIAS_CONFLICT"}))
        # The ordinary rename and alias replacement advance the same revision.
        concept_commands.update(self.db, self.ctx, holism, name="Whole")
        self.assertEqual(self.state(holism)["identity"], {"name": "Whole", "aliases": ["Holism"]})
        concept_commands.replace_aliases(self.db, self.ctx, holism, ["Zeta", "Alpha"])
        self.assertEqual(self.send(self.identity_op(holism, "Mine", [], 1))[1]["code"], "REVISION_CONFLICT")
        state = self.state(holism)
        self.assertEqual((state["identity_revision"], state["identity"]["aliases"],
                          require(concept_commands.detail(self.db, self.ctx, holism))["aliases"]), (2, ["Alpha", "Zeta"], ["Alpha", "Zeta"]))

    def test_the_parents_are_one_set_and_a_delete_advances_what_it_drops(self) -> None:
        child, first, second = self.create_concept("Emergence"), self.create_concept("Systems"), \
            self.create_concept("Complexity")
        result = self.acknowledged(self.parents_op(child, [first, second], 0))
        self.assertEqual((sorted(result["parent_ids"]), result["server_revision"]), (sorted([first, second]), 1))
        for same_set in ([second, first], [first, second]):
            self.assertEqual(self.acknowledged(self.parents_op(child, same_set, 0))["changed"], False)
        status, result = self.send(self.parents_op(child, [second], 0))
        self.assertEqual((status, result["code"], result["current_count"]), (409, "REVISION_CONFLICT", 2))
        self.assertEqual(self.send(self.parents_op(child, [generate("C")], 1)),
                         (404, {"concept_id": child, "code": "PARENT_NOT_FOUND"}))
        self.assertEqual(self.send(self.parents_op(child, [child], 1)),
                         (409, {"concept_id": child, "code": "CONCEPT_CYCLE"}))
        self.assertEqual(self.send(self.parents_op(first, [child], 0)),
                         (409, {"concept_id": first, "code": "CONCEPT_CYCLE"}))
        self.assertEqual((self.state(child)["identity_revision"], self.revisions("concept-parents")),
                         (0, {child: 1}))
        concept_commands.replace_parents(self.db, self.ctx, child, [first])
        self.assertEqual(self.send(self.parents_op(child, [], 1))[1]["code"], "REVISION_CONFLICT")
        self.assertEqual(self.acknowledged(self.envelope("DELETE_CONCEPT", first, {}))["changed"], True)
        state = self.state(child)
        self.assertEqual((state["parent_ids"], state["parents_revision"]), ([], 3))
        self.assertIsNone(concept_commands.sync_state(self.db, self.ctx, first))

    def test_the_sync_state_carries_each_aggregate_with_its_revision(self) -> None:
        child, parent = self.create_concept("Emergence"), self.create_concept("Systems")
        self.acknowledged(self.identity_op(child, "Emergence", ["Self-organization"], 0))
        self.acknowledged(self.parents_op(child, [parent], 0))
        self.acknowledged(self.field_op(child, "Changed.", 0))
        state = self.state(child)
        self.assertEqual((state["fields"]["description"], state["identity"], state["identity_revision"],
                          state["parent_ids"], state["parents_revision"]),
                         ({"value": "Changed.", "revision": 1}, {"name": "Emergence", "aliases": ["Self-organization"]},
                          1, [parent], 1))
        self.assertIsNone(concept_commands.sync_state(self.db, self.ctx, generate("C")))


class AccessTests(ConceptSyncTestCase):
    def test_a_reader_cannot_send_operations(self) -> None:
        with self.assertRaises(AccessRefused):
            self.send(self.create("Ethics"), self.reader_context())
        self.assertEqual((self.ledger(), self.count("concepts")), ([], 0))

    def test_another_librarys_concept_is_not_found(self) -> None:
        ethics = self.create_concept("Ethics")
        other = self.other_actor()
        device = str(other.context.device_id)
        for data in (self.identity_op(ethics, "X", [], 0), self.parents_op(ethics, [], 0),
                     self.envelope("SET_CONCEPT_FIELD", ethics, {"field": "description", "value": "X"}, 0)):
            with self.subTest(operation=data["operation"]):
                self.assertEqual(self.send(data | {"device_id": device}, other.context)[1]["code"],
                                 "ENTITY_NOT_FOUND")
        self.assertEqual(self.send(self.envelope("DELETE_CONCEPT", ethics, {}) | {"device_id": device},
                                   other.context)[1]["changed"], False)
        self.assertEqual(require(concept_commands.detail(self.db, self.ctx, ethics))["name"], "Ethics")


_MISSING_CONCEPT = "C-" + "0" * 32
_INVALID = (400, {"code": "INVALID_ENVELOPE"})
_NO_BASE = (400, {"code": "INVALID_BASE_REVISION"})


class AnswerTests(AnswerAssertions, ConceptSyncTestCase):
    """What each Concept operation answers, spelled out as decision tables."""

    def op(self, operation: str, concept_id: str, payload: dict[str, Any], base: Optional[int] = None,
           **changes: Any) -> Any:
        return self.labels.show(self.send(self.envelope(operation, concept_id, payload, base, **changes)))

    def made(self, name: str) -> str:
        return self.labels.name(self.create_concept(name), f"<C {name}>")

    def sync_state(self, concept_id: str) -> Any:
        return self.labels.show(concept_commands.sync_state(self.db, self.ctx, concept_id))

    def test_create(self) -> None:
        concept_id = self.labels.name(generate("C"), "<C Ethics>")
        payload = {"name": "  Ethics ", "description": "About"}
        created = {"code": "ACKNOWLEDGED", "concept_id": "<C Ethics>",
                   "concept": {"description": "About", "id": "<C Ethics>", "name": "Ethics"}}
        op_id = str(uuid.uuid4())
        self.assertEqual(self.op("CREATE_CONCEPT", concept_id, payload, op_id=op_id), (200, {**created, "changed": True}))
        self.assertEqual(self.op("CREATE_CONCEPT", concept_id, payload, op_id=op_id),  # a replay
                         (200, {**created, "changed": True}))
        self.assertEqual(self.op("CREATE_CONCEPT", concept_id, {"name": "Other", "description": ""}),
                         (200, {**created, "changed": False}))
        clash = self.labels.name(generate("C"), "<C Clash>")
        self.assertEqual(self.op("CREATE_CONCEPT", clash, {"name": "ETHICS", "description": ""}),
                         (409, {"code": "CONCEPT_EXISTS", "concept_id": "<C Clash>"}))
        self.assertEqual(self.op("CREATE_CONCEPT", "C-1", payload), _INVALID)
        self.assertEqual(self.op("CREATE_CONCEPT", generate("C"), {"name": "  ", "description": ""}), _INVALID)
        self.assertEqual(self.op("CREATE_CONCEPT", generate("C"), {**payload, "x": 1}), _INVALID)
        self.assertEqual(self.op("CREATE_CONCEPT", generate("C"), payload, 0), _NO_BASE)
        self.answer(concept_commands.catalog(self.db, self.ctx), [{"description": "About", "id": "<C Ethics>", "name": "Ethics"}])

    def test_field(self) -> None:
        concept_id = self.made("Ethics")
        field = {"field": "description", "value": "First"}
        ack = {"code": "ACKNOWLEDGED", "concept_id": "<C Ethics>", "field": "description", "server_revision": 1,
               "value_omitted": True}
        clash = {"concept_id": "<C Ethics>", "current_revision": 1, "current_value": "First", "field": "description",
                 "requested_value": "Other"}
        other = {"field": "description", "value": "Other"}
        for payload, base, expected in (
                (field, 0, (200, {**ack, "changed": True})),
                (field, 0, (200, {**ack, "changed": False})),  # a stale base, the same value
                (other, 0, (409, {**clash, "code": "REVISION_CONFLICT"})),
                (other, 5, (400, {**clash, "code": "FUTURE_REVISION"})),
                ({"field": "name", "value": "X"}, 1, _INVALID),
                ({"field": "description", "value": "\x07"}, 1, _INVALID),
                (field, None, _NO_BASE)):
            with self.subTest(payload=payload, base=base):
                self.assertEqual(self.op("SET_CONCEPT_FIELD", concept_id, payload, base), expected)
        self.assertEqual(self.op("SET_CONCEPT_FIELD", _MISSING_CONCEPT, field, 0),
                         (404, {"code": "ENTITY_NOT_FOUND", "concept_id": "<unknown id>", "field": "description"}))
        self.assertEqual(self.sync_state(concept_id), concept_state("<C Ethics>", "Ethics", description="First",
                                                        description_revision=1))

    def test_identity(self) -> None:
        ethics, logic = self.made("Ethics"), self.made("Logic")

        def identity(name: str, aliases: list[str]) -> dict[str, Any]:
            return {"name": name, "aliases": aliases}

        ack = {"code": "ACKNOWLEDGED", "concept_id": "<C Ethics>", "changed": True}
        clash = {"concept_id": "<C Ethics>", "current_revision": 2, "current_value": "Moral philosophy",
                 "requested_value": "Ethics"}
        for concept_id, payload, base, expected in (
                (ethics, identity("Ethics", ["Morals"]), 0,
                 (200, {**ack, "aliases": ["Morals"], "name": "Ethics", "server_revision": 1})),
                (ethics, identity("Moral philosophy", ["Morals"]), 1,
                 (200, {**ack, "aliases": ["Ethics", "Morals"], "name": "Moral philosophy", "server_revision": 2})),
                (ethics, identity("Ethics", []), 1, (409, {**clash, "code": "REVISION_CONFLICT"})),
                (ethics, identity("Ethics", []), 9, (400, {**clash, "code": "FUTURE_REVISION"})),
                (logic, identity("MORALS", []), 0, (409, {"code": "CONCEPT_EXISTS", "concept_id": "<C Logic>"})),
                (logic, identity("Logic", ["ethics"]), 0, (409, {"code": "ALIAS_CONFLICT", "concept_id": "<C Logic>"})),
                (logic, identity("Logic", ["x" * 161]), 0, _INVALID),
                (logic, identity("Logic", ["a"] * 65), 0, _INVALID),
                (_MISSING_CONCEPT, identity("X", []), 0, (404, {"code": "ENTITY_NOT_FOUND", "concept_id": "<unknown id>"})),
                (logic, identity("Logic", []), None, _NO_BASE)):
            with self.subTest(payload=str(payload)[:40], base=base):
                self.assertEqual(self.op("SET_CONCEPT_IDENTITY", concept_id, payload, base), expected)
        self.assertEqual(self.sync_state(ethics), concept_state("<C Ethics>", "Moral philosophy", aliases=["Ethics", "Morals"],
                                                    identity_revision=2))
        self.assertEqual(self.sync_state(logic), concept_state("<C Logic>", "Logic"))

    def test_parents(self) -> None:
        a, b, c = self.made("A"), self.made("B"), self.made("C")

        def ack(parent_ids: list[str], revision: int, changed: bool = True) -> Any:
            return (200, {"code": "ACKNOWLEDGED", "concept_id": "<C C>", "changed": changed, "parent_ids": parent_ids,
                          "server_revision": revision})

        for concept_id, parents, base, expected in (
                (c, [a], 0, ack(["<C A>"], 1)),
                (c, [a], 0, ack(["<C A>"], 1, False)),  # stale, the same set
                (c, [b], 0, (409, {"code": "REVISION_CONFLICT", "concept_id": "<C C>", "current_count": 1,
                                   "current_revision": 1, "requested_count": 1})),
                (c, [b, a], 1, ack(["<C A>", "<C B>"], 2)),
                (a, [c], 0, (409, {"code": "CONCEPT_CYCLE", "concept_id": "<C A>"})),
                (a, [_MISSING_CONCEPT], 0, (404, {"code": "PARENT_NOT_FOUND", "concept_id": "<C A>"})),
                (a, [" " + b], 0, _INVALID),
                (a, [b], 7, (400, {"code": "FUTURE_REVISION", "concept_id": "<C A>", "current_count": 0,
                                   "current_revision": 0, "requested_count": 1})),
                (_MISSING_CONCEPT, [], 0, (404, {"code": "ENTITY_NOT_FOUND", "concept_id": "<unknown id>"}))):
            with self.subTest(concept=concept_id, parents=parents, base=base):
                self.assertEqual(self.op("SET_CONCEPT_PARENTS", concept_id, {"parent_ids": parents}, base), expected)
        self.assertEqual([self.sync_state(concept) for concept in (a, b, c)], [
            concept_state("<C A>", "A"), concept_state("<C B>", "B"),
            concept_state("<C C>", "C", parent_ids=["<C A>", "<C B>"], parents_revision=2)])

    def test_delete(self) -> None:
        a, b = self.made("A"), self.made("B")
        self.op("SET_CONCEPT_PARENTS", b, {"parent_ids": [a]}, 0)
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        self.research_note(work, "[[concept:A]]")
        self.assertEqual(self.op("DELETE_CONCEPT", a, {}), (409, {"code": "CONCEPT_IN_USE", "concept_id": "<C A>"}))
        self.research_note(work, "")
        deleted = {"code": "ACKNOWLEDGED", "concept_id": "<C A>"}
        self.assertEqual(self.op("DELETE_CONCEPT", a, {}), (200, {**deleted, "changed": True}))
        self.assertEqual(self.op("DELETE_CONCEPT", a, {}), (200, {**deleted, "changed": False}))
        self.assertEqual(self.op("DELETE_CONCEPT", b, {"x": 1}), _INVALID)
        self.assertEqual(self.op("DELETE_CONCEPT", b, {}, 0), _NO_BASE)
        self.assertEqual(self.sync_state(b), concept_state("<C B>", "B", parents_revision=2))
        self.answer(concept_commands.catalog(self.db, self.ctx), [{"id": "<C B>", "parents": [], "subconcept_count": 0}])

