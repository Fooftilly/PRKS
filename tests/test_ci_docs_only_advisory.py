"""Zizmor always audits; E2E selection shadow skips vetted docs-only PRs."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
CLASSIFIER = "Classify documentation-only PR (fail closed)"
FAIL_CLOSED_JOB = (
    "!cancelled() && (needs.docs-only-plan.result != 'success' || "
    "needs.docs-only-plan.outputs.docs_only != 'true')"
)


def _load(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


def _classifier_run(workflow: dict, job: str) -> dict:
    steps = [step for step in workflow["jobs"][job]["steps"] if step.get("name") == CLASSIFIER]
    if len(steps) != 1:
        raise AssertionError(f"{job}: expected one classifier step")
    return steps[0]


class AdvisoryCIContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.unit_classifier = _classifier_run(_load("test-gate.yml"), "unit-api-contract")
        self.assertEqual(self.unit_classifier["uses"], "./.github/actions/docs-scope")

    def _assert_zizmor_contract(self, workflow: dict) -> None:
        job = workflow["jobs"]["zizmor"]
        steps = job["steps"]
        self.assertEqual(
            [step.get("name") for step in steps],
            ["Checkout repository", "Audit GitHub Actions workflows"],
        )
        self.assertEqual(job["permissions"]["security-events"], "write")
        self.assertNotIn("if", job)
        self.assertTrue(all("if" not in step for step in steps))
        self.assertTrue(all("run" not in step for step in steps))
        self.assertTrue(all(not step["uses"].startswith("./") for step in steps))
        self.assertRegex(
            steps[1]["uses"],
            r"^zizmorcore/zizmor-action@[0-9a-f]{40}$",
        )

    def test_zizmor_audit_runs_without_checkout_local_code(self) -> None:
        self._assert_zizmor_contract(_load("zizmor.yml"))

    def test_zizmor_job_condition_is_rejected(self) -> None:
        workflow = _load("zizmor.yml")
        workflow["jobs"]["zizmor"]["if"] = "github.event_name == 'schedule'"
        with self.assertRaises(AssertionError):
            self._assert_zizmor_contract(workflow)

    def test_shadow_job_needs_a_successful_docs_only_decision_to_skip(self) -> None:
        workflow = _load("e2e-selection-shadow.yml")
        plan = workflow["jobs"]["docs-only-plan"]
        self.assertEqual(plan["outputs"]["docs_only"], "${{ steps.docs-scope.outputs.docs_only }}")
        self.assertNotIn("fetch-depth", plan["steps"][0].get("with", {}))
        self.assertEqual(_classifier_run(workflow, "docs-only-plan"), self.unit_classifier)
        shadow = workflow["jobs"]["shadow"]
        self.assertEqual(shadow["needs"], "docs-only-plan")
        self.assertEqual(re.sub(r"\s+", " ", shadow["if"]).strip(), FAIL_CLOSED_JOB)
        self.assertEqual(shadow["steps"][0]["with"]["fetch-depth"], 0)


if __name__ == "__main__":
    unittest.main()
