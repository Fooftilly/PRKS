'use strict';
/* #1473: an ACK is ordered against a cached read by the durable operation
 * sequence, never by a clock. Runs the real local store, offline store and
 * offline runtime over one fake IndexedDB per scenario. A note ACK itself
 * is ordered by the revision the Work read carries, so each scenario asks
 * the reconcile core whether the cached read is proven older than the
 * operation. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/work-notes-state.js');

const RESEARCH = 'SET_WORK_RESEARCH_NOTE';
const QUEUE = 'prks-local-v2:test';
let ids = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++ids).toString(16).padStart(12, '0');
const ack = revision => ({ work_id: 'W', note_kind: 'work-research-note', code: 'ACKNOWLEDGED',
    changed: true, server_revision: revision, value_omitted: true });

function queue(factory, extra) {
    return createPrksLocalStore({ dbName: QUEUE, indexedDB: factory, uuid, ...(extra || {}) });
}

/* One browser tab: its queue, its disposable cache and its runtime. The
 * server answers each Work read with `server.work`, after `server.gate`. */
function tab(factory, local, extra) {
    const server = { work: { id: 'W', text_content: 'A', private_notes: '',
        research_note_revision: 0, private_note_revision: 0 }, gate: null, reads: 0 };
    const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: factory,
        now: extra && extra.now });
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        syncOrder: { readWatermark: local.readWatermark, operationOrder: local.operationOrder },
        prksRequest: async () => {
            server.reads += 1;
            const body = { ...server.work };
            if (server.gate) await server.gate;
            return { ok: true, status: 200, json: async () => body };
        },
        ...(extra || {}) });
    return { cache, offline, server, local };
}

async function read(t) {
    const answer = await t.offline.readThroughEntity('work', 'W', '/api/works/W');
    for (let i = 0; i < 10; i += 1) {
        if (await t.cache.getEntity('work', 'W')) break;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    return answer;
}

const save = (local, text) => local.saveWorkNote('W', RESEARCH, text, { value: 'A', revision: 0 });
const cached = async t => {
    const row = await t.cache.getEntity('work', 'W');
    return row ? row.value.text_content : null;
};
/** The cached Work read is proven older than `op`, by `local`'s queue. */
const readBeforeOp = async (t, op, local) => globalThis.prksSyncReconcile.readBefore(
    (await t.cache.getEntity('work', 'W')).readOrder, (local || t.local).operationOrder(op));

async function watermarks() {
    const local = queue(createFakeIndexedDBFactory());
    assert.equal(await local.readWatermark(), null, 'no device id: nothing to fence a read with');
    const device = await local.getOrCreateDeviceId();
    assert.deepEqual(await local.readWatermark(), { scope: QUEUE, epoch: '1', device, sequence: 0 });
    const op = await save(local, 'B');
    assert.deepEqual(local.operationOrder(op), { scope: QUEUE, epoch: '1', device, sequence: 1 });
    assert.equal((await local.readWatermark()).sequence, 0, 'a save not yet sent leaves the watermark');
    await local.claimOperation(op.op_id);
    assert.equal((await local.readWatermark()).sequence, 1, 'a read after the send sees its sequence');
    assert.equal(local.operationOrder({ ...op, sequence: undefined }), null, 'no sequence, no order');
    assert.equal(local.operationOrder({ ...op, device_id: '' }), null, 'no device, no order');
    assert.equal(local.operationOrder({ ...op, library_epoch: 'x' }), null, 'no epoch, no order');
}

async function beforeAndAfter() {
    /* Read, then save: the ACK is proven and patched in. */
    {
        const factory = createFakeIndexedDBFactory();
        const local = queue(factory);
        await local.getOrCreateDeviceId();
        const t = tab(factory, local);
        await read(t);
        const op = await save(local, 'B');
        assert.equal(await readBeforeOp(t, op), true, 'a read before the save is proven older');
    }
    /* Save and send, then read: the read may hold a newer body, so it is dropped. */
    {
        const factory = createFakeIndexedDBFactory();
        const local = queue(factory);
        await local.getOrCreateDeviceId();
        const t = tab(factory, local);
        const op = await save(local, 'B');
        await local.claimOperation(op.op_id);
        await read(t);
        assert.equal(await readBeforeOp(t, op), false, 'a read after the send is not proven older');
    }
    /* Save, read on reconnect, then send: the server had not seen the save. */
    {
        const factory = createFakeIndexedDBFactory();
        const local = queue(factory);
        await local.getOrCreateDeviceId();
        const t = tab(factory, local);
        const op = await save(local, 'B');
        await read(t);
        await local.claimOperation(op.op_id);
        assert.equal(await readBeforeOp(t, op), true, 'a read before the send is proven older');
    }
}

/* The response arrives first; the save commits while the watermark is taken
 * or before it. Either way a later sequence is never assigned to this read. */
async function concurrentReadAndSave() {
    const factory = createFakeIndexedDBFactory();
    const local = queue(factory);
    await local.getOrCreateDeviceId();
    const t = tab(factory, local);
    let open;
    t.server.gate = new Promise(resolve => { open = resolve; });
    const reading = read(t);
    await new Promise(resolve => setTimeout(resolve, 2));
    const saving = save(local, 'B');
    open();
    const [, op] = await Promise.all([reading, saving]);
    const order = (await t.cache.getEntity('work', 'W')).readOrder;
    assert(order, 'the read has a watermark');
    assert.equal(await readBeforeOp(t, op), order.sequence < op.sequence,
        'the order follows the watermark, whichever commit came first');

    /* A save that committed before the response was validated. */
    const t2 = tab(createFakeIndexedDBFactory(), local);
    let open2;
    t2.server.gate = new Promise(resolve => { open2 = resolve; });
    const reading2 = read(t2);
    await new Promise(resolve => setTimeout(resolve, 2));
    const op2 = await local.saveWorkNote('W', RESEARCH, 'D', { value: 'B', revision: 1 });
    await local.claimOperation(op2.op_id);
    open2();
    await reading2;
    assert((await t2.cache.getEntity('work', 'W')).readOrder.sequence >= op2.sequence,
        'a send claimed before the watermark is never ordered after the read');
    assert.equal(await readBeforeOp(t2, op2), false, 'so that read is not proven older');
}

/* Operation identity. A coalesced note edit replaces its never-sent row
 * with one at a later sequence, created after the read; a claim and its
 * retries keep the sequence. */
async function coalescingAndRetry() {
    const factory = createFakeIndexedDBFactory();
    const local = queue(factory);
    await local.getOrCreateDeviceId();
    const t = tab(factory, local);
    const first = await save(local, 'B');
    await read(t);
    const merged = await save(local, 'C');
    assert.equal(await local.getOperation(first.op_id), null, 'the second edit replaces the first');
    assert(merged.sequence > first.sequence, 'the replacement takes a later sequence');
    const claimed = await local.claimOperation(merged.op_id);
    assert.equal(claimed.sequence, merged.sequence, 'a claim keeps the sequence');
    await local.updateOperationSyncState(merged.op_id, { status: 'pending', attempt_count: 0 });
    const retried = await local.claimOperation(merged.op_id);
    assert.equal(retried.sequence, merged.sequence, 'a retry keeps the sequence');
    assert.equal(await readBeforeOp(t, retried), true, 'the read predates the replacement');
}

/* A delayed ACK: two saves, a read between them, ACKs in order. */
async function delayedAck() {
    const factory = createFakeIndexedDBFactory();
    const local = queue(factory);
    await local.getOrCreateDeviceId();
    const t = tab(factory, local);
    await read(t);
    const research = await save(local, 'B');
    const priv = await local.saveWorkNote('W', 'SET_WORK_PRIVATE_NOTE', 'P', { value: '', revision: 0 });
    assert(await t.offline.reconcileWorkNote(ack(1), research));
    assert.equal(await cached(t), 'B');
    assert(priv.sequence > research.sequence);
    assert.equal((await t.cache.getEntity('work', 'W')).readOrder.sequence, 0,
        'the patched Work keeps the order of its read');
}

/* A clock that steps back changes nothing: no time is compared. */
async function backwardClock() {
    const factory = createFakeIndexedDBFactory();
    let clock = Date.UTC(2026, 10, 28, 12);
    const step = () => { clock -= 3600 * 1000; return clock; };
    const local = queue(factory, { now: step });
    await local.getOrCreateDeviceId();
    const t = tab(factory, local, { now: step });
    await read(t);
    const op = await save(local, 'B');
    assert(Date.parse(op.created_at) < (await t.cache.getEntity('work', 'W')).cachedAt + 1,
        'the save is stamped earlier than the read');
    assert.equal(await readBeforeOp(t, op), true, 'the read is still proven older by sequence');

    /* #1473: save, step the clock back, read a newer server body, then the
     * old ACK arrives. */
    const saved = queue(factory, { now: () => Date.UTC(2030, 0, 1) });
    const op2 = await saved.saveWorkNote('W', RESEARCH, 'C', { value: 'B', revision: 1 });
    await saved.claimOperation(op2.op_id);
    const t2 = tab(createFakeIndexedDBFactory(), local, { now: () => Date.UTC(2029, 0, 1) });
    await read(t2);
    const envelope = await t2.cache.getEntity('work', 'W');
    assert(envelope.cachedAt < Date.parse(op2.created_at), 'the read is stamped before the save');
    assert(envelope.readOrder.sequence >= op2.sequence, 'but its watermark is not before the send');
    assert.equal(await readBeforeOp(t2, op2, saved), false, 'so the read is not proven older');
}

/* Reload and a second tab share the queue database: one sequence. */
async function reloadAndSecondTab() {
    const factory = createFakeIndexedDBFactory();
    const first = queue(factory);
    await first.getOrCreateDeviceId();
    const t = tab(factory, first);
    await read(t);
    const reloaded = queue(factory);
    const op = await save(reloaded, 'B');
    const after = tab(factory, reloaded);
    assert.equal(await readBeforeOp(after, op), true, 'a read before the reload is proven older than a save after it');

    const other = queue(factory);
    const op2 = await other.saveWorkNote('W', RESEARCH, 'C', { value: 'B', revision: 1 });
    assert.equal(op2.sequence, op.sequence + 1, 'the second tab continues the same sequence');
    await other.claimOperation(op2.op_id);
    await read(after);
    const op3 = await other.saveWorkNote('W', 'SET_WORK_PRIVATE_NOTE', 'P', { value: '', revision: 0 });
    assert.equal(await readBeforeOp(after, op2), false, 'a second tab send before this read is not proven');
    await other.claimOperation(op3.op_id);
    await read(after);
    let order = null;
    for (let i = 0; i < 10 && !(order && order.sequence === op3.sequence); i += 1) {
        order = (await after.cache.getEntity('work', 'W')).readOrder;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(order.sequence, op3.sequence, 'a read after the second tab sent sees its sequence');
}

/* A removed database or a restore: sequences from before it are never compared. */
async function resetsAndEpochs() {
    const factory = createFakeIndexedDBFactory();
    const local = queue(factory);
    await local.getOrCreateDeviceId();
    const t = tab(factory, local);
    await read(t);
    const before = (await t.cache.getEntity('work', 'W')).readOrder;
    factory.__databases.delete('prks-local-v2:test');
    const fresh = queue(factory);
    const op = await save(fresh, 'B');
    assert.notEqual(op.device_id, before.device, 'a new database gives a new device id');
    assert.equal(op.sequence, 1, 'the new queue restarts its sequence');
    const t2 = tab(factory, fresh);
    assert.equal(await readBeforeOp(t2, op), false, 'a read from before the removal proves nothing');

    let epoch = '1';
    const restoring = createFakeIndexedDBFactory();
    const local2 = queue(restoring, { libraryEpoch: () => epoch });
    await local2.getOrCreateDeviceId();
    const t3 = tab(restoring, local2);
    await read(t3);
    epoch = '2';
    const op2 = await save(local2, 'B');
    assert.equal(op2.library_epoch, '2');
    assert.equal(await readBeforeOp(t3, op2), false, 'a read under another Library epoch proves nothing');
    epoch = '1';
    assert.equal(await local2.readWatermark(), null, 'an older page gets no watermark after a restore');
}

/* A watermark that cannot be read leaves the read unproven, never fresh. */
async function transactionFailures() {
    const factory = createFakeIndexedDBFactory();
    const local = queue(factory);
    await local.getOrCreateDeviceId();
    const broken = { ...local, readWatermark: async () => { throw new Error('transaction aborted'); } };
    const t = tab(factory, broken);
    const answer = await read(t);
    assert.equal(answer.source, 'server', 'the read itself still succeeds');
    assert.equal((await t.cache.getEntity('work', 'W')).readOrder, null, 'with no watermark');
    const op = await save(local, 'B');
    assert.equal(await readBeforeOp(t, op, local), false, 'an unordered read proves nothing');

    const before = (await local.readWatermark()).sequence;
    await assert.rejects(local.enqueueOperation({ op_id: op.op_id, operation: RESEARCH, entity_type: 'work',
        entity_id: 'W', payload: { text: 'X' }, base_revision: 0 }));
    assert.equal((await local.readWatermark()).sequence, before, 'a failed enqueue does not advance the sequence');

    const stuck = tab(factory, { ...local, readWatermark: () => new Promise(() => {}) },
        { setTimeout: fn => setImmediate(fn), clearTimeout: () => {} });
    assert.equal((await read(stuck)).source, 'server', 'a blocked queue database does not stall the read');
    assert.equal((await stuck.cache.getEntity('work', 'W')).readOrder, null, 'which then has no watermark');

    const noQueue = tab(factory, { readWatermark: null, operationOrder: null });
    await read(noQueue);
    assert.equal((await noQueue.cache.getEntity('work', 'W')).readOrder, null, 'no queue, no order');
}

(async () => {
    await watermarks();
    await beforeAndAfter();
    await concurrentReadAndSave();
    await coalescingAndRetry();
    await delayedAck();
    await backwardClock();
    await reloadAndSecondTab();
    await resetsAndEpochs();
    await transactionFailures();
    console.log('All ' + checks + ' durable-queue ACK ordering checks passed');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
