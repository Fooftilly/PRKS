"""Recovery codes: single-use lookup secrets that stand in for a passkey at sign-in (#1782).

An account gets :data:`CODE_COUNT` codes with its first passkey and sees
them once. Each code is 120 random bits, written as 24 Crockford base32
characters in groups of four; the database keeps only the SHA-256 of the
normalized code, one row per code (``prks.recovery_codes``). Signing in with
a code deletes its row in the sign-in transaction, so a code works once.
A new set replaces every earlier code; all codes of a set share its
``set_id``. Nothing here logs or keeps a code.
"""

from __future__ import annotations

import hashlib
import secrets
import uuid
from typing import Optional

from backend.db.database import Transaction

CODE_COUNT = 10
_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_LENGTH = 24  # 24 characters of 5 bits: 120 bits
_GROUP = 4
_READ_AS = str.maketrans({"I": "1", "L": "1", "O": "0"})
MAX_INPUT_CHARS = 64


def _new_code() -> str:
    raw = "".join(secrets.choice(_ALPHABET) for _ in range(_LENGTH))
    return "-".join(raw[i:i + _GROUP] for i in range(0, _LENGTH, _GROUP))


def normalized(text: str) -> Optional[str]:
    """The code as stored: upper case, no separators, ``I``/``L`` read as 1 and ``O`` as 0; ``None`` if malformed."""
    if len(text) > MAX_INPUT_CHARS:
        return None
    code = "".join(ch for ch in text.upper() if ch not in " -").translate(_READ_AS)
    if len(code) != _LENGTH or any(ch not in _ALPHABET for ch in code):
        return None
    return code


def _digest(code: str) -> bytes:
    return hashlib.sha256(code.encode("ascii")).digest()


def replace(tx: Transaction, user_id: str) -> list[str]:
    """Delete the codes of ``user_id`` and store a new set; the codes, to show once."""
    tx.execute("DELETE FROM prks.recovery_codes WHERE user_id = %s", (user_id,))
    codes = [_new_code() for _ in range(CODE_COUNT)]
    set_id = uuid.uuid4()
    for code in codes:
        normal = normalized(code)
        assert normal is not None
        tx.execute("INSERT INTO prks.recovery_codes (user_id, code_sha256, set_id) VALUES (%s, %s, %s)",
                   (user_id, _digest(normal), set_id))
    return codes


def current_set(tx: Transaction, user_id: str) -> Optional[uuid.UUID]:
    """The ``set_id`` of the user's unused codes; ``None`` when none is left."""
    row = tx.execute("SELECT set_id FROM prks.recovery_codes WHERE user_id = %s LIMIT 1", (user_id,)).fetchone()
    return None if row is None else row["set_id"]


def spend(tx: Transaction, user_id: str, text: str) -> Optional[int]:
    """Delete the code ``text`` of ``user_id``; the codes left, or ``None`` when it is no unused code."""
    code = normalized(text)
    if code is None:
        return None
    spent = tx.execute(
        "DELETE FROM prks.recovery_codes WHERE user_id = %s AND code_sha256 = %s", (user_id, _digest(code))
    ).rowcount
    if spent == 0:
        return None
    return count(tx, user_id)


def count(tx: Transaction, user_id: str) -> int:
    row = tx.execute("SELECT count(*) AS n FROM prks.recovery_codes WHERE user_id = %s", (user_id,)).fetchone()
    return int(row["n"]) if row else 0


def revoke(tx: Transaction, user_id: str) -> int:
    """Delete every recovery code of ``user_id``."""
    return tx.execute("DELETE FROM prks.recovery_codes WHERE user_id = %s", (user_id,)).rowcount
