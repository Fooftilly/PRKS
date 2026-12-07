"""PG helper sharding preserves the exact test-module inventory."""
import tempfile
import unittest
from pathlib import Path

from scripts.ci.pg_test_shards import (
    discover_modules, load_seconds, module_samples, module_seconds, refresh, shard_modules,
)


class PGHelperShardsTests(unittest.TestCase):
    def test_partition_complete_no_overlap(self):
        names = discover_modules()
        self.assertGreater(len(names), 2)
        left, right = shard_modules(names, 1, 2), shard_modules(names, 2, 2)
        self.assertEqual(set(left) | set(right), set(names))
        self.assertFalse(set(left) & set(right))
        self.assertEqual(len(left) + len(right), len(names))

    def test_future_test_module_is_auto_discovered(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            (directory / "test_one.py").write_text("", encoding="utf-8")
            (directory / "test_two.py").write_text("", encoding="utf-8")
            self.assertEqual(len(discover_modules(directory)), 2)
            (directory / "test_three.py").write_text("", encoding="utf-8")
            self.assertEqual(len(discover_modules(directory)), 3)

    def test_malformed_shards_fail_closed(self):
        for index, total in [(0, 2), (3, 2), (1, 0), (1, 13)]:
            with self.subTest(index=index, total=total):
                with self.assertRaises(ValueError):
                    shard_modules(["x", "y"], index, total)
        with self.assertRaises(ValueError):
            shard_modules([], 1, 2)

    def test_shards_balance_the_measured_seconds(self):
        seconds = {"a": 9.0, "b": 5.0, "c": 4.0, "d": 1.0}
        shards = [shard_modules(list(seconds), index, 2, seconds) for index in (1, 2)]
        self.assertEqual(shards, [["a", "d"], ["b", "c"]])

    def test_an_unmeasured_module_counts_as_the_median(self):
        seconds = {"a": 10.0, "b": 2.0, "c": 3.0}
        shards = [shard_modules(["a", "b", "c", "new"], index, 2, seconds) for index in (1, 2)]
        self.assertEqual(shards, [["a"], ["b", "c", "new"]])

    def test_the_measures_load_and_invalid_measures_are_refused(self):
        seconds = load_seconds()
        self.assertTrue(set(seconds) & set(discover_modules()))
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "seconds.json"
            for invalid in ('{"a": 0}', '{"a": "1"}', '[]'):
                with self.subTest(invalid=invalid):
                    path.write_text(invalid, encoding="utf-8")
                    with self.assertRaises(ValueError):
                        load_seconds(path)

    def test_module_seconds_reads_timestamped_verbose_lines(self):
        lines = [
            "\ufeff2026-12-06T17:24:44.0000000Z test_x (tests.pg.test_one.OneTests.test_x) ... ok",
            "2026-12-06T17:24:46.5000000Z test_y (tests.pg.test_one.OneTests.test_y) ... ok",
            "2026-12-06T17:24:47.0000000Z Ran 2 tests in 3.000s",
            "2026-12-06T17:24:40.0000000Z test_z (tests.pg.sub.test_two.TwoTests.test_z) ... ok",
            "2026-12-06T17:24:43.5000000Z test_w (tests.pg.sub.test_two.TwoTests.test_w) ... ok",
        ]
        self.assertEqual(module_seconds(lines), {"tests.pg.test_one": 2.5, "tests.pg.sub.test_two": 3.5})

    def test_a_docstring_case_is_timed_to_its_result_in_its_own_module(self):
        lines = [
            "2026-12-06T17:24:44.0000000Z test_x (tests.pg.test_one.OneTests.test_x) ... ok",
            "2026-12-06T17:24:44.1000000Z test_d (tests.pg.test_two.TwoTests.test_d)",
            "2026-12-06T17:24:46.0000000Z A case with a docstring. ... ok",
            "2026-12-06T17:24:47.0000000Z test_y (tests.pg.test_three.ThreeTests.test_y) ... ok",
        ]
        self.assertEqual(module_seconds(lines), {
            "tests.pg.test_one": 0.0, "tests.pg.test_two": 2.0, "tests.pg.test_three": 1.0})

    def test_case_output_before_the_result_stays_with_its_module(self):
        lines = [
            "2026-12-06T17:24:44.0000000Z test_x (tests.pg.test_one.OneTests.test_x) ... ok",
            "2026-12-06T17:24:45.0000000Z test_u (tests.pg.test_one.OneTests.test_u) ... usage: prks [-h]",
            "2026-12-06T17:24:45.1000000Z prks: error: the following arguments are required: login",
            "2026-12-06T17:24:46.0000000Z ok",
            "2026-12-06T17:24:47.0000000Z test_f (tests.pg.test_two.TwoTests.test_f) ... job_retrying",
            "2026-12-06T17:24:48.0000000Z FAIL",
            "2026-12-06T17:24:50.0000000Z test_s (tests.pg.test_two.TwoTests.test_s) ... skipped 'no PDF tools'",
            "2026-12-06T17:24:51.0000000Z test_e (tests.pg.test_two.TwoTests.test_e) ... ERROR",
            "2026-12-06T17:24:52.5000000Z test_y (tests.pg.test_three.ThreeTests.test_y) ... expected failure",
        ]
        self.assertEqual(module_seconds(lines), {
            "tests.pg.test_one": 2.0, "tests.pg.test_two": 5.0, "tests.pg.test_three": 1.5})

    def test_a_log_with_one_case_still_names_its_module(self):
        lines = ["2026-12-06T17:24:44.0000000Z test_x (tests.pg.test_one.OneTests.test_x) ... ok"]
        self.assertEqual(module_seconds(lines), {"tests.pg.test_one": 0.0})
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "seconds.json"
            refresh(lines, path)
            self.assertEqual(load_seconds(path), {"tests.pg.test_one": 0.1})

    def test_refresh_takes_each_modules_median_over_several_runs(self):
        def log(start, one, two):
            return [
                f"2026-12-06T17:{start}:00.0000000Z test_a (tests.pg.test_one.OneTests.test_a) ... ok",
                f"2026-12-06T17:{start}:{one:02d}.0000000Z test_b (tests.pg.test_one.OneTests.test_b) ... ok",
                f"2026-12-06T17:{start}:{one + two:02d}.0000000Z test_c (tests.pg.test_two.TwoTests.test_c) ... ok",
                f"2026-12-06T17:{start}:59.0000000Z Ran 3 tests in 59.000s",
            ]
        lines = log("10", 2, 9) + log("20", 4, 1) + log("30", 30, 3)
        self.assertEqual(module_samples(lines), {"tests.pg.test_one": [2.0, 4.0, 30.0],
                                                 "tests.pg.test_two": [9.0, 1.0, 3.0]})
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "seconds.json"
            refresh(lines, path)
            self.assertEqual(load_seconds(path), {"tests.pg.test_one": 4.0, "tests.pg.test_two": 3.0})
