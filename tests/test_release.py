"""The release pipeline: build once, test those files, publish them only after approval."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from backend.db import migrate
from backend.runtime import frontend_inventory
from scripts.ci import master_ci
from scripts.ci.scheduled_report import ApiError
from scripts.release import release
from scripts.release.release import ReleaseError
from tests.workflow_expressions import evaluate

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/release.yml"
IMAGE_WORKFLOW = ROOT / ".github/workflows/image.yml"
HEAD = "a" * 40
OTHER = "b" * 40


class FakeClient:
    def __init__(self, head: str = HEAD, tags: set[str] | None = None,
                 environment: dict[str, Any] | None = None,
                 branch_policies: list[dict[str, Any]] | None = None) -> None:
        self.head = head
        self.tags = tags or set()
        self.environment = environment
        self.branch_policies = branch_policies

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if path == "branches/master":
            return {"commit": {"sha": self.head}}
        if path.startswith("git/ref/tags/"):
            if path.rsplit("/", 1)[1] in self.tags:
                return {"ref": path}
            raise ApiError(404, method, path)
        if "/deployment-branch-policies" in path:
            if self.branch_policies is None:
                raise ApiError(404, method, path)
            return {"total_count": len(self.branch_policies), "branch_policies": self.branch_policies}
        if path.startswith("environments/"):
            if self.environment is None:
                raise ApiError(404, method, path)
            return self.environment
        raise AssertionError(path)


def _jobs() -> dict[str, Any]:
    """The jobs of a release, with those of the shared image workflow."""
    image, flow = (yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"] for path in (IMAGE_WORKFLOW, WORKFLOW))
    return {**image, **flow}


def run_step(job: str, name: str, tools: dict[str, str], folder: Path, *, cwd: Path | None = None,
             **env: str) -> tuple[int, list[str]]:
    """Run one step of the workflow. ``tools`` are stand-ins; each call they get is one line of the answer."""
    step = next(s for s in _jobs()[job]["steps"] if s["name"] == name)
    bin_dir = folder / "bin"
    bin_dir.mkdir(exist_ok=True)
    for tool, script in tools.items():
        path = bin_dir / tool
        path.write_text(f'#!/bin/bash\necho "{tool} $*" >> "$CALLS"\n{script}\n', encoding="utf-8")
        path.chmod(0o755)
    calls = folder / "calls"
    calls.write_text("", encoding="utf-8")
    values = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", CALLS=str(calls), RUNNER_TEMP=str(folder),
                  GITHUB_WORKSPACE=str(ROOT), GITHUB_OUTPUT=str(folder / "output"), GITHUB_REPOSITORY="o/r",
                  GITHUB_ACTOR="a", GH_TOKEN="t", IMAGE="ghcr.io/o/r")
    values.update({key: value for key, value in step.get("env", {}).items() if "${{" not in value})
    values.setdefault("RELEASE", "true")
    values.update(env)
    done = subprocess.run(["bash", "-eo", "pipefail", "-c", step["run"]], cwd=cwd or folder, env=values,
                          capture_output=True, text=True, check=False)
    return done.returncode, calls.read_text(encoding="utf-8").splitlines()


class ChangelogTests(unittest.TestCase):
    text = "# Changelog\n\n## Unreleased\n\n- next\n\n## 1.0.0 - 2026-12-31\n\n- first\n- second\n\n## 0.9.0\n\n"

    def test_reads_one_section(self):
        self.assertEqual(release.changelog_section(self.text, "1.0.0"), "- first\n- second")
        self.assertIsNone(release.changelog_section(self.text, "0.9.0"))
        self.assertIsNone(release.changelog_section(self.text, "1.0"))
        self.assertIsNone(release.changelog_section(self.text, "2.0.0"))

    def test_a_heading_without_a_blank_line_or_body(self):
        self.assertEqual(release.changelog_section("## 1.0.0\n- first\n## 0.9.0\n- old\n", "1.0.0"), "- first")
        self.assertIsNone(release.changelog_section("## 1.0.0\n## 0.9.0\n- old\n", "1.0.0"))
        self.assertIsNone(release.changelog_section("## 1.0.0\n\n## 0.9.0\n- old\n", "1.0.0"))
        self.assertEqual(release.changelog_section("## 1.0.0 - 2026-12-31\n### Fixed\n- x\n", "1.0.0"),
                         "### Fixed\n- x")

    def test_the_repository_changelog_has_an_unreleased_section(self):
        text = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
        self.assertIsNotNone(release.changelog_section(text, "Unreleased"))


class CandidateTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._git("init", "-q", "-b", "master")
        self._git("config", "user.email", "ci@example.invalid")
        self._git("config", "user.name", "ci")
        self._write("backend/version.py", 'PRKS_VERSION = "1.0.0"\n')
        self._write("CHANGELOG.md", "# Changelog\n\n## 1.0.0\n\n- first\n")
        self._git("add", "-A")
        self._git("commit", "-q", "-m", "v")
        self.sha = self._git("rev-parse", "HEAD").strip()

    def tearDown(self):
        self._tmp.cleanup()

    def _git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True, text=True).stdout

    def _write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def check(self, client=None, sha=None, version="1.0.0"):
        return release.check_candidate(client or FakeClient(self.sha), sha or self.sha, version, root=self.root)

    def test_a_released_master_head_passes(self):
        self.assertEqual(self.check(), {"tag": "v1.0.0", "prerelease": "false"})

    def test_a_release_candidate_is_a_prerelease(self):
        self._write("backend/version.py", 'PRKS_VERSION = "1.0.0rc1"\n')
        self._write("CHANGELOG.md", "## 1.0.0rc1\n\n- try\n")
        self._git("commit", "-qam", "rc")
        sha = self._git("rev-parse", "HEAD").strip()
        self.assertEqual(self.check(FakeClient(sha), sha, "1.0.0rc1")["prerelease"], "true")

    def test_refusals(self):
        with self.assertRaisesRegex(ReleaseError, "full 40-character"):
            self.check(sha="abc")
        with self.assertRaisesRegex(ReleaseError, "is not X.Y.Z"):
            self.check(version="1.0")
        with self.assertRaisesRegex(ReleaseError, "declares 1.0.0"):
            self.check(version="1.0.1")
        with self.assertRaisesRegex(ReleaseError, "not master's head"):
            self.check(FakeClient(OTHER))
        with self.assertRaisesRegex(ReleaseError, "exists already"):
            self.check(FakeClient(self.sha, tags={"v1.0.0"}))

    def test_a_version_without_changelog_section_is_refused(self):
        self._write("CHANGELOG.md", "## Unreleased\n\n- first\n")
        self._git("commit", "-qam", "no section")
        sha = self._git("rev-parse", "HEAD").strip()
        with self.assertRaisesRegex(ReleaseError, "no section"):
            self.check(FakeClient(sha), sha)


class GateTests(unittest.TestCase):
    def _patch(self, passed, newest):
        original = (release.run_workflow, release.dispatched_runs)
        release.run_workflow = lambda client, workflow, sleep=None: (passed, f"{workflow}: done")  # type: ignore[assignment]
        release.dispatched_runs = lambda client, workflow: [newest] if newest else []  # type: ignore[assignment]
        self.addCleanup(lambda: setattr(release, "run_workflow", original[0]))
        self.addCleanup(lambda: setattr(release, "dispatched_runs", original[1]))

    def test_passes_only_on_exactly_the_candidate(self):
        self._patch(True, {"head_sha": HEAD, "conclusion": "success"})
        self.assertIn("done", release.check_gate(FakeClient(), "test-gate.yml", HEAD))

    def test_refusals(self):
        for passed, newest in ((False, {"head_sha": HEAD, "conclusion": "failure"}),
                               (True, {"head_sha": OTHER, "conclusion": "success"}),
                               (True, None)):
            with self.subTest(passed=passed, newest=newest):
                self._patch(passed, newest)
                with self.assertRaises(ReleaseError):
                    release.check_gate(FakeClient(), "test-gate.yml", HEAD)

    def test_master_moved_or_unknown_workflow(self):
        self._patch(True, {"head_sha": HEAD, "conclusion": "success"})
        with self.assertRaisesRegex(ReleaseError, "master moved"):
            release.check_gate(FakeClient(OTHER), "test-gate.yml", HEAD)
        with self.assertRaisesRegex(ReleaseError, "not a gate"):
            release.check_gate(FakeClient(), "release.yml", HEAD)


def _oci(path: Path, manifests: list[dict[str, Any]], blobs: dict[str, bytes]) -> None:
    with tarfile.open(path, "w") as tar:
        for name, data in {"index.json": json.dumps({"manifests": manifests}).encode(), **blobs}.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))


class OciTests(unittest.TestCase):
    def test_reads_manifest_and_config(self):
        manifest = "sha256:" + "1" * 64
        config = "sha256:" + "2" * 64
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "image.tar"
            _oci(path, [{"digest": manifest}], {"blobs/sha256/" + "1" * 64: json.dumps({"config": {"digest": config}}).encode()})
            self.assertEqual(release.oci_digests(path), {"manifest": manifest, "config": config})

    def test_refuses_several_images_or_bad_digests(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "image.tar"
            for manifests in ([], [{"digest": "sha256:" + "1" * 64}] * 2, [{"digest": "md5:x"}]):
                with self.subTest(manifests=manifests):
                    _oci(path, manifests, {})
                    with self.assertRaises(ReleaseError):
                        release.oci_digests(path)

    def test_command_reads_the_archive_in_the_current_folder(self):
        manifest = "sha256:" + "1" * 64
        config = "sha256:" + "2" * 64
        with tempfile.TemporaryDirectory() as tmp:
            _oci(Path(tmp) / release.IMAGE_ARCHIVE, [{"digest": manifest}],
                 {"blobs/sha256/" + "1" * 64: json.dumps({"config": {"digest": config}}).encode()})
            out = io.StringIO()
            with contextlib.chdir(tmp), mock.patch.dict(os.environ, {"GITHUB_OUTPUT": ""}), \
                    contextlib.redirect_stdout(out):
                self.assertEqual(release.main(["oci"]), 0)
            self.assertEqual(out.getvalue(), f"manifest={manifest}\nconfig={config}\n")


def _sha(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


class ListTests(unittest.TestCase):
    """One list of exactly the two tested images (#2850)."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.images = {processor: self._image(processor) for processor in release.PROCESSORS}

    def _image(self, processor: str, *, architecture: str | None = None, revision: str = HEAD,
               change: bytes = b"") -> str:
        """Write one image archive. ``change`` goes into a layer after its digest was taken."""
        layers = {_sha(data): data for data in (b"shared layer", b"layer of " + processor.encode())}
        config = json.dumps({"os": "linux", "architecture": architecture or processor, "config": {
            "Labels": {"org.opencontainers.image.revision": revision, "other": processor}}}).encode()
        manifest = json.dumps({
            "mediaType": "application/vnd.oci.image.manifest.v1+json", "config": {"digest": _sha(config)},
            "layers": [{"digest": digest} for digest in layers]}).encode()
        blobs = {_sha(manifest): manifest, _sha(config): config,
                 **{digest: data + change for digest, data in layers.items()}}
        _oci(self.folder / release.image_archive(processor), [{"digest": _sha(manifest)}],
             {"blobs/sha256/" + digest.removeprefix("sha256:"): data for digest, data in blobs.items()})
        return _sha(manifest)

    def test_the_list_names_both_tested_images_and_holds_all_their_content(self):
        digest = release.make_list(self.folder, self.images)
        with tarfile.open(self.folder / release.LIST_ARCHIVE) as tar:
            files = {}
            folders = {""}
            for member in tar:
                # skopeo, run by a normal user, unpacks only files whose folder has an entry before them.
                self.assertIn(member.name.rpartition("/")[0], folders)
                if member.isdir():
                    folders.add(member.name)
                    continue
                handle = tar.extractfile(member)
                assert handle is not None
                self.assertNotIn(member.name, files)
                files[member.name] = handle.read()
        for name, data in files.items():
            if name.startswith("blobs/"):
                self.assertEqual("sha256:" + name.rsplit("/", 1)[1], _sha(data))
        self.assertEqual([entry["digest"] for entry in json.loads(files["index.json"])["manifests"]], [digest])
        index = json.loads(files["blobs/sha256/" + digest.removeprefix("sha256:")])
        self.assertEqual({entry["platform"]["architecture"]: entry["digest"] for entry in index["manifests"]}, self.images)
        self.assertEqual(index["annotations"], {"org.opencontainers.image.revision": HEAD})
        # Two manifests, two configurations, three layers and the list.
        self.assertEqual(sum(name.startswith("blobs/") for name in files), 8)

    def test_the_same_images_give_the_same_bytes(self):
        digest = release.make_list(self.folder, self.images)
        first = (self.folder / release.LIST_ARCHIVE).read_bytes()
        self.assertEqual(release.make_list(self.folder, dict(self.images)), digest)
        self.assertEqual((self.folder / release.LIST_ARCHIVE).read_bytes(), first)

    def test_an_image_that_was_not_tested_is_refused(self):
        tested = dict(self.images)
        self._image("arm64", revision=OTHER)
        with self.assertRaisesRegex(ReleaseError, "is not the tested arm64 image"):
            release.make_list(self.folder, tested)

    def test_changed_content_behind_a_tested_digest_is_refused(self):
        self.assertEqual(self._image("arm64", change=b"!"), self.images["arm64"])
        with self.assertRaisesRegex(ReleaseError, "the content of sha256:.* changed"):
            release.make_list(self.folder, self.images)

    def test_an_image_for_the_other_processor_is_refused(self):
        self.images["arm64"] = self._image("arm64", architecture="amd64")
        with self.assertRaisesRegex(ReleaseError, "linux/amd64, not linux/arm64"):
            release.make_list(self.folder, self.images)

    def test_images_of_two_commits_are_refused(self):
        self.images["arm64"] = self._image("arm64", revision=OTHER)
        with self.assertRaisesRegex(ReleaseError, "different builds"):
            release.make_list(self.folder, self.images)

    def test_the_command_needs_one_image_for_each_processor(self):
        both = [f"{processor}={digest}" for processor, digest in self.images.items()]
        for pairs in ([], both[:1], [*both, both[0]], [both[0], "arm64=latest"], [both[0], both[1].replace("arm64", "arm")]):
            with self.subTest(pairs=pairs), contextlib.chdir(self.folder), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(release.main(["list", *(part for pair in pairs for part in ("--image", pair))]), 1)
                self.assertFalse((self.folder / release.LIST_ARCHIVE).exists())


class VerifyFilesTests(unittest.TestCase):
    def test_a_changed_or_added_file_stops_the_job(self):
        script = ROOT / "scripts/release/verify_files.sh"
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            image = folder / release.IMAGE_ARCHIVE
            image.write_bytes(b"tested")
            sums = subprocess.run(["sha256sum", "--", image.name], cwd=folder, check=True, capture_output=True).stdout
            (folder / "SHA256SUMS").write_bytes(sums)
            run = lambda: subprocess.run(  # noqa: E731
                ["bash", str(script), tmp, hashlib.sha256(sums).hexdigest()], capture_output=True, check=False).returncode
            self.assertEqual(run(), 0)
            (folder / "extra").write_bytes(b"x")
            self.assertNotEqual(run(), 0)
            (folder / "extra").unlink()
            image.write_bytes(b"changed")
            self.assertNotEqual(run(), 0)
            # New checksums for the changed file do not help: the build job recorded theirs.
            (folder / "SHA256SUMS").write_bytes(
                subprocess.run(["sha256sum", "--", image.name], cwd=folder, check=True, capture_output=True).stdout)
            self.assertNotEqual(run(), 0)


class EnvironmentTests(unittest.TestCase):
    reviewers = {"type": "required_reviewers", "prevent_self_review": False,
                 "reviewers": [{"type": "User", "reviewer": {"id": release.MAINTAINER_ID}}]}
    branches = {"protected_branches": False, "custom_branch_policies": True}
    master = [{"id": 1, "name": "master", "type": "branch"}]

    def _check(self, environment: dict[str, Any] | None, policies: list[dict[str, Any]] | None = None) -> str:
        client = FakeClient(environment=environment, branch_policies=self.master if policies is None else policies)
        return release.check_environment(client, "release")

    def test_requires_the_maintainer_as_reviewer_on_master_only(self):
        good = {"protection_rules": [self.reviewers], "deployment_branch_policy": self.branches}
        self.assertIn("allows only master", self._check(good))
        for environment in (None, {}, {"protection_rules": [{"type": "wait_timer"}]},
                            {"protection_rules": [{"type": "required_reviewers",
                                                   "reviewers": [{"reviewer": {"id": 1}}]}],
                             "deployment_branch_policy": self.branches}):
            with self.subTest(environment=environment):
                with self.assertRaisesRegex(ReleaseError, "review"):
                    self._check(environment)

    def test_the_maintainer_is_the_only_reviewer(self):
        team = {"type": "Team", "reviewer": {"id": 99}}
        for rules in ([dict(self.reviewers, reviewers=self.reviewers["reviewers"] + [team])],
                      [self.reviewers, {"type": "required_reviewers", "reviewers": [team]}]):
            with self.subTest(rules=rules):
                with self.assertRaisesRegex(ReleaseError, "other than the maintainer"):
                    self._check({"protection_rules": rules, "deployment_branch_policy": self.branches})

    def test_self_review_must_stay_allowed(self):
        environment = {"protection_rules": [dict(self.reviewers, prevent_self_review=True)],
                       "deployment_branch_policy": self.branches}
        with self.assertRaisesRegex(ReleaseError, "self-review"):
            self._check(environment)

    def test_refuses_any_branch_but_master(self):
        for branches in (None, {"protected_branches": True, "custom_branch_policies": False},
                         {"protected_branches": False, "custom_branch_policies": False}):
            with self.subTest(branches=branches):
                with self.assertRaisesRegex(ReleaseError, "selected branches"):
                    self._check({"protection_rules": [self.reviewers], "deployment_branch_policy": branches})
        environment = {"protection_rules": [self.reviewers], "deployment_branch_policy": self.branches}
        for policies in ([], [{"name": "*", "type": "branch"}], [{"name": "master", "type": "tag"}],
                         self.master + [{"name": "release/*", "type": "branch"}]):
            with self.subTest(policies=policies):
                with self.assertRaisesRegex(ReleaseError, "not only the branch master"):
                    self._check(environment, policies)


class PublishedTests(unittest.TestCase):
    manifest = "sha256:" + "c" * 64

    def _release(self, folder: Path, *, digest: str | None = None, extra: str | None = None) -> None:
        files = {"prks-1.0.0-source.tar.gz": b"source", "prks-1.0.0.tar.gz": b"runnable",
                 "image-digest.txt": (digest or self.manifest).encode() + b"\n",
                 "prks-runtime-amd64.spdx.json": b"{}", "prks-runtime-arm64.spdx.json": b"{}"}
        for name, data in files.items():
            (folder / name).write_bytes(data)
        listed = [name for name in files if name != extra]
        with (folder / "SHA256SUMS").open("w", encoding="utf-8") as sums:
            subprocess.run(["sha256sum", "--", *listed], cwd=folder, check=True, stdout=sums)

    def test_accepts_exactly_the_published_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._release(Path(tmp))
            self.assertIn("exactly the 5 files", release.check_published(Path(tmp), "1.0.0", self.manifest))

    def test_a_missing_or_unlisted_file_fails(self):
        for name in release.published_files("1.0.0"):
            with self.subTest(missing=name), tempfile.TemporaryDirectory() as tmp:
                self._release(Path(tmp))
                (Path(tmp) / name).unlink()
                with self.assertRaisesRegex(ReleaseError, "the release holds"):
                    release.check_published(Path(tmp), "1.0.0", self.manifest)
            with self.subTest(unlisted=name), tempfile.TemporaryDirectory() as tmp:
                self._release(Path(tmp), extra=name)
                with self.assertRaisesRegex(ReleaseError, "SHA256SUMS lists"):
                    release.check_published(Path(tmp), "1.0.0", self.manifest)
        with tempfile.TemporaryDirectory() as tmp:
            self._release(Path(tmp))
            (Path(tmp) / "extra.txt").write_text("x", encoding="utf-8")
            with self.assertRaisesRegex(ReleaseError, "the release holds"):
                release.check_published(Path(tmp), "1.0.0", self.manifest)

    def test_a_changed_file_or_another_digest_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._release(Path(tmp))
            (Path(tmp) / "prks-runtime-arm64.spdx.json").write_bytes(b"[]")
            with self.assertRaisesRegex(ReleaseError, "does not match"):
                release.check_published(Path(tmp), "1.0.0", self.manifest)
        with tempfile.TemporaryDirectory() as tmp:
            self._release(Path(tmp), digest="sha256:" + "d" * 64)
            with self.assertRaisesRegex(ReleaseError, "not the list of the tested images"):
                release.check_published(Path(tmp), "1.0.0", self.manifest)


class RunnableArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        tree = self.tmp / "tree"
        for rel, text in {"prks_app.py": "app", "frontend/sw.source.js": "source", "frontend/index.html": "shell"}.items():
            (tree / rel).parent.mkdir(parents=True, exist_ok=True)
            (tree / rel).write_text(text, encoding="utf-8")
        _git = lambda *argv: subprocess.run(["git", *argv], cwd=tree, check=True, capture_output=True)  # noqa: E731
        _git("init", "-q")
        _git("add", ".")
        _git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c")
        self.source = self.tmp / "prks-1.0.0-source.tar.gz"
        _git("archive", "--format=tar.gz", "--prefix=prks-1.0.0/", f"--output={self.source}", "HEAD")
        self.frontend = self.tmp / "image-frontend"
        manifest = {"dependencies": [{"runtime_files": [{"path": "/vendor/x/x.js"}]}]}
        for rel, text in {"index.html": "built shell", "sw.js": "worker", "vendor/x/x.js": "x", "vue/prks-vue.js": "vue",
                          "vendor/DEPENDENCY-MANIFEST.json": json.dumps(manifest)}.items():
            (self.frontend / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.frontend / rel).write_text(text, encoding="utf-8")
        frontend_inventory.write(self.frontend)
        self.archive = self.tmp / "prks-1.0.0.tar.gz"

    def _make(self, output: Path | None = None) -> Path:
        release.make_runnable("1.0.0", self.source, self.frontend, output or self.archive)
        return output or self.archive

    def test_the_commands_take_their_files_from_the_working_directory(self):
        with contextlib.chdir(self.tmp), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(release.main(["runnable", "--version", "1.0.0"]), 0)
            self.assertTrue(self.archive.is_file())
            self.assertEqual(release.main(["check-runnable", "--version", "1.0.0"]), 0)

    def _docker(self) -> dict[str, str]:
        return {"docker": 'case "$1" in create) echo cid ;; cp) [[ "$2" == cid:/app/frontend ]]; cp -r "$FRONTEND" "$3" ;; esac'}

    def test_the_workflow_makes_the_archive_from_the_built_image_and_compares_each_image_with_it(self):
        env = {"VERSION": "1.0.0", "SHA": "HEAD", "TAG": "1.0.0", "FRONTEND": str(self.frontend)}
        (self.tmp / "tree" / ".env").write_text("secret", encoding="utf-8")
        code, _ = run_step("build", "Make the source archive and the runnable archive", self._docker(), self.tmp,
                           cwd=self.tmp / "tree", **env)
        self.assertEqual(code, 0)
        files = self.tmp / "files"
        made = {path.name: path.read_bytes() for path in files.iterdir()}
        self.assertEqual(set(made), {"prks-1.0.0-source.tar.gz", "prks-1.0.0.tar.gz", "SHA256SUMS"})
        with tarfile.open(files / "prks-1.0.0.tar.gz") as tar:
            shell = tar.extractfile("prks-1.0.0/frontend/index.html")
            assert shell is not None
            self.assertEqual(shell.read(), b"built shell")
        for archive in ("prks-1.0.0-source.tar.gz", "prks-1.0.0.tar.gz"):
            with tarfile.open(files / archive) as tar:
                names = tar.getnames()
            self.assertIn("prks-1.0.0/prks_app.py", names)
            self.assertFalse([name for name in names if name.endswith("/.env") or "/.git" in name], archive)
        sums = (self.tmp / "output").read_text(encoding="utf-8").strip().removeprefix("sums-files=")
        verified = ["bash", str(ROOT / "scripts/release/verify_files.sh"), str(files)]
        self.assertEqual(subprocess.run([*verified, sums], capture_output=True, check=False).returncode, 0)
        check = "Check the runnable archive against the tested image"
        self.assertEqual(run_step("test", check, self._docker(), self.tmp, cwd=self.tmp, **env)[0], 0)
        self.assertEqual({path.name: path.read_bytes() for path in files.iterdir()}, made)
        (self.frontend / "sw.js").write_text("the worker of another processor", encoding="utf-8")
        self.assertNotEqual(run_step("test", check, self._docker(), self.tmp, cwd=self.tmp, **env)[0], 0)
        # For both processors, so each image is compared with the one archive.
        self.assertEqual(next(s for s in _jobs()["test"]["steps"] if s["name"] == check)["if"], "inputs.release")
        self.assertIs(_jobs()["image"]["with"]["release"], True)

    def test_the_archive_is_the_source_with_the_image_frontend(self):
        self._make()
        with tarfile.open(self.archive) as tar:
            names = set(tar.getnames())
            for name, data in (("prks-1.0.0/prks_app.py", b"app"), ("prks-1.0.0/frontend/index.html", b"built shell")):
                handle = tar.extractfile(name)
                self.assertIsNotNone(handle)
                assert handle is not None
                self.assertEqual(handle.read(), data)
        self.assertIn("prks-1.0.0/frontend/sw.js", names)
        self.assertNotIn("prks-1.0.0/frontend/sw.source.js", names)
        self.assertIn("complete built frontend", release.check_runnable("1.0.0", self.source, self.frontend, self.archive))

    def test_the_same_inputs_give_the_same_bytes(self):
        self.assertEqual(self._make().read_bytes(), self._make(self.tmp / "again.tar.gz").read_bytes())

    def test_another_frontend_or_source_fails(self):
        self._make()
        (self.frontend / "sw.js").write_text("other worker", encoding="utf-8")
        with self.assertRaisesRegex(ReleaseError, "differs from the image's"):
            release.check_runnable("1.0.0", self.source, self.frontend, self.archive)
        (self.frontend / "sw.js").write_text("worker", encoding="utf-8")
        other = self.tmp / "other.tar.gz"
        with tarfile.open(other, "w:gz") as tar:
            info = tarfile.TarInfo("prks-1.0.0/frontend")
            info.type = tarfile.DIRTYPE
            tar.addfile(info)
        with self.assertRaisesRegex(ReleaseError, "outside frontend/"):
            release.check_runnable("1.0.0", other, self.frontend, self.archive)

    def test_an_incomplete_image_frontend_fails(self):
        (self.frontend / "vendor/x/x.js").unlink()
        self._make()
        with self.assertRaisesRegex(ReleaseError, "missing: vendor/x/x.js"):
            release.check_runnable("1.0.0", self.source, self.frontend, self.archive)


def _role_split(text: str) -> str:
    start = text.index("BEGIN;\nSELECT (pg_catalog.now()")
    return text[start:text.index("COMMIT;", start) + len("COMMIT;")]


class RoleSplitTests(unittest.TestCase):
    def test_the_upgrade_check_rehearses_the_documented_split(self) -> None:
        documented = _role_split((ROOT / "README.md").read_text(encoding="utf-8"))
        rehearsed = _role_split((ROOT / "scripts/release/upgrade_check.sh").read_text(encoding="utf-8"))
        self.assertEqual(documented, rehearsed)
        self.assertIn("REASSIGN OWNED BY prks TO prks_owner;", documented)
        self.assertIn("PASSWORD :'owner_password' VALID UNTIL :'valid_until';", documented)
        self.assertIn("ALTER ROLE prks VALID UNTIL :'valid_until';", documented)


class NotesTests(unittest.TestCase):
    def test_notes_carry_the_section_and_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "CHANGELOG.md").write_text("## 1.0.0\n\n- first\n", encoding="utf-8")
            images = {"amd64": "sha256:" + "1" * 64, "arm64": "sha256:" + "2" * 64}
            index = "sha256:" + "3" * 64
            notes = release.release_notes("1.0.0", index, images, root=Path(tmp))
            self.assertTrue(notes.startswith("- first"))
            self.assertIn("gh attestation verify oci://ghcr.io/", notes)
            for name, digest in {"every computer": index, **images}.items():
                self.assertIn(f"| {name} | `{digest}` |", notes)
            for processor in images:
                self.assertIn(f"gh attestation verify prks-runtime-{processor}.spdx.json", notes)
            self.assertIn("/blob/v1.0.0/docs/releases.md", notes)
            with self.assertRaises(ReleaseError):
                release.release_notes("2.0.0", index, images, root=Path(tmp))


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.flow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        self.image = yaml.safe_load(IMAGE_WORKFLOW.read_text(encoding="utf-8"))
        self.jobs = _jobs()

    def _needs(self, job: str) -> set[str]:
        needs = self.jobs[job].get("needs", [])
        found: set[str] = set()
        for name in [needs] if isinstance(needs, str) else needs:
            found |= {name} | self._needs(name)
        return found

    def test_every_job_checks_out_the_dispatched_commit(self):
        for name, job in self.jobs.items():
            for step in job.get("steps", []):
                if "actions/checkout" in step.get("uses", ""):
                    with self.subTest(job=name):
                        self.assertNotIn("ref", step.get("with", {}))
        check = next(s for s in self.jobs["candidate"]["steps"] if s["name"] == "Check the requested commit")
        self.assertIn('[[ "$REF" == "refs/heads/master" ]]', check["run"])
        self.assertIn('[[ "$SHA" == "$GITHUB_SHA" ]]', check["run"])

    def test_gates_are_master_ci_gates(self):
        self.assertEqual(self.jobs["gates"]["strategy"]["matrix"]["workflow"], list(master_ci.WORKFLOWS))

    def test_publishing_waits_for_every_check_and_the_approval(self):
        self.assertEqual(self._needs("publish"), {"candidate", "gates", "image", "approval"})
        self.assertEqual(self.jobs["image"]["uses"], "./.github/workflows/image.yml")
        self.assertNotIn("grype", set().union(*(self._needs(name) for name in self.image["jobs"])))
        self.assertEqual([name for name, job in self.image["jobs"].items() if job.get("continue-on-error")],
                         ["grype"])
        condition = self.jobs["approval"]["if"]
        for part in ("github.event_name == 'workflow_dispatch'", "inputs.publish",
                     "needs.candidate.outputs.rehearsal == 'false'"):
            self.assertIn(part, condition)
        self.assertNotIn("if", self.jobs["publish"])

    def test_only_publish_writes(self):
        self.assertEqual(self.flow["permissions"], {})
        self.assertEqual(self.image["permissions"], {})
        for name, job in self.jobs.items():
            if name == "publish":
                continue
            with self.subTest(job=name):
                self.assertNotIn("write", [v for k, v in job["permissions"].items() if k != "actions"])
        self.assertEqual(self.jobs["gates"]["permissions"]["actions"], "write")

    def test_every_job_that_downloads_the_files_verifies_them_first(self):
        for name, job in self.jobs.items():
            steps = job.get("steps", [])
            if not any("download-artifact" in s.get("uses", "") and "sbom" not in str(s["with"]) for s in steps):
                continue
            downloads = [i for i, s in enumerate(steps) if "download-artifact" in s.get("uses", "")]
            verified = [i for i, s in enumerate(steps) if "verify_files.sh" in s.get("run", "")
                        or "sha256sum --check --strict SHA256SUMS" in s.get("run", "")]
            with self.subTest(job=name):
                self.assertTrue(verified)
                self.assertEqual(verified[0], downloads[-1] + 1)

    def test_the_image_is_built_once(self):
        builds = [(name, s) for name, job in self.jobs.items() for s in job.get("steps", [])
                  if "docker build" in s.get("run", "")]
        self.assertEqual([name for name, _ in builds], ["build"])

    def test_both_processors_run_on_their_own_machines(self):
        machines = {"amd64": "ubuntu-24.04", "arm64": "ubuntu-24.04-arm"}
        for name in ("build", "test", "verify"):
            job = self.jobs[name]
            with self.subTest(job=name):
                self.assertEqual(job["strategy"]["matrix"]["processor"], list(release.PROCESSORS))
                self.assertEqual({processor: evaluate(job["runs-on"], processor=processor) for processor in machines},
                                 machines)
                self.assertNotIn("continue-on-error", job)
        for path in (WORKFLOW, IMAGE_WORKFLOW):
            self.assertNotRegex(path.read_text(encoding="utf-8"), r"qemu|docker build[^\n]*--platform")

    def test_the_list_is_made_from_both_tested_images(self):
        self.assertEqual(self._needs("list"), {"build", "test"})
        self.assertNotIn("if", self.jobs["list"])
        outputs = self.jobs["build"]["outputs"]
        for processor in release.PROCESSORS:
            for kind in ("manifest", "config", "sums"):
                self.assertEqual(outputs[f"{kind}-{processor}"], f"${{{{ steps.digest.outputs.{kind}-{processor} }}}}")

    def _push(self, *, named: str = "", existing: str = "", refusal: str = "manifest unknown",
              spoiled: str = "") -> tuple[int, list[str]]:
        """Run the push step. The registry holds ``existing`` under the tag, and stores ``spoiled`` with other content."""
        content = {"amd64": "image a", "arm64": "image b"}
        digests = {name: _sha(text.encode()) for name, text in content.items()}
        index = json.dumps({"manifests": [{"digest": digest, "platform": {"architecture": name}}
                                          for name, digest in digests.items()]})
        stored = {f"@{digests['amd64']}": content["amd64"], f"@{digests['arm64']}": content["arm64"], ":1.0.0": index}
        with tempfile.TemporaryDirectory() as tmp:
            held, pushed = Path(tmp) / "held", Path(tmp) / "pushed"
            held.mkdir()
            pushed.mkdir()
            for name, text in stored.items():
                (pushed / name).write_text("spoiled" if name.startswith(spoiled or "none") else text, encoding="utf-8")
            if existing:
                (held / ":1.0.0").write_text(index if existing == "same" else existing, encoding="utf-8")
            return run_step("publish", "Push the tested images by their digests and the list under the tag", {
                "skopeo": 'last="${@: -1}"\n'
                          'case "$1 $last" in login*) cat > /dev/null ;; inspect*oci-archive:*) printf %s "$NAMED" ;;\n'
                          'copy*) cp "$RUNNER_TEMP"/pushed/* "$RUNNER_TEMP/held/" ;;\n'
                          'inspect*) file="$RUNNER_TEMP/held/${last#docker://ghcr.io/o/r}"\n'
                          '[[ -e "$file" ]] || { echo "$REFUSAL" >&2; exit 1; }; cat "$file" ;; esac'},
                Path(tmp), NAMED=named or index, REFUSAL=refusal, VERSION="1.0.0", LIST=_sha(index.encode()),
                AMD64=digests["amd64"], ARM64=digests["arm64"])

    def test_the_tested_list_is_pushed_once_and_checked_in_the_registry(self):
        for existing in ("", "same"):
            with self.subTest(existing=existing):
                code, calls = self._push(existing=existing)
                self.assertEqual(code, 0)
                copies = [call for call in calls if call.startswith("skopeo copy")]
                self.assertEqual(len(copies), 1)
                self.assertIn("--preserve-digests --all", copies[0])
        for spoiled in (":1.0.0", "@" + _sha(b"image a"), "@" + _sha(b"image b")):
            with self.subTest(spoiled=spoiled):
                self.assertNotEqual(self._push(spoiled=spoiled)[0], 0)

    def test_another_image_or_an_existing_version_is_never_pushed(self):
        other = json.dumps({"manifests": [{"digest": _sha(b"image a"), "platform": {"architecture": "amd64"}},
                                          {"digest": _sha(b"other"), "platform": {"architecture": "arm64"}}]})
        for change in ({"named": other}, {"existing": "another list"}, {"refusal": "denied"}):
            with self.subTest(change):
                code, calls = self._push(**change)
                self.assertNotEqual(code, 0)
                self.assertFalse([call for call in calls if call.startswith("skopeo copy")])

    def test_the_rehearsal_refuses_a_push_that_changes_the_list(self):
        for written, passes in (("the list", True), ("another list", False)):
            with self.subTest(written), tempfile.TemporaryDirectory() as tmp:
                code, _ = run_step("list", "Rehearse the push", {
                    "skopeo": 'to="${@: -1}"; mkdir "${to#dir:}"; printf %s "$WRITTEN" > "${to#dir:}/manifest.json"'},
                    Path(tmp), WRITTEN=written, LIST=_sha(b"the list"))
                self.assertEqual(code == 0, passes)

    def _load_image(self, loaded: str, *commands: str, carried: str = "1.0.0") -> tuple[int, list[str]]:
        """Run the load step; the image has the id ``loaded``, holds ``commands`` and says it is ``carried``."""
        with tempfile.TemporaryDirectory() as tmp:
            inside = Path(tmp) / "inside"
            inside.mkdir()
            for command in commands:
                (inside / command).write_text("#!/bin/sh\n", encoding="utf-8")
                (inside / command).chmod(0o755)
            return run_step("test", "Load the image and check its identity", {
                "docker": 'case "$1" in image) echo "$LOADED" ;; '
                          'run) if [[ "$*" == *PRKS_VERSION* ]]; then echo "$CARRIED"; '
                          'else PATH="$RUNNER_TEMP/inside" /bin/sh -c "${@: -1}"; fi ;; esac'},
                Path(tmp), LOADED=loaded, CARRIED=carried, TAG="1.0.0", MANIFEST="sha256:manifest", CONFIG="sha256:config", VERSION="1.0.0")

    def test_only_the_built_image_without_node_is_tested(self):
        for loaded in ("sha256:manifest", "sha256:config"):
            code, calls = self._load_image(loaded)
            self.assertEqual(code, 0)
            self.assertRegex(calls[0], r"docker load --input \S+/release/prks-image\.oci\.tar\Z")
            self.assertEqual(calls[-1], "docker tag ghcr.io/o/r:1.0.0 prks:latest")
        self.assertNotEqual(self._load_image("sha256:config", carried="0.9.0")[0], 0)
        for case in (("sha256:other",), ("sha256:config", "node"), ("sha256:config", "npm")):
            with self.subTest(case):
                code, calls = self._load_image(*case)
                self.assertNotEqual(code, 0)
                self.assertNotIn("docker tag ghcr.io/o/r:1.0.0 prks:latest", calls)

    def test_the_acceptance_scripts_get_the_loaded_image_and_build_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts = Path(tmp) / "scripts/ci"
            scripts.mkdir(parents=True)
            for name in ("runtime_smoke", "test_postgres_compose", "test_proxy_compose"):
                (scripts / f"{name}.sh").write_text(
                    f'echo "{name} $* ${{PRKS_COMPOSE_SKIP_BUILD:-}}" >> "$CALLS"\n', encoding="utf-8")
            for step, call in {"Start, set up, back up and restore": "runtime_smoke ghcr.io/o/r:1.0.0 ",
                               "Run the Compose stack through its acceptance checks": "test_postgres_compose  1",
                               "Check the image behind the documented Caddy proxy": "test_proxy_compose  1"}.items():
                with self.subTest(step):
                    self.assertEqual(run_step("test", step, {}, Path(tmp), TAG="1.0.0"), (0, [call]))

    def _upgrade(self, processor: str, manifest: str, *, version: str = "1.0.0", nightly: bool = False,
                 schemas: tuple[str, str] = ("", "")) -> subprocess.CompletedProcess[str]:
        """Run the upgrade step; the published ``version`` has ``manifest``, and ``schemas`` are its files and the new ones."""
        step = next(s for s in self.jobs["test"]["steps"] if s["name"] == "Upgrade from the latest published release")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            (root / "ids").write_text(f"ghcr.io/fooftilly/prks:{version} sha256:candidate\n", encoding="utf-8")
            (bin_dir / "gh").write_text(f"#!/bin/sh\necho v{version}\n", encoding="utf-8")
            (bin_dir / "docker").write_text(
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                "  image) awk -v r=\"$5\" '$1 == r {print $2}' \"$IDS\" ;;\n"
                "  pull) echo \"$2 sha256:published\" > \"$IDS\" ;;\n"
                "  login) cat > /dev/null ;;\n"
                '  manifest) printf %s "$PUBLISHED" ;;\n'
                '  run) case "$5" in sha256:candidate) printf %s "$NEW_SCHEMA" ;; *) printf %s "$OLD_SCHEMA" ;; esac ;;\n'
                "esac\n", encoding="utf-8")
            for tool in ("gh", "docker"):
                (bin_dir / tool).chmod(0o755)
            check = root / "scripts/release/upgrade_check.sh"
            check.parent.mkdir(parents=True)
            check.write_text('echo "${@: -2:1} -> ${@: -1}${3:+ $1}"\n', encoding="utf-8")
            env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", IDS=str(root / "ids"),
                       IMAGE="ghcr.io/fooftilly/prks", TAG=version, RUNNER_TEMP=tmp,
                       RELEASE=str(not nightly).lower(), OLD_SCHEMA=schemas[0], NEW_SCHEMA=schemas[1], MANIFEST="sha256:manifest",
                       CONFIG="sha256:candidate", GH_TOKEN="t", GITHUB_ACTOR="a", GITHUB_REPOSITORY="o/r",
                       PROCESSOR=processor, PUBLISHED=manifest)
            return subprocess.run(["bash", "-c", step["run"]], cwd=root, env=env, capture_output=True, text=True,
                                  check=False)

    def test_the_upgrade_starts_the_candidate_even_when_it_shares_the_published_version(self):
        both = json.dumps({"manifests": [{"platform": {"architecture": name}} for name in release.PROCESSORS]})
        for processor, manifest in (("amd64", both), ("arm64", both), ("amd64", '{"layers": []}')):
            with self.subTest(processor=processor, manifest=manifest):
                result = self._upgrade(processor, manifest)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "ghcr.io/fooftilly/prks:1.0.0 -> sha256:candidate")

    def test_only_a_nightly_image_may_refuse_a_release_before_1_0_whose_schema_file_changed(self):
        old, changed, added = "a  001.sql\nb  002.sql\n", "a  001.sql\nc  002.sql\n", "a  001.sql\nb  002.sql\nc  003.sql\n"
        both = json.dumps({"manifests": [{"platform": {"architecture": name}} for name in release.PROCESSORS]})
        between = "a  001.sql\nc  0015.sql\nb  002.sql\n"
        for new, version, nightly, refuses in (
                (between, "0.8.0", True, True),
                (changed, "0.8.0", True, True), ("a  001.sql\n", "0.8.0", True, True), (added, "0.8.0", True, False),
                (old, "0.8.0", True, False), (changed, "1.0.0", True, False), (changed, "0.8.0", False, False)):
            with self.subTest(new=new, version=version, nightly=nightly):
                result = self._upgrade("amd64", both, version=version, nightly=nightly, schemas=(old, new))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), f"ghcr.io/fooftilly/prks:{version} -> sha256:candidate"
                                 + (" --expect-recreate" if refuses else ""))

    def test_the_upgrade_check_knows_each_schema_refusal_of_migrate(self):
        function = re.search(r"^is_schema_refusal\(\) \{.*?^\}$", (ROOT / "scripts/release/upgrade_check.sh").read_text(
            encoding="utf-8"), re.DOTALL | re.MULTILINE)
        assert function is not None

        def accepted(text: str) -> bool:
            return subprocess.run(["bash", "-c", f'{function[0]}\nis_schema_refusal "$1"', "bash", text],
                                  check=False).returncode == 0

        files = [migrate.SchemaFile(2, "two", "sha", b"")]
        between = [migrate.SchemaFile(1, "one", "sha", b""), *files]
        for reason, held, applied in (
                ("newer_schema", files, (3, "three", "sha")), ("unknown_schema_file", files, (1, "one", "sha")),
                ("schema_file_changed", files, (2, "two", "other")), ("out_of_order", between, (2, "two", "sha"))):
            with self.subTest(reason):
                with self.assertRaises(migrate.MigrationError) as raised:
                    migrate.plan(held, [migrate.AppliedFile(*applied)])
                self.assertEqual(raised.exception.reason, reason)
                self.assertTrue(accepted(f"PRKS cannot start: {raised.exception.message}"))
        self.assertFalse(accepted("PRKS cannot start: Cannot connect to the database."))

    def test_the_upgrade_is_left_out_while_the_last_release_has_no_image_for_the_processor(self):
        result = self._upgrade("arm64", '{"layers": []}')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("has no image for arm64", result.stdout)
        self.assertNotIn("->", result.stdout)

    def test_sbom_comes_from_the_tested_archive(self):
        steps = self.jobs["test"]["steps"]
        export = next(i for i, s in enumerate(steps) if "sbom-action" in s.get("uses", ""))
        upgrade = next(i for i, s in enumerate(steps) if s["name"] == "Upgrade from the latest published release")
        self.assertGreater(export, upgrade)
        self.assertEqual(steps[export]["with"]["image"], "oci-archive:${{ runner.temp }}/release/prks-image.oci.tar")
        self.assertEqual(steps[export]["with"]["format"], "spdx-json")

    def test_the_later_jobs_download_only_what_they_need(self):
        downloads = {name: [s["with"].get("name") or s["with"]["pattern"] for s in job.get("steps", [])
                            if "download-artifact" in s.get("uses", "")] for name, job in self.jobs.items()}
        self.assertEqual({name: found for name, found in downloads.items() if found}, {
            "test": ["prks-release-image-${{ matrix.processor }}", "prks-release-files"],
            "grype": ["prks-release-sbom-${{ matrix.processor }}"],
            "list": ["prks-release-image-amd64", "prks-release-image-arm64"],
            "publish": ["prks-release-files", "prks-release-list", "prks-release-sbom-*"]})

    def test_rehearsal_files_expire_after_a_day(self):
        uploads = [s for job in self.jobs.values() for s in job.get("steps", []) if "upload-artifact" in s.get("uses", "")]
        self.assertEqual(len(uploads), 4)
        for upload in uploads:
            with self.subTest(artifact=upload["with"]["name"]):
                self.assertEqual(upload["with"]["retention-days"],
                                 "${{ inputs.rehearsal && 1 || 30 }}")
        self.assertEqual(self.jobs["image"]["with"]["rehearsal"], "${{ needs.candidate.outputs.rehearsal == 'true' }}")

    def _verify_image(self, *, architecture: str = "arm64", unsigned: str = "none") -> tuple[int, list[str]]:
        with tempfile.TemporaryDirectory() as tmp:
            smoke = Path(tmp) / "scripts/ci/runtime_smoke.sh"
            smoke.parent.mkdir(parents=True)
            smoke.write_text('echo "smoke $1" >> "$CALLS"\n', encoding="utf-8")
            return run_step("verify", "Verify the list, the image, their provenance and a fresh start", {
                "docker": 'case "$*" in login*) cat > /dev/null ;; *RepoDigests*) echo "ghcr.io/o/r@sha256:list" ;; '
                          '*Architecture*) echo "$ARCHITECTURE" ;; esac',
                "gh": '[[ "$*" != *"$UNSIGNED"* ]]'}, Path(tmp), LIST="sha256:list", MANIFEST="sha256:arm",
                PROCESSOR="arm64", ARCHITECTURE=architecture, UNSIGNED=unsigned)

    def test_the_published_list_and_image_start_only_with_their_provenance_and_processor(self):
        code, calls = self._verify_image()
        self.assertEqual(code, 0)
        for call in ("gh attestation verify oci://ghcr.io/o/r@sha256:list --repo o/r",
                     "gh attestation verify oci://ghcr.io/o/r@sha256:arm --repo o/r",
                     "docker pull ghcr.io/o/r@sha256:list"):
            self.assertIn(call, calls)
        self.assertEqual(calls[-1], "smoke ghcr.io/o/r@sha256:list")
        for change in ({"architecture": "amd64"}, {"unsigned": "sha256:list"}, {"unsigned": "sha256:arm"}):
            with self.subTest(change):
                code, calls = self._verify_image(**change)
                self.assertNotEqual(code, 0)
                self.assertNotIn("smoke ghcr.io/o/r@sha256:list", calls)

    def test_the_publish_job_accepts_only_the_files_of_the_earlier_jobs(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            for processor in release.PROCESSORS:
                (folder / "sbom").mkdir(exist_ok=True)
                (folder / "sbom/prks-runtime.spdx.json").write_text(f"packages of {processor}", encoding="utf-8")
                code, _ = run_step("test", "Check that the SBOM records the APT package versions", {"python3": ":"},
                                   folder, PROCESSOR=processor)
                self.assertEqual(code, 0)
                self.assertEqual(self.jobs["test"]["outputs"][f"sbom-{processor}"],
                                 f"${{{{ steps.sbom.outputs.sbom-{processor} }}}}")
            outputs = dict(line.split("=") for line in (folder / "output").read_text(encoding="utf-8").splitlines())
            sums = {}
            for part, name in (("files", "prks-1.0.0.tar.gz"), ("list", "image-digest.txt")):
                (folder / part).mkdir()
                (folder / part / name).write_text(part, encoding="utf-8")
                listed = f"{hashlib.sha256(part.encode()).hexdigest()}  {name}\n"
                (folder / part / "SHA256SUMS").write_text(listed, encoding="utf-8")
                sums[f"SUMS_{part.upper()}"] = hashlib.sha256(listed.encode()).hexdigest()
            good = {**sums, "SBOM_AMD64": outputs["sbom-amd64"], "SBOM_ARM64": outputs["sbom-arm64"]}
            check = "Verify they are the files that the earlier jobs made"
            self.assertEqual(run_step("publish", check, {}, folder, **good)[0], 0)
            for name in good:
                with self.subTest(missing=name):
                    self.assertNotEqual(run_step("publish", check, {}, folder, **{**good, name: ""})[0], 0)
            for path in ("files/prks-1.0.0.tar.gz", "list/image-digest.txt", "sbom/prks-runtime-amd64.spdx.json",
                         "sbom/prks-runtime-arm64.spdx.json"):
                with self.subTest(changed=path):
                    text = (folder / path).read_text(encoding="utf-8")
                    (folder / path).write_text("changed", encoding="utf-8")
                    self.assertNotEqual(run_step("publish", check, {}, folder, **good)[0], 0)
                    (folder / path).write_text(text, encoding="utf-8")

    def test_the_release_gets_exactly_the_tested_files_and_they_are_verified(self):
        index = "sha256:" + "3" * 64
        names = set(release.published_files("1.0.0"))
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            contents = {"files": ["prks-1.0.0-source.tar.gz", "prks-1.0.0.tar.gz", "SHA256SUMS"],
                        "list": ["image-digest.txt", "prks-image-list.oci.tar", "release-notes.md", "SHA256SUMS"],
                        "sbom": ["prks-runtime-amd64.spdx.json", "prks-runtime-arm64.spdx.json"]}
            for part, files in contents.items():
                (folder / part).mkdir()
                for name in files:
                    (folder / part / name).write_text(index if name == "image-digest.txt" else name, encoding="utf-8")
            code, _ = run_step("publish", "Write the checksums of the published files", {}, folder,
                                 VERSION="1.0.0", LIST=index)
            self.assertEqual(code, 0)
            sums = (folder / "output").read_text(encoding="utf-8").strip().removeprefix("sums=")
            uploaded = folder / "uploaded"
            uploaded.mkdir()
            code, _ = run_step("publish", "Create the tag and the GitHub Release with the tested files", {
                "gh": 'if [[ "$2" == create ]]; then while [[ "$1" != -- ]]; do shift; done; shift; '
                      'cp -- "$@" "$RUNNER_TEMP/uploaded/"; fi'},
                folder, SHA=HEAD, TAG="v1.0.0", PRERELEASE="false")
            self.assertEqual(code, 0)
            self.assertEqual({path.name for path in uploaded.iterdir()}, names | {"SHA256SUMS"})

            def verify(unsigned: str = "none", commit: str = HEAD) -> tuple[int, list[str]]:
                shutil.rmtree(folder / "published")
                return run_step("verify", "Verify the release files and their provenance", {
                    "gh": 'case "$1" in release) cp -r "$RUNNER_TEMP/uploaded" "$RUNNER_TEMP/published" ;; '
                          'attestation) [[ "$3" != "$UNSIGNED" ]] ;; api) echo "$COMMIT" ;; esac'},
                    folder, TAG="v1.0.0", SUMS=sums, SHA=HEAD, VERSION="1.0.0", LIST=index, UNSIGNED=unsigned,
                    COMMIT=commit)

            code, calls = verify()
            self.assertEqual(code, 0)
            attested = {call.split()[3] for call in calls if call.startswith("gh attestation verify")}
            self.assertEqual(attested, names - {"image-digest.txt"})
            for name in sorted(attested):
                with self.subTest(unsigned=name):
                    self.assertNotEqual(verify(unsigned=name)[0], 0)
            self.assertNotEqual(verify(commit=OTHER)[0], 0)
            (uploaded / "extra.txt").write_text("extra", encoding="utf-8")
            self.assertNotEqual(verify()[0], 0)
            (uploaded / "extra.txt").unlink()
            (uploaded / "prks-1.0.0.tar.gz").write_text("other", encoding="utf-8")
            self.assertNotEqual(verify()[0], 0)

    def test_verify_reads_the_checksums_of_the_publish_job(self):
        self.assertEqual(self.jobs["verify"]["steps"][-1]["env"]["SUMS"], "${{ needs.publish.outputs.sums }}")



if __name__ == "__main__":
    unittest.main()
