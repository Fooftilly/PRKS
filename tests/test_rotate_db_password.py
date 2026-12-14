"""``scripts/rotate-db-password``: its Python steps, run as the script runs them (``python -I -c``)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from psycopg.conninfo import conninfo_to_dict

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "rotate-db-password"
NEW = "ab" * 32


def helper_source() -> str:
    text = SCRIPT.read_text(encoding="utf-8")
    return text[text.index("<<'PY' || true\n") + len("<<'PY' || true\n"):text.index("\nPY\n")]


def run_helper(*args: str, stdin: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, "-I", "-c", helper_source(), *args], input=stdin,
                          capture_output=True, text=True, timeout=60)


class RotateHelperTests(unittest.TestCase):
    def test_the_url_keeps_every_parameter_but_the_password(self) -> None:
        old = ("postgresql://prks:old@db:5432/prks?sslmode=verify-full&sslrootcert=/run/ca.pem"
               "&sslcert=/run/client.pem&connect_timeout=5")
        done = run_helper("url", "prks", stdin=f"{NEW}\n{old}\n")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(conninfo_to_dict(done.stdout.strip()), {**conninfo_to_dict(old), "password": NEW})

    def test_a_url_for_another_role_or_without_a_password_is_refused(self) -> None:
        for old in ("postgresql://prks_owner:x@db/prks", "postgresql://prks@db/prks"):
            with self.subTest(url=old):
                done = run_helper("url", "prks", stdin=f"{NEW}\n{old}\n")
                self.assertNotEqual(done.returncode, 0)
                self.assertEqual(done.stdout, "")
                self.assertNotIn(NEW, done.stderr)

    def test_an_invalid_connection_string_is_refused_without_its_text(self) -> None:
        sentinel = "SENTINEL-c0ffee"
        for old in (f"postgresql://prks:x@db/prks?{sentinel}=1", f"host=db password={sentinel} x='"):
            with self.subTest(url=old):
                done = run_helper("url", "prks", stdin=f"{NEW}\n{old}\n")
                self.assertNotEqual(done.returncode, 0)
                self.assertNotIn(sentinel, done.stderr + done.stdout)
                self.assertIn("not a valid connection string", done.stderr)

    def test_a_connection_that_fails_before_the_password_is_not_a_password_failure(self) -> None:
        done = run_helper("check", stdin="postgresql://prks:x@127.0.0.1:1/prks?connect_timeout=2\n")
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual(done.stdout, "")
        self.assertIn("does not reach the database", done.stderr)

    def test_matches_compares_the_url_password_with_the_stored_verifier(self) -> None:
        verifier = run_helper("verifier", stdin=f"{NEW}\n").stdout.strip()
        for url, expected in ((f"postgresql://prks:{NEW}@db/prks", "match"),
                              ("postgresql://prks:old@db/prks", "mismatch")):
            with self.subTest(expected=expected):
                done = run_helper("matches", stdin=f"{verifier}\n{url}\n")
                self.assertEqual(done.stdout.strip(), expected)
        for stored in ("md5" + "ab" * 16, "", "SCRAM-SHA-256$x"):
            with self.subTest(stored=stored):
                done = run_helper("matches", stdin=f"{stored}\npostgresql://prks:old@db/prks\n")
                self.assertEqual(done.stdout.strip(), "unknown")

    def test_the_secret_paths_come_from_the_compose_configuration(self) -> None:
        config = {"secrets": {"prks_db_password": {"file": "/srv/a"}, "prks_database_url": {"file": "/srv/b"}}}
        done = run_helper("paths", "prks_db_password", "prks_database_url", stdin=json.dumps(config))
        self.assertEqual(done.stdout.splitlines(), ["/srv/a", "/srv/b"])
        missing = run_helper("paths", "prks_db_owner_password", stdin=json.dumps(config))
        self.assertNotEqual(missing.returncode, 0)

    def test_the_verifier_is_scram_sha_256_of_the_password(self) -> None:
        done = run_helper("verifier", stdin=f"{NEW}\n")
        match = re.fullmatch(r"SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(\S+)", done.stdout.strip())
        assert match is not None, done.stdout
        salt, stored, server = (base64.b64decode(group) for group in match.groups())
        salted = hashlib.pbkdf2_hmac("sha256", NEW.encode(), salt, 4096)
        self.assertEqual(stored, hashlib.sha256(hmac.digest(salted, b"Client Key", "sha256")).digest())
        self.assertEqual(server, hmac.digest(salted, b"Server Key", "sha256"))
        self.assertEqual(len(salt), 16)

    def test_the_new_password_never_reaches_an_argument(self) -> None:
        text = SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("--set", text)
        self.assertNotIn("PASSWORD '", text)


# A stand-in for `docker`: answers `compose config` with the given secret files,
# runs the image's Python locally (except `check`, answered by FAKE_CHECK) and
# answers the db service's psql. Every call is logged to FAKE_LOG; the
# password transaction fails, as a dropped connection would.
FAKE_DOCKER = """#!/usr/bin/env bash
for arg; do
  case "$arg" in
    config) printf '%s' "$FAKE_CONFIG"; exit 0 ;;
    run)
      while [[ "$1" != -I ]]; do service="$1"; shift; done
      shift 2
      echo "run $service $2" >> "$FAKE_LOG"
      if [[ "$2" == check ]]; then
        cat >/dev/null
        [[ "$FAKE_CHECK" == fail ]] && exit 1
        echo "$FAKE_CHECK"
        exit 0
      fi
      exec "$FAKE_PYTHON" -I -c "$@" ;;
    exec)
      echo "exec $*" >> "$FAKE_LOG"
      for word; do [[ "$word" == -c ]] && { echo "$FAKE_EXPIRED"; exit 0; }; done
      script="$(cat)"
      if [[ "$script" == *"ALTER ROLE"* ]]; then printf '%s\\n' "$script" >> "$FAKE_LOG.sql"; exit "$FAKE_ALTER_EXIT"; fi
      [[ "$script" == *has_database_privilege* ]] && { echo "$FAKE_CONNECTABLE"; exit 0; }
      [[ "$script" == *pg_authid* ]] && { echo "$FAKE_STORED"; exit 0; }
      echo t; exit 0 ;;
  esac
done
exit 1
"""

# A stand-in for GNU `sync`: fails for the staged (.new) or the installed
# files when FAKE_SYNC_FAIL says so.
FAKE_SYNC = """#!/usr/bin/env bash
[[ "${1:-}" == --version ]] && exit 0
for arg; do
  case "$FAKE_SYNC_FAIL:$arg" in
    staged:*.new|installed:*database_url) exit 1 ;;
  esac
done
exit 0
"""


def stored_verifier(password: str) -> str:
    return run_helper("verifier", stdin=f"{password}\n").stdout.strip()


class RotateRunTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="prks-rotate-"))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.dir)], check=True)
        bin_dir = self.dir / "bin"
        bin_dir.mkdir()
        (bin_dir / "docker").write_text(FAKE_DOCKER, encoding="utf-8")
        (bin_dir / "docker").chmod(0o755)
        (bin_dir / "sync").write_text(FAKE_SYNC, encoding="utf-8")
        (bin_dir / "sync").chmod(0o755)
        self.log = bin_dir / "calls.log"
        self.password = self.dir / "db_password"
        self.url = self.dir / "database_url"
        self.owner_password = self.dir / "db_owner_password"
        self.owner_url = self.dir / "owner_database_url"
        for path, text in ((self.password, "old"), (self.url, "postgresql://prks:old@db:5432/prks"),
                           (self.owner_password, "old"),
                           (self.owner_url, "postgresql://prks_owner:old@db:5432/prks?sslrootcert=/run/owner-ca.pem")):
            path.write_text(text + "\n", encoding="utf-8")
        config = {"secrets": {
            "prks_db_password": {"file": str(self.password)}, "prks_database_url": {"file": str(self.url)},
            "prks_db_owner_password": {"file": str(self.owner_password)},
            "prks_owner_database_url": {"file": str(self.owner_url)}}}
        self.env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "FAKE_CONFIG": json.dumps(config),
                    "FAKE_PYTHON": sys.executable, "FAKE_LOG": str(self.log), "FAKE_CHECK": "prks",
                    "FAKE_EXPIRED": "f", "FAKE_CONNECTABLE": "t",
                    "FAKE_STORED": stored_verifier("old"), "FAKE_ALTER_EXIT": "2", "FAKE_SYNC_FAIL": ""}

    def rotate(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["bash", str(SCRIPT), *(args or ("prks",))], env=self.env, capture_output=True,
                              text=True, timeout=60)

    def secrets(self) -> list[str]:
        return sorted(path.name for path in self.dir.iterdir() if path.name != "bin")

    def transactions(self) -> str:
        path = Path(f"{self.log}.sql")
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def assert_nothing_changed(self, done: subprocess.CompletedProcess[str]) -> None:
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn("Nothing was changed.", done.stderr)
        self.assertEqual(self.secrets(), ["database_url", "db_owner_password", "db_password", "owner_database_url"])
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")
        self.assertEqual(self.transactions(), "")

    def test_a_second_rotation_of_the_role_is_refused_and_touches_nothing(self) -> None:
        (self.dir / "db_password.lock").mkdir()
        done = self.rotate()
        self.assertEqual(done.returncode, 1)
        self.assertIn("another rotation of prks is running", done.stderr)
        self.assertIn("db_password.lock", self.secrets())
        self.assertEqual(self.transactions(), "")

    def test_a_url_for_another_role_changes_nothing(self) -> None:
        self.url.write_text("postgresql://prks_owner:old@db:5432/prks\n", encoding="utf-8")
        self.assert_nothing_changed(self.rotate())

    def test_a_url_for_another_server_changes_nothing(self) -> None:
        for url in ("postgresql://prks:old@db.example.net:5432/prks", "postgresql://prks:old@db,other/prks",
                    "postgresql://prks:old@db/prks?hostaddr=192.0.2.1"):
            with self.subTest(url=url):
                self.url.write_text(url + "\n", encoding="utf-8")
                done = self.rotate()
                self.assert_nothing_changed(done)
                self.assertIn("another server", done.stderr)

    def test_a_current_url_that_cannot_reach_the_database_changes_nothing(self) -> None:
        self.env["FAKE_CHECK"] = "fail"
        self.assert_nothing_changed(self.rotate())

    def test_an_address_from_the_service_environment_changes_nothing(self) -> None:
        for name in ("PGHOSTADDR", "PGSERVICE"):
            with self.subTest(variable=name):
                self.env[name] = "192.0.2.1" if name == "PGHOSTADDR" else "elsewhere"
                done = self.rotate()
                del self.env[name]
                self.assert_nothing_changed(done)
                self.assertIn("another server", done.stderr)

    def test_a_refusal_the_server_does_not_explain_changes_nothing(self) -> None:
        self.env["FAKE_CHECK"] = "auth prks"  # the stored password matches: a limit, not the password
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("reason other than its password", done.stderr)
        self.env["FAKE_STORED"] = "md5abcdef"
        self.assert_nothing_changed(self.rotate())

    def test_a_password_the_server_does_not_hold_is_rotated(self) -> None:
        self.env["FAKE_CHECK"] = "auth prks"
        self.env["FAKE_STORED"] = stored_verifier("something else")
        self.rotate()
        self.assertIn("ALTER ROLE prks PASSWORD", self.transactions())

    def test_a_url_that_signs_in_as_another_role_changes_nothing(self) -> None:
        self.env["FAKE_CHECK"] = "postgres"
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("another role", done.stderr)

    def test_staged_files_that_cannot_be_flushed_change_nothing(self) -> None:
        self.env["FAKE_SYNC_FAIL"] = "staged"
        self.assert_nothing_changed(self.rotate())

    def test_installed_files_that_cannot_be_flushed_keep_the_staged_copies(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_SYNC_FAIL"] = "installed"
        done = self.rotate()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("still hold the old one", done.stderr)
        self.assertIn("database_url.new", self.secrets())
        self.assertIn("db_password.new", self.secrets())

    def test_a_refused_password_for_a_database_the_role_cannot_reach_changes_nothing(self) -> None:
        self.env["FAKE_CHECK"] = "auth prks"
        self.env["FAKE_CONNECTABLE"] = "f"
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("database that prks cannot connect to", done.stderr)

    def test_an_expired_role_needs_a_new_validity_and_gets_it_in_the_same_transaction(self) -> None:
        self.env["FAKE_EXPIRED"] = "t"
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("--valid-until", done.stderr)
        self.env["FAKE_CHECK"] = "auth prks"  # the stored password matches, and the role has expired
        done = self.rotate("prks", "--valid-until", "infinity")
        self.assertIn("ALTER ROLE prks PASSWORD :'verifier' VALID UNTIL :'valid_until';", self.transactions())
        self.assertIn("valid_until=infinity", self.log.read_text(encoding="utf-8"))

    def test_postgres_never_gets_a_validity(self) -> None:
        done = self.rotate("postgres", "--valid-until", "2030-01-01")
        self.assertEqual(done.returncode, 2)
        self.assertFalse(self.log.exists())

    def test_the_owner_url_is_checked_in_the_migrate_service(self) -> None:
        self.env["FAKE_CHECK"] = "prks_owner"
        self.rotate("prks_owner")
        runs = [line for line in self.log.read_text(encoding="utf-8").splitlines() if line.startswith("run ")]
        self.assertIn("run migrate check", runs)
        self.assertIn("run migrate url", runs)
        self.assertNotIn("run web check", runs)

    def test_an_unconfirmed_password_change_keeps_the_staged_files(self) -> None:
        done = self.rotate()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("It may have been applied.", done.stderr)
        self.assertNotIn("Nothing was changed.", done.stderr)
        self.assertIn("database_url.new", self.secrets())
        self.assertIn("db_password.new", self.secrets())
        self.assertIn("ALTER ROLE prks PASSWORD :'verifier';", self.transactions())
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")


if __name__ == "__main__":
    unittest.main()
