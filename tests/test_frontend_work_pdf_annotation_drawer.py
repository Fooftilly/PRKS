"""Viewer-owned annotation drawer stays on the pdf runtime."""
import json
import re
import unittest

from tests.english_messages import with_english
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = (ROOT / "frontend" / "js" / "pdf-work-runtime.js").read_text(encoding="utf-8")
PDF = (ROOT / "frontend" / "js" / "components" / "works-pdf.js").read_text(encoding="utf-8")
CATCH_UP = (ROOT / "frontend" / "js" / "pdf-annotation-catch-up.js").read_text(encoding="utf-8")
ADAPTER = (ROOT / "frontend-app" / "src" / "features" / "work" / "pdf-adapter.ts").read_text(encoding="utf-8")
DRAWER = (ROOT / "frontend-app" / "src" / "features" / "work" / "pdf-annotation-drawer.ts").read_text(encoding="utf-8")
VIEW = (ROOT / "frontend-app" / "src" / "features" / "work" / "WorkPdfAnnotationDrawer.vue").read_text(encoding="utf-8")
UI = (ROOT / "frontend" / "js" / "ui.js").read_text(encoding="utf-8")
INDEX = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
MAIN = (ROOT / "frontend-app" / "src" / "main.ts").read_text(encoding="utf-8")
TOOLBAR = (ROOT / "tools" / "pdf-viewer" / "src" / "toolbar.tsx").read_text(encoding="utf-8")
CONTROLLER = (ROOT / "tools" / "pdf-viewer" / "src" / "controller.ts").read_text(encoding="utf-8")


class WorkPdfAnnotationDrawerTests(unittest.TestCase):
    def test_drawer_session(self):
        script = ROOT / "tests" / "browser" / "run_work_pdf_annotation_drawer_selftest.js"
        result = subprocess.run(
            ["node", str(script)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.fail(result.stdout + "\n" + result.stderr)

    def test_drawer_owner_is_the_runtime(self):
        self.assertIn("runtime.openAnnotationDrawer", RUNTIME)
        self.assertIn("runtime.closeAnnotationDrawer", RUNTIME)
        self.assertIn("runtime.annotationDrawerStill", RUNTIME)
        self.assertNotIn("savePdfAnnotation", RUNTIME)
        self.assertNotIn("createPrksPdfViewer", RUNTIME)
        open_body = RUNTIME[RUNTIME.index("runtime.openAnnotationDrawer"):RUNTIME.index("runtime.closeAnnotationDrawer")]
        close_body = RUNTIME[RUNTIME.index("runtime.closeAnnotationDrawer"):RUNTIME.index("runtime.toggleAnnotationDrawer")]
        for body in (open_body, close_body):
            self.assertNotIn("goToPage", body)
            self.assertNotIn("zoom", body)
            self.assertNotIn("resize", body)
            self.assertNotIn("viewerSetupToken", body)
        self.assertIn("window.prksOpenAnnotationDrawer", PDF)
        self.assertIn("window.deletePdfAnnotationFromList", PDF)
        self.assertIn("window.copyPdfAnnotationWikiLink", PDF)
        self.assertIn("onAnnotationDrawerToggle", PDF)
        toggle_at = PDF.index("onAnnotationDrawerToggle")
        toggle = PDF[toggle_at:PDF.index("onError:", toggle_at)]
        self.assertNotIn("createPrksPdfViewer", toggle)
        self.assertNotIn("goToPage", toggle)
        mount_at = PDF.index("runtime.viewer = viewer;")
        mount = PDF[mount_at:PDF.index("prksAttachPdfSearch", mount_at)]
        self.assertLess(mount.index("runtime.viewerSetupToken"), mount.index("prksSyncAnnotationDrawer"))
        delete = PDF[PDF.index("window.deletePdfAnnotationFromList"):PDF.index("function prksAnnotationPopupGenerationCurrent")]
        self.assertLess(delete.index("captureAnnotationPopupTicket"), delete.index("prksConfirmDeletePdfAnnotation"))
        self.assertLess(delete.index("prksConfirmDeletePdfAnnotation"), delete.index("await prksWaitOutAnnotationMaterialization"))
        self.assertIn("const viewer = ticket.viewer", delete)
        self.assertIn("pdf.viewer === viewer", delete)
        self.assertNotIn("fetch(", delete)
        confirm = UI[UI.index("function prksConfirmDeletePdfAnnotation("):]
        self.assertIn("This annotation and any comment on it will be permanently deleted.", with_english(confirm[:600]))
        copy = PDF[PDF.index("window.copyPdfAnnotationWikiLink"):PDF.index("window.deletePdfAnnotationFromList")]
        self.assertNotIn("prksFlashButtonLabel", copy)
        self.assertIn("export function readWorkPdfAnnotationDrawer", ADAPTER)
        self.assertIn("export function intentDeleteWorkPdfAnnotation", ADAPTER)
        self.assertIn("annotationDrawerStill", ADAPTER)
        self.assertNotIn(".savePdfAnnotation(", ADAPTER)
        self.assertNotIn("createPrksPdfViewer", ADAPTER)
        self.assertNotIn("fetch(", DRAWER)
        self.assertNotIn("savePdfAnnotation", DRAWER)
        self.assertIn("data-prks-role=\"pdf-annotation-drawer\"", VIEW)
        self.assertNotIn("prksFlashButtonLabel", VIEW)
        self.assertNotIn("prksSetButtonBusy", VIEW)
        self.assertIn(':busy="deleting.has(item.id)"', VIEW)
        self.assertIn("data-prks-list-published", VIEW)
        self.assertNotIn('data-target="annotations"', INDEX)
        self.assertNotIn("renderWorkAnnotationsTab", UI)
        self.assertIn("registerWorkPdfAnnotationDrawerBridge", MAIN)
        self.assertIn('aria-label="Annotations"', TOOLBAR)
        self.assertIn("setAnnotationDrawerOpen", CONTROLLER)
        layout = PDF[PDF.index("function prksLayoutAnnotationDrawer"):PDF.index("function prksWatchAnnotationDrawerPane")]
        self.assertIn("pdf.resize()", layout)
        self.assertIn("prksPdfAnnotationDrawerZoomAction", layout)
        self.assertNotIn("createPrksPdfViewer", layout)
        self.assertNotIn("fitWidth", layout)
        self.assertNotIn("fitPage", layout)
        self.assertNotIn("goToPage", layout)
        self.assertNotIn("viewerSetupToken =", layout)
        self.assertIn("function prksPdfAnnotationDrawerZoomAction", RUNTIME)
        self.assertIn("runtime.setAnnotationDrawerPinned", RUNTIME)
        self.assertIn("runtime.setAnnotationDrawerWidth", RUNTIME)
        self.assertNotIn("savePdfAnnotation", RUNTIME)
        pin_body = RUNTIME[RUNTIME.index("runtime.setAnnotationDrawerPinned"):RUNTIME.index("runtime.setAnnotationDrawerWidth")]
        width_body = RUNTIME[RUNTIME.index("runtime.setAnnotationDrawerWidth"):RUNTIME.index("runtime.annotationDrawerLayoutEffect")]
        for body in (pin_body, width_body):
            self.assertNotIn("createPrksPdfViewer", body)
            self.assertNotIn("fitWidth", body)
            self.assertNotIn("goToPage", body)
            self.assertNotIn("viewerSetupToken", body)
        self.assertIn("intentSetWorkPdfAnnotationDrawerPinned", ADAPTER)
        self.assertIn("intentResizeWorkPdfAnnotationDrawer", ADAPTER)
        self.assertIn("setAnnotationDrawerPinned", ADAPTER)
        self.assertNotIn(".savePdfAnnotation(", ADAPTER)
        self.assertIn("options.preview", ADAPTER)
        self.assertIn("options.cancel", ADAPTER)
        self.assertIn("prksPreviewAnnotationDrawerWidth", PDF)
        preview = PDF[PDF.index("function prksPreviewAnnotationDrawerWidth"):PDF.index("function prksRestoreAnnotationDrawerWidth")]
        self.assertNotIn("prksSyncAnnotationDrawer", preview)
        self.assertNotIn("prksLayoutAnnotationDrawer", preview)
        self.assertNotIn("setAnnotationDrawerWidth", preview)
        split = (ROOT / "frontend" / "js" / "workspace-split.js").read_text(encoding="utf-8")
        self.assertIn("function prksBindDrawerWidthSeparator", split)
        self.assertIn("refresh: function refreshDrawerWidthSeparator", split)
        self.assertIn("prksBindDrawerWidthSeparator", VIEW)
        self.assertIn("refreshDrawerWidth", VIEW)
        self.assertNotIn("setPointerCapture", VIEW)
        self.assertNotIn('role="separator"', VIEW)
        self.assertNotIn("aria-valuenow", VIEW)
        self.assertIn("intentResizeWorkPdfAnnotationDrawer(owner, width, captured, options)", DRAWER)
        self.assertIn("intentSetWorkPdfAnnotationDrawerPinned(owner, pinned, captured)", DRAWER)
        self.assertNotIn("intentResizeWorkPdfAnnotationDrawer(owner, width, ticket()", DRAWER)

    def test_popup_host_stays_usable_when_drawer_fills_the_pane(self):
        css = (ROOT / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
        popup = (
            ROOT / "frontend-app" / "src" / "features" / "work" / "WorkPdfAnnotationPopup.vue"
        ).read_text(encoding="utf-8")
        pane = re.search(
            r"(?m)^\.document-view--work \.work-pdf-pane \{$(.*?)^\}",
            css,
            re.S | re.M,
        )
        assert pane is not None
        self.assertIn("container-type: inline-size;", pane.group(1))
        self.assertIn("container-name: prks-pdf-pane;", pane.group(1))
        drawer = re.search(
            r"(?m)^\.pdf-annotation-drawer \{$(.*?)^\}",
            css,
            re.S | re.M,
        )
        assert drawer is not None
        self.assertIn("width: min(var(--pdf-annotation-drawer-width, 22rem), 100%);", drawer.group(1))
        drawer_host = css[
            css.index('.document-view--work [data-prks-role="pdf-annotation-drawer-host"]') :
            css.index(".pdf-annotation-drawer {")
        ]
        self.assertIn("z-index: var(--z-overlay);", drawer_host)
        host_at = css.index('.document-view--work [data-prks-role="pdf-annotation-popup-host"]')
        popup_at = css.index(".pdf-annotation-popup {", host_at)
        host = css[host_at:popup_at]
        query = "@container prks-pdf-pane (min-width: 160px)"
        base, marker, gated = host.partition(query)
        self.assertTrue(marker)
        self.assertIn("inset: 0;", base)
        self.assertIn("overflow: visible;", base)
        self.assertNotIn("right:", base)
        self.assertNotIn("overflow: hidden", base)
        self.assertNotIn("min-width: calc(22rem + 160px)", host)
        self.assertNotIn("right: min(22rem, 100%)", host)
        self.assertIn(
            '.work-pdf-pane:has([data-prks-role="pdf-annotation-drawer"]) [data-prks-role="pdf-annotation-popup-host"]',
            gated,
        )
        self.assertIn(
            "right: min(var(--pdf-annotation-drawer-width, 22rem), calc(100% - 160px));",
            gated,
        )
        self.assertIn("overflow: hidden;", gated)
        self.assertIn("if (width < 160) return pane", popup)

    def test_open_details_panel_keeps_secondary_annotations_clear(self):
        css = (ROOT / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
        rule = css[
            css.index('body.prks-right-panel-open #app-container.app-container--tiled [data-prks-secondary-root="1"]') :
            css.index("/* Discoverable Close")
        ]
        self.assertIn('[data-prks-secondary-root="1"]', rule)
        self.assertNotIn(":nth-child(", rule)
        self.assertIn('.prks-pdf-toolbar__group:has(> button[aria-label="Annotations"])', rule)
        self.assertIn("order: -1;", rule)
        self.assertNotIn("width:", rule)
        self.assertNotIn(".work-pdf-pane", rule)
        pinned = css[
            css.index('.document-view--work .work-pdf-pane[data-prks-annotation-drawer="pinned"]') :
            css.index(".pdf-annotation-drawer__header")
        ]
        self.assertIn("flex-direction: row;", pinned)
        self.assertIn('[data-prks-role="pdf-viewer"]', pinned)
        self.assertIn("flex: 1 1 auto;", pinned)
        self.assertIn("max-width: none;", pinned)
        self.assertIn('data-prks-annotation-drawer="sheet"', css)
        self.assertIn("width: 100%;", css[css.index('data-prks-annotation-drawer="sheet"') : css.index(".pdf-annotation-drawer__header")])

    def test_valid_snapshots_publish_an_empty_list(self):
        apply = CATCH_UP[
            CATCH_UP.index("function applyAnnotationSnapshotToRuntime")
            : CATCH_UP.index("async function readInitialBase")
        ]
        self.assertNotIn("items.length > 0", apply)
        self.assertIn("paintList(effectiveAnnotations(), docId || 'DB');", apply)
        effective = CATCH_UP[
            CATCH_UP.index("function effectiveAnnotations()")
            : CATCH_UP.index("async function publishSnapshot")
        ]
        self.assertIn("window.prksEffectiveWorkAnnotations(ackItems, String(workId))", effective)
        decide = PDF[
            PDF.index("window.prksAdoptServerPdfAnnotation(runtime, ack);")
            : PDF.index("void catchUp.catchUp();", PDF.index("window.prksAdoptServerPdfAnnotation(runtime, ack);"))
        ]
        resolved = decide.index("await window.prksSync.resolveConflict")
        refreshed = decide.index("await window.prksRefreshPendingPdfAnnotations();")
        projected = decide.index("await catchUp.restoreEffective()")
        self.assertLess(resolved, refreshed)
        self.assertLess(refreshed, projected)
        self.assertIn("catchUp.effectiveAnnotations()", decide[projected:])

    def test_a_bodyless_conflict_reads_the_set_again_with_input_locked(self):
        start = PDF.index("reread = true;")
        decide = PDF[start : PDF.index("void catchUp.catchUp();", start)]
        resolved = decide.index("await window.prksSync.resolveConflict(op, choice);")
        reread = decide.index("if (reread) await catchUp.catchUpFromStaleBase();", resolved)
        self.assertLess(resolved, reread)
        stale = CATCH_UP[
            CATCH_UP.index("function catchUpFromStaleBase()")
            : CATCH_UP.index("function pdfAnnotationAckForWork")
        ]
        obliged = stale.index("runtime._annotationCatchUpBlocksMutation = true;")
        self.assertLess(obliged, stale.index("return maybeCatchUpMaterialization();"))
        catch_up = CATCH_UP[
            CATCH_UP.index("async function maybeCatchUpMaterialization")
            : CATCH_UP.index("function scheduleStaleSnapshotCatchUp")
        ]
        locked = catch_up.index("catchUpLock.setMutationEnabled(false);")
        read = catch_up.index("await prksRequestAnnotationSnapshot(workId, runtime);")
        adopted = catch_up.index("applyAnnotationSnapshotToRuntime(snapBody, 'DB', snapFence)")
        blocked = catch_up.index("runtime._annotationCatchUpBlocksMutation = true;", adopted)
        shown = catch_up.index("await restoreEffectiveViewerAnnotations({ paintList: true, required: true });")
        unblocked = catch_up.index("runtime._annotationCatchUpBlocksMutation = false;", shown)
        self.assertLess(locked, read)
        self.assertLess(read, adopted)
        self.assertLess(adopted, blocked)
        self.assertLess(blocked, shown)
        self.assertLess(shown, unblocked)
        self.assertNotIn("replaceAnnotationBaseFromServer", PDF + CATCH_UP)
        # A read that fails or is refused keeps the obligation and tries again.
        kept = catch_up.index("} else if (runtime._annotationCatchUpBlocksMutation && stillLive()) {")
        self.assertIn("scheduleCatchUpProjectionRetry();", catch_up[kept:])
        self.assertLess(kept, catch_up.index("// Snapshot never accepted (fetch/apply failed): restore capability."))

    def test_popup_session_republishes_the_drawer(self):
        sync = PDF[
            PDF.index("function prksSyncAnnotationPopup")
            : PDF.index("function prksAnnotationDrawerMetadataLabels")
        ]
        self.assertIn("prksVueSyncWorkPdfAnnotationPopup", sync)
        self.assertIn("prksSyncAnnotationDrawer(ctx);", sync)
        script = r"""
const vm = require('vm');
const source = %s;
const calls = [];
const context = {
  window: { prksVueSyncWorkPdfAnnotationPopup(ctx) { calls.push(['popup', ctx]); } },
  prksSyncAnnotationDrawer(ctx) { calls.push(['drawer', ctx]); },
  calls,
};
vm.createContext(context);
vm.runInContext(source + '; this.sync = prksSyncAnnotationPopup;', context);
const owner = { tabId: 'side' };
context.sync(owner);
if (calls.length !== 2 || calls[0][0] !== 'popup' || calls[1][0] !== 'drawer' || calls[1][1] !== owner) {
  throw new Error('popup sync did not republish the drawer: ' + JSON.stringify(calls));
}
console.log('popup-republish-ok');
""" % json.dumps(sync)
        result = subprocess.run(
            ["node", "-e", script],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.fail(result.stdout + "\n" + result.stderr)
        self.assertIn("popup-republish-ok", result.stdout)

    def test_confirm_delete_focus_stays_on_the_drawer_owner(self):
        focus = (ROOT / "frontend-app" / "src" / "modal" / "focus.ts").read_text(encoding="utf-8")
        self.assertNotIn(
            'document.querySelector(\'[data-prks-role="pdf-annotation-drawer"] .annotation-row__delete\')',
            focus,
        )
        self.assertIn("replacementAnnotationDelete(opener, ownerTabId)", focus)
        host = (ROOT / "frontend-app" / "src" / "modal" / "ModalHost.vue").read_text(encoding="utf-8")
        self.assertIn("rememberConfirmOpener()", host)
        dialog = UI[UI.index("function prksConfirmDialog"):UI.index("function prksAlertDialog")]
        self.assertIn("host.confirm(options || {})", dialog)


if __name__ == "__main__":
    unittest.main()
