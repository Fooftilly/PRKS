"""How PRKS reads an on/off setting of the process environment.

Standard library only: the dependency gate reads a switch before the other
packages are known to be installed.
"""

from __future__ import annotations

ON = ("1", "true", "yes", "on")
OFF = ("0", "false", "no", "off")
RULE = "must be 1, true, yes, on, 0, false, no or off"


def read_switch(text: str | None) -> bool | None:
    """``True`` for on, ``False`` for off, ``None`` for unset, blank or any other text."""
    word = (text or "").strip().lower()
    if word in ON:
        return True
    return False if word in OFF else None
