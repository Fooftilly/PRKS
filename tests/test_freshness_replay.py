"""Replay summary of the two freshness classifiers (#1761)."""

from __future__ import annotations

import os
import unittest
from unittest import mock

from scripts.ci import freshness_replay as replay
from scripts.ci import integration_freshness as fresh
from tests.test_integration_freshness import FakeClient, GitRepoCase


class SummaryTests(unittest.TestCase):
    def test_median_of_even_and_odd_samples(self):
        self.assertEqual(replay._median([1.0, 6.0]), 3.5)
        self.assertEqual(replay._median([1.0, 2.0, 9.0]), 2.0)
        self.assertEqual(replay._median([]), 0.0)

    def test_legacy_messages_group_by_rule(self):
        cases = {
            "Update branch: master changed shared frontend-app/package.json": "shared path",
            "Update branch: this pull request changed shared run_tests.py": "shared path",
            "Update branch: master also changed module backend/api": "module",
            "Update branch: master's tests/test_a.py imports backend/x.py": "import by master",
            "Update branch: tests/test_b.py imports backend/y.py, changed on master": "import by pull request",
            "Update branch: too many changed code files to compare imports": "too many files",
            "Cannot diff master 0123456789ab..ba9876543210; update branch": "git or API error",
        }
        for description, kind in cases.items():
            with self.subTest(description=description):
                self.assertEqual(replay.legacy_kind(description), kind)

    def test_an_omitted_upper_date_has_no_limit(self):
        client = _Pages([{"merged_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z"}])
        found = replay.merged_pulls(client, "2026-11-10", "9999-12-31")  # type: ignore[arg-type]
        self.assertEqual(len(found), 1)

    def test_the_command_line_default_has_no_upper_date(self):
        seen: list[str] = []

        def stop(client: object, since: str, until: str) -> list[dict[str, str]]:
            seen.append(until)
            raise SystemExit(0)

        env = {"GITHUB_TOKEN": "t", "GITHUB_REPOSITORY": "o/r"}
        with mock.patch.dict(os.environ, env), mock.patch.object(replay, "merged_pulls", stop), \
                self.assertRaises(SystemExit):
            replay.main(["--since", "2026-11-10", "--out", os.devnull])
        self.assertEqual(seen, ["9999-12-31"])


class _Pages:
    def __init__(self, pulls: list[dict[str, str]]) -> None:
        self.pulls = pulls

    def request(self, method: str, path: str, body: object = None) -> list[dict[str, str]]:
        return self.pulls if path.endswith("page=1") else []



class RecordedBaseTests(GitRepoCase):
    def test_a_newer_tested_master_in_an_older_status_is_recovered(self):
        head = "f" * 40
        client = FakeClient([self.t1], {}, {})
        for base in (self.t1, self.t0):
            client.statuses.append(("statuses/" + head, {"context": fresh.CONTEXT, "state": "failure",
                                                         "description": "x" + fresh._stamp(base, self.t1, self.t1)}))
        self.assertEqual(replay.recorded_base(client, self.repo, head, self.t1), self.t1)
        client.statuses.reverse()
        self.assertEqual(replay.recorded_base(client, self.repo, head, self.t1), self.t1)
        del client.statuses[1:]
        self.assertEqual(replay.recorded_base(client, self.repo, head, self.t1), self.t0)
        client.statuses.append(("statuses/" + head, {"context": fresh.CONTEXT, "state": "error",
                                                     "description": "Freshness check failed: status history not read"}))
        self.assertIsNone(replay.recorded_base(client, self.repo, head, self.t1))

    def test_commits_that_cannot_be_fetched_stop_the_replay(self):
        point = {"pr": 7, "head": self.t1, "base": self.t0, "tip": self.t1}
        self.assertEqual(replay.prepare(self.repo, [point]), [])
        self.assertEqual(replay.prepare(self.repo, [{**point, "tip": "e" * 40}]), ["e" * 40])


if __name__ == "__main__":
    unittest.main()
