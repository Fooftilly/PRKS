"""``prks_app.py`` roles (§12.2; L-D-1 #630): no role is ``serve``, which keeps today's flags."""

from __future__ import annotations

import io
import os
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import prks_app
from backend.version import PRKS_VERSION
from tests.install_tree import install_tree

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class SplitRoleTests(unittest.TestCase):
    def test_no_role_is_serve(self) -> None:
        self.assertEqual(prks_app.split_role([]), ("serve", []))
        self.assertEqual(prks_app.split_role(["--testing", "--port", "8070"]), ("serve", ["--testing", "--port", "8070"]))

    def test_named_roles(self) -> None:
        for role in ("serve", "migrate", "worker", "admin"):
            with self.subTest(role=role):
                self.assertEqual(prks_app.split_role([role, "--testing"]), (role, ["--testing"]))

    def test_a_role_is_only_the_first_argument(self) -> None:
        self.assertEqual(prks_app.split_role(["--testing", "migrate"]), ("serve", ["--testing", "migrate"]))

    def test_role_parsers_take_the_storage_root(self) -> None:
        for role in ("migrate", "worker"):
            with self.subTest(role=role):
                args = prks_app.build_role_parser(role).parse_args(["--testing", "--storage-root", "/x"])
                self.assertTrue(args.testing)
                self.assertEqual(args.storage_root, "/x")

    def test_serve_keeps_its_flags(self) -> None:
        args = prks_app.build_parser().parse_args(["--testing", "--port", "8070"])
        self.assertEqual(args.port, 8070)

    def test_every_role_passes_the_dependency_gate_first(self) -> None:
        class Gate(Exception):
            pass

        for role in ("migrate", "worker", "admin"):
            with self.subTest(role=role):
                with patch("backend.runtime.dependency_check.ensure_runtime_or_exit", side_effect=Gate):
                    with self.assertRaises(Gate):
                        prks_app.run_role(role, ["--help"] if role != "admin" else ["bootstrap", "--help"])

    def test_a_proven_compose_connection_pinned_to_its_bridge_address_reaches_the_role(self) -> None:
        # The proof pins host=db to the address it reached; on a Compose bridge that is not loopback.
        named = "postgresql://prks:pw@db:5432/prks_testing"
        pinned = "host=db port=5432 hostaddr=172.18.0.5 user=prks password=pw dbname=prks_testing"
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
        env["PRKS_DATABASE_URL"] = named
        for role, runner in (("migrate", "run_migrate"), ("worker", "run_worker")):
            with self.subTest(role=role), tempfile.TemporaryDirectory() as root, \
                    patch.dict(os.environ, env, clear=True), \
                    patch("backend.runtime.dependency_check.ensure_runtime_or_exit"), \
                    patch.object(prks_app, "refuse_source_checkout"), \
                    patch.object(prks_app, "refuse_untested_database", return_value=pinned), \
                    patch.object(prks_app, "configure_malware_scan"), \
                    patch("backend.db.config.testing_owner_conninfo", return_value=None), \
                    patch(f"backend.runtime.process_roles.{runner}", return_value=0) as run, \
                    patch("backend.db.database.Database", side_effect=lambda config: config):
                self.assertEqual(prks_app.run_role(role, ["--testing", "--storage-root", root]), 0)
                self.assertEqual(os.environ["PRKS_DATABASE_URL"], named)
                config = run.call_args.kwargs["open_database"](os.environ)
                self.assertEqual(config.conninfo, pinned)
        # An operator-supplied bridge address is still refused.
        from backend.db.config import load_database_config
        from backend.db.errors import DatabaseConfigError

        with self.assertRaises(DatabaseConfigError) as refused:
            load_database_config({"PRKS_DATABASE_URL": pinned}, role="worker")
        self.assertEqual(refused.exception.reason, "tls_unverified")

    def test_migrate_without_a_database_url_exits_2(self) -> None:
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
        proc = subprocess.run(
            [sys.executable, "prks_app.py", "migrate", "--testing"],
            cwd=_ROOT, env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertIn("PRKS_DATABASE_URL", proc.stderr)

    def test_serve_refuses_unusable_tls_before_touching_anything(self) -> None:
        # #1339: the HTTP settings are checked before the database or the
        # storage root; the error names the variable, never the path.
        with tempfile.TemporaryDirectory() as root:
            env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
            env.update(PRKS_STORAGE=root, PRKS_TLS_CERT_FILE=os.path.join(root, "hidden-name.pem"))
            proc = subprocess.run(
                [sys.executable, "prks_app.py", "--testing"],
                cwd=_ROOT, env=env, capture_output=True, text=True, timeout=120,
            )
            self.assertEqual(proc.returncode, 2, proc.stderr)
            self.assertIn("PRKS cannot start its HTTP server", proc.stderr)
            self.assertIn("PRKS_TLS_KEY_FILE", proc.stderr)
            self.assertNotIn("hidden-name", proc.stderr)
            self.assertEqual(os.listdir(root), [])


class VersionLogTests(unittest.TestCase):
    def test_each_role_of_an_installation_names_its_version_and_a_command_does_not(self):
        for role in ("serve", "worker", "migrate"):
            with self.subTest(role), self.assertLogs("prks", "INFO") as logged:
                prks_app.log_version(role)
            self.assertEqual(logged.records[0].getMessage(), f"prks_starting role={role} version={PRKS_VERSION}")
        with self.assertNoLogs("prks"):
            prks_app.log_version("admin")


class SourceCheckoutTests(unittest.TestCase):
    """ASVS 13.4.1: ``serve``, ``worker`` and ``migrate`` refuse a Git checkout outside ``--testing``."""

    REFUSAL = "refuses to run a Library from a Git checkout"

    def tree(self, root: str, *, git: bool) -> str:
        tree = os.path.join(root, "tree")
        os.makedirs(tree)
        if git:
            os.mkdir(os.path.join(tree, ".git"))
        app = os.path.join(tree, "prks_app.py")
        open(app, "w", encoding="utf-8").close()
        return app

    def refused(self, app_file: str, *, testing: bool = False) -> bool:
        with patch("sys.stderr", new_callable=io.StringIO) as err:
            try:
                prks_app.refuse_source_checkout(testing, app_file)
            except SystemExit as exc:
                self.assertEqual(exc.code, 2)
                self.assertIn(self.REFUSAL, err.getvalue())
                return True
        return False

    def test_a_checkout_is_refused_outside_testing(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            app = self.tree(root, git=True)
            self.assertTrue(self.refused(app))
            self.assertFalse(self.refused(app, testing=True))

    def test_a_git_file_counts_as_a_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            app = self.tree(root, git=False)
            with open(os.path.join(root, "tree", ".git"), "w", encoding="utf-8") as handle:
                handle.write("gitdir: elsewhere\n")
            self.assertTrue(self.refused(app))

    def test_a_symlinked_launcher_does_not_hide_the_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            app = self.tree(root, git=True)
            launcher = os.path.join(root, "bin")
            os.mkdir(launcher)
            os.symlink(app, os.path.join(launcher, "prks_app.py"))
            self.assertTrue(self.refused(os.path.join(launcher, "prks_app.py")))

    def test_a_release_tree_inside_another_repository_passes(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            os.mkdir(os.path.join(root, ".git"))
            self.assertFalse(self.refused(self.tree(root, git=False)))

    def test_every_role_refuses_a_checkout_before_it_reads_its_configuration(self) -> None:
        # The roles run outside --testing with no database setting: the
        # checkout refusal comes first, and nothing else is reached.
        with tempfile.TemporaryDirectory() as root:
            checkout = install_tree(os.path.join(root, "checkout"))
            (checkout / ".git").mkdir()
            env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
            env.update(HOME=root, PRKS_LOG_FILE=os.path.join(root, "errors.log"))
            for args in ((), ("worker",), ("migrate",)):
                with self.subTest(args=args):
                    proc = subprocess.run(
                        [sys.executable, "prks_app.py", *args, "--storage-root", os.path.join(root, "library")],
                        cwd=checkout, env=env, capture_output=True, text=True, timeout=120,
                    )
                    self.assertEqual(proc.returncode, 2, proc.stderr)
                    self.assertIn(self.REFUSAL, proc.stderr)
                    self.assertFalse(os.path.exists(os.path.join(root, "library")))

    def test_the_launcher_is_the_only_way_to_start_a_role(self) -> None:
        # A module that runs as a script would start outside the checkout refusal.
        # admin has its own launcher route; the rest are confined children, reports or the read-only log follower.
        entry_points = sorted(
            os.path.relpath(os.path.join(folder, name), _ROOT)
            for folder, _, names in os.walk(os.path.join(_ROOT, "backend"))
            for name in names
            if name.endswith(".py")
            and '__name__ == "__main__"' in open(os.path.join(folder, name), encoding="utf-8").read()
        )
        self.assertEqual(entry_points, [
            "backend/domain/identity/admin.py",
            "backend/media/epub.py",
            "backend/media/pdf_thumbnail.py",
            "backend/media/person_image.py",
            "backend/media/picture_tiles.py",
            "backend/pdf/pdf_details.py",
            "backend/pdf/pdf_facts.py",
            "backend/pdf/pdf_marked_text.py",
            "backend/pdf/pdf_page_labels.py",
            "backend/pdf/pdf_repair.py",
            "backend/pdf/pdf_text.py",
            "backend/runtime/config_reference.py",
            "backend/runtime/restricted_process.py",
            "backend/runtime/security_log_follow.py",
        ])
        self.assertEqual(
            [name for name in ("worker", "migrate", "serve") if os.path.exists(
                os.path.join(_ROOT, "backend", name, "__main__.py"))],
            [],
        )


# What serve_identity reads to print the browser setup address (#612).
_HTTP = SimpleNamespace(tls=None)
_SETTINGS = SimpleNamespace(public_origin=None)


class ServeIdentityClosesThePoolTests(unittest.TestCase):
    """Every exit after the pool opens closes it (Python 3.14 refuses the finaliser's join)."""

    def run_serve(self, **patches):
        db = MagicMock()
        args = SimpleNamespace(port=None, testing=True, host="127.0.0.1")
        config = SimpleNamespace(mode="testing")
        with patch.multiple(prks_app, **patches):
            try:
                prks_app.serve_identity(args, config, (db, _SETTINGS), http_settings=_HTTP)
            except SystemExit as exc:
                return db, exc.code
        return db, None

    def test_a_storage_root_refusal_closes_the_pool_and_keeps_its_exit_status(self) -> None:
        db, code = self.run_serve(open_storage=MagicMock(side_effect=SystemExit(2)))
        self.assertEqual(code, 2)
        db.close.assert_called_once_with()

    def test_a_start_check_refusal_closes_the_pool(self) -> None:
        db, code = self.run_serve(
            open_storage=MagicMock(return_value=MagicMock(root_real="/srv/prks")), refuse_sqlite_catalogue=MagicMock(),
            attach_security_log=MagicMock(),
            start_identity=MagicMock(side_effect=SystemExit(2)),
        )
        self.assertEqual(code, 2)
        db.close.assert_called()

    def test_a_failure_after_identity_closes_the_pool(self) -> None:
        db = MagicMock()
        args = SimpleNamespace(port=None, testing=True, host="127.0.0.1")
        with patch.multiple(
            prks_app, open_storage=MagicMock(return_value=MagicMock(root_real="/srv/prks")), refuse_sqlite_catalogue=MagicMock(),
            attach_security_log=MagicMock(),
            start_identity=MagicMock(), start_jobs=MagicMock(side_effect=RuntimeError("jobs")),
        ), self.assertRaises(RuntimeError):
            prks_app.serve_identity(args, SimpleNamespace(mode="testing"), (db, _SETTINGS), http_settings=_HTTP)
        db.close.assert_called_once_with()

    def test_a_normal_stop_closes_the_pool(self) -> None:
        db, code = self.run_serve(
            open_storage=MagicMock(return_value=MagicMock(root_real="/srv/prks")), refuse_sqlite_catalogue=MagicMock(),
            attach_security_log=MagicMock(), start_identity=MagicMock(),
            start_jobs=MagicMock(return_value=None), bind_storage=MagicMock(),
            setup_logging=MagicMock(), readiness_for=MagicMock(), run_server=MagicMock(),
        )
        self.assertIsNone(code)
        db.close.assert_called_once_with()

if __name__ == "__main__":
    unittest.main()
