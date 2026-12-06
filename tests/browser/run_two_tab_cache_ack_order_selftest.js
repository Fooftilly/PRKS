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
const putRead = (tab, value, from, to) => tab.putList(LIST, value, '', to, null, from);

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
        await b.putList('tags:index', ['tags'], '', order(7), null, order(5));
        await putRead(a, ['recent'], order(1), order(3));
        assert.deepEqual((await b.getList(LIST)).value, ['recent']);
        assert.deepEqual((await a.getList('tags:index')).value, ['tags']);
    }
}

async function entities() {
    const [a, b] = twoTabs();
    const put = (tab, id, title, from, to) => tab.putEntity('work', id, { title }, '', to, null, from);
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

/* A write derived from a cached envelope names that envelope. It is written
 * only while the cache still holds it, whatever the read orders say. */
async function derivedWrites() {
    {
        const [a, b] = twoTabs();
        await a.putList(LIST, ['read'], '', order(3));
        const basis = await a.getList(LIST);
        assert.equal(await a.putList(LIST, ['patched'], '', order(3), basis), true);
        assert.deepEqual((await b.getList(LIST)).value, ['patched']);
        assert.equal(await a.putList(LIST, ['patched again'], '', order(3), basis), false,
            'the envelope it was derived from is no longer held');
        assert.deepEqual((await b.getList(LIST)).value, ['patched']);
    }
    for (const between of [order(4), order(3), null]) {
        const [a, b] = twoTabs();
        await a.putList(LIST, ['read'], '', order(3));
        const basis = await a.getList(LIST);
        await b.putList(LIST, ['another read'], '', between);
        assert.equal(await a.putList(LIST, ['patched'], '', order(3), basis), false, JSON.stringify(between));
        assert.deepEqual((await a.getList(LIST)).value, ['another read']);
    }
    /* An earlier read that was not written leaves the envelope in place. */
    {
        const [a, b] = twoTabs();
        await a.putList(LIST, ['read'], '', order(4), null, order(3));
        const basis = await a.getList(LIST);
        await b.putList(LIST, ['earlier read'], '', order(2), null, order(1));
        assert.equal(await a.putList(LIST, ['patched'], '', order(4), basis), true);
        const held = await b.getList(LIST);
        assert.deepEqual(held.value, ['patched']);
        assert.deepEqual(held.readStart, order(3), 'the patch keeps the request position of its read');
    }
    {
        const [a, b] = twoTabs();
        await a.putList(LIST, ['read'], '', order(3));
        const basis = await a.getList(LIST);
        await b.deleteList(LIST);
        assert.equal(await a.putList(LIST, ['patched'], '', order(3), basis), false);
        assert.equal(await b.getList(LIST), null, 'a dropped list is not written again');
    }
    {
        const [a, b] = twoTabs();
        await a.putEntity('person', 'P', { about: 'read' }, '', order(3));
        const basis = await a.getEntity('person', 'P');
        await b.putEntity('person', 'P', { about: 'another read' }, '', order(4));
        assert.equal(await a.putEntity('person', 'P', { about: 'patched' }, '', order(3), basis), false);
        const held = await a.getEntity('person', 'P');
        assert.deepEqual(held.value, { about: 'another read' });
        assert.equal(await a.putEntity('person', 'P', { about: 'patched' }, '', order(4), held), true);
        assert.deepEqual((await b.getEntity('person', 'P')).value, { about: 'patched' });
    }
    {
        const [a, b] = twoTabs();
        await a.putEntity('person', 'P', { about: 'read' }, '', order(3));
        await b.updateEntity('person', 'P', held => ({ ...held, groups: [] }), order(3));
        const basis = await a.getEntity('person', 'P');
        await b.updateEntity('person', 'P', held => ({ ...held, groups: ['G'] }), order(3));
        assert.equal(await a.putEntity('person', 'P', { about: 'patched' }, '', order(3), basis), false,
            'a merge by another tab is a write of its own');
    }
}

/* An envelope that an older page stored has no write id, so a tab cannot
 * tell it from another one like it. A derived write drops it instead. */
async function envelopeOfAnOlderPage() {
    const indexedDB = createFakeIndexedDBFactory();
    const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    await cache.putList(LIST, ['seed'], '', order(3));
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('prks-offline-v2:test');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const held = await cache.getList(LIST);
    const { writeId, ...older } = held;
    assert.equal(typeof writeId, 'string');
    await new Promise((resolve, reject) => {
        const tx = db.transaction('lists', 'readwrite');
        tx.objectStore('lists').put({ ...older, value: ['older page'] });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
    });
    db.close();
    const basis = await cache.getList(LIST);
    assert.deepEqual(basis.value, ['older page']);
    assert.equal(basis.writeId, undefined);
    assert.equal(await cache.putList(LIST, ['patched'], '', order(3), basis), false);
    assert.equal(await cache.getList(LIST), null, 'the envelope is dropped for the next read');
}

/* A tab of the older release replaces an envelope that this page read. The
 * replacement has no write id, the basis has one: they differ, and the
 * replacement stays. */
async function olderPageReplacesABasis() {
    const indexedDB = createFakeIndexedDBFactory();
    const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const olderPage = async (store, envelope) => {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('prks-offline-v2:test');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
            const tx = db.transaction(store, 'readwrite');
            tx.objectStore(store).put(envelope);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    };
    const untagged = ({ writeId, ...rest }, value) => ({ ...rest, value });
    await cache.putList(LIST, ['read'], '', order(3));
    const listBasis = await cache.getList(LIST);
    await olderPage('lists', untagged(listBasis, ['older page read']));
    assert.equal(await cache.putList(LIST, ['patched'], '', order(3), listBasis), false);
    assert.deepEqual((await cache.getList(LIST)).value, ['older page read'], 'the replacement stays');
    await cache.putEntity('playlist', 'PL', { title: 'read' }, '', order(3));
    const entityBasis = await cache.getEntity('playlist', 'PL');
    await olderPage('entities', untagged(entityBasis, { title: 'older page read' }));
    assert.equal(await cache.deleteEntityIfHeld('playlist', 'PL', entityBasis), 'kept');
    assert.deepEqual((await cache.getEntity('playlist', 'PL')).value, { title: 'older page read' });
    assert.equal(await cache.putEntity('playlist', 'PL', { title: 'patched' }, '', order(3), entityBasis), false);
    assert.deepEqual((await cache.getEntity('playlist', 'PL')).value, { title: 'older page read' });
    /* Both untagged: the two cannot be told apart, and the held one goes. */
    const older = await cache.getEntity('playlist', 'PL');
    assert.equal(await cache.deleteEntityIfHeld('playlist', 'PL', older), 'deleted');
    assert.equal(await cache.getEntity('playlist', 'PL'), null);
}

/* Tab one reads the People list for an ACK. Before its patch is written, tab
 * two stores a read that the server answered before the operation. The patch
 * of the first list is not written over that read, and the ACK is not
 * reconciled until the list that is held shows the value. */
async function delayedReadDuringAckPatch() {
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory();
    const store = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const [one, two] = [store(), store()];
    const people = 'people:index';
    await one.putList(people, [{ id: 'P', about: 'before' }], '', readOrder.watermark());
    readOrder.operation();
    const delayed = readOrder.watermark();
    const op = readOrder.operation({ payload: { field: 'about', value: 'mine' } });
    let between = () => two.putList(people, [{ id: 'P', about: 'before' }, { id: 'Q', about: 'other' }], '', delayed);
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
    assert.equal(await offline.reconcilePersonField(ack, op), false, 'the operation stays queued');
    const kept = await two.getList(people);
    assert.deepEqual(kept.value.map(row => row.id), ['P', 'Q'], 'the later read is not replaced');
    assert.equal(await offline.reconcilePersonField(ack, op), true);
    const held = await two.getList(people);
    assert.deepEqual(held.value, [{ id: 'P', about: 'mine' }, { id: 'Q', about: 'other' }]);
    assert.deepEqual(held.readOrder, delayed);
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
        assert.equal(await a.putEntity('work-source-state', 'W', state(first[0]), '', first[1]), true);
        assert.equal(await b.putEntity('work-source-state', 'W', state(second[0]), '', second[1]), true);
        assert.equal((await a.getEntity('work-source-state', 'W')).value.revision, kept,
            JSON.stringify([first, second]));
    }
    /* One revision: the read orders decide, as for any value. */
    {
        const [a, b] = twoTabs();
        await a.putEntity('work-source-state', 'W', { ...state(2), read: 'later' }, '', order(7), null, order(5));
        await b.putEntity('work-source-state', 'W', { ...state(2), read: 'earlier' }, '', order(3), null, order(1));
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

/** Every request on one object store of the shared cache fails until the returned function runs. */
async function failRequests(tab, storeName) {
    await tab.cache.isAvailable();
    const db = tab.indexedDB.__databases.get('prks-offline-v2:test');
    db._stores.get(storeName).forceError = true;
    return () => { db._stores.get(storeName).forceError = false; };
}

/** Another tab writes `kind` right after tab one's first write of `after`. */
function writeAfterTheFirst(tab, other, after, kind, id, value) {
    const putEntity = tab.cache.putEntity.bind(tab.cache);
    let pending = value;
    tab.cache.putEntity = async (...args) => {
        const written = await putEntity(...args);
        if (args[0] === after && pending) {
            const next = pending;
            pending = null;
            assert.equal(await other.cache.putEntity(kind, id, next, '', readOrder.watermark()), true);
        }
        return written;
    };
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
    const fastWrite = await fast.cache.getList(LIST);
    assert.deepEqual(fastWrite.value.map(row => row.id), ['W2', 'W1']);
    release();
    assert.equal(await written, true, 'a skipped write resolves true');
    const kept = await slow.cache.getList(LIST);
    assert.equal(kept.writeId, fastWrite.writeId, 'the fast read stays');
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

/* Playlist field ACKs. A detail an attempt cannot prove stays hidden in its
 * tab, also after the operation retires, until a server read caches the
 * playlist again. The shared cache keeps what another tab wrote. */
const playlistDetail = (title, extra) => ({ id: 'PL', title, description: '', items: [], ...(extra || {}) });
const PLAYLIST_STATE = { playlist_id: 'PL', order_revision: 0,
    fields: { title: { revision: 0 }, description: { revision: 0 }, original_url: { revision: 0 } } };

/** Two tabs. Tab one reads the playlist from `server.body`, or fails as offline when it is null. */
function playlistTabs() {
    require('../../frontend/js/playlist-state.js');
    readOrder.install();
    const server = { body: null };
    const answer = async () => {
        if (!server.body) throw new TypeError('Failed to fetch');
        return json(server.body);
    };
    const [one, two] = twoRuntimes([answer, null]);
    /** Tab one again after a reload: a new runtime on the same cache. */
    const reload = () => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: one.indexedDB });
        return { cache, indexedDB: one.indexedDB,
            offline: createPrksOfflineRuntime({ store: cache, window: null, prksRequest: answer }) };
    };
    return { one, two, server, reload };
}

/** No tab serves the detail: tab one, tab two, and tab one after a reload. */
async function hiddenEverywhere(tabs, why) {
    await hiddenOffline(tabs, why);
    assert.equal(await tabs.two.offline.peekEntity('playlist', 'PL'), null, why + ' (tab two)');
    await hiddenOffline({ ...tabs, one: tabs.reload() }, why + ' (after a reload)');
}

/** Tab one reads the playlist from the server, then opens it offline. */
async function refreshThenOpenOffline(tabs, body) {
    tabs.server.body = body;
    const read = await tabs.one.offline.readThroughEntity('playlist', 'PL', '/api/playlists/PL', {});
    assert.equal(read.source, 'server');
    /* The read publishes to the cache after it answers. */
    for (let i = 0; i < 50 && !await tabs.one.offline.peekEntity('playlist', 'PL'); i += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    tabs.server.body = null;
    const offline = await tabs.one.offline.readThroughEntity('playlist', 'PL', '/api/playlists/PL', {});
    assert.equal(offline.source, 'cache', 'the playlist opens offline after a server read');
    assert.deepEqual(offline.value, body);
    assert.deepEqual(await tabs.one.offline.peekEntity('playlist', 'PL'), body);
}

/** Tab one's offline open shows nothing: no stale title, no stale member list. */
async function hiddenOffline(tabs, why) {
    assert.equal(await tabs.one.offline.peekEntity('playlist', 'PL'), null, why);
    const offline = await tabs.one.offline.readThroughEntity('playlist', 'PL', '/api/playlists/PL', {});
    assert.equal(offline.source, 'unavailable', why);
}

/** Another tab writes `next` right after tab one's handler reads the detail, once. */
function writeAfterTheHandlersRead(tabs, next) {
    const readEntity = tabs.one.cache.readEntity.bind(tabs.one.cache);
    let pending = next;
    tabs.one.cache.readEntity = async (kind, id, options) => {
        const held = await readEntity(kind, id, options);
        if (kind === 'playlist' && pending) {
            const value = pending;
            pending = null;
            assert.equal(await tabs.two.cache.putEntity('playlist', id, value, '', readOrder.watermark()), true);
        }
        return held;
    };
}

/** The scan for member Works fails `times` times. */
function memberScanFails(tabs, times) {
    const getEntitiesByKind = tabs.one.cache.getEntitiesByKind.bind(tabs.one.cache);
    let left = times;
    tabs.one.cache.getEntitiesByKind = async kind => {
        if (kind === 'work' && left > 0) {
            left -= 1;
            return null;
        }
        return getEntitiesByKind(kind);
    };
}

const fieldOp = (opId, field, value) => readOrder.operation({ op_id: opId, operation: 'SET_PLAYLIST_FIELD',
    entity_id: 'PL', payload: { field, value } });
const fieldAck = (field, revision, changed) => ({ playlist_id: 'PL', field, server_revision: revision,
    changed: changed !== false });

/* Another tab stores a detail that already shows the acknowledged value,
 * between the handler's read and its write. That row stays in the shared
 * cache. Tab one did not prove it, so it hides it until a server read. */
async function playlistDetailDuringAckPatch() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('T', { description: 'before' }), '',
        readOrder.watermark());
    const op = fieldOp('op-describe', 'description', 'mine');
    writeAfterTheHandlersRead(tabs, playlistDetail('T', { description: 'mine' }));
    const ack = fieldAck('description', 1);
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), true, 'the mark retires the operation');
    await hiddenEverywhere(tabs, 'tab one did not prove the replacement');
    assert.equal(await tabs.two.offline.reconcilePlaylistField(ack, op), true, 'a replay finds it marked');
    await hiddenEverywhere(tabs, 'the replay does not make it visible');
    await refreshThenOpenOffline(tabs, playlistDetail('T', { description: 'mine' }));
    assert.deepEqual(await tabs.two.offline.peekEntity('playlist', 'PL'), playlistDetail('T', { description: 'mine' }),
        'the server read shows it in every tab');
}

/* Tab one holds a two-member detail. A delayed GET of another tab stores
 * an older one-member detail between the rename's read and its write. The
 * mark hides it in every tab, also after a reload. A GET requested before
 * the mark cannot show it again; one requested after it can. */
async function reloadKeepsTheDetailHidden() {
    const tabs = playlistTabs();
    const twoMembers = playlistDetail('Old', { items: [{ work_id: 'W1', position: 0 }, { work_id: 'W2', position: 1 }] });
    const oneMember = playlistDetail('Old', { items: [{ work_id: 'W1', position: 0 }] });
    await tabs.one.cache.putEntity('playlist', 'PL', twoMembers, '', readOrder.watermark());
    const op = fieldOp('op-rename', 'title', 'New');
    writeAfterTheHandlersRead(tabs, oneMember);
    const ack = fieldAck('title', 1);
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), true);
    assert.equal(await tabs.two.offline.reconcilePlaylistField(ack, op), true, 'tab two finds it marked');
    await hiddenEverywhere(tabs, 'the one-member detail is not proven');
    const marked = await tabs.one.cache.readEntity('playlist', 'PL', { unproven: true });
    assert.equal(await tabs.two.cache.putEntity('playlist', 'PL', playlistDetail('New', { items: oneMember.items }),
        '', readOrder.watermark(), null, null, before(marked.unproven)), true, 'an older GET is skipped');
    await hiddenEverywhere(tabs, 'a GET requested before the mark does not show it');
    const reloaded = tabs.reload();
    await hiddenOffline({ ...tabs, one: reloaded }, 'the reloaded page finds it hidden');
    await refreshThenOpenOffline({ ...tabs, one: reloaded }, playlistDetail('New', { items: twoMembers.items }));
}

/* A rename: another tab caches the renamed detail between the handler's
 * read and write, and the member Work scan fails on the first two attempts.
 * The third attempt retires the operation; the detail stays hidden. */
async function playlistRenameRetriedAfterFailedScans() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', readOrder.watermark());
    const op = fieldOp('op-rename', 'title', 'New');
    writeAfterTheHandlersRead(tabs, playlistDetail('New'));
    memberScanFails(tabs, 2);
    const ack = fieldAck('title', 1);
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), false, 'the first scan failed');
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), false, 'the second scan failed');
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), true);
    await hiddenOffline(tabs, 'the retries do not make it visible');
    await refreshThenOpenOffline(tabs, playlistDetail('New'));
}

/* The handler cannot read the detail: the read failure is not an absent
 * row. The old title stays hidden and the operation stays queued. */
async function playlistRenameCannotReadTheDetail() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', readOrder.watermark());
    const op = fieldOp('op-rename', 'title', 'New');
    const readEntity = tabs.one.cache.readEntity.bind(tabs.one.cache);
    let failRead = true;
    tabs.one.cache.readEntity = async (kind, id, options) => {
        if (kind === 'playlist' && failRead) {
            failRead = false;
            throw new Error('aborted');
        }
        return readEntity(kind, id, options);
    };
    const ack = fieldAck('title', 1);
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), false, 'the detail read failed');
    await hiddenEverywhere(tabs, 'the old title stays hidden');
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), true, 'the retry finds it marked');
    await hiddenEverywhere(tabs, 'the retry does not make it visible');
    await refreshThenOpenOffline(tabs, playlistDetail('New'));
}

/* Tab one marks the detail and its member scan fails. Tab two retires the
 * operation. No tab shows the detail until a server read. */
async function playlistRenameRetiredInAnotherTab() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', readOrder.watermark());
    const op = fieldOp('op-rename', 'title', 'New');
    writeAfterTheHandlersRead(tabs, playlistDetail('New'));
    memberScanFails(tabs, 1);
    const ack = fieldAck('title', 1);
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
    await hiddenEverywhere(tabs, 'the mark comes before the member scan');
    assert.equal(await tabs.two.offline.reconcilePlaylistField(ack, op), true, 'tab two retires it');
    await hiddenEverywhere(tabs, 'retiring it does not show it');
    await refreshThenOpenOffline(tabs, playlistDetail('New'));
}

/* Tab one holds an old one-member snapshot of a two-member playlist. A
 * rename attempt cannot prove it and hides it. A later description edit
 * changes the cached body, and the operation retires. Neither the old title
 * nor the old member list becomes visible. A server read shows both members. */
async function unrelatedEditKeepsTheDetailHidden() {
    const tabs = playlistTabs();
    const oneMember = playlistDetail('Old', { items: [{ work_id: 'W1', position: 0 }] });
    await tabs.one.cache.putEntity('playlist', 'PL', oneMember, '', readOrder.watermark());
    await tabs.one.cache.putEntity('playlist-state', 'PL', PLAYLIST_STATE, '', readOrder.watermark());
    const rename = fieldOp('op-rename', 'title', 'New');
    const readEntity = tabs.one.cache.readEntity.bind(tabs.one.cache);
    let failRead = true;
    tabs.one.cache.readEntity = async (kind, id, options) => {
        if (kind === 'playlist' && failRead) {
            failRead = false;
            throw new Error('aborted');
        }
        return readEntity(kind, id, options);
    };
    assert.equal(await tabs.one.offline.reconcilePlaylistField(fieldAck('title', 1), rename), false);
    await hiddenOffline(tabs, 'the rename did not prove the detail');
    const describe = fieldOp('op-describe', 'description', 'E');
    assert.equal(await tabs.one.offline.reconcilePlaylistField(fieldAck('description', 1), describe), true);
    await hiddenEverywhere(tabs, 'an unrelated edit does not make the stale detail visible');
    await refreshThenOpenOffline(tabs, playlistDetail('New', { description: 'E',
        items: [{ work_id: 'W1', position: 0 }, { work_id: 'W2', position: 1 }] }));
}

/* The mark fails after another tab cached the accepted text: the
 * operation stays queued and the detail stays hidden in this tab. */
async function playlistDetailMarkFails() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('T', { description: 'before' }), '',
        readOrder.watermark());
    const op = fieldOp('op-describe', 'description', 'mine');
    writeAfterTheHandlersRead(tabs, playlistDetail('T', { description: 'mine' }));
    const markUnproven = tabs.one.cache.markUnproven.bind(tabs.one.cache);
    let failMark = true;
    tabs.one.cache.markUnproven = async (...args) => {
        if (failMark) {
            failMark = false;
            return false;
        }
        return markUnproven(...args);
    };
    const ack = fieldAck('description', 1);
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
    await hiddenOffline(tabs, 'the failed mark leaves it hidden in this tab');
    assert.equal(await tabs.one.offline.reconcilePlaylistField(ack, op), true);
    await hiddenOffline(tabs, 'the retry does not make it visible');
    await refreshThenOpenOffline(tabs, playlistDetail('T', { description: 'mine' }));
}

/* A playlist this device never cached completes: an absent row is not a failed read. */
async function playlistRenameWithoutADetail() {
    const tabs = playlistTabs();
    assert.equal(await tabs.one.offline.reconcilePlaylistField(fieldAck('title', 1),
        fieldOp('op-rename', 'title', 'New')), true);
}

/* The detail cannot be read on a rename: a cached Work that shows the
 * playlist still loses its old title before the attempt ends. */
async function renameScansMembersWithoutTheDetail() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', readOrder.watermark());
    await tabs.one.cache.putEntity('work', 'W1', { id: 'W1', playlist_id: 'PL', playlist_title: 'Old' }, '',
        readOrder.watermark());
    const op = fieldOp('op-rename', 'title', 'New');
    tabs.one.cache.readEntity = async () => { throw new Error('aborted'); };
    assert.equal(await tabs.one.offline.reconcilePlaylistField(fieldAck('title', 1), op), false);
    assert.equal(await tabs.two.cache.getEntity('work', 'W1'), null, 'the member Work is dropped');
    await hiddenOffline(tabs, 'the old title stays hidden');
}

/* The revision projections of a Work are ACK patches too: another tab's
 * newer projection, stored between the handler's read and its write, stays. */
async function projectionsDuringAckPatch() {
    readOrder.install();
    const between = (cache, kind, value) => {
        const getEntity = cache.getEntity.bind(cache);
        let write = value;
        cache.getEntity = async (wanted, id) => {
            const held = await getEntity(wanted, id);
            if (wanted === kind && write) {
                const next = write;
                write = null;
                assert.equal(await other.putEntity(kind, id, next, '', readOrder.watermark()), true);
            }
            return held;
        };
    };
    let other;
    {
        const [one, two] = twoRuntimes([null, null]);
        other = two.cache;
        await one.cache.putEntity('work-source-state', 'W', { work_id: 'W', revision: 2, provider_id: 'BBB' },
            '', readOrder.watermark());
        const op = readOrder.operation();
        between(one.cache, 'work-source-state', { work_id: 'W', revision: 7, provider_id: 'GGG' });
        const ack = { work_id: 'W', server_revision: 3, source: { provider_id: 'CCC' } };
        assert.equal(await one.offline.reconcileWorkSource(ack, op), false, 'the operation stays queued');
        assert.equal((await two.cache.getEntity('work-source-state', 'W')).value.revision, 7);
        assert.equal(await one.offline.reconcileWorkSource(ack, op), true);
        const kept = (await two.cache.getEntity('work-source-state', 'W')).value;
        assert.deepEqual([kept.revision, kept.provider_id], [7, 'GGG'], 'the newer source stays');
    }
    {
        const [one, two] = twoRuntimes([null, null]);
        other = two.cache;
        await one.cache.putEntity('work-notes-state', 'W',
            { work_id: 'W', research_note_revision: 2, private_note_revision: 2 }, '', readOrder.watermark());
        const op = { operation: 'SET_WORK_PRIVATE_NOTE', entity_id: 'W', payload: { text: 'mine' },
            ...readOrder.operation() };
        between(one.cache, 'work-notes-state', { work_id: 'W', research_note_revision: 7, private_note_revision: 2 });
        const ack = { code: 'ACKNOWLEDGED', work_id: 'W', note_kind: 'work-private-note', changed: true,
            server_revision: 3, value_omitted: true };
        assert.equal(await one.offline.reconcilePrivateNote(ack, op), false, 'the operation stays queued');
        assert.equal(await one.offline.reconcilePrivateNote(ack, op), true);
        assert.deepEqual((await two.cache.getEntity('work-notes-state', 'W')).value,
            { work_id: 'W', research_note_revision: 7, private_note_revision: 3 },
            'the other note keeps its newer revision');
    }
}

/* A failed cache read is not an absent row: the operation stays queued. */
async function failedReadsKeepTheOperation() {
    readOrder.install();
    {
        const [one] = twoRuntimes([null]);
        await one.cache.putList(LIST, [recentRow('W-OLD', '2026-01-01 09:00:00.000')], '', readOrder.watermark());
        const op = readOrder.operation();
        const restore = await failRequests(one, 'lists');
        assert.equal(await one.offline.reconcileRecentOpen(openAck('W-A', '2026-01-01 10:00:00.000'), op), false,
            'Recent could not be read');
        restore();
        assert.equal(await one.offline.reconcileRecentOpen(openAck('W-A', '2026-01-01 10:00:00.000'), op), true);
        assert.deepEqual((await one.cache.getList(LIST)).value.map(row => row.id), ['W-A', 'W-OLD']);
    }
    {
        const [one] = twoRuntimes([null]);
        await one.cache.putEntity('work', 'W', { id: 'W', provider_id: 'AAA' }, '', readOrder.watermark());
        await one.cache.putEntity('work-source-state', 'W', { work_id: 'W', revision: 2, provider_id: 'AAA' },
            '', readOrder.watermark());
        const op = readOrder.operation();
        const ack = { work_id: 'W', server_revision: 3, source: { provider_id: 'BBB' } };
        const restore = await failRequests(one, 'entities');
        assert.equal(await one.offline.reconcileWorkSource(ack, op), false, 'the Work could not be read');
        restore();
        assert.equal(await one.offline.reconcileWorkSource(ack, op), true);
        assert.equal((await one.cache.getEntity('work-source-state', 'W')).value.provider_id, 'BBB');
    }
}

/* A source ACK patches the Work, then another tab caches a newer source
 * revision before the source-state write. The retry finds the ACK
 * superseded. No cached copy keeps the source from before the ACK. */
async function sourceSupersededAfterAPartialPatch() {
    readOrder.install();
    const [one, two] = twoRuntimes([null, null]);
    const row = { id: 'W', title: 'W', status: 'Not Started', doc_type: 'video', provider_id: 'AAA',
        last_opened_at: '2026-01-01 09:00:00.000' };
    await one.cache.putEntity('work', 'W', { id: 'W', provider_id: 'AAA' }, '', readOrder.watermark());
    await one.cache.putEntity('work-source-state', 'W', { work_id: 'W', revision: 2, provider_id: 'AAA' },
        '', readOrder.watermark());
    await one.cache.putList(LIST, [row], '', readOrder.watermark());
    const op = readOrder.operation();
    writeAfterTheFirst(one, two, 'work', 'work-source-state', 'W', { work_id: 'W', revision: 5, provider_id: 'CCC' });
    const ack = { work_id: 'W', server_revision: 3, source: { provider_id: 'BBB' } };
    assert.equal(await one.offline.reconcileWorkSource(ack, op), false, 'the source-state write failed');
    assert.equal((await two.cache.getEntity('work', 'W')).value.provider_id, 'BBB', 'the Work took the ACK first');
    /* Revision 7 is cached during the repair from revision 5: that pass does not retire. */
    const getList = one.cache.getList.bind(one.cache);
    let newer = { work_id: 'W', revision: 7, provider_id: 'DDD' };
    one.cache.getList = async key => {
        const held = await getList(key);
        if (key === LIST && newer) {
            const next = newer;
            newer = null;
            assert.equal(await two.cache.putEntity('work-source-state', 'W', next, '', readOrder.watermark()), true);
        }
        return held;
    };
    assert.equal(await one.offline.reconcileWorkSource(ack, op), false, 'a newer revision came during the repair');
    assert.equal(await one.offline.reconcileWorkSource(ack, op), true);
    const recent = await two.cache.getList(LIST);
    assert.equal(recent.value[0].provider_id, 'DDD', 'Recent takes the newest cached source');
    assert.equal((await two.cache.getEntity('work', 'W')).value.provider_id, 'DDD');
    assert.equal((await two.cache.getEntity('work-source-state', 'W')).value.revision, 7);
}

/* A note ACK writes the Work body, then another tab caches a newer note
 * revision before the notes-state write. The body and that revision are
 * not one pair, so an edit cannot use them as its base. */
async function noteSupersededAfterAPartialPatch() {
    readOrder.install();
    const [one, two] = twoRuntimes([null, null]);
    await one.cache.putEntity('work', 'W', { id: 'W', private_notes: 'old' }, '', readOrder.watermark());
    await one.cache.putEntity('work-notes-state', 'W',
        { work_id: 'W', research_note_revision: 2, private_note_revision: 2 }, '', readOrder.watermark());
    const op = { operation: 'SET_WORK_PRIVATE_NOTE', entity_id: 'W', payload: { text: 'mine' },
        ...readOrder.operation() };
    writeAfterTheFirst(one, two, 'work', 'work-notes-state', 'W',
        { work_id: 'W', research_note_revision: 2, private_note_revision: 4 });
    const ack = { code: 'ACKNOWLEDGED', work_id: 'W', note_kind: 'work-private-note', changed: true,
        server_revision: 3, value_omitted: true };
    assert.equal(await one.offline.reconcilePrivateNote(ack, op), false, 'the notes-state write failed');
    assert.equal(await one.offline.reconcilePrivateNote(ack, op), true);
    assert.equal((await two.cache.getEntity('work-notes-state', 'W')).value.private_note_revision, 4);
    assert.equal(await two.cache.getEntity('work', 'W'), null, 'the body of revision 3 is not paired with 4');
    assert.equal(await one.offline.peekEntity('work', 'W'), null);
}

/* A mark is replaced only by a server read requested after it. A delete,
 * a kind sweep, a derived write and an older read keep it. A page of an
 * older bundle reads the stored row and finds no value. */
async function theMarkHolds() {
    const [a, b] = twoTabs();
    const detail = playlistDetail('Old', { items: [{ work_id: 'W1', position: 0 }] });
    await a.putEntity('playlist', 'PL', detail, '', order(1));
    assert.equal(await a.markUnproven('playlist', 'PL'), true);
    const marked = await b.readEntity('playlist', 'PL', { unproven: true });
    assert.deepEqual(marked.value, detail, 'the marked row keeps its members');
    assert.deepEqual(a.requestMark(), marked.unproven, 'the marking page has seen its mark');
    assert.equal(await b.getEntity('playlist', 'PL'), null);
    assert.equal(await b.putEntity('playlist', 'PL', playlistDetail('Derived'), '', order(2), marked), false,
        'a derived write is refused');
    assert.equal(await b.deleteEntity('playlist', 'PL'), true);
    assert.equal(await b.deleteEntitiesByKind('playlist'), true);
    assert.equal(await b.deleteEntityIfHeld('playlist', 'PL', marked), 'kept');
    for (const stamp of [null, before(marked.unproven), { series: 'another', sequence: marked.unproven.sequence }]) {
        assert.equal(await b.putEntity('playlist', 'PL', playlistDetail('Older'), '', order(3), null, null, stamp), true);
        assert.deepEqual((await b.readEntity('playlist', 'PL', { unproven: true })).unproven, marked.unproven,
            'the mark stays');
    }
    assert.equal(await a.markUnproven('playlist', 'PL'), true);
    const again = await b.readEntity('playlist', 'PL', { unproven: true });
    assert.deepEqual(again.value, detail, 'a second mark keeps the members');
    assert.equal(again.unproven.sequence, marked.unproven.sequence + 1, 'a second mark is later');
    assert.equal(await b.putEntity('playlist', 'PL', playlistDetail('Older'), '', order(3), null, null, marked.unproven),
        true);
    assert.equal(await a.getEntity('playlist', 'PL'), null, 'a read stamped with the first mark is older');
    assert.equal(await b.putEntity('playlist', 'PL', playlistDetail('Fresh'), '', order(4), null, null, b.requestMark()),
        true);
    assert.deepEqual((await a.getEntity('playlist', 'PL')).value, playlistDetail('Fresh'));
}

/* A read stamped just before `mark`. */
const before = mark => ({ series: mark.series, sequence: mark.sequence - 1 });

/* A page that has not seen a mark yet: its first later read is skipped and
 * shows it the mark, its next read replaces it. Clearing the cache keeps the
 * sequence, so a page's seen mark is never ahead of a later mark. */
async function aPageLearnsTheMark() {
    const [a, b] = twoTabs();
    await a.putEntity('playlist', 'PL', playlistDetail('Old'), '', order(1));
    assert.equal(await b.isAvailable(), true);
    assert.equal(await a.markUnproven('playlist', 'PL'), true);
    assert.notDeepEqual(b.requestMark(), a.requestMark(), 'b opened its cache before the mark');
    assert.equal(await b.putEntity('playlist', 'PL', playlistDetail('New'), '', order(2), null, null, b.requestMark()),
        true);
    assert.equal(await a.getEntity('playlist', 'PL'), null, 'the first read is skipped');
    assert.deepEqual(b.requestMark(), a.requestMark(), 'the skipped write showed b the mark');
    assert.equal(await b.putEntity('playlist', 'PL', playlistDetail('New'), '', order(3), null, null, b.requestMark()),
        true);
    assert.deepEqual((await a.getEntity('playlist', 'PL')).value, playlistDetail('New'));
    const seen = a.requestMark();
    assert.equal(await a.clearAll(), true);
    await a.putEntity('playlist', 'PL', playlistDetail('Old'), '', order(4));
    assert.equal(await a.markUnproven('playlist', 'PL'), true);
    assert.equal(a.requestMark().sequence, seen.sequence + 1, 'the sequence goes on after a clear');
}

/* What a page of an older bundle reads: the stored row of a marked detail has no value. */
async function anOlderPageFindsNoValue() {
    const [one] = twoRuntimes([null]);
    await one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', order(1));
    assert.equal(await one.cache.markUnproven('playlist', 'PL'), true);
    const rows = one.indexedDB.__databases.get('prks-offline-v2:test')._stores.get('entities').rows;
    const stored = rows.find(row => row.kind === 'playlist' && row.id === 'PL');
    assert.equal(stored.value, null);
}

/* A page of the previous bundle opened the cache at the previous version.
 * Once a current page opens it, the older page can neither read nor write
 * it, so a GET it started before the mark cannot replace the mark. */
async function anOlderBundleLosesTheCache() {
    const indexedDB = createFakeIndexedDBFactory();
    const older = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB,
        dbVersion: PRKS_OFFLINE_DB_VERSION - 1 });
    assert.equal(await older.putEntity('playlist', 'PL', playlistDetail('Old'), '', order(1)), true);
    assert.equal(await older.putEntity('work', 'W1', { id: 'W1' }, '', order(1)), true);
    const current = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    assert.equal(await current.markUnproven('playlist', 'PL'), true);
    const mark = current.requestMark();
    assert.equal(await older.putEntity('playlist', 'PL', playlistDetail('Old'), '', order(2), null, null, mark),
        false, 'the older page cannot write');
    assert.equal(await older.getEntity('work', 'W1'), null, 'the older page cannot read');
    const held = await current.readEntity('playlist', 'PL', { unproven: true });
    assert.deepEqual(held.unproven, mark, 'the mark holds');
    assert.equal(await current.getEntity('playlist', 'PL'), null);
}

/* Tab one marks the detail. Tab two caches a fresh server read. Tab one
 * then serves that read offline: no local fence outlives the mark. */
async function anotherTabsServerReadShowsIt() {
    const tabs = playlistTabs();
    await tabs.one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', readOrder.watermark());
    writeAfterTheHandlersRead(tabs, playlistDetail('Old', { description: 'other' }));
    assert.equal(await tabs.one.offline.reconcilePlaylistField(fieldAck('title', 1),
        fieldOp('op-rename', 'title', 'New')), true);
    await hiddenEverywhere(tabs, 'marked');
    const fresh = playlistDetail('New', { description: 'other' });
    assert.equal(await tabs.two.cache.putEntity('playlist', 'PL', fresh, '', readOrder.watermark(), null, null,
        tabs.two.cache.requestMark()), true);
    assert.deepEqual(await tabs.one.offline.peekEntity('playlist', 'PL'), fresh, 'tab one shows the fresh read');
}

/* Tab two's clock runs an hour ahead. Its GET starts before tab one marks
 * the detail and answers after. The answer does not replace the mark. */
async function aFastClockCannotUnhideIt() {
    require('../../frontend/js/playlist-state.js');
    readOrder.install();
    const indexedDB = createFakeIndexedDBFactory();
    const open = (prksRequest, now) => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
        return { cache, indexedDB, offline: createPrksOfflineRuntime({ store: cache, window: null, prksRequest, now }) };
    };
    let answer;
    const answered = new Promise(resolve => { answer = resolve; });
    let asked;
    const sent = new Promise(resolve => { asked = resolve; });
    const one = open(null);
    const ahead = Date.now() + 3600 * 1000;
    const two = open(() => { asked(); return answered; }, () => ahead);
    const tabs = { one, two, reload: () => open(null) };
    await one.cache.putEntity('playlist', 'PL', playlistDetail('Old'), '', readOrder.watermark());
    const read = two.offline.readThroughEntity('playlist', 'PL', '/api/playlists/PL', {});
    await sent;
    writeAfterTheHandlersRead(tabs, playlistDetail('Old', { description: 'other' }));
    assert.equal(await one.offline.reconcilePlaylistField(fieldAck('title', 1),
        fieldOp('op-rename', 'title', 'New')), true);
    const putEntity = two.cache.putEntity.bind(two.cache);
    let published;
    const publishing = new Promise(resolve => { published = resolve; });
    two.cache.putEntity = async (...args) => {
        const written = await putEntity(...args);
        if (args[0] === 'playlist') published(written);
        return written;
    };
    answer(json(playlistDetail('Old')));
    assert.equal((await read).source, 'server');
    await publishing;
    assert.equal(await one.offline.peekEntity('playlist', 'PL'), null, 'the older answer stays hidden');
    assert.equal(await tabs.reload().offline.peekEntity('playlist', 'PL'), null, 'also after a reload');
}

const SCENARIOS = [
    lists,
    entities,
    twoClaimedOpens,
    derivedWrites,
    envelopeOfAnOlderPage,
    olderPageReplacesABasis,
    delayedReadDuringAckPatch,
    revisions,
    overlappingReads,
    overlappingRecentReads,
    readAnsweredBeforeTheNextRequest,
    joinedRequest,
    playlistDetailDuringAckPatch,
    reloadKeepsTheDetailHidden,
    playlistRenameRetriedAfterFailedScans,
    playlistRenameCannotReadTheDetail,
    playlistRenameRetiredInAnotherTab,
    unrelatedEditKeepsTheDetailHidden,
    playlistDetailMarkFails,
    playlistRenameWithoutADetail,
    renameScansMembersWithoutTheDetail,
    projectionsDuringAckPatch,
    failedReadsKeepTheOperation,
    sourceSupersededAfterAPartialPatch,
    noteSupersededAfterAPartialPatch,
    theMarkHolds,
    aPageLearnsTheMark,
    anOlderPageFindsNoValue,
    anOlderBundleLosesTheCache,
    anotherTabsServerReadShowsIt,
    aFastClockCannotUnhideIt,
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
