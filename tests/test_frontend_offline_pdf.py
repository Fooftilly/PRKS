"""Structural regressions for offline-mode behavior in the Work PDF viewer
integration (works-pdf.js): the viewer's live mutation capability must follow
connectivity (PrksPdfViewerHandle.setMutationEnabled) without ever
destroying/recreating the viewer or document, annotation-sync persistence
must pause/resume rather than get torn down, and every annotation mutation
entry point must be guarded the same way as other canonical Work
mutations."""
import os
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_WORKS_PDF = os.path.join(_FRONTEND, "js", "components", "works-pdf.js")
_PDF_RUNTIME = os.path.join(_FRONTEND, "js", "pdf-work-runtime.js")
_MANAGED_WRITE = os.path.join(_FRONTEND, "js", "pdf-managed-write.js")
_EDITS = os.path.join(_FRONTEND, "js", "pdf-annotation-edits.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendOfflinePdfViewerTests(unittest.TestCase):
    def test_file_exists(self):
        self.assertTrue(os.path.isfile(_WORKS_PDF))

    def test_viewer_mode_follows_capability_not_connectivity_alone(self):
        src = _read(_WORKS_PDF)
        # Modes are still only 'work' / 'preview', but Slice E decides via
        # resolved annotationMutationAllowed on the runtime — not solely
        # prksOfflineRuntimeState().
        self.assertNotIn("mode: 'work',", src)
        self.assertNotIn('mode: "work",', src)
        self.assertIn("function prksPdfDesiredMode(runtime)", src)
        self.assertIn("annotationMutationAllowed === true", src)
        self.assertIn("prksResolvePdfAnnotationMutationCapability", src)
        self.assertIn("prksApplyPdfAnnotationCapability", src)
        body = src.split("function prksPdfDesiredMode")[1].split("async function prksApplyPdfAnnotationCapability")[0]
        allowed_at = body.index("annotationMutationAllowed === true")
        fallback_at = body.index("prksOfflineRuntimeState()")
        self.assertLess(allowed_at, fallback_at)

    def test_initial_mount_uses_desired_mode(self):
        src = _read(_WORKS_PDF)
        init_start = src.index("export function initPdfViewerForWork")
        init_end = len(src)
        for marker in (
            "\nexport function ",
            "\nexport async function ",
            "\nfunction ",
            "\nasync function ",
        ):
            at = src.find(marker, init_start + 1)
            if at != -1 and at < init_end:
                init_end = at
        init_body = src[init_start:init_end]
        # Always start EmbedPDF in preview; capability + durable bridge enable
        # mutations only after hydrate (never mutation-capable during startup).
        self.assertIn(
            "prksMountPdfViewer(ctx, work, runtime, targetNode, lastPage.initialPage, 'preview')",
            init_body,
        )
        self.assertNotIn("init_start + 3000", init_body)
        self.assertIn("annotationDurableBridgeReady = false", src)

    def test_annotation_persistence_only_installed_in_work_mode(self):
        src = _read(_WORKS_PDF)
        mount_start = src.index("async function prksMountPdfViewer")
        mount_end = src.index("export function initPdfViewerForWork")
        mount_body = src[mount_start:mount_end]
        # Durable startup may install hydrate/bridge while still preview
        # (online_awaiting_base / *_awaiting_bridge); legacy stays work-only.
        self.assertIn("needsPersistenceSetup", mount_body)
        self.assertIn("online_awaiting_base", mount_body)
        self.assertIn(
            "prksEnsureAnnotationPersistence(ctx, runtime, work.id, viewer, setupToken)", mount_body
        )

    def test_mount_reconciles_stale_desired_mode_before_publishing(self):
        """A viewer that began mounting for a stale `mode` (connectivity
        changed while createPrksPdfViewer() awaited) must be reconciled to
        the *current* desired mode via the live mutation lock -- never left
        stuck on the mode it started with, and never discarded/recreated."""
        src = _read(_WORKS_PDF)
        mount_start = src.index("async function prksMountPdfViewer")
        mount_end = src.index("export function initPdfViewerForWork")
        mount_body = src[mount_start:mount_end]
        self.assertIn("const desired = prksPdfDesiredMode(runtime);", mount_body)
        self.assertIn("if (desired !== mode", mount_body)
        self.assertIn("viewer.setMutationEnabled(desired === 'work');", mount_body)
        # The reconciliation happens before runtime.mode is set to the
        # publish-time value, i.e. before this viewer is treated as settled.
        reconcile_at = mount_body.index("viewer.setMutationEnabled(desired === 'work');")
        publish_at = mount_body.index("runtime.mode = desired;")
        self.assertLess(reconcile_at, publish_at)
        # Never destroy/recreate the just-created viewer merely because its
        # starting mode was stale.
        after_await = mount_body[mount_body.index("const viewer = await createPrksPdfViewer") :]
        stale_reconcile_region = after_await[after_await.index("const desired = prksPdfDesiredMode(runtime);") :]
        self.assertNotIn("viewer.destroy()", stale_reconcile_region[:400])

    def test_connectivity_reconcile_never_destroys_the_viewer(self):
        src = _read(_WORKS_PDF)
        reconcile_start = src.index("function prksReconcilePdfMutationMode")
        reconcile_end = src.index(
            "if (typeof prksOfflineRuntimeSubscribe === 'function') {",
            reconcile_start,
        )
        reconcile_body = src[reconcile_start:reconcile_end]
        self.assertIn("runtime.viewer.setMutationEnabled(desired === 'work');", reconcile_body)
        self.assertNotIn(".destroy()", reconcile_body)
        self.assertNotIn("createPrksPdfViewer", reconcile_body)
        self.assertNotIn("prksMountPdfViewer", reconcile_body)

    def test_connectivity_reconcile_pauses_and_resumes_persistence(self):
        src = _read(_WORKS_PDF)
        reconcile_start = src.index("function prksReconcilePdfMutationMode")
        reconcile_end = src.index(
            "if (typeof prksOfflineRuntimeSubscribe === 'function') {",
            reconcile_start,
        )
        reconcile_body = src[reconcile_start:reconcile_end]
        self.assertIn("runtime.annotationPersistence.resume()", reconcile_body)
        self.assertIn("runtime.annotationPersistence.pause()", reconcile_body)
        self.assertIn("prksEnsureAnnotationPersistence(", reconcile_body)

    def test_subscriber_reconciles_every_live_pdf_runtime(self):
        src = _read(_WORKS_PDF)
        # Shell-level subscriber is the last prksOfflineRuntimeSubscribe block.
        sub_start = src.rindex("if (typeof prksOfflineRuntimeSubscribe === 'function') {")
        sub_body = src[sub_start:]
        self.assertIn("prksForEachLiveTabContext(function (ctx) {", sub_body)
        self.assertIn("prksApplyPdfAnnotationCapability(ctx, runtime", sub_body)
        self.assertIn("annotationDurableBridgeReady", sub_body)

    def test_ensure_annotation_persistence_installs_at_most_once(self):
        src = _read(_WORKS_PDF)
        start = src.index("function prksEnsureAnnotationPersistence")
        end = src.index("async function prksMountPdfViewer")
        body = src[start:end]
        self.assertIn("runtime.annotationPersistence || runtime._persistenceSetupStarted", body)
        self.assertIn("runtime._persistenceSetupStarted = true;", body)

    def test_annotation_persistence_stilllive_pinned_to_viewer_identity(self):
        src = _read(_WORKS_PDF)
        setup_start = src.index("async function setupAnnotationPersistence")
        still_live_at = src.index("function stillLive()", setup_start)
        snippet = src[still_live_at : still_live_at + 300]
        self.assertIn(
            "prksPdfPersistenceStillLive(ctx, generation, runtime, viewer, setupToken)", snippet
        )

    def test_viewer_setup_token_bumped_on_every_publish(self):
        src = _read(_WORKS_PDF)
        mount_start = src.index("async function prksMountPdfViewer")
        mount_end = src.index("export function initPdfViewerForWork")
        mount_body = src[mount_start:mount_end]
        self.assertIn("runtime.viewerSetupToken = (runtime.viewerSetupToken || 0) + 1;", mount_body)

    def test_persistence_worker_stilllive_helper_supports_viewer_identity(self):
        src = _read(_PDF_RUNTIME)
        self.assertIn(
            "function prksPdfPersistenceStillLive(ctx, generation, runtime, viewer, setupToken)", src
        )
        self.assertIn("if (viewer !== undefined && runtime.viewer !== viewer) return false;", src)
        self.assertIn(
            "if (setupToken !== undefined && runtime.viewerSetupToken !== setupToken) return false;", src
        )

    def test_persistence_worker_has_pause_and_resume(self):
        src = _read(_PDF_RUNTIME)
        self.assertIn("worker.pause = function ()", src)
        self.assertIn("worker.resume = function ()", src)
        pause_start = src.index("worker.pause = function ()")
        pause_body = src[pause_start : pause_start + 500]
        self.assertIn("unschedule(worker.retryTimer)", pause_body)
        resume_start = src.index("worker.resume = function ()")
        resume_body = src[resume_start : resume_start + 400]
        self.assertIn("opts.hasPendingChanges", resume_body)

    def test_drain_queue_does_not_spin_while_paused(self):
        src = _read(_MANAGED_WRITE)
        drain_start = src.index("async function drainFlushQueue")
        drain_end = src.index("function requestFlush(")
        drain_body = src[drain_start:drain_end]
        self.assertIn("worker && worker.paused", drain_body)

    def test_empty_durable_pass_does_not_claim_pdf_updated(self):
        """#401: "Saved · PDF updated <time>" only after bytes were persisted."""
        src = _read(_MANAGED_WRITE)
        drain = src[src.index("async function drainFlushQueue"):src.index("function requestFlush(")]
        self.assertIn("const persisted = await runWorkAnnotationAndPdfPersistencePass();", drain)
        guard = drain.index("if (persisted === true) {")
        self.assertLess(guard, drain.index("syncState.lastSuccessAt = Date.now();"))

    def test_pdf_export_that_writes_nothing_is_not_reported_persisted(self):
        """#401: a detached viewer / empty copy keeps the claim and is not success."""
        src = _read(_MANAGED_WRITE)
        export = src[src.index("async function exportAndPersistPdfCopy"):src.index("    // A durable pass that kept its claim")]
        self.assertTrue(export.rstrip().endswith("return { missing: missing };\n    }"))
        self.assertEqual(export.count("return { missing"), 1)
        pass_src = src[src.index("async function runWorkAnnotationAndPdfPersistencePass"):src.index("async function drainFlushQueue")]
        durable = pass_src.index("const persisted = await exportAndPersistPdfCopy(claimed);")
        no_bytes = pass_src.index("if (!persisted) {", durable)
        self.assertLess(no_bytes, pass_src.index("window.prksSettlePdfAnnotationExport(runtime, claimed, persisted.missing);"))
        # Nothing else is guaranteed to come back for a retained claim.
        no_bytes_branch = pass_src[no_bytes:pass_src.index("return PDF_PASS_NOT_WRITTEN;", no_bytes)]
        self.assertIn("worker.scheduleRetry();", no_bytes_branch)
        # The flush stays pending, so a resume after an offline pause (which
        # cancels the retry timer) asks for it again.
        drain = src[src.index("async function drainFlushQueue"):]
        self.assertIn("syncState.pendingChanges = queueRequested || persisted === PDF_PASS_NOT_WRITTEN;", drain)
        self.assertEqual(pass_src.count("exportAndPersistPdfCopy("), 1)

    def test_a_failed_local_edit_is_kept_until_saved_or_abandoned(self):
        """#401: no flush (durable or legacy) clears 'local_save_failed'; the
        failed annotation's own recorded write or closing its popup does."""
        src = _read(_WORKS_PDF)
        edits = _read(_EDITS)
        coordinator = _read(_MANAGED_WRITE)
        keeps = coordinator[coordinator.index("function keepsLocalSaveFailure()"):coordinator.index("function clearFlushError()")]
        self.assertIn("return syncState.lastError === 'local_save_failed';", keeps)
        self.assertIn("runtime._onAnnotationPopupClosed = edits.popupClosed;", src)
        closed = edits[edits.index("popupClosed(annId) {"):]
        self.assertIn("if (forgetLocalSaveFailure(annId)) renderSyncIndicator();", closed[:closed.index("\n        },")])
        self.assertNotIn("requestFlush('annotation-event')", src)
        self.assertNotIn("requestFlush", edits)
        # Materialization never exports an annotation that failed to save;
        # it keeps the claim inside the locked section until that settles.
        pass_src = coordinator[coordinator.index("async function runWorkAnnotationAndPdfPersistencePass"):coordinator.index("async function drainFlushQueue")]
        gate = pass_src.index("prksBeginAnnotationMaterializationGate(runtime)")
        held = pass_src.index("if (viewerHoldsUnsavedAnnotation()) {")
        self.assertLess(gate, held)
        self.assertLess(held, pass_src.index("const persisted = await exportAndPersistPdfCopy(claimed);"))
        self.assertIn("releaseHeldMaterialization();", edits[edits.index("function forgetLocalSaveFailureId("):edits.index("function forgetLocalSaveFailure(annId)")])
        runtime_src = _read(os.path.join(_FRONTEND, "js", "pdf-work-runtime.js"))
        close = runtime_src[runtime_src.index("runtime.closeAnnotationPopup = function"):runtime_src.index("runtime.captureAnnotationPopupTicket")]
        self.assertIn("runtime._onAnnotationPopupClosed(closedAnnId);", close)
        guard = runtime_src[runtime_src.index("runtime.hasPendingSync = function"):runtime_src.index("runtime.flushAnnotations = async function")]
        self.assertIn("st.pendingChanges || st.inFlight || st.lastError === 'local_save_failed'", guard)

    def test_comment_save_never_rewrites_the_acknowledged_cache(self):
        """#401: the acknowledged cache is the base a SET intent is measured against."""
        src = _read(_WORKS_PDF)
        edits = _read(_EDITS)
        self.assertNotIn("prksPatchAnnotationListCacheAfterCommentSave", src)
        at = src.index("window.savePdfAnnotationComment = async function")
        body = src[at:src.index("function prksReportPdfAnnotationEditNotSaved", at)]
        self.assertNotIn("annotationCache", body)
        self.assertNotIn("catch (_e) {}", body)
        self.assertIn("prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, val)", body)
        self.assertLess(
            body.index("pdf.noteAnnotationEditAttempt(ticket.annId, val)"),
            body.index("viewer.updateAnnotation(ticket.annId, patch)"),
        )
        # A refused engine write reaches the not-saved path, not the console.
        self.assertIn("await viewer.updateAnnotation(ticket.annId, patch);", body)
        # Every failure is tracked by its own id with the comment it has to
        # save; one whose annotation is gone from the viewer is dropped.
        self.assertIn("await rollbackFailedDurableAnnotation(\n                        intent.id,", edits)
        self.assertIn("settleLocalSaveFailure(intent.id, durableIntentComment(intent));", edits)
        # An imported annotation's first save is a create, whatever the event.
        self.assertIn("intent.desired && !(intent.observed && intent.observed.present)", edits)
        self.assertIn("!hasEffectiveAnnotationRow(intent.id)", edits)
        # A newer queued write is not overwritten by this write's projection.
        self.assertIn("await restoreEffectiveViewerAnnotations({\n                        holdIds: newerEditIds(intent.id),", edits)
        rollback_src = edits[edits.index("async function rollbackFailedDurableAnnotation"):edits.index("function onAnnotationEvent(evt)")]
        self.assertIn("await restoreEffectiveViewerAnnotations({ holdIds: holdIds });", rollback_src)
        # Only annotations with a newer edit are held, not the whole Work.
        newer = edits[edits.index("function newerEditIds(runningId)"):edits.index("function enqueueDurableAnnotationWrite(")]
        self.assertIn("new Set(uncommittedEdits.keys())", newer)
        self.assertIn("if (n > (id === runningId ? 1 : 0)) ids.add(id);", newer)
        # Held rows reach the viewer only; the list sets the acknowledged
        # cache and stays on stored state.
        catch_up = _read(os.path.join(_FRONTEND, "js", "pdf-annotation-catch-up.js"))
        restore = catch_up[
            catch_up.index("async function restoreEffectiveViewerAnnotations("):catch_up.index("function noteCatchUpWaiting(")
        ]
        self.assertIn("window.prksReconcileViewerAnnotations(activeViewer, effectiveAnnotations, {", restore)
        self.assertIn("holdIds: (opts && opts.holdIds) || deps.newerEditIds,", restore)
        self.assertIn("newerEditIds: (exceptId) => edits.newerEditIds(exceptId),", src)
        # Every other projection, the ACK one included, holds the same edits.
        self.assertIn("runtime.unrecordedAnnotationEditIds = function () { return newerEditIds(); };", src)
        state = _read(os.path.join(_FRONTEND, "js", "pdf-annotation-state.js"))
        self.assertIn("runtime.unrecordedAnnotationEditIds()", state)
        self.assertIn("paintList(\n            effectiveAnnotations(),", restore)
        # An edit whose commit never comes (a failed engine write) is
        # reported after a bound, not left pending for the session.
        note = edits[edits.index("function noteUncommittedEdit("):edits.index("function forgetUncommittedEdit(")]
        self.assertIn("setTimeout(", note)
        self.assertIn("runtime.reportAnnotationEditNotSaved(id, comment);", note)
        self.assertIn("forgetUncommittedEdit(String(evt.annotationId));", edits)
        # A failure whose popup already closed has no draft to wait on.
        note = edits[edits.index("function noteLocalSaveFailure("):edits.index("function noteLocalSaveAttempt(")]
        self.assertIn("if (id !== '*' && !created && !annotationPopupOpenFor(id)) id = '*';", note)
        rollback = edits[edits.index("async function rollbackFailedDurableAnnotation"):edits.index("function onAnnotationEvent(evt)")]
        self.assertIn("pruneLocalSaveFailuresGoneFromViewer();", rollback)
        durable = edits[edits.index("const recorded = await window.prksSavePdfAnnotationDurably("):]
        self.assertLess(
            durable.index("pruneLocalSaveFailuresGoneFromViewer();"),
            durable.index("settleLocalSaveFailure(intent.id, durableIntentComment(intent));"),
        )

    def test_annotation_mutation_entry_points_are_guarded(self):
        src = _read(_WORKS_PDF)
        self.assertIn("function prksPdfUserMutationStillAllowed(pdf)", src)
        self.assertIn("annotationMutationAllowed === false", src)
        for fn_name in (
            "window.deletePdfAnnotationFromEditor = async function (ctx, captured) {",
            "window.savePdfAnnotationComment = async function (ctx, text, captured) {",
        ):
            at = src.index(fn_name)
            snippet = src[at : at + 2500]
            self.assertIn(
                "prksPdfUserMutationStillAllowed",
                snippet,
                "%s must check capability" % fn_name,
            )
            # Only the durable queue saves markup, offline or online.
            self.assertNotIn("prksOfflineGuardMutation", snippet)
        allowed = src[src.index("function prksPdfUserMutationStillAllowed(pdf)"):]
        allowed = allowed[: allowed.index("\n}\n")]
        self.assertIn("if (pdf.annotationMutationDurable !== true) return false;", allowed)

    def test_sidebar_row_delete_is_guarded(self):
        src = _read(_WORKS_PDF)
        at = src.index("window.deletePdfAnnotationFromList = async function")
        snippet = src[at : at + 2500]
        self.assertIn("prksPdfUserMutationStillAllowed", snippet)
        self.assertNotIn("prksOfflineGuardMutation", snippet)

    def test_vendor_handle_exposes_set_mutation_enabled(self):
        types_path = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src", "types.ts")
        src = _read(types_path)
        self.assertIn("setMutationEnabled(enabled: boolean): void;", src)

    def test_vendor_handle_exposes_programmatic_annotation_mutation(self):
        """User-input lock must not block reconcile create/update/delete."""
        types_path = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src", "types.ts")
        src = _read(types_path)
        self.assertIn("beginProgrammaticAnnotationMutation(): void;", src)
        self.assertIn("endProgrammaticAnnotationMutation(): void;", src)
        viewer_path = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src", "viewer.tsx")
        viewer = _read(viewer_path)
        self.assertIn("allowsAnnotationMutation()", viewer)
        self.assertIn("controller.setUserMutationEnabled(enabled)", viewer)
        # Markup tools are user-only — programmatic depth must not authorize them.
        act_at = viewer.index("activateMarkupTool: (tool) => {")
        act_body = viewer[act_at:act_at + 280]
        self.assertIn("allowsUserAnnotationMutation()", act_body)
        self.assertNotIn("allowsAnnotationMutation()", act_body)
        controller = _read(os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src", "controller.ts"))
        self.assertIn("setUserMutationEnabled", controller)
        self.assertIn("allowsAnnotationMutation()", controller)
        # Synchronous gate: setUserMutationEnabled before React mode flip.
        start = viewer.index("handle.setMutationEnabled = (enabled: boolean) => {")
        end = viewer.index("\n    };", start)
        body = viewer[start:end]
        self.assertLess(
            body.index("controller.setUserMutationEnabled(enabled)"),
            body.index("currentMode = nextMode;"),
        )
        reconcile = _read(os.path.join(_PROJECT_DIR, "frontend", "js", "pdf-annotation-reconcile.js"))
        self.assertIn("beginProgrammaticAnnotationMutation", reconcile)
        self.assertIn("endProgrammaticAnnotationMutation", reconcile)

    def test_sidebar_delete_waits_out_materialization_not_programmatic(self):
        """User Delete/comment confirm first; wait+capability before the mutation."""
        works = _read(os.path.join(_PROJECT_DIR, "frontend", "js", "components", "works-pdf.js"))
        self.assertIn("prksWaitOutAnnotationMaterialization", works)
        self.assertIn("prksPdfUserMutationStillAllowed", works)
        self.assertIn("_annotationMaterializationHandoff", works)
        del_at = works.index("window.deletePdfAnnotationFromEditor")
        del_body = works[del_at:del_at + 2200]
        # Confirm opens before waiting out materialization so Cancel is not
        # stranded behind a long critical section; wait then capability before
        # the viewer delete.
        confirm_at = del_body.index("prksConfirmDeletePdfAnnotation")
        wait_at = del_body.index("await prksWaitOutAnnotationMaterialization")
        check_at = del_body.index("prksPdfUserMutationStillAllowed", wait_at)
        self.assertLess(confirm_at, wait_at)
        self.assertLess(wait_at, check_at)
        self.assertNotIn("prksViewerProgrammaticDelete", del_body)
        save_at = works.index("window.savePdfAnnotationComment")
        save_body = works[save_at:save_at + 2200]
        save_wait = save_body.index("await prksWaitOutAnnotationMaterialization")
        save_check = save_body.index("prksPdfUserMutationStillAllowed", save_wait)
        self.assertLess(save_wait, save_check)
        self.assertNotIn("prksViewerProgrammaticUpdate", save_body)
        # Drawer Delete captures the viewer before confirm, then waits,
        # then deletes only through that same viewer.
        row_at = works.index("window.deletePdfAnnotationFromList = async function")
        row_body = works[row_at:works.index("function prksAnnotationPopupGenerationCurrent", row_at)]
        row_ticket = row_body.index("captureAnnotationPopupTicket")
        row_confirm = row_body.index("prksConfirmDeletePdfAnnotation")
        row_wait = row_body.index("await prksWaitOutAnnotationMaterialization")
        row_still = row_body.index("annotationPopupWriteStill", row_wait)
        row_check = row_body.index("prksPdfUserMutationStillAllowed", row_wait)
        self.assertLess(row_ticket, row_confirm)
        self.assertLess(row_confirm, row_wait)
        self.assertLess(row_wait, row_still)
        self.assertLess(row_still, row_check)
        self.assertIn("const viewer = ticket.viewer", row_body)
        self.assertIn("pdf.viewer === viewer", row_body)
        self.assertNotIn("prksPdfViewer(owner)", row_body)

    def test_set_mutation_enabled_clears_active_tool_before_preview(self):
        """setMutationEnabled(false) must synchronously return the annotation
        plugin to a non-mutating pointer state (clearActiveTool()) before the
        render that flips ApiBinder into 'preview' -- an already-active
        markup tool must never survive merely because the toolbar disappears
        a frame later."""
        viewer_path = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src", "viewer.tsx")
        src = _read(viewer_path)
        start = src.index("handle.setMutationEnabled = (enabled: boolean) => {")
        end = src.index("\n    };", start)
        body = src[start:end]
        self.assertIn("handle.clearActiveTool()", body)
        clear_idx = body.index("handle.clearActiveTool()")
        mode_flip_idx = body.index("currentMode = nextMode;")
        self.assertLess(clear_idx, mode_flip_idx)

    def test_undo_redo_gated_by_work_mode(self):
        viewer_path = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src", "viewer.tsx")
        src = _read(viewer_path)
        for fn in ("undo: () => {", "redo: () => {"):
            at = src.index(fn)
            snippet = src[at : at + 180]
            self.assertIn("allowsUserAnnotationMutation()", snippet)

    def test_setup_annotation_persistence_has_setup_time_eligibility_gate(self):
        """AGENTS.md 'persistence setup cannot install an active worker after
        an offline transition': setupAnnotationPersistence() must re-check
        eligibility (viewer identity + 'work' mode + online) after every
        async boundary and immediately before installing, and abandon
        (resetting _persistenceSetupStarted, never destroying the viewer)
        rather than install when ineligible."""
        src = _read(_WORKS_PDF)
        setup_start = src.index("async function setupAnnotationPersistence")
        setup_end = src.index("function prksPdfLastPageLocalKey")
        body = src[setup_start:setup_end]
        self.assertIn("function setupEligible()", body)
        self.assertIn("prksPdfPersistenceSetupEligible(ctx, generation, runtime, viewer, setupToken)", body)
        self.assertIn("function abandonSetup()", body)
        self.assertIn("runtime._persistenceSetupStarted = false;", body)
        # Abandon must reset the started flag without destroying the viewer.
        # COW remount helpers nested later in this setup may call .destroy()
        # intentionally; that is not an abandon/eligibility path.
        abandon_at = body.index("function abandonSetup()")
        abandon_end = body.index("\n    function ", abandon_at + 1)
        abandon_body = body[abandon_at:abandon_end]
        self.assertIn("runtime._persistenceSetupStarted = false;", abandon_body)
        self.assertNotIn(".destroy()", abandon_body)
        # Gate immediately before the actual install call.
        install_idx = body.index("prksInstallPdfAnnotationPersistenceIfCurrent(ctx, generation, runtime, viewer, setupToken")
        preceding = body[:install_idx]
        self.assertIn("if (!setupEligible()) {", preceding[-260:])

    def test_setup_eligibility_helper_checks_mode_and_connectivity(self):
        src = _read(_PDF_RUNTIME)
        self.assertIn("function prksPdfPersistenceSetupEligible(ctx, generation, runtime, viewer, setupToken)", src)
        start = src.index("function prksPdfPersistenceSetupEligible")
        end = src.index("function createPdfAnnotationPersistenceWorker", start)
        body = src[start:end]
        self.assertIn("prksPdfPersistenceStillLive(ctx, generation, runtime, viewer, setupToken)", body)
        self.assertIn("runtime.mode !== 'work'", body)
        self.assertIn("prksOfflineRuntimeState", body)
        # Durable hydrate may run while mode is still preview.
        self.assertIn("online_awaiting_base", body)
        self.assertIn("online_awaiting_bridge", body)
        self.assertIn("annotationMutationDurable === true", body)

    def test_a_save_is_confirmed_by_its_answers_alone(self):
        """No save-confirm poll (#1331): each POST answers after its commit,
        and a pass counts as saved only once its PDF POST succeeded."""
        src = _read(_WORKS_PDF) + _read(_MANAGED_WRITE)
        self.assertNotIn("save-confirm", src)
        self.assertNotIn("save_token", src)
        drain = src[src.index("async function drainFlushQueue"):src.index("function requestFlush(")]
        self.assertRegex(drain, r"if \(persisted === true\) \{\s*syncState\.lastConfirmedToken = saveToken;")


if __name__ == "__main__":
    unittest.main()
