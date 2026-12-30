'use strict';
/* The offline runtime alone decides what a discarded durable operation stales.
 * Every durable operation type has a rule; an unknown one is refused and drops
 * nothing. The drops reach every tab through the shared cache, and a server
 * read that started before the discard cannot put its answer back. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { PRKS_LOCAL_OPERATION_TYPES, createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
require('../../frontend/js/sync-runtime.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

const ID = 'E-1';
const QUEUED_WORK = 'W-7';
const MEMBER = 'P-9';
const OTHER = 'E-2';

/* Every cached entity a discard can reach, under the operation's own id. */
const KINDS = ['work', 'work-metadata-state', 'work-source-state', 'work-tag-options', 'work-people-state',
    'work-annotations-snapshot', 'work-folder-state', 'work-playlist-state', 'folder', 'folder-state',
    'folder-tag-options', 'position', 'position-state', 'concept', 'concept-state', 'playlist',
    'playlist-state', 'argument', 'argument-state', 'person', 'person-group', 'person-group-state',
    'research-graph-core', 'research-graph-people', 'project', 'project-index', 'note'];
const LISTS = ['folders:index', 'positions:index', 'concepts:index', 'arguments:index', 'people:index',
    'tags:index', 'person-groups:index', 'playlists:index', 'works-browse:index', 'notes:index'];

const own = kinds => kinds.map(kind => kind + ':' + ID);
/* A domain sweep drops every entity of its kinds, not only the operation's. */
const domain = (kinds, list) => kinds.flatMap(kind => [kind + ':' + ID, kind + ':' + OTHER]).concat(list);
const workAnd = kind => own(['work', kind]);
const folders = domain(['folder'], ['folders:index']);
const positions = domain(['position'], ['positions:index']);
const people = domain(['person'], ['people:index']);
const RULES = {
    work: own(['work']),
    folder: folders.concat(own(['folder-state'])),
    folderTag: own(['folder', 'folder-tag-options']),
    position: positions.concat(own(['position-state'])),
    concept: domain(['concept'], ['concepts:index']).concat(own(['concept-state'])),
    playlist: domain(['playlist'], ['playlists:index']).concat(own(['playlist-state'])),
    argument: domain(['argument'], ['arguments:index']).concat(positions, own(['argument-state']),
        domain(['research-graph-core'], []), domain(['research-graph-people'], [])),
    tag: ['tags:index'],
    person: people,
    personGroup: domain(['person-group'], ['person-groups:index']).concat(own(['person-group-state'])),
    member: domain(['person-group'], ['person-groups:index']).concat(own(['person-group-state']), people,
        ['person-group-memberships:' + MEMBER]),
    passage: ['work-passages:' + QUEUED_WORK],
    project: [],
};
const EXPECTED = {
    MARK_WORK_OPENED: RULES.work, CREATE_WORK: RULES.work, DELETE_WORK: RULES.work,
    SET_WORK_RESEARCH_NOTE: RULES.work, SET_WORK_PRIVATE_NOTE: RULES.work,
    SET_WORK_METADATA_FIELD: workAnd('work-metadata-state'),
    SET_WORK_SOURCE: workAnd('work-source-state'),
    ADD_WORK_TAG: workAnd('work-tag-options'), REMOVE_WORK_TAG: workAnd('work-tag-options'),
    ADD_WORK_PERSON_ROLE: workAnd('work-people-state'), REMOVE_WORK_PERSON_ROLE: workAnd('work-people-state'),
    SET_WORK_PERSON_ROLE_CREDIT: workAnd('work-people-state'),
    CREATE_PDF_ANNOTATION: workAnd('work-annotations-snapshot'),
    SET_PDF_ANNOTATION: workAnd('work-annotations-snapshot'),
    DELETE_PDF_ANNOTATION: workAnd('work-annotations-snapshot'),
    SET_WORK_FOLDER: workAnd('work-folder-state'),
    SET_WORK_PLAYLIST: workAnd('work-playlist-state'),
    CREATE_FOLDER: RULES.folder, SET_FOLDER_FIELD: RULES.folder, DELETE_FOLDER: RULES.folder,
    ADD_FOLDER_TAG: RULES.folderTag, REMOVE_FOLDER_TAG: RULES.folderTag,
    CREATE_TAG: RULES.tag, SET_TAG_FIELD: RULES.tag, DELETE_TAG: RULES.tag, MERGE_TAG: RULES.tag,
    CREATE_PERSON: RULES.person, DELETE_PERSON: RULES.person, SET_PERSON_METADATA_FIELD: RULES.person,
    CREATE_PERSON_GROUP: RULES.personGroup, SET_PERSON_GROUP_FIELD: RULES.personGroup,
    DELETE_PERSON_GROUP: RULES.personGroup,
    ADD_PERSON_GROUP_MEMBER: RULES.member, REMOVE_PERSON_GROUP_MEMBER: RULES.member,
    CREATE_PLAYLIST: RULES.playlist, SET_PLAYLIST_FIELD: RULES.playlist,
    REORDER_PLAYLIST_ITEMS: RULES.playlist, DELETE_PLAYLIST: RULES.playlist,
    CREATE_CONCEPT: RULES.concept, SET_CONCEPT_FIELD: RULES.concept, SET_CONCEPT_IDENTITY: RULES.concept,
    SET_CONCEPT_PARENTS: RULES.concept, DELETE_CONCEPT: RULES.concept,
    CREATE_POSITION: RULES.position, SET_POSITION_FIELD: RULES.position, DELETE_POSITION: RULES.position,
    CREATE_ARGUMENT: RULES.argument, SET_ARGUMENT_FIELD: RULES.argument, SET_ARGUMENT_SOURCES: RULES.argument,
    SET_ARGUMENT_TARGETS: RULES.argument, DELETE_ARGUMENT: RULES.argument,
    CREATE_NOTE: [], SET_NOTE_FIELD: own(['note']), DELETE_NOTE: [],
    CREATE_PASSAGE: RULES.passage, SET_PASSAGE_FIELDS: RULES.passage, DELETE_PASSAGE: RULES.passage,
};
for (const name of PRKS_LOCAL_OPERATION_TYPES) {
    if (name.includes('_PROJECT')) EXPECTED[name] = RULES.project;
}

function operation(name) {
    const payload = name.endsWith('_PERSON_GROUP_MEMBER') ? { person_id: MEMBER } : {};
    return { op_id: 'op-' + name, operation: name, entity_type: 'x', entity_id: ID, payload,
        local_context: { work_id: QUEUED_WORK }, status: 'conflict' };
}

/** Two tabs over one cache: `left` discards, `right` reads. */
function tabs() {
    const db = createFakeIndexedDBFactory({ ordered: true });
    const cache = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: db });
    const tab = () => createPrksOfflineRuntime({ store: cache(), window: null });
    return { store: cache(), left: tab(), right: tab() };
}

async function seed(store) {
    for (const kind of KINDS) {
        for (const id of [ID, OTHER]) assert.ok(await store.putEntity(kind, id, { kind, id }, '', null));
    }
    assert.ok(await store.putEntity('work-passages', QUEUED_WORK, [], '', null));
    assert.ok(await store.putEntity('person-group-memberships', MEMBER, [], '', null));
    for (const list of LISTS) assert.ok(await store.putList(list, [], '', null));
}

async function held(store) {
    const keys = [];
    for (const kind of KINDS) {
        for (const id of [ID, OTHER]) if (await store.getEntity(kind, id)) keys.push(kind + ':' + id);
    }
    if (await store.getEntity('work-passages', QUEUED_WORK)) keys.push('work-passages:' + QUEUED_WORK);
    if (await store.getEntity('person-group-memberships', MEMBER)) keys.push('person-group-memberships:' + MEMBER);
    for (const list of LISTS) if (await store.getList(list)) keys.push(list);
    return keys;
}

const results = [];
async function test(name, run) {
    try {
        await run();
        results.push(['PASS', name]);
    } catch (error) {
        results.push(['FAIL', name, error && error.stack || String(error)]);
    }
}

(async () => {
    await test('everyDurableOperationHasARule', async () => {
        assert.deepEqual(Object.keys(EXPECTED).sort(), [...PRKS_LOCAL_OPERATION_TYPES].sort());
    });

    for (const name of PRKS_LOCAL_OPERATION_TYPES) {
        await test('discarding ' + name + ' drops what it stales in every tab', async () => {
            const { store, left, right } = tabs();
            await seed(store);
            const before = await held(store);
            left.discardOperation(operation(name));
            await settle();
            const after = await held(store);
            const dropped = before.filter(key => after.indexOf(key) === -1);
            assert.deepEqual(dropped.sort(), [...new Set(EXPECTED[name])].sort(), name);
            for (const key of dropped.filter(each => !each.endsWith(':index'))) {
                const at = key.indexOf(':');
                assert.equal(await right.peekEntity(key.slice(0, at), key.slice(at + 1)), null, key);
            }
        });
    }

    await test('anUnknownOperationIsRefusedAndDropsNothing', async () => {
        const { store, left } = tabs();
        await seed(store);
        const before = await held(store);
        assert.throws(() => left.discardOperation(operation('RENAME_TAG')), /No discard rule/);
        assert.throws(() => left.discardOperation(/** @type {never} */ (null)), /No discard rule/);
        await settle();
        assert.deepEqual(await held(store), before);
    });

    await test('aReadStartedBeforeTheDiscardCannotRestoreItsAnswer', async () => {
        const { store, left } = tabs();
        await seed(store);
        const token = left.currentEntityGeneration('work-metadata-state', ID);
        const mark = await left.readMark();
        left.discardOperation(operation('SET_WORK_METADATA_FIELD'));
        await settle();
        const kept = await left.cacheServerEntityIfCurrent('work-metadata-state', ID, { stale: true }, token, mark);
        assert.equal(kept, false);
        assert.equal(await store.getEntity('work-metadata-state', ID), null);
    });

    await test('theSameReadWithoutADiscardIsStored', async () => {
        const { store, left } = tabs();
        await seed(store);
        await settle();
        const token = left.currentEntityGeneration('work-metadata-state', ID);
        const mark = await left.readMark();
        const kept = await left.cacheServerEntityIfCurrent('work-metadata-state', ID, { fresh: true }, token, mark);
        assert.equal(kept, true);
        assert.deepEqual((await store.getEntity('work-metadata-state', ID)).value, { fresh: true });
    });

    /* The sync runtime is the one way out of a conflict: a discard asks the
     * offline runtime inside the transaction that removes the row. */
    const resolver = (discardOperation, status = 'conflict') => {
        const calls = [];
        const store = {
            listOperations: async () => [],
            resolveConflict: async (opId, apply, beforeDiscard) => {
                if (status !== 'conflict') {
                    throw Object.assign(new Error('Conflict no longer available.'), { prksLocalStoreCode: 'not_conflict' });
                }
                if (beforeDiscard) beforeDiscard({ op_id: opId, operation: opId.slice(3), entity_id: ID, status });
                calls.push(['resolve', opId, apply]);
            },
        };
        const runtime = globalThis.createPrksSyncRuntime({
            store, online: () => false, request: async () => { throw new Error('offline'); },
            discardOperation: discardOperation && (op => { calls.push(['discard', op.operation]); discardOperation(op); }),
        });
        return { runtime, calls };
    };
    const conflict = name => Object.assign(operation(name), { op_id: 'op-' + name, status: 'conflict' });

    await test('aDiscardStalesTheCacheBeforeTheRowLeavesTheQueue', async () => {
        const { store, left } = tabs();
        await seed(store);
        const seen = [];
        const { runtime, calls } = resolver(op => {
            left.discardOperation(op);
            seen.push(left.peekEntity('work-source-state', ID));
        });
        await runtime.resolveConflict(conflict('SET_WORK_SOURCE'), 'discard');
        assert.deepEqual(calls, [['discard', 'SET_WORK_SOURCE'], ['resolve', 'op-SET_WORK_SOURCE', false]]);
        assert.equal(await seen[0], null, 'the stale source is already ineligible when the row goes');
        runtime.stop();
    });

    await test('aRefusedDiscardKeepsTheRow', async () => {
        const { runtime, calls } = resolver(() => { throw new TypeError('No discard rule'); });
        await assert.rejects(runtime.resolveConflict(conflict('SET_WORK_SOURCE'), 'discard'), /No discard rule/);
        assert.deepEqual(calls, [['discard', 'SET_WORK_SOURCE']]);
        const bare = resolver(null);
        await assert.rejects(bare.runtime.resolveConflict(conflict('SET_WORK_SOURCE'), 'discard'), /No owner/);
        assert.deepEqual(bare.calls, []);
        runtime.stop();
        bare.runtime.stop();
    });

    await test('aConflictResolvedElsewhereStalesNothing', async () => {
        for (const status of ['pending', null]) {
            const { store, left } = tabs();
            await seed(store);
            const { runtime, calls } = resolver(op => left.discardOperation(op), status);
            await assert.rejects(runtime.resolveConflict(conflict('SET_WORK_SOURCE'), 'discard'),
                err => err.prksLocalStoreCode === 'not_conflict');
            assert.deepEqual(calls, []);
            await settle();
            assert.ok(await store.getEntity('work-source-state', ID), 'the cache another tab refreshed stays');
            runtime.stop();
        }
    });

    /* Two tabs resolve one conflict at once against the real queue. The tab
     * that keeps the server's answer refreshes the cache; the discard that
     * lost must not stale it. */
    await test('aLosingDiscardKeepsTheCacheTheWinnerRefreshed', async () => {
        const { store, left, right } = tabs();
        await seed(store);
        const queue = createPrksLocalStore({ dbName: 'prks-local-v2:test',
            indexedDB: createFakeIndexedDBFactory({ ordered: true }) });
        const op = await queue.enqueueOperation({ operation: 'ADD_WORK_TAG', entity_type: 'work', entity_id: ID,
            payload: { tag_id: 'T-1' } });
        await queue.claimOperation(op.op_id);
        await queue.updateOperationSyncState(op.op_id, { status: 'conflict',
            server_result: { code: 'REVISION_CONFLICT', current_revision: 2 } });
        /** @type {Promise<unknown>} */
        let keep;
        /* A separate read of the conflict would let the other tab win in between. */
        const reading = Object.assign({}, queue, {
            getOperation: async opId => { const row = await queue.getOperation(opId); await keep; return row; },
        });
        const runtime = globalThis.createPrksSyncRuntime({
            store: reading, online: () => false, request: async () => { throw new Error('offline'); },
            discardOperation: row => right.discardOperation(row),
        });
        const outcome = promise => promise.then(() => 'resolved', err => err.prksLocalStoreCode || err);
        const discard = outcome(runtime.resolveConflict(op, 'discard'));
        keep = outcome((async () => {
            await queue.resolveConflict(op.op_id, false);
            const token = left.currentEntityGeneration('work-tag-options', ID);
            const mark = await left.readMark();
            assert.equal(await left.cacheServerEntityIfCurrent('work-tag-options', ID, { fresh: true }, token, mark), true);
        })());
        const outcomes = [await discard, await keep].sort();
        assert.deepEqual(outcomes, ['not_conflict', 'resolved'], 'exactly one tab resolves the conflict');
        await settle();
        const cached = await store.getEntity('work-tag-options', ID);
        if (await discard === 'not_conflict') {
            assert.deepEqual(cached && cached.value, { fresh: true }, 'the refreshed Tag options stay');
        } else {
            assert.equal(cached, null, 'the discard that won staled the Tag options');
        }
        runtime.stop();
    });

    await test('applyAndAdoptedDoNotDiscard', async () => {
        const { runtime, calls } = resolver(() => {});
        await runtime.resolveConflict(conflict('ADD_WORK_TAG'), 'apply');
        await runtime.resolveConflict(conflict('ADD_WORK_TAG'), 'adopted');
        assert.deepEqual(calls, [['resolve', 'op-ADD_WORK_TAG', true], ['resolve', 'op-ADD_WORK_TAG', false]]);
        await assert.rejects(runtime.resolveConflict(conflict('ADD_WORK_TAG'), false), /Unknown conflict resolution/);
        assert.equal(calls.length, 2);
        runtime.stop();
    });

    await test('aFolderTagDiscardDropsTheTagOptionsItWasMeasuredAgainst', async () => {
        const { store, left } = tabs();
        await seed(store);
        left.discardOperation(operation('ADD_FOLDER_TAG'));
        await settle();
        assert.equal(await store.getEntity('folder-tag-options', ID), null);
        assert.ok(await store.getList('folders:index'), 'the folder hierarchy does not hold Tags');
    });

    const failed = results.filter(row => row[0] === 'FAIL');
    for (const row of results) console.log(row[0] + '  ' + row[1] + (row[2] ? '\n' + row[2] : ''));
    console.log('OK ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed (' + checks + ' checks)');
    if (failed.length) process.exit(1);
    console.log('discard consequence checks passed');
})();
