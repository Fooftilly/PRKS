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
         sha: str = SHA, attempt: int = 1) -> dict[str, Any]:
    return {"id": run_id, "head_sha": sha, "status": status, "conclusion": conclusion, "run_attempt": attempt}


class Clock:
    def __init__(self) -> None:
        self.now = 0.0
        self.slept: list[float] = []

    def time(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds


class Fake:
    def __init__(self, *pages: list[dict[str, Any]], gone: frozenset[int] = frozenset(),
                 clock: Clock | None = None, request_seconds: float = 0.0) -> None:
        self.pages = list(pages)
        self.gone = gone
        self.paths: list[str] = []
        self.artifact_reads: list[int] = []
        self.clock = clock or Clock()
        self.request_seconds = request_seconds

    def find(self, sha: str = SHA, **kwargs: Any) -> int:
        return source.find(self, sha, sleep=self.clock.sleep, clock=self.clock.time, **kwargs)

    def request(self, method: str, path: str, body: Any = None) -> Any:
        self.clock.now += self.request_seconds
        if path.startswith("actions/runs/"):
            run_id = int(path.split("/")[2])
            self.artifact_reads.append(run_id)
            return {"artifacts": [{"name": name, "expired": run_id in self.gone} for name in source.ARTIFACTS]}
        self.paths.append(path)
        return {"workflow_runs": self.pages.pop(0) if len(self.pages) > 1 else self.pages[0]}


class FindTests(unittest.TestCase):
    def test_the_newest_passed_run_of_this_commit_is_used(self):
        fake = Fake([_run(3, conclusion="failure"), _run(2), _run(1)])
        self.assertEqual(fake.find(), 2)
        self.assertIn(f"head_sha={SHA}", fake.paths[0])
        self.assertIn("test-gate.yml/runs?branch=master&event=workflow_dispatch", fake.paths[0])

    def test_a_run_of_another_commit_is_never_used(self):
        fake = Fake([_run(2, sha="b" * 40)])
        with self.assertRaisesRegex(source.NoCoverage, "no passed test-gate.yml run"):
            fake.find(wait_seconds=60)

    def test_a_run_in_progress_is_awaited(self):
        fake = Fake([_run(2, status="in_progress", conclusion=None)], [_run(2)])
        self.assertEqual(fake.find(), 2)
        self.assertEqual(fake.clock.slept, [source.POLL_SECONDS])

    def test_without_a_passed_run_the_wait_ends_and_names_what_it_saw(self):
        fake = Fake([_run(2, conclusion="failure")])
        with self.assertRaisesRegex(source.NoCoverage, "2 completed/failure"):
            fake.find(wait_seconds=150)
        self.assertEqual(len(fake.paths), 4)

    def test_slow_reads_count_toward_the_wait(self):
        fake = Fake([_run(2, status="in_progress", conclusion=None)], request_seconds=15)
        with self.assertRaises(source.NoCoverage):
            fake.find(wait_seconds=120)
        self.assertEqual(len(fake.paths), 3)
        self.assertEqual(fake.clock.slept, [60, 30])
        self.assertEqual(fake.clock.now, 135)

    def test_a_passed_run_whose_coverage_expired_waits_for_the_run_that_replaces_it(self):
        fake = Fake([_run(3), _run(2)], gone=frozenset({3}))
        self.assertEqual(fake.find(), 2)
        fake = Fake([_run(2)], [_run(4, status="queued", conclusion=None), _run(2)], [_run(4), _run(2)],
                    gone=frozenset({2}))
        self.assertEqual(fake.find(), 4)
        fake = Fake([_run(2)], gone=frozenset({2}))
        with self.assertRaisesRegex(source.NoCoverage, "coverage of test-gate.yml run 2 .* is gone"):
            fake.find()
        self.assertEqual(sum(fake.clock.slept), source.EXPIRED_WAIT_SECONDS)

    def test_a_passed_run_without_coverage_is_read_once(self):
        fake = Fake([_run(2)], [_run(2)], [_run(4), _run(2)], gone=frozenset({2}))
        self.assertEqual(fake.find(), 4)
        self.assertEqual(fake.artifact_reads, [2, 4])

    def test_a_rerun_that_uploads_the_coverage_is_read_again(self):
        class Rerun(Fake):
            def request(self, method: str, path: str, body: Any = None) -> Any:
                if not path.startswith("actions/runs/") and self.paths:
                    self.gone = frozenset()
                return super().request(method, path, body)

        fake = Rerun([_run(2)], [_run(2, attempt=2)], gone=frozenset({2}))
        self.assertEqual(fake.find(), 2)
        self.assertEqual(fake.artifact_reads, [2, 2])

    def test_a_run_without_an_attempt_number_is_never_cached(self):
        run = _run(2)
        del run["run_attempt"]
        fake = Fake([run], [run], [_run(4), run], gone=frozenset({2}))
        self.assertEqual(fake.find(), 4)
        self.assertEqual(fake.artifact_reads, [2, 2, 4])

    def test_a_malformed_commit_is_refused(self):
        with self.assertRaises(source.NoCoverage):
            Fake([]).find("master")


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
