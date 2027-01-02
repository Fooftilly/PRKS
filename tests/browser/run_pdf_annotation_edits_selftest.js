#!/usr/bin/env node
'use strict';

/** Pending annotation edits (pdf-annotation-edits.js): what counts as a failed save. */

const strict = require('assert/strict');
const { loadAnnotationEdits } = require('./pdf_module_loader.js');

let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

const { createPdfAnnotationEdits } = loadAnnotationEdits();

function harness(options) {
    global.window = global;
    global.prksSavePdfAnnotationDurably = options.save;
    global.prksBindPdfAnnotationDocument = () => {};
    global.prksPdfAssetOf = () => 'AS-A';
    global.prksAcknowledgedPdfAnnotationBase = (_items, _state, id) => (
        { annotation_id: id, present: false, revision: 0, annotation: null }
    );
    const annotation = { id: 'a1', type: 9, custom: { prksComment: 'note' } };
    const viewer = { getAnnotations: () => [{ id: 'a1', raw: annotation }] };
    const runtime = { annotationMutationDurable: true, annotationPopup: { open: true, annId: 'a1' } };
    const syncState = { lastError: '' };
    const edits = createPdfAnnotationEdits({
        runtime,
        workId: 'W-1',
        syncState,
        stillLive: () => true,
        liveViewer: () => viewer,
        renderSyncIndicator() {},
        restoreEffective: options.restore,
        releaseHeldMaterialization() { runtime.released = (runtime.released || 0) + 1; },
        workerDestroyed: () => false,
        findViewerAnnotation: () => annotation,
        viewerAnnotations: () => (options.onPage && !options.onPage() ? [] : [annotation]),
        commentText: () => 'note',
    });
    const update = { committed: true, kind: 'update', annotationId: 'a1', annotation };
    return { edits, runtime, syncState, update };
}

async function aRecordedEditWhoseProjectionFailsIsSaved() {
    const { edits, syncState, update } = harness({
        save: async () => true,
        restore: async () => { throw new Error('viewer replaced'); },
    });
    edits.onAnnotationEvent(update);
    assert.equal(await edits.whenAnnotationEditRecorded('a1'), true);
    assert.notEqual(syncState.lastError, 'local_save_failed');
}

async function anEditTheQueueRefusesIsNotSaved() {
    const { edits, syncState, update } = harness({
        save: async () => { throw new Error('quota'); },
        restore: async () => true,
    });
    edits.onAnnotationEvent(update);
    assert.equal(await edits.whenAnnotationEditRecorded('a1'), false);
    assert.equal(syncState.lastError, 'local_save_failed');
}

async function unsavedMarkupThatLeavesThePageReleasesTheExport() {
    let onPage = true;
    const { edits, runtime, update } = harness({
        save: async () => { throw new Error('quota'); },
        restore: async () => { onPage = false; return true; },
        onPage: () => onPage,
    });
    edits.onAnnotationEvent({ ...update, kind: 'create' });
    await edits.whenAnnotationEditRecorded('a1');
    assert.equal(edits.holdsUnsavedAnnotation(), false);
    assert.equal(runtime.released, 1);
}

(async function main() {
    await aRecordedEditWhoseProjectionFailsIsSaved();
    await anEditTheQueueRefusesIsNotSaved();
    await unsavedMarkupThatLeavesThePageReleasesTheExport();
    console.log('All ' + checks + ' annotation edit checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
