"""Advisory jobs never fail a pull request's check; on master and schedules they still fail.

On a pull request each listed step may fail without failing its job, and the
job's last step turns any such failure into a warning annotation. A listed
step that needs the one before it runs only after that one passed, so a
failed prerequisite cannot produce passing evidence. Every other
trigger runs the same steps without that leniency, so a scheduled or master
run still fails, opens its scheduled-check issue and reads as a failure in
the weekly CI report.
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"

PULL_REQUEST_ONLY = "${{ github.event_name == 'pull_request' }}"
WARNING = {
    "name": "Warn that an advisory step did not pass",
    "if": "${{ !cancelled() && github.event_name == 'pull_request' && contains(steps.*.outcome, 'failure') }}",
    "run": 'echo "::warning title=Advisory check did not pass::A step of this advisory job failed. '
           'It does not block the pull request. See the job log."',
}

ADVISORY: dict[str, dict[str, list[str]]] = {
    "axe-playwright-advisory.yml": {"axe-smoke": ["Five synthetic browser surfaces and keyboard focus"]},
    "cross-browser-smoke.yml": {"browser-portability": [
        "Validate smoke isolation and completeness contracts",
        "Exercise isolated PRKS shell, setup, sign-in and offline edit in both engines"]},
    "schemathesis-mutations.yml": {"mutations": ["Scan the allowlisted families, writes included"]},
    "schemathesis-readonly-pilot.yml": {"publishers-get": ["Scan only the published Publishers GET family"]},
    "performance-benchmarks.yml": {"benchmarks": [
        "Measure the synthetic tiers", "Compare two commits on this runner"]},
    "pg-stat-profile.yml": {"synthetic-pg-profile": [
        "Refuse caller-selected PostgreSQL before startup", "Profile synthetic PostgreSQL facade operations"]},
    "e2e-selection-accuracy.yml": {"preview": ["Compare the shadow selections with the gate results (dry run)"]},
    "mutation-testing.yml": {
        "mutation": ["Run mutants (or planted defects) against the target's tests"],
        "report-preview": ["Every target handed over a result"]},
    "runtime-sbom-pilot.yml": {"runtime-sbom": [
        "Build a disposable local PRKS runtime image", "Record exact built image identity",
        "Export SPDX SBOM from built image", "Scan the exported SBOM with Grype (advisory vulnerabilities)",
        "Validate and summarize runtime vulnerability signals"]},
    "visual-regression-pilot.yml": {"visual": [
        "Verify fresh Vue build matches checked-in runtime assets", "Capture and compare five synthetic app surfaces"]},
    "e2e-selection-shadow.yml": {"shadow": [
        "Compute the gate plan", "Compare the coverage-map selection with the gate plan"]},
    "static-analysis.yml": {
        "knip": ["Unused files, exports and dependencies"],
        "import-linter": ["Check the import-layer contracts in .importlinter",
                          "Prove each contract still fires (fixtures)"]},
}

# Each listed step reads what the listed step before it produced.
INDEPENDENT = {("static-analysis.yml", "import-linter"), ("performance-benchmarks.yml", "benchmarks")}

_LENIENCY = re.compile(r"^        continue-on-error: " + re.escape(PULL_REQUEST_ONLY) + r"\n", re.MULTILINE)
# Every other event stops at a failed step, so this condition adds nothing there.
_PREREQUISITE = re.compile(r"^        if: \$\{\{ steps\.advisory-\d+\.outcome == 'success' \}\}\n", re.MULTILINE)
_WARNING_STEP = re.compile(r"\n?      - name: " + re.escape(WARNING["name"]) + r"\n(?:        .*\n?)*")


def same_for_every_event(text: str) -> str:
    """A workflow's text without the pull-request leniency this module pins."""
    return _WARNING_STEP.sub("", _PREREQUISITE.sub("", _LENIENCY.sub("", text)))


def _load(name: str) -> dict[str, Any]:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


def _triggers(workflow: dict[Any, Any]) -> Any:
    # PyYAML reads the bare key `on` as True.
    return workflow.get("on", workflow.get(True))


class AdvisoryCheckTests(unittest.TestCase):
    def test_listed_steps_fail_only_outside_pull_requests_and_end_in_a_warning(self):
        for name, jobs in ADVISORY.items():
            workflow = _load(name)
            self.assertIn("pull_request", _triggers(workflow), name)
            for job_id, step_names in jobs.items():
                with self.subTest(workflow=name, job=job_id):
                    steps = workflow["jobs"][job_id]["steps"]
                    by_name = {step.get("name"): step for step in steps}
                    ids = [step["id"] for step in steps if "id" in step]
                    self.assertEqual(len(ids), len(set(ids)))
                    for step_name in step_names:
                        step = by_name[step_name]
                        self.assertEqual(step["continue-on-error"], PULL_REQUEST_ONLY, step_name)
                        # steps.*.outcome lists only steps that have an id.
                        self.assertIn("id", step, step_name)
                    self.assertEqual(steps[-1], WARNING)

    def test_a_listed_step_runs_only_after_the_listed_step_before_it_passed(self):
        for name, jobs in ADVISORY.items():
            workflow = _load(name)
            for job_id, step_names in jobs.items():
                by_name = {step.get("name"): step for step in workflow["jobs"][job_id]["steps"]}
                for before, step_name in zip(step_names, step_names[1:]):
                    with self.subTest(workflow=name, job=job_id, step=step_name):
                        condition = by_name[step_name].get("if")
                        if (name, job_id) in INDEPENDENT:
                            self.assertNotIn(".outcome", condition or "")
                        else:
                            self.assertEqual(condition, f"${{{{ steps.{by_name[before]['id']}.outcome == 'success' }}}}")

    def test_no_other_step_is_lenient_on_pull_requests(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
            for job_id, job in workflow["jobs"].items():
                for step in job.get("steps", []):
                    if step.get("continue-on-error") == PULL_REQUEST_ONLY:
                        with self.subTest(workflow=path.name, job=job_id, step=step.get("name")):
                            self.assertIn(step.get("name"), ADVISORY.get(path.name, {}).get(job_id, []))

    def test_stripping_the_leniency_leaves_the_workflow_as_every_other_event_runs_it(self):
        for name in ADVISORY:
            with self.subTest(workflow=name):
                text = same_for_every_event((WORKFLOWS / name).read_text(encoding="utf-8"))
                self.assertNotIn("continue-on-error: " + PULL_REQUEST_ONLY, text)
                self.assertNotIn(WARNING["name"], text)
                self.assertNotIn(".outcome == 'success'", text)
                self.assertIsInstance(yaml.safe_load(text), dict)


if __name__ == "__main__":
    unittest.main()
