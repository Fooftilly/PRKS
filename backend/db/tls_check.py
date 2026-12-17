"""A failed database connection whose server fails the TLS check (ASVS 16.3.4).

libpq reports a refused server certificate as text that can be translated,
so a failed connection is checked again here with the same rules
``sslmode=verify-full`` applies: the server must accept TLS and present a
certificate the configured root verifies for the host name. A server that
fails it is a ``control.refused`` event with ``database_tls``.
"""

from __future__ import annotations

import os
import socket
import ssl
import struct
from typing import Any, Mapping, Optional, Self

import psycopg
from psycopg.conninfo import conninfo_attempts
from psycopg.rows import TupleRow

from backend.db.config import effective_parameters
from backend.runtime import security_events

_SSL_REQUEST = struct.pack("!ii", 8, 80877103)
_TIMEOUT_SECONDS = 5.0


def _context(params: Mapping[str, Any]) -> Optional[ssl.SSLContext]:
    root = str(params.get("sslrootcert") or os.path.expanduser("~/.postgresql/root.crt"))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        if root == "system":
            context.load_default_certs()
        else:
            context.load_verify_locations(cafile=root)
    except (OSError, ssl.SSLError):
        # A root that cannot be read is a configuration error, not a server that failed the check.
        return None
    crl = params.get("sslcrl")
    if crl:
        try:
            context.load_verify_locations(cafile=str(crl))
        except (OSError, ssl.SSLError):
            return None
        context.verify_flags |= ssl.VERIFY_CRL_CHECK_LEAF
    return context


def _fails_check(attempt: Mapping[str, Any], context: ssl.SSLContext) -> bool:
    host = str(attempt.get("host") or "")
    address = str(attempt.get("hostaddr") or host)
    if not host or host.startswith("/") or not address:
        return False
    port = int(attempt.get("port") or 5432)
    direct = attempt.get("sslnegotiation") == "direct"
    if direct:
        context.set_alpn_protocols(["postgresql"])
    try:
        with socket.create_connection((address, port), timeout=_TIMEOUT_SECONDS) as sock:
            if not direct:
                sock.sendall(_SSL_REQUEST)
                if sock.recv(1) != b"S":
                    return True
            with context.wrap_socket(sock, server_hostname=host):
                return False
    except ssl.SSLCertVerificationError:
        return True
    except (OSError, ValueError):
        return False


def server_fails_tls(conninfo: str) -> bool:
    """True when a server ``conninfo`` names refuses TLS or presents a certificate that fails verification."""
    try:
        params = effective_parameters(conninfo)
        if params.get("sslmode") != "verify-full":
            return False
        attempts = conninfo_attempts(params)
    except psycopg.Error:
        return False
    for attempt in attempts:
        context = _context(attempt)
        if context is not None and _fails_check(attempt, context):
            return True
    return False


def record_tls_failure(conninfo: str) -> None:
    """After a failed connection: a ``control.refused`` event when the server failed the TLS check. Never raises."""
    try:
        if server_fails_tls(conninfo):
            security_events.record(security_events.Event.CONTROL_REFUSED, security_events.Outcome.REFUSED,
                                   reason="database_tls")
    except Exception:
        pass


def connect(conninfo: str, **kwargs: Any) -> psycopg.Connection[TupleRow]:
    """``psycopg.connect``; a failure is checked for a TLS failure."""
    try:
        return psycopg.connect(conninfo, **kwargs)
    except psycopg.OperationalError:
        record_tls_failure(conninfo)
        raise


class PooledConnection(psycopg.Connection[TupleRow]):
    """The pool's connection class: a failed open is checked for a TLS failure."""

    @classmethod
    def connect(cls, conninfo: str = "", **kwargs: Any) -> Self:  # type: ignore[override]
        try:
            return super().connect(conninfo, **kwargs)
        except psycopg.OperationalError:
            record_tls_failure(conninfo)
            raise
