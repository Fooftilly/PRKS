#!/usr/bin/env node
'use strict';

/**
 * The shipped PDF export (works-pdf.js) sends no materialization claim that
 * the page already knows is stale. The server accepts only the current set
 * revision, so such a POST would only come back as a 409.
 * The claim lives in the runtime's annotation revision record
 * (pdf-annotation-state.js): settling or dropping one claim keeps a newer one.
 */

const strict = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
require('../../frontend/js/pdf-annotation-state.js');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

function shippedExport() {
    const source = fs.readFileSync(
        path.join(__dirname, '../../frontend/js/components/works-pdf.js'), 'utf8');
    const marker = 'function staleClaim(';
    const at = source.indexOf(marker);
    assert.ok(at >= 0 && source.indexOf(marker, at + 1) < 0, 'one shipped stale claim error');
    const exportAt = source.indexOf('async function exportAndPersistPdfCopy(', at);
    assert.ok(exportAt > at, 'the export follows the stale claim error');
    const end = source.indexOf('\n    }\n', exportAt);
    assert.ok(end > exportAt, 'the export body closes');
    return source.slice(at, end + 6);
}

function runtimeWith(revisions) {
    const runtime = {};
    global.prksNotePdfAnnotationSnapshot(runtime, {});
    Object.assign(runtime.annotationRevisions, revisions);
    return runtime;
}

function harness(revisions, saveCopy) {
    const runtime = runtimeWith(revisions);
    const requests = [];
    const ctx = {
        Number,
        JSON,
        Error,
        Object,
        Promise,
        window: global,
        runtime,
        workId: 'W-1',
        stillLive: () => true,
        liveAnnotationViewer: () => ({
            saveCopy: saveCopy || (async () => new Uint8Array([37, 80, 68, 70]).buffer),
        }),
        managedPdfApiPath: () => '',
        prksRequest: async (url, init) => {
            requests.push({ url, init });
            return { ok: false, status: 500, json: async () => ({}) };
        },
    };
    vm.createContext(ctx);
    vm.runInContext(shippedExport(), ctx);
    return { ctx, requests, runtime };
}

async function rejection(promise) {
    try {
        await promise;
    } catch (err) {
        return err.message;
    }
    return null;
}

async function aNewerAckSkipsThePost() {
    const { ctx, requests } = harness({ ack: 3 });
    assert.equal(await rejection(ctx.exportAndPersistPdfCopy(2)), 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(requests.length, 0, 'no request carries a claim known to be stale');
}

async function aNewerSnapshotSkipsThePost() {
    const { ctx, requests } = harness({ snapshot: 3 });
    assert.equal(await rejection(ctx.exportAndPersistPdfCopy(2)), 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(requests.length, 0);
}

async function anAckDuringSaveCopySkipsThePost() {
    let started = null;
    let release = null;
    const saving = new Promise((resolve) => { started = resolve; });
    const { ctx, requests, runtime } = harness({ ack: 2 }, () => {
        started();
        return new Promise((resolve) => { release = () => resolve(new Uint8Array([37]).buffer); });
    });
    const done = rejection(ctx.exportAndPersistPdfCopy(2));
    await saving;
    runtime.annotationRevisions.ack = 3;
    release();
    assert.equal(await done, 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(requests.length, 0, 'the claim is checked after saveCopy');
}

async function aCurrentClaimIsSent() {
    const { ctx, requests } = harness({ ack: 2, snapshot: 1 });
    assert.equal(await rejection(ctx.exportAndPersistPdfCopy(2)), 'PDF save failed (500)');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/works/W-1/pdf?materialized_annotation_set_revision=2');
    assert.equal(requests[0].init.headers['Content-Type'], 'application/pdf');
    assert.deepEqual(new Uint8Array(requests[0].init.body), new Uint8Array([37, 80, 68, 70]));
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

async function theStaleErrorNamesItsClaim() {
    const { ctx } = harness({ ack: 3 });
    try {
        await ctx.exportAndPersistPdfCopy(2);
        assert.fail('the export must refuse');
    } catch (err) {
        assert.equal(err.claimed, 2);
    }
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
    await theStaleErrorNamesItsClaim();
    await aNewerAckSkipsThePost();
    await aNewerSnapshotSkipsThePost();
    await anAckDuringSaveCopySkipsThePost();
    await aCurrentClaimIsSent();
    console.log('All ' + checks + ' superseded claim checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
