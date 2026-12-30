"""The own color and symbol of a Folder and of a Research Project (#2331).

Both are names, never CSS or markup: the client owns what a name looks like
in each theme. ``""`` is "none chosen". The columns check the same names.
"""

from __future__ import annotations

COLOR = "color"
SYMBOL = "symbol"
FIELDS = (COLOR, SYMBOL)

COLORS = ("violet", "green", "orange", "slate", "crimson", "blue", "olive", "purple")
SYMBOLS = (
    "archive", "atom", "book-open", "brain", "calculator", "camera", "code", "coins",
    "dna", "feather", "flask-conical", "globe", "graduation-cap", "heart", "landmark", "leaf",
    "lightbulb", "map", "message-square", "mic", "microscope", "music", "pen-line", "scale",
)
_NAMES = {COLOR: frozenset(COLORS), SYMBOL: frozenset(SYMBOLS)}


def is_look(field: str, value: str) -> bool:
    return value == "" or value in _NAMES[field]
