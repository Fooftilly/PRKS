#!/usr/bin/env node
'use strict';

require('./lib/virtual_time.js').installVirtualTime();
const fs = require('fs');
const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.resolve(__dirname, '../..');

/* The unit gate runs this file with Node and does not install frontend-app
 * dependencies. A small document is enough for the Work-panel membership path. */
installMiniDocument([
    '<div id="modal-backdrop" class="hidden"></div>',
    '<div id="folder-modal" class="modal hidden">',
    '<input id="folder-title" />',
    '<p id="folder-title-error" class="hidden"></p>',
    '<textarea id="folder-description"></textarea>',
    '<input id="folder-parent-search" />',
    '<input id="folder-parent-id" />',
    '<div id="folder-parent-results" class="hidden"></div>',
    '<button id="save-folder-btn" type="button">Save Folder</button>',
    '</div>',
    '<div id="playlist-modal" class="modal hidden">',
    '<input id="playlist-title" />',
    '<textarea id="playlist-description"></textarea>',
    '<p id="playlist-error" class="hidden"></p>',
    '<button id="save-playlist-btn" type="button">Save</button>',
    '</div>',
    '<button id="save-work-btn" type="button">Save</button>',
    '<button id="save-role-btn" type="button">Create Link</button>',
    '<div id="panel-content"></div>',
    '<div id="main-host"></div><div id="side-host"></div>',
].join(''));

global.prksOfflineRuntimeSubscribe = function () { return function () {}; };
global.prksOfflineRuntimeState = function () { return 'online'; };

const syncListeners = [];
const tagWrites = [];
const outboxRows = [];
const coalesceFailures = [];
/* What the store resolves, when a case needs it (the real store resolves the
 * new operation, the existing one, or null for "no change"). */
const coalesceResults = [];
let onCoalesce = null;
global.prksSync = {
    subscribe: function (fn) {
        syncListeners.push(fn);
        return function () {
            const at = syncListeners.indexOf(fn);
            if (at !== -1) syncListeners.splice(at, 1);
        };
    },
    changed: function () {},
    store: {
        listOperations: async function () { return outboxRows.slice(); },
        coalesceWorkTag: async function () {
            const args = Array.prototype.slice.call(arguments);
            tagWrites.push(args);
            if (onCoalesce) onCoalesce(tagWrites.length);
            if (coalesceFailures.length) throw coalesceFailures.shift();
            if (coalesceResults.length) return coalesceResults.shift();
            /* The store's cancel: an opposite-direction draft that was never
             * sent is deleted rather than followed by a second operation. */
            const draft = outboxRows.findIndex(function (r) {
                return r.entity_id === args[0] && r.payload.tag_id === args[1] &&
                    r.status === 'pending' && !(r.attempt_count > 0) &&
                    (r.operation === 'ADD_WORK_TAG') !== args[2];
            });
            if (draft !== -1) outboxRows.splice(draft, 1);
        },
    },
};

let focusedId = 'main';
global.prksWorkspaceSnapshot = function () {
    return { focusedTabId: focusedId, mainTabId: 'main' };
};

function load(rel) {
    (0, eval)(fs.readFileSync(path.join(rootDir, rel), 'utf8'));
}

require(path.join(rootDir, 'frontend/js/i18n.js'));
global.prksOwnerResource = require(path.join(rootDir, 'frontend/js/owner-resource.js'));
global.prksSyncReconcile = require(path.join(rootDir, 'frontend/js/sync-reconcile.js'));
load('frontend/js/tab-context.js');
load('frontend/js/work-notes-state.js');
load('frontend/js/ui.js');
const apiSource = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');
(0, eval)(apiSource.slice(0, apiSource.indexOf('window.prksEscapeHtml')));
(0, eval)(apiSource.slice(
    apiSource.indexOf('function prksFolderSaveMessage'),
    apiSource.indexOf('async function createFolder'),
));
load('frontend/js/research-links.js');
load('frontend/js/components/folders.js');
load('frontend/js/components/playlists.js');
load('frontend/js/work-tag-editor.js');
load('frontend/js/folder-tag-editor.js');
const app = fs.readFileSync(path.join(rootDir, 'frontend/js/app.js'), 'utf8');
(0, eval)(app.slice(app.indexOf('function initForms()')));
initForms();

const folderWrites = [];
const playlistWrites = [];
const created = [];
let folderReads = 0;
let playlistReads = 0;
let folderGate = null;
let playlistGate = null;
let paints = 0;

global.fetchFolders = async function () { return []; };
global.fetchWorkDetails = async function (id) {
    return { id: id, title: 'fetched-' + id, tags: [] };
};
global.prksAcknowledgedWorkFolder = async function () {
    folderReads += 1;
    if (folderGate) await folderGate;
    return { folder_id: '', revision: 4 };
};
global.prksSetWorkFolderDurably = async function () {
    folderWrites.push(Array.prototype.slice.call(arguments));
};
global.prksAcknowledgedWorkPlaylist = async function () {
    playlistReads += 1;
    if (playlistGate) await playlistGate;
    return { playlist_id: '', revision: 4 };
};
global.prksSetWorkPlaylistDurably = async function () {
    playlistWrites.push(Array.prototype.slice.call(arguments));
};
global.createFolder = async function (title) {
    created.push({ kind: 'folder', title: String(title || '') });
    return 'folder-new';
};
global.createPlaylist = async function (title) {
    created.push({ kind: 'playlist', title: String(title || '') });
    return 'playlist-new';
};
global.updatePanelContent = function () { paints += 1; };
global.prksNavigate = function () { paints += 1; };
global.prksAlertMessage = async function () {};
global.prksEffectiveWorkTags = function (work) { return (work && work.tags) || []; };
global.renderWorkTagsChips = function () { return '<span id="legacy-tags">Alpha</span>'; };
const tagBase = { present: false, revision: 1 };
global.prksWorkTagBase = function () { return tagBase; };
global.prksOfflineDomainGeneration = function () { return 7; };

let passed = 0;
let failed = 0;
function assert(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || !detail ? '' : ' ' + detail));
}
function panel() { return document.getElementById('panel-content'); }
function focus(tabId) { focusedId = tabId; }
function ownPanel(ctx) {
    const node = panel();
    node.dataset.prksOwnerTabId = String(ctx.tabId);
    node.dataset.prksOwnerGeneration = String(ctx.generation);
}
function showWork(ctx, workId, extra) {
    const work = Object.assign({
        id: workId,
        title: workId,
        tags: [{ id: 't1', name: 'Alpha', color: '' }],
    }, extra || {});
    ctx.setEntity('work', work);
    const route = { name: 'work', params: { workId: workId } };
    ctx.route = route;
    ctx.lastResolvedRoute = route;
    return work;
}
function folderHtml() {
    return [
        '<button type="button" id="prks-work-folder-edit-btn">Edit</button>',
        '<a id="prks-work-folder-path"></a>',
        '<p id="prks-work-folder-status"></p>',
        '<input id="prks-work-folder-search" />',
        '<input id="prks-work-folder-id" />',
        '<div id="prks-work-folder-results"></div>',
        '<button type="button" id="prks-work-folder-set-btn">Set folder</button>',
        '<button type="button" id="prks-work-folder-clear-btn">Clear</button>',
        '<button type="button" id="prks-work-folder-new-btn">New...</button>',
    ].join('');
}
function playlistHtml() {
    return [
        '<button type="button" id="prks-work-playlist-edit-btn">Edit</button>',
        '<div id="prks-work-playlist-nav"></div>',
        '<p id="prks-work-playlist-status"></p>',
        '<input id="prks-work-playlist-search" />',
        '<input id="prks-work-playlist-id" />',
        '<div id="prks-work-playlist-results"></div>',
        '<button type="button" id="prks-work-playlist-set-btn">Set playlist</button>',
        '<button type="button" id="prks-work-playlist-clear-btn">Clear</button>',
        '<button type="button" id="prks-work-playlist-new-btn">New…</button>',
    ].join('');
}
function arm(kind) {
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    if (kind === 'folder') {
        folderReads = 0;
        folderGate = gate;
    } else {
        playlistReads = 0;
        playlistGate = gate;
    }
    return function () {
        release();
        if (kind === 'folder') folderGate = null;
        else playlistGate = null;
    };
}
async function until(pred, label) {
    for (let i = 0; i < 40; i += 1) {
        if (pred()) return;
        await new Promise(function (resolve) { setTimeout(resolve, 0); });
    }
    throw new Error('timed out waiting for ' + label);
}
async function settleAfterOwnerLeaves(geometry, main, side, release, saving) {
    let victim = main;
    if (geometry === 'secondary') {
        focus('side');
        ownPanel(side);
        victim = side;
    } else {
        main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
        showWork(main, 'work-b');
        ownPanel(main);
    }
    const snapshot = JSON.stringify(victim.getEntity('work'));
    release();
    await saving;
    return { snapshot: snapshot, victim: victim };
}
function resetCounts() {
    folderWrites.length = 0;
    playlistWrites.length = 0;
    created.length = 0;
    paints = 0;
}

async function mountFolder(ctx, work) {
    ctx.ui.workFolderEditing = true;
    panel().innerHTML = folderHtml();
    document.getElementById('prks-work-folder-path').textContent = work.folder_title || '';
    await mountFolderAttachControlsForWork(work, ctx);
}

async function mountPlaylist(ctx, work) {
    ctx.ui.workPlaylistEditing = true;
    panel().innerHTML = playlistHtml();
    await mountPlaylistAttachControls(work, ctx);
}

async function currentFolderPath() {
    focus('main');
    const ctx = prksMountTabContext('main', document.getElementById('main-host'));
    const work = showWork(ctx, 'work-a', { folder_id: 'south', folder_title: 'Marsh' });
    ownPanel(ctx);
    const original = global.fetchFolders;
    try {
        global.fetchFolders = async () => [
            { id: 'north', title: 'Marsh' },
            { id: 'survey', title: '<South>' },
            { id: 'south', title: 'Marsh', parent_id: 'survey' },
        ];
        await mountFolder(ctx, work);
        assert('the current path distinguishes duplicate names and preserves literal text',
            document.getElementById('prks-work-folder-path').textContent === '<South> → Marsh');
        ctx.ui.workFolderEditing = false;
        panel().innerHTML = renderFolderAttachControlsHtml(work, ctx);
        await mountFolderAttachControlsForWork(work, ctx);
        const summary = document.getElementById('prks-work-folder-current');
        assert('the closed card names the folder by its path without a hover title',
            summary.textContent === '<South> → Marsh' &&
            !/work-folder-read"[^>]*title=/.test(panel().innerHTML));
        global.fetchFolders = original;
        await mountFolder(ctx, work);
        assert('a missing catalog entry keeps the work folder title',
            document.getElementById('prks-work-folder-path').textContent === 'Marsh');
    } finally {
        global.fetchFolders = original;
        prksDestroyAllTabContexts();
    }
}

/* Offline, only the catalogue search needs a server. Clear and New... write a
 * durable decision, so they stay live. */
async function offlineCardsKeepDurableControls() {
    const runtimeState = global.prksOfflineRuntimeState;
    const originals = { fetchFolders: global.fetchFolders, fetchPlaylists: global.fetchPlaylists,
        fetchPlaylistDetails: global.fetchPlaylistDetails };
    let reads = 0;
    for (const name of Object.keys(originals)) global[name] = async function () { reads += 1; return []; };
    global.prksOfflineRuntimeState = function () { return 'offline'; };
    const disabled = kind => ['search', 'set-btn', 'clear-btn', 'new-btn']
        .filter(part => document.getElementById('prks-work-' + kind + '-' + part).disabled).join();
    try {
        focus('main');
        const ctx = prksMountTabContext('main', document.getElementById('main-host'));
        const work = showWork(ctx, 'work-a', { playlist_id: 'list-1' });
        ownPanel(ctx);
        await mountFolder(ctx, work);
        assert('an offline folder card disables only the search and Set', disabled('folder') === 'search,set-btn',
            disabled('folder'));
        await mountPlaylist(ctx, work);
        assert('an offline playlist card disables only the search and Set', disabled('playlist') === 'search,set-btn',
            disabled('playlist'));
        assert('an offline card starts no catalogue read', reads === 0, 'reads=' + reads);
    } finally {
        global.prksOfflineRuntimeState = runtimeState;
        Object.assign(global, originals);
        prksDestroyAllTabContexts();
    }
}

/* Home reads the browse caches that other pages filled. A read that filled
 * them would hide that those pages were never saved for offline use. */
async function homeGlanceOnlyPeeks() {
    const names = ['prksOfflinePeekList', 'prksOfflineBrowseFetch', 'prksOfflineWorksBrowseFetch',
        'prksOfflineRecentlyAddedFetch', 'prksRequest'];
    const originals = names.map(name => [name, global[name]]);
    const peeked = [];
    let fetched = 0;
    for (const name of names) global[name] = async function () { fetched += 1; return null; };
    global.prksOfflinePeekList = async function (key) {
        peeked.push(key);
        return key === 'recent:index' ? [{ id: 'W', title: 'Seen' }] : null;
    };
    try {
        const parts = await prksCollectFolderLibraryGlanceExtras({});
        assert('the glance shows a cached recent file', parts.some(part => part.text === 'Seen'));
        assert('the glance reads both browse caches',
            peeked.includes('recent:index') && peeked.includes('works-browse:index'), peeked.join());
        assert('the glance starts no fetch', fetched === 0, 'fetched=' + fetched);
    } finally {
        for (const [name, value] of originals) global[name] = value;
    }
}

async function deferredFolder(kind) {
    resetCounts();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    const work = showWork(main, 'work-a');
    ownPanel(main);
    await mountFolder(main, work);
    if (kind === 'set') document.getElementById('prks-work-folder-id').value = 'folder-1';
    const release = arm('folder');
    const button = document.getElementById(kind === 'set' ? 'prks-work-folder-set-btn' : 'prks-work-folder-clear-btn');
    const pending = button.onclick();
    await until(function () { return folderReads >= 1; }, 'folder base read');
    main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
    showWork(main, 'work-b');
    ownPanel(main);
    const snapshot = JSON.stringify(main.getEntity('work'));
    release();
    await pending;
    assert('folder ' + kind + ' does not call the durable setter after Work A is replaced',
        folderWrites.length === 0, 'writes=' + folderWrites.length);
    assert('folder ' + kind + ' does not mutate or repaint Work B',
        paints === 0 && JSON.stringify(main.getEntity('work')) === snapshot,
        'paints=' + paints);
    prksDestroyAllTabContexts();
}

async function deferredPlaylist(kind) {
    resetCounts();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    const work = showWork(main, 'work-a', { playlist_id: 'pl-1', playlist_title: 'Old' });
    ownPanel(main);
    await mountPlaylist(main, work);
    if (kind === 'set') document.getElementById('prks-work-playlist-id').value = 'pl-2';
    const release = arm('playlist');
    const button = document.getElementById(kind === 'set' ? 'prks-work-playlist-set-btn' : 'prks-work-playlist-clear-btn');
    const pending = button.onclick();
    await until(function () { return playlistReads >= 1; }, 'playlist base read');
    main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
    showWork(main, 'work-b');
    ownPanel(main);
    const snapshot = JSON.stringify(main.getEntity('work'));
    release();
    await pending;
    assert('playlist ' + kind + ' does not call the durable setter after Work A is replaced',
        playlistWrites.length === 0, 'writes=' + playlistWrites.length);
    assert('playlist ' + kind + ' does not mutate or repaint Work B',
        paints === 0 && JSON.stringify(main.getEntity('work')) === snapshot,
        'paints=' + paints);
    prksDestroyAllTabContexts();
}

async function newFolderDuringRead(geometry) {
    resetCounts();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    const side = geometry === 'secondary'
        ? prksMountTabContext('side', document.getElementById('side-host')) : null;
    const work = showWork(main, 'work-a');
    if (side) showWork(side, 'work-b');
    ownPanel(main);
    await mountFolder(main, work);
    document.getElementById('prks-work-folder-new-btn').onclick();
    const pendingAttach = global.__prksPendingWorkFolderAttach;
    assert('new folder records the opener tab, generation, and Work',
        pendingAttach && pendingAttach.workId === 'work-a' && pendingAttach.tabId === 'main' &&
        pendingAttach.generation === main.generation);
    document.getElementById('folder-title').value = 'Created folder';
    const release = arm('folder');
    const saving = document.getElementById('save-folder-btn').onclick();
    await until(function () { return folderReads >= 1; }, 'new folder base read');
    const settled = await settleAfterOwnerLeaves(geometry, main, side, release, saving);
    assert('new folder ' + geometry + ' still creates the folder',
        created.some(function (row) { return row.kind === 'folder'; }), JSON.stringify(created));
    assert('new folder ' + geometry + ' does not write membership for stale Work A',
        folderWrites.length === 0, 'writes=' + folderWrites.length);
    assert('new folder ' + geometry + ' does not mutate or repaint Work B',
        paints === 0 && JSON.stringify(settled.victim.getEntity('work')) === settled.snapshot,
        'paints=' + paints);
    prksDestroyAllTabContexts();
}

async function newPlaylistDuringRead(geometry) {
    resetCounts();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    const side = geometry === 'secondary'
        ? prksMountTabContext('side', document.getElementById('side-host')) : null;
    const work = showWork(main, 'work-a');
    if (side) showWork(side, 'work-b');
    ownPanel(main);
    await mountPlaylist(main, work);
    await document.getElementById('prks-work-playlist-new-btn').onclick();
    const pendingAttach = global.__prksPendingPlaylistAttach;
    assert('new playlist records the opener tab, generation, and Work',
        pendingAttach && pendingAttach.workId === 'work-a' && pendingAttach.tabId === 'main' &&
        pendingAttach.generation === main.generation);
    document.getElementById('playlist-title').value = 'Created playlist';
    const release = arm('playlist');
    const saving = document.getElementById('save-playlist-btn').onclick();
    await until(function () { return playlistReads >= 1; }, 'new playlist base read');
    const settled = await settleAfterOwnerLeaves(geometry, main, side, release, saving);
    assert('new playlist ' + geometry + ' still creates the playlist',
        created.some(function (row) { return row.kind === 'playlist'; }), JSON.stringify(created));
    assert('new playlist ' + geometry + ' does not write membership for stale Work A',
        playlistWrites.length === 0, 'writes=' + playlistWrites.length);
    assert('new playlist ' + geometry + ' does not mutate or repaint Work B',
        paints === 0 && JSON.stringify(settled.victim.getEntity('work')) === settled.snapshot,
        'paints=' + paints);
    prksDestroyAllTabContexts();
}

async function tagBridgeAndOwner() {
    resetCounts();
    tagWrites.length = 0;
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    main.ui.workDetailsMode = 'view';
    delete global.prksVueRefreshWorkPanelRead;
    panel().innerHTML = '<div id="work-tags-list"></div>';
    const before = syncListeners.length;
    prksMountWorkTags(main, 'work-a');
    await until(function () {
        const list = document.getElementById('work-tags-list');
        return !!(list && String(list.innerHTML).indexOf('legacy-tags') !== -1);
    }, 'legacy tag paint');
    assert('view mode paints the legacy tag list when the Vue bridge is unavailable',
        String(document.getElementById('work-tags-list').innerHTML).indexOf('legacy-tags') !== -1);

    global.prksVueRefreshWorkPanelRead = function () { return false; };
    panel().innerHTML = '<div id="work-tags-list">VUE-OWNED</div>';
    const listeners = syncListeners.slice(before);
    await Promise.all(listeners.map(function (fn) { return Promise.resolve(fn({})); }));
    const owned = document.getElementById('work-tags-list');
    assert('a false Vue refresh does not overwrite a Vue-owned tag target',
        owned && String(owned.innerHTML).indexOf('VUE-OWNED') !== -1 &&
        String(owned.innerHTML).indexOf('legacy-tags') === -1,
        owned && owned.innerHTML);

    const side = prksMountTabContext('side', document.getElementById('side-host'));
    showWork(side, 'work-b');
    const state = main.getResource('workTagEditor');
    state.options = { assigned: [], known_absent: {} };
    state.catalog = [{ id: 't1', name: 'Alpha' }];
    state.catalogGeneration = 7;
    let releasePrepare;
    state.preparing = new Promise(function (resolve) { releasePrepare = resolve; });
    focus('side');
    const edit = prksWorkTagEdit(main, 't1', true);
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    releasePrepare();
    await edit;
    assert('tag edit does not coalesce after the opener loses focus', tagWrites.length === 0,
        'writes=' + tagWrites.length);

    focus('main');
    ownPanel(main);
    state.preparing = null;
    await prksWorkTagEdit(main, 't1', true);
    assert('tag edit coalesces while the opener still owns the panel', tagWrites.length === 1,
        'writes=' + tagWrites.length);
    prksDestroyAllTabContexts();
}

function scopeBusy() {
    const error = new Error('This Tag change is syncing or needs resolution.');
    error.prksLocalStoreCode = 'scope_busy';
    return error;
}

/* The real projection: the base comes from the editor's options, so an ACK
 * only moves it through acceptAck. */
function optionsBase(options, tagId) {
    const row = options.assigned.find(function (t) { return t.tag_id === tagId; });
    return { present: !!row, revision: row ? row.relation_revision : (options.known_absent[tagId] || 0) };
}

function ackAdd(listeners, add) {
    listeners.forEach(function (fn) {
        try {
            fn({ operation: 'ADD_WORK_TAG', op: add, acknowledged: {
                work_id: 'work-a', tag_id: 't1', present: true, server_revision: 2,
                tag: { id: 't1', name: 'Alpha', color: null } } });
        } catch (_) {}
    });
}
function releaseAdd(add) {
    add.status = 'pending';
    add.attempt_count = 0;
}
function assertAcknowledgedRetry(outcome, t, retry, reads) {
    assert('remove after the ADD is ' + outcome + ' records against the acknowledged base',
        tagWrites.length === 2 && retry[0] === 'work-a' && retry[1] === 't1' &&
        retry[2] === false && retry[3] === true && retry[4] === 2,
        JSON.stringify(tagWrites));
    assert('remove after the ADD is ' + outcome + ' re-reads the base only without a local ACK',
        t.reads() === reads, 'reads=' + t.reads());
    assert('remove after the ADD is ' + outcome + ' leaves no error', !t.state.error,
        String(t.state.error));
}

/* How each case settles the in-flight ADD, and what the remove must then do. */
const IN_FLIGHT_OUTCOMES = {
    acknowledged: {
        settle: async function (t) { ackAdd(syncListeners.slice(t.before), t.add); outboxRows.length = 0; },
        check: function (t, retry) { assertAcknowledgedRetry('acknowledged', t, retry, 0); },
    },
    'other-tab': {
        /* Another tab's sender notifies only its own subscribers. */
        settle: async function () { outboxRows.length = 0; },
        check: function (t, retry) { assertAcknowledgedRetry('other-tab', t, retry, 1); },
    },
    'ack-during-read': {
        settle: async function () { outboxRows.length = 0; },
        check: function (t, retry) {
            assert('a base read overtaken by an ACK is read again, not published',
                t.reads() === 2 && tagWrites.length === 2 && retry[3] === true && retry[4] === 2,
                'reads=' + t.reads() + ' ' + JSON.stringify(tagWrites));
        },
    },
    released: {
        settle: async function (t) { releaseAdd(t.add); t.emit({}); },
        check: function (t, retry) {
            assert('remove after a released claim rewrites the draft against the unchanged base',
                t.reads() === 0 && tagWrites.length === 2 && retry[2] === false && retry[3] === false,
                'reads=' + t.reads() + ' ' + JSON.stringify(tagWrites));
            assert('remove after a released claim cancels the draft ADD', outboxRows.length === 0,
                JSON.stringify(outboxRows));
            assert('remove after a released claim leaves no error', !t.state.error, String(t.state.error));
        },
    },
    reclaimed: {
        /* Released, then claimed again before the retry lands: the retry is
         * refused once more and waits, within the same budget, for the ACK. */
        settle: async function (t) {
            releaseAdd(t.add);
            coalesceFailures.push(scopeBusy());
            onCoalesce = function (n) { if (n === 2) { t.add.status = 'syncing'; t.add.attempt_count = 1; } };
            t.emit({});
            await until(function () { return tagWrites.length === 2 && syncListeners.length > t.mounted; },
                'the reclaimed retry waits again');
            onCoalesce = null;
            ackAdd(syncListeners.slice(t.before), t.add);
            outboxRows.length = 0;
        },
        check: function (t) {
            const last = tagWrites[2] || [];
            assert('a retry refused again keeps waiting and records against the acknowledged base',
                tagWrites.length === 3 && last[2] === false && last[3] === true && last[4] === 2 && !t.state.error,
                JSON.stringify(tagWrites) + ' ' + String(t.state.error));
        },
    },
    conflict: {
        settle: async function (t) { t.add.status = 'conflict'; t.emit({}); },
        check: function (t) {
            assert('remove after the ADD conflicts does not retry', tagWrites.length === 1,
                JSON.stringify(tagWrites));
            assert('remove after the ADD conflicts reports the failure', !!t.state.error,
                String(t.state.error));
        },
    },
    closed: {
        settle: async function () { prksDestroyAllTabContexts(); },
        check: function (t) {
            assert('closing the editor removes the wait\'s sync listener',
                syncListeners.length === t.before, 'listeners=' + syncListeners.length + ' before=' + t.before);
            assert('closing the editor ends the wait without a retry',
                tagWrites.length === 1 && Date.now() - t.started < 2000,
                'writes=' + tagWrites.length + ' ms=' + (Date.now() - t.started));
        },
    },
};

/* The panel painted while the ADD was still a rewritable draft, so the chip's
 * remove stayed enabled; the send then claimed the ADD. The remove waits for
 * that ADD to leave the wire and records against the base it produced,
 * instead of failing the click (the manage-tags add/remove E2E flake).
 *
 * acknowledged: the ACK reaches this editor's own subscriber (acceptAck).
 * other-tab:    another tab sends it; the row vanishes with no event here at
 *               all, so the wait finds it by polling and re-reads the base.
 * released:     the claim goes back to an editable draft; the retry cancels it
 *               against the unchanged base, with no re-read.
 * conflict:     the ADD conflicts; the original failure stands.
 * closed:       the editor closes mid-wait; the poll stops, nothing is retried.
 * reclaimed:    sync claims it again before the retry; the retry waits again.
 * ack-during-read: another ACK lands mid-read; the stale read is not used. */
async function tagRemoveWaitsForInFlightAdd(outcome) {
    resetCounts();
    tagWrites.length = 0;
    outboxRows.length = 0;
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a', { tags: [] });
    ownPanel(main);
    main.ui.workDetailsMode = 'view';
    global.prksVueRefreshWorkPanelRead = function () { return true; };
    global.prksWorkTagBase = optionsBase;
    let optionReads = 0;
    global.prksReadWorkTagOptions = async function (workId) {
        optionReads += 1;
        if (outcome === 'ack-during-read' && optionReads === 1) {
            /* Another Tag's ACK lands while this read is in flight: the
             * snapshot predates it and must not replace state.options. */
            syncListeners.slice(before).forEach(function (fn) {
                try {
                    fn({ operation: 'ADD_WORK_TAG', op: { op_id: 'op-other' }, acknowledged: {
                        work_id: 'work-a', tag_id: 't2', present: true, server_revision: 5,
                        tag: { id: 't2', name: 'Beta', color: null } } });
                } catch (_) {}
            });
            return { value: { work_id: workId, assigned: [], known_absent: {} } };
        }
        return { value: { work_id: workId, assigned: [{ tag_id: 't1', relation_revision: 2 }], known_absent: {} } };
    };
    panel().innerHTML = '<div id="work-tags-list"></div>';
    const before = syncListeners.length;
    prksMountWorkTags(main, 'work-a');
    const state = main.getResource('workTagEditor');
    state.options = { work_id: 'work-a', assigned: [], known_absent: {} };
    state.catalog = [{ id: 't1', name: 'Alpha' }];
    state.catalogGeneration = 7;
    state.preparing = null;
    const add = { op_id: 'op-add', entity_type: 'work', entity_id: 'work-a',
        operation: 'ADD_WORK_TAG', payload: { tag_id: 't1' }, status: 'syncing', attempt_count: 1, base_revision: 0 };
    outboxRows.push(add);
    coalesceFailures.push(scopeBusy());
    const mounted = syncListeners.length;
    const edit = prksWorkTagEdit(main, 't1', false);
    await until(function () { return syncListeners.length > mounted && tagWrites.length === 1; },
        'remove waits on the in-flight ADD (' + outcome + ')');
    assert('remove (' + outcome + ') does not retry while the ADD is still on the wire',
        tagWrites.length === 1, 'writes=' + tagWrites.length);
    const everyone = syncListeners.slice(before);
    function emit(event) { everyone.forEach(function (fn) { try { fn(event); } catch (_) {} }); }
    const t = { add: add, emit: emit, state: state, mounted: mounted, before: before,
        reads: function () { return optionReads; } };
    await IN_FLIGHT_OUTCOMES[outcome].settle(t);
    t.started = Date.now();
    await edit;
    IN_FLIGHT_OUTCOMES[outcome].check(t, tagWrites[1] || []);
    outboxRows.length = 0;
    global.prksWorkTagBase = function () { return tagBase; };
    delete global.prksReadWorkTagOptions;
    prksDestroyAllTabContexts();
}

/* A chip whose change is only on the wire stays clickable: edit() waits for
 * it to land. Disabling it for the send swallowed a click already on its way
 * (a disabled button dispatches no click). Conflicts and scheduled retries
 * still wait on something else, so they stay disabled. */
async function tagChipBlockedOnlyWhileWaiting() {
    resetCounts();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    main.ui.workDetailsMode = 'view';
    delete global.prksVueRefreshWorkPanelRead;
    const chips = global.renderWorkTagsChips;
    global.renderWorkTagsChips = function () {
        return ['t1', 't2', 't3', 't4'].map(function (id) {
            return '<button type="button" class="work-tag-remove" data-tag-id="' + id + '">x</button>';
        }).join('');
    };
    function op(tagId, status, attempts) {
        return { op_id: 'op-' + tagId, entity_type: 'work', entity_id: 'work-a', operation: 'ADD_WORK_TAG',
            payload: { tag_id: tagId }, status: status, attempt_count: attempts };
    }
    outboxRows.push(op('t1', 'syncing', 1), op('t2', 'pending', 0), op('t3', 'pending', 1), op('t4', 'conflict', 1));
    panel().innerHTML = '<div id="work-tags-list"></div>';
    const before = syncListeners.length;
    prksMountWorkTags(main, 'work-a');
    main.getResource('workTagEditor').options = { work_id: 'work-a', assigned: [], known_absent: {} };
    await Promise.all(syncListeners.slice(before).map(function (fn) { return Promise.resolve(fn({})); }));
    await until(function () {
        const b = document.getElementById('work-tags-list').querySelector('[data-tag-id="t4"]');
        return !!(b && b.disabled);
    }, 'chip paint');
    function disabled(id) {
        return document.getElementById('work-tags-list').querySelector('[data-tag-id="' + id + '"]').disabled;
    }
    assert('a chip whose change is syncing stays enabled', disabled('t1') === false);
    assert('a chip with a never-sent draft stays enabled', disabled('t2') === false);
    assert('a chip waiting for a scheduled retry is disabled', disabled('t3') === true);
    assert('a chip in conflict is disabled', disabled('t4') === true);
    outboxRows.length = 0;
    global.renderWorkTagsChips = chips;
    prksDestroyAllTabContexts();
}

/* Another tab's sender settled and retired the ADD this panel painted as
 * syncing. No ACK reaches this tab, so its options and Work entity still say
 * "absent". The store then finds no row and a remove measured against that
 * stale base is a no-op ('click'); the next paint must not show the pre-ACK
 * relationship either ('paint'). Both re-read the server's base once. */
async function tagSettledInAnotherTab(path) {
    resetCounts();
    tagWrites.length = 0;
    outboxRows.length = 0;
    coalesceResults.length = 0;
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a', { tags: [{ id: 't2', name: 'Beta', color: '' }] });
    ownPanel(main);
    main.ui.workDetailsMode = 'view';
    global.prksVueRefreshWorkPanelRead = function () { return true; };
    global.prksWorkTagBase = optionsBase;
    let optionReads = 0;
    global.prksReadWorkTagOptions = async function (workId) {
        optionReads += 1;
        /* t2 also changed in the other tab, through a row this panel never
         * saw: its base must not run ahead of the t2 chip still shown. */
        return { value: { work_id: workId, assigned: [{ tag_id: 't1', relation_revision: 2 }],
            known_absent: { t2: 4 } } };
    };
    panel().innerHTML = '<div id="work-tags-list"></div>';
    const before = syncListeners.length;
    prksMountWorkTags(main, 'work-a');
    const state = main.getResource('workTagEditor');
    await until(function () { return state.paintVersion >= 1; }, 'first paint');
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    state.options = { work_id: 'work-a', assigned: [{ tag_id: 't2', relation_revision: 3 }], known_absent: {} };
    state.catalog = [{ id: 't1', name: 'Alpha' }];
    state.catalogGeneration = 7;
    state.preparing = null;
    function t2Unchanged() {
        const b = optionsBase(state.options, 't2');
        return b.present === true && b.revision === 3;
    }
    /* What the panel last painted: the ADD on the wire. It is gone now. */
    state.operations = [{ op_id: 'op-add', entity_type: 'work', entity_id: 'work-a',
        operation: 'ADD_WORK_TAG', payload: { tag_id: 't1' }, status: 'syncing', attempt_count: 1,
        base_revision: 0, local_context: { tag: { id: 't1', name: 'Alpha', color: null } } }];
    function hasAlpha() { return main.getEntity('work').tags.some(function (t) { return t.id === 't1'; }); }
    if (path === 'click') {
        coalesceResults.push(null);
        await prksWorkTagEdit(main, 't1', false);
        const retry = tagWrites[1] || [];
        assert('a remove that was a no-op against the stale base is re-read once',
            optionReads === 1 && tagWrites.length === 2, 'reads=' + optionReads + ' ' + JSON.stringify(tagWrites));
        assert('the retried remove is recorded against the base the other tab produced',
            retry[2] === false && retry[3] === true && retry[4] === 2, JSON.stringify(retry));
        assert('the Work takes the other tab\'s ACK', hasAlpha());
        assert('the retried remove leaves no error', !state.error, String(state.error));
        assert('the re-read moves only this Tag\'s base', t2Unchanged(), JSON.stringify(state.options));
        await prksWorkTagEdit(main, 't2', false);
        const other = tagWrites[2] || [];
        assert('removing the other Tag is measured against the base its chip shows',
            other[1] === 't2' && other[2] === false && other[3] === true && other[4] === 3, JSON.stringify(tagWrites));
    } else {
        await Promise.all(syncListeners.slice(before).map(function (fn) { return Promise.resolve(fn({})); }));
        await until(function () { return optionReads === 1 && state.operations.length === 0; }, 'adopting paint');
        assert('a paint adopts a change another tab settled', hasAlpha() &&
            optionsBase(state.options, 't1').revision === 2, JSON.stringify(state.options));
        await Promise.all(syncListeners.slice(before).map(function (fn) { return Promise.resolve(fn({})); }));
        await new Promise(function (resolve) { setTimeout(resolve, 0); });
        assert('an adopted change is read only once', optionReads === 1, 'reads=' + optionReads);
        assert('adopting moves only this Tag\'s base', t2Unchanged(), JSON.stringify(state.options));
    }
    outboxRows.length = 0;
    coalesceResults.length = 0;
    global.prksWorkTagBase = function () { return tagBase; };
    delete global.prksReadWorkTagOptions;
    prksDestroyAllTabContexts();
}

async function tagPickerBindingFollowsPanel() {
    const bound = [];
    let released = 0;
    const realBind = global.prksBindComboboxKeys;
    global.prksBindComboboxKeys = function (input) {
        bound.push(input);
        return function () { released += 1; };
    };
    const picker = '<input id="work-tag-search" /><div id="work-tag-search-results"></div>' +
        '<div id="work-tags-list"></div>';
    try {
        focus('main');
        const main = prksMountTabContext('main', document.getElementById('main-host'));
        showWork(main, 'work-a');
        ownPanel(main);
        main.ui.workDetailsMode = 'tags';
        panel().innerHTML = picker;
        prksMountWorkTags(main, 'work-a');
        const state = main.getResource('workTagEditor');
        assert('the Tags panel binds the picker keys once', bound.length === 1 && released === 0,
            'bound=' + bound.length + ' released=' + released);

        main.ui.workDetailsMode = 'metadata';
        panel().innerHTML = '<div id="work-metadata-editor"></div>';
        prksMountWorkTags(main, 'work-a');
        assert('a panel without the picker releases the previous binding', released === 1,
            'released=' + released);
        assert('releasing the picker keeps the tag resource', main.getResource('workTagEditor') === state);

        main.ui.workDetailsMode = 'tags';
        panel().innerHTML = picker;
        prksMountWorkTags(main, 'work-a');
        const side = prksMountTabContext('side', document.getElementById('side-host'));
        showWork(side, 'work-b');
        focus('side');
        prksPrepareRightPanelReplace(side);
        assert('a new panel owner releases the previous binding', bound.length === 2 && released === 2,
            'bound=' + bound.length + ' released=' + released);
        assert('a panel owner change keeps the old owner\'s tag resource',
            main.getResource('workTagEditor') === state);
        prksPrepareRightPanelReplace(side);
        assert('a released binding is not released twice', released === 2, 'released=' + released);
    } finally {
        global.prksBindComboboxKeys = realBind;
        prksDestroyAllTabContexts();
    }
}

async function folderTagPickerBindingFollowsPanel() {
    const bound = [];
    let released = 0;
    const realBind = global.prksBindComboboxKeys;
    global.prksBindComboboxKeys = function (input) {
        bound.push(input);
        return function () { released += 1; };
    };
    try {
        focus('main');
        const main = prksMountTabContext('main', document.getElementById('main-host'));
        main.setEntity('folder', { id: 'folder-a', title: 'Folder A', tags: [] });
        ownPanel(main);
        panel().innerHTML = '<input id="folder-tag-search" /><div id="folder-tag-search-results"></div>';
        prksMountFolderTags(main, 'folder-a');
        const state = main.getResource('folderTagEditor');
        assert('the folder panel binds the tag picker keys once', bound.length === 1 && released === 0,
            'bound=' + bound.length + ' released=' + released);
        const side = prksMountTabContext('side', document.getElementById('side-host'));
        focus('side');
        prksPrepareRightPanelReplace(side);
        assert('a new panel owner releases the folder picker binding', released === 1, 'released=' + released);
        assert('a panel owner change keeps the folder tag resource', main.getResource('folderTagEditor') === state);
    } finally {
        global.prksBindComboboxKeys = realBind;
        prksDestroyAllTabContexts();
    }
}

async function main() {
    try {
        await currentFolderPath();
        await offlineCardsKeepDurableControls();
        await homeGlanceOnlyPeeks();
        await deferredFolder('set');
        await deferredFolder('clear');
        await deferredPlaylist('set');
        await deferredPlaylist('clear');
        await newFolderDuringRead('replaced');
        await newFolderDuringRead('secondary');
        await newPlaylistDuringRead('replaced');
        await newPlaylistDuringRead('secondary');
        await tagBridgeAndOwner();
        await tagPickerBindingFollowsPanel();
        await folderTagPickerBindingFollowsPanel();
        await tagChipBlockedOnlyWhileWaiting();
        await tagRemoveWaitsForInFlightAdd('acknowledged');
        await tagRemoveWaitsForInFlightAdd('other-tab');
        await tagRemoveWaitsForInFlightAdd('released');
        await tagRemoveWaitsForInFlightAdd('conflict');
        await tagRemoveWaitsForInFlightAdd('closed');
        await tagRemoveWaitsForInFlightAdd('reclaimed');
        await tagRemoveWaitsForInFlightAdd('ack-during-read');
        await tagSettledInAnotherTab('click');
        await tagSettledInAnotherTab('paint');
    } catch (error) {
        failed += 1;
        console.log('FAIL  runtime exception ' + (error && error.stack || error));
    }
    console.log(passed + ' checks passed, ' + failed + ' failed');
    if (failed) process.exit(1);
}

main().catch(function (error) {
    console.log('FAIL  runtime exception ' + (error && error.stack || error));
    process.exit(1);
});
