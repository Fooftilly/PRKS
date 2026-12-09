"""Tests for the read-only dependency change classification."""
from __future__ import annotations

import fnmatch
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

from scripts.dependency_pr_report import (
    ROOT, RULES, changed_paths, classify, manifest_changes, pins, render, update_type, version_changes,
)


class ImpactReportTests(unittest.TestCase):
    def test_runtime_and_vue(self) -> None:
        selected = classify({"requirements.txt", "frontend-app/package-lock.json"})
        self.assertEqual([x[0] for x in selected], ["Python runtime", "Vue app"])

    def test_npm_island_lane_names_the_build_entry_point(self) -> None:
        output = render({"tools/research-graph/package-lock.json"})
        self.assertIn("python scripts/build_frontend.py --island research-graph", output)

    def test_workflow_changes_select_lint(self) -> None:
        self.assertIn("actionlint", render({".github/workflows/codeql.yml"}))

    def test_non_dependency_change_does_not_claim_approval(self) -> None:
        output = render({"backend/work_identity.py"})
        self.assertIn("No tracked dependency scope", output)
        self.assertIn("not proof", output)

    @patch("scripts.dependency_pr_report.subprocess.run")
    def test_refuses_non_merge_checkout(self, run) -> None:
        run.return_value.stdout = "a" * 40 + " " + "b" * 40 + "\n"
        with self.assertRaisesRegex(ValueError, "two-parent PR merge"):
            changed_paths()
        self.assertEqual(run.call_count, 1)

    @patch("scripts.dependency_pr_report.subprocess.run")
    def test_diff_tracks_first_parent_of_merge_not_stale_event_base(self, run) -> None:
        sha = "a" * 40
        actual_base = "b" * 40
        head = "c" * 40
        from unittest.mock import Mock
        run.side_effect = [
            Mock(stdout=f"{sha} {actual_base} {head}\n"),
            Mock(stdout=b"requirements.txt\0frontend-app/package.json\0"),
        ]
        result = changed_paths()
        self.assertEqual(result, {"requirements.txt", "frontend-app/package.json"})
        self.assertEqual(run.call_args.args[0], [
            "git", "diff", "--name-only", "-z", actual_base, "HEAD", "--"
        ])
        self.assertTrue(run.call_args.kwargs["check"])

    def test_advised_npm_commands_use_the_one_build_entry_point(self) -> None:
        from scripts.build_frontend import ISLANDS

        islands = {
            "Vue app": "frontend-app", "Frontend vendor": "frontend-vendor",
            "PDF viewer": "pdf-viewer", "Research graph": "research-graph",
        }
        self.assertEqual(set(islands.values()), {island.name for island in ISLANDS})
        for name, _patterns, _checks, command in RULES:
            if name in islands:
                self.assertEqual(command, f"python scripts/build_frontend.py --island {islands[name]}")


class UpdateTypeTests(unittest.TestCase):
    def test_update_types(self) -> None:
        cases = {
            ("5.9.3", "6.0.0"): "major",
            ("^3.5.13", "^3.6.0"): "minor",
            ("1.2.3", "1.2.4"): "patch",
            ("3.14-slim", "3.15-slim"): "minor",
            ("24.22.3-trixie-slim", "25.0.0-trixie-slim"): "major",
            ("2.0.0", "1.9.0"): "downgrade",
            ("latest", "1.0.0"): "unknown",
            ("@3d3c42e5aac5ba805825da76410c181273ba90b1", "v8.0.0 @9000827ccba6"): "unknown",
            ("v7.0.1 @3d3c42e5aac5", "v7.0.1 @aa + v7.0.2 @bb"): "unknown",
            ("v7.0.1 @3d3c42e5aac5", "v8.0.0 @9000827ccba6"): "major",
            ("v7.0.1 @1aaaaaaaaaaa", "v7.0.1 @2bbbbbbbbbbb"): "other",
            ("@1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "@2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"): "unknown",
            ("latest@sha256:abc", "latest@sha256:def"): "unknown",
            ("3.14-slim@sha256:abc", "3.14-slim@sha256:def"): "other",
            ("github:org/tool#branch-1", "github:org/tool#branch-2"): "unknown",
            ("npm:vue@3.5.0", "npm:vue@4.0.0"): "unknown",
            (">=1.2.0 <2", ">=1.3.0 <2"): "minor",
            ("2.0.0rc1", "2.0.0"): "other",
        }
        for (old, new), want in cases.items():
            with self.subTest(old=old, new=new):
                self.assertEqual(update_type(old, new), want)

    def test_pins_read_each_manifest_kind(self) -> None:
        package = json.dumps({"dependencies": {"vue": "3.5.0"}, "devDependencies": {"vite": "7.0.0"},
                              "optionalDependencies": {"fsevents": "2.3.3"}, "peerDependencies": {"react": "^18"}})
        self.assertEqual(pins("frontend-app/package.json", package),
                         {"vue": "3.5.0", "vite (dev)": "7.0.0", "fsevents (optional)": "2.3.3", "react (peer)": "^18"})
        self.assertEqual(pins("requirements.txt", "Pillow==12.3.0\n# x==1\npydantic == 2.14.4 ; python_version>'3'\n"),
                         {"Pillow": "12.3.0", "pydantic": "2.14.4"})
        self.assertEqual(pins("Dockerfile", "FROM node:24.22.3-slim@sha256:ab AS n\nFROM python:3.14-slim\n"),
                         {"node (n)": "24.22.3-slim@sha256:ab", "python (final)": "3.14-slim"})
        digest_only = version_changes({"python": "3.14-slim@sha256:aa"}, {"python": "3.14-slim@sha256:bb"})
        self.assertEqual(digest_only, [("python", "3.14-slim@sha256:aa", "3.14-slim@sha256:bb", "other")])
        self.assertEqual(pins("Dockerfile", ""), {})
        workflow = ("steps:\n  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n"
                    "    uses: ./.github/actions/docs-scope\n"
                    "  - uses: 'owner/tool@0123456789abcdef0123456789abcdef01234567'\n")
        self.assertEqual(pins(".github/workflows/ci.yml", workflow), {
            "actions/checkout": "v7.0.1 @3d3c42e5aac5",
            "owner/tool": "@0123456789abcdef0123456789abcdef01234567",
        })

    def test_action_notes_must_be_versions(self) -> None:
        flow = ("    uses: owner/a@1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # pinned\n"
                "    uses: owner/b@2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # v30\n"
                "    uses: owner/c@v4\n")
        self.assertEqual(pins(".github/actions/x/action.yml", flow), {
            "owner/a": "@1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "owner/b": "v30 @2bbbbbbbbbbb",
            "owner/c": "v4",
        })
        bumped = flow.replace("1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "2b" + "c" * 38)
        path = ".github/workflows/a.yml"
        self.assertEqual(version_changes(pins(path, flow), pins(path, bumped)),
                         [("owner/a", "@1" + "a" * 39, "@2b" + "c" * 38, "unknown")])
        numeric = "    uses: owner/n@" + "1" * 40 + "\n"
        self.assertEqual(version_changes(pins(path, numeric), pins(path, numeric.replace("1" * 40, "2" * 40))),
                         [("owner/n", "@" + "1" * 40, "@" + "2" * 40, "unknown")])
        self.assertEqual(version_changes({}, pins(path, numeric)), [("owner/n", "(new)", "@" + "1" * 40, "unknown")])

    def test_npm_name_in_two_sections_keeps_both_pins(self) -> None:
        before = json.dumps({"peerDependencies": {"vue": "^3.5.0"}, "devDependencies": {"vue": "3.5.13", "vite": "7"}})
        after = before.replace("^3.5.0", "^4.0.0")
        self.assertEqual(version_changes(pins("package.json", before), pins("package.json", after)),
                         [("vue (peer)", "^3.5.0", "^4.0.0", "major")])
        peer_only = json.dumps({"peerDependencies": {"vue": "^3.5.0"}})
        self.assertEqual(version_changes(pins("package.json", peer_only), pins("package.json", after)),
                         [("vite (dev)", "(new)", "7", "added"), ("vue (dev)", "(new)", "3.5.13", "added"),
                          ("vue (peer)", "^3.5.0", "^4.0.0", "major")])
        self.assertEqual(version_changes(pins("package.json", after), pins("package.json", peer_only))[-1],
                         ("vue (peer)", "^4.0.0", "^3.5.0", "downgrade"))

    def test_table_cells_cannot_add_columns_or_rows(self) -> None:
        output = render({"a.yml"}, [("a.yml", "owner/x", "v1 @a | v2 @b", "v3\n@c", "unknown")])
        self.assertIn("| a.yml | owner/x | v1 @a \\| v2 @b | v3 @c | unknown |", output)

    def test_added_pin_without_readable_version_is_unknown(self) -> None:
        self.assertEqual(version_changes({}, {"owner/a": "@" + "1" * 40, "owner/b": "v5 @abc", "img (final)": "latest"}), [
            ("img (final)", "(new)", "latest", "unknown"),
            ("owner/a", "(new)", "@" + "1" * 40, "unknown"),
            ("owner/b", "(new)", "v5 @abc", "added"),
        ])

    def test_composite_action_only_diff_reaches_the_report(self) -> None:
        path = ".github/actions/docs-scope/action.yml"
        self.assertEqual([lane[0] for lane in classify({path})], ["GitHub automation"])
        workflow = yaml.safe_load((ROOT / ".github/workflows/dependency-review.yml").read_text(encoding="utf-8"))
        filters = workflow[True]["pull_request"]["paths"]
        self.assertTrue(any(fnmatch.fnmatch(path, pattern.replace("**/", "*")) for pattern in filters))

    def test_docker_stages_sharing_an_image_keep_separate_pins(self) -> None:
        before = ("FROM python:3.14-slim@sha256:aa AS frontend-builder\nFROM node:24 AS tool\n"
                  "FROM python:3.14-slim@sha256:aa\n")
        after = before.replace("sha256:aa AS", "sha256:bb AS")
        self.assertEqual(version_changes(pins("Dockerfile", before), pins("Dockerfile", after)), [
            ("python (frontend-builder)", "3.14-slim@sha256:aa", "3.14-slim@sha256:bb", "other"),
        ])
        unnamed = pins("Dockerfile", "FROM python:3.13 \nFROM python:3.14\n")
        self.assertEqual(unnamed, {"python (stage 1)": "3.13", "python (final)": "3.14"})

    def test_version_changes_and_render_flag_majors(self) -> None:
        changes = version_changes({"vue": "3.5.0", "old": "1.0.0", "same": "1"},
                                  {"vue": "4.0.0", "new": "2.0.0", "same": "1"})
        self.assertEqual(changes, [("new", "(new)", "2.0.0", "added"), ("old", "1.0.0", "(removed)", "removed"),
                                   ("vue", "3.5.0", "4.0.0", "major")])
        output = render({"frontend-app/package.json"}, [("frontend-app/package.json", *changes[2])])
        self.assertIn("| frontend-app/package.json | vue | 3.5.0 | 4.0.0 | major |", output)
        self.assertIn("**Major updates (migration work, not routine):** vue.", output)
        routine = render({"requirements.txt"}, [("requirements.txt", "Pillow", "12.3.0", "12.3.1", "patch")])
        self.assertIn("No major update among the direct pins: routine maintenance.", routine)

    def test_unclassified_action_update_withholds_routine_verdict(self) -> None:
        old_flow = "    uses: owner/tool@0123456789abcdef0123456789abcdef01234567\n"
        new_flow = "    uses: owner/tool@89abcdef0123456789abcdef0123456789abcdef\n"
        changes = [(".github/workflows/ci.yml", *change)
                   for change in version_changes(pins(".github/workflows/ci.yml", old_flow),
                                                 pins(".github/workflows/ci.yml", new_flow))]
        changes.append(("requirements.txt", "Pillow", "12.3.0", "12.3.1", "patch"))
        output = render({".github/workflows/ci.yml", "requirements.txt"}, changes)
        self.assertIn("| owner/tool |", output)
        self.assertIn("**Unclassified updates (partial summary, inspect by hand):** owner/tool.", output)
        self.assertNotIn("routine maintenance", output)

    def test_manifest_changes_compare_the_merge_base_parent(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)

            def git(*argv: str) -> None:
                subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *argv], cwd=root, check=True,
                               capture_output=True)

            git("init", "-q", "-b", "master")
            (root / "requirements.txt").write_text("Pillow==12.3.0\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-qm", "base")
            git("checkout", "-qb", "pr")
            (root / "requirements.txt").write_text("Pillow==13.0.0\n", encoding="utf-8")
            git("commit", "-qam", "bump")
            git("checkout", "-q", "master")
            (root / "README").write_text("x\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-qm", "other")
            git("merge", "-q", "--no-ff", "--no-edit", "pr")
            self.assertEqual(manifest_changes({"requirements.txt", "README"}, root),
                             [("requirements.txt", "Pillow", "12.3.0", "13.0.0", "major")])

    @patch("scripts.dependency_pr_report._merge_parents", return_value=["h", "b", "p"])
    def test_unreadable_manifest_is_unknown_not_a_crash(self, _parents) -> None:
        bodies = {"a/package.json": "{,}", "b/package.json": '{"dependencies": []}', "c/package.json": "[]"}
        with patch("scripts.dependency_pr_report._show", side_effect=lambda _root, _rev, path: bodies[path]):
            self.assertEqual(manifest_changes(set(bodies)), [
                (path, "(unreadable manifest)", "?", "?", "unknown") for path in sorted(bodies)
            ])

    @patch("scripts.dependency_pr_report._merge_parents", return_value=["m", "base", "head"])
    def test_changed_non_string_pin_is_unknown_not_a_crash(self, _parents) -> None:
        for value in (None, 3):
            with self.subTest(value=value):
                revisions = {"base": json.dumps({"dependencies": {"vue": "3.5.46"}}),
                             "HEAD": json.dumps({"dependencies": {"vue": value}})}
                with patch("scripts.dependency_pr_report._show", side_effect=lambda _root, rev, _path, bodies=revisions: bodies[rev]):
                    changes = manifest_changes({"frontend-app/package.json", "requirements.txt"})
                self.assertIn(("frontend-app/package.json", "(unreadable manifest)", "?", "?", "unknown"), changes)
                self.assertIn("**Unclassified updates", render({"frontend-app/package.json"}, changes))

    def test_downgrade_of_a_current_frontend_pin_withholds_routine_verdict(self) -> None:
        package = (ROOT / "frontend-app/package.json").read_text(encoding="utf-8")
        current = json.loads(package)["dependencies"]["@vueuse/core"]
        older = f"{int(current.split('.')[0]) - 1}.0.0"
        changes = [("frontend-app/package.json", *change)
                   for change in version_changes(pins("package.json", package),
                                                 pins("package.json", package.replace(f'"{current}"', f'"{older}"')))]
        self.assertEqual(changes, [("frontend-app/package.json", "@vueuse/core", current, older, "downgrade")])
        output = render({"frontend-app/package.json"}, changes)
        self.assertIn("**Downgrades (compatibility review, not routine):** @vueuse/core.", output)
        self.assertNotIn("routine maintenance", output)

    def test_lockfile_change_limits_routine_verdict_to_direct_pins(self) -> None:
        direct = [("requirements.txt", "Pillow", "12.3.0", "12.3.1", "patch")]
        paths = {"requirements.txt", "requirements-lock.txt", "tools/pdf-viewer/package-lock.json"}
        output = render(paths, direct)
        self.assertIn("**Lockfile changes (transitive versions not classified, inspect by hand):** "
                      "requirements-lock.txt, tools/pdf-viewer/package-lock.json.", output)
        self.assertIn("No major update among the direct pins: routine maintenance. "
                      "The lockfile changes above are not covered.", output)
        self.assertIn("**Lockfile changes", render({"frontend-app/package-lock.json"}, []))

    def test_python_series_change_in_the_dockerfile_is_a_runtime_migration(self) -> None:
        dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn("FROM python:3.14-slim@sha256:", dockerfile)
        migrated = dockerfile.replace("python:3.14-slim@", "python:3.15-slim@")
        changes = [("Dockerfile", *change)
                   for change in version_changes(pins("Dockerfile", dockerfile), pins("Dockerfile", migrated))]
        self.assertTrue(changes)
        self.assertTrue(all(name.startswith("python (") and kind == "minor" for _, name, _, _, kind in changes))
        output = render({"Dockerfile"}, changes)
        self.assertIn("**Python runtime migration (not routine):** " + ", ".join(sorted(c[1] for c in changes)), output)
        self.assertNotIn("routine maintenance", output)
        refreshed = dockerfile.replace("python:3.14-slim@sha256:", "python:3.14-slim@sha256:0")
        digest_only = [("Dockerfile", *change)
                       for change in version_changes(pins("Dockerfile", dockerfile), pins("Dockerfile", refreshed))]
        self.assertIn("No major update among the direct pins: routine maintenance.", render({"Dockerfile"}, digest_only))


if __name__ == "__main__":
    unittest.main()
