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


def _annotation_quote(source):
    quote = source[source.index("window.savePdfAnnotationAsPassage = async function"):]
    body = quote.index("async function prksQuotePdfAnnotation(")
    return quote[: quote.index("\n}\n", body)]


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
        self.assertIn("onActivate={capture}", menu)
        self.assertIn("const captureLabel = (capturing && passageCaptureBusyLabel) || passageCaptureLabel;", menu)
        self.assertIn("{onPassageProjectRequest && passageProjectLabel ? (", menu)
        self.assertIn("title={passageProjectLabel}\n                    aria-label={passageProjectLabel}", menu)
        self.assertIn("onActivate={addToProject}", menu)
        self.assertNotIn("Save as Passage", menu)
        self.assertNotIn("Add to Project", menu)
        # The viewer hands over the selection; it never writes a Passage.
        for name in ("selection-menu.tsx", "viewer.tsx", "controller.ts"):
            self.assertNotIn("/api/passages", (SRC / name).read_text(encoding="utf-8"), name)
        self.assertIn("passageCaptureLabel", BUNDLE.read_text(encoding="utf-8"))

    def test_the_control_is_busy_while_the_text_is_read(self):
        menu = (SRC / "selection-menu.tsx").read_text(encoding="utf-8")
        self.assertIn("useRef(oneCaptureAtATime(setCapturing))", menu)
        self.assertIn("busy={capturing}", menu)
        button = (SRC / "floating-menu.tsx").read_text(encoding="utf-8")
        self.assertIn("disabled={busy}", button)
        self.assertIn("aria-busy={busy || undefined}", button)
        self.assertIn("passageCaptureBusyLabel", BUNDLE.read_text(encoding="utf-8"))

    def test_the_selection_stays_until_the_host_saved_that_capture(self):
        menu = (SRC / "selection-menu.tsx").read_text(encoding="utf-8")
        self.assertIn("captureSelection(captureOnce, at.scope, at.formatted, start);", menu)
        self.assertNotIn("scope.clear();", menu.split("const handOver", 1)[1])
        gate = (SRC / "passage-selection.ts").read_text(encoding="utf-8")
        self.assertIn("if (saved && sameSelection(scope.getFormattedSelection() || [], formatted)) scope.clear();", gate)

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
            self.assertIn("passageCaptureBusyLabel: prksI18n.t('passages.capture.busy'),", part)
        capture = source[source.index("function prksPdfPassageCaptureRequest("):]
        capture = capture[: capture.index("\n}\n")]
        self.assertIn("runtime.mode !== 'work'", capture)
        self.assertIn("return prksSavePdfPassage(work.id, runtime, selection, undefined, function () {", capture)
        self.assertNotIn("return;", capture)
        save = source[source.index("function prksSavePdfPassage("):]
        save = save[: save.index("\n}\n")]
        self.assertIn(": window.prksCreatePassageDurably(capture);", save)
        self.assertIn("return write.then(function (saved) { return !save || saved === true; }, function (err) {", save)
        self.assertNotIn("prksRequest(", save)

    def test_an_annotation_is_quoted_through_the_same_writer_and_named(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        quote = _annotation_quote(source)
        self.assertIn("pdf.mode !== 'work'", quote)
        self.assertIn("pdf.viewer !== viewer", quote)
        self.assertIn("prksAnnotationPopupGenerationCurrent(owner, ticket)", quote)
        self.assertIn("}, ticket.annId,", quote)
        self.assertNotIn("prksRequest(", quote)

    def test_an_annotation_is_quoted_only_after_its_own_write_is_stored(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        quote = _annotation_quote(source)
        stored = quote.index("await pdf._annotationDurableWriteChain")
        self.assertLess(stored, quote.index("pdf.viewer !== viewer"))
        self.assertLess(stored, quote.index("prksSavePdfPassage("))

    def test_a_capture_takes_the_correction_the_reader_holds_for_its_file_once(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        save = source[source.index("function prksSavePdfPassage("):]
        save = save[: save.index("\n}\n")]
        self.assertIn("correction.assetId === capture.asset_id", save)
        self.assertIn("runtime.passageCorrection === correction", save)
        self.assertIn("capture.corrects_passage_id = target.passageId", save)
        self.assertLess(
            save.index("turn = prksHoldPdfPassageCorrection(runtime, null)"),
            save.index("prksCreatePassageDurably(capture)"),
        )
        keep = source[source.index("function prksKeepRefusedPdfPassageCorrection("):]
        self.assertIn("runtime._passageCorrectionTurn === turn", keep[: keep.index("\n}\n")])
        request = source[source.index("function prksPdfPassageCaptureRequest("):]
        request = request[: request.index("\n}\n")]
        self.assertLess(request.index("const correction = runtime ? runtime.passageCorrection : null;"),
                        request.index("return function (selection) {"))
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
        self.assertIn("prksPdfPaneShown(ctx, generation)", region)
        self.assertLess(region.index("if (!shown()) return 'unavailable';"), typed)
        self.assertLess(typed, region.rindex("if (!shown()) return 'unavailable';"))
        self.assertIn("'transcription'", region)
        self.assertNotIn("prksRequest(", region)


    def test_every_page_of_a_region_pick_shares_one_drag(self):
        picker = (SRC / "passage-region.tsx").read_text(encoding="utf-8")
        self.assertEqual(picker.count("regionDrag()"), 1)
        hook = picker[picker.index("export function useControllerPassageRegion"):picker.index("export function PassageRegionPicker")]
        self.assertIn("useRef(regionDrag())", hook)
        for call in ("drag.down(", "drag.move(", "drag.up(", "drag.cancel("):
            self.assertIn(call, picker)
            self.assertIn(", pageIndex)", picker[picker.index(call):picker.index("\n", picker.index(call))])

    def test_a_page_that_leaves_ends_only_its_own_drag(self):
        picker = (SRC / "passage-region.tsx").read_text(encoding="utf-8")
        page = picker[picker.index("export function PassageRegionPicker"):]
        self.assertIn("return () => {\n            drag.release(pageIndex);", page)
        self.assertIn("onLostPointerCapture", page)
        self.assertLess(page.index("drag.release(pageIndex)"), page.index("if (!pick) return null;"))

    def test_the_runtime_names_a_highlight_whose_create_failed(self):
        source = WORKS_PDF.read_text(encoding="utf-8")
        hook = source[source.index("runtime.annotationUnsaved = function (annId) {"):]
        hook = hook[: hook.index("};")]
        self.assertIn("localSaveFailures.get(", hook)
        self.assertIn("failure.created", hook)

    def test_a_saved_export_reads_the_document_again(self):
        # The export changes the bytes and can move them to a new key: the held
        # and cached document must follow, or a capture names the old one.
        source = WORKS_PDF.read_text(encoding="utf-8")
        export = source[source.index("async function exportAndPersistPdfCopy("):]
        export = export[: export.index("async function restoreEffectiveViewerAnnotations(")]
        done = export[export.index("if (cowRemountFailed) {"):]
        self.assertIn("prksReadPdfPassageSource(runtime.filePath, runtime, true);", done)
        self.assertEqual(export.count("prksReadPdfPassageSource("), 1, "one read decides after the export")


if __name__ == "__main__":
    unittest.main()
