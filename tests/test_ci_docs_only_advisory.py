"""Advisory zizmor and E2E selection shadow work skips on vetted docs-only PRs."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
CLASSIFIER = "Classify documentation-only PR (fail closed)"
CONDITION = "steps.docs-scope.outputs.docs_only != 'true'"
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


class AdvisoryDocsOnlyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.unit_classifier = _classifier_run(_load("test-gate.yml"), "unit-api-contract")
        self.assertEqual(self.unit_classifier["uses"], "./.github/actions/docs-scope")

    def test_zizmor_audit_runs_only_after_a_non_docs_classification(self) -> None:
        workflow = _load("zizmor.yml")
        steps = workflow["jobs"]["zizmor"]["steps"]
        self.assertEqual(
            [step.get("name") for step in steps],
            ["Checkout repository", CLASSIFIER, "Audit GitHub Actions workflows"],
        )
        self.assertNotIn("if", steps[0])
        self.assertNotIn("if", steps[1])
        self.assertEqual(steps[2]["if"], CONDITION)
        self.assertEqual(_classifier_run(workflow, "zizmor"), self.unit_classifier)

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
