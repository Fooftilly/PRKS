"""The E2E gate's plan for frontend changes, documentation and manual runs."""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import yaml

from tests.e2e import policy


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/e2e-gate.yml"


class FrontendCISelectionTests(unittest.TestCase):
    def test_browser_source_and_frontend_build_dependencies_ship(self):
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
                self.assertTrue(policy.frontend_browser_change([changed]))

    def test_unrelated_and_documentation_paths_do_not_ship(self):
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
                self.assertFalse(policy.frontend_browser_change([changed]))

    def test_the_plan_job_can_import_every_e2e_module(self):
        """With one missing import, discovery fails and every affected plan becomes full."""
        for name, job in (("e2e-gate.yml", "e2e-plan"), ("e2e-selection-shadow.yml", "shadow")):
            with self.subTest(workflow=name):
                jobs = yaml.safe_load((WORKFLOW.parent / name).read_text(encoding="utf-8"))["jobs"]
                installs = [
                    step["run"] for step in jobs[job]["steps"]
                    if "install_pinned_python.py" in step.get("run", "")
                ]
                self.assertEqual(installs, ["python scripts/ci/install_pinned_python.py e2e"])

    def test_workflow_selects_from_the_diff(self):
        source = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn('plan="$(python tests/e2e/run.py --ci-plan --base "$base")"', source)
        self.assertIn('if [[ "${{ steps.base.outputs.force }}" == "1" ]]; then', source)
        self.assertIn("needs: [e2e-plan, review-gate, test-gate-wait, e2e, e2e-pointer]", source)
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
        from tests.e2e import run as runner

        output = io.StringIO()
        with mock.patch.dict(
            os.environ,
            {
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

    def test_frontend_feature_change_runs_its_features_and_smoke(self):
        ids = [
            *policy.SMOKE_TEST_IDS,
            "tests.e2e.test_folders_offline.FoldersOfflineTests.test_one",
            "tests.e2e.test_concepts_durable.DurableConceptTests.test_two",
        ]
        with mock.patch("tests.e2e.run.discover_test_ids", return_value=ids):
            plan = self._plan(["frontend/js/components/folders.js"])
        self.assertEqual(plan["mode"], "affected")
        self.assertTrue(plan["run"])
        self.assertLessEqual({"folders", "browse", "modals", "smoke"}, set(plan["features"]))
        self.assertEqual(plan["test_count"], len(policy.SMOKE_TEST_IDS) + 1)
        self.assertEqual(
            plan["matrix"]["include"],
            policy.ci_matrix_include(1, policy.FULL_GATE_SHARD_JOBS),
        )

    def test_a_shared_or_unmapped_frontend_file_runs_every_shard_and_pointer(self):
        feature = "frontend/js/components/folders.js"
        for changed in (
            "frontend/js/app.js",
            "frontend-app/src/components/PrksButton.vue",
            "frontend-app/src/api/http.ts",
            "frontend-app/src/i18n/runtime.ts",
            "frontend/js/offline-runtime.js",
            "frontend/js/local-store.js",
            "frontend/js/sync-runtime.js",
            "frontend/js/workspace-tabs.js",
            "frontend/js/work-selection.js",
            "frontend/js/work-metadata-state.js",
            "frontend/js/components/works.js",
            "frontend-app/src/lifecycle/editor-recovery/writer.ts",
            "frontend-app/src/app-shell/SidebarNav.vue",
            "frontend-app/scripts/build-owner-resource.mjs",
            "frontend-app/package-lock.json",
            "tools/frontend-vendor/package-lock.json",
            "tools/research-graph/package-lock.json",
            "tools/research-graph/build.mjs",
            "tools/pdf-viewer/package.json",
            "tools/pdf-viewer/scripts/guard.mjs",
            "tools/pdf-viewer/src/viewer.tsx",
            "tools/pdf-viewer/src/annotation-model.ts",
            "frontend-app/src/features/projects/ProjectReferencesSection.vue",
            "frontend/css/style.css",
            "frontend-app/src/i18n/locales/en/projects.json",
            "frontend-app/src/i18n/locales/en/common.json",
        ):
            with self.subTest(changed=changed):
                plan = self._plan([feature, changed])
                self.assertEqual(plan["mode"], "full")
                self.assertTrue(plan["pointer_capture"])
                self.assertEqual(
                    plan["matrix"]["include"],
                    policy.ci_matrix_include(
                        policy.FULL_GATE_EXTERNAL_SHARDS, policy.FULL_GATE_SHARD_JOBS
                    ),
                )

    def test_messages_of_one_feature_run_its_tests(self):
        messages = "frontend-app/src/i18n/locales/en/graph.json"
        plan = policy.plan_ci_e2e([
            messages, "frontend-app/src/i18n/generated/messages.ts",
            "frontend-app/src/features/publishers/PublishersRoute.vue",
        ])
        self.assertEqual(plan["mode"], "affected")
        self.assertLessEqual({"graph", "publishers", "smoke"}, set(plan["features"]))

    def test_no_shipped_frontend_file_skips_the_gate(self):
        tracked = subprocess.run(
            ["git", "ls-files", "-z", "frontend", "frontend-app", "tools"],
            cwd=ROOT, check=True, capture_output=True, text=True,
        ).stdout.split("\0")
        shipped = [path for path in tracked if path and policy.frontend_browser_change([path])]
        self.assertGreater(len(shipped), 100)
        types = "frontend-app/src/i18n/generated/messages.ts"
        self.assertEqual(
            [path for path in shipped if policy.classify_affected_path(path)["skip"]], [types]
        )
        # It may only declare types: those emit no JavaScript.
        statements = re.findall(r"(?m)^(?![ /}]|$).*", (ROOT / types).read_text(encoding="utf-8"))
        self.assertEqual(statements, ["export interface MessageParams {"])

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

    def test_manual_full_shard_pilot_emits_exact_six_or_eight_rows(self):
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
        for requested, count in (("6", 6), ("8", 8)):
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
                {"shard": 2, "total": 8, "jobs": 3},
                {"shard": 7, "total": 8, "jobs": 3},
            ],
        )
        full = self._plan(["docs/testing.md"], manual_jobs="2", force_full=True)
        self.assertNotIn("benchmark_shards", full)
        self.assertEqual(full["matrix"]["include"], policy.ci_matrix_include(8, 2))

    def test_manual_local_jobs_and_subset_reject_bad_inputs(self):
        with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
            self._plan(["frontend/js/app.js"], manual_jobs="2")
        with self.assertRaisesRegex(AssertionError, "CI planning failed: 2"):
            self._plan(["frontend/js/app.js"], subset="1")
        for jobs, subset in (
            ("5", ""), ("0", ""), (" 2", ""),
            ("", "9"), ("", "0"), ("", "1,1"), ("", "1, 2"), ("", "x"), ("", "1,"),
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
                ["docs/testing.md"], manual_shards="6", subset="7", force_full=True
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
