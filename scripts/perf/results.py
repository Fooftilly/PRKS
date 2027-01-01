"""Benchmark results: baselines, comparison, and the compact record the weekly report reads.

Light on purpose: the weekly CI report imports this module, so it needs no
server, browser or database packages.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from scripts.ci import perf_signal, timing_record

SCHEMA = "prks-perf-result/v1"
BASELINE_SCHEMA = "prks-perf-baseline/v1"
RECORD_TITLE = "PRKS benchmark record"
RECORD_SCHEMA = "prks-bench-record/v1"
TIERS = ("small", "medium", "large")
BASELINES = Path(__file__).resolve().parent / "baselines"
CONTROLS = ("calibration:cpu:ms", "calibration:sql:ms")
#: The measurement method. Raise it when a scenario changes what it measures: older baselines stop matching.
PROTOCOL = 3


def workload(fixture: Mapping[str, Any], configuration: Mapping[str, Any], protocol: int = PROTOCOL) -> str:
    """A digest of what a tier measured: its fixture shape, the run configuration and the protocol."""
    payload = {"fixture": fixture, "configuration": configuration, "protocol": protocol}
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:12]


def protocol_of(data: Mapping[str, Any]) -> int:
    """The protocol a result was measured with; a result from before the field is protocol 1."""
    return int(data.get("protocol") or 1)


def workload_of(data: Mapping[str, Any], tier: str) -> str:
    return workload(data["fixtures"][tier], data["configuration"], protocol_of(data))


def load_baseline(path: Path) -> dict[str, perf_signal.Stat]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("schema") != BASELINE_SCHEMA:
        raise ValueError(f"{path}: not a {BASELINE_SCHEMA} file")
    return {name: perf_signal.Stat.from_json(stat) for name, stat in (data.get("metrics") or {}).items()}


def load_baselines(folder: Path = BASELINES) -> dict[str, perf_signal.Stat]:
    """Every accepted tier baseline in ``folder``; a tier without a file has none."""
    found: dict[str, perf_signal.Stat] = {}
    for tier in TIERS:
        path = folder / f"{tier}.json"
        if path.exists():
            found.update(load_baseline(path))
    return found


def load_workloads(folder: Path = BASELINES) -> dict[str, str]:
    """Each accepted tier baseline's workload digest; an older baseline without one has ``""``."""
    found: dict[str, str] = {}
    for tier in TIERS:
        path = folder / f"{tier}.json"
        if path.exists():
            found[tier] = str(json.loads(path.read_text(encoding="utf-8")).get("workload") or "")
    return found


def comparable_tiers(measured: Mapping[str, str], workloads: Mapping[str, str]) -> set[str]:
    """Tiers whose measurement and baseline share a workload; any other pair is never compared."""
    return {tier for tier, digest in measured.items() if digest and workloads.get(tier) == digest}


def baseline_path(tier: str) -> Path:
    return BASELINES / f"{tier}.json"


def judged(name: str) -> bool:
    return not name.split(":", 1)[1].startswith("calibration:") and not name.endswith(":kb")


def control_ratio(current: Mapping[str, perf_signal.Stat], reference: Mapping[str, perf_signal.Stat],
                  tier: str) -> float | None:
    ratios = []
    for control in CONTROLS:
        now, then = current.get(f"{tier}:{control}"), reference.get(f"{tier}:{control}")
        if now is not None and then is not None and then.median > 0:
            ratios.append(now.median / then.median)
    return max(ratios) if ratios else None


def compare(current: Mapping[str, perf_signal.Stat], reference: Mapping[str, perf_signal.Stat],
            history: Mapping[str, Sequence[float | None]] | None = None) -> dict[str, perf_signal.Assessment]:
    """Each judged metric against its reference: one the run lacks is missing, one the reference lacks has no baseline."""
    found = {}
    tiers = {name.split(":", 1)[0] for name in reference}
    controls = {tier: control_ratio(current, reference, tier) for tier in tiers}
    for name, ref in sorted(reference.items()):
        # A one-off sample (a cold open, a whole-run growth) is context, not a verdict.
        if not judged(name) or ref.n < perf_signal.DEFAULT_POLICY.min_samples:
            continue
        # Runner speed explains a time, never a count or a size.
        control = controls.get(name.split(":", 1)[0]) if name.endswith("ms") else None
        found[name] = perf_signal.assess(current.get(name), ref, (history or {}).get(name, ()), control=control)
        tail = perf_signal.assess_tail(current.get(name), ref, control=control)
        if tail is not None:
            found[name + perf_signal.TAIL] = tail
    for name in sorted(set(current) - set(reference)):
        if judged(name) and current[name].n >= perf_signal.DEFAULT_POLICY.min_samples:
            found[name] = perf_signal.assess(current[name], None)
    return found


def stats_of(data: Mapping[str, Any]) -> dict[str, perf_signal.Stat]:
    return {name: perf_signal.Stat.from_json(stat) for name, stat in (data.get("metrics") or {}).items()}


def baseline_from(runs: Sequence[Mapping[str, Any]], tier: str, note: str) -> dict[str, Any]:
    """One tier's baseline from one or more complete runs.

    A metric's samples are pooled across runs, so the MAD holds the
    run-to-run spread that one run's samples cannot show. A one-off metric
    stays one sample: it is context, never pooled into a verdict.
    """
    prefix = f"{tier}:"
    last = runs[-1]
    metrics = {}
    for name in sorted(last["metrics"]):
        if not name.startswith(prefix):
            continue
        stats = [run["metrics"][name] for run in runs if name in run["metrics"]]
        if stats[-1]["n"] < perf_signal.DEFAULT_POLICY.min_samples:
            metrics[name] = {k: v for k, v in stats[-1].items() if k != "samples"}
            continue
        pooled = perf_signal.Stat.of(value for stat in stats for value in stat["samples"])
        if pooled is not None:
            metrics[name] = pooled.to_json()
    return {
        "schema": BASELINE_SCHEMA,
        "accepted": last["created"][:10],
        "note": note,
        "identity": last["identity"],
        "runs": [run["identity"]["sha"][:12] for run in runs],
        "configuration": last["configuration"],
        "fixture": last["fixtures"][tier],
        "workload": workload_of(last, tier),
        "metrics": metrics,
    }


#: The names of failed scenarios a record keeps, and what such a name looks like.
MAX_FAILED = 40
_SCENARIO = re.compile(r"[\w:.-]{1,80}", re.ASCII)


def record(data: Mapping[str, Any], tier: str) -> dict[str, Any]:
    """The compact form the weekly report reads back from a notice annotation."""
    prefix = f"{tier}:"
    failed = [failure.split(": ", 1)[0][len(prefix):] for failure in data["failures"] if failure.startswith(prefix)]
    return {"schema": RECORD_SCHEMA, "tier": tier, "sha": data["identity"]["sha"][:12],
            "w": workload_of(data, tier),
            "complete": not failed,
            "f": failed[:MAX_FAILED],
            "m": {name[len(prefix):]: [stat["n"], stat["median"], stat["mad"]]
                  + ([stat["p90"]] if stat.get("p90") is not None else [])
                  for name, stat in sorted(data["metrics"].items()) if name.startswith(prefix)}}


#: Set in each A/B round: a round is a comparison sample, never the week's measurement.
AB_ROUND = "PRKS_BENCH_AB_ROUND"


def emit_records(data: Mapping[str, Any], *, stream: Any = None, environ: Mapping[str, str] = os.environ) -> None:
    if not timing_record.enabled(environ) or environ.get(AB_ROUND):
        return
    out = stream or sys.stdout
    for tier in data["fixtures"]:
        text = json.dumps(record(data, tier), separators=(",", ":"), sort_keys=True)
        out.write(f"::notice title={RECORD_TITLE}::{text}\n")
    out.flush()


def parse_records(annotations: Sequence[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    """Valid benchmark records by tier; a malformed one is left out."""
    found = {}
    for annotation in annotations:
        if annotation.get("title") != RECORD_TITLE:
            continue
        try:
            data = json.loads(str(annotation.get("message") or ""))
            if data.get("schema") != RECORD_SCHEMA or data.get("tier") not in TIERS:
                continue
            metrics = {}
            failed = data.get("f") if isinstance(data.get("f"), list) else []
            for name, values in (data.get("m") or {}).items():
                # One malformed metric is missing; the tier's other metrics still count.
                try:
                    n, median, mad, *tail = values
                    if len(tail) > 1:
                        continue
                    metrics[f"{data['tier']}:{name}"] = perf_signal.Stat.from_json(
                        {"n": n, "median": median, "mad": mad, "p90": tail[0] if tail else None})
                except (ValueError, TypeError, KeyError, OverflowError):
                    continue
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            continue
        found[data["tier"]] = {"sha": str(data.get("sha") or "")[:12], "complete": data.get("complete") is True,
                               "workload": str(data.get("w") or ""), "metrics": metrics,
                               "failed": [name for name in failed[:MAX_FAILED]
                                          if isinstance(name, str) and _SCENARIO.fullmatch(name)]}
    return found


def summary(data: Mapping[str, Any], verdicts: Mapping[str, perf_signal.Assessment],
            other_workload: Sequence[str] = ()) -> str:
    """A short Markdown summary for the job summary and the A/B answer."""
    lines = ["## Application benchmarks", ""]
    lines.append(f"Commit `{data['identity']['sha'][:12]}`, tiers {', '.join(data['fixtures'])}. "
                 + ("All scenarios ran." if data["complete"] else f"**Incomplete: {len(data['failures'])} failures.**"))
    for failure in data["failures"][:10]:
        lines.append(f"- failed: {failure}")
    bad = {name: v for name, v in verdicts.items() if v.status in perf_signal.BAD}
    unknown = {name: v for name, v in verdicts.items() if v.status in perf_signal.UNKNOWN}
    lines += ["", "| Metric | Median | Baseline verdict |", "|---|---:|---|"]
    for name, stat in sorted(data["metrics"].items()):
        verdict = verdicts.get(name)
        label = "-" if verdict is None else verdict.status + (f" x{verdict.ratio:.2f}" if verdict.ratio else "")
        lines.append(f"| {name} | {stat['median']:g} | {label} |")
    lines.append("")
    lines.append(f"{len(bad)} regressed or drifting, {len(unknown)} without a verdict "
                 f"(missing, insufficient, no baseline or infrastructure).")
    if other_workload:
        lines.append(f"Unverified: {', '.join(other_workload)} measured another workload than the accepted baseline "
                     "(fixture, configuration or protocol), so these tiers were not judged.")
    return "\n".join(lines) + "\n"
