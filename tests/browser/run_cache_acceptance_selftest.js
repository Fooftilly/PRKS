'use strict';
/* The offline runtime alone decides whether a cached value may be served.
 * A server 404 drops the cached copy of what it read, unless that copy was
 * read or written after the 404 arrived. A cached value that fails the
 * read's shape check is never served and is dropped. Real offline store,
 * shared by tabs. */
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
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };
/* The runtime's 1 s cache deadline, counted in turns of the event loop: later
 * than two `settle()` calls, so only a cache that never answers reaches it. */
const CACHE_DEADLINE_MS = 1000;
const DEADLINE_TURNS = 120;
const turns = async count => { for (let i = 0; i < count; i += 1) await tick(); };
const setTimer = (fn, ms) => {
    if (ms !== CACHE_DEADLINE_MS) return setTimeout(fn, ms);
    const deadline = { cancelled: false };
    void turns(DEADLINE_TURNS).then(() => { if (!deadline.cancelled) fn(); });
    return deadline;
};
const clearTimer = timer => {
    if (timer && 'cancelled' in timer) timer.cancelled = true;
    else clearTimeout(timer);
};
/* A read still pending after three deadlines waits on the cache. */
const answered = promise => Promise.race([promise,
    turns(3 * DEADLINE_TURNS).then(() => ({ source: 'still waiting' }))]);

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
        prksRequest: request, setTimeout: setTimer, clearTimeout: clearTimer });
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
    /* Reaches the server only once the test releases it. */
    const queuedTab = () => tab(async path => {
        await new Promise(release => server.held.push(release));
        return answer(...route(path));
    });
    /* One page: online until `offline`; while `hold`, a request reads the
     * server at once and answers once the test releases it. */
    const pageTab = store => {
        const link = { offline: false, hold: false };
        link.runtime = tab(async path => {
            if (link.offline) throw new TypeError('Failed to fetch');
            const [status, body] = route(path);
            if (link.hold) await new Promise(release => server.held.push(release));
            return answer(status, body);
        }, store);
        return link;
    };
    const offlineTab = store => tab(async () => { throw new TypeError('Failed to fetch'); }, store);
    const release = async () => {
        server.held.splice(0).forEach(go => go());
        await settle();
    };
    return { server, cache, fastTab, switchTab, slowTab, queuedTab, pageTab, offlineTab, release };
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

/* The 404 and the write overlap: neither is proven newer, so the copy goes. */
async function aValueWrittenWhileThe404WasInFlightIsDropped() {
    const world = await browser();
    const slow = readConcept(world.slowTab());
    await settle();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, concept('Created'), '', null), true);
    await world.release();
    assert.equal((await slow).value, null, 'the 404 answers not-found');
    await settle();
    assert.equal((await readConcept(world.offlineTab())).source, 'unavailable',
        'a value written while the 404 was in flight is not served');
}

/* A read that starts later can still reach the server first: its start mark
 * does not order it after the 404. */
async function aLaterStartedReadIsNotProvenNewerThanThe404() {
    for (const [read, setRoute, unrelated] of [
        [readConcept, (world, body) => { world.server.routes[PATH] = body; }, cache => cache.putList('other', [], '', null)],
        [readIndex, (world, body) => { world.server.routes[LIST_PATH] = body; },
            cache => cache.putEntity('concept', 'C-2', { id: 'C-2', name: 'Other' }, '', null)],
    ]) {
        const world = await browser();
        const queued = read(world.queuedTab());
        await settle();
        assert.equal(await unrelated(world.cache()), true, 'an unrelated write moves the cache clock');
        setRoute(world, [200, read === readConcept ? concept('Old') : [{ id: CONCEPT }]]);
        assert.equal((await read(world.fastTab())).source, 'server');
        await settle();
        setRoute(world, undefined);
        await world.release();
        assert.equal((await queued).value, null, 'the queued read reaches the server last and answers 404');
        await settle();
        assert.equal((await read(world.offlineTab())).source, 'unavailable',
            'the copy read before the deletion is not served');
    }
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

/* The drop fails, so no tombstone orders the answers: the page refuses an
 * answer begun before the 404, and a read begun after it lifts the block. */
async function anOlderAnswerCannotLiftAFailedDrop() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const name = value => (list ? value[0].name : value.name);
        const world = await browser();
        world.server.routes[path] = [200, body('Old')];
        await read(world.fastTab());
        await settle();
        const store = world.cache();
        store.unit = () => ({ getEntity: async () => ({ value: concept('Old'), readClock: 0 }),
            getList: async () => ({ value: [{ id: CONCEPT, name: 'Old' }], readClock: 0 }),
            deleteEntity: async () => true, deleteList: async () => true,
            commit: async () => 'failed', afterCommit() {} });
        const page = world.pageTab(store);
        const separate = { requestPolicy: { dedupe: false } };
        world.server.routes[path] = [200, body('Stale')];
        page.hold = true;
        const older = read(page.runtime, separate);
        await settle();
        page.hold = false;
        delete world.server.routes[path];
        assert.equal((await read(page.runtime, separate)).value, null);
        await world.release();
        assert.equal(name((await older).value), 'Stale', 'the older answer still reaches its reader');
        await settle();
        page.offline = true;
        assert.equal((await read(page.runtime)).source, 'unavailable',
            (list ? 'list' : 'entity') + ': an answer begun before the 404 does not lift the block');
        const held = list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT);
        assert.equal(name(held.value), 'Old', 'and it is not written');
        page.offline = false;
        world.server.routes[path] = [200, body('Back')];
        assert.equal(name((await read(page.runtime)).value), 'Back');
        await settle();
        page.offline = true;
        assert.equal(name((await read(page.runtime)).value), 'Back', 'a read begun after the 404 lifts the block');
    }
}

/* A read this page began after the 404 is newer, even at the same cache
 * clock: the drop's retry keeps what it wrote. */
async function aSamePageReadDuringTheDropStays() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const name = value => (list ? value[0].name : value.name);
        const world = await browser();
        world.server.routes[path] = [200, body('Old')];
        await read(world.fastTab());
        await settle();
        const separate = { requestPolicy: { dedupe: false } };
        const page = world.pageTab(interleaved(world.cache(), 1, async () => {
            world.server.routes[path] = [200, body('Again')];
            assert.equal(name((await read(page.runtime, separate)).value), 'Again');
            await settle();
        }));
        delete world.server.routes[path];
        assert.equal((await read(page.runtime, separate)).value, null);
        await settle();
        page.offline = true;
        const offline = await read(page.runtime);
        assert.equal(offline.value && name(offline.value), 'Again',
            (list ? 'list' : 'entity') + ': the retried drop keeps a value this page read after the 404');
    }
}

/* Two 404s of one key: the first cleanup to finish leaves the block to the
 * later one. */
async function aLater404KeepsTheBlock() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const peek = runtime => (list ? runtime.peekList(LIST) : runtime.peekEntity('concept', CONCEPT));
        const label = list ? 'list: ' : 'entity: ';
        const world = await browser();
        world.server.routes[path] = [200, list ? [{ id: CONCEPT }] : concept('Old')];
        await read(world.fastTab());
        await settle();
        const store = world.cache();
        const clock = store.readClock;
        const held = [];
        let holding = false;
        store.readClock = () => (holding ? new Promise(resolve => held.push(() => resolve(clock()))) : clock());
        const page = world.pageTab(store);
        const separate = { requestPolicy: { dedupe: false } };
        delete world.server.routes[path];
        holding = true;
        assert.equal((await read(page.runtime, separate)).value, null);
        const first = held.length - 1;
        assert.equal((await read(page.runtime, separate)).value, null);
        holding = false;
        held[first]();
        await settle();
        assert.equal(await peek(page.runtime), null, label + 'the first cleanup does not lift the later 404\'s block');
        page.offline = true;
        assert.equal((await read(page.runtime)).source, 'unavailable', label + 'nor does the offline fallback serve it');
        held.splice(0).forEach(go => go());
        await settle();
        assert.equal(await peek(page.runtime), null, label + 'the later drop removes the copy');
        assert.equal((await read(page.runtime)).source, 'unavailable');
    }
}

/* Once the 404 is known, no reader in the page serves the copy, while the
 * deletion is pending or after it commits. */
async function aPending404DropBlocksEveryReader() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const peek = runtime => (list ? runtime.peekList(LIST) : runtime.peekEntity('concept', CONCEPT));
        const label = list ? 'list: ' : 'entity: ';
        const world = await browser();
        world.server.routes[path] = [200, list ? [{ id: CONCEPT }] : concept('Old')];
        await read(world.fastTab());
        await settle();
        const store = world.cache();
        const unit = store.unit;
        let open;
        const opened = new Promise(resolve => { open = resolve; });
        store.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = async () => { await opened; return commit(); };
            return u;
        };
        const page = world.pageTab(store);
        assert.notEqual(await peek(page.runtime), null, label + 'the copy is served before the 404');
        delete world.server.routes[path];
        const gone = read(page.runtime);
        await settle();
        assert.notEqual(list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT),
            null, label + 'the deletion has not committed');
        assert.equal(await peek(page.runtime), null, label + 'a peek does not serve it while the drop is pending');
        page.offline = true;
        assert.equal((await read(page.runtime)).source, 'unavailable', label + 'nor does the offline fallback');
        open();
        assert.equal((await gone).value, null);
        await settle();
        assert.equal(await peek(page.runtime), null, label + 'nor after the deletion commits');
        assert.equal((await read(page.runtime)).source, 'unavailable');
    }
}

/* A stalled cache must not hold back the server's not-found answer. */
async function aStalledCacheDoesNotHoldBackA404() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const world = await browser();
        world.server.routes[path] = [200, list ? [{ id: CONCEPT }] : concept('Old')];
        await read(world.fastTab());
        await settle();
        const store = world.cache();
        store.readClock = () => new Promise(() => {});
        const page = world.pageTab(store);
        delete world.server.routes[path];
        assert.equal((await read(page.runtime)).value, null,
            (list ? 'list' : 'entity') + ': the 404 answers although the cache clock never settles');
        page.offline = true;
        assert.equal((await read(page.runtime)).source, 'unavailable', 'and the key is not served here');
    }
}

/* A malformed copy is never served, so its cleanup must not hold back the
 * reader: a stalled deletion leaves the server read and the unavailable
 * answer to go on, and a valid value written meanwhile stays. */
async function aStalledShapeDropDoesNotHoldBackTheRead() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const label = list ? 'list: ' : 'entity: ';
        const world = await browser();
        const malformed = () => (list ? world.cache().putList(LIST, { rows: 'bad' }, '', null)
            : world.cache().putEntity('concept', CONCEPT, { id: CONCEPT }, '', null));
        assert.equal(await malformed(), true);
        const store = world.cache();
        const unit = store.unit;
        const stalled = [];
        store.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = () => new Promise(resolve => stalled.push(() => resolve(commit())));
            return u;
        };
        const fresh = list ? [{ id: CONCEPT, name: 'Fresh' }] : concept('Fresh');
        world.server.routes[path] = [200, fresh];
        const link = world.switchTab(store);
        link.runtime.noteRequestFailure();
        const fast = await answered(read(link.runtime, { preferCacheWhenOffline: true }));
        assert.equal(fast.source, 'server', label + 'the fast path reads the server while the drop stalls');
        await settle();
        stalled.splice(0).forEach(go => go());
        await settle();
        link.offline = true;
        const kept = await read(link.runtime);
        assert.deepEqual(kept.value, fresh, label + 'the stalled drop does not erase the value read meanwhile');

        assert.equal(await malformed(), true);
        const fallback = await answered(read(world.offlineTab(store)));
        assert.equal(fallback.source, 'unavailable', label + 'the fallback answers while the drop stalls');
        stalled.splice(0).forEach(go => go());
        await settle();
        assert.equal(list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT),
            null, label + 'the drop commits once the cache answers');
    }
}

/* A read that saw the server before the 404's cleanup failed and answers
 * after a fresh read: the fresh value stays, in this page and in another. */
async function aFreshReadKeepsTheAbsenceOrder() {
    for (const list of [false, true]) {
        for (const elsewhere of [false, true]) {
            const read = list ? readIndex : readConcept;
            const path = list ? LIST_PATH : PATH;
            const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
            const name = value => (list ? value[0].name : value.name);
            const label = (list ? 'list' : 'entity') + (elsewhere ? ' in another page: ' : ': ');
            const world = await browser();
            const store = world.cache();
            store.unit = () => ({ getEntity: async () => ({ value: concept('Stale'), readClock: 0 }),
                getList: async () => ({ value: [{ id: CONCEPT, name: 'Stale' }], readClock: 0 }),
                deleteEntity: async () => true, deleteList: async () => true,
                commit: async () => 'failed', afterCommit() {} });
            const page = world.pageTab(store);
            const other = elsewhere ? world.pageTab() : page;
            const separate = { requestPolicy: { dedupe: false } };
            page.hold = true;
            other.hold = true;
            const absent = read(page.runtime, separate);
            await settle();
            world.server.routes[path] = [200, body('Stale')];
            const older = read(other.runtime, separate);
            await settle();
            world.server.held.shift()();
            assert.equal((await absent).value, null);
            await settle();
            page.hold = false;
            world.server.routes[path] = [200, body('Fresh')];
            assert.equal(name((await read(page.runtime, separate)).value), 'Fresh');
            await settle();
            await world.release();
            assert.equal(name((await older).value), 'Stale', 'the older answer still reaches its reader');
            await settle();
            const held = list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT);
            assert.equal(name(held.value), 'Fresh', label + 'the older answer does not replace the fresh value');
            page.offline = true;
            assert.equal(name((await read(page.runtime)).value), 'Fresh', label + 'the fallback serves the fresh value');
        }
    }
}

/* A cleanup whose key a later write made servable again leaves it servable,
 * whether it fails on its last retry or long after. */
async function aCleanupThatLostTheKeyDoesNotBlockIt() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const name = value => (list ? value[0].name : value.name);
        const peek = runtime => (list ? runtime.peekList(LIST) : runtime.peekEntity('concept', CONCEPT));
        const put = (value, serverRead) => (list ? world.cache().putList(LIST, value, '', null, serverRead)
            : world.cache().putEntity('concept', CONCEPT, value, '', null, serverRead));
        const label = list ? 'list: ' : 'entity: ';
        const separate = { requestPolicy: { dedupe: false } };
        let world = await browser();
        world.server.routes[path] = [200, body('Old')];
        await read(world.fastTab());
        await settle();

        /* Each retry conflicts; a fresh read lands during the last one. */
        let store = world.cache();
        let unit = store.unit;
        let commits = 0;
        let page;
        store.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = async () => {
                commits += 1;
                if (commits < 4) {
                    await put(body('Old'), { start: null, cacheStart: 0 });
                } else if (commits === 4) {
                    world.server.routes[path] = [200, body('Fresh')];
                    assert.equal(name((await read(page.runtime, separate)).value), 'Fresh');
                }
                return commit();
            };
            return u;
        };
        page = world.pageTab(store);
        delete world.server.routes[path];
        assert.equal((await read(page.runtime, separate)).value, null);
        await settle();
        assert.equal(commits, 4, label + 'the drop ran out of retries');
        assert.notEqual(await peek(page.runtime), null, label + 'its failure does not block the fresh value');
        page.offline = true;
        assert.equal(name((await read(page.runtime)).value), 'Fresh', label + 'nor does the fallback refuse it');

        /* The cleanup fails after a fresh read replaced the 404. */
        for (const shape of [false, true]) {
            world = await browser();
            if (shape) {
                assert.equal(await put(list ? { rows: 'bad' } : { id: CONCEPT }), true);
            } else {
                world.server.routes[path] = [200, body('Old')];
                await read(world.fastTab());
                await settle();
            }
            store = world.cache();
            unit = store.unit;
            let fail;
            const failing = new Promise(resolve => { fail = resolve; });
            store.unit = () => {
                const u = unit();
                u.commit = async () => { await failing; return 'failed'; };
                return u;
            };
            page = world.pageTab(store);
            const which = label + (shape ? 'malformed copy: ' : '404: ');
            if (shape) {
                page.offline = true;
                assert.equal((await answered(read(page.runtime))).source, 'unavailable');
                page.offline = false;
            } else {
                delete world.server.routes[path];
                assert.equal((await answered(read(page.runtime, separate))).value, null);
            }
            world.server.routes[path] = [200, body('Fresh')];
            assert.equal(name((await read(page.runtime, separate)).value), 'Fresh');
            await settle();
            fail();
            await settle();
            assert.notEqual(await peek(page.runtime), null, which + 'a late failure does not block the fresh value');
            page.offline = true;
            assert.equal(name((await read(page.runtime)).value), 'Fresh', which + 'nor does the fallback refuse it');
        }
    }
}

/* Another tab writes a newer copy while the 404's drop waits; the drop keeps
 * it and fences it, so a third tab's answer begun before the 404 is refused. */
async function aKeptCopyFencesOlderAnswersInEveryTab() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const name = value => (list ? value[0].name : value.name);
        const label = list ? 'list: ' : 'entity: ';
        const separate = { requestPolicy: { dedupe: false } };
        const world = await browser();
        world.server.routes[path] = [200, body('Initial')];
        await read(world.fastTab());
        await settle();
        const other = world.pageTab();
        other.hold = true;
        world.server.routes[path] = [200, body('Stale')];
        const older = read(other.runtime, separate);
        await settle();
        const store = world.cache();
        const unit = store.unit;
        let resume;
        const paused = new Promise(resolve => { resume = resolve; });
        let first = true;
        store.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = async () => {
                if (first) {
                    first = false;
                    await paused;
                }
                return commit();
            };
            return u;
        };
        const page = world.pageTab(store);
        delete world.server.routes[path];
        const gone = read(page.runtime, separate);
        await settle();
        assert.equal(await world.cache().putEntity('concept', 'C-2', { id: 'C-2', name: 'Other' }, '', null), true);
        world.server.routes[path] = [200, body('Fresh')];
        assert.equal(name((await read(world.fastTab(), separate)).value), 'Fresh');
        await settle();
        resume();
        assert.equal((await gone).value, null);
        await settle();
        await world.release();
        assert.equal(name((await older).value), 'Stale', 'the older answer still reaches its reader');
        await settle();
        const held = list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT);
        assert.equal(name(held.value), 'Fresh', label + 'the older answer does not replace the kept copy');
        assert.equal(name((await read(world.offlineTab())).value), 'Fresh', label + 'a fresh tab serves the kept copy');
    }
}

/* A fresh value this page publishes while the drop's unit is still reading
 * is not deleted by that unit. */
async function aFreshValueBeforeTheDropReadsItStays() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const name = value => (list ? value[0].name : value.name);
        const label = list ? 'list: ' : 'entity: ';
        const separate = { requestPolicy: { dedupe: false } };
        const world = await browser();
        world.server.routes[path] = [200, body('Old')];
        await read(world.fastTab());
        await settle();
        const store = world.cache();
        const unit = store.unit;
        let lookUp;
        const looking = new Promise(resolve => { lookUp = resolve; });
        let first = true;
        store.unit = () => {
            const u = unit();
            for (const method of ['getEntity', 'getList']) {
                const get = u[method];
                u[method] = async (...args) => {
                    if (first) {
                        first = false;
                        await looking;
                    }
                    return get(...args);
                };
            }
            return u;
        };
        const page = world.pageTab(store);
        delete world.server.routes[path];
        const gone = read(page.runtime, separate);
        await settle();
        world.server.routes[path] = [200, body('Fresh')];
        assert.equal(name((await read(page.runtime, separate)).value), 'Fresh');
        await settle();
        lookUp();
        assert.equal((await gone).value, null);
        await settle();
        const held = list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT);
        assert.equal(held && name(held.value), 'Fresh', label + 'the drop does not delete the fresh value it read');
        page.offline = true;
        assert.equal(name((await read(page.runtime)).value), 'Fresh', label + 'and the fallback serves it');
    }
}

/* An older 404's cleanup that starts after a later 404's cleanup does not
 * take the key from it: the later cleanup retries its conflict and drops. */
async function anOlder404CleanupDoesNotTakeTheKey() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const peek = runtime => (list ? runtime.peekList(LIST) : runtime.peekEntity('concept', CONCEPT));
        const label = list ? 'list: ' : 'entity: ';
        const separate = { requestPolicy: { dedupe: false } };
        const world = await browser();
        world.server.routes[path] = [200, body('Old')];
        await read(world.fastTab());
        await settle();
        const other = world.pageTab();
        other.hold = true;
        const older = read(other.runtime, separate);
        await settle();
        const store = world.cache();
        const clock = store.readClock;
        const heldClocks = [];
        let holdClock = false;
        store.readClock = () => (holdClock ? new Promise(resolve => heldClocks.push(() => resolve(clock()))) : clock());
        const unit = store.unit;
        let resume;
        const paused = new Promise(resolve => { resume = resolve; });
        let pause = false;
        store.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = async () => {
                if (pause) {
                    pause = false;
                    await paused;
                }
                return commit();
            };
            return u;
        };
        const page = world.pageTab(store);
        delete world.server.routes[path];
        page.hold = true;
        const firstAbsent = read(page.runtime, separate);
        await settle();
        holdClock = true;
        world.server.held.pop()();
        await settle();
        holdClock = false;
        page.hold = false;
        assert.equal(heldClocks.length, 1, label + 'the first cleanup waits on the cache clock');
        pause = true;
        const laterAbsent = read(page.runtime, separate);
        await settle();
        heldClocks.splice(0).forEach(go => go());
        await settle();
        await world.release();
        await older;
        await settle();
        resume();
        assert.equal((await firstAbsent).value, null);
        assert.equal((await laterAbsent).value, null);
        await settle();
        assert.equal(list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT),
            null, label + 'the later cleanup drops the copy');
        assert.equal(await peek(page.runtime), null, label + 'peek does not serve it');
        page.offline = true;
        assert.equal((await read(page.runtime)).source, 'unavailable', label + 'nor does the fallback');
    }
}

/* A cache read begun before a 404 does not serve the copy the 404's drop
 * deleted, even once the block is lifted. */
async function aSnapshotReadBeforeTheBlockIsNotServed() {
    for (const list of [false, true]) {
        const read = list ? readIndex : readConcept;
        const path = list ? LIST_PATH : PATH;
        const body = name => (list ? [{ id: CONCEPT, name }] : concept(name));
        const peek = runtime => (list ? runtime.peekList(LIST) : runtime.peekEntity('concept', CONCEPT));
        const label = list ? 'list: ' : 'entity: ';
        const separate = { requestPolicy: { dedupe: false } };
        const world = await browser();
        world.server.routes[path] = [200, body('Old')];
        await read(world.fastTab());
        await settle();
        const store = world.cache();
        let holdGet = false;
        const heldGets = [];
        for (const method of ['getEntity', 'getList']) {
            const get = store[method];
            store[method] = async (...args) => {
                const got = await get(...args);
                if (holdGet) await new Promise(resolve => heldGets.push(resolve));
                return got;
            };
        }
        const page = world.pageTab(store);

        holdGet = true;
        const peeked = peek(page.runtime);
        await settle();
        holdGet = false;
        delete world.server.routes[path];
        assert.equal((await read(page.runtime, separate)).value, null);
        await settle();
        assert.equal(list ? await world.cache().getList(LIST) : await world.cache().getEntity('concept', CONCEPT),
            null, label + 'the drop committed');
        heldGets.splice(0).forEach(go => go());
        assert.equal(await peeked, null, label + 'a peek begun before the 404 does not serve the deleted copy');

        world.server.routes[path] = [200, body('Old')];
        await read(page.runtime, separate);
        await settle();
        holdGet = true;
        page.offline = true;
        const fallback = read(page.runtime, separate);
        await settle();
        holdGet = false;
        page.offline = false;
        delete world.server.routes[path];
        assert.equal((await read(page.runtime, separate)).value, null);
        await settle();
        heldGets.splice(0).forEach(go => go());
        assert.equal((await fallback).source, 'unavailable',
            label + 'nor does a fallback read begun before the 404');
    }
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
    await aValueWrittenWhileThe404WasInFlightIsDropped();
    await aLaterStartedReadIsNotProvenNewerThanThe404();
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
    await anOlderAnswerCannotLiftAFailedDrop();
    await aStalledCacheDoesNotHoldBackA404();
    await aPending404DropBlocksEveryReader();
    await aSamePageReadDuringTheDropStays();
    await aLater404KeepsTheBlock();
    await aStalledShapeDropDoesNotHoldBackTheRead();
    await aFreshReadKeepsTheAbsenceOrder();
    await aCleanupThatLostTheKeyDoesNotBlockIt();
    await aKeptCopyFencesOlderAnswersInEveryTab();
    await aFreshValueBeforeTheDropReadsItStays();
    await anOlder404CleanupDoesNotTakeTheKey();
    await aSnapshotReadBeforeTheBlockIsNotServed();
    console.log('All ' + checks + ' cache acceptance checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
