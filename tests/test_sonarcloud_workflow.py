"""Static guards for the SonarCloud CI analysis workflow (#1373)."""
from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/sonarcloud.yml"
COVERAGE_INI = ROOT / "scripts/ci/sonar-coverage.ini"
SONAR_PROPERTIES = ROOT / "sonar-project.properties"


def _jobs(text: str) -> dict[str, str]:
    body = text.split("\njobs:\n", 1)[1]
    parts = re.split(r"(?m)^  ([a-z0-9-]+):\n", body)
    return dict(zip(parts[1::2], parts[2::2]))


class SonarCloudWorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = WORKFLOW.read_text(encoding="utf-8")
        self.jobs = _jobs(self.text)

    def test_token_reaches_only_the_scan_step(self):
        self.assertEqual(self.text.count("secrets."), 1)
        self.assertIn("SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}", self.jobs["scan"])
        for name, body in self.jobs.items():
            if name != "scan":
                self.assertNotIn("secrets.", body, name)

    def test_scan_job_restores_no_cache_and_runs_no_tests(self):
        scan = self.jobs["scan"]
        self.assertNotIn("cache:", scan)
        steps = scan.split("    steps:\n", 1)[1]
        for command in ("run_tests.py", "test-postgres", "vitest run", "npm "):
            self.assertNotIn(command, steps)

    def test_workflow_is_read_only_and_every_action_is_pinned(self):
        self.assertRegex(self.text, r"(?m)^permissions:\n  contents: read\n")
        # Only the scan reads Actions: the Test Gate run and its artifacts.
        self.assertEqual(re.findall(r"(?m)^ +permissions:\n((?: {6}.+\n)+)", self.text),
                         ["      contents: read\n      actions: read # find the Test Gate run and download its coverage\n"])
        self.assertIn("    permissions:\n", self.jobs["scan"])
        self.assertNotRegex(self.text, r"(?m)^\s+\w+: write")
        for ref in re.findall(r"uses: (\S+)", self.text):
            if ref.startswith("./.github/actions/"):
                continue  # a local action pins the actions it uses itself
            self.assertRegex(ref, r"@[0-9a-f]{40}$", ref)

    def test_coverage_runs_only_on_master_dispatch_and_prs_get_the_scan_alone(self):
        # Nikola 2026-11-21: PRs get the quick scan, coverage comes from the
        # nightly master run (master-ci.yml dispatches this workflow).
        on = self.text.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertIn("  pull_request:", on)
        self.assertIn("  workflow_dispatch:", on)
        self.assertNotIn("push:", on)
        master_only = "if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master'"
        self.assertEqual(sorted(self.jobs), ["scan", "vitest-coverage"])
        self.assertIn(master_only, self.jobs["vitest-coverage"])
        scan = self.jobs["scan"]
        self.assertIn("needs: vitest-coverage", scan)
        self.assertIn("!contains(needs.*.result, 'failure')", scan)
        self.assertIn("github.event_name == 'pull_request' && '-Dsonar.coverage.exclusions=**/*'", scan)
        # Forks and Dependabot get no Actions secrets.
        self.assertIn("github.event.pull_request.head.repo.full_name == github.repository", scan)
        self.assertIn("github.actor != 'dependabot[bot]'", scan)
        steps = scan.split("    steps:\n", 1)[1].split("      - name: ")[1:]
        for prefix in ("Set up Python", "Install pinned coverage", "Find the Test Gate run",
                       "Download Python coverage", "Download Vitest coverage", "Combine Python"):
            matching = [step for step in steps if step.startswith(prefix)]
            self.assertTrue(matching, f"no scan step starts with {prefix!r}")
            for step in matching:
                self.assertIn("if: github.event_name == 'workflow_dispatch'", step, prefix)

    def test_python_coverage_comes_from_the_test_gate_run_of_this_commit(self):
        scan = self.jobs["scan"]
        self.assertIn('run: python3 scripts/ci/sonar_coverage_source.py --sha "$SHA"', scan)
        self.assertIn("SHA: ${{ github.sha }}", scan)
        self.assertIn("run-id: ${{ steps.source.outputs.run_id }}", scan)
        self.assertIn("for part in unit pg-1 pg-2 pg-3 pg-4 pg-5; do", scan)
        gate = (ROOT / ".github/workflows/test-gate.yml").read_text(encoding="utf-8")
        self.assertIn("name: sonar-coverage-unit\n", gate)
        self.assertIn("name: sonar-coverage-pg-${{ matrix.shard }}\n", gate)
        self.assertIn("shard: [1, 2, 3, 4, 5]", gate)

    def test_report_paths_match_the_files_the_scan_job_writes(self):
        props = SONAR_PROPERTIES.read_text(encoding="utf-8")
        self.assertIn("sonar.python.coverage.reportPaths=coverage.xml", props)
        self.assertIn("sonar.javascript.lcov.reportPaths=frontend-app/coverage/lcov.info", props)
        self.assertIn("-o coverage.xml", self.jobs["scan"])
        self.assertIn("frontend-app/coverage/lcov.info", self.jobs["scan"])

    def test_every_generated_frontend_folder_is_excluded(self):
        props = SONAR_PROPERTIES.read_text(encoding="utf-8")
        exclusions = props.split("sonar.exclusions=", 1)[1].split("\n\n", 1)[0]
        for folder in sorted((ROOT / "frontend-app/src").rglob("generated")):
            pattern = f"{folder.relative_to(ROOT).as_posix()}/**"
            self.assertIn(pattern, exclusions)
        for catalog_bundle in ("frontend/js/i18n.js", "frontend/js/i18n-english.js"):
            self.assertIn(catalog_bundle, exclusions)

    def test_issue_ignores_are_exactly_the_reviewed_rule_and_path_pairs(self):
        props = SONAR_PROPERTIES.read_text(encoding="utf-8")
        ignores = dict(re.findall(r"(?m)^sonar\.issue\.ignore\.multicriteria\.(\w+\.\w+)=(.+)$", props))
        self.assertRegex(props, r"(?m)^sonar\.issue\.ignore\.multicriteria=portraitNetworks,contractNullable$")
        self.assertEqual(ignores, {
            "portraitNetworks.ruleKey": "javascript:S1313",
            "portraitNetworks.resourceKey": "frontend/js/local-store.js",
            "contractNullable.ruleKey": "python:S8396",
            "contractNullable.resourceKey": "backend/api_contract/**",
        })
        self.assertNotIn("sonar.issue.ignore.allfile", props)
        self.assertNotIn("sonar.issue.ignore.block", props)

    def test_coverage_config_measures_backend_only_and_in_parallel(self):
        ini = COVERAGE_INI.read_text(encoding="utf-8")
        self.assertRegex(ini, r"(?m)^parallel = True$")
        self.assertRegex(ini, r"(?m)^branch = True$")
        self.assertRegex(ini, r"(?m)^source_dirs = backend$")
        self.assertRegex(ini, r"(?m)^source_pkgs = prks_app$")
        self.assertNotRegex(ini, r"(?m)^source =")
        # A root .coveragerc would change the bounded coverage pilots.
        self.assertFalse((ROOT / ".coveragerc").exists())


if __name__ == "__main__":
    unittest.main()
