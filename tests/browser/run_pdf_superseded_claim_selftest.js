#!/usr/bin/env node
'use strict';

/**
 * The shipped PDF export (works-pdf.js) sends no materialization claim that
 * the page already knows is stale. The server accepts only the current set
 * revision, so such a POST would only come back as a 409.
 */

const strict = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

function shippedExport() {
    const source = fs.readFileSync(
        path.join(__dirname, '../../frontend/js/components/works-pdf.js'), 'utf8');
    const marker = 'function materializationClaimSuperseded(';
    const at = source.indexOf(marker);
    assert.ok(at >= 0 && source.indexOf(marker, at + 1) < 0, 'one shipped claim check');
    const exportAt = source.indexOf('async function exportAndPersistPdfCopy(', at);
    assert.ok(exportAt > at, 'the export follows the claim check');
    const end = source.indexOf('\n    }\n', exportAt);
    assert.ok(end > exportAt, 'the export body closes');
    return source.slice(at, end + 6);
}

function harness(runtime, saveCopy) {
    const requests = [];
    const ctx = {
        Number,
        JSON,
        Error,
        Promise,
        runtime,
        workId: 'W-1',
        stillLive: () => true,
        liveAnnotationViewer: () => ({
            saveCopy: saveCopy || (async () => new Uint8Array([37, 80, 68, 70]).buffer),
        }),
        arrayBufferToBase64: () => 'JVBERg==',
        managedPdfApiPath: () => '',
        prksRequest: async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: false, status: 500, json: async () => ({}) };
        },
    };
    vm.createContext(ctx);
    vm.runInContext(shippedExport(), ctx);
    return { ctx, requests };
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
    const { ctx, requests } = harness({ _annotationAckSetRevision: 3 });
    assert.equal(await rejection(ctx.exportAndPersistPdfCopy(2)), 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(requests.length, 0, 'no request carries a claim known to be stale');
}

async function aNewerSnapshotSkipsThePost() {
    const { ctx, requests } = harness({ _annotationSnapshotSetRevision: 3 });
    assert.equal(await rejection(ctx.exportAndPersistPdfCopy(2)), 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(requests.length, 0);
}

async function anAckDuringSaveCopySkipsThePost() {
    let started = null;
    let release = null;
    const saving = new Promise((resolve) => { started = resolve; });
    const runtime = { _annotationAckSetRevision: 2 };
    const { ctx, requests } = harness(runtime, () => {
        started();
        return new Promise((resolve) => { release = () => resolve(new Uint8Array([37]).buffer); });
    });
    const done = rejection(ctx.exportAndPersistPdfCopy(2));
    await saving;
    runtime._annotationAckSetRevision = 3;
    release();
    assert.equal(await done, 'ANNOTATION_MATERIALIZATION_STALE');
    assert.equal(requests.length, 0, 'the claim is checked after saveCopy');
}

async function aCurrentClaimIsSent() {
    const { ctx, requests } = harness({ _annotationAckSetRevision: 2, _annotationSnapshotSetRevision: 1 });
    assert.equal(await rejection(ctx.exportAndPersistPdfCopy(2)), 'PDF save failed (500)');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/works/W-1/pdf');
    assert.equal(requests[0].body.materialized_annotation_set_revision, 2);
}

(async function main() {
    await aNewerAckSkipsThePost();
    await aNewerSnapshotSkipsThePost();
    await anAckDuringSaveCopySkipsThePost();
    await aCurrentClaimIsSent();
    console.log('All ' + checks + ' superseded claim checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
