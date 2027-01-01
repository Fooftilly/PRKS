"""Reads a date such as ``around 1844`` or ``5th century BC`` (``docs/dates.md``).

``frontend-app/src/domain/dates.ts`` is the same reader for the browser.
``tests/fixtures/dates.json`` holds the cases that both must read alike.

A day is a number: the days from 1970-01-01 in the Gregorian calendar, which
also counts before 1582. So a day before our era sorts and compares like
each other day. A year is the year of ISO 8601: 1 BC is 0, and 428 BC is -427.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from typing import Iterator, Literal, Optional

Calendar = Literal["gregorian", "julian"]
Precision = Literal["day", "month", "year", "decade", "century"]

MAX_CHARS = 100
#: 9999 BC to 9999, so that each year in words has four digits at most.
FIRST_YEAR, LAST_YEAR = -9998, 9999

MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
          "November", "December")
_ERA = "bce?|ce|ad"
_NTH = "st|nd|rd|th"
_MONTH = "|".join(f"{name.lower()}|{name[:3].lower()}" for name in MONTHS) + "|sept"

#: "2001–05" is years, and "2001-05" with a hyphen is May.
_DASHED_YEARS = re.compile("(?<![0-9\u2010-\u2015-])([0-9]{4})[\u2012-\u2015]([0-9]{2})(?![0-9\u2010-\u2015-])")
_DASHES = re.compile("[\u2010-\u2015\u2212]")
_SPACES = re.compile("[ \t\r\n\u00a0]+")
_DOTTED_ERA = re.compile(r"\b(?:(b)\. ?c\.(?: ?(e)\.)?|(a)\. ?d\.|(c)\. ?e\.)")
_OLD_STYLE = re.compile(r",? ?(?:\((?:old style|o\. ?s\.|julian(?: calendar)?)\)|old style|o\. ?s\.)$")
_ABOUT = re.compile(r"(?:around|about|approximately|approx\.?|circa|ca\.?|c\.?|~)(?: |(?=[0-9]))|(?:c\.|ca\.|~)(?=-?[0-9])")
_PART = re.compile(r"(early|middle|mid|late)[ -](?:(?:in|of) )?(?:the )?")
_CENTURY = re.compile(rf"(?:the )?([0-9]{{1,2}})(?:{_NTH})[ -](?:century|cent\.)(?: ({_ERA}))?")
_DECADE = re.compile(rf"(?:the )?([0-9]{{1,3}}0)'?s(?: ({_ERA}))?")
_DECADE_OF = re.compile("(?:the )?decade of ([0-9]{2,3}0)")
_YEAR = re.compile(rf"(?:(ad|ce) ?)?([0-9]{{1,4}})(?: ?({_ERA}))?")
_MONTH_YEAR = re.compile(rf"({_MONTH})\.?,? (?:of )?(.+)")
_DAY_MONTH = re.compile(rf"(?:the )?([0-9]{{1,2}})(?:{_NTH})?(?: of)? ({_MONTH})\.?,? (.+)")
_MONTH_DAY = re.compile(rf"({_MONTH})\.? ([0-9]{{1,2}})(?:{_NTH})?,? (.+)")
_NUMERIC = re.compile(r"([0-9]{1,2})([/.-])([0-9]{1,2})\2(-[0-9]{1,4}|[0-9]{3,4})")
_COMPACT = re.compile("([0-9]{2})([0-9]{2})([1-9][0-9]{3})")
_ISO = re.compile("([0-9]{4}|-(?!0+-)[0-9]{1,4})-(?:([0-9]{2})|([0-9]{1,2})-([0-9]{1,2}))")
_MINUS_YEAR = re.compile("-([1-9][0-9]{0,3})")
_SMALL = re.compile("[0-9]{1,2}")
_ERA_END = re.compile(rf"(?:{_ERA})$")
_SHORT_END = re.compile("(.*?)([0-9]{3,4}) ?[-/] ?([0-9]{1,2})")
#: What stands before the year of a month that ends a range, as in "1844-05 to 1844-07".
_RANGE_BEFORE = re.compile(".+(?:[-/]| to| until| till) ?")
#: The form of a file stores the year 950 without the zero in front.
_SHORT_YEAR_DAY = re.compile("[1-9][0-9]{0,2}-[0-9]{2}-[0-9]{2}")
_SLASH = re.compile("([0-9]{3,4})/([0-9]{3,4})")
_RANGE_SIGN = re.compile(" ?- ?| to | until | till ")
_OPEN = re.compile("(before|after|until|till|since|from) (?:the )?(.*)")
_AND = re.compile(" and | ?- ?")

_EDTF = re.compile("(-?)(?:([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?|([0-9]{3})X|([0-9]{2})XX)([?~%]?)")


@dataclass(frozen=True)
class Point:
    """One written date: a day, a month, a year, or the first year of a decade or a century."""

    precision: Precision
    year: int
    month: int = 1
    day: int = 1
    approximate: bool = False
    uncertain: bool = False


@dataclass(frozen=True)
class ScholarlyDate:
    """What a text means. ``between`` is one date in a time, ``range`` is the whole time."""

    edtf: str
    calendar: Calendar
    kind: Literal["date", "between", "range"]
    precision: Precision
    approximate: bool
    uncertain: bool
    #: The first and the last possible day; None on the side that is open.
    first: Optional[int]
    last: Optional[int]
    words: str


# --- Calendars ---------------------------------------------------------------

def iso_year(count: int, before_christ: bool) -> int:
    """The only step from "428 BC" to the year -427: our era has no year 0, and ISO 8601 has one."""
    return 1 - count if before_christ else count


def _month_days(year: int, month: int, calendar: Calendar) -> int:
    if month != 2:
        return 30 if month in (4, 6, 9, 11) else 31
    leap = year % 4 == 0 and (calendar == "julian" or year % 100 != 0 or year % 400 == 0)
    return 29 if leap else 28


def _day_number(year: int, month: int, day: int, calendar: Calendar) -> int:
    """A year that starts in March has its leap day at the end."""
    shifted = year - (month < 3)
    in_year = (153 * ((month + 9) % 12) + 2) // 5 + day - 1
    days = shifted * 365 + shifted // 4 + in_year
    return days - 719470 if calendar == "julian" else days - shifted // 100 + shifted // 400 - 719468


def iso_day(day: int) -> str:
    """The day as ``YYYY-MM-DD`` in the Gregorian calendar, with ``-`` before a year below 0."""
    days = day + 719468
    era, rest = divmod(days, 146097)
    of_era = (rest - rest // 1460 + rest // 36524 - rest // 146096) // 365
    in_year = rest - (365 * of_era + of_era // 4 - of_era // 100)
    shifted = (5 * in_year + 2) // 153
    month = shifted + 3 if shifted < 10 else shifted - 9
    return f"{_year_digits(era * 400 + of_era + (month < 3))}-{month:02}-{in_year - (153 * shifted + 2) // 5 + 1:02}"


def _year_digits(year: int) -> str:
    return f"{'-' if year < 0 else ''}{abs(year):04}"


# --- One written date --------------------------------------------------------

def _point(precision: Precision, year: int, month: int = 1, day: int = 1, *, calendar: Calendar) -> Optional[Point]:
    if not FIRST_YEAR <= year <= LAST_YEAR or not 1 <= month <= 12 or not 1 <= day <= _month_days(year, month, calendar):
        return None
    return Point(precision, year, month, day)


_WIDTH = {"century": 100, "decade": 10}


def _ends(point: Point, calendar: Calendar) -> tuple[Point, Point]:
    """The first and the last day of a point. The 1st century starts with the year 1."""
    if point.precision == "day":
        return point, point
    if point.precision == "month":
        return replace(point, precision="day"), replace(
            point, precision="day", day=_month_days(point.year, point.month, calendar))
    first = 1 if point.precision == "century" and point.year == 0 else point.year
    last = point.year + _WIDTH.get(point.precision, 1) - 1
    return replace(point, precision="day", year=first), replace(point, precision="day", year=last, month=12, day=31)


def _shifted(point: Point, months: int, calendar: Calendar) -> Point:
    year, month = divmod(point.year * 12 + point.month - 1 + months, 12)
    return replace(point, year=year, month=month + 1, day=min(point.day, _month_days(year, month + 1, calendar)))


#: How far "around" reaches to each side, in months. A day reaches ten days.
_AROUND = {"month": 3, "year": 5 * 12, "decade": 5 * 12, "century": 25 * 12}


def _days(point: Point, calendar: Calendar, around: bool) -> tuple[int, int]:
    first, last = _ends(point, calendar)
    margin = 0
    if around and point.approximate:
        months = _AROUND.get(point.precision, 0)
        margin = 0 if months else 10
        if months:
            first = _shifted(first, -months, calendar)
            last = _shifted(replace(last, day=1), months, calendar)
            last = replace(last, day=_month_days(last.year, last.month, calendar))
    return (_day_number(first.year, first.month, first.day, calendar) - margin,
            _day_number(last.year, last.month, last.day, calendar) + margin)


def _next_to(point: Point, step: Literal[-1, 1], calendar: Calendar) -> Optional[Point]:
    """The day, month or year right before or after ``point``; for a decade or a century a year."""
    first, last = _ends(point, calendar)
    if point.precision == "day":
        length = _month_days(point.year, point.month, calendar)
        if 1 <= point.day + step <= length:
            return replace(point, day=point.day + step)
        month = _shifted(replace(point, day=1), step, calendar)
        found = month if step == 1 else replace(month, day=_month_days(month.year, month.month, calendar))
    elif point.precision == "month":
        found = _shifted(point, step, calendar)
    else:
        found = replace(point, precision="year", year=first.year - 1 if step == -1 else last.year + 1)
    return found if FIRST_YEAR <= found.year <= LAST_YEAR else None


# --- The value ---------------------------------------------------------------

def _edtf_point(point: Point) -> str:
    match point.precision:
        case "century":
            text = f"{'-' if point.year < 0 else ''}{_century(point) - 1:02}XX"
        case "decade":
            text = f"{point.year // 10:03}X"
        case "year":
            text = _year_digits(point.year)
        case "month":
            text = f"{_year_digits(point.year)}-{point.month:02}"
        case _:
            text = f"{_year_digits(point.year)}-{point.month:02}-{point.day:02}"
    return text + {(True, True): "%", (True, False): "~", (False, True): "?"}.get((point.approximate, point.uncertain), "")


def _century(point: Point) -> int:
    return point.year // 100 + 1 if point.year >= 0 else (1 - point.year) // 100


def _nth(number: int) -> str:
    ending = "th" if 11 <= number % 100 <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{ending}"


def _year_words(year: int) -> str:
    return f"{1 - year} BC" if year < 1 else f"{year} AD" if year < 100 else str(year)


def _point_words(point: Point, article: bool = False) -> str:
    match point.precision:
        case "century":
            text = f"{_nth(_century(point))} century{' BC' if point.year < 0 else ''}"
        case "decade":
            text = (f"decade of {point.year}" if point.year % 100 == 0 else
                    f"{point.year}s{' AD' if point.year < 100 else ''}")
        case "year":
            text = _year_words(point.year)
        case "month":
            text = f"{MONTHS[point.month - 1]} {_year_words(point.year)}"
        case _:
            text = f"{point.day} {MONTHS[point.month - 1]} {_year_words(point.year)}"
    if point.precision in _WIDTH and (article or point.approximate):
        text = f"the {text}"
    return f"{'around ' if point.approximate else ''}{text}{'?' if point.uncertain else ''}"


_ORDER: tuple[Precision, ...] = ("day", "month", "year", "decade", "century")


@dataclass(frozen=True)
class _Parts:
    kind: Literal["date", "between", "range"]
    start: Optional[Point]
    end: Optional[Point]


def _date(parts: Optional[_Parts], calendar: Calendar) -> Optional[ScholarlyDate]:
    if parts is None:
        return None
    start, end, kind = parts.start, parts.end, parts.kind
    points = [point for point in (start, end) if point]
    if not points:
        return None
    if start and end and any(one > other for one, other in
                             zip(_days(start, calendar, False), _days(end, calendar, False), strict=True)):
        return None
    if kind == "date":
        edtf, words = _edtf_point(points[0]), _point_words(points[0])
    elif kind == "range":
        edtf = "/".join(_edtf_point(point) if point else ".." for point in (start, end))
        words = (f"{_point_words(start)} \u2013 {_point_words(end)}" if start and end else
                 f"{'since' if start else 'until'} {_point_words(points[0], True)}")
    else:
        edtf = f"[{_edtf_point(start) if start else ''}..{_edtf_point(end) if end else ''}]"
        if start and end:
            words = f"between {_point_words(start, True)} and {_point_words(end, True)}"
        else:
            beside = _next_to(points[0], -1 if start else 1, calendar)
            if points[0].precision in _WIDTH or not beside:
                return None
            words = f"{'after' if start else 'before'} {_point_words(beside)}"
    return ScholarlyDate(
        edtf=edtf, calendar=calendar, kind=kind,
        precision=_ORDER[max(_ORDER.index(point.precision) for point in points)],
        approximate=any(point.approximate for point in points), uncertain=any(point.uncertain for point in points),
        first=_days(start, calendar, True)[0] if start else None, last=_days(end, calendar, True)[1] if end else None,
        words=words + (" (old style)" if calendar == "julian" else ""))


# --- EDTF --------------------------------------------------------------------

def _read_edtf_point(text: str, calendar: Calendar) -> Optional[Point]:
    found = _EDTF.fullmatch(text)
    if not found:
        return None
    minus, year, month, day, decade, century, sign = found.groups()
    if century:
        count = int(century) + 1
        point = _century_point(count, bool(minus))
    elif decade:
        point = None if minus or int(decade) == 0 else _point("decade", int(decade) * 10, calendar=calendar)
    elif minus and int(year) == 0:
        point = None
    else:
        point = _point("day" if day else "month" if month else "year", -int(year) if minus else int(year),
                       int(month or 1), int(day or 1), calendar=calendar)
    return point and replace(point, approximate=sign in ("~", "%"), uncertain=sign in ("?", "%"))


def _century_point(count: int, before_christ: bool) -> Optional[Point]:
    if not 1 <= count <= 99:
        return None
    return Point("century", iso_year(count * 100, True) if before_christ else (count - 1) * 100)


def _read_edtf(text: str, calendar: Calendar) -> Optional[_Parts]:
    if text.startswith("[") and text.endswith("]") and ".." in text:
        kind: Literal["between", "range"] = "between"
        left, _, right = text[1:-1].partition("..")
    elif "/" in text:
        kind = "range"
        sides = text.split("/", 1)
        if "" in sides:
            return None
        left, right = ("" if side == ".." else side for side in sides)
    else:
        point = _read_edtf_point(text, calendar)
        return point and _Parts("date", point, point)
    start, end = _read_edtf_point(left, calendar), _read_edtf_point(right, calendar)
    return None if (left and not start) or (right and not end) else _Parts(kind, start, end)


# --- Text --------------------------------------------------------------------

def _year(text: str) -> Optional[int]:
    found = _YEAR.fullmatch(text)
    if not found or int(found[2]) == 0 or (found[1] and found[3]):
        return None
    return iso_year(int(found[2]), (found[3] or "").startswith("bc"))


def _written_year(text: str) -> Optional[int]:
    """The year after a month. "May 44" can be 1944, or the 44th year, so it is no year."""
    return None if _SMALL.fullmatch(text) else _year(text)


def _minus_year(text: str) -> int:
    """-428 is 428 BC; with four digits it is the year of ISO 8601."""
    digits = text.lstrip("-")
    return int(text) if len(digits) == 4 or text == digits else iso_year(int(digits), True)


def _month(name: str) -> int:
    return next(at for at, month in enumerate(MONTHS, 1) if month.lower().startswith(name[:3]))


def _span(first: int, last: int, calendar: Calendar) -> Optional[_Parts]:
    start, end = _point("year", first, calendar=calendar), _point("year", last, calendar=calendar)
    return _Parts("between", start, end) if start and end else None


def _read_unit(text: str, calendar: Calendar) -> Optional[_Parts]:
    """One century, decade, year, month or day."""
    point: Optional[Point] = None
    if found := _CENTURY.fullmatch(text):
        point = _century_point(int(found[1]), (found[2] or "").startswith("bc"))
    elif found := _DECADE.fullmatch(text):
        year, era = int(found[1]), found[2] or ""
        width = 100 if year % 100 == 0 else 10
        if year == 0 or (year < 100 and not era):
            return None
        if era.startswith("bc"):
            return _span(iso_year(year + width - 1, True), iso_year(year, True), calendar)
        # "The 1800s" can be ten years or a hundred: the century holds both.
        point = _century_point(year // 100 + 1, False) if width == 100 else _point("decade", year, calendar=calendar)
    elif found := _DECADE_OF.fullmatch(text):
        point = _point("decade", int(found[1]), calendar=calendar) if int(found[1]) else None
    elif found := _MINUS_YEAR.fullmatch(text):
        point = _point("year", iso_year(int(found[1]), True), calendar=calendar)
    elif found := _ISO.fullmatch(text):
        year = _minus_year(found[1])
        point = _point("month" if found[2] else "day", year, int(found[2] or found[3]), int(found[4] or 1), calendar=calendar)
    elif found := _NUMERIC.fullmatch(text):
        year = iso_year(int(found[4].lstrip("-")), found[4].startswith("-"))
        point = _point("day", year, int(found[3]), int(found[1]), calendar=calendar) if int(found[4]) else None
    elif found := _COMPACT.fullmatch(text):
        point = _point("day", int(found[3]), int(found[2]), int(found[1]), calendar=calendar)
    else:
        for pattern, month_at, day_at in ((_DAY_MONTH, 2, 1), (_MONTH_DAY, 1, 2)):
            found = pattern.fullmatch(text)
            in_year = _written_year(found[3]) if found else None
            if found and in_year is not None:
                point = _point("day", in_year, _month(found[month_at]), int(found[day_at]), calendar=calendar)
                return point and _Parts("date", point, point)
        if found := _MONTH_YEAR.fullmatch(text):
            in_year = _written_year(found[2])
            point = None if in_year is None else _point("month", in_year, _month(found[1]), calendar=calendar)
        else:
            in_year = _year(text)
            point = None if in_year is None else _point("year", in_year, calendar=calendar)
    return point and _Parts("date", point, point)


def _third(parts: _Parts, part: str, calendar: Calendar) -> Optional[_Parts]:
    """The early, middle or late third of a century, decade, year or month."""
    assert parts.start and parts.end
    at = {"early": 0, "late": 2}.get(part, 1)
    precision = parts.start.precision
    if precision == "day":
        return None
    if precision == "month":
        days = _month_days(parts.start.year, parts.start.month, calendar)
        first, last = ((1, 10), (11, 20), (21, days))[at]
        return _Parts("between", replace(parts.start, precision="day", day=first), replace(parts.start, precision="day", day=last))
    if precision == "year" and parts.kind == "date":
        return _Parts("between", replace(parts.start, precision="month", month=at * 4 + 1),
                      replace(parts.start, precision="month", month=at * 4 + 4))
    start, end = _ends(parts.start, calendar)[0].year, _ends(parts.end, calendar)[1].year
    # The 1st century has no year 0, and its thirds are those of each other century.
    begin = end - (99 if end - start > 9 else 9)
    first, last = ((0, 33), (34, 66), (67, 99))[at] if end - start > 9 else ((0, 3), (4, 6), (7, 9))[at]
    return _span(max(begin + first, start), begin + last, calendar)


def _read_one(text: str, calendar: Calendar) -> Optional[_Parts]:
    """One date with its signs: ``c. mid-19th century?``."""
    uncertain = text.endswith("?")
    if uncertain:
        text = text[:-1].rstrip(" ")
    about = _ABOUT.match(text)
    if about:
        text = text[about.end():]
    part = _PART.match(text)
    if part:
        text = text[part.end():]
    parts = None if part and _SMALL.fullmatch(text) else _read_unit(text, calendar)
    if parts and part:
        parts = _third(parts, part[1], calendar)
    if not parts:
        return None
    assert parts.start and parts.end
    return _Parts(parts.kind, *(replace(point, approximate=bool(about), uncertain=uncertain) for point in (parts.start, parts.end)))


def _starts(left: str, right: str) -> Iterator[str]:
    """What the start of a range can mean: "3" in "3-5 May 1844" is "3 May 1844".

    The era alone comes last: "May 3 - May 5, 1844 AD" does not start in the year 3.
    """
    right = right.removesuffix("?").rstrip(" ")
    words = right.split(" ")
    if not _ERA_END.search(left):
        shared = [f"{left} {' '.join(words[at:])}" for at in range(len(words) - 1, 0, -1)]
        yield from shared[1:] + shared[:1] if _ERA_END.search(right) else shared
    if not _SMALL.fullmatch(left):
        yield left


def _read_two(kind: Literal["between", "range"], sign: re.Pattern[str], text: str, calendar: Calendar) -> Optional[_Parts]:
    for found in sign.finditer(text):
        left, right = text[:found.start()], text[found.end():]
        end = _read_one(right, calendar) if left and right else None
        if not end:
            continue
        for start in (_read_one(one, calendar) for one in _starts(left, right)):
            parts = start and _Parts(kind, start.start, end.end)
            if parts and _date(parts, calendar):
                return parts
    return None


def _read_open(text: str, calendar: Calendar) -> Optional[_Parts]:
    """A time with one end: ``before``, ``after``, ``until`` and ``since``."""
    found = _OPEN.fullmatch(text)
    one = _read_one(found[2], calendar) if found else None
    if not found or not one or not one.start or not one.end:
        return None
    word = found[1]
    if word == "before":
        end = _next_to(one.start, -1, calendar)
        return _Parts("between", None, end) if end else None
    if word == "after":
        start = _next_to(one.end, 1, calendar)
        return _Parts("between", start, None) if start else None
    return _Parts("range", one.start, None) if word in ("since", "from") else _Parts("range", None, one.end)


def _short_end(text: str) -> str:
    """``1840-50`` as ``1840 - 1850``: the end is the next year with these digits.

    An end in the next hundred years is near, as in ``1999-00``: ``2020-13`` is a month with a mistake.
    """
    found = _SHORT_END.fullmatch(text)
    if not found or _RANGE_BEFORE.fullmatch(found[1]):
        return text
    start, end = int(found[2]), int(found[3])
    years = (end - start) % 10 ** len(found[3])
    near = years <= 10 or start % 100 < end
    return f"{found[1]}{found[2]} - {start + years}" if near else ""


def _read_text(text: str, calendar: Calendar) -> Optional[_Parts]:
    one = _read_one(text, calendar)
    if one:
        return one
    if text.startswith("between "):
        return _read_two("between", _AND, text.removeprefix("between "), calendar)
    opened = _read_open(text, calendar)
    if opened:
        return opened
    text = _short_end(_SLASH.sub(r"\1 - \2", text.removeprefix("from ")))
    if text.endswith("-"):
        start = _read_one(text[:-1].rstrip(" "), calendar)
        return _Parts("range", start.start, None) if start else None
    return _read_two("range", _RANGE_SIGN, text, calendar)


def read(text: str) -> Optional[ScholarlyDate]:
    """What the user means with ``text``; None when PRKS does not understand it."""
    if len(text) > MAX_CHARS or re.match("[ \t\r\n\u00a0]*[\u2010-\u2015]", text):
        return None
    plain = _SPACES.sub(" ", _DASHES.sub("-", _DASHED_YEARS.sub(r"\1 - \2", text))).strip(" ")
    if not plain.isascii():
        return None
    plain = plain.lower()
    plain = _DOTTED_ERA.sub(lambda era: "bc" + (era[2] or "") if era[1] else "ad" if era[3] else "ce", plain)
    old_style = _OLD_STYLE.search(plain)
    calendar: Calendar = "gregorian"
    if old_style:
        plain, calendar = plain[:old_style.start()], "julian"
    # Four digits after a minus are what people type for 1200 BC, before they are a value of ISO 8601.
    typed = _MINUS_YEAR.fullmatch(plain.rstrip("?"))
    parts = None if typed else _read_edtf(plain.upper(), calendar)
    return _date(parts, calendar) or _date(_read_text(plain, calendar), calendar)


def from_edtf(edtf: str, calendar: Calendar = "gregorian") -> Optional[ScholarlyDate]:
    """The date of a stored value; None when the value is not one that :func:`read` makes."""
    if len(edtf) > MAX_CHARS or not edtf.isascii():
        return None
    date = _date(_read_edtf(edtf, calendar), calendar)
    return date if date and date.edtf == edtf else None


def of_work(year: Optional[str], published_date: Optional[str]) -> Optional[ScholarlyDate]:
    """When a file was published: the fields in the order in which citations use them."""
    published = published_date or ""
    return read(published.zfill(10) if _SHORT_YEAR_DAY.fullmatch(published) else published) or read(year or "")


# --- Order and periods -------------------------------------------------------

def sort_key(date: Optional[ScholarlyDate]) -> tuple[bool, int, int]:
    """By the first possible day, then by the last; no date comes last. An open side counts as the known day."""
    if date is None:
        return True, 0, 0
    first, last = date.first, date.last
    known = first if first is not None else last
    assert known is not None
    return False, known, last if last is not None else known


def possibly_in(date: ScholarlyDate, first: int, last: int) -> bool:
    """Whether the date can touch the period from the day ``first`` to the day ``last``."""
    return (date.first is None or date.first <= last) and (date.last is None or date.last >= first)


def certainly_in(date: ScholarlyDate, first: int, last: int) -> bool:
    """Whether the whole date is in the period, and its source does not doubt it."""
    return (not date.uncertain and date.first is not None and date.last is not None
            and first <= date.first and date.last <= last)
