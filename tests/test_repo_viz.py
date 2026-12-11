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
        (self.source / "link").symlink_to("backend/db/schema/001.sql")
        self.git("add", "link")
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
        def generate(root, source, stage, sha, tracked, target, env):
            (stage / "revision.txt").write_text(sha)
        with patch.object(repo_viz, "generate", side_effect=generate):
            repo_viz.update(self.source, self.root, self.env, "codecharta")
            previous = (self.root / "reports/codecharta/latest").resolve()
            repo_viz.update(self.source, self.root, self.env, "structurizr")
            self.assertEqual((self.root / "reports/codecharta/latest").resolve(), previous)
        with patch.object(repo_viz, "generate", side_effect=repo_viz.VizError("fixture failure")):
            with self.assertRaises(repo_viz.VizError):
                repo_viz.update(self.source, self.root, self.env, "codecharta")
        self.assertEqual((self.root / "reports/codecharta/latest").resolve(), previous)
        self.assertTrue((previous / "revision.txt").is_file())

    def test_all_skips_missing_optional_tools_and_publishes_available_reports(self):
        self.init_source()
        def generate(root, source, stage, sha, tracked, target, env):
            if target != "schema":
                raise repo_viz.MissingTool("fixture")
            (stage / "revision.txt").write_text(sha)
        with (
            patch.object(repo_viz, "generate", side_effect=generate),
            redirect_stderr(io.StringIO()) as errors,
        ):
            repo_viz.update(self.source, self.root, self.env, "all")
        self.assertIn("Skipped uml", errors.getvalue())
        self.assertTrue((self.root / "reports/schema/latest/revision.txt").is_file())
        self.assertFalse((self.root / "reports/uml/latest").exists())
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
        directory = root / "reports/swagger/latest"
        directory.mkdir(parents=True)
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
        (self.stage / "external").symlink_to(self.source, target_is_directory=True)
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
        (modules / ".bin").mkdir(parents=True)
        (modules / ".bin/storybook").write_text("fixture")
        for path in (front, existing):
            (path / "package-lock.json").write_text("{}")
        output = front / "storybook-static"

        def build(args, env, **kwargs):
            self.assertEqual(args, ["npm", "run", "build-storybook"])
            self.assertEqual(kwargs["cwd"], front)
            self.assertEqual((front / "node_modules").resolve(), modules.resolve())
            output.mkdir()
            (output / "index.html").write_text("fixture")
            (output / "iframe.html").write_text("fixture")

        with (
            patch.object(repo_viz, "source_snapshot",
                         return_value=nullcontext((self.source, "a" * 40, set()))),
            patch.object(repo_viz, "executable", return_value="npm"),
            patch.object(repo_viz, "run", side_effect=build),
            patch.object(repo_viz, "serve_static") as serve,
        ):
            repo_viz.launch_source_viewer(self.repo, "storybook", self.env)
        serve.assert_called_once_with(output, 6006, "Storybook", self.env)
        self.assertFalse((existing / "storybook-static").exists())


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
                update.assert_called_once_with(self.repo, self.root, self.env, target)

    def test_menu_opens_dashboard_or_starts_viewer(self):
        index = self.root / "reports/index.html"
        workspace = self.root / "reports/structurizr/latest"
        workspace.mkdir(parents=True)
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
                patch.object(repo_viz, "executable", return_value="xdg-open"),
                patch.object(repo_viz, "java_command", return_value=["java", "-jar", war]),
                patch.object(repo_viz, "run") as run,
                redirect_stdout(io.StringIO()),
            ):
                repo_viz.main([])
                if choice == "9":
                    run.assert_called_once_with(["xdg-open", index], self.env)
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
                viewer.assert_called_once_with(self.repo, command, self.env)
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
            patch("builtins.input", return_value="13"),
            patch.object(repo_viz, "tool_env", return_value=self.env),
            patch.object(repo_viz, "launch_swagger") as viewer,
            redirect_stdout(io.StringIO()),
        ):
            repo_viz.main([])
            viewer.assert_called_once_with(self.root, self.env)

    def test_invalid_choices_are_reprompted_before_dispatch(self):
        with (
            patch.object(repo_viz, "REPO_ROOT", self.repo),
            patch.object(repo_viz.sys.stdin, "isatty", return_value=True),
            patch("builtins.input", side_effect=["", "16", "invalid", " 2 "]) as prompt,
            patch.object(repo_viz, "tool_env", return_value=self.env),
            patch.object(repo_viz, "update") as update,
            redirect_stdout(io.StringIO()) as output,
        ):
            repo_viz.main([])
        self.assertEqual(prompt.call_count, 4)
        self.assertEqual(output.getvalue().count("Invalid selection"), 3)
        update.assert_called_once_with(self.repo, self.root, self.env, "codecharta")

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
        update.assert_called_once_with(self.repo, self.root, self.env, "structurizr")


if __name__ == "__main__":
    unittest.main()
