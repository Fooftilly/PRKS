"""qpdf under ``restricted_process`` confinement on this host.

It needs no database. It lives here because the PostgreSQL helper jobs
install qpdf; a failure then shows qpdf's own error.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

from backend.pdf.pdf_linearize import is_pdf_linearized
from backend.runtime import restricted_process
from tests.pdf_corpus import CORPUS


@unittest.skipUnless(shutil.which("qpdf"), "qpdf is not installed")
class ConfinedQpdfTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.source = os.path.join(self.tmp, "source.pdf")
        with open(self.source, "wb") as handle:
            handle.write(next(case for case in CORPUS if case.name == "valid").build())

    def confined_stderr(self, qpdf: str) -> str:
        """qpdf's exit status and error text under the same confinement, bounded in time and size."""
        scratch = tempfile.mkdtemp(dir=self.tmp)
        script = ("import os, sys\n"
                  "from backend.runtime import restricted_process as r\n"
                  "r.confine([sys.argv[2]], r.Limits.rewrite(60, sys.argv[2]), program=sys.argv[1])\n"
                  "os.execv(sys.argv[1], [sys.argv[1], '--linearize', sys.argv[2], 'linearized.pdf'])\n")
        env = {**restricted_process.child_environment(), "TMPDIR": scratch}
        try:
            done = subprocess.run([sys.executable, "-c", script, qpdf, self.source], cwd=scratch, env=env,
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=60, check=False)
        except subprocess.TimeoutExpired:
            return "timed out"
        return f"exit {done.returncode}: {done.stderr[:8192].decode('utf-8', 'replace')}"

    def test_qpdf_linearizes_a_pdf_under_confinement(self) -> None:
        qpdf = os.path.realpath(shutil.which("qpdf") or "")
        target = os.path.join(self.tmp, "linearized.pdf")
        outcome = restricted_process.run_program(
            qpdf, ["--linearize", self.source, "linearized.pdf"], reads=[self.source],
            limits=restricted_process.Limits.rewrite(60, self.source), output_to=target,
            output_name="linearized.pdf")
        if outcome.status != "ok" or outcome.returncode != 0:
            self.fail(f"{outcome}; {self.confined_stderr(qpdf)}")
        self.assertTrue(is_pdf_linearized(target))


if __name__ == "__main__":
    unittest.main()
