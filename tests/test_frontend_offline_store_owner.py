"""The page's offline runtime owns its one offline store connection.

A store made per read opens an IndexedDB connection that stays open for the
page's life, and its reads skip the runtime's merge-repair and eligibility
checks. Reads go through ``prksOfflinePeekEntity`` and the runtime instead.
"""
import re
import unittest
from pathlib import Path

FRONTEND_JS = Path(__file__).resolve().parents[1] / "frontend" / "js"
OWNERS = {"offline-store.js", "offline-runtime.js"}
# TODO: folders.js prksPeekCachedBrowseList moves to a runtime list peek.
PENDING = {"components/folders.js"}


class OfflineStoreOwnerTests(unittest.TestCase):
    def test_only_the_runtime_makes_an_offline_store(self):
        makers = set()
        for path in FRONTEND_JS.rglob("*.js"):
            if re.search(r"\bcreatePrksOfflineStore\s*\(", path.read_text(encoding="utf-8")):
                makers.add(path.relative_to(FRONTEND_JS).as_posix())
        self.assertEqual(makers - OWNERS, PENDING)


if __name__ == "__main__":
    unittest.main()
