"""The classic Publishers page does not come back."""
import os
import unittest

from tests.english_messages import with_english

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FEATURE = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "publishers")


def _read(*parts: str) -> str:
    with open(os.path.join(*parts), encoding="utf-8") as fh:
        return with_english(fh.read())


class FrontendPublishersPageTests(unittest.TestCase):
    def test_classic_publishers_plumbing_is_gone(self):
        self.assertFalse(
            os.path.exists(os.path.join(_PROJECT_DIR, "frontend", "js", "components", "publishers.js"))
        )
        gone = (
            "fetchPublishersInUse",
            "prksReloadPublishersPage",
            "prksVueReportPublishersRefreshFailure",
            "prksPublishersCreate",
            "prksPublishersAddAlias",
            "prksPublishersRemoveAlias",
            "prksPublishersDelete",
            "prksClosePublishersAliasModal",
            "components/publishers.js",
        )
        sources = {
            "app.js": _read(_PROJECT_DIR, "frontend", "js", "app.js"),
            "api.js": _read(_PROJECT_DIR, "frontend", "js", "api.js"),
            "ui.js": _read(_PROJECT_DIR, "frontend", "js", "ui.js"),
            "index.html": _read(_PROJECT_DIR, "frontend", "index.html"),
            "sw.js": _read(_PROJECT_DIR, "frontend", "sw.js"),
            "env.d.ts": _read(_PROJECT_DIR, "frontend-app", "env.d.ts"),
        }
        for name in os.listdir(_FEATURE):
            sources[name] = _read(_FEATURE, name)
        for source, text in sources.items():
            for token in gone:
                self.assertNotIn(token, text, f"{token} in {source}")
        self.assertIn(
            "'publishers-page-alias-modal': 'prksVueClosePublishersAliasModal'",
            sources["ui.js"],
        )


if __name__ == "__main__":
    unittest.main()
