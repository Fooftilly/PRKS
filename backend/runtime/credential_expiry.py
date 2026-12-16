"""Advance warnings for the credentials that expire by themselves (#1789).

Each start reports when the password of its database role expires
(``VALID UNTIL``), and warns when it, the HTTPS certificate
(``PRKS_TLS_CERT_FILE``) or the clamd CA file (``PRKS_CLAMD_CA_FILE``)
expires within :data:`WARN_DAYS`. A process that runs for months checks
again once a day (:class:`CredentialWatch`), because an expired role cannot
open new connections and an expired certificate stops every HTTPS client.

Notices name the role or the setting, never a path.
"""

from __future__ import annotations

import logging
import math
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional, TextIO

from backend.db.role_expiry import RoleExpiry

LOGGER = logging.getLogger("prks.credentials")

WARN_DAYS = 30
CHECK_EVERY = timedelta(days=1)
ROTATING = '"Rotating secrets" in the configuration guide'


@dataclass(frozen=True)
class Notice:
    warning: bool
    text: str


def _days(seconds: float) -> int:
    return max(0, math.ceil(seconds / 86400))


def role_notice(expiry: RoleExpiry) -> Notice:
    left = expiry.seconds_left
    if left is None or expiry.valid_until is None:
        return Notice(False, f"The password of database role {expiry.role} has no expiry (VALID UNTIL). "
                             f"Give it one when you rotate it: see {ROTATING}.")
    date = expiry.valid_until.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if left <= WARN_DAYS * 86400:
        return Notice(True, f"The password of database role {expiry.role} expires on {date}, in "
                            f"{_days(left)} days. PRKS cannot sign in to the database after that. Rotate it "
                            f"with a new VALID UNTIL time: see {ROTATING}.")
    return Notice(False, f"The password of database role {expiry.role} expires on {date}, in {_days(left)} days.")


def earliest_expiry(path: str) -> Optional[datetime]:
    """The earliest ``notAfter`` of the PEM certificates in ``path``; None when it has none or cannot be read."""
    from cryptography import x509

    try:
        with open(path, "rb") as handle:
            data = handle.read()
        certificates = x509.load_pem_x509_certificates(data)
    except (OSError, ValueError):
        return None
    return min(certificate.not_valid_after_utc for certificate in certificates)


def certificate_notice(setting: str, not_after: datetime, now: datetime) -> Optional[Notice]:
    left = (not_after - now).total_seconds()
    date = not_after.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if left <= 0:
        return Notice(True, f"A certificate in {setting} expired on {date}. Replace it: see {ROTATING}.")
    if left <= WARN_DAYS * 86400:
        return Notice(True, f"A certificate in {setting} expires on {date}, in {_days(left)} days. "
                            f"Replace it before then: see {ROTATING}.")
    return None


def certificate_settings(environ: Mapping[str, str]) -> list[tuple[str, str]]:
    """The certificate files this process uses, by setting; the start already checked each loads."""
    files = []
    for setting in ("PRKS_TLS_CERT_FILE", "PRKS_CLAMD_CA_FILE"):
        path = (environ.get(setting) or "").strip()
        if path:
            files.append((setting, path))
    return files


def certificate_notices(files: Sequence[tuple[str, str]], now: datetime) -> list[Notice]:
    notices = []
    for setting, path in files:
        not_after = earliest_expiry(path)
        if not_after is None:
            continue
        notice = certificate_notice(setting, not_after, now)
        if notice is not None:
            notices.append(notice)
    return notices


def start_notices(role: Optional[RoleExpiry], environ: Mapping[str, str],
                  now: Optional[datetime] = None) -> list[Notice]:
    notices = [role_notice(role)] if role is not None else []
    return notices + certificate_notices(certificate_settings(environ), now or datetime.now(timezone.utc))


def print_notices(notices: Sequence[Notice], prefix: str, stream: TextIO) -> None:
    for notice in notices:
        print(f"{prefix}{'warning: ' if notice.warning else ''}{notice.text}", file=stream)


class CredentialWatch:
    """Once a day, log a warning for each credential within :data:`WARN_DAYS` of its expiry.

    ``read_role`` reads the expiry of this process's database role; it may
    raise, and the next check tries again.
    """

    def __init__(
        self,
        read_role: Callable[[], RoleExpiry],
        files: Sequence[tuple[str, str]],
        *,
        every: timedelta = CHECK_EVERY,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._read_role = read_role
        self._files = tuple(files)
        self._every = every.total_seconds()
        self._clock = clock
        self._stopping = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="prks-credential-watch", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stopping.set()
        if self._thread.is_alive():
            self._thread.join(5)

    def check(self) -> list[Notice]:
        notices = []
        try:
            role = role_notice(self._read_role())
        except Exception as exc:  # noqa: BLE001 - a failed read must not stop the watch
            LOGGER.warning("credential_check_failed step=role error=%s", type(exc).__name__)
        else:
            if role.warning:
                notices.append(role)
        notices += certificate_notices(self._files, self._clock())
        for notice in notices:
            LOGGER.warning("credential_expiry %s", notice.text)
        return notices

    def _loop(self) -> None:
        while not self._stopping.wait(self._every):
            self.check()
