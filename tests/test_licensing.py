"""Licensing and visible source-of-code notice regressions."""

from __future__ import annotations

from pathlib import Path
import ast
import json
import re
import unittest

from scripts.dependency_gate import parse_runtime_lock


ROOT = Path(__file__).resolve().parents[1]

# Only the SPDX identifiers reviewed as compatible with distributing PRKS
# under AGPL-3.0-only. A new identifier needs a human review of its terms,
# not only an entry here.
REVIEWED_PYTHON_SPDX_IDS = frozenset({
    "0BSD",
    "AGPL-3.0-only",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "CC0-1.0",
    "LGPL-3.0-only",
    "MIT",
    "MIT-0",
    "MIT-CMU",
    "PSF-2.0",
    "Zlib",
})
_SPDX_TOKEN = re.compile(r"\(|\)|[A-Za-z0-9.+-]+")


def _version_tuple(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", version.split(".dev")[0]))


def spdx_license_ids(expression: str) -> list[str]:
    """License ids of an AND/OR expression; anything else raises ValueError."""
    tokens = _SPDX_TOKEN.findall(expression)
    if not tokens or "".join(tokens) != re.sub(r"\s+", "", expression):
        raise ValueError(f"malformed SPDX expression {expression!r}")
    ids: list[str] = []
    depth = 0
    expect_operand = True
    for token in tokens:
        if token == "(" and expect_operand:
            depth += 1
        elif token == ")" and not expect_operand and depth:
            depth -= 1
        elif token in ("AND", "OR") and not expect_operand:
            expect_operand = True
        elif expect_operand and token not in ("(", ")", "AND", "OR", "WITH"):
            ids.append(token)
            expect_operand = False
        else:
            raise ValueError(f"malformed SPDX expression {expression!r}")
    if expect_operand or depth:
        raise ValueError(f"malformed SPDX expression {expression!r}")
    return ids


def _evidence_problem(name: str, version: str, evidence: object) -> str | None:
    if not isinstance(evidence, str) or not evidence:
        return f"{name}: evidence is missing"
    if evidence.startswith("https://"):
        return None
    if "://" in evidence or evidence.startswith("/") or ".." in evidence.split("/"):
        return f"{name}: evidence {evidence!r} is neither https nor a wheel path"
    # A version bump must also move the evidence to the new wheel's metadata.
    dist_info = f"{name.replace('-', '_')}-{version}.dist-info/"
    if ".dist-info/" in evidence and not evidence.startswith(dist_info):
        return f"{name}: evidence {evidence!r} is not in {dist_info}"
    return None


def python_license_problems(
    locked: dict[str, str], reviewed: dict, prks_version: str
) -> list[str]:
    """Every way the reviewed license table disagrees with the runtime lock."""
    packages = reviewed["packages"]
    problems = [
        f"{name}=={locked[name]}: no reviewed license entry"
        for name in sorted(set(locked) - set(packages))
    ]
    problems += [
        f"{name}: reviewed entry for a package not in the lock"
        for name in sorted(set(packages) - set(locked))
    ]
    for name in sorted(set(packages) & set(locked)):
        entry = packages[name]
        if entry.get("version") != locked[name]:
            problems.append(
                f"{name}: reviewed {entry.get('version')}, locked {locked[name]}"
            )
            continue
        try:
            ids = spdx_license_ids(entry.get("license") or "")
        except ValueError as exc:
            problems.append(f"{name}: {exc}")
        else:
            problems += [
                f"{name}: {license_id} is not a reviewed SPDX id"
                for license_id in ids if license_id not in REVIEWED_PYTHON_SPDX_IDS
            ]
        problem = _evidence_problem(name, locked[name], entry.get("evidence"))
        if problem:
            problems.append(problem)
    for item in reviewed.get("pending", []):
        name = item.get("package")
        label = f"pending {name}"
        if packages.get(name, {}).get("version") != item.get("version"):
            problems.append(f"{label}: not the reviewed version of {name}")
        if "license" in item:
            problems.append(f"{label}: an unresolved entry has no license")
        if not item.get("files") or not item.get("reason"):
            problems.append(f"{label}: files and reason are required")
        if not item.get("evidence") or not all(
            isinstance(url, str) and url.startswith("https://")
            for url in item["evidence"]
        ):
            problems.append(f"{label}: evidence must be https URLs")
        due = item.get("resolve_before")
        if not due or _version_tuple(prks_version) >= _version_tuple(due):
            problems.append(f"{label}: must be resolved before PRKS {due}")
    return problems


def _prks_version() -> str:
    # Parsed, not imported: the maintenance module loads psycopg.
    source = (ROOT / "backend" / "domain" / "maintenance" / "format.py").read_text()
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "PRKS_VERSION" for t in node.targets
        ):
            return ast.literal_eval(node.value)
    raise AssertionError("PRKS_VERSION not found")


class LicensingStructureTests(unittest.TestCase):
    def test_agpl_license_matches_pinned_spdx_text(self):
        import hashlib

        license_bytes = (ROOT / "LICENSE").read_bytes()
        git_blob = b"blob " + str(len(license_bytes)).encode("ascii") + b"\0" + license_bytes
        self.assertEqual(
            hashlib.sha1(git_blob, usedforsecurity=False).hexdigest(),
            "0c97efd25b5974b974ed9a8a18207bc4f55bb338",
        )
    def test_readme_has_spdx_and_notices(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("AGPL-3.0-only", readme)
        self.assertIn("THIRD_PARTY_NOTICES.md", readme)
        self.assertIn("CONTRIBUTING.md", readme)
        self.assertIn("Corresponding Source", readme)

    def test_about_notice_is_in_diagnostics_not_general(self):
        settings = ROOT / "frontend-app" / "src" / "features" / "settings"
        general = (settings / "SettingsGeneral.vue").read_text(encoding="utf-8")
        diagnostics = (settings / "SettingsDiagnostics.vue").read_text(encoding="utf-8")
        self.assertNotIn('id="prks-source-code-link"', general)
        for token in (
            'id="prks-settings-about-heading"',
            'id="prks-copyright-notice"',
            "Copyright © 2026 Nikola Perović and other PRKS contributors.",
            "Each author retains copyright in their contributions;",
            "third-party works retain their respective copyrights.",
            'id="prks-source-code-link"',
            'href="https://github.com/Fooftilly/PRKS" target="_blank" rel="noopener noreferrer">',
            'id="prks-license-link"',
            'href="https://github.com/Fooftilly/PRKS/blob/master/LICENSE" target="_blank" rel="noopener noreferrer">',
            'id="prks-third-party-link"',
            'href="https://github.com/Fooftilly/PRKS/blob/master/THIRD_PARTY_NOTICES.md" target="_blank" rel="noopener noreferrer">',
            "AGPL-3.0-only",
            "no warranty",
        ):
            self.assertIn(token, diagnostics)

    def test_vue_bundle_notices_cover_production_lockfile(self):
        import json

        bundle = ROOT / "frontend" / "vue" / "THIRD_PARTY_LICENSES.md"
        source = ROOT / "frontend-app" / "THIRD_PARTY_LICENSES.md"
        notices = bundle.read_text(encoding="utf-8")
        self.assertEqual(notices, source.read_text(encoding="utf-8"))
        package = json.loads((ROOT / "frontend-app" / "package.json").read_text())
        lock = json.loads((ROOT / "frontend-app" / "package-lock.json").read_text())
        # Preserve every installation, including multiple versions of the
        # same package in different node_modules locations. A dict keyed only
        # by package name would silently discard all but one version.
        from collections import Counter
        import re

        production_rows = [
            (
                path.rsplit("node_modules/", 1)[-1],
                item["version"],
                item["license"],
            )
            for path, item in lock["packages"].items()
            if path.startswith("node_modules/")
            and not item.get("dev") and not item.get("optional")
        ]
        inventory = notices.split(
            "<!-- BEGIN GENERATED PRODUCTION DEPENDENCY INVENTORY -->", 1
        )[1].split(
            "<!-- END GENERATED PRODUCTION DEPENDENCY INVENTORY -->", 1
        )[0]
        table_lines = [
            line for line in inventory.splitlines()
            if line.startswith("|") and not line.startswith("| Package |")
            and not line.startswith("| --- |")
        ]
        pattern = re.compile(r"\| `([^`]+)` \| `([^`]+)` \| `([^`]+)` \|")
        parsed = [pattern.fullmatch(line) for line in table_lines]
        self.assertTrue(all(parsed), "Malformed generated dependency inventory row")
        actual_rows = [match.groups() for match in parsed if match]
        self.assertEqual(
            Counter(actual_rows),
            Counter(production_rows),
            "The published inventory must retain every lockfile installation, "
            "including duplicate package names at different versions.",
        )
        for name, version in package["dependencies"].items():
            self.assertEqual(lock["packages"][f"node_modules/{name}"]["version"], version)
        for holder in ("Vue contributors", "Tanner Linsley", "Anthony Fu",
                       "Floating UI contributors", "Atlassian Pty Ltd"):
            self.assertIn(holder, notices)
        self.assertIn("Apache License", notices)
    def test_lockfile_inventory_generator_handles_dependency_updates(self):
        """A lockfile bump regenerates notices without manual table edits."""
        import shutil
        import subprocess

        node = shutil.which("node")
        if not node:
            self.skipTest("Node is not available")
        check = """
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderLicenseInventory } from './frontend-app/scripts/vue-license-inventory.mjs';
const source = readFileSync('frontend-app/THIRD_PARTY_LICENSES.md', 'utf8');
const pkg = JSON.parse(readFileSync('frontend-app/package.json', 'utf8'));
const lock = JSON.parse(readFileSync('frontend-app/package-lock.json', 'utf8'));
assert.equal(renderLicenseInventory(source, pkg, lock), source);
const future = structuredClone(lock);
future.packages['node_modules/example-license-fixture'] = { version: '9.8.7', license: 'MIT' };
const updated = renderLicenseInventory(source, pkg, future);
assert.ok(updated.includes('| `example-license-fixture` | `9.8.7` | `MIT` |'));
future.packages['node_modules/container/node_modules/nested-license-fixture'] = { version: '1.2.3', license: 'MIT' };
const nested = renderLicenseInventory(source, pkg, future);
assert.ok(nested.includes('| `nested-license-fixture` | `1.2.3` | `MIT` |'));
assert.ok(!nested.includes('container/node_modules/nested-license-fixture'));
delete future.packages['node_modules/container/node_modules/nested-license-fixture'];
future.packages['node_modules/container/node_modules/example-license-fixture'] =
  { version: '8.8.8', license: 'MIT' };
const duplicates = renderLicenseInventory(source, pkg, future);
assert.ok(duplicates.includes('| `example-license-fixture` | `9.8.7` | `MIT` |'));
assert.ok(duplicates.includes('| `example-license-fixture` | `8.8.8` | `MIT` |'));
delete future.packages['node_modules/container/node_modules/example-license-fixture'];
assert.equal(renderLicenseInventory(updated, pkg, future), updated);
assert.ok(updated.includes('### Full Apache License 2.0'));
future.packages['node_modules/example-license-fixture'].license = '';
assert.throws(() => renderLicenseInventory(source, pkg, future), /missing version\/license/);
future.packages['node_modules/example-license-fixture'].license = 'SEE LICENSE IN LICENSE';
assert.throws(() => renderLicenseInventory(source, pkg, future), /Unreviewed SPDX license/);
future.packages['node_modules/example-license-fixture'].license = 'GPL-3.0-only OR MIT';
assert.throws(() => renderLicenseInventory(source, pkg, future), /Unreviewed SPDX license/);
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", check],
            cwd=ROOT, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, msg=result.stdout + result.stderr)

    def test_docker_distribution_includes_legal_notices(self):
        dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        dockerignore = (ROOT / ".dockerignore").read_text(encoding="utf-8")
        self.assertIn("COPY LICENSE THIRD_PARTY_NOTICES.md ./", dockerfile)
        self.assertIn("COPY frontend ./frontend", dockerfile)
        for exception in (
            "!THIRD_PARTY_NOTICES.md",
            "!frontend/vue/THIRD_PARTY_LICENSES.md",
            "!frontend/vendor/prks-pdf-viewer/THIRD_PARTY.md",
        ):
            self.assertIn(exception, dockerignore)
    def test_vendor_notices_remain_present(self):
        for name in (
            "citeproc", "codemirror", "csl", "cytoscape", "dompurify", "easymde",
            "idb", "inter", "lucide",
        ):
            with self.subTest(vendor=name):
                self.assertTrue((ROOT / "frontend" / "vendor" / name / "LICENSE").is_file())
        viewer = ROOT / "frontend" / "vendor" / "prks-pdf-viewer"
        self.assertTrue((viewer / "THIRD_PARTY.md").is_file())
        self.assertTrue((viewer / "LICENSES" / "pdfium-LICENSE").is_file())
        # The NPM pdfium-LICENSE is only the EmbedPDF JS wrapper MIT grant.
        # The WASM engine separately requires the original PDFium notices.
        upstream = (
            ROOT / "tools" / "pdf-viewer" / "licenses" / "pdfium-runtime-LICENSE"
        ).read_text(encoding="utf-8")
        shipped = (
            viewer / "LICENSES" / "pdfium-runtime-LICENSE"
        ).read_text(encoding="utf-8")
        self.assertEqual(upstream, shipped)
        self.assertIn("Copyright 2014 The PDFium Authors", shipped)
        self.assertIn("Apache License", shipped)
        notice_line = (
            "PDFium WASM engine — see LICENSES/pdfium-runtime-LICENSE "
            "(upstream BSD-style and Apache-2.0 terms)"
        )
        self.assertIn(
            notice_line + "\n", (viewer / "THIRD_PARTY.md").read_text()
        )
        self.assertIn(
            repr(notice_line).replace('"', "'"),
            (ROOT / "tools" / "pdf-viewer" / "build.mjs").read_text(),
        )
        # Pin the actual source-to-distribution copy operation. A bare
        # filename assertion would pass if only a comment still mentioned it.
        self.assertIn(
            "copyFileSync(\n"
            "    join(here, 'licenses', 'pdfium-runtime-LICENSE'),\n"
            "    join(outDir, 'LICENSES', 'pdfium-runtime-LICENSE'),\n"
            ");",
            (ROOT / "tools" / "pdf-viewer" / "build.mjs").read_text(),
        )


class PythonRuntimeLicenseTests(unittest.TestCase):
    def setUp(self):
        lock = parse_runtime_lock((ROOT / "requirements-lock.txt").read_text())
        self.locked = {name: value[0] for name, value in lock.items()}
        self.reviewed = json.loads((ROOT / "requirements-licenses.json").read_text())

    def problems(self, locked=None, reviewed=None, prks_version="0.8.0.dev0"):
        return python_license_problems(
            self.locked if locked is None else locked,
            self.reviewed if reviewed is None else reviewed,
            prks_version,
        )

    def edited(self, package, field, value):
        import copy

        reviewed = copy.deepcopy(self.reviewed)
        reviewed["packages"][package][field] = value
        return reviewed

    def test_every_locked_package_has_a_reviewed_license(self):
        self.assertEqual(
            python_license_problems(self.locked, self.reviewed, _prks_version()), []
        )

    def test_allowlist_holds_only_ids_in_use(self):
        used = {
            license_id
            for entry in self.reviewed["packages"].values()
            for license_id in spdx_license_ids(entry["license"])
        }
        self.assertEqual(used, REVIEWED_PYTHON_SPDX_IDS)

    def test_new_package_or_version_fails_until_reviewed(self):
        self.assertEqual(
            self.problems(locked={**self.locked, "example-fixture": "1.0"}),
            ["example-fixture==1.0: no reviewed license entry"],
        )
        self.assertEqual(
            self.problems(locked={**self.locked, "pillow": "99.0.0"}),
            ["pillow: reviewed 13.0.0, locked 99.0.0"],
        )
        removed = dict(self.locked)
        del removed["tabulate"]
        self.assertEqual(
            self.problems(locked=removed),
            ["tabulate: reviewed entry for a package not in the lock"],
        )

    def test_license_outside_the_allowlist_fails(self):
        for expression, expected in (
            ("GPL-2.0-only", "pillow: GPL-2.0-only is not a reviewed SPDX id"),
            ("MIT OR GPL-2.0-only", "pillow: GPL-2.0-only is not a reviewed SPDX id"),
            ("PolyForm-Noncommercial-1.0.0",
             "pillow: PolyForm-Noncommercial-1.0.0 is not a reviewed SPDX id"),
            ("SEE LICENSE IN LICENSE",
             "pillow: malformed SPDX expression 'SEE LICENSE IN LICENSE'"),
            ("MIT WITH Classpath-exception-2.0",
             "pillow: malformed SPDX expression 'MIT WITH Classpath-exception-2.0'"),
            ("(MIT", "pillow: malformed SPDX expression '(MIT'"),
            ("", "pillow: malformed SPDX expression ''"),
        ):
            with self.subTest(expression=expression):
                reviewed = self.edited("pillow", "license", expression)
                self.assertEqual(self.problems(reviewed=reviewed), [expected])
        self.assertEqual(
            spdx_license_ids("(Apache-2.0 OR BSD-2-Clause) AND MIT"),
            ["Apache-2.0", "BSD-2-Clause", "MIT"],
        )

    def test_evidence_must_be_a_wheel_path_of_that_version_or_https(self):
        for evidence, expected in (
            ("pillow-12.0.0.dist-info/licenses/LICENSE",
             "pillow: evidence 'pillow-12.0.0.dist-info/licenses/LICENSE' "
             "is not in pillow-13.0.0.dist-info/"),
            ("http://example.invalid/LICENSE",
             "pillow: evidence 'http://example.invalid/LICENSE' "
             "is neither https nor a wheel path"),
            ("", "pillow: evidence is missing"),
        ):
            with self.subTest(evidence=evidence):
                reviewed = self.edited("pillow", "evidence", evidence)
                self.assertEqual(self.problems(reviewed=reviewed), [expected])

    def test_unresolved_model_license_is_explicit_and_expires(self):
        self.assertEqual(
            [(item["package"], item["resolve_before"])
             for item in self.reviewed["pending"]],
            [("pymupdf", "1.0")],
        )
        self.assertEqual(
            self.problems(prks_version="1.0.0"),
            ["pending pymupdf: must be resolved before PRKS 1.0"],
        )
        import copy

        reviewed = copy.deepcopy(self.reviewed)
        reviewed["pending"][0]["license"] = "AGPL-3.0-only"
        self.assertEqual(
            self.problems(reviewed=reviewed),
            ["pending pymupdf: an unresolved entry has no license"],
        )
        reviewed = self.edited("pymupdf", "version", "2.2")
        reviewed["packages"]["pymupdf"]["evidence"] = "pymupdf-2.2.dist-info/COPYING"
        self.assertEqual(
            self.problems(reviewed=reviewed, locked={**self.locked, "pymupdf": "2.2"}),
            ["pending pymupdf: not the reviewed version of pymupdf"],
        )



if __name__ == "__main__":
    unittest.main()
