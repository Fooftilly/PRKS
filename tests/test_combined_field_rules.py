"""The combined-field rule index names code and tests that exist (ASVS 2.1.2)."""

import ast
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "docs" / "api-contract-boundary.md"
CODE = re.compile(r"`([^`]+)`")


def _rows() -> list[list[str]]:
    text = DOC.read_text(encoding="utf-8")
    section = text[text.index("## Combined-field rules"):]
    section = section[:section.index("\n## ", 1)]
    rows = [[cell.strip() for cell in line.strip().strip("|").split(" | ")]
            for line in section.splitlines() if line.startswith("| ")]
    return [row for row in rows[1:] if not row[0].startswith("---")]


def _defined(path: Path) -> dict[str, set[str]]:
    """Top-level function names, and test method names by class."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    out: dict[str, set[str]] = {"": set()}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out[""].add(node.name)
        elif isinstance(node, ast.ClassDef):
            out[node.name] = {item.name for item in node.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))}
    return out


class CombinedFieldRuleIndexTests(unittest.TestCase):
    def test_the_index_has_rows(self) -> None:
        self.assertGreaterEqual(len(_rows()), 17)

    def test_every_row_names_a_function_and_a_test_that_exist(self) -> None:
        for row in _rows():
            data, _rule, enforced, test = row
            with self.subTest(data=data):
                path, *functions = CODE.findall(enforced)
                self.assertTrue(functions, "name the function that enforces the rule")
                defined = _defined(ROOT / path)[""]
                for name in functions:
                    self.assertIn(name, defined, path)
                (reference,) = CODE.findall(test)
                test_path, test_class, test_name = reference.split("::")
                self.assertIn(test_name, _defined(ROOT / test_path).get(test_class, set()), reference)


if __name__ == "__main__":
    unittest.main()
