"""The Person merge on PostgreSQL (#807): its plan and writes, the refusals, the sync gate, the routes."""

from __future__ import annotations

import uuid
from functools import partial
from typing import Any, Optional

from backend.domain import request_outcomes
from backend.domain.request_outcomes import RequestKey
from backend.domain.identity.authorization import AccessRefused
from backend.domain.entity_ids import generate
from backend.domain.identity.library_scope import LibraryScope
from backend.media.person_image import PortraitImage, decode_and_transcode
from backend.storage.objects import LocalFilesystemStorage
from backend.domain.people import group_commands, merge, person_commands, persons, role_commands, roles
from backend.sync.handlers.work_role import RoleFiling
from tests import people_fixtures, works_fixtures
from tests.pg.test_people_facade import PeopleFacadeTestCase
from tests.pg.statements import scoped_statements
from tests.narrowing import require
from tests.pg.test_people_sync import PeopleSyncTestCase
from tests.pg.test_server_api_people import portrait_png
from tests.request_keys import test_key
from tests.route_calls import call_route


def new_person_id() -> str:
    return "P-" + uuid.uuid4().hex.upper()


class PersonMergeTestCase(PeopleSyncTestCase):
    def person(self, first: str, last: str, **fields: Any) -> str:
        return people_fixtures.add_person(self.db, self.ctx, first, last, **fields)

    def work(self, title: str) -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title)

    def preview(self, source: str, target: str) -> dict[str, Any]:
        return person_commands.merge_preview(self.db, self.ctx, source, target)

    def upload_portrait(self, person_id: str, color: tuple[int, int, int]) -> str:
        encoded = require(decode_and_transcode(portrait_png(color)))
        base = self.revision("person-field", persons.scope_id(person_id, "image_url"))
        row = require(person_commands.upload_portrait(
            self.db, self.ctx, LocalFilesystemStorage.for_config(self.storage), person_id, base,
            lambda: PortraitImage(*encoded)))
        return str(row["portrait"])

    def merge(self, source: str, target: str, plan_token: Optional[str] = None) -> dict[str, Any]:
        token = plan_token or self.preview(source, target)["plan_token"]
        return person_commands.merge_persons(self.db, self.ctx, source, target, token, merge_key())

    def refused(self, source: str, target: str, plan_token: Optional[str] = None) -> tuple[int, dict[str, Any]]:
        with self.assertRaises(merge.MergeRefused) as caught:
            self.merge(source, target, plan_token)
        return caught.exception.status, caught.exception.result

    def profile(self, person_id: str) -> dict[str, Any]:
        found = self.run_command(lambda scope: persons.person(scope, person_id))
        assert found is not None
        return found

    def credits(self, person_id: str) -> list[tuple[str, str, Optional[str]]]:
        return [(row["work_id"], row["role_type"], row["credit_name"]) for row in self.sql(
            "SELECT work_id, role_type, credit_name FROM prks.roles WHERE person_id = %s"
            " ORDER BY work_id, role_type", (person_id,))]

    def members(self, person_id: str) -> set[str]:
        return {row["group_id"] for row in self.sql(
            "SELECT group_id FROM prks.person_group_members WHERE person_id = %s", (person_id,))}

    def revision(self, scope_type: str, scope_id: str) -> int:
        return self.revisions(scope_type).get(scope_id, 0)

    def draft(self, *credits: tuple[str, str] | tuple[str, str, str]) -> str:
        """A ready Processing item whose draft credits ``(person, role[, printed name])`` in order."""
        item_id = "PI-" + uuid.uuid4().hex.upper()
        library = self.actor.library_id
        self.sql("INSERT INTO prks.processing_items (library_id, id, original_filename, object_locator, sha256,"
                 " byte_size, upload_key) VALUES (%s, %s, 'a.pdf', %s, %s, 1, %s)",
                 (library, item_id, item_id + ".pdf", "0" * 64, item_id))
        self.sql("INSERT INTO prks.processing_item_drafts (library_id, item_id) VALUES (%s, %s)", (library, item_id))
        for index, (person_id, role_type, *name) in enumerate(credits):
            self.sql("INSERT INTO prks.processing_item_roles (library_id, item_id, person_id, role_type, order_index,"
                     " credit_name) VALUES (%s, %s, %s, %s, %s, %s)",
                     (library, item_id, person_id, role_type, index, name[0] if name else ""))
        return item_id


class MergeTests(PersonMergeTestCase):
    def test_credits_groups_names_and_empty_fields_move_and_the_source_is_retired(self) -> None:
        source = self.person("I.", "Kant", aliases="Kant I", about="Philosopher", birth_date="1724")
        target = self.person("Immanuel", "Kant", aliases="Kant", birth_date="1724-04-22")
        only_source, shared, other = self.work("Critique"), self.work("Groundwork"), self.work("Lectures")
        role_commands.add(self.db, self.ctx, source, only_source, "Author")
        role_commands.add(self.db, self.ctx, source, shared, "Author", credit_name="Kant, I.")
        role_commands.add(self.db, self.ctx, target, shared, "Author")
        role_commands.add(self.db, self.ctx, source, other, "Editor")
        both, extra = group_commands.create(self.db, self.ctx, "Both"), group_commands.create(self.db, self.ctx, "Extra")
        for group_id, person_id in ((both, source), (both, target), (extra, source)):
            group_commands.add_member(self.db, self.ctx, group_id, person_id)
        field_revision = self.revision("person-field", persons.scope_id(source, "about"))

        preview = self.preview(source, target)
        self.assertEqual((preview["source"]["name"], preview["target"]["name"]), ("I. Kant", "Immanuel Kant"))
        self.assertEqual(preview["credits"], {"moved": 2, "shared": 1, "works": 3})
        self.assertEqual(preview["groups"], {"added": [{"id": extra, "name": "Extra"}],
                                             "shared": [{"id": both, "name": "Both"}]})
        self.assertEqual(preview["aliases"], {"added": ["I. Kant", "Kant I"], "after": "Kant, I. Kant, Kant I"})
        self.assertEqual(preview["fields"], {
            "filled": [{"field": "about", "value": "Philosopher"}],
            "dropped": [{"field": "birth_date", "value": "1724", "kept": "1724-04-22"}]})
        self.assertEqual(preview["drafts"], 0)

        merged = self.merge(source, target)

        self.assertEqual(merged, {"status": "merged", "person_id": source, "target_person_id": target, "credits_moved": 2})
        self.assertEqual(self.sql("SELECT id FROM prks.persons WHERE id = %s", (source,)), [])
        self.assertEqual(self.sql("SELECT target_person_id FROM prks.person_merges WHERE person_id = %s",
                                  (source,)), [{"target_person_id": target}])
        self.assertEqual(self.credits(source), [])
        self.assertEqual(sorted(self.credits(target)), sorted([
            (only_source, "Author", None), (shared, "Author", "Kant, I."), (other, "Editor", None)]))
        self.assertEqual(self.members(target), {both, extra})
        self.assertEqual(self.members(source), set())
        kept = self.profile(target)
        self.assertEqual((kept["first_name"], kept["last_name"], kept["aliases"], kept["about"], kept["birth_date"]),
                         ("Immanuel", "Kant", "Kant, I. Kant, Kant I", "Philosopher", "1724-04-22"))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.person_aliases WHERE person_id = %s",
                                  (source,)), [{"n": 0}])
        for role in (roles.Role(only_source, target, "Author"), roles.Role(shared, target, "Author"),
                     roles.Role(other, target, "Editor")):
            with self.subTest(role=role):
                self.assertGreater(self.revision(*role.revision_scope()), 0)
        self.assertGreater(self.revision("person-field", persons.scope_id(source, "about")), field_revision)
        for role in (roles.Role(only_source, source, "Author"), roles.Role(shared, source, "Author")):
            with self.subTest(tombstoned=role):
                self.assertEqual(self.revision(*role.revision_scope()), 2)

    def test_a_target_without_a_name_takes_the_sources_and_no_alias_repeats_a_name(self) -> None:
        source, target = self.person("Ann", "Lee", aliases="A. Lee"), self.person("", "", aliases="Annie")
        self.merge(source, target)
        kept = self.profile(target)
        self.assertEqual((kept["first_name"], kept["last_name"], kept["aliases"]), ("Ann", "Lee", "Annie, A. Lee"))

        twin_source, twin_target = self.person("Testperson", "Delta1020"), self.person("testperson ", "DELTA1020")
        preview = self.preview(twin_source, twin_target)
        self.assertEqual(preview["aliases"], {"added": [], "after": ""})
        self.merge(twin_source, twin_target)
        self.assertEqual(self.profile(twin_target)["aliases"], "")

    def test_an_uploaded_portrait_moves_only_to_a_person_without_one(self) -> None:
        source, target = self.person("Ada", "L"), self.person("Ada", "Lovelace")
        picture = self.upload_portrait(source, (1, 2, 3))
        self.assertEqual(self.preview(source, target)["portrait"], "moved")
        revision = self.revision("person-field", persons.scope_id(target, "image_url"))
        self.merge(source, target)
        self.assertEqual(self.profile(target)["portrait"], picture)
        self.assertEqual(self.revision("person-field", persons.scope_id(target, "image_url")), revision + 1)

        # A URL of the merged Person does not replace the picture of the one kept.
        linked = self.person("Ada", "Byron", image_url="https://example.org/ada.png")
        preview = self.preview(linked, target)
        self.assertEqual((preview["portrait"], preview["fields"]["filled"]), ("dropped", []))
        self.merge(linked, target)
        self.assertEqual((self.profile(target)["portrait"], self.profile(target)["image_url"]), (picture, ""))

    def test_another_library_reaches_no_portrait_and_merges_none(self) -> None:
        source, target = self.person("Ada", "L"), self.person("Ada", "Lovelace")
        self.upload_portrait(source, (1, 2, 3))
        self.upload_portrait(target, (3, 2, 1))
        other = self.other_actor().context
        theirs = people_fixtures.add_person(self.db, other, "Ada", "Byron")
        objects = LocalFilesystemStorage.for_config(self.storage)
        encoded = require(decode_and_transcode(portrait_png((9, 9, 9))))

        def rows() -> tuple[Any, ...]:
            return (self.sql("SELECT * FROM prks.persons ORDER BY id"), self.revisions("person-field"),
                    self.sql("SELECT * FROM prks.object_cleanup_claims"), self.count("person_merges"))

        before = rows()
        self.assertIsNone(person_commands.detail(self.db, other, source))
        with self.assertRaises(LookupError):
            person_commands.upload_portrait(self.db, other, objects, source, 0, lambda: PortraitImage(*encoded))
        with self.assertRaises(LookupError):
            person_commands.remove_uploaded_portrait(self.db, other, source, 1)
        for ctx in (self.ctx, other):
            for pair in ((source, theirs), (theirs, target)):
                with self.subTest(mine=ctx is self.ctx, pair=pair), self.assertRaises(merge.MergeRefused) as caught:
                    person_commands.merge_persons(self.db, ctx, *pair, "0" * 64, merge_key())
                self.assertEqual(caught.exception.status, 404)
        with self.assertRaises(merge.MergeRefused):
            person_commands.merge_preview(self.db, other, source, target)
        self.assertEqual(rows(), before)

    def test_a_name_with_a_comma_is_not_an_alias(self) -> None:
        source, target = self.person("Smith,", "John"), self.person("John", "Smith")
        self.assertEqual(self.preview(source, target)["aliases"]["added"], [])

    def test_processing_drafts_credit_the_target(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        both = self.draft((target, "Author"), (source, "Author"), (source, "Editor"))
        alone = self.draft((source, "Translator"))
        self.assertEqual(self.preview(source, target)["drafts"], 2)
        self.merge(source, target)
        self.assertEqual([(row["person_id"], row["role_type"]) for row in self.sql(
            "SELECT person_id, role_type FROM prks.processing_item_roles WHERE item_id = %s ORDER BY order_index",
            (both,))], [(target, "Author"), (target, "Editor")])
        self.assertEqual([row["person_id"] for row in self.sql(
            "SELECT person_id FROM prks.processing_item_roles WHERE item_id = %s", (alone,))], [target])
        self.assertEqual({row["id"]: row["revision"] for row in self.sql(
            "SELECT id, revision FROM prks.processing_items")}, {both: 1, alone: 1})

    def test_a_shared_draft_credit_keeps_the_source_printed_name(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        empty = self.draft((target, "Author"), (source, "Author", "A. Writer"))
        named = self.draft((target, "Author", "Leigh, A."), (source, "Author", "A. Writer"))
        self.merge(source, target)
        self.assertEqual({row["item_id"]: (row["person_id"], row["credit_name"]) for row in self.sql(
            "SELECT item_id, person_id, credit_name FROM prks.processing_item_roles")},
            {empty: (target, "A. Writer"), named: (target, "Leigh, A.")})

    def test_a_version_credit_is_shared_only_with_the_same_version(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        work = self.work("Essays")
        version = generate("MF")
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id) VALUES (%s, %s, %s)",
                 (self.actor.library_id, version, work))
        for order, (person_id, manifestation_id, credit_name) in enumerate((
                (source, None, "A. Lee"), (target, None, None),
                (source, version, "Lee, A."), (target, version, None))):
            self.sql("INSERT INTO prks.roles (library_id, work_id, person_id, role_type, order_index, credit_name,"
                     " manifestation_id) VALUES (%s, %s, %s, 'Translator', %s, %s, %s)",
                     (self.actor.library_id, work, person_id, order, credit_name, manifestation_id))
        other = self.work("Letters")
        self.sql("INSERT INTO prks.roles (library_id, work_id, person_id, role_type, order_index, manifestation_id)"
                 " VALUES (%s, %s, %s, 'Translator', 0, NULL)", (self.actor.library_id, other, source))
        self.assertEqual(self.preview(source, target)["credits"], {"moved": 1, "shared": 2, "works": 2})
        self.merge(source, target)
        self.assertEqual(self.sql(
            "SELECT work_id, manifestation_id, credit_name FROM prks.roles WHERE person_id = %s"
            " ORDER BY work_id, manifestation_id NULLS FIRST", (target,)),
            sorted([{"work_id": work, "manifestation_id": None, "credit_name": "A. Lee"},
                    {"work_id": work, "manifestation_id": version, "credit_name": "Lee, A."},
                    {"work_id": other, "manifestation_id": None, "credit_name": None}],
                   key=lambda row: (row["work_id"], row["manifestation_id"] is not None)))
        self.assertEqual(self.credits(source), [])

    def test_the_statements_do_not_grow_with_the_credits(self) -> None:
        def statements(n: int) -> int:
            source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
            for index in range(n):
                shared, moved = self.work("Shared %d" % index), self.work("Moved %d" % index)
                role_commands.add(self.db, self.ctx, source, shared, "Author", credit_name="A. Lee")
                role_commands.add(self.db, self.ctx, target, shared, "Author")
                role_commands.add(self.db, self.ctx, source, moved, "Editor")
            self.draft((target, "Author"), (source, "Author"))
            token = self.preview(source, target)["plan_token"]
            return len(scoped_statements(lambda: person_commands.merge_persons(
                self.db, self.ctx, source, target, token, merge_key()))[1])

        self.assertEqual(statements(2), statements(7))

    def test_a_chain_is_flattened_and_the_old_id_reads_as_the_last_target(self) -> None:
        first, second, last = self.person("A", "One"), self.person("A", "Two"), self.person("A", "Three")
        self.merge(first, second)
        self.merge(second, last)
        self.assertEqual({row["person_id"]: row["target_person_id"] for row in self.sql(
            "SELECT person_id, target_person_id FROM prks.person_merges")}, {first: last, second: last})
        found = person_commands.detail(self.db, self.ctx, first)
        assert found is not None
        self.assertEqual((found["id"], found["merged_from"]), (last, first))
        self.assertNotIn("merged_from", person_commands.detail(self.db, self.ctx, last) or {})


class RefusalTests(PersonMergeTestCase):
    def test_a_refused_merge_changes_nothing(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        missing = new_person_id()
        with self.assertRaises(merge.MergeRefused) as same:
            self.preview(source, source)
        self.assertEqual((same.exception.status, same.exception.result["code"]), (400, "MERGE_SAME_PERSON"))
        with self.assertRaises(merge.MergeRefused) as absent:
            self.preview(source, missing)
        self.assertEqual((absent.exception.status, absent.exception.result),
                         (404, {"code": "ENTITY_NOT_FOUND", "person_id": missing}))
        work_id = self.work("Essay")
        token = self.preview(source, target)["plan_token"]
        role_commands.add(self.db, self.ctx, source, work_id, "Author")
        status, result = self.refused(source, target, token)
        self.assertEqual((status, result["code"]), (409, "MERGE_PLAN_CHANGED"))
        self.assertNotEqual(result["plan_token"], token)
        self.assertEqual(self.credits(source), [(work_id, "Author", None)])
        self.assertEqual(self.count("person_merges"), 0)

    def test_a_merged_id_is_refused_on_either_side(self) -> None:
        source, target, third = self.person("Ann", "Lee"), self.person("Ann", "Leigh"), self.person("A", "L")
        self.merge(source, target)
        expected = (409, {"code": "PERSON_MERGED", "person_id": source, "target_person_id": target})
        with self.assertRaises(merge.MergeRefused) as again:
            self.preview(source, third)
        self.assertEqual((again.exception.status, again.exception.result), expected)
        with self.assertRaises(merge.MergeRefused) as into:
            self.preview(third, source)
        self.assertEqual((into.exception.status, into.exception.result), expected)

    def test_a_reader_cannot_preview_or_merge(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        with self.assertRaises(AccessRefused):
            person_commands.merge_preview(self.db, self.reader_context(), source, target)
        token = self.preview(source, target)["plan_token"]
        with self.assertRaises(AccessRefused):
            person_commands.merge_persons(self.db, self.reader_context(), source, target, token, merge_key())
        self.assertEqual(self.count("person_merges"), 0)


class SyncGateTests(PersonMergeTestCase):
    def test_every_operation_naming_the_merged_person_is_refused_and_the_target_is_untouched(self) -> None:
        source, target = self.create_person(), self.create_person(first_name="Bo")
        group_id = self.create_group("Readers")
        work_id = self.work("Essay")
        self.merge(source, target)
        merged = {"code": "PERSON_MERGED", "person_id": source, "target_person_id": target}
        for data, extra in (
                (self.person_field(source, "about", "x", 0), {"field": "about"}),
                (self.envelope("DELETE_PERSON", source, {}), {}),
                (self.envelope("CREATE_PERSON", source, {name: "" for name in persons.FIELDS}), {}),
                (self.member("ADD_PERSON_GROUP_MEMBER", group_id, source, 0), {"group_id": group_id}),
                (self.member("REMOVE_PERSON_GROUP_MEMBER", group_id, source, 0), {"group_id": group_id}),
                (self.role("ADD_WORK_PERSON_ROLE", work_id, source, 0, credit=""),
                 {"work_id": work_id, "role_type": "Author"}),
                (self.role("REMOVE_WORK_PERSON_ROLE", work_id, source, 0),
                 {"work_id": work_id, "role_type": "Author"})):
            with self.subTest(operation=data["operation"]):
                self.assertEqual(self.send(data), (409, {**extra, **merged}))
                self.assertEqual(self.ledger()[-1]["status"], "PERSON_MERGED")
        self.assertEqual(self.sql("SELECT id FROM prks.persons WHERE id = %s", (source,)), [])
        self.assertEqual((self.credits(target), self.members(target)), ([], set()))
        self.assertEqual(self.profile(target)["about"], "")

    def test_a_new_work_crediting_the_merged_person_is_refused(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        self.merge(source, target)
        work_id = "W-" + uuid.uuid4().hex.upper()
        gone = "P-" + uuid.uuid4().hex.upper()
        # A merged Person is refused as merged even after a Person that never existed.
        answer = self.run_command(lambda scope: RoleFiling().prepare(scope, work_id, {"roles": [
            {"person_id": gone, "role_type": "Author", "credit_name": ""},
            {"person_id": source, "role_type": "Editor", "credit_name": ""}]}))
        self.assertEqual(answer, (409, {"code": "PERSON_MERGED", "work_id": work_id, "person_id": source,
                                        "target_person_id": target}))


class RaceTests(PersonMergeTestCase):
    def merging(self, source: str, target: str) -> Any:
        token = self.preview(source, target)["plan_token"]
        self.run_command = partial(PeopleFacadeTestCase.run_command, self, serializable=True)  # type: ignore[method-assign]
        return lambda scope: merge.apply(scope, source, target, token)

    def test_a_role_add_waiting_for_the_merge_is_refused_with_the_target(self) -> None:
        source, target = self.create_person(), self.create_person(first_name="Bo")
        work_id = self.work("Essay")
        holder, contender = self.race(self.merging(source, target), lambda: self.send(
            self.role("ADD_WORK_PERSON_ROLE", work_id, source, 0, credit="")))
        self.assertEqual(holder["target_person_id"], target)
        self.assertEqual(contender, (409, {"code": "PERSON_MERGED", "work_id": work_id, "person_id": source,
                                           "role_type": "Author", "target_person_id": target}))
        self.assertEqual(self.count("roles"), 0)

    def test_a_field_edit_waiting_for_the_merge_is_refused_with_the_target(self) -> None:
        source, target = self.create_person(), self.create_person(first_name="Bo")
        holder, contender = self.race(self.merging(source, target), lambda: self.send(
            self.person_field(source, "about", "late", 0)))
        self.assertEqual(holder["person_id"], source)
        self.assertEqual(contender, (409, {"code": "PERSON_MERGED", "person_id": source, "field": "about",
                                           "target_person_id": target}))

    def test_a_merge_waiting_for_a_role_add_carries_the_role(self) -> None:
        source, target = self.create_person(), self.create_person(first_name="Bo")
        work_id = self.work("Essay")
        token = self.preview(source, target)["plan_token"]

        def add(scope: LibraryScope) -> bool:
            return roles.set_role(scope, roles.Role(work_id, source, "Author"), True)

        self.run_command = partial(PeopleFacadeTestCase.run_command, self, serializable=True)  # type: ignore[method-assign]
        holder, contender = self.race(add, lambda: self.refused(source, target, token))
        self.assertTrue(holder)
        self.assertEqual(contender[1]["code"], "MERGE_PLAN_CHANGED")
        self.merge(source, target)
        self.assertEqual(self.credits(target), [(work_id, "Author", None)])


_MERGE_ROUTE = "POST /api/persons/{person_id}/merge"


def merge_key(key: Optional[str] = None, body: Any = None) -> RequestKey:
    return test_key(_MERGE_ROUTE, key, body)


class RequestKeyTests(PersonMergeTestCase):
    """The merge is a keyed request: its outcome row commits with it (#822)."""

    def close(self, key: str) -> dict[str, Any]:
        return request_outcomes.close_request(self.db, self.ctx, key)[0]

    def test_a_closed_key_never_merges(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        key = str(uuid.uuid4())
        self.assertEqual(self.close(key), {"request_key": key, "outcome": "closed"})
        token = self.preview(source, target)["plan_token"]
        with self.assertRaises(request_outcomes.RequestClosed):
            person_commands.merge_persons(self.db, self.ctx, source, target, token, merge_key(key))
        self.assertEqual(self.count("person_merges"), 0)
        self.assertEqual(self.close(key)["outcome"], "closed")

    def test_a_committed_key_closes_with_its_answer(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        key = merge_key()
        answer = person_commands.merge_persons(self.db, self.ctx, source, target,
                                               self.preview(source, target)["plan_token"], key)
        closed = {"request_key": key.key, "outcome": "committed", "route": _MERGE_ROUTE, "response": answer}
        self.assertEqual(self.close(key.key), closed)
        self.assertEqual(self.close(key.key), closed)

    def test_a_lost_answer_is_replayed_and_merges_once(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        token = self.preview(source, target)["plan_token"]
        key = merge_key()
        answer = person_commands.merge_persons(self.db, self.ctx, source, target, token, key)
        again = merge_key(key.key)
        self.assertEqual(person_commands.merge_persons(self.db, self.ctx, source, target, token, again), answer)
        self.assertTrue(again.replayed)
        self.assertEqual(self.count("person_merges"), 1)

    def test_the_key_of_another_merge_is_refused(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        key = merge_key(body={"target_person_id": target})
        person_commands.merge_persons(self.db, self.ctx, source, target, self.preview(source, target)["plan_token"], key)
        other, into = self.person("Bo", "Lee"), self.person("Bo", "Leigh")
        with self.assertRaises(request_outcomes.RequestKeyReused):
            person_commands.merge_persons(self.db, self.ctx, other, into, self.preview(other, into)["plan_token"],
                                          merge_key(key.key, {"target_person_id": into}))
        self.assertEqual(self.count("person_merges"), 1)

    def test_a_refused_merge_leaves_its_key_unused(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        key = str(uuid.uuid4())
        with self.assertRaises(merge.MergeRefused):
            person_commands.merge_persons(self.db, self.ctx, source, target, "0" * 64, merge_key(key))
        self.assertEqual(self.close(key)["outcome"], "closed")

    def test_a_close_waiting_for_the_merge_answers_committed(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        key = merge_key()
        token = self.preview(source, target)["plan_token"]
        self.run_command = partial(PeopleFacadeTestCase.run_command, self, serializable=True)  # type: ignore[method-assign]
        ctx = self.ctx
        holder, contender = self.race(
            lambda scope: request_outcomes.keyed(scope, ctx, key, lambda s: merge.apply(s, source, target, token)),
            lambda: self.close(key.key))
        self.assertEqual(holder["target_person_id"], target)
        self.assertEqual((contender["outcome"], contender["response"]), ("committed", holder))

    def test_a_merge_waiting_for_the_close_is_refused(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        key = str(uuid.uuid4())
        token = self.preview(source, target)["plan_token"]
        ctx = self.ctx
        holder, contender = self.race(lambda scope: request_outcomes.close(scope, ctx, key), lambda: self.refused_with(
            source, target, token, key))
        self.assertEqual(holder["outcome"], "closed")
        self.assertEqual(contender, request_outcomes.CLOSED_CODE)
        self.assertEqual(self.count("person_merges"), 0)

    def refused_with(self, source: str, target: str, token: str, key: str) -> str:
        with self.assertRaises(request_outcomes.RequestClosed) as caught:
            person_commands.merge_persons(self.db, self.ctx, source, target, token, merge_key(key))
        return caught.exception.code

    def test_the_close_route(self) -> None:
        key = str(uuid.uuid4())
        self.assertEqual(call_route(self.library, "POST", f"/api/request-outcomes/{key}/close"),
                         (200, {"request_key": key, "outcome": "closed"}))
        status, answer = call_route(self.library, "POST", "/api/request-outcomes/not-a-uuid/close")
        self.assertEqual((status, answer["code"]), (400, "invalid_request"))


class RouteTests(PersonMergeTestCase):
    def route(self, method: str, target: str, body: Any = None) -> tuple[int, Any]:
        return call_route(self.library, method, target, body)

    def test_preview_merge_and_the_old_link(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        status, preview = self.route("POST", f"/api/persons/{source}/merge-preview", {"target_person_id": target})
        self.assertEqual((status, preview["source"]["name"], preview["target"]["name"]), (200, "Ann Lee", "Ann Leigh"))
        status, merged = self.route("POST", f"/api/persons/{source}/merge", {
            "target_person_id": target, "plan_token": preview["plan_token"]})
        self.assertEqual((status, merged), (200, {"status": "merged", "person_id": source,
                                                  "target_person_id": target, "credits_moved": 0}))
        status, detail = self.route("GET", f"/api/persons/{source}")
        self.assertEqual((status, detail["id"], detail["merged_from"]), (200, target, source))

    def test_a_close_answers_the_merge_as_the_route_did(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        _status, preview = self.route("POST", f"/api/persons/{source}/merge-preview", {"target_person_id": target})
        key = str(uuid.uuid4())
        status, merged = call_route(self.library, "POST", f"/api/persons/{source}/merge", {
            "target_person_id": target, "plan_token": preview["plan_token"]}, request_key=key)
        self.assertEqual(status, 200)
        status, closed = self.route("POST", f"/api/request-outcomes/{key}/close")
        self.assertEqual((status, closed["response"]), (200, merged))

    def test_refusals_carry_their_code(self) -> None:
        source, target = self.person("Ann", "Lee"), self.person("Ann", "Leigh")
        for path, body, expected in (
                ("merge-preview", {"target_person_id": source}, (400, "MERGE_SAME_PERSON")),
                ("merge-preview", {"target_person_id": new_person_id()}, (404, "ENTITY_NOT_FOUND")),
                ("merge-preview", {}, (400, "invalid_request")),
                ("merge-preview", {"target_person_id": "Ann Leigh"}, (400, "invalid_request")),
                ("merge", {"target_person_id": target}, (400, "invalid_request")),
                ("merge", {"target_person_id": target, "plan_token": "0" * 64}, (409, "MERGE_PLAN_CHANGED"))):
            with self.subTest(path=path, body=body):
                status, answer = self.route("POST", f"/api/persons/{source}/{path}", body)
                self.assertEqual((status, answer["code"]), expected)
                self.assertTrue(answer["error"])
        self.assertEqual(self.count("person_merges"), 0)
