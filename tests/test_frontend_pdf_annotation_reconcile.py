"""Static contract for PDF annotation viewer reconciliation (Slice D)."""

from __future__ import annotations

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
        src = (ROOT / "frontend" / "js" / "components" / "works-pdf.js").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("ReconcilingAnnotations", src)
        self.assertIn("prksReconcileViewerAnnotations", src)
        self.assertIn("prksEffectiveWorkAnnotations", src)
        self.assertIn("prksKnownAbsentAnnotationSeed", src)
        self.assertIn("knownAbsent: prksKnownAbsentAnnotationSeed(runtime)", src)
        calls = src.count("await window.prksReconcileViewerAnnotations(")
        self.assertGreater(calls, 0)
        self.assertEqual(src.count("knownAbsent: prksKnownAbsentAnnotationSeed(runtime)"), calls)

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


if __name__ == "__main__":
    unittest.main()
