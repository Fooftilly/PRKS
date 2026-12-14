"""PRKS_DATABASE_URL / *_FILE configuration (#623)."""

from __future__ import annotations

import os
import tempfile
import threading
import unittest
from typing import Any
from unittest import mock

from psycopg.conninfo import conninfo_to_dict

from backend.db.config import (
    ENV_TESTING_OWNER_DATABASE_URL,
    DEFAULT_POOL_MAX,
    ENV_DATABASE_URL,
    ENV_DATABASE_URL_FILE,
    ENV_POOL_MAX,
    DatabaseConfig,
    load_database_config,
)
from backend.db import config as db_config
from backend.db.errors import DatabaseConfigError

# Stands in for a password; it must never reach repr or an error message.
SENTINEL = "sentinel-pw-x9q"
URL = f"postgresql://prks:{SENTINEL}@db.invalid:5432/prks?sslmode=verify-full"


class DatabaseConfigTests(unittest.TestCase):
    def _secret_file(self, content: bytes) -> str:
        handle = tempfile.NamedTemporaryFile(delete=False)
        self.addCleanup(os.unlink, handle.name)
        with handle:
            handle.write(content)
        return handle.name

    def assert_refused(self, environ: dict[str, str], reason: str, **kwargs: str) -> DatabaseConfigError:
        with self.assertRaises(DatabaseConfigError) as caught:
            load_database_config(environ, **kwargs)
        self.assertEqual(caught.exception.reason, reason)
        self.assertNotIn(SENTINEL, str(caught.exception))
        self.assertEqual(caught.exception.http_status, 500)
        return caught.exception

    def test_url_from_environment(self) -> None:
        config = load_database_config({ENV_DATABASE_URL: f"  {URL}\n"})
        self.assertEqual(conninfo_to_dict(config.conninfo), {**conninfo_to_dict(URL), "gssencmode": "disable"})
        self.assertEqual(config.role, "web")
        self.assertEqual(config.application_name, "prks-web")
        self.assertEqual(config.pool_max, DEFAULT_POOL_MAX["web"])

    def test_url_from_file_strips_trailing_newline(self) -> None:
        path = self._secret_file(f"{URL}\n".encode())
        config = load_database_config({ENV_DATABASE_URL_FILE: path})
        self.assertEqual(conninfo_to_dict(config.conninfo), {**conninfo_to_dict(URL), "gssencmode": "disable"})

    def test_key_value_conninfo_is_accepted(self) -> None:
        config = load_database_config({ENV_DATABASE_URL: f"host=db.invalid dbname=prks password={SENTINEL} sslmode=verify-full"})
        self.assertIn("dbname=prks", config.conninfo)

    def test_both_sources_refused(self) -> None:
        path = self._secret_file(URL.encode())
        self.assert_refused({ENV_DATABASE_URL: URL, ENV_DATABASE_URL_FILE: path}, "url_conflict")

    def test_missing_refused(self) -> None:
        self.assert_refused({}, "url_missing")
        self.assert_refused({ENV_DATABASE_URL: "   "}, "url_missing")

    def test_unreadable_file_refused_without_naming_it(self) -> None:
        missing = os.path.join(tempfile.gettempdir(), "prks-missing-secret-file")
        error = self.assert_refused({ENV_DATABASE_URL_FILE: missing}, "url_file_unreadable")
        self.assertNotIn(missing, str(error))

    def test_empty_file_refused(self) -> None:
        self.assert_refused({ENV_DATABASE_URL_FILE: self._secret_file(b"\n")}, "empty_url")

    def test_non_utf8_file_refused(self) -> None:
        self.assert_refused({ENV_DATABASE_URL_FILE: self._secret_file(b"\xff\xfe")}, "url_file_not_utf8")

    def test_oversized_file_refused(self) -> None:
        self.assert_refused(
            {ENV_DATABASE_URL_FILE: self._secret_file(b"x" * (64 * 1024 + 1))},
            "url_file_too_large",
        )

    def test_unparseable_url_refused_without_echo(self) -> None:
        self.assert_refused({ENV_DATABASE_URL: f"host=db password={SENTINEL} =broken"}, "invalid_url")

    def test_secret_never_in_repr(self) -> None:
        config = load_database_config({ENV_DATABASE_URL: URL})
        self.assertNotIn(SENTINEL, repr(config))
        self.assertNotIn(SENTINEL, str(config))

    def test_pool_max_override_applies_to_web_only(self) -> None:
        self.assertEqual(load_database_config({ENV_DATABASE_URL: URL, ENV_POOL_MAX: "3"}).pool_max, 3)
        worker = load_database_config({ENV_DATABASE_URL: URL, ENV_POOL_MAX: "3"}, role="worker")
        self.assertEqual(worker.pool_max, DEFAULT_POOL_MAX["worker"])
        self.assertEqual(worker.application_name, "prks-worker")

    def test_invalid_pool_max_refused(self) -> None:
        self.assert_refused({ENV_DATABASE_URL: URL, ENV_POOL_MAX: "many"}, "invalid_pool_size")
        self.assert_refused({ENV_DATABASE_URL: URL, ENV_POOL_MAX: "0"}, "invalid_pool_size")

    def test_unknown_role_refused(self) -> None:
        self.assert_refused({ENV_DATABASE_URL: URL}, "invalid_role", role="admin")

    def test_session_settings_are_the_documented_defaults(self) -> None:
        config = DatabaseConfig(conninfo=URL)
        self.assertEqual(
            config.session_settings(),
            {
                "search_path": "prks, ext",
                "TimeZone": "UTC",
                "statement_timeout": "30000",
                "lock_timeout": "5000",
                "idle_in_transaction_session_timeout": "60000",
            },
        )
        self.assertEqual((config.pool_min, config.pool_max, config.pool_timeout_seconds), (1, 10, 10.0))
        self.assertEqual(config.max_idle_seconds, 300.0)

    def test_nonfinite_and_nonpositive_pool_acquisition_timeout_refused(self) -> None:
        for seconds in (0, -1, -0.1, float("nan"), float("inf"), float("-inf"),
                        10**400, -(10**400), threading.TIMEOUT_MAX * 2):
            with self.subTest(seconds=seconds), self.assertRaises(DatabaseConfigError) as caught:
                DatabaseConfig(conninfo=URL, pool_timeout_seconds=seconds)
            self.assertEqual(caught.exception.reason, "invalid_pool_timeout")
            self.assertEqual(caught.exception.http_status, 500)
            self.assertNotIn(SENTINEL, str(caught.exception))

    def test_positive_fractional_pool_acquisition_timeout_allowed(self) -> None:
        self.assertEqual(
            DatabaseConfig(conninfo=URL, pool_timeout_seconds=0.1).pool_timeout_seconds,
            0.1,
        )

    def test_pool_acquisition_timeout_accepts_platform_wait_boundary(self) -> None:
        self.assertEqual(
            DatabaseConfig(
                conninfo=URL, pool_timeout_seconds=threading.TIMEOUT_MAX
            ).pool_timeout_seconds,
            threading.TIMEOUT_MAX,
        )

    def test_invalid_pool_max_idle_refused_before_pool_is_created(self) -> None:
        for seconds in (-1, -0.1, 0, 0.0, float("nan"), float("inf"), float("-inf"),
                        10**400, -(10**400), threading.TIMEOUT_MAX * 2):
            with self.subTest(seconds=seconds), self.assertRaises(DatabaseConfigError) as caught:
                DatabaseConfig(conninfo=URL, max_idle_seconds=seconds)
            self.assertEqual(caught.exception.reason, "invalid_pool_idle")
            self.assertEqual(caught.exception.http_status, 500)
            self.assertNotIn(SENTINEL, str(caught.exception))

    def test_pool_idle_accepts_platform_wait_boundary(self) -> None:
        self.assertEqual(
            DatabaseConfig(conninfo=URL, max_idle_seconds=threading.TIMEOUT_MAX).max_idle_seconds,
            threading.TIMEOUT_MAX,
        )

    def test_positive_pool_max_idle_is_allowed(self) -> None:
        self.assertEqual(DatabaseConfig(conninfo=URL, max_idle_seconds=0.1).max_idle_seconds, 0.1)

    def test_invalid_explicit_values_refused(self) -> None:
        cases: tuple[dict[str, Any], ...] = (
            {"pool_min": 2, "pool_max": 1},
            {"pool_max": 0},
            {"pool_timeout_seconds": 0},
            {"lock_timeout_ms": -1},
            {"search_path": ()},
            {"search_path": ("prks", "Ext")},
            {"search_path": ("prks; DROP SCHEMA prks",)},
        )
        for kwargs in cases:
            with self.subTest(kwargs=kwargs), self.assertRaises(DatabaseConfigError):
                DatabaseConfig(conninfo=URL, **kwargs)


class DatabaseTransportTests(unittest.TestCase):
    """Exception E6: plain or unverified TLS only to ``db``, loopback or a socket."""

    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("PGHOST", "PGHOSTADDR", "PGSSLMODE", "PGSERVICE", "PGGSSENCMODE"):
            os.environ.pop(name, None)

    def refused(self, url: str) -> str:
        with self.assertRaises(DatabaseConfigError) as caught:
            load_database_config({ENV_DATABASE_URL: url})
        self.assertNotIn(SENTINEL, str(caught.exception))
        return caught.exception.reason

    def test_local_hosts_need_no_tls(self) -> None:
        for url in (
            f"postgresql://prks:{SENTINEL}@db:5432/prks",
            f"postgresql://prks:{SENTINEL}@DB/prks",
            f"postgresql://prks:{SENTINEL}@127.0.0.1:5432/prks",
            f"postgresql://prks:{SENTINEL}@127.8.9.10/prks",
            f"postgresql://prks:{SENTINEL}@[::1]/prks",
            f"postgresql://prks:{SENTINEL}@localhost/prks",
            "postgresql:///prks?host=/var/run/postgresql",
            "postgresql:///prks",
            f"host=db.invalid hostaddr=127.0.0.1 dbname=prks password={SENTINEL}",
            "host=/tmp,127.0.0.1 dbname=prks",
        ):
            with self.subTest(url=url.replace(SENTINEL, "*")):
                load_database_config({ENV_DATABASE_URL: url})

    def test_any_other_host_needs_verify_full(self) -> None:
        for mode in ("", "?sslmode=disable", "?sslmode=prefer", "?sslmode=require", "?sslmode=verify-ca"):
            for host in ("db.invalid", "10.0.0.5", "[fd00::5]", "db.example", "localhost.example"):
                url = f"postgresql://prks:{SENTINEL}@{host}:5432/prks{mode}"
                with self.subTest(host=host, mode=mode):
                    self.assertEqual(self.refused(url), "tls_unverified")
        load_database_config({ENV_DATABASE_URL: f"postgresql://prks:{SENTINEL}@10.0.0.5/prks?sslmode=verify-full"})

    def test_a_remote_address_behind_a_local_name_needs_verify_full(self) -> None:
        self.assertEqual(self.refused(f"host=db hostaddr=10.0.0.5 dbname=prks password={SENTINEL}"), "tls_unverified")

    def test_one_remote_host_in_a_list_needs_verify_full(self) -> None:
        self.assertEqual(self.refused(f"postgresql://prks:{SENTINEL}@db,10.0.0.5/prks"), "tls_unverified")

    def test_libpq_environment_defaults_are_checked(self) -> None:
        os.environ["PGHOST"] = "10.0.0.5"
        self.assertEqual(self.refused("dbname=prks"), "tls_unverified")
        os.environ["PGSSLMODE"] = "verify-full"
        load_database_config({ENV_DATABASE_URL: "dbname=prks"})
        self.assertEqual(self.refused("dbname=prks sslmode=require"), "tls_unverified")
        del os.environ["PGHOST"], os.environ["PGSSLMODE"]
        os.environ["PGHOSTADDR"] = "10.0.0.5"
        self.assertEqual(self.refused("host=db dbname=prks"), "tls_unverified")

    def test_a_remote_connection_never_uses_gssapi_encryption(self) -> None:
        # libpq prefers GSSAPI encryption over TLS whatever sslmode says.
        remote = f"postgresql://prks:{SENTINEL}@10.0.0.5/prks?sslmode=verify-full"
        for url, env in ((remote, None), (remote + "&gssencmode=prefer", None), (remote, "prefer")):
            with self.subTest(url=url.replace(SENTINEL, "*"), env=env):
                if env:
                    os.environ["PGGSSENCMODE"] = env
                conninfo = load_database_config({ENV_DATABASE_URL: url}).conninfo
                self.assertEqual(conninfo_to_dict(conninfo)["gssencmode"], "disable")
                self.assertEqual(conninfo_to_dict(conninfo)["sslmode"], "verify-full")
        self.assertEqual(self.refused(remote + "&gssencmode=require"), "gss_unsupported")
        os.environ["PGGSSENCMODE"] = "require"
        self.assertEqual(self.refused(remote), "gss_unsupported")
        del os.environ["PGGSSENCMODE"]
        owner = db_config.testing_owner_conninfo({ENV_TESTING_OWNER_DATABASE_URL: remote.replace("prks:", "o:", 1)})
        assert owner is not None
        self.assertEqual(conninfo_to_dict(owner)["gssencmode"], "disable")
        local = f"postgresql://prks:{SENTINEL}@db/prks"
        self.assertEqual(load_database_config({ENV_DATABASE_URL: local}).conninfo, local)

    def test_a_connection_service_is_refused(self) -> None:
        self.assertEqual(self.refused("service=prks"), "service_unsupported")
        os.environ["PGSERVICE"] = "prks"
        self.assertEqual(self.refused("host=db dbname=prks"), "service_unsupported")

    def test_the_file_variable_is_named(self) -> None:
        handle = tempfile.NamedTemporaryFile(delete=False)
        self.addCleanup(os.unlink, handle.name)
        with handle:
            handle.write(f"postgresql://prks:{SENTINEL}@10.0.0.5/prks".encode())
        with self.assertRaises(DatabaseConfigError) as caught:
            load_database_config({ENV_DATABASE_URL_FILE: handle.name})
        self.assertIn(ENV_DATABASE_URL_FILE, str(caught.exception))

    def test_the_testing_owner_url_is_checked(self) -> None:
        with self.assertRaises(DatabaseConfigError) as caught:
            db_config.testing_owner_conninfo({ENV_TESTING_OWNER_DATABASE_URL: f"postgresql://o:{SENTINEL}@10.0.0.5/prks"})
        self.assertEqual(caught.exception.reason, "tls_unverified")


if __name__ == "__main__":
    unittest.main()
