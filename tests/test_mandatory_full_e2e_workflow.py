"""Regress CI E2E coverage for frontend-impacting PRs without overtesting docs."""

from __future__ import annotations

import ast
import io
import json
import os
import re
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from scripts.ci import master_ci
from tests.e2e import policy
from tests.e2e.sharding import parse_shard
from tests.workflow_expressions import evaluate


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
        self.assertIn('PRKS_E2E_CI_COMPLETE: "1"', source)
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
                "PRKS_E2E_CI_COMPLETE": "1",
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


class PushSetTests(unittest.TestCase):
    """A push runs the push set; only a planned full set reports the required check."""

    FULL = policy.FULL_GATE_EXTERNAL_SHARDS

    @classmethod
    def setUpClass(cls):
        cls.jobs = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]

    @staticmethod
    def _plan(paths, *, push_set="1", **options):
        with mock.patch.dict(os.environ, {"PRKS_E2E_CI_PUSH_SET": push_set}):
            return FrontendCISelectionTests._plan(paths, **options)

    def test_a_push_runs_the_push_set_on_one_runner(self):
        for path in ("frontend/js/app.js", "backend/domain/library/works.py", "tests/e2e/run.py"):
            with self.subTest(path=path):
                plan = self._plan([path])
                self.assertIs(plan["push_set"], True)
                self.assertEqual((plan["mode"], plan["features"]), ("affected", ["push"]))
                self.assertEqual(plan["matrix"]["include"],
                                 [{"shard": 1, "total": 1, "jobs": policy.FULL_GATE_SHARD_JOBS}])
                self.assertIs(plan["pointer_capture"], False)
                self.assertEqual(plan["test_count"], len(policy.push_set_ids()))

    def test_the_label_a_manual_run_and_a_docs_change_keep_their_plan(self):
        # The planner maps the second path to a few features; the required check needs every test.
        for path in ("frontend/js/app.js", "tests/e2e/test_playlists_offline.py"):
            with self.subTest(path=path):
                plan = self._plan([path], push_set="")
                self.assertEqual((plan["mode"], len(plan["matrix"]["include"])), ("full", self.FULL))
                self.assertIs(plan["pointer_capture"], True)
        self.assertEqual(self._plan(["frontend/js/app.js"], force_full=True)["mode"], "full")
        docs = self._plan(["docs/wiki/testing.md"])
        self.assertEqual((docs["mode"], docs.get("push_set")), ("skip", None))

    def test_only_an_unlabelled_pull_request_asks_for_the_push_set(self):
        steps = self.jobs["e2e-plan"]["steps"]
        (value,) = [step["env"]["PRKS_E2E_CI_PUSH_SET"] for step in steps if step.get("id") == "plan"]
        self.assertEqual(evaluate(value), "1")
        self.assertEqual(evaluate(value, labels=("python",)), "1")
        self.assertEqual(evaluate(value, labels=("python", "full-e2e")), "")
        self.assertEqual(evaluate(value, user="dependabot[bot]"), "")
        self.assertEqual(evaluate(value, event="workflow_dispatch"), "")

    def test_a_manual_run_can_ask_for_the_push_set_of_a_stacked_pull_request(self):
        steps = {step.get("id"): step for step in self.jobs["e2e-plan"]["steps"]}
        env = steps["plan"]["env"]
        manual: dict[str, Any] = {"event": "workflow_dispatch", "action": ""}
        self.assertEqual(evaluate(env["PRKS_E2E_CI_PUSH_SET"], **manual, dispatched_push_set=True), "1")
        # The planner refuses a manual width for a plan that is not a forced full one.
        width = env["PRKS_E2E_CI_MANUAL_SHARDS"]
        self.assertEqual(evaluate(width, **manual), "20")
        self.assertEqual(evaluate(width, **manual, dispatched_push_set=True), "")
        for name in ("PRKS_E2E_CI_MANUAL_JOBS", "PRKS_E2E_CI_MANUAL_SHARD_SUBSET"):
            self.assertIn("&& !inputs.push_set &&", env[name])
        # Only a compared plan, not a forced one, can become the push set.
        self.assertEqual(steps["base"]["env"]["BASE_REF"], "${{ github.base_ref || 'master' }}")
        self.assertIn('if [[ "$EVENT_NAME" == "pull_request" || "$PUSH_SET" == "true" ]]; then', steps["base"]["run"])

    def test_the_required_name_needs_the_full_plan(self):
        name = self.jobs["e2e-result"]["name"]
        required = "Full E2E gate"
        self.assertEqual(evaluate(name, push_set="false"), required)
        self.assertEqual(evaluate(name, push_set="false", action="labeled", label="full-e2e"), required)
        # A plan that failed has no output: the required check then fails.
        self.assertEqual(evaluate(name), required)
        self.assertNotEqual(evaluate(name, push_set="true"), required)
        # GitHub accepts a skipped required check, so the skipped job has another name.
        self.assertNotEqual(evaluate(name, action="labeled", label="python"), required)

    def test_another_label_skips_every_job_and_cancels_nothing(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        other = "github.event.action == 'labeled' && github.event.label.name != 'full-e2e'"
        self.assertIn("group: e2e-gate-${{ github.workflow }}-${{ %s && format('label-{0}-', github.run_id)" % other, text)
        guard = "(github.event.action != 'labeled' || github.event.label.name == 'full-e2e')"
        for job in ("review-gate", "frontend-build", "e2e-result"):
            with self.subTest(job=job):
                self.assertIn(guard, " ".join(self.jobs[job]["if"].split()))
        plan = self.jobs["e2e-plan"]["if"]
        self.assertFalse(evaluate(plan, action="labeled", label="python"))
        self.assertTrue(evaluate(plan, action="labeled", label="full-e2e"))
        self.assertTrue(evaluate(plan))
        for job in ("e2e", "e2e-pointer"):
            with self.subTest(job=job):
                self.assertIn("needs.e2e-plan.result == 'success'", self.jobs[job]["if"])

    def test_the_push_set_names_smoke_and_tests_that_exist(self):
        ids = policy.push_set_ids()
        self.assertEqual(len(ids), len(set(ids)))
        self.assertLessEqual(set(policy.SMOKE_TEST_IDS), set(ids))
        defined = {}
        for module in {test_id.rsplit(".", 2)[0] for test_id in ids}:
            tree = ast.parse((ROOT / (module.replace(".", "/") + ".py")).read_text(encoding="utf-8"))
            defined[module] = {
                f"{module}.{node.name}.{item.name}"
                for node in tree.body if isinstance(node, ast.ClassDef)
                for item in node.body if isinstance(item, ast.FunctionDef)
            }
        self.assertEqual([test_id for test_id in ids if test_id not in defined[test_id.rsplit(".", 2)[0]]], [])

    def test_a_missing_push_set_test_fails_the_selection(self):
        ids = policy.push_set_ids()
        self.assertEqual(policy.select_features([*ids, "other.Test.test_x"], ["push"]), ids)
        with self.assertRaisesRegex(ValueError, "push set references missing"):
            policy.select_features(ids[1:], ["push"])


class RunnerArchitectureTests(unittest.TestCase):
    def test_what_pull_requests_run_on_arm_master_ci_runs_on_x64(self):
        on_arm = set()
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for name, job in yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"].items():
                if "arm" not in str(job.get("runs-on")):
                    continue
                if "matrix.processor" in job["runs-on"]:
                    # A job for each processor: every event runs both.
                    with self.subTest(workflow=path.name, job=name):
                        self.assertEqual(
                            {evaluate(job["runs-on"], event=event, processor=processor)
                             for event in ("pull_request", "workflow_dispatch")
                             for processor in job["strategy"]["matrix"]["processor"]},
                            {"ubuntu-24.04", "ubuntu-24.04-arm"},
                        )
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
