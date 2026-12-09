'use strict';
/* #1681: the review cases of #1674 that the other ACK order selftests do not
 * name one by one. Tabs share one cache. Each case checks whether the
 * operation retires and what the cache then holds. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { hookCache } = require('./lib/cache_faults.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
['folder', 'playlist', 'position', 'person-group', 'folder-tag', 'argument', 'concept', 'tag-vocabulary',
    'work-metadata', 'person-metadata', 'work-role', 'work-tag', 'pdf-annotation', 'person', 'work-lifecycle',
    'work-notes', 'work-open', 'work-source']
    .forEach(name => require('../../frontend/js/' + name + '-state.js'));
const readOrder = require('./lib/read_order.js');

const root = globalThis;
const PLAYLISTS = 'playlists:index';

function browser() {
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    /* `request` answers the tab's server reads; without it every read fails offline. */
    const tab = request => {
        const cache = createPrksOfflineStore({ dbName: 'prks-offline-v3:test', indexedDB });
        const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: readOrder.syncOrder,
            prksRequest: request || (async () => { throw new TypeError('Failed to fetch'); }) });
        return { cache, offline };
    };
    return { tab };
}

/* A server answer as readThroughEntity stores it: its mark is taken before the request. */
async function storeRead(tab, kind, id, value) {
    const mark = await tab.offline.readMark();
    return tab.cache.putEntity(kind, id, value, '', readOrder.watermark(), mark);
}

async function storeListRead(tab, key, value) {
    const mark = await tab.offline.readMark();
    return tab.cache.putList(key, value, '', readOrder.watermark(), mark);
}

const playlist = (title, items) => ({ id: 'L', title, description: '', original_url: null,
    item_count: items.length, items: items.map(id => ({ id })) });
const playlistState = (titleRevision, orderRevision) => {
    const state = root.prksNewPlaylistState('L');
    state.fields.title.revision = titleRevision;
    state.order_revision = orderRevision;
    return state;
};
const renameAck = { playlist_id: 'L', field: 'title', server_revision: 1, changed: true };
const work = (id, playlistId) => ({ id, title: id, playlist_id: playlistId, playlist_title: playlistId && 'Old',
    research_note_revision: 0, private_note_revision: 0 });

/* 4816143517: the first attempt of a rename fails, then another tab stores
 * the title at revision 2. The catalogue read before that state MUST NOT
 * keep the old title; one read after it stays. */
async function aSupersededRenameDropsAnOlderCatalogue() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'playlist-state', 'L', playlistState(0, 0));
    await storeListRead(a, PLAYLISTS, [{ id: 'L', title: 'Old' }]);
    const op = readOrder.operation({ payload: { field: 'title', value: 'Mine' } });
    const unhook = hookCache(a.cache, 'putEntity', ([kind]) => (kind === 'playlist-state' ? false : undefined));
    assert.equal(await a.offline.reconcilePlaylistField(renameAck, op), false);
    unhook();
    await storeRead(b, 'playlist-state', 'L', playlistState(2, 0));
    assert.equal(await a.offline.reconcilePlaylistField(renameAck, op), true, 'the superseded ACK retires');
    assert.equal(await a.cache.getList(PLAYLISTS), null, 'the catalogue with the old title is gone');
    await storeListRead(b, PLAYLISTS, [{ id: 'L', title: 'Newer' }]);
    assert.equal(await a.offline.reconcilePlaylistField(renameAck, op), true);
    assert.equal((await a.cache.getList(PLAYLISTS)).value[0].title, 'Newer', 'a catalogue read after the state stays');
}

/* 4816143519: a delayed reorder ACK finds a newer order revision. The detail
 * read before it MUST go; one read after it stays in its own order. */
async function aSupersededReorderDropsAnOlderDetail() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'playlist', 'L', playlist('T', ['W1', 'W2']));
    const op = readOrder.operation({ base_revision: 0 });
    await storeRead(b, 'playlist-state', 'L', playlistState(0, 2));
    const ack = { playlist_id: 'L', server_revision: 1, changed: true, work_ids: ['W2', 'W1'] };
    assert.equal(await a.offline.reconcilePlaylistOrder(ack, op), true, 'the superseded ACK retires');
    assert.equal(await a.cache.getEntity('playlist', 'L'), null, 'the detail in the older order is gone');
    await storeRead(b, 'playlist', 'L', playlist('T', ['W1', 'W3']));
    assert.equal(await a.offline.reconcilePlaylistOrder(ack, op), true);
    assert.deepEqual((await a.cache.getEntity('playlist', 'L')).value.items.map(item => item.id), ['W1', 'W3'],
        'a detail read after the newer order keeps it');
}

/* 4816143513: the cached detail still lists a Work that has since moved to
 * another playlist. A rename MUST NOT evict that Work: it was read after the
 * detail and does not show this playlist's title. A Work that does show it is
 * dropped. The kept Work may have moved back since, so a Work GET begun before
 * the rename is refused for it too. */
async function aRenameKeepsAWorkThatMovedAway() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(a, 'playlist-state', 'L', playlistState(0, 0));
    await storeRead(a, 'playlist', 'L', playlist('Old', ['MOVED', 'STAYED']));
    const op = readOrder.operation({ payload: { field: 'title', value: 'New' } });
    await storeRead(b, 'work', 'MOVED', work('MOVED', 'L2'));
    await storeRead(b, 'work', 'STAYED', work('STAYED', 'L'));
    const movedBack = await b.offline.readMark();
    assert.equal(await a.offline.reconcilePlaylistField(renameAck, op), true);
    assert.equal((await a.cache.getEntity('work', 'MOVED')).value.playlist_id, 'L2', 'the moved Work stays');
    assert.equal(await b.cache.putEntity('work', 'MOVED', work('MOVED', 'L'), '', readOrder.watermark(), movedBack),
        false, 'a GET begun before the rename cannot cache the old title');
    assert.equal((await a.cache.getEntity('work', 'MOVED')).value.playlist_id, 'L2');
    assert.equal(await a.cache.getEntity('work', 'STAYED'), null, 'a Work with the old title goes');
    assert.equal((await a.cache.getEntity('playlist', 'L')).value.title, 'New');
}

/* A Work read after the detail names another playlist. A membership state
 * that disagrees with it and was stored after the Work's read means the Work
 * moved since: the rename MUST drop it. A state stored before the Work's read
 * MUST NOT veto it. */
async function aRenameOrdersTheMembershipAgainstTheMovedWork() {
    const cases = [
        { name: 'a later state naming this playlist', state: 'L', stateFirst: false, kept: false },
        { name: 'a later state naming a third playlist', state: 'L3', stateFirst: false, kept: false },
        { name: 'a later state agreeing with the Work', state: 'L2', stateFirst: false, kept: true },
        { name: 'an earlier state naming this playlist', state: 'L', stateFirst: true, kept: true },
    ];
    for (const c of cases) {
        readOrder.install();
        const world = browser();
        const [a, b] = [world.tab(), world.tab()];
        await storeRead(a, 'playlist-state', 'L', playlistState(0, 0));
        await storeRead(a, 'playlist', 'L', playlist('Old', ['W']));
        const membership = { work_id: 'W', playlist_id: c.state, revision: 3 };
        if (c.stateFirst) await storeRead(b, 'work-playlist-state', 'W', membership);
        await storeRead(b, 'work', 'W', work('W', 'L2'));
        if (!c.stateFirst) await storeRead(b, 'work-playlist-state', 'W', membership);
        const op = readOrder.operation({ payload: { field: 'title', value: 'New' } });
        assert.equal(await a.offline.reconcilePlaylistField(renameAck, op), true, c.name);
        const held = await a.cache.getEntity('work', 'W');
        assert.equal(held ? held.value.playlist_id : null, c.kept ? 'L2' : null, c.name);
    }
}

/* A Work read before the detail may have moved into this playlist since. The
 * rename MUST drop and fence it, so a Work GET begun before the rename cannot
 * cache the old title. */
async function aRenameDropsAWorkReadBeforeTheDetail() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    await storeRead(b, 'work', 'W', work('W', 'L2'));
    await storeRead(a, 'playlist-state', 'L', playlistState(0, 0));
    await storeRead(a, 'playlist', 'L', playlist('Old', ['W']));
    const inFlight = await b.offline.readMark();
    const op = readOrder.operation({ payload: { field: 'title', value: 'New' } });
    assert.equal(await a.offline.reconcilePlaylistField(renameAck, op), true);
    assert.equal(await a.cache.getEntity('work', 'W'), null, 'the Work read before the detail goes');
    assert.equal(await b.cache.putEntity('work', 'W', work('W', 'L'), '', readOrder.watermark(), inFlight), false,
        'a Work GET begun before the rename is refused');
    assert.equal(await a.cache.getEntity('work', 'W'), null);
}

/* 4816070885, 4816073252: a Playlist is deleted after its detail was
 * dropped. Its members, found through their own records, lose it; their
 * membership states and every record of the Playlist are gone. */
async function aDeletionWithoutADetailClearsEveryMember() {
    readOrder.install();
    const world = browser();
    const a = world.tab();
    await storeRead(a, 'work', 'W1', work('W1', 'L'));
    await storeRead(a, 'work-playlist-state', 'W1', { work_id: 'W1', playlist_id: 'L', revision: 1 });
    await storeRead(a, 'work-playlist-state', 'W2', { work_id: 'W2', playlist_id: 'L', revision: 1 });
    await storeRead(a, 'work-playlist-state', 'W3', { work_id: 'W3', playlist_id: 'M', revision: 1 });
    await storeRead(a, 'playlist-state', 'L', playlistState(0, 0));
    await storeListRead(a, PLAYLISTS, [{ id: 'L', title: 'Old' }, { id: 'M', title: 'Other' }]);
    assert.equal(await a.offline.reconcileDeletedPlaylist({ playlist_id: 'L' }), true);
    const w1 = (await a.cache.getEntity('work', 'W1')).value;
    assert.deepEqual([w1.playlist_id, w1.playlist_title], [null, null], 'the member Work loses the Playlist');
    assert.equal(await a.cache.getEntity('work-playlist-state', 'W1'), null);
    assert.equal(await a.cache.getEntity('work-playlist-state', 'W2'), null, 'also a member with no cached Work');
    assert.equal((await a.cache.getEntity('work-playlist-state', 'W3')).value.playlist_id, 'M',
        'another Playlist\'s member keeps its state');
    for (const kind of ['playlist', 'playlist-state', 'playlist-edit-base', 'playlist-order-base']) {
        assert.equal(await a.cache.getEntity(kind, 'L'), null, kind + ' is gone');
    }
    assert.deepEqual((await a.cache.getList(PLAYLISTS)).value.map(row => row.id), ['M']);
}

/* 4816143502: a delayed metadata ACK finds a newer revision. Recent, read
 * before it, MUST show the newer year, not the ACK's. */
async function aSupersededMetadataAckGivesRecentTheNewerValue() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const state = (value, revision) => {
        const fields = {};
        root.PRKS_SYNCED_WORK_FIELDS.forEach(field => {
            if (!root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(field)) fields[field] = { value: '', revision: 0 };
        });
        fields.year = { value, revision };
        return { work_id: 'W', fields };
    };
    await storeRead(a, 'work-metadata-state', 'W', state('2001', 0));
    await storeListRead(a, 'recent:index', [{ id: 'W', title: 'W', year: '2001' }]);
    const op = readOrder.operation({ base_revision: 0 });
    await storeRead(b, 'work-metadata-state', 'W', state('2003', 2));
    assert.equal(await a.offline.reconcileWorkField({ work_id: 'W', field: 'year', value: '2002',
        server_revision: 1 }, op), true);
    assert.equal((await a.cache.getList('recent:index')).value[0].year, '2003', 'Recent shows the newer year');
}

/* 4816070879, 4816143506: another tab read the Work after the operation, at
 * newer revisions. A delayed note or source ACK MUST NOT evict it. */
async function aDelayedAckKeepsALaterWorkRead() {
    readOrder.install();
    const world = browser();
    const [a, b] = [world.tab(), world.tab()];
    const later = Object.assign(work('W', null), { text_content: 'later', original_url: 'later',
        research_note_revision: 3 });
    const note = readOrder.operation({ entity_id: 'W', payload: { text: 'mine' } });
    await storeRead(b, 'work', 'W', later);
    assert.equal(await a.offline.reconcileWorkNote({ code: 'ACKNOWLEDGED', work_id: 'W', server_revision: 1,
        changed: true }, note), true);
    assert.equal((await a.cache.getEntity('work', 'W')).value.text_content, 'later', 'a note ACK keeps it');
    const source = readOrder.operation({ entity_id: 'W', payload: {} });
    await storeRead(b, 'work-source-state', 'W', { work_id: 'W', original_url: 'later', revision: 2 });
    assert.equal(await a.offline.reconcileWorkSource({ work_id: 'W', source: { original_url: 'mine' },
        server_revision: 1 }, source), true);
    assert.equal((await a.cache.getEntity('work', 'W')).value.original_url, 'later', 'a source ACK keeps it');
}

/* 4816143489 for the other families: a delayed field ACK finds a newer
 * state. The body read before that state MUST go; one read after it stays. */
async function aSupersededFieldAckDropsAnOlderBody() {
    const families = [
        { stateKind: 'position-state', bodyKind: 'position', field: 'description', idKey: 'position_id',
            reconcile: 'reconcilePositionField' },
        { stateKind: 'argument-state', bodyKind: 'argument', field: 'main_text', idKey: 'argument_id',
            reconcile: 'reconcileArgumentField' },
        { stateKind: 'concept-state', bodyKind: 'concept', field: 'description', idKey: 'concept_id',
            reconcile: 'reconcileConceptField' },
        { stateKind: 'concept-state', bodyKind: 'concept', field: 'name', idKey: 'concept_id',
            reconcile: 'reconcileConceptIdentity', state: { identity_revision: 2, fields: {} },
            ack: { concept_id: 'X', name: 'mine', aliases: [], server_revision: 1, changed: true } },
        { stateKind: 'person-group-state', bodyKind: 'person-group', field: 'name', idKey: 'group_id',
            reconcile: 'reconcilePersonGroupField' },
    ];
    for (const family of families) {
        readOrder.install();
        const world = browser();
        const [a, b] = [world.tab(), world.tab()];
        const label = family.bodyKind + ' ' + family.field;
        await storeRead(a, family.bodyKind, 'X', { id: 'X', [family.field]: 'old' });
        const op = readOrder.operation({ payload: { field: family.field, value: 'mine' } });
        await storeRead(b, family.stateKind, 'X', family.state || { fields: { [family.field]: { revision: 2 } } });
        const ack = family.ack || { [family.idKey]: 'X', field: family.field, server_revision: 1, changed: true };
        assert.equal(await a.offline[family.reconcile](ack, op), true, label + ': the superseded ACK retires');
        assert.equal(await a.cache.getEntity(family.bodyKind, 'X'), null, label + ': the older body is gone');
        await storeRead(b, family.bodyKind, 'X', { id: 'X', [family.field]: 'newer' });
        assert.equal(await a.offline[family.reconcile](ack, op), true);
        assert.equal((await a.cache.getEntity(family.bodyKind, 'X')).value[family.field], 'newer',
            label + ': a body read after the state stays');
    }
}

/* A 404 whose cache cleanup failed once leaves its copy in the cache. A
 * later ACK of an edit to it MUST still retire: it drops the copy in its own
 * unit rather than patch it back. */
async function anAckRetiresAfterAFailed404Cleanup() {
    for (const list of [false, true]) {
        readOrder.install();
        const world = browser();
        let online = true;
        const page = world.tab(async () => {
            if (!online) throw new TypeError('Failed to fetch');
            return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
        });
        const label = list ? 'Concept index: ' : 'Concept detail: ';
        await storeRead(page, 'concept', 'X', { id: 'X', name: 'X', description: 'old' });
        await storeListRead(page, 'concepts:index', [{ id: 'X', name: 'X', description: 'old' }]);
        const op = readOrder.operation({ payload: { field: 'description', value: 'mine' } });
        const unit = page.cache.unit;
        let failNext = true;
        page.cache.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = async () => {
                if (!failNext) return commit();
                failNext = false;
                return 'failed';
            };
            return u;
        };
        const absent = list
            ? await page.offline.readThroughList('concepts:index', '/api/concepts', { validate: Array.isArray })
            : await page.offline.readThroughEntity('concept', 'X', '/api/concepts/X');
        assert.equal(absent.value, null);
        assert.notEqual(list ? await page.cache.getList('concepts:index') : await page.cache.getEntity('concept', 'X'),
            null, label + 'the failed cleanup left the copy');
        const ack = { concept_id: 'X', field: 'description', server_revision: 1, changed: true };
        assert.equal(await page.offline.reconcileConceptField(ack, op), true, label + 'the ACK retires');
        assert.equal(await page.offline.reconcileConceptField(ack, op), true, label + 'and a replay retires too');
        assert.equal(list ? await page.cache.getList('concepts:index') : await page.cache.getEntity('concept', 'X'),
            null, label + 'the copy read before the 404 is gone');
        online = false;
        const offline = list
            ? await page.offline.readThroughList('concepts:index', '/api/concepts', { validate: Array.isArray })
            : await page.offline.readThroughEntity('concept', 'X', '/api/concepts/X');
        assert.equal(offline.source, 'unavailable', label + 'and is not served');
    }
}

/* The same for the ACKs that write the Concept catalogue directly: a create
 * and a delete. */
async function aCatalogueAckRetiresAfterAFailed404Cleanup() {
    const acks = {
        created: [{ concept_id: 'Y', concept: { id: 'Y', name: 'Y', description: '' }, changed: true,
            server_revision: 1 }, 'reconcileCreatedConcept'],
        deleted: [{ concept_id: 'X', changed: true }, 'reconcileDeletedConcept'],
    };
    for (const [label, [ack, reconcile]] of Object.entries(acks)) {
        readOrder.install();
        const world = browser();
        const page = world.tab(async () => ({ ok: false, status: 404, json: async () => ({ error: 'not found' }) }));
        await storeListRead(page, 'concepts:index', [{ id: 'X', name: 'X', description: 'old' }]);
        const op = readOrder.operation({ payload: {} });
        const unit = page.cache.unit;
        let failNext = true;
        page.cache.unit = () => {
            const u = unit();
            const commit = u.commit;
            u.commit = async () => {
                if (!failNext) return commit();
                failNext = false;
                return 'failed';
            };
            return u;
        };
        assert.equal((await page.offline.readThroughList('concepts:index', '/api/concepts',
            { validate: Array.isArray })).value, null);
        assert.notEqual(await page.cache.getList('concepts:index'), null, label + ': the failed cleanup left the list');
        assert.equal(await page.offline[reconcile](ack, op), true, label + ': the ACK retires');
        assert.equal(await page.offline[reconcile](ack, op), true, label + ': and a replay retires too');
        assert.equal(await page.cache.getList('concepts:index'), null, label + ': the list read before the 404 is gone');
    }
}

/* The source state is the base of the next video edit. An ACK MUST NOT
 * patch a state read before a 404 back into the cache; it drops it. */
async function aSourceAckDropsAStateReadBeforeA404() {
    readOrder.install();
    const world = browser();
    const page = world.tab(async () => ({ ok: false, status: 404, json: async () => ({ error: 'not found' }) }));
    await storeRead(page, 'work-source-state', 'W', { revision: 0, original_url: 'old' });
    const op = readOrder.operation({ payload: { original_url: 'mine' } });
    const unit = page.cache.unit;
    let failNext = true;
    page.cache.unit = () => {
        const u = unit();
        const commit = u.commit;
        u.commit = async () => {
            if (!failNext) return commit();
            failNext = false;
            return 'failed';
        };
        return u;
    };
    assert.equal((await page.offline.readThroughEntity('work-source-state', 'W', '/api/works/W/source')).value, null);
    assert.notEqual(await page.cache.getEntity('work-source-state', 'W'), null, 'the failed cleanup left the state');
    const ack = { work_id: 'W', source: { original_url: 'mine' }, server_revision: 1, changed: true };
    assert.equal(await page.offline.reconcileWorkSource(ack, op), true, 'the ACK retires');
    assert.equal(await page.cache.getEntity('work-source-state', 'W'), null, 'the state read before the 404 is gone');
}

async function main() {
    await aSupersededRenameDropsAnOlderCatalogue();
    await aSupersededReorderDropsAnOlderDetail();
    await aRenameKeepsAWorkThatMovedAway();
    await aRenameDropsAWorkReadBeforeTheDetail();
    await aRenameOrdersTheMembershipAgainstTheMovedWork();
    await aDeletionWithoutADetailClearsEveryMember();
    await aSupersededMetadataAckGivesRecentTheNewerValue();
    await aDelayedAckKeepsALaterWorkRead();
    await aSupersededFieldAckDropsAnOlderBody();
    await anAckRetiresAfterAFailed404Cleanup();
    await aSourceAckDropsAStateReadBeforeA404();
    await aCatalogueAckRetiresAfterAFailed404Cleanup();
    console.log('All ' + checks + ' review case ACK ordering checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
