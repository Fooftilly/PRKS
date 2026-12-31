"""Protect manual-only E2E timing artifacts and their privacy boundary."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / ".github/workflows/e2e-gate.yml"
PACKAGED = ROOT / ".github/workflows/e2e-classic-distribution-gate.yml"


def job_source(workflow: str, job: str) -> str:
    match = re.search(
        r"(?ms)^  " + re.escape(job) + r":\n(.*?)(?=^  [a-z][a-z-]*:\n|\Z)",
        workflow,
    )
    if match is None:
        raise AssertionError("Missing CI job: " + job)
    return match.group(1)


def named_upload_step(job: str, name: str) -> str:
    match = re.search(
        r"(?ms)^      - name: " + re.escape(name)
        + r"\n(.*?)(?=^      - name: |\Z)",
        job,
    )
    if match is None:
        raise AssertionError("Missing upload step: " + name)
    return match.group(1)


def run_shard_script(script: str, mode: str, affinity: str) -> tuple[int, list[str]]:
    """Run the shard step with a stand-in for the test runner. Give the exit code and its arguments."""
    stand_in = (
        "python() {\n"
        '  if [[ "$1" == "-c" ]]; then "$REAL_PYTHON" "$@"; return; fi\n'
        '  printf "%s\\n" "$@" > "$RUNNER_TEMP/arguments"\n'
        "}\n"
    )
    with tempfile.TemporaryDirectory() as folder:
        result = subprocess.run(
            ["bash", "-c", stand_in + script],
            env={
                "PATH": os.environ["PATH"],
                "REAL_PYTHON": sys.executable,
                "RUNNER_TEMP": folder,
                "PRKS_E2E_MODE": mode,
                "PRKS_E2E_MODULE_AFFINITY_PILOT": affinity,
                "PRKS_E2E_FEATURES": '["works"]',
                "PRKS_E2E_PROFILE": "0",
                "PRKS_E2E_SHARD_TOTAL": "1",
                "PRKS_E2E_SHARD_INDEX": "1",
                "PRKS_E2E_SHARD_JOBS": "1",
            },
            capture_output=True,
            check=False,
            timeout=30,
        )
        arguments = Path(folder, "arguments")
        return result.returncode, arguments.read_text(encoding="utf-8").split() if arguments.exists() else []


class E2ETimingArtifactWorkflowTests(unittest.TestCase):
    def test_manual_source_full_is_unprofiled_and_successful(self):
        workflow = SOURCE.read_text(encoding="utf-8")
        shard = job_source(workflow, "e2e")
        step = named_upload_step(
            shard, "Export exact test timings (manual full benchmark only, ${{ matrix.jobs }} workers per shard)"
        )
        self.assertIn(
            "        if: >-\n"
            "          github.event_name == 'workflow_dispatch' &&\n"
            "          !inputs.profile &&\n"
            "          !inputs.module_affinity && !inputs.resource_metrics &&\n"
            "          inputs.local_jobs == 'policy' &&\n"
            "          needs.e2e-plan.outputs.benchmark_shards == '' &&\n"
            "          needs.e2e-plan.outputs.mode == 'full' &&\n"
            "          steps.tests.outcome == 'success'\n",
            step,
        )
        self.assertIn(
            "name: e2e-timings-${{ matrix.shard }}-of-${{ matrix.total }}",
            step,
        )
        self.assertIn(
            "uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
            step,
        )
        self.assertIn("path: .tests/e2e-timings.json", step)
        self.assertIn("if-no-files-found: error", step)
        self.assertEqual(shard.count("path: .tests/e2e-timings.json"), 1)
        self.assertNotIn("path: .tests/\n", step)

    def test_soft_module_affinity_pilot_is_manual_and_full_only(self):
        workflow = SOURCE.read_text(encoding="utf-8")
        inputs = re.findall(
            r"(?m)^      module_affinity:\n((?:^        [^\n]*\n)+)",
            workflow,
        )
        self.assertEqual(len(inputs), 1)
        self.assertIn("        type: boolean\n", inputs[0])
        self.assertIn("        default: false\n", inputs[0])
        shard = job_source(workflow, "e2e")
        step = named_upload_step(shard, "Run E2E selection shard")
        self.assertIn(
            "PRKS_E2E_MODULE_AFFINITY_PILOT: ${{ "
            "github.event_name == 'workflow_dispatch' && inputs.module_affinity "
            "&& '1' || '0' }}",
            step,
        )
        script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        for mode, affinity, code, passed in (
            ("full", "1", 0, True),
            ("full", "0", 0, False),
            ("affected", "0", 0, False),
            ("affected", "1", 1, False),
        ):
            with self.subTest(mode=mode, affinity=affinity):
                status, arguments = run_shard_script(script, mode, affinity)
                self.assertEqual(status, code)
                self.assertEqual(bool(arguments), code == 0)
                self.assertEqual("--module-affinity-pilot" in arguments, passed)

    def test_manual_packaged_full_and_compare_not_smoke_or_pr(self):
        workflow = PACKAGED.read_text(encoding="utf-8")
        shard = job_source(workflow, "packaged-frontend")
        step = named_upload_step(
            shard, "Export packaged test timings (manual full benchmark only, ${{ matrix.jobs }} workers per shard)"
        )
        self.assertIn(
            "        if: >-\n"
            "          github.event_name == 'workflow_dispatch' && inputs.local_jobs == 'policy' &&\n"
            "          (inputs.packaged_mode == 'full' || inputs.packaged_mode == 'compare') && success()\n",
            step,
        )
        self.assertIn("name: packaged-e2e-timings-${{ matrix.shard }}-of-${{ matrix.total }}", step)
        self.assertIn(
            "uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
            step,
        )
        self.assertIn("path: .tests/e2e-timings.json", step)
        self.assertIn("if-no-files-found: error", step)
        self.assertEqual(shard.count("path: .tests/e2e-timings.json"), 1)
        self.assertNotIn("path: .tests/\n", step)
        manual_smoke = job_source(workflow, "packaged-smoke")
        self.assertNotIn("e2e-timings.json", manual_smoke)

    def test_complete_run_must_remain_required_for_committed_baseline(self):
        script = (
            ROOT / "tests/e2e/update_timing_baseline.py"
        ).read_text(encoding="utf-8")
        self.assertIn("assess_measurement_coverage", script)
        self.assertIn("if not args.allow_partial:", script)


if __name__ == "__main__":
    unittest.main()
