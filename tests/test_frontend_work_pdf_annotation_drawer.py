"""Viewer-owned annotation drawer stays on the pdf runtime."""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class WorkPdfAnnotationDrawerTests(unittest.TestCase):
    def test_drawer_session(self):
        script = ROOT / "tests" / "browser" / "run_work_pdf_annotation_drawer_selftest.js"
        result = subprocess.run(
            ["node", str(script)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.fail(result.stdout + "\n" + result.stderr)


if __name__ == "__main__":
    unittest.main()
