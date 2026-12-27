'use strict';

const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

require('../../frontend/js/pdf-annotation-state.js');

const fakeCaches = new Map();

function coherentSnap(workId) {
    return {
        work_id: workId,
        items: [],
        annotations: [],
        known_absent: {},
        canonical_annotation_set_revision: 0,
        materialized_pdf_annotation_revision: 0,
    };
}

function installGlobals(opts) {
    globalThis.prksOfflineRuntimeState = () => opts.state || 'online';
    globalThis.prksIsLivePendingWorkDeletion = (id) => !!(opts.pendingDelete && opts.pendingDelete.has(id));
    globalThis.prksSync = {
        store: {
            isAvailable: async () => opts.durable !== false,
            savePdfAnnotation: async () => {
                if (opts.opsAfterSave) opts.ops = opts.opsAfterSave;
                return 'saveResult' in opts ? opts.saveResult : { op_id: 'x' };
            },
            listOperations: async () => opts.ops || [],
        },
        changed() { opts.changedCalls = (opts.changedCalls || 0) + 1; },
    };
    globalThis.prksOfflinePdfCacheName = async () => 'prks-pdf-v3:test:1';
    globalThis.caches = {
        open: async (name) => ({
            match: async (path) => {
                const bag = fakeCaches.get(name) || new Map();
                return bag.has(path) ? { ok: true } : undefined;
            },
        }),
    };
    globalThis.prksOfflinePeekEntity = async (kind, id) => {
        if (!opts.entities) return null;
        const key = kind + ':' + id;
        return Object.prototype.hasOwnProperty.call(opts.entities, key) ? opts.entities[key] : null;
    };
    globalThis.prksOfflineCacheServerEntity = async () => true;
}

async function onlineAwaitingBaseIsPreview() {
    installGlobals({ state: 'online', durable: true });
    const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        {}
    );
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.durable, false);
    assert.equal(cap.reason, 'online_awaiting_base');
}

async function onlineAwaitingBridgeIsPreview() {
    installGlobals({
        state: 'online',
        durable: true,
        entities: { 'work-annotations-snapshot:W1': coherentSnap('W1') },
    });
    const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        { annotationBaseReady: true, annotationState: coherentSnap('W1'),
          annotationCache: { items: [] } }
    );
    // Runtime has base but bridge not marked ready.
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.durable, true);
    assert.equal(cap.reason, 'online_awaiting_bridge');
}

async function onlineDurableWithBridge() {
    installGlobals({
        state: 'online',
        durable: true,
        entities: { 'work-annotations-snapshot:W1': coherentSnap('W1') },
    });
    const runtime = {
        annotationBaseReady: true,
        annotationDurableBridgeReady: true,
        annotationState: { work_id: 'W1', annotations: [], known_absent: {} },
        annotationCache: { items: [] },
    };
    const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        runtime
    );
    assert.equal(cap.mode, 'work');
    assert.equal(cap.durable, true);
    assert.equal(cap.reason, 'online_durable');
}

async function onlineWithoutDurableIsReadOnly() {
    installGlobals({ state: 'online', durable: false });
    const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        {}
    );
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.durable, false);
    assert.equal(cap.reason, 'online_read_only');
}

async function aReaderIsReadOnlyAndStillLoadsCachedAnnotationsOffline() {
    globalThis.prksLibraryReadOnly = () => true;
    try {
        for (const [state, durable, reason] of [
            ['online', true, 'online_read_only'],
            ['offline', true, 'offline_read_only'],
            ['offline', false, 'durable_unavailable'],
        ]) {
            installGlobals({ state, durable });
            const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
                { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' }, {});
            assert.equal(cap.mode, 'preview');
            assert.equal(cap.reason, reason);
        }
    } finally {
        delete globalThis.prksLibraryReadOnly;
    }
}

async function aViewerThatCannotReadItsAnnotationsIsReadOnly() {
    installGlobals({ state: 'online', durable: true });
    const viewer = {};
    const runtime = {
        viewer,
        unreadableAnnotationViewer: viewer,
        annotationBaseReady: true,
        annotationDurableBridgeReady: true,
        annotationState: { work_id: 'W1', annotations: [], known_absent: {} },
        annotationCache: { items: [] },
    };
    const work = { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' };
    let cap = await globalThis.prksResolvePdfAnnotationMutationCapability(work, runtime);
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.durable, false);
    assert.equal(cap.reason, 'annotations_unreadable');
    runtime.viewer = {};
    cap = await globalThis.prksResolvePdfAnnotationMutationCapability(work, runtime);
    assert.equal(cap.reason, 'online_durable', 'a new viewer reads again');
}

async function aReadThatFailsDuringTheCheckMakesItReadOnly() {
    installGlobals({ state: 'online', durable: true });
    const viewer = {};
    const runtime = {
        viewer,
        annotationBaseReady: true,
        annotationDurableBridgeReady: true,
        annotationState: { work_id: 'W1', annotations: [], known_absent: {} },
        annotationCache: { items: [] },
    };
    globalThis.prksSync.store.isAvailable = async () => {
        runtime.unreadableAnnotationViewer = viewer;
        return true;
    };
    const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' }, runtime);
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.reason, 'annotations_unreadable');
}

async function offlineNeedsPdfAndBase() {
    installGlobals({
        state: 'offline',
        durable: true,
        entities: {},
    });
    fakeCaches.set('prks-pdf-v3:test:1', new Map());
    let cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        {}
    );
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.reason, 'pdf_bytes_unavailable');

    fakeCaches.set('prks-pdf-v3:test:1', new Map([['/api/assets/AS-a-pdf/content', true]]));
    cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        {}
    );
    assert.equal(cap.reason, 'annotation_base_unavailable');

    // List-only / empty array is not a coherent snapshot.
    installGlobals({
        state: 'offline',
        durable: true,
        entities: { 'work-annotations-snapshot:W1': [] },
    });
    fakeCaches.set('prks-pdf-v3:test:1', new Map([['/api/assets/AS-a-pdf/content', true]]));
    cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        {}
    );
    assert.equal(cap.reason, 'annotation_base_unavailable');

    installGlobals({
        state: 'offline',
        durable: true,
        entities: { 'work-annotations-snapshot:W1': coherentSnap('W1') },
    });
    fakeCaches.set('prks-pdf-v3:test:1', new Map([['/api/assets/AS-a-pdf/content', true]]));
    cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        {
            annotationBaseReady: true,
            annotationDurableBridgeReady: true,
            annotationState: { work_id: 'W1', annotations: [], known_absent: {} },
            annotationCache: { items: [] },
        }
    );
    assert.equal(cap.mode, 'work');
    assert.equal(cap.durable, true);
    assert.equal(cap.reason, 'offline_durable');
}

async function pendingDeleteBlocks() {
    installGlobals({
        state: 'offline',
        durable: true,
        pendingDelete: new Set(['W1']),
        entities: { 'work-annotations-snapshot:W1': coherentSnap('W1') },
    });
    fakeCaches.set('prks-pdf-v3:test:1', new Map([['/api/assets/AS-a-pdf/content', true]]));
    const cap = await globalThis.prksResolvePdfAnnotationMutationCapability(
        { id: 'W1', file_path: '/api/assets/AS-a-pdf/content' },
        { annotationDurableBridgeReady: true }
    );
    assert.equal(cap.mode, 'preview');
    assert.equal(cap.reason, 'work_pending_delete');
}

async function saveWakesSyncViaChanged() {
    const opts = { state: 'online', durable: true, changedCalls: 0 };
    installGlobals(opts);
    await globalThis.prksSavePdfAnnotationDurably(
        'W1',
        { annotation_id: 'a1', annotation: { id: 'a1', type: 9 } },
        { annotation_id: 'a1', present: false, revision: 0, annotation: null }
    );
    assert.equal(opts.changedCalls, 1);
}

async function aSaveThatChangesNothingNotifiesNobody() {
    const pending = { op_id: 'o1', operation: 'SET_PDF_ANNOTATION', entity_type: 'work', entity_id: 'W1' };
    const opts = { state: 'online', durable: true, changedCalls: 0, saveResult: null, ops: [pending] };
    installGlobals(opts);
    await globalThis.prksSavePdfAnnotationDurably(
        'W1',
        { annotation_id: 'a1', annotation: { id: 'a1', type: 9 } },
        { annotation_id: 'a1', present: true, revision: 1, annotation: { id: 'a1', type: 9 } }
    );
    assert.equal(opts.changedCalls, 0, 'a commit echo starts no catch-up');

    const cancelled = { state: 'online', durable: true, changedCalls: 0, saveResult: null,
        ops: [Object.assign({}, pending, { op_id: 'o2', operation: 'CREATE_PDF_ANNOTATION' })],
        opsAfterSave: [] };
    installGlobals(cancelled);
    await globalThis.prksSavePdfAnnotationDurably(
        'W1',
        { annotation_id: 'a1', present: false },
        { annotation_id: 'a1', present: false, revision: 0, annotation: null }
    );
    assert.equal(cancelled.changedCalls, 1, 'a cancelled never-sent create still notifies');
}

async function unresolvedOpsHelper() {
    installGlobals({
        state: 'online',
        durable: true,
        ops: [
            { operation: 'SET_PDF_ANNOTATION', entity_type: 'work', entity_id: 'W1', status: 'pending' },
        ],
    });
    assert.equal(await globalThis.prksWorkHasUnresolvedPdfAnnotationOps('W1'), true);
    installGlobals({ state: 'online', durable: true, ops: [] });
    assert.equal(await globalThis.prksWorkHasUnresolvedPdfAnnotationOps('W1'), false);
}

(async () => {
    await onlineAwaitingBaseIsPreview();
    await onlineAwaitingBridgeIsPreview();
    await onlineDurableWithBridge();
    await onlineWithoutDurableIsReadOnly();
    await aReaderIsReadOnlyAndStillLoadsCachedAnnotationsOffline();
    await aViewerThatCannotReadItsAnnotationsIsReadOnly();
    await aReadThatFailsDuringTheCheckMakesItReadOnly();
    await offlineNeedsPdfAndBase();
    await pendingDeleteBlocks();
    await saveWakesSyncViaChanged();
    await aSaveThatChangesNothingNotifiesNobody();
    await unresolvedOpsHelper();
    console.log(checks + ' checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
