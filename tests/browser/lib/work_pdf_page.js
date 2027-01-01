'use strict';

/**
 * One open Work PDF for Node selftests: the shipped PDF modules together over
 * a stub viewer and a stub server. The clock is virtual: `wait(ms)` costs no time.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const strict = require('assert/strict');
const { installVirtualTime } = require('./virtual_time.js');

installVirtualTime();

let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

const js = (name) => path.resolve(__dirname, '../../../frontend/js', name);
global.window = global;
const element = () => {
    const classes = new Set();
    const attributes = new Map();
    const style = new Map();
    return {
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
        dataset: {},
        style: { setProperty: (name, value) => style.set(name, value), getPropertyValue: (name) => style.get(name) || '', removeProperty: (name) => style.delete(name) },
        textContent: '', innerHTML: '', className: '', hidden: false, children: [],
        parentNode: { insertBefore() {} },
        setAttribute(name, value) { attributes.set(name, value); },
        getAttribute: (name) => attributes.get(name) ?? null,
        replaceChildren(...next) { this.children = next; },
        appendChild(child) { this.children.push(child); },
        replaceWith(next) { this.replacedBy = next; },
        remove() {},
    };
};
global.document = { visibilityState: 'visible', getElementById: () => null, createElement: element };
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
global.addEventListener = () => {};
// Hashes on this thread, so `settle()` is enough to see the result.
const { createHash, randomUUID } = require('crypto');
const digest = async (_name, bytes) => new Uint8Array(createHash('sha256').update(Buffer.from(bytes)).digest()).buffer;
Object.defineProperty(globalThis, 'crypto', { value: { randomUUID, subtle: { digest } } });
global.prksI18n = { t: (key) => key };
global.prksOwnerResource = require(js('owner-resource.js'));
require(js('pdf-work-runtime.js'));
require(js('pdf-annotation-state.js'));
require(js('pdf-annotation-reconcile.js'));
const { createPrksLocalStore } = require(js('local-store.js'));
const { createFakeIndexedDBFactory } = require('./fake_indexeddb.js');
const { loadManagedWrite, worksPdfScriptSource } = require('../pdf_module_loader.js');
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
let openPages = [];
let liveTabs = [];
global.prksForEachLiveTabContext = (fn) => liveTabs.forEach(fn);
global.prksGetFocusedTabContext = () => ctx;

let createViewer = null;
global.__createPrksPdfViewer = (options) => createViewer(options);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'prks-pdf-editing-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const scriptFile = path.join(scratch, 'works-pdf.cjs');
fs.writeFileSync(scriptFile, worksPdfScriptSource()
    .replace("import { createPrksPdfViewer, inspectPdf } from '/js/pdf-viewer-runtime.js';\n",
        'const createPrksPdfViewer = globalThis.__createPrksPdfViewer; const inspectPdf = null;\n')
    .replace('export function initPdfViewerForWork', 'module.exports = initPdfViewerForWork;\nfunction initPdfViewerForWork'));
const openPdf = require(scriptFile);

const WORK = 'W-1';
const FILE = '/api/assets/AS-1/content';
/** The document FILE holds, by the hash of its upload. */
const SOURCE = 'a'.repeat(64);
const clone = (value) => JSON.parse(JSON.stringify(value));

function highlight(id, comment) {
    const box = { origin: { x: 72, y: 700 }, size: { width: 160, height: 14 } };
    return {
        id, type: 9, pageIndex: 0, contents: comment, custom: { prksComment: comment }, color: '#FFCD45',
        strokeColor: '#FFCD45', opacity: 1, blendMode: 'Multiply', rect: box, segmentRects: [box],
    };
}

/** The server's annotation set of the Work, and the set its PDF file holds. */
function serverOf(items, fields) {
    return { items: clone(items), knownAbsent: {}, revision: 1, materialized: 1, path: FILE, source: SOURCE, ...fields };
}

function snapshotOf(server) {
    return {
        work_id: WORK, items: clone(server.items), known_absent: clone(server.knownAbsent),
        annotations: server.items.map((item) => ({ annotation_id: item.id, revision: 1 })),
        canonical_annotation_set_revision: server.revision, materialized_pdf_annotation_revision: server.materialized,
        file_path: server.path, source_sha256: server.source,
    };
}

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const refused = (status, body = {}) => ({ ok: false, status, json: async () => body });

async function settle() {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function wait(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await settle();
}

const VIEWER_COMMANDS = [
    'goToPage', 'selectAnnotation', 'deselectAnnotation', 'jumpToAnnotation', 'resize', 'cancelPassageRegion',
    'openSearch', 'closeSearch', 'commitSearch', 'clearSearchMatches',
];

/** A viewer that takes user edits only while they are enabled, like the shipped one. */
function stubViewer(options, items) {
    const objects = new Map(items.map((item) => [item.id, clone(item)]));
    let programmatic = 0;
    const viewer = {
        options, labels: null, startedIn: options.mode, drawerOpen: false, enabled: options.mode === 'work', switches: [], listeners: [], destroyed: false,
        userWrites: [], commands: [], commits: true, listenersWhenEnabled: null,
        text: (id) => (objects.has(id) ? objects.get(id).contents : null),
        getAnnotations: () => [...objects.values()].map((raw) => ({ id: raw.id, pageIndex: raw.pageIndex, raw })),
        getAnnotation: (id) => viewer.getAnnotations().find((item) => item.id === id) || null,
        saveCopy: async () => new Uint8Array([37, 80, 68, 70]).buffer,
        setMutationEnabled(on) {
            if (on && !viewer.enabled) viewer.listenersWhenEnabled = viewer.listeners.length;
            viewer.enabled = on;
            viewer.switches.push(on);
        },
        beginProgrammaticAnnotationMutation() { programmatic += 1; },
        endProgrammaticAnnotationMutation() { programmatic -= 1; },
        onAnnotationEvent(fn) { viewer.listeners.push(fn); },
        offAnnotationEvent(fn) { viewer.listeners = viewer.listeners.filter((other) => other !== fn); },
        setPageLabels(labels) { viewer.labels = labels; },
        setAnnotationDrawerOpen(on) { viewer.drawerOpen = on; },
        setSearchDriver(driver) { viewer.search = driver; },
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
    for (const name of VIEWER_COMMANDS) viewer[name] = (...args) => { viewer.commands.push([name, ...args.map((arg) => (typeof arg === 'object' ? JSON.stringify(arg) : arg))].join(' ')); };
    return viewer;
}

/**
 * Opens the Work's PDF. `options.items` are its saved annotations, `options.server` more of the
 * server's state, `options.imported` markup that only the file holds (or a function of the mount). `options.on` answers
 * 'snapshot', 'pdf' or 'adopt' requests in place of the server; `options.files` are the stored files.
 */
async function open(options = {}) {
    connectivity = 'online';
    const items = options.items || [highlight('a', 'first'), highlight('b', 'other')];
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), now: () => Date.now() });
    await store.getOrCreateDeviceId();
    const syncListeners = new Set();
    const world = {
        store, viewers: [], confirms: 0, requests: [], painted: [], on: { ...options.on },
        server: serverOf(items, options.server),
        sent: (what) => world.requests.filter((request) => request.what === what),
        notify: (event) => syncListeners.forEach((fn) => fn(event)),
    };
    const server = {
        snapshot: () => ok(snapshotOf(world.server)),
        adopt: () => ok({}),
        pdf(url) {
            world.server.materialized = Number(new URL(url, 'http://prks').searchParams.get('materialized_annotation_set_revision'));
            return ok({ file_path: world.server.path });
        },
    };
    global.prksSync = {
        store, changed() {},
        subscribe(fn) { syncListeners.add(fn); return () => syncListeners.delete(fn); },
        resolveConflict: (op, choice) => store.resolveConflict(op.op_id, choice === 'apply', () => {}),
    };
    await global.prksRefreshPendingPdfAnnotations();
    const cached = new Map(options.cached === false ? [] : [[FILE, '%PDF']]);
    world.cached = cached;
    global.prksOfflinePdfCacheName = async () => 'pdf';
    global.prksBrowserScope = { verify: async () => 'same' };
    global.caches = { open: async () => ({
        match: async (key) => (cached.has(key) ? {} : undefined),
        put: async (key, response) => {
            if (world.cacheFull) throw new Error('quota');
            cached.set(key, await response.text());
        },
    }) };
    global.prksRequest = async (url, init) => {
        const file = options.files && options.files[url];
        if (file) return new Response(file);
        const what = { 'annotations-snapshot': 'snapshot', adopt: 'adopt', pdf: 'pdf' }[String(url).split('?')[0].split('/').pop()];
        world.requests.push({ what, url, init });
        if (!what) return options.lookup ? options.lookup() : refused(404);
        return (world.on[what] || server[what])(url, init);
    };
    global.prksOfflineCacheServerEntity = async (type, id, value) => { world.published = { type, id, value: clone(value) }; };
    global.prksVueSyncWorkPdfAnnotationDrawer = () => {
        const list = world.runtime && world.runtime.annotationList;
        if (list && list.published) world.painted.push(list.items.map((item) => item.id).join());
    };
    global.prksConfirmDeletePdfAnnotation = async () => { world.confirms += 1; return world.onConfirm ? world.onConfirm() : true; };
    world.onMount = options.onMount;
    let mounts = -1;
    createViewer = async (opts) => {
        if (options.mounting) await options.mounting();
        mounts += 1;
        if (world.onMount) world.onMount(mounts);
        const imported = typeof options.imported === 'function' ? options.imported(mounts) : options.imported || [];
        const viewer = stubViewer(opts, [...items, ...imported]);
        Object.assign(viewer, options.viewer, world.nextViewer);
        world.viewers.push(viewer);
        return viewer;
    };
    const timers = new Map();
    const status = element();
    const pane = { ...element(), getBoundingClientRect: () => ({ width: world.paneWidth }) };
    world.paneWidth = 1200;
    const host = element();
    world.pane = pane;
    world.status = () => status.children.map((child) => child.textContent || child.children.map((part) => part.textContent).join('')).join();
    /** The buttons of the conflict shown for an annotation, by their label. */
    world.conflict = (id) => {
        const row = status.children.find((child) => child.getAttribute('data-prks-annotation-conflict') === id);
        return row && Object.fromEntries(row.children.filter((child) => child.onclick).map((child) => [child.textContent, child.onclick]));
    };
    global.prksOfflinePeekEntity = async () => (options.cachedBase ? snapshotOf(world.server) : null);
    ctx = {
        tabId: 't', generation: 1, mounted: true, destroyed: false, suspended: false, timers,
        isCurrent: (generation) => generation === world.ctx.generation,
        resourceTicket: () => ({}),
        resourceRegistry: { accepts: () => true },
        registerResource(_ticket, resource) { world.runtime = resource.value; world.resource = resource; return 'registered'; },
        getResource: (kind) => (kind === 'pdf' ? world.runtime : null),
        query: (selector) => (String(selector).includes('pdf-viewer') ? host
            : String(selector).includes('annotation-sync-status') ? status
                : String(selector) === '.work-pdf-pane' ? pane : null),
        setTimer(name, id) { timers.set(name, id); },
        clearTimer(name) { clearTimeout(timers.get(name)); timers.delete(name); },
        ...options.tab,
    };
    world.ctx = ctx;
    liveTabs = [ctx];
    openPdf(ctx, { id: WORK, file_path: FILE });
    if (options.beforeTimer) options.beforeTimer(ctx);
    await wait(100);
    const runtime = world.runtime;
    if (runtime) openPages.push(runtime);
    world.viewer = world.viewers[0];
    world.failed = () => runtime.hasPendingSync();
    world.queued = async () => (await store.listOperations()).map((op) => op.operation + ' ' + op.payload.annotation_id);
    world.popup = (id) => runtime.openAnnotationPopup({ annId: id, pageIndex: 0, generation: 1, deletable: true });
    world.save = async (id, text) => {
        world.popup(id);
        void window.savePdfAnnotationComment(world.ctx, text, { annId: id });
        await settle();
    };
    return world;
}

/** A request that waits: `answer()` lets it, and each later one, through to `then`. */
function held(then) {
    let release = null;
    const released = new Promise((resolve) => { release = resolve; });
    return {
        wait: async (...args) => { await released; return then(...args); },
        answer: async () => { release(); await settle(); },
    };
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

/** Runs the scenarios in order, each with only its own pages open, and ends the process with their result. */
async function run(label, scenarios) {
    // A scenario that never settles lets Node stop early: that run failed.
    process.exitCode = 1;
    let failed = 0;
    for (const scenario of scenarios) {
        try {
            await scenario();
        } catch (error) {
            console.error('FAIL  ' + scenario.name);
            console.error(error);
            failed += 1;
        }
        openPages.forEach((page) => page.destroy());
        openPages = [];
    }
    if (!failed) console.log('All ' + checks + ' ' + label + ' checks passed');
    process.exit(failed ? 1 : 0);
}

module.exports = {
    FILE, SOURCE, WORK, assert, connect, held, highlight, holdWrites, managedWrite, ok, open, refused, run, serverOf, settle, snapshotOf, stubViewer, wait,
    /** The tabs that hear a connectivity change or an acknowledgement. */
    setLiveTabs(tabs) { liveTabs = tabs; },
};
