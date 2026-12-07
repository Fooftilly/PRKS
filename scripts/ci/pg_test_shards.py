#!/usr/bin/env python3
"""Deterministic, complete PostgreSQL helper module partition for CI.

Shards balance the measured seconds of each module in
``pg_module_seconds.json``. A module without a measure counts as the median.
Refresh the measures from the downloaded logs of all shards of several Test
Gate runs: ``cat run*/job*.log | python scripts/ci/pg_test_shards.py --refresh``.
Each module takes the median of the logs that ran it, so one slow runner does
not move it.
"""
import argparse
import datetime
import json
import re
import statistics
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parents[2] / "tests" / "pg"
SECONDS = Path(__file__).with_name("pg_module_seconds.json")
SHARD = re.compile(r"^([1-9][0-9]*)/([1-9][0-9]*)$")
LOG_LINE = re.compile(r"^\ufeff?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{1,6})\d*Z (.*)$")
CASE = re.compile(r"^\w+ \((tests\.pg\.[\w.]+)\.\w+\.\w+\)")
RESULT = re.compile(r"(?:^| \.\.\. )(?:ok|FAIL|ERROR|expected failure|unexpected success|skipped(?: .*)?)$")
RAN = re.compile(r"^Ran \d+ tests? in ")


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


def module_seconds(lines):
    """Seconds per module from timestamped ``unittest -v`` lines.

    A case's time runs from the previous case's result to its own, so a
    module also carries its class setup. A case with a docstring prints its
    name on one line and its result on the next. Output a case writes after
    the `` ... `` prefix pushes its result to a later line. A ``Ran N tests``
    line ends one log; the first case of a log has no measured time.
    """
    return {name: sum(samples) for name, samples in module_samples(lines).items()}


def module_samples(lines):
    """Seconds per module and log, as :func:`module_seconds` measures them.

    A ``Ran N tests`` line ends one log, so each log that ran a module gives
    that module one sample.
    """
    samples = {}
    seconds = {}
    previous = None
    module = None
    for line in lines:
        stamped = LOG_LINE.match(line)
        if stamped is None:
            continue
        if RAN.match(stamped[2]):
            for name, value in seconds.items():
                samples.setdefault(name, []).append(value)
            seconds = {}
            previous = None
            continue
        case = CASE.match(stamped[2])
        if case is not None:
            module = case[1]
        if module is None or RESULT.search(stamped[2].rstrip()) is None:
            continue
        at = datetime.datetime.fromisoformat(stamped[1])
        elapsed = 0.0 if previous is None else (at - previous).total_seconds()
        seconds[module] = seconds.get(module, 0.0) + elapsed
        previous, module = at, None
    for name, value in seconds.items():
        samples.setdefault(name, []).append(value)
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
