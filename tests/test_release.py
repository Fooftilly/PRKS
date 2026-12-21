"""The release pipeline: build once, test those files, publish them only after approval."""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from backend.runtime import frontend_inventory
from scripts.ci import master_ci
from scripts.ci.scheduled_report import ApiError
from scripts.release import release
from scripts.release.release import ReleaseError

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/release.yml"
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
                 "prks-runtime.spdx.json": b"{}"}
        for name, data in files.items():
            (folder / name).write_bytes(data)
        listed = [name for name in files if name != extra]
        with (folder / "SHA256SUMS").open("w", encoding="utf-8") as sums:
            subprocess.run(["sha256sum", "--", *listed], cwd=folder, check=True, stdout=sums)

    def test_accepts_exactly_the_published_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._release(Path(tmp))
            self.assertIn("exactly the 4 files", release.check_published(Path(tmp), "1.0.0", self.manifest))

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
            (Path(tmp) / "prks-runtime.spdx.json").write_bytes(b"[]")
            with self.assertRaisesRegex(ReleaseError, "does not match"):
                release.check_published(Path(tmp), "1.0.0", self.manifest)
        with tempfile.TemporaryDirectory() as tmp:
            self._release(Path(tmp), digest="sha256:" + "d" * 64)
            with self.assertRaisesRegex(ReleaseError, "not the built image"):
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
            notes = release.release_notes("1.0.0", root=Path(tmp))
            self.assertTrue(notes.startswith("- first"))
            self.assertIn("gh attestation verify oci://ghcr.io/", notes)
            self.assertIn("/blob/v1.0.0/docs/releases.md", notes)
            with self.assertRaises(ReleaseError):
                release.release_notes("2.0.0", root=Path(tmp))


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.flow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        self.jobs = self.flow["jobs"]

    def _needs(self, job: str) -> set[str]:
        needs = self.jobs[job].get("needs", [])
        found: set[str] = set()
        for name in [needs] if isinstance(needs, str) else needs:
            found |= {name} | self._needs(name)
        return found

    def test_every_job_checks_out_the_dispatched_commit(self):
        for name, job in self.jobs.items():
            for step in job["steps"]:
                if "actions/checkout" in step.get("uses", ""):
                    with self.subTest(job=name):
                        self.assertNotIn("ref", step.get("with", {}))
        check = next(s for s in self.jobs["candidate"]["steps"] if s["name"] == "Check the requested commit")
        self.assertIn('[[ "$REF" == "refs/heads/master" ]]', check["run"])
        self.assertIn('[[ "$SHA" == "$GITHUB_SHA" ]]', check["run"])

    def test_gates_are_master_ci_gates(self):
        self.assertEqual(self.jobs["gates"]["strategy"]["matrix"]["workflow"], list(master_ci.WORKFLOWS))

    def test_publishing_waits_for_every_check_and_the_approval(self):
        self.assertEqual(self._needs("publish"), {"candidate", "gates", "build", "test", "approval"})
        self.assertNotIn("grype", self._needs("publish") | self._needs("verify"))
        condition = self.jobs["approval"]["if"]
        for part in ("github.event_name == 'workflow_dispatch'", "inputs.publish",
                     "needs.candidate.outputs.rehearsal == 'false'"):
            self.assertIn(part, condition)
        self.assertNotIn("if", self.jobs["publish"])

    def test_only_publish_writes(self):
        self.assertEqual(self.flow["permissions"], {})
        for name, job in self.jobs.items():
            if name == "publish":
                continue
            with self.subTest(job=name):
                self.assertNotIn("write", [v for k, v in job["permissions"].items() if k != "actions"])
        self.assertEqual(self.jobs["gates"]["permissions"]["actions"], "write")

    def test_every_job_that_downloads_the_files_verifies_them_first(self):
        for name, job in self.jobs.items():
            steps = job["steps"]
            if not any("download-artifact" in s.get("uses", "") and s["with"]["name"] == "prks-release"
                       for s in steps):
                continue
            downloads = [i for i, s in enumerate(steps) if "download-artifact" in s.get("uses", "")]
            verified = [i for i, s in enumerate(steps) if "verify_files.sh" in s.get("run", "")
                        or "sha256sum --check --strict SHA256SUMS" in s.get("run", "")]
            with self.subTest(job=name):
                self.assertTrue(verified)
                self.assertEqual(verified[0], downloads[-1] + 1)

    def test_the_image_is_built_once(self):
        builds = [(name, s) for name, job in self.jobs.items() for s in job["steps"]
                  if "docker build" in s.get("run", "")]
        self.assertEqual([name for name, _ in builds], ["build"])
        published = [s["run"] for s in self.jobs["publish"]["steps"] if "skopeo copy" in s.get("run", "")]
        self.assertEqual(len(published), 1)
        self.assertIn("--preserve-digests", published[0])
        self.assertIn('[[ "$pushed" == "$MANIFEST" ]]', published[0])

    def test_tests_run_on_the_loaded_artifact(self):
        runs = "\n".join(s.get("run", "") for s in self.jobs["test"]["steps"])
        for command in ('docker load --input "$RUNNER_TEMP/release/prks-image.oci.tar"',
                        'bash scripts/ci/runtime_smoke.sh "$IMAGE:$VERSION"',
                        "bash scripts/ci/test_postgres_compose.sh",
                        "bash scripts/release/upgrade_check.sh",
                        "! command -v node && ! command -v npm"):
            with self.subTest(command=command):
                self.assertIn(command, runs)
        env = [s.get("env", {}) for s in self.jobs["test"]["steps"]]
        self.assertIn({"PRKS_COMPOSE_SKIP_BUILD": "1"}, env)

    def test_the_upgrade_starts_the_candidate_even_when_it_shares_the_published_version(self):
        step = next(s for s in self.jobs["test"]["steps"] if s["name"] == "Upgrade from the latest published release")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            (root / "ids").write_text("ghcr.io/fooftilly/prks:1.0.0 sha256:candidate\n", encoding="utf-8")
            (bin_dir / "gh").write_text("#!/bin/sh\necho v1.0.0\n", encoding="utf-8")
            (bin_dir / "docker").write_text(
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                "  image) awk -v r=\"$5\" '$1 == r {print $2}' \"$IDS\" ;;\n"
                "  pull) echo \"$2 sha256:published\" > \"$IDS\" ;;\n"
                "  login) cat > /dev/null ;;\n"
                "esac\n", encoding="utf-8")
            for tool in ("gh", "docker"):
                (bin_dir / tool).chmod(0o755)
            check = root / "scripts/release/upgrade_check.sh"
            check.parent.mkdir(parents=True)
            check.write_text('echo "$1 -> $2"\n', encoding="utf-8")
            env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", IDS=str(root / "ids"),
                       IMAGE="ghcr.io/fooftilly/prks", VERSION="1.0.0", MANIFEST="sha256:manifest",
                       CONFIG="sha256:candidate", GH_TOKEN="t", GITHUB_ACTOR="a", GITHUB_REPOSITORY="o/r")
            result = subprocess.run(["bash", "-c", step["run"]], cwd=root, env=env, capture_output=True, text=True,
                                    check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "ghcr.io/fooftilly/prks:1.0.0 -> sha256:candidate")

    def test_sbom_comes_from_the_tested_archive(self):
        steps = self.jobs["test"]["steps"]
        export = next(i for i, s in enumerate(steps) if "sbom-action" in s.get("uses", ""))
        upgrade = next(i for i, s in enumerate(steps) if s["name"] == "Upgrade from the latest published release")
        self.assertGreater(export, upgrade)
        self.assertEqual(steps[export]["with"]["image"], "oci-archive:${{ runner.temp }}/release/prks-image.oci.tar")
        self.assertEqual(steps[export]["with"]["format"], "spdx-json")

    def test_the_image_archive_is_downloaded_once_before_publishing(self):
        downloads = sorted(name for name, job in self.jobs.items() for s in job["steps"]
                           if "download-artifact" in s.get("uses", "") and s["with"]["name"] == "prks-release")
        self.assertEqual(downloads, ["publish", "test"])

    def test_rehearsal_files_expire_after_a_day(self):
        uploads = [s for job in self.jobs.values() for s in job["steps"] if "upload-artifact" in s.get("uses", "")]
        self.assertEqual(len(uploads), 2)
        for upload in uploads:
            with self.subTest(artifact=upload["with"]["name"]):
                self.assertEqual(upload["with"]["retention-days"],
                                 "${{ needs.candidate.outputs.rehearsal == 'true' && 1 || 30 }}")

    def test_verify_checks_the_published_release(self):
        runs = "\n".join(s.get("run", "") for s in self.jobs["verify"]["steps"])
        for command in ('gh attestation verify "oci://$IMAGE@$MANIFEST"',
                        "gh attestation verify prks-runtime.spdx.json",
                        'bash scripts/ci/runtime_smoke.sh "$IMAGE@$MANIFEST"',
                        "sha256sum --check --strict SHA256SUMS",
                        'release.py" published --version "$VERSION" --manifest "$MANIFEST"'):
            with self.subTest(command=command):
                self.assertIn(command, runs)
        self.assertNotIn("--ignore-missing", WORKFLOW.read_text(encoding="utf-8"))
        self.assertEqual(self.jobs["verify"]["steps"][-1]["env"]["SUMS"], "${{ needs.publish.outputs.sums }}")

    def test_the_published_checksums_cover_exactly_the_uploaded_files(self):
        steps = {s["name"]: s.get("run", "") for s in self.jobs["publish"]["steps"]}
        sums = steps["Write the checksums of the published files"]
        self.assertIn('sha256sum -- "prks-$VERSION-source.tar.gz" "prks-$VERSION.tar.gz" image-digest.txt '
                      'prks-runtime.spdx.json > SHA256SUMS', sums)
        create = steps["Create the tag and the GitHub Release with the tested files"]
        self.assertIn('cd "$RUNNER_TEMP/published"', create)
        self.assertIn('"prks-$VERSION-source.tar.gz" "prks-$VERSION.tar.gz" image-digest.txt prks-runtime.spdx.json '
                      "SHA256SUMS", create)

    def test_the_runnable_archive_comes_from_the_built_image_and_is_checked_on_the_tested_one(self):
        build = next(s["run"] for s in self.jobs["build"]["steps"] if "docker build" in s.get("run", ""))
        self.assertLess(build.index("docker build"), build.index('docker cp "$cid:/app/frontend"'))
        self.assertIn("release.py\" runnable --version", build)
        # The copied frontend must not reach SHA256SUMS, which covers the whole release directory.
        self.assertLess(build.index("runnable --version"), build.index('rm -rf "$out/image-frontend"'))
        test = [s.get("run", "") for s in self.jobs["test"]["steps"]]
        load = next(i for i, run in enumerate(test) if "docker load" in run)
        check = next(i for i, run in enumerate(test) if "check-runnable --version" in run)
        self.assertLess(load, check)
        self.assertIn('docker cp "$cid:/app/frontend"', test[check])
        verify = "\n".join(s.get("run", "") for s in self.jobs["verify"]["steps"])
        self.assertIn('gh attestation verify "prks-$VERSION.tar.gz"', verify)

    def test_an_existing_image_tag_with_another_digest_is_refused(self):
        push = next(s["run"] for s in self.jobs["publish"]["steps"] if "skopeo copy" in s.get("run", ""))
        self.assertLess(push.index('skopeo inspect --raw "docker://$IMAGE:$VERSION" > '), push.index("skopeo copy"))
        self.assertIn('[[ "$existing" == "$MANIFEST" ]]', push)
        self.assertIn("manifest unknown|name unknown", push)


if __name__ == "__main__":
    unittest.main()
