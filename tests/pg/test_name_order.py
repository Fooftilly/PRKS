"""The order of names (§8.2): `prks.name_order` and the catalogs that a page shows in name order."""

from __future__ import annotations

import json
from pathlib import Path

from backend.domain.organization import folder_commands, tag_commands
from backend.domain.people import group_commands, person_commands
from backend.domain.research import argument_commands, concept_commands, position_commands
from tests import acting_context as facade_context
from tests.narrowing import require
from tests.pg.test_tags import OrganizationTestCase

NAMES: list[str] = json.loads(
    (Path(__file__).parents[1] / "fixtures" / "name_order.json").read_text(encoding="utf-8"))
CHAPTERS = ["Chapter 1", "Chapter 2", "Chapter 10"]


class NameOrderTests(OrganizationTestCase):
    def test_the_collation_sorts_as_the_browser_does(self) -> None:
        rows = self.sql("SELECT v FROM unnest(%s::text[]) v ORDER BY v COLLATE prks.name_order", (NAMES[::-1],))
        self.assertEqual([row["v"] for row in rows], NAMES)

    def test_a_person_with_one_name_stands_under_it(self) -> None:
        group = group_commands.create(self.db, self.ctx, "Thinkers")
        for first, last in (("Voltaire", ""), ("Zeno", "Baars"), ("Plato", ""), ("Ana", "Quine")):
            person = person_commands.create(self.db, self.ctx, {"first_name": first, "last_name": last})
            group_commands.add_member(self.db, self.ctx, group, person)
        listed = ["Zeno", "Plato", "Ana", "Voltaire"]
        rows = person_commands.catalog(self.db, self.ctx)
        self.assertEqual([row["first_name"] for row in rows if row["first_name"] in listed], listed)
        members = require(group_commands.detail(self.db, self.ctx, group))["members"]
        self.assertEqual([row["first_name"] for row in members], listed)

    def test_catalogs_put_numbers_in_names_in_order(self) -> None:
        for name in reversed(CHAPTERS):
            folder_commands.create(self.db, self.ctx, name)
            tag_commands.create(self.db, self.ctx, name)
            person_commands.create(self.db, self.ctx, {"last_name": name})
            group_commands.create(self.db, self.ctx, name)
            concept_commands.create(self.db, self.ctx, name)
            position_commands.create(self.db, self.ctx, name)
            argument_commands.create(self.db, self.ctx, name=name, kind="argument")
        other = self.other_actor().context
        for catalog, field in (
                (folder_commands.catalog, "title"), (tag_commands.all_tags, "name"),
                (person_commands.catalog, "last_name"), (group_commands.catalog, "name"),
                (concept_commands.catalog, "name"), (position_commands.catalog, "name"),
                (argument_commands.catalog, "name")):
            with self.subTest(catalog=f"{catalog.__module__}.{catalog.__name__}"):
                names = [row[field] for row in catalog(self.db, self.ctx) if row[field] in CHAPTERS]
                self.assertEqual(names, CHAPTERS)
                with facade_context.acting_as(other):
                    self.assertFalse([row for row in catalog(self.db, self.ctx) if row[field] in CHAPTERS])
