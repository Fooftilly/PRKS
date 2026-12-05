"""Work credit text: one plain-text rule, owned by the Vue card module."""
from __future__ import annotations

import os
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_CARDS = os.path.join(_ROOT, "frontend", "js", "components", "work-cards.js")
_WORK_LIFECYCLE = os.path.join(
    _ROOT, "frontend-app", "src", "features", "work", "detail-lifecycle.ts"
)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class WorkCardCreditTextTests(unittest.TestCase):
    def test_works_rel_summary_uses_plain_credit_text(self):
        lifecycle = _read(_WORK_LIFECYCLE)
        idx = lifecycle.index("function relSummaryParts(")
        window = lifecycle[idx : idx + 800]
        self.assertIn("workCardCreditText(work)", window)
        self.assertNotIn("prksWorkCardCredit", lifecycle)

    def test_classic_credit_helpers_are_retired(self):
        cards = _read(_CARDS)
        self.assertNotIn("prksWorkCardCreditText", cards)
        self.assertNotIn("prksWorkCardCreditLine", cards)


if __name__ == "__main__":
    unittest.main()
