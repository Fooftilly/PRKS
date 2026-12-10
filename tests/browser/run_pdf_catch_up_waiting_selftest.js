#!/usr/bin/env node
'use strict';

/**
 * The shipped catch-up (works-pdf.js) counts itself as waiting from its call
 * until it tries to take the gate. E2E settle checks read the count, so a
 * catch-up queued behind a materialization must not look settled in the
 * moment between that materialization's end and its own gate.
 */

const strict = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

function shippedCatchUp() {
    const source = fs.readFileSync(
        path.join(__dirname, '../../frontend/js/components/works-pdf.js'), 'utf8');
    const marker = 'function noteCatchUpWaiting(';
    const at = source.indexOf(marker);
    assert.ok(at >= 0 && source.indexOf(marker, at + 1) < 0, 'one shipped counter');
    const catchUpAt = source.indexOf('async function maybeCatchUpMaterialization(', at);
    assert.ok(catchUpAt > at, 'the catch-up follows the counter');
    const end = source.indexOf('\n    }\n', catchUpAt);
    assert.ok(end > catchUpAt, 'the catch-up body closes');
    return source.slice(at, end + 6);
}

function harness() {
    let releaseWait = null;
    const seenAtGate = [];
    const retries = [];
    const ctx = {
        Number,
        Promise,
        runtime: { annotationMutationDurable: true },
        window: { prksOfflineRuntimeState: () => 'online' },
        stillLive: () => true,
        prksWaitOutAnnotationMaterialization: () => new Promise((resolve) => { releaseWait = resolve; }),
        prksBeginAnnotationMaterializationGate: (runtime) => {
            seenAtGate.push(runtime._annotationCatchUpsWaiting);
            return false;
        },
        scheduleCatchUpProjectionRetry: () => { retries.push(ctx.runtime._annotationCatchUpBlocksMutation); },
    };
    vm.createContext(ctx);
    vm.runInContext(shippedCatchUp(), ctx);
    return { ctx, seenAtGate, retries, release: () => releaseWait() };
}

async function aQueuedCatchUpCountsUntilItsGate() {
    const { ctx, seenAtGate, release } = harness();
    const done = ctx.maybeCatchUpMaterialization();
    assert.equal(ctx.runtime._annotationCatchUpsWaiting, 1, 'counted from the call');
    release();
    await done;
    assert.deepEqual(seenAtGate, [1], 'still counted when it tries the gate');
    assert.equal(ctx.runtime._annotationCatchUpsWaiting, 0, 'released once the gate is tried');
}

async function aCatchUpThatMissesTheGateTriesAgain() {
    const { ctx, retries, release } = harness();
    ctx.runtime._annotationCatchUpBlocksMutation = true;
    const done = ctx.maybeCatchUpMaterialization();
    release();
    await done;
    assert.deepEqual(retries, [true], 'a stale base is read again later');
}

async function aProjectionIntoADestroyedViewerKeepsTheBlockAndEndsTheGate() {
    const { ctx, retries } = harness();
    const viewer = { enabled: [], setMutationEnabled(on) { this.enabled.push(on); } };
    const gate = [];
    Object.assign(ctx, {
        workId: 'W-1',
        prksWaitOutAnnotationMaterialization: async () => {},
        prksBeginAnnotationMaterializationGate: () => { gate.push('begin'); return true; },
        prksEndAnnotationMaterializationGate: () => { gate.push('end'); },
        liveAnnotationViewer: () => viewer,
        prksRequestAnnotationSnapshot: async () => ({
            response: { ok: true, json: async () => ({ canonical_annotation_set_revision: 2 }) },
            mark: null,
        }),
        applyAnnotationSnapshotToRuntime: () => true,
        restoreEffectiveViewerAnnotations: async () => {
            throw new Error('viewer destroyed');
        },
        scheduleStaleSnapshotCatchUp: () => {},
    });
    ctx.window.prksRefreshPendingPdfAnnotations = async () => {};
    await ctx.maybeCatchUpMaterialization();
    assert.deepEqual(gate, ['begin', 'end'], 'the gate ends');
    assert.equal(ctx.runtime._annotationCatchUpBlocksMutation, true, 'markup stays read-only');
    assert.equal(ctx.runtime.annotationMutationAllowed, false);
    assert.deepEqual(viewer.enabled, [false, false], 'input never unlocks');
    assert.deepEqual(retries, [true], 'a later catch-up projects again');
}

async function anOfflineCatchUpIsNeverCounted() {
    const { ctx, seenAtGate } = harness();
    ctx.window.prksOfflineRuntimeState = () => 'offline';
    await ctx.maybeCatchUpMaterialization();
    assert.equal(ctx.runtime._annotationCatchUpsWaiting, undefined);
    assert.deepEqual(seenAtGate, []);
}

(async function main() {
    await aQueuedCatchUpCountsUntilItsGate();
    await aCatchUpThatMissesTheGateTriesAgain();
    await aProjectionIntoADestroyedViewerKeepsTheBlockAndEndsTheGate();
    await anOfflineCatchUpIsNeverCounted();
    console.log('All ' + checks + ' catch-up waiting checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
