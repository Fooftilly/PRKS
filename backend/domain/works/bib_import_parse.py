r"""BibTeX and RIS files read as new-Work metadata (#1597).

:func:`parse_bibtex` and :func:`parse_ris` read a whole file and answer a
:class:`ParseResult`: each entry PRKS can import as the fields of a new Work
(``new_work.NEW_WORK_DEFAULTS`` names, ``source_url`` for the URL), and
each entry it cannot, as an :class:`EntryError` naming the entry, its key and
the line. One bad entry never hides the others, and a field PRKS has no place
for is listed in :attr:`ParsedEntry.skipped` rather than dropped unseen. Keywords
are no Work field either: :attr:`ParsedEntry.keywords` has them for an import that
makes Tags of them.

BibTeX text is read as TeX: braces group, ``\&`` and the other escapes
``bibtex_format`` writes are their characters, accents are combined characters,
styling commands give their text, and whitespace runs are one space. A command
PRKS does not know is kept as written and named in :attr:`ParsedEntry.unknown`.
``--``, ``---`` and the TeX quotation marks are their character,
except in the number and date fields (``_BIB_PLAIN_FIELDS``). ``url`` and
``doi`` are verbatim. Name lists (``author``) and place lists (``location``,
``address``) are split at ``and`` outside braces and stored ``;``-separated, as
``author_text`` and ``location`` are. ``author_text`` holds only personal names
as ``Family, Given`` or ``Given Family``. A braced family name of several words
(``Gabriel {García Márquez}``) is stored as ``Family, Given``, and an author
list with a name it cannot hold is skipped, not stored wrongly: a corporate
name (``{World Health Organization}``), a name with a suffix part (``Smith, Jr,
John``) or a name holding ``;``. A ``%`` outside a value starts a comment that
runs to the end of its line.

When several BibTeX fields give one Work field, the first with a value is kept
and the others are skipped. ``journal`` reads ``booktitle``, ``journal``,
``journaltitle`` in a part of a book or proceedings, and ``journal``,
``journaltitle``, ``booktitle`` in every other type. ``publisher`` reads
``institution``, ``school``, ``publisher`` in a thesis or report, and only
``publisher`` in every other type. ``issue`` reads ``number``, ``issue``, and
``location`` reads ``location``, ``address``.

Both readers are pure: no store, no network.
"""

from __future__ import annotations

import bisect
import calendar
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Iterable, Optional

from backend.domain.organization import tag_rules
from backend.domain.works import metadata_rules
from backend.domain.works.bibtex_format import BOOKTITLE_TYPES, INSTITUTION_TYPES
from backend.domain.works.identifiers import isbn_keys

#: The Work fields an entry may set.
WORK_FIELDS = (
    "title", "author_text", "year", "published_date", "publisher", "location", "edition",
    "journal", "volume", "issue", "pages", "isbn", "doi", "source_url", "urldate", "abstract",
    "doc_type",
)


_BIB_KEYWORD_FIELDS = frozenset({"keywords", "keyword"})


@dataclass(frozen=True)
class ParsedEntry:
    """One importable entry: its place in the file and the new Work's fields."""

    number: int
    line: int
    key: str
    entry_type: str
    fields: dict[str, str]
    skipped: tuple[str, ...] = ()
    #: The TeX commands kept as written in ``fields``, each once.
    unknown: tuple[str, ...] = ()
    #: What the file's keyword fields name, each once; the fields stay in ``skipped``.
    keywords: tuple[str, ...] = ()
    #: The keyword fields that ``keywords`` holds whole.
    keyword_fields: tuple[str, ...] = ()


@dataclass(frozen=True)
class EntryError:
    """An entry that cannot be imported; ``number`` is None for text outside any entry."""

    number: Optional[int]
    line: int
    key: str
    message: str


@dataclass(frozen=True)
class ParseResult:
    entries: tuple[ParsedEntry, ...] = ()
    errors: tuple[EntryError, ...] = ()


class TooManyEntries(Exception):
    """The file holds more entries than the caller reads; raised as soon as one more is found."""

    def __init__(self, limit: int) -> None:
        super().__init__(f"more than {limit} entries")
        self.limit = limit


# @string macros may expand a value past the file's own size; this much more, and no further.
_MACRO_ALLOWANCE = 1024 * 1024


class _Failure(Exception):
    def __init__(self, message: str, pos: int) -> None:
        super().__init__(message)
        self.message = message
        self.pos = pos


# What an editor numbers lines at; str.splitlines also breaks at NEL, U+2028 and form feeds.
_LINE_END_RE = re.compile(r"\r\n|\r|\n")


class _Lines:
    def __init__(self, text: str) -> None:
        self._starts = [0] + [m.end() for m in _LINE_END_RE.finditer(text)]

    def at(self, pos: int) -> int:
        return bisect.bisect_right(self._starts, pos)


def _refusal(fields: dict[str, str]) -> Optional[str]:
    """Why ``fields`` cannot be a new Work, or None."""
    if not fields.get("title", "").strip():
        return "The entry has no title."
    for name, value in fields.items():
        if "\x00" in value:
            return f"The {name} field holds a NUL character."
        if name == "doc_type" or name not in metadata_rules.SYNCED_FIELDS:
            continue
        if not metadata_rules.is_valid_field_value(name, value):
            return f"The {name} field is too long."
    return None


def _entry_or_error(number: int, line: int, key: str, entry_type: str, fields: dict[str, str],
                    skipped: list[str], unknown: tuple[str, ...] = (),
                    keywords: Iterable[tuple[str, list[str]]] = ()) -> ParsedEntry | EntryError:
    kept = {name: value for name, value in fields.items() if value}
    kept["doc_type"] = fields.get("doc_type") or metadata_rules.DEFAULT_DOC_TYPE
    refused = _refusal(kept)
    if refused is not None:
        return EntryError(number, line, key, refused)
    named: dict[str, list[str]] = {}
    for field, words in keywords:
        named.setdefault(field, []).extend(" ".join(word.split()) for word in words)
    return ParsedEntry(
        number, line, key, entry_type, kept, tuple(sorted(set(skipped))), unknown,
        tuple(dict.fromkeys(word for words in named.values() for word in words if _is_tag_name(word))),
        tuple(field for field, words in named.items()
              if any(words) and all(_is_tag_name(word) for word in words if word)))


def _is_tag_name(word: str) -> bool:
    return bool(word) and "\x00" not in word and len(word.encode("utf-8")) <= tag_rules.MAX_NAME_BYTES


_MONTHS = {name.lower(): index for index, name in enumerate(calendar.month_name) if name}
_MONTHS.update({name.lower(): index for index, name in enumerate(calendar.month_abbr) if name})


_ISO_DATE_RE = re.compile(r"(\d{4})-(\d{2})-(\d{2})")


def _full_date(year: str, month: str, day: str) -> str:
    """``YYYY-MM-DD`` when the parts name a calendar day, else ""."""
    if not (year.isdigit() and len(year) == 4 and month.isdigit() and day.isdigit()):
        return ""
    y, m, d = int(year), int(month), int(day)
    if not 1 <= m <= 12 or not 1 <= d <= calendar.monthrange(y, m)[1]:
        return ""
    return f"{y:04d}-{m:02d}-{d:02d}"


# -- TeX text -------------------------------------------------------------------------

_SYMBOL_COMMANDS = {
    "textbackslash": "\\", "textasciitilde": "~", "textasciicircum": "^", "textbraceleft": "{",
    "textbraceright": "}", "textunderscore": "_", "textendash": "\u2013", "textemdash": "\u2014",
    "textquoteleft": "\u2018", "textquoteright": "\u2019", "textquotedblleft": "\u201c",
    "textquotedblright": "\u201d", "textellipsis": "\u2026", "ldots": "\u2026", "dots": "\u2026",
    "ss": "\u00df", "o": "\u00f8", "O": "\u00d8", "ae": "\u00e6", "AE": "\u00c6", "oe": "\u0153",
    "OE": "\u0152", "aa": "\u00e5", "AA": "\u00c5", "l": "\u0142", "L": "\u0141", "i": "\u0131",
    "j": "\u0237", "DJ": "\u0110", "dj": "\u0111", "DH": "\u00d0", "dh": "\u00f0", "TH": "\u00de",
    "th": "\u00fe", "NG": "\u014a", "ng": "\u014b", "SS": "\u1e9e",
    "guillemotleft": "\u00ab", "guillemotright": "\u00bb", "guillemetleft": "\u00ab",
    "guillemetright": "\u00bb", "guilsinglleft": "\u2039", "guilsinglright": "\u203a",
    "quotedblbase": "\u201e", "quotesinglbase": "\u201a", "textquotedbl": '"', "textquotesingle": "'",
    "textbar": "|", "textless": "<", "textgreater": ">", "textasteriskcentered": "*",
    "textperiodcentered": "\u00b7", "textexclamdown": "\u00a1", "textquestiondown": "\u00bf",
    "textdegree": "\u00b0", "texteuro": "\u20ac", "textcopyright": "\u00a9",
    "textregistered": "\u00ae", "texttrademark": "\u2122", "textsection": "\u00a7",
    "textparagraph": "\u00b6", "S": "\u00a7", "P": "\u00b6", "copyright": "\u00a9", "pounds": "\u00a3",
    "LaTeX": "LaTeX", "TeX": "TeX", "par": "\n\n",
}
_ACCENTS = {
    "'": "\u0301", "`": "\u0300", "^": "\u0302", '"': "\u0308", "~": "\u0303", "=": "\u0304",
    ".": "\u0307", "c": "\u0327", "v": "\u030c", "u": "\u0306", "H": "\u030b", "k": "\u0328",
    "r": "\u030a", "d": "\u0323", "b": "\u0331",
}
# Commands that only style their argument: the argument is the text.
_FORMAT_COMMANDS = frozenset({
    "emph", "textit", "textbf", "textsc", "texttt", "textrm", "textsf", "textup", "textsl", "textmd",
    "textnormal", "mbox", "hbox", "mkbibquote", "mkbibemph", "enquote", "uppercase", "lowercase",
    "MakeUppercase", "MakeLowercase", "NoCaseChange", "protect", "relax", "url", "nolinkurl",
    "it", "bf", "sc", "tt", "rm", "sf", "em", "normalfont",
})
_ESCAPED = set("&#$%_{}")
# Longest first: "---" is one em dash.
_LIGATURES = (("---", "\u2014"), ("--", "\u2013"), ("``", "\u201c"), ("''", "\u201d"))
#: Commands whose first argument is an address, which TeX reads as it is written.
_ADDRESS_COMMANDS = frozenset({"url", "nolinkurl", "href"})
_ADDRESS_ESCAPE_RE = re.compile(r"\\([&#$%_{}~])(?:\{\})?")
_DOLLAR_RE = re.compile(r"(?<!\\)\$")
_COMMAND_RE = re.compile(r"[A-Za-z]+")
_SPACE_RE = re.compile(r"[ \t\r\n\f\v]+")
_PARAGRAPH_RE = re.compile(r"\n[ \t\r\f\v]*\n\s*")


# Unknown commands and accents read their group by recursion; deeper nesting is refused
# before each level rereads the text inside it.
_MAX_TEX_DEPTH = 32
_BRACE_TOKEN_RE = re.compile(r"\\.|[{}]", re.DOTALL)


class _TooDeep(RecursionError):
    pass


def _group_closes(raw: str) -> dict[int, int]:
    """Each ``{`` of ``raw`` that closes, mapped to its ``}``, as :func:`_group_end` pairs them."""
    closes: dict[int, int] = {}
    opened: list[int] = []
    for token in _BRACE_TOKEN_RE.finditer(raw):
        if token.group() == "{":
            opened.append(token.start())
        elif token.group() == "}" and opened:
            closes[opened.pop()] = token.start()
    return closes


@dataclass
class _Tex:
    """``raw`` with its brace pairs, read once however deep its groups nest."""

    raw: str
    closes: dict[int, int]
    ligatures: bool
    #: Inside ``$…$`` or ``\(…\)``, where ``''`` is a second derivative.
    math: bool = False
    #: Every command kept as written, in order.
    unknown: list[str] = field(default_factory=list[str])


def _accent_argument(tex: _Tex, i: int, end: int, depth: int) -> tuple[str, int]:
    """The letter an accent command applies to, and the index after it."""
    raw = tex.raw
    while i < end and raw[i] in " \t":
        i += 1
    if i < end and raw[i] == "{":
        close = raw.find("}", i, end)
        if close < 0:
            return "", end
        inner = _tex_range(tex, i + 1, close, False, depth + 1)
        return inner.replace("\u0131", "i", 1).replace("\u0237", "j", 1), close + 1
    if i < end and raw[i] == "\\":
        match = _COMMAND_RE.match(raw, i + 1, end)
        if match and match.group() in ("i", "j"):
            return "ij"[match.group() == "j"], match.end()
    if i < end:
        return raw[i], i + 1
    return "", i


def _group_end(raw: str, start: int) -> Optional[int]:
    """The index of the brace closing the group opened at ``start``; None when none opens there."""
    if not raw.startswith("{", start):
        return None
    depth = 0
    i = start
    while i < len(raw):
        if raw[i] == "\\":
            i += 2
            continue
        depth += {"{": 1, "}": -1}.get(raw[i], 0)
        if depth == 0:
            return i
        i += 1
    return None


def _tex_text(raw: str, *, keep_paragraphs: bool, ligatures: bool = True) -> str:
    """Plain text of a TeX field value."""
    return _tex_range(_Tex(raw, _group_closes(raw), ligatures), 0, len(raw), keep_paragraphs, 0)


def _unknown_commands(raw: str) -> list[str]:
    """The commands :func:`_tex_text` keeps as written."""
    if "\\" not in raw:
        return []
    tex = _Tex(raw, _group_closes(raw), True)
    _tex_range(tex, 0, len(raw), False, 0)
    return tex.unknown


def _address(raw: str) -> str:
    return _ADDRESS_ESCAPE_RE.sub(r"\1", raw)


def _tex_range(tex: _Tex, start: int, end: int, keep_paragraphs: bool, depth: int) -> str:
    """Plain text of ``tex.raw[start:end]``, a group nested ``depth`` deep."""
    if depth > _MAX_TEX_DEPTH:
        raise _TooDeep()
    raw = tex.raw
    out: list[str] = []
    i = start
    while i < end:
        char = raw[i]
        if char == "\\" and i + 1 < end:
            nxt = raw[i + 1]
            if nxt in _ESCAPED:
                out.append(nxt)
                i += 2
                continue
            if nxt == "\\":
                out.append(" ")
                i += 2
                continue
            command = _COMMAND_RE.match(raw, i + 1, end)
            name = command.group() if command else nxt
            after = command.end() if command else i + 2
            if name in _ACCENTS and (not command or name not in _SYMBOL_COMMANDS):
                letter, after = _accent_argument(tex, after, end, depth)
                out.append(unicodedata.normalize("NFC", letter[:1] + _ACCENTS[name]) + letter[1:]
                           if letter else "")
                i = after
                continue
            if command and name not in _SYMBOL_COMMANDS and name not in _FORMAT_COMMANDS:
                # Kept as written: a command PRKS cannot show is not deleted.
                out.append("\\" + name)
                tex.unknown.append("\\" + name)
                close = tex.closes.get(after, end) if after < end and raw[after] == "{" else end
                if close < end:
                    inner = (_address(raw[after + 1:close]) if name in _ADDRESS_COMMANDS
                             else _tex_range(tex, after + 1, close, False, depth + 1))
                    out.append("{" + inner + "}")
                    after = close + 1
                i = after
                continue
            if command:
                while after < end and raw[after] in " \t":
                    after += 1
                if raw.startswith("{}", after, end):
                    after += 2
                close = tex.closes.get(after, end) if name in _ADDRESS_COMMANDS else end
                if close < end:
                    out.append(_address(raw[after + 1:close]))
                    after = close + 1
                out.append(_SYMBOL_COMMANDS.get(name, ""))
                i = after
                continue
            if nxt in "()[]":
                tex.math = nxt in "(["
            out.append(" " if nxt in " ,;:" else "")
            i += 2
            continue
        if char == "$":
            # A dollar sign with no partner is no math.
            i += 2 if raw.startswith("$$", i, end) else 1
            tex.math = not tex.math and _DOLLAR_RE.search(raw, i, end) is not None
            continue
        if char in "{}":
            i += 1
            continue
        if tex.ligatures and not tex.math and char in "-`'":
            found = next((one for one in _LIGATURES if raw.startswith(one[0], i, end)), None)
            if found:
                out.append(found[1])
                i += len(found[0])
                continue
        out.append(" " if char == "~" else char)
        i += 1
    text = "".join(out)
    if keep_paragraphs:
        paragraphs = _PARAGRAPH_RE.split(text)
        return "\n\n".join(p for p in (_SPACE_RE.sub(" ", part).strip() for part in paragraphs) if p)
    return _SPACE_RE.sub(" ", text).strip()


_AND_RE = re.compile(r"\s+and\s+", re.IGNORECASE)


def _split_top_level_and(raw: str) -> list[str]:
    """``raw`` split at the word ``and`` outside braces."""
    parts: list[str] = []
    depth = start = i = 0
    in_space = False
    while i < len(raw):
        char = raw[i]
        if char == "\\":
            in_space = False
            i += 2
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
        # Only the start of a run of spaces is tried: a match from later in the run is one
        # from its start, and trying every index costs the square of the run's length.
        elif depth == 0 and char.isspace() and not in_space and (found := _AND_RE.match(raw, i)):
            parts.append(raw[start:i])
            start = i = found.end()
            in_space = False
            continue
        in_space = char.isspace()
        i += 1
    parts.append(raw[start:])
    return parts


def _bib_names(raw: str) -> Optional[list[str]]:
    """A name list as ``author_text`` names; None when one of them cannot be stored."""
    names: list[str] = []
    for part in _split_top_level_and(raw):
        name = _bib_name(part)
        if name is None:
            return None
        if name and name.lower() != "others":
            names.append(name)
    return names


def _bib_name(raw: str) -> Optional[str]:
    """One BibTeX name as ``author_text`` holds it, which reads ``Family, Given`` at its
    first comma or splits ``Given Family`` at the last space. None for a corporate name,
    a suffix part, a ``;``, or a name part that holds a comma of its own (``{Smith, Jones}``).

    In ``First von Last`` the family name starts at the first lowercase word
    (``Johannes Diderik van der Waals``), so it is stored as ``von Last, First``."""
    raw = raw.strip()
    text = _tex_text(raw, keep_paragraphs=False)
    commas = _top_level_commas(raw)
    if ";" in text or len(commas) > 1:
        return None
    if commas:
        parts = (raw[:commas[0]], raw[commas[0] + 1:])
        return None if any("," in _tex_text(part, keep_paragraphs=False) for part in parts) else text
    words = _top_level_words(raw)
    if not words:
        return ""
    if len(words) == 1:
        corporate = _group_end(raw, 0) == len(raw) - 1 and " " in text
        if corporate or "," in text:
            return None
        # One token is all family name, even when ties (van~der~Waals) read as several words.
        return f"{text}," if " " in text else text
    von = next((n for n, word in enumerate(words[:-1]) if _lowercase_word(word)), len(words) - 1)
    family = _tex_text(" ".join(words[von:]), keep_paragraphs=False)
    given = _tex_text(" ".join(words[:von]), keep_paragraphs=False)
    if "," in family or "," in given:
        return None
    if von == 0:
        # No first name: "van der Waals" is all family name, which the trailing comma keeps.
        return f"{family},"
    return text if " " not in family else f"{family}, {given}"


def _lowercase_word(word: str) -> bool:
    """Whether a name word starts lowercase, as BibTeX reads a ``von`` word. A word that
    opens with a brace group other than an accent command (``{van}``) has no case."""
    if word.startswith("{") and not word.startswith("{\\"):
        return False
    letters = [c for c in _tex_text(word, keep_paragraphs=False) if c.isalpha()]
    return bool(letters) and letters[0].islower()


def _top_level_words(raw: str) -> list[str]:
    words: list[str] = []
    depth = 0
    start = i = 0
    while i < len(raw):
        if raw[i] == "\\":
            i += 2
            continue
        depth += {"{": 1, "}": -1}.get(raw[i], 0)
        if depth == 0 and raw[i].isspace():
            if raw[start:i].strip():
                words.append(raw[start:i].strip())
            start = i + 1
        i += 1
    if raw[start:].strip():
        words.append(raw[start:].strip())
    return words


def _top_level_commas(raw: str) -> list[int]:
    depth = i = 0
    commas: list[int] = []
    while i < len(raw):
        if raw[i] == "\\":
            i += 2
            continue
        depth += {"{": 1, "}": -1}.get(raw[i], 0)
        if raw[i] == "," and depth == 0:
            commas.append(i)
        i += 1
    return commas


def _tex_list(raw: str, *, names: bool) -> list[str]:
    """The items of a list field; in a name list, ``others`` (et al.) is no name."""
    items = [_tex_text(part, keep_paragraphs=False) for part in _split_top_level_and(raw)]
    return [item for item in items if item and not (names and item.lower() == "others")]


# -- BibTeX -----------------------------------------------------------------------------

_IDENT_RE = re.compile(r"[A-Za-z][\w\-:.+/]*")
_KEY_RE = re.compile(r"[^\s,{}()\"=#%]*")
_NUMBER_RE = re.compile(r"[0-9]+")
_ENTRY_START_RE = re.compile(r"^[ \t]*@", re.MULTILINE)
# What ends a quoted value's text: an escape (skipped), a brace, or the closing quote.
_QUOTED_STOP_RE = re.compile(r'\\.|[{}"]', re.DOTALL)
# Numbers, codes and dates: "12--34" is a range, not text with a dash.
_BIB_PLAIN_FIELDS = frozenset({"pages", "volume", "number", "issue", "isbn", "year", "date", "urldate"})
_VERBATIM_FIELDS = frozenset({"url", "doi", "file", "eprint", "urlraw", "pdf"})
_BIB_DOC_TYPES = {
    "conference": "inproceedings", "www": "online", "electronic": "online", "webpage": "online",
    "report": "techreport", "collection": "book", "mvbook": "book", "mvcollection": "book",
    "reference": "book", "mvreference": "book", "bookinbook": "inbook", "suppbook": "inbook",
    "suppcollection": "incollection", "inreference": "incollection", "mvproceedings": "proceedings",
    "music": "audio", "letter": "archival", "movie": "film", "video": "film",
}
#: The ``type`` of a ``@misc`` entry that PRKS writes for a type that BibLaTeX does not have.
_WRITTEN_TYPES = {"interview": "interview", "letter": "archival", "archive document": "archival",
                  "film": "film", "lecture": "lecture"}
_BIB_TEXT_FIELDS = {
    "title": "title", "year": "year", "publisher": "publisher",
    "institution": "publisher", "school": "publisher",
    "edition": "edition", "journal": "journal", "journaltitle": "journal", "booktitle": "journal",
    "volume": "volume",
    "number": "issue", "issue": "issue", "pages": "pages", "isbn": "isbn", "urldate": "urldate",
    "abstract": "abstract",
}
# Earlier names win when an entry has several non-empty ones for one Work field.
_BIB_PRIORITY = ("journal", "journaltitle", "booktitle", "institution", "school", "publisher",
                 "number", "issue", "location", "address")
_BIB_BOOKTITLE_PRIORITY = ("booktitle", *(name for name in _BIB_PRIORITY if name != "booktitle"))
_BUILTIN_STRINGS = {name: str(index) for name, index in _MONTHS.items() if len(name) == 3}


class _BibReader:
    def __init__(self, text: str) -> None:
        # Every line end is read as \n, so comments, recovery and line checks see CR files'
        # lines. A value loses nothing: it reads any line end as a space or a paragraph break.
        text = _LINE_END_RE.sub("\n", text)
        self.text = text
        self.lines = _Lines(text)
        self.strings: dict[str, str] = dict(_BUILTIN_STRINGS)
        # Characters every macro expansion has copied so far: chained macros grow exponentially.
        self.expansion_budget = 4 * len(text) + _MACRO_ALLOWANCE
        self._closes: Optional[dict[int, int]] = None

    @property
    def closes(self) -> dict[int, int]:
        """Every brace pair of the file, found in one pass: a group's close is looked up,
        not scanned for, so a run of unclosed groups is not read to the end once each."""
        if self._closes is None:
            self._closes = _group_closes(self.text)
        return self._closes

    def skip_space(self, pos: int) -> int:
        """The index after any whitespace and ``%`` comments from ``pos``."""
        while pos < len(self.text):
            if self.text[pos] == "%":
                end = self.text.find("\n", pos)
                pos = len(self.text) if end < 0 else end
            elif self.text[pos] in " \t\r\n\f\v":
                pos += 1
            else:
                break
        return pos

    def expect(self, pos: int, chars: str, what: str) -> int:
        pos = self.skip_space(pos)
        if pos >= len(self.text) or self.text[pos] not in chars:
            raise _Failure(f"Expected {what}.", min(pos, len(self.text)))
        return pos + 1

    def braced(self, pos: int) -> tuple[str, int]:
        """The content of the group opened at ``pos`` and the index after its close."""
        close = self.closes.get(pos)
        if close is None:
            raise _Failure("A brace opened here is never closed.", pos)
        return self.text[pos + 1:close], close + 1

    def parenthesized(self, pos: int) -> int:
        """The index after the ``)`` that closes the ``(`` at ``pos``, outside braces."""
        depth = 0
        i = pos + 1
        while i < len(self.text):
            char = self.text[i]
            if char == "\\":
                i += 2
                continue
            if char == "{":
                depth += 1
            elif char == "}":
                depth = max(depth - 1, 0)
            elif char == ")" and depth == 0:
                return i + 1
            i += 1
        raise _Failure("A parenthesis opened here is never closed.", pos)

    def quoted(self, pos: int) -> tuple[str, int]:
        """The content of the quoted value opened at ``pos`` and the index after its close.
        A group inside it is stepped over whole, so only the value's own level is read."""
        i = pos + 1
        while (stop := _QUOTED_STOP_RE.search(self.text, i)) is not None:
            char = stop.group()
            if char == '"':
                return self.text[pos + 1:stop.start()], stop.end()
            if char == "}":
                raise _Failure("A closing brace has no opening brace.", stop.start())
            if char == "{":
                close = self.closes.get(stop.start())
                if close is None:
                    break
                i = close + 1
            else:
                i = stop.end()
        raise _Failure("A quote opened here is never closed.", pos)

    def value(self, pos: int) -> tuple[str, int]:
        """A field value: pieces joined by ``#``, macros expanded; raw TeX.

        A value longer than the file plus :data:`_MACRO_ALLOWANCE`, or macros
        past the file's expansion budget, are refused before any join.
        """
        pieces: list[str] = []
        length = 0
        while True:
            pos = self.skip_space(pos)
            if pos >= len(self.text):
                raise _Failure("The entry ends before a value.", pos)
            char = self.text[pos]
            if char == "{":
                piece, pos = self.braced(pos)
            elif char == '"':
                piece, pos = self.quoted(pos)
            elif number := _NUMBER_RE.match(self.text, pos):
                piece, pos = number.group(), number.end()
            elif name := _IDENT_RE.match(self.text, pos):
                macro = name.group().lower()
                if macro not in self.strings:
                    raise _Failure(f"@string {name.group()} is not defined.", pos)
                piece, pos = self.strings[macro], name.end()
                self.expansion_budget -= len(piece)
                if self.expansion_budget < 0:
                    raise _Failure("The file's @string macros expand to too much text.", pos)
            else:
                raise _Failure("Expected a value.", pos)
            length += len(piece)
            if length > len(self.text) + _MACRO_ALLOWANCE:
                raise _Failure("The value is too long once its @string macros are expanded.", pos)
            pieces.append(piece)
            after = self.skip_space(pos)
            if after < len(self.text) and self.text[after] == "#":
                pos = after + 1
                continue
            return "".join(pieces), pos

    def fields(self, pos: int, close: str) -> tuple[list[tuple[str, str, int]], int]:
        """``(name, raw value, position)`` of each field until ``close``; the index after it."""
        found: list[tuple[str, str, int]] = []
        while True:
            pos = self.skip_space(pos)
            if pos >= len(self.text):
                raise _Failure("The entry is never closed.", pos)
            if self.text[pos] == close:
                return found, pos + 1
            name = _IDENT_RE.match(self.text, pos)
            if not name:
                raise _Failure("Expected a field name.", pos)
            pos = self.expect(name.end(), "=", f"= after {name.group()}")
            raw, pos = self.value(pos)
            found.append((name.group().lower(), raw, name.start()))
            pos = self.skip_space(pos)
            if pos < len(self.text) and self.text[pos] == ",":
                pos += 1
            elif pos >= len(self.text) or self.text[pos] != close:
                raise _Failure(f"Expected , or {close} after the {name.group()} field.", pos)


def _bib_doc_type(entry_type: str, written_type: str) -> str:
    kind = entry_type.lower()
    if kind == "thesis":
        # "mathesis" is BibLaTeX's own key for a Master's thesis.
        written = written_type.strip().lower()
        return "mastersthesis" if written == "mathesis" or "master" in written else "phdthesis"
    if kind == "misc" and (own := _WRITTEN_TYPES.get(written_type.strip().lower())):
        return own
    return metadata_rules.normalize_doc_type(_BIB_DOC_TYPES.get(kind, kind))


def _is_web_url(value: str) -> bool:
    """Whether ``value`` is an http or https URL, the only kind an import stores as a link."""
    return _WEB_URL_RE.match(value) is not None


_WEB_URL_RE = re.compile(r"https?://\S", re.IGNORECASE)


def _iso_date_key(value: str) -> Optional[str]:
    """``value`` when it is a valid ``YYYY``, ``YYYY-MM`` or ``YYYY-MM-DD``, else None."""
    if not _ISO_PREFIX_RE.fullmatch(value):
        return None
    parts = value.split("-")
    if len(parts) == 3:
        return value if _full_date(*parts) else None
    if len(parts) == 2:
        return value if 1 <= int(parts[1]) <= 12 else None
    return value


def _bib_fields(entry_type: str, raw_fields: list[tuple[str, str, int]],
                ) -> tuple[dict[str, str], list[str], tuple[str, ...]]:
    """The Work fields, the skipped field names and the commands kept as written."""
    seen: dict[str, str] = {}
    for name, raw, pos in raw_fields:
        if name in seen:
            raise _Failure(f"The {name} field appears twice.", pos)
        seen[name] = raw
    written_type = _tex_text(seen.get("type", ""), keep_paragraphs=False)
    doc_type = _bib_doc_type(entry_type, written_type)
    priority = _BIB_BOOKTITLE_PRIORITY if doc_type in BOOKTITLE_TYPES else _BIB_PRIORITY
    fields: dict[str, str] = {}
    skipped: list[str] = []
    used: set[str] = set()

    def text(name: str) -> str:
        used.add(name)
        if name in _VERBATIM_FIELDS:
            return _SPACE_RE.sub(" ", seen[name]).strip()
        return _tex_text(seen[name], keep_paragraphs=name == "abstract", ligatures=name not in _BIB_PLAIN_FIELDS)

    for name in [n for n in priority if n in seen] + [n for n in seen if n not in priority]:
        target = _BIB_TEXT_FIELDS.get(name)
        if name in ("institution", "school") and doc_type not in INSTITUTION_TYPES:
            continue
        if name in ("location", "address"):
            if fields.get("location"):
                skipped.append(name)
                continue
            used.add(name)
            # location is a "; " list: a place holding ";" would read as several.
            places = _tex_list(seen[name], names=False)
            fields["location"] = "; ".join(place for place in places if ";" not in place)
            if any(";" in place for place in places):
                skipped.append(name)
            continue
        if name == "author":
            names = _bib_names(seen[name])
            if names is not None:
                used.add(name)
                fields["author_text"] = "; ".join(names)
            continue
        if name == "url":
            url = text(name)
            if _is_web_url(url):
                fields["source_url"] = url
            else:
                skipped.append(name)
                used.add(name)
            continue
        if name == "doi":
            fields["doi"] = text(name)
            continue
        if target is None or fields.get(target):
            continue
        fields[target] = text(name)
    if "date" in seen:
        # A whole day is the published date; a year, a month or a range is what Year holds.
        date = _tex_text(seen["date"], keep_paragraphs=False, ligatures=False)
        key = _iso_date_key(date)
        year = fields.get("year")
        if key is not None:
            # As in BibLaTeX, date outranks year: a year that agrees is refined, one that does not is skipped.
            used.add("date")
            agrees = year is not None and _ISO_PREFIX_RE.fullmatch(year) is not None and (
                key.startswith(year) or year.startswith(key))
            if year is not None and not agrees:
                del fields["year"]
                used.discard("year")
                year = None
            if len(key) == 10:
                fields["published_date"] = key
            elif year is None or len(key) > len(year):
                fields["year"] = key
        elif year is None and re.match(r"\d{4}", date):
            used.add("date")
            fields["year"] = date
    kind = entry_type.lower()
    if "type" in seen and (kind == "thesis" or (kind == "misc" and written_type.strip().lower() in _WRITTEN_TYPES)):
        used.add("type")
    fields["doc_type"] = doc_type
    skipped.extend(name for name in seen if name not in used)
    unknown = dict.fromkeys(command for name in seen if name in used and name not in _VERBATIM_FIELDS
                            for command in _unknown_commands(seen[name]))
    return fields, skipped, tuple(unknown)


def _bib_keywords(raw_fields: list[tuple[str, str, int]]) -> list[tuple[str, list[str]]]:
    found: list[tuple[str, list[str]]] = []
    for name, raw, _pos in raw_fields:
        if name in _BIB_KEYWORD_FIELDS:
            text = _tex_text(raw, keep_paragraphs=False)
            found.append((name, text.split(";" if ";" in text else ",")))
    return found


def parse_bibtex(text: str, max_entries: Optional[int] = None) -> ParseResult:
    """Every entry of a BibTeX or BibLaTeX file, and every entry that fails.

    Raises :class:`TooManyEntries` at entry ``max_entries + 1``.
    """
    reader = _BibReader(text.lstrip("\ufeff"))
    text = reader.text
    entries: list[ParsedEntry] = []
    errors: list[EntryError] = []
    number = 0
    pos = free = 0  # free: where the text between entries starts
    while True:
        at = text.find("@", pos)
        if at < 0:
            break
        # Only whitespace may sit between @ and the entry type: skipping a % comment here
        # would read the rest of the line again for every @ on it.
        kind = _IDENT_RE.match(text, _skip_whitespace(text, at + 1))
        if not kind:
            pos = at + 1
            continue
        if _in_comment(text, free, at):
            line_end = text.find("\n", at)
            pos = len(text) if line_end < 0 else line_end
            continue
        entry_type = kind.group().lower()
        key = ""
        read_to: Optional[int] = None  # where a whole read entry ends, even if its fields are refused
        is_entry = entry_type not in ("comment", "preamble", "string")
        if is_entry:
            number += 1
            if max_entries is not None and number > max_entries:
                raise TooManyEntries(max_entries)
        try:
            open_pos = reader.skip_space(kind.end())
            if open_pos >= len(text) or text[open_pos] not in "{(":
                raise _Failure(f"Expected {{ or ( after @{kind.group()}.", open_pos)
            close = "}" if text[open_pos] == "{" else ")"
            if entry_type == "comment":
                pos = (reader.braced(open_pos)[1] if close == "}"
                       else reader.parenthesized(open_pos))
                continue
            if entry_type == "preamble":
                _raw, end = reader.value(open_pos + 1)
                pos = reader.expect(end, close, close + " to close @preamble")
                continue
            if entry_type == "string":
                found, pos = reader.fields(open_pos + 1, close)
                for name, raw, _pos in found:
                    reader.strings[name] = raw
                continue
            start = reader.skip_space(open_pos + 1)
            key_match = _KEY_RE.match(text, start)
            assert key_match is not None
            after_key = reader.skip_space(key_match.end())
            if after_key < len(text) and text[after_key] == "=":
                body_pos = start  # no key: the entry starts with a field
            else:
                key = key_match.group()
                if after_key < len(text) and text[after_key] == ",":
                    body_pos = after_key + 1
                elif after_key < len(text) and text[after_key] == close:
                    body_pos = after_key
                else:
                    raise _Failure("Expected , after the citation key.", after_key)
            raw_fields, pos = reader.fields(body_pos, close)
            read_to = pos
            try:
                fields, skipped, unknown = _bib_fields(kind.group(), raw_fields)
                keywords = _bib_keywords(raw_fields)
            except RecursionError:
                raise _Failure("A field nests TeX commands too deeply.", at) from None
            done = _entry_or_error(number, reader.lines.at(at), key, kind.group(), fields, skipped, unknown,
                                   keywords)
        except _Failure as failure:
            errors.append(EntryError(number if is_entry else None, reader.lines.at(failure.pos), key,
                                     failure.message if is_entry
                                     else f"@{kind.group()}: {failure.message}"))
            if read_to is None and entry_type == "comment":
                # A comment never closed holds the rest of the file.
                read_to = len(text)
            elif read_to is None:
                # The entry's text is broken: read on from the next line that starts an entry.
                resume = _ENTRY_START_RE.search(text, at + 1)
                read_to = resume.end() - 1 if resume else len(text)
            pos = free = read_to
            continue
        finally:
            if pos > at:
                free = pos
        if isinstance(done, ParsedEntry):
            entries.append(done)
        else:
            errors.append(done)
    return ParseResult(tuple(entries), tuple(errors))


def _in_comment(text: str, free: int, at: int) -> bool:
    """Whether a ``%`` between entries, earlier on the line of ``at``, comments ``at`` out."""
    return text.find("%", max(free, text.rfind("\n", free, at) + 1), at) >= 0


def _skip_whitespace(text: str, pos: int) -> int:
    while pos < len(text) and text[pos] in " \t\r\n\f\v":
        pos += 1
    return pos


# -- RIS --------------------------------------------------------------------------------

_RIS_TAG_RE = re.compile(r"^([A-Z][A-Z0-9])[ \t]+-(?:[ \t]+(.*))?$")
_RIS_DOC_TYPES = {
    "JOUR": "article", "JFULL": "article", "MGZN": "article", "NEWS": "article", "EJOUR": "article",
    "INPR": "article", "ABST": "article", "BOOK": "book", "EBOOK": "book", "EDBOOK": "book",
    "CHAP": "incollection", "ECHAP": "incollection", "CONF": "proceedings",
    "CPAPER": "inproceedings", "THES": "phdthesis", "RPRT": "techreport", "GOVDOC": "techreport",
    "ELEC": "online", "WEB": "online", "BLOG": "online", "UNPB": "unpublished",
    "MANSCPT": "unpublished", "PAMP": "booklet", "STAND": "manual", "COMP": "manual", "GEN": "misc",
    "SOUND": "audio", "MUSIC": "audio", "MPCT": "film", "VIDEO": "film",
}
_RIS_JOURNAL_TAGS = ("JF", "JO", "T2", "BT", "JA")
_RIS_DATE_RE = re.compile(r"^(\d{4})(?:/(\d{0,2})(?:/(\d{0,2})(?:/.*)?)?)?$")


def _ris_date(value: str) -> tuple[str, str]:
    """``(Year, YYYY-MM-DD or "")`` of a ``YYYY/MM/DD/other`` RIS date. The Year is ``YYYY-MM``
    when the month is known but not the day, as a BibLaTeX ``date`` reads."""
    match = _RIS_DATE_RE.match(value.strip())
    if not match:
        return value.strip(), ""
    year, month = match.group(1), match.group(2) or ""
    day = _full_date(year, month, match.group(3) or "")
    if not day and month.isdigit() and 1 <= int(month) <= 12:
        return f"{year}-{int(month):02d}", ""
    return year, day


_ISO_PREFIX_RE = re.compile(r"\d{4}(?:-\d{2}(?:-\d{2})?)?")


def _ris_date_key(value: str) -> Optional[str]:
    """``YYYY``, ``YYYY-MM`` or ``YYYY-MM-DD`` for a RIS date, as precise as written;
    None when a part written is no calendar month or day."""
    match = _RIS_DATE_RE.match(value.strip())
    if not match:
        return None
    year, month, day = match.group(1), match.group(2) or "", match.group(3) or ""
    if day:
        return _full_date(year, month, day) or None
    if month:
        return f"{year}-{int(month):02d}" if month.isdigit() and 1 <= int(month) <= 12 else None
    return year


@dataclass
class _RisEntry:
    number: int
    line: int
    entry_type: str
    tags: list[tuple[str, str]] = field(default_factory=list[tuple[str, str]])


def _ris_fields(entry: _RisEntry) -> tuple[str, dict[str, str], list[str]]:
    fields: dict[str, str] = {"doc_type": _RIS_DOC_TYPES.get(entry.entry_type, "misc")}
    skipped: list[str] = []
    values: dict[str, list[str]] = {}
    for tag, value in entry.tags:
        values.setdefault(tag, []).append(value)
    book = entry.entry_type in ("BOOK", "EBOOK", "EDBOOK")

    def single(*tags: str) -> str:
        """One field from ``tags`` in order: the first value; a tag holding another value is skipped."""
        chosen = ""
        for tag in tags:
            for value in values.pop(tag, []):
                if not chosen:
                    chosen = value
                elif value and value != chosen:
                    skipped.append(tag)
        return chosen

    # author_text and location are "; " lists: a value holding ";" would read as several.
    # A name also reads as "Family, Given" at its first comma, so a suffix part ("Smith, Jr, John") cannot be held.
    listed = [(tag, value, ";" in value or tag in ("AU", "A1") and value.count(",") > 1)
              for tag, value in entry.tags if tag in ("AU", "A1", "CY", "PP")]
    skipped.extend(tag for tag, _value, refused in listed if refused)
    authors = [value for tag, value, refused in listed if tag in ("AU", "A1") and not refused]
    places = [value for tag, value, refused in listed if tag in ("CY", "PP") and not refused]
    for tag in ("AU", "A1", "CY", "PP"):
        values.pop(tag, None)
    key = single("ID")
    # On a book BT is the book's own title, never a container.
    fields["title"] = single("TI", "T1", "BT") if book else single("TI", "T1")
    if book and "T2" in values:
        values.pop("T2")
        skipped.append("T2")
    fields["journal"] = single(*(tag for tag in _RIS_JOURNAL_TAGS if not book or tag not in ("T2", "BT")))
    for tag, name in (("VL", "volume"), ("IS", "issue"), ("PB", "publisher"), ("ET", "edition"),
                      ("DO", "doi")):
        fields[name] = single(tag)
    url = single("UR")
    if _is_web_url(url):
        fields["source_url"] = url
    elif url:
        skipped.append("UR")
    year, published = _ris_date(single("PY", "Y1"))
    date = published or year
    day = single("DA")
    if day:
        # DA may only make PY more precise: a date that disagrees with PY is skipped.
        refined = _ris_date_key(day)
        known = date == "" or _ISO_PREFIX_RE.fullmatch(date) is not None
        if refined is not None and known and refined.startswith(date):
            date = refined
        elif refined is None or not (known and date.startswith(refined)):
            skipped.append("DA")
    whole = _ISO_DATE_RE.fullmatch(date)
    if whole and _full_date(*whole.groups()):
        fields["year"], fields["published_date"] = date[:4], date
    else:
        fields["year"] = date
    accessed = single("Y2")
    fields["urldate"] = _ris_date(accessed)[1] or accessed
    start, end = single("SP"), single("EP")
    fields["pages"] = f"{start}-{end}" if start and end else start or end
    abstracts = values.pop("AB", [])
    if abstracts:
        fields["abstract"] = "\n\n".join(abstracts)
    if "N2" in values:
        notes = values.pop("N2")
        if abstracts:
            skipped.append("N2")
        else:
            fields["abstract"] = "\n\n".join(notes)
    if "SN" in values:
        found = values.pop("SN")
        isbns = [value for value in found if isbn_keys(value)]
        if isbns:
            fields["isbn"] = "; ".join(isbns)
        if len(isbns) < len(found):
            skipped.append("SN")
    skipped.extend(values)
    if authors:
        fields["author_text"] = "; ".join(authors)
    if places:
        fields["location"] = "; ".join(places)
    return key, {name: value for name, value in fields.items() if value}, skipped


def parse_ris(text: str, max_entries: Optional[int] = None) -> ParseResult:
    """Every entry of a RIS file, and every entry that fails.

    Raises :class:`TooManyEntries` at entry ``max_entries + 1``.
    """
    entries: list[ParsedEntry] = []
    errors: list[EntryError] = []
    current: Optional[_RisEntry] = None
    number = 0
    stray_reported = False

    # Continuation lines of the last tag, joined once when the next line or the file ends.
    more: list[str] = []

    def flush() -> None:
        if more and current is not None and current.tags:
            tag, value = current.tags[-1]
            current.tags[-1] = (tag, " ".join([value, *more]).strip())
        more.clear()

    def finish(entry: _RisEntry) -> None:
        key, fields, skipped = _ris_fields(entry)
        keywords = [(tag, value.split(";")) for tag, value in entry.tags if tag == "KW"]
        done = _entry_or_error(entry.number, entry.line, key, entry.entry_type, fields, skipped, keywords=keywords)
        if isinstance(done, ParsedEntry):
            entries.append(done)
        else:
            errors.append(done)

    for index, line in enumerate(_LINE_END_RE.split(text.lstrip("\ufeff")), start=1):
        if not line.strip():
            continue
        match = _RIS_TAG_RE.match(line)
        if match is None:
            if current is not None and current.tags:
                more.append(line.strip())
            elif current is None and not stray_reported:
                errors.append(EntryError(None, index, "", "This line is outside an entry (no TY line before it)."))
                stray_reported = True
            continue
        tag, value = match.group(1), (match.group(2) or "").strip()
        flush()
        if tag == "TY":
            if current is not None:
                errors.append(EntryError(current.number, index, _ris_key(current),
                                         "The entry has no ER line before the next TY line."))
            number += 1
            if max_entries is not None and number > max_entries:
                raise TooManyEntries(max_entries)
            current = _RisEntry(number, index, value.upper())
            stray_reported = False
            continue
        if current is None:
            if not stray_reported:
                errors.append(EntryError(None, index, "", f"The {tag} line is outside an entry (no TY line before it)."))
                stray_reported = True
            continue
        if tag == "ER":
            finish(current)
            current = None
            continue
        current.tags.append((tag, value))
    flush()
    if current is not None:
        errors.append(EntryError(current.number, current.line, _ris_key(current),
                                 "The entry has no ER line; the file ends inside it."))
    errors.sort(key=lambda e: (e.line, e.number or 0))
    return ParseResult(tuple(entries), tuple(errors))


def _ris_key(entry: _RisEntry) -> str:
    return next((value for tag, value in entry.tags if tag == "ID"), "")
