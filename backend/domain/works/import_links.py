"""The Tags and People an imported entry names (#2322). Pure: no store.

A keyword is an existing Tag when the name is the same or similar; two similar
keywords of one file are one new Tag. An author is a Person only when exactly
one has that name, in any word order and without accents; anybody else stays
text and is named with the reason. Nobody is created.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Literal, Mapping, Optional

from backend.domain.name_match import SAME, NameIndex
from backend.domain.works.bib_import_parse import ParsedEntry
from backend.domain.works.credits import given_first, names_in

AuthorStanding = Literal["known", "several", "similar", "new"]


@dataclass(frozen=True)
class TagUse:
    """The Tag of one keyword: an existing one, or a new one (``tag_id`` None) of this name."""

    keyword: str
    name: str
    tag_id: Optional[str]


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
    out: dict[int, list[TagUse]] = {}
    for entry in entries:
        used: dict[tuple[str, Optional[str]], TagUse] = {}
        for keyword in entry.keywords:
            if keyword not in seen:
                _distance, found = index.nearest(keyword)
                seen[keyword] = found[0] if found else (keyword, None)
                if not found:
                    index.add(keyword, (keyword, None))
            name, tag_id = seen[keyword]
            used.setdefault((name, tag_id), TagUse(keyword, name, tag_id))
        out[entry.number] = list(used.values())
    return out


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
        by_name = own.nearest(name)
        by_alias = other.nearest(name)
        exact = [(distance, found) for distance, found in (by_name, by_alias) if distance is not None and distance <= SAME]
        if exact:
            least = min(distance for distance, _found in exact)
            fits = list(dict.fromkeys(one for distance, found in exact if distance == least for one in found))
            if len(fits) > 1:
                return AuthorUse(name, "several")
            person_id = fits[0]
            credited = by_name[0] is None or by_name[0] > SAME or person_id not in by_name[1]
            return AuthorUse(name, "known", person_id, profiles[person_id], name if credited else "")
        near = [*by_name[1], *by_alias[1], *own.longer_or_shorter(name), *other.longer_or_shorter(name)]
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
