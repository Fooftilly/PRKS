"""The Tags and People an imported entry names (#2322). Pure: no store.

A keyword is an existing Tag when both are the same words, in any order,
without accents, one or many; two such keywords of one file are one new Tag.
One wrong letter can be another concept (theism, atheism), so a similar name is
only a hint.

An author is a Person only when exactly one has that name, in any word order
and without accents; anybody else stays text and is named with the reason.
Nobody is created.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Literal, Mapping, Optional

from backend.domain.name_match import NameIndex
from backend.domain.works.bib_import_parse import ParsedEntry
from backend.domain.works.credits import given_first, names_in

AuthorStanding = Literal["known", "several", "similar", "new"]


@dataclass(frozen=True)
class TagUse:
    """The Tag of one keyword: an existing one, or a new one (``tag_id`` None) of this name."""

    keyword: str
    name: str
    tag_id: Optional[str]
    #: For a new Tag: the name that is nearest to it, of a Tag or of a keyword before.
    similar: Optional[str] = None


@dataclass(frozen=True)
class AuthorUse:
    """What one author of an entry means."""

    name: str
    standing: AuthorStanding
    #: The Person, and how the file credits them when that is one of their other names.
    person_id: Optional[str] = None
    person: str = ""
    credit_name: str = ""


def tags_of(entries: Iterable[ParsedEntry], tags: Iterable[Mapping[str, Any]]) -> dict[int, list[TagUse]]:
    """Each entry's Tags. ``tags`` are ``organization.tags.all_tags`` rows.

    Read all entries of a file, also for an import of some of them: which
    spelling names a new Tag depends on the entries before.
    """
    index: NameIndex[tuple[str, Optional[str]]] = NameIndex()
    for tag in tags:
        for name in (tag["name"], *tag["aliases"]):
            index.add(str(name), (str(tag["name"]), str(tag["id"])))
    seen: dict[str, tuple[str, Optional[str]]] = {}
    hints: dict[str, str] = {}
    out: dict[int, list[TagUse]] = {}
    for entry in entries:
        used: dict[tuple[str, Optional[str]], TagUse] = {}
        for keyword in entry.keywords:
            if keyword not in seen:
                found = index.same_words(keyword)
                seen[keyword] = found or (keyword, None)
                if not found:
                    near = index.nearest(keyword)[1]
                    if near:
                        hints[keyword] = near[0][0]
                    index.add(keyword, (keyword, None))
            name, tag_id = seen[keyword]
            used.setdefault((name, tag_id), TagUse(keyword, name, tag_id, hints.get(name) if tag_id is None else None))
        out[entry.number] = list(used.values())
    return out


def _credit(written: str) -> str:
    """The credit name: given name first, but not where a citation would then take a part of the family name for it."""
    return written if len(written.partition(",")[0].split()) > 1 and "," in written else given_first(written)


def authors_of(entries: Iterable[ParsedEntry], people: Iterable[Mapping[str, Any]]) -> dict[int, list[AuthorUse]]:
    """What each author of each entry means. ``people`` are ``people.persons.persons`` rows."""
    profiles: dict[str, str] = {}
    own: NameIndex[str] = NameIndex()
    other: NameIndex[str] = NameIndex()
    for person in people:
        person_id = str(person["id"])
        profiles[person_id] = f"{person['first_name']} {person['last_name']}".strip()
        own.add(profiles[person_id], person_id)
        for alias in str(person["aliases"] or "").split(","):
            other.add(alias, person_id)
    seen: dict[str, AuthorUse] = {}

    def read(written: str) -> AuthorUse:
        name = given_first(written)
        by_name = own.same(name)
        fits = list(dict.fromkeys([*by_name, *other.same(name)]))
        if len(fits) > 1:
            return AuthorUse(name, "several")
        if fits:
            person_id = fits[0]
            return AuthorUse(name, "known", person_id, profiles[person_id],
                             "" if person_id in by_name else _credit(written))
        near = [*own.nearest(name)[1], *other.nearest(name)[1], *own.longer_or_shorter(name), *other.longer_or_shorter(name)]
        if near:
            return AuthorUse(name, "similar", None, profiles[near[0]])
        return AuthorUse(name, "new")

    out: dict[int, list[AuthorUse]] = {}
    for entry in entries:
        uses: list[AuthorUse] = []
        for written in names_in(entry.fields.get("author_text")):
            if written not in seen:
                seen[written] = read(written)
            uses.append(seen[written])
        out[entry.number] = uses
    return out
