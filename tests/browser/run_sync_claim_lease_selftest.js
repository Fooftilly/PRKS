'use strict';
/* #1072: two sync runtimes over one IndexedDB queue with no Web Locks -- two
 * tabs on a LAN origin. A new tab never takes a claim whose sender is alive;
 * a dead sender's claim is recovered under its original op_id once its lease
 * lapses; a late answer from a sender that lost its claim changes nothing. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/work-tag-state.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/work-role-state.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 20; i++) await tick(); }
async function waitFor(predicate, label) {
    for (let i = 0; i < 300; i++) {
        if (await predicate()) return;
        await tick();
    }
    throw new Error('timed out waiting for: ' + label);
}
/* A wake that sends waits on its request; the checks only need its effects. */
function wakeSettled(runtime) {
    return Promise.race([runtime.wake(), new Promise(resolve => setTimeout(resolve, 200))]);
}
const MINUTES = 60 * 1000;
const tag = { id: 'T-A', name: 'Existing', color: '#123456', aliases: [] };
const tagAck = { code: 'ACKNOWLEDGED', work_id: 'W-R', tag_id: tag.id, present: true, server_revision: 1, tag };
const personAck = op => ({ code: 'ACKNOWLEDGED', person_id: op.entity_id, changed: true,
    person: { id: op.entity_id, first_name: 'Jane', last_name: 'Doe' } });
const ok = data => ({ ok: true, status: 200, json: async () => data });

function world() {
    const factory = createFakeIndexedDBFactory();
    const clock = { now: Date.parse('2020-01-01T00:00:00Z') };
    const now = () => clock.now;
    const sent = [];
    const acked = [];
    const reconciled = [];
    function tab(name, lock) {
        const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid, now });
        const calls = [];
        const handler = base => Object.assign({}, base,
            { reconcile: async () => { reconciled.push(name); return true; } });
        const runtime = globalThis.createPrksSyncRuntime({ store, online: () => true, now, lock,
            request: (_path, init) => new Promise((resolve, reject) => {
                sent.push({ tab: name, op_id: JSON.parse(init.body).op_id });
                calls.push({ resolve, reject });
            }),
            handlers: {
                ADD_WORK_TAG: handler(globalThis.prksWorkTagSyncHandler),
                CREATE_PERSON: handler(globalThis.prksPersonSyncHandler),
                ADD_WORK_PERSON_ROLE: handler(globalThis.prksWorkRoleSyncHandler),
            } });
        runtime.subscribe(event => { if (event.acknowledged) acked.push({ tab: name, op_id: event.op.op_id }); });
        return { store, runtime, calls };
    }
    return { clock, sent, acked, reconciled, tab };
}

async function liveClaimIsNotTaken() {
    const w = world();
    const a = w.tab('A');
    const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');

    const b = w.tab('B');
    await wakeSettled(b.runtime);
    const row = await b.store.getOperation(op.op_id);
    assert.equal(row.status, 'syncing', "a new tab leaves a live tab's claim alone");
    assert.deepEqual(w.sent.map(s => s.tab), ['A'], 'a live claim is sent once');
    assert.equal(row.attempt_count, 1, 'and does not count another attempt');

    a.calls[0].resolve(ok(tagAck));
    await waitFor(async () => (await b.store.getOperation(op.op_id)) === null, 'A retires its ACK');
    assert.deepEqual(w.acked, [{ tab: 'A', op_id: op.op_id }]);
    a.runtime.stop(); b.runtime.stop();
}

async function deadClaimIsRecovered() {
    const w = world();
    const a = w.tab('A');
    const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');
    const b = w.tab('B');
    await wakeSettled(b.runtime);
    assert.equal(b.calls.length, 0);

    // A's page is gone: its request never answers and its timers never run.
    a.runtime.stop();
    w.clock.now += 10 * MINUTES;
    await wakeSettled(b.runtime);
    await waitFor(() => b.calls.length === 1, 'B recovers the abandoned claim');
    assert.deepEqual(w.sent.map(s => s.op_id), [op.op_id, op.op_id], 'recovery resends the original op_id');
    assert.equal((await b.store.getOperation(op.op_id)).attempt_count, 2);
    b.calls[0].resolve(ok(tagAck));
    await waitFor(async () => (await b.store.getOperation(op.op_id)) === null, 'B retires its ACK');
    assert.deepEqual(w.acked, [{ tab: 'B', op_id: op.op_id }]);
    b.runtime.stop();
}

/* A frozen tab is not a dead one: its lease lapses, another tab recovers the
 * claim, and then the frozen tab's request answers after all. A Work role
 * waits on the Person, which keeps the acknowledged Person row queued. */
async function lapsedPersonClaim() {
    const w = world();
    const a = w.tab('A');
    const person = await a.store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const role = await a.store.saveWorkPersonRole('W-1',
        { person_id: person.entity_id, role_type: 'Author', state: '' }, { state: null, revision: 0 }, null);
    assert.deepEqual(role.depends_on, [person.op_id]);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends the Person');
    a.runtime.stop();
    w.clock.now += 10 * MINUTES;
    const b = w.tab('B');
    void b.runtime.wake();
    await waitFor(() => b.calls.length === 1, 'B recovers the Person');
    assert.deepEqual(w.sent.map(s => s.op_id), [person.op_id, person.op_id]);
    return { w, a, b, person: await b.store.getOperation(person.op_id) };
}

async function lostClaimAcksLate() {
    const { w, a, b, person } = await lapsedPersonClaim();
    a.calls[0].resolve(ok(personAck(person)));
    await settle();
    assert.equal((await b.store.getOperation(person.op_id)).status, 'syncing', "a lost claim's ACK leaves the new claim alone");
    assert.deepEqual(w.reconciled, [], 'and is not reconciled');
    assert.deepEqual(w.acked, [], 'nor shown as acknowledged');
    b.calls[0].resolve(ok(personAck(person)));
    await waitFor(() => b.calls.length === 2, 'B sends the role');
    assert.equal((await b.store.getOperation(person.op_id)).status, 'acknowledged');
    assert.deepEqual(w.reconciled, ['B']);
    assert.deepEqual(w.acked, [{ tab: 'B', op_id: person.op_id }], 'one acknowledgement');
    b.runtime.stop();
}

async function lostClaimFailsLate() {
    const { w, a, b, person } = await lapsedPersonClaim();
    b.calls[0].resolve(ok(personAck(person)));
    await waitFor(() => b.calls.length === 2, 'B sends the role');
    a.calls[0].reject(new Error('network'));
    await settle();
    assert.equal((await b.store.getOperation(person.op_id)).status, 'acknowledged',
        'a late failure cannot resurrect an acknowledged row');
    assert.equal(w.sent.length, 3, 'nothing is sent again');
    assert.deepEqual(w.acked, [{ tab: 'B', op_id: person.op_id }]);
    b.runtime.stop();
}

/* With Web Locks the lock holder is the only sender, so startup recovers
 * every interrupted claim at once. */
async function lockedStartupRecoversAll() {
    const w = world();
    const a = w.tab('A');
    const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');
    a.runtime.stop();
    const sent = [];
    const locked = globalThis.createPrksSyncRuntime({ store: a.store, online: () => true,
        now: () => w.clock.now, lock: fn => fn(),
        request: async (_path, init) => { sent.push(JSON.parse(init.body).op_id); return ok(tagAck); },
        handlers: { ADD_WORK_TAG: Object.assign({}, globalThis.prksWorkTagSyncHandler, { reconcile: async () => true }) } });
    await locked.wake();
    w.clock.now += 10 * MINUTES;
    await locked.wake();
    locked.stop();
    assert.deepEqual(sent, [op.op_id]);
    assert.equal(await a.store.getOperation(op.op_id), null);
}

/* A lease that lapses while the tab is busy sending something else is still
 * recovered once that send settles. */
async function leaseLapsesDuringSend() {
    const w = world();
    const a = w.tab('A');
    const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');
    a.runtime.stop();
    w.clock.now = (await a.store.getOperation(op.op_id)).claim_until - 20;
    const b = w.tab('B');
    const person = await b.store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    void b.runtime.wake();
    await waitFor(() => b.calls.length === 1, 'B sends the Person');
    w.clock.now += MINUTES;
    await new Promise(resolve => setTimeout(resolve, 700));
    b.calls[0].resolve(ok(personAck(person)));
    for (let i = 0; i < 150 && b.calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(b.calls.length, 2, 'the lapsed claim is recovered after the busy send');
    assert.equal(w.sent[2].op_id, op.op_id);
    b.runtime.stop();
}

/* Another tab claims the row between the scan that saw its lease lapse and
 * the recovery transaction: the refused recovery still schedules the next check. */
async function reclaimBeforeRecovery() {
    const w = world();
    const a = w.tab('A');
    const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');
    a.runtime.stop();
    w.clock.now += 3 * MINUTES;
    const b = w.tab('B');
    const recover = b.store.recoverLapsedClaim;
    let reclaimed = false;
    b.store.recoverLapsedClaim = async (opId, at) => {
        if (!reclaimed) {
            reclaimed = true;
            await a.store.recoverLapsedClaim(opId, at);
            await a.store.claimOperation(opId, { owner: 'r-other', until: w.clock.now + 30 });
        }
        return recover(opId, at);
    };
    await wakeSettled(b.runtime);
    assert.equal(b.calls.length, 0, 'a live claim is not recovered');
    w.clock.now += MINUTES;
    for (let i = 0; i < 150 && b.calls.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(b.calls.length, 1, 'the new lease is checked again when it lapses');
    assert.equal(w.sent[1].op_id, op.op_id);
    b.runtime.stop();
}

/* A request still live past its deadline keeps its claim: another tab sends
 * the operation only after the lease lapses. */
async function stalledTransport() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 30 : ms, ...rest);
    try {
        const w = world();
        const a = w.tab('A');
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        await new Promise(resolve => realSetTimeout(resolve, 100));
        const claimed = await a.store.getOperation(op.op_id);
        assert.equal(claimed.status, 'syncing', 'the deadline keeps the claim');
        assert.ok(claimed.claim_owner);
        a.runtime.stop();
        globalThis.setTimeout = realSetTimeout;
        w.clock.now += MINUTES;
        const b = w.tab('B');
        await wakeSettled(b.runtime);
        assert.equal(b.calls.length, 0, 'B sends nothing beside the live request');
        w.clock.now += 2 * MINUTES;
        void b.runtime.wake();
        await waitFor(() => b.calls.length === 1, 'B sends once the lease lapses');
        assert.deepEqual(w.sent.map(s => s.op_id), [op.op_id, op.op_id], 'the retry keeps the op_id');
        a.calls[0].resolve(ok(tagAck));
        await settle();
        assert.equal((await b.store.getOperation(op.op_id)).status, 'syncing', "the stalled answer leaves B's claim alone");
        assert.deepEqual(w.acked, []);
        b.calls[0].resolve(ok(tagAck));
        await waitFor(async () => (await b.store.getOperation(op.op_id)) === null, 'B retires its ACK');
        assert.deepEqual(w.acked, [{ tab: 'B', op_id: op.op_id }]);
        b.runtime.stop();
    } finally { globalThis.setTimeout = realSetTimeout; }
}

/* A tab that gave up waiting on a stalled request sends nothing more until
 * that request settles; then it gives the claim back and retries. */
async function oneStalledRequestAtATime() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 30 : ms, ...rest);
    try {
        const w = world();
        const a = w.tab('A');
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        await new Promise(resolve => realSetTimeout(resolve, 100));
        for (let i = 0; i < 3; i++) {
            w.clock.now += 10 * 1000;
            await wakeSettled(a.runtime);
        }
        assert.equal(a.calls.length, 1, 'no second POST while the first is outstanding');
        assert.equal((await a.store.getOperation(op.op_id)).status, 'syncing');
        a.calls[0].reject(new Error('network'));
        await waitFor(() => a.calls.length === 2, 'A retries once the stalled request settles');
        assert.deepEqual(w.sent.map(s => s.op_id), [op.op_id, op.op_id]);
        a.calls[1].resolve(ok(tagAck));
        await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
        a.runtime.stop();
    } finally { globalThis.setTimeout = realSetTimeout; }
}

/* A response whose body never arrives counts as outstanding too. */
async function oneStalledBodyAtATime() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 30 : ms, ...rest);
    try {
        const w = world();
        const a = w.tab('A');
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        let finishBody;
        a.calls[0].resolve({ ok: true, status: 200, json: () => new Promise(resolve => { finishBody = resolve; }) });
        await new Promise(resolve => realSetTimeout(resolve, 100));
        for (let i = 0; i < 3; i++) {
            w.clock.now += 10 * 1000;
            await wakeSettled(a.runtime);
        }
        assert.equal(a.calls.length, 1, 'no second POST while the first body is outstanding');
        assert.equal((await a.store.getOperation(op.op_id)).status, 'syncing', 'the stalled body keeps the claim');
        finishBody(tagAck);
        await waitFor(() => a.calls.length === 2, 'A retries once the stalled body settles');
        assert.deepEqual(w.sent.map(s => s.op_id), [op.op_id, op.op_id]);
        a.calls[1].resolve(ok(tagAck));
        await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
        a.runtime.stop();
    } finally { globalThis.setTimeout = realSetTimeout; }
}

/* Headers that arrive after the deadline still leave their body outstanding. */
async function lateHeadersStalledBody() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 30 : ms, ...rest);
    try {
        const w = world();
        const a = w.tab('A');
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        await new Promise(resolve => realSetTimeout(resolve, 100));
        let finishBody;
        a.calls[0].resolve({ ok: true, status: 200, json: () => new Promise(resolve => { finishBody = resolve; }) });
        for (let i = 0; i < 3; i++) {
            w.clock.now += 10 * 1000;
            await wakeSettled(a.runtime);
        }
        assert.equal(a.calls.length, 1, 'no second POST while the late body is outstanding');
        assert.equal(typeof finishBody, 'function', 'the late response body is read');
        finishBody(tagAck);
        await waitFor(() => a.calls.length === 2, 'A retries once the late body settles');
        a.calls[1].resolve(ok(tagAck));
        await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
        a.runtime.stop();
    } finally { globalThis.setTimeout = realSetTimeout; }
}

/* A failed write when the stalled request settles still leaves a wake that
 * recovers the claim. */
async function lateSettlementWriteFails() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 || ms === 5000 ? 30 : ms, ...rest);
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
        const w = world();
        const a = w.tab('A');
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        await new Promise(resolve => realSetTimeout(resolve, 100));
        const update = a.store.updateOperationSyncState;
        a.store.updateOperationSyncState = (...args) => {
            a.store.updateOperationSyncState = update;
            return Promise.reject(new Error('transaction aborted'));
        };
        w.clock.now += 3 * MINUTES;
        a.calls[0].reject(new Error('network'));
        await waitFor(() => a.calls.length === 2, 'A recovers the claim and retries');
        assert.deepEqual(w.sent.map(s => s.op_id), [op.op_id, op.op_id]);
        assert.deepEqual(unhandled, []);
        a.calls[1].resolve(ok(tagAck));
        await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
        a.runtime.stop();
    } finally {
        process.off('unhandledRejection', onUnhandled);
        globalThis.setTimeout = realSetTimeout;
    }
}

/* The Web Lock is held while a request is live, however slow: releasing it
 * would let another tab send the same operation beside it. */
async function lockHeldThroughSlowRequest() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 30 : ms, ...rest);
    try {
        const w = world();
        let held = false;
        const lock = async fn => {
            if (held) return undefined;
            held = true;
            try { return await fn(); } finally { held = false; }
        };
        const a = w.tab('A', lock);
        const b = w.tab('B', lock);
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        await new Promise(resolve => realSetTimeout(resolve, 100));
        for (let i = 0; i < 3; i++) {
            w.clock.now += 10 * MINUTES;
            await wakeSettled(b.runtime);
        }
        assert.ok(held, 'A keeps the lock while its request is live');
        assert.equal(b.calls.length, 0, 'B sends nothing beside the live request');
        assert.equal((await a.store.getOperation(op.op_id)).status, 'syncing');
        a.calls[0].resolve(ok(tagAck));
        await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
        assert.deepEqual(w.acked, [{ tab: 'A', op_id: op.op_id }]);
        assert.deepEqual(w.sent.map(s => s.tab), ['A']);
        a.runtime.stop();
        b.runtime.stop();
    } finally { globalThis.setTimeout = realSetTimeout; }
}

async function main() {
    await liveClaimIsNotTaken();
    await deadClaimIsRecovered();
    await lostClaimAcksLate();
    await lostClaimFailsLate();
    await lockedStartupRecoversAll();
    await leaseLapsesDuringSend();
    await reclaimBeforeRecovery();
    await stalledTransport();
    await oneStalledRequestAtATime();
    await oneStalledBodyAtATime();
    await lateHeadersStalledBody();
    await lateSettlementWriteFails();
    await lockHeldThroughSlowRequest();
    console.log('All ' + checks + ' sync claim lease checks passed');
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
