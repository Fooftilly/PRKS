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
        self.source = Path(temp.name).resolve() / "checkout"
        self.source.mkdir()
        self.root = self.source / ".repo-viz"
        self.root.mkdir()
        self.env = repo_viz.tool_env(self.root)

    def put(self, path, text):
        file = self.source / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.source), *args], check=True,
                              capture_output=True, env=self.env).stdout

    def init_source(self):
        self.git("init", "-b", "master")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.test")
        self.git("config", "core.hooksPath", "/dev/null")
        self.git("config", "commit.gpgsign", "false")
        self.put(".gitignore", "/data/\n/.venv/\n/.repo-viz/\n/.env\n")
        self.put("backend/db/schema/001.sql", "-- fixture\n")
        self.git("add", ".")
        self.git("commit", "-m", "fixture")

    def test_snapshot_reads_committed_files_and_history_without_touching_checkout(self):
        self.init_source()
        self.put("backend/db/schema/001.sql", "-- second commit\n")
        self.git("add", "backend/db/schema/001.sql")
        self.git("commit", "-m", "second")
        self.put("backend/db/schema/001.sql", "-- dirty change\n")
        self.put("data/private.pdf", "synthetic")
        self.put(".env", "synthetic secret")
        self.put(".venv/private.txt", "synthetic")
        self.put(".repo-viz/old-report.json", "synthetic")
        self.put("untracked.txt", "synthetic")
        original = self.git("status", "--porcelain=v1")
        with repo_viz.source_snapshot(self.source, self.env) as (source, sha, tracked):
            self.assertNotEqual(source, self.source)
            self.assertEqual(sha, self.git("rev-parse", "HEAD").decode().strip())
            self.assertIn("backend/db/schema/001.sql", tracked)
            self.assertEqual((source / "backend/db/schema/001.sql").read_text(), "-- second commit\n")
            self.assertEqual(repo_viz.git_text(source, self.env, "rev-list", "--count", "HEAD"), "2")
            for path in ("data", ".env", ".venv", ".repo-viz", "untracked.txt"):
                self.assertFalse((source / path).exists())
        self.assertFalse(source.exists())
        self.assertEqual(self.git("status", "--porcelain=v1"), original)
        self.assertEqual((self.source / "backend/db/schema/001.sql").read_text(), "-- dirty change\n")
        self.assertTrue((self.source / "data/private.pdf").exists())

    def test_snapshot_refuses_committed_runtime_data(self):
        self.init_source()
        self.put("data/private.pdf", "synthetic")
        self.git("add", "-f", "data/private.pdf")
        self.git("commit", "-m", "invalid fixture")
        with self.assertRaisesRegex(repo_viz.VizError, "Refusing to analyze committed"):
            with repo_viz.source_snapshot(self.source, self.env):
                self.fail("Private data must not be copied")

    def test_snapshot_refuses_committed_symlinks(self):
        self.init_source()
        (self.source / "link").symlink_to("backend/db/schema/001.sql")
        self.git("add", "link")
        self.git("commit", "-m", "invalid fixture")
        with self.assertRaisesRegex(repo_viz.VizError, "ordinary tracked files"):
            with repo_viz.source_snapshot(self.source, self.env):
                self.fail("Symlinks must not be copied")

    def test_snapshot_refuses_analyzer_changes_and_cleans_up(self):
        self.init_source()
        with self.assertRaisesRegex(repo_viz.VizError, "changed the source snapshot"):
            with repo_viz.source_snapshot(self.source, self.env) as (source, sha, tracked):
                (source / "backend/db/schema/001.sql").write_text("unexpected change")
                repo_viz.check_snapshot(source, sha, self.env, tracked)
        self.assertFalse(source.exists())
        self.assertEqual((self.source / "backend/db/schema/001.sql").read_text(), "-- fixture\n")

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
            repo_viz.update(self.source, self.root, self.env, "codecharta")
            previous = (self.root / "reports/codecharta/latest").resolve()
            repo_viz.update(self.source, self.root, self.env, "structurizr")
            self.assertEqual((self.root / "reports/codecharta/latest").resolve(), previous)
        with patch.object(repo_viz, "generate", side_effect=repo_viz.VizError("fixture failure")):
            with self.assertRaises(repo_viz.VizError):
                repo_viz.update(self.source, self.root, self.env, "codecharta")
        self.assertEqual((self.root / "reports/codecharta/latest").resolve(), previous)
        self.assertTrue((previous / "revision.txt").is_file())

    def test_analysis_environment_does_not_forward_credentials(self):
        with patch.dict(os.environ, {"PRKS_DATABASE_URL": "synthetic", "GH_TOKEN": "synthetic"}):
            env = repo_viz.tool_env(self.root)
        self.assertNotIn("PRKS_DATABASE_URL", env)
        self.assertNotIn("GH_TOKEN", env)


if __name__ == "__main__":
    unittest.main()
