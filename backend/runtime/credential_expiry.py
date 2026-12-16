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
    return math.ceil(seconds / 86400) if seconds > 0 else 0


def role_notice(expiry: RoleExpiry) -> Notice:
    left = expiry.seconds_left
    if left is None or expiry.valid_until is None:
        return Notice(False, f"The password of database role {expiry.role} has no expiry (VALID UNTIL). "
                             f"Give it one when you rotate it: see {ROTATING}.")
    if left <= WARN_DAYS * 86400:
        return Notice(True, f"The password of database role {expiry.role} expires on {expiry.valid_until}, in "
                            f"{_days(left)} days. PRKS cannot sign in to the database after that. Rotate it "
                            f"with a new VALID UNTIL time: see {ROTATING}.")
    return Notice(False, f"The password of database role {expiry.role} expires on {expiry.valid_until}, "
                         f"in {_days(left)} days.")


def earliest_not_after(data: bytes) -> Optional[datetime]:
    """The earliest ``notAfter`` of the PEM certificates in ``data``; None when it holds none."""
    from cryptography import x509

    try:
        certificates = x509.load_pem_x509_certificates(data)
    except ValueError:
        return None
    return min(certificate.not_valid_after_utc for certificate in certificates)


def earliest_expiry(path: str) -> Optional[datetime]:
    """:func:`earliest_not_after` of a file; None when it cannot be read."""
    try:
        with open(path, "rb") as handle:
            return earliest_not_after(handle.read())
    except OSError:
        return None


def certificate_notice(setting: str, not_after: datetime, now: datetime) -> Optional[Notice]:
    left = (not_after - now).total_seconds()
    date = not_after.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if left <= 0:
        return Notice(True, f"A certificate in {setting} expired on {date}. Replace it: see {ROTATING}.")
    if left <= WARN_DAYS * 86400:
        return Notice(True, f"A certificate in {setting} expires on {date}, in {_days(left)} days. "
                            f"Replace it before then: see {ROTATING}.")
    return None


class ServedCertificate:
    """The expiry of the certificate chain this process's HTTPS listener loaded last.

    A listener reads its certificate once, and first-run setup hands off from
    one listener to the next, so only the listener knows which chain is served.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._not_after: Optional[datetime] = None

    def loaded(self, chain: bytes, now: Optional[datetime] = None) -> None:
        """Record a chain a listener now serves, and warn at once when it expires soon."""
        not_after = earliest_not_after(chain)
        with self._lock:
            self._not_after = not_after
        if not_after is not None:
            notice = certificate_notice(SERVED_SETTING, not_after, now or datetime.now(timezone.utc))
            if notice is not None:
                LOGGER.warning("credential_expiry %s", notice.text)

    def expiries(self) -> list[tuple[str, datetime]]:
        with self._lock:
            return [] if self._not_after is None else [(SERVED_SETTING, self._not_after)]


SERVED_SETTING = "PRKS_TLS_CERT_FILE"
SERVED_CERTIFICATE = ServedCertificate()


@dataclass(frozen=True)
class Certificates:
    """The certificates a process uses, by setting.

    ``served`` is the chain the HTTPS listener loaded (:class:`ServedCertificate`).
    ``files`` are read again at each check: a clamd scan loads its CA file for
    each connection.
    """

    served: Optional[ServedCertificate] = None
    files: tuple[tuple[str, str], ...] = ()

    def notices(self, now: datetime) -> list[Notice]:
        expiries = self.served.expiries() if self.served is not None else []
        for setting, path in self.files:
            not_after = earliest_expiry(path)
            if not_after is not None:
                expiries.append((setting, not_after))
        notices = []
        for setting, not_after in expiries:
            notice = certificate_notice(setting, not_after, now)
            if notice is not None:
                notices.append(notice)
        return notices


def process_certificates(environ: Mapping[str, str], *, serves_https: bool) -> Certificates:
    """The certificates of this process; the start already checked that each loads."""
    clamd_ca = (environ.get("PRKS_CLAMD_CA_FILE") or "").strip()
    return Certificates(SERVED_CERTIFICATE if serves_https else None,
                        (("PRKS_CLAMD_CA_FILE", clamd_ca),) if clamd_ca else ())


def start_notices(role: Optional[RoleExpiry], certificates: Certificates,
                  now: Optional[datetime] = None) -> list[Notice]:
    notices = [role_notice(role)] if role is not None else []
    return notices + certificates.notices(now or datetime.now(timezone.utc))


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
        certificates: Certificates,
        *,
        every: timedelta = CHECK_EVERY,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._read_role = read_role
        self._certificates = certificates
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
        notices += self._certificates.notices(self._clock())
        for notice in notices:
            LOGGER.warning("credential_expiry %s", notice.text)
        return notices

    def _loop(self) -> None:
        while not self._stopping.wait(self._every):
            self.check()
