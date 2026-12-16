"""PRKS reads its database URL from a systemd credential through ``PRKS_DATABASE_URL_FILE`` (E17, #1789).

systemd hands a service its credentials as owner-only files in
``$CREDENTIALS_DIRECTORY``; ``LoadCredentialEncrypted=`` keeps the file
encrypted at rest with the host key or a TPM. PRKS needs no code for this:
the unit points ``PRKS_DATABASE_URL_FILE`` at ``%d/<name>``. These tests run
``migrate`` as a transient unit, so they need systemd as PID 1 and
password-free ``sudo`` (a GitHub-hosted runner). Elsewhere they skip, unless
``PRKS_REQUIRE_SYSTEMD_CREDENTIALS=1`` makes a missing systemd a failure.
"""

from __future__ import annotations

import getpass
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests.pg.harness import get_harness

ROOT = Path(__file__).resolve().parents[2]
CREDENTIAL = "prks-database-url"
REQUIRED = os.environ.get("PRKS_REQUIRE_SYSTEMD_CREDENTIALS") == "1"

_PROBE = r"""
import json, os, stat, sys
path = os.environ["PRKS_DATABASE_URL_FILE"]
st = os.stat(path)
secret = sys.argv[1]
environ = open("/proc/self/environ", "rb").read().decode("utf-8", "replace")
print(json.dumps({
    "in_credentials_directory": os.path.dirname(path) == os.environ.get("CREDENTIALS_DIRECTORY"),
    "group_or_other_bits": stat.S_IMODE(st.st_mode) & 0o077,
    "owner_writable": bool(st.st_mode & stat.S_IWUSR),
    "owned_by_service_user": st.st_uid == os.getuid(),
    "secret_in_environment": secret in environ,
}))
"""


def _systemd_ready() -> str:
    """Why transient units cannot run here, or '' when they can."""
    if not os.path.isdir("/run/systemd/system"):
        return "systemd is not PID 1"
    for tool in ("sudo", "systemd-run", "systemd-creds"):
        if shutil.which(tool) is None:
            return f"{tool} is missing"
    if subprocess.run(["sudo", "-n", "true"], capture_output=True).returncode != 0:
        return "sudo needs a password"
    return ""


class SystemdCredentialTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        reason = _systemd_ready()
        if reason:
            if REQUIRED:
                raise AssertionError(f"PRKS_REQUIRE_SYSTEMD_CREDENTIALS=1, but {reason}")
            raise unittest.SkipTest(reason)

    def setUp(self) -> None:
        self.harness = get_harness()
        self.name = self.harness.create_database("sdcred")
        self.addCleanup(self.harness.drop_database, self.name)
        self.url = self.harness.owner_conninfo(self.name)
        self.password = self.url.rsplit("password=", 1)[1].split()[0]
        work = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, work, True)
        os.chmod(work, 0o755)
        self.work = Path(work)
        self.plain = self.work / "database-url"
        self.plain.write_text(self.url + "\n", encoding="utf-8")
        os.chmod(self.plain, 0o600)
        (self.work / "root").mkdir()

    def run_unit(self, credential: str, *argv: str) -> subprocess.CompletedProcess[str]:
        command = [
            "sudo", "-n", "systemd-run", "--wait", "--pipe", "--collect", "--quiet",
            f"--uid={getpass.getuser()}",
            f"--working-directory={ROOT}",
            "-p", credential,
            "-p", f"Environment=PRKS_DATABASE_URL_FILE=%d/{CREDENTIAL}",
            "-p", f"Environment=PRKS_STORAGE={self.work / 'root'}",
            "-p", f"Environment=PATH={os.environ['PATH']}",
            "-p", "Environment=HOME=/tmp",
            "--", sys.executable, *argv,
        ]
        return subprocess.run(command, capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL)

    def encrypted(self) -> Path:
        sealed = self.work / "database-url.cred"
        done = subprocess.run(
            ["sudo", "-n", "systemd-creds", "encrypt", f"--name={CREDENTIAL}", str(self.plain), str(sealed)],
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        subprocess.run(["sudo", "-n", "chmod", "0644", str(sealed)], check=True)
        self.assertNotIn(self.password.encode(), sealed.read_bytes())
        return sealed

    def assert_migrates(self, credential: str) -> None:
        done = self.run_unit(credential, "prks_app.py", "migrate", "--testing")
        output = done.stdout + done.stderr
        self.assertEqual(done.returncode, 0, output)
        self.assertIn("migrate: schema", output)
        self.assertNotIn(self.password, output)

    def assert_probe(self, credential: str) -> None:
        done = self.run_unit(credential, "-c", _PROBE, self.password)
        self.assertEqual(done.returncode, 0, done.stderr)
        facts = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertEqual(facts, {
            "in_credentials_directory": True,
            "group_or_other_bits": 0,
            "owner_writable": False,
            "owned_by_service_user": True,
            "secret_in_environment": False,
        })

    def test_migrate_reads_the_url_from_a_plain_credential(self) -> None:
        credential = f"LoadCredential={CREDENTIAL}:{self.plain}"
        self.assert_migrates(credential)
        self.assert_probe(credential)

    def test_migrate_reads_the_url_from_an_encrypted_credential(self) -> None:
        credential = f"LoadCredentialEncrypted={CREDENTIAL}:{self.encrypted()}"
        self.assert_migrates(credential)
        self.assert_probe(credential)

    def test_a_missing_credential_stops_the_start_without_a_fallback(self) -> None:
        done = self.run_unit("SetCredential=other:x", "prks_app.py", "migrate", "--testing")
        self.assertEqual(done.returncode, 2, done.stdout + done.stderr)
        self.assertIn("PRKS_DATABASE_URL_FILE names a file that cannot be read.", done.stdout + done.stderr)


if __name__ == "__main__":
    unittest.main()
