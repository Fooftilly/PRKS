"""A failed database connection whose server fails the TLS check (ASVS 16.3.4).

libpq reports a refused server certificate as text that can be translated,
so a failed connection is checked again here with the same rules
``sslmode=verify-full`` applies: the server must accept TLS and present a
certificate the configured root verifies for the host name. A server that
fails it is a ``control.refused`` event with ``database_tls``.
"""

from __future__ import annotations

import logging
import os
import socket
import ssl
import struct
import time
from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Mapping, Optional, Self

import psycopg
from psycopg.conninfo import conninfo_attempts
from psycopg.rows import TupleRow

from backend.db.config import effective_parameters
from backend.runtime import security_events

LOGGER = logging.getLogger(__name__)

_SSL_REQUEST = struct.pack("!ii", 8, 80877103)
# Whole check, over every host of the connection string.
CHECK_SECONDS = 5.0
_REASON = "database_tls"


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
    crl_dir = params.get("sslcrldir")
    if not crl and not crl_dir:
        default = os.path.expanduser("~/.postgresql/root.crl")
        crl = default if os.path.exists(default) else None
    if crl or crl_dir:
        try:
            context.load_verify_locations(cafile=str(crl) if crl else None,
                                          capath=str(crl_dir) if crl_dir else None)
        except (OSError, ssl.SSLError):
            return None
        context.verify_flags |= ssl.VERIFY_CRL_CHECK_CHAIN
    return context


def _fails_check(attempt: Mapping[str, Any], context: ssl.SSLContext, deadline: float) -> bool:
    host = str(attempt.get("host") or "")
    address = str(attempt.get("hostaddr") or host)
    if not host or host.startswith("/") or not address:
        return False
    port = int(attempt.get("port") or 5432)
    direct = attempt.get("sslnegotiation") == "direct"
    if direct:
        context.set_alpn_protocols(["postgresql"])
    left = deadline - time.monotonic()
    if left <= 0:
        return False
    try:
        with socket.create_connection((address, port), timeout=left) as sock:
            if not direct:
                sock.sendall(_SSL_REQUEST)
                reply = sock.recv(1)
                if reply == b"N":
                    return True
                if reply != b"S":
                    return False
            with context.wrap_socket(sock, server_hostname=host):
                return False
    except (ssl.SSLEOFError, ssl.SSLZeroReturnError):
        # A peer that hangs up mid-handshake says nothing about its TLS.
        return False
    except ssl.SSLError:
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
    deadline = time.monotonic() + CHECK_SECONDS
    for attempt in attempts:
        context = _context(attempt)
        if context is not None and _fails_check(attempt, context, deadline):
            return True
    return False


_RECORDED_IN_WAIT: ContextVar[Optional[set[str]]] = ContextVar("prks_tls_failures_in_wait", default=None)


@contextmanager
def tls_failures_once(recorded: set[str]) -> Generator[None, None, None]:
    """Record a TLS failure once while ``recorded`` is the same set: a start wait polls the same server."""
    token = _RECORDED_IN_WAIT.set(recorded)
    try:
        yield
    finally:
        _RECORDED_IN_WAIT.reset(token)


def record_tls_failure(conninfo: str, *, actor: Optional[str] = None, library: Optional[str] = None) -> None:
    """After a failed connection: a ``control.refused`` event when the server failed the TLS check. Never raises."""
    recorded = _RECORDED_IN_WAIT.get()
    if recorded is not None and _REASON in recorded:
        return
    try:
        if not server_fails_tls(conninfo):
            return
        if recorded is not None:
            recorded.add(_REASON)
        security_events.record(security_events.Event.CONTROL_REFUSED, security_events.Outcome.REFUSED,
                               reason=_REASON, actor=actor, library=library)
    except Exception as exc:
        # The connection error stays the caller's outcome; only the event is lost.
        LOGGER.warning("database_tls_check_failed error=%s", type(exc).__name__)


def connect(conninfo: str, *, actor: Optional[str] = None, library: Optional[str] = None,
            **kwargs: Any) -> psycopg.Connection[TupleRow]:
    """``psycopg.connect``; a failure is checked for a TLS failure, recorded for ``actor`` and ``library``."""
    try:
        return psycopg.connect(conninfo, **kwargs)
    except psycopg.OperationalError:
        record_tls_failure(conninfo, actor=actor, library=library)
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
