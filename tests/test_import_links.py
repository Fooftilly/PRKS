"""Which Person an imported author is, and which Tag a keyword is."""

from __future__ import annotations

import unittest

from backend.domain.works.bib_import_parse import parse_bibtex
from backend.domain.works.import_links import AuthorUse, TagUse, authors_of, tags_of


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

    def test_the_words_of_a_name_keep_their_borders(self) -> None:
        self.assertEqual(self.read("Na, Li", _person("P-1", "Lin", "A")), AuthorUse("Li Na", "similar", None, "Lin A"))
        self.assertEqual(self.read("Petit, Jean-Pierre", _person("P-1", "Jean Pierre", "Petit")).standing, "known")
        self.assertEqual(self.read("Djuric, Djordje", _person("P-1", "Đorđe", "Đurić")).standing, "known")

    def test_a_plural_family_name_is_another_person(self) -> None:
        self.assertEqual(self.read("Davies, Alice", _person("P-1", "Alice", "Davy")).standing, "similar")
        self.assertEqual(self.read("Davies, Alice", _person("P-1", "Alice", "Davies")).standing, "known")
        self.assertEqual(self.read("Djordjevic, Ana", _person("P-1", "Ana", "Đorđević")).standing, "known")

    def test_another_name_keeps_a_family_name_of_two_words(self) -> None:
        person = _person("P-1", "Gabo", "", "Gabriel García Márquez")
        self.assertEqual(self.read("{García Márquez}, Gabriel", person).credit_name, "García Márquez, Gabriel")


class TagsOfTests(unittest.TestCase):
    def read(self, keywords: str, *names: str) -> list[TagUse]:
        parsed = parse_bibtex("@book{a, title = {T}, keywords = {%s}}" % keywords)
        return tags_of(parsed.entries, [{"id": f"T-{name}", "name": name, "aliases": []} for name in names])[1]

    def test_another_letter_is_another_tag_with_a_hint(self) -> None:
        self.assertEqual(
            [(use.name, use.tag_id, use.similar) for use in self.read("theism, atheism, modal, model, Marx, Mark", "theism", "Mark")],
            [("theism", "T-theism", None), ("atheism", None, "theism"), ("modal", None, None), ("model", None, "modal"),
             ("Marx", None, "Mark"), ("Mark", "T-Mark", None)])

    def test_the_same_words_are_the_tag_of_the_library(self) -> None:
        for keyword, name in (("port", "Ports"), ("Études", "etude"), ("trade salt", "Salt trade"),
                              ("self-knowledge", "Self knowledge"), ("case studies", "case study"), ("churches", "Church")):
            with self.subTest(keyword=keyword):
                self.assertEqual(self.read(keyword, name), [TagUse(keyword, name, f"T-{name}")])

    def test_words_written_together_are_another_tag(self) -> None:
        self.assertEqual(
            [(use.name, use.tag_id, use.similar) for use in self.read("now here, no where, nowhere", "nowhere")],
            [("now here", None, "nowhere"), ("no where", None, "nowhere"), ("nowhere", "T-nowhere", None)])

    def test_the_exact_spelling_comes_before_a_plural(self) -> None:
        self.assertEqual([use.name for use in self.read("means", "mean", "means")], ["means"])

    def test_two_spellings_in_one_file_are_one_new_tag(self) -> None:
        self.assertEqual([use.name for use in self.read("harbour, harbours")], ["harbour"])


if __name__ == "__main__":
    unittest.main()
