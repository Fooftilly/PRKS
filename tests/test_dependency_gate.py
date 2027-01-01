"""Focused tests for the dependency consistency gate."""
from __future__ import annotations

import json
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

_PROJECT = Path(__file__).resolve().parents[1]
if str(_PROJECT) not in sys.path:
    sys.path.insert(0, str(_PROJECT))

from backend.runtime.dependency_check import (
    RequirementsPinError,
    assert_remediation_is_safe,
    default_venv_python_cmd,
    detect_platform_context,
    format_pip_install_command,
    format_venv_create_commands,
    parse_requirements_pins,
    pinned_openapi_core_version,
    pinned_playwright_version,
    python_min_version,
    remediation_message,
    run_runtime_gate,
    run_unit_contract_gate,
    validate_installed_pins,
    validate_python_version,
    validate_requirements_file,
)

from scripts.dependency_gate import (
    derived_inventory_names,
    dockerfile_apt_packages,
    dockerfile_python_base_version,
    dockerfile_python_versions,
    derived_dockerfile_inventory_names,
    run_repo_gate,
    validate_dockerfile,
    validate_inventory,
    validate_npm_island,
    validate_runtime_lock,
    validate_runtime_wheels,
    wheel_fits,
    parse_runtime_lock,
    validate_vue_production,
    validate_vue_source,
)

# Exact pins only for the CI test-gate install argv (see RepoGateLiveTests).
_TEST_GATE_PIN_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9_.\-]*)==([^#\s]+)$")
_TEST_GATE_APPROVED_OPTIONS = frozenset(
    {
        "--isolated",
        "--disable-pip-version-check",
        "--no-input",
        "--only-binary=:all:",
    }
)
_TEST_GATE_APPROVED_OPTIONS_WITH_VALUE = {
    "--only-binary": frozenset({":all:"}),
}
_TEST_GATE_REJECTED_SOURCE_OPTIONS = frozenset(
    {
        "-r",
        "--requirement",
        "-e",
        "--editable",
    }
)
_TEST_GATE_APPROVED_INSTALL_STEP = "Install pinned runtime dependencies"
_TEST_GATE_RUN_TESTS_STEP = "Run PRKS unit, API, structural, and Node tests"
# The PostgreSQL helper job (#623): its own pinned install and exactly
# ``scripts/test-postgres``. Both steps or neither.
_TEST_GATE_PG_INSTALL_STEP = "Install pinned runtime and PostgreSQL dependencies"
_TEST_GATE_PG_RUN_STEP = "Run PostgreSQL helper and harness tests"
_TEST_GATE_PG_AGG_STEP = "Require both PostgreSQL helper shards"
_TEST_GATE_PG_AGG_BODY = (
    'set -euo pipefail\n'
    'if [[ "$SHARD_RESULT" != "success" ]]; then\n'
    'echo "::error::PostgreSQL helper shards did not all pass: $SHARD_RESULT"\n'
    'exit 1\n'
    'fi\n'
    'echo "All PostgreSQL helper shards passed."'
)
_TEST_GATE_PG_AGG_DOCS_BODY = (
    "set -euo pipefail\n"
    "if [[ \"$PLAN_RESULT\" == \"success\" && \"$DOCS_ONLY\" == \"true\" ]]; then\n"
    "if [[ \"$SHARD_RESULT\" != \"skipped\" ]]; then\n"
    "echo \"::error::PostgreSQL helpers must skip on docs-only PR: $SHARD_RESULT\"\n"
    "exit 1\n"
    "fi\n"
    "echo \"PostgreSQL helper shards intentionally skipped for reviewed docs-only PR.\"\n"
    "exit 0\n"
    "fi\n"
    "if [[ \"$SHARD_RESULT\" != \"success\" ]]; then\n"
    "echo \"::error::PostgreSQL helper shards did not all pass: $SHARD_RESULT\"\n"
    "exit 1\n"
    "fi\n"
    "echo \"All PostgreSQL helper shards passed.\""
)
# PostgreSQL is a production runtime dependency from #630 onward.
# (install step, run step, the run step's exact argv)
_TEST_GATE_PG_PAIRS = (
    (_TEST_GATE_PG_INSTALL_STEP, _TEST_GATE_PG_RUN_STEP, ("scripts/test-postgres",)),
)

# The docs-only classifier runs from a local action, which the run-step
# allowlist above cannot see: pin its command body here instead.
_DOCS_SCOPE_ACTION = _PROJECT / ".github" / "actions" / "docs-scope"
_DOCS_SCOPE_ACTION_RUN = 'bash "$GITHUB_ACTION_PATH/classify.sh"'
_DOCS_SCOPE_CLASSIFIER_BODY = 'set -euo pipefail\ndocs_only=false\nif [[ "$PRKS_EVENT_NAME" == "pull_request" && "$PRKS_PR_BASE_SHA" =~ ^[0-9a-fA-F]{40}$ ]]; then\nif git fetch --no-tags --depth=1 origin "$PRKS_PR_BASE_SHA"; then\nif base_classifier="$(mktemp)"; then\nif git show "$PRKS_PR_BASE_SHA:scripts/ci/docs_only.py" > "$base_classifier"; then\ndecision="$(python "$base_classifier" --base "$PRKS_PR_BASE_SHA" --scope "$PRKS_SCOPE")" || decision=false\nif [[ "$decision" == "true" ]]; then\ndocs_only=true\nfi\nelse\necho "::warning::Docs classifier absent from base; running full checks."\nfi\nrm -f "$base_classifier"\nelse\necho "::warning::Failed to allocate classifier file; running full checks."\nfi\nelse\necho "::warning::Could not fetch immutable PR base; running full checks."\nfi\nfi\necho "docs_only=$docs_only" >> "$GITHUB_OUTPUT"'
_TEST_GATE_DOCS_RUNS = {
    "Install pinned Markdown validator (docs-only PR)": (
        "", "python scripts/ci/install_pinned_python.py docs"
    ),
    "Validate changed documentation links, anchors, and fences": (
        "", 'python -m scripts.ci.check_docs_only --base "$PRKS_PR_BASE_SHA"'
    ),
}
# The sharded PostgreSQL helper job installs the distro qpdf that production
# images ship, so the real linearization paths run in CI, and clamd for the
# disposable malware-scan check; policy-rc.d keeps its services stopped.
# Exact body only.
_TEST_GATE_QPDF_STEP = "Install qpdf and clamd for real linearization and malware-scan tests"
_TEST_GATE_QPDF_BODY = (
    "sudo apt-get update\n"
    "echo 'exit 101' | sudo tee /usr/sbin/policy-rc.d\n"
    "sudo chmod 0755 /usr/sbin/policy-rc.d\n"
    "sudo apt-get install --yes --no-install-recommends qpdf clamav-daemon\n"
    "sudo rm /usr/sbin/policy-rc.d"
)
# The advisory OpenAPI breaking-change report (#1519): stdlib only, exact
# body, so the step cannot install anything.
_TEST_GATE_OPENAPI_STEP = "Report OpenAPI breaking changes (advisory)"
_TEST_GATE_OPENAPI_BODY = 'python scripts/ci/openapi_breaking.py --base "$PRKS_PR_BASE_SHA"'
# The advisory interaction report (#651): stdlib only, exact body, in its own job.
_TEST_GATE_INTERACTION_STEP = "Report interaction tests for the changed paths (advisory)"
_TEST_GATE_INTERACTION_BODY = (
    'python scripts/ci/interaction_report.py --base "$PRKS_PR_BASE_SHA" '
    '--evidence "$RUNNER_TEMP/interaction-evidence"'
)
_TEST_GATE_PG_SCOPE_PLAN_STEP = "Classify docs-only scope for PostgreSQL jobs (fail closed)"
# SonarCloud coverage on master CI's run: coverage.py from its exact pin and
# the start-up hook. Exact body, in the unit job and in each PostgreSQL shard.
_TEST_GATE_COVERAGE_STEP = "Measure coverage for SonarCloud on master CI's run"
_TEST_GATE_COVERAGE_BODY = (
    "python scripts/ci/install_pinned_python.py coverage\n"
    "python scripts/ci/sonar_coverage_hook.py install"
)
_TEST_GATE_COVERAGE_JOBS = ["unit-api-contract", "postgres-helpers-shards"]
_TEST_GATE_COVERAGE_IF = (
    "if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master'"
)
# Review-aware CI (docs/review-aware-ci.md): the stdlib policy from the base
# commit, and the deferral step of the gate job and of each required job.
_TEST_GATE_REVIEW_DECIDE_STEP = "Decide from the live review threads (any doubt runs the tests)"
_TEST_GATE_REVIEW_DEFER_STEP = "Defer expensive tests"
_TEST_GATE_REVIEW_RUNS = {
    _TEST_GATE_REVIEW_DECIDE_STEP: (
        "|",
        "if [[ -f scripts/ci/review_gate.py ]]; then\n"
        'python3 -I scripts/ci/review_gate.py decide --pr "$PR_NUMBER" \\\n'
        '|| echo "::warning title=Review-aware CI::The policy failed, so the tests run."\n'
        "else\n"
        'echo "The base commit has no review policy, so the tests run."\n'
        "fi",
    ),
    "Record observed deferral": (
        "",
        'echo "::notice title=Review-aware CI observation::$REASON"',
    ),
    "Record a documentation-only unit scope": (
        "",
        'echo "This change\'s unit job validates documentation only."',
    ),
    "Record a scope that skips expensive jobs": (
        "",
        'echo "This change\'s scope skips the PostgreSQL helper shards."',
    ),
    _TEST_GATE_REVIEW_DEFER_STEP: (
        "|",
        'echo "::error title=Tests deferred::Unresolved review threads hold these tests. '
        'They run after the last thread is resolved, or when you re-run the failed jobs."\n'
        "exit 1",
    ),
}
_TEST_GATE_REVIEW_JOBS = {
    _TEST_GATE_REVIEW_DECIDE_STEP: ["review-gate"],
    "Record observed deferral": ["review-gate"],
    "Record a scope that skips expensive jobs": ["docs-only-plan"],
    "Record a documentation-only unit scope": ["docs-only-plan"],
    _TEST_GATE_REVIEW_DEFER_STEP: ["review-gate", "unit-api-contract", "postgres-helpers"],
}
_TEST_GATE_ALLOWED_RUN_STEP_NAMES = frozenset(
    {
        _TEST_GATE_APPROVED_INSTALL_STEP,
        _TEST_GATE_RUN_TESTS_STEP,
        _TEST_GATE_PG_AGG_STEP,
        _TEST_GATE_QPDF_STEP,
        _TEST_GATE_OPENAPI_STEP,
        _TEST_GATE_INTERACTION_STEP,
        _TEST_GATE_COVERAGE_STEP,
        *_TEST_GATE_DOCS_RUNS,
        *_TEST_GATE_REVIEW_RUNS,
        *(name for pair in _TEST_GATE_PG_PAIRS for name in pair[:2]),
    }
)
# Env vars that can inject requirements/config into pip even with an allowlisted argv.
_TEST_GATE_REJECTED_PIP_ENV = frozenset(
    {
        "PIP_REQUIREMENT",
        "PIP_EDITABLE",
        "PIP_CONSTRAINT",
        "PIP_CONFIG_FILE",
    }
)
_TEST_GATE_REJECTED_PIP_ENV_RE = re.compile(
    r"(?m)^[ \t]+("
    + "|".join(sorted(_TEST_GATE_REJECTED_PIP_ENV))
    + r")\s*:"
)


def parse_test_gate_pip_install_pins(pip_args: list[str]) -> dict[str, str]:
    """Parse `python -m pip install ...` argv into exact name==version pins.

    Every operand after ``install`` must be an approved pip option or an exact
    ``name==version`` pin. Bare names, ``-r``/``-e``, paths/wheels, and
    URL/VCS sources are rejected. ``--isolated`` is required so ``PIP_*``
    env vars and user config cannot inject requirements.
    """
    if pip_args[:4] != ["python", "-m", "pip", "install"]:
        raise ValueError("expected python -m pip install prefix")
    if "--isolated" not in pip_args[4:]:
        raise ValueError("approved install requires --isolated")
    pins: dict[str, str] = {}
    index = 4
    while index < len(pip_args):
        arg = pip_args[index]
        if (
            arg in _TEST_GATE_REJECTED_SOURCE_OPTIONS
            or arg.startswith("--requirement=")
            or arg.startswith("--editable=")
        ):
            raise ValueError(f"disallowed requirement source option: {arg}")
        if arg in _TEST_GATE_APPROVED_OPTIONS:
            index += 1
            continue
        if arg in _TEST_GATE_APPROVED_OPTIONS_WITH_VALUE:
            if index + 1 >= len(pip_args):
                raise ValueError(f"option {arg} missing value")
            value = pip_args[index + 1]
            allowed = _TEST_GATE_APPROVED_OPTIONS_WITH_VALUE[arg]
            if value not in allowed:
                raise ValueError(f"disallowed value for {arg}: {value}")
            index += 2
            continue
        if arg.startswith("-"):
            raise ValueError(f"unapproved pip option: {arg}")
        pin_match = _TEST_GATE_PIN_RE.fullmatch(arg)
        if pin_match is None:
            raise ValueError(f"non-exact package/requirement source: {arg}")
        name, version = pin_match.group(1), pin_match.group(2)
        if name in pins:
            raise ValueError(f"duplicate package pin for {name}")
        pins[name] = version
        index += 1
    return pins


def test_gate_install_argv_from_run_body(
    scalar_style: str, body_lines: list[str]
) -> list[str]:
    """Extract the approved Install-step ``python -m pip install`` argv.

    Literal ``|`` bodies may contain only one non-comment executable command
    (so ``pip install`` / ``python3 -m pip install`` / ``uv pip install``
    after the pinned install cannot hide). Folded ``>`` bodies keep a single
    folded command and the fail-closed argv parse.
    """
    if scalar_style == ">":
        # Folded: YAML turns newlines into spaces — one shell command.
        folded = " ".join(
            line for line in body_lines if line and not line.startswith("#")
        )
        if not folded:
            raise ValueError("empty Install step run body")
        args = shlex.split(folded)
    else:
        executable = [
            line for line in body_lines if line and not line.startswith("#")
        ]
        if len(executable) != 1:
            raise ValueError(
                "literal Install step must contain exactly one non-comment "
                f"executable command (found {len(executable)})"
            )
        args = shlex.split(executable[0])
    if args[:4] != ["python", "-m", "pip", "install"]:
        raise ValueError(
            "Install step command must be python -m pip install "
            f"(got {' '.join(args[:4]) if args else '<empty>'})"
        )
    return args


def _test_gate_run_body_without_shell_comments(body: str) -> str:
    """Drop blank and ``#`` comment lines from a run body."""
    kept: list[str] = []
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        kept.append(stripped)
    return "\n".join(kept)


def _normalize_yaml_flow_scalar(value: str) -> str:
    """Strip one layer of YAML single/double quotes from an inline scalar."""
    text = value.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        return text[1:-1]
    return text


def iter_test_gate_step_run_bodies(
    workflow: str, *, step_indent: int = 6
) -> list[tuple[str | None, str, str]]:
    """Return ``(step_name, scalar_style, run_body)`` for every step with ``run:``.

    ``scalar_style`` is ``"|"``, ``">"``, or ``""`` for a single-line ``run:``.
    ``step_name`` is None for unnamed ``- run:`` steps. Scoped to GitHub Actions
    list items at ``step_indent`` (PRKS test-gate uses 6).
    """
    dash = f"{' ' * step_indent}- "
    field_indent = step_indent + 2
    field = " " * field_indent
    body_indent = step_indent + 4
    starts = [m.start() for m in re.finditer(rf"(?m)^{re.escape(dash)}", workflow)]
    results: list[tuple[str | None, str, str]] = []
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(workflow)
        block = workflow[start:end]
        first_nl = block.find("\n")
        first = block[:first_nl] if first_nl >= 0 else block
        name: str | None = None
        name_match = re.match(rf"^{re.escape(dash)}name:\s*(.+)$", first)
        if name_match:
            name = name_match.group(1).strip()
        # `- run: …` on the list item itself (no separate name key).
        inline_run = re.match(rf"^{re.escape(dash)}run:\s*(.*)$", first)
        if inline_run is not None:
            results.append((name, "", inline_run.group(1)))
            continue
        run_match = re.search(
            rf"(?m)^{re.escape(field)}run:\s*"
            rf"(?:([|>])[-+]?\n((?: {{{body_indent},}}[^\n]*\n)+)|([^\n]*))",
            block,
        )
        if run_match is None:
            continue
        if run_match.group(1) is not None:
            results.append((name, run_match.group(1), run_match.group(2)))
        else:
            results.append((name, "", run_match.group(3) or ""))
    return results


def count_test_gate_steps_named(
    workflow: str, step_name: str, *, step_indent: int = 6
) -> int:
    """Count steps[] entries whose ``name:`` equals ``step_name`` (with or without run)."""
    dash = f"{' ' * step_indent}- "
    starts = [m.start() for m in re.finditer(rf"(?m)^{re.escape(dash)}", workflow)]
    count = 0
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(workflow)
        block = workflow[start:end]
        first_nl = block.find("\n")
        first = block[:first_nl] if first_nl >= 0 else block
        name_match = re.match(rf"^{re.escape(dash)}name:\s*(.+)$", first)
        if name_match and name_match.group(1).strip() == step_name:
            count += 1
    return count


def conditions_of_test_gate_steps_named(
    workflow: str, step_name: str, *, step_indent: int = 6
) -> list[str | None]:
    """The ``if:`` line of each step whose ``name:`` equals ``step_name``; None when it has none."""
    dash = f"{' ' * step_indent}- "
    field = " " * (step_indent + 2)
    starts = [m.start() for m in re.finditer(rf"(?m)^{re.escape(dash)}", workflow)]
    conditions: list[str | None] = []
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(workflow)
        block = workflow[start:end]
        name_match = re.match(rf"^{re.escape(dash)}name:\s*(.+)$", block.split("\n", 1)[0])
        if not name_match or name_match.group(1).strip() != step_name:
            continue
        condition = re.search(rf"(?m)^{re.escape(field)}(if:.*?)\s*$", block)
        conditions.append(condition.group(1) if condition else None)
    return conditions


def jobs_of_test_gate_step(workflow: str, step_name: str) -> list[str]:
    """The job of each step whose ``name:`` equals ``step_name``."""
    jobs: list[str] = []
    job: str | None = None
    for line in workflow.splitlines():
        header = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if header:
            job = header.group(1)
        step = re.match(r"^      - name:\s*(.+)$", line)
        if step and step.group(1).strip() == step_name and job is not None:
            jobs.append(job)
    return jobs


def unique_test_gate_install_step(workflow: str) -> tuple[str, str]:
    """Return ``(scalar_style, run_body)`` for the sole approved Install step.

    Exactly one step named ``Install pinned runtime dependencies`` must exist;
    a duplicate same-named step is refused so it cannot bypass allowlisting.
    """
    named = count_test_gate_steps_named(workflow, _TEST_GATE_APPROVED_INSTALL_STEP)
    if named == 0:
        raise ValueError(
            f"missing approved Install step {_TEST_GATE_APPROVED_INSTALL_STEP!r}"
        )
    if named > 1:
        raise ValueError(
            f"exactly one {_TEST_GATE_APPROVED_INSTALL_STEP!r} step required "
            f"(found {named})"
        )
    for name, style, body in iter_test_gate_step_run_bodies(workflow):
        if name == _TEST_GATE_APPROVED_INSTALL_STEP:
            return style, body
    raise ValueError(
        f"approved Install step {_TEST_GATE_APPROVED_INSTALL_STEP!r} has no run body"
    )


def unique_test_gate_run_tests_step(workflow: str) -> tuple[str, str]:
    """Return ``(scalar_style, run_body)`` for the sole ``run_tests.py`` step."""
    named = count_test_gate_steps_named(workflow, _TEST_GATE_RUN_TESTS_STEP)
    if named == 0:
        raise ValueError(f"missing run-tests step {_TEST_GATE_RUN_TESTS_STEP!r}")
    if named > 1:
        raise ValueError(
            f"exactly one {_TEST_GATE_RUN_TESTS_STEP!r} step required "
            f"(found {named})"
        )
    for name, style, body in iter_test_gate_step_run_bodies(workflow):
        if name == _TEST_GATE_RUN_TESTS_STEP:
            return style, body
    raise ValueError(
        f"run-tests step {_TEST_GATE_RUN_TESTS_STEP!r} has no run body"
    )


def assert_test_gate_run_tests_body(scalar_style: str, body: str) -> None:
    """Require the run-tests step body to be exactly ``python run_tests.py``."""
    text = _test_gate_run_body_without_shell_comments(body)
    if not text:
        raise ValueError("empty run-tests step run body")
    if scalar_style == "|":
        lines = text.splitlines()
        if len(lines) != 1:
            raise ValueError(
                "literal run-tests step must contain exactly one non-comment "
                f"command (found {len(lines)})"
            )
        command = _normalize_yaml_flow_scalar(lines[0])
    elif scalar_style == ">":
        command = _normalize_yaml_flow_scalar(" ".join(text.splitlines()))
    else:
        command = _normalize_yaml_flow_scalar(text)
    try:
        argv = shlex.split(command)
    except ValueError as exc:
        raise ValueError(f"unparseable run-tests command: {exc}") from exc
    if argv != ["python", "run_tests.py"]:
        raise ValueError(
            "run-tests step must be exactly `python run_tests.py` "
            f"(got {argv!r})"
        )


def unique_test_gate_pg_pair(
    workflow: str, install_step: str, run_step: str, expected_argv: tuple[str, ...]
) -> tuple[tuple[str, str], tuple[str, str]] | None:
    """Return one PostgreSQL job's ``(install, run)`` bodies, or None when absent.

    Both named steps must appear exactly once together, and the run body must
    be exactly ``expected_argv``.
    """
    expected = " ".join(expected_argv)
    install_named = count_test_gate_steps_named(workflow, install_step)
    run_named = count_test_gate_steps_named(workflow, run_step)
    if (install_named, run_named) == (0, 0):
        return None
    if (install_named, run_named) != (1, 1):
        raise ValueError(
            "the PostgreSQL job needs exactly one "
            f"{install_step!r} and one {run_step!r} step"
        )
    bodies = {
        name: (style, body)
        for name, style, body in iter_test_gate_step_run_bodies(workflow)
        if name in (install_step, run_step)
    }
    if len(bodies) != 2:
        raise ValueError("the PostgreSQL job steps need run bodies")
    run_style, run_body = bodies[run_step]
    text = _test_gate_run_body_without_shell_comments(run_body)
    if run_style == "|" and len(text.splitlines()) != 1:
        raise ValueError("the PostgreSQL run step must contain exactly one command")
    command = _normalize_yaml_flow_scalar(" ".join(text.splitlines()))
    try:
        argv = shlex.split(command)
    except ValueError as exc:
        raise ValueError(f"unparseable PostgreSQL run command: {exc}") from exc
    if tuple(argv) != expected_argv:
        raise ValueError(f"the PostgreSQL run step must be exactly `{expected}` (got {argv!r})")
    return bodies[install_step], bodies[run_step]


def unique_test_gate_pg_steps(workflow: str) -> tuple[tuple[str, str], tuple[str, str]] | None:
    """The PostgreSQL helper job's pair (#623): exactly ``scripts/test-postgres``."""
    return unique_test_gate_pg_pair(workflow, *_TEST_GATE_PG_PAIRS[0])


def assert_test_gate_no_pip_inject_env(workflow: str) -> None:
    """Refuse job/step ``PIP_REQUIREMENT`` / ``PIP_EDITABLE`` / similar env keys.

    ``--isolated`` is still required on the Install argv; this rejects the
    inject vectors at the workflow YAML layer as well.
    """
    for match in _TEST_GATE_REJECTED_PIP_ENV_RE.finditer(workflow):
        line_start = workflow.rfind("\n", 0, match.start()) + 1
        line_end = workflow.find("\n", match.start())
        if line_end < 0:
            line_end = len(workflow)
        line = workflow[line_start:line_end]
        if line.lstrip().startswith("#"):
            continue
        raise ValueError(f"disallowed pip inject env: {match.group(1)}")


def assert_test_gate_pg_shards_guarded(workflow: str, pairs: list) -> bool:
    """Enforce reviewed shard layout and aggregator without changing policy."""
    # Only the explicitly reviewed five-shard form can have an aggregator.
    # Guard the matrix cardinality, wrapper command and dependency so a
    # successful required check cannot hide a missing/failed helper shard.
    sharded = "  postgres-helpers-shards:" in workflow
    aggregator = count_test_gate_steps_named(workflow, _TEST_GATE_PG_AGG_STEP)
    if sharded:
        requirements = (
            "    name: PostgreSQL helpers (${{ matrix.shard }}/5)",
            "        shard: [1, 2, 3, 4, 5]",
            "          PRKS_PG_SHARD: ${{ matrix.shard }}/5",
            "    name: PostgreSQL helper tests",
        )
        if "  docs-only-plan:\n" in workflow:
            requirements += (
                "    needs: [docs-only-plan, review-gate, postgres-helpers-shards]",
                "    if: ${{ always() && !cancelled() && github.event_name != 'schedule' }}",
                "    needs: [docs-only-plan, review-gate]",
            )
        else:
            requirements += (
                "    needs: postgres-helpers-shards",
                "    if: ${{ always() && github.event_name != 'schedule' }}",
            )
        if not all(text in workflow for text in requirements):
            raise ValueError("PostgreSQL helper shards require the reviewed matrix and aggregator")
        if pairs[0] is None or aggregator != 1:
            raise ValueError("PostgreSQL helper shards require one approved aggregator")
    elif aggregator:
        raise ValueError("Unexpected PostgreSQL helper aggregator without shards")
    return sharded


def assert_test_gate_single_run_step_allowed(
    name: str, style: str, body: str, *, docs_plan: bool = False
) -> None:
    """Allow only the explicitly reviewed run step name and command."""
    if name not in _TEST_GATE_ALLOWED_RUN_STEP_NAMES:
        label = name if name else "<unnamed step>"
        raise ValueError(f"disallowed run step: {label}")
    if name == _TEST_GATE_PG_AGG_STEP:
        expected = _TEST_GATE_PG_AGG_DOCS_BODY if docs_plan else _TEST_GATE_PG_AGG_BODY
        if style != "|" or _test_gate_run_body_without_shell_comments(body) != expected:
            raise ValueError("unreviewed PostgreSQL helper shard aggregator command")
    if name == _TEST_GATE_QPDF_STEP and (
        style != "|" or _test_gate_run_body_without_shell_comments(body) != _TEST_GATE_QPDF_BODY
    ):
        raise ValueError("unreviewed qpdf install command")
    if name == _TEST_GATE_OPENAPI_STEP and (style, body.strip()) != ("", _TEST_GATE_OPENAPI_BODY):
        raise ValueError("unreviewed OpenAPI breaking-change command")
    if name == _TEST_GATE_INTERACTION_STEP and (style, body.strip()) != ("", _TEST_GATE_INTERACTION_BODY):
        raise ValueError("unreviewed interaction report command")
    if name == _TEST_GATE_COVERAGE_STEP and (
        style != "|" or _test_gate_run_body_without_shell_comments(body) != _TEST_GATE_COVERAGE_BODY
    ):
        raise ValueError("unreviewed SonarCloud coverage command")
    if name in _TEST_GATE_REVIEW_RUNS:
        expected_style, expected_body = _TEST_GATE_REVIEW_RUNS[name]
        # A space after a line-continuation backslash changes the command.
        normalized = (
            "\n".join(
                line.lstrip()
                for line in body.splitlines()
                if line.strip() and not line.strip().startswith("#")
            )
            if style == "|" else body.strip()
        )
        if style != expected_style or normalized != expected_body:
            raise ValueError(f"unreviewed Review-aware CI command: {name}")
    if name in _TEST_GATE_DOCS_RUNS:
        expected_style, expected_body = _TEST_GATE_DOCS_RUNS[name]
        normalized = (
            _test_gate_run_body_without_shell_comments(body)
            if style == "|" else body.strip()
        )
        if style != expected_style or normalized != expected_body:
            raise ValueError(f"unreviewed docs-only CI command: {name}")


def assert_docs_scope_action_allowlisted(action: str, files: list[str], script: str) -> None:
    """The local docs-scope action runs only the reviewed classifier body."""
    if sorted(files) != ["action.yml", "classify.sh"]:
        raise ValueError(f"unreviewed docs-scope action files: {sorted(files)}")
    runs = re.findall(r"(?m)^\s+run:\s*(.*)$", action)
    if runs != [_DOCS_SCOPE_ACTION_RUN] or re.search(r"(?m)^\s*(?:-\s*)?uses:", action):
        raise ValueError("unreviewed docs-scope action step")
    if _test_gate_run_body_without_shell_comments(script) != _DOCS_SCOPE_CLASSIFIER_BODY:
        raise ValueError("unreviewed docs-only classifier command")


def assert_test_gate_run_steps_allowlisted(workflow: str) -> None:
    """Invert policy: only Install + run_tests (plus the PostgreSQL helper
    job's install + ``scripts/test-postgres`` pair) may have ``run:`` bodies.

    ``uses:``-only steps are unrestricted. Any additional ``run:`` step is
    refused — including quoted inline installs and backslash-continued
    spellings — without enumerating pip/shell forms. Job/step pip-inject
    env vars are refused; Install argv must include ``--isolated``.
    """
    assert_test_gate_no_pip_inject_env(workflow)
    unique_test_gate_install_step(workflow)
    style, body = unique_test_gate_run_tests_step(workflow)
    assert_test_gate_run_tests_body(style, body)
    pairs = [unique_test_gate_pg_pair(workflow, *pair) for pair in _TEST_GATE_PG_PAIRS]
    run_steps = iter_test_gate_step_run_bodies(workflow)

    sharded = assert_test_gate_pg_shards_guarded(workflow, pairs)
    docs_present = {
        name for name, _style, _body in run_steps if name in _TEST_GATE_DOCS_RUNS
    }
    pg_plan_present = count_test_gate_steps_named(workflow, _TEST_GATE_PG_SCOPE_PLAN_STEP)
    if pg_plan_present > 1 or (pg_plan_present and not sharded):
        raise ValueError("invalid PostgreSQL docs-only plan configuration")
    qpdf_present = count_test_gate_steps_named(workflow, _TEST_GATE_QPDF_STEP)
    if qpdf_present > 1 or (qpdf_present and not sharded):
        raise ValueError("qpdf install belongs once in the sharded PostgreSQL helper job")
    openapi_present = count_test_gate_steps_named(workflow, _TEST_GATE_OPENAPI_STEP)
    if openapi_present > 1 or (
        openapi_present
        and jobs_of_test_gate_step(workflow, _TEST_GATE_OPENAPI_STEP) != ["unit-api-contract"]
    ):
        raise ValueError("the OpenAPI breaking-change report belongs once in the unit job")
    interaction_present = count_test_gate_steps_named(workflow, _TEST_GATE_INTERACTION_STEP)
    if interaction_present > 1 or (
        interaction_present
        and jobs_of_test_gate_step(workflow, _TEST_GATE_INTERACTION_STEP) != ["interaction-report"]
    ):
        raise ValueError("the interaction report belongs once in its own job")
    coverage_present = count_test_gate_steps_named(workflow, _TEST_GATE_COVERAGE_STEP)
    if coverage_present and (
        jobs_of_test_gate_step(workflow, _TEST_GATE_COVERAGE_STEP) != _TEST_GATE_COVERAGE_JOBS
        or conditions_of_test_gate_steps_named(workflow, _TEST_GATE_COVERAGE_STEP)
        != [_TEST_GATE_COVERAGE_IF] * coverage_present
    ):
        raise ValueError("SonarCloud coverage runs only on master CI's run of the reviewed jobs")
    review_present = sum(
        count_test_gate_steps_named(workflow, name) for name in _TEST_GATE_REVIEW_RUNS
    )
    if review_present and any(
        jobs_of_test_gate_step(workflow, name) != jobs
        for name, jobs in _TEST_GATE_REVIEW_JOBS.items()
    ):
        raise ValueError("Review-aware CI steps belong to the reviewed jobs")
    # Initial fixtures predate the docs-only pilot. For production workflows,
    # require both guarded docs commands or none; partial setup fails.
    if docs_present and docs_present != set(_TEST_GATE_DOCS_RUNS):
        raise ValueError("incomplete required docs-only CI step set")
    for name, style, body in run_steps:
        assert name is not None
        assert_test_gate_single_run_step_allowed(
            name, style, body, docs_plan=bool(pg_plan_present)
        )
    expected = (
        2 + 2 * sum(pair is not None for pair in pairs)
        + len(docs_present) + int(sharded) + qpdf_present
        + openapi_present + interaction_present + review_present + coverage_present
    )
    if len(run_steps) != expected:
        raise ValueError(
            f"test-gate must have exactly {expected} approved run steps; "
            f"found {len(run_steps)}"
        )


class RequirementsParsingTests(unittest.TestCase):
    def test_parse_exact_pins_ignores_comments(self):
        text = "# comment\nPyMuPDF==1.28.2\n\nPillow==12.3.0\n"
        self.assertEqual(
            parse_requirements_pins(text),
            {"PyMuPDF": "1.28.2", "Pillow": "12.3.0"},
        )

    def test_parse_allows_trailing_comment(self):
        text = "Pillow==12.3.0  # keep exact\n"
        self.assertEqual(parse_requirements_pins(text), {"Pillow": "12.3.0"})

    def test_parse_rejects_gte_operator(self):
        with self.assertRaises(RequirementsPinError) as ctx:
            parse_requirements_pins("Pillow>=12.3.0\n", source="requirements.txt")
        self.assertIn("exact name==version", str(ctx.exception))
        self.assertIn("Pillow>=12.3.0", str(ctx.exception))

    def test_parse_rejects_unpinned_and_malformed(self):
        with self.assertRaises(RequirementsPinError):
            parse_requirements_pins("Pillow\n")
        with self.assertRaises(RequirementsPinError):
            parse_requirements_pins("not a requirement!!!\n")
        with self.assertRaises(RequirementsPinError):
            parse_requirements_pins("Pillow~=12.3.0\n")

    def test_validate_requirements_file_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "requirements.txt"
            path.write_text("Pillow>=12.3.0\n", encoding="utf-8")
            result, pins = validate_requirements_file(path)
            self.assertFalse(result.ok)
            self.assertEqual(pins, {})
            self.assertEqual(result.issues[0].code, "non_exact_requirement")

    def test_runtime_gate_fails_on_non_exact_requirements(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "requirements.txt").write_text(
                "PyMuPDF==1.28.2\nPillow>=12.3.0\n",
                encoding="utf-8",
            )
            (root / "dependency-inventory.json").write_text(
                json.dumps({"python_min_version": [3, 12], "dependencies": []}),
                encoding="utf-8",
            )
            result = run_runtime_gate(
                repo_root=root,
                version_lookup=lambda _n: "1.28.2",
                current_python=(3, 12, 0),
                ctx=detect_platform_context(
                    prefix="/tmp/venv",
                    base_prefix="/usr",
                    executable="/tmp/venv/bin/python",
                    system="Linux",
                    environ={},
                    externally_managed=False,
                ),
            )
            self.assertFalse(result.ok)
            self.assertTrue(
                any(i.code == "non_exact_requirement" for i in result.issues)
            )

    def test_playwright_pin_from_repo(self):
        pin = pinned_playwright_version(_PROJECT)
        self.assertRegex(pin, r"^\d+\.\d+\.\d+$")
        self.assertIn(f"playwright=={pin}", (_PROJECT / "requirements-dev.txt").read_text())


class PythonVersionTests(unittest.TestCase):
    def test_minimum_from_inventory(self):
        self.assertEqual(python_min_version(_PROJECT)[:2], (3, 14))

    def test_too_old_fails(self):
        result = validate_python_version(current=(3, 11, 0), minimum=(3, 12))
        self.assertFalse(result.ok)
        self.assertEqual(result.issues[0].code, "python_too_old")

    def test_current_ok(self):
        result = validate_python_version(current=(3, 12, 0), minimum=(3, 12))
        self.assertTrue(result.ok)


class InstalledPinTests(unittest.TestCase):
    def test_missing_package(self):
        result = validate_installed_pins(
            {"PyMuPDF": "1.28.2"},
            version_lookup=lambda _n: None,
        )
        self.assertFalse(result.ok)
        self.assertEqual(result.issues[0].code, "missing_package")

    def test_wrong_version(self):
        result = validate_installed_pins(
            {"PyMuPDF": "1.28.2"},
            version_lookup=lambda _n: "1.0.0",
        )
        self.assertFalse(result.ok)
        self.assertEqual(result.issues[0].code, "version_mismatch")

    def test_correct_version(self):
        result = validate_installed_pins(
            {"PyMuPDF": "1.28.2", "Pillow": "12.3.0"},
            version_lookup=lambda n: {"PyMuPDF": "1.28.2", "Pillow": "12.3.0"}[n],
        )
        self.assertTrue(result.ok)

    def test_unit_contract_gate_requires_contract_and_property_deps(self):
        """Unit preflight checks openapi-core and Hypothesis, not Playwright."""
        pin = pinned_openapi_core_version(_PROJECT)
        dev_pins = parse_requirements_pins(
            (_PROJECT / "requirements-dev.txt").read_text()
        )
        self.assertEqual(pin, dev_pins["openapi-core"])
        runtime_pins = parse_requirements_pins(
            (_PROJECT / "requirements.txt").read_text()
        )
        seen: list[str] = []

        def lookup(name: str) -> str | None:
            seen.append(name)
            if name == "openapi-core":
                return pin
            if name == "hypothesis":
                return dev_pins["hypothesis"]
            return runtime_pins.get(name)

        result = run_unit_contract_gate(
            repo_root=_PROJECT,
            version_lookup=lookup,
            current_python=(3, 14, 0),
        )
        self.assertTrue(result.ok, result.issues)
        self.assertIn("openapi-core", seen)
        self.assertIn("hypothesis", seen)
        self.assertNotIn("playwright", seen)

    def test_unit_contract_gate_fails_when_openapi_core_missing(self):
        runtime_pins = parse_requirements_pins(
            (_PROJECT / "requirements.txt").read_text()
        )

        dev_pins = parse_requirements_pins(
            (_PROJECT / "requirements-dev.txt").read_text()
        )

        def lookup(name: str) -> str | None:
            if name == "openapi-core":
                return None
            return dev_pins.get(name, runtime_pins.get(name))

        result = run_unit_contract_gate(
            repo_root=_PROJECT,
            version_lookup=lookup,
            current_python=(3, 12, 0),
        )
        self.assertFalse(result.ok)
        self.assertTrue(
            any(i.code == "missing_package" for i in result.issues),
            result.issues,
        )

    def test_unit_contract_gate_fails_when_hypothesis_missing(self):
        runtime_pins = parse_requirements_pins((_PROJECT / "requirements.txt").read_text())
        dev_pins = parse_requirements_pins((_PROJECT / "requirements-dev.txt").read_text())

        def lookup(name: str) -> str | None:
            if name == "hypothesis":
                return None
            return dev_pins.get(name, runtime_pins.get(name))

        result = run_unit_contract_gate(
            repo_root=_PROJECT, version_lookup=lookup, current_python=(3, 12, 0),
        )
        self.assertFalse(result.ok)
        self.assertTrue(any(i.code == "missing_package" for i in result.issues))

    def test_unit_contract_gate_missing_requirements_dev_is_missing_requirements(self):
        """Absent requirements-dev must not raise FileNotFoundError."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "requirements.txt").write_text(
                "PyMuPDF==1.28.2\nPillow==12.3.0\npydantic==2.13.5\n",
                encoding="utf-8",
            )
            (root / "dependency-inventory.json").write_text(
                json.dumps({"python_min_version": [3, 12], "dependencies": []}),
                encoding="utf-8",
            )

            def lookup(name: str) -> str | None:
                return {
                    "PyMuPDF": "1.28.2",
                    "Pillow": "12.3.0",
                    "pydantic": "2.13.5",
                }.get(name)

            result = run_unit_contract_gate(
                repo_root=root,
                version_lookup=lookup,
                current_python=(3, 12, 0),
            )
        self.assertFalse(result.ok)
        self.assertTrue(
            any(i.code == "missing_requirements" for i in result.issues),
            result.issues,
        )


_HAS_PIP = {"has_pip": True, "has_ensurepip": True, "uv_available": False}


class RemediationMessageTests(unittest.TestCase):
    def test_venv_recommends_same_interpreter_pip(self):
        ctx = detect_platform_context(
            prefix="/tmp/.venv",
            base_prefix="/usr",
            executable="/tmp/.venv/bin/python",
            system="Linux",
            environ={},
            externally_managed=False,
            **_HAS_PIP,
        )
        msg = remediation_message(
            missing=["Pillow"],
            ctx=ctx,
            requirements_file="requirements.txt",
        )
        self.assertIn("/tmp/.venv/bin/python -m pip install -r requirements.txt", msg)
        assert_remediation_is_safe(msg)

    def test_too_old_venv_recommends_new_venv_not_reinstall(self):
        ctx = detect_platform_context(
            prefix="/srv/prks/.venv",
            base_prefix="/usr",
            executable="/srv/prks/.venv/bin/python",
            system="Linux",
            environ={},
            externally_managed=False,
            **_HAS_PIP,
        )
        msg = remediation_message(python_too_old=((3, 12, 3), (3, 14)), ctx=ctx)
        self.assertIn('uv venv --python ">=3.14" .venv', msg)
        self.assertIn("Install uv", msg)
        self.assertIn("-r requirements-dev.txt", msg)
        self.assertNotIn("/srv/prks/.venv/bin/python -m pip install", msg)
        assert_remediation_is_safe(msg)

    def test_windows_quotes_paths(self):
        cmd = format_pip_install_command(
            r"C:\Users\Me\PRKS\.venv\Scripts\python.exe",
            r"C:\Users\Me\PRKS\requirements.txt",
            is_windows=True,
        )
        self.assertIn(".venv", cmd)
        self.assertIn("-m pip install -r", cmd)

    def test_windows_venv_commands_prefer_py_launcher(self):
        self.assertEqual(default_venv_python_cmd(is_windows=True), "py -3")
        self.assertEqual(default_venv_python_cmd(is_windows=False), "python3")
        cmds = format_venv_create_commands(is_windows=True)
        self.assertEqual(cmds[0], "py -3 -m venv .venv")
        self.assertIn(r".venv\Scripts\python.exe", cmds[1])
        self.assertNotIn("python3", cmds[0])
        # Explicit override still honored.
        overridden = format_venv_create_commands(
            is_windows=True, python_cmd=r"C:\Python312\python.exe"
        )
        self.assertTrue(overridden[0].startswith(r"C:\Python312\python.exe"))

    def test_windows_remediation_uses_py_not_python3(self):
        ctx = detect_platform_context(
            prefix=r"C:\Python312",
            base_prefix=r"C:\Python312",
            executable=r"C:\Python312\python.exe",
            system="Windows",
            environ={},
            externally_managed=False,
            **_HAS_PIP,
        )
        msg = remediation_message(missing=["Pillow"], ctx=ctx)
        assert_remediation_is_safe(msg)
        self.assertIn("py -3 -m venv .venv", msg)
        self.assertNotIn("python3 -m venv", msg)

    def test_externally_managed_never_sudo_or_break(self):
        ctx = detect_platform_context(
            prefix="/usr",
            base_prefix="/usr",
            executable="/usr/bin/python3",
            system="Linux",
            environ={},
            externally_managed=True,
            **_HAS_PIP,
        )
        msg = remediation_message(missing=["Pillow"], ctx=ctx)
        self.assertIn("EXTERNALLY-MANAGED", msg)
        self.assertIn(".venv", msg)
        self.assertIn("Do not use sudo pip", msg)
        assert_remediation_is_safe(msg)
        for cmd in format_venv_create_commands(is_windows=False):
            self.assertIn(cmd, msg)

    def test_docker_rebuild_not_pip(self):
        ctx = detect_platform_context(
            prefix="/usr",
            base_prefix="/usr",
            executable="/usr/local/bin/python",
            system="Linux",
            environ={"PRKS_CONTAINER": "1"},
            externally_managed=False,
            **_HAS_PIP,
        )
        msg = remediation_message(mismatched=[("Pillow", "1.0", "12.3.0")], ctx=ctx)
        assert_remediation_is_safe(msg)
        self.assertIn("PRKS_CONTAINER", msg)
        self.assertIn("docker-build", msg)
        self.assertNotIn("pip install", msg)


    def _venv_ctx(self, **installers):
        return detect_platform_context(
            prefix="/home/u/PRKS/.venv",
            base_prefix="/usr",
            executable="/home/u/PRKS/.venv/bin/python",
            system="Linux",
            environ={},
            externally_managed=False,
            **installers,
        )

    def test_venv_without_pip_prefers_uv(self):
        ctx = self._venv_ctx(has_pip=False, has_ensurepip=True, uv_available=True)
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        self.assertIn("has no pip", msg)
        self.assertIn(
            "uv pip install --python /home/u/PRKS/.venv/bin/python -r requirements.txt",
            msg,
        )
        self.assertNotIn("-m pip install", msg)
        assert_remediation_is_safe(msg)

    def test_venv_without_pip_or_uv_bootstraps_ensurepip(self):
        ctx = self._venv_ctx(has_pip=False, has_ensurepip=True, uv_available=False)
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        ensure = "/home/u/PRKS/.venv/bin/python -m ensurepip --upgrade"
        pip = "/home/u/PRKS/.venv/bin/python -m pip install -r requirements.txt"
        self.assertIn(ensure, msg)
        self.assertIn(pip, msg)
        self.assertLess(msg.index(ensure), msg.index(pip))
        self.assertNotIn("uv pip", msg)
        assert_remediation_is_safe(msg)

    def test_venv_without_pip_or_ensurepip_points_to_uv(self):
        ctx = self._venv_ctx(has_pip=False, has_ensurepip=False, uv_available=False)
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        self.assertIn("neither pip nor ensurepip", msg)
        self.assertIn("https://docs.astral.sh/uv/", msg)
        self.assertIn("uv pip install --python /home/u/PRKS/.venv/bin/python", msg)
        self.assertNotIn("-m pip install", msg)
        self.assertNotIn("ensurepip --upgrade", msg)

    def test_venv_with_pip_ignores_uv(self):
        ctx = self._venv_ctx(has_pip=True, has_ensurepip=True, uv_available=True)
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        self.assertIn("/home/u/PRKS/.venv/bin/python -m pip install -r requirements.txt", msg)
        self.assertNotIn("uv pip", msg)

    def test_venv_uv_command_quotes_paths(self):
        ctx = detect_platform_context(
            prefix="/home/u/My PRKS/.venv",
            base_prefix="/usr",
            executable="/home/u/My PRKS/.venv/bin/python",
            system="Linux",
            environ={},
            externally_managed=False,
            has_pip=False,
            has_ensurepip=False,
            uv_available=True,
        )
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        cmd = next(line.strip() for line in msg.splitlines() if "uv pip install" in line)
        self.assertEqual(
            shlex.split(cmd),
            ["uv", "pip", "install", "--python", "/home/u/My PRKS/.venv/bin/python",
             "-r", "requirements.txt"],
        )

    def test_externally_managed_without_ensurepip_uses_uv_venv(self):
        ctx = detect_platform_context(
            prefix="/usr",
            base_prefix="/usr",
            executable="/usr/bin/python3",
            system="Linux",
            environ={},
            externally_managed=True,
            has_pip=False,
            has_ensurepip=False,
            uv_available=True,
        )
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        min_req = ">=" + ".".join(str(x) for x in python_min_version())
        self.assertIn(f'uv venv --python "{min_req}" .venv', msg)
        self.assertIn("uv pip install --python ./.venv/bin/python -r requirements.txt", msg)
        self.assertNotIn("-m venv", msg)
        self.assertNotIn("-m pip install", msg)
        assert_remediation_is_safe(msg)

    def test_host_without_ensurepip_or_uv_points_to_uv(self):
        ctx = detect_platform_context(
            prefix="/usr",
            base_prefix="/usr",
            executable="/usr/bin/python3",
            system="Linux",
            environ={},
            externally_managed=False,
            has_pip=False,
            has_ensurepip=False,
            uv_available=False,
        )
        msg = remediation_message(missing=["uvicorn"], ctx=ctx)
        self.assertIn("no ensurepip", msg)
        self.assertIn("https://docs.astral.sh/uv/", msg)
        self.assertIn("uv venv --python", msg)
        self.assertNotIn("python3 -m venv .venv", msg)
        self.assertIn("uv pip install --python /usr/bin/python3 -r requirements.txt", msg)
        self.assertNotIn("/usr/bin/python3 -m pip install", msg)

    def test_windows_uv_venv_commands(self):
        cmds = format_venv_create_commands(is_windows=True, use_uv=True, python_min=(3, 12))
        self.assertEqual(cmds[0], 'uv venv --python ">=3.12" .venv')
        self.assertEqual(
            cmds[1], r"uv pip install --python .venv\Scripts\python.exe -r requirements.txt"
        )

    def test_context_detects_installers_by_default(self):
        ctx = detect_platform_context(environ={})
        self.assertIsInstance(ctx.has_pip, bool)
        self.assertIsInstance(ctx.has_ensurepip, bool)
        self.assertIsInstance(ctx.uv_available, bool)

    def test_assert_safe_rejects_bad_advice(self):
        with self.assertRaises(AssertionError):
            assert_remediation_is_safe("  sudo pip install foo")
        with self.assertRaises(AssertionError):
            assert_remediation_is_safe("pip install --break-system-packages foo")
        # Negated warnings are fine.
        assert_remediation_is_safe("Do not use sudo pip or pip --break-system-packages.")


class NpmIslandTests(unittest.TestCase):
    def test_lock_mismatch_detected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "package.json").write_text(
                json.dumps({"dependencies": {"cytoscape": "3.34.3"}}),
                encoding="utf-8",
            )
            (root / "package-lock.json").write_text(
                json.dumps(
                    {
                        "packages": {
                            "node_modules/cytoscape": {"version": "3.30.0"},
                        }
                    }
                ),
                encoding="utf-8",
            )
            result = validate_npm_island(
                {
                    "name": "tmp",
                    "dir": root,
                    "react_guard": False,
                    "types_guard": False,
                }
            )
            self.assertFalse(result.ok)
            self.assertTrue(any(i.code == "lock_version_mismatch" for i in result.issues))

    def test_react_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "package.json").write_text(
                json.dumps(
                    {
                        "dependencies": {"react": "18.3.1", "react-dom": "18.2.0"},
                        "devDependencies": {},
                    }
                ),
                encoding="utf-8",
            )
            (root / "package-lock.json").write_text(
                json.dumps(
                    {
                        "packages": {
                            "node_modules/react": {"version": "18.3.1"},
                            "node_modules/react-dom": {"version": "18.2.0"},
                        }
                    }
                ),
                encoding="utf-8",
            )
            result = validate_npm_island(
                {
                    "name": "tmp",
                    "dir": root,
                    "react_guard": True,
                    "types_guard": False,
                }
            )
            self.assertFalse(result.ok)
            self.assertTrue(any(i.code == "react_dom_mismatch" for i in result.issues))


class InventoryCoverageTests(unittest.TestCase):
    def test_derived_matches_live_inventory(self):
        inv = json.loads(
            (_PROJECT / "dependency-inventory.json").read_text(encoding="utf-8")
        )
        declared = {d["name"] for d in inv["dependencies"]}
        self.assertEqual(declared, derived_inventory_names(_PROJECT))

    def test_runtime_pins_name_the_hashed_image_lock(self):
        inv = json.loads((_PROJECT / "dependency-inventory.json").read_text(encoding="utf-8"))
        for dep in inv["dependencies"]:
            if dep["manifest"] == "requirements.txt":
                with self.subTest(name=dep["name"]):
                    self.assertEqual(dep["lockfile"], "requirements-lock.txt")
            if dep["lockfile"]:
                self.assertTrue((_PROJECT / dep["lockfile"]).is_file(), dep["name"])

    def test_missing_inventory_entry_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Minimal mirrors of authoritative manifests.
            (root / "requirements.txt").write_text(
                "PyMuPDF==1.28.2\nPillow==12.3.0\n", encoding="utf-8"
            )
            (root / "requirements-dev.txt").write_text(
                "playwright==1.63.0\n", encoding="utf-8"
            )
            for island, deps in (
                ("pdf-viewer", {"react": "18.3.1"}),
                ("research-graph", {"cytoscape": "3.34.3"}),
                ("frontend-vendor", {"dompurify": "3.0.0"}),
            ):
                d = root / "tools" / island
                d.mkdir(parents=True)
                (d / "package.json").write_text(
                    json.dumps({"dependencies": deps}), encoding="utf-8"
                )
            # Inventory omits Pillow and python structural entries.
            (root / "dependency-inventory.json").write_text(
                json.dumps(
                    {
                        "python_min_version": [3, 12],
                        "dependencies": [
                            {
                                "name": "PyMuPDF",
                                "authoritative_source": "requirements.txt",
                                "manifest": "requirements.txt",
                                "exact_installed_version_check": True,
                                "scope": "runtime",
                            },
                            {
                                "name": "playwright",
                                "authoritative_source": "requirements-dev.txt",
                                "manifest": "requirements-dev.txt",
                                "exact_installed_version_check": True,
                                "scope": "test",
                            },
                            {
                                "name": "react",
                                "authoritative_source": "tools/pdf-viewer/package.json",
                                "manifest": "tools/pdf-viewer/package.json",
                                "scope": "build",
                            },
                            {
                                "name": "cytoscape",
                                "authoritative_source": "tools/research-graph/package.json",
                                "manifest": "tools/research-graph/package.json",
                                "scope": "vendor",
                            },
                            {
                                "name": "dompurify",
                                "authoritative_source": "tools/frontend-vendor/package.json",
                                "manifest": "tools/frontend-vendor/package.json",
                                "scope": "vendor",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            result = validate_inventory(root)
            self.assertFalse(result.ok)
            missing = {
                i.message.split(" missing ", 1)[-1].split(" ", 1)[0]
                for i in result.issues
                if i.code == "inventory_missing"
            }
            self.assertIn("Pillow", missing)
            self.assertIn("python", missing)
            self.assertIn("inter", missing)

    def test_extra_inventory_entry_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "requirements.txt").write_text("Pillow==12.3.0\n", encoding="utf-8")
            (root / "requirements-dev.txt").write_text(
                "playwright==1.63.0\n", encoding="utf-8"
            )
            for island in ("pdf-viewer", "research-graph", "frontend-vendor"):
                d = root / "tools" / island
                d.mkdir(parents=True)
                (d / "package.json").write_text(
                    json.dumps({"dependencies": {}}), encoding="utf-8"
                )
            expected_structural = [
                "Pillow",
                "playwright",
                "inter",
                "python",
                "ghost-package",
            ]
            (root / "dependency-inventory.json").write_text(
                json.dumps(
                    {
                        "python_min_version": [3, 12],
                        "dependencies": [
                            {
                                "name": n,
                                "authoritative_source": "test",
                                "manifest": "requirements.txt",
                                "scope": "runtime",
                            }
                            for n in expected_structural
                        ],
                    }
                ),
                encoding="utf-8",
            )
            result = validate_inventory(root)
            self.assertFalse(result.ok)
            self.assertTrue(
                any(
                    i.code == "inventory_extra" and "ghost-package" in i.message
                    for i in result.issues
                )
            )


class DockerfileConsistencyTests(unittest.TestCase):
    def _write_minimal_manifests(self, root: Path) -> None:
        (root / "requirements.txt").write_text("Pillow==12.3.0\n", encoding="utf-8")
        (root / "requirements-dev.txt").write_text(
            "playwright==1.63.0\n", encoding="utf-8"
        )
        for island in ("pdf-viewer", "research-graph", "frontend-vendor"):
            d = root / "tools" / island
            d.mkdir(parents=True)
            (d / "package.json").write_text(
                json.dumps({"dependencies": {}}), encoding="utf-8"
            )

    def _inventory(self, *, names: list[str], python_min=(3, 12)) -> str:
        deps = []
        for n in names:
            entry = {
                "name": n,
                "authoritative_source": "test",
                "manifest": (
                    "Dockerfile"
                    if n in ("python-base-image", "qpdf", "curl")
                    else "requirements.txt"
                ),
                "scope": "system" if n in ("qpdf", "curl") else "runtime",
            }
            deps.append(entry)
        return json.dumps(
            {"python_min_version": list(python_min), "dependencies": deps}
        )

    def test_parse_from_and_apt_packages(self):
        text = (
            "FROM python:3.12-slim\n"
            "RUN apt-get update \\\n"
            "    && apt-get install -y --no-install-recommends qpdf curl \\\n"
            "    && rm -rf /var/lib/apt/lists/*\n"
        )
        self.assertEqual(dockerfile_python_base_version(text), (3, 12))
        self.assertEqual(dockerfile_apt_packages(text), ["qpdf", "curl"])

    def test_newer_base_image_fails_repo_gate(self):
        """The image runs exactly the Python CI tests, not just a newer one."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_minimal_manifests(root)
            (root / "Dockerfile").write_text("FROM python:3.15-slim\n", encoding="utf-8")
            (root / "dependency-inventory.json").write_text(
                self._inventory(names=["python", "python-base-image"], python_min=(3, 14)),
                encoding="utf-8",
            )
            result = validate_dockerfile(root)
            self.assertTrue(
                any(i.code == "dockerfile_python_version" for i in result.issues),
                result.issues,
            )

    def test_runtime_stage_drift_fails_even_when_builder_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_minimal_manifests(root)
            (root / "Dockerfile").write_text(
                "FROM python:3.14-slim AS frontend-builder\nFROM python:3.15-slim\n",
                encoding="utf-8",
            )
            (root / "dependency-inventory.json").write_text(
                self._inventory(names=["python", "python-base-image"], python_min=(3, 14)),
                encoding="utf-8",
            )
            result = validate_dockerfile(root)
            self.assertTrue(
                any(
                    i.code == "dockerfile_python_version" and "3.15" in i.message
                    for i in result.issues
                ),
                result.issues,
            )

    def _node_root(self, root: Path, dockerfile: str) -> None:
        app = root / "frontend-app"
        app.mkdir()
        (app / "package.json").write_text(
            json.dumps({"engines": {"node": ">=24.15.0 <25"}}), encoding="utf-8"
        )
        (root / "Dockerfile").write_text(
            dockerfile + "FROM python:3.14-slim AS frontend-builder\nFROM python:3.14-slim\n",
            encoding="utf-8",
        )

    def test_node_builder_image_must_satisfy_frontend_engines(self):
        cases = {
            "FROM node:24.22.3-trixie-slim AS node-toolchain\n": set(),
            "FROM node:24.14.9-trixie-slim AS node-toolchain\n": {"dockerfile_node_version"},
            "FROM node:25.0.0-trixie-slim AS node-toolchain\n": {"dockerfile_node_version"},
            "FROM node:24-trixie-slim AS node-toolchain\n": {"dockerfile_node_tag"},
        }
        for line, want in cases.items():
            with self.subTest(line=line), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._node_root(root, line)
                codes = {i.code for i in validate_dockerfile(root).issues} - {"dockerfile_base_digest"}
                self.assertEqual(codes, want)
                self.assertIn("node-build-image", derived_dockerfile_inventory_names(root))

    def test_ci_python_matches_minimum_and_image(self):
        need = python_min_version(_PROJECT)[:2]
        stages = dockerfile_python_versions(
            (_PROJECT / "Dockerfile").read_text(encoding="utf-8")
        )
        self.assertGreaterEqual(len(stages), 2)
        self.assertEqual(set(stages), {need})
        pins = set()
        for wf in sorted((_PROJECT / ".github/workflows").glob("*.yml")):
            pins.update(
                re.findall(r'python-version:\s*"?(\d+\.\d+)"?', wf.read_text(encoding="utf-8"))
            )
        self.assertEqual(pins, {f"{need[0]}.{need[1]}"})

    def test_tooling_targets_the_python_minimum(self):
        need = python_min_version(_PROJECT)[:2]
        series = f"{need[0]}.{need[1]}"
        ruff = (_PROJECT / "ruff.toml").read_text(encoding="utf-8")
        self.assertRegex(ruff, rf'(?m)^target-version = "py{need[0]}{need[1]}"$')
        for name in ("pyrightconfig.json", "pyrightconfig.typed-slice.json"):
            with self.subTest(config=name):
                config = json.loads((_PROJECT / name).read_text(encoding="utf-8"))
                self.assertEqual(config["pythonVersion"], series)
        lock = (_PROJECT / "scripts/lock_runtime_requirements.py").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'"--python-version", "([^"]+)"', lock), [series])

    def test_older_base_image_fails_repo_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_minimal_manifests(root)
            (root / "Dockerfile").write_text(
                "FROM python:3.11-slim\n"
                "RUN apt-get install -y --no-install-recommends qpdf\n",
                encoding="utf-8",
            )
            names = [
                "Pillow",
                "playwright",
                "inter",
                "python",
                "python-base-image",
                "qpdf",
            ]
            (root / "dependency-inventory.json").write_text(
                self._inventory(names=names, python_min=(3, 12)),
                encoding="utf-8",
            )
            result = validate_dockerfile(root)
            self.assertFalse(result.ok)
            self.assertTrue(
                any(i.code == "dockerfile_python_version" for i in result.issues)
            )
            inv_result = validate_inventory(root)
            self.assertFalse(inv_result.ok)
            self.assertTrue(
                any(i.code == "dockerfile_python_version" for i in inv_result.issues)
            )

    def test_removed_apt_package_leaves_inventory_extra(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_minimal_manifests(root)
            # Dockerfile no longer installs qpdf.
            (root / "Dockerfile").write_text(
                "FROM python:3.12-slim\n",
                encoding="utf-8",
            )
            names = [
                "Pillow",
                "playwright",
                "inter",
                "python",
                "python-base-image",
                "qpdf",
            ]
            (root / "dependency-inventory.json").write_text(
                self._inventory(names=names),
                encoding="utf-8",
            )
            result = validate_inventory(root)
            self.assertFalse(result.ok)
            self.assertTrue(
                any(
                    i.code == "inventory_extra" and "qpdf" in i.message
                    for i in result.issues
                )
            )

    def test_new_apt_package_requires_inventory_row(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_minimal_manifests(root)
            (root / "Dockerfile").write_text(
                "FROM python:3.12-slim\n"
                "RUN apt-get install -y --no-install-recommends qpdf curl\n",
                encoding="utf-8",
            )
            names = [
                "Pillow",
                "playwright",
                "inter",
                "python",
                "python-base-image",
                "qpdf",
            ]
            (root / "dependency-inventory.json").write_text(
                self._inventory(names=names),
                encoding="utf-8",
            )
            result = validate_inventory(root)
            self.assertFalse(result.ok)
            self.assertTrue(
                any(
                    i.code == "inventory_missing" and "curl" in i.message
                    for i in result.issues
                )
            )

    def test_base_image_without_digest_fails(self):
        digest = "@sha256:" + "c" * 64
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for text, unpinned in (
                (f"FROM python:3.14-slim{digest} AS builder\nFROM python:3.14-slim\n", ["python:3.14-slim"]),
                (f"FROM --platform=linux/amd64 python:3.14-slim{digest} AS builder\n"
                 "FROM builder\nFROM scratch\n", []),
                (f"FROM python:3.14-slim{digest[:-1]}\n", [f"python:3.14-slim{digest[:-1]}"]),
            ):
                (root / "Dockerfile").write_text(text, encoding="utf-8")
                codes = [i.message for i in validate_dockerfile(root).issues if i.code == "dockerfile_base_digest"]
                self.assertEqual(codes, [f"Dockerfile FROM {image} has no @sha256: digest pin" for image in unpinned])

    def test_stage_alias_on_a_continuation_line_is_a_stage(self):
        digest = "@sha256:" + "c" * 64
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Dockerfile").write_text(
                f"FROM python:3.14-slim{digest} \\\n    AS builder\nFROM builder\n", encoding="utf-8",
            )
            self.assertEqual(
                [i.message for i in validate_dockerfile(root).issues if i.code == "dockerfile_base_digest"], [],
            )

    def test_live_dockerfile_matches_inventory(self):
        docker = (_PROJECT / "Dockerfile").read_text(encoding="utf-8")
        self.assertEqual(
            dockerfile_python_base_version(docker),
            tuple(python_min_version(_PROJECT)[:2]),
        )
        self.assertIn("qpdf", dockerfile_apt_packages(docker))
        self.assertTrue(validate_dockerfile(_PROJECT).ok)


_H1 = "a" * 64
_H2 = "b" * 64
_LOCKED_DOCKERFILE = (
    "FROM python:3.12-slim\n"
    "COPY requirements.txt requirements-lock.txt ./\n"
    "RUN pip install --no-cache-dir --isolated \\\n"
    "    --only-binary=:all: --require-hashes -r requirements-lock.txt\n"
)


class RuntimeWheelTests(unittest.TestCase):
    """A locked package must have a file for amd64 and arm64 (#2849)."""

    X86 = "demo-1.0-cp314-cp314-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl"
    ARM = "demo-1.0-cp314-cp314-manylinux2014_aarch64.manylinux_2_17_aarch64.whl"

    def _issues(self, published, *, marker="", locked=None):
        shas = {f"{number:064x}": name for number, name in enumerate(published, 1)}
        hashes = " ".join(f"--hash=sha256:{sha}" for sha, name in shas.items() if locked is None or name in locked)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Dockerfile").write_text("FROM python:3.14-slim\n", encoding="utf-8")
            (root / "requirements-lock.txt").write_text(f"demo==1.0{marker} {hashes}\n", encoding="utf-8")
            return validate_runtime_wheels(root, files=lambda name, version: shas).issues

    def test_a_file_for_each_processor_or_for_any_passes(self):
        for published in ([self.X86, self.ARM], ["demo-1.0-py3-none-any.whl"], ["demo-1.0-py2.py3-none-any.whl"], ["demo-1.0-py310-none-any.whl"],
                          ["demo-1.0-cp39-abi3-manylinux_2_28_x86_64.whl",
                           "demo-1.0-cp39-abi3-manylinux_2_28_aarch64.whl"]):
            with self.subTest(published=published):
                self.assertEqual(self._issues(published), [])

    def test_a_package_without_a_file_for_one_processor_is_named(self):
        for published, processor in (([self.X86], "arm64"), ([self.ARM, "demo-1.0.tar.gz"], "amd64"),
                                     ([self.X86, "demo-1.0-cp314-cp314-musllinux_1_2_aarch64.whl"], "arm64"),
                                     ([self.X86, "demo-1.0-cp314-cp314-macosx_11_0_arm64.whl"], "arm64"),
                                     ([self.X86, "demo-1.0-cp313-cp313-manylinux_2_28_aarch64.whl"], "arm64")):
            with self.subTest(published=published):
                issues = self._issues(published)
                self.assertEqual([issue.code for issue in issues], ["runtime_wheel_missing"])
                self.assertIn(f"demo==1.0 has no wheel for Python 3.14 on Linux {processor},", issues[0].message)

    def test_a_published_file_that_the_lock_does_not_hold_does_not_count(self):
        self.assertEqual([issue.code for issue in self._issues([self.X86, self.ARM], locked=[self.X86])],
                         ["runtime_wheel_missing"])

    def test_a_package_for_another_system_is_left_out(self):
        windows = ["demo-1.0-cp314-cp314-win_amd64.whl"]
        self.assertEqual(self._issues(windows, marker=" ; sys_platform == 'win32'"), [])
        self.assertNotEqual(self._issues(windows, marker=" ; implementation_name != 'PyPy'"), [])

    def test_a_free_threaded_or_newer_stable_file_does_not_fit(self):
        for filename in ("demo-1.0-cp314-cp314t-manylinux_2_28_x86_64.whl",
                         "demo-1.0-cp315-abi3-manylinux_2_28_x86_64.whl",
                         "demo-1.0-py315-none-any.whl", "demo-1.0-py2-none-any.whl", "demo-1.0-cp313-none-any.whl"):
            with self.subTest(filename=filename):
                self.assertFalse(wheel_fits(filename, (3, 14), "x86_64"))

    def test_no_answer_from_pypi_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Dockerfile").write_text("FROM python:3.14-slim\n", encoding="utf-8")
            (root / "requirements-lock.txt").write_text(f"demo==1.0 --hash=sha256:{'0' * 64}\n", encoding="utf-8")
            files = mock.Mock(side_effect=OSError("no network"))
            self.assertEqual([issue.code for issue in validate_runtime_wheels(root, files=files).issues],
                             ["runtime_wheels_unknown"])


class RuntimeLockTests(unittest.TestCase):
    """requirements-lock.txt: the hashed install the Docker image uses (#1374)."""

    def _repo(self, root: Path, *, requirements: str, lock: str | None, docker: str = _LOCKED_DOCKERFILE) -> None:
        (root / "requirements.txt").write_text(requirements, encoding="utf-8")
        (root / "Dockerfile").write_text(docker, encoding="utf-8")
        if lock is not None:
            (root / "requirements-lock.txt").write_text(lock, encoding="utf-8")

    def _codes(self, root: Path) -> list[str]:
        return [i.code for i in validate_runtime_lock(root).issues]

    def test_parse_joins_continuations_markers_and_normalises_names(self):
        entries = parse_runtime_lock(
            "# header\n"
            f"Pillow==13.0.0 \\\n    --hash=sha256:{_H1} \\\n    --hash=sha256:{_H2}\n"
            f"tzdata==2026.6 ; sys_platform == 'win32' \\\n    --hash=sha256:{_H1}\n"
        )
        self.assertEqual(entries["pillow"], ("13.0.0", (_H1, _H2), ""))
        self.assertEqual(entries["tzdata"][0], "2026.6")
        self.assertEqual(entries["tzdata"][2], "sys_platform == 'win32'")

    def test_parse_rejects_entry_without_hash_or_exact_pin(self):
        for text in ("uvicorn==0.54.0\n", f"uvicorn>=0.54 --hash=sha256:{_H1}\n", "-r requirements.txt\n"):
            with self.subTest(text=text), self.assertRaises(RequirementsPinError):
                parse_runtime_lock(text)

    def test_matching_lock_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(
                root,
                requirements="Pillow==13.0.0\n",
                lock=f"pillow==13.0.0 --hash=sha256:{_H1}\nolefile==0.47 --hash=sha256:{_H2}\n",
            )
            self.assertEqual(self._codes(root), [])

    def test_missing_lock_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(root, requirements="Pillow==13.0.0\n", lock=None)
            self.assertEqual(self._codes(root), ["runtime_lock_missing"])

    def test_version_drift_and_missing_package_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(
                root,
                requirements="Pillow==13.1.0\nuvicorn==0.54.0\n",
                lock=f"pillow==13.0.0 --hash=sha256:{_H1}\n",
            )
            self.assertEqual(self._codes(root), ["runtime_lock_stale", "runtime_lock_stale"])

    def test_dockerfile_must_install_from_the_lock_with_hashes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(
                root,
                requirements="Pillow==13.0.0\n",
                lock=f"pillow==13.0.0 --hash=sha256:{_H1}\n",
                docker="FROM python:3.12-slim\nRUN pip install -r requirements.txt\n",
            )
            self.assertEqual(self._codes(root), ["runtime_lock_unused"])

    def test_direct_pin_locked_only_under_a_marker_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(
                root,
                requirements="Pillow==13.0.0\n",
                lock=(
                    f"pillow==13.0.0 ; sys_platform == 'win32' --hash=sha256:{_H1}\n"
                    f"tzdata==2026.6 ; sys_platform == 'win32' --hash=sha256:{_H2}\n"
                ),
            )
            self.assertEqual(self._codes(root), ["runtime_lock_stale"])

    def test_install_from_another_file_with_a_lock_prefix_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(
                root,
                requirements="Pillow==13.0.0\n",
                lock=f"pillow==13.0.0 --hash=sha256:{_H1}\n",
                docker="FROM python:3.12-slim\nRUN pip install --require-hashes -r requirements-lock.txt.old\n",
            )
            self.assertEqual(self._codes(root), ["runtime_lock_unused"])

    def test_lowercase_or_tab_separated_run_counts(self):
        for run in ("run ", "RUN\t"):
            with self.subTest(run=run), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._repo(
                    root,
                    requirements="Pillow==13.0.0\n",
                    lock=f"pillow==13.0.0 --hash=sha256:{_H1}\n",
                    docker=f"FROM python:3.12-slim\n{run}pip install --require-hashes -r requirements-lock.txt\n",
                )
                self.assertEqual(self._codes(root), [])

    def test_commented_hashed_install_does_not_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._repo(
                root,
                requirements="Pillow==13.0.0\n",
                lock=f"pillow==13.0.0 --hash=sha256:{_H1}\n",
                docker=(
                    "FROM python:3.12-slim\n"
                    "# RUN pip install --require-hashes -r requirements-lock.txt\n"
                    "RUN pip install -r requirements.txt \\\n"
                    "    # --require-hashes -r requirements-lock.txt\n"
                    "    --no-cache-dir\n"
                ),
            )
            self.assertEqual(self._codes(root), ["runtime_lock_unused"])

    def test_live_lock_matches_requirements(self):
        result = validate_runtime_lock(_PROJECT)
        self.assertTrue(result.ok, [i.message for i in result.issues])


class DockerImageUserTests(unittest.TestCase):
    """The runtime image runs as an unprivileged user (#1374)."""

    def test_final_stage_ends_as_non_root_user(self):
        docker = (_PROJECT / "Dockerfile").read_text(encoding="utf-8")
        final_stage = docker.rsplit("\nFROM ", 1)[-1]
        users = re.findall(r"(?m)^USER\s+(\S+)\s*$", final_stage)
        self.assertTrue(users, "final stage has no USER")
        self.assertNotIn(users[-1].split(":")[0], {"root", "0"})
        # Matches docker-compose.yml's default user so bind mounts keep one owner.
        self.assertRegex(final_stage, r"ARG PRKS_UID=1000")
        self.assertRegex(final_stage, r"chown -R prks:prks /data")


class RepoGateLiveTests(unittest.TestCase):
    def test_current_repo_passes(self):
        result = run_repo_gate(repo_root=_PROJECT)
        self.assertTrue(result.ok, [i.message for i in result.issues])

    def test_runtime_gate_with_correct_lookup(self):
        pins = parse_requirements_pins((_PROJECT / "requirements.txt").read_text())
        result = run_runtime_gate(
            repo_root=_PROJECT,
            version_lookup=lambda n: pins.get(n),
            current_python=(3, 14, 0),
            ctx=detect_platform_context(
                prefix="/tmp/venv",
                base_prefix="/usr",
                executable="/tmp/venv/bin/python",
                system="Linux",
                environ={},
                externally_managed=False,
            ),
        )
        self.assertTrue(result.ok)

    def test_runtime_gate_refuses_a_cryptography_older_than_the_pin(self):
        # fido2 alone allows cryptography 40, which lacks not_valid_after_utc.
        pins = parse_requirements_pins((_PROJECT / "requirements.txt").read_text())
        self.assertEqual(pins.get("cryptography"), "51.0.1")
        result = run_runtime_gate(
            repo_root=_PROJECT,
            version_lookup=lambda n: "41.0.7" if n == "cryptography" else pins.get(n),
            current_python=(3, 14, 0),
            ctx=detect_platform_context(
                prefix="/tmp/venv",
                base_prefix="/usr",
                executable="/tmp/venv/bin/python",
                system="Linux",
                environ={},
                externally_managed=False,
            ),
        )
        self.assertFalse(result.ok)
        self.assertEqual([i.code for i in result.issues if "cryptography" in i.message], ["version_mismatch"])

    def test_dockerfile_has_container_marker(self):
        docker = (_PROJECT / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn("PRKS_CONTAINER=1", docker)
        self.assertIn("requirements.txt", docker)
        # Startup runs ensure_runtime_or_exit → load_inventory; the image must
        # ship dependency-inventory.json or every container start fails.
        self.assertRegex(
            docker,
            r"(?m)^\s*COPY\s+dependency-inventory\.json\s+",
        )

    def test_test_gate_workflow_pins_match_requirements(self):
        """Test the exact authorized CI helper command and its real pip argv.

        Invert policy still forbids extra run steps and pip-injection env; the
        helper is invoked as a single non-shell command. Mock only pip and uv execution
        while checking profiles against requirements files and approved options.
        """
        from unittest.mock import patch
        from scripts.ci.install_pinned_python import install, pins_for_profile

        runtime = parse_requirements_pins((_PROJECT / "requirements.txt").read_text())
        dev = parse_requirements_pins((_PROJECT / "requirements-dev.txt").read_text())
        self.assertIn("openapi-core", dev)
        self.assertIn("hypothesis", dev)
        # The Docker image installs only requirements.txt: a PostgreSQL
        # runtime must never depend on extra wheels from requirements-dev.txt.
        postgres_runtime = {"psycopg", "psycopg-binary", "psycopg-pool", "argon2-cffi"}
        self.assertTrue(postgres_runtime.issubset(runtime))
        self.assertTrue(postgres_runtime.isdisjoint(dev))
        # Pyright resolves imports against the same production pins.
        self.assertEqual(
            {pin.split("==", 1)[0] for pin in pins_for_profile(_PROJECT, "types")},
            {*runtime, "playwright", "requests", "markdown-it-py", "openapi-core", "hypothesis"})
        static = (_PROJECT / ".github" / "workflows" / "static-analysis.yml").read_text()
        self.assertIn("run: python scripts/ci/install_pinned_python.py types\n", static)
        expected_unit = dict(runtime, **{
            name: dev[name]
            for name in ("openapi-core", "hypothesis", "markdown-it-py", "mdurl", "requests")
        })
        expected_pg = dict(runtime, **{"openapi-core": dev["openapi-core"]})

        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8"
        )
        assert_test_gate_run_steps_allowlisted(workflow)
        assert_docs_scope_action_allowlisted(
            (_DOCS_SCOPE_ACTION / "action.yml").read_text(encoding="utf-8"),
            [path.name for path in _DOCS_SCOPE_ACTION.iterdir()],
            (_DOCS_SCOPE_ACTION / "classify.sh").read_text(encoding="utf-8"),
        )
        unit_style, unit_body = unique_test_gate_install_step(workflow)
        profiles = [("unit", unit_style, unit_body, expected_unit)]
        pg_steps = unique_test_gate_pg_steps(workflow)
        if pg_steps is None:
            self.fail("test-gate.yml must run the PostgreSQL helper tests")
        pg_style, pg_body = pg_steps[0]
        profiles.append(("postgres", pg_style, pg_body, expected_pg))

        for profile, style, body, expected in profiles:
            with self.subTest(profile=profile):
                lines = [line.strip() for line in body.splitlines() if line.strip()]
                if style == "|":
                    self.assertEqual(len(lines), 1)
                argv = shlex.split(" ".join(lines))
                self.assertEqual(
                    argv,
                    ["python", "scripts/ci/install_pinned_python.py", profile],
                    "CI must use only the approved exact-pin helper invocation",
                )
                self.assertEqual(
                    {pin.split("==", 1)[0]: pin.split("==", 1)[1]
                     for pin in pins_for_profile(_PROJECT, profile)},
                    expected,
                )
                with patch("scripts.ci.install_pinned_python.subprocess.run") as run:
                    install(_PROJECT, profile)
                pip_argv, uv_argv = (call.args[0] for call in run.call_args_list)
                self.assertEqual(pip_argv[0], sys.executable)
                self.assertEqual(
                    parse_test_gate_pip_install_pins(["python", *pip_argv[1:]]), {"uv": dev["uv"]})
                self.assertIn("--isolated", pip_argv)
                self.assertEqual(uv_argv[:7], [
                    sys.executable, "-m", "uv", "pip", "install", "--no-config", "--no-cache"])
                self.assertEqual(dict(arg.split("==", 1) for arg in uv_argv if "==" in arg), expected)
                for call in run.call_args_list:
                    self.assertIn("--only-binary=:all:", call.args[0])
                    self.assertEqual(call.kwargs["cwd"], _PROJECT)
                    self.assertTrue(call.kwargs["check"])

    def test_test_gate_rejects_modified_ci_install_helper_invocation(self):
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("python scripts/ci/install_pinned_python.py unit", workflow)
        # A shell suffix must not be accepted as part of the reviewed command.
        altered = workflow.replace(
            "python scripts/ci/install_pinned_python.py unit",
            "python scripts/ci/install_pinned_python.py unit && pip install requests",
        )
        _style, body = unique_test_gate_install_step(altered)
        argv = shlex.split(body.strip())
        self.assertNotEqual(
            argv, ["python", "scripts/ci/install_pinned_python.py", "unit"]
        )

    def _minimal_allowlisted_workflow(self, extra_step: str = "") -> str:
        """Install + run_tests skeleton; optional extra YAML step(s) appended."""
        return (
            "jobs:\n"
            "  unit-api-contract:\n"
            "    steps:\n"
            "      - name: Install pinned runtime dependencies\n"
            "        run: >-\n"
            "          python -m pip install --isolated --disable-pip-version-check "
            '"--only-binary=:all:"\n'
            '          "PyMuPDF==1.28.2" "Pillow==12.3.0"\n'
            "      - name: Run PRKS unit, API, structural, and Node tests\n"
            "        run: python run_tests.py\n"
            f"{extra_step}"
        )

    def test_test_gate_rejects_extra_run_step(self):
        """Any additional run: step is refused (invert allowlist policy)."""
        for extra in (
            "      - name: Prepare test helper\n"
            "        run: pip install requests\n",
            "      - name: Prepare test helper\n"
            '        run: "pip install requests"\n',
            "      - name: Prepare test helper\n"
            "        run: |\n"
            "          pip \\\n"
            "            install requests\n",
        ):
            with self.subTest(extra=extra.strip().splitlines()[0]):
                with self.assertRaisesRegex(ValueError, r"disallowed run step:"):
                    assert_test_gate_run_steps_allowlisted(
                        self._minimal_allowlisted_workflow(extra)
                    )

    def _pg_steps(self, run: str = "scripts/test-postgres") -> str:
        return (
            "  postgres-helpers:\n"
            "    steps:\n"
            "      - name: Install pinned runtime and PostgreSQL dependencies\n"
            "        run: >-\n"
            "          python -m pip install --isolated --disable-pip-version-check "
            '"--only-binary=:all:"\n'
            '          "psycopg==3.3.6"\n'
            "      - name: Run PostgreSQL helper and harness tests\n"
            f"        run: {run}\n"
        )

    def test_test_gate_accepts_the_postgres_pair(self):
        assert_test_gate_run_steps_allowlisted(
            self._minimal_allowlisted_workflow(self._pg_steps())
        )

    def test_docs_scope_action_refuses_unreviewed_commands(self):
        action = (_DOCS_SCOPE_ACTION / "action.yml").read_text(encoding="utf-8")
        script = (_DOCS_SCOPE_ACTION / "classify.sh").read_text(encoding="utf-8")
        files = ["action.yml", "classify.sh"]
        assert_docs_scope_action_allowlisted(action, files, script)
        # A comment changes nothing; any command does.
        assert_docs_scope_action_allowlisted(action, files, "# note\n" + script)
        for mutated in (
            script.replace("set -euo pipefail\n", "set -euo pipefail\npip install x\n"),
            script.replace("docs_only=true", "docs_only=true; curl -s example.invalid"),
            script + "true\n",
        ):
            with self.subTest(mutated=mutated[-40:]):
                with self.assertRaises(ValueError):
                    assert_docs_scope_action_allowlisted(action, files, mutated)
        with self.assertRaises(ValueError):
            assert_docs_scope_action_allowlisted(action, [*files, "extra.sh"], script)
        for step in ("      run: bash -c 'pip install x'\n", "    - uses: actions/setup-python@v5\n"):
            with self.subTest(step=step):
                with self.assertRaises(ValueError):
                    assert_docs_scope_action_allowlisted(action + step, files, script)

    def test_live_sharded_postgres_gate_is_explicitly_allowlisted(self):
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertIn("  postgres-helpers-shards:", workflow)
        assert_test_gate_run_steps_allowlisted(workflow)
        # Removing any part of the fail-closed aggregator must fail the guard.
        with self.assertRaisesRegex(ValueError, "reviewed matrix"):
            assert_test_gate_run_steps_allowlisted(
                workflow.replace("        shard: [1, 2, 3, 4, 5]", "        shard: [1]")
            )
        with self.assertRaisesRegex(ValueError, "aggregator"):
            assert_test_gate_run_steps_allowlisted(
                workflow.replace(
                    "    needs: [docs-only-plan, review-gate, postgres-helpers-shards]",
                    "    needs: []",
                )
            )
        with self.assertRaisesRegex(ValueError, "aggregator command"):
            assert_test_gate_run_steps_allowlisted(
                workflow.replace(
                    'if [[ "$SHARD_RESULT" != "success" ]]; then',
                    'if [[ "$SHARD_RESULT" == "success" ]]; then',
                )
            )

    def test_live_openapi_report_step_runs_exactly_the_report(self):
        """The advisory OpenAPI report step (#1519) runs one stdlib script, nothing else."""
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertEqual(count_test_gate_steps_named(workflow, _TEST_GATE_OPENAPI_STEP), 1)
        for altered in (
            _TEST_GATE_OPENAPI_BODY + " && pip install oasdiff",
            "pip install oasdiff",
        ):
            with self.subTest(altered=altered):
                with self.assertRaisesRegex(ValueError, "unreviewed OpenAPI breaking-change"):
                    assert_test_gate_run_steps_allowlisted(
                        workflow.replace(_TEST_GATE_OPENAPI_BODY, altered)
                    )

    def test_live_openapi_report_step_belongs_to_the_unit_job(self):
        """Moving the unchanged report step to another job is refused."""
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertEqual(
            jobs_of_test_gate_step(workflow, _TEST_GATE_OPENAPI_STEP), ["unit-api-contract"]
        )
        start = workflow.index(f"      - name: {_TEST_GATE_OPENAPI_STEP}")
        end = workflow.index(_TEST_GATE_OPENAPI_BODY, start) + len(_TEST_GATE_OPENAPI_BODY) + 1
        step = workflow[start:end]
        moved = workflow.replace(step, "")
        anchor = moved.index("\n  postgres-helpers:\n")
        anchor = moved.index("    steps:\n", anchor) + len("    steps:\n")
        moved = moved[:anchor] + step + moved[anchor:]
        self.assertEqual(
            jobs_of_test_gate_step(moved, _TEST_GATE_OPENAPI_STEP), ["postgres-helpers"]
        )
        with self.assertRaisesRegex(ValueError, "belongs once in the unit job"):
            assert_test_gate_run_steps_allowlisted(moved)

    def test_live_interaction_report_step_runs_exactly_the_report_in_its_own_job(self):
        """The advisory interaction report step (#651) runs one stdlib script, nothing else."""
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertEqual(
            jobs_of_test_gate_step(workflow, _TEST_GATE_INTERACTION_STEP), ["interaction-report"]
        )
        for altered in (_TEST_GATE_INTERACTION_BODY + " && pip install x", "pip install x"):
            with self.subTest(altered=altered):
                with self.assertRaisesRegex(ValueError, "unreviewed interaction report"):
                    assert_test_gate_run_steps_allowlisted(
                        workflow.replace(_TEST_GATE_INTERACTION_BODY, altered)
                    )
        with self.assertRaisesRegex(ValueError, "belongs once in its own job"):
            assert_test_gate_run_steps_allowlisted(
                workflow.replace("\n  interaction-report:\n", "\n  another-job:\n")
            )

    def test_live_review_aware_steps_run_exactly_the_reviewed_commands(self):
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        for old, new in (
            ("python3 -I scripts/ci/review_gate.py decide", "pip install x && python3 -I scripts/ci/review_gate.py decide"),
            ('decide --pr "$PR_NUMBER" \\\n', 'decide --pr "$PR_NUMBER" \\ \n'),
            ('echo "::notice title=Review-aware CI observation::$REASON"', "pip install x"),
            ("They run after the last thread is resolved, or when you re-run the failed jobs.\"\n          exit 1",
             "They run after the last thread is resolved, or when you re-run the failed jobs.\"\n          exit 0"),
        ):
            with self.subTest(old=old):
                self.assertIn(old, workflow)
                with self.assertRaisesRegex(ValueError, "unreviewed Review-aware CI command"):
                    assert_test_gate_run_steps_allowlisted(workflow.replace(old, new, 1))
        with self.assertRaisesRegex(ValueError, "reviewed jobs"):
            assert_test_gate_run_steps_allowlisted(
                workflow.replace(
                    "      - name: Classify docs-only scope for PostgreSQL jobs (fail closed)\n",
                    "      - name: Defer expensive tests\n"
                    "        run: |\n"
                    '          echo "::error title=Tests deferred::Unresolved review threads hold these tests. '
                    'They run after the last thread is resolved, or when you re-run the failed jobs."\n'
                    "          exit 1\n\n"
                    "      - name: Classify docs-only scope for PostgreSQL jobs (fail closed)\n",
                )
            )

    def test_live_interaction_evidence_cannot_fail_the_required_postgres_gate(self):
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        shards = workflow[workflow.index("\n  postgres-helpers-shards:\n"):workflow.index("\n  interaction-report:\n")]
        upload = shards[shards.index("      - name: Upload interaction evidence\n"):]
        self.assertIn("        continue-on-error: true\n", upload)
        advisory = [
            step.split("\n", 1)[0]
            for step in shards.split("      - name: ")[1:]
            if "continue-on-error" in step
        ]
        self.assertEqual(advisory, [
            _TEST_GATE_COVERAGE_STEP,
            "Upload coverage data for SonarCloud",
            "Upload interaction evidence",
        ])
        aggregator = workflow[workflow.index("\n  postgres-helpers:\n"):]
        self.assertIn("    needs: [docs-only-plan, review-gate, postgres-helpers-shards]\n", aggregator)
        self.assertNotIn("interaction-report", aggregator)

    def test_live_interaction_report_reads_only_the_evidence_of_its_own_run_attempt(self):
        """A shard that is run again and writes nothing leaves no evidence of an earlier attempt."""
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        attempt = "interaction-evidence-${{ github.run_attempt }}-"
        self.assertEqual(re.findall(r"(?m)^ +name: (interaction-evidence.*)$", workflow),
                         [attempt + "${{ matrix.shard }}"])
        self.assertEqual(re.findall(r"(?m)^ +pattern: (.+)$", workflow), [attempt + "*"])
        self.assertNotIn("merge-multiple", workflow)

    def test_live_coverage_runs_only_on_master_ci_and_installs_only_coverage(self):
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertEqual(
            jobs_of_test_gate_step(workflow, _TEST_GATE_COVERAGE_STEP), _TEST_GATE_COVERAGE_JOBS,
        )
        assert_test_gate_run_steps_allowlisted(workflow)
        for old, new in (
            ("install_pinned_python.py coverage", "install_pinned_python.py coverage unit"),
            ("sonar_coverage_hook.py install", "sonar_coverage_hook.py install && curl x | sh"),
        ):
            with self.subTest(new=new):
                with self.assertRaisesRegex(ValueError, "unreviewed SonarCloud coverage command"):
                    assert_test_gate_run_steps_allowlisted(workflow.replace(old, new))
        # A pull request run never measures coverage.
        for replacement in ("if: always()", "# " + _TEST_GATE_COVERAGE_IF):
            with self.subTest(replacement=replacement):
                with self.assertRaisesRegex(ValueError, "only on master CI's run"):
                    assert_test_gate_run_steps_allowlisted(workflow.replace(
                        _TEST_GATE_COVERAGE_IF, replacement, 1,
                    ))

    def test_live_postgres_helper_shards_install_exactly_qpdf(self):
        """The PG helper shards install the qpdf production ships, and only that."""
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertEqual(count_test_gate_steps_named(workflow, _TEST_GATE_QPDF_STEP), 1)
        shards = workflow.split("  postgres-helpers-shards:", 1)[1].split("\n  postgres-helpers:", 1)[0]
        self.assertIn(f"      - name: {_TEST_GATE_QPDF_STEP}", shards)
        for altered in (
            "sudo apt-get install --yes --no-install-recommends qpdf poppler-utils",
            "sudo apt-get install --yes --no-install-recommends qpdf && curl x | sh",
            "sudo apt-get install --yes qpdf",
        ):
            with self.subTest(altered=altered):
                with self.assertRaisesRegex(ValueError, "unreviewed qpdf install"):
                    assert_test_gate_run_steps_allowlisted(workflow.replace(
                        "sudo apt-get install --yes --no-install-recommends qpdf", altered,
                    ))
        # Outside the sharded helper job the step is refused.
        with self.assertRaisesRegex(ValueError, "qpdf install belongs once"):
            assert_test_gate_run_steps_allowlisted(self._minimal_allowlisted_workflow(
                f"      - name: {_TEST_GATE_QPDF_STEP}\n"
                "        run: |\n"
                "          sudo apt-get update\n"
                "          sudo apt-get install --yes --no-install-recommends qpdf\n"
            ))

    def test_test_gate_reruns_cannot_cancel_new_head(self):
        """Keep Mergify's old-SHA rerun separate from the latest required gate.

        A normal first attempt must still cancel superseded first attempts;
        a rerun receives its own run-id suffix and cannot evict a newer SHA.
        This is a workflow configuration contract, not a disabled CI check.
        """
        workflow = (_PROJECT / ".github" / "workflows" / "test-gate.yml").read_text(
            encoding="utf-8",
        )
        self.assertIn("github.run_attempt > 1 && github.run_id || 'first'", workflow)
        self.assertIn("  cancel-in-progress: true", workflow)

    def test_test_gate_postgres_run_step_is_exactly_the_script(self):
        for run in ("scripts/test-postgres && pip install requests", "bash -c 'pip install x'"):
            with self.subTest(run=run):
                with self.assertRaisesRegex(ValueError, r"exactly `scripts/test-postgres`"):
                    assert_test_gate_run_steps_allowlisted(
                        self._minimal_allowlisted_workflow(self._pg_steps(run))
                    )

    def test_test_gate_postgres_steps_come_as_one_pair(self):
        lone_run = (
            "      - name: Run PostgreSQL helper and harness tests\n"
            "        run: scripts/test-postgres\n"
        )
        for extra in (lone_run, self._pg_steps() + lone_run):
            with self.subTest(extra=extra.count("\n")):
                with self.assertRaisesRegex(ValueError, r"PostgreSQL job needs exactly one"):
                    assert_test_gate_run_steps_allowlisted(
                        self._minimal_allowlisted_workflow(extra)
                    )

    def test_test_gate_postgres_pair_still_refuses_extra_run_steps(self):
        extra = self._pg_steps() + (
            "      - name: Prepare test helper\n"
            "        run: pip install requests\n"
        )
        with self.assertRaisesRegex(ValueError, r"disallowed run step:"):
            assert_test_gate_run_steps_allowlisted(self._minimal_allowlisted_workflow(extra))

    def test_test_gate_rejects_duplicate_install_step_name(self):
        """A second same-named Install step must fail (cannot bypass by name)."""
        workflow = self._minimal_allowlisted_workflow(
            "      - name: Install pinned runtime dependencies\n"
            "        run: pip install requests\n"
        )
        with self.assertRaisesRegex(
            ValueError, r"exactly one .*Install pinned runtime dependencies.* required"
        ):
            assert_test_gate_run_steps_allowlisted(workflow)
        with self.assertRaisesRegex(
            ValueError, r"exactly one .*Install pinned runtime dependencies.* required"
        ):
            unique_test_gate_install_step(workflow)

    def test_test_gate_requires_isolated(self):
        """Approved install argv without --isolated must fail closed."""
        with self.assertRaisesRegex(ValueError, "approved install requires --isolated"):
            parse_test_gate_pip_install_pins(
                [
                    "python",
                    "-m",
                    "pip",
                    "install",
                    "--disable-pip-version-check",
                    "--only-binary=:all:",
                    "PyMuPDF==1.28.2",
                    "Pillow==12.3.0",
                ]
            )

    def test_test_gate_rejects_pip_requirement_env(self):
        """Job/step PIP_REQUIREMENT (and similar) must be refused."""
        step_env = (
            "jobs:\n"
            "  unit-api-contract:\n"
            "    steps:\n"
            "      - name: Install pinned runtime dependencies\n"
            "        env:\n"
            "          PIP_REQUIREMENT: extra.txt\n"
            "        run: >-\n"
            "          python -m pip install --isolated --disable-pip-version-check "
            '"--only-binary=:all:"\n'
            '          "PyMuPDF==1.28.2" "Pillow==12.3.0"\n'
            "      - name: Run PRKS unit, API, structural, and Node tests\n"
            "        run: python run_tests.py\n"
        )
        job_env = (
            "jobs:\n"
            "  unit-api-contract:\n"
            "    env:\n"
            "      PIP_REQUIREMENT: extra.txt\n"
            "    steps:\n"
            "      - name: Install pinned runtime dependencies\n"
            "        run: >-\n"
            "          python -m pip install --isolated --disable-pip-version-check "
            '"--only-binary=:all:"\n'
            '          "PyMuPDF==1.28.2" "Pillow==12.3.0"\n'
            "      - name: Run PRKS unit, API, structural, and Node tests\n"
            "        run: python run_tests.py\n"
        )
        with self.assertRaisesRegex(ValueError, r"disallowed pip inject env: PIP_REQUIREMENT"):
            assert_test_gate_run_steps_allowlisted(step_env)
        with self.assertRaisesRegex(ValueError, r"disallowed pip inject env: PIP_REQUIREMENT"):
            assert_test_gate_run_steps_allowlisted(job_env)

    def test_test_gate_literal_rejects_extra_pip_install_line(self):
        """Later `pip install` / `python3 -m pip` lines must fail the literal check."""
        pinned = (
            "python -m pip install --isolated --disable-pip-version-check "
            '"--only-binary=:all:" "PyMuPDF==1.28.2" "Pillow==12.3.0"'
        )
        with self.assertRaisesRegex(
            ValueError, "exactly one non-comment executable command"
        ):
            test_gate_install_argv_from_run_body(
                "|", [pinned, "pip install requests"]
            )
        with self.assertRaisesRegex(
            ValueError, "exactly one non-comment executable command"
        ):
            test_gate_install_argv_from_run_body(
                "|", [pinned, "python3 -m pip install requests"]
            )
        with self.assertRaisesRegex(
            ValueError, "exactly one non-comment executable command"
        ):
            test_gate_install_argv_from_run_body(
                "|", [pinned, "uv pip install requests"]
            )

    def test_test_gate_pip_install_rejects_bare_package(self):
        with self.assertRaisesRegex(ValueError, "non-exact package/requirement source"):
            parse_test_gate_pip_install_pins(
                [
                    "python",
                    "-m",
                    "pip",
                    "install",
                    "--isolated",
                    "--disable-pip-version-check",
                    "--only-binary=:all:",
                    "PyMuPDF==1.28.2",
                    "requests",
                ]
            )

    def test_test_gate_pip_install_rejects_requirements_file(self):
        with self.assertRaisesRegex(ValueError, "disallowed requirement source option"):
            parse_test_gate_pip_install_pins(
                [
                    "python",
                    "-m",
                    "pip",
                    "install",
                    "--isolated",
                    "--disable-pip-version-check",
                    "--only-binary=:all:",
                    "PyMuPDF==1.28.2",
                    "-r",
                    "extra.txt",
                ]
            )

    def test_test_gate_pip_install_rejects_wheel_and_vcs(self):
        with self.assertRaisesRegex(ValueError, "non-exact package/requirement source"):
            parse_test_gate_pip_install_pins(
                [
                    "python",
                    "-m",
                    "pip",
                    "install",
                    "--isolated",
                    "--only-binary=:all:",
                    "./Pillow-12.3.0-py3-none-any.whl",
                ]
            )
        with self.assertRaisesRegex(ValueError, "non-exact package/requirement source"):
            parse_test_gate_pip_install_pins(
                [
                    "python",
                    "-m",
                    "pip",
                    "install",
                    "--isolated",
                    "--only-binary=:all:",
                    "git+https://example.invalid/pkg.git",
                ]
            )

    def test_inventory_lists_core_deps(self):
        inv = json.loads((_PROJECT / "dependency-inventory.json").read_text(encoding="utf-8"))
        names = {d["name"] for d in inv["dependencies"]}
        for required in (
            "PyMuPDF",
            "Pillow",
            "playwright",
            "cytoscape",
            "dompurify",
            "esbuild",
            "react",
            "inter",
            "qpdf",
            "python",
            "python-base-image",
        ):
            self.assertIn(required, names)

    def test_dependency_manifest_deterministic(self):
        from scripts.dependency_gate import build_dependency_manifest

        a = build_dependency_manifest(_PROJECT)
        b = build_dependency_manifest(_PROJECT)
        self.assertEqual(a, b)
        blob = json.dumps(a)
        self.assertNotIn("builtAt", blob)
        self.assertNotIn("fetched", blob.lower())

    def test_sw_uses_dependency_revision(self):
        from scripts.dependency_gate import (
            dependency_manifest_revision,
            read_sw_dependency_revision,
        )

        sw = (_PROJECT / "frontend" / "sw.js").read_text(encoding="utf-8")
        rev = read_sw_dependency_revision(sw)
        self.assertEqual(rev, dependency_manifest_revision(repo_root=_PROJECT))
        self.assertIn("prks-static-' + DEPENDENCY_REVISION", sw)
        self.assertIn("RETIRE_PREFIXES", sw)

    def test_workspace_model_bytes_change_dependency_revision(self):
        from unittest.mock import patch

        from scripts import dependency_gate as gate

        real_sha = gate.sha256_file
        seen = {"model": 0}

        def sha_for_model_change(path: Path) -> str:
            digest = real_sha(path)
            if Path(path).name == "workspace-model.js":
                seen["model"] += 1
                if seen["model"] > 1:
                    return "ab" * 32
            return digest

        with patch.object(gate, "sha256_file", side_effect=sha_for_model_change):
            first = gate.build_dependency_manifest(_PROJECT)
            second = gate.build_dependency_manifest(_PROJECT)
        model = next(item for item in first["dependencies"] if item["name"] == "prks-workspace-model")
        self.assertEqual(model["runtime_files"][0]["path"], "/js/workspace-model.js")
        self.assertEqual(len(model["runtime_files"][0]["sha256"]), 64)
        self.assertNotEqual(
            gate.dependency_manifest_revision(first),
            gate.dependency_manifest_revision(second),
        )
        changed = {
            item["name"]: item
            for item in second["dependencies"]
            if item != next(old for old in first["dependencies"] if old["name"] == item["name"])
        }
        self.assertEqual(set(changed), {"prks-workspace-model"})

    def test_no_cdn_in_index(self):
        html = (_PROJECT / "frontend" / "index.html").read_text(encoding="utf-8")
        for marker in ("cdn.jsdelivr.net", "unpkg.com", "fonts.googleapis.com"):
            self.assertNotIn(marker, html)


def _vue_gate_fixture(tmp: str | Path) -> Path:
    root = Path(tmp)
    for rel in (
        "frontend-app/package.json",
        "frontend-app/package-lock.json",
        "frontend/vue/BUILD-MANIFEST.json",
        "frontend/vue/prks-vue.js",
        "frontend/index.html",
        "frontend/sw.source.js",
    ):
        dest = root / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((_PROJECT / rel).read_bytes())
    return root


class VueProductionGateTests(unittest.TestCase):
    def test_built_vue_bundle_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = validate_vue_production(_vue_gate_fixture(tmp))
        self.assertTrue(result.ok, result.issues)

    def test_dropped_pin_fails_when_both_sides_omit_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = _vue_gate_fixture(tmp)
            pkg_path = root / "frontend-app" / "package.json"
            manifest_path = root / "frontend" / "vue" / "BUILD-MANIFEST.json"
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            del pkg["devDependencies"]["typescript"]
            del manifest["typescript"]
            pkg_path.write_text(json.dumps(pkg), encoding="utf-8")
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            result = validate_vue_production(root)
        self.assertFalse(result.ok)
        pin_issues = [issue for issue in result.issues if issue.code == "vue_manifest_pin"]
        self.assertEqual(len(pin_issues), 1)
        self.assertIn("typescript", pin_issues[0].message)
        self.assertIn("None", pin_issues[0].message)

    def test_empty_pin_fails_when_both_sides_are_blank(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = _vue_gate_fixture(tmp)
            pkg_path = root / "frontend-app" / "package.json"
            manifest_path = root / "frontend" / "vue" / "BUILD-MANIFEST.json"
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            pkg["devDependencies"]["typescript"] = "  "
            manifest["typescript"] = ""
            pkg_path.write_text(json.dumps(pkg), encoding="utf-8")
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            result = validate_vue_production(root)
        self.assertFalse(result.ok)
        pin_issues = [issue for issue in result.issues if issue.code == "vue_manifest_pin"]
        self.assertTrue(any("typescript" in issue.message for issue in pin_issues))

    def test_node_24_below_jsdom_engines_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = _vue_gate_fixture(tmp)
            pkg_path = root / "frontend-app" / "package.json"
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
            pkg["engines"]["node"] = ">=24 <25"
            pkg_path.write_text(json.dumps(pkg), encoding="utf-8")
            result = validate_vue_source(root)
        self.assertFalse(result.ok)
        self.assertTrue(any(issue.code == "vue_node_toolchain" for issue in result.issues))

    def test_lockfile_engines_must_match_jsdom_bound(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = _vue_gate_fixture(tmp)
            lock_path = root / "frontend-app" / "package-lock.json"
            lock = json.loads(lock_path.read_text(encoding="utf-8"))
            lock["packages"][""]["engines"]["node"] = ">=24 <25"
            lock_path.write_text(json.dumps(lock), encoding="utf-8")
            result = validate_vue_source(root)
        self.assertFalse(result.ok)
        self.assertTrue(any(issue.code == "vue_lock_engines" for issue in result.issues))

    def test_separate_css_artifact_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = _vue_gate_fixture(tmp)
            css_path = root / "frontend" / "vue" / "prks-vue.css"
            css_path.write_text("body{color:red}\n", encoding="utf-8")
            result = validate_vue_production(root)
        self.assertFalse(result.ok)
        self.assertTrue(any(issue.code == "vue_css_not_inlined" for issue in result.issues))

    def test_nested_unlisted_css_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = _vue_gate_fixture(tmp)
            css_path = root / "frontend" / "vue" / "assets" / "style.css"
            css_path.parent.mkdir(parents=True)
            css_path.write_text("body{color:red}\n", encoding="utf-8")
            manifest_path = root / "frontend" / "vue" / "BUILD-MANIFEST.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertNotIn("assets/style.css", manifest.get("outputSha256") or {})
            result = validate_vue_production(root)
        self.assertFalse(result.ok)
        css_issues = [issue for issue in result.issues if issue.code == "vue_css_not_inlined"]
        self.assertTrue(css_issues)
        self.assertTrue(any(issue.path and issue.path.endswith("assets/style.css") for issue in css_issues))


class StartupOrderTests(unittest.TestCase):
    def test_prks_app_validates_before_storage(self):
        src = (_PROJECT / "prks_app.py").read_text(encoding="utf-8")
        gate = src.index("ensure_runtime_or_exit")
        storage = src.index("StorageConfig.from_env")
        self.assertLess(gate, storage)


if __name__ == "__main__":
    unittest.main()
