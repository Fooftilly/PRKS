"""PRKS reads its database URL from a systemd credential through ``PRKS_DATABASE_URL_FILE`` (E17, #1789).

systemd hands a service its credentials as owner-only files in
``$CREDENTIALS_DIRECTORY``; ``LoadCredentialEncrypted=`` keeps the file
encrypted at rest with the host key or a TPM. PRKS needs no code for this:
the unit points ``PRKS_DATABASE_URL_FILE`` at ``%d/<name>``. These tests
install ``migrate`` as a unit file, because systemd expands ``%d`` only when
it loads a unit file (``systemd-run -p`` passes it unchanged). They need
systemd as PID 1 and password-free ``sudo`` (a GitHub-hosted runner).
Elsewhere they skip, unless ``PRKS_REQUIRE_SYSTEMD_CREDENTIALS=1`` makes a
missing systemd a failure.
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
import uuid
from pathlib import Path

from tests.pg.harness import get_harness

ROOT = Path(__file__).resolve().parents[2]
CREDENTIAL = "prks-database-url"
REQUIRED = os.environ.get("PRKS_REQUIRE_SYSTEMD_CREDENTIALS") == "1"

_PROBE = r"""
import json, os, stat
path = os.environ["PRKS_DATABASE_URL_FILE"]
st = os.stat(path)
with open(path, encoding="utf-8") as handle:
    secret = handle.read().strip()
environ = open("/proc/self/environ", "rb").read().decode("utf-8", "replace")
print(json.dumps({
    "in_credentials_directory": os.path.dirname(path) == os.environ.get("CREDENTIALS_DIRECTORY"),
    "other_bits": stat.S_IMODE(st.st_mode) & 0o007,
    "write_bits": stat.S_IMODE(st.st_mode) & 0o222,
    "owner_or_group_is_the_service": st.st_uid == os.getuid() or st.st_gid == os.getgid(),
    "readable": os.access(path, os.R_OK),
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


def _unit_word(word: str) -> str:
    """``word`` as one ``ExecStart=`` argument: quoted, with specifiers and variables left unexpanded."""
    escaped = word.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$")
    return f'"{escaped}"'


def _remove_unit(name: str, target: str) -> None:
    subprocess.run(["sudo", "-n", "systemctl", "stop", name], capture_output=True, timeout=60)
    subprocess.run(["sudo", "-n", "systemctl", "reset-failed", name], capture_output=True, timeout=60)
    subprocess.run(["sudo", "-n", "rm", "-f", target], check=True, timeout=60)
    subprocess.run(["sudo", "-n", "systemctl", "daemon-reload"], check=True, timeout=60)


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
        self.work = Path(work)
        self.plain = self.work / "database-url"
        self.plain.write_text(self.url + "\n", encoding="utf-8")
        os.chmod(self.plain, 0o600)
        (self.work / "root").mkdir()
        (self.work / "probe.py").write_text(_PROBE, encoding="utf-8")

    def run_unit(self, credential: str, *argv: str) -> tuple[int, str]:
        """Run ``argv`` with ``sys.executable`` as a unit file service; its exit status and output."""
        name = f"prks-credential-test-{uuid.uuid4().hex}.service"
        output = self.work / "output"
        unit = "\n".join([
            "[Service]",
            "Type=oneshot",
            "RemainAfterExit=yes",
            f"User={getpass.getuser()}",
            f"WorkingDirectory={ROOT}",
            credential,
            f"Environment=PRKS_DATABASE_URL_FILE=%d/{CREDENTIAL}",
            f"Environment=PRKS_STORAGE={self.work / 'root'}",
            f"Environment=PATH={os.environ['PATH']}",
            "Environment=HOME=/tmp",
            f"StandardOutput=truncate:{output}",
            "StandardError=inherit",
            "ExecStart=" + " ".join(_unit_word(word) for word in (sys.executable, *argv)),
            "",
        ])
        draft = self.work / name
        draft.write_text(unit, encoding="utf-8")
        target = f"/run/systemd/system/{name}"
        self.addCleanup(_remove_unit, name, target)
        subprocess.run(["sudo", "-n", "cp", str(draft), target], check=True, timeout=60)
        subprocess.run(["sudo", "-n", "systemctl", "daemon-reload"], check=True, timeout=60)
        subprocess.run(["sudo", "-n", "systemctl", "start", name], capture_output=True, timeout=300)
        status = subprocess.run(
            ["systemctl", "show", "--property=ExecMainStatus", "--value", name],
            capture_output=True, text=True, check=True, timeout=60,
        ).stdout.strip()
        return int(status), output.read_text(encoding="utf-8")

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
        status, output = self.run_unit(credential, "prks_app.py", "migrate", "--testing")
        self.assertEqual(status, 0, output)
        self.assertIn("migrate: schema", output)
        self.assertNotIn(self.password, output)

    def assert_probe(self, credential: str) -> None:
        status, output = self.run_unit(credential, str(self.work / "probe.py"))
        self.assertEqual(status, 0, output)
        facts = json.loads(output.strip().splitlines()[-1])
        self.assertEqual(facts, {
            "in_credentials_directory": True,
            "other_bits": 0,
            "write_bits": 0,
            "owner_or_group_is_the_service": True,
            "readable": True,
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
        status, output = self.run_unit("SetCredential=other:x", "prks_app.py", "migrate", "--testing")
        self.assertEqual(status, 2, output)
        self.assertIn("PRKS_DATABASE_URL_FILE names a file that cannot be read.", output)
