"""Synthetic regression fixtures for the bounded, advisory runtime SBOM report."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

from scripts.ci.summarize_runtime_sbom import (
    TOP_LIMIT,
    age_hours,
    markdown,
    read_json,
    safe,
    summarize,
    PACKAGE,
)

IMAGE = "sha256:" + "b" * 64
WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/runtime-sbom-pilot.yml"


def row(
    advisory: str,
    pkg: str,
    kind: str = "deb",
    severity: str = "High",
    fix_state: str = "fixed",
    versions: list[str] | None = None,
    installed: str = "1.0",
) -> dict:
    return {
        "vulnerability": {
            "id": advisory,
            "severity": severity,
            "fix": {"state": fix_state, "versions": versions if versions is not None else ["2.0"]},
        },
        "artifact": {
            "id": "Package-" + pkg,
            "name": pkg,
            "version": installed,
            "type": kind,
            "locations": [{"path": "/never/publish/a/private/filename.pdf"}],
        },
    }


def fixture(*rows: dict) -> tuple[dict, dict]:
    return (
        {"spdxVersion": "SPDX-2.3", "packages": [{"name": "synthetic"}]},
        {
            "descriptor": {
                "name": "grype",
                "version": "0.121.0",
                "timestamp": "2026-10-25T14:46:00Z",
                "db": {"status": {"built": "2026-10-25T06:27:34Z"}},
                "configuration": {"probe_label": "fixture content must never appear in report"},
            },
            "distro": {"name": "debian", "version": "13"},
            "matches": list(rows),
        },
    )


class RuntimeSbomSummaryTests(unittest.TestCase):
    def test_unique_ids_pairs_and_separate_ecosystems(self) -> None:
        one = row("CVE-2026-12345", "libalpha")
        two = row("CVE-2026-12345", "libbeta", fix_state="wont-fix", versions=[])
        three = row("GHSA-abcd-1234-efgh", "pip", "python", "Medium")
        sbom, scan = fixture(one, one, two, three)
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(output["match_count"], 4)
        self.assertEqual(output["unique_advisory_ids"], 2)
        self.assertEqual(output["unique_package_advisory_pairs"], 3)
        self.assertEqual(output["by_ecosystem"]["OS: deb"]["matches"], 3)
        self.assertEqual(output["by_ecosystem"]["OS: deb"]["affected_packages"], 2)
        self.assertEqual(output["by_ecosystem"]["Python"]["matches"], 1)
        self.assertEqual(output["by_fix_state"]["fix-listed"], 3)
        self.assertEqual(output["by_fix_state"]["wont-fix"], 1)
        self.assertEqual(output["grype_db_age_hours"], 8.31)

    def test_same_package_advisory_with_two_versions_has_deterministic_order(self) -> None:
        old = row("CVE-2026-12345", "libalpha", installed="1.0")
        new = row("CVE-2026-12345", "libalpha", installed="1.1")
        old["artifact"]["id"] = "Package-libalpha-1.0"
        new["artifact"]["id"] = "Package-libalpha-1.1"
        sbom, scan = fixture(new, old)
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(output["match_count"], 2)
        self.assertEqual(output["unique_advisory_ids"], 1)
        self.assertEqual(output["unique_package_advisory_pairs"], 2)
        self.assertEqual(
            [entry["installed"] for entry in output["triage_examples"]],
            ["1.0", "1.1"],
        )

    def test_fix_listed_requires_usable_versions(self) -> None:
        a = row("CVE-2026-12345", "library", versions=["bad\nvalue"])
        sbom, scan = fixture(a)
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(output["by_fix_state"]["unknown"], 1)
        self.assertEqual(output["triage_examples"][0]["fixed_versions"], "none listed")

    def test_top_prioritizes_fix_listed_then_severity_and_is_bounded(self) -> None:
        sample = [row(f"CVE-2026-{20000 + i}", f"package{i}", severity="Low") for i in range(20)]
        sample += [
            row("CVE-2026-99001", "unfixed", severity="Critical", fix_state="not-fixed", versions=[]),
            row("CVE-2026-99002", "fix-critical", severity="Critical"),
            row("CVE-2026-99003", "fix-high", severity="High"),
        ]
        sbom, scan = fixture(*sample)
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(len(output["triage_examples"]), TOP_LIMIT)
        self.assertEqual(
            [v["severity"] for v in output["triage_examples"][:2]],
            ["Critical", "High"],
        )
        self.assertTrue(all(v["fix_state"] == "fix-listed" for v in output["triage_examples"][:-1]))
        self.assertEqual(output["triage_examples"][-1]["fix_state"], "not-fixed")
        self.assertEqual(output["triage_examples"][-1]["severity"], "Critical")

    def test_whitelisted_labels_no_private_paths_or_descriptions(self) -> None:
        probe_label = "fixture confidential identifier"
        sample = row("CVE-2026-12345", f"bad|{probe_label}", installed=f"1.0\n{probe_label}")
        sbom, scan = fixture(sample)
        scan["matches"][0]["vulnerability"]["description"] = probe_label
        scan["matches"][0]["artifact"]["locations"] = [{"path": "/home/user/" + probe_label}]
        output = summarize(sbom, scan, IMAGE)
        text = markdown(output) + json.dumps(output)
        self.assertNotIn(probe_label, text)
        self.assertNotIn("fixture content must never appear in report", text)
        self.assertNotIn("locations", text)
        self.assertNotIn("description", text)
        self.assertEqual(output["match_count"], 1)
        self.assertEqual(output["triage_examples"], [])

    def test_expected_grype_v6_database_metadata(self) -> None:
        sbom, scan = fixture()
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(output["grype_db_built_at"], "2026-10-25T06:27:34Z")
        self.assertEqual(output["grype_scan_at"], "2026-10-25T14:46:00Z")
        self.assertEqual(output["by_severity"]["Critical"], 0)

    def test_balanced_examples_keep_os_high_without_listed_fix(self) -> None:
        rows = [
            row(f"GHSA-abcd-{2000 + i}-wxyz", "pip", "python", "Medium")
            for i in range(13)
        ]
        rows += [
            row(f"CVE-2026-{30000 + i}", f"debian{i}", "deb",
                "High", fix_state="wont-fix", versions=[])
            for i in range(20)
        ]
        sbom, scan = fixture(*rows)
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(len(output["triage_examples"]), TOP_LIMIT)
        self.assertEqual(
            sum(v["fix_state"] == "fix-listed" for v in output["triage_examples"]), 6
        )
        self.assertEqual(
            sum(v["ecosystem"] == "OS: deb" for v in output["triage_examples"]), 6
        )

    def test_low_severity_no_fix_never_hides_critical_listed_fixes(self) -> None:
        rows = [
            row(f"CVE-2026-{61000 + i}", f"fixed-critical{i}", severity="Critical")
            for i in range(7)
        ]
        rows += [
            row(f"CVE-2026-{62000 + i}", f"unfixed-low{i}", severity="Low",
                fix_state="not-fixed", versions=[])
            for i in range(6)
        ]
        sbom, scan = fixture(*rows)
        report = summarize(sbom, scan, IMAGE)
        self.assertEqual(len(report["triage_examples"]), TOP_LIMIT)
        self.assertEqual(
            sum(v["severity"] == "Critical" and v["fix_state"] == "fix-listed"
                for v in report["triage_examples"]),
            7,
        )
        self.assertEqual(
            sum(v["severity"] == "Low" for v in report["triage_examples"]), 5
        )

    def test_balanced_examples_fill_unused_nonfix_slots(self) -> None:
        sbom, scan = fixture(*[
            row(f"CVE-2026-{50000 + i}", f"pip{i}", "python") for i in range(16)
        ])
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(len(output["triage_examples"]), TOP_LIMIT)
        self.assertTrue(all(v["fix_state"] == "fix-listed" for v in output["triage_examples"]))

    def test_literal_redacted_is_a_valid_public_package_and_version(self) -> None:
        item = row("CVE-2026-12345", "redacted", installed="redacted", versions=["redacted"])
        sbom, scan = fixture(item)
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(output["triage_examples"][0]["package"], "redacted")
        self.assertEqual(output["triage_examples"][0]["installed"], "redacted")
        self.assertEqual(output["by_fix_state"]["fix-listed"], 1)

    def test_malformed_spdx_package_entry_is_rejected(self) -> None:
        sbom, scan = fixture()
        with self.assertRaisesRegex(ValueError, "malformed SPDX package"):
            summarize({"spdxVersion": "SPDX-2.3", "packages": [None]}, scan, IMAGE)

    def test_impossible_grype_timestamps_are_not_printed_as_valid(self) -> None:
        sbom, scan = fixture()
        scan["descriptor"]["timestamp"] = "2026-99-99T45:80:00Z"
        scan["descriptor"]["db"]["status"]["built"] = "2026-02-30T13:00:00Z"
        output = summarize(sbom, scan, IMAGE)
        self.assertEqual(output["grype_scan_at"], "unknown")
        self.assertEqual(output["grype_db_built_at"], "unknown")
        self.assertIsNone(output["grype_db_age_hours"])

    def test_bad_scanner_shapes_fail_closed(self) -> None:
        sbom, scan = fixture()
        with self.assertRaisesRegex(ValueError, "invalid built image"):
            summarize(sbom, scan, "invalid")
        with self.assertRaisesRegex(ValueError, "no packages"):
            summarize({"spdxVersion": "SPDX-2.3", "packages": []}, scan, IMAGE)
        with self.assertRaisesRegex(ValueError, "matches list"):
            summarize(sbom, {"descriptor": {"name": "grype"}}, IMAGE)
        with self.assertRaisesRegex(ValueError, "match row"):
            summarize(sbom, {**scan, "matches": [3]}, IMAGE)
        with self.assertRaisesRegex(ValueError, "descriptor"):
            summarize(sbom, {**scan, "descriptor": {"name": "another"}}, IMAGE)

    def test_missing_and_invalid_database_freshness(self) -> None:
        self.assertIsNone(age_hours("unknown", "2026-10-25T00:00:00Z"))
        self.assertIsNone(age_hours("2026-10-24T00:00:00Z", "2026-10-25T00:00:00Z"))
        self.assertEqual(age_hours("2026-10-25T08:00:00Z", "2026-10-25T07:00:00Z"), 1.0)
        sbom, scan = fixture()
        del scan["descriptor"]["db"]
        self.assertEqual(summarize(sbom, scan, IMAGE)["grype_db_built_at"], "unknown")

    def test_unusual_values_are_not_echoed_into_markdown(self) -> None:
        self.assertEqual(safe("ok-valid", PACKAGE), "ok-valid")
        self.assertEqual(safe("| malicious markdown", PACKAGE), "redacted")
        sbom, scan = fixture(row("PRIVATE-{do-not-leak}", "libalpha"))
        result = summarize(sbom, scan, IMAGE)
        self.assertEqual(result["triage_examples"], [])
        self.assertEqual(result["unique_advisory_ids"], 1)

    def test_apt_packages_record_the_installed_closure_with_versions(self) -> None:
        def deb(spdx_id: str, name: str, version: str) -> dict:
            purl = f"pkg:deb/debian/{name}@{version}?distro=debian-13"
            return {"SPDXID": spdx_id, "name": name, "versionInfo": version,
                    "externalRefs": [{"referenceType": "purl", "referenceLocator": purl}]}

        sbom, scan = fixture()
        sbom["packages"] = [
            deb("q", "qpdf", "12.2.0-1"), deb("l", "libqpdf30", "12.2.0-1"),
            deb("g", "libgnutls30t64", "3.8.9-3+deb13u4"), deb("u", "unrelated", "1.0"),
            {"SPDXID": "p", "name": "pillow", "versionInfo": "13.0.0",
             "externalRefs": [{"referenceType": "purl", "referenceLocator": "pkg:pypi/pillow@13.0.0"}]},
        ]
        sbom["relationships"] = [
            {"spdxElementId": "l", "relationshipType": "DEPENDENCY_OF", "relatedSpdxElement": "q"},
            {"spdxElementId": "g", "relationshipType": "DEPENDENCY_OF", "relatedSpdxElement": "l"},
            {"spdxElementId": "p", "relationshipType": "DEPENDENCY_OF", "relatedSpdxElement": "q"},
            {"spdxElementId": "u", "relationshipType": "CONTAINS", "relatedSpdxElement": "q"},
        ]
        output = summarize(sbom, scan, IMAGE, ["qpdf"])
        self.assertEqual(output["deb_packages"], 4)
        self.assertEqual(output["apt_packages"], [
            {"name": "libgnutls30t64", "version": "3.8.9-3+deb13u4"},
            {"name": "libqpdf30", "version": "12.2.0-1"},
            {"name": "qpdf", "version": "12.2.0-1"},
        ])
        self.assertIn("qpdf 12.2.0-1", markdown(output))
        with self.assertRaisesRegex(ValueError, "APT package curl"):
            summarize(sbom, scan, IMAGE, ["qpdf", "curl"])
        sbom["packages"][0]["versionInfo"] = ""
        with self.assertRaisesRegex(ValueError, "APT package qpdf"):
            summarize(sbom, scan, IMAGE, ["qpdf"])

    def test_sbom_only_check_needs_no_scan_and_fails_on_a_missing_apt_version(self) -> None:
        from scripts.ci import summarize_runtime_sbom as module

        purl = "pkg:deb/debian/qpdf@12.2.0-1?distro=debian-13"
        sbom = {"spdxVersion": "SPDX-2.3", "packages": [
            {"SPDXID": "q", "name": "qpdf", "versionInfo": "12.2.0-1",
             "externalRefs": [{"referenceType": "purl", "referenceLocator": purl}]}]}
        with tempfile.TemporaryDirectory() as folder, patch("os.getcwd", return_value=folder):
            (Path(folder) / "prks-runtime.spdx.json").write_text(json.dumps(sbom), encoding="utf-8")
            with patch.object(module, "dockerfile_apt_packages", return_value=["qpdf"]):
                module.main(["--sbom-only"])
            self.assertEqual(sorted(p.name for p in Path(folder).iterdir()), ["prks-runtime.spdx.json"])
            with patch.object(module, "dockerfile_apt_packages", return_value=["qpdf", "curl"]):
                with self.assertRaisesRegex(ValueError, "APT package curl"):
                    module.main(["--sbom-only"])

    def test_bounded_file_reader(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "test.json"
            path.write_text(json.dumps({"matches": []}), encoding="utf-8")
            self.assertEqual(read_json(path), {"matches": []})
            path.write_text("[1, 2]", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "JSON object"):
                read_json(path)
            with patch("scripts.ci.summarize_runtime_sbom.MAX_INPUT_BYTES", 2):
                with self.assertRaisesRegex(ValueError, "bounded size limit"):
                    read_json(path)


class RuntimeSbomWorkflowTests(unittest.TestCase):
    """The release SBOM path holds no advisory step; the advisory job runs for every event as on master."""

    def setUp(self) -> None:
        self.workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        self.jobs = self.workflow["jobs"]

    def steps(self, job: str) -> list[dict]:
        return self.jobs[job]["steps"]

    def index(self, job: str, predicate) -> int:
        found = [i for i, step in enumerate(self.steps(job)) if predicate(step)]
        self.assertEqual(len(found), 1, (job, found))
        return found[0]

    def test_triggers(self) -> None:
        on = self.workflow.get("on", self.workflow.get(True))
        self.assertEqual(sorted(on), ["pull_request", "release", "workflow_dispatch"])
        self.assertEqual(on["release"], {"types": ["published"]})

    def test_release_attachment_needs_only_the_checked_sbom(self) -> None:
        job = self.jobs["release-sbom"]
        self.assertEqual(job["needs"], "release-image-sbom")
        self.assertEqual(job["if"], "${{ github.event_name == 'release' }}")
        downloads = [step for step in job["steps"] if "download-artifact" in step.get("uses", "")]
        self.assertEqual([step["with"]["name"] for step in downloads], ["prks-release-sbom"])

    def test_release_image_job_builds_exports_checks_then_uploads(self) -> None:
        job = "release-image-sbom"
        self.assertEqual(self.jobs[job]["if"], "${{ github.event_name == 'release' }}")
        self.assertNotIn("needs", self.jobs[job])
        build = self.index(job, lambda st: "docker build" in st.get("run", ""))
        export = self.index(job, lambda st: "anchore/sbom-action" in st.get("uses", ""))
        check = self.index(job, lambda st: "summarize_runtime_sbom.py\" --sbom-only" in st.get("run", ""))
        upload = self.index(job, lambda st: "upload-artifact" in st.get("uses", ""))
        self.assertLess(build, export)
        self.assertLess(export, check)
        self.assertLess(check, upload)
        self.assertEqual(upload, len(self.steps(job)) - 1)
        self.assertFalse(self.steps(job)[export]["with"]["upload-artifact"])
        self.assertEqual(self.steps(job)[upload]["with"]["name"], "prks-release-sbom")
        self.assertEqual(self.steps(job)[upload]["with"]["if-no-files-found"], "error")
        for step in self.steps(job):
            self.assertNotIn("continue-on-error", step)
            self.assertNotIn("if", step)
            self.assertNotIn("scan-action", step.get("uses", ""))
            self.assertNotIn("grype", json.dumps(step).lower())

    def test_no_advisory_job_or_artifact_feeds_the_release(self) -> None:
        needed: set[str] = set()
        pending = ["release-sbom"]
        while pending:
            needs = self.jobs[pending.pop()].get("needs", [])
            for name in [needs] if isinstance(needs, str) else needs:
                if name not in needed:
                    needed.add(name)
                    pending.append(name)
        self.assertEqual(needed, {"release-image-sbom"})
        self.assertNotIn("runtime-sbom", needed)

    def test_only_the_release_attachment_may_write(self) -> None:
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertEqual(
            self.jobs["release-sbom"]["permissions"],
            {"contents": "write", "id-token": "write", "attestations": "write"},
        )
        for name, job in self.jobs.items():
            if name != "release-sbom":
                self.assertNotIn("permissions", job, name)

    def test_advisory_job_runs_for_every_event_with_master_settings(self) -> None:
        job = self.jobs["runtime-sbom"]
        self.assertNotIn("if", job)
        self.assertNotIn("needs", job)
        self.assertEqual(job["timeout-minutes"], 25)
        self.assertEqual([step["name"] for step in job["steps"]], [
            "Checkout exact commit",
            "Build a disposable local PRKS runtime image",
            "Record exact built image identity",
            "Export SPDX SBOM from built image",
            "Scan the exported SBOM with Grype (advisory vulnerabilities)",
            "Validate and summarize runtime vulnerability signals",
            "Upload Grype advisory report",
        ])
        for step in job["steps"]:
            self.assertNotIn("continue-on-error", step)
        scan = job["steps"][4]["with"]
        self.assertFalse(scan["fail-build"])
        self.assertEqual(job["steps"][6]["if"], "${{ !cancelled() }}")


if __name__ == "__main__":
    unittest.main()
