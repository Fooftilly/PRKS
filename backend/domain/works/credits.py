"""The authors a Work shows when only some of them are linked People.

Linked Authors stand for the whole author list, except where Author (text) has
more names and every linked Author is one of them: then the others are shown
from the text, in its order. ``prksWholeAuthorList`` in
``frontend/js/research-links.js`` is the twin that cards use. Pure: no store.
"""

from __future__ import annotations

from typing import Optional, Sequence

from backend.domain.name_match import SAME, NameKey, distance


def names_in(author_text: Optional[str]) -> list[str]:
    return [name for name in (part.strip() for part in (author_text or "").split(";")) if name]


def given_first(name: str) -> str:
    """"Zec, Ana" as "Ana Zec"."""
    family, _comma, given = name.partition(",")
    return " ".join(f"{given} {family}".split())


def whole_author_list(author_text: Optional[str], linked: Sequence[str]) -> Optional[list[int | str]]:
    """Each author in the order of ``author_text``: the place in ``linked``, or the text of one who is not.

    None when ``linked`` alone is the author list.
    """
    names = names_in(author_text)
    if not linked or len(names) <= len(linked):
        return None
    keys = [NameKey.read(name) for name in linked]
    out: list[int | str] = []
    placed: set[int] = set()
    for name in names:
        key = NameKey.read(name)
        hit = next((at for at, other in enumerate(keys) if at not in placed and key is not None and other is not None
                    and _same(key, other)), None)
        out.append(name if hit is None else hit)
        if hit is not None:
            placed.add(hit)
    return out if len(placed) == len(linked) else None


def _same(a: NameKey, b: NameKey) -> bool:
    apart = distance(a, b)
    return apart is not None and apart <= SAME
