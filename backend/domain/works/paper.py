"""The copy of a Work that stands on a shelf: that there is one, where, and until when it is borrowed.

``copy_kind`` is ``'paper'`` for a Work somebody has on paper, else ``''``.
It is independent of the Work's file: a scan may be added later.
"""

from __future__ import annotations

import datetime
import re

PAPER = "paper"
COPY_KINDS = frozenset({"", PAPER})
MAX_PLACE = 200

_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def is_date(value: str) -> bool:
    """Whether ``value`` is ``""`` or a real day as ``YYYY-MM-DD``."""
    if value == "":
        return True
    if not _DATE.fullmatch(value):
        return False
    try:
        datetime.date.fromisoformat(value)
    except ValueError:
        return False
    return True
