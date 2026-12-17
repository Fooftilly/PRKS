"""A database connection that libpq refused for TLS is a security event (ASVS 16.3.4).

libpq decides whether the server passed the TLS rules of the connection
(``sslmode``, roots, CRLs, SNI, protocol bounds, ALPN, host name rules); its
refusal reaches PRKS only as message text. A PRKS process never sets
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
from psycopg.rows import TupleRow

from backend.runtime import security_events

_REASON = "database_tls"

# A local file problem ("root certificate file ... does not exist") and a lost
# connection ("SSL error: unexpected eof", "SSL SYSCALL error") are no server TLS failure.
_TLS_REFUSED = re.compile(
    r"server does not support SSL, but SSL was required"
    r"|does not match host name"
    r"|could not get server's host name from server certificate"
    r"|ALPN"
    r"|SSL error: (?!unexpected eof)"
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


def record_tls_failure(exc: BaseException, *, actor: Optional[str] = None, library: Optional[str] = None) -> None:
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


def connect(conninfo: str, *, actor: Optional[str] = None, library: Optional[str] = None,
            **kwargs: Any) -> psycopg.Connection[TupleRow]:
    """``psycopg.connect``; a TLS refusal is recorded for ``actor`` and ``library``."""
    try:
        return psycopg.connect(conninfo, **kwargs)
    except psycopg.OperationalError as exc:
        record_tls_failure(exc, actor=actor, library=library)
        raise


class PooledConnection(psycopg.Connection[TupleRow]):
    """The pool's connection class: a TLS refusal of a new connection is recorded."""

    @classmethod
    def connect(cls, conninfo: str = "", **kwargs: Any) -> Self:  # type: ignore[override]
        try:
            return super().connect(conninfo, **kwargs)
        except psycopg.OperationalError as exc:
            record_tls_failure(exc)
            raise
