"""Commands keep ``derived.work_search`` current (L-S-1 #637; §8.3).

Every command that changes a search input refreshes the Work's row in its
own transaction: a Work create (with its initial roles), a title, abstract
or author-text change, a Research Note change, a role link or unlink, and a
Person's name or aliases (every Work credited to the Person, including a
credit promoted into an alias). The fan-out races of §8.3 are run with
paused transactions: a rename against a role link of the same Person, in
both orders, a rename against a role change on the same Work, in both
orders, and a metadata command committed while a refresh holds the row.
"""

from __future__ import annotations

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.people import persons, roles
from backend.domain.search import refresh
from backend.domain.works import metadata
from tests.pg.test_search_refresh import SearchTestCase
from backend.domain.people import person_commands
from backend.domain.people import role_commands
from tests import people_fixtures
from backend.domain.works import work_commands
from tests import works_fixtures


class CommandRefreshTests(SearchTestCase):
    def norm(self, work_id: str, column: str) -> str:
        row = self.row(work_id)
        assert row is not None, work_id
        return str(row[column])

    def test_a_created_work_has_its_row(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Created", abstract="Its abstract", text_content="Its note", author_text="Its author")
        self.assertEqual(self.norm(work, "text_norm"), "created its author its abstract its note")
        self.assertTrue(self.matches(work, "creat"))

    def test_initial_roles_are_in_the_row(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "With people")
        person = people_fixtures.add_person(self.db, self.ctx, "Ana", "Initial")
        role_commands.insert_initial(self.db, self.ctx, work, [{"person_id": person, "role_type": "Author"}])
        self.assertEqual(self.norm(work, "people_norm"), "ana initial")

    def test_title_abstract_and_author_text_changes_refresh_the_row(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Old")
        work_commands.update_metadata(self.db, self.ctx, work, {"title": "Πολιτεία", "abstract": "Infix understatement",
                                                 "author_text": "Plato"})
        self.assertEqual(self.norm(work, "title_norm"), "πολιτεια")
        self.assertEqual(self.norm(work, "text_norm"), "πολιτεια plato infix understatement")
        self.assertTrue(self.matches(work, "ΠΟΛΙΤ"))

    def test_a_field_search_does_not_read_leaves_the_row_alone(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Steady")
        before = self.sql("SELECT updated_at FROM derived.work_search WHERE work_id = %s", (work,))
        work_commands.update_metadata(self.db, self.ctx, work, {"status": "In Progress", "year": "1999"})
        after = self.sql("SELECT updated_at FROM derived.work_search WHERE work_id = %s", (work,))
        self.assertEqual(before, after)
        self.assertEqual(metadata.SEARCHED_WORK_COLUMNS, {"title", "abstract", "author_text", "my_summary"})

    def test_a_research_note_change_refreshes_the_row_and_a_private_note_does_not(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Noted")
        work_commands.update_metadata(self.db, self.ctx, work, {"text_content": "Trešnja in bloom"})
        self.assertIn("tresnja in bloom", self.norm(work, "text_norm"))
        work_commands.update_metadata(self.db, self.ctx, work, {"private_notes": "hidden words"})
        self.assertNotIn("hidden", self.norm(work, "text_norm"))
        work_commands.update_metadata(self.db, self.ctx, work, {"text_content": ""})
        self.assertEqual(self.norm(work, "text_norm"), "noted")

    def test_role_link_and_unlink_refresh_the_row(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Linked")
        person = people_fixtures.add_person(self.db, self.ctx, "Λόγος", "Writer")
        role_commands.add(self.db, self.ctx, person, work, "Author")
        self.assertEqual(self.norm(work, "people_norm"), "λογοσ writer")
        self.assertTrue(self.matches(work, "λογ"))
        role_commands.remove(self.db, self.ctx, work, person, "Author")
        self.assertEqual(self.norm(work, "people_norm"), "")

    def test_a_person_rename_or_alias_change_refreshes_every_credited_work(self) -> None:
        first = works_fixtures.add_work(self.db, self.ctx, self.storage, "First")
        second = works_fixtures.add_work(self.db, self.ctx, self.storage, "Second")
        unrelated = works_fixtures.add_work(self.db, self.ctx, self.storage, "Unrelated")
        person = people_fixtures.add_person(self.db, self.ctx, "Old", "Name")
        role_commands.add(self.db, self.ctx, person, first, "Author")
        role_commands.add(self.db, self.ctx, person, second, "Editor")
        person_commands.update_profile(self.db, self.ctx, person, {"first_name": "Ćiril", "aliases": "Kyrill"})
        for work in (first, second):
            self.assertEqual(self.norm(work, "people_norm"), "kyrill\nciril name")
        self.assertEqual(self.norm(unrelated, "people_norm"), "")

    def test_a_credit_promoted_into_an_alias_reaches_every_credited_work(self) -> None:
        first = works_fixtures.add_work(self.db, self.ctx, self.storage, "First")
        second = works_fixtures.add_work(self.db, self.ctx, self.storage, "Second")
        person = people_fixtures.add_person(self.db, self.ctx, "Fyodor", "Dostoevsky")
        role_commands.add(self.db, self.ctx, person, first, "Author")
        role_commands.add(self.db, self.ctx, person, second, "Author", "Ф. М. Достоевский")
        # Serbian letters read as Latin; й is not one of them and stays (§8.3).
        promoted = "f. m. dostoevskiй"
        self.assertIn(promoted, self.norm(first, "people_norm").split("\n"))
        self.assertIn(promoted, self.norm(second, "people_norm").split("\n"))

    def test_a_deleted_work_has_no_row(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Doomed")
        work_commands.delete(self.db, self.ctx, work)
        self.assertIsNone(self.row(work))


class FanOutRaceTests(SearchTestCase):
    """§8.3 fan-out inputs: the Person row is where a rename and a link meet."""

    def setUp(self) -> None:
        super().setUp()
        self.first = works_fixtures.add_work(self.db, self.ctx, self.storage, "First")
        self.second = works_fixtures.add_work(self.db, self.ctx, self.storage, "Second")
        self.person = people_fixtures.add_person(self.db, self.ctx, "Before", "Rename")
        role_commands.add(self.db, self.ctx, self.person, self.first, "Author")

    def rename(self, scope: LibraryScope) -> None:
        self.assertTrue(persons.lock(scope, self.person))
        persons.set_field(scope, self.person, "first_name", "After")

    def link_second(self, scope: LibraryScope) -> None:
        roles.set_role(scope, roles.Role(self.second, self.person, "Author"), True)

    def assert_both_renamed(self) -> None:
        for work in (self.first, self.second):
            row = self.row(work)
            assert row is not None
            self.assertEqual(row["people_norm"], "after rename", work)

    def test_a_rename_committed_while_a_link_waits_reaches_the_new_link(self) -> None:
        with self.paused(self.rename):
            thread, out = self.started(self.link_second)
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(out, [None])
        self.assert_both_renamed()

    def test_a_link_committed_while_a_rename_waits_is_renamed_too(self) -> None:
        with self.paused(self.link_second):
            # The link refreshed the second Work with the old name and holds
            # the Person FOR SHARE; the rename waits, then collects it.
            thread, out = self.started(self.rename)
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(out, [None])
        self.assert_both_renamed()

    def test_a_rename_never_waits_on_a_role_change_holding_the_same_work(self) -> None:
        # A role change locks its Work (FOR NO KEY UPDATE) before the Person;
        # the rename's refresh takes the Work FOR KEY SHARE, which that lock
        # allows, so the two cannot deadlock on a Work they share.
        with self.paused(lambda scope: self.assertTrue(roles.lock_work(scope, self.first))):
            thread, out = self.started(self.rename)
            thread.join(10)
            self.assertFalse(thread.is_alive())
        self.assertEqual(out, [None])
        row = self.row(self.first)
        assert row is not None
        self.assertEqual(row["people_norm"], "after rename")

    def test_a_role_change_on_a_renamed_work_waits_for_the_rename(self) -> None:
        def unlink_first(scope: LibraryScope) -> None:
            roles.set_role(scope, roles.Role(self.first, self.person, "Author"), False)

        with self.paused(self.rename):
            thread, out = self.started(unlink_first)
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(out, [None])
        row = self.row(self.first)
        assert row is not None
        self.assertEqual(row["people_norm"], "")

    def test_a_metadata_command_committed_while_a_refresh_holds_the_row_wins(self) -> None:
        def retitle(scope: LibraryScope) -> None:
            row = metadata.target(scope, self.first, for_update=True)
            assert row is not None
            metadata.set_synced_field(scope, row, "title", "Retitled")

        # A rebuild batch (any refresh) read the old title and holds the row.
        with self.paused(lambda scope: refresh.refresh_work_search(scope, [self.first])):
            thread, out = self.started(retitle)
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(len(out), 1)
        row = self.row(self.first)
        assert row is not None
        self.assertEqual(row["title_norm"], "retitled")
