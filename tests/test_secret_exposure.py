"""Backend secrets stay out of logs, Settings, source control and build artifacts (13.3.1, E17, #1789).

A database password is the only backend secret PRKS reads as a value; the
TLS key and the bootstrap token are files it opens. Each check plants a
canary password and looks for it where an operator or a member could read.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from backend.api import deployment

ROOT = Path(__file__).resolve().parents[1]
CANARY = "CANARY-secret-5d1e9b"


def _files_text(root: Path) -> str:
    texts = []
    for path in root.rglob("*"):
        if path.is_file():
            texts.append(path.read_bytes().decode("utf-8", "replace"))
    return "\n".join(texts)


class StartOutputTests(unittest.TestCase):
    """A start that fails on its database URL names the problem, never the password."""

    # (URL, a phrase of the refusal that this URL must reach)
    URLS = {
        "closed port": (f"postgresql://prks:{CANARY}@127.0.0.1:1/prks", "Cannot connect to the database."),
        "unparsable URI": (f"postgresql://prks:{CANARY}@127.0.0.1:1/prks?bogus_option=1",
                           "The database URL cannot be parsed."),
        "unparsable keywords": (f"host=127.0.0.1 port=1 user=prks password={CANARY} dbname=prks bogus_option=1",
                                "The database URL cannot be parsed."),
        "remote without verify-full": (f"postgresql://prks:{CANARY}@db.example.invalid/prks",
                                       "names a database host other than db"),
    }

    def run_role(self, role: str, url: str, refusal: str, *, as_file: bool) -> None:
        with tempfile.TemporaryDirectory() as work:
            env = {"PATH": os.environ.get("PATH", ""), "HOME": work, "PRKS_STORAGE": os.path.join(work, "root")}
            if as_file:
                path = os.path.join(work, "database-url")
                with open(path, "w", encoding="utf-8") as handle:
                    handle.write(url + "\n")
                os.chmod(path, 0o600)
                env["PRKS_DATABASE_URL_FILE"] = path
            else:
                env["PRKS_DATABASE_URL"] = url
            done = subprocess.run([sys.executable, "prks_app.py", role, "--testing"], cwd=ROOT, env=env,
                                  capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL)
            output = done.stdout + done.stderr
            self.assertEqual(done.returncode, 2, output)
            self.assertIn(refusal, output)
            self.assertNotIn(CANARY, output)
            self.assertNotIn(CANARY, _files_text(Path(work) / "root") if (Path(work) / "root").exists() else "")

    def test_no_refused_start_prints_the_password(self) -> None:
        for label, (url, refusal) in self.URLS.items():
            for role in ("migrate", "worker"):
                for as_file in (True, False):
                    with self.subTest(url=label, role=role, as_file=as_file):
                        self.run_role(role, url, refusal, as_file=as_file)


class SettingsViewTests(unittest.TestCase):
    def test_the_deployment_view_shows_that_a_secret_is_set_but_never_its_value_or_path(self) -> None:
        environ = {
            "PRKS_DATABASE_URL": f"postgresql://prks:{CANARY}@db/prks",
            "PRKS_TESTING_OWNER_DATABASE_URL": f"postgresql://prks_owner:{CANARY}@db/prks",
            "PRKS_DATABASE_URL_FILE": f"/run/credentials/prks.service/{CANARY}",
            "PRKS_TLS_KEY_FILE": f"/etc/prks/{CANARY}.key",
            "PRKS_BOOTSTRAP_TOKEN_FILE": f"/etc/prks/{CANARY}.token",
        }
        text = json.dumps(deployment.body(environ))
        self.assertNotIn(CANARY, text)
        for key in environ:
            self.assertIn(key, text)


class RepositoryTests(unittest.TestCase):
    SECRET_PATHS = ("secrets/db_password", "secrets/db_owner_password", "secrets/db_admin_password",
                    "secrets/database_url", "secrets/owner_database_url", ".env")

    def git(self, *argv: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["git", *argv], cwd=ROOT, capture_output=True, text=True, check=False)

    def test_git_ignores_the_default_secret_files_and_tracks_none(self) -> None:
        if self.git("rev-parse", "--is-inside-work-tree").returncode != 0:
            self.skipTest("not a Git checkout")
        for path in self.SECRET_PATHS:
            with self.subTest(path=path):
                self.assertEqual(self.git("check-ignore", "-q", "--no-index", path).returncode, 0)
        self.assertEqual(self.git("ls-files", "--", "secrets", ".env").stdout, "")

    def test_the_build_context_leaves_out_the_secret_files(self) -> None:
        lines = {line.strip() for line in (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()}
        self.assertTrue({"secrets/", ".env"} <= lines)

    def test_the_image_copies_named_sources_only(self) -> None:
        sources = []
        for line in (ROOT / "Dockerfile").read_text(encoding="utf-8").splitlines():
            match = re.match(r"\s*COPY\s+(?!--from)(.+)\s+\S+\s*$", line)
            if match:
                sources.extend(match.group(1).split())
        self.assertTrue(sources)
        for source in sources:
            with self.subTest(source=source):
                self.assertNotIn(source, (".", "./", "secrets", "secrets/", ".env"))

    def test_the_release_archive_holds_tracked_files_only(self) -> None:
        workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertRegex(workflow, r"git archive --format=tar\.gz .*\"\$SHA\"")


if __name__ == "__main__":
    unittest.main()
