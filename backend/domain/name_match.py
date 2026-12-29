"""Names that are the same, or close, in different spellings.

The Python twin of ``nameDistance`` in ``frontend/js/research-links.js``: the
pickers and an import must agree on which existing name a typed or imported one
means. ``tests/fixtures/name_distance_cases.json`` runs against both.

Pure: no store.
"""

from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass
from typing import Generic, Optional, TypeVar

from backend.domain.text_identity import UnsupportedTextError, identity_key

#: The distances of a name that differs at most in word order, or in accents.
SAME = 1

_SERBIAN = str.maketrans(dict(zip(
    "абвгдђежзијклмнопрстћуфхцчшѐѝ", "abvgdđežzijklmnoprstćufhcčšei"))
    | {"љ": "lj", "њ": "nj", "џ": "dž"})
_UNACCENTED = str.maketrans({
    "ª": "a", "º": "o", "æ": "ae", "ð": "d", "ø": "o", "þ": "th", "ħ": "h", "ı": "i", "ĳ": "ij", "ĸ": "q",
    "ŀ": "l", "ł": "l", "ŋ": "n", "œ": "oe", "ŧ": "t", "ǆ": "dz", "ǉ": "lj", "ǌ": "nj", "ǳ": "dz", "ς": "σ",
    "¡": "!", "¿": "?", "«": "<<", "»": ">>", "‹": "<", "›": ">", "‐": "-", "‑": "-", "‒": "-", "–": "-",
    "—": "-", "―": "-", "ʼ": "'", "‘": "'", "’": "'", "‚": ",", "‛": "'", "“": '"', "”": '"', "„": ",,",
    "‟": '"', "′": "'", "″": '"', "…": "...",
})
_BETWEEN_WORDS = re.compile(r"[\s,.'/-]+")

Value = TypeVar("Value")


def _fold(key: str) -> str:
    """``key`` without the accents of its Latin and Greek letters, and Serbian Cyrillic in Latin letters."""
    if key.isascii():
        return key
    out: list[str] = []
    bare = False
    for char in unicodedata.normalize("NFD", key.translate(_SERBIAN)):
        if unicodedata.category(char) == "Mn":
            if bare or "\u0300" <= char <= "\u0362":
                continue
        else:
            bare = unicodedata.name(char, "").startswith(("LATIN ", "GREEK "))
        out.append(char)
    return unicodedata.normalize("NFC", "".join(out)).translate(_UNACCENTED)


def _words(key: str) -> list[str]:
    return [word for word in _BETWEEN_WORDS.split(key) if word]


def _singular(word: str) -> str:
    return word[:-3] + "y" if len(word) > 4 and word.endswith("ies") else word


def _one(word: str) -> str:
    """An English plural as one: "ports", "boxes", "studies". "Marx", "Mars" and "ethos" stay."""
    if len(word) < 5 or word.endswith(("ss", "us", "is", "os")) or not word.endswith("s"):
        return word
    if word.endswith("ies"):
        return _singular(word)
    return word[:-2] if word.endswith(("sses", "xes", "zes", "ches", "shes")) else word[:-1]


def _forms(words: list[str]) -> tuple[str, str]:
    return "".join(words), " ".join(sorted(words))


@dataclass(frozen=True)
class NameKey:
    """What two names are compared by."""

    #: The words joined and sorted: as written, and without accents with "đ" as "d" and as "dj".
    written: tuple[str, str]
    spellings: tuple[tuple[str, str], tuple[str, str]]
    digits: str
    #: The folded words, for :func:`shortened`.
    words: tuple[str, ...]

    @classmethod
    def read(cls, name: str) -> Optional[NameKey]:
        """None for a name without a word."""
        try:
            key = identity_key(name)
        except UnsupportedTextError:
            return None
        folded = _fold(key)
        words = _words(folded.replace("đ", "d"))
        if not words:
            return None
        joined = " ".join(words)
        return cls(
            _forms(_words(key)),
            (_forms([_singular(word) for word in words]),
             _forms([_singular(word) for word in _words(folded.replace("đ", "dj"))])),
            " ".join("".join(c if unicodedata.category(c)[0] == "N" else " " for c in joined).split()),
            tuple(words))


def _letters_allowed(a: str, b: str) -> int:
    shorter = min(len(a), len(b))
    if shorter < 4:
        return 0
    if a[0] != b[0]:
        return 1 if shorter > 5 else 0
    return 2 if shorter > 6 else 1


def _letters_apart(a: str, b: str) -> Optional[int]:
    """Letters added, left out, changed or swapped with the next one, when that few are allowed."""
    limit = _letters_allowed(a, b)
    if abs(len(a) - len(b)) > limit:
        return None
    before: list[int] = []
    above = list(range(len(b) + 1))
    for i, left in enumerate(a, 1):
        row = [i]
        for j, right in enumerate(b, 1):
            best = min(above[j] + 1, row[j - 1] + 1, above[j - 1] + (left != right))
            if i > 1 and j > 1 and left == b[j - 2] and a[i - 2] == right:
                best = min(best, before[j - 2] + 1)
            row.append(best)
        if min(row) > limit:
            return None
        before, above = above, row
    return above[-1] if above[-1] <= limit else None


def distance(a: NameKey, b: NameKey) -> Optional[int]:
    """0 for the same words in any order, 1 when only accents differ, 2 or 3 for one or two wrong letters; else None."""
    if a.digits != b.digits:
        return None
    found: list[int] = []
    for left, right in zip(a.spellings, b.spellings):
        if left[0] == right[0] or left[1] == right[1]:
            return 0 if a.written[0] == b.written[0] or a.written[1] == b.written[1] else SAME
        found.extend(1 + apart for apart in map(_letters_apart, left, right) if apart is not None)
    return min(found, default=None)


def shortened(a: NameKey, b: NameKey) -> bool:
    """Whether one can be the other with words left out or as initials: "A. Zec" and "Ana Marija Zec"."""
    fewer, more = sorted((a.words, b.words), key=len)
    left = list(more)
    whole = False
    for word in sorted(fewer, key=len, reverse=True):
        hit = next((one for one in left if one == word), None) or next(
            (one for one in left if min(len(one), len(word)) == 1 and one[0] == word[0]), None)
        if hit is None:
            return False
        whole = whole or (hit == word and len(word) > 1)
        left.remove(hit)
    return whole


def _letters(key: NameKey) -> list[str]:
    return sorted("".join(key.words).replace("dj", "d"))


def same_person(a: NameKey, b: NameKey) -> bool:
    """The same name in any word order and without accents. A plural is another name: "Davies" is not "Davy"."""
    apart = distance(a, b)
    return apart is not None and apart <= SAME and _letters(a) == _letters(b)


def _letter_mask(text: str) -> int:
    mask = 0
    for char in text:
        mask |= 1 << (ord(char) & 63)
    return mask


class NameIndex(Generic[Value]):
    """Existing names, each with what it names, to look many others up in."""

    def __init__(self) -> None:
        self._names: list[tuple[NameKey, Value]] = []
        self._whole: dict[tuple[int, str], list[int]] = defaultdict(list)
        self._tails: dict[tuple[int, str], list[int]] = defaultdict(list)
        self._starts: dict[tuple[int, str, int], list[tuple[int, int]]] = defaultdict(list)
        self._word: dict[str, list[int]] = defaultdict(list)
        self._plains: dict[tuple[int, str], list[int]] = defaultdict(list)

    @staticmethod
    def _texts(key: NameKey) -> list[tuple[int, str]]:
        return [(2 * spelling + form, text) for spelling, forms in enumerate(key.spellings)
                for form, text in enumerate(forms)]

    def add(self, name: str, value: Value) -> None:
        key = NameKey.read(name)
        if key is None:
            return
        at = len(self._names)
        self._names.append((key, value))
        for form, text in self._texts(key):
            self._whole[form, text].append(at)
            self._tails[form, text[1:]].append(at)
            self._starts[form, text[0], len(text)].append((at, _letter_mask(text)))
        for word in set(key.words):
            self._word[word].append(at)
        for form in self._plain(key):
            self._plains[form].append(at)

    @staticmethod
    def _plain(key: NameKey) -> list[tuple[int, str]]:
        return [(form, " ".join(sorted(map(_one, text.split())))) for form, (_joined, text) in enumerate(key.spellings)] + [
            (form, _one(text)) for form, (text, _sorted) in enumerate(key.spellings, 2)]

    def _near(self, key: NameKey) -> set[int]:
        """Every name :func:`distance` can be within reach of, and a few more."""
        out: set[int] = set()
        for form, text in self._texts(key):
            out.update(self._whole.get((form, text), ()))
            if len(text) < 4:
                continue
            mask = _letter_mask(text)
            for length in range(len(text) - 2, len(text) + 3):
                out.update(at for at, other in self._starts.get((form, text[0], length), ())
                           if (mask ^ other).bit_count() <= 4)
            # Another first letter is one letter apart only at that letter.
            for tail in (text, text[1:]):
                out.update(self._tails.get((form, tail), ()))
            for whole in (text[1:], text[1] + text[0] + text[2:]):
                out.update(self._whole.get((form, whole), ()))
        return out

    def nearest(self, name: str) -> tuple[Optional[int], list[Value]]:
        """The least distance of an existing name to ``name`` and what is at it, in the order added."""
        key = NameKey.read(name)
        if key is None:
            return None, []
        least: Optional[int] = None
        found: list[Value] = []
        for at in sorted(self._near(key)):
            other, value = self._names[at]
            apart = distance(other, key)
            if apart is None or (least is not None and apart > least):
                continue
            if least is None or apart < least:
                least, found = apart, []
            if value not in found:
                found.append(value)
        return least, found

    def same(self, name: str) -> list[Value]:
        """What has ``name`` as :func:`same_person` compares, in the order added."""
        key = NameKey.read(name)
        if key is None:
            return []
        near = {at for form, text in self._texts(key) for at in self._whole.get((form, text), ())}
        return list(dict.fromkeys(
            value for other, value in (self._names[at] for at in sorted(near))
            if same_person(other, key)))

    def same_words(self, name: str) -> Optional[Value]:
        """What has the words of ``name``, apart from case, accents, hyphens, order and a plural: the closest spelling."""
        key = NameKey.read(name)
        if key is None:
            return None
        found = {at for form in self._plain(key) for at in self._plains.get(form, ())}
        if not found:
            return None

        def apart(at: int) -> tuple[int, int]:
            steps = distance(self._names[at][0], key)
            return (9 if steps is None else steps, at)

        return self._names[min(found, key=apart)][1]

    def longer_or_shorter(self, name: str) -> list[Value]:
        """What has a name :func:`shortened` ties to ``name``, in the order added."""
        key = NameKey.read(name)
        if key is None:
            return []
        near = {at for word in key.words if len(word) > 1 for at in self._word.get(word, ())}
        found: list[Value] = []
        for at in sorted(near):
            other, value = self._names[at]
            if value not in found and shortened(other, key):
                found.append(value)
        return found
