"""Security notices to an account's holder (ASVS 6.3.5, 6.3.7; ``docs/login-security.md``).

PRKS sends no mail, so the notices stay in the database: the sign-in answer
shows them, and Settings lists them until the holder dismisses them. Each
kind is one counted row per account. A write runs in the transaction of
the change it reports, after every lock that transaction waits for, so the
notice lock is never held while another lock is waited for. Its foreign key check takes a key
share lock on the user row: a transaction that holds other identity row
locks takes that user lock first, as the sign-in path holds the user row
before it deletes waiting sign-ins.

Notice row locks: a transaction that writes more than one kind for an
account holds the user row for update first. A dismissal or a prune takes
the user row for key share before any notice row, so it waits for that
writer. A statement that writes or deletes more than one notice row takes
them in (user_id, kind) order.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import Enum
from typing import Optional, Sequence

from backend.db.database import Transaction
from backend.domain.identity import login_limiter


class Notice(Enum):
    SIGN_IN_FAILED = "sign_in_failed"  # a sign-in refused at the password step
    SECOND_STEP_MISSED = "second_step_missed"  # the right password, then no passkey or recovery code
    NEW_DEVICE = "new_device"  # a sign-in from a browser without a known login device
    PASSWORD_CHANGED = "password_changed"
    PASSWORD_RESET = "password_reset"  # a one-time code set the password
    PASSKEY_ADDED = "passkey_added"
    PASSKEY_REMOVED = "passkey_removed"
    PASSKEYS_RESET = "passkeys_reset"  # the operator removed every passkey and recovery code
    RECOVERY_CODES_REPLACED = "recovery_codes_replaced"


# The highest version: the sequence stops here, so a browser reads every version as an exact number.
MAX_VERSION = 2 ** 53 - 1

# An unread notice older than this is deleted by the sessions.prune job.
NOTICE_LIFETIME = timedelta(days=90)


@dataclass(frozen=True)
class AccountNotice:
    """One kind of notice; ``version`` changes on every repeat, and a dismissal names it."""

    kind: Notice
    count: int
    first_at: datetime
    last_at: datetime
    version: int


Notices = tuple[AccountNotice, ...]


# Every write of a notice ends with this: a repeat counts up, widens the event times and takes a new seq. A row
# past its lifetime is gone for the reader, so a new event starts it again, whether or not the prune ran.
_EXPIRED = "prks.account_notices.last_at <= now() - interval '90 days'"  # NOTICE_LIFETIME
UPSERT_SQL = (
    " ON CONFLICT (user_id, kind) DO UPDATE SET"
    " count = CASE WHEN " + _EXPIRED + " THEN EXCLUDED.count ELSE prks.account_notices.count + EXCLUDED.count END,"
    " first_at = CASE WHEN " + _EXPIRED + " THEN EXCLUDED.first_at"
    " ELSE LEAST(prks.account_notices.first_at, EXCLUDED.first_at) END,"
    " last_at = CASE WHEN " + _EXPIRED + " THEN EXCLUDED.last_at"
    " ELSE GREATEST(prks.account_notices.last_at, EXCLUDED.last_at) END,"
    " seq = EXCLUDED.seq"
)

# Counts the waiting sign-ins of a ``missed`` CTE (``user_id``, ``expires_at``), per account, at their expiry
# times: the cleanup can find them long after.
MISSED_SECOND_STEPS_SQL = (
    "INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
    " SELECT user_id, '" + Notice.SECOND_STEP_MISSED.value + "', count(*), min(expires_at), max(expires_at),"
    " nextval('prks.account_notice_seq') FROM missed GROUP BY user_id ORDER BY user_id" + UPSERT_SQL
)


def add(tx: Transaction, user_id: str, kind: Notice, at: Optional[datetime] = None) -> None:
    """Count one event of ``kind``, at ``at`` or now."""
    tx.execute(
        "INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
        " SELECT %s, %s, 1, t.at, t.at, nextval('prks.account_notice_seq')"
        " FROM (SELECT coalesce(%s::timestamptz, statement_timestamp()) AS at) t" + UPSERT_SQL,
        (user_id, kind.value, at),
    )


def add_failed_sign_in(tx: Transaction, login_key: str) -> None:
    """Count a sign-in refused at the password step for the enabled account ``login_key`` names.

    One statement for every login name, so the answer to a missing account
    costs the same round trip as the answer to an existing one.
    """
    tx.execute(
        "INSERT INTO prks.account_notices (user_id, kind, count, first_at, last_at, seq)"
        " SELECT id, %s, 1, statement_timestamp(), statement_timestamp(), nextval('prks.account_notice_seq')"
        " FROM prks.users WHERE login_key = %s AND disabled_at IS NULL" + UPSERT_SQL,
        (Notice.SIGN_IN_FAILED.value, login_key),
    )


def read(tx: Transaction, user_id: str) -> Notices:
    """The account's notices, newest first; one past :data:`NOTICE_LIFETIME` is gone before the prune runs."""
    rows = tx.execute(
        "SELECT kind, count, first_at, last_at, seq FROM prks.account_notices"
        " WHERE user_id = %s AND last_at > now() - %s ORDER BY last_at DESC, kind",
        (user_id, NOTICE_LIFETIME),
    ).fetchall()
    return tuple(
        AccountNotice(Notice(row["kind"]), int(row["count"]), row["first_at"], row["last_at"], int(row["seq"]))
        for row in rows
    )


def dismiss(tx: Transaction, user_id: str, versions: Sequence[int]) -> int:
    """Delete the notices still at one of ``versions``; a repeat since the read has a new version and stays.

    Sequence values are not given out in commit order, so no "at or before"
    bound is safe: a notice can commit with a lower value after the read.
    """
    tx.execute("SELECT 1 FROM prks.users WHERE id = %s FOR KEY SHARE", (user_id,))
    # A row given a new version while this waited for its lock fails the recheck and stays.
    return tx.execute(
        "WITH locked AS (SELECT kind FROM prks.account_notices WHERE user_id = %(user)s AND seq = ANY(%(versions)s)"
        " ORDER BY kind FOR UPDATE)"
        " DELETE FROM prks.account_notices n USING locked l"
        " WHERE n.user_id = %(user)s AND n.kind = l.kind AND n.seq = ANY(%(versions)s)",
        {"user": user_id, "versions": list(versions)},
    ).rowcount


def prune_notices(tx: Transaction, batch: int) -> tuple[int, int]:
    """Delete up to ``batch`` notices past :data:`NOTICE_LIFETIME` (the ``sessions.prune`` job).

    The outer predicate is checked again, so a notice written since the read stays.
    """
    return login_limiter.prune_counts(
        tx,
        "WITH candidates AS (SELECT n.user_id, n.kind FROM prks.account_notices n JOIN prks.users u ON u.id = n.user_id"
        " WHERE n.last_at <= now() - %(lifetime)s ORDER BY n.last_at LIMIT %(batch)s FOR KEY SHARE OF u),"
        " locked AS (SELECT n.user_id, n.kind FROM prks.account_notices n JOIN candidates c"
        " ON n.user_id = c.user_id AND n.kind = c.kind WHERE n.last_at <= now() - %(lifetime)s"
        " ORDER BY n.user_id, n.kind FOR UPDATE OF n),"
        " gone AS (DELETE FROM prks.account_notices n USING locked l"
        " WHERE n.user_id = l.user_id AND n.kind = l.kind AND n.last_at <= now() - %(lifetime)s RETURNING 1)"
        " SELECT (SELECT count(*) FROM candidates) AS candidates, (SELECT count(*) FROM gone) AS deleted",
        {"lifetime": NOTICE_LIFETIME, "batch": batch},
    )
