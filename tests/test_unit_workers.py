"""The parallel unit runner: every module runs once, and failures and reports survive the merge."""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock
from xml.etree import ElementTree as ET

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from scripts.ci import unit_workers  # noqa: E402
from tests.junit_reporting import write_junit_report  # noqa: E402

MODULES = {
    "test_slow": """
        import os, unittest

        class Slow(unittest.TestCase):
            def test_storage_is_the_workers_own(self):
                self.assertIn("prks-unit-workers-", os.environ["PRKS_STORAGE"])

            def test_writes_no_timing_record(self):
                from scripts.ci import timing_record

                self.assertFalse(timing_record.enabled())

            def test_reads_markdown(self):
                with open(os.path.join(os.path.dirname(__file__), "..", "README.md"), encoding="utf-8"):
                    pass
    """,
    "test_fails": """
        import unittest

        class Fails(unittest.TestCase):
            def test_wrong(self):
                self.assertEqual(1, 2, "planted failure")

            @unittest.skip("not here")
            def test_skipped(self):
                pass
    """,
    "test_breaks_on_import": """
        raise ImportError("planted import failure")
    """,
    "test_0_gated": """
        import os, unittest

        def load_tests(loader, standard_tests, pattern):
            return standard_tests if os.environ.get("PRKS_UNIT_WORKERS_FIXTURE") else unittest.TestSuite()

        class Gated(unittest.TestCase):
            def test_hidden(self):
                pass
    """,
    "test_zz_sets_the_gate": """
        import os, unittest

        os.environ["PRKS_UNIT_WORKERS_FIXTURE"] = "1"

        class Sets(unittest.TestCase):
            def test_after_the_gate(self):
                pass
    """,
}


class UnitWorkersTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="prks-unit-workers-test-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.root, ignore_errors=True))
        (self.root / "tests").mkdir()
        (self.root / "README.md").write_text("# Fixture\n", encoding="utf-8")
        for name, body in MODULES.items():
            (self.root / "tests" / f"{name}.py").write_text(textwrap.dedent(body), encoding="utf-8")
        seconds = self.root / "seconds.json"
        seconds.write_text(json.dumps({"test_fails": 1.0, "test_slow": 9.0}), encoding="utf-8")
        patch = mock.patch.object(unit_workers, "SECONDS", seconds)
        patch.start()
        self.addCleanup(patch.stop)

    def test_every_module_runs_once_and_the_merge_keeps_failures(self) -> None:
        # test_zz_sets_the_gate changes the environment when discovery imports it:
        # workers discover in the environment the runner discovered in.
        out = io.StringIO()
        master = {"GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/master",
                  "PRKS_TIMING_RECORDS": ""}
        with contextlib.redirect_stdout(out), mock.patch.dict(os.environ, master):
            outcome = unit_workers.run(str(self.root), 2)
        text = out.getvalue()
        self.assertFalse(outcome.successful)
        self.assertEqual(outcome.counts["run"], 7)
        self.assertEqual(text.count("::notice title=PRKS timing record::"), 1)
        self.assertIn('"suite":"unit"', text)
        self.assertEqual((outcome.counts["failures"], outcome.counts["errors"], outcome.counts["skipped"]), (1, 1, 1))
        self.assertIn("planted failure", text)
        self.assertIn("planted import failure", text)
        self.assertIn("Ran 7 tests in ", text)
        self.assertIn("FAILED (failures=1, errors=1, skipped=1)", text)
        self.assertIn("Unit module test_slow took ", text)
        self.assertIn("Unit module test_breaks_on_import took ", text)
        self.assertEqual(unit_workers.load_seconds(), {"test_fails": 1.0, "test_slow": 9.0})
        self.assertEqual(outcome.opened, {"README.md"})
        report = self.root / "unit.xml"
        write_junit_report(outcome, report)
        cases = {node.get("name"): [child.tag for child in node] for node in ET.parse(report).getroot()}
        self.assertEqual(cases["test_wrong"], ["failure"])
        self.assertEqual(cases["test_skipped"], ["skipped"])
        self.assertEqual(cases["test_storage_is_the_workers_own"], [])

    def test_slowest_modules_start_first_and_unmeasured_ones_count_as_slowest(self) -> None:
        names = ["test_fails", None, "test_new", "test_slow"]
        self.assertEqual(unit_workers.order(names, {"test_fails": 1.0, "test_slow": 9.0}), [2, 3, 0])

    def test_refresh_takes_the_median_of_the_logs(self) -> None:
        target = self.root / "refreshed.json"
        unit_workers.refresh([
            "2026-12-07T15:22:25.4241395Z Unit module test_a took 3.000 s\n",
            "Unit module test_a took 5.000 s\n",
            "Unit module test_a took 40.000 s\n",
            "Unit module test_b took 0.010 s\n",
            "test_x (test_a.A.test_x) ... ok\n",
        ], target)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {"test_a": 5.0, "test_b": 0.1})

    def test_worker_count(self) -> None:
        with mock.patch.dict(os.environ, {"PRKS_UNIT_WORKERS": "3"}):
            self.assertEqual(unit_workers.workers(), 3)
        for bad in ("0", "two", "-1"):
            with mock.patch.dict(os.environ, {"PRKS_UNIT_WORKERS": bad}), self.assertRaises(ValueError):
                unit_workers.workers()
        with mock.patch.dict(os.environ, {"PRKS_UNIT_WORKERS": ""}), mock.patch.object(os, "cpu_count", return_value=16):
            self.assertEqual(unit_workers.workers(), unit_workers.MAX_WORKERS)


if __name__ == "__main__":
    unittest.main()
