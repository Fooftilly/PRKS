/**
 * PDF annotation durable state: pending overlay, effective list, sync handler.
 *
 * Mirrors `backend/domain/annotations/rules.py`. One annotation = one revisioned
 * aggregate under a Work. PDF bytes are never part of this protocol.
 */
(function (root) {
    'use strict';
    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./sync-reconcile.js') : null);

    const OPERATIONS = Object.freeze([
        'CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION',
    ]);

    const ID_KEYS = ['id', 'uuid', 'annotationId', '_id', 'annotation_id', 'ID'];
    const TYPE_KEYS = ['type', 'annotationType', 'subtype', 'subType', 'Subtype'];
    const CONTENT_KEYS = ['contents', 'content', 'comment', 'text', 'body'];
    const PAGE_KEYS = ['pageIndex', 'page', 'pageNumber', 'page_index'];
    const STRIP = new Set(ID_KEYS.concat(TYPE_KEYS, CONTENT_KEYS, PAGE_KEYS, ['color', 'work_id']));
    // Keep in line with _FIDELITY_GEOMETRY_KEYS (backend/pdf/pdf_annotations.py).
    const FIDELITY_KEYS = [
        'rect', 'segmentRects', 'inkList', 'vertices',
        'strokeColor', 'opacity', 'blendMode', 'custom',
        'strokeWidth', 'linePoints', 'lineEndings',
    ];

    function firstText(item, keys) {
        for (let i = 0; i < keys.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(item, keys[i])) continue;
            const value = item[keys[i]];
            if (value == null || typeof value === 'boolean' || typeof value === 'object') continue;
            if (typeof value === 'string' && !value) continue;
            return String(value);
        }
        return '';
    }

    function canonicalId(item) {
        for (let i = 0; i < ID_KEYS.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(item, ID_KEYS[i])) continue;
            const value = item[ID_KEYS[i]];
            if (value == null || typeof value === 'boolean' || typeof value === 'object') continue;
            const text = String(value).trim();
            if (text) return text;
        }
        return '';
    }

    function canonicalType(item) {
        for (let i = 0; i < TYPE_KEYS.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(item, TYPE_KEYS[i])) continue;
            const value = item[TYPE_KEYS[i]];
            if (value == null || typeof value === 'boolean' || typeof value === 'object') continue;
            if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
            const text = String(value).trim();
            if (text) return text;
        }
        return '';
    }

    function canonicalPage(item) {
        for (let i = 0; i < PAGE_KEYS.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(item, PAGE_KEYS[i])) continue;
            const value = item[PAGE_KEYS[i]];
            if (value == null || value === '') return null;
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || Math.trunc(n) !== n) return null;
            return n;
        }
        return null;
    }

    function normalizePdfAnnotation(item) {
        if (!item || typeof item !== 'object') return null;
        const id = canonicalId(item);
        if (!id) return null;
        const geometry = {};
        Object.keys(item).forEach(function (key) {
            // Geometry keys are member text; `__proto__` would replace this object's prototype.
            if (STRIP.has(key) || key === '__proto__') return;
            geometry[key] = item[key];
        });
        return {
            id: id,
            type: canonicalType(item),
            content: firstText(item, CONTENT_KEYS),
            page_index: canonicalPage(item),
            color: item.color == null ? '' : String(item.color),
            geometry: geometry,
        };
    }

    function semanticView(item) {
        const n = normalizePdfAnnotation(item);
        if (!n) return null;
        const view = {
            id: n.id,
            type: n.type,
            content: n.content,
            page_index: n.page_index,
            color: n.color,
        };
        FIDELITY_KEYS.forEach(function (key) {
            // Text markup has no stroke: the engine reports a width that no write sets.
            if (key === 'strokeWidth' && n.geometry.segmentRects && n.geometry.segmentRects.length) return;
            if (Object.prototype.hasOwnProperty.call(n.geometry, key)) {
                view[key] = n.geometry[key];
            }
        });
        return view;
    }

    function annotationsSemanticallyEqual(left, right) {
        return JSON.stringify(semanticView(left)) === JSON.stringify(semanticView(right));
    }

    function roundTripAnnotation(item) {
        const n = normalizePdfAnnotation(item);
        if (!n) return null;
        const out = {
            id: n.id,
            type: /^\d+$/.test(n.type) ? parseInt(n.type, 10) : n.type,
            contents: n.content,
            pageIndex: n.page_index,
            color: n.color,
        };
        Object.keys(n.geometry).forEach(function (key) {
            if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = n.geometry[key];
        });
        return out;
    }

    const MARKUP_TYPES = ['9', '10', '11', '12', 'highlight', 'underline', 'squiggly', 'strike', 'strikeout'];

    /**
     * What `GET /api/highlights` tells of an annotation, but for its text; null
     * for one that marks no text. `place` is equal where the marked text is.
     * Keep in line with `prks.marked_rects`.
     */
    function highlightFields(item) {
        const n = normalizePdfAnnotation(item);
        if (!n) return null;
        const { segmentRects, rect, custom } = n.geometry;
        let marked = null;
        if (Array.isArray(segmentRects) && segmentRects.length) marked = segmentRects;
        else if (rect && MARKUP_TYPES.includes(n.type.toLowerCase())) marked = [rect];
        // A book has no rectangles: its words stand between two signs of a section.
        else if (custom && custom.place && typeof custom.place === 'object') marked = [custom.place.start, custom.place.end];
        if (!marked || n.page_index === null) return null;
        return {
            id: n.id, comment: n.content, color: n.color,
            meaning: custom && typeof custom.prksMeaning === 'string' ? custom.prksMeaning : '',
            place: JSON.stringify([n.page_index, marked]),
        };
    }

    function scopeKey(workId, annotationId) {
        return JSON.stringify([workId, annotationId]);
    }

    function pdfAnnotationOperations(rows, workId) {
        return (rows || []).filter(function (op) {
            return op && OPERATIONS.indexOf(op.operation) !== -1 &&
                op.entity_type === 'work' && op.entity_id === workId &&
                op.status !== 'acknowledged';
        });
    }

    let pendingByScope = new Map();
    let pendingGeneration = 0;

    function setPending(rows) {
        const ranked = (rows || []).filter(function (op) {
            return op && OPERATIONS.indexOf(op.operation) !== -1 &&
                op.entity_type === 'work' && op.status !== 'acknowledged';
        }).slice().sort(function (a, b) {
            return (a.sequence || 0) - (b.sequence || 0);
        });
        const next = new Map();
        ranked.forEach(function (op) {
            const annotationId = op.payload && op.payload.annotation_id;
            if (!annotationId) return;
            /* Highest sequence wins when SENT + successor share a scope. */
            next.set(scopeKey(op.entity_id, annotationId) + ':' + (op.payload.asset_id || ''), {
                work_id: op.entity_id,
                annotation_id: annotationId,
                asset_id: op.payload.asset_id || '',
                operation: op.operation,
                present: op.operation !== 'DELETE_PDF_ANNOTATION',
                annotation: op.operation === 'DELETE_PDF_ANNOTATION'
                    ? null
                    : (op.payload && op.payload.annotation) || null,
                sequence: op.sequence || 0,
                status: op.status,
            });
        });
        pendingByScope = next;
        pendingGeneration += 1;
        return pendingGeneration;
    }

    /* Resolves null when the queue could not be read: the overlay then keeps
     * its last rows, which may hold an operation that is gone. */
    async function refreshPending() {
        if (!root.prksSync) return [];
        let rows;
        try {
            rows = await root.prksSync.store.listOperations();
        } catch (_e) {
            return null;
        }
        setPending(rows);
        return rows;
    }

    /**
     * Acknowledged list + pending intents = effective annotations.
     * Never mutates the acknowledged array. `assetId`: the PDF that shows them;
     * an intent for another file of the Work is not laid over it.
     */
    function effectiveWorkAnnotations(list, workId, assetId) {
        const base = Array.isArray(list) ? list.slice() : [];
        if (!workId || !pendingByScope.size) return base;
        const byId = new Map();
        base.forEach(function (item) {
            const id = canonicalId(item);
            if (id) byId.set(id, item);
        });
        pendingByScope.forEach(function (entry) {
            if (entry.work_id !== workId || otherFile(entry.asset_id, assetId)) return;
            if (!entry.present) {
                byId.delete(entry.annotation_id);
                return;
            }
            if (entry.annotation) byId.set(entry.annotation_id, entry.annotation);
        });
        return Array.from(byId.values());
    }

    function revisionFromState(state, annotationId) {
        if (!state || typeof state !== 'object') return 0;
        const rows = Array.isArray(state.annotations) ? state.annotations : [];
        for (let i = 0; i < rows.length; i++) {
            if (rows[i] && rows[i].annotation_id === annotationId) {
                const rev = rows[i].revision;
                return Number.isSafeInteger(rev) && rev >= 0 ? rev : 0;
            }
        }
        if (state.known_absent && Number.isSafeInteger(state.known_absent[annotationId])) {
            return state.known_absent[annotationId];
        }
        return 0;
    }

    function acknowledgedBase(list, state, annotationId) {
        const rows = Array.isArray(list) ? list : [];
        let found = null;
        for (let i = 0; i < rows.length; i++) {
            if (canonicalId(rows[i]) === annotationId) {
                found = rows[i];
                break;
            }
        }
        return {
            annotation_id: annotationId,
            present: !!found,
            revision: revisionFromState(state, annotationId),
            annotation: found,
        };
    }

    function pdfAnnotationBaseUnavailable() {
        return {
            code: 'base_unavailable',
            message: root.prksI18n.t('sync.annotationNoBase'),
        };
    }

    /** A managed PDF's Asset content URL, content version included (#1427). */
    function managedPdfPath(filePath) {
        const raw = String(filePath || '').split('#')[0].trim();
        return /^\/api\/assets\/AS-[0-9A-Za-z-]+\/content(?:\?v=[0-9a-f]{1,64})?$/.test(raw) ? raw : '';
    }

    /** The Asset that the reader shows, or ''. */
    function pdfAssetOf(runtime) {
        const path = managedPdfPath(runtime && runtime.filePath);
        return path ? path.split('/')[3] : '';
    }

    function otherFile(named, shown) {
        return !!named && !!shown && named !== shown;
    }

    /** Whether the operation is for another file of the Work than the one that the reader shows. */
    function ofOtherFile(op, runtime) {
        return !!(op && op.payload) && otherFile(op.payload.asset_id, pdfAssetOf(runtime));
    }

    async function hasCachedManagedPdf(filePath) {
        const path = managedPdfPath(filePath);
        if (!path) return false;
        if (typeof root.caches === 'undefined' || !root.caches || typeof root.caches.open !== 'function') {
            return false;
        }
        try {
            const cacheName = typeof root.prksOfflinePdfCacheName === 'function'
                ? await root.prksOfflinePdfCacheName()
                : null;
            if (!cacheName) return false;
            const cache = await root.caches.open(cacheName);
            const match = await cache.match(path);
            return !!match;
        } catch (_e) {
            return false;
        }
    }

    async function durableStoreWritable() {
        if (!root.prksSync || !root.prksSync.store) return false;
        if (typeof root.prksSync.store.isAvailable !== 'function') return false;
        try {
            return !!(await root.prksSync.store.isAvailable());
        } catch (_e) {
            return false;
        }
    }

    function isAnnotationsStateShape(state) {
        return !!(state && typeof state === 'object' && Array.isArray(state.annotations));
    }

    /**
     * Coherent acknowledged snapshot: annotation values + revisions (+ optional
     * materialization gens) from one canonical moment. Never treat a bare list
     * as a safe base.
     */
    function isAnnotationsSnapshotShape(snap) {
        return !!(snap && typeof snap === 'object' &&
            Array.isArray(snap.items) &&
            Array.isArray(snap.annotations) &&
            snap.known_absent && typeof snap.known_absent === 'object');
    }

    function snapshotToState(snap) {
        if (!isAnnotationsSnapshotShape(snap)) return null;
        return {
            work_id: snap.work_id,
            annotations: snap.annotations,
            known_absent: snap.known_absent || {},
        };
    }

    /**
     * An edit is measured from the values and revisions this reader holds. A
     * snapshot that is only in the cache is no base: each existing annotation
     * would look new.
     */
    function holdsAnnotationBase(runtime) {
        return !!runtime && runtime.annotationBaseReady === true &&
            isAnnotationsStateShape(runtime.annotationState) &&
            !!runtime.annotationCache && Array.isArray(runtime.annotationCache.items);
    }

    /**
     * Offline annotation mutation capability (Slice E).
     * Connectivity alone must not decide; need PDF bytes + base + durable store.
     * online_awaiting_base must NOT expose a mutation-capable viewer — hydrate
     * first, install the durable bridge, then enable mutations.
     */
    async function resolvePdfAnnotationMutationCapability(work, runtime) {
        const capability = await resolveReadableCapability(work, runtime);
        // Checked after every await: the viewer can report its failed read meanwhile.
        if (capability.reason !== 'work_pending_delete' && runtime && runtime.viewer &&
            runtime.unreadableAnnotationViewer === runtime.viewer) {
            return { mode: 'preview', durable: false, reason: 'annotations_unreadable' };
        }
        return capability;
    }

    async function resolveReadableCapability(work, runtime) {
        const workId = work && work.id ? String(work.id) : (runtime && runtime.workId) || '';
        const filePath = (work && work.file_path) || (runtime && runtime.filePath) || '';
        const online = typeof root.prksOfflineRuntimeState === 'function'
            ? root.prksOfflineRuntimeState() === 'online'
            : true;

        if (workId && typeof root.prksIsLivePendingWorkDeletion === 'function' &&
            root.prksIsLivePendingWorkDeletion(workId)) {
            return { mode: 'preview', durable: false, reason: 'work_pending_delete' };
        }
        if (workId && typeof root.prksResolveWorkLifecycle === 'function') {
            try {
                const life = await root.prksResolveWorkLifecycle(workId);
                if (life === 'delete') {
                    return { mode: 'preview', durable: false, reason: 'work_pending_delete' };
                }
            } catch (_e) { /* best-effort */ }
        }

        // Every annotation save goes through the durable queue: without it
        // markup is read-only. Online, the saved annotations still load.
        const readOnly = typeof root.prksLibraryReadOnly === 'function' && root.prksLibraryReadOnly();
        const storeWritable = await durableStoreWritable();
        if (readOnly || !storeWritable) {
            const offlineReason = storeWritable ? 'offline_read_only' : 'durable_unavailable';
            return { mode: 'preview', durable: false, reason: online ? 'online_read_only' : offlineReason };
        }
        if (online) {
            if (!holdsAnnotationBase(runtime)) {
                // Durable store is up, but coherent snapshot is missing — never
                // invent base_revision 0, and never enable mutation yet.
                return { mode: 'preview', durable: false, reason: 'online_awaiting_base' };
            }
            if (runtime && runtime.annotationDurableBridgeReady !== true) {
                return { mode: 'preview', durable: true, reason: 'online_awaiting_bridge' };
            }
            return { mode: 'work', durable: true, reason: 'online_durable' };
        }
        if (!(await hasCachedManagedPdf(filePath))) {
            return { mode: 'preview', durable: false, reason: 'pdf_bytes_unavailable' };
        }
        if (!holdsAnnotationBase(runtime)) {
            const cached = await loadAcknowledgedAnnotationSnapshot(workId);
            return { mode: 'preview', durable: false, reason: cached ? 'offline_awaiting_base' : 'annotation_base_unavailable' };
        }
        if (runtime && runtime.annotationDurableBridgeReady !== true) {
            return { mode: 'preview', durable: true, reason: 'offline_awaiting_bridge' };
        }
        return { mode: 'work', durable: true, reason: 'offline_durable' };
    }

    /* `mark`: prksOfflineReadMark() taken before the server read of a
     * snapshot; without it the cache takes the snapshot only where no write
     * fenced it. */
    async function publishAcknowledgedAnnotations(workId, snapshotOrList, maybeState, mark) {
        if (!workId || typeof root.prksOfflineCacheServerEntity !== 'function') return;
        try {
            let snap = null;
            if (isAnnotationsSnapshotShape(snapshotOrList)) {
                snap = snapshotOrList;
            } else if (Array.isArray(snapshotOrList) && isAnnotationsStateShape(maybeState)) {
                snap = {
                    work_id: workId,
                    items: snapshotOrList,
                    annotations: maybeState.annotations,
                    known_absent: maybeState.known_absent || {},
                    canonical_annotation_set_revision:
                        Number.isSafeInteger(maybeState.canonical_annotation_set_revision)
                            ? maybeState.canonical_annotation_set_revision
                            : undefined,
                    materialized_pdf_annotation_revision:
                        Number.isSafeInteger(maybeState.materialized_pdf_annotation_revision)
                            ? maybeState.materialized_pdf_annotation_revision
                            : undefined,
                };
            }
            if (snap) {
                await root.prksOfflineCacheServerEntity('work-annotations-snapshot', workId, snap, mark || null);
            }
        } catch (_e) { /* disposable cache best-effort */ }
    }

    async function loadAcknowledgedAnnotationSnapshot(workId) {
        if (!workId) return null;
        if (typeof root.prksOfflinePeekEntity === 'function') {
            try {
                const snap = await root.prksOfflinePeekEntity('work-annotations-snapshot', workId);
                if (isAnnotationsSnapshotShape(snap)) return snap;
            } catch (_e) { /* fall through */ }
        }
        return null;
    }

    async function loadAcknowledgedAnnotationState(workId) {
        const snap = await loadAcknowledgedAnnotationSnapshot(workId);
        return snapshotToState(snap);
    }

    async function workHasUnresolvedPdfAnnotationOps(workId) {
        if (!workId || !root.prksSync || !root.prksSync.store ||
            typeof root.prksSync.store.listOperations !== 'function') {
            return false;
        }
        try {
            const rows = await root.prksSync.store.listOperations();
            return (rows || []).some(function (op) {
                return op && OPERATIONS.indexOf(op.operation) !== -1 &&
                    op.entity_type === 'work' &&
                    String(op.entity_id) === String(workId) &&
                    op.status !== 'acknowledged';
            });
        } catch (_e) {
            return true;
        }
    }

    async function savePdfAnnotationDurably(workId, desired, observed) {
        if (!root.prksSync || !root.prksSync.store ||
            typeof root.prksSync.store.savePdfAnnotation !== 'function') {
            throw pdfAnnotationBaseUnavailable();
        }
        const before = await workOperationIds(workId);
        const row = await root.prksSync.store.savePdfAnnotation(workId, desired, observed);
        const after = operationIdsOf(await refreshPending(), workId);
        // A save that recorded and removed nothing (such as the viewer's
        // commit echo after a projection) notifies nobody: each notice starts
        // a catch-up that locks the markup tools.
        if (row === null && before !== null && before === after) return row;
        // Same wake path as every other durable family: changed() emits + wake().
        // There is no prksSync.kick(); a no-op here strands the row until focus.
        if (root.prksSync && typeof root.prksSync.changed === 'function') {
            try { root.prksSync.changed(); } catch (_e) { /* best-effort */ }
        }
        return row;
    }

    function operationIdsOf(rows, workId) {
        if (!Array.isArray(rows)) return null;
        return rows.filter(function (op) {
            return op && OPERATIONS.indexOf(op.operation) !== -1 &&
                op.entity_type === 'work' && String(op.entity_id) === String(workId);
        }).map(function (op) { return String(op.op_id); }).sort().join(' ');
    }

    async function workOperationIds(workId) {
        try {
            return operationIdsOf(await root.prksSync.store.listOperations(), workId);
        } catch (_e) {
            return null;
        }
    }

    /**
     * Acknowledged annotation state on a runtime only moves forward (#1212).
     *
     * The server's canonical annotation set revision orders every ACK and
     * every `/annotations-snapshot`. A runtime records the newest revision an
     * applied ACK carried and the revision of the snapshot it holds, so a
     * snapshot read before an ACK the page already applied, or an ACK that a
     * newer snapshot already contains, can never put older state back. Older
     * state would drop or revert an acknowledged annotation while the pending
     * overlay no longer holds it, and the projection would take it off the
     * page.
     */
    /**
     * @typedef {object} PrksPdfAnnotationRevisions
     * @property {number|null} snapshot Set revision of the snapshot the runtime holds.
     * @property {number|null} ack Highest set revision an applied ACK carried.
     * @property {number|null} coherent Set revision the cached list is known to equal.
     * @property {number|null} materialized Set revision the managed PDF holds.
     * @property {number|null} claim Set revision the next PDF export must write.
     * @property {string} asset The Asset these revisions count the changes of, or ''.
     */

    function startRevisions(runtime, asset, exports) {
        runtime.annotationRevisions = {
            snapshot: null, ack: null, coherent: null, materialized: null, claim: null, missing: [],
            exports, asset,
        };
        return runtime.annotationRevisions;
    }

    /** @returns {PrksPdfAnnotationRevisions} */
    function revisionsOf(runtime) {
        return runtime.annotationRevisions || startRevisions(runtime, '', 0);
    }

    function isSetRevision(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    function above(value, floor) {
        return isSetRevision(value) && isSetRevision(floor) && value > floor;
    }

    function snapshotPredatesRuntime(runtime, setRevision, snap, fence) {
        if (!runtime || !isSetRevision(setRevision)) return false;
        const held = revisionsOf(runtime);
        // Each Asset counts its own changes: only the order of the reads tells which file is the newer one.
        if (otherFile(pdfAssetOf({ filePath: snap && snap.file_path }), held.asset)) {
            return isSetRevision(fence) && fence !== held.exports;
        }
        return above(held.ack, setRevision) || above(held.snapshot, setRevision);
    }

    /** Taken before a snapshot request and passed to noteSnapshot with its answer. */
    function exportFence(runtime) {
        return revisionsOf(runtime).exports;
    }

    function noteSnapshot(runtime, snap, fence) {
        let held = revisionsOf(runtime);
        const asset = pdfAssetOf({ filePath: snap && snap.file_path });
        if (otherFile(asset, held.asset)) {
            held = startRevisions(runtime, asset, held.exports + 1);
            fence = held.exports;
        } else if (asset) held.asset = asset;
        const canonical = snap && snap.canonical_annotation_set_revision;
        const materialized = snap && snap.materialized_pdf_annotation_revision;
        if (isSetRevision(canonical)) {
            held.snapshot = canonical;
            held.coherent = canonical;
        }
        // The claim stays: this page's export can be committed on the server
        // and still owe the local cache and path install.
        // A late answer must not replace the list a newer export recorded;
        // a replacement lowers the revision but raises the set past it.
        const older = above(held.materialized, materialized) && !above(canonical, held.materialized);
        // Several files can hold one revision. An export settled while this
        // answer was read can be newer than the file the answer names; only
        // a later set proves the answer newer.
        const overtaken = isSetRevision(fence) && fence !== held.exports && !above(canonical, held.materialized);
        if (isSetRevision(materialized) && !older && !overtaken) {
            held.materialized = materialized;
            held.missing = missingIds(snap.pdf_missing_annotation_ids);
        }
    }

    function missingIds(value) {
        return Array.isArray(value) ? value.filter(function (id) { return typeof id === 'string' && id; }) : [];
    }

    /** The annotations the stored PDF lacks, when it holds the runtime's whole acknowledged set. */
    function missingFromPdf(runtime) {
        const held = revisionsOf(runtime);
        if (!isSetRevision(held.materialized) || above(held.coherent, held.materialized)) return [];
        return held.missing.slice();
    }

    function ackPredatesRuntimeSnapshot(runtime, setRevision) {
        return !!runtime && isSetRevision(setRevision) && above(revisionsOf(runtime).snapshot, setRevision);
    }

    /**
     * An ACK patches one annotation. It advances the coherent set revision
     * only when it holds the next set change (prev + 1) and changed
     * something: a gap means another device changed an annotation this list
     * does not hold yet. A full snapshot closes the gap.
     */
    function noteAckSetRevision(runtime, data) {
        const next = data.canonical_annotation_set_revision;
        if (!isSetRevision(next)) return;
        const held = revisionsOf(runtime);
        if (!above(held.ack, next)) held.ack = next;
        held.coherent = reconcileCore.annotationSetAfterAck(held.coherent, data);
    }

    function noteSetReplaced(runtime, setRevision) {
        if (isSetRevision(setRevision)) revisionsOf(runtime).coherent = setRevision;
    }

    /** The managed PDF holds an older annotation set than the cached list. */
    function pdfBytesBehind(runtime) {
        const held = revisionsOf(runtime);
        return above(held.coherent, held.materialized);
    }

    /** Claim an export of the coherent set when the PDF is behind it; whether a claim is held. */
    function claimExport(runtime) {
        const held = revisionsOf(runtime);
        if (pdfBytesBehind(runtime)) held.claim = held.coherent;
        return isSetRevision(held.claim);
    }

    function exportClaim(runtime) {
        const claim = revisionsOf(runtime).claim;
        return isSetRevision(claim) ? claim : null;
    }

    /** An ACK or snapshot already holds a set change after ``claimed``: the server would refuse it. */
    function claimSuperseded(runtime, claimed) {
        const held = revisionsOf(runtime);
        return above(held.ack, claimed) || above(held.snapshot, claimed);
    }

    /** The PDF now holds ``claimed``. A newer claim stays. */
    /** The server stored the export of ``claimed``, less the annotations ``missing`` names. */
    function settleExport(runtime, claimed, missing) {
        const held = revisionsOf(runtime);
        if (held.claim === claimed) held.claim = null;
        if (!above(held.materialized, claimed)) {
            held.materialized = claimed;
            held.missing = missingIds(missing);
            held.exports += 1;
        }
    }

    /** Forget ``claimed`` (the server refused it as stale). A newer claim stays. */
    function dropExportClaim(runtime, claimed) {
        const held = revisionsOf(runtime);
        if (held.claim === claimed) held.claim = null;
    }

    /** Whether an ACK is older than what the runtime holds for its annotation. */
    function ackPredatesRuntimeAnnotation(runtime, data) {
        const state = runtime && runtime.annotationState;
        const held = state && typeof state === 'object'
            ? reconcileCore.heldAnnotation(state, String(data.annotation_id)) : null;
        return reconcileCore.annotationAckSuperseded(held, data);
    }

    function baseKey(base) {
        return (base && base.present ? 'present:' : 'absent:') +
            (base && Number.isSafeInteger(base.revision) ? base.revision : 0);
    }

    function runtimeBase(runtime, annotationId) {
        return acknowledgedBase(
            (runtime && runtime.annotationCache && runtime.annotationCache.items) || [],
            runtime && runtime.annotationState,
            annotationId
        );
    }

    const OWN_ACK_STEPS_KEPT = 8;

    /** The base an operation was sent against, as a base key. The server
     * creates only an id it has never held (a tombstoned id is refused), so a
     * CREATE starts from an absent annotation at revision 0. */
    function opInputKey(op) {
        if (op.operation === 'CREATE_PDF_ANNOTATION') return 'absent:0';
        if (Number.isSafeInteger(op.base_revision)) return 'present:' + op.base_revision;
        return null;
    }

    /** Record that this device's own operation moved one annotation from the
     * base it was sent against to the ACK's revision. The step starts at the
     * operation's own base, not at whatever the runtime held before the ACK:
     * a runtime still at an older revision has not seen the change between
     * the two, and must not take the ACK as its own. A catch-up snapshot
     * moves the runtime too, but records nothing: only these steps let a
     * pending write take the newer base (see baseForWrite). */
    function noteOwnAckStep(runtime, annotationId, data, op) {
        if (!op || !op.op_id) return;
        const from = opInputKey(op);
        if (!from) return;
        // A Map: an annotation id can be any string, "__proto__" included.
        if (!(runtime._annotationOwnAckSteps instanceof Map)) {
            runtime._annotationOwnAckSteps = new Map();
        }
        const all = runtime._annotationOwnAckSteps;
        const present = data.present !== false && !!data.annotation;
        const steps = (all.get(annotationId) || []).concat([{
            op_id: String(op.op_id),
            from: from,
            to: baseKey({ present: present, revision: data.server_revision }),
        }]);
        all.set(annotationId, steps.slice(-OWN_ACK_STEPS_KEPT));
    }

    /**
     * The base a pending local write sends, read when the write runs.
     * `captured` is the base the runtime held when the user made the change,
     * `fresh` the one it holds now. The write takes `fresh` only when this
     * device's own ACKs explain every step from `captured` to it: an earlier
     * save of this annotation that the server acknowledged in between. Any
     * other change (another device's edit loaded by a catch-up snapshot)
     * keeps `captured`, so the server reports the conflict instead of the
     * write overwriting an edit the user never saw.
     *
     * The result names the operation whose ACK the base is
     * (`acknowledged_op_id`), so a write queued behind that operation can use
     * its exact revision instead of a provisional prediction.
     */
    function baseForWrite(runtime, annotationId, captured, fresh) {
        const all = runtime && runtime._annotationOwnAckSteps;
        const steps = (all instanceof Map && all.get(annotationId)) || [];
        const freshKey = baseKey(fresh);
        let key = baseKey(captured);
        let chosen = captured;
        if (key === freshKey) {
            chosen = fresh;
        } else {
            for (let hops = 0; hops < steps.length && key !== freshKey; hops += 1) {
                let next = null;
                for (let i = steps.length - 1; i >= 0; i -= 1) {
                    if (steps[i].from === key && steps[i].to !== key) { next = steps[i]; break; }
                }
                if (!next) break;
                key = next.to;
            }
            if (key === freshKey) chosen = fresh;
        }
        const out = Object.assign({}, chosen);
        const chosenKey = baseKey(chosen);
        for (let i = steps.length - 1; i >= 0; i -= 1) {
            if (steps[i].to === chosenKey) {
                out.acknowledged_op_id = steps[i].op_id;
                break;
            }
        }
        return out;
    }

    function patchRuntimeAcknowledged(runtime, data, op) {
        if (!runtime || !data || !data.annotation_id) return false;
        // A snapshot newer than this ACK already holds its change and any
        // later one: patching it in would revert them.
        if (ackPredatesRuntimeSnapshot(runtime, data.canonical_annotation_set_revision)) {
            return false;
        }
        // ACK callbacks can finish out of order, so an older ACK for this
        // annotation can arrive after a newer one: it must not put the older
        // body (or presence) back. ACKs for other annotations are independent.
        if (ackPredatesRuntimeAnnotation(runtime, data)) return false;
        const annotationId = String(data.annotation_id);
        const cache = runtime.annotationCache;
        const prevState = runtime.annotationState && typeof runtime.annotationState === 'object'
            ? runtime.annotationState
            : { work_id: data.work_id, annotations: [], known_absent: {} };
        const next = reconcileCore.applyAnnotationAck({
            items: cache && Array.isArray(cache.items) ? cache.items : [],
            annotations: Array.isArray(prevState.annotations) ? prevState.annotations : [],
            known_absent: prevState.known_absent || {},
        }, data);
        runtime.annotationCache = {
            items: next.items,
            docId: cache && cache.docId,
            workId: String(runtime.workId || data.work_id || ''),
        };
        runtime.annotationState = Object.assign({}, prevState, {
            annotations: next.annotations,
            known_absent: next.known_absent,
        });
        noteAckSetRevision(runtime, data);
        noteOwnAckStep(runtime, annotationId, data, op);
        return true;
    }

    /** The confirmed set of a runtime becomes `snap`, unless the runtime
     * already holds a later set change than the snapshot was read at. */
    function adoptSnapshot(runtime, snap, docId, workId, fence) {
        if (!isAnnotationsSnapshotShape(snap)) return false;
        if (snapshotPredatesRuntime(runtime, snap.canonical_annotation_set_revision, snap, fence)) return false;
        runtime.annotationCache = { items: snap.items, docId: docId, workId: String(workId) };
        runtime.annotationState = snapshotToState(snap);
        noteSnapshot(runtime, snap, fence);
        return true;
    }

    /** The server's current copy of one annotation, from a refusal the user
     * resolved with "use server". It carries no set revision, so the
     * annotation set's coherence does not move. */
    function adoptServerAnnotation(runtime, data) {
        return patchRuntimeAcknowledged(runtime, data, null);
    }

    /** The confirmed list now belongs to the document `docId` shows. */
    function bindAnnotationDocument(runtime, docId, workId) {
        const cache = runtime.annotationCache;
        runtime.annotationCache = {
            items: cache && Array.isArray(cache.items) ? cache.items : [],
            docId: docId,
            workId: String(workId),
        };
    }

    /** The annotations that open readers of e-books hold; those of a PDF are found through its tab.
     * @type {Set<{workId: string}>} */
    const readerRuntimes = new Set();

    function holdReaderRuntime(runtime) {
        readerRuntimes.add(runtime);
        return function () { readerRuntimes.delete(runtime); };
    }

    /**
     * After ACK: update every mounted Work PDF runtime for this Work so the
     * next mutation uses the new base_revision without reopening the PDF.
     */
    function knownAbsentAnnotations(runtime) {
        const state = runtime && runtime.annotationState;
        const known = state && state.known_absent;
        if (!known || typeof known !== 'object' || Array.isArray(known)) return null;
        return known;
    }

    function applyAckToLiveRuntimes(data, op) {
        if (!data || !data.work_id || !Number.isSafeInteger(data.server_revision)) {
            return [];
        }
        const touched = [];
        readerRuntimes.forEach(function (runtime) {
            if (runtime.workId === String(data.work_id) && !ofOtherFile(op, runtime) && patchRuntimeAcknowledged(runtime, data, op)) touched.push(runtime);
        });
        function visit(ctx) {
            const runtime = ctx && typeof ctx.getResource === 'function'
                ? ctx.getResource('pdf')
                : null;
            if (!runtime || runtime._destroyed) return;
            if (String(runtime.workId) !== String(data.work_id)) return;
            if (ofOtherFile(op, runtime) || otherFile(op && op.payload && op.payload.asset_id, revisionsOf(runtime).asset)) return;
            if (!patchRuntimeAcknowledged(runtime, data, op)) return;
            touched.push(runtime);
            if (typeof root.prksReconcileViewerAnnotations === 'function' && runtime.viewer) {
                const effective = function () {
                    return effectiveWorkAnnotations(
                        (runtime.annotationCache && runtime.annotationCache.items) || [],
                        String(data.work_id),
                        pdfAssetOf(runtime)
                    );
                };
                // A viewer that is gone or cannot read its annotations shows nothing.
                root.prksReconcileViewerAnnotations(runtime.viewer, effective, {
                    isManaged: typeof root.prksIsUserMarkupAnnotation === 'function'
                        ? root.prksIsUserMarkupAnnotation
                        : undefined,
                    knownAbsent: function () { return knownAbsentAnnotations(runtime); },
                    holdIds: function () {
                        return typeof runtime.unrecordedAnnotationEditIds === 'function'
                            ? runtime.unrecordedAnnotationEditIds()
                            : null;
                    },
                }).catch(function () {});
            }
        }
        if (typeof root.prksForEachLiveTabContext === 'function') {
            root.prksForEachLiveTabContext(visit);
        }
        return touched;
    }

    function isResult(data, op) {
        if (!data || data.work_id !== op.entity_id ||
            data.annotation_id !== op.payload.annotation_id) return false;
        switch (data.code) {
            case 'ACKNOWLEDGED':
                if (typeof data.changed !== 'boolean') return false;
                if (!Number.isSafeInteger(data.server_revision) || data.server_revision < 0) {
                    return false;
                }
                if (op.operation === 'DELETE_PDF_ANNOTATION') {
                    return data.present === false;
                }
                return !!(data.annotation && typeof data.annotation === 'object' &&
                    canonicalId(data.annotation) === op.payload.annotation_id);
            case 'REVISION_CONFLICT':
            case 'FUTURE_REVISION':
                return Number.isSafeInteger(data.current_revision);
            case 'ANNOTATION_EXISTS':
            case 'ANNOTATION_ID_REUSED':
            case 'ANNOTATION_ID_CONFLICT':
            case 'ENTITY_NOT_FOUND':
                return true;
            default:
                return false;
        }
    }

    /**
     * While stabilizing: Work gone / id reuse are consumed like Work-deletion
     * outcomes — discard, do not open a user-resolvable annotation conflict.
     * True revision conflicts remain user-resolvable.
     *
     * Conflict payloads must be STRUCTURED_RESULT_KEYS scalars only. Nested
     * annotation objects are stripped — settle() rejects object-valued
     * server_result and the op would retry forever.
     */
    const TERMINAL_SCALAR_KEYS = Object.freeze([
        'current_revision', 'current_state', 'requested_state',
        'current_value', 'requested_value',
        'current_preview', 'current_bytes', 'requested_bytes',
    ]);

    function terminal(data) {
        if (!data || !data.code) return { discard: 'UNKNOWN' };
        if (data.code === 'ENTITY_NOT_FOUND' ||
            data.code === 'ANNOTATION_ID_REUSED' ||
            data.code === 'ANNOTATION_ID_CONFLICT') {
            return { discard: data.code };
        }
        const out = { code: data.code };
        for (let i = 0; i < TERMINAL_SCALAR_KEYS.length; i += 1) {
            const key = TERMINAL_SCALAR_KEYS[i];
            if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
            const value = data[key];
            if (value !== null && typeof value === 'object') continue;
            out[key] = value;
        }
        return { conflict: out };
    }

    const waitsForServer = op => op.status === 'pending' || op.status === 'syncing';

    const handler = {
        isResult: isResult,
        terminal: terminal,
        /* A Passage captured from the annotation before its deletion is sent
         * first: the server keeps the Passage and clears its annotation. */
        readyToSend: function (op, byId) {
            if (op.operation !== 'DELETE_PDF_ANNOTATION') return true;
            const annotation = op.payload && op.payload.annotation_id;
            for (const other of byId.values()) {
                if (other.operation === 'CREATE_PASSAGE' && other.payload &&
                    other.payload.annotation_id === annotation && waitsForServer(other) &&
                    other.local_context && other.local_context.work_id === op.entity_id &&
                    (other.sequence || 0) < (op.sequence || 0)) return false;
            }
            return true;
        },
        reconcile: function (data, op) {
            function afterAck() {
                applyAckToLiveRuntimes(data, op);
                // Re-envelope never-sent successors against the actual ACK
                // server_revision before they can be claimed/SENT. Provisional
                // base+1 is not safe for stale-identical convergent ACKs.
                if (op && op.op_id && Number.isSafeInteger(data.server_revision) &&
                    root.prksSync && root.prksSync.store &&
                    typeof root.prksSync.store.rebasePdfAnnotationDependents === 'function') {
                    return root.prksSync.store.rebasePdfAnnotationDependents(
                        op.op_id, data.server_revision
                    ).then(function () { return true; });
                }
                return Promise.resolve(true);
            }
            // The cached set is the one of the main file.
            if (data.main_file !== false && typeof root.prksOfflineReconcilePdfAnnotation === 'function') {
                return root.prksOfflineReconcilePdfAnnotation(data, op).then(function (ok) {
                    if (!ok) return false;
                    return afterAck();
                });
            }
            return afterAck();
        },
    };

    Object.assign(root, {
        PRKS_PDF_ANNOTATION_OPERATION_TYPES: OPERATIONS,
        prksPdfAnnotationScopeKey: scopeKey,
        prksPdfAnnotationOperations: pdfAnnotationOperations,
        prksSetPendingPdfAnnotations: setPending,
        prksRefreshPendingPdfAnnotations: refreshPending,
        prksKnownAbsentPdfAnnotations: knownAbsentAnnotations,
        prksPendingPdfAnnotationGeneration: function () { return pendingGeneration; },
        prksNormalizePdfAnnotation: normalizePdfAnnotation,
        prksHighlightFields: highlightFields,
        prksPdfAnnotationCanonicalId: canonicalId,
        prksPdfAnnotationSemanticView: semanticView,
        prksPdfAnnotationsSemanticallyEqual: annotationsSemanticallyEqual,
        prksRoundTripPdfAnnotation: roundTripAnnotation,
        prksEffectiveWorkAnnotations: effectiveWorkAnnotations,
        prksPdfAssetOf: pdfAssetOf,
        prksAnnotationOfOtherFile: ofOtherFile,
        prksAcknowledgedPdfAnnotationBase: acknowledgedBase,
        prksPdfAnnotationBaseForWrite: baseForWrite,
        prksPdfAnnotationBaseUnavailable: pdfAnnotationBaseUnavailable,
        prksSavePdfAnnotationDurably: savePdfAnnotationDurably,
        prksHasCachedManagedPdf: hasCachedManagedPdf,
        prksResolvePdfAnnotationMutationCapability: resolvePdfAnnotationMutationCapability,
        prksPublishAcknowledgedPdfAnnotations: publishAcknowledgedAnnotations,
        prksLoadAcknowledgedPdfAnnotationState: loadAcknowledgedAnnotationState,
        prksLoadAcknowledgedPdfAnnotationSnapshot: loadAcknowledgedAnnotationSnapshot,
        prksApplyPdfAnnotationAckToLiveRuntimes: applyAckToLiveRuntimes,
        prksAdoptPdfAnnotationSnapshot: adoptSnapshot,
        prksAdoptServerPdfAnnotation: adoptServerAnnotation,
        prksBindPdfAnnotationDocument: bindAnnotationDocument,
        prksPdfAnnotationSnapshotPredatesRuntime: snapshotPredatesRuntime,
        prksNotePdfAnnotationSnapshot: noteSnapshot,
        prksPdfAnnotationExportFence: exportFence,
        prksHoldReaderAnnotations: holdReaderRuntime,
        prksNotePdfAnnotationSetReplaced: noteSetReplaced,
        prksPdfAnnotationBytesBehind: pdfBytesBehind,
        prksClaimPdfAnnotationExport: claimExport,
        prksPdfAnnotationExportClaim: exportClaim,
        prksPdfAnnotationClaimSuperseded: claimSuperseded,
        prksSettlePdfAnnotationExport: settleExport,
        prksPdfAnnotationsMissingFromPdf: missingFromPdf,
        prksDropPdfAnnotationExportClaim: dropExportClaim,
        prksIsPdfAnnotationsStateShape: isAnnotationsStateShape,
        prksIsPdfAnnotationsSnapshotShape: isAnnotationsSnapshotShape,
        prksPdfAnnotationSnapshotToState: snapshotToState,
        prksWorkHasUnresolvedPdfAnnotationOps: workHasUnresolvedPdfAnnotationOps,
        prksPdfAnnotationSyncHandler: handler,
    });
}(typeof window !== 'undefined' ? window : global));
