'use strict';
/* #1509: an ACK reconciler MUST return false while a required cache write
 * fails, so sync-runtime.js keeps the durable row and a replay repeats the
 * write. A revision projection left at the older revision would make the
 * next edit fail with a false REVISION_CONFLICT; a value the ACK made stale
 * and that could not be deleted would be served again after a reload.
 *
 * Each case fails one cache kind at a time. The reconciler MUST return
 * false; a value it could not delete MUST NOT be served offline in this
 * session. Once the kind heals, the same ACK MUST return true and leave the
 * projection at the ACK. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { hookCacheMethods, pushCacheHook, unhookCache } = require('./lib/cache_faults.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/folder-state.js');
require('../../frontend/js/position-state.js');
require('../../frontend/js/argument-state.js');
require('../../frontend/js/concept-state.js');
require('../../frontend/js/playlist-state.js');
require('../../frontend/js/person-group-state.js');
const readOrder = require('./lib/read_order.js');
const createdNow = readOrder.operation;
readOrder.install();
const root = globalThis;

const later = () => new Promise(resolve => setTimeout(resolve, 3));

/* Writes and deletes of a kind in `fail` report failure, as an aborted
 * IndexedDB transaction does. */
function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const fail = new Set();
    hookCacheMethods(cache, ['putEntity', 'updateEntity', 'deleteEntity', 'deleteEntitiesByKind'], (_method, [kind]) =>
        (fail.has(kind) ? false : undefined));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        setTimeout: () => 0, clearTimeout: () => {},
        prksRequest: async () => { throw new Error('no network in this test'); } });
    return { cache, offline, fail };
}

const value = async (cache, kind, id) => {
    const held = await cache.getEntity(kind, id);
    return held ? held.value : null;
};
const graph = (type, id) => ({ nodes: [{ id: type + ':' + id, type, record_id: id, label: 'Old' }], edges: [] });

/* [kind, id, 'write' | 'drop']: the cache record the case fails. */
const CASES = [
    /* ---- Folders ---- */
    {
        name: 'reconcileCreatedFolder folder-state',
        targets: [['folder-state', 'F', 'write']],
        async seed(cache) {
            await cache.putEntity('folder-state', 'F', { folder_id: 'F', fields: {} });
        },
        run: offline => offline.reconcileCreatedFolder({ folder_id: 'F', folder: { id: 'F', title: 'T' },
            changed: true }),
        async after(cache) {
            assert.equal((await value(cache, 'folder-state', 'F')).fields.title.revision, 0);
        },
    },
    {
        name: 'reconcileFolderField parent_id detail',
        targets: [['folder', 'F', 'drop']],
        async seed(cache) {
            await cache.putEntity('folder-state', 'F', root.prksNewFolderState('F'));
            await cache.putEntity('folder', 'F', { id: 'F', title: 'T', parent_id: null, parent: null });
        },
        run: (offline, op) => offline.reconcileFolderField({ folder_id: 'F', field: 'parent_id',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ payload: { value: 'P' } }),
        async after(cache) {
            assert.equal(await value(cache, 'folder', 'F'), null);
            assert.equal((await value(cache, 'folder-state', 'F')).fields.parent_id.revision, 1);
        },
    },
    {
        name: 'reconcileFolderField title member Works',
        targets: [['work', 'W', 'drop']],
        async seed(cache) {
            await cache.putEntity('folder-state', 'F', root.prksNewFolderState('F'));
            await cache.putEntity('work', 'W', { id: 'W', folder_id: 'F', folder_title: 'Old' });
        },
        run: (offline, op) => offline.reconcileFolderField({ folder_id: 'F', field: 'title',
            server_revision: 1, changed: true, member_work_ids: ['W'] }, op),
        op: () => createdNow({ payload: { value: 'New' } }),
        async after(cache) {
            assert.equal(await value(cache, 'work', 'W'), null);
        },
    },
    {
        name: 'reconcileWorkFolder work-folder-state',
        targets: [['work-folder-state', 'W', 'write']],
        async seed(cache) {
            await cache.putEntity('work-folder-state', 'W', { work_id: 'W', folder_id: 'F0', revision: 1 });
        },
        run: (offline, op) => offline.reconcileWorkFolder({ work_id: 'W', folder_id: 'F', folder_title: 'T',
            server_revision: 2, changed: false }, op),
        op: () => createdNow(),
        async after(cache) {
            assert.deepEqual(await value(cache, 'work-folder-state', 'W'),
                { work_id: 'W', folder_id: 'F', revision: 2 });
        },
    },
    {
        name: 'reconcileDeletedFolder',
        targets: [['folder', 'F', 'drop'], ['folder-state', 'F', 'drop']],
        async seed(cache) {
            await cache.putEntity('folder', 'F', { id: 'F', title: 'T' });
            await cache.putEntity('folder-state', 'F', root.prksNewFolderState('F'));
        },
        run: offline => offline.reconcileDeletedFolder({ folder_id: 'F' }),
        async after(cache) {
            assert.equal(await value(cache, 'folder', 'F'), null);
            assert.equal(await value(cache, 'folder-state', 'F'), null);
        },
    },
    /* ---- Positions ---- */
    {
        name: 'reconcileCreatedPosition position-state',
        targets: [['position-state', 'P', 'write'], ['position-edit-base', 'P', 'write']],
        async seed(cache) {
            await cache.putEntity('position-state', 'P', { position_id: 'P', fields: {} });
        },
        run: offline => offline.reconcileCreatedPosition({ position_id: 'P', position: { id: 'P', name: 'N' },
            changed: true }),
        async after(cache) {
            assert.equal((await value(cache, 'position-state', 'P')).fields.name.revision, 0);
            assert.deepEqual((await value(cache, 'position-edit-base', 'P')).fields.name, { value: 'N', revision: 0 });
        },
    },
    {
        name: 'reconcilePositionField',
        targets: [['position-state', 'P', 'write'], ['position-edit-base', 'P', 'write'],
            ['position', 'P', 'write'], ['research-graph-core', 'snapshot', 'write']],
        async seed(cache) {
            await cache.putEntity('position-state', 'P', root.prksNewPositionState('P'));
            await cache.putEntity('position-edit-base', 'P', { position_id: 'P', fields: {
                name: { value: 'Old', revision: 0 }, description: { value: '', revision: 0 } } });
            await cache.putEntity('position', 'P', { id: 'P', name: 'Old' });
            await cache.putEntity('research-graph-core', 'snapshot', graph('position', 'P'));
        },
        run: (offline, op) => offline.reconcilePositionField({ position_id: 'P', field: 'name',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ base_revision: 0, payload: { field: 'name', value: ' New ' } }),
        async after(cache) {
            assert.equal((await value(cache, 'position-state', 'P')).fields.name.revision, 1);
            const base = (await value(cache, 'position-edit-base', 'P')).fields.name;
            assert.deepEqual([base.value, base.revision], ['New', 1]);
            assert.equal((await value(cache, 'position', 'P')).name, 'New');
            assert.equal((await value(cache, 'research-graph-core', 'snapshot')).nodes[0].label, 'New');
        },
    },
    {
        name: 'reconcileDeletedPosition',
        targets: [['position', 'P', 'drop'], ['position-state', 'P', 'drop'], ['position-edit-base', 'P', 'drop']],
        async seed(cache) {
            await cache.putEntity('position', 'P', { id: 'P', name: 'N' });
            await cache.putEntity('position-state', 'P', root.prksNewPositionState('P'));
            await cache.putEntity('position-edit-base', 'P', { position_id: 'P', fields: {} });
        },
        run: offline => offline.reconcileDeletedPosition({ position_id: 'P' }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    },
    /* ---- Arguments ---- */
    {
        name: 'reconcileArgumentField',
        targets: [['argument-state', 'A', 'write'], ['argument-edit-base', 'A', 'write'],
            ['argument', 'A', 'write'], ['research-graph-core', 'snapshot', 'write']],
        async seed(cache) {
            await cache.putEntity('argument-state', 'A', root.prksNewArgumentState('A'));
            await cache.putEntity('argument-edit-base', 'A', { argument_id: 'A', fields: {
                name: { value: 'Old', revision: 0 }, kind: { value: 'argument', revision: 0 },
                main_text: { value: '', revision: 0 } } });
            await cache.putEntity('argument', 'A', { id: 'A', name: 'Old' });
            await cache.putEntity('research-graph-core', 'snapshot', graph('argument', 'A'));
        },
        run: (offline, op) => offline.reconcileArgumentField({ argument_id: 'A', field: 'name',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ base_revision: 0, payload: { field: 'name', value: ' New ' } }),
        async after(cache) {
            assert.equal((await value(cache, 'argument-state', 'A')).fields.name.revision, 1);
            const base = (await value(cache, 'argument-edit-base', 'A')).fields.name;
            assert.deepEqual([base.value, base.revision], ['New', 1]);
            await later();
            assert.equal(await value(cache, 'argument', 'A'), null, 'a rename sweeps the Arguments domain');
            assert.equal((await value(cache, 'research-graph-core', 'snapshot')).nodes[0].label, 'New');
        },
    },
    {
        name: 'reconcileArgumentSources argument-state',
        targets: [['argument-state', 'A', 'write'], ['argument-edit-base', 'A', 'write']],
        async seed(cache) {
            await cache.putEntity('argument-state', 'A', root.prksNewArgumentState('A'));
            await cache.putEntity('argument-edit-base', 'A', { argument_id: 'A', fields: {},
                lists: { sources: { value: '[]', revision: 0 }, targets: null } });
        },
        run: (offline, op) => offline.reconcileArgumentSources({ argument_id: 'A', server_revision: 1,
            changed: false }, op),
        op: () => createdNow({ base_revision: 0, payload: { sources: [{ work_id: 'W-2', pages: '' }] } }),
        async after(cache) {
            assert.equal((await value(cache, 'argument-state', 'A')).sources.revision, 1);
            const base = (await value(cache, 'argument-edit-base', 'A')).lists.sources;
            assert.equal(base.revision, 1);
            assert.ok(root.prksSameArgumentSources(JSON.parse(base.value), [{ work_id: 'W-2', pages: '' }]),
                'the list edit base moves along this device\'s own write');
        },
    },
    {
        name: 'reconcileArgumentTargets argument-state',
        targets: [['argument-state', 'A', 'write'], ['argument-edit-base', 'A', 'write']],
        async seed(cache) {
            await cache.putEntity('argument-state', 'A', root.prksNewArgumentState('A'));
            await cache.putEntity('argument-edit-base', 'A', { argument_id: 'A', fields: {},
                lists: { targets: { value: '[]', revision: 0 }, sources: null } });
        },
        run: (offline, op) => offline.reconcileArgumentTargets({ argument_id: 'A', server_revision: 1,
            changed: false }, op),
        op: () => createdNow({ base_revision: 0, payload: { targets: [{ type: 'position', id: 'P-2', verdict_id: 'supports' }] } }),
        async after(cache) {
            assert.equal((await value(cache, 'argument-state', 'A')).targets.revision, 1);
            const base = (await value(cache, 'argument-edit-base', 'A')).lists.targets;
            assert.equal(base.revision, 1);
            assert.ok(root.prksSameArgumentTargets(JSON.parse(base.value), [{ type: 'position', id: 'P-2', verdict_id: 'supports' }]),
                'the list edit base moves along this device\'s own write');
        },
    },
    {
        name: 'reconcileDeletedArgument',
        targets: [['argument', 'A', 'drop'], ['argument-state', 'A', 'drop'], ['argument-edit-base', 'A', 'drop']],
        async seed(cache) {
            await cache.putEntity('argument', 'A', { id: 'A', name: 'N' });
            await cache.putEntity('argument-state', 'A', root.prksNewArgumentState('A'));
            await cache.putEntity('argument-edit-base', 'A', { argument_id: 'A', fields: {} });
        },
        run: offline => offline.reconcileDeletedArgument({ argument_id: 'A' }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    },
    /* ---- Concepts ---- */
    {
        name: 'reconcileCreatedConcept concept-state',
        targets: [['concept-state', 'C', 'write']],
        async seed(cache) {
            await cache.putEntity('concept-state', 'C', { concept_id: 'C', fields: {} });
        },
        run: offline => offline.reconcileCreatedConcept({ concept_id: 'C', concept: { id: 'C', name: 'N' },
            changed: true }),
        async after(cache) {
            assert.equal((await value(cache, 'concept-state', 'C')).identity_revision, 0);
        },
    },
    {
        name: 'reconcileConceptField concept-state',
        targets: [['concept-state', 'C', 'write']],
        async seed(cache) {
            await cache.putEntity('concept-state', 'C', root.prksNewConceptState('C', { name: 'N' }));
            await cache.putEntity('concept', 'C', { id: 'C', name: 'N', description: 'Old' });
        },
        run: (offline, op) => offline.reconcileConceptField({ concept_id: 'C', field: 'description',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ payload: { value: 'New' } }),
        async after(cache) {
            assert.deepEqual((await value(cache, 'concept-state', 'C')).fields.description,
                { value: 'New', revision: 1 });
        },
    },
    {
        name: 'reconcileConceptIdentity',
        targets: [['concept-state', 'C', 'write'], ['concept', 'C', 'drop'], ['concept', 'C2', 'drop'],
            ['research-graph-core', 'snapshot', 'drop'], ['research-graph-people', 'snapshot', 'drop']],
        async seed(cache, [, id]) {
            await cache.putEntity('concept-state', 'C', root.prksNewConceptState('C', { name: 'Old' }));
            // A failing 'concept' kind would stop at C's own detail before its neighbours.
            if (id !== 'C2') await cache.putEntity('concept', 'C', { id: 'C', name: 'Old', aliases: [] });
            await cache.putEntity('concept', 'C2', { id: 'C2', name: 'Other', parents: [{ id: 'C', name: 'Old' }] });
            await cache.putList('concepts:index', [{ id: 'C', name: 'Old', aliases: [], mention_count: 2 },
                { id: 'C2', name: 'Other', aliases: [], mention_count: 1 }], '');
            await cache.putEntity('research-graph-core', 'snapshot', graph('concept', 'C'));
            await cache.putEntity('research-graph-people', 'snapshot', graph('concept', 'C'));
        },
        run: (offline, op) => offline.reconcileConceptIdentity({ concept_id: 'C', name: 'New', aliases: ['Old'],
            server_revision: 1, changed: true }, op),
        op: () => createdNow(),
        async after(cache) {
            assert.equal((await value(cache, 'concept-state', 'C')).identity_revision, 1);
            for (const [kind, id] of [['concept', 'C'], ['concept', 'C2'], ['research-graph-core', 'snapshot'],
                ['research-graph-people', 'snapshot']]) assert.equal(await value(cache, kind, id), null);
            assert.deepEqual((await cache.getList('concepts:index')).value.map(row => [row.name, row.mention_count]),
                [['New', undefined], ['Other', 1]]);
        },
    },
    {
        name: 'reconcileConceptParents',
        targets: [['concept-state', 'C', 'write'], ['concept', 'C', 'drop'], ['concept', 'PARENT', 'drop'],
            ['concept', 'FORMER', 'drop']],
        async seed(cache) {
            await cache.putEntity('concept-state', 'C', root.prksNewConceptState('C', { name: 'N' }));
            for (const id of ['C', 'PARENT', 'FORMER']) await cache.putEntity('concept', id, { id, name: id });
        },
        run: (offline, op) => offline.reconcileConceptParents({ concept_id: 'C', parent_ids: ['PARENT'],
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ local_context: { previous: ['FORMER'] } }),
        async after(cache) {
            assert.equal((await value(cache, 'concept-state', 'C')).parents_revision, 1);
            for (const id of ['C', 'PARENT', 'FORMER']) assert.equal(await value(cache, 'concept', id), null);
        },
    },
    {
        name: 'reconcileDeletedConcept',
        targets: [['concept', 'C', 'drop'], ['concept-state', 'C', 'drop'], ['concept', 'C2', 'drop']],
        async seed(cache) {
            await cache.putEntity('concept', 'C', { id: 'C', name: 'N' });
            await cache.putEntity('concept-state', 'C', root.prksNewConceptState('C', { name: 'N' }));
            // No catalogue: the neighbour is found in the cache itself.
            await cache.putEntity('concept', 'C2', { id: 'C2', name: 'Other', parents: [{ id: 'C', name: 'N' }] });
        },
        run: offline => offline.reconcileDeletedConcept({ concept_id: 'C' }),
        async after(cache) {
            for (const [kind, id] of [['concept', 'C'], ['concept-state', 'C'], ['concept', 'C2']]) {
                assert.equal(await value(cache, kind, id), null);
            }
        },
    },
    /* ---- Playlists ---- */
    {
        name: 'reconcileCreatedPlaylist playlist-state',
        targets: [['playlist-state', 'L', 'write']],
        async seed(cache) {
            await cache.putEntity('playlist-state', 'L', { playlist_id: 'L', fields: {} });
        },
        run: offline => offline.reconcileCreatedPlaylist({ playlist_id: 'L', playlist: { id: 'L', title: 'T' },
            changed: true }),
        async after(cache) {
            assert.equal((await value(cache, 'playlist-state', 'L')).order_revision, 0);
        },
    },
    {
        name: 'reconcilePlaylistField',
        targets: [['playlist-state', 'L', 'write'], ['playlist-edit-base', 'L', 'write'],
            ['playlist', 'L', 'write']],
        async seed(cache) {
            await cache.putEntity('playlist-state', 'L', root.prksNewPlaylistState('L'));
            await cache.putEntity('playlist-edit-base', 'L', { playlist_id: 'L', fields: {
                title: { value: 'Old', revision: 0 }, description: { value: '', revision: 0 },
                original_url: { value: '', revision: 0 } } });
            await cache.putEntity('playlist', 'L', { id: 'L', title: 'Old', items: [] });
        },
        run: (offline, op) => offline.reconcilePlaylistField({ playlist_id: 'L', field: 'title',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ base_revision: 0, payload: { field: 'title', value: ' New ' } }),
        async after(cache) {
            assert.equal((await value(cache, 'playlist-state', 'L')).fields.title.revision, 1);
            const base = (await value(cache, 'playlist-edit-base', 'L')).fields.title;
            assert.deepEqual([base.value, base.revision], ['New', 1]);
            assert.equal((await value(cache, 'playlist', 'L')).title, 'New');
        },
    },
    {
        name: 'reconcileWorkPlaylist',
        targets: [['work-playlist-state', 'W', 'write'], ['work', 'W', 'write']],
        async seed(cache) {
            await cache.putEntity('work-playlist-state', 'W', { work_id: 'W', playlist_id: 'L0', revision: 1 });
            await cache.putEntity('work', 'W', { id: 'W', playlist_id: 'L0', playlist_title: 'Old' });
        },
        run: (offline, op) => offline.reconcileWorkPlaylist({ work_id: 'W', playlist_id: 'L',
            playlist_title: 'New', server_revision: 2, changed: false }, op),
        op: () => createdNow(),
        async after(cache) {
            assert.equal((await value(cache, 'work-playlist-state', 'W')).revision, 2);
            assert.equal((await value(cache, 'work', 'W')).playlist_title, 'New');
        },
    },
    {
        name: 'reconcilePlaylistOrder with the order',
        targets: [['playlist-state', 'L', 'write'], ['playlist', 'L', 'write']],
        async seed(cache) {
            await cache.putEntity('playlist-state', 'L', root.prksNewPlaylistState('L'));
            await cache.putEntity('playlist', 'L', { id: 'L', title: 'T', items: [{ id: 'W1' }, { id: 'W2' }] });
        },
        run: (offline, op) => offline.reconcilePlaylistOrder({ playlist_id: 'L', work_ids: ['W2', 'W1'],
            server_revision: 1, changed: true }, op),
        op: () => createdNow(),
        async after(cache) {
            assert.equal((await value(cache, 'playlist-state', 'L')).order_revision, 1);
            assert.deepEqual((await value(cache, 'playlist', 'L')).items.map(item => item.id), ['W2', 'W1']);
        },
    },
    {
        name: 'reconcilePlaylistOrder without the order',
        targets: [['playlist', 'L', 'drop']],
        async seed(cache) {
            await cache.putEntity('playlist', 'L', { id: 'L', title: 'T', items: [{ id: 'W1' }] });
        },
        run: (offline, op) => offline.reconcilePlaylistOrder({ playlist_id: 'L', server_revision: 1,
            changed: true }, op),
        op: () => createdNow(),
        async after(cache) {
            assert.equal(await value(cache, 'playlist', 'L'), null);
        },
    },
    {
        name: 'reconcileDeletedPlaylist',
        targets: [['work', 'W', 'write'], ['work-playlist-state', 'W', 'drop'], ['playlist', 'L', 'drop'],
            ['playlist-state', 'L', 'drop'], ['playlist-edit-base', 'L', 'drop']],
        async seed(cache) {
            await cache.putEntity('playlist', 'L', { id: 'L', title: 'T', items: [{ id: 'W' }] });
            await cache.putEntity('playlist-state', 'L', root.prksNewPlaylistState('L'));
            await cache.putEntity('playlist-edit-base', 'L', { playlist_id: 'L', fields: {} });
            await cache.putEntity('work', 'W', { id: 'W', playlist_id: 'L', playlist_title: 'T' });
            await cache.putEntity('work-playlist-state', 'W', { work_id: 'W', playlist_id: 'L', revision: 1 });
        },
        run: offline => offline.reconcileDeletedPlaylist({ playlist_id: 'L' }),
        async after(cache) {
            assert.equal((await value(cache, 'work', 'W')).playlist_id, null);
            for (const [kind, id] of [['work-playlist-state', 'W'], ['playlist', 'L'], ['playlist-state', 'L'],
                ['playlist-edit-base', 'L']]) assert.equal(await value(cache, kind, id), null);
        },
    },
    /* ---- Tags and Works ---- */
    ...['reconcileDeletedTag', 'reconcileMergedTag'].map(method => ({
        name: method,
        targets: [['work', 'W', 'drop'], ['work-tag-options', 'W', 'drop'], ['folder', 'F', 'drop'],
            ['folder-tag-options', 'F', 'drop']],
        async seed(cache) {
            for (const [kind, id] of this.targets) await cache.putEntity(kind, id, { id });
        },
        run: offline => offline[method]({ tag_id: 'T', canonical_tag_id: 'T2',
            affected_work_ids: ['W'], affected_folder_ids: ['F'] }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    })),
    {
        name: 'reconcileDeletedWork',
        targets: ['work', 'work-metadata-state', 'work-source-state', 'work-tag-options', 'work-people-state',
            'work-folder-state', 'work-playlist-state'].map(kind => [kind, 'W', 'drop']),
        async seed(cache) {
            for (const [kind, id] of this.targets) await cache.putEntity(kind, id, { id });
        },
        run: offline => offline.reconcileDeletedWork({ work_id: 'W' }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    },
    {
        name: 'reconcileMergedWork',
        targets: ['work', 'work-metadata-state', 'work-source-state', 'work-tag-options', 'work-people-state',
            'work-folder-state', 'work-playlist-state']
            .flatMap(kind => [[kind, 'W', 'drop'], [kind, 'T', 'drop']]),
        async seed(cache) {
            for (const [kind, id] of this.targets) await cache.putEntity(kind, id, { id });
        },
        run: offline => offline.reconcileMergedWork({ work_id: 'W', target_work_id: 'T' }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    },
    /* ---- People and Person Groups ---- */
    {
        name: 'reconcileDeletedPerson',
        targets: [['person', 'R', 'drop'], ['person-group-memberships', 'R', 'drop']],
        async seed(cache) {
            for (const [kind, id] of this.targets) await cache.putEntity(kind, id, { id });
        },
        run: offline => offline.reconcileDeletedPerson({ person_id: 'R' }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    },
    {
        name: 'reconcileCreatedPersonGroup person-group-state',
        targets: [['person-group-state', 'G', 'write']],
        async seed(cache) {
            await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: {} });
        },
        run: offline => offline.reconcileCreatedPersonGroup({ group_id: 'G', group: { id: 'G', name: 'N' },
            changed: true }),
        async after(cache) {
            assert.equal((await value(cache, 'person-group-state', 'G')).fields.name.revision, 0);
        },
    },
    {
        name: 'reconcilePersonGroupField',
        targets: [['person-group-state', 'G', 'write'], ['person-group', 'G', 'drop']],
        async seed(cache) {
            await cache.putEntity('person-group-state', 'G', root.prksNewPersonGroupState('G'));
            await cache.putEntity('person-group', 'G', { id: 'G', name: 'N', parent_id: null, parent: null });
        },
        run: (offline, op) => offline.reconcilePersonGroupField({ group_id: 'G', field: 'parent_id',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ payload: { value: 'G0' } }),
        async after(cache) {
            assert.equal((await value(cache, 'person-group-state', 'G')).fields.parent_id.revision, 1);
            assert.equal(await value(cache, 'person-group', 'G'), null);
        },
    },
    {
        name: 'reconcileDeletedPersonGroup',
        targets: [['person-group', 'G', 'drop'], ['person-group-state', 'G', 'drop'],
            ['person-group-edit-base', 'G', 'drop']],
        async seed(cache) {
            for (const [kind, id] of this.targets) await cache.putEntity(kind, id, { id });
        },
        run: offline => offline.reconcileDeletedPersonGroup({ group_id: 'G' }),
        async after(cache) {
            for (const [kind, id] of this.targets) assert.equal(await value(cache, kind, id), null);
        },
    },
];

/* A replay MUST NOT repaint what a newer read put in the cache: the first
 * reconcile fails a write, another device then changes the record, this
 * device reads it, and the replayed ACK retires without touching it. */
const REPLAYS = [
    {
        name: 'reconcilePositionField',
        fail: 'research-graph-core',
        async before(cache) {
            await cache.putEntity('position-state', 'P', root.prksNewPositionState('P'));
            await cache.putEntity('position', 'P', { id: 'P', name: 'Old' });
            await cache.putList('positions:index', [{ id: 'P', name: 'Old' }], '');
            await cache.putEntity('research-graph-core', 'snapshot', graph('position', 'P'));
        },
        async newer(cache) {
            const state = root.prksNewPositionState('P');
            state.fields.name.revision = 2;
            await cache.putEntity('position-state', 'P', state);
            await cache.putEntity('position', 'P', { id: 'P', name: 'Newer' });
            await cache.putList('positions:index', [{ id: 'P', name: 'Newer' }], '');
            await cache.putEntity('research-graph-core', 'snapshot', Object.assign(graph('position', 'P'),
                { nodes: [{ id: 'position:P', type: 'position', record_id: 'P', label: 'Newer' }] }));
        },
        run: (offline, op) => offline.reconcilePositionField({ position_id: 'P', field: 'name',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ payload: { value: 'Mine' } }),
        async kept(cache) {
            assert.equal((await value(cache, 'position-state', 'P')).fields.name.revision, 2);
            assert.equal((await value(cache, 'position', 'P')).name, 'Newer');
            assert.equal((await cache.getList('positions:index')).value[0].name, 'Newer');
            assert.equal((await value(cache, 'research-graph-core', 'snapshot')).nodes[0].label, 'Newer');
        },
    },
    {
        name: 'reconcileArgumentField',
        fail: 'research-graph-core',
        async before(cache) {
            await cache.putEntity('argument-state', 'A', root.prksNewArgumentState('A'));
            await cache.putEntity('argument', 'A', { id: 'A', name: 'Old' });
            await cache.putEntity('research-graph-core', 'snapshot', graph('argument', 'A'));
        },
        async newer(cache) {
            const state = root.prksNewArgumentState('A');
            state.fields.name.revision = 2;
            await cache.putEntity('argument-state', 'A', state);
            await cache.putEntity('argument', 'A', { id: 'A', name: 'Newer' });
        },
        run: (offline, op) => offline.reconcileArgumentField({ argument_id: 'A', field: 'name',
            server_revision: 1, changed: true }, op),
        op: () => createdNow({ payload: { value: 'Mine' } }),
        async kept(cache) {
            assert.equal((await value(cache, 'argument-state', 'A')).fields.name.revision, 2);
            /* The rename still happened: the Arguments that embed the name are swept. */
            assert.equal(await cache.getEntity('argument', 'A'), null);
        },
    },
    {
        name: 'reconcileConceptIdentity',
        fail: 'research-graph-core',
        async before(cache) {
            await cache.putEntity('concept-state', 'C', root.prksNewConceptState('C', { name: 'Old' }));
            await cache.putEntity('concept', 'C', { id: 'C', name: 'Old', aliases: [] });
            await cache.putList('concepts:index', [{ id: 'C', name: 'Old', aliases: [] }], '');
            await cache.putEntity('research-graph-core', 'snapshot', graph('concept', 'C'));
        },
        async newer(cache) {
            await cache.putEntity('concept-state', 'C', Object.assign(root.prksNewConceptState('C', { name: 'Newer' }),
                { identity: { name: 'Newer', aliases: [] }, identity_revision: 2 }));
            await cache.putEntity('concept', 'C', { id: 'C', name: 'Newer', aliases: [] });
            await cache.putList('concepts:index', [{ id: 'C', name: 'Newer', aliases: [] }], '');
        },
        run: (offline, op) => offline.reconcileConceptIdentity({ concept_id: 'C', name: 'Mine', aliases: [],
            server_revision: 1, changed: true }, op),
        op: () => createdNow(),
        async kept(cache) {
            assert.equal((await value(cache, 'concept-state', 'C')).identity_revision, 2);
            assert.equal((await value(cache, 'concept', 'C')).name, 'Newer');
            assert.equal((await cache.getList('concepts:index')).value[0].name, 'Newer');
        },
    },
    {
        name: 'reconcileWorkPlaylist',
        fail: 'work',
        async before(cache) {
            await cache.putEntity('work-playlist-state', 'W', { work_id: 'W', playlist_id: 'L0', revision: 0 });
            await cache.putEntity('work', 'W', { id: 'W', playlist_id: 'L0', playlist_title: 'Old' });
        },
        async newer(cache) {
            await cache.putEntity('work-playlist-state', 'W', { work_id: 'W', playlist_id: 'L2', revision: 2 });
            await cache.putEntity('work', 'W', { id: 'W', playlist_id: 'L2', playlist_title: 'Newer' });
        },
        run: (offline, op) => offline.reconcileWorkPlaylist({ work_id: 'W', playlist_id: 'L1',
            playlist_title: 'Mine', server_revision: 1, changed: true }, op),
        op: () => createdNow(),
        async kept(cache) {
            assert.deepEqual(await value(cache, 'work-playlist-state', 'W'),
                { work_id: 'W', playlist_id: 'L2', revision: 2 });
            assert.equal((await value(cache, 'work', 'W')).playlist_title, 'Newer');
        },
    },
    {
        name: 'reconcilePlaylistOrder',
        fail: 'playlist',
        async before(cache) {
            await cache.putEntity('playlist-state', 'L', root.prksNewPlaylistState('L'));
            await cache.putEntity('playlist', 'L', { id: 'L', title: 'T', items: [{ id: 'W1' }, { id: 'W2' }] });
        },
        async newer(cache) {
            await cache.putEntity('playlist-state', 'L', Object.assign(root.prksNewPlaylistState('L'),
                { order_revision: 2 }));
            await cache.putEntity('playlist', 'L', { id: 'L', title: 'T', items: [{ id: 'W1' }, { id: 'W2' }] });
        },
        run: (offline, op) => offline.reconcilePlaylistOrder({ playlist_id: 'L', work_ids: ['W2', 'W1'],
            server_revision: 1, changed: true }, op),
        op: () => createdNow(),
        async kept(cache) {
            assert.equal((await value(cache, 'playlist-state', 'L')).order_revision, 2);
            assert.deepEqual((await value(cache, 'playlist', 'L')).items.map(item => item.id), ['W1', 'W2']);
        },
    },
    /* A create replay: the first reconcile fails its state write, so it
     * writes nothing, not even the catalogue row. Another device then
     * renames the record, or deletes it, and this device reads the newer
     * catalogue and state. The replay keeps the row as read, in its read
     * position, and does not give a deleted record back. */
    ...[
        ['reconcileCreatedFolder', 'folder-state', 'F', 'folders:index', 'title',
            () => Object.assign(root.prksNewFolderState('F'),
                { fields: Object.assign(root.prksNewFolderState('F').fields, { title: { revision: 2 } }) }),
            (offline, op) => offline.reconcileCreatedFolder({ folder_id: 'F', changed: true,
                folder: { id: 'F', title: 'Mine', description: '', parent_id: null } }, op),
            state => state.fields.title.revision,
            row => Object.assign({ description: '', parent_id: null }, row)],
        ['reconcileCreatedPosition', 'position-state', 'P', 'positions:index', 'name',
            () => Object.assign(root.prksNewPositionState('P'),
                { fields: Object.assign(root.prksNewPositionState('P').fields, { name: { revision: 2 } }) }),
            (offline, op) => offline.reconcileCreatedPosition({ position_id: 'P', changed: true,
                position: { id: 'P', name: 'Mine' } }, op),
            state => state.fields.name.revision,
            row => row],
        ['reconcileCreatedConcept', 'concept-state', 'C', 'concepts:index', 'name',
            () => Object.assign(root.prksNewConceptState('C', { name: 'N' }), { identity_revision: 2 }),
            (offline, op) => offline.reconcileCreatedConcept({ concept_id: 'C', changed: true,
                concept: { id: 'C', name: 'Mine' } }, op),
            state => state.identity_revision,
            row => Object.assign({ aliases: [] }, row)],
        ['reconcileCreatedPlaylist', 'playlist-state', 'L', 'playlists:index', 'title',
            () => Object.assign(root.prksNewPlaylistState('L'), { order_revision: 2 }),
            (offline, op) => offline.reconcileCreatedPlaylist({ playlist_id: 'L', changed: true,
                playlist: { id: 'L', title: 'Mine', description: '', item_count: 0 } }, op),
            state => state.order_revision,
            row => Object.assign({ description: '', item_count: 0 }, row)],
        ['reconcileCreatedPersonGroup', 'person-group-state', 'G', 'person-groups:index', 'name',
            () => Object.assign(root.prksNewPersonGroupState('G'),
                { fields: Object.assign(root.prksNewPersonGroupState('G').fields, { name: { revision: 2 } }) }),
            (offline, op) => offline.reconcileCreatedPersonGroup({ group_id: 'G', changed: true,
                group: { id: 'G', name: 'Mine', parent_id: null, member_count: 0 } }, op),
            state => state.fields.name.revision,
            row => Object.assign({ parent_id: null, member_count: 0 }, row)],
    ].flatMap(([name, kind, id, listKey, label, newer, run, revision, shape]) => {
        const other = (rowId, text) => shape({ id: rowId, [label]: text });
        /* Newest first for Playlists, by name elsewhere: either way the
         * renamed row sits between the others. */
        const renamed = [other('A', 'Alpha'), other(id, 'Renamed'), other('Z', 'Zeta')];
        const deleted = [other('A', 'Alpha'), other('Z', 'Zeta')];
        return [['renamed', renamed], ['deleted', deleted]].map(([change, rows]) => ({
            name: name + ' (' + change + ' elsewhere)',
            fail: kind,
            async before(cache) {
                await cache.putEntity(kind, id, { [kind.replace(/-state$/, '').replace('person-group', 'group') + '_id']: id, fields: {} });
                await cache.putList(listKey, [other('A', 'Alpha'), other('Z', 'Zeta')], '');
            },
            op: () => createdNow(),
            async failed(cache) {
                assert.deepEqual((await cache.getList(listKey)).value.map(row => row.id).sort(), ['A', 'Z'],
                    this.name + ' leaves the catalogue as read');
            },
            async newer(cache) {
                await cache.putEntity(kind, id, newer());
                await cache.putList(listKey, rows.map(row => Object.assign({}, row)), '');
            },
            run,
            async kept(cache) {
                assert.equal(revision(await value(cache, kind, id)), 2, this.name + ' keeps the read revision');
                const list = await cache.getList(listKey);
                const held = list ? list.value : null;
                if (change === 'renamed') {
                    assert.deepEqual(held, rows, this.name + ' keeps the read catalogue, in its order');
                } else {
                    assert.ok(!held || !held.some(row => row && row.id === id),
                        this.name + ' does not give the deleted row back');
                }
            },
        }));
    }),
];

async function runReplay(spec) {
    const { cache, offline, fail } = setup();
    await spec.before(cache);
    await later();
    const op = spec.op ? spec.op() : undefined;
    fail.add(spec.fail);
    assert.equal(await spec.run(offline, op), false, spec.name + ': the failed write keeps the row');
    fail.delete(spec.fail);
    if (spec.failed) await spec.failed(cache);
    await later();
    await spec.newer(cache);
    assert.equal(await spec.run(offline, op), true, spec.name + ': the replay retires the row');
    await spec.kept(cache);
}

/* The cache-only edit-base reader MUST NOT serve a base whose delete
 * failed, and an authoritative merge MUST start from nothing and make the
 * entity servable again. */
async function editBaseFence() {
    const cases = [
        ['playlist-edit-base', 'L', 'playlist_id', ['title', 'description', 'original_url'],
            offline => offline.reconcileDeletedPlaylist({ playlist_id: 'L' }),
            () => root.prksAcknowledgedPlaylistBase('L', [])],
        ['person-group-edit-base', 'G', 'group_id', ['name', 'description', 'parent_id'],
            offline => offline.reconcileDeletedPersonGroup({ group_id: 'G' }),
            () => root.prksAcknowledgedPersonGroupBase('G', [])],
        ['position-edit-base', 'P', 'position_id', ['name', 'description'],
            offline => offline.reconcileDeletedPosition({ position_id: 'P' }),
            () => root.prksAcknowledgedPositionBase('P', [])],
        /* An offline Argument base keeps its lists; the field pair is what the edit base holds. */
        ['argument-edit-base', 'A', 'argument_id', ['name', 'kind', 'main_text'],
            offline => offline.reconcileDeletedArgument({ argument_id: 'A' }),
            () => root.prksAcknowledgedArgumentBase('A', []).then(base => base && base.fields.name)],
    ];
    for (const [kind, id, key, names, run, readBase] of cases) {
        const { cache, offline, fail } = setup();
        const base = { [key]: id, fields: Object.fromEntries(names.map(name => [name, { value: 'Old', revision: 3 }])) };
        await cache.putEntity(kind, id, base);
        root.prksOfflinePeekEntity = (k, i) => offline.peekEntity(k, i);
        root.prksOfflineCacheEditBase = (k, i, read) => offline.cacheEditBase(k, i, read);
        /* An offline Position or Argument base also needs the cached detail that shows it. */
        const shown = { position: { id, name: 'Old', description: 'Old' },
            argument: { id, name: 'Old', kind: 'Old', main_text: 'Old', sources: [], targets: [] },
            'argument-state': kind === 'argument-edit-base' ? Object.assign(root.prksNewArgumentState(id),
                { fields: { name: { revision: 3 }, kind: { revision: 3 }, main_text: { revision: 3 } } }) : null };
        root.prksOfflineReadEntity = async k => ({ value: shown[k] || null, source: 'cache' });
        assert.notEqual(await readBase(), null, kind + ': the populated base is served before the delete');
        fail.add(kind);
        assert.equal(await run(offline), false, kind + ': the failed delete keeps the row');
        fail.delete(kind);
        assert.notEqual(await value(cache, kind, id), null, kind + ': the stale base is still on disk');
        assert.equal(await offline.peekEntity(kind, id), null, kind + ': the cache-only reader does not serve it');
        assert.equal(await readBase(), null, kind + ': the offline edit base is unknown');
        /* The first field is read; the others are not, and a merge from the stale base would keep them. */
        const read = Object.fromEntries(names.map((name, at) => [name, at ? null : { value: 'New', revision: 5 }]));
        assert.equal(await offline.cacheEditBase(kind, id, { fields: read }), true);
        assert.deepEqual(await offline.peekEntity(kind, id), { [key]: id, fields: read },
            kind + ': the merge does not start from the stale base, and the merged base is served again');
    }
    const { cache, offline } = setup();
    assert.equal(await offline.cacheEditBase('work', 'W', { fields: { title: { value: 'T', revision: 1 } } }), false,
        'the edit-base command writes no other kind');
    assert.equal(await value(cache, 'work', 'W'), null);
}

/* The people Graph snapshot is swept after an Argument rename, so its
 * label is not a required write. */
async function argumentPeopleGraphOptional() {
    const { cache, offline, fail } = setup();
    await cache.putEntity('argument-state', 'A', root.prksNewArgumentState('A'));
    await cache.putEntity('research-graph-people', 'snapshot', graph('argument', 'A'));
    await later();
    fail.add('research-graph-people');
    assert.equal(await offline.reconcileArgumentField({ argument_id: 'A', field: 'name', server_revision: 1,
        changed: true }, createdNow({ payload: { value: 'New' } })), true,
    'a failed people Graph label does not keep the row');
}

/* A merge MUST fence both Works before it drops them: a GET of either begun
 * before the merge answered MUST NOT publish its pre-merge value after it. */
async function mergedWorkReadOrdering() {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    for (const [kind, id] of [['work', 'T'], ['work-metadata-state', 'T'], ['work', 'W']]) {
        const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
            indexedDB: createFakeIndexedDBFactory() }));
        let answer;
        const offline = createPrksOfflineRuntime({ store: cache, window: null,
            setTimeout: () => 0, clearTimeout: () => {},
            prksRequest: () => new Promise(resolve => { answer = resolve; }) });
        await cache.putEntity(kind, id, { id, private_notes: 'Before the merge' });
        const read = offline.readThroughEntity(kind, id, '/api/test/' + id, {});
        await later();
        assert.equal(await offline.reconcileMergedWork({ work_id: 'W', target_work_id: 'T' }), true);
        answer(ok({ id, private_notes: 'Before the merge' }));
        await read;
        await later();
        assert.equal(await value(cache, kind, id), null,
            kind + ' ' + id + ': a GET begun before the merge does not publish its older value');
    }
}

/* While a merge awaits the source deletion, neither Work's cached copy may be
 * served or peeked. A fresh server read MUST make it servable again. */
async function mergedWorkFenceWindow() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    let online = false;
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        setTimeout: () => 0, clearTimeout: () => {},
        prksRequest: async () => {
            if (!online) throw new Error('no network in this test');
            return { ok: true, status: 200, json: async () => ({ id: 'T', title: 'Merged' }) };
        } });
    await cache.putEntity('work', 'T', { id: 'T', title: 'Before the merge' });
    await cache.putEntity('work', 'W', { id: 'W', title: 'Source' });
    await later();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    pushCacheHook(cache, 'deleteEntity', async ([kind, id]) => {
        if (id === 'W') await held;
    });
    const merged = offline.reconcileMergedWork({ work_id: 'W', target_work_id: 'T' });
    await later();
    assert.equal(await servedOffline(offline, 'work', 'T'), false,
        'the pre-merge target is not served while the source deletion is pending');
    assert.equal(await offline.peekEntity('work', 'T'), null,
        'the pre-merge target is not peeked while the source deletion is pending');
    release();
    assert.equal(await merged, true);
    unhookCache(cache, 'deleteEntity');
    online = true;
    offline.noteRequestSuccess();
    assert.equal((await offline.readThroughEntity('work', 'T', '/api/test/T', {})).source, 'server');
    /* The read publishes to the cache without awaiting it. */
    for (let i = 0; i < 20 && !await value(cache, 'work', 'T'); i += 1) await later();
    await later();
    const fresh = await offline.peekEntity('work', 'T');
    assert.equal(fresh && fresh.title, 'Merged', 'a fresh server read makes the target servable again');
}

/* A merge MUST fence the collections that show the source before its first
 * await, and MUST NOT retire while one of their sweeps failed: a restarted
 * runtime would serve the old list again with nothing left to replay. */
/* A Person merge drops every cached Work and its people state, even when
 * neither Person's snapshot names the Works it credits; a failed sweep
 * keeps the refusal queued. */
async function mergedPersonDropsWorks() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const runtime = () => createPrksOfflineRuntime({ store: cache, window: null,
        setTimeout: () => 0, clearTimeout: () => {},
        prksRequest: async () => { throw new Error('no network in this test'); } });
    await cache.putEntity('work', 'W', { id: 'W', title: 'Credited' });
    await cache.putEntity('work-people-state', 'W', { work_id: 'W', scopes: [] });
    await cache.putEntity('person', 'T', { id: 'T', first_name: 'Kept' });
    // Group G's state from before the merge: S a member, T not.
    await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: {},
        members: [{ person_id: 'S', present: true, revision: 1 }] });
    await later();
    pushCacheHook(cache, 'deleteEntitiesByKind', ([kind]) => (kind === 'work-people-state' ? false : undefined));
    assert.equal(await runtime().reconcileMergedPerson({ person_id: 'S', target_person_id: 'T' }), false,
        'a failed sweep keeps the refusal queued');
    unhookCache(cache, 'deleteEntitiesByKind');
    assert.equal(await runtime().reconcileMergedPerson({ person_id: 'S', target_person_id: 'T' }), true);
    for (const [kind, id] of [['work', 'W'], ['work-people-state', 'W'], ['person', 'T'],
        ['person-group-state', 'G']]) {
        assert.equal(await value(cache, kind, id), null, kind + ' ' + id + ' is dropped');
    }
}

/* A Person merge this device sent keeps a durable repair until the cache
 * matches, and a restarted page finishes it. */
async function mergedPersonRepairSurvivesRestart() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const localFactory = createFakeIndexedDBFactory();
    const local = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: localFactory });
    const page = () => {
        const held = local();
        return createPrksOfflineRuntime({ store: cache, window: null,
            setTimeout: () => 0, clearTimeout: () => {},
            mergeRepairs: { record: held.recordMergeRepair, list: held.listMergeRepairs,
                clear: held.clearMergeRepair },
            prksRequest: async () => { throw new Error('no network in this test'); } });
    };
    await cache.putEntity('work', 'W', { id: 'W', title: 'Credited' });
    await later();
    pushCacheHook(cache, 'deleteEntitiesByKind', ([kind]) => (kind === 'work' ? false : undefined));
    const merge = { person_id: 'S', target_person_id: 'T' };
    assert.equal(await page().settleMergedPerson(merge), false, 'the failed sweep is reported');
    assert.deepEqual(await local().listMergeRepairs(), [merge], 'and kept as a durable repair');

    assert.equal(await servedOffline(page(), 'work', 'W'), false, 'a restarted page does not serve the stale Work');
    unhookCache(cache, 'deleteEntitiesByKind');
    assert.equal(await servedOffline(page(), 'work', 'W'), false, 'nothing is served while the repair runs');
    for (let i = 0; i < 20 && await cache.getEntity('work', 'W'); i += 1) await later();
    assert.equal(await value(cache, 'work', 'W'), null, 'the restarted page repairs the cache');
    for (let i = 0; i < 20 && (await local().listMergeRepairs()).length; i += 1) await later();
    assert.deepEqual(await local().listMergeRepairs(), [], 'and retires the durable repair');
}

/* A merge whose answer never arrived. The attempt recorded before sending
 * outlives the page that sent it: every later page drops and hides what
 * either side cached until the server proves how the attempt ended. A
 * refused merge leaves no record. */
function attemptWorld() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const localFactory = createFakeIndexedDBFactory();
    const local = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: localFactory });
    const world = { cache, local, clock: 1000, outcomes: {}, asked: [], reads: {}, pages: [] };
    // One BroadcastChannel endpoint per page: a message reaches every other page.
    world.channel = () => {
        const endpoint = { listeners: [] };
        world.pages.push(endpoint);
        endpoint.post = pair => world.pages.forEach(other => {
            if (other !== endpoint) other.listeners.forEach(fn => setTimeout(() => fn(pair), 0));
        });
        endpoint.subscribe = fn => { endpoint.listeners.push(fn); };
        return endpoint;
    };
    world.page = () => {
        const held = local();
        return createPrksOfflineRuntime({ store: cache, window: null, now: () => world.clock,
            setTimeout: () => 0, clearTimeout: () => {}, mergeChannel: world.channel(),
            mergeRepairs: { record: held.recordMergeRepair, list: held.listMergeRepairs,
                clear: held.clearMergeRepair },
            prksRequest: async (path, init) => {
                const closing = /^\/api\/request-outcomes\/([^/]+)\/close$/.exec(path);
                if (closing && init && init.method === 'POST' && world.outcomes[closing[1]]) {
                    world.asked.push(closing[1]);
                    const body = { request_key: closing[1], outcome: world.outcomes[closing[1]] };
                    return { ok: true, status: 200, json: async () => body };
                }
                if (world.reads[path]) {
                    const body = world.reads[path];
                    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
                        headers: { get: () => 'application/json' } };
                }
                throw new Error('no network for ' + path);
            } });
    };
    world.listed = async () => (await local().listMergeRepairs())
        .map(row => (row.person_id || row.work_id) + (row.attempt ? ':' + row.attempt_id : '')).sort();
    world.settled = async () => {
        for (let i = 0; i < 60 && (await local().listMergeRepairs()).length; i += 1) await later();
    };
    return world;
}

async function mergeAnswerLostBeforeReload() {
    const world = attemptWorld();
    const { cache } = world;
    const seed = async () => {
        await cache.putEntity('work', 'W', { id: 'W', title: 'Credited' });
        await cache.putEntity('person', 'S', { id: 'S', first_name: 'Gone' });
        await cache.putEntity('work', 'WS', { id: 'WS', title: 'Merged away' });
        await later();
    };
    const drained = async () => {
        for (let i = 0; i < 20 && (await cache.getEntity('work', 'W') || await cache.getEntity('work', 'WS'));
            i += 1) await later();
    };
    const person = { person_id: 'S', target_person_id: 'T', attempt_id: 'a-person' };
    const work = { work_id: 'WS', target_work_id: 'WT', attempt_id: 'a-work' };
    await seed();
    const sender = world.page();
    assert.equal(await sender.beginMerge(person), true, 'the attempt is durable before the merge is sent');
    assert.equal(await sender.beginMerge(work), true);
    assert.equal(await sender.beginMerge({ person_id: 'S', target_person_id: 'T' }), false, 'an attempt names its id');
    assert.equal(await sender.beginMerge({ person_id: 'S', attempt_id: 'x' }), false, 'and both sides');

    assert.equal(await servedOffline(world.page(), 'work', 'W'), false, 'the next page serves no stale Work');
    await drained();
    assert.equal(await value(cache, 'person', 'S'), null, 'it drops the merged Person');
    assert.equal(await value(cache, 'work', 'WS'), null, 'and the merged Work');
    await later();
    assert.deepEqual(await world.listed(), ['S:a-person', 'WS:a-work'], 'and keeps both attempts: the outcome is unknown');

    await seed();
    assert.equal(await servedOffline(world.page(), 'work', 'W'), false, 'a refill before the merge commits is not served');

    world.clock += 3 * 60 * 1000;
    world.outcomes = { 'a-person': 'committed', 'a-work': 'closed' };
    await world.page().peekEntity('work', 'W');
    await world.settled();
    assert.deepEqual(world.asked.sort(), ['a-person', 'a-work'], 'an old attempt is closed on the server');
    assert.deepEqual(await world.listed(), [],
        'a committed merge is repaired and settled, and one that can no longer commit is dropped');
}

/* The page that found an attempt keeps hiding what its merge changes: a read
 * made before the merge commits must not be served offline later. The
 * outcome comes from the server when the page is back online. */
async function openAttemptHidesARefillInTheSamePage() {
    for (const outcome of ['committed', 'closed']) {
        const world = attemptWorld();
        const { cache } = world;
        const attempt = { person_id: 'S', target_person_id: 'T', attempt_id: 'live-' + outcome };
        assert.equal(await world.page().beginMerge(attempt), true);
        const survivor = world.page();
        assert.equal(await survivor.peekEntity('work', 'W'), null);
        // The sweep the attempt starts ends before the read below begins.
        for (let i = 0; i < 40; i += 1) await later();
        world.reads['/api/works/W'] = { id: 'W', title: 'Still credits S' };
        const read = await survivor.readThroughEntity('work', 'W', '/api/works/W');
        assert.equal(read.source, 'server', outcome + ': a read before the merge commits answers from the server');
        for (let i = 0; i < 20 && !await cache.getEntity('work', 'W'); i += 1) await later();
        assert.ok(await cache.getEntity('work', 'W'), 'and refills the cache');
        assert.equal(await servedOffline(survivor, 'work', 'W'), false, 'which this page never serves offline');
        assert.equal(await survivor.peekEntity('work', 'W'), null, 'nor peeks');
        assert.deepEqual(world.asked, [], 'a young attempt is not closed: its page may still be sending it');

        world.clock += 3 * 60 * 1000;
        world.outcomes[attempt.attempt_id] = outcome;
        survivor.noteRequestSuccess();
        await world.settled();
        assert.deepEqual(world.asked, [attempt.attempt_id], 'the reconnect closes the attempt');
        assert.deepEqual(await world.listed(), []);
        if (outcome === 'committed') {
            for (let i = 0; i < 20 && await cache.getEntity('work', 'W'); i += 1) await later();
            assert.equal(await value(cache, 'work', 'W'), null, 'a merge that committed drops the refill');
        } else {
            assert.equal(await servedOffline(survivor, 'work', 'W'), true,
                'a merge that can no longer commit leaves the refill servable');
        }
    }
}

/* A committed attempt is dropped only once its merge's repair is done or
 * durable: a reload must always find one of the two. */
async function committedAttemptKeepsItsRecord() {
    const world = attemptWorld();
    const held = world.local();
    let recordFails = true;
    const timers = [];
    pushCacheHook(world.cache, 'deleteEntitiesByKind', () => false);
    const page = createPrksOfflineRuntime({ store: world.cache, window: null, now: () => world.clock,
        setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
        mergeRepairs: {
            record: async repair => {
                if (!repair.attempt && recordFails) throw new Error('local store write failed');
                return held.recordMergeRepair(repair);
            },
            list: held.listMergeRepairs, clear: held.clearMergeRepair,
        },
        prksRequest: async () => { throw new Error('no network in this test'); } });
    const retries = async () => {
        timers.splice(0).forEach(fn => fn());
        for (let i = 0; i < 100; i += 1) await later();
    };
    const attempt = { person_id: 'S', target_person_id: 'T', attempt_id: 'kept' };
    assert.equal(await page.beginMerge(attempt), true);
    assert.equal(await page.commitMerge(attempt), false, 'the repair and its record both failed');
    assert.deepEqual(await world.listed(), ['S:kept'], 'so the attempt stays for a reload to find');
    recordFails = false;
    await retries();
    assert.deepEqual(await world.listed(), ['S'], 'a retry makes the repair durable and retires the attempt');
    unhookCache(world.cache, 'deleteEntitiesByKind');
    await retries();
    assert.deepEqual(await world.listed(), [], 'and the repair is done without another call');
    await world.cache.putEntity('work', 'W', { id: 'W', title: 'Read after the merge' });
    assert.equal(await servedOffline(page, 'work', 'W'), true, 'so this page serves its cache again');
}

/* An attempt another page resolved may have merged. A read this page began
 * before that commit must not publish afterwards. */
async function attemptResolvedElsewhereFencesLateReads() {
    const world = attemptWorld();
    const { cache } = world;
    const attempt = { person_id: 'S', target_person_id: 'T', attempt_id: 'elsewhere' };
    const sender = world.page();
    assert.equal(await sender.beginMerge(attempt), true);
    let answer = null;
    const held = world.local();
    const observer = createPrksOfflineRuntime({ store: cache, window: null, now: () => world.clock,
        setTimeout: () => 0, clearTimeout: () => {},
        mergeRepairs: { record: held.recordMergeRepair, list: held.listMergeRepairs,
            clear: held.clearMergeRepair },
        prksRequest: async path => {
            if (path !== '/api/works/W') throw new Error('no network for ' + path);
            const body = await new Promise(resolve => { answer = resolve; });
            return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
                headers: { get: () => 'application/json' } };
        } });
    assert.equal(await observer.peekEntity('work', 'W'), null);
    for (let i = 0; i < 40; i += 1) await later();
    const late = observer.readThroughEntity('work', 'W', '/api/works/W');
    for (let i = 0; i < 20 && !answer; i += 1) await later();
    assert.equal(await sender.commitMerge(attempt), true, 'the sending page commits and settles');
    assert.deepEqual(await world.listed(), [], 'and clears its attempt');
    await observer.peekEntity('work', 'X');
    answer({ id: 'W', title: 'Read before the merge committed' });
    assert.equal((await late).source, 'server');
    for (let i = 0; i < 20; i += 1) await later();
    assert.equal(await value(cache, 'work', 'W'), null, 'the late read does not refill the cache');
    assert.equal(await servedOffline(observer, 'work', 'W'), false, 'and nothing stale is served');
}

/* A page that never listed the attempt still fences the merged pair once
 * another page commits it: its read begun before the commit must not publish. */
async function commitElsewhereFencesAnUnlistedRead() {
    const world = attemptWorld();
    const { cache } = world;
    const attempt = { person_id: 'S', target_person_id: 'T', attempt_id: 'unlisted' };
    const sender = world.page();
    let answer = null;
    const held = world.local();
    const observer = createPrksOfflineRuntime({ store: cache, window: null, now: () => world.clock,
        setTimeout: () => 0, clearTimeout: () => {}, mergeChannel: world.channel(),
        mergeRepairs: { record: held.recordMergeRepair, list: held.listMergeRepairs,
            clear: held.clearMergeRepair },
        prksRequest: async path => {
            if (path !== '/api/works/W') throw new Error('no network for ' + path);
            const body = await new Promise(resolve => { answer = resolve; });
            return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
                headers: { get: () => 'application/json' } };
        } });
    const late = observer.readThroughEntity('work', 'W', '/api/works/W');
    for (let i = 0; i < 20 && !answer; i += 1) await later();
    assert.equal(await sender.beginMerge(attempt), true);
    assert.equal(await sender.commitMerge(attempt), true, 'the sending page commits and settles');
    assert.deepEqual(await world.listed(), [], 'and clears its records before the observer lists them');
    for (let i = 0; i < 10; i += 1) await later();
    answer({ id: 'W', title: 'Read before the merge committed' });
    assert.equal((await late).source, 'server');
    for (let i = 0; i < 20; i += 1) await later();
    assert.equal(await value(cache, 'work', 'W'), null, 'the late read does not refill the cache');
    assert.equal(await servedOffline(world.page(), 'work', 'W'), false, 'and a later page serves nothing stale');
}

/* Online views, such as Research Projects and highlights, learn of each merge in every page. */
async function everyPageHearsACommittedMerge() {
    const world = attemptWorld();
    const sender = world.page();
    const observer = world.page();
    const heard = [];
    sender.onMergeLearned(() => heard.push('sender'));
    observer.onMergeLearned(() => heard.push('observer'));
    const attempt = { person_id: 'S', target_person_id: 'T', attempt_id: 'told' };
    assert.equal(await sender.beginMerge(attempt), true);
    assert.equal(await sender.commitMerge(attempt), true);
    for (let i = 0; i < 20; i += 1) await later();
    assert.deepEqual(heard.sort(), ['observer', 'sender'], 'each page hears the merge once');

    const lost = { person_id: 'S2', target_person_id: 'T', attempt_id: 'lost' };
    world.outcomes.lost = 'committed';
    assert.equal(await sender.beginMerge(lost), true);
    assert.equal(await sender.holdMerge(lost), true);
    for (let i = 0; i < 20; i += 1) await later();
    assert.deepEqual(world.asked, ['lost']);
    assert.deepEqual(heard.sort(), ['observer', 'observer', 'sender', 'sender'], 'so does a lost answer that a close proved committed');
}

/* A close that fails while the page stays online is tried again: no
 * reconnect would resolve the attempt otherwise. */
async function failedCloseIsRetriedOnline() {
    const world = attemptWorld();
    const attempt = { person_id: 'S', target_person_id: 'T', attempt_id: 'retried' };
    assert.equal(await world.page().beginMerge(attempt), true);
    world.clock += 3 * 60 * 1000;
    const timers = [];
    const answers = [{ ok: false, status: 503 }, { ok: true, status: 200, json: async () => 'not an outcome' },
        { ok: true, status: 200, json: async () => ({ request_key: 'retried', outcome: 'committed' }) }];
    const held = world.local();
    const page = createPrksOfflineRuntime({ store: world.cache, window: null, now: () => world.clock,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
        mergeRepairs: { record: held.recordMergeRepair, list: held.listMergeRepairs,
            clear: held.clearMergeRepair },
        prksRequest: async path => {
            if (!/^\/api\/request-outcomes\/retried\/close$/.test(path)) throw new Error('no network for ' + path);
            world.asked.push(path);
            return answers.shift();
        } });
    await page.peekEntity('work', 'W');
    const closes = async count => {
        for (let i = 0; i < 40 && world.asked.length < count; i += 1) await later();
        for (let i = 0; i < 10; i += 1) await later();
    };
    await closes(1);
    assert.equal(world.asked.length, 1, 'an old attempt is closed at once');
    assert.deepEqual(await world.listed(), ['S:retried'], 'a failed close keeps the attempt');
    const retry = () => {
        const next = timers.filter(t => t.ms >= 3000).pop();
        assert.ok(next, 'and schedules a retry');
        timers.splice(timers.indexOf(next), 1);
        next.fn();
    };
    retry();
    await closes(2);
    assert.deepEqual(await world.listed(), ['S:retried'], 'an answer without an outcome is a failure too');
    retry();
    await closes(3);
    await world.settled();
    assert.equal(world.asked.length, 3, 'the page stayed online and closed it again');
    assert.deepEqual(await world.listed(), [], 'a proven merge is repaired and settled');
}

/* Settling and abandoning act on one attempt only. */
async function mergeAttemptsAreExact() {
    const world = attemptWorld();
    const pair = { person_id: 'S', target_person_id: 'T' };
    const first = Object.assign({ attempt_id: 'g1' }, pair);
    const second = Object.assign({ attempt_id: 'g2' }, pair);
    const sender = world.page();
    const other = world.page();
    assert.equal(await sender.beginMerge(first), true);
    assert.equal(await other.beginMerge(second), true, 'a second attempt of the same pair keeps the first');
    assert.deepEqual(await world.listed(), ['S:g1', 'S:g2']);
    await sender.abandonMerge(first);
    assert.deepEqual(await world.listed(), ['S:g2'], 'a late refusal of the first drops only the first');
    await world.local().recordMergeRepair(pair);
    assert.equal(await sender.beginMerge(Object.assign({ attempt_id: 'g3' }, pair)), true);
    assert.deepEqual(await world.listed(), ['S', 'S:g2', 'S:g3'], 'beginning never overwrites a committed repair');
    await other.abandonMerge(second);
    await sender.abandonMerge({ person_id: 'S', target_person_id: 'X', attempt_id: 'g3' });
    assert.deepEqual(await world.listed(), ['S', 'S:g3'], 'an abandon names its pair as well as its id');
    assert.equal(await sender.holdMerge(Object.assign({ attempt_id: 'g3' }, pair)), true, 'a lost answer repairs now');
    assert.deepEqual(await world.listed(), ['S', 'S:g3'], 'and keeps the attempt while it is offline');
    await assert.rejects(world.local().recordMergeRepair(Object.assign({ attempt: true }, pair)),
        /Not a merge/, 'an attempt without its id is not stored');
}

async function mergedWorkCollectionSweep() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const runtime = () => createPrksOfflineRuntime({ store: cache, window: null,
        setTimeout: () => 0, clearTimeout: () => {},
        prksRequest: async () => { throw new Error('no network in this test'); } });
    await cache.putList('recent:index', [{ id: 'W', title: 'Source' }], '');
    await cache.putEntity('work', 'W', { id: 'W', title: 'Source' });
    await later();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    pushCacheHook(cache, 'deleteEntity', async ([kind, id]) => {
        if (id === 'W') await held;
    });
    pushCacheHook(cache, 'deleteList', ([key]) => (key === 'recent:index' ? false : undefined));
    const first = runtime();
    const merged = first.reconcileMergedWork({ work_id: 'W', target_work_id: 'T' });
    await later();
    first.noteRequestFailure();
    const read = await first.readThroughList('recent:index', '/api/recent',
        { domain: 'recent', validate: Array.isArray, preferCacheWhenOffline: true }).catch(() => null);
    assert.notEqual(read && read.source, 'cache', 'Recent is not served while the source deletion is pending');
    release();
    assert.equal(await merged, false, 'a failed collection sweep keeps the refusal queued');
    unhookCache(cache, 'deleteEntity');
    unhookCache(cache, 'deleteList');
    assert.equal(await runtime().reconcileMergedWork({ work_id: 'W', target_work_id: 'T' }), true,
        'the replay after a restart retires it');
    assert.equal(await cache.getList('recent:index'), null, 'the replay sweeps Recent');
}

/* A merge this device POSTed has no queue row to replay. A repair whose sweep
 * failed MUST survive a restart in the durable local store, MUST keep the
 * stale list from being served on the next page, and MUST retire once the
 * sweep succeeds. */
async function mergedWorkRepairSurvivesRestart() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const localFactory = createFakeIndexedDBFactory();
    const page = () => {
        const local = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: localFactory });
        return createPrksOfflineRuntime({ store: cache, window: null,
            setTimeout: () => 0, clearTimeout: () => {},
            mergeRepairs: { record: local.recordMergeRepair, list: local.listMergeRepairs,
                clear: local.clearMergeRepair },
            prksRequest: async () => { throw new Error('no network in this test'); } });
    };
    const servedRecent = async offline => {
        offline.noteRequestFailure();
        const read = await offline.readThroughList('recent:index', '/api/recent',
            { domain: 'recent', validate: Array.isArray }).catch(() => null);
        return !!(read && read.source === 'cache');
    };
    await cache.putList('recent:index', [{ id: 'W', title: 'Source' }], '');
    await later();
    pushCacheHook(cache, 'deleteList', ([key]) => (key === 'recent:index' ? false : undefined));
    const merge = { work_id: 'W', target_work_id: 'T', manifestations_moved: 1 };
    assert.equal(await page().settleMergedWork(merge), false, 'the failed sweep is reported');

    assert.equal(await servedRecent(page()), false, 'a restarted page does not serve the stale Recent');

    unhookCache(cache, 'deleteList');
    const healed = page();
    assert.equal(await servedRecent(healed), false, 'nothing is served while the repair runs');
    for (let i = 0; i < 20 && await cache.getList('recent:index'); i += 1) await later();
    assert.equal(await cache.getList('recent:index'), null, 'the restarted page repairs Recent');
    const local = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: localFactory });
    for (let i = 0; i < 20 && (await local.listMergeRepairs()).length; i += 1) await later();
    assert.deepEqual(await local.listMergeRepairs(), [], 'and retires the durable repair');

    /* Within one page the repair retries on its own, with no dialog. */
    await cache.putList('recent:index', [{ id: 'V', title: 'Source' }], '');
    await later();
    pushCacheHook(cache, 'deleteList', ([key]) => (key === 'recent:index' ? false : undefined));
    const timers = [];
    const live = createPrksOfflineRuntime({ store: cache, window: null,
        setTimeout: fn => timers.push(fn), clearTimeout: () => {},
        mergeRepairs: { record: local.recordMergeRepair, list: local.listMergeRepairs,
            clear: local.clearMergeRepair },
        prksRequest: async () => { throw new Error('no network in this test'); } });
    assert.equal(await live.settleMergedWork({ work_id: 'V', target_work_id: 'T' }), false);
    assert.equal(timers.length, 1, 'a retry is scheduled');
    unhookCache(cache, 'deleteList');
    timers.shift()();
    for (let i = 0; i < 20 && (await local.listMergeRepairs()).length; i += 1) await later();
    assert.equal(await cache.getList('recent:index'), null, 'the retry repairs Recent');
    assert.deepEqual(await local.listMergeRepairs(), [], 'and retires the durable repair');
}

/* Until this page knows which merges still need repair, no cached copy may be
 * served: not after the listing outlives the watermark timeout, and not after
 * it fails. A later listing that succeeds fences them and lets the rest serve. */
async function mergeRepairDiscoveryGatesTheCache() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    await cache.putEntity('work', 'W', { id: 'W', title: 'Merged away' });
    await cache.putEntity('work', 'X', { id: 'X', title: 'Unrelated' });
    await later();
    const pendingRepairs = [{ work_id: 'W', target_work_id: 'T' }];
    const page = list => {
        const timers = [];
        const offline = createPrksOfflineRuntime({ store: cache, window: null,
            setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
            mergeRepairs: { list, record: async () => {}, clear: async () => {} },
            prksRequest: async () => { throw new Error('no network in this test'); } });
        const timeout = () => timers.filter(t => t.ms === 1000).forEach(t => t.fn());
        return { offline, timeout };
    };

    let answer;
    let slowLists = 0;
    const slow = page(() => {
        slowLists += 1;
        return slowLists === 1 ? new Promise(resolve => { answer = resolve; }) : Promise.resolve(pendingRepairs);
    });
    const peek = slow.offline.peekEntity('work', 'W');
    slow.offline.noteRequestFailure();
    const read = slow.offline.readThroughEntity('work', 'W', '/api/test/W', {}).catch(() => null);
    await later();
    const other = slow.offline.peekEntity('work', 'X');
    slow.timeout();
    assert.notEqual((await read || {}).source, 'cache', 'a slow listing does not let an offline fallback serve');
    answer(pendingRepairs);
    assert.equal(await peek, null, 'a peek waits for the listing, which fences the merged Work');
    assert.equal((await other || {}).title, 'Unrelated', 'and then serves the rest');
    await later();
    assert.equal(await slow.offline.peekEntity('work', 'W'), null, 'the merged Work stays fenced');
    assert.equal((await slow.offline.peekEntity('work', 'X') || {}).title, 'Unrelated', 'and lets the rest serve');

    let lists = 0;
    const failing = page(async () => {
        lists += 1;
        if (lists === 1) throw new Error('local store unavailable');
        return pendingRepairs;
    });
    assert.equal(await failing.offline.peekEntity('work', 'X'), null, 'a failed listing serves nothing');
    assert.equal((await failing.offline.peekEntity('work', 'X') || {}).title, 'Unrelated',
        'the next read lists again and serves once it succeeds');
    assert.equal(await failing.offline.peekEntity('work', 'W'), null, 'with the merged Work fenced');
    assert.equal(lists, 3, 'each read lists again: another page may have recorded a merge since');
}

/* A repair whose durable record failed to land MUST write it again with
 * each retry, or a reload would find nothing to fence. */
async function mergeRepairRecordIsRetried() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    await cache.putList('recent:index', [{ id: 'W', title: 'Source' }], '');
    await later();
    pushCacheHook(cache, 'deleteList', ([key]) => (key === 'recent:index' ? false : undefined));
    const stored = [];
    let writes = 0;
    const timers = [];
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
        mergeRepairs: {
            record: async repair => {
                writes += 1;
                if (writes === 1) throw new Error('local store write failed');
                stored.push(repair);
            },
            list: async () => stored.slice(), clear: async () => {},
        },
        prksRequest: async () => { throw new Error('no network in this test'); } });
    assert.equal(await offline.settleMergedWork({ work_id: 'W', target_work_id: 'T' }), false);
    assert.deepEqual(stored, [], 'the first record write failed');
    assert.equal(timers.length, 1, 'a retry is scheduled');
    timers.shift()();
    for (let i = 0; i < 20 && !stored.length; i += 1) await later();
    assert.deepEqual(stored, [{ work_id: 'W', target_work_id: 'T' }], 'the retry writes the record again');
    unhookCache(cache, 'deleteList');
}

/* A Playlist field ACK MUST fence the body before it reads it. A GET begun
 * before the server applied the edit MUST NOT publish its older body once the
 * ACK retires, and a body published after the ACK's read MUST NOT be
 * overwritten with the ACK's value. */
async function playlistBodyOrdering() {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    const body = title => ({ id: 'L', title, description: '', original_url: null, item_count: 0, items: [] });
    const ack = { playlist_id: 'L', field: 'title', server_revision: 1, changed: true };
    {
        const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
            indexedDB: createFakeIndexedDBFactory() }));
        let answer;
        const offline = createPrksOfflineRuntime({ store: cache, window: null,
            setTimeout: () => 0, clearTimeout: () => {},
            prksRequest: () => new Promise(resolve => { answer = resolve; }) });
        await cache.putEntity('playlist-state', 'L', root.prksNewPlaylistState('L'));
        const read = offline.readThroughEntity('playlist', 'L', '/api/playlists/L', {});
        await later();
        assert.equal(await offline.reconcilePlaylistField(ack,
            createdNow({ base_revision: 0, payload: { field: 'title', value: 'New' } })), true);
        answer(ok(body('Old')));
        await read;
        await later();
        assert.equal(await value(cache, 'playlist', 'L'), null,
            'a GET begun before the ACK does not publish its older body');
    }
    {
        const { cache, offline } = setup();
        await cache.putEntity('playlist-state', 'L', root.prksNewPlaylistState('L'));
        await cache.putEntity('playlist', 'L', body('Old'));
        await cache.putList('playlists:index', [body('Old')], '');
        await later();
        const op = createdNow({ base_revision: 0, payload: { field: 'title', value: 'New' } });
        pushCacheHook(cache, 'putList', async () => {
            await later();
            await cache.putEntity('playlist', 'L', body('Newer'));
        });
        try {
            assert.equal(await offline.reconcilePlaylistField(ack, op), true);
        } finally {
            unhookCache(cache, 'putList');
        }
        const held = await value(cache, 'playlist', 'L');
        assert.ok(!held || held.title === 'Newer',
            'a body read during the catalogue write is not given the older ACK value');
    }
}

/* Can an offline read serve the cached value of kind/id? */
async function servedOffline(offline, kind, id) {
    offline.noteRequestFailure();
    const read = await offline.readThroughEntity(kind, id, '/api/test/' + id,
        { preferCacheWhenOffline: true, domain: kind.startsWith('research-graph-') ? kind : undefined })
        .catch(() => null);
    return !!(read && read.source === 'cache');
}

async function runCase(spec, [kind, id, mode]) {
    const label = spec.name + ' (' + mode + ' ' + kind + ' ' + id + ')';
    const { cache, offline, fail } = setup();
    await spec.seed.call(spec, cache, [kind, id, mode]);
    await later();
    const op = spec.op ? spec.op() : undefined;
    const before = await value(cache, kind, id);
    fail.add(kind);
    assert.equal(await spec.run(offline, op), false, label + ': the row MUST stay queued');
    fail.delete(kind);
    if (mode === 'write') {
        /* A domain the handler swept is swept again on its own: the server change stands. */
        const held = await value(cache, kind, id);
        assert.ok(held === null || require('util').isDeepStrictEqual(held, before),
            label + ': the failed write did not land');
    } else {
        assert.equal(await servedOffline(offline, kind, id), false, label + ': the stale value MUST NOT be served');
    }
    assert.equal(await spec.run(offline, op), true, label + ': the replay retires the row');
    await spec.after.call(spec, cache);
}

async function main() {
    let runs = 0;
    for (const spec of CASES) {
        for (const target of spec.targets) {
            await runCase(spec, target);
            runs += 1;
        }
    }
    for (const spec of REPLAYS) await runReplay(spec);
    await editBaseFence();
    await argumentPeopleGraphOptional();
    await playlistBodyOrdering();
    await mergedWorkReadOrdering();
    await mergedWorkFenceWindow();
    await mergedWorkCollectionSweep();
    await mergedPersonDropsWorks();
    await mergedPersonRepairSurvivesRestart();
    await mergeAnswerLostBeforeReload();
    await openAttemptHidesARefillInTheSamePage();
    await mergeAttemptsAreExact();
    await committedAttemptKeepsItsRecord();
    await attemptResolvedElsewhereFencesLateReads();
    await commitElsewhereFencesAnUnlistedRead();
    await failedCloseIsRetriedOnline();
    await everyPageHearsACommittedMerge();
    await mergedWorkRepairSurvivesRestart();
    await mergeRepairDiscoveryGatesTheCache();
    await mergeRepairRecordIsRetried();
    console.log('All ' + runs + ' ACK projection write cases and ' + REPLAYS.length +
        ' replays passed (' + checks + ' checks)');
}

main().catch(error => { console.error(error); process.exit(1); });
