"""SonarCloud imports the coverage of a passed Test Gate master run of exactly its commit."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any

from scripts.ci import sonar_coverage_hook as hook
from scripts.ci import sonar_coverage_source as source

SHA = "a" * 40


def _run(run_id: int, status: str = "completed", conclusion: str | None = "success",
         sha: str = SHA) -> dict[str, Any]:
    return {"id": run_id, "head_sha": sha, "status": status, "conclusion": conclusion}


class Fake:
    def __init__(self, *pages: list[dict[str, Any]], gone: frozenset[int] = frozenset()) -> None:
        self.pages = list(pages)
        self.gone = gone
        self.paths: list[str] = []

    def request(self, method: str, path: str, body: Any = None) -> Any:
        if path.startswith("actions/runs/"):
            run_id = int(path.split("/")[2])
            return {"artifacts": [{"name": name, "expired": run_id in self.gone} for name in source.ARTIFACTS]}
        self.paths.append(path)
        return {"workflow_runs": self.pages.pop(0) if len(self.pages) > 1 else self.pages[0]}


class FindTests(unittest.TestCase):
    def test_the_newest_passed_run_of_this_commit_is_used(self):
        fake = Fake([_run(3, conclusion="failure"), _run(2), _run(1)])
        self.assertEqual(source.find(fake, SHA, sleep=lambda _: None), 2)
        self.assertIn(f"head_sha={SHA}", fake.paths[0])
        self.assertIn("test-gate.yml/runs?branch=master&event=workflow_dispatch", fake.paths[0])

    def test_a_run_of_another_commit_is_never_used(self):
        fake = Fake([_run(2, sha="b" * 40)])
        with self.assertRaisesRegex(source.NoCoverage, "no passed test-gate.yml run"):
            source.find(fake, SHA, sleep=lambda _: None, wait_seconds=60)

    def test_a_run_in_progress_is_awaited(self):
        fake = Fake([_run(2, status="in_progress", conclusion=None)], [_run(2)])
        slept: list[float] = []
        self.assertEqual(source.find(fake, SHA, sleep=slept.append), 2)
        self.assertEqual(slept, [source.POLL_SECONDS])

    def test_without_a_passed_run_the_wait_ends_and_names_what_it_saw(self):
        fake = Fake([_run(2, conclusion="failure")])
        with self.assertRaisesRegex(source.NoCoverage, "2 completed/failure"):
            source.find(fake, SHA, sleep=lambda _: None, wait_seconds=90)
        self.assertEqual(len(fake.paths), 4)

    def test_a_passed_run_whose_coverage_expired_waits_for_the_run_that_replaces_it(self):
        fake = Fake([_run(3), _run(2)], gone=frozenset({3}))
        self.assertEqual(source.find(fake, SHA, sleep=lambda _: None), 2)
        fake = Fake([_run(2)], [_run(4, status="queued", conclusion=None), _run(2)], [_run(4), _run(2)],
                    gone=frozenset({2}))
        self.assertEqual(source.find(fake, SHA, sleep=lambda _: None), 4)
        fake = Fake([_run(2)], gone=frozenset({2}))
        slept: list[float] = []
        with self.assertRaisesRegex(source.NoCoverage, "coverage of test-gate.yml run 2 .* is gone"):
            source.find(fake, SHA, sleep=slept.append)
        self.assertEqual(sum(slept), source.EXPIRED_WAIT_SECONDS)

    def test_a_malformed_commit_is_refused(self):
        with self.assertRaises(source.NoCoverage):
            source.find(Fake([]), "master")


class HookTests(unittest.TestCase):
    def test_the_later_steps_get_the_settings_and_an_existing_data_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_file, data = Path(tmp) / "env", Path(tmp) / "prks-coverage"
            hook.export_settings(env_file, data)
            self.assertTrue(data.is_dir())
            self.assertEqual(env_file.read_text(encoding="utf-8").splitlines(), [
                f"COVERAGE_PROCESS_START={hook.CONFIG}", f"PRKS_COVERAGE_DIR={data}",
            ])
            self.assertTrue(hook.CONFIG.is_file())


if __name__ == "__main__":
    unittest.main()
