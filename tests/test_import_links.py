"""Which Person an imported author is."""

from __future__ import annotations

import unittest

from backend.domain.works.bib_import_parse import parse_bibtex
from backend.domain.works.import_links import AuthorUse, authors_of


def _person(person_id: str, first: str, last: str, aliases: str = "") -> dict[str, str]:
    return {"id": person_id, "first_name": first, "last_name": last, "aliases": aliases}


class AuthorsOfTests(unittest.TestCase):
    def read(self, author: str, *people: dict[str, str]) -> AuthorUse:
        parsed = parse_bibtex("@book{a, title = {T}, author = {%s}}" % author)
        [use] = authors_of(parsed.entries, people)[1]
        return use

    def test_two_people_apart_only_by_accents_are_several(self) -> None:
        people = _person("P-1", "Ana", "Colic"), _person("P-2", "Ana", "Čolić")
        for written in ("Colic, Ana", "Čolić, Ana"):
            with self.subTest(written=written):
                self.assertEqual(self.read(written, *people).standing, "several")

    def test_a_name_and_another_persons_other_name_apart_by_accents_are_several(self) -> None:
        use = self.read("Colic, Ana", _person("P-1", "Ana", "Colic"), _person("P-2", "Maja", "Zec", "Ana Ćolić"))
        self.assertEqual(use.standing, "several")

    def test_one_person_is_known_by_the_name_and_by_another_name(self) -> None:
        person = _person("P-1", "Ana", "Čolić", "A. Marsh")
        self.assertEqual(self.read("Colic, Ana", person), AuthorUse("Ana Colic", "known", "P-1", "Ana Čolić", ""))
        self.assertEqual(self.read("Marsh, A.", person), AuthorUse("A. Marsh", "known", "P-1", "Ana Čolić", "A. Marsh"))

    def test_a_plural_family_name_is_another_person(self) -> None:
        self.assertEqual(self.read("Davies, Alice", _person("P-1", "Alice", "Davy")).standing, "similar")
        self.assertEqual(self.read("Davies, Alice", _person("P-1", "Alice", "Davies")).standing, "known")
        self.assertEqual(self.read("Djordjevic, Ana", _person("P-1", "Ana", "Đorđević")).standing, "known")

    def test_another_name_keeps_a_family_name_of_two_words(self) -> None:
        person = _person("P-1", "Gabo", "", "Gabriel García Márquez")
        self.assertEqual(self.read("{García Márquez}, Gabriel", person).credit_name, "García Márquez, Gabriel")


if __name__ == "__main__":
    unittest.main()
