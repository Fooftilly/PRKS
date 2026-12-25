"""How an open PDF page takes, shows and reconciles its annotations."""

from __future__ import annotations

import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class PdfAnnotationPageTests(unittest.TestCase):
    def test_selftests_pass(self) -> None:
        for name, passed in (
            ("run_pdf_annotation_reconcile_selftest.js", "checks passed"),
            ("run_work_pdf_catch_up_selftest.js", "checks passed"),
            ("run_work_pdf_page_panels_selftest.js", "checks passed"),
        ):
            with self.subTest(name):
                proc = subprocess.run(
                    ["node", str(ROOT / "tests" / "browser" / name)],
                    cwd=ROOT, capture_output=True, text=True, timeout=180, check=False,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn(passed, proc.stdout)


if __name__ == "__main__":
    unittest.main()
