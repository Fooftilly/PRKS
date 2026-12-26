"""Zizmor always audits."""

from __future__ import annotations

import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"


def _load(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


class AdvisoryCIContractTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
