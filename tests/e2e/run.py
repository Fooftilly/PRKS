#!/usr/bin/env python3
"""Run real Chromium E2E against isolated temporary PRKS storage.

Never targets data/ or a live PRKS_STORAGE tree. Installs Chromium into
.playwright-browsers/ when this Playwright revision is missing. Fails if the
Playwright package is missing instead of reporting SKIP.

`--jobs 1` (the default) runs the suite in this process in the historical
order and is the mode to reach for when debugging. `--jobs N` shards individual
test IDs across N worker processes; each worker owns its own Playwright,
Chromium, PRKS subprocesses and port window, so per-test isolation is unchanged.

`--shard INDEX/TOTAL` selects one slice of that same deterministic partition for
an external runner (GitHub Actions matrix). Prefer ~4 CI runners × `--jobs 1`
over one runner × 4 local stacks.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from io import StringIO
from pathlib import Path
from typing import cast

REPO = Path(__file__).resolve().parents[2]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

os.environ["PRKS_E2E"] = "1"

from tests.e2e.harness import (
    NAV_TIMING_COUNT_KEYS,
    apply_e2e_playwright_env,
    clear_e2e_heartbeat,
    e2e_heartbeat,
    finish_test_profile,
    get_e2e_heartbeat,
    SERVER_EXIT_MARKER,
    python_for_subprocess,
    set_heartbeat_file,
    start_test_profile,
    stop_all_servers,
)
from tests.e2e import coverage_map
from tests.e2e.install_browser import ensure_chromium_installed
from tests.e2e.ci_gate_summary import format_e2e_gate_summary
from tests.e2e.policy import (
    FAILURE_DIAGNOSTICS_PATH,
    FULL_GATE_EXTERNAL_SHARDS,
    LAST_FAILED_PATH,
    MODULE_AFFINITY_ENV,
    PROFILE_ENV,
    ChangeDiscoveryError,
    benchmark_modes,
    ci_matrix_include,
    clear_failure_diagnostics,
    format_feature_catalog,
    aggregate_ci_gate_outcome,
    apply_manual_full_ci_shards,
    apply_manual_packaged_jobs,
    full_gate_timeout_s,
    frontend_browser_change_requires_full_ci,
    list_changed_paths,
    load_failure_diagnostics,
    load_last_failed,
    merge_last_failed,
    per_test_watchdog_s,
    plan_ci_e2e,
    plan_packaged_e2e,
    push_set_plan,
    refine_ci_plan_with_tests,
    report_banner,
    save_failure_diagnostics,
    save_last_failed,
    select_affected,
    select_features,
    select_smoke,
)
from tests.junit_reporting import JUnitResultMixin, try_write_junit_report
from tests.e2e.sharding import (
    BASELINE_TIMINGS_PATH,
    TIMINGS_PATH,
    agent_default_jobs,
    agent_resource_limits,
    aggregate_worker_results,
    assign_shards,
    format_slowest,
    load_timings,
    merge_timing_sources,
    merge_timings,
    parse_jobs,
    parse_shard,
    run_exit_code,
    save_timings,
    select_external_shard,
    shard_estimates,
    slowest_report_timings,
    worker_port_range,
)

# Bare test.id() lines printed by _TimingResult.startTest (not diag/unittest chatter).
_E2E_TEST_ID_LINE = re.compile(
    r"^tests\.e2e\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\.test_[A-Za-z0-9_]+$"
)
_E2E_DIAG_LINE = re.compile(r"^\[e2e-diag\]\s+(\S+)(?:\s+(\S+))?\s*$")
# Only static harness stages and exception classes may reach CI's early
# failure markers, regardless of whether the source is a worker or log file.
_SAFE_E2E_EARLY_STAGES = frozenset({
    "START", "STOP", "CHROMIUM_CLOSE", "CHROMIUM_LAUNCH",
    "SERVER_READY", "CONTEXT_READY", "APP_READY",
})
_SAFE_E2E_EARLY_EXCEPTIONS = frozenset({
    "AssertionError", "RuntimeError", "TimeoutError", "Error",
    "ValueError", "TypeError", "OSError", "KeyError",
    "AttributeError", "ConnectionError", "PermissionError",
    "FileNotFoundError", "NotImplementedError",
})


DEFAULT_E2E_MODULES = (
    "tests.e2e.test_app",
    "tests.e2e.test_offline",
    "tests.e2e.test_browse_offline",
    "tests.e2e.test_work_browsing",
    "tests.e2e.test_keyboard_navigation",
    "tests.e2e.test_progress_route_surface",
    "tests.e2e.test_publishers_route_surface",
    "tests.e2e.test_search_bangs",
    "tests.e2e.test_search_opens_at_match",
    "tests.e2e.test_places_in_notes",
    "tests.e2e.test_search_saved_views_route_surface",
    "tests.e2e.test_concepts_route_surface",
    "tests.e2e.test_positions_route_surface",
    "tests.e2e.test_projects_route_surface",
    "tests.e2e.test_projects_offline",
    "tests.e2e.test_arguments_route_surface",
    "tests.e2e.test_folder_library_route_surface",
    "tests.e2e.test_local_store_durability",
    "tests.e2e.test_browser_scope",
    "tests.e2e.test_library_epoch",
    "tests.e2e.test_editor_recovery_store",
    "tests.e2e.test_folders_offline",
    "tests.e2e.test_folders_durable",
    "tests.e2e.test_folder_reminders",
    "tests.e2e.test_looks",
    "tests.e2e.test_library_nav_folders",
    "tests.e2e.test_list_headers",
    "tests.e2e.test_named_workspaces",
    "tests.e2e.test_i18n",
    "tests.e2e.test_person_groups_offline",
    "tests.e2e.test_person_groups_durable",
    "tests.e2e.test_playlists_offline",
    "tests.e2e.test_playlists_durable",
    "tests.e2e.test_playlists_route_surface",
    "tests.e2e.test_command_palette_start",
    "tests.e2e.test_concepts_durable",
    "tests.e2e.test_positions_durable",
    "tests.e2e.test_arguments_durable",
    "tests.e2e.test_research_graph_offline",
    "tests.e2e.test_work_tags_offline",
    "tests.e2e.test_work_opens_offline",
    "tests.e2e.test_work_metadata_form",
    "tests.e2e.test_work_metadata_offline",
    "tests.e2e.test_work_source_offline",
    "tests.e2e.test_work_notes_offline",
    "tests.e2e.test_note_markdown",
    "tests.e2e.test_work_people_offline",
    "tests.e2e.test_pdf_viewer_navigation",
    "tests.e2e.test_pdf_reading_aids",
    "tests.e2e.test_comment_margin",
    "tests.e2e.test_work_layout",
    "tests.e2e.test_highlight_meanings",
    "tests.e2e.test_pdf_viewer_handle",
    "tests.e2e.test_pdf_page_labels",
    "tests.e2e.test_passages_viewer",
    "tests.e2e.test_person_create_offline",
    "tests.e2e.test_new_person",
    "tests.e2e.test_person_edit_offline",
    "tests.e2e.test_modal_lifecycle",
    "tests.e2e.test_page_states",
    "tests.e2e.test_work_file_states",
    "tests.e2e.test_graph_names",
    "tests.e2e.test_work_video",
    "tests.e2e.test_recordings",
    "tests.e2e.test_video_files",
    "tests.e2e.test_more_files",
    "tests.e2e.test_books",
    "tests.e2e.test_pictures",
    "tests.e2e.test_iiif",
    "tests.e2e.test_wait_for_async",
    # Undo of a change to files, also offline (#2330).
    "tests.e2e.test_undo_changes",
    # The status of an open file with one click (#588).
    "tests.e2e.test_work_status",
    # PG-C1 flows: restore through Settings, the Processing upload queue, the
    # Research-ACK fence.
    "tests.e2e.test_postgres_library_flows",
    # First-run setup in the browser (#612).
    "tests.e2e.test_first_run",
    # The research journey end to end and its failure paths (#1599).
    "tests.e2e.test_research_journey",
)

# Release-transition checks manipulate two distribution versions at one origin.
# They require the *unbundled source* and are intentionally excluded from the
# normal full/affected/published-distribution inventories. Still use this runner
# to get named test IDs, last-failed data, timing and targeted reproduction.
CLASSIC_SW_TRANSITIONS_MODULE = "tests.e2e.test_classic_sw_transitions"
AXE_ACCESSIBILITY_MODULE = "tests.e2e.test_axe_a11y"
OPT_IN_E2E_MODULES = (CLASSIC_SW_TRANSITIONS_MODULE, AXE_ACCESSIBILITY_MODULE)
E2E_MODULES = DEFAULT_E2E_MODULES
if os.environ.get("PRKS_E2E_CLASSIC_SW_TRANSITIONS") == "1":
    E2E_MODULES += (CLASSIC_SW_TRANSITIONS_MODULE,)

# Manual-only accessibility scans reuse this runner, but are excluded from
# default full/affected/release inventories and the classic-transitions mode.
if os.environ.get("PRKS_E2E_AXE") == "1":
    E2E_MODULES += (AXE_ACCESSIBILITY_MODULE,)

SLOWEST_LIMIT = 25
WORKER_POLL_S = 0.25
WORKER_STOP_TIMEOUT_S = 20.0
# Child of the full-gate deadline supervisor (Windows + POSIX).
FULL_GATE_CHILD_ENV = "PRKS_E2E_FULL_GATE_CHILD"


def _terminate_process_tree(proc: subprocess.Popen) -> None:
    """Best-effort terminate a supervised child and its descendants."""
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=WORKER_STOP_TIMEOUT_S,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=WORKER_STOP_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            pass
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (OSError, ProcessLookupError, AttributeError):
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        proc.wait(timeout=WORKER_STOP_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (OSError, ProcessLookupError, AttributeError):
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=WORKER_STOP_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            pass


def _run_with_deadline(cmd, timeout_s: int, *, env=None, cwd=None) -> int:
    """Run cmd under a wall-clock deadline; return exit code or 124 on timeout.

    Cross-platform: uses subprocess wait(timeout=…) plus process-tree kill.
    Covers any work the child performs (E2E shards, pointer capture, etc.).

    The supervised child is started in its own process group/session so an
    external `timeout(1)` / Ctrl+C targeting only this supervisor must not
    orphan workers or Chromium. Any abnormal supervisor exit (deadline,
    KeyboardInterrupt, SIGINT/SIGTERM) terminates the child tree before the
    supervisor returns or dies. Normal completion still returns the child's
    real exit code; deadline expiration remains 124.
    """
    if timeout_s <= 0:
        completed = subprocess.run(cmd, cwd=cwd, env=env)
        return completed.returncode

    popen_kwargs = {}
    if os.name == "nt":
        popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(cmd, cwd=cwd, env=env, **popen_kwargs)
    previous_handlers = {}

    def _on_signal(signum, frame):
        # Tear down the separate-session child before this process exits so an
        # outer `timeout 1200` SIGTERM (or Ctrl+C) cannot leave it orphaned.
        _terminate_process_tree(proc)
        prior = previous_handlers.get(signum, signal.SIG_DFL)
        try:
            signal.signal(signum, prior)
        except (OSError, ValueError, AttributeError):
            pass
        if signum == getattr(signal, "SIGINT", None):
            raise KeyboardInterrupt
        try:
            signal.signal(signum, signal.SIG_DFL)
        except (OSError, ValueError, AttributeError):
            pass
        try:
            os.kill(os.getpid(), signum)
        except OSError:
            raise SystemExit(128 + int(signum))

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            previous_handlers[sig] = signal.signal(sig, _on_signal)
        except (OSError, ValueError, AttributeError):
            # Unsupported on this platform/thread — finally still cleans up.
            pass

    try:
        try:
            return proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            print(
                "full E2E gate exceeded %ds hard limit" % timeout_s,
                file=sys.stderr,
            )
            _terminate_process_tree(proc)
            print("E2E FAIL (full) — hard timeout", file=sys.stderr)
            # Supervisor path: the child never reaches post-run persistence.
            _persist_failure_diagnostics(
                {
                    "kind": "full-gate-timeout",
                    "failed_ids": [],
                    "stuck_test_id": "",
                    "last_stage": "",
                    "watchdog": False,
                    "detail": (
                        "full E2E gate exceeded %ds hard limit (no automatic retry)"
                        % timeout_s
                    ),
                }
            )
            return 124
        except KeyboardInterrupt:
            _terminate_process_tree(proc)
            raise
    finally:
        # Unconditional: leave no supervised orphan on any abnormal exit path.
        if proc.poll() is None:
            _terminate_process_tree(proc)
        for sig, handler in previous_handlers.items():
            try:
                signal.signal(sig, handler)
            except (OSError, ValueError, AttributeError):
                pass


def _supervise_full_gate(argv, timeout_s: int) -> int:
    """Re-exec this runner as a child and enforce one wall-clock deadline.

    The child runs chromium install, serial/parallel E2E, last-failed merge,
    and pointer_capture under the same PRKS_E2E_FULL_TIMEOUT budget. Works on
    Windows and POSIX via subprocess deadline supervision.
    """
    env = os.environ.copy()
    env[FULL_GATE_CHILD_ENV] = "1"
    cmd = [
        python_for_subprocess(),
        str(REPO / "tests" / "e2e" / "run.py"),
        *(argv if argv is not None else []),
    ]
    print(
        "Full-gate hard limit: %ds (PRKS_E2E_FULL_TIMEOUT; 0 disables)"
        % timeout_s
    )
    return _run_with_deadline(cmd, timeout_s, env=env, cwd=str(REPO))


def _skipped_test_ids(skipped) -> list[str]:
    """Recover rerunnable parent IDs, never SubTest parameter reprs or reasons."""
    ids = set()
    for test, _reason in skipped:
        parent = getattr(test, "test_case", None)
        # _SubTest.id() appends reprs of parameter values. Only a real
        # TestCase parent is safe to use; mocks are not subtests.
        case = parent if isinstance(parent, unittest.TestCase) else test
        ids.add(case.id())
    return sorted(ids)


def _unexpected_skips_error(skipped) -> str | None:
    """Reject skipped Chromium cases; print only parent test IDs, no reasons."""
    ids = _skipped_test_ids(skipped)
    if not ids:
        return None
    return "E2E skipped %d selected test(s): %s" % (
        len(ids), ", ".join(ids[:3])
    )


def _execution_count_error(selected_ids, executed_count: int) -> str | None:
    """Check unittest's actual execution count separately from timing-map keys."""
    expected = len(selected_ids)
    if executed_count == expected:
        return None
    return "E2E execution count mismatch: selected=%d completed=%d" % (
        expected, executed_count,
    )


def _external_shard_completion_error(selected_ids, observed) -> str | None:
    """Reject green shards that silently omit or invent test completions.

    Timings are captured by unittest stopTest, independently of test discovery.
    The count check separately detects duplicate executions of selected IDs.
    This applies to both source and packaged E2E without extra CI jobs.
    """
    selected = list(selected_ids)
    expected = set(selected)
    completed = set(observed)
    if len(selected) != len(expected):
        return "external shard selected duplicate test IDs"
    missing = sorted(expected - completed)
    extra = sorted(completed - expected)
    if not missing and not extra:
        return None
    return (
        "external E2E shard completion mismatch: selected=%d completed=%d; "
        "missing=%d (%s); unexpected=%d (%s)"
        % (
            len(selected), len(completed), len(missing),
            ", ".join(missing[:3]) or "-",
            len(extra), ", ".join(extra[:3]) or "-",
        )
    )


def _executed_ids_from_observation(observed, failed_ids) -> list:
    """IDs that actually completed this run (timings + any reported failures)."""
    executed = list(observed or ())
    seen = set(executed)
    for tid in failed_ids or ():
        if tid not in seen:
            executed.append(tid)
            seen.add(tid)
    return executed


class _TimingResult(JUnitResultMixin, unittest.TextTestResult):
    """TextTestResult that also records wall-clock duration per test ID."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.timings = {}
        self.phase_timings = {}
        self._started_at = None
        self._early_failure_count = 0

    def _print_early_failure(self, kind, test, exc_info):
        """Emit bounded, content-free failure context before the suite ends.

        unittest normally defers tracebacks until its final summary; an outer
        E2E hard timeout can kill that summary after dozens of errors. Print
        only fixed-shape test ids, exception class and a bounded stage, never
        exception messages, selectors, stack traces or library data.
        """
        self._early_failure_count += 1
        if self._early_failure_count > 3:
            return
        test_id = str(test.id())
        # The test name must be the actual unittest identity from a known
        # static E2E module; merely matching a filename-shaped private value
        # is not sufficient to allow it into CI logs.
        module = type(test).__module__
        if (
            not isinstance(test, unittest.TestCase)
            or (
                module not in E2E_MODULES
                and module != "tests.e2e.runner_selfcheck_cases"
            )
            or test_id != unittest.TestCase.id(test)
            or not _E2E_TEST_ID_LINE.fullmatch(test_id)
        ):
            test_id = "(unavailable)"
        exception = getattr(exc_info[0], "__name__", "")
        # Do not trust an arbitrary dynamic class name just because it fits
        # the expected character pattern.
        if exception not in _SAFE_E2E_EARLY_EXCEPTIONS:
            exception = "unknown"
        stage = str((get_e2e_heartbeat() or {}).get("stage") or "")
        # Stages are fixed harness labels, not arbitrary supplied strings.
        if stage not in _SAFE_E2E_EARLY_STAGES:
            stage = "unknown"
        print(
            "[e2e-early-failure] %s %s exception=%s stage=%s"
            % (kind, test_id, exception, stage),
            flush=True,
        )

    def addError(self, test, err):
        super().addError(test, err)
        self._print_early_failure("ERROR", test, err)

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._print_early_failure("FAIL", test, err)

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._print_early_failure("SUBTEST", test, err)

    def startTest(self, test):
        self._started_at = time.perf_counter()
        start_test_profile(test.id())
        # Workers redirect stdout to their log file; print the id so a hung
        # shard names the test it never left (TextTestRunner stream is StringIO).
        print(test.id(), flush=True)
        e2e_heartbeat("START", test.id(), begin_test=True)
        super().startTest(test)

    def stopTest(self, test):
        e2e_heartbeat("STOP", test.id(), end_test=True)
        super().stopTest(test)
        if self._started_at is not None:
            self.timings[test.id()] = time.perf_counter() - self._started_at
            self._started_at = None
        phases = finish_test_profile(test.id())
        if phases:
            self.phase_timings[test.id()] = phases


def _result_factory(stream, descriptions, verbosity):
    return _TimingResult(stream, descriptions, verbosity)


def discover_test_ids(modules=E2E_MODULES):
    """Every individual unittest test ID in the E2E suite, in load order."""
    loader = unittest.TestLoader()
    ids = []
    for name in modules:
        _flatten(loader.loadTestsFromName(name), ids)
    return ids


def invalid_e2e_discovery_ids(all_ids):
    """Return IDs that are not real ``tests.e2e.*`` cases (e.g. ``_FailedTest``).

    ``unittest`` import failures become ``unittest.loader._FailedTest.*`` without
    raising; CI planning must reject those so shard sizing cannot undercount.
    """
    return [
        test_id
        for test_id in all_ids
        if not str(test_id).startswith("tests.e2e.")
    ]


def _flatten(suite, out):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            _flatten(item, out)
        elif isinstance(item, unittest.TestCase):
            out.append(item.id())
        else:  # pragma: no cover - _FailedTest and friends
            out.append(str(item))


def _suite_for(test_ids):
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for test_id in test_ids:
        suite.addTests(loader.loadTestsFromName(test_id))
    return suite


def _run_pointer_capture() -> int:
    env = os.environ.copy()
    env["PRKS_E2E"] = "1"
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(apply_e2e_playwright_env())
    env["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"
    proc = subprocess.run(
        [python_for_subprocess(), str(REPO / "tests" / "browser" / "pointer_capture.py")],
        cwd=str(REPO),
        env=env,
    )
    return proc.returncode


def _print_slowest(timings, limit=SLOWEST_LIMIT):
    lines = format_slowest(timings, limit)
    if not lines:
        return
    print("")
    print("Slowest E2E tests:")
    print("")
    for line in lines:
        print(line)


def _persist_timings(observed, known_ids):
    path = REPO / TIMINGS_PATH
    merged = merge_timings(load_timings(path), observed, known_ids)
    if merged:
        save_timings(path, merged)


def _apply_runtime_modes(args) -> tuple:
    """Export CLI benchmark flags, then decide the effective benchmark modes once.

    ``--profile`` / ``--module-affinity-pilot`` configure the harness through
    PRKS_E2E_PROFILE / PRKS_E2E_MODULE_AFFINITY_PILOT, and those variables are
    equally supported on their own. Exporting first and asking the environment after
    keeps one canonical decision for both entry paths, so an env-only benchmark
    run cannot train ``.tests/e2e-timings.json`` (poisoning later shard
    balancing) or mutate last-failed state that ordinary runs rely on.
    """
    if args.profile:
        os.environ[PROFILE_ENV] = "1"
    if args.module_affinity_pilot:
        os.environ[MODULE_AFFINITY_ENV] = "1"
    return benchmark_modes(os.environ)


# --- worker mode ---------------------------------------------------------


def _install_shutdown_handlers(index: int) -> None:
    """Tear down PRKS subprocesses when the parent terminates this worker.

    A signal does not run unittest cleanups, so without this a --fail-fast
    stop (or a Ctrl-C reaching the group) would leave the shard's live PRKS
    server and its TemporaryDirectory behind.
    """

    def _shutdown(signum, _frame):
        stopped = stop_all_servers()
        print(
            "[worker %d] signal %d: stopped %d server(s)" % (index, signum, stopped),
            file=sys.stderr,
            flush=True,
        )
        os._exit(1)

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _shutdown)
        except (ValueError, OSError):  # pragma: no cover - non-main thread
            pass

    # A parent that is SIGKILLed cannot signal anyone, so the shard would run
    # on unsupervised with a live PRKS server. Re-parenting is the observable
    # symptom; poll for it cheaply.
    original_ppid = os.getppid()

    def _watch_parent():
        while True:
            time.sleep(1.0)
            if os.getppid() != original_ppid:
                stopped = stop_all_servers()
                print(
                    "[worker %d] parent exited: stopped %d server(s)" % (index, stopped),
                    file=sys.stderr,
                    flush=True,
                )
                os._exit(1)

    threading.Thread(target=_watch_parent, daemon=True).start()


def _safe_watchdog_stage(stage) -> str:
    """Only fixed harness stages may enter timeout logs or artifacts."""
    if not isinstance(stage, str):
        return "unknown"
    # Explicit lifecycle phases emitted by OfflineWorkMetadataTests.start
    # remain useful when a test hangs in its cleanup stack. Keep this
    # watchdog-only: early failure markers have a narrower, fixed vocabulary.
    if stage in _SAFE_E2E_EARLY_STAGES or stage in {
        "BETWEEN_TESTS", "BODY_DONE", "CONTEXT_CLOSED", "SERVER_STOPPED",
        "CHROMIUM_RECYCLE",
    }:
        return stage
    if re.fullmatch(r"CHROMIUM_RECYCLE after_[0-9]{1,5}_contexts", stage):
        return stage
    return "unknown"


def _safe_watchdog_heartbeat(worker, hb: dict) -> dict:
    """Validate a timeout identity against the worker's assigned test IDs."""
    return {
        "test_id": _safe_worker_test_id(hb.get("test_id"), worker.get("shard")),
        "stage": _safe_watchdog_stage(hb.get("stage")),
    }


def _format_watchdog_detail(hb: dict, threshold_s: int, age_s: float) -> str:
    tid = _safe_worker_test_id((hb or {}).get("test_id")) or "(unknown)"
    stage = _safe_watchdog_stage((hb or {}).get("stage"))
    return (
        "per-test watchdog: test=%s stage=%s age=%.0fs threshold=%ds "
        "(no automatic retry)"
        % (tid, stage, age_s, threshold_s)
    )


def _finalize_failure_diagnostics(
    *,
    ok: bool,
    failed_ids,
    tier: str,
    note: str,
    persist_history: bool,
    pointer_returncode,
) -> None:
    """Write or clear ``.tests/e2e-failure-diagnostics.json`` after the run.

    Called only after selected E2E tests and, when enabled, pointer capture.
    A green suite clears a stale snapshot. Pointer-capture failure persists a
    privacy-safe record (no screenshots, traces, or library content) instead
    of clearing. E2E failures keep the existing test snapshot; pointer capture
    does not run in that case.
    """
    pointer_failed = pointer_returncode not in (None, 0)
    if not ok and persist_history:
        # Watchdog / parallel paths already wrote; refresh last-failed attach
        # and fill serial assertion gaps without inventing a prior-run kind.
        existing = load_failure_diagnostics(REPO / FAILURE_DIAGNOSTICS_PATH) or {}
        hb = get_e2e_heartbeat()
        stuck = ""
        if failed_ids:
            stuck = failed_ids[0]
        elif hb.get("test_id"):
            stuck = str(hb.get("test_id") or "")
        if existing.get("kind"):
            payload = dict(existing)
            payload["failed_ids"] = list(failed_ids) or list(
                existing.get("failed_ids") or []
            )
            if stuck and not payload.get("stuck_test_id"):
                payload["stuck_test_id"] = stuck
            payload["tier"] = tier
            payload["note"] = note
            _persist_failure_diagnostics(payload)
        else:
            _persist_failure_diagnostics(
                {
                    "kind": "failure",
                    "failed_ids": list(failed_ids),
                    "stuck_test_id": stuck,
                    "last_stage": str(hb.get("stage") or ""),
                    "watchdog": False,
                    "detail": "",
                    "tier": tier,
                    "note": note,
                }
            )
        return
    if ok and pointer_failed:
        persist_pointer_capture_failure(pointer_returncode)
        return
    if ok:
        # Success, including --no-pointer-capture and benchmark passes, must
        # not leave a prior failure snapshot for this run.
        clear_failure_diagnostics(REPO / FAILURE_DIAGNOSTICS_PATH)


def persist_pointer_capture_failure(returncode) -> bool:
    """Write the privacy-safe pointer-capture snapshot and report success.

    Same payload the local runner stores when tests pass and pointer capture
    fails. No screenshots, traces, or library content. CI's pointer job calls
    this directly because that job does not go through ``main()``.
    """
    try:
        return bool(
            save_failure_diagnostics(
                REPO / FAILURE_DIAGNOSTICS_PATH,
                {
                    "kind": "pointer-capture",
                    "failed_ids": [],
                    "watchdog": False,
                    "pointer_capture_returncode": returncode,
                },
            )
        )
    except Exception:
        return False


def _persist_failure_diagnostics(payload: dict) -> None:
    """Best-effort machine-readable failure snapshot under ``.tests/``.

    Intended for CI artifact upload after shard failure. Omits unittest
    traces and library content — only ids, stages, and worker metadata.
    """
    data = dict(payload or {})
    last = load_last_failed(REPO / LAST_FAILED_PATH)
    if last is not None and "last_failed" not in data:
        data["last_failed"] = {
            "test_ids": list(last.get("test_ids") or []),
            "meta": dict(last.get("meta") or {}),
        }
    try:
        save_failure_diagnostics(REPO / FAILURE_DIAGNOSTICS_PATH, data)
    except Exception:
        pass


def _privacy_safe_detail(report: dict | None, *, watchdog: bool, shard=None) -> str:
    """Retain only validated runner-authored details, never unittest traces."""
    detail = str((report or {}).get("detail") or "").strip()
    if watchdog:
        match = re.fullmatch(
            r"per-test watchdog: test=(\S+) stage=(.+?) "
            r"age=(\d+)s threshold=(\d+)s \(no automatic retry\)",
            detail,
        )
        if match:
            tid, stage = match.group(1), match.group(2)
            if (tid == "(unknown)" or _safe_worker_test_id(tid, shard)) and (
                _safe_watchdog_stage(stage) == stage
            ):
                return detail
    if (report or {}).get("kind") == "execution-count-mismatch":
        if re.fullmatch(r"E2E execution count mismatch: selected=\d+ completed=\d+", detail):
            return detail
    if (report or {}).get("kind") == "unexpected-skip":
        ids = list((report or {}).get("failed_ids") or [])
        # Reconstruct a fixed-format summary from safe parent test IDs.
        # Never forward raw unittest text, skip reasons, or subtest parameters.
        if ids and all(
            isinstance(tid, str)
            and re.fullmatch(r"tests\.e2e\.[A-Za-z0-9_.]+", tid)
            for tid in ids
        ):
            return "E2E skipped %d selected test(s): %s" % (
                len(ids), ", ".join(sorted(set(ids))[:3])
            )
    return ""


def _write_watchdog_report(
    report_file: str, detail: str, test_id: str, *, stage: str = ""
) -> None:
    if not report_file:
        return
    report = {
        "index": -1,
        "tests": 1 if test_id else 0,
        "failures": 0,
        "errors": 1,
        "skipped": 0,
        "failed_ids": [test_id] if test_id else [],
        "timings": {},
        "phase_timings": {},
        "output": "",
        "detail": detail,
        "stage": str(stage or ""),
        "watchdog": True,
    }
    try:
        with open(report_file, "w", encoding="utf-8") as handle:
            json.dump(report, handle)
    except OSError:
        pass


def _persist_watchdog_diagnostics(
    *,
    test_id: str,
    stage: str,
    detail: str,
    worker_index: int | None = None,
    report: dict | None = None,
) -> None:
    """Write watchdog attribution into ``.tests/`` before the worker dies."""
    tid = str(test_id or "").strip()
    payload = {
        "kind": "watchdog",
        "failed_ids": [tid] if tid else [],
        "stuck_test_id": tid,
        "last_stage": str(stage or ""),
        "watchdog": True,
        "detail": detail if detail.startswith("per-test watchdog:") else "",
    }
    if worker_index is not None:
        payload["worker_index"] = int(worker_index)
    if report is not None:
        payload["report"] = {
            "watchdog": bool(report.get("watchdog")),
            "failed_ids": list(report.get("failed_ids") or []),
            "errors": report.get("errors"),
            "failures": report.get("failures"),
            "returncode": report.get("returncode"),
            "stage": str(report.get("stage") or stage or ""),
        }
    _persist_failure_diagnostics(payload)


def _persist_watchdog_last_failed(test_id: str) -> None:
    """Best-effort last-failed write before serial ``os._exit`` (main never returns)."""
    tid = str(test_id or "").strip()
    if not tid:
        return
    if benchmark_modes():
        return
    path = REPO / LAST_FAILED_PATH
    previous = load_last_failed(path)
    previous_ids = (previous or {}).get("test_ids") or []
    unresolved = merge_last_failed(previous_ids, [], [tid])
    save_last_failed(
        path,
        unresolved,
        meta={"source": "per-test-watchdog"},
    )


def _install_test_watchdog(
    index: int,
    report_file: str | None = None,
    *,
    persist_last_failed: bool = False,
) -> None:
    """Kill this worker if one test exceeds the hang threshold.

    Separate from Playwright assertion timeouts and from the full-suite
    PRKS_E2E_FULL_TIMEOUT. Names the stuck test id + latest diagnostic stage,
    tears down PRKS servers, and exits without retrying.

    Fires on an armed activity clock even when there is no unittest id yet
    (setUpModule / tearDownModule Chromium fixtures).
    """
    threshold = per_test_watchdog_s()
    if threshold <= 0:
        return
    poll_s = min(1.0, max(0.1, threshold / 10.0))

    def _watch():
        while True:
            time.sleep(poll_s)
            hb = get_e2e_heartbeat()
            tid = _safe_worker_test_id(hb.get("test_id"))
            stage = _safe_watchdog_stage(hb.get("stage"))
            started = float(hb.get("test_started_mono") or 0.0)
            if started <= 0:
                continue
            age = time.monotonic() - started
            if age < threshold:
                continue
            detail = _format_watchdog_detail(
                {"test_id": tid, "stage": stage}, threshold, age
            )
            print(
                "[worker %d] %s" % (index, detail),
                file=sys.stderr,
                flush=True,
            )
            try:
                stop_all_servers()
            except Exception:
                pass
            _write_watchdog_report(
                report_file or "",
                detail,
                tid,
                stage=stage,
            )
            if persist_last_failed:
                try:
                    _persist_watchdog_last_failed(tid)
                except Exception:
                    pass
            try:
                _persist_watchdog_diagnostics(
                    test_id=tid,
                    stage=stage,
                    detail=detail,
                    worker_index=index,
                )
            except Exception:
                pass
            clear_e2e_heartbeat()
            os._exit(124)

    threading.Thread(target=_watch, daemon=True, name="e2e-test-watchdog").start()


def run_worker(
    index: int,
    jobs: int,
    tests_file: str,
    report_file: str,
    fail_fast: bool = False,
    *,
    enable_watchdog: bool = False,
) -> int:
    """Execute one shard and write a machine-readable report. Never raises.

    Watchdog installation is opt-in (``enable_watchdog=True``) so direct helper
    calls from unit tests do not leave a daemon monitoring later work. The CLI
    worker dispatch path opts in.
    """
    set_heartbeat_file(os.environ.get("PRKS_E2E_HEARTBEAT_FILE"))
    _install_shutdown_handlers(index)
    if enable_watchdog:
        _install_test_watchdog(index, report_file)
    with open(tests_file, encoding="utf-8") as handle:
        test_ids = json.load(handle)
    stream = StringIO()
    report = {
        "index": index,
        "tests": 0,
        "failures": 0,
        "errors": 0,
        "skipped": 0,
        "failed_ids": [],
        "timings": {},
        "phase_timings": {},
        "output": "",
        "detail": "",
    }
    rc = 1
    try:
        apply_e2e_playwright_env()
        started = time.perf_counter()
        runner = unittest.TextTestRunner(
            stream=stream,
            verbosity=2,
            failfast=fail_fast,
            resultclass=_result_factory,
        )
        # resultclass=_result_factory makes every run return a _TimingResult.
        result = cast(_TimingResult, runner.run(_suite_for(test_ids)))
        report["duration"] = time.perf_counter() - started
        report["tests"] = result.testsRun
        report["failures"] = len(result.failures)
        report["errors"] = len(result.errors)
        report["skipped"] = len(result.skipped)
        report["failed_ids"] = sorted(set(
            _failed_ids_from_result(result) + _skipped_test_ids(result.skipped)
        ))
        report["timings"] = {k: round(v, 3) for k, v in result.timings.items()}
        report["phase_timings"] = result.phase_timings
        report["detail"] = _failure_detail(result)
        rc = 0 if result.wasSuccessful() else 1
        if rc == 0:
            count_error = _execution_count_error(test_ids, result.testsRun)
            if count_error:
                report["kind"] = "execution-count-mismatch"
                report["detail"] = count_error
                rc = 1
        if rc == 0:
            skip_error = _unexpected_skips_error(result.skipped)
            if skip_error:
                report["kind"] = "unexpected-skip"
                report["detail"] = skip_error
                rc = 1
        junit_dir = os.environ.get("PRKS_JUNIT_REPORT_DIR")
        if junit_dir:
            try_write_junit_report(
                result,
                Path(junit_dir) / f"e2e-worker-{index}.xml",
                suite_name="PRKS E2E",
            )
    except BaseException as exc:  # noqa: BLE001 - must still report, then re-raise nothing
        report["errors"] = (report["errors"] or 0) + 1
        report["detail"] = "worker %d raised %s: %s" % (index, type(exc).__name__, exc)
        rc = 1
    finally:
        clear_e2e_heartbeat()
        report["output"] = stream.getvalue()
        try:
            with open(report_file, "w", encoding="utf-8") as handle:
                json.dump(report, handle)
        except OSError:
            rc = 1
    return rc


def _failure_detail(result) -> str:
    chunks = []
    for label, group in (("FAIL", result.failures), ("ERROR", result.errors)):
        for test, trace in group:
            chunks.append("%s: %s\n%s" % (label, test.id(), trace))
    return "\n".join(chunks)


# harness.finish_pending_teardown() raises a background teardown's failure in
# the next test; the failed teardown's own test is named in the message.
_TEARDOWN_FAILURE = re.compile(r"PRKS E2E teardown of (tests\.[\w.]+) (?:failed|did not finish)")


def _failed_ids_from_result(result) -> list:
    ids = []
    for group in (result.failures, result.errors):
        for test, trace in group:
            ids.append(test.id())
            # Also the test whose server's teardown failed, so --last-failed
            # reruns it and not only the test that reported it.
            ids.extend(m for m in _TEARDOWN_FAILURE.findall(trace or "") if m not in ids)
    return ids


# --- parallel parent -----------------------------------------------------


def _spawn_worker(index, jobs, shard, workdir, browsers_path, fail_fast=False):
    tests_file = workdir / ("shard-%d.json" % index)
    report_file = workdir / ("report-%d.json" % index)
    log_file = workdir / ("worker-%d.log" % index)
    heartbeat_file = workdir / ("heartbeat-%d.json" % index)
    tests_file.write_text(json.dumps(shard), encoding="utf-8")
    base, end = worker_port_range(index, jobs)
    span = end - base + 1
    env = os.environ.copy()
    env["PRKS_E2E"] = "1"
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(browsers_path)
    env["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"
    env["PRKS_E2E_PORT_BASE"] = str(base)
    env["PRKS_E2E_PORT_SPAN"] = str(span)
    env["PRKS_E2E_WORKER"] = str(index)
    env["PRKS_E2E_HEARTBEAT_FILE"] = str(heartbeat_file)
    handle = open(log_file, "w", encoding="utf-8")
    cmd = [
        python_for_subprocess(),
        str(REPO / "tests" / "e2e" / "run.py"),
        "--worker-index",
        str(index),
        "--worker-count",
        str(jobs),
        "--tests-file",
        str(tests_file),
        "--report-file",
        str(report_file),
    ]
    if fail_fast:
        # Parent fail-fast stops peer shards; this stops later tests *inside*
        # this shard so agent/dev mode does not keep launching Chromium after
        # the first failure on the same worker.
        cmd.append("--fail-fast")
    popen_kwargs = {
        "cwd": str(REPO),
        "env": env,
        "stdout": handle,
        "stderr": subprocess.STDOUT,
    }
    # Own process group/session so parent tree-kill reaps PRKS servers and
    # Chromium descendants when the worker is force-stopped on timeout.
    if os.name == "nt":
        popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(cmd, **popen_kwargs)
    return {
        "index": index,
        "proc": proc,
        "handle": handle,
        "report_file": report_file,
        "log_file": log_file,
        "early_marker_offset": 0,
        "early_marker_count": 0,
        "early_marker_skip_overlong": False,
        "heartbeat_file": heartbeat_file,
        "shard": shard,
        "started": time.perf_counter(),
    }


def _stop_worker(worker):
    proc = worker["proc"]
    if proc.poll() is not None:
        return
    _terminate_process_tree(proc)


def _read_report(worker):
    try:
        with open(worker["report_file"], encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def _sanitize_worker_report(report, shard):
    """Never promote unassigned worker-report IDs into last-failed data."""
    if report is None:
        return None
    report["failed_ids"] = [
        tid for tid in (report.get("failed_ids") or [])
        if _safe_worker_test_id(tid, shard)
    ]
    if report.get("watchdog"):
        report["stage"] = _safe_watchdog_stage(report.get("stage"))
        report["detail"] = _privacy_safe_detail(
            report, watchdog=True, shard=shard
        )
    return report


def _tail(path, limit=4000):
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            return handle.read()[-limit:]
    except OSError:
        return ""


def _validated_early_failure_marker(line: str, shard) -> str:
    """Return only a fixed-shape, allowlisted marker from a known shard."""
    fields = line.rstrip("\r\n").split(" ")
    if len(fields) != 5 or fields[0] != "[e2e-early-failure]":
        return ""
    _, kind, test_id, exc, stage = fields
    if kind not in ("ERROR", "FAIL", "SUBTEST"):
        return ""
    if test_id != "(unavailable)" and (
        not _E2E_TEST_ID_LINE.fullmatch(test_id) or test_id not in shard
    ):
        return ""
    if not exc.startswith("exception=") or (
        exc[len("exception="):] not in _SAFE_E2E_EARLY_EXCEPTIONS
        and exc != "exception=unknown"
    ):
        return ""
    if not stage.startswith("stage=") or (
        stage[len("stage="):] not in _SAFE_E2E_EARLY_STAGES
        and stage != "stage=unknown"
    ):
        return ""
    return line.rstrip("\r\n")


def _forward_early_failure_markers(worker) -> None:
    """Stream up to three sanitized worker-log markers before gate timeout.

    Track a seekable cursor instead of rereading accumulated log output. The
    bounded reader rejects incomplete or oversized lines without echoing any
    unverified content.
    """
    if worker.get("early_marker_count", 0) >= 3:
        return
    try:
        with open(worker["log_file"], encoding="utf-8", errors="replace") as handle:
            handle.seek(worker.get("early_marker_offset", 0))
            while worker.get("early_marker_count", 0) < 3:
                line = handle.readline(512)
                if not line:
                    break
                if not line.endswith("\n") and len(line) < 512:
                    # This is the writer's incomplete last line; read it later.
                    break
                worker["early_marker_offset"] = handle.tell()
                if worker.get("early_marker_skip_overlong"):
                    if line.endswith("\n"):
                        worker["early_marker_skip_overlong"] = False
                    continue
                if not line.endswith("\n"):
                    # Ignore every fragment through the end of a long line.
                    worker["early_marker_skip_overlong"] = True
                    continue
                marker = _validated_early_failure_marker(
                    line, worker.get("shard", ())
                )
                if marker:
                    worker["early_marker_count"] = (
                        worker.get("early_marker_count", 0) + 1
                    )
                    print("[E2E %d] %s" % (worker["index"] + 1, marker), flush=True)
    except OSError:
        # Best-effort telemetry cannot alter E2E verdicts or test isolation.
        return


def _read_heartbeat(path) -> dict | None:
    if not path:
        return None
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return data


def _safe_worker_test_id(test_id, shard=None) -> str:
    """Only attribute a genuine, complete E2E id from the worker's own shard."""
    if not isinstance(test_id, str) or not _E2E_TEST_ID_LINE.fullmatch(test_id):
        return ""
    if shard is not None and test_id not in shard:
        return ""
    return test_id


def _last_started_test(log_file, shard=None) -> str:
    """Last test id a worker printed before hanging (see _TimingResult.startTest).

    ``startTest`` prints a bare ``test.id()`` line. Diagnostic / recycle /
    unittest chatter after that must not steal attribution — only lines that
    look like E2E test ids count.
    """
    last = ""
    try:
        with open(log_file, encoding="utf-8", errors="replace") as handle:
            for ln in handle:
                # A prefix match misattributes lines such as
                # "test_id <arbitrary worker chatter>" to the last test.
                # startTest emits the bare id plus a newline, not a suffix.
                s = ln.rstrip("\r\n")
                if _safe_worker_test_id(s, shard):
                    last = s
    except OSError:
        return ""
    return last


def _last_diag_stage(log_file) -> tuple[str, str]:
    """Latest ``[e2e-diag] STAGE [test_id]`` pair from a worker log (if any)."""
    stage = ""
    tid = ""
    try:
        with open(log_file, encoding="utf-8", errors="replace") as handle:
            for ln in handle:
                match = _E2E_DIAG_LINE.match(ln.strip())
                if match:
                    stage = match.group(1) or ""
                    tid = match.group(2) or tid
    except OSError:
        return "", ""
    return stage, tid


def _current_heartbeat_test_id(worker) -> str:
    """In-flight unittest id from the heartbeat file, or empty.

    ``stopTest`` and ``clear_e2e_heartbeat`` drop ``test_id`` before the
    report is written. An empty id means nothing is currently running — the
    worker log is not a substitute, because its last line may be a test that
    already passed.
    """
    hb = _read_heartbeat(worker.get("heartbeat_file"))
    if not hb:
        return ""
    return _safe_worker_test_id(
        hb.get("test_id"), worker.get("shard")
    )


def _hang_attribution(worker) -> tuple[str, str]:
    """Best-effort (test_id, stage) for diagnostic text.

    Prefer the heartbeat. The log / diag-line fallback names whatever printed
    last so a human can see it; it must not be stored as a failed test id.
    """
    hb = _read_heartbeat(worker.get("heartbeat_file"))
    if hb and (hb.get("test_id") or hb.get("stage")):
        # Do not promote an out-of-shard, malformed or stale heartbeat id.
        # Stage-only fixture heartbeats intentionally do not use log test ids:
        # those may belong to the previous *completed* test.
        return _current_heartbeat_test_id(worker), _safe_watchdog_stage(hb.get("stage"))
    last = _last_started_test(worker["log_file"], worker.get("shard"))
    stage, diag_tid = _last_diag_stage(worker["log_file"])
    return (last or _safe_worker_test_id(diag_tid, worker.get("shard")),
            _safe_watchdog_stage(stage))


def _worker_exceeded_watchdog(worker, threshold_s: int) -> tuple[bool, dict | None, float]:
    """True when the worker's in-flight activity wall age exceeds the threshold."""
    if threshold_s <= 0:
        return False, None, 0.0
    hb = _read_heartbeat(worker.get("heartbeat_file"))
    if not hb:
        return False, None, 0.0
    started = float(hb.get("test_started_wall") or 0.0)
    if started <= 0:
        return False, hb, 0.0
    age = time.time() - started
    return age >= threshold_s, hb, age


def _print_hung_worker(worker, jobs, *, reason: str = "hung / no report"):
    """Name the in-flight test + stage when a shard dies without finishing."""
    tid, stage = _hang_attribution(worker)
    print("", file=sys.stderr)
    print("--- Worker %d/%d %s ---" % (worker["index"] + 1, jobs, reason), file=sys.stderr)
    if tid:
        print("last started test: %s" % tid, file=sys.stderr)
    else:
        print("last started test: (worker log empty or unreadable)", file=sys.stderr)
    if stage:
        print("last diagnostic stage: %s" % stage, file=sys.stderr)
    else:
        print("last diagnostic stage: (none)", file=sys.stderr)
    sys.stderr.flush()


def run_parallel(test_ids, jobs, timings, fail_fast) -> tuple[bool, dict, list, dict]:
    buckets = assign_shards(test_ids, jobs, timings)
    estimates = shard_estimates(buckets, timings)
    browsers_path = apply_e2e_playwright_env()
    observed = {}
    phase_timings = {}
    reports = []
    failed_ids = []
    worker_failure_records = []
    started = time.perf_counter()

    with tempfile.TemporaryDirectory(prefix="prks-e2e-jobs-") as raw:
        workdir = Path(raw)
        workers = []

        def _shutdown(signum, _frame):
            # A signal does not run the finally below, so stop the shards here
            # rather than leaving four Chromiums and four PRKS servers behind.
            # Print in-flight test ids first — the temp workdir is deleted when
            # this with-block unwinds, and hard-timeout SIGTERM is the common
            # path for a single hung shard after its peer finished cleanly.
            for worker in workers:
                _forward_early_failure_markers(worker)
                if worker["proc"].poll() is None:
                    _print_hung_worker(worker, jobs)
                _stop_worker(worker)
            print("[E2E] terminated by signal %d" % signum, file=sys.stderr, flush=True)
            raise KeyboardInterrupt

        previous_handlers = {}
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                previous_handlers[sig] = signal.signal(sig, _shutdown)
            except (ValueError, OSError):  # pragma: no cover - non-main thread
                pass
        try:
            for index, shard in enumerate(buckets):
                if not shard:
                    print("[E2E %d/%d] no tests assigned" % (index + 1, jobs))
                    continue
                print(
                    "[E2E %d/%d] running %d tests (estimated %.0fs)"
                    % (index + 1, jobs, len(shard), estimates[index])
                )
                workers.append(
                    _spawn_worker(
                        index, jobs, shard, workdir, browsers_path, fail_fast=fail_fast
                    )
                )
            sys.stdout.flush()

            pending = list(workers)
            stopped_early = False
            watchdog_threshold = per_test_watchdog_s()
            while pending:
                time.sleep(WORKER_POLL_S)
                for worker in pending:
                    _forward_early_failure_markers(worker)
                if watchdog_threshold > 0:
                    for worker in list(pending):
                        if worker["proc"].poll() is not None:
                            continue
                        exceeded, hb, age = _worker_exceeded_watchdog(
                            worker, watchdog_threshold
                        )
                        if not exceeded:
                            continue
                        hb = _safe_watchdog_heartbeat(worker, hb or {})
                        detail = _format_watchdog_detail(
                            hb, watchdog_threshold, age
                        )
                        print(
                            "[E2E %d/%d] %s"
                            % (worker["index"] + 1, jobs, detail),
                            file=sys.stderr,
                            flush=True,
                        )
                        _print_hung_worker(
                            worker, jobs, reason="per-test watchdog"
                        )
                        _write_watchdog_report(
                            str(worker["report_file"]),
                            detail,
                            str((hb or {}).get("test_id") or ""),
                            stage=str((hb or {}).get("stage") or ""),
                        )
                        _persist_watchdog_diagnostics(
                            test_id=str((hb or {}).get("test_id") or ""),
                            stage=str((hb or {}).get("stage") or ""),
                            detail=detail,
                            worker_index=worker["index"],
                        )
                        _stop_worker(worker)
                for worker in list(pending):
                    if worker["proc"].poll() is None:
                        continue
                    pending.remove(worker)
                    elapsed = time.perf_counter() - worker["started"]
                    rc = worker["proc"].returncode
                    report = _sanitize_worker_report(
                        _read_report(worker), worker.get("shard", ())
                    )
                    entry = {
                        "index": worker["index"],
                        "returncode": rc,
                        "reported": report is not None,
                        "tests": (report or {}).get("tests", 0),
                        "failures": (report or {}).get("failures", 0),
                        "errors": (report or {}).get("errors", 0),
                        "skipped": (report or {}).get("skipped", 0),
                    }
                    reports.append(entry)
                    if report:
                        observed.update(report.get("timings") or {})
                        phase_timings.update(report.get("phase_timings") or {})
                        for fid in report.get("failed_ids") or []:
                            if fid not in failed_ids:
                                failed_ids.append(fid)
                        if report.get("watchdog") and not report.get("failed_ids"):
                            active_id = _current_heartbeat_test_id(worker)
                            if active_id and active_id not in failed_ids:
                                failed_ids.append(active_id)
                    ok = report is not None and rc == 0
                    print(
                        "[E2E %d/%d] %s — %.1fs (%d tests)"
                        % (
                            worker["index"] + 1,
                            jobs,
                            "PASS" if ok else "FAIL",
                            elapsed,
                            entry["tests"],
                        )
                    )
                    sys.stdout.flush()
                    if not ok:
                        _print_worker_failure(worker, jobs, report)
                        _, stage = _hang_attribution(worker)
                        active_id = _current_heartbeat_test_id(worker)
                        reported_failed = list((report or {}).get("failed_ids") or [])
                        if report is not None:
                            stage = str(report.get("stage") or stage or "")
                        # Rerun only a test the heartbeat still marks in flight.
                        # A cleared heartbeat (stopTest / pre-report clear) must
                        # not promote the last log line — that test may have
                        # passed. Log attribution stays in the printed diagnostic.
                        # Cancelled --fail-fast siblings never enter this branch.
                        is_count_mismatch = (
                            report is not None
                            and report.get("kind") == "execution-count-mismatch"
                        )
                        is_unexpected_skip = (
                            report is not None
                            and report.get("kind") == "unexpected-skip"
                        )
                        if (
                            not reported_failed
                            and active_id
                            and not is_count_mismatch
                            and not is_unexpected_skip
                            and active_id not in failed_ids
                        ):
                            failed_ids.append(active_id)
                        is_watchdog = bool((report or {}).get("watchdog"))
                        if report is None or is_watchdog:
                            kind = "watchdog" if is_watchdog else "worker-crash"
                            record_failed = list(
                                reported_failed or ([active_id] if active_id else [])
                            )
                            tid = active_id or (reported_failed[0] if reported_failed else "")
                        elif is_unexpected_skip:
                            kind = "unexpected-skip"
                            record_failed = list(reported_failed)
                            tid = record_failed[0] if record_failed else ""
                            stage = ""
                        elif reported_failed:
                            kind = "assertion-failure"
                            record_failed = list(reported_failed)
                            tid = record_failed[0]
                            stage = ""
                        elif is_count_mismatch:
                            kind = "execution-count-mismatch"
                            record_failed = []
                            tid = ""
                            stage = ""
                        else:
                            kind = "worker-crash"
                            record_failed = [active_id] if active_id else []
                            tid = active_id or ""
                        worker_failure_records.append(
                            {
                                "kind": kind,
                                "failed_ids": record_failed,
                                "stuck_test_id": tid or "",
                                "last_stage": stage,
                                "watchdog": is_watchdog,
                                "detail": _privacy_safe_detail(
                                    report, watchdog=is_watchdog
                                ),
                                "worker_index": worker["index"],
                                "report": {
                                    "returncode": rc,
                                    "reported": report is not None,
                                    "failed_ids": list(
                                        (report or {}).get("failed_ids") or []
                                    ),
                                    "failures": (report or {}).get("failures"),
                                    "errors": (report or {}).get("errors"),
                                    "watchdog": is_watchdog,
                                    "stage": stage,
                                },
                            }
                        )
                        if fail_fast:
                            stopped_early = True
                            print(
                                "[E2E] --fail-fast: stopping %d remaining worker(s)"
                                % len(pending)
                            )
                            for other in pending:
                                _stop_worker(other)
                                reports.append(
                                    {
                                        "index": other["index"],
                                        "returncode": other["proc"].returncode,
                                        "reported": False,
                                        "tests": 0,
                                        "failures": 0,
                                        "errors": 0,
                                        "skipped": 0,
                                        "cancelled": True,
                                    }
                                )
                            pending = []
                            break
                if stopped_early:
                    break
        finally:
            for sig, handler in previous_handlers.items():
                try:
                    signal.signal(sig, handler)
                except (ValueError, OSError):
                    pass
            for worker in workers:
                _forward_early_failure_markers(worker)
                _stop_worker(worker)
                try:
                    worker["handle"].close()
                except OSError:
                    pass

    ok, totals, problems = aggregate_worker_results(
        [r for r in reports if not r.get("cancelled")]
    )
    if any(r.get("cancelled") for r in reports):
        ok = False
    if worker_failure_records:
        # Prefer a watchdog record as the primary tip; keep every failed worker.
        primary = worker_failure_records[0]
        for record in worker_failure_records:
            if record.get("watchdog"):
                primary = record
                break
        _persist_failure_diagnostics(
            {
                "kind": primary.get("kind") or "failure",
                "failed_ids": list(failed_ids),
                "stuck_test_id": primary.get("stuck_test_id") or "",
                "last_stage": primary.get("last_stage") or "",
                "watchdog": bool(primary.get("watchdog")),
                "detail": primary.get("detail") or "",
                "worker_index": primary.get("worker_index"),
                "report": primary.get("report"),
                "workers": worker_failure_records,
            }
        )
    wall = time.perf_counter() - started
    print("")
    print(
        "E2E workers=%d tests=%d failures=%d errors=%d skipped=%d in %.1fs"
        % (jobs, totals["tests"], totals["failures"], totals["errors"], totals["skipped"], wall)
    )
    for problem in problems:
        print("  %s" % problem, file=sys.stderr)
    return ok, observed, failed_ids, phase_timings


def _print_worker_failure(worker, jobs, report):
    index = worker["index"]
    print("", file=sys.stderr)
    print("--- Worker %d/%d failures ---" % (index + 1, jobs), file=sys.stderr)
    if report is None:
        print(
            "worker produced no result document; exit code %s"
            % worker["proc"].returncode,
            file=sys.stderr,
        )
        tid, stage = _hang_attribution(worker)
        if tid:
            print("last started test: %s" % tid, file=sys.stderr)
        if stage:
            print("last diagnostic stage: %s" % stage, file=sys.stderr)
        print("assigned tests: %s" % ", ".join(worker["shard"][:20]), file=sys.stderr)
        if len(worker["shard"]) > 20:
            print("  (+%d more)" % (len(worker["shard"]) - 20), file=sys.stderr)
        print(_tail(worker["log_file"]), file=sys.stderr)
        return
    if report.get("watchdog"):
        tid, stage = _hang_attribution(worker)
        print(report.get("detail") or "per-test watchdog", file=sys.stderr)
        if tid:
            print("last started test: %s" % tid, file=sys.stderr)
        if stage:
            print("last diagnostic stage: %s" % stage, file=sys.stderr)
        sys.stderr.flush()
        return
    detail = report.get("detail") or ""
    if detail:
        print(detail, file=sys.stderr)
    else:
        print(report.get("output") or _tail(worker["log_file"]), file=sys.stderr)
    for line in _server_exit_lines(worker["log_file"]):
        print(line, file=sys.stderr)
    sys.stderr.flush()


def _server_exit_lines(log_file) -> list[str]:
    try:
        with open(log_file, encoding="utf-8", errors="replace") as handle:
            return [line.rstrip("\n") for line in handle if line.startswith(SERVER_EXIT_MARKER)]
    except OSError:
        return []


def _profile_infrastructure_total(phases: dict) -> float:
    """Rank profiled tests without counting detail phases inside their parents.

    The inclusive labels remain visible in each test's phase details, but an
    additive ranking must count either an inclusive parent or its children,
    never both. Preserve the old result for profiles without detail phases.
    """
    nested = set()
    if "server_start" in phases:
        nested.update(("server_spawn", "server_http_ready"))
        # The child stages occur before the first ready HTTP response. They
        # explain startup cost; they are not another additive test duration.
        nested.update(name for name in phases if name.startswith("startup_"))
    # A partial profile may contain the reconciler's inclusive stage but no
    # server_start (for example, after an interrupted startup). The new
    # startup_text_* details are nested in that stage even without the outer
    # server timing. Keep their values visible in the report, not additive in
    # the ranking. When both parents are absent, retain the observed fragments.
    if "startup_text_reconcile" in phases or "startup_text_reconcile_failed" in phases:
        nested.update(
            name for name in phases
            if name.startswith("startup_text_")
            and name not in ("startup_text_reconcile", "startup_text_reconcile_failed")
        )
    # The sync stage can also survive a truncated profile without the outer
    # reconciliation or server_start markers. Its extractor/work timings are
    # subdivisions, not additional runtime, even when a stage failed.
    if "startup_text_sync" in phases or "startup_text_sync_failed" in phases:
        nested.update((
            "startup_text_extractor_probe", "startup_text_extractor_probe_failed",
            "startup_text_work_sync", "startup_text_work_sync_failed",
        ))
    if "server_stop" in phases:
        # Process exit, database drop and temp cleanup are subdivisions of
        # AppServer.stop(), never extra wall time.
        nested.update((
            "postgres_drop", "postgres_drop_failed",
            "server_stop_process", "server_stop_process_failed",
            "server_stop_temp_cleanup", "server_stop_temp_cleanup_failed",
        ))
    if "app_ready" in phases:
        nested.update((
            "app_navigation", "app_sidebar_wait", "app_folder_wait", "app_route_wait"
        ))
    # Browser-native navigation timings overlap the inclusive Playwright page
    # navigation; they explain its cost rather than add new infrastructure work.
    if "app_navigation" in phases or "app_ready" in phases:
        nested.update((
            "nav_response_wait", "nav_response_body", "nav_dom_content_loaded",
            "nav_until_interactive", "nav_interactive_to_dcl", "nav_dcl_handlers",
        ))
    elif "nav_dom_content_loaded" in phases:
        # These three browser milestones partition the inclusive DCL interval.
        nested.update((
            "nav_until_interactive", "nav_interactive_to_dcl", "nav_dcl_handlers",
        ))
    nested.update(NAV_TIMING_COUNT_KEYS)
    # Inclusive test-specific Graph, Argument, PDF rollback and offline Person
    # diagnostics overlap existing app, routing, and async_wait phases. Show
    # them in per-test details, not as extra additive infrastructure work.
    return sum(
        float(seconds)
        for name, seconds in phases.items()
        if name not in nested
        and not name.startswith((
            "graph_nav_", "arg_overlay_", "pdf_rollback_",
            "person_create_", "person_edit_",
        ))
    )


# --- serial parent -------------------------------------------------------


# Machine-readable manual A/B reporting is independent of console formatting.
# Absent this env var, normal E2E runs make no extra writes.
BENCHMARK_RESULT_ENV = "PRKS_E2E_BENCHMARK_RESULT"


def _write_serial_benchmark_result(result, wall_seconds: float) -> None:
    """Write the opt-in, privacy-safe benchmark summary after a serial test run."""
    destination = os.environ.get(BENCHMARK_RESULT_ENV)
    if not destination:
        return
    modes = benchmark_modes()
    if "profile" not in modes:
        raise ValueError("%s requires E2E profiling" % BENCHMARK_RESULT_ENV)
    totals = {}
    navigation_counts = {"attempted": 0, "captured": 0}
    for phases in result.phase_timings.values():
        for name, seconds in phases.items():
            if name in NAV_TIMING_COUNT_KEYS:
                key = "attempted" if name == "nav_timing_attempts" else "captured"
                navigation_counts[key] += int(seconds)
            else:
                totals[name] = totals.get(name, 0.0) + float(seconds)
    payload = {
        "schema_version": 2,
        "navigation_samples": navigation_counts,
        "benchmark_modes": list(modes),
        "workers": 1,
        "tests": result.testsRun,
        "failures": len(result.failures),
        "errors": len(result.errors),
        "skipped": len(result.skipped),
        "wall_seconds": round(wall_seconds, 3),
        "phase_seconds": {name: round(seconds, 6) for name, seconds in totals.items()},
    }
    # Contains aggregate synthetic-test metrics only; no IDs, URLs or fixtures.
    Path(destination).write_text(json.dumps(payload, sort_keys=True) + "\n", encoding="utf-8")


def run_serial(
    test_ids, fail_fast, *, enable_watchdog: bool = False
) -> tuple[bool, dict, list, dict]:
    """Run selected tests in-process. Watchdog is opt-in (CLI serial path)."""
    if enable_watchdog:
        # persist_last_failed: os._exit skips main's merge/save path.
        _install_test_watchdog(0, report_file=None, persist_last_failed=True)
    runner = unittest.TextTestRunner(
        verbosity=2, failfast=fail_fast, resultclass=_result_factory
    )
    started = time.perf_counter()
    try:
        # resultclass=_result_factory makes every run return a _TimingResult.
        result = cast(_TimingResult, runner.run(_suite_for(test_ids)))
    except KeyboardInterrupt:
        stop_all_servers()
        raise
    finally:
        clear_e2e_heartbeat()
    wall = time.perf_counter() - started
    junit_dir = os.environ.get("PRKS_JUNIT_REPORT_DIR")
    if junit_dir:
        try_write_junit_report(
            result,
            Path(junit_dir) / "e2e-serial.xml",
            suite_name="PRKS E2E",
        )
    _write_serial_benchmark_result(result, wall)
    print("")
    print(
        "E2E workers=1 tests=%d failures=%d errors=%d skipped=%d in %.1fs"
        % (result.testsRun, len(result.failures), len(result.errors), len(result.skipped), wall)
    )
    success = result.wasSuccessful()
    if coverage_map.enabled():
        # The recording workflow tolerates instrumented test failures only in
        # a shard that ran every selected test with no unexpected skip.
        coverage_map.write_run_status(
            selected=len(test_ids),
            ran=result.testsRun,
            failures=len(result.failures),
            errors=len(result.errors),
            count_error=_execution_count_error(test_ids, result.testsRun),
            skip_error=_unexpected_skips_error(result.skipped),
        )
    if success:
        count_error = _execution_count_error(test_ids, result.testsRun)
        if count_error:
            print("::error::%s" % count_error, file=sys.stderr)
            success = False
    if success:
        skip_error = _unexpected_skips_error(result.skipped)
        if skip_error:
            print("::error::%s" % skip_error, file=sys.stderr)
            success = False
    return (
        success,
        {k: round(v, 3) for k, v in result.timings.items()},
        sorted(set(_failed_ids_from_result(result) + _skipped_test_ids(result.skipped))),
        result.phase_timings,
    )


# --- CLI -----------------------------------------------------------------


def build_parser():
    parser = argparse.ArgumentParser(
        prog="tests/e2e/run.py",
        description=(
            "Real Chromium E2E against isolated temporary PRKS storage. "
            "Default is the full suite on one worker (deterministic). "
            "Use --smoke / --feature / --affected / --last-failed / --dev / --agent "
            "for targeted development feedback. "
            "--jobs N shards individual test IDs across N processes. "
            "--shard INDEX/TOTAL selects one external slice of the same partition "
            "(CI matrix: TOTAL runners, each with FULL_GATE_SHARD_JOBS workers)."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  python tests/e2e/run.py --smoke --jobs 2\n"
            "  python tests/e2e/run.py --feature graph --jobs 2 --no-pointer-capture\n"
            "  python tests/e2e/run.py --dev --feature tabs\n"
            "  python tests/e2e/run.py --affected\n"
            "  python tests/e2e/run.py --affected --base origin/master\n"
            "  python tests/e2e/run.py --last-failed\n"
            "  python tests/e2e/run.py --jobs 4   # full regression gate "
            "(runner hard-limits at 1200s)\n"
            "  python tests/e2e/run.py --jobs 3 --shard 2/%d  # external CI shard\n"
            "  python tests/e2e/run.py --ci-plan --base origin/master\n"
            "  python tests/e2e/run.py --jobs 1 tests.e2e.test_app.AppShellAndNavigationTests\n"
            % FULL_GATE_EXTERNAL_SHARDS
        ),
    )
    parser.add_argument(
        "tests",
        nargs="*",
        help="Optional unittest test IDs, classes or modules to run instead of the full suite.",
    )
    parser.add_argument(
        "--jobs",
        "-j",
        default=None,
        help="Worker processes (default 1, or $PRKS_E2E_JOBS). The flag wins over the env var.",
    )
    parser.add_argument(
        "--shard",
        default=None,
        metavar="INDEX/TOTAL",
        help=(
            "External shard of the selected suite (1-based INDEX). "
            "Uses the same timing-aware LPT partition as --jobs. "
            "Also accepts $PRKS_E2E_SHARD. The flag wins over the env var."
        ),
    )
    parser.add_argument(
        "--module-affinity-pilot",
        action="store_true",
        help=(
            "Manual full external-shard benchmark only: softly prefer reusing "
            "module Chromium fixtures when scheduled test loads are close. "
            "Normal PR/master keeps the existing per-test LPT scheduler."
        ),
    )
    parser.add_argument(
        "--ci-plan",
        action="store_true",
        help=(
            "Print a JSON plan for the E2E CI gate (run, mode skip|affected|full, "
            "features, reason, shards) from the git diff vs --base, then exit. "
            "No Chromium. Docs/unit/ignored-only → skip; feature paths → affected+smoke; "
            "high-risk/shared/unmapped → full. Empty/failed discovery fails closed to full."
        ),
    )
    parser.add_argument(
        "--ci-aggregate",
        action="store_true",
        help=(
            "Evaluate the E2E gate aggregator from PLAN_* / E2E_RESULT / "
            "POINTER_RESULT environment variables (see aggregate_ci_gate_outcome) "
            "and exit 0/1. Used by e2e-gate.yml e2e-result; no Chromium."
        ),
    )
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        help=(
            "Stop at the first failure: each worker's TextTestRunner uses failfast, "
            "and with --jobs N the parent terminates remaining workers."
        ),
    )
    parser.add_argument(
        "--no-pointer-capture",
        action="store_true",
        help="Skip the pointer-capture checks (they otherwise run once, after the workers).",
    )
    parser.add_argument(
        "--smoke",
        action="store_true",
        help="Run the curated smoke suite (small essential shell + critical workflows).",
    )
    parser.add_argument(
        "--packaged-plan",
        action="store_true",
        help=argparse.SUPPRESS,
    )
    parser.add_argument(
        "--feature",
        action="append",
        default=[],
        metavar="NAME",
        help=(
            "Run one feature/domain group (repeatable). "
            "Use --list-features for the catalog. Alias: pass 'smoke' as a feature name."
        ),
    )
    parser.add_argument(
        "--affected",
        action="store_true",
        help=(
            "Select feature groups from the git working-tree diff "
            "(default vs HEAD; override with --base)."
        ),
    )
    parser.add_argument(
        "--base",
        default=None,
        metavar="REF",
        help="Git ref for --affected comparison (default: HEAD). Example: origin/master",
    )
    parser.add_argument(
        "--last-failed",
        action="store_true",
        help="Rerun only tests that failed in the previous E2E run (.tests/e2e-last-failed.json).",
    )
    parser.add_argument(
        "--dev",
        action="store_true",
        help=(
            "Developer mode: --fail-fast + --no-pointer-capture. "
            "Requires an explicit selection (--feature/--smoke/--affected/--last-failed "
            "or positional tests)."
        ),
    )
    parser.add_argument(
        "--agent",
        action="store_true",
        help=(
            "Cloud-agent mode: --fail-fast + --no-pointer-capture plus a conservative "
            "resource-aware default worker count (max 2). Requires an explicit selection."
        ),
    )
    parser.add_argument(
        "--list-tests",
        action="store_true",
        help="Print the discovered/selected test IDs and exit.",
    )
    parser.add_argument(
        "--list-features",
        action="store_true",
        help="Print the E2E feature-group catalog and exit.",
    )
    parser.add_argument(
        "--inventory",
        action="store_true",
        help=(
            "Print on-demand suite inventory (E2E by feature/module, timing "
            "weights, Node selftest runners, Python unit/API discovery) and exit. "
            "Not a coverage gate — see coverage-boundary note in the report."
        ),
    )
    parser.add_argument(
        "--inventory-json",
        action="store_true",
        help="Same as --inventory but emit machine-readable JSON.",
    )
    parser.add_argument(
        "--profile",
        action="store_true",
        help=(
            "Measure per-test E2E infrastructure phases (seed build, server startup, "
            "browser context, app readiness, async waits, request routing, shutdown). "
            "Does not update .tests/e2e-timings.json or last-failed history "
            "(same for PRKS_E2E_PROFILE=1 without this flag)."
        ),
    )
    # Internal: how the parent invokes one shard.
    parser.add_argument("--worker-index", type=int, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-count", type=int, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--tests-file", default=None, help=argparse.SUPPRESS)
    parser.add_argument("--report-file", default=None, help=argparse.SUPPRESS)
    return parser


def _print_affected_plan(plan):
    print("Affected E2E plan:")
    print("  comparison: working tree (+ untracked production/E2E paths) vs base")
    for decision in plan["decisions"]:
        if decision["skip"]:
            print(
                "  skip  %-40s rule=%s%s"
                % (
                    decision["path"],
                    decision["rule"],
                    (" — " + decision["note"]) if decision["note"] else "",
                )
            )
        else:
            print(
                "  take  %-40s rule=%s features=%s%s"
                % (
                    decision["path"],
                    decision["rule"],
                    ",".join(decision["features"]) or "-",
                    (" — " + decision["note"]) if decision["note"] else "",
                )
            )
    if plan["features"]:
        print("  selected features: %s" % ", ".join(plan["features"]))
        print("  selected tests: %d" % len(plan["test_ids"]))
    else:
        print("  selected features: (none)")
        if plan.get("empty_reason"):
            print("  reason: %s" % plan["empty_reason"])


def _resolve_selection(args, all_ids):
    """Return (tier, test_ids, selection_note)."""
    selection_modes = sum(
        1
        for flag in (
            bool(args.smoke),
            bool(args.feature),
            bool(args.affected),
            bool(args.last_failed),
            bool(args.tests),
        )
        if flag
    )
    if selection_modes > 1:
        raise ValueError(
            "use only one of: positional tests, --smoke, --feature, "
            "--affected, --last-failed"
        )

    if args.last_failed:
        data = load_last_failed(REPO / LAST_FAILED_PATH)
        if not data or not data.get("test_ids"):
            raise ValueError(
                "no last-failed state at %s — run E2E once and let it fail first"
                % (REPO / LAST_FAILED_PATH)
            )
        known = set(all_ids)
        ids = [tid for tid in data["test_ids"] if tid in known]
        missing = [tid for tid in data["test_ids"] if tid not in known]
        note = "from %s (%d id(s))" % (LAST_FAILED_PATH, len(data["test_ids"]))
        if missing:
            note += "; dropped %d renamed/removed" % len(missing)
        if not ids:
            # Every persisted failure was renamed/removed — prune is a clean state,
            # not a permanent zero-selection error (merge_last_failed never runs).
            return "last-failed-stale", [], note
        return "last-failed", ids, note

    if args.affected:
        changed = list_changed_paths(REPO, base=args.base)
        print(
            "Changed paths vs %s (%d):"
            % (args.base or "HEAD", len(changed))
        )
        if not changed:
            print("  (none)")
        else:
            for path in changed:
                print("  %s" % path)
        plan = select_affected(all_ids, changed)
        _print_affected_plan(plan)
        note = "features=%s" % (",".join(plan["features"]) or "-")
        if plan.get("noop_ok") and not plan["test_ids"]:
            # Docs/unit/ignored-only (or empty) diffs are a successful no-op.
            return "affected-noop", [], note
        return "affected", plan["test_ids"], note

    if args.smoke:
        ids = select_smoke(all_ids)
        return "smoke", ids, "%d curated smoke tests" % len(ids)

    if args.feature:
        names = []
        for item in args.feature:
            for part in item.split(","):
                part = part.strip()
                if part:
                    names.append(part)
        ids = select_features(all_ids, names)
        return "feature", ids, "groups=%s" % ",".join(names)

    if args.tests:
        test_ids = []
        loader = unittest.TestLoader()
        for name in args.tests:
            _flatten(loader.loadTestsFromName(name), test_ids)
        return "targeted", test_ids, "explicit=%s" % " ".join(args.tests)

    return "full", list(all_ids), "complete suite"


def main(argv=None) -> int:
    """Entry point; runtime-mode env exports stay scoped to this invocation.

    _apply_runtime_modes() publishes the CLI flags through the environment so
    workers and the harness see them, which would otherwise leak into a later
    in-process main() and silently suppress that run's history persistence.
    """
    saved_modes = {
        name: os.environ.get(name)
        for name in (PROFILE_ENV, MODULE_AFFINITY_ENV)
    }
    try:
        return _main(argv)
    finally:
        for name, value in saved_modes.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def _main(argv=None) -> int:
    args = build_parser().parse_args(sys.argv[1:] if argv is None else argv)

    active_benchmark_modes = _apply_runtime_modes(args)

    if args.worker_index is not None:
        return run_worker(
            args.worker_index,
            args.worker_count or 1,
            args.tests_file,
            args.report_file,
            fail_fast=args.fail_fast,
            enable_watchdog=True,
        )

    if args.list_features:
        print(format_feature_catalog())
        return 0

    if args.inventory or args.inventory_json:
        # Inventory needs E2E discovery + optional unit discovery; no Chromium.
        # Fail closed on unittest load/import errors — never count _FailedTest
        # placeholders as real tests or exit 0 with incomplete counts.
        from tests.e2e.inventory import (
            DiscoveryError,
            build_inventory,
            discover_e2e_test_ids,
            format_inventory_json,
            format_inventory_text,
        )

        apply_e2e_playwright_env()
        try:
            all_ids = discover_e2e_test_ids(E2E_MODULES)
            inventory = build_inventory(all_ids, repo=REPO)
        except DiscoveryError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        if args.inventory_json:
            print(format_inventory_json(inventory), end="")
        else:
            print(format_inventory_text(inventory))
        return 0

    if args.ci_aggregate:
        # Single source of truth for e2e-gate.yml e2e-result (no Chromium).
        # The plan job emits canonical "true"/"false" outputs. Do not
        # interpret missing or malformed outputs as false: that previously
        # let the required check approve a skip when the matrix was missing.
        def _env_bool(name: str) -> bool | None:
            return {"true": True, "false": False}.get(os.environ.get(name, ""))

        plan_run = _env_bool("PLAN_RUN")
        plan_pointer = _env_bool("PLAN_POINTER")
        ok, msg = aggregate_ci_gate_outcome(
            plan_run=plan_run,
            plan_mode=os.environ.get("PLAN_MODE") or "",
            plan_pointer=plan_pointer,
            plan_result=os.environ.get("PLAN_RESULT") or "",
            e2e_result=os.environ.get("E2E_RESULT") or "",
            pointer_result=os.environ.get("POINTER_RESULT") or "",
            plan_benchmark_shards=(os.environ.get("PLAN_BENCHMARK_SHARDS") or "").strip(),
        )
        # Optional diagnostics for the Actions log (reason/features are data only).
        plan_reason = (os.environ.get("PLAN_REASON") or "").strip()
        plan_features = (os.environ.get("PLAN_FEATURES") or "").strip()
        plan_count = (os.environ.get("PLAN_COUNT") or "").strip()
        print(
            "e2e-plan: result=%s run=%s mode=%s"
            % (
                (os.environ.get("PLAN_RESULT") or "").strip(),
                "unknown" if plan_run is None else ("true" if plan_run else "false"),
                (os.environ.get("PLAN_MODE") or "").strip(),
            )
        )
        if plan_features:
            print("features: %s" % plan_features)
        print("test_count: %s" % (plan_count or "unknown"))
        print(
            "pointer_capture planned: %s (parallel with matrix)"
            % ("unknown" if plan_pointer is None else ("true" if plan_pointer else "false"))
        )
        if plan_reason:
            print("reason: %s" % plan_reason)
        print("e2e matrix: %s" % ((os.environ.get("E2E_RESULT") or "").strip()))
        print(
            "pointer_capture: %s"
            % ((os.environ.get("POINTER_RESULT") or "").strip())
        )
        # The required job name remains stable for branch protection, but it
        # can select full, affected or skipped browser coverage. Surface that
        # distinction on the job summary rather than hiding it in raw logs.
        summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary_path:
            with open(summary_path, "a", encoding="utf-8") as summary:
                summary.write(format_e2e_gate_summary(os.environ, passed=ok))
        if ok:
            print(msg)
            return 0
        print("::error::%s" % msg)
        return 1

    if args.packaged_plan:
        # Packaged gate: full when packaging paths change, else the smoke
        # job. An unusable comparison fails closed to the full run. A push
        # without the label full-e2e runs the smoke job in place of a full run.
        force = (os.environ.get("PRKS_E2E_CI_FORCE_FULL") or "").strip() in ("1", "true", "yes", "on")
        push = (os.environ.get("PRKS_E2E_CI_PUSH_SET") or "").strip() == "1"
        try:
            paths = [] if force else list_changed_paths(REPO, base=args.base, include_untracked=False)
        except ChangeDiscoveryError as exc:
            print("packaged-plan: change discovery failed, running the full set: %s" % exc, file=sys.stderr)
            paths, force = [], True
        plan = plan_packaged_e2e(paths, force_full=force)
        if push and not force and plan["mode"] == "full":
            plan = {"mode": "smoke", "reason": "the label full-e2e runs every packaged test: " + plan["reason"],
                    "matrix": {"include": []}}
        try:
            plan = apply_manual_packaged_jobs(
                plan, os.environ.get("PRKS_E2E_CI_MANUAL_JOBS"), force_full=force
            )
        except ValueError as exc:
            print("packaged-plan: %s" % exc, file=sys.stderr)
            return 2
        plan["changed_paths"] = None if force else len(paths)
        print(json.dumps(plan, sort_keys=True))
        return 0

    if args.ci_plan:
        # Cheap-ish CI decision: no Chromium. Compare committed tree to --base
        # (default HEAD). Discovery failures fail closed to mode=full — never
        # exit 2 and trip the aggregate job before any shard runs.
        explicit_force_full = bool(
            (os.environ.get("PRKS_E2E_CI_FORCE_FULL") or "").strip()
            in ("1", "true", "yes", "on")
        )
        push_set = (os.environ.get("PRKS_E2E_CI_PUSH_SET") or "").strip() == "1" and not explicit_force_full

        def _emit_ci_plan(plan: dict) -> int:
            # The manual width is applied before JSON emission so CI logs and
            # the actual matrix describe the same shard layout.
            try:
                plan = apply_manual_full_ci_shards(
                    plan,
                    os.environ.get("PRKS_E2E_CI_MANUAL_SHARDS"),
                    force_full=explicit_force_full,
                    local_jobs=os.environ.get("PRKS_E2E_CI_MANUAL_JOBS"),
                    shard_subset=os.environ.get("PRKS_E2E_CI_MANUAL_SHARD_SUBSET"),
                )
            except ValueError as exc:
                print("ci-plan: %s" % exc, file=sys.stderr)
                return 2
            plan["matrix"] = {
                "include": ci_matrix_include(
                    int(plan.get("external_shards") or 0),
                    int(plan.get("local_jobs") or 1),
                    only=plan.get("benchmark_shards"),
                )
            }
            print(json.dumps(plan, sort_keys=True))
            return 0

        try:
            paths = list_changed_paths(
                REPO, base=args.base, include_untracked=False
            )
        except ChangeDiscoveryError as exc:
            reason = (
                "change discovery failed — full E2E (fail closed): %s" % exc
            )
            shape_plan = plan_ci_e2e([], force_full=True)
            shape_plan["reason"] = reason
            if push_set:
                shape_plan = push_set_plan(shape_plan)
            print("ci-plan: %s" % shape_plan["reason"], file=sys.stderr)
            shape_plan["changed_paths"] = None
            return _emit_ci_plan(shape_plan)
        # Required CI: a change that needs browser tests runs the full suite.
        complete = (os.environ.get("PRKS_E2E_CI_COMPLETE") or "").strip() in ("1", "true", "yes", "on")
        frontend_full = complete and frontend_browser_change_requires_full_ci(paths)
        # Frontend change classification may require the full suite, but it
        # must never authorize the manual width override on a PR.
        plan_force_full = explicit_force_full or frontend_full
        plan = plan_ci_e2e(paths, force_full=plan_force_full)
        if frontend_full:
            plan["reason"] = "frontend-affecting PR change — complete E2E required"
        elif complete and plan["mode"] == "affected":
            features = ", ".join(plan["features"])
            plan = plan_ci_e2e([], force_full=True)
            plan["reason"] = "PR change to %s — complete E2E required" % features
        if push_set and plan["run"]:
            plan = push_set_plan(plan)
        elif plan["mode"] == "affected":
            # Resolve feature → IDs so empty/broken mappings fail closed to full
            # and so the workflow can size shards from test_count.
            try:
                all_ids = discover_test_ids()
                # Plan job may lack PyMuPDF/Pillow/etc.; loadTestsFromName then
                # yields unittest.loader._FailedTest.* IDs instead of raising.
                # Reject those so we fail closed to full rather than under-shard.
                invalid_ids = invalid_e2e_discovery_ids(all_ids)
                if invalid_ids:
                    raise RuntimeError(
                        "E2E discovery returned invalid test IDs: %s"
                        % ", ".join(invalid_ids[:8])
                    )
                plan = refine_ci_plan_with_tests(plan, all_ids)
            except Exception as exc:  # noqa: BLE001 — fail closed to full
                reason = (
                    "E2E discovery failed — running full E2E (fail closed): %s" % exc
                )
                print("ci-plan: %s" % reason, file=sys.stderr)
                plan = plan_ci_e2e([], force_full=True)
                plan["reason"] = reason
        elif plan["mode"] == "full" and not plan_force_full:
            # Optional count for aggregator messaging; never fail the plan on
            # discovery here — full already runs regardless.
            try:
                plan = refine_ci_plan_with_tests(plan, discover_test_ids())
            except Exception:  # noqa: BLE001
                plan = dict(plan)
                plan.setdefault("test_count", None)
        plan = dict(plan)
        plan["changed_paths"] = len(paths)
        return _emit_ci_plan(plan)

    try:
        shard = parse_shard(args.shard, os.environ.get("PRKS_E2E_SHARD"))
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    if args.module_affinity_pilot and shard is None:
        print("--module-affinity-pilot requires --shard INDEX/TOTAL", file=sys.stderr)
        return 2

    # Resolve selection before Chromium install so docs/unit --affected and
    # --list-tests are cheap no-ops (no browser download).
    apply_e2e_playwright_env()
    all_ids = discover_test_ids()
    try:
        tier, test_ids, note = _resolve_selection(args, all_ids)
    except ChangeDiscoveryError as exc:
        # Fail closed: an unusable Git comparison is not "nothing changed".
        print("affected: %s" % exc, file=sys.stderr)
        print(
            "refusing to report zero affected tests from failed change discovery; "
            "check --base/the checkout, or select tests explicitly with "
            "--smoke / --feature.",
            file=sys.stderr,
        )
        return 2
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    if args.dev or args.agent:
        if tier == "full":
            flag = "--agent" if args.agent else "--dev"
            print(
                "%s refuses the full suite; pass --smoke, --feature, --affected, "
                "--last-failed, or positional tests" % flag,
                file=sys.stderr,
            )
            return 2
        if tier not in ("affected-noop", "last-failed-stale"):
            args.fail_fast = True
            args.no_pointer_capture = True
            tier = "agent" if args.agent else "dev"
            note = (note + "; fail-fast") if note else "fail-fast"

    if args.module_affinity_pilot and tier != "full":
        print("--module-affinity-pilot requires a complete full-suite selection", file=sys.stderr)
        return 2

    # External shard filter shares the LPT partitioner with --jobs so CI matrix
    # slices are disjoint and timing-balanced when baseline/local weights exist.
    if shard is not None and tier not in ("affected-noop", "last-failed-stale"):
        shard_index, shard_total = shard
        baseline_timings = load_timings(REPO / BASELINE_TIMINGS_PATH)
        local_timings = load_timings(REPO / TIMINGS_PATH)
        timings_for_shard = merge_timing_sources(baseline_timings, local_timings)
        before = len(test_ids)
        test_ids = select_external_shard(
            test_ids, shard_index, shard_total, timings_for_shard,
            module_affinity=args.module_affinity_pilot,
        )
        shard_note = "shard %d/%d (%d of %d tests)%s" % (
            shard_index + 1,
            shard_total,
            len(test_ids),
            before,
            "; module-affinity pilot" if args.module_affinity_pilot else "",
        )
        note = ("%s; %s" % (note, shard_note)) if note else shard_note
        # Pointer capture belongs to the full gate once, not once per matrix
        # runner. Shard 1 keeps it unless the caller passed --no-pointer-capture
        # (CI runs a dedicated pointer job after all shards pass).
        if shard_index != 0 and not args.no_pointer_capture:
            args.no_pointer_capture = True
            print(
                "external shard %d/%d: skipping pointer_capture "
                "(owned by shard 1/%d or a dedicated CI job)"
                % (shard_index + 1, shard_total, shard_total),
                file=sys.stderr,
            )

    if args.list_tests:
        for test_id in test_ids:
            print(test_id)
        return 0

    if tier == "affected-noop":
        print(
            "affected: no E2E-relevant changes (docs/unit/ignored only) — success no-op"
        )
        return 0

    if tier == "last-failed-stale":
        if active_benchmark_modes:
            # Clearing the file is a history mutation like any other.
            print(
                "last-failed: every persisted failure is stale, but benchmark mode "
                "(%s) leaves the state untouched" % ",".join(active_benchmark_modes)
            )
            return 0
        last_failed_path = REPO / LAST_FAILED_PATH
        cleared = True
        if last_failed_path.is_file():
            try:
                last_failed_path.unlink()
            except OSError:
                cleared = False
                print(
                    "warning: could not unlink stale last-failed state",
                    file=sys.stderr,
                )
        if cleared:
            print(
                "last-failed: no known unresolved failures remain — cleared stale state"
            )
        return 0

    if not test_ids:
        if shard is not None:
            # More external shards than tests is a successful empty slice, not a
            # broken selection — the sibling runners still cover the suite.
            print(
                "shard %d/%d: no tests assigned — success"
                % (shard[0] + 1, shard[1])
            )
            return 0
        print("no E2E tests selected", file=sys.stderr)
        if tier == "affected":
            print(
                "hint: mapped features selected zero tests, or the selection is broken. "
                "Use --smoke or --feature explicitly if you still want a browser run.",
                file=sys.stderr,
            )
        return 1

    # Full gate: one wall-clock deadline covers chromium install, shards, and
    # pointer_capture. Parent re-execs as a supervised child (Windows + POSIX).
    # External --shard slices still use the full-gate supervisor when tier is
    # full so a hung Chromium cannot outlive PRKS_E2E_FULL_TIMEOUT.
    if tier == "full":
        timeout_s = full_gate_timeout_s()
        if timeout_s > 0 and not os.environ.get(FULL_GATE_CHILD_ENV):
            return _supervise_full_gate(
                argv if argv is not None else sys.argv[1:], timeout_s
            )

    try:
        ensure_chromium_installed()
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    apply_e2e_playwright_env()

    # External --shard slices keep tier=="full" for the deadline supervisor, but
    # reporting/timing must treat them as targeted: merge_timings with known_ids
    # set to this shard would drop sibling shards' entries from the shared
    # .tests/e2e-timings.json history.
    report_tier = "targeted" if shard is not None and tier == "full" else tier
    print(report_banner(report_tier, len(test_ids), note))
    if report_tier != "full":
        print(
            "NOTE: a PASS here is %s coverage — not equivalent to the full E2E gate."
            % report_tier
        )

    try:
        # Serial-by-default so debugging stays deterministic. Cloud-agent mode
        # chooses a conservative width from effective cgroup CPU/memory limits;
        # explicit --jobs / PRKS_E2E_JOBS still wins.
        default_jobs = agent_default_jobs() if args.agent else 1
        jobs = parse_jobs(args.jobs, os.environ.get("PRKS_E2E_JOBS"), default=default_jobs)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    jobs = min(jobs, len(test_ids))
    if args.agent:
        limits = agent_resource_limits()
        mem = limits["memory_limit_bytes"]
        mem_text = "unlimited/unknown" if mem is None else "%.1f GiB" % (mem / (1024 ** 3))
        print(
            "Agent resources: cpu=%s memory=%s workers=%d"
            % (limits["cpu_count"], mem_text, jobs)
        )

    baseline_timings = load_timings(REPO / BASELINE_TIMINGS_PATH)
    local_timings = load_timings(REPO / TIMINGS_PATH)
    timings = merge_timing_sources(baseline_timings, local_timings)
    # Drop prior-run diagnostics so this run cannot inherit kind/stage.
    clear_failure_diagnostics(REPO / FAILURE_DIAGNOSTICS_PATH)
    run_started = time.perf_counter()
    if jobs == 1:
        ok, observed, failed_ids, phase_timings = run_serial(
            test_ids, args.fail_fast, enable_watchdog=True
        )
    else:
        ok, observed, failed_ids, phase_timings = run_parallel(
            test_ids, jobs, timings, args.fail_fast
        )

    # Successful unittest status alone does not prove a shard actually ran
    # every selected case. Compare independent stopTest observations before
    # reporting a green source or packaged CI shard.
    if ok and shard is not None:
        completion_error = _external_shard_completion_error(test_ids, observed)
        if completion_error:
            print("::error::%s" % completion_error, file=sys.stderr)
            note = (note + "; " + completion_error) if note else completion_error
            ok = False

    if "profile" in active_benchmark_modes and phase_timings:
        totals = {}
        navigation_counts = {"attempted": 0, "captured": 0}
        for phases in phase_timings.values():
            for name, seconds in phases.items():
                if name in NAV_TIMING_COUNT_KEYS:
                    key = "attempted" if name == "nav_timing_attempts" else "captured"
                    navigation_counts[key] += int(seconds)
                else:
                    totals[name] = totals.get(name, 0.0) + float(seconds)
        print("")
        print("E2E infrastructure profile (sum across selected tests):")
        for name, seconds in sorted(totals.items(), key=lambda item: (-item[1], item[0])):
            print("  %-18s %8.2fs" % (name, seconds))
        if navigation_counts["attempted"]:
            print(
                "  browser navigation samples: %d/%d"
                % (navigation_counts["captured"], navigation_counts["attempted"])
            )
        print("")
        print("Slowest profiled tests:")
        ranked = sorted(
            (
                (_profile_infrastructure_total(phases), test_id, phases)
                for test_id, phases in phase_timings.items()
            ),
            reverse=True,
        )[:20]
        for infra_seconds, test_id, phases in ranked:
            detail = ", ".join(
                "%s=%.2f" % (name, float(value))
                for name, value in sorted(
                    phases.items(), key=lambda item: (-float(item[1]), item[0])
                )
                if name not in NAV_TIMING_COUNT_KEYS
            )
            print("  %7.2fs  %s  [%s]" % (infra_seconds, test_id, detail))

    targeted = tier != "full" or shard is not None
    # Benchmark modes still print profile / slowest for this run, but must not
    # train LPT history or mutate last-failed — those files drive ordinary gates.
    persist_history = not active_benchmark_modes
    if active_benchmark_modes:
        print(
            "benchmark mode (%s): not persisting timing or last-failed history"
            % ",".join(active_benchmark_modes)
        )
    if persist_history:
        # Persist only machine-local observations; the committed bootstrap
        # baseline remains immutable input and must never be copied into .tests.
        # When targeted (including external --shard of a full suite), known_ids
        # is None so sibling-shard / unselected history is retained.
        _persist_timings(observed, test_ids if not targeted else None)
    # Baseline prefix weights are scheduling hints, not measured test timings;
    # keep them out of the human "slowest tests" report.
    _print_slowest(
        slowest_report_timings(local_timings, observed, targeted=targeted)
    )
    from scripts.ci import timing_record

    timing_record.emit(
        "e2e", tests=len(observed), seconds=time.perf_counter() - run_started,
        modules=timing_record.by_module(observed), cases=observed,
        shard=None if shard is None else "%d/%d" % (shard[0] + 1, shard[1]),
        config=active_benchmark_modes, workers=jobs,
    )

    # Persist unresolved failures from actual completions only — never treat
    # the pre-run selection as executed (fail-fast / cancelled / crashed).
    if persist_history:
        executed_ids = _executed_ids_from_observation(observed, failed_ids)
        previous = load_last_failed(REPO / LAST_FAILED_PATH)
        previous_ids = (previous or {}).get("test_ids") or []
        unresolved = merge_last_failed(
            previous_ids, executed_ids, failed_ids, known_ids=all_ids
        )
        last_failed_path = REPO / LAST_FAILED_PATH
        if unresolved:
            written = save_last_failed(
                last_failed_path,
                unresolved,
                meta={
                    "tier": tier,
                    "note": note,
                    "executed": len(executed_ids),
                    "selected": len(test_ids),
                    "failed_this_run": len(failed_ids),
                },
            )
            if written:
                print("Wrote last-failed (%d) → %s" % (len(unresolved), LAST_FAILED_PATH))
            else:
                # Atomic write never committed: any previous state is still valid.
                print(
                    "warning: could not write last-failed state → %s" % LAST_FAILED_PATH,
                    file=sys.stderr,
                )
        elif last_failed_path.is_file():
            try:
                last_failed_path.unlink()
            except OSError:
                pass
            if previous_ids:
                print("Cleared last-failed (all previously failed tests resolved)")

    pointer = None
    if ok and not args.no_pointer_capture:
        # Once per run, in the parent, after every shard has passed -- never
        # once per worker. Under the full-gate supervisor this still runs inside
        # the same deadline-bounded child as the shards above.
        pointer = _run_pointer_capture()
        if pointer != 0:
            print("pointer_capture.py failed", file=sys.stderr)
    elif not ok and not args.no_pointer_capture:
        print("skipping pointer_capture.py because E2E tests failed", file=sys.stderr)

    # Finalize after both the selected tests and pointer capture. Clearing on
    # a green suite before pointer capture dropped a later pointer failure.
    _finalize_failure_diagnostics(
        ok=ok,
        failed_ids=failed_ids,
        tier=tier,
        note=note,
        persist_history=persist_history,
        pointer_returncode=pointer,
    )

    code = run_exit_code(ok, pointer)
    if code == 0:
        print(
            "E2E PASS (%s)%s"
            % (report_tier, "" if report_tier == "full" else " — not a full gate")
        )
    else:
        print("E2E FAIL (%s)" % report_tier)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
