'use strict';
/* #1081 / #1079 / #1425: a delayed or replayed Folder field, Work filing,
 * Person field or Person Group ACK must never replace newer cached values, and a membership
 * ACK must never count a change twice. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { afterCacheCall, pushCacheHook, unhookCache } = require('./lib/cache_faults.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/folder-state.js');
require('../../frontend/js/person-group-state.js');
require('../../frontend/js/person-metadata-state.js');

const later = () => new Promise(resolve => setTimeout(resolve, 3));
const readOrder = require('./lib/read_order.js');
const createdNow = readOrder.operation;
readOrder.install();

function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}
const fields = (names, revision, overrides) => Object.fromEntries(names.map(name =>
    [name, { revision: (overrides && overrides[name]) || revision }]));
const FOLDER_FIELDS = ['title', 'description', 'private_notes', 'parent_id', 'color', 'symbol'];
const GROUP_FIELDS = ['name', 'description', 'parent_id'];
const folderAck = revision => ({ code: 'ACKNOWLEDGED', folder_id: 'F', field: 'description',
    server_revision: revision, member_work_ids: [] });

async function folderField() {
    /* Revision-2 description already read everywhere; the revision-1 ACK is late. */
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { value: 'old' } });
        await later();
        await cache.putEntity('folder-state', 'F', { folder_id: 'F', fields: fields(FOLDER_FIELDS, 0, { description: 2 }) });
        await cache.putList('folders:index', [{ id: 'F', title: 'T', description: 'new', parent_id: null }], '');
        await cache.putEntity('folder', 'F', { id: 'F', title: 'T', description: 'new' });
        assert.equal(await offline.reconcileFolderField(folderAck(1), op), true, 'the operation retires');
        assert.equal((await cache.getList('folders:index')).value[0].description, 'new', 'index keeps the newer value');
        assert.equal((await cache.getEntity('folder', 'F')).value.description, 'new', 'detail keeps the newer value');
        assert.equal((await cache.getEntity('folder-state', 'F')).value.fields.description.revision, 2);
    }
    /* No folder-state: the newer index and detail cannot be proven and are dropped. */
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { value: 'old' } });
        await later();
        await cache.putList('folders:index', [{ id: 'F', title: 'T', description: 'new', parent_id: null }], '');
        await cache.putEntity('folder', 'F', { id: 'F', title: 'T', description: 'new' });
        assert.equal(await offline.reconcileFolderField(folderAck(1), op), true);
        assert.equal(await cache.getList('folders:index'), null, 'an unproven index is dropped');
        assert.equal(await cache.getEntity('folder', 'F'), null, 'an unproven detail is dropped');
    }
    /* Forward ACK on snapshots read before the operation applies. */
    {
        const { cache, offline } = setup();
        await cache.putEntity('folder-state', 'F', { folder_id: 'F', fields: fields(FOLDER_FIELDS, 1) });
        await cache.putList('folders:index', [{ id: 'F', title: 'T', description: 'before', parent_id: null }], '');
        await cache.putEntity('folder', 'F', { id: 'F', title: 'T', description: 'before' });
        await later();
        const op = createdNow({ payload: { value: 'after' } });
        assert(await offline.reconcileFolderField(folderAck(2), op));
        assert.equal((await cache.getList('folders:index')).value[0].description, 'after');
        assert.equal((await cache.getEntity('folder', 'F')).value.description, 'after');
        assert.equal((await cache.getEntity('folder-state', 'F')).value.fields.description.revision, 2,
            'the next edit is measured against the ACK');
    }
    /* A title or look ACK also reaches the parent and the subfolders that name the Folder. */
    {
        const { cache, offline } = setup();
        await cache.putEntity('folder-state', 'F', { folder_id: 'F', fields: fields(FOLDER_FIELDS, 1) });
        await cache.putEntity('folder', 'P', { id: 'P', title: 'Up', parent: null,
            children: [{ id: 'F', title: 'before' }, { id: 'S', title: 'Side' }] });
        await cache.putEntity('folder', 'C', { id: 'C', title: 'Down', parent: { id: 'F', title: 'before' }, children: [] });
        await later();
        const op = createdNow({ payload: { value: 'after' } });
        assert(await offline.reconcileFolderField(Object.assign(folderAck(2), { field: 'title' }), op));
        assert.deepEqual((await cache.getEntity('folder', 'P')).value.children,
            [{ id: 'F', title: 'after' }, { id: 'S', title: 'Side' }]);
        assert.deepEqual((await cache.getEntity('folder', 'C')).value.parent, { id: 'F', title: 'after' });
        const colored = createdNow({ payload: { value: 'green' } });
        assert(await offline.reconcileFolderField(Object.assign(folderAck(3), { field: 'color' }), colored));
        assert.deepEqual((await cache.getEntity('folder', 'P')).value.children,
            [{ id: 'F', title: 'after', color: 'green' }, { id: 'S', title: 'Side' }]);
    }
}

async function workFiling() {
    const ack = revision => ({ code: 'ACKNOWLEDGED', work_id: 'W', folder_id: 'F-OLD', folder_title: 'Old',
        server_revision: revision, changed: true });
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity('work-folder-state', 'W', { work_id: 'W', folder_id: 'F-NEW', revision: 2 });
        await cache.putEntity('work', 'W', { id: 'W', folder_id: 'F-NEW', folder_title: 'New' });
        await cache.putList('folders:index', [{ id: 'F-NEW', title: 'New', parent_id: null }], '');
        const foldersBefore = offline.currentDomainGeneration('folders');
        const highlightsBefore = offline.currentDomainGeneration('highlights');
        assert.equal(await offline.reconcileWorkFolder(ack(1), op), true);
        assert.equal((await cache.getEntity('work', 'W')).value.folder_id, 'F-NEW', 'the Work keeps its newer filing');
        assert.equal((await cache.getEntity('work-folder-state', 'W')).value.revision, 2);
        assert.notEqual(offline.currentDomainGeneration('folders'), foldersBefore,
            'a superseded filing ACK still stales the Folder projections: a replay cannot tell the first sweep ran');
        assert.notEqual(offline.currentDomainGeneration('highlights'), highlightsBefore);
    }
    {
        const { cache, offline } = setup();
        await cache.putEntity('highlights', 'folder:F-OLD', { total: 0, works: [], highlights: [] });
        cache.deleteEntitiesByKind = async () => false;
        offline.markDomainChanged('highlights', { entityKinds: ['highlights'], listKeys: [] });
        await later();
        assert(await cache.getEntity('highlights', 'folder:F-OLD'), 'the old list could not be deleted');
        assert.equal(await offline.peekEntity('highlights', 'folder:F-OLD', 'highlights'), null, 'and is not served');
    }
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity('work', 'W', { id: 'W', folder_id: 'F-NEW', folder_title: 'New' });
        assert(await offline.reconcileWorkFolder(ack(1), op));
        assert.equal(await cache.getEntity('work', 'W'), null, 'an unproven Work is dropped');
    }
    {
        const { cache, offline } = setup();
        await cache.putEntity('work-folder-state', 'W', { work_id: 'W', folder_id: 'F-NEW', revision: 1 });
        await cache.putEntity('work', 'W', { id: 'W', folder_id: 'F-NEW', folder_title: 'New' });
        await later();
        const highlightsBefore = offline.currentDomainGeneration('highlights');
        assert(await offline.reconcileWorkFolder(ack(2), createdNow()));
        assert.notEqual(offline.currentDomainGeneration('highlights'), highlightsBefore,
            'the highlights of both folders are read again');
        assert.equal((await cache.getEntity('work', 'W')).value.folder_id, 'F-OLD', 'a forward filing ACK applies');
        assert.equal((await cache.getEntity('work-folder-state', 'W')).value.revision, 2);
    }
}

async function groupField() {
    const ack = revision => ({ code: 'ACKNOWLEDGED', group_id: 'G', field: 'name', server_revision: revision });
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { value: 'Old name' } });
        await later();
        await cache.putEntity('person-group-state', 'G',
            { group_id: 'G', fields: fields(GROUP_FIELDS, 0, { name: 2 }), members: [] });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'New name', parent_id: null, member_count: 0 }], '');
        await cache.putEntity('person-group', 'G', { id: 'G', name: 'New name', members: [] });
        await cache.putList('people:index', [{ id: 'P', groups: [{ id: 'G', name: 'New name' }] }], '');
        assert.equal(await offline.reconcilePersonGroupField(ack(1), op), true);
        assert.equal((await cache.getList('person-groups:index')).value[0].name, 'New name', 'catalogue keeps the newer name');
        assert.equal((await cache.getEntity('person-group', 'G')).value.name, 'New name', 'detail keeps the newer name');
        assert.equal((await cache.getList('people:index')).value[0].groups[0].name, 'New name', 'chips keep the newer name');
        assert.equal((await cache.getEntity('person-group-state', 'G')).value.fields.name.revision, 2);
    }
    {
        const { cache, offline } = setup();
        await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: fields(GROUP_FIELDS, 1), members: [] });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'Before', parent_id: null, member_count: 0 }], '');
        await cache.putEntity('person-group', 'G', { id: 'G', name: 'Before', members: [] });
        await later();
        assert(await offline.reconcilePersonGroupField(ack(2), createdNow({ payload: { value: 'After' } })));
        assert.equal((await cache.getList('person-groups:index')).value[0].name, 'After', 'a forward name ACK applies');
        assert.equal((await cache.getEntity('person-group', 'G')).value.name, 'After');
    }
    /* The pair an offline Edit pins moves along this device's own write, and
     * a write it was not measured against leaves that field unknown. */
    {
        const { cache, offline } = setup();
        const base = (name, revision) => ({ group_id: 'G', fields: {
            name: { value: name, revision }, description: { value: '', revision: 0 }, parent_id: { value: '', revision: 0 },
        } });
        await cache.putEntity('person-group-edit-base', 'G', base('Before', 1));
        assert(await offline.reconcilePersonGroupField(ack(2), createdNow({ base_revision: 1, payload: { value: 'After' } })));
        assert.deepEqual((await cache.getEntity('person-group-edit-base', 'G')).value.fields.name,
            { value: 'After', revision: 2 }, 'own ACK moves the pair');
        await cache.putEntity('person-group-edit-base', 'G', base('Older', 0));
        assert(await offline.reconcilePersonGroupField(ack(2), createdNow({ base_revision: 1, payload: { value: 'After' } })));
        assert.equal((await cache.getEntity('person-group-edit-base', 'G')).value.fields.name, null,
            'revision 1 was never read here, so the name has no base');
    }
    /* A Group created here is known at revision 0, so its first field ACK
     * moves a pair; a pair already held is kept. */
    {
        const { cache, offline } = setup();
        assert(await offline.reconcileCreatedPersonGroup({ group_id: 'G', changed: true,
            group: { id: 'G', name: 'Before', description: null, parent_id: null, member_count: 0 } }));
        assert.deepEqual((await cache.getEntity('person-group-edit-base', 'G')).value.fields, {
            name: { value: 'Before', revision: 0 }, description: { value: '', revision: 0 }, parent_id: { value: '', revision: 0 },
        }, 'the create seeds the pair');
        assert(await offline.reconcilePersonGroupField(ack(1), createdNow({ base_revision: 0, payload: { value: 'After' } })));
        assert.deepEqual((await cache.getEntity('person-group-edit-base', 'G')).value.fields.name,
            { value: 'After', revision: 1 }, 'the first field ACK moves it');
        assert(await offline.reconcileCreatedPersonGroup({ group_id: 'G', changed: true,
            group: { id: 'G', name: 'Before', description: null, parent_id: null, member_count: 0 } }));
        assert.deepEqual((await cache.getEntity('person-group-edit-base', 'G')).value.fields.name,
            { value: 'After', revision: 1 }, 'a replayed create keeps the newer pair');
        pushCacheHook(cache, 'deleteEntity', ([kind]) => kind === 'person-group-edit-base' ? false : undefined);
        try {
            assert.equal(await offline.reconcileDeletedPersonGroup({ group_id: 'G' }), false,
                'a pair that could not be dropped keeps the delete ACK for a retry');
        } finally {
            unhookCache(cache, 'deleteEntity');
        }
        assert(await offline.reconcileDeletedPersonGroup({ group_id: 'G' }));
        assert.equal(await cache.getEntity('person-group-edit-base', 'G'), null, 'a delete drops the pair');
    }
}

/* A Group rename or delete stales the People domain of the runtime that
 * took the ACK: each cached Person detail may carry the chip. */
async function groupChipStalesOwnPeople() {
    for (const run of [
        offline => offline.reconcilePersonGroupField({ code: 'ACKNOWLEDGED', group_id: 'G', field: 'name',
            server_revision: 2 }, createdNow({ base_revision: 1, payload: { value: 'After' } })),
        offline => offline.reconcileDeletedPersonGroup({ group_id: 'G' }),
    ]) {
        const { cache, offline } = setup();
        await cache.putEntity('person', 'P', { id: 'P', name: 'Ada', groups: [{ id: 'G', name: 'Before' }] });
        assert(await run(offline));
        assert(await offline._domainCleanup('people'), 'the People sweep commits');
        assert.equal(await cache.getEntity('person', 'P'), null, 'this runtime drops the Person detail');
    }
}

async function groupMembership() {
    const ack = (revision, present) => ({ code: 'ACKNOWLEDGED', group_id: 'G', person_id: 'P',
        present, changed: true, server_revision: revision, group_name: 'G', group_name_revision: 0 });
    const person = { id: 'P', name: 'Ada', groups: [] };
    /* Revision-2 snapshot: removed, count 0. The revision-1 ADD ACK is late. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: fields(GROUP_FIELDS, 0),
            members: [{ person_id: 'P', revision: 2, present: false }] });
        await cache.putEntity('person-group-memberships', 'P', { person_id: 'P',
            groups: [{ group_id: 'G', revision: 2, present: false }] });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 0 }], '');
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person-group', 'G', { id: 'G', name: 'G', members: [], member_count: 0 });
        await cache.putEntity('person', 'P', { ...person });
        assert.equal(await offline.reconcilePersonGroupMember(ack(1, true), op), true, 'the operation retires');
        assert.equal((await cache.getList('person-groups:index')).value[0].member_count, 0, 'no stale +1');
        assert.deepEqual((await cache.getEntity('person-group-state', 'G')).value.members,
            [{ person_id: 'P', revision: 2, present: false }], 'group pair state stays newer');
        assert.deepEqual((await cache.getEntity('person-group-memberships', 'P')).value.groups,
            [{ group_id: 'G', revision: 2, present: false }], 'person pair state stays newer');
        assert.deepEqual((await cache.getEntity('person-group', 'G')).value.members, [], 'detail stays newer');
        assert.deepEqual((await cache.getEntity('person', 'P')).value.groups, [], 'chips stay newer');
    }
    /* Only the Person side knows revision 2: it is enough. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity('person-group-memberships', 'P', { person_id: 'P',
            groups: [{ group_id: 'G', revision: 2, present: true }] });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 1 }], '');
        assert(await offline.reconcilePersonGroupMember(ack(1, false), op));
        assert.equal((await cache.getList('person-groups:index')).value[0].member_count, 1, 'no stale -1');
    }
    /* No pair state, catalogue read after the operation: its count already
     * includes the change, so it is dropped, never counted twice. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 1 }], '');
        assert(await offline.reconcilePersonGroupMember(ack(1, true), op));
        assert.equal(await cache.getList('person-groups:index'), null, 'an unproven count is dropped');
    }
    /* Forward ACK on snapshots read before the operation: counted once. */
    {
        const { cache, offline } = setup();
        await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: fields(GROUP_FIELDS, 0), members: [] });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 0 }], '');
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person-group', 'G', { id: 'G', name: 'G', members: [], member_count: 0 });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember(ack(1, true), op));
        assert.equal((await cache.getList('person-groups:index')).value[0].member_count, 1, 'a forward ADD counts once');
        assert.deepEqual((await cache.getList('people:index')).value[0].groups, [{ id: 'G', name: 'G' }]);
        assert.deepEqual((await cache.getEntity('person-group', 'G')).value.members.map(m => m.id), ['P']);
        assert(await offline.reconcilePersonGroupMember(ack(1, true), op), 'a ledger replay settles');
        assert.equal(await cache.getList('person-groups:index'), null,
            'a replay of the same ACK drops the count rather than counting again');
    }
}

/* A snapshot that could not be dropped keeps the operation queued; catalogue
 * writes from creation ACKs keep the read time of the rows around them; a
 * count no projection can remember is never patched. */
async function failuresAndReplays() {
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { value: 'old' } });
        await later();
        await cache.putList('folders:index', [{ id: 'F', title: 'T', description: 'new', parent_id: null }], '');
        pushCacheHook(cache, 'deleteList', () => { throw new Error('quota'); });
        assert.equal(await offline.reconcileFolderField(folderAck(1), op), false,
            'an unproven index that could not be dropped keeps the operation queued');
    }
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { value: 'old' } });
        await later();
        await cache.putEntity('folder', 'F', { id: 'F', title: 'T', description: 'new' });
        pushCacheHook(cache, 'deleteEntity', () => { throw new Error('quota'); });
        assert.equal(await offline.reconcileFolderField(folderAck(1), op), false,
            'an unproven detail that could not be dropped keeps the operation queued');
    }
    {
        const { cache, offline } = setup();
        const readAt = readOrder.watermark();
        await cache.putList('folders:index', [{ id: 'A', title: 'Other', parent_id: null }], '', readAt);
        await later();
        const create = createdNow();
        await later();
        const op = createdNow({ payload: { value: 'described' } });
        await later();
        assert(await offline.reconcileCreatedFolder({ folder_id: 'F', changed: true,
            folder: { id: 'F', title: 'New', description: '', parent_id: null } }, create));
        assert.deepEqual((await cache.getList('folders:index')).readOrder, readAt,
            'a created row does not make the catalogue newer');
        assert(await offline.reconcileFolderField(folderAck(1), op));
        const rows = (await cache.getList('folders:index')).value;
        assert.deepEqual(rows.map(row => row.id), ['A', 'F'], 'the catalogue survives the follow-up edit');
        assert.equal(rows[1].description, 'described');
    }
    {
        const { cache, offline } = setup();
        const readAt = readOrder.watermark();
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 0 },
            { id: 'H', name: 'H', parent_id: null, member_count: 0 }], '', readAt);
        await later();
        const op = createdNow();
        await later();
        assert(await offline.reconcileCreatedPersonGroup({ group_id: 'N', changed: true,
            group: { id: 'N', name: 'N', parent_id: null, member_count: 0 } }, op));
        assert.deepEqual((await cache.getList('person-groups:index')).readOrder, readAt,
            'a created Group does not make the catalogue newer');
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1, group_name: 'Group', group_name_revision: 0 }, op));
        assert.equal(await cache.getList('person-groups:index'), null,
            'with no membership projection to remember the ACK, the count is dropped, not patched');
    }
    /* A replayed create (#1452 review) answers with the row as it is now,
     * whose count may already include later memberships: it never enters a
     * catalogue read earlier. A cached row is kept as read; with none, the
     * catalogue is dropped for the next read. */
    {
        const { cache, offline } = setup();
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 0 }], '');
        assert(await offline.reconcileCreatedPersonGroup({ group_id: 'N', changed: false,
            group: { id: 'N', name: 'N', parent_id: null, member_count: 1 } }));
        assert.equal(await cache.getList('person-groups:index'), null,
            'a replayed create with no cached row drops the catalogue');
    }
    /* A cached row was read from the server: neither a create of an
     * existing Group nor a ledger replay (which keeps changed: true and the
     * creation-time row) replaces it. */
    for (const changed of [false, true]) {
        const { cache, offline } = setup();
        const rows = [{ id: 'G', name: 'G', parent_id: null, member_count: 0 },
            { id: 'N', name: 'N', parent_id: null, member_count: 1 }];
        await cache.putList('person-groups:index', rows, '');
        assert(await offline.reconcileCreatedPersonGroup({ group_id: 'N', changed,
            group: { id: 'N', name: 'N', parent_id: null, member_count: changed ? 0 : 2 } }));
        assert.deepEqual((await cache.getList('person-groups:index')).value, rows,
            'a replayed create keeps the cached row as read (changed: ' + changed + ')');
    }
    /* A newer pair published between the guard read and the write (#1452
     * review) is not regressed, and the count does not move. */
    {
        const { cache, offline } = setup();
        await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: fields(GROUP_FIELDS, 0),
            members: [{ person_id: 'P', revision: 1, present: false }] });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'G', parent_id: null, member_count: 0 }], '');
        await later();
        const op = createdNow();
        let reads = 0;
        const unhookReads = afterCacheCall(cache, 'getEntity', async ([kind, id]) => {
            if (kind === 'person-group-state' && id === 'G' && ++reads === 1) {
                await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: fields(GROUP_FIELDS, 0),
                    members: [{ person_id: 'P', revision: 3, present: false }] });
            }
        });
        await cache.putEntity('person-group-memberships', 'P', { person_id: 'P',
            groups: [{ group_id: 'G', revision: 1, present: false }] });
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 2, group_name: 'G', group_name_revision: 0 }, op));
        unhookReads();
        assert.deepEqual((await cache.getEntity('person-group-memberships', 'P')).value.groups,
            [{ group_id: 'G', revision: 3, present: false }],
            'the Person side takes the newer pair, never the overtaken ACK');
        assert(reads >= 2, 'the write read the state again');
        assert.deepEqual((await cache.getEntity('person-group-state', 'G')).value.members,
            [{ person_id: 'P', revision: 3, present: false }], 'the newer pair is kept');
        const catalogue = await cache.getList('person-groups:index');
        assert(!catalogue || catalogue.value[0].member_count === 0, 'the overtaken ACK does not count');
    }
    /* The chip takes its name from the ACK: with no catalogue and no Group
     * detail cached, the People index and the Person are patched, not
     * dropped, and no chip is blank. */
    {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person', 'P', { ...person });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1, group_name: 'Group', group_name_revision: 0 }, op));
        assert.deepEqual((await cache.getEntity('person', 'P')).value.groups, [{ id: 'G', name: 'Group' }],
            'the chip is named from the ACK');
        assert.deepEqual((await cache.getList('people:index')).value[0].groups, [{ id: 'G', name: 'Group' }],
            'and the People index is patched, not dropped');
    }
    /* The name is revisioned apart from the membership (#1452 review): a
     * delayed ACK after a rename this device already holds must not bring
     * the old name back, and an ACK that states no name patches no chip.
     * Either way the rows that would need the chip are dropped for the next
     * read, never written with a guess. */
    for (const [label, extra, groupState] of [
        ['a newer held name', { group_name: 'Old name', group_name_revision: 1 },
            { group_id: 'G', fields: { name: { revision: 2 }, description: { revision: 0 },
                parent_id: { revision: 0 } }, members: [] }],
        ['no stated name', {}, null],
    ]) {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person', 'P', { ...person });
        if (groupState) await cache.putEntity('person-group-state', 'G', groupState);
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1, ...extra }, op), label);
        assert.equal(await cache.getEntity('person', 'P'), null, label + ': the Person is dropped, not misnamed');
        assert.equal(await cache.getList('people:index'), null, label + ': and so is the People index');
    }
    /* No name revision held, but a newer catalogue or Group detail names the
     * Group differently: the delayed ACK's name cannot be ordered against it,
     * so the chip rows are dropped rather than given the old name. */
    for (const where of ['catalogue', 'detail']) {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person', 'P', { ...person });
        await later();
        const op = createdNow();
        await later();
        if (where === 'catalogue') {
            await cache.putList('person-groups:index', [{ id: 'G', name: 'Renamed', parent_id: null, member_count: 1 }], '');
        } else {
            await cache.putEntity('person-group', 'G', { id: 'G', name: 'Renamed', members: [], member_count: 1 });
        }
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1,
            group_name: 'Old name', group_name_revision: 1 }, op), where);
        assert.equal(await cache.getEntity('person', 'P'), null, where + ': the Person is dropped, not misnamed');
        assert.equal(await cache.getList('people:index'), null, where + ': and so is the People index');
    }
    /* A held name revision no newer than the ACK does not order a catalogue
     * read after the operation: its different name still drops the chips. */
    for (const where of ['catalogue', 'detail']) {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person', 'P', { ...person });
        await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: { name: { revision: 1 },
            description: { revision: 0 }, parent_id: { revision: 0 } }, members: [] });
        await later();
        const op = createdNow();
        await later();
        if (where === 'catalogue') {
            await cache.putList('person-groups:index', [{ id: 'G', name: 'Renamed', parent_id: null, member_count: 1 }], '');
        } else {
            await cache.putEntity('person-group', 'G', { id: 'G', name: 'Renamed', members: [], member_count: 1 });
        }
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1,
            group_name: 'Old name', group_name_revision: 1 }, op));
        assert.equal(await cache.getEntity('person', 'P'), null, 'held revision, ' + where + ': the Person is dropped');
        assert.equal(await cache.getList('people:index'), null, 'held revision, ' + where + ': and so is the People index');
    }
    /* A catalogue and Group detail read before the operation are older than
     * the ACK: their old name does not veto it, and the chip takes the new one. */
    {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putList('people:index', [{ ...person }], '');
        await cache.putEntity('person', 'P', { ...person });
        await cache.putList('person-groups:index', [{ id: 'G', name: 'Reading Club', parent_id: null, member_count: 0 }], '');
        await cache.putEntity('person-group', 'G', { id: 'G', name: 'Reading Club', members: [], member_count: 0 });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1,
            group_name: 'Book Club', group_name_revision: 1 }, op));
        assert.deepEqual((await cache.getEntity('person', 'P')).value.groups, [{ id: 'G', name: 'Book Club' }],
            'older reads do not veto the newer name');
        assert.deepEqual((await cache.getList('people:index')).value[0].groups, [{ id: 'G', name: 'Book Club' }]);
    }
    /* The same ACK with a name at least as new as the held one names the chip. */
    {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putEntity('person', 'P', { ...person });
        await cache.putEntity('person-group-state', 'G', { group_id: 'G', fields: { name: { revision: 2 },
            description: { revision: 0 }, parent_id: { revision: 0 } }, members: [] });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1,
            group_name: 'Renamed', group_name_revision: 2 }, op));
        assert.deepEqual((await cache.getEntity('person', 'P')).value.groups, [{ id: 'G', name: 'Renamed' }]);
    }
    /* A People GET started before the ACK cannot republish its older rows. */
    {
        const { cache } = setup();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, prksRequest: async () => {
            await gate;
            return { ok: true, status: 200, json: async () => [{ id: 'P', name: 'Ada', groups: [] }] };
        } });
        await cache.putList('people:index', [{ id: 'P', name: 'Ada', groups: [] }], '');
        const reading = offline.readThroughList('people:index', '/api/people',
            { domain: 'people', validate: Array.isArray });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1, group_name: 'Group', group_name_revision: 0 }, op));
        release();
        await reading;
        await later(); await later();
        assert.deepEqual((await cache.getList('people:index')).value[0].groups, [{ id: 'G', name: 'Group' }],
            'the older People read is not published over the patched rows');
    }
    /* With no People index cached, the fence still moves: a GET started
     * before the ACK does not publish rows without the membership. */
    {
        const { cache } = setup();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, prksRequest: async () => {
            await gate;
            return { ok: true, status: 200, json: async () => [{ id: 'P', name: 'Ada', groups: [] }] };
        } });
        const reading = offline.readThroughList('people:index', '/api/people',
            { domain: 'people', validate: Array.isArray });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1, group_name: 'Group', group_name_revision: 0 }, op));
        release();
        await reading;
        await later(); await later();
        assert.equal(await cache.getList('people:index'), null, 'the older People read is not published');
    }
    /* Nor a Person detail read started before the ACK, with no profile cached. */
    {
        const { cache } = setup();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, prksRequest: async () => {
            await gate;
            return { ok: true, status: 200, json: async () => ({ id: 'P', name: 'Ada', groups: [] }) };
        } });
        const reading = offline.readThroughEntity('person', 'P', '/api/people/P', { domain: 'people' });
        await later();
        const op = createdNow();
        assert(await offline.reconcilePersonGroupMember({ code: 'ACKNOWLEDGED', group_id: 'G',
            person_id: 'P', present: true, changed: true, server_revision: 1, group_name: 'Group', group_name_revision: 0 }, op));
        release();
        await reading;
        await later(); await later();
        assert.equal(await cache.getEntity('person', 'P'), null, 'the older Person read is not published');
    }
    /* The replay after a first attempt dropped the catalogue and then failed
     * to write the Person: the chip is still named from the ACK. */
    {
        const { cache, offline } = setup();
        const person = { id: 'P', name: 'Ada', groups: [] };
        await cache.putEntity('person', 'P', { ...person });
        await cache.putEntity('person-group', 'G', { id: 'G', name: 'Group', members: [], member_count: 0 });
        await later();
        const op = createdNow();
        await later();
        await cache.putList('person-groups:index', [{ id: 'G', name: 'Group', parent_id: null, member_count: 1 }], '');
        pushCacheHook(cache, 'putEntity', ([kind]) => {
            if (kind === 'person') throw new Error('quota');
        });
        const ackOf = { code: 'ACKNOWLEDGED', group_id: 'G', person_id: 'P', present: true, changed: true,
            server_revision: 1, group_name: 'Group', group_name_revision: 0 };
        assert.equal(await offline.reconcilePersonGroupMember(ackOf, op), false, 'the Person write failed');
        assert.deepEqual((await cache.getList('person-groups:index')).value[0].member_count, 1,
            'and wrote nothing: the catalogue is as read');
        unhookCache(cache, 'putEntity');
        assert(await offline.reconcilePersonGroupMember(ackOf, op), 'the replay retires');
        assert.deepEqual((await cache.getEntity('person', 'P')).value.groups, [{ id: 'G', name: 'Group' }],
            'the replayed chip is named from the ACK');
    }
}

const personAck = revision => ({ code: 'ACKNOWLEDGED', person_id: 'P', field: 'about', server_revision: revision });
const personDetail = (about, revisions) => ({ id: 'P', about,
    field_revisions: Object.assign(globalThis.prksNewPersonFieldRevisions(), revisions || {}) });

async function personField() {
    /* Another device saved revision 2 and this browser read it; the revision-1 ACK is late. */
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { field: 'about', value: 'old' } });
        await later();
        await cache.putEntity('person', 'P', personDetail('new', { about: 2 }));
        await cache.putList('people:index', [{ id: 'P', about: 'new' }], '');
        assert.equal(await offline.reconcilePersonField(personAck(1), op), true, 'the operation retires');
        const detail = (await cache.getEntity('person', 'P')).value;
        assert.deepEqual([detail.about, detail.field_revisions.about], ['new', 2],
            'detail keeps the newer value at its own revision');
        assert.equal((await cache.getList('people:index')).value[0].about, 'new', 'index keeps the newer value');
    }
    /* An index read before the operation takes the newer detail pair, not the late ACK. */
    {
        const { cache, offline } = setup();
        await cache.putList('people:index', [{ id: 'P', about: 'before' }], '');
        await later();
        const op = createdNow({ payload: { field: 'about', value: 'old' } });
        await later();
        await cache.putEntity('person', 'P', personDetail('new', { about: 2 }));
        assert.equal(await offline.reconcilePersonField(personAck(1), op), true, 'the operation retires');
        assert.deepEqual((await cache.getEntity('person', 'P')).value.field_revisions.about, 2,
            'detail keeps its newer revision');
        assert.equal((await cache.getList('people:index')).value[0].about, 'new',
            'the stale index row takes the newer value');
    }
    /* A detail without revisions and a newer index cannot be proven and are dropped. */
    {
        const { cache, offline } = setup();
        const op = createdNow({ payload: { field: 'about', value: 'old' } });
        await later();
        await cache.putEntity('person', 'P', { id: 'P', about: 'new' });
        await cache.putList('people:index', [{ id: 'P', about: 'new' }], '');
        assert.equal(await offline.reconcilePersonField(personAck(1), op), true);
        assert.equal(await cache.getEntity('person', 'P'), null, 'an unproven detail is dropped, not rewritten');
        assert.equal(await cache.getList('people:index'), null, 'and so is an unproven index');
    }
    /* An older detail takes the ACK value and revision together (#1640). */
    {
        const { cache, offline } = setup();
        await cache.putEntity('person', 'P', personDetail('before'));
        await cache.putList('people:index', [{ id: 'P', about: 'before' }], '');
        await later();
        const op = createdNow({ payload: { field: 'about', value: 'mine' } });
        assert.equal(await offline.reconcilePersonField(personAck(1), op), true);
        const detail = (await cache.getEntity('person', 'P')).value;
        assert.deepEqual([detail.about, detail.field_revisions.about], ['mine', 1]);
        assert.equal((await cache.getList('people:index')).value[0].about, 'mine');
    }
}

/* The answer to a portrait upload has no revision and no operation: the list
 * must have been read before the upload was sent. */
async function portraitKeepsANewerRead() {
    const answer = { id: 'P', image_url: '', portrait: 'mine' };
    const seed = (cache, cacheStart) => cache.putList('people:index',
        [{ id: 'P', image_url: 'https://example.org/new.png', portrait: 'theirs' }], '', undefined, { cacheStart, start: null, page: 0 });

    const newer = setup();
    await newer.cache.putList('people:index', [{ id: 'P', image_url: '', portrait: null }], '');
    const sent = await newer.offline.readMark();
    await seed(newer.cache, await newer.cache.readClock());
    assert.equal(await newer.offline.reconcilePersonPortrait(answer, sent), true);
    const kept = await newer.cache.getList('people:index');
    assert(!kept || kept.value[0].portrait === 'theirs', 'an older answer never replaces a newer row');

    const older = setup();
    await seed(older.cache, await older.cache.readClock());
    assert.equal(await older.offline.reconcilePersonPortrait(answer, await older.offline.readMark()), true);
    assert.deepEqual((await older.cache.getList('people:index')).value, [answer], 'a list read before the upload is patched');
}

async function main() {
    await portraitKeepsANewerRead();
    await folderField();
    await workFiling();
    await groupField();
    await groupChipStalesOwnPeople();
    await groupMembership();
    await personField();
    await failuresAndReplays();
    console.log('All ' + checks + ' Folder, Person and Person Group ACK ordering checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
