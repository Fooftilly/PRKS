"""An axe-core scan that did not really run is never a pass."""
from __future__ import annotations

import unittest
from unittest.mock import Mock

from tests.e2e.axe_scan import AXE_PIN, SHELL, describe, scan


def _page(**result: object) -> Mock:
    page = Mock()
    page.evaluate.side_effect = [True, {"version": AXE_PIN, "ran": ["button-name"], "violations": [], **result}]
    return page


class AxeScanTests(unittest.TestCase):
    def test_a_scan_with_another_version_or_without_a_rule_fails(self):
        self.assertEqual(scan(_page(), SHELL)["violations"], [])
        with self.assertRaisesRegex(AssertionError, "pins " + AXE_PIN):
            scan(_page(version="0.0.0"), SHELL)
        with self.assertRaisesRegex(AssertionError, "ran no rule"):
            scan(_page(ran=[]), ".work-detail")

    def test_a_violation_names_its_page_its_rule_and_its_first_elements(self):
        def found(*targets: str) -> dict:
            return {"violations": [{"id": "button-name", "impact": "critical", "help": "Buttons must have text",
                                    "targets": list(targets)}]}

        self.assertEqual(describe("Settings", found("#a", "#b")),
                         ["Settings: button-name (critical), Buttons must have text: #a, #b"])
        self.assertEqual(describe("Settings", found("#a", "#b", "#c", "#d", "#e")),
                         ["Settings: button-name (critical), Buttons must have text: #a, #b, #c and 2 more"])
        self.assertEqual(describe("Settings", {"violations": []}), [])


if __name__ == "__main__":
    unittest.main()
