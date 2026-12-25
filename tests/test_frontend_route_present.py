"""Route-surface presentation has one coordinator entry that owns the host."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_JS = ROOT / "frontend" / "js"
APP = FRONTEND_JS / "app.js"


class RouteSurfacePresentContracts(unittest.TestCase):
    def test_only_the_shared_presenter_creates_route_hosts(self):
        hits = []
        for path in FRONTEND_JS.rglob("*.js"):
            text = path.read_text()
            count = text.count("setAttribute('data-prks-vue-route-host'")
            if count:
                hits.append((path.name, count))
        self.assertEqual(hits, [("app.js", 1)])

    def test_envelope_overrides_caller_fields(self):
        app = APP.read_text()
        present = app[app.index("function prksPresentVueRoute(") : app.index("async function prksReloadTagsVocabulary")]
        envelope = present[present.index("Object.assign({}, fields, {") :]
        envelope = envelope[: envelope.index("});")]
        for key in ("feature: feature", "owner: ctx", "shell:"):
            self.assertIn(key, envelope)


if __name__ == "__main__":
    unittest.main()
