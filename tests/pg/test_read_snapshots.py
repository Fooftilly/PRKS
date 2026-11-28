"""Detail, catalog and Graph reads answer from one snapshot (#504, #546, #578).

Each test commits a write from another connection after the read's first
statement, then after its second, and so on to its last. The answer must
equal the answer before the write, and a read after the write must see it.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any
from unittest import mock

from backend.domain.identity.library_scope import LibraryScope
from backend.library import PostgresLibrary
from backend.domain.organization import folder_commands, tag_commands
from backend.domain.people import person_commands, role_commands
from backend.domain.research import argument_commands, concept_commands, index_commands, position_commands
from backend.domain.works import work_commands
from tests import acting_context, people_fixtures, works_fixtures
from tests.pg.test_research_graph import GraphReadTestCase
from tests.route_calls import call_route


class SnapshotTestCase(GraphReadTestCase):
    writes = 0

    def statements(self, read: Callable[[], Any]) -> int:
        real, count = LibraryScope.execute, [0]

        def counted(scope: LibraryScope, query: Any, params: Any = None) -> Any:
            count[0] += 1
            return real(scope, query, params)

        with mock.patch.object(LibraryScope, "execute", autospec=True, side_effect=counted):
            read()
        return count[0]

    def read_with_write(self, read: Callable[[], Any], write: Callable[[int], None], after: int) -> Any:
        """``read``'s answer with ``write`` committed after its statement number ``after``."""
        real, seen = LibraryScope.execute, [0]

        def interleaved(scope: LibraryScope, query: Any, params: Any = None) -> Any:
            result = real(scope, query, params)
            seen[0] += 1
            if seen[0] == after:
                self.writes += 1
                write(self.writes)
            return result

        with mock.patch.object(LibraryScope, "execute", autospec=True, side_effect=interleaved):
            answer = read()
        self.assertGreaterEqual(seen[0], after)
        return answer

    def assert_one_snapshot(self, read: Callable[[], Any], write: Callable[[int], None]) -> None:
        """``write(n)`` must change what ``read`` answers; ``n`` is new on each call."""
        for after in range(1, self.statements(read) + 1):
            with self.subTest(after=after):
                before = read()
                self.assertEqual(self.read_with_write(read, write, after), before)
                self.assertNotEqual(read(), before)


class EntityDetailTests(SnapshotTestCase):
    def test_work_detail(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Paper")
        self.research_note(work, "[[concept:Theory]]")
        self.run_jobs()

        def write(n: int) -> None:
            tag = tag_commands.create(self.db, self.ctx, f"tag {n}")["id"]
            tag_commands.tag_work(self.db, self.ctx, work, tag)
            self.sql("UPDATE prks.works SET title = %s WHERE id = %s", (f"Paper {n}", work))
            self.research_note(work, f"[[concept:Theory]] [[concept:Topic {n}]]")
            self.run_jobs()

        self.assert_one_snapshot(lambda: work_commands.detail(self.db, self.ctx, work), write)

    def test_work_detail_research_refs(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Paper")
        theory = self.concept("Theory")
        self.research_note(work, "[[concept:Theory]]")
        self.run_jobs()

        def write(n: int) -> None:
            concept_commands.update(self.db, self.ctx, theory, name=f"Theory {n}")

        def refs() -> Any:
            found = work_commands.detail(self.db, self.ctx, work)
            assert found is not None
            return found["research_refs"]

        self.assert_one_snapshot(refs, write)

    def test_work_detail_route(self) -> None:
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "Paper")
        theory = self.concept("Theory")
        self.research_note(work, "[[concept:Theory]]")
        self.run_jobs()
        library = PostgresLibrary(self.db, storage=self.storage)
        token = acting_context.bind(self.ctx)
        self.addCleanup(acting_context.unbind, token)

        def write(n: int) -> None:
            self.sql("UPDATE prks.works SET title = %s WHERE id = %s", (f"Paper {n}", work))
            concept_commands.update(self.db, self.ctx, theory, name=f"Theory {n}")

        def answer() -> Any:
            status, body = call_route(library, "GET", f"/api/works/{work}")
            self.assertEqual(status, 200)
            return body

        self.assert_one_snapshot(answer, write)

    def test_person_detail(self) -> None:
        person = people_fixtures.add_person(self.db, self.ctx, "Ada", "Lovelace")
        role_commands.add(self.db, self.ctx, person, works_fixtures.add_work(self.db, self.ctx, self.storage, "Notes"), "Author")

        def write(n: int) -> None:
            person_commands.update_profile(self.db, self.ctx, person, {"about": f"About {n}"})
            role_commands.add(self.db, self.ctx, person,
                              works_fixtures.add_work(self.db, self.ctx, self.storage, f"Work {n}"), "Author")

        self.assert_one_snapshot(lambda: person_commands.detail(self.db, self.ctx, person), write)

    def test_folder_detail(self) -> None:
        folder = folder_commands.create(self.db, self.ctx, "Reading")
        folder_commands.create(self.db, self.ctx, "Child", parent_id=folder)
        folder_commands.file_work(self.db, self.ctx, folder, works_fixtures.add_work(self.db, self.ctx, self.storage, "Paper"))

        def write(n: int) -> None:
            folder_commands.update(self.db, self.ctx, folder, {"title": f"Reading {n}"})
            folder_commands.create(self.db, self.ctx, f"Child {n}", parent_id=folder)
            folder_commands.file_work(self.db, self.ctx, folder,
                                      works_fixtures.add_work(self.db, self.ctx, self.storage, f"Work {n}"))
            tag_commands.tag_folder(self.db, self.ctx, folder, tag_commands.create(self.db, self.ctx, f"tag {n}")["id"])

        self.assert_one_snapshot(lambda: folder_commands.detail(self.db, self.ctx, folder), write)


class ResearchNetworkTests(SnapshotTestCase):
    def network(self) -> dict[str, str]:
        theory, ethics = self.concept("Theory"), self.concept("Ethics")
        concept_commands.replace_parents(self.db, self.ctx, ethics, [theory])
        thesis = position_commands.create(self.db, self.ctx, "Thesis")["id"]
        source = works_fixtures.add_work(self.db, self.ctx, self.storage, "Source")
        claim = argument_commands.create(self.db, self.ctx, name="Claim", kind="argument",
                                         sources=[{"work_id": source, "pages": "1"}],
                                         targets=[{"type": "position", "id": thesis, "verdict_id": "supports"}])["id"]
        self.research_note(source, f"[[concept:Ethics]] [[argument:{claim}]]")
        self.run_jobs()
        return {"theory": theory, "ethics": ethics, "thesis": thesis, "source": source, "claim": claim}

    def change(self, n: int, ids: dict[str, str]) -> None:
        """Rename every record and change every relationship family the reads project."""
        concept_commands.update(self.db, self.ctx, ids["ethics"], name=f"Ethics {n}")
        concept_commands.replace_aliases(self.db, self.ctx, ids["ethics"], [f"Morals {n}"])
        parent = self.concept(f"Parent {n}")
        concept_commands.replace_parents(self.db, self.ctx, ids["ethics"], [ids["theory"], parent])
        position_commands.update(self.db, self.ctx, ids["thesis"], name=f"Thesis {n}")
        argument_commands.update(self.db, self.ctx, ids["claim"], name=f"Claim {n}")
        work = works_fixtures.add_work(self.db, self.ctx, self.storage, f"Work {n}")
        argument_commands.replace_sources(self.db, self.ctx, ids["claim"],
                                          [{"work_id": ids["source"], "pages": "1"}, {"work_id": work, "pages": str(n)}])
        position = position_commands.create(self.db, self.ctx, f"Position {n}")["id"]
        argument_commands.replace_targets(self.db, self.ctx, ids["claim"], [
            {"type": "position", "id": ids["thesis"], "verdict_id": "supports"},
            {"type": "position", "id": position, "verdict_id": "opposes"}])
        self.research_note(work, f"[[concept:Ethics {n}]] [[argument:{ids['claim']}]]")
        self.run_jobs()

    def test_concept_detail_and_catalog_with_mentions(self) -> None:
        ids = self.network()
        for read in (lambda: concept_commands.detail_with_mentions(self.db, self.ctx, ids["ethics"]),
                     lambda: concept_commands.catalog_with_mentions(self.db, self.ctx)):
            self.assert_one_snapshot(read, lambda n: self.change(n, ids))

    def test_argument_detail_and_catalog_with_mentions(self) -> None:
        ids = self.network()
        for read in (lambda: argument_commands.detail_with_mentions(self.db, self.ctx, ids["claim"]),
                     lambda: argument_commands.catalog_with_mentions(self.db, self.ctx)):
            self.assert_one_snapshot(read, lambda n: self.change(n, ids))

    def test_position_detail_and_catalog(self) -> None:
        ids = self.network()
        for read in (lambda: position_commands.detail(self.db, self.ctx, ids["thesis"]),
                     lambda: position_commands.catalog(self.db, self.ctx)):
            self.assert_one_snapshot(read, lambda n: self.change(n, ids))

    def test_graph_with_and_without_people(self) -> None:
        ids = self.network()
        person = people_fixtures.add_person(self.db, self.ctx, "Ada", "Lovelace")
        role_commands.add(self.db, self.ctx, person, ids["source"], "Author")

        def change(n: int) -> None:
            self.change(n, ids)
            self.sql("UPDATE prks.works SET title = %s WHERE id = %s", (f"Source {n}", ids["source"]))
            person_commands.update_profile(self.db, self.ctx, person, {"last_name": f"Lovelace {n}"})

        for include_people in (False, True):
            with self.subTest(include_people=include_people):
                self.assert_one_snapshot(
                    lambda people=include_people: index_commands.graph(self.db, self.ctx, include_people=people).to_dict(),
                    change)
