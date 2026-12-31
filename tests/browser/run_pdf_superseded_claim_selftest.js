#!/usr/bin/env node
'use strict';

/**
 * The export coordinator (pdf-managed-write.js) sends no materialization claim that
 * the page already knows is stale. The server accepts only the current set
 * revision, so such a POST would only come back as a 409.
 * The claim lives in the runtime's annotation revision record
 * (pdf-annotation-state.js): settling or dropping one claim keeps a newer one.
 */

const strict = require('assert/strict');
require('../../frontend/js/pdf-annotation-state.js');
const { exportHarness, loadManagedWrite } = require('./pdf_module_loader.js');

const managedWrite = loadManagedWrite();
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

function runtimeWith(revisions) {
    const runtime = {};
    global.prksNotePdfAnnotationSnapshot(runtime, {});
    Object.assign(runtime.annotationRevisions, revisions);
    return runtime;
}

// A flush with export claim 2 over `revisions`.
function harness(revisions, saveCopy) {
    return exportHarness({ revisions: Object.assign({ claim: 2 }, revisions), saveCopy, managedWrite });
}

async function aNewerAckSkipsThePost() {
    const { coordinator, requests, syncState, runtime, calls } = harness({ ack: 3 });
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 0, 'no request carries a claim known to be stale');
    assert.equal(syncState.lastError, 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), null, 'the stale claim is dropped');
    assert.equal(calls.catchUp, 1, 'a fresh snapshot is read instead');
}

async function aNewerSnapshotSkipsThePost() {
    const { coordinator, requests, syncState } = harness({ snapshot: 3 });
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 0);
    assert.equal(syncState.lastError, 'ANNOTATION_MATERIALIZATION_STALE');
}

async function anAckDuringSaveCopySkipsThePost() {
    let started = null;
    let release = null;
    const saving = new Promise((resolve) => { started = resolve; });
    const { coordinator, requests, runtime, syncState } = harness({ ack: 2 }, () => {
        started();
        return new Promise((resolve) => { release = () => resolve(new Uint8Array([37]).buffer); });
    });
    const done = coordinator.requestFlush('materialize');
    await saving;
    runtime.annotationRevisions.ack = 3;
    release();
    await done;
    assert.equal(requests.length, 0, 'the claim is checked after saveCopy');
    assert.equal(syncState.lastError, 'ANNOTATION_MATERIALIZATION_STALE');
}

async function aCurrentClaimIsSent() {
    const { coordinator, requests, syncState, runtime, calls } = harness({ ack: 2, snapshot: 1 });
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/works/W-1/pdf?materialized_annotation_set_revision=2&asset_id=AS-1&source_sha256=' + 'a'.repeat(64));
    assert.equal(requests[0].init.headers['Content-Type'], 'application/pdf');
    assert.deepEqual(new Uint8Array(requests[0].init.body), new Uint8Array([37, 80, 68, 70]));
    assert.equal(syncState.lastError, 'PDF save failed (500)');
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 2, 'a failed write keeps its claim');
    assert.equal(calls.retries, 1);
}

function thePdfLacksOnlyWhatItsOwnExportOrSnapshotNamed() {
    const runtime = runtimeWith({ coherent: 6, materialized: 4, claim: 6 });
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), []);
    global.prksSettlePdfAnnotationExport(runtime, 6, ['stamp']);
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), ['stamp']);
    global.prksSettlePdfAnnotationExport(runtime, 5, []);
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), ['stamp'], 'a late settle keeps the newer list');
    runtime.annotationRevisions.coherent = 7;
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), [], 'a PDF behind the set is not reported incomplete');
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 7, materialized_pdf_annotation_revision: 7,
        pdf_missing_annotation_ids: ['other'],
    });
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), ['other']);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 6, materialized_pdf_annotation_revision: 4,
        pdf_missing_annotation_ids: [],
    });
    runtime.annotationRevisions.coherent = 7;
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), ['other'], 'a late snapshot keeps the newer list');
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 8, materialized_pdf_annotation_revision: 8,
    });
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), []);
    global.prksSettlePdfAnnotationExport(runtime, 8, ['stamp']);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 9, materialized_pdf_annotation_revision: 0,
    });
    assert.equal(runtime.annotationRevisions.materialized, 0, 'a replacement lowers the revision');
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), []);
}

function aSnapshotReadAcrossASettledExportKeepsTheExportsList() {
    const runtime = runtimeWith({ coherent: 6, materialized: 4, claim: 6 });
    const fence = global.prksPdfAnnotationExportFence(runtime);
    global.prksSettlePdfAnnotationExport(runtime, 6, ['stamp']);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 6, materialized_pdf_annotation_revision: 6,
        pdf_missing_annotation_ids: [],
    }, fence);
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), ['stamp'], 'the read may name an older file');
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 6, materialized_pdf_annotation_revision: 6,
        pdf_missing_annotation_ids: ['other'],
    }, global.prksPdfAnnotationExportFence(runtime));
    assert.deepEqual(global.prksPdfAnnotationsMissingFromPdf(runtime), ['other'], 'a read after the export is newer');
    const later = global.prksPdfAnnotationExportFence(runtime);
    global.prksSettlePdfAnnotationExport(runtime, 6, []);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 7, materialized_pdf_annotation_revision: 0,
    }, later);
    assert.equal(runtime.annotationRevisions.materialized, 0, 'a later set proves the read newer');
}

async function theStaleRefusalDropsItsOwnClaim() {
    const { coordinator, runtime } = harness({ ack: 2 }, undefined);
    global.prksRequest = async () => ({ ok: false, status: 409, json: async () => ({ code: 'ANNOTATION_MATERIALIZATION_STALE' }) });
    await coordinator.requestFlush('materialize');
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), null, 'the refused claim is the one dropped');
}

function aClaimIsTakenOnlyWhenThePdfIsBehind() {
    const runtime = {};
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 4, materialized_pdf_annotation_revision: 4,
    });
    assert.equal(global.prksPdfAnnotationBytesBehind(runtime), false);
    assert.equal(global.prksClaimPdfAnnotationExport(runtime), false);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), null);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 6, materialized_pdf_annotation_revision: 4,
    });
    assert.equal(global.prksPdfAnnotationBytesBehind(runtime), true);
    assert.equal(global.prksClaimPdfAnnotationExport(runtime), true);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 6);
}

function settlingAnOlderExportKeepsTheNewerClaim() {
    const runtime = runtimeWith({ coherent: 7, materialized: 4, claim: 7 });
    global.prksSettlePdfAnnotationExport(runtime, 6);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 7, 'the newer claim stays');
    assert.equal(runtime.annotationRevisions.materialized, 6);
    global.prksSettlePdfAnnotationExport(runtime, 7);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), null);
    assert.equal(runtime.annotationRevisions.materialized, 7);
    global.prksSettlePdfAnnotationExport(runtime, 5);
    assert.equal(runtime.annotationRevisions.materialized, 7, 'a late settle never moves the PDF back');
    assert.equal(global.prksPdfAnnotationBytesBehind(runtime), false);
}

function aSnapshotNeverEndsTheClaim() {
    const runtime = runtimeWith({ coherent: 6, materialized: 4, claim: 6 });
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 6, materialized_pdf_annotation_revision: 6,
    });
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 6, 'the local install still owes the claim');
    assert.equal(global.prksPdfAnnotationBytesBehind(runtime), false);
    global.prksSettlePdfAnnotationExport(runtime, 6);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), null, 'only the settled install ends it');
}

function droppingAStaleClaimKeepsTheNewerClaim() {
    const runtime = runtimeWith({ coherent: 7, materialized: 4, claim: 7 });
    global.prksDropPdfAnnotationExportClaim(runtime, 6);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 7);
    global.prksDropPdfAnnotationExportClaim(runtime, undefined);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 7);
    global.prksDropPdfAnnotationExportClaim(runtime, 7);
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), null);
}

(async function main() {
    aClaimIsTakenOnlyWhenThePdfIsBehind();
    settlingAnOlderExportKeepsTheNewerClaim();
    droppingAStaleClaimKeepsTheNewerClaim();
    aSnapshotNeverEndsTheClaim();
    thePdfLacksOnlyWhatItsOwnExportOrSnapshotNamed();
    aSnapshotReadAcrossASettledExportKeepsTheExportsList();
    await theStaleRefusalDropsItsOwnClaim();
    await aNewerAckSkipsThePost();
    await aNewerSnapshotSkipsThePost();
    await anAckDuringSaveCopySkipsThePost();
    await aCurrentClaimIsSent();
    console.log('All ' + checks + ' superseded claim checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
