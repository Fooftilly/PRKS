'use strict';
/* #1425: an ACK without a revision (a Recent open, a Tag or Person create)
 * places its row only into a list read before the operation, and never
 * replaces a newer row, a later open, or a deletion seen by a later read. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-open-state.js');
require('../../frontend/js/tag-vocabulary-state.js');
require('../../frontend/js/person-state.js');

const later = () => new Promise(resolve => setTimeout(resolve, 3));
const readOrder = require('./lib/read_order.js');
const createdNow = readOrder.operation;
readOrder.install();

const RECENT = 'recent:index';
const TAGS = 'tags:index';
const PEOPLE = 'people:index';

function tab(indexedDB) {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}
const setup = () => tab(createFakeIndexedDBFactory());

const recentRow = (id, at, title) => ({ id, title, status: 'Not Started', doc_type: 'pdf', last_opened_at: at });
const openAck = (id, at, title) => ({ code: 'ACKNOWLEDGED', work_id: id, changed: true,
    effective_opened_at: at, recent_item: recentRow(id, at, title) });

async function recentOpens() {
    /* A list read before the operation takes the row, in canonical order. */
    {
        const { cache, offline } = setup();
        await cache.putList(RECENT, [recentRow('B', '2026-01-01 10:00:00.000', 'B')], '');
        await later();
        const op = createdNow();
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'A'), op));
        assert.deepEqual((await cache.getList(RECENT)).value.map(row => row.id), ['A', 'B'],
            'a forward open ACK applies');
    }
    /* Delayed ACK: the list was read after the op and already shows a later
     * open with a newer title. Nothing is written. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(RECENT, [recentRow('A', '2026-01-03 10:00:00.000', 'New title')], '');
        const stored = await cache.getList(RECENT);
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'Old title'), op));
        const kept = await cache.getList(RECENT);
        assert.equal(kept.value[0].title, 'New title', 'a later read keeps its title');
        assert.equal(kept.value[0].last_opened_at, '2026-01-03 10:00:00.000', 'and its later open');
        assert.deepEqual(kept.readOrder, stored.readOrder, 'and its read order');
    }
    /* Same open time, newer title: the list shows the open, so it is kept. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(RECENT, [recentRow('A', '2026-01-02 10:00:00.000', 'Renamed')], '');
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'Before rename'), op));
        assert.equal((await cache.getList(RECENT)).value[0].title, 'Renamed');
    }
    /* A list read before the operation takes the ACK's row even at the
     * same open time: the ACK holds the newer display fields. */
    {
        const { cache, offline } = setup();
        await cache.putList(RECENT, [recentRow('A', '2026-01-02 10:00:00.000', 'Before rename')], '');
        await later();
        const op = createdNow();
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'Renamed'), op));
        assert.equal((await cache.getList(RECENT)).value[0].title, 'Renamed');
    }
    /* A later read without the row may have seen the Work deleted: dropped,
     * never given the row back. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(RECENT, [recentRow('B', '2026-01-01 10:00:00.000', 'B')], '');
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'A'), op));
        assert.equal(await cache.getList(RECENT), null, 'an unproven Recent list is dropped');
    }
    /* A later read with an older open of the row is not proof either. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(RECENT, [recentRow('A', '2026-01-01 10:00:00.000', 'Renamed')], '');
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'Old'), op));
        assert.equal(await cache.getList(RECENT), null);
    }
    /* Stale cached state: a list cached with no read order proves nothing. */
    {
        const { cache, offline } = setup();
        await cache.putList(RECENT, [recentRow('B', '2026-01-01 10:00:00.000', 'B')], '', null);
        await later();
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'A'), createdNow()));
        assert.equal(await cache.getList(RECENT), null, 'a list without a read order is dropped');
    }
    /* An answer with no Recent row stales only a list that names the Work. */
    {
        const { cache, offline } = setup();
        await cache.putList(RECENT, [recentRow('B', '2026-01-01 10:00:00.000', 'B')], '');
        const ack = Object.assign(openAck('A', '2026-01-02 10:00:00.000', 'A'), { recent_item: null });
        assert(await offline.reconcileRecentOpen(ack, createdNow()));
        assert.equal((await cache.getList(RECENT)).value.length, 1, 'a list without the Work is kept');
        await cache.putList(RECENT, [recentRow('A', '2026-01-01 10:00:00.000', 'A')], '');
        assert(await offline.reconcileRecentOpen(ack, createdNow()));
        assert.equal(await cache.getList(RECENT), null, 'a list naming the Work is dropped');
    }
    /* A newer pending open stays visible over the older acknowledged row. */
    {
        const { cache, offline } = setup();
        await cache.putList(RECENT, [recentRow('B', '2026-01-03 10:00:00.000', 'B')], '');
        await later();
        const first = createdNow();
        assert(await offline.reconcileRecentOpen(openAck('A', '2026-01-01 10:00:00.000', 'A'), first));
        const pending = createdNow({ op_id: 'later', operation: 'MARK_WORK_OPENED', entity_type: 'work',
            entity_id: 'A', status: 'pending', occurred_at: '2026-01-04T10:00:00.000Z' });
        const shown = globalThis.prksEffectiveRecent((await cache.getList(RECENT)).value, [pending]);
        assert.deepEqual(shown.map(row => row.id), ['A', 'B'], 'the pending open moves the Work first');
        assert.equal(shown[0].last_opened_at, '2026-01-04 10:00:00.000');
    }
    /* Two tabs share one cache. Tab B reads Recent after the op; tab A's
     * late ACK must not overwrite that read. */
    {
        const indexedDB = createFakeIndexedDBFactory();
        const a = tab(indexedDB);
        const b = tab(indexedDB);
        await a.cache.putList(RECENT, [recentRow('A', '2026-01-01 10:00:00.000', 'Old')], '');
        await later();
        const op = createdNow();
        await later();
        await b.cache.putList(RECENT, [recentRow('C', '2026-01-05 10:00:00.000', 'C')], '');
        assert(await a.offline.reconcileRecentOpen(openAck('A', '2026-01-02 10:00:00.000', 'Old'), op));
        assert.equal(await b.cache.getList(RECENT), null, 'the other tab\'s newer list is dropped, not rewritten');
    }
}

const tagAck = (id, name) => ({ code: 'ACKNOWLEDGED', tag_id: id, changed: true,
    tag: { id, name, color: '#6d6cf7' } });

async function tagCreates() {
    {
        const { cache, offline } = setup();
        await cache.putList(TAGS, [{ id: 'T-B', name: 'Beta', color: '#000000', aliases: [] }], '');
        const stored = await cache.getList(TAGS);
        await later();
        assert(await offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), createdNow()));
        const rows = (await cache.getList(TAGS)).value;
        assert.deepEqual(rows.map(row => row.id).sort(), ['T-A', 'T-B'], 'a forward create ACK adds the Tag');
        assert.deepEqual(rows.find(row => row.id === 'T-A').aliases, []);
        assert.deepEqual((await cache.getList(TAGS)).readOrder, stored.readOrder,
            'the catalogue keeps the order of its read');
    }
    /* A replayed ACK must not wipe aliases a later read already holds. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(TAGS, [{ id: 'T-A', name: 'Alpha', color: '#6d6cf7', aliases: ['First'] }], '');
        assert(await offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), op));
        assert.deepEqual((await cache.getList(TAGS)).value[0].aliases, ['First'], 'the later row is kept as read');
    }
    /* Deleted on another device and read here before the late ACK. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(TAGS, [{ id: 'T-B', name: 'Beta', color: '#000000', aliases: [] }], '');
        assert(await offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), op));
        assert.equal(await cache.getList(TAGS), null, 'a catalogue read after the create is dropped');
    }
    /* A create that changed nothing (the Tag already existed) cannot prove a row. */
    {
        const { cache, offline } = setup();
        await cache.putList(TAGS, [], '');
        await later();
        assert(await offline.reconcileCreatedTag(Object.assign(tagAck('T-A', 'Alpha'), { changed: false }),
            createdNow()));
        assert.equal(await cache.getList(TAGS), null);
    }
    /* Delete and merge ACKs keep the catalogue's read order, so a later
     * create ACK for an operation queued after that read still patches it. */
    {
        const { cache, offline } = setup();
        await cache.putList(TAGS, [{ id: 'T-X', name: 'X', color: '#000000', aliases: [] },
            { id: 'T-Y', name: 'Y', color: '#000000', aliases: [] },
            { id: 'T-Z', name: 'Z', color: '#000000', aliases: [] }], '');
        const stored = await cache.getList(TAGS);
        await later();
        assert(await offline.reconcileDeletedTag({ code: 'ACKNOWLEDGED', tag_id: 'T-X', changed: true,
            affected_work_ids: [], affected_folder_ids: [] }));
        assert(await offline.reconcileMergedTag({ code: 'ACKNOWLEDGED', tag_id: 'T-Y', canonical_tag_id: 'T-Z',
            changed: true, affected_work_ids: [], affected_folder_ids: [] }));
        assert.deepEqual((await cache.getList(TAGS)).readOrder, stored.readOrder);
        assert(await offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), createdNow()));
        const rows = (await cache.getList(TAGS)).value;
        assert.deepEqual(rows.map(row => row.id).sort(), ['T-A', 'T-Z']);
        assert.deepEqual(rows.find(row => row.id === 'T-Z').aliases, ['Y'], 'the merge alias is kept');
    }
    /* A pending deletion still hides the Tag its create ACK placed. */
    {
        const { cache, offline } = setup();
        await cache.putList(TAGS, [], '');
        await later();
        assert(await offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), createdNow()));
        const pending = { op_id: 'del', operation: 'DELETE_TAG', entity_type: 'tag', entity_id: 'T-A', status: 'pending' };
        assert.deepEqual(globalThis.prksEffectiveTagCatalogue((await cache.getList(TAGS)).value, [pending]), []);
    }
    /* Two tabs: the other tab read the catalogue after the create. */
    {
        const indexedDB = createFakeIndexedDBFactory();
        const a = tab(indexedDB);
        const b = tab(indexedDB);
        const op = createdNow();
        await later();
        await b.cache.putList(TAGS, [{ id: 'T-A', name: 'Alpha', color: '#6d6cf7', aliases: ['Kept'] }], '');
        assert(await a.offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), op));
        assert.deepEqual((await b.cache.getList(TAGS)).value[0].aliases, ['Kept']);
    }
}

const person = (id, name, about) => ({ id, name, about: about || '', aliases: [], groups: [] });
const personAck = (id, name) => ({ code: 'ACKNOWLEDGED', person_id: id, changed: true,
    person: person(id, name), field_revisions: { name: 0, about: 0 } });

async function personCreates() {
    {
        const { cache, offline } = setup();
        await cache.putList(PEOPLE, [person('P-B', 'Beta')], '');
        await later();
        assert(await offline.reconcileCreatedPerson(personAck('P-A', 'Alpha'), createdNow()));
        assert.deepEqual((await cache.getList(PEOPLE)).value.map(row => row.id).sort(), ['P-A', 'P-B']);
        const seeded = await cache.getEntity('person', 'P-A');
        assert.equal(seeded.value.name, 'Alpha', 'a missing detail is seeded');
        assert.deepEqual(seeded.readOrder, readOrder.watermark(),
            'with the order of the ACK, so a later queued ACK can patch it');
    }
    /* The detail and row were read after the create and an edit elsewhere. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(PEOPLE, [person('P-A', 'Alpha', 'Edited elsewhere')], '');
        await cache.putEntity('person', 'P-A', Object.assign(person('P-A', 'Alpha', 'Edited elsewhere'),
            { field_revisions: { name: 0, about: 3 } }));
        assert(await offline.reconcileCreatedPerson(personAck('P-A', 'Alpha'), op));
        assert.equal((await cache.getList(PEOPLE)).value[0].about, 'Edited elsewhere', 'the row is kept as read');
        const detail = (await cache.getEntity('person', 'P-A')).value;
        assert.equal(detail.about, 'Edited elsewhere', 'the detail is kept');
        assert.equal(detail.field_revisions.about, 3, 'with its newer revision');
    }
    /* A later catalogue without the Person may have seen it deleted. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putList(PEOPLE, [person('P-B', 'Beta')], '');
        assert(await offline.reconcileCreatedPerson(personAck('P-A', 'Alpha'), op));
        assert.equal(await cache.getList(PEOPLE), null, 'an unproven catalogue is dropped');
        assert.equal(await cache.getEntity('person', 'P-A'), null, 'and no detail is seeded');
    }
}

/* A catalogue read begun before the create committed cannot publish over
 * a catalogue that already holds the row. */
async function inFlightCatalogue() {
    const { cache, offline } = setup();
    const op = createdNow();
    await later();
    await cache.putList(TAGS, [{ id: 'T-A', name: 'Alpha', color: '#6d6cf7', aliases: [] }], '');
    const before = offline.currentDomainGeneration('tags');
    assert(await offline.reconcileCreatedTag(tagAck('T-A', 'Alpha'), op));
    assert(offline.currentDomainGeneration('tags') > before, 'the ACK fences reads already in flight');
    assert.equal((await cache.getList(TAGS)).value.length, 1);
}

async function main() {
    await recentOpens();
    await tagCreates();
    await personCreates();
    await inFlightCatalogue();
    console.log('All ' + checks + ' Recent open, Tag create and Person create ACK ordering checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
