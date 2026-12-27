'use strict';
/* WORK_MERGED in the coordinator (#826).
 *
 * The server refuses every operation naming a merged-away Work with 409
 * WORK_MERGED and the Work it now is. The answer never changes, so it is
 * settled once for every family: a conflict that names both Works, or the
 * family's discard for an activity event. Either way its dependents can never
 * succeed, including after a crash between the settle and the dependent walk.
 */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/doc-types.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/work-tag-state.js');
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-open-state.js');
require('../../frontend/js/work-metadata-state.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 12; i++) await tick(); }

const SOURCE = 'W-' + 'A'.repeat(32);
const TARGET = 'W-' + 'B'.repeat(32);
const OTHER = 'W-' + 'C'.repeat(32);
const MERGED = { code: 'WORK_MERGED', work_id: SOURCE, target_work_id: TARGET };

function handlers() {
    const stub = handler => Object.assign({}, handler, { reconcile: async () => true });
    return {
        ADD_WORK_TAG: stub(globalThis.prksWorkTagSyncHandler),
        REMOVE_WORK_TAG: stub(globalThis.prksWorkTagSyncHandler),
        MARK_WORK_OPENED: stub(globalThis.prksWorkOpenSyncHandler),
        SET_WORK_METADATA_FIELD: stub(globalThis.prksWorkMetadataSyncHandler),
    };
}

function tagAck(op) {
    return { code: 'ACKNOWLEDGED', work_id: op.entity_id, tag_id: op.payload.tag_id, present: true,
        server_revision: 1, tag: { id: op.payload.tag_id, name: 'Tag', color: null, aliases: [] } };
}

function runtime(store, answer, sent, extra) {
    return globalThis.createPrksSyncRuntime({ ...(extra || {}), store, online: () => true, handlers: handlers(),
        request: async (_path, options) => {
            const body = JSON.parse(options.body);
            sent.push(body.operation + ':' + body.entity_id);
            const [status, data] = answer(body);
            return { ok: status < 300, status, json: async () => data };
        } });
}

function newStore() {
    return createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
}

function tagOp(workId, tagId, extra) {
    return Object.assign({ operation: 'ADD_WORK_TAG', entity_type: 'work', entity_id: workId,
        payload: { tag_id: tagId }, base_revision: 0 }, extra || {});
}

const mergedFor = body => (body.entity_id === SOURCE ? [409, MERGED] : [200, tagAck(body)]);

/* ---- a deliberate edit becomes a conflict naming both Works; its dependents are blocked ---- */
async function editsBecomeConflicts() {
    const store = newStore();
    const tag = await store.enqueueOperation(tagOp(SOURCE, 'T-1'));
    const field = await store.enqueueOperation({ operation: 'SET_WORK_METADATA_FIELD', entity_type: 'work',
        entity_id: SOURCE, payload: { field: 'doi', value: '10.1000/x' }, base_revision: 0 });
    const waiting = await store.enqueueOperation(tagOp(SOURCE, 'T-2', { depends_on: [tag.op_id] }));
    const unrelated = await store.enqueueOperation(tagOp(OTHER, 'T-3'));
    const sent = [];
    const run = runtime(store, mergedFor, sent);
    await run.wake();
    await settle();
    await run.wake();
    await settle();
    run.stop();

    assert.deepEqual(sent, ['ADD_WORK_TAG:' + SOURCE, 'SET_WORK_METADATA_FIELD:' + SOURCE, 'ADD_WORK_TAG:' + OTHER],
        'each refused operation is sent once, the dependent never, and the rest of the queue moves on');
    for (const op of [tag, field]) {
        const row = await store.getOperation(op.op_id);
        assert.equal(row.status, 'conflict');
        assert.deepEqual(row.server_result, MERGED, 'the conflict keeps the Work it now is');
    }
    const blocked = await store.getOperation(waiting.op_id);
    assert.equal(blocked.status, 'conflict');
    assert.equal(blocked.server_result.code, 'DEPENDENCY_FAILED');
    assert.equal(await store.getOperation(unrelated.op_id), null, 'an operation on another Work retires');
}

/* ---- an activity event is the family's discard, and still blocks what waited on it ---- */
async function activityIsDiscarded() {
    const store = newStore();
    const open = await store.enqueueOperation({ operation: 'MARK_WORK_OPENED', entity_type: 'work',
        entity_id: SOURCE, occurred_at: '2026-09-11T10:00:00.000Z' });
    const waiting = await store.enqueueOperation(tagOp(SOURCE, 'T-1', { depends_on: [open.op_id] }));
    const sent = [];
    const run = runtime(store, mergedFor, sent);
    await run.wake();
    await settle();
    run.stop();
    assert.deepEqual(sent, ['MARK_WORK_OPENED:' + SOURCE]);
    const kept = await store.getOperation(open.op_id);
    assert.ok(kept === null || (kept.status === 'acknowledged' && kept.server_result.code === 'WORK_MERGED'),
        'the open is consumed, never parked as a decision');
    const blocked = await store.getOperation(waiting.op_id);
    assert.equal(blocked.status, 'conflict');
    assert.equal(blocked.server_result.code, 'DEPENDENCY_FAILED');
}

/* ---- the refusal stales both Works' cache first; a failed stale keeps the row ---- */
async function refusalReconcilesTheCache() {
    const store = newStore();
    const op = await store.enqueueOperation(tagOp(SOURCE, 'T-1'));
    const seen = [];
    let writes = false;
    const reconcileWorkMerged = async (result, sentOp) => {
        const row = await store.getOperation(op.op_id);
        assert.equal(sentOp && sentOp.op_id, op.op_id, 'the cache learns which operation it reconciles');
        seen.push([result, row.status]);
        return writes;
    };
    const sent = [];
    const run = runtime(store, mergedFor, sent, { reconcileWorkMerged });
    await run.wake();
    await settle();
    run.stop();
    assert.deepEqual(seen, [[{ work_id: SOURCE, target_work_id: TARGET }, 'syncing']],
        'the cache is staled before the refusal settles');
    const kept = await store.getOperation(op.op_id);
    assert.equal(kept.status, 'pending', 'a cache that could not be staled keeps the row for a retry');
    assert.equal(kept.server_result == null, true);

    writes = true;
    // Past the retry backoff.
    const again = runtime(store, mergedFor, sent, { reconcileWorkMerged, now: () => Date.now() + 120000 });
    await again.wake();
    await settle();
    again.stop();
    const row = await store.getOperation(op.op_id);
    assert.equal(row.status, 'conflict');
    assert.deepEqual(row.server_result, MERGED, 'the refused intent keeps both ids');
    assert.equal(seen.length, 2);
}

/* ---- a legacy 8-hex Work id settles the same way ---- */
async function legacyIdsSettle() {
    const legacy = 'W-' + 'D'.repeat(8);
    const store = newStore();
    const op = await store.enqueueOperation(tagOp(legacy, 'T-1'));
    const answer = { code: 'WORK_MERGED', work_id: legacy, target_work_id: 'W-' + 'E'.repeat(8) };
    const sent = [];
    const run = runtime(store, () => [409, answer], sent);
    await run.wake();
    await settle();
    run.stop();
    const row = await store.getOperation(op.op_id);
    assert.equal(row.status, 'conflict', 'a legacy id is a Work id too');
    assert.deepEqual(row.server_result, answer);
    assert.equal(row.attempt_count, 1);
}

/* ---- only a well-formed WORK_MERGED settles; anything else keeps the old retry path ---- */
async function malformedIsRetried() {
    for (const [status, data] of [
        [409, { code: 'WORK_MERGED', work_id: SOURCE }],
        [409, { code: 'WORK_MERGED', work_id: SOURCE, target_work_id: 'W-1' }],
        [409, { code: 'WORK_MERGED', work_id: SOURCE, target_work_id: 'W-' + 'B'.repeat(16) }],
        [400, MERGED],
    ]) {
        const store = newStore();
        const op = await store.enqueueOperation(tagOp(SOURCE, 'T-1'));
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
    const tag = await store.enqueueOperation(tagOp(SOURCE, 'T-1'));
    const waiting = await store.enqueueOperation(tagOp(SOURCE, 'T-2', { depends_on: [tag.op_id] }));
    const claimed = await store.claimOperation(tag.op_id);
    assert.ok(await store.updateOperationSyncState(tag.op_id,
        { status: 'conflict', server_result: MERGED, last_error: null }, claimed),
        'the durable result may carry both Work ids');
    assert.equal((await store.getOperation(waiting.op_id)).status, 'pending');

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
    assert.deepEqual((await reopened.getOperation(tag.op_id)).server_result, MERGED, 'and the conflict is kept');
}

(async () => {
    await editsBecomeConflicts();
    await activityIsDiscarded();
    await malformedIsRetried();
    await legacyIdsSettle();
    await refusalReconcilesTheCache();
    await repairAfterRestart();
    console.log(`work merged sync checks passed (${checks})`);
})().catch(error => { console.error(error); process.exit(1); });
