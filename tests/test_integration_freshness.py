"""Risk-based branch freshness status (#651 merge integration decision)."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from scripts.ci import github_api
from scripts.ci import freshness_shadow as shadow
from scripts.ci import integration_freshness as fresh
from scripts.ci.integration_freshness import Repo, Unreadable, imports, judge, module
from scripts.ci.scheduled_report import ApiError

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
            ("frontend-app/package-lock.json", "frontend/js/folder-state.js"),
            ("backend/db/schema/040_sync.sql", "tests/pg/test_a.py"),
            ("backend/api_contract/works.py", "frontend-app/src/api/client.ts"),
            ("Dockerfile", "scripts/build.py"),
            ("docker/postgres/initdb/01.sh", "backend/jobs/worker.py"),
            ("scripts/test-postgres", "backend/db/database.py"),
            ("scripts/ci/pull_postgres.sh", "tests/test_workflow_supply_chain.py"),
            ("tests/e2e/policy.py", "frontend-app/src/features/work/WorkView.vue"),
            ("tests/e2e/harness.py", "frontend/js/app.js"),
            ("scripts/ci/docs_only.py", "backend/api/works.py"),
            ("frontend/index.html", "frontend/js/components/folders.js"),
            ("frontend/sw.source.js", "frontend-app/src/main.ts"),
            ("docs/security-events.md", "backend/runtime/security_events.py"),
            ("docs/https.md", "backend/web/dispatch.py"),
            ("scripts/ci/proxy_check.py", "backend/web/dispatch.py"),
            ("scripts/ci/proxy_check.py", "backend/api/setup.py"),
            ("scripts/ci/test_proxy_compose.sh", "backend/web/dispatch.py"),
            ("scripts/ci/test_postgres_compose.sh", "backend/runtime/security_events.py"),
        ):
            for theirs, ours in (([shared], [other]), ([other], [shared])):
                with self.subTest(theirs=theirs, ours=ours):
                    verdict = _judge(theirs, ours)
                    self.assertEqual(verdict.state, "failure")
                    self.assertIn(shared, verdict.description)

    def test_the_harness_list_names_existing_files(self):
        for path in fresh.TEST_HARNESS:
            with self.subTest(path=path):
                self.assertTrue((ROOT / path).is_file())

    def test_the_frontend_core_follows_the_e2e_shared_core_rule(self):
        self.assertIn("frontend/index.html", fresh.FRONTEND_CORE)
        self.assertIn("backend/web/", fresh.FRONTEND_CORE)
        self.assertNotIn("backend/web/**", fresh.FRONTEND_CORE)
        self.assertEqual(_judge(["frontend/index.html"], ["backend/jobs/worker.py"]).state, "success")

    def test_an_e2e_test_file_is_not_harness(self):
        self.assertEqual(_judge(["tests/e2e/test_app.py"], ["frontend/js/app.js"]).state, "success")

    def test_files_the_compose_checks_read_together_fail_in_both_directions(self):
        for one, other in (
            ("docs/security-events.md", "docker-compose.yml"),
            ("docs/security-events.md", "scripts/ci/test_postgres_compose.sh"),
            ("docs/security-events.md", "Dockerfile"),
            ("docs/releases.md", "tests/test_postgres_compose_file.py"),
            ("docs/releases.md", "docker-compose.yml"),
            ("docs/releases.md", "docs/security-events.md"),
            (".env.example", "tests/test_postgres_compose_file.py"),
            (".env.example", "tests/test_config_reference.py"),
            ("backend/runtime/config_reference.py", "docker-compose.yml"),
            ("backend/runtime/security_log_follow.py", "docs/security-events.md"),
            ("docs/https.md", "docker-compose.yml"),
            ("docs/https.md", "scripts/ci/test_proxy_compose.sh"),
            ("scripts/ci/proxy_check.py", "tests/test_proxy_check.py"),
            ("scripts/ci/compose_secrets.sh", "scripts/ci/test_postgres_compose.sh"),
        ):
            for theirs, ours in (([one], [other]), ([other], [one])):
                with self.subTest(theirs=theirs, ours=ours):
                    self.assertEqual(_judge(theirs, ours).state, "failure")

    def test_compose_inputs_leave_unrelated_markdown_alone(self):
        self.assertEqual(_judge(["docs/releases.md"], ["backend/api/works.py"]).state, "success")

    def test_shared_paths_ignore_files_they_cannot_affect(self):
        self.assertEqual(_judge(["frontend-app/package-lock.json"], ["backend/api/works.py"]).state, "success")
        self.assertEqual(_judge(["requirements-dev.txt"], ["backend/api/works.py"]).state, "success")
        self.assertEqual(_judge(["requirements.txt"], ["frontend/js/app.js"]).state, "success")

    def test_a_pull_request_file_importing_a_master_change_fails(self):
        verdict = _judge(["backend/sync/protocol.py"], ["tests/pg/test_sync.py"],
                         pr_text={"tests/pg/test_sync.py": "from backend.sync.protocol import apply\n"})
        self.assertEqual(verdict.state, "failure")
        self.assertIn("imports backend/sync/protocol.py", verdict.description)

    def test_a_master_package_initializer_run_by_a_pull_request_import_fails(self):
        verdict = _judge(["backend/db/__init__.py"], ["backend/domain/works/work_commands.py"],
                         pr_text={"backend/domain/works/work_commands.py":
                                  "from backend.db.database import Database, Isolation\n"},
                         files=["backend/__init__.py", "backend/db/database.py"])
        self.assertEqual(verdict.state, "failure")
        self.assertIn("imports backend/db/__init__.py", verdict.description)

    def test_a_master_file_importing_a_pull_request_change_fails(self):
        verdict = _judge(["tests/pg/test_sync.py"], ["backend/sync/protocol.py"],
                         master_text={"tests/pg/test_sync.py": "import backend.sync.protocol\n"})
        self.assertEqual(verdict.state, "failure")
        self.assertIn("master's tests/pg/test_sync.py", verdict.description)

    def test_a_required_gate_workflow_relates_to_every_change(self):
        for theirs, ours in (([".github/workflows/test-gate.yml"], ["tests/pg/test_a.py"]),
                             (["docs/untracked-note.md", "scripts/x.py"], [".github/workflows/e2e-gate.yml"])):
            with self.subTest(theirs=theirs):
                verdict = _judge(theirs, ours)
                self.assertEqual(verdict.state, "failure")
                self.assertIn(".github/workflows/", verdict.description)

    def test_the_codeql_scope_relates_to_every_change(self):
        for scope in fresh.CODEQL_SCOPE:
            for other in ("frontend/css/style.css", "frontend/icon.svg", "scripts/x.py"):
                for theirs, ours in (([scope], [other]), ([other], [scope])):
                    with self.subTest(theirs=theirs, ours=ours):
                        verdict = _judge(theirs, ours)
                        self.assertEqual(verdict.state, "failure")
                        self.assertIn(scope, verdict.description)

    def test_the_codeql_scope_names_the_classifier_and_its_imports(self):
        entry = "scripts/ci/codeql_scope.py"
        found, new = {entry}, [entry]
        while new:
            path = new.pop()
            text = (ROOT / path).read_text(encoding="utf-8")
            reached = fresh.imports(path, text, lambda name: (ROOT / name).is_file()) - found
            found |= reached
            new += reached
        self.assertEqual(set(fresh.CODEQL_SCOPE), {path for path in found if not path.endswith("/__init__.py")})
        self.assertIn(entry, (ROOT / ".github/workflows/codeql.yml").read_text(encoding="utf-8"))

    def test_an_unreadable_file_is_an_error(self):
        def unreadable(path):
            raise Unreadable(path)
        verdict = judge(["backend/sync/protocol.py"], ["tests/pg/test_sync.py"], unreadable, lambda p: None,
                        lambda p: True)
        self.assertEqual(verdict.state, "error")
        self.assertIn("tests/pg/test_sync.py", verdict.description)

    def test_unparsable_python_is_an_error(self):
        verdict = _judge(["backend/sync/protocol.py"], ["tests/pg/test_sync.py"],
                         pr_text={"tests/pg/test_sync.py": "def broken(:\n"})
        self.assertEqual(verdict.state, "error")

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
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py"})
        self.assertEqual(self._imports("tests/a.py", "from backend.sync import protocol, ledger\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py", "backend/sync/ledger.py"})
        self.assertEqual(self._imports("backend/sync/ledger.py", "from .protocol import x\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py"})
        self.assertEqual(self._imports("backend/sync/ledger.py", "from . import protocol\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py"})
        self.assertEqual(self._imports("backend/sync/ledger.py", "from ....x import y\n"), set())

    def test_python_aliases_lists_and_nested_imports(self):
        self.assertEqual(self._imports("tests/a.py", "from backend.sync import protocol as p\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py"})
        self.assertEqual(self._imports("tests/a.py", "from backend.sync import (\n    protocol,\n    ledger,\n)\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py", "backend/sync/ledger.py"})
        self.assertEqual(self._imports("tests/a.py", "import os, backend.sync.ledger as l\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/ledger.py"})
        self.assertEqual(self._imports("tests/a.py", "def f():\n    import backend.sync.protocol\n"),
                         {"backend/__init__.py", "backend/sync/__init__.py", "backend/sync/protocol.py"})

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
        self.unreadable: set[str] = set()
        self.tip_fails = 0
        self.paths: list[str] = []

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        self.paths.append(path)
        if method == "POST":
            self.statuses.append((path, body or {}))
            return {}
        if path == "branches/master":
            if self.tip_fails:
                self.tip_fails -= 1
                raise ApiError(502, "GET", path)
            tip = self.tips.pop(0) if len(self.tips) > 1 else self.tips[0]
            return {"commit": {"sha": tip}}
        if path.startswith("commits/") and "/statuses" in path:
            sha = path.split("/")[1]
            page = int(path.rsplit("page=", 1)[1])
            history = [body for posted, body in reversed(self.statuses) if posted == "statuses/" + sha]
            return history[(page - 1) * fresh.STATUS_PAGE:page * fresh.STATUS_PAGE]
        if path.startswith("pulls?"):
            return list(self.prs.values()) if path.endswith("page=1") else []
        if path.startswith("pulls/") and "/files" in path:
            number = int(path.split("/")[1])
            return self.files[number] if path.endswith("page=1") else []
        if path.startswith("pulls/"):
            return self.prs[int(path.split("/")[1])]
        if path.startswith("contents/"):
            name = path[len("contents/"):].split("?")[0]
            if name in self.unreadable:
                raise ApiError(500, "GET", path)
            return {"encoding": "base64", "content": base64.b64encode(self.contents[name].encode()).decode()}
        raise AssertionError(path)


class GitRepoCase(unittest.TestCase):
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
        self.repo.refresh = lambda tip: None  # type: ignore[method-assign]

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
                "head": {"sha": "f" * 39 + str(number % 10)}}

    def _merge(self, base: str, change: str) -> tuple[str, str]:
        """A pull request head off ``base`` that changes ``change``, and GitHub's merge of it into master."""
        _git(self.root, "checkout", "-q", "--detach", base)
        self._write(change, "pr = 1\n")
        head = self._commit()
        _git(self.root, "checkout", "-q", "master")
        tree = _git(self.root, "rev-parse", "master^{tree}")
        merge = _git(self.root, "commit-tree", tree, "-p", "master", "-p", head, "-m", "merge")
        return head, merge

    def _real_pr(self, base: str, head: str, number: int = 7) -> dict[str, Any]:
        return {"number": number, "state": "open", "base": {"ref": "master", "sha": base}, "head": {"sha": head}}



class CheckTests(GitRepoCase):
    def test_tested_on_current_master_passes(self):
        client = FakeClient([self.t1], {7: self._pr(self.t1)}, {7: [{"filename": "backend/api/works.py"}]})
        self.assertEqual(fresh.check(client, self.repo, [7], "https://run"), 0)
        path, body = client.statuses[0]
        self.assertEqual(path, "statuses/" + "f" * 39 + "7")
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

    def test_an_unchanged_verdict_is_not_written_again(self):
        client = FakeClient([self.t1], {7: self._pr(self.t0)}, {7: [{"filename": "backend/api/folders.py"}]})
        fresh.check(client, self.repo, None, "")
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), 1)
        self.assertTrue(client.statuses[0][1]["description"].endswith(
            f" [{self.t0[:7]}..{self.t1[:7]}/{self.t1[:7]}]"))
        self.assertLessEqual(len(client.statuses[0][1]["description"]), 140)
        self._write("tests/test_a.py", "x = 3\n")
        client.tips = [self._commit()]
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), 2)

    def test_an_error_is_evaluated_again(self):
        client = FakeClient([self.t1], {7: self._pr("0" * 40)}, {7: []})
        fresh.check(client, self.repo, None, "")
        fresh.check(client, self.repo, None, "")
        self.assertEqual([body["state"] for _, body in client.statuses], ["error", "error"])

    def test_an_unreadable_pull_request_file_is_an_error(self):
        client = FakeClient([self.t1], {7: self._pr(self.t0)}, {7: [{"filename": "tests/test_b.py"}]},
                            {"tests/test_b.py": "import json\n"})
        client.unreadable.add("tests/test_b.py")
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "error")

    def test_a_removed_pull_request_file_is_not_read(self):
        client = FakeClient([self.t1], {7: self._pr(self.t0)},
                            {7: [{"filename": "tests/test_a.py", "status": "removed"}]})
        client.unreadable.add("tests/test_a.py")
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "success")

    def test_a_module_that_master_deleted_still_relates(self):
        self._write("backend/sync/protocol.py", "x = 1\n")
        t2 = self._commit()
        (self.root / "backend/sync/protocol.py").unlink()
        t3 = self._commit()
        client = FakeClient([t3], {7: self._pr(t2)}, {7: [{"filename": "tests/test_sync.py", "status": "added"}]},
                            {"tests/test_sync.py": "from backend.sync.protocol import apply\n"})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "failure")
        self.assertIn("backend/sync/protocol.py", client.statuses[0][1]["description"])

    def test_a_failed_tip_read_is_an_error_and_the_next_pull_request_still_runs(self):
        client = FakeClient([self.t1], {7: self._pr(self.t1), 8: self._pr(self.t1, 8)}, {7: [], 8: []})
        client.tip_fails = 1
        fresh.check(client, self.repo, None, "")
        self.assertEqual([body["state"] for _, body in client.statuses], ["error", "success"])

    def _green(self, prs: dict[int, dict[str, Any]], files: dict[int, list[dict[str, Any]]]) -> FakeClient:
        """A client whose pull requests already carry a verdict on master's tip t1."""
        # Commits made later in the test change master, not the classifier revision.
        self.repo.revision = lambda: self.t1  # type: ignore[method-assign]
        client = FakeClient([self.t1], prs, files, {"backend/api/folders.py": "import json\n"})
        fresh.check(client, self.repo, None, "")
        self.assertEqual({body["state"] for _, body in client.statuses}, {"success"})
        return client

    def test_master_moving_during_the_sweep_rejudges_heads_skipped_as_unchanged(self):
        client = self._green({7: self._pr(self.t1), 8: self._pr(self.t1, 8)},
                             {7: [{"filename": "backend/jobs/worker.py"}],
                              8: [{"filename": "backend/api/folders.py"}]})
        self._write("backend/jobs/worker.py", "y = 2\n")
        t2 = self._commit()
        before = len(client.statuses)
        # The sweep reads t1 and skips both heads; master then moves to t2.
        client.tips = [self.t1, t2]
        fresh.check(client, self.repo, None, "")
        written = client.statuses[before:]
        self.assertEqual([(path[-1], body["state"]) for path, body in written], [("7", "failure"), ("8", "success")])
        self.assertIn(f"..{t2[:7]}/", written[0][1]["description"])

    def test_a_skipped_head_that_master_never_confirms_is_an_error(self):
        client = self._green({7: self._pr(self.t1)}, {7: []})
        before = len(client.statuses)
        client.tips = [self.t1, "a" * 40]
        with mock.patch.object(fresh, "SWEEPS", 1):
            fresh.check(client, self.repo, None, "")
        self.assertEqual([body["state"] for _, body in client.statuses[before:]], ["error"])

    def test_a_failed_tip_read_after_the_sweep_fails_closed(self):
        client = self._green({7: self._pr(self.t1)}, {7: []})
        before = len(client.statuses)
        client.tip_fails = 0
        reads = iter([fresh.master_tip, lambda c: (_ for _ in ()).throw(RuntimeError("tip"))])
        with mock.patch.object(fresh, "master_tip", lambda c: next(reads)(c)):
            fresh.check(client, self.repo, None, "")
        self.assertEqual([body["state"] for _, body in client.statuses[before:]], ["error"])

    def test_a_rate_limit_stops_the_check_before_any_further_request(self):
        client = self._green({7: self._pr(self.t1), 8: self._pr(self.t1, 8)}, {7: [], 8: []})
        before = len(client.paths)
        limit = github_api.RateLimited(403, "GET", "branches/master", kind="primary-rate-limit", retry_at=1.0)
        reads = iter([fresh.master_tip])

        def tip(c: Any) -> str:
            reader = next(reads, None)
            if reader is None:
                raise limit
            return reader(c)

        with mock.patch.object(fresh, "master_tip", tip), self.assertRaises(github_api.RateLimited):
            fresh.check(client, self.repo, None, "")
        # The sweep's tip read and two status reads; nothing after the limit.
        self.assertFalse([path for path in client.paths[before:] if path.startswith("statuses/")])

    def test_a_rate_limited_status_write_stops_the_check(self):
        prs = {7: self._pr(self.t1), 8: self._pr(self.t1, 8)}
        client = FakeClient([self.t1], prs, {7: [], 8: []})
        original = client.request
        writes: list[str] = []

        def request(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            if method == "POST":
                writes.append(path)
                raise github_api.RateLimited(403, method, path, kind="secondary-rate-limit", retry_at=1.0)
            return original(method, path, body)

        client.request = request  # type: ignore[method-assign]
        with self.assertRaises(github_api.RateLimited):
            fresh.check(client, self.repo, None, "")
        self.assertEqual(writes, ["statuses/" + "f" * 39 + "7"])

    def test_the_tested_merge_is_the_baseline(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        files = {7: [{"filename": "backend/api/folders.py"}]}
        stale = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, files)
        fresh.check(stale, self.repo, [7], "")
        self.assertEqual(stale.statuses[0][1]["state"], "failure")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, files)
        fresh.check(client, self.repo, [7], "", tested={7: merge})
        self.assertEqual(client.statuses[0][1]["state"], "success")
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", client.statuses[0][1]["description"])

    def test_a_merge_of_another_head_is_no_evidence(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        other = dict(self._real_pr(self.t0, head), head={"sha": "e" * 40})
        client = FakeClient([self.t1], {7: other}, {7: [{"filename": "backend/api/folders.py"}]})
        fresh.check(client, self.repo, [7], "", tested={7: merge})
        self.assertIn(f"[{self.t0[:7]}..", client.statuses[0][1]["description"])

    def test_later_runs_reuse_the_recorded_tested_base(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)},
                            {7: [{"filename": "backend/api/folders.py"}]}, {"backend/api/folders.py": "x = 1\n"})
        fresh.check(client, self.repo, [7], "", tested={7: merge})
        self._write("tests/test_a.py", "x = 3\n")
        client.tips = [self._commit()]
        fresh.check(client, self.repo, None, "")
        self.assertEqual([body["state"] for _, body in client.statuses], ["success", "success"])
        self.assertIn(f"[{self.t1[:7]}..", client.statuses[1][1]["description"])

    def test_a_new_classifier_revision_judges_again(self):
        client = FakeClient([self.t1], {7: self._pr(self.t0)}, {7: [{"filename": "backend/api/folders.py"}]})
        fresh.check(client, self.repo, None, "")
        fresh.check(client, self.repo, None, "")
        self.repo.revision = lambda: "c" * 40  # type: ignore[method-assign]
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), 2)
        self.assertTrue(client.statuses[1][1]["description"].endswith("/ccccccc]"))

    def test_an_unknown_classifier_revision_is_never_reused(self):
        self.repo.revision = lambda: ""  # type: ignore[method-assign]
        client = FakeClient([self.t1], {7: self._pr(self.t0)}, {7: [{"filename": "backend/api/folders.py"}]})
        fresh.check(client, self.repo, None, "")
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), 2)

    def test_closed_or_other_base_is_left_alone(self):
        other = dict(self._pr(self.t0), base={"ref": "release", "sha": self.t0})
        client = FakeClient([self.t1], {7: other}, {7: []})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses, [])


class ShadowTests(GitRepoCase):
    def _judged(self, *numbers: int) -> tuple[FakeClient, list[dict[str, Any]]]:
        prs, files = {}, {}
        for number in numbers:
            head, _ = self._merge(self.t0, f"backend/api/folders_{number}.py")
            prs[number], files[number] = self._real_pr(self.t0, head, number), []
        client = FakeClient([self.t1], prs, files)
        judged: list[dict[str, Any]] = []
        fresh.check(client, self.repo, None, "", judged=judged)
        return client, judged

    def test_the_check_runs_no_candidate_code(self):
        probe = textwrap.dedent("""
            import json, sys
            from pathlib import Path
            from scripts.ci import integration_freshness as fresh
            root, tip, pr = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])

            class Client:
                written = []

                def request(self, method, path, body=None):
                    if method == "POST":
                        self.written.append(body)
                        return {}
                    if path == "branches/master":
                        return {"commit": {"sha": tip}}
                    if "/statuses" in path:
                        return []
                    if "/files" in path:
                        return [{"filename": "backend/api/folders.py"}] if path.endswith("page=1") else []
                    return pr

            repo = fresh.Repo(Path(root))
            repo.refresh = lambda tip: None
            client = Client()
            fresh.check(client, repo, [7], "")
            print(json.dumps([body["state"] for body in client.written]))
            sys.exit("scripts.ci.freshness_policy" in sys.modules or "yaml" in sys.modules)
        """)
        result = subprocess.run([sys.executable, "-c", probe, str(self.root), self.t1, json.dumps(self._pr(self.t0))],
                                cwd=fresh.ROOT, capture_output=True, check=False, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout.splitlines()[-1]), ["failure"])

    def test_every_head_gets_its_status_and_its_inputs(self):
        client, judged = self._judged(7, 8, 9)
        self.assertEqual(len(client.statuses), 3)
        self.assertEqual([item["pr"] for item in judged], [7, 8, 9])
        self.assertEqual({(item["base"], item["tip"]) for item in judged}, {(self.t0, self.t1)})

    def test_a_failing_candidate_is_that_head_s_error_only(self):
        _, judged = self._judged(7, 8)
        decide = shadow.freshness_policy.Judge.decide
        calls: list[int] = []

        def fail_first(judge: Any) -> Any:
            calls.append(1)
            if len(calls) == 1:
                raise KeyError("boom")
            return decide(judge)

        with mock.patch.object(shadow.freshness_policy.Judge, "decide", fail_first):
            results = [shadow.compare(self.repo, item) for item in judged]
        self.assertEqual([r.candidate.state for r in results], ["error", "success"])

    def test_reads_keep_odd_paths_and_declared_encodings(self):
        self._write("docs/two\nlines.txt", "one\n")
        self._write("backend/legacy.py", "")
        (self.root / "backend/legacy.py").write_bytes(b"# -*- coding: latin-1 -*-\nname = '\xe9'\n")
        self._write("backend/broken.js", "")
        (self.root / "backend/broken.js").write_bytes(b"const a = '\xff';\n")
        (self.root / "assets").mkdir()
        (self.root / "assets/blob.bin").write_bytes(b"\xff\xfe")
        sha = self._commit()
        texts = shadow.read_many(self.repo, sha, ["docs/two\nlines.txt", "backend/legacy.py", "assets/blob.bin",
                                                  "gone\n.py", "absent blob"], shadow.Budget(1 << 20))
        self.assertEqual(texts, {"docs/two\nlines.txt": "one\n", "backend/legacy.py": "# -*- coding: latin-1 -*-\n"
                                 "name = '\u00e9'\n", "assets/blob.bin": None, "gone\n.py": None, "absent blob": None})
        with self.assertRaises(shadow.freshness_policy.Unreadable):
            shadow.read_many(self.repo, sha, ["backend/broken.js"], shadow.Budget(1 << 20))

    def test_contents_past_the_read_budget_are_never_read(self):
        head, _ = self._merge(self.t0, "backend/api/folders.py")
        self._write("big.txt", "x" * (2 * 1024 * 1024))
        big = self._commit()
        modes: list[str] = []
        original = shadow._cat_file

        def spy(repo: Any, mode: str, specs: list[str]) -> bytes:
            modes.append(mode)
            return original(repo, mode, specs)

        with mock.patch.object(shadow, "_cat_file", spy):
            with self.assertRaises(shadow.freshness_policy.TooLarge):
                shadow.read_many(self.repo, big, ["big.txt", "backend/api/works.py"], shadow.Budget(1024))
        self.assertEqual(modes, ["--batch-check"])
        self.assertEqual(shadow.read_many(self.repo, big, ["big.txt", "gone.py"], shadow.Budget(4 << 20))["gone.py"],
                         None)
        shared = shadow.Budget(3 << 20)
        shadow.read_many(self.repo, big, ["big.txt"], shared)
        with self.assertRaises(shadow.freshness_policy.TooLarge):
            shadow.read_many(self.repo, big, ["big.txt"], shared)
        with mock.patch.object(shadow.freshness_policy, "MAX_TREE_BYTES", 3):
            shadow._UNIVERSE.clear()
            decision = shadow.candidate(self.repo, head, self.t0, self.t1)
        self.assertEqual(decision.state, "error")
        self.assertIn("Too large", decision.description())

    def test_a_rejected_write_is_not_reported_as_judged(self):
        head, _ = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: []})
        original = client.request

        def reject_writes(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            if method == "POST":
                raise ApiError(422, method, path)
            return original(method, path, body)

        client.request = reject_writes  # type: ignore[method-assign]
        judged: list[dict[str, Any]] = []
        self.assertEqual(fresh.check(client, self.repo, None, "", judged=judged), 1)
        self.assertEqual(judged, [])

    def test_a_dry_run_is_not_reported_as_judged(self):
        head, _ = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: []})
        judged: list[dict[str, Any]] = []
        fresh.check(client, self.repo, None, "", dry_run=True, judged=judged)
        self.assertEqual(judged, [])
        fresh.check(client, self.repo, None, "", judged=judged)
        self.assertEqual([row["pr"] for row in judged], [7])

    def test_evidence_found_by_the_last_round_is_never_left_behind(self):
        head, _ = self._merge(self.t0, "backend/api/folders.py")
        masters = [self.t0, self.t1]
        for n in range(fresh.EVIDENCE_ROUNDS - 1):
            self._write(f"docs/note_{n}.md", "x\n")
            masters.append(self._commit())
        client = FakeClient([masters[-1]], {7: self._real_pr(self.t0, head)}, {7: []})

        def a_newer_record_each_time(client: Any, repo: Any, head: str, base: str, tip: str,
                                     history: Any = None) -> dict[str, Any] | None:
            later = masters[masters.index(base) + 1:]
            return {"context": fresh.CONTEXT, "state": "pending",
                    "description": f"Recorded [{later[0][:7]}..{later[0][:7]}/{'a' * 7}]"} if later else None

        judged: list[dict[str, Any]] = []
        with mock.patch.object(fresh, "newer_evidence", a_newer_record_each_time):
            fresh.check(client, self.repo, None, "", judged=judged)
        written = [body for _, body in client.statuses]
        self.assertEqual(len(written), fresh.EVIDENCE_ROUNDS + 1)
        self.assertEqual(written[-1]["state"], "error")
        self.assertIn("Newer test records", written[-1]["description"])
        self.assertEqual(len(judged), fresh.EVIDENCE_ROUNDS - 1)

    def test_the_summary_and_records(self):
        _, judged = self._judged(7)
        results = [shadow.compare(self.repo, item) for item in judged]
        summary, records = self.root / "summary.md", self.root / "shadow.jsonl"
        shadow.write_shadow(results, str(summary), str(records))
        self.assertIn("| #7 | failure | success |", summary.read_text(encoding="utf-8"))
        line = json.loads(records.read_text(encoding="utf-8"))
        self.assertEqual((line["pr"], line["legacy"]["state"], line["candidate"]["state"]), (7, "failure", "success"))

    def test_the_shadow_job_reads_the_judged_file(self):
        _, judged = self._judged(7)
        inputs, out = self.root / "judged.jsonl", self.root / "out.jsonl"
        inputs.write_text("".join(json.dumps(item) + "\n" for item in judged), encoding="utf-8")
        with mock.patch.object(shadow.fresh, "Repo", lambda root: self.repo), \
                mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}):
            self.assertEqual(shadow.main(["--judged", str(inputs), "--out", str(out)]), 0)
            self.assertEqual(shadow.main(["--judged", str(self.root / "none.jsonl"), "--out", str(out)]), 0)
        self.assertEqual(json.loads(out.read_text(encoding="utf-8"))["pr"], 7)


class RecordTests(GitRepoCase):
    def _event(self, head: str, merge: str, action: str = "synchronize") -> Any:
        path = self.root / "event.json"
        path.write_text(json.dumps({"action": action, "number": 7, "pull_request": {"head": {"sha": head}}}),
                        encoding="utf-8")
        return mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": str(path),
                                            "GITHUB_SHA": merge})

    def test_a_record_newer_than_the_listing_is_judged_not_skipped(self):
        head, _ = self._merge(self.t1, "backend/api/folders.py")
        client = GraphClient([self.t1], {7: self._real_pr(self.t1, head)}, {7: [{"filename": "backend/api/folders.py"}]})
        with mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": "o/r"}):
            fresh.check(client, self.repo, None, "")
            listed = client.graphql("", {})
            client.graphql = lambda query, variables: listed  # type: ignore[method-assign]
            # A record job that read the history before that verdict was written.
            client.statuses.append((f"statuses/{head}", {
                "state": "pending", "context": fresh.CONTEXT,
                "description": "Waiting for the freshness check" + fresh._stamp(self.t1, self.t1, self.repo.revision())}))
            fresh.check(client, self.repo, None, "")
        self.assertEqual(client.statuses[-1][1]["state"], "success")

    def test_a_superseded_run_keeps_the_tested_master(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        with self._event(head, merge):
            fresh.record(client, self.repo)
        self.assertEqual(client.statuses[0][1]["state"], "pending")
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", client.statuses[0][1]["description"])
        # The run of that event was replaced: a later run has no tested merge of its own.
        fresh.check(client, self.repo, None, "")
        self.assertEqual(client.statuses[1][1]["state"], "success")
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", client.statuses[1][1]["description"])

    def test_older_evidence_never_replaces_newer(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: []})
        with self._event(head, merge):
            fresh.record(client, self.repo)
        # A late record of an earlier event that tested t0.
        _git(self.root, "checkout", "-q", "--detach", self.t0)
        tree = _git(self.root, "rev-parse", "HEAD^{tree}")
        older = _git(self.root, "commit-tree", tree, "-p", self.t0, "-p", head, "-m", "old merge")
        _git(self.root, "checkout", "-q", "master")
        with self._event(head, older):
            fresh.record(client, self.repo)
        self.assertEqual(len(client.statuses), 1)

    def test_a_sweep_that_read_older_evidence_never_stamps_over_a_record(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        original = fresh.evaluate
        recorded: list[bool] = []

        def evaluate_while_recorded(*args: Any) -> Any:
            if not recorded:
                recorded.append(True)
                with self._event(head, merge):
                    fresh.record(client, self.repo)
            return original(*args)

        with mock.patch.object(fresh, "evaluate", side_effect=evaluate_while_recorded):
            fresh.check(client, self.repo, None, "")
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", client.statuses[-1][1]["description"])

    def test_a_record_between_the_last_read_and_the_write_is_kept(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        original = client.request
        recorded: list[bool] = []

        def record_before_the_first_write(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            if method == "POST" and not recorded:
                recorded.append(True)
                with self._event(head, merge):
                    fresh.record(client, self.repo)
            return original(method, path, body)

        client.request = record_before_the_first_write  # type: ignore[method-assign]
        fresh.check(client, self.repo, None, "")
        descriptions = [body["description"] for _, body in client.statuses]
        self.assertIn(f"[{self.t0[:7]}..", descriptions[1])
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", descriptions[-1])
        # A later run finds the record in the latest status.
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), len(descriptions))

    def test_an_older_event_run_never_stamps_over_a_newer_record(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        _git(self.root, "checkout", "-q", "--detach", self.t0)
        tree = _git(self.root, "rev-parse", "HEAD^{tree}")
        older = _git(self.root, "commit-tree", tree, "-p", self.t0, "-p", head, "-m", "old merge")
        _git(self.root, "checkout", "-q", "master")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        with self._event(head, merge):
            fresh.record(client, self.repo)
        fresh.check(client, self.repo, [7], "", tested={7: older})
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", client.statuses[-1][1]["description"])

    def test_an_older_record_written_last_never_keeps_its_verdict(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        _git(self.root, "checkout", "-q", "--detach", self.t0)
        tree = _git(self.root, "rev-parse", "HEAD^{tree}")
        older = _git(self.root, "commit-tree", tree, "-p", self.t0, "-p", head, "-m", "old merge")
        _git(self.root, "checkout", "-q", "master")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        with self._event(head, merge):
            fresh.record(client, self.repo)
        fresh.check(client, self.repo, None, "")
        self.assertEqual(client.statuses[-1][1]["state"], "success")
        # Both record jobs read before either wrote: the older one writes last.
        late = FakeClient([self.t1], {}, {})
        with self._event(head, older):
            fresh.record(late, self.repo)
        client.statuses += late.statuses
        fresh.check(client, self.repo, None, "")
        last = client.statuses[-1][1]
        self.assertEqual(last["state"], "success", last["description"])
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", last["description"])
        # A later sweep finds the live status current.
        count = len(client.statuses)
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), count)

    def _stop_after_a_record_lands_in_the_first_write(self, client: FakeClient, head: str, merge: str) -> None:
        original = client.request
        recorded: list[bool] = []
        written: list[bool] = []

        def record_then_stop_after_the_write(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            if method == "POST" and not recorded:
                recorded.append(True)
                with self._event(head, merge):
                    fresh.record(client, self.repo)
                written.append(True)
            elif method == "GET" and "/statuses" in path and written:
                raise github_api.RateLimited(403, method, path, kind="primary-rate-limit", retry_at=1.0)
            return original(method, path, body)

        client.request = record_then_stop_after_the_write  # type: ignore[method-assign]
        with self.assertRaises(github_api.RateLimited):
            fresh.check(client, self.repo, None, "")
        client.request = original  # type: ignore[method-assign]

    def test_a_failure_written_over_a_record_by_an_interrupted_sweep_is_judged_again(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        self._stop_after_a_record_lands_in_the_first_write(client, head, merge)
        self.assertEqual(client.statuses[-1][1]["state"], "failure")
        self.assertIn(f"[{self.t0[:7]}..", client.statuses[-1][1]["description"])
        fresh.check(client, self.repo, None, "")
        last = client.statuses[-1][1]
        self.assertEqual(last["state"], "success", last["description"])
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", last["description"])
        count = len(client.statuses)
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), count)

    def test_a_record_past_the_first_page_of_statuses_is_still_found(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: [{"filename": "backend/api/folders.py"}]},
                            {"backend/api/folders.py": "x = 1\n"})
        self._stop_after_a_record_lands_in_the_first_write(client, head, merge)
        other = ("statuses/" + head, {"context": "other", "state": "success", "description": "x"})
        client.statuses[-1:-1] = [other] * fresh.STATUS_PAGE
        fresh.check(client, self.repo, None, "")
        last = client.statuses[-1][1]
        self.assertEqual(last["state"], "success", last["description"])
        self.assertIn(f"[{self.t1[:7]}..{self.t1[:7]}/", last["description"])

    def test_master_changes_never_grow_as_the_tested_base_advances(self):
        a = self.t1
        self._write("backend/jobs/lib.py", "def new(): pass\n")
        b = self._commit()
        _git(self.root, "rm", "-q", "backend/jobs/lib.py")
        tip = self._commit()
        self.assertEqual(self.repo.changed(a, tip), [])
        self.assertEqual(self.repo.touched(a, tip), ["backend/jobs/lib.py"])
        self.assertEqual(self.repo.touched(b, tip), ["backend/jobs/lib.py"])

    def test_a_base_off_masters_first_parents_is_an_error(self):
        _git(self.root, "checkout", "-q", "-b", "side", self.t1)
        self._write("backend/jobs/side.py", "x = 1\n")
        side = self._commit()
        _git(self.root, "checkout", "-q", "master")
        self._write("backend/api/other.py", "x = 1\n")
        self._commit()
        _git(self.root, "merge", "-q", "--no-ff", "--no-edit", "side")
        tip = _git(self.root, "rev-parse", "HEAD")
        self.assertIsNone(self.repo.touched(side, tip))
        self.assertEqual(self.repo.touched(self.t1, tip), ["backend/api/other.py", "backend/jobs/side.py"])
        client = FakeClient([tip], {}, {7: [{"filename": "backend/api/works.py"}]})
        self.assertEqual(fresh.evaluate(client, self.repo, self._pr(side), side, tip).state, "error")

    def _publish_with_a_record_landing_mid_sweep(self, client: FakeClient, head: str, merge: str) -> list[dict[str, Any]]:
        """Run a sweep that a rate limit stops right after the merge's record lands, then a full sweep."""
        original = client.request
        recorded: list[bool] = []
        written: list[bool] = []
        limited: list[bool] = []

        def record_then_stop_after_the_write(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            self.assertFalse(limited, f"{method} {path} after the rate limit")
            if method == "POST" and not recorded:
                recorded.append(True)
                with self._event(head, merge):
                    fresh.record(client, self.repo)
                written.append(True)
            elif method == "GET" and "/statuses" in path and written:
                limited.append(True)
                raise github_api.RateLimited(403, method, path, kind="primary-rate-limit", retry_at=1.0)
            return original(method, path, body)

        client.request = record_then_stop_after_the_write  # type: ignore[method-assign]
        with self.assertRaises(github_api.RateLimited):
            fresh.check(client, self.repo, None, "")
        client.request = original  # type: ignore[method-assign]
        fresh.check(client, self.repo, None, "")
        return [body for _, body in client.statuses if body["state"] != "pending"]

    def test_no_sweep_publishes_a_success_that_a_newer_record_refutes(self):
        # B adds lib.py and the tip reverts it: the net diff A..T is empty, B..T is not.
        a = self.t1
        self._write("backend/jobs/lib.py", "def new(): pass\n")
        b = self._commit()
        head, merge = self._merge(a, "backend/jobs/use.py")
        _git(self.root, "rm", "-q", "backend/jobs/lib.py")
        tip = self._commit()
        client = FakeClient([tip], {7: self._real_pr(a, head)}, {7: [{"filename": "backend/jobs/use.py"}]},
                            {"backend/jobs/use.py": "from backend.jobs.lib import new\n"})
        self.assertEqual(fresh.evaluate(client, self.repo, self._real_pr(a, head), b, tip).state, "failure")
        published = self._publish_with_a_record_landing_mid_sweep(client, head, merge)
        self.assertEqual([body["state"] for body in published], ["failure", "failure"])
        self.assertIn(f"[{b[:7]}..{tip[:7]}/", published[-1]["description"])

    def test_a_path_master_removed_meanwhile_does_not_hide_an_import_target(self):
        # A..B creates and removes features/foo.ts; T then imports '../foo', which resolves to foo/index.ts.
        features = "frontend-app/src/features"
        self._write(f"{features}/foo/index.ts", "export const old = 1;\nexport const newValue = 2;\n")
        a = self._commit()
        self._write(f"{features}/foo.ts", "export const temporary = 1;\n")
        self._commit()
        _git(self.root, "rm", "-q", f"{features}/foo.ts")
        b = self._commit()
        _git(self.root, "checkout", "-q", "--detach", a)
        self._write(f"{features}/foo/index.ts", "export const old = 1;\n")
        head = self._commit()
        _git(self.root, "checkout", "-q", "master")
        tree = _git(self.root, "rev-parse", "master^{tree}")
        merge = _git(self.root, "commit-tree", tree, "-p", "master", "-p", head, "-m", "merge")
        self._write(f"{features}/bar/use.ts", "import { newValue } from '../foo';\n")
        tip = self._commit()
        client = FakeClient([tip], {7: self._real_pr(a, head)}, {})
        for base in (a, b):
            with self.subTest(base=base[:7]):
                verdict = fresh.evaluate(client, self.repo, self._real_pr(a, head), base, tip)
                self.assertEqual(verdict.state, "failure", verdict.description)
                self.assertIn(f"{features}/foo/index.ts", verdict.description)
        published = self._publish_with_a_record_landing_mid_sweep(client, head, merge)
        self.assertEqual([body["state"] for body in published], ["failure", "failure"])

    def test_a_failed_history_read_is_an_error_for_that_head_only(self):
        head, _ = self._merge(self.t0, "backend/api/folders.py")
        other, _ = self._merge(self.t0, "backend/api/tags.py")
        prs = {7: self._real_pr(self.t0, head), 8: self._real_pr(self.t0, other, 8)}
        client = FakeClient([self.t1], prs, {7: [{"filename": "backend/api/folders.py"}],
                                              8: [{"filename": "backend/api/tags.py"}]},
                            {"backend/api/folders.py": "x = 1\n", "backend/api/tags.py": "x = 1\n"})
        original = client.request

        def history_fails_for_head(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            # The read after the verdict fails; the read before it, for the last verdict, works.
            if path.startswith(f"commits/{head}/statuses") and ("statuses/" + head) in dict(client.statuses):
                raise ApiError(502, method, path)
            return original(method, path, body)

        client.request = history_fails_for_head  # type: ignore[method-assign]
        fresh.check(client, self.repo, None, "")
        last = {posted: body for posted, body in client.statuses}
        self.assertEqual(last["statuses/" + head]["state"], "error")
        self.assertIn("status history not read", last["statuses/" + head]["description"])
        self.assertIn("Update branch", last["statuses/" + other]["description"])

    def test_only_a_merge_of_the_event_head_is_recorded(self):
        head, merge = self._merge(self.t0, "backend/api/folders.py")
        client = FakeClient([self.t1], {}, {})
        for event_head, sha, action in (("e" * 40, merge, "synchronize"), (head, merge, "edited"),
                                        (head, self.t1, "synchronize")):
            with self.subTest(action=action, sha=sha[:7]), self._event(event_head, sha, action):
                fresh.record(client, self.repo)
        self.assertEqual(client.statuses, [])


class GraphClient(FakeClient):
    """Also answers the open pull request query, as GitHubClient.graphql does."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.queries = 0

    def graphql(self, query: str, variables: dict[str, Any]) -> Any:
        self.queries += 1
        nodes = []
        for pr in self.prs.values():
            head = pr["head"]["sha"]
            mine = [body for posted, body in reversed(self.statuses) if posted == "statuses/" + head]
            status = {"context": {"state": mine[0]["state"].upper(), "description": mine[0]["description"]}} \
                if mine else {"context": None}
            nodes.append({"number": pr["number"], "baseRefName": pr["base"]["ref"], "baseRefOid": pr["base"]["sha"],
                          "headRefOid": head, "commits": {"nodes": [{"commit": {"oid": head, "status": status}}]}})
        return {"repository": {"pullRequests": {"totalCount": len(nodes), "nodes": nodes,
                                                "pageInfo": {"hasNextPage": False, "endCursor": None}}}}


class RequestReductionTests(GitRepoCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": "o/r"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_one_query_lists_every_pull_request_with_its_last_verdict(self):
        prs = {n: self._pr(self.t0, n) for n in (7, 8)} | {9: self._pr(self.t1, 9)}
        files = {n: [{"filename": "backend/api/folders.py"}] for n in prs}
        client = GraphClient([self.t1], prs, files)
        fresh.check(client, self.repo, None, "")
        self.assertEqual([body["state"] for _, body in client.statuses], ["failure", "failure", "success"])
        client.paths.clear()
        fresh.check(client, self.repo, None, "")
        self.assertEqual(len(client.statuses), 3)
        # Unchanged verdicts: a tip read before and after, no pull request list, and one history read per head.
        head = "f" * 39
        self.assertEqual(client.paths, ["branches/master", *(f"commits/{head}{n}/statuses?per_page=100&page=1"
                                                             for n in (7, 8, 9)), "branches/master"])
        self.assertEqual(client.queries, 2)

    def test_a_malformed_query_answer_falls_back_to_the_rest_list(self):
        client = GraphClient([self.t1], {7: self._pr(self.t1)}, {7: []})
        client.graphql = lambda query, variables: {"repository": {"pullRequests": {"totalCount": 2, "nodes": []}}}
        fresh.check(client, self.repo, None, "")
        self.assertEqual(client.statuses[0][1]["state"], "success")
        self.assertIn("pulls?state=open&base=master&per_page=100&page=1", client.paths)

    def test_a_secondary_limit_on_the_query_stops_without_a_rest_request(self):
        client = GraphClient([self.t1], {7: self._pr(self.t1)}, {7: []})

        def limited(query: str, variables: dict[str, Any]) -> Any:
            raise github_api.RateLimited(403, "POST", "graphql", kind="secondary-rate-limit", retry_at=1.0)

        client.graphql = limited
        with self.assertRaises(github_api.RateLimited):
            fresh.check(client, self.repo, None, "")
        self.assertFalse([p for p in client.paths if p.startswith("pulls")])
        self.assertEqual(client.statuses, [])

    def test_a_spent_graphql_quota_falls_back_to_the_rest_list(self):
        client = GraphClient([self.t1], {7: self._pr(self.t1)}, {7: []})

        def spent(query: str, variables: dict[str, Any]) -> Any:
            raise github_api.RateLimited(200, "POST", "graphql", kind="primary-rate-limit", retry_at=1.0,
                                         resource="graphql")

        client.graphql = spent
        fresh.check(client, self.repo, None, "")
        self.assertIn("pulls?state=open&base=master&per_page=100&page=1", client.paths)

    def test_git_reads_the_pull_request_files_when_it_has_the_head(self):
        head, merge = self._merge(self.t0, "backend/api/works_extra.py")
        client = FakeClient([self.t1], {7: self._real_pr(self.t0, head)}, {7: []})
        fresh.check(client, self.repo, [7], "")
        self.assertEqual(client.statuses[0][1]["state"], "failure")
        self.assertFalse([p for p in client.paths if "/files" in p or p.startswith("contents/")])

    def test_git_lists_a_rename_with_its_old_path(self):
        _git(self.root, "checkout", "-q", "--detach", self.t0)
        _git(self.root, "mv", "backend/api/works.py", "tests/works_moved.py")
        head = self._commit()
        _git(self.root, "checkout", "-q", "master")
        changes = self.repo.pr_changes(self.t1, head)
        self.assertEqual(changes, [{"filename": "tests/works_moved.py", "status": "renamed",
                                    "previous_filename": "backend/api/works.py"}])
        self.assertIsNone(self.repo.pr_changes(self.t1, "e" * 40))


class EventMergeTests(unittest.TestCase):
    def _merge(self, event_name: str, action: str, sha: str = "a" * 40) -> dict[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "event.json"
            path.write_text(json.dumps({"action": action, "number": 12}), encoding="utf-8")
            env = {"GITHUB_EVENT_NAME": event_name, "GITHUB_EVENT_PATH": str(path), "GITHUB_SHA": sha}
            with mock.patch.dict(os.environ, env):
                return fresh.event_merge()

    def test_only_events_that_start_the_gates_give_evidence(self):
        for action in ("opened", "reopened", "synchronize"):
            with self.subTest(action=action):
                self.assertEqual(self._merge("pull_request", action), {12: "a" * 40})
        self.assertEqual(self._merge("pull_request", "edited"), {})
        self.assertEqual(self._merge("push", "synchronize"), {})
        self.assertEqual(self._merge("pull_request", "synchronize", "main"), {})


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
        self.assertEqual(triggers["schedule"], [{"cron": "23 * * * *"}])
        self.assertEqual(triggers["push"], {"branches": ["master"]})
        self.assertIn("workflow_dispatch", triggers)

    def test_one_queue_checks_every_pull_request(self):
        self.assertNotIn("concurrency", self.flow)
        self.assertEqual(self.flow["jobs"]["freshness"]["concurrency"],
                         {"group": "integration-freshness", "cancel-in-progress": False})
        run = self._step("Set the status of every open pull request")["run"]
        self.assertIn("python3 scripts/ci/integration_freshness.py --all", run)
        self.assertNotIn("--pr", run)

    def _step(self, name: str, job: str = "freshness") -> dict[str, Any]:
        return next(step for step in self.flow["jobs"][job]["steps"] if step.get("name") == name)

    def test_no_classifier_on_master_sets_no_status(self):
        run = self._step("Set the status of every open pull request")["run"]
        with tempfile.TemporaryDirectory() as tmp:
            result = subprocess.run(["bash", "-e", "-c", run], cwd=tmp, capture_output=True, text=True,
                                    env={"PATH": "/usr/bin:/bin"})
        self.assertEqual(result.returncode, 0)
        self.assertIn("no status set", result.stdout)

    def test_no_other_workflow_or_script_sets_the_status(self):
        own = {WORKFLOW, ROOT / "scripts/ci/integration_freshness.py"}
        for folder, pattern in ((".github/workflows", "*.yml"), ("scripts", "**/*.py")):
            for path in sorted((ROOT / folder).glob(pattern)):
                if path in own:
                    continue
                with self.subTest(path=path.name):
                    self.assertNotIn(fresh.CONTEXT, path.read_text(encoding="utf-8"))

    def test_the_record_job_runs_outside_the_queue_with_trusted_code(self):
        record = self.flow["jobs"]["record"]
        self.assertNotIn("concurrency", record)
        self.assertEqual(record["permissions"], {"contents": "read", "statuses": "write"})
        self.assertEqual(record["steps"][0]["with"]["ref"], "master")
        self.assertIn("--record", record["steps"][-1]["run"])
        self.assertIn("github.event.action != 'edited'", record["if"])
        freshness = self.flow["jobs"]["freshness"]
        self.assertEqual(freshness["needs"], "record")
        self.assertTrue(freshness["if"].startswith("!cancelled()"))

    def test_the_check_only_writes_what_it_compared(self):
        run = self._step("Set the status of every open pull request")["run"]
        self.assertIn('--judged "$RUNNER_TEMP/freshness-judged.jsonl"', run)
        steps = " ".join(json.dumps(step) for step in self.flow["jobs"]["freshness"]["steps"])
        for word in ("pyyaml", "freshness_shadow", "freshness_policy"):
            self.assertNotIn(word, steps.lower())
        self.assertIn("actions/upload-artifact@", self._step("Keep what each verdict compared")["uses"])

    def test_the_shadow_job_is_apart_and_writes_no_status(self):
        job = self.flow["jobs"]["shadow"]
        self.assertEqual(job["needs"], "freshness")
        self.assertNotIn("concurrency", job)
        self.assertEqual(job["permissions"], {"contents": "read"})
        self.assertIn("!cancelled()", job["if"])
        self.assertEqual(job["steps"][0]["with"]["ref"], "master")
        self.assertFalse(job["steps"][0]["with"]["persist-credentials"])
        self.assertNotIn("GITHUB_TOKEN", json.dumps(job))
        run = self._step("Judge the same heads with the candidate classifier", "shadow")["run"]
        self.assertIn("scripts/ci/freshness_shadow.py --judged", run)
        upload = self._step("Keep the shadow comparison", "shadow")
        self.assertEqual(upload["with"]["name"], "integration-freshness-shadow")

    def test_job_name_differs_from_the_status_context(self):
        self.assertNotEqual(self.flow["jobs"]["freshness"]["name"], fresh.CONTEXT)


if __name__ == "__main__":
    unittest.main()
