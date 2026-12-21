"""The performance registry and its request context (no database, no server).

These are the driver-free parts of the diagnostics behind
``/api/diagnostics/performance``: nearest-rank percentiles, bounded samples
and routes, unknown spans, the injected clock, per-request DB timing that
never bleeds between contexts, and the read/write SQL classification. The
route itself is ``tests/pg/test_http_performance.py``.
"""

import contextvars
import os
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.runtime.performance import (
    MAX_ROUTES,
    OTHER_METHOD,
    OTHER_ROUTE,
    SAMPLE_LIMIT,
    PerformanceRegistry,
    begin_request,
    clear_request,
    finish_request,
    percentile_nearest_rank,
    record_db_call,
    reset_registry_for_tests,
    snapshot,
)


class SequenceClock:
    def __init__(self, values):
        self._values = list(values)
        self._i = 0

    def __call__(self):
        if self._i >= len(self._values):
            return self._values[-1] if self._values else 0
        value = self._values[self._i]
        self._i += 1
        return value



class TestPercentileNearestRank(unittest.TestCase):
    def test_known_sample(self):
        samples = [10.0, 20.0, 30.0, 40.0, 50.0]
        self.assertEqual(percentile_nearest_rank(samples, 50.0), 30.0)
        self.assertEqual(percentile_nearest_rank(samples, 95.0), 50.0)
        self.assertIsNone(percentile_nearest_rank([], 50.0))
        self.assertEqual(percentile_nearest_rank([7.0], 95.0), 7.0)


class TestPerformanceRegistry(unittest.TestCase):
    def test_percentiles_from_controlled_durations(self):
        reg = PerformanceRegistry()
        for dur_ns in (10_000_000, 20_000_000, 30_000_000, 40_000_000, 50_000_000):
            reg.finish(
                method="GET",
                route="/api/works",
                duration_ns=dur_ns,
                status=200,
                response_bytes=100,
                db_calls=2,
                db_ns=dur_ns // 2,
                slow_ms=250.0,
            )
        snap = reg.snapshot()
        route = snap["routes"][0]
        self.assertEqual(route["count"], 5)
        self.assertEqual(route["avg_ms"], 30.0)
        self.assertEqual(route["p50_ms"], 30.0)
        self.assertEqual(route["p95_ms"], 50.0)
        self.assertEqual(route["max_ms"], 50.0)
        self.assertEqual(route["db_calls"], 10)
        self.assertEqual(route["db_calls_avg"], 2.0)
        self.assertEqual(route["measured_db_share_percent"], 50.0)

    def test_recent_sample_bounded(self):
        reg = PerformanceRegistry()
        for i in range(300):
            reg.finish(
                method="GET",
                route="/api/works",
                duration_ns=1_000_000 + i,
                status=200,
                response_bytes=1,
                db_calls=0,
                db_ns=0,
                slow_ms=250.0,
            )
        snap = reg.snapshot()
        self.assertEqual(snap["requests"]["total"], 300)
        self.assertEqual(snap["routes"][0]["count"], 300)
        self.assertLessEqual(len(reg._routes[("GET", "/api/works")].samples), SAMPLE_LIMIT)

    def test_route_cardinality_bounded(self):
        reg = PerformanceRegistry()
        for i in range(200):
            reg.finish(
                method="GET",
                route=f"/api/works/{i}",
                duration_ns=1_000_000,
                status=200,
                response_bytes=1,
                db_calls=0,
                db_ns=0,
                slow_ms=250.0,
            )
        snap = reg.snapshot()
        self.assertLessEqual(len(snap["routes"]), MAX_ROUTES + 1)
        self.assertTrue(
            any(row["route"] == "OTHER" for row in snap["routes"]),
            snap["routes"],
        )

    def test_unknown_span_ignored(self):
        reg = PerformanceRegistry()
        reg.add_span("work_secret_title", 5_000_000)
        snap = reg.snapshot()
        self.assertNotIn("work_secret_title", snap["spans"])

    def test_clock_injection_for_request_duration(self):
        clock = SequenceClock([0, 12_500_000])
        prev = reset_registry_for_tests(PerformanceRegistry(clock=clock))
        try:
            begin_request("GET", "/api/folders")
            finish_request()
            clear_request()
            snap = snapshot()
            route = next(r for r in snap["routes"] if r["route"] == "/api/folders")
            self.assertEqual(route["avg_ms"], 12.5)
            self.assertEqual(route["max_ms"], 12.5)
        finally:
            reset_registry_for_tests(prev)
            clear_request()


class ScheduledLock:
    """The registry's lock, with a hook that runs in each caller before it acquires."""

    def __init__(self, lock, before_acquire):
        self._lock = lock
        self._before_acquire = before_acquire

    def __enter__(self):
        self._before_acquire()
        self._lock.acquire()

    def __exit__(self, *exc_info):
        self._lock.release()


class TestConcurrentRouteCap(unittest.TestCase):
    OTHER = (OTHER_METHOD, OTHER_ROUTE)

    def setUp(self):
        self.reg = PerformanceRegistry()

    def finish(self, route):
        self.reg.finish(
            method="GET",
            route=route,
            duration_ns=1_000_000,
            status=200,
            response_bytes=1,
            db_calls=0,
            db_ns=0,
            slow_ms=250.0,
        )

    def fill(self, count):
        for i in range(count):
            self.finish(f"/seed/{i}")

    def run_together(self, *calls):
        """Run each call in its own thread; none takes the lock until all have reached it."""
        # The timeout only turns a call that never reaches the lock into a failure.
        barrier = threading.Barrier(len(calls), timeout=30)
        lock = ScheduledLock(self.reg._lock, barrier.wait)
        with mock.patch.object(self.reg, "_lock", lock):
            with ThreadPoolExecutor(max_workers=len(calls)) as pool:
                futures = [pool.submit(call) for call in calls]
                return [future.result() for future in futures]

    def finish_together(self, routes):
        self.run_together(*(lambda route=route: self.finish(route) for route in routes))

    def counts(self, snap=None):
        """Request count per bucket, after checking that each request is in exactly one."""
        snap = snap or self.reg.snapshot()
        counts = {(row["method"], row["route"]): row["count"] for row in snap["routes"]}
        self.assertEqual(len(counts), len(snap["routes"]))
        self.assertEqual(sum(counts.values()), snap["requests"]["total"])
        return counts

    def named(self, counts):
        return set(counts) - {self.OTHER}

    def test_two_new_routes_compete_for_the_last_named_bucket(self):
        self.fill(MAX_ROUTES - 1)
        self.finish_together(["/new/a", "/new/b"])
        counts = self.counts()
        self.assertEqual(len(self.named(counts)), MAX_ROUTES)
        self.assertEqual(len(self.named(counts) & {("GET", "/new/a"), ("GET", "/new/b")}), 1)
        self.assertEqual(counts.get(self.OTHER), 1)
        self.assertEqual(sum(counts.values()), MAX_ROUTES + 1)

    def test_burst_of_new_routes_overflows_to_other(self):
        free, burst = 3, 24
        self.fill(MAX_ROUTES - free)
        self.finish_together([f"/new/{i}" for i in range(burst)])
        counts = self.counts()
        self.assertEqual(len(self.named(counts)), MAX_ROUTES)
        self.assertEqual(counts.get(self.OTHER), burst - free)
        self.assertEqual(sum(counts.values()), MAX_ROUTES - free + burst)

    def test_existing_routes_keep_their_buckets_during_a_burst(self):
        self.fill(MAX_ROUTES - 1)
        self.finish_together(["/seed/0", "/seed/0", "/seed/1", "/new/a", "/new/b", "/new/c"])
        counts = self.counts()
        self.assertEqual(counts[("GET", "/seed/0")], 3)
        self.assertEqual(counts[("GET", "/seed/1")], 2)
        self.assertEqual(len(self.named(counts)), MAX_ROUTES)
        self.assertEqual(counts.get(self.OTHER), 2)

    def test_one_new_route_requested_twice_takes_one_bucket(self):
        self.fill(MAX_ROUTES - 1)
        self.finish_together(["/new/a", "/new/a"])
        counts = self.counts()
        self.assertEqual(counts[("GET", "/new/a")], 2)
        self.assertEqual(len(counts), MAX_ROUTES)

    def test_snapshots_during_a_burst_are_consistent(self):
        self.fill(MAX_ROUTES - 1)
        finishes = [lambda i=i: self.finish(f"/new/{i}") for i in range(8)]
        results = self.run_together(*finishes, *[self.reg.snapshot] * 4)
        for snap in [*results[len(finishes):], self.reg.snapshot()]:
            self.assertLessEqual(len(self.named(self.counts(snap))), MAX_ROUTES)
        self.assertEqual(self.reg.snapshot()["requests"]["total"], MAX_ROUTES - 1 + len(finishes))

    def test_reset_before_a_waiting_request_frees_the_named_buckets(self):
        self.fill(MAX_ROUTES)
        resets = [self.reg.reset]

        def reset_once():
            if resets:
                resets.pop()()

        with mock.patch.object(self.reg, "_lock", ScheduledLock(self.reg._lock, reset_once)):
            self.finish("/new/a")
        self.assertEqual(self.counts(), {("GET", "/new/a"): 1})

    def test_cap_applies_again_after_reset(self):
        self.fill(MAX_ROUTES + 1)
        self.reg.reset()
        self.assertEqual(self.counts(), {})
        self.fill(MAX_ROUTES - 1)
        self.finish_together(["/new/a", "/new/b"])
        counts = self.counts()
        self.assertEqual(len(self.named(counts)), MAX_ROUTES)
        self.assertEqual(counts.get(self.OTHER), 1)


class TestContextIsolation(unittest.TestCase):
    def test_db_timing_does_not_bleed(self):
        prev = reset_registry_for_tests(PerformanceRegistry())
        try:
            ctx_a = contextvars.copy_context()
            ctx_b = contextvars.copy_context()
            ctx_a.run(lambda: begin_request("GET", "/api/a"))
            ctx_b.run(lambda: begin_request("GET", "/api/b"))
            ctx_a.run(lambda: record_db_call(10_000_000))
            ctx_b.run(lambda: record_db_call(99_000_000))
            ctx_a.run(lambda: (finish_request(), clear_request()))
            ctx_b.run(lambda: (finish_request(), clear_request()))
            snap = snapshot()
            by_route = {row["route"]: row for row in snap["routes"]}
            self.assertEqual(by_route["/api/a"]["avg_db_ms"], 10.0)
            self.assertEqual(by_route["/api/b"]["avg_db_ms"], 99.0)
            self.assertEqual(by_route["/api/a"]["db_calls"], 1)
            self.assertEqual(by_route["/api/b"]["db_calls"], 1)
        finally:
            reset_registry_for_tests(prev)
            clear_request()


if __name__ == "__main__":
    unittest.main()
