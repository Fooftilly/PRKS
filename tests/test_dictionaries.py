"""Reading a Wiktionary extract, and the word of a selection (#2349)."""

from __future__ import annotations

import gzip
import json
import unittest
from typing import Any, Optional
from unittest import mock

from backend.domain.dictionaries import library, load, wiktionary


def line(**fields: Any) -> bytes:
    return json.dumps({"word": "cause", "pos": "noun", "lang_code": "en", "senses": [{"glosses": ["A source."]}],
                       **fields}).encode()


def read(**fields: Any) -> wiktionary.Entry:
    found = wiktionary.entry(line(**fields))
    assert found is not None
    return found


class EntryTests(unittest.TestCase):
    def test_an_entry_keeps_what_the_card_shows(self) -> None:
        self.assertEqual(
            read(sounds=[{"audio": "x.ogg"}, {"ipa": "/kɔːz/"}],
                 senses=[{"glosses": ["A source.", "The source of an event."]}, {"glosses": []}],
                 forms=[{"form": "causes", "tags": ["plural"]}, {"form": "x", "tags": ["table-tags"]}],
                 translations=[{"code": "sh", "word": "узрок"}, {"code": "sh", "word": "ùzrok"},
                               {"code": "fr", "word": "cause"}, {"code": "sr", "word": "повод"}]),
            wiktionary.Entry("cause", "noun", "/kɔːz/", ("The source of an event.",), ("uzrok", "повод"), (), (),
                             ("causes",)))

    def test_a_form_names_its_word_and_has_no_senses(self) -> None:
        form = read(word="existeth", pos="verb",
                    senses=[{"glosses": ["third-person singular of exist"], "form_of": [{"word": "exist"}]}])
        self.assertEqual((form.lemmas, form.senses, form.forms), (("exist",), (), ()))

    def test_forms_are_inflections_and_no_other_words(self) -> None:
        entry = read(word="knjiga", lang_code="sh", senses=[{"glosses": ["book"]}], forms=[
            {"form": "књига", "tags": ["Cyrillic"]}, {"form": "knjižica", "tags": ["diminutive"]},
            {"form": "knjȋgā", "tags": ["genitive"], "source": "declension"}, {"form": "-", "source": "declension"},
            {"form": "biti knjiga", "source": "declension"}])
        self.assertEqual(entry.forms, ("knjȋgā",))
        verb = read(word="čitati", pos="verb", forms=[
            {"form": "pročitati", "tags": ["perfective"]}, {"form": "čitam", "tags": ["present"], "source": "conjugation"}])
        self.assertEqual(verb.forms, ("čitam",))

    def test_the_marks_of_tone_go_and_letters_stay(self) -> None:
        words = ["imánje", "у̀зрок", "kȕća", "međa", "žȉvot", "čòvek"]
        entry = read(translations=[{"code": "sh", "word": word} for word in words])
        self.assertEqual(entry.translations, ("imanje", "узрок", "kuća", "međa", "život", "čovek"))

    def test_the_meanings_of_a_serbo_croatian_word_are_single_words(self) -> None:
        entry = read(word="uzrok", lang_code="sh", senses=[
            {"glosses": ["cause, reason (of something)"]}, {"glosses": ["to give rise; a motive"]},
            {"glosses": ["the thing that makes another thing happen"]}])
        self.assertEqual(entry.meanings, ("cause", "reason", "give rise", "motive"))
        self.assertEqual(read().meanings, ())

    def test_names_are_kept_when_they_are_translated(self) -> None:
        self.assertIsNone(wiktionary.entry(line(word="Smith", pos="name")))
        self.assertEqual(read(word="Plato", pos="name", translations=[{"code": "sh", "word": "Platon"}]).kind, "name")

    def test_hostile_values_are_bounded_or_left_out(self) -> None:
        self.assertIsNone(wiktionary.entry(line(word=["cause"])))
        self.assertIsNone(wiktionary.entry(line(word="x" * 101)))
        self.assertIsNone(wiktionary.entry(line(senses="A source.")))
        entry = read(pos={"noun": 1}, sounds={"ipa": "x"}, forms=[{"form": 3}, "causes"], translations=[None],
                     senses=[{"glosses": ["a\u0000b\u202ec " + "long " * 200]}, *({"glosses": [str(n)]} for n in range(20))])
        self.assertEqual((entry.kind, entry.sound, entry.forms, entry.translations), ("other", None, (), ()))
        self.assertTrue(entry.senses[0].startswith("a b c long"))
        self.assertLessEqual(len(entry.senses[0]), wiktionary.MAX_SENSE)
        self.assertEqual(len(entry.senses), wiktionary.MAX_SENSES)
        for bad in (b"[]", b"{", b"\xff"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                wiktionary.entry(bad)


class Body:
    """An answer that gives its bytes in pieces of ``size``."""

    def __init__(self, data: bytes, size: int = 7) -> None:
        self.data, self.size, self.position = data, size, 0
        self.length = len(data)
        self.modified: Optional[str] = None

    def read(self, size: int = -1) -> bytes:
        piece = self.data[self.position:self.position + self.size]
        self.position += len(piece)
        return piece


class LineTests(unittest.TestCase):
    def lines(self, data: bytes, size: int = 7) -> list[bytes]:
        return list(load.lines(Body(data, size)))  # type: ignore[arg-type]

    def test_lines_come_whole_from_any_pieces_and_members(self) -> None:
        data = gzip.compress(b"one\ntwo") + gzip.compress(b" three\n\nlast")
        for size in (1, 7, 10_000):
            with self.subTest(size=size):
                self.assertEqual(self.lines(data, size), [b"one", b"two three", b"", b"last"])

    def test_a_file_that_ends_inside_a_member_is_refused(self) -> None:
        data = gzip.compress(b"one\n") + gzip.compress(b"two\n" * 1000)
        for end in (-1, -12):
            with self.subTest(end), self.assertRaises(load.Broken):
                self.lines(data[:end])

    def test_a_body_that_unpacks_to_too_much_is_refused(self) -> None:
        with mock.patch.object(load, "MAX_LINE_BYTES", 1000), self.assertRaises(load.Broken):
            self.lines(gzip.compress(b"x" * 100_000), 1000)
        with mock.patch.object(load, "MAX_FILE_BYTES", 1000), self.assertRaises(load.Broken):
            self.lines(gzip.compress(b"x\n" * 100_000), 1000)


class SelectionTests(unittest.TestCase):
    def test_a_selection_becomes_a_word(self) -> None:
        for text, word in {
            " “causal,” ": "causal", "a priori": "a priori", "uzroč-\nnog": "uzročnog", "rea\u00adson": "reason",
            "well-known": "well-known", "(узрок)": "узрок", "the\n reason": "the reason",
        }.items():
            with self.subTest(text=text):
                self.assertEqual(library.clean_word(text), word)

    def test_no_word_is_refused(self) -> None:
        for text in ("", "…", "x" * 101):
            with self.subTest(text=text), self.assertRaises(library.DictionaryRefused):
                library.clean_word(text)


if __name__ == "__main__":
    unittest.main()
