"""Connection pool and transaction helpers (``docs/postgresql-architecture.md`` §4.3, §5.2, §7.1).

``Database`` owns one bounded ``psycopg_pool.ConnectionPool`` per process and
offers the two ways domain code touches PostgreSQL:

- :meth:`Database.command` runs a function in **one** transaction at READ
  COMMITTED (the default) or SERIALIZABLE. A SERIALIZABLE command that fails
  with ``40001``/``40P01`` is rolled back and run again from the start, a
  bounded number of times. That is safe because a command has no side
  effects outside its transaction (§5.2): the function must not do file,
  network or other external work, and it must expect to be called more than
  once.
- :meth:`Database.query` runs a function in one ``REPEATABLE READ READ ONLY``
  snapshot, so a projection built from several statements never mixes pre-
  and post-write state.

Both commit when the function returns, roll back when it raises, and turn
psycopg errors into the PRKS errors of :mod:`backend.db.errors`. Pool
exhaustion is a typed 503 (:class:`PoolExhaustedError`), never a hang.

Pooled connections run in autocommit mode, so a connection is only ever in a
transaction inside one of these helpers, and the helpers open that
transaction explicitly with its isolation level.
"""

from __future__ import annotations

import time
import weakref
from random import SystemRandom
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from enum import Enum
from typing import Any, TypeVar

import psycopg
from psycopg import sql
from psycopg.abc import Params, QueryNoTemplate
from psycopg.rows import DictRow, dict_row
from psycopg_pool import ConnectionPool, PoolTimeout

from backend.db import tls_check
from backend.db.config import DatabaseConfig
from backend.db.errors import (
    ConstraintRegistry,
    DatabaseLoginRefusedError,
    DatabaseUnavailableError,
    is_retryable,
    map_database_error,
)
from backend.db.role_expiry import login_refusal
from backend.runtime.performance import clock_ns, record_db_call

T = TypeVar("T")

# Retries after the first attempt for a SERIALIZABLE command (§7.1: "retried
# up to 3 times on 40001/40P01").
DEFAULT_SERIALIZABLE_RETRIES = 3

# Backoff before retry n (1-based) is uniform in [0, base * 2**(n-1)].
_RETRY_BACKOFF_BASE_SECONDS = 0.02
_JITTER = SystemRandom()


class Isolation(Enum):
    READ_COMMITTED = "READ COMMITTED"
    REPEATABLE_READ = "REPEATABLE READ"
    SERIALIZABLE = "SERIALIZABLE"


_COMMAND_ISOLATIONS = (Isolation.READ_COMMITTED, Isolation.SERIALIZABLE)


class TransactionClosed(RuntimeError):
    """A transaction handle (or a cursor it returned) was used after its transaction ended."""


class Transaction:
    """The handle a command or query function receives.

    ``execute`` returns a cursor whose rows are dicts. ``attempt`` is 1 on the
    first run of a command and grows on each serialization retry.

    The handle is valid only while its function runs. When the function
    returns or raises, the handle and every cursor it returned are closed, so
    one kept past that point cannot run SQL on the pooled connection outside
    the transaction (and the checks) it was issued for: a retained handle
    raises :class:`TransactionClosed`, a retained cursor psycopg's own
    "cursor is closed" error. Fetch what you need inside the function.
    """

    def __init__(
        self,
        connection: psycopg.Connection[Any],
        *,
        isolation: Isolation,
        read_only: bool,
        attempt: int,
    ) -> None:
        self._connection = connection
        self.isolation = isolation
        self.read_only = read_only
        self.attempt = attempt
        # Weak: a cursor the caller dropped is freed with its result at once;
        # only cursors still reachable need closing when the handle ends.
        self._cursors: weakref.WeakSet[psycopg.Cursor[DictRow]] = weakref.WeakSet()
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def transaction_status(self) -> psycopg.pq.TransactionStatus:
        self._check_open()
        return self._connection.info.transaction_status

    def execute(self, query: QueryNoTemplate, params: Params | None = None) -> psycopg.Cursor[DictRow]:
        self._check_open()
        cursor = self._connection.cursor(row_factory=dict_row)
        self._cursors.add(cursor)
        cursor.execute(query, params)
        return cursor

    def close(self) -> None:
        """End the handle; called by the helper that issued it, on every path."""
        self._closed = True
        cursors, self._cursors = list(self._cursors), weakref.WeakSet()
        for cursor in cursors:
            cursor.close()

    def _check_open(self) -> None:
        if self._closed:
            raise TransactionClosed("this transaction has ended")


def _record_transaction(duration_ns: int, *, write: bool) -> None:
    """Count one transaction as one ``db`` call of the current request's diagnostics.

    It records only a duration and whether the transaction could write, never
    SQL or parameters, and a failure to record never fails the transaction.
    """
    try:
        record_db_call(duration_ns, write=write)
    except Exception:  # noqa: BLE001 - diagnostics must not break a transaction
        pass


def _begin_statement(isolation: Isolation, read_only: bool) -> sql.Composed:
    access = "READ ONLY" if read_only else "READ WRITE"
    return sql.SQL("SET TRANSACTION ISOLATION LEVEL {} {}").format(
        sql.SQL(isolation.value), sql.SQL(access)
    )


class Database:
    """One bounded connection pool plus the command/query helpers."""

    def __init__(
        self,
        config: DatabaseConfig,
        *,
        registry: ConstraintRegistry | None = None,
        open_pool: bool = True,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._config = config
        self._registry = registry
        self._sleep = sleep
        self._pool = ConnectionPool(
            conninfo=config.conninfo,
            connection_class=tls_check.CheckedConnection,
            kwargs={"autocommit": True, "application_name": config.application_name},
            min_size=config.pool_min,
            max_size=config.pool_max,
            timeout=config.pool_timeout_seconds,
            max_idle=config.max_idle_seconds,
            check=ConnectionPool.check_connection,
            configure=self._configure_connection,
            name=config.application_name,
            open=False,
        )
        if open_pool:
            self.open()

    @property
    def config(self) -> DatabaseConfig:
        return self._config

    def open(self) -> None:
        """Open the pool and wait until its minimum connections exist."""
        try:
            self._pool.open(wait=True, timeout=self._config.pool_timeout_seconds)
        except PoolTimeout:
            self._pool.close()
            message = login_refusal(self._config.conninfo)
            if message is not None:
                raise DatabaseLoginRefusedError(message) from None
            raise DatabaseUnavailableError() from None

    def close(self) -> None:
        self._pool.close()

    def __enter__(self) -> Database:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _configure_connection(self, conn: psycopg.Connection[Any]) -> None:
        # Session-level settings, set once per physical connection. The
        # connection is in autocommit mode, so they persist.
        for name, value in self._config.session_settings().items():
            conn.execute("SELECT set_config(%s, %s, false)", (name, value))

    @contextmanager
    def _borrow(self, timeout: float | None = None) -> Iterator[psycopg.Connection[Any]]:
        try:
            with self._pool.connection(timeout=timeout) as conn:
                yield conn
        except PoolTimeout as exc:
            raise map_database_error(exc, self._registry) from exc

    def _run_once(
        self,
        fn: Callable[[Transaction], T],
        *,
        isolation: Isolation,
        read_only: bool,
        attempt: int,
        borrow_timeout: float | None = None,
    ) -> T:
        with self._borrow(borrow_timeout) as conn:
            # Counted only once a connection is held: a borrow that times out
            # ran no SQL and records no ``db`` call.
            started = clock_ns()
            try:
                with conn.transaction():
                    conn.execute(_begin_statement(isolation, read_only))
                    tx = Transaction(conn, isolation=isolation, read_only=read_only, attempt=attempt)
                    try:
                        return fn(tx)
                    finally:
                        tx.close()
            finally:
                _record_transaction(clock_ns() - started, write=not read_only)

    def command(
        self,
        fn: Callable[[Transaction], T],
        *,
        isolation: Isolation = Isolation.READ_COMMITTED,
        retries: int = DEFAULT_SERIALIZABLE_RETRIES,
    ) -> T:
        """Run ``fn`` in one read-write transaction and return its result.

        Only SERIALIZABLE commands are retried; at READ COMMITTED a
        ``40001``/``40P01`` becomes 503 ``RETRY`` at once (§5.4).
        """
        if isolation not in _COMMAND_ISOLATIONS:
            raise ValueError("a command runs at READ COMMITTED or SERIALIZABLE")
        if retries < 0:
            raise ValueError("retries must be >= 0")
        attempts = 1 + (retries if isolation is Isolation.SERIALIZABLE else 0)
        attempt = 1
        while True:
            try:
                return self._run_once(fn, isolation=isolation, read_only=False, attempt=attempt)
            except psycopg.Error as exc:
                if attempt < attempts and is_retryable(exc):
                    self._sleep(_JITTER.uniform(0, _RETRY_BACKOFF_BASE_SECONDS * 2 ** (attempt - 1)))
                    attempt += 1
                    continue
                raise map_database_error(exc, self._registry) from exc

    @contextmanager
    def session_lock(self, name: str, *, actor: str | None = None,
                     library: str | None = None) -> Iterator[None]:
        """Hold the session advisory lock ``name`` on a dedicated connection until the block ends.

        The lock connection is outside the pool: the block runs its own
        commands on pooled connections, and a pool of one must still serve
        them. Closing the connection releases the lock on every path.
        ``actor`` and ``library`` name a TLS refusal of the lock connection.
        """
        try:
            conn = tls_check.connect(self._config.conninfo, actor=actor, library=library, autocommit=True,
                                     application_name=self._config.application_name,
                                     connect_timeout=max(1, int(self._config.pool_timeout_seconds)))
        except psycopg.Error as exc:
            raise map_database_error(exc, self._registry) from exc
        try:
            try:
                self._configure_connection(conn)
                conn.execute("SELECT pg_advisory_lock(hashtextextended(%s, 0))", (name,))
            except psycopg.Error as exc:
                raise map_database_error(exc, self._registry) from exc
            yield
        finally:
            conn.close()

    def query(self, fn: Callable[[Transaction], T], *, borrow_timeout: float | None = None) -> T:
        """Run ``fn`` in one REPEATABLE READ READ ONLY snapshot.

        ``borrow_timeout`` (seconds) bounds the wait for a pooled connection
        instead of the pool's own timeout; a probe uses it to answer quickly
        while the pool is busy.
        """
        try:
            return self._run_once(
                fn,
                isolation=Isolation.REPEATABLE_READ,
                read_only=True,
                attempt=1,
                borrow_timeout=borrow_timeout,
            )
        except psycopg.Error as exc:
            raise map_database_error(exc, self._registry) from exc
