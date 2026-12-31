"""The Tag sync handlers on PostgreSQL (L-O-1 #633).

The decision tables and :class:`AnswerTests` spell out what each Tag
operation answers. The rest cover races decided by row
locks, SERIALIZABLE retries and the ``tag_keys`` index, each held open until
the other side waits (§7.1); one ``op_id`` replayed, reused or sent
concurrently; a stale operation after a delete or a merge, and after its
Work was deleted and recreated; dependencies; Library isolation and a
reader; and NUL, which PostgreSQL cannot store.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any, Optional
from unittest import mock

from backend.sync import envelope
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.organization import links, tag_rules, tags
from backend.domain.search import search_commands
from backend.domain.entity_ids import generate
from tests import acting_context as facade_context
from backend.sync import protocol
from backend.sync.families import FamilyHandler
from backend.sync.handlers import tag as tag_handlers
from backend.sync.handlers import tag_link
from tests.pg.test_tags import OrganizationTestCase
from tests.pg import test_works_sync
from tests.pg.test_works_sync import SyncTestCase
from tests.narrowing import require
from backend.domain.identity.library_scope import library_query
from backend.domain.organization import tag_commands
from backend.domain.saved_views import commands as saved_view_commands
from backend.domain.search import queries
from backend.domain.works import work_commands
from tests import works_fixtures
from tests.request_keys import test_key

_ENTITY_TYPES = {"CREATE_TAG": "tag", "SET_TAG_FIELD": "tag", "DELETE_TAG": "tag", "MERGE_TAG": "tag",
                 "ADD_FOLDER_TAG": "folder", "REMOVE_FOLDER_TAG": "folder"}


class TagSyncTestCase(SyncTestCase, OrganizationTestCase):  # pyright: ignore[reportIncompatibleMethodOverride]  # MRO picks the first base
    def envelope(self, operation: str, entity_id: str, payload: dict[str, Any],
                 base: Optional[int] = None, **changes: Any) -> dict[str, Any]:
        return super().envelope(operation, entity_id, payload, base,
                                entity_type=_ENTITY_TYPES.get(operation, "work"), **changes)

    def create(self, name: str, tag_id: Optional[str] = None, color: str = "#6d6cf7") -> dict[str, Any]:
        return self.envelope("CREATE_TAG", tag_id or generate("T"), {"name": name, "color": color})

    def create_tag(self, name: str) -> str:
        data = self.create(name)
        status, result = self.send(data)
        self.assertEqual((status, result["code"]), (200, "ACKNOWLEDGED"), result)
        return data["entity_id"]

    def link(self, operation: str, owner_id: str, tag_id: str, base: int, **changes: Any) -> dict[str, Any]:
        return self.envelope(operation, owner_id, {"tag_id": tag_id}, base, **changes)

    def merge(self, source: str, target: str) -> dict[str, Any]:
        return self.envelope("MERGE_TAG", source, {"target_tag_id": target})

    def applying(self, handler: FamilyHandler, data: dict[str, Any]) -> Any:
        """A holder that applies ``data`` with ``handler`` in the race's open transaction."""
        op = envelope.normalize_envelope(data)
        return lambda scope: handler.apply(scope, op, datetime.now(timezone.utc), self.env)


class CreateTests(TagSyncTestCase):
    def test_creation_acknowledges_converges_and_refuses_a_taken_name(self) -> None:
        data = self.create("  Λόγος  ")
        tag_id = data["entity_id"]
        first = self.send(data)
        self.assertEqual(first, (200, {"code": "ACKNOWLEDGED", "tag_id": tag_id, "changed": True,
                                       "tag": {"id": tag_id, "name": "Λόγος", "color": "#6d6cf7"}}))
        self.assertEqual(self.send(data), first)  # a replay
        again = self.send(self.create("Other", tag_id, "#000000"))
        self.assertEqual(again[1]["changed"], False)
        self.assertEqual(again[1]["tag"]["name"], "Λόγος")
        tag_commands.add_alias(self.db, self.ctx, tag_id, "Logos")
        for name in ("ΛΌΓΟΣ", "LOGOS"):
            other = self.create(name)
            with self.subTest(name=name):
                self.assertEqual(self.send(other), (409, {"code": "NAME_TAKEN", "tag_id": other["entity_id"],
                                                          "target_tag_id": tag_id}))
        self.assertEqual(self.count("tags"), 1)
        self.assert_integrity()

    def test_a_deleted_or_merged_id_is_never_constructed_again(self) -> None:
        deleted, source, target = self.create_tag("A"), self.create_tag("B"), self.create_tag("C")
        tag_commands.delete(self.db, self.ctx, deleted)
        tag_commands.merge(self.db, self.ctx, source, target)
        self.assertEqual(self.send(self.create("A", deleted)), (409, {"code": "TAG_DELETED", "tag_id": deleted}))
        self.assertEqual(self.send(self.create("New", source)),
                         (409, {"code": "TAG_MERGED", "tag_id": source, "target_tag_id": target}))
        self.assertEqual(self.count("tags"), 1)

    def test_another_librarys_id_is_refused_unledgered(self) -> None:
        other = self.other_actor()
        theirs, gone = generate("T"), generate("T")
        device = {"device_id": str(other.context.device_id)}
        for data in (self.create("Theirs", theirs), self.create("Gone", gone),
                     self.envelope("DELETE_TAG", gone, {})):
            self.assertEqual(self.send(data | device, other.context)[0], 200)
        before = len(self.ledger())
        for tag_id in (theirs, gone):
            with self.subTest(tag_id=tag_id), self.assertRaises(AccessRefused) as caught:
                self.send(self.create("Mine", tag_id))
            self.assertEqual(caught.exception.refusal, Refusal.FORBIDDEN)
        self.assertEqual(len(self.ledger()), before)
        self.assertEqual(tag_commands.all_tags(self.db, self.ctx), [])

    def test_nul_is_an_invalid_envelope(self) -> None:
        self.assertEqual(self.send(self.create("a\x00b")), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.ledger(), [])

    def test_two_creates_of_one_name_make_one_tag(self) -> None:
        first, second = self.create("Λόγος"), self.create("ΛΌΓΟΣ")
        holder, contender = self.race(self.applying(tag_handlers.CREATE_HANDLER, first),
                                      lambda: self.send(second), serializable=True)
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual(contender, (409, {"code": "NAME_TAKEN", "tag_id": second["entity_id"],
                                           "target_tag_id": first["entity_id"]}))
        self.assertEqual(self.count("tags"), 1)

    def test_two_creates_of_one_id_make_one_tag(self) -> None:
        first = self.create("Ethics")
        second = self.create("Ethics", first["entity_id"])
        holder, contender = self.race(self.applying(tag_handlers.CREATE_HANDLER, first),
                                      lambda: self.send(second), serializable=True)
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual((contender[0], contender[1]["changed"]), (200, False))

    def test_a_create_racing_an_alias_of_its_name(self) -> None:
        ethics = self.create_tag("Ethics")
        data = self.create("morals")
        holder, contender = self.race(lambda scope: tags.add_alias(scope, generate("L"), ethics, "Morals"),
                                      lambda: self.send(data), serializable=True)
        self.assertIsNone(holder)
        self.assertEqual(contender, (409, {"code": "NAME_TAKEN", "tag_id": data["entity_id"],
                                           "target_tag_id": ethics}))


class EnvelopeTests(TagSyncTestCase):
    """What the envelope and payload refuse before any write (retired ``tests/test_tag_sync.py``)."""

    def test_a_colour_that_is_not_hex_is_refused_and_hex_is_kept_as_sent(self) -> None:
        for bad in ("red;position:fixed;inset:0", "x;background:url(https://example.test/a)",
                    "#12345", "javascript:alert(1)", "red", "#fff;"):
            with self.subTest(color=bad):
                self.assertEqual(self.send(self.create("Bad colour", color=bad)), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual((self.count("tags"), self.ledger()), (0, []))
        for good in ("#abc", "#abcd", "#AABBCC", "#AABBCCdd"):
            with self.subTest(color=good):
                status, result = self.send(self.create("Hex " + good, color=good))
                self.assertEqual((status, result["tag"]["color"]), (200, good))
        self.assertEqual(sorted(row["color"] for row in tag_commands.all_tags(self.db, self.ctx)),
                         sorted(["#abc", "#abcd", "#AABBCC", "#AABBCCdd"]))

    def test_delete_and_merge_address_an_identity_and_carry_no_base_revision(self) -> None:
        source, target = self.create_tag("A"), self.create_tag("B")
        for data in (self.envelope("DELETE_TAG", source, {}, 0), self.merge(source, target) | {"base_revision": 0}):
            with self.subTest(operation=data["operation"]):
                self.assertEqual(self.send(data), (400, {"code": "INVALID_BASE_REVISION"}))
        self.assertEqual(sorted(row["id"] for row in tag_commands.all_tags(self.db, self.ctx)), sorted([source, target]))

    def test_a_tag_is_not_merged_into_itself(self) -> None:
        tag = self.create_tag("A")
        ledger = self.ledger()
        self.assertEqual(self.send(self.merge(tag, tag)), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(([row["id"] for row in tag_commands.all_tags(self.db, self.ctx)], self.ledger()), ([tag], ledger))

    def test_every_tag_operation_is_registered_under_its_entity_type(self) -> None:
        self.assertLessEqual({"CREATE_TAG", "DELETE_TAG", "MERGE_TAG", "ADD_WORK_TAG", "REMOVE_WORK_TAG",
                              "ADD_FOLDER_TAG", "REMOVE_FOLDER_TAG"}, protocol.supported_operations())
        folder, tag = self.folder(), self.create_tag("Ethics")
        for entity_type in ("work", "tag"):
            with self.subTest(entity_type=entity_type):
                data = self.link("ADD_FOLDER_TAG", folder, tag, 0) | {"entity_type": entity_type}
                self.assertEqual(self.send(data), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.count("folder_tags"), 0)


class ReplayTests(TagSyncTestCase):
    """The ledger answers a resent ``op_id`` (retired ``tests/test_work_tag_sync.py``)."""

    def state(self) -> tuple[Any, ...]:
        return (self.sql("SELECT work_id, tag_id FROM prks.work_tags ORDER BY 1, 2"),
                self.sql("SELECT scope_type, scope_id, revision FROM prks.entity_revisions ORDER BY 1, 2"),
                self.sql("SELECT tag_id, state, target_tag_id FROM prks.sync_tag_lifecycle ORDER BY 1"))

    def test_a_replay_answers_what_was_ledgered_after_the_world_moved_on(self) -> None:
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("Ethics")
        merged, target, doomed = self.create_tag("Merged"), self.create_tag("Target"), self.create_tag("Doomed")
        sent: dict[str, tuple[dict[str, Any], Any]] = {}

        def record(code: str, data: dict[str, Any]) -> None:
            result = self.send(data)
            self.assertEqual(result[1]["code"], code, result)
            sent[code] = (data, result)

        record("ACKNOWLEDGED", self.link("ADD_WORK_TAG", work, tag, 0))
        record("REVISION_CONFLICT", self.link("REMOVE_WORK_TAG", work, tag, 0))
        record("ENTITY_NOT_FOUND", self.link("ADD_WORK_TAG", generate("W"), tag, 0))
        tag_commands.merge(self.db, self.ctx, merged, target)
        record("TAG_MERGED", self.link("ADD_WORK_TAG", work, merged, 0))
        tag_commands.delete(self.db, self.ctx, doomed)
        record("TAG_DELETED", self.link("ADD_WORK_TAG", work, doomed, 0))
        record("FUTURE_REVISION", self.link("ADD_WORK_TAG", work, tag, 99))
        # Every way a replay could re-derive another answer: the link flips,
        # the merge target is deleted, a new Tag appears.
        tag_commands.untag_work(self.db, self.ctx, work, tag)
        tag_commands.tag_work(self.db, self.ctx, work, tag)
        tag_commands.delete(self.db, self.ctx, target)
        self.create_tag("Newcomer")
        before, ledger = self.state(), self.ledger()
        for code, (data, result) in sent.items():
            with self.subTest(code=code):
                self.assertEqual(self.send(data), result)
        self.assertEqual((self.state(), self.ledger()), (before, ledger))

    def test_the_envelope_is_normalized_before_it_is_compared(self) -> None:
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("Ethics")
        data = self.link("ADD_WORK_TAG", work, tag, 0)
        first = self.send(data)
        reordered = dict(reversed(list(data.items())), occurred_at="2026-09-11T10:00:00+00:00")
        self.assertEqual(self.send(reordered), first)
        self.assertEqual(self.send(data | {"operation": "REMOVE_WORK_TAG"}), (409, {"code": "OP_ID_REUSE"}))
        self.assertEqual(self.revisions("work-tag"), {links.WORK.scope_id(work, tag): 1})

    def test_a_malformed_envelope_is_refused_before_the_ledger(self) -> None:
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("Ethics")
        before = self.ledger()
        for field, value in (("base_revision", True), ("base_revision", -1), ("base_revision", 1.2),
                             ("base_revision", None), ("device_id", "bad"), ("op_id", "bad"),
                             ("operation", "RENAME_EVERYTHING"), ("payload", {"tag_id": tag, "extra": 1}),
                             ("occurred_at", "yesterday"), ("created_at", None),
                             ("entity_type", "folder"), ("depends_on", [str(uuid.uuid4())])):
            with self.subTest(field=field, value=value):
                self.assertEqual(self.send(self.link("ADD_WORK_TAG", work, tag, 0) | {field: value})[0], 400)
        self.assertEqual((self.ledger(), self.count("work_tags"), self.revisions("work-tag")), (before, 0, {}))


    def test_a_lifecycle_cycle_fails_the_operation_unledgered(self) -> None:
        work, first, second = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("A"), self.create_tag("B")
        tag_commands.merge(self.db, self.ctx, first, second)
        self.sql("UPDATE prks.sync_tag_lifecycle SET state = 'merged', target_tag_id = %s WHERE tag_id = %s",
                 (first, second))
        before = self.ledger()
        with self.assertRaises(RuntimeError):
            self.send(self.link("ADD_WORK_TAG", work, first, 0))
        self.assertEqual((self.ledger(), self.count("work_tags")), (before, 0))


class FieldTests(TagSyncTestCase):
    def edit(self, tag_id: str, field: str, value: str, base: int = 0) -> dict[str, Any]:
        return self.envelope("SET_TAG_FIELD", tag_id, {"field": field, "value": value}, base)

    def stored(self, tag_id: str) -> dict[str, Any]:
        return next(row for row in tag_commands.all_tags(self.db, self.ctx) if row["id"] == tag_id)

    def refused(self, tag_id: str, field: str, code: str, **rest: Any) -> dict[str, Any]:
        return {"code": code, "tag_id": tag_id, "field": field, **rest}

    def test_a_rename_keeps_the_former_name_and_names_who_shows_it(self) -> None:
        work, folder = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.folder()
        tag, unused = self.create_tag("Etics"), self.create_tag("Unused")
        tag_commands.tag_work(self.db, self.ctx, work, tag)
        tag_commands.tag_folder(self.db, self.ctx, folder, tag)
        data = self.edit(tag, "name", "  Ethics ")
        first = self.send(data)
        self.assertEqual(first, (200, {
            "code": "ACKNOWLEDGED", "tag_id": tag, "field": "name", "server_revision": 1, "changed": True,
            "tag": {"id": tag, "name": "Ethics", "color": "#6d6cf7", "aliases": ["Etics"]},
            "affected_work_ids": [work], "affected_folder_ids": [folder]}))
        self.assertEqual(self.send(data), first)
        self.assertEqual(self.stored(tag)["field_revisions"], {"name": 1, "color": 0})
        self.assertEqual(search_queries_ids(self, "etics"), [work])
        for name in ("etics", "ethics"):
            rows = search_commands.search(self.db, self.ctx, q=name, any_mode=True)
            self.assertEqual([row["id"] for row in rows], [work], name)
        renamed = self.send(self.edit(unused, "name", "Other"))[1]
        self.assertEqual(renamed["tag"]["aliases"], [], "nothing uses the former name")
        self.create_tag("Unused")
        self.assert_integrity()

    def test_a_saved_view_keeps_the_former_name(self) -> None:
        tag = self.create_tag("Etics")
        saved_view_commands.create(self.db, self.ctx, "Mine", {"mode": "tag", "q": "", "tag": "ETICS", "author": "", "publisher": "", "copy_kind": "", "copy_place": ""},
                                   test_key("POST /api/saved-views"))
        self.assertEqual(self.send(self.edit(tag, "name", "Ethics"))[1]["tag"]["aliases"], ["Etics"])

    def test_the_new_name_can_be_an_alias_or_another_spelling_of_the_tag(self) -> None:
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("ethics")
        tag_commands.tag_work(self.db, self.ctx, work, tag)
        self.assertEqual(self.send(self.edit(tag, "name", "Ethics"))[1]["tag"]["aliases"], [])
        tag_commands.add_alias(self.db, self.ctx, tag, "Morals")
        row = self.send(self.edit(tag, "name", "morals", 1))[1]["tag"]
        self.assertEqual((row["name"], row["aliases"]), ("morals", ["Ethics"]))
        self.assert_integrity()

    def test_a_taken_name_names_its_tag_and_changes_nothing(self) -> None:
        tag, other = self.create_tag("Etics"), self.create_tag("Ethics")
        tag_commands.add_alias(self.db, self.ctx, other, "Morals")
        for name in ("ETHICS", "morals"):
            with self.subTest(name=name):
                self.assertEqual(self.send(self.edit(tag, "name", name)),
                                 (409, self.refused(tag, "name", "NAME_TAKEN", target_tag_id=other)))
        self.assertEqual(self.stored(tag)["field_revisions"], {"name": 0, "color": 0})
        self.assert_integrity()

    def test_the_fields_have_their_own_revisions(self) -> None:
        tag = self.create_tag("Ethics")
        self.assertEqual(self.send(self.edit(tag, "color", "#3d8f6e"))[1]["tag"]["color"], "#3d8f6e")
        self.assertEqual(self.send(self.edit(tag, "name", "Morals"))[1]["server_revision"], 1)
        self.assertEqual(self.send(self.edit(tag, "color", "#b03468")), (409, self.refused(
            tag, "color", "REVISION_CONFLICT", current_revision=1, current_value="#3d8f6e",
            requested_value="#b03468")))
        same = self.send(self.edit(tag, "color", "#3d8f6e"))
        self.assertEqual((same[1]["code"], same[1]["changed"], same[1]["server_revision"]), ("ACKNOWLEDGED", False, 1))
        self.assertEqual(self.send(self.edit(tag, "color", "#b03468", 2))[1]["code"], "FUTURE_REVISION")

    def test_malformed_edits_are_refused(self) -> None:
        tag = self.create_tag("Ethics")
        for payload in ({"field": "aliases", "value": "x"}, {"field": "name", "value": "  "},
                        {"field": "name", "value": "x" * 201}, {"field": "name"}, {"field": "color", "value": "red"},
                        {"field": "color", "value": "#fff;x"}, {"field": "name", "value": "a\x00b"}):
            with self.subTest(payload=payload):
                self.assertEqual(self.send(self.envelope("SET_TAG_FIELD", tag, payload, 0)),
                                 (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.send(self.envelope("SET_TAG_FIELD", tag, {"field": "name", "value": "X"})),
                         (400, {"code": "INVALID_BASE_REVISION"}))

    def test_a_tag_that_is_gone_or_another_librarys(self) -> None:
        deleted, source, target = self.create_tag("A"), self.create_tag("B"), self.create_tag("C")
        tag_commands.delete(self.db, self.ctx, deleted)
        tag_commands.merge(self.db, self.ctx, source, target)
        other = self.other_actor().context
        theirs = tag_commands.create(self.db, other, "Theirs")["id"]
        self.assertEqual(self.send(self.edit(deleted, "name", "X")), (409, {"code": "TAG_DELETED", "tag_id": deleted}))
        self.assertEqual(self.send(self.edit(source, "name", "X")),
                         (409, {"code": "TAG_MERGED", "tag_id": source, "target_tag_id": target}))
        for field, value in (("name", "Mine"), ("color", "#000000")):
            self.assertEqual(self.send(self.edit(theirs, field, value)),
                             (404, {"code": "ENTITY_NOT_FOUND", "tag_id": theirs}))
        # Names, uses and revisions of one Library never reach another.
        self.assertEqual(self.send(self.edit(target, "name", "Theirs"))[1]["code"], "ACKNOWLEDGED")
        tag_commands.tag_work(self.db, self.ctx, works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), target)
        for read in (tag_commands.all_tags, tag_commands.usage):
            (row,) = read(self.db, other)
            self.assertEqual((row["id"], row["name"], row["color"], row["field_revisions"], row.get("work_count", 0)),
                             (theirs, "Theirs", "#6d6cf7", {"name": 0, "color": 0}, 0))
        self.assertEqual([(row["id"], row["work_count"], row["field_revisions"]) for row in tag_commands.usage(self.db, self.ctx)],
                         [(target, 1, {"name": 1, "color": 0})])

    def test_two_renames_to_one_name_leave_one_tag_with_it(self) -> None:
        first, second = self.create_tag("A"), self.create_tag("B")
        holder, contender = self.race(self.applying(tag_handlers.FIELD_HANDLER, self.edit(first, "name", "Ethics")),
                                      lambda: self.send(self.edit(second, "name", "ethics")), serializable=True)
        self.assertEqual(holder[1]["code"], "ACKNOWLEDGED")
        self.assertEqual(contender, (409, self.refused(second, "name", "NAME_TAKEN", target_tag_id=first)))
        self.assert_integrity()


def search_queries_ids(case: TagSyncTestCase, label: str) -> list[str]:
    return library_query(case.db, case.ctx, lambda scope: queries.tagged_work_ids(scope, label))


class LinkTests(TagSyncTestCase):
    def test_the_decision_table(self) -> None:
        work, folder, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.folder(), self.create_tag("Ethics")
        for operation, owner, link in (("WORK", work, links.WORK), ("FOLDER", folder, links.FOLDER)):
            add, remove = "ADD_%s_TAG" % operation, "REMOVE_%s_TAG" % operation
            with self.subTest(operation=operation):
                status, result = self.send(self.link(add, owner, tag, 0))
                self.assertEqual((status, result["code"], result["server_revision"], result["changed"]),
                                 (200, "ACKNOWLEDGED", 1, True))
                self.assertEqual(result["tag"], {"id": tag, "name": "Ethics", "color": "#6d6cf7"})
                # A stale base that agrees converges; one that disagrees conflicts.
                self.assertEqual(self.send(self.link(add, owner, tag, 0))[1]["changed"], False)
                self.assertEqual(self.send(self.link(remove, owner, tag, 0)), (409, {
                    "code": "REVISION_CONFLICT", link.owner_key: owner, "tag_id": tag, "current_revision": 1,
                    "current_state": True, "requested_state": False}))
                self.assertEqual(self.send(self.link(remove, owner, tag, 2))[0], 400)
                self.assertEqual(self.send(self.link(remove, owner, tag, 1))[1]["server_revision"], 2)
                missing = generate(owner[0])
                self.assertEqual(self.send(self.link(add, missing, tag, 0)),
                                 (404, {"code": "ENTITY_NOT_FOUND", link.owner_key: missing, "tag_id": tag}))

    def test_a_failure_finishing_the_ledger_rolls_the_link_back(self) -> None:
        """The change is applied before the ledger row is finished; failing either step undoes both."""
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("Ethics")
        before = self.ledger()
        finish = protocol._FINISH
        real_execute = LibraryScope.execute
        linked_at_finish: list[int] = []

        def failing_finish(scope: LibraryScope, statement: Any, *args: Any, **kwargs: Any) -> Any:
            if statement is finish:
                # The link is already written in this transaction when the ledger is finished.
                linked_at_finish.append(require(real_execute(
                    scope, "SELECT count(*) AS n FROM prks.work_tags WHERE library_id = %(library_id)s", {}).fetchone())["n"])
                raise RuntimeError("the ledger result could not be written")
            return real_execute(scope, statement, *args, **kwargs)

        failures = (
            ("no result", mock.patch.object(FamilyHandler, "ledgered", side_effect=RuntimeError("no result"))),
            ("could not be written", mock.patch.object(LibraryScope, "execute", autospec=True,
                                                       side_effect=failing_finish)),
        )
        data = self.link("ADD_WORK_TAG", work, tag, 0)
        for point, failure in failures:
            with self.subTest(point=point):
                with failure, self.assertRaisesRegex(RuntimeError, point):
                    self.send(data)
                self.assertEqual(self.count("work_tags"), 0)
                self.assertEqual(self.revisions("work-tag"), {})
                self.assertEqual(self.ledger(), before)  # the claim rolled back too
        self.assertEqual(linked_at_finish, [1])
        # The op_id was not burnt: the same operation then applies once.
        status, result = self.send(data)
        self.assertEqual((status, result["code"], result["server_revision"], result["changed"]),
                         (200, "ACKNOWLEDGED", 1, True))
        self.assertEqual([row["id"] for row in library_query(self.db, self.ctx, lambda scope: links.tags_of(scope, links.WORK, work))], [tag])
        self.assertEqual(self.revisions("work-tag"), {links.WORK.scope_id(work, tag): 1})
        self.assertEqual(len(self.ledger()), len(before) + 1)

    def test_a_deleted_or_merged_tag_is_never_linked_or_redirected(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        deleted, source, target = self.create_tag("A"), self.create_tag("B"), self.create_tag("C")
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", work, source, 0))[0], 200)
        self.send(self.envelope("DELETE_TAG", deleted, {}))
        self.send(self.merge(source, target))
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", work, deleted, 0)),
                         (409, {"code": "TAG_DELETED", "work_id": work, "tag_id": deleted}))
        # A stale remove of the source never reaches the target's link.
        self.assertEqual(self.send(self.link("REMOVE_WORK_TAG", work, source, 1)),
                         (409, {"code": "TAG_MERGED", "work_id": work, "tag_id": source, "target_tag_id": target}))
        self.assertEqual([row["id"] for row in library_query(self.db, self.ctx, lambda scope: links.tags_of(scope, links.WORK, work))], [target])
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", work, generate("T"), 0))[1]["code"],
                         "ENTITY_NOT_FOUND")

    def test_a_link_to_the_source_waits_for_the_merge(self) -> None:
        work, source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("A"), self.create_tag("B")
        holder, contender = self.race(self.applying(tag_handlers.MERGE_HANDLER, self.merge(source, target)),
                                      lambda: self.send(self.link("ADD_WORK_TAG", work, source, 0)),
                                      serializable=True)
        self.assertEqual(holder[0], 200)
        self.assertEqual(contender, (409, {"code": "TAG_MERGED", "work_id": work, "tag_id": source,
                                           "target_tag_id": target}))
        self.assertEqual(self.count("work_tags"), 0)

    def test_a_merge_waits_for_a_link_to_the_source(self) -> None:
        work, source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("A"), self.create_tag("B")
        holder, contender = self.race(
            self.applying(tag_link.ADD_WORK_HANDLER, self.link("ADD_WORK_TAG", work, source, 0)),
            lambda: self.send(self.merge(source, target)), serializable=True)
        self.assertEqual(holder[0], 200)
        self.assertEqual(contender[1]["affected_work_ids"], [work])
        self.assertEqual([row["id"] for row in library_query(self.db, self.ctx, lambda scope: links.tags_of(scope, links.WORK, work))], [target])

    def test_a_merge_reruns_on_the_key_after_a_read_committed_link(self) -> None:
        work, source, target = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("A"), self.create_tag("B")
        # The add applied READ COMMITTED (no PRKS command adds a link so): the
        # merge's snapshot misses it, the link's key refuses the source's
        # delete, and the operation runs once more.
        holder, contender = self.race(
            self.applying(tag_link.REMOVE_WORK_HANDLER, self.link("ADD_WORK_TAG", work, source, 0)),
            lambda: self.send(self.merge(source, target)))
        self.assertEqual(holder[0], 200)
        self.assertEqual((contender[0], contender[1]["affected_work_ids"]), (200, [work]))
        self.assertEqual(self.ledger()[-1]["result"]["affected_work_ids"], [work])

    def test_a_link_waits_for_the_delete(self) -> None:
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("A")
        holder, contender = self.race(self.applying(tag_handlers.DELETE_HANDLER,
                                                    self.envelope("DELETE_TAG", tag, {})),
                                      lambda: self.send(self.link("ADD_WORK_TAG", work, tag, 0)))
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual(contender, (409, {"code": "TAG_DELETED", "work_id": work, "tag_id": tag}))

    def test_two_adds_of_one_link_advance_it_once(self) -> None:
        work, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.create_tag("A")
        holder, contender = self.race(
            self.applying(tag_link.ADD_WORK_HANDLER, self.link("ADD_WORK_TAG", work, tag, 0)),
            lambda: self.send(self.link("ADD_WORK_TAG", work, tag, 0)), serializable=True)
        self.assertEqual(holder[1]["changed"], True)
        self.assertEqual((contender[1]["code"], contender[1]["changed"]), ("ACKNOWLEDGED", False))
        self.assertEqual(self.revisions("work-tag"), {links.WORK.scope_id(work, tag): 1})


class LifecycleTests(TagSyncTestCase):
    def test_delete_and_merge_answers(self) -> None:
        source, target, gone = self.create_tag("A"), self.create_tag("B"), self.create_tag("C")
        self.assertEqual(self.send(self.envelope("DELETE_TAG", gone, {}))[1]["changed"], True)
        self.assertEqual(self.send(self.envelope("DELETE_TAG", gone, {}))[1]["changed"], False)
        self.assertEqual(self.send(self.merge(source, gone)), (409, {"code": "TAG_DELETED", "tag_id": gone}))
        self.assertEqual(self.send(self.merge(gone, source)), (409, {"code": "TAG_DELETED", "tag_id": gone}))
        unknown = generate("T")
        self.assertEqual(self.send(self.merge(unknown, source)),
                         (404, {"code": "ENTITY_NOT_FOUND", "tag_id": unknown}))
        status, merged = self.send(self.merge(source, target))
        self.assertEqual((status, merged["canonical_tag_id"], merged["canonical_name"]), (200, target, "B"))
        third = self.create_tag("D")
        self.assertEqual(self.send(self.merge(third, source)),
                         (404, {"code": "ENTITY_NOT_FOUND", "tag_id": source}))
        self.assertEqual(self.send(self.merge(source, third)),
                         (409, {"code": "TAG_MERGED", "tag_id": source, "target_tag_id": target}))
        self.assertEqual(self.send(self.envelope("DELETE_TAG", source, {})),
                         (409, {"code": "TAG_MERGED", "tag_id": source, "target_tag_id": target}))
        self.assert_integrity()

    def test_crossed_merges_leave_one_tag(self) -> None:
        first, second = self.create_tag("A"), self.create_tag("B")
        holder, contender = self.race(self.applying(tag_handlers.MERGE_HANDLER, self.merge(first, second)),
                                      lambda: self.send(self.merge(second, first)), serializable=True)
        self.assertEqual(holder[0], 200)
        # It waited for the first merge and found its target merged away.
        self.assertEqual(contender, (404, {"code": "ENTITY_NOT_FOUND", "tag_id": first}))
        self.assertEqual([row["id"] for row in tag_commands.all_tags(self.db, self.ctx)], [second])
        self.assert_integrity()

    def test_dependencies_name_acknowledged_operations_of_the_device(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "W")
        create = self.create("Ethics")
        self.send(create)
        add = self.link("ADD_WORK_TAG", work, create["entity_id"], 0, depends_on=[create["op_id"]])
        self.assertEqual(self.send(add)[0], 200)
        orphan = self.link("REMOVE_WORK_TAG", work, create["entity_id"], 1, depends_on=[str(uuid.uuid4())])
        self.assertEqual(self.send(orphan), (400, {"code": "UNSATISFIED_DEPENDENCY"}))
        self.assertEqual(len(self.ledger()), 2)


class IsolationTests(TagSyncTestCase):
    def test_another_library_cannot_see_or_change_these_tags(self) -> None:
        work, folder, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.folder(), self.create_tag("Ethics")
        other = self.other_actor()
        for data, answer in (
                (self.link("ADD_WORK_TAG", work, tag, 0), (404, {"code": "ENTITY_NOT_FOUND", "work_id": work,
                                                                 "tag_id": tag})),
                (self.link("ADD_FOLDER_TAG", folder, tag, 0), (404, {"code": "ENTITY_NOT_FOUND",
                                                                     "folder_id": folder, "tag_id": tag})),
                (self.envelope("DELETE_TAG", tag, {}), (200, {"code": "ACKNOWLEDGED", "tag_id": tag,
                                                              "changed": False, **tags.EMPTY_AFFECTED})),
                (self.merge(tag, generate("T")), (404, {"code": "ENTITY_NOT_FOUND", "tag_id": tag}))):
            with self.subTest(operation=data["operation"]):
                data["device_id"] = str(other.context.device_id)
                self.assertEqual(self.send(data, other.context), answer)
        # Their own Work cannot take this Library's Tag either.
        with facade_context.acting_as(other.context):
            theirs = works_fixtures.add_work(self.db, self.ctx, self.storage, "Theirs")
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", theirs, tag, 0) | {
            "device_id": str(other.context.device_id)}, other.context)[1]["code"], "ENTITY_NOT_FOUND")
        self.assertEqual(len(tag_commands.all_tags(self.db, self.ctx)), 1)
        self.assertEqual(self.count("work_tags"), 0)

    def test_a_reader_cannot_send_tag_operations(self) -> None:
        reader = self.reader_context()
        data = self.create("Ethics") | {"device_id": str(reader.device_id)}
        with self.assertRaises(AccessRefused):
            self.send(data, reader)
        self.assertEqual(self.count("tags"), 0)


class RecreatedWorkTagTests(TagSyncTestCase):
    # Importing the class itself would run its tests in this module too.
    recreate = test_works_sync.RecreatedWorkTests.recreate

    def test_a_link_base_from_before_a_work_delete_never_lands_on_the_recreated_work(self) -> None:
        tag = self.create_tag("Ethics")
        work_id = "W-" + uuid.uuid4().hex.upper()
        self.recreate(work_id)
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", work_id, tag, 0))[1]["server_revision"], 1)
        self.assertIsNotNone(work_commands.delete(self.db, self.ctx, work_id))
        self.recreate(work_id)
        self.assertEqual(self.send(self.link("REMOVE_WORK_TAG", work_id, tag, 1))[1]["changed"], False)
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", work_id, tag, 1)), (409, {
            "code": "REVISION_CONFLICT", "work_id": work_id, "tag_id": tag, "current_revision": 2,
            "current_state": False, "requested_state": True}))


class AnswerTests(TagSyncTestCase):
    """The answers the decision tables above leave out, spelled out."""

    def test_refused_creates(self) -> None:
        ethics = self.create_tag("Ethics")
        for data in (self.create("Ethics", "T-1"), self.create("  "), self.create("x" * (tag_rules.MAX_NAME_BYTES + 1)),
                     self.envelope("CREATE_TAG", generate("T"), {"name": "Base", "color": "#6d6cf7"}, 0)):
            with self.subTest(data=data["payload"], entity_id=data["entity_id"]):
                expected = "INVALID_BASE_REVISION" if data["base_revision"] == 0 else "INVALID_ENVELOPE"
                self.assertEqual(self.send(data), (400, {"code": expected}))
        self.assertEqual([row["id"] for row in tag_commands.all_tags(self.db, self.ctx)], [ethics])

    def test_link_answers(self) -> None:
        work, folder, tag = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.folder(), self.create_tag("Ethics")
        missing = generate("T")
        for operation, owner, key in (("WORK", work, "work_id"), ("FOLDER", folder, "folder_id")):
            add, remove = "ADD_%s_TAG" % operation, "REMOVE_%s_TAG" % operation
            with self.subTest(operation=operation):
                self.assertEqual(self.send(self.link(add, owner, tag, 0)), (200, {
                    "code": "ACKNOWLEDGED", "changed": True, "present": True, "server_revision": 1, key: owner,
                    "tag_id": tag, "tag": {"id": tag, "name": "Ethics", "color": "#6d6cf7"}}))
                self.assertEqual(self.send(self.link(remove, owner, tag, 5)), (400, {
                    "code": "FUTURE_REVISION", key: owner, "tag_id": tag, "current_revision": 1,
                    "current_state": True, "requested_state": False}))
                status, removed = self.send(self.link(remove, owner, tag, 1))
                self.assertEqual((status, removed["present"], removed["server_revision"]), (200, False, 2))
                self.assertEqual(self.send(self.link(add, owner, missing, 0)),
                                 (404, {"code": "ENTITY_NOT_FOUND", key: owner, "tag_id": missing}))
                self.assertEqual(self.send(self.envelope(add, owner, {"tag_id": tag}, None)),
                                 (400, {"code": "INVALID_BASE_REVISION"}))
                self.assertEqual(self.send(self.link(add, owner, " x", 0)), (400, {"code": "INVALID_ENVELOPE"}))
                self.assertEqual(self.send(self.link(add, owner, "T" * 201, 0)), (400, {"code": "INVALID_ENVELOPE"}))

    def test_delete_and_merge_answers(self) -> None:
        work, folder = works_fixtures.add_work(self.db, self.ctx, self.storage, "W"), self.folder()
        source, target, gone = self.create_tag("A"), self.create_tag("B"), self.create_tag("C")
        self.send(self.link("ADD_WORK_TAG", work, source, 0))
        self.send(self.link("ADD_WORK_TAG", work, gone, 0))
        self.send(self.link("ADD_FOLDER_TAG", folder, source, 0))
        self.assertEqual(self.send(self.envelope("DELETE_TAG", gone, {})), (200, {
            "code": "ACKNOWLEDGED", "changed": True, "tag_id": gone, "affected_work_ids": [work],
            "affected_folder_ids": [], "affected_tag_options_work_ids": [work],
            "affected_tag_options_folder_ids": []}))
        self.assertEqual(self.send(self.envelope("DELETE_TAG", gone, {})), (200, {
            "code": "ACKNOWLEDGED", "changed": False, "tag_id": gone, "affected_work_ids": [],
            "affected_folder_ids": [], "affected_tag_options_work_ids": [],
            "affected_tag_options_folder_ids": []}))
        self.assertEqual(self.send(self.link("ADD_WORK_TAG", work, gone, 2)),
                         (409, {"code": "TAG_DELETED", "tag_id": gone, "work_id": work}))
        self.assertEqual(self.send(self.merge(source, source)), (400, {"code": "INVALID_ENVELOPE"}))
        self.assertEqual(self.send(self.merge(source, target)), (200, {
            "code": "ACKNOWLEDGED", "changed": True, "tag_id": source, "canonical_tag_id": target,
            "canonical_name": "B", "affected_work_ids": [work], "affected_folder_ids": [folder],
            "affected_tag_options_work_ids": [work], "affected_tag_options_folder_ids": [folder]}))
        self.assertEqual(self.send(self.link("REMOVE_WORK_TAG", work, source, 1)),
                         (409, {"code": "TAG_MERGED", "tag_id": source, "target_tag_id": target, "work_id": work}))
        self.assertEqual(self.send(self.envelope("DELETE_TAG", target, {"x": 1})), (400, {"code": "INVALID_ENVELOPE"}))
