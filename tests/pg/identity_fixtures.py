"""Shared fixtures for the login, limiter and session tests (L-ID-1 #626, PR 3/5)."""

from __future__ import annotations

import io
import logging
import threading
import unittest
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta
from typing import Any, Literal, Optional
from unittest import mock
from zoneinfo import ZoneInfo

from argon2 import PasswordHasher, extract_parameters

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.identity import login as login_module
from backend.runtime import security_events
from backend.domain.identity import passwords
from backend.domain.identity.login_limiter import ClientAddress
from backend.domain.identity.passkeys import RelyingParty
from tests.pg.harness import PostgresHarness, get_harness, instance_scope, owner_execute
from tests.software_authenticator import SoftwareAuthenticator, b64url

PASSWORD = "a long enough passphrase"
CLIENT = ClientAddress.resolve("192.0.2.10")
ORIGIN = "https://prks.test"
RP = RelyingParty("prks.test", lambda origin: origin == ORIGIN)
DST_ZONE = "Europe/Berlin"


def dst_crossing_idle(now: datetime, *, backwards: bool = False) -> timedelta:
    """An integer-day duration crossing a DST boundary in either direction.

    Compute from an aware PostgreSQL clock reading, so the tests remain
    independent of the CI date and the host/server timezone.
    """
    zone = ZoneInfo(DST_ZONE)
    offset = now.astimezone(zone).utcoffset()
    direction = -1 if backwards else 1
    for days in range(1, 367):
        candidate = now + timedelta(days=direction * days)
        if candidate.astimezone(zone).utcoffset() != offset:
            return timedelta(days=days)
    raise AssertionError("Europe/Berlin has no DST change within one year")


class CountingHasher(PasswordHasher):
    """A fast Argon2id hasher that records every verification and its parameters."""

    def __init__(self, time_cost: int = 1) -> None:
        super().__init__(time_cost=time_cost, memory_cost=8, parallelism=1)
        self._lock = threading.Lock()
        self.verified: list[tuple[int, int, int]] = []
        self.on_verify: Optional[Any] = None

    @property
    def verifies(self) -> int:
        with self._lock:
            return len(self.verified)

    def verify(self, hash: str | bytes, password: str | bytes) -> Literal[True]:  # noqa: A002 - base name
        params = extract_parameters(hash if isinstance(hash, str) else hash.decode("ascii"))
        with self._lock:
            self.verified.append((params.time_cost, params.memory_cost, params.parallelism))
        result = super().verify(hash, password)
        if self.on_verify is not None:
            self.on_verify()
        return result


def params_of(hasher: PasswordHasher) -> tuple[int, int, int]:
    return (hasher.time_cost, hasher.memory_cost, hasher.parallelism)


class IdentityTestCase(unittest.TestCase):
    """A fresh migrated database per test, plus helpers to make accounts."""

    harness: PostgresHarness

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.harness = get_harness()

    def setUp(self) -> None:
        super().setUp()
        self.name = self.harness.create_database("login")
        self.addCleanup(self.harness.drop_database, self.name)
        self.db = self.open_db()
        self.hasher = CountingHasher()
        # Warm the dummy hash so counted verifications are the login's own.
        login_module.dummy_hash(self.hasher)
        # Each account's passkey, by credential id (base64url).
        self.authenticators: dict[str, SoftwareAuthenticator] = {}
        # An earlier test that attached the security log stopped its events reaching the root logger.
        security_events.detach()
        self.addCleanup(security_events.detach)
        self.logs = io.StringIO()
        handler = logging.StreamHandler(self.logs)
        handler.setLevel(logging.DEBUG)
        root_logger = logging.getLogger()
        previous = root_logger.level
        root_logger.addHandler(handler)
        root_logger.setLevel(logging.DEBUG)
        self.addCleanup(root_logger.removeHandler, handler)
        self.addCleanup(root_logger.setLevel, previous)

    @contextmanager
    def in_dst_timezone(self):
        """Override the pooled UTC setting within each test transaction only."""
        original_command = self.db.command

        def with_zone(fn: Any, **kwargs: Any) -> Any:
            def run(tx: Any) -> Any:
                tx.execute("SELECT set_config('TimeZone', %s, true)", (DST_ZONE,))
                return fn(tx)

            return original_command(run, **kwargs)

        with mock.patch.object(self.db, "command", side_effect=with_zone):
            yield

    def open_db(self, pool_max: int = 4) -> Database:
        db = Database(
            DatabaseConfig(
                conninfo=self.harness.conninfo(self.name), role="test", pool_min=0, pool_max=pool_max
            )
        )
        self.addCleanup(db.close)
        return db

    def owner_sql(self, statement: Any) -> None:
        """Fixture DDL the runtime role cannot run."""
        owner_execute(self.harness, self.name, statement)

    def run_sql(self, query: str, params: Any = None) -> list[dict[str, Any]]:
        def run(tx: Any) -> list[dict[str, Any]]:
            instance_scope(tx)
            cursor = tx.execute(query, params)
            return cursor.fetchall() if cursor.description is not None else []

        return self.db.command(run)

    def library(self, name: str = "Library") -> str:
        library_id = "LIB-" + uuid.uuid4().hex.upper()
        self.run_sql("INSERT INTO prks.libraries (id, name) VALUES (%s, %s)", (library_id, name))
        return library_id

    def user(
        self,
        login_name: str = "Owner",
        *,
        password: Optional[str] = PASSWORD,
        password_hash: Optional[str] = None,
        library: Optional[str] = "new",
        role: str = "owner",
        disabled: bool = False,
        hasher: Optional[PasswordHasher] = None,
        passkey: bool = True,
    ) -> str:
        """An account; with ``passkey``, one software passkey (``self.authenticators``)."""
        user_id = "U-" + uuid.uuid4().hex.upper()
        if password_hash is None and password is not None:
            password_hash = passwords.hash_password(password, hasher=hasher or self.hasher)
        self.run_sql(
            "INSERT INTO prks.users (id, login_name, display_name, password_hash, disabled_at) "
            "VALUES (%s, %s, %s, %s, CASE WHEN %s THEN now() END)",
            (user_id, login_name, login_name, password_hash, disabled),
        )
        if library is not None:
            library_id = self.library() if library == "new" else library
            self.join(user_id, library_id, role)
        if passkey:
            self.add_passkey(user_id)
        return user_id

    def add_passkey(self, user_id: str, origin: str = ORIGIN) -> SoftwareAuthenticator:
        """Store a software passkey for ``user_id``, as a code spend would."""
        authenticator = SoftwareAuthenticator(origin, user_handle=user_id.encode("ascii"))
        self.run_sql(
            "INSERT INTO prks.passkeys (user_id, credential_id, public_key, name) VALUES (%s, %s, %s, 'Test')",
            (user_id, authenticator.credential_id, authenticator.cose_key),
        )
        self.authenticators[b64url(authenticator.credential_id)] = authenticator
        return authenticator

    def authenticator_for(self, credential_ids: Any) -> SoftwareAuthenticator:
        """The software passkey among ``credential_ids`` (raw bytes or base64url text)."""
        for credential_id in credential_ids:
            key = credential_id if isinstance(credential_id, str) else b64url(credential_id)
            if key in self.authenticators:
                return self.authenticators[key]
        raise AssertionError("no software passkey for these credentials")

    def join(self, user_id: str, library_id: str, role: str = "editor") -> None:
        self.run_sql(
            "INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, %s)",
            (library_id, user_id, role),
        )

    def attempts(self) -> dict[str, int]:
        return {
            row["key"]: row["attempts"]
            for row in self.run_sql("SELECT key, attempts FROM prks.login_attempts")
        }

    def spend_code(self, code: object, new_password: object, **kwargs: Any) -> Any:
        """Spend a setup code as the sign-in page does: register a software passkey when the account has none."""
        from backend.domain.identity import setup_codes

        options = setup_codes.passkey_options(self.db, code, new_password, RP)
        answer = None
        if options.outcome is setup_codes.OptionsOutcome.OPTIONS:
            assert options.options is not None
            authenticator = SoftwareAuthenticator(ORIGIN)
            answer = authenticator.create(options.options)
            self.authenticators[b64url(authenticator.credential_id)] = authenticator
        return setup_codes.set_password(self.db, code, new_password, rp=RP, passkey=answer, **kwargs)

    def login_password(self, login_name: object = "Owner", password: object = PASSWORD, **kwargs: Any
                       ) -> login_module.LoginResult:
        """The password step alone."""
        kwargs.setdefault("client", CLIENT)
        kwargs.setdefault("hasher", self.hasher)
        return login_module.login(self.db, login_name, password, **kwargs)

    def login(self, login_name: object = "Owner", password: object = PASSWORD, *,
              lifetime: Optional[Any] = None, **kwargs: Any) -> login_module.LoginResult:
        """A whole sign-in: the password, then the account's software passkey when it asks for one."""
        first = self.login_password(login_name, password, **kwargs)
        if first.outcome is not login_module.LoginOutcome.PASSKEY_REQUIRED:
            return first
        return self.finish_with_passkey(first, library_id=kwargs.get("library_id"), lifetime=lifetime)

    def finish_with_passkey(self, first: login_module.LoginResult, *, library_id: Optional[str] = None,
                            lifetime: Optional[Any] = None, **answer: Any) -> login_module.LoginResult:
        assert first.pending is not None
        pending = first.pending
        options = {"challenge": b64url(pending.challenge), "rpId": RP.rp_id}
        response = self.authenticator_for(pending.credential_ids).get(options, **answer)
        return login_module.finish(
            self.db, pending.token.reveal(), rp=RP, passkey_answer=response, library_id=library_id,
            lifetime=lifetime or login_module.DEFAULT_LIFETIME,
        )

    def everything_stored(self) -> str:
        """Every row of every identity table, as text."""
        parts = []
        for table in ("users", "sessions", "login_attempts", "login_device_tokens", "library_memberships",
                      "passkeys", "pending_sign_ins", "recovery_codes"):
            for row in self.run_sql(f"SELECT row_to_json(t)::text AS j FROM prks.{table} t"):  # noqa: S608 - fixed names
                parts.append(row["j"])
        return "\n".join(parts)
