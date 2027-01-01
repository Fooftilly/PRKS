"""The configuration contract (#612 Phase A): ``backend/runtime/config_reference.py``.

Every ``PRKS_*`` name the backend reads is listed, with its scope; Compose
variables match ``.env.example`` and ``docker-compose.yml``; the generated
reference is current; an invalid or retired value stops every role before it
touches anything, without echoing the value.
"""

from __future__ import annotations

import ast
import contextlib
import io
import os
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

import prks_app
from backend.runtime import config_reference, switches
from backend.runtime.config_reference import BY_KEY, Scope, effective, problems, render_reference

ROOT = Path(__file__).resolve().parents[1]
_NAME = re.compile(r"^PRKS_[A-Z0-9_]+$")


def literal_names() -> set[str]:
    """Every string literal that is exactly a ``PRKS_*`` name in the backend and prks_app.py."""
    names: set[str] = set()
    for path in [ROOT / "prks_app.py", *sorted((ROOT / "backend").rglob("*.py"))]:
        if path.name == "config_reference.py":
            continue
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and _NAME.match(node.value):
                names.add(node.value)
    return names


class InventoryTests(unittest.TestCase):
    def test_every_name_the_code_reads_is_listed(self) -> None:
        unlisted = sorted(literal_names() - set(BY_KEY))
        self.assertEqual(unlisted, [], "add these to backend/runtime/config_reference.py SETTINGS")

    def test_every_listed_process_setting_is_still_read(self) -> None:
        read = literal_names()
        stale = sorted(
            s.key for s in config_reference.SETTINGS
            if s.scope in (Scope.DEPLOYMENT, Scope.INTERNAL) and s.key not in read
        )
        self.assertEqual(stale, [], "these are listed but no longer read; retire or remove them")

    def test_compose_variables_match_env_example_and_the_compose_file(self) -> None:
        example = {
            line.split("=", 1)[0]
            for line in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines()
            if line and not line.startswith("#") and "=" in line
        }
        compose = set(re.findall(r"\$\{([A-Z0-9_]+)", (ROOT / "docker-compose.yml").read_text(encoding="utf-8")))
        for name in sorted(example | compose):
            with self.subTest(name=name):
                self.assertIn(name, BY_KEY)
                self.assertIn(BY_KEY[name].scope, (Scope.COMPOSE, Scope.DEPLOYMENT))

    def test_compose_web_passes_a_retired_session_key_only_when_it_is_set(self) -> None:
        import yaml

        web = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))["services"]["web"]
        for key in ("PRKS_SESSION_IDLE_DAYS", "PRKS_SESSION_MAX_DAYS"):
            with self.subTest(key=key):
                self.assertIs(BY_KEY[key].scope, Scope.RETIRED)
                # No value: Compose takes it from .env or the shell, and leaves it out when neither sets it.
                self.assertIn(key, web["environment"])
                self.assertIsNone(web["environment"][key])

    def test_the_library_settings_are_the_ones_the_api_has(self) -> None:
        from backend.domain.settings import app_settings

        api = {app_settings.ANNOTATION_AUTHOR, app_settings.BIBTEX_EXPORT_FIELDS, app_settings.CITATION_STYLE,
               app_settings.HIGHLIGHT_MEANINGS}
        self.assertEqual({s.key for s in config_reference.in_scope(Scope.LIBRARY)}, api)
        self.assertTrue(all(s.editable_in_browser and not s.restart for s in config_reference.in_scope(Scope.LIBRARY)))
        self.assertFalse(any(s.editable_in_browser for s in config_reference.in_scope(Scope.DEPLOYMENT)))

    def test_the_generated_reference_is_current(self) -> None:
        current = Path(config_reference.DOC_PATH).read_text(encoding="utf-8")
        self.assertEqual(current, render_reference(), "run: python -m backend.runtime.config_reference --write")


class ValidationTests(unittest.TestCase):
    def test_valid_and_unset_values_pass(self) -> None:
        env = {
            "PRKS_LOG_LEVEL": "debug", "PRKS_LOG_RETENTION_DAYS": "30", "PRKS_PERF_SLOW_MS": "12.5",
            "PRKS_PERF_LOG_SLOW": "on", "PRKS_PDF_LINEARIZE": "0",
            "PRKS_EMBEDDED_WORKER": "1", "PRKS_BACKUP_MAX_UPLOAD_BYTES": "1024", "PRKS_LOG_FILE_LEVEL": "",
        }
        self.assertEqual(problems(env), [])
        self.assertEqual(problems({}), [])

    def test_invalid_values_name_the_variable_never_the_value(self) -> None:
        bad = {
            "PRKS_LOG_LEVEL": "loud-secret", "PRKS_LOG_RETENTION_DAYS": "0", "PRKS_PERF_SLOW_MS": "nan",
            "PRKS_PERF_LOG_SLOW": "maybe", "PRKS_PDF_LINEARIZE": "2",
            "PRKS_BACKUP_MAX_UPLOAD_BYTES": "-1",
        }
        found = problems(bad)
        self.assertEqual(len(found), len(bad))
        for key, value in bad.items():
            with self.subTest(key=key):
                self.assertTrue(any(message.startswith(key + " ") for message in found))
                self.assertFalse(any(value in message for message in found if value not in ("0", "2", "-1")))

    def test_an_unknown_testing_value_is_refused(self) -> None:
        for word in ("1", "true", "YES", " on ", "0", "false", "no", "off", "", " "):
            with self.subTest(word=word):
                self.assertEqual(problems({"PRKS_TESTING": word}), [])
        self.assertEqual(problems({"PRKS_TESTING": "ture"}), [f"PRKS_TESTING {switches.RULE}."])

    def test_a_retired_key_is_refused_whatever_its_value(self) -> None:
        for value in ("postgres", ""):
            found = problems({"PRKS_LIBRARY_BACKEND": value, "PRKS_FOR_PROCESSING_DIR": "/x"})
            self.assertEqual(len(found), 2)
            self.assertIn("PRKS_LIBRARY_BACKEND is no longer read", found[0])
            self.assertIn("Remove PRKS_LIBRARY_BACKEND", found[0])
            self.assertIn("PRKS_DATABASE_URL", found[0])

    def test_effective_values_hide_secrets_and_invalid_values(self) -> None:
        rows = {row.key: row for row in effective({
            "PRKS_DATABASE_URL": "postgresql://u:hunter2@db/prks", "PRKS_HTTP_THREADS": "8",
            "PRKS_LOG_LEVEL": "hunter2",
        })}
        self.assertEqual((rows["PRKS_DATABASE_URL"].shown, rows["PRKS_DATABASE_URL"].source),
                         ("(set, hidden)", "environment"))
        self.assertEqual(rows["PRKS_LOG_LEVEL"].shown, "(invalid)")
        self.assertEqual((rows["PRKS_HTTP_THREADS"].shown, rows["PRKS_HTTP_THREADS"].source), ("8", "environment"))
        self.assertEqual(rows["PRKS_SESSION_IDLE_MINUTES"].source, "default")
        self.assertNotIn("UID", rows)  # only deployment settings


class AppTests(unittest.TestCase):
    def run_check(self, env: dict[str, str], *argv: str) -> tuple[int, str]:
        out = io.StringIO()
        code = prks_app.run_config(["check", *argv], env, out=out)
        return code, out.getvalue()

    def test_config_check_accepts_a_usable_configuration(self) -> None:
        code, text = self.run_check({"PRKS_DATABASE_URL": "postgresql://u:hunter2@db/prks"})
        self.assertEqual(code, 0, text)
        self.assertIn("configuration: OK", text)
        self.assertNotIn("hunter2", text)

    def test_config_check_reports_every_problem(self) -> None:
        code, text = self.run_check({
            "PRKS_HTTP_THREADS": "0", "PRKS_AUTH": "nobody", "PRKS_LOG_LEVEL": "x",
            "PRKS_TRUSTED_HOSTS": "http://bad/", "PRKS_LIBRARY_BACKEND": "postgres",
        })
        self.assertEqual(code, 2)
        for fragment in ("PRKS_HTTP_THREADS", "PRKS_AUTH", "PRKS_LOG_LEVEL", "PRKS_TRUSTED_HOSTS",
                         "PRKS_LIBRARY_BACKEND", "PRKS_DATABASE_URL"):
            with self.subTest(fragment=fragment):
                self.assertIn(fragment, text)
        self.assertIn("configuration: 6 problem(s)", text)

    def test_config_check_hides_values_its_parsers_refuse(self) -> None:
        code, text = self.run_check({
            "PRKS_DATABASE_URL": "postgresql://u:pw@db/prks",
            "PRKS_HTTP_THREADS": "hunter2", "PRKS_AUTH": "hunter3",
        })
        self.assertEqual(code, 2)
        self.assertNotIn("hunter2", text)
        self.assertNotIn("hunter3", text)
        self.assertRegex(text, r"PRKS_HTTP_THREADS +\(invalid\)")

    def test_config_check_names_every_problem_of_one_parser(self) -> None:
        code, text = self.run_check({
            "PRKS_DATABASE_URL": "postgresql://u:pw@db/prks",
            "PRKS_SESSION_IDLE_MINUTES": "bad", "PRKS_TRUSTED_PROXIES": "bad",
        })
        self.assertEqual(code, 2)
        lines = [line for line in text.splitlines() if line.startswith("problem: ")]
        self.assertEqual(len(lines), 2, text)
        self.assertTrue(any("PRKS_SESSION_IDLE_MINUTES" in line for line in lines), text)
        self.assertTrue(any("PRKS_TRUSTED_PROXIES" in line for line in lines), text)

    def test_config_check_reports_a_malformed_public_origin(self) -> None:
        code, text = self.run_check({
            "PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_PUBLIC_ORIGIN": "https://[::1",
        })
        self.assertEqual(code, 2)
        self.assertIn("problem: PRKS_PUBLIC_ORIGIN must be an origin", text)

    def test_config_check_shows_the_selected_storage_root(self) -> None:
        with tempfile.TemporaryDirectory() as chosen:
            code, text = self.run_check(
                {"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_STORAGE": "/srv/library-a"},
                "--storage-root", chosen,
            )
        self.assertEqual(code, 0, text)
        self.assertRegex(text, r"PRKS_STORAGE +" + re.escape(os.path.abspath(chosen)) + r" +\(selected by cli\)")
        self.assertNotIn("/srv/library-a", text)

    def test_config_check_probes_a_certificate_with_its_key(self) -> None:
        from tests.tls_certificate import self_signed

        with tempfile.TemporaryDirectory() as directory:
            cert, key = self_signed(directory)
            base = {"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks"}
            code, text = self.run_check({**base, "PRKS_TLS_CERT_FILE": cert, "PRKS_TLS_KEY_FILE": key})
            self.assertEqual(code, 0, text)
            code, text = self.run_check({**base, "PRKS_TLS_CERT_FILE": cert})
        self.assertEqual(code, 2)
        self.assertEqual(text.count("problem: "), 1, text)
        self.assertIn("must be set together", text)
        self.assertRegex(text, r"PRKS_TLS_CERT_FILE +\(invalid\)")

    def test_config_check_keeps_the_storage_precedence(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            malformed = os.path.join(directory, "config.json")
            Path(malformed).write_text("{not json", encoding="utf-8")
            base = {"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_CONFIG_FILE": malformed}
            root = os.path.join(directory, "root")
            os.mkdir(root)
            code, text = self.run_check({**base, "PRKS_STORAGE": root})
            self.assertEqual(code, 0, text)  # PRKS_STORAGE wins; the bootstrap file is never read
            code, text = self.run_check(base)
        self.assertEqual(code, 2)
        self.assertIn("bootstrap configuration file is not usable", text)

    def test_config_check_refuses_a_root_a_start_would_refuse(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            a_file = os.path.join(directory, "plain-file")
            Path(a_file).write_text("", encoding="utf-8")
            cases = {
                a_file: "is not a directory",
                os.path.join(directory, "absent", "root"): "parent directory of the storage root",
            }
            for root, expected in cases.items():
                with self.subTest(root=root):
                    code, text = self.run_check(
                        {"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_STORAGE": root}
                    )
                    self.assertEqual(code, 2, text)
                    self.assertIn(expected, text)
                    self.assertRegex(text, r"PRKS_STORAGE +" + re.escape(root) + r" +\(selected by env; refused\)")
            self.assertFalse(os.path.exists(os.path.join(directory, "absent")))

    def test_config_check_refuses_a_log_file_a_start_would_refuse(self) -> None:
        # A start refuses a log file on the root's marker, a root lock or the
        # bootstrap file (a symlink to one too); the check does the same,
        # read-only.
        with tempfile.TemporaryDirectory() as directory:
            root = os.path.join(directory, "root")
            os.mkdir(root)
            alias = os.path.join(directory, "alias.log")
            os.symlink(os.path.join(root, "prks-root.json"), alias)
            bootstrap = os.path.join(directory, "prks.json")
            before = sorted(os.listdir(root))
            for log_file in (
                os.path.join(root, "prks-root.json"),
                os.path.join(root, ".prks-maintenance", "root.lock"),
                alias,
                bootstrap,
                bootstrap + ".lock",
            ):
                with self.subTest(log_file=log_file):
                    code, text = self.run_check({
                        "PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_CONFIG_FILE": bootstrap,
                        "PRKS_STORAGE": root, "PRKS_LOG_FILE": log_file,
                    })
                    self.assertEqual(code, 2, text)
                    self.assertIn("cannot be the storage root marker", text)
                    self.assertRegex(text, r"PRKS_LOG_FILE +\(invalid\)")
                    self.assertRegex(text, r"PRKS_STORAGE +" + re.escape(root) + r" +\(selected by env\)")
            self.assertEqual(sorted(os.listdir(root)), before)

    def test_reset_needs_the_testing_owner_connection(self) -> None:
        from backend.db.testing_guard import TestingTarget

        # Dropping the schemas takes the owner; the runtime URL alone is refused before anything.
        config = type("Config", (), {"root": "/nonexistent-root"})()
        url = {"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks_testing"}
        owner = "postgresql://o:pw@db/prks_testing"
        with mock.patch("backend.runtime.testing_reset.main_reset") as main_reset:
            with contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit) as refused:
                prks_app.reset_testing_instance(config, url)
            self.assertEqual(refused.exception.code, 2)
            self.assertIn("PRKS_TESTING_OWNER_DATABASE_URL", err.getvalue())
            self.assertEqual(main_reset.call_count, 0)
            pinned = TestingTarget(runtime_conninfo="runtime-pinned", owner_conninfo="owner-pinned")
            with mock.patch.object(prks_app, "refuse_untested_pair", return_value=pinned) as pair:
                prks_app.reset_testing_instance(config, {**url, "PRKS_TESTING_OWNER_DATABASE_URL": owner})
            pair.assert_called_once_with(url["PRKS_DATABASE_URL"], owner)
            main_reset.assert_called_once_with("owner-pinned", "/nonexistent-root", runtime_conninfo="runtime-pinned")

    def test_testing_default_names_the_local_owner_only_with_the_local_database(self) -> None:
        from backend.db import config as db_config

        env = db_config.with_testing_default({})
        self.assertEqual(env["PRKS_DATABASE_URL"], db_config.TESTING_DEFAULT_DATABASE_URL)
        self.assertEqual(db_config.testing_owner_conninfo(env), db_config.TESTING_OWNER_DATABASE_URL)
        named = db_config.with_testing_default({"PRKS_DATABASE_URL": "postgresql://u:pw@db/x"})
        self.assertIsNone(db_config.testing_owner_conninfo(named))
        # The URL scripts/dev-postgres prints, exported: the documented alternative to unsetting.
        printed = db_config.with_testing_default({"PRKS_DATABASE_URL": db_config.TESTING_DEFAULT_DATABASE_URL})
        self.assertEqual(db_config.testing_owner_conninfo(printed), db_config.TESTING_OWNER_DATABASE_URL)
        other_owner = "postgresql://o:pw@127.0.0.1:55433/prks_testing"
        kept = db_config.with_testing_default({"PRKS_DATABASE_URL": db_config.TESTING_DEFAULT_DATABASE_URL,
                                               "PRKS_TESTING_OWNER_DATABASE_URL": other_owner})
        self.assertEqual(db_config.testing_owner_conninfo(kept), other_owner)
        from_file = db_config.with_testing_default({"PRKS_DATABASE_URL_FILE": "/run/secrets/url"})
        self.assertIsNone(db_config.testing_owner_conninfo(from_file))

    def test_the_printed_dev_postgres_url_is_the_testing_default(self) -> None:
        from backend.db import config as db_config

        script = (ROOT / "scripts" / "dev-postgres").read_text(encoding="utf-8")
        port = re.search(r"^PORT=(\d+)$", script, re.M)
        url = re.search(r'^URL="(.*)"$', script, re.M)
        assert port is not None and url is not None
        self.assertEqual(url.group(1).replace("${PORT}", port.group(1)), db_config.TESTING_DEFAULT_DATABASE_URL)

    def test_reset_with_the_printed_url_uses_the_local_owner(self) -> None:
        from backend.db import config as db_config
        from backend.db.testing_guard import TestingTarget

        config = mock.Mock(root="/nonexistent-root")
        env = {"PRKS_DATABASE_URL": db_config.TESTING_DEFAULT_DATABASE_URL}
        prks_app.enter_testing_mode(env)
        pinned = TestingTarget(runtime_conninfo="runtime-pinned", owner_conninfo="owner-pinned")
        with mock.patch.object(prks_app, "refuse_untested_pair", return_value=pinned) as pair, \
                mock.patch("backend.runtime.testing_reset.main_reset") as main_reset:
            prks_app.reset_testing_instance(config, env)
        pair.assert_called_once_with(db_config.TESTING_DEFAULT_DATABASE_URL, db_config.TESTING_OWNER_DATABASE_URL)
        main_reset.assert_called_once()

    def test_config_check_accepts_a_safe_log_file_over_an_unsafe_default(self) -> None:
        # The root's default log is a link to its marker; a start uses the
        # override instead, so the check must not judge the unused default.
        with tempfile.TemporaryDirectory() as directory:
            root = os.path.join(directory, "root")
            os.mkdir(root)
            os.symlink(os.path.join(root, "prks-root.json"), os.path.join(root, "prks-errors.log"))
            code, text = self.run_check({
                "PRKS_DATABASE_URL": "postgresql://u:pw@db/prks",
                "PRKS_STORAGE": root, "PRKS_LOG_FILE": os.path.join(directory, "prks.log"),
            })
            self.assertEqual(code, 0, text)
            self.assertNotIn("problem: ", text)
            # Without the override, the default itself is refused.
            code, text = self.run_check({"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_STORAGE": root})
            self.assertEqual(code, 2, text)
            self.assertIn("cannot be the storage root marker", text)

    def test_config_check_checks_a_value_another_problem_would_hide(self) -> None:
        # Loopback-owner on a public address stops the auth parser before it
        # reads PRKS_TRUSTED_PROXIES; the probe still reaches the value.
        code, text = self.run_check(
            {"PRKS_TRUSTED_PROXIES": "hunter9"}, "--testing", "--host", "0.0.0.0",
        )
        self.assertEqual(code, 2)
        self.assertNotIn("hunter9", text)
        self.assertEqual(text.count("problem: "), 2, text)
        self.assertIn("problem: PRKS_TRUSTED_PROXIES", text)
        self.assertRegex(text, r"PRKS_TRUSTED_PROXIES +\(invalid\)")

    def test_config_check_names_problems_one_parser_would_stop_before(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            missing = os.path.join(directory, "absent-url")
            code, text = self.run_check({
                "PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_DATABASE_URL_FILE": missing,
                "PRKS_STORAGE": str(ROOT / "data"), "PRKS_LOG_FILE": str(ROOT / "data" / "prks.log"),
            }, "--testing")
        self.assertEqual(code, 2)
        problems_found = [line for line in text.splitlines() if line.startswith("problem: ")]
        for key in ("PRKS_DATABASE_URL_FILE", "PRKS_LOG_FILE", "PRKS_STORAGE"):
            with self.subTest(key=key):
                self.assertTrue(any(key in line for line in problems_found), text)
                self.assertRegex(text, key + r" +\(invalid\)")

    def test_config_check_marks_every_value_a_conflict_names(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            url_file = os.path.join(directory, "url")
            Path(url_file).write_text("postgresql://u:pw@db/prks\n", encoding="utf-8")
            code, text = self.run_check({"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks",
                                         "PRKS_DATABASE_URL_FILE": url_file})
        self.assertEqual(code, 2)
        self.assertEqual(text.count("problem: "), 1, text)
        self.assertRegex(text, r"PRKS_DATABASE_URL_FILE +\(invalid\)")
        # --testing allows loopback-owner, so only the public bind refuses it.
        code, text = self.run_check({"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks",
                                     "PRKS_AUTH": "loopback-owner"}, "--testing", "--host", "0.0.0.0")
        self.assertEqual(code, 2)
        self.assertRegex(text, r"PRKS_AUTH +\(invalid\)")

    def test_config_check_shows_an_accepted_pool_size(self) -> None:
        code, text = self.run_check({"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_DB_POOL_MAX": "12"})
        self.assertEqual(code, 0, text)
        self.assertRegex(text, r"PRKS_DB_POOL_MAX +12 +\(environment\)")
        code, text = self.run_check({"PRKS_DB_POOL_MAX": "-3"})
        self.assertEqual(code, 2)
        self.assertRegex(text, r"PRKS_DB_POOL_MAX +\(invalid\)")

    def test_log_levels_accept_the_logging_aliases(self) -> None:
        for name in ("warn", "FATAL", "NOTSET", "Warning"):
            with self.subTest(name=name):
                self.assertEqual(problems({"PRKS_LOG_LEVEL": name, "PRKS_LOG_FILE_LEVEL": name}), [])
        self.assertEqual(len(problems({"PRKS_LOG_LEVEL": "BASIC_FORMAT"})), 1)

    def test_config_check_reports_a_retired_key_once(self) -> None:
        code, text = self.run_check({"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_FOR_PROCESSING_DIR": "/x"})
        self.assertEqual(code, 2)
        self.assertEqual(text.count("problem: "), 1, text)

    def test_config_check_testing_uses_the_testing_defaults(self) -> None:
        code, text = self.run_check({}, "--testing")
        self.assertEqual(code, 0, text)

    def test_config_check_testing_parses_the_owner_url_as_a_start_does(self) -> None:
        secret = "s3cr3t-owner-value"
        bad = f"postgresql://o:{secret}@db/x?sslmode"  # a key without a value: libpq refuses it
        url = {"PRKS_DATABASE_URL": "postgresql://u:pw@db/x"}
        code, text = self.run_check({**url, "PRKS_TESTING_OWNER_DATABASE_URL": bad}, "--testing")
        self.assertEqual(code, 2, text)
        self.assertIn("PRKS_TESTING_OWNER_DATABASE_URL cannot be parsed", text)
        self.assertNotIn(secret, text)
        code, text = self.run_check(
            {**url, "PRKS_TESTING_OWNER_DATABASE_URL": "postgresql://o:pw@db/x"}, "--testing")
        self.assertEqual(code, 0, text)
        code, text = self.run_check({**url, "PRKS_TESTING_OWNER_DATABASE_URL": bad})
        self.assertEqual(code, 0, text)  # only --testing reads it

    def test_config_check_reports_an_unknown_testing_value_once(self) -> None:
        for flags in ((), ("--testing",)):
            with self.subTest(flags=flags):
                code, text = self.run_check(
                    {"PRKS_DATABASE_URL": "postgresql://u:pw@db/prks", "PRKS_TESTING": "ture"}, *flags)
                self.assertEqual(code, 2)
                self.assertEqual(text.count("problem: "), 1, text)
                self.assertIn(f"problem: PRKS_TESTING {switches.RULE}.", text)
                self.assertNotIn("ture", text)

    def test_every_command_stops_on_an_unknown_testing_value(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "library"
            env = {key: value for key, value in os.environ.items() if not key.startswith("PRKS_")}
            env |= {"PRKS_TESTING": "ture", "PRKS_STORAGE": str(root),
                    # Nothing listens here: a command that reached the database would say so instead.
                    "PRKS_DATABASE_URL": "postgresql://u:pw@127.0.0.1:1/prks"}
            commands = (["serve"], ["migrate"], ["worker"], ["admin", "issue-bootstrap-token"],
                        ["storage", "choose", str(root)])
            started = [subprocess.Popen([sys.executable, "prks_app.py", *command], cwd=ROOT, env=env, text=True,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE) for command in commands]
            for command, process in zip(commands, started, strict=True):
                with self.subTest(command=command[0]):
                    out, err = process.communicate(timeout=60)
                    self.assertEqual(process.returncode, 2, err)
                    self.assertIn(f"PRKS_TESTING {switches.RULE}", err)
                    self.assertNotIn("ture", out + err)
            self.assertFalse(root.exists())

    def test_every_role_refuses_an_invalid_environment(self) -> None:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as caught:
            prks_app.refuse_invalid_environment({"PRKS_PERF_LOG_SLOW": "sometimes"})
        self.assertEqual(caught.exception.code, 2)
        self.assertIn("PRKS cannot start: PRKS_PERF_LOG_SLOW must be", stderr.getvalue())
        self.assertIn("python prks_app.py config check", stderr.getvalue())
        prks_app.refuse_invalid_environment({})  # nothing to refuse


if __name__ == "__main__":
    unittest.main()
