"""Candidate integration freshness classifier (#1761): rules, both directions, fail-closed cases."""

from __future__ import annotations

import json
import random
import re
import time
import unittest
from pathlib import Path
from unittest import mock

from scripts.ci import freshness_policy as fp
from scripts.ci.freshness_policy import MASTER, PULL, Changed, Judge, Universe

MANIFEST = {"name": "app", "description": "old", "dependencies": {"vue": "3.5.0", "idb": "8.0.0"},
            "devDependencies": {"vite": "7.0.0"}}
TEST_GATE = """
name: PRKS Test Gate
on: pull_request
jobs:
  unit:
    runs-on: ubuntu-24.04
    steps:
      - uses: ./.github/actions/docs-scope
      - run: python run_tests.py
      - name: Report timing
        continue-on-error: true
        run: python scripts/ci/ci_timing.py
"""
E2E_GATE = """
name: E2E
on: pull_request
jobs:
  e2e:
    runs-on: ubuntu-24.04
    steps:
      - run: python tests/e2e/run.py --ci-plan
"""
DEPLOY = """
name: Deployment validation
on: pull_request
jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - run: python scripts/ci/deploy_scope.py --base x
"""
ACTIONLINT = """
name: actionlint
on: pull_request
jobs:
  lint:
    runs-on: ubuntu-24.04
    steps:
      - run: actionlint
"""
TEXTS = {
    "frontend-app/package.json": json.dumps(MANIFEST),
    "frontend-app/src/main.ts": "import { createApp } from 'vue'\nimport App from './App.vue'\n",
    "frontend-app/src/App.vue": "<script setup lang=\"ts\">\nimport { ref } from 'vue'\n</script>\n",
    "frontend-app/src/store.ts": "import { openDB } from 'idb'\nexport const db = openDB\n",
    "frontend-app/src/features/work/view.ts": "import { db } from '../../store'\nexport const v = db\n",
    "frontend-app/src/features/folders/list.ts": "export const folders = 1\n",
    "frontend-app/src/features/folders/tree.ts": "export const tree = 2\n",
    "frontend-app/src/api/works.ts": "export const load = () => fetch('/api/works/1')\n",
    "frontend-app/src/alias.ts": "import { x } from '@/shared/x'\nexport const y = x\n",
    "frontend-app/src/lazy.ts": "export const load = (name: string) => import(name)\n",
    "tools/pdf-viewer/package.json": json.dumps({"name": "viewer", "dependencies": {"react": "19.0.0"}}),
    "frontend-app/src/widgets/viewer.tsx": "import { Menu } from './selection-menu'\nexport const V = Menu\n",
    "frontend-app/src/widgets/selection-menu.tsx": "import { pick } from './pick.js'\nexport const Menu = pick\n",
    "frontend-app/src/widgets/pick.ts": "export const pick = 1\n",
    "frontend-app/src/widgets/toolbar.jsx": "export const Toolbar = 1\n",
    "frontend/js/folder-state.js": "(function (root) {\n  root.prksFolderState = {};\n})(this);\n",
    "frontend/js/components/folders.js": "(function (root) {\n  const s = root.prksFolderState;\n})(this);\n",
    "frontend/js/components/playlists.js": "(function (root) {\n  root.addEventListener('prks:playlist-saved', f);\n})(this);\n",
    "frontend/js/playlist-state.js": "(function (root) {\n  root.dispatchEvent(new CustomEvent('prks:playlist-saved'));\n})(this);\n",
    "frontend/js/app.js": "const shell = 1\n",
    "frontend/index.html": "<script src=\"js/app.js\"></script>\n",
    "backend/__init__.py": "",
    "backend/api/__init__.py": "from backend.api import folders, works\n",
    "backend/api/works.py": ("from backend.api_contract.works import WorkDto\n"
                             "ROUTES = (route(\"GET\", \"/api/works/{id}\", read),)\n"
                             "def read(req):\n    from backend.domain.works.commands import read_work\n"),
    "backend/api/folders.py": "ROUTES = (route(\"GET\", \"/api/folders\", read),)\n",
    "backend/api_contract/__init__.py": "",
    "backend/api_contract/works.py": "class WorkDto: pass\n",
    "backend/domain/__init__.py": "",
    "backend/domain/works/__init__.py": "",
    "backend/domain/works/commands.py": "from backend.db.database import query\n",
    "backend/domain/works/rules.py": "LIMIT = 1\n",
    "backend/db/__init__.py": "",
    "backend/db/database.py": "def query(): pass\n",
    "backend/jobs/__init__.py": "",
    "backend/jobs/worker.py": "import json\n",
    "backend/plugins.py": "import importlib\ndef load(name):\n    return importlib.import_module(name)\n",
    "tests/__init__.py": "",
    "tests/works_fixtures.py": "from backend.domain.works.commands import read_work\n",
    "tests/test_works.py": "from tests.works_fixtures import read_work\n",
    "tests/test_api_works.py": "from backend.api.works import read\n",
    "tests/test_routes.py": "from backend.api import ROUTES\n",
    "tests/test_vectors.py": "VECTORS = 'tests/fixtures/vectors.json'\n",
    "tests/e2e/test_folders_durable.py": "FEATURES = ()\n",
    "run_tests.py": "import unittest\n",
    "tests/e2e/run.py": "from tests.e2e import harness\n",
    "tests/e2e/harness.py": "import json\n",
    "tests/e2e/__init__.py": "",
    "scripts/__init__.py": "",
    "scripts/ci/__init__.py": "",
    "scripts/ci/ci_timing.py": "import json\n",
    "scripts/ci/deploy_scope.py": "import json\n",
    "scripts/ci/other.py": "import json\n",
    "Dockerfile": "FROM python:3.14-slim\nCOPY backend/ /app/backend/\nCOPY prks_app.py /app/\n",
    "prks_app.py": "import backend\n",
    ".github/workflows/test-gate.yml": TEST_GATE,
    ".github/workflows/e2e-gate.yml": E2E_GATE,
    ".github/workflows/deployment-validation.yml": DEPLOY,
    ".github/workflows/actionlint.yml": ACTIONLINT,
    ".github/workflows/scheduled-report.yml": "name: report\non: schedule\njobs: {}\n",
    ".github/actions/docs-scope/action.yml": "name: docs\nruns:\n  using: composite\n  steps: []\n",
}
DATA = ("tests/fixtures/vectors.json", "frontend/css/style.css", "backend/db/schema/045_x.sql",
        "requirements.txt", "requirements-dev.txt", "frontend-app/package-lock.json", "assets/orphan.bin",
        "backend/media/blank.png")


def universe(extra: dict[str, str] | None = None) -> Universe:
    texts = {**TEXTS, **(extra or {})}
    return Universe(set(texts) | set(DATA), texts)


def mod(path: str, side: str, old: str | None = None, new: str | None = None, previous: str = "") -> Changed:
    text = TEXTS.get(path, "x = 1\n")
    changed = text + ("env:\n  CHANGED: 1\n" if path.endswith(".yml") else "\n")
    return Changed(path, side, text if old is None else old, changed if new is None else new, previous)


def decide(*changes: Changed, extra: dict[str, str] | None = None) -> fp.Decision:
    return Judge(universe(extra), changes).decide()


def both_ways(test: unittest.TestCase, theirs: str, ours: str, *, related: bool, rule: str = "") -> None:
    for a, b in ((theirs, ours), (ours, theirs)):
        with test.subTest(master=a, pull=b):
            decision = decide(mod(a, MASTER), mod(b, PULL))
            test.assertEqual(decision.state, "failure" if related else "success", decision.reasons)
            if rule:
                test.assertIn(rule, {reason.rule for reason in decision.reasons})


class SubstanceTests(unittest.TestCase):
    def manifest(self, **changes: object) -> str:
        return json.dumps({**MANIFEST, **changes})

    def test_manifest_metadata_is_inert(self):
        decision = decide(mod("frontend-app/package.json", MASTER, new=self.manifest(description="new")),
                          mod("frontend-app/src/main.ts", PULL))
        self.assertEqual(decision.state, "success")
        self.assertIn("package metadata only", decision.inert[0])

    def test_a_changed_pin_reaches_only_its_importers(self):
        pin = mod("frontend-app/package.json", MASTER, new=self.manifest(dependencies={"vue": "3.5.0", "idb": "8.1.0"}))
        decision = decide(pin, mod("frontend-app/src/features/work/view.ts", PULL))
        self.assertEqual(decision.state, "failure")
        self.assertIn("dependency", {reason.rule for reason in decision.reasons})
        self.assertIn("(idb)", decision.reasons[0].path)
        self.assertEqual(decide(pin, mod("frontend-app/src/features/folders/list.ts", PULL)).state, "success")
        self.assertEqual(decide(pin, mod("backend/jobs/worker.py", PULL)).state, "success")

    def test_a_removed_package_still_reaches_its_importers(self):
        removed = json.dumps({**MANIFEST, "dependencies": {"vue": "3.5.0"}})
        pin = Changed("frontend-app/package.json", MASTER, json.dumps(MANIFEST), removed)
        extra = {"frontend-app/package.json": removed}
        decision = decide(pin, mod("frontend-app/src/features/work/view.ts", PULL), extra=extra)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)
        decision = decide(pin, mod("frontend-app/src/store.ts", PULL), extra=extra)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)

    def test_a_pin_changed_by_the_pull_request_relates_to_master_importers(self):
        pin = mod("frontend-app/package.json", PULL, new=self.manifest(dependencies={"vue": "3.6.0", "idb": "8.0.0"}))
        self.assertEqual(decide(mod("frontend-app/src/App.vue", MASTER), pin).state, "failure")

    def test_toolchain_changes_reach_the_whole_root_and_its_built_pages(self):
        dev = mod("frontend-app/package.json", MASTER, new=self.manifest(devDependencies={"vite": "8.0.0"}))
        for other, related in (("frontend-app/src/features/folders/list.ts", True),
                               ("frontend/js/components/folders.js", True), ("tests/e2e/test_folders_durable.py", True),
                               ("backend/jobs/worker.py", False)):
            with self.subTest(other=other):
                self.assertEqual(decide(dev, mod(other, PULL)).state, "failure" if related else "success")
        unknown = mod("frontend-app/package.json", MASTER, new=self.manifest(scripts={"build": "vite"}))
        self.assertEqual(decide(unknown, mod("frontend-app/src/features/folders/list.ts", PULL)).state, "failure")

    def test_unparsable_manifests_and_new_files_are_substantive(self):
        self.assertFalse(fp.substance("frontend-app/package.json", "{", "{}").inert)
        self.assertFalse(fp.substance("frontend-app/package.json", None, "{}").inert)
        self.assertTrue(fp.substance("frontend-app/package.json", "{}", "{}").inert)

    def test_lockfile(self):
        old = {"name": "app", "version": "1.0.0", "packages": {"": {"name": "app", "version": "1.0.0"},
                                                               "node_modules/vue": {"version": "3.5.0"}}}
        bump = {**old, "version": "1.0.1", "packages": {**old["packages"], "": {"name": "app", "version": "1.0.1"}}}
        self.assertTrue(fp.substance("frontend-app/package-lock.json", json.dumps(old), json.dumps(bump)).inert)
        real = {**old, "packages": {**old["packages"], "node_modules/vue": {"version": "3.5.1"}}}
        self.assertFalse(fp.substance("frontend-app/package-lock.json", json.dumps(old), json.dumps(real)).inert)

    def test_requirements_comments_are_inert_and_pins_are_not(self):
        self.assertTrue(fp.substance("requirements.txt", "a==1\n", "# why\na==1  # note\n\n").inert)
        decision = decide(mod("requirements.txt", MASTER, "a==1\n", "a==2\n"), mod("backend/jobs/worker.py", PULL))
        self.assertEqual(decision.state, "failure")
        self.assertEqual(decision.reasons[0].rule, "shared")
        self.assertEqual(decide(mod("requirements-dev.txt", MASTER, "a==1\n", "a==2\n"),
                                mod("frontend-app/src/main.ts", PULL)).state, "success")

    def test_workflow_formatting_is_inert(self):
        reformatted = TEST_GATE.replace("jobs:", "# a comment\njobs:")
        self.assertEqual(decide(mod(".github/workflows/test-gate.yml", MASTER, new=reformatted),
                                mod("backend/jobs/worker.py", PULL)).state, "success")
        self.assertFalse(fp.substance(".github/workflows/x.yml", "a: [", "a: 1").inert)

    def test_a_workflow_value_that_changes_type_is_substantive(self):
        path = ".github/workflows/test-gate.yml"
        for old, new in (("shard: [1, 2, 3, 4]", "shard: [true, 2, 3, 4]"), ("n: 1", "n: 1.0"),
                         ("flag: yes", "flag: true"), ("v: '1'", "v: 1"), ("n: 1", "n: 01")):
            with self.subTest(old=old, new=new):
                self.assertFalse(fp.substance(path, old + "\n", new + "\n").inert)
        self.assertTrue(fp.substance(path, "v: 'x'  # c\n", 'v: "x"\n').inert)
        self.assertTrue(fp.substance(path, "m: {a: 1, b: 2}\n", "m:\n  b: 2\n  a: 1\n").inert)

    def test_a_workflow_too_large_to_compare_is_substantive(self):
        path = ".github/workflows/test-gate.yml"
        bomb = "a0: &a0 [x, x]\n" + "".join(f"a{n}: &a{n} [*a{n - 1}, *a{n - 1}]\n" for n in range(1, 31))
        start = time.monotonic()
        self.assertFalse(fp.substance(path, bomb + "# c\n", bomb).inert)
        self.assertLess(time.monotonic() - start, 10)
        self.assertIsNone(fp.evidence_view(bomb + "jobs: {}\n"))
        self.assertEqual(fp._evidence_texts(bomb + "jobs: {}\n"), [bomb + "jobs: {}\n"])
        start = time.monotonic()
        for side in (MASTER, PULL):
            with self.subTest(side=side):
                gate = Changed(path, side, TEXTS[path], bomb + TEXTS[path])
                worker = mod("backend/jobs/worker.py", PULL if side == MASTER else MASTER)
                self.assertEqual(decide(gate, worker).state, "failure")
        self.assertLess(time.monotonic() - start, 10)
        deep = "v: " + "[" * (fp.MAX_YAML_DEPTH + 1) + "{}" + "]" * (fp.MAX_YAML_DEPTH + 1) + "\n"
        self.assertFalse(fp.substance(path, deep, deep.replace("{}", "{a: 1}")).inert)

    def test_json_and_requirements_values_keep_their_type_and_hash(self):
        self.assertFalse(fp.substance("frontend-app/package.json", self.manifest(private=True),
                                      self.manifest(private=1)).inert)
        self.assertFalse(fp.substance("requirements.txt", "pkg @ https://x/a.whl#sha256=1\n",
                                      "pkg @ https://x/a.whl#sha256=2\n").inert)
        self.assertTrue(fp.substance("requirements.txt", "pkg==1  # old\n", "pkg==1 # new\n").inert)


class ModuleTests(unittest.TestCase):
    def test_route_families_sharing_a_folder_are_independent(self):
        both_ways(self, "backend/api/works.py", "backend/api/folders.py", related=False)

    def test_a_domain_package_and_a_vue_feature_are_one_module(self):
        both_ways(self, "backend/domain/works/commands.py", "backend/domain/works/rules.py", related=True,
                  rule="module")
        both_ways(self, "frontend-app/src/features/folders/list.ts", "frontend-app/src/features/folders/tree.ts",
                  related=True, rule="module")
        both_ways(self, "frontend-app/src/features/folders/list.ts", "frontend-app/src/features/work/view.ts",
                  related=False)

    def test_an_e2e_feature_relates_its_test_module_and_its_product_files(self):
        both_ways(self, "tests/e2e/test_folders_durable.py", "frontend/js/components/folders.js", related=True, rule="module")

    def test_unrelated_tests_and_workflows(self):
        both_ways(self, "tests/test_works.py", "tests/test_vectors.py", related=False)
        both_ways(self, ".github/workflows/scheduled-report.yml", "backend/jobs/worker.py", related=False)


class DependencyTests(unittest.TestCase):
    def test_transitive_python_imports_in_both_directions(self):
        both_ways(self, "backend/db/database.py", "tests/test_works.py", related=True, rule="dependency")
        decision = decide(mod("backend/db/database.py", MASTER), mod("tests/test_works.py", PULL))
        self.assertIn("tests/works_fixtures.py", decision.reasons[0].full())

    def test_a_parent_initializer_does_not_spread_to_its_siblings(self):
        both_ways(self, "backend/api/folders.py", "tests/test_api_works.py", related=False)
        both_ways(self, "backend/api/__init__.py", "tests/test_api_works.py", related=True, rule="dependency")
        both_ways(self, "backend/api/folders.py", "tests/test_routes.py", related=True, rule="dependency")

    def test_tsx_jsx_and_js_suffixes(self):
        both_ways(self, "frontend-app/src/widgets/pick.ts", "frontend-app/src/widgets/viewer.tsx", related=True,
                  rule="dependency")
        both_ways(self, "frontend-app/src/widgets/toolbar.jsx", "frontend-app/src/widgets/viewer.tsx", related=False)

    def test_a_root_relative_import_resolves_against_the_web_root(self):
        extra = {"frontend/js/pdf-install.js": "export const install = 1;\n",
                 "frontend/js/components/viewer.js": "import { install } from '/js/pdf-install.js';\n"}
        for a, b in (("frontend/js/pdf-install.js", "frontend/js/components/viewer.js"),
                     ("frontend/js/components/viewer.js", "frontend/js/pdf-install.js")):
            with self.subTest(master=a):
                decision = decide(mod(a, MASTER), mod(b, PULL), extra=extra)
                self.assertEqual(decision.state, "failure", decision.reasons)
                self.assertIn("dependency", {reason.rule for reason in decision.reasons})

    def test_vue_single_file_components(self):
        both_ways(self, "frontend-app/src/App.vue", "frontend-app/src/main.ts", related=True)

    def test_classic_script_globals_and_events(self):
        both_ways(self, "frontend/js/folder-state.js", "frontend/js/components/folders.js", related=True,
                  rule="dependency")
        both_ways(self, "frontend/js/playlist-state.js", "frontend/js/components/playlists.js", related=True)

    def test_the_http_contract_ends_at_the_route_family(self):
        both_ways(self, "backend/api/works.py", "frontend-app/src/api/works.ts", related=True, rule="dependency")
        both_ways(self, "backend/api_contract/works.py", "frontend-app/src/api/works.ts", related=True)
        both_ways(self, "backend/domain/works/rules.py", "frontend-app/src/api/works.ts", related=False)
        both_ways(self, "backend/api/folders.py", "frontend-app/src/api/works.ts", related=False)

    def test_a_code_file_that_names_a_data_file(self):
        both_ways(self, "tests/fixtures/vectors.json", "tests/test_vectors.py", related=True, rule="dependency")

    def test_a_path_cited_in_a_comment_or_docstring_is_not_read(self):
        cited = {
            "backend/sync/protocol.py": '"""Envelope rules (``tests/fixtures/vectors.json``)."""\n# see frontend/css/style.css\n',
            "frontend/js/scope.js": "/* tests/fixtures/vectors.json */\n// frontend/css/style.css\nconst a = 1\n",
            "scripts/run.sh": "# tests/fixtures/vectors.json\necho ok\n",
        }
        for reader, text in cited.items():
            with self.subTest(reader=reader, where="tip"):
                self.assertEqual(decide(mod("tests/fixtures/vectors.json", MASTER), mod(reader, PULL),
                                        extra=cited).state, "success")
            with self.subTest(reader=reader, where="changed version"):
                self.assertEqual(decide(mod("tests/fixtures/vectors.json", MASTER),
                                        Changed(reader, PULL, None, text)).state, "success")
                quoted = text + ('X = "tests/fixtures/vectors.json"\n' if reader.endswith(".py") else
                                 'const x = "tests/fixtures/vectors.json"\n' if reader.endswith(".js") else
                                 "cat tests/fixtures/vectors.json\n")
                self.assertEqual(decide(mod("tests/fixtures/vectors.json", MASTER),
                                        Changed(reader, PULL, None, quoted)).state, "failure")
        read = {"scripts/load.py": 'PATH = f"tests/fixtures/{name}"\nOTHER = "tests/fixtures/vectors.json"\n'}
        self.assertEqual(decide(mod("tests/fixtures/vectors.json", MASTER), mod("scripts/load.py", PULL),
                                extra=read).state, "failure")

    def test_a_reader_takes_the_bytes_not_what_the_file_names(self):
        extra = {"scripts/ci/pages.py": 'PAGE = "frontend/index.html"\n'}
        decision = decide(mod("scripts/ci/pages.py", MASTER), mod("frontend/index.html", PULL),
                          mod("frontend/js/app.js", PULL), extra=extra)
        self.assertEqual(decision.state, "failure")
        reached = {reason.path for reason in decision.reasons if reason.rule == "dependency"}
        self.assertEqual(reached, {"frontend/index.html"})

    def test_a_file_name_shared_by_several_files_is_not_a_reference(self):
        extra = {"docs/a/NOTES.json": "{}", "docs/b/NOTES.json": "{}", "scripts/ci/notes.py": 'NAME = "NOTES.json"\n'}
        self.assertEqual(decide(mod("docs/a/NOTES.json", MASTER, new="{\"a\": 1}"),
                                mod("scripts/ci/notes.py", PULL), extra=extra).state, "success")
        unique = {"docs/a/NOTES.json": "{}", "scripts/ci/notes.py": 'NAME = "NOTES.json"\n'}
        self.assertEqual(decide(mod("docs/a/NOTES.json", MASTER, new="{\"a\": 1}"),
                                mod("scripts/ci/notes.py", PULL), extra=unique).state, "failure")

    def test_a_workflow_reaches_the_files_it_names_but_not_their_imports(self):
        extra = {".github/workflows/nightly.yml": ("name: nightly\non: schedule\njobs:\n  run:\n    steps:\n"
                                                   "      - run: python scripts/ci/other.py\n"),
                 "scripts/ci/other.py": "from scripts.ci import ci_timing\n"}
        self.assertEqual(decide(mod("scripts/ci/other.py", MASTER), mod(".github/workflows/nightly.yml", PULL),
                                extra=extra).state, "failure")
        self.assertEqual(decide(mod("scripts/ci/ci_timing.py", MASTER), mod(".github/workflows/nightly.yml", PULL),
                                extra=extra).state, "success")

    def test_a_rename_into_unread_markdown_keeps_its_old_path(self):
        moved = Changed("docs/vectors.md", MASTER, "{}", "# Vectors\n", previous="tests/fixtures/vectors.json")
        self.assertEqual(decide(moved, mod("tests/test_vectors.py", PULL)).state, "failure")

    def test_a_new_reference_in_the_other_side_relates_to_a_changed_data_file(self):
        new = Changed("scripts/ci/read_vectors.py", PULL, None,
                      'import json\nDATA = json.load(open("tests/fixtures/vectors.json"))\n')
        changed = mod("tests/fixtures/vectors.json", MASTER, new="{\"a\": 1}")
        self.assertEqual(decide(changed, new).state, "failure")
        self.assertEqual(decide(mod("tests/fixtures/vectors.json", PULL, new="{}"),
                                Changed("scripts/ci/read_vectors.py", MASTER, None, 'P = "tests/fixtures/vectors.json"\n')
                                ).state, "failure")
        joined = Changed("scripts/ci/read_vectors.py", PULL, None, 'P = ("tests/fixtures/vec" "tors.json")\n')
        decision = decide(changed, joined)
        self.assertIn(("dependency", "tests/fixtures/vectors.json", "scripts/ci/read_vectors.py"),
                      {(reason.rule, reason.path, reason.other) for reason in decision.reasons}, decision.reasons)

    def test_an_unchanged_rename_still_relates_at_its_old_name(self):
        moved = Changed(".github/workflows/gate-renamed.yml", PULL, TEST_GATE, TEST_GATE,
                        previous=".github/workflows/test-gate.yml")
        self.assertEqual(decide(mod(".github/workflows/test-gate.yml", MASTER), moved).state, "failure")

    def test_a_rename_reads_its_old_text_as_the_old_kind(self):
        # Only the old shell text names the database module.
        old = "#!/bin/sh\npython backend/db/database.py\n"
        moved = Changed("scripts/ci/run.py", PULL, old, "x = 1\n", previous="scripts/ci/run.sh")
        decision = decide(mod("backend/db/database.py", MASTER), moved)
        self.assertEqual(decision.state, "failure")
        self.assertIn(("dependency", "backend/db/database.py", "scripts/ci/run.py"),
                      {(reason.rule, reason.path, reason.other) for reason in decision.reasons}, decision.reasons)

    def test_a_typescript_config_of_an_unknown_shape_falls_back(self):
        exists = {"frontend-app/base.json"}.__contains__
        for shape in ({"files": 42}, {"include": "src"}, {"extends": 3}, {"files": [1]}):
            with self.subTest(shape=shape):
                edges = fp.tsconfig_edges("frontend-app/tsconfig.json", json.dumps(shape), [], exists)
                self.assertEqual(edges.dynamic, "unparsable TypeScript config")
        edges = fp.tsconfig_edges("frontend-app/tsconfig.json", json.dumps({"extends": ["./base.json"]}), [], exists)
        self.assertEqual(edges.strong, {"frontend-app/base.json"})

    def test_a_typescript_config_relates_to_the_files_it_checks(self):
        config = json.dumps({"compilerOptions": {"strict": True},
                             "files": ["../frontend/js/app.js"], "include": ["src/widgets/**/*.tsx"]})
        extra = {"frontend-app/tsconfig.classic.json": config}
        stricter = config.replace("true", "false")
        configured = Changed("frontend-app/tsconfig.classic.json", MASTER, config, stricter)
        self.assertEqual(decide(configured, mod("frontend/js/app.js", PULL), extra=extra).state, "failure")
        self.assertEqual(decide(mod("frontend/js/app.js", MASTER),
                                Changed("frontend-app/tsconfig.classic.json", PULL, config, stricter),
                                extra=extra).state, "failure")
        self.assertEqual(decide(mod("frontend-app/tsconfig.classic.json", MASTER, new=config.replace("true", "false")),
                                mod("frontend-app/src/widgets/toolbar.jsx", PULL), extra=extra).state, "success")
        for added, state in (("frontend-app/src/widgets/viewer.tsx", "failure"),
                             ("frontend-app/src/widgets/deep/panel.tsx", "failure"),
                             ("frontend-app/src/widgets/deep/panel.ts", "success")):
            with self.subTest(added=added):
                decision = decide(configured, Changed(added, PULL, None, "export {};\n"), extra=extra)
                self.assertEqual(decision.state, state, decision.reasons)
                reverse = decide(Changed(added, MASTER, None, "export {};\n"),
                                 Changed("frontend-app/tsconfig.classic.json", PULL, config, stricter), extra=extra)
                self.assertEqual(reverse.state, state, reverse.reasons)

    def test_a_rename_keeps_the_shared_scope_and_gates_of_its_old_name(self):
        retired = Changed("docs/retired-requirements.txt", MASTER, "a==1\n", "a==1\n", previous="requirements.txt")
        decision = decide(retired, mod("backend/jobs/worker.py", PULL))
        self.assertEqual(decision.state, "failure", decision.reasons)
        self.assertIn("shared", {reason.rule for reason in decision.reasons})
        moved = Changed("docs/worker.txt", PULL, "x = 1\n", "x = 1\n", previous="tests/test_worker.py")
        decision = decide(mod("requirements-dev.txt", MASTER, "a==1\n", "a==2\n"), moved)
        self.assertIn("shared", {reason.rule for reason in decision.reasons})
        gate = ".github/workflows/test-gate.yml"
        renamed = Changed("docs/old-test-gate.yml", MASTER, TEXTS[gate], TEXTS[gate], previous=gate)
        decision = decide(renamed, mod("docs/notes.txt", PULL))
        self.assertIn("evidence", {reason.rule for reason in decision.reasons})

    def test_renames_count_at_both_names(self):
        decision = decide(mod("backend/db/database.py", MASTER),
                          Changed("backend/db/store.py", PULL, TEXTS["backend/db/database.py"], "x = 2\n",
                                  previous="backend/db/database.py"))
        self.assertEqual(decision.state, "failure")
        moved = Changed("tests/fixtures/moved.py", MASTER, TEXTS["tests/works_fixtures.py"],
                        TEXTS["tests/works_fixtures.py"], previous="tests/works_fixtures.py")
        self.assertEqual(decide(moved, mod("tests/test_works.py", PULL)).state, "failure")

    def test_a_deleted_module_still_relates_through_unchanged_importers(self):
        extra = {"backend/helper.py": "from backend import old\n", "scripts/entry.py": "import backend.helper\n"}
        gone = Changed("backend/old.py", MASTER, "x = 1\n", None)
        decision = decide(gone, mod("scripts/entry.py", PULL), extra=extra)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)

    def test_a_global_that_only_a_changed_version_defines_still_relates(self):
        provider = "(function (root) {\n  root.prksExample = () => 1;\n})(this);\n"
        gone = Changed("frontend/js/old-provider.js", MASTER, provider, None)
        consumer = Changed("frontend/js/custom-consumer.js", PULL, None, "window.prksExample();\n")
        decision = decide(gone, consumer)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)

        extra = {"frontend-app/src/bridge.ts": "export const run = () => window.prksExample()\n",
                 "frontend-app/src/entry.ts": "import { run } from './bridge'\nexport const go = run\n"}
        decision = decide(gone, mod("frontend-app/src/entry.ts", PULL), extra=extra)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)
        self.assertEqual(decide(gone, mod("frontend-app/src/features/folders/list.ts", PULL)).state, "success")

    def test_a_route_that_only_a_changed_controller_version_serves_still_relates(self):
        works = "backend/api/works.py"
        moved = TEXTS[works].replace("/api/works/{id}", "/api/replacement/{id}")
        renamed = Changed(works, MASTER, TEXTS[works], moved)
        extra = {works: moved}
        client = Changed("frontend-app/src/custom-client.ts", PULL, None, "export const c = fetch('/api/works/2')\n")
        decision = decide(renamed, client, extra=extra)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)

        extra["frontend-app/src/loader.ts"] = "import { load } from './api/works'\nexport const l = load\n"
        decision = decide(renamed, mod("frontend-app/src/loader.ts", PULL), extra=extra)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)
        self.assertEqual(decide(renamed, mod("frontend-app/src/features/folders/list.ts", PULL),
                                extra=extra).state, "success")

    def test_a_contract_that_a_controller_stops_importing_still_relates_to_its_clients(self):
        works, old, new = "backend/api/works.py", "backend/api_contract/works.py", "backend/api_contract/v2.py"
        switched = TEXTS[works].replace("api_contract.works import WorkDto", "api_contract.v2 import WorkDto")
        extra = {works: switched, new: "class WorkDto: pass\n", old: "class WorkDto: x = 1\n"}
        client = Changed("frontend-app/src/custom-client.ts", PULL, None, "export const c = fetch('/api/works/2')\n")
        decision = decide(Changed(works, MASTER, TEXTS[works], switched), mod(old, MASTER, new=extra[old]), client,
                          extra=extra)
        self.assertIn(old, {reason.path for reason in decision.reasons}, decision.reasons)

    def test_the_root_folder_fallback_holds_root_level_files(self):
        loader = Changed("loader.py", MASTER, "x = 1\n", "import importlib\ndef load(name):\n"
                         "    return importlib.import_module(name)\n")
        decision = decide(loader, Changed("plugin.py", PULL, None, "x = 1\n"))
        self.assertIn("fallback", {reason.rule for reason in decision.reasons}, decision.reasons)
        self.assertEqual(decide(loader, mod("backend/jobs/worker.py", PULL)).state, "success")

    def test_a_deleted_harness_file_keeps_its_gate(self):
        harness = "tests/e2e/harness.py"
        texts = {name: text for name, text in TEXTS.items() if name != harness}
        tip = Universe(set(texts) | set(DATA), texts)
        gone = Changed(harness, MASTER, TEXTS[harness], None)
        client = Changed("frontend-app/src/example-client.ts", PULL, None, "export const c = 1\n")
        decision = Judge(tip, [gone, client]).decide()
        self.assertIn(("evidence", harness), {(reason.rule, reason.path) for reason in decision.reasons},
                      decision.reasons)
        self.assertEqual(Judge(tip, [gone, mod("scripts/ci/other.py", PULL)]).decide().state, "success")

    def test_a_deleted_contract_still_relates_to_clients_of_its_route(self):
        contract = "backend/api_contract/works.py"
        texts = {name: text for name, text in TEXTS.items() if name != contract}
        tip = Universe(set(texts) | set(DATA), texts)
        gone = Changed(contract, MASTER, TEXTS[contract], None)
        client = Changed("frontend-app/src/custom-client.ts", PULL, None, "export const c = fetch('/api/works/2')\n")
        decision = Judge(tip, [gone, client]).decide()
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)
        self.assertIn(contract, {reason.path for reason in decision.reasons})

    def test_a_route_constant_names_its_family(self):
        works = "backend/api/works.py"
        before = ('COLLECTION = "/api/works"\n_ID = COLLECTION + "/{id}"\n'
                  'ROUTES = (route("GET", COLLECTION, read), route("GET", _ID + "/pdf", read))\n')
        after = before.replace('"/api/works"', '"/api/replacement"')
        self.assertEqual(fp.route_families(before), {"works"})
        chain = "".join(f'A{n} = A{n + 1} + "/x"\n' for n in range(80000)) + 'A80000 = "/api/works"\n'
        start = time.monotonic()
        self.assertEqual(fp.route_families(chain + 'R = route("GET", A0, read)\n'), {"works"})
        self.assertLess(time.monotonic() - start, 2)
        self.assertEqual(fp.route_families('B = C + "/x"\nC = B + "/y"\nR = route("GET", B, read)\n'), set())
        moved = Changed(works, MASTER, before, after)
        client = Changed("frontend-app/src/custom-client.ts", PULL, None, "export const c = fetch('/api/works/2')\n")
        decision = decide(moved, client, extra={works: after})
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)
        unchanged = Changed("frontend-app/src/custom-client.ts", PULL, None, "export const c = fetch('/api/works')\n")
        decision = decide(mod("backend/api/folders.py", MASTER), unchanged, extra={works: before})
        self.assertEqual(decision.state, "success", decision.reasons)
        decision = decide(mod(works, MASTER, old=before, new=before + "\n"), unchanged, extra={works: before})
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)

    def test_an_event_that_only_a_changed_version_names_still_relates(self):
        state = "frontend/js/playlist-state.js"
        dropped = Changed(state, MASTER, "root.dispatchEvent(new CustomEvent('prks:example-saved'));\n",
                          TEXTS[state])
        listener = Changed("frontend/js/components/listener.js", PULL, None,
                           "root.addEventListener('prks:example-saved', f);\n")
        decision = decide(dropped, listener)
        self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)

    def test_a_data_file_renamed_to_code_still_relates_to_its_readers(self):
        moved = Changed("scripts/example_schema.py", MASTER, "{}\n", "SCHEMA = {}\n",
                        previous="assets/example_schema.json")
        extra = {"scripts/load_schema.py": "PATH = 'assets/example_schema.json'\n",
                 "scripts/run_schema.py": "import scripts.load_schema\n",
                 "scripts/example_schema.py": "SCHEMA = {}\n"}
        for pull in ("scripts/load_schema.py", "scripts/run_schema.py"):
            with self.subTest(pull=pull):
                decision = decide(moved, mod(pull, PULL, old=extra[pull], new=extra[pull] + "x = 1\n"), extra=extra)
                self.assertIn("dependency", {reason.rule for reason in decision.reasons}, decision.reasons)
        self.assertEqual(decide(moved, mod("backend/jobs/worker.py", PULL), extra=extra).state, "success")

    def test_a_deleted_module_still_relates_to_its_importers(self):
        gone = Changed("backend/db/database.py", MASTER, TEXTS["backend/db/database.py"], None)
        self.assertEqual(decide(gone, mod("tests/test_works.py", PULL)).state, "failure")

    def test_a_removed_import_still_relates(self):
        dropped = mod("backend/domain/works/commands.py", MASTER, new="x = 1\n")
        self.assertEqual(decide(mod("backend/db/database.py", PULL), dropped).state, "failure")

    def test_a_new_file_that_imports_the_other_side(self):
        new = Changed("tests/test_new.py", PULL, None, "from backend.db.database import query\n")
        self.assertEqual(decide(mod("backend/db/database.py", MASTER), new).state, "failure")
        self.assertEqual(decide(mod("backend/jobs/worker.py", MASTER), new).state, "success")


class SharedAndEvidenceTests(unittest.TestCase):
    def test_schema_reaches_python_not_the_browser(self):
        both_ways(self, "backend/db/schema/045_x.sql", "backend/jobs/worker.py", related=True, rule="shared")
        both_ways(self, "backend/db/schema/045_x.sql", "frontend-app/src/features/folders/list.ts", related=False)

    def test_frontend_core(self):
        both_ways(self, "frontend/index.html", "frontend-app/src/features/folders/list.ts", related=True,
                  rule="shared")
        both_ways(self, "frontend/index.html", "backend/jobs/worker.py", related=False)
        # Node self-tests list their frontend modules; the dependency rule covers them.
        extra = {"tests/browser/run_scope_selftest.js": "const x = 1\n"}
        self.assertEqual(decide(mod("frontend/index.html", MASTER), mod("tests/browser/run_scope_selftest.js", PULL),
                                extra=extra).state, "success")

    def test_a_gate_workflow_reaches_its_evidence_domain(self):
        both_ways(self, ".github/workflows/test-gate.yml", "backend/jobs/worker.py", related=True, rule="evidence")
        both_ways(self, ".github/workflows/e2e-gate.yml", "frontend/js/components/folders.js", related=True)
        both_ways(self, ".github/workflows/e2e-gate.yml", "scripts/ci/other.py", related=False)
        both_ways(self, ".github/workflows/actionlint.yml", "backend/jobs/worker.py", related=False)
        both_ways(self, ".github/workflows/actionlint.yml", ".github/workflows/scheduled-report.yml", related=True)

    def test_every_dockerfile_version_bounds_the_image(self):
        before = "FROM python:3.14-slim\nCOPY assets/theme/ /app/theme/\nCOPY prks_app.py /app/\n"
        after = "FROM python:3.14-slim\nCOPY prks_app.py /app/\n"
        # Master's tip no longer copies the theme: only the old version bounds the palette into the image.
        extra = {"Dockerfile": after, "assets/theme/palette.json": "{}"}
        palette = Changed("assets/theme/palette.json", PULL, "{}", '{"a": 1}')
        decision = decide(Changed("Dockerfile", MASTER, before, after), palette, extra=extra)
        self.assertEqual(decision.state, "failure", decision.reasons)
        self.assertIn("evidence", {reason.rule for reason in decision.reasons})
        added = decide(Changed("Dockerfile", PULL, after, before), Changed("assets/theme/palette.json", MASTER,
                                                                         "{}", '{"a": 1}'), extra=extra)
        self.assertIn("evidence", {reason.rule for reason in added.reasons})

    def test_the_named_chain_only_walks_strong_edges(self):
        extra = {"tests/test_first.py": "from backend.domain import works\n",
                 "tests/test_pkg.py": "import backend.domain.works.commands\n"}
        decision = decide(mod("backend/db/database.py", MASTER),
                          Changed("tests/test_first.py", PULL, None, extra["tests/test_first.py"]),
                          Changed("tests/test_pkg.py", PULL, None, extra["tests/test_pkg.py"]))
        chains = [reason.detail for reason in decision.reasons if reason.rule == "dependency"]
        self.assertTrue(chains)
        self.assertFalse(any(chain.startswith("backend/domain/__init__.py") for chain in chains), chains)

    def test_a_node_reached_weakly_then_strongly_walks_from_the_strong_start(self):
        extra = {"scripts/toolkit/__init__.py": "import scripts.target\n", "scripts/toolkit/first.py": "x = 1\n",
                 "scripts/target.py": "x = 1\n", "tests/test_first.py": "import scripts.toolkit.first\n",
                 "tests/test_kit.py": "import scripts.toolkit\n"}
        decision = decide(mod("scripts/target.py", MASTER),
                          Changed("tests/test_first.py", PULL, None, extra["tests/test_first.py"]),
                          Changed("tests/test_kit.py", PULL, None, extra["tests/test_kit.py"]), extra=extra)
        reasons = [(reason.other, reason.detail) for reason in decision.reasons if reason.rule == "dependency"]
        self.assertEqual(reasons, [("tests/test_kit.py", "scripts/toolkit/__init__.py")], decision.reasons)

    def test_a_long_run_of_path_characters_stays_cheap(self):
        import time
        start = time.monotonic()
        fp.named_paths("scripts/x.sh", "a" * 64000 + " " + "b." * 32000, lambda path: False)
        many = " ".join(f"{i:08d}" + "a" * 248 for i in range(4000)) + " " + \
            " ".join(f"{i}" + "a." * 128 for i in range(4000))
        fp.named_paths("scripts/x.sh", many, lambda path: False)
        self.assertLess(time.monotonic() - start, 1.0)
        self.assertEqual(fp.named_paths("scripts/x.sh", "python scripts/ci/a.py ./b.sh", {
            "scripts/ci/a.py", "scripts/b.sh"}.__contains__), {"scripts/ci/a.py", "scripts/b.sh"})
        self.assertEqual(fp.named_paths("app/package.json", "tsc -p tsconfig.classic-sync.json && vite -c vite.config.ts.", {
            "app/tsconfig.classic-sync.json", "app/vite.config.ts"}.__contains__),
            {"app/tsconfig.classic-sync.json", "app/vite.config.ts"})

    def test_path_tokens_match_the_path_pattern(self):
        pattern = re.compile(r"[\w.@-]+(?:/[\w.@-]+)+|[\w-]+\.(?:py|sh|js|mjs|ts|json|yml|yaml|html|css|sql|txt|toml)\b")
        parts = ["a", "_", "-", "@", ".", "/", "py", "js", "json", "mjs", "tsx", "3", "PY"]
        rng = random.Random(1761)
        for _ in range(20000):
            run = "".join(rng.choice(parts) for _ in range(rng.randint(1, 10)))
            self.assertEqual(fp.path_tokens(run), pattern.findall(run), run)

    def test_deployment_files_and_validation_reach_image_sources(self):
        both_ways(self, "Dockerfile", "backend/jobs/worker.py", related=True, rule="evidence")
        both_ways(self, "Dockerfile", "tests/test_works.py", related=False)
        both_ways(self, ".github/workflows/deployment-validation.yml", "prks_app.py", related=True)

    def test_scripts_and_local_actions_that_a_gate_runs(self):
        both_ways(self, "tests/e2e/harness.py", "frontend/js/components/folders.js", related=True, rule="evidence")
        both_ways(self, "tests/e2e/harness.py", "scripts/ci/other.py", related=False)
        both_ways(self, "run_tests.py", "scripts/ci/other.py", related=True, rule="evidence")
        both_ways(self, ".github/actions/docs-scope/action.yml", "scripts/ci/other.py", related=True)

    def test_a_reporting_only_workflow_edit_is_not_evidence(self):
        gate = TEST_GATE + ("      - name: Upload coverage\n        continue-on-error: true\n"
                            "        uses: actions/upload-artifact@x\n        with:\n          name: coverage\n"
                            "          retention-days: 7\n")
        extra = {".github/workflows/test-gate.yml": gate}
        tail = mod(".github/workflows/test-gate.yml", MASTER, old=gate, new=gate.replace("days: 7", "days: 3"))
        self.assertEqual(decide(tail, mod("backend/jobs/worker.py", PULL), extra=extra).state, "success")
        # Not at the end: a later step can see what it did.
        middle = gate.replace("      - name: Upload coverage", "      - name: Late\n        run: make\n"
                              "      - name: Upload coverage")
        moved = mod(".github/workflows/test-gate.yml", MASTER, old=middle,
                    new=middle.replace("run: python scripts/ci/ci_timing.py", "run: python scripts/ci/other.py"))
        self.assertEqual(decide(moved, mod("backend/jobs/worker.py", PULL),
                                extra={".github/workflows/test-gate.yml": middle}).state, "failure")
        # An upload that this workflow downloads feeds a check.
        consumed = gate + "      - uses: actions/download-artifact@x\n        with:\n          name: coverage\n"
        fed = mod(".github/workflows/test-gate.yml", MASTER, old=consumed, new=consumed.replace("days: 7", "days: 3"))
        self.assertEqual(decide(fed, mod("backend/jobs/worker.py", PULL),
                                extra={".github/workflows/test-gate.yml": consumed}).state, "failure")
        strict = mod(".github/workflows/test-gate.yml", MASTER, old=gate,
                     new=gate.replace("        continue-on-error: true\n        uses", "        uses"))
        self.assertEqual(decide(strict, mod("backend/jobs/worker.py", PULL), extra=extra).state, "failure")

    def test_an_action_moved_out_of_its_folder_keeps_its_gate(self):
        action = ".github/actions/docs-scope/action.yml"
        texts = {name: text for name, text in TEXTS.items() if name != action} | {".github/retired/docs.yml": TEXTS[action]}
        moved = Changed(".github/retired/docs.yml", MASTER, TEXTS[action], TEXTS[action], action)
        decision = Judge(Universe(set(texts) | set(DATA), texts), [moved, mod("backend/jobs/worker.py", PULL)]).decide()
        self.assertIn(("evidence", "test-gate.yml"), {(reason.rule, reason.detail) for reason in decision.reasons},
                      decision.reasons)

    def test_jobs_that_share_a_step_list_keep_their_required_steps(self):
        flow = ("on: push\njobs:\n  a:\n    steps: &steps\n      - run: make required\n"
                "      - name: Report\n        continue-on-error: true\n        run: echo report\n"
                "  b:\n    steps: *steps\n")
        view = fp.evidence_view(flow)
        self.assertNotEqual(view, fp.evidence_view(flow.replace("make required", "make other")))
        self.assertEqual(view, fp.evidence_view(flow.replace("echo report", "echo other")))

    def test_a_reporting_step_is_not_evidence(self):
        self.assertNotIn("scripts/ci/ci_timing.py", universe().harness(".github/workflows/test-gate.yml"))
        both_ways(self, "scripts/ci/ci_timing.py", "backend/jobs/worker.py", related=False)
        for reader in ("steps.timing.outputs.x", "steps['timing'].outputs.x", 'steps[ "timing" ].outputs.x',
                       "steps[format('{0}', 'timing')].outputs.x", "steps['' || 'timing'].outputs.x",
                       "steps ['timing'].outputs.x", "steps . timing .outputs.x"):
            read = TEST_GATE.replace("continue-on-error: true", "continue-on-error: true\n        id: timing") \
                .replace("    runs-on: ubuntu-24.04\n", f"    runs-on: ubuntu-24.04\n    outputs:\n      x: ${{{{ {reader} }}}}\n")
            with self.subTest(reader=reader):
                harness = universe({".github/workflows/test-gate.yml": read}).harness(".github/workflows/test-gate.yml")
                self.assertIn("scripts/ci/ci_timing.py", harness)


    SCRIPTS = {"preopenapi:check": "node scripts/fetch.mjs",
               "openapi:check": "node scripts/gen.mjs --check && npm run lint",
               "lint": "node scripts/lint.mjs", "dev": "node scripts/dev.mjs"}

    def _scripted_gate(self, scripts: dict[str, str] | None = None) -> dict[str, str]:
        step = "      - run: npm run openapi:check --prefix frontend-app\n"
        return {".github/workflows/test-gate.yml": TEST_GATE.replace("      - name: Report timing",
                                                                     step + "      - name: Report timing"),
                "frontend-app/package.json": json.dumps({**MANIFEST, "scripts": scripts or self.SCRIPTS}),
                **{f"frontend-app/scripts/{name}.mjs": "x = 1\n" for name in ("fetch", "gen", "lint", "dev")}}

    def test_a_package_script_that_a_gate_runs_is_evidence(self):
        extra = self._scripted_gate()
        harness = universe(extra).harness(".github/workflows/test-gate.yml")
        self.assertLessEqual({f"frontend-app/scripts/{name}.mjs" for name in ("fetch", "gen", "lint")}, harness)
        self.assertNotIn("frontend-app/scripts/dev.mjs", harness)
        decision = decide(mod("frontend-app/scripts/gen.mjs", MASTER), mod("backend/jobs/worker.py", PULL), extra=extra)
        self.assertEqual([reason.rule for reason in decision.reasons], ["evidence"], decision.reasons)
        self.assertEqual(decide(mod("frontend-app/scripts/dev.mjs", MASTER), mod("backend/jobs/worker.py", PULL),
                                extra=extra).state, "success")

    def test_a_manifest_that_changes_a_script_a_gate_runs_is_evidence(self):
        extra = self._scripted_gate()
        old = extra["frontend-app/package.json"]
        contract = mod("docs/api/openapi.json", PULL)
        for key, command in (("openapi:check", "node scripts/gen.mjs && npm run lint"),
                             ("lint", "node scripts/lint.mjs --fix"), ("postopenapi:check", "node x.mjs"),
                             ("openapi:check", None)):
            scripts = {name: text for name, text in {**self.SCRIPTS, key: command}.items() if text is not None}
            new = json.dumps({**MANIFEST, "scripts": scripts})
            with self.subTest(key=key, command=command):
                decision = decide(mod("frontend-app/package.json", MASTER, old=old, new=new), contract, extra=extra)
                self.assertIn(("evidence", "test-gate.yml"),
                              {(reason.rule, reason.detail) for reason in decision.reasons}, decision.reasons)
        for target in ("frontend-app/package.retired.json", "archive/package.json"):
            with self.subTest(moved_to=target):
                moved = Changed(target, MASTER, old, old, "frontend-app/package.json")
                texts = {name: text for name, text in {**TEXTS, **extra, target: old}.items()
                         if name != "frontend-app/package.json"}
                decision = Judge(Universe(set(texts) | set(DATA), texts), [moved, contract]).decide()
                self.assertIn(("evidence", "test-gate.yml"),
                              {(reason.rule, reason.detail) for reason in decision.reasons}, decision.reasons)
        for scripts in ({**self.SCRIPTS, "dev": "node scripts/dev.mjs --open"}, self.SCRIPTS):
            new = json.dumps({**MANIFEST, "description": "new", "scripts": scripts})
            with self.subTest(scripts=scripts):
                decision = decide(mod("frontend-app/package.json", MASTER, old=old, new=new), contract, extra=extra)
                self.assertNotIn("evidence", {reason.rule for reason in decision.reasons}, decision.reasons)

    def test_the_package_scripts_that_the_frontend_build_runs_are_evidence(self):
        step = "      - run: python scripts/build_frontend.py\n"
        scripts = {"build": "node scripts/build.mjs", "dev": "node scripts/dev.mjs"}
        extra = {".github/workflows/test-gate.yml": TEST_GATE.replace("      - name: Report timing",
                                                                      step + "      - name: Report timing"),
                 "scripts/build_frontend.py": "import subprocess\n",
                 "frontend-app/package.json": json.dumps({**MANIFEST, "scripts": scripts}),
                 "frontend-app/scripts/build.mjs": "x = 1\n", "frontend-app/scripts/dev.mjs": "x = 1\n"}
        self.assertIn("frontend-app/scripts/build.mjs", universe(extra).harness(".github/workflows/test-gate.yml"))
        worker = mod("backend/jobs/worker.py", PULL)
        decision = decide(mod("frontend-app/scripts/build.mjs", MASTER), worker, extra=extra)
        self.assertEqual([reason.rule for reason in decision.reasons], ["evidence"], decision.reasons)
        old = extra["frontend-app/package.json"]
        for key, related in (("build", True), ("dev", False)):
            new = json.dumps({**MANIFEST, "scripts": {**scripts, key: "node scripts/other.mjs"}})
            with self.subTest(key=key):
                decision = decide(Changed("frontend-app/package.json", MASTER, old, new), worker, extra=extra)
                self.assertEqual("evidence" in {reason.rule for reason in decision.reasons}, related, decision.reasons)

    def test_a_child_program_that_a_build_script_runs_is_evidence(self):
        step = "      - run: python scripts/build_frontend.py\n"
        build = ('import { spawnSync } from "node:child_process";\n'
                 'spawnSync(process.execPath, [join(appRoot, "scripts/build-i18n.mjs")]);\n'
                 '// scripts/build-old.mjs\n')
        extra = {".github/workflows/test-gate.yml": TEST_GATE.replace("      - name: Report timing",
                                                                      step + "      - name: Report timing"),
                 "scripts/build_frontend.py": "import subprocess\n",
                 "frontend-app/package.json": json.dumps({**MANIFEST, "scripts": {"build": "node scripts/build.mjs"}}),
                 "frontend-app/scripts/build.mjs": build + 'spawnSync("sh", ["scripts/stamp.sh"]);\n',
                 "frontend-app/scripts/build-i18n.mjs": "x = 1\n", "frontend-app/scripts/build-old.mjs": "x = 1\n",
                 "frontend-app/scripts/stamp.sh": "#!/bin/sh\necho\n",
                 "frontend-app/vite.config.ts": "import { plugin } from './scripts/vite-plugin.mjs'\n",
                 "frontend-app/scripts/vite-plugin.mjs": "x = 1\n", "frontend-app/sub/vite.config.ts": "x = 1\n"}
        harness = universe(extra).harness(".github/workflows/test-gate.yml")
        for path in ("frontend-app/scripts/build-i18n.mjs", "frontend-app/scripts/stamp.sh",
                     "frontend-app/vite.config.ts", "frontend-app/scripts/vite-plugin.mjs"):
            self.assertIn(path, harness)
        self.assertNotIn("frontend-app/scripts/build-old.mjs", harness)
        self.assertNotIn("frontend-app/sub/vite.config.ts", harness)
        worker = mod("backend/jobs/worker.py", PULL)
        for path in ("frontend-app/scripts/build-i18n.mjs", "frontend-app/scripts/stamp.sh", "frontend-app/vite.config.ts"):
            with self.subTest(path=path):
                decision = decide(mod(path, MASTER, old=extra[path], new=extra[path] + "\n// x\nthrow 1\n"), worker,
                                  extra=extra)
                self.assertEqual(decision.state, "failure")
                self.assertEqual([reason.rule for reason in decision.reasons], ["evidence"], decision.reasons)

    def test_a_typescript_config_that_a_gate_checks_with_is_evidence(self):
        step = "      - run: npm run typecheck --prefix frontend-app\n"
        scripts = {"typecheck": "tsc --noEmit -p tsconfig.classic-sync.json", "dev": "node scripts/dev.mjs"}
        config = json.dumps({"extends": "./tsconfig.base.json", "files": ["types.d.ts"]})
        extra = {".github/workflows/test-gate.yml": TEST_GATE.replace("      - name: Report timing",
                                                                      step + "      - name: Report timing"),
                 "frontend-app/package.json": json.dumps({**MANIFEST, "scripts": scripts}),
                 "frontend-app/tsconfig.classic-sync.json": config, "frontend-app/types.d.ts": "x = 1\n",
                 "frontend-app/tsconfig.base.json": "{}", "frontend-app/scripts/dev.mjs": "x = 1\n"}
        harness = universe(extra).harness(".github/workflows/test-gate.yml")
        for path in ("frontend-app/tsconfig.classic-sync.json", "frontend-app/tsconfig.base.json"):
            self.assertIn(path, harness)
        self.assertNotIn("frontend-app/types.d.ts", harness)
        self.assertEqual(decide(mod("frontend-app/types.d.ts", MASTER), mod("backend/jobs/worker.py", PULL),
                                extra=extra).state, "success")
        worker = mod("backend/jobs/worker.py", PULL)
        for path in ("frontend-app/tsconfig.classic-sync.json", "frontend-app/tsconfig.base.json"):
            with self.subTest(path=path):
                changed = Changed(path, MASTER, extra[path], json.dumps({"compilerOptions": {"strict": True}}))
                decision = decide(changed, worker, extra=extra)
                self.assertEqual(decision.state, "failure")
                self.assertIn("evidence", {reason.rule for reason in decision.reasons}, decision.reasons)

    def test_an_install_script_that_the_frontend_build_runs_is_evidence(self):
        island = next(island for island in fp.build_frontend.ISLANDS if island.lifecycle_scripts)
        manifest = f"{island.directory}/package.json"
        step = "      - run: python scripts/build_frontend.py\n"
        old = json.dumps({"scripts": {"postinstall": "node scripts/setup.mjs", "dev": "node x.mjs"}})
        extra = {".github/workflows/test-gate.yml": TEST_GATE.replace("      - name: Report timing",
                                                                      step + "      - name: Report timing"),
                 "scripts/build_frontend.py": "import subprocess\n", manifest: old,
                 f"{island.directory}/scripts/setup.mjs": "x = 1\n"}
        self.assertIn(f"{island.directory}/scripts/setup.mjs", universe(extra).harness(".github/workflows/test-gate.yml"))
        worker = mod("backend/jobs/worker.py", PULL)
        for key, related in (("postinstall", True), ("prepublish", True), ("dev", False)):
            new = json.dumps({"scripts": {**json.loads(old)["scripts"], key: "exit 1"}})
            with self.subTest(key=key):
                decision = decide(Changed(manifest, MASTER, old, new), worker, extra=extra)
                self.assertEqual("evidence" in {reason.rule for reason in decision.reasons}, related, decision.reasons)

    def test_the_build_commands_match_what_the_frontend_build_runs(self):
        run: list[str] = []
        with mock.patch.object(fp.build_frontend.subprocess, "run",
                               lambda argv, **_: run.append(" ".join(argv))):
            for island in fp.build_frontend.ISLANDS:
                fp.build_frontend.run_island_build(Path("/r"), island, "npm")
        self.assertEqual([command.replace(" /r/", " ") for command in run], list(fp.WRAPPER_COMMANDS))
        self.assertTrue(any(island.lifecycle_scripts for island in fp.build_frontend.ISLANDS))

    def test_npm_commands_name_the_package_scripts_they_run(self):
        texts = {"app/package.json": json.dumps({"scripts": {"test": "vitest run", "pretest": "node a.mjs"}}),
                 "package.json": json.dumps({"scripts": {"check": "npm run check --prefix app"}}),
                 "app/sub/package.json": "[]"}
        tests = [("app/package.json", "pretest", "node a.mjs"), ("app/package.json", "test", "vitest run")]
        self.assertEqual(fp.npm_scripts('{"run": "npm test --prefix app --"}', texts.get), tests)
        self.assertEqual(fp.npm_scripts('{"run": "npm t", "working-directory": "app"}', texts.get), tests)
        for command in ("npm --prefix app test", "npm -C app --silent test -- run x", "npm --prefix=app t"):
            self.assertEqual(fp.npm_scripts(json.dumps({"run": command}), texts.get), tests, command)
        self.assertEqual(fp.npm_scripts('{"run": "npm run check"}', texts.get),
                         [("package.json", "check", "npm run check --prefix app")])
        for command in ("npm ci --prefix app", "npm run missing --prefix app", "npm run x --prefix=app/sub"):
            self.assertEqual(fp.npm_scripts(json.dumps({"run": command}), texts.get), [], command)
        lifecycle = {name: f"node {name}.mjs" for name in ("preinstall", "postinstall", "prepublish", "prepare",
                                                            "prepublishOnly", "preprepublish", "ci")}
        texts["tool/package.json"] = json.dumps({"scripts": lifecycle})
        ran = [name for _, name, _ in fp.npm_scripts('{"run": "npm ci --no-audit --prefix tool"}', texts.get)]
        self.assertEqual(ran, ["preinstall", "postinstall", "prepublish", "prepare"])
        self.assertEqual(fp.npm_scripts('{"run": "npm ci --ignore-scripts --prefix tool"}', texts.get), [])
        self.assertEqual([name for _, name, _ in fp.npm_scripts('{"run": "npm run ci --prefix tool"}', texts.get)],
                         ["ci"])


class FallbackTests(unittest.TestCase):
    def test_a_dynamic_import_falls_back_to_its_folder(self):
        decision = decide(mod("backend/plugins.py", MASTER), mod("backend/jobs/worker.py", PULL))
        self.assertEqual(decision.state, "success")
        decision = decide(mod("frontend-app/src/lazy.ts", MASTER), mod("frontend-app/src/store.ts", PULL))
        self.assertEqual([reason.rule for reason in decision.reasons], ["fallback"])

    def test_an_unresolved_alias_falls_back(self):
        decision = decide(mod("frontend-app/src/alias.ts", PULL), mod("frontend-app/src/store.ts", MASTER))
        self.assertEqual([reason.rule for reason in decision.reasons], ["fallback"])
        self.assertIn("@/shared", decision.reasons[0].detail)

    def test_a_data_file_that_no_code_names_falls_back(self):
        decision = decide(mod("backend/media/blank.png", MASTER), mod("backend/media/portraits.py", PULL))
        self.assertEqual([reason.rule for reason in decision.reasons], ["fallback"])
        self.assertEqual(decide(mod("assets/orphan.bin", MASTER), mod("backend/jobs/worker.py", PULL)).state,
                         "success")

    def test_a_rename_falls_back_at_both_folders(self):
        retired = Changed("docs/retired.png", MASTER, "png", "png", previous="backend/media/blank.png")
        decision = decide(retired, mod("backend/media/portraits.py", PULL))
        self.assertEqual([reason.rule for reason in decision.reasons], ["fallback"])
        moved = Changed("docs/store.ts", PULL, "export {};\n", "export {};\n", previous="frontend-app/src/store.ts")
        decision = decide(mod("frontend-app/src/lazy.ts", MASTER), moved)
        self.assertIn("fallback", [reason.rule for reason in decision.reasons])

    def test_unparsable_python_is_an_error(self):
        decision = decide(mod("backend/db/database.py", MASTER),
                          Changed("tests/test_new.py", PULL, None, "def broken(:\n"))
        self.assertEqual(decision.state, "error")


class DescriptionTests(unittest.TestCase):
    def test_every_reason_is_listed_and_the_status_fits(self):
        decision = decide(mod(".github/workflows/test-gate.yml", MASTER), mod("requirements.txt", MASTER, "a==1\n", "a==2\n"),
                          mod("backend/db/database.py", MASTER), mod("tests/test_works.py", PULL),
                          mod("backend/jobs/worker.py", PULL))
        rules = [reason.rule for reason in decision.reasons]
        self.assertEqual(rules[0], "evidence")
        self.assertIn("shared", rules)
        self.assertIn("dependency", rules)
        for limit in (140, 112, 60):
            with self.subTest(limit=limit):
                text = decision.description(limit)
                self.assertLessEqual(len(text), limit)
                self.assertTrue(text.startswith(f"Update branch ({len(decision.reasons)}): "))
        self.assertIn("more", decision.description(112))

    def test_nothing_counted(self):
        self.assertEqual(decide(mod("docs/untracked-note.md", MASTER), mod("backend/api/works.py", PULL)).state,
                         "success")
        self.assertEqual(decide(mod("backend/api/works.py", MASTER)).state, "success")


class SourceOfTruthTests(unittest.TestCase):
    def test_gate_workflows_and_infrastructure_rules_exist(self):
        from pathlib import Path
        root = Path(__file__).resolve().parents[1]
        for workflow in fp.GATE_WORKFLOWS:
            with self.subTest(workflow=workflow):
                self.assertTrue((root / workflow).is_file())
        names = {rule["name"] for rule in fp.e2e_policy.AFFECTED_RULES}
        self.assertLessEqual(set(fp.E2E_INFRASTRUCTURE), names)
        for root_dir in fp.NPM_ROOTS:
            self.assertTrue((root / root_dir / "package.json").is_file(), root_dir)

    def test_the_real_gates_run_the_harness_that_the_old_list_named(self):
        """Every test harness path that the authoritative rule names is evidence of a real gate."""
        from scripts.ci import integration_freshness as fresh
        import subprocess
        root = fresh.ROOT
        files = subprocess.run(["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True).stdout
        names = [name for name in files.decode().split("\0") if name]
        texts = {name: (root / name).read_text(encoding="utf-8") for name in names
                 if Universe.reads(name) and (root / name).is_file()}
        real = Universe(names, texts)
        evidence = set().union(*(real.harness(workflow) for workflow in fp.GATE_WORKFLOWS))
        # A helper that only test programs import relates through their imports instead.
        imported = set().union(*(real.edges(name).strong for name in names if fp._test_program(name)))
        missing = [path for path in fresh.TEST_HARNESS
                   if path not in evidence and path not in imported and path != "tests/conftest.py"]
        self.assertEqual(missing, [])
        self.assertNotIn("tests/pg/sync_ledger_cases.py", evidence)
        self.assertIn("frontend-app/scripts/generate-openapi-types.mjs", evidence)
        self.assertIn("frontend-app/scripts/build.mjs", evidence)
        self.assertIn("frontend-app/scripts/build-i18n.mjs", evidence)
        self.assertIn("frontend-app/vite.config.ts", evidence)
        self.assertIn("frontend-app/tsconfig.classic-sync.json", evidence)
        self.assertIn("frontend-app/tsconfig.json", evidence)


if __name__ == "__main__":
    unittest.main()
