/**
 * Brings one PDF runtime to the server's annotation set: the base read at
 * setup and its retries, byte-only markup adoption, the projection of the
 * effective set (acknowledged plus pending) into the live viewer, and the
 * catch-up that shows a fresh snapshot before markup unlocks and claims a
 * PDF export when the bytes are behind. Snapshot adoption and revisions go
 * through pdf-annotation-state.js; the export runs in the coordinator
 * (pdf-managed-write.js).
 */

import {
    prksBeginAnnotationMaterializationGate,
    prksBeginMaterializationHandoff,
    prksEndAnnotationMaterializationGate,
    prksSnapshotDocument,
    prksViewerShowsSnapshotDocument,
    prksWaitOutAnnotationMaterialization,
} from '/js/pdf-managed-write.js';

const PDF_ANNOTATION_OPERATIONS = ['CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION'];

/** Fetches the one coherent annotation snapshot. `mark` is taken before the
 * request and goes to prksPublishAcknowledgedPdfAnnotations with the answer:
 * the cache never takes a snapshot read before an ACK patched it. */
async function prksRequestAnnotationSnapshot(workId, runtime) {
    const fence = window.prksPdfAnnotationExportFence(runtime);
    const mark = typeof window.prksOfflineReadMark === 'function'
        ? await window.prksOfflineReadMark().catch(function () { return null; })
        : null;
    const response = await prksRequest(
        `/api/works/${workId}/annotations-snapshot`,
        { cache: 'no-store' },
        { dedupe: false, retry: false, freshForMs: 0 }
    );
    return { response, mark, fence };
}

function isSnapshotShape(snapBody) {
    return typeof window.prksIsPdfAnnotationsSnapshotShape === 'function'
        ? window.prksIsPdfAnnotationsSnapshotShape(snapBody)
        : !!(snapBody && Array.isArray(snapBody.items) && Array.isArray(snapBody.annotations));
}

const STALE_SNAPSHOT_RETRY_LIMIT = 5;

export function createPdfAnnotationCatchUp(deps) {
    const runtime = deps.runtime;
    const workId = deps.workId;
    const stillLive = deps.stillLive;
    const setupEligible = deps.setupEligible;
    const abandonSetup = deps.abandonSetup;
    const liveAnnotationViewer = deps.liveViewer;
    const renderSyncIndicator = deps.renderSyncIndicator;
    const paintList = deps.paintList;
    const applyCapability = deps.applyCapability;
    const viewerBoundToManagedPath = deps.viewerBound;
    const managedPdfApiPath = deps.managedPath;
    const lockViewerPendingCowRemount = deps.lockPendingRemount;
    const isManaged = deps.isManaged;
    const requestFlush = deps.requestFlush;

    function isOnlineRuntime() {
        return typeof window.prksOfflineRuntimeState !== 'function' ||
            window.prksOfflineRuntimeState() === 'online';
    }

    function effectiveAnnotations() {
        const ackItems = Array.isArray(runtime.annotationCache && runtime.annotationCache.items)
            ? runtime.annotationCache.items
            : [];
        return typeof window.prksEffectiveWorkAnnotations === 'function'
            ? window.prksEffectiveWorkAnnotations(ackItems, String(workId), window.prksPdfAssetOf(runtime))
            : ackItems;
    }

    async function publishSnapshot(snapBody, snapMark) {
        if (typeof window.prksPublishAcknowledgedPdfAnnotations === 'function') {
            await window.prksPublishAcknowledgedPdfAnnotations(String(workId), snapBody, null, snapMark);
        }
    }

    /** False when the queue could not be read: the overlay can miss an edit. */
    async function refreshPendingBestEffort() {
        if (typeof window.prksRefreshPendingPdfAnnotations !== 'function') return false;
        try {
            return await window.prksRefreshPendingPdfAnnotations() !== null;
        } catch (_e) {
            return false;
        }
    }

    function applyAnnotationSnapshotToRuntime(snapBody, docId, fence) {
        // Refused when the runtime holds a later set change than the snapshot (#1212).
        if (!snapBody || !window.prksAdoptPdfAnnotationSnapshot(runtime, snapBody, docId || 'DB', workId, fence)) {
            return false;
        }
        runtime.annotationBaseReady = true;
        runtime._annotationBaseHydrationNeedsRetry = false;
        // A cached answer says nothing about the document the server holds now.
        if (docId === 'DB') {
            runtime.annotationDocument = {
                file_path: String(snapBody.file_path || ''),
                source_sha256: String(snapBody.source_sha256 || ''),
            };
            runtime.annotationDocumentReplaced = !viewerShowsAnnotationDocument();
            // The base names the new pages: no edit of the old ones may use it.
            if (runtime.annotationDocumentReplaced) runtime._annotationCatchUpBlocksMutation = true;
        }
        // The snapshot lacks this page's pending changes. Painting it alone
        // would show a pending delete's row again, or drop a pending create.
        paintList(effectiveAnnotations(), docId || 'DB');
        return true;
    }

    function viewerShowsAnnotationDocument() {
        return prksViewerShowsSnapshotDocument(runtime, runtime.annotationDocument);
    }

    /** The mount closes the comment popup and drops the old viewer's edits. */
    function requireNoLocalEdits() {
        runtime.annotationDocumentAwaitsComment = deps.holdsUnsavedComment();
        if (runtime.annotationDocumentAwaitsComment || deps.holdsLocalEdits()) {
            throw new Error('ANNOTATION_EDIT_UNRECORDED');
        }
    }

    function commentClosed() {
        if (!runtime.annotationDocumentAwaitsComment) return;
        runtime.annotationDocumentAwaitsComment = false;
        runtime._annotationCatchUpRetryAttempt = 0;
        void maybeCatchUpMaterialization();
    }

    /**
     * Mounts the document the read set belongs to when the viewer shows
     * another one: a viewer kept through a replacement would export its old
     * pages under the new set revision.
     */
    async function openAnnotationDocument() {
        runtime.annotationDocumentAwaitsComment = false;
        if (viewerShowsAnnotationDocument()) return;
        await deps.openDocument(runtime.annotationDocument.file_path, requireNoLocalEdits);
        if (!stillLive()) return;
        if (!viewerShowsAnnotationDocument()) throw new Error('ANNOTATION_DOCUMENT_NOT_OPEN');
        runtime.annotationDocumentReplaced = false;
        // The setup's adoption read the old viewer.
        await adoptByteMarkup(liveAnnotationViewer(), stillLive);
        if (stillLive() && !viewerShowsAnnotationDocument()) throw new Error('ANNOTATION_DOCUMENT_NOT_OPEN');
    }

    /** The setup's base read. False when the setup is no longer eligible. */
    async function readInitialBase() {
        try {
            // One coherent snapshot from one server transaction — never pair a
            // separate /annotations list with a later /annotations-state revision.
            const { response: snapRes, mark: snapMark, fence: snapFence } =
                await prksRequestAnnotationSnapshot(workId, runtime);
            if (!setupEligible()) return false;
            const snapBody = snapRes.ok ? await snapRes.json() : null;
            if (!setupEligible()) return false;
            if (isSnapshotShape(snapBody)) {
                // A snapshot this runtime refuses as stale (#1212) is neither the
                // page's base nor a base to publish for a later reopen: retry.
                if (applyAnnotationSnapshotToRuntime(snapBody, 'DB', snapFence)) {
                    await publishSnapshot(snapBody, snapMark);
                } else if (!runtime.annotationBaseReady) {
                    runtime._annotationBaseHydrationNeedsRetry = true;
                }
            } else {
                // A refused or malformed answer must not strand online_awaiting_base forever.
                runtime._annotationBaseHydrationNeedsRetry = true;
            }
        } catch (_e) {
            await hydrateAnnotationBaseFromCache();
            if (!stillLive()) return false;
            if (!runtime.annotationBaseReady) {
                runtime._annotationBaseHydrationNeedsRetry = true;
            }
        }
        return setupEligible();
    }

    /** Offline, the last snapshot this device read is the acknowledged base. */
    async function hydrateAnnotationBaseFromCache({ blockEdits = false } = {}) {
        if (typeof window.prksLoadAcknowledgedPdfAnnotationSnapshot !== 'function') return false;
        const snapBody = await window.prksLoadAcknowledgedPdfAnnotationSnapshot(String(workId))
            .catch(function () { return null; });
        // A server read may have landed meanwhile.
        if (!stillLive() || runtime.annotationBaseReady || !isSnapshotShape(snapBody)) return false;
        // The set of the main file before this one.
        const asset = window.prksPdfAssetOf({ filePath: snapBody.file_path });
        if (asset && asset !== window.prksPdfAssetOf(runtime)) return false;
        if (blockEdits) runtime._annotationCatchUpBlocksMutation = true;
        return applyAnnotationSnapshotToRuntime(snapBody, 'CACHE');
    }

    async function hydrateAnnotationBaseFromServer() {
        if (!stillLive() || !isOnlineRuntime()) return false;
        try {
            const { response: snapRes, mark: snapMark, fence: snapFence } =
                await prksRequestAnnotationSnapshot(workId, runtime);
            if (!stillLive()) return false;
            if (!snapRes || !snapRes.ok) return false;
            const snapBody = await snapRes.json();
            if (!stillLive()) return false;
            // A cached base can have landed meanwhile, and be shown and edited.
            if (runtime.annotationBaseReady) return false;
            runtime._annotationCatchUpBlocksMutation = true;
            if (!applyAnnotationSnapshotToRuntime(snapBody, 'DB', snapFence)) return false;
            await publishSnapshot(snapBody, snapMark);
            return true;
        } catch (_eHydrate) {
            return false;
        }
    }

    /** A read-only page only shows the set; the catch-up projects it for editing. */
    async function showAcknowledgedAnnotations() {
        if (runtime.annotationMutationDurable) return maybeCatchUpMaterialization();
        if (runtime._annotationCatchUpBlocksMutation) {
            // No catch-up will open the document that this block waits for.
            runtime._annotationCatchUpBlocksMutation = false;
            await applyCapability();
            renderSyncIndicator();
        }
        return restoreEffectiveViewerAnnotations().catch(function () { return false; });
    }

    /**
     * Transient 500/503 (or aborted) snapshot must not leave permanent
     * online_awaiting_base with an installed bridge that never restarts.
     * Retry until coherent base lands, then re-resolve capability in place.
     */
    function scheduleAnnotationBaseHydrationRetry() {
        if (runtime._annotationBaseHydrationRetryScheduled) return;
        if (runtime.annotationBaseReady) return;
        if (!runtime._annotationBaseHydrationNeedsRetry) return;
        runtime._annotationBaseHydrationRetryScheduled = true;
        void (async function retryHydrationLoop() {
            let delay = 350;
            try {
                for (let attempt = 0; attempt < 16; attempt++) {
                    if (!stillLive()) return;
                    if (runtime.annotationBaseReady) return;
                    if (!isOnlineRuntime()) {
                        // Reconnect path calls ensure / offline subscribe catch-up.
                        runtime._annotationBaseHydrationNeedsRetry = true;
                        return;
                    }
                    await new Promise(function (resolve) { setTimeout(resolve, delay); });
                    if (!stillLive()) return;
                    const ok = await hydrateAnnotationBaseFromServer();
                    if (!stillLive()) return;
                    if (ok) {
                        await showBaseForEditing();
                        if (!stillLive()) return;
                        await applyCapability();
                        void showAcknowledgedAnnotations();
                        return;
                    }
                    delay = Math.min(Math.floor(delay * 1.55), 4000);
                }
            } finally {
                runtime._annotationBaseHydrationRetryScheduled = false;
                // If still missing a base while the viewer lives online, allow
                // another ensure/retry cycle rather than permanent stranding.
                if (stillLive() && !runtime.annotationBaseReady && isOnlineRuntime()) {
                    runtime._annotationBaseHydrationNeedsRetry = true;
                    // Soft-reset so reconnect/reconcile can call ensure again if
                    // the worker never installed; if it did, re-arm this loop.
                    if (!runtime.annotationPersistence) {
                        abandonSetup();
                    } else {
                        scheduleAnnotationBaseHydrationRetry();
                    }
                }
            }
        })();
    }

    /**
     * Slice G: adopt byte-only user markup from PDF bytes into canonical
     * metadata before projecting. Never deletes metadata-only rows; Links /
     * widgets stay out of the annotations table. Offline skips (server needed).
     * Never adopt from known-stale PDF bytes, and never while unresolved PDF
     * annotation ops exist (pending local intent is not adoption authority).
     * False when `eligible` no longer holds: the setup's rule, or the live
     * runtime's for a viewer mounted later.
     */
    async function adoptByteMarkup(viewer, eligible = setupEligible) {
        if (!isOnlineRuntime() || typeof viewer.getAnnotations !== 'function') return true;
        try {
            // A viewer can be ready before it lists the PDF's own annotations: adopting then sends none.
            if (typeof viewer.whenAnnotationsLoaded === 'function') await viewer.whenAnnotationsLoaded();
            let adoptBlocked = window.prksPdfAnnotationBytesBehind(runtime) || !viewerShowsAnnotationDocument();
            // The document may be replaced while the request waits.
            const shown = adoptBlocked ? null : prksSnapshotDocument(runtime.annotationDocument);
            if (!adoptBlocked &&
                typeof window.prksWorkHasUnresolvedPdfAnnotationOps === 'function') {
                try {
                    adoptBlocked = await window.prksWorkHasUnresolvedPdfAnnotationOps(
                        String(workId)
                    );
                } catch (_eDirtyAdopt) {
                    adoptBlocked = true;
                }
            }
            if (!eligible()) return false;
            // The unresolved-op read above yields to IndexedDB: connectivity
            // can change while it is pending. Never send a byte-adoption write
            // after transitioning offline/reconnecting, even when this viewer
            // was initially opened online and its setup identity remains live.
            if (!adoptBlocked && isOnlineRuntime()) {
                // The request coordinator serializes mutations, and the Library
                // epoch adapter may await /api/session before transport. A
                // synchronous online check alone cannot protect that later
                // dispatch. Abort this *non-durable* adoption if reachability
                // changes while either queue is waiting.
                const controller = new AbortController();
                const unsubscribe = typeof window.prksOfflineRuntimeSubscribe === 'function'
                    ? window.prksOfflineRuntimeSubscribe(function () {
                        if (!isOnlineRuntime()) controller.abort();
                    }) : null;
                try {
                    if (!isOnlineRuntime()) controller.abort();
                    if (!controller.signal.aborted) {
                        const viewerItems = deps.viewerAnnotations(viewer).filter(deps.isAnnotationObject);
                        const adoptRes = await prksRequest(
                            `/api/works/${workId}/annotations/adopt`,
                            {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ viewer_annotations: viewerItems, ...shown }),
                                signal: controller.signal,
                            },
                            { dedupe: false, retry: false, freshForMs: 0, cancellableMutation: true }
                        );
                        if (adoptRes && adoptRes.status === 409 && eligible()) {
                            const refusal = await adoptRes.json().catch(function () { return null; });
                            if (refusal && refusal.code === 'ANNOTATION_DOCUMENT_REPLACED') noteStaleBase();
                        }
                        if (!controller.signal.aborted && eligible() && adoptRes && adoptRes.ok) {
                            const adoptBody = await adoptRes.json().catch(function () { return null; });
                            if (adoptBody && Number(adoptBody.adopted_count) > 0 && eligible()) {
                                const { response: refreshed, mark: snapMark, fence: snapFence } =
                                    await prksRequestAnnotationSnapshot(workId, runtime);
                                if (eligible() && refreshed && refreshed.ok) {
                                    const snapBody = await refreshed.json();
                                    if (eligible() &&
                                        applyAnnotationSnapshotToRuntime(snapBody, 'DB', snapFence)) {
                                        await publishSnapshot(snapBody, snapMark);
                                    }
                                }
                            }
                        }
                    }
                } finally {
                    if (typeof unsubscribe === 'function') unsubscribe();
                }
            }
        } catch (_eAdopt) {
            // Adoption failure must not block viewing; byte-only markup remains
            // in the viewer and reconciler preserves unknown legacy IDs.
        }
        return eligible();
    }

    /**
     * Project acknowledged (+ pending durable) annotations into the setup's
     * viewer. PDF bytes may lag; the reconciler is the authority for
     * PRKS-managed user markup and never touches Links / widgets. False when
     * the setup is no longer eligible.
     */
    async function projectIntoSetupViewer(viewer) {
        if (typeof window.prksReconcileViewerAnnotations !== 'function') return true;
        if (runtime.annotationDocumentReplaced) return true;
        let shown = await refreshPendingBestEffort();
        try {
            await window.prksReconcileViewerAnnotations(viewer, effectiveAnnotations, {
                isManaged: isManaged,
                knownAbsent: () => window.prksKnownAbsentPdfAnnotations(runtime),
            });
        } catch (_e) {
            // Projection failure must not block viewing.
            shown = false;
        }
        if (!shown && runtime.annotationBaseReady) runtime._annotationCatchUpBlocksMutation = true;
        return setupEligible();
    }

    async function restoreEffectiveViewerAnnotations(opts) {
        const required = !!(opts && opts.required);
        const activeViewer = liveAnnotationViewer();
        if (!stillLive() || !activeViewer) {
            if (required) throw new Error('ANNOTATION_PROJECTION_UNAVAILABLE');
            return false;
        }
        const listed = !opts || opts.paintList !== false;
        if (typeof window.prksReconcileViewerAnnotations === 'function') {
            await window.prksReconcileViewerAnnotations(activeViewer, effectiveAnnotations, {
                isManaged: isManaged,
                // An edit still to be recorded keeps what the viewer shows: its write reads the viewer when it runs (#401).
                holdIds: (opts && opts.holdIds) || deps.newerEditIds,
                knownAbsent: () => window.prksKnownAbsentPdfAnnotations(runtime),
            });
        } else if (required) {
            throw new Error('ANNOTATION_PROJECTION_UNAVAILABLE');
        }
        // A projection into a viewer that was replaced meanwhile shows nothing.
        if (!stillLive() || liveAnnotationViewer() !== activeViewer) {
            if (required) throw new Error('ANNOTATION_PROJECTION_UNAVAILABLE');
            return false;
        }
        // Materialization finally restores the viewer only: repainting the
        // sidebar would detach a live delete-confirm opener under load.
        if (!listed) return true;
        paintList(
            effectiveAnnotations(),
            activeViewer.getDocumentId ? activeViewer.getDocumentId() : (
                runtime.annotationCache && runtime.annotationCache.docId
            )
        );
        return true;
    }

    // Catch-ups still to come: a sync notice that can start one, or one that
    // waits for the gate. Each locks the markup tools when it starts, so
    // settle checks read this count. It stays above zero up to the gate.
    function noteCatchUpWaiting(delta) {
        runtime._annotationCatchUpsWaiting = (Number(runtime._annotationCatchUpsWaiting) || 0) + delta;
    }

    function unlockAfterCatchUp() {
        const live = liveAnnotationViewer();
        const bound = viewerBoundToManagedPath(runtime.filePath);
        if (live && typeof live.setMutationEnabled === 'function') {
            live.setMutationEnabled(bound && runtime.mode === 'work');
        }
        if (bound) return applyCapability().catch(function () { /* unlock above already applied */ });
        if (managedPdfApiPath(runtime.filePath)) lockViewerPendingCowRemount(runtime.filePath);
        return undefined;
    }

    /**
     * Materialization catch-up that survives closed tabs/reloads.
     *
     * Always fetches/applies coherent `/annotations-snapshot` (bodies + gens).
     * After every successful apply: refresh pending ops, reconcile the mounted
     * viewer to fresh ack+pending effective state, and update the sidebar
     * (including empty). Only then allow subsequent user mutation or claim a
     * generation for PDF materialization. Even when canonical <= materialized
     * (no saveCopy needed), the live viewer must show the snapshot bodies
     * before editing resumes — otherwise a reconnect can leave stale B4 on
     * screen while base_revision is already gen 5.
     *
     * Gate ownership: catch-up holds `_annotationMaterializationGate` only for
     * snapshot+projection. It never hands that gate into async materialization.
     * When a PDF export is needed it sets `shouldMaterialize`, keeps a handoff
     * user-mutation block (does **not** re-enable editing), releases the
     * catch-up gate, then starts `requestFlush('materialize')` so materialization
     * acquires its own independent gate and owns the user lock through
     * saveCopy + final capability restore.
     */
    async function maybeCatchUpMaterialization() {
        if (!stillLive()) return;
        if (!runtime.annotationMutationDurable || !isOnlineRuntime()) {
            // A blocked page needs no other event to try again.
            scheduleCatchUpProjectionRetry();
            return;
        }
        // Wait out any in-flight materialization/projection gate first.
        let startedGate = false;
        noteCatchUpWaiting(1);
        try {
            await prksWaitOutAnnotationMaterialization(runtime);
            if (!stillLive()) return;
            startedGate = prksBeginAnnotationMaterializationGate(runtime);
        } finally {
            noteCatchUpWaiting(-1);
        }
        if (!startedGate) {
            scheduleCatchUpProjectionRetry();
            return;
        }
        let userInputLocked = false;
        let acceptedSnapshot = false;
        let projectionReady = false;
        let shouldMaterialize = false;
        let staleSnapshot = false;
        try {
            const catchUpLock = liveAnnotationViewer();
            if (catchUpLock && typeof catchUpLock.setMutationEnabled === 'function') {
                catchUpLock.setMutationEnabled(false);
                userInputLocked = true;
            }
            let snapBody = null;
            let snapMark = null;
            let snapFence;
            // A read that started before a stale base was found cannot replace it.
            const readAfterStaleBase = Number(runtime._annotationStaleBaseSeq) || 0;
            try {
                const snapshot = await prksRequestAnnotationSnapshot(workId, runtime);
                const snapRes = snapshot.response;
                snapMark = snapshot.mark;
                snapFence = snapshot.fence;
                if (!stillLive()) return;
                if (!snapRes || !snapRes.ok) return;
                snapBody = await snapRes.json();
            } catch (_eSnap) {
                return;
            }
            if (!stillLive()) return;
            if (snapBody && typeof window.prksPdfAnnotationSnapshotPredatesRuntime === 'function' &&
                window.prksPdfAnnotationSnapshotPredatesRuntime(
                    runtime, snapBody.canonical_annotation_set_revision, snapBody, snapFence)) {
                // Read before an ACK this page already applied: read again.
                // Markup stays read-only until a newer snapshot is projected,
                // through failed reads too.
                staleSnapshot = true;
                runtime._annotationCatchUpLocks = (Number(runtime._annotationCatchUpLocks) || 0) + 1;
                runtime._annotationCatchUpBlocksMutation = true;
                return;
            }
            if (!applyAnnotationSnapshotToRuntime(snapBody, 'DB', snapFence)) return;
            runtime._annotationStaleSnapshotRetries = 0;
            // Snapshot/revision state is now accepted. Pending hydration and
            // viewer projection are fail-closed from here: do not unlock user
            // mutation until effective ack+pending is successfully visible.
            acceptedSnapshot = true;
            runtime._annotationCatchUpLocks = (Number(runtime._annotationCatchUpLocks) || 0) + 1;
            runtime._annotationCatchUpBlocksMutation = true;
            try {
                await publishSnapshot(snapBody, snapMark);
            } catch (_ePub) { /* best-effort cache publish */ }
            if (!stillLive()) return;
            if (typeof window.prksRefreshPendingPdfAnnotations !== 'function') {
                throw new Error('ANNOTATION_PENDING_HYDRATION_UNAVAILABLE');
            }
            if (await window.prksRefreshPendingPdfAnnotations() === null) {
                throw new Error('ANNOTATION_PENDING_UNREADABLE');
            }
            if (!stillLive()) return;
            await openAnnotationDocument();
            if (!stillLive()) return;
            // Project fresh ack+pending into the live viewer + sidebar before
            // unlocking user mutation (even when no PDF export is needed).
            await restoreEffectiveViewerAnnotations({ paintList: true, required: true });
            if (!stillLive()) return;
            if ((Number(runtime._annotationStaleBaseOwed) || 0) > readAfterStaleBase) return;
            runtime._annotationStaleBaseOwed = 0;
            runtime._annotationCatchUpBlocksMutation = false;
            projectionReady = true;
            runtime._annotationCatchUpRetryAttempt = 0;
            if (!window.prksPdfAnnotationBytesBehind(runtime)) {
                if (typeof deps.exportCurrent === 'function') deps.exportCurrent();
                return;
            }
            if (typeof window.prksWorkHasUnresolvedPdfAnnotationOps === 'function') {
                if (await window.prksWorkHasUnresolvedPdfAnnotationOps(String(workId))) return;
            }
            if (!stillLive()) return;
            if (!window.prksClaimPdfAnnotationExport(runtime)) return;
            shouldMaterialize = true;
            const worker = deps.worker();
            if (worker && worker.paused && typeof worker.resume === 'function') {
                worker.resume();
            }
            // Do NOT requestFlush here — release this catch-up gate first.
        } catch (_eCatchUp) {
            // Fail-closed only when projection has not yet succeeded. A later
            // dirty-check/materialize-decision error must not re-lock editing
            // after the viewer already shows effective ack+pending.
            if (!projectionReady && acceptedSnapshot) {
                runtime._annotationCatchUpBlocksMutation = true;
            }
        } finally {
            if (shouldMaterialize && stillLive()) {
                // Materialization required: do NOT re-enable user mutation here.
                // Retain a handoff block across catch-up gate release until the
                // materialization pass acquires its own gate and finishes.
                prksBeginMaterializationHandoff(runtime);
                const handoffViewer = liveAnnotationViewer();
                if (handoffViewer && typeof handoffViewer.setMutationEnabled === 'function') {
                    handoffViewer.setMutationEnabled(false);
                }
            } else if (projectionReady && userInputLocked && stillLive() &&
                       !runtime._annotationCatchUpBlocksMutation) {
                await unlockAfterCatchUp();
            } else if (runtime._annotationCatchUpBlocksMutation && stillLive()) {
                // Remain preview/read-only until a later catch-up projects successfully.
                const blockedViewer = liveAnnotationViewer();
                if (blockedViewer && typeof blockedViewer.setMutationEnabled === 'function') {
                    blockedViewer.setMutationEnabled(false);
                }
                runtime.annotationMutationAllowed = false;
                runtime._annotationCatchUpBlocksMutation = true;
                scheduleCatchUpProjectionRetry();
            } else if (userInputLocked && stillLive()) {
                // Snapshot never accepted (fetch/apply failed): restore capability.
                await unlockAfterCatchUp();
            }
            // Always end the catch-up gate here — never hand it to materialization.
            prksEndAnnotationMaterializationGate(runtime);
            if (stillLive()) renderSyncIndicator();
            // Here, not after the try: the stale branch returns from it.
            if (staleSnapshot && stillLive()) scheduleStaleSnapshotCatchUp();
        }
        // Independent materialization gate: only after catch-up gate is gone.
        // Handoff block (if shouldMaterialize) keeps mutation disabled until
        // materialization's final sync cleanup.
        if (shouldMaterialize && stillLive()) {
            void requestFlush('materialize');
        }
    }

    // The server already committed the ACK the stale snapshot predates, so a
    // fresh read catches up; the bound only stops a misbehaving server.
    // Single-flight like the projection retry: one scheduled catch-up reads
    // a fresh snapshot for every caller, and its flag stays observable (a
    // catch-up is still to come) until that one retry is dispatched.
    function scheduleStaleSnapshotCatchUp() {
        if (runtime._annotationStaleSnapshotRetryScheduled) return;
        const attempt = Number(runtime._annotationStaleSnapshotRetries) || 0;
        if (attempt >= STALE_SNAPSHOT_RETRY_LIMIT) return;
        runtime._annotationStaleSnapshotRetries = attempt + 1;
        runtime._annotationStaleSnapshotRetryScheduled = true;
        setTimeout(function () {
            runtime._annotationStaleSnapshotRetryScheduled = false;
            if (stillLive()) void maybeCatchUpMaterialization();
        }, 50 * (attempt + 1));
    }

    function scheduleCatchUpProjectionRetry() {
        if (!stillLive() || runtime._annotationCatchUpRetryScheduled) return;
        if (!runtime._annotationCatchUpBlocksMutation) return;
        runtime._annotationCatchUpRetryScheduled = true;
        const attempt = Number(runtime._annotationCatchUpRetryAttempt) || 0;
        runtime._annotationCatchUpRetryAttempt = attempt + 1;
        // A document that does not open can be large, or damaged for good.
        const delay = runtime.annotationDocumentReplaced
            ? Math.min(350 * 2 ** attempt, 60000)
            : Math.min(350 * Math.max(1, attempt + 1), 4000);
        setTimeout(function () {
            runtime._annotationCatchUpRetryScheduled = false;
            if (!stillLive()) return;
            if (!runtime._annotationCatchUpBlocksMutation) return;
            void maybeCatchUpMaterialization();
        }, delay);
    }

    /**
     * The held base is stale: markup stays read-only until a catch-up shows
     * a fresh snapshot, through failed reads, offline time and failed
     * projections.
     */
    function noteStaleBase() {
        runtime._annotationStaleBaseSeq = (Number(runtime._annotationStaleBaseSeq) || 0) + 1;
        runtime._annotationStaleBaseOwed = runtime._annotationStaleBaseSeq;
        runtime._annotationCatchUpBlocksMutation = true;
        runtime.annotationMutationAllowed = false;
        const staleViewer = liveAnnotationViewer();
        if (staleViewer && typeof staleViewer.setMutationEnabled === 'function') {
            staleViewer.setMutationEnabled(false);
        }
    }

    function catchUpFromStaleBase() {
        noteStaleBase();
        return maybeCatchUpMaterialization();
    }

    function pdfAnnotationAckForWork(event) {
        const ack = event && event.acknowledged;
        const op = event && event.op;
        const isPdfAck = ack && op && PDF_ANNOTATION_OPERATIONS.indexOf(op.operation) !== -1 &&
            String(op.entity_id) === String(workId);
        return isPdfAck ? ack : null;
    }

    async function unresolvedPdfAnnotationOps() {
        if (typeof window.prksWorkHasUnresolvedPdfAnnotationOps !== 'function') return false;
        try {
            return await window.prksWorkHasUnresolvedPdfAnnotationOps(String(workId));
        } catch (_eDirty) {
            return true;
        }
    }

    /** A sync-queue notice: an ACK of this Work's annotation, or any other change. */
    function onSyncEvent(event) {
        if (!stillLive()) return;
        noteCatchUpWaiting(1);
        void (async function () {
            try {
                await refreshPendingBestEffort();
                if (!stillLive()) return;
                const ack = pdfAnnotationAckForWork(event);
                if (ack) {
                    if (typeof window.prksApplyPdfAnnotationAckToLiveRuntimes === 'function') {
                        window.prksApplyPdfAnnotationAckToLiveRuntimes(ack, event.op);
                    }
                    const dirty = await unresolvedPdfAnnotationOps();
                    if (!stillLive()) return;
                    // Every materialization — including the normal
                    // ACK-drained path — goes through a fresh coherent
                    // /annotations-snapshot. Never claim
                    // an export from an
                    // incremental ACK alone (cache may only have
                    // patched one annotation while the set gen jumped).
                    if (!dirty) {
                        void maybeCatchUpMaterialization();
                    }
                    paintList(effectiveAnnotations(), runtime.annotationCache && runtime.annotationCache.docId);
                } else {
                    // Non-PDF ACK may have cleared a dependency; retry catch-up.
                    void maybeCatchUpMaterialization();
                }
                renderSyncIndicator();
            } finally {
                noteCatchUpWaiting(-1);
            }
        })();
    }

    /**
     * Shows a base that landed after the setup, and only then opens it for
     * editing: it can be newer than the open file. A failure stays read-only
     * until a catch-up shows the set.
     */
    async function showBaseForEditing() {
        const seen = runtime._annotationCatchUpLocks;
        if (runtime.annotationDocumentReplaced || !await refreshPendingBestEffort()) return;
        try {
            await restoreEffectiveViewerAnnotations({ required: true });
        } catch (_e) {
            return;
        }
        // A catch-up that locked the page meanwhile unlocks it itself.
        if (stillLive() && !runtime._annotationStaleBaseOwed && seen === runtime._annotationCatchUpLocks) {
            runtime._annotationCatchUpBlocksMutation = false;
        }
    }

    async function openCachedBaseForEditing() {
        if (!await hydrateAnnotationBaseFromCache({ blockEdits: true })) return;
        await showBaseForEditing();
        if (!stillLive()) return;
        await applyCapability();
        renderSyncIndicator();
    }

    /** A connectivity change. */
    function onConnectivityChange() {
        if (!stillLive()) return;
        renderSyncIndicator();
        if (!runtime.annotationBaseReady) {
            if (isOnlineRuntime()) {
                runtime._annotationBaseHydrationNeedsRetry = true;
                scheduleAnnotationBaseHydrationRetry();
            } else {
                void openCachedBaseForEditing();
            }
        }
        // Reconnect catch-up: stale PDF materialization must not
        // depend solely on a live ACK that already fired. Always
        // fetch/apply a coherent annotations-snapshot (see
        // maybeCatchUpMaterialization).
        void maybeCatchUpMaterialization();
    }

    return {
        readInitialBase,
        scheduleBaseHydrationRetry: scheduleAnnotationBaseHydrationRetry,
        adoptByteMarkup,
        projectIntoSetupViewer,
        restoreEffective: restoreEffectiveViewerAnnotations,
        showAcknowledged: showAcknowledgedAnnotations,
        catchUp: maybeCatchUpMaterialization,
        catchUpFromStaleBase,
        commentClosed,
        onSyncEvent,
        onConnectivityChange,
        effectiveAnnotations,
    };
}
