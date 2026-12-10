"""PDF viewer outline panel: tree model, fixture outline and shipped bundle."""
import shutil
import subprocess
import unittest
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "tools" / "pdf-viewer" / "src"
FIXTURE = ROOT / "tests" / "browser" / "assets" / "outline.pdf"
BUNDLE = ROOT / "frontend" / "vendor" / "prks-pdf-viewer" / "prks-pdf-viewer.js"
SELFTEST = ROOT / "tests" / "browser" / "run_pdf_outline_selftest.js"

FIXTURE_OUTLINE = [
    [1, "Part One", 1],
    [2, "Chapter 1.1", 2],
    [3, "Section 1.1.1", 3],
    [2, "Chapter 1.2", 4],
    [1, "Part Two", 5],
]


class PdfViewerOutlineTests(unittest.TestCase):
    def test_outline_model_in_node(self):
        # parity: pdf-outline-model
        node = shutil.which("node")
        assert node is not None, "Node is required for the outline model tests"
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

    def test_fixture_has_a_nested_outline(self):
        with pymupdf.open(FIXTURE) as doc:
            self.assertEqual(doc.page_count, 5)
            self.assertEqual(doc.get_toc(simple=True), FIXTURE_OUTLINE)
            section = doc.get_toc(simple=False)[2][3]
            self.assertEqual((section["page"], section["to"].y), (2, 400.0))
            self.assertIn("quokka", doc[1].get_text())
            self.assertIn("quokka", doc[3].get_text())

    def test_toolbar_opens_an_overlay_tree(self):
        toolbar = (SRC / "toolbar.tsx").read_text(encoding="utf-8")
        button = toolbar[toolbar.index("ref={outlineButtonRef}") :]
        button = button[: button.index("</button>")]
        self.assertIn('aria-label="Outline"', button)
        # The toolbar mounts inside the document gate: a loaded document only.
        viewer = (SRC / "viewer.tsx").read_text(encoding="utf-8")
        gate = viewer[viewer.index("<DocumentGate") :]
        gate = gate[: gate.index("</DocumentGate>")]
        self.assertIn("<Reader ", gate)
        self.assertEqual(viewer.count("<Reader "), 1)
        self.assertNotIn("disabled=", button)
        self.assertIn("aria-expanded={outlineOpen}", button)
        self.assertIn("aria-controls={outlineOpen ? outlinePanelId : undefined}", button)
        panel = (SRC / "outline-panel.tsx").read_text(encoding="utf-8")
        self.assertIn('role="tree"', panel)
        self.assertIn('role="treeitem"', panel)
        self.assertIn('role="group"', panel)
        self.assertIn("This PDF has no outline.", panel)
        self.assertIn("stage.goToDestination(", panel)
        self.assertIn("zoom: null", panel)
        self.assertNotIn("requestZoom", panel)
        css = (SRC / "styles.css").read_text(encoding="utf-8")
        rule = css[css.index(".prks-pdf-outline {") :]
        rule = rule[: rule.index("}")]
        self.assertIn("position: absolute", rule)
        shipped = BUNDLE.read_text(encoding="utf-8")
        for text in ('"Close outline"', "This PDF has no outline.", '"pdf-outline"'):
            self.assertIn(text, shipped, "rebuild frontend/vendor/prks-pdf-viewer")


if __name__ == "__main__":
    unittest.main()
