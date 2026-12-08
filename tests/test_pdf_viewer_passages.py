"""PDF reader: "Save as Passage" on a text selection (#50)."""
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "tools" / "pdf-viewer" / "src"
BUNDLE = ROOT / "frontend" / "vendor" / "prks-pdf-viewer" / "prks-pdf-viewer.js"
SELFTEST = ROOT / "tests" / "browser" / "run_pdf_passage_selection_selftest.js"
WORKS_PDF = ROOT / "frontend" / "js" / "components" / "works-pdf.js"


class PdfViewerPassageTests(unittest.TestCase):
    def test_selection_rules_in_node(self):
        node = shutil.which("node")
        assert node is not None, "Node is required for the Passage selection tests"
        result = subprocess.run([node, str(SELFTEST)], cwd=ROOT, capture_output=True, text=True, timeout=60, check=False)
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertIn(" passed, 0 failed", result.stdout)

    def test_rules_load_without_react(self):
        # The Node selftest imports this file alone, with no node_modules.
        self.assertNotIn("import ", (SRC / "passage-selection.ts").read_text(encoding="utf-8"))

    def test_the_control_exists_only_when_the_host_saves_passages(self):
        menu = (SRC / "selection-menu.tsx").read_text(encoding="utf-8")
        self.assertIn("{onPassageCaptureRequest && passageCaptureLabel ? (", menu)
        # The host gives the words from the message catalog.
        for request, label in (
            ("onPassageCaptureRequest", "passageCaptureLabel"),
            ("onPassageProjectRequest", "passageProjectLabel"),
        ):
            self.assertIn("{%s && %s ? (" % (request, label), menu)
            self.assertIn("title={%s}\n                    aria-label={%s}" % (label, label), menu)
            self.assertIn("onActivate={() => capture(%s)}" % request, menu)
        self.assertNotIn("Save as Passage", menu)
        self.assertNotIn("Add to Project", menu)
        # The viewer hands over the selection; it never writes a Passage.
        for name in ("selection-menu.tsx", "viewer.tsx", "controller.ts"):
            self.assertNotIn("/api/passages", (SRC / name).read_text(encoding="utf-8"), name)
        self.assertIn("passageCaptureLabel", BUNDLE.read_text(encoding="utf-8"))

    def test_reader_saves_through_the_durable_writer_for_the_document_it_shows(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        mount = source[source.index("async function prksMountPdfViewer("):]
        mount = mount[: mount.index("\n}\n")]
        self.assertIn("onPassageCaptureRequest: prksPdfPassageCaptureRequest(ctx, work, runtime, generation)", mount)
        self.assertIn("prksReadPdfPassageSource(work.file_path, runtime);", mount)
        remount = source[source.index("async function remountPdfViewerAfterCowRetarget("):]
        remount = remount[: remount.index("prksAttachPdfSearch(ctx, runtime, newViewer")]
        self.assertIn("onPassageCaptureRequest: prksPdfPassageCaptureRequest(ctx, work, runtime, ctx.generation)", remount)
        self.assertIn("prksReadPdfPassageSource(newPath, runtime);", remount)
        for part in (mount, remount):
            self.assertIn("passageCaptureLabel: prksI18n.t('passages.capture.action'),", part)
        capture = source[source.index("function prksPdfPassageCaptureRequest("):]
        capture = capture[: capture.index("\n}\n")]
        self.assertIn("runtime.mode !== 'work'", capture)
        self.assertIn("prksSavePdfPassage(work.id, runtime, selection);", capture)
        save = source[source.index("function prksSavePdfPassage("):]
        save = save[: save.index("\n}\n")]
        self.assertIn("window.prksCreatePassageDurably(capture)", save)
        self.assertNotIn("prksRequest(", save)

    def test_an_annotation_is_quoted_through_the_same_writer_and_named(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        quote = source[source.index("window.savePdfAnnotationAsPassage = async function"):]
        quote = quote[: quote.index("\n};\n")]
        self.assertIn("pdf.mode !== 'work'", quote)
        self.assertIn("pdf.viewer !== viewer", quote)
        self.assertIn("prksAnnotationPopupGenerationCurrent(owner, ticket)", quote)
        self.assertIn("}, ticket.annId);", quote)
        self.assertNotIn("prksRequest(", quote)

    def test_an_annotation_is_quoted_only_after_its_own_write_is_stored(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        quote = source[source.index("window.savePdfAnnotationAsPassage = async function"):]
        quote = quote[: quote.index("\n};\n")]
        stored = quote.index("await pdf._annotationDurableWriteChain")
        self.assertLess(stored, quote.index("pdf.viewer !== viewer"))
        self.assertLess(stored, quote.index("prksSavePdfPassage("))

    def test_a_capture_takes_the_correction_the_reader_holds_for_its_file_once(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        save = source[source.index("function prksSavePdfPassage("):]
        save = save[: save.index("\n}\n")]
        self.assertIn("target.assetId === capture.asset_id", save)
        self.assertIn("capture.corrects_passage_id = target.passageId", save)
        self.assertLess(save.index("runtime.passageCorrection = null"), save.index("prksCreatePassageDurably(capture)"))
        self.assertNotIn("runtime.passageCorrection = target", save)
        setter = source[source.index("window.prksSetPdfPassageCorrection = function"):]
        setter = setter[: setter.index("\n};\n")]
        self.assertIn("prksPdfRuntimeShowing(tabId, generation, workId, assetId || '')", setter)
        shows = source[source.index("function prksPdfRuntimeShowing("):]
        shows = shows[: shows.index("\n}\n")]
        self.assertIn("ctx.isCurrent(generation)", shows)
        self.assertIn("prksPdfAssetId(runtime.viewerFilePath) !== String(assetId)", shows)

    def test_a_region_is_saved_as_typed_text_only_for_the_reader_that_was_asked(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        region = source[source.index("window.prksBeginPdfPassageRegion = async function"):]
        region = region[: region.index("\n};\n")]
        self.assertIn("prksPdfRuntimeShowing(tabId, generation, workId, assetId || '')", region)
        picked = region.index("await viewer.pickPassageRegion()")
        typed = region.index("await prksPromptTextDialog(")
        saved = region.index("prksSavePdfPassage(")
        self.assertLess(picked, typed)
        self.assertLess(typed, saved)
        self.assertEqual(region.count("prksPdfRuntimeShowing(tabId, generation, workId, assetId || '') !== runtime"), 2)
        self.assertIn("'transcription'", region)
        self.assertNotIn("prksRequest(", region)


if __name__ == "__main__":
    unittest.main()
