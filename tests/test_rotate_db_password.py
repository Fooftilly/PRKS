"""``scripts/rotate-db-password``: its Python steps, run as the script runs them (``python -I -c``)."""

from __future__ import annotations

import base64
import datetime
import contextlib
import hashlib
import hmac
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from psycopg.conninfo import conninfo_to_dict

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "rotate-db-password"
NEW = "ab" * 32


def helper_source() -> str:
    text = SCRIPT.read_text(encoding="utf-8")
    return text[text.index("<<'PY' || true\n") + len("<<'PY' || true\n"):text.index("\nPY\n")]


def run_helper(*args: str, stdin: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, "-I", "-c", helper_source(), *args], input=stdin,
                          capture_output=True, text=True, timeout=60)


def clean_pg_environment() -> dict[str, str]:
    return {key: value for key, value in os.environ.items() if not key.startswith("PG")}


@contextlib.contextmanager
def refusing_server() -> Iterator[tuple[int, list[str]]]:
    """A server that asks for a cleartext password and refuses it (SQLSTATE 28P01)."""
    listener = socket.create_server(("127.0.0.1", 0))
    startups: list[str] = []

    def serve() -> None:
        conn, _ = listener.accept()
        with listener, conn:
            while True:
                length = int.from_bytes(conn.recv(4, socket.MSG_WAITALL), "big")
                packet = conn.recv(length - 4, socket.MSG_WAITALL)
                if packet[:4] != (80877103).to_bytes(4, "big"):
                    break
                conn.sendall(b"N")  # SSLRequest: no TLS here
            startups.append(packet.decode(errors="replace"))
            conn.sendall(b"R" + (8).to_bytes(4, "big") + (3).to_bytes(4, "big"))
            conn.recv(1024)
            fields = b"SFATAL\0C28P01\0Mpassword authentication failed\0\0"
            conn.sendall(b"E" + (len(fields) + 4).to_bytes(4, "big") + fields)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        yield listener.getsockname()[1], startups
    finally:
        thread.join(timeout=10)


class RotateHelperTests(unittest.TestCase):
    def test_the_url_keeps_every_parameter_but_the_password(self) -> None:
        old = ("postgresql://prks:old@db:5432/prks?sslmode=verify-full&sslrootcert=/run/ca.pem"
               "&sslcert=/run/client.pem&connect_timeout=5")
        checked = run_helper("url", "prks", stdin=f"{old}\n")
        self.assertEqual((checked.returncode, checked.stdout), (0, ""), checked.stderr)
        done = run_helper("rebuild", stdin=f"{NEW}\n{old}\n")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(conninfo_to_dict(done.stdout.strip()), {**conninfo_to_dict(old), "password": NEW})
        for url, carried in ((done.stdout, "same"), (old, "different")):
            self.assertEqual(run_helper("carries", stdin=f"{NEW}\n{url}").stdout.strip(), carried)

    def test_a_url_for_another_role_or_without_a_password_is_refused(self) -> None:
        for old in ("postgresql://prks_owner:x@db/prks", "postgresql://prks@db/prks"):
            with self.subTest(url=old):
                done = run_helper("url", "prks", stdin=f"{old}\n")
                self.assertNotEqual(done.returncode, 0)
                self.assertEqual(done.stdout, "")

    def test_an_invalid_connection_string_is_refused_without_its_text(self) -> None:
        sentinel = "SENTINEL-c0ffee"
        for old in (f"postgresql://prks:x@db/prks?{sentinel}=1", f"host=db password={sentinel} x='"):
            with self.subTest(url=old):
                done = run_helper("url", "prks", stdin=f"{old}\n")
                self.assertNotEqual(done.returncode, 0)
                self.assertNotIn(sentinel, done.stderr + done.stdout)
                self.assertIn("not a valid connection string", done.stderr)

    def test_a_connection_that_fails_before_the_password_is_not_a_password_failure(self) -> None:
        done = run_helper("check", stdin="postgresql://prks:x@127.0.0.1:1/prks?connect_timeout=2\n")
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual(done.stdout, "")
        self.assertIn("does not reach the database", done.stderr)

    def test_a_refused_password_names_the_database_libpq_opened(self) -> None:
        for url, env, database in (
                ("postgresql://prks_owner:x@127.0.0.1:{port}/prks", {}, "prks"),
                ("postgresql://prks_owner:x@127.0.0.1:{port}", {"PGDATABASE": "prks"}, "prks"),
                ("postgresql://prks_owner:x@127.0.0.1:{port}", {}, "prks_owner")):
            with self.subTest(url=url, env=env), refusing_server() as (port, startups):
                done = subprocess.run([sys.executable, "-I", "-c", helper_source(), "check"],
                                      input=url.format(port=port) + "\n", capture_output=True, text=True,
                                      timeout=60, env={**clean_pg_environment(), **env})
                self.assertEqual(done.stdout, f"auth {database}\n", done.stderr)
                self.assertIn(f"database\0{database}\0", startups[0])

    def test_matches_compares_the_url_password_with_the_stored_verifier(self) -> None:
        verifier = run_helper("verifier", "4096", stdin=f"{NEW}\n").stdout.strip()
        for url, expected in ((f"postgresql://prks:{NEW}@db/prks", "match"),
                              ("postgresql://prks:old@db/prks", "mismatch")):
            with self.subTest(expected=expected):
                done = run_helper("matches", stdin=f"{verifier}\n{url}\n")
                self.assertEqual(done.stdout.strip(), expected)
        for stored in ("md5" + "ab" * 16, "", "SCRAM-SHA-256$x"):
            with self.subTest(stored=stored):
                done = run_helper("matches", stdin=f"{stored}\npostgresql://prks:old@db/prks\n")
                self.assertEqual(done.stdout.strip(), "unknown")

    def test_a_password_postgresql_would_prepare_is_not_compared(self) -> None:
        # SASLprep maps these before hashing ("\u2168" becomes "IX"); comparing raw bytes would say mismatch.
        verifier = run_helper("verifier", "4096", stdin=f"{NEW}\n").stdout.strip()
        for password in ("\u2168", "pässwörd", "tab\there"):
            with self.subTest(password=password):
                done = run_helper("matches", "password", stdin=f"{verifier}\n{password}\n")
                self.assertEqual(done.stdout.strip(), "unknown")
        done = run_helper("matches", "password", stdin=f"{verifier}\n{NEW}\n")
        self.assertEqual(done.stdout.strip(), "match")

    def test_the_verifier_uses_the_given_iterations_within_bounds(self) -> None:
        done = run_helper("verifier", "8192", stdin=f"{NEW}\n")
        self.assertTrue(done.stdout.startswith("SCRAM-SHA-256$8192:"), done.stdout)
        for raw in ("0", "10000001", "4k", "", "-1"):
            with self.subTest(raw=raw):
                refused = run_helper("verifier", raw, stdin=f"{NEW}\n")
                self.assertNotEqual(refused.returncode, 0)
                self.assertEqual(refused.stdout, "")
        self.assertNotEqual(run_helper("verifier", "4096", stdin="pässwörd\n").returncode, 0)

    def test_the_admin_psql_targets_the_container_server_and_drops_pg_variables(self) -> None:
        text = SCRIPT.read_text(encoding="utf-8")
        snippet = text[text.index("<<'SH' || true\n") + len("<<'SH' || true\n"):text.index("\nSH\n")]
        with tempfile.TemporaryDirectory() as tmp:
            data, bin_dir = Path(tmp, "data"), Path(tmp, "bin")
            data.mkdir()
            bin_dir.mkdir()
            (data / "postmaster.pid").write_text("42\n/var/lib/x\n1\n6543\n/run/pg sock\n*\n", encoding="utf-8")
            psql = bin_dir / "psql"
            psql.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\nenv | grep "^PG" || true\n', encoding="utf-8")
            psql.chmod(0o755)
            env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "PGDATA": str(data), "PGHOST": "elsewhere.example",
                   "PGHOSTADDR": "192.0.2.1", "PGPORT": "1", "PGSERVICE": "other", "PGPASSFILE": "/x"}
            done = subprocess.run(["sh", "-c", snippet, "sh", "-tA", "-c", "SELECT 1"], env=env,
                                  capture_output=True, text=True, timeout=30)
            self.assertEqual(done.returncode, 0, done.stderr)
            lines = done.stdout.splitlines()
            self.assertEqual(lines[lines.index("--host=/run/pg sock"):][:4],
                             ["--host=/run/pg sock", "--port=6543", "--username=postgres", "--dbname=postgres"])
            self.assertEqual([line for line in lines if line.startswith("PG")], [])
            for pid in ("42\n", "42\n/var/lib/x\n1\n65x3\n/run/pg sock\n", "42\n/var/lib/x\n1\n6543\nrelative\n"):
                with self.subTest(pid=pid):
                    (data / "postmaster.pid").write_text(pid, encoding="utf-8")
                    stopped = subprocess.run(["sh", "-c", snippet, "sh"], env=env, capture_output=True, text=True,
                                             timeout=30)
                    self.assertNotEqual(stopped.returncode, 0)
                    self.assertEqual(stopped.stdout, "")

    def test_the_secret_paths_come_from_the_compose_configuration(self) -> None:
        config = {"secrets": {"prks_db_password": {"file": "/srv/a"}, "prks_database_url": {"file": "/srv/b"}},
                  "services": {"db": {"secrets": ["prks_db_password"]}}}
        done = run_helper("paths", "prks_db_password", "prks_database_url", stdin=json.dumps(config))
        self.assertEqual(done.stdout.splitlines(), ["/srv/a", "/srv/b", "/srv/a", "/srv/b"])
        missing = run_helper("paths", "prks_db_owner_password", stdin=json.dumps(config))
        self.assertNotEqual(missing.returncode, 0)

    def test_the_verifier_is_scram_sha_256_of_the_password(self) -> None:
        done = run_helper("verifier", "4096", stdin=f"{NEW}\n")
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
# runs the image's Python locally (except `check`, answered by FAKE_CHECK, or
# FAKE_CHECK_<SERVICE> for one service) and answers the db service's psql.
# `docker run` (no service) logs as the service "isolated", and a service
# reads its URL file from FAKE_URL_FILE_<SERVICE>.
# Every call is logged to FAKE_LOG. The password transaction exits with
# FAKE_ALTER_EXIT; when it succeeds, pg_authid answers the verifier it sent,
# unless FAKE_VERIFIER_FAIL makes that read fail. A VALID UNTIL renewal
# alone exits with FAKE_RENEW_EXIT and, when it succeeds, the role is no
# longer FAKE_EXPIRED. FAKE_PGHOSTADDR_<SERVICE> sets PGHOSTADDR in one
# service's environment.
FAKE_DOCKER = """#!/usr/bin/env bash
for arg; do
  case "$arg" in
    config) printf '%s' "$FAKE_CONFIG"; exit 0 ;;
    ps) echo web-container; exit 0 ;;
    inspect) echo isolated; exit 0 ;;
    up) echo "up $*" >> "$FAKE_LOG"; exit "${FAKE_UP_EXIT:-0}" ;;
    run)
      while [[ "$1" != -I ]]; do service="$1"; shift; done
      shift 2
      echo "run $service $2" >> "$FAKE_LOG"
      hostaddr="FAKE_PGHOSTADDR_${service^^}"
      [[ -n "${!hostaddr:-}" ]] && export PGHOSTADDR="${!hostaddr}"
      url_file="FAKE_URL_FILE_${service^^}"
      export PRKS_DATABASE_URL_FILE="${!url_file:-}"
      if [[ "$2" == check ]]; then
        url="$(cat)"
        [[ -n "${FAKE_REFUSED:-}" && "$url" == *"$FAKE_REFUSED"* ]] && { echo "auth prks"; exit 0; }
        answer="FAKE_CHECK_${service^^}"
        answer="${!answer:-$FAKE_CHECK}"
        [[ "$answer" == fail ]] && exit 1
        echo "$answer"
        exit 0
      fi
      # What a service container prints, which its logging driver could keep.
      [[ "$service" == isolated ]] || { "$FAKE_PYTHON" -I -c "$@" | tee -a "$FAKE_LOG.logged"; exit "${PIPESTATUS[0]}"; }
      exec "$FAKE_PYTHON" -I -c "$@" ;;
    exec)
      echo "exec $*" >> "$FAKE_LOG"
      while [[ "$1" != sh || "$2" == -c ]]; do shift; done
      shift
      sql=""
      while (( $# )); do [[ "$1" == -c ]] && sql="$2"; shift; done
      if [[ "$sql" == *scram_iterations* ]]; then
        # Another run creates this file between the staged-file check and staging.
        [[ -n "${FAKE_RACE:-}" ]] && echo other > "$FAKE_RACE"
        echo "$FAKE_ITERATIONS"; exit 0
      fi
      if [[ -n "$sql" ]]; then
        if [[ -e "$FAKE_LOG.renewed" ]]; then echo f; else echo "$FAKE_EXPIRED"; fi
        exit 0
      fi
      script="$(cat)"
      if [[ "$script" == *"ALTER ROLE"* && "$script" != *PASSWORD* ]]; then
        printf '%s\\n' "$script" >> "$FAKE_LOG.sql"
        [[ "${FAKE_RENEW_EXIT:-0}" == 0 ]] && : > "$FAKE_LOG.renewed"
        exit "${FAKE_RENEW_EXIT:-0}"
      fi
      if [[ "$script" == *"ALTER ROLE"* ]]; then
        printf '%s\\n' "$script" >> "$FAKE_LOG.sql"
        [[ "$FAKE_ALTER_EXIT" == 0 ]] && grep -o "SCRAM-SHA-256[^']*" <<<"$script" > "$FAKE_LOG.stored"
        exit "$FAKE_ALTER_EXIT"
      fi
      [[ "$script" == *has_database_privilege* ]] && { echo "$FAKE_CONNECTABLE"; exit 0; }
      if [[ "$script" == *pg_authid* ]]; then
        [[ -n "${FAKE_VERIFIER_FAIL:-}" ]] && exit 2
        if [[ -s "$FAKE_LOG.stored" ]]; then cat "$FAKE_LOG.stored"; else echo "$FAKE_STORED"; fi
        exit 0
      fi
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
    return run_helper("verifier", "4096", stdin=f"{password}\n").stdout.strip()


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
            "prks_owner_database_url": {"file": str(self.owner_url)}},
            "services": {
                "db": {"secrets": [{"source": name, "target": f"/run/secrets/{name}"} for name in (
                    "prks_db_admin_password", "prks_db_owner_password", "prks_db_password")],
                    "environment": {"POSTGRES_PASSWORD_FILE": "/run/secrets/prks_db_admin_password"},
                    "volumes": [{"type": "volume", "source": "pgdata", "target": "/var/lib/postgresql"}]},
                "web": self.consumer("prks_database_url"), "worker": self.consumer("prks_database_url"),
                "migrate": self.consumer("prks_owner_database_url")}}
        self.env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "FAKE_CONFIG": json.dumps(config),
                    "FAKE_PYTHON": sys.executable, "FAKE_LOG": str(self.log), "FAKE_CHECK": "prks",
                    "FAKE_EXPIRED": "f", "FAKE_CONNECTABLE": "t", "FAKE_ITERATIONS": "4096",
                    "FAKE_STORED": stored_verifier("old"), "FAKE_ALTER_EXIT": "2", "FAKE_SYNC_FAIL": "",
                    "FAKE_URL_FILE_WEB": str(self.url), "FAKE_URL_FILE_WORKER": str(self.url),
                    "FAKE_URL_FILE_MIGRATE": str(self.owner_url)}

    @staticmethod
    def consumer(secret: str) -> dict[str, object]:
        return {"secrets": [{"source": secret, "target": f"/run/secrets/{secret}"}],
                "environment": {"PRKS_DATABASE_URL_FILE": f"/run/secrets/{secret}", "PRKS_STORAGE": "/data"}}

    def configure(self, change: Callable[[dict[str, Any]], None]) -> None:
        config = json.loads(self.env["FAKE_CONFIG"])
        change(config)
        self.env["FAKE_CONFIG"] = json.dumps(config)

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

    def test_an_expired_role_gets_the_default_validity_in_the_same_transaction(self) -> None:
        self.env["FAKE_EXPIRED"] = "t"
        self.env["FAKE_CHECK"] = "auth prks"  # the stored password matches, and the role has expired
        self.rotate()
        self.assertIn("ALTER ROLE prks PASSWORD :'verifier' VALID UNTIL :'valid_until';", self.transactions())
        self.assert_valid_for_days(365)

    def test_a_rotation_gives_the_password_the_validity_of_the_db_service(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        config = json.loads(self.env["FAKE_CONFIG"])
        config["services"]["db"]["environment"]["PRKS_DB_ROLE_VALID_DAYS"] = "30"
        self.env["FAKE_CONFIG"] = json.dumps(config)
        self.env["FAKE_CHECK"] = "prks_owner"
        done = self.rotate("prks_owner")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("ALTER ROLE prks_owner PASSWORD :'verifier' VALID UNTIL :'valid_until';", self.transactions())
        self.assert_valid_for_days(30)

    def test_an_invalid_validity_setting_changes_nothing(self) -> None:
        config = json.loads(self.env["FAKE_CONFIG"])
        before = {name: (self.dir / name).read_bytes() for name in self.secrets()}
        # Every value docker/postgres/entrypoint.sh refuses before initdb.
        for days in ("0", "3651", "x", "-1", "01", " 30 ", "30 ", "+30", "1e2", "٣٠"):
            with self.subTest(days=days):
                config["services"]["db"]["environment"]["PRKS_DB_ROLE_VALID_DAYS"] = days
                self.env["FAKE_CONFIG"] = json.dumps(config)
                done = self.rotate()
                self.assertEqual(done.returncode, 1)
                self.assertIn("PRKS_DB_ROLE_VALID_DAYS", done.stderr)
                self.assertEqual({name: (self.dir / name).read_bytes() for name in self.secrets()}, before)
                self.assertEqual(self.transactions(), "")

    def test_an_explicit_validity_replaces_the_default(self) -> None:
        self.rotate("prks", "--valid-until", "infinity")
        self.assertIn("ALTER ROLE prks PASSWORD :'verifier' VALID UNTIL :'valid_until';", self.transactions())
        self.assertIn("valid_until=infinity", self.log.read_text(encoding="utf-8"))

    def assert_valid_for_days(self, days: int) -> None:
        sent = re.findall(r"valid_until=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\+00", self.log.read_text(encoding="utf-8"))
        self.assertTrue(sent, "no VALID UNTIL time was sent")
        until = datetime.datetime.strptime(sent[-1], "%Y-%m-%d %H:%M:%S").replace(tzinfo=datetime.timezone.utc)
        expected = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=days)
        self.assertLess(abs((until - expected).total_seconds()), 300)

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
        self.assertIn("ALTER ROLE prks PASSWORD :'verifier' VALID UNTIL :'valid_until';", self.transactions())
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")


    def test_every_service_that_uses_the_url_is_checked_before_the_change(self) -> None:
        self.env["FAKE_CHECK_WORKER"] = "fail"
        self.assert_nothing_changed(self.rotate())
        runs = [line for line in self.log.read_text(encoding="utf-8").splitlines() if line.startswith("run ")]
        self.assertIn("run worker check", runs)
        self.assertIn("run worker url", runs)

    def test_finish_recreates_the_services_that_use_the_role(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        done = self.rotate()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("--force-recreate --no-deps web worker", self.log.read_text(encoding="utf-8"))
        self.assertNotIn("db_password.new", self.secrets())

    def test_the_server_iteration_count_is_used(self) -> None:
        self.env["FAKE_ITERATIONS"] = "8192"
        self.rotate()
        self.assertRegex(self.transactions(), r"\\set verifier 'SCRAM-SHA-256\$8192:")
        self.env["FAKE_ITERATIONS"] = "0"
        self.assertEqual(self.rotate().returncode, 1)

    def test_a_password_that_cannot_be_compared_changes_nothing(self) -> None:
        self.env["FAKE_CHECK"] = "auth prks"
        self.url.write_text("postgresql://prks:p%C3%A4ss@db:5432/prks\n", encoding="utf-8")
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("Cannot compare", done.stderr)
        self.assertIn("--current-password-unknown", done.stderr)

    def test_an_uncomparable_password_rotates_through_the_same_steps_when_the_operator_says_so(self) -> None:
        self.env["FAKE_REFUSED"] = "p%C3%A4ss"
        self.url.write_text("postgresql://prks:p%C3%A4ss@db:5432/prks\n", encoding="utf-8")
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.assertIn("Cannot compare", self.rotate().stderr)
        done = self.rotate("prks", "--current-password-unknown")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("set_config('synchronous_commit', 'local', true)", self.transactions())
        self.assertNotIn("p%C3%A4ss", self.url.read_text(encoding="utf-8"))
        self.assertEqual(self.secrets(), ["database_url", "db_owner_password", "db_password", "owner_database_url"])
        self.assertEqual(self.rotate("prks", "--finish", "--current-password-unknown").returncode, 2)

    def test_finish_installs_the_staged_files_once_the_server_holds_them(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_SYNC_FAIL"] = "installed"
        done = self.rotate()
        self.assertIn("--finish", done.stderr)
        self.assertEqual(self.password.read_text(encoding="utf-8"), (self.dir / "db_password.new").read_text(
            encoding="utf-8"))  # written, but not flushed: the staged copy stays
        staged = (self.dir / "db_password.new").read_text(encoding="utf-8")
        self.env["FAKE_SYNC_FAIL"] = ""
        finished = self.rotate("prks", "--finish")
        self.assertEqual(finished.returncode, 0, finished.stderr)
        self.assertEqual(self.password.read_text(encoding="utf-8"), staged)
        self.assertNotIn("db_password.new", self.secrets())
        self.assertNotIn("database_url.new", self.secrets())
        self.assertIn(staged.strip(), self.url.read_text(encoding="utf-8"))
        again = self.rotate("prks", "--finish")
        self.assertEqual(again.returncode, 1)
        self.assertIn("No staged rotation", again.stderr)

    def test_a_failed_recreation_keeps_the_staged_files_for_finish(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_UP_EXIT"] = "1"
        done = self.rotate()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("were not recreated", done.stderr)
        self.assertIn("--finish", done.stderr)
        staged = (self.dir / "db_password.new").read_text(encoding="utf-8")
        self.assertEqual(self.password.read_text(encoding="utf-8"), staged)
        self.env["FAKE_UP_EXIT"] = "0"
        finished = self.rotate("prks", "--finish")
        self.assertEqual(finished.returncode, 0, finished.stderr)
        self.assertEqual(self.log.read_text(encoding="utf-8").count("--force-recreate --no-deps web worker"), 2)
        self.assertNotIn("db_password.new", self.secrets())
        self.assertNotIn("database_url.new", self.secrets())
        self.assertEqual(self.password.read_text(encoding="utf-8"), staged)

    def expire_after_the_change(self, *, up_exit: str = "0") -> str:
        self.env["FAKE_ALTER_EXIT"] = "0"
        if up_exit == "0":
            self.env["FAKE_VERIFIER_FAIL"] = "1"
        self.env["FAKE_UP_EXIT"] = up_exit
        self.assertNotEqual(self.rotate().returncode, 0)
        self.env.pop("FAKE_VERIFIER_FAIL", None)
        self.env["FAKE_UP_EXIT"] = "0"
        self.env["FAKE_EXPIRED"] = "t"
        staged = (self.dir / "db_password.new").read_text(encoding="utf-8")
        done = self.rotate("prks", "--finish")
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn("passed after its password changed", done.stderr)
        self.assertIn("--finish --valid-until TIME", done.stderr)
        self.assertIn("db_password.new", self.secrets())
        self.assertIn("database_url.new", self.secrets())
        self.assertNotIn("VALID UNTIL", self.transactions().split("COMMIT;")[-1])
        return staged

    def test_finish_renews_a_role_that_expired_after_the_password_change(self) -> None:
        staged = self.expire_after_the_change()
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")
        done = self.rotate("prks", "--finish", "--valid-until", "2030-01-01")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("ALTER ROLE prks VALID UNTIL :'valid_until';", self.transactions())
        self.assertIn("synchronous_commit", self.transactions().split("ALTER ROLE prks VALID UNTIL")[0].rsplit("BEGIN;", 1)[-1])
        self.assertIn("valid_until=2030-01-01", self.log.read_text(encoding="utf-8"))
        self.assertEqual(self.password.read_text(encoding="utf-8"), staged)
        self.assertNotIn("db_password.new", self.secrets())

    def test_finish_renews_a_role_that_expired_during_an_interrupted_installation(self) -> None:
        staged = self.expire_after_the_change(up_exit="1")
        self.assertEqual(self.password.read_text(encoding="utf-8"), staged)
        done = self.rotate("prks", "--finish", "--valid-until", "infinity")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("ALTER ROLE prks VALID UNTIL :'valid_until';", self.transactions())
        self.assertEqual(self.log.read_text(encoding="utf-8").count("--force-recreate --no-deps web worker"), 2)
        self.assertNotIn("db_password.new", self.secrets())

    def test_finish_renews_nothing_the_server_does_not_hold(self) -> None:
        self.expire_after_the_change()
        self.env["FAKE_STORED"] = stored_verifier("other")
        Path(f"{self.log}.stored").unlink()
        done = self.rotate("prks", "--finish", "--valid-until", "2030-01-01")
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn("does not hold the staged password", done.stderr)
        self.assertNotIn("ALTER ROLE prks VALID UNTIL", self.transactions())

    def test_finish_renews_nothing_for_a_staged_url_it_would_refuse(self) -> None:
        for case in ("another endpoint", "another password"):
            with self.subTest(case=case):
                self.setUp()
                self.expire_after_the_change()
                if case == "another endpoint":
                    self.env["FAKE_PGHOSTADDR_WORKER"] = "10.0.0.5"
                else:
                    (self.dir / "database_url.new").write_text("postgresql://prks:other@db:5432/prks\n",
                                                                encoding="utf-8")
                done = self.rotate("prks", "--finish", "--valid-until", "2030-01-01")
                self.assertEqual(done.returncode, 1, done.stderr)
                self.assertIn("staged URL", done.stderr)
                self.assertNotIn("ALTER ROLE prks VALID UNTIL", self.transactions())

    def test_a_cleanup_renews_nothing_for_an_installed_url_it_would_refuse(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.assertEqual(self.rotate().returncode, 0)
        (self.dir / "database_url.new").write_text(self.url.read_text(encoding="utf-8"), encoding="utf-8")
        self.env["FAKE_EXPIRED"] = "t"
        self.env["FAKE_PGHOSTADDR_WORKER"] = "10.0.0.5"
        done = self.rotate("prks", "--finish", "--valid-until", "2030-01-01")
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn("installed URL", done.stderr)
        self.assertNotIn("ALTER ROLE prks VALID UNTIL", self.transactions())
        self.assertIn("database_url.new", self.secrets())
        del self.env["FAKE_PGHOSTADDR_WORKER"]
        done = self.rotate("prks", "--finish", "--valid-until", "2030-01-01")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("ALTER ROLE prks VALID UNTIL :'valid_until';", self.transactions())
        self.assertNotIn("database_url.new", self.secrets())

    def test_finish_takes_only_a_validity_and_never_for_postgres(self) -> None:
        for args in (("prks", "--finish", "--current-password-unknown"),
                     ("postgres", "--finish", "--valid-until", "2030-01-01")):
            with self.subTest(args=args):
                self.assertEqual(self.rotate(*args).returncode, 2)
        self.assertFalse(self.log.exists())

    def test_an_unreadable_verifier_keeps_the_staged_files_and_finish_recovers(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_VERIFIER_FAIL"] = "1"
        done = self.rotate()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("proves nothing", done.stderr)
        self.assertNotIn("does not hold", done.stderr)
        self.assertIn("db_password.new", self.secrets())
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")
        del self.env["FAKE_VERIFIER_FAIL"]
        staged = (self.dir / "db_password.new").read_text(encoding="utf-8")
        finished = self.rotate("prks", "--finish")
        self.assertEqual(finished.returncode, 0, finished.stderr)
        self.assertEqual(self.password.read_text(encoding="utf-8"), staged)

    def test_finish_checks_the_staged_url_endpoint_in_every_service_again(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_VERIFIER_FAIL"] = "1"
        self.rotate()
        del self.env["FAKE_VERIFIER_FAIL"]
        self.env["FAKE_PGHOSTADDR_WORKER"] = "192.0.2.1"  # changed while the operator fixed the problem
        before = {name: (self.dir / name).read_bytes() for name in self.secrets() if name.startswith(("db_", "database"))}
        done = self.rotate("prks", "--finish")
        self.assertEqual(done.returncode, 1)
        self.assertIn("in the worker service", done.stderr)
        after = {name: (self.dir / name).read_bytes() for name in self.secrets() if name.startswith(("db_", "database"))}
        self.assertEqual(after, before)
        self.assertNotIn("up ", self.log.read_text(encoding="utf-8"))

    def test_finish_refuses_a_staged_url_with_another_password(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_VERIFIER_FAIL"] = "1"
        self.rotate()
        del self.env["FAKE_VERIFIER_FAIL"]
        (self.dir / "database_url.new").write_text("postgresql://prks:other@db:5432/prks\n", encoding="utf-8")
        done = self.rotate("prks", "--finish")
        self.assertEqual(done.returncode, 1)
        self.assertIn("does not carry the staged password", done.stderr)
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")

    def test_finish_accepts_a_staged_url_in_another_notation(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_VERIFIER_FAIL"] = "1"
        self.rotate()
        del self.env["FAKE_VERIFIER_FAIL"]
        password = (self.dir / "db_password.new").read_text(encoding="utf-8").strip()
        for staged in (f"postgresql://prks:{password}@db:5432/prks",
                       f"host=db  port=5432 dbname=prks user=prks password='{password}'"):
            with self.subTest(staged=staged):
                (self.dir / "database_url.new").write_text(staged + "\n", encoding="utf-8")
                done = self.rotate("prks", "--finish")
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(self.url.read_text(encoding="utf-8"), staged + "\n")
                # Put the staged rotation back for the next notation.
                for name in ("db_password", "database_url"):
                    (self.dir / f"{name}.new").write_text((self.dir / name).read_text(encoding="utf-8"),
                                                          encoding="utf-8")

    def test_finish_removes_what_an_interrupted_cleanup_left(self) -> None:
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.assertEqual(self.rotate().returncode, 0)
        (self.dir / "database_url.new").write_text(self.url.read_text(encoding="utf-8"), encoding="utf-8")
        self.assertIn("exists: an earlier rotation did not finish", self.rotate().stderr)
        self.log.unlink()
        done = self.rotate("prks", "--finish")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("the staged files are removed", done.stdout)
        self.assertNotIn("database_url.new", self.secrets())
        log = self.log.read_text(encoding="utf-8")
        self.assertNotIn("up ", log)
        self.assertEqual(Path(f"{self.log}.sql").read_text(encoding="utf-8").count("ALTER ROLE"), 1)

    def test_finish_keeps_a_leftover_staged_file_that_was_never_installed(self) -> None:
        (self.dir / "db_password.new").write_text("ab" * 32 + "\n", encoding="utf-8")
        done = self.rotate("prks", "--finish")
        self.assertEqual(done.returncode, 1)
        self.assertIn("never changed the database", done.stderr)
        self.assertIn("db_password.new", self.secrets())

    def test_an_expired_role_with_an_uncomparable_password_rotates_with_a_new_validity(self) -> None:
        self.env["FAKE_EXPIRED"] = "t"
        self.env["FAKE_CHECK"] = "auth prks"
        self.url.write_text("postgresql://prks:p%C3%A4ss@db:5432/prks\n", encoding="utf-8")
        done = self.rotate()
        self.assertNotIn("Cannot compare", done.stderr)
        self.assertIn("VALID UNTIL :'valid_until';", self.transactions())

    def test_an_owner_url_without_a_database_renews_an_expired_role(self) -> None:
        self.owner_url.write_text("postgresql://prks_owner:old@db:5432?sslrootcert=/run/owner-ca.pem\n",
                                  encoding="utf-8")
        self.env["FAKE_EXPIRED"] = "t"
        self.env["FAKE_CHECK"] = "auth prks"  # the database PGDATABASE selects in the migrate service
        self.rotate("prks_owner", "--valid-until", "infinity")
        self.assertIn("database=prks", self.log.read_text(encoding="utf-8"))
        self.assertIn("ALTER ROLE prks_owner PASSWORD :'verifier' VALID UNTIL :'valid_until';", self.transactions())

    def test_an_installed_file_this_user_cannot_write_changes_nothing(self) -> None:
        if os.geteuid() == 0:
            self.skipTest("root writes a read-only file")
        for path in (self.password, self.url):
            with self.subTest(path=path.name):
                path.chmod(0o400)
                try:
                    done = self.rotate()
                finally:
                    path.chmod(0o600)
                self.assert_nothing_changed(done)
                self.assertIn(f"{path} is not writable by this user", done.stderr)

    def test_the_password_change_commits_durably(self) -> None:
        self.rotate()
        text = self.transactions()
        self.assertLess(text.index("set_config('synchronous_commit', 'local', true)"), text.index("ALTER ROLE"))
        self.assertLess(text.index("RAISE EXCEPTION"), text.index("ALTER ROLE"))

    def test_finish_installs_nothing_the_server_does_not_hold(self) -> None:
        done = self.rotate()  # the transaction is not confirmed and not applied
        self.assertIn("--finish", done.stderr)
        finished = self.rotate("prks", "--finish")
        self.assertEqual(finished.returncode, 1)
        self.assertIn("does not hold the staged password", finished.stderr)
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")
        self.assertIn("db_password.new", self.secrets())

    def runs(self) -> list[str]:
        return [line for line in self.log.read_text(encoding="utf-8").splitlines() if line.startswith("run ")]

    def test_a_service_that_reads_another_url_secret_changes_nothing(self) -> None:
        def worker_reads_the_owner_url(config: dict[str, Any]) -> None:
            config["services"]["worker"] = self.consumer("prks_owner_database_url")
        self.configure(worker_reads_the_owner_url)
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("The worker service does not read its database URL from the secret prks_database_url", done.stderr)

    def test_a_service_with_an_inline_url_or_another_target_changes_nothing(self) -> None:
        def inline(config: dict[str, Any]) -> None:
            config["services"]["worker"]["environment"]["PRKS_DATABASE_URL"] = "postgresql://prks:x@db/prks"

        def target(config: dict[str, Any]) -> None:
            config["services"]["worker"]["environment"]["PRKS_DATABASE_URL_FILE"] = "/run/secrets/other"

        for change in (inline, target):
            with self.subTest(change=change.__name__):
                self.setUp()
                self.configure(change)
                self.assert_nothing_changed(self.rotate())

    def test_a_service_that_reads_another_file_changes_nothing(self) -> None:
        other = Path(tempfile.mkdtemp(prefix="prks-worker-"), "worker_url")
        self.addCleanup(subprocess.run, ["rm", "-rf", str(other.parent)], check=True)
        other.write_text("postgresql://prks:other@db:5432/prks\n", encoding="utf-8")
        self.env["FAKE_URL_FILE_WORKER"] = str(other)
        done = self.rotate()
        self.assert_nothing_changed(done)
        self.assertIn("reads another database URL than the rotated secret file", done.stderr)

    def test_a_volume_that_covers_the_secret_changes_nothing(self) -> None:
        copy = Path(tempfile.mkdtemp(prefix="prks-worker-"), "worker_url")
        self.addCleanup(subprocess.run, ["rm", "-rf", str(copy.parent)], check=True)
        copy.write_text(self.url.read_text(encoding="utf-8"), encoding="utf-8")
        self.env["FAKE_URL_FILE_WORKER"] = str(copy)
        self.env["FAKE_ALTER_EXIT"] = "0"
        for target in ("/run/secrets/prks_database_url", "/run/secrets", "/run"):
            with self.subTest(target=target):
                def shadow(config: dict[str, Any], target: str = target) -> None:
                    config["services"]["worker"]["volumes"] = [
                        {"type": "bind", "source": str(copy), "target": target}]
                self.configure(shadow)
                done = self.rotate()
                self.assert_nothing_changed(done)
                self.assertIn("covers the secret prks_database_url", done.stderr)
        self.configure(lambda config: config["services"]["worker"].update(volumes=[], tmpfs=["/run/secrets:size=1m"]))
        self.assert_nothing_changed(self.rotate())

    def test_the_db_service_must_read_the_password_from_the_secret(self) -> None:
        copy = self.dir / "db_copy"
        copy.write_text("old\n", encoding="utf-8")
        admin = self.dir / "db_admin_password"
        admin.write_text("old\n", encoding="utf-8")
        self.configure(lambda config: config["secrets"].update(prks_db_admin_password={"file": str(admin)}))
        bindings: dict[str, Callable[[dict[str, Any]], None]] = {
            "volume over the secret": lambda db: db.update(volumes=[
                {"type": "bind", "source": str(copy), "target": "/run/secrets/prks_db_password"}]),
            "tmpfs over the secrets": lambda db: db.update(tmpfs=["/run/secrets"]),
            "another target": lambda db: db.update(secrets=[
                {"source": "prks_db_password", "target": "/run/secrets/other"}]),
            "no secret": lambda db: db.update(secrets=[]),
        }
        for name, change in bindings.items():
            with self.subTest(binding=name):
                original = self.env["FAKE_CONFIG"]
                self.configure(lambda config, change=change: change(config["services"]["db"]))
                done = self.rotate()
                self.assertEqual(done.returncode, 1, done.stderr)
                self.assertIn("Nothing was changed.", done.stderr)
                self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")
                self.assertEqual(self.transactions(), "")
                self.env["FAKE_CONFIG"] = original
        self.env["FAKE_CHECK"] = ""
        superuser: dict[str, Callable[[dict[str, Any]], None]] = {
            "another password file": lambda env: env.update(POSTGRES_PASSWORD_FILE="/run/secrets/other"),
            "an inline password": lambda env: env.update(POSTGRES_PASSWORD="inline"),
            "no password file": lambda env: env.pop("POSTGRES_PASSWORD_FILE"),
        }
        for name, change in superuser.items():
            with self.subTest(superuser=name):
                original = self.env["FAKE_CONFIG"]
                self.configure(lambda config, change=change: change(config["services"]["db"]["environment"]))
                done = self.rotate("postgres")
                self.assertEqual(done.returncode, 1, done.stderr)
                self.assertIn("The db service does not read the password from the secret prks_db_admin_password",
                              done.stderr)
                self.assertEqual(admin.read_text(encoding="utf-8"), "old\n")
                self.assertEqual(self.transactions(), "")
                self.env["FAKE_CONFIG"] = original

    def test_each_rotated_secret_must_be_its_own_file(self) -> None:
        def same_path(config: dict[str, Any]) -> None:
            config["secrets"]["prks_db_owner_password"]["file"] = str(self.password)

        def hard_link(config: dict[str, Any]) -> None:
            self.owner_password.unlink()
            os.link(self.password, self.owner_password)

        def unmanaged_link(config: dict[str, Any]) -> None:
            os.link(self.password, self.dir / "copy")

        def staged_name(config: dict[str, Any]) -> None:
            config["secrets"]["prks_db_owner_password"]["file"] = f"{self.password}.new"

        def lock_name(config: dict[str, Any]) -> None:
            config["secrets"]["prks_db_owner_password"]["file"] = f"{self.password}.lock"

        for name, change, message in (
                ("same path", same_path, "the file of more than one database secret"),
                ("hard link", hard_link, "not a regular file with one name"),
                ("unmanaged link", unmanaged_link, "not a regular file with one name"),
                ("staged name", staged_name, "db_password.new is the file of a database secret"),
                ("lock name", lock_name, "db_password.lock is the file of a database secret")):
            with self.subTest(arrangement=name):
                original = self.env["FAKE_CONFIG"]
                self.configure(change)
                done = self.rotate()
                self.assertEqual(done.returncode, 1, done.stderr)
                self.assertIn(message, done.stderr)
                self.assertIn("Nothing was changed.", done.stderr)
                self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")
                self.assertFalse(Path(f"{self.password}.new").exists())
                self.assertFalse(Path(f"{self.password}.lock").exists())
                self.assertEqual(self.transactions(), "")
                self.env["FAKE_CONFIG"] = original
                for extra in (self.dir / "copy", self.owner_password):
                    extra.unlink(missing_ok=True)
                self.owner_password.write_text("old\n", encoding="utf-8")

    def test_a_symlinked_secret_file_is_refused(self) -> None:
        real = self.dir / "real_password"
        self.password.rename(real)
        self.password.symlink_to(real)
        done = self.rotate()
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn("a symlink is refused", done.stderr)
        self.assertEqual(real.read_text(encoding="utf-8"), "old\n")
        self.assertEqual(self.transactions(), "")

    def test_a_staged_file_another_run_created_is_left_alone(self) -> None:
        foreign = Path(f"{self.url}.new")
        self.env["FAKE_RACE"] = str(foreign)
        done = self.rotate()
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn("Nothing was changed.", done.stderr)
        self.assertEqual(foreign.read_text(encoding="utf-8"), "other\n")
        self.assertFalse(Path(f"{self.password}.new").exists())
        self.assertFalse(Path(f"{self.password}.lock").exists())
        self.assertEqual(self.transactions(), "")

    def test_a_service_that_does_not_start_with_the_installed_url_is_not_recreated(self) -> None:
        copy = Path(tempfile.mkdtemp(prefix="prks-worker-"), "worker_url")
        self.addCleanup(subprocess.run, ["rm", "-rf", str(copy.parent)], check=True)
        copy.write_text(self.url.read_text(encoding="utf-8"), encoding="utf-8")
        self.env["FAKE_URL_FILE_WORKER"] = str(copy)
        self.env["FAKE_ALTER_EXIT"] = "0"
        done = self.rotate()
        self.assertEqual(done.returncode, 1)
        self.assertIn("The worker service does not start with the installed URL file.", done.stderr)
        self.assertIn("the services were not recreated", done.stderr)
        self.assertNotIn("up ", self.log.read_text(encoding="utf-8"))
        self.assertIn("db_password.new", self.secrets())

    def test_no_service_container_handles_another_role_s_password(self) -> None:
        admin = Path(tempfile.mkdtemp(prefix="prks-admin-"), "db_admin_password")
        self.addCleanup(subprocess.run, ["rm", "-rf", str(admin.parent)], check=True)
        admin.write_text("old\n", encoding="utf-8")
        self.configure(lambda config: config["secrets"].update(prks_db_admin_password={"file": str(admin)}))
        self.env["FAKE_ALTER_EXIT"] = "0"
        for role, check, services in (("prks", "prks", {"web", "worker"}), ("prks_owner", "prks_owner", {"migrate"}),
                                      ("postgres", "", set())):
            with self.subTest(role=role):
                for suffix in ("", ".stored", ".logged"):
                    Path(f"{self.log}{suffix}").unlink(missing_ok=True)
                self.env["FAKE_CHECK"] = check
                done = self.rotate(role)
                self.assertEqual(done.returncode, 0, done.stderr)
                runs = self.runs()
                self.assertEqual({line.split()[1] for line in runs} - {"isolated"}, services)
                self.assertIn("run isolated verifier", runs)
                self.assertIn("run isolated matches", runs)
                self.assertEqual([line for line in runs if line.split()[1] != "isolated"
                                  and line.split()[2] in ("verifier", "matches", "paths", "rebuild", "carries")], [])
                if role != "postgres":
                    self.assertIn("run isolated rebuild", runs)
                    new = (self.password if role == "prks" else self.owner_password).read_text(encoding="utf-8")
                    logged = Path(f"{self.log}.logged")
                    self.assertNotIn(new.strip(), logged.read_text(encoding="utf-8") if logged.exists() else "")
        text = SCRIPT.read_text(encoding="utf-8")
        isolated = text[text.index("isolated() {"):text.index("\n}\n", text.index("isolated() {"))]
        for flag in ("--network none", "--read-only", "--cap-drop ALL", "--log-driver none"):
            self.assertIn(flag, isolated)
        for flag in ("--volume", "-v ", "--mount", "--env", "-e ", "--secret"):
            self.assertNotIn(flag, isolated)

    def test_paths_with_quotes_rotate_and_finish(self) -> None:
        odd = self.dir / "it's here"
        odd.mkdir()
        for path in (self.password, self.url):
            path.rename(odd / path.name)
        self.password, self.url = odd / "db_password", odd / "database_url"
        config = json.loads(self.env["FAKE_CONFIG"])
        config["secrets"]["prks_db_password"]["file"] = str(self.password)
        config["secrets"]["prks_database_url"]["file"] = str(self.url)
        self.env["FAKE_CONFIG"] = json.dumps(config)
        self.env["FAKE_URL_FILE_WEB"] = self.env["FAKE_URL_FILE_WORKER"] = str(self.url)
        self.env["FAKE_ALTER_EXIT"] = "0"
        self.env["FAKE_SYNC_FAIL"] = "installed"
        self.rotate()
        self.env["FAKE_SYNC_FAIL"] = ""
        finished = self.rotate("prks", "--finish")
        self.assertEqual(finished.returncode, 0, finished.stderr)
        self.assertEqual(sorted(path.name for path in odd.iterdir()), ["database_url", "db_password"])


if __name__ == "__main__":
    unittest.main()
