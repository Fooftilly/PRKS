"""Advisory performance signals: robust statistics, regression assessment, finding lifecycle.

Both the weekly CI report (``ci_timing.py``) and the application benchmarks
(``scripts/perf/``) judge a metric the same way:

- a metric is a set of samples, reduced to its median and median absolute
  deviation (MAD), never to one run;
- it is compared with an accepted reference baseline, not with last week, so
  a slow creep cannot become the new normal;
- the noise band comes from the reference's own variation, with a floor;
- a control metric measured in the same runs (runner setup, a CPU
  calibration loop) tells a slower machine from slower code;
- a missing, short or failed measurement is never a pass;
- one bad report is ``suspected``; the second in a row is ``confirmed`` and
  notifies once; later ones are ``persistent`` and stay quiet.

Everything here is pure and deterministic, so the tests can plant a
regression, a noisy runner or a missing sample and check the verdict.
"""
from __future__ import annotations

import math
import statistics
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

MISSING = "missing"
INSUFFICIENT = "insufficient"
NO_BASELINE = "no-baseline"
OK = "ok"
IMPROVED = "improved"
REGRESSED = "regressed"
DRIFTING = "drifting"
INFRASTRUCTURE = "infrastructure"
# Verdicts that count towards a regression finding.
BAD = frozenset({REGRESSED, DRIFTING})
# Verdicts that say nothing about the code: they neither advance nor resolve a finding.
UNKNOWN = frozenset({MISSING, INSUFFICIENT, NO_BASELINE, INFRASTRUCTURE})

# Suffix of a metric's tail (p90) verdict, which is judged and tracked apart from its median.
TAIL = ":p90"

SUSPECTED = "suspected"
CONFIRMED = "confirmed"
PERSISTENT = "persistent"
RESOLVED = "resolved"
UNVERIFIED = "unverified"
# Consecutive bad reports before a finding is confirmed and notifies.
CONFIRM_AFTER = 2
# MAD of a normal distribution times this is its standard deviation.
_MAD_TO_SD = 1.4826


@dataclass(frozen=True)
class Policy:
    """How far a metric may move before it is a finding."""

    # The smallest relative change that can be a finding, however quiet the reference.
    floor: float = 0.15
    # Robust standard deviations of the reference that are still noise.
    k: float = 3.0
    min_samples: int = 3
    # A creep: this many consecutive non-decreasing points (history plus now)
    # that together rose at least ``drift_floor`` over the first of them.
    drift_points: int = 4
    drift_floor: float = 0.10
    # Tail latency is judged only when both sides have this many samples.
    tail_samples: int = 10
    higher_is_worse: bool = True


DEFAULT_POLICY = Policy()


@dataclass(frozen=True)
class Stat:
    n: int
    median: float
    mad: float
    p90: float | None = None

    @classmethod
    def of(cls, samples: Iterable[float], tail_samples: int = DEFAULT_POLICY.tail_samples) -> Stat | None:
        values = sorted(float(value) for value in samples if value is not None and math.isfinite(float(value)))
        if not values:
            return None
        median = statistics.median(values)
        mad = statistics.median(abs(value - median) for value in values)
        p90 = values[max(0, math.ceil(0.9 * len(values)) - 1)] if len(values) >= tail_samples else None
        return cls(len(values), median, mad, p90)

    def to_json(self) -> dict[str, Any]:
        found: dict[str, Any] = {"n": self.n, "median": round(self.median, 4), "mad": round(self.mad, 4)}
        if self.p90 is not None:
            found["p90"] = round(self.p90, 4)
        return found

    @classmethod
    def from_json(cls, data: Mapping[str, Any]) -> Stat:
        n, median, mad = int(data["n"]), float(data["median"]), float(data["mad"])
        if n < 1 or median < 0 or mad < 0 or not (math.isfinite(median) and math.isfinite(mad)):
            raise ValueError("a reference statistic needs n >= 1 and finite, non-negative values")
        p90 = None if data.get("p90") is None else float(data["p90"])
        if p90 is not None and (p90 < 0 or not math.isfinite(p90)):
            raise ValueError("a reference p90 must be finite and non-negative")
        return cls(n, median, mad, p90)


@dataclass(frozen=True)
class Assessment:
    status: str
    ratio: float | None = None
    band: float | None = None
    note: str = ""

    @property
    def bad(self) -> bool:
        return self.status in BAD


def noise_band(reference: Stat, policy: Policy = DEFAULT_POLICY) -> float:
    """The relative change the reference's own variation explains."""
    spread = _MAD_TO_SD * reference.mad / reference.median if reference.median > 0 else math.inf
    return max(policy.floor, policy.k * spread)


def assess(current: Stat | None, reference: Stat | None, history: Sequence[float | None] = (), *,
           control: float | None = None, policy: Policy = DEFAULT_POLICY) -> Assessment:
    """One metric's verdict against its accepted reference.

    ``history`` holds earlier report medians, oldest first. ``control`` is the
    current/reference ratio of a metric the code under test cannot change,
    measured in the same runs: when it rose as much as this metric, the
    runner, not the code, was slower.
    """
    if current is None or current.n == 0:
        return Assessment(MISSING, note="no measurement")
    if current.n < policy.min_samples:
        return Assessment(INSUFFICIENT, note=f"{current.n} of {policy.min_samples} samples")
    if reference is None or reference.median <= 0:
        return Assessment(NO_BASELINE, note="no accepted reference")
    if reference.n < policy.min_samples:
        return Assessment(INSUFFICIENT, note=f"reference has {reference.n} of {policy.min_samples} samples")
    band = noise_band(reference, policy)
    ratio = current.median / reference.median
    worse = ratio - 1 if policy.higher_is_worse else 1 - ratio
    slow_runner = control is not None and control - 1 > policy.floor and ratio <= control * (1 + policy.floor)
    if worse > band:
        if slow_runner:
            return Assessment(INFRASTRUCTURE, ratio, band, f"control metric also x{control:.2f}")
        return Assessment(REGRESSED, ratio, band)
    if worse < -band:
        return Assessment(IMPROVED, ratio, band)
    if drifting([*history, current.median], policy):
        if slow_runner:
            return Assessment(INFRASTRUCTURE, ratio, band, f"control metric also x{control:.2f}")
        return Assessment(DRIFTING, ratio, band, f"rose over {policy.drift_points} reports")
    return Assessment(OK, ratio, band)


def assess_tail(current: Stat | None, reference: Stat | None, *, control: float | None = None,
                policy: Policy = DEFAULT_POLICY) -> Assessment | None:
    """The tail's (p90) verdict, kept apart from the median's.

    None when the reference has no tail. A current side too short for a tail
    is insufficient, never a pass, so it cannot resolve a tail finding.
    """
    if reference is None or reference.p90 is None or reference.p90 <= 0 or reference.n < policy.tail_samples:
        return None
    if current is None or current.n == 0:
        return Assessment(MISSING, note="no measurement")
    if current.p90 is None or current.n < policy.tail_samples:
        return Assessment(INSUFFICIENT, note=f"{current.n} of {policy.tail_samples} samples for a tail")
    band = 2 * noise_band(reference, policy)
    ratio = current.p90 / reference.p90
    worse = ratio - 1 if policy.higher_is_worse else 1 - ratio
    if worse > band:
        if control is not None and control - 1 > policy.floor and ratio <= control * (1 + band):
            return Assessment(INFRASTRUCTURE, ratio, band, f"control metric also x{control:.2f}")
        return Assessment(REGRESSED, ratio, band, "p90")
    if worse < -band:
        return Assessment(IMPROVED, ratio, band, "p90")
    return Assessment(OK, ratio, band, "p90")


def drifting(points: Sequence[float | None], policy: Policy = DEFAULT_POLICY) -> bool:
    """The last ``drift_points`` values never improved and together worsened past the floor.

    A gap (None: a report without a usable measurement) breaks the run of points.
    """
    if len(points) < policy.drift_points or any(value is None for value in points[-policy.drift_points:]):
        return False
    tail = [float(value) for value in points[-policy.drift_points:] if value is not None]
    if tail[0] <= 0:
        return False
    steps = zip(tail, tail[1:])
    if policy.higher_is_worse:
        return all(b >= a for a, b in steps) and tail[-1] / tail[0] - 1 >= policy.drift_floor
    return all(b <= a for a, b in steps) and 1 - tail[-1] / tail[0] >= policy.drift_floor


@dataclass(frozen=True)
class Finding:
    metric: str
    stage: str
    assessment: Assessment
    reports: int


def advance(previous: Mapping[str, int], assessments: Mapping[str, Assessment]) -> tuple[dict[str, int], list[Finding]]:
    """The next lifecycle state, and each metric's finding stage.

    ``previous`` maps a metric to its count of consecutive bad reports. An
    unknown verdict (missing, insufficient, infrastructure, no baseline)
    keeps the count: a regression is neither confirmed nor resolved by a
    measurement that did not happen. A metric no longer measured at all
    keeps its count, so its absence cannot clear it.
    """
    state: dict[str, int] = {}
    findings: list[Finding] = []
    for metric in sorted(set(previous) | set(assessments)):
        before = int(previous.get(metric, 0))
        verdict = assessments.get(metric, Assessment(MISSING, note="not measured"))
        if verdict.bad:
            count = before + 1
            stage = SUSPECTED if count < CONFIRM_AFTER else CONFIRMED if count == CONFIRM_AFTER else PERSISTENT
            findings.append(Finding(metric, stage, verdict, count))
            state[metric] = count
        elif verdict.status in UNKNOWN:
            if before:
                findings.append(Finding(metric, UNVERIFIED, verdict, before))
                state[metric] = before
        elif before:
            findings.append(Finding(metric, RESOLVED, verdict, before))
    return state, findings


def notices(findings: Iterable[Finding]) -> list[Finding]:
    """The findings that notify: each regression once, when it is confirmed."""
    return [finding for finding in findings if finding.stage == CONFIRMED]


def same_runner_ab(baseline: Sequence[float], candidate: Sequence[float], *,
                   policy: Policy = DEFAULT_POLICY) -> Assessment:
    """A controlled comparison: alternating baseline and candidate runs on one machine.

    The runs share the machine, so the band is the floor and the spread of
    both sides, and a regression also needs most candidate samples above the
    baseline median: one slow outlier does not make a regression.
    """
    base, cand = Stat.of(baseline), Stat.of(candidate)
    if base is None or cand is None:
        return Assessment(MISSING, note="a side has no samples")
    if min(base.n, cand.n) < policy.min_samples:
        return Assessment(INSUFFICIENT, note=f"{min(base.n, cand.n)} of {policy.min_samples} samples")
    if base.median <= 0:
        return Assessment(NO_BASELINE, note="baseline median is zero")
    spread = max(base.mad / base.median, cand.mad / cand.median if cand.median > 0 else 0.0)
    band = max(policy.floor, policy.k * _MAD_TO_SD * spread / math.sqrt(min(base.n, cand.n)))
    ratio = cand.median / base.median
    above = sum(1 for value in candidate if value > base.median) / cand.n
    worse = ratio - 1 if policy.higher_is_worse else 1 - ratio
    if worse > band and (above if policy.higher_is_worse else 1 - above) > 0.5:
        return Assessment(REGRESSED, ratio, band, f"{above:.0%} of candidate samples above the baseline median")
    if worse < -band:
        return Assessment(IMPROVED, ratio, band)
    return Assessment(OK, ratio, band)
