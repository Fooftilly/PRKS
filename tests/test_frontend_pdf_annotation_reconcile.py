"""Static contract for PDF annotation viewer reconciliation (Slice D)."""

from __future__ import annotations

import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class PdfAnnotationReconcileContractTests(unittest.TestCase):
    def test_reconcile_module_loaded_before_works_pdf(self) -> None:
        html = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
        state = html.find('src="/js/pdf-annotation-state.js"')
        reconcile = html.find('src="/js/pdf-annotation-reconcile.js"')
        works = html.find('src="/js/components/works-pdf.js"')
        self.assertGreater(state, 0)
        self.assertGreater(reconcile, state)
        self.assertGreater(works, reconcile)

    def test_reconcile_exports_and_suppress(self) -> None:
        src = (ROOT / "frontend" / "js" / "pdf-annotation-reconcile.js").read_text(
            encoding="utf-8"
        )
        for needle in (
            "prksReconcileViewerAnnotations",
            "beginProgrammaticAnnotationMutation",
            "endProgrammaticAnnotationMutation",
            "__prksManagedAnnotationIds",
            "Never touch",
        ):
            self.assertIn(needle, src)

    def test_works_pdf_hears_every_viewer_event(self) -> None:
        """The viewer drops the echoes of reconcile writes; the host drops no event itself."""
        src = "".join(
            (ROOT / "frontend" / "js" / name).read_text(encoding="utf-8")
            for name in ("components/works-pdf.js", "pdf-annotation-catch-up.js")
        )
        self.assertNotIn("ReconcilingAnnotations", src)
        self.assertIn("prksReconcileViewerAnnotations", src)
        self.assertIn("prksEffectiveWorkAnnotations", src)
        # Tombstones are read with the bodies, after the viewer's load wait.
        seed = "knownAbsent: () => window.prksKnownAbsentPdfAnnotations(runtime),"
        calls = src.count("await window.prksReconcileViewerAnnotations(")
        self.assertGreater(calls, 0)
        self.assertEqual(src.count(seed), calls)
        state = (ROOT / "frontend" / "js" / "pdf-annotation-state.js").read_text(encoding="utf-8")
        self.assertIn("knownAbsent: function () { return knownAbsentAnnotations(runtime); },", state)

    def test_reconcile_accepts_known_absent_seed(self) -> None:
        src = (ROOT / "frontend" / "js" / "pdf-annotation-reconcile.js").read_text(
            encoding="utf-8"
        )
        self.assertIn("opts.knownAbsent", src)
        self.assertIn("seedManagedIds", src)

    def test_selftest_exists(self) -> None:
        path = ROOT / "tests" / "browser" / "run_pdf_annotation_reconcile_selftest.js"
        self.assertTrue(path.is_file())
        text = path.read_text(encoding="utf-8")
        self.assertIn("link preserved", text)
        self.assertIn("seedManagedIds", text)
        self.assertIn("knownAbsentRemovesStaleDeletedMarkup", text)
        self.assertIn("knownAbsent:", text)

    def test_selftests_pass(self) -> None:
        for name, passed in (
            ("run_pdf_annotation_reconcile_selftest.js", "checks passed"),
            ("run_pdf_viewer_annotation_load_selftest.js", " passed, 0 failed"),
        ):
            with self.subTest(name):
                proc = subprocess.run(
                    ["node", str(ROOT / "tests" / "browser" / name)],
                    cwd=ROOT, capture_output=True, text=True, timeout=180, check=False,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn(passed, proc.stdout)

    def test_an_unreadable_annotation_set_reaches_the_host(self) -> None:
        # run_pdf_viewer_annotation_load_selftest.js drives applyAnnotationStatus with each engine status.
        viewer = (ROOT / "tools" / "pdf-viewer" / "src" / "viewer.tsx").read_text(encoding="utf-8")
        self.assertIn("controller.applyAnnotationStatus(annotationStatus);", viewer)
        works = (ROOT / "frontend" / "js" / "components" / "works-pdf.js").read_text(encoding="utf-8")
        watch = works[works.index("function watchAnnotationRead(target)"):works.index("watchAnnotationRead(viewer);")]
        self.assertIn("err.code !== 'ANNOTATIONS_UNREADABLE'", watch)
        self.assertIn("runtime.unreadableAnnotationViewer = target;", watch)
        self.assertIn("renderSyncIndicator();", watch)
        rebound = works.index("        viewerMounted(next) {\n            viewer = next;\n            watchAnnotationRead(next);")
        self.assertGreater(rebound, 0)


if __name__ == "__main__":
    unittest.main()
