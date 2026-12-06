'use strict';
/* #1658: two tabs share one cache. A write from an earlier read never
 * replaces what another tab stored from a later read. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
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
        return { cache, offline: createPrksOfflineRuntime({ store: cache, window: null, prksRequest: answer }) };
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
    const request = () => new Promise(resolve => { answers.push(body => resolve(json(body))); });
    const [first, second] = twoRuntimes([request, request]);
    const read = tab => tab.offline.readThroughList(LIST, '/api/recent', { domain: 'recent', validate: Array.isArray });
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
    const older = [recentRow('W1', '2026-01-01 09:00:00.000')];
    const newer = [recentRow('W2', '2026-01-01 10:00:00.000'), ...older];
    readOrder.operation();
    const delayed = read(first);
    await settle();
    assert.equal(answers.length, 1, 'the first read reached the network');
    readOrder.operation();
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const putList = second.cache.putList.bind(second.cache);
    let written = null;
    second.cache.putList = (...args) => { written = paused.then(() => putList(...args)); return written; };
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
    assert.deepEqual((await first.cache.getList(LIST)).value, older);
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
    await read(fast);
    await read(fast);
    await settle();
    release();
    assert.equal(await written, true);
    assert.deepEqual((await slow.cache.getList(LIST)).value.map(row => row.id), ['W2', 'W1']);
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
    await settle();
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

/* Another tab stored a playlist detail that already shows the acknowledged
 * value, between the handler's read and its write. The detail stays. */
async function playlistDetailDuringAckPatch() {
    readOrder.install();
    require('../../frontend/js/playlist-state.js');
    const [one, two] = twoRuntimes([null, null]);
    const detail = description => ({ id: 'PL', title: 'T', description, items: [] });
    await one.cache.putEntity('playlist', 'PL', detail('before'), '', readOrder.watermark());
    const op = readOrder.operation({ payload: { field: 'description', value: 'mine' } });
    const readEntity = one.cache.readEntity.bind(one.cache);
    let write = detail('mine');
    one.cache.readEntity = async (kind, id) => {
        const held = await readEntity(kind, id);
        if (kind === 'playlist' && write) {
            const next = write;
            write = null;
            assert.equal(await two.cache.putEntity('playlist', id, next, '', readOrder.watermark()), true);
        }
        return held;
    };
    const ack = { playlist_id: 'PL', field: 'description', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
    assert.deepEqual((await two.cache.getEntity('playlist', 'PL')).value, detail('mine'), 'the replacement stays');
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
    assert.deepEqual((await two.cache.getEntity('playlist', 'PL')).value, detail('mine'));
    assert.deepEqual((await one.offline.peekEntity('playlist', 'PL')), detail('mine'),
        'the detail is served offline');
}

/* Another tab dropped the playlist detail before the handler's write, and
 * stored a fresh read before the handler could act on the failed write. The
 * fresh read stays. */
async function playlistDetailDroppedAndReadAgain() {
    readOrder.install();
    const [one, two] = twoRuntimes([null, null]);
    const detail = description => ({ id: 'PL', title: 'T', description, items: [] });
    await one.cache.putEntity('playlist', 'PL', detail('before'), '', readOrder.watermark());
    const op = readOrder.operation({ payload: { field: 'description', value: 'mine' } });
    /* Tab two stores its fresh read just before the handler deletes. */
    let refetched = false;
    const refetch = async () => {
        if (refetched) return;
        refetched = true;
        assert.equal(await two.cache.putEntity('playlist', 'PL', detail('mine'), '', readOrder.watermark()), true);
    };
    const readEntity = one.cache.readEntity.bind(one.cache);
    let reads = 0;
    one.cache.readEntity = async (kind, id) => {
        if (kind === 'playlist') reads += 1;
        const held = await readEntity(kind, id);
        if (kind === 'playlist' && reads === 1) assert.equal(await two.cache.deleteEntity('playlist', id), true);
        return held;
    };
    const deleteEntityIfHeld = one.cache.deleteEntityIfHeld.bind(one.cache);
    one.cache.deleteEntityIfHeld = async (...args) => { await refetch(); return deleteEntityIfHeld(...args); };
    const deleteEntity = one.cache.deleteEntity.bind(one.cache);
    one.cache.deleteEntity = async (...args) => { await refetch(); return deleteEntity(...args); };
    const ack = { playlist_id: 'PL', field: 'description', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
    assert.deepEqual((await two.cache.getEntity('playlist', 'PL')).value, detail('mine'), 'the fresh read stays');
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
    assert.deepEqual((await one.offline.peekEntity('playlist', 'PL')), detail('mine'),
        'the detail is served offline');
}

/* A rename: another tab caches the renamed detail between the handler's
 * read and write, and the scan for member Works fails once. After the
 * retry, this tab serves the detail offline again. */
async function playlistRenameRetriedAfterAFailedScan() {
    readOrder.install();
    const [one, two] = twoRuntimes([null, null]);
    const detail = title => ({ id: 'PL', title, description: '', items: [] });
    await one.cache.putEntity('playlist', 'PL', detail('Old'), '', readOrder.watermark());
    const op = readOrder.operation({ op_id: 'op-rename', payload: { field: 'title', value: 'New' } });
    const readEntity = one.cache.readEntity.bind(one.cache);
    let replaced = false;
    one.cache.readEntity = async (kind, id) => {
        const held = await readEntity(kind, id);
        if (kind === 'playlist' && !replaced) {
            replaced = true;
            assert.equal(await two.cache.putEntity('playlist', id, detail('New'), '', readOrder.watermark()), true);
        }
        return held;
    };
    const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
    let scans = 0;
    one.cache.getEntitiesByKind = async kind => (kind === 'work' && ++scans === 1 ? null : getEntitiesByKind(kind));
    const ack = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
    assert.deepEqual(await one.offline.peekEntity('playlist', 'PL'), detail('New'),
        'the detail is served offline in this tab');
    /* A later change still hides it. */
    one.offline.markEntityChanged('playlist', 'PL');
    assert.equal(await one.offline.peekEntity('playlist', 'PL'), null);
}

/* The member scan fails on two attempts. The second attempt reads the
 * agreeing detail, so the fence it keeps is still the ACK's own. */
async function playlistRenameScanFailsTwice() {
    readOrder.install();
    const [one, two] = twoRuntimes([null, null]);
    const detail = title => ({ id: 'PL', title, description: '', items: [] });
    await one.cache.putEntity('playlist', 'PL', detail('Old'), '', readOrder.watermark());
    const op = readOrder.operation({ op_id: 'op-rename', payload: { field: 'title', value: 'New' } });
    let replaced = false;
    for (const method of ['getEntity', 'readEntity']) {
        if (typeof one.cache[method] !== 'function') continue;
        const read = one.cache[method].bind(one.cache);
        one.cache[method] = async (kind, id) => {
            const held = await read(kind, id);
            if (kind === 'playlist' && !replaced) {
                replaced = true;
                assert.equal(await two.cache.putEntity('playlist', id, detail('New'), '', readOrder.watermark()), true);
            }
            return held;
        };
    }
    const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
    let scans = 0;
    one.cache.getEntitiesByKind = async kind => (kind === 'work' && ++scans <= 2 ? null : getEntitiesByKind(kind));
    const ack = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the first scan failed');
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the second scan failed');
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
    assert.deepEqual(await one.offline.peekEntity('playlist', 'PL'), detail('New'),
        'the detail is served offline in this tab');
}

/* A retry that cannot read the detail does not prove it: the old title
 * stays hidden until an attempt reads or writes the renamed one. */
async function playlistRenameRetryCannotReadTheDetail() {
    readOrder.install();
    const [one] = twoRuntimes([null]);
    const detail = title => ({ id: 'PL', title, description: '', items: [] });
    await one.cache.putEntity('playlist', 'PL', detail('Old'), '', readOrder.watermark());
    const op = readOrder.operation({ op_id: 'op-rename', payload: { field: 'title', value: 'New' } });
    const putEntity = one.cache.putEntity.bind(one.cache);
    let refuse = true;
    one.cache.putEntity = async (kind, ...rest) => {
        if (kind === 'playlist' && refuse) {
            refuse = false;
            return false;
        }
        return putEntity(kind, ...rest);
    };
    let failRead = false;
    const getEntity = one.cache.getEntity.bind(one.cache);
    one.cache.getEntity = async (kind, id) => {
        if (kind === 'playlist' && failRead) {
            failRead = false;
            return null;
        }
        return getEntity(kind, id);
    };
    if (typeof one.cache.readEntity === 'function') {
        const readEntity = one.cache.readEntity.bind(one.cache);
        one.cache.readEntity = async (kind, id) => {
            if (kind === 'playlist' && failRead) {
                failRead = false;
                throw new Error('aborted');
            }
            return readEntity(kind, id);
        };
    }
    const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
    let scans = 0;
    one.cache.getEntitiesByKind = async kind => (kind === 'work' && ++scans === 1 ? null : getEntitiesByKind(kind));
    const ack = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the write and the scan failed');
    assert.equal(await one.offline.peekEntity('playlist', 'PL'), null);
    failRead = true;
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the detail read failed');
    assert.equal(await one.offline.peekEntity('playlist', 'PL'), null, 'the old title stays hidden');
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
    assert.deepEqual(await one.offline.peekEntity('playlist', 'PL'), detail('New'));
}

/* Tab one fences the renamed detail and returns the rename to the queue.
 * Tab two retries it and retires it. Its relayed ACK lets tab one serve the
 * detail again, unless a later change fenced it. */
async function playlistRenameRetriedInAnotherTab() {
    const run = async ({ laterChange, otherOp, changeDuringRead, readFailsOnce }) => {
        readOrder.install();
        const [one, two] = twoRuntimes([null, null]);
        const detail = title => ({ id: 'PL', title, description: '', items: [] });
        await one.cache.putEntity('playlist', 'PL', detail('Old'), '', readOrder.watermark());
        const op = readOrder.operation({ op_id: 'op-rename', operation: 'SET_PLAYLIST_FIELD', entity_id: 'PL',
            payload: { field: 'title', value: 'New' } });
        const readEntity = one.cache.readEntity.bind(one.cache);
        let replaced = false;
        /** @type {null | (() => void)} */
        let duringRead = null;
        one.cache.readEntity = async (kind, id) => {
            if (duringRead && kind === 'playlist') {
                const run = duringRead;
                duringRead = null;
                run();
            }
            const held = await readEntity(kind, id);
            if (kind === 'playlist' && !replaced) {
                replaced = true;
                assert.equal(await two.cache.putEntity('playlist', id, detail('New'), '', readOrder.watermark()), true);
            }
            return held;
        };
        const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
        one.cache.getEntitiesByKind = async kind => (kind === 'work' ? null : getEntitiesByKind(kind));
        const ack = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
        assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
        assert.equal(await one.offline.peekEntity('playlist', 'PL'), null);
        assert.equal(await two.offline.reconcilePlaylistField(ack, op), true, 'tab two retires it');
        if (laterChange) one.offline.markEntityChanged('playlist', 'PL');
        if (changeDuringRead) {
            /* A later change whose delete fails: only its fence hides the old detail. */
            const deleteEntity = one.cache.deleteEntity.bind(one.cache);
            one.cache.deleteEntity = async (kind, id) => (kind === 'playlist' ? false : deleteEntity(kind, id));
            duringRead = () => one.offline.markEntityChanged('playlist', 'PL');
        }
        if (readFailsOnce) duringRead = () => { throw new Error('aborted'); };
        const relayed = { acknowledged: ack, operation: op.operation, op: otherOp ? { ...op, op_id: 'op-other' } : op };
        await one.offline.settleRelayedPlaylistField({ relayed });
        return one.offline.peekEntity('playlist', 'PL');
    };
    assert.deepEqual(await run({}), { id: 'PL', title: 'New', description: '', items: [] },
        'the detail is served offline in tab one');
    assert.equal(await run({ laterChange: true }), null, 'a later change still hides it');
    assert.equal(await run({ otherOp: true }), null, 'another operation does not release the fence');
    assert.equal(await run({ changeDuringRead: true }), null, 'a change during the check still hides it');
    assert.deepEqual(await run({ readFailsOnce: true }), { id: 'PL', title: 'New', description: '', items: [] },
        'a check that could not read the cache runs again at the next offline open');
}

/* Tab two retires the fenced rename and then a later rename of the same
 * playlist. Tab one handles both relays after both commits: the later one,
 * verified, releases the fence. A write of another field does not. */
async function laterRenameRetiredInAnotherTab() {
    const run = async ({ otherField }) => {
        readOrder.install();
        const [one, two] = twoRuntimes([null, null]);
        const detail = (title, description) => ({ id: 'PL', title, description: description || '', items: [] });
        await one.cache.putEntity('playlist', 'PL', detail('Old'), '', readOrder.watermark());
        await one.cache.putEntity('playlist-state', 'PL', { playlist_id: 'PL', order_revision: 0,
            fields: { title: { revision: 0 }, description: { revision: 0 }, original_url: { revision: 0 } } },
        '', readOrder.watermark());
        const first = readOrder.operation({ op_id: 'op-first', operation: 'SET_PLAYLIST_FIELD', entity_id: 'PL',
            payload: { field: 'title', value: 'New' } });
        const readEntity = one.cache.readEntity.bind(one.cache);
        let replaced = false;
        one.cache.readEntity = async (kind, id) => {
            const held = await readEntity(kind, id);
            if (kind === 'playlist' && !replaced) {
                replaced = true;
                assert.equal(await two.cache.putEntity('playlist', id, detail('New'), '', readOrder.watermark()), true);
            }
            return held;
        };
        const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
        one.cache.getEntitiesByKind = async kind => (kind === 'work' ? null : getEntitiesByKind(kind));
        const firstAck = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
        assert.equal(await one.offline.reconcilePlaylistField(firstAck, first), false, 'the operation stays queued');
        assert.equal(await two.offline.reconcilePlaylistField(firstAck, first), true);
        const field = otherField ? 'description' : 'title';
        const second = readOrder.operation({ op_id: 'op-second', operation: 'SET_PLAYLIST_FIELD', entity_id: 'PL',
            payload: { field, value: 'Newer' } });
        const secondAck = { playlist_id: 'PL', field, server_revision: otherField ? 1 : 2, changed: true };
        assert.equal(await two.offline.reconcilePlaylistField(secondAck, second), true);
        /* Only the second relay reaches tab one when the writes are of two fields. */
        const relays = otherField ? [[secondAck, second]] : [[firstAck, first], [secondAck, second]];
        for (const [ack, op] of relays) {
            await one.offline.settleRelayedPlaylistField({ relayed: { acknowledged: ack, operation: op.operation, op } });
        }
        return one.offline.peekEntity('playlist', 'PL');
    };
    assert.deepEqual(await run({}), { id: 'PL', title: 'Newer', description: '', items: [] },
        'the later rename is served offline in tab one');
    assert.equal(await run({ otherField: true }), null, 'a write of another field does not release the fence');
}

/* Tab one fences a rename; tab two retires it. Tab one also reconciles its
 * own description edit, which leaves the body as it is: before the relayed
 * rename is checked, while that check reads the cache, or with the relay
 * arriving while the edit reads the cache. The rename's relay still
 * releases the fence. */
async function unrelatedAckAndTheRelay() {
    const run = async (overlap) => {
        readOrder.install();
        const [one, two] = twoRuntimes([null, null]);
        const detail = title => ({ id: 'PL', title, description: 'D', items: [] });
        await one.cache.putEntity('playlist', 'PL', detail('Old'), '', readOrder.watermark());
        await one.cache.putEntity('playlist-state', 'PL', { playlist_id: 'PL', order_revision: 0,
            fields: { title: { revision: 0 }, description: { revision: 0 }, original_url: { revision: 0 } } },
        '', readOrder.watermark());
        const rename = readOrder.operation({ op_id: 'op-rename', operation: 'SET_PLAYLIST_FIELD', entity_id: 'PL',
            payload: { field: 'title', value: 'New' } });
        const readEntity = one.cache.readEntity.bind(one.cache);
        let replaced = false;
        /** @type {null | (() => unknown)} */
        let onRead = null;
        one.cache.readEntity = async (kind, id) => {
            const held = await readEntity(kind, id);
            if (kind === 'playlist' && !replaced) {
                replaced = true;
                assert.equal(await two.cache.putEntity('playlist', id, detail('New'), '', readOrder.watermark()),
                    true);
            }
            if (onRead) await onRead();
            return held;
        };
        const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
        one.cache.getEntitiesByKind = async kind => (kind === 'work' ? null : getEntitiesByKind(kind));
        const renameAck = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
        assert.equal(await one.offline.reconcilePlaylistField(renameAck, rename), false, 'the operation stays queued');
        assert.equal(await two.offline.reconcilePlaylistField(renameAck, rename), true);
        const describe = readOrder.operation({ op_id: 'op-describe', operation: 'SET_PLAYLIST_FIELD',
            entity_id: 'PL', payload: { field: 'description', value: 'D' } });
        const describeAck = { playlist_id: 'PL', field: 'description', server_revision: 1, changed: false };
        const relay = () => one.offline.settleRelayedPlaylistField({ relayed: { acknowledged: renameAck,
            operation: rename.operation, op: rename } });
        const ack = () => one.offline.reconcilePlaylistField(describeAck, describe);
        if (overlap === 'none') {
            assert.equal(await ack(), true);
            assert.equal(await one.offline.peekEntity('playlist', 'PL'), null, 'the rename is not proven yet');
            await relay();
        } else {
            /** @type {Promise<unknown>[]} */
            const started = [];
            /* The read waits while the other step can run, but not for its end:
             * the two steps may be serialized. */
            onRead = () => {
                onRead = null;
                const other = overlap === 'relayDuringAck' ? relay() : ack();
                started.push(other);
                return Promise.race([other, new Promise(resolve => setTimeout(resolve, 50))]);
            };
            started.push(overlap === 'relayDuringAck' ? ack() : relay());
            await started[0];
            await started[1];
        }
        return one.offline.peekEntity('playlist', 'PL');
    };
    for (const overlap of ['none', 'relayDuringAck', 'ackDuringRelay']) {
        assert.deepEqual(await run(overlap), { id: 'PL', title: 'New', description: 'D', items: [] },
            'the detail is served offline: ' + overlap);
    }
}

/* Tab one's check of a relayed rename cannot read the cache once. A relay
 * of another field's write then arrives. The rename's check still runs at
 * the next offline open, and opens that overlap all wait for it. */
async function pendingRelayCheckSurvives() {
    const run = async ({ unrelatedRelay }) => {
        readOrder.install();
        const [one, two] = twoRuntimes([null, null]);
        const detail = (title, description) => ({ id: 'PL', title, description, items: [] });
        await one.cache.putEntity('playlist', 'PL', detail('Old', 'D'), '', readOrder.watermark());
        await one.cache.putEntity('playlist-state', 'PL', { playlist_id: 'PL', order_revision: 0,
            fields: { title: { revision: 0 }, description: { revision: 0 }, original_url: { revision: 0 } } },
        '', readOrder.watermark());
        const rename = readOrder.operation({ op_id: 'op-rename', operation: 'SET_PLAYLIST_FIELD', entity_id: 'PL',
            payload: { field: 'title', value: 'New' } });
        const readEntity = one.cache.readEntity.bind(one.cache);
        let replaced = false;
        let failReads = 0;
        one.cache.readEntity = async (kind, id) => {
            if (failReads > 0 && kind === 'playlist') {
                failReads -= 1;
                throw new Error('aborted');
            }
            const held = await readEntity(kind, id);
            if (kind === 'playlist' && !replaced) {
                replaced = true;
                assert.equal(await two.cache.putEntity('playlist', id, detail('New', 'D'), '', readOrder.watermark()),
                    true);
            }
            return held;
        };
        const getEntitiesByKind = one.cache.getEntitiesByKind.bind(one.cache);
        one.cache.getEntitiesByKind = async kind => (kind === 'work' ? null : getEntitiesByKind(kind));
        const renameAck = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
        assert.equal(await one.offline.reconcilePlaylistField(renameAck, rename), false, 'the operation stays queued');
        assert.equal(await two.offline.reconcilePlaylistField(renameAck, rename), true);
        failReads = 1;
        await one.offline.settleRelayedPlaylistField({ relayed: { acknowledged: renameAck,
            operation: rename.operation, op: rename } });
        if (unrelatedRelay) {
            const describe = readOrder.operation({ op_id: 'op-describe', operation: 'SET_PLAYLIST_FIELD',
                entity_id: 'PL', payload: { field: 'description', value: 'E' } });
            const describeAck = { playlist_id: 'PL', field: 'description', server_revision: 1, changed: true };
            assert.equal(await two.offline.reconcilePlaylistField(describeAck, describe), true);
            assert.equal(await one.offline.settleRelayedPlaylistField({ relayed: { acknowledged: describeAck,
                operation: describe.operation, op: describe } }), false, 'another field does not release it');
        }
        return Promise.all([one.offline.peekEntity('playlist', 'PL'), one.offline.peekEntity('playlist', 'PL')]);
    };
    for (const opens of [await run({ unrelatedRelay: true }), await run({})]) {
        assert.equal(opens.length, 2);
        for (const shown of opens) {
            assert.ok(shown && shown.title === 'New', 'each offline open serves the renamed detail');
        }
    }
}

/* A description edit: another tab caches the accepted text between the
 * handler's read and write, and the conditional delete then fails. The retry
 * proves the detail, and this tab serves it again. */
async function playlistDetailDeleteFails() {
    readOrder.install();
    const [one, two] = twoRuntimes([null, null]);
    const detail = description => ({ id: 'PL', title: 'T', description, items: [] });
    await one.cache.putEntity('playlist', 'PL', detail('before'), '', readOrder.watermark());
    const op = readOrder.operation({ op_id: 'op-describe', payload: { field: 'description', value: 'mine' } });
    const readEntity = one.cache.readEntity.bind(one.cache);
    let write = detail('mine');
    one.cache.readEntity = async (kind, id) => {
        const held = await readEntity(kind, id);
        if (kind === 'playlist' && write) {
            const next = write;
            write = null;
            assert.equal(await two.cache.putEntity('playlist', id, next, '', readOrder.watermark()), true);
        }
        return held;
    };
    const deleteEntityIfHeld = one.cache.deleteEntityIfHeld.bind(one.cache);
    let failDelete = true;
    one.cache.deleteEntityIfHeld = async (...args) => {
        if (failDelete) {
            failDelete = false;
            return false;
        }
        return deleteEntityIfHeld(...args);
    };
    const ack = { playlist_id: 'PL', field: 'description', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), false, 'the operation stays queued');
    assert.equal(await one.offline.peekEntity('playlist', 'PL'), null);
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
    assert.deepEqual(await one.offline.peekEntity('playlist', 'PL'), detail('mine'), 'the detail is served offline');
}

/* A playlist this device never cached completes: an absent row is not a failed read. */
async function playlistRenameWithoutADetail() {
    readOrder.install();
    const [one] = twoRuntimes([null]);
    const op = readOrder.operation({ op_id: 'op-rename', payload: { field: 'title', value: 'New' } });
    const ack = { playlist_id: 'PL', field: 'title', server_revision: 1, changed: true };
    assert.equal(await one.offline.reconcilePlaylistField(ack, op), true);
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

async function main() {
    await lists();
    await entities();
    await twoClaimedOpens();
    await derivedWrites();
    await envelopeOfAnOlderPage();
    await olderPageReplacesABasis();
    await delayedReadDuringAckPatch();
    await revisions();
    await overlappingReads();
    await overlappingRecentReads();
    await readAnsweredBeforeTheNextRequest();
    await joinedRequest();
    await playlistDetailDuringAckPatch();
    await playlistDetailDroppedAndReadAgain();
    await playlistRenameRetriedAfterAFailedScan();
    await playlistRenameScanFailsTwice();
    await playlistRenameRetryCannotReadTheDetail();
    await playlistRenameRetriedInAnotherTab();
    await laterRenameRetiredInAnotherTab();
    await unrelatedAckAndTheRelay();
    await pendingRelayCheckSurvives();
    await playlistDetailDeleteFails();
    await playlistRenameWithoutADetail();
    await projectionsDuringAckPatch();
    console.log('All ' + checks + ' two-tab cache ACK ordering checks passed');
}

main().then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
