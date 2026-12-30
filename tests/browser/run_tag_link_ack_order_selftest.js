'use strict';
/* #1088 / #1425: a delayed or replayed Tag-link ACK must never replace a newer
 * Work or Folder detail. Covers the cached detail and options (offline
 * runtime) and the parked Work owner, all through the shared reconcile core. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { pushCacheHook, unhookCache } = require('./lib/cache_faults.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
require('../../frontend/js/work-tag-state.js');
require('../../frontend/js/folder-tag-state.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');

const tag = { id: 'T-A', name: 'Existing', color: null, aliases: [] };
const later = () => new Promise(resolve => setTimeout(resolve, 3));
const readOrder = require('./lib/read_order.js');
const createdNow = readOrder.operation;
readOrder.install();

const FAMILIES = [
    { name: 'Work', kind: 'work', options: 'work-tag-options', idKey: 'work_id', add: 'ADD_WORK_TAG',
        handler: () => globalThis.prksWorkTagSyncHandler,
        reconcile: (offline, ack, op) => offline.reconcileWorkTag(ack, op) },
    { name: 'Folder', kind: 'folder', options: 'folder-tag-options', idKey: 'folder_id', add: 'ADD_FOLDER_TAG',
        handler: () => globalThis.prksFolderTagSyncHandler,
        reconcile: (offline, ack, op) => offline.reconcileFolderTag(ack, op) },
];

function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}
function ackFor(family, id, revision, present) {
    return { code: 'ACKNOWLEDGED', [family.idKey]: id, tag_id: tag.id, present, server_revision: revision, tag };
}
function options(family, id, assigned, knownAbsent) {
    return { [family.idKey]: id, assigned, known_absent: knownAbsent || {} };
}
async function tagsOf(cache, family, id) {
    const row = await cache.getEntity(family.kind, id);
    return row ? row.value.tags.map(t => t.id) : null;
}

async function cacheOrdering(family) {
    const label = family.name + ': ';
    /* Device A adds the Tag (revision 1); its ACK is delayed. Device B removes
     * it (revision 2). A then reads the newer detail -- no Tag -- without the
     * options projection, and only now reconciles its old ACK. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 1, true), op), true,
            label + 'the operation still retires');
        assert.equal(await tagsOf(cache, family, 'X'), null,
            label + 'a newer detail with no options is dropped, not overwritten by the older ACK');
        assert.equal(await cache.getEntity(family.options, 'X'), null, label + 'missing options are not invented');
    }
    /* Same, but the options projection is cached and older than the detail. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(family.options, 'X', options(family, 'X', []));
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 1, true), op), true);
        assert.equal(await tagsOf(cache, family, 'X'), null,
            label + 'stale options cannot vouch for a detail read after the operation');
        assert.deepEqual((await cache.getEntity(family.options, 'X')).value.assigned,
            [{ tag_id: tag.id, relation_revision: 1 }], label + 'the options projection takes its own revision');
    }
    /* Options already newer than the ACK: nothing moves anywhere. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        await cache.putEntity(family.options, 'X', options(family, 'X', [], { [tag.id]: 2 }));
        await later();
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 1, true), createdNow()), true);
        assert.deepEqual(await tagsOf(cache, family, 'X'), [], label + 'a superseded ACK leaves the detail');
        assert.deepEqual((await cache.getEntity(family.options, 'X')).value.known_absent, { [tag.id]: 2 },
            label + 'a superseded ACK leaves the options');
    }
    /* Forward ACK on a detail read before the operation: applied, and the
     * detail keeps its original read order so the next ACK can be proven. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        const read = (await cache.getEntity(family.kind, 'X')).readOrder;
        await later();
        const first = createdNow();
        const second = createdNow();
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 1, true), first), true);
        assert.deepEqual(await tagsOf(cache, family, 'X'), [tag.id], label + 'a forward ACK applies');
        assert.deepEqual((await cache.getEntity(family.kind, 'X')).readOrder, read,
            label + 'an ACK patch keeps the read order of the detail it patched');
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 2, false), second), true);
        assert.deepEqual(await tagsOf(cache, family, 'X'), [], label + 'a second queued ACK is still proven');
    }
    /* Replay with options present: the second delivery is superseded. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        await cache.putEntity(family.options, 'X', options(family, 'X', []));
        await later();
        const first = createdNow();
        const second = createdNow();
        assert(await family.reconcile(offline, ackFor(family, 'X', 1, true), first));
        assert(await family.reconcile(offline, ackFor(family, 'X', 2, false), second));
        assert(await family.reconcile(offline, ackFor(family, 'X', 1, true), first));
        assert.deepEqual(await tagsOf(cache, family, 'X'), [], label + 'a replayed older ACK cannot re-add the Tag');
        assert.deepEqual((await cache.getEntity(family.options, 'X')).value.known_absent, { [tag.id]: 2 },
            label + 'a replayed older ACK cannot move the options base back');
    }
    /* A detail that already agrees needs no proof and is kept. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [tag] });
        assert(await family.reconcile(offline, ackFor(family, 'X', 1, true), op));
        assert.deepEqual(await tagsOf(cache, family, 'X'), [tag.id], label + 'an agreeing detail is kept');
    }
    /* The unproven detail must be GONE before the operation retires. A
     * deletion that does not commit keeps the operation; its replay deletes. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        pushCacheHook(cache, 'deleteEntity', () => false);
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 1, true), op), false,
            label + 'a failed deletion keeps the operation retryable');
        unhookCache(cache, 'deleteEntity');
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', 1, true), op), true,
            label + 'the replay retires once the deletion commits');
        assert.equal(await tagsOf(cache, family, 'X'), null, label + 'the replay deleted the unproven detail');
    }
    /* No operation (a resolved conflict's server state): unproven unless it agrees. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        assert(await family.reconcile(offline, ackFor(family, 'X', 3, true), undefined));
        assert.equal(await tagsOf(cache, family, 'X'), null, label + 'without an operation the detail is dropped');
    }
}

async function parkedWorkOwner() {
    const fresh = { id: 'W', tags: [], folder_id: 'SERVER-FOLDER' };
    let reads = 0;
    globalThis.prksOfflineReadEntity = async () => {
        reads += 1;
        return { value: globalThis.prksSyncReconcile.observe(fresh, readOrder.watermark()), source: 'server', cachedAt: Date.now() };
    };
    globalThis.prksRightPanelOwnedBy = () => false;
    globalThis.prksOwnerTabIsFocused = () => false;
    require('../../frontend/js/work-tag-editor.js');
    const apply = globalThis.prksApplyWorkTagEntityAck;
    assert.equal(typeof apply, 'function');
    const core = globalThis.prksSyncReconcile;
    function owner(work) {
        const ctx = { entity: work, getEntity: () => ctx.entity, setEntity: (_type, value) => { ctx.entity = value; } };
        return ctx;
    }
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    const ack = { work_id: 'W', tag_id: tag.id, present: true, server_revision: 1, tag };

    /* Read before the operation: patched in place, no re-read. */
    const before = owner(core.observe({ id: 'W', tags: [] }, readOrder.watermark()));
    await later();
    apply(before, ack, createdNow());
    await flush();
    assert.deepEqual(before.entity.tags.map(t => t.id), [tag.id], 'parked owner takes a proven ACK');
    assert.equal(reads, 0, 'a proven ACK needs no re-read');

    /* Read after the operation (the newer detail): the server read wins. */
    const op = createdNow();
    await later();
    const after = owner(core.observe({ id: 'W', tags: [], folder_id: 'PENDING-FOLDER' }, readOrder.watermark()));
    apply(after, ack, op);
    await flush();
    assert.equal(reads, 1, 'an unproven ACK re-reads the Work');
    assert.deepEqual(after.entity.tags, fresh.tags, 'the parked owner ends on the server links, not the older ACK');
    assert.equal(after.entity.folder_id, 'PENDING-FOLDER',
        'the re-read takes only the links: a pending Folder move on the held Work survives');
    assert.deepEqual(core.observedOrder(after.entity), core.observedOrder(fresh),
        'the merged Work carries the re-read order');

    /* A Work replaced while the re-read was in flight keeps its replacement;
     * the links are read again after it. */
    const raced = owner({ id: 'W', tags: [] });
    const readsBefore = reads;
    apply(raced, ack, op);
    const replacement = { id: 'W', tags: [], replaced: true, folder_id: 'NEWER' };
    raced.entity = replacement;
    await flush(); await flush();
    assert.equal(raced.entity.replaced, true, 'a late re-read never undoes a newer owner change');
    assert.equal(raced.entity.folder_id, 'NEWER');
    assert.equal(reads, readsBefore + 2, 'the links are read again after the replacement');

    /* The name of a Tag: a Work read after the operation may hold a newer one. */
    require('../../frontend/js/tag-vocabulary-state.js');
    const renamed = { operation: 'SET_TAG_FIELD', op, acknowledged: { tag_id: tag.id, field: 'name', server_revision: 1,
        tag: { ...tag, name: 'Older' } } };
    fresh.tags = [{ ...tag, name: 'Newest' }];
    const newer = owner(core.observe({ id: 'W', tags: [{ ...tag, name: 'Newest' }] }, readOrder.watermark()));
    globalThis.prksApplyWorkTagFieldAck(newer, { relayed: renamed });
    await flush();
    assert.equal(newer.entity.tags[0].name, 'Newest', 'a delayed answer never keeps an older name');
    fresh.tags = [];
    const readsNow = reads;
    const held = owner(core.observe({ id: 'W', tags: [tag] }, readOrder.watermark()));
    await later();
    globalThis.prksApplyWorkTagFieldAck(held, { ...renamed, op: createdNow() });
    await flush();
    assert.equal(held.entity.tags[0].name, 'Older', 'a proven answer changes the chip');
    assert.equal(reads, readsNow, 'and needs no re-read');

    /* Another Work, or an ACK without a revision, is ignored. */
    const other = owner({ id: 'OTHER', tags: [] });
    apply(other, ack, op);
    apply(before, { ...ack, server_revision: undefined }, op);
    assert.deepEqual(other.entity.tags, [], 'an ACK for another Work is ignored');
}

/* A dropped Work is re-read while the server is reachable, so the device
 * keeps the Work offline after it syncs. */
async function droppedWorkIsRefilled() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const paths = [];
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async path => {
            paths.push(path);
            return { ok: true, status: 200, json: async () => ({ id: 'X', title: 'Server', tags: [tag] }) };
        } });
    const op = createdNow();
    await later();
    await cache.putEntity('work', 'X', { id: 'X', tags: [] });
    const work = FAMILIES[0];
    assert.equal(await work.reconcile(offline, ackFor(work, 'X', 1, true), op), true);
    for (let i = 0; i < 20 && !(await cache.getEntity('work', 'X')); i += 1) await later();
    assert.deepEqual(paths, ['/api/works/X'], 'the dropped Work is re-read once');
    const row = await cache.getEntity('work', 'X');
    assert.ok(row, 'and cached again');
    assert.deepEqual(row.value.tags.map(t => t.id), [tag.id], 'with the server links');

    /* A later ACK for the same Work lands while the refill is in flight and
     * fences its write: the refill reads again. */
    const cache2 = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const paths2 = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const offline2 = createPrksOfflineRuntime({ store: cache2, window: null,
        prksRequest: async path => {
            paths2.push(path);
            if (paths2.length === 1) await gate;
            return { ok: true, status: 200, json: async () => ({ id: 'X', title: 'Server', tags: [tag] }) };
        } });
    const op2 = createdNow();
    await later();
    await cache2.putEntity('work', 'X', { id: 'X', tags: [] });
    assert.equal(await work.reconcile(offline2, ackFor(work, 'X', 1, true), op2), true);
    await later();
    assert.equal(await work.reconcile(offline2, ackFor(work, 'X', 2, true), createdNow()), true,
        'the later ACK finds no cached Work');
    release();
    for (let i = 0; i < 30 && !(await cache2.getEntity('work', 'X')); i += 1) await later();
    assert.equal(paths2.length, 2, 'the fenced refill reads again');
    assert.ok(await cache2.getEntity('work', 'X'), 'and the Work is cached');

    /* The page saved the PDF of a Work it shows after a refill had cached
     * it: the change drops the Work and re-reads it, so it stays offline. */
    const cache3 = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const paths3 = [];
    const offline3 = createPrksOfflineRuntime({ store: cache3, window: null,
        prksRequest: async path => {
            paths3.push(path);
            return { ok: true, status: 200, json: async () => ({ id: 'X', title: 'Saved PDF', tags: [] }) };
        } });
    await cache3.putEntity('work', 'X', { id: 'X', title: 'Before', tags: [] });
    offline3.markEntityChanged('work', 'X', { refill: true });
    const title = async () => ((await cache3.getEntity('work', 'X')) || { value: {} }).value.title;
    for (let i = 0; i < 20 && await title() !== 'Saved PDF'; i += 1) await later();
    assert.deepEqual(paths3, ['/api/works/X'], 'the changed Work is re-read once');
    assert.equal(await title(), 'Saved PDF', 'and cached as the server holds it');
    await cache3.putEntity('work', 'Y', { id: 'Y', title: 'Before', tags: [] });
    offline3.markEntityChanged('work', 'Y');
    for (let i = 0; i < 5; i += 1) await later();
    assert.deepEqual(paths3, ['/api/works/X'], 'a change without refill reads nothing');
    assert.equal(await cache3.getEntity('work', 'Y'), null, 'and only drops the Work');
}

/* #1472 C3: an ACK revision is validated before the editor's
 * `applyOwnerAck` sees it. The sync handler refuses the answer, and the
 * offline reconciler, which runs before the ACK is emitted, refuses it too. */
async function invalidRevisionStops(family) {
    const label = family.name + ': ';
    const op = { operation: family.add, entity_id: 'X', payload: { tag_id: tag.id } };
    assert.equal(family.handler().isResult(ackFor(family, 'X', 1, true), op), true, label + 'a valid ACK is a result');
    for (const revision of ['1', -1, 1.5, null, undefined]) {
        const at = ' at revision ' + (revision === undefined ? 'undefined' : JSON.stringify(revision));
        assert.equal(family.handler().isResult(ackFor(family, 'X', revision, true), op), false,
            label + 'an ACK' + at + ' is no result');
        const { cache, offline } = setup();
        await cache.putEntity(family.options, 'X', options(family, 'X', []));
        await cache.putEntity(family.kind, 'X', { id: 'X', tags: [] });
        assert.equal(await family.reconcile(offline, ackFor(family, 'X', revision, true), createdNow()), false,
            label + 'an ACK' + at + ' is not reconciled');
        assert.deepEqual(await tagsOf(cache, family, 'X'), [], label + 'the detail is untouched');
        assert.deepEqual((await cache.getEntity(family.options, 'X')).value.assigned, [], label + 'the options are untouched');
    }
}

/* An alias change moves no field revision: an equal name revision does not
 * tell which list of aliases is the newer one. */
async function renameKeepsNewerAliases() {
    const row = (name, aliases, revision) =>
        ({ id: tag.id, name, aliases, color: '', field_revisions: { name: revision, color: 0 } });
    const ack = aliases => ({ code: 'ACKNOWLEDGED', tag_id: tag.id, field: 'name', changed: true, server_revision: 1,
        tag: row('Renamed', aliases, 1), affected_work_ids: [], affected_folder_ids: [] });
    const list = async cache => (await cache.getList('tags:index'))?.value[0];

    const newer = setup();
    const op = createdNow();
    await newer.cache.putList('tags:index', [row('Renamed', ['Added'], 1)]);
    assert.equal(await newer.offline.reconcileTagField(ack([]), op), true);
    assert.notDeepEqual((await list(newer.cache))?.aliases, [], 'an older answer never removes a newer alias');

    const same = setup();
    const later = createdNow();
    await same.cache.putList('tags:index', [row('Existing', ['Kept'], 0)]);
    assert.equal(await same.offline.reconcileTagField(ack(['Kept']), later), true);
    assert.equal((await list(same.cache)).name, 'Renamed', 'equal aliases keep the list on the device');

    const older = setup();
    await older.cache.putList('tags:index', [row('Existing', ['Renamed'], 0)]);
    assert.equal(await older.offline.reconcileTagField(ack([]), createdNow()), true);
    assert.deepEqual(await list(older.cache), row('Renamed', [], 1), 'a list read before the rename takes both');
}

async function main() {
    await renameKeepsNewerAliases();
    for (const family of FAMILIES) await cacheOrdering(family);
    for (const family of FAMILIES) await invalidRevisionStops(family);
    await droppedWorkIsRefilled();
    await parkedWorkOwner();
    console.log('All ' + checks + ' Tag link ACK ordering checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
