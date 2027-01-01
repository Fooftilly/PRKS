from __future__ import annotations

import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import yaml

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.runtime import frontend_inventory  # noqa: E402
from scripts import build_classic_distribution, build_frontend, dependency_gate  # noqa: E402
from scripts.ci.deploy_scope import image_sources  # noqa: E402
from tests.e2e.axe_scan import AXE_JS  # noqa: E402


def _stages(dockerfile: str) -> list[str]:
    return re.split(r"(?m)^FROM ", dockerfile)[1:]


def _git(cwd: Path, *argv: str, stdin: str | None = None) -> str:
    return subprocess.run(
        ["git", *argv], cwd=cwd, check=True, capture_output=True, text=True, input=stdin
    ).stdout


BUILD_OUTPUTS = build_frontend.build_outputs()


class FakeRepo:
    """A temporary checkout with two fake islands and a fake final step."""

    def __init__(self, test: unittest.TestCase) -> None:
        tmp = tempfile.TemporaryDirectory()
        test.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.islands = (
            build_frontend.Island("one", "tools/one", ("frontend/vendor/one", "frontend/js/one.js")),
            build_frontend.Island("two", "tools/two", ("frontend/vendor/two",)),
        )
        self.builds: list[str] = []
        self.version = {"one": "1", "two": "1"}
        for island in self.islands:
            self.write(f"{island.directory}/package-lock.json", "{}")
        self.write("scripts/build_frontend.py", "procedure")
        self.write(build_frontend.SW_SOURCE, build_frontend.SW_REVISION_PLACEHOLDER + "\n")
        for patcher in (
            mock.patch.object(build_frontend, "ISLANDS", self.islands),
            mock.patch.object(build_frontend, "run_island_build", side_effect=self._build),
            mock.patch.object(build_frontend, "node_version", return_value="v24.22.3"),
            mock.patch.object(build_frontend, "final_outputs", side_effect=self._final),
            mock.patch.object(
                dependency_gate, "run_artifact_gate", return_value=dependency_gate.GateResult(ok=True)
            ),
            mock.patch.object(build_frontend, "FINAL_INPUTS", (build_frontend.SW_SOURCE, "scripts/build_frontend.py")),
        ):
            patcher.start()
            test.addCleanup(patcher.stop)

    def write(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def _build(self, root: Path, island: build_frontend.Island, npm: str) -> None:
        for rel in island.outputs:
            assert not (root / rel).exists(), f"{rel} was not removed before the build"
        self.builds.append(island.name)
        self.write(f"frontend/vendor/{island.name}/lib.js", f"{island.name} {self.version[island.name]}")
        self.write(f"frontend/vendor/{island.name}/VERSION", self.version[island.name] + "\n")
        if island.name == "one":
            self.write("frontend/js/one.js", "bridge")

    def _final(self, root: Path) -> dict[str, str]:
        assets = "".join(sorted(p.read_text() for p in (root / "frontend/vendor").rglob("lib.js")))
        source = (root / build_frontend.SW_SOURCE).read_text(encoding="utf-8")
        return {
            build_frontend.MANIFEST: json.dumps({"assets": assets}) + "\n",
            build_frontend.SW_OUTPUT: build_frontend.render_service_worker(source, "0123456789ab")
            + f"// {assets}\n",
        }

    def build(self, *, clean: bool = False) -> list[str]:
        return build_frontend.build(self.root, self.islands, "npm", "node", clean=clean)

    def check(self) -> list[str]:
        return build_frontend.check(self.root)


class IncrementalBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = FakeRepo(self)

    def test_a_build_that_skips_a_declared_output_fails(self) -> None:
        original = self.repo._build

        def without_bridge(root: Path, island: build_frontend.Island, npm: str) -> None:
            original(root, island, npm)
            (root / "frontend/js/one.js").unlink(missing_ok=True)

        with mock.patch.object(build_frontend, "run_island_build", side_effect=without_bridge):
            with self.assertRaisesRegex(build_frontend.BuildError, "missing: frontend/js/one.js"):
                self.repo.build()
        self.assertIn("missing: island one was not built", self.repo.check())

    def test_a_raw_vendor_change_makes_the_final_step_stale(self) -> None:
        self.repo.write("frontend/vendor/csl/VERSION", "1\n")
        self.repo.build()
        self.assertEqual(self.repo.check(), [])
        self.repo.write("frontend/vendor/csl/VERSION", "2\n")
        fingerprint = build_frontend.final_inputs(self.repo.root)
        self.assertTrue(any(line.startswith("stale: the final-step inputs") for line in self.repo.check()))
        self.assertEqual(self.repo.build(), [])
        self.assertEqual(self.repo.check(), [])
        self.assertEqual(build_frontend.final_inputs(self.repo.root), fingerprint)

    def test_a_stamp_without_island_records_is_refused(self) -> None:
        self.repo.build()
        stamp = json.loads((self.repo.root / build_frontend.STAMP).read_text(encoding="utf-8"))
        stamp["islands"] = []
        (self.repo.root / build_frontend.STAMP).write_text(json.dumps(stamp), encoding="utf-8")
        self.assertEqual(self.repo.check(), [f"changed: {build_frontend.STAMP} is not a frontend build stamp"])
        self.assertEqual(self.repo.build(), ["one", "two"])

    def test_clean_checkout_builds_every_island_and_checks_clean(self) -> None:
        self.assertEqual(self.repo.check(), [f"missing: {build_frontend.STAMP} (no complete frontend build)"])
        self.assertEqual(self.repo.build(), ["one", "two"])
        self.assertEqual(self.repo.check(), [])

    def test_unchanged_inputs_skip_every_island(self) -> None:
        self.repo.build()
        self.assertEqual(self.repo.build(), [])
        self.assertEqual(self.repo.builds, ["one", "two"])

    def test_identical_inputs_give_identical_outputs(self) -> None:
        self.repo.build()
        first = (self.repo.root / build_frontend.STAMP).read_bytes()
        self.repo.build(clean=True)
        self.assertEqual((self.repo.root / build_frontend.STAMP).read_bytes(), first)

    def test_files_of_a_package_that_an_island_dropped_are_deleted(self) -> None:
        self.repo.build()
        stamp_path = self.repo.root / build_frontend.STAMP
        stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
        self.repo.write("frontend/vendor/retired/lib/a.js", "old")
        self.repo.write("frontend/vendor/retired/mine.js", "not from the build")
        self.repo.write("outside.js", "not in the frontend")
        stamp["islands"]["two"]["files"].update({
            "frontend/vendor/retired/lib/a.js": "x", "frontend/vendor/gone/b.js": "x", "frontend/../outside.js": "x"})
        stamp_path.write_text(json.dumps(stamp), encoding="utf-8")
        self.repo.write("tools/two/package-lock.json", '{"v": 2}')
        self.repo.version["two"] = "2"
        self.assertEqual(self.repo.build(), ["two"])
        self.assertFalse((self.repo.root / "frontend/vendor/retired/lib").exists())
        self.assertTrue((self.repo.root / "frontend/vendor/retired/mine.js").exists())
        self.assertTrue((self.repo.root / "outside.js").exists())

    def test_an_input_change_rebuilds_only_its_island(self) -> None:
        self.repo.build()
        self.repo.write("tools/two/package-lock.json", '{"v": 2}')
        self.repo.version["two"] = "2"
        self.assertIn("stale: the inputs of island two changed after the build", self.repo.check())
        self.assertEqual(self.repo.build(), ["two"])
        self.assertEqual(self.repo.check(), [])
        self.assertIn("two 2", (self.repo.root / build_frontend.SW_OUTPUT).read_text(encoding="utf-8"))

    def test_the_build_procedure_is_an_input_of_every_island(self) -> None:
        self.repo.build()
        self.repo.write("scripts/build_frontend.py", "new procedure")
        self.assertEqual(self.repo.build(), ["one", "two"])

    def test_another_node_version_rebuilds(self) -> None:
        self.repo.build()
        with mock.patch.object(build_frontend, "node_version", return_value="v24.30.0"):
            self.assertEqual(self.repo.build(), ["one", "two"])

    def test_local_tool_output_is_not_an_input(self) -> None:
        self.repo.build()
        for rel in ("tools/one/node_modules/x/index.js", "tools/one/.thing-build/out.js", "tools/one/debug.log"):
            self.repo.write(rel, "noise")
        self.assertEqual(self.repo.check(), [])

    def test_service_worker_source_change_needs_a_new_worker(self) -> None:
        self.repo.build()
        self.repo.write(build_frontend.SW_SOURCE, build_frontend.SW_REVISION_PLACEHOLDER + "\n// new\n")
        self.assertTrue(any(line.startswith("stale: ") for line in self.repo.check()))
        self.assertEqual(self.repo.build(), [])
        self.assertIn("// new", (self.repo.root / build_frontend.SW_OUTPUT).read_text(encoding="utf-8"))
        self.assertEqual(self.repo.check(), [])

    def test_failed_island_build_leaves_the_build_invalid(self) -> None:
        self.repo.build()
        self.repo.write("tools/one/package-lock.json", '{"v": 2}')

        def fail(root: Path, island, npm: str) -> None:
            self.repo.write("frontend/vendor/one/partial.js", "half")
            raise subprocess.CalledProcessError(1, ["npm", "ci"])

        with (
            mock.patch.object(build_frontend, "run_island_build", side_effect=fail),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            self.repo.build()
        problems = self.repo.check()
        self.assertIn("missing: island one was not built", problems)


class CheckTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = FakeRepo(self)
        self.repo.build()

    def test_tampered_missing_and_extra_outputs_fail(self) -> None:
        cases = {
            "changed: frontend/vendor/one/lib.js": lambda: self.repo.write("frontend/vendor/one/lib.js", "evil"),
            "missing: frontend/js/one.js": lambda: (self.repo.root / "frontend/js/one.js").unlink(),
            "extra: frontend/vendor/two/stray.map": lambda: self.repo.write("frontend/vendor/two/stray.map", "x"),
        }
        for want, damage in cases.items():
            with self.subTest(want=want):
                self.repo.build(clean=True)
                damage()
                self.assertIn(want, self.repo.check())
                self.repo.builds.clear()
                self.repo.build()
                self.assertEqual(self.repo.check(), [])

    def test_edited_service_worker_or_manifest_fails(self) -> None:
        for rel in build_frontend.FINAL_OUTPUTS:
            with self.subTest(rel=rel):
                self.repo.build()
                self.repo.write(rel, "edited")
                self.assertIn(f"changed: {rel} does not match the built assets", self.repo.check())

    def test_unreadable_stamp_counts_as_missing(self) -> None:
        self.repo.write(build_frontend.STAMP, "{not json")
        self.assertEqual(self.repo.check(), [f"missing: {build_frontend.STAMP} (no complete frontend build)"])

    def test_artifact_gate_failure_fails_the_check(self) -> None:
        result = dependency_gate.GateResult(ok=True)
        result.fail("vendor_sha_mismatch", "dompurify sha differs")
        with mock.patch.object(dependency_gate, "run_artifact_gate", return_value=result):
            self.assertEqual(self.repo.check(), ["artifact gate: dompurify sha differs"])

    def test_check_cli_names_the_build_command(self) -> None:
        self.repo.write("frontend/vendor/one/lib.js", "evil")
        err = io.StringIO()
        with mock.patch("sys.stderr", err):
            self.assertEqual(build_frontend.main(["--root", str(self.repo.root), "--check"]), 1)
        self.assertIn("changed: frontend/vendor/one/lib.js", err.getvalue())
        self.assertIn("python scripts/build_frontend.py", err.getvalue())


class ServerStartTests(unittest.TestCase):
    """``prks_app.py`` refuses to serve a frontend build that does not match the checkout."""

    def setUp(self) -> None:
        self.repo = FakeRepo(self)
        patcher = mock.patch("backend.web.app.FRONTEND_DIR", str(self.repo.root / "frontend"))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _refusal(self) -> str | None:
        import prks_app

        err = io.StringIO()
        with mock.patch("sys.stderr", err):
            try:
                prks_app.refuse_unbuilt_frontend()
            except SystemExit as exit_:
                self.assertEqual(exit_.code, 2)
                return err.getvalue()
        return None

    def test_a_current_build_serves(self) -> None:
        self.repo.build()
        self.assertIsNone(self._refusal())

    def test_a_checkout_with_changed_sources_is_refused(self) -> None:
        self.repo.build()
        self.repo.write("tools/two/package-lock.json", '{"changed": true}')
        refusal = self._refusal() or ""
        self.assertIn("stale: the inputs of island two changed after the build", refusal)
        self.assertIn("python scripts/build_frontend.py", refusal)

    def test_a_partial_island_build_is_refused(self) -> None:
        build_frontend.build(self.repo.root, self.repo.islands[:1], "npm", "node", clean=False)
        self.assertIn("missing: island two was not built", self._refusal() or "")

    def test_a_checkout_without_a_stamp_is_refused(self) -> None:
        self.repo.build()
        (self.repo.root / build_frontend.STAMP).unlink()
        self.assertIn(f"missing: {build_frontend.STAMP}", self._refusal() or "")

    def test_a_build_that_fails_the_artifact_gate_is_refused(self) -> None:
        self.repo.build()
        self.repo.version["one"] = "2"
        self.repo.write("tools/one/package-lock.json", '{"v": 2}')
        refused = dependency_gate.GateResult(ok=True)
        refused.fail("vendor_sha_mismatch", "one sha differs")
        with mock.patch.object(dependency_gate, "run_artifact_gate", return_value=refused):
            with self.assertRaisesRegex(build_frontend.BuildError, "one sha differs"):
                self.repo.build()
        self.assertIn("missing: the final step (manifest, service worker, artifact gate) did not pass",
                      self._refusal() or "")

    def test_a_runtime_without_build_tooling_or_inventory_is_refused(self) -> None:
        (self.repo.root / "scripts/build_frontend.py").unlink()
        self.repo.write("frontend/index.html", "shell")
        with mock.patch.dict(sys.modules, {"scripts.build_frontend": None}):
            refusal = self._refusal() or ""
        self.assertIn(f"missing: frontend/{frontend_inventory.INVENTORY} (restore the complete distribution)", refusal)

    def test_a_distribution_is_served_by_its_inventory_alone(self) -> None:
        frontend = self.repo.root / "frontend"
        for rel, text in {"index.html": "shell", "sw.js": "worker", "js/prks-classic-head.bundle.js": "head"}.items():
            self.repo.write(f"frontend/{rel}", text)
        frontend_inventory.write(frontend)
        self.assertIsNone(self._refusal())
        (frontend / "js/prks-classic-head.bundle.js").unlink()
        self.assertIn("missing: js/prks-classic-head.bundle.js", self._refusal() or "")


class DistributionSourceTests(unittest.TestCase):
    """A distribution is packaged only from a valid, complete source build."""

    def setUp(self) -> None:
        self.repo = FakeRepo(self)
        self.repo.write("frontend/index.html", "shell")
        self.output = self.repo.root / "dist"

    def _package(self) -> None:
        build_classic_distribution.build_distribution(self.repo.root, self.output, bundles=False)

    def test_a_valid_build_is_packaged_with_its_inventory(self) -> None:
        self.repo.build()
        self._package()
        self.assertEqual(frontend_inventory.problems(self.output), [])
        self.assertIn("js/one.js", frontend_inventory.files(self.output))

    def test_unbuilt_stale_and_incomplete_sources_are_refused(self) -> None:
        cases = {
            f"missing: {build_frontend.STAMP}": lambda: None,
            "stale: the inputs of island two changed after the build": lambda: (
                self.repo.build(), self.repo.write("tools/two/package-lock.json", '{"v": 2}')),
            "missing: frontend/js/one.js": lambda: (
                self.repo.build(), (self.repo.root / "frontend/js/one.js").unlink()),
        }
        for want, prepare in cases.items():
            with self.subTest(want=want):
                prepare()
                with self.assertRaisesRegex(ValueError, re.escape(want)):
                    self._package()
                self.assertFalse(self.output.exists())


class TrackedFileGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = FakeRepo(self)
        self.repo.write(".gitignore", "/.frontend-build.json\n/frontend/sw.js\n/frontend/vendor/\n/frontend/js/one.js\n")
        for argv in (["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]):
            subprocess.run(["git", *argv], cwd=self.repo.root, check=True)

    def _main(self) -> tuple[int, str]:
        out = io.StringIO()
        with (
            mock.patch.object(build_frontend.shutil, "which", return_value="/usr/bin/tool"),
            mock.patch("sys.stdout", out),
            mock.patch("sys.stderr", out),
        ):
            return build_frontend.main(["--root", str(self.repo.root)]), out.getvalue()

    def test_build_of_ignored_outputs_leaves_git_clean(self) -> None:
        rc, out = self._main()
        self.assertEqual(rc, 0, out)
        self.assertEqual(_git(self.repo.root, "status", "--porcelain"), "")

    def test_a_dropped_output_that_git_no_longer_ignores_is_deleted_without_an_error(self) -> None:
        self.assertEqual(self._main()[0], 0)
        self.repo.write("frontend/retired/a.js", "old")
        self.repo.write("frontend/retired/mine.js", "not from the build")
        stamp_path = self.repo.root / build_frontend.STAMP
        stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
        stamp["islands"]["two"]["files"]["frontend/retired/a.js"] = "x"
        stamp_path.write_text(json.dumps(stamp), encoding="utf-8")
        rc, out = self._main()
        self.assertEqual(rc, 0, out)
        self.assertEqual(_git(self.repo.root, "status", "--porcelain", "-uall"), "?? frontend/retired/mine.js\n")

    def test_build_that_writes_a_tracked_file_fails(self) -> None:
        def touch_source(root: Path, island, npm: str) -> None:
            self.repo._build(root, island, npm)
            self.repo.write("tools/one/package-lock.json", "rewritten")

        with mock.patch.object(build_frontend, "run_island_build", side_effect=touch_source):
            rc, out = self._main()
        self.assertEqual(rc, 1)
        self.assertIn("tools/one/package-lock.json", out)

    def test_build_output_that_git_does_not_ignore_fails(self) -> None:
        (self.repo.root / ".gitignore").write_text("/.frontend-build.json\n/frontend/sw.js\n/frontend/vendor/\n")
        subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "drop rule"],
            cwd=self.repo.root, check=True,
        )
        rc, out = self._main()
        self.assertEqual(rc, 1)
        self.assertIn("frontend/js/one.js", out)


class ServiceWorkerRenderTests(unittest.TestCase):
    def test_revision_replaces_the_one_placeholder(self) -> None:
        source = "a\n" + build_frontend.SW_REVISION_PLACEHOLDER + "\nb\n"
        rendered = build_frontend.render_service_worker(source, "0123456789ab")
        self.assertTrue(rendered.startswith(build_frontend.SW_HEADER))
        self.assertIn("const DEPENDENCY_REVISION = '0123456789ab';", rendered)
        self.assertNotIn("__PRKS_DEPENDENCY_REVISION__", rendered)

    def test_missing_or_repeated_placeholder_or_bad_revision_fails(self) -> None:
        for source, revision in (
            ("const DEPENDENCY_REVISION = '0123456789ab';", "0123456789ab"),
            (build_frontend.SW_REVISION_PLACEHOLDER * 2, "0123456789ab"),
            (build_frontend.SW_REVISION_PLACEHOLDER, "nothex"),
        ):
            with self.subTest(source=source, revision=revision), self.assertRaises(build_frontend.BuildError):
                build_frontend.render_service_worker(source, revision)

    def test_live_source_passes_the_source_gate(self) -> None:
        result = dependency_gate.validate_sw_source(ROOT)
        self.assertTrue(result.ok, result.issues)


class NpmStepTests(unittest.TestCase):
    def test_npm_ci_never_runs_lifecycle_scripts(self) -> None:
        calls: list[list[str]] = []
        with (
            mock.patch.object(build_frontend.subprocess, "run", side_effect=lambda argv, **_: calls.append(argv)),
            mock.patch("builtins.print"),
        ):
            for island in build_frontend.ISLANDS:
                calls.clear()
                build_frontend.run_island_build(ROOT, island, "npm")
                self.assertEqual(calls[0][:2], ["npm", "ci"])
                self.assertIn("--ignore-scripts", calls[0])
                self.assertEqual(any("guard" in argv for argv in calls), island.name == "pdf-viewer")

    def test_pinned_node_is_the_dockerfile_toolchain(self) -> None:
        version = build_frontend.pinned_node_version(ROOT)
        self.assertRegex(version, r"\A24\.\d+\.\d+\Z")
        self.assertIn(f"FROM node:{version}-", (ROOT / "Dockerfile").read_text(encoding="utf-8"))


class SourceControlBoundaryTests(unittest.TestCase):
    """Build outputs stay out of Git; hand-written inputs stay in it."""

    def _ignore_block(self, rel: str) -> set[str]:
        lines = (ROOT / rel).read_text(encoding="utf-8").splitlines()
        start = next(i for i, line in enumerate(lines) if "Frontend build outputs" in line)
        block = []
        for line in lines[start + 1 :]:
            if not line.strip():
                break
            if not line.startswith("#"):
                block.append(line.strip().lstrip("/").rstrip("/"))
        return set(block)

    def test_ignore_rules_name_exactly_the_build_outputs(self) -> None:
        self.assertEqual(self._ignore_block(".gitignore"), set(BUILD_OUTPUTS))
        self.assertEqual(self._ignore_block(".dockerignore"), set(BUILD_OUTPUTS))

    def test_build_outputs_cover_the_stamp_final_outputs_and_every_island(self) -> None:
        self.assertIn(build_frontend.STAMP, BUILD_OUTPUTS)
        for rel in build_frontend.FINAL_OUTPUTS:
            self.assertIn(rel, BUILD_OUTPUTS)
        for island in build_frontend.ISLANDS:
            self.assertLessEqual(set(island.outputs), set(BUILD_OUTPUTS))
        out = subprocess.run(
            [sys.executable, "scripts/build_frontend.py", "--outputs"],
            cwd=ROOT, check=True, capture_output=True, text=True,
        ).stdout
        self.assertEqual(tuple(out.splitlines()), BUILD_OUTPUTS)

    def test_lint_skips_build_outputs(self) -> None:
        config = (ROOT / "eslint.config.mjs").read_text(encoding="utf-8")
        for rel in (build_frontend.SW_OUTPUT, *build_frontend.FRONTEND_APP_JS, "frontend/vendor/**", "frontend/vue/**"):
            self.assertIn(f'"{rel}",', config)

    def test_no_build_output_is_tracked(self) -> None:
        self.assertEqual(_git(ROOT, "ls-files", "--", *BUILD_OUTPUTS), "")

    def test_git_ignores_every_build_output_file(self) -> None:
        probes = [rel if "." in Path(rel).name else f"{rel}/probe.js" for rel in BUILD_OUTPUTS]
        ignored = _git(ROOT, "check-ignore", "--no-index", "--stdin", stdin="\n".join(probes) + "\n").splitlines()
        self.assertEqual(sorted(ignored), sorted(probes))

    def test_hand_written_frontend_inputs_stay_tracked(self) -> None:
        tracked = set(_git(ROOT, "ls-files", "--", "frontend", "frontend-app", "tools").splitlines())
        for rel in (
            build_frontend.SW_SOURCE,
            "frontend/index.html",
            "frontend/vendor/csl/VERSION",
            "frontend/vendor/inter/InterVariable.woff2",
            "frontend-app/THIRD_PARTY_LICENSES.md",
            "frontend-app/package-lock.json",
            "tools/pdf-viewer/licenses/pdfium-runtime-LICENSE",
            "frontend-app/src/api/generated/openapi.ts",
        ):
            self.assertIn(rel, tracked)
        vendor = {rel.split("/")[2] for rel in tracked if rel.startswith("frontend/vendor/")}
        self.assertEqual(vendor, {"csl", "inter"})

    def test_islands_own_every_npm_vendor_folder(self) -> None:
        owned = {out for island in build_frontend.ISLANDS for out in island.outputs}
        self.assertEqual(
            {rel for rel in owned if rel.startswith("frontend/vendor/")},
            {f"frontend/vendor/{name}" for name in (
                "dompurify", "katex", "lucide", "citeproc", "idb", "swagger-ui",
                "barcode-detector",
                "mediabunny", "openseadragon",
                "cytoscape", "prks-pdf-viewer",
            )},
        )

    def test_island_builds_read_nothing_outside_their_directory(self) -> None:
        # The stamp hashes only the island directory; a build input elsewhere would go unseen.
        escaping = re.compile(r"""(?:from|import)\s*\(?\s*['"](\.\./)+(frontend|tools|scripts|docs)/""")
        found = []
        for path in (ROOT / "frontend-app" / "src").rglob("*.ts"):
            if ".test." in path.name or "test-support" in path.parts or path.name.endswith(".fixtures.ts"):
                continue
            if escaping.search(path.read_text(encoding="utf-8")):
                found.append(path.relative_to(ROOT).as_posix())
        self.assertEqual(found, [])


class CIFrontendBuildTests(unittest.TestCase):
    """CI builds the frontend once per input digest and checks every restored copy."""

    ACTION = ROOT / ".github/actions/frontend-build/action.yml"
    USERS = {
        "test-gate.yml": ("unit-api-contract", "postgres-helpers-shards"),
        "sonarcloud.yml": ("vitest-coverage",),
        "mutation-testing.yml": ("mutation",),
        "static-analysis.yml": ("vue",),
        "e2e-gate.yml": ("frontend-build", "e2e", "e2e-pointer"),
        "e2e-classic-distribution-gate.yml": (
            "frontend-build", "worker-upgrade-rollback", "packaged-frontend", "packaged-smoke",
        ),
        "cross-browser-smoke.yml": ("browser-portability",),
        "performance-benchmarks.yml": ("benchmarks",),
        "e2e-coverage-map.yml": ("record",),
        "formal-dafny.yml": ("verify",),
        "schemathesis-readonly.yml": ("publishers-get",),
        "schemathesis-mutations.yml": ("mutations",),
    }

    def test_the_cache_key_is_the_input_digest_and_a_restored_build_is_checked(self) -> None:
        action = yaml.safe_load(self.ACTION.read_text(encoding="utf-8"))
        steps = action["runs"]["steps"]
        key = next(step for step in steps if step.get("id") == "key")["run"]
        for flag in ("--fingerprint", "--node-version", "--outputs"):
            self.assertIn(f"python scripts/build_frontend.py {flag}", key)
        self.assertIn(f'echo "{AXE_JS.relative_to(ROOT).as_posix()}"', key)
        restore = next(step for step in steps if step.get("id") == "restore")
        self.assertEqual(restore["with"]["key"], "frontend-build-v1-${{ steps.key.outputs.fingerprint }}")
        check = next(step for step in steps if step.get("id") == "restored")
        self.assertEqual(check["if"], "steps.restore.outputs.cache-hit == 'true'")
        self.assertIn("python scripts/build_frontend.py --check", check["run"])
        build = next(step for step in steps if "--clean" in step.get("run", ""))
        self.assertEqual(build["if"], "steps.restored.outputs.valid != 'true'")
        node = next(step for step in steps if "actions/setup-node" in step.get("uses", ""))
        self.assertEqual(node["with"]["node-version"], "${{ steps.key.outputs.node }}")

    def test_every_job_that_serves_or_reads_the_frontend_builds_it(self) -> None:
        for workflow, jobs in self.USERS.items():
            parsed = yaml.safe_load((ROOT / ".github/workflows" / workflow).read_text(encoding="utf-8"))
            for job in jobs:
                with self.subTest(workflow=workflow, job=job):
                    uses = [step.get("uses") for step in parsed["jobs"][job]["steps"]]
                    self.assertIn("./.github/actions/frontend-build", uses)

    def test_the_e2e_gate_builds_beside_the_plan_and_before_the_browsers(self) -> None:
        jobs = yaml.safe_load((ROOT / ".github/workflows/e2e-gate.yml").read_text(encoding="utf-8"))["jobs"]
        self.assertEqual(jobs["frontend-build"]["needs"], "review-gate")
        for consumer in ("e2e", "e2e-pointer"):
            with self.subTest(job=consumer):
                self.assertIn("needs.frontend-build.result == 'success'", jobs[consumer]["if"])

    def test_no_workflow_compares_a_build_with_git(self) -> None:
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            text = path.read_text(encoding="utf-8")
            with self.subTest(workflow=path.name):
                self.assertNotIn("git diff --exit-code -- frontend/vue", text)
                self.assertNotIn("npm run build --prefix frontend-app", text)


class CheckoutLineEndingTests(unittest.TestCase):
    TREES = ("frontend", "frontend-app", "tools")

    def test_build_trees_check_out_with_committed_bytes(self) -> None:
        files = _git(ROOT, "ls-files", "-z", "--", *self.TREES)
        # The paths go on stdin: as arguments they pass the Windows command-line limit.
        attrs = _git(ROOT, "check-attr", "--stdin", "-z", "text", "eol", stdin=files).split("\0")
        found: dict[str, dict[str, str]] = {}
        for path, name, value in zip(attrs[0::3], attrs[1::3], attrs[2::3]):
            found.setdefault(path, {})[name] = value
        loose = [path for path, attr in found.items() if attr["text"] != "unset" and attr["eol"] != "lf"]
        self.assertEqual(loose, [])

    def test_autocrlf_clone_keeps_lf_inputs_and_binaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            source, clone = Path(tmp) / "source", Path(tmp) / "clone"
            committed = {
                "frontend/sw.source.js": b"const a = 1;\n",
                "frontend-app/THIRD_PARTY_LICENSES.md": b"# Notices\n",
                "tools/pdf-viewer/package-lock.json": b"{}\n",
                "frontend/vendor/inter/InterVariable.woff2": b"wOF2\r\n\x01",
                "tests/browser/assets/text-like.pdf": b"%PDF-1.4\r\n%%EOF\n",
            }
            for rel, data in {**committed, ".gitattributes": (ROOT / ".gitattributes").read_bytes()}.items():
                (source / rel).parent.mkdir(parents=True, exist_ok=True)
                (source / rel).write_bytes(data)
            _git(source.parent, "init", "-q", str(source))
            _git(source, "add", "-A")
            _git(source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
            _git(Path(tmp), "-c", "core.autocrlf=true", "clone", "-q", "-c", "core.autocrlf=true", str(source), str(clone))
            for rel, data in committed.items():
                self.assertEqual((clone / rel).read_bytes(), data, rel)


class DockerfileFrontendBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        self.stages = _stages(self.dockerfile)

    def test_builder_builds_clean_before_classic_bundling(self) -> None:
        builder = next(stage for stage in self.stages if " AS frontend-builder" in stage.splitlines()[0])
        self.assertLess(
            builder.index("RUN python scripts/build_frontend.py --clean"),
            builder.index("scripts.build_classic_distribution"),
        )
        for source in ("frontend-app", "tools", "scripts/build_frontend.py", "scripts/dependency_gate.py"):
            self.assertIn(source, image_sources(self.dockerfile))

    def test_builder_has_every_module_the_build_scripts_import(self) -> None:
        builder = next(stage for stage in self.stages if " AS frontend-builder" in stage.splitlines()[0])
        with tempfile.TemporaryDirectory() as folder:
            context = Path(folder)
            modules = [rel for rel in image_sources(builder) if rel.endswith(".py")]
            for rel in modules:
                (context / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / rel, context / rel)
            for script in ("scripts/build_frontend.py", "scripts/build_classic_distribution.py"):
                with self.subTest(script=script):
                    run = subprocess.run(
                        [sys.executable, "-m", script.removesuffix(".py").replace("/", "."), "--help"],
                        cwd=context, capture_output=True, text=True, timeout=60)
                    self.assertEqual(run.returncode, 0, run.stderr)

    def test_runtime_stage_has_no_node(self) -> None:
        runtime = self.stages[-1]
        self.assertNotIn("node-toolchain", runtime)
        self.assertNotIn("npm", runtime)
        self.assertIn("COPY --from=frontend-builder /build/dist/frontend ./frontend", runtime)

    def test_build_context_carries_sources_but_not_node_modules(self) -> None:
        ignored = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        self.assertIn("**/node_modules", ignored)
        self.assertNotIn("frontend-app/", ignored)
        self.assertNotIn("tools/", ignored)


if __name__ == "__main__":
    unittest.main()
