"""``prks_app.py`` roles (§12.2; L-D-1 #630): no role is ``serve``, which keeps today's flags."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import prks_app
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


class SourceCheckoutTests(unittest.TestCase):
    """ASVS 13.4.1: ``serve``, ``worker`` and ``migrate`` refuse a Git checkout outside ``--testing``."""

    REFUSAL = "refuses to run a Library from a Git checkout"

    def run_app(self, cwd: str, root: str, *args: str) -> subprocess.CompletedProcess[str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
        env.update(HOME=root, PRKS_LOG_FILE=os.path.join(root, "errors.log"))
        return subprocess.run(
            [sys.executable, "prks_app.py", *args, "--storage-root", os.path.join(root, "library")],
            cwd=cwd, env=env, capture_output=True, text=True, timeout=120,
        )

    def test_a_checkout_refuses_every_role_without_testing(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            checkout = install_tree(os.path.join(root, "checkout"))
            (checkout / ".git").mkdir()
            for args in ((), ("worker",), ("migrate",)):
                with self.subTest(args=args):
                    proc = self.run_app(str(checkout), root, *args)
                    self.assertEqual(proc.returncode, 2, proc.stderr)
                    self.assertIn(self.REFUSAL, proc.stderr)
                    self.assertFalse(os.path.exists(os.path.join(root, "library")))

    def test_a_tree_without_git_metadata_passes_the_check(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            tree = install_tree(os.path.join(root, "release"))
            for args in ((), ("worker",), ("migrate",)):
                with self.subTest(args=args):
                    proc = self.run_app(str(tree), root, *args)
                    self.assertNotIn(self.REFUSAL, proc.stderr)

    def test_a_testing_run_from_a_checkout_passes_the_check(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            checkout = install_tree(os.path.join(root, "checkout"))
            (checkout / ".git").write_text("gitdir: elsewhere\n", encoding="utf-8")
            for args in (("--testing",), ("worker", "--testing"), ("migrate", "--testing")):
                with self.subTest(args=args):
                    proc = self.run_app(str(checkout), root, *args)
                    self.assertNotIn(self.REFUSAL, proc.stderr)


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
