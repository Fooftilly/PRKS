"""Risk-based branch freshness status (#651 merge integration decision)."""

from __future__ import annotations

import base64
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import yaml

from scripts.ci import integration_freshness as fresh
from scripts.ci.integration_freshness import Repo, imports, judge, module

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/integration-freshness.yml"


def _judge(theirs, ours, pr_text=None, master_text=None, files=()):
    present = set(files) | set(theirs) | set(ours)
    return judge(theirs, ours, lambda p: (pr_text or {}).get(p), lambda p: (master_text or {}).get(p),
                 present.__contains__)


class JudgeTests(unittest.TestCase):
    def test_unrelated_changes_pass(self):
        verdict = _judge(["backend/api/works.py", "tests/pg/test_a.py"],
                         ["frontend-app/src/features/folders/x.ts", "tests/pg/test_b.py"])
        self.assertEqual(verdict.state, "success")
        self.assertIn("unrelated", verdict.description)

    def test_unread_markdown_never_counts(self):
        self.assertEqual(_judge(["docs/untracked-note.md"], ["backend/api/works.py"]).state, "success")
        self.assertEqual(_judge(["backend/api/works.py"], ["docs/untracked-note.md"]).state, "success")

    def test_same_module_fails(self):
        verdict = _judge(["backend/api/works.py"], ["backend/api/folders.py"])
        self.assertEqual(verdict.state, "failure")
        self.assertIn("backend/api", verdict.description)

    def test_deep_folders_split_modules(self):
        self.assertEqual(_judge(["frontend-app/src/features/work/a.ts"],
                                ["frontend-app/src/features/folders/b.ts"]).state, "success")
        self.assertEqual(_judge(["frontend-app/src/features/work/a.ts"],
                                ["frontend-app/src/features/work/sub/b.ts"]).state, "failure")

    def test_tests_and_workflows_relate_only_through_the_same_file(self):
        self.assertEqual(_judge(["tests/pg/test_a.py"], ["tests/pg/test_b.py"]).state, "success")
        self.assertEqual(_judge([".github/workflows/a.yml"], [".github/workflows/b.yml"]).state, "success")
        self.assertEqual(_judge(["tests/pg/test_a.py"], ["tests/pg/test_a.py"]).state, "failure")

    def test_shared_paths_fail_in_both_directions(self):
        for shared, other in (
            ("requirements-lock.txt", "backend/api/works.py"),
            ("requirements-dev.txt", "tests/pg/test_a.py"),
            ("frontend-app/package-lock.json", "frontend/js/app.js"),
            ("backend/db/schema/040_sync.sql", "tests/pg/test_a.py"),
            ("backend/api_contract/works.py", "frontend-app/src/api/client.ts"),
            ("Dockerfile", "scripts/build.py"),
            ("docker/postgres/initdb/01.sh", "backend/jobs/worker.py"),
        ):
            for theirs, ours in (([shared], [other]), ([other], [shared])):
                with self.subTest(theirs=theirs, ours=ours):
                    verdict = _judge(theirs, ours)
                    self.assertEqual(verdict.state, "failure")
                    self.assertIn(shared, verdict.description)

    def test_shared_paths_ignore_files_they_cannot_affect(self):
        self.assertEqual(_judge(["frontend-app/package-lock.json"], ["backend/api/works.py"]).state, "success")
        self.assertEqual(_judge(["requirements-dev.txt"], ["backend/api/works.py"]).state, "success")
        self.assertEqual(_judge(["requirements.txt"], ["frontend/js/app.js"]).state, "success")

    def test_a_pull_request_file_importing_a_master_change_fails(self):
        verdict = _judge(["backend/sync/protocol.py"], ["tests/pg/test_sync.py"],
                         pr_text={"tests/pg/test_sync.py": "from backend.sync.protocol import apply\n"})
        self.assertEqual(verdict.state, "failure")
        self.assertIn("imports backend/sync/protocol.py", verdict.description)

    def test_a_master_file_importing_a_pull_request_change_fails(self):
        verdict = _judge(["tests/pg/test_sync.py"], ["backend/sync/protocol.py"],
                         master_text={"tests/pg/test_sync.py": "import backend.sync.protocol\n"})
        self.assertEqual(verdict.state, "failure")
        self.assertIn("master's tests/pg/test_sync.py", verdict.description)

    def test_too_many_code_files_fail_closed(self):
        ours = [f"tests/pg/test_{n}.py" for n in range(fresh.MAX_FETCHED + 1)]
        self.assertEqual(_judge(["scripts/x.py"], ours).state, "failure")

    def test_nothing_on_either_side(self):
        self.assertEqual(_judge([], ["backend/api/works.py"]).state, "success")
        self.assertEqual(_judge(["backend/api/works.py"], []).state, "success")


class ImportTests(unittest.TestCase):
    files = {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py",
             "backend/sync/ledger.py", "frontend-app/src/api/client.ts", "frontend-app/src/api/index.ts",
             "frontend-app/src/App.vue"}

    def _imports(self, path, text):
        return imports(path, text, self.files.__contains__)

    def test_python_forms(self):
        self.assertEqual(self._imports("tests/a.py", "import backend.sync.protocol\n"),
                         {"backend/sync/protocol.py"})
        self.assertEqual(self._imports("tests/a.py", "from backend.sync import protocol, ledger\n"),
                         {"backend/sync/__init__.py", "backend/sync/protocol.py", "backend/sync/ledger.py"})
        self.assertEqual(self._imports("backend/sync/ledger.py", "from .protocol import x\n"),
                         {"backend/sync/protocol.py"})
        self.assertEqual(self._imports("backend/sync/ledger.py", "from . import protocol\n"),
                         {"backend/sync/__init__.py", "backend/sync/protocol.py"})
        self.assertEqual(self._imports("backend/sync/ledger.py", "from ....x import y\n"), set())

    def test_script_forms(self):
        text = ("import { a } from './api/client'\nimport App from './App.vue'\n"
                "const m = await import('./api')\nimport 'vue'\n")
        self.assertEqual(self._imports("frontend-app/src/main.ts", text),
                         {"frontend-app/src/api/client.ts", "frontend-app/src/App.vue",
                          "frontend-app/src/api/index.ts"})

    def test_module_rule(self):
        self.assertEqual(module("backend/api/works.py"), "backend/api")
        self.assertEqual(module("backend/domain/identity/scope/x.py"), "backend/domain/identity/scope")
        self.assertEqual(module("prks_app.py"), "prks_app.py")
        self.assertEqual(module("tests/pg/test_a.py"), "tests/pg/test_a.py")
        self.assertEqual(module("backend/server.py"), "backend/server.py")


def _git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout.strip()


class FakeClient:
    def __init__(self, tips: list[str], prs: dict[int, dict[str, Any]], files: dict[int, list[dict[str, Any]]],
                 contents: dict[str, str] | None = None) -> None:
        self.tips = tips
        self.prs = prs
        self.files = files
        self.contents = contents or {}
        self.statuses: list[tuple[str, dict[str, Any]]] = []

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if method == "POST":
            self.statuses.append((path, body or {}))
            return {}
        if path == "branches/master":
            tip = self.tips.pop(0) if len(self.tips) > 1 else self.tips[0]
            return {"commit": {"sha": tip}}
        if path.startswith("pulls?"):
            return list(self.prs.values()) if path.endswith("page=1") else []
        if path.startswith("pulls/") and "/files" in path:
            number = int(path.split("/")[1])
            return self.files[number] if path.endswith("page=1") else []
        if path.startswith("pulls/"):
            return self.prs[int(path.split("/")[1])]
        if path.startswith("contents/"):
            name = path[len("contents/"):].split("?")[0]
            return {"encoding": "base64", "content": base64.b64encode(self.contents[name].encode()).decode()}
        raise AssertionError(path)


class CheckTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        _git(self.root, "init", "-q", "-b", "master")
        _git(self.root, "config", "user.email", "ci@example.invalid")
        _git(self.root, "config", "user.name", "ci")
        for name in ("backend/api/works.py", "backend/jobs/worker.py", "tests/test_a.py"):
            self._write(name, "x = 1\n")
        self.t0 = self._commit()
        self._write("backend/api/works.py", "x = 2\n")
        self.t1 = self._commit()
        self.repo = Repo(self.root)
        self.repo.refresh = lambda: None  # type: ignore[method-assign]

    def tearDown(self):
        self._tmp.cleanup()

    def _write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def _commit(self):
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "c")
        return _git(self.root, "rev-parse", "HEAD")

    def _pr(self, base, number=7):
        return {"number": number, "state": "open", "base": {"ref": "master", "sha": base},
                "head": {"sha": "f" * 40}}

    def test_tested_on_current_master_passes(self):
        client = FakeClient([self.t1], {7: self._pr(self.t1)}, {7: [{"filename": "backend/api/works.py"}]})
        self.assertEqual(fresh.check(client, self.repo, [7], "https://run"), 0)
        path, body = client.statuses[0]
        self.assertEqual(path, "statuses/" + "f" * 40)
        self.assertEqual(body["state"], "success")
        self.assertEqual(body["context"], "Integration freshness")
        self.assertEqual(body["target_url"], "https://run")

    def test_related_master_change_fails_and_unrelated_passes(self):
        client = FakeClient([self.t1], {7: self._pr(self.t0), 8: self._pr(self.t0, 8)},
                            {7: [{"filename": "backend/api/folders.py"}],
                             8: [{"filename": "backend/jobs/worker.py"}]},
                            {"backend/jobs/worker.py": "import json\n"})
        fresh.check(client, self.repo, None, "")
        states = [body["state"] for _, body in client.statuses]
        self.assertEqual(states, ["failure", "success"])

    def test_rename_counts_its_old_path(self):
        client = FakeClient([self.t1], {7: self._pr(self.t0)},
                            {7: [{"filename": "tests/works.py", "previous_filename": "backend/api/works.py"}]})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "failure")

    def test_unknown_base_is_an_error(self):
        client = FakeClient([self.t1], {7: self._pr("0" * 40)}, {7: []})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "error")

    def test_reevaluates_when_master_moves_meanwhile(self):
        self._write("backend/jobs/worker.py", "y = 2\n")
        t2 = self._commit()
        client = FakeClient([self.t1, t2, t2, t2], {7: self._pr(self.t1)},
                            {7: [{"filename": "backend/jobs/other.py"}]})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "failure")

    def test_a_master_that_never_settles_is_an_error(self):
        client = FakeClient([self.t0, self.t1] * 3 + [self.t0], {7: self._pr(self.t0)}, {7: []})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "error")

    def test_dry_run_writes_nothing(self):
        client = FakeClient([self.t1], {7: self._pr(self.t1)}, {7: []})
        fresh.check(client, self.repo, [7], "", dry_run=True)
        self.assertEqual(client.statuses, [])

    def test_closed_or_other_base_is_left_alone(self):
        other = dict(self._pr(self.t0), base={"ref": "release", "sha": self.t0})
        client = FakeClient([self.t1], {7: other}, {7: []})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses, [])


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding="utf-8")
        self.flow = yaml.safe_load(self.text)

    def test_runs_only_trusted_code(self):
        job = self.flow["jobs"]["freshness"]
        checkout = job["steps"][0]
        self.assertIn("actions/checkout@", checkout["uses"])
        self.assertEqual(checkout["with"]["ref"], "master")
        self.assertFalse(checkout["with"]["persist-credentials"])
        for head in ("pull_request.head.sha", "pull_request.head.ref", "github.head_ref"):
            self.assertNotIn(head, self.text)
        self.assertEqual(self.flow["permissions"], {})
        self.assertEqual(job["permissions"], {"contents": "read", "pull-requests": "read", "statuses": "write"})

    def test_triggers(self):
        triggers = self.flow[True]
        self.assertNotIn("pull_request_target", triggers)
        self.assertEqual(triggers["pull_request"]["types"], ["opened", "reopened", "synchronize", "edited"])
        self.assertIn("!github.event.pull_request.head.repo.fork", self.flow["jobs"]["freshness"]["if"])
        self.assertEqual(triggers["push"], {"branches": ["master"]})
        self.assertIn("workflow_dispatch", triggers)

    def test_no_other_workflow_or_script_sets_the_status(self):
        own = {WORKFLOW, ROOT / "scripts/ci/integration_freshness.py"}
        for folder, pattern in ((".github/workflows", "*.yml"), ("scripts", "**/*.py")):
            for path in sorted((ROOT / folder).glob(pattern)):
                if path in own:
                    continue
                with self.subTest(path=path.name):
                    self.assertNotIn(fresh.CONTEXT, path.read_text(encoding="utf-8"))

    def test_job_name_differs_from_the_status_context(self):
        self.assertNotEqual(self.flow["jobs"]["freshness"]["name"], fresh.CONTEXT)


if __name__ == "__main__":
    unittest.main()
