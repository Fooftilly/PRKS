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


# Answers `docker compose config` with the given secret files, runs the image's
# Python locally and fails every other call, as an unreachable database would.
FAKE_DOCKER = """#!/usr/bin/env bash
for arg; do
  case "$arg" in
    config) printf '%s' "$FAKE_CONFIG"; exit 0 ;;
    run) while [[ "$1" != -c ]]; do shift; done; shift; exec "$FAKE_PYTHON" -I -c "$@" ;;
  esac
done
exit 1
"""


class RotateRunTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="prks-rotate-"))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.dir)], check=True)
        bin_dir = self.dir / "bin"
        bin_dir.mkdir()
        (bin_dir / "docker").write_text(FAKE_DOCKER, encoding="utf-8")
        (bin_dir / "docker").chmod(0o755)
        self.password = self.dir / "db_password"
        self.url = self.dir / "database_url"
        self.password.write_text("old\n", encoding="utf-8")
        self.url.write_text("postgresql://prks:old@db:5432/prks\n", encoding="utf-8")
        config = {"secrets": {"prks_db_password": {"file": str(self.password)},
                              "prks_database_url": {"file": str(self.url)}}}
        self.env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}",
                    "FAKE_CONFIG": json.dumps(config), "FAKE_PYTHON": sys.executable}

    def rotate(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["bash", str(SCRIPT), "prks"], env=self.env, capture_output=True,
                              text=True, timeout=60)

    def secrets(self) -> list[str]:
        return sorted(path.name for path in self.dir.iterdir() if path.name != "bin")

    def test_a_second_rotation_of_the_role_is_refused_and_touches_nothing(self) -> None:
        (self.dir / "db_password.lock").mkdir()
        done = self.rotate()
        self.assertEqual(done.returncode, 1)
        self.assertIn("another rotation of prks is running", done.stderr)
        self.assertEqual(self.secrets(), ["database_url", "db_password", "db_password.lock"])
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")

    def test_a_rotation_stopped_before_the_database_removes_its_staged_files_and_its_lock(self) -> None:
        self.url.write_text("postgresql://prks_owner:old@db:5432/prks\n", encoding="utf-8")
        done = self.rotate()
        self.assertEqual(done.returncode, 1)
        self.assertIn("Nothing was changed.", done.stderr)
        self.assertEqual(self.secrets(), ["database_url", "db_password"])
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")

    def test_an_unconfirmed_password_change_keeps_the_staged_files(self) -> None:
        done = self.rotate()
        self.assertEqual(done.returncode, 1)
        self.assertIn("It may have been applied.", done.stderr)
        self.assertNotIn("Nothing was changed.", done.stderr)
        self.assertEqual(self.secrets(), ["database_url", "database_url.new", "db_password", "db_password.new"])
        self.assertEqual(self.password.read_text(encoding="utf-8"), "old\n")


if __name__ == "__main__":
    unittest.main()
