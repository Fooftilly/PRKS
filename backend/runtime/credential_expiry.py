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

import base64
import logging
import math
import ssl
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional, TextIO

from backend.db.role_expiry import RoleExpiry
from backend.runtime.log_safety import safe_error_type
from backend.runtime.socket_deadline import client_tls_context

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


# Role names an operator chose may identify a person; the Compose roles are fixed.
_COMPOSE_ROLES = frozenset(("prks", "prks_owner"))


def _role_label(expiry: RoleExpiry) -> str:
    if expiry.role in _COMPOSE_ROLES:
        return f"database role {expiry.role}"
    if expiry.signed_in:
        return "the database role PRKS signs in as"
    return "the login role that owns the PRKS database"


def role_notice(expiry: RoleExpiry) -> Notice:
    left = expiry.seconds_left
    label = _role_label(expiry)
    if left is None or expiry.valid_until is None:
        return Notice(False, f"The password of {label} has no expiry (VALID UNTIL). "
                             f"Give it one when you rotate it: see {ROTATING}.")
    if left <= 0:
        return Notice(True, f"The password of {label} expired on {expiry.valid_until}. PostgreSQL refuses "
                            f"every sign-in with it. Renew it now with a new VALID UNTIL time: see {ROTATING}.")
    if left <= WARN_DAYS * 86400:
        return Notice(True, f"The password of {label} expires on {expiry.valid_until}, in "
                            f"{_days(left)} days. PRKS cannot sign in with it after that. Rotate it "
                            f"with a new VALID UNTIL time: see {ROTATING}.")
    return Notice(False, f"The password of {label} expires on {expiry.valid_until}, "
                         f"in {_days(left)} days.")


# The PEM names OpenSSL takes certificates from in a CA file. A TRUSTED
# CERTIFICATE block is the certificate's DER followed by OpenSSL's trust settings.
_CERTIFICATE_NAMES = (b"CERTIFICATE", b"X509 CERTIFICATE", b"TRUSTED CERTIFICATE")
# A server chain file: the leaf may carry trust settings, the certificates
# after it may not, so OpenSSL skips a TRUSTED CERTIFICATE there.
_CHAIN_NAMES = (b"CERTIFICATE", b"X509 CERTIFICATE")


class _Unknown:
    """A CA file whose certificates this module cannot match one for one with the TLS loader's."""


UNKNOWN_EXPIRY = _Unknown()


def _first_der(der: bytes) -> bytes:
    if len(der) < 2 or der[0] != 0x30:
        raise ValueError("not a DER sequence")
    if der[1] < 0x80:
        return der[:2 + der[1]]
    size = der[1] & 0x7F
    return der[:2 + size + int.from_bytes(der[2:2 + size], "big")]


def _pem_certificates(data: bytes, *, chain: bool = False) -> list[bytes]:
    """The DER of each certificate block, by OpenSSL's PEM line rules.

    ``chain``: the blocks OpenSSL loads from a server certificate chain file.

    OpenSSL drops trailing whitespace from every line, and a UTF-8 BOM from
    the first line it reads for each block. It takes a delimiter only at the
    start of a line, and skips whitespace inside the base64 payload.
    """
    found: list[bytes] = []
    name: Optional[bytes] = None
    payload: list[bytes] = []
    first = True
    for raw in data.split(b"\n"):
        line = raw.rstrip(bytes(range(33)))
        if first and line.startswith(b"\xef\xbb\xbf"):
            line = line[3:]
        first = False
        if name is None:
            if line.startswith(b"-----BEGIN ") and line.endswith(b"-----") and len(line) > 16:
                name, payload = line[11:-5], []
        elif line.startswith(b"-----END "):
            if line != b"-----END " + name + b"-----":
                raise ValueError("unmatched PEM end line")
            if name in (_CHAIN_NAMES if chain and found else _CERTIFICATE_NAMES):
                found.append(_first_der(base64.b64decode(b"".join(payload).translate(None, bytes(range(33))),
                                                         validate=True)))
            name, first = None, True
        else:
            payload.append(line)
    return found


def chain_expiry(chain: bytes) -> datetime | _Unknown:
    """The earliest ``notAfter`` of the certificate blocks in a served chain.

    The listener loaded ``chain``, so a chain read here with no certificate
    gives :data:`UNKNOWN_EXPIRY`.
    """
    from cryptography import x509

    try:
        certificates = [x509.load_der_x509_certificate(der) for der in _pem_certificates(chain, chain=True)]
    except ValueError:
        return UNKNOWN_EXPIRY
    return min((c.not_valid_after_utc for c in certificates), default=UNKNOWN_EXPIRY)


def ca_file_expiry(path: str) -> datetime | _Unknown | None:
    """The earliest ``notAfter`` of the certificates the clamd TLS client loads from ``path``.

    None when the file cannot be read or the loader takes no certificate from
    it. :data:`UNKNOWN_EXPIRY` when the blocks read here are not the
    certificates the loader holds. A trust anchor need not be a CA
    certificate, so ``SSLContext.get_ca_certs`` cannot list them all.
    """
    from cryptography import x509

    try:
        with open(path, "rb") as handle:
            data = handle.read()
        loaded = client_tls_context(path).cert_store_stats()["x509"]
    except (OSError, ssl.SSLError):
        return None
    if not loaded:
        return None
    try:
        certificates = {der: x509.load_der_x509_certificate(der) for der in _pem_certificates(data)}
    except ValueError:
        return UNKNOWN_EXPIRY
    if len(certificates) != loaded:
        return UNKNOWN_EXPIRY
    return min(c.not_valid_after_utc for c in certificates.values())


def certificate_notice(setting: str, not_after: datetime | _Unknown, now: datetime) -> Optional[Notice]:
    if isinstance(not_after, _Unknown):
        return Notice(True, f"PRKS cannot tell when each certificate in {setting} expires. Write each "
                            f"certificate as a plain PEM block: see {ROTATING}.")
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
        self._not_after: datetime | _Unknown | None = None

    def loaded(self, chain: bytes, now: Optional[datetime] = None) -> None:
        """Record a chain a listener now serves, and warn at once when it expires soon."""
        not_after = chain_expiry(chain)
        with self._lock:
            self._not_after = not_after
        notice = certificate_notice(SERVED_SETTING, not_after, now or datetime.now(timezone.utc))
        if notice is not None:
            LOGGER.warning("credential_expiry %s", notice.text)

    def expiries(self) -> list[tuple[str, datetime | _Unknown]]:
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
        notices = []
        for setting, path in self.files:
            not_after = ca_file_expiry(path)
            if not_after is not None:
                expiries.append((setting, not_after))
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


def start_notices(roles: Sequence[RoleExpiry], certificates: Certificates,
                  now: Optional[datetime] = None) -> list[Notice]:
    return [role_notice(role) for role in roles] + certificates.notices(now or datetime.now(timezone.utc))


def print_notices(notices: Sequence[Notice], prefix: str, stream: TextIO) -> None:
    for notice in notices:
        print(f"{prefix}{'warning: ' if notice.warning else ''}{notice.text}", file=stream)


class CredentialWatch:
    """Once a day, log a warning for each credential within :data:`WARN_DAYS` of its expiry.

    ``read_roles`` reads the expiries of this process's database role and of
    the database owner (:func:`backend.db.role_expiry.read_role_expiries`);
    it may raise, and the next check tries again.
    """

    def __init__(
        self,
        read_roles: Callable[[], Sequence[RoleExpiry]],
        certificates: Certificates,
        *,
        every: timedelta = CHECK_EVERY,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._read_roles = read_roles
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

    def report(self) -> list[Notice]:
        """The start report: every notice, the roles' expiries included when they are far off."""
        try:
            roles: Sequence[RoleExpiry] = self._read_roles()
        except Exception as exc:  # noqa: BLE001 - the start goes on, and the daily check reads again
            LOGGER.warning("credential_check_failed step=role error=%s", safe_error_type(exc))
            roles = ()
        notices = start_notices(roles, self._certificates, self._clock())
        for notice in notices:
            (LOGGER.warning if notice.warning else LOGGER.info)("credential_expiry %s", notice.text)
        return notices

    def check(self) -> list[Notice]:
        notices = []
        try:
            roles = self._read_roles()
        except Exception as exc:  # noqa: BLE001 - a failed read must not stop the watch
            LOGGER.warning("credential_check_failed step=role error=%s", safe_error_type(exc))
        else:
            notices += [notice for notice in map(role_notice, roles) if notice.warning]
        notices += self._certificates.notices(self._clock())
        for notice in notices:
            LOGGER.warning("credential_expiry %s", notice.text)
        return notices

    def _loop(self) -> None:
        while not self._stopping.wait(self._every):
            self.check()
