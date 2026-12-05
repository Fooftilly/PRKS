#!/usr/bin/env python3
"""Report which changed backend paths the interaction tests verified (#651).

A changed path is a capability when the E2E policy takes it and it is under
``backend/``, or when it is an interaction test module. Its interaction
modules are the ones that kill a planted defect in that path
(``scripts/ci/planted_defects.py``). The status of a capability follows from
the evidence lines the modules wrote (``tests/interaction_evidence.py``):

- ``verified``: each of its modules named its cases and every one passed.
- ``failed``: a case of one of its modules failed.
- ``unverified``: a module did not name its cases, a named case did not run,
  or a test run lost an evidence line.
- ``not covered``: no interaction module kills a planted defect in the path.

The report is advisory and exits 0; a failed case already fails its test job.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

from scripts.ci.docs_only import effective_base  # noqa: E402
from scripts.ci.planted_defects import DEFECTS, Defect  # noqa: E402
from tests.e2e import policy  # noqa: E402
from tests.interaction_evidence import EXPECTED, FAILED, INVALID, PASSED, UNSUPPORTED  # noqa: E402

MODULES = (
    "tests.pg.test_work_delete_contract",
    "tests.pg.test_work_interactions",
    "tests.pg.test_restore_equivalence_contract",
    "tests.pg.test_work_pdf_replace_contract",
)
VERIFIED, UNVERIFIED, NOT_COVERED, MISSING = "verified", "unverified", "not covered", "missing"


def owners(defects: Iterable[Defect]) -> dict[str, list[str]]:
    """Each planted path with the interaction modules that kill a defect in it."""
    found: dict[str, set[str]] = {}
    for defect in defects:
        if defect.test in MODULES and not defect.equivalent:
            found.setdefault(defect.path, set()).add(defect.test)
    return {path: sorted(modules) for path, modules in found.items()}


def read_evidence(root: Path) -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = []
    for path in sorted(root.rglob("*.jsonl")):
        for text in path.read_text(encoding="utf-8").splitlines():
            entry = json.loads(text)
            if not isinstance(entry, dict):
                raise ValueError(f"damaged evidence line in {path.name}")
            if entry.get("outcome") == INVALID:
                lines.append({"outcome": INVALID})
            elif entry.get("outcome") == EXPECTED and {"module", "cases"} <= entry.keys():
                lines += [{"module": entry["module"], "case": case, "outcome": EXPECTED} for case in entry["cases"]]
            elif {"module", "case", "outcome"} <= entry.keys():
                lines.append(entry)
            else:
                raise ValueError(f"damaged evidence line in {path.name}")
    return lines


def _key(case: Mapping[str, Any]) -> str:
    return json.dumps(case, sort_keys=True)


def _status(modules: Sequence[str], executed: Mapping[str, Mapping[str, int]], expected: Mapping[str, Any],
            incomplete: bool) -> str:
    if not modules:
        return NOT_COVERED
    if any(executed.get(module, {}).get(FAILED) for module in modules):
        return FAILED
    if not incomplete and all(expected.get(module) and not executed[module][MISSING] for module in modules):
        return VERIFIED
    return UNVERIFIED


def build(
    changed: Iterable[str], evidence: Iterable[Mapping[str, Any]], defects: Iterable[Defect] = DEFECTS
) -> dict[str, Any]:
    cases: dict[str, dict[str, dict[str, Any]]] = {outcome: {} for outcome in (EXPECTED, PASSED, FAILED, UNSUPPORTED)}
    incomplete = False
    for entry in evidence:
        if entry["outcome"] == INVALID:
            incomplete = True
            continue
        if entry["outcome"] not in cases:
            raise ValueError(f"unknown outcome {entry['outcome']!r}")
        cases[entry["outcome"]].setdefault(entry["module"], {})[_key(entry["case"])] = entry["case"]

    def listed(outcome: str, without: str | None = None) -> list[dict[str, Any]]:
        return [{"module": module, "case": case}
                for module, found in sorted(cases[outcome].items()) for key, case in found.items()
                if without is None or key not in cases[without].get(module, {})]

    missing = [entry for entry in listed(EXPECTED, without=PASSED)
               if _key(entry["case"]) not in cases[FAILED].get(entry["module"], {})]
    executed = {
        module: {PASSED: len(cases[PASSED].get(module, {}).keys() - cases[FAILED].get(module, {}).keys()),
                 FAILED: len(cases[FAILED].get(module, {})),
                 MISSING: sum(entry["module"] == module for entry in missing)}
        for module in sorted(cases[EXPECTED].keys() | cases[PASSED].keys() | cases[FAILED].keys())}
    failures, unsupported, expected = listed(FAILED), listed(UNSUPPORTED), cases[EXPECTED]

    owned = owners(defects)
    own_file = {module.replace(".", "/") + ".py": [module] for module in MODULES}
    capabilities = []
    for path in sorted(set(changed)):
        classified = policy.classify_affected_path(path)
        if path in own_file:
            modules, features = own_file[path], []
        elif path.startswith("backend/") and not classified["skip"]:
            modules = owned.get(path, [])
            features = [] if classified["unmapped"] else classified["features"]
        else:
            continue
        capabilities.append(
            {"path": path, "features": features, "modules": modules,
             "status": _status(modules, executed, expected, incomplete)}
        )
    return {
        "capabilities": capabilities,
        "executed": executed,
        "failures": failures,
        "incomplete": incomplete,
        "missing": missing,
        "unsupported": unsupported,
    }


def render(report: Mapping[str, Any]) -> str:
    out = ["## Interaction tests", ""]
    if not report["capabilities"]:
        out.append("No backend path changed. The interaction tests do not apply.")
    else:
        out += ["| Changed path | Status | Interaction modules | Features |", "| --- | --- | --- | --- |"]
        for entry in report["capabilities"]:
            modules = ", ".join(f"`{name}`" for name in entry["modules"]) or "none"
            features = ", ".join(entry["features"]) or "-"
            out.append(f"| `{entry['path']}` | {entry['status']} | {modules} | {features} |")
        out += [
            "",
            "`unverified`: a case of the module did not run. "
            "`not covered`: no interaction module kills a planted defect in the path.",
        ]
    if report["incomplete"]:
        out += ["", "A test run lost an evidence line. No path is `verified`."]
    if report["executed"]:
        out += ["", "| Module | Passed cases | Failed cases | Cases that did not run |", "| --- | --- | --- | --- |"]
        for module, count in report["executed"].items():
            out.append(f"| `{module}` | {count[PASSED]} | {count[FAILED]} | {count[MISSING]} |")
    if report["failures"]:
        out += ["", "### Failed cases", ""]
        for failure in report["failures"]:
            case = json.dumps(failure["case"], sort_keys=True)
            out.append(f"- `python -m unittest {failure['module']}`, case `{case}`")
    if report["unsupported"]:
        out += ["", "### Unsupported combinations", ""]
        for entry in report["unsupported"]:
            out.append(f"- `{entry['module']}`: `{json.dumps(entry['case'], sort_keys=True)}`")
    return "\n".join(out) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--base", required=True, help="commit id the change is compared with")
    parser.add_argument("--evidence", required=True, type=Path, help="directory of evidence .jsonl files")
    parser.add_argument("--json", type=Path, help="also write the report as JSON")
    args = parser.parse_args(argv)
    try:
        base = effective_base(REPO, args.base)
        changed = policy.list_changed_paths(REPO, base, include_untracked=False)
        evidence = read_evidence(args.evidence) if args.evidence.is_dir() else []
        report = build(changed, evidence)
        if args.json:
            args.json.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        text = render(report)
    except Exception as exc:  # noqa: BLE001 - advisory: report, never fail
        text = f"## Interaction tests\n\nNot run: {exc}\n"
    sys.stdout.write(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
