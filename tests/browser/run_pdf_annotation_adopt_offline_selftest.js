#!/usr/bin/env node
'use strict';

/**
 * Execute the real PDF byte-adoption step (pdf-annotation-catch-up.js) with a paused
 * unresolved-annotation-ops query. The test intentionally holds setupEligible
 * true so the connectivity guard itself, not an unrelated setup lifecycle
 * guard, must prevent a POST after an online -> offline transition.
 */
const strict = require('node:assert/strict');
require('../../frontend/js/pdf-annotation-state.js');
const { loadCatchUp } = require('./pdf_module_loader.js');

const { createPdfAnnotationCatchUp } = loadCatchUp();

/** The setup's adoption step over these page globals and request transport. */
async function actualAdoptionBranch(window, viewer, runtime, workId, setupEligible, abandonSetup,
    viewerAnnotations, isAnnotationObject, request, unexpectedProjection) {
    global.window = window;
    global.prksRequest = request;
    const catchUp = createPdfAnnotationCatchUp({
        runtime,
        workId,
        stillLive: () => true,
        setupEligible,
        abandonSetup,
        viewerAnnotations,
        isAnnotationObject,
        paintList: unexpectedProjection,
    });
    if (!await catchUp.adoptByteMarkup(viewer)) abandonSetup();
}

let checks = 0;

/** A runtime whose viewer shows the document of the set it read. */
function provenRuntime(viewer) {
    const file = '/api/assets/AS-1/content';
    return { viewer, viewerFilePath: file, annotationDocument: { file_path: file, source_sha256: 'a'.repeat(64) } };
}

async function runCase(initialState, stateAfterPending, hasUnresolvedOps = false) {
    let state = initialState;
    let pendingReadCount = 0;
    let subscriptionCount = 0;
    const listeners = new Set();
    const requests = [];
    let releasePending;
    const pendingRead = new Promise((resolve) => { releasePending = resolve; });
    const window = {
        prksOfflineRuntimeState: () => state,
        prksOfflineRuntimeSubscribe: (fn) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); subscriptionCount += 1; };
        },
        prksPdfAnnotationBytesBehind: global.prksPdfAnnotationBytesBehind,
        prksWorkHasUnresolvedPdfAnnotationOps: () => {
            pendingReadCount += 1;
            return pendingRead;
        },
    };
    const viewer = { getAnnotations: () => [] };
    const runtime = provenRuntime(viewer);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 0, materialized_pdf_annotation_revision: 0,
    });
    const working = actualAdoptionBranch(
        window, viewer, runtime, 'W-ADOPT',
        () => true, () => strict.fail('unexpected setup abandonment'),
        () => [], () => true,
        async (url, init, policy) => {
            requests.push({ url, method: init.method, stateAtRequest: state,
                hasAbortSignal: !!init.signal,
                cancellable: policy && policy.cancellableMutation === true });
            return { ok: true, json: async () => ({ adopted_count: 0 }) };
        },
        () => strict.fail('unexpected projection')
    );
    // A real async pending-ops query suspends this branch after the initial
    // online check. Switch network state while that Promise is unsettled.
    checks += 1;
    strict.equal(pendingReadCount, initialState === 'online' ? 1 : 0);
    state = stateAfterPending;
    releasePending(hasUnresolvedOps);
    await working;
    if (requests.length) {
        strict.equal(subscriptionCount, 1, 'adoption must unsubscribe from offline runtime');
    }
    strict.equal(listeners.size, 0, 'adoption never leaks an offline listener');
    return requests;
}

/* Suspend the real adoption branch at request dispatch and then signal an
 * offline transition. Browser network cancellation is asserted separately by
 * the coordinator tests; here the shipped caller must own a live signal and
 * retire its subscription when the request settles. */
async function adoptionAbortAfterQueue() {
    let state = 'online';
    const listeners = new Set();
    let resolveRequest;
    let signal = null;
    let policy = null;
    let requestCount = 0;
    const window = {
        prksOfflineRuntimeState: () => state,
        prksOfflineRuntimeSubscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        prksPdfAnnotationBytesBehind: global.prksPdfAnnotationBytesBehind,
        prksWorkHasUnresolvedPdfAnnotationOps: async () => false,
    };
    const viewer = { getAnnotations: () => [] };
    const runtime = provenRuntime(viewer);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 0, materialized_pdf_annotation_revision: 0,
    });
    const working = actualAdoptionBranch(
        window, viewer, runtime, 'W-ADOPT',
        () => true, () => strict.fail('unexpected abandon'),
        () => [], () => true,
        async (_url, init, requestPolicy) => {
            requestCount += 1;
            signal = init.signal;
            policy = requestPolicy;
            return new Promise((resolve) => { resolveRequest = resolve; });
        },
        () => strict.fail('unexpected projection')
    );
    // Allow async adoption setup (including the pending-ops microtask) to
    // reach dispatch without polling mutable state or waiting on a timer.
    await new Promise((resolve) => setImmediate(resolve));
    strict.ok(signal, 'adoption dispatched with an AbortSignal');
    strict.equal(listeners.size, 1);
    strict.equal(policy.cancellableMutation, true);
    state = 'offline';
    listeners.forEach((listener) => listener('offline'));
    strict.equal(signal.aborted, true, 'offline transition cancels the queued adoption');
    resolveRequest({ ok: true, json: async () => ({ adopted_count: 1 }) });
    await working;
    strict.equal(requestCount, 1, 'late aborted response must not fetch a new snapshot');
    strict.equal(listeners.size, 0, 'subscription is cleaned up after cancellation');
    checks += 6;
}

/* A viewer can be ready before it lists the PDF's own annotations. Adoption
 * MUST read the list only after the viewer says it holds them. */
async function adoptionWaitsForThePdfsOwnAnnotations() {
    const markup = { id: 'pdf-object-7-0', type: 9, rect: { origin: { x: 1, y: 2 }, size: { width: 3, height: 4 } } };
    let loaded = false;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const bodies = [];
    const window = {
        prksOfflineRuntimeState: () => 'online',
        prksOfflineRuntimeSubscribe: () => () => {},
        prksPdfAnnotationBytesBehind: global.prksPdfAnnotationBytesBehind,
        prksWorkHasUnresolvedPdfAnnotationOps: async () => false,
    };
    const viewer = {
        getAnnotations: () => (loaded ? [{ id: markup.id, raw: markup }] : []),
        whenAnnotationsLoaded: () => held,
    };
    const runtime = provenRuntime(viewer);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 0, materialized_pdf_annotation_revision: 0,
    });
    const working = actualAdoptionBranch(
        window, viewer, runtime, 'W-ADOPT',
        () => true, () => strict.fail('unexpected abandon'),
        (v) => v.getAnnotations().map((a) => a.raw), () => true,
        async (_url, init) => {
            bodies.push(JSON.parse(init.body));
            return { ok: true, json: async () => ({ adopted_count: 0 }) };
        },
        () => strict.fail('unexpected projection')
    );
    await new Promise((resolve) => setImmediate(resolve));
    strict.deepEqual(bodies, [], 'adoption waits while the viewer loads the PDF annotations');
    loaded = true;
    release();
    await working;
    strict.deepEqual(bodies, [{ viewer_annotations: [markup], asset_id: 'AS-1', source_sha256: 'a'.repeat(64) }], 'adoption sends the loaded markup');
    checks += 2;
}

async function aFailedAnnotationListAdoptsNothing() {
    // An empty list here would claim the PDF has no markup of its own.
    const bodies = [];
    const window = {
        prksOfflineRuntimeState: () => 'online',
        prksOfflineRuntimeSubscribe: () => () => {},
        prksPdfAnnotationBytesBehind: global.prksPdfAnnotationBytesBehind,
        prksWorkHasUnresolvedPdfAnnotationOps: async () => false,
    };
    const viewer = {
        getAnnotations: () => [],
        whenAnnotationsLoaded: () => Promise.reject(new Error('The reader could not list the PDF\'s annotations (error)')),
    };
    const runtime = provenRuntime(viewer);
    global.prksNotePdfAnnotationSnapshot(runtime, {
        canonical_annotation_set_revision: 0, materialized_pdf_annotation_revision: 0,
    });
    await actualAdoptionBranch(
        window, viewer, runtime, 'W-ADOPT',
        () => true, () => strict.fail('unexpected abandon'),
        (v) => v.getAnnotations().map((a) => a.raw), () => true,
        async (_url, init) => {
            bodies.push(JSON.parse(init.body));
            return { ok: true, json: async () => ({ adopted_count: 0 }) };
        },
        () => strict.fail('unexpected projection')
    );
    strict.deepEqual(bodies, [], 'no adoption request without the PDF\'s own list');
    checks += 1;
}

(async () => {
    await aFailedAnnotationListAdoptsNothing();
    await adoptionWaitsForThePdfsOwnAnnotations();
    await adoptionAbortAfterQueue();
    let calls = await runCase('online', 'online');
    strict.equal(calls.length, 1);
    strict.equal(calls[0].method, 'POST');
    strict.equal(calls[0].url, '/api/works/W-ADOPT/annotations/adopt');
    strict.equal(calls[0].stateAtRequest, 'online');
    strict.equal(calls[0].cancellable, true, 'adoption opts in to cancellation');
    strict.equal(calls[0].hasAbortSignal, true, 'adoption provides abort signal');
    checks += 6;

    for (const destination of ['offline', 'reconnecting']) {
        calls = await runCase('online', destination);
        strict.deepEqual(calls, [], destination + ' must never emit adoption POST');
        checks += 1;
    }

    calls = await runCase('offline', 'offline');
    strict.deepEqual(calls, [], 'an initially offline viewer must not adopt');
    checks += 1;

    calls = await runCase('online', 'online', true);
    strict.deepEqual(calls, [], 'unresolved durable ops must still block adoption');
    checks += 1;

    // A cached base that arrives after the user left the Work is not applied.
    let live = true;
    let answerCache = null;
    const adopted = [];
    global.window = {
        prksPdfAnnotationExportFence: () => 0,
        prksLoadAcknowledgedPdfAnnotationSnapshot: () => new Promise((resolve) => { answerCache = resolve; }),
        prksAdoptPdfAnnotationSnapshot: () => { adopted.push(true); return true; },
    };
    global.prksRequest = () => Promise.reject(new Error('offline'));
    const retiredRuntime = {};
    const retired = createPdfAnnotationCatchUp({
        runtime: retiredRuntime,
        workId: 'W-1',
        stillLive: () => live,
        setupEligible: () => live,
        paintList: () => { adopted.push('painted'); },
    });
    const baseRead = retired.readInitialBase();
    while (!answerCache) await new Promise((resolve) => setImmediate(resolve));
    live = false;
    answerCache({ items: [], annotations: [] });
    strict.equal(await baseRead, false);
    strict.deepEqual(adopted, [], 'a retired setup applies and paints nothing');
    strict.notEqual(retiredRuntime.annotationBaseReady, true);
    checks += 3;

    process.stdout.write(`${checks} checks passed (PDF adoption offline race)\n`);
})().catch((err) => {
    process.stderr.write(String(err.stack || err) + '\n');
    process.exitCode = 1;
});
