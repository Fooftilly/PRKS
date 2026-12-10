"""Guard the wiring of the secure coding policy (docs/secure-coding.md, #1779).

Mergify evaluates its rules from master, so these tests are the only check of
a rule change before it takes effect. They run each rule's regular expression
the way Mergify does: ``body`` without Markdown comments, ``files ~=`` true
when any changed path matches.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
POLICY = "docs/secure-coding.md"
ENTRY_POINTS = ("AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".github/pull_request_template.md")
IMPACT_RULE = "PRKS / Security impact recorded"
SENSITIVE_RULE = "PRKS / Security-sensitive change reviewed"
_COMMENT = re.compile(r"<!--.*?-->", re.S)
# INV-OWNER-001 enforces its mutation owner inventory; the rest of the
# document is design work that the label rule does not gate.
UNGATED_POLICY_PATHS = {"docs/postgresql-architecture.md"}


def _protections() -> dict[str, dict]:
    config = yaml.safe_load((ROOT / ".mergify.yml").read_text(encoding="utf-8"))
    return {rule["name"]: rule for rule in config["merge_protections"]}


def _regex(condition: str, attribute: str) -> re.Pattern[str]:
    prefix = f"{attribute} ~= "
    assert condition.startswith(prefix), condition
    return re.compile(condition[len(prefix):])


def _controls_table() -> str:
    text = (ROOT / POLICY).read_text(encoding="utf-8")
    return text.split("## 3.", 1)[1].split("## 4.", 1)[0]


def _template() -> str:
    return (ROOT / ".github/pull_request_template.md").read_text(encoding="utf-8")


class SecureCodingPolicyTests(unittest.TestCase):
    def setUp(self) -> None:
        protections = _protections()
        impact = protections[IMPACT_RULE]
        sensitive = protections[SENSITIVE_RULE]
        self.assertIn("base = master", impact["if"])
        self.assertIn("base = master", sensitive["if"])
        [body_condition] = impact["success_conditions"]
        self.body = _regex(body_condition, "body")
        [files_condition] = [c for c in sensitive["if"] if c.startswith("files ")]
        self.files = _regex(files_condition, "files")
        self.assertEqual(sensitive["success_conditions"], ["label = security-reviewed"])

    def impact_recorded(self, body: str) -> bool:
        return self.body.search(_COMMENT.sub("", body)) is not None

    def needs_label(self, files: list[str]) -> bool:
        return any(self.files.search(path) for path in files)

    def test_every_entry_point_routes_to_the_policy(self):
        for name in ENTRY_POINTS:
            with self.subTest(name=name):
                self.assertIn(POLICY, (ROOT / name).read_text(encoding="utf-8"))
        greptile = json.loads((ROOT / ".greptile/files.json").read_text(encoding="utf-8"))
        self.assertIn(POLICY, [entry["path"] for entry in greptile["files"]])

    def test_policy_names_only_existing_controls(self):
        table = _controls_table()
        paths = {
            token for token in re.findall(r"`([^`\s]+)`", table)
            if "/" in token and not token.startswith("prks.")
        }
        self.assertGreater(len(paths), 20)
        for path in sorted(paths):
            with self.subTest(path=path):
                self.assertTrue((ROOT / path).exists(), f"{POLICY} names missing {path}")

    def test_the_unfilled_template_is_refused(self):
        self.assertIn("## Security impact\n", _template())
        self.assertFalse(self.impact_recorded(_template()))

    def test_an_empty_or_missing_section_is_refused(self):
        self.assertFalse(self.impact_recorded("## Summary\n\nText.\n\n## Security impact\n\n## Validation\n\nRan.\n"))
        self.assertFalse(self.impact_recorded("## Summary\n\nText.\n"))
        self.assertFalse(self.impact_recorded("## Security impact\n"))
        self.assertFalse(self.impact_recorded("Security impact: none\n"))

    def test_an_ordinary_change_states_no_material_impact(self):
        body = _template().replace(
            "## Security impact\n", "## Security impact\n\nNo material impact: wording change in docs/wiki.\n", 1)
        self.assertTrue(self.impact_recorded(body))
        self.assertTrue(self.impact_recorded(body.replace("\n", "\r\n")))
        self.assertFalse(self.needs_label(["docs/wiki/User-Guide.md", "frontend-app/src/features/recent/RecentRoute.vue"]))

    def test_a_new_library_api_operation_records_its_boundaries(self):
        body = (
            "## Security impact\n\n"
            "Boundaries: new Library-scoped route POST /api/concepts/merge (HTTP only).\n"
            "Controls: library_command with EDIT_LIBRARY; every statement filters %(library_id)s.\n"
            "Negative tests: reader 403, other Library 401, other Library's id not_found with rows unchanged.\n"
            "Remaining risk: none known.\n"
        )
        self.assertTrue(self.impact_recorded(body))
        self.assertFalse(self.needs_label([
            "backend/api/concepts.py", "backend/domain/research/concepts.py",
            "tests/pg/test_concepts.py", "docs/api/openapi.json",
        ]))
        self.assertTrue(self.needs_label(["backend/api/concepts.py", "tests/pg/test_http_authorization_matrix.py"]))

    def test_a_sensitive_ci_or_guard_change_needs_the_label(self):
        for path in (
            ".github/workflows/test-gate.yml", ".github/actions/frontend-build/action.yml",
            ".github/dependabot.yml", ".github/zizmor.yml", ".mergify.yml", ".claude/settings.json",
            ".importlinter", "ruff.toml", ".greptile/config.json", ".agents/checks/example.md",
            ".github/pull_request_template.md", ".claude/agents/example.md",
            ".claude/skills/prks-review/example.md", "pyrightconfig.typed-slice.json", "eslint.config.mjs",
            "frontend-app/eslint.config.js", "sonar-project.properties",
            "scripts/check_invariants.py", "scripts/invariants/boundaries.py", "scripts/ci/docs_only.py",
            "scripts/dependency_gate.py", "run_tests.py", "scripts/test-postgres",
            "tests/e2e/run.py", "tests/e2e/policy.py", "tests/e2e/sharding.py",
            "tests/e2e/ci_gate_summary.py", "tests/e2e/coverage_map.py",
            "backend/domain/identity/sessions.py",
            "backend/db/library_isolation.py", "backend/web/dispatch.py", "frontend/js/markdown-sanitize.js",
            "tests/test_workflow_supply_chain.py", "tests/pg/test_library_isolation.py",
            POLICY,
        ):
            with self.subTest(path=path):
                self.assertTrue(self.needs_label([path]))
        for path in (
            ".github/ISSUE_TEMPLATE/config.yml", "backend/web/routing_helpers.py",
            "docs/secure-coding.md.bak", "backend/web/dispatch_helpers.py", "tests/pg/test_authorization_extra.py",
            "tests/e2e/test_app.py", "scripts/test-postgres-extra",
        ):
            with self.subTest(path=path):
                self.assertFalse(self.needs_label([path]))

    def test_every_owner_and_guard_of_the_policy_needs_the_label(self):
        controls = {Path(__file__).relative_to(ROOT).as_posix()} | {
            token for token in re.findall(r"`([^`\s]+)`", _controls_table())
            if "/" in token and (ROOT / token).exists()
        }
        self.assertGreater(len(controls), 30)
        self.assertLessEqual(UNGATED_POLICY_PATHS, controls)
        for path in sorted(controls - UNGATED_POLICY_PATHS):
            probe = f"{path}example.py" if path.endswith("/") else path
            with self.subTest(path=path):
                self.assertTrue(self.needs_label([probe]))
        for path in sorted(UNGATED_POLICY_PATHS):
            with self.subTest(ungated=path):
                self.assertFalse(self.needs_label([path]))

    def test_claude_file_tools_cannot_reach_production_data_or_env(self):
        settings = json.loads((ROOT / ".claude/settings.json").read_text(encoding="utf-8"))
        deny = set(settings["permissions"]["deny"])
        for rule in ("Read(/data/**)", "Edit(/data/**)", "Read(/.env)", "Edit(/.env)"):
            with self.subTest(rule=rule):
                self.assertIn(rule, deny)


if __name__ == "__main__":
    unittest.main()
