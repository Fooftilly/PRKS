"""One line of a Wiktionary extract as a dictionary entry (#2349).

kaikki.org publishes the English Wiktionary as JSON Lines, one file per
language, made with wiktextract. An entry there holds examples, etymologies
and links; PRKS keeps the word, its kind, its sound, short definitions, the
translations into :data:`TRANSLATED_INTO` and the inflected forms.

Every value is untrusted text: :func:`entry` takes only strings, bounds their
length and number, and answers ``None`` for a line that has nothing to show.
"""

from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from typing import Any, Optional

#: Wiktionary's codes of the one translation language: Serbo-Croatian, and its older separate codes.
TRANSLATED_INTO = frozenset({"sh", "sr", "hr", "bs"})

MAX_WORD = 100
MAX_SENSE = 400
MAX_SENSES = 6
MAX_TRANSLATIONS = 8
MAX_FORMS = 200
MAX_LEMMAS = 4
MAX_MEANINGS = 20

_KINDS = {
    "noun": "noun", "verb": "verb", "adj": "adjective", "adv": "adverb", "name": "name", "pron": "pronoun",
    "prep": "preposition", "conj": "conjunction", "det": "determiner", "article": "article", "num": "numeral",
    "intj": "interjection", "particle": "particle", "phrase": "phrase", "prep_phrase": "phrase", "proverb": "proverb",
    "prefix": "prefix", "suffix": "suffix",
}
# Tags of "forms" that are no inflection: names of tables, other scripts and accents, and words of their own.
_NOT_INFLECTED = frozenset({
    "table-tags", "inflection-template", "canonical", "romanization", "Cyrillic", "Roman",
    "diminutive", "augmentative", "relational", "possessive", "adjective", "adverb", "noun", "demonym",
})
_TONES = frozenset("\u0300\u0301\u0304\u030f\u0311")
_ASPECTS = frozenset({"perfective", "imperfective"})
_LATIN = str.maketrans(dict(zip(
    "абвгдђежзијклљмнњопрстћуфхцчџшАБВГДЂЕЖЗИЈКЛЉМНЊОПРСТЋУФХЦЧЏШ",
    ["a", "b", "v", "g", "d", "đ", "e", "ž", "z", "i", "j", "k", "l", "lj", "m", "n", "nj", "o", "p", "r", "s", "t",
     "ć", "u", "f", "h", "c", "č", "dž", "š",
     "A", "B", "V", "G", "D", "Đ", "E", "Ž", "Z", "I", "J", "K", "L", "Lj", "M", "N", "Nj", "O", "P", "R", "S", "T",
     "Ć", "U", "F", "H", "C", "Č", "Dž", "Š"],
    strict=True)))


@dataclass(frozen=True)
class Entry:
    word: str
    kind: str
    sound: Optional[str]
    senses: tuple[str, ...]
    translations: tuple[str, ...]
    #: The English words that a Serbo-Croatian word translates.
    meanings: tuple[str, ...]
    #: The words this one is a form of; then it has no senses of its own.
    lemmas: tuple[str, ...]
    forms: tuple[str, ...]


def is_cyrillic(text: str) -> bool:
    return any("\u0400" <= letter <= "\u04ff" for letter in text)


def _text(value: Any, limit: int) -> str:
    if not isinstance(value, str) or len(value) > 20 * limit:
        return ""
    clean = " ".join("".join(c if unicodedata.category(c)[0] != "C" else " " for c in value).split())
    return clean if len(clean) <= limit else clean[: limit - 1].rstrip() + "…"


def _plain(word: str) -> str:
    """``word`` without the marks of tone and length, which no text prints ("imánje"); the acute of "ć" stays."""
    kept: list[str] = []
    for letter in unicodedata.normalize("NFD", word):
        if letter in _TONES and not (letter == "\u0301" and kept and kept[-1] in "cC"):
            continue
        kept.append(letter)
    return unicodedata.normalize("NFC", "".join(kept))


def _meanings(senses: Iterable[str]) -> tuple[str, ...]:
    """The words of the short senses: "cause, reason" is what an English word can be translated back from."""
    words: list[str] = []
    for sense in senses:
        for part in re.split(r"[,;]", re.sub(r"\([^()]*\)", " ", sense)):
            word = re.sub(r"^(?:to|an?|the) ", "", " ".join(part.split()).rstrip("."))
            if word and word.count(" ") < 3:
                words.append(word)
    return _first(words, MAX_MEANINGS)


def _word(value: Any) -> str:
    """``value`` as a word; empty when it is longer than any word that can be looked up."""
    return _text(value, MAX_WORD) if isinstance(value, str) and len(value) <= MAX_WORD else ""


def _dicts(value: Any) -> Iterator[dict[str, Any]]:
    if isinstance(value, list):
        yield from (item for item in value if isinstance(item, dict))


def _strings(value: Any) -> list[str]:
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _first(values: Iterable[str], limit: int) -> tuple[str, ...]:
    kept: dict[str, None] = {}
    for value in values:
        if value:
            kept.setdefault(value)
        if len(kept) == limit:
            break
    return tuple(kept)


def _translations(raw: dict[str, Any], senses: list[dict[str, Any]]) -> tuple[str, ...]:
    words = [
        _plain(_word(item.get("word")))
        for source in (raw, *senses)
        for item in _dicts(source.get("translations"))
        if item.get("lang_code", item.get("code")) in TRANSLATED_INTO
    ]
    # Wiktionary lists each word in both scripts: the Latin one is enough.
    latin = {word.casefold() for word in words if not is_cyrillic(word)}
    return _first((word for word in words if not is_cyrillic(word) or word.translate(_LATIN).casefold() not in latin),
                  MAX_TRANSLATIONS)


def _forms(raw: dict[str, Any], word: str) -> tuple[str, ...]:
    def inflected() -> Iterator[str]:
        for item in _dicts(raw.get("forms")):
            tags = set(_strings(item.get("tags")))
            form = _word(item.get("form"))
            if tags & _NOT_INFLECTED or ("source" not in item and tags & _ASPECTS):
                continue
            # "more causal", "budem čitao": nobody marks these as one word.
            if len(form) > 1 and form != word and (" " not in form or " " in word):
                yield form
    return _first(inflected(), MAX_FORMS)


def entry(line: bytes) -> Optional[Entry]:
    """The entry of one line, or ``None`` when PRKS keeps nothing of it; ``ValueError`` for a line that is no JSON object."""
    raw = json.loads(line)
    if not isinstance(raw, dict):
        raise ValueError("not an entry")
    word = _word(raw.get("word"))
    kind = _KINDS.get(str(raw.get("pos")), "other")
    if not word:
        return None
    parts = list(_dicts(raw.get("senses")))
    own = [part for part in parts if not part.get("form_of")]
    senses = _first((_text(_strings(part.get("glosses"))[-1], MAX_SENSE) for part in own
                     if _strings(part.get("glosses"))), MAX_SENSES)
    translations = _translations(raw, parts)
    if kind == "name" and not translations and raw.get("lang_code") == "en":
        return None  # surnames and villages, a third of a million
    lemmas = () if senses else _first((_word(item.get("word")) for part in parts for item in _dicts(part.get("form_of"))),
                                      MAX_LEMMAS)
    if not senses and not lemmas:
        return None
    sound = next((text for item in _dicts(raw.get("sounds")) if (text := _word(item.get("ipa")))), None)
    meanings = _meanings(senses) if raw.get("lang_code") in TRANSLATED_INTO else ()
    return Entry(word, kind, sound, senses, translations, meanings, lemmas, _forms(raw, word) if senses else ())
