#!/usr/bin/env node
'use strict';

/**
 * Markup editing in an open Work PDF: when the viewer takes edits, what an
 * edit waits for, and what becomes of one that is not saved.
 *
 * Runs the shipped modules together over a stub viewer and server. The clock
 * is a stub: `wait(ms)` moves it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const strict = require('assert/strict');
const { createHash } = require('node:crypto');
const { mock } = require('node:test');

mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });

let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

const js = (name) => path.resolve(__dirname, '../../frontend/js', name);
global.window = global;
const element = () => {
    const classes = new Set();
    return {
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
        textContent: '', children: [],
        replaceChildren(...next) { this.children = next; },
        appendChild(child) { this.children.push(child); },
    };
};
global.document = { visibilityState: 'visible', getElementById: () => null, createElement: element };
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
global.addEventListener = () => {};
global.prksI18n = { t: (key) => key };
global.prksOwnerResource = require(js('owner-resource.js'));
require(js('pdf-work-runtime.js'));
require(js('pdf-annotation-state.js'));
require(js('pdf-annotation-reconcile.js'));
const { createPrksLocalStore } = require(js('local-store.js'));
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { loadManagedWrite, worksPdfScriptSource } = require('./pdf_module_loader.js');
const managedWrite = loadManagedWrite();
global.__prksManagedWrite = managedWrite;

let connectivity = 'online';
const connectivityListeners = new Set();
global.prksOfflineRuntimeState = () => connectivity;
global.prksOfflineRuntimeSubscribe = (fn) => {
    connectivityListeners.add(fn);
    return () => connectivityListeners.delete(fn);
};
function connect(state) {
    connectivity = state;
    [...connectivityListeners].forEach((fn) => fn(state));
}

let ctx = null;
let liveTabs = [];
global.prksForEachLiveTabContext = (fn) => liveTabs.forEach(fn);
global.prksGetFocusedTabContext = () => ctx;

let createViewer = null;
global.__createPrksPdfViewer = (options) => createViewer(options);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'prks-pdf-editing-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const scriptFile = path.join(scratch, 'works-pdf.cjs');
fs.writeFileSync(scriptFile, worksPdfScriptSource()
    .replace("import { createPrksPdfViewer } from '/js/pdf-viewer-runtime.js';\n",
        'const createPrksPdfViewer = globalThis.__createPrksPdfViewer;\n')
    .replace('export function initPdfViewerForWork', 'module.exports = initPdfViewerForWork;\nfunction initPdfViewerForWork'));
const openPdf = require(scriptFile);

const WORK = 'W-1';
const FILE = '/api/assets/AS-1/content';
const clone = (value) => JSON.parse(JSON.stringify(value));

function highlight(id, comment) {
    const box = { origin: { x: 72, y: 700 }, size: { width: 160, height: 14 } };
    return {
        id, type: 9, pageIndex: 0, contents: comment, custom: { prksComment: comment }, color: '#FFCD45',
        strokeColor: '#FFCD45', opacity: 1, blendMode: 'Multiply', rect: box, segmentRects: [box],
    };
}

function snapshotOf(items) {
    return {
        work_id: WORK, items: clone(items), known_absent: {},
        annotations: items.map((item) => ({ annotation_id: item.id, revision: 1 })),
        canonical_annotation_set_revision: 1, materialized_pdf_annotation_revision: 1,
    };
}

async function settle() {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function wait(ms) {
    for (let left = ms; left > 0; left -= 25) {
        mock.timers.tick(Math.min(25, left));
        await new Promise((resolve) => setImmediate(resolve));
    }
    await settle();
}

/** A viewer that takes user edits only while they are enabled, like the shipped one. */
function stubViewer(options, items) {
    const objects = new Map(items.map((item) => [item.id, clone(item)]));
    let programmatic = 0;
    const viewer = {
        options, labels: null, startedIn: options.mode, enabled: options.mode === 'work', switches: [], listeners: [], destroyed: false,
        userWrites: [], commits: true, listenersWhenEnabled: null,
        text: (id) => (objects.has(id) ? objects.get(id).contents : null),
        getAnnotations: () => [...objects.values()].map((raw) => ({ id: raw.id, pageIndex: raw.pageIndex, raw })),
        getAnnotation: (id) => viewer.getAnnotations().find((item) => item.id === id) || null,
        saveCopy: async () => new Uint8Array([37, 80, 68, 70]).buffer,
        setPageLabels(labels) { viewer.labels = labels; },
        setMutationEnabled(on) {
            if (on && !viewer.enabled) viewer.listenersWhenEnabled = viewer.listeners.length;
            viewer.enabled = on;
            viewer.switches.push(on);
        },
        beginProgrammaticAnnotationMutation() { programmatic += 1; },
        endProgrammaticAnnotationMutation() { programmatic -= 1; },
        onAnnotationEvent(fn) { viewer.listeners.push(fn); },
        offAnnotationEvent(fn) { viewer.listeners = viewer.listeners.filter((other) => other !== fn); },
        destroy() { viewer.destroyed = true; },
        async createAnnotation(_page, item) { write('create', item.id, () => objects.set(item.id, clone(item))); },
        async updateAnnotation(id, patch) {
            if (viewer.throws) throw new Error('the engine refused the write');
            write('update', id, () => objects.set(id, { ...objects.get(id), ...clone(patch) }));
        },
        async deleteAnnotation(id) { write('delete', id, () => objects.delete(id)); },
    };
    function write(kind, id, apply) {
        if (programmatic) return void apply();
        if (!viewer.enabled) return;
        const before = objects.get(id);
        apply();
        viewer.userWrites.push(kind + ' ' + id);
        if (viewer.commits) viewer.commit(kind, id, before);
    }
    viewer.commit = (kind, id, before) => viewer.listeners.forEach((fn) => fn({
        committed: true, kind, annotationId: id, annotation: clone(objects.get(id) || before),
    }));
    return viewer;
}

/** Opens the Work's PDF. `options.items` are its saved annotations. */
async function open(options = {}) {
    connectivity = 'online';
    const items = options.items || [highlight('a', 'first'), highlight('b', 'other')];
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), now: () => Date.now() });
    await store.getOrCreateDeviceId();
    const world = { store, viewers: [], snapshot: async () => ({ ok: true, json: async () => snapshotOf(items) }), confirms: 0 };
    if (options.snapshot) world.snapshot = options.snapshot(items);
    global.prksSync = { store, changed() {}, subscribe: () => () => {} };
    await global.prksRefreshPendingPdfAnnotations();
    global.prksOfflinePdfCacheName = async () => 'pdf';
    global.caches = { open: async () => ({ match: async () => (options.cached === false ? undefined : {}) }) };
    global.prksRequest = async (url) => (String(url).endsWith('/annotations-snapshot')
        ? world.snapshot() : { ok: true, json: async () => ({}) });
    global.prksConfirmDeletePdfAnnotation = async () => { world.confirms += 1; return world.onConfirm ? world.onConfirm() : true; };
    createViewer = async (opts) => {
        const viewer = stubViewer(opts, [...items, ...(options.imported || [])]);
        world.viewers.push(viewer);
        return viewer;
    };
    let runtime = null;
    const timers = new Map();
    const status = element();
    world.status = () => status.children.map((child) => child.textContent).join();
    global.prksOfflinePeekEntity = async () => (options.cachedBase ? snapshotOf(items) : null);
    ctx = {
        tabId: 't', generation: 1, mounted: true, destroyed: false, suspended: false, timers,
        isCurrent: (generation) => generation === 1,
        resourceTicket: () => ({}),
        resourceRegistry: { accepts: () => true },
        registerResource(_ticket, resource) { runtime = resource.value; return 'registered'; },
        getResource: (kind) => (kind === 'pdf' ? runtime : null),
        query: (selector) => (String(selector).includes('pdf-viewer') ? { innerHTML: '' }
            : String(selector).includes('annotation-sync-status') ? status : null),
        setTimer(name, id) { timers.set(name, id); },
        clearTimer(name) { clearTimeout(timers.get(name)); timers.delete(name); },
    };
    world.ctx = ctx;
    liveTabs = [ctx];
    openPdf(ctx, { id: WORK, file_path: FILE });
    await wait(100);
    world.runtime = runtime;
    world.viewer = world.viewers[0];
    world.failed = () => runtime.hasPendingSync();
    world.queued = async () => (await store.listOperations()).map((op) => op.operation + ' ' + op.payload.annotation_id);
    world.popup = (id) => runtime.openAnnotationPopup({ annId: id, pageIndex: 0, generation: 1, deletable: true });
    world.save = async (id, text) => {
        world.popup(id);
        void window.savePdfAnnotationComment(ctx, text, { annId: id });
        await settle();
    };
    return world;
}

/** `answer()` sends the saved annotations to each read that waits, and to each later one. */
async function openWithHeldSnapshot(options) {
    let answer = null;
    const answered = new Promise((resolve) => { answer = async () => { resolve(); await settle(); }; });
    const world = await open({ ...options, snapshot: (items) => async () => {
        await answered;
        return { ok: true, json: async () => snapshotOf(items) };
    } });
    return { world, answer };
}

async function editingStartsOnlyWhenAnEditCanBeSaved() {
    const { viewer, runtime } = await open();
    assert.equal(viewer.startedIn, 'preview');
    assert.equal(viewer.enabled, true);
    assert.equal(viewer.listenersWhenEnabled, 1, 'the save listener is there before the first edit');
    assert.equal(runtime.mode, 'work');
    assert.equal(runtime.annotationPersistence.paused, false);
}

async function editingWaitsForTheSavedAnnotations() {
    for (const cachedBase of [false, true]) {
        const { world, answer } = await openWithHeldSnapshot({ cachedBase });
        assert.equal(world.viewer.enabled, false);
        await answer();
        assert.equal(world.viewer.enabled, true);
        assert.equal(world.viewer.listenersWhenEnabled, 1);
    }
}

async function aLostConnectionKeepsTheViewerAndDurableEditing() {
    const { viewer, viewers, runtime, save, queued } = await open();
    const before = viewer.switches.length;
    connect('offline');
    await settle();
    assert.deepEqual(viewer.switches.slice(before).filter((on) => !on), [], 'the tools do not blink');
    assert.equal(viewer.enabled, true);
    assert.equal(runtime.annotationPersistence.paused, true, 'no upload offline');
    await save('a', 'offline text');
    assert.deepEqual(await queued(), ['SET_PDF_ANNOTATION a']);
    connect('online');
    await settle();
    assert.equal(runtime.annotationPersistence.paused, false);
    assert.equal(viewers.length, 1);
    assert.equal(viewer.destroyed, false);
    assert.equal(viewer.listeners.length, 1, 'one save listener');
}

async function anUncachedPdfIsReadOnlyOffline() {
    const { viewer, viewers, runtime } = await open({ cached: false });
    connect('offline');
    await settle();
    assert.equal(viewer.enabled, false);
    assert.equal(runtime.mode, 'preview');
    assert.equal(runtime.annotationPersistence.paused, true);
    connect('online');
    await settle();
    assert.equal(viewer.enabled, true);
    assert.equal(runtime.annotationPersistence.paused, false);
    assert.equal(viewers.length, 1);
    assert.equal(viewer.destroyed, false);
    assert.equal(viewer.listeners.length, 1);
}

async function everyOpenPdfFollowsTheConnection() {
    const unfocused = await open({ cached: false });
    const focused = await open({ cached: false });
    liveTabs = [unfocused.ctx, focused.ctx];
    for (const state of ['offline', 'online']) {
        connect(state);
        await settle();
        for (const [name, { viewer, runtime }] of Object.entries({ unfocused, focused })) {
            assert.equal(viewer.enabled, state === 'online', name + ' ' + state);
            assert.equal(runtime.annotationPersistence.paused, state === 'offline', name + ' ' + state);
        }
    }
}

async function aSetupThatLosesItsConnectionStartsAgain() {
    const { world, answer } = await openWithHeldSnapshot({ cached: false });
    connect('offline');
    await settle();
    await answer();
    assert.ok(!world.runtime.annotationPersistence, 'no worker after the connection is gone');
    assert.equal(world.viewer.listeners.length, 0);
    connect('online');
    await settle();
    assert.equal(world.viewer.enabled, true);
    assert.equal(world.viewer.listeners.length, 1);
    assert.equal(world.viewer.destroyed, false);
}

async function aSetupBelongsToOneViewer() {
    const { world, answer } = await openWithHeldSnapshot();
    world.runtime.viewer = stubViewer({ mode: 'preview' }, []);
    world.runtime.viewerSetupToken += 1;
    await answer();
    assert.ok(!world.runtime.annotationPersistence);
    assert.equal(world.viewer.listeners.length, 0);
}

async function aSavedCommentIsQueuedAndTheBaseStays() {
    const { runtime, viewer, save, queued, failed } = await open();
    const base = JSON.stringify(runtime.annotationCache.items);
    await save('a', 'second');
    assert.equal(viewer.text('a'), 'second');
    assert.deepEqual(await queued(), ['SET_PDF_ANNOTATION a']);
    assert.equal(JSON.stringify(runtime.annotationCache.items), base);
    assert.equal(failed(), false);
    assert.equal(runtime.annotationPopup.comment, 'second');
}

async function aRefusedCommentStaysUnsavedUntilItsPopupCloses() {
    for (const refusal of ['throws', 'locked']) {
        const { runtime, viewer, save, failed, status } = await open();
        if (refusal === 'throws') viewer.throws = true;
        else viewer.enabled = false;
        await save('a', 'lost');
        assert.equal(failed(), true, refusal);
        assert.equal(status(), 'Could not save locally');
        await runtime.flushAnnotations();
        await settle();
        assert.equal(failed(), true, refusal + ': an upload does not save the comment');
        runtime.closeAnnotationPopup('a');
        await settle();
        assert.equal(failed(), false, refusal);
        assert.equal(status(), 'work.annotations.saved');
    }
}

async function anEditTheViewerNeverCommitsIsReported() {
    const { viewer, save, failed } = await open();
    viewer.commits = false;
    await save('a', 'uncommitted');
    await wait(9900);
    assert.equal(failed(), false);
    await wait(200);
    assert.equal(failed(), true);
}

async function aCommittedEditIsNotReportedLater() {
    const { save, failed } = await open();
    await save('a', 'committed');
    await wait(10100);
    assert.equal(failed(), false);
}

/** Holds the store's writes: `release(id)` lets the held write of `id` finish. */
function holdWrites(world) {
    const real = world.store.savePdfAnnotation.bind(world.store);
    const held = [];
    world.store.savePdfAnnotation = async (work, desired, observed) => {
        const outcome = await new Promise((resolve) => held.push(resolve));
        if (outcome === 'fail') throw new Error('quota');
        return real(work, desired, observed);
    };
    return async (outcome) => {
        await settle();
        held.shift()(outcome);
        await settle();
    };
}

async function aProjectionKeepsEditsThatStillWait() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    await world.save('b', 'b1');
    await release();
    assert.equal(world.viewer.text('b'), 'b1', 'another annotation waits');
    await release();
    assert.deepEqual([world.viewer.text('a'), world.viewer.text('b')], ['a1', 'b1']);
    assert.equal(world.failed(), false);
}

async function aSecondEditOfOneAnnotationSurvivesTheFirstWrite() {
    for (const outcome of ['save', 'fail']) {
        const world = await open();
        const release = holdWrites(world);
        await world.save('a', 'a1');
        await world.save('a', 'a2');
        await release(outcome);
        assert.equal(world.viewer.text('a'), 'a2', outcome);
        await release();
        assert.equal(world.viewer.text('a'), 'a2', outcome);
        assert.equal(world.failed(), false, outcome);
    }
}

async function aFailedWriteRollsBackOnlyItsOwnAnnotation() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    world.viewer.commits = false;
    await world.save('b', 'b1');
    await release('fail');
    assert.equal(world.viewer.text('a'), 'first');
    assert.equal(world.viewer.text('b'), 'b1', 'an edit without its commit yet');
}

async function aFailedCommentIsSavedOnlyByAWriteThatCarriesIt() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    await release('fail');
    assert.equal(world.failed(), true);
    await world.viewer.updateAnnotation('a', { color: '#00ff00' });
    await release();
    assert.equal(world.failed(), true, 'a colour change saves the old comment');
    await world.viewer.updateAnnotation('b', { color: '#00ff00' });
    await release();
    assert.equal(world.failed(), true, 'another annotation');
    await world.save('a', 'a1');
    await release();
    assert.equal(world.failed(), false);
}

async function aFailureAfterItsPopupClosedEndsWithTheNextSavedEdit() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    world.runtime.closeAnnotationPopup('a');
    await release('fail');
    assert.equal(world.failed(), true);
    await world.save('b', 'b1');
    await release();
    assert.equal(world.failed(), false);
}

async function markupThatWasNeverSavedStaysUnsavedWhileItIsOnThePage() {
    const imported = [highlight('imported', 'from the file')];
    const world = await open({ imported });
    const release = holdWrites(world);
    await world.save('imported', 'new text');
    await release('fail');
    world.runtime.closeAnnotationPopup('imported');
    assert.equal(world.runtime.annotationUnsaved('imported'), true);
    assert.equal(world.failed(), true);
    await world.viewer.deleteAnnotation('imported');
    await release();
    assert.equal(world.runtime.annotationUnsaved('imported'), false);
    assert.equal(world.failed(), false);
}

async function unsavedMarkupThatLeftThePageIsForgottenWhenItsDeleteFails() {
    const world = await open({ imported: [highlight('imported', 'from the file')] });
    const release = holdWrites(world);
    await world.save('imported', 'new text');
    await release('fail');
    world.runtime.closeAnnotationPopup('imported');
    await world.viewer.deleteAnnotation('imported');
    await release('fail');
    assert.equal(world.runtime.annotationUnsaved('imported'), false);
}

async function anEditOfMarkupThatIsQueuedIsNoCreate() {
    const world = await open();
    await world.viewer.createAnnotation(0, highlight('new', 'created'));
    await settle();
    assert.deepEqual(await world.queued(), ['CREATE_PDF_ANNOTATION new']);
    const release = holdWrites(world);
    await world.save('new', 'edited');
    await release('fail');
    assert.equal(world.viewer.text('new'), 'created');
    assert.equal(world.runtime.annotationUnsaved('new'), false);
}

async function aReconnectKeepsEditsThatStillWait() {
    const world = await open();
    holdWrites(world);
    await world.save('a', 'a1');
    connect('offline');
    await settle();
    connect('online');
    await wait(500);
    assert.equal(world.viewer.text('a'), 'a1');
}

async function aReplacedViewerSavesNothing() {
    const world = await open();
    const old = world.viewer;
    world.runtime.viewer = stubViewer({ mode: 'work' }, []);
    world.runtime.viewerSetupToken += 1;
    await old.updateAnnotation('a', { contents: 'late', custom: { prksComment: 'late' } });
    await settle();
    assert.deepEqual(await world.queued(), []);
}

async function anAcknowledgementKeepsEditsThatStillWait() {
    const world = await open();
    holdWrites(world);
    await world.save('a', 'a1');
    global.prksApplyPdfAnnotationAckToLiveRuntimes({
        work_id: WORK, annotation_id: 'b', present: true, annotation: highlight('b', 'from the server'),
        server_revision: 2, changed: true, canonical_annotation_set_revision: 2,
    });
    await settle();
    assert.equal(world.viewer.text('b'), 'from the server');
    assert.equal(world.viewer.text('a'), 'a1');
}

const EDITS = {
    comment: (world) => { world.popup('a'); return window.savePdfAnnotationComment(world.ctx, 'edited', { annId: 'a' }); },
    'popup delete': (world) => { world.popup('a'); return window.deletePdfAnnotationFromEditor(world.ctx, { annId: 'a' }); },
    'drawer delete': (world) => window.deletePdfAnnotationFromList(world.ctx, 'a'),
};

async function anEditWaitsForTheRunningExport() {
    for (const [name, edit] of Object.entries(EDITS)) {
        const world = await open();
        assert.equal(managedWrite.prksBeginAnnotationMaterializationGate(world.runtime), true);
        const done = edit(world);
        await wait(100);
        assert.deepEqual(world.viewer.userWrites, [], name);
        assert.equal(world.confirms, name === 'comment' ? 0 : 1, name + ': the question does not wait');
        managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
        await wait(50);
        await done;
        assert.equal(world.viewer.userWrites.length, 1, name);
    }
}

async function aReadOnlyPageRefusesEveryEdit() {
    const locks = {
        'not allowed': (runtime) => { runtime.annotationMutationAllowed = false; },
        'no durable queue': (runtime) => { runtime.annotationMutationDurable = false; },
        'a catch-up projection': (runtime) => { runtime._annotationCatchUpBlocksMutation = true; },
        'an export hand-off that never ends': (runtime) => { runtime._annotationMaterializationHandoff = true; },
        'an export that never ends': (runtime) => { runtime._annotationMaterializing = true; },
    };
    for (const [lock, set] of Object.entries(locks)) {
        for (const [name, edit] of Object.entries(EDITS)) {
            const world = await open();
            set(world.runtime);
            const done = edit(world);
            await wait(lock.endsWith('never ends') ? 30100 : 50);
            await done;
            assert.deepEqual(world.viewer.userWrites, [], name + ' with ' + lock);
        }
    }
}

async function aPageThatLocksWhileTheEditWaitsRefusesIt() {
    for (const [name, edit] of Object.entries(EDITS)) {
        const world = await open();
        managedWrite.prksBeginAnnotationMaterializationGate(world.runtime);
        const done = edit(world);
        await wait(50);
        world.runtime.annotationMutationAllowed = false;
        managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
        await wait(50);
        await done;
        assert.deepEqual(world.viewer.userWrites, [], name);
    }
}

async function aDeleteReachesOnlyTheViewerItWasAskedIn() {
    for (const name of ['popup delete', 'drawer delete']) {
        const world = await open();
        const next = stubViewer({ mode: 'work' }, [highlight('a', 'first')]);
        world.onConfirm = () => { world.runtime.viewer = next; return true; };
        await EDITS[name](world);
        assert.deepEqual([world.viewer.userWrites, next.userWrites], [[], []], name);
    }
}

/** The globals in `fakes` stand while `run` does. */
async function withGlobals(fakes, run) {
    const before = Object.keys(fakes).map((name) => [name, global[name]]);
    Object.assign(global, fakes);
    try {
        await run();
    } finally {
        for (const [name, value] of before) global[name] = value;
    }
}

const EXPORT_SHA256 = createHash('sha256').update(Buffer.from([37, 80, 68, 70])).digest('hex');
const PAGES = (assetId) => ({ value: { asset_id: assetId, content_url: '/api/assets/' + assetId + '/content' } });

/** Opens the PDF with annotations that its file does not have yet, then exports it. The server answers with `saved`. */
async function openAndExport(saved) {
    const world = await open({ snapshot: (items) => async () => ({
        ok: true, json: async () => ({ ...snapshotOf(items), canonical_annotation_set_revision: 2 }),
    }) });
    const pane = { parentNode: { insertBefore() {} }, nextSibling: null, replaceWith() {} };
    const query = world.ctx.query;
    world.ctx.query = (selector) => (String(selector).includes('pdf-viewer') ? pane : query(selector));
    global.prksOfflinePdfCacheName = async () => null;
    global.prksRequest = async () => ({ ok: true, json: async () => ({ pdf_missing_annotation_ids: [], ...saved }) });
    // The real digest runs on another thread, which the stub clock does not wait for.
    const digest = mock.method(crypto.subtle, 'digest', async () => Buffer.from(EXPORT_SHA256, 'hex'));
    void world.runtime._flushAnnotationsImpl();
    await wait(1000);
    digest.mock.restore();
    return world;
}

async function aReplacementViewerKeepsTheControlsOfTheReader() {
    const reads = [];
    const opened = [];
    const captured = [];
    await withGlobals({
        prksReadAssetPages: async (assetId) => { reads.push(assetId); return PAGES(assetId); },
        prksPageLabels: {
            watch: (_work, show) => { show(['i', 'ii']); return () => {}; },
            open: (work, info) => opened.push([work.id, info.pageNumber]),
        },
        prksPassageCaptureFromSelection: (work, source) => ({ work, asset_id: source.asset_id }),
        prksCreatePassageDurably: async (capture) => { captured.push([capture.work, capture.asset_id]); },
        document: { ...document, createElement: () => ({ ...element(), setAttribute() {}, remove() {} }) },
    }, async () => {
        const world = await openAndExport({ file_path: '/api/assets/AS-2/content' });
        assert.equal(world.viewers.length, 2, 'the file at the new key opens in a new viewer');
        assert.deepEqual(reads, ['AS-1', 'AS-2'], 'each viewer reads its own document once');
        for (const viewer of world.viewers) {
            assert.equal(viewer.options.passageCaptureLabel, 'passages.capture.action');
            assert.equal(viewer.options.passageCaptureBusyLabel, 'passages.capture.busy');
            assert.equal(viewer.options.toolbarLabels.nextPage, 'pdfViewer.nextPage');
            assert.deepEqual(viewer.labels, ['i', 'ii']);
            viewer.options.onPageLabelsRequest({ pageNumber: 3 });
            assert.deepEqual(opened.pop(), [WORK, 3]);
            assert.equal(await viewer.options.onPassageCaptureRequest()({ text: ['words'] }), true);
            assert.deepEqual(captured.pop(), [WORK, 'AS-2'], 'a capture names the document the reader shows');
        }
    });
}

async function labelsThatChangeReachTheOpenReaderAndItsAnnotationList() {
    let show = null;
    let drawn = 0;
    await withGlobals({
        prksPageLabels: { watch: (_work, fn) => { show = fn; return () => {}; } },
        prksVueSyncWorkPdfAnnotationDrawer: () => { drawn += 1; },
    }, async () => {
        const world = await open();
        const before = drawn;
        show(['i', 'ii']);
        assert.deepEqual(world.viewer.labels, ['i', 'ii']);
        assert.equal(drawn, before + 1);
        show(null);
        assert.equal(world.viewer.labels, null);
    });
}

async function aHiddenPageDoesNotMoveTheRememberedPosition() {
    const { viewer, runtime } = await open();
    viewer.options.onPageChange({ pageNumber: 3, pageCount: 9 });
    assert.equal(runtime.pageSession.pageNumber, 3);
    document.visibilityState = 'hidden';
    viewer.options.onPageChange({ pageNumber: 7, pageCount: 9 });
    document.visibilityState = 'visible';
    assert.equal(runtime.pageSession.pageNumber, 3);
}

async function aStoredExportKeepsTheDocumentUntilItIsReadAgain() {
    const answers = [];
    const read = () => new Promise((resolve) => { answers.push(resolve); });
    await withGlobals({
        prksReadAssetPages: async (assetId) => (answers.length ? read() : (answers.push(null), PAGES(assetId))),
    }, async () => {
        const world = await openAndExport({ file_path: '/api/assets/AS-2/content', export_sha256: EXPORT_SHA256 });
        assert.equal(world.viewers.length, 1, 'the viewer already shows these bytes');
        assert.equal(answers.length, 2, 'the document is read again after the export');
        assert.equal(world.runtime.passageSource.asset_id, 'AS-1');
        answers[1](PAGES('AS-2'));
        await settle();
        assert.equal(world.runtime.passageSource.asset_id, 'AS-2');
    });
}

// A scenario that never settles lets Node stop early: that run failed.
process.exitCode = 1;
(async function main() {
    let failed = 0;
    for (const scenario of [
        editingStartsOnlyWhenAnEditCanBeSaved,
        editingWaitsForTheSavedAnnotations,
        aLostConnectionKeepsTheViewerAndDurableEditing,
        anUncachedPdfIsReadOnlyOffline,
        everyOpenPdfFollowsTheConnection,
        aSetupThatLosesItsConnectionStartsAgain,
        aSetupBelongsToOneViewer,
        aSavedCommentIsQueuedAndTheBaseStays,
        aRefusedCommentStaysUnsavedUntilItsPopupCloses,
        anEditTheViewerNeverCommitsIsReported,
        aCommittedEditIsNotReportedLater,
        aProjectionKeepsEditsThatStillWait,
        aSecondEditOfOneAnnotationSurvivesTheFirstWrite,
        aFailedWriteRollsBackOnlyItsOwnAnnotation,
        aFailedCommentIsSavedOnlyByAWriteThatCarriesIt,
        aFailureAfterItsPopupClosedEndsWithTheNextSavedEdit,
        markupThatWasNeverSavedStaysUnsavedWhileItIsOnThePage,
        unsavedMarkupThatLeftThePageIsForgottenWhenItsDeleteFails,
        anEditOfMarkupThatIsQueuedIsNoCreate,
        anAcknowledgementKeepsEditsThatStillWait,
        aReconnectKeepsEditsThatStillWait,
        aReplacedViewerSavesNothing,
        anEditWaitsForTheRunningExport,
        aReadOnlyPageRefusesEveryEdit,
        aPageThatLocksWhileTheEditWaitsRefusesIt,
        aDeleteReachesOnlyTheViewerItWasAskedIn,
        aReplacementViewerKeepsTheControlsOfTheReader,
        labelsThatChangeReachTheOpenReaderAndItsAnnotationList,
        aHiddenPageDoesNotMoveTheRememberedPosition,
        aStoredExportKeepsTheDocumentUntilItIsReadAgain,
    ]) {
        try {
            await scenario();
        } catch (error) {
            console.error('FAIL  ' + scenario.name);
            console.error(error);
            failed += 1;
        }
    }
    if (!failed) console.log('All ' + checks + ' Work PDF editing checks passed');
    process.exit(failed ? 1 : 0);
})();
