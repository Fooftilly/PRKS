"""Static checks of ``docker-compose.yml`` (§12.3; L-D-1 #630).

The running stack is exercised by ``scripts/ci/test_postgres_compose.sh``
(the "PostgreSQL Compose acceptance" job of deployment validation); these pin the rules a
careless edit could drop without that workflow running.
"""

import json
from typing import Any
import os
import re
import shutil
import subprocess
import tempfile
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(name: str) -> str:
    with open(os.path.join(_PROJECT_DIR, name), encoding="utf-8") as handle:
        return handle.read()


def _service(text: str, name: str) -> str:
    """The block of one top-level service, up to the next service or section."""
    match = re.search(rf"^  {name}:\n(.*?)(?=^  [a-z]+:\n|^[a-z]+:)", text, re.S | re.M)
    assert match is not None, name
    return match.group(1)


class PostgresComposeFileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = _read("docker-compose.yml")

    def test_the_four_services(self) -> None:
        for name in ("db", "migrate", "web", "worker"):
            with self.subTest(service=name):
                _service(self.text, name)

    def test_the_database_volume_is_the_postgresql_18_location(self) -> None:
        db = _service(self.text, "db")
        self.assertIn("- pgdata:/var/lib/postgresql\n", db)
        self.assertNotIn("/var/lib/postgresql/data", db.replace("Never mount at /var/lib/postgresql/data", ""))
        self.assertNotIn("ports:", db)

    def test_prks_roles_are_neither_superuser_nor_bypassrls(self) -> None:
        # A superuser or BYPASSRLS role skips row-level security, so PRKS refuses it (#1601).
        # The owner of a table can turn its row-level security off, so web and
        # worker connect as prks, which owns nothing (#1789).
        db = _service(self.text, "db")
        self.assertIn("POSTGRES_USER: postgres\n", db)
        self.assertIn("POSTGRES_PASSWORD_FILE: /run/secrets/prks_db_admin_password\n", db)
        self.assertIn("- ./docker/postgres/initdb:/docker-entrypoint-initdb.d:ro\n", db)
        self.assertIn('entrypoint: ["prks-db-entrypoint.sh"]', db)
        self.assertNotIn("prks_db_admin_password", self.text[self.text.index("x-prks: &prks"):self.text.index("services:")])
        init = _read("docker/postgres/initdb/10-prks-role.sh")
        self.assertIn("CREATE ROLE prks_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS", init)
        self.assertIn("CREATE ROLE prks_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS", init)
        self.assertIn(
            "CREATE ROLE prks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE prks_runtime", init)
        self.assertIn('ALTER DATABASE :"db" OWNER TO prks_owner;', init)
        self.assertIn('REVOKE CONNECT, TEMPORARY ON DATABASE :"db" FROM PUBLIC;', init)
        self.assertIn("prks_db_owner_password", db)
        self.assertRegex(_read(".env.example"), r"(?m)^PRKS_DB_ADMIN_PASSWORD_FILE=./secrets/db_admin_password$")

    def test_prks_role_passwords_expire_and_the_recovery_role_does_not(self) -> None:
        db = _service(self.text, "db")
        self.assertIn('PRKS_DB_ROLE_VALID_DAYS: "${PRKS_DB_ROLE_VALID_DAYS:-365}"\n', db)
        init = _read("docker/postgres/initdb/10-prks-role.sh")
        self.assertIn("make_interval(days => :days))::text AS valid_until \\gset", init)
        self.assertRegex(init, r"CREATE ROLE prks_owner LOGIN [^;]* VALID UNTIL :'valid_until';")
        self.assertRegex(init, r"CREATE ROLE prks LOGIN [^;]* VALID UNTIL :'valid_until';")
        self.assertNotIn("ALTER ROLE", init)
        self.assertRegex(_read(".env.example"), r"(?m)^PRKS_DB_ROLE_VALID_DAYS=365$")

    def test_the_acceptance_stack_takes_the_default_lifetime_whatever_the_caller_sets(self) -> None:
        script = _read("scripts/ci/test_postgres_compose.sh")
        cleared = script.index("\nexport PRKS_DB_ROLE_VALID_DAYS=\n")
        self.assertLess(cleared, script.index('compose=(docker compose'))
        self.assertEqual(re.findall(r"PRKS_DB_ROLE_VALID_DAYS=\S+", script), ['PRKS_DB_ROLE_VALID_DAYS=0'])
        self.assertIn('if refusal=$(PRKS_DB_ROLE_VALID_DAYS=0 "${compose[@]}" run --rm --no-deps db 2>&1)', script)

    def test_the_db_entrypoint_refuses_an_invalid_lifetime_before_initdb(self) -> None:
        with tempfile.TemporaryDirectory() as stub:
            marker = os.path.join(stub, "handed-off")
            image_entrypoint = os.path.join(stub, "docker-entrypoint.sh")
            with open(image_entrypoint, "w", encoding="utf-8") as handle:
                handle.write(f"#!/bin/sh\ntouch {marker}\n")
            os.chmod(image_entrypoint, 0o700)
            env = {"PATH": f"{stub}:{os.environ['PATH']}"}
            for value in ("0", "3651", "01", " 30 ", "30 ", "+30", "x", "-1", "36500"):
                with self.subTest(value=value):
                    done = subprocess.run(
                        ["sh", os.path.join(_PROJECT_DIR, "docker/postgres/entrypoint.sh"), "postgres"],
                        env={**env, "PRKS_DB_ROLE_VALID_DAYS": value}, capture_output=True, text=True, check=False)
                    self.assertEqual(done.returncode, 1)
                    self.assertIn("PRKS_DB_ROLE_VALID_DAYS must be a whole number from 1 to 3650.", done.stderr)
                    self.assertFalse(os.path.exists(marker))

    def test_migrate_is_the_only_schema_runner_and_runs_first(self) -> None:
        self.assertNotIn("PRKS_MIGRATE_ON_START", self.text)
        migrate = _service(self.text, "migrate")
        self.assertIn("secrets:\n      - prks_owner_database_url\n", migrate)
        self.assertIn("PRKS_DATABASE_URL_FILE: /run/secrets/prks_owner_database_url", migrate)
        for name in ("web", "worker"):
            with self.subTest(service=name):
                block = _service(self.text, name)
                self.assertIn("<<: *prks-env", block)
                self.assertRegex(block, r"migrate:\n\s+condition: service_completed_successfully")
        self.assertIn('restart: "no"', _service(self.text, "migrate"))

    def test_every_prks_service_reads_the_url_secret_from_a_file(self) -> None:
        self.assertIn("PRKS_DATABASE_URL_FILE: /run/secrets/prks_database_url", self.text)
        self.assertNotRegex(self.text, r"PRKS_DATABASE_URL:")
        anchor = self.text[self.text.index("x-prks: &prks"):self.text.index("x-prks-env:")]
        self.assertIn("secrets:\n    - prks_database_url", anchor)
        for name in ("migrate", "web", "worker"):
            with self.subTest(service=name):
                self.assertIn("<<: *prks\n", _service(self.text, name))
        for name in ("web", "worker"):
            with self.subTest(service=name):
                self.assertNotIn("prks_owner_database_url", _service(self.text, name))
        self.assertNotIn("prks_database_url", _service(self.text, "db"))
        self.assertNotIn("prks_database_url", _service(self.text, "migrate"))

    def test_web_signs_in_publishes_loopback_and_checks_readiness(self) -> None:
        web = _service(self.text, "web")
        self.assertIn("PRKS_AUTH: session", web)
        self.assertIn('"${PRKS_PUBLISH_HOST:-127.0.0.1}:${PRKS_PUBLISH_PORT:-8080}:8080"', web)
        self.assertIn("/readyz", web)
        self.assertIn('PRKS_EMBEDDED_WORKER: "0"', web)

    def test_web_serves_its_own_tls_by_default_and_probes_https_with_it(self) -> None:
        # web binds every container interface, so plain HTTP is never the
        # loopback exception: TLS is on unless an operator names a proxy.
        web = _service(self.text, "web")
        self.assertIn('PRKS_TLS_CERT_FILE: "${PRKS_TLS_CERT_FILE-/run/prks-tls/cert.pem}"', web)
        self.assertIn('PRKS_TLS_KEY_FILE: "${PRKS_TLS_KEY_FILE-/run/prks-tls/key.pem}"', web)
        self.assertIn('"${PRKS_TLS_DIR:-./secrets/tls}:/run/prks-tls:ro"', web)
        self.assertIn('"${PRKS_DATA_DIR:-./data}:/data"', web)
        example = _read(".env.example")
        for name in ("PRKS_TLS_CERT_FILE", "PRKS_TLS_KEY_FILE"):
            with self.subTest(variable=name):
                # An active empty line would turn TLS off for everyone who copies the file.
                self.assertNotRegex(example, rf"(?m)^{name}=")
        self.assertIn("os.environ.get('PRKS_TLS_CERT_FILE', '').strip()", web)
        self.assertIn("('https' if tls else 'http') + '://127.0.0.1:8080/readyz'", web)

    def test_web_passes_every_serve_setting_that_env_example_offers(self) -> None:
        from backend.runtime.config_reference import BY_KEY, Scope

        web = _service(self.text, "web")
        offered = re.findall(r"(?m)^(PRKS_[A-Z0-9_]+)=", _read(".env.example"))
        served = [name for name in offered
                  if BY_KEY[name].scope is Scope.DEPLOYMENT and "serve" in BY_KEY[name].roles]
        self.assertIn("PRKS_SESSION_MAX_HOURS", served)
        self.assertIn("PRKS_SECURITY_LOG_RETENTION_DAYS", served)
        self.assertIn("PRKS_SECURITY_LOG_MAX_BYTES", served)
        for name in served:
            with self.subTest(variable=name):
                self.assertIn(f'{name}: "${{{name}:-}}"', web)

    def test_worker_passes_every_worker_setting_that_env_example_offers(self) -> None:
        from backend.runtime.config_reference import BY_KEY, Scope

        worker = _service(self.text, "worker")
        offered = re.findall(r"(?m)^(PRKS_[A-Z0-9_]+)=", _read(".env.example"))
        used = [name for name in offered
                if BY_KEY[name].scope is Scope.DEPLOYMENT and "worker" in BY_KEY[name].roles]
        self.assertIn("PRKS_MALWARE_SCAN", used)
        for name in used:
            with self.subTest(variable=name):
                self.assertIn(f'{name}: "${{{name}:-}}"', worker)

    def test_containers_drop_capabilities_and_cannot_gain_privileges(self) -> None:
        anchor = self.text[self.text.index("x-prks: &prks"):self.text.index("x-prks-env:")]
        self.assertIn("  cap_drop: [ALL]\n", anchor)
        self.assertIn('  security_opt: ["no-new-privileges:true"]\n', anchor)
        for name in ("migrate", "web", "worker"):
            with self.subTest(service=name):
                block = _service(self.text, name)
                self.assertIn("<<: *prks", block)
                self.assertNotIn("cap_add", block)
                self.assertNotIn("security_opt", block)
        db = _service(self.text, "db")
        self.assertIn("    cap_drop: [ALL]\n", db)
        self.assertIn("    cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID]\n", db)
        self.assertIn('    security_opt: ["no-new-privileges:true"]\n', db)
        self.assertNotIn("privileged", self.text)

    def test_roles_run_through_prks_app(self) -> None:
        self.assertIn('entrypoint: ["python", "/app/prks_app.py"]', self.text)
        self.assertIn('command: ["serve", "--host", "0.0.0.0"]', _service(self.text, "web"))
        self.assertIn('command: ["migrate"]', _service(self.text, "migrate"))
        self.assertIn('command: ["worker"]', _service(self.text, "worker"))

    def test_env_example_holds_no_secret(self) -> None:
        example = _read(".env.example")
        self.assertNotRegex(example, r"postgresql://prks(_owner)?:[^<]")
        self.assertNotRegex(example, r"(?im)^\w*PASSWORD\s*=")


class LogForwardingBlockTests(unittest.TestCase):
    """The forwarding block in docs/security-events.md is the one the Compose acceptance run starts."""

    def setUp(self) -> None:
        docs = _read("docs/security-events.md")
        match = re.search(r"^<!-- compose-log-forwarding:.*?-->\n```yaml\n(.*?)^```$", docs, re.S | re.M)
        assert match is not None, "docs/security-events.md has no forwarding block"
        self.block = match.group(1)

    def test_every_variable_it_reads_is_in_the_configuration_reference(self) -> None:
        from backend.runtime.config_reference import BY_KEY, Scope

        names = set(re.findall(r"\$\{([A-Z0-9_]+)", self.block))
        self.assertIn("PRKS_LOG_FORWARD_ADDRESS", names)
        for name in sorted(names):
            with self.subTest(name=name):
                self.assertIn(name, BY_KEY)
                self.assertIs(BY_KEY[name].scope, Scope.COMPOSE)

    def test_it_sends_over_verified_tls_without_blocking(self) -> None:
        for line in ("driver: syslog", 'syslog-address: "tcp+tls://${PRKS_LOG_FORWARD_ADDRESS:?',
                     'syslog-tls-ca-cert: "${PRKS_LOG_FORWARD_CA_FILE:?', "syslog-format: rfc5424micro",
                     "mode: non-blocking"):
            with self.subTest(line=line):
                self.assertIn(line, self.block)

    def test_it_covers_every_prks_process(self) -> None:
        for name in ("migrate", "web", "worker"):
            with self.subTest(service=name):
                self.assertIn(f"  {name}:\n    logging: *forward-logs\n", self.block)

    def test_the_absence_check_fails_on_a_match_and_on_a_search_error(self) -> None:
        script = _read("scripts/ci/test_postgres_compose.sh")
        found = [re.search(r"^%s\(\) \{\n.*?^\}\n" % name, script, re.S | re.M) for name in ("fail", "lacks")]
        self.assertNotIn(None, found)
        functions = "\n".join(match.group(0) for match in found if match)
        with tempfile.TemporaryDirectory() as work:
            log = os.path.join(work, "forwarded.log")
            with open(log, "w", encoding="utf-8") as handle:
                handle.write("prks-web: -x9Q-code -- in a line\n")
            cases = (("-x9Q-code", log, 1, "secret seen"), ("absent-value", log, 0, ""),
                     ("--", log, 1, "secret seen"), ("absent-value", os.path.join(work, "missing.log"), 1,
                                                     "cannot search"))
            for value, path, status, message in cases:
                with self.subTest(value=value, path=path):
                    done = subprocess.run(["bash", "-c", functions + '\nlacks "$1" "$2" "secret seen"', "bash",
                                           value, path], capture_output=True, text=True, check=False)
                    self.assertEqual(done.returncode, status, done.stderr)
                    self.assertIn(message, done.stderr)

    def test_admin_events_follows_a_local_image_override(self) -> None:
        if shutil.which("docker") is None or subprocess.run(
                ["docker", "compose", "version"], capture_output=True, check=False).returncode != 0:
            self.skipTest("docker compose is not installed")
        script = _read("scripts/ci/test_postgres_compose.sh")
        found = [re.search(r"^%s\(\) \{\n.*?^\}\n" % name, script, re.S | re.M) for name in ("fail", "same_image_as_web")]
        self.assertNotIn(None, found)
        functions = "\n".join(match.group(0) for match in found if match)
        tag = "prks:review-local"
        with tempfile.TemporaryDirectory() as work:
            files = {"extra.yml": "services:\n" + "".join(f"  {name}:\n    image: {tag}\n"
                                                           for name in ("migrate", "web", "worker")),
                     "forwarding.yml": self.block}
            for name, text in files.items():
                with open(os.path.join(work, name), "w", encoding="utf-8") as handle:
                    handle.write(text)
            args = ["--project-name", "prks-test", "--file", os.path.join(_PROJECT_DIR, "docker-compose.yml"),
                    "--file", os.path.join(work, "extra.yml"), "--file", os.path.join(work, "forwarding.yml")]
            sidecar = os.path.join(work, "admin-events-image.yml")
            env = {**os.environ, "PRKS_LOG_FORWARD_ADDRESS": "127.0.0.1:6514", "PRKS_LOG_FORWARD_CA_FILE": "/ca.pem"}
            done = subprocess.run(["bash", "-c", functions + '\nsame_image_as_web "$@"', "bash", sidecar, *args],
                                  capture_output=True, text=True, check=False, env=env)
            self.assertEqual(done.returncode, 0, done.stderr)
            config = subprocess.run(["docker", "compose", *args, "--file", sidecar, "config", "--format", "json"],
                                    capture_output=True, text=True, check=True, env=env)
        services = json.loads(config.stdout)["services"]
        for name in ("migrate", "web", "worker", "admin-events"):
            with self.subTest(service=name):
                self.assertEqual(services[name]["image"], tag)

    def release_config(self, digest: str) -> dict[str, Any]:
        """``docker compose config`` of a forwarding release installation pinned to ``digest``."""
        release = re.search(r"^   ```yaml\n(.*?)^   ```$", _read("docs/releases.md"), re.S | re.M)
        assert release is not None
        pin = re.sub(r"^   ", "", release.group(1), flags=re.M).replace("ghcr.io/fooftilly/prks@sha256:<digest from "
                                                                         "image-digest.txt>", digest)
        with tempfile.TemporaryDirectory() as work:
            files = {"compose.release.yml": pin, "compose.log-forwarding.yml": self.block.replace(
                "image: prks:latest", f"image: {digest}")}
            for name, text in files.items():
                with open(os.path.join(work, name), "w", encoding="utf-8") as handle:
                    handle.write(text)
            done = subprocess.run(
                ["docker", "compose", "-f", os.path.join(_PROJECT_DIR, "docker-compose.yml"),
                 "-f", os.path.join(work, "compose.release.yml"), "-f", os.path.join(work, "compose.log-forwarding.yml"),
                 "config", "--format", "json"],
                env={**os.environ, "PRKS_LOG_FORWARD_ADDRESS": "logs.example:6514",
                     "PRKS_LOG_FORWARD_CA_FILE": os.path.join(work, "ca.pem")},
                capture_output=True, text=True, check=False)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)["services"]

    def test_a_release_installation_pins_and_pulls_every_prks_service(self) -> None:
        files = "-f docker-compose.yml -f compose.release.yml -f compose.log-forwarding.yml"
        for name in ("docs/security-events.md", "docs/releases.md"):
            with self.subTest(doc=name):
                text = _read(name)
                self.assertIn(f"{files} pull migrate web worker admin-events", text)
                self.assertIn(f"{files} up --detach --no-build", text)
        upgrade = _read("docs/releases.md").split("## Upgrade", 1)[1].split("## Verify", 1)[0]
        for step in ("2. ", "3. ", "4. "):
            with self.subTest(upgrade_step=step):
                line = next(part for part in upgrade.splitlines() if part.startswith(step))
                self.assertIn("compose.log-forwarding.yml", line)
        if shutil.which("docker") is None or subprocess.run(
                ["docker", "compose", "version"], capture_output=True, check=False).returncode != 0:
            self.skipTest("docker compose is not installed")
        for digest in ("ghcr.io/fooftilly/prks@sha256:" + "a" * 64, "ghcr.io/fooftilly/prks@sha256:" + "b" * 64):
            with self.subTest(digest=digest):
                services = self.release_config(digest)
                images = {name: service.get("image") for name, service in services.items()}
                self.assertEqual({name for name, image in images.items() if image == digest},
                                 {"migrate", "web", "worker", "admin-events"})
                self.assertNotIn("prks:latest", images.values())
                for name in ("migrate", "web", "worker", "admin-events"):
                    self.assertEqual(services[name]["logging"]["driver"], "syslog", name)

    def test_the_acceptance_run_extracts_it(self) -> None:
        script = _read("scripts/ci/test_postgres_compose.sh")
        self.assertIn("/^<!-- compose-log-forwarding:/", script)
        self.assertIn('--file "$temp/compose.log-forwarding.yml"', script)


if __name__ == "__main__":
    unittest.main()
