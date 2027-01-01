"""Services and their numbers: `frontend-app/src/domain/identifier-schemes.test.ts` reads the same cases."""

from __future__ import annotations

import json
import time
import unittest
from pathlib import Path
from urllib.parse import quote

from hypothesis import given
from hypothesis import strategies as st

from backend.domain.identifiers import schemes
from backend.domain.identifiers.schemes import SCHEMES, address, normalize, recognize
from backend.domain.works.identifiers import DOI_RE

CASES = json.loads((Path(__file__).parent / "fixtures" / "identifiers.json").read_text(encoding="utf-8"))


def _check_digit(digits: str) -> str:
    return next(last for last in "0123456789X" if schemes._mod_11_2(digits + last))


def _orcid(digits: str) -> str:
    whole = digits + _check_digit(digits)
    return "-".join(whole[at:at + 4] for at in range(0, 16, 4))


DIGITS15 = st.text("0123456789", min_size=15, max_size=15)
#: No service gives a number that starts with a space or `_`, or that has one at its end.
TITLES = st.text(st.characters(exclude_categories=("Cc", "Cs", "Cf", "Z", "Cn"), exclude_characters="#<>[]{}|_"), min_size=1, max_size=254)
NUMBERS = {
    "wikipedia": st.builds("{}:{}".format, st.sampled_from(["en", "de", "simple", "zh-min-nan"]), TITLES.filter(lambda title: not {".", ".."} & set(title.split("/")))),
    "doi": st.builds("10.{}/{}".format, st.integers(1000, 99999999), TITLES),
    "orcid": DIGITS15.map(_orcid),
    "isni": DIGITS15.map(lambda digits: digits + _check_digit(digits)),
    "isbn": st.text("0123456789", min_size=9, max_size=9).map(
        lambda core: next(f"978{core}{last}" for last in range(10) if normalize("isbn", f"978{core}{last}"))),
}


class SharedCaseTests(unittest.TestCase):
    def test_every_service_has_cases(self) -> None:
        self.assertEqual({one["service"] for one in CASES["known"]}, set(SCHEMES))

    def test_known_numbers(self) -> None:
        for one in CASES["known"]:
            service, number = one["service"], one["number"]
            self.assertEqual(address(service, number), one["address"])
            for text in [*one["alone"], one["address"]]:
                with self.subTest(text=text):
                    self.assertEqual(recognize(text), (service, number))
                    self.assertEqual(normalize(service, text), number)
            for text in [*one["asked"], number]:
                with self.subTest(service=service, text=text):
                    self.assertEqual(normalize(service, text), number)
            for text in one["asked"]:
                self.assertNotEqual(recognize(text), (service, number))

    def test_other_texts(self) -> None:
        for text in CASES["nothing"]:
            with self.subTest(text=text):
                self.assertIsNone(recognize(text))
        for service, text in CASES["wrong"]:
            with self.subTest(service=service, text=text):
                self.assertIsNone(normalize(service, text))
                self.assertIsNone(address(service, text))
        for text, kept in CASES["web"]:
            with self.subTest(text=text):
                self.assertEqual(normalize("web", text), kept)
                self.assertEqual(address("web", text), kept)


class RuleTests(unittest.TestCase):
    @given(st.data())
    def test_the_address_of_a_number_names_the_number(self, data: st.DataObject) -> None:
        for service, scheme in SCHEMES.items():
            number = data.draw(NUMBERS[service] if service in NUMBERS else st.from_regex(scheme.pattern, fullmatch=True))
            spelled = normalize(service, number)
            if service in ("doi", "wikipedia") and spelled is None and len(quote(number)) > 2000:
                continue
            assert spelled is not None, (service, number)
            self.assertEqual(normalize(service, spelled), spelled)
            page = address(service, spelled)
            assert page is not None
            self.assertTrue(page.startswith("https://"))
            self.assertEqual(recognize(page), (service, spelled))

    @given(DIGITS15, st.integers(0, 15), st.integers(1, 9))
    def test_one_wrong_digit_or_a_swap_is_found(self, digits: str, at: int, by: int) -> None:
        for service in ("orcid", "isni"):
            right = digits + _check_digit(digits)
            signs = "0123456789X" if at == 15 else "0123456789"
            wrong = right[:at] + signs[(signs.index(right[at]) + by) % len(signs)] + right[at + 1:]
            swapped = right[:at - 1] + right[at] + right[at - 1] + right[at + 1:] if at else right
            self.assertIsNotNone(normalize(service, right))
            self.assertIsNone(normalize(service, wrong))
            if swapped != right:
                self.assertIsNone(normalize(service, swapped))

    @given(st.text(max_size=80))
    def test_any_text_is_answered(self, text: str) -> None:
        found = recognize(text)
        if found:
            self.assertEqual(normalize(*found), found[1])

    def test_long_and_hostile_text_is_answered_at_once(self) -> None:
        most = schemes.MAX_CHARS
        parts = ["a", "-", "a-", "0", "0-", "/", "%2F", ":", " ", "10.", "a.", "n", "[", "\u00a0", "_", "&user="]
        starts = ["", "https://", "https://en.wikipedia.org/wiki/", "https://arxiv.org/abs/", "https://plato.stanford.edu/entries/",
                  "https://scholar.google.com/citations?", "doi:", "isbn", "en:", "orcid"]
        texts = [(start + part * most)[:most - 1] + "!" for start in starts for part in parts]
        begin = time.perf_counter()
        for text in texts:
            recognize(text)
        self.assertLess((time.perf_counter() - begin) / len(texts), 0.02)
        begin = time.perf_counter()
        self.assertIsNone(recognize("https://orcid.org/" + "0" * 1_000_000))
        self.assertLess(time.perf_counter() - begin, 0.02)

    def test_the_doi_rule_is_the_one_of_the_works(self) -> None:
        self.assertEqual(SCHEMES["doi"].pattern.pattern, DOI_RE.pattern)

    def test_every_rule_says_where_it_comes_from(self) -> None:
        for rule in schemes.rules():
            self.assertTrue(rule["docs"] and all(link.startswith("https://") for link in rule["docs"]), rule["key"])
            self.assertIn(rule["for"], ("person", "file"))


if __name__ == "__main__":
    unittest.main()
