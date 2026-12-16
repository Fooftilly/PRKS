"""PRKS reads its database URL from a systemd credential through ``PRKS_DATABASE_URL_FILE`` (E17, #1789).

systemd hands a service its credentials as owner-only files in
``$CREDENTIALS_DIRECTORY``; ``LoadCredentialEncrypted=`` keeps the file
encrypted at rest with the host key or a TPM. PRKS needs no code for this:
the unit points ``PRKS_DATABASE_URL_FILE`` at ``%d/<name>``. These tests
install ``migrate`` as a unit file, because systemd expands ``%d`` only when
it loads a unit file (``systemd-run -p`` passes it unchanged). They need
systemd as PID 1 and password-free ``sudo`` (a GitHub-hosted runner). They
install system units and can create the host credential key, a change cleanup
cannot undo, so they run only with ``PRKS_REQUIRE_SYSTEMD_CREDENTIALS=1``
(the CI PostgreSQL step), where a missing prerequisite is a failure.
"""

from __future__ import annotations

import getpass
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

from tests.pg import credential_probe
from tests.pg.harness import get_harness

ROOT = Path(__file__).resolve().parents[2]
CREDENTIAL = "prks-database-url"
REQUIRED = os.environ.get("PRKS_REQUIRE_SYSTEMD_CREDENTIALS") == "1"

PROBE = Path(__file__).with_name("credential_probe.py")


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
        if not REQUIRED:
            raise unittest.SkipTest("changes the host; set PRKS_REQUIRE_SYSTEMD_CREDENTIALS=1 to run")
        reason = _systemd_ready()
        if reason:
            raise AssertionError(f"PRKS_REQUIRE_SYSTEMD_CREDENTIALS=1, but {reason}")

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
        status, output = self.run_unit(credential, str(PROBE))
        self.assertEqual(status, 0, output)
        facts = json.loads(output.strip().splitlines()[-1])
        self.assertEqual(facts, {
            "in_credentials_directory": True,
            "readable": True,
            "readers_are_the_service": True,
            "other_can_read": False,
            "writable": False,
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


class CredentialProbeTests(unittest.TestCase):
    """The probe finds what it must report as a failure."""

    def setUp(self) -> None:
        work = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, work, True)
        self.path = os.path.join(work, CREDENTIAL)
        self.url = "host=db dbname=prks user=prks password=synthetic-password-1234"
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write(self.url + "\n")

    def test_the_password_alone_in_the_environment_is_found(self) -> None:
        self.assertTrue(credential_probe.secret_in(b"PGPASSWORD=synthetic-password-1234\0", self.url))
        self.assertTrue(credential_probe.secret_in(b"URL=" + self.url.encode() + b"\0", self.url))
        self.assertFalse(credential_probe.secret_in(b"PRKS_DATABASE_URL_FILE=/run/x\0", self.url))

    def test_a_file_others_can_read_or_anyone_can_write_is_found(self) -> None:
        os.chmod(self.path, 0o400)
        seen = credential_probe.access(self.path)
        self.assertEqual((seen["other"], seen["writable"]), (False, False))
        os.chmod(self.path, 0o404)
        self.assertTrue(credential_probe.access(self.path)["other"])
        os.chmod(self.path, 0o420)
        self.assertTrue(credential_probe.access(self.path)["writable"])

    @unittest.skipUnless(shutil.which("setfacl"), "setfacl is missing")
    def test_a_named_user_in_the_access_acl_is_a_reader(self) -> None:
        os.chmod(self.path, 0o400)
        stranger = 65533
        done = subprocess.run(["setfacl", "-m", f"u:{stranger}:r", self.path], capture_output=True, text=True)
        if done.returncode != 0:
            self.skipTest("the file system has no ACL support")
        self.assertIn(stranger, credential_probe.access(self.path)["users"])
        subprocess.run(["setfacl", "-m", "m::-", self.path], check=True)
        self.assertNotIn(stranger, credential_probe.access(self.path)["users"])

    def test_a_group_read_grant_is_not_the_service_alone(self) -> None:
        os.chmod(self.path, 0o400)
        self.assertTrue(credential_probe.only_user_reads(credential_probe.access(self.path), os.getuid()))
        os.chmod(self.path, 0o440)
        seen = credential_probe.access(self.path)
        self.assertIn(os.stat(self.path).st_gid, seen["groups"])
        self.assertFalse(credential_probe.only_user_reads(seen, os.getuid()))

    @unittest.skipUnless(shutil.which("setfacl"), "setfacl is missing")
    def test_a_named_service_user_acl_without_a_group_grant_is_the_service_alone(self) -> None:
        # systemd's credential files belong to root, which the probe leaves out; this owner reads nothing.
        os.chmod(self.path, 0o000)
        service = 65533
        done = subprocess.run(["setfacl", "-m", f"u:{service}:r,g::-,m::r", self.path], capture_output=True,
                              text=True)
        if done.returncode != 0:
            self.skipTest("the file system has no ACL support")
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o040)
        self.assertTrue(credential_probe.only_user_reads(credential_probe.access(self.path), service))
        subprocess.run(["setfacl", "-m", "g::r", self.path], check=True)
        self.assertFalse(credential_probe.only_user_reads(credential_probe.access(self.path), service))
