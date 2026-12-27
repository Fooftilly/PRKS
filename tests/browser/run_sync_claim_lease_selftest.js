'use strict';
/* #1072: two sync runtimes over one IndexedDB queue with no Web Locks -- two
 * tabs on a LAN origin. A new tab never takes a claim whose sender is alive;
 * a dead sender's claim is recovered under its original op_id once its lease
 * lapses; a late answer from a sender that lost its claim changes nothing. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/work-tag-state.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/name-order.js');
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
    function tab(name, lock, relay) {
        const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid, now });
        const calls = [];
        const handler = base => Object.assign({}, base,
            { reconcile: async () => { reconciled.push(name); return true; } });
        const runtime = globalThis.createPrksSyncRuntime({ store, online: () => true, now, lock, relay,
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

/* One lock over both tabs, as `navigator.locks` with `ifAvailable`. */
function sharedLock() {
    let held = false;
    return {
        async run(fn) {
            if (held) return;
            held = true;
            try { await fn(); } finally { held = false; }
        },
        /** The browser frees the lock of a tab that is gone. */
        free() { held = false; },
    };
}

/* A tab that is already open sends what a closed tab left `syncing`, and
 * leaves the claim alone while that tab still holds the lock. */
async function lockedTabResumesAClosedTabsClaim() {
    const w = world();
    const lock = sharedLock();
    const a = w.tab('A', lock.run);
    await a.runtime.wake();
    const b = w.tab('B', lock.run);
    const op = await b.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void b.runtime.wake();
    await waitFor(() => b.calls.length === 1, 'B sends');
    await a.runtime.wake();
    assert.equal((await a.store.getOperation(op.op_id)).status, 'syncing', 'a live send keeps its claim');
    assert.equal(a.calls.length, 0);

    b.runtime.stop();
    lock.free();
    w.clock.now += MINUTES;
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A resumes the orphaned claim');
    assert.deepEqual(w.sent, [{ tab: 'B', op_id: op.op_id }, { tab: 'A', op_id: op.op_id }]);
    a.calls[0].resolve(ok(tagAck));
    await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
    assert.equal(w.sent.length, 2, 'the operation is sent once by the open tab');
    a.runtime.stop();
}

/* A stamp from before the clock was set back does not hold the queue, and the
 * attempt made after it counts its backoff on the corrected clock. */
async function aClockSetBackDelaysNoRetry() {
    const DAYS = 24 * 60 * MINUTES;
    for (const [name, lock] of [['Web Locks', fn => fn()], ['no Web Locks', undefined]]) {
        for (const ahead of [MINUTES * 30, 40 * DAYS]) {
            const w = world();
            const corrected = w.clock.now;
            const a = w.tab('A', lock);
            const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
            w.clock.now = corrected + ahead;
            const delays = [];
            const schedule = globalThis.setTimeout;
            globalThis.setTimeout = (fn, ms, ...args) => { delays.push(ms); return schedule(fn, ms, ...args); };
            try {
                void a.runtime.wake();
                await waitFor(() => a.calls.length === 1, 'A sends');
                w.clock.now = corrected;
                a.calls[0].reject(new Error('network'));
                await settle();
                void a.runtime.wake();
                await waitFor(() => a.calls.length === 2, name + ': the retry is due');
                a.calls[1].reject(new Error('network'));
                await settle();
                assert.equal((await a.store.getOperation(op.op_id)).last_attempt_at, new Date(corrected).toISOString());
                const before = a.calls.length;
                await a.runtime.wake();
                assert.equal(a.calls.length, before, name + ': the corrected stamp backs off again');
                assert.ok(delays.every(ms => !(ms > 2 ** 31 - 1)), name + ': every delay fits a browser timer');
            } finally {
                globalThis.setTimeout = schedule;
                a.runtime.stop();
            }
        }
    }
}

/* A lease stamped before the clock was set back is watched with a timer the
 * browser can keep. */
async function aFarLeaseIsWatchedWithAValidTimer() {
    const w = world();
    const a = w.tab('A');
    await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');
    a.runtime.stop();
    w.clock.now -= 40 * 24 * 60 * MINUTES;
    const b = w.tab('B');
    const delays = [];
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => { delays.push(ms); return schedule(fn, ms, ...args); };
    try { await b.runtime.wake(); } finally { globalThis.setTimeout = schedule; }
    b.runtime.stop();
    assert.ok(delays.length > 0);
    assert.ok(delays.every(ms => !(ms > 2 ** 31 - 1)), 'every delay fits a browser timer');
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

/* A claim taken by another tab after the recovery scan is still watched:
 * if that tab dies, its lease lapses and this tab sends the operation. */
async function claimAfterScanIsWatched() {
    const w = world();
    const a = w.tab('A');
    const b = w.tab('B');
    const op = await b.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    const list = b.store.listOperations;
    let claimed = false;
    b.store.listOperations = async (...args) => {
        const rows = await list(...args);
        if (!claimed && /repairTerminalConflictDependents/.test(new Error().stack)) {
            claimed = true;
            await a.store.claimOperation(op.op_id, { owner: 'r-dead', until: w.clock.now + 30 });
        }
        return rows;
    };
    await wakeSettled(b.runtime);
    assert.ok(claimed, 'the claim lands between the recovery scan and the send loop');
    assert.equal(b.calls.length, 0, 'the live claim is left alone');
    w.clock.now += MINUTES;
    for (let i = 0; i < 150 && b.calls.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(b.calls.length, 1, 'the lapsed claim is recovered without another event');
    assert.equal(w.sent[0].op_id, op.op_id);
    b.runtime.stop();
}

/* A tab waits for its request and its response body, however slow: it sends
 * nothing more meanwhile, and a slow success settles the operation. */
async function slowExchangeSettles() {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 30 : ms, ...rest);
    try {
        const w = world();
        const a = w.tab('A');
        const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
        void a.runtime.wake();
        await waitFor(() => a.calls.length === 1, 'A sends');
        await new Promise(resolve => realSetTimeout(resolve, 100));
        w.clock.now += 25 * 1000;
        let finishBody;
        a.calls[0].resolve({ ok: true, status: 200, json: () => new Promise(resolve => { finishBody = resolve; }) });
        for (let i = 0; i < 3; i++) {
            w.clock.now += 25 * 1000;
            await wakeSettled(a.runtime);
        }
        assert.equal(a.calls.length, 1, 'no second POST while the body is outstanding');
        assert.equal((await a.store.getOperation(op.op_id)).status, 'syncing', 'the claim is kept');
        finishBody(tagAck);
        await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'the slow ACK settles the operation');
        assert.deepEqual(w.acked, [{ tab: 'A', op_id: op.op_id }]);
        assert.equal(a.calls.length, 1);
        a.runtime.stop();
    } finally { globalThis.setTimeout = realSetTimeout; }
}

/* The Web Lock is held while a request is live, however slow: releasing it
 * would let another tab send the same operation beside it. */
async function lockHeldThroughSlowRequest() {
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
    for (let i = 0; i < 3; i++) {
        w.clock.now += 10 * MINUTES;
        await wakeSettled(b.runtime);
    }
    assert.ok(held, 'A keeps the lock while its request is live');
    assert.equal(b.calls.length, 0, 'B sends nothing beside the live request');
    a.calls[0].resolve(ok(tagAck));
    await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'A retires its ACK');
    assert.deepEqual(w.acked, [{ tab: 'A', op_id: op.op_id }]);
    assert.deepEqual(w.sent.map(s => s.tab), ['A']);
    a.runtime.stop();
    b.runtime.stop();
}

/* B holds the lock and sends A's row: A hears the server's ACK through the
 * relay as `relayed`, never as its own `acknowledged`. */
async function anotherTabsAckIsRelayed() {
    const w = world();
    let held = false;
    const lock = async fn => {
        if (held) return undefined;
        held = true;
        try { return await fn(); } finally { held = false; }
    };
    const listeners = [];
    const bus = () => {
        let own = null;
        return {
            post: event => listeners.forEach(fn => { if (fn !== own) fn(structuredClone(event)); }),
            subscribe: fn => { own = fn; listeners.push(fn); },
        };
    };
    const a = w.tab('A', lock, bus());
    const b = w.tab('B', lock, bus());
    const relayed = [];
    a.runtime.subscribe(event => { if (event.relayed) relayed.push(event.relayed); });
    held = true;
    const op = await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    await wakeSettled(a.runtime);
    held = false;
    void b.runtime.wake();
    await waitFor(() => b.calls.length === 1, 'B sends the row A made');
    b.calls[0].resolve(ok(tagAck));
    await waitFor(async () => (await b.store.getOperation(op.op_id)) === null, 'B retires the ACK');
    await waitFor(() => relayed.length === 1, 'A hears the ACK');
    assert.equal(relayed[0].op.op_id, op.op_id);
    assert.deepEqual(relayed[0].acknowledged, tagAck, "with the server's answer");
    assert.deepEqual(w.acked, [{ tab: 'B', op_id: op.op_id }], 'only the sender hears it as its own');
    assert.deepEqual(w.sent.map(s => s.tab), ['B']);
    assert.deepEqual(w.reconciled, ['B'], 'the relay reconciles nothing a second time');
    a.runtime.stop();
    b.runtime.stop();
}

/* Two tabs that share one lock and one relay. */
function relayedTabs(w) {
    const gate = { held: false };
    const lock = async fn => {
        if (gate.held) return undefined;
        gate.held = true;
        try { return await fn(); } finally { gate.held = false; }
    };
    const listeners = [];
    const bus = () => {
        let own = null;
        return {
            post: event => listeners.forEach(fn => { if (fn !== own) fn(structuredClone(event)); }),
            subscribe: fn => { own = fn; listeners.push(fn); },
        };
    };
    return { gate, a: w.tab('A', lock, bus()), b: w.tab('B', lock, bus()) };
}

async function heardAsRefusal(a, opId, heard) {
    await waitFor(() => heard.length > 0, 'A hears that the queue changed');
    assert.deepEqual(heard.filter(event => event.relayed || event.acknowledged), [],
        'a refusal is no acknowledgement');
    assert.equal((await a.store.getOperation(opId)).status, 'conflict', 'and reads the refusal');
}

/* B holds the lock and the server refuses A's Person: A hears that the queue
 * changed, so its page can show the refusal. */
async function anotherTabsRefusalIsRelayed() {
    const w = world();
    const { gate, a, b } = relayedTabs(w);
    gate.held = true;
    const op = await a.store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await wakeSettled(a.runtime);
    gate.held = false;
    const heard = [];
    a.runtime.subscribe(event => heard.push(event));
    void b.runtime.wake();
    await waitFor(() => b.calls.length === 1, 'B sends the row A made');
    b.calls[0].resolve({ ok: false, status: 400, json: async () => ({ code: 'INVALID_ENVELOPE' }) });
    await waitFor(async () => (await b.store.getOperation(op.op_id)).status === 'conflict', 'B records the refusal');
    await heardAsRefusal(a, op.op_id, heard);
    a.runtime.stop();
    b.runtime.stop();
}

/* A refused undo leaves the queue without a conflict, and both tabs hear it. */
async function aRefusedUndoIsDropped() {
    const w = world();
    const { a, b } = relayedTabs(w);
    const op = await a.store.asUndo(() => a.store.coalesceWorkTag('W-R', tag.id, true, false, 1, tag), { holds: () => true });
    const heard = [[], []];
    a.runtime.subscribe(event => heard[0].push(event));
    b.runtime.subscribe(event => heard[1].push(event));
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends the undo');
    a.calls[0].resolve({ ok: false, status: 409, json: async () => ({ code: 'REVISION_CONFLICT',
        work_id: 'W-R', tag_id: tag.id, requested_state: true, current_state: false, current_revision: 3 }) });
    await waitFor(async () => (await a.store.getOperation(op.op_id)) === null, 'the undo leaves the queue');
    for (const events of heard) {
        await waitFor(async () => events.some(e => e && e.undoRefused && e.undoRefused.op_id === op.op_id), 'the tab hears it');
        assert.equal(events.some(e => e && e.refused), false);
    }
    a.runtime.stop();
    b.runtime.stop();
}

/* An undo that measured another queue than the one it writes to changes nothing. */
async function anUndoLeavesANewerChange() {
    const w = world();
    const { a, b } = relayedTabs(w);
    const newer = await b.store.coalesceWorkTag('W-R', tag.id, true, false, 1, tag);
    await assert.rejects(a.store.asUndo(() => a.store.coalesceWorkTag('W-R', tag.id, false, false, 1, tag),
        { holds: rows => rows.length === 0 }), error => error.prksLocalStoreCode === 'superseded');
    assert.equal((await a.store.getOperation(newer.op_id)).status, 'pending');
    a.runtime.stop();
    b.runtime.stop();
}

/* A refusal was stored but its dependents were not marked. B's wake repairs
 * them, and A hears that too. */
async function anotherTabsRepairIsRelayed() {
    const w = world();
    const { gate, a, b } = relayedTabs(w);
    gate.held = true;
    const person = await a.store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const role = await a.store.saveWorkPersonRole('W-R',
        { person_id: person.entity_id, role_type: 'Author', state: '' }, { state: null, revision: 0 }, null);
    await a.store.updateOperationSyncState(person.op_id,
        { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
    await wakeSettled(a.runtime);
    gate.held = false;
    const heard = [];
    a.runtime.subscribe(event => heard.push(event));
    await wakeSettled(b.runtime);
    await heardAsRefusal(a, role.op_id, heard);
    assert.deepEqual(w.sent, [], 'nothing is sent');
    a.runtime.stop();
    b.runtime.stop();
}

/* A's delete folds its refused Folder and refuses the child that waits on it.
 * Then A discards that refusal. No send happens, and B hears both. */
async function aLocalRefusalIsRelayed() {
    const w = world();
    const { gate, a, b } = relayedTabs(w);
    gate.held = true;
    const parent = await a.store.createFolder({ title: 'Parent' });
    const child = await a.store.createFolder({ title: 'Child', parent_id: parent.entity_id });
    await a.store.updateOperationSyncState(parent.op_id,
        { status: 'conflict', server_result: { code: 'INVALID_ENVELOPE' } });
    const heard = [];
    b.runtime.subscribe(event => heard.push(event));
    assert.equal(await a.store.deleteFolder(parent.entity_id), null, 'the refused Folder folds away');
    await waitFor(() => heard.length === 1, 'B hears the fold');
    assert.equal((await b.store.getOperation(child.op_id)).server_result.code, 'DEPENDENCY_FAILED',
        'and reads the refused child');
    await a.store.resolveConflict(child.op_id, false);
    await waitFor(() => heard.length === 2, 'B hears the discard');
    assert.equal(await b.store.getOperation(child.op_id), null, 'and reads that it is gone');
    assert.deepEqual(heard.filter(event => event.relayed || event.acknowledged), [], 'neither is an acknowledgement');
    assert.deepEqual(w.sent, [], 'nothing is sent');
    a.runtime.stop();
    b.runtime.stop();
}

/* The browser relay carries an ACK only between tabs of one signed-in scope,
 * and only for an operation made under the receiving page's Library epoch. */
async function relayStaysInItsScope() {
    const scope = (db, epoch) => ({ dbName: async () => db, pageEpoch: () => epoch });
    const sender = globalThis.createPrksSyncAckRelay(scope('prks-local-v2:one', '2'));
    const same = globalThis.createPrksSyncAckRelay(scope('prks-local-v2:one', '2'));
    const other = globalThis.createPrksSyncAckRelay(scope('prks-local-v2:two', '2'));
    const restored = globalThis.createPrksSyncAckRelay(scope('prks-local-v2:one', '3'));
    const heard = [];
    const id = event => (event.op ? event.op.op_id : 'queue');
    same.subscribe(event => heard.push(['same', id(event)]));
    other.subscribe(event => heard.push(['other', id(event)]));
    restored.subscribe(event => heard.push(['restored', id(event)]));
    const ack = (opId, epoch) => ({ acknowledged: tagAck, operation: 'ADD_WORK_TAG',
        op: { op_id: opId, library_epoch: epoch } });
    sender.post(ack('op-1', '2'));
    await waitFor(() => heard.length === 1, 'the same scope hears it');
    await settle();
    assert.deepEqual(heard, [['same', 'op-1']], 'another scope and another epoch hear nothing');
    sender.post(ack('op-old', '1'));
    await settle();
    assert.deepEqual(heard, [['same', 'op-1']], 'an operation of an older epoch is not relayed in');
    sender.post({ conflicted: true });
    await waitFor(() => heard.length === 2, 'the same scope hears a queue change');
    await settle();
    assert.deepEqual(heard, [['same', 'op-1'], ['same', 'queue']],
        'a queue change carries the epoch of the page that made it');
    const retired = globalThis.createPrksSyncAckRelay({ dbName: async () => null, pageEpoch: () => null });
    retired.post(ack('op-2', '2'));
    await settle();
    assert.deepEqual(heard, [['same', 'op-1'], ['same', 'queue']], 'a retired scope relays nothing');
}

async function aStoppedRuntimeStartsNoTimer() {
    const w = world();
    const a = w.tab('A');
    await a.store.coalesceWorkTag('W-R', tag.id, true, false, 0, tag);
    void a.runtime.wake();
    await waitFor(() => a.calls.length === 1, 'A sends');
    a.runtime.stop();
    a.calls[0].reject(new TypeError('offline'));
    await settle();
    w.clock.now += 10 * MINUTES;
    await new Promise(resolve => setTimeout(resolve, 10 * MINUTES));
    assert.equal(a.calls.length, 1, 'a request that fails after the stop is not retried');
}

async function main() {
    await aStoppedRuntimeStartsNoTimer();
    await liveClaimIsNotTaken();
    await deadClaimIsRecovered();
    await lostClaimAcksLate();
    await lostClaimFailsLate();
    await lockedStartupRecoversAll();
    await lockedTabResumesAClosedTabsClaim();
    await aClockSetBackDelaysNoRetry();
    await aFarLeaseIsWatchedWithAValidTimer();
    await leaseLapsesDuringSend();
    await reclaimBeforeRecovery();
    await claimAfterScanIsWatched();
    await slowExchangeSettles();
    await lockHeldThroughSlowRequest();
    await anotherTabsAckIsRelayed();
    await anotherTabsRefusalIsRelayed();
    await aRefusedUndoIsDropped();
    await anUndoLeavesANewerChange();
    await anotherTabsRepairIsRelayed();
    await aLocalRefusalIsRelayed();
    await relayStaysInItsScope();
    console.log('All ' + checks + ' sync claim lease checks passed');
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
