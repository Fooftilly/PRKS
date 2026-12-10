"""Guard the wiring of the secure coding policy (docs/secure-coding.md, #1779).

Mergify evaluates its rules from master. These tests check the security
impact rule before a change takes effect, using the PR body without
Markdown comments.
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
_COMMENT = re.compile(r"<!--.*?-->", re.S)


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
        self.assertEqual(impact["if"], ["base = master", "author != dependabot[bot]"])
        [body_condition] = impact["success_conditions"]
        self.body = _regex(body_condition, "body")

    def impact_recorded(self, body: str) -> bool:
        return self.body.search(_COMMENT.sub("", body)) is not None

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

    def test_a_new_library_api_operation_records_its_boundaries(self):
        body = (
            "## Security impact\n\n"
            "Boundaries: new Library-scoped route POST /api/concepts/merge (HTTP only).\n"
            "Controls: library_command with EDIT_LIBRARY; every statement filters %(library_id)s.\n"
            "Negative tests: reader 403, other Library 401, other Library's id not_found with rows unchanged.\n"
            "Remaining risk: none known.\n"
        )
        self.assertTrue(self.impact_recorded(body))

    def test_security_review_label_is_not_a_merge_requirement(self):
        protections = _protections()
        self.assertNotIn("PRKS / Security-sensitive change reviewed", protections)
        for name, rule in protections.items():
            with self.subTest(rule=name):
                self.assertFalse(any("security-reviewed" in condition for condition in rule["success_conditions"]))

    def test_a_sensitive_ci_change_records_its_security_impact(self):
        body = (
            "## Security impact\n\n"
            "Boundaries: CI gate and test selection.\n"
            "Controls: required checks remain in effect.\n"
            "Negative tests: gate selection regression tests pass.\n"
            "Remaining risk: independent review is required.\n"
        )
        self.assertTrue(self.impact_recorded(body))

    def test_claude_file_tools_cannot_reach_production_data_or_env(self):
        settings = json.loads((ROOT / ".claude/settings.json").read_text(encoding="utf-8"))
        deny = set(settings["permissions"]["deny"])
        for rule in ("Read(/data/**)", "Edit(/data/**)", "Read(/.env)", "Edit(/.env)"):
            with self.subTest(rule=rule):
                self.assertIn(rule, deny)


if __name__ == "__main__":
    unittest.main()
