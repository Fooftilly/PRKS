'use strict';
/* #1658: two tabs share one cache. A write from an earlier read never
 * replaces what another tab stored from a later read. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksOfflineStore, PRKS_OFFLINE_DB_VERSION } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
require('../../frontend/js/work-open-state.js');
require('../../frontend/js/person-metadata-state.js');
require('../../frontend/js/work-source-state.js');
require('../../frontend/js/work-notes-state.js');
require('../../frontend/js/work-metadata-state.js');
const readOrder = require('./lib/read_order.js');

const LIST = 'recent:index';
const order = sequence => ({ ...readOrder.FENCE, sequence });

function twoTabs() {
    const indexedDB = createFakeIndexedDBFactory();
    const tab = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    return [tab(), tab()];
}

/* A read holds the queue position at its request and at its answer. */
const putRead = (tab, value, from, to) => tab.putList(LIST, value, '', to, { start: from });

async function lists() {
    /* Tab A's read was answered before tab B's read began. A writes last: B's read stays. */
    {
        const [a, b] = twoTabs();
        assert.equal(await putRead(b, ['later'], order(5), order(7)), true);
        assert.equal(await putRead(a, ['earlier'], order(1), order(3)), true,
            'the cache holds a list at least as late as the one offered');
        const held = await a.getList(LIST);
        assert.deepEqual(held.value, ['later']);
        assert.deepEqual([held.readStart, held.readOrder], [order(5), order(7)]);
    }
    /* A later read replaces an earlier one, from either tab. */
    {
        const [a, b] = twoTabs();
        await putRead(a, ['earlier'], order(1), order(3));
        await putRead(b, ['later'], order(5), order(7));
        assert.deepEqual((await a.getList(LIST)).value, ['later']);
    }
    /* Two reads that overlap cannot be ordered, whichever was answered
     * later: the last write stays. */
    for (const [held, offered] of [
        [[order(3), order(7)], [order(1), order(3)]],
        [[order(2), order(7)], [order(1), order(3)]],
        [[order(1), order(3)], [order(2), order(7)]],
        [[order(4), order(4)], [order(4), order(4)]],
        [[null, order(7)], [order(1), order(3)]],
        [[order(5), order(7)], [order(1), null]],
    ]) {
        const [a, b] = twoTabs();
        await putRead(b, ['held'], ...held);
        await putRead(a, ['offered'], ...offered);
        assert.deepEqual((await b.getList(LIST)).value, ['offered'], JSON.stringify([held, offered]));
    }
    /* Orders that do not compare prove nothing: the write goes through. */
    for (const incoming of [{ ...order(1), device: 'another-device' }, { ...order(1), epoch: '2' },
        { ...order(1), scope: 'prks-local-v2:other' }]) {
        const [a, b] = twoTabs();
        await putRead(b, ['held'], order(5), order(7));
        await putRead(a, ['offered'], incoming, incoming);
        assert.deepEqual((await b.getList(LIST)).value, ['offered'], JSON.stringify(incoming));
    }
    /* A list of another key is not compared. */
    {
        const [a, b] = twoTabs();
        await b.putList('tags:index', ['tags'], '', order(7), { start: order(5) });
        await putRead(a, ['recent'], order(1), order(3));
        assert.deepEqual((await b.getList(LIST)).value, ['recent']);
        assert.deepEqual((await a.getList('tags:index')).value, ['tags']);
    }
}

async function entities() {
    const [a, b] = twoTabs();
    const put = (tab, id, title, from, to) => tab.putEntity('work', id, { title }, '', to, { start: from });
    assert.equal(await put(b, 'W-1', 'later', order(5), order(7)), true);
    assert.equal(await put(a, 'W-1', 'earlier', order(1), order(3)), true);
    const held = await a.getEntity('work', 'W-1');
    assert.deepEqual(held.value, { title: 'later' });
    assert.deepEqual([held.readStart, held.readOrder], [order(5), order(7)]);
    await put(a, 'W-2', 'other Work', order(1), order(3));
    assert.deepEqual((await b.getEntity('work', 'W-2')).value, { title: 'other Work' });
    await put(a, 'W-1', 'overlapping', order(4), order(6));
    assert.deepEqual((await b.getEntity('work', 'W-1')).value, { title: 'overlapping' });
}

const recentRow = (id, at) => ({ id, title: id, status: 'Not Started', doc_type: 'pdf', last_opened_at: at });
const openAck = (id, at) => ({ code: 'ACKNOWLEDGED', work_id: id, changed: true,
    effective_opened_at: at, recent_item: recentRow(id, at) });

/* Each tab claimed one open before either ACK was reconciled. A list has one
 * read order, and the first ACK moves it to both claims. The second ACK then
 * cannot prove its row against the list: the list is dropped for the next
 * read, and it never holds a row out of order. */
async function twoClaimedOpens() {
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory();
    const tab = () => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
        return { cache, offline: createPrksOfflineRuntime({ store: cache, window: null,
            prksRequest: async () => { throw new Error('no reads in this scenario'); } }) };
    };
    const [one, two] = [tab(), tab()];
    await one.cache.putList(LIST, [recentRow('W-OLD', '2026-01-01 09:00:00.000')], '', readOrder.watermark());
    const first = readOrder.operation();
    const second = readOrder.operation();
    assert.equal(await one.offline.reconcileRecentOpen(openAck('W-A', '2026-01-01 10:00:00.000'), first), true);
    const patched = await two.cache.getList(LIST);
    assert.deepEqual(patched.value.map(row => row.id), ['W-A', 'W-OLD']);
    assert.deepEqual(patched.readOrder, readOrder.watermark(), 'the list takes the order of both claims');
    assert.equal(await two.offline.reconcileRecentOpen(openAck('W-B', '2026-01-01 11:00:00.000'), second), true);
    assert.equal(await one.cache.getList(LIST), null, 'the unproven list is dropped, never patched');
    /* The ACK of an earlier open of a Work never replaces the later open that the next read stored. */
    await two.cache.putList(LIST, [recentRow('W-A', '2026-01-01 12:00:00.000')], '', readOrder.watermark());
    assert.equal(await one.offline.reconcileRecentOpen(openAck('W-A', '2026-01-01 10:00:00.000'), first), true);
    assert.equal((await two.cache.getList(LIST)).value[0].last_opened_at, '2026-01-01 12:00:00.000');
}

/* An acknowledgement write is never filtered by read order: a skipped write
 * would let its operation retire with the cache unchanged. */
async function ackWritesAreNotFiltered() {
    /* The store: a write that is not a server read replaces a later read. */
    {
        const [a, b] = twoTabs();
        await putRead(b, ['later read'], order(5), order(7));
        assert.equal(await a.putList(LIST, ['patched'], '', order(3)), true);
        const held = await b.getList(LIST);
        assert.deepEqual(held.value, ['patched']);
        assert.equal(held.readStart, null, 'the patch does not borrow the request position of the list it replaced');
    }
    /* An ACK patch built from a list with P1 replaces a later list. A GET
     * that saw the accepted edit and P2 was answered before that later list
     * was requested, and is written after the patch: it is not refused. */
    {
        const [a, b] = twoTabs();
        const people = 'people:index';
        await b.putList(people, ['P1', 'P2', 'P3'], '', order(7), { start: order(5) });
        await a.putList(people, ['P1 edited'], '', order(1));
        await b.putList(people, ['P1 edited', 'P2'], '', order(3), { start: order(2) });
        assert.deepEqual((await a.getList(people)).value, ['P1 edited', 'P2']);
    }
    {
        const [a, b] = twoTabs();
        await b.putEntity('work-source-state', 'W', { work_id: 'W', revision: 7 }, '', order(7), { start: order(5) });
        assert.equal(await a.putEntity('work-source-state', 'W', { work_id: 'W', revision: 3 }, '', order(3)), true);
        assert.equal((await b.getEntity('work-source-state', 'W')).value.revision, 3);
    }
    /* The runtime: tab one reads the People list for an ACK. Before its patch
     * is written, tab two stores a later server read. The patch is written
     * and the operation retires with its value in the cache. */
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory();
    const store = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const [one, two] = [store(), store()];
    const people = 'people:index';
    await one.putList(people, [{ id: 'P', about: 'before' }], '', readOrder.watermark());
    const op = readOrder.operation({ payload: { field: 'about', value: 'mine' } });
    const later = readOrder.watermark();
    let between = () => two.putList(people, [{ id: 'P', about: 'before' }], '', later, { start: later });
    const getList = one.getList.bind(one);
    one.getList = async key => {
        const held = await getList(key);
        const write = between;
        between = null;
        if (key === people && write) assert.equal(await write(), true);
        return held;
    };
    const offline = createPrksOfflineRuntime({ store: one, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    const ack = { code: 'ACKNOWLEDGED', person_id: 'P', field: 'about', server_revision: 1 };
    assert.equal(await offline.reconcilePersonField(ack, op), true, 'the operation retires');
    assert.deepEqual((await two.getList(people)).value, [{ id: 'P', about: 'mine' }],
        'the cache shows the acknowledged value');
}

/* A value with a server revision is ordered by it. The read order is taken
 * when the answer arrives, so the answer with the older revision can have
 * the later order. */
async function revisions() {
    const state = revision => ({ work_id: 'W', revision });
    for (const [first, second, kept] of [
        [[1, order(7)], [2, order(3)], 2],
        [[2, order(3)], [1, order(7)], 2],
        [[2, order(7)], [1, order(3)], 2],
        [[1, order(3)], [2, order(7)], 2],
        [[1, null], [2, null], 2],
        [[2, null], [1, null], 2],
    ]) {
        const [a, b] = twoTabs();
        assert.equal(await a.putEntity('work-source-state', 'W', state(first[0]), '', first[1], { start: null }), true);
        assert.equal(await b.putEntity('work-source-state', 'W', state(second[0]), '', second[1], { start: null }), true);
        assert.equal((await a.getEntity('work-source-state', 'W')).value.revision, kept,
            JSON.stringify([first, second]));
    }
    /* One revision: the read orders decide, as for any value. */
    {
        const [a, b] = twoTabs();
        await a.putEntity('work-source-state', 'W', { ...state(2), read: 'later' }, '', order(7), { start: order(5) });
        await b.putEntity('work-source-state', 'W', { ...state(2), read: 'earlier' }, '', order(3), { start: order(1) });
        assert.equal((await a.getEntity('work-source-state', 'W')).value.read, 'later');
    }
}

function twoRuntimes(answers) {
    const indexedDB = createFakeIndexedDBFactory();
    return answers.map(answer => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
        return { cache, indexedDB,
            offline: createPrksOfflineRuntime({ store: cache, window: null, prksRequest: answer }) };
    });
}

const json = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

/* Two tabs read one Work source. The server answers revision 2 first. That
 * tab is slow to write. An operation is claimed, then the revision-1 answer
 * arrives in the other tab with the later read order and is written first. */
async function overlappingReads() {
    readOrder.install();
    const [slow, fast] = twoRuntimes([
        async () => json({ work_id: 'W', revision: 2, provider_id: 'BBB' }),
        async () => json({ work_id: 'W', revision: 1, provider_id: 'AAA' }),
    ]);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const putEntity = slow.cache.putEntity.bind(slow.cache);
    let written;
    slow.cache.putEntity = (...args) => { written = held.then(() => putEntity(...args)); return written; };
    const read = (tab) => tab.offline.readThroughEntity('work-source-state', 'W', '/api/works/W/source-state', {});
    assert.equal((await read(slow)).value.revision, 2);
    readOrder.operation();
    assert.equal((await read(fast)).value.revision, 1);
    for (let i = 0; i < 20 && !await fast.cache.getEntity('work-source-state', 'W'); i += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal((await fast.cache.getEntity('work-source-state', 'W')).value.revision, 1);
    release();
    assert.equal(await written, true);
    const kept = (await fast.cache.getEntity('work-source-state', 'W')).value;
    assert.deepEqual([kept.revision, kept.provider_id], [2, 'BBB'], 'the later revision is cached');
}

/* Two Recent reads overlap. The first is answered late, after an unrelated
 * claim, so it has the later answer position. The second holds a Work that
 * another device opened meanwhile, and is written last. */
async function overlappingRecentReads() {
    readOrder.install();
    const answers = [];
    const request = url => (url === '/api/tags'
        ? Promise.resolve(json([]))
        : new Promise(resolve => { answers.push(body => resolve(json(body))); }));
    const [first, second] = twoRuntimes([request, request]);
    const read = tab => tab.offline.readThroughList(LIST, '/api/recent', { domain: 'recent', validate: Array.isArray });
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
    const older = [recentRow('W1', '2026-01-01 09:00:00.000')];
    const newer = [recentRow('W2', '2026-01-01 10:00:00.000'), ...older];
    /* A completed read gives each tab a queue position to start its next read from. */
    for (const tab of [first, second]) {
        await tab.offline.readThroughList('tags:index', '/api/tags', { domain: 'tags', validate: Array.isArray });
    }
    readOrder.operation();
    const delayed = read(first);
    await settle();
    assert.equal(answers.length, 1, 'the first read reached the network');
    readOrder.operation();
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const putList = second.cache.putList.bind(second.cache);
    let written = null;
    let laterOrder = null;
    second.cache.putList = (...args) => {
        if (args[0] === LIST) laterOrder = args[3];
        written = paused.then(() => putList(...args));
        return written;
    };
    const later = read(second);
    await settle();
    answers[1](newer);
    assert.deepEqual((await later).value, newer);
    await settle();
    assert(written, 'the second read is waiting to be written');
    readOrder.operation();
    answers[0](older);
    assert.deepEqual((await delayed).value, older);
    await settle();
    const held = await first.cache.getList(LIST);
    assert.deepEqual(held.value, older);
    assert.ok(held.readStart && laterOrder, 'both reads carry a queue position');
    assert.ok(globalThis.prksSyncReconcile.readBefore(held.readStart, laterOrder),
        'the reads overlap: the held read started before the later answer');
    release();
    assert.equal(await written, true);
    assert.deepEqual((await first.cache.getList(LIST)).value.map(row => row.id), ['W2', 'W1'],
        'the read with the newer Work is cached');
}

/* A read that was answered before another tab sent its request is still
 * refused when it is written last. */
async function readAnsweredBeforeTheNextRequest() {
    readOrder.install();
    const older = [recentRow('W1', '2026-01-01 09:00:00.000')];
    const newer = [recentRow('W2', '2026-01-01 10:00:00.000'), ...older];
    const bodies = [newer, newer];
    const [slow, fast] = twoRuntimes([async () => json(older), async () => json(bodies.shift())]);
    const read = tab => tab.offline.readThroughList(LIST, '/api/recent', { domain: 'recent', validate: Array.isArray });
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const putList = slow.cache.putList.bind(slow.cache);
    let written = null;
    slow.cache.putList = (...args) => { written = paused.then(() => putList(...args)); return written; };
    await read(slow);
    await settle();
    assert(written, 'the first read is waiting to be written');
    readOrder.operation();
    const fastPut = fast.cache.putList.bind(fast.cache);
    const fastWrites = [];
    fast.cache.putList = (...args) => { const w = fastPut(...args); fastWrites.push(w); return w; };
    await read(fast);
    await read(fast);
    for (let i = 0; i < 50 && fastWrites.length < 2; i += 1) await settle();
    assert.equal(fastWrites.length, 2, 'both fast reads write');
    /* Both fast writes commit before the slow one is released. */
    await Promise.all(fastWrites);
    assert.deepEqual((await fast.cache.getList(LIST)).value.map(row => row.id), ['W2', 'W1']);
    release();
    assert.equal(await written, true, 'a skipped write resolves true');
    assert.deepEqual((await slow.cache.getList(LIST)).value.map(row => row.id), ['W2', 'W1'], 'the fast read stays');
}

/* The request coordinator joins a second caller to the GET that is already
 * in flight. That caller's answer is as old as the first request, so it is
 * not ordered after a read that another tab made meanwhile. */
async function joinedRequest() {
    readOrder.install();
    const { createPrksRequestCoordinator } = require('../../frontend/js/request-coordinator.js');
    const older = [recentRow('W1', '2026-01-01 09:00:00.000')];
    const newer = [recentRow('W2', '2026-01-01 10:00:00.000'), ...older];
    const response = body => new Response(JSON.stringify(body),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    const pending = [];
    const coordinator = createPrksRequestCoordinator({ origin: 'http://127.0.0.1', sleep: async () => {},
        random: () => 0.5, setTimeout: () => 0, clearTimeout: () => {}, fetchImpl: () => new Promise(resolve => { pending.push(body => resolve(response(body))); }) });
    const [a, b] = twoRuntimes([async () => response(newer), (url, init, policy) => coordinator.prksRequest(url, init, policy)]);
    const read = tab => tab.offline.readThroughList(LIST, '/api/recent', { domain: 'recent', validate: Array.isArray });
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
    await b.cache.putList('tags:index', [], '', readOrder.watermark());
    const first = read(b);
    await settle();
    assert.equal(pending.length, 1, 'the first GET is in flight');
    readOrder.operation();
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const putList = a.cache.putList.bind(a.cache);
    let written = null;
    a.cache.putList = (...args) => { written = paused.then(() => putList(...args)); return written; };
    await read(a);
    await settle();
    assert(written, 'the newer read is waiting to be written');
    readOrder.operation();
    /* Tab B reads the queue position, then asks for Recent again. */
    const tags = b.offline.readThroughList('tags:index', '/api/tags', { domain: 'tags', validate: Array.isArray });
    for (let i = 0; i < 50 && pending.length < 2; i += 1) await settle();
    assert.equal(pending.length, 2, 'the Tags GET is in flight');
    pending.splice(1).forEach(answer => answer([]));
    await tags;
    await settle();
    const second = read(b);
    await settle();
    assert.equal(coordinator.snapshot().counts.dedupeJoins, 1, 'the second caller joined the first GET');
    pending[0](older);
    await first;
    await second;
    await settle();
    assert.deepEqual((await a.cache.getList(LIST)).value, older);
    release();
    assert.equal(await written, true);
    assert.deepEqual((await b.cache.getList(LIST)).value.map(row => row.id), ['W2', 'W1'],
        'the read with the newer Work is cached');
}

/* A page of the previous bundle sends DELETE_WORK. Its ACK reconciles only
 * the cache of that bundle, and the operation retires from the queue both
 * bundles share. A current page that opens later must not serve the Work
 * or the Recent row from its own cache. */
async function aPreviousBundleAckDropsTheCurrentCache() {
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory();
    const scope = { dbName: async () => 'prks-offline-v3:test', pageEpoch: () => '1', subscribe: () => () => {} };
    const current = createPrksOfflineStore({ indexedDB, scope });
    await current.putEntity('work', 'W-1', { id: 'W-1', title: 'Paper' }, '', readOrder.watermark());
    await current.putList(LIST, [recentRow('W-1', '2026-01-01 09:00:00.000')], '', readOrder.watermark());
    const previous = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const sender = createPrksOfflineRuntime({ store: previous, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    assert.equal(await sender.reconcileDeletedWork({ work_id: 'W-1' }), true, 'the operation retires');
    const reopened = createPrksOfflineStore({ indexedDB, scope });
    assert.equal(await reopened.getEntity('work', 'W-1'), null, 'the deleted Work is not served');
    assert.equal(await reopened.getList(LIST), null, 'nor its Recent row');
}

/* A page of the previous bundle read a Work after the current page deleted
 * its old cache. The current page then acknowledges a delete: the previous
 * page receives the relay and has nothing that reconciles its cache, so the
 * sender drops that cache before the operation retires. Then the other
 * direction, after the previous page cached again. */
async function aCurrentBundleAckDropsThePreviousCache() {
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory();
    const scope = { dbName: async () => 'prks-offline-v3:test', pageEpoch: () => '1', subscribe: () => () => {} };
    const noReads = async () => { throw new Error('no reads in this scenario'); };
    const current = createPrksOfflineStore({ indexedDB, scope });
    await current.putEntity('work', 'W-1', { id: 'W-1', title: 'Paper' }, '', readOrder.watermark());
    const previous = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    await previous.putEntity('work', 'W-1', { id: 'W-1', title: 'Paper' }, '');
    await previous.putList(LIST, [recentRow('W-1', '2026-01-01 09:00:00.000')], '');
    const sender = createPrksOfflineRuntime({ store: current, window: null, prksRequest: noReads });
    assert.equal(await sender.reconcileDeletedWork({ work_id: 'W-1' }), true);
    assert.equal(await sender.settleRetiredCaches(), true, 'the operation retires');
    assert.equal(await previous.getEntity('work', 'W-1'), null, 'the previous page does not serve the deleted Work');
    assert.equal(await previous.getList(LIST), null, 'nor its Recent row');

    await current.putEntity('work', 'W-2', { id: 'W-2', title: 'Book' }, '', readOrder.watermark());
    await previous.putEntity('work', 'W-2', { id: 'W-2', title: 'Book' }, '');
    const older = createPrksOfflineRuntime({ store: previous, window: null, prksRequest: noReads });
    assert.equal(await older.reconcileDeletedWork({ work_id: 'W-2' }), true);
    assert.equal(await sender.settleRetiredCaches(), true, 'the relay reaches the current page');
    assert.equal(await current.getEntity('work', 'W-2'), null, 'the current page does not serve the deleted Work');
}

/* Two panes of one tab ask for Recent at once: the second joins the GET of
 * the first. Both store the answer with the request position of that GET,
 * so an earlier read from another tab, written last, does not replace it. */
async function joinedReadKeepsTheRequestStart() {
    readOrder.install();
    const { createPrksRequestCoordinator } = require('../../frontend/js/request-coordinator.js');
    const older = [recentRow('W1', '2026-01-01 09:00:00.000')];
    const newer = [recentRow('W2', '2026-01-01 10:00:00.000'), ...older];
    const response = body => new Response(JSON.stringify(body),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    const pending = [];
    const coordinator = createPrksRequestCoordinator({ origin: 'http://127.0.0.1', sleep: async () => {},
        random: () => 0.5, setTimeout: () => 0, clearTimeout: () => {},
        fetchImpl: url => (String(url).includes('/api/tags')
            ? Promise.resolve(response([]))
            : new Promise(resolve => { pending.push(body => resolve(response(body))); })) });
    const [early, late] = twoRuntimes([async () => response(older),
        (url, init, policy) => coordinator.prksRequest(url, init, policy)]);
    const read = tab => tab.offline.readThroughList(LIST, '/api/recent', { domain: 'recent', validate: Array.isArray });
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const putList = early.cache.putList.bind(early.cache);
    let written = null;
    early.cache.putList = (...args) => { written = paused.then(() => putList(...args)); return written; };
    await read(early);
    await settle();
    assert(written, 'the earlier read is waiting to be written');
    readOrder.operation();
    /* The later tab reads the queue position, then two panes ask for Recent. */
    await late.offline.readThroughList('tags:index', '/api/tags', { domain: 'tags', validate: Array.isArray });
    const first = read(late);
    const second = read(late);
    await settle();
    assert.equal(pending.length, 1, 'one GET serves both panes');
    assert.equal(coordinator.snapshot().counts.dedupeJoins, 1);
    pending[0](newer);
    await first;
    await second;
    await settle();
    const held = await late.cache.getList(LIST);
    assert.deepEqual(held.value, newer);
    assert.deepEqual(held.readStart, readOrder.watermark(), 'the joined pane stores the request position of the GET');
    release();
    assert.equal(await written, true);
    assert.deepEqual((await early.cache.getList(LIST)).value.map(row => row.id), ['W2', 'W1'],
        'the earlier read does not replace it');
}

const SCENARIOS = [
    lists,
    entities,
    twoClaimedOpens,
    ackWritesAreNotFiltered,
    revisions,
    overlappingReads,
    overlappingRecentReads,
    readAnsweredBeforeTheNextRequest,
    joinedRequest,
    joinedReadKeepsTheRequestStart,
    aPreviousBundleAckDropsTheCurrentCache,
    aCurrentBundleAckDropsThePreviousCache,
];

async function main() {
    let current = '';
    /* Node exits with 0 when a scenario waits on something that never settles. */
    const watchdog = setTimeout(() => {
        console.error('Stalled in ' + current);
        process.exit(1);
    }, 60000);
    for (const scenario of SCENARIOS) {
        current = scenario.name;
        await scenario();
    }
    clearTimeout(watchdog);
    console.log('All ' + checks + ' two-tab cache ACK ordering checks passed');
}

main().then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
