"""Node selftest and style rules of the shared Work card."""
import os
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_CSS = os.path.join(_FRONTEND, "css", "style.css")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_work_cards_selftest.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendWorkCardTests(unittest.TestCase):
    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for work-card structural tests"
        proc = subprocess.run(
            [node, _RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_meta_and_context_are_separate_css_areas(self):
        css = _read(_CSS)
        self.assertIn(".work-card__meta {", css)
        self.assertIn(".work-card__context {", css)

    def test_thumb_source_classes_and_frame_css_present(self):
        css = _read(_CSS)
        self.assertIn(".work-card__thumb--pdf", css)
        self.assertIn(".work-card__thumb--video", css)
        self.assertIn("object-fit: contain", css)
        # Video keeps full-bleed cover; only the PDF frame gets internal padding.
        pdf_at = css.find(".work-card__thumb--pdf {")
        self.assertNotEqual(pdf_at, -1)
        self.assertIn("padding", css[pdf_at : pdf_at + 200])
        self.assertIn(".work-card__thumb--loading", css)
        self.assertIn(".work-browse-collection--list", css)
        self.assertIn(".work-card-preview", css)
        # Error and empty must stay visually distinct (Unavailable vs kind label).
        self.assertIn('content: "Unavailable"', css)
        err_at = css.find(".work-card__thumb--error::before")
        empty_at = css.find(".work-card__thumb--empty::before")
        self.assertNotEqual(err_at, -1)
        self.assertNotEqual(empty_at, -1)

    def test_title_clamp_present(self):
        css = _read(_CSS)
        marker = "\n.project-card--work-card .card-title {"
        at = css.find(marker)
        self.assertNotEqual(at, -1)
        block = css[at : at + 300]
        self.assertIn("-webkit-line-clamp: 2", block)
        # Compact list tightens to a single title line without replacing the card rule.
        list_marker = "\n.work-browse-collection--list .project-card--work-card .card-title {"
        list_at = css.find(list_marker)
        self.assertNotEqual(list_at, -1)
        self.assertIn("-webkit-line-clamp: 1", css[list_at : list_at + 120])


if __name__ == "__main__":
    unittest.main()
