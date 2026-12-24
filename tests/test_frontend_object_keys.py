"""Maps keyed by member text never read or replace an object prototype (ASVS 15.3.6)."""

import json
import os
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_WORKS = os.path.join(_PROJECT_DIR, "frontend", "js", "components", "works.js")
_RESEARCH_LINKS = os.path.join(_PROJECT_DIR, "frontend", "js", "research-links.js")
_PDF_ANNOTATION_STATE = os.path.join(_PROJECT_DIR, "frontend", "js", "pdf-annotation-state.js")

# Lookups fold case, so only lowercase inherited names can collide.
_INHERITED = ("constructor", "__proto__", "__definegetter__")


def _node(script: str) -> str:
    proc = subprocess.run(["node", "-e", script], cwd=_PROJECT_DIR, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(proc.stderr)
    return proc.stdout


def _functions(path: str, *names: str) -> str:
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    out = []
    for name in names:
        start = src.index("function " + name + "(")
        out.append(src[start:src.index("\n}\n", start) + 3])
    return "\n".join(out)


class WikiTitleKeyTests(unittest.TestCase):
    def render(self, works: list, note: str, *, built: bool = True) -> str:
        script = "\n".join([
            "const window = {};",
            "const prksI18n = { t: (key) => key };",
            _functions(_WORKS, "prksBuildWorkTitleLowerToIdMap", "prksEscapeHtmlLite", "prksEscapeAttr",
                       "prksReplaceWikiMarkersWithLinks"),
            f"const works = {json.dumps(works)};",
            f"const map = {'prksBuildWorkTitleLowerToIdMap(works)' if built else '{}'};",
            f"process.stdout.write(prksReplaceWikiMarkersWithLinks({json.dumps(note)}, map));",
        ])
        return _node(script)

    def test_a_work_titled_like_an_object_property_is_linked(self) -> None:
        for title in _INHERITED:
            with self.subTest(title=title):
                html = self.render([{"id": "w1", "title": title}], f"[[{title}]]")
                self.assertIn('href="#/works/w1"', html)

    def test_a_link_to_an_object_property_without_a_work_is_unresolved(self) -> None:
        for title in _INHERITED:
            for built in (True, False):
                with self.subTest(title=title, built=built):
                    html = self.render([{"id": "w1", "title": "Other"}], f"[[{title}]]", built=built)
                    self.assertNotIn("<a ", html)
                    self.assertIn("wiki-link-unresolved", html)


class ConceptNameKeyTests(unittest.TestCase):
    def render(self, concepts: list, note: str) -> str:
        script = "\n".join([
            "const vm = require('vm');",
            "const sandbox = { module: { exports: {} }, exports: {} };",
            "sandbox.window = sandbox;",
            "vm.createContext(sandbox);",
            f"vm.runInContext(require('fs').readFileSync({json.dumps(_RESEARCH_LINKS)}, 'utf8'), sandbox);",
            "const api = sandbox.module.exports;",
            f"process.stdout.write(api.prksReplaceResearchRefs({json.dumps(note)}, "
            f"{{ concepts: {json.dumps(concepts)}, arguments: [] }}));",
        ])
        return _node(script)

    def test_a_concept_named_like_an_object_property_is_linked(self) -> None:
        for name in _INHERITED:
            with self.subTest(name=name):
                html = self.render([{"id": "c1", "name": name}, {"id": "c2", "name": "Other"}],
                                   f"[[concept:{name}]] [[concept:Other]]")
                self.assertIn('href="#/concepts/c1"', html)
                self.assertIn('href="#/concepts/c2"', html)

    def test_an_alias_named_like_an_object_property_does_not_change_other_links(self) -> None:
        for name in _INHERITED:
            with self.subTest(name=name):
                html = self.render([{"id": "c1", "name": "First", "aliases": [name]}],
                                   "[[concept:name]] [[concept:id]] [[concept:aliases]]")
                self.assertNotIn("<a ", html)

    def test_a_link_to_an_object_property_without_a_concept_is_unresolved(self) -> None:
        for name in _INHERITED:
            with self.subTest(name=name):
                html = self.render([{"id": "c1", "name": "Other"}], f"[[concept:{name}]]")
                self.assertNotIn("<a ", html)

    def test_concept_and_argument_lookups_are_maps(self) -> None:
        # The link tests above also pass with a plain object, because a concept link needs an `.id`.
        with open(_RESEARCH_LINKS, encoding="utf-8") as handle:
            src = handle.read()
        start = src.index("function replaceResearchRefs(")
        body = src[start:src.index("parseResearchMarkup(plainText)", start)]
        self.assertIn("const concepts = new Map();", body)
        self.assertIn("const argumentsMap = new Map();", body)


class AnnotationGeometryKeyTests(unittest.TestCase):
    def test_a_stored_proto_key_does_not_change_the_geometry_prototype(self) -> None:
        script = "\n".join([
            "const vm = require('vm');",
            "const sandbox = { module: { exports: {} }, exports: {}, prksSyncReconcile: {} };",
            "sandbox.window = sandbox;",
            "vm.createContext(sandbox);",
            f"vm.runInContext(require('fs').readFileSync({json.dumps(_PDF_ANNOTATION_STATE)}, 'utf8'), sandbox);",
            "const row = JSON.parse('{\"id\": \"a1\", \"type\": 9, \"__proto__\": {\"rect\": 1}, \"opacity\": 1}');",
            "const n = sandbox.prksNormalizePdfAnnotation(row);",
            "process.stdout.write(JSON.stringify([Object.getPrototypeOf(n.geometry) === vm.runInContext('Object.prototype', sandbox),",
            "  'rect' in n.geometry, Object.keys(n.geometry)]));",
        ])
        self.assertEqual(json.loads(_node(script)), [True, False, ["opacity"]])


if __name__ == "__main__":
    unittest.main()
