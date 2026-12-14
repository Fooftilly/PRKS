"""``scripts/rotate-db-password``: its Python steps, run as the script runs them (``python -I -c``)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import subprocess
import sys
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


if __name__ == "__main__":
    unittest.main()
