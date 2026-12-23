"""CodeQL publishes results without running checkout-local pull-request code.

Structural guard: parsed YAML job and step declarations and unconditional pinned actions.
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

import yaml

from scripts.ci import codeql_scope

ROOT = Path(__file__).resolve().parents[1]
CODEQL = ROOT / ".github/workflows/codeql.yml"
ANALYSE_CONDITION = "${{ !contains(fromJSON(needs.scope.outputs.skip || '[]'), matrix.language) }}"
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
        # A matrix job that is skipped reports none of the required names.
        self.assertEqual(job["if"], "${{ !cancelled() }}")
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
            self.assertEqual(step["if"], ANALYSE_CONDITION, name)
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
        mutated = source.replace("    if: ${{ !cancelled() }}\n", '    "if": false\n', 1)
        self.assertNotEqual(source, mutated)
        with self.assertRaises(AssertionError):
            self._assert_required_context(yaml.safe_load(mutated))

    def test_quoted_step_condition_is_rejected(self) -> None:
        source = CODEQL.read_text(encoding="utf-8")
        mutated = source.replace(
            f"      - name: Perform CodeQL Analysis\n        if: {ANALYSE_CONDITION}\n",
            '      - name: Perform CodeQL Analysis\n        "if": false\n',
            1,
        )
        self.assertNotEqual(source, mutated)
        workflow = yaml.safe_load(mutated)
        with self.assertRaises(AssertionError):
            self._assert_pinned_steps(workflow)

    def test_the_scope_job_runs_the_base_commits_classifier_with_no_write_access(self) -> None:
        jobs = yaml.safe_load(CODEQL.read_text(encoding="utf-8"))["jobs"]
        scope = jobs["scope"]
        self.assertEqual(scope["permissions"], {"contents": "read"})
        # Scheduled and manual runs have no scope, so they analyse every language.
        self.assertEqual(scope["if"], "github.event_name == 'pull_request'")
        self.assertEqual(jobs["analyze"]["needs"], "scope")
        self.assertIs(scope["steps"][0]["with"]["persist-credentials"], False)
        self.assertIn('python3 -I "$base_tree/scripts/ci/codeql_scope.py" --base "$BASE"', scope["steps"][1]["run"])
        self.assertEqual(
            {row["language"] for row in jobs["analyze"]["strategy"]["matrix"]["include"]}, set(codeql_scope.UNREAD))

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
