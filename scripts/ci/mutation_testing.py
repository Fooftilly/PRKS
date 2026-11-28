#!/usr/bin/env python3
"""Advisory mutation testing of selected pure PRKS modules (#651 B2).

``mutmut`` (Python) and StrykerJS (TypeScript, ``ts-`` targets) change one
small piece of a module at a time (a comparison, a constant, a boolean
operator) and rerun that module's unit tests. A mutant
the tests still pass on ("survived") is a behaviour change no test notices:
either a missing assertion or a redundant line of code. Each target in
:data:`TARGETS` names the modules to mutate and the fast, database-free tests
that cover them.

The run never touches the checkout. It copies the tracked files into a
temporary workspace, writes mutmut's ``[mutmut]`` configuration there (mutmut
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

Usage::

    python scripts/ci/mutation_testing.py list
    python scripts/ci/mutation_testing.py run docs-only-ci [--max-children N] [--keep DIR] [--json]
    python scripts/ci/mutation_testing.py show docs-only-ci MUTANT --workspace DIR
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess  # nosec B404 - fixed git, mutmut and Stryker argv only
import sys
import tempfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.docs_only import AUDITED_CONFIG_FILES  # noqa: E402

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
            "frontend-app/src/sync/reconcile.property.test.ts",
        ),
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
        f"test: {{ ...base.test, fsModuleCachePath: '.vite-mutation/modules', include: [{tests}] }} }}\n"
    )


def prepare_workspace(root: Path, target: Target, workspace: Path) -> None:
    """Copy the tracked tree into ``workspace`` and write the runner's config."""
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
    """Hand the result to the workflow's report job as the step output ``result-<target>``.

    Each matrix leg sets a differently named output, so the job's merged
    outputs hold every target. Outside Actions the JSON is printed instead.
    """
    line = f"result-{name}={result_json(name, stats, names)}\n"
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


def _in_own_group(
    argv: list[str], cwd: Path, env: dict[str, str], timeout: float | None,
) -> subprocess.CompletedProcess[str]:
    """Run ``argv`` in its own process group, so a timeout also stops its forked workers."""
    with subprocess.Popen(  # nosec B603 - fixed mutmut and Stryker argv only
        argv, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True,
    ) as process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            # Its own session also keeps it from Ctrl+C, so stop the group here.
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            raise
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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    run_parser = sub.add_parser("run")
    run_parser.add_argument("target", choices=sorted(TARGETS))
    run_parser.add_argument("--max-children", type=int, default=os.cpu_count() or 2)
    run_parser.add_argument("--keep", type=Path, help="keep the workspace here (for show)")
    run_parser.add_argument("--json", action="store_true", help="also hand the counts and survivors to the report job (step output result-<target>)")
    show_parser = sub.add_parser("show")
    show_parser.add_argument("target", choices=sorted(TARGETS))
    show_parser.add_argument("mutant")
    show_parser.add_argument("--workspace", type=Path, required=True, help="the --keep folder of a run")
    args = parser.parse_args(argv)
    if args.command == "list":
        for name, target in sorted(TARGETS.items()):
            print(f"{name}: {', '.join(target.mutate)}")
        return 0
    if args.command == "show":
        if TARGETS[args.target].stryker:
            print(f"Stryker targets have no show: read {args.target}/{_APP}{STRYKER_REPORT} in the workspace",
                  file=sys.stderr)
            return 1
        shown = _mutmut(args.workspace / args.target, "show", args.mutant)
        print(shown.stdout or shown.stderr)
        return shown.returncode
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
