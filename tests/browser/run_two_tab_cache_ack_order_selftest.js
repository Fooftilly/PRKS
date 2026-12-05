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

async function main() {
    await lists();
    await entities();
    await twoClaimedOpens();
    console.log('All ' + checks + ' two-tab cache ACK ordering checks passed');
}

main().then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
