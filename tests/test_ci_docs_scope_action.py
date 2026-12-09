"""The shared docs-only classifier action (#643) fails closed and is the only classifier."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
ACTION = ROOT / ".github/actions/docs-scope"
USES = "./.github/actions/docs-scope"


def _workflow_paths(directory: Path) -> list[Path]:
    return sorted([*directory.glob("*.yml"), *directory.glob("*.yaml")])


def _git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout.strip()


class DocsScopeActionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def _repo(self, changed: str) -> tuple[Path, str]:
        repo = Path(tempfile.mkdtemp(dir=self.tmp))
        (repo / "scripts/ci").mkdir(parents=True)
        shutil.copy(ROOT / "scripts/ci/docs_only.py", repo / "scripts/ci/docs_only.py")
        (repo / "docs").mkdir()
        (repo / "docs/guide.md").write_text("# Guide\n", encoding="utf-8")
        (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
        _git(repo, "init", "-q", "-b", "master")
        _git(repo, "-c", "user.email=t@e", "-c", "user.name=t", "add", ".")
        _git(repo, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "base")
        base = _git(repo, "rev-parse", "HEAD")
        _git(repo, "remote", "add", "origin", str(repo))
        with open(repo / changed, "a", encoding="utf-8") as handle:
            handle.write("more\n")
        _git(repo, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qam", "change")
        return repo, base

    def _classify(self, repo: Path, event: str, base: str, scope: str = "docs") -> str:
        output = self.tmp / "output"
        output.write_text("", encoding="utf-8")
        env = dict(os.environ, PRKS_EVENT_NAME=event, PRKS_PR_BASE_SHA=base, PRKS_SCOPE=scope,
                   GITHUB_OUTPUT=str(output), GITHUB_EVENT_PATH=str(self.tmp / "no-event.json"))
        shim = self.tmp / "bin"
        shim.mkdir(exist_ok=True)
        python = shim / "python"
        if not python.exists():
            python.symlink_to(shutil.which("python3") or "python3")
        env["PATH"] = f"{shim}{os.pathsep}{env['PATH']}"
        subprocess.run(["bash", str(ACTION / "classify.sh")], cwd=repo, env=env, check=True,
                       capture_output=True, text=True)
        return output.read_text(encoding="utf-8")

    def test_a_markdown_only_pull_request_is_docs_only(self) -> None:
        repo, base = self._repo("docs/guide.md")
        self.assertEqual(self._classify(repo, "pull_request", base), "docs_only=true\n")
        self.assertEqual(self._classify(repo, "pull_request", base, "postgres"), "docs_only=true\n")

    def test_anything_else_runs_full_checks(self) -> None:
        repo, base = self._repo("app.py")
        self.assertEqual(self._classify(repo, "pull_request", base), "docs_only=false\n")
        docs, docs_base = self._repo("docs/guide.md")
        for event, sha, scope in (("push", docs_base, "docs"), ("schedule", docs_base, "docs"),
                                  ("pull_request", "not-a-sha", "docs"),
                                  ("pull_request", "0" * 40, "docs"),
                                  ("pull_request", docs_base, "unknown")):
            with self.subTest(event=event, sha=sha, scope=scope):
                self.assertEqual(self._classify(docs, event, sha, scope), "docs_only=false\n")

    def test_the_action_passes_only_the_event_and_the_scope(self) -> None:
        action = yaml.safe_load((ACTION / "action.yml").read_text(encoding="utf-8"))
        self.assertEqual(action["runs"]["using"], "composite")
        self.assertEqual(action["inputs"]["scope"]["default"], "docs")
        self.assertEqual(action["outputs"]["docs_only"]["value"], "${{ steps.classify.outputs.docs_only }}")
        [step] = action["runs"]["steps"]
        self.assertEqual(step["env"], {
            "PRKS_PR_BASE_SHA": "${{ github.event.pull_request.base.sha }}",
            "PRKS_EVENT_NAME": "${{ github.event_name }}",
            "PRKS_SCOPE": "${{ inputs.scope }}",
        })
        self.assertEqual(step["run"], 'bash "$GITHUB_ACTION_PATH/classify.sh"')

    def test_every_workflow_classifies_through_the_action(self) -> None:
        users = []
        for path in _workflow_paths(ROOT / ".github/workflows"):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("scripts/ci/docs_only.py", text, path)
            for job_id, job in (yaml.safe_load(text).get("jobs") or {}).items():
                for step in job.get("steps", []):
                    if step.get("uses") == USES:
                        users.append((path.name, job_id, step.get("with")))
                        # The plan also records the unit job's own scope for Review-aware CI.
                        second = (path.name, job_id, step.get("with")) == (
                            "test-gate.yml", "docs-only-plan", None
                        )
                        self.assertEqual(step["id"], "unit-scope" if second else "docs-scope")
        self.assertEqual(len(users), 10)
        self.assertEqual([u for u in users if u[2]], [("test-gate.yml", "docs-only-plan", {"scope": "postgres"})])

    def _assert_no_write_scoped_local_actions(self, directory: Path) -> None:
        for path in _workflow_paths(directory):
            workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
            inherited_permissions = workflow.get("permissions", {})
            for job_id, job in (workflow.get("jobs") or {}).items():
                permissions = job.get("permissions", inherited_permissions)
                has_write = permissions == "write-all" or (
                    isinstance(permissions, dict)
                    and any(value == "write" for value in permissions.values())
                )
                checked_out = False
                for step in job.get("steps", []):
                    uses = step.get("uses", "")
                    checked_out = checked_out or uses.startswith("actions/checkout@")
                    if has_write and checked_out:
                        self.assertFalse(
                            uses.startswith("./"),
                            f"{path.name}:{job_id} runs checkout-local code with write permissions",
                        )

    def test_write_scoped_jobs_never_run_checkout_local_actions(self) -> None:
        self._assert_no_write_scoped_local_actions(ROOT / ".github/workflows")

    def test_write_permission_guard_checks_both_workflow_extensions(self) -> None:
        for suffix in (".yml", ".yaml"):
            with self.subTest(suffix=suffix):
                directory = Path(tempfile.mkdtemp(dir=self.tmp))
                workflow = directory / f"example{suffix}"
                source = (
                    "permissions: {security-events: write}\n"
                    "jobs:\n"
                    "  audit:\n"
                    "    steps:\n"
                    "      - uses: actions/checkout@pinned\n"
                    "      - uses: ./.github/actions/docs-scope\n"
                )
                workflow.write_text(source, encoding="utf-8")
                with self.assertRaisesRegex(AssertionError, "runs checkout-local code"):
                    self._assert_no_write_scoped_local_actions(directory)
                workflow.write_text(source.replace("security-events: write", "contents: read"),
                                    encoding="utf-8")
                self._assert_no_write_scoped_local_actions(directory)


if __name__ == "__main__":
    unittest.main()
