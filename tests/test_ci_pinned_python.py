"""Contract tests for the exact-pin CI installation helper."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.ci.install_pinned_python import install, pins_for_profile


class CIPinsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / "requirements.txt").write_text(
            "PyMuPDF==1.28.2\nPillow==12.3.0\npydantic==2.13.5\n"
            "psycopg==3.3.6\npsycopg-binary==3.3.6\n"
            "psycopg-pool==3.3.3\nargon2-cffi==25.1.0\n",
            encoding="utf-8"
        )
        (self.root / "requirements-dev.txt").write_text(
            "playwright==1.63.0\nopenapi-core==0.23.1\nhypothesis==6.170.9\n"
            "markdown-it-py==4.2.0\nmdurl==0.1.2\nrequests==2.34.2\nmutmut==3.8.1\npytest==9.2.0\n"
            "import-linter==2.17\ncoverage==7.14.0\nuv==0.13.17\n",
            encoding="utf-8",
        )

    def test_e2e_reads_live_pins_instead_of_inlined_workflow_versions(self) -> None:
        pins = pins_for_profile(self.root, "e2e")
        self.assertEqual(pins[-1], "playwright==1.63.0")
        (self.root / "requirements-dev.txt").write_text(
            (self.root / "requirements-dev.txt").read_text().replace(
                "playwright==1.63.0", "playwright==1.64.0"
            ),
            encoding="utf-8",
        )
        self.assertIn("playwright==1.64.0", pins_for_profile(self.root, "e2e"))

    def test_postgres_profile_uses_production_pins(self) -> None:
        runtime = pins_for_profile(self.root, "runtime")
        postgres = pins_for_profile(self.root, "postgres")
        self.assertEqual(postgres[:-1], runtime)
        self.assertTrue(postgres[-1].startswith("openapi-core=="), postgres[-1])
        for pin in (
            "psycopg==3.3.6", "psycopg-binary==3.3.6",
            "psycopg-pool==3.3.3", "argon2-cffi==25.1.0",
        ):
            self.assertIn(pin, runtime)

    def test_plan_is_minimal(self) -> None:
        self.assertEqual(pins_for_profile(self.root, "plan"), ["playwright==1.63.0"])

    def test_docs_profile_installs_only_parser_wheels(self) -> None:
        self.assertEqual(
            pins_for_profile(self.root, "docs"),
            ["markdown-it-py==4.2.0", "mdurl==0.1.2"],
        )

    def test_imports_profile_installs_only_import_linter(self) -> None:
        self.assertEqual(pins_for_profile(self.root, "imports"), ["import-linter==2.17"])

    def test_coverage_profile_adds_only_coverage_to_the_installed_environment(self) -> None:
        self.assertEqual(pins_for_profile(self.root, "coverage"), ["coverage==7.14.0"])

    def test_mutation_profile_adds_the_targets_test_imports_and_mutmut(self) -> None:
        self.assertEqual(
            pins_for_profile(self.root, "mutation")[-5:],
            ["hypothesis==6.170.9", "markdown-it-py==4.2.0", "mdurl==0.1.2", "mutmut==3.8.1",
             "pytest==9.2.0"],
        )
        self.assertEqual(
            pins_for_profile(self.root, "mutation")[:-5], pins_for_profile(self.root, "runtime"),
        )

    def test_missing_extra_fails_closed(self) -> None:
        (self.root / "requirements-dev.txt").write_text("", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "missing required development pin"):
            pins_for_profile(self.root, "unit")

    def test_unpinned_requirement_fails_closed(self) -> None:
        (self.root / "requirements.txt").write_text("PyMuPDF>=1.28\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            pins_for_profile(self.root, "runtime")

    @patch.dict("os.environ", {"UV_DEFAULT_INDEX": "https://example.invalid/simple", "PRKS_KEPT": "1"})
    @patch("scripts.ci.install_pinned_python.subprocess.run")
    def test_install_uses_argument_lists_and_the_running_interpreter(self, run) -> None:
        install(self.root, "docs")
        pip, uv = run.call_args_list
        self.assertEqual(pip.args[0], [
            sys.executable, "-m", "pip", "install", "--isolated", "--disable-pip-version-check",
            "--only-binary=:all:", "--no-input", "uv==0.13.17"])
        self.assertEqual(uv.args[0], [
            sys.executable, "-m", "uv", "pip", "install", "--no-config", "--no-cache",
            "--python", sys.executable, "--only-binary=:all:", "markdown-it-py==4.2.0", "mdurl==0.1.2"])
        self.assertNotIn("UV_DEFAULT_INDEX", uv.kwargs["env"])
        self.assertEqual(uv.kwargs["env"]["PRKS_KEPT"], "1")
        for call in (pip, uv):
            self.assertEqual(call.kwargs["cwd"], self.root)
            self.assertTrue(call.kwargs["check"])

    @patch("scripts.ci.install_pinned_python.subprocess.run")
    def test_a_missing_installer_pin_installs_nothing(self, run) -> None:
        dev = self.root / "requirements-dev.txt"
        dev.write_text(dev.read_text().replace("uv==0.13.17\n", ""), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "missing required development pin: uv"):
            install(self.root, "docs")
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
