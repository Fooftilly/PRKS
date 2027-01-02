"""The nightly image: what a night builds, publishes and deletes, and that no release is in reach."""

from __future__ import annotations

import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from scripts.ci import master_ci
from scripts.ci.scheduled_report import ApiError
from scripts.release import nightly
from scripts.release.nightly import NightlyError, Stored
from tests.workflow_expressions import evaluate

ROOT = Path(__file__).resolve().parents[1]
HEAD = "a" * 40
OTHER = "b" * 40
TODAY = date(2027, 1, 20)


def _tag(day: str, commit: str = OTHER) -> str:
    return f"nightly-{day}-{commit[:12]}"


class Registry:
    """A package: each list names two images, each release also has an attestation."""

    def __init__(self) -> None:
        self.stored: list[Stored] = []
        self.manifests: dict[str, dict[str, Any]] = {}
        self.reads: list[str] = []

    def add(self, *tags: str, names: tuple[str, ...] = ()) -> Stored:
        entry = Stored(len(self.stored) + 1, f"sha256:{len(self.stored) + 1:064x}", tags)
        self.stored.append(entry)
        self.manifests[entry.digest] = {"manifests": [{"digest": digest} for digest in names]}
        return entry

    def add_list(self, *tags: str) -> list[Stored]:
        images = [self.add(), self.add()]
        return [self.add(*tags, names=tuple(image.digest for image in images)), *images]

    def read(self, digest: str) -> dict[str, Any]:
        self.reads.append(digest)
        return self.manifests[digest]

    def plan(self, refusal: str | None = None) -> nightly.Plan:
        return nightly.make_plan(HEAD, TODAY, self.stored, refusal, self.read)


class PlanTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = Registry()

    def test_a_new_commit_gets_an_image_with_its_date_and_commit(self) -> None:
        self.registry.add_list(_tag("20270119"), "nightly")
        plan = self.registry.plan()
        self.assertEqual((plan.build, plan.publish), (True, True))
        self.assertEqual(plan.tag, _tag("20270120", HEAD))
        self.assertRegex(plan.version, rf"\A\d+\.\d+\.\d+\.dev20270120\+{HEAD[:12]}\Z")

    def test_two_nights_with_one_commit_give_one_image(self) -> None:
        self.registry.add_list(_tag("20270119", HEAD), "nightly")
        plan = self.registry.plan()
        self.assertEqual((plan.build, plan.publish), (False, False))

    def test_an_image_that_did_not_get_the_tag_nightly_gets_it_without_a_second_build(self) -> None:
        self.registry.add_list(_tag("20270118"), "nightly")
        self.registry.add_list(_tag("20270119", HEAD))
        plan = self.registry.plan()
        self.assertEqual((plan.build, plan.publish, plan.tag), (False, True, _tag("20270119", HEAD)))

    def test_an_old_image_that_gets_the_tag_nightly_now_is_not_deleted(self) -> None:
        self.registry.add_list(_tag("20260101", HEAD))
        old = self.registry.add_list(_tag("20260102"))
        self.registry.add_list(_tag("20270119", "c" * 40), "nightly")
        plan = self.registry.plan()
        self.assertEqual((plan.publish, plan.tag), (True, _tag("20260101", HEAD)))
        self.assertEqual(set(plan.delete), {entry.id for entry in old})

    def test_the_first_image_is_known(self) -> None:
        self.assertTrue(self.registry.plan().first)
        self.registry.add_list(_tag("20270119"), "nightly")
        self.assertFalse(self.registry.plan().first)

    def test_a_red_gate_publishes_nothing_and_the_last_image_stays(self) -> None:
        self.registry.add_list(_tag("20261130"))
        self.registry.add_list(_tag("20261201"), "nightly")
        self.assertNotEqual(self.registry.plan().delete, ())
        plan = self.registry.plan("test-gate.yml: failure")
        self.assertEqual((plan.build, plan.publish, plan.delete), (False, False, ()))

    def test_an_image_older_than_14_days_goes_with_the_images_that_only_it_names(self) -> None:
        old = self.registry.add_list(_tag("20270105"))
        self.registry.add_list(_tag("20270106"))
        self.registry.add_list(_tag("20270119"), "nightly")
        listed, *images = (entry.id for entry in old)
        self.assertEqual(self.registry.plan().delete, (*images, listed))
        # A run that stopped after the first image: the next one finds the rest.
        self.registry.stored = [entry for entry in self.registry.stored if entry.id != images[0]]
        self.assertEqual(self.registry.plan().delete, (images[1], listed))

    def test_the_newest_image_stays_at_any_age(self) -> None:
        self.registry.add_list(_tag("20260101"), "nightly")
        self.assertEqual(self.registry.plan().delete, ())

    def test_no_release_and_nothing_that_it_names_is_deleted(self) -> None:
        release = self.registry.add_list("1.0.0")
        attestation = self.registry.add()
        self.registry.add("sha256-" + release[0].digest.removeprefix("sha256:"), names=(attestation.digest,))
        for tags in (("1.0.1", _tag("20260101")), ("nightly-20260101",), ("1.0.0rc1",), ("latest",)):
            self.registry.add(*tags)
        # An old nightly list that names an image of the release.
        old = self.registry.add(_tag("20260101"), names=(release[1].digest, attestation.digest))
        orphan = self.registry.add()
        self.assertEqual(self.registry.plan().delete, (old.id,))
        self.assertNotIn(orphan.id, self.registry.plan().delete)

    def test_an_unreadable_manifest_deletes_nothing(self) -> None:
        self.registry.add_list(_tag("20260101"))
        kept = self.registry.add("1.0.0")
        del self.registry.manifests[kept.digest]
        with self.assertRaises(KeyError):
            self.registry.plan()

    def test_only_a_full_commit_is_accepted(self) -> None:
        with self.assertRaises(NightlyError):
            nightly.make_plan("master", TODAY, [], None, self.registry.read)


class GateTests(unittest.TestCase):
    def _failed(self, **conclusions: str | None) -> str | None:
        """``conclusions`` by workflow name without .yml; None is a run of another commit only."""
        class Client:
            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                workflow = path.split("/")[2]
                conclusion = conclusions.get(workflow.removesuffix(".yml").replace("-", "_"), "success")
                runs = [{"head_sha": OTHER, "conclusion": "success"}]
                if conclusion is not None:
                    # The newest run of a commit decides: an older one failed.
                    runs += [{"head_sha": HEAD, "conclusion": conclusion}, {"head_sha": HEAD, "conclusion": "failure"}]
                return {"workflow_runs": [dict(run, actor={"login": master_ci.DISPATCHER}) for run in runs]}

        return nightly.failed_gate(Client(), HEAD)

    def test_every_gate_must_pass_on_exactly_this_commit(self) -> None:
        self.assertIsNone(self._failed())
        self.assertIn("failure", str(self._failed(test_gate="failure")))
        self.assertIn("no run of sonarcloud.yml", str(self._failed(sonarcloud=None)))

    def test_the_commit_that_the_night_saw_pass_needs_no_list_of_runs(self) -> None:
        for passed, lists, builds in ((HEAD, [], True), (OTHER, [], False), ("", [], False), ("", None, True)):
            shown = io.StringIO()
            with self.subTest(passed=passed, lists=lists), redirect_stdout(shown), \
                    mock.patch.dict(os.environ, GITHUB_TOKEN="t", GITHUB_REPOSITORY="o/r"), \
                    mock.patch.object(nightly, "stored_versions", return_value=[]), \
                    mock.patch.object(nightly, "dispatched_runs", return_value=(
                        [{"head_sha": HEAD, "conclusion": "success"}] if lists is None else lists)):
                os.environ.pop("GITHUB_OUTPUT", None)
                self.assertEqual(nightly.main(["plan", "--sha", HEAD, "--passed", passed]), 0)
            self.assertIn(f"build={str(builds).lower()}\npublish={str(builds).lower()}\n", shown.getvalue())


class StoredVersionsTests(unittest.TestCase):
    def _transport(self, pages: list[Any]) -> mock.Mock:
        transport = mock.Mock()
        transport.call.side_effect = [page if isinstance(page, Exception) else mock.Mock(json=lambda page=page: page)
                                      for page in pages]
        return transport

    def test_every_page_is_read(self) -> None:
        entry = {"id": 1, "name": "sha256:x", "metadata": {"container": {"tags": ["nightly"]}}}
        found = nightly.stored_versions(self._transport([[entry] * nightly.PER_PAGE, [entry]]))
        self.assertEqual(len(found), nightly.PER_PAGE + 1)
        self.assertEqual(found[0], Stored(1, "sha256:x", ("nightly",)))

    def test_only_a_missing_package_counts_as_empty(self) -> None:
        self.assertEqual(nightly.stored_versions(self._transport([ApiError(404, "GET", "x")])), [])
        with self.assertRaises(ApiError):
            nightly.stored_versions(self._transport([ApiError(403, "GET", "x")]))


class VersionTests(unittest.TestCase):
    def test_the_source_carries_the_version_of_the_night(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "backend/version.py"
            path.parent.mkdir()
            path.write_text((ROOT / "backend/version.py").read_text(encoding="utf-8"), encoding="utf-8")
            version = f"1.0.0.dev20270120+{HEAD[:12]}"
            nightly.stamp(version, Path(tmp))
            found: dict[str, Any] = {}
            exec(path.read_text(encoding="utf-8"), found)  # noqa: S102 -- the file that this test wrote
            self.assertEqual(found["PRKS_VERSION"], version)
            for wrong in ("1.0.0", version + '"; x = "'):
                with self.subTest(wrong), self.assertRaises(NightlyError):
                    nightly.stamp(wrong, Path(tmp))

    def test_the_page_names_the_newest_image(self) -> None:
        registry = Registry()
        self.assertIsNone(nightly.newest(registry.stored, registry.read))
        registry.add_list(_tag("20270118"))
        entry = registry.add_list(_tag("20270119", HEAD), "nightly")[0]
        version = f"0.8.0.dev20270119+{HEAD[:12]}"
        registry.manifests[entry.digest]["annotations"] = {
            "org.opencontainers.image.version": version, "org.opencontainers.image.revision": HEAD}
        self.assertEqual(nightly.newest(registry.stored, registry.read), {
            "version": version, "commit": HEAD, "digest": entry.digest, "date": "2027-01-19"})
        registry.manifests[entry.digest]["annotations"]["org.opencontainers.image.version"] = "1.0.0"
        with self.assertRaises(NightlyError):
            nightly.newest(registry.stored, registry.read)

    def test_a_rehearsal_builds_and_never_publishes(self) -> None:
        shown = io.StringIO()
        with mock.patch.dict(os.environ), redirect_stdout(shown):
            os.environ.pop("GITHUB_OUTPUT", None)
            self.assertEqual(nightly.main(["plan", "--sha", HEAD, "--rehearse"]), 0)
        self.assertIn("build=true\npublish=false\n", shown.getvalue())


class WorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        flow = yaml.safe_load((ROOT / ".github/workflows/nightly.yml").read_text(encoding="utf-8"))
        self.permissions = flow["permissions"]
        self.jobs = flow["jobs"]

    def _publishes(self, **change: Any) -> bool:
        values: dict[str, Any] = {
            "github.event_name": "schedule", "github.ref": "refs/heads/master", "inputs.publish": True,
            "needs.plan.result": "success", "needs.image.result": "success", "needs.plan.outputs.publish": "true",
            "needs.plan.outputs.delete": "", **change}
        return bool(evaluate(self.jobs["publish"]["if"], values=values))

    def test_it_publishes_only_from_master_and_only_what_passed(self) -> None:
        self.assertTrue(self._publishes())
        self.assertTrue(self._publishes(**{"needs.image.result": "skipped"}))
        self.assertTrue(self._publishes(**{"needs.plan.outputs.publish": "false", "needs.plan.outputs.delete": "7"}))
        for change in ({"github.event_name": "pull_request"}, {"github.ref": "refs/heads/other"},
                       {"inputs.publish": False}, {"needs.plan.result": "failure"}, {"needs.image.result": "failure"},
                       {"needs.image.result": "cancelled"}, {"needs.plan.outputs.publish": "false"}):
            with self.subTest(change):
                self.assertFalse(self._publishes(**change))

    def test_it_uses_the_jobs_of_a_release_and_only_publish_writes(self) -> None:
        self.assertEqual(self.permissions, {})
        self.assertEqual(self.jobs["image"]["uses"], "./.github/workflows/image.yml")
        self.assertIs(self.jobs["image"]["with"]["release"], False)
        for name in ("plan", "image"):
            self.assertNotIn("write", self.jobs[name]["permissions"].values())
        self.assertNotIn("actions/checkout@", repr(self.jobs["publish"]))

    def test_the_night_publishes_after_every_gate(self) -> None:
        night = yaml.safe_load((ROOT / ".github/workflows/master-ci.yml").read_text(encoding="utf-8"))["jobs"]["nightly"]
        self.assertEqual(night["needs"], "run")
        self.assertNotIn("if", night)
        self.assertIs(night["with"]["publish"], True)
        self.assertEqual(evaluate(night["with"]["passed"], values={"needs.run.outputs.passed": HEAD}), HEAD)

    def _run(self, name: str, registry: dict[str, str] | None = None, **env: str) -> tuple[int, list[str]]:
        """Run a step of the publish job; ``registry`` holds the content under each tag."""
        step = next(s for s in self.jobs["publish"]["steps"] if s["name"] == name)
        with tempfile.TemporaryDirectory() as tmp:
            held = Path(tmp) / "registry"
            held.mkdir()
            for tag, content in (registry or {}).items():
                (held / tag).write_text(content, encoding="utf-8")
            for tool, script in {
                "skopeo": 'last="${@: -1}"; case "$1" in login) cat > /dev/null ;;\n'
                          'inspect) cat "$HELD/${last##*:}" ;;\n'
                          'copy) from="${@: -2:1}"; if [[ "$from" == oci-archive:* ]]; then printf %s "$BUILT_LIST"; '
                          'else cat "$HELD/${from##*:}"; fi > "$HELD/new"; mv "$HELD/new" "$HELD/${last##*:}" ;; esac',
                "gh": 'printf %s "${STATUS-}"'}.items():
                path = Path(tmp) / tool
                path.write_text(f'#!/bin/bash\necho "{tool} $*" >> "$CALLS"\n{script}\n', encoding="utf-8")
                path.chmod(0o755)
            calls = Path(tmp) / "calls"
            calls.write_text("", encoding="utf-8")
            values = dict(os.environ, PATH=f"{tmp}:{os.environ['PATH']}", CALLS=str(calls), HELD=str(held),
                          RUNNER_TEMP=tmp, IMAGE="ghcr.io/o/r", GH_TOKEN="t", GITHUB_ACTOR="a",
                          GITHUB_REPOSITORY_OWNER="o", GITHUB_REPOSITORY="o/r", GITHUB_SHA=HEAD, BUILT_LIST="the list", **env)
            done = subprocess.run(["bash", "-eo", "pipefail", "-c", step["run"]], env=values, capture_output=True,
                                  text=True, check=False)
            self.held = {path.name: path.read_text(encoding="utf-8") for path in held.iterdir()}
            return done.returncode, calls.read_text(encoding="utf-8").splitlines()

    def test_no_tag_of_a_release_is_accepted(self) -> None:
        name = "Refuse a tag that is not one of a nightly image"
        self.assertEqual(self._run(name, TAG=_tag("20270120"))[0], 0)
        for tag in ("1.0.0", "v1.0.0", "latest", "nightly", _tag("20270120") + "-1", "1.0.0\n" + _tag("20270120"), ""):
            with self.subTest(tag):
                self.assertNotEqual(self._run(name, TAG=tag)[0], 0)
        self.assertEqual(self.jobs["publish"]["steps"][0]["name"], name)

    def test_nightly_never_moves_back_to_an_older_commit(self) -> None:
        name = "Refuse to move nightly back to an older commit"
        held = {"nightly": json.dumps({"annotations": {"org.opencontainers.image.revision": OTHER}})}
        for status, allowed in (("ahead", True), ("identical", True), ("behind", False), ("diverged", False), ("", False)):
            with self.subTest(status):
                code, calls = self._run(name, held, FIRST="false", STATUS=status)
                self.assertEqual(code == 0, allowed)
                self.assertIn(f"gh api repos/o/r/compare/{OTHER}...{HEAD} --jq .status", calls)
        # A run that planned the first image still finds the one of another run.
        self.assertNotEqual(self._run(name, held, FIRST="true", STATUS="behind")[0], 0)
        self.assertEqual(self._run(name, FIRST="true")[0], 0)
        self.assertNotEqual(self._run(name, FIRST="false")[0], 0)
        self.assertNotEqual(self._run(name, {"nightly": "{}"}, FIRST="false", STATUS="ahead")[0], 0)
        steps = [step["name"] for step in self.jobs["publish"]["steps"]]
        self.assertLess(steps.index(name), steps.index("Push the tested image and move the tag nightly to it"))
        self.assertLess(steps.index(name), steps.index("Delete the old nightly images"))

    def test_nightly_moves_to_the_tested_list_only_after_the_registry_holds_it(self) -> None:
        name = "Push the tested image and move the tag nightly to it"
        tag = _tag("20270120", HEAD)
        digest = "sha256:bfd6ba3bd2fdb1fbfd1e7a4bb1b2b7fbdb5c1a4d"
        code, _ = self._run(name, {"nightly": "old", "1.0.0": "release"}, BUILT="true", TAG=tag, LIST=digest)
        self.assertNotEqual(code, 0)
        self.assertEqual(self.held["nightly"], "old")
        listed = subprocess.run(["sha256sum"], input="the list", capture_output=True, text=True, check=True)
        digest = "sha256:" + listed.stdout.split()[0]
        code, _ = self._run(name, {"nightly": "old", "1.0.0": "release"}, BUILT="true", TAG=tag, LIST=digest)
        self.assertEqual(code, 0)
        self.assertEqual(self.held, {"nightly": "the list", tag: "the list", "1.0.0": "release"})
        code, _ = self._run(name, {"nightly": "old", tag: "an earlier night"}, BUILT="false", TAG=tag, LIST="")
        self.assertEqual(code, 0)
        self.assertEqual(self.held, {"nightly": "an earlier night", tag: "an earlier night"})

    def test_it_deletes_exactly_the_chosen_versions(self) -> None:
        name = "Delete the old nightly images"
        code, calls = self._run(name, DELETE="7 5")
        self.assertEqual(code, 0)
        self.assertEqual(calls, [f"gh api --method DELETE users/o/packages/container/prks/versions/{id_}" for id_ in (7, 5)])
        self.assertEqual(self._run(name, DELETE="../x")[1], [])


class ManifestTests(unittest.TestCase):
    def test_a_refused_read_is_an_error_and_not_an_empty_list(self) -> None:
        refused = subprocess.CompletedProcess([], 1, "", "denied")
        with mock.patch.object(nightly.subprocess, "run", return_value=refused), self.assertRaisesRegex(NightlyError, "denied"):
            nightly.read_manifest("sha256:x")
        answer = subprocess.CompletedProcess([], 0, json.dumps({"manifests": []}), "")
        with mock.patch.object(nightly.subprocess, "run", return_value=answer):
            self.assertEqual(nightly.read_manifest("sha256:x"), {"manifests": []})


if __name__ == "__main__":
    unittest.main()
