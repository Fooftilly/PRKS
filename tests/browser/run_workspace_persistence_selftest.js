#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '../..');

class MemoryStorage {
    constructor() {
        this.store = Object.create(null);
        this.writes = 0;
        this.throwOnSet = false;
    }
    getItem(k) {
        return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null;
    }
    setItem(k, v) {
        if (this.throwOnSet) {
            const err = new Error('quota');
            err.name = 'QuotaExceededError';
            throw err;
        }
        this.writes += 1;
        this.store[k] = String(v);
    }
    removeItem(k) {
        delete this.store[k];
    }
    get length() {
        return Object.keys(this.store).length;
    }
    key(i) {
        const keys = Object.keys(this.store);
        return i >= 0 && i < keys.length ? keys[i] : null;
    }
}

const store = new MemoryStorage();
global.localStorage = store;

const nav = require(path.join(rootDir, 'frontend/js/navigation.js'));
const tree = require(path.join(rootDir, 'frontend/js/workspace-tree.js'));
const persist = require(path.join(rootDir, 'frontend/js/workspace-persistence.js'));
const wsApi = require(path.join(rootDir, 'frontend/js/workspace-tabs.js'));

const { createPrksWorkspaceTabs } = wsApi;
const KEY = persist.PRKS_WORKSPACE_PERSISTENCE_KEY;

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : ' ' + (detail || '')));
}

function assertEq(name, got, want) {
    const ok = got === want;
    record(name, ok, ok ? '' : 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : detail || '');
}

function withFakeTimers(fn) {
    const realSet = global.setTimeout;
    const realClear = global.clearTimeout;
    const timers = [];
    let nextId = 1;
    global.setTimeout = function (cb, _ms) {
        const id = nextId;
        nextId += 1;
        timers.push({ id: id, cb: cb });
        return id;
    };
    global.clearTimeout = function (id) {
        for (let i = timers.length - 1; i >= 0; i--) {
            if (timers[i].id === id) timers.splice(i, 1);
        }
    };
    try {
        return fn({
            timers: timers,
            fire: function () {
                const batch = timers.splice(0, timers.length);
                for (let i = 0; i < batch.length; i++) batch[i].cb();
            },
        });
    } finally {
        global.setTimeout = realSet;
        global.clearTimeout = realClear;
    }
}

function collectKeys(value, out) {
    if (!value || typeof value !== 'object') return out;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) collectKeys(value[i], out);
        return out;
    }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
        out[keys[i]] = true;
        collectKeys(value[keys[i]], out);
    }
    return out;
}

function stripTree(node) {
    if (!node) return null;
    if (node.type === 'leaf') return { type: 'leaf', tabId: node.tabId };
    return {
        type: 'split',
        axis: node.axis,
        ratio: node.ratio,
        first: stripTree(node.first),
        second: stripTree(node.second),
    };
}

function makeHistory(initialHash) {
    let hash = initialHash;
    let href = 'http://127.0.0.1/' + initialHash;
    let state = null;
    return {
        getHash: function () {
            return hash;
        },
        getHref: function () {
            return href;
        },
        getState: function () {
            return state;
        },
        pushState: function (s, url) {
            const u = new URL(url);
            hash = u.hash;
            href = url;
            state = s;
        },
        replaceState: function (s, url) {
            if (url) {
                const u = new URL(url);
                hash = u.hash;
                href = url;
            }
            state = s;
        },
        setLocation: function (nextHash) {
            hash = nextHash;
            href = 'http://127.0.0.1/' + nextHash;
        },
    };
}

function makeHarness(opts) {
    opts = opts || {};
    const hist = makeHistory(opts.hash || '#/folders');
    const life = { mount: [], park: [], destroy: [] };
    const mounted = Object.create(null);
    const renders = [];
    const persistCalls = [];
    const ws = createPrksWorkspaceTabs({
        parseRoute: nav.prksParseRoute,
        routeLoadingTitle: nav.prksRouteLoadingTitle,
        routeTabIcon: nav.prksRouteTabIcon,
        homeHash: '#/folders',
        historyAdapter: hist,
        supportsTile: nav.prksRouteSupportsTile,
        loadSnapshot: opts.loadSnapshot,
        persistNotify: function (snap) {
            persistCalls.push(snap);
        },
        renderRoute: function (options) {
            renders.push(options || {});
        },
        onMountContext: function (tabId) {
            life.mount.push(tabId);
            mounted[tabId] = true;
        },
        onParkContext: function (tabId) {
            life.park.push(tabId);
            delete mounted[tabId];
        },
        onDestroyContext: function (tabId) {
            life.destroy.push(tabId);
            delete mounted[tabId];
        },
        onChange: function () {
            if (typeof opts.onPaint === 'function') opts.onPaint(ws);
        },
        announce: function () {},
        publishMainShell: function () {},
    });
    if (opts.skipBootstrap) {
        return { ws: ws, hist: hist, life: life, mounted: mounted, renders: renders, persistCalls: persistCalls };
    }
    ws.bootstrap(opts.hash || '#/folders');
    return {
        ws: ws,
        hist: hist,
        life: life,
        mounted: mounted,
        renders: renders,
        persistCalls: persistCalls,
        isMounted: function (tabId) {
            return !!mounted[tabId];
        },
        mountedCount: function () {
            return Object.keys(mounted).length;
        },
    };
}

/**
 * Unlike makeHarness() above (which spies on persistNotify), this harness omits
 * persistNotify entirely so workspace-tabs.js's noteCanonicalChange() falls through to the
 * real global scheduler (root.prksScheduleWorkspacePersistence /
 * root.prksFlushWorkspacePersistence from workspace-persistence.js, attached to the same
 * Node `global` both modules use as `root`). This exercises the real writeSnapshot() path
 * end to end, including its own validation/rejection behavior against the real MemoryStorage.
 */
function makeRealPersistHarness(opts) {
    opts = opts || {};
    const hist = makeHistory(opts.hash || '#/folders');
    const ws = createPrksWorkspaceTabs({
        parseRoute: nav.prksParseRoute,
        routeLoadingTitle: nav.prksRouteLoadingTitle,
        routeTabIcon: nav.prksRouteTabIcon,
        homeHash: '#/folders',
        historyAdapter: hist,
        supportsTile: nav.prksRouteSupportsTile,
        loadSnapshot: opts.loadSnapshot,
        canLeave: opts.canLeave || function () { return true; },
        renderRoute: function () {},
        onChange: function () {},
        announce: function () {},
        publishMainShell: function () {},
    });
    ws.bootstrap(opts.hash || '#/folders');
    return { ws: ws, hist: hist };
}

function validSnapshot() {
    return {
        version: 1,
        tabs: [
            { id: 'tab-1', route: '#/works/WA', title: 'The Culture Industry', icon: 'book' },
            { id: 'tab-2', route: '#/people/PA', title: 'Adorno', icon: 'user' },
            { id: 'tab-3', route: '#/positions/PO', title: 'Position', icon: 'landmark' },
            { id: 'tab-4', route: '#/works/WB', title: 'Work B', icon: 'book' },
        ],
        mainTabId: 'tab-1',
        secondaryTree: {
            type: 'split',
            axis: 'top-bottom',
            ratio: 0.62,
            first: { type: 'leaf', tabId: 'tab-2' },
            second: {
                type: 'split',
                axis: 'left-right',
                ratio: 0.55,
                first: { type: 'leaf', tabId: 'tab-3' },
                second: { type: 'leaf', tabId: 'tab-4' },
            },
        },
        mode: 'tiled',
        mainSplitRatio: 0.7,
    };
}

async function run() {
    const snap = validSnapshot();
    const serialized = persist.prksSerializeWorkspaceSnapshot(snap);
    const parsed = persist.prksValidateWorkspaceSnapshot(JSON.parse(JSON.stringify(serialized)));
    assert('round-trip validate', !!parsed);
    assertEq('round-trip tab count', parsed.tabs.length, 4);
    assertEq('round-trip tab order', parsed.tabs.map(function (t) { return t.id; }).join(','), 'tab-1,tab-2,tab-3,tab-4');
    assertEq('round-trip main', parsed.mainTabId, 'tab-1');
    assertEq('round-trip mode', parsed.mode, 'tiled');
    assertEq('round-trip root ratio', parsed.mainSplitRatio, 0.7);
    assertEq('round-trip tree axis', parsed.secondaryTree.axis, 'top-bottom');
    assertEq('round-trip nested axis', parsed.secondaryTree.second.axis, 'left-right');
    assertEq('round-trip nested ratio', parsed.secondaryTree.second.ratio, 0.55);
    assertEq('round-trip first leaf', parsed.secondaryTree.first.tabId, 'tab-2');
    assert('serialized tree has no split id', parsed.secondaryTree.id == null);
    assert('serialized nested has no split id', parsed.secondaryTree.second.id == null);

    const keys = collectKeys(serialized, Object.create(null));
    [
        'generation',
        'mounted',
        'controller',
        'runtime',
        'narrowFallback',
        'effectiveRatio',
        'history',
        'historyIndex',
        'titleRouteGen',
        'focusedTabId',
    ].forEach(function (k) {
        assert('runtime key absent: ' + k, !keys[k]);
    });

    const runtimeish = {
        version: 1,
        tabs: [
            {
                id: 'tab-1',
                route: '#/folders',
                title: 'Folders',
                icon: 'folder',
                history: ['#/folders'],
                historyIndex: 0,
                titleRouteGen: 9,
            },
        ],
        mainTabId: 'tab-1',
        focusedTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
        narrowFallback: true,
    };
    const stripped = persist.prksSerializeWorkspaceSnapshot(runtimeish);
    const strippedKeys = collectKeys(stripped, Object.create(null));
    assert('serialize drops history', !strippedKeys.history && !strippedKeys.historyIndex);
    assert('serialize drops focused/narrow', !strippedKeys.focusedTabId && !strippedKeys.narrowFallback);
    assert('serialize drops titleRouteGen', !strippedKeys.titleRouteGen);

    const restoredTree = persist.prksRehydrateWorkspaceTree(snap.secondaryTree);
    assert('rehydrate ok', !!restoredTree && restoredTree.type === 'split');
    assert('rehydrate assigns split id', typeof restoredTree.id === 'string' && restoredTree.id.indexOf('split-') === 0);
    assert('rehydrate nested id', typeof restoredTree.second.id === 'string' && restoredTree.second.id !== restoredTree.id);
    assert('rehydrate keeps topology', JSON.stringify(stripTree(restoredTree)) === JSON.stringify(stripTree(snap.secondaryTree)));

    const h = makeHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(validSnapshot());
        },
    });
    const restored = h.ws.snapshot();
    assertEq('restore tab count', restored.tabs.length, 4);
    assertEq('restore order', restored.tabs.map(function (t) { return t.id; }).join(','), 'tab-1,tab-2,tab-3,tab-4');
    assertEq('restore main', restored.mainTabId, 'tab-1');
    assertEq('restore mode', restored.mode, 'tiled');
    assertEq('restore preferred ratio', restored.mainSplitRatio, 0.7);
    assertEq('restore tree axis', restored.secondaryTree.axis, 'top-bottom');
    assertEq('restore nested ratio', restored.secondaryTree.second.ratio, 0.55);
    assert('restore split ids exist', !!restored.secondaryTree.id && !!restored.secondaryTree.second.id);
    assertEq('restore history rebuilt', restored.tabs[0].history.join(','), '#/works/WA');
    assertEq('restore historyIndex', restored.tabs[0].historyIndex, 0);
    assertEq('restore mounted visible count', h.mountedCount(), 4);
    assert('restore main mounted', h.isMounted('tab-1'));
    assert('restore B mounted', h.isMounted('tab-2'));
    assert('restore C mounted', h.isMounted('tab-3'));
    assert('restore D mounted', h.isMounted('tab-4'));

    let focusPaints = 0;
    const focusOnly = makeHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(validSnapshot());
        },
        onPaint: function () { focusPaints += 1; },
    });
    const persistedBeforeFocus = focusOnly.persistCalls.length;
    focusPaints = 0;
    assert('focus a secondary leaf', focusOnly.ws.focusTab('tab-3'));
    const focusPersisted = focusOnly.persistCalls.slice(persistedBeforeFocus);
    assertEq('focus change schedules persistence', focusPersisted.length, 1);
    assertEq('persisted focus is the new leaf', focusPersisted.length && focusPersisted[0].focusedTabId, 'tab-3');
    assertEq('focus change stays projection-only', focusPaints, 0);

    const opened = await h.ws.openTab('#/folders', { activate: false });
    assertEq('next id after restore is unique', opened.id, 'tab-5');
    assert('existing tabs unchanged', h.ws.snapshot().tabs.some(function (t) { return t.id === 'tab-1'; }));
    assertEq('new tab parked', h.isMounted(opened.id), false);
    assertEq('visible mounts unchanged by parked new tab', h.mountedCount(), 4);

    const hiddenSnap = validSnapshot();
    hiddenSnap.mode = 'stacked';
    const hidden = makeHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(hiddenSnap);
        },
    });
    assertEq('hidden split keeps tree', hidden.ws.snapshot().secondaryTree.first.tabId, 'tab-2');
    assertEq('hidden split mode stacked', hidden.ws.snapshot().mode, 'stacked');
    assertEq('hidden split mounts only Main', hidden.mountedCount(), 1);
    assert('hidden secondaries not mounted', !hidden.isMounted('tab-2') && !hidden.isMounted('tab-3') && !hidden.isMounted('tab-4'));
    assertEq('hidden split secondary renders', hidden.renders.length, 0);

    const parkedSnap = {
        version: 1,
        tabs: [
            { id: 'tab-1', route: '#/works/WA' },
            { id: 'tab-2', route: '#/works/WB' },
            { id: 'tab-8', route: '#/people/PA' },
        ],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    const parked = makeHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(parkedSnap);
        },
    });
    assertEq('parked restore mounts Main only', parked.mountedCount(), 1);
    assert('parked tabs stay unmounted', !parked.isMounted('tab-2') && !parked.isMounted('tab-8'));
    const afterParked = await parked.ws.openTab('#/folders', { activate: false });
    assertEq('id generator skips to tab-9', afterParked.id, 'tab-9');

    const gapSnap = {
        version: 1,
        tabs: [
            { id: 'tab-1', route: '#/works/WA' },
            { id: 'tab-2', route: '#/people/PA' },
            { id: 'tab-4', route: '#/works/WB' },
        ],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    const gap = makeHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(gapSnap);
        },
    });
    const restoredGapIds = gap.ws.snapshot().tabs.map(function (t) { return t.id; });
    const gapNext = await gap.ws.openTab('#/folders', { activate: false });
    assertEq('gap restore next id is tab-5', gapNext.id, 'tab-5');
    assert('gap restore next not a restored id', restoredGapIds.indexOf(gapNext.id) === -1);
    const gapNext2 = await gap.ws.openTab('#/positions/PO', { activate: false });
    assertEq('gap restore second next is tab-6', gapNext2.id, 'tab-6');
    const gapIds = gap.ws.snapshot().tabs.map(function (t) { return t.id; });
    assertEq('gap restore ids unique', new Set(gapIds).size, gapIds.length);
    assert('gap restore kept tab-1,2,4', restoredGapIds.join(',') === 'tab-1,tab-2,tab-4');

    const deepLink = makeHarness({
        hash: '#/people/PA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(validSnapshot());
        },
    });
    assertEq('direct link promotes matching tab to Main', deepLink.ws.snapshot().mainTabId, 'tab-2');
    assertEq('direct link Main route', deepLink.ws.snapshot().tabs.filter(function (t) { return t.id === 'tab-2'; })[0].route, '#/people/PA');
    assert('direct link keeps tree', !!deepLink.ws.snapshot().secondaryTree);
    assert('direct link did not drop Work A', deepLink.ws.snapshot().tabs.some(function (t) { return t.route === '#/works/WA'; }));
    assertEq('direct link stays tiled', deepLink.ws.snapshot().mode, 'tiled');
    assertEq('direct link mounts visible secondaries', deepLink.mountedCount(), 4);

    const hiddenDeepSnap = validSnapshot();
    hiddenDeepSnap.mode = 'stacked';
    const hiddenDeep = makeHarness({
        hash: '#/people/PA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(hiddenDeepSnap);
        },
    });
    assertEq('hidden deep-link Main is B', hiddenDeep.ws.snapshot().mainTabId, 'tab-2');
    assertEq('hidden deep-link stays stacked', hiddenDeep.ws.snapshot().mode, 'stacked');
    assertEq('hidden deep-link mounts only Main', hiddenDeep.mountedCount(), 1);
    assert('hidden deep-link secondaries unmounted', !hiddenDeep.isMounted('tab-1') && !hiddenDeep.isMounted('tab-3') && !hiddenDeep.isMounted('tab-4'));
    assertEq('hidden deep-link no secondary render', hiddenDeep.renders.length, 0);
    assertEq('hidden deep-link tree first is old Main', hiddenDeep.ws.snapshot().secondaryTree.first.tabId, 'tab-1');
    assertEq('hidden deep-link nested C', hiddenDeep.ws.snapshot().secondaryTree.second.first.tabId, 'tab-3');
    assertEq('hidden deep-link nested D', hiddenDeep.ws.snapshot().secondaryTree.second.second.tabId, 'tab-4');
    await hiddenDeep.ws.setMode('tiled');
    assertEq('show split after hidden deep-link', hiddenDeep.ws.snapshot().mode, 'tiled');
    assert('show split remounts A', hiddenDeep.isMounted('tab-1'));
    assert('show split remounts C', hiddenDeep.isMounted('tab-3'));
    assert('show split remounts D', hiddenDeep.isMounted('tab-4'));
    assertEq('show split keeps swapped topology', hiddenDeep.ws.snapshot().secondaryTree.first.tabId, 'tab-1');
    assertEq('show split nested C preserved', hiddenDeep.ws.snapshot().secondaryTree.second.first.tabId, 'tab-3');
    assertEq('show split nested D preserved', hiddenDeep.ws.snapshot().secondaryTree.second.second.tabId, 'tab-4');

    const foldersHiddenSnap = {
        version: 1,
        tabs: [
            { id: 'tab-1', route: '#/folders', title: 'Folders', icon: 'folder' },
            { id: 'tab-2', route: '#/works/WA', title: 'Work A', icon: 'book' },
            { id: 'tab-3', route: '#/people/PA', title: 'Adorno', icon: 'user' },
        ],
        mainTabId: 'tab-1',
        secondaryTree: {
            type: 'split',
            axis: 'left-right',
            ratio: 0.5,
            first: { type: 'leaf', tabId: 'tab-2' },
            second: { type: 'leaf', tabId: 'tab-3' },
        },
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    assert('folders hidden snap validates', !!persist.prksValidateWorkspaceSnapshot(foldersHiddenSnap));
    const foldersDeep = makeHarness({
        hash: '#/people/PA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(foldersHiddenSnap);
        },
    });
    const foldersDeepSnap = foldersDeep.ws.snapshot();
    assertEq('folders hidden deep-link Main is Person', foldersDeepSnap.mainTabId, 'tab-3');
    assertEq('folders hidden deep-link stays stacked', foldersDeepSnap.mode, 'stacked');
    assertEq('folders hidden deep-link mounts only Main', foldersDeep.mountedCount(), 1);
    assert('folders hidden deep-link Folders remains', foldersDeepSnap.tabs.some(function (t) { return t.id === 'tab-1' && t.route === '#/folders'; }));
    assert('folders hidden deep-link Folders not in tree', tree.collectLeafTabIds(foldersDeepSnap.secondaryTree).indexOf('tab-1') === -1);
    assertEq('folders hidden deep-link remaining leaf', foldersDeepSnap.secondaryTree && foldersDeepSnap.secondaryTree.tabId, 'tab-2');
    assert('folders hidden deep-link Person not in tree', tree.collectLeafTabIds(foldersDeepSnap.secondaryTree).indexOf('tab-3') === -1);
    assert('folders hidden deep-link Work parked', !foldersDeep.isMounted('tab-2'));
    assertEq('folders hidden deep-link no secondary render', foldersDeep.renders.length, 0);
    const foldersDeepStored = persist.prksSerializeWorkspaceSnapshot(foldersDeepSnap);
    assert('folders hidden deep-link persistable', !!persist.prksValidateWorkspaceSnapshot(foldersDeepStored));
    await foldersDeep.ws.setMode('tiled');
    assertEq('folders hidden deep-link show split', foldersDeep.ws.snapshot().mode, 'tiled');
    assertEq('folders hidden deep-link show split leaf', foldersDeep.ws.snapshot().secondaryTree.tabId, 'tab-2');
    assert('folders hidden deep-link show split mounts Work', foldersDeep.isMounted('tab-2'));
    assert('folders hidden deep-link show split Folders unmounted', !foldersDeep.isMounted('tab-1'));

    const staleMain = validSnapshot();
    staleMain.tabs[0].route = '#/works/WA';
    const noMatch = makeHarness({
        hash: '#/people/PX',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(staleMain);
        },
    });
    assertEq('unmatched deep link becomes Main route', noMatch.ws.snapshot().tabs.filter(function (t) { return t.id === noMatch.ws.snapshot().mainTabId; })[0].route, '#/people/PX');
    assertEq('unmatched deep link keeps Main id', noMatch.ws.snapshot().mainTabId, 'tab-1');
    assertEq('unmatched deep link keeps other tabs', noMatch.ws.snapshot().tabs.length, 4);
    assertEq('unmatched deep link hash', noMatch.hist.getHash(), '#/people/PX');

    function rejectCase(name, mutate) {
        const bad = validSnapshot();
        mutate(bad);
        const got = persist.prksValidateWorkspaceSnapshot(bad);
        assert('reject ' + name, got == null);
    }

    rejectCase('wrong version', function (s) { s.version = 2; });
    rejectCase('missing Main', function (s) { s.mainTabId = 'tab-99'; });
    rejectCase('duplicate tab ids', function (s) { s.tabs[1].id = 'tab-1'; });
    rejectCase('duplicate tree leaves', function (s) { s.secondaryTree.second.second.tabId = 'tab-2'; });
    rejectCase('Main inside tree', function (s) { s.secondaryTree.first.tabId = 'tab-1'; });
    rejectCase('nonexistent tree tab', function (s) { s.secondaryTree.first.tabId = 'tab-99'; });
    rejectCase('invalid ratio', function (s) { s.secondaryTree.ratio = 1.5; });
    rejectCase('invalid axis', function (s) { s.secondaryTree.axis = 'vertical'; });
    rejectCase('capacity exceeded', function (s) {
        s.tabs.push({ id: 'tab-5', route: '#/works/WC' });
        s.secondaryTree = {
            type: 'split',
            axis: 'left-right',
            ratio: 0.5,
            first: { type: 'leaf', tabId: 'tab-2' },
            second: {
                type: 'split',
                axis: 'left-right',
                ratio: 0.5,
                first: { type: 'leaf', tabId: 'tab-3' },
                second: {
                    type: 'split',
                    axis: 'left-right',
                    ratio: 0.5,
                    first: { type: 'leaf', tabId: 'tab-4' },
                    second: { type: 'leaf', tabId: 'tab-5' },
                },
            },
        };
    });
    rejectCase('missing tabs', function (s) { delete s.tabs; });
    rejectCase('history field', function (s) { s.tabs[0].history = ['#/works/WA']; });
    rejectCase('unknown route', function (s) { s.tabs[0].route = '#/not-a-route'; });
    rejectCase('tiled without tree', function (s) { s.secondaryTree = null; });
    rejectCase('unsafe tab-N suffix', function (s) {
        s.tabs[0].id = 'tab-9007199254740992';
        s.mainTabId = 'tab-9007199254740992';
    });
    rejectCase('zero tab-N suffix', function (s) {
        s.tabs[0].id = 'tab-0';
        s.mainTabId = 'tab-0';
    });
    rejectCase('leading-zero tab-N', function (s) {
        s.tabs[0].id = 'tab-01';
        s.mainTabId = 'tab-01';
    });

    const customIdSnap = validSnapshot();
    customIdSnap.tabs[0].id = 'home_tab';
    customIdSnap.mainTabId = 'home_tab';
    assert('non-generated tab id still valid', !!persist.prksValidateWorkspaceSnapshot(customIdSnap));
    const maxSafeSnap = validSnapshot();
    maxSafeSnap.tabs[3].id = 'tab-' + String(Number.MAX_SAFE_INTEGER);
    maxSafeSnap.secondaryTree.second.second.tabId = maxSafeSnap.tabs[3].id;
    assert('max safe tab-N still valid', !!persist.prksValidateWorkspaceSnapshot(maxSafeSnap));

    assert('invalid JSON validate', persist.prksValidateWorkspaceSnapshot(null) == null);
    assert('string validate', persist.prksValidateWorkspaceSnapshot('{x}') == null);

    persist.prksClearWorkspaceSnapshot();
    store.store[KEY] = '{not-json';
    const loadedCorrupt = persist.prksLoadWorkspaceSnapshot();
    assert('corrupt JSON load null', loadedCorrupt == null);
    assert('corrupt JSON cleared', store.getItem(KEY) == null);

    persist.prksClearWorkspaceSnapshot();
    store.store[KEY] = JSON.stringify({ version: 99, tabs: [{ id: 'tab-1', route: '#/folders' }], mainTabId: 'tab-1' });
    assert('wrong version load null', persist.prksLoadWorkspaceSnapshot() == null);
    assert('wrong version cleared', store.getItem(KEY) == null);

    const fallback = makeHarness({
        hash: '#/folders',
        loadSnapshot: function () {
            return persist.prksLoadWorkspaceSnapshot();
        },
    });
    assertEq('corrupt fallback one Main', fallback.ws.snapshot().tabs.length, 1);
    assertEq('corrupt fallback Main route', fallback.ws.snapshot().tabs[0].route, '#/folders');
    assertEq('corrupt fallback no tree', fallback.ws.snapshot().secondaryTree, null);

    persist.prksClearWorkspaceSnapshot();
    const unsafeStored = {
        version: 1,
        tabs: [{ id: 'tab-9007199254740992', route: '#/folders' }],
        mainTabId: 'tab-9007199254740992',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    store.store[KEY] = JSON.stringify(unsafeStored);
    assert('unsafe tab-N load null', persist.prksLoadWorkspaceSnapshot() == null);
    assert('unsafe tab-N cleared', store.getItem(KEY) == null);
    const unsafeBoot = makeHarness({
        hash: '#/folders',
        loadSnapshot: function () {
            return persist.prksLoadWorkspaceSnapshot();
        },
    });
    assertEq('unsafe tab-N fallback one Main', unsafeBoot.ws.snapshot().tabs.length, 1);
    assertEq('unsafe tab-N fallback route', unsafeBoot.ws.snapshot().tabs[0].route, '#/folders');
    assert('unsafe tab-N fallback new id', unsafeBoot.ws.snapshot().tabs[0].id !== 'tab-9007199254740992');

    persist.prksClearWorkspaceSnapshot();
    store.writes = 0;
    withFakeTimers(function (clock) {
        const a = validSnapshot();
        a.mainSplitRatio = 0.41;
        const b = validSnapshot();
        b.mainSplitRatio = 0.52;
        const c = validSnapshot();
        c.mainSplitRatio = 0.63;
        persist.prksScheduleWorkspacePersistence(a);
        assertEq('trailing debounce no write after first', store.writes, 0);
        assertEq('trailing debounce one timer after first', clock.timers.length, 1);
        persist.prksScheduleWorkspacePersistence(b);
        assertEq('trailing debounce no write after second', store.writes, 0);
        assertEq('trailing debounce timer restarted', clock.timers.length, 1);
        persist.prksScheduleWorkspacePersistence(c);
        assertEq('trailing debounce no intermediate writes', store.writes, 0);
        assertEq('trailing debounce one timer after burst', clock.timers.length, 1);
        clock.fire();
        assertEq('trailing debounce one final write', store.writes, 1);
        assertEq('trailing debounce wrote latest', JSON.parse(store.getItem(KEY)).mainSplitRatio, 0.63);
        assertEq('trailing debounce timer cleared after fire', clock.timers.length, 0);
    });

    persist.prksClearWorkspaceSnapshot();
    store.writes = 0;
    withFakeTimers(function (clock) {
        const a = validSnapshot();
        a.mainSplitRatio = 0.41;
        const b = validSnapshot();
        b.mainSplitRatio = 0.77;
        persist.prksScheduleWorkspacePersistence(a);
        persist.prksScheduleWorkspacePersistence(b);
        persist.prksFlushWorkspacePersistence();
        assertEq('flush writes immediately', store.writes, 1);
        assertEq('flush wrote latest', JSON.parse(store.getItem(KEY)).mainSplitRatio, 0.77);
        assertEq('flush cleared timer', clock.timers.length, 0);
        clock.fire();
        assertEq('flush does not double-write', store.writes, 1);
    });

    persist.prksClearWorkspaceSnapshot();
    store.writes = 0;
    persist.prksScheduleWorkspacePersistence(validSnapshot());
    persist.prksScheduleWorkspacePersistence(validSnapshot());
    persist.prksFlushWorkspacePersistence();
    assertEq('debounce coalesces writes', store.writes, 1);
    const stored = JSON.parse(store.getItem(KEY));
    assert('stored has no split ids', stored.secondaryTree.id == null && stored.secondaryTree.second.id == null);
    assertEq('stored preferred ratio', stored.mainSplitRatio, 0.7);

    persist.prksClearWorkspaceSnapshot();
    store.throwOnSet = true;
    store.writes = 0;
    persist.prksScheduleWorkspacePersistence(validSnapshot());
    persist.prksFlushWorkspacePersistence();
    store.throwOnSet = false;
    const quotaHarness = makeHarness({ hash: '#/folders', loadSnapshot: function () { return null; } });
    assertEq('quota failure still bootstraps', quotaHarness.ws.snapshot().tabs.length, 1);
    persist.prksClearWorkspaceSnapshot();

    const tileSyncs = [];
    const prevNarrowFn = global.prksWorkspaceCanvasIsNarrow;
    global.prksWorkspaceCanvasIsNarrow = function () { return true; };
    try {
        const narrowStart = makeHarness({
            hash: '#/works/WA',
            loadSnapshot: function () {
                return persist.prksValidateWorkspaceSnapshot(validSnapshot());
            },
            onPaint: function (ws) {
                tileSyncs.push(ws.visualTiled() ? 'tiled' : 'stacked');
            },
        });
        const bootstrapSyncs = tileSyncs.slice();
        assertEq('narrow restore logical tiled', narrowStart.ws.snapshot().mode, 'tiled');
        assertEq('narrow restore mounts Main only', narrowStart.mountedCount(), 1);
        assert('narrow restore keeps tree', !!narrowStart.ws.snapshot().secondaryTree);
        assertEq('narrow restore preferred ratio', narrowStart.ws.snapshot().mainSplitRatio, 0.7);
        assertEq('narrow restore nested ratio', narrowStart.ws.snapshot().secondaryTree.second.ratio, 0.55);
        assert('narrow restore first paints exist', bootstrapSyncs.length > 0);
        assert('narrow restore no tiled paint', bootstrapSyncs.every(function (m) { return m !== 'tiled'; }));
        assert('narrow restore no secondary mount', !narrowStart.isMounted('tab-2') && !narrowStart.isMounted('tab-3') && !narrowStart.isMounted('tab-4'));
        const widenOk = await narrowStart.ws.setNarrowFallback(false);
        assert('narrow restore widen ok', widenOk === true);
        assertEq('narrow restore widen mounts all', narrowStart.mountedCount(), 4);
        assertEq('narrow restore widen tree first', narrowStart.ws.snapshot().secondaryTree.first.tabId, 'tab-2');
        assertEq('narrow restore widen nested C', narrowStart.ws.snapshot().secondaryTree.second.first.tabId, 'tab-3');
        assertEq('narrow restore widen nested D', narrowStart.ws.snapshot().secondaryTree.second.second.tabId, 'tab-4');
        assertEq('narrow restore widen ratio', narrowStart.ws.snapshot().mainSplitRatio, 0.7);
        assertEq('narrow restore widen nested ratio', narrowStart.ws.snapshot().secondaryTree.second.ratio, 0.55);
    } finally {
        if (prevNarrowFn) global.prksWorkspaceCanvasIsNarrow = prevNarrowFn;
        else delete global.prksWorkspaceCanvasIsNarrow;
    }

    /* ---- Real writer: live unknown-route persistence must never freeze on a stale snapshot ----
     * Exercises the actual workspace-persistence.js writer end to end (no persistNotify spy):
     * bootstrap/navigate schedule through the real global scheduler, and
     * prksFlushWorkspacePersistence() drives the real writeSnapshot(). */
    persist.prksClearWorkspaceSnapshot();
    store.writes = 0;
    {
        const real = makeRealPersistHarness({ hash: '#/works/WA' });

        /* A: save a good/known-route workspace, verify it lands in storage. */
        await real.ws.navigate('#/people/PA');
        persist.prksFlushWorkspacePersistence();
        assert('real writer: A good snapshot stored', store.getItem(KEY) != null);
        const storedGood = JSON.parse(store.getItem(KEY));
        assertEq(
            'real writer: A good snapshot route',
            storedGood.tabs.find(function (t) { return t.id === storedGood.mainTabId; }).route,
            '#/people/PA'
        );

        /* B: the live Main legitimately reaches an unknown route (the router's "Section In
         * Development" fallback), then mutates + flushes. The previous good snapshot must
         * NOT be left behind looking like it still describes the current workspace. */
        await real.ws.navigate('#/this-route-does-not-exist');
        assertEq(
            'real writer: B in-memory route really is unknown',
            real.ws.snapshot().tabs.find(function (t) { return t.id === real.ws.snapshot().mainTabId; }).route,
            '#/this-route-does-not-exist'
        );
        persist.prksFlushWorkspacePersistence();
        assertEq('real writer: B live unknown route invalidates the stale snapshot', store.getItem(KEY), null);

        /* C: returning to a known/persistable route and flushing again must succeed -- B must
         * not have globally disabled persistence. */
        await real.ws.navigate('#/works/WC');
        persist.prksFlushWorkspacePersistence();
        const storedAgain = store.getItem(KEY);
        assert('real writer: C persists again after returning to a known route', storedAgain != null);
        const parsedAgain = JSON.parse(storedAgain);
        assertEq(
            'real writer: C fresh snapshot route',
            parsedAgain.tabs.find(function (t) { return t.id === parsedAgain.mainTabId; }).route,
            '#/works/WC'
        );
    }
    persist.prksClearWorkspaceSnapshot();

    /* D: read-time rejection of an unknown/corrupt persisted route stays intact -- a stored
     * snapshot whose Main route is unknown must be rejected and discarded on load, exactly
     * like the corrupt-JSON / wrong-version cases above. */
    store.writes = 0;
    store.store[KEY] = JSON.stringify({
        version: 1,
        tabs: [{ id: 'tab-1', route: '#/this-route-does-not-exist' }],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    });
    assert('read-time unknown route load null', persist.prksLoadWorkspaceSnapshot() == null);
    assert('read-time unknown route cleared', store.getItem(KEY) == null);

    /* The focused pane is part of the stored layout. */
    const focusedSnap = Object.assign(validSnapshot(), { focusedTabId: 'tab-3' });
    const focusHarness = makeHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(focusedSnap);
        },
    });
    assertEq('restore keeps focused leaf', focusHarness.ws.snapshot().focusedTabId, 'tab-3');
    const focusStored = persist.prksSerializeWorkspaceSnapshot(focusHarness.ws.snapshot());
    assertEq('serialize keeps focused leaf', focusStored.focusedTabId, 'tab-3');

    /* Applying a stored layout replaces every tab after the mounted ones may leave. */
    let leaveAsked = [];
    let allowLeave = false;
    const applyHarness = makeRealPersistHarness({
        hash: '#/works/WA',
        loadSnapshot: function () {
            return persist.prksValidateWorkspaceSnapshot(validSnapshot());
        },
        canLeave: function (tabId) {
            leaveAsked.push(tabId);
            return allowLeave;
        },
    });
    const beforeApply = JSON.stringify(applyHarness.ws.snapshot());
    const incoming = persist.prksValidateWorkspaceSnapshot({
        version: 1,
        tabs: [
            { id: 'tab-1', route: '#/recent', title: 'Recent' },
            { id: 'tab-2', route: '#/works/WZ', title: 'Work Z' },
        ],
        mainTabId: 'tab-1',
        focusedTabId: 'tab-2',
        secondaryTree: { type: 'leaf', tabId: 'tab-2' },
        mode: 'tiled',
        mainSplitRatio: 0.4,
    });
    const refused = await applyHarness.ws.applyLayout(incoming);
    assertEq('apply refused by leave', refused, false);
    assert('apply asks the mounted tabs', leaveAsked.length > 0);
    assertEq('refused apply changes nothing', JSON.stringify(applyHarness.ws.snapshot()), beforeApply);
    allowLeave = true;
    leaveAsked = [];
    const applied = await applyHarness.ws.applyLayout(incoming);
    assertEq('apply approved', applied, true);
    const afterApply = applyHarness.ws.snapshot();
    assertEq(
        'apply replaces tabs',
        afterApply.tabs.map(function (t) { return t.route; }).join(','),
        '#/recent,#/works/WZ'
    );
    const mainAfter = afterApply.tabs.filter(function (t) { return t.id === afterApply.mainTabId; })[0];
    assertEq('apply sets main', mainAfter && mainAfter.route, '#/recent');
    assert(
        'apply mints fresh tab ids',
        afterApply.tabs.every(function (t) { return ['tab-1', 'tab-2', 'tab-3', 'tab-4'].indexOf(t.id) === -1; })
    );
    assertEq('apply restores mode', afterApply.mode, 'tiled');
    assertEq('apply restores ratio', afterApply.mainSplitRatio, 0.4);
    assertEq('apply restores focus', afterApply.focusedTabId, afterApply.secondaryTree.tabId);
    assertEq('apply moves the URL to Main', applyHarness.hist.getHash(), '#/recent');
    assertEq('apply refuses nothing', await applyHarness.ws.applyLayout(null), false);

    /* A request withdrawn while its tabs are still deciding to leave commits nothing. */
    let releaseLeave = null;
    const withdrawnHarness = makeRealPersistHarness({
        hash: '#/folders',
        canLeave: function () {
            return new Promise(function (resolve) { releaseLeave = resolve; });
        },
    });
    const beforeWithdrawn = JSON.stringify(withdrawnHarness.ws.snapshot());
    let wanted = true;
    const withdrawn = withdrawnHarness.ws.applyLayout(incoming, function () { return wanted; });
    for (let i = 0; i < 20 && !releaseLeave; i++) await Promise.resolve();
    assert('withdrawn apply waits on leave', typeof releaseLeave === 'function');
    wanted = false;
    releaseLeave(true);
    assertEq('withdrawn apply reports false', await withdrawn, false);
    assertEq('withdrawn apply keeps the layout', JSON.stringify(withdrawnHarness.ws.snapshot()), beforeWithdrawn);
    assertEq('withdrawn apply keeps the URL', withdrawnHarness.hist.getHash(), '#/folders');

    /* A layout whose Main names the same Work still destroys the mounted PDF context. */
    const pdfRt = require(path.join(rootDir, 'frontend/js/pdf-work-runtime.js'));
    const realPending = global.prksHasPendingWorkAnnotationSync;
    const realConfirm = global.confirm;
    let syncConfirms = 0;
    global.prksHasPendingWorkAnnotationSync = function () { return true; };
    global.confirm = function () { syncConfirms += 1; return false; };
    const sameWorkHarness = makeRealPersistHarness({
        hash: '#/works/WA',
        canLeave: function (tabId, nextHash) {
            const tab = sameWorkHarness.ws.snapshot().tabs.filter(function (t) { return t.id === tabId; })[0];
            return pdfRt.prksAssessPendingPdfSyncLeave({ lastResolvedRoute: nav.prksParseRoute(tab.route) }, nextHash);
        },
    });
    const sameWork = persist.prksValidateWorkspaceSnapshot({
        version: 1,
        tabs: [{ id: 'tab-1', route: '#/works/WA', title: 'The Culture Industry' }],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.5,
    });
    assert('same-Work layout validates', !!sameWork);
    const sameWorkApplied = await sameWorkHarness.ws.applyLayout(sameWork);
    global.prksHasPendingWorkAnnotationSync = realPending;
    global.confirm = realConfirm;
    assertEq('same-Work apply asks about pending PDF sync', syncConfirms, 1);
    assertEq('declined PDF sync keeps the workspace', sameWorkApplied, false);

    /* A record created offline is not on the server yet; its 404 is not a deletion. */
    const apiSource = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');
    const probeBegin = apiSource.indexOf('const PRKS_WORKSPACE_RECORD_ROUTES');
    const probeEnd = apiSource.indexOf('\n}', apiSource.indexOf('async function prksWorkspaceMissingRoutes(')) + 2;
    let durableOps = [];
    const probed = [];
    const probeContext = {
        prksParseRoute: nav.prksParseRoute,
        prksReadDurableOperations: async function () { return durableOps; },
        prksResolveWorkLifecycle: async function (id) {
            return id === 'W-NEW' ? 'create' : id === 'W-GONE' ? 'delete' : null;
        },
        prksRequest: async function (url) {
            probed.push(url);
            return { status: 404 };
        },
    };
    vm.runInNewContext(apiSource.slice(probeBegin, probeEnd), probeContext);
    const probeMissing = function (routes) {
        return vm.runInNewContext('prksWorkspaceMissingRoutes(routes)', Object.assign(probeContext, { routes: routes }));
    };
    durableOps = [
        { operation: 'CREATE_PERSON', entity_id: 'P-NEW', status: 'pending' },
        { operation: 'CREATE_FOLDER', entity_id: 'F-NEW', status: 'conflict' },
        { operation: 'CREATE_CONCEPT', entity_id: 'C-OLD', status: 'acknowledged' },
    ];
    assertEq(
        'unsynced creates are not reported missing',
        (await probeMissing(['#/works/W-NEW', '#/works/W-GONE', '#/people/P-NEW', '#/folders/F-NEW', '#/concepts/C-OLD'])).join(','),
        '#/works/W-GONE,#/concepts/C-OLD'
    );
    assert('unsynced creates are not probed', probed.every(function (url) { return !/W-NEW|P-NEW|F-NEW/.test(url); }));
    durableOps = null;
    assertEq('unreadable queue reports nothing missing', (await probeMissing(['#/people/P-X'])).length, 0);

    /* Named workspaces share the stored layout model with the autosave. */
    persist.prksClearWorkspaceSnapshot();
    store.store = Object.create(null);
    const PREFIX = persist.PRKS_NAMED_WORKSPACE_KEY_PREFIX;
    const liveA = {
        tabs: [
            { id: 'tab-1', route: '#/folders', title: 'Folders', icon: 'folder' },
            { id: 'tab-2', route: '#/works/W-1', title: 'Paper' },
        ],
        mainTabId: 'tab-1',
        focusedTabId: 'tab-2',
        secondaryTree: { type: 'leaf', tabId: 'tab-2' },
        mode: 'tiled',
        mainSplitRatio: 0.5,
    };
    const liveB = {
        tabs: [{ id: 'tab-1', route: '#/recent', title: 'Recent' }],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    let namedNotices = 0;
    const stopNamed = persist.prksSubscribeNamedWorkspaces(function () {
        namedNotices += 1;
    });
    const savedA = persist.prksSaveNamedWorkspace('  Thesis ', liveA);
    assert('named save ok', savedA.ok && savedA.workspace.name === 'Thesis', JSON.stringify(savedA));
    assertEq('named save notifies for the record and the active link', namedNotices, 2);
    assertEq('named save becomes active', persist.prksActiveNamedWorkspaceId(), savedA.workspace.id);
    const recordA = persist.prksReadNamedWorkspace(savedA.workspace.id);
    assertEq('named save keeps focus', recordA && recordA.workspace.focusedTabId, 'tab-2');
    assertEq('named save keeps mode', recordA && recordA.workspace.mode, 'tiled');
    assertEq('named save leaves autosave alone', store.getItem(KEY), null);
    assertEq('named duplicate name refused', persist.prksSaveNamedWorkspace('thesis', liveB).error, 'name_taken');
    assertEq('named blank name refused', persist.prksSaveNamedWorkspace('   ', liveB).error, 'name_required');
    assertEq('named unpersistable refused', persist.prksSaveNamedWorkspace('X', { tabs: [] }).error, 'not_persistable');
    const savedB = persist.prksSaveNamedWorkspace('Archive', liveB);
    assert('second named save ok', savedB.ok);
    assertEq(
        'named list sorted by name',
        persist.prksListNamedWorkspaces().map(function (w) { return w.name; }).join(','),
        'Archive,Thesis'
    );
    assertEq('named list counts tabs', persist.prksListNamedWorkspaces()[1].tabCount, 2);

    const renamed = persist.prksRenameNamedWorkspace(savedB.workspace.id, 'Chapter 3');
    assert('named rename ok', renamed.ok && renamed.workspace.name === 'Chapter 3');
    assertEq('named rename onto taken name refused', persist.prksRenameNamedWorkspace(savedB.workspace.id, 'THESIS').error, 'name_taken');
    const dup = persist.prksDuplicateNamedWorkspace(savedA.workspace.id, 'Thesis copy');
    assert('named duplicate ok', dup.ok && dup.workspace.id !== savedA.workspace.id);
    assertEq(
        'named duplicate copies layout',
        JSON.stringify(persist.prksReadNamedWorkspace(dup.workspace.id).workspace),
        JSON.stringify(recordA.workspace)
    );
    const updated = persist.prksSaveNamedWorkspace('', liveB, { id: savedA.workspace.id });
    assert('named update ok', updated.ok && updated.workspace.name === 'Thesis');
    assertEq('named update replaces layout', persist.prksReadNamedWorkspace(savedA.workspace.id).workspace.tabs[0].route, '#/recent');
    assertEq('named update of missing id', persist.prksSaveNamedWorkspace('', liveB, { id: 'ws-missing1' }).error, 'not_found');

    store.store[PREFIX + 'ws-broken1'] = '{not-json';
    store.store[PREFIX + 'ws-future1'] = JSON.stringify({ version: 9, id: 'ws-future1', name: 'Future' });
    const autosaveText = JSON.stringify(persist.prksSerializeWorkspaceSnapshot(liveA));
    const farFuture = JSON.parse(store.getItem(PREFIX + savedA.workspace.id));
    farFuture.id = 'ws-farfut1';
    farFuture.savedAt = Number.MAX_SAFE_INTEGER;
    const farFutureText = JSON.stringify(farFuture);
    store.store[PREFIX + 'ws-farfut1'] = farFutureText;
    const deepRecord = JSON.parse(farFutureText);
    deepRecord.id = 'ws-deep001';
    deepRecord.savedAt = 1;
    let deepTree = '{"type":"leaf","tabId":"tab-2"}';
    for (let i = 0; i < 20000; i++) deepTree = '{"type":"split","first":' + deepTree + '}';
    deepRecord.workspace.secondaryTree = '@TREE@';
    const deepText = JSON.stringify(deepRecord).replace('"@TREE@"', deepTree);
    store.store[PREFIX + 'ws-deep001'] = deepText;
    store.store[KEY] = autosaveText;
    assertEq('unreadable named values are not listed', persist.prksListNamedWorkspaces().length, 3);
    assert(
        'listed times are valid dates',
        persist.prksListNamedWorkspaces().every(function (w) { return !isNaN(new Date(w.savedAt).getTime()); })
    );
    assertEq('unreadable named value reads null', persist.prksReadNamedWorkspace('ws-future1'), null);
    assert('save works beside a deeply nested value', persist.prksSaveNamedWorkspace('Another', liveB).ok);
    assert(
        'list works beside a deeply nested value',
        persist.prksListNamedWorkspaces().some(function (w) { return w.name === 'Another'; })
    );
    assertEq('unreadable named value kept', store.getItem(PREFIX + 'ws-broken1'), '{not-json');
    assertEq('unknown-version named value kept', JSON.parse(store.getItem(PREFIX + 'ws-future1')).version, 9);
    assertEq('out-of-range named value kept', store.getItem(PREFIX + 'ws-farfut1'), farFutureText);
    assertEq('deeply nested named value kept', store.getItem(PREFIX + 'ws-deep001'), deepText);
    assertEq('named reads never touch the autosave', store.getItem(KEY), autosaveText);

    /* A split axis is one of two strings; nothing else reaches the list. */
    function axisRecordText(id, name, axis) {
        return JSON.stringify({
            version: 1,
            id: id,
            name: name,
            savedAt: 1,
            workspace: {
                version: 1,
                tabs: [
                    { id: 'tab-1', route: '#/folders', title: 'Folders' },
                    { id: 'tab-2', route: '#/works/W-1', title: 'Paper' },
                    { id: 'tab-3', route: '#/works/W-2', title: 'Book' },
                ],
                mainTabId: 'tab-1',
                secondaryTree: {
                    type: 'split',
                    axis: axis,
                    ratio: 0.5,
                    first: { type: 'leaf', tabId: 'tab-2' },
                    second: { type: 'leaf', tabId: 'tab-3' },
                },
                mode: 'tiled',
                mainSplitRatio: 0.5,
            },
        });
    }
    const axisTexts = {
        'ws-axisok1': axisRecordText('ws-axisok1', 'Axis ok', 'top-bottom'),
        'ws-axisbad1': axisRecordText('ws-axisbad1', 'Axis inherited', 'constructor'),
        'ws-axisbad2': axisRecordText('ws-axisbad2', 'Axis array', ['top-bottom']),
    };
    Object.keys(axisTexts).forEach(function (id) {
        store.store[PREFIX + id] = axisTexts[id];
    });
    const axisNames = persist.prksListNamedWorkspaces().map(function (w) { return w.name; });
    assert('a valid axis is listed', axisNames.indexOf('Axis ok') !== -1, axisNames.join(','));
    assert('an inherited-name axis is not listed', axisNames.indexOf('Axis inherited') === -1);
    assert('a non-string axis is not listed', axisNames.indexOf('Axis array') === -1);
    assertEq('inherited-name axis value kept', store.getItem(PREFIX + 'ws-axisbad1'), axisTexts['ws-axisbad1']);
    assertEq('non-string axis value kept', store.getItem(PREFIX + 'ws-axisbad2'), axisTexts['ws-axisbad2']);
    delete store.store[PREFIX + 'ws-axisok1'];

    /* A record stored under another id's key is refused by every operation. */
    const victimText = store.getItem(PREFIX + savedB.workspace.id);
    const strayRecord = JSON.parse(store.getItem(PREFIX + savedA.workspace.id));
    strayRecord.id = savedB.workspace.id;
    strayRecord.name = 'Stray';
    const strayText = JSON.stringify(strayRecord);
    store.store[PREFIX + 'ws-stray001'] = strayText;
    assertEq('mismatched record reads null', persist.prksReadNamedWorkspace('ws-stray001'), null);
    assertEq('mismatched record rename refused', persist.prksRenameNamedWorkspace('ws-stray001', 'Renamed').error, 'not_found');
    assertEq('mismatched record update refused',
        persist.prksSaveNamedWorkspace('', liveB, { id: 'ws-stray001' }).error, 'not_found');
    assertEq('mismatched record duplicate refused',
        persist.prksDuplicateNamedWorkspace('ws-stray001', 'Stray copy').error, 'not_found');
    assertEq('mismatched record delete refused', persist.prksDeleteNamedWorkspace('ws-stray001').error, 'not_found');
    assertEq('mismatched record kept', store.getItem(PREFIX + 'ws-stray001'), strayText);
    assertEq('record it names kept', store.getItem(PREFIX + savedB.workspace.id), victimText);
    delete store.store[PREFIX + 'ws-stray001'];

    const deleted = persist.prksDeleteNamedWorkspace(dup.workspace.id);
    assert('named delete ok', deleted.ok && persist.prksReadNamedWorkspace(dup.workspace.id) === null);
    assertEq('named delete missing', persist.prksDeleteNamedWorkspace(dup.workspace.id).error, 'not_found');

    /* The active workspace follows autosaved changes. */
    const ACTIVE = persist.PRKS_ACTIVE_WORKSPACE_KEY;
    assertEq('the last save is active', persist.prksActiveNamedWorkspaceId(),
        persist.prksListNamedWorkspaces().filter(function (w) { return w.name === 'Another'; })[0].id);
    persist.prksSetActiveNamedWorkspace(savedA.workspace.id);
    assertEq('active id is stored', JSON.parse(store.getItem(ACTIVE)).id, savedA.workspace.id);
    const listedActive = persist.prksListNamedWorkspaces().filter(function (w) { return w.active; });
    assertEq('one listed workspace is active', listedActive.map(function (w) { return w.id; }).join(','), savedA.workspace.id);
    persist.prksScheduleWorkspacePersistence(liveA);
    persist.prksFlushWorkspacePersistence();
    assertEq('autosave writes the active workspace',
        persist.prksReadNamedWorkspace(savedA.workspace.id).workspace.tabs[1].route, '#/works/W-1');
    assertEq('autosave leaves other workspaces alone',
        persist.prksReadNamedWorkspace(savedB.workspace.id).workspace.tabs[0].route, '#/recent');
    const beforeUnchanged = store.getItem(PREFIX + savedA.workspace.id);
    persist.prksScheduleWorkspacePersistence(liveB);
    persist.prksSetActiveNamedWorkspace(savedB.workspace.id);
    assertEq('pending changes go to the previous active workspace',
        persist.prksReadNamedWorkspace(savedA.workspace.id).workspace.tabs[0].route, '#/recent');
    assert('previous workspace changed once', store.getItem(PREFIX + savedA.workspace.id) !== beforeUnchanged);
    const savedBText = store.getItem(PREFIX + savedB.workspace.id);
    persist.prksScheduleWorkspacePersistence(liveB);
    persist.prksFlushWorkspacePersistence();
    assertEq('an unchanged layout is not rewritten', store.getItem(PREFIX + savedB.workspace.id), savedBText);
    persist.prksSetActiveNamedWorkspace(null);
    assertEq('unlinking removes the stored id', store.getItem(ACTIVE), null);
    persist.prksScheduleWorkspacePersistence(liveA);
    persist.prksFlushWorkspacePersistence();
    assertEq('no active workspace, no named write', store.getItem(PREFIX + savedB.workspace.id), savedBText);

    /* A damaged active value is never overwritten; a deleted one ends the link. */
    store.store[PREFIX + 'ws-hurt0001'] = '{damaged';
    persist.prksSetActiveNamedWorkspace('ws-hurt0001');
    persist.prksScheduleWorkspacePersistence(liveB);
    persist.prksFlushWorkspacePersistence();
    assertEq('damaged active value kept', store.getItem(PREFIX + 'ws-hurt0001'), '{damaged');
    assertEq('damaged active value stays linked', persist.prksActiveNamedWorkspaceId(), 'ws-hurt0001');
    delete store.store[PREFIX + 'ws-hurt0001'];
    persist.prksScheduleWorkspacePersistence(liveA);
    persist.prksFlushWorkspacePersistence();
    assertEq('a deleted active workspace is unlinked', persist.prksActiveNamedWorkspaceId(), null);
    persist.prksSetActiveNamedWorkspace(savedB.workspace.id);
    persist.prksDeleteNamedWorkspace(savedB.workspace.id);
    assertEq('deleting the active workspace unlinks it', persist.prksActiveNamedWorkspaceId(), null);

    /* Archive keeps the record and stops autosave into it. */
    persist.prksSetActiveNamedWorkspace(savedA.workspace.id);
    const archivedRes = persist.prksSetNamedWorkspaceArchived(savedA.workspace.id, true);
    assert('archive ok', archivedRes.ok && archivedRes.workspace.archived === true);
    assertEq('archiving the active workspace unlinks it', persist.prksActiveNamedWorkspaceId(), null);
    assertEq('archived record is stored with the flag',
        JSON.parse(store.getItem(PREFIX + savedA.workspace.id)).archived, true);
    assert('archived workspace still listed with its flag',
        persist.prksListNamedWorkspaces().some(function (w) { return w.id === savedA.workspace.id && w.archived; }));
    assertEq('archived name stays taken', persist.prksSaveNamedWorkspace('thesis', liveB).error, 'name_taken');
    const renamedArchived = persist.prksRenameNamedWorkspace(savedA.workspace.id, 'Old thesis');
    assert('rename keeps archived', renamedArchived.ok && renamedArchived.workspace.archived === true);
    const restoredRes = persist.prksSetNamedWorkspaceArchived(savedA.workspace.id, false);
    assert('restore ok', restoredRes.ok && restoredRes.workspace.archived === false);
    assert('restored record drops the flag', !('archived' in JSON.parse(store.getItem(PREFIX + savedA.workspace.id))));
    assertEq('archive of missing id', persist.prksSetNamedWorkspaceArchived('ws-missing1', true).error, 'not_found');

    /* The active link holds only beside the autosave it was written with. */
    const persistSource = fs.readFileSync(path.join(rootDir, 'frontend/js/workspace-persistence.js'), 'utf8');
    const modelForPages = require(path.join(rootDir, 'frontend/js/workspace-model.js'));
    function page() {
        const ctx = {
            localStorage: store,
            prksWorkspaceModel: modelForPages,
            setTimeout: setTimeout,
            clearTimeout: clearTimeout,
            console: { warn: function () {} },
            crypto: globalThis.crypto,
            prksParseRoute: globalThis.prksParseRoute,
            prksRouteSupportsTile: globalThis.prksRouteSupportsTile,
        };
        ctx.window = ctx;
        vm.runInNewContext(persistSource, ctx);
        return ctx;
    }
    function titled(base, title) {
        const copy = JSON.parse(JSON.stringify(base));
        copy.tabs[0].title = title;
        return copy;
    }
    const PENDING = persist.PRKS_PENDING_WORKSPACE_KEY_PREFIX;
    function pendingFor(id) {
        const text = store.getItem(PENDING + id);
        return text ? JSON.parse(text) : null;
    }
    function namedTitle(id) {
        return JSON.parse(store.getItem(PREFIX + id)).workspace.tabs[0].title;
    }
    function failingPage(rule) {
        const ctx = page();
        const st = Object.create(store);
        st.setItem = function (k, v) {
            if (rule.on && rule.on(k)) throw new Error('quota');
            return store.setItem(k, v);
        };
        ctx.localStorage = st;
        return ctx;
    }

    const liveC = {
        tabs: [{ id: 'tab-1', route: '#/people', title: 'People' }],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    store.store = Object.create(null);
    const pageA = page();
    const pageB = page();
    const wsA = pageA.prksSaveNamedWorkspace('Page A', liveA).workspace.id;
    pageB.prksScheduleWorkspacePersistence(liveB);
    pageB.prksFlushWorkspacePersistence();
    const wsB = pageB.prksSaveNamedWorkspace('Page B', liveB).workspace.id;
    const bText = store.getItem(PREFIX + wsB);
    pageA.prksScheduleWorkspacePersistence(liveC);
    pageA.prksFlushWorkspacePersistence();
    const pageFresh = page();
    pageFresh.prksLoadWorkspaceSnapshot();
    assertEq('fresh page links the page that wrote the autosave', pageFresh.prksActiveNamedWorkspaceId(), wsA);
    pageFresh.prksScheduleWorkspacePersistence(liveA);
    pageFresh.prksFlushWorkspacePersistence();
    assertEq('another page\'s workspace is never overwritten', store.getItem(PREFIX + wsB), bText);
    pageB.prksSetActiveNamedWorkspace(null);
    pageB.prksSetActiveNamedWorkspace(wsB);
    const afterRelink = page();
    afterRelink.prksLoadWorkspaceSnapshot();
    assertEq('relinking writes the link beside its own layout', afterRelink.prksActiveNamedWorkspaceId(), wsB);
    assertEq('relinking rewrites its own layout',
        JSON.parse(store.getItem(persist.PRKS_WORKSPACE_PERSISTENCE_KEY)).tabs[0].route, '#/recent');

    /* A switch publishes its link beside the layout it commits, never the outgoing one. */
    const pageSwitch = page();
    pageSwitch.prksLoadWorkspaceSnapshot();
    let switchLive = liveB;
    pageSwitch.prksWorkspaceSnapshot = function () { return switchLive; };
    pageSwitch.prksSetActiveNamedWorkspace(wsB);
    pageSwitch.prksScheduleWorkspacePersistence(liveB);
    pageSwitch.prksFlushWorkspacePersistence();
    const bBeforeSwitch = store.getItem(PREFIX + wsB);
    pageSwitch.prksSetActiveNamedWorkspace(null);
    switchLive = liveC;
    pageSwitch.prksSetActiveNamedWorkspace(wsA);
    const pageMid = page();
    const midLayout = pageMid.prksLoadWorkspaceSnapshot();
    assertEq('a page loaded at switch commit sees the new layout', midLayout.tabs[0].route, '#/people');
    assertEq('a page loaded at switch commit links the new workspace', pageMid.prksActiveNamedWorkspaceId(), wsA);
    pageMid.prksScheduleWorkspacePersistence(midLayout);
    pageMid.prksFlushWorkspacePersistence();
    assertEq('the outgoing workspace keeps its layout', store.getItem(PREFIX + wsB), bBeforeSwitch);

    /* A page that writes between this page's snapshot read and link read never links its workspace here. */
    const pageWriter = page();
    pageWriter.prksLoadWorkspaceSnapshot();
    pageWriter.prksSetActiveNamedWorkspace(wsB);
    pageWriter.prksScheduleWorkspacePersistence(liveB);
    pageWriter.prksFlushWorkspacePersistence();
    const bBeforeRace = store.getItem(PREFIX + wsB);
    const KEY_ACTIVE = persist.PRKS_ACTIVE_WORKSPACE_KEY;
    let raced = false;
    let autosaveReads = 0;
    const racingStore = Object.create(store);
    racingStore.getItem = function (k) {
        if (k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY) autosaveReads += 1;
        const afterSnapshotRead = k === KEY_ACTIVE || (k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY && autosaveReads > 1);
        if (afterSnapshotRead && !raced) {
            raced = true;
            pageA.prksSetActiveNamedWorkspace(null);
            pageA.prksScheduleWorkspacePersistence(liveC);
            pageA.prksFlushWorkspacePersistence();
            pageA.prksSaveNamedWorkspace('', liveC, { id: wsA });
        }
        return store.getItem(k);
    };
    const racingCtx = page();
    racingCtx.localStorage = racingStore;
    const racedLayout = racingCtx.prksLoadWorkspaceSnapshot();
    assert('the race ran', raced);
    assertEq('the racing page restored the earlier layout', racedLayout.tabs[0].route, '#/recent');
    assertEq('the racing page links nothing it cannot prove', racingCtx.prksActiveNamedWorkspaceId(), null);
    racingCtx.prksScheduleWorkspacePersistence(racedLayout);
    racingCtx.prksFlushWorkspacePersistence();
    assertEq('the other page\'s workspace keeps its layout',
        JSON.parse(store.getItem(PREFIX + wsA)).workspace.tabs[0].route, '#/people');
    assertEq('the restored workspace is unchanged', store.getItem(PREFIX + wsB), bBeforeRace);

    /* A failed write into the active workspace keeps the link and refuses to unlink until a retry saves it. */
    const pageFull = page();
    let fullNamed = false;
    const fullStore = Object.create(store);
    fullStore.setItem = function (k, v) {
        if (fullNamed && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageFull.localStorage = fullStore;
    pageFull.prksLoadWorkspaceSnapshot();
    pageFull.prksSetActiveNamedWorkspace(wsA);
    fullNamed = true;
    pageFull.prksScheduleWorkspacePersistence(liveB);
    pageFull.prksFlushWorkspacePersistence();
    assertEq('a failed named write refuses to unlink', pageFull.prksSetActiveNamedWorkspace(null), false);
    assertEq('a failed named write keeps the link', pageFull.prksActiveNamedWorkspaceId(), wsA);
    fullNamed = false;
    assertEq('the retry saves and unlinks', pageFull.prksSetActiveNamedWorkspace(null), true);
    assertEq('the retry wrote the newest layout', JSON.parse(store.getItem(PREFIX + wsA)).workspace.tabs[0].route, '#/recent');

    /* A failed autosave write refuses to unlink until the live layout reaches the active workspace. */
    const pageDisk = page();
    let diskFull = false;
    const diskStore = Object.create(store);
    diskStore.setItem = function (k, v) {
        if (diskFull) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageDisk.localStorage = diskStore;
    let diskLive = liveB;
    pageDisk.prksWorkspaceSnapshot = function () { return diskLive; };
    pageDisk.prksLoadWorkspaceSnapshot();
    pageDisk.prksSetActiveNamedWorkspace(wsA);
    diskFull = true;
    diskLive = liveC;
    pageDisk.prksScheduleWorkspacePersistence(liveC);
    pageDisk.prksFlushWorkspacePersistence();
    assertEq('a failed autosave write refuses to unlink', pageDisk.prksSetActiveNamedWorkspace(null), false);
    assertEq('a failed autosave write keeps the link', pageDisk.prksActiveNamedWorkspaceId(), wsA);
    diskFull = false;
    assertEq('the live layout retry unlinks', pageDisk.prksSetActiveNamedWorkspace(null), true);
    assertEq('the retry wrote the live layout', JSON.parse(store.getItem(PREFIX + wsA)).workspace.tabs[0].route, '#/people');
    diskFull = true;
    diskLive = liveA;
    const bBeforeCommit = store.getItem(PREFIX + wsB);
    assertEq('a commit whose autosave fails still links in memory', pageDisk.prksSetActiveNamedWorkspace(wsB), true);
    assertEq('the open workspace is the committed one', pageDisk.prksActiveNamedWorkspaceId(), wsB);
    const beforeDiskRecovery = page();
    beforeDiskRecovery.prksLoadWorkspaceSnapshot();
    assertEq('a fresh page gets no link beside an older layout', beforeDiskRecovery.prksActiveNamedWorkspaceId(), null);
    assertEq('the next switch waits for the committed layout to be saved', pageDisk.prksSetActiveNamedWorkspace(null), false);
    assertEq('the committed workspace is untouched while storage is full', store.getItem(PREFIX + wsB), bBeforeCommit);
    diskFull = false;
    pageDisk.prksScheduleWorkspacePersistence(liveA);
    pageDisk.prksFlushWorkspacePersistence();
    assertEq('an edit after recovery saves into the committed workspace',
        JSON.parse(store.getItem(PREFIX + wsB)).workspace.tabs[0].route, '#/folders');
    const afterRecovery = page();
    assertEq('a fresh page restores the committed layout', afterRecovery.prksLoadWorkspaceSnapshot().tabs[0].route, '#/folders');
    assertEq('a fresh page links the committed workspace', afterRecovery.prksActiveNamedWorkspaceId(), wsB);
    pageDisk.prksSetActiveNamedWorkspace(null);

    /* Saving after a failed autosave write links the saved workspace only beside its own layout. */
    const pageSave = page();
    let autosaveFull = false;
    const saveStore = Object.create(store);
    saveStore.setItem = function (k, v) {
        if (autosaveFull && k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageSave.localStorage = saveStore;
    pageSave.prksLoadWorkspaceSnapshot();
    autosaveFull = true;
    pageSave.prksScheduleWorkspacePersistence(liveC);
    pageSave.prksFlushWorkspacePersistence();
    const stuck = pageSave.prksSaveNamedWorkspace('Stuck', liveC);
    assert('save with a failing autosave ok', stuck.ok);
    const beforeRecovery = page();
    beforeRecovery.prksLoadWorkspaceSnapshot();
    assertEq('a fresh page does not link a workspace beside another layout', beforeRecovery.prksActiveNamedWorkspaceId(), null);
    autosaveFull = false;
    pageSave.prksSaveNamedWorkspace('', liveC, { id: stuck.workspace.id });
    const afterSave = page();
    assertEq('a fresh page restores the saved layout', afterSave.prksLoadWorkspaceSnapshot().tabs[0].route, '#/people');
    assertEq('a fresh page links the saved workspace', afterSave.prksActiveNamedWorkspaceId(), stuck.workspace.id);
    pageSave.prksSetActiveNamedWorkspace(null);
    pageSave.prksDeleteNamedWorkspace(stuck.workspace.id);

    /* Saving as another workspace after a failed write saves the open one first, or refuses. */
    const pageAs = page();
    let asFull = false;
    const asStore = Object.create(store);
    asStore.setItem = function (k, v) {
        if (asFull) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageAs.localStorage = asStore;
    let asLive = liveC;
    pageAs.prksWorkspaceSnapshot = function () { return asLive; };
    pageAs.prksLoadWorkspaceSnapshot();
    pageAs.prksSetActiveNamedWorkspace(wsA);
    asFull = true;
    asLive = liveB;
    pageAs.prksScheduleWorkspacePersistence(liveB);
    pageAs.prksFlushWorkspacePersistence();
    assertEq('save as another refuses while the open workspace cannot be saved',
        pageAs.prksSaveNamedWorkspace('Other', liveB).error, 'write_failed');
    assertEq('a refused save as keeps the link', pageAs.prksActiveNamedWorkspaceId(), wsA);
    asFull = false;
    const other = pageAs.prksSaveNamedWorkspace('Other', liveB);
    assert('save as after recovery ok', other.ok);
    assertEq('save as after recovery kept the open workspace\'s layout',
        JSON.parse(store.getItem(PREFIX + wsA)).workspace.tabs[0].route, '#/recent');
    assertEq('save as links the new workspace', pageAs.prksActiveNamedWorkspaceId(), other.workspace.id);
    pageAs.prksSetActiveNamedWorkspace(null);
    pageAs.prksDeleteNamedWorkspace(other.workspace.id);

    /* The same holds when only the named write fails. */
    const pageNamed = page();
    let namedFull = false;
    const namedStore = Object.create(store);
    namedStore.setItem = function (k, v) {
        if (namedFull && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageNamed.localStorage = namedStore;
    const liveRenamed = JSON.parse(JSON.stringify(liveB));
    liveRenamed.tabs[0].title = 'Recent again';
    let namedLive = liveB;
    pageNamed.prksWorkspaceSnapshot = function () { return namedLive; };
    pageNamed.prksLoadWorkspaceSnapshot();
    pageNamed.prksSetActiveNamedWorkspace(wsA);
    namedFull = true;
    namedLive = liveRenamed;
    pageNamed.prksScheduleWorkspacePersistence(liveRenamed);
    pageNamed.prksFlushWorkspacePersistence();
    assertEq('the autosave itself was written',
        JSON.parse(store.getItem(persist.PRKS_WORKSPACE_PERSISTENCE_KEY)).tabs[0].title, 'Recent again');
    assertEq('save as refuses while only the named write fails',
        pageNamed.prksSaveNamedWorkspace('Other', liveRenamed).error, 'write_failed');
    assertEq('a refused save as keeps the open link', pageNamed.prksActiveNamedWorkspaceId(), wsA);
    namedFull = false;
    const otherNamed = pageNamed.prksSaveNamedWorkspace('Other', liveRenamed);
    assert('save as after named recovery ok', otherNamed.ok);
    assertEq('named recovery updated the open workspace first',
        JSON.parse(store.getItem(PREFIX + wsA)).workspace.tabs[0].title, 'Recent again');
    assertEq('save as after named recovery links the new workspace', pageNamed.prksActiveNamedWorkspaceId(), otherNamed.workspace.id);
    pageNamed.prksSetActiveNamedWorkspace(null);
    pageNamed.prksDeleteNamedWorkspace(otherNamed.workspace.id);

    /* A failed active-link write is retried on the next flush, even of an unchanged layout. */
    const pageLink = page();
    let linkFull = false;
    const linkStore = Object.create(store);
    linkStore.setItem = function (k, v) {
        if (linkFull && k === persist.PRKS_ACTIVE_WORKSPACE_KEY) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageLink.localStorage = linkStore;
    pageLink.prksLoadWorkspaceSnapshot();
    pageLink.prksScheduleWorkspacePersistence(liveB);
    pageLink.prksFlushWorkspacePersistence();
    linkFull = true;
    const linkSaved = pageLink.prksSaveNamedWorkspace('Link', liveB);
    assert('save with a failing link write ok', linkSaved.ok);
    assertEq('the link stays in memory', pageLink.prksActiveNamedWorkspaceId(), linkSaved.workspace.id);
    linkFull = false;
    pageLink.prksScheduleWorkspacePersistence(liveB);
    pageLink.prksFlushWorkspacePersistence();
    const afterLink = page();
    afterLink.prksLoadWorkspaceSnapshot();
    assertEq('an unchanged flush stores the link again', afterLink.prksActiveNamedWorkspaceId(), linkSaved.workspace.id);
    pageLink.prksSetActiveNamedWorkspace(null);
    pageLink.prksDeleteNamedWorkspace(linkSaved.workspace.id);

    /* A link withheld while autosave writes fail is stored once the layout returns to the last written one. */
    const pageBack = page();
    let backFull = false;
    const backStore = Object.create(store);
    backStore.setItem = function (k, v) {
        if (backFull && k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageBack.localStorage = backStore;
    let backLive = liveB;
    pageBack.prksWorkspaceSnapshot = function () { return backLive; };
    pageBack.prksLoadWorkspaceSnapshot();
    const backA = pageBack.prksSaveNamedWorkspace('Back A', liveB);
    backFull = true;
    backLive = liveC;
    pageBack.prksScheduleWorkspacePersistence(liveC);
    pageBack.prksFlushWorkspacePersistence();
    const backB = pageBack.prksSaveNamedWorkspace('Back B', liveC);
    assert('save as while autosave writes fail ok', backB.ok);
    backFull = false;
    backLive = liveB;
    pageBack.prksScheduleWorkspacePersistence(liveB);
    pageBack.prksFlushWorkspacePersistence();
    const afterBack = page();
    afterBack.prksLoadWorkspaceSnapshot();
    assertEq('returning to the last written layout stores the withheld link', afterBack.prksActiveNamedWorkspaceId(), backB.workspace.id);
    pageBack.prksSetActiveNamedWorkspace(null);
    pageBack.prksDeleteNamedWorkspace(backA.workspace.id);
    pageBack.prksDeleteNamedWorkspace(backB.workspace.id);

    /* Fresh tab ids from opening a workspace are not a change to it. */
    const pageIds = page();
    pageIds.prksLoadWorkspaceSnapshot();
    const idsSaved = pageIds.prksSaveNamedWorkspace('Ids', liveA);
    const idsBefore = store.getItem(PREFIX + idsSaved.workspace.id);
    const renumbered = JSON.parse(JSON.stringify(liveA).replace(/tab-1/g, 'tab-91').replace(/tab-2/g, 'tab-92'));
    pageIds.prksScheduleWorkspacePersistence(renumbered);
    pageIds.prksFlushWorkspacePersistence();
    assertEq('new tab ids alone leave the saved record as it was', store.getItem(PREFIX + idsSaved.workspace.id), idsBefore);
    pageIds.prksSetActiveNamedWorkspace(null);
    pageIds.prksDeleteNamedWorkspace(idsSaved.workspace.id);

    /* A failed autosave write drops the stored link, so a fresh page never takes the older layout as the workspace's. */
    const pageStale = page();
    let staleFull = false;
    const staleStore = Object.create(store);
    staleStore.setItem = function (k, v) {
        if (staleFull && k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageStale.localStorage = staleStore;
    const ratioA = JSON.parse(JSON.stringify(liveA));
    ratioA.mainSplitRatio = 0.6;
    let staleLive = liveA;
    pageStale.prksWorkspaceSnapshot = function () { return staleLive; };
    pageStale.prksLoadWorkspaceSnapshot();
    const staleB = pageStale.prksSaveNamedWorkspace('Stale B', liveA);
    const staleA = pageStale.prksSaveNamedWorkspace('Stale A', liveA);
    staleFull = true;
    staleLive = ratioA;
    pageStale.prksScheduleWorkspacePersistence(ratioA);
    pageStale.prksFlushWorkspacePersistence();
    assert('archiving another workspace ok', pageStale.prksSetNamedWorkspaceArchived(staleB.workspace.id, true).ok);
    assertEq('the open workspace holds the newer layout',
        JSON.parse(store.getItem(PREFIX + staleA.workspace.id)).workspace.mainSplitRatio, 0.6);
    const afterStale = page();
    const staleRestored = afterStale.prksLoadWorkspaceSnapshot();
    assertEq('a fresh page links nothing beside the older autosave', afterStale.prksActiveNamedWorkspaceId(), null);
    afterStale.prksScheduleWorkspacePersistence(staleRestored);
    afterStale.prksFlushWorkspacePersistence();
    assertEq('its flush leaves the newer layout in place',
        JSON.parse(store.getItem(PREFIX + staleA.workspace.id)).workspace.mainSplitRatio, 0.6);
    staleFull = false;
    pageStale.prksSetActiveNamedWorkspace(null);
    pageStale.prksDeleteNamedWorkspace(staleA.workspace.id);
    pageStale.prksDeleteNamedWorkspace(staleB.workspace.id);

    /* An unchanged flush leaves a workspace another tab saved since. */
    const pageOne = page();
    pageOne.prksLoadWorkspaceSnapshot();
    pageOne.prksScheduleWorkspacePersistence(liveB);
    pageOne.prksFlushWorkspacePersistence();
    const shared = pageOne.prksSaveNamedWorkspace('Shared', liveB);
    const pageTwo = page();
    const twoLayout = pageTwo.prksLoadWorkspaceSnapshot();
    assertEq('the second tab opens the shared workspace', pageTwo.prksActiveNamedWorkspaceId(), shared.workspace.id);
    pageOne.prksSaveNamedWorkspace('', liveC, { id: shared.workspace.id });
    pageTwo.prksScheduleWorkspacePersistence(twoLayout);
    pageTwo.prksFlushWorkspacePersistence();
    assertEq('the other tab\'s save stays', JSON.parse(store.getItem(PREFIX + shared.workspace.id)).workspace.tabs[0].route, '#/people');
    pageOne.prksSetActiveNamedWorkspace(null);
    pageTwo.prksSetActiveNamedWorkspace(null);
    pageOne.prksDeleteNamedWorkspace(shared.workspace.id);

    /* A link-only retry leaves a layout another tab saved since. */
    const pageRetry = page();
    let retryFull = false;
    const retryStore = Object.create(store);
    retryStore.setItem = function (k, v) {
        if (retryFull && k === persist.PRKS_ACTIVE_WORKSPACE_KEY) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageRetry.localStorage = retryStore;
    pageRetry.prksLoadWorkspaceSnapshot();
    pageRetry.prksScheduleWorkspacePersistence(liveB);
    pageRetry.prksFlushWorkspacePersistence();
    retryFull = true;
    const retrySaved = pageRetry.prksSaveNamedWorkspace('Retry', liveB);
    assert('save with a failing link write ok', retrySaved.ok);
    retryFull = false;
    const pageNewer = page();
    pageNewer.prksLoadWorkspaceSnapshot();
    assert('the other tab opens the workspace', pageNewer.prksSetActiveNamedWorkspace(retrySaved.workspace.id));
    pageNewer.prksScheduleWorkspacePersistence(liveC);
    pageNewer.prksFlushWorkspacePersistence();
    pageRetry.prksScheduleWorkspacePersistence(liveB);
    pageRetry.prksFlushWorkspacePersistence();
    assertEq('a link retry keeps the newer workspace', JSON.parse(store.getItem(PREFIX + retrySaved.workspace.id)).workspace.tabs[0].route, '#/people');
    assertEq('a link retry keeps the newer autosave', JSON.parse(store.getItem(persist.PRKS_WORKSPACE_PERSISTENCE_KEY)).tabs[0].route, '#/people');
    const afterRetry = page();
    afterRetry.prksLoadWorkspaceSnapshot();
    assertEq('a link retry keeps the newer link', afterRetry.prksActiveNamedWorkspaceId(), retrySaved.workspace.id);
    pageRetry.prksSetActiveNamedWorkspace(null);
    pageNewer.prksSetActiveNamedWorkspace(null);
    pageRetry.prksDeleteNamedWorkspace(retrySaved.workspace.id);

    /* A link-only retry leaves a link another tab stored since for the same layout. */
    const pageTwin = page();
    let twinFull = false;
    const twinStore = Object.create(store);
    twinStore.setItem = function (k, v) {
        if (twinFull && k === persist.PRKS_ACTIVE_WORKSPACE_KEY) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageTwin.localStorage = twinStore;
    pageTwin.prksLoadWorkspaceSnapshot();
    pageTwin.prksScheduleWorkspacePersistence(liveB);
    pageTwin.prksFlushWorkspacePersistence();
    twinFull = true;
    const twinA = pageTwin.prksSaveNamedWorkspace('Twin A', liveB);
    assert('save with a failing link write ok', twinA.ok);
    twinFull = false;
    const pageTwinB = page();
    pageTwinB.prksLoadWorkspaceSnapshot();
    const twinB = pageTwinB.prksSaveNamedWorkspace('Twin B', liveB);
    assert('the other tab saves the same layout as another workspace', twinB.ok);
    pageTwin.prksScheduleWorkspacePersistence(liveB);
    pageTwin.prksFlushWorkspacePersistence();
    const afterTwin = page();
    afterTwin.prksLoadWorkspaceSnapshot();
    assertEq('a link retry keeps the other tab\'s link', afterTwin.prksActiveNamedWorkspaceId(), twinB.workspace.id);
    pageTwin.prksSetActiveNamedWorkspace(null);
    pageTwinB.prksSetActiveNamedWorkspace(null);
    pageTwin.prksDeleteNamedWorkspace(twinA.workspace.id);
    pageTwin.prksDeleteNamedWorkspace(twinB.workspace.id);

    /* A failed write to the active workspace is still owed after a reload. */
    const pageOwed = page();
    let owedFull = false;
    const owedStore = Object.create(store);
    owedStore.setItem = function (k, v) {
        if (owedFull && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageOwed.localStorage = owedStore;
    pageOwed.prksLoadWorkspaceSnapshot();
    pageOwed.prksScheduleWorkspacePersistence(liveB);
    pageOwed.prksFlushWorkspacePersistence();
    const owed = pageOwed.prksSaveNamedWorkspace('Owed', liveB);
    assert('save before the failing workspace write ok', owed.ok);
    owedFull = true;
    pageOwed.prksScheduleWorkspacePersistence(liveC);
    pageOwed.prksFlushWorkspacePersistence();
    owedFull = false;
    const afterOwed = page();
    afterOwed.prksLoadWorkspaceSnapshot();
    assertEq('the reloaded page links the owed workspace', afterOwed.prksActiveNamedWorkspaceId(), owed.workspace.id);
    assert('the reloaded page unlinks', afterOwed.prksSetActiveNamedWorkspace(null));
    assertEq('unlinking after a reload saves the owed layout', JSON.parse(store.getItem(PREFIX + owed.workspace.id)).workspace.tabs[0].route, '#/people');
    pageOwed.prksDeleteNamedWorkspace(owed.workspace.id);

    /* A restored save debt that another tab settled since is dropped. */
    const pageDebtA = page();
    let debtFull = false;
    const debtStore = Object.create(store);
    debtStore.setItem = function (k, v) {
        if (debtFull && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageDebtA.localStorage = debtStore;
    pageDebtA.prksLoadWorkspaceSnapshot();
    pageDebtA.prksScheduleWorkspacePersistence(liveB);
    pageDebtA.prksFlushWorkspacePersistence();
    const debt = pageDebtA.prksSaveNamedWorkspace('Debt', liveB);
    assert('save before the failing workspace write ok', debt.ok);
    debtFull = true;
    pageDebtA.prksScheduleWorkspacePersistence(liveC);
    pageDebtA.prksFlushWorkspacePersistence();
    debtFull = false;
    const pageDebtB = page();
    const debtLayout = pageDebtB.prksLoadWorkspaceSnapshot();
    assertEq('the second tab links the owed workspace', pageDebtB.prksActiveNamedWorkspaceId(), debt.workspace.id);
    pageDebtB.localStorage = debtStore;
    debtFull = true;
    pageDebtB.prksScheduleWorkspacePersistence(debtLayout);
    pageDebtB.prksFlushWorkspacePersistence();
    assert('a failed retry keeps the restored debt', !pageDebtB.prksSetActiveNamedWorkspace(null));
    debtFull = false;
    const liveD = JSON.parse(JSON.stringify(liveC));
    liveD.tabs[0].title = 'Settled';
    pageDebtA.prksScheduleWorkspacePersistence(liveD);
    pageDebtA.prksFlushWorkspacePersistence();
    pageDebtB.prksScheduleWorkspacePersistence(debtLayout);
    pageDebtB.prksFlushWorkspacePersistence();
    assertEq('an unchanged flush keeps the settled save', JSON.parse(store.getItem(PREFIX + debt.workspace.id)).workspace.tabs[0].title, 'Settled');
    pageDebtB.prksSetActiveNamedWorkspace(null);
    assertEq('unlinking keeps the settled save', JSON.parse(store.getItem(PREFIX + debt.workspace.id)).workspace.tabs[0].title, 'Settled');
    pageDebtA.prksSetActiveNamedWorkspace(null);
    pageDebtA.prksDeleteNamedWorkspace(debt.workspace.id);

    /* A published save debt that another tab settled is dropped by the tab that owed it. */
    const pageOrigin = page();
    let originFull = false;
    const originStore = Object.create(store);
    originStore.setItem = function (k, v) {
        if (originFull && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageOrigin.localStorage = originStore;
    pageOrigin.prksLoadWorkspaceSnapshot();
    pageOrigin.prksScheduleWorkspacePersistence(liveB);
    pageOrigin.prksFlushWorkspacePersistence();
    const origin = pageOrigin.prksSaveNamedWorkspace('Origin', liveB);
    assert('save before the failing workspace write ok', origin.ok);
    originFull = true;
    pageOrigin.prksScheduleWorkspacePersistence(liveC);
    pageOrigin.prksFlushWorkspacePersistence();
    originFull = false;
    const pageSettle = page();
    const settleLayout = pageSettle.prksLoadWorkspaceSnapshot();
    pageSettle.prksScheduleWorkspacePersistence(settleLayout);
    pageSettle.prksFlushWorkspacePersistence();
    assertEq('the restoring tab settles the debt', JSON.parse(store.getItem(PREFIX + origin.workspace.id)).workspace.tabs[0].route, '#/people');
    const liveE = JSON.parse(JSON.stringify(liveC));
    liveE.tabs[0].title = 'Newer';
    pageSettle.prksScheduleWorkspacePersistence(liveE);
    pageSettle.prksFlushWorkspacePersistence();
    pageOrigin.prksScheduleWorkspacePersistence(liveC);
    pageOrigin.prksFlushWorkspacePersistence();
    assertEq('the owing tab keeps the newer save', JSON.parse(store.getItem(PREFIX + origin.workspace.id)).workspace.tabs[0].title, 'Newer');
    pageOrigin.prksSetActiveNamedWorkspace(null);
    assertEq('unlinking keeps the newer save', JSON.parse(store.getItem(PREFIX + origin.workspace.id)).workspace.tabs[0].title, 'Newer');
    pageSettle.prksSetActiveNamedWorkspace(null);
    pageOrigin.prksDeleteNamedWorkspace(origin.workspace.id);

    /* Unlinking leaves the link another tab stored for its own workspace. */
    const pageLeave = page();
    pageLeave.prksLoadWorkspaceSnapshot();
    pageLeave.prksScheduleWorkspacePersistence(liveB);
    pageLeave.prksFlushWorkspacePersistence();
    const leaveA = pageLeave.prksSaveNamedWorkspace('Leave A', liveB);
    const pageKeep = page();
    pageKeep.prksLoadWorkspaceSnapshot();
    pageKeep.prksScheduleWorkspacePersistence(liveC);
    pageKeep.prksFlushWorkspacePersistence();
    const keepB = pageKeep.prksSaveNamedWorkspace('Keep B', liveC);
    assert('both tabs save', leaveA.ok && keepB.ok);
    assert('archive in the first tab ok', pageLeave.prksSetNamedWorkspaceArchived(leaveA.workspace.id, true).ok);
    const afterLeave = page();
    afterLeave.prksLoadWorkspaceSnapshot();
    assertEq('archiving keeps the other tab\'s link', afterLeave.prksActiveNamedWorkspaceId(), keepB.workspace.id);
    pageLeave.prksSetActiveNamedWorkspace(null);
    assertEq('unlinking keeps the other tab\'s link', (() => { const p = page(); p.prksLoadWorkspaceSnapshot(); return p.prksActiveNamedWorkspaceId(); })(), keepB.workspace.id);
    pageLeave.prksDeleteNamedWorkspace(leaveA.workspace.id);
    pageKeep.prksSetActiveNamedWorkspace(null);
    pageKeep.prksDeleteNamedWorkspace(keepB.workspace.id);

    /* Archiving or deleting a workspace ends every tab's link to it. */
    for (const end of ['archive', 'delete']) {
        const pageEndA = page();
        pageEndA.prksLoadWorkspaceSnapshot();
        pageEndA.prksScheduleWorkspacePersistence(liveB);
        pageEndA.prksFlushWorkspacePersistence();
        const ended = pageEndA.prksSaveNamedWorkspace('End ' + end, liveB);
        const pageEndB = page();
        pageEndB.prksLoadWorkspaceSnapshot();
        pageEndB.prksScheduleWorkspacePersistence(liveC);
        pageEndB.prksFlushWorkspacePersistence();
        const done = end === 'archive'
            ? pageEndA.prksSetNamedWorkspaceArchived(ended.workspace.id, true)
            : pageEndA.prksDeleteNamedWorkspace(ended.workspace.id);
        assert(end + ' in the first tab ok', done.ok);
        const afterEnd = page();
        afterEnd.prksLoadWorkspaceSnapshot();
        assertEq(end + ' ends the link another tab stored', afterEnd.prksActiveNamedWorkspaceId(), null);
        pageEndB.prksScheduleWorkspacePersistence(liveC);
        pageEndB.prksFlushWorkspacePersistence();
        assertEq(end + ' ends the link in the other open tab', pageEndB.prksActiveNamedWorkspaceId(), null);
        if (end === 'archive') pageEndA.prksDeleteNamedWorkspace(ended.workspace.id);
    }

    /* Archiving saves a layout another tab still owes the workspace first. */
    const pageArcA = page();
    pageArcA.prksLoadWorkspaceSnapshot();
    pageArcA.prksScheduleWorkspacePersistence(liveB);
    pageArcA.prksFlushWorkspacePersistence();
    const owedArc = pageArcA.prksSaveNamedWorkspace('Owed archive', liveB);
    const pageArcB = page();
    let arcBFull = false;
    const arcBStore = Object.create(store);
    arcBStore.setItem = function (k, v) {
        if (arcBFull && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageArcB.localStorage = arcBStore;
    pageArcB.prksLoadWorkspaceSnapshot();
    assertEq('the second tab links the workspace', pageArcB.prksActiveNamedWorkspaceId(), owedArc.workspace.id);
    arcBFull = true;
    pageArcB.prksScheduleWorkspacePersistence(liveC);
    pageArcB.prksFlushWorkspacePersistence();
    arcBFull = false;
    assert('archive in the first tab ok', pageArcA.prksSetNamedWorkspaceArchived(owedArc.workspace.id, true).ok);
    const arcRecord = JSON.parse(store.getItem(PREFIX + owedArc.workspace.id));
    assertEq('archiving saves the owed layout', arcRecord.workspace.tabs[0].route, '#/people');
    assert('the workspace is archived', arcRecord.archived === true);
    pageArcB.prksSetActiveNamedWorkspace(null);
    pageArcA.prksDeleteNamedWorkspace(owedArc.workspace.id);

    /* Restoring an archived workspace does not relink a tab that had it open. */
    const pageRestA = page();
    pageRestA.prksLoadWorkspaceSnapshot();
    pageRestA.prksScheduleWorkspacePersistence(liveB);
    pageRestA.prksFlushWorkspacePersistence();
    const rest = pageRestA.prksSaveNamedWorkspace('Restore', liveB);
    const pageRestB = page();
    pageRestB.prksLoadWorkspaceSnapshot();
    pageRestB.prksScheduleWorkspacePersistence(liveC);
    pageRestB.prksFlushWorkspacePersistence();
    assert('archive ok', pageRestA.prksSetNamedWorkspaceArchived(rest.workspace.id, true).ok);
    assert('restore ok', pageRestA.prksSetNamedWorkspaceArchived(rest.workspace.id, false).ok);
    const liveF = JSON.parse(JSON.stringify(liveC));
    liveF.tabs[0].title = 'After restore';
    pageRestB.prksScheduleWorkspacePersistence(liveF);
    pageRestB.prksFlushWorkspacePersistence();
    assertEq('a restored workspace keeps its saved layout', JSON.parse(store.getItem(PREFIX + rest.workspace.id)).workspace.tabs[0].title, liveC.tabs[0].title);
    assertEq('the other tab is no longer linked', pageRestB.prksActiveNamedWorkspaceId(), null);
    pageRestA.prksDeleteNamedWorkspace(rest.workspace.id);

    /* An archive whose link removal fails still ends the link, also after restore and reload. */
    const pageGenA = page();
    let genFull = false;
    const genStore = Object.create(store);
    genStore.removeItem = function (k) {
        if (genFull && k === persist.PRKS_ACTIVE_WORKSPACE_KEY) throw new Error('quota');
        return store.removeItem(k);
    };
    pageGenA.localStorage = genStore;
    pageGenA.prksLoadWorkspaceSnapshot();
    pageGenA.prksScheduleWorkspacePersistence(liveB);
    pageGenA.prksFlushWorkspacePersistence();
    const gen = pageGenA.prksSaveNamedWorkspace('Generation', liveB);
    const genId = gen.workspace.id;
    pageGenA.prksSetActiveNamedWorkspace(null);
    const pageGenB = page();
    pageGenB.prksLoadWorkspaceSnapshot();
    pageGenB.prksSetActiveNamedWorkspace(genId);
    pageGenB.prksScheduleWorkspacePersistence(liveC);
    pageGenB.prksFlushWorkspacePersistence();
    const genSaved = store.getItem(PREFIX + genId);
    genFull = true;
    assert('archive with a failing link removal ok', pageGenA.prksSetNamedWorkspaceArchived(genId, true).ok);
    genFull = false;
    assertEq('the stale link is still stored', JSON.parse(store.getItem(persist.PRKS_ACTIVE_WORKSPACE_KEY)).id, genId);
    assert('restore ok', pageGenA.prksSetNamedWorkspaceArchived(genId, false).ok);
    const pageGenC = page();
    pageGenC.prksLoadWorkspaceSnapshot();
    assertEq('a new page rejects a link from before the archive', pageGenC.prksActiveNamedWorkspaceId(), null);
    const liveG = JSON.parse(JSON.stringify(liveC));
    liveG.tabs[0].title = 'After stale restore';
    pageGenB.prksScheduleWorkspacePersistence(liveG);
    pageGenB.prksFlushWorkspacePersistence();
    assertEq('the old link does not overwrite the restored workspace',
        JSON.parse(store.getItem(PREFIX + genId)).workspace.tabs[0].title, JSON.parse(genSaved).workspace.tabs[0].title);
    assertEq('the old link is not republished', pageGenB.prksActiveNamedWorkspaceId(), null);

    /* An explicit Update after archive and restore elsewhere links the workspace again. */
    pageGenB.prksSetActiveNamedWorkspace(genId);
    assert('archive again ok', pageGenA.prksSetNamedWorkspaceArchived(genId, true).ok);
    assert('restore again ok', pageGenA.prksSetNamedWorkspaceArchived(genId, false).ok);
    assert('update after restore ok', pageGenB.prksSaveNamedWorkspace('', liveG, { id: genId }).ok);
    assertEq('update relinks the restored workspace', pageGenB.prksActiveNamedWorkspaceId(), genId);
    const liveH = JSON.parse(JSON.stringify(liveG));
    liveH.tabs[0].title = 'After update';
    pageGenB.prksScheduleWorkspacePersistence(liveH);
    pageGenB.prksFlushWorkspacePersistence();
    assertEq('the next edit saves into the updated workspace',
        JSON.parse(store.getItem(PREFIX + genId)).workspace.tabs[0].title, 'After update');

    /* An explicit Open after archive and restore elsewhere does not see the workspace as already open. */
    assert('archive a third time ok', pageGenA.prksSetNamedWorkspaceArchived(genId, true).ok);
    assert('restore a third time ok', pageGenA.prksSetNamedWorkspaceArchived(genId, false).ok);
    assertEq('the expired link reads as none', pageGenB.prksActiveNamedWorkspaceId(), null);
    pageGenB.prksSetActiveNamedWorkspace(genId);
    assertEq('opening links the restored workspace', pageGenB.prksActiveNamedWorkspaceId(), genId);

    /* Update refuses an archived workspace and leaves it archived. */
    assert('archive before update ok', pageGenA.prksSetNamedWorkspaceArchived(genId, true).ok);
    const staleUpdate = pageGenB.prksSaveNamedWorkspace('', liveH, { id: genId });
    assertEq('update of an archived workspace is refused', staleUpdate.error, 'archived');
    assert('the workspace stays archived', JSON.parse(store.getItem(PREFIX + genId)).archived === true);
    assertEq('the refused update links nothing', pageGenB.prksActiveNamedWorkspaceId(), null);

    /* A cancelled switch relinks the workspace it unlinked only while archiving left it alone. */
    assert('restore before switch ok', pageGenA.prksSetNamedWorkspaceArchived(genId, false).ok);
    pageGenB.prksSetActiveNamedWorkspace(genId);
    pageGenB.prksSetActiveNamedWorkspace(null);
    pageGenB.prksSetActiveNamedWorkspace(genId, { restore: true });
    assertEq('a cancelled switch relinks an unchanged workspace', pageGenB.prksActiveNamedWorkspaceId(), genId);
    pageGenB.prksSetActiveNamedWorkspace(null);
    pageGenB.prksSetActiveNamedWorkspace(null);
    pageGenB.prksSetActiveNamedWorkspace(genId, { restore: true });
    assertEq('overlapping switches keep the workspace to relink', pageGenB.prksActiveNamedWorkspaceId(), genId);
    pageGenB.prksSetActiveNamedWorkspace(null);
    assert('archive during switch ok', pageGenA.prksSetNamedWorkspaceArchived(genId, true).ok);
    assert('restore during switch ok', pageGenA.prksSetNamedWorkspaceArchived(genId, false).ok);
    pageGenB.prksSetActiveNamedWorkspace(genId, { restore: true });
    assertEq('a cancelled switch does not relink a workspace archived and restored meanwhile', pageGenB.prksActiveNamedWorkspaceId(), null);
    const genBefore = store.getItem(PREFIX + genId);
    const liveI = JSON.parse(JSON.stringify(liveH));
    liveI.tabs[0].title = 'After cancelled switch';
    pageGenB.prksScheduleWorkspacePersistence(liveI);
    pageGenB.prksFlushWorkspacePersistence();
    assertEq('the restored workspace keeps its layout', store.getItem(PREFIX + genId), genBefore);
    pageGenB.prksSetActiveNamedWorkspace(genId);
    pageGenB.prksSetActiveNamedWorkspace(null);
    assert('archive during the second switch ok', pageGenA.prksSetNamedWorkspaceArchived(genId, true).ok);
    pageGenB.prksSetActiveNamedWorkspace(genId, { restore: true });
    assertEq('a cancelled switch does not relink an archived workspace', pageGenB.prksActiveNamedWorkspaceId(), null);
    pageGenA.prksDeleteNamedWorkspace(genId);

    /* A tab whose link expired leaves alone the newer link another tab made for the same layout. */
    const pageReA = page();
    pageReA.prksLoadWorkspaceSnapshot();
    pageReA.prksScheduleWorkspacePersistence(liveB);
    pageReA.prksFlushWorkspacePersistence();
    const re = pageReA.prksSaveNamedWorkspace('Relinked', liveB);
    const reId = re.workspace.id;
    const pageReB = page();
    pageReB.prksLoadWorkspaceSnapshot();
    assertEq('the second tab links the workspace', pageReB.prksActiveNamedWorkspaceId(), reId);
    assert('archive ok', pageReA.prksSetNamedWorkspaceArchived(reId, true).ok);
    assert('restore ok', pageReA.prksSetNamedWorkspaceArchived(reId, false).ok);
    assert('update with the same layout ok', pageReA.prksSaveNamedWorkspace('', liveB, { id: reId }).ok);
    assertEq('the expired tab reads no link', pageReB.prksActiveNamedWorkspaceId(), null);
    const pageReC = page();
    pageReC.prksLoadWorkspaceSnapshot();
    assertEq('a new page keeps the link made after the restore', pageReC.prksActiveNamedWorkspaceId(), reId);
    pageReA.prksDeleteNamedWorkspace(reId);

    /* A damaged record keeps a link made after an archive, also across a reload. */
    const pageDmA = page();
    pageDmA.prksLoadWorkspaceSnapshot();
    pageDmA.prksScheduleWorkspacePersistence(liveB);
    pageDmA.prksFlushWorkspacePersistence();
    const dm = pageDmA.prksSaveNamedWorkspace('Damaged later', liveB);
    const dmId = dm.workspace.id;
    assert('archive ok', pageDmA.prksSetNamedWorkspaceArchived(dmId, true).ok);
    assert('restore ok', pageDmA.prksSetNamedWorkspaceArchived(dmId, false).ok);
    assert('update ok', pageDmA.prksSaveNamedWorkspace('', liveB, { id: dmId }).ok);
    const dmReadable = store.getItem(PREFIX + dmId);
    store.setItem(PREFIX + dmId, '{broken');
    const pageDmB = page();
    pageDmB.prksLoadWorkspaceSnapshot();
    assertEq('a reload keeps the damaged workspace linked', pageDmB.prksActiveNamedWorkspaceId(), dmId);
    pageDmB.prksScheduleWorkspacePersistence(liveC);
    pageDmB.prksFlushWorkspacePersistence();
    assertEq('the damaged value is not overwritten', store.getItem(PREFIX + dmId), '{broken');
    store.setItem(PREFIX + dmId, dmReadable);
    assertEq('the link holds once the record reads again', pageDmB.prksActiveNamedWorkspaceId(), dmId);
    pageDmA.prksDeleteNamedWorkspace(dmId);

    /* Archiving ignores a layout owed under an archive count the record no longer has. */
    const pageOgA = page();
    let ogRemoveFull = false;
    const ogAStore = Object.create(store);
    ogAStore.removeItem = function (k) {
        if (ogRemoveFull && (k === persist.PRKS_ACTIVE_WORKSPACE_KEY || k.indexOf(PENDING) === 0)) throw new Error('quota');
        return store.removeItem(k);
    };
    pageOgA.localStorage = ogAStore;
    pageOgA.prksLoadWorkspaceSnapshot();
    pageOgA.prksScheduleWorkspacePersistence(liveB);
    pageOgA.prksFlushWorkspacePersistence();
    const og = pageOgA.prksSaveNamedWorkspace('Old debt', liveB);
    const ogId = og.workspace.id;
    const pageOgB = page();
    let ogNamedFull = false;
    const ogBStore = Object.create(store);
    ogBStore.setItem = function (k, v) {
        if (ogNamedFull && k.indexOf(PREFIX) === 0) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageOgB.localStorage = ogBStore;
    pageOgB.prksLoadWorkspaceSnapshot();
    assertEq('the second tab links the workspace', pageOgB.prksActiveNamedWorkspaceId(), ogId);
    ogNamedFull = true;
    pageOgB.prksScheduleWorkspacePersistence(liveC);
    pageOgB.prksFlushWorkspacePersistence();
    ogNamedFull = false;
    assert('the failed save is owed', !!pendingFor(ogId));
    ogRemoveFull = true;
    assert('archive with a failing link removal ok', pageOgA.prksSetNamedWorkspaceArchived(ogId, true).ok);
    ogRemoveFull = false;
    assert('restore ok', pageOgA.prksSetNamedWorkspaceArchived(ogId, false).ok);
    assert('the old obligation remains stored', !!pendingFor(ogId) && JSON.parse(store.getItem(persist.PRKS_ACTIVE_WORKSPACE_KEY)).id === ogId);
    const pageOgC = page();
    const ogCStore = Object.create(store);
    let ogCFull = false;
    ogCStore.setItem = function (k, v) {
        if (ogCFull && (k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY || k === persist.PRKS_ACTIVE_WORKSPACE_KEY)) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageOgC.localStorage = ogCStore;
    pageOgC.prksLoadWorkspaceSnapshot();
    assertEq('a new page rejects the old owed link', pageOgC.prksActiveNamedWorkspaceId(), null);
    const liveJ = JSON.parse(JSON.stringify(liveC));
    liveJ.tabs[0].title = 'Updated after restore';
    ogCFull = true;
    assert('update while autosave writes fail ok', pageOgC.prksSaveNamedWorkspace('', liveJ, { id: ogId }).ok);
    ogCFull = false;
    assert('archive again ok', pageOgA.prksSetNamedWorkspaceArchived(ogId, true).ok);
    assertEq('archiving keeps the update, not the old owed layout',
        JSON.parse(store.getItem(PREFIX + ogId)).workspace.tabs[0].title, 'Updated after restore');
    pageOgA.prksDeleteNamedWorkspace(ogId);

    /* Another workspace's write never touches the layout a tab owes its own workspace. */
    const owA = { on: null };
    const pageOwA = failingPage(owA);
    pageOwA.prksLoadWorkspaceSnapshot();
    pageOwA.prksScheduleWorkspacePersistence(liveB);
    pageOwA.prksFlushWorkspacePersistence();
    const owW = pageOwA.prksSaveNamedWorkspace('Owed W', liveB).workspace.id;
    const owX = pageOwA.prksSaveNamedWorkspace('Other X', liveC).workspace.id;
    pageOwA.prksSetActiveNamedWorkspace(owW);
    const owB = { on: null };
    const pageOwB = failingPage(owB);
    pageOwB.prksLoadWorkspaceSnapshot();
    pageOwB.prksSetActiveNamedWorkspace(owX);
    owA.on = function (k) { return k === PREFIX + owW; };
    pageOwA.prksScheduleWorkspacePersistence(titled(liveB, 'Owed .6'));
    pageOwA.prksFlushWorkspacePersistence();
    assertEq('the failed save is stored for its workspace', pendingFor(owW).workspace.tabs[0].title, 'Owed .6');
    owB.on = function (k) { return k === PREFIX + owW; };
    pageOwB.prksScheduleWorkspacePersistence(titled(liveC, 'X .7'));
    pageOwB.prksFlushWorkspacePersistence();
    assertEq('another workspace\'s write keeps the obligation', pendingFor(owW).workspace.tabs[0].title, 'Owed .6');
    assertEq('the other workspace saves its own change', namedTitle(owX), 'X .7');
    assert('the owing tab may not leave while its save fails', !pageOwA.prksSetActiveNamedWorkspace(null));
    owA.on = null;
    owB.on = null;
    pageOwB.prksScheduleWorkspacePersistence(titled(liveC, 'X .8'));
    pageOwB.prksFlushWorkspacePersistence();
    assertEq('the other workspace saves its next change', namedTitle(owX), 'X .8');
    assertEq('the obligation survives the other workspace\'s writes', pendingFor(owW).workspace.tabs[0].title, 'Owed .6');
    assert('the first tab may leave', pageOwA.prksSetActiveNamedWorkspace(null));
    assertEq('the owed workspace keeps the owed layout', namedTitle(owW), 'Owed .6');
    assertEq('the settled obligation is removed', pendingFor(owW), null);

    /* Opening a workspace first saves the layout another tab owes it. */
    pageOwA.prksSetActiveNamedWorkspace(owW);
    pageOwB.prksSetActiveNamedWorkspace(owX);
    owA.on = function (k) { return k === PREFIX + owW; };
    pageOwA.prksScheduleWorkspacePersistence(titled(liveB, 'Owed .9'));
    pageOwA.prksFlushWorkspacePersistence();
    owB.on = function (k) { return k === PREFIX + owW; };
    assert('opening refuses while the owed layout cannot be saved', !pageOwB.prksSettleNamedWorkspace(owW));
    owA.on = null;
    owB.on = null;
    assert('opening settles once storage recovers', pageOwB.prksSettleNamedWorkspace(owW));
    assertEq('the workspace to open holds the owed layout', pageOwB.prksReadNamedWorkspace(owW).workspace.tabs[0].title, 'Owed .9');
    pageOwA.prksSetActiveNamedWorkspace(null);
    pageOwB.prksSetActiveNamedWorkspace(null);

    /* Saving this tab's layout never clears another layout's debt to the same workspace. */
    const sdA = { on: null };
    const pageSdA = failingPage(sdA);
    pageSdA.prksLoadWorkspaceSnapshot();
    pageSdA.prksSetActiveNamedWorkspace(owW);
    pageSdA.prksScheduleWorkspacePersistence(titled(liveB, 'Shared .5'));
    pageSdA.prksFlushWorkspacePersistence();
    const sdB = { on: null };
    const pageSdB = failingPage(sdB);
    pageSdB.prksLoadWorkspaceSnapshot();
    assertEq('both tabs link the workspace', pageSdB.prksActiveNamedWorkspaceId(), owW);
    let sdLive = titled(liveB, 'A .6');
    pageSdA.prksWorkspaceSnapshot = function () { return sdLive; };
    sdA.on = function (k) { return k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY; };
    pageSdA.prksScheduleWorkspacePersistence(sdLive);
    pageSdA.prksFlushWorkspacePersistence();
    sdB.on = function (k) { return k.indexOf(PREFIX) === 0; };
    pageSdB.prksScheduleWorkspacePersistence(titled(liveB, 'B .7'));
    pageSdB.prksFlushWorkspacePersistence();
    sdB.on = null;
    assertEq('the second tab\'s layout is owed', pendingFor(owW).workspace.tabs[0].title, 'B .7');
    assert('the first tab leaves after saving its layout', pageSdA.prksSetActiveNamedWorkspace(null));
    assertEq('the first tab saved its live layout', namedTitle(owW), 'A .6');
    assertEq('the second tab\'s obligation stays', pendingFor(owW).workspace.tabs[0].title, 'B .7');
    const pageSdC = page();
    const sdRestored = pageSdC.prksLoadWorkspaceSnapshot();
    assertEq('a new page links the owed layout', pageSdC.prksActiveNamedWorkspaceId(), owW);
    pageSdC.prksScheduleWorkspacePersistence(sdRestored);
    pageSdC.prksFlushWorkspacePersistence();
    assertEq('the new page saves the owed layout', namedTitle(owW), 'B .7');
    pageSdC.prksSetActiveNamedWorkspace(null);
    pageSdB.prksSetActiveNamedWorkspace(null);
    pageOwA.prksDeleteNamedWorkspace(owW);
    pageOwA.prksDeleteNamedWorkspace(owX);

    /* A cancelled switch keeps a damaged workspace linked under its archive count. */
    const pageCdA = page();
    pageCdA.prksLoadWorkspaceSnapshot();
    pageCdA.prksScheduleWorkspacePersistence(liveB);
    pageCdA.prksFlushWorkspacePersistence();
    const cdId = pageCdA.prksSaveNamedWorkspace('Damaged switch', liveB).workspace.id;
    assert('archive ok', pageCdA.prksSetNamedWorkspaceArchived(cdId, true).ok);
    assert('restore ok', pageCdA.prksSetNamedWorkspaceArchived(cdId, false).ok);
    assert('update ok', pageCdA.prksSaveNamedWorkspace('', liveB, { id: cdId }).ok);
    const cdReadable = store.getItem(PREFIX + cdId);
    store.setItem(PREFIX + cdId, '{broken');
    assertEq('the damaged workspace stays linked', pageCdA.prksActiveNamedWorkspaceId(), cdId);
    pageCdA.prksSetActiveNamedWorkspace(null);
    assert('the cancelled switch relinks', pageCdA.prksSetActiveNamedWorkspace(cdId, { restore: true }));
    assertEq('a cancelled switch keeps the damaged workspace linked', pageCdA.prksActiveNamedWorkspaceId(), cdId);
    assertEq('the damaged value is kept', store.getItem(PREFIX + cdId), '{broken');
    store.setItem(PREFIX + cdId, cdReadable);
    assertEq('the link keeps its archive count once the record reads', pageCdA.prksActiveNamedWorkspaceId(), cdId);
    pageCdA.prksDeleteNamedWorkspace(cdId);

    /* Archiving after a failed autosave write saves the live layout first, or refuses. */
    const pageArc = page();
    let arcFull = false;
    const arcStore = Object.create(store);
    arcStore.setItem = function (k, v) {
        if (arcFull) throw new Error('quota');
        return store.setItem(k, v);
    };
    pageArc.localStorage = arcStore;
    let arcLive = liveB;
    pageArc.prksWorkspaceSnapshot = function () { return arcLive; };
    pageArc.prksLoadWorkspaceSnapshot();
    pageArc.prksSetActiveNamedWorkspace(wsA);
    arcFull = true;
    arcLive = liveA;
    pageArc.prksScheduleWorkspacePersistence(liveA);
    pageArc.prksFlushWorkspacePersistence();
    assertEq('archive refuses while the live layout cannot be saved',
        pageArc.prksSetNamedWorkspaceArchived(wsA, true).error, 'write_failed');
    assertEq('a refused archive keeps the link', pageArc.prksActiveNamedWorkspaceId(), wsA);
    arcFull = false;
    assert('archive after recovery ok', pageArc.prksSetNamedWorkspaceArchived(wsA, true).ok);
    const archivedA = JSON.parse(store.getItem(PREFIX + wsA));
    assertEq('archive kept the live layout', archivedA.workspace.tabs[0].route, '#/folders');
    assertEq('archive after recovery unlinks', pageArc.prksActiveNamedWorkspaceId(), null);
    pageArc.prksSetNamedWorkspaceArchived(wsA, false);

    /* A layout that cannot persist drops the link, so a fresh fallback never writes into the workspace. */
    const aText = store.getItem(PREFIX + wsA);
    const pageLost = page();
    pageLost.prksLoadWorkspaceSnapshot();
    pageLost.prksSetActiveNamedWorkspace(wsA);
    const unknownRoute = JSON.parse(JSON.stringify(liveC));
    unknownRoute.tabs[0].route = '#/not-a-route';
    pageLost.prksScheduleWorkspacePersistence(unknownRoute);
    pageLost.prksFlushWorkspacePersistence();
    assertEq('an unpersistable layout removes the link', store.getItem(ACTIVE), null);
    const pageFallback = page();
    assertEq('a fallback start restores nothing', pageFallback.prksLoadWorkspaceSnapshot(), null);
    assertEq('a fallback start has no active workspace', pageFallback.prksActiveNamedWorkspaceId(), null);
    pageFallback.prksScheduleWorkspacePersistence(liveC);
    pageFallback.prksFlushWorkspacePersistence();
    assertEq('a fallback autosave leaves the workspace intact', store.getItem(PREFIX + wsA), aText);

    /* Archiving within the debounce window keeps the newest layout. */
    persist.prksScheduleWorkspacePersistence(liveB);
    persist.prksFlushWorkspacePersistence();
    const oneTab = persist.prksSaveNamedWorkspace('Pending', liveB);
    persist.prksScheduleWorkspacePersistence(liveA);
    const archivedPending = persist.prksSetNamedWorkspaceArchived(oneTab.workspace.id, true);
    assert('archive with pending autosave ok', archivedPending.ok);
    assertEq('archive keeps the pending layout',
        persist.prksReadNamedWorkspace(oneTab.workspace.id).workspace.tabs.length, 2);
    assertEq('archive with pending autosave unlinks', persist.prksActiveNamedWorkspaceId(), null);
    stopNamed();
    store.store = Object.create(null);
    persist.prksClearWorkspaceSnapshot();

    /* Recovery cases the model test reaches only rarely. Pages share one clock so attempt order is fixed. */
    let clock = 2e12;
    function timed(ctx) {
        ctx.prksTestClock = function () { return clock; };
        vm.runInContext('Date.now = function () { return prksTestClock(); };', ctx);
        return ctx;
    }
    function edited(ctx, title) {
        clock += 10;
        ctx.prksScheduleWorkspacePersistence(titled(liveA, title));
        ctx.prksFlushWorkspacePersistence();
    }
    function savedFrom(ctx, name, title) {
        edited(ctx, title);
        return ctx.prksSaveNamedWorkspace(name, titled(liveA, title)).workspace.id;
    }
    const pendingTitle = (id) => pendingFor(id) && pendingFor(id).workspace.tabs[0].title;

    const olderRule = { on: null };
    const newerRule = { on: null };
    const olderPage = timed(failingPage(olderRule));
    const wsRetry = savedFrom(olderPage, 'Retry order', 'base');
    const newerPage = timed(failingPage(newerRule));
    newerPage.prksLoadWorkspaceSnapshot();
    assertEq('a second page links the saved workspace', newerPage.prksActiveNamedWorkspaceId(), wsRetry);
    olderRule.on = newerRule.on = (k) => k === PREFIX + wsRetry;
    edited(olderPage, 'older');
    edited(newerPage, 'newer');
    clock += 10;
    olderPage.prksFlushWorkspacePersistence();
    assertEq('an older retry never replaces a newer stored change', pendingTitle(wsRetry), 'newer');
    olderRule.on = null;
    olderPage.prksFlushWorkspacePersistence();
    assertEq('the newest stored change wins once storage recovers', namedTitle(wsRetry), 'newer');

    store.store = Object.create(null);
    const memoryRule = { on: null };
    const memoryPage = timed(failingPage(memoryRule));
    const wsMemory = savedFrom(memoryPage, 'Memory only', 'stored');
    memoryRule.on = (k) => k === PREFIX + wsMemory || k.indexOf(PENDING) === 0;
    edited(memoryPage, 'only here');
    assertEq('no obligation is stored while its storage fails', pendingFor(wsMemory), null);
    memoryRule.on = (k) => k === PREFIX + wsMemory;
    memoryPage.prksFlushWorkspacePersistence();
    assertEq('a retry stores the change once obligation storage recovers', pendingTitle(wsMemory), 'only here');
    memoryRule.on = null;
    assert('another page settles the stored change', page().prksSettleNamedWorkspace(wsMemory));
    assertEq('the stored change outlives its page', namedTitle(wsMemory), 'only here');

    store.store = Object.create(null);
    const damageRule = { on: null };
    const damagePage = timed(failingPage(damageRule));
    const wsDamaged = savedFrom(damagePage, 'Damaged later', 'stored');
    damageRule.on = (k) => k === PREFIX + wsDamaged || k.indexOf(PENDING) === 0;
    edited(damagePage, 'owed before damage');
    const goodText = store.getItem(PREFIX + wsDamaged);
    store.setItem(PREFIX + wsDamaged, '{broken');
    damageRule.on = null;
    damagePage.prksFlushWorkspacePersistence();
    assertEq('a change owed to a damaged record is stored', pendingTitle(wsDamaged), 'owed before damage');
    assert('settling a damaged record reports nothing lost', page().prksSettleNamedWorkspace(wsDamaged));
    assertEq('settling never overwrites a damaged record', store.getItem(PREFIX + wsDamaged), '{broken');
    assertEq('settling a damaged record keeps the stored change', pendingTitle(wsDamaged), 'owed before damage');
    store.setItem(PREFIX + wsDamaged, goodText);
    assert('the repaired record settles', page().prksSettleNamedWorkspace(wsDamaged));
    assertEq('the repaired record takes the stored change', namedTitle(wsDamaged), 'owed before damage');

    store.store = Object.create(null);
    const heldPage = timed(page());
    const wsHeld = savedFrom(heldPage, 'Edited while damaged', 'held');
    const heldText = store.getItem(PREFIX + wsHeld);
    store.setItem(PREFIX + wsHeld, '{broken');
    edited(heldPage, 'while damaged');
    assertEq('a reload while the record is damaged does not link the changed layout', (function () {
        const reloaded = page();
        reloaded.prksLoadWorkspaceSnapshot();
        return reloaded.prksActiveNamedWorkspaceId();
    })(), null);
    store.setItem(PREFIX + wsHeld, heldText);
    const heldReload = page();
    assertEq('a reload restores the open layout', heldReload.prksLoadWorkspaceSnapshot().tabs[0].title, 'while damaged');
    assertEq('a reload never links a layout its damaged record could not take', heldReload.prksActiveNamedWorkspaceId(), null);

    store.store = Object.create(null);
    const generationRule = { on: null };
    const generationPage = timed(failingPage(generationRule));
    const wsGeneration = savedFrom(generationPage, 'Archived meanwhile', 'archived layout');
    /* The change reaches no other page: neither its obligation nor the link beside it is stored. */
    generationRule.on = (k) => k === PREFIX + wsGeneration || k.indexOf(PENDING) === 0 || k === ACTIVE;
    edited(generationPage, 'before archive');
    clock += 10;
    const archiver = timed(page());
    assert('another page archives', archiver.prksSetNamedWorkspaceArchived(wsGeneration, true).ok);
    assert('another page restores', archiver.prksSetNamedWorkspaceArchived(wsGeneration, false).ok);
    generationRule.on = null;
    generationPage.prksFlushWorkspacePersistence();
    assertEq('a restore never revives a change from before the archive', namedTitle(wsGeneration), 'archived layout');
    assertEq('a restore never relinks the page', generationPage.prksActiveNamedWorkspaceId(), null);

    store.store = Object.create(null);
    const owingRule = { on: null };
    const owingPage = timed(failingPage(owingRule));
    const wsOpened = savedFrom(owingPage, 'Opened elsewhere', 'base');
    owingRule.on = (k) => k === PREFIX + wsOpened;
    edited(owingPage, 'stored change');
    clock += 10;
    store.removeItem(persist.PRKS_ACTIVE_WORKSPACE_KEY);
    const openingPage = timed(page());
    openingPage.prksLoadWorkspaceSnapshot();
    openingPage.prksWorkspaceSnapshot = function () { return titled(liveA, 'base'); };
    assert('another page opens the workspace', openingPage.prksSetActiveNamedWorkspace(wsOpened));
    assertEq('opening a workspace keeps its record', namedTitle(wsOpened), 'base');
    assertEq('opening a workspace keeps another page\'s stored change', pendingTitle(wsOpened), 'stored change');
    assert('the opened workspace settles', openingPage.prksSettleNamedWorkspace(wsOpened));
    assertEq('the stored change wins over the opened layout', namedTitle(wsOpened), 'stored change');

    /* Attempts on a clock that stands still or goes back. */
    function editedAt(ctx, title) {
        ctx.prksScheduleWorkspacePersistence(titled(liveA, title));
        ctx.prksFlushWorkspacePersistence();
    }
    function sharedPair(name) {
        store.store = Object.create(null);
        const ruleA = { on: null };
        const ruleB = { on: null };
        const a = timed(failingPage(ruleA));
        const id = savedFrom(a, name, 'base');
        const b = timed(failingPage(ruleB));
        b.prksLoadWorkspaceSnapshot();
        return { a: a, b: b, ruleA: ruleA, ruleB: ruleB, id: id };
    }

    const still = sharedPair('Same millisecond');
    still.ruleA.on = still.ruleB.on = (k) => k === PREFIX + still.id;
    editedAt(still.a, 'second');
    const firstAt = pendingFor(still.id).at;
    editedAt(still.b, 'first');
    assert('a page that sees a stored change gives its own a later time', pendingFor(still.id).at > firstAt);
    still.ruleA.on = still.ruleB.on = null;
    still.a.prksFlushWorkspacePersistence();
    still.b.prksFlushWorkspacePersistence();
    assertEq('a later change in the same millisecond wins whatever the retry order', namedTitle(still.id), 'first');
    assert('both pages may leave once the newer change is saved',
        still.a.prksSetActiveNamedWorkspace(null) && still.b.prksSetActiveNamedWorkspace(null));

    const update = sharedPair('Update in the same millisecond');
    update.ruleA.on = (k) => k === PREFIX + update.id;
    editedAt(update.a, 'first');
    editedAt(update.a, 'second');
    assert('an explicit Update in the same millisecond is saved', update.b.prksSaveNamedWorkspace('', titled(liveA, 'updated'), { id: update.id }).ok);
    update.ruleA.on = null;
    update.a.prksFlushWorkspacePersistence();
    assertEq('an older failed change never replaces a later Update', namedTitle(update.id), 'updated');

    const vouched = sharedPair('Update after a vouched change');
    vouched.ruleA.on = (k) => k === PREFIX + vouched.id || k.indexOf(PENDING) === 0;
    editedAt(vouched.a, 'zz vouched');
    assert('an Update in the same millisecond as a change only the link vouches for is saved',
        vouched.b.prksSaveNamedWorkspace('', titled(liveA, 'aa updated'), { id: vouched.id }).ok);
    vouched.ruleA.on = null;
    vouched.a.prksFlushWorkspacePersistence();
    assertEq('the vouched change never replaces the later Update', namedTitle(vouched.id), 'aa updated');

    const outcomes = [true, false].map(function (aFirst) {
        const tie = sharedPair('Unseen changes');
        tie.ruleA.on = tie.ruleB.on = (k) => k === PREFIX + tie.id || k.indexOf(PENDING) === 0 || k === ACTIVE;
        editedAt(tie.a, 'from A');
        editedAt(tie.b, 'from B');
        tie.ruleA.on = tie.ruleB.on = null;
        (aFirst ? [tie.a, tie.b] : [tie.b, tie.a]).forEach((p) => p.prksFlushWorkspacePersistence());
        assert('pages that could not see each other may both leave once one change is saved',
            tie.a.prksSetActiveNamedWorkspace(null) && tie.b.prksSetActiveNamedWorkspace(null));
        return namedTitle(tie.id);
    });
    assertEq('changes no page could see are ordered the same whatever the retry order', outcomes[0], outcomes[1]);
    assertEq('of changes with one time, the later layout in the order wins', outcomes[0], 'from B');

    store.store = Object.create(null);
    const backRule = { on: null };
    const backPage = timed(failingPage(backRule));
    const wsBack = savedFrom(backPage, 'Clock back', 'base');
    const savedBack = JSON.parse(store.getItem(PREFIX + wsBack)).savedAt;
    clock -= 100000;
    backRule.on = (k) => k === PREFIX + wsBack;
    editedAt(backPage, 'first');
    backRule.on = null;
    editedAt(backPage, 'second');
    assertEq('a change after the clock went back is saved', namedTitle(wsBack), 'second');
    assert('its save time still increases', JSON.parse(store.getItem(PREFIX + wsBack)).savedAt > savedBack);
    assertEq('nothing is owed after the clock went back', pendingFor(wsBack), null);
    clock += 100000;

    const hinted = sharedPair('Vouched by the link');
    hinted.b.prksSetActiveNamedWorkspace(null);
    hinted.ruleA.on = (k) => k === PREFIX + hinted.id || k.indexOf(PENDING) === 0;
    edited(hinted.a, 'only beside the link');
    assertEq('the change is stored nowhere but the autosave and its link', pendingFor(hinted.id), null);
    assert('another page archives the workspace', hinted.b.prksSetNamedWorkspaceArchived(hinted.id, true).ok);
    assertEq('archiving takes the change the link vouches for', namedTitle(hinted.id), 'only beside the link');

    const openedHint = sharedPair('Opened beside the link');
    openedHint.b.prksSetActiveNamedWorkspace(null);
    openedHint.ruleA.on = (k) => k === PREFIX + openedHint.id || k.indexOf(PENDING) === 0;
    edited(openedHint.a, 'only beside the link');
    assert('opening settles the change the link vouches for', openedHint.b.prksSettleNamedWorkspace(openedHint.id));
    assertEq('the opened workspace holds that change', namedTitle(openedHint.id), 'only beside the link');

    store.store = Object.create(null);
    const pairRule = { on: null };
    const pairPage = timed(failingPage(pairRule));
    const wsPair = savedFrom(pairPage, 'Pair kept', 'A');
    pairRule.on = (k) => k === PREFIX + wsPair || k.indexOf(PENDING) === 0;
    edited(pairPage, 'B');
    pairRule.on = (k) => k === PREFIX + wsPair || k.indexOf(PENDING) === 0 || k === ACTIVE;
    edited(pairPage, 'C');
    const pairFresh = page();
    pairFresh.prksLoadWorkspaceSnapshot();
    assert('a fresh page settles the workspace', pairFresh.prksSettleNamedWorkspace(wsPair));
    assert('a change only in memory never replaces the stored pair that vouches for an earlier one', namedTitle(wsPair) !== 'A',
        namedTitle(wsPair));
    pairRule.on = null;
    pairPage.prksFlushWorkspacePersistence();
    assertEq('the page that owes the newer change saves it on retry', namedTitle(wsPair), 'C');

    store.store = Object.create(null);
    const supersedeRule = { on: null };
    const supersedePage = timed(failingPage(supersedeRule));
    const wsSupersede = savedFrom(supersedePage, 'Owed then damaged', 'A');
    const supersedeText = store.getItem(PREFIX + wsSupersede);
    supersedeRule.on = (k) => k === PREFIX + wsSupersede;
    edited(supersedePage, 'B');
    supersedeRule.on = null;
    store.setItem(PREFIX + wsSupersede, '{broken');
    edited(supersedePage, 'C');
    assertEq('a change while the record is damaged supersedes the owed one', pendingTitle(wsSupersede), 'C');
    assert('a page whose change to a damaged record is stored may leave', supersedePage.prksSetActiveNamedWorkspace(null));
    store.setItem(PREFIX + wsSupersede, supersedeText);
    assert('the repaired record settles', page().prksSettleNamedWorkspace(wsSupersede));
    assertEq('the repaired record takes the newest change', namedTitle(wsSupersede), 'C');

    const dupOwed = sharedPair('Copied while owed');
    dupOwed.b.prksSetActiveNamedWorkspace(null);
    dupOwed.ruleA.on = (k) => k === PREFIX + dupOwed.id;
    edited(dupOwed.a, 'owed');
    const dupCopy = dupOwed.b.prksDuplicateNamedWorkspace(dupOwed.id, 'Copy of owed');
    assert('a copy of a workspace with a stored change is made', dupCopy.ok);
    assertEq('the copy takes the stored change', namedTitle(dupCopy.workspace.id), 'owed');
    assertEq('the source takes the stored change first', namedTitle(dupOwed.id), 'owed');

    [false, true].forEach(function (stillFailing) {
        store.store = Object.create(null);
        const ruleA = { on: null };
        const pageA = timed(failingPage(ruleA));
        const wsW = savedFrom(pageA, 'Vouched only ' + stillFailing, 'W before');
        const pageB = timed(failingPage({ on: stillFailing ? (k) => k.indexOf(PENDING) === 0 : null }));
        pageB.prksLoadWorkspaceSnapshot();
        pageB.prksSetActiveNamedWorkspace(null);
        edited(pageB, 'X before');
        const wsX = pageB.prksSaveNamedWorkspace('Other ' + stillFailing, titled(liveA, 'X before')).workspace.id;
        edited(pageA, 'W before');
        ruleA.on = (k) => k === PREFIX + wsW || k.indexOf(PENDING) === 0;
        edited(pageA, 'W change');
        assertEq('the change to W is vouched for only by the shared pair', pendingFor(wsW), null);
        edited(pageB, 'X change');
        assertEq('another page still saves its own workspace', namedTitle(wsX), 'X change');
        /* Page A ends without another retry. */
        assert('a fresh page settles W', page().prksSettleNamedWorkspace(wsW));
        assertEq('replacing the shared pair never loses the change it vouched for' + (stillFailing ? ' while storage still fails' : ''),
            namedTitle(wsW), 'W change');
    });

    store.store = Object.create(null);
    const asideRule = { on: null };
    const asidePage = timed(failingPage(asideRule));
    const wsAside = savedFrom(asidePage, 'Changed while away', 'before switch');
    let asideLive = titled(liveA, 'before switch');
    asidePage.prksWorkspaceSnapshot = function () { return asideLive; };
    assert('a switch unlinks', asidePage.prksSetActiveNamedWorkspace(null));
    asideLive = titled(liveA, 'resized during leave check');
    edited(asidePage, 'resized during leave check');
    assert('the refused switch relinks', asidePage.prksSetActiveNamedWorkspace(wsAside, { restore: true }));
    assertEq('a change made while the switch waited is saved into the workspace', namedTitle(wsAside), 'resized during leave check');

    store.store = Object.create(null);
    const quietPage = timed(page());
    const wsQuiet = savedFrom(quietPage, 'Unchanged while away', 'before switch');
    quietPage.prksWorkspaceSnapshot = function () { return titled(liveA, 'before switch'); };
    assert('a switch unlinks', quietPage.prksSetActiveNamedWorkspace(null));
    clock += 10;
    assert('another page updates the workspace', timed(page()).prksSaveNamedWorkspace('', titled(liveA, 'other update'), { id: wsQuiet }).ok);
    assert('the refused switch relinks', quietPage.prksSetActiveNamedWorkspace(wsQuiet, { restore: true }));
    assertEq('an unchanged layout never replaces a newer update when a switch is refused', namedTitle(wsQuiet), 'other update');

    store.store = Object.create(null);
    const genOld = timed(page());
    const wsGen = savedFrom(genOld, 'Two generations', 'before archive');
    const genRule = { on: null };
    const genNew = timed(failingPage(genRule));
    genNew.prksLoadWorkspaceSnapshot();
    assert('another page archives', genNew.prksSetNamedWorkspaceArchived(wsGen, true).ok);
    assert('and restores', genNew.prksSetNamedWorkspaceArchived(wsGen, false).ok);
    genNew.prksWorkspaceSnapshot = function () { return titled(liveA, 'before archive'); };
    assert('the restored workspace is opened', genNew.prksSetActiveNamedWorkspace(wsGen));
    genRule.on = (k) => k === PREFIX + wsGen;
    edited(genNew, 'after restore');
    const genText = store.getItem(PREFIX + wsGen);
    store.setItem(PREFIX + wsGen, '{broken');
    edited(genOld, 'old generation');
    assertEq('a change from before the archive never replaces a stored change from after it', pendingTitle(wsGen), 'after restore');
    genRule.on = null;
    store.setItem(PREFIX + wsGen, genText);
    assert('the repaired record settles', page().prksSettleNamedWorkspace(wsGen));
    assertEq('the repaired record takes the change from after the restore', namedTitle(wsGen), 'after restore');

    const owner = sharedPair('Same layout updated');
    clock += 10;
    assert('another page updates with the same layout', owner.b.prksSaveNamedWorkspace('', titled(liveA, 'base'), { id: owner.id }).ok);
    assert('the older page unlinks', owner.a.prksSetActiveNamedWorkspace(null));
    assertEq('an older page never removes a newer link on the same layout', (function () {
        const fresh = page();
        fresh.prksLoadWorkspaceSnapshot();
        return fresh.prksActiveNamedWorkspaceId();
    })(), owner.id);

    [['record and autosave', (k, id) => k === PREFIX + id || k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY],
        ['autosave only', (k) => k === persist.PRKS_WORKSPACE_PERSISTENCE_KEY]].forEach(function ([label, fails]) {
        store.store = Object.create(null);
        const revertRule = { on: null };
        const revertPage = timed(failingPage(revertRule));
        const wsRevert = savedFrom(revertPage, 'Reverted', 'A');
        revertRule.on = (k) => fails(k, wsRevert);
        edited(revertPage, 'B');
        revertRule.on = null;
        edited(revertPage, 'A');
        assertEq('returning to the autosaved layout after failed ' + label + ' writes saves it', namedTitle(wsRevert), 'A');
        assertEq('returning to the autosaved layout after failed ' + label + ' writes leaves nothing owed', pendingFor(wsRevert), null);
        assert('the page may leave after the revert is saved', revertPage.prksSetActiveNamedWorkspace(null));
    });

    /* Another page stores a newer obligation while this page's write completes; the cleanup keeps it. */
    function racingPage(hook) {
        const ctx = page();
        const st = Object.create(store);
        st.setItem = function (k, v) {
            store.setItem(k, v);
            if (hook.on) hook.on(k);
        };

        ctx.localStorage = st;
        return timed(ctx);
    }
    function storeLater(id, title) {
        return function (k) {
            if (k !== PREFIX + id) return;
            const value = JSON.parse(store.getItem(k));
            store.setItem(PENDING + id, JSON.stringify({ version: 1, id: id, archives: value.archives || 0, at: value.savedAt + 5, workspace: titled(value.workspace, title) }));
        };
    }
    [['an autosave', (ctx, id) => edited(ctx, 'mine')],
        ['an Update', (ctx, id) => ctx.prksSaveNamedWorkspace('', titled(liveA, 'mine'), { id: id })]].forEach(function ([label, write]) {
        store.store = Object.create(null);
        const hook = { on: null };
        const racer = racingPage(hook);
        const wsRace = savedFrom(racer, 'Race ' + label, 'base');
        hook.on = storeLater(wsRace, 'theirs');
        clock += 10;
        write(racer, wsRace);
        hook.on = null;
        assertEq('a newer obligation stored during ' + label + ' survives its cleanup', pendingTitle(wsRace), 'theirs');
        assert('the newer obligation settles after ' + label, page().prksSettleNamedWorkspace(wsRace));
        assertEq('the record holds the newer obligation after ' + label, namedTitle(wsRace), 'theirs');
    });

    /* A record damaged while settlement reads it keeps what is owed to it, also when it reads again later. */
    [[2, Infinity], [3, Infinity], [2, 2], [3, 3]].forEach(function ([from, to]) {
        const label = from + (to === Infinity ? ' on' : ' only');
        store.store = Object.create(null);
        const owner = timed(failingPage({ on: null }));
        const wsTorn = savedFrom(owner, 'Torn read ' + label, 'base');
        clock += 10;
        const heldLayout = JSON.parse(store.getItem(PREFIX + wsTorn)).workspace;
        store.setItem(PENDING + wsTorn, JSON.stringify({ version: 1, id: wsTorn, archives: 0, at: clock, workspace: titled(heldLayout, 'owed') }));
        const reader = page();
        const st = Object.create(store);
        let reads = 0;
        st.getItem = function (k) {
            if (k === PREFIX + wsTorn && ++reads >= from && reads <= to) return '{broken';
            return store.getItem(k);
        };
        reader.localStorage = st;
        assert('settling reports nothing lost when the record is damaged from read ' + label, reader.prksSettleNamedWorkspace(wsTorn));
        assert('the obligation stays or is written when the record is damaged from read ' + label,
            pendingTitle(wsTorn) === 'owed' || namedTitle(wsTorn) === 'owed');
    });

    /* Settlement never removes a stored obligation the record does not owe: a newer one could replace it meanwhile. */
    store.store = Object.create(null);
    const lateOwner = timed(failingPage({ on: null }));
    const wsLate = savedFrom(lateOwner, 'Late obligation', 'base');
    const lateSaved = JSON.parse(store.getItem(PREFIX + wsLate));
    const latePending = (title, when) => JSON.stringify({ version: 1, id: wsLate, archives: 0, at: when, workspace: titled(lateSaved.workspace, title) });
    store.setItem(PENDING + wsLate, latePending('stale', lateSaved.savedAt - 5));
    const lateReader = page();
    const lateStore = Object.create(store);
    let pendingRemoved = false;
    lateStore.removeItem = function (k) {
        if (k === PENDING + wsLate) pendingRemoved = true;
        return store.removeItem(k);
    };
    lateReader.localStorage = lateStore;
    assert('settling with only a stale obligation succeeds', lateReader.prksSettleNamedWorkspace(wsLate));
    assert('settling never removes a stored obligation the record does not owe', !pendingRemoved);
    assertEq('a stale obligation never applies', namedTitle(wsLate), 'base');
    store.setItem(PENDING + wsLate, latePending('late', lateSaved.savedAt + 5));
    assert('a later obligation settles', page().prksSettleNamedWorkspace(wsLate));
    assertEq('the record holds the later obligation', namedTitle(wsLate), 'late');

    store.store = Object.create(null);
    persist.prksClearWorkspaceSnapshot();
    persist.prksScheduleWorkspacePersistence(liveB);
    persist.prksFlushWorkspacePersistence();
    const dupSource = persist.prksSaveNamedWorkspace('Copy source', liveB).workspace.id;
    persist.prksScheduleWorkspacePersistence(liveA);
    const dupResult = persist.prksDuplicateNamedWorkspace(dupSource, 'Copy');
    assertEq('a copy made within the debounce window takes the open layout',
        dupResult.ok && persist.prksReadNamedWorkspace(dupResult.workspace.id).workspace.tabs.length, liveA.tabs.length);
    stopNamed();
    store.store = Object.create(null);
    persist.prksClearWorkspaceSnapshot();

    const srcFiles = [
        'workspace-model.js',
        'workspace-tabs.js',
        'workspace-tree.js',
        'workspace-tiling.js',
        'workspace-split.js',
        'workspace-drag.js',
        'workspace-tab-menu.js',
        'tab-context.js',
    ];
    srcFiles.forEach(function (name) {
        const src = fs.readFileSync(path.join(rootDir, 'frontend/js', name), 'utf8');
        assert(name + ' has no localStorage', src.indexOf('localStorage') === -1);
        assert(name + ' has no sessionStorage', src.indexOf('sessionStorage') === -1);
        assert(name + ' has no indexedDB', src.indexOf('indexedDB') === -1);
    });
    const persistSrc = fs.readFileSync(path.join(rootDir, 'frontend/js/workspace-persistence.js'), 'utf8');
    assert('persistence module owns localStorage', persistSrc.indexOf('localStorage') !== -1);
    assert('persistence documents last-writer-wins', persistSrc.indexOf('last-writer-wins') !== -1);
    assert('persistence binds pagehide', persistSrc.indexOf('pagehide') !== -1);

    if (failed) {
        console.log(failed + ' failed, ' + passed + ' passed');
        process.exit(1);
    }
    console.log('All ' + passed + ' workspace persistence checks passed, 0 failed');
}

run().catch(function (err) {
    console.error(err);
    process.exit(1);
});
