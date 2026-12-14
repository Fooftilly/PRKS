"""The policy for new passwords (#1781; ``docs/login-security.md`` "Password policy").

Every path that sets a password gets a :class:`NewPassword` from
:func:`check_new_password` and hashes it with :func:`hash_new_password`:
browser setup, ``admin bootstrap complete``, the signed-in password change
and a one-time setup or reset code. ``tests/test_password_policy.py`` fails when
any other call hashes a password.

Verifying a password (sign-in, the current password of a change) never
applies this policy, so an account whose password predates it still signs in.

A new password:

- has at least :data:`MIN_PASSWORD_CHARS` Unicode code points and at most
  ``passwords.MAX_PASSWORD_BYTES`` UTF-8 bytes, any characters except
  control characters; no composition rules;
- is not on the bundled list of breached passwords
  (:data:`COMMON_PASSWORDS_FILE`, built by ``scripts/build_common_passwords.py``);
- is not a context word or a weak derivative of the context words
  (:func:`context_words`, :func:`_is_context_derivative`).

Each comparison is of the whole password, never of a part of it, in the
NFKC, case-folded form. The stored hash is always of the
password exactly as typed. Nothing here sends a password anywhere, logs it or
repeats it; every refusal carries fixed text.
"""

from __future__ import annotations

import gzip
import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from argon2 import PasswordHasher

from backend.domain.identity import passwords
from backend.domain.identity.errors import RootPairingRefused

MIN_PASSWORD_CHARS = 15

COMMON_PASSWORDS_FILE = "common_passwords.txt.gz"

# Product names. Keep in step with "Context words" in docs/login-security.md.
PRODUCT_WORDS = ("prks", "personal research knowledge system")

# Parts of a name shorter than this are too common to refuse inside a password.
_MIN_PART_CHARS = 4
_PARTS = re.compile(r"[^\W_]+")
_NOT_A_PART = re.compile(r"[\W_]+")

TOO_SHORT = "password_too_short"
TOO_LONG = "password_too_long"
COMMON = "password_common"
CONTEXT = "password_context"
INVALID = "password_invalid"
EMPTY = "password_empty"
# Not a policy rule: a change or reset refuses the password the account already has.
UNCHANGED = "password_unchanged"

_MESSAGES = {
    EMPTY: "A password is required.",
    INVALID: "A password must be Unicode text without control characters.",
    TOO_SHORT: f"A password needs at least {MIN_PASSWORD_CHARS} characters.",
    TOO_LONG: f"A password is at most {passwords.MAX_PASSWORD_BYTES} bytes.",
    COMMON: "This password is on a list of breached passwords. Choose another.",
    CONTEXT: "This password is too close to the login, the names or the product name. Choose another.",
    UNCHANGED: "This is the current password. Choose another.",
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


def _reduced(folded: str) -> str:
    return _NOT_A_PART.sub("", folded)


def _is_context_derivative(folded: str, words: Iterable[str]) -> bool:
    """True when ``folded`` is a context word, or without separators and end digits is only context words in a row.

    This takes in the whole password: "alice", "Alice Example 2026" and
    "prks-prks-prks!" match; a password that only contains a context word
    somewhere does not.
    """
    reduced = _reduced(folded)
    pieces = {piece for piece in (_reduced(word) for word in words) if piece}
    if reduced in pieces:
        # End digits can be the whole name, as in a numeric login.
        return True
    core = reduced.strip("0123456789")
    if not core or not pieces:
        return False
    ends = [False] * (len(core) + 1)
    ends[0] = True
    for start in range(len(core)):
        if ends[start]:
            for piece in pieces:
                if core.startswith(piece, start):
                    ends[start + len(piece)] = True
    return ends[-1]


def _listed(folded: str) -> bool:
    path = Path(__file__).with_name(COMMON_PASSWORDS_FILE)
    with gzip.open(path, "rt", encoding="utf-8", newline="\n") as lines:
        return any(line.rstrip("\n") == folded for line in lines)


@dataclass(frozen=True)
class NewPassword:
    """A password the policy accepted. Only :func:`check_new_password` makes one."""

    text: str = field(repr=False)


def check_new_password(password: object, *, context: Iterable[str]) -> NewPassword:
    """Return ``password`` as a :class:`NewPassword`; raise :class:`PasswordRefused` when the policy refuses it.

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
    if _is_context_derivative(folded, context):
        raise PasswordRefused(CONTEXT)
    if _listed(folded):
        raise PasswordRefused(COMMON)
    return NewPassword(password)


def is_current(stored: Optional[str], password: NewPassword, *, hasher: Optional[PasswordHasher] = None) -> bool:
    """True when ``password`` is the account's working password; a missing or unusable hash is none."""
    if stored is None:
        return False
    try:
        return passwords.verify_password(stored, password.text, hasher=hasher)
    except passwords.PasswordHashInvalid:
        return False


def hash_new_password(password: NewPassword, *, hasher: Optional[PasswordHasher] = None) -> str:
    """The stored hash of a password the policy accepted."""
    if not isinstance(password, NewPassword):
        raise TypeError("hash_new_password takes the result of check_new_password")
    return passwords.hash_password(password.text, hasher=hasher)
