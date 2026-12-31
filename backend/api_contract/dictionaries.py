"""Dictionaries HTTP DTOs (#2349): the Library's dictionaries and a looked-up word."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

DictionaryLanguage = Literal["en", "sh"]


class Dictionary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    language: DictionaryLanguage = Field(description="Wiktionary's code: English, or Serbo-Croatian.")
    state: Literal["available", "loading", "ready", "failed"]
    error: Optional[Literal["unreachable", "broken", "storage", "stopped"]] = Field(
        description="Why the last download failed; null in every other state.")
    download_bytes: int = Field(description="About how large the download is.")
    stored_bytes: int = Field(description="The space it takes in the database; about, until it is ready.")
    read_bytes: int = Field(description="How much of the download is read while `loading`.")
    total_bytes: int
    entries: int = Field(description="How many words it has once `ready`.")
    published: Optional[str] = Field(description="The day its source made the file, as YYYY-MM-DD.")


class DictionaryList(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dictionaries: list[Dictionary] = Field(description="Every dictionary that PRKS can download.")


class DictionaryEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    language: DictionaryLanguage
    word: str = Field(description="The basic form.")
    kind: Literal["noun", "verb", "adjective", "adverb", "name", "pronoun", "preposition", "conjunction", "determiner",
                  "article", "numeral", "interjection", "particle", "phrase", "proverb", "prefix", "suffix", "other"]
    sound: Optional[str] = Field(description="The pronunciation in the phonetic alphabet.")
    senses: list[str] = Field(description="Short definitions in English.")
    translations: list[str] = Field(description="An English word in Serbo-Croatian, when that is the language of the app; else empty.")


class NearWord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    language: DictionaryLanguage
    word: str


class LookedUpWord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    word: str = Field(description="The text without the punctuation around it.")
    entries: list[DictionaryEntry]
    nearest: list[NearWord] = Field(description="Words with the same beginning, when no entry matches.")
    dictionaries: list[DictionaryLanguage] = Field(description="The dictionaries that were searched.")
    files: Optional[int] = Field(
        description="How many Files a search of all fields finds; null for a text that the search refuses.")
