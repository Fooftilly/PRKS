"""The combined-field rule index names code and tests that exist and agree (ASVS 2.1.2)."""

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


def _functions(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return {node.name for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}


def _test_source(reference: str) -> str:
    path, class_name, test_name = reference.split("::")
    source = (ROOT / path).read_text(encoding="utf-8")
    for node in ast.parse(source).body:
        if isinstance(node, ast.ClassDef) and node.name == class_name:
            for item in node.body:
                if isinstance(item, ast.FunctionDef) and item.name == test_name:
                    return ast.get_source_segment(source, item) or ""
    raise AssertionError(f"{reference} does not exist")


class CombinedFieldRuleIndexTests(unittest.TestCase):
    def test_every_row_names_functions_refusals_and_tests_that_agree(self) -> None:
        rows = _rows()
        self.assertTrue(rows)
        for data, _rule, refusal, enforced, tests in rows:
            with self.subTest(data=data):
                refusals = [text.lower() for text in CODE.findall(refusal)]
                self.assertTrue(refusals, "name the refusal code or message")
                modules: list[Path] = []
                named = 0
                for item in CODE.findall(enforced):
                    if item.endswith(".py"):
                        modules.append(ROOT / item)
                    else:
                        self.assertIn(item, _functions(modules[-1]), modules[-1])
                        named += 1
                self.assertTrue(named, "name the function that enforces the rule")
                code = "\n".join(path.read_text(encoding="utf-8") for path in modules).lower()
                for text in refusals:
                    self.assertIn(text, code, "the refusal is not in a named module")
                references = CODE.findall(tests)
                self.assertTrue(references, "name a test")
                for reference in references:
                    source = _test_source(reference).lower()
                    self.assertTrue(any(text in source for text in refusals),
                                    f"{reference} names none of the refusals")


if __name__ == "__main__":
    unittest.main()
