"""CodeQL publishes results without running checkout-local pull-request code.

Structural guard: parsed YAML job and step declarations and unconditional pinned actions.
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
CODEQL = ROOT / ".github/workflows/codeql.yml"
EXPECTED_STEPS = (
    ("Checkout repository", "actions/checkout"),
    ("Initialize CodeQL", "github/codeql-action/init"),
    ("Perform CodeQL Analysis", "github/codeql-action/analyze"),
)


class CodeQLCIContractTests(unittest.TestCase):
    def _assert_required_context(self, workflow: dict) -> None:
        # PyYAML's YAML 1.1 resolver reads an unquoted "on" key as True.
        events = workflow["on"] if "on" in workflow else workflow[True]
        # No push trigger: master runs come from master-ci.yml after merges.
        self.assertNotIn("push", events)
        for trigger in ("pull_request", "workflow_dispatch", "schedule"):
            self.assertIn(trigger, events)
            event = events[trigger]
            if isinstance(event, dict):
                self.assertNotIn("paths", event)
                self.assertNotIn("paths-ignore", event)
        job = workflow["jobs"]["analyze"]
        self.assertEqual(job["name"], "Analyze ($" + "{{ matrix.language }})")
        self.assertEqual(job["runs-on"], "ubuntu-latest")
        self.assertNotIn("if", job)
        self.assertEqual(job["permissions"]["security-events"], "write")
        self.assertIs(job["strategy"]["fail-fast"], False)
        matrix = job["strategy"]["matrix"]["include"]
        self.assertCountEqual(
            [entry["language"] for entry in matrix],
            ["python", "javascript-typescript", "actions"],
        )
        for entry in matrix:
            self.assertEqual(entry["build-mode"], "none")

    def _assert_pinned_steps(self, workflow: dict) -> None:
        job = workflow["jobs"]["analyze"]
        steps = job["steps"]
        self.assertEqual([step.get("name") for step in steps],
                         [name for name, _action in EXPECTED_STEPS])
        for step, (name, action) in zip(steps, EXPECTED_STEPS, strict=True):
            self.assertNotIn("if", step, name)
            self.assertNotIn("run", step, name)
            self.assertRegex(step["uses"], rf"^{re.escape(action)}@[0-9a-f]{{40}}$", name)
        self.assertIs(steps[0]["with"]["persist-credentials"], False)
        # CodeQL's scan filter is intentionally separate from event filtering.
        config = yaml.safe_load(steps[1]["with"]["config"])
        self.assertIn("frontend/vendor/**", config["paths-ignore"])
        # A green CodeQL check with upload disabled is not a security scan.
        analyze = steps[2]["with"]
        self.assertNotEqual(analyze.get("upload"), "never")
        self.assertTrue(analyze["category"].startswith("/language:"))

    def test_keep_all_required_context_names_and_event_triggers(self) -> None:
        self._assert_required_context(yaml.safe_load(CODEQL.read_text(encoding="utf-8")))

    def test_only_pinned_codeql_actions_run_and_all_steps_remain(self) -> None:
        self._assert_pinned_steps(yaml.safe_load(CODEQL.read_text(encoding="utf-8")))

    def test_quoted_job_condition_is_rejected(self) -> None:
        source = CODEQL.read_text(encoding="utf-8")
        mutated = source.replace("    runs-on:", '    "if": false\n    runs-on:', 1)
        self.assertNotEqual(source, mutated)
        with self.assertRaises(AssertionError):
            self._assert_required_context(yaml.safe_load(mutated))

    def test_quoted_step_condition_is_rejected(self) -> None:
        source = CODEQL.read_text(encoding="utf-8")
        mutated = source.replace(
            "      - name: Perform CodeQL Analysis\n",
            '      - name: Perform CodeQL Analysis\n        "if": false\n',
            1,
        )
        self.assertNotEqual(source, mutated)
        workflow = yaml.safe_load(mutated)
        with self.assertRaises(AssertionError):
            self._assert_pinned_steps(workflow)

    def test_workflow_path_filter_is_rejected(self) -> None:
        workflow = yaml.safe_load(CODEQL.read_text(encoding="utf-8"))
        events = workflow["on"] if "on" in workflow else workflow[True]
        events["pull_request"]["paths-ignore"] = ["backend/**"]
        with self.assertRaises(AssertionError):
            self._assert_required_context(workflow)

    def test_extra_steps_cannot_escape_the_exact_allowlist(self) -> None:
        source = CODEQL.read_text(encoding="utf-8")
        for extra in (
            "      - run: python check.py\n",
            "      - uses: github/codeql-action/init@untrusted\n",
            "      -\n        run: python check.py\n",
            "      -\n        name: Unconditional work\n        run: echo unsafely-run\n",
        ):
            with self.subTest(extra=extra):
                with self.assertRaises(AssertionError):
                    self._assert_pinned_steps(yaml.safe_load(source + extra))


if __name__ == "__main__":
    unittest.main()
