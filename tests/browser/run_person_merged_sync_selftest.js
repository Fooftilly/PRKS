'use strict';
/* PERSON_MERGED in the coordinator (#807).
 *
 * The server refuses every operation naming a merged-away Person with 409
 * PERSON_MERGED and the Person it was merged into. The answer never changes,
 * so it settles once as a conflict that names both Persons, and its
 * dependents can never succeed.
 */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/person-metadata-state.js');
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-role-state.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 12; i++) await tick(); }

const SOURCE = 'P-' + 'A'.repeat(32);
const TARGET = 'P-' + 'B'.repeat(32);
const OTHER = 'P-' + 'C'.repeat(32);
const WORK = 'W-' + 'D'.repeat(32);
const MERGED = { code: 'PERSON_MERGED', person_id: SOURCE, target_person_id: TARGET };

function handlers() {
    const stub = handler => Object.assign({}, handler, { reconcile: async () => true });
    return {
        SET_PERSON_METADATA_FIELD: stub(globalThis.prksPersonMetadataSyncHandler),
        ADD_WORK_PERSON_ROLE: stub(globalThis.prksWorkRoleSyncHandler),
        CREATE_PERSON: stub(globalThis.prksPersonSyncHandler),
    };
}

function fieldOp(personId, field, extra) {
    return Object.assign({ operation: 'SET_PERSON_METADATA_FIELD', entity_type: 'person', entity_id: personId,
        payload: { field, value: 'x' }, base_revision: 0 }, extra || {});
}

function roleOp(personId) {
    return { operation: 'ADD_WORK_PERSON_ROLE', entity_type: 'work', entity_id: WORK,
        payload: { person_id: personId, role_type: 'Author', credit_name: '' }, base_revision: 0 };
}

function fieldAck(op) {
    return { code: 'ACKNOWLEDGED', person_id: op.entity_id, field: op.payload.field,
        changed: true, server_revision: 1, value_omitted: true };
}

const names = body => (body.payload && body.payload.person_id) || body.entity_id;
const mergedFor = body => (names(body) === SOURCE ? [409, { ...MERGED, ...(body.entity_type === 'work'
    ? { work_id: body.entity_id } : {}) }] : [200, fieldAck(body)]);

function runtime(store, answer, sent, extra) {
    return globalThis.createPrksSyncRuntime({ ...(extra || {}), store, online: () => true, handlers: handlers(),
        request: async (_path, options) => {
            const body = JSON.parse(options.body);
            sent.push(body.operation + ':' + names(body));
            const [status, data] = answer(body);
            return { ok: status < 300, status, json: async () => data };
        } });
}

function newStore() {
    return createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
}

/* ---- an edit becomes a conflict naming both Persons; its dependents are blocked ---- */
async function editsBecomeConflicts() {
    const store = newStore();
    const field = await store.enqueueOperation(fieldOp(SOURCE, 'about'));
    const role = await store.enqueueOperation(roleOp(SOURCE));
    const waiting = await store.enqueueOperation(fieldOp(SOURCE, 'birth_date', { depends_on: [field.op_id] }));
    const unrelated = await store.enqueueOperation(fieldOp(OTHER, 'about'));
    const sent = [];
    const run = runtime(store, mergedFor, sent);
    await run.wake();
    await settle();
    await run.wake();
    await settle();
    run.stop();

    assert.deepEqual(sent, ['SET_PERSON_METADATA_FIELD:' + SOURCE, 'ADD_WORK_PERSON_ROLE:' + SOURCE,
        'SET_PERSON_METADATA_FIELD:' + OTHER],
    'each refused operation is sent once, the dependent never, and the rest of the queue moves on');
    for (const op of [field, role]) {
        const row = await store.getOperation(op.op_id);
        assert.equal(row.status, 'conflict');
        assert.deepEqual(row.server_result, MERGED, 'the conflict keeps exactly both Person ids');
    }
    const blocked = await store.getOperation(waiting.op_id);
    assert.equal(blocked.status, 'conflict');
    assert.equal(blocked.server_result.code, 'DEPENDENCY_FAILED');
    assert.equal(await store.getOperation(unrelated.op_id), null, 'an operation on another Person retires');
}

/* ---- a create replayed after the Person was merged elsewhere keeps the link ---- */
async function createBecomesConflict() {
    const store = newStore();
    const create = await store.createPerson({ first_name: 'Ann', last_name: 'Lee' });
    const merged = { code: 'PERSON_MERGED', person_id: create.entity_id, target_person_id: TARGET };
    const sent = [];
    const run = runtime(store, () => [409, merged], sent);
    await run.wake();
    await settle();
    run.stop();
    assert.deepEqual(sent, ['CREATE_PERSON:' + create.entity_id]);
    const row = await store.getOperation(create.op_id);
    assert.equal(row.status, 'conflict', 'Diagnostics keeps the create and links the Person kept');
    assert.deepEqual(row.server_result, merged);
}

/* ---- the refusal stales the cache first; a failed stale keeps the row ---- */
async function refusalReconcilesTheCache() {
    const store = newStore();
    const op = await store.enqueueOperation(fieldOp(SOURCE, 'about'));
    const seen = [];
    let writes = false;
    const reconcilePersonMerged = async (result) => {
        const row = await store.getOperation(op.op_id);
        seen.push([result, row.status]);
        return writes;
    };
    const sent = [];
    const run = runtime(store, mergedFor, sent, { reconcilePersonMerged });
    await run.wake();
    await settle();
    run.stop();
    assert.deepEqual(seen, [[{ person_id: SOURCE, target_person_id: TARGET }, 'syncing']],
        'the cache is staled before the refusal settles');
    const kept = await store.getOperation(op.op_id);
    assert.equal(kept.status, 'pending', 'a cache that could not be staled keeps the row for a retry');
    assert.equal(kept.server_result == null, true);

    writes = true;
    // Past the retry backoff.
    const again = runtime(store, mergedFor, sent, { reconcilePersonMerged, now: () => Date.now() + 120000 });
    await again.wake();
    await settle();
    again.stop();
    const row = await store.getOperation(op.op_id);
    assert.equal(row.status, 'conflict');
    assert.deepEqual(row.server_result, MERGED);
    assert.equal(seen.length, 2);
}

/* ---- only a well-formed PERSON_MERGED settles; anything else keeps the old retry path ---- */
async function malformedIsRetried() {
    for (const [status, data] of [
        [409, { code: 'PERSON_MERGED', person_id: SOURCE }],
        [409, { code: 'PERSON_MERGED', person_id: SOURCE, target_person_id: 'P-1' }],
        [400, MERGED],
    ]) {
        const store = newStore();
        const op = await store.enqueueOperation(fieldOp(SOURCE, 'about'));
        const sent = [];
        const run = runtime(store, () => [status, data], sent);
        await run.wake();
        await settle();
        run.stop();
        const row = await store.getOperation(op.op_id);
        assert.equal(row.status, 'pending', 'an answer the family cannot read is retried');
        assert.equal(row.attempt_count, 1);
        assert.equal(row.server_result == null, true);
    }
}

/* ---- a crash between the settle and the dependent walk is repaired on the next wake ---- */
async function repairAfterRestart() {
    const factory = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid });
    const field = await store.enqueueOperation(fieldOp(SOURCE, 'about'));
    const waiting = await store.enqueueOperation(fieldOp(SOURCE, 'birth_date', { depends_on: [field.op_id] }));
    const claimed = await store.claimOperation(field.op_id);
    assert.ok(await store.updateOperationSyncState(field.op_id,
        { status: 'conflict', server_result: MERGED, last_error: null }, claimed),
    'the durable result may carry both Person ids');

    const reopened = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid });
    const sent = [];
    const run = runtime(reopened, mergedFor, sent);
    await run.wake();
    await settle();
    run.stop();
    assert.deepEqual(sent, [], 'nothing is sent for the blocked dependent');
    const blocked = await reopened.getOperation(waiting.op_id);
    assert.equal(blocked.status, 'conflict');
    assert.equal(blocked.server_result.code, 'DEPENDENCY_FAILED');
    assert.deepEqual((await reopened.getOperation(field.op_id)).server_result, MERGED, 'and the conflict is kept');
}

(async () => {
    await editsBecomeConflicts();
    await createBecomesConflict();
    await malformedIsRetried();
    await refusalReconcilesTheCache();
    await repairAfterRestart();
    console.log(`person merged sync checks passed (${checks})`);
})().catch(error => { console.error(error); process.exit(1); });
