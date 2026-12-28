'use strict';
/* An ACK reconciled by one offline runtime changes exactly the domains whose
 * pages show the change, in that runtime and never in the page's production
 * runtime. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const runtimeModule = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/work-metadata-state.js');
require('../../frontend/js/person-metadata-state.js');
require('../../frontend/js/person-group-state.js');
require('../../frontend/js/position-state.js');
const readOrder = require('./lib/read_order.js');
readOrder.install();

/* domain: [entity kinds, list key] */
const CACHED = {
    people: ['person', 'people:index'],
    'person-groups': ['person-group', 'person-groups:index'],
    folders: ['folder', 'folders:index'],
    'works-browse': [null, 'works-browse:index'],
    recent: [null, 'recent:index'],
    'recently-added': [null, 'recently-added:index'],
    playlists: ['playlist', 'playlists:index'],
    arguments: ['argument', 'arguments:index'],
    positions: ['position', 'positions:index'],
    concepts: ['concept', 'concepts:index'],
    tags: [null, 'tags:index'],
    'research-graph-core': ['research-graph-core', null],
    'research-graph-people': ['research-graph-people', null],
    'note-mentions': ['note-mentions', null],
};
const DOMAINS = Object.keys(CACHED);

function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const offline = runtimeModule.createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}

const generations = read => Object.fromEntries(DOMAINS.map(domain => [domain, read(domain)]));
const production = () => generations(runtimeModule.prksOfflineDomainGeneration);

/** Every cached page, so a sweep that misses one leaves it behind. */
async function seedEveryDomain(cache) {
    for (const [kind, listKey] of Object.values(CACHED)) {
        if (kind) await cache.putEntity(kind, 'ROW', { id: 'ROW' });
        if (listKey) await cache.putList(listKey, [{ id: 'ROW' }]);
    }
}

/** Domains with no cached page left. */
async function emptied(cache) {
    const gone = [];
    for (const [domain, [kind, listKey]] of Object.entries(CACHED)) {
        if ((!kind || !await cache.getEntity(kind, 'ROW')) &&
            (!listKey || !await cache.getList(listKey))) gone.push(domain);
    }
    return gone;
}

const personField = (field, value) => async ({ cache, offline }) => {
    await cache.putEntity('person', 'P', { id: 'P', [field]: 'before',
        field_revisions: globalThis.prksNewPersonFieldRevisions() });
    return offline.reconcilePersonField({ code: 'ACKNOWLEDGED', person_id: 'P', field, server_revision: 1 },
        readOrder.operation({ payload: { field, value } }));
};
const groupField = (field, value) => ({ offline }) => offline.reconcilePersonGroupField({ code: 'ACKNOWLEDGED',
    group_id: 'G', field, server_revision: 1, changed: true }, readOrder.operation({ payload: { field, value } }));

/* An Argument shows the name of each Position it answers, never its description. */
const positionField = field => ({ offline }) => offline.reconcilePositionField({ position_id: 'ROW', field,
    server_revision: 1, changed: true }, readOrder.operation({ base_revision: 0, payload: { field, value: 'New' } }));

/* `expect`: every domain whose pages the ACK patches or drops; a patch also
 * outdates the reads that began before it.
 * `sweeps`: the ACK patches nothing, so every page of the staled domains goes. */
const CASES = [
    {
        name: 'Person display field',
        expect: ['people', 'person-groups', 'research-graph-people', 'arguments', 'works-browse', 'recent',
            'recently-added', 'folders', 'note-mentions'],
        run: personField('first_name', 'Ida'),
    },
    {
        name: 'Person field shown on no other page',
        expect: ['people', 'person-groups'],
        run: personField('about', 'after'),
    },
    {
        name: 'Person create',
        expect: ['note-mentions'],
        contains: true,
        run: async ({ cache, offline }) => {
            await cache.putList('people:index', []);
            await offline.reconcileCreatedPerson({ person_id: 'X', person: { id: 'X' }, changed: true }, readOrder.operation());
            return true;
        },
    },
    {
        name: 'Person delete',
        expect: ['people', 'person-groups', 'research-graph-people', 'note-mentions'],
        run: ({ offline }) => offline.reconcileDeletedPerson({ person_id: 'P' }),
    },
    {
        name: 'Person Group create',
        expect: ['person-groups'],
        run: ({ offline }) => offline.reconcileCreatedPersonGroup({ group_id: 'G', group: { id: 'G', name: 'N' },
            changed: true }, readOrder.operation()),
    },
    {
        name: 'Person Group rename',
        expect: ['people', 'person-groups'],
        run: groupField('name', 'New'),
        after: async cache => assert.equal(await cache.getEntity('person', 'ROW'), null,
            'a cached Person shows the Group name'),
    },
    {
        name: 'Person Group description',
        expect: ['person-groups'],
        run: groupField('description', 'New'),
        after: async cache => assert(await cache.getEntity('person', 'ROW'), 'a cached Person does not show it'),
    },
    {
        name: 'Position create',
        expect: ['positions', 'research-graph-core'],
        run: ({ offline }) => offline.reconcileCreatedPosition({ position_id: 'X', position: { id: 'X', name: 'N' },
            changed: true }, readOrder.operation()),
    },
    {
        name: 'Position rename',
        expect: ['positions', 'arguments'],
        run: positionField('name'),
    },
    {
        name: 'Position description',
        expect: ['positions'],
        run: positionField('description'),
    },
    {
        name: 'Research Note',
        expect: ['concepts', 'arguments', 'research-graph-core', 'research-graph-people', 'note-mentions'],
        run: ({ offline }) => offline.reconcileWorkNote({ work_id: 'W', server_revision: 1, changed: true },
            readOrder.operation({ entity_id: 'W', base_revision: 0, payload: { text: 'A note' } })),
    },
    {
        name: 'Work title',
        expect: ['note-mentions'],
        contains: true,
        run: ({ offline }) => offline.reconcileWorkField({ work_id: 'W', field: 'title', value: 'New', server_revision: 1,
            changed: true }, readOrder.operation({ entity_id: 'W' })),
    },
    {
        name: 'Work filing',
        expect: ['folders', 'recently-added'],
        run: ({ offline }) => offline.reconcileWorkFolder({ code: 'ACKNOWLEDGED', work_id: 'W',
            folder_id: 'F', folder_title: 'Box', changed: true, server_revision: 1 }, readOrder.operation()),
    },
    {
        name: 'Work playlist move',
        expect: ['playlists'],
        run: ({ offline }) => offline.reconcileWorkPlaylist({ code: 'ACKNOWLEDGED', work_id: 'W',
            playlist_id: 'L', playlist_title: 'Talks', changed: true, server_revision: 1 },
        readOrder.operation({ base_revision: 0 })),
    },
    {
        name: 'Work Author role',
        expect: ['people', 'person-groups', 'arguments', 'folders', 'works-browse', 'recent',
            'recently-added', 'playlists', 'research-graph-people'],
        run: ({ offline }) => offline.reconcileWorkRole({ work_id: 'W', person_id: 'P', role_type: 'Author',
            present: true, credit_name: '', server_revision: 1 }, readOrder.operation()),
    },
    {
        name: 'Work create',
        expect: ['works-browse', 'recently-added', 'folders', 'playlists', 'people', 'person-groups', 'note-mentions'],
        sweeps: true,
        run: ({ offline }) => offline.reconcileCreatedWork({ work_id: 'W', playlist_id: 'L', role_count: 1 }),
    },
    {
        name: 'Work delete',
        expect: DOMAINS.filter(domain => domain !== 'positions' && domain !== 'tags'),
        sweeps: true,
        run: ({ offline }) => offline.reconcileDeletedWork({ work_id: 'W' }),
    },
];

async function main() {
    for (const scenario of CASES) {
        const env = setup();
        await seedEveryDomain(env.cache);
        const before = production();
        assert(await scenario.run(env), scenario.name + ': the ACK applies');
        const own = generations(env.offline.currentDomainGeneration);
        // A title also moves the read order of the pages it is patched into.
        assert.deepEqual(DOMAINS.filter(domain => own[domain] > 0 && (!scenario.contains || scenario.expect.includes(domain))).sort(),
            [...scenario.expect].sort(), scenario.name + ': the changed domains of the reconciling runtime');
        assert.deepEqual(production(), before, scenario.name + ': the production runtime is untouched');
        for (const domain of scenario.expect) {
            assert(await env.offline._domainCleanup(domain), scenario.name + ': ' + domain + ' sweep commits');
        }
        if (scenario.sweeps) {
            assert.deepEqual((await emptied(env.cache)).sort(), [...scenario.expect].sort(),
                scenario.name + ': the pages that leave the cache');
        }
        if (scenario.after) await scenario.after(env.cache);
    }
    console.log('All ' + checks + ' offline instance domain mark checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
