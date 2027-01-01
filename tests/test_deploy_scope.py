"""Deployment validation scope (#339): fail closed, and one required gate."""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

from scripts.ci import deploy_scope, review_gate
from scripts.ci.deploy_scope import Unbounded, decide, image_sources, python_series
from tests.workflow_expressions import evaluate

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/deployment-validation.yml"

DOCKERFILE = """\
FROM python:3.14-slim AS builder
COPY frontend ./frontend
COPY scripts/build.py \\
     scripts/bundle.py ./scripts/
RUN true

FROM python:3.14-slim
COPY --chown=1000 requirements.txt ./
COPY ["app.py", "/app/"]
COPY backend ./backend
COPY --from=builder /build/dist ./frontend
"""


def _git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout.strip()


class ImageSourcesTests(unittest.TestCase):
    def test_reads_every_context_source_and_ignores_stage_copies(self):
        self.assertEqual(image_sources(DOCKERFILE), frozenset({
            "frontend", "scripts/build.py", "scripts/bundle.py", "requirements.txt", "app.py", "backend"}))

    def test_the_real_dockerfile_is_bounded_and_copies_the_app(self):
        sources = image_sources((ROOT / "Dockerfile").read_text(encoding="utf-8"))
        for path in ("backend", "frontend", "prks_app.py", "requirements-lock.txt"):
            with self.subTest(path=path):
                self.assertIn(path, sources)

    def test_unbounded_sources_raise(self):
        for line in ("COPY . /app", "COPY ./ /app", "COPY *.py /app/", "COPY $SRC /app",
                     "ADD https://example.org/x.tgz /app", "COPY ../x /app", "COPY <<EOF /x",
                     'COPY ["a"]', "COPY 'unterminated /app"):
            with self.subTest(line=line):
                with self.assertRaises(Unbounded):
                    image_sources("FROM x\n" + line + "\n")

    def test_tab_separated_instructions_count(self):
        self.assertEqual(image_sources("FROM x\nCOPY\tbackend ./backend\nCOPY app.py\t./\n"),
                         frozenset({"backend", "app.py"}))

    def test_bind_mounts_from_the_context_count(self):
        dockerfile = ("FROM x\nCOPY app.py ./\n"
                      "RUN --mount=type=bind,source=constraints.txt,target=/c.txt pip install -c /c.txt x\n"
                      "RUN --mount=type=cache,target=/root/.cache --mount=type=bind,from=builder,target=/b true\n")
        self.assertEqual(image_sources(dockerfile), frozenset({"app.py", "constraints.txt"}))
        with self.assertRaises(Unbounded):
            image_sources("FROM x\nCOPY app.py ./\nRUN --mount=target=/src make\n")

    def test_comments_inside_a_continued_instruction_are_dropped(self):
        dockerfile = "FROM x\nCOPY first.txt \\\n# a note\n\n  second.txt /app/\nCOPY app.py ./\n"
        self.assertEqual(image_sources(dockerfile), frozenset({"first.txt", "second.txt", "app.py"}))

    def test_an_escape_directive_is_unbounded(self):
        with self.assertRaises(Unbounded):
            image_sources("# escape=`\nFROM x\nCOPY first.txt `\n  second.txt /app/\n")

    def test_no_copy_at_all_is_unbounded(self):
        with self.assertRaises(Unbounded):
            image_sources("FROM x\nRUN true\n")


class DecideTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        _git(self.root, "init", "-q", "-b", "master")
        _git(self.root, "config", "user.email", "ci@example.invalid")
        _git(self.root, "config", "user.name", "ci")
        files = {
            "Dockerfile": DOCKERFILE,
            "backend/http/routes.py": "x = 1\n",
            "frontend/index.html": "<html></html>\n",
            "scripts/build.py": "",
            "scripts/other.py": "",
            "app.py": "",
            "requirements.txt": "",
            "docs/guide.md": "# Guide\n",
            "tests/test_x.py": "",
            "docker/postgres/initdb/01.sh": "",
        }
        for name, text in files.items():
            self._write(name, text)
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "base")
        self.base = _git(self.root, "rev-parse", "HEAD")
        self._env = os.environ.pop("GITHUB_EVENT_PATH", None)

    def tearDown(self):
        if self._env is not None:
            os.environ["GITHUB_EVENT_PATH"] = self._env
        self._tmp.cleanup()

    def _write(self, name: str, text: str) -> None:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def _commit(self) -> str:
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "--allow-empty", "-m", "change")
        return decide(self.root, self.base)[0]

    def test_docs_and_tests_only_skip(self):
        self._write("docs/guide.md", "# Changed\n")
        self._write("tests/test_x.py", "assert True\n")
        self._write("scripts/other.py", "y = 2\n")
        self.assertEqual(self._commit(), "skip")

    def test_an_indirect_backend_module_runs(self):
        self._write("backend/http/routes.py", "x = 2\n")
        self.assertEqual(self._commit(), "run")

    def test_mixed_change_runs(self):
        self._write("docs/guide.md", "# Changed\n")
        self._write("frontend/index.html", "<html>2</html>\n")
        self.assertEqual(self._commit(), "run")

    def test_deleting_an_image_file_runs(self):
        (self.root / "app.py").unlink()
        self.assertEqual(self._commit(), "run")

    def test_renaming_out_of_the_image_runs(self):
        _git(self.root, "mv", "backend/http/routes.py", "tests/routes.py")
        self.assertEqual(self._commit(), "run")

    def test_renaming_into_the_image_runs(self):
        _git(self.root, "mv", "scripts/other.py", "backend/other.py")
        self.assertEqual(self._commit(), "run")

    def test_deployment_files_run(self):
        for name in ("docker/postgres/initdb/01.sh", "docker-compose.yml", ".dockerignore", "Dockerfile.dockerignore",
                     "scripts/ci/deploy_scope.py", ".github/workflows/deployment-validation.yml"):
            with self.subTest(name=name):
                self._write(name, "changed " + name + "\n")
                self.assertEqual(self._commit(), "run")
                _git(self.root, "reset", "-q", "--hard", self.base)

    def test_deleting_the_dockerfile_ignore_file_runs(self):
        self._write("Dockerfile.dockerignore", "docs/\n")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "ignore file")
        self.base = _git(self.root, "rev-parse", "HEAD")
        (self.root / "Dockerfile.dockerignore").unlink()
        self.assertEqual(self._commit(), "run")

    def test_a_new_copy_in_the_same_pull_request_widens_the_scope(self):
        self._write("Dockerfile", DOCKERFILE + "COPY scripts/other.py ./\n")
        self.assertEqual(self._commit(), "run")
        self.base = _git(self.root, "rev-parse", "HEAD")
        self._write("scripts/other.py", "z = 3\n")
        self.assertEqual(self._commit(), "run")

    def test_an_input_after_a_comment_in_a_continued_copy_runs(self):
        self._write("Dockerfile", DOCKERFILE + "COPY scripts/build.py \\\n# the second input\n  scripts/other.py ./\n")
        self._commit()
        self.base = _git(self.root, "rev-parse", "HEAD")
        self._write("scripts/other.py", "z = 3\n")
        self.assertEqual(self._commit(), "run")

    def test_an_unbounded_dockerfile_runs_everything(self):
        self._write("Dockerfile", "FROM x\nCOPY . /app\n")
        self._commit()
        self.base = _git(self.root, "rev-parse", "HEAD")
        self._write("docs/guide.md", "# Changed\n")
        self.assertEqual(self._commit(), "run")

    def test_unknown_scope_fails_closed(self):
        self.assertEqual(self._commit(), "run")  # empty diff
        self.assertEqual(decide(self.root, "not-a-sha")[0], "run")
        self.assertEqual(decide(self.root, "0" * 40)[0], "run")  # unknown base commit

    def test_missing_dockerfile_fails_closed(self):
        (self.root / "Dockerfile").unlink()
        self._write("docs/guide.md", "# Changed\n")
        self.assertEqual(self._commit(), "run")

    def test_unexpected_diff_status_fails_closed(self):
        self._write("docs/guide.md", "# Changed\n")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "change")
        real = deploy_scope.subprocess.run

        def fake(args, **kwargs):
            if args[:2] == ["git", "diff"]:
                return subprocess.CompletedProcess(args, 0, b"U\0docs/guide.md\0", b"")
            return real(args, **kwargs)

        deploy_scope.subprocess.run = fake  # type: ignore[assignment]
        try:
            self.assertEqual(decide(self.root, self.base)[0], "run")
        finally:
            deploy_scope.subprocess.run = real  # type: ignore[assignment]


    def _series(self) -> str:
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "--allow-empty", "-m", "change")
        return python_series(self.root, self.base)[0]

    def test_a_digest_or_patch_bump_keeps_the_python_series(self):
        self._write("Dockerfile", DOCKERFILE.replace("python:3.14-slim", "python:3.14.9-slim@sha256:" + "a" * 64))
        self.assertEqual(self._series(), "same")

    def test_a_new_python_series_in_any_stage_is_a_migration(self):
        for old, new in (("python:3.14-slim AS builder", "python:3.15-slim AS builder"),
                         ("python:3.14-slim\nCOPY --chown", "python:3.15-slim\nCOPY --chown"),
                         ("python:3.14-slim\nCOPY --chown", "docker.io/library/python:3.15-slim\nCOPY --chown")):
            with self.subTest(new=new):
                self._write("Dockerfile", DOCKERFILE.replace(old, new))
                self.assertEqual(self._series(), "changed")

    def test_python_series_doubt_counts_as_a_change(self):
        self.assertEqual(python_series(self.root, "not-a-sha")[0], "changed")
        (self.root / "Dockerfile").unlink()
        self.assertEqual(self._series(), "changed")
        self._write("Dockerfile", "FROM debian:trixie-slim\nCOPY app.py ./\n")
        self.assertEqual(self._series(), "changed")

class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding="utf-8")
        self.flow = yaml.safe_load(self.text)
        self.jobs = self.flow["jobs"]

    def test_every_pull_request_starts_it(self):
        triggers = self.flow[True]
        self.assertEqual(triggers["pull_request"], {
            "branches": ["master"], "types": ["opened", "synchronize", "reopened", "labeled"]})
        self.assertIn("workflow_dispatch", triggers)
        self.assertNotIn("push", triggers)
        self.assertNotIn("paths", self.text.split("\njobs:")[0])

    def test_the_old_split_workflows_are_gone(self):
        for name in ("docker-runtime-smoke.yml", "postgres-compose-smoke.yml"):
            self.assertFalse((ROOT / ".github/workflows" / name).exists())

    def test_the_scope_runs_the_base_classifier_and_defaults_to_run(self):
        step = self.jobs["scope"]["steps"][1]["run"]
        self.assertIn("run=true\n", step)
        self.assertIn('git worktree add --quiet --detach "$base_tree" "$BASE"', step)
        self.assertIn('python3 -I "$base_tree/scripts/ci/deploy_scope.py" --base "$BASE"', step)
        self.assertIn('[[ "$decision" == "skip" ]] && run=false', step)
        self.assertNotIn("python3 scripts/ci/deploy_scope.py", step)

    def test_both_jobs_depend_on_the_scope(self):
        for job in ("runtime", "compose"):
            with self.subTest(job=job):
                self.assertEqual(self.jobs[job]["needs"], ["scope", "review-gate"])
                self.assertEqual(
                    self.jobs[job]["if"],
                    "!cancelled() && needs.scope.result == 'success' && "
                    "needs.scope.outputs.run == 'true' && needs.scope.outputs.held != 'true' && "
                    "needs.review-gate.outputs.defer != 'true'",
                )

    def test_the_compose_job_runs_every_part_of_the_acceptance_script(self):
        script = (ROOT / "scripts/ci/test_postgres_compose.sh").read_text(encoding="utf-8")
        listed = re.search(r"(?m)^  all \| (.+)\) ;;$", script)
        assert listed
        job = self.jobs["compose"]
        self.assertEqual(job["strategy"]["matrix"]["part"], listed[1].split(" | "))
        self.assertIn('bash scripts/ci/test_postgres_compose.sh "$PART"', [s.get("run") for s in job["steps"]])

    def test_both_jobs_run_on_a_machine_of_each_processor(self):
        machines = {"amd64": "ubuntu-24.04", "arm64": "ubuntu-24.04-arm"}
        for name in ("runtime", "compose"):
            job = self.jobs[name]
            with self.subTest(job=name):
                self.assertIs(job["strategy"]["fail-fast"], False)
                self.assertEqual(job["strategy"]["matrix"]["processor"], list(machines))
                self.assertEqual({processor: evaluate(job["runs-on"], processor=processor) for processor in machines},
                                 machines)
                self.assertIn("${{ matrix.processor }}", job["name"])
                self.assertNotIn("continue-on-error", job)
        self.assertNotRegex(self.text, r"qemu|--platform")

    def test_the_image_runs_the_tests_of_the_restricted_child(self):
        script = next(s for s in self.jobs["runtime"]["steps"] if "restricted child" in s["name"])["run"]
        self.assertIn('--volume "$PWD/tests:/app/tests:ro" --entrypoint python prks-ci-runtime-smoke:latest', script)
        names = re.findall(r"tests\.test_restricted_process\.\w+", script)
        self.assertGreater(unittest.defaultTestLoader.loadTestsFromNames(names).countTestCases(), 15)
        for path in ("tests/test_restricted_process.py", "tests/restricted_probe_child.py",
                     "tests/browser/assets/minimal.pdf"):
            self.assertTrue((ROOT / path).is_file())
            self.assertIn(path, deploy_scope.DEPLOYMENT_FILES)

    def test_a_python_series_change_upgrades_a_library_from_the_base_image(self):
        step = next(s for s in self.jobs["runtime"]["steps"] if s["name"].startswith("Upgrade a Library"))
        self.assertEqual(step["if"], "github.event_name == 'pull_request'")
        script = step["run"]
        lines = [line.strip() for line in script.splitlines()]
        order = [
            'git worktree add --quiet --detach "$base_tree" "$BASE"',
            'series="$(python3 -I "$base_tree/scripts/ci/deploy_scope.py" --base "$BASE" --python-series)"'
            " || series=changed",
            'git diff --quiet "$BASE" HEAD -- scripts/release/upgrade_check.sh || series=changed',
            'if [[ "$series" == "same" ]]; then',
            'docker build --tag prks-ci-base:latest "$base_tree"',
            "[[ -z \"$(git diff --name-only --diff-filter=DMR \"$BASE\" HEAD -- 'backend/db/schema/*.sql')\" ]] \\",
            "|| expect=(--expect-recreate)",
            'bash scripts/release/upgrade_check.sh "${expect[@]}" prks-ci-base:latest prks-ci-runtime-smoke:latest',
        ]
        self.assertEqual([line for line in lines if line in order], order)
        self.assertIn("scripts/release/upgrade_check.sh", deploy_scope.DEPLOYMENT_FILES)

    def test_the_gate_reports_after_every_outcome_and_passes_only_on_proof(self):
        gate = self.jobs["gate"]
        self.assertEqual(gate["needs"], ["scope", "review-gate", "runtime", "compose"])
        self.assertEqual(
            gate["if"], "!cancelled() && (github.event.action != 'labeled' || github.event.label.name == 'full-e2e')")
        script = gate["steps"][-1]["run"]
        for line in ('if [[ "$SCOPE" != "success" ]]; then',
                     'if [[ "$RUNTIME" != "skipped" || "$COMPOSE" != "skipped" ]]; then',
                     'if [[ "$RUN" != "true" || "$RUNTIME" != "success" || "$COMPOSE" != "success" ]]; then'):
            with self.subTest(line=line):
                self.assertIn(line, script)

    def test_a_relevant_change_waits_for_the_label(self):
        (scope,) = [step for step in self.jobs["scope"]["steps"] if step.get("id") == "scope"]
        waits = scope["env"]["WAITS_FOR_LABEL"]
        self.assertEqual(evaluate(waits), "1")
        self.assertEqual(evaluate(waits, labels=("python", "full-e2e")), "")
        self.assertEqual(evaluate(waits, user="dependabot[bot]"), "")
        self.assertEqual(evaluate(waits, event="workflow_dispatch"), "")
        for event, base, waiting, expected in (
            # Without a usable base commit the scope runs everything, and still waits for the label.
            ("pull_request", "", "1", ("true", "true")),
            ("pull_request", "", "", ("true", "false")),
            ("workflow_dispatch", "", "", ("true", "false")),
        ):
            with self.subTest(event=event, waiting=waiting), tempfile.TemporaryDirectory() as folder:
                output = Path(folder) / "output"
                env = dict(os.environ, EVENT=event, BASE=base, WAITS_FOR_LABEL=waiting, GITHUB_OUTPUT=str(output))
                subprocess.run(["bash", "-eo", "pipefail", "-c", scope["run"]], env=env, check=True, capture_output=True)
                self.assertEqual(output.read_text(encoding="utf-8"), "run=%s\nheld=%s\n" % expected)

        for decision, expected in (("skip", ("false", "false")), ("run", ("true", "true"))):
            with self.subTest(decision=decision), tempfile.TemporaryDirectory() as folder:
                repo = Path(folder) / "repo"
                (repo / "scripts/ci").mkdir(parents=True)
                (repo / "scripts/ci/deploy_scope.py").write_text("print(%r)\n" % decision, encoding="utf-8")
                _git(repo, "init", "-q")
                _git(repo, "add", "-A")
                _git(repo, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", "commit", "-q", "-m", "base")
                _git(repo, "remote", "add", "origin", str(repo))
                output = Path(folder) / "output"
                env = dict(os.environ, EVENT="pull_request", BASE=_git(repo, "rev-parse", "HEAD"), WAITS_FOR_LABEL="1",
                           RUNNER_TEMP=folder, GITHUB_OUTPUT=str(output))
                subprocess.run(["bash", "-eo", "pipefail", "-c", scope["run"]], cwd=repo, env=env, check=True,
                               capture_output=True)
                self.assertEqual(output.read_text(encoding="utf-8"), "run=%s\nheld=%s\n" % expected)

        # The CI timing report reads this step: a run that waits tested no deployment.
        (mark,) = [step["if"] for step in self.jobs["scope"]["steps"] if step["name"] == review_gate.SCOPE_STEP]
        self.assertIn("steps.scope.outputs.held == 'true'", mark)

    def test_a_run_that_waits_never_reports_the_required_name(self):
        name = self.jobs["gate"]["name"]
        required = "Deployment validation gate"
        self.assertEqual(evaluate(name, held="false"), required)
        self.assertEqual(evaluate(name, held="false", action="labeled", label="full-e2e"), required)
        # A scope that failed has no output: the required check then fails.
        self.assertEqual(evaluate(name), required)
        self.assertNotEqual(evaluate(name, held="true"), required)
        # GitHub accepts a skipped required check, so the skipped job has another name.
        self.assertNotEqual(evaluate(name, action="labeled", label="python"), required)
        self.assertFalse(evaluate(self.jobs["scope"]["if"], action="labeled", label="python"))
        self.assertTrue(evaluate(self.jobs["scope"]["if"], action="labeled", label="full-e2e"))

    def test_gate_logic_outcomes(self):
        script = self.jobs["gate"]["steps"][-1]["run"]
        cases = (
            ("success", "false", "false", "skipped", "skipped", 0),
            ("success", "true", "false", "success", "success", 0),
            ("success", "true", "false", "failure", "success", 1),
            ("success", "true", "false", "success", "cancelled", 1),
            ("success", "true", "false", "skipped", "skipped", 1),
            ("success", "false", "false", "success", "skipped", 1),
            ("success", "true", "true", "skipped", "skipped", 0),
            ("success", "true", "true", "failure", "skipped", 1),
            ("failure", "", "", "skipped", "skipped", 1),
            ("success", "", "", "skipped", "skipped", 1),
        )
        for scope, run, held, runtime, compose, expected in cases:
            with self.subTest(scope=scope, run=run, held=held, runtime=runtime, compose=compose):
                env = dict(os.environ, SCOPE=scope, RUN=run, HELD=held, RUNTIME=runtime, COMPOSE=compose)
                result = subprocess.run(["bash", "-c", script], env=env, capture_output=True, check=False)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

    def test_a_rerun_of_an_old_commit_cannot_cancel_the_current_head(self):
        group = self.flow["concurrency"]["group"]
        self.assertIn("github.run_attempt > 1 && github.run_id || 'first'", group)


if __name__ == "__main__":
    unittest.main()
