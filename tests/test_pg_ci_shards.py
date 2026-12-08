"""PG helper sharding preserves the exact test-module inventory."""
import tempfile
import unittest
from pathlib import Path

from scripts.ci.pg_test_shards import (
    discover_modules, load_seconds, module_samples, refresh, shard_modules,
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

    def test_refresh_takes_each_modules_median_over_several_runs(self):
        lines = [
            "\ufeff2026-12-06T17:24:44.0000000Z PostgreSQL module tests.pg.test_one took 2.000 s",
            "2026-12-06T17:24:45.0000000Z test_x (tests.pg.test_one.OneTests.test_x) ... ok",
            "PostgreSQL module tests.pg.test_one took 30.000 s",
            "2026-12-06T17:24:46.0000000Z PostgreSQL module tests.pg.test_one took 4.000 s",
            "2026-12-06T17:24:47.0000000Z PostgreSQL module tests.pg.sub.test_two took 0.010 s",
            "2026-12-06T17:24:48.0000000Z PostgreSQL module tests.pg.test_three started in worker 1",
        ]
        self.assertEqual(module_samples(lines), {"tests.pg.test_one": [2.0, 30.0, 4.0],
                                                 "tests.pg.sub.test_two": [0.01]})
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "seconds.json"
            refresh(lines, path)
            self.assertEqual(load_seconds(path), {"tests.pg.sub.test_two": 0.1, "tests.pg.test_one": 4.0})
            with self.assertRaises(ValueError):
                refresh(lines[1:2], path)
