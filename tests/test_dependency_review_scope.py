"""Dependency Review: when a scan is needed, and why one did not complete."""

from __future__ import annotations

import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import yaml

from scripts.ci import dependency_review_scope as scope
from scripts.ci import review_gate

ROOT = Path(__file__).resolve().parents[1]
FLOW = """jobs:
  a:
    steps:
      - uses: actions/checkout@{checkout}
      - name: x
        run: echo {word}
"""


class NeedsScanTests(unittest.TestCase):
    def check(self, changed: dict[str, tuple[str | None, str | None]]) -> tuple[bool, str]:
        return scope.needs_scan(changed, lambda p: changed[p][0], lambda p: changed[p][1])

    def test_manifests_and_dockerfile_always_scan(self):
        for path in ("requirements.txt", "requirements-dev.txt", "frontend-app/package-lock.json",
                     "tools/pdf-viewer/package.json", "pyproject.toml", "Dockerfile"):
            with self.subTest(path=path):
                self.assertTrue(self.check({path: ("a", "b")})[0])

    def test_a_workflow_edit_that_keeps_every_reference_needs_no_scan(self):
        before = FLOW.format(checkout="a" * 40, word="one")
        after = FLOW.format(checkout="a" * 40, word="two")
        scan, reason = self.check({".github/workflows/ci.yml": (before, after), "README.md": ("a", "b")})
        self.assertEqual((scan, reason), (False, "workflow changes keep every uses: reference"))

    def test_a_changed_added_or_removed_reference_scans(self):
        old = FLOW.format(checkout="a" * 40, word="x")
        new = FLOW.format(checkout="b" * 40, word="x")
        for before, after in ((old, new), (None, new), (old, None),
                              (old, old + "      - uses: 'owner/tool@v1'\n")):
            with self.subTest(before=before is not None, after=after is not None):
                self.assertTrue(self.check({".github/actions/x/action.yml": (before, after)})[0])

    def test_reference_quoting_and_comments_do_not_matter(self):
        self.assertEqual(scope.uses("  - uses: \"a/b@1\" # v1\n    uses: c/d@2\n"), ["a/b@1", "c/d@2"])


class ScopeGitTests(unittest.TestCase):
    def git(self, root: Path, *args: str) -> str:
        return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout

    def test_the_merge_is_compared_with_its_first_parent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.git(root, "init", "-q", "-b", "master")
            self.git(root, "config", "user.email", "ci@example.invalid")
            self.git(root, "config", "user.name", "ci")
            flow = root / ".github/workflows/ci.yml"
            flow.parent.mkdir(parents=True)
            flow.write_text(FLOW.format(checkout="a" * 40, word="one"))
            self.git(root, "add", "-A")
            self.git(root, "commit", "-q", "-m", "base")
            self.git(root, "checkout", "-q", "-b", "pr")
            flow.write_text(FLOW.format(checkout="a" * 40, word="two"))
            self.git(root, "commit", "-q", "-am", "edit")
            self.git(root, "checkout", "-q", "master")
            self.git(root, "merge", "-q", "--no-ff", "-m", "merge", "pr")

            def git(*args: str) -> str | None:
                result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True)
                return None if result.returncode else result.stdout

            self.assertFalse(scope.scope(git)[0])
            self.git(root, "reset", "-q", "--hard", "HEAD^2")
            self.assertEqual(scope.scope(git), (True, "the checkout is not a merge with its base, so the scan runs"))
            self.assertTrue(scope.scope(lambda *args: None)[0])


class _Answer(io.BytesIO):
    def __init__(self, payload: Any) -> None:
        super().__init__(json.dumps(payload).encode())


class QuotaTests(unittest.TestCase):
    def test_a_spent_quota_is_named_and_an_unreadable_one_lets_the_scan_try(self):
        def answer(remaining: int):
            core = {"remaining": remaining, "limit": 1000, "reset": 1_800_000_000, "used": 1000 - remaining}
            return lambda request, timeout: _Answer({"resources": {"core": core}})

        self.assertEqual(scope.quota_state(lambda: scope.rate_limit("t", "https://api.github.com", answer(500)))[0],
                         True)
        enough, text = scope.quota_state(lambda: scope.rate_limit("t", "https://api.github.com", answer(3)))
        self.assertFalse(enough)
        self.assertIn("3 of 1000 core requests left", text)

        def down(request: Any, timeout: float) -> Any:
            raise OSError("down")

        self.assertTrue(scope.quota_state(lambda: scope.rate_limit("t", "https://api.github.com", down))[0])
        broken = lambda request, timeout: _Answer({"resources": {"core": {"remaining": "x"}}})  # noqa: E731
        self.assertTrue(scope.quota_state(lambda: scope.rate_limit("t", "https://api.github.com", broken))[0])
        with self.assertRaises(ValueError):
            scope.rate_limit("t", "http://api.example")


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        flow = yaml.safe_load((ROOT / ".github/workflows/dependency-review.yml").read_text(encoding="utf-8"))
        self.steps = {step["name"]: step for step in flow["jobs"]["dependency-review"]["steps"]}

    def test_an_incomplete_scan_never_passes(self):
        review = self.steps["Review dependency changes"]
        self.assertIs(review["with"]["warn-only"], True)
        self.assertNotIn("continue-on-error", review)
        self.assertIn("steps.quota.outputs.enough == 'true'", review["if"])
        named = " ".join(self.steps["Name why the scan did not complete"]["if"].split())
        self.assertIn("steps.quota.outputs.enough != 'true' || steps.review.outcome == 'failure'", named)
        for name in (review_gate.QUOTA_STEP, "Dependency review could not complete"):
            self.assertIn("exit 1", self.steps[name]["run"])

    def test_the_resume_retries_exactly_the_quota_step(self):
        self.assertIn(review_gate.QUOTA_STEP, self.steps)
        self.assertLessEqual(review_gate.QUOTA_FAILED_STEPS, set(self.steps))
        self.assertIn(".github/workflows/dependency-review.yml", review_gate.QUOTA_RETRY_WORKFLOWS)


if __name__ == "__main__":
    unittest.main()
