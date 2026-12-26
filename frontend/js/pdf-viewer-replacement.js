/**
 * Moves one PDF runtime's viewer to a new managed path without restarting
 * annotation persistence. After a copy-on-write retarget the viewer is
 * remounted on the Work's exclusive path; markup stays locked until the
 * live viewer is bound to it. When the new key holds this viewer's own
 * export, the viewer stays mounted and is only rebound. A document replaced
 * elsewhere is read and mounted in its place. works-pdf.js
 * builds the viewer and binds its labels, Passages and search.
 */

import {
    prksCacheManagedPdfBytes,
    prksManagedPdfApiPath,
    prksReadManagedPdfBytes,
    prksViewerBoundToManagedPath,
} from '/js/pdf-managed-write.js';

export function createPdfViewerReplacement(deps) {
    const runtime = deps.runtime;
    const stillLive = deps.stillLive;
    const liveAnnotationViewer = deps.liveViewer;

    function viewerBoundToManagedPath(path) {
        return prksViewerBoundToManagedPath(runtime, path);
    }

    // A remount or retry serves the Work's current managed path only. A newer
    // export may move that path while it waits; the newer target owns the
    // lock, the pending path and the retries from then on.
    const SUPERSEDED = 'superseded';

    // The runtime outlives a setup. A retry flag set by an earlier setup's
    // timer must not stop this setup from arming its own, and that setup's
    // spent attempts are not this one's.
    const retryOwner = {};
    let retryAttempts = 0;
    // A path whose cache seed has not succeeded. Its seed's own remount
    // follows; a failed seed fails the export, whose retry seeds again.
    let unseededPath = '';
    // The file of a document that replaced this one. The catch-up opens it
    // and retries, because only it knows when the old viewer can go.
    let replacedPath = '';

    function isCurrentTarget(path) {
        const want = prksManagedPdfApiPath(path);
        return !!want && !!runtime && want === prksManagedPdfApiPath(runtime.filePath);
    }

    function detachAnnotationViewer(oldViewer) {
        if (!oldViewer) return;
        try {
            if (typeof oldViewer.offAnnotationEvent === 'function') {
                oldViewer.offAnnotationEvent(deps.onAnnotationEvent);
            }
        } catch (_eOff) { /* best-effort */ }
        try {
            if (typeof oldViewer.destroy === 'function') {
                oldViewer.destroy();
            }
        } catch (_eDestroy) { /* best-effort */ }
        if (runtime && runtime.viewer === oldViewer) {
            runtime.viewer = null;
            runtime.viewerFilePath = '';
            runtime.viewerStoredExport = null;
        }
        deps.viewerDetached(oldViewer);
    }

    function lockViewerPendingCowRemount(path) {
        const pending = prksManagedPdfApiPath(path);
        if (runtime && pending) {
            runtime._cowRemountPendingPath = pending;
        }
        const live = liveAnnotationViewer();
        if (live && typeof live.setMutationEnabled === 'function') {
            try { live.setMutationEnabled(false); } catch (_eLock) { /* best-effort */ }
        }
        if (runtime) {
            runtime.annotationMutationAllowed = false;
            if (!runtime.annotationMutationReason ||
                String(runtime.annotationMutationReason).indexOf('cow_') !== 0) {
                runtime.annotationMutationReason = 'cow_remount_pending';
            }
        }
    }

    function scheduleCowViewerRemount(path) {
        if (!runtime || runtime._destroyed || !stillLive()) return;
        let want = prksManagedPdfApiPath(path);
        if (!want) return;
        lockViewerPendingCowRemount(want);
        if (runtime._cowRemountRetryScheduled === retryOwner) return;
        runtime._cowRemountRetryScheduled = retryOwner;
        const attempt = retryAttempts;
        if (attempt >= 5) {
            runtime._cowRemountRetryScheduled = false;
            return;
        }
        retryAttempts = attempt + 1;
        const delay = Math.min(400 * Math.max(1, attempt + 1), 4000);
        setTimeout(function () {
            if (runtime._cowRemountRetryScheduled === retryOwner) runtime._cowRemountRetryScheduled = false;
            if (!runtime || runtime._destroyed || !stillLive()) return;
            // A later lock may name a newer path than the one that scheduled
            // this timer; an export that rebound the viewer clears it.
            want = prksManagedPdfApiPath(runtime._cowRemountPendingPath);
            if (!want || !isCurrentTarget(want)) return;
            if (unseededPath === want) return;
            // Do NOT bail merely because a viewer exists — staging-first failure
            // keeps the old shared-URL viewer. Retry until the live viewer is
            // bound to the exclusive path.
            if (viewerBoundToManagedPath(want)) {
                retryAttempts = 0;
                runtime._cowRemountPendingPath = '';
                void Promise.resolve(deps.applyCapability()).catch(function () {});
                return;
            }
            if (replacedPath === want) return;
            void (async function () {
                const ok = await remountPdfViewerAfterCowRetarget(want);
                if (!stillLive() || ok === SUPERSEDED) return;
                if (ok) {
                    retryAttempts = 0;
                    runtime._cowRemountPendingPath = '';
                    try {
                        await deps.restoreEffective({ paintList: true });
                    } catch (_eRestore) { /* best-effort */ }
                    try {
                        await deps.applyCapability();
                    } catch (_eCap) { /* best-effort */ }
                    return;
                }
                lockViewerPendingCowRemount(want);
                scheduleCowViewerRemount(want);
            })();
        }, delay);
    }

    /**
     * After shared-PDF COW, the canonical Work path is exclusive. Rebind the
     * live viewer to that path without restarting annotation persistence
     * (do not bump viewerSetupToken). Create into a staging host first so a
     * failed remount keeps the previous viewer (mutation-disabled) instead of
     * leaving the runtime permanently viewer-less. `requireReady` throws
     * while the old viewer must stay. It runs right before each step that
     * drops what the user holds there: the popup, then the viewer.
     */
    async function remountPdfViewerAfterCowRetarget(newPath, requireReady) {
        const oldViewer = liveAnnotationViewer();
        const targetNode = deps.viewerHost();
        const keepLocked = !!(runtime && runtime._annotationMaterializing);
        const desiredMode = deps.desiredMode();

        function keepOldViewerMutationDisabled() {
            if (oldViewer && typeof oldViewer.setMutationEnabled === 'function') {
                try { oldViewer.setMutationEnabled(false); } catch (_eLock) { /* best-effort */ }
            }
        }

        if (!targetNode || !targetNode.parentNode) {
            keepOldViewerMutationDisabled();
            lockViewerPendingCowRemount(newPath);
            return false;
        }

        if (requireReady) requireReady();
        const staging = document.createElement('div');
        staging.setAttribute('data-prks-role', 'pdf-viewer-cow-staging');
        staging.hidden = true;
        if (targetNode.className) staging.className = targetNode.className;
        targetNode.parentNode.insertBefore(staging, targetNode.nextSibling);
        deps.closeAnnotationPopup();

        let newViewer = null;
        try {
            newViewer = await deps.createViewer(staging, newPath, desiredMode);
        } catch (_eRemount) {
            newViewer = null;
        }
        if (runtime && runtime._destroyed) {
            if (newViewer && typeof newViewer.destroy === 'function') {
                try { newViewer.destroy(); } catch (_e) {}
            }
            try { staging.remove(); } catch (_eSt) {}
            return false;
        }
        if (!isCurrentTarget(newPath)) {
            if (newViewer) {
                try { newViewer.destroy(); } catch (_eOld) {}
            }
            try { staging.remove(); } catch (_eStOld) {}
            return SUPERSEDED;
        }
        // Another remount, a rebind to the same key or a newer setup changed
        // the viewer while this one was created, whether or not the creation
        // failed: the live viewer stays unlocked, and this one goes.
        if (!stillLive() || liveAnnotationViewer() !== oldViewer || viewerBoundToManagedPath(newPath)) {
            if (newViewer) {
                try { newViewer.destroy(); } catch (_eLate) {}
            }
            try { staging.remove(); } catch (_eStLate) {}
            return stillLive() && viewerBoundToManagedPath(newPath);
        }
        if (!newViewer) {
            try { staging.remove(); } catch (_eSt2) {}
            keepOldViewerMutationDisabled();
            lockViewerPendingCowRemount(newPath);
            return false;
        }

        if (requireReady) {
            try {
                requireReady();
            } catch (notReady) {
                try { newViewer.destroy(); } catch (_eHeld) {}
                try { staging.remove(); } catch (_eStHeld) {}
                throw notReady;
            }
            deps.closeAnnotationPopup();
        }

        // Staging mount succeeded — only now detach the shared-URL viewer and
        // promote staging into the pdf-viewer slot (replaceWith keeps the
        // viewer rooted on the node it was created against).
        detachAnnotationViewer(oldViewer);
        staging.hidden = false;
        staging.setAttribute('data-prks-role', 'pdf-viewer');
        try {
            targetNode.replaceWith(staging);
        } catch (_eReplace) {
            try { staging.remove(); } catch (_eSt3) {}
            if (newViewer && typeof newViewer.destroy === 'function') {
                try { newViewer.destroy(); } catch (_eDestroyNew) {}
            }
            keepOldViewerMutationDisabled();
            lockViewerPendingCowRemount(newPath);
            return false;
        }

        // Rebind runtime.viewer; leave viewerSetupToken unchanged so
        // stillLive() / the installed persistence worker stay valid.
        // viewerFilePath marks this viewer as bound to the exclusive path —
        // distinct from "a viewer exists" (old shared viewer may still be live
        // until this point).
        deps.viewerMounted(newViewer);
        runtime.viewer = newViewer;
        deps.showDocument(newViewer, newPath);
        runtime.viewerFilePath = prksManagedPdfApiPath(newPath) || String(newPath || '');
        runtime.viewerStoredExport = null;
        runtime._cowRemountPendingPath = '';
        deps.attachSearch(newViewer, staging);
        const installedMode = keepLocked ? 'preview' : desiredMode;
        if (typeof newViewer.setMutationEnabled === 'function') {
            newViewer.setMutationEnabled(installedMode === 'work');
        }
        // The capability step compares this with the mode it resolves, so a
        // viewer mounted read-only during the lock is enabled afterwards.
        runtime.mode = installedMode;
        if (typeof newViewer.onAnnotationEvent === 'function') {
            newViewer.onAnnotationEvent(deps.onAnnotationEvent);
        }
        runtime._annotationEventHandler = deps.onAnnotationEvent;
        return true;
    }

    /**
     * The Work's bytes moved to a new storage key holding this viewer's own
     * export (PostgreSQL stores every write under a fresh immutable key). The
     * open document is unchanged, so the viewer stays mounted with its page,
     * zoom, scroll, search, selection and editor state: the canonical path
     * and the scoped cache move to the new key, and the viewer is recorded as
     * showing that key's document. The cache gets `storedBytes`, the key's
     * own bytes (prksStoredPdfBytes), which may be a linearized copy of the
     * export. A document actually replaced elsewhere does not come through
     * here (its bytes are not this export) and remounts.
     */
    async function rebindViewerToStoredExport(newPath, storedBytes, exportViewer) {
        const path = prksManagedPdfApiPath(newPath);
        if (!path || !exportViewer || liveAnnotationViewer() !== exportViewer) return false;
        // Seed the cache first; a failed put stays retryable (the claim is
        // kept) and leaves the runtime on the previous key.
        const seeded = await prksCacheManagedPdfBytes(path, storedBytes);
        if (!seeded) throw new Error('PDF cache update failed');
        if (!stillLive() || liveAnnotationViewer() !== exportViewer) return false;
        runtime.filePath = path;
        if (runtime.work && typeof runtime.work === 'object') {
            runtime.work.file_path = path;
        }
        runtime.viewerStoredExport = { viewer: exportViewer, path: path };
        runtime._cowRemountPendingPath = '';
        if (unseededPath === path) unseededPath = '';
        retryAttempts = 0;
        return true;
    }

    async function applyCowPdfRetarget(newPath, buffer, { requireReady, cacheOptional } = {}) {
        const path = prksManagedPdfApiPath(newPath);
        if (!path) return false;
        const prev = prksManagedPdfApiPath(runtime && runtime.filePath);
        if (path === prev) {
            // Path already applied (e.g. error-path then success-path). Bail
            // only when the live viewer is already bound to that exclusive
            // path — a surviving shared-URL viewer must still remount.
            if (viewerBoundToManagedPath(path)) return false;
        } else {
            runtime.filePath = path;
            if (runtime.work && typeof runtime.work === 'object') {
                runtime.work.file_path = path;
            }
        }
        // Seed Cache Storage under the canonical key before offline capability
        // may re-resolve. A failed put must stay retryable: do not remount
        // over a cache that still holds the previous generation. The key of a
        // replaced document never held another file, so its cache is optional.
        lockViewerPendingCowRemount(path);
        unseededPath = path;
        const seeded = await prksCacheManagedPdfBytes(path, buffer);
        if (!seeded && !cacheOptional) throw new Error('PDF cache update failed');
        if (unseededPath === path) unseededPath = '';
        // Retries that waited for the seed are not spent on its remount.
        retryAttempts = 0;
        if (!stillLive() || !isCurrentTarget(path)) return false;
        const remounted = await remountPdfViewerAfterCowRetarget(path, requireReady);
        if (remounted === SUPERSEDED) return false;
        if (!remounted) {
            scheduleCowViewerRemount(path);
            throw new Error('PDF_COW_REMOUNT_FAILED');
        }
        retryAttempts = 0;
        runtime._cowRemountPendingPath = '';
        return true;
    }

    /**
     * Opens the document that replaced the one this viewer shows. Throws
     * when it does not open: the old viewer stays, locked. `requireReady`
     * throws while the old viewer must stay; it runs again after each wait.
     */
    async function openReplacedDocument(newPath, requireReady) {
        const path = prksManagedPdfApiPath(newPath);
        if (!path) throw new Error('PDF_REPLACED_WITHOUT_FILE');
        requireReady();
        replacedPath = path;
        if (isCurrentTarget(path) && unseededPath !== path) {
            const remounted = viewerBoundToManagedPath(path) ||
                await remountPdfViewerAfterCowRetarget(path, requireReady);
            if (remounted !== true) throw new Error('PDF_COW_REMOUNT_FAILED');
            return;
        }
        const bytes = await prksReadManagedPdfBytes(path);
        if (!stillLive()) return;
        requireReady();
        await applyCowPdfRetarget(path, bytes, { requireReady, cacheOptional: true });
    }

    return {
        openDocument: openReplacedDocument,
        lockPendingRemount: lockViewerPendingCowRemount,
        scheduleRemount: scheduleCowViewerRemount,
        rebindToStoredExport: rebindViewerToStoredExport,
        replaceViewer: applyCowPdfRetarget,
    };
}
