#!/usr/bin/env python3
"""Prove that every Import Linter contract in ``.importlinter`` still fires.

Each contract has one negative fixture, which MUST break it, and one positive
fixture, which MUST keep it. A fixture is a copy of the tracked ``backend/``
tree in a temporary directory with planted modules; the checkout is never
changed.

The negative fixture plants one direct import for every source and forbidden
module pair that ``CONTRACTS`` names, and one indirect chain through
``backend.runtime`` when the contract forbids indirect imports. Each pair and
the chain MUST be reported. So a removed source or forbidden module, an
``ignore_imports`` entry or ``allow_indirect_imports = True`` fails here.
``CONTRACTS`` MUST also equal the configuration, so a removed contract or an
unreviewed option fails even where the fixtures cannot see it.

Run it where the pinned Import Linter is installed
(``python scripts/ci/install_pinned_python.py imports``).
"""
from __future__ import annotations

import argparse
import configparser
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ".importlinter"
RELAY = "backend.runtime._contract_relay"
FIXTURE = "_contract_fixture"
INDIRECT = "_contract_indirect"

_HTTP = ("backend.api", "backend.api_contract", "backend.web", "backend.server")


@dataclass(frozen=True)
class Contract:
    sources: tuple[str, ...]
    forbidden: tuple[str, ...]
    allow_indirect: bool = False
    as_packages: bool = True
    # Planted files that only use allowed imports: path -> source.
    positive: dict[str, str] = field(default_factory=dict)


# The reviewed contracts. Change one only together with ``.importlinter``.
CONTRACTS: dict[str, Contract] = {
    "http-on-top": Contract(
        sources=(
            "backend.domain",
            "backend.db",
            "backend.storage",
            "backend.pdf",
            "backend.media",
            "backend.jobs",
            "backend.sync",
            "backend.library",
        ),
        forbidden=_HTTP,
        positive={
            # exclude_type_checking_imports = True
            f"backend/domain/{FIXTURE}.py": (
                "from typing import TYPE_CHECKING\n"
                "if TYPE_CHECKING:\n"
                "    import backend.web\n"
            ),
            f"backend/api/{FIXTURE}.py": "import backend.web\nimport backend.api_contract\n",
        },
    ),
    "sync-above-domain": Contract(
        sources=(
            "backend.domain",
            "backend.db",
            "backend.storage",
            "backend.pdf",
            "backend.media",
            "backend.jobs",
        ),
        forbidden=("backend.sync",),
        positive={
            f"backend/sync/{FIXTURE}.py": "import backend.domain\nimport backend.db\nimport backend.jobs\n",
        },
    ),
    "db-below-domain": Contract(
        sources=("backend.db",),
        forbidden=(
            "backend.domain",
            "backend.sync",
            "backend.jobs",
            "backend.pdf",
            "backend.media",
            "backend.library",
        ),
        positive={
            f"backend/domain/{FIXTURE}.py": "import backend.db.database\n",
            f"backend/db/{FIXTURE}.py": "import backend.db.errors\n",
        },
    ),
    "controllers-run-no-sql": Contract(
        sources=("backend.api", "backend.web"),
        forbidden=("backend.db.database", "backend.db.migrate", "backend.db.schema_snapshot"),
        allow_indirect=True,
        positive={
            f"backend/api/{FIXTURE}.py": f"import backend.db.errors\nimport backend.domain.{FIXTURE}\n",
            f"backend/domain/{FIXTURE}.py": "import backend.db.database\n",
        },
    ),
    "controllers-skip-db-package": Contract(
        sources=("backend.api", "backend.api.**", "backend.web", "backend.web.**"),
        forbidden=("backend.db",),
        allow_indirect=True,
        as_packages=False,
        positive={
            f"backend/api/{FIXTURE}.py": "import backend.db.errors\n",
            f"backend/web/{FIXTURE}.py": "import backend.db.errors\n",
        },
    ),
}

_KNOWN_KEYS = {
    "name",
    "type",
    "source_modules",
    "forbidden_modules",
    "allow_indirect_imports",
    "as_packages",
}
_ROOT_OPTIONS = {"root_package": "backend", "exclude_type_checking_imports": "True"}


def _modules(value: str) -> tuple[str, ...]:
    return tuple(line.strip() for line in value.splitlines() if line.strip())


def _flag(section: configparser.SectionProxy, key: str, default: bool) -> bool:
    return section.getboolean(key, fallback=default)


def config_mismatches(config_text: str) -> list[str]:
    """Each difference between ``config_text`` and ``CONTRACTS``."""
    parser = configparser.ConfigParser()
    parser.read_string(config_text)
    problems: list[str] = []
    if "importlinter" not in parser:
        return ["the [importlinter] section is missing"]
    root = dict(parser["importlinter"])
    if root != _ROOT_OPTIONS:
        problems.append(f"[importlinter] is {root}, the fixtures expect {_ROOT_OPTIONS}")
    prefix = "importlinter:contract:"
    configured = {name[len(prefix):]: parser[name] for name in parser.sections() if name.startswith(prefix)}
    for missing in sorted(CONTRACTS.keys() - configured.keys()):
        problems.append(f"contract {missing} has fixtures but is not in {CONFIG}")
    for extra in sorted(configured.keys() - CONTRACTS.keys()):
        problems.append(f"contract {extra} has no fixture in CONTRACTS")
    for cid in sorted(CONTRACTS.keys() & configured.keys()):
        section, contract = configured[cid], CONTRACTS[cid]
        unknown = sorted(set(section) - _KNOWN_KEYS)
        if unknown:
            problems.append(f"contract {cid} sets {', '.join(unknown)}, which no fixture covers")
        if section.get("type") != "forbidden":
            problems.append(f"contract {cid} is not a forbidden contract")
        if _modules(section.get("source_modules", "")) != contract.sources:
            problems.append(f"contract {cid} source_modules differ from CONTRACTS")
        if _modules(section.get("forbidden_modules", "")) != contract.forbidden:
            problems.append(f"contract {cid} forbidden_modules differ from CONTRACTS")
        if _flag(section, "allow_indirect_imports", False) != contract.allow_indirect:
            problems.append(f"contract {cid} allow_indirect_imports differs from CONTRACTS")
        if _flag(section, "as_packages", True) != contract.as_packages:
            problems.append(f"contract {cid} as_packages differs from CONTRACTS")
    return problems


def _module_path(tree: Path, module: str) -> Path:
    return tree.joinpath(*module.split("."))


def _plant(tree: Path, source: str, imports: list[str], as_packages: bool) -> str:
    """Add ``imports`` to ``source``; return the module the report names."""
    lines = "".join(f"import {name}\n" for name in imports)
    if source.endswith(".**"):
        target = _module_path(tree, source[:-3]) / f"{FIXTURE}.py"
        reported = f"{source[:-3]}.{FIXTURE}"
    elif _module_path(tree, source).is_dir() and as_packages:
        target = _module_path(tree, source) / f"{FIXTURE}.py"
        reported = f"{source}.{FIXTURE}"
    elif _module_path(tree, source).is_dir():
        # Without as_packages the name covers only the package's own module.
        target = _module_path(tree, source) / "__init__.py"
        reported = source
    else:
        target = _module_path(tree, source).with_suffix(".py")
        reported = source
    with target.open("a", encoding="utf-8") as handle:
        handle.write("\n" + lines)
    return reported


def negative_fixture(tree: Path, contract: Contract) -> list[str]:
    """Plant the forbidden imports; return the lines the report MUST hold."""
    expected: list[str] = []
    for source in contract.sources:
        reported = _plant(tree, source, list(contract.forbidden), contract.as_packages)
        heading = reported if not contract.as_packages else source
        expected.extend(f"{heading} is not allowed to import {name}:" for name in contract.forbidden)
    if not contract.allow_indirect:
        first = contract.forbidden[0]
        (_module_path(tree, RELAY).with_suffix(".py")).write_text(f"import {first}\n", encoding="utf-8")
        package = _module_path(tree, contract.sources[0])
        (package / f"{INDIRECT}.py").write_text(f"import {RELAY}\n", encoding="utf-8")
        expected.append(f"{RELAY} -> {first} (l.1)")
    return expected


def positive_fixture(tree: Path, contract: Contract) -> None:
    for relpath, source in contract.positive.items():
        (tree / relpath).write_text(source, encoding="utf-8")


def copy_backend(root: Path, dest: Path) -> None:
    listed = subprocess.run(  # nosec B603,B607 - fixed git argv
        ["git", "-C", str(root), "ls-files", "-z", "--", "backend"],
        check=True,
        capture_output=True,
    ).stdout.decode("utf-8")
    for relpath in filter(None, listed.split("\0")):
        target = dest / relpath
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / relpath, target)
    shutil.copyfile(root / CONFIG, dest / CONFIG)


def lint(tree: Path, contract_id: str) -> tuple[int, str]:
    env = {**os.environ, "PYTHONPATH": str(tree)}
    done = subprocess.run(  # nosec B603,B607 - fixed argv; the contract id comes from CONTRACTS
        ["lint-imports", "--no-cache", "--no-logo", "--contract", contract_id],
        cwd=tree,
        env=env,
        capture_output=True,
        text=True,
    )
    return done.returncode, done.stdout + done.stderr


def run_fixture(root: Path, contract_id: str, negative: bool) -> list[str]:
    """Problems with one fixture; empty when it behaves as required."""
    contract = CONTRACTS[contract_id]
    with tempfile.TemporaryDirectory(prefix="prks-import-contract-") as tmp:
        tree = Path(tmp)
        copy_backend(root, tree)
        if negative:
            expected = negative_fixture(tree, contract)
        else:
            positive_fixture(tree, contract)
            expected = []
        code, output = lint(tree, contract_id)
    label = f"{contract_id} ({'negative' if negative else 'positive'})"
    if negative:
        if code == 0:
            return [f"{label}: the contract was kept; it MUST break"]
        missing = [line for line in expected if line not in output]
        return [f"{label}: the report does not name {line!r}" for line in missing]
    if code != 0:
        return [f"{label}: the contract broke; it MUST be kept\n{output}"]
    return []


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args(argv)
    root = args.root.resolve()
    problems = config_mismatches((root / CONFIG).read_text(encoding="utf-8"))
    for contract_id in CONTRACTS:
        for negative in (True, False):
            found = run_fixture(root, contract_id, negative)
            state = "FAIL" if found else "ok"
            print(f"{state:4} {contract_id} {'negative' if negative else 'positive'}")
            problems.extend(found)
    for problem in problems:
        print(problem)
    if problems:
        print(f"Import Linter contract fixtures failed: {len(problems)} problem(s)")
        return 1
    print(f"Import Linter contract fixtures: {len(CONTRACTS)} contracts, all fixtures as required")
    return 0


if __name__ == "__main__":
    sys.exit(main())
