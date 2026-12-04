"""PDF viewer page labels: the page-box rules, the toolbar and the shipped bundle (#446)."""
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "tools" / "pdf-viewer" / "src"
BUNDLE = ROOT / "frontend" / "vendor" / "prks-pdf-viewer" / "prks-pdf-viewer.js"
SELFTEST = ROOT / "tests" / "browser" / "run_pdf_page_labels_selftest.js"
WORKS_PDF = ROOT / "frontend" / "js" / "components" / "works-pdf.js"


class PdfViewerPageLabelTests(unittest.TestCase):
    def test_page_box_rules_in_node(self):
        # parity: pdf-page-label-rules
        node = shutil.which("node")
        assert node is not None, "Node is required for the page label tests"
        result = subprocess.run(
            [node, str(SELFTEST)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertIn(" passed, 0 failed", result.stdout)

    def test_rules_load_without_react(self):
        # The Node selftest imports this file alone, with no node_modules.
        rules = (SRC / "page-labels.ts").read_text(encoding="utf-8")
        self.assertNotIn("import ", rules)

    def test_page_box_keeps_the_pdf_position_beside_the_label(self):
        toolbar = (SRC / "toolbar.tsx").read_text(encoding="utf-8")
        field = toolbar[toolbar.index("function PageField(") : toolbar.index("function PagePosition(")]
        for part in ('<span className="prks-pdf-toolbar__page-wide">PDF </span>', "{page}",
                     """<span className="prks-pdf-toolbar__page-wide"> / {total || '—'}</span>"""):
            self.assertIn(part, field)
        self.assertIn("aria-label={labels ? 'Page label' : 'Page number'}", field)
        self.assertIn("resolvePageQuery(raw, labels, total)", field)
        # A duplicate label asks; an unknown one says so. Neither navigates.
        self.assertIn('role="menu"', field)
        self.assertIn('role="status"', field)
        self.assertIn("aria-invalid={missing ? true : undefined}", field)

    def test_numbering_control_is_for_work_mode_only(self):
        toolbar = (SRC / "toolbar.tsx").read_text(encoding="utf-8")
        self.assertIn("work && onPageLabelsRequest", toolbar)
        position = toolbar[toolbar.index("function PagePosition(") : toolbar.index("export function Toolbar(")]
        self.assertIn('if (!onNumbering) return <span className="prks-pdf-toolbar__page-position">', position)
        self.assertIn("aria-label={`Page numbering, ${position}`}", position)

    def test_a_reader_narrower_than_the_full_position_shows_the_short_one(self):
        styles = (SRC / "styles.css").read_text(encoding="utf-8")
        short = styles[styles.index("@container (max-width: 860px) {") : styles.index("@container (max-width: 720px) {")]
        self.assertIn(".prks-pdf-toolbar__page-wide {\n        display: none;", short)
        self.assertIn(".prks-pdf-toolbar__page-total--label::before {\n        content: '#';", short)

    def test_handle_takes_labels_and_never_reads_them_from_the_pdf(self):
        types = (SRC / "types.ts").read_text(encoding="utf-8")
        self.assertIn("setPageLabels(labels: readonly string[] | null): void;", types)
        for name in ("viewer.tsx", "controller.ts", "page-labels.ts", "page-labels-context.ts", "toolbar.tsx"):
            source = (SRC / name).read_text(encoding="utf-8")
            self.assertNotIn("getPageLabel", source, name)
            self.assertNotIn("PageLabels(", source.replace("usablePageLabels(", "").replace("setPageLabels(", "")
                             .replace("useControllerPageLabels(", "").replace("usePageLabels(", ""), name)

    def test_bundle_ships_the_page_label_surface(self):
        bundle = BUNDLE.read_text(encoding="utf-8")
        for text in ("setPageLabels", "Page numbering", "No page has the label", "pages have this label"):
            self.assertIn(text, bundle)

    def test_reader_gives_the_viewer_the_labels_prks_holds(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        mount = source[source.index("async function prksMountPdfViewer(") :]
        mount = mount[: mount.index("\n}\n")]
        self.assertIn("onPageLabelsRequest: prksPdfPageLabelsRequest(work, runtime)", mount)
        self.assertIn("prksWatchPdfPageLabels(ctx, work, runtime);", mount)
        remount = source[source.index("async function remountPdfViewerAfterCowRetarget(") :]
        remount = remount[: remount.index("prksAttachPdfSearch(ctx, runtime, newViewer")]
        self.assertIn("onPageLabelsRequest: prksPdfPageLabelsRequest(work, runtime)", remount)
        self.assertIn("prksShowPdfPageLabels(runtime);", remount)
        watch = source[source.index("function prksWatchPdfPageLabels(") : source.index("function prksPdfPageLabelsRequest(")]
        self.assertIn("window.prksPageLabels", watch)
        self.assertIn("prksSyncAnnotationDrawer(ctx);", watch)


if __name__ == "__main__":
    unittest.main()
