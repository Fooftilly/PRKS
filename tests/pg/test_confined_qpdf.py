"""qpdf under ``restricted_process`` confinement on this host.

It needs no database. It lives here because the PostgreSQL helper jobs
install qpdf; a failure then shows qpdf's own error.
"""

from __future__ import annotations

import os
import shutil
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
        """qpdf's exit status and error text, run with the same confinement in a forked child."""
        scratch = tempfile.mkdtemp(dir=self.tmp)
        read_end, write_end = os.pipe()
        pid = os.fork()
        if pid == 0:  # pragma: no cover - replaced by qpdf
            try:
                os.close(read_end)
                os.chdir(scratch)
                os.dup2(write_end, 2)
                restricted_process.confine([self.source], restricted_process.Limits.rewrite(60, self.source),
                                           program=qpdf)
                os.execve(qpdf, [qpdf, "--linearize", self.source, "linearized.pdf"],
                          restricted_process.child_environment())
            finally:
                os._exit(120)
        os.close(write_end)
        with os.fdopen(read_end, "rb") as handle:
            text = handle.read(8192).decode("utf-8", "replace")
        status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        return f"exit {status}: {text}"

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
