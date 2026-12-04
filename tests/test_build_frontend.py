from __future__ import annotations

import io
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts import build_frontend, dependency_gate  # noqa: E402
from scripts.ci.deploy_scope import image_sources  # noqa: E402


def _stages(dockerfile: str) -> list[str]:
    return re.split(r"(?m)^FROM ", dockerfile)[1:]


class BuildFrontendTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.island = build_frontend.Island("demo", "tools/demo", ("frontend/vendor/demo", "frontend/js/demo.js"))
        self._write("frontend/vendor/demo/demo.min.js", "lib")
        self._write("frontend/vendor/demo/VERSION", "1.0.0\n")
        self._write("frontend/js/demo.js", "model")
        for rel in build_frontend.SHARED_OUTPUTS:
            self._write(rel, rel)

    def _write(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def _run(self, fake_build) -> int:
        with (
            mock.patch.object(build_frontend, "ISLANDS", (self.island,)),
            mock.patch.object(build_frontend, "build", side_effect=fake_build),
            mock.patch.object(build_frontend.shutil, "which", return_value="/usr/bin/npm"),
        ):
            return build_frontend.main(["--root", str(self.root)])

    def _rebuild(self, *, lib: str = "lib", extra: bool = False, skip_version: bool = False):
        def fake(root: Path, island, npm: str) -> None:
            self.assertFalse((root / "frontend/vendor/demo").exists())
            self.assertFalse((root / "frontend/js/demo.js").exists())
            self._write("frontend/vendor/demo/demo.min.js", lib)
            if not skip_version:
                self._write("frontend/vendor/demo/VERSION", "1.0.0\n")
            self._write("frontend/js/demo.js", "model")
            if extra:
                self._write("frontend/vendor/demo/stray.map", "map")

        return fake

    def test_identical_rebuild_passes(self) -> None:
        self.assertEqual(self._run(self._rebuild()), 0)

    def test_changed_missing_or_extra_output_fails(self) -> None:
        cases = {
            "changed: frontend/vendor/demo/demo.min.js": {"lib": "other"},
            "missing: frontend/vendor/demo/VERSION": {"skip_version": True},
            "extra: frontend/vendor/demo/stray.map": {"extra": True},
        }
        for want, kwargs in cases.items():
            with self.subTest(want=want), mock.patch("sys.stderr") as stderr:
                self.setUp()
                self._write("frontend/vendor/demo/demo.min.js", "uncommitted work")
                before = build_frontend.snapshot(self.root, (self.island,))
                self.assertEqual(self._run(self._rebuild(**kwargs)), 1)
                written = "".join(call.args[0] for call in stderr.write.call_args_list)
                self.assertIn(want, written)
                self.assertEqual(build_frontend.snapshot(self.root, (self.island,)), before)

    def test_shared_output_drift_fails(self) -> None:
        def fake(root: Path, island, npm: str) -> None:
            self._rebuild()(root, island, npm)
            self._write("frontend/sw.js", "const DEPENDENCY_REVISION = 'new';")

        with mock.patch("sys.stderr"):
            self.assertEqual(self._run(fake), 1)
        self.assertEqual((self.root / "frontend/sw.js").read_text(encoding="utf-8"), "frontend/sw.js")

    def test_failed_build_restores_the_previous_outputs(self) -> None:
        before = build_frontend.snapshot(self.root, (self.island,))

        def fail(root: Path, island, npm: str) -> None:
            self._write("frontend/vendor/demo/partial.js", "half")
            raise build_frontend.subprocess.CalledProcessError(1, ["npm", "ci"])

        with self.assertRaises(build_frontend.subprocess.CalledProcessError):
            self._run(fail)
        self.assertEqual(build_frontend.snapshot(self.root, (self.island,)), before)

    def test_npm_ci_runs_lifecycle_scripts_only_where_declared(self) -> None:
        calls: list[list[str]] = []
        with (
            mock.patch.object(build_frontend.subprocess, "run", side_effect=lambda argv, **_: calls.append(argv)),
            mock.patch("builtins.print"),
        ):
            for island in build_frontend.ISLANDS:
                calls.clear()
                build_frontend.build(self.root, island, "npm")
                self.assertEqual(calls[0][:2], ["npm", "ci"])
                self.assertEqual("--ignore-scripts" not in calls[0], island.name == "pdf-viewer")
                self.assertEqual(any("guard" in argv for argv in calls), island.name == "pdf-viewer")

    def test_islands_own_every_committed_vendor_folder_except_raw_vendors(self) -> None:
        owned = {out for island in build_frontend.ISLANDS for out in island.outputs}
        vendor = {
            f"frontend/vendor/{path.name}" for path in (ROOT / "frontend" / "vendor").iterdir() if path.is_dir()
        }
        self.assertEqual(vendor - owned, {"frontend/vendor/csl", "frontend/vendor/inter"})
        for rel in owned:
            self.assertTrue((ROOT / rel).exists(), rel)


class WriteModeTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.island = build_frontend.Island("demo", "tools/demo", ("frontend/vendor/demo",))
        for rel in ("frontend/vendor/demo/demo.min.js", "tools/demo/package.json", *build_frontend.SHARED_OUTPUTS):
            self._write(rel, "old")
        for argv in (["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]):
            subprocess.run(["git", *argv], cwd=self.root, check=True)

    def _write(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def _run(self, *touch: str) -> tuple[int, str]:
        def fake(root: Path, island, npm: str) -> None:
            for rel in ("frontend/vendor/demo/demo.min.js", *touch):
                self._write(rel, "new")

        gate = mock.Mock(returncode=0)
        out = io.StringIO()
        real_run = subprocess.run
        with (
            mock.patch.object(build_frontend, "ISLANDS", (self.island,)),
            mock.patch.object(build_frontend, "build", side_effect=fake),
            mock.patch.object(build_frontend.shutil, "which", return_value="/usr/bin/npm"),
            mock.patch.object(
                build_frontend.subprocess, "run",
                side_effect=lambda argv, **kw: gate if "dependency_gate.py" in argv[1] else real_run(argv, **kw),
            ),
            mock.patch("sys.stdout", out),
            mock.patch("sys.stderr", out),
        ):
            rc = build_frontend.main(["--root", str(self.root), "--write"])
        return rc, out.getvalue()

    def test_keeps_new_outputs_and_lists_them(self) -> None:
        rc, out = self._run("frontend/sw.js")
        self.assertEqual(rc, 0)
        self.assertIn("rebuilt: frontend/vendor/demo/demo.min.js", out)
        self.assertIn("rebuilt: frontend/sw.js", out)
        self.assertEqual((self.root / "frontend/vendor/demo/demo.min.js").read_text(encoding="utf-8"), "new")

    def test_change_outside_declared_outputs_fails(self) -> None:
        rc, out = self._run("tools/demo/package.json")
        self.assertEqual(rc, 1)
        self.assertIn("tools/demo/package.json", out)


class CheckoutLineEndingTests(unittest.TestCase):
    TREES = ("frontend", "frontend-app", "tools")

    def _git(self, cwd: Path, *argv: str, stdin: str | None = None) -> str:
        return subprocess.run(
            ["git", *argv], cwd=cwd, check=True, capture_output=True, text=True, input=stdin
        ).stdout

    def test_build_trees_check_out_with_committed_bytes(self) -> None:
        files = self._git(ROOT, "ls-files", "-z", "--", *self.TREES)
        # The paths go on stdin: as arguments they pass the Windows command-line limit.
        attrs = self._git(ROOT, "check-attr", "--stdin", "-z", "text", "eol", stdin=files).split("\0")
        found: dict[str, dict[str, str]] = {}
        for path, name, value in zip(attrs[0::3], attrs[1::3], attrs[2::3]):
            found.setdefault(path, {})[name] = value
        loose = [path for path, attr in found.items() if attr["text"] != "unset" and attr["eol"] != "lf"]
        self.assertEqual(loose, [])

    def test_autocrlf_clone_keeps_lf_outputs_and_binaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            source, clone = Path(tmp) / "source", Path(tmp) / "clone"
            committed = {
                "frontend/vue/BUILD-MANIFEST.json": b'{\n  "files": []\n}\n',
                "frontend-app/THIRD_PARTY_LICENSES.md": b"# Notices\n",
                "tools/pdf-viewer/package-lock.json": b"{}\n",
                "frontend/vendor/demo/viewer.wasm": b"\0asm\r\n\x01",
                "tests/browser/assets/text-like.pdf": b"%PDF-1.4\r\n%%EOF\n",
            }
            for rel, data in {**committed, ".gitattributes": (ROOT / ".gitattributes").read_bytes()}.items():
                (source / rel).parent.mkdir(parents=True, exist_ok=True)
                (source / rel).write_bytes(data)
            self._git(source.parent, "init", "-q", str(source))
            self._git(source, "add", "-A")
            self._git(source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
            self._git(Path(tmp), "-c", "core.autocrlf=true", "clone", "-q", "-c", "core.autocrlf=true", str(source), str(clone))
            for rel, data in committed.items():
                self.assertEqual((clone / rel).read_bytes(), data, rel)


    def test_gate_rewrites_shared_outputs_byte_for_byte_with_windows_newlines(self) -> None:
        written: dict[str, bytes] = {}

        def windows_write_text(
            path: Path, data: str, encoding: str | None = None, errors: str | None = None, newline: str | None = None
        ) -> int:
            translated = data.replace("\n", "\r\n" if newline is None else newline or "\n")
            written[path.relative_to(ROOT).as_posix()] = translated.encode(encoding or "utf-8")
            return len(data)

        with mock.patch.object(Path, "write_text", windows_write_text):
            dependency_gate.write_dependency_manifest(ROOT)
            dependency_gate.write_sw_dependency_revision(ROOT)
        self.assertEqual(set(written), {"frontend/vendor/DEPENDENCY-MANIFEST.json", "frontend/sw.js"})
        for rel, data in written.items():
            self.assertEqual(data, (ROOT / rel).read_bytes(), rel)

class DockerfileFrontendBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        self.stages = _stages(self.dockerfile)

    def test_builder_rebuilds_and_compares_before_classic_bundling(self) -> None:
        builder = next(stage for stage in self.stages if " AS frontend-builder" in stage.splitlines()[0])
        self.assertLess(
            builder.index("RUN python scripts/build_frontend.py"),
            builder.index("scripts.build_classic_distribution"),
        )
        for source in ("frontend-app", "tools", "scripts/build_frontend.py", "scripts/dependency_gate.py"):
            self.assertIn(source, image_sources(self.dockerfile))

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
