"""The unit runner reports Markdown reads that a docs-only PR would skip."""

from __future__ import annotations

import shutil
import tempfile
import unittest
from pathlib import Path

from scripts.ci.markdown_reads import skipped_reads, watch


class MarkdownReadsTests(unittest.TestCase):
    def test_only_opened_docs_only_markdown_is_reported(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name in ("docs/guide.md", "docs/wiki/Example.md", "DESIGN.md", "notes.txt", "docs/unread.md"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("# x\n", encoding="utf-8")
            opened = watch(folder)
            for name in ("docs/guide.md", "docs/wiki/Example.md", "DESIGN.md", "notes.txt"):
                (root / name).read_text(encoding="utf-8")
            self.assertEqual(skipped_reads(folder, opened), ["docs/guide.md", "docs/wiki/Example.md"])

    def test_a_frontend_build_output_is_not_reported(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            notice = Path(folder, "frontend/vue/THIRD_PARTY_LICENSES.md")
            source = Path(folder, "frontend/vue-notes.md")
            for page in (notice, source):
                page.parent.mkdir(parents=True, exist_ok=True)
                page.write_text("# x\n", encoding="utf-8")
            opened = watch(folder)
            notice.read_text(encoding="utf-8")
            source.read_text(encoding="utf-8")
            self.assertEqual(skipped_reads(folder, opened), ["frontend/vue-notes.md"])

    def test_a_file_outside_the_root_is_not_recorded(self) -> None:
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as other:
            page = Path(other, "guide.md")
            page.write_text("# x\n", encoding="utf-8")
            opened = watch(root)
            page.read_text(encoding="utf-8")
            self.assertEqual(opened, set())

    def test_a_deleted_file_is_not_reported(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            page = Path(folder, "guide.md")
            page.write_text("# x\n", encoding="utf-8")
            opened = watch(folder)
            page.read_text(encoding="utf-8")
            page.unlink()
            self.assertEqual(opened, {"guide.md"})
            self.assertEqual(skipped_reads(folder, opened), [])

    def test_a_copied_file_is_not_a_read(self) -> None:
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryDirectory() as other:
            page = Path(folder, "guide.md")
            page.write_text("# x\n", encoding="utf-8")
            opened = watch(folder)
            shutil.copy2(page, Path(other, "guide.md"))
            self.assertEqual(opened, set())
            page.read_text(encoding="utf-8")
            self.assertEqual(opened, {"guide.md"})


if __name__ == "__main__":
    unittest.main()
