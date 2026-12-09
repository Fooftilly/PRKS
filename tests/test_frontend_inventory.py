from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from backend.runtime import frontend_inventory


class FrontendInventoryTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.frontend = Path(tmp.name)
        for rel in ("index.html", "sw.js", "vendor/x/x.js"):
            (self.frontend / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.frontend / rel).write_text(rel, encoding="utf-8")
        frontend_inventory.write(self.frontend)

    def test_a_complete_distribution_has_no_problems(self) -> None:
        self.assertTrue(frontend_inventory.is_distribution(self.frontend))
        self.assertEqual(frontend_inventory.problems(self.frontend), [])

    def test_missing_changed_and_extra_files_are_problems(self) -> None:
        (self.frontend / "vendor/x/x.js").unlink()
        (self.frontend / "sw.js").write_text("other", encoding="utf-8")
        (self.frontend / "stray.js").write_text("x", encoding="utf-8")
        self.assertEqual(
            frontend_inventory.problems(self.frontend),
            ["missing: vendor/x/x.js", "changed: sw.js", "extra: stray.js"],
        )

    def test_an_empty_or_unreadable_inventory_is_refused(self) -> None:
        inventory = self.frontend / frontend_inventory.INVENTORY
        for text in ("{not json", json.dumps({"schema": 1, "files": {}}), json.dumps({"schema": 2, "files": {"a": "b"}}),
                     "[]"):
            with self.subTest(text=text):
                inventory.write_text(text, encoding="utf-8")
                self.assertEqual(frontend_inventory.problems(self.frontend), [f"unreadable: {frontend_inventory.INVENTORY}"])

    def test_a_tree_without_an_inventory_is_not_a_distribution(self) -> None:
        (self.frontend / frontend_inventory.INVENTORY).unlink()
        self.assertFalse(frontend_inventory.is_distribution(self.frontend))


if __name__ == "__main__":
    unittest.main()
