"""CodeQL scope: a language is skipped only when its extractor reads no changed file."""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

from scripts.ci.codeql_scope import decide, skipped_languages

ROOT = Path(__file__).resolve().parents[1]
CODEQL = ROOT / ".github/workflows/codeql.yml"
PYTHON, JS, ACTIONS = "python", "javascript-typescript", "actions"


def _git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout.strip()


def _repository(root: Path, files: dict[str, str]) -> str:
    _git(root, "init", "-q")
    _git(root, "config", "user.email", "test@example.invalid")
    _git(root, "config", "user.name", "Test")
    return _commit(root, files)


def _commit(root: Path, files: dict[str, str]) -> str:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "change")
    return _git(root, "rev-parse", "HEAD")


class SkippedLanguagesTests(unittest.TestCase):
    def test_each_file_type_analyses_the_languages_that_read_it(self) -> None:
        for path, skipped in {
            "backend/app.py": [JS, ACTIONS],
            "frontend/main.js": [PYTHON, ACTIONS],
            "frontend-app/src/App.vue": [PYTHON, ACTIONS],
            "frontend-app/src/api.ts": [PYTHON, ACTIONS],
            "frontend/index.html": [ACTIONS],
            "package.json": [PYTHON, ACTIONS],
            ".github/workflows/codeql.yml": [],
            ".github/actions/postgres/action.yml": [],
            "docs/guide.md": [PYTHON, JS, ACTIONS],
            # No extension: it can be a script in any language.
            "scripts/e2e": [],
            "frontend/image.unknown": [],
        }.items():
            with self.subTest(path=path):
                self.assertEqual(skipped_languages([path]), skipped)

    def test_every_changed_file_must_allow_the_skip(self) -> None:
        self.assertEqual(skipped_languages(["docs/a.md", "backend/app.py", "frontend/main.js"]), [ACTIONS])
        self.assertEqual(skipped_languages(["docs/a.md", "Dockerfile"]), [])

    def test_no_known_change_skips_nothing(self) -> None:
        self.assertEqual(skipped_languages([]), [])


class DecideTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.base = _repository(self.root, {"app.py": "value = 1\n" * 20, "main.js": "let a\n", "a.md": "a\n"})

    def test_the_whole_pull_request_counts_and_not_its_last_commit(self) -> None:
        _commit(self.root, {"app.py": "value = 2\n"})
        _commit(self.root, {"a.md": "b\n"})
        self.assertEqual(decide(self.root, self.base), [JS, ACTIONS])

    def test_a_deleted_or_renamed_source_file_analyses_its_language(self) -> None:
        _git(self.root, "mv", "app.py", "app.md")
        _commit(self.root, {})
        self.assertNotIn(PYTHON, decide(self.root, self.base))
        _git(self.root, "rm", "-q", "app.md", "main.js")
        _commit(self.root, {})
        self.assertEqual(decide(self.root, self.base), [ACTIONS])

    def test_an_unusable_base_or_an_empty_diff_skips_nothing(self) -> None:
        for base in ("", "HEAD", "0" * 40, self.base):
            with self.subTest(base=base):
                self.assertEqual(decide(self.root, base), [])


class ScopeStepTests(unittest.TestCase):
    """Run the workflow's own step against a local origin."""

    def _skip(self, classifier: str | None, change: dict[str, str]) -> str:
        workflow = yaml.safe_load(CODEQL.read_text(encoding="utf-8"))
        script = workflow["jobs"]["scope"]["steps"][1]["run"]
        with tempfile.TemporaryDirectory() as directory:
            origin, checkout, runner = (Path(directory, name) for name in ("origin", "checkout", "runner"))
            origin.mkdir()
            runner.mkdir()
            files = {"a.md": "a\n"}
            if classifier is not None:
                files["scripts/ci/codeql_scope.py"] = classifier
            base = _repository(origin, files)
            _git(Path(directory), "clone", "-q", str(origin), str(checkout))
            _git(checkout, "config", "user.email", "test@example.invalid")
            _git(checkout, "config", "user.name", "Test")
            _commit(checkout, change)
            output = runner / "output"
            subprocess.run(["bash", "-c", script], cwd=checkout, check=True, capture_output=True, text=True, env={
                **os.environ, "BASE": base, "RUNNER_TEMP": str(runner), "GITHUB_OUTPUT": str(output)})
            return output.read_text(encoding="utf-8").strip()

    def test_a_pull_request_cannot_replace_the_classifier(self) -> None:
        change = {"scripts/ci/codeql_scope.py": "print('[\"python\"]')\n"}
        self.assertEqual(self._skip("print('[\"actions\"]')\n", change), 'skip=["actions"]')
        self.assertEqual(self._skip(None, change), "skip=[]")

    def test_a_failed_classifier_skips_nothing(self) -> None:
        self.assertEqual(self._skip("raise SystemExit(1)\n", {"a.md": "b\n"}), "skip=[]")


if __name__ == "__main__":
    unittest.main()
