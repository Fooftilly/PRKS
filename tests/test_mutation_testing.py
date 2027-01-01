"""Contract tests for the advisory mutation-testing runner (#651 B2)."""

from __future__ import annotations

import ast
import io
import json
import os
import re
import shutil
import signal
import subprocess  # nosec B404 - fixed git fixture commands, shell=False
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest import mock

from scripts import build_frontend
from scripts.ci import mutation_testing
from scripts.ci.docs_only import AUDITED_CONFIG_FILES
from scripts.ci.mutation_testing import (
    DEPENDABOT,
    DEPENDENCY_MANIFESTS,
    GIT_SECONDS,
    OUTCOMES,
    PLANTED,
    SETUP_PATHS,
    STATS_KEYS,
    TARGETS,
    Target,
    apply_defect,
    by_function,
    main,
    mutmut_config,
    planted_defects,
    planted_result_json,
    pr_scope,
    prepare_workspace,
    pull_request_changes,
    pull_request_needs_run,
    reported_targets,
    stryker_config,
    stryker_stats,
    survivors,
    unittest_outcome,
    validate_stats,
    vitest_mutation_config,
)
from scripts.ci.planted_defects import DEFECTS, Defect
from scripts.ci.scheduled_report import mutation_comment, parse_result

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "mutation-testing.yml"


def _stats(**overrides: int) -> dict[str, int]:
    stats = {key: 0 for key in STATS_KEYS}
    stats.update(total=10, killed=7, survived=2, no_tests=1)
    stats.update(overrides)
    return stats


def _reads_checkout_git(call: ast.Call) -> bool:
    """``_git(ROOT, ...)`` or ``subprocess.run(["git", ...], cwd=ROOT)``."""
    def is_root(node: ast.expr | None) -> bool:
        return isinstance(node, ast.Name) and node.id == "ROOT"

    name = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
    if name.endswith("git") and call.args and is_root(call.args[0]):
        return True
    argv = call.args[0] if call.args else None
    return (
        isinstance(argv, ast.List) and bool(argv.elts)
        and isinstance(argv.elts[0], ast.Constant) and argv.elts[0].value == "git"
        and any(kw.arg == "cwd" and is_root(kw.value) for kw in call.keywords)
    )


def _test_ids(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return {
        f"{path.relative_to(ROOT).as_posix()}::{cls.name}::{fn.name}"
        for cls in tree.body if isinstance(cls, ast.ClassDef)
        for fn in cls.body if isinstance(fn, ast.FunctionDef) and fn.name.startswith("test")
    }


class MutationTargetTests(unittest.TestCase):
    def test_every_target_names_existing_files_and_tests(self):
        for name, target in TARGETS.items():
            with self.subTest(target=name):
                for path in target.mutate + target.tests:
                    self.assertTrue((ROOT / path).is_file(), path)
                for test in target.deselect:
                    file = test.split("::", 1)[0]
                    self.assertIn(file, target.tests)
                    self.assertIn(test, _test_ids(ROOT / file))

    def test_selected_mutmut_tests_never_run_git_in_the_checkout(self):
        # The workspace is a copy of the tracked files with no .git.
        for target in TARGETS.values():
            for file in () if target.stryker else target.tests:
                tree = ast.parse((ROOT / file).read_text(encoding="utf-8"))
                classes = [node for node in tree.body if isinstance(node, ast.ClassDef)]
                for cls in classes:
                    for fn in cls.body:
                        if not isinstance(fn, ast.FunctionDef):
                            continue
                        test_id = f"{file}::{cls.name}::{fn.name}"
                        if test_id in target.deselect:
                            continue
                        with self.subTest(test=test_id):
                            self.assertFalse(any(
                                isinstance(node, ast.Call) and _reads_checkout_git(node)
                                for node in ast.walk(fn)
                            ))

    def test_the_workflow_matrix_runs_every_target(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        match = re.search(r"target: \[([^\]]*)\]", text)
        assert match is not None
        self.assertEqual([t.strip() for t in match.group(1).split(",")], reported_targets())
        self.assertIn("python scripts/ci/install_pinned_python.py mutation", text)
        self.assertNotIn("pip install", text)

    def test_config_lists_targets_selection_and_deselection(self):
        target = Target(
            mutate=("scripts/ci/a.py", "scripts/ci/b.py"),
            tests=("tests/test_a.py",),
            deselect=("tests/test_a.py::A::test_cli",),
        )
        self.assertEqual(mutmut_config(target, ["backend", "tests"]), (
            "[mutmut]\n"
            "source_paths=scripts/ci/\n"
            "only_mutate=\n    scripts/ci/a.py\n    scripts/ci/b.py\n"
            "pytest_add_cli_args_test_selection=\n    tests/test_a.py\n"
            "pytest_add_cli_args=\n    --deselect=tests/test_a.py::A::test_cli\n"
            "also_copy=\n    backend\n    tests\n"
        ))
        self.assertNotIn("pytest_add_cli_args=", mutmut_config(
            Target(mutate=("backend/x.py",), tests=("tests/test_x.py",)), [],
        ))

    def test_a_target_mutates_one_directory(self):
        with self.assertRaises(ValueError):
            mutmut_config(Target(mutate=("backend/a.py", "scripts/b.py"), tests=()), [])

    def test_the_workspace_copies_tracked_files_but_never_the_audited_configs(self):
        with tempfile.TemporaryDirectory() as folder:
            workspace = Path(folder)
            prepare_workspace(ROOT, TARGETS["text-identity"], workspace)
            self.assertTrue((workspace / "backend/domain/text_identity.py").is_file())
            self.assertTrue((workspace / "tests/test_text_identity.py").is_file())
            config = (workspace / "setup.cfg").read_text(encoding="utf-8")
            for name in AUDITED_CONFIG_FILES:
                self.assertFalse((workspace / name).exists(), name)
                self.assertNotIn(name, config)
            self.assertTrue(config.startswith("[mutmut]\nsource_paths=backend/domain/\n"))
            self.assertIn("    backend\n", config)

    def test_the_research_markup_workspace_runs_its_node_selftest(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        with tempfile.TemporaryDirectory() as folder:
            workspace = Path(folder)
            prepare_workspace(ROOT, TARGETS["research-markup"], workspace)
            for name in build_frontend.build_outputs():
                self.assertEqual((workspace / name).exists(), name != build_frontend.STAMP, name)
            ran = subprocess.run(  # nosec B603 - fixed node argv
                [node, "tests/browser/run_research_links_selftest.js"], cwd=workspace,
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(ran.returncode, 0, ran.stderr)

    def test_every_file_a_stryker_test_imports_reaches_the_workspace(self):
        tracked = set(mutation_testing._tracked(ROOT))
        built = set(build_frontend.build_outputs())
        imported = set()
        for name, target in TARGETS.items():
            for test in target.tests if target.stryker else ():
                for spec in re.findall(r"from '(\.[^'?]+\.\w+)(?:\?raw)?'", (ROOT / test).read_text(encoding="utf-8")):
                    path = os.path.normpath(os.path.join(os.path.dirname(test), spec))
                    imported.add(path)
                    with self.subTest(target=name, path=path):
                        self.assertTrue(path in tracked or (target.frontend_build and path in built))
        self.assertIn("frontend/js/sync-reconcile.js", imported)

    def _built_checkout(self, root: Path) -> Target:
        """A checkout with a tracked target, build outputs and an ignored file no build declares."""
        _git_repo(root, "x = 1\n")
        (root / ".gitignore").write_text("/frontend/\n/.frontend-build.json\n/private.txt\n", encoding="utf-8")
        for name in ("frontend/js/i18n.js", "frontend/vue/deep/app.js", ".frontend-build.json", "private.txt"):
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(name, encoding="utf-8")
        return Target(mutate=("backend/m.py",), tests=("backend/test_m.py",), frontend_build=True)

    def _prepare_built(self, problems: list[str], **changes: object) -> set[str]:
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryDirectory() as copy:
            root, workspace = Path(folder), Path(copy)
            target = replace(self._built_checkout(root), **changes)  # type: ignore[arg-type]
            tracked = [*target.mutate, *target.tests]
            for name in tracked:
                (root / name).parent.mkdir(exist_ok=True)
                (root / name).write_text("", encoding="utf-8")
            _git(root, "add", *tracked)
            outputs = (".frontend-build.json", "frontend/js/i18n.js", "frontend/vue")
            with mock.patch.object(build_frontend, "check", return_value=problems), \
                    mock.patch.object(build_frontend, "build_outputs", return_value=outputs):
                prepare_workspace(root, target, workspace)
            return {path.relative_to(workspace).as_posix() for path in workspace.rglob("*") if path.is_file()}

    def test_a_workspace_gets_the_declared_build_outputs_and_no_other_ignored_file(self):
        source = {"m.py", "backend/m.py", "backend/test_m.py", "setup.cfg"}
        self.assertEqual(self._prepare_built([]), source | {"frontend/js/i18n.js", "frontend/vue/deep/app.js"})
        self.assertEqual(self._prepare_built(["not read"], frontend_build=False), source)

    def test_a_missing_or_stale_frontend_build_is_refused(self):
        with self.assertRaisesRegex(ValueError, r"stale: island x\n.*python scripts/build_frontend\.py"):
            self._prepare_built(["stale: island x"])

    def test_an_untracked_target_file_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(ValueError, "not tracked"):
                prepare_workspace(ROOT, Target(mutate=("backend/nope.py",), tests=()), Path(folder))

    def test_keep_refuses_an_existing_workspace_and_leaves_it_untouched(self):
        with tempfile.TemporaryDirectory() as folder:
            saved = Path(folder) / "text-identity" / "report.txt"
            saved.parent.mkdir()
            saved.write_text("keep me", encoding="utf-8")
            with redirect_stderr(io.StringIO()) as err:
                self.assertEqual(main(["run", "text-identity", "--keep", folder]), 1)
            self.assertIn("already exists", err.getvalue())
            self.assertEqual(saved.read_text(encoding="utf-8"), "keep me")


class MutationStatsTests(unittest.TestCase):
    def test_complete_stats_pass(self):
        self.assertEqual(validate_stats(_stats()), _stats())

    def test_incomplete_or_malformed_stats_fail(self):
        missing = _stats()
        del missing["segfault"]
        for label, stats in (
            ("not a dict", []),
            ("missing key", missing),
            ("extra key", {**_stats(), "other": 0}),
            ("negative", _stats(timeout=-1, killed=8)),
            ("bool", _stats(segfault=True)),
            ("nothing killed", _stats(killed=0, survived=9)),
            ("unaccounted", _stats(total=11)),
            ("segfault", _stats(segfault=1, total=11)),
            ("interrupted", _stats(check_was_interrupted_by_user=1, total=11)),
        ):
            with self.subTest(label), self.assertRaises(ValueError):
                validate_stats(stats)

    def test_survivors_are_read_from_mutmut_results(self):
        output = (
            "    scripts.ci.docs_only.x__git__mutmut_3: survived\n"
            "    scripts.ci.docs_only.x__git__mutmut_1: killed\n"
            "    scripts.ci.wiki_links.x_map_prose__mutmut_2: survived\n"
            "    backend.x.x_f__mutmut_9: no tests\n"
        )
        names = survivors(output)
        self.assertEqual(names, [
            "scripts.ci.docs_only.x__git__mutmut_3",
            "scripts.ci.wiki_links.x_map_prose__mutmut_2",
        ])
        self.assertEqual(by_function(names + ["scripts.ci.docs_only.x__git__mutmut_7"]), [
            ("scripts.ci.docs_only.x__git", 2),
            ("scripts.ci.wiki_links.x_map_prose", 1),
        ])


def _mutant(status: str, line: int) -> dict[str, object]:
    return {"status": status, "location": {"start": {"line": line, "column": 1}}}


class StrykerTargetTests(unittest.TestCase):
    def test_ts_targets_run_stryker_and_python_targets_run_mutmut(self):
        for name, target in TARGETS.items():
            with self.subTest(target=name):
                self.assertEqual(target.stryker, name.startswith("ts-"))
                if target.stryker:
                    for path in target.mutate + target.tests:
                        self.assertTrue(path.startswith("frontend-app/src/"), path)

    def test_the_config_mutates_only_the_target_in_place(self):
        target = TARGETS["ts-sync-reconcile"]
        config = stryker_config(target)
        self.assertEqual(config["mutate"], ["src/sync/reconcile.ts"])
        self.assertIs(config["inPlace"], True)
        self.assertEqual(config["vitest"], {"configFile": "vitest.mutation.config.ts", "related": False})
        self.assertIsNone(config["thresholds"]["break"])  # type: ignore[index]
        vitest = vitest_mutation_config(target)
        self.assertIn("import base from './vite.config'", vitest)
        self.assertIn("projects: undefined", vitest)
        tests = [path.removeprefix("frontend-app/") for path in target.tests]
        self.assertIn(f"include: {json.dumps(tests)} ", vitest)

    def test_the_sync_target_runs_every_test_file_of_its_module(self):
        found = {path.relative_to(ROOT).as_posix() for path in (ROOT / "frontend-app/src/sync").glob("reconcile*.test.ts")}
        self.assertEqual(set(TARGETS["ts-sync-reconcile"].tests), found)

    def test_report_statuses_fold_into_the_mutmut_counts(self):
        report = {"files": {
            "src/a.ts": {"mutants": [
                _mutant("Killed", 1), _mutant("Killed", 2), _mutant("Survived", 10),
                _mutant("Survived", 9), _mutant("NoCoverage", 3), _mutant("Timeout", 4),
                _mutant("CompileError", 5), _mutant("RuntimeError", 6), _mutant("Ignored", 7),
            ]},
        }}
        stats, names = stryker_stats(report)
        self.assertEqual(stats, _stats(total=9, killed=2, survived=2, timeout=1, no_tests=1, skipped=3))
        self.assertEqual(names, ["frontend-app/src/a.ts:9", "frontend-app/src/a.ts:10"])
        self.assertEqual(by_function(names + ["frontend-app/src/a.ts:9"]), [
            ("frontend-app/src/a.ts:9", 2), ("frontend-app/src/a.ts:10", 1),
        ])

    def test_an_unknown_status_or_schema_or_no_kill_is_incomplete(self):
        for label, report in (
            ("schema", {"mutants": []}),
            ("status", {"files": {"a.ts": {"mutants": [_mutant("Killed", 1), _mutant("Pending", 2)]}}}),
            ("no kill", {"files": {"a.ts": {"mutants": [_mutant("Survived", 1)]}}}),
        ):
            with self.subTest(label), self.assertRaises(ValueError):
                stryker_stats(report)

    def test_show_refuses_a_stryker_target(self):
        with redirect_stderr(io.StringIO()) as err:
            self.assertEqual(main(["show", "ts-workspace", "x", "--workspace", "/nonexistent"]), 1)
        self.assertIn("no show", err.getvalue())


def _git_repo(folder: Path, text: str) -> Path:
    for argv in (["git", "init", "-q"], ["git", "config", "user.email", "t@example.invalid"],
                 ["git", "config", "user.name", "t"]):
        subprocess.run(argv, cwd=folder, check=True)  # nosec B603 - fixture git, shell=False
    (folder / "m.py").write_text(text, encoding="utf-8")
    subprocess.run(["git", "add", "m.py"], cwd=folder, check=True)  # nosec B603,B607 - fixture git
    subprocess.run(["git", "commit", "-qm", "m"], cwd=folder, check=True)  # nosec B603,B607 - fixture git
    return folder / "m.py"


_DEFECT = Defect("x-check", "m.py", "if ok:\n", "if False:\n", "tests.pg.test_x")
_SOURCE = "def f(ok):\n    if ok:\n        return 1\n    return 0\n"


class PlantedDefectTests(unittest.TestCase):
    def test_every_defect_applies_once_compiles_and_names_a_test_module(self):
        tracked = set(subprocess.run(  # nosec B603,B607 - fixed git argv
            ["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=True,
        ).stdout.split())
        self.assertEqual(len({d.name for d in DEFECTS}), len(DEFECTS))
        for defect in DEFECTS:
            with self.subTest(defect=defect.name):
                self.assertRegex(defect.name, r"\A[a-z0-9-]{1,40}\Z")
                self.assertIn(defect.path, tracked)
                self.assertTrue(defect.path.endswith(".py"))
                source = (ROOT / defect.path).read_text(encoding="utf-8")
                self.assertEqual(apply_defect(source, defect)[1], None)
                self.assertRegex(defect.test, r"\Atests\.(pg\.)?test_\w+\Z")
                self.assertTrue((ROOT / (defect.test.replace(".", "/") + ".py")).is_file())

    def test_the_weekly_set_is_the_high_risk_subset(self):
        weekly = planted_defects("high-risk")
        self.assertTrue(weekly)
        self.assertTrue(all(d.high_risk for d in weekly))
        self.assertLess(len(weekly), len(planted_defects("all")))
        self.assertEqual(planted_defects("all"), list(DEFECTS))
        with self.assertRaises(ValueError):
            planted_defects("some")

    def test_known_equivalent_defects_record_their_reason(self):
        reasons = {d.name: d.equivalent for d in DEFECTS if d.equivalent}
        self.assertEqual(sorted(reasons), [
            "auth-session-other-library", "auth-worker-not-running", "backup-any-library-rows",
            "iso-folder-exists-foreign",
            "iso-folder-row-foreign", "iso-set-opened-foreign",
            "iso-tag-share-foreign", "iso-work-opened-lock-foreign",
        ])
        for reason in reasons.values():
            self.assertRegex(reason, "Library-scoped query|row-level security|constraint")

    def test_a_defect_that_does_not_apply_or_compile_is_invalid(self):
        self.assertEqual(apply_defect(_SOURCE, _DEFECT),
                         (_SOURCE.replace("if ok:", "if False:"), None))
        self.assertEqual(apply_defect("x = 1\n", _DEFECT), (None, "invalid_not_applied"))
        self.assertEqual(apply_defect(_SOURCE + "if ok:\n    pass\n", _DEFECT), (None, "invalid_not_applied"))
        same = Defect("x-same", "m.py", "if ok:\n", "if ok:\n", "tests.pg.test_x")
        self.assertEqual(apply_defect(_SOURCE, same), (None, "invalid_not_applied"))
        broken = Defect("x-broken", "m.py", "if ok:\n", "if ok\n", "tests.pg.test_x")
        self.assertEqual(apply_defect(_SOURCE, broken), (None, "invalid_syntax"))

    def test_unittest_output_classifies_the_run(self):
        ran = "\n----------------------------------------------------------------------\nRan 4 tests in 1.2s\n\n"
        for label, code, output, outcome in (
            ("ok", 0, ran + "OK\n", "passed"),
            ("ok with skips", 0, ran + "OK (skipped=2)\n", "passed"),
            ("all skipped", 0, ran + "OK (skipped=4)\n", "infrastructure"),
            ("failure", 1, ran + "FAILED (failures=1)\n", "failure"),
            ("failure and skips", 1, ran + "FAILED (failures=1, skipped=1)\n", "failure"),
            ("unexpected success", 1, ran + "FAILED (unexpected successes=1)\n", "failure"),
            ("error", 1, ran + "FAILED (errors=1)\n", "error"),
            ("no summary", 1, "Traceback (most recent call last):\n", "infrastructure"),
            ("killed", -9, ran + "OK\n", "infrastructure"),
        ):
            with self.subTest(label):
                self.assertEqual(unittest_outcome(code, output), outcome)

    def test_a_defect_runs_mutated_and_the_file_is_restored(self):
        seen: list[str] = []

        def module(name, timeout, cache, tree):
            seen.append((tree / "m.py").read_text(encoding="utf-8"))
            return "failure", 1.0, ""

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = _git_repo(root, _SOURCE)
            mtime = path.stat().st_mtime_ns
            clean = mutation_testing._git_status(root)
            with mock.patch.object(mutation_testing, "_run_module", module):
                self.assertEqual(mutation_testing._run_defect(_DEFECT, 60, root, clean, root),
                                 ("killed_assertion", 1.0))
            self.assertEqual(seen, [_SOURCE.replace("if ok:", "if False:")])
            self.assertEqual(path.read_text(encoding="utf-8"), _SOURCE)
            self.assertEqual(path.stat().st_mtime_ns, mtime)
            self.assertEqual(mutation_testing._git_status(root), "")

    def test_a_run_that_changes_the_checkout_stops_after_restoring_the_file(self):
        def module(name, timeout, cache, tree):
            (tree / "stray.txt").write_text("x", encoding="utf-8")
            return "passed", 1.0, ""

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = _git_repo(root, _SOURCE)
            with mock.patch.object(mutation_testing, "_run_module", module), \
                    self.assertRaisesRegex(RuntimeError, "checkout changed"):
                mutation_testing._run_defect(_DEFECT, 60, root, "", root)
            self.assertEqual(path.read_text(encoding="utf-8"), _SOURCE)

    def _run_planted(self, defects, modules, workers=1, during=None):
        """run_planted over ``defects`` in a scratch repo; ``modules`` maps (module, mutated) to an outcome."""
        def module(name, timeout, scratch, tree):
            self.assertNotEqual(tree, root)
            self.assertEqual((root / "m.py").read_text(encoding="utf-8"), _SOURCE, "the checkout is never mutated")
            mutated = (tree / "m.py").read_text(encoding="utf-8") != _SOURCE
            if during is not None:
                during(name, mutated, tree, scratch)
            return modules[(name, mutated)], 2.0, ""

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            _git_repo(root, _SOURCE)
            output = root / "github_output"
            env = {"PRKS_TEST_DATABASE_URL": "postgresql://unused", "GITHUB_OUTPUT": str(output)}
            with mock.patch.object(mutation_testing, "ROOT", root), \
                    mock.patch.object(mutation_testing, "DEFECTS", tuple(defects)), \
                    mock.patch.object(mutation_testing, "_run_module", module), \
                    mock.patch.dict(os.environ, env), mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}), \
                    redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()) as err:
                code = mutation_testing.run_planted("all", write_json=True, workers=workers)
            key, _, value = output.read_text(encoding="utf-8").rstrip("\n").partition("=")
            self.assertEqual(key, f"result-{PLANTED}")
            return code, json.loads(value), err.getvalue()

    def test_killed_and_survived_are_results_and_pass_the_run(self):
        survivor = Defect("x-other", "m.py", "return 0\n", "return 1\n", "tests.pg.test_y")
        code, result, _ = self._run_planted([_DEFECT, survivor], {
            ("tests.pg.test_x", False): "passed", ("tests.pg.test_x", True): "error",
            ("tests.pg.test_y", False): "passed", ("tests.pg.test_y", True): "passed",
        })
        self.assertEqual(code, 0)
        self.assertEqual(result["stats"]["killed_error"], 1)
        self.assertEqual(result["stats"]["survived"], 1)
        self.assertEqual(result["survivors_by_function"], [["x-other", 1]])

    def test_parallel_defects_each_change_only_their_own_tree(self):
        other = Defect("x-other", "m.py", "return 0\n", "return 1\n", "tests.pg.test_x")
        both_running = threading.Barrier(2, timeout=30)
        seen = []

        def during(name, mutated, tree, scratch):
            if mutated:
                both_running.wait()
                seen.append((tree, scratch, (tree / "m.py").read_text(encoding="utf-8")))
                both_running.wait()

        code, result, _ = self._run_planted([_DEFECT, other], {
            ("tests.pg.test_x", False): "passed", ("tests.pg.test_x", True): "failure",
        }, workers=2, during=during)
        self.assertEqual(code, 0)
        self.assertEqual(result["stats"]["killed_assertion"], 2)
        self.assertEqual(len({tree for tree, _, _ in seen}), 2)
        self.assertEqual(len({scratch for _, scratch, _ in seen}), 2)
        self.assertEqual(sorted(text for _, _, text in seen), sorted([
            _SOURCE.replace("if ok:", "if False:"), _SOURCE.replace("return 0", "return 1")]))

    def test_the_workspace_commit_starts_no_background_maintenance(self):
        with tempfile.TemporaryDirectory() as folder:
            root, workspace, trace = (Path(folder) / name for name in ("root", "workspace", "trace"))
            root.mkdir()
            workspace.mkdir()
            _git_repo(root, _SOURCE)
            with mock.patch.dict(os.environ, {"GIT_TRACE": str(trace)}):
                mutation_testing.prepare_planted_workspace(root, workspace)
            traced = trace.read_text(encoding="utf-8")
        self.assertIn("commit", traced)
        self.assertNotIn("maintenance", traced)

    def test_a_stale_defect_or_a_failing_baseline_fails_the_run(self):
        stale = Defect("x-stale", "m.py", "no such text", "", "tests.pg.test_x")
        unbased = Defect("x-unbased", "m.py", "return 0\n", "return 1\n", "tests.pg.test_y")
        code, result, err = self._run_planted([_DEFECT, stale, unbased], {
            ("tests.pg.test_x", False): "passed", ("tests.pg.test_x", True): "failure",
            ("tests.pg.test_y", False): "failure",
        })
        self.assertEqual(code, 1)
        stats = result["stats"]
        self.assertEqual((stats["killed_assertion"], stats["invalid_not_applied"], stats["baseline_failed"]),
                         (1, 1, 1))
        self.assertIn("x-stale, x-unbased", err)

    def test_infrastructure_and_timeouts_fail_the_run(self):
        slow = Defect("x-slow", "m.py", "return 0\n", "return 1\n", "tests.pg.test_x")
        code, result, _ = self._run_planted([_DEFECT, slow], {
            ("tests.pg.test_x", False): "passed", ("tests.pg.test_x", True): "infrastructure",
        })
        self.assertEqual(code, 1)
        self.assertEqual(result["stats"]["infrastructure"], 2)

    def test_an_interrupt_while_tasks_are_submitted_stops_the_running_group(self):
        groups = []

        def slow(tree: Path, _scratch: Path) -> None:
            mutation_testing._in_own_group([sys.executable, "-c", "import time; time.sleep(60)"],
                                           tree, dict(os.environ), None)

        class Interrupted(list):
            def __iter__(self):
                yield slow
                deadline = time.monotonic() + 30
                while not mutation_testing._groups and time.monotonic() < deadline:
                    time.sleep(0.01)
                groups.extend(mutation_testing._groups)
                raise SystemExit(143)

        self.addCleanup(mutation_testing._stopping.clear)
        with tempfile.TemporaryDirectory() as folder:
            slots = [(Path(folder), Path(folder))] * 2
            started = time.monotonic()
            with self.assertRaises(SystemExit):
                mutation_testing._in_parallel(Interrupted([slow]), slots)
            self.assertLess(time.monotonic() - started, 30)
        self.assertEqual(len(groups), 1)
        self.assertEqual(mutation_testing._groups, set())
        with self.assertRaises(ProcessLookupError):
            os.killpg(groups[0], 0)

    def test_sigterm_stops_the_test_group_and_never_leaves_a_defect_in_the_checkout(self):
        # A real runner process on a scratch repository; its one test module sleeps once mutated.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "repo"
            root.mkdir()
            path = _git_repo(root, _SOURCE)
            marker = Path(folder) / "child.pid"
            (root / "test_slow.py").write_text(
                "import os, pathlib, time, unittest\n\n\n"
                "class Slow(unittest.TestCase):\n"
                "    def test_slow(self):\n"
                "        if 'if False:' in pathlib.Path('m.py').read_text():\n"
                f"            pathlib.Path({str(marker)!r}).write_text(str(os.getpid()))\n"
                "            time.sleep(120)\n", encoding="utf-8")
            driver = (
                "import sys\n"
                f"sys.path.insert(0, {str(ROOT)!r})\n"
                "from pathlib import Path\n"
                "from scripts.ci import mutation_testing as m\n"
                "from scripts.ci.planted_defects import Defect\n"
                f"m.ROOT = Path({str(root)!r})\n"
                "m.DEFECTS = (Defect('x-slow', 'm.py', 'if ok:\\n', 'if False:\\n', 'test_slow'),)\n"
                "sys.exit(m.run_planted('all', workers=2))\n"
            )
            env = {**os.environ, "PRKS_TEST_DATABASE_URL": "postgresql://unused", "TMPDIR": folder}
            env.pop("GITHUB_OUTPUT", None)
            env.pop("GITHUB_STEP_SUMMARY", None)
            with subprocess.Popen([sys.executable, "-c", driver], env=env, cwd=folder,  # nosec B603
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as runner:
                deadline = time.monotonic() + 60
                while not marker.exists():
                    self.assertIsNone(runner.poll(), "the runner ended before the defect ran")
                    self.assertLess(time.monotonic(), deadline, "the mutated test never started")
                    time.sleep(0.05)
                time.sleep(0.2)
                child = int(marker.read_text(encoding="utf-8"))
                self.assertEqual(path.read_text(encoding="utf-8"), _SOURCE, "the checkout is never mutated")
                runner.send_signal(signal.SIGTERM)
                self.assertEqual(runner.wait(timeout=30), 128 + signal.SIGTERM)
            with self.assertRaises(ProcessLookupError):
                os.kill(child, 0)
            self.assertEqual(path.read_text(encoding="utf-8"), _SOURCE)
            self.assertEqual(mutation_testing._git_status(root), "?? test_slow.py\n")
            self.assertEqual([p.name for p in Path(folder).iterdir() if p.name.startswith("prks-planted-")], [])

    def test_a_run_without_a_database_server_is_refused(self):
        with mock.patch.dict(os.environ, {"PRKS_TEST_DATABASE_URL": ""}), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(main(["run", PLANTED]), 1)
        self.assertIn("PRKS_TEST_DATABASE_URL", err.getvalue())

    def test_set_and_keep_are_refused_where_they_do_not_apply(self):
        with redirect_stderr(io.StringIO()) as err:
            self.assertEqual(main(["run", "text-identity", "--set", "all"]), 1)
            self.assertEqual(main(["run", PLANTED, "--keep", "/nonexistent"]), 1)
        self.assertIn("pg-planted only", err.getvalue())
        self.assertIn("no workspace", err.getvalue())

    def test_the_report_reads_the_planted_result(self):
        outcomes = {d.name: "killed_assertion" for d in DEFECTS}
        outcomes["life-unknown-namespace-deleted"] = "survived"
        outcomes["iso-set-opened-foreign"] = "survived"
        result = parse_result(planted_result_json("all", outcomes, 420.0))
        self.assertEqual(result.key, "pg-planted-all")
        self.assertEqual(result.open_survivors, 1)
        self.assertEqual(result.seconds, 420)
        self.assertEqual(set(result.stats), {*OUTCOMES, "total", "killed"})
        body = mutation_comment(result, "https://run", 0)
        self.assertTrue(body.startswith("<!-- mutation-report:pg-planted-all survived=1 -->\n"))
        self.assertIn("in 7.0 min", body)
        self.assertIn("**1 survived** (last report: 0), 1 equivalent", body)
        self.assertIn("| `life-unknown-namespace-deleted` |", body)
        self.assertIn("| `iso-set-opened-foreign` | equivalent: the global primary key", body)

    def test_the_workflow_runs_the_planted_leg_against_a_postgresql_service(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("scripts/ci/planted_defects.py", text)
        self.assertIn("      - name: Set up PostgreSQL\n        if: matrix.target == 'pg-planted'\n        uses: ./.github/actions/postgres\n", text)
        self.assertIn("PLANTED_SET: ${{ github.event_name == 'workflow_dispatch' && 'all' || 'high-risk' }}", text)
        self.assertIn('mutation_testing.py run pg-planted --set "$PLANTED_SET" --json', text)



def _git(folder: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=folder, check=True, capture_output=True)  # nosec B603,B607 - fixture git


def _pull_request_merge(folder: Path, changed: dict[str, str]) -> None:
    """A base commit, a pull request commit and GitHub's merge commit at HEAD."""
    _git_repo(folder, "x = 1\n")
    _git(folder, "checkout", "-qb", "pr")
    for path, text in changed.items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_text(text, encoding="utf-8")
    _git(folder, "add", "-A")
    _git(folder, "commit", "-qm", "pr")
    _git(folder, "checkout", "-q", "-")
    (folder / "base.txt").write_text("newer base\n", encoding="utf-8")
    _git(folder, "add", "base.txt")
    _git(folder, "commit", "-qm", "base moved")
    _git(folder, "merge", "-q", "--no-ff", "-m", "merge", "pr")


class PullRequestScopeTests(unittest.TestCase):
    def test_manifest_changes_run_only_for_dependabot(self):
        for manifest in sorted(DEPENDENCY_MANIFESTS):
            with self.subTest(manifest=manifest):
                self.assertFalse(pull_request_needs_run("someone", [manifest, "backend/x.py"]))
                self.assertTrue(pull_request_needs_run(DEPENDABOT, [manifest]))

    def test_a_setup_change_runs_for_anyone(self):
        for path in sorted(pattern.replace("**", "start.sh") for pattern in SETUP_PATHS):
            with self.subTest(path=path):
                self.assertTrue(pull_request_needs_run("someone", ["requirements.txt", path]))

    def test_unknown_changes_run(self):
        self.assertTrue(pull_request_needs_run("someone", None))

    def test_changes_are_the_merge_commit_against_its_base_parent(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            _pull_request_merge(root, {"requirements.txt": "x==1\n", "frontend-app/package.json": "{}\n"})
            # The base's newer commit is not part of the pull request.
            self.assertEqual(sorted(pull_request_changes(root) or []),
                             ["frontend-app/package.json", "requirements.txt"])
            out = io.StringIO()
            with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": ""}), redirect_stdout(out):
                self.assertEqual(pr_scope("someone", root), 0)
            self.assertTrue(out.getvalue().endswith("run=false\n"))

    def test_a_head_that_is_not_a_merge_has_unknown_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            _git_repo(root, "x = 1\n")
            self.assertIsNone(pull_request_changes(root))
            output = root / "out"
            with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}), redirect_stdout(io.StringIO()):
                self.assertEqual(pr_scope("someone", root), 0)
            self.assertEqual(output.read_text(encoding="utf-8"), "run=true\n")

    def test_a_stalled_git_has_unknown_changes(self):
        for stalled in range(2):
            with self.subTest(call=stalled), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                _pull_request_merge(root, {"requirements.txt": "x==1\n"})
                def run(argv, *, _calls=[], _stalled=stalled, _real=subprocess.run, **kwargs):  # noqa: B006
                    _calls.append(argv)
                    self.assertEqual(kwargs["timeout"], GIT_SECONDS)
                    if len(_calls) - 1 == _stalled:
                        raise subprocess.TimeoutExpired(argv, kwargs["timeout"])
                    return _real(argv, **kwargs)

                output = root / "out"
                with mock.patch("scripts.ci.mutation_testing.subprocess.run", run), \
                        mock.patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}), \
                        redirect_stdout(io.StringIO()):
                    self.assertEqual(pr_scope("someone", root), 0)
                self.assertEqual(output.read_text(encoding="utf-8"), "run=true\n")

    def test_a_path_that_is_not_utf8_is_read(self):
        raw = b"notes-\xff.txt"
        name = raw.decode("utf-8", "surrogateescape")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            _pull_request_merge(root, {"requirements.txt": "x==1\n"})
            # Only the index holds the path: some filesystems refuse a name that is not UTF-8.
            blob = subprocess.run(["git", "hash-object", "-w", "--stdin"], cwd=root, input=b"x\n",  # nosec B603,B607 - fixture git
                                  check=True, capture_output=True).stdout.strip()
            subprocess.run(["git", "update-index", "-z", "--index-info"], cwd=root,  # nosec B603,B607 - fixture git
                           input=b"100644 blob " + blob + b"\t" + raw + b"\0", check=True, capture_output=True)
            _git(root, "commit", "-q", "--amend", "--no-edit")
            self.assertEqual(sorted(pull_request_changes(root) or []), sorted([name, "requirements.txt"]))

    def test_the_workflow_paths_are_the_setup_and_the_manifests(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        block = text.split("  pull_request:\n    paths:\n", 1)[1].split("\n\n", 1)[0]
        paths = set(re.findall(r'^      - "([^"]+)"$', block, re.MULTILINE))
        self.assertEqual(paths, SETUP_PATHS | DEPENDENCY_MANIFESTS)
        self.assertFalse(SETUP_PATHS & DEPENDENCY_MANIFESTS)
        self.assertIn("python3 scripts/ci/mutation_testing.py pr-scope --author \"$AUTHOR\"", text)
        self.assertIn("AUTHOR: ${{ github.event.pull_request.user.login }}", text)
        self.assertIn("fetch-depth: 2", text)
        self.assertIn("needs.scope.outputs.run == 'true'", text)
        self.assertIn("needs.mutation.result != 'skipped'", text)


if __name__ == "__main__":
    unittest.main()
