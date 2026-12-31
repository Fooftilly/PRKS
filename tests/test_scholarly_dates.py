"""Uncertain dates: `frontend-app/src/domain/dates.test.ts` reads the same cases."""

from __future__ import annotations

import datetime
import json
import time
import unittest
from pathlib import Path
from typing import Optional

from hypothesis import given
from hypothesis import strategies as st

from backend.domain.dates.reader import (
    Calendar, ScholarlyDate, certainly_in, from_edtf, iso_day, iso_year, of_work, possibly_in, read, sort_key,
)

CASES = json.loads((Path(__file__).parent / "fixtures" / "dates.json").read_text(encoding="utf-8"))
EPOCH = datetime.date(1970, 1, 1)


def _known(text: str) -> ScholarlyDate:
    date = read(text)
    assert date is not None, text
    return date


def _iso(day: Optional[int]) -> Optional[str]:
    return None if day is None else iso_day(day)


def _digits(year: int) -> str:
    return f"{'-' if year < 0 else ''}{abs(year):04}"


YEARS = st.integers(-9999, 9999)
SIGNS = st.sampled_from(["", "~", "?", "%"])
POINTS = st.one_of(
    YEARS.map(_digits), st.builds("{}-{:02}".format, YEARS.map(_digits), st.integers(1, 12)),
    st.builds("{}-{:02}-{:02}".format, YEARS.map(_digits), st.integers(1, 12), st.integers(1, 28)),
    st.integers(1, 999).map("{:03}X".format), st.builds("{}{:02}XX".format, st.sampled_from(["", "-"]), st.integers(0, 99)),
)
SIGNED = st.builds("{}{}".format, POINTS, SIGNS)
VALUES = st.one_of(
    SIGNED, st.builds("{}/{}".format, SIGNED, SIGNED), st.builds("[{}..{}]".format, SIGNED, SIGNED),
    SIGNED.map("../{}".format), SIGNED.map("{}/..".format), SIGNED.map("[..{}]".format), SIGNED.map("[{}..]".format))
CALENDARS: st.SearchStrategy[Calendar] = st.sampled_from(["gregorian", "julian"])


class SharedCaseTests(unittest.TestCase):
    def test_every_case(self) -> None:
        self.assertGreaterEqual(len(CASES["dates"]), 200)
        for case in CASES["dates"]:
            with self.subTest(text=case["text"]):
                date = read(case["text"])
                if case["edtf"] is None:
                    self.assertIsNone(date)
                    continue
                assert date is not None
                self.assertEqual((date.edtf, date.words, _iso(date.first), _iso(date.last), date.calendar),
                                 (case["edtf"], case["words"], case["first"], case["last"], case.get("calendar", "gregorian")))

    def test_the_fields_of_a_file(self) -> None:
        for case in CASES["works"]:
            date = of_work(case["year"], case["published"])
            self.assertEqual(date and date.edtf, case["edtf"], case)

    def test_there_is_no_year_zero_before_christ(self) -> None:
        self.assertEqual([iso_year(428, True), iso_year(1, True), iso_year(1, False)], [-427, 0, 1])
        self.assertEqual(_known("31 December 1 BC").last, (_known("1 January 1 AD").first or 0) - 1)


class RuleTests(unittest.TestCase):
    @given(VALUES, CALENDARS)
    def test_the_words_are_read_back(self, edtf: str, calendar: Calendar) -> None:
        date = from_edtf(edtf, calendar)
        if date is None:
            return
        self.assertEqual(read(date.words), date)
        self.assertEqual(from_edtf(date.edtf, calendar), date)

    @given(VALUES, CALENDARS)
    def test_the_first_day_is_not_after_the_last(self, edtf: str, calendar: Calendar) -> None:
        date = from_edtf(edtf, calendar)
        if date and date.first is not None and date.last is not None:
            self.assertLessEqual(date.first, date.last)

    @given(st.integers(-9899, 9899), st.integers(1, 12), st.integers(1, 28), CALENDARS, st.sampled_from(["", "~"]))
    def test_a_wider_date_holds_the_narrower(self, year: int, month: int, day: int, calendar: Calendar, sign: str) -> None:
        digits = _digits(year)
        wider = [f"{digits}-{month:02}-{day:02}", f"{digits}-{month:02}", digits]
        if year >= 10:
            wider.append(f"{digits[:3]}X")
        # A century BC ends with a round year, 500 to 401 BC, as the year of ISO 8601 -0499 to -0400.
        wider.append(f"{'-' if year < 0 or year == 0 else ''}{digits[-4:-2]}XX")
        dates = [from_edtf(edtf + sign, calendar) for edtf in wider]
        for narrow, wide in zip(dates, dates[1:]):
            assert narrow and wide and narrow.first is not None and narrow.last is not None
            assert wide.first is not None and wide.last is not None
            self.assertLessEqual(wide.first, narrow.first)
            self.assertGreaterEqual(wide.last, narrow.last)
        for one in dates:
            exact = one and from_edtf(one.edtf.rstrip("~"), calendar)
            assert one and exact and one.first is not None and exact.first is not None
            self.assertLessEqual(one.first, exact.first)

    @given(st.dates())
    def test_days_are_those_of_the_common_calendar(self, day: datetime.date) -> None:
        date = _known(day.isoformat())
        self.assertEqual((date.first, date.last), ((day - EPOCH).days, (day - EPOCH).days))
        self.assertEqual(iso_day((day - EPOCH).days), day.isoformat())

    @given(st.text(max_size=100))
    def test_any_text_is_answered(self, text: str) -> None:
        date = read(text)
        if date:
            self.assertEqual(from_edtf(date.edtf, date.calendar), date)

    def test_no_text_is_slow(self) -> None:
        parts = ["-", " - ", "3 - ", "1844 ", "1844-", " to ", "between ", "a", ".", "c. ", "may ", "0", " ", "early ", "/", "?", "b. c. "]
        texts = [(start + part * 100)[:100 - len(end)] + end for part in parts for start in ("", "between ", "from ", "c. ")
                 for end in ("", "5 May 1844", " and 1850", "5th century BC")]
        begin = time.perf_counter()
        for text in texts:
            read(text)
        self.assertLess((time.perf_counter() - begin) / len(texts), 0.01)
        begin = time.perf_counter()
        self.assertIsNone(read("1844 " * 2000))
        self.assertLess(time.perf_counter() - begin, 0.01)

    def test_a_stored_value_has_one_spelling(self) -> None:
        for text in ("around 1844", "-0000", "1844?~", "184x", "-042X", "[..18XX]", "2020-02-30", " 1844", "\uff11844", "1" * 200):
            self.assertIsNone(from_edtf(text), text)


class OrderTests(unittest.TestCase):
    def test_dates_are_sorted_by_their_days(self) -> None:
        texts = ["5th century BC", "428 BC", "before 1 AD", "79 AD", "around 1844", "1840s", "1844", "1 January 1844", "after 1844",
                 "25 October 1917", "25 October 1917 (old style)"]
        order = ["5th century BC", "428 BC", "before 1 AD", "79 AD", "around 1844", "1840s", "1 January 1844", "1844", "after 1844",
                 "25 October 1917", "25 October 1917 (old style)"]
        self.assertEqual(sorted(texts, key=lambda text: sort_key(read(text))), order)
        self.assertEqual(sorted(["unknown", "1900", ""], key=lambda text: sort_key(read(text)))[0], "1900")

    def test_a_date_is_possibly_or_certainly_in_a_period(self) -> None:
        first, last = _known("1848").first, _known("1852").last
        assert first is not None and last is not None
        answers = {text: (possibly_in(_known(text), first, last), certainly_in(_known(text), first, last)) for text in (
            "1850", "1848", "1852", "1850?", "circa 1850", "1840s", "before 1851", "before 1848", "after 1852", "after 1851", "1853")}
        self.assertEqual(answers, {
            "1850": (True, True), "1848": (True, True), "1852": (True, True), "1850?": (True, False), "circa 1850": (True, False),
            "1840s": (True, False), "before 1851": (True, False), "before 1848": (False, False), "after 1852": (False, False),
            "after 1851": (True, False), "1853": (False, False)})


if __name__ == "__main__":
    unittest.main()
