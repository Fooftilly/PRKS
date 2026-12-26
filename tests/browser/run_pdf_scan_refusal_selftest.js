#!/usr/bin/env node
'use strict';

/**
 * A PDF export the malware scan refuses, through the shipped catch-up
 * (pdf-annotation-catch-up.js), export coordinator (pdf-managed-write.js) and
 * persistence worker (pdf-work-runtime.js), on a fake clock. The server keeps
 * the old file and the canonical annotations. The page keeps its claim, never
 * counts the refused bytes as saved, never leaves markup locked, and sends the
 * same export again only when its backoff is due: never after a detection,
 * after 30 s, 2 min and 10 min for an incomplete scan.
 */

const strict = require('assert/strict');
global.window = global;
require('../../frontend/js/pdf-annotation-state.js');
const { createPdfAnnotationPersistenceWorker } = require('../../frontend/js/pdf-work-runtime.js');
const { loadCatchUp, loadManagedWrite } = require('./pdf_module_loader.js');

const managedWrite = loadManagedWrite();
const { createPdfAnnotationCatchUp } = loadCatchUp();
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

async function settle() {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function page(answer) {
    const clock = { now: 0, timers: new Map(), next: 1 };
    const posts = [];
    const server = { canonical: 2, materialized: 1, answer };
    const viewer = {
        editable: null,
        setMutationEnabled(on) { this.editable = on; },
        saveCopy: async () => new Uint8Array([37, 80, 68, 70]).buffer,
        getAnnotations: () => [],
    };
    const filePath = '/api/assets/AS-1/content';
    const runtime = { viewer, mode: 'work', annotationMutationDurable: true, filePath, viewerFilePath: filePath };
    global.prksNotePdfAnnotationSnapshot(runtime, {});
    Object.assign(global, {
        prksOfflineRuntimeState: () => 'online',
        prksReconcileViewerAnnotations: async () => {},
        prksRefreshPendingPdfAnnotations: async () => [],
        prksWorkHasUnresolvedPdfAnnotationOps: async () => false,
        prksResolvePdfAnnotationMutationCapability: async () => ({ mode: 'work', durable: true }),
        prksRequest: async (url) => {
            if (url.endsWith('/annotations-snapshot')) {
                return {
                    ok: true,
                    json: async () => ({
                        items: [], annotations: [], known_absent: {},
                        canonical_annotation_set_revision: server.canonical,
                        materialized_pdf_annotation_revision: server.materialized,
                        file_path: runtime.filePath, source_sha256: 'a'.repeat(64),
                    }),
                };
            }
            posts.push({ url, at: clock.now });
            const code = server.answer;
            // Stored, but the answer names no file: the page's own install fails after the write.
            if (code === 'STORED') return { ok: true, status: 200, json: async () => ({}) };
            return { ok: false, status: code === 'MALWARE_DETECTED' ? 422 : 503, json: async () => ({ error: code, code }) };
        },
    });
    const syncState = { pendingChanges: false, inFlight: false, lastError: '', pdfScanRefused: '' };
    let coordinator = null;
    const worker = createPdfAnnotationPersistenceWorker({
        runtime,
        schedule(fn, ms) {
            const id = clock.next++;
            clock.timers.set(id, { at: clock.now + ms, fn });
            return id;
        },
        unschedule(id) { clock.timers.delete(id); },
        onFlush: (reason) => coordinator.requestFlush(reason),
        hasPendingChanges: () => syncState.pendingChanges,
    });
    const catchUp = createPdfAnnotationCatchUp({
        runtime,
        workId: 'W-1',
        stillLive: () => true,
        setupEligible: () => true,
        abandonSetup() {},
        liveViewer: () => runtime.viewer,
        renderSyncIndicator() {},
        paintList() {},
        applyCapability: async () => {},
        viewerBound: () => true,
        managedPath: managedWrite.prksManagedPdfApiPath,
        lockPendingRemount() {},
        isManaged: () => true,
        isAnnotationObject: () => true,
        viewerAnnotations: () => [],
        newerEditIds: () => [],
        requestFlush: (reason) => coordinator.requestFlush(reason),
        exportCurrent: () => coordinator.exportCurrent(),
        worker: () => worker,
    });
    coordinator = managedWrite.createPdfExportCoordinator({
        runtime,
        workId: 'W-1',
        syncState,
        stillLive: () => true,
        liveViewer: () => runtime.viewer,
        renderSyncIndicator() {},
        catchUp: catchUp.catchUp,
        restoreEffective: catchUp.restoreEffective,
        holdsUnsavedAnnotation: () => false,
        isManaged: () => true,
        readPassageSource() {},
        rebindToStoredExport: async () => false,
        replaceViewer: async () => true,
        lockPendingRemount() {},
        scheduleRemount() {},
        now: () => clock.now,
    });
    coordinator.attachWorker(worker);

    async function syncNotice() {
        await catchUp.catchUp();
        await settle();
    }
    async function advanceTo(at) {
        for (;;) {
            const due = [...clock.timers.entries()].filter(([, t]) => t.at <= at).sort((a, b) => a[1].at - b[1].at);
            if (!due.length) break;
            const [id, timer] = due[0];
            clock.timers.delete(id);
            clock.now = timer.at;
            timer.fn();
            await settle();
        }
        clock.now = at;
    }
    function editable() {
        assert.equal(viewer.editable, true, 'markup is editable');
        assert.ok(!runtime._annotationMaterializationHandoff, 'no handoff is left');
        assert.equal(managedWrite.prksAnnotationMaterializationBusy(runtime, true), false, 'no gate is left');
    }
    return { clock, posts, server, runtime, syncState, worker, syncNotice, advanceTo, editable };
}

async function aDetectionIsNotSentAgainAndNeverLocksEditing() {
    const p = page('MALWARE_DETECTED');
    await p.syncNotice();
    assert.equal(p.posts.length, 1);
    assert.equal(p.syncState.pdfScanRefused, 'MALWARE_DETECTED');
    assert.equal(p.syncState.lastError, '', 'the annotations are saved; nothing failed to save');
    assert.equal(p.syncState.pendingChanges, false, 'leaving the Work loses nothing');
    assert.equal(p.syncState.lastSuccessAt, undefined, 'the refused bytes never count as saved');
    assert.equal(global.prksPdfAnnotationExportClaim(p.runtime), 2, 'the claim stays');
    assert.equal(p.runtime.annotationRevisions.materialized, 1, 'the PDF stays behind the set');
    p.editable();

    for (let i = 0; i < 3; i += 1) await p.syncNotice();
    await p.advanceTo(3600000);
    assert.equal(p.posts.length, 1, 'the same export is not sent again');
    p.editable();

    p.server.canonical = 3;
    await p.syncNotice();
    assert.equal(p.posts.length, 2, 'the next revision exports once');
    assert.ok(p.posts[1].url.includes('revision=3&'));
    p.editable();

    p.runtime.filePath = '/api/assets/AS-2/content';
    p.runtime.viewerFilePath = p.runtime.filePath;
    await p.syncNotice();
    assert.equal(p.posts.length, 3, 'another file exports once');
    p.editable();
}

async function anIncompleteScanRetriesOnlyWhenDue() {
    const p = page('MALWARE_SCAN_INCOMPLETE');
    await p.syncNotice();
    assert.deepEqual(p.posts.map((post) => post.at), [0]);
    for (const at of [100, 200, 300]) {
        await p.advanceTo(at);
        await p.syncNotice();
    }
    assert.equal(p.posts.length, 1, 'sync notices before the due time send nothing');
    p.editable();
    await p.advanceTo(29999);
    assert.equal(p.posts.length, 1);
    await p.advanceTo(30000);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000], 'the first retry waits 30 s');
    p.editable();

    // Offline cancels the timer; a reconnect before the due time sends nothing and keeps one.
    p.worker.pause();
    await p.advanceTo(60000);
    p.worker.resume();
    await p.syncNotice();
    assert.equal(p.posts.length, 2);
    p.editable();
    await p.advanceTo(150000);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000, 150000], 'the second waits 2 min');
    await p.advanceTo(750000);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000, 150000, 750000], 'the third waits 10 min');
    await p.syncNotice();
    await p.advanceTo(10000000);
    assert.equal(p.posts.length, 4, 'then it waits like a detection');
    assert.equal(p.syncState.pdfScanRefused, 'MALWARE_SCAN_INCOMPLETE');
    assert.equal(global.prksPdfAnnotationExportClaim(p.runtime), 2);
    p.editable();
}

async function anotherPageExportEndsTheRefusal() {
    const p = page('MALWARE_SCAN_INCOMPLETE');
    await p.syncNotice();
    assert.equal(p.syncState.pdfScanRefused, 'MALWARE_SCAN_INCOMPLETE');
    p.server.materialized = 2;
    await p.advanceTo(1000);
    await p.syncNotice();
    assert.equal(global.prksPdfAnnotationBytesBehind(p.runtime), false);
    assert.equal(p.syncState.pdfScanRefused, '', 'the warning ends with the current file');
    await p.advanceTo(3600000);
    assert.equal(p.posts.length, 1, 'the timer still due sends nothing');
    p.editable();
}

async function otherFailuresKeepTheScanRetryBudget() {
    const p = page('MALWARE_SCAN_INCOMPLETE');
    await p.syncNotice();
    await p.advanceTo(150000);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000, 150000]);
    p.server.answer = 'SERVICE_UNAVAILABLE';
    await p.advanceTo(750000);
    assert.equal(p.syncState.lastError, 'PDF save failed (503)');
    p.server.answer = 'MALWARE_SCAN_INCOMPLETE';
    await p.advanceTo(752200);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000, 150000, 750000, 752200],
        'a failure that proves nothing about the scan sends the next attempt at once');
    await p.advanceTo(10000000);
    await p.syncNotice();
    assert.equal(p.posts.length, 5, 'and the ladder does not start again');
    assert.equal(p.syncState.pdfScanRefused, 'MALWARE_SCAN_INCOMPLETE');
    p.editable();
}

async function aStoredExportEndsTheRefusalEvenWhenItsInstallFails() {
    const p = page('MALWARE_SCAN_INCOMPLETE');
    await p.syncNotice();
    p.server.answer = 'STORED';
    await p.advanceTo(30000);
    assert.equal(p.posts.length, 2);
    assert.equal(p.syncState.pdfScanRefused, '', 'the scan passed');
    assert.equal(p.syncState.lastError, 'PDF save missing file path');
    await p.advanceTo(32200);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000, 32200], 'the install retry runs as before');
    p.server.answer = 'MALWARE_SCAN_INCOMPLETE';
    await p.advanceTo(34400);
    await p.advanceTo(64400);
    assert.deepEqual(p.posts.map((post) => post.at), [0, 30000, 32200, 34400, 64400],
        'after a stored export a new refusal starts a new ladder');
    p.editable();
}

(async function main() {
    await aDetectionIsNotSentAgainAndNeverLocksEditing();
    await anIncompleteScanRetriesOnlyWhenDue();
    await anotherPageExportEndsTheRefusal();
    await otherFailuresKeepTheScanRetryBudget();
    await aStoredExportEndsTheRefusalEvenWhenItsInstallFails();
    console.log('All ' + checks + ' scan refusal checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
