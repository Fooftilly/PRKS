/* A create the server refused is no entity (#370).
 *
 * Lists and pickers leave it out, so nothing is filed into it. The refused row
 * stays in the queue: Diagnostics and the page notice name it with a reason. A
 * refused Person create is kept the same way, so it survives a reload.
 */
'use strict';

const assert = require('assert/strict');
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/folder-state.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/person-group-state.js');
require('../../frontend/js/playlist-state.js');
require('../../frontend/js/tag-vocabulary-state.js');
require('../../frontend/js/concept-state.js');
require('../../frontend/js/position-state.js');
require('../../frontend/js/argument-state.js');
require('../../frontend/js/i18n.js');
require('../../frontend/js/sync-diagnostics.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

let checks = 0;
async function check(name, fn) {
    await fn();
    checks += 1;
    process.stdout.write('PASS  ' + name + '\n');
}

const FAMILIES = [
    ['folder', s => s.createFolder({ title: 'Synthetic' }), ops => globalThis.prksEffectiveFolders([], ops)],
    ['person', s => s.createPerson({ first_name: 'Jane', last_name: 'Doe' }), ops => globalThis.prksEffectivePeople([], ops)],
    ['person-group', s => s.createPersonGroup({ name: 'Analysts' }), ops => globalThis.prksEffectivePersonGroups([], ops)],
    ['playlist', s => s.createPlaylist({ title: 'Lectures' }), ops => globalThis.prksEffectivePlaylists([], ops)],
    ['tag', s => s.createTag({ name: 'Ethics' }, []), ops => globalThis.prksEffectiveTagCatalogue([], ops)],
    ['concept', s => s.createConcept({ name: 'Systems' }), ops => globalThis.prksEffectiveConcepts([], ops)],
    ['position', s => s.createPosition({ name: 'Realism' }), ops => globalThis.prksEffectivePositions([], ops)],
    ['argument', s => s.createArgument({ name: 'A', kind: 'argument', main_text: '', sources: [], targets: [] }),
        ops => globalThis.prksEffectiveArguments([], ops)],
];

async function refusedCreatesLeaveEveryList() {
    for (const [family, create, list] of FAMILIES) {
        await check(family + ': a refused create is not listed, a waiting one is', async () => {
            const store = newStore();
            const op = await create(store);
            let rows = list(await store.listOperations());
            assert.deepEqual(rows.map(row => row.id), [op.entity_id], 'a create waiting to sync is usable');
            await store.updateOperationSyncState(op.op_id,
                { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
            rows = list(await store.listOperations());
            assert.deepEqual(rows, [], 'the refused one is no entity to pick or file into');
            assert.equal((await store.listOperations()).length, 1, 'and its row is kept for the user');
        });
    }
}

async function aRefusedGroupLeavesItsChildrenInTheTree() {
    await check('a group waiting under a refused group moves to that group\'s parent', async () => {
        const store = newStore();
        const server = [{ id: 'G-1', name: 'Kept', parent_id: null }];
        const refused = await store.createPersonGroup({ name: 'Refused', parent_id: 'G-1' });
        const child = await store.createPersonGroup({ name: 'Child', parent_id: refused.entity_id });
        await store.updateOperationSyncState(refused.op_id,
            { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
        const rows = globalThis.prksEffectivePersonGroups(server, await store.listOperations());
        assert.deepEqual(rows.map(row => [row.id, row.parent_id]),
            [[child.entity_id, 'G-1'], ['G-1', null]]);
    });
}

function runtimeFor(store, respond) {
    return globalThis.createPrksSyncRuntime({ store, online: () => true, request: respond,
        handlers: { CREATE_PERSON: Object.assign({}, globalThis.prksPersonSyncHandler, { reconcile: async () => true }) } });
}

async function aRefusedPersonIsKept() {
    await check('a refused Person create is kept as a conflict that survives a reload', async () => {
        const factory = createFakeIndexedDBFactory();
        const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid });
        const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
        const runtime = runtimeFor(store, async () => ({ ok: false, status: 400,
            json: async () => ({ code: 'INVALID_ENVELOPE' }) }));
        await runtime.wake();
        await settle();
        runtime.stop();
        const reopened = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid });
        const row = await reopened.getOperation(created.op_id);
        assert.equal(row.status, 'conflict');
        assert.equal(row.server_result.code, 'INVALID_ENVELOPE');
        assert.deepEqual(runtime.discarded(), [], 'nothing is dropped with only a note in memory');
        assert.equal(globalThis.prksPendingPersonDetail(row).last_name, 'Doe',
            'its page can still show what was typed');
    });

    await check('nothing new may wait on a refused Person', async () => {
        const store = newStore();
        const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
        await store.updateOperationSyncState(created.op_id,
            { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
        await assert.rejects(
            () => store.saveWorkPersonRole('W-1', { person_id: created.entity_id, role_type: 'Author', state: '' },
                { state: null, revision: 0 }, null),
            e => e.prksLocalStoreCode === 'dependency_failed');
    });
}

async function aRefusedCreateCanBeDeleted() {
    const DELETABLE = [
        ['person', s => s.createPerson({ first_name: 'Jane', last_name: 'Doe' }), (s, id) => s.deletePerson(id)],
        ['folder', s => s.createFolder({ title: 'Synthetic' }), (s, id) => s.deleteFolder(id)],
        ['argument', s => s.createArgument({ name: 'A', kind: 'argument', main_text: '', sources: [], targets: [] }),
            (s, id) => s.deleteArgument(id)],
    ];
    for (const [family, create, remove] of DELETABLE) {
        await check(family + ': deleting a refused create removes it, with nothing sent', async () => {
            const store = newStore();
            const op = await create(store);
            await store.updateOperationSyncState(op.op_id,
                { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
            assert.equal(await remove(store, op.entity_id), null);
            assert.deepEqual(await store.listOperations(), []);
        });
    }

    await check('deleting a refused folder refuses the child create that waits on it', async () => {
        const store = newStore();
        const parent = await store.createFolder({ title: 'Parent' });
        const child = await store.createFolder({ title: 'Child', parent_id: parent.entity_id });
        // Deleted before the runtime marks the child: the dependent walk is a separate transaction.
        await store.updateOperationSyncState(parent.op_id,
            { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
        assert.equal(await store.deleteFolder(parent.entity_id), null);
        const rows = await store.listOperations();
        assert.deepEqual(rows.map(row => [row.op_id, row.status, row.server_result.code]),
            [[child.op_id, 'conflict', 'DEPENDENCY_FAILED']]);
    });

    await check('a refused Argument that another Argument responds to can be deleted', async () => {
        const store = newStore();
        const target = await store.createArgument({ name: 'A', kind: 'argument', main_text: '', sources: [], targets: [] });
        const response = await store.createArgument({ name: 'B', kind: 'argument', main_text: '', sources: [],
            targets: [{ type: 'argument', id: target.entity_id, verdict_id: 'opposes' }] });
        await store.updateOperationSyncState(target.op_id,
            { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
        await store.markDependentsFailed(target.op_id);
        assert.equal(await store.deleteArgument(target.entity_id), null);
        const rows = await store.listOperations();
        assert.deepEqual(rows.map(row => [row.op_id, row.status, row.server_result.code]),
            [[response.op_id, 'conflict', 'DEPENDENCY_FAILED']]);
    });

    await check('deleting a refused Argument keeps another Argument\'s target list change', async () => {
        const store = newStore();
        const refused = await store.createArgument({ name: 'A', kind: 'argument', main_text: '', sources: [], targets: [] });
        const existing = 'A-' + 'B'.repeat(32);
        const targets = [{ type: 'argument', id: refused.entity_id, verdict_id: 'opposes' },
            { type: 'position', id: 'P-' + 'C'.repeat(32), verdict_id: 'supports' }];
        const edit = await store.setArgumentTargets(existing, targets, { targets: [], revision: 0 });
        await store.updateOperationSyncState(refused.op_id,
            { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
        await store.markDependentsFailed(refused.op_id);
        assert.equal(await store.deleteArgument(refused.entity_id), null);
        const rows = await store.listOperations();
        assert.deepEqual(rows.map(row => [row.op_id, row.status, row.server_result.code]),
            [[edit.op_id, 'conflict', 'DEPENDENCY_FAILED']]);
        assert.deepEqual(rows[0].payload.targets.map(t => t.id), targets.map(t => t.id));
    });

    await check('an unsent folder that a child create waits on is deleted on the server', async () => {
        const store = newStore();
        const parent = await store.createFolder({ title: 'Parent' });
        const child = await store.createFolder({ title: 'Child', parent_id: parent.entity_id });
        const removal = await store.deleteFolder(parent.entity_id);
        assert.equal(removal.operation, 'DELETE_FOLDER');
        assert.deepEqual(removal.depends_on, [parent.op_id]);
        assert.equal((await store.getOperation(child.op_id)).status, 'pending');
    });

    await check('every delete keeps the name the user saw', async () => {
        const store = newStore();
        const removals = [
            await store.deleteFolder('F-1', ' Archive '), await store.deletePerson('P-1', 'Jane Doe'),
            await store.deletePersonGroup('G-1', 'Team'), await store.deletePlaylist('L-1', 'Talks'),
            await store.deleteTag('T-1', 'Ethics'), await store.deleteConcept('C-1', 'Virtue'),
            await store.deletePosition('S-1', 'Realism'), await store.deleteArgument('A-1', 'Base'),
            await store.deleteFolder('F-2', '   '),
        ];
        assert.deepEqual(removals.map(op => (op.local_context ? op.local_context.label : null)),
            ['Archive', 'Jane Doe', 'Team', 'Talks', 'Ethics', 'Virtue', 'Realism', 'Base', null]);
        assert.equal((await store.deleteFolder('F-3', 'ü'.repeat(400))).local_context.label, 'ü'.repeat(300));
    });

    await check('a sent create is still deleted on the server', async () => {
        const store = newStore();
        const op = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
        await store.updateOperationSyncState(op.op_id, { status: 'syncing', attempt_count: 1 });
        const removal = await store.deletePerson(op.entity_id);
        assert.equal(removal.operation, 'DELETE_PERSON');
        assert.deepEqual(removal.depends_on, [op.op_id]);
    });
}

async function everyRefusalIsNamed() {
    const reason = (entity_type, operation, code) => globalThis.prksRefusedChange({ operation, entity_type,
        entity_id: 'X-1', payload: { title: 'Synthetic', name: 'Synthetic' }, status: 'conflict',
        server_result: { code } });
    await check('Diagnostics names each refusal in the family\'s own words', async () => {
        assert.deepEqual(reason('folder', 'CREATE_FOLDER', 'PARENT_NOT_FOUND'),
            { what: 'Create folder "Synthetic"', why: 'The folder it would go inside no longer exists.' });
        assert.equal(reason('folder', 'SET_FOLDER_FIELD', 'PARENT_CYCLE').why,
            'That would put the folder inside one of its own subfolders.');
        assert.equal(reason('person-group', 'CREATE_PERSON_GROUP', 'PARENT_NOT_FOUND').why,
            'The group it would go inside no longer exists.');
        assert.equal(reason('person-group', 'SET_PERSON_GROUP_FIELD', 'PARENT_CYCLE').why,
            'That would put the group inside one of its own subgroups.');
        assert.equal(reason('concept', 'CREATE_CONCEPT', 'PARENT_NOT_FOUND').why,
            'A concept it would go under no longer exists.');
        assert.equal(reason('playlist', 'CREATE_PLAYLIST', 'INVALID_ENVELOPE').why,
            'The server does not accept one of its values. A name or text may be too long.');
        assert.equal(reason('work-folder', 'SET_WORK_FOLDER', 'REVISION_CONFLICT').why,
            'The folder of this file was changed somewhere else.');
        assert.equal(reason('work-playlist', 'SET_WORK_PLAYLIST', 'REVISION_CONFLICT').why,
            'The playlist of this file was changed somewhere else.');
    });
}

async function main() {
    await refusedCreatesLeaveEveryList();
    await aRefusedPersonIsKept();
    await aRefusedCreateCanBeDeleted();
    await aRefusedGroupLeavesItsChildrenInTheTree();
    await everyRefusalIsNamed();
    process.stdout.write('All ' + checks + ' refused create checks passed\n');
}

main().catch(error => {
    process.stderr.write((error && error.stack) || String(error));
    process.stderr.write('\n');
    process.exit(1);
});
