"""Research-note wiki links and the Concept create flow."""
import os
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_WORKS = os.path.join(_PROJECT_DIR, "frontend", "js", "components", "works.js")
_CREATE_FLOW_SELFTEST = os.path.join(
    _PROJECT_DIR, "tests", "browser", "run_concept_create_flow_selftest.js"
)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendResearchLinksTests(unittest.TestCase):
    def test_a_wiki_link_escapes_its_work_id_and_leaves_research_markers(self):
        src = _read(_WORKS)

        def function(name):
            start = src.index("function " + name + "(")
            return src[start:src.index("\n}\n", start) + 3]

        script = "\n".join([
            "const window = {};",
            "const prksI18n = { t: (key) => key };",
            function("prksEscapeHtmlLite"),
            function("prksEscapeAttr"),
            function("prksWikiLinkTarget"),
            function("prksReplaceWikiMarkersWithLinks"),
            "process.stdout.write(prksReplaceWikiMarkersWithLinks(",
            "  'See [[Odd|label]]. [[concept:C-1|C]] [[concept-encoded:C%2D1]] [[argument:A-1|A]] [[pdf:p=3]]', { titles: new Map([['odd', ['w\" data-x=\"1&#']]]) }));",
        ])
        proc = subprocess.run(
            ["node", "-e", script], cwd=_PROJECT_DIR, capture_output=True, text=True, timeout=60
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(
            proc.stdout,
            'See <a href="#/works/w%22%20data-x%3D%221%26%23" class="wiki-link-internal">label</a>. '
            "[[concept:C-1|C]] [[concept-encoded:C%2D1]] [[argument:A-1|A]] [[pdf:p=3]]",
        )

    def test_concept_create_flow_owner_scoping_selftest(self):
        proc = subprocess.run(
            ["node", _CREATE_FLOW_SELFTEST],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("concept create-flow selftest ok", proc.stdout)


if __name__ == "__main__":
    unittest.main()
