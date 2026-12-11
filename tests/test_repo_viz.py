"""Source-only checks for the optional visualization tool (no external analyzers)."""
from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts import repo_viz


def report_fixture(root, target):
    directory = root / "reports" / target
    revision = "a" * 12 + "-20261211T120000000000Z"
    report = directory / "revisions" / revision
    report.mkdir(parents=True)
    (directory / "latest.txt").write_text(revision + "\n", encoding="utf-8")
    return report


class RepoVizTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name).resolve() / "checkout"
        self.source.mkdir()
        self.root = self.source / ".repo-viz"
        self.root.mkdir()
        self.env = repo_viz.tool_env(self.root)

    def put(self, path, text):
        file = self.source / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.source), *args], check=True,
                              capture_output=True, env=self.env).stdout

    def init_source(self):
        self.git("init", "-b", "master")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.test")
        self.git("config", "core.hooksPath", "/dev/null")
        self.git("config", "commit.gpgsign", "false")
        self.put(".gitignore", "/data/\n/.venv/\n/.repo-viz/\n/.env\n")
        self.put("backend/db/schema/001.sql", "-- fixture\n")
        self.git("add", ".")
        self.git("commit", "-m", "fixture")

    def test_snapshot_reads_committed_files_and_history_without_touching_checkout(self):
        self.init_source()
        self.put("backend/db/schema/001.sql", "-- second commit\n")
        self.git("add", "backend/db/schema/001.sql")
        self.git("commit", "-m", "second")
        self.put("backend/db/schema/001.sql", "-- dirty change\n")
        self.put("data/private.pdf", "synthetic")
        self.put(".env", "synthetic secret")
        self.put(".venv/private.txt", "synthetic")
        self.put(".repo-viz/old-report.json", "synthetic")
        self.put("untracked.txt", "synthetic")
        original = self.git("status", "--porcelain=v1")
        with repo_viz.source_snapshot(self.source, self.env) as (source, sha, tracked):
            self.assertNotEqual(source, self.source)
            self.assertEqual(sha, self.git("rev-parse", "HEAD").decode().strip())
            self.assertIn("backend/db/schema/001.sql", tracked)
            self.assertEqual((source / "backend/db/schema/001.sql").read_text(), "-- second commit\n")
            self.assertEqual(repo_viz.git_text(source, self.env, "rev-list", "--count", "HEAD"), "2")
            for path in ("data", ".env", ".venv", ".repo-viz", "untracked.txt"):
                self.assertFalse((source / path).exists())
        self.assertFalse(source.exists())
        self.assertEqual(self.git("status", "--porcelain=v1"), original)
        self.assertEqual((self.source / "backend/db/schema/001.sql").read_text(), "-- dirty change\n")
        self.assertTrue((self.source / "data/private.pdf").exists())

    def test_snapshot_refuses_committed_runtime_data(self):
        self.init_source()
        self.put("data/private.pdf", "synthetic")
        self.git("add", "-f", "data/private.pdf")
        self.git("commit", "-m", "invalid fixture")
        with self.assertRaisesRegex(repo_viz.VizError, "Refusing to analyze committed"):
            with repo_viz.source_snapshot(self.source, self.env):
                self.fail("Private data must not be copied")

    def test_snapshot_refuses_committed_symlinks(self):
        self.init_source()
        # Create a symlink entry directly in Git, without OS symlink privileges.
        self.put("link", "backend/db/schema/001.sql")
        blob = self.git("hash-object", "-w", "link").decode().strip()
        self.git("update-index", "--add", "--cacheinfo", f"120000,{blob},link")
        self.git("commit", "-m", "invalid fixture")
        with self.assertRaisesRegex(repo_viz.VizError, "ordinary tracked files"):
            with repo_viz.source_snapshot(self.source, self.env):
                self.fail("Symlinks must not be copied")

    def test_snapshot_refuses_analyzer_changes_and_cleans_up(self):
        self.init_source()
        snapshot: Path | None = None
        with self.assertRaisesRegex(repo_viz.VizError, "changed the source snapshot"):
            with repo_viz.source_snapshot(self.source, self.env) as (source, sha, tracked):
                snapshot = source
                (source / "backend/db/schema/001.sql").write_text("unexpected change")
                repo_viz.check_snapshot(source, sha, self.env, tracked)
        assert snapshot is not None
        self.assertFalse(snapshot.exists())
        self.assertEqual((self.source / "backend/db/schema/001.sql").read_text(), "-- fixture\n")

    def test_model_uses_source_revision_and_refuses_missing_links(self):
        prefix = repo_viz.MODEL.as_posix()
        self.put(prefix + "/workspace.dsl", 'url "' + repo_viz.REPO + '/tree/@REVISION@/backend/db"\n')
        self.put(prefix + "/documentation/01.md", "# Test @REVISION@\n")
        self.put(prefix + "/decisions/0001.md", "# Decision\n")
        self.put("backend/db/schema/001.sql", "-- fixture\n")
        tracked = {p.relative_to(self.source).as_posix() for p in self.source.rglob("*") if p.is_file()}
        stage = self.root / "stage"
        stage.mkdir()
        sha = "a" * 40
        repo_viz.render_model(self.source, stage, sha, tracked)
        self.assertIn(sha, (stage / "workspace.dsl").read_text())
        self.assertIn(sha, (stage / "documentation/01.md").read_text())
        self.assertIn("001.sql", (stage / "documentation/99-source-inventory.md").read_text())
        with self.assertRaises(repo_viz.VizError):
            repo_viz.render_model(self.source, stage, sha, tracked - {"backend/db/schema/001.sql"})

    def test_failed_update_preserves_previous_report_and_other_tools(self):
        self.init_source()
        def generate(root, source, stage, sha, tracked, target, env, *, yes=False):
            (stage / "revision.txt").write_text(sha)
        with patch.object(repo_viz, "generate", side_effect=generate):
            repo_viz.update(self.source, self.root, self.env, "codecharta")
            previous = repo_viz.latest_report(self.root / "reports", "codecharta")
            assert previous is not None
            repo_viz.update(self.source, self.root, self.env, "structurizr")
            self.assertEqual(repo_viz.latest_report(self.root / "reports", "codecharta"), previous)
        with patch.object(repo_viz, "generate", side_effect=repo_viz.VizError("fixture failure")):
            with self.assertRaises(repo_viz.VizError):
                repo_viz.update(self.source, self.root, self.env, "codecharta")
        self.assertEqual(repo_viz.latest_report(self.root / "reports", "codecharta"), previous)
        self.assertTrue((previous / "revision.txt").is_file())

    def test_all_skips_missing_optional_tools_and_publishes_available_reports(self):
        self.init_source()
        def generate(root, source, stage, sha, tracked, target, env, *, yes=False):
            if target != "schema":
                raise repo_viz.MissingTool("fixture")
            (stage / "revision.txt").write_text(sha)
        with (
            patch.object(repo_viz, "generate", side_effect=generate),
            redirect_stderr(io.StringIO()) as errors,
        ):
            repo_viz.update(self.source, self.root, self.env, "all")
        self.assertIn("Skipped uml", errors.getvalue())
        schema = repo_viz.latest_report(self.root / "reports", "schema")
        assert schema is not None
        self.assertTrue((schema / "revision.txt").is_file())
        self.assertIsNone(repo_viz.latest_report(self.root / "reports", "uml"))
        with patch.object(repo_viz, "generate", side_effect=repo_viz.MissingTool("fixture")):
            with self.assertRaises(repo_viz.MissingTool):
                repo_viz.update(self.source, self.root, self.env, "uml")

    def test_analysis_environment_does_not_forward_credentials(self):
        with patch.dict(os.environ, {"PRKS_DATABASE_URL": "synthetic", "GH_TOKEN": "synthetic"}):
            env = repo_viz.tool_env(self.root)
        self.assertNotIn("PRKS_DATABASE_URL", env)
        self.assertNotIn("GH_TOKEN", env)


class RepoVizAdditionalReportsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name).resolve()
        self.source = self.repo / "source"
        self.stage = self.repo / "stage"
        self.source.mkdir()
        self.stage.mkdir()
        self.env = repo_viz.tool_env(self.repo / ".repo-viz")

    def fixture_catalog(self):
        return {
            "format": 1,
            "tables": {
                "prks.works": {
                    "columns": [{"name": "id", "type": "text", "not_null": True}],
                    "constraints": {"works_pkey": "PRIMARY KEY (id)"},
                },
                "prks.assets": {
                    "columns": [{"name": "work_id", "type": "text", "not_null": True}],
                    "constraints": {
                        "assets_work_fkey": "FOREIGN KEY (work_id) REFERENCES prks.works(id) ON DELETE CASCADE"
                    },
                },
                "prks.roles_seq_seq": {"kind": "sequence"},
            },
        }

    def test_catalog_graph_preserves_foreign_keys_and_excludes_sequences(self):
        tables, edges = repo_viz.schema_entities(self.fixture_catalog())
        self.assertEqual(set(tables), {"prks.works", "prks.assets"})
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0][:3], ("prks.assets", "prks.works", "assets_work_fkey"))
        graph = repo_viz.schema_dot(tables, edges, {"prks.assets"}, detail=True)
        self.assertIn('"prks.assets" -> "prks.works"', graph)
        self.assertIn("work_id: text NOT NULL", graph)
        self.assertIn("assets_work_fkey", graph)
        self.assertNotIn("roles_seq_seq", graph)
        self.assertNotIn("work_id: text", repo_viz.schema_dot(tables, edges, set(tables), detail=False))

    def test_unknown_foreign_key_target_is_not_silently_omitted(self):
        catalog = self.fixture_catalog()
        del catalog["tables"]["prks.works"]
        with self.assertRaisesRegex(repo_viz.VizError, "Unsupported foreign-key"):
            repo_viz.schema_entities(catalog)

    def test_schema_report_renders_and_records_catalog_coverage(self):
        snapshot = self.source / "backend/db/schema/snapshot.json"
        snapshot.parent.mkdir(parents=True)
        snapshot.write_text(json.dumps(self.fixture_catalog()), encoding="utf-8")
        with (
            patch.object(repo_viz, "executable", return_value="dot"),
            patch.object(repo_viz, "run") as run,
        ):
            repo_viz.render_schema(self.source, self.stage, self.env)
        overview = self.stage / "overview.dot"
        self.assertIn('"prks.assets" -> "prks.works"', overview.read_text())
        run.assert_any_call(["dot", "-Tsvg", overview, "-o", self.stage / "overview.svg"], self.env)
        summary = json.loads((self.stage / "summary.json").read_text())
        self.assertEqual((summary["tables"], summary["foreign_keys"]), (2, 1))
        self.assertEqual(json.loads((self.stage / "schema.json").read_text()), self.fixture_catalog())

    def test_swagger_reference_is_offline_and_uses_matching_existing_pin(self):
        manifest = self.source / "tools/frontend-vendor/package.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"dependencies": {"swagger-ui-dist": "1.0.0"}}))
        assets = self.repo / "tools/frontend-vendor/node_modules/swagger-ui-dist"
        assets.mkdir(parents=True)
        (assets / "package.json").write_text('{"version": "1.0.0"}')
        for name in repo_viz.SWAGGER_ASSETS:
            (assets / name).write_text("fixture")
        spec = self.source / "docs/api/openapi.json"
        spec.parent.mkdir(parents=True)
        spec.write_text(json.dumps({"openapi": "3.1.0", "paths": {"/api/fixture": {}}}))
        repo_viz.render_swagger(self.repo, self.source, self.stage)
        script = (self.stage / "swagger-init.js").read_text()
        page = (self.stage / "index.html").read_text()
        self.assertIn("supportedSubmitMethods: []", script)
        self.assertIn("validatorUrl: null", script)
        self.assertIn("queryConfigEnabled: false", script)
        self.assertIn("connect-src 'none'", page)
        self.assertIn("/api/fixture", script)
        self.assertEqual((self.stage / "swagger-ui-bundle.js").read_text(), "fixture")
        (assets / "package.json").write_text('{"version": "2.0.0"}')
        with self.assertRaises(repo_viz.MissingTool):
            repo_viz.swagger_assets(self.repo, self.source)

    def test_frontend_dependency_report_links_use_analyzed_commit(self):
        revision = "1234567890abcdef" * 2 + "12345678"
        prefix = f"{repo_viz.REPO}/tree/{revision}/frontend-app/"
        front = self.source / "frontend-app"
        front.mkdir()
        root = self.repo / ".repo-viz"
        commands = []

        def run(args, env, *, cwd=None, output=None, **kwargs):
            commands.append(args)
            if args[0] == "dot":
                Path(args[args.index("-o") + 1]).write_text("<svg/>")
            else:
                self.assertEqual(cwd, front)
                assert output is not None, "The renderer must write to a report file"
                if args[0] == "cruise" and args[args.index("--output-type") + 1] == "json":
                    output.write_text(json.dumps({"modules": [{"source": "src/App.vue"}]}))
                else:
                    output.write_text("fixture")
            return b""

        def npm_tool(root, package, command, env):
            self.assertEqual(package, "dependency-cruiser")
            return ["cruise" if command == "dependency-cruiser" else "fmt"]

        with (
            patch.object(repo_viz, "prepare_target"),
            patch.object(repo_viz, "npm_tool", side_effect=npm_tool),
            patch.object(repo_viz, "executable", return_value="dot"),
            patch.object(repo_viz, "run", side_effect=run),
        ):
            repo_viz.generate(root, self.source, self.stage, revision, set(),
                              "dependencies", self.env)
        formatted = [args for args in commands if args[0] == "fmt"]
        interactive = [args for args in commands if "dot-webpage" in args]
        self.assertEqual(len(formatted), 4)
        self.assertEqual(len(interactive), 1)
        for args in formatted + interactive:
            self.assertEqual(args.count("--prefix"), 1)
            self.assertEqual(args[args.index("--prefix") + 1], prefix)
        self.assertEqual((self.stage / "revision.txt").read_text().strip(), revision)
        self.assertEqual(
            {path.name for path in self.stage.iterdir()},
            {"vue-architecture.svg", "vue-sync.svg", "vue-workspace.svg",
             "vue-api.svg", "vue-interactive.html", "vue-dependencies.json",
             "revision.txt"},
        )

    def test_backend_graph_commands_use_snapshot_import_path(self):
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "run") as run,
        ):
            repo_viz.render_backend_dependencies(self.source, self.stage, self.env)
        graph_calls = [call for call in run.call_args_list if call.args[0][0] == "import-linter"]
        self.assertEqual([call.args[0][2] for call in graph_calls], ["backend", "backend.domain"])
        for call in graph_calls:
            self.assertEqual(call.args[1]["PYTHONPATH"], str(self.source))
            self.assertEqual(call.args[1]["PYTHONDONTWRITEBYTECODE"], "1")

    def test_swagger_viewer_serves_only_generated_directory_on_loopback(self):
        root = self.repo / ".repo-viz"
        directory = report_fixture(root, "swagger")
        (directory / "index.html").write_text("fixture")
        with patch.object(repo_viz, "run") as run:
            repo_viz.launch_swagger(root, self.env)
        run.assert_called_once_with(
            [repo_viz.sys.executable, "-I", "-m", "http.server", "8093",
             "--bind", "127.0.0.1", "--directory", directory.resolve()],
            self.env, cwd=directory.resolve(), timeout=None,
        )


    def test_static_viewer_rejects_linked_files(self):
        (self.stage / "index.html").write_text("fixture")
        try:
            (self.stage / "external").symlink_to(self.source, target_is_directory=True)
        except OSError:
            self.skipTest("This system does not grant symlink creation privileges.")
        with (
            patch.object(repo_viz, "run") as run,
            self.assertRaisesRegex(repo_viz.VizError, "symlink"),
        ):
            repo_viz.serve_static(self.stage, 6006, "Storybook", self.env)
        run.assert_not_called()

    def test_storybook_reuses_installed_dependencies_but_serves_only_build(self):
        from contextlib import nullcontext

        front = self.source / "frontend-app"
        existing = self.repo / "frontend-app"
        front.mkdir()
        modules = existing / "node_modules"
        (modules / "storybook").mkdir(parents=True)
        (modules / "storybook/package.json").write_text("{}")
        for path in (front, existing):
            (path / "package-lock.json").write_text("{}")
        output = front / "storybook-static"

        def build(args, env, **kwargs):
            self.assertEqual(args, ["npm", "run", "build-storybook"])
            self.assertEqual(kwargs["cwd"], front)
            output.mkdir()
            (output / "index.html").write_text("fixture")
            (output / "iframe.html").write_text("fixture")

        with (
            patch.object(repo_viz, "source_snapshot",
                         return_value=nullcontext((self.source, "a" * 40, set()))),
            patch.object(repo_viz, "executable", return_value="npm"),
            patch.object(repo_viz, "run", side_effect=build),
            patch.object(repo_viz, "prepare_target"),
            patch.object(repo_viz, "update_lock", return_value=nullcontext()),
            patch.object(repo_viz, "storybook_modules", return_value=nullcontext()) as link,
            patch.object(repo_viz, "serve_static") as serve,
        ):
            repo_viz.launch_source_viewer(self.repo, "storybook", self.env)
        link.assert_called_once_with(modules, front / "node_modules", self.env)
        serve.assert_called_once_with(output, 6006, "Storybook", self.env)
        self.assertFalse((existing / "storybook-static").exists())


class RepoVizPortabilityTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.env = repo_viz.tool_env(self.root)

    def test_report_pointer_is_an_ordinary_file_and_refuses_traversal(self):
        directory = report_fixture(self.root, "schema")
        reports = self.root / "reports"
        self.assertEqual(repo_viz.latest_report(reports, "schema"), directory)
        pointer = reports / "schema/latest.txt"
        self.assertFalse(repo_viz.linked_path(pointer))
        pointer.write_text("../../outside")
        with self.assertRaisesRegex(repo_viz.VizError, "Invalid report pointer"):
            repo_viz.latest_report(reports, "schema")

    def test_index_uses_platform_independent_revision_urls(self):
        directory = report_fixture(self.root, "schema")
        (directory / "revision.txt").write_text("a" * 40)
        (directory / "overview.svg").write_text("<svg/>")
        reports = self.root / "reports"
        repo_viz.write_index(reports)
        index = (reports / "index.html").read_text()
        self.assertIn('href="schema/revisions/' + directory.name + '/overview.svg"', index)

    def test_update_lock_rejects_competition_and_is_reusable_after_failure(self):
        with self.assertRaisesRegex(RuntimeError, "fixture"):
            with repo_viz.update_lock(self.root):
                with self.assertRaisesRegex(repo_viz.VizError, "update lock"):
                    with repo_viz.update_lock(self.root):
                        self.fail("Two updaters acquired the same lock")
                raise RuntimeError("fixture")
        with repo_viz.update_lock(self.root):
            pass

    def test_native_tools_search_path_and_platform_environment(self):
        with patch.dict(os.environ, {
            "PATH": os.defpath, "SYSTEMROOT": "fixture-system-root",
            "USERPROFILE": "fixture-profile", "PRKS_DATABASE_URL": "synthetic",
        }):
            env = repo_viz.tool_env(self.root)
        paths = env["PATH"].split(os.pathsep)
        self.assertEqual(paths[0], str(self.root / "tools/bin"))
        self.assertIn(str(Path(repo_viz.sys.executable).parent), paths)
        self.assertEqual(env["SYSTEMROOT"], "fixture-system-root")
        self.assertEqual(env["USERPROFILE"], "fixture-profile")
        self.assertNotIn("PRKS_DATABASE_URL", env)

    def test_npm_tool_uses_node_entry_without_shell_shim(self):
        package = self.root / "tools/node_modules/dependency-cruiser"
        package.mkdir(parents=True)
        (package / "package.json").write_text(json.dumps({
            "bin": {"dependency-cruiser": "cli.mjs"}
        }))
        (package / "cli.mjs").write_text("// fixture")
        with patch.object(repo_viz, "executable", return_value="node") as executable:
            result = repo_viz.npm_tool(self.root, "dependency-cruiser", "dependency-cruiser", self.env)
        executable.assert_called_once_with("node", self.env)
        self.assertEqual(result, ["node", str(package / "cli.mjs")])

    def test_browser_uses_file_uri_without_linux_specific_launcher(self):
        index = self.root / "report with spaces.html"
        with patch.object(repo_viz, "run") as run:
            repo_viz.open_dashboard(index, self.env)
        args, env = run.call_args.args
        self.assertEqual(args[:3], [repo_viz.sys.executable, "-I", "-c"])
        self.assertIn("webbrowser.open", args[3])
        self.assertEqual(args[4], index.as_uri())
        self.assertEqual(env, self.env)

    def test_java_home_is_selected_on_the_current_platform(self):
        home = self.root / "java home"
        java_bin = home / "bin"
        java_bin.mkdir(parents=True)
        java = java_bin / ("java.exe" if repo_viz.sys.platform == "win32" else "java")
        java.write_text("fixture")
        with patch.dict(os.environ, {"JAVA_HOME": str(home), "PATH": os.defpath}):
            env = repo_viz.tool_env(self.root)
        self.assertEqual(env["JAVA_HOME"], str(home))
        self.assertIn(str(java_bin), env["PATH"].split(os.pathsep))

    def test_static_viewer_refuses_junctions_as_well_as_symlinks(self):
        (self.root / "index.html").write_text("fixture")
        linked = self.root / "linked"
        linked.mkdir()
        with (
            patch.object(Path, "is_junction", autospec=True,
                         side_effect=lambda path: path == linked),
            patch.object(repo_viz, "run") as run,
            self.assertRaisesRegex(repo_viz.VizError, "symlink"),
        ):
            repo_viz.serve_static(self.root, 6006, "Storybook", self.env)
        run.assert_not_called()

    @unittest.skipIf(os.name == "nt", "POSIX symlink fixture")
    def test_posix_storybook_link_cleanup_does_not_touch_installed_files(self):
        modules = self.root / "installed"
        modules.mkdir()
        marker = modules / "keep.txt"
        marker.write_text("keep")
        link = self.root / "node_modules"
        with self.assertRaisesRegex(RuntimeError, "fixture"):
            with repo_viz.storybook_modules(modules, link, self.env):
                self.assertEqual(link.resolve(), modules)
                raise RuntimeError("fixture")
        self.assertFalse(repo_viz.linked_path(link))
        self.assertEqual(marker.read_text(), "keep")

    def test_windows_storybook_uses_node_junction_and_never_deletes_target(self):
        modules = self.root / "installed"
        modules.mkdir()
        marker = modules / "keep.txt"
        marker.write_text("keep")
        link = self.root / "node_modules"
        with (
            patch.object(repo_viz.sys, "platform", "win32"),
            patch.object(repo_viz, "executable", return_value="node"),
            patch.object(repo_viz, "run") as run,
            patch.object(Path, "is_junction", return_value=True),
            patch.object(Path, "rmdir") as remove,
        ):
            with repo_viz.storybook_modules(modules, link, self.env):
                pass
        args, _ = run.call_args.args
        self.assertEqual(args[:2], ["node", "-e"])
        self.assertIn("'junction'", args[2])
        self.assertEqual(args[3:], [modules.resolve(), link])
        remove.assert_called_once_with()
        self.assertEqual(marker.read_text(), "keep")


class RepoVizMenuTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name).resolve()
        self.root = self.repo / ".repo-viz"
        self.env = repo_viz.tool_env(self.root)

    def test_menu_update_choices_use_the_same_update_command(self):
        for choice, target in (
            ("1", "all"), ("2", "codecharta"),
            ("3", "dependencies"), ("4", "structurizr"),
            ("5", "backend-dependencies"), ("6", "schema"),
            ("7", "uml"), ("8", "swagger"),
        ):
            with (
                self.subTest(choice=choice),
                patch.object(repo_viz, "REPO_ROOT", self.repo),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", return_value=choice),
                patch.object(repo_viz, "tool_env", return_value=self.env),
                patch.object(repo_viz, "update") as update,
                redirect_stdout(io.StringIO()),
            ):
                repo_viz.main([])
                update.assert_called_once_with(self.repo, self.root, self.env, target, yes=False)

    def test_setup_menu_and_yes_flag_use_the_same_setup_command(self):
        for args, expected in (([], False), (["--yes", "setup", "structurizr"], True)):
            with (
                self.subTest(args=args),
                patch.object(repo_viz, "REPO_ROOT", self.repo),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", return_value="16") as prompt,
                patch.object(repo_viz, "tool_env", return_value=self.env),
                patch.object(repo_viz, "setup") as setup,
                redirect_stdout(io.StringIO()),
            ):
                repo_viz.main(args)
                setup.assert_called_once_with(
                    self.repo, self.root, self.env,
                    "structurizr" if expected else "all", yes=expected,
                )
                self.assertEqual(prompt.call_count, 0 if expected else 1)

    def test_native_check_reports_every_missing_tool_without_writes_or_prompts(self):
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.shutil, "which", return_value=None),
            patch.object(repo_viz.subprocess, "run") as run,
            patch("builtins.input") as prompt,
            patch.object(repo_viz, "source_snapshot") as snapshot,
            patch.object(repo_viz, "update_lock") as lock,
            redirect_stdout(io.StringIO()) as output,
            self.assertRaises(repo_viz.MissingTool) as error,
        ):
            repo_viz.main(["--yes", "check"])
        for name in repo_viz.NATIVE_ROLES:
            self.assertIn(f"{name}: UNAVAILABLE", output.getvalue())
            self.assertIn(name, str(error.exception))
        run.assert_not_called()
        prompt.assert_not_called()
        snapshot.assert_not_called()
        lock.assert_not_called()
        self.assertFalse(self.root.exists())

    def test_native_check_menu_dispatches_without_creating_local_directory(self):
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
            patch("builtins.input", return_value="17"),
            patch.object(repo_viz, "tool_env", return_value=self.env),
            patch.object(repo_viz, "check_native") as check,
            redirect_stdout(io.StringIO()),
        ):
            repo_viz.main([])
        check.assert_called_once_with(self.repo, self.env)
        self.assertFalse(self.root.exists())

    def test_menu_opens_dashboard_or_starts_viewer(self):
        index = self.root / "reports/index.html"
        workspace = report_fixture(self.root, "structurizr")
        index.write_text("fixture", encoding="utf-8")
        (workspace / "workspace.dsl").write_text("fixture", encoding="utf-8")
        war = self.root / "tools/structurizr.war"
        for choice in ("9", "10"):
            with (
                self.subTest(choice=choice),
                patch.object(repo_viz, "REPO_ROOT", self.repo),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", return_value=choice),
                patch.object(repo_viz, "tool_env", return_value=self.env),
                patch.object(repo_viz, "open_dashboard") as open_dashboard,
                patch.object(repo_viz, "git_text", return_value="a" * 40),
                patch.object(repo_viz, "ensure_viewer_report", return_value=workspace),
                patch.object(repo_viz, "ensure_structurizr"),
                patch.object(repo_viz, "java_command", return_value=["java", "-jar", war]),
                patch.object(repo_viz, "run") as run,
                redirect_stdout(io.StringIO()),
            ):
                repo_viz.main([])
                if choice == "9":
                    open_dashboard.assert_called_once_with(index, self.env)
                    run.assert_not_called()
                else:
                    run.assert_called_once_with(
                        ["java", "-Dserver.address=127.0.0.1", "-Dserver.port=8092",
                         "-jar", war, "local", workspace.resolve()],
                        self.env, timeout=None,
                    )

    def test_menu_dispatches_additional_viewers(self):
        for choice, command in (("11", "explore"), ("12", "storybook"), ("14", "gource")):
            with (
                self.subTest(choice=choice),
                patch.object(repo_viz, "REPO_ROOT", self.repo),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", return_value=choice),
                patch.object(repo_viz, "tool_env", return_value=self.env),
                patch.object(repo_viz, "launch_source_viewer") as viewer,
                redirect_stdout(io.StringIO()),
            ):
                repo_viz.main([])
                viewer.assert_called_once_with(self.repo, command, self.env, yes=False)
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
            patch("builtins.input", return_value="13"),
            patch.object(repo_viz, "tool_env", return_value=self.env),
            patch.object(repo_viz, "ensure_viewer_report"),
            patch.object(repo_viz, "launch_swagger") as viewer,
            redirect_stdout(io.StringIO()),
        ):
            repo_viz.main([])
            viewer.assert_called_once_with(self.root, self.env)

    def test_invalid_choices_are_reprompted_before_dispatch(self):
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
            patch("builtins.input", side_effect=["", "18", "invalid", " 2 "]) as prompt,
            patch.object(repo_viz, "tool_env", return_value=self.env),
            patch.object(repo_viz, "update") as update,
            redirect_stdout(io.StringIO()) as output,
        ):
            repo_viz.main([])
        self.assertEqual(prompt.call_count, 4)
        self.assertEqual(output.getvalue().count("Invalid selection"), 3)
        update.assert_called_once_with(self.repo, self.root, self.env, "codecharta", yes=False)

    def test_exit_and_eof_do_not_create_local_directory(self):
        for responses in (["0"], [EOFError()]):
            with (
                self.subTest(responses=responses),
                patch.object(repo_viz, "REPO_ROOT", self.repo),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", side_effect=responses),
                redirect_stdout(io.StringIO()),
            ):
                repo_viz.main([])
            self.assertFalse(self.root.exists())

    def test_help_from_menu_or_explicit_option_needs_no_tools(self):
        for args in ([], ["--help"]):
            with (
                self.subTest(args=args),
                patch.object(repo_viz, "REPO_ROOT", self.repo),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", return_value="15") as prompt,
                redirect_stdout(io.StringIO()) as output,
                self.assertRaises(SystemExit) as exc,
            ):
                repo_viz.main(args)
            self.assertEqual(exc.exception.code, 0)
            self.assertIn("usage:", output.getvalue())
            self.assertIn("update", output.getvalue())
            self.assertEqual(prompt.call_count, 0 if args else 1)
            self.assertFalse(self.root.exists())

    def test_noninteractive_no_arguments_fails_without_prompting(self):
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=False),
            patch("builtins.input") as prompt,
            redirect_stderr(io.StringIO()) as output,
            self.assertRaises(SystemExit) as exc,
        ):
            repo_viz.main([])
        self.assertEqual(exc.exception.code, 2)
        self.assertIn("interactive terminal", output.getvalue())
        prompt.assert_not_called()
        self.assertFalse(self.root.exists())

    def test_explicit_command_does_not_prompt(self):
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=False),
            patch("builtins.input") as prompt,
            patch.object(repo_viz, "tool_env", return_value=self.env),
            patch.object(repo_viz, "update") as update,
        ):
            repo_viz.main(["update", "structurizr"])
        prompt.assert_not_called()
        update.assert_called_once_with(self.repo, self.root, self.env, "structurizr", yes=False)


class RepoVizSetupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name).resolve()
        self.root = self.repo / ".repo-viz"
        self.root.mkdir()
        self.source = self.repo / "snapshot"
        self.source.mkdir()
        self.env = repo_viz.tool_env(self.root)

    def test_native_version_probes_parse_stdout_and_stderr_and_are_bounded(self):
        for name, (output, expected) in {
            "git": ("git version 2.49.1.windows.1\n", "2.49.1"),
            "java": ('openjdk version "25.0.1" 2026-01-01\n', "25.0.1"),
            "node": ("v24.15.0\n", "24.15.0"),
            "npm": ("11.6.0\n", "11.6.0"),
            "dot": ("dot - graphviz version 13.0.0 (0)\n", "13.0.0"),
            "curl": ("curl 8.14.0 (fixture)\n", "8.14.0"),
        }.items():
            with (
                self.subTest(name=name),
                patch.object(repo_viz.subprocess, "run",
                             return_value=subprocess.CompletedProcess([], 0, output.encode())) as run,
            ):
                self.assertEqual(repo_viz.native_version(name, name, self.env), expected)
                run.assert_called_once_with(
                    [name, repo_viz.NATIVE_VERSION_ARGS[name][0]], env=self.env,
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=True, timeout=8,
                )

    def test_native_check_continues_after_probe_failure_and_reports_old_runtimes(self):
        manifest = self.repo / "frontend-app/package.json"
        manifest.parent.mkdir()
        manifest.write_text(json.dumps({"engines": {"node": ">=24.15.0 <25"}}))
        versions = {"git": "2.49.1", "java": "21.0.1", "node": "24.14.0",
                    "npm": "11.6.0", "curl": "8.14.0"}

        def probe(name, path, env):
            if name == "dot":
                raise repo_viz.MissingTool("probe failed")
            return versions[name]

        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", side_effect=probe),
            redirect_stdout(io.StringIO()) as output,
            self.assertRaises(repo_viz.MissingTool),
        ):
            repo_viz.check_native(self.repo, self.env)
        self.assertIn("codecharta requires Java 22", output.getvalue())
        self.assertIn("Storybook requires Node.js >=24.15.0 <25", output.getvalue())
        self.assertIn("dot: UNAVAILABLE", output.getvalue())
        self.assertIn("gource: FOUND (version not checked", output.getvalue())

    def test_invalid_working_manifest_does_not_hide_native_inventory(self):
        manifest = self.repo / "frontend-app/package.json"
        manifest.parent.mkdir()
        manifest.write_text("{broken")
        with (
            patch.object(repo_viz.shutil, "which", return_value=None),
            redirect_stdout(io.StringIO()) as output,
            self.assertRaises(repo_viz.MissingTool),
        ):
            repo_viz.check_native(self.repo, self.env)
        self.assertIn("gource: UNAVAILABLE", output.getvalue())
        self.assertIn("frontend manifest unavailable or invalid", output.getvalue())

    def test_native_requirements_aggregate_missing_tools_before_installation(self):
        with (
            patch.object(repo_viz.shutil, "which", return_value=None),
            patch.object(repo_viz, "approve_install") as approve,
            self.assertRaises(repo_viz.MissingTool) as error,
        ):
            repo_viz.ensure_structurizr(self.root, self.env)
        self.assertIn("Missing java", str(error.exception))
        self.assertIn("Missing curl", str(error.exception))
        approve.assert_not_called()

    def test_storybook_groups_missing_node_and_npm(self):
        with (
            patch.object(repo_viz.shutil, "which", return_value=None),
            patch.object(repo_viz, "approve_install") as approve,
            self.assertRaises(repo_viz.MissingTool) as error,
        ):
            repo_viz.prepare_target(self.repo, self.root, self.source, "storybook", self.env)
        self.assertIn("Missing node", str(error.exception))
        self.assertIn("Missing npm", str(error.exception))
        approve.assert_not_called()

    def test_runtime_requirements_distinguish_compatible_versions(self):
        self.assertIsNone(repo_viz.java_problem("21.0.9", "structurizr"))
        self.assertIsNotNone(repo_viz.java_problem("21.0.9", "codecharta"))
        self.assertIsNotNone(repo_viz.java_problem("1.8.0", "structurizr"))
        requirement = ">=24.15.0 <25"
        for version in ("24.15.0", "24.20.1"):
            self.assertIsNone(repo_viz.node_problem(version, requirement))
        for version in ("24.14.9", "25.0.0", "22.16.0"):
            self.assertIsNotNone(repo_viz.node_problem(version, requirement))

    def test_old_java_blocks_structurizr_before_download(self):
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="17.0.1"),
            patch.object(repo_viz, "approve_install") as approve,
            self.assertRaisesRegex(repo_viz.MissingTool, "requires Java 21"),
        ):
            repo_viz.ensure_structurizr(self.root, self.env)
        approve.assert_not_called()

    def test_native_install_hints_are_platform_specific(self):
        for system, release, expected in (
            ("linux", {"ID": "arch"}, "pacman -S --needed graphviz"),
            ("linux", {"ID": "ubuntu"}, "apt install graphviz"),
            ("darwin", {}, "brew install graphviz"),
            ("win32", {}, "official Windows distribution"),
        ):
            with (
                self.subTest(system=system, release=release),
                patch.object(repo_viz.sys, "platform", system),
                patch.object(repo_viz.platform, "freedesktop_os_release", return_value=release),
            ):
                self.assertIn(expected, repo_viz.native_install_hint("dot"))

    def test_confirm_requires_explicit_approval(self):
        for answer, approved in (("", False), ("n", False), ("yes", True), (" Y ", True)):
            with (
                self.subTest(answer=answer),
                patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
                patch("builtins.input", return_value=answer),
            ):
                self.assertEqual(repo_viz.confirm("Install?"), approved)
        with (
            patch.object(repo_viz.sys.stdin, "isatty", return_value=False),
            patch("builtins.input") as prompt,
            redirect_stdout(io.StringIO()),
        ):
            self.assertFalse(repo_viz.confirm("Install?"))
            self.assertTrue(repo_viz.confirm("Install?", yes=True))
            prompt.assert_not_called()

    def test_existing_project_venv_is_discovered(self):
        python = repo_viz.project_python(self.repo)
        python.parent.mkdir(parents=True)
        python.touch()
        (self.repo / ".venv/pyvenv.cfg").write_text("fixture")
        env = repo_viz.tool_env(self.root)
        self.assertEqual(repo_viz.existing_project_python(self.repo), python)
        self.assertIn(str(python.parent), env["PATH"].split(os.pathsep))

    def test_structurizr_decline_does_not_download_or_create_tools(self):
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "confirm", return_value=False),
            patch.object(repo_viz, "run") as run,
            redirect_stdout(io.StringIO()),
            self.assertRaises(repo_viz.MissingTool),
        ):
            repo_viz.ensure_structurizr(self.root, self.env)
        run.assert_not_called()
        self.assertFalse((self.root / "tools").exists())

    def test_structurizr_download_is_atomic_and_reused(self):
        import zipfile

        def download(args, env, **kwargs):
            self.assertIn(repo_viz.STRUCTURIZR_URL, args)
            self.assertEqual(args[-2], "--output")
            self.assertFalse((self.root / "tools/structurizr.war").exists())
            with zipfile.ZipFile(args[-1], "w") as archive:
                archive.writestr("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\n")
                archive.writestr("WEB-INF/classes/fixture", "fixture")

        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "confirm", return_value=True) as confirm,
            patch.object(repo_viz, "run", side_effect=download) as run,
            redirect_stdout(io.StringIO()),
        ):
            repo_viz.ensure_structurizr(self.root, self.env)
            repo_viz.ensure_structurizr(self.root, self.env)
        run.assert_called_once()
        confirm.assert_called_once()
        self.assertEqual(
            sorted(p.name for p in (self.root / "tools").iterdir()), ["structurizr.war"]
        )

    def test_invalid_war_never_published(self):
        def download(args, env, **kwargs):
            Path(args[-1]).write_text("invalid archive")

        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "confirm", return_value=True),
            patch.object(repo_viz, "run", side_effect=download),
            redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(repo_viz.VizError, "not a valid WAR"),
        ):
            repo_viz.ensure_structurizr(self.root, self.env)
        self.assertEqual(list((self.root / "tools").iterdir()), [])

    def test_npm_setup_reuses_analyzer_and_decline_is_noop(self):
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "npm_tool", return_value=["ccsh"]),
            patch.object(repo_viz, "confirm") as confirm,
            patch.object(repo_viz, "run") as run,
        ):
            repo_viz.ensure_npm_analyzer(self.root, self.source, "codecharta", self.env, yes=False)
        confirm.assert_not_called()
        run.assert_not_called()
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "npm_tool", side_effect=repo_viz.MissingTool("fixture")),
            patch.object(repo_viz, "confirm", return_value=False),
            patch.object(repo_viz, "run") as run,
            redirect_stdout(io.StringIO()),
            self.assertRaises(repo_viz.MissingTool),
        ):
            repo_viz.ensure_npm_analyzer(self.root, self.source, "codecharta", self.env, yes=False)
        run.assert_not_called()
        self.assertFalse((self.root / "tools").exists())

    def test_dedicated_analyzer_install_rejects_linked_dependencies(self):
        directory = self.root / "tools"
        modules = directory / "node_modules"
        modules.mkdir(parents=True)
        marker = modules / "keep.txt"
        marker.write_text("fixture")
        # Model a junction without needing Windows symlink privileges.
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "npm_tool", side_effect=repo_viz.MissingTool("fixture")),
            patch.object(Path, "is_junction", autospec=True,
                         side_effect=lambda path: path == modules),
            patch.object(repo_viz, "approve_install") as approve,
            patch.object(repo_viz, "run") as run,
            self.assertRaisesRegex(repo_viz.VizError, "linked npm destination"),
        ):
            repo_viz.ensure_npm_analyzer(self.root, self.source, "codecharta", self.env, yes=True)
        approve.assert_not_called()
        run.assert_not_called()
        self.assertEqual(marker.read_text(), "fixture")

    def test_dedicated_analyzer_install_rechecks_links_after_consent(self):
        directory = self.root / "tools"
        modules = directory / "node_modules"
        modules.mkdir(parents=True)
        linked = False

        def approve(*args, **kwargs):
            nonlocal linked
            linked = True

        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "npm_tool", side_effect=repo_viz.MissingTool("fixture")),
            patch.object(Path, "is_junction", autospec=True,
                         side_effect=lambda path: linked and path == modules),
            patch.object(repo_viz, "approve_install", side_effect=approve),
            patch.object(repo_viz, "run") as run,
            self.assertRaisesRegex(repo_viz.VizError, "linked npm destination"),
        ):
            repo_viz.ensure_npm_analyzer(self.root, self.source, "codecharta", self.env, yes=True)
        run.assert_not_called()

    def test_dedicated_analyzer_install_accepts_ordinary_destination(self):
        directory = self.root / "tools"
        with (
            patch.object(repo_viz, "executable", side_effect=lambda name, env: name),
            patch.object(repo_viz, "native_version", return_value="25.0.1"),
            patch.object(repo_viz, "npm_tool",
                         side_effect=[repo_viz.MissingTool("fixture"), ["ccsh"]]),
            patch.object(repo_viz, "approve_install") as approve,
            patch.object(repo_viz, "run") as run,
        ):
            repo_viz.ensure_npm_analyzer(self.root, self.source, "codecharta", self.env, yes=True)
        approve.assert_called_once()
        run.assert_called_once_with(
            ["npm", "install", "--prefix", directory, "--save-exact", "--no-audit", "--no-fund",
             f"codecharta-analysis@{repo_viz.CODECHARTA_PIN}"], self.env, cwd=directory,
        )
        self.assertTrue(directory.is_dir())

    def test_dependency_cruiser_requires_typescript_and_vue_parsers(self):
        with (
            patch.object(repo_viz, "npm_tool", return_value=["depcruise"]),
            patch.object(repo_viz, "run", return_value="    ✔ .ts\n    ✔ .vue\n".encode()),
        ):
            self.assertTrue(repo_viz.dependency_cruiser_ready(self.root, self.env))
        with (
            patch.object(repo_viz, "npm_tool", return_value=["depcruise"]),
            patch.object(repo_viz, "run", return_value="    ✔ .ts\n    x .vue\n".encode()),
        ):
            self.assertFalse(repo_viz.dependency_cruiser_ready(self.root, self.env))

    def test_npm_tool_reuses_existing_frontend_island(self):
        package = self.repo / "frontend-app/node_modules/dependency-cruiser"
        package.mkdir(parents=True)
        (package / "package.json").write_text(json.dumps({"bin": {"dependency-cruiser": "cli.mjs"}}))
        (package / "cli.mjs").write_text("// fixture")
        with patch.object(repo_viz, "executable", return_value="node"):
            self.assertEqual(repo_viz.npm_tool(self.root, "dependency-cruiser",
                                              "dependency-cruiser", self.env),
                             ["node", str(package / "cli.mjs")])

    def test_python_install_reuses_venv_and_committed_constraints(self):
        python = repo_viz.project_python(self.repo)
        python.parent.mkdir(parents=True)
        python.touch()
        (self.repo / ".venv/pyvenv.cfg").write_text("fixture")
        (self.source / "requirements.txt").write_text("uvicorn==0.54.0\n")
        (self.source / "requirements-dev.txt").write_text("import-linter==2.17\n")

        with (
            patch.object(repo_viz.shutil, "which", side_effect=lambda name, **kwargs:
                         "uv" if name == "uv" else None),
            patch.object(repo_viz, "python_has_modules", return_value=True),
            patch.object(repo_viz, "executable", return_value="import-linter"),
            patch.object(repo_viz, "run") as run,
            redirect_stdout(io.StringIO()),
        ):
            repo_viz.ensure_python_analyzer(self.repo, self.source, "explore",
                                           self.env, yes=True)
        run.assert_called_once_with(
            ["uv", "pip", "install", "--python", python, "-c",
             self.source / "requirements.txt", "-c",
             self.source / "requirements-dev.txt", "import-linter[ui]==2.17"],
            self.env, cwd=self.repo,
        )

    def test_existing_npm_install_uses_lockfile_and_refuses_dirty_manifest(self):
        relative = Path("frontend-app")
        for directory in (self.repo / relative, self.source / relative):
            directory.mkdir()
            for filename in ("package.json", "package-lock.json"):
                (directory / filename).write_text("{}")
        with (
            patch.object(repo_viz, "executable", return_value="npm"),
            patch.object(repo_viz, "run") as run,
            redirect_stdout(io.StringIO()),
        ):
            repo_viz.install_existing_npm(self.repo, self.source, relative, self.env, yes=True)
        run.assert_called_once_with(
            ["npm", "ci", "--include=dev", "--engine-strict", "--no-audit", "--no-fund"],
            self.env, cwd=self.repo / relative,
        )
        (self.repo / relative / "package.json").write_text('{"dirty":true}')
        with (
            patch.object(repo_viz, "executable", return_value="npm"),
            patch.object(repo_viz, "run") as run,
            self.assertRaisesRegex(repo_viz.VizError, "differs"),
        ):
            repo_viz.install_existing_npm(self.repo, self.source, relative, self.env, yes=True)
        run.assert_not_called()

    def test_viewer_generates_missing_report_when_approved(self):
        def update(repo, root, env, target, *, yes):
            report = report_fixture(root, target)
            (report / "workspace.dsl").write_text("fixture")
            (report / "revision.txt").write_text("a" * 40)

        with (
            patch.object(repo_viz, "git_text", return_value="a" * 40),
            patch.object(repo_viz, "confirm", return_value=True),
            patch.object(repo_viz, "update", side_effect=update) as generate,
        ):
            result = repo_viz.ensure_viewer_report(
                self.repo, self.root, self.env, "structurizr"
            )
        generate.assert_called_once_with(self.repo, self.root, self.env, "structurizr", yes=False)
        self.assertEqual(result, repo_viz.latest_report(self.root / "reports", "structurizr"))

    def test_viewer_refreshes_stale_report_with_yes(self):
        report = report_fixture(self.root, "structurizr")
        (report / "workspace.dsl").write_text("old")
        (report / "revision.txt").write_text("a" * 40)
        updated = report.parent / ("b" * 12 + "-20261211T120001000000Z")

        def update(repo, root, env, target, *, yes):
            self.assertTrue(yes)
            updated.mkdir()
            (updated / "workspace.dsl").write_text("new")
            (updated / "revision.txt").write_text("b" * 40)
            (report.parent.parent / "latest.txt").write_text(updated.name + "\n")

        with (
            patch.object(repo_viz, "git_text", return_value="b" * 40),
            patch.object(repo_viz, "update", side_effect=update) as generate,
            patch.object(repo_viz.sys.stdin, "isatty", return_value=False),
            patch("builtins.input") as prompt,
            redirect_stdout(io.StringIO()),
        ):
            result = repo_viz.ensure_viewer_report(
                self.repo, self.root, self.env, "structurizr", yes=True
            )
        self.assertEqual(result, updated)
        self.assertEqual((report / "workspace.dsl").read_text(), "old")
        generate.assert_called_once()
        prompt.assert_not_called()

    def test_viewer_declines_refresh_but_can_open_complete_old_report(self):
        report = report_fixture(self.root, "structurizr")
        (report / "workspace.dsl").write_text("fixture")
        (report / "revision.txt").write_text("a" * 40)
        with (
            patch.object(repo_viz, "git_text", return_value="b" * 40),
            patch.object(repo_viz, "confirm", return_value=False) as confirm,
            patch.object(repo_viz, "update") as generate,
            redirect_stdout(io.StringIO()) as output,
        ):
            result = repo_viz.ensure_viewer_report(self.repo, self.root, self.env, "structurizr")
        self.assertEqual(result, report)
        self.assertIn("not current", output.getvalue())
        confirm.assert_called_once()
        generate.assert_not_called()

    def test_viewer_does_not_prompt_for_current_report(self):
        report = report_fixture(self.root, "structurizr")
        (report / "workspace.dsl").write_text("fixture")
        (report / "revision.txt").write_text("a" * 40)
        with (
            patch.object(repo_viz, "git_text", return_value="a" * 40),
            patch.object(repo_viz, "confirm") as confirm,
            patch.object(repo_viz, "update") as generate,
        ):
            result = repo_viz.ensure_viewer_report(self.repo, self.root, self.env, "structurizr")
        self.assertEqual(result, report)
        confirm.assert_not_called()
        generate.assert_not_called()

    def test_missing_viewer_declined_and_failed_refresh_do_not_launch(self):
        with (
            patch.object(repo_viz, "git_text", return_value="a" * 40),
            patch.object(repo_viz, "confirm", return_value=False),
            patch.object(repo_viz, "update") as generate,
            self.assertRaises(repo_viz.MissingTool),
        ):
            repo_viz.ensure_viewer_report(self.repo, self.root, self.env, "swagger")
        generate.assert_not_called()
        with (
            patch.object(repo_viz, "git_text", return_value="a" * 40),
            patch.object(repo_viz, "confirm", return_value=True),
            patch.object(repo_viz, "update"),
            self.assertRaisesRegex(repo_viz.VizError, "did not publish"),
        ):
            repo_viz.ensure_viewer_report(self.repo, self.root, self.env, "swagger")

    def test_deleted_report_directory_is_missing_not_a_bad_pointer(self):
        report = report_fixture(self.root, "structurizr")
        report.rmdir()
        self.assertIsNone(repo_viz.latest_report(self.root / "reports", "structurizr"))

    def test_dashboard_search_indexes_rendered_diagram_labels(self):
        from html.parser import HTMLParser

        class SearchParser(HTMLParser):
            search = {}

            def handle_starttag(self, tag, attrs):
                attrs = dict(attrs)
                if tag == "article" and "data-search" in attrs:
                    self.search[attrs["id"]] = attrs["data-search"]

        reports = self.root / "reports"
        schema = report_fixture(self.root, "schema")
        (schema / "revision.txt").write_text("a" * 40)
        (schema / "identity.svg").write_text("<svg/>")
        (schema / "schema.json").write_text("{}")
        uml = report_fixture(self.root, "uml")
        (uml / "revision.txt").write_text("a" * 40)
        (uml / "classes_web.svg").write_text("<svg/>")
        repo_viz.write_index(reports, "a" * 40)
        parser = SearchParser()
        parser.feed((reports / "index.html").read_text(encoding="utf-8"))
        self.assertIn("Identity & access", parser.search["schema"])
        self.assertIn("Catalog JSON", parser.search["schema"])
        self.assertNotIn("Coverage JSON", parser.search["schema"])
        self.assertIn("Web & HTTP", parser.search["uml"])

    def test_dashboard_empty_and_mixed_revision_states(self):
        reports = self.root / "reports"
        repo_viz.write_index(reports, "a" * 40)
        empty = (reports / "index.html").read_text(encoding="utf-8")
        self.assertEqual(empty.count('data-state="pending"'), len(repo_viz.TOOLS))
        self.assertIn('id="generated-section" hidden', empty)
        self.assertNotIn("@@READY", empty)
        schema = report_fixture(self.root, "schema")
        (schema / "revision.txt").write_text("a" * 40)
        (schema / "overview.svg").write_text("<svg/>")
        uml = report_fixture(self.root, "uml")
        (uml / "revision.txt").write_text("b" * 40)
        (uml / "classes_web.svg").write_text("<svg/>")
        repo_viz.write_index(reports, "a" * 40)
        page = (reports / "index.html").read_text(encoding="utf-8")
        self.assertEqual(page.count('data-state="ready"'), 2)
        self.assertIn("2 revisions", page)
        self.assertEqual(page.count('class="status stale"'), 1)
        self.assertIn('href="uml/revisions/' + uml.name + '/classes_web.svg"', page)
        self.assertIn('href="schema/revisions/' + schema.name + '/overview.svg"', page)
        self.assertIn('id="theme-toggle"', page)
        self.assertIn('id="search"', page)


if __name__ == "__main__":
    unittest.main()
