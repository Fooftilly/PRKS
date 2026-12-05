"""Deterministic t-way covering arrays for interaction tests (#391).

:func:`covering_rows` answers rows that together hold every allowed
combination of values of every ``strength`` dimensions. A row gives each
dimension one value. ``allowed`` states the constraints: a row it refuses
is never produced, and a combination that no allowed row holds is reported
by :func:`unsupported`, never counted as covered.

The result depends only on the arguments: a greedy search in a fixed order,
with no random source.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from itertools import combinations, product

Row = dict[str, str]
Combination = tuple[tuple[str, str], ...]
Dimensions = Mapping[str, Sequence[str]]


def _all_rows(dimensions: Dimensions, allowed: Callable[[Row], bool]) -> list[Row]:
    names = list(dimensions)
    rows = (dict(zip(names, values)) for values in product(*(dimensions[name] for name in names)))
    return [row for row in rows if allowed(row)]


def combinations_of(row: Row, strength: int) -> Iterator[Combination]:
    """Every ``strength``-way combination a row holds, dimensions in sorted order."""
    return combinations(sorted(row.items()), strength)


def _declared(dimensions: Dimensions, strength: int) -> set[Combination]:
    found: set[Combination] = set()
    for names in combinations(sorted(dimensions), strength):
        found.update(tuple(zip(names, values)) for values in product(*(dimensions[name] for name in names)))
    return found


def covering_rows(dimensions: Dimensions, *, strength: int = 2,
                  allowed: Callable[[Row], bool] = lambda row: True) -> list[Row]:
    """Rows that hold every allowed ``strength``-way combination at least once."""
    if not 1 <= strength <= len(dimensions):
        raise ValueError("strength must be between 1 and the number of dimensions")
    candidates = _all_rows(dimensions, allowed)
    owed: set[Combination] = set()
    for row in candidates:
        owed.update(combinations_of(row, strength))
    chosen: list[Row] = []
    while owed:
        best = max(candidates, key=lambda row: sum(1 for c in combinations_of(row, strength) if c in owed))
        chosen.append(best)
        owed.difference_update(combinations_of(best, strength))
    return chosen


def unsupported(dimensions: Dimensions, *, strength: int = 2,
                allowed: Callable[[Row], bool] = lambda row: True) -> set[Combination]:
    """The declared combinations that no allowed row holds."""
    held: set[Combination] = set()
    for row in _all_rows(dimensions, allowed):
        held.update(combinations_of(row, strength))
    return _declared(dimensions, strength) - held


def uncovered(dimensions: Dimensions, rows: Sequence[Row], *, strength: int = 2,
              allowed: Callable[[Row], bool] = lambda row: True) -> set[Combination]:
    """The supported combinations that ``rows`` do not hold."""
    held: set[Combination] = set()
    for row in rows:
        held.update(combinations_of(row, strength))
    return _declared(dimensions, strength) - unsupported(dimensions, strength=strength, allowed=allowed) - held
