'use strict';
/* A workspace route's record is missing only when the server answers 404.
 * The check reads through the offline runtime, so that 404 also drops the
 * cached record under the runtime's absence rules. Real api.js probe, real
 * offline runtime and store. */
require('./lib/virtual_time.js').installVirtualTime();
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const rootDir = path.join(__dirname, '..', '..');
require(path.join(rootDir, 'frontend/js/i18n.js'));
const nav = require(path.join(rootDir, 'frontend/js/navigation.js'));
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
const readOrder = require('./lib/read_order.js');
require('../../frontend/js/concept-state.js');

const CONCEPT = 'C-1';
const PATH = '/api/concepts/' + CONCEPT;
const HASH = '#/concepts/' + CONCEPT;
let uuidSequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++uuidSequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

const concept = name => ({ id: CONCEPT, name });
const isConcept = (value, id) => !!value && typeof value === 'object' && value.id === id &&
    typeof value.name === 'string';

const appSource = fs.readFileSync(path.join(rootDir, 'frontend/js/app.js'), 'utf8');
const workKeySource = appSource.slice(appSource.indexOf('function prksIsWorkKeyValue('),
    appSource.indexOf('\n}', appSource.indexOf('function prksIsWorkKeyValue(')) + 2);

const apiSource = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');
const probeSource = apiSource.slice(apiSource.indexOf('const PRKS_WORKSPACE_RECORD_ROUTES'),
    apiSource.indexOf('\n}', apiSource.indexOf('async function prksWorkspaceMissingRoutes(')) + 2);

function answer(status, body) {
    return { ok: status === 200, status, json: async () => JSON.parse(JSON.stringify(body)) };
}

async function browser() {
    const cacheDb = createFakeIndexedDBFactory({ ordered: true });
    const local = createPrksLocalStore({ dbName: 'prks-local-v2:test',
        indexedDB: createFakeIndexedDBFactory({ ordered: true }), uuid });
    readOrder.useQueue(local);
    await local.getOrCreateDeviceId();
    const syncOrder = { readWatermark: local.readWatermark, operationOrder: local.operationOrder };
    const server = { routes: {}, held: [], asked: [] };
    const cache = () => createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: cacheDb });
    const route = p => server.routes[p] || [404, { error: 'not found' }];
    /* Online until `offline`; while `hold`, an answer waits for the test. */
    const tab = store => {
        const link = { offline: false, hold: false };
        link.direct = p => server.direct(p);
        link.runtime = createPrksOfflineRuntime({ store: store || cache(), window: null, syncOrder,
            prksRequest: async p => {
                server.asked.push(p);
                if (link.offline) throw new TypeError('Failed to fetch');
                const [status, body] = route(p);
                if (link.hold) await new Promise(go => server.held.push(go));
                return answer(status, body);
            } });
        return link;
    };
    const release = async () => {
        server.held.splice(0).forEach(go => go());
        await settle();
    };
    /* The server without the runtime: a probe that read it so would leave the cache alone. */
    server.direct = async p => {
        server.asked.push(p);
        return answer(...route(p));
    };
    return { server, cache, tab, release };
}

/** The production probes on `runtime`, with `ops` as the durable queue. */
function probes(link, ops, lifecycle) {
    const runtime = link.runtime;
    const context = {
        prksRequest: link.direct,
        encodeURIComponent,
        prksParseRoute: nav.prksParseRoute,
        prksReadDurableOperations: async () => ops || [],
        prksDurableOperationsOrNone: async () => ops || [],
        prksEffectiveConcepts: globalThis.prksEffectiveConcepts,
        prksPersonCanonicalName: () => '',
        prksOfflineReadEntity: (kind, id, p, opts) => runtime.readThroughEntity(kind, id, p, opts),
        PRKS_CONCEPTS_DOMAIN: 'concepts',
        prksIsConceptShape: isConcept,
    };
    if (lifecycle) context.prksResolveWorkLifecycle = lifecycle;
    vm.runInNewContext(workKeySource + probeSource, context);
    return context;
}

function missingRoutes(link, hashes, ops, lifecycle) {
    return probes(link, ops, lifecycle).prksWorkspaceMissingRoutes(hashes);
}

const readConcept = runtime => runtime.readThroughEntity('concept', CONCEPT, PATH,
    { domain: 'concepts', validate: value => isConcept(value, CONCEPT) });

async function cachedWorld(name) {
    const world = await browser();
    world.server.routes[PATH] = [200, concept(name || 'Old')];
    assert.equal((await readConcept(world.tab().runtime)).source, 'server');
    await settle();
    return world;
}

async function aDeletedRecordLeavesTheCache() {
    const world = await cachedWorld();
    delete world.server.routes[PATH];
    assert.deepEqual(await missingRoutes(world.tab(), [HASH]), [HASH], 'a 404 reports the route missing');
    await settle();
    assert.equal(await world.cache().getEntity('concept', CONCEPT), null, 'the 404 drops the cached record');
    const reopened = world.tab();
    reopened.offline = true;
    assert.equal((await readConcept(reopened.runtime)).source, 'unavailable',
        'an offline reopen does not serve the deleted record');
}

async function anUnreachableServerProvesNothing() {
    const world = await cachedWorld();
    const page = world.tab();
    page.offline = true;
    assert.deepEqual(await missingRoutes(page, [HASH]), [], 'an unreachable server keeps the route');
    await settle();
    const held = await world.cache().getEntity('concept', CONCEPT);
    assert.equal(held && held.value.name, 'Old', 'the cached record stays');
    assert.equal((await readConcept(page.runtime)).source, 'cache', 'and is still served offline');
}

async function aServerErrorOrBadAnswerProvesNothing() {
    for (const [status, body, label] of [[500, { error: 'boom' }, 'a 500'], [200, { id: 'C-other' }, 'a malformed 200']]) {
        const world = await cachedWorld();
        world.server.routes[PATH] = [status, body];
        assert.deepEqual(await missingRoutes(world.tab(), [HASH]), [], label + ' keeps the route');
        await settle();
        const held = await world.cache().getEntity('concept', CONCEPT);
        assert.equal(held && held.value.name, 'Old', label + ' leaves the cached record');
    }
}

async function aPendingCreateIsNotProbed() {
    const world = await browser();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, concept('Local'), '', null), true);
    const ops = [{ operation: 'CREATE_CONCEPT', entity_id: CONCEPT, status: 'pending' }];
    assert.deepEqual(await missingRoutes(world.tab(), [HASH], ops), [], 'an unsynced create is kept');
    assert.equal(world.server.asked.length, 0, 'its record is not read');
    const held = await world.cache().getEntity('concept', CONCEPT);
    assert.equal(held && held.value.name, 'Local', 'its cached record stays');
}

async function aWorkLifecycleDecidesFirst() {
    const world = await browser();
    const lifecycle = async id => (id === 'W-NEW' ? 'create' : id === 'W-GONE' ? 'delete' : null);
    assert.deepEqual(await missingRoutes(world.tab(), ['#/works/W-NEW', '#/works/W-GONE'], [], lifecycle),
        ['#/works/W-GONE'], 'a queued delete is missing and a queued create is not');
    assert.equal(world.server.asked.length, 0, 'neither Work is read');
}

async function anOlderAnswerDoesNotRestoreTheRecord() {
    const world = await cachedWorld();
    const slow = world.tab();
    slow.hold = true;
    const older = readConcept(slow.runtime);
    await settle();
    delete world.server.routes[PATH];
    assert.deepEqual(await missingRoutes(world.tab(), [HASH]), [HASH]);
    await world.release();
    assert.equal((await older).source, 'server', 'the older answer still reaches its reader');
    await settle();
    const reopened = world.tab();
    reopened.offline = true;
    assert.equal((await readConcept(reopened.runtime)).source, 'unavailable',
        'an answer begun before the 404 does not cache the record again');
}

/* A write that overlaps the 404 is not proven newer, so it goes too. */
async function aWriteDuringTheProbeIsDropped() {
    const world = await cachedWorld();
    delete world.server.routes[PATH];
    const page = world.tab();
    page.hold = true;
    const probe = missingRoutes(page, [HASH]);
    await settle();
    assert.equal(await world.cache().putEntity('concept', CONCEPT, concept('Racing'), '', null), true);
    await world.release();
    assert.deepEqual(await probe, [HASH]);
    await settle();
    assert.equal(await world.cache().getEntity('concept', CONCEPT), null, 'the overlapping write is dropped');
}

async function aFailedDropLeavesTheRecordUnservable() {
    const world = await cachedWorld();
    delete world.server.routes[PATH];
    const store = world.cache();
    store.unit = () => ({ getEntity: async () => ({ value: concept('Old'), readClock: 0 }),
        getList: async () => null, deleteEntity: async () => true, deleteList: async () => true,
        fenceEntity: async () => true, fenceList: async () => true,
        commit: async () => 'failed', afterCommit() {} });
    const page = world.tab(store);
    assert.deepEqual(await missingRoutes(page, [HASH]), [HASH], 'the 404 still reports the route missing');
    await settle();
    page.offline = true;
    assert.equal((await readConcept(page.runtime)).source, 'unavailable',
        'this page does not serve the record the drop could not delete');
}

const WORK = 'W-1';
const WORK_PATH = '/api/works/' + WORK;
const WORK_HASH = '#/works/' + WORK;
const work = title => ({ id: WORK, title });
const readWork = (runtime, validate) => runtime.readThroughEntity('work', WORK, WORK_PATH, { validate });

/* A Work answer must be a Work or the merge redirect before it reports anything or reaches the cache. */
async function aWorkAnswerIsCheckedBeforeItCounts() {
    for (const [body, label] of [[null, 'a 200 null'], [false, 'a 200 false'], [{}, 'a 200 {}'],
        [{ id: 'W-9', title: 'Other' }, 'another Work']]) {
        const world = await browser();
        world.server.routes[WORK_PATH] = [200, work('Old')];
        assert.equal((await readWork(world.tab().runtime)).source, 'server');
        await settle();
        world.server.routes[WORK_PATH] = [200, body];
        assert.deepEqual(await missingRoutes(world.tab(), [WORK_HASH], [], async () => null), [],
            label + ' keeps the Work tab');
        await settle();
        const held = await world.cache().getEntity('work', WORK);
        assert.equal(held && held.value.title, 'Old', label + ' leaves the cached Work');
    }
}

async function aMergedWorkIsNotGone() {
    const world = await browser();
    world.server.routes[WORK_PATH] = [200, work('Old')];
    assert.equal((await readWork(world.tab().runtime)).source, 'server');
    await settle();
    const redirect = { id: 'W-2', title: 'Kept', merged_from: WORK };
    world.server.routes[WORK_PATH] = [200, redirect];
    assert.deepEqual(await missingRoutes(world.tab(), [WORK_HASH], [], async () => null), [],
        'a merged-away Work is followed, not dropped');
    await settle();
    const reopened = world.tab();
    reopened.offline = true;
    const read = await readWork(reopened.runtime);
    assert.deepEqual([read.source, read.value], ['cache', redirect], 'the redirect is what the key holds offline');
}

async function aDeletedWorkLeavesTheCache() {
    const world = await browser();
    world.server.routes[WORK_PATH] = [200, work('Old')];
    assert.equal((await readWork(world.tab().runtime)).source, 'server');
    await settle();
    delete world.server.routes[WORK_PATH];
    assert.deepEqual(await missingRoutes(world.tab(), [WORK_HASH], [], async () => null), [WORK_HASH]);
    await settle();
    assert.equal(await world.cache().getEntity('work', WORK), null, 'the 404 drops the cached Work');
}

async function aTitleHasTheUnsentChanges() {
    const op = (operation, id, payload) => ({ entity_type: 'concept', operation, entity_id: id, payload, status: 'pending' });
    const world = await cachedWorld();
    const page = world.tab();
    assert.equal(await probes(page).prksWorkspaceRecordTitle(HASH), 'Old');
    page.offline = true;
    const renamed = [op('SET_CONCEPT_IDENTITY', CONCEPT, { name: 'New', aliases: [] })];
    assert.equal(await probes(page, renamed).prksWorkspaceRecordTitle(HASH), 'New', 'an unsent rename');
    const created = [op('CREATE_CONCEPT', 'C-2', { name: 'Local' })];
    assert.equal(await probes(page, created).prksWorkspaceRecordTitle('#/concepts/C-2'), 'Local', 'an unsent create');
    assert.equal(await probes(page).prksWorkspaceRecordTitle('#/concepts/C-3'), null, 'a record this device does not have');
}

async function main() {
    await aTitleHasTheUnsentChanges();
    await aDeletedRecordLeavesTheCache();
    await anUnreachableServerProvesNothing();
    await aServerErrorOrBadAnswerProvesNothing();
    await aPendingCreateIsNotProbed();
    await aWorkLifecycleDecidesFirst();
    await anOlderAnswerDoesNotRestoreTheRecord();
    await aWriteDuringTheProbeIsDropped();
    await aFailedDropLeavesTheRecordUnservable();
    await aWorkAnswerIsCheckedBeforeItCounts();
    await aMergedWorkIsNotGone();
    await aDeletedWorkLeavesTheCache();
    console.log('All ' + checks + ' workspace record existence checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
