"""The policy for new passwords (#1781; ``docs/login-security.md`` "Password policy").

Every path that sets a password calls :func:`check_new_password` before it
hashes: browser setup, ``admin bootstrap complete``, the signed-in password
change and ``admin reset-password``. ``tests/test_password_policy.py``
fails when another module hashes a password without it.

Verifying a password (sign-in, the current password of a change) never
applies this policy, so an account whose password predates it still signs in.

A new password:

- has at least :data:`MIN_PASSWORD_CHARS` Unicode code points and at most
  ``passwords.MAX_PASSWORD_BYTES`` UTF-8 bytes, any characters except
  control characters; no composition rules;
- is not on the bundled list of breached passwords
  (:data:`COMMON_PASSWORDS_FILE`, built by ``scripts/build_common_passwords.py``);
- keeps :data:`MIN_PASSWORD_CHARS` code points, and is still not on that list,
  once every context word is taken out (:func:`context_words`).

Comparisons use the NFKC, case-folded form. The stored hash is always of the
password exactly as typed. Nothing here sends a password anywhere, logs it or
repeats it; every refusal carries fixed text.
"""

from __future__ import annotations

import gzip
import re
import unicodedata
from collections.abc import Iterable
from pathlib import Path
from typing import Optional

from backend.domain.identity import passwords
from backend.domain.identity.errors import RootPairingRefused

MIN_PASSWORD_CHARS = 15

COMMON_PASSWORDS_FILE = "common_passwords.txt.gz"

# Product names. Keep in step with "Context words" in docs/login-security.md.
PRODUCT_WORDS = ("prks", "personal research knowledge system")

# Parts of a name shorter than this are too common to refuse inside a password.
_MIN_PART_CHARS = 4
_PARTS = re.compile(r"[^\W_]+")

TOO_SHORT = "password_too_short"
TOO_LONG = "password_too_long"
COMMON = "password_common"
CONTEXT = "password_context"
INVALID = "password_invalid"
EMPTY = "password_empty"

_MESSAGES = {
    EMPTY: "A password is required.",
    INVALID: "A password must be Unicode text without control characters.",
    TOO_SHORT: f"A password needs at least {MIN_PASSWORD_CHARS} characters.",
    TOO_LONG: f"A password is at most {passwords.MAX_PASSWORD_BYTES} bytes.",
    COMMON: "This password is on a list of breached passwords. Choose another.",
    CONTEXT: "This password is too close to the login, the names or the product name. Choose another.",
}


class PasswordRefused(RootPairingRefused):
    """A new password the policy refuses; ``reason`` is one of the module's codes."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason, _MESSAGES[reason])


def comparison_form(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold()


def has_control_character(text: str) -> bool:
    return any(unicodedata.category(ch) in ("Cc", "Cs") for ch in text)


def context_words(*names: Optional[str]) -> tuple[str, ...]:
    """The product words, then each name and each of its parts of 4 or more letters or digits."""
    words: set[str] = set(PRODUCT_WORDS)
    for name in names:
        if not name:
            continue
        folded = comparison_form(name).strip()
        if folded:
            words.add(folded)
        words.update(part for part in _PARTS.findall(folded) if len(part) >= _MIN_PART_CHARS)
    return tuple(sorted(words, key=lambda w: (-len(w), w)))


def _without(folded: str, words: Iterable[str]) -> str:
    for word in words:  # longest first, so a whole name goes before its parts
        folded = folded.replace(word, "")
    return folded


def _listed(candidates: set[str]) -> bool:
    path = Path(__file__).with_name(COMMON_PASSWORDS_FILE)
    with gzip.open(path, "rt", encoding="utf-8", newline="\n") as lines:
        return any(line.rstrip("\n") in candidates for line in lines)


def check_new_password(password: object, *, context: Iterable[str]) -> str:
    """Return ``password`` when the policy accepts it; raise :class:`PasswordRefused` otherwise.

    ``context`` is :func:`context_words` of the account's login, display name
    and Library name.
    """
    if not isinstance(password, str) or password == "":
        raise PasswordRefused(EMPTY)
    if has_control_character(password):
        raise PasswordRefused(INVALID)
    if len(password.encode("utf-8")) > passwords.MAX_PASSWORD_BYTES:
        raise PasswordRefused(TOO_LONG)
    if len(password) < MIN_PASSWORD_CHARS:
        raise PasswordRefused(TOO_SHORT)
    folded = comparison_form(password)
    remainder = _without(folded, context)
    stripped = remainder.strip()
    if len(stripped) < MIN_PASSWORD_CHARS:
        raise PasswordRefused(CONTEXT)
    listed = _listed({folded, stripped})
    if listed:
        raise PasswordRefused(COMMON if remainder == folded else CONTEXT)
    return password
