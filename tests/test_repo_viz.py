"""Source-only checks for the optional visualization tool (no external analyzers)."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts import repo_viz


class RepoVizTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root / "source"
        self.source.mkdir()
        self.env = repo_viz.tool_env(self.root)

    def put(self, path, text):
        file = self.source / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def init_source(self):
        def git(*args):
            subprocess.run(["git", "-C", str(self.source), *args], check=True,
                           capture_output=True, env=self.env)
        git("init", "-b", "master")
        git("config", "user.name", "Fixture")
        git("config", "user.email", "fixture@example.test")
        git("config", "core.hooksPath", "/dev/null")
        git("config", "commit.gpgsign", "false")
        git("remote", "add", "origin", repo_viz.REPO + ".git")
        self.put(".gitignore", "/data/\n")
        self.put("backend/db/schema/001.sql", "-- fixture\n")
        git("add", ".")
        git("commit", "-m", "fixture")

    def test_clean_checkout_and_ignored_library_refusal(self):
        self.init_source()
        source, sha, tracked = repo_viz.ensure_source(self.root, self.env, True)
        self.assertEqual(source, self.source)
        self.assertRegex(sha, r"^[a-f0-9]{40}$")
        self.assertIn("backend/db/schema/001.sql", tracked)
        self.put("data/private.pdf", "synthetic")
        with self.assertRaises(repo_viz.VizError):
            repo_viz.ensure_source(self.root, self.env, True)
        self.assertTrue((self.source / "data/private.pdf").exists())

    def test_model_uses_source_revision_and_refuses_missing_links(self):
        prefix = repo_viz.MODEL.as_posix()
        self.put(prefix + "/workspace.dsl", 'url "' + repo_viz.REPO + '/tree/@REVISION@/backend/db"\n')
        self.put(prefix + "/documentation/01.md", "# Test @REVISION@\n")
        self.put(prefix + "/decisions/0001.md", "# Decision\n")
        self.put("backend/db/schema/001.sql", "-- fixture\n")
        tracked = {p.relative_to(self.source).as_posix() for p in self.source.rglob("*") if p.is_file()}
        stage = self.root / "stage"
        stage.mkdir()
        sha = "a" * 40
        repo_viz.render_model(self.source, stage, sha, tracked)
        self.assertIn(sha, (stage / "workspace.dsl").read_text())
        self.assertIn(sha, (stage / "documentation/01.md").read_text())
        self.assertIn("001.sql", (stage / "documentation/99-source-inventory.md").read_text())
        with self.assertRaises(repo_viz.VizError):
            repo_viz.render_model(self.source, stage, sha, tracked - {"backend/db/schema/001.sql"})

    def test_failed_update_preserves_previous_report_and_other_tools(self):
        self.init_source()
        def generate(root, source, stage, sha, tracked, target, env):
            (stage / "revision.txt").write_text(sha)
        with patch.object(repo_viz, "generate", side_effect=generate):
            repo_viz.update(self.root, self.env, "codecharta", True)
            previous = (self.root / "reports/codecharta/latest").resolve()
            repo_viz.update(self.root, self.env, "structurizr", True)
            self.assertEqual((self.root / "reports/codecharta/latest").resolve(), previous)
        with patch.object(repo_viz, "generate", side_effect=repo_viz.VizError("fixture failure")):
            with self.assertRaises(repo_viz.VizError):
                repo_viz.update(self.root, self.env, "codecharta", True)
        self.assertEqual((self.root / "reports/codecharta/latest").resolve(), previous)
        self.assertTrue((previous / "revision.txt").is_file())

    def test_analysis_environment_does_not_forward_credentials(self):
        with patch.dict(os.environ, {"PRKS_DATABASE_URL": "synthetic", "GH_TOKEN": "synthetic"}):
            env = repo_viz.tool_env(self.root)
        self.assertNotIn("PRKS_DATABASE_URL", env)
        self.assertNotIn("GH_TOKEN", env)


if __name__ == "__main__":
    unittest.main()
