"""The browser feature inventory in docs/https.md (ASVS 3.1.1)."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GUIDE = ROOT / "docs" / "https.md"
SHELL_TEXT = ROOT / "frontend-app" / "src" / "i18n" / "locales" / "en" / "shell.json"

# Each browser security or storage feature PRKS relies on, by the start of its row.
REQUIRED = (
    "Secure context",
    "`Strict-Transport-Security`",
    "`Content-Security-Policy`",
    "`SameSite=Strict` cookies",
    "`__Host-` cookie prefix",
    "`HttpOnly` cookies",
    "`X-Content-Type-Options: nosniff`",
    "`Referrer-Policy: no-referrer`",
    "`Origin` header",
    "Fetch Metadata (`Sec-Fetch-Site`)",
    "`Cross-Origin-Opener-Policy`",
    "WebAuthn",
    "Service worker",
    "IndexedDB",
)


def feature_rows() -> dict[str, tuple[str, str]]:
    text = GUIDE.read_text(encoding="utf-8")
    section = re.search(r"^## Browser features\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    if section is None:
        raise AssertionError("docs/https.md has no 'Browser features' section")
    rows: dict[str, tuple[str, str]] = {}
    for line in section.group(1).splitlines():
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) != 3 or cells[0] in ("Feature", "---"):
            continue
        rows[cells[0]] = (cells[1], cells[2])
    return rows


class BrowserFeatureInventoryTests(unittest.TestCase):
    def test_every_required_feature_says_what_it_is_for_and_what_happens_without_it(self):
        rows = feature_rows()
        for feature in REQUIRED:
            with self.subTest(feature=feature):
                matches = [name for name in rows if name.startswith(feature)]
                self.assertEqual(len(matches), 1, sorted(rows))
                used_for, without = rows[matches[0]]
                self.assertTrue(used_for, "no use given")
                self.assertTrue(without, "no behaviour without it given")

    def test_the_checked_rows_name_the_notice_the_page_shows(self):
        ribbon = json.loads(SHELL_TEXT.read_text(encoding="utf-8"))["ribbon"]
        rows = feature_rows()
        for feature, key in (("Secure context (HTTPS, or `localhost`)", "notSecure"), ("Service worker", "noServiceWorker"), ("IndexedDB", "noIndexedDB")):
            with self.subTest(feature=feature):
                self.assertIn("**%s**" % ribbon[key], rows[feature][1])


if __name__ == "__main__":
    unittest.main()
