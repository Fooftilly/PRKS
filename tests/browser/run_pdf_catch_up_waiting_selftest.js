#!/usr/bin/env node
'use strict';

/**
 * The shipped catch-up (pdf-annotation-catch-up.js) counts itself as waiting from its call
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
        path.join(__dirname, '../../frontend/js/pdf-annotation-catch-up.js'), 'utf8');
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
        STALE_SNAPSHOT_RETRY_LIMIT: 5,
        runtime: { annotationMutationDurable: true },
        window: { prksOfflineRuntimeState: () => 'online' },
        isOnlineRuntime: () => ctx.window.prksOfflineRuntimeState() === 'online',
        stillLive: () => true,
        publishSnapshot: async () => {},
        deps: { worker: () => null, requestFlush: () => {} },
        prksWaitOutAnnotationMaterialization: () => new Promise((resolve) => { releaseWait = resolve; }),
        prksBeginAnnotationMaterializationGate: (runtime) => {
            seenAtGate.push(runtime._annotationCatchUpsWaiting);
            return false;
        },
        scheduleCatchUpProjectionRetry: () => { retries.push(ctx.runtime._annotationCatchUpBlocksMutation); },
        renderSyncIndicator: () => {},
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
        openAnnotationDocument: async () => {},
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

function projectingHarness() {
    const h = harness();
    const viewer = { enabled: [], setMutationEnabled(on) { this.enabled.push(on); } };
    const reads = [];
    const projected = [];
    Object.assign(h.ctx, {
        workId: 'W-1',
        prksWaitOutAnnotationMaterialization: async () => {},
        prksBeginAnnotationMaterializationGate: () => true,
        prksEndAnnotationMaterializationGate: () => {},
        liveAnnotationViewer: () => viewer,
        viewerBoundToManagedPath: () => true,
        applyCapability: async () => {},
        prksRequestAnnotationSnapshot: () => new Promise((resolve) => {
            reads.push((answer) => resolve({ response: answer, mark: null }));
        }),
        openAnnotationDocument: async () => {},
        applyAnnotationSnapshotToRuntime: (body) => { h.ctx.runtime.held = body.revision; return true; },
        restoreEffectiveViewerAnnotations: async () => { projected.push(h.ctx.runtime.held); },
        scheduleStaleSnapshotCatchUp: () => {},
    });
    h.ctx.runtime.mode = 'work';
    h.ctx.window.prksRefreshPendingPdfAnnotations = async () => {};
    h.ctx.window.prksPdfAnnotationBytesBehind = () => false;
    const ok = (revision) => ({ ok: true, json: async () => ({ revision }) });
    const failed = { ok: false };
    // As "Keep server" on a refusal without a body.
    const staleBaseFound = () => {
        const runtime = h.ctx.runtime;
        runtime._annotationStaleBaseSeq = (Number(runtime._annotationStaleBaseSeq) || 0) + 1;
        runtime._annotationStaleBaseOwed = runtime._annotationStaleBaseSeq;
        runtime._annotationCatchUpBlocksMutation = true;
    };
    return { ...h, viewer, reads, projected, ok, failed, staleBaseFound };
}

async function anOlderReadDoesNotLiftANewerStaleBase() {
    const { ctx, viewer, reads, projected, retries, ok, failed, staleBaseFound } = projectingHarness();
    const older = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads.length, 1, 'the older read is on its way');
    staleBaseFound();
    reads[0](ok(1));
    await older;
    assert.deepEqual(projected, [1], 'the older answer is only shown');
    assert.equal(ctx.runtime._annotationCatchUpBlocksMutation, true, 'markup stays read-only');
    assert.equal(viewer.enabled.includes(true), false, 'input never unlocks');
    assert.deepEqual(retries, [true], 'a newer read is owed');

    const failing = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[1](failed);
    await failing;
    assert.equal(ctx.runtime._annotationCatchUpBlocksMutation, true, 'a failed newer read keeps it');
    assert.deepEqual(retries, [true, true]);

    const fresh = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[2](ok(2));
    await fresh;
    assert.deepEqual(projected, [1, 2]);
    assert.equal(ctx.runtime._annotationCatchUpBlocksMutation, false, 'a read after the discard lifts it');
    assert.equal(ctx.runtime._annotationStaleBaseOwed, 0);
    assert.equal(viewer.enabled[viewer.enabled.length - 1], true, 'input unlocks');
}

async function aFailedQueueReadDoesNotLiftTheBlock() {
    const { ctx, viewer, reads, projected, retries, ok, staleBaseFound } = projectingHarness();
    staleBaseFound();
    let queueReadable = false;
    ctx.window.prksRefreshPendingPdfAnnotations = async () => (queueReadable ? [] : null);
    const unread = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[0](ok(1));
    await unread;
    assert.deepEqual(projected, [], 'the last overlay is not shown');
    assert.equal(ctx.runtime._annotationCatchUpBlocksMutation, true, 'markup stays read-only');
    assert.equal(viewer.enabled.includes(true), false, 'input never unlocks');
    assert.deepEqual(retries, [true], 'the queue is read again later');

    queueReadable = true;
    const read = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[1](ok(2));
    await read;
    assert.deepEqual(projected, [2]);
    assert.equal(ctx.runtime._annotationCatchUpBlocksMutation, false, 'a read queue lifts it');
}

async function anOfflineCatchUpIsNeverCounted() {
    const { ctx, seenAtGate } = harness();
    ctx.window.prksOfflineRuntimeState = () => 'offline';
    await ctx.maybeCatchUpMaterialization();
    assert.equal(ctx.runtime._annotationCatchUpsWaiting, undefined);
    assert.deepEqual(seenAtGate, []);
}

async function aBlockedCatchUpThatCannotRunTriesAgain() {
    const { ctx, seenAtGate, retries } = harness();
    ctx.runtime._annotationCatchUpBlocksMutation = true;
    ctx.window.prksOfflineRuntimeState = () => 'offline';
    await ctx.maybeCatchUpMaterialization();
    ctx.window.prksOfflineRuntimeState = () => 'online';
    ctx.runtime.annotationMutationDurable = false;
    await ctx.maybeCatchUpMaterialization();
    assert.deepEqual(seenAtGate, [], 'neither one reads');
    assert.deepEqual(retries, [true, true], 'each one tries again later');
}

async function aStaleBaseFoundDuringTheDirtyCheckKeepsInputLocked() {
    const { ctx, viewer, reads, projected, retries, ok } = projectingHarness();
    let answerDirty = null;
    ctx.window.prksPdfAnnotationBytesBehind = () => true;
    ctx.window.prksWorkHasUnresolvedPdfAnnotationOps = () => new Promise((resolve) => { answerDirty = resolve; });
    const first = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[0](ok(1));
    while (!answerDirty) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(projected, [1]);
    const runtime = ctx.runtime;
    runtime._annotationStaleBaseSeq = (Number(runtime._annotationStaleBaseSeq) || 0) + 1;
    runtime._annotationStaleBaseOwed = runtime._annotationStaleBaseSeq;
    runtime._annotationCatchUpBlocksMutation = true;
    answerDirty(true);
    await first;
    assert.equal(viewer.enabled.includes(true), false, 'input never unlocks');
    assert.equal(runtime._annotationCatchUpBlocksMutation, true, 'markup stays read-only');
    assert.deepEqual(retries, [true], 'the newer snapshot is read later');
}

async function aSnapshotOlderThanAnAppliedAckKeepsInputLocked() {
    const { ctx, viewer, reads, projected, retries, ok, failed } = projectingHarness();
    const staleRetries = [];
    ctx.scheduleStaleSnapshotCatchUp = () => { staleRetries.push(true); };
    ctx.window.prksPdfAnnotationSnapshotPredatesRuntime = () => true;
    const stale = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[0](ok(1));
    await stale;
    assert.deepEqual(projected, [], 'the older snapshot is not shown');
    assert.equal(viewer.enabled.includes(true), false, 'input stays locked until the retry projects');
    assert.deepEqual(staleRetries, [true], 'a fresh read follows');

    const failing = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[1](failed);
    await failing;
    assert.equal(viewer.enabled.includes(true), false, 'a failed read keeps input locked');
    assert.equal(retries.length > 0, true, 'and another read is owed');

    ctx.window.prksPdfAnnotationSnapshotPredatesRuntime = () => false;
    const fresh = ctx.maybeCatchUpMaterialization();
    await new Promise((resolve) => setImmediate(resolve));
    reads[2](ok(2));
    await fresh;
    assert.deepEqual(projected, [2]);
    assert.equal(viewer.enabled[viewer.enabled.length - 1], true, 'the retry that projects unlocks');
}

(async function main() {
    await aQueuedCatchUpCountsUntilItsGate();
    await aCatchUpThatMissesTheGateTriesAgain();
    await aProjectionIntoADestroyedViewerKeepsTheBlockAndEndsTheGate();
    await anOlderReadDoesNotLiftANewerStaleBase();
    await aFailedQueueReadDoesNotLiftTheBlock();
    await anOfflineCatchUpIsNeverCounted();
    await aBlockedCatchUpThatCannotRunTriesAgain();
    await aStaleBaseFoundDuringTheDirtyCheckKeepsInputLocked();
    await aSnapshotOlderThanAnAppliedAckKeepsInputLocked();
    console.log('All ' + checks + ' catch-up waiting checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
