#!/usr/bin/env python3
"""Deterministic, complete PostgreSQL helper module partition for CI.

Shards balance the measured seconds of each module in
``pg_module_seconds.json``. A module without a measure counts as the median.
Refresh the measures from the downloaded logs of all shards of several Test
Gate runs: ``cat run*/job*.log | python scripts/ci/pg_test_shards.py --refresh``.
Each module takes the median of the logs that ran it, so one slow runner does
not move it. ``pg_workers.py`` prints each module's time.
"""
import argparse
import json
import re
import statistics
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parents[2] / "tests" / "pg"
SECONDS = Path(__file__).with_name("pg_module_seconds.json")
SHARD = re.compile(r"^([1-9][0-9]*)/([1-9][0-9]*)$")
TIMED = re.compile(r"^(?:\ufeff?\S+Z )?PostgreSQL module (tests\.pg\.[\w.]+) took ([0-9]+\.[0-9]+) s$")


def discover_modules(root=TESTS):
    if not root.is_dir():
        raise ValueError("PostgreSQL tests/pg unavailable")
    paths = sorted(root.rglob("test_*.py"))
    if not paths:
        raise ValueError("No PostgreSQL helper test modules found")
    modules = []
    for path in paths:
        rel = path.relative_to(root).with_suffix("")
        if any(not name.isidentifier() for name in rel.parts):
            raise ValueError("Invalid PostgreSQL test module name")
        modules.append("tests.pg." + ".".join(rel.parts))
    if len(set(modules)) != len(modules):
        raise ValueError("Duplicate PostgreSQL test module")
    return modules


def load_seconds(path=SECONDS):
    seconds = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(seconds, dict) or not all(
            isinstance(value, (int, float)) and value > 0 for value in seconds.values()):
        raise ValueError("Invalid PostgreSQL module seconds")
    return seconds


def shard_modules(modules, index, total, seconds=None):
    if not 1 <= total <= 12 or not 1 <= index <= total:
        raise ValueError("Invalid PostgreSQL shard index/total")
    if len(modules) < total or len(set(modules)) != len(modules):
        raise ValueError("Unshardable PostgreSQL module inventory")
    seconds = load_seconds() if seconds is None else seconds
    known = [seconds[name] for name in modules if name in seconds]
    default = statistics.median(known) if known else 1.0
    cost = {name: seconds.get(name, default) for name in modules}
    loads = [0.0] * total
    shards = [[] for _ in range(total)]
    for name in sorted(modules, key=lambda name: (-cost[name], name)):
        lightest = min(range(total), key=lambda i: (loads[i], i))
        shards[lightest].append(name)
        loads[lightest] += cost[name]
    return sorted(shards[index - 1])


def module_samples(lines):
    """Seconds per module, one sample for each ``PostgreSQL module X took S s`` line."""
    samples = {}
    for line in lines:
        timed = TIMED.match(line.rstrip("\n"))
        if timed is not None:
            samples.setdefault(timed[1], []).append(float(timed[2]))
    return samples


def refresh(lines, path=SECONDS):
    seconds = {name: statistics.median(values) for name, values in module_samples(lines).items()}
    if not seconds:
        raise ValueError("No PostgreSQL test cases in the logs")
    rounded = {name: max(round(value, 1), 0.1) for name, value in sorted(seconds.items())}
    path.write_text(json.dumps(rounded, indent=1) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--shard")
    action.add_argument("--refresh", action="store_true", help="read shard logs from stdin")
    args = parser.parse_args()
    if args.refresh:
        try:
            refresh(sys.stdin)
        except ValueError as exc:
            parser.error(str(exc))
        return
    match = SHARD.fullmatch(args.shard)
    if match is None:
        parser.error("Invalid PostgreSQL shard")
    try:
        result = shard_modules(discover_modules(), int(match[1]), int(match[2]))
    except ValueError as exc:
        parser.error(str(exc))
    if not result:
        parser.error("Empty PostgreSQL test shard")
    for name in result:
        print(name)


if __name__ == "__main__":
    main()
