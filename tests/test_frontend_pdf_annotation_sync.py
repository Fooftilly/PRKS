"""Frontend PDF annotation durable family: registration + Node selftests."""
import pathlib
import re
import subprocess
import unittest

from backend.sync import envelope

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / "frontend" / "js"


class PdfAnnotationSyncFrontendTests(unittest.TestCase):
    def test_runtime_selftests(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_sync_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_capability_selftests(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_capability_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_adoption_stays_offline_after_async_pending_check(self):
        """The actual PDF adoption branch must not POST after an offline flip."""
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" /
                         "run_pdf_annotation_adopt_offline_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_stale_snapshot_retry_is_single_flight(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_stale_snapshot_retry_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_a_catch_up_counts_as_waiting_until_its_gate(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_catch_up_waiting_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_export_sends_no_claim_known_to_be_stale(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_superseded_claim_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_an_export_the_malware_scan_refuses_is_not_sent_again(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_scan_refusal_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_durable_write_does_not_wait_on_materialization_handoff(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_write_handoff_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_a_recorded_edit_is_not_reported_failed_by_its_projection(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_edits_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_open_pdf_takes_an_edit_only_when_it_can_be_saved(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_work_pdf_editing_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_an_export_pass_counts_as_saved_only_with_its_bytes(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_export_pass_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_same_document_under_a_new_key_keeps_the_viewer(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_stored_export_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_an_export_keeps_the_passage_source_of_its_document(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_export_passage_source_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_comment_save_selftests(self):
        """#401: every comment edit records an intent; failures are reported."""
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_comment_save_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_cow_remount_retry_selftests(self):
        """Behavioral: failed staged remount retries despite live shared viewer."""
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_cow_remount_retry_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_the_family_is_registered_everywhere_it_must_be(self):
        families = (
            "CREATE_PDF_ANNOTATION",
            "SET_PDF_ANNOTATION",
            "DELETE_PDF_ANNOTATION",
        )
        store = (FRONTEND / "local-store.js").read_text(encoding="utf-8")
        runtime = (FRONTEND / "sync-runtime.js").read_text(encoding="utf-8")
        diagnostics = (FRONTEND / "sync-diagnostics.js").read_text(encoding="utf-8")
        discard = (FRONTEND / "offline-runtime.js").read_text(encoding="utf-8")
        index = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
        self.assertIn("pdf-annotation-state.js", index)
        for family in families:
            with self.subTest(family=family):
                self.assertIn(family, envelope.supported_operations())
                self.assertIn("'%s'," % family, store)
                self.assertIn("%s: root.prksPdfAnnotationSyncHandler" % family, runtime)
                self.assertIn("%s: workAnd('work-annotations-snapshot')" % family, discard)
        coordinator = runtime[: runtime.index("root.createPrksSyncRuntime = createRuntime;")]
        for leaked in families + ("annotation_id", "pdf-annotation"):
            self.assertNotIn(leaked, coordinator, leaked)

    def test_only_the_state_module_writes_annotation_revisions(self):
        owner = ROOT / "frontend" / "js" / "pdf-annotation-state.js"
        write = re.compile(r"annotationRevisions(?:\.\w+|\[[^\]]+\])?\s*(?:=(?!=)|\+\+|--|[-+*/]=)")
        writers = [
            str(path.relative_to(ROOT))
            for path in (ROOT / "frontend" / "js").rglob("*.js")
            if path != owner and write.search(path.read_text(encoding="utf-8"))
        ]
        self.assertEqual(writers, [])
        self.assertTrue(write.search(owner.read_text(encoding="utf-8")))

    @staticmethod
    def _page_files_with(pattern):
        found = []
        for root in (ROOT / "frontend" / "js", ROOT / "frontend-app" / "src"):
            for path in root.rglob("*"):
                if path.suffix not in (".js", ".ts", ".vue") or ".test." in path.name or "generated" in path.parts:
                    continue
                if pattern.search(path.read_text(encoding="utf-8")):
                    found.append(path.relative_to(ROOT).as_posix())
        return sorted(found)

    def test_only_the_state_module_stores_an_annotation_edit(self):
        """Another caller would leave its edit without the wake that sends it."""
        self.assertEqual(
            self._page_files_with(re.compile(r"\.savePdfAnnotation\b")), ["frontend/js/pdf-annotation-state.js"]
        )

    def test_the_page_does_not_use_the_whole_list_annotation_route(self):
        """A POST there replaces every annotation and skips the queued edits."""
        whole_list = re.compile(r"/annotations['\"`?]")
        for refused in ("`/api/works/${id}/annotations`", "base + '/annotations'", '"/annotations?x=1"'):
            self.assertRegex(refused, whole_list)
        self.assertNotRegex("`/api/works/${id}/annotations/adopt`", whole_list)
        self.assertEqual(self._page_files_with(whole_list), [])

    def test_only_the_state_module_writes_the_confirmed_annotation_set(self):
        """`annotationCache` (confirmed bodies) and `annotationState` (their
        revisions and tombstones) change only through the commands of
        pdf-annotation-state.js: an ACK, a snapshot, a "use server" choice
        or a document bind."""
        owner = ROOT / "frontend" / "js" / "pdf-annotation-state.js"
        write = re.compile(r"\bannotation(?:Cache|State)(?:\.\w+|\[[^\]]+\])?\s*(?:=(?!=)|\+\+|--|[-+*/]=)")
        sources = [ROOT / "frontend" / "js" / "pdf-work-runtime.js", *(ROOT / "frontend" / "js").rglob("*.js")]
        writers = sorted({
            str(path.relative_to(ROOT)) for path in sources
            if path != owner and write.search(path.read_text(encoding="utf-8"))
        })
        self.assertEqual(writers, [])
        self.assertTrue(write.search(owner.read_text(encoding="utf-8")))
        for refused in ("runtime.annotationCache = { items: [] };", "runtime.annotationState.known_absent = {};",
                        "rt.annotationCache[k] = v;"):
            self.assertTrue(write.search(refused), refused)
        self.assertIsNone(write.search("if (runtime.annotationCache === null) return;"))

    def test_only_the_export_coordinator_writes_the_managed_pdf(self):
        """The managed PDF has one writer on the page: pdf-managed-write.js."""
        js = ROOT / "frontend" / "js"
        writes_pdf = re.compile(r"\.saveCopy\(|/api/works/(?:\$\{[^}]*\}|'\s*\+[^+]*\+\s*')/pdf[`'?]")
        for other in ("`/api/works/${id}/pdf`", "'/api/works/' + id + '/pdf'", "`/api/works/${w.id}/pdf?x=1`"):
            self.assertRegex(other, writes_pdf)
        writers = []
        for path in sorted(js.rglob("*.js")):
            if writes_pdf.search(path.read_text(encoding="utf-8")):
                writers.append(path.relative_to(js).as_posix())
        self.assertEqual(writers, ["pdf-managed-write.js"])
        works_pdf = (js / "components" / "works-pdf.js").read_text(encoding="utf-8")
        self.assertEqual(works_pdf.count("createPdfExportCoordinator({"), 1)


if __name__ == "__main__":
    unittest.main()
