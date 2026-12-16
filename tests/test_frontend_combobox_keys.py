"""Work and Folder tag pickers share one combobox keyboard model.

(The path-based Processing inbox card shared it too; it left with the SQLite
runtime, PG-C2 #641.)"""
from __future__ import annotations

import os
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class ComboboxKeysTests(unittest.TestCase):
    def test_tag_editors_commit_through_the_shared_keyboard_model(self):
        ui = _read(os.path.join(_ROOT, "frontend", "js", "ui.js"))
        picker = ui.split("function prksBindPanelTagPicker(", 1)[1].split("\n}", 1)[0]
        self.assertIn("prksBindComboboxKeys", picker)
        self.assertIn("enterCreates: true", picker)
        self.assertIn("div.onmousedown", picker)
        for name in ("work-tag-editor.js", "folder-tag-editor.js"):
            src = _read(os.path.join(_ROOT, "frontend", "js", name))
            self.assertIn("prksSubmitNewTag", src)
            if name == "folder-tag-editor.js":
                self.assertIn("prksBindComboboxKeys", src)
                self.assertIn("enterCreates: true", src)
                self.assertIn("div.onmousedown", src)
                continue
            self.assertIn("root.prksBindPanelTagPicker(input, results", src)

    def test_script_loads_before_the_new_file_binder(self):
        html = _read(os.path.join(_ROOT, "frontend", "index.html"))
        sw = _read(os.path.join(_ROOT, "frontend", "sw.js"))
        self.assertLess(html.index("/js/combobox-keys.js"), html.index("/js/ui.js"))
        self.assertIn("'/js/combobox-keys.js'", sw)


if __name__ == "__main__":
    unittest.main()
