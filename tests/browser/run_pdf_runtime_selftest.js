#!/usr/bin/env node
'use strict';

const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
globalThis.prksOwnerResource = require(path.join(rootDir, 'frontend/js/owner-resource.js'));
const tc = require(path.join(rootDir, 'frontend/js/tab-context.js'));
const pdfRt = require(path.join(rootDir, 'frontend/js/pdf-work-runtime.js'));

const {
    prksEnsureTabContext,
    prksDestroyAllTabContexts,
    prksForEachLiveTabContext,
    prksWarmParkTabContext,
    prksUnmountTabContext,
} = tc;
const {
    createWorkPdfRuntime,
    prksHasPendingWorkAnnotationSync,
    createPdfAnnotationPersistenceWorker,
    prksPdfPersistenceStillLive,
    prksPdfPersistenceSetupEligible,
    prksInstallPdfAnnotationPersistenceIfCurrent,
} = pdfRt;

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}

function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : detail || '');
}

function assertEq(name, got, want) {
    const ok = got === want;
    record(name, ok, ok ? '' : 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

function makeHost() {
    const kids = [];
    return {
        children: kids,
        innerHTML: '',
        appendChild: function (c) {
            kids.push(c);
            c.parentNode = this;
            return c;
        },
        removeChild: function (c) {
            const i = kids.indexOf(c);
            if (i >= 0) kids.splice(i, 1);
            c.parentNode = null;
            return c;
        },
    };
}

prksDestroyAllTabContexts();

const pendingWarm = prksEnsureTabContext('pending-warm');
pendingWarm.mount(makeHost());
pendingWarm.registerResource(pendingWarm.resourceTicket(), {
    kind: 'pdf',
    value: {
        hasPendingSync: function () { return true; },
    },
    suspendable: true,
    dispose: function () {},
});
assert('pending PDF warm-suspends', prksWarmParkTabContext(pendingWarm.tabId, makeHost()));
assertEq('global pending check sees warm PDF', prksHasPendingWorkAnnotationSync(), true);
prksUnmountTabContext(pendingWarm.tabId, 'cold-park');
assertEq('global pending check ignores cold PDF', prksHasPendingWorkAnnotationSync(), false);
prksDestroyAllTabContexts();

const ctxA = prksEnsureTabContext('pdf-a');
const ctxB = prksEnsureTabContext('pdf-b');
ctxA.mount(makeHost());
ctxB.mount(makeHost());
ctxA.beginRoute({ name: 'work', hash: '#/works/WA' });
ctxB.beginRoute({ name: 'work', hash: '#/works/WB' });

let flushAnnA = 0;
let flushAnnB = 0;
let flushPageA = 0;
let flushPageB = 0;

const rtA = createWorkPdfRuntime({
    workId: 'WA',
    flushAnnotations: async function () {
        flushAnnA += 1;
    },
});
const rtB = createWorkPdfRuntime({
    workId: 'WB',
    flushAnnotations: async function () {
        flushAnnB += 1;
    },
});
const origFlushPageA = rtA.flushLastPage.bind(rtA);
rtA.flushLastPage = function () {
    flushPageA += 1;
    origFlushPageA();
};
const origFlushPageB = rtB.flushLastPage.bind(rtB);
rtB.flushLastPage = function () {
    flushPageB += 1;
    origFlushPageB();
};

rtA.pageSession = { workId: 'WA', pageNumber: 3, totalPages: 10 };
rtB.pageSession = { workId: 'WB', pageNumber: 7, totalPages: 20 };
rtA.annotationCache = {
    allItems: [{ id: 'ann-a', pageIndex: 0, contents: 'A note' }],
    rawItems: [{ id: 'ann-a', pageIndex: 0, contents: 'A note' }],
    items: [{ id: 'ann-a', pageIndex: 0, contents: 'A note' }],
    docId: 'doc-a',
    workId: 'WA',
};
rtB.annotationCache = {
    allItems: [{ id: 'ann-b', pageIndex: 1, contents: 'B note' }],
    rawItems: [{ id: 'ann-b', pageIndex: 1, contents: 'B note' }],
    items: [{ id: 'ann-b', pageIndex: 1, contents: 'B note' }],
    docId: 'doc-b',
    workId: 'WB',
};
rtA.syncState.pendingChanges = false;
rtB.syncState.pendingChanges = true;

ctxA.registerResource(ctxA.resourceTicket(), {
    kind: 'pdf',
    value: rtA,
    suspendable: true,
    dispose: function () {
        rtA.destroy();
    },
});
ctxB.registerResource(ctxB.resourceTicket(), {
    kind: 'pdf',
    value: rtB,
    suspendable: true,
    dispose: function () {
        rtB.destroy();
    },
});

assert('cache A != B', ctxA.getResource('pdf').annotationCache !== ctxB.getResource('pdf').annotationCache);
assertEq('cache A work', ctxA.getResource('pdf').annotationCache.workId, 'WA');
assertEq('cache B work', ctxB.getResource('pdf').annotationCache.workId, 'WB');
assertEq('page A', ctxA.getResource('pdf').pageSession.pageNumber, 3);
assertEq('page B', ctxB.getResource('pdf').pageSession.pageNumber, 7);
assert('page session A != B', ctxA.getResource('pdf').pageSession !== ctxB.getResource('pdf').pageSession);

void ctxA.getResource('pdf').flushAnnotations();
assertEq('flush A annotations once', flushAnnA, 1);
assertEq('flush B annotations untouched', flushAnnB, 0);

assertEq('pending A', prksHasPendingWorkAnnotationSync(ctxA), false);
assertEq('pending B', prksHasPendingWorkAnnotationSync(ctxB), true);
assertEq('pending any live', prksHasPendingWorkAnnotationSync(), true);

let visited = 0;
prksForEachLiveTabContext(function (ctx) {
    const pdf = ctx.getResource('pdf');
    if (pdf && typeof pdf.flushLastPage === 'function') {
        pdf.flushLastPage();
        visited += 1;
    }
});
assertEq('live flush visits both mounted PDFs', visited, 2);
assertEq('flush last A', flushPageA, 1);
assertEq('flush last B', flushPageB, 1);

let queuedRetry = [];
let flushFromRetryA = 0;
let flushFromRetryB = 0;
const workerA = createPdfAnnotationPersistenceWorker({
    runtime: rtA,
    retryDelayMs: 1,
    schedule: function (fn) {
        queuedRetry.push(fn);
        return queuedRetry.length;
    },
    unschedule: function () {},
    onFlush: function () {
        flushFromRetryA += 1;
    },
});
const workerB = createPdfAnnotationPersistenceWorker({
    runtime: rtB,
    retryDelayMs: 1,
    schedule: function (fn) {
        queuedRetry.push(fn);
        return queuedRetry.length;
    },
    unschedule: function () {},
    onFlush: function () {
        flushFromRetryB += 1;
    },
});
rtA.annotationPersistence = workerA;
rtB.annotationPersistence = workerB;
workerA.scheduleRetry();
assert('A retry timer armed', workerA.retryTimer != null);
rtA.destroy();
assert('A worker destroyed', workerA.destroyed === true);
queuedRetry.slice().forEach(function (fn) {
    fn();
});
assertEq('destroyed A retry does not flush', flushFromRetryA, 0);
assertEq('B retry flush untouched', flushFromRetryB, 0);
assertEq('B pending still true after A retry fire', prksHasPendingWorkAnnotationSync(ctxB), true);

const genBeforeInstall = ctxA.generation;
let installedAfterStale = 0;
ctxA.beginRoute({ name: 'work', hash: '#/works/WA-stale' });
const staleRt = createWorkPdfRuntime({ workId: 'WA-stale' });
assert(
    'stale live check false',
    prksPdfPersistenceStillLive(ctxA, genBeforeInstall, staleRt) === false
);
prksInstallPdfAnnotationPersistenceIfCurrent(ctxA, genBeforeInstall, staleRt, undefined, undefined, function () {
    installedAfterStale += 1;
    staleRt.annotationPersistence = { attached: true };
});
assertEq('stale GET does not install persistence', installedAfterStale, 0);
assert('stale runtime has no worker', staleRt.annotationPersistence == null);

(async function () {
    function fakeAnnotationGetThenInstall(ctx, generation, runtime) {
        return Promise.resolve({ annotations_json: '[]' }).then(function () {
            if (!prksPdfPersistenceStillLive(ctx, generation, runtime)) return 'stale';
            let attached = false;
            prksInstallPdfAnnotationPersistenceIfCurrent(ctx, generation, runtime, undefined, undefined, function () {
                attached = true;
                runtime.annotationPersistence = { attached: true };
                runtime.viewerOn = true;
            });
            return attached ? 'installed' : 'skipped';
        });
    }

    const genDuringGet = ctxA.generation;
    const pendingRt = createWorkPdfRuntime({ workId: 'WA-get' });
    ctxA.registerResource(ctxA.resourceTicket(), {
        kind: 'pdf',
        value: pendingRt,
        suspendable: true,
        dispose: function () {
            pendingRt.destroy();
        },
    });
    const getInFlight = fakeAnnotationGetThenInstall(ctxA, genDuringGet, pendingRt);
    ctxA.beginRoute({ name: 'work', hash: '#/works/WA-after-get' });
    const getResult = await getInFlight;
    assertEq('stale GET resolve does not attach worker', getResult, 'stale');
    assert('pending runtime has no listener after stale GET', pendingRt.viewerOn !== true);
    assert('pending runtime has no persistence after stale GET', pendingRt.annotationPersistence == null);

    const rtLive = createWorkPdfRuntime({ workId: 'WA-live' });
    ctxA.registerResource(ctxA.resourceTicket(), {
        kind: 'pdf',
        value: rtLive,
        suspendable: true,
        dispose: function () {
            rtLive.destroy();
        },
    });
    let installedLive = 0;
    prksInstallPdfAnnotationPersistenceIfCurrent(ctxA, ctxA.generation, rtLive, undefined, undefined, function () {
        installedLive += 1;
    });
    assertEq('current ctx installs persistence', installedLive, 1);

    const genA = ctxA.generation;
    let lateDestroyed = false;
    const lateViewer = {
        destroy: function () {
            lateDestroyed = true;
        },
    };
    ctxA.beginRoute({ name: 'work', hash: '#/works/WA2' });
    assert('A generation advanced', ctxA.generation !== genA);
    assert('A pdf disposed', ctxA.getResource('pdf') === undefined);
    assertEq('B pdf still live after A dispose', ctxB.getResource('pdf').workId, 'WB');
    if (!ctxA.isCurrent(genA) || ctxA.getResource('pdf') !== rtA) {
        lateViewer.destroy();
    }
    assert('late A viewer destroyed', lateDestroyed);
    assertEq('B pending still true', prksHasPendingWorkAnnotationSync(ctxB), true);
    assertEq('B cache still B', ctxB.getResource('pdf').annotationCache.workId, 'WB');

    // --- viewer-identity-safe stillLive() (AGENTS.md "Make annotation
    // persistence viewer-identity-safe"): an async setup pinned to viewer V1
    // must see itself as stale the instant runtime.viewer moves on to V2,
    // even though ctx/runtime identity are both still current. ---
    const ctxC = prksEnsureTabContext('pdf-c');
    ctxC.mount(makeHost());
    ctxC.beginRoute({ name: 'work', hash: '#/works/WC' });
    const rtC = createWorkPdfRuntime({ workId: 'WC' });
    ctxC.registerResource(ctxC.resourceTicket(), {
        kind: 'pdf',
        value: rtC,
        suspendable: true,
        dispose: function () {
            rtC.destroy();
        },
    });
    const viewer1 = { id: 'v1' };
    rtC.viewer = viewer1;
    rtC.viewerSetupToken = 1;
    assert(
        'stillLive true for the exact viewer/token it was set up with',
        prksPdfPersistenceStillLive(ctxC, ctxC.generation, rtC, viewer1, 1) === true
    );
    const viewer2 = { id: 'v2' };
    rtC.viewer = viewer2;
    rtC.viewerSetupToken = 2;
    assertEq(
        'stillLive false once runtime.viewer moves on to a different instance',
        prksPdfPersistenceStillLive(ctxC, ctxC.generation, rtC, viewer1, 1),
        false
    );
    assert(
        'stillLive true again for the new viewer/token',
        prksPdfPersistenceStillLive(ctxC, ctxC.generation, rtC, viewer2, 2) === true
    );
    let installedForStaleViewer = 0;
    prksInstallPdfAnnotationPersistenceIfCurrent(ctxC, ctxC.generation, rtC, viewer1, 1, function () {
        installedForStaleViewer += 1;
    });
    assertEq('install refuses a setup pinned to a superseded viewer', installedForStaleViewer, 0);
    let installedForCurrentViewer = 0;
    prksInstallPdfAnnotationPersistenceIfCurrent(ctxC, ctxC.generation, rtC, viewer2, 2, function () {
        installedForCurrentViewer += 1;
    });
    assertEq('install succeeds for the current viewer/token', installedForCurrentViewer, 1);

    // --- annotation-persistence worker pause()/resume() (AGENTS.md "Pause
    // annotation persistence while unreachable"). ---
    let pauseRetryQueue = [];
    let pauseFlushCount = 0;
    let pendingForResume = true;
    const pausableWorker = createPdfAnnotationPersistenceWorker({
        runtime: rtC,
        retryDelayMs: 1,
        schedule: function (fn) {
            pauseRetryQueue.push(fn);
            return pauseRetryQueue.length;
        },
        unschedule: function (id) {
            pauseRetryQueue = pauseRetryQueue.filter(function (_fn, i) {
                return i + 1 !== id;
            });
        },
        onFlush: function () {
            pauseFlushCount += 1;
        },
        hasPendingChanges: function () {
            return pendingForResume;
        },
    });
    pausableWorker.scheduleRetry();
    assert('pausable worker retry timer armed before pause', pausableWorker.retryTimer != null);
    pausableWorker.pause();
    assertEq('pause() cancels the armed retry timer', pausableWorker.retryTimer, null);
    assertEq('pause() does not destroy the worker', pausableWorker.destroyed, false);
    pauseRetryQueue.slice().forEach(function (fn) {
        fn();
    });
    assertEq('no flush fires from a timer already cancelled by pause()', pauseFlushCount, 0);
    pausableWorker.scheduleRetry();
    assertEq('scheduleRetry() while paused is a no-op (no retry storm offline)', pausableWorker.retryTimer, null);
    pausableWorker.resume();
    assertEq('resume() with pendingChanges requests exactly one flush', pauseFlushCount, 1);
    pendingForResume = false;
    pausableWorker.pause();
    pausableWorker.resume();
    assertEq('resume() with nothing pending does not flush again', pauseFlushCount, 1);

    // --- prksPdfPersistenceSetupEligible() (AGENTS.md "persistence setup
    // cannot install an active worker after an offline transition"):
    // stricter than prksPdfPersistenceStillLive() -- also requires
    // runtime.mode === 'work' and current online connectivity, so an async
    // setup started while online/'work' correctly abandons if either
    // changed underneath it, even though viewer identity/ctx/generation are
    // all still current. ---
    rtC.viewer = viewer2;
    rtC.viewerSetupToken = 2;
    rtC.mode = 'work';
    global.prksOfflineRuntimeState = function () {
        return 'online';
    };
    assert(
        'setup eligible when live + work mode + online',
        prksPdfPersistenceSetupEligible(ctxC, ctxC.generation, rtC, viewer2, 2) === true
    );
    rtC.mode = 'preview';
    assertEq(
        'setup ineligible once runtime.mode flips to preview',
        prksPdfPersistenceSetupEligible(ctxC, ctxC.generation, rtC, viewer2, 2),
        false
    );
    rtC.mode = 'work';
    global.prksOfflineRuntimeState = function () {
        return 'offline';
    };
    assertEq(
        'setup ineligible once connectivity is not online',
        prksPdfPersistenceSetupEligible(ctxC, ctxC.generation, rtC, viewer2, 2),
        false
    );
    global.prksOfflineRuntimeState = function () {
        return 'online';
    };
    assertEq(
        'setup ineligible for a superseded viewer/token even in work/online',
        prksPdfPersistenceSetupEligible(ctxC, ctxC.generation, rtC, viewer1, 1),
        false
    );
    assert(
        'setup eligible again once mode/connectivity/viewer all match',
        prksPdfPersistenceSetupEligible(ctxC, ctxC.generation, rtC, viewer2, 2) === true
    );

    assertEq('a second mount of the same viewer ends the first setup',
        prksPdfPersistenceStillLive(ctxC, ctxC.generation, rtC, viewer2, 1), false);
    assertEq('another viewer under the same setup number is not the one set up',
        prksPdfPersistenceStillLive(ctxC, ctxC.generation, rtC, viewer1, 2), false);
    rtC.mode = 'preview';
    [
        ['online_awaiting_base', false, true, false],
        ['online_awaiting_bridge', false, true, false],
        ['online_read_only', false, true, false],
        ['offline_read_only', false, true, true],
        ['offline_awaiting_base', false, true, true],
        ['offline_awaiting_bridge', false, true, true],
        ['offline_durable', true, true, true],
        ['pdf_bytes_unavailable', false, false, false],
    ].forEach(function (row) {
        rtC.annotationMutationReason = row[0];
        rtC.annotationMutationDurable = row[1];
        ['online', 'offline'].forEach(function (state, i) {
            global.prksOfflineRuntimeState = function () { return state; };
            assertEq('a read-only viewer sets up saving: ' + row[0] + ', ' + state,
                prksPdfPersistenceSetupEligible(ctxC, ctxC.generation, rtC, viewer2, 2), row[2 + i]);
        });
    });
    delete global.prksOfflineRuntimeState;

    const leave = createWorkPdfRuntime({ workId: 'work-leave' });
    [
        [false, {}, false],
        [false, { pendingChanges: true }, true],
        [false, { inFlight: true }, true],
        [false, { lastError: 'local_save_failed' }, true],
        [true, { pendingChanges: true, inFlight: true }, false],
        [true, { lastError: 'local_save_failed' }, true],
    ].forEach(function (row) {
        leave.annotationMutationDurable = row[0];
        leave.syncState = row[1];
        assertEq('leaving asks: durable ' + row[0] + ', ' + JSON.stringify(row[1]), leave.hasPendingSync(), row[2]);
    });

    prksDestroyAllTabContexts();

    if (failed) {
        console.log(failed + ' failed, ' + passed + ' passed');
        process.exit(1);
    }
    console.log('All ' + passed + ' PDF runtime isolation checks passed');
})().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});
