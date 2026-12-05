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

async function lists() {
    /* Tab A read first and writes last: tab B's later read stays. */
    {
        const [a, b] = twoTabs();
        assert.equal(await b.putList(LIST, ['later'], '', order(7)), true);
        assert.equal(await a.putList(LIST, ['earlier'], '', order(3)), true,
            'the cache holds a list at least as late as the one offered');
        const held = await a.getList(LIST);
        assert.deepEqual(held.value, ['later']);
        assert.deepEqual(held.readOrder, order(7));
    }
    /* A later read replaces an earlier one, from either tab. */
    {
        const [a, b] = twoTabs();
        await a.putList(LIST, ['earlier'], '', order(3));
        await b.putList(LIST, ['later'], '', order(7));
        assert.deepEqual((await a.getList(LIST)).value, ['later']);
    }
    /* Two reads at one queue position cannot be ordered: the last write stays. */
    {
        const [a, b] = twoTabs();
        await b.putList(LIST, ['one'], '', order(4));
        await a.putList(LIST, ['other'], '', order(4));
        assert.deepEqual((await b.getList(LIST)).value, ['other']);
    }
    /* Orders that do not compare prove nothing: the write goes through. */
    for (const incoming of [null, { ...order(1), device: 'another-device' }, { ...order(1), epoch: '2' },
        { ...order(1), scope: 'prks-local-v2:other' }]) {
        const [a, b] = twoTabs();
        await b.putList(LIST, ['held'], '', order(7));
        await a.putList(LIST, ['offered'], '', incoming);
        assert.deepEqual((await b.getList(LIST)).value, ['offered'], JSON.stringify(incoming));
    }
    /* A held list without an order is replaced. */
    {
        const [a, b] = twoTabs();
        await b.putList(LIST, ['held'], '', null);
        await a.putList(LIST, ['offered'], '', order(1));
        assert.deepEqual((await b.getList(LIST)).value, ['offered']);
    }
    /* A list of another key is not compared. */
    {
        const [a, b] = twoTabs();
        await b.putList('tags:index', ['tags'], '', order(7));
        await a.putList(LIST, ['recent'], '', order(3));
        assert.deepEqual((await b.getList(LIST)).value, ['recent']);
        assert.deepEqual((await a.getList('tags:index')).value, ['tags']);
    }
}

async function entities() {
    const [a, b] = twoTabs();
    assert.equal(await b.putEntity('work', 'W-1', { title: 'later' }, '', order(7)), true);
    assert.equal(await a.putEntity('work', 'W-1', { title: 'earlier' }, '', order(3)), true);
    const held = await a.getEntity('work', 'W-1');
    assert.deepEqual(held.value, { title: 'later' });
    assert.deepEqual(held.readOrder, order(7));
    await a.putEntity('work', 'W-2', { title: 'other Work' }, '', order(3));
    assert.deepEqual((await b.getEntity('work', 'W-2')).value, { title: 'other Work' });
    await a.putEntity('work', 'W-1', { title: 'latest' }, '', order(9));
    assert.deepEqual((await b.getEntity('work', 'W-1')).value, { title: 'latest' });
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
        await a.putList(LIST, ['read'], '', order(3));
        const basis = await a.getList(LIST);
        await b.putList(LIST, ['earlier read'], '', order(2));
        assert.equal(await a.putList(LIST, ['patched'], '', order(3), basis), true);
        assert.deepEqual((await b.getList(LIST)).value, ['patched']);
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
        await a.putEntity('work-source-state', 'W', { ...state(2), read: 'later' }, '', order(7));
        await b.putEntity('work-source-state', 'W', { ...state(2), read: 'earlier' }, '', order(3));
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
    await delayedReadDuringAckPatch();
    await revisions();
    await overlappingReads();
    await projectionsDuringAckPatch();
    console.log('All ' + checks + ' two-tab cache ACK ordering checks passed');
}

main().then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
