"""Which two records the check for a Work that is here already takes as one (#2245)."""

from __future__ import annotations

import unittest
from typing import Optional

from backend.domain.works.alike import alike, similar_titles
from backend.domain.works.publication import Citation, words


def record(title: str, author: str = "Chalmers, David", year: str = "1995", **more: str) -> Citation:
    fields: dict[str, Optional[str]] = {"author_text": author, "year": year, **more}
    return Citation.read(title, fields)


class SimilarTitleTests(unittest.TestCase):
    def test_a_typing_mistake_still_finds_the_title(self) -> None:
        for typed, stored in (
                ("Facing Up to the Problem of Conciousness", "Facing Up to the Problem of Consciousness"),
                ("Facing Up to teh Problem of Consciousness", "Facing Up to the Problem of Consciousness"),
                ("The Strucutre of Scientific Revolutions", "The Structure of Scientific Revolutions"),
                ("What Is It Like to Be a Bat", "What Is it Like to Be a Batt"),
                ("Ulyses", "Ulysses"),
                ("Micro economics", "Microeconomics"),
                ("The Hard-Problem of Consciousness", "The Hard Problem of Conscious-ness"),
                ("The Colour of Magic", "The Color of Magic"),
                ("Rat za opstanak", "Rat za opstanek")):
            with self.subTest(typed=typed):
                self.assertTrue(similar_titles(words(typed), words(stored)))

    def test_two_parts_or_two_subjects_are_not_similar(self) -> None:
        for one, other in (
                ("A History of Philosophy, Part 1", "A History of Philosophy, Part 2"),
                ("A History of Philosophy I", "A History of Philosophy II"),
                ("A History of Philosophy VII", "A History of Philosophy VIII"),
                ("A History of Philosophy, Volume One", "A History of Philosophy, Volume Two"),
                ("A History of Philosophy, Volume Four", "A History of Philosophy, Volume Five"),
                ("Collected Papers A", "Collected Papers B"),
                ("Report 2019", "Report 2020"),
                ("Annual Report 1998", "Annual Report 1999"),
                ("Capital, Volume 1", "Capital, Volume 11"),
                ("On War", "On Law"),
                ("Philosophy of Mind", "Philosophy of Mathematics"),
                ("A History of Modern France", "A History of Modern Greece"),
                ("First Philosophy", "Last Philosophy"),
                ("The Problem of Consciousness", "The Problem")):
            with self.subTest(one=one):
                self.assertFalse(similar_titles(words(one), words(other)))


class AlikeTests(unittest.TestCase):
    STORED = record("Facing Up to the Problem of Consciousness")

    def test_case_accents_and_punctuation_do_not_count(self) -> None:
        self.assertEqual(alike(record("FACING UP, to the problem of Consciousness!", "CHÁLMERS, D.", ""),
                               self.STORED), "same")

    def test_the_first_author_or_the_year_must_agree(self) -> None:
        title = "Facing Up to the Problem of Consciousness"
        self.assertEqual(alike(record(title, "David J. Chalmers", "2010"), self.STORED), "same")
        self.assertEqual(alike(record(title, "", "1995"), self.STORED), "same")
        self.assertIsNone(alike(record(title, "Dennett, Daniel", "1996"), self.STORED))
        self.assertIsNone(alike(record(title, "", ""), record(title, "", "")))

    def test_a_spelling_mistake_is_only_similar(self) -> None:
        self.assertEqual(alike(record("Facing Up to the Problem of Conciousness", year=""), self.STORED), "similar")

    def test_another_doi_volume_or_issue_is_another_publication(self) -> None:
        ours = record("Editorial", doi="10.1/a", volume="2")
        self.assertIsNone(alike(ours, record("Editorial", volume="3")))
        self.assertIsNone(alike(record("Editorial", issue="1"), record("Editorial", issue="2")))
        self.assertEqual(alike(record("Editorial", doi="10.1/a"), record("Editorial", doi="10.1/b")), "similar")
        self.assertIsNone(alike(record("Editorials", doi="10.1/a"), record("Editorial", doi="10.1/b")))
        self.assertEqual(alike(ours, record("Editorial")), "same")

    def test_an_empty_title_matches_nothing(self) -> None:
        self.assertIsNone(alike(record("?!"), record("...")))


if __name__ == "__main__":
    unittest.main()
