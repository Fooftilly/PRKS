"""``prks admin bootstrap`` (§9.2; L-ID-1 #626): issuance and completion are separate.

``issue-token`` stores a token and delivers it once (terminal, owner-only file
in the configuration directory, or the operator's ``PRKS_BOOTSTRAP_TOKEN_FILE``);
``complete`` consumes it while it creates the owner and Library. No token or
password reaches output or logs except the deliberate terminal delivery.
"""

from __future__ import annotations

import io
import json
import logging
import os
import stat
import threading
from typing import Any, Optional
from unittest import mock

import psycopg
from psycopg import sql

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.identity import admin, bootstrap_tokens, passwords
from backend.domain.identity.bootstrap_tokens import BootstrapToken
from backend.domain.identity.errors import RootPairingRefused
from backend.runtime import security_events
from backend.storage.errors import StorageRootInUse, StorageRootRefused
from backend.storage.root_marker import MARKER_FILENAME
from tests.pg.harness import fetch_one
from tests.pg.test_root_pairing import RootPairingTestCase

PASSWORD = "a long operator passphrase"


class _Tty(io.StringIO):
    def isatty(self) -> bool:
        return True


class _Records(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


class _Run:
    def __init__(self, code: int, out: str, err: str) -> None:
        self.code, self.out, self.err = code, out, err


class AdminBootstrapTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name = self.database("admin")
        self.root = self.new_root()
        self.config_dir = os.path.join(self.tmp, "home", ".config")
        self.env: dict[str, str] = {
            "HOME": os.path.join(self.tmp, "home"),
            "XDG_CONFIG_HOME": self.config_dir,
        }
        self.token_file = os.path.join(self.config_dir, "prks", bootstrap_tokens.TOKEN_FILE_NAME)
        self.password_file = self.secret_file("password", PASSWORD + "\n")
        self.addCleanup(security_events.detach)
        self.logs = io.StringIO()
        handler = logging.StreamHandler(self.logs)
        handler.setLevel(logging.DEBUG)
        root_logger = logging.getLogger()
        previous = root_logger.level
        root_logger.addHandler(handler)
        root_logger.setLevel(logging.DEBUG)
        self.addCleanup(root_logger.removeHandler, handler)
        self.addCleanup(root_logger.setLevel, previous)
        self.secrets: list[str] = [PASSWORD]

    def secret_file(self, name: str, text: str, mode: int = 0o600) -> str:
        path = os.path.join(self.tmp, name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(path, mode)
        return path

    def open_db(self, _env: Any) -> Database:
        return Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0))

    def run_cli(self, *argv: str, tty: bool = False, prompts: Optional[list[str]] = None,
                env: Optional[dict[str, str]] = None) -> _Run:
        out = _Tty() if tty else io.StringIO()
        err = io.StringIO()
        answers = list(prompts or [])
        code = admin.main(
            ["bootstrap", *argv],
            environ=env if env is not None else self.env,
            stdin=io.StringIO(),
            stdout=out,
            stderr=err,
            prompt=(lambda _label: answers.pop(0)) if prompts is not None else None,
            open_database=self.open_db,
        )
        return _Run(code, out.getvalue(), err.getvalue())

    def complete(self, *extra: str, **kwargs: Any) -> _Run:
        return self.run_cli(
            "complete", "--root", self.root, "--login", "owner", "--testing", *extra, **kwargs
        )

    def setup_state(self) -> Optional[str]:
        row = self.instance(self.name)
        return None if row is None else row["setup_state"]

    def token_rows(self) -> int:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            return fetch_one(conn.execute("SELECT count(*) FROM prks.bootstrap_tokens"))[0]

    def tearDown(self) -> None:
        logged = self.logs.getvalue()
        for secret in self.secrets:
            self.assertNotIn(secret, logged)
        super().tearDown()

    def assert_no_secret(self, run: _Run, *, allow_token_in_out: bool = False) -> None:
        for secret in self.secrets:
            self.assertNotIn(secret, run.err)
            if not (allow_token_in_out and secret != PASSWORD):
                self.assertNotIn(secret, run.out)

    # -- non-interactive: file in the configuration directory ----------------

    def test_cli_setup_records_its_security_event_in_the_root(self) -> None:
        issued = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(issued.code, 0, issued.err)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=self.token_file)
        done = self.complete("--password-file", self.password_file, env=env)
        self.assertEqual(done.code, 0, done.err)
        with open(os.path.join(self.root, security_events.FILE_NAME), encoding="utf-8") as handle:
            lines = [json.loads(line) for line in handle]
        self.assertEqual([(line["event"], line["outcome"]) for line in lines], [("setup.complete", "success")])

    def run_on_url(self, *argv: str) -> _Run:
        """One command as the operator runs it: the database comes from ``PRKS_DATABASE_URL``."""
        out, err = io.StringIO(), io.StringIO()
        env = dict(self.env, PRKS_DATABASE_URL=self.runtime_url, PRKS_BOOTSTRAP_TOKEN_FILE=self.token_file)
        return _Run(admin.main(argv, environ=env, stdin=io.StringIO(), stdout=out, stderr=err),
                    out.getvalue(), err.getvalue())

    def test_testing_commands_refuse_a_database_not_marked_for_testing(self) -> None:
        self.runtime_url = self.harness.conninfo(self.name)
        issued = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(issued.code, 0, issued.err)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        rows = self.token_rows()
        complete = ("bootstrap", "complete", "--login", "owner", "--password-file", self.password_file)
        commands = (
            complete, ("unlock-login", "owner"), ("reset-password", "owner"), ("reset-passkeys", "owner"),
            ("end-sessions", "--all"), ("disable-account", "owner"), ("rebuild-derived",), ("check-consistency",),
        )
        owner_url, marker = self.harness.owner_conninfo(self.name), self.harness.marker_of(self.name)

        def comment(value: Optional[str]) -> None:
            with psycopg.connect(owner_url, autocommit=True) as conn:
                conn.execute(sql.SQL("COMMENT ON DATABASE {} IS {}").format(
                    sql.Identifier(self.name), sql.Literal(value)))

        comment(None)
        try:
            for argv in commands:
                with self.subTest(command=argv[0]):
                    run = self.run_on_url(*argv, "--root", self.root, "--testing")
                    self.assertEqual((run.code, run.out), (admin.EXIT_USAGE, ""))
                    self.assertIn("--testing only uses a database marked for testing", run.err)
        finally:
            comment(marker)
        self.assertIsNone(self.setup_state())
        self.assertEqual(self.token_rows(), rows)
        self.assertTrue(os.path.exists(self.token_file))
        with psycopg.connect(owner_url) as conn:
            self.assertEqual(fetch_one(conn.execute("SELECT count(*) FROM prks.users"))[0], 0)
        # The same command on the marked database completes setup.
        done = self.run_on_url(*complete, "--root", self.root, "--testing")
        self.assertEqual(done.code, 0, done.err)
        self.assertEqual(self.setup_state(), "ready")

    def events(self) -> list[tuple[str, str, Optional[str]]]:
        lines = [json.loads(record.getMessage()) for record in self.security.records]
        self.security.records.clear()
        return [(line["event"], line["outcome"], line.get("reason")) for line in lines]

    def capture_events(self) -> None:
        self.security = _Records()
        logger = logging.getLogger(security_events.LOGGER_NAME)
        logger.addHandler(self.security)
        previous = logger.level
        logger.setLevel(logging.INFO)
        self.addCleanup(logger.setLevel, previous)
        self.addCleanup(logger.removeHandler, self.security)

    def test_cli_credential_refusals_are_recorded_once(self) -> None:
        self.capture_events()
        malformed = self.secret_file("malformed-token", "not a token\n")
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=malformed)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root, env=env).code, 1)
        self.assertEqual(self.events(), [("setup.token_issue", "refused", "bootstrap_token_malformed")])
        self.assertEqual(self.complete("--password-file", self.password_file, env=env).code, 1)
        self.assertEqual(self.events(), [("setup.complete", "refused", "bootstrap_token_malformed")])
        self.assertEqual(self.complete(prompts=["short", PASSWORD, PASSWORD]).code, 1)
        self.assertEqual(self.events(), [("setup.complete", "refused", "bootstrap_token_malformed")])
        # A well-formed wrong token is refused by setup itself: still one event.
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(line.strip() for line in issued.out.splitlines() if len(line.strip()) == 43)
        wrong = bootstrap_tokens.new_token().reveal()
        self.secrets += [value, wrong]
        self.assertEqual(self.events(), [("setup.token_issue", "success", None)])
        self.assertEqual(self.complete(prompts=[wrong, PASSWORD, PASSWORD]).code, 1)
        self.assertEqual([event[:2] for event in self.events()], [("setup.complete", "refused")])
        # The root is not proven yet: the refusals go to stderr only.
        self.assertFalse(os.path.lexists(os.path.join(self.root, security_events.FILE_NAME)))
        self.assertEqual(self.complete(prompts=[value, PASSWORD, PASSWORD]).code, 0)
        self.assertEqual(self.events(), [("setup.complete", "success", None)])
        for run in (self.run_cli("issue-token", "--root", self.root, env=env), self.complete(env=env)):
            self.assertEqual(run.code, 1, run.err)
        self.assertEqual(self.events(), [("setup.token_issue", "refused", "already_ready"),
                                         ("setup.complete", "refused", "already_ready")])

    def test_headless_token_file_refusals_are_recorded_once(self) -> None:
        self.capture_events()
        os.makedirs(os.path.dirname(self.token_file), exist_ok=True)
        with open(self.token_file, "w", encoding="utf-8") as handle:
            handle.write("not a token\n")
        os.chmod(self.token_file, 0o600)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 1)
        self.assertEqual(self.events(), [("setup.token_issue", "refused", "bootstrap_token_malformed")])
        os.remove(self.token_file)
        other = bootstrap_tokens.new_token()
        self.secrets.append(other.reveal())
        bootstrap_tokens.write_token_file(other, self.token_file, data_root=os.path.join(self.tmp, "other-root"))
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 1)
        self.assertEqual(self.events(), [("setup.token_issue", "refused", "token_file_foreign")])
        unavailable = RootPairingRefused("database_unavailable", "Cannot read the bootstrap tokens.", retryable=True)
        with mock.patch.object(bootstrap_tokens, "issued_here", side_effect=unavailable):
            self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 1)
        self.assertEqual(self.events(), [("setup.token_issue", "failure", "unavailable")])
        os.remove(self.token_file)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        self.assertEqual(self.events(), [("setup.token_issue", "success", None)])
        # A rerun registers the same file again: issue_token records it, once.
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        self.assertEqual(self.events(), [("setup.token_issue", "success", None)])
        self.expire_tokens()
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 1)
        self.assertEqual(len(self.events()), 1)

    def test_a_setup_refused_by_another_instances_root_leaves_its_security_log_alone(self) -> None:
        other_name, other_root = self.database("other"), self.new_root("other")
        self.bootstrap(other_name, other_root)
        security_events.detach()
        log = os.path.join(other_root, security_events.FILE_NAME)
        os.remove(log)
        issued = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(issued.code, 0, issued.err)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=self.token_file)
        done = self.run_cli("complete", "--root", other_root, "--login", "owner", "--testing",
                            "--password-file", self.password_file, env=env)
        self.assertEqual(done.code, admin.EXIT_REFUSED, done.err)
        self.assertFalse(os.path.lexists(log))

    def test_headless_install_issues_to_the_config_file_then_completes(self) -> None:
        issued = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(issued.code, 0, issued.err)
        self.assertIn(self.token_file, issued.out)
        self.assertEqual(stat.S_IMODE(os.stat(self.token_file).st_mode), 0o600)
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        self.assert_no_secret(issued)
        self.assertFalse(self.token_file.startswith(self.root))

        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=self.token_file)
        done = self.complete("--password-file", self.password_file, env=env)
        self.assertEqual(done.code, 0, done.err)
        self.assert_no_secret(done)
        self.assertIn("used up", done.out)
        self.assertEqual(self.setup_state(), "ready")
        # The spent token is not left behind looking usable.
        self.assertFalse(os.path.lexists(self.token_file))
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            stored = fetch_one(conn.execute("SELECT password_hash FROM prks.users"))[0]
        self.assertTrue(passwords.verify_password(stored, PASSWORD))

        for argv in (("issue-token", "--root", self.root),):
            again = self.run_cli(*argv)
            self.assertEqual(again.code, 1)
            self.assertIn("already set up", again.err)
        again = self.complete("--password-file", self.password_file, env=env)
        self.assertEqual(again.code, 1)
        self.assertIn("already set up", again.err)
        self.assertFalse(os.path.lexists(self.token_file))

    def outstanding_digest(self) -> Optional[bytes]:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            row = conn.execute(
                "SELECT token_sha256 FROM prks.bootstrap_tokens "
                "WHERE consumed_at IS NULL AND revoked_at IS NULL"
            ).fetchone()
        return None if row is None else bytes(row[0])

    def expire_tokens(self) -> None:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute(
                "UPDATE prks.bootstrap_tokens SET created_at = now() - interval '2 days', "
                "expires_at = now() - interval '1 second'"
            )

    def complete_with_file(self) -> _Run:
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=self.token_file)
        return self.complete("--password-file", self.password_file, env=env)

    def test_rerunning_keeps_the_existing_token_file_and_its_token(self) -> None:
        first = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(first.code, 0, first.err)
        with open(self.token_file, "rb") as handle:
            before = handle.read()
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        rows = self.token_rows()
        second = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(second.code, 0, second.err)
        self.assertIn("already exists", second.out)
        self.assert_no_secret(second)
        with open(self.token_file, "rb") as handle:
            self.assertEqual(handle.read(), before)
        # Nothing was revoked: the delivered token is still the outstanding one.
        self.assertEqual(self.token_rows(), rows)
        self.assertEqual(self.outstanding_digest(), token.digest)
        self.assertEqual(self.complete_with_file().code, 0)
        self.assertEqual(self.setup_state(), "ready")

    def test_a_token_file_holding_a_spent_token_is_refused_not_replaced(self) -> None:
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        self.expire_tokens()
        rows = self.token_rows()
        run = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(run.code, 1)
        self.assertIn("delete the file", run.err)
        self.assert_no_secret(run)
        self.assertEqual(bootstrap_tokens.read_token_file(self.token_file), token)
        self.assertEqual(self.token_rows(), rows)

    def test_a_concurrent_issuer_refuses_the_file_another_run_is_registering(self) -> None:
        # A publishes its file and stops before registering; B runs to the end
        # in that gap. B never adopts a token this database has not issued,
        # and neither run revokes the published token.
        published = threading.Event()
        resume = threading.Event()
        result: dict[str, int] = {}

        def pause(point: str) -> None:
            if point == admin.FAULT_TOKEN_FILE_PUBLISHED:
                published.set()
                self.assertTrue(resume.wait(30))

        def run_a() -> None:
            result["a"] = admin.main(
                ["bootstrap", "issue-token", "--root", self.root],
                environ=self.env, stdin=io.StringIO(), stdout=io.StringIO(),
                stderr=io.StringIO(), open_database=self.open_db, faults=pause,
            )

        thread = threading.Thread(target=run_a)
        thread.start()
        try:
            self.assertTrue(published.wait(30))
            token = bootstrap_tokens.read_token_file(self.token_file)
            self.secrets.append(token.reveal())
            b = self.run_cli("issue-token", "--root", self.root)
            self.assertEqual(b.code, 1)
            self.assertIn("never issued", b.err)
            self.assert_no_secret(b)
            self.assertEqual(self.token_rows(), 0)
        finally:
            resume.set()
            thread.join(60)
        self.assertEqual(result.get("a"), 0)
        self.assertEqual(self.token_rows(), 1)
        self.assertEqual(self.outstanding_digest(), token.digest)
        self.assertEqual(bootstrap_tokens.read_token_file(self.token_file), token)
        # Once A registered it, B's rerun finds it ready to use.
        again = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(again.code, 0, again.err)
        self.assertEqual(self.token_rows(), 1)
        self.assertEqual(self.complete_with_file().code, 0)

    def test_another_deployments_token_file_is_never_registered(self) -> None:
        # One configuration directory, two unconfigured deployments: the file
        # was published by the other one, so this database refuses to adopt
        # it and leaves it in place for its owner.
        other = bootstrap_tokens.new_token()
        self.secrets.append(other.reveal())
        bootstrap_tokens.write_token_file(
            other, self.token_file, data_root=os.path.join(self.tmp, "other-root")
        )
        run = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(run.code, 1)
        self.assertIn("never issued", run.err)
        self.assert_no_secret(run)
        self.assertEqual(self.token_rows(), 0)
        self.assertEqual(bootstrap_tokens.read_token_file(self.token_file), other)
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=self.token_file)
        refused = self.complete("--password-file", self.password_file, env=env)
        self.assertEqual(refused.code, 1)
        self.assertNotEqual(self.setup_state(), "ready")
        self.assertTrue(os.path.lexists(self.token_file))

    def test_a_failed_file_delivery_revokes_nothing(self) -> None:
        delivered = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(line.strip() for line in delivered.out.splitlines() if len(line.strip()) == 43)
        self.secrets.append(value)
        rows = self.token_rows()
        with mock.patch.object(bootstrap_tokens, "fsync_directory", return_value=False):
            run = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(run.code, 1)
        self.assertIn("durable", run.err)
        self.assertFalse(os.path.lexists(self.token_file))
        # The token delivered earlier is still the outstanding one, and works.
        self.assertEqual(self.token_rows(), rows)
        self.assertEqual(
            self.outstanding_digest(), bootstrap_tokens.parse_token(value).digest
        )
        self.assertEqual(self.complete(prompts=[value, PASSWORD, PASSWORD]).code, 0)

    def test_a_failed_registration_deletes_its_file_and_a_rerun_recovers(self) -> None:
        refusal = RootPairingRefused("database_unavailable", "db down", retryable=True)
        with mock.patch.object(bootstrap_tokens, "issue_token", side_effect=refusal):
            run = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(run.code, 1)
        self.assertIn("run issue-token again", run.err)
        self.assertFalse(os.path.lexists(self.token_file))
        self.assertEqual(os.listdir(os.path.dirname(self.token_file)), [])
        self.assertEqual(self.token_rows(), 0)
        again = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(again.code, 0, again.err)
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        self.assertEqual(self.outstanding_digest(), token.digest)
        self.assertEqual(self.complete_with_file().code, 0)
        self.assertEqual(self.setup_state(), "ready")

    def test_a_run_interrupted_before_registering_leaves_a_file_a_rerun_refuses(self) -> None:
        # Killed between publishing and registering: the file is unknown to
        # the database, so a rerun refuses it and names the recovery.
        def killed(point: str) -> None:
            if point == admin.FAULT_TOKEN_FILE_PUBLISHED:
                raise RootPairingRefused("killed", "killed")

        killed_run = admin.main(
            ["bootstrap", "issue-token", "--root", self.root],
            environ=self.env, stdin=io.StringIO(), stdout=io.StringIO(),
            stderr=io.StringIO(), open_database=self.open_db, faults=killed,
        )
        self.assertEqual(killed_run, admin.EXIT_REFUSED)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        rerun = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(rerun.code, 1)
        self.assertIn("delete the file and run issue-token again", rerun.err)
        self.assert_no_secret(rerun)
        os.unlink(self.token_file)
        recovered = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(recovered.code, 0, recovered.err)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        self.assertEqual(self.complete_with_file().code, 0)

    def test_a_retry_after_setup_committed_deletes_the_left_behind_token_file(self) -> None:
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        # Killed after setup committed, before its own cleanup ran.
        with mock.patch.object(bootstrap_tokens, "remove_token_file_if", return_value=False):
            self.assertEqual(self.complete_with_file().code, 0)
        self.assertEqual(self.setup_state(), "ready")
        self.assertTrue(os.path.lexists(self.token_file))
        retry = self.complete_with_file()
        self.assertEqual(retry.code, 1)
        self.assertIn("already set up", retry.err)
        self.assertIn("Deleted the used token file", retry.out)
        self.assert_no_secret(retry)
        self.assertFalse(os.path.lexists(self.token_file))

    def test_a_temporary_token_link_left_by_a_crash_is_swept_after_setup(self) -> None:
        # Killed after linking the temporary into place, before unlinking it.
        with mock.patch.object(bootstrap_tokens.os, "unlink", side_effect=OSError("killed")):
            self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        directory = os.path.dirname(self.token_file)
        leftovers = [n for n in os.listdir(directory) if n.endswith(".tmp")]
        self.assertEqual(len(leftovers), 1)
        self.assertEqual(self.complete_with_file().code, 0)
        self.assertEqual(os.listdir(directory), [])

    def test_completion_sweeps_an_older_tokens_temporary_alias(self) -> None:
        # An earlier issuance crashed before unlinking its temporary; that
        # token was later replaced. Completing with the newer token removes
        # the older alias too, since setup being ready makes it dead.
        with mock.patch.object(bootstrap_tokens.os, "unlink", side_effect=OSError("killed")):
            self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        os.unlink(self.token_file)
        directory = os.path.dirname(self.token_file)
        self.assertEqual(len(os.listdir(directory)), 1)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        self.assertEqual(self.complete_with_file().code, 0)
        self.assertEqual(os.listdir(directory), [])

    def test_a_ready_retry_sweeps_a_temporary_link_without_the_token_file(self) -> None:
        with mock.patch.object(bootstrap_tokens.os, "unlink", side_effect=OSError("killed")):
            self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 0)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())
        directory = os.path.dirname(self.token_file)
        # Setup completed and its cleanup removed only the canonical name.
        with mock.patch.object(bootstrap_tokens, "_sweep_locked", return_value=0):
            self.assertEqual(self.complete_with_file().code, 0)
        self.assertEqual(len(os.listdir(directory)), 1)
        retry = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(retry.code, 1)
        self.assertEqual(os.listdir(directory), [])

    def refuse_token_reads_on_first_check(self) -> Any:
        """Patch ``issued_here`` so the first ownership check runs after SELECT on the tokens is revoked."""
        real = bootstrap_tokens.issued_here

        def refused(db: Database, token: BootstrapToken) -> bool:
            with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
                conn.execute(b"REVOKE SELECT ON prks.bootstrap_tokens FROM prks_runtime")
            return real(db, token)

        return mock.patch.object(bootstrap_tokens, "issued_here", side_effect=refused)

    def write_own_stray(self, value: str) -> None:
        directory = os.path.dirname(self.token_file)
        os.makedirs(directory, mode=0o700, exist_ok=True)
        stray = os.path.join(directory, f".{bootstrap_tokens.TOKEN_FILE_NAME}.own.tmp")
        fd = os.open(stray, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(value + "\n")

    def test_a_refused_ownership_check_after_completion_is_one_control_refusal(self) -> None:
        self.capture_events()
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(line.strip() for line in issued.out.splitlines() if len(line.strip()) == 43)
        self.secrets.append(value)
        self.write_own_stray(value)
        self.events()
        with self.refuse_token_reads_on_first_check():
            self.assertEqual(self.complete(prompts=[value, PASSWORD, PASSWORD]).code, 0)
        self.assertEqual(self.events(), [("setup.complete", "success", None),
                                         ("control.refused", "refused", "database_privilege")])

    def test_a_refused_ownership_check_while_ready_is_one_control_refusal(self) -> None:
        self.capture_events()
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(line.strip() for line in issued.out.splitlines() if len(line.strip()) == 43)
        self.secrets.append(value)
        self.assertEqual(self.complete(prompts=[value, PASSWORD, PASSWORD]).code, 0)
        bootstrap_tokens.write_token_file(BootstrapToken(value), self.token_file, data_root=self.root)
        self.events()
        with self.refuse_token_reads_on_first_check():
            run = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(run.code, 1)
        self.assertTrue(os.path.lexists(self.token_file))
        self.assertEqual(self.events(), [("setup.token_issue", "refused", "already_ready"),
                                         ("control.refused", "refused", "database_privilege")])

    def test_a_ready_instance_keeps_another_deployments_token_files(self) -> None:
        # One OS account, one configuration directory, two deployments: this
        # database is ready, the files belong to another, unconfigured one.
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(line.strip() for line in issued.out.splitlines() if len(line.strip()) == 43)
        self.secrets.append(value)
        self.assertEqual(self.complete(prompts=[value, PASSWORD, PASSWORD]).code, 0)
        directory = os.path.dirname(self.token_file)
        # This database's own crash leftover sits beside the other's file.
        os.makedirs(directory, mode=0o700, exist_ok=True)
        own_stray = os.path.join(directory, f".{bootstrap_tokens.TOKEN_FILE_NAME}.own.tmp")
        fd = os.open(own_stray, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(value + "\n")
        other = bootstrap_tokens.new_token()
        self.secrets.append(other.reveal())
        root = os.path.join(self.tmp, "other-root")
        bootstrap_tokens.write_token_file(other, self.token_file, data_root=root)
        stray = os.path.join(directory, f".{bootstrap_tokens.TOKEN_FILE_NAME}.x.tmp")
        os.link(self.token_file, stray)
        run = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(run.code, 1)
        self.assertIn("already set up", run.err)
        self.assertNotIn("Deleted", run.out)
        self.assertEqual(bootstrap_tokens.read_token_file(self.token_file), other)
        self.assertTrue(os.path.lexists(stray))
        self.assertFalse(os.path.lexists(own_stray))
        os.unlink(self.token_file)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root).code, 1)
        self.assertTrue(os.path.lexists(stray))

    def test_an_unwritable_config_directory_is_a_fixed_refusal(self) -> None:
        # The configuration "directory" is a regular file, so it cannot be created.
        blocker = os.path.join(self.tmp, "not-a-directory")
        with open(blocker, "w", encoding="ascii") as handle:
            handle.write("x")
        env = dict(self.env, XDG_CONFIG_HOME=blocker)
        run = self.run_cli("issue-token", "--root", self.root, env=env)
        self.assertEqual(run.code, 1)
        self.assertIn("could not be written", run.err)
        self.assertNotIn("Traceback", run.err)
        self.assertNotIn(blocker, run.err)
        self.assertEqual(self.token_rows(), 0)

    def test_a_mistyped_root_is_refused_before_any_secret_is_asked(self) -> None:
        typo = os.path.join(self.tmp, "no-such-root")
        asked: list[str] = []
        code = admin.main(
            ["bootstrap", "complete", "--root", typo, "--login", "owner", "--testing"],
            environ=self.env, stdin=io.StringIO(), stdout=io.StringIO(), stderr=(err := io.StringIO()),
            prompt=lambda label: asked.append(label) or "", open_database=self.open_db,
        )
        self.assertEqual(code, 1)
        self.assertEqual(asked, [])
        self.assertIn("does not exist or is not bound", err.getvalue())
        self.assertNotIn(typo, err.getvalue())
        issue = self.run_cli("issue-token", "--root", typo)
        self.assertEqual(issue.code, 1)
        self.assertIn("does not exist or is not bound", issue.err)
        self.assertEqual(self.token_rows(), 0)
        self.assertFalse(os.path.lexists(self.token_file))
        self.assertFalse(os.path.lexists(typo))

    def test_a_password_login_would_refuse_creates_no_owner(self) -> None:
        issued = self.run_cli("issue-token", "--root", self.root)
        self.assertEqual(issued.code, 0, issued.err)
        self.password_file = self.secret_file("nul-password", "pass\x00word\n")
        done = self.complete_with_file()
        self.assertEqual(done.code, 1)
        self.assertIn("without control characters", done.err)
        self.assertNotIn("pass", done.err.replace("password", ""))
        self.assertNotEqual(self.setup_state(), "ready")
        self.assertIsNotNone(self.outstanding_digest())  # the token was not spent
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            self.assertEqual(fetch_one(conn.execute("SELECT count(*) FROM prks.users"))[0], 0)

    def test_an_unusable_login_is_refused_before_any_secret_is_asked(self) -> None:
        asked: list[str] = []
        code = admin.main(
            ["bootstrap", "complete", "--root", self.root, "--login", "x" * 257, "--testing"],
            environ=self.env, stdin=io.StringIO(), stdout=io.StringIO(), stderr=(err := io.StringIO()),
            prompt=lambda label: asked.append(label) or "", open_database=self.open_db,
        )
        self.assertEqual(code, 1)
        self.assertEqual(asked, [])
        self.assertIn("The owner login must be 1 to 256 characters", err.getvalue())
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            self.assertEqual(fetch_one(conn.execute("SELECT count(*) FROM prks.users"))[0], 0)

    def test_an_unbindable_marker_is_refused_before_any_secret_is_asked(self) -> None:
        marker = os.path.join(self.root, MARKER_FILENAME)
        with open(marker, "rb") as handle:
            original = handle.read()
        retired = json.loads(original)
        retired["state"] = "retired"
        elsewhere = os.path.join(self.tmp, "marker-elsewhere.json")
        with open(elsewhere, "wb") as handle:
            handle.write(original)

        def malformed() -> None:
            with open(marker, "wb") as handle:
                handle.write(b"{not json")

        def linked() -> None:
            os.unlink(marker)
            os.symlink(elsewhere, marker)

        def retire() -> None:
            with open(marker, "w", encoding="utf-8") as handle:
                json.dump(retired, handle)

        asked: list[str] = []
        for name, damage in (("malformed", malformed), ("link", linked), ("retired", retire)):
            with self.subTest(marker=name):
                damage()
                asked.clear()
                err = io.StringIO()
                code = admin.main(
                    ["bootstrap", "complete", "--root", self.root, "--login", "owner", "--testing"],
                    environ=self.env, stdin=io.StringIO(), stdout=io.StringIO(), stderr=err,
                    prompt=lambda label: asked.append(label) or "", open_database=self.open_db,
                )
                self.assertEqual(code, 1)
                self.assertEqual(asked, [])
                self.assertIn("cannot be used", err.getvalue())
                issue = self.run_cli("issue-token", "--root", self.root)
                self.assertEqual(issue.code, 1)
                self.assertIn("cannot be used", issue.err)
                self.assertEqual(self.token_rows(), 0)
                self.assertFalse(os.path.lexists(self.token_file))
                os.unlink(marker)
                with open(marker, "wb") as handle:
                    handle.write(original)

    def test_only_a_busy_root_is_reported_as_in_use(self) -> None:
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(line.strip() for line in issued.out.splitlines() if len(line.strip()) == 43)
        self.secrets.append(value)
        cases = (
            (StorageRootInUse("root_in_use", "held"), "in use by a maintenance tool"),
            (StorageRootRefused("root_not_writable", "x"), "does not exist or is not writable"),
            (StorageRootRefused("root_contains_link", "x"), "cannot be used (root_contains_link)"),
        )
        for error, text in cases:
            with self.subTest(reason=error.reason):
                with mock.patch.object(admin, "acquire_shared_root_lease", side_effect=error):
                    run = self.complete(prompts=[value, PASSWORD, PASSWORD])
                self.assertEqual(run.code, 1)
                self.assertIn(text, run.err)
                if error.reason != "root_in_use":
                    self.assertNotIn("maintenance tool", run.err)
        self.assertIsNone(self.setup_state())

    def test_out_of_range_ttls_are_usage_errors(self) -> None:
        for value in ("0", "-1", "nan", "inf", "1e100", "1e-9", "721"):
            with self.subTest(ttl=value):
                run = self.run_cli("issue-token", "--root", self.root, "--ttl-hours", value)
                self.assertEqual(run.code, admin.EXIT_USAGE)
                self.assertIn("--ttl-hours", run.err)
        self.assertEqual(self.token_rows(), 0)
        self.assertFalse(os.path.lexists(self.token_file))
        run = self.run_cli("issue-token", "--root", self.root, "--ttl-hours", "720")
        self.assertEqual(run.code, 0, run.err)
        self.secrets.append(bootstrap_tokens.read_token_file(self.token_file).reveal())

    def test_a_config_directory_inside_the_data_root_is_refused(self) -> None:
        env = dict(self.env, XDG_CONFIG_HOME=os.path.join(self.root, "cfg"))
        run = self.run_cli("issue-token", "--root", self.root, env=env)
        self.assertEqual(run.code, 1)
        self.assertIn("outside the data root", run.err)
        self.assertFalse(os.path.lexists(os.path.join(self.root, "cfg")))

    # -- interactive: terminal ------------------------------------------------

    def test_terminal_issue_prints_once_and_complete_asks_for_it(self) -> None:
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        self.assertEqual(issued.code, 0, issued.err)
        self.assertFalse(os.path.lexists(self.token_file))
        lines = [line.strip() for line in issued.out.splitlines() if line.strip()]
        value = next(line for line in lines if len(line) == 43 and " " not in line)
        self.secrets.append(value)
        self.assertEqual(issued.out.count(value), 1)
        self.assert_no_secret(issued, allow_token_in_out=True)

        mismatch = self.complete(prompts=[value, PASSWORD, PASSWORD + "x"])
        self.assertEqual(mismatch.code, 1)
        self.assertIn("differ", mismatch.err)
        self.assertIsNone(self.setup_state())

        done = self.complete(prompts=[value, PASSWORD, PASSWORD])
        self.assertEqual(done.code, 0, done.err)
        self.assert_no_secret(done)
        self.assertEqual(self.setup_state(), "ready")

    # -- automated: the operator's PRKS_BOOTSTRAP_TOKEN_FILE ------------------

    def test_operator_supplied_token_file_is_registered_never_printed_and_consumed(self) -> None:
        token = bootstrap_tokens.new_token()
        self.secrets.append(token.reveal())
        supplied = self.secret_file("supplied-token", token.reveal() + "\n")
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=supplied)
        for _ in range(2):  # re-running the installer is a no-op
            issued = self.run_cli("issue-token", "--root", self.root, env=env, tty=True)
            self.assertEqual(issued.code, 0, issued.err)
            self.assert_no_secret(issued)
        self.assertEqual(self.token_rows(), 1)
        self.assertFalse(os.path.lexists(self.token_file))
        done = self.complete("--password-file", self.password_file, env=env)
        self.assertEqual(done.code, 0, done.err)
        self.assert_no_secret(done)
        self.assertIn("PRKS_BOOTSTRAP_TOKEN_FILE is used up", done.out)
        self.assertEqual(self.setup_state(), "ready")

    def test_an_expired_operator_token_is_refused_with_a_rotate_instruction(self) -> None:
        token = bootstrap_tokens.new_token()
        self.secrets.append(token.reveal())
        supplied = self.secret_file("supplied-token", token.reveal() + "\n")
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=supplied)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root, env=env).code, 0)
        self.expire_tokens()
        run = self.run_cli("issue-token", "--root", self.root, env=env)
        self.assertEqual(run.code, 1)
        self.assertIn("write a new token to that file", run.err)
        self.assert_no_secret(run)
        self.assertEqual(self.token_rows(), 1)
        # The old lifetime was not extended: setup still refuses the token.
        done = self.complete("--password-file", self.password_file, env=env)
        self.assertEqual(done.code, 1)
        self.assertIn("expired", done.err)
        self.assertIsNone(self.setup_state())

    def test_open_or_missing_secret_files_are_refused_before_setup(self) -> None:
        token = bootstrap_tokens.new_token()
        self.secrets.append(token.reveal())
        # Any group or other bit is too open; execute-only bits keep the fixture
        # from granting real read or write access to anyone else.
        open_token = self.secret_file("open-token", token.reveal(), mode=0o601)
        run = self.run_cli(
            "issue-token", "--root", self.root, env=dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=open_token)
        )
        self.assertEqual(run.code, 1)
        self.assertIn("chmod 600", run.err)
        self.assertEqual(self.token_rows(), 0)

        good = self.secret_file("token", token.reveal())
        env = dict(self.env, PRKS_BOOTSTRAP_TOKEN_FILE=good)
        self.assertEqual(self.run_cli("issue-token", "--root", self.root, env=env).code, 0)
        open_password = self.secret_file("open-password", PASSWORD, mode=0o610)
        run = self.complete("--password-file", open_password, env=env)
        self.assertEqual(run.code, 1)
        self.assertIn("chmod 600", run.err)
        no_terminal = self.complete(env=env)
        self.assertEqual(no_terminal.code, 1)
        self.assertIn("--password-file", no_terminal.err)
        no_token = self.complete("--password-file", self.password_file)
        self.assertEqual(no_token.code, 1)
        self.assertIn("PRKS_BOOTSTRAP_TOKEN_FILE", no_token.err)
        for result in (run, no_terminal, no_token):
            self.assert_no_secret(result)
        self.assertIsNone(self.setup_state())

    def test_wrong_or_expired_token_completes_nothing(self) -> None:
        issued = self.run_cli("issue-token", "--root", self.root, tty=True)
        value = next(
            line.strip() for line in issued.out.splitlines() if len(line.strip()) == 43
        )
        self.secrets.append(value)
        wrong = bootstrap_tokens.new_token().reveal()
        self.secrets.append(wrong)
        run = self.complete(prompts=[wrong, PASSWORD, PASSWORD])
        self.assertEqual(run.code, 1)
        self.assertIn("not valid", run.err)
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute(
                "UPDATE prks.bootstrap_tokens SET created_at = now() - interval '2 days', "
                "expires_at = now() - interval '1 second'"
            )
        run = self.complete(prompts=[value, PASSWORD, PASSWORD])
        self.assertEqual(run.code, 1)
        self.assertIn("expired", run.err)
        for result in (run,):
            self.assert_no_secret(result)
        self.assertIsNone(self.setup_state())

    def test_the_real_database_factory_reads_the_environment(self) -> None:
        env = dict(self.env, PRKS_DATABASE_URL=self.harness.conninfo(self.name))
        out, err = io.StringIO(), io.StringIO()
        code = admin.main(
            ["bootstrap", "issue-token", "--root", self.root],
            environ=env, stdin=io.StringIO(), stdout=out, stderr=err,
        )
        self.assertEqual(code, 0, err.getvalue())
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        self.assertNotIn(self.harness.conninfo(self.name), out.getvalue() + err.getvalue())
        missing = admin.main(
            ["bootstrap", "issue-token", "--root", self.root],
            environ=self.env, stdin=io.StringIO(), stdout=io.StringIO(), stderr=io.StringIO(),
        )
        self.assertEqual(missing, admin.EXIT_USAGE)

    def test_a_token_from_the_token_file_is_equal_to_the_issued_one(self) -> None:
        self.run_cli("issue-token", "--root", self.root)
        token = bootstrap_tokens.read_token_file(self.token_file)
        self.secrets.append(token.reveal())
        self.assertIsInstance(token, BootstrapToken)
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            digest = fetch_one(conn.execute("SELECT token_sha256 FROM prks.bootstrap_tokens"))[0]
        self.assertEqual(bytes(digest), token.digest)
