"""Guard the GitHub Actions rules in SECURITY.md, "CI Workflow Security" (#861)."""

from __future__ import annotations

import os
import re
import shutil
import subprocess  # nosec B404 - runs the repository's pull script with a fake docker
import tempfile
import time
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import ClassVar, NamedTuple

import yaml

from tests.test_advisory_checks import PULL_REQUEST_ONLY

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((ROOT / ".github/workflows").glob("*.yml"))
PINNED_ACTION = re.compile(r"^[\w.-]+/[\w./-]+@[0-9a-f]{40}$")
PINNED_IMAGE = re.compile(r"^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$")
# Triggers that run with a write token or secrets for an event that someone
# outside the repository can cause.
PRIVILEGED_TRIGGERS = {
    "pull_request_target",
    "workflow_run",
    "issue_comment",
    "pull_request_review_comment",
}
# Jobs in a privileged-trigger workflow that read the Actions API. Only the
# weekly report downloads artifacts, through scripts/ci/scheduled_report.py;
# it reads only master runs of this repository (``on_master``, covered in
# tests/test_scheduled_report.py).
ACTIONS_READERS = {
    ("scheduled-report.yml", "report"): "lists the failed jobs of the run",
    ("scheduled-report.yml", "ci-report"): "downloads advisory artifacts of master runs",
    ("review-aware-ci-resume.yml", "resume"): "re-runs deferred pull request runs (scripts/ci/review_gate.py)",
}
ARTIFACT_READERS = {("scheduled-report.yml", "ci-report")}
# It attests the tested image and files of a release, then publishes them.
ATTESTING_JOB = ("release.yml", "publish")
# It attests the tested image of a night, then publishes it. Its caller must hold the same rights.
NIGHTLY_JOB = ("nightly.yml", "publish")
NIGHTLY_CALLER = ("master-ci.yml", "nightly")
PAGES_JOB = ("ci-stats.yml", "deploy")
RELEASE_SBOMS = ("${{ runner.temp }}/sbom/prks-runtime-amd64.spdx.json",
                 "${{ runner.temp }}/sbom/prks-runtime-arm64.spdx.json")


def _load(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _triggers(workflow: dict) -> set[str]:
    on = workflow.get(True, workflow.get("on"))
    if isinstance(on, str):
        return {on}
    if isinstance(on, (dict, list)):
        return {str(trigger) for trigger in on}
    return set()


def _steps(job: dict) -> list[dict]:
    return job.get("steps") or []


def _writes(permissions) -> bool:
    if permissions == "write-all":
        return True
    return isinstance(permissions, dict) and "write" in permissions.values()


def _restores_cache(job: dict) -> bool:
    for step in _steps(job):
        uses = step.get("uses", "")
        if uses.startswith("actions/cache"):
            return True
        if (step.get("with") or {}).get("cache"):
            return True
    return False


_EXPRESSION_OPERAND = re.compile(r"'([^']*)'|\bmatrix\.([\w-]+)")
_COMPARISON = re.compile(r"^\s*[!=]=|[!=]=\s*$")


def _matrix_values(job: dict, key: str) -> list:
    matrix = (job.get("strategy") or {}).get("matrix") or {}
    if not isinstance(matrix, dict):
        return []
    values = matrix.get(key)
    found = list(values) if isinstance(values, list) else []
    found += [entry[key] for entry in matrix.get("include") or [] if key in entry]
    return found


def _image_refs(value: str, job: dict) -> list[str]:
    """Every image an image value can take; the raw value if none resolves.

    In an expression, an operand of == or != is a condition, not an image,
    and an empty literal starts no container. Returning the raw value for an
    expression with no resolvable image makes the digest check fail closed.
    """
    if "${{" not in value:
        return [value]
    refs: list[str] = []
    for match in _EXPRESSION_OPERAND.finditer(value):
        before, after = value[: match.start()], value[match.end():]
        if _COMPARISON.search(before) or _COMPARISON.search(after):
            continue
        literal, key = match.groups()
        if key is None:
            if literal:
                refs.append(literal)
            continue
        values = _matrix_values(job, key)
        if not values:
            return [value]
        refs += [str(item) for item in values]
    return refs or [value]


class WorkflowSupplyChainTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflows = {path.name: _load(path) for path in WORKFLOWS}

    def test_top_level_permissions_are_declared_and_read_only(self):
        for name, workflow in self.workflows.items():
            with self.subTest(workflow=name):
                self.assertIn("permissions", workflow)
                self.assertFalse(_writes(workflow["permissions"]))

    def test_every_action_is_pinned_to_a_full_commit_sha(self):
        for name, workflow in self.workflows.items():
            for job_name, job in workflow["jobs"].items():
                uses = [job["uses"]] if "uses" in job else []
                uses += [step["uses"] for step in _steps(job) if "uses" in step]
                for ref in uses:
                    if ref.startswith("./"):
                        continue
                    with self.subTest(workflow=name, job=job_name, uses=ref):
                        self.assertRegex(ref, PINNED_ACTION)

    def test_checkout_credentials_are_not_persisted(self):
        for name, workflow in self.workflows.items():
            for job_name, job in workflow["jobs"].items():
                for step in _steps(job):
                    if not step.get("uses", "").startswith("actions/checkout@"):
                        continue
                    with self.subTest(workflow=name, job=job_name):
                        persist = (step.get("with") or {}).get("persist-credentials")
                        self.assertIs(persist, False)

    def test_privileged_triggers_never_run_untrusted_code(self):
        for name, workflow in self.workflows.items():
            if not _triggers(workflow) & PRIVILEGED_TRIGGERS:
                continue
            for job_name, job in workflow["jobs"].items():
                for step in _steps(job):
                    uses = step.get("uses", "")
                    with self.subTest(workflow=name, job=job_name, uses=uses):
                        self.assertFalse(uses.startswith("actions/download-artifact@"))
                        if uses.startswith("actions/checkout@"):
                            ref = (step.get("with") or {}).get("ref")
                            self.assertIn(ref, (None, "master"))

    def test_privileged_triggers_read_artifacts_only_in_the_master_report(self):
        readers = set()
        for name, workflow in self.workflows.items():
            if not _triggers(workflow) & PRIVILEGED_TRIGGERS:
                continue
            for job_name, job in workflow["jobs"].items():
                permissions = job.get("permissions", workflow.get("permissions"))
                if isinstance(permissions, dict) and permissions.get("actions") in ("read", "write"):
                    readers.add((name, job_name))
        self.assertEqual(readers, set(ACTIONS_READERS))
        for name, job_name in ARTIFACT_READERS:
            condition = self.workflows[name]["jobs"][job_name]["if"]
            with self.subTest(workflow=name, job=job_name):
                self.assertNotIn("workflow_run", condition)
                self.assertIn("github.ref == 'refs/heads/master'", condition)
                for event in re.findall(r"github\.event_name == '([a-z_]+)'", condition):
                    self.assertIn(event, ("schedule", "workflow_dispatch"))

    def test_only_the_publish_jobs_sign_or_push_packages(self):
        signers = set()
        for name, workflow in self.workflows.items():
            for job_name, job in workflow["jobs"].items():
                permissions = job.get("permissions") or {}
                if isinstance(permissions, dict) and "write" in (
                    permissions.get("id-token"), permissions.get("attestations"), permissions.get("packages")
                ):
                    signers.add((name, job_name))
        self.assertEqual(signers, {ATTESTING_JOB, PAGES_JOB, NIGHTLY_JOB, NIGHTLY_CALLER})
        self.assertEqual(self.workflows[NIGHTLY_CALLER[0]]["jobs"][NIGHTLY_CALLER[1]]["uses"],
                         "./.github/workflows/" + NIGHTLY_JOB[0])

    def test_the_pages_job_only_deploys_the_built_site(self):
        name, job_name = PAGES_JOB
        job = self.workflows[name]["jobs"][job_name]
        self.assertEqual(job["permissions"], {"pages": "write", "id-token": "write"})
        self.assertEqual(job["environment"]["name"], "github-pages")
        self.assertEqual([step["uses"].split("@")[0] for step in job["steps"]], ["actions/deploy-pages"])
        self.assertEqual(job["steps"][0]["with"], {"artifact_name": "github-pages"})
        upload = [step for step in self.workflows[name]["jobs"]["site"]["steps"]
                  if step.get("uses", "").startswith("actions/upload-pages-artifact@")]
        self.assertEqual([(step["with"]["name"], step["with"]["path"]) for step in upload],
                         [("github-pages", "${{ runner.temp }}/site/")])
        self.assertEqual(job["needs"], "site")

    def test_only_the_pages_job_writes_to_pages(self):
        writers = set()
        for name, workflow in self.workflows.items():
            for job_name, job in workflow["jobs"].items():
                permissions = job.get("permissions", workflow.get("permissions"))
                if permissions == "write-all" or (isinstance(permissions, dict) and permissions.get("pages") == "write"):
                    writers.add((name, job_name))
        self.assertEqual(writers, {PAGES_JOB})

    def test_release_files_are_attested_before_they_are_published(self):
        name, job_name = ATTESTING_JOB
        job = self.workflows[name]["jobs"][job_name]
        self.assertEqual(job["permissions"], {
            "contents": "write", "packages": "write", "id-token": "write", "attestations": "write"})
        self.assertEqual(job["environment"], "release")
        self.assertIn("approval", job["needs"])
        steps = _steps(job)
        attest = [i for i, step in enumerate(steps)
                  if step.get("uses", "").startswith("actions/attest-build-provenance@")]
        publish = [i for i, step in enumerate(steps) if "gh release create" in step.get("run", "")]
        push = [i for i, step in enumerate(steps) if "skopeo copy --preserve-digests" in step.get("run", "")]
        self.assertEqual(len(attest), 4)
        self.assertEqual(len(publish), 1)
        self.assertEqual(len(push), 1)
        self.assertLess(push[0], attest[0])
        self.assertLess(attest[-1], publish[0])
        for sbom in RELEASE_SBOMS:
            self.assertIn(sbom, steps[attest[3]]["with"]["subject-path"])
        self.assertEqual([steps[index]["with"]["subject-digest"] for index in attest[:3]], [
            "${{ needs.image.outputs.list }}", "${{ needs.image.outputs.manifest-amd64 }}",
            "${{ needs.image.outputs.manifest-arm64 }}"])
        for index in attest:
            self.assertNotIn("continue-on-error", steps[index])
            self.assertNotIn("if", steps[index])
        self.assertNotIn("actions/checkout@", repr(steps))

    def test_vulnerability_scanners_never_fail_a_pull_request(self):
        advisory = {"anchore/scan-action": ("fail-build", False), "actions/dependency-review-action": ("warn-only", True)}
        seen = set()
        for name, workflow in self.workflows.items():
            for job in workflow["jobs"].values():
                for step in _steps(job):
                    action = step.get("uses", "").split("@")[0]
                    if action in advisory:
                        seen.add(action)
                        key, value = advisory[action]
                        with self.subTest(workflow=name, action=action):
                            self.assertIs((step.get("with") or {}).get(key), value)
                            self.assertEqual(step.get("continue-on-error", PULL_REQUEST_ONLY), PULL_REQUEST_ONLY)
        self.assertEqual(seen, set(advisory))

    def test_jobs_that_write_or_release_restore_no_cache(self):
        for name, workflow in self.workflows.items():
            release = "release" in _triggers(workflow)
            for job_name, job in workflow["jobs"].items():
                if release or _writes(job.get("permissions")):
                    with self.subTest(workflow=name, job=job_name):
                        self.assertFalse(_restores_cache(job))

    def test_secrets_reach_steps_only(self):
        for name, workflow in self.workflows.items():
            with self.subTest(workflow=name):
                self.assertNotIn("secrets.", repr(workflow.get("env")))
            for job_name, job in workflow["jobs"].items():
                with self.subTest(workflow=name, job=job_name):
                    self.assertNotIn("secrets.", repr(job.get("env")))
                    self.assertNotIn("secrets", job)

    def test_container_images_are_pinned_by_digest(self):
        images = []
        for name, workflow in self.workflows.items():
            for job_name, job in workflow["jobs"].items():
                containers = list((job.get("services") or {}).values())
                if job.get("container"):
                    containers.append(job["container"])
                for container in containers:
                    value = container if isinstance(container, str) else container["image"]
                    images += [(name, ref) for ref in _image_refs(value, job)]
        compose = _load(ROOT / "docker-compose.yml")
        for service, spec in compose["services"].items():
            if "image" in spec and "build" not in spec:
                images.append(("docker-compose.yml", spec["image"]))
        self.assertTrue(images)
        for source, ref in images:
            with self.subTest(source=source, image=ref):
                self.assertRegex(ref, PINNED_IMAGE)

    def test_postgresql_image_pin_is_the_same_everywhere(self):
        canonical = _load(ROOT / "docker-compose.yml")["services"]["db"]["image"]
        self.assertRegex(canonical, PINNED_IMAGE)
        dev = (ROOT / "scripts/dev-postgres").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'(?m)^PG_IMAGE="([^"]*)"$', dev), [canonical])
        pull = (ROOT / "scripts/ci/pull_postgres.sh").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'(?m)^PRIMARY="([^"]*)"$', pull), [canonical])
        self.assertIn('BACKUPS=("mirror.gcr.io/library/${PRIMARY}" "public.ecr.aws/docker/library/${PRIMARY}")', pull)
        # CI starts PostgreSQL only through the pull script, which falls back
        # to mirrors of the same digest when Docker Hub refuses.
        ci_sources = [*WORKFLOWS, *(ROOT / ".github/actions").rglob("*.*"),
                      ROOT / "scripts/ci/runtime_smoke.sh", ROOT / "scripts/release/upgrade_check.sh",
                      ROOT / "scripts/test-postgres"]
        for path in ci_sources:
            text = path.read_text(encoding="utf-8")
            with self.subTest(path=path.name):
                self.assertNotRegex(text, r"postgres:\d")
                self.assertNotIn("services:\n      postgres:", text)
        for script, name in (("scripts/ci/runtime_smoke.sh", "postgres"), ("scripts/release/upgrade_check.sh", "postgres"),
                             (".github/actions/postgres/start.sh", "image"), ("scripts/test-postgres", "  image")):
            with self.subTest(script=script):
                self.assertRegex((ROOT / script).read_text(encoding="utf-8"),
                                 rf'(?m)^{name}="\$\(bash ".*/pull_postgres\.sh"\)"(?: \|\| return 1)?$')


class ScriptRun(NamedTuple):
    result: subprocess.CompletedProcess[str]
    calls: list[str]
    elapsed: float


class PullPostgresTests(unittest.TestCase):
    """scripts/ci/pull_postgres.sh against a fake docker CLI."""

    # Runs that wait for a real time limit. They start together: they sleep, so they do not slow each other.
    _waiting: ClassVar[dict[str, Future[ScriptRun]]]

    PRIMARY = _load(ROOT / "docker-compose.yml")["services"]["db"]["image"]
    MIRROR = f"mirror.gcr.io/library/{PRIMARY}"
    ECR = f"public.ecr.aws/docker/library/{PRIMARY}"

    @classmethod
    def setUpClass(cls):
        stalled_pulls = frozenset({f"pull --quiet {cls.PRIMARY}", f"pull --quiet {cls.MIRROR}"})
        all_calls = frozenset(f"{verb} {ref}" for verb in ("image inspect", "pull --quiet")
                              for ref in (cls.PRIMARY, cls.MIRROR, cls.ECR))
        pool = ThreadPoolExecutor(max_workers=8)
        cls.addClassCleanup(pool.shutdown)
        cls._waiting = {
            "stalled registry, ci": pool.submit(cls._run, set(), {cls.ECR}, stalled_pulls,
                                                PRKS_PULL_ATTEMPT_SECONDS="2", PRKS_PULL_BUDGET_SECONDS="20"),
            "stalled registry, local": pool.submit(cls._run, set(), {cls.ECR}, stalled_pulls, ci=False,
                                                   PRKS_PULL_ATTEMPT_SECONDS="2", PRKS_PULL_BUDGET_SECONDS="20"),
            "stalled probe": pool.submit(cls._run, set(), {cls.MIRROR}, frozenset({f"image inspect {cls.PRIMARY}"}),
                                         PRKS_PULL_ATTEMPT_SECONDS="1", PRKS_PULL_BUDGET_SECONDS="20"),
            "all stalled": pool.submit(cls._run, set(), set(), all_calls,
                                       PRKS_PULL_ATTEMPT_SECONDS="2", PRKS_PULL_BUDGET_SECONDS="3"),
            "second round": pool.submit(cls._run, set(), set(), PRKS_PULL_RETRY_SECONDS="2"),
        }
        if shutil.which("timeout"):
            cls._waiting |= {
                "stalled run": pool.submit(cls._start, "run", PRKS_POSTGRES_START_SECONDS="3"),
                "stalled exec": pool.submit(cls._start, "exec", PRKS_POSTGRES_START_SECONDS="3"),
            }

    @classmethod
    def _run(cls, cached: set[str], served: set[str], stalled: frozenset[str] = frozenset(), ci: bool = True,
             **limits: str) -> ScriptRun:
        """``stalled`` holds whole docker argument lines that hang and ignore TERM."""
        with tempfile.TemporaryDirectory() as folder:
            bin_dir = Path(folder)
            log = bin_dir / "calls"
            fake = bin_dir / "docker"
            fake.write_text(
                "#!/usr/bin/env bash\n"
                f'echo "$*" >> "{log}"\n'
                'ref="${@: -1}"\n'
                f'if grep -qxF -- "$*" "{bin_dir}/stalled"; then trap "" TERM; exec sleep 30; fi\n'
                'case "$1 $2" in\n'
                f'  "image inspect") grep -qxF -- "$ref" "{bin_dir}/cached" ;;\n'
                f'  "pull --quiet") grep -qxF -- "$ref" "{bin_dir}/served" ;;\n'
                "  *) exit 2 ;;\n"
                "esac\n", encoding="utf-8")
            fake.chmod(0o755)
            (bin_dir / "cached").write_text("".join(f"{ref}\n" for ref in cached), encoding="utf-8")
            (bin_dir / "served").write_text("".join(f"{ref}\n" for ref in served), encoding="utf-8")
            (bin_dir / "stalled").write_text("".join(f"{ref}\n" for ref in stalled), encoding="utf-8")
            env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "PRKS_PULL_RETRY_SECONDS": "0",
                   "GITHUB_ACTIONS": "true" if ci else "", **limits}
            started = time.monotonic()
            result = subprocess.run(  # nosec B603 B607 - fixed argv
                ["bash", str(ROOT / "scripts/ci/pull_postgres.sh")],
                capture_output=True, text=True, env=env, check=False, timeout=60)
            elapsed = time.monotonic() - started
            calls = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
        return ScriptRun(result, calls, elapsed)

    def test_docker_hub_is_tried_first(self):
        result, calls, _ = self._run(set(), {self.PRIMARY, self.MIRROR})
        self.assertEqual((result.returncode, result.stdout), (0, f"{self.PRIMARY}\n"))
        self.assertEqual(calls[-1], f"pull --quiet {self.PRIMARY}")
        self.assertNotIn("warning", result.stderr)

    def test_a_refused_pull_falls_back_to_the_mirrors_in_order(self):
        result, calls, _ = self._run(set(), {self.ECR})
        self.assertEqual((result.returncode, result.stdout), (0, f"{self.ECR}\n"))
        pulls = [call for call in calls if call.startswith("pull")]
        self.assertEqual(pulls, [f"pull --quiet {ref}" for ref in (self.PRIMARY, self.MIRROR, self.ECR)])
        self.assertIn("::warning title=PostgreSQL image::", result.stderr)

    def test_a_cached_digest_needs_no_registry(self):
        result, calls, _ = self._run({self.MIRROR}, set())
        self.assertEqual((result.returncode, result.stdout), (0, f"{self.MIRROR}\n"))
        self.assertFalse(any(call.startswith("pull") for call in calls))

    def test_no_registry_fails_without_a_reference(self):
        result, calls, _ = self._run(set(), set())
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertEqual(len([call for call in calls if call.startswith("pull")]), 6)
        self.assertIn("::error title=PostgreSQL image::", result.stderr)

    def test_a_stalled_registry_gives_way_to_the_next(self):
        for where in ("ci", "local"):
            with self.subTest(where=where):
                result, calls, elapsed = self._waiting[f"stalled registry, {where}"].result()
                self.assertEqual((result.returncode, result.stdout), (0, f"{self.ECR}\n"))
                self.assertEqual([call for call in calls if call.startswith("pull")],
                                 [f"pull --quiet {ref}" for ref in (self.PRIMARY, self.MIRROR, self.ECR)])
                self.assertLess(elapsed, 10)

    def test_a_stalled_cache_probe_gives_way_to_the_pulls(self):
        result, _, elapsed = self._waiting["stalled probe"].result()
        self.assertEqual((result.returncode, result.stdout), (0, f"{self.MIRROR}\n"))
        self.assertLess(elapsed, 6)

    def test_the_budget_ends_all_docker_calls(self):
        result, calls, elapsed = self._waiting["all stalled"].result()
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertFalse(any(call.startswith("pull --quiet " + self.ECR) for call in calls))
        self.assertLess(elapsed, 6)

    def test_the_second_round_waits_for_the_retry_delay(self):
        result, calls, elapsed = self._waiting["second round"].result()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len([call for call in calls if call.startswith("pull")]), 6)
        self.assertGreaterEqual(elapsed, 2)

    @classmethod
    def _start(cls, stalled: str, **limits: str) -> ScriptRun:
        """.github/actions/postgres/start.sh with a cached image and a fake docker whose ``stalled`` verb hangs.
        ``calls`` holds the arguments of each ``timeout``."""
        with tempfile.TemporaryDirectory() as folder:
            bin_dir = Path(folder)
            log = bin_dir / "calls"
            limiter = bin_dir / "timeout"
            limiter.write_text(f'#!/usr/bin/env bash\necho "$*" >> "{log}"\nexec "{shutil.which("timeout")}" "$@"\n',
                               encoding="utf-8")
            limiter.chmod(0o755)
            fake = bin_dir / "docker"
            fake.write_text(
                "#!/usr/bin/env bash\n"
                f'if [[ "$1" == {stalled} ]]; then trap "" TERM; exec sleep 30; fi\n'
                'case "$1" in\n'
                f'  image) [[ "${{@: -1}}" == "{cls.PRIMARY}" ]] ;;\n'
                "  inspect) echo true ;;\n"
                "  *) exit 0 ;;\n"
                "esac\n", encoding="utf-8")
            fake.chmod(0o755)
            env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "GITHUB_ACTIONS": "true",
                   "GITHUB_WORKSPACE": str(ROOT), "INITDB_ARGS": "", **limits}
            started = time.monotonic()
            result = subprocess.run(  # nosec B603 B607 - fixed argv
                ["bash", str(ROOT / ".github/actions/postgres/start.sh")],
                capture_output=True, text=True, env=env, check=False, timeout=60)
            elapsed = time.monotonic() - started
            calls = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
        return ScriptRun(result, calls, elapsed)

    @unittest.skipUnless(shutil.which("timeout"), "start.sh runs on Linux runners, which have GNU timeout")
    def test_the_server_start_answers_when_docker_does(self):
        result = self._start("none").result
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(shutil.which("timeout"), "start.sh runs on Linux runners, which have GNU timeout")
    def test_a_slow_container_creation_has_the_whole_deadline(self):
        result, calls, elapsed = self._start("none", PRKS_POSTGRES_START_SECONDS="1000")
        self.assertEqual(result.returncode, 0, result.stderr)
        limits = [int(found[1]) for call in calls if (found := re.search(r"(\d+) docker run ", call))]
        self.assertEqual(len(limits), 1, calls)
        # The script counts whole seconds, so one more can have passed.
        self.assertGreaterEqual(limits[0], 1000 - elapsed - 1)

    @unittest.skipUnless(shutil.which("timeout"), "start.sh runs on Linux runners, which have GNU timeout")
    def test_a_stalled_docker_ends_the_server_start_at_its_deadline(self):
        for verb in ("run", "exec"):
            with self.subTest(verb=verb):
                result, _, elapsed = self._waiting[f"stalled {verb}"].result()
                self.assertEqual(result.returncode, 1)
                self.assertIn("::error title=PostgreSQL::", result.stderr)
                # 3 s deadline + 2 s kill grace; without the deadline one call alone takes 10 s.
                self.assertLess(elapsed, 8)

    @unittest.skipUnless(shutil.which("setsid"), "background.sh runs on Linux runners, which have setsid")
    def test_a_background_start_reports_its_output_and_result_where_the_job_waits(self):
        action = ROOT / ".github/actions/postgres"
        for script, status, said in (("sleep 0.5; echo pulled\n", 0, "pulled"),
                                     ("echo refused >&2; exit 3\n", 3, "refused"),
                                     ("kill -KILL $PPID\n", 1, "ended without a result")):
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder:
                (Path(folder) / "start.sh").write_text(script, encoding="utf-8")
                env = {**os.environ, "RUNNER_TEMP": folder, "GITHUB_ACTION_PATH": folder}
                started = subprocess.run(  # nosec B603 B607 - fixed argv
                    ["bash", str(action / "background.sh")], env=env, check=False, timeout=60)
                self.assertEqual(started.returncode, 0)
                waited = subprocess.run(  # nosec B603 B607 - fixed argv
                    ["bash", str(action / "ready/ready.sh")],
                    capture_output=True, text=True, env=env, check=False, timeout=60)
                self.assertEqual(waited.returncode, status, waited.stderr)
                self.assertIn(said, waited.stdout + waited.stderr)

    def test_a_result_upload_cannot_hold_a_required_job(self):
        uploads = [step for path in (ROOT / ".github/workflows").glob("*.yml")
                   for job in yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"].values()
                   for step in job.get("steps", []) if "gha-mergify-ci" in step.get("uses", "")]
        self.assertEqual(len(uploads), 3)
        for step in uploads:
            with self.subTest(step=step["name"]):
                self.assertEqual((step["continue-on-error"], step["timeout-minutes"]), (True, 1))

    def test_a_job_that_starts_the_server_in_the_background_waits_for_it_before_its_tests(self):
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for name, job in yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"].items():
                uses = [step.get("uses") for step in job.get("steps", [])]
                background = [i for i, step in enumerate(job.get("steps", []))
                              if step.get("uses") == "./.github/actions/postgres"
                              and step.get("with", {}).get("wait") == "false"]
                with self.subTest(workflow=path.name, job=name):
                    self.assertEqual(uses.count("./.github/actions/postgres/ready"), len(background))
                    if background:
                        self.assertLess(background[0], uses.index("./.github/actions/postgres/ready"))

    def test_every_run_has_finite_limits(self):
        script = (ROOT / "scripts/ci/pull_postgres.sh").read_text(encoding="utf-8")
        limits = re.findall(r'(?m)^  (?:ATTEMPT|BUDGET)_SECONDS="\$\{PRKS_PULL_\w+:-(\d+)\}"$', script)
        self.assertEqual(len(limits), 4)
        self.assertTrue(all(int(limit) > 0 for limit in limits))
        self.assertNotRegex(script, r"(?m)^\s*timeout ")


if __name__ == "__main__":
    unittest.main()
