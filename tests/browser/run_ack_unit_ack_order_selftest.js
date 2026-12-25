'use strict';
/* #1681: an ACK reconciles every cache entry it touches as one unit. Tabs
 * share one cache. A failed attempt writes nothing, and the retry finishes
 * every entry before the operation retires. A read another tab stores while
 * the handler runs is kept, with the ACK applied on top. A superseded ACK
 * does not leave a body that a newer revision would vouch for. Each case
 * checks the stored values and revisions, whether the operation retires,
 * and what a fresh tab reads offline. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { afterCacheCall, hookCache } = require('./lib/cache_faults.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
require('../../frontend/js/folder-state.js');
require('../../frontend/js/playlist-state.js');
require('../../frontend/js/position-state.js');
require('../../frontend/js/person-group-state.js');
require('../../frontend/js/folder-tag-state.js');
['argument', 'concept', 'tag-vocabulary', 'work-metadata', 'person-metadata', 'work-role', 'work-tag',
    'pdf-annotation', 'person', 'work-lifecycle', 'work-notes', 'work-open', 'work-source']
    .forEach(name => require('../../frontend/js/' + name + '-state.js'));
const readOrder = require('./lib/read_order.js');

const FOLDER = 'F-1';
const FOLDERS = 'folders:index';
const root = globalThis;

/** Tabs of one browser over one cache. */
function browser() {
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    const tab = () => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: readOrder.syncOrder,
            prksRequest: async () => { throw new TypeError('Failed to fetch'); } });
        return { cache, offline };
    };
    return { tab, indexedDB };
}

/* A server answer as readThroughEntity stores it: its mark is taken before the request. */
async function storeRead(tab, kind, id, value) {
    const mark = await tab.offline.readMark();
    return tab.cache.putEntity(kind, id, value, '', readOrder.watermark(), mark);
}

async function storeListRead(tab, key, value) {
    const mark = await tab.offline.readMark();
    return tab.cache.putList(key, value, '', readOrder.watermark(), mark);
}

const folderState = revision => {
    const state = root.prksNewFolderState(FOLDER);
    state.fields.private_notes = { revision };
    return state;
};
const folderBody = private_notes => ({ id: FOLDER, title: 'Folder', private_notes });
const remindersAck = revision => ({ code: 'ACKNOWLEDGED', folder_id: FOLDER, field: 'private_notes',
    server_revision: revision, changed: true });

async function offlineValue(world, kind, id) {
    const fresh = world.tab();
    const read = await fresh.offline.readThroughEntity(kind, id, '/api/test/' + id,
        { preferCacheWhenOffline: true }).catch(() => null);
    return read && read.source === 'cache' ? read.value : null;
}

/* The Folder state, row and detail are patched together. When the detail
 * write fails, neither the state nor the row moves, so no reader pairs the
 * new revision with the old text, and the retry patches all three. */
async function aFailedAttemptWritesNothing() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeRead(a, 'folder-state', FOLDER, folderState(0));
    await storeRead(a, 'folder', FOLDER, folderBody('old'));
    await storeListRead(a, FOLDERS, [folderBody('old')]);
    const op = readOrder.operation({ payload: { field: 'private_notes', value: 'mine' } });
    let failed = 0;
    const unhook = hookCache(a.cache, 'putEntity', ([kind]) => {
        if (kind !== 'folder') return undefined;
        failed += 1;
        return false;
    });
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), false, 'the operation stays queued');
    unhook();
    assert.ok(failed > 0, 'the detail write was attempted');
    assert.equal((await a.cache.getEntity('folder-state', FOLDER)).value.fields.private_notes.revision, 0,
        'the revision does not move without the text');
    assert.equal((await a.cache.getList(FOLDERS)).value[0].private_notes, 'old', 'nor does the hierarchy row');
    assert.equal((await a.cache.getEntity('folder', FOLDER)).value.private_notes, 'old');
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), true, 'the retry retires');
    assert.equal((await a.cache.getEntity('folder', FOLDER)).value.private_notes, 'mine');
    assert.equal((await a.cache.getList(FOLDERS)).value[0].private_notes, 'mine');
    assert.equal((await a.cache.getEntity('folder-state', FOLDER)).value.fields.private_notes.revision, 1);
    assert.equal((await offlineValue(world, 'folder', FOLDER)).private_notes, 'mine',
        'a fresh tab offline reads the acknowledged text');
}

/* As above, but IndexedDB aborts the unit's transaction after its requests
 * succeeded. */
async function anAbortedUnitWritesNothing() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeRead(a, 'folder-state', FOLDER, folderState(0));
    await storeRead(a, 'folder', FOLDER, folderBody('old'));
    await storeListRead(a, FOLDERS, [folderBody('old')]);
    const lists = world.indexedDB.__databases.get('prks-offline-v2:test')._stores.get('lists');
    const op = readOrder.operation({ payload: { field: 'private_notes', value: 'mine' } });
    lists.failCommit = true;
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), false, 'the operation stays queued');
    lists.failCommit = false;
    assert.equal((await a.cache.getEntity('folder-state', FOLDER)).value.fields.private_notes.revision, 0);
    assert.equal((await a.cache.getList(FOLDERS)).value[0].private_notes, 'old');
    assert.equal((await a.cache.getEntity('folder', FOLDER)).value.private_notes, 'old');
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), true, 'the retry retires');
    assert.equal((await a.cache.getEntity('folder', FOLDER)).value.private_notes, 'mine');
    assert.equal((await a.cache.getList(FOLDERS)).value[0].private_notes, 'mine');
    assert.equal((await a.cache.getEntity('folder-state', FOLDER)).value.fields.private_notes.revision, 1);
}

/* Another tab stores a read of the detail while the ACK handler runs. The
 * read began before the operation, so the ACK applies to it. The handler
 * runs again on that read: its other change stays and the ACK is applied on
 * top of it, never on the value the handler read first. */
async function aReadStoredMeanwhileIsKept() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'folder-state', FOLDER, folderState(0));
    await storeRead(a, 'folder', FOLDER, folderBody('old'));
    const mark = await b.offline.readMark();
    const order = readOrder.watermark();
    const op = readOrder.operation({ payload: { field: 'private_notes', value: 'mine' } });
    let between = () => b.cache.putEntity('folder', FOLDER, Object.assign(folderBody('old'), { title: 'Renamed' }),
        '', order, mark);
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'folder' || !write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), true);
    unhook();
    const held = (await a.cache.getEntity('folder', FOLDER)).value;
    assert.deepEqual([held.title, held.private_notes], ['Renamed', 'mine'],
        'the read stored meanwhile is kept, with the ACK applied');
    const offline = await offlineValue(world, 'folder', FOLDER);
    assert.deepEqual([offline.title, offline.private_notes], ['Renamed', 'mine'], 'a fresh tab offline reads both');
    assert.equal((await a.cache.getEntity('folder-state', FOLDER)).value.fields.private_notes.revision, 1);
}

/* 4816143489: the ACK's first attempt fails. Another tab then stores the
 * state at a newer revision, and an older GET stores the old body. The retry
 * finds the ACK superseded. It MUST NOT retire with the old body cached: a
 * Reminders editor would pair it with the newer revision and overwrite the
 * newer text. */
async function aSupersededRetryDropsAnUnpairedBody() {
    readOrder.install();
    const world = browser();
    const [a, b, c] = [world.tab(), world.tab(), world.tab()];
    await storeRead(a, 'folder-state', FOLDER, folderState(0));
    const olderGet = await c.offline.readMark();
    const op = readOrder.operation({ payload: { field: 'private_notes', value: 'mine' } });
    const unhook = hookCache(a.cache, 'putEntity', ([kind]) => (kind === 'folder-state' ? false : undefined));
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), false);
    unhook();
    await storeRead(b, 'folder-state', FOLDER, folderState(2));
    assert.equal(await c.cache.putEntity('folder', FOLDER, folderBody('old'), '', readOrder.watermark(), olderGet),
        true);
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), true, 'the superseded ACK retires');
    assert.equal((await a.cache.getEntity('folder-state', FOLDER)).value.fields.private_notes.revision, 2,
        'the newer revision stays');
    assert.equal(await a.cache.getEntity('folder', FOLDER), null, 'the body it cannot vouch for is gone');
    assert.equal(await offlineValue(world, 'folder', FOLDER), null, 'a fresh tab offline does not read it');
    /* A body read after the newer state is kept. */
    await storeRead(b, 'folder', FOLDER, folderBody('newer'));
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), op), true);
    assert.equal((await a.cache.getEntity('folder', FOLDER)).value.private_notes, 'newer',
        'a body read after the newer state is kept');
}

/* A Work delete sweeps Recent in a unit that then fails. The server change
 * stands, so the sweep runs again on its own. Until a sweep deletes the
 * stale list, the domain MUST stay blocked, also when a Recent open starts a
 * newer generation of it. */
async function anUncommittedSweepKeepsTheDomainBlocked() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    globalThis.prksIsRecentIndexShape = Array.isArray;
    globalThis.prksMergeRecentOpen = (rows, result) => [{ id: result.work_id }, ...rows];
    const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
    await storeListRead(a, 'recent:index', [{ id: 'GONE' }]);
    const keepList = hookCache(a.cache, 'deleteList', ([key]) => (key === 'recent:index' ? false : undefined));
    const unhook = hookCache(a.cache, 'deleteEntity', () => false);
    assert.equal(await a.offline.reconcileDeletedWork({ work_id: 'GONE' }), false, 'the delete stays queued');
    unhook();
    assert.equal(await a.offline.reconcileRecentOpen({ work_id: 'W' }), true);
    await settle();
    assert.equal(a.offline.isDomainBlocked('recent'), true, 'a sweep that deleted nothing does not unblock');
    assert.equal((await a.cache.getList('recent:index')).value.some(row => row.id === 'GONE'), true,
        'the stale list is still stored');
    keepList();
    assert.equal(await a.offline.reconcileDeletedWork({ work_id: 'GONE' }), true, 'the replay retires');
    await settle();
    assert.equal(a.offline.isDomainBlocked('recent'), false, 'the committed sweep unblocks');
    assert.equal(await a.cache.getList('recent:index'), null, 'the stale list is gone');

    /* The unit fails, and the sweep on its own deletes the list. */
    await storeListRead(a, 'recent:index', [{ id: 'GONE2' }]);
    const again = hookCache(a.cache, 'deleteEntity', () => false);
    assert.equal(await a.offline.reconcileDeletedWork({ work_id: 'GONE2' }), false);
    again();
    await settle();
    assert.equal(await a.cache.getList('recent:index'), null, 'the sweep on its own deletes the list');
    assert.equal(a.offline.isDomainBlocked('recent'), false, 'and then unblocks the domain');
}

/* #1676: a Playlist ACK finds a newer state and drops the detail. The
 * deletion fences the key in the shared cache, so this tab need not hide it
 * for the session: a detail another tab reads afterwards is served offline
 * here. A read this tab began before the drop is still refused. */
async function aDroppedDetailComesBackFromALaterRead() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const state = root.prksNewPlaylistState('L');
    state.fields.title.revision = 2;
    await storeRead(a, 'playlist-state', 'L', state);
    const playlist = title => ({ id: 'L', title, description: '', original_url: null, item_count: 0, items: [] });
    await storeRead(a, 'playlist', 'L', playlist('Old'));
    const before = await a.offline.readMark();
    const op = readOrder.operation({ payload: { field: 'title', value: 'Mine' } });
    assert.equal(await a.offline.reconcilePlaylistField({ playlist_id: 'L', field: 'title', server_revision: 1,
        changed: false }, op), true, 'the superseded ACK retires');
    assert.equal(await a.cache.getEntity('playlist', 'L'), null, 'the detail it cannot vouch for is gone');
    assert.equal(await a.cache.putEntity('playlist', 'L', playlist('Old'), '', readOrder.watermark(), before), false);
    assert.equal(await a.cache.getEntity('playlist', 'L'), null, 'a read begun before the drop is refused');
    await storeRead(b, 'playlist', 'L', playlist('Newer'));
    a.offline.noteRequestFailure();
    const read = await a.offline.readThroughEntity('playlist', 'L', '/api/playlists/L',
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(read && read.source, 'cache', 'this tab serves the later read offline');
    assert.equal(read.value.title, 'Newer');
}

/* A Position rename sweeps Arguments, whose cards embed the name. The
 * attempt conflicts with another tab's newer state, and the retry finds the
 * ACK superseded and sweeps nothing. The server rename stands, so the sweep
 * MUST still run before the operation retires. */
async function aSupersededRetryStillSweeps() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeRead(a, 'position', 'P', { id: 'P', name: 'Old' });
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    await storeListRead(a, 'positions:index', [{ id: 'P', name: 'Old' }]);
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    let between = () => storeRead(b, 'position-state', 'P', newer);
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'research-graph-core' || !write) return;
        between = null;
        await write();
    });
    const op = readOrder.operation({ base_revision: 0, payload: { field: 'name', value: 'New' } });
    assert.equal(await a.offline.reconcilePositionField({ position_id: 'P', field: 'name', server_revision: 1,
        changed: true }, op), true, 'the superseded ACK retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer state');
    await settle();
    assert.equal(await a.cache.getList('arguments:index'), null, 'the Arguments that show the old name are gone');
    assert.equal(a.offline.isDomainBlocked('arguments'), false, 'and the domain is unblocked');
    assert.equal(await world.tab().cache.getList('positions:index'), null,
        'the Position index read before the newer state is gone');
}

/* A Folder move drops the detail, whose `parent` the ACK does not state.
 * Before that unit commits, another tab stores a newer state and the detail
 * read with it, so the unit conflicts. The retry finds the ACK superseded
 * and keeps that detail. This tab MUST serve it offline, as a fresh tab does:
 * the drop the first attempt began never happened. */
async function aRetryLiftsTheFenceOfAnAttemptThatDidNotCommit() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const moved = revision => {
        const state = root.prksNewFolderState(FOLDER);
        state.fields.parent_id = { revision };
        return state;
    };
    await storeRead(a, 'folder-state', FOLDER, moved(0));
    await storeRead(a, 'folder', FOLDER, { id: FOLDER, title: 'Folder', parent_id: 'F-A' });
    let between = async () => {
        await storeRead(b, 'folder-state', FOLDER, moved(2));
        await storeRead(b, 'folder', FOLDER, { id: FOLDER, title: 'Folder', parent_id: 'F-B' });
    };
    const unhook = afterCacheCall(a.cache, 'deleteEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'folder' || !write) return;
        between = null;
        await write();
    });
    const op = readOrder.operation({ payload: { field: 'parent_id', value: 'F-C' } });
    assert.equal(await a.offline.reconcileFolderField({ code: 'ACKNOWLEDGED', folder_id: FOLDER,
        field: 'parent_id', server_revision: 1, changed: true }, op), true, 'the superseded ACK retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer state');
    assert.equal((await a.cache.getEntity('folder', FOLDER)).value.parent_id, 'F-B', 'the newer detail is kept');
    assert.equal((await offlineValue(world, 'folder', FOLDER)).parent_id, 'F-B', 'a fresh tab serves it offline');
    a.offline.noteRequestFailure();
    const read = await a.offline.readThroughEntity('folder', FOLDER, '/api/folders/' + FOLDER,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(read && read.source, 'cache', 'this tab serves it offline too');
}

/* Another tab rewrites the Folder before every attempt commits, so the ACK
 * gives up and stays queued; each attempt fenced the detail. That tab then
 * stores revision 2 and its detail. The replay of the same operation
 * commits, so this tab MUST serve the detail offline again. */
async function aReplayLiftsTheFencesOfAnAckThatGaveUp() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const moved = revision => {
        const state = root.prksNewFolderState(FOLDER);
        state.fields.parent_id = { revision };
        return state;
    };
    await storeRead(a, 'folder-state', FOLDER, moved(0));
    await storeRead(a, 'folder', FOLDER, { id: FOLDER, title: 'Folder', parent_id: 'F-A' });
    let interleaved = 0;
    const unhook = afterCacheCall(a.cache, 'deleteEntity', async ([kind]) => {
        if (kind !== 'folder') return;
        interleaved += 1;
        await storeRead(b, 'folder-state', FOLDER, moved(0));
    });
    const op = readOrder.operation({ op_id: 'op-replayed', payload: { field: 'parent_id', value: 'F-C' } });
    const ack = { code: 'ACKNOWLEDGED', folder_id: FOLDER, field: 'parent_id', server_revision: 1, changed: true };
    assert.equal(await a.offline.reconcileFolderField(ack, op), false, 'the ACK gives up and stays queued');
    unhook();
    assert.ok(interleaved >= 2, 'every attempt conflicted');
    await storeRead(b, 'folder-state', FOLDER, moved(2));
    await storeRead(b, 'folder', FOLDER, { id: FOLDER, title: 'Folder', parent_id: 'F-B' });
    const unit = a.cache.unit;
    a.cache.unit = function () {
        const scoped = unit.call(a.cache);
        scoped.isAvailable = async () => { throw new Error('cache read failed'); };
        return scoped;
    };
    await assert.rejects(a.offline.reconcileFolderField(ack, op), /cache read failed/, 'a replay that throws');
    a.cache.unit = unit;
    assert.equal(await a.offline.reconcileFolderField(ack, op), true, 'the replay retires');
    assert.equal((await offlineValue(world, 'folder', FOLDER)).parent_id, 'F-B', 'a fresh tab serves it offline');
    a.offline.noteRequestFailure();
    const read = await a.offline.readThroughEntity('folder', FOLDER, '/api/folders/' + FOLDER,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(read && read.source, 'cache', 'this tab serves it offline too');
}

/* The first attempt of a Folder tag ACK drops the detail it cannot prove and
 * conflicts: another tab stores the tag at revision 2 and the detail. The
 * retry bumps the detail's generation and exits as superseded. This tab
 * MUST serve the detail offline again. */
async function aSupersededRetryLiftsTheDropFence() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const options = revision => ({ folder_id: FOLDER, assigned: [{ tag_id: 'T-1', relation_revision: revision }],
        known_absent: {} });
    await storeRead(a, 'folder-tag-options', FOLDER, { folder_id: FOLDER, assigned: [], known_absent: {} });
    const op = readOrder.operation({ op_id: 'op-tag', payload: { tag_id: 'T-1', present: true } });
    await storeRead(a, 'folder', FOLDER, { id: FOLDER, title: 'Folder', tags: [] });
    let between = async () => {
        await storeRead(b, 'folder-tag-options', FOLDER, options(2));
        await storeRead(b, 'folder', FOLDER, { id: FOLDER, title: 'Folder', tags: [{ id: 'T-1', name: 'B' }] });
    };
    const unhook = afterCacheCall(a.cache, 'deleteEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'folder' || !write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcileFolderTag({ code: 'ACKNOWLEDGED', folder_id: FOLDER, tag_id: 'T-1',
        present: true, tag: { id: 'T-1', name: 'A' }, server_revision: 1 }, op), true, 'the superseded ACK retires');
    unhook();
    assert.equal(between, null, 'the first attempt dropped the detail and conflicted');
    assert.equal((await offlineValue(world, 'folder', FOLDER)).tags[0].name, 'B', 'a fresh tab serves it offline');
    a.offline.noteRequestFailure();
    const read = await a.offline.readThroughEntity('folder', FOLDER, '/api/folders/' + FOLDER,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(read && read.source, 'cache', 'this tab serves it offline too');
}

/* A title ACK patches the detail that a private-notes state of revision 2
 * outdates. The patch keeps the detail's read clock, so a delayed
 * private-notes ACK at revision 1 still drops the old notes. */
async function aPatchKeepsTheBodysReadClock() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeRead(a, 'folder', FOLDER, folderBody('old notes'));
    const state = folderState(2);
    state.fields.title = { revision: 0 };
    await storeRead(a, 'folder-state', FOLDER, state);
    const titled = readOrder.operation({ payload: { value: 'Renamed' } });
    assert.equal(await a.offline.reconcileFolderField({ code: 'ACKNOWLEDGED', folder_id: FOLDER, field: 'title',
        server_revision: 1, changed: true }, titled), true);
    const patched = await a.cache.getEntity('folder', FOLDER);
    assert.equal(patched && patched.value.title, 'Renamed', 'the title is patched');
    const notes = readOrder.operation({ payload: { value: 'new notes' } });
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), notes), true);
    assert.equal(await a.cache.getEntity('folder', FOLDER), null, 'the old notes are dropped');
}

/* As above, for a Folder tag ACK: the tag patch keeps the detail's read
 * clock too. */
async function aTagPatchKeepsTheBodysReadClock() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeRead(a, 'folder', FOLDER, Object.assign(folderBody('old notes'), { tags: [] }));
    await storeRead(a, 'folder-tag-options', FOLDER, { folder_id: FOLDER, assigned: [], known_absent: {} });
    await storeRead(a, 'folder-state', FOLDER, folderState(2));
    const tagged = readOrder.operation({ payload: { tag_id: 'T-1', present: true } });
    assert.equal(await a.offline.reconcileFolderTag({ code: 'ACKNOWLEDGED', folder_id: FOLDER, tag_id: 'T-1',
        present: true, tag: { id: 'T-1', name: 'A' }, server_revision: 1 }, tagged), true);
    const patched = await a.cache.getEntity('folder', FOLDER);
    assert.equal(patched && patched.value.tags.length, 1, 'the tag is patched');
    const notes = readOrder.operation({ payload: { value: 'new notes' } });
    assert.equal(await a.offline.reconcileFolderField(remindersAck(1), notes), true);
    assert.equal(await a.cache.getEntity('folder', FOLDER), null, 'the old notes are dropped');
}

/* Both membership projections already hold the newer pair when a delayed
 * ACK arrives. The ACK rewrites neither: a Group state read that began
 * before it, with a newer name revision, is still stored. */
async function aSupersededMembershipAckLeavesHeldPairs() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const groupState = nameRevision => Object.assign(root.prksNewPersonGroupState('G'), {
        members: [{ person_id: 'P-1', revision: 2, present: false }],
    }, { fields: Object.assign(root.prksNewPersonGroupState('G').fields, { name: { revision: nameRevision } }) });
    await storeRead(a, 'person-group-state', 'G', groupState(1));
    await storeRead(a, 'person-group-memberships', 'P-1',
        { person_id: 'P-1', groups: [{ group_id: 'G', revision: 2, present: false }] });
    const before = await a.cache.getEntity('person-group-state', 'G');
    const mark = await b.offline.readMark();
    const order = readOrder.watermark();
    const op = readOrder.operation({ payload: { group_id: 'G', person_id: 'P-1', present: true } });
    assert.equal(await a.offline.reconcilePersonGroupMember({ group_id: 'G', person_id: 'P-1', present: true,
        server_revision: 1, changed: true }, op), true, 'the superseded ACK retires');
    assert.equal((await a.cache.getEntity('person-group-state', 'G')).version, before.version,
        'the Group state is not rewritten');
    assert.equal(await b.cache.putEntity('person-group-state', 'G', groupState(2), '', order, mark), true);
    assert.equal((await a.cache.getEntity('person-group-state', 'G')).value.fields.name.revision, 2,
        'the read begun before the ACK is stored');
}

/* As above, but the sweep the retry runs does not commit. The operation
 * MUST stay queued, also through a replay whose sweep fails again, and the
 * replay that sweeps the domain retires it. */
async function aFailedOutstandingSweepKeepsTheAckQueued() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeRead(a, 'position', 'P', { id: 'P', name: 'Old' });
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    let between = () => storeRead(b, 'position-state', 'P', newer);
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'research-graph-core' || !write) return;
        between = null;
        await write();
    });
    let deletes = 0;
    const failSweep = hookCache(a.cache, 'deleteList', ([key]) => {
        if (key !== 'arguments:index') return undefined;
        deletes += 1;
        return deletes >= 2 ? false : undefined;
    });
    const op = readOrder.operation({ op_id: 'op-name', base_revision: 0, payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    assert.equal(await a.offline.reconcilePositionField(ack, op), false, 'the operation stays queued');
    unhook();
    assert.ok(deletes >= 2, 'the retry swept again');
    await settle();
    assert.equal((await a.cache.getList('arguments:index')).value[0].target_name, 'Old', 'the sweep wrote nothing');
    assert.equal(a.offline.isDomainBlocked('arguments'), true, 'the domain stays blocked');
    failSweep();
    const failAgain = hookCache(a.cache, 'deleteList', ([key]) => (key === 'arguments:index' ? false : undefined));
    assert.equal(await a.offline.reconcilePositionField(ack, op), false,
        'a replay whose sweep fails again keeps the operation queued');
    failAgain();
    assert.equal((await a.cache.getList('arguments:index')).value[0].target_name, 'Old');
    assert.equal(await a.offline.reconcilePositionField(ack, op), true, 'the replay retires');
    await settle();
    assert.equal(await a.cache.getList('arguments:index'), null, 'the replay swept the list');
    assert.equal(a.offline.isDomainBlocked('arguments'), false);
}

/* As above, but the ACK is replayed by a fresh tab, which knows nothing of
 * the failed sweep. The superseded rename MUST still sweep what embeds the
 * name before the operation retires. */
async function aReplayInAFreshTabStillSweeps() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeRead(a, 'position', 'P', { id: 'P', name: 'Old' });
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    let between = () => storeRead(b, 'position-state', 'P', newer);
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'research-graph-core' || !write) return;
        between = null;
        await write();
    });
    const failSweep = hookCache(a.cache, 'deleteList', ([key]) => (key === 'arguments:index' ? false : undefined));
    const op = readOrder.operation({ op_id: 'op-name', base_revision: 0, payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    assert.equal(await a.offline.reconcilePositionField(ack, op), false, 'the operation stays queued');
    unhook();
    failSweep();
    assert.equal((await a.cache.getList('arguments:index')).value[0].target_name, 'Old');
    const c = world.tab();
    assert.equal(await c.offline.reconcilePositionField(ack, op), true, 'the replay retires');
    assert.equal((await c.cache.getEntity('position-state', 'P')).value.fields.name.revision, 2,
        'the newer revision is kept');
    assert.equal(await c.cache.getList('arguments:index'), null, 'the replay swept the list');
}

/* Tab A reconciles adding T-1 (revision 1). The Folder detail was read after
 * the add. Meanwhile tab B stores Tag options read after T-1 was removed
 * (revision 2). The retry keeps B's options and MUST NOT keep a detail that
 * still shows T-1. */
async function aSupersededTagRetryDropsADisagreeingDetail() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'folder-tag-options', FOLDER, { folder_id: FOLDER, assigned: [], known_absent: {} });
    const op = readOrder.operation({ payload: { tag_id: 'T-1', present: true } });
    await storeRead(a, 'folder', FOLDER, Object.assign(folderBody('notes'), { tags: [{ id: 'T-1', name: 'A' }] }));
    let between = () => storeRead(b, 'folder-tag-options', FOLDER,
        { folder_id: FOLDER, assigned: [], known_absent: { 'T-1': 2 } });
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'folder-tag-options' || !write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcileFolderTag({ code: 'ACKNOWLEDGED', folder_id: FOLDER, tag_id: 'T-1',
        present: true, tag: { id: 'T-1', name: 'A' }, server_revision: 1 }, op), true, 'the operation retires');
    unhook();
    const c = world.tab();
    assert.equal((await c.cache.getEntity('folder-tag-options', FOLDER)).value.known_absent['T-1'], 2,
        'the newer relation is kept');
    assert.equal(await c.cache.getEntity('folder', FOLDER), null, 'the disagreeing detail is dropped');

    await storeRead(a, 'folder', FOLDER, Object.assign(folderBody('notes'), { tags: [] }));
    assert.equal(await a.offline.reconcileFolderTag({ code: 'ACKNOWLEDGED', folder_id: FOLDER, tag_id: 'T-1',
        present: true, tag: { id: 'T-1', name: 'A' }, server_revision: 1 }, op), true);
    assert.notEqual(await c.cache.getEntity('folder', FOLDER), null, 'an agreeing detail is kept');
}

/* Tab A reconciles filing the Work in F1 (revision 1) over a detail read
 * in F0. Meanwhile tab B stores the filing in F2 (revision 2). The retry
 * MUST NOT keep the detail in F0. */
async function aSupersededFilingRetryDropsADisagreeingWork() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'work-folder-state', 'W', { work_id: 'W', folder_id: 'F0', revision: 0 });
    await storeRead(a, 'work', 'W', { id: 'W', title: 'Paper', folder_id: 'F0', folder_title: 'Zero' });
    const op = readOrder.operation({ operation: 'SET_WORK_FOLDER', entity_id: 'W' });
    let between = () => storeRead(b, 'work-folder-state', 'W', { work_id: 'W', folder_id: 'F2', revision: 2 });
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'work' || !write) return;
        between = null;
        await write();
    });
    const ack = { code: 'ACKNOWLEDGED', work_id: 'W', changed: true, server_revision: 1,
        folder_id: 'F1', folder_title: 'One' };
    assert.equal(await a.offline.reconcileWorkFolder(ack, op), true, 'the operation retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer filing');
    const c = world.tab();
    assert.equal((await c.cache.getEntity('work-folder-state', 'W')).value.folder_id, 'F2');
    assert.equal(await c.cache.getEntity('work', 'W'), null, 'the Work in F0 is dropped');

    await storeRead(a, 'work', 'W', { id: 'W', title: 'Paper', folder_id: 'F2', folder_title: 'Two' });
    assert.equal(await a.offline.reconcileWorkFolder(ack, op), true);
    assert.notEqual(await c.cache.getEntity('work', 'W'), null, 'a Work in the newer Folder is kept');
}

/* A filing replay in a fresh tab knows nothing of the first attempt. It
 * MUST still sweep the Folder details that list the moved Work. */
async function aFilingReplayInAFreshTabSweepsFolderDetails() {
    readOrder.install();
    const world = browser();
    const c = world.tab();
    await storeRead(c, 'folder', 'F0', { id: 'F0', title: 'Zero', works: [{ id: 'W', title: 'Paper' }] });
    await storeRead(c, 'work-folder-state', 'W', { work_id: 'W', folder_id: 'F2', revision: 2 });
    const op = readOrder.operation({ operation: 'SET_WORK_FOLDER', entity_id: 'W' });
    assert.equal(await c.offline.reconcileWorkFolder({ code: 'ACKNOWLEDGED', work_id: 'W', changed: true,
        server_revision: 1, folder_id: 'F1', folder_title: 'One' }, op), true, 'the replay retires');
    assert.equal(await world.tab().cache.getEntity('folder', 'F0'), null, 'the Folder that listed W is swept');
}

/* The same for a Playlist membership: the retry keeps B's newer membership
 * and MUST NOT keep a Work detail that names the older Playlist. */
async function aSupersededPlaylistRetryDropsADisagreeingWork() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'work-playlist-state', 'W', { work_id: 'W', playlist_id: 'P0', revision: 0 });
    await storeRead(a, 'work', 'W', { id: 'W', title: 'Clip', playlist_id: 'P0', playlist_title: 'Zero' });
    const op = readOrder.operation({ operation: 'SET_WORK_PLAYLIST', entity_id: 'W', base_revision: 0 });
    let between = () => storeRead(b, 'work-playlist-state', 'W', { work_id: 'W', playlist_id: 'P2', revision: 2 });
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'work' || !write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcileWorkPlaylist({ code: 'ACKNOWLEDGED', work_id: 'W', changed: true,
        server_revision: 1, playlist_id: 'P1', playlist_title: 'One' }, op), true, 'the operation retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer membership');
    const c = world.tab();
    assert.equal((await c.cache.getEntity('work-playlist-state', 'W')).value.playlist_id, 'P2');
    assert.equal(await c.cache.getEntity('work', 'W'), null, 'the Work in P0 is dropped');
}

/* Tab A reconciles adding an Author (revision 1) to a Work cached without
 * it. Meanwhile tab B stores the link as present at revision 2. The retry
 * MUST NOT keep a Work that lacks the link. */
async function aSupersededRoleRetryDropsADisagreeingWork() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'work-people-state', 'W', { work_id: 'W', scopes: [] });
    await storeRead(a, 'work', 'W', { id: 'W', title: 'Paper', roles: [], linked_people: [] });
    const op = readOrder.operation({ operation: 'ADD_WORK_PERSON_ROLE', entity_id: 'W' });
    let between = () => storeRead(b, 'work-people-state', 'W', { work_id: 'W',
        scopes: [{ person_id: 'P', role_type: 'Author', revision: 2, present: true }] });
    const unhook = afterCacheCall(a.cache, 'getList', async () => {
        const write = between;
        if (!write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcileWorkRole({ code: 'ACKNOWLEDGED', work_id: 'W', person_id: 'P',
        role_type: 'Author', present: true, changed: true, server_revision: 1, credit_name: '',
        canonical_name: 'Ada', first_name: 'Ada', last_name: '' }, op), true, 'the operation retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer link');
    const c = world.tab();
    assert.equal((await c.cache.getEntity('work-people-state', 'W')).value.scopes[0].revision, 2);
    assert.equal(await c.cache.getEntity('work', 'W'), null, 'the Work without the link is dropped');
}

/* A credit change keeps the link present, and the newer state holds no
 * credit. A Work read before that state MUST NOT keep the old credit. */
async function aSupersededCreditRetryDropsAnUnprovenWork() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const scope = revision => ({ person_id: 'P', role_type: 'Author', revision, present: true });
    await storeRead(a, 'work-people-state', 'W', { work_id: 'W', scopes: [scope(0)] });
    await storeRead(a, 'work', 'W', { id: 'W', title: 'Paper', linked_people: [{ person_id: 'P',
        role_type: 'Author', order_index: 0, canonical_name: 'Ada', credit_name: 'Old', display_name: 'Old' }] });
    const op = readOrder.operation({ operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_id: 'W' });
    let between = () => storeRead(b, 'work-people-state', 'W', { work_id: 'W', scopes: [scope(2)] });
    const unhook = afterCacheCall(a.cache, 'getList', async () => {
        const write = between;
        if (!write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcileWorkRole({ code: 'ACKNOWLEDGED', work_id: 'W', person_id: 'P',
        role_type: 'Author', present: true, changed: true, server_revision: 1, credit_name: 'Mine',
        canonical_name: 'Ada', first_name: 'Ada', last_name: '' }, op), true, 'the operation retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer credit');
    assert.equal(await world.tab().cache.getEntity('work', 'W'), null, 'the Work with the old credit is dropped');
}

/* A list patch keeps the list's read clock: the rows it did not change are
 * that old. A later superseded rename then drops the index. */
async function aListPatchKeepsTheListsReadClock() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeListRead(a, 'positions:index', [{ id: 'P', name: 'Old', description: '' }]);
    const state = root.prksNewPositionState('P');
    state.fields.name.revision = 2;
    await storeRead(a, 'position-state', 'P', state);
    const described = readOrder.operation({ base_revision: 0, payload: { field: 'description', value: 'Text' } });
    assert.equal(await a.offline.reconcilePositionField({ position_id: 'P', field: 'description',
        server_revision: 1, changed: true, value: 'Text' }, described), true);
    const patched = await a.cache.getList('positions:index');
    assert.equal(patched && patched.value[0].description, 'Text', 'the description is patched');
    const renamed = readOrder.operation({ base_revision: 0, payload: { field: 'name', value: 'New' } });
    assert.equal(await a.offline.reconcilePositionField({ position_id: 'P', field: 'name', server_revision: 1,
        changed: true }, renamed), true, 'the superseded rename retires');
    assert.equal(await world.tab().cache.getList('positions:index'), null, 'the index with the old name is dropped');
}

/* Tab A reconciles removing P from Group G (revision 1). Meanwhile tab B
 * stores the absence at revision 2. The retry MUST NOT keep a Group detail
 * or a Person that still shows the membership. */
async function aSupersededMembershipRetryDropsDisagreeingCopies() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const groupState = (revision, present) => Object.assign(root.prksNewPersonGroupState('G'),
        { members: [{ person_id: 'P', revision, present }] });
    await storeRead(a, 'person-group-state', 'G', groupState(0, true));
    await storeRead(a, 'person-group', 'G', { id: 'G', name: 'G', members: [{ id: 'P' }], member_count: 1 });
    await storeRead(a, 'person', 'P', { id: 'P', groups: [{ id: 'G', name: 'G' }] });
    const op = readOrder.operation({ payload: { group_id: 'G', person_id: 'P', present: false } });
    let between = () => storeRead(b, 'person-group-state', 'G', groupState(2, false));
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'person-group' || !write) return;
        between = null;
        await write();
    });
    assert.equal(await a.offline.reconcilePersonGroupMember({ group_id: 'G', person_id: 'P', present: false,
        server_revision: 1, changed: true }, op), true, 'the operation retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted with the newer membership');
    const c = world.tab();
    assert.equal(await c.cache.getEntity('person-group', 'G'), null, 'the Group detail with P is dropped');
    assert.equal(await c.cache.getEntity('person', 'P'), null, 'the Person with the chip is dropped');
}

/* A full People sweep fails on the index. A later sweep of Person details
 * only, begun while the first is in flight or after it failed, MUST still
 * delete the index before the domain unblocks. */
async function aNarrowerSweepKeepsWhatAFailedSweepOwes() {
    for (const ticks of [0, 500]) {
        readOrder.install();
        const world = browser();
        const a = world.tab();
        const settle = async n => { for (let i = 0; i < n; i += 1) await new Promise(resolve => setImmediate(resolve)); };
        await storeListRead(a, 'people:index', [{ id: 'P', name: 'Old' }]);
        const failIndex = hookCache(a.cache, 'deleteList', ([key]) => (key === 'people:index' ? false : undefined));
        a.offline.markDomainChanged('people', { entityKinds: ['person'], listKeys: ['people:index'] });
        await settle(ticks);
        failIndex();
        assert.equal(a.offline.isDomainBlocked('people'), true, 'the first sweep keeps the domain blocked');
        a.offline.markDomainChanged('people', { entityKinds: ['person'], listKeys: [] });
        await settle(500);
        assert.equal(await world.tab().cache.getList('people:index'), null, 'the narrower sweep deleted the index');
        assert.equal(a.offline.isDomainBlocked('people'), false, 'and only then unblocks the domain');
    }
}

/* An older sweep fails after a newer sweep of the same domain committed and
 * another tab stored a fresh read. The newer sweep covered the older one, so
 * the next ACK MUST NOT sweep the fresh read away. */
async function anOlderFailedSweepDoesNotUndoANewerOne() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const settle = () => new Promise(resolve => setTimeout(resolve, 50));
    await storeListRead(a, 'people:index', [{ id: 'P', name: 'Old' }]);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const holdFirst = hookCache(a.cache, 'deleteList', async ([key]) => {
        if (key !== 'people:index' || (calls += 1) > 1) return undefined;
        await gate;
        return false;
    });
    a.offline.markDomainChanged('people', { entityKinds: [], listKeys: ['people:index'] });
    a.offline.markDomainChanged('people', { entityKinds: [], listKeys: ['people:index'] });
    await settle();
    assert.equal(a.offline.isDomainBlocked('people'), false, 'the newer sweep committed');
    await storeListRead(b, 'people:index', [{ id: 'P', name: 'Fresh' }]);
    release();
    await settle();
    holdFirst();
    await storeRead(a, 'folder-state', FOLDER, folderState(0));
    await a.offline.reconcileFolderField(remindersAck(1), readOrder.operation({ payload: { value: 'x' } }));
    const kept = await world.tab().cache.getList('people:index');
    assert.equal(kept && kept.value[0].name, 'Fresh', 'the fresh read stays');
}

/* A Position rename ACK sweeps Arguments in its unit. Before the unit
 * commits, a newer sweep of Arguments commits and another tab stores a fresh
 * index. The ACK's sweep MUST keep that index: the read began after the ACK. */
async function aBufferedSweepKeepsAReadNewerThanItsAck() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const wait = () => new Promise(resolve => setTimeout(resolve, 50));
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    let between = async () => {
        a.offline.markDomainChanged('arguments', { entityKinds: [], listKeys: ['arguments:index'] });
        await wait();
        await storeListRead(b, 'arguments:index', [{ id: 'A', target_name: 'New' }]);
    };
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'research-graph-core' || !write) return;
        between = null;
        await write();
    });
    const op = readOrder.operation({ base_revision: 0, payload: { field: 'name', value: 'New' } });
    assert.equal(await a.offline.reconcilePositionField({ position_id: 'P', field: 'name', server_revision: 1,
        changed: true }, op), true, 'the ACK retires');
    unhook();
    assert.equal(between, null, 'the newer sweep and the fresh read ran while the ACK was open');
    await wait();
    const kept = await world.tab().cache.getList('arguments:index');
    assert.equal(kept && kept.value[0].target_name, 'New', 'the fresh index stays');
}

/* A Position rename ACK opens its unit. Another tab then stores an
 * Arguments index that includes the rename, and a later change sweeps
 * Arguments, which fails. The ACK's sweep takes that debt over: the index
 * predates the later change, so the sweep MUST delete it. */
async function anInheritedSweepKeepsItsOwnCutoff() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const wait = () => new Promise(resolve => setTimeout(resolve, 50));
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeRead(a, 'position', 'P', { id: 'P', name: 'Old' });
    let between = async () => {
        await b.cache.putEntity('folder', 'X', { id: 'X' }, '', null);
        await storeListRead(b, 'arguments:index', [{ id: 'A', target_name: 'New', source: 'Old title' }]);
        await storeRead(b, 'argument', 'A', { id: 'A', target_name: 'New', source: 'Old title' });
        const [directList, directKind] = [a.cache.deleteList, a.cache.deleteEntitiesByKind];
        a.cache.deleteList = async () => false;
        a.cache.deleteEntitiesByKind = async () => false;
        a.offline.markArgumentsChanged();
        await wait();
        [a.cache.deleteList, a.cache.deleteEntitiesByKind] = [directList, directKind];
    };
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'position' || !write) return;
        between = null;
        await write();
    });
    const op = readOrder.operation({ base_revision: 0, payload: { field: 'name', value: 'New' } });
    await a.offline.reconcilePositionField({ position_id: 'P', field: 'name', server_revision: 1, changed: true }, op);
    unhook();
    assert.equal(between, null, 'the later change ran while the ACK was open');
    await wait();
    assert.equal(await world.tab().cache.getList('arguments:index'), null, 'the index read before the later change is gone');
    assert.equal(await world.tab().cache.getEntity('argument', 'A'), null, 'and so is the detail');
}

/* As above, but the ACK's unit then fails. The cleanup sweep of its debt
 * keeps the same cutoff, so the fresh index stays. */
async function aFailedUnitsCleanupKeepsItsCutoff() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    let between = async () => {
        await b.cache.putEntity('folder', 'X', { id: 'X' }, '', null);
        await storeListRead(b, 'arguments:index', [{ id: 'A', target_name: 'New' }]);
    };
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'research-graph-core' || !write) return;
        between = null;
        await write();
    });
    const unit = a.cache.unit;
    let failed = false;
    a.cache.unit = function () {
        const scoped = unit.call(a.cache);
        if (!failed) {
            failed = true;
            scoped.commit = async () => 'failed';
        }
        return scoped;
    };
    const op = readOrder.operation({ op_id: 'rename-P', base_revision: 0,
        payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    assert.equal(await a.offline.reconcilePositionField(ack, op), false, 'the failed unit keeps the ACK queued');
    a.cache.unit = unit;
    unhook();
    await new Promise(resolve => setTimeout(resolve, 50));
    let kept = await world.tab().cache.getList('arguments:index');
    assert.equal(kept && kept.value[0].target_name, 'New', 'the cleanup sweep keeps the fresh index');
    await b.cache.putEntity('folder', 'Y', { id: 'Y' }, '', null);
    assert.equal(await a.offline.reconcilePositionField(ack, op), true, 'the replay retires');
    await new Promise(resolve => setTimeout(resolve, 50));
    kept = await world.tab().cache.getList('arguments:index');
    assert.equal(kept && kept.value[0].target_name, 'New', 'the replay of the same ACK keeps the fresh index');
}

/* A Position rename ACK conflicts: another tab stored a newer name, swept
 * Arguments and stored a fresh index. The retry reconciles the same ACK, so
 * it keeps the cutoff of the first attempt and the fresh index stays. */
async function aRetryKeepsTheFirstAttemptsCutoff() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    let between = async () => {
        await storeRead(b, 'position-state', 'P', newer);
        b.offline.markDomainChanged('arguments', { entityKinds: [], listKeys: ['arguments:index'] });
        await new Promise(resolve => setTimeout(resolve, 50));
        await storeListRead(b, 'arguments:index', [{ id: 'A', target_name: 'Newer' }]);
    };
    const unhook = afterCacheCall(a.cache, 'getEntity', async ([kind]) => {
        const write = between;
        if (kind !== 'research-graph-core' || !write) return;
        between = null;
        await write();
    });
    const op = readOrder.operation({ base_revision: 0, payload: { field: 'name', value: 'New' } });
    assert.equal(await a.offline.reconcilePositionField({ position_id: 'P', field: 'name', server_revision: 1,
        changed: true }, op), true, 'the retry retires');
    unhook();
    assert.equal(between, null, 'the first attempt conflicted');
    await new Promise(resolve => setTimeout(resolve, 50));
    const kept = await world.tab().cache.getList('arguments:index');
    assert.equal(kept && kept.value[0].target_name, 'Newer', 'the fresh index stays');
}

/* A Position rename ACK commits, but the queue fails to record it, so the
 * same operation replays after another tab stored a newer name, swept
 * Arguments and stored a fresh index. The replay keeps the first cutoff. */
async function aReplayAfterACommitKeepsTheCutoff() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'position-state', 'P', root.prksNewPositionState('P'));
    await storeListRead(a, 'arguments:index', [{ id: 'A', target_name: 'Old' }]);
    const op = readOrder.operation({ op_id: 'rename-P-twice', base_revision: 0,
        payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    assert.equal(await a.offline.reconcilePositionField(ack, op), true, 'the first reconcile commits');
    await new Promise(resolve => setTimeout(resolve, 50));
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    await storeRead(b, 'position-state', 'P', newer);
    b.offline.markDomainChanged('arguments', { entityKinds: [], listKeys: ['arguments:index'] });
    await new Promise(resolve => setTimeout(resolve, 50));
    await storeListRead(b, 'arguments:index', [{ id: 'A', target_name: 'Newer' }]);
    await b.cache.putEntity('folder', 'Y', { id: 'Y' }, '', null);
    assert.equal(await a.offline.reconcilePositionField(ack, op), true, 'the replay retires');
    await new Promise(resolve => setTimeout(resolve, 50));
    const kept = await world.tab().cache.getList('arguments:index');
    assert.equal(kept && kept.value[0].target_name, 'Newer', 'the fresh index stays');
}

/* Reads of a missing index and detail begin between two reconciles of the
 * same ACK and answer after the second: they include the change, so the
 * replay's sweep does not refuse them. */
async function aReplayAdmitsReadsBegunAfterTheFirstReconcile() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    await storeRead(a, 'position-state', 'P', newer);
    const op = readOrder.operation({ op_id: 'rename-P-late-reads', base_revision: 0,
        payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    assert.equal(await a.offline.reconcilePositionField(ack, op), true, 'the first reconcile commits');
    await new Promise(resolve => setTimeout(resolve, 50));
    await b.cache.putEntity('folder', 'Y', { id: 'Y' }, '', null);
    const listMark = await b.offline.readMark();
    const detailMark = await b.offline.readMark();
    assert.equal(await a.offline.reconcilePositionField(ack, op), true, 'the replay retires');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await b.cache.putList('arguments:index', [{ id: 'A' }], '', readOrder.watermark(), listMark), true,
        'the index read is stored');
    assert.equal(await b.cache.putEntity('argument', 'A', { id: 'A' }, '', readOrder.watermark(), detailMark), true,
        'and so is the detail read');
    const fresh = world.tab();
    assert.notEqual(await fresh.cache.getList('arguments:index'), null, 'a new tab reads the index');
    assert.notEqual(await fresh.cache.getEntity('argument', 'A'), null, 'and the detail');
}

/* As above, but the reads run through the ACK's own tab. Its replay starts
 * a new Arguments generation; the reads began after the cutoff, so they
 * still publish. A read begun before the cutoff does not. */
async function aReplayInTheSameTabAdmitsReadsBegunAfterTheFirstReconcile() {
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    const answers = new Map();
    const asked = new Map();
    const cacheOf = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const cache = cacheOf();
    const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: readOrder.syncOrder,
        prksRequest: path => new Promise(resolve => {
            answers.set(path, resolve);
            (asked.get(path) || (() => {}))();
        }) });
    const a = { cache, offline };
    const requested = path => new Promise(resolve => {
        if (answers.has(path)) resolve();
        else asked.set(path, resolve);
    });
    const answer = (path, value) => answers.get(path)({ ok: true, status: 200, json: async () => value });
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    await storeRead(a, 'position-state', 'P', newer);
    const op = readOrder.operation({ op_id: 'rename-P-same-tab', base_revision: 0,
        payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    const early = offline.readThroughEntity('argument', 'B', '/api/arguments/B', { domain: 'arguments' });
    await requested('/api/arguments/B');
    assert.equal(await offline.reconcilePositionField(ack, op), true, 'the first reconcile commits');
    await new Promise(resolve => setTimeout(resolve, 50));
    await cache.putEntity('folder', 'Y', { id: 'Y' }, '', null);
    const list = offline.readThroughList('arguments:index', '/api/arguments', { domain: 'arguments',
        validate: Array.isArray });
    const detail = offline.readThroughEntity('argument', 'A', '/api/arguments/A', { domain: 'arguments' });
    await requested('/api/arguments');
    await requested('/api/arguments/A');
    assert.equal(await offline.reconcilePositionField(ack, op), true, 'the replay retires');
    answer('/api/arguments', [{ id: 'A' }]);
    answer('/api/arguments/A', { id: 'A' });
    answer('/api/arguments/B', { id: 'B' });
    assert.equal((await list).source, 'server');
    assert.equal((await detail).source, 'server');
    assert.equal((await early).source, 'server');
    await new Promise(resolve => setTimeout(resolve, 50));
    const fresh = cacheOf();
    assert.notEqual(await fresh.getList('arguments:index'), null, 'a new tab reads the index');
    assert.notEqual(await fresh.getEntity('argument', 'A'), null, 'and the detail');
    assert.equal(await fresh.getEntity('argument', 'B'), null, 'but not a detail read before the first reconcile');
}

/* As above, but the answers arrive while the replay reconciles, so their
 * writes are in progress when it starts its sweep. They stay. */
async function aSweepStartedDuringAFreshWriteKeepsIt() {
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    const answers = new Map();
    const asked = new Map();
    const cacheOf = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const cache = cacheOf();
    const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: readOrder.syncOrder,
        prksRequest: path => new Promise(resolve => {
            answers.set(path, resolve);
            (asked.get(path) || (() => {}))();
        }) });
    const requested = path => new Promise(resolve => {
        if (answers.has(path)) resolve();
        else asked.set(path, resolve);
    });
    const answer = (path, value) => answers.get(path)({ ok: true, status: 200, json: async () => value });
    const newer = root.prksNewPositionState('P');
    newer.fields.name.revision = 2;
    await storeRead({ cache, offline }, 'position-state', 'P', newer);
    const op = readOrder.operation({ op_id: 'rename-P-during-write', base_revision: 0,
        payload: { field: 'name', value: 'New' } });
    const ack = { position_id: 'P', field: 'name', server_revision: 1, changed: true };
    assert.equal(await offline.reconcilePositionField(ack, op), true, 'the first reconcile commits');
    await new Promise(resolve => setTimeout(resolve, 50));
    await cache.putEntity('folder', 'Y', { id: 'Y' }, '', null);
    const list = offline.readThroughList('arguments:index', '/api/arguments', { domain: 'arguments',
        validate: Array.isArray });
    const detail = offline.readThroughEntity('argument', 'A', '/api/arguments/A', { domain: 'arguments' });
    await requested('/api/arguments');
    await requested('/api/arguments/A');
    let open = () => {};
    const swept = new Promise(resolve => { open = resolve; });
    const unhooks = [
        hookCache(cache, 'deleteList', async ([key]) => { if (key === 'arguments:index') open(); }),
        hookCache(cache, 'putList', async ([key]) => { if (key === 'arguments:index') await swept; }),
        hookCache(cache, 'putEntity', async ([kind]) => { if (kind === 'argument') await swept; }),
    ];
    answer('/api/arguments', [{ id: 'A' }]);
    answer('/api/arguments/A', { id: 'A' });
    assert.equal((await list).source, 'server');
    assert.equal((await detail).source, 'server');
    assert.equal(await offline.reconcilePositionField(ack, op), true, 'the replay retires');
    unhooks.forEach(fn => fn());
    await new Promise(resolve => setTimeout(resolve, 50));
    const fresh = cacheOf();
    assert.notEqual(await fresh.getList('arguments:index'), null, 'a new tab reads the index');
    assert.notEqual(await fresh.getEntity('argument', 'A'), null, 'and the detail');
}

/* A merge fences its pair before the unit reads its cache clock: no cached
 * copy of either Work or Person is served meanwhile. */
async function aMergeFencesBeforeItsUnitStarts() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeRead(a, 'work', 'W-S', { id: 'W-S', title: 'Source' });
    await storeRead(a, 'work', 'W-T', { id: 'W-T', title: 'Target' });
    await storeRead(a, 'person', 'P-S', { id: 'P-S', name: 'Source' });
    await storeRead(a, 'work', 'W-C', { id: 'W-C', title: 'Credits P-S' });
    await storeListRead(a, 'recent:index', [{ id: 'W-S', title: 'Source' }]);
    assert.deepEqual(await a.offline.peekList('recent:index', 'recent'), [{ id: 'W-S', title: 'Source' }],
        'the cache-only list read serves a held list');
    let open = () => {};
    const gate = new Promise(resolve => { open = resolve; });
    const unhook = hookCache(a.cache, 'readClock', async () => { await gate; });
    const works = a.offline.reconcileMergedWork({ work_id: 'W-S', target_work_id: 'W-T' });
    assert.equal(a.offline.isDomainBlocked('folders'), true, 'a Work merge blocks the lists that count Works');
    const people = a.offline.reconcileMergedPerson({ person_id: 'P-S', target_person_id: 'P-T' });
    assert.equal(await a.offline.peekEntity('work', 'W-S'), null, 'the merged-away Work is not served');
    assert.equal(await a.offline.peekEntity('work', 'W-T'), null, 'nor the target');
    assert.equal(await a.offline.peekEntity('person', 'P-S'), null, 'nor the merged-away Person');
    assert.equal(await a.offline.peekEntity('work', 'W-C'), null, 'nor a Work that may credit it');
    assert.equal(await a.offline.peekList('recent:index', 'recent'), null, 'nor a list that shows a Work');
    open();
    unhook();
    await works;
    await people;
}

/* A replay keeps its cutoff only when the ACK unit learns its op_id, so
 * every queue handler passes its operation on. */
async function everyHandlerNamesItsOperation() {
    const source = require('fs').readFileSync(require.resolve('../../frontend/js/offline-runtime.js'), 'utf8');
    const hooks = Array.from(new Set(source.match(/prksOfflineReconcile[A-Za-z]+(?=:)/g)));
    const saved = new Map(hooks.map(name => [name, root[name]]));
    /** @type {Array<unknown[]>} */
    const calls = [];
    hooks.forEach(name => { root[name] = async (...args) => { calls.push(args); return true; }; });
    try {
        const handlers = Object.keys(root).filter(key => /SyncHandler$/.test(key)
            && root[key] && typeof root[key].reconcile === 'function');
        assert.ok(handlers.length >= 40, 'the queue handlers load');
        for (const key of handlers) {
            const op = { op_id: 'op-' + key, entity_id: 'X', operation: 'X', payload: {}, local_context: {} };
            calls.length = 0;
            await root[key].reconcile({ code: 'ACKNOWLEDGED', server_revision: 1 }, op);
            assert.ok(calls.length > 0 && calls.every(args => args.includes(op)), key + ' passes its operation');
        }
    } finally {
        saved.forEach((value, name) => { root[name] = value; });
    }
}

async function main() {
    await aFailedAttemptWritesNothing();
    await anAbortedUnitWritesNothing();
    await aReadStoredMeanwhileIsKept();
    await aSupersededRetryDropsAnUnpairedBody();
    await anUncommittedSweepKeepsTheDomainBlocked();
    await aDroppedDetailComesBackFromALaterRead();
    await aSupersededRetryStillSweeps();
    await aFailedOutstandingSweepKeepsTheAckQueued();
    await aReplayInAFreshTabStillSweeps();
    await aSupersededTagRetryDropsADisagreeingDetail();
    await aSupersededFilingRetryDropsADisagreeingWork();
    await aFilingReplayInAFreshTabSweepsFolderDetails();
    await aSupersededPlaylistRetryDropsADisagreeingWork();
    await aSupersededRoleRetryDropsADisagreeingWork();
    await aSupersededCreditRetryDropsAnUnprovenWork();
    await aListPatchKeepsTheListsReadClock();
    await aSupersededMembershipRetryDropsDisagreeingCopies();
    await aRetryLiftsTheFenceOfAnAttemptThatDidNotCommit();
    await aReplayLiftsTheFencesOfAnAckThatGaveUp();
    await aSupersededRetryLiftsTheDropFence();
    await aPatchKeepsTheBodysReadClock();
    await aTagPatchKeepsTheBodysReadClock();
    await aSupersededMembershipAckLeavesHeldPairs();
    await aNarrowerSweepKeepsWhatAFailedSweepOwes();
    await anOlderFailedSweepDoesNotUndoANewerOne();
    await aBufferedSweepKeepsAReadNewerThanItsAck();
    await anInheritedSweepKeepsItsOwnCutoff();
    await aFailedUnitsCleanupKeepsItsCutoff();
    await aRetryKeepsTheFirstAttemptsCutoff();
    await aReplayAfterACommitKeepsTheCutoff();
    await aReplayAdmitsReadsBegunAfterTheFirstReconcile();
    await aReplayInTheSameTabAdmitsReadsBegunAfterTheFirstReconcile();
    await aSweepStartedDuringAFreshWriteKeepsIt();
    await aMergeFencesBeforeItsUnitStarts();
    await everyHandlerNamesItsOperation();
    console.log('All ' + checks + ' ACK unit: ACK ordering checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
