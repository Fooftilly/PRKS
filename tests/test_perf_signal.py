"""Advisory performance signals (scripts/ci/perf_signal.py): planted regressions, noise, missing data."""

from __future__ import annotations

import unittest

from scripts.ci import perf_signal as ps

REFERENCE = ps.Stat.of([100, 102, 98, 101, 99, 100, 103])


class StatTests(unittest.TestCase):
    def test_median_and_mad_ignore_non_finite_samples(self):
        stat = ps.Stat.of([3, 1, 2, float("nan"), float("inf")])
        assert stat is not None
        self.assertEqual((stat.n, stat.median, stat.mad), (3, 2, 1))
        self.assertIsNone(stat.p90)
        self.assertIsNone(ps.Stat.of([]))

    def test_the_tail_needs_enough_samples(self):
        stat = ps.Stat.of(range(1, 11))
        assert stat is not None
        self.assertEqual(stat.p90, 9)

    def test_json_round_trip_refuses_impossible_values(self):
        assert REFERENCE is not None
        self.assertEqual(ps.Stat.from_json(REFERENCE.to_json()), REFERENCE)
        for bad in ({"n": 0, "median": 1, "mad": 0}, {"n": 3, "median": -1, "mad": 0},
                    {"n": 3, "median": float("nan"), "mad": 0}, {"n": 12, "median": 1, "mad": 0, "p90": 1e309},
                    {"n": 12, "median": 1, "mad": 0, "p90": -1}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                ps.Stat.from_json(bad)


def _tail(current: ps.Stat | None, reference: ps.Stat | None) -> ps.Assessment:
    verdict = ps.assess_tail(current, reference)
    assert verdict is not None
    return verdict


class AssessTests(unittest.TestCase):
    def test_a_short_reference_gives_no_verdict(self):
        for samples in ([100], [100, 100]):
            short = ps.Stat.of(samples)
            for current in ([100, 100, 100], [140, 140, 140]):
                with self.subTest(reference=samples, current=current):
                    self.assertEqual(ps.assess(ps.Stat.of(current), short).status, ps.INSUFFICIENT)

    def test_the_tail_has_its_own_verdict(self):
        reference = ps.Stat.of([100] * 9 + [105] * 3)
        current = ps.Stat.of([70] * 9 + [200] * 3)
        self.assertEqual(ps.assess(current, reference).status, ps.IMPROVED)
        self.assertEqual(_tail(current, reference).status, ps.REGRESSED)
        self.assertEqual(_tail(ps.Stat.of([70] * 12), reference).status, ps.IMPROVED)
        self.assertEqual(_tail(ps.Stat.of([100] * 12), reference).status, ps.OK)

    def test_a_tail_without_enough_samples_is_never_a_pass(self):
        reference = ps.Stat.of([100] * 9 + [105] * 3)
        self.assertIsNone(ps.assess_tail(ps.Stat.of([100] * 12), ps.Stat.of([100] * 5)))
        self.assertEqual(_tail(ps.Stat.of([100, 100, 100]), reference).status, ps.INSUFFICIENT)
        self.assertEqual(_tail(None, reference).status, ps.MISSING)

    def test_a_tail_finding_survives_a_week_too_short_for_a_tail(self):
        reference = ps.Stat.of([100] * 9 + [105] * 3)
        slow = ps.Stat.of([100] * 9 + [200] * 3)
        state: dict[str, int] = {}
        findings: list[ps.Finding] = []
        for _ in range(2):
            state, findings = ps.advance(state, {"m:p90": _tail(slow, reference)})
        self.assertEqual(findings[0].stage, ps.CONFIRMED)
        state, findings = ps.advance(state, {"m:p90": _tail(ps.Stat.of([100] * 3), reference)})
        self.assertEqual((findings[0].stage, state), (ps.UNVERIFIED, {"m:p90": 2}))
        state, findings = ps.advance(state, {"m:p90": _tail(ps.Stat.of([100] * 12), reference)})
        self.assertEqual((findings[0].stage, state), (ps.RESOLVED, {}))

    def test_a_gap_breaks_a_drift(self):
        self.assertTrue(ps.drifting([100, 104, 108, 112]))
        self.assertFalse(ps.drifting([100, None, 108, 112]))
        self.assertFalse(ps.drifting([100, 104, 108, None]))

    def test_a_planted_regression_is_found(self):
        verdict = ps.assess(ps.Stat.of([130, 131, 129]), REFERENCE)
        self.assertEqual(verdict.status, ps.REGRESSED)
        self.assertAlmostEqual(verdict.ratio or 0.0, 1.3)

    def test_a_change_inside_the_band_is_noise(self):
        self.assertEqual(ps.assess(ps.Stat.of([104, 96, 110]), REFERENCE).status, ps.OK)

    def test_one_slow_outlier_does_not_move_the_median(self):
        self.assertEqual(ps.assess(ps.Stat.of([100, 101, 300]), REFERENCE).status, ps.OK)

    def test_a_noisy_reference_widens_the_band(self):
        noisy = ps.Stat.of([60, 140, 100, 70, 130])
        self.assertEqual(ps.assess(ps.Stat.of([140, 141, 139]), noisy).status, ps.OK)
        self.assertEqual(ps.assess(ps.Stat.of([140, 141, 139]), REFERENCE).status, ps.REGRESSED)

    def test_a_creep_that_the_runner_explains_is_infrastructure(self):
        reference = ps.Stat(5, 100, 10)
        current = ps.Stat(5, 130, 0)
        self.assertEqual(ps.assess(current, reference, [100, 110, 120]).status, ps.DRIFTING)
        self.assertEqual(ps.assess(current, reference, [100, 110, 120], control=1.3).status, ps.INFRASTRUCTURE)

    def test_a_slower_runner_is_infrastructure_not_a_regression(self):
        slow = ps.Stat.of([140, 141, 139])
        self.assertEqual(ps.assess(slow, REFERENCE, control=1.45).status, ps.INFRASTRUCTURE)
        # The control did not move: the code is slower.
        self.assertEqual(ps.assess(slow, REFERENCE, control=1.02).status, ps.REGRESSED)
        # The control rose, but far less than the metric.
        self.assertEqual(ps.assess(ps.Stat.of([200, 201, 199]), REFERENCE, control=1.3).status, ps.REGRESSED)

    def test_missing_short_or_baseline_less_measurements_are_never_a_pass(self):
        self.assertEqual(ps.assess(None, REFERENCE).status, ps.MISSING)
        self.assertEqual(ps.assess(ps.Stat.of([100, 100]), REFERENCE).status, ps.INSUFFICIENT)
        self.assertEqual(ps.assess(ps.Stat.of([100, 100, 100]), None).status, ps.NO_BASELINE)
        for status in (ps.MISSING, ps.INSUFFICIENT, ps.NO_BASELINE, ps.INFRASTRUCTURE):
            self.assertIn(status, ps.UNKNOWN)
            self.assertNotEqual(status, ps.OK)

    def test_a_slow_creep_inside_the_band_is_drifting(self):
        current = ps.Stat.of([112, 112, 112])
        self.assertEqual(ps.assess(current, REFERENCE, [100, 104, 108]).status, ps.DRIFTING)
        # A dip in between is not a creep.
        self.assertEqual(ps.assess(current, REFERENCE, [100, 109, 104]).status, ps.OK)
        # A creep past the band is a regression, history or not.
        self.assertEqual(ps.assess(ps.Stat.of([130, 130, 130]), REFERENCE, [100, 110, 120]).status, ps.REGRESSED)

    def test_an_improvement_is_reported_as_such(self):
        self.assertEqual(ps.assess(ps.Stat.of([60, 61, 59]), REFERENCE).status, ps.IMPROVED)

    def test_lower_is_worse_metrics_turn_the_comparison(self):
        policy = ps.Policy(higher_is_worse=False)
        self.assertEqual(ps.assess(ps.Stat.of([60, 61, 59]), REFERENCE, policy=policy).status, ps.REGRESSED)


class LifecycleTests(unittest.TestCase):
    BAD = ps.Assessment(ps.REGRESSED, 1.3, 0.15)
    GOOD = ps.Assessment(ps.OK, 1.0, 0.15)
    GONE = ps.Assessment(ps.MISSING)
    NOISE = ps.Assessment(ps.INFRASTRUCTURE, 1.4, 0.15)

    def _weeks(self, *weeks):
        state, stages, notified = {}, [], []
        for verdict in weeks:
            state, findings = ps.advance(state, {"m": verdict})
            stages.append(findings[0].stage if findings else None)
            notified.append([finding.metric for finding in ps.notices(findings)])
        return stages, notified

    def test_a_regression_is_suspected_then_confirmed_once_then_persistent(self):
        stages, notified = self._weeks(self.BAD, self.BAD, self.BAD, self.BAD)
        self.assertEqual(stages, [ps.SUSPECTED, ps.CONFIRMED, ps.PERSISTENT, ps.PERSISTENT])
        self.assertEqual(notified, [[], ["m"], [], []])

    def test_one_bad_week_between_good_ones_never_notifies(self):
        stages, notified = self._weeks(self.GOOD, self.BAD, self.GOOD, self.BAD, self.GOOD)
        self.assertEqual(stages, [None, ps.SUSPECTED, ps.RESOLVED, ps.SUSPECTED, ps.RESOLVED])
        self.assertEqual(sum(notified, []), [])

    def test_a_missing_or_noisy_week_neither_confirms_nor_resolves(self):
        stages, notified = self._weeks(self.BAD, self.GONE, self.NOISE, self.BAD)
        self.assertEqual(stages, [ps.SUSPECTED, ps.UNVERIFIED, ps.UNVERIFIED, ps.CONFIRMED])
        self.assertEqual(notified, [[], [], [], ["m"]])

    def test_a_metric_that_disappears_keeps_its_finding(self):
        state, _ = ps.advance({}, {"m": self.BAD})
        state, findings = ps.advance(state, {})
        self.assertEqual(state, {"m": 1})
        self.assertEqual(findings[0].stage, ps.UNVERIFIED)

    def test_a_resolved_regression_that_returns_is_a_new_finding(self):
        stages, notified = self._weeks(self.BAD, self.BAD, self.GOOD, self.BAD, self.BAD)
        self.assertEqual(notified, [[], ["m"], [], [], ["m"]])
        self.assertEqual(stages[2], ps.RESOLVED)


class SameRunnerTests(unittest.TestCase):
    def test_a_consistent_slowdown_is_a_regression(self):
        verdict = ps.same_runner_ab([100, 101, 99, 100, 102], [125, 126, 124, 127, 125])
        self.assertEqual(verdict.status, ps.REGRESSED)

    def test_one_slow_candidate_run_is_not(self):
        verdict = ps.same_runner_ab([100, 101, 99, 100, 102], [100, 101, 99, 100, 400])
        self.assertEqual(verdict.status, ps.OK)

    def test_a_side_without_samples_is_missing(self):
        self.assertEqual(ps.same_runner_ab([], [1, 2, 3]).status, ps.MISSING)
        self.assertEqual(ps.same_runner_ab([1, 2], [1, 2]).status, ps.INSUFFICIENT)

    def test_a_speedup_is_an_improvement(self):
        self.assertEqual(ps.same_runner_ab([100, 101, 99], [70, 71, 69]).status, ps.IMPROVED)


if __name__ == "__main__":
    unittest.main()
