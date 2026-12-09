'use strict';
/* The offline runtime alone decides whether a cached value may be served.
 * A server 404 drops the cached copy of what it read, and a cached value
 * that fails the read's shape check is never served and is dropped. A value
 * written meanwhile stays. Real offline store, shared by tabs. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
const readOrder = require('./lib/read_order.js');

const CONCEPT = 'C-1';
const PATH = '/api/concepts/' + CONCEPT;
const LIST = 'concepts:index';
const LIST_PATH = '/api/concepts';
let uuidSequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++uuidSequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

const concept = name => ({ id: CONCEPT, name });
const isConcept = value => !!value && typeof value === 'object' && value.id === CONCEPT &&
    typeof value.name === 'string';
const isIndex = value => Array.isArray(value) && value.every(row => row && typeof row.id === 'string');

function answer(status, body) {
    return { ok: status === 200, status, json: async () => JSON.parse(JSON.stringify(body)) };
}

/** One browser: a shared cache, a durable queue and a server whose routes answer `[status, body]`. */
async function browser() {
    const cacheDb = createFakeIndexedDBFactory({ ordered: true });
    const local = createPrksLocalStore({ dbName: 'prks-local-v2:test',
        indexedDB: createFakeIndexedDBFactory({ ordered: true }), uuid });
    readOrder.useQueue(local);
    await local.getOrCreateDeviceId();
    const syncOrder = { readWatermark: local.readWatermark, operationOrder: local.operationOrder };
    const server = { routes: {}, held: [] };
    const cache = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: cacheDb });
    const tab = (request, store) => createPrksOfflineRuntime({ store: store || cache(), window: null, syncOrder,
        prksRequest: request });
    const route = path => server.routes[path] || [404, { error: 'not found' }];
    const fastTab = store => tab(async path => answer(...route(path)), store);
    /* Online until the test sets `offline`. */
    const switchTab = store => {
        const link = { offline: false };
        link.runtime = tab(async path => {
            if (link.offline) throw new TypeError('Failed to fetch');
            return answer(...route(path));
        }, store);
        return link;
    };
    /* Answers what the server held when asked, once the test releases it. */
    const slowTab = () => tab(async path => {
        const [status, body] = route(path);
        await new Promise(release => server.held.push(release));
        return answer(status, body);
    });
    const offlineTab = store => tab(async () => { throw new TypeError('Failed to fetch'); }, store);
    const release = async () => {
        server.held.splice(0).forEach(go => go());
        await settle();
    };
    return { server, cache, fastTab, switchTab, slowTab, offlineTab, release };
}

const readConcept = (runtime, extra) => runtime.readThroughEntity('concept', CONCEPT, PATH,
    Object.assign({ validate: isConcept }, extra || {}));
const readIndex = (runtime, extra) => runtime.readThroughList(LIST, LIST_PATH,
    Object.assign({ validate: isIndex }, extra || {}));

async function aServerAbsenceDropsTheCachedEntity() {
    const world = await browser();
    world.server.routes[PATH] = [200, concept('Old')];
    assert.equal((await readConcept(world.fastTab())).source, 'server');
    await settle();
    assert.equal((await readConcept(world.offlineTab())).source, 'cache', 'the Concept was cached');

    delete world.server.routes[PATH];
    const gone = await readConcept(world.fastTab());
    assert.deepEqual(gone, { value: null, source: 'server', cachedAt: null }, 'a 404 is a server not-found');
    await settle();
    const offline = await readConcept(world.offlineTab());
    assert.equal(offline.source, 'unavailable', 'a deleted Concept is not served from the cache');
    assert.equal(await world.cache().getEntity('concept', CONCEPT), null, 'the cached copy is gone');
}

async function anAnswerBegunBeforeTheAbsenceCannotRestoreIt() {
    const world = await browser();
    world.server.routes[PATH] = [200, concept('Old')];
    const slow = readConcept(world.slowTab());
    await settle();
    delete world.server.routes[PATH];
    assert.equal((await readConcept(world.fastTab())).value, null);
    await settle();
    await world.release();
    assert.equal((await slow).source, 'server', 'the older answer still reaches its reader');
    await settle();
    assert.equal((await readConcept(world.offlineTab())).source, 'unavailable',
        'an answer begun before the 404 does not cache the deleted Concept');
}

async function aNewerValueOutlivesAnOlder404() {
    const world = await browser();
    const slow = readConcept(world.slowTab());
    await settle();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, concept('Created'), '', null), true);
    await world.release();
    assert.equal((await slow).value, null, 'the 404 answers not-found');
    await settle();
    const offline = await readConcept(world.offlineTab());
    assert.equal(offline.value && offline.value.name, 'Created',
        'a value written after the 404 request began stays cached');
}

async function aValueWrittenDuringTheShapeDropStays() {
    const world = await browser();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, { id: CONCEPT }, '', null), true);
    const store = world.cache();
    const read = store.getEntity;
    store.getEntity = async (kind, id) => {
        const held = await read(kind, id);
        await world.cache().putEntity('concept', CONCEPT, concept('Fixed'), '', null);
        return held;
    };
    assert.equal((await readConcept(world.offlineTab(store))).source, 'unavailable',
        'the malformed value that was read is not served');
    await settle();
    assert.equal((await readConcept(world.offlineTab())).value.name, 'Fixed',
        'the valid value written meanwhile is not dropped');
}

async function aReadAfterTheDropIsCachedAgain() {
    const world = await browser();
    world.server.routes[PATH] = [200, concept('Old')];
    const tab = world.fastTab();
    await readConcept(tab);
    await settle();
    delete world.server.routes[PATH];
    await readConcept(tab);
    world.server.routes[PATH] = [200, concept('Back')];
    assert.equal((await readConcept(tab)).value.name, 'Back');
    await settle();
    const offline = await readConcept(world.offlineTab());
    assert.equal(offline.source, 'cache', 'a read begun after the drop caches its answer');
    assert.equal(offline.value.name, 'Back');
}

async function aMalformedCachedEntityIsDroppedOnFallback() {
    const world = await browser();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, { id: CONCEPT }, '', null), true);
    const offline = await readConcept(world.offlineTab());
    assert.deepEqual(offline, { value: null, source: 'unavailable', cachedAt: null },
        'a cached value of the wrong shape is unavailable');
    await settle();
    assert.equal(await world.cache().getEntity('concept', CONCEPT), null, 'and the runtime dropped it');
}

async function aMalformedCachedEntityIsDroppedOnTheOfflineFastPath() {
    const world = await browser();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, { id: CONCEPT }, '', null), true);
    const tab = world.offlineTab();
    tab.noteRequestFailure();
    const offline = await readConcept(tab, { preferCacheWhenOffline: true });
    assert.equal(offline.source, 'unavailable', 'the confirmed-offline fast path refuses it too');
    await settle();
    assert.equal(await world.cache().getEntity('concept', CONCEPT), null);

    assert.equal(await world.cache().putEntity('concept', CONCEPT, { id: CONCEPT }, '', null), true);
    world.server.routes[PATH] = [200, concept('Fresh')];
    const back = world.fastTab();
    back.noteRequestFailure();
    assert.equal((await readConcept(back, { preferCacheWhenOffline: true })).value.name, 'Fresh',
        'the read goes on to the server');
    await settle();
    assert.equal((await readConcept(world.offlineTab())).value.name, 'Fresh',
        'and the answer of a read begun after the drop is cached');
}

async function aWellFormedCachedEntityIsStillServed() {
    const world = await browser();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, concept('Kept'), '', null), true);
    const tab = world.offlineTab();
    assert.equal((await readConcept(tab)).value.name, 'Kept');
    tab.noteRequestFailure();
    assert.equal((await readConcept(tab, { preferCacheWhenOffline: true })).value.name, 'Kept');
    assert.equal((await tab.readThroughEntity('concept', CONCEPT, PATH)).source, 'cache',
        'a read without a shape check serves the row as before');
}

async function aMalformedCachedListIsDropped() {
    const world = await browser();
    assert.equal(await world.cache().putList(LIST, { rows: 'not a list' }, '', null), true);
    assert.equal((await readIndex(world.offlineTab())).source, 'unavailable');
    await settle();
    assert.equal(await world.cache().getList(LIST), null, 'the fallback path dropped the list');

    assert.equal(await world.cache().putList(LIST, { rows: 'not a list' }, '', null), true);
    const tab = world.offlineTab();
    tab.noteRequestFailure();
    assert.equal((await readIndex(tab, { preferCacheWhenOffline: true })).source, 'unavailable');
    await settle();
    assert.equal(await world.cache().getList(LIST), null, 'the offline fast path dropped the list');

    assert.equal(await world.cache().putList(LIST, { rows: 'not a list' }, '', null), true);
    world.server.routes[LIST_PATH] = [200, [{ id: CONCEPT }]];
    const back = world.fastTab();
    back.noteRequestFailure();
    assert.equal((await readIndex(back, { preferCacheWhenOffline: true })).source, 'server');
    await settle();
    assert.deepEqual((await readIndex(world.offlineTab())).value, [{ id: CONCEPT }],
        'the answer of a list read begun after the drop is cached');
}

async function aServerAbsenceDropsTheCachedList() {
    const world = await browser();
    world.server.routes[LIST_PATH] = [200, [{ id: CONCEPT }]];
    await readIndex(world.fastTab());
    await settle();
    assert.equal((await readIndex(world.offlineTab())).source, 'cache');
    delete world.server.routes[LIST_PATH];
    assert.equal((await readIndex(world.fastTab())).value, null);
    await settle();
    assert.equal((await readIndex(world.offlineTab())).source, 'unavailable');
}

/** A cache whose next `count` units run `before` just ahead of their commit. */
function interleaved(store, count, before) {
    const unit = store.unit;
    let left = count;
    store.unit = () => {
        const u = unit();
        const commit = u.commit;
        u.commit = async () => {
            if (left > 0) {
                left -= 1;
                await before();
            }
            return commit();
        };
        return u;
    };
    return store;
}

async function anOlderAnswerPublishedDuringTheDropIsDroppedToo() {
    const world = await browser();
    world.server.routes[PATH] = [200, concept('Old')];
    const slow = readConcept(world.slowTab());
    await settle();
    delete world.server.routes[PATH];
    /* The older answer lands between the drop's read and its commit. */
    const store = interleaved(world.cache(), 1, () => world.release());
    assert.equal((await readConcept(world.fastTab(store))).value, null);
    assert.equal((await slow).value.name, 'Old', 'the older answer still reaches its reader');
    await settle();
    assert.equal((await readConcept(world.offlineTab())).source, 'unavailable',
        'a fresh tab does not serve the Concept the server no longer holds');
    assert.equal(await world.cache().getEntity('concept', CONCEPT), null, 'the cached copy is gone');
}

async function aNewerValueWrittenDuringTheDropStays() {
    const world = await browser();
    world.server.routes[PATH] = [200, concept('Old')];
    await readConcept(world.fastTab());
    await settle();
    delete world.server.routes[PATH];
    const link = world.switchTab(interleaved(world.cache(), 1, async () => {
        await readConcept(world.fastTab());
        world.server.routes[PATH] = [200, concept('Again')];
        await readConcept(world.fastTab());
        await settle();
    }));
    assert.equal((await readConcept(link.runtime)).value, null);
    await settle();
    link.offline = true;
    assert.equal((await readConcept(link.runtime)).value.name, 'Again',
        'a value read after the 404 began survives the retried drop');
}

async function aDropThatNeverCommitsLeavesTheValueUnservable() {
    const world = await browser();
    world.server.routes[PATH] = [200, concept('Old')];
    await readConcept(world.fastTab());
    await settle();
    delete world.server.routes[PATH];
    const store = world.cache();
    store.unit = () => ({ getEntity: async () => ({ value: concept('Old'), readClock: 0 }),
        getList: async () => null, deleteEntity: async () => true, deleteList: async () => true,
        commit: async () => 'failed', afterCommit() {} });
    const link = world.switchTab(store);
    assert.equal((await readConcept(link.runtime)).value, null);
    await settle();
    link.offline = true;
    assert.equal((await readConcept(link.runtime)).source, 'unavailable',
        'this tab does not serve a value it knows the server no longer holds');
    link.offline = false;
    world.server.routes[PATH] = [200, concept('Back')];
    assert.equal((await readConcept(link.runtime)).value.name, 'Back');
    await settle();
    link.offline = true;
    assert.equal((await readConcept(link.runtime)).value.name, 'Back', 'a later server read lifts the block');
}

async function anOlderListPublishedDuringTheDropIsDroppedToo() {
    const world = await browser();
    world.server.routes[LIST_PATH] = [200, [{ id: CONCEPT }]];
    const slow = readIndex(world.slowTab());
    await settle();
    delete world.server.routes[LIST_PATH];
    const store = interleaved(world.cache(), 1, () => world.release());
    assert.equal((await readIndex(world.fastTab(store))).value, null);
    await slow;
    await settle();
    assert.equal((await readIndex(world.offlineTab())).source, 'unavailable',
        'a fresh tab does not serve the list the server no longer holds');
}

async function main() {
    await aServerAbsenceDropsTheCachedEntity();
    await anAnswerBegunBeforeTheAbsenceCannotRestoreIt();
    await aNewerValueOutlivesAnOlder404();
    await aValueWrittenDuringTheShapeDropStays();
    await aReadAfterTheDropIsCachedAgain();
    await aMalformedCachedEntityIsDroppedOnFallback();
    await aMalformedCachedEntityIsDroppedOnTheOfflineFastPath();
    await aWellFormedCachedEntityIsStillServed();
    await aMalformedCachedListIsDropped();
    await aServerAbsenceDropsTheCachedList();
    await anOlderAnswerPublishedDuringTheDropIsDroppedToo();
    await aNewerValueWrittenDuringTheDropStays();
    await aDropThatNeverCommitsLeavesTheValueUnservable();
    await anOlderListPublishedDuringTheDropIsDroppedToo();
    console.log('All ' + checks + ' cache acceptance checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
