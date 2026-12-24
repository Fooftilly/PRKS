"""A database connection that libpq refused for TLS is a security event (ASVS 16.3.4).

libpq decides whether the server passed the TLS rules of the connection
(``sslmode``, ``sslcertmode``, roots, CRLs, SNI, protocol bounds, ALPN, host
name rules); its refusal reaches PRKS only as message text. A PRKS process never sets
``LC_MESSAGES``, so libpq writes the untranslated text matched here.
``tests/test_database_tls_check.py`` pins that text against the bundled libpq.
"""

from __future__ import annotations

import re
from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Optional, Self

import psycopg
from psycopg import pq
from psycopg._encodings import conninfo_encoding
from psycopg.abc import PQGenConn
from psycopg.connection import _WAIT_INTERVAL
from psycopg.errors import finish_pgconn
from psycopg.pq.abc import PGconn
from psycopg.waiting import Wait, wait_conn
from psycopg.rows import TupleRow

from backend.runtime import security_events

_REASON = "database_tls"

# libpq writes "connection to server ... failed: <reason>" (psycopg adds "connection failed: ").
# Only the reason is matched, so a server message, a database name or a file path never matches.
# A local file problem and a lost connection ("SSL error: unexpected eof", "SSL SYSCALL error")
# are no server TLS failure.
_TLS_REFUSED = re.compile(
    r'^(?:connection failed: )?connection to server (?:at "[^"\n]*"(?: \([^)\n]*\))?, port \d+|on socket "[^"\n]*") failed: (?:'
    r"server does not support SSL, but SSL was required"
    r'|server certificate for "'
    r"|could not get server's host name from server certificate"
    r"|SSL certificate's (?:name|address) "
    r"|certificate contains IP address with invalid length"
    r"|server did not request an SSL certificate"
    r"|server accepted connection without a valid SSL certificate"
    r"|SSL connection was established with unexpected ALPN protocol"
    r"|direct SSL connection was established without ALPN protocol negotiation extension"
    r"|SSL error: (?!unexpected eof))",
    re.MULTILINE,
)


def tls_refused(exc: BaseException) -> bool:
    """True when libpq refused the connection because the server failed its TLS rules."""
    return isinstance(exc, psycopg.OperationalError) and _TLS_REFUSED.search(str(exc)) is not None


_RECORDED_IN_WAIT: ContextVar[Optional[set[str]]] = ContextVar("prks_tls_failures_in_wait", default=None)


@contextmanager
def tls_failures_once(recorded: set[str]) -> Generator[None, None, None]:
    """Record a TLS failure once while ``recorded`` is the same set: a start wait polls the same server."""
    token = _RECORDED_IN_WAIT.set(recorded)
    try:
        yield
    finally:
        _RECORDED_IN_WAIT.reset(token)


def _record_tls_failure(exc: BaseException, *, actor: Optional[str] = None, library: Optional[str] = None) -> None:
    """A ``control.refused`` event when ``exc`` is a libpq TLS refusal."""
    if not tls_refused(exc):
        return
    recorded = _RECORDED_IN_WAIT.get()
    if recorded is not None:
        if _REASON in recorded:
            return
        recorded.add(_REASON)
    security_events.record(security_events.Event.CONTROL_REFUSED, security_events.Outcome.REFUSED,
                           reason=_REASON, actor=actor, library=library)


_ATTRIBUTION: ContextVar[tuple[Optional[str], Optional[str]]] = ContextVar("prks_tls_attribution",
                                                                       default=(None, None))


def _record_attributed(exc: BaseException) -> None:
    actor, library = _ATTRIBUTION.get()
    _record_tls_failure(exc, actor=actor, library=library)


def _polled_connect(conninfo: str) -> PQGenConn[PGconn]:
    """psycopg's connect generator, reading libpq's message after each poll.

    With ``sslmode=prefer`` libpq can retry an address without
    TLS after a refused handshake; it keeps the refusal in the message only
    until that retry connects.
    """
    conn = pq.PGconn.connect_start(conninfo.encode())
    if conn.status == pq.ConnStatus.BAD:
        raise psycopg.OperationalError(
            f"connection is bad: {conn.get_error_message(conninfo_encoding(conninfo))}",
            pgconn=finish_pgconn(conn))
    # libpq requires a writable socket before the first poll.
    status: int = pq.PollingStatus.WRITING
    try:
        while status != pq.PollingStatus.OK:
            if status in (pq.PollingStatus.READING, pq.PollingStatus.WRITING):
                if conn.error_message:
                    _record_attributed(psycopg.OperationalError(conn.get_error_message(conninfo_encoding(conninfo))))
                wait = Wait.R if status == pq.PollingStatus.READING else Wait.W
                while not (yield conn.socket, wait):
                    pass
            elif status == pq.PollingStatus.FAILED:
                raise psycopg.OperationalError(
                    f"connection failed: {conn.get_error_message(conninfo_encoding(conninfo))}",
                    pgconn=finish_pgconn(conn))
            else:
                raise psycopg.InternalError(f"unexpected poll status: {status}", pgconn=finish_pgconn(conn))
            status = conn.connect_poll()
    except GeneratorExit:
        # A timeout or an interrupt abandons the attempt; close its socket now.
        conn.finish()
        raise
    conn.nonblocking = 1
    return conn


class CheckedConnection(psycopg.Connection[TupleRow]):
    """A connection whose TLS refusal is recorded once per ``connect``, for each address libpq tries.

    psycopg drops the error of an address when a later address connects, so the refusal is caught
    where each attempt fails. ``tests/test_database_tls_check.py`` pins these psycopg internals.
    """

    @classmethod
    def _connect_attempt(cls, conninfo: str, *, timeout: float) -> Self:
        try:
            pgconn = wait_conn(_polled_connect(conninfo), interval=_WAIT_INTERVAL, timeout=timeout)
        except psycopg.OperationalError as exc:
            _record_attributed(exc)
            raise
        return cls(pgconn)  # type: ignore[arg-type]

    @classmethod
    def connect(cls, conninfo: str = "", **kwargs: Any) -> Self:  # type: ignore[override]
        token = _RECORDED_IN_WAIT.set(set()) if _RECORDED_IN_WAIT.get() is None else None
        try:
            return super().connect(conninfo, **kwargs)
        finally:
            if token is not None:
                _RECORDED_IN_WAIT.reset(token)


def connect(conninfo: str, *, actor: Optional[str] = None, library: Optional[str] = None,
            **kwargs: Any) -> CheckedConnection:
    """``psycopg.connect``; a TLS refusal is recorded for ``actor`` and ``library``."""
    token = _ATTRIBUTION.set((actor, library))
    try:
        return CheckedConnection.connect(conninfo, **kwargs)
    finally:
        _ATTRIBUTION.reset(token)
