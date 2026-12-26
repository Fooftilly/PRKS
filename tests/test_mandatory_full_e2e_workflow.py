"""Regress CI E2E coverage for frontend-impacting PRs without overtesting docs."""

from __future__ import annotations

import io
import json
import os
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import yaml

from scripts.ci import master_ci
from tests.e2e import policy
from tests.e2e.sharding import parse_shard


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/e2e-gate.yml"


class FrontendCISelectionTests(unittest.TestCase):
    def test_full_for_browser_source_and_frontend_build_dependencies(self):
        for changed in (
            "frontend/js/components/folders.js",
            "frontend/js/app.js",
            "frontend/sw.source.js",
            "frontend-app/src/features/works/WorkDetails.vue",
            "frontend-app/package-lock.json",
            "frontend-app/vite.config.ts",
            "tools/frontend-vendor/package-lock.json",
            "tools/pdf-viewer/package-lock.json",
            "tools/research-graph/package-lock.json",
        ):
            with self.subTest(changed=changed):
                self.assertTrue(policy.frontend_browser_change_requires_full_ci([changed]))

    def test_unrelated_and_documentation_paths_do_not_force_full(self):
        for changed in (
            "README.md",
            "docs/wiki/testing.md",
            ".github/workflows/codeql.yml",
            ".github/workflows/test-gate.yml",
            ".github/dependabot.yml",
            "backend/db/schema/snapshot.json",
            "requirements.txt",
            "tests/test_e2e_policy.py",
            "frontend/AGENTS.md",
            "frontend/vue/THIRD_PARTY_LICENSES.md",
            "frontend-app/.storybook/main.ts",
            "frontend-app/src/features/works/WorkDetails.stories.ts",
            "frontend-app/src/features/works/WorkDetails.test.ts",
        ):
            with self.subTest(changed=changed):
                self.assertFalse(policy.frontend_browser_change_requires_full_ci([changed]))

    def test_workflow_keeps_diff_selection_but_requests_full_for_frontend(self):
        source = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn('PRKS_E2E_CI_FRONTEND_FULL: "1"', source)
        self.assertIn('plan="$(python tests/e2e/run.py --ci-plan --base "$base")"', source)
        self.assertIn('if [[ "${{ steps.base.outputs.force }}" == "1" ]]; then', source)
        self.assertIn("needs: [e2e-plan, review-gate, e2e, e2e-pointer]", source)
        self.assertIn("github.event_name != 'workflow_dispatch'", source)
        self.assertIn("PRKS_E2E_CI_MANUAL_SHARDS:", source)

    @staticmethod
    def _plan(
        paths: list[str],
        *,
        manual_shards: str = "",
        force_full: bool = False,
        manual_jobs: str = "",
        subset: str = "",
    ) -> dict:
        # The production workflow provides this flag only to its plan job.
        from tests.e2e import run as runner

        output = io.StringIO()
        with mock.patch.dict(
            os.environ,
            {
                "PRKS_E2E_CI_FRONTEND_FULL": "1",
                "PRKS_E2E_CI_FORCE_FULL": "1" if force_full else "",
                "PRKS_E2E_CI_MANUAL_SHARDS": manual_shards,
                "PRKS_E2E_CI_MANUAL_JOBS": manual_jobs,
                "PRKS_E2E_CI_MANUAL_SHARD_SUBSET": subset,
                "PRKS_E2E": "1",
            },
        ):
            with mock.patch.object(runner, "list_changed_paths", return_value=paths):
                with redirect_stdout(output):
                    result = runner.main(["--ci-plan", "--base", "origin/master"])
        if result != 0:
            raise AssertionError(f"CI planning failed: {result}")
        return json.loads(output.getvalue().strip())

    def test_frontend_feature_change_uses_every_shard_and_pointer(self):
        # Previously this mapped feature was affected-only; CI now forces full.
        plan = self._plan(["frontend/js/components/folders.js"])
        self.assertEqual(plan["mode"], "full")
        self.assertTrue(plan["run"])
        self.assertTrue(plan["pointer_capture"])
        self.assertEqual(
            plan["matrix"]["include"],
            policy.ci_matrix_include(
                policy.FULL_GATE_EXTERNAL_SHARDS, policy.FULL_GATE_SHARD_JOBS
            ),
        )
        self.assertIn("frontend-affecting", plan["reason"])

    def test_docs_and_unrelated_workflows_can_still_skip(self):
        for changed in (
            "docs/wiki/testing.md",
            ".github/workflows/codeql.yml",
            ".github/workflows/test-gate.yml",
        ):
            with self.subTest(changed=changed):
                plan = self._plan([changed])
                self.assertEqual(plan["mode"], "skip")
                self.assertFalse(plan["run"])

    def test_the_runner_accepts_every_width_that_ci_can_plan(self):
        for total in {policy.FULL_GATE_EXTERNAL_SHARDS, *map(int, policy.MANUAL_CI_SHARD_COUNTS)}:
            with self.subTest(total=total):
                self.assertEqual(parse_shard(f"{total}/{total}"), (total - 1, total))

    def test_a_manual_width_emits_exactly_its_rows(self):
        # The CLI plan is the exact JSON consumed by the GitHub workflow.
        # Ordinary frontend PR selection uses the full-gate width; only
        # force-full manual runs are allowed to request a different width.
        normal = self._plan(["frontend/js/app.js"])
        self.assertEqual(
            normal["matrix"]["include"],
            policy.ci_matrix_include(
                policy.FULL_GATE_EXTERNAL_SHARDS, policy.FULL_GATE_SHARD_JOBS
            ),
        )
        for requested in policy.MANUAL_CI_SHARD_COUNTS:
            count = int(requested)
            with self.subTest(requested=requested):
                plan = self._plan(
                    ["docs/testing.md"], manual_shards=requested, force_full=True
                )
                self.assertEqual(plan["mode"], "full")
                self.assertIs(plan["run"], True)
                self.assertIs(plan["pointer_capture"], True)
                self.assertEqual(plan["external_shards"], count)
                self.assertEqual(
                    plan["matrix"]["include"],
                    policy.ci_matrix_include(count, policy.FULL_GATE_SHARD_JOBS),
                )

    def test_manual_width_is_rejected_without_explicit_force_and_for_bad_inputs(self):
        # Simulates a PR-like run attempting to inject manual-shard data.
        with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
            self._plan(["frontend/js/app.js"], manual_shards="8")
        for invalid in ("7", "bad", " 8 ", "0"):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
                    self._plan(
                        ["docs/testing.md"], manual_shards=invalid, force_full=True
                    )

    def test_manual_width_rejects_malformed_boolean_or_affected_plan(self):
        valid = policy.plan_ci_e2e([], force_full=True)
        for key, value in (
            ("run", "false"),
            ("run", 1),
            ("pointer_capture", "false"),
            ("pointer_capture", 1),
            ("mode", "affected"),
            ("external_shards", 0),
            ("local_jobs", policy.FULL_GATE_SHARD_JOBS + 1),
        ):
            with self.subTest(key=key, value=value):
                corrupted = {**valid, key: value}
                with self.assertRaises(ValueError):
                    policy.apply_manual_full_ci_shards(
                        corrupted, "8", force_full=True
                    )
        # The ordinary planner is unaffected when no manual input was supplied.
        self.assertEqual(
            policy.apply_manual_full_ci_shards(valid, "", force_full=False),
            valid,
        )

    def test_manual_local_jobs_and_shard_subset_shape_the_matrix(self):
        plan = self._plan(
            ["docs/testing.md"], manual_jobs="3", subset="7,2", force_full=True
        )
        self.assertEqual(plan["local_jobs"], 3)
        self.assertEqual(plan["benchmark_shards"], [2, 7])
        self.assertEqual(
            plan["matrix"]["include"],
            [
                {"shard": 2, "total": policy.FULL_GATE_EXTERNAL_SHARDS, "jobs": 3},
                {"shard": 7, "total": policy.FULL_GATE_EXTERNAL_SHARDS, "jobs": 3},
            ],
        )
        full = self._plan(["docs/testing.md"], manual_jobs="2", force_full=True)
        self.assertNotIn("benchmark_shards", full)
        self.assertEqual(full["matrix"]["include"], policy.ci_matrix_include(policy.FULL_GATE_EXTERNAL_SHARDS, 2))

    def test_manual_local_jobs_and_subset_reject_bad_inputs(self):
        with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
            self._plan(["frontend/js/app.js"], manual_jobs="2")
        with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
            self._plan(["frontend/js/app.js"], subset="1")
        for jobs, subset in (
            ("5", ""), ("0", ""), (" 2", ""),
            ("", str(policy.FULL_GATE_EXTERNAL_SHARDS + 1)), ("", "0"), ("", "1,1"), ("", "1, 2"), ("", "x"), ("", "1,"),
        ):
            with self.subTest(jobs=jobs, subset=subset):
                with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
                    self._plan(
                        ["docs/testing.md"],
                        manual_jobs=jobs,
                        subset=subset,
                        force_full=True,
                    )
        with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
            self._plan(
                ["docs/testing.md"], manual_shards="8", subset="9", force_full=True
            )

    def test_policy_input_keeps_the_shard_jobs_default(self):
        plan = self._plan(["docs/testing.md"], manual_jobs="policy", force_full=True)
        self.assertEqual(plan["local_jobs"], policy.FULL_GATE_SHARD_JOBS)

    def test_packaged_full_plan_uses_the_same_shard_jobs(self):
        forced = policy.plan_packaged_e2e([], force_full=True)
        self.assertEqual(
            {row["jobs"] for row in forced["matrix"]["include"]},
            {policy.FULL_GATE_SHARD_JOBS},
        )
        manual = policy.apply_manual_packaged_jobs(forced, "1", force_full=True)
        self.assertEqual({row["jobs"] for row in manual["matrix"]["include"]}, {1})
        self.assertEqual(
            policy.apply_manual_packaged_jobs(forced, "policy", force_full=True), forced
        )
        for requested, force in (("5", True), ("2", False)):
            with self.subTest(requested=requested, force=force):
                with self.assertRaises(ValueError):
                    policy.apply_manual_packaged_jobs(forced, requested, force_full=force)
        packaged = (
            ROOT / ".github/workflows/e2e-classic-distribution-gate.yml"
        ).read_text(encoding="utf-8")
        self.assertIn('python tests/e2e/run.py --jobs "${PRKS_E2E_SHARD_JOBS}" --shard', packaged)
        self.assertIn("PRKS_E2E_SHARD_JOBS: ${{ matrix.jobs }}", packaged)

    def test_a_benchmark_subset_never_passes_the_gate(self):
        def outcome(subset):
            return policy.aggregate_ci_gate_outcome(
                plan_run=True,
                plan_mode="full",
                plan_pointer=True,
                plan_result="success",
                e2e_result="success",
                pointer_result="success",
                plan_benchmark_shards=subset,
            )

        self.assertTrue(outcome("")[0])
        ok, reason = outcome("2,7")
        self.assertFalse(ok)
        self.assertIn("not a gate result", reason)
        source = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn(
            "PLAN_BENCHMARK_SHARDS: ${{ needs.e2e-plan.outputs.benchmark_shards }}",
            source,
        )

    def test_same_change_without_ci_flag_still_uses_affected_mode(self):
        self.assertEqual(
            policy.plan_ci_e2e(["frontend/js/components/folders.js"])["mode"],
            "affected",
        )


class RunnerArchitectureTests(unittest.TestCase):
    def test_what_pull_requests_run_on_arm_master_ci_runs_on_x64(self):
        on_arm = set()
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for name, job in yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"].items():
                if "arm" not in str(job.get("runs-on")):
                    continue
                on_arm.add(path.name)
                with self.subTest(workflow=path.name, job=name):
                    self.assertEqual(
                        job["runs-on"],
                        "${{ github.event_name == 'pull_request' && 'ubuntu-24.04-arm' || 'ubuntu-latest' }}",
                    )
        self.assertTrue(on_arm)
        self.assertLessEqual(on_arm, set(master_ci.WORKFLOWS))


class GateConcurrencyTests(unittest.TestCase):
    def test_a_rerun_never_shares_the_pr_group(self):
        """A re-run of an older head must not cancel the gate for a newer head."""
        source = WORKFLOW.read_text(encoding="utf-8")
        block = source.split("\nconcurrency:\n", 1)[1].split("\njobs:", 1)[0]
        group = next(line for line in block.splitlines() if line.strip().startswith("group:"))
        self.assertIn(
            "github.event_name != 'workflow_dispatch' && "
            "github.run_attempt != '1' && format('rerun-{0}-', "
            "github.event.pull_request.head.sha || github.sha)",
            group,
        )
        self.assertIn("github.event.pull_request.number || github.ref", group)
        self.assertIn("cancel-in-progress: ${{ github.event_name != 'workflow_dispatch' }}", block)


if __name__ == "__main__":
    unittest.main()
