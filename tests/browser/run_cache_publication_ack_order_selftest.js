'use strict';
/* #1675: tabs share one cache. A server read that one tab began before
 * another tab's ACK patched the cache never replaces that patch, for an
 * entity and for a list, whatever its read order. The operation retires,
 * and a fresh tab opened offline reads the acknowledged value. A read begun
 * after the patch still replaces it. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/work-notes-state.js');
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-open-state.js');
require('../../frontend/js/work-metadata-state.js');
const readOrder = require('./lib/read_order.js');

const WORK = 'W-1';
const RECENT = 'recent:index';
let uuidSequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++uuidSequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

function okResponse(body) {
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
}

/** One browser: a shared cache and a shared durable queue, and the server. */
async function browser() {
    const cacheDb = createFakeIndexedDBFactory({ ordered: true });
    const local = createPrksLocalStore({ dbName: 'prks-local-v2:test',
        indexedDB: createFakeIndexedDBFactory({ ordered: true }), uuid });
    readOrder.useQueue(local);
    await local.getOrCreateDeviceId();
    const server = { routes: {}, held: [] };
    /* A held answer is what the server returned when it was asked; the
     * test releases it later, as a slow network would. */
    server.hold = path => new Promise(release => {
        server.held.push({ path, body: JSON.parse(JSON.stringify(server.routes[path])), release });
    });
    const syncOrder = { readWatermark: local.readWatermark, operationOrder: local.operationOrder };
    const tab = (request) => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: cacheDb });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder, prksRequest: request });
        return { cache, offline };
    };
    /* A tab whose reads wait until the test releases them. */
    const slowTab = () => tab(async path => {
        const answer = await new Promise(resolve => {
            server.held.push({ path, body: JSON.parse(JSON.stringify(server.routes[path])), release: resolve });
        });
        return okResponse(answer);
    });
    const fastTab = () => tab(async path => okResponse(server.routes[path]));
    const offlineTab = () => tab(async () => { throw new TypeError('Failed to fetch'); });
    const release = async () => {
        server.held.splice(0).forEach(entry => entry.release(entry.body));
        await settle();
    };
    return { local, server, slowTab, fastTab, offlineTab, release, syncOrder };
}

/** Sends every queued operation; `answer(op)` is the server's ACK. */
async function drain(world, handlers, answer, reconcile) {
    const runtime = globalThis.createPrksSyncRuntime({
        store: world.local, online: () => true,
        handlers: Object.fromEntries(Object.entries(handlers).map(([name, handler]) =>
            [name, Object.assign({}, handler, { reconcile })])),
        request: async (_url, request) => okResponse(answer(JSON.parse(request.body))),
    });
    await runtime.wake();
    runtime.stop();
    return world.local.listOperations();
}

const workBody = (text, revision) => ({ id: WORK, title: 'Paper', text_content: text,
    research_note_revision: revision, private_notes: null, private_note_revision: 0 });

/* The #1675 reproduction: tab B holds an old Work answer; tab A saves the
 * note, reconciles the ACK and retires the operation; then B's answer
 * arrives. */
async function entityPatchSurvivesAnOlderRead() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    const a = world.fastTab();
    assert.equal((await a.offline.readThroughEntity('work', WORK, path)).value.text_content, 'A');
    await settle();
    assert.equal((await a.cache.getEntity('work', WORK)).value.text_content, 'A', 'the Work is cached');

    const b = world.slowTab();
    const reading = b.offline.readThroughEntity('work', WORK, path);
    await settle();
    assert.equal(world.server.held.length, 1, 'tab B has asked the server, and the answer is on its way');

    await world.local.saveWorkNote(WORK, 'SET_WORK_RESEARCH_NOTE', 'B', { value: 'A', revision: 1 });
    world.server.routes[path] = workBody('B', 2);
    const left = await drain(world, { SET_WORK_RESEARCH_NOTE: globalThis.prksNoteSyncHandler },
        op => ({ code: 'ACKNOWLEDGED', work_id: WORK, note_kind: 'work-research-note', changed: true,
            server_revision: 2, value_omitted: true, research_refs: {} }),
        (data, op) => a.offline.reconcileWorkNote(data, op));
    assert.deepEqual(left, [], 'the operation retires');
    assert.equal((await a.cache.getEntity('work', WORK)).value.text_content, 'B', 'the ACK patched the Work');

    await world.release();
    assert.equal((await reading).value.text_content, 'A', 'tab B still renders the answer it got');
    const held = await b.cache.getEntity('work', WORK);
    assert.equal(held.value.text_content, 'B', 'the older answer does not replace the patch');
    assert.equal(held.value.research_note_revision, 2, 'and the revision stays with its body');

    const fresh = world.offlineTab();
    const opened = await fresh.offline.readThroughEntity('work', WORK, path);
    assert.equal(opened.source, 'cache', 'a fresh tab opens the Work offline from the cache');
    assert.equal(opened.value.text_content, 'B', 'with the acknowledged body');

    /* A read begun after the patch is newer, and replaces it. */
    world.server.routes[path] = workBody('C', 3);
    await world.fastTab().offline.readThroughEntity('work', WORK, path);
    await settle();
    assert.equal((await a.cache.getEntity('work', WORK)).value.text_content, 'C', 'a newer read is accepted');
    assert.equal((await world.offlineTab().offline.readThroughEntity('work', WORK, path)).value.text_content, 'C');
}

/* The older read can hold any queue watermark: it may begin after the
 * operation was claimed and still be answered before the server committed
 * it. The cache refuses it in both cases. */
async function refusalDoesNotDependOnReadOrder() {
    for (const claimedFirst of [false, true]) {
        const world = await browser();
        const path = '/api/works/' + WORK;
        world.server.routes[path] = workBody('A', 1);
        const a = world.fastTab();
        await a.offline.readThroughEntity('work', WORK, path);
        await settle();
        const opId = (await world.local.saveWorkNote(WORK, 'SET_WORK_RESEARCH_NOTE', 'B',
            { value: 'A', revision: 1 })).op_id;
        if (claimedFirst) {
            await world.local.claimOperation(opId);
            await a.offline.readThroughEntity('work', WORK, path);
            await settle();
        }
        const b = world.slowTab();
        const reading = b.offline.readThroughEntity('work', WORK, path);
        await settle();
        const op = (await world.local.listOperations()).find(row => row.op_id === opId);
        assert.equal(await a.offline.reconcileWorkNote({ code: 'ACKNOWLEDGED', work_id: WORK,
            note_kind: 'work-research-note', changed: true, server_revision: 2, value_omitted: true,
            research_refs: {} }, op), true);
        await world.release();
        await reading;
        assert.equal((await b.cache.getEntity('work', WORK)).value.text_content, 'B',
            claimedFirst ? 'a read begun after the claim' : 'a read begun before the claim');
    }
}

const recentRow = (id, at) => ({ id, title: id, status: 'Not Started', doc_type: 'pdf', last_opened_at: at });

/* The same for a list: an open's ACK patches Recent, then an older Recent
 * answer from another tab arrives. */
async function listPatchSurvivesAnOlderRead() {
    const world = await browser();
    const path = '/api/works/recent';
    world.server.routes[path] = [recentRow('W-OLD', '2026-01-01 09:00:00.000')];
    const a = world.fastTab();
    const validate = rows => Array.isArray(rows);
    await a.offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    await settle();
    assert.equal((await a.cache.getList(RECENT)).value.length, 1, 'Recent is cached');

    const b = world.slowTab();
    const reading = b.offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    await settle();
    assert.equal(world.server.held.length, 1);

    const at = '2026-01-01 10:00:00.000';
    await world.local.recordWorkOpened(WORK, new Date().toISOString(), {});
    world.server.routes[path] = [recentRow(WORK, at), recentRow('W-OLD', '2026-01-01 09:00:00.000')];
    const left = await drain(world, { MARK_WORK_OPENED: globalThis.prksWorkOpenSyncHandler },
        op => ({ code: 'ACKNOWLEDGED', work_id: op.entity_id, changed: true,
            effective_opened_at: at, recent_item: recentRow(WORK, at) }),
        (data, op) => a.offline.reconcileRecentOpen(data, op));
    assert.deepEqual(left, [], 'the operation retires');
    assert.deepEqual((await a.cache.getList(RECENT)).value.map(row => row.id), [WORK, 'W-OLD']);

    await world.release();
    await reading;
    assert.deepEqual((await b.cache.getList(RECENT)).value.map(row => row.id), [WORK, 'W-OLD'],
        'the older answer does not replace the patched list');
    const opened = await world.offlineTab().offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    assert.equal(opened.source, 'cache');
    assert.deepEqual(opened.value.map(row => row.id), [WORK, 'W-OLD'], 'a fresh offline tab reads the open');

    world.server.routes[path] = [recentRow('W-NEW', '2026-01-01 11:00:00.000')];
    await world.fastTab().offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    await settle();
    assert.deepEqual((await a.cache.getList(RECENT)).value.map(row => row.id), ['W-NEW'], 'a newer read is accepted');
}

/* A deletion and a kind sweep fence a key as a patch does, and so does
 * clearing the cache. */
async function deletionsFenceOlderReads() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    for (const drop of [
        cache => cache.deleteEntity('work', WORK),
        cache => cache.deleteEntitiesByKind('work'),
        cache => cache.clearAll(),
    ]) {
        const a = world.fastTab();
        await a.offline.readThroughEntity('work', WORK, path);
        await settle();
        const b = world.slowTab();
        const reading = b.offline.readThroughEntity('work', WORK, path);
        await settle();
        assert.equal(await drop(a.cache), true);
        await world.release();
        await reading;
        assert.equal(await b.cache.getEntity('work', WORK), null, String(drop));
        assert.equal((await world.offlineTab().offline.readThroughEntity('work', WORK, path)).source,
            'unavailable', 'a fresh offline tab finds nothing stale');
        await world.fastTab().offline.readThroughEntity('work', WORK, path);
        await settle();
        assert.ok(await b.cache.getEntity('work', WORK), 'a read begun after the deletion fills the key again');
    }
}

/* A caller that joins a request another caller started takes that caller's
 * mark: its own would be later than the request. */
async function joinedReadTakesTheStartersMark() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    const a = world.fastTab();
    await a.offline.readThroughEntity('work', WORK, path);
    await settle();
    const started = await a.offline.readMark();
    await a.cache.putEntity('work', WORK, workBody('B', 2), '', null);
    const joined = await a.offline.readMark();
    assert.ok(joined.cacheStart > started.cacheStart, 'the patch moved the cache clock');
    const shared = new WeakMap();
    globalThis.prksResponseIsShared = response => shared.has(response);
    globalThis.prksSharedResponseStart = response => shared.get(response);
    try {
        const joiner = createPrksOfflineRuntime({ store: a.cache, window: null, syncOrder: world.syncOrder,
            prksRequest: async () => {
                const response = okResponse(workBody('A', 1));
                shared.set(response, started);
                return response;
            } });
        await joiner.readThroughEntity('work', WORK, path);
        await settle();
        assert.equal((await a.cache.getEntity('work', WORK)).value.text_content, 'B',
            'the answer of a request begun before the patch is refused');
    } finally {
        delete globalThis.prksResponseIsShared;
        delete globalThis.prksSharedResponseStart;
    }
}

/* A list read sent right after this tab began a domain sweep is newer than
 * the sweep. Its answer is cached once the sweep commits. A sweep begun
 * after the read still refuses it. */
async function aReadAfterThisTabsSweepIsCached() {
    const world = await browser();
    const path = '/api/works/recent';
    const validate = rows => Array.isArray(rows);
    world.server.routes[path] = [recentRow('W-OLD', '2026-01-01 09:00:00.000')];
    const a = world.fastTab();
    await a.offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    await settle();
    world.server.routes[path] = [recentRow('W-NEW', '2026-01-01 10:00:00.000')];
    a.offline.markDomainChanged('recent', { listKeys: [RECENT] });
    assert.equal((await a.offline.readThroughList(RECENT, path, { domain: 'recent', validate })).source, 'server');
    await settle();
    assert.deepEqual(((await a.cache.getList(RECENT)) || { value: [] }).value.map(row => row.id), ['W-NEW'],
        'the answer of a read sent after the sweep began is cached');
    const opened = await world.offlineTab().offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    assert.deepEqual(opened.value && opened.value.map(row => row.id), ['W-NEW'], 'a fresh offline tab reads it');

    const b = world.slowTab();
    const reading = b.offline.readThroughList(RECENT, path, { domain: 'recent', validate });
    await settle();
    a.offline.markDomainChanged('recent', { listKeys: [RECENT] });
    await settle();
    await world.release();
    await reading;
    assert.equal(await a.cache.getList(RECENT), null, 'a sweep begun after the read still refuses it');
}

/* "Use server" drops a Work and reads it again at once. The read is newer
 * than the drop, so its answer is cached once the drop commits. A drop made
 * after the read began still refuses it. */
async function aReadAfterThisTabsEntityDropIsCached() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    const a = world.fastTab();
    await a.offline.readThroughEntity('work', WORK, path);
    await settle();
    world.server.routes[path] = workBody('B', 2);
    a.offline.markEntityChanged('work', WORK);
    assert.equal((await a.offline.readThroughEntity('work', WORK, path)).source, 'server');
    await settle();
    assert.equal(((await a.cache.getEntity('work', WORK)) || { value: {} }).value.text_content, 'B',
        'the answer of a read sent after the drop is cached');

    const b = world.slowTab();
    const reading = b.offline.readThroughEntity('work', WORK, path);
    await settle();
    a.offline.markEntityChanged('work', WORK);
    await settle();
    await world.release();
    await reading;
    assert.equal(await a.cache.getEntity('work', WORK), null, 'a drop made after the read still refuses it');
}

/* Every sweep or drop begun before a read is older than it, however many
 * there are. */
async function aReadAfterSeveralOfThisTabsSweepsIsCached() {
    const world = await browser();
    const listPath = '/api/works/recent';
    const validate = rows => Array.isArray(rows);
    world.server.routes[listPath] = [recentRow('W-NEW', '2026-01-01 10:00:00.000')];
    const a = world.fastTab();
    a.offline.markDomainChanged('recent', { listKeys: [RECENT] });
    a.offline.markDomainChanged('recent', { listKeys: [RECENT] });
    await a.offline.readThroughList(RECENT, listPath, { domain: 'recent', validate });
    await settle();
    assert.deepEqual(((await a.cache.getList(RECENT)) || { value: [] }).value.map(row => row.id), ['W-NEW'],
        'a read sent after two sweeps of its list is cached');

    /* An entity answer publishes only once its domain is unblocked: hold it
     * until both sweeps commit. */
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('B', 2);
    const b = world.slowTab();
    b.offline.markDomainChanged('works', { entityKinds: ['work'] });
    b.offline.markDomainChanged('works', { entityKinds: ['work'] });
    const reading = b.offline.readThroughEntity('work', WORK, path, { domain: 'works' });
    await settle();
    await world.release();
    await reading;
    await settle();
    assert.equal(((await a.cache.getEntity('work', WORK)) || { value: {} }).value.text_content, 'B',
        'a read sent after two sweeps of its kind is cached');

    world.server.routes[path] = workBody('C', 3);
    a.offline.markEntityChanged('work', WORK);
    a.offline.markEntityChanged('work', WORK);
    await a.offline.readThroughEntity('work', WORK, path);
    await settle();
    assert.equal(((await a.cache.getEntity('work', WORK)) || { value: {} }).value.text_content, 'C',
        'a read sent after two drops of its Work is cached');
}

/* A drop of one Work and a sweep of all Works both precede a read. The
 * read is newer than both, so its answer is cached. */
async function aReadAfterADropAndASweepIsCached() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    const a = world.fastTab();
    await a.offline.readThroughEntity('work', WORK, path);
    await settle();
    world.server.routes[path] = workBody('B', 2);
    const b = world.slowTab();
    b.offline.markEntityChanged('work', WORK);
    b.offline.markDomainChanged('works', { entityKinds: ['work'] });
    const reading = b.offline.readThroughEntity('work', WORK, path, { domain: 'works' });
    await settle();
    await world.release();
    await reading;
    await settle();
    assert.equal(((await a.cache.getEntity('work', WORK)) || { value: {} }).value.text_content, 'B',
        'the answer is cached');
    const opened = await world.offlineTab().offline.readThroughEntity('work', WORK, path,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(opened && opened.value.text_content, 'B', 'a fresh offline tab reads it');
}

/* Tab B sweeps the Works and reads Work P while the sweep waits. Before it
 * commits, tab A writes one Work. A write to another Work Q does not make
 * B's answer for P older: P is cached. A write to P does: P is refused. */
async function aSweptWriteFencesOnlyItsOwnWork() {
    for (const [written, cached] of [['W-Q', true], [WORK, false]]) {
        const world = await browser();
        const path = '/api/works/' + WORK;
        world.server.routes[path] = workBody('A', 1);
        const a = world.fastTab();
        const b = world.slowTab();
        let open = null;
        const sweep = b.cache.deleteEntitiesByKind;
        b.cache.deleteEntitiesByKind = (kind, id) => new Promise(resolve => { open = resolve; })
            .then(() => sweep(kind, id));
        b.offline.markDomainChanged('works', { entityKinds: ['work'] });
        const reading = b.offline.readThroughEntity('work', WORK, path, { domain: 'works' });
        await settle();
        assert.equal(await a.cache.putEntity('work', written, { id: written, title: 'ack' }, '', null), true);
        open();
        await settle();
        await world.release();
        await reading;
        await settle();
        const held = await a.cache.getEntity('work', WORK);
        assert.equal(held ? held.value.text_content : null, cached ? 'A' : null,
            cached ? 'a write to another Work does not refuse the answer' : 'a write to this Work refuses it');
        const opened = await world.offlineTab().offline.readThroughEntity('work', WORK, path,
            { preferCacheWhenOffline: true }).catch(() => null);
        assert.equal(!!opened && opened.source === 'cache', cached, 'a fresh offline tab agrees');
    }
}

/* Tab B sweeps the Works twice and reads a Work; both sweeps are still
 * pending when the read begins. Between the two sweeps, tab A writes the
 * Work; the second sweep deletes it. B's answer is older than A's write and
 * MUST NOT be cached. */
async function aWriteBetweenTwoSweepsStillRefusesAnOlderRead() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    const a = world.fastTab();
    const b = world.slowTab();
    const gates = [];
    const sweep = b.cache.deleteEntitiesByKind;
    b.cache.deleteEntitiesByKind = (kind, id) => new Promise(open => gates.push(open))
        .then(() => sweep(kind, id));
    b.offline.markDomainChanged('works', { entityKinds: ['work'] });
    b.offline.markDomainChanged('works', { entityKinds: ['work'] });
    const reading = b.offline.readThroughEntity('work', WORK, path, { domain: 'works' });
    await settle();
    assert.equal(gates.length, 2, 'both sweeps wait');
    gates[0]();
    await settle();
    assert.equal(await a.cache.putEntity('work', WORK, workBody('B', 2), '', null), true);
    gates[1]();
    await settle();
    assert.equal(await a.cache.getEntity('work', WORK), null, 'the second sweep deleted the write');
    await world.release();
    await reading;
    await settle();
    assert.equal(await a.cache.getEntity('work', WORK), null, 'the older answer is refused');
    const opened = await world.offlineTab().offline.readThroughEntity('work', WORK, path,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.notEqual(opened && opened.source, 'cache', 'a fresh offline tab does not read the older answer');
}

/* A Work refresh after a mutation is a server read too. Tab A's refresh
 * began first and answers revision 1; tab B's later read answers revision
 * 2. Whichever order they store in, the cache keeps revision 2. */
async function aWorkRefreshIsAServerRead() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    world.server.routes[path] = workBody('A', 1);
    const a = world.fastTab();
    const token = a.offline.markEntityChanged('work', WORK);
    await settle();
    const refreshMark = await a.offline.readMark();
    const refreshed = workBody('A', 1);
    world.server.routes[path] = workBody('B', 2);
    const b = world.slowTab();
    const reading = b.offline.readThroughEntity('work', WORK, path);
    await settle();
    assert.equal(await a.offline.cacheServerEntityIfCurrent('work', WORK, refreshed, token, refreshMark), true);
    await world.release();
    assert.equal((await reading).value.research_note_revision, 2);
    await settle();
    assert.equal((await a.cache.getEntity('work', WORK)).value.research_note_revision, 2,
        'the later read is stored');
    const opened = await world.offlineTab().offline.readThroughEntity('work', WORK, path,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(opened && opened.value.research_note_revision, 2, 'a fresh offline tab reads revision 2');
}

/* A Work refresh marked while this tab still drops the Work is newer than
 * the drop. Its answer is cached once the drop commits. */
async function aRefreshBegunDuringItsDropIsCached() {
    const world = await browser();
    const a = world.fastTab();
    assert.equal(await a.cache.putEntity('work', WORK, workBody('A', 1), '', null), true);
    const token = a.offline.markEntityChanged('work', WORK);
    const mark = await a.offline.readMark({ kind: 'work', id: WORK, token });
    assert.equal(await a.offline.cacheServerEntityIfCurrent('work', WORK, workBody('B', 2), token, mark), true);
    await settle();
    assert.equal((await a.cache.getEntity('work', WORK)).value.text_content, 'B', 'the refresh is stored');
    const opened = await world.offlineTab().offline.readThroughEntity('work', WORK, '/api/works/' + WORK,
        { preferCacheWhenOffline: true }).catch(() => null);
    assert.equal(opened && opened.value.text_content, 'B', 'a fresh offline tab reads the refresh');
    const later = a.offline.markEntityChanged('work', WORK);
    assert.equal(await a.offline.cacheServerEntityIfCurrent('work', WORK, workBody('C', 3), later, mark), false,
        'a drop begun after the mark still refuses it');
}

/* A drop that could not delete the Work leaves its old body, fenced, in the
 * cache. A later answer whose request start is unknown is refused there, so
 * this tab MUST keep the Work hidden: the cache still holds the old body. */
async function aRefusedReadKeepsTheDropHidden() {
    const world = await browser();
    const path = '/api/works/' + WORK;
    const a = world.fastTab();
    assert.equal(await a.cache.putEntity('work', WORK, workBody('A', 1), '', null), true);
    const deleteEntity = a.cache.deleteEntity;
    a.cache.deleteEntity = async () => false;
    const token = a.offline.markEntityChanged('work', WORK);
    await settle();
    a.cache.deleteEntity = deleteEntity;
    assert.equal(await a.offline.cacheServerEntityIfCurrent('work', WORK, workBody('B', 2), token, null), false,
        'the answer is refused');
    assert.equal((await a.cache.getEntity('work', WORK)).value.text_content, 'A');
    a.offline.noteRequestFailure();
    const read = await a.offline.readThroughEntity('work', WORK, path, { preferCacheWhenOffline: true })
        .catch(() => null);
    assert.notEqual(read && read.source, 'cache', 'the old body is not served offline');
}

/* An existence probe sends an unmarked GET. A read of the same record that
 * starts while the probe is in flight MUST NOT join it: the answer of a
 * request with no known start is refused on a fenced key, here a deletion. */
async function aReadDoesNotJoinAnUnmarkedRequest() {
    const coordinatorApi = require('../../frontend/js/request-coordinator.js');
    const path = '/api/works/' + WORK;
    const held = [];
    const coordinator = coordinatorApi.createPrksRequestCoordinator({ origin: 'http://127.0.0.1',
        sleep: async () => {}, random: () => 0.5, setTimeout: () => 0, clearTimeout: () => {},
        fetchImpl: () => new Promise(resolve => {
            held.push(() => resolve(new Response(JSON.stringify(workBody('B', 2)),
                { status: 200, headers: { 'Content-Type': 'application/json' } })));
        }) });
    globalThis.prksResponseIsShared = coordinatorApi.prksResponseIsShared;
    globalThis.prksSharedResponseStart = coordinatorApi.prksSharedResponseStart;
    try {
        const world = await browser();
        const indexedDB = createFakeIndexedDBFactory({ ordered: true });
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: world.syncOrder,
            prksRequest: (url, init, policy) => coordinator.prksRequest(url, init, policy) });
        assert.equal(await cache.putEntity('work', WORK, workBody('A', 1), '', null), true);
        assert.equal(await cache.deleteEntity('work', WORK), true);
        const probe = coordinator.prksRequest(path);
        await settle();
        const reading = offline.readThroughEntity('work', WORK, path);
        await settle();
        held.splice(0).forEach(answer => answer());
        assert.equal((await probe).status, 200);
        assert.equal((await reading).value.text_content, 'B');
        await settle();
        assert.equal(coordinator.snapshot().counts.dedupeJoins, 0, 'the read sends its own request');
        assert.equal((await cache.getEntity('work', WORK)).value.text_content, 'B', 'the answer is cached');
        const reopened = createPrksOfflineRuntime({ store: createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
            indexedDB }), window: null, prksRequest: async () => { throw new TypeError('Failed to fetch'); } });
        assert.equal((await reopened.readThroughEntity('work', WORK, path)).source, 'cache',
            'a fresh offline tab reads the record');
    } finally {
        delete globalThis.prksResponseIsShared;
        delete globalThis.prksSharedResponseStart;
    }
}

/* A Work refresh that does not cache still names this tab's pending drop of
 * the Work: a cacheable read that joins its GET takes its mark. */
async function aReadJoinedToARefreshDuringItsDropIsCached() {
    const coordinatorApi = require('../../frontend/js/request-coordinator.js');
    const { loadFrontendFunctions } = require('./lib/top_level_function.js');
    const path = '/api/works/' + WORK;
    const held = [];
    let body = workBody('B', 2);
    const coordinator = coordinatorApi.createPrksRequestCoordinator({ origin: 'http://127.0.0.1',
        sleep: async () => {}, random: () => 0.5, setTimeout: () => 0, clearTimeout: () => {},
        fetchImpl: () => new Promise(resolve => {
            held.push(() => resolve(new Response(JSON.stringify(body),
                { status: 200, headers: { 'Content-Type': 'application/json' } })));
        }) });
    const world = await browser();
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    const cache = createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB });
    const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: world.syncOrder,
        prksRequest: (url, init, policy) => coordinator.prksRequest(url, init, policy) });
    const globals = {
        prksRequest: (url, init, policy) => coordinator.prksRequest(url, init, policy),
        prksResponseIsShared: coordinatorApi.prksResponseIsShared,
        prksSharedResponseStart: coordinatorApi.prksSharedResponseStart,
        prksOfflineReadMark: entity => offline.readMark(entity),
        prksOfflineEntityGeneration: (kind, id) => offline.currentEntityGeneration(kind, id),
        prksOfflineCacheEntityIfCurrent: (kind, id, value, token, mark) =>
            offline.cacheServerEntityIfCurrent(kind, id, value, token, mark),
        prksApiErrorOwner: () => null, prksApiSignal: () => undefined, prksAbortFallback: () => false,
        prksSetApiError: () => {}, prksReportApiClientError: () => {},
        prksParseJsonResponse: async response => response.json(),
    };
    Object.assign(globalThis, globals);
    try {
        loadFrontendFunctions('js/api.js', ['fetchWorkDetails']);
        assert.equal(await cache.putEntity('work', WORK, workBody('A', 1), '', null), true);
        offline.markEntityChanged('work', WORK);
        const refresh = globalThis.fetchWorkDetails(WORK);
        await settle();
        const reading = offline.readThroughEntity('work', WORK, path);
        await settle();
        held.splice(0).forEach(answer => answer());
        assert.equal((await refresh).text_content, 'B');
        assert.equal((await reading).value.text_content, 'B');
        await settle();
        assert.equal(coordinator.snapshot().counts.dedupeJoins, 1, 'the read joins the refresh');
        assert.equal((await cache.getEntity('work', WORK)).value.text_content, 'B', 'the answer is cached');
        const reopened = createPrksOfflineRuntime({ store: createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
            indexedDB }), window: null, prksRequest: async () => { throw new TypeError('Failed to fetch'); } });
        assert.equal((await reopened.readThroughEntity('work', WORK, path)).source, 'cache',
            'a fresh offline tab reads the Work');

        body = workBody('C', 3);
        const coherenceToken = offline.markEntityChanged('work', WORK);
        const own = globalThis.fetchWorkDetails(WORK, { coherenceToken });
        await settle();
        held.splice(0).forEach(answer => answer());
        assert.equal((await own).text_content, 'C');
        await settle();
        assert.equal((await cache.getEntity('work', WORK))?.value.text_content, 'C',
            'a refresh after a change is cached with its own mark');
    } finally {
        for (const name of Object.keys(globals).concat('fetchWorkDetails')) delete globalThis[name];
    }
}

/* A changed status makes the counts of every Folder wrong. An answer with the
 * old counts, which another tab asked for before, never brings them back, also
 * when the cache holds no list, or one without counts. */
async function oldStatusCountsStayAway() {
    const path = '/api/folders';
    const row = { id: 'F1', title: 'One' };
    for (const held of [null, [row]]) {
        const world = await browser();
        world.server.routes[path] = [Object.assign({ status_counts: { Planned: 1 } }, row)];
        const a = world.fastTab();
        if (held) await a.cache.putList('folders:index', held, '');
        const b = world.slowTab();
        const reading = b.offline.readThroughList('folders:index', path);
        await settle();
        assert.equal(world.server.held.length, 1);
        assert.equal(await a.offline.reconcileWorkField({ code: 'ACKNOWLEDGED', work_id: WORK,
            field: 'status', value: 'Completed', server_revision: 2, changed: true }, null), true);
        await world.release();
        await reading;
        const now = await b.cache.getList('folders:index');
        assert.deepEqual(now ? now.value : null, held);
    }
}

async function main() {
    await oldStatusCountsStayAway();
    await entityPatchSurvivesAnOlderRead();
    await refusalDoesNotDependOnReadOrder();
    await listPatchSurvivesAnOlderRead();
    await deletionsFenceOlderReads();
    await joinedReadTakesTheStartersMark();
    await aReadAfterThisTabsSweepIsCached();
    await aReadAfterThisTabsEntityDropIsCached();
    await aReadAfterSeveralOfThisTabsSweepsIsCached();
    await aWriteBetweenTwoSweepsStillRefusesAnOlderRead();
    await aReadAfterADropAndASweepIsCached();
    await aSweptWriteFencesOnlyItsOwnWork();
    await aWorkRefreshIsAServerRead();
    await aRefreshBegunDuringItsDropIsCached();
    await aRefusedReadKeepsTheDropHidden();
    await aReadDoesNotJoinAnUnmarkedRequest();
    await aReadJoinedToARefreshDuringItsDropIsCached();
    console.log('All ' + checks + ' cache publication ACK ordering checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
