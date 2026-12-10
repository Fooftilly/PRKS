#!/usr/bin/env python3
import argparse
import os
import subprocess
import sys
import unittest
from pathlib import Path

from tests.junit_reporting import JUnitTextTestResult, try_write_junit_report


def apply_isolated_test_env(project_dir: str) -> None:
    os.environ["PRKS_TESTING"] = "1"
    os.environ["PRKS_STORAGE"] = os.path.join(project_dir, "data_testing")
    os.environ.pop("PRKS_FOR_PROCESSING_DIR", None)
    os.environ.pop("PRKS_LOG_FILE", None)


def parse_mode(argv=None):
    """Return 'unit', 'e2e', 'all', or 'ux-tour'. Default is unit (no Chromium)."""
    parser = argparse.ArgumentParser(
        prog="run_tests.py",
        description=(
            "PRKS test runner. Default is the Python/API/structural/Node suite. "
            "Use --e2e for real Chromium against a real PRKS server, --all for both, "
            "or --ux-tour for the opt-in, artifact-producing UX Interaction Tour."
        ),
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--e2e",
        "-e2e",
        action="store_true",
        help="Run real Chromium E2E only (isolated temp storage; never data/)",
    )
    group.add_argument(
        "--all",
        "-all",
        action="store_true",
        help="Run the unit suite, then E2E",
    )
    group.add_argument(
        "--ux-tour",
        "-ux-tour",
        action="store_true",
        help=(
            "Run the UX Interaction Tour only (isolated temp storage; never data/). "
            "Not included in the default, --e2e, or --all runs -- it is a separate, "
            "opt-in, artifact-producing review suite. Set PRKS_UX_RECORD=1 to retain "
            "every scenario's video/trace/screenshots and produce a review ZIP."
        ),
    )
    args = parser.parse_args(argv)
    if args.e2e:
        return "e2e"
    if args.all:
        return "all"
    if args.ux_tour:
        return "ux-tour"
    return "unit"


def dependency_preflight(project_dir: str, mode: str) -> int:
    """Fail before the suite when accepted dependency pins diverge.

    Every mode: a complete, current frontend build.
    unit/all: repo consistency + runtime Python pins + openapi-core + Hypothesis
    (unit-contract; no Playwright required).
    e2e: runtime + Playwright pins (and other requirements-dev pins).
    """
    from backend.runtime.dependency_check import (
        format_gate_report,
        run_runtime_gate,
        run_test_gate,
        run_unit_contract_gate,
    )
    from scripts.build_frontend import check as check_frontend_build
    from scripts.dependency_gate import run_repo_gate

    root = Path(project_dir)
    problems = check_frontend_build(root)
    if problems:
        print("The frontend build is missing, stale or changed:", file=sys.stderr)
        for line in problems:
            print(f"  {line}", file=sys.stderr)
        print("Build it once with: python scripts/build_frontend.py", file=sys.stderr)
        return 1
    if mode in ("unit", "all"):
        print("Dependency preflight (repo + runtime)...")
        repo_result = run_repo_gate(repo_root=root)
        if not repo_result.ok:
            print(format_gate_report(repo_result), file=sys.stderr)
            return 1
        runtime_result = run_runtime_gate(repo_root=root)
        if not runtime_result.ok:
            print(format_gate_report(runtime_result), file=sys.stderr)
            return 1
        print("Dependency preflight (unit contract: openapi-core + Hypothesis)...")
        contract_result = run_unit_contract_gate(repo_root=root)
        if not contract_result.ok:
            print(format_gate_report(contract_result), file=sys.stderr)
            return 1
    if mode in ("e2e", "all"):
        print("Dependency preflight (test env: runtime + Playwright)...")
        test_result = run_test_gate(repo_root=root)
        if not test_result.ok:
            print(format_gate_report(test_result), file=sys.stderr)
            return 1
    print("Dependency preflight: OK")
    return 0


def run_repeated_unit_tests(project_dir: str, report_path: str) -> int:
    """Run three separate unit processes on the same checkout for Mergify.

    Retain the exact `python run_tests.py` CI command required by the
    dependency-gate allowlist. Children receive no repetition flag, so each
    executes the usual single-run code path and produces its own JUnit XML.
    """
    path = Path(report_path)
    failed = False
    for index in range(1, 4):
        child_env = os.environ.copy()
        child_env.pop("PRKS_UNIT_REPETITIONS", None)
        child_env["PRKS_JUNIT_REPORT"] = str(
            path.with_name(f"{path.stem}-{index}{path.suffix}")
        )
        print(f"::group::Unit suite repetition {index}/3", flush=True)
        try:
            status = subprocess.call(
                [sys.executable, os.path.join(project_dir, "run_tests.py")],
                cwd=project_dir,
                env=child_env,
            )
        except OSError as exc:
            print(
                f"Nightly repetition {index} could not start ({type(exc).__name__})",
                file=sys.stderr,
            )
            status = 1
        finally:
            print("::endgroup::", flush=True)
        print(f"Unit repetition {index}/3: {'PASS' if status == 0 else 'FAIL'}", flush=True)
        failed |= status != 0
    return int(failed)


def run_unit_tests(project_dir: str) -> int:
    apply_isolated_test_env(project_dir)
    repetitions = os.environ.get("PRKS_UNIT_REPETITIONS", "1")
    if repetitions not in ("1", "3"):
        raise ValueError("PRKS_UNIT_REPETITIONS must be 1 or 3")
    if repetitions == "3":
        report_path = os.environ.get("PRKS_JUNIT_REPORT")
        if not report_path or not report_path.endswith(".xml"):
            raise ValueError("nightly repetitions require PRKS_JUNIT_REPORT .xml path")
        return run_repeated_unit_tests(project_dir, report_path)
    from scripts.ci import unit_workers
    from scripts.ci.markdown_reads import skipped_reads, watch

    junit_path = os.environ.get("PRKS_JUNIT_REPORT")
    count = unit_workers.workers()
    if count > 1:
        outcome = unit_workers.run(project_dir, count)
        result, successful, opened_markdown = outcome, outcome.successful, outcome.opened
    else:
        opened_markdown = watch(project_dir)
        print("Discovering and running tests...")
        runner = unittest.TextTestRunner(
            verbosity=2,
            resultclass=JUnitTextTestResult if junit_path else None,
        )
        from scripts.ci import timing_record

        os.environ[timing_record.SILENCE] = "off"
        try:
            result = runner.run(unit_workers.discover(project_dir))
        finally:
            os.environ.pop(timing_record.SILENCE, None)
        successful = result.wasSuccessful()
    if junit_path:
        try_write_junit_report(result, junit_path, suite_name="PRKS unit and API tests")
    unlisted = skipped_reads(project_dir, opened_markdown)
    for path in unlisted:
        print(
            f"Unit suite read {path}; add it to READ_MARKDOWN_FILES in scripts/ci/docs_only.py",
            file=sys.stderr,
        )
    return 0 if successful and not unlisted else 1


def run_e2e_tests(project_dir: str) -> int:
    """Run the bounded parallel full E2E gate (same contract as scripts/e2e full).

    Uses --jobs 4 unless PRKS_E2E_JOBS is already set (run.py honors the env).
    The runner itself enforces PRKS_E2E_FULL_TIMEOUT (default 1200s).
    """
    from tests.e2e.harness import python_for_subprocess

    script = os.path.join(project_dir, "tests", "e2e", "run.py")
    cmd = [python_for_subprocess(), script]
    if not os.environ.get("PRKS_E2E_JOBS"):
        cmd.extend(["--jobs", "4"])
    return subprocess.call(cmd, cwd=project_dir)


def run_ux_tour(project_dir: str) -> int:
    from tests.e2e.harness import python_for_subprocess

    script = os.path.join(project_dir, "tests", "ux_tour", "run.py")
    return subprocess.call([python_for_subprocess(), script], cwd=project_dir)


def main(argv=None) -> int:
    project_dir = os.path.dirname(os.path.abspath(__file__))
    if project_dir not in sys.path:
        sys.path.insert(0, project_dir)

    mode = parse_mode(sys.argv[1:] if argv is None else argv)
    if mode == "ux-tour":
        return run_ux_tour(project_dir)

    preflight_rc = dependency_preflight(project_dir, mode)
    if preflight_rc != 0:
        return preflight_rc

    unit_rc = 0
    if mode in ("unit", "all"):
        unit_rc = run_unit_tests(project_dir)
        if mode == "unit":
            return unit_rc
        if unit_rc != 0:
            print("Skipping E2E because unit tests failed.", file=sys.stderr)
            return unit_rc
    return run_e2e_tests(project_dir)


if __name__ == "__main__":
    raise SystemExit(main())
