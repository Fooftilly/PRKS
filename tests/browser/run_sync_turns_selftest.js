'use strict';
/* Which queued change is sent next, and when: a change that waits for its
 * retry holds back only what depends on its order, a change queued while a
 * drain ends is sent, and an answer whose body stalls is asked for again. */
require('./lib/virtual_time.js').installVirtualTime();
const assert = require('assert/strict');
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');

let ids = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++ids).toString(16).padStart(12, '0');
const tick = ms => new Promise(resolve => setTimeout(resolve, ms || 1));
const EDITS = ['SET_WORK_SOURCE', 'SET_PERSON_METADATA_FIELD', 'ADD_WORK_PERSON_ROLE', 'SET_WORK_PERSON_ROLE_CREDIT'];
const NAMED = ['CREATE_TAG', 'DELETE_FOLDER'];
const ack = op => ({ ok: true, status: 200,
    json: async () => ({ code: 'ACKNOWLEDGED', entity_id: op.entity_id, server_revision: 1 }) });
const down = { ok: false, status: 503, json: async () => ({}) };

function world(answer, options) {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const sent = [];
    const handler = { isResult: data => !!data && typeof data.code === 'string',
        reconcile: async () => true, terminal: data => ({ conflict: { code: data.code } }) };
    const runtime = globalThis.createPrksSyncRuntime(Object.assign({
        store, online: () => true, lock: fn => fn(), independent: new Set(EDITS),
        handlers: Object.fromEntries(EDITS.concat(NAMED).map(name => [name, handler])),
        request: async (_path, init, policy) => {
            const op = JSON.parse(init.body);
            sent.push(op.entity_id);
            return answer(op, sent, policy);
        },
    }, options));
    const queue = (operation, entity_id, payload) => store.enqueueOperation({ operation, entity_type: 'work',
        entity_id, payload: payload || { value: entity_id }, base_revision: 0, depends_on: [] });
    return { store, runtime, sent, queue };
}

/** A change the server always fails leaves the other independent changes their turn. */
async function aFailingEditDoesNotTakeEveryTurn() {
    const w = world(op => (op.entity_id === 'W-BAD' ? down : ack(op)));
    for (const id of ['W-BAD', 'W-2', 'W-3']) await w.queue('SET_WORK_SOURCE', id);
    await w.runtime.wake();
    await tick(1600);
    assert.deepEqual(w.sent.slice(0, 3), ['W-BAD', 'W-2', 'W-3']);
    await tick(10 * 60 * 1000);
    w.runtime.stop();
    const left = await w.store.listOperations();
    assert.deepEqual(left.map(op => [op.entity_id, op.status]), [['W-BAD', 'pending']]);
    assert.ok(w.sent.length < 20, 'the failing change keeps its backoff: ' + w.sent.length);
    assert.equal(new Set(w.sent.slice(3)).size, 1);
}

/** Two changes of one Work, and any pair where order can matter, keep the queue's order. */
async function orderHoldsWhereItMatters() {
    const pairs = [
        [['SET_WORK_SOURCE', 'W-1'], ['SET_WORK_SOURCE', 'W-1']],
        [['SET_WORK_SOURCE', 'W-1'], ['DELETE_FOLDER', 'F-1']],
        [['CREATE_TAG', 'T-1'], ['SET_WORK_SOURCE', 'W-1']],
        [['CREATE_TAG', 'T-1'], ['CREATE_TAG', 'T-2']],
        [['SET_PERSON_METADATA_FIELD', 'P-1'], ['SET_WORK_PERSON_ROLE_CREDIT', 'W-1', { person_id: 'P-1' }]],
        [['SET_WORK_PERSON_ROLE_CREDIT', 'W-1', { person_id: 'P-1' }], ['ADD_WORK_PERSON_ROLE', 'W-2', { person_id: 'P-1' }]],
    ];
    for (const [first, second] of pairs) {
        let failing = 3;
        const answered = [];
        const w = world(op => {
            if (failing > 0) { failing -= 1; answered.push(op.op_id); return down; }
            answered.push(op.op_id);
            return ack(op);
        });
        const a = await w.queue(...first);
        const b = await w.queue(...second);
        await w.runtime.wake();
        await tick(5 * 60 * 1000);
        w.runtime.stop();
        assert.deepEqual(answered, [a.op_id, a.op_id, a.op_id, a.op_id, b.op_id], first + ' then ' + second);
    }
}

/** While the server fails everything, the pause between requests grows. */
async function anOutageIsNotHammered() {
    for (const answer of [down, { ok: true, status: 200, json: async () => ({ unexpected: true }) }]) {
        const w = world(() => answer, { handlers: { SET_WORK_SOURCE: { isResult: data => !!data.code } } });
        for (let i = 0; i < 40; i++) await w.queue('SET_WORK_SOURCE', 'W-' + i);
        await w.runtime.wake();
        await tick(5 * 60 * 1000);
        w.runtime.stop();
        assert.ok(w.sent.length <= 12, 'requests in five minutes: ' + w.sent.length);
    }
}

/** A change queued right after any read of the queue is sent without another event. */
async function aWakeDuringADrainIsKept() {
    for (const lock of [fn => fn(), null]) {
        for (let at = 1, last = false; !last; at += 1) {
            const w = world(ack, { lock });
            const list = w.store.listOperations;
            let reads = 0;
            w.store.listOperations = async () => {
                const rows = await list();
                reads += 1;
                if (reads === at) { await w.queue('SET_WORK_SOURCE', 'W-LATE'); w.runtime.changed(); }
                return rows;
            };
            await w.runtime.wake();
            // Stopped now: only the drain itself may have sent it.
            w.runtime.stop();
            last = reads < at;
            if (last) assert.ok(at > 4, 'every read of an empty drain is covered');
            else assert.deepEqual(w.sent, ['W-LATE'], 'queued after read ' + at);
        }
    }
}

/** Headers without a body do not hold the queue: the same operation is sent again. */
async function aStalledBodyIsAskedForAgain() {
    let first = true;
    const opIds = [];
    let download;
    const w = world((op, _sent, policy) => {
        opIds.push(op.op_id);
        if (!first) return ack(op);
        first = false;
        download = policy.bodySignal;
        return { ok: true, status: 200, json: () => new Promise(() => {}) };
    });
    await w.queue('SET_WORK_SOURCE', 'W-1');
    void w.runtime.wake();
    await tick(19 * 1000);
    assert.equal(download.aborted, false);
    await tick(41 * 1000);
    w.runtime.stop();
    assert.equal(download.aborted, true, 'the stalled download keeps no connection');
    assert.equal(opIds.length, 2);
    assert.equal(opIds[0], opIds[1]);
    assert.deepEqual(await w.store.listOperations(), []);
}

/** A status write that fails after a failed request does not strand the operation. */
async function aFailedStatusWriteIsRepaired() {
    for (const lock of [fn => fn(), null]) {
        let answers = 0;
        const w = world(op => (answers++ ? ack(op) : down), { lock });
        const op = await w.queue('SET_WORK_SOURCE', 'W-1');
        const write = w.store.updateOperationSyncState;
        let refuse = true;
        w.store.updateOperationSyncState = (id, patch, claim) => {
            if (refuse && patch.status === 'pending') { refuse = false; return Promise.reject(new Error('quota')); }
            return write(id, patch, claim);
        };
        await w.runtime.wake();
        assert.equal((await w.store.getOperation(op.op_id)).status, 'syncing');
        await tick(5 * 60 * 1000);
        w.runtime.stop();
        assert.deepEqual(w.sent, ['W-1', 'W-1'], lock ? 'with Web Locks' : 'without Web Locks');
        assert.deepEqual(await w.store.listOperations(), []);
    }
}

(async () => {
    const tests = [aFailingEditDoesNotTakeEveryTurn, orderHoldsWhereItMatters, anOutageIsNotHammered,
        aWakeDuringADrainIsKept, aStalledBodyIsAskedForAgain, aFailedStatusWriteIsRepaired];
    let failed = 0;
    for (const test of tests) {
        try { await test(); console.log('ok ' + test.name); }
        catch (error) { failed += 1; console.error('FAIL ' + test.name + '\n' + (error && error.stack || error)); }
    }
    process.exitCode = failed ? 1 : 0;
})();
