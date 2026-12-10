"""The PostgreSQL worker runner fails closed: every module once, every test once, clean workers."""
from __future__ import annotations

import ast
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from scripts.ci import pg_workers  # noqa: E402

PACKAGE = "pgw_fixture"

MODULES = {
    "test_a": """
        import unittest
        from tests import interaction_evidence

        interaction_evidence.expect(__name__, [{"n": 1}])

        class A(unittest.TestCase):
            def test_runs(self):
                pass

            def test_records_evidence(self):
                with interaction_evidence.case(__name__, n=1):
                    pass
    """,
    "test_b": """
        import unittest

        class B(unittest.TestCase):
            def test_one(self):
                pass

            @unittest.skip("not here")
            def test_skipped(self):
                pass
    """,
    "test_fails": """
        import unittest

        class Fails(unittest.TestCase):
            def test_wrong(self):
                self.assertEqual(1, 2, "planted failure")
    """,
    "test_crashes": """
        import os, unittest

        class Crashes(unittest.TestCase):
            def test_exit(self):
                os._exit(3)
    """,
    "test_crashes_after_run_id": """
        import os, unittest
        from pathlib import Path
        from tests.pg import harness

        class Crashes(unittest.TestCase):
            def test_exit(self):
                Path(os.environ["PGW_RUN_ID_FILE"]).write_text(str(harness.RUN_ID), encoding="utf-8")
                os._exit(3)
    """,
    "test_skips_in_setup_class": """
        import unittest

        class NoServer(unittest.TestCase):
            @classmethod
            def setUpClass(cls):
                raise unittest.SkipTest("no server")

            def test_one(self):
                pass

            def test_two(self):
                pass

        class Runs(unittest.TestCase):
            def test_runs(self):
                pass
    """,
    "test_skips_in_setup_module": """
        import unittest

        def setUpModule():
            raise unittest.SkipTest("no server")

        class NoServer(unittest.TestCase):
            def test_one(self):
                pass
    """,
    "test_reuses_a": """
        import unittest
        from pgw_fixture.test_b import B
    """,
    "test_breaks_cleanup": """
        import unittest
        from tests.pg import harness

        class Harness:
            def drop_all(self):
                raise RuntimeError("planted cleanup failure")

        class Breaks(unittest.TestCase):
            def test_installs_a_harness(self):
                harness._HARNESS = Harness()
    """,
    "test_breaks_on_import": """
        raise ImportError("planted import failure")
    """,
}


class PostgresWorkersTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.root = Path(tempfile.mkdtemp())
        package = cls.root / PACKAGE
        package.mkdir()
        (package / "__init__.py").write_text("", encoding="utf-8")
        for name, body in MODULES.items():
            (package / f"{name}.py").write_text(textwrap.dedent(body), encoding="utf-8")
        sys.path.insert(0, str(cls.root))

    @classmethod
    def tearDownClass(cls) -> None:
        sys.path.remove(str(cls.root))
        for name in [name for name in sys.modules if name.startswith(PACKAGE)]:
            del sys.modules[name]

    def run_modules(self, *names: str, count: int = 2, evidence: str | None = None,
                    master: bool = False) -> tuple[bool, str, str]:
        out, err = io.StringIO(), io.StringIO()
        environment = {"PRKS_INTERACTION_EVIDENCE": evidence or "", "GITHUB_ACTIONS": "true" if master else "",
                       "GITHUB_EVENT_NAME": "schedule", "GITHUB_REF": "refs/heads/master" if master else "",
                       "PRKS_PG_SHARD": "2", "PRKS_TIMING_RECORDS": ""}
        with mock.patch.dict(os.environ, environment), mock.patch.object(pg_workers, "load_seconds", return_value={}), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            os.environ.pop("PRKS_TEST_DATABASE_URL", None)
            passed = pg_workers.run([f"{PACKAGE}.{name}" for name in names], count)
        return passed, out.getvalue(), err.getvalue()

    def test_modules_pass_in_their_own_workers_and_evidence_merges(self) -> None:
        evidence = self.root / "evidence.jsonl"
        passed, out, err = self.run_modules("test_a", "test_b", evidence=str(evidence))
        self.assertTrue(passed, err)
        self.assertIn(f"PostgreSQL module {PACKAGE}.test_a took ", out)
        self.assertIn(f"PostgreSQL module {PACKAGE}.test_b took ", out)
        self.assertIn("Ran 4 tests in ", out)
        self.assertIn("OK (skipped=1)", out)
        lines = [json.loads(line) for line in evidence.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(sorted(line["outcome"] for line in lines), ["expected", "passed"])
        self.assertEqual(list(self.root.glob("evidence.jsonl.*")), [])

    def test_a_master_run_writes_one_timing_record_with_its_workers(self) -> None:
        from scripts.ci import timing_record

        passed, out, err = self.run_modules("test_a", "test_b", master=True)
        self.assertTrue(passed, err)
        (record,) = timing_record.parse([{"title": timing_record.TITLE, "message": line.split("::", 2)[2]}
                                         for line in out.splitlines() if timing_record.TITLE in line])
        self.assertEqual((record["suite"], record["tests"], record["workers"], record["shard"]), ("pg", 4, 2, "2"))
        self.assertEqual(sorted(name for name, _ in record["modules"]), [f"{PACKAGE}.test_a", f"{PACKAGE}.test_b"])
        self.assertNotIn(timing_record.TITLE, self.run_modules("test_a", "test_b")[1])

    def test_a_failure_fails_the_run(self) -> None:
        passed, out, err = self.run_modules("test_b", "test_fails")
        self.assertFalse(passed)
        self.assertIn("planted failure", out)
        self.assertIn(f"{PACKAGE}.test_fails failed", err)

    def test_a_worker_that_stops_fails_the_run(self) -> None:
        passed, _out, err = self.run_modules("test_crashes", "test_b")
        self.assertFalse(passed)
        self.assertRegex(err, rf"worker \d stopped during {PACKAGE}.test_crashes")
        self.assertIn(f"{PACKAGE}.test_crashes did not finish", err)

    def test_a_module_that_finished_before_a_crash_keeps_its_result(self) -> None:
        passed, out, err = self.run_modules("test_b", "test_crashes", count=1)
        self.assertFalse(passed)
        self.assertIn(f"PostgreSQL module {PACKAGE}.test_b took ", out)
        self.assertIn("worker 1 stopped during " + f"{PACKAGE}.test_crashes", err)
        self.assertNotIn(f"{PACKAGE}.test_b did not finish", err)

    def test_the_run_looks_for_leftovers_of_a_worker_that_stopped(self) -> None:
        reported = self.root / "run_id"
        with mock.patch.dict(os.environ, {"PGW_RUN_ID_FILE": str(reported)}), \
                mock.patch.object(pg_workers, "_leftovers", return_value=["prks_test_x_owner"]) as leftovers:
            passed, _out, err = self.run_modules("test_crashes_after_run_id", count=1)
        self.assertFalse(passed)
        (run_ids,), _ = leftovers.call_args
        self.assertEqual(run_ids, [reported.read_text(encoding="utf-8")])
        self.assertRegex(run_ids[0], r"^[0-9a-f]{12}$")
        self.assertIn("the server still holds prks_test_x_owner", err)

    def test_an_evidence_merge_failure_does_not_change_the_verdict(self) -> None:
        evidence = self.root / "missing" / "evidence.jsonl"
        passed, _out, err = self.run_modules("test_a", "test_b", evidence=str(evidence))
        self.assertTrue(passed, err)
        self.assertIn("interaction evidence was not merged", err)

    def test_a_skip_in_class_or_module_setup_passes(self) -> None:
        passed, out, err = self.run_modules("test_skips_in_setup_class", "test_skips_in_setup_module")
        self.assertTrue(passed, err)
        self.assertIn("Ran 1 tests in ", out)
        self.assertIn("OK (skipped=2)", out)

    def test_a_broken_pipe_stops_only_its_worker(self) -> None:
        from multiprocessing.connection import Connection

        original = Connection.recv
        calls = []

        def recv(conn: Connection) -> object:
            calls.append(conn)
            if len(calls) == 1:
                raise OSError("got end of file during message")
            return original(conn)

        with mock.patch.object(Connection, "recv", recv):
            passed, out, err = self.run_modules("test_a", "test_b")
        self.assertFalse(passed)
        self.assertRegex(err, r"worker \d stopped during no module")
        self.assertIn("PostgreSQL module pgw_fixture.test_", out)

    def test_a_test_that_runs_in_two_modules_fails_the_run(self) -> None:
        passed, _out, err = self.run_modules("test_b", "test_reuses_a", count=1)
        self.assertFalse(passed)
        self.assertIn(f"{PACKAGE}.test_b.B.test_one ran twice", err)

    def test_a_cleanup_failure_fails_the_run(self) -> None:
        passed, out, err = self.run_modules("test_breaks_cleanup", count=1)
        self.assertFalse(passed)
        self.assertIn("planted cleanup failure", out)
        self.assertIn("worker 1 did not drop its databases", err)

    def test_an_import_failure_fails_the_run(self) -> None:
        passed, out, err = self.run_modules("test_breaks_on_import", "test_b")
        self.assertFalse(passed)
        self.assertIn("planted import failure", out)

    def test_order_puts_the_slowest_and_unmeasured_first(self) -> None:
        self.assertEqual(pg_workers.order(["a", "c", "d"], {"a": 1.0, "b": 5.0}), ["c", "d", "a"])

    def test_the_worker_count_is_bounded(self) -> None:
        with mock.patch.dict(os.environ, {"PRKS_PG_WORKERS": ""}), mock.patch("os.cpu_count", return_value=16):
            self.assertEqual(pg_workers.workers(), 4)
        with mock.patch.dict(os.environ, {"PRKS_PG_WORKERS": ""}), mock.patch("os.cpu_count", return_value=2):
            self.assertEqual(pg_workers.workers(), 2)
        with mock.patch.dict(os.environ, {"PRKS_PG_WORKERS": "3"}):
            self.assertEqual(pg_workers.workers(), 3)
        for value in ("0", "-1", "x", str(pg_workers.MAX_WORKERS + 1)):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"PRKS_PG_WORKERS": value}):
                with self.assertRaises(ValueError):
                    pg_workers.workers()

    def test_main_refuses_a_module_given_twice(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(pg_workers.main(["tests.pg.test_harness", "tests.pg.test_harness"]), 2)
            self.assertEqual(pg_workers.main([]), 2)


class CatalogReadsTests(unittest.TestCase):
    def test_lock_and_session_reads_see_only_their_own_database(self) -> None:
        """Workers share one server, so a server-wide count also sees another worker's sessions."""
        unscoped = []
        for path in sorted(Path(_PROJECT_DIR, "tests", "pg").rglob("*.py")):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if (isinstance(node, ast.Constant) and isinstance(node.value, str)
                        and re.search(r"\bpg_(?:locks|stat_activity)\b", node.value)
                        and "current_database()" not in node.value
                        and not re.search(r"\bpid = %s", node.value)):
                    unscoped.append(f"{path.name}:{node.lineno}")
        self.assertEqual(unscoped, [])


if __name__ == "__main__":
    unittest.main()
