"""Dependency Review: when a scan is needed, and why one did not complete."""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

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
        text = "jobs:\n  a:\n    steps:\n      - uses: \"a/b@1\" # v1\n      - uses: c/d@2\n"
        self.assertEqual(scope.uses(text), ["a/b@1", "c/d@2"])

    def test_every_yaml_spelling_of_uses_is_read(self):
        spellings = (
            "jobs:\n  a:\n    steps:\n      - \"uses\": a/b@{v}\n",
            "jobs:\n  a:\n    steps:\n      - 'uses': a/b@{v}\n",
            "jobs: {{a: {{steps: [{{uses: a/b@{v}}}]}}}}\n",
            "jobs:\n  a:\n    uses: ./.github/workflows/x.yml@{v}\n",
        )
        for text in spellings:
            with self.subTest(text=text):
                self.assertTrue(self.check({".github/workflows/ci.yml": (text.format(v=1), text.format(v=2))})[0])
                self.assertFalse(self.check({".github/workflows/ci.yml": (text.format(v=1), text.format(v=1))})[0])

    def test_a_uses_key_outside_a_job_or_step_is_not_a_reference(self):
        before = "jobs:\n  a:\n    env:\n      uses: actions/checkout@v7\n    steps:\n      - run: echo\n"
        after = "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v7\n      - run: echo\n"
        self.assertEqual(scope.uses(before), [])
        self.assertTrue(self.check({".github/workflows/ci.yml": (before, after)})[0])

    def test_action_steps_and_images_are_references(self):
        composite = "runs:\n  using: composite\n  steps:\n    - uses: a/b@{v}\n"
        docker = "runs:\n  using: docker\n  image: docker://alpine:{v}\n"
        for text in (composite, docker):
            with self.subTest(text=text):
                self.assertTrue(self.check({".github/actions/x/action.yml": (text.format(v=1), text.format(v=2))})[0])

    def test_an_unknown_shape_scans(self):
        for text in ("- a\n", "jobs: [a]\n", "jobs:\n  a:\n    steps: x\n", "runs: x\n"):
            with self.subTest(text=text):
                self.assertTrue(self.check({".github/workflows/ci.yml": ("jobs: {}\n", text)})[0])

    def test_a_workflow_that_does_not_parse_scans(self):
        scan, reason = self.check({".github/workflows/ci.yml": ("jobs: [", "jobs: [")})
        self.assertTrue(scan)
        self.assertIn("does not parse", reason)

    def test_without_a_yaml_parser_a_changed_workflow_scans(self):
        with mock.patch.dict(sys.modules, {"yaml": None}):
            scan, reason = self.check({".github/workflows/ci.yml": ("a: 1\n", "a: 2\n")})
        self.assertEqual((scan, reason), (True, ".github/workflows/ci.yml: no YAML parser, so the scan runs"))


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


class IncompleteTests(unittest.TestCase):
    @staticmethod
    def quota(remaining: int) -> Any:
        return lambda: {"remaining": remaining, "limit": 1000, "reset": 1_800_000_000}

    def test_the_quota_checks_stop_is_kept_even_after_the_quota_renews(self):
        def renewed() -> dict[str, Any]:
            raise AssertionError("a stopped scan needs no second quota read")

        self.assertEqual(scope.incomplete(True, 1, renewed)[0], "quota")
        self.assertEqual(scope.incomplete(True, 3, renewed)[0], "quota")

    def test_a_failed_scan_on_a_spent_quota_is_retried(self):
        self.assertEqual(scope.incomplete(False, 2, self.quota(3))[0], "quota")

    def test_a_failed_scan_with_quota_left_is_retried_once(self):
        reason, text = scope.incomplete(False, 1, self.quota(900))
        self.assertEqual(reason, "quota")
        self.assertIn("secondary rate limit", text)
        self.assertEqual(scope.incomplete(False, 2, self.quota(900))[0], "other")

    def test_an_unreadable_quota_after_a_failed_retry_is_other(self):
        def down() -> dict[str, Any]:
            raise OSError("down")

        self.assertEqual(scope.incomplete(False, 2, down)[0], "other")

    def test_the_step_passes_the_quota_checks_answer(self):
        flow = yaml.safe_load((ROOT / ".github/workflows/dependency-review.yml").read_text(encoding="utf-8"))
        step = next(s for s in flow["jobs"]["dependency-review"]["steps"] if s.get("id") == "incomplete")
        self.assertEqual(step["env"]["QUOTA_ENOUGH"], "${{ steps.quota.outputs.enough }}")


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
        # A failed scope step is its own failure, never a spent quota.
        self.assertIn("steps.scope.outcome == 'success'", named)
        for name in (review_gate.QUOTA_STEP, "Dependency review could not complete"):
            self.assertIn("exit 1", self.steps[name]["run"])

    def test_the_resume_retries_exactly_the_quota_step(self):
        self.assertIn(review_gate.QUOTA_STEP, self.steps)
        self.assertLessEqual(review_gate.QUOTA_FAILED_STEPS, set(self.steps))
        self.assertIn(".github/workflows/dependency-review.yml", review_gate.QUOTA_RETRY_WORKFLOWS)


if __name__ == "__main__":
    unittest.main()
