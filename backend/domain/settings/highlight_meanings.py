"""What the highlight colors of a Library mean (#2259): the ``highlight_meanings`` setting.

Each highlight keeps the id of its meaning (``custom.prksMeaning`` of the
annotation), so a new name, icon or color never changes what an old highlight
means. Colors come from one fixed set of light colors: black text stays
readable on each of them, and each meaning has its own.
"""

from __future__ import annotations

import json
import re
from typing import Any, Literal, get_args

Meaning = dict[str, str]

MAX_MEANINGS = 8
NAME_MAX_CHARS = 40
Color = Literal[
    "#ffcd45", "#86efac", "#93c5fd", "#f9a8d4", "#fdba74",
    "#c4b5fd", "#5eead4", "#fca5a5", "#d9f99d", "#cbd5e1",
]
Icon = Literal[
    "flag", "check", "align-left", "circle-help", "lightbulb", "star", "triangle-alert", "quote",
    "bookmark", "message-square", "link", "x",
]
COLORS: tuple[str, ...] = get_args(Color)
ICONS: tuple[str, ...] = get_args(Icon)
#: An empty name is the standard name in the reader's language.
DEFAULT: tuple[Meaning, ...] = (
    {"id": "claim", "name": "", "icon": "flag", "color": "#ffcd45"},
    {"id": "evidence", "name": "", "icon": "check", "color": "#86efac"},
    {"id": "definition", "name": "", "icon": "align-left", "color": "#93c5fd"},
    {"id": "question", "name": "", "icon": "circle-help", "color": "#f9a8d4"},
)
_STANDARD = frozenset(meaning["id"] for meaning in DEFAULT)
_ID = re.compile(r"[a-z0-9-]{1,40}", re.ASCII)
_FIELDS = frozenset({"id", "name", "icon", "color"})


def _meaning(raw: Any) -> Meaning:
    if not isinstance(raw, dict) or set(raw) != _FIELDS or not all(isinstance(value, str) for value in raw.values()):
        raise ValueError("A highlight meaning needs an id, a name, an icon and a color.")
    name = raw["name"].strip()
    if not _ID.fullmatch(raw["id"]):
        raise ValueError("The id of a highlight meaning is not valid.")
    if len(name) > NAME_MAX_CHARS or not name.isprintable():
        raise ValueError(f"The name of a highlight meaning has at most {NAME_MAX_CHARS} characters on one line.")
    if not name and raw["id"] not in _STANDARD:
        raise ValueError("A highlight meaning needs a name.")
    if raw["icon"] not in ICONS or raw["color"] not in COLORS:
        raise ValueError("The icon or color of a highlight meaning is not one that PRKS offers.")
    return {"id": raw["id"], "name": name, "icon": raw["icon"], "color": raw["color"]}


def checked(raw: Any) -> list[Meaning]:
    """The whole list as it is stored, or ``ValueError``."""
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_MEANINGS:
        raise ValueError(f"highlight_meanings must be a list of 1 to {MAX_MEANINGS} meanings.")
    meanings = [_meaning(item) for item in raw]
    for field in ("id", "color"):
        if len({meaning[field] for meaning in meanings}) != len(meanings):
            raise ValueError(f"Two highlight meanings have the same {field}.")
    return meanings


def stored(raw: str) -> list[Meaning]:
    """The stored list; the standard four when nothing valid is stored."""
    try:
        return checked(json.loads(raw))
    except (ValueError, RecursionError):
        return [dict(meaning) for meaning in DEFAULT]
