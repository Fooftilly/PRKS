#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '../..');
const api = require(path.join(rootDir, 'frontend/js/request-coordinator.js'));
const syncCore = require(path.join(rootDir, 'frontend/js/sync-reconcile.js'));
globalThis.prksSyncReconcile = syncCore;

const {
    createPrksRequestCoordinator,
    createPrksLibraryEpoch,
    prksIsAbortError,
    prksResponseIsShared,
    prksSharedResponseStart,
    PRKS_REQUEST_BURST_FRESH_MS,
} = api;

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}

function abortErr() {
    if (typeof DOMException === 'function') {
        try {
            return new DOMException('The operation was aborted.', 'AbortError');
        } catch (_e) {
            /* fall through */
        }
    }
    const e = new Error('The operation was aborted.');
    e.name = 'AbortError';
    return e;
}

function jsonResponse(body, status, extraHeaders) {
    const json = JSON.stringify(body == null ? {} : body);
    const headers = Object.assign(
        {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(json)),
        },
        extraHeaders || {}
    );
    return new Response(json, { status: status || 200, headers: headers });
}

function flush() {
    return new Promise(function (resolve) {
        setImmediate(resolve);
    });
}

async function waitUntil(pred, tries) {
    const n = tries == null ? 40 : tries;
    for (let i = 0; i < n; i++) {
        if (pred()) return true;
        await flush();
    }
    return pred();
}

async function drain(box, pending) {
    const all = Promise.all(pending);
    for (let i = 0; i < 80; i++) {
        box.calls.forEach(function (c) {
            if (c._settled) return;
            c._settled = true;
            try {
                c.resolve(jsonResponse({ ok: true }));
            } catch (_e) {
                /* already settled */
            }
        });
        const status = await Promise.race([
            all.then(function () {
                return 'done';
            }),
            new Promise(function (resolve) {
                setImmediate(function () {
                    resolve('tick');
                });
            }),
        ]);
        if (status === 'done') return;
    }
    await all;
}

function makeDeferredFetch() {
    const calls = [];
    const fetchImpl = function (url, init) {
        let resolve;
        let reject;
        const promise = new Promise(function (res, rej) {
            resolve = res;
            reject = rej;
        });
        const rec = {
            url: String(url),
            init: init || {},
            resolve: resolve,
            reject: reject,
            aborted: false,
        };
        if (init && init.signal) {
            if (init.signal.aborted) {
                rec.aborted = true;
                return Promise.reject(abortErr());
            }
            init.signal.addEventListener('abort', function () {
                rec.aborted = true;
                reject(abortErr());
            });
        }
        calls.push(rec);
        return promise;
    };
    return { fetchImpl: fetchImpl, calls: calls };
}

function makeCoordinator(extra) {
    extra = extra || {};
    let nowMs = extra.nowMs == null ? 1000 : extra.nowMs;
    const sleeps = [];
    const sleep =
        extra.sleep ||
        function (ms, signal) {
            sleeps.push(ms);
            if (signal && signal.aborted) return Promise.reject(abortErr());
            return Promise.resolve();
        };
    const fetchBundle = extra.fetchBundle || makeDeferredFetch();
    const coord = createPrksRequestCoordinator({
        fetchImpl: extra.fetchImpl || fetchBundle.fetchImpl,
        now: extra.now || function () {
            return nowMs;
        },
        sleep: sleep,
        random: extra.random || function () {
            return 0.5;
        },
        origin: extra.origin || 'http://127.0.0.1',
        setTimeout: extra.setTimeout,
        clearTimeout: extra.clearTimeout,
        readHeaderTimeoutMs: extra.readHeaderTimeoutMs,
        online: extra.online,
    });
    coord.__now = function (v) {
        nowMs = v;
    };
    coord.__sleeps = sleeps;
    coord.__calls = fetchBundle.calls;
    return coord;
}

function isAbort(err) {
    return prksIsAbortError(err) || (err && err.name === 'AbortError');
}

async function expectAbort(promise) {
    try {
        await promise;
        return false;
    } catch (err) {
        return isAbort(err);
    }
}

async function testReadBound() {
    const box = makeDeferredFetch();
    let active = 0;
    let peak = 0;
    const fetchImpl = function (url, init) {
        active += 1;
        if (active > peak) peak = active;
        const p = box.fetchImpl(url, init);
        return p.finally(function () {
            active -= 1;
        });
    };
    const coord = makeCoordinator({ fetchImpl: fetchImpl, fetchBundle: box });
    const pending = [];
    for (let i = 0; i < 10; i++) {
        pending.push(coord.prksRequest('/api/items/' + i));
    }
    await waitUntil(function () {
        return box.calls.length >= 4;
    });
    const snap = coord.snapshot();
    const okPeak = peak <= 4 && snap.current.activeReads <= 4 && snap.peaks.activeReads <= 4;
    const okQueued = snap.current.queuedForegroundReads === 6;
    await drain(box, pending);
    record('read bound never exceeds 4', okPeak && peak <= 4, 'peak=' + peak);
    record('read bound queues remainder', okQueued, 'queued=' + snap.current.queuedForegroundReads);
}

function makeReadDeadlineClock() {
    let nextId = 1;
    const pending = new Map();
    return {
        setTimeout: function (fn, ms) {
            const id = nextId++;
            pending.set(id, { fn: fn, ms: ms });
            return id;
        },
        clearTimeout: function (id) { pending.delete(id); },
        pendingCount: function () { return pending.size; },
        fireOne: function (ms) {
            const entry = Array.from(pending.entries()).find(function (x) {
                return x[1].ms === ms;
            });
            if (!entry) throw Error('Missing timer at ' + ms + 'ms');
            pending.delete(entry[0]);
            entry[1].fn();
        },
    };
}

async function testStalledReadHeaderDeadline() {
    const clock = makeReadDeadlineClock();
    const calls = [];
    const signals = installReachabilitySpies();
    try {
        const coord = makeCoordinator({
            fetchImpl: function (url, init) {
                return new Promise(function (resolve, reject) {
                    // Deliberately ignore the abort signal to reproduce the
                    // provider stall that can pin every coordinator slot.
                    calls.push({ url: url, init: init, resolve: resolve, reject: reject });
                });
            },
            setTimeout: clock.setTimeout,
            clearTimeout: clock.clearTimeout,
            readHeaderTimeoutMs: 1000,
        });
        const pending = [];
        for (let i = 0; i < 5; i++) {
            pending.push(coord.prksRequest('/api/stalled/' + i).then(
                function (r) { return { response: r }; },
                function (err) { return { error: err }; }
            ));
        }
        record('read header timeout queues fifth request behind four stalled reads',
            calls.length === 4 && coord.snapshot().current.queuedForegroundReads === 1,
            'calls=' + calls.length);
        clock.fireOne(1000);
        const timedOut = await pending[0];
        await waitUntil(function () { return calls.length === 5; });
        record('header deadline fails first caller with a named TimeoutError',
            timedOut.error && timedOut.error.name === 'TimeoutError' && calls[0].init.signal.aborted,
            timedOut.error && timedOut.error.name);
        record('deadline freed an occupied slot and launched fifth queued GET',
            coord.snapshot().current.activeReads === 4 &&
            coord.snapshot().current.queuedForegroundReads === 0,
            'reads=' + coord.snapshot().current.activeReads);
        const failedBeforeLate = coord.snapshot().counts.failed;
        // Resolving the abandoned request must not publish a cache value,
        // emit a connectivity signal, or release the same slot twice.
        calls[0].resolve(jsonResponse([{ id: 'obsolete' }]));
        await flush();
        record('late response cannot publish stale server reachability',
            signals.success === 0 && signals.failure === 0 &&
            coord.snapshot().counts.failed === failedBeforeLate &&
            coord.snapshot().current.activeReads === 4,
            'health=' + signals.success + '/' + signals.failure);
        for (let i = 1; i < 5; i++) calls[i].resolve(jsonResponse([{ id: i }]));
        const settled = await Promise.all(pending);
        record('healthy queued read completes without duplicating old failure',
            settled.slice(1).every(function (x) { return x.response && x.response.ok; }) &&
            coord.snapshot().current.activeReads === 0 &&
            clock.pendingCount() === 0,
            'reads=' + coord.snapshot().current.activeReads);
        record('ordinary successful reads still signal reachability',
            signals.success === 4 && signals.failure === 0,
            'success=' + signals.success);

        // Identity of the timed-out dedupe flight must not poison a new GET.
        const abandoned = coord.prksRequest('/api/same').catch(function (e) { return e; });
        clock.fireOne(1000);
        const expired = await abandoned;
        const renewed = coord.prksRequest('/api/same');
        record('re-request after timeout does not join the expired dedupe flight',
            expired.name === 'TimeoutError' &&
            calls.filter(function (c) { return c.url === '/api/same'; }).length === 2,
            'requests=' + calls.length);
        calls[calls.length - 1].resolve(jsonResponse([{ id: 'fresh' }]));
        await renewed;
        const beforeLateReject = coord.snapshot().counts.failed;
        calls[calls.length - 2].reject(new TypeError('late obsolete transport failure'));
        await flush();
        record('late rejection cannot poison newer flight or double-count error',
            coord.snapshot().current.activeReads === 0 &&
            coord.snapshot().counts.failed === beforeLateReject,
            'failed=' + coord.snapshot().counts.failed);
    } finally {
        clearReachabilitySpies();
    }

    // If the transport honors AbortSignal, the watchdog must surface a
    // TimeoutError (not the transport's incidental AbortError).
    {
        const clock = makeReadDeadlineClock();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({
            fetchBundle: box, setTimeout: clock.setTimeout,
            clearTimeout: clock.clearTimeout, readHeaderTimeoutMs: 1000,
        });
        const pending = coord.prksRequest('/api/abort-aware').then(
            function () { return null; },
            function (err) { return err; }
        );
        record('abort-aware read installs a header deadline',
            clock.pendingCount() === 1 && box.calls.length === 1, 'timers=' + clock.pendingCount());
        clock.fireOne(1000);
        const err = await pending;
        record('watchdog keeps TimeoutError even when abort-aware fetch rejects',
            err && err.name === 'TimeoutError' && box.calls[0].aborted &&
            coord.snapshot().current.activeReads === 0 && clock.pendingCount() === 0,
            err && err.name);
    }

    // Managed PDF byte requests retain the explicit no-short-header-deadline
    // exception; a long streamed response body also remains out of scope.
    {
        const clock = makeReadDeadlineClock();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({
            fetchBundle: box, setTimeout: clock.setTimeout,
            clearTimeout: clock.clearTimeout, readHeaderTimeoutMs: 1000,
        });
        const pdf = coord.prksRequest('/api/assets/AS-managed/content');
        record('managed PDF GET does not install ordinary metadata header watchdog',
            clock.pendingCount() === 0, 'timers=' + clock.pendingCount());
        box.calls[0].resolve(jsonResponse({ ok: true }));
        await pdf;
    }
}

async function testBackgroundBoundAndPreferFg() {
    const box = makeDeferredFetch();
    let activeBg = 0;
    let peakBg = 0;
    const fetchImpl = function (url, init) {
        const isBg = String(url).indexOf('/api/bg/') === 0;
        if (isBg) {
            activeBg += 1;
            if (activeBg > peakBg) peakBg = activeBg;
        }
        const p = box.fetchImpl(url, init);
        return p.finally(function () {
            if (isBg) activeBg -= 1;
        });
    };
    const coord = makeCoordinator({ fetchImpl: fetchImpl, fetchBundle: box });
    const fg = [];
    for (let i = 0; i < 3; i++) fg.push(coord.prksRequest('/api/fg/' + i));
    const bg1 = coord.prksRequest('/api/bg/1', {}, { priority: 'background' });
    const bg2 = coord.prksRequest('/api/bg/2', {}, { priority: 'background' });
    await waitUntil(function () {
        return box.calls.length >= 4;
    });
    const snap = coord.snapshot();
    const bgCalls = box.calls.filter(function (c) {
        return String(c.url).indexOf('/api/bg/') === 0;
    });
    record('background active never exceeds 1', peakBg <= 1 && bgCalls.length === 1 && snap.current.activeBackgroundReads <= 1, 'peakBg=' + peakBg);

    const extraFg = coord.prksRequest('/api/fg/queued');
    await flush();
    const beforeRelease = box.calls.map(function (c) {
        return c.url;
    });
    const firstFg = box.calls.find(function (c) {
        return String(c.url).indexOf('/api/fg/0') !== -1;
    });
    firstFg.resolve(jsonResponse([]));
    await waitUntil(function () {
        return box.calls.some(function (c) {
            return String(c.url).indexOf('/api/fg/queued') !== -1;
        });
    });
    const afterUrls = box.calls.map(function (c) {
        return c.url;
    });
    const startedQueuedFg = afterUrls.indexOf('/api/fg/queued') !== -1;
    const startedSecondBg = afterUrls.filter(function (u) {
        return String(u).indexOf('/api/bg/') === 0;
    }).length === 1;
    record('queued foreground starts before queued background', startedQueuedFg && startedSecondBg, afterUrls.join(','));
    await drain(box, fg.concat([bg1, bg2, extraFg]));
    void beforeRelease;
}

async function testReadMutationOverlap() {
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box });
    const mut = coord.prksRequest('/api/works/1', { method: 'PATCH', body: '{}' });
    await waitUntil(function () {
        return box.calls.length === 1;
    });
    const read = coord.prksRequest('/api/works/1');
    await waitUntil(function () {
        return box.calls.length === 2;
    });
    const snap = coord.snapshot();
    record(
        'read may overlap one mutation',
        snap.current.activeMutation === 1 && snap.current.activeReads === 1 && box.calls.length === 2,
        'mut=' + snap.current.activeMutation + ' reads=' + snap.current.activeReads
    );
    box.calls[0].resolve(jsonResponse({ ok: true }));
    box.calls[1].resolve(jsonResponse({ id: '1' }));
    await Promise.all([mut, read]);
}

async function testMutationFifo() {
    const box = makeDeferredFetch();
    let peakMut = 0;
    let activeMut = 0;
    const fetchImpl = function (url, init) {
        activeMut += 1;
        if (activeMut > peakMut) peakMut = activeMut;
        const p = box.fetchImpl(url, init);
        return p.finally(function () {
            activeMut -= 1;
        });
    };
    const coord = makeCoordinator({ fetchImpl: fetchImpl, fetchBundle: box });
    const a = coord.prksRequest('/api/a', { method: 'POST', body: 'a' });
    const b = coord.prksRequest('/api/b', { method: 'POST', body: 'b' });
    const c = coord.prksRequest('/api/c', { method: 'POST', body: 'c' });
    await waitUntil(function () {
        return box.calls.length === 1;
    });
    record('mutation bound is 1', peakMut === 1 && box.calls.length === 1 && box.calls[0].url === '/api/a', 'peak=' + peakMut);
    box.calls[0].resolve(jsonResponse({ n: 1 }));
    await waitUntil(function () {
        return box.calls.length === 2;
    });
    record('mutation fifo second is b', box.calls[1].url === '/api/b', box.calls[1].url);
    box.calls[1].resolve(jsonResponse({ n: 2 }));
    await waitUntil(function () {
        return box.calls.length === 3;
    });
    record('mutation fifo third is c', box.calls[2].url === '/api/c', box.calls[2].url);
    box.calls[2].resolve(jsonResponse({ n: 3 }));
    await Promise.all([a, b, c]);
    record('mutation peak never exceeds 1', peakMut === 1, 'peak=' + peakMut);
}

async function testOptInCancellableMutation() {
    // A queued PDF adoption is dropped if its network state changes while a
    // different mutation owns the single FIFO slot. The durable foreground
    // mutation is never cancelled or reordered.
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box });
    const first = coord.prksRequest('/api/normal', { method: 'POST' });
    const controller = new AbortController();
    const adopted = coord.prksRequest('/api/works/W/annotations/adopt',
        { method: 'POST', signal: controller.signal },
        { cancellableMutation: true });
    controller.abort();
    box.calls[0].resolve(jsonResponse({ ok: true }));
    await first;
    record('aborted queued adoption rejects without transport',
        await expectAbort(adopted) && box.calls.length === 1
        && coord.snapshot().counts.aborted >= 1, String(box.calls.length));

    // Cancellation after transport starts must also be classified as abort,
    // not as a reachability failure that could trigger a reconnect loop.
    try {
        const reports = installReachabilitySpies();
        const held = makeDeferredFetch();
        const running = makeCoordinator({ fetchBundle: held });
        const abortRunning = new AbortController();
        const started = running.prksRequest('/api/works/W/annotations/adopt',
            { method: 'POST', signal: abortRunning.signal },
            { cancellableMutation: true });
        await waitUntil(() => held.calls.length === 1);
        abortRunning.abort();
        record('cancelling in-flight adoption is not a reachability failure',
            await expectAbort(started) && reports.success === 0
            && reports.failure === 0 && running.snapshot().counts.aborted === 1,
            'success=' + reports.success + ' failure=' + reports.failure);
    } finally {
        clearReachabilitySpies();
    }

    const images = makeDeferredFetch();
    const imageCoordinator = makeCoordinator({ fetchBundle: images });
    const asked = ['/api/works/W/thumbnail?page=2', '/api/persons/P/profile-image?v=1', '/api/works/W']
        .flatMap(url => [imageCoordinator.prksRequest(url), imageCoordinator.prksRequest(url)]);
    await waitUntil(() => images.calls.length >= 3);
    await drain(images, asked);
    record('each image read goes to the server, also with a query; equal reads of a record are joined',
        images.calls.length === 5, images.calls.map(call => call.url).join(' '));

    // Even the first mutation may be waiting on the async Library epoch
    // lookup. Cancellation must propagate through that adapter before fetch.
    let sessionStarted = false;
    let finishSession;
    const dispatched = [];
    const epoch = createPrksLibraryEpoch({
        sessionTimeoutMs: 60000,
        fetchImpl: function (url, init) {
            if (url === '/api/session') {
                sessionStarted = true;
                return new Promise(function (resolve) { finishSession = resolve; });
            }
            dispatched.push({ url, init });
            return Promise.resolve(jsonResponse({ ok: true }));
        },
    });
    const gated = makeCoordinator({ fetchImpl: epoch.fetch });
    const abortEpoch = new AbortController();
    const pending = gated.prksRequest('/api/works/W/annotations/adopt',
        { method: 'POST', signal: abortEpoch.signal },
        { cancellableMutation: true });
    await waitUntil(() => sessionStarted);
    abortEpoch.abort();
    const didAbort = await expectAbort(pending);
    record('epoch-header wait cannot dispatch an aborted adoption',
        didAbort && dispatched.length === 0, JSON.stringify(dispatched));
    finishSession(jsonResponse({ library: { epoch: '3' } }));
    await flush();
    record('late epoch read cannot re-dispatch cancelled adoption',
        dispatched.length === 0, String(dispatched.length));

    // Default durable mutations intentionally ignore post-enqueue cancellation.
    const durable = makeDeferredFetch();
    const defaultCoord = makeCoordinator({ fetchBundle: durable });
    const defaultSignal = new AbortController();
    const normal = defaultCoord.prksRequest('/api/sync/operations',
        { method: 'POST', signal: defaultSignal.signal });
    defaultSignal.abort();
    record('durable mutation signal remains unmanaged by default',
        durable.calls.length === 1 && !durable.calls[0].init.signal, '');
    durable.calls[0].resolve(jsonResponse({ ok: true }));
    await normal;

    // A caller can end the answer's download, not the request before its answer.
    const headers = makeDeferredFetch();
    const body = new AbortController();
    const answered = makeCoordinator({ fetchBundle: headers })
        .prksRequest('/api/sync/operations', { method: 'POST' }, { bodySignal: body.signal });
    const transport = headers.calls[0].init.signal;
    headers.calls[0].resolve(jsonResponse({ ok: true }));
    await answered;
    const kept = !transport.aborted;
    body.abort();
    record('a body signal ends the download of an answered mutation', kept && transport.aborted, String(kept));

    const waiting = makeDeferredFetch();
    const early = new AbortController();
    const unanswered = makeCoordinator({ fetchBundle: waiting })
        .prksRequest('/api/sync/operations', { method: 'POST' }, { bodySignal: early.signal });
    early.abort();
    record('a body signal does not cancel a mutation that waits for its answer',
        !waiting.calls[0].init.signal.aborted, '');
    waiting.calls[0].resolve(jsonResponse({ ok: true }));
    await unanswered;
}

async function testDedupe() {
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box });
    const p1 = coord.prksRequest('/api/works');
    const p2 = coord.prksRequest('/api/works');
    const p3 = coord.prksRequest('/api/works');
    await waitUntil(function () {
        return box.calls.length === 1;
    });
    record('three identical GETs one fetchImpl', box.calls.length === 1, 'calls=' + box.calls.length);
    box.calls[0].resolve(jsonResponse([{ id: 'W1' }], 200, { 'X-Request-ID': 'rid-1', ETag: '"e1"' }));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    const t1 = await r1.text();
    const t2 = await r2.text();
    const t3 = await r3.text();
    record(
        'each caller gets independent consumable Response',
        t1 === t2 && t2 === t3 && r1 !== r2 && r2 !== r3 && r1.headers.get('X-Request-ID') === 'rid-1',
        ''
    );

    const qBox = makeDeferredFetch();
    const qCoord = makeCoordinator({ fetchBundle: qBox });
    const qa = qCoord.prksRequest('/api/search?q=a&author=b');
    const qb = qCoord.prksRequest('/api/search?author=b&q=a');
    await waitUntil(function () {
        return qBox.calls.length === 2;
    });
    record('distinct query strings do not dedupe', qBox.calls.length === 2, 'calls=' + qBox.calls.length);
    qBox.calls.forEach(function (c) {
        c.resolve(jsonResponse([]));
    });
    await Promise.all([qa, qb]);

    const rBox = makeDeferredFetch();
    const rCoord = makeCoordinator({ fetchBundle: rBox });
    const ra = rCoord.prksRequest('/api/works', { headers: { Range: 'bytes=0-10' } });
    const rb = rCoord.prksRequest('/api/works', { headers: { Range: 'bytes=0-10' } });
    await waitUntil(function () {
        return rBox.calls.length === 2;
    });
    record('Range requests do not dedupe', rBox.calls.length === 2, 'calls=' + rBox.calls.length);
    rBox.calls.forEach(function (c) {
        c.resolve(jsonResponse([]));
    });
    await Promise.all([ra, rb]);

    const dBox = makeDeferredFetch();
    const dCoord = makeCoordinator({ fetchBundle: dBox });
    const da = dCoord.prksRequest('/api/works', {}, { dedupe: false });
    const db = dCoord.prksRequest('/api/works', {}, { dedupe: false });
    await waitUntil(function () {
        return dBox.calls.length === 2;
    });
    record('dedupe:false does not dedupe', dBox.calls.length === 2, 'calls=' + dBox.calls.length);
    dBox.calls.forEach(function (c) {
        c.resolve(jsonResponse([]));
    });
    await Promise.all([da, db]);
}

async function testSubscriberAbort() {
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box });
    const acA = new AbortController();
    const acB = new AbortController();
    const pA = coord.prksRequest('/api/works', { signal: acA.signal });
    const pB = coord.prksRequest('/api/works', { signal: acB.signal });
    await waitUntil(function () {
        return box.calls.length === 1;
    });
    acA.abort();
    const aAborted = await expectAbort(pA);
    record('subscriber A abort yields AbortError', aAborted, '');
    await flush();
    record('underlying fetch remains active after one abort', box.calls.length === 1 && box.calls[0].aborted === false, 'aborted=' + box.calls[0].aborted);
    box.calls[0].resolve(jsonResponse([{ id: 'ok' }]));
    const rB = await pB;
    const bodyB = await rB.json();
    record('subscriber B completes normally', Array.isArray(bodyB) && bodyB[0].id === 'ok', '');

    const box2 = makeDeferredFetch();
    const coord2 = makeCoordinator({ fetchBundle: box2 });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const q1 = coord2.prksRequest('/api/folders', { signal: ac1.signal });
    const q2 = coord2.prksRequest('/api/folders', { signal: ac2.signal });
    await waitUntil(function () {
        return box2.calls.length === 1;
    });
    ac1.abort();
    ac2.abort();
    const bothAbort = (await expectAbort(q1)) && (await expectAbort(q2));
    await waitUntil(function () {
        return box2.calls[0].aborted === true;
    });
    record('all subscribers abort underlying controller', bothAbort && box2.calls[0].aborted === true, '');

    const box3 = makeDeferredFetch();
    const coord3 = makeCoordinator({ fetchBundle: box3 });
    const blockers = [];
    for (let i = 0; i < 4; i++) blockers.push(coord3.prksRequest('/api/block/' + i));
    await waitUntil(function () {
        return box3.calls.length === 4;
    });
    const orphanAc = new AbortController();
    const orphan = coord3.prksRequest('/api/orphan', { signal: orphanAc.signal });
    await flush();
    record('queued orphan exists before abort', coord3.snapshot().current.queuedForegroundReads === 1, '');
    orphanAc.abort();
    const orphanAborted = await expectAbort(orphan);
    await flush();
    const snap = coord3.snapshot();
    const orphanCalled = box3.calls.some(function (c) {
        return String(c.url).indexOf('/api/orphan') !== -1;
    });
    record('queued orphaned request is removed', orphanAborted && snap.current.queuedForegroundReads === 0 && !orphanCalled, 'queued=' + snap.current.queuedForegroundReads);
    box3.calls.forEach(function (c) {
        c.resolve(jsonResponse([]));
    });
    await Promise.all(blockers);
}

async function testRetry() {
    async function retryCase(name, failFactory, expectRetries, expectFinalOk) {
        const calls = [];
        const fetchImpl = function (url, init) {
            const n = calls.length;
            calls.push({ url: url, init: init });
            const outcome = failFactory(n);
            if (outcome && outcome.reject) return Promise.reject(outcome.reject);
            return Promise.resolve(outcome.response);
        };
        const sleeps = [];
        const coord = makeCoordinator({
            fetchImpl: fetchImpl,
            sleep: function (ms, signal) {
                sleeps.push(ms);
                if (signal && signal.aborted) return Promise.reject(abortErr());
                return Promise.resolve();
            },
        });
        let final;
        let err = null;
        try {
            final = await coord.prksRequest('/api/works');
        } catch (e) {
            err = e;
        }
        const retries = coord.snapshot().counts.retries;
        const okCount = expectRetries === retries && calls.length === expectRetries + 1;
        const okResult = expectFinalOk ? final && final.ok && !err : !expectFinalOk;
        record(name, okCount && okResult, 'calls=' + calls.length + ' retries=' + retries);
        return { calls: calls, sleeps: sleeps, coord: coord, final: final, err: err };
    }

    await retryCase(
        'network error retries',
        function (n) {
            if (n < 2) return { reject: new TypeError('network') };
            return { response: jsonResponse([]) };
        },
        2,
        true
    );
    await retryCase(
        '502 retries',
        function (n) {
            if (n < 2) return { response: jsonResponse({}, 502) };
            return { response: jsonResponse([]) };
        },
        2,
        true
    );
    await retryCase(
        '503 retries',
        function (n) {
            if (n < 2) return { response: jsonResponse({}, 503) };
            return { response: jsonResponse([]) };
        },
        2,
        true
    );
    await retryCase(
        '504 retries',
        function (n) {
            if (n < 2) return { response: jsonResponse({}, 504) };
            return { response: jsonResponse([]) };
        },
        2,
        true
    );

    const max = await retryCase(
        'max is initial plus two retries',
        function () {
            return { reject: new TypeError('network') };
        },
        2,
        false
    );
    record('exhausted retry still three attempts', max.calls.length === 3, 'calls=' + max.calls.length);

    async function noRetry(name, factory, method, online, policy) {
        const calls = [];
        const fetchImpl = function (url, init) {
            calls.push(1);
            return factory();
        };
        const coord = makeCoordinator({
            fetchImpl: fetchImpl,
            sleep: function () {
                throw new Error('sleep should not run');
            },
            online: online,
        });
        const opts = method ? { method: method, body: '{}' } : {};
        try {
            await coord.prksRequest('/api/works', opts, policy);
        } catch (_e) {
            /* expected for network */
        }
        record(name, calls.length === 1 && coord.snapshot().counts.retries === 0, 'calls=' + calls.length);
    }

    await noRetry('404 does not retry', function () {
        return Promise.resolve(jsonResponse({}, 404));
    });
    await noRetry('409 does not retry', function () {
        return Promise.resolve(jsonResponse({}, 409));
    });
    await noRetry('500 does not retry', function () {
        return Promise.resolve(jsonResponse({}, 500));
    });
    await noRetry(
        'POST does not retry',
        function () {
            return Promise.reject(new TypeError('network'));
        },
        'POST'
    );
    await noRetry(
        'a network error while the browser is offline does not retry a read with an offline fallback',
        function () {
            return Promise.reject(new TypeError('network'));
        },
        undefined,
        function () {
            return false;
        },
        { offlineFallback: true }
    );
    {
        let failures = 1;
        const calls = [];
        const coord = makeCoordinator({
            fetchImpl: function () {
                calls.push(1);
                if (failures > 0) {
                    failures -= 1;
                    return Promise.reject(new TypeError('network'));
                }
                return Promise.resolve(jsonResponse([{ id: 'w1' }], 200));
            },
            online: function () {
                return false;
            },
        });
        const res = await coord.prksRequest('/api/search?q=a');
        const rows = await res.json();
        record('a read without an offline fallback still retries while the browser reports offline',
            calls.length === 2 && rows.length === 1 && rows[0].id === 'w1', 'calls=' + calls.length);
    }
    {
        let first = true;
        const calls = [];
        const coord = makeCoordinator({
            fetchImpl: function () {
                calls.push(1);
                if (first) {
                    first = false;
                    return Promise.reject(new TypeError('network'));
                }
                return Promise.resolve(jsonResponse({}, 200));
            },
            online: function () {
                return false;
            },
        });
        const fast = coord.prksRequest('/api/works', {}, { offlineFallback: true }).then(
            function () { return 'ok'; }, function () { return 'failed'; });
        const slow = coord.prksRequest('/api/works').then(
            function () { return 'ok'; }, function () { return 'failed'; });
        const outcomes = await Promise.all([fast, slow]);
        record('a read without an offline fallback that joins a fallback flight keeps its retries',
            outcomes[0] === 'ok' && outcomes[1] === 'ok' && calls.length === 2
            && coord.snapshot().counts.dedupeJoins === 1, JSON.stringify(outcomes) + ' calls=' + calls.length);
    }
    await noRetry(
        'PATCH does not retry',
        function () {
            return Promise.resolve(jsonResponse({}, 503));
        },
        'PATCH'
    );

    const abortBox = makeDeferredFetch();
    const ac = new AbortController();
    const abortCoord = makeCoordinator({ fetchBundle: abortBox });
    const abortP = abortCoord.prksRequest('/api/works', { signal: ac.signal });
    await waitUntil(function () {
        return abortBox.calls.length === 1;
    });
    ac.abort();
    const aborted = await expectAbort(abortP);
    await flush();
    record('AbortError does not retry', aborted && abortBox.calls.length === 1 && abortCoord.snapshot().counts.retries === 0, '');

    const sleepWaits = [];
    let fetchN = 0;
    const sleepCoord = createPrksRequestCoordinator({
        fetchImpl: function () {
            fetchN += 1;
            if (fetchN === 1) return Promise.reject(new TypeError('network'));
            return Promise.resolve(jsonResponse([]));
        },
        now: function () {
            return 1;
        },
        random: function () {
            return 0.5;
        },
        origin: 'http://127.0.0.1',
        sleep: function (ms, signal) {
            return new Promise(function (resolve, reject) {
                const rec = { ms: ms, resolve: resolve, reject: reject };
                sleepWaits.push(rec);
                if (signal) {
                    if (signal.aborted) {
                        reject(abortErr());
                        return;
                    }
                    signal.addEventListener('abort', function () {
                        reject(abortErr());
                    });
                }
            });
        },
    });
    const sleepAc = new AbortController();
    const sleepP = sleepCoord.prksRequest('/api/works', { signal: sleepAc.signal });
    await waitUntil(function () {
        return sleepWaits.length === 1;
    });
    sleepAc.abort();
    const sleepAborted = await expectAbort(sleepP);
    await flush();
    record('abort during retry sleep prevents another attempt', sleepAborted && fetchN === 1 && sleepWaits.length === 1, 'fetchN=' + fetchN);
}

async function testCacheAndEpoch() {
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box, nowMs: 5000 });
    const policy = { freshForMs: PRKS_REQUEST_BURST_FRESH_MS };
    const first = coord.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box.calls.length === 1;
    });
    box.calls[0].resolve(jsonResponse([{ id: 'c' }]));
    const r1 = await first;
    await r1.json();
    const second = coord.prksRequest('/api/works', {}, policy);
    const r2 = await second;
    const body2 = await r2.json();
    record('eligible catalog GET caches', box.calls.length === 1 && coord.snapshot().counts.burstCacheHits === 1, 'calls=' + box.calls.length);
    record('immediate second request uses cache', box.calls.length === 1 && body2[0].id === 'c', '');

    coord.__now(5000 + PRKS_REQUEST_BURST_FRESH_MS + 1);
    const third = coord.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box.calls.length === 2;
    });
    box.calls[1].resolve(jsonResponse([{ id: 'd' }]));
    await third;
    record('expiry causes a new network request', box.calls.length === 2, 'calls=' + box.calls.length);

    const box2 = makeDeferredFetch();
    const coord2 = makeCoordinator({ fetchBundle: box2, nowMs: 1000 });
    const g1 = coord2.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box2.calls.length === 1;
    });
    box2.calls[0].resolve(jsonResponse([{ id: 'old' }]));
    await (await g1).json();
    const mut = coord2.prksRequest('/api/works/1', { method: 'PATCH', body: '{}' });
    await waitUntil(function () {
        return box2.calls.length === 2;
    });
    const afterDispatch = coord2.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box2.calls.length === 3;
    });
    record('mutation dispatch invalidates cache', box2.calls.length === 3, 'calls=' + box2.calls.length);
    box2.calls[1].resolve(jsonResponse({ ok: true }));
    box2.calls[2].resolve(jsonResponse([{ id: 'new' }]));
    await Promise.all([mut, afterDispatch]);

    const box3 = makeDeferredFetch();
    const coord3 = makeCoordinator({ fetchBundle: box3 });
    const pre = coord3.prksRequest('/api/works');
    await waitUntil(function () {
        return box3.calls.length === 1;
    });
    const mut2 = coord3.prksRequest('/api/tags', { method: 'POST', body: '{}' });
    await waitUntil(function () {
        return box3.calls.length === 2;
    });
    const post = coord3.prksRequest('/api/works');
    await waitUntil(function () {
        return box3.calls.length === 3;
    });
    const gets = box3.calls.filter(function (c) {
        return String(c.url) === '/api/works';
    });
    record('post-mutation GET cannot join pre-mutation in-flight GET', gets.length === 2 && box3.calls.length === 3, 'gets=' + gets.length);
    box3.calls.forEach(function (c) {
        c.resolve(jsonResponse({ ok: true }));
    });
    await Promise.all([pre, mut2, post]);

    const box4 = makeDeferredFetch();
    const coord4 = makeCoordinator({ fetchBundle: box4, nowMs: 1 });
    const big = coord4.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box4.calls.length === 1;
    });
    box4.calls[0].resolve(
        jsonResponse({ ok: true }, 200, { 'Content-Length': String(2 * 1024 * 1024 + 1) })
    );
    await (await big).json();
    const big2 = coord4.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box4.calls.length === 2;
    });
    box4.calls[1].resolve(jsonResponse({ ok: true }, 200, { 'Content-Length': String(2 * 1024 * 1024 + 1) }));
    await big2;
    record('>2 MiB response is not cached', box4.calls.length === 2 && coord4.snapshot().counts.burstCacheHits === 0, 'calls=' + box4.calls.length);

    const box5 = makeDeferredFetch();
    const coord5 = makeCoordinator({ fetchBundle: box5, nowMs: 1 });
    const nolen = coord5.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box5.calls.length === 1;
    });
    const raw = JSON.stringify([{ id: 'x' }]);
    box5.calls[0].resolve(
        new Response(raw, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    );
    await (await nolen).json();
    const nolen2 = coord5.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return box5.calls.length === 2;
    });
    box5.calls[1].resolve(
        new Response(raw, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    );
    await nolen2;
    record('response with no Content-Length is not cached', box5.calls.length === 2 && coord5.snapshot().counts.burstCacheHits === 0, 'calls=' + box5.calls.length);

    const box6 = makeDeferredFetch();
    const coord6 = makeCoordinator({ fetchBundle: box6 });
    const d1 = coord6.prksRequest('/api/works');
    const d2 = coord6.prksRequest('/api/works');
    await waitUntil(function () {
        return box6.calls.length === 1;
    });
    record('in-flight dedupe still works without Content-Length', box6.calls.length === 1, '');
    box6.calls[0].resolve(
        new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    await Promise.all([d1, d2]);
}

async function testMutationsAreNeverMerged() {
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box });
    const a = coord.prksRequest(
        '/api/works/W1',
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text_content: 'A' }) }
    );
    await waitUntil(function () {
        return box.calls.length === 1;
    });
    // A retired coalescing policy key is ignored: every queued write is sent.
    const b = coord.prksRequest(
        '/api/works/W1',
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text_content: 'B' }) },
        { coalesceKey: 'work-research-notes:W1' }
    );
    const c = coord.prksRequest(
        '/api/works/W1',
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text_content: 'C' }) },
        { coalesceKey: 'work-research-notes:W1' }
    );
    await flush();
    record('same-target mutations queue behind the active one', box.calls.length === 1 && coord.snapshot().current.queuedMutations === 2, 'queued=' + coord.snapshot().current.queuedMutations);
    box.calls[0].resolve(jsonResponse({ saved: 'A' }));
    await waitUntil(function () {
        return box.calls.length === 2;
    });
    record('B is sent after A, not replaced', box.calls[1].init.body === JSON.stringify({ text_content: 'B' }), String(box.calls[1].init.body));
    box.calls[1].resolve(jsonResponse({ saved: 'B' }));
    await waitUntil(function () {
        return box.calls.length === 3;
    });
    record('C is sent after B', box.calls[2].init.body === JSON.stringify({ text_content: 'C' }), String(box.calls[2].init.body));
    box.calls[2].resolve(jsonResponse({ saved: 'C' }));
    const bodies = await Promise.all([a, b, c].map(function (p) {
        return p.then(function (res) {
            return res.json();
        });
    }));
    record('each waiter gets its own response', bodies.map(function (x) { return x.saved; }).join('') === 'ABC', JSON.stringify(bodies));
    record('snapshot has no coalescing counter', !('coalescedMutations' in coord.snapshot().counts), JSON.stringify(coord.snapshot().counts));
}

async function testDiagnosticsPrivacyAndReset() {
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box });
    const secretId = 'W-SECRET-WORK-ID-9f3c';
    const secretQ = 'secretSearchTermXYZ';
    const secretBody = 'SECRET_BODY_PAYLOAD_q=leak';
    const holdMut = coord.prksRequest('/api/hold-mut', { method: 'POST', body: '{}' });
    await waitUntil(function () {
        return box.calls.length === 1 && coord.snapshot().current.activeMutation === 1;
    });
    const blockers = [];
    for (let i = 0; i < 4; i++) blockers.push(coord.prksRequest('/api/block/' + i));
    await waitUntil(function () {
        return box.calls.length === 5;
    });
    const queued = coord.prksRequest('/api/search?q=' + encodeURIComponent(secretQ) + '&work=' + secretId);
    const mut = coord.prksRequest(
        '/api/works/' + secretId,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text_content: secretBody }) }
    );
    await waitUntil(function () {
        return coord.snapshot().current.queuedForegroundReads === 1 && coord.snapshot().current.queuedMutations === 1;
    });
    const before = coord.snapshot();
    const serialized = JSON.stringify(coord.snapshot());
    const leaked =
        serialized.indexOf('/api/') !== -1 ||
        serialized.indexOf(secretId) !== -1 ||
        serialized.indexOf(secretQ) !== -1 ||
        serialized.indexOf(secretBody) !== -1 ||
        serialized.indexOf('text_content') !== -1;
    record('snapshot contains no private URL/query/body/id', !leaked, leaked ? serialized : '');

    coord.resetDiagnostics();
    const after = coord.snapshot();
    record(
        'resetDiagnostics does not cancel or dequeue',
        after.current.activeReads === before.current.activeReads &&
            after.current.queuedForegroundReads === before.current.queuedForegroundReads &&
            after.current.queuedMutations === before.current.queuedMutations &&
            after.current.activeMutation === before.current.activeMutation &&
            after.counts.started === 0,
        JSON.stringify(after.current)
    );
    await drain(box, blockers.concat([holdMut, queued, mut]));
    record('resetDiagnostics does not change mutation correctness', box.calls.length === 7, 'calls=' + box.calls.length);
}

async function testWorkHintStalePublication() {
    function prksRouteStale(routeGen) {
        return routeGen !== global.__prksRouteGen;
    }
    async function loadHints(routeGen, routeSignal, fetchConcepts, fetchArguments) {
        try {
            const concepts = await fetchConcepts({ signal: routeSignal });
            if (prksRouteStale(routeGen)) return;
            global.__prksConceptHintList = concepts;
        } catch (_e) {
            if (prksRouteStale(routeGen)) return;
            global.__prksConceptHintList = [];
        }
        try {
            const argumentsList = await fetchArguments(undefined, { signal: routeSignal });
            if (prksRouteStale(routeGen)) return;
            global.__prksArgumentHintList = argumentsList;
        } catch (_e) {
            if (prksRouteStale(routeGen)) return;
            global.__prksArgumentHintList = [];
        }
        if (prksRouteStale(routeGen)) return;
    }

    global.__prksRouteGen = 1;
    global.__prksConceptHintList = [{ id: 'C-LIVE' }];
    global.__prksArgumentHintList = [{ id: 'A-LIVE' }];

    let resolveConcepts;
    const conceptsP = new Promise(function (res) {
        resolveConcepts = res;
    });
    const ac = new AbortController();
    const oldGen = 1;
    const running = loadHints(
        oldGen,
        ac.signal,
        function () {
            return conceptsP;
        },
        function () {
            return Promise.resolve([{ id: 'A-OLD' }]);
        }
    );
    global.__prksRouteGen = 2;
    ac.abort();
    resolveConcepts([]);
    await running;
    record(
        'obsolete Work hint read does not publish [] over current globals',
        global.__prksConceptHintList && global.__prksConceptHintList[0].id === 'C-LIVE' &&
            global.__prksArgumentHintList && global.__prksArgumentHintList[0].id === 'A-LIVE',
        JSON.stringify({ c: global.__prksConceptHintList, a: global.__prksArgumentHintList })
    );
}

function installReachabilitySpies() {
    const signals = { success: 0, failure: 0 };
    global.prksOfflineNoteRequestSuccess = function () {
        signals.success += 1;
    };
    global.prksOfflineNoteRequestFailure = function () {
        signals.failure += 1;
    };
    return signals;
}

function clearReachabilitySpies() {
    delete global.prksOfflineNoteRequestSuccess;
    delete global.prksOfflineNoteRequestFailure;
}

async function testReachabilitySignalling() {
    /* A. fetch resolves 200 -> success exactly once */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const p = coord.prksRequest('/api/works');
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        box.calls[0].resolve(jsonResponse({ ok: true }, 200));
        const res = await p;
        record('A 200 reports reachable exactly once', signals.success === 1 && signals.failure === 0 && res.status === 200, 's=' + signals.success + ' f=' + signals.failure);
    } finally {
        clearReachabilitySpies();
    }

    /* B. fetch resolves 500 -> success, no failure */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const p = coord.prksRequest('/api/works');
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        box.calls[0].resolve(jsonResponse({ err: true }, 500));
        const res = await p;
        record('B 500 reports reachable and not unreachable', signals.success === 1 && signals.failure === 0 && res.status === 500, 's=' + signals.success + ' f=' + signals.failure);
    } finally {
        clearReachabilitySpies();
    }

    /* C. first transport attempt fails, retry succeeds -> no failure, success */
    try {
        const signals = installReachabilitySpies();
        let n = 0;
        const fetchImpl = function () {
            n += 1;
            if (n === 1) return Promise.reject(new TypeError('network'));
            return Promise.resolve(jsonResponse([]));
        };
        const coord = makeCoordinator({ fetchImpl: fetchImpl });
        const res = await coord.prksRequest('/api/works');
        record(
            'C retry-after-transport-fail reports success not failure',
            signals.success === 1 && signals.failure === 0 && res.ok && n === 2,
            's=' + signals.success + ' f=' + signals.failure + ' n=' + n
        );
    } finally {
        clearReachabilitySpies();
    }

    /* D. all transport attempts fail -> failure exactly once when exhausted */
    try {
        const signals = installReachabilitySpies();
        const fetchImpl = function () {
            return Promise.reject(new TypeError('network'));
        };
        const coord = makeCoordinator({ fetchImpl: fetchImpl });
        let err = null;
        try {
            await coord.prksRequest('/api/works');
        } catch (e) {
            err = e;
        }
        record(
            'D exhausted transport reports unreachable exactly once',
            signals.success === 0 && signals.failure === 1 && err && err.name !== 'AbortError' && coord.snapshot().counts.retries === 2,
            's=' + signals.success + ' f=' + signals.failure + ' retries=' + coord.snapshot().counts.retries
        );
    } finally {
        clearReachabilitySpies();
    }

    /* E. AbortError -> neither failure nor success */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const ac = new AbortController();
        const p = coord.prksRequest('/api/works', { signal: ac.signal });
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        ac.abort();
        const aborted = await expectAbort(p);
        record(
            'E AbortError reports neither reachable nor unreachable',
            aborted && signals.success === 0 && signals.failure === 0,
            's=' + signals.success + ' f=' + signals.failure
        );
    } finally {
        clearReachabilitySpies();
    }

    /* F. mutation resolved 500 -> success */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const p = coord.prksRequest('/api/works/1', { method: 'PATCH', body: '{}' });
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        box.calls[0].resolve(jsonResponse({ err: true }, 500));
        const res = await p;
        record('F mutation 500 reports reachable', signals.success === 1 && signals.failure === 0 && res.status === 500, 's=' + signals.success + ' f=' + signals.failure);
    } finally {
        clearReachabilitySpies();
    }

    /* G. mutation transport rejection -> failure */
    try {
        const signals = installReachabilitySpies();
        const fetchImpl = function () {
            return Promise.reject(new TypeError('network'));
        };
        const coord = makeCoordinator({ fetchImpl: fetchImpl });
        let err = null;
        try {
            await coord.prksRequest('/api/works/1', { method: 'POST', body: '{}' });
        } catch (e) {
            err = e;
        }
        record(
            'G mutation transport reports unreachable',
            signals.success === 0 && signals.failure === 1 && err && !isAbort(err),
            's=' + signals.success + ' f=' + signals.failure
        );
    } finally {
        clearReachabilitySpies();
    }

    /* The runtime's dedicated reachability probe owns its OWN settlement.
     * Disabling coordinator callbacks for that request must not silence
     * ordinary traffic or dedupe with its independently-signalled flight. */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const isolated = coord.prksRequest('/api/settings', {}, {
            priority: 'background', reportReachability: false, retry: false,
        });
        const foreground = coord.prksRequest('/api/settings');
        await waitUntil(function () { return box.calls.length === 2; });
        record('dedicated probe cannot join normally signalled GET',
            box.calls.length === 2 && coord.snapshot().counts.dedupeJoins === 0,
            'calls=' + box.calls.length);
        box.calls[0].reject(new TypeError('probe transport failed'));
        box.calls[1].resolve(jsonResponse({ ok: true }));
        let failedProbe = null;
        try { await isolated; } catch (err) { failedProbe = err; }
        const normal = await foreground;
        record('isolated failed probe emits no health callback, normal GET still does',
            !!failedProbe && normal.ok && signals.success === 1 && signals.failure === 0,
            's=' + signals.success + ' f=' + signals.failure);
    } finally {
        clearReachabilitySpies();
    }
    try {
        const signals = installReachabilitySpies();
        const coord = makeCoordinator({
            fetchImpl: function () { return Promise.resolve(jsonResponse({ ok: true })); },
        });
        const res = await coord.prksRequest('/api/settings', {}, {
            priority: 'background', reportReachability: false,
        });
        record('isolated successful probe emits no health callback',
            res.ok && signals.success === 0 && signals.failure === 0,
            's=' + signals.success + ' f=' + signals.failure);
    } finally {
        clearReachabilitySpies();
    }

    /* Memory-cache hit is not a fresh reachability signal. */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box, nowMs: 5000 });
        const policy = { freshForMs: PRKS_REQUEST_BURST_FRESH_MS };
        const first = coord.prksRequest('/api/works', {}, policy);
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        box.calls[0].resolve(jsonResponse([{ id: 'c' }]));
        await (await first).json();
        record('cache populate reports reachable once', signals.success === 1 && signals.failure === 0, 's=' + signals.success);
        const second = coord.prksRequest('/api/works', {}, policy);
        await (await second).json();
        record(
            'memory-cache hit does not report fresh reachability',
            signals.success === 1 && signals.failure === 0 && box.calls.length === 1 && coord.snapshot().counts.burstCacheHits === 1,
            's=' + signals.success + ' calls=' + box.calls.length
        );
    } finally {
        clearReachabilitySpies();
    }

    /* Deduped in-flight GETs share one fetch and therefore one success signal. */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const p1 = coord.prksRequest('/api/works');
        const p2 = coord.prksRequest('/api/works');
        const p3 = coord.prksRequest('/api/works');
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        box.calls[0].resolve(jsonResponse([]));
        await Promise.all([p1, p2, p3]);
        record('deduped GET reports reachable once', signals.success === 1 && signals.failure === 0 && box.calls.length === 1, 's=' + signals.success);
    } finally {
        clearReachabilitySpies();
    }

    /* 503 is still a resolved Response: reachable immediately, even though retry continues. */
    try {
        const signals = installReachabilitySpies();
        let n = 0;
        const fetchImpl = function () {
            n += 1;
            if (n < 3) return Promise.resolve(jsonResponse({}, 503));
            return Promise.resolve(jsonResponse([]));
        };
        const coord = makeCoordinator({ fetchImpl: fetchImpl });
        const res = await coord.prksRequest('/api/works');
        record(
            '503 retry reports reachable per resolved fetch and never unreachable',
            signals.success === 3 && signals.failure === 0 && res.ok,
            's=' + signals.success + ' f=' + signals.failure + ' n=' + n
        );
    } finally {
        clearReachabilitySpies();
    }

    /* Managed PDF GETs may be satisfied by the service worker's Cache Storage
     * without the PRKS server answering -- they must not count as reachability. */
    try {
        const signals = installReachabilitySpies();
        const box = makeDeferredFetch();
        const coord = makeCoordinator({ fetchBundle: box });
        const p = coord.prksRequest('/api/assets/AS-example-pdf/content');
        await waitUntil(function () {
            return box.calls.length === 1;
        });
        box.calls[0].resolve(
            new Response(new Uint8Array([1, 2, 3]), {
                status: 200,
                headers: { 'Content-Type': 'application/pdf', 'Content-Length': '3' },
            })
        );
        await p;
        record(
            'managed PDF 200 does not report reachability',
            signals.success === 0 && signals.failure === 0,
            's=' + signals.success + ' f=' + signals.failure
        );
    } finally {
        clearReachabilitySpies();
    }
    try {
        const signals = installReachabilitySpies();
        const coord = makeCoordinator({ fetchImpl: function () { return Promise.reject(new TypeError('network')); } });
        const refused = await coord.prksRequest('/api/assets/AS-example-pdf/content').then(function () { return false; }, function () { return true; });
        record('a failed managed PDF read does not report the server unreachable',
            refused && signals.success === 0 && signals.failure === 0, 's=' + signals.success + ' f=' + signals.failure);
    } finally {
        clearReachabilitySpies();
    }
    // A late response from an earlier reachability generation must identify
    // WHEN its fetch began, for both GET and durable POST. The runtime can
    // therefore ignore it after a newer confirmed disconnect.
    try {
        const oldGeneration = global.prksOfflineRuntimeGeneration;
        const oldSuccess = global.prksOfflineNoteRequestSuccess;
        let generation = 7;
        const observed = [];
        global.prksOfflineRuntimeGeneration = () => generation;
        global.prksOfflineNoteRequestSuccess = token => { observed.push(token); };
        try {
            const box = makeDeferredFetch();
            const coord = makeCoordinator({ fetchBundle: box });
            const read = coord.prksRequest('/api/works', {}, { dedupe: false, retry: false });
            await waitUntil(() => box.calls.length === 1);
            generation = 8;
            box.calls[0].resolve(jsonResponse([]));
            await read;
            record('late read carries transport start generation',
                observed.length === 1 && observed[0] === 7, JSON.stringify(observed));

            const write = coord.prksRequest('/api/works/1', { method: 'POST', body: '{}' });
            await waitUntil(() => box.calls.length === 2);
            generation = 9;
            box.calls[1].resolve(jsonResponse({ ok: true }));
            await write;
            record('late mutation carries transport start generation',
                observed.length === 2 && observed[1] === 8, JSON.stringify(observed));
        } finally {
            if (oldGeneration === undefined) delete global.prksOfflineRuntimeGeneration;
            else global.prksOfflineRuntimeGeneration = oldGeneration;
            if (oldSuccess === undefined) delete global.prksOfflineNoteRequestSuccess;
            else global.prksOfflineNoteRequestSuccess = oldSuccess;
        }
    } catch (err) {
        record('reachability generation regression ran', false, String(err));
    }

    // Library epoch preflight can outlast an offline transition. The HTTP
    // POST carries the generation at the true transport boundary, not the
    // earlier queue/dependency stage.
    {
        const previousGeneration = global.prksOfflineRuntimeGeneration;
        const previousSuccess = global.prksOfflineNoteRequestSuccess;
        const box = makeDeferredFetch();
        const epoch = createPrksLibraryEpoch({ fetchImpl: box.fetchImpl });
        const coord = makeCoordinator({ fetchImpl: epoch.fetch, fetchBundle: box });
        const tokens = [];
        let generation = 14;
        global.prksOfflineRuntimeGeneration = () => generation;
        global.prksOfflineNoteRequestSuccess = token => tokens.push(token);
        try {
            const request = coord.prksRequest('/api/works/W-1', { method: 'POST', body: '{}' });
            await waitUntil(() => box.calls.length === 1);
            record('first Library mutation waits on session', box.calls[0].url === '/api/session',
                box.calls[0].url);
            generation = 15;
            box.calls[0].resolve(jsonResponse({ library: { epoch: '7' } }));
            await waitUntil(() => box.calls.length === 2);
            box.calls[1].resolve(jsonResponse({ ok: true }));
            await request;
            record('epoch preflight does not stale actual HTTP reachability',
                tokens.length === 1 && tokens[0] === 15, JSON.stringify(tokens));
        } finally {
            if (previousGeneration === undefined) delete global.prksOfflineRuntimeGeneration;
            else global.prksOfflineRuntimeGeneration = previousGeneration;
            if (previousSuccess === undefined) delete global.prksOfflineNoteRequestSuccess;
            else global.prksOfflineNoteRequestSuccess = previousSuccess;
        }
    }
}

async function testApiWarningOwnership() {
    const apiSrc = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');
    let nextStatus = 200;
    const sandbox = {
        window: null,
        globalThis: null,
        console: console,
        URL: URL,
        URLSearchParams: URLSearchParams,
        Response: Response,
        Map: Map,
        WeakMap: WeakMap,
        Date: Date,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        fetch: function () { return Promise.resolve(jsonResponse({ ok: true })); },
        prksRequest: function () { return Promise.resolve(jsonResponse({}, nextStatus)); },
        prksIsAbortError: function () { return false; },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(apiSrc, sandbox);
    await flush();
    const ownerA = {};
    const ownerB = {};
    nextStatus = 500;
    await sandbox.fetchWorks({ signal: ownerA });
    nextStatus = 200;
    await sandbox.fetchWorks({ signal: ownerB });
    record('successful B cannot consume A warning', sandbox.prksConsumeApiError(ownerB) === null, '');
    const warningA = sandbox.prksConsumeApiError(ownerA);
    record('failed A consumes its own warning', !!(warningA && warningA.context === 'works'), JSON.stringify(warningA));
    record('A warning consumed once', sandbox.prksConsumeApiError(ownerA) === null, '');
}

async function testSearchRefusalMessage() {
    const apiSrc = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');
    let answer = null;
    const reports = [];
    const sandbox = {
        window: null, globalThis: null, console, URL, URLSearchParams, Response, Map, WeakMap, Date, setTimeout, clearTimeout,
        prksI18n: { t: key => key },
        fetch: (url, init) => {
            if (url === '/api/client-errors') reports.push(JSON.parse(init.body));
            return Promise.resolve(jsonResponse({ ok: true }));
        },
        prksRequest: () => Promise.resolve(answer || jsonResponse({})),
        prksIsAbortError: () => false,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(apiSrc, sandbox);
    await flush();
    for (const [body, expected] of [
        [{ error: 'x', code: 'QUERY_TOO_LONG' }, 'search.tooLong'],
        [{ error: 'x', code: 'QUERY_TOO_COMPLEX' }, 'search.tooComplex'],
        [{ error: 'x' }, 'Request failed (400)'],
    ]) {
        const owner = {};
        answer = jsonResponse(body, 400);
        const rows = await sandbox.fetchSearch('words', '', { signal: owner });
        const error = sandbox.prksConsumeApiError(owner);
        record('a refused search says why: ' + expected,
            rows.length === 0 && !!error && error.message === expected && error.status === 400, JSON.stringify(error));
    }
    record('a refused search is reported for diagnostics',
        reports.length === 1 && reports[0].kind === 'api_http_error' && reports[0].http_status === 400, JSON.stringify(reports));
}

async function testSettingsReadRetry() {
    const apiSrc = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');
    const settings = { bibtex_export_fields: { doi: false } };
    const answers = [500, 500, 200]; // the first is the load-time prefetch
    const reads = [];
    let held = null; // the answers a test delivers itself, in its own order
    const sandbox = {
        window: null,
        globalThis: null,
        console: console,
        URL: URL,
        URLSearchParams: URLSearchParams,
        Response: Response,
        Map: Map,
        WeakMap: WeakMap,
        Date: Date,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        localStorage: { getItem: function () { return null; }, removeItem: function () {} },
        fetch: function () { return Promise.resolve(jsonResponse({ ok: true })); },
        prksRequest: function (url) {
            reads.push(url);
            const status = answers.length ? answers.shift() : 200;
            const answer = jsonResponse(Object.assign({}, settings), status);
            return held ? new Promise(function (resolve) { held.push(function () { resolve(answer); }); }) : Promise.resolve(answer);
        },
        prksIsAbortError: function () { return false; },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(apiSrc, sandbox);
    await flush();
    const failed = await sandbox.prksLoadAppSettings();
    record('a failed settings read answers no profile', !failed.bibtex_export_fields, JSON.stringify(failed));
    const read = await sandbox.prksLoadAppSettings();
    record('the next caller reads the settings again', reads.length === 3 && !!read.bibtex_export_fields,
        JSON.stringify(reads));
    await sandbox.prksLoadAppSettings();
    record('a successful read is kept', reads.length === 3, JSON.stringify(reads));
    settings.citation_style = 'ieee';
    await sandbox.prksRefreshCitationStyle();
    record('a refresh reads the citation style again', reads.length === 4 && sandbox.__prksCitationStyle === 'ieee',
        JSON.stringify([reads.length, sandbox.__prksCitationStyle]));
    answers.push(500);
    let refused = false;
    try { await sandbox.prksRefreshCitationStyle(); } catch (_) { refused = true; }
    record('a refused refresh rejects and keeps the last style', refused && sandbox.__prksCitationStyle === 'ieee');

    held = [];
    const older = sandbox.prksRefreshCitationStyle();
    settings.citation_style = 'apa';
    const saved = sandbox.prksPatchAppSettings({ citation_style: 'apa' });
    held[1]();
    await saved;
    held[0]();
    await older;
    record('a refresh that started before a save never undoes it', sandbox.__prksCitationStyle === 'apa',
        sandbox.__prksCitationStyle);
    held = [];
    const first = sandbox.prksRefreshCitationStyle();
    settings.citation_style = 'ieee';
    const second = sandbox.prksRefreshCitationStyle();
    held[0]();
    await first;
    held[1]();
    await second;
    record('the later of two refreshes is kept', sandbox.__prksCitationStyle === 'ieee', sandbox.__prksCitationStyle);
}

async function testLibraryEpoch() {
    // No answer has carried an epoch yet: the session is read once, before the first mutation.
    const calls = [];
    let sessionReads = 0;
    const epoch = createPrksLibraryEpoch({
        fetchImpl: async function (url, init) {
            calls.push({ url: url, init: init || {} });
            if (url === '/api/session') {
                sessionReads += 1;
                return jsonResponse({ library: { id: 'LIB-1', epoch: 3 } }, 200);
            }
            return jsonResponse({ ok: true }, 200, url === '/api/later' ? { 'PRKS-Library-Epoch': '4' } : {});
        },
    });
    await epoch.fetch('/api/works/W-1', { method: 'GET' });
    record('a read sends no epoch and reads no session', sessionReads === 0
        && !('PRKS-Library-Epoch' in (calls[0].init.headers || {})), JSON.stringify(calls));
    await Promise.all([
        epoch.fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' } }),
        epoch.fetch('/api/tags', { method: 'DELETE' }),
    ]);
    const mutations = calls.filter(function (c) { return c.url === '/api/tags'; });
    record('concurrent first mutations share one session read', sessionReads === 1, String(sessionReads));
    record('each mutation carries the session epoch', mutations.length === 2 && mutations.every(function (c) {
        return c.init.headers['PRKS-Library-Epoch'] === '3';
    }), JSON.stringify(mutations));
    record('the caller headers are kept', mutations[0].init.headers['content-type'] === 'application/json',
        JSON.stringify(mutations[0].init.headers));
    await epoch.fetch('/api/later', { method: 'GET' });
    await epoch.fetch('/api/tags', { method: 'POST' });
    const last = calls[calls.length - 1];
    record('a newer epoch in an answer never replaces the page\'s', last.init.headers['PRKS-Library-Epoch'] === '3' && sessionReads === 1,
        JSON.stringify(last));
    await epoch.fetch('/api/tags', { method: 'POST', headers: { 'PRKS-Library-Epoch': '2' } });
    record('an explicit epoch is never replaced', calls[calls.length - 1].init.headers['PRKS-Library-Epoch'] === '2', '');
    const refused = [];
    const watched = createPrksLibraryEpoch({
        scope: () => ({ noteUnauthorized: () => refused.push(1), noteEpoch: () => {}, pageEpoch: () => null }),
        fetchImpl: async (url) => jsonResponse({}, url === '/api/refused' ? 401 : 403),
    });
    await watched.fetch('/api/refused', { method: 'GET' });
    await watched.fetch('/api/forbidden', { method: 'GET' });
    record('only a 401 asks the page to check its session', refused.length === 1, String(refused.length));
    const headers = await epoch.headers();
    record('headers() names the page\'s epoch', headers['PRKS-Library-Epoch'] === '3', JSON.stringify(headers));

    // Without a session (signed out, unreachable) nothing is invented: the server refuses.
    for (const answer of [
        function () { return jsonResponse({ error: 'not_authenticated' }, 401); },
        function () { throw new TypeError('Failed to fetch'); },
        function () { return jsonResponse({ library: { epoch: '01' } }, 200); },
        function () { return jsonResponse({ error: 'API endpoint not found' }, 404); },
    ]) {
        const sent = [];
        const none = createPrksLibraryEpoch({
            fetchImpl: async function (url, init) {
                if (url === '/api/session') return answer();
                sent.push(init || {});
                return jsonResponse({}, 200);
            },
        });
        await none.fetch('/api/tags', { method: 'POST' });
        record('no epoch is sent without a valid session answer (' + answer.toString().slice(30, 60) + ')',
            sent.length === 1 && !('PRKS-Library-Epoch' in (sent[0].headers || {})), JSON.stringify(sent));
    }

    // A session read that never answers is bounded: the mutation goes without an epoch.
    const hung = [];
    let sessionSignal = null;
    const slow = createPrksLibraryEpoch({
        sessionTimeoutMs: 30,
        fetchImpl: function (url, init) {
            if (url === '/api/session') {
                sessionSignal = init.signal;
                return new Promise(function () {});
            }
            hung.push(init || {});
            return Promise.resolve(jsonResponse({}, 200));
        },
    });
    const started = Date.now();
    await slow.fetch('/api/tags', { method: 'POST' });
    record('a session read that never answers is bounded', hung.length === 1
        && !('PRKS-Library-Epoch' in (hung[0].headers || {})) && Date.now() - started < 1000
        && !!sessionSignal && sessionSignal.aborted, String(Date.now() - started));

    // A read that answers after its deadline cannot replace an epoch a newer answer gave.
    let lateAnswer = null;
    const late = createPrksLibraryEpoch({
        sessionTimeoutMs: 30,
        fetchImpl: function (url) {
            if (url === '/api/session') {
                return new Promise(function (resolve) { lateAnswer = resolve; });
            }
            return Promise.resolve(jsonResponse({}, 200, { 'PRKS-Library-Epoch': '2' }));
        },
    });
    await late.fetch('/api/tags', { method: 'POST' });
    await late.fetch('/api/tags', { method: 'GET' });
    lateAnswer(jsonResponse({ library: { epoch: '1' } }, 200, { 'PRKS-Library-Epoch': '1' }));
    await new Promise(function (resolve) { setTimeout(resolve, 10); });
    record('a session read past its deadline writes no epoch', late.current() === '2', String(late.current()));

    // A caller that aborts while the session is read is answered at once and sends nothing.
    const kept = [];
    const waiting = createPrksLibraryEpoch({
        sessionTimeoutMs: 60000,
        fetchImpl: function (url, init) {
            if (url === '/api/session') return new Promise(function () {});
            kept.push(init || {});
            return Promise.resolve(jsonResponse({}, 200));
        },
    });
    const controller = new AbortController();
    const pending = waiting.fetch('/api/tags', { method: 'POST', signal: controller.signal });
    controller.abort();
    let abortName = '';
    try { await pending; } catch (err) { abortName = err && err.name; }
    record('an aborted caller is answered without waiting for the session', abortName === 'AbortError'
        && kept.length === 0, abortName);
}

/* A read that caches its answer needs the start of its request. It never
 * shares a flight or a burst entry whose starter gave none. */
async function testMarkedReadsShareOnlyMarkedRequests() {
    const mark = { cacheStart: 1 };
    const box = makeDeferredFetch();
    const coord = makeCoordinator({ fetchBundle: box, nowMs: 1000 });
    const unmarked = coord.prksRequest('/api/persons/P1');
    const marked = coord.prksRequest('/api/persons/P1', {}, { startEvidence: mark });
    const joined = coord.prksRequest('/api/persons/P1');
    await waitUntil(function () {
        return box.calls.length === 2;
    });
    record('a marked read does not join an unmarked flight', box.calls.length === 2, 'calls=' + box.calls.length);
    box.calls.forEach(function (c) {
        c.resolve(jsonResponse({ id: 'P1' }));
    });
    const [r1, r2, r3] = await Promise.all([unmarked, marked, joined]);
    record('the marked read owns its answer', !prksResponseIsShared(r2) && !prksResponseIsShared(r1), '');
    record('an unmarked read joins the marked flight', prksSharedResponseStart(r3) === mark, '');

    const policy = { freshForMs: PRKS_REQUEST_BURST_FRESH_MS };
    const bBox = makeDeferredFetch();
    const bCoord = makeCoordinator({ fetchBundle: bBox, nowMs: 1000 });
    const first = bCoord.prksRequest('/api/works', {}, policy);
    await waitUntil(function () {
        return bBox.calls.length === 1;
    });
    bBox.calls[0].resolve(jsonResponse([]));
    await first;
    const second = bCoord.prksRequest('/api/works', {}, Object.assign({ startEvidence: mark }, policy));
    await waitUntil(function () {
        return bBox.calls.length === 2;
    });
    record('a marked read skips an unmarked burst entry', bBox.calls.length === 2, 'calls=' + bBox.calls.length);
    bBox.calls[1].resolve(jsonResponse([]));
    await second;
    const third = await bCoord.prksRequest('/api/works', {}, Object.assign({ startEvidence: { cacheStart: 2 } }, policy));
    record('a marked read takes a marked burst entry', bBox.calls.length === 2 && prksSharedResponseStart(third) === mark, '');
}

async function testQueueOwnedWrites() {
    const coord = makeCoordinator();
    const refused = [];
    for (const [url, init] of [
        ['/api/projects', { method: 'POST', body: '{}' }],
        ['http://127.0.0.1/api/projects/P-1/links/L-1', { method: 'PATCH', body: '{}' }],
        ['/api/passages/S-1', { method: 'delete' }],
        ['/api/works/W-1/passages', { method: 'POST', body: '{}' }],
    ]) {
        const error = await coord.prksRequest(url, init).then(function () { return null; }, function (e) { return e; });
        refused.push(error && error.code === 'queue_owned_route' && !(error instanceof TypeError));
    }
    record('a Project or Passage route write is refused before it is sent',
        refused.every(Boolean) && coord.__calls.length === 0, JSON.stringify(refused));

    const allowed = [
        coord.prksRequest('/api/projects/P-1', {}),
        coord.prksRequest('/api/works/W-1/passage-ids', {}),
        coord.prksRequest('/api/sync/operations', { method: 'POST', body: '{}' }),
    ];
    await waitUntil(function () { return coord.__calls.length === 3; });
    record('reads of those routes and other writes are sent', coord.__calls.length === 3, 'calls=' + coord.__calls.length);
    coord.__calls.forEach(function (call) { call.resolve(jsonResponse({})); });
    await Promise.all(allowed);

    delete globalThis.prksSyncReconcile;
    try {
        const early = makeCoordinator();
        const error = await early.prksRequest('/api/works/W-1', { method: 'PATCH', body: '{}' })
            .then(function () { return null; }, function (e) { return e; });
        record('a write before the sync core loads is not sent',
            error !== null && early.__calls.length === 0, String(error && error.message));
    } finally {
        globalThis.prksSyncReconcile = syncCore;
    }
}

async function main() {
    record('exports createPrksRequestCoordinator', typeof createPrksRequestCoordinator === 'function', '');
    record('does not monkeypatch fetch', typeof fetch === 'function', '');
    await testReadBound();
    await testStalledReadHeaderDeadline();
    await testBackgroundBoundAndPreferFg();
    await testReadMutationOverlap();
    await testMutationFifo();
    await testOptInCancellableMutation();
    await testDedupe();
    await testMarkedReadsShareOnlyMarkedRequests();
    await testSubscriberAbort();
    await testRetry();
    await testCacheAndEpoch();
    await testMutationsAreNeverMerged();
    await testDiagnosticsPrivacyAndReset();
    await testWorkHintStalePublication();
    await testReachabilitySignalling();
    await testApiWarningOwnership();
    await testSearchRefusalMessage();
    await testSettingsReadRetry();
    await testLibraryEpoch();
    await testQueueOwnedWrites();
    console.log(passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
}

main().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});
