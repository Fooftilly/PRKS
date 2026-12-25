"""A result row of a picker commits on the primary mouse button only."""
from __future__ import annotations

import glob
import os
import re
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class ComboboxKeysTests(unittest.TestCase):
    def test_result_rows_commit_only_on_the_primary_button(self):
        """A right-click opens the context menu; it never picks a row."""
        handler = re.compile(r"\.onmousedown = \(?(\w+)\)? => \{\s*(?:if \((\w+)\.button !== 0)?")
        for path in glob.glob(os.path.join(_ROOT, "frontend", "js", "**", "*.js"), recursive=True):
            for match in handler.finditer(_read(path)):
                with self.subTest(path=os.path.relpath(path, _ROOT), at=match.start()):
                    self.assertEqual(match.group(2), match.group(1))
        for path in glob.glob(os.path.join(_ROOT, "frontend-app", "src", "**", "*.vue"), recursive=True):
            for match in re.finditer(r"@mousedown(\.[a-z.]+)=", _read(path)):
                if ".prevent" not in match.group(1):
                    continue
                with self.subTest(path=os.path.relpath(path, _ROOT), at=match.start()):
                    self.assertIn(".left", match.group(1))


if __name__ == "__main__":
    unittest.main()
