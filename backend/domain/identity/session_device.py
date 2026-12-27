"""The device a session runs on, as Settings lists it: browser, system, trusted or shared, and the user's name for it.

The browser and the system come from the ``User-Agent`` header and are only
ever one of the names below. The header itself, its version numbers and its
device model are not stored.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

MAX_NAME_CHARS = 60
_MAX_HEADER_CHARS = 1000

# First match wins: Edge, Opera and Samsung Internet also name Chrome, and Chrome also names Safari.
_BROWSERS = (
    ("Edge", re.compile(r"\bEdg(e|A|iOS)?/")),
    ("Opera", re.compile(r"\b(OPR|OPT|OPX)/")),
    ("Samsung Internet", re.compile(r"\bSamsungBrowser/")),
    ("Firefox", re.compile(r"\b(Firefox|FxiOS)/")),
    ("Chrome", re.compile(r"\b((Headless)?Chrome|CriOS|Chromium)/")),
    ("Safari", re.compile(r"\bVersion/[\d.]+.*\bSafari/")),
)
_SYSTEMS = (
    ("iPhone", re.compile(r"\b(iPhone|iPod)\b")),
    ("iPad", re.compile(r"\biPad\b")),
    ("Android", re.compile(r"\bAndroid\b")),
    ("ChromeOS", re.compile(r"\bCrOS\b")),
    ("Windows", re.compile(r"\bWindows\b")),
    ("macOS", re.compile(r"\bMacintosh\b")),
    ("Linux", re.compile(r"\bLinux\b")),
)


@dataclass(frozen=True)
class SessionDevice:
    """``None`` in any field: not known. ``token_digest`` names the login device that the name belongs to."""

    browser: Optional[str] = None
    system: Optional[str] = None
    trusted: Optional[bool] = None
    name: Optional[str] = None
    token_digest: Optional[bytes] = None


UNKNOWN_DEVICE = SessionDevice()


def device_of(user_agent: str, trusted: object) -> SessionDevice:
    """The device of a sign-in request; ``trusted`` is its body's value."""
    text = user_agent[:_MAX_HEADER_CHARS]
    return SessionDevice(
        browser=next((name for name, pattern in _BROWSERS if pattern.search(text)), None),
        system=next((name for name, pattern in _SYSTEMS if pattern.search(text)), None),
        trusted=trusted if isinstance(trusted, bool) else None,
    )


class DeviceNameRefused(ValueError):
    """Too long, or not printable."""


def device_name(raw: object) -> Optional[str]:
    """The trimmed name; ``None`` for an empty one, which removes the name."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise DeviceNameRefused
    name = raw.strip()
    if len(name) > MAX_NAME_CHARS or not name.isprintable():
        raise DeviceNameRefused
    return name or None
