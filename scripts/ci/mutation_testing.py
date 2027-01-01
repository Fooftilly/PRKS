#!/usr/bin/env python3
"""Advisory mutation testing of selected pure PRKS modules (#651 B2).

``mutmut`` (Python) and StrykerJS (TypeScript, ``ts-`` targets) change one
small piece of a module at a time (a comparison, a constant, a boolean
operator) and rerun that module's unit tests. A mutant
the tests still pass on ("survived") is a behaviour change no test notices:
either a missing assertion or a redundant line of code. Each target in
:data:`TARGETS` names the modules to mutate and the fast, database-free tests
that cover them.

The run never touches the checkout. It copies the tracked files (and, for a
target with ``frontend_build``, the outputs of ``scripts/build_frontend.py``)
into a temporary workspace, writes mutmut's ``[mutmut]`` configuration there (mutmut
reads only ``setup.cfg`` or ``pyproject.toml``), and runs with the
``mutation`` Hypothesis profile: derandomized, so a survivor is reproducible,
and without the health check that mutmut's repeated in-process runs trip.
A ``ts-`` target runs Stryker in place in the workspace's ``frontend-app``,
because its tests read ``frontend/`` files that Stryker's own sandbox would
not copy. It uses the checkout's ``frontend-app/node_modules`` (run
``npm ci --prefix frontend-app`` first).

Results are counts plus surviving mutant names (module and function), which
name code, never data. Survivors never fail the run: they need review, and
some are equivalent mutants. The run fails only when it is incomplete (a
failing clean test run, a crash, or stats that do not add up).

The third runner, ``pg-planted``, applies the hand-written defects of
``scripts/ci/planted_defects.py`` one at a time to a temporary copy of the
checkout (committed in its own git repository), never to the checkout itself,
and runs each defect's ``tests/pg`` module with fail-fast against the server in
``PRKS_TEST_DATABASE_URL`` (each run migrates its own template database).
It first runs each module once unmutated. Before a run it checks that the
text occurs once and that the changed file still compiles; after the run it
restores the file and checks that ``git status`` is what it was. Only
``killed_*`` and ``survived`` are results. A defect that does not apply, a
module that fails unmutated, an ``infrastructure`` error or a timeout fails
the run. ``--set high-risk`` (weekly) runs the high-risk subset, ``--set
all`` (manual dispatch) every defect.

Usage::

    python scripts/ci/mutation_testing.py list
    python scripts/ci/mutation_testing.py run docs-only-ci [--max-children N] [--keep DIR] [--json]
    python scripts/ci/mutation_testing.py show docs-only-ci MUTANT --workspace DIR
    PRKS_TEST_DATABASE_URL=... python scripts/ci/mutation_testing.py run pg-planted [--set all] [--json]
    python scripts/ci/mutation_testing.py pr-scope --author LOGIN
"""
from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import fnmatch
import json
import os
import queue
import re
import shutil
import signal
import subprocess  # nosec B404 - fixed git, mutmut, Stryker and unittest argv only
import sys
import tempfile
import threading
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.docs_only import AUDITED_CONFIG_FILES  # noqa: E402
from scripts.ci.planted_defects import DEFECTS, Defect  # noqa: E402

# The keys of mutmut 3.8.1's ``export-cicd-stats`` JSON.
STATS_KEYS = (
    "total", "killed", "survived", "timeout", "skipped", "suspicious",
    "no_tests", "segfault", "check_was_interrupted_by_user",
)
# The docs-only guard test (tests/test_ci_docs_only.py) requires that nothing
# in the tree names these external-tool configs. The workspace's generated
# setup.cfg would name them in ``also_copy``, and no target's tests read them,
# so they are not copied.
_UNCOPIED = AUDITED_CONFIG_FILES
# Keep both sets equal to the pull_request paths of
# .github/workflows/mutation-testing.yml. Feature pull requests change the
# manifests for their own dependencies; only a Dependabot bump of the mutation
# pins (mutmut 3.8.0 broke on pytest 9.2.0) needs a pull request run.
DEPENDENCY_MANIFESTS = frozenset({
    "requirements.txt",
    "requirements-dev.txt",
    "frontend-app/package.json",
    "frontend-app/package-lock.json",
})
SETUP_PATHS = frozenset({
    ".github/workflows/mutation-testing.yml",
    "scripts/ci/mutation_testing.py",
    "scripts/ci/planted_defects.py",
    "tests/hypothesis_profiles.py",
    "scripts/ci/scheduled_report.py",
    "scripts/ci/install_pinned_python.py",
    "frontend-app/vite.config.ts",
    ".github/actions/postgres/**",
    "scripts/ci/pull_postgres.sh",
})
DEPENDABOT = "dependabot[bot]"
# Well inside the scope job's timeout, so a stalled git still leaves time to write run=true.
GIT_SECONDS = 60
RUN_TIMEOUT_S = 1500
_APP = "frontend-app/"
STRYKER_REPORT = "reports/mutation/mutation.json"
# Stryker's mutant statuses, folded into mutmut's STATS_KEYS. A mutant that
# does not compile or crashes the runner is an invalid mutant, not a kill.
_STRYKER_STATUS = {
    "Killed": "killed",
    "Survived": "survived",
    "Timeout": "timeout",
    "NoCoverage": "no_tests",
    "Ignored": "skipped",
    "CompileError": "skipped",
    "RuntimeError": "skipped",
}


@dataclass(frozen=True)
class Target:
    """Modules to mutate and the in-process unit tests that cover them."""

    mutate: tuple[str, ...]
    tests: tuple[str, ...]
    # Tests that run a module as a subprocess: mutmut's trampolines only work
    # in-process, so these cannot judge a mutant and would fail the clean run.
    deselect: tuple[str, ...] = ()
    # The tests load files that Git ignores and scripts/build_frontend.py writes.
    frontend_build: bool = False

    @property
    def stryker(self) -> bool:
        return self.mutate[0].startswith(_APP)


TARGETS: dict[str, Target] = {
    "text-identity": Target(
        mutate=("backend/domain/text_identity.py",),
        tests=("tests/test_text_identity.py",),
    ),
    "sync-envelope": Target(
        mutate=("backend/sync/envelope.py",),
        tests=("tests/test_sync_envelope_rules.py", "tests/test_sync_envelope_properties.py"),
    ),
    "entity-ids": Target(
        mutate=("backend/domain/entity_ids.py",),
        tests=("tests/test_entity_ids.py",),
    ),
    "pdf-byte-mentions": Target(
        mutate=("backend/pdf/pdf_byte_mentions.py",),
        tests=("tests/test_pdf_byte_mentions.py",),
    ),
    "tag-color": Target(
        mutate=("backend/domain/organization/tag_color.py",),
        tests=("tests/test_tag_color.py",),
    ),
    "byte-range": Target(
        mutate=("backend/web/byte_range.py",),
        tests=("tests/test_byte_range_properties.py",),
    ),
    "research-markup": Target(
        mutate=("backend/domain/research/research_markup.py",),
        tests=("tests/test_research_markup.py", "tests/test_research_markup_differential.py"),
        frontend_build=True,
    ),
    "csl-format": Target(
        mutate=("backend/domain/works/csl_format.py",),
        tests=("tests/test_csl_format.py",),
    ),
    "metadata-rules": Target(
        mutate=("backend/domain/works/metadata_rules.py",),
        tests=("tests/test_work_metadata_rules.py",),
    ),
    "ts-sync-reconcile": Target(
        mutate=("frontend-app/src/sync/reconcile.ts",),
        tests=(
            "frontend-app/src/sync/reconcile.test.ts",
            "frontend-app/src/sync/reconcile.order.test.ts",
            "frontend-app/src/sync/reconcile.annotations.test.ts",
            "frontend-app/src/sync/reconcile.corrections.test.ts",
            "frontend-app/src/sync/reconcile.property.test.ts",
        ),
        frontend_build=True,
    ),
    "ts-note-save": Target(
        mutate=("frontend-app/src/lifecycle/note-save.ts",),
        tests=("frontend-app/src/lifecycle/note-save.test.ts",),
    ),
    "ts-search-codec": Target(
        mutate=("frontend-app/src/features/search/codec.ts",),
        tests=(
            "frontend-app/src/features/search/codec.test.ts",
            "frontend-app/src/features/search/codec.property.test.ts",
        ),
    ),
    "ts-workspace": Target(
        mutate=("frontend-app/src/workspace/transitions.ts", "frontend-app/src/workspace/tree.ts"),
        tests=(
            "frontend-app/src/workspace/workspace.test.ts",
            "frontend-app/src/workspace/workspace.property.test.ts",
        ),
    ),
    "docs-only-ci": Target(
        mutate=("scripts/ci/docs_only.py", "scripts/ci/check_docs_only.py", "scripts/ci/wiki_links.py"),
        tests=("tests/test_ci_docs_only.py", "tests/test_wiki_source_links.py"),
        deselect=(
            "tests/test_ci_docs_only.py::DocsOnlyCIClassifierTests::test_the_entrypoints_run_as_scripts",
            "tests/test_ci_docs_only.py::DocsOnlyCIClassifierTests::test_markdown_that_code_names_runs_full_ci",
            "tests/test_wiki_source_links.py::WikiLinkRuleTests::test_the_cli_runs_as_a_script",
        ),
    ),
}


def _tracked(root: Path) -> list[str]:
    out = subprocess.run(  # nosec B603,B607 - fixed git argv
        ["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True,
    ).stdout
    return [os.fsdecode(name) for name in out.split(b"\0") if name]


def mutmut_config(target: Target, top_level: list[str]) -> str:
    """The ``[mutmut]`` section for ``target`` in a copy of the tree."""
    roots = sorted({path.rsplit("/", 1)[0] + "/" for path in target.mutate})
    if len(roots) != 1:
        raise ValueError("a target mutates files of one directory")
    lines = ["[mutmut]", f"source_paths={roots[0]}", "only_mutate="]
    lines += [f"    {path}" for path in target.mutate]
    lines.append("pytest_add_cli_args_test_selection=")
    lines += [f"    {path}" for path in target.tests]
    if target.deselect:
        lines.append("pytest_add_cli_args=")
        lines += [f"    --deselect={test}" for test in target.deselect]
    lines.append("also_copy=")
    lines += [f"    {entry}" for entry in top_level]
    return "\n".join(lines) + "\n"


def stryker_config(target: Target) -> dict[str, object]:
    """Stryker's configuration for ``target``, relative to ``frontend-app``."""
    return {
        "testRunner": "vitest",
        "vitest": {"configFile": "vitest.mutation.config.ts", "related": False},
        "mutate": [path.removeprefix(_APP) for path in target.mutate],
        "inPlace": True,
        "coverageAnalysis": "perTest",
        "reporters": ["json", "progress"],
        "jsonReporter": {"fileName": STRYKER_REPORT},
        "thresholds": {"high": 90, "low": 70, "break": None},
        "tempDirName": ".stryker-tmp",
        "cleanTempDir": True,
    }


def vitest_mutation_config(target: Target) -> str:
    """A Vitest config that runs only ``target``'s tests."""
    tests = ", ".join(json.dumps(path.removeprefix(_APP)) for path in target.tests)
    return (
        "import base from './vite.config'\n\n"
        # node_modules is a symlink to the checkout's; keep the cache in the workspace.
        "export default { ...base, cacheDir: '.vite-mutation', "
        # Vitest ignores `include` while the config has projects.
        "test: { ...base.test, projects: undefined, "
        f"fsModuleCachePath: '.vite-mutation/modules', include: [{tests}] }} }}\n"
    )


def _copy_frontend_build(root: Path, workspace: Path) -> None:
    """Copy the declared outputs of a valid frontend build into ``workspace``."""
    # The scope and report jobs import this module without a build to check.
    from scripts import build_frontend

    problems = build_frontend.check(root)
    if problems:
        raise ValueError("\n".join([
            "the frontend build is missing, stale or changed:", *problems, "run python scripts/build_frontend.py"]))
    for name in build_frontend.build_outputs():
        if name == build_frontend.STAMP:
            continue  # it describes the checkout, and the workspace changes frontend-app
        source, dest = root / name, workspace / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, dest)
        else:
            shutil.copy2(source, dest)


def prepare_workspace(root: Path, target: Target, workspace: Path) -> None:
    """Copy the files ``target`` needs into ``workspace`` and write the runner's config."""
    tracked = _tracked(root)
    for name in target.mutate + target.tests:
        if name not in tracked:
            raise ValueError(f"target file is not tracked: {name}")
    top_level: set[str] = set()
    for name in tracked:
        top = name.split("/", 1)[0]
        if top in _UNCOPIED or name == "setup.cfg":
            continue
        source = root / name
        if not source.is_file():
            continue  # deleted in the working tree
        dest = workspace / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, dest)
        top_level.add(top)
    if target.frontend_build:
        _copy_frontend_build(root, workspace)
    if target.stryker:
        app = workspace / _APP
        (app / "stryker.config.json").write_text(json.dumps(stryker_config(target), indent=2), encoding="utf-8")
        (app / "vitest.mutation.config.ts").write_text(vitest_mutation_config(target), encoding="utf-8")
        modules = root / _APP / "node_modules"
        if not modules.is_dir():
            raise ValueError("frontend-app/node_modules is missing: run npm ci --prefix frontend-app")
        (app / "node_modules").symlink_to(modules, target_is_directory=True)
        return
    (workspace / "setup.cfg").write_text(
        mutmut_config(target, sorted(top_level)), encoding="utf-8"
    )


def validate_stats(stats: object) -> dict[str, int]:
    """mutmut's counts, or ValueError when the run did not complete."""
    if not isinstance(stats, dict) or set(stats) != set(STATS_KEYS):
        raise ValueError("unexpected stats schema")
    clean: dict[str, int] = {}
    for key in STATS_KEYS:
        value = stats[key]
        if type(value) is not int or value < 0:
            raise ValueError(f"invalid count for {key}")
        clean[key] = value
    if clean["total"] < 1 or clean["killed"] < 1:
        raise ValueError("no mutant was killed: the tests never ran against a mutant")
    if sum(value for key, value in clean.items() if key != "total") != clean["total"]:
        raise ValueError("unaccounted mutants")
    if clean["check_was_interrupted_by_user"] or clean["segfault"]:
        raise ValueError("interrupted or crashed mutants")
    return clean


def stryker_stats(report: object) -> tuple[dict[str, int], list[str]]:
    """Counts in STATS_KEYS and ``file:line`` survivors from Stryker's JSON report."""
    if not isinstance(report, dict) or not isinstance(report.get("files"), dict):
        raise ValueError("unexpected Stryker report schema")
    stats = {key: 0 for key in STATS_KEYS}
    names: list[str] = []
    for path, entry in report["files"].items():
        for mutant in entry.get("mutants", []) if isinstance(entry, dict) else []:
            status = mutant.get("status")
            if status not in _STRYKER_STATUS:
                raise ValueError(f"unknown Stryker mutant status {status!r}")
            stats["total"] += 1
            stats[_STRYKER_STATUS[status]] += 1
            if status == "Survived":
                names.append(f"{_APP}{path}:{mutant['location']['start']['line']}")
    return validate_stats(stats), sorted(names, key=_natural)


def survivors(results: str) -> list[str]:
    """Surviving mutant names from ``mutmut results`` output."""
    found = []
    for line in results.splitlines():
        name, _, outcome = line.strip().rpartition(": ")
        if outcome == "survived" and name:
            found.append(name)
    return sorted(found)


def by_function(names: list[str]) -> list[tuple[str, int]]:
    """Survivor counts per mutated function (mutmut names are ``x_<func>__mutmut_<n>``).

    Stryker names no function, so its ``file:line`` survivors count per line.
    """
    counts = Counter(name.rsplit("__mutmut_", 1)[0] for name in names)
    return sorted(counts.items(), key=lambda item: _natural(item[0]))


def _natural(text: str) -> list[str | int]:
    return [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", text)]


def result_json(name: str, stats: dict[str, int], names: list[str]) -> str:
    """One target's result, as scripts/ci/scheduled_report.py reads it."""
    return json.dumps({"target": name, "stats": stats, "survivors_by_function": by_function(names)},
                      separators=(",", ":"))


def _write_result(name: str, stats: dict[str, int], names: list[str]) -> None:
    _write_output(name, result_json(name, stats, names))


def _write_output(name: str, result: str) -> None:
    """Hand the result to the workflow's report job as the step output ``result-<target>``.

    Each matrix leg sets a differently named output, so the job's merged
    outputs hold every target. Outside Actions the JSON is printed instead.
    """
    line = f"result-{name}={result}\n"
    output = os.environ.get("GITHUB_OUTPUT")
    if not output:
        print(line, end="")
        return
    with open(output, "a", encoding="utf-8") as handle:
        handle.write(line)


def summary(name: str, target: Target, stats: dict[str, int], names: list[str]) -> str:
    lines = [
        f"## Mutation testing: `{name}` (advisory)",
        "",
        "Mutated: " + ", ".join(f"`{path}`" for path in target.mutate),
        "Tests: " + ", ".join(f"`{path}`" for path in target.tests),
        "",
        "| Outcome | Count |",
        "| --- | ---: |",
        *(f"| {key} | {stats[key]} |" for key in STATS_KEYS),
        "",
        "`no_tests` mutants are in code the selected tests never call.",
        "A survivor is a change no test noticed; review it before adding a test,",
        "because some survivors are equivalent (they cannot change behaviour).",
    ]
    if names:
        lines += ["", "| Surviving mutants in | Count |", "| --- | ---: |"]
        lines += [f"| `{func}` | {count} |" for func, count in by_function(names)]
        if target.stryker:
            lines += ["", f"Reproduce locally with `run {name} --keep DIR`; each mutant's diff is in "
                      f"`DIR/{name}/{_APP}{STRYKER_REPORT}`."]
        else:
            lines += ["", f"Reproduce locally with `run {name} --keep DIR`, then "
                      f"`show {name} <mutant> --workspace DIR`."]
    return "\n".join(lines) + "\n"


_groups: set[int] = set()
_groups_lock = threading.Lock()
_stopping = threading.Event()


def _stop_groups() -> None:
    """Kill every running test group, and each one that starts later; their threads then return."""
    with _groups_lock:
        _stopping.set()
        for group in _groups:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(group, signal.SIGKILL)


def _in_own_group(
    argv: list[str], cwd: Path, env: dict[str, str], timeout: float | None,
) -> subprocess.CompletedProcess[str]:
    """Run ``argv`` in its own process group, so a timeout also stops its forked workers."""
    with subprocess.Popen(  # nosec B603 - fixed mutmut, Stryker and unittest argv only
        argv, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True,
    ) as process:
        with _groups_lock:
            _groups.add(process.pid)
            if _stopping.is_set():
                os.killpg(process.pid, signal.SIGKILL)
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except BaseException:
            # Its own session keeps the group from the terminal's Ctrl+C, so stop it on any
            # exception here; run_planted turns SIGTERM into one. SIGKILL cannot be caught.
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            raise
        finally:
            with _groups_lock:
                _groups.discard(process.pid)
    return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)


def _mutmut(workspace: Path, *args: str, timeout: float | None = None) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PRKS_HYPOTHESIS_PROFILE": "mutation"}
    return _in_own_group([sys.executable, "-m", "mutmut", *args], workspace, env, timeout)


def _stryker(workspace: Path, max_children: int) -> tuple[dict[str, int], list[str]] | None:
    app = workspace / _APP
    env = {**os.environ, "PRKS_STRYKER": "1"}
    config_file = app / "stryker.config.json"
    config = json.loads(config_file.read_text(encoding="utf-8"))
    config["concurrency"] = int(max_children)
    config_file.write_text(json.dumps(config, indent=2), encoding="utf-8")
    try:
        # --no: never download Stryker; use the frontend-app install.
        ran = _in_own_group(["npx", "--no", "stryker", "run"], app, env, RUN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        print(f"Mutation run incomplete: Stryker exceeded {RUN_TIMEOUT_S} s", file=sys.stderr)
        return None
    report = app / STRYKER_REPORT
    if ran.returncode or not report.is_file():
        # The clean test run failed or Stryker crashed; its last lines name the test.
        print("Mutation run incomplete: Stryker failed", file=sys.stderr)
        print("\n".join((ran.stdout + ran.stderr).splitlines()[-40:]), file=sys.stderr)
        return None
    try:
        return stryker_stats(json.loads(report.read_text(encoding="utf-8")))
    except (ValueError, KeyError, TypeError) as exc:
        print(f"Mutation run incomplete: {exc}", file=sys.stderr)
        return None


def _report(name: str, target: Target, stats: dict[str, int], names: list[str], write_json: bool) -> int:
    if write_json:
        _write_result(name, stats, names)
    text = summary(name, target, stats, names)
    print(text)
    print("\n".join(names))
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as handle:
            handle.write(text)
    return 0


def run(name: str, workspace: Path, max_children: int, write_json: bool = False) -> int:
    target = TARGETS[name]
    prepare_workspace(ROOT, target, workspace)
    if target.stryker:
        counted = _stryker(workspace, max_children)
        if counted is None:
            print(f"Mutation run incomplete: {name}", file=sys.stderr)
            return 1
        return _report(name, target, *counted, write_json)
    try:
        ran = _mutmut(workspace, "run", "--max-children", str(max_children), timeout=RUN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        print(f"Mutation run incomplete: {name} exceeded {RUN_TIMEOUT_S} s", file=sys.stderr)
        return 1
    exported = _mutmut(workspace, "export-cicd-stats")
    stats_file = workspace / "mutants" / "mutmut-cicd-stats.json"
    if ran.returncode or exported.returncode or not stats_file.is_file():
        # The clean (unmutated) test run failed, or mutmut crashed. Its last
        # lines name the failing test; they hold no data beyond test output.
        print(f"Mutation run incomplete: {name}", file=sys.stderr)
        print("\n".join(ran.stdout.splitlines()[-40:]), file=sys.stderr)
        return 1
    try:
        stats = validate_stats(json.loads(stats_file.read_text(encoding="utf-8")))
    except ValueError as exc:
        print(f"Mutation run incomplete: {name}: {exc}", file=sys.stderr)
        return 1
    results = _mutmut(workspace, "results")
    if results.returncode:
        print(f"Mutation run incomplete: {name}: mutmut results failed", file=sys.stderr)
        print("\n".join(results.stderr.splitlines()[-20:]), file=sys.stderr)
        return 1
    return _report(name, target, stats, survivors(results.stdout), write_json)


# --- planted PostgreSQL defects (pg-planted) -----------------------------------

PLANTED = "pg-planted"
PLANTED_SETS = ("high-risk", "all")
OUTCOMES = (
    "killed_assertion", "killed_error", "infrastructure", "timeout", "survived",
    "invalid_not_applied", "invalid_syntax", "baseline_failed",
)
RESULT_OUTCOMES = ("killed_assertion", "killed_error", "survived")
BASELINE_TIMEOUT_S = 600
_PLANTED_MIN_TIMEOUT_S = 120
_SUMMARY_RE = re.compile(r"^Ran (\d+) tests? in .*?\n\n(OK|FAILED)(?: \(([^)]*)\))?\s*\Z", re.MULTILINE | re.DOTALL)
_COUNT_RE = re.compile(r"(failures|errors|skipped|expected failures|unexpected successes)=(\d+)")


def reported_targets() -> list[str]:
    """Every name with a ``result-<name>`` output: the mutmut and Stryker targets and ``pg-planted``."""
    return sorted([*TARGETS, PLANTED])


def planted_defects(selection: str) -> list[Defect]:
    if selection not in PLANTED_SETS:
        raise ValueError(f"unknown defect set: {selection}")
    return [d for d in DEFECTS if selection == "all" or d.high_risk]


def apply_defect(source: str, defect: Defect) -> tuple[str | None, str | None]:
    """``(mutated source, None)``, or ``(None, invalid outcome)`` when the defect cannot apply."""
    if source.count(defect.original) != 1:
        return None, "invalid_not_applied"
    mutated = source.replace(defect.original, defect.replacement)
    if mutated == source:
        return None, "invalid_not_applied"
    try:
        compile(mutated, defect.path, "exec", dont_inherit=True)
    except (SyntaxError, ValueError):
        return None, "invalid_syntax"
    return mutated, None


def unittest_outcome(returncode: int, output: str) -> str:
    """``passed``, ``failure``, ``error`` or ``infrastructure`` from a ``unittest -f`` run's output.

    A run with no summary (a crash or a kill) or with every test skipped (no
    database) is ``infrastructure``: it says nothing about the code.
    """
    match = _SUMMARY_RE.search(output)
    if match is None or returncode not in (0, 1):
        return "infrastructure"
    ran = int(match.group(1))
    counts = {key: int(value) for key, value in _COUNT_RE.findall(match.group(3) or "")}
    if match.group(2) == "OK":
        return "passed" if returncode == 0 and ran > counts.get("skipped", 0) else "infrastructure"
    if counts.get("failures") or counts.get("unexpected successes"):
        return "failure"
    if counts.get("errors"):
        return "error"
    return "infrastructure"


def _server_reachable(conninfo: str) -> bool:
    import psycopg

    try:
        with psycopg.connect(conninfo, connect_timeout=10, autocommit=True) as conn:
            conn.execute("SELECT 1")
    except psycopg.Error:
        return False
    return True


def _git_status(root: Path) -> str:
    return subprocess.run(  # nosec B603,B607 - fixed git argv
        ["git", "status", "--porcelain", "--untracked-files=all"],
        cwd=root, capture_output=True, text=True, check=True,
    ).stdout


def prepare_planted_workspace(root: Path, workspace: Path) -> None:
    """Copy the checkout's tracked and untracked (not ignored) files into ``workspace``, as one commit.

    Defects are planted only in this copy, so a killed run never leaves one
    in the real source; the commit gives the copy its own ``git status``.
    """
    listed = subprocess.run(  # nosec B603,B607 - fixed git argv
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=root, capture_output=True, check=True,
    ).stdout
    for name in sorted({os.fsdecode(entry) for entry in listed.split(b"\0") if entry}):
        source = root / name
        if source.is_file() and not source.is_symlink():
            dest = workspace / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, dest)
    git = ["git", "-c", "user.name=pg-planted", "-c", "user.email=pg-planted@localhost",
           "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
           # Maintenance outlives the commit and changes .git while the tree is copied.
           "-c", "maintenance.auto=false"]
    for args in (["init", "-q"], ["add", "-A"], ["commit", "-q", "--no-verify", "-m", "pg-planted"]):
        subprocess.run([*git, *args], cwd=workspace, check=True, capture_output=True)  # nosec B603 - fixed git argv


def _run_module(module: str, timeout: float, scratch: Path, root: Path) -> tuple[str, float, str]:
    """Run one test module of the tree at ``root`` with fail-fast: ``(outcome, seconds, output)``.

    ``scratch`` holds the run's bytecode cache.
    """
    # A fresh, never-written bytecode cache: a mutant with the source's size and
    # mtime second must never run from the unmutated file's cached bytecode.
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPYCACHEPREFIX": str(scratch / "pycache")}
    env.pop("PYTHONPATH", None)  # import the workspace copy only
    started = time.monotonic()
    try:
        ran = _in_own_group([sys.executable, "-m", "unittest", "-f", module], root, env, timeout)
    except subprocess.TimeoutExpired:
        return "timeout", time.monotonic() - started, ""
    output = ran.stdout + ran.stderr
    outcome = unittest_outcome(ran.returncode, output)
    if outcome == "error" and not _server_reachable(os.environ["PRKS_TEST_DATABASE_URL"]):
        outcome = "infrastructure"
    return outcome, time.monotonic() - started, output


_KILLS = {"passed": "survived", "failure": "killed_assertion", "error": "killed_error"}


def _run_defect(defect: Defect, timeout: float, scratch: Path, clean: str, root: Path) -> tuple[str, float]:
    path = root / defect.path
    raw = path.read_bytes()
    stat = path.stat()
    mutated, invalid = apply_defect(raw.decode("utf-8"), defect)
    if invalid is not None or mutated is None:
        return invalid or "invalid_not_applied", 0.0
    try:
        path.write_bytes(mutated.encode("utf-8"))
        outcome, seconds, _ = _run_module(defect.test, timeout, scratch, root)
    finally:
        path.write_bytes(raw)
        os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    if _git_status(root) != clean:
        raise RuntimeError(f"the checkout changed while {defect.name} ran")
    return _KILLS.get(outcome, outcome), seconds


def planted_stats(outcomes: dict[str, str]) -> dict[str, int]:
    stats = {key: 0 for key in OUTCOMES}
    for outcome in outcomes.values():
        stats[outcome] += 1
    stats["total"] = len(outcomes)
    stats["killed"] = stats["killed_assertion"] + stats["killed_error"]
    return stats


def planted_result_json(selection: str, outcomes: dict[str, str], seconds: float) -> str:
    """The ``pg-planted`` result, as scripts/ci/scheduled_report.py reads it."""
    by_name = {d.name: d for d in DEFECTS}
    survived = [name for name, outcome in outcomes.items() if outcome == "survived"]
    return json.dumps({
        "target": PLANTED,
        "kind": "planted",
        "set": selection,
        "seconds": round(seconds),
        "stats": planted_stats(outcomes),
        "survivors_by_function": [[name, 1] for name in survived if not by_name[name].equivalent],
        "equivalent": [[name, by_name[name].equivalent] for name in survived if by_name[name].equivalent],
    }, separators=(",", ":"))


def planted_summary(selection: str, outcomes: dict[str, str], seconds: dict[str, float], total: float) -> str:
    by_name = {d.name: d for d in DEFECTS}
    stats = planted_stats(outcomes)
    lines = [
        f"## Planted PostgreSQL defects: `{selection}` set (advisory)",
        "",
        f"{stats['total']} defects in {total / 60:.1f} min.",
        "",
        "| Outcome | Count |",
        "| --- | ---: |",
        *(f"| {key} | {stats[key]} |" for key in OUTCOMES),
        "",
        "| Defect | Test module | Outcome | Seconds |",
        "| --- | --- | --- | ---: |",
    ]
    for name, outcome in outcomes.items():
        note = " (equivalent)" if outcome == "survived" and by_name[name].equivalent else ""
        lines.append(f"| `{name}` | `{by_name[name].test}` | {outcome}{note} | {seconds.get(name, 0.0):.1f} |")
    lines += ["", "Only killed_* and survived are results; any other outcome fails the run."]
    return "\n".join(lines) + "\n"


def _stop_on_sigterm(signum: int, frame: object) -> None:
    raise SystemExit(128 + signum)


def run_planted(selection: str, write_json: bool = False, workers: int = 1) -> int:
    if not os.environ.get("PRKS_TEST_DATABASE_URL"):
        print("pg-planted needs PRKS_TEST_DATABASE_URL (a disposable PostgreSQL 18 server)", file=sys.stderr)
        return 1
    if workers < 1:
        print("pg-planted needs at least one worker", file=sys.stderr)
        return 1
    # SIGTERM (a job timeout or cancellation) unwinds: the test groups are
    # killed and the workspaces removed. The real checkout is never changed.
    previous = signal.signal(signal.SIGTERM, _stop_on_sigterm)
    _stopping.clear()
    try:
        with tempfile.TemporaryDirectory(prefix="prks-planted-") as folder:
            trees = [Path(folder) / f"tree{index}" for index in range(workers)]
            prepare_planted_workspace(ROOT, trees[0])
            for tree in trees[1:]:
                shutil.copytree(trees[0], tree, symlinks=True)
            scratch = [Path(folder) / f"scratch{index}" for index in range(workers)]
            return _run_planted(selection, write_json, list(zip(trees, scratch)))
    finally:
        signal.signal(signal.SIGTERM, previous)


def _in_parallel(tasks: list[Callable[[Path, Path], None]], slots: list[tuple[Path, Path]]) -> None:
    """Run each task with a (tree, scratch) slot no other running task holds."""
    free: queue.Queue[tuple[Path, Path]] = queue.Queue()
    for slot in slots:
        free.put(slot)

    def hold(task: Callable[[Path, Path], None]) -> None:
        slot = free.get()
        try:
            task(*slot)
        finally:
            free.put(slot)

    pool = concurrent.futures.ThreadPoolExecutor(len(slots))
    try:
        futures = []
        for task in tasks:
            futures.append(pool.submit(hold, task))
        for future in concurrent.futures.as_completed(futures):
            future.result()
    except BaseException:
        # Also cancels a task whose submit() was interrupted before its future was kept.
        pool.shutdown(wait=False, cancel_futures=True)
        _stop_groups()
        raise
    finally:
        pool.shutdown(wait=True)


def _run_planted(selection: str, write_json: bool, slots: list[tuple[Path, Path]]) -> int:
    defects = planted_defects(selection)
    started = time.monotonic()
    work = slots[0][0]
    clean = _git_status(work)
    outcomes: dict[str, str] = {}
    seconds: dict[str, float] = {}
    for defect in defects:
        _, invalid = apply_defect((work / defect.path).read_text(encoding="utf-8"), defect)
        if invalid is not None:
            outcomes[defect.name] = invalid
    baselines: dict[str, tuple[str, float]] = {}

    def baseline(module: str) -> Callable[[Path, Path], None]:
        def task(tree: Path, scratch: Path) -> None:
            outcome, elapsed, output = _run_module(module, BASELINE_TIMEOUT_S, scratch, tree)
            baselines[module] = (outcome, elapsed)
            if outcome != "passed":
                print(f"Baseline {module}: {outcome}\n" + "\n".join(output.splitlines()[-40:]),
                      file=sys.stderr, flush=True)
        return task

    _in_parallel([baseline(module) for module in sorted({d.test for d in defects if d.name not in outcomes})],
                 slots)
    for tree, _scratch in slots:
        if _git_status(tree) != clean:
            raise RuntimeError("the checkout changed while the baselines ran")

    def planted(defect: Defect, timeout: float) -> Callable[[Path, Path], None]:
        def task(tree: Path, scratch: Path) -> None:
            outcomes[defect.name], seconds[defect.name] = _run_defect(defect, timeout, scratch, clean, tree)
            print(f"{defect.name}: {outcomes[defect.name]} ({seconds[defect.name]:.1f} s)", flush=True)
        return task

    tasks = []
    for defect in defects:
        if defect.name in outcomes:
            continue
        base, elapsed = baselines[defect.test]
        if base != "passed":
            outcomes[defect.name] = "infrastructure" if base == "infrastructure" else "baseline_failed"
            continue
        tasks.append(planted(defect, max(_PLANTED_MIN_TIMEOUT_S, 3 * elapsed + 60)))
    _in_parallel(tasks, slots)
    outcomes = {d.name: outcomes[d.name] for d in defects}
    total = time.monotonic() - started
    if write_json:
        _write_output(PLANTED, planted_result_json(selection, outcomes, total))
    text = planted_summary(selection, outcomes, seconds, total)
    print(text)
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as handle:
            handle.write(text)
    failed = sorted(name for name, outcome in outcomes.items() if outcome not in RESULT_OUTCOMES)
    if failed:
        print(f"Planted defect run incomplete: {', '.join(failed)}", file=sys.stderr)
        return 1
    return 0


def pull_request_needs_run(author: str, changed: list[str] | None) -> bool:
    """Whether a pull request run of the workflow should run the mutation matrix.

    ``changed`` is None when the changed files are unknown: the run goes ahead.
    """
    return author == DEPENDABOT or changed is None or any(
        fnmatch.fnmatchcase(path, pattern) for path in changed for pattern in SETUP_PATHS)


def pull_request_changes(root: Path) -> list[str] | None:
    """The files GitHub's pull request merge commit at HEAD changes on its base, or None."""
    def git(*args: str) -> subprocess.CompletedProcess[str] | None:
        try:
            return subprocess.run(  # nosec B603 B607 - fixed git argv
                ["git", *args], cwd=root, capture_output=True, text=True, encoding="utf-8",
                errors="surrogateescape", check=False, timeout=GIT_SECONDS,
            )
        except subprocess.TimeoutExpired:
            return None

    parents = git("rev-list", "--parents", "-n", "1", "HEAD")
    if parents is None or parents.returncode != 0 or len(parents.stdout.split()) != 3:
        return None
    diff = git("diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD")
    if diff is None or diff.returncode != 0:
        return None
    return [path for path in diff.stdout.split("\0") if path]


def pr_scope(author: str, root: Path = ROOT) -> int:
    changed = pull_request_changes(root)
    needed = pull_request_needs_run(author, changed)
    if changed is None:
        print("Changed files unknown: running mutation testing")
    elif author == DEPENDABOT:
        print("Dependabot pull request: running mutation testing")
    elif needed:
        print("The mutation setup changed: running mutation testing")
    else:
        print("Only dependency manifests of the mutation setup changed: the weekly run covers them")
    line = f"run={'true' if needed else 'false'}\n"
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(line)
    else:
        print(line, end="")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    run_parser = sub.add_parser("run")
    run_parser.add_argument("target", choices=reported_targets())
    run_parser.add_argument("--set", dest="selection", choices=PLANTED_SETS,
                            help="pg-planted only: the defects to run (default high-risk)")
    run_parser.add_argument("--max-children", type=int, default=os.cpu_count() or 2,
                            help="mutants (pg-planted: defects) that run at once")
    run_parser.add_argument("--keep", type=Path, help="keep the workspace here (for show)")
    run_parser.add_argument("--json", action="store_true", help="also hand the counts and survivors to the report job (step output result-<target>)")
    show_parser = sub.add_parser("show")
    show_parser.add_argument("target", choices=sorted(TARGETS))
    show_parser.add_argument("mutant")
    show_parser.add_argument("--workspace", type=Path, required=True, help="the --keep folder of a run")
    scope_parser = sub.add_parser("pr-scope", help="write run=true|false: does this pull request need the matrix")
    scope_parser.add_argument("--author", required=True, help="the pull request author's login")
    args = parser.parse_args(argv)
    if args.command == "pr-scope":
        return pr_scope(args.author)
    if args.command == "list":
        for name, target in sorted(TARGETS.items()):
            print(f"{name}: {', '.join(target.mutate)}")
        for defect in DEFECTS:
            risk = "high-risk" if defect.high_risk else "all"
            print(f"{PLANTED} {defect.name} ({risk}): {defect.path} -> {defect.test}")
        return 0
    if args.command == "show":
        if TARGETS[args.target].stryker:
            print(f"Stryker targets have no show: read {args.target}/{_APP}{STRYKER_REPORT} in the workspace",
                  file=sys.stderr)
            return 1
        shown = _mutmut(args.workspace / args.target, "show", args.mutant)
        print(shown.stdout or shown.stderr)
        return shown.returncode
    if args.target == PLANTED:
        if args.keep is not None:
            print("pg-planted runs in a temporary copy and has no workspace to keep", file=sys.stderr)
            return 1
        return run_planted(args.selection or "high-risk", args.json, args.max_children)
    if args.selection is not None:
        print("--set applies to pg-planted only", file=sys.stderr)
        return 1
    if args.keep is not None:
        workspace = args.keep / args.target
        try:
            workspace.mkdir(parents=True)
        except FileExistsError:
            # Never delete a folder this run did not create.
            print(f"Mutation workspace already exists: {workspace}; remove it or pick another --keep",
                  file=sys.stderr)
            return 1
        return run(args.target, workspace, args.max_children, args.json)
    with tempfile.TemporaryDirectory(prefix="prks-mutation-") as folder:
        return run(args.target, Path(folder), args.max_children, args.json)


if __name__ == "__main__":
    raise SystemExit(main())
