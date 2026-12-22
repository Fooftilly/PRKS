"""The PRKS CI GitHub App key stays in trusted master jobs, and its token only reads."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((ROOT / ".github/workflows").glob("*.yml"))
KEY = "secrets.PRKS_CI_APP_PRIVATE_KEY"
ENVIRONMENT = {"name": "prks-ci-app", "deployment": False}
APP_JOBS = {("review-aware-ci-resume.yml", "resume"), ("scheduled-report.yml", "ci-report"), ("ci-stats.yml", "collect")}
TRUSTED_TRIGGERS = {"schedule", "workflow_run", "workflow_dispatch"}


def _load(path: Path) -> dict:
    flow = yaml.safe_load(path.read_text(encoding="utf-8"))
    flow["on"] = flow.pop(True, flow.get("on"))
    return flow


class AppTokenTests(unittest.TestCase):
    def test_only_the_listed_jobs_hold_the_key(self):
        found = set()
        for path in WORKFLOWS:
            flow = _load(path)
            for name, job in flow["jobs"].items():
                text = yaml.safe_dump(job)
                if KEY in text or "prks-ci-app" in text:
                    found.add((path.name, name))
        self.assertEqual(found, APP_JOBS)

    def test_the_key_runs_only_on_master_from_trusted_triggers(self):
        for workflow, name in sorted(APP_JOBS):
            with self.subTest(workflow=workflow):
                flow = _load(ROOT / ".github/workflows" / workflow)
                self.assertLessEqual(set(flow["on"]), TRUSTED_TRIGGERS)
                job = flow["jobs"][name]
                self.assertEqual(job["environment"], ENVIRONMENT)
                self.assertIn("github.ref == 'refs/heads/master'", " ".join(str(job["if"]).split()))
                for step in job["steps"]:
                    if str(step.get("uses", "")).startswith("actions/checkout@"):
                        self.assertNotIn("ref", step.get("with") or {})
                        self.assertIs(step["with"]["persist-credentials"], False)

    def test_the_token_only_reads_and_only_reaches_the_read_variable(self):
        for workflow, name in sorted(APP_JOBS):
            with self.subTest(workflow=workflow):
                flow = _load(ROOT / ".github/workflows" / workflow)
                steps = flow["jobs"][name]["steps"]
                (mint,) = [s for s in steps if str(s.get("uses", "")).startswith("actions/create-github-app-token@")]
                self.assertEqual(mint["if"], "vars.PRKS_CI_APP_CLIENT_ID != ''")
                grants = {k: v for k, v in mint["with"].items() if k.startswith("permission-")}
                self.assertTrue(grants)
                self.assertEqual(set(grants.values()), {"read"})
                self.assertEqual(mint["with"]["repositories"], "${{ github.event.repository.name }}")
                self.assertNotIn("skip-token-revoke", mint["with"])
                uses = [(s.get("name"), key) for s in steps for key, value in (s.get("env") or {}).items()
                        if "steps.app.outputs.token" in str(value)]
                self.assertEqual([key for _, key in uses], ["PRKS_CI_READ_TOKEN"])
                text = yaml.safe_dump(steps)
                self.assertEqual(len(re.findall(r"steps\.app\.outputs\.token", text)), 1)


if __name__ == "__main__":
    unittest.main()
