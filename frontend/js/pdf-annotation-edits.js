/**
 * Pending annotation edits of one PDF runtime, and the viewer events that
 * record them. A committed viewer event becomes one durable write on the
 * runtime's write chain; a failed write rolls the viewer back to the
 * effective state and is reported until the edit is saved or abandoned.
 * The durable queue (pdf-annotation-state.js) records the write; the export
 * coordinator (pdf-managed-write.js) reads whether an unsaved annotation is
 * on the page.
 */

import { prksWaitOutAnnotationMaterialization } from '/js/pdf-managed-write.js';

export function createPdfAnnotationEdits(deps) {
    const runtime = deps.runtime;
    const workId = deps.workId;
    const syncState = deps.syncState;
    const stillLive = deps.stillLive;
    const liveAnnotationViewer = deps.liveViewer;
    const renderSyncIndicator = deps.renderSyncIndicator;
    const restoreEffectiveViewerAnnotations = deps.restoreEffective;
    const releaseHeldMaterialization = deps.releaseHeldMaterialization;
    const workerDestroyed = deps.workerDestroyed;
    const prksFindViewerAnnotation = deps.findViewerAnnotation;
    const prksViewerAnnotationObjects = deps.viewerAnnotations;
    const prksAnnotationCommentText = deps.commentText;

    // Durable writes enqueued and not yet finished, the running one
    // included: annotation id -> count.
    const queuedWriteIds = new Map();
    // Comment edits the viewer took whose committed event (which enqueues
    // their durable write) has not arrived yet: id -> { comment, timer }.
    const uncommittedEdits = new Map();

    // An edit the viewer shows that is not yet in the durable queue.
    function localEditUnrecorded() {
        return uncommittedEdits.size > 0 || queuedWriteIds.size > 0;
    }

    // Local-save failures by annotation id (see noteLocalSaveFailure).
    const localSaveFailures = new Map();

    function viewerHoldsUnsavedAnnotation() {
        for (const failure of localSaveFailures.values()) {
            if (failure.created) return true;
        }
        return false;
    }

    // A commit follows within milliseconds. The viewer emits none when its
    // engine write fails, so an edit still uncommitted after this long is
    // reported as not saved instead of holding projection for the session.
    const UNCOMMITTED_EDIT_TIMEOUT_MS = 10000;

    function noteUncommittedEdit(id, comment) {
        forgetUncommittedEdit(id);
        const entry = { comment: comment, timer: null, settle: null, settled: null };
        entry.settled = new Promise(function (resolve) { entry.settle = resolve; });
        entry.timer = setTimeout(function () {
            if (uncommittedEdits.get(id) !== entry) return;
            uncommittedEdits.delete(id);
            entry.settle();
            if (!stillLive()) return;
            runtime.reportAnnotationEditNotSaved(id, comment);
        }, UNCOMMITTED_EDIT_TIMEOUT_MS);
        uncommittedEdits.set(id, entry);
        renderSyncIndicator();
    }

    function forgetUncommittedEdit(id) {
        const entry = uncommittedEdits.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        uncommittedEdits.delete(id);
        entry.settle();
    }

    // Whether the durable queue now holds the viewer's edits of `annId`:
    // their committed events arrived and their writes ran without a failure.
    async function whenAnnotationEditRecorded(annId) {
        const id = String(annId || '');
        let entry;
        while ((entry = uncommittedEdits.get(id))) await entry.settled;
        let queued;
        do {
            queued = runtime._annotationDurableWriteChain;
            await queued;
        } while (queued !== runtime._annotationDurableWriteChain);
        return stillLive() && !localSaveFailures.has(id);
    }

    function countQueuedWrite(id, delta) {
        const n = (queuedWriteIds.get(id) || 0) + delta;
        if (n > 0) queuedWriteIds.set(id, n);
        else queuedWriteIds.delete(id);
    }

    // Annotations with an edit still to be recorded after the write for
    // `runningId` (if any): queued writes and edits the viewer has not
    // committed yet. That write records what the viewer holds when it runs,
    // so projecting stored state over these would lose the edit (#401).
    function newerEditIds(runningId) {
        const ids = new Set(uncommittedEdits.keys());
        queuedWriteIds.forEach(function (n, id) {
            if (n > (id === runningId ? 1 : 0)) ids.add(id);
        });
        return ids;
    }

    /**
     * Real execution serializer: enqueue the write function; do not start it
     * before the prior chain link settles.
     */
    function enqueueDurableAnnotationWrite(writeFn, annId) {
        const prior = runtime._annotationDurableWriteChain || Promise.resolve();
        const id = String(annId || '');
        countQueuedWrite(id, 1);
        renderSyncIndicator();
        function run() {
            return Promise.resolve()
                .then(writeFn)
                .finally(function () {
                    countQueuedWrite(id, -1);
                    if (stillLive()) renderSyncIndicator();
                });
        }
        const ran = prior.then(run, run);
        // Keep the chain pointer settled so a rejected write does not kill
        // later enqueues, while callers can still await `ran` for this write.
        runtime._annotationDurableWriteChain = ran.then(
            function () {},
            function () {}
        );
        return ran;
    }

    function acknowledgedPdfAnnotationBase(ackList, state, id) {
        if (typeof window.prksAcknowledgedPdfAnnotationBase === 'function') {
            return window.prksAcknowledgedPdfAnnotationBase(ackList, state, id);
        }
        return { annotation_id: id, present: false, revision: 0, annotation: null };
    }

    function rawViewerAnnotation(evt, id) {
        let raw = evt.annotation;
        if (!raw || typeof raw !== 'object') {
            return prksFindViewerAnnotation(liveAnnotationViewer(), id);
        }
        if (raw.raw && typeof raw.raw === 'object') return raw.raw;
        return raw;
    }

    function durableAnnotationWriteIntent(evt) {
        const annId = evt.annotationId || (evt.annotation && (
            evt.annotation.id || evt.annotation.uuid || evt.annotation.annotationId
        ));
        if (!annId && evt.kind !== 'delete') return null;
        const id = String(annId || '');
        function currentBase() {
            const ackList = (runtime.annotationCache && runtime.annotationCache.items) || [];
            const state = runtime.annotationState || null;
            const base = acknowledgedPdfAnnotationBase(ackList, state, id);
            if (evt.kind === 'delete') base.annotation_id = id;
            base.asset_id = window.prksPdfAssetOf(runtime);
            return base;
        }
        const captured = currentBase();
        // The store calls this again inside its write, after it has read the
        // outbox. An earlier save of this annotation can be acknowledged in
        // between (sync reconciles the runtime before it marks the row
        // acknowledged), and the base captured here would then send a stale
        // revision the server refuses with a 409 conflict. The newer base is
        // taken only when this device's own ACKs explain it: a catch-up
        // snapshot with another device's edit keeps the captured base, so
        // the server reports that conflict instead of losing the edit.
        function observe() {
            if (typeof window.prksPdfAnnotationBaseForWrite !== 'function') return captured;
            return window.prksPdfAnnotationBaseForWrite(runtime, id, captured, currentBase());
        }
        const observed = observe();
        if (evt.kind === 'delete') {
            return { id: id, desired: null, observed: observed, observe: observe };
        }
        const raw = rawViewerAnnotation(evt, id);
        if (!raw) return null;
        return {
            id: id,
            desired: { annotation_id: id, annotation: raw },
            observed: observed,
            observe: observe,
        };
    }

    function adoptDurableAnnotationCache() {
        // A local write leaves acknowledged state as it is, so keep the
        // acknowledged items the runtime holds now. Never put back the list
        // this write read before it was recorded: the sync engine can send
        // the operation and apply its ACK (or a catch-up snapshot) while the
        // write is still settling, and the older list would drop that
        // acknowledged annotation. The next projection would then take it
        // off the page, and a materialization would export bytes without it
        // under the newer claim (#1212).
        const cacheViewer = liveAnnotationViewer();
        window.prksBindPdfAnnotationDocument(runtime,
            cacheViewer && cacheViewer.getDocumentId ? cacheViewer.getDocumentId() : null, workId);
    }

    // Annotations whose edit failed to save locally: the comment the user
    // tried to save (null when the failure was not a comment edit), and
    // whether the annotation itself was never saved (a failed create). A
    // failure with no open popup draft is kept under '*'.
    // 'local_save_failed' (and the hasPendingSync() leave guard) clears only
    // once each of them has a recorded durable write carrying that comment:
    // another annotation's save, or a rollback's echo of the stored comment,
    // does not save this one's popup draft (#401). An unknown id is settled
    // by any recorded write.

    function annotationPopupOpenFor(id) {
        const popup = runtime.annotationPopup;
        return !!(popup && popup.open && String(popup.annId) === id);
    }

    function noteLocalSaveFailure(annId, expectedComment, created) {
        let id = annId ? String(annId) : '*';
        // The popup closed before the write failed (or a delete closed it):
        // no draft is left for this id to wait on, and the rollback restored
        // the viewer. Still say the edit was not saved, until the next
        // recorded write, as for an unknown id.
        if (id !== '*' && !created && !annotationPopupOpenFor(id)) id = '*';
        const prior = localSaveFailures.get(id);
        localSaveFailures.set(id, {
            comment: typeof expectedComment === 'string' ? expectedComment : null,
            created: !!(created || (prior && prior.created)),
        });
        syncState.lastError = 'local_save_failed';
    }

    // The user saves this annotation's comment again: that text is now the
    // draft a recorded write has to carry.
    function noteLocalSaveAttempt(annId, comment) {
        const failure = localSaveFailures.get(String(annId || ''));
        if (failure && typeof comment === 'string') failure.comment = comment;
    }

    function forgetLocalSaveFailureId(id) {
        if (!localSaveFailures.delete(id)) return false;
        if (localSaveFailures.size === 0 && syncState.lastError === 'local_save_failed') {
            syncState.lastError = '';
        }
        releaseHeldMaterialization();
        return true;
    }

    // The failed annotation's popup closed: its unsaved draft is gone. A
    // failed create is still unsaved on the page, so it stays.
    function forgetLocalSaveFailure(annId) {
        if (!annId) return false;
        const failure = localSaveFailures.get(String(annId));
        if (!failure || failure.created) return false;
        return forgetLocalSaveFailureId(String(annId));
    }

    // A failed annotation no longer in the viewer (a removed unsaved
    // highlight, a delete) has nothing left to protect (#401).
    function pruneLocalSaveFailuresGoneFromViewer() {
        const viewer = liveAnnotationViewer();
        if (!viewer || !localSaveFailures.size) return;
        const present = new Set();
        prksViewerAnnotationObjects(viewer).forEach(function (a) {
            const id = a && (a.id || a.uuid || a.annotationId || a._id);
            if (id != null) present.add(String(id));
        });
        Array.from(localSaveFailures.keys()).forEach(function (id) {
            if (id !== '*' && !present.has(id)) forgetLocalSaveFailureId(id);
        });
    }

    function settleLocalSaveFailure(annId, savedComment) {
        if (syncState.lastError !== 'local_save_failed') {
            localSaveFailures.clear();
            syncState.lastError = '';
            releaseHeldMaterialization();
            return;
        }
        const id = String(annId || '');
        const failure = localSaveFailures.get(id);
        if (failure && (failure.comment === null || failure.comment === savedComment)) {
            localSaveFailures.delete(id);
        }
        localSaveFailures.delete('*');
        if (localSaveFailures.size === 0) syncState.lastError = '';
        releaseHeldMaterialization();
    }

    // Whether acknowledged + pending state holds a row for this annotation.
    function hasEffectiveAnnotationRow(id) {
        const ackOnly = Array.isArray(runtime.annotationCache && runtime.annotationCache.items)
            ? runtime.annotationCache.items
            : [];
        const effective = typeof window.prksEffectiveWorkAnnotations === 'function'
            ? window.prksEffectiveWorkAnnotations(ackOnly, String(workId), window.prksPdfAssetOf(runtime))
            : ackOnly;
        return (effective || []).some(function (row) {
            const rowId = row && (row.id || row.uuid || row.annotationId);
            return rowId != null && String(rowId) === String(id);
        });
    }

    // Comment text a durable write carries, or null for a delete.
    function durableIntentComment(intent) {
        const ann = intent && intent.desired && intent.desired.annotation;
        return ann ? prksAnnotationCommentText(ann) : null;
    }

    async function rollbackFailedDurableAnnotation(annId, expectedComment, created, runningId) {
        if (!stillLive()) return;
        // A later edit of this annotation is queued or not yet committed
        // (e.g. a second Save while this one was writing). The rollback
        // leaves it in the viewer: its write records it, which settles this
        // failure (#401). Other annotations roll back as usual.
        const id = String(annId || '');
        const holdIds = newerEditIds(runningId);
        if (holdIds.has(id) && !created) {
            const live = prksFindViewerAnnotation(liveAnnotationViewer(), annId);
            if (uncommittedEdits.has(id)) expectedComment = uncommittedEdits.get(id).comment;
            else if (live) expectedComment = prksAnnotationCommentText(live);
        }
        noteLocalSaveFailure(annId, expectedComment, created);
        renderSyncIndicator();
        try {
            await restoreEffectiveViewerAnnotations({ holdIds: holdIds });
        } catch (_e2) {}
        if (!stillLive()) return;
        pruneLocalSaveFailuresGoneFromViewer();
        renderSyncIndicator();
    }

    function onAnnotationEvent(evt) {
        if (workerDestroyed()) return;
        if (!stillLive()) return;
        if (evt && evt.committed === true && evt.annotationId != null) {
            forgetUncommittedEdit(String(evt.annotationId));
        }
        if (!evt || evt.committed !== true) return;
        if (evt.kind !== 'create' && evt.kind !== 'update' && evt.kind !== 'delete') return;

        // Durable-first path (Slice E): commit local intent, then accept.
        // Viewer mutation is provisional until IDB succeeds; on failure, roll
        // the projection back to effective acknowledged+pending state.
        if (runtime.annotationMutationDurable &&
            typeof window.prksSavePdfAnnotationDurably === 'function') {
            void enqueueDurableAnnotationWrite(async function () {
                // Wait out materialization/projection gate if a race slipped
                // past the user-input lock; then commit durably. Not the
                // handoff: the pass it hands to drains this chain first.
                await prksWaitOutAnnotationMaterialization(runtime, { handoff: false });
                if (!stillLive()) return;
                const intent = durableAnnotationWriteIntent(evt);
                if (!intent) return;
                try {
                    const recorded = await window.prksSavePdfAnnotationDurably(
                        String(workId),
                        intent.desired,
                        intent.observe
                    );
                    if (!stillLive()) return;
                    adoptDurableAnnotationCache();
                    // Annotations with a later edit still to be recorded (e.g.
                    // a second Save while this one was writing) keep the
                    // viewer's newer value for that write to read (#401).
                    // The edit is recorded: a failed projection is no failed save.
                    await restoreEffectiveViewerAnnotations({
                        holdIds: newerEditIds(intent.id),
                    }).catch(function () { return false; });
                    syncState.localMutationSeen = true;
                    // A write that recorded nothing only shows the viewer
                    // already matches stored state — e.g. the commit echo of a
                    // rollback, which EmbedPDF emits after reconcile ended. It
                    // is not proof that the failed edit was saved (#401).
                    pruneLocalSaveFailuresGoneFromViewer();
                    if (recorded) {
                        settleLocalSaveFailure(intent.id, durableIntentComment(intent));
                    } else if (syncState.lastError !== 'local_save_failed') {
                        syncState.lastError = '';
                    }
                    renderSyncIndicator();
                    // Do NOT materialize PDF bytes here. Materialization runs
                    // only after semantic ACK of an acknowledged generation.
                } catch (_err) {
                    // A failed create has no stored row: any recorded write
                    // for it saves the highlight, whatever its comment. An
                    // edit of an annotation only the imported PDF holds is a
                    // create too, and no rollback can take it off the page.
                    // One with a pending (unacknowledged) row is an edit: the
                    // rollback restores that row.
                    const created = evt.kind === 'create' || !!(
                        intent.desired && !(intent.observed && intent.observed.present) &&
                        !hasEffectiveAnnotationRow(intent.id)
                    );
                    await rollbackFailedDurableAnnotation(
                        intent.id,
                        created ? null : durableIntentComment(intent),
                        created,
                        intent.id
                    );
                }
            }, evt.annotationId || (evt.annotation && (
                evt.annotation.id || evt.annotation.uuid || evt.annotation.annotationId
            )));
            return;
        }
    }

    return {
        onAnnotationEvent,
        newerEditIds,
        localEditUnrecorded,
        holdsUnsavedAnnotation: viewerHoldsUnsavedAnnotation,
        whenAnnotationEditRecorded,
        // The viewer refused an edit that the popup or the drawer asked for.
        reportEditNotSaved(annId, comment) {
            forgetUncommittedEdit(String(annId || ''));
            if (runtime.annotationMutationDurable) {
                // Same outcome as a failed durable write: error status and
                // the viewer back on acknowledged + pending state.
                void rollbackFailedDurableAnnotation(annId, comment);
                return;
            }
            if (!stillLive()) return;
            noteLocalSaveFailure(annId, comment);
            renderSyncIndicator();
        },
        // A failed create has no stored row: no Passage can name it yet.
        annotationUnsaved(annId) {
            const failure = localSaveFailures.get(String(annId || ''));
            return !!(failure && failure.created);
        },
        noteEditAttempt(annId, comment) {
            noteLocalSaveAttempt(annId, comment);
            // An update to the comment it already has commits nothing.
            const live = prksFindViewerAnnotation(liveAnnotationViewer(), annId);
            if (annId && (!live || prksAnnotationCommentText(live) !== comment)) {
                noteUncommittedEdit(String(annId), comment);
            }
        },
        popupClosed(annId) {
            if (!stillLive()) return;
            if (forgetLocalSaveFailure(annId)) renderSyncIndicator();
        },
    };
}
