'use strict';
/* An ACK reconciled by one offline runtime stales the domains of that runtime,
 * never those of the page's production runtime. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const runtimeModule = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/person-metadata-state.js');
const readOrder = require('./lib/read_order.js');
readOrder.install();

const DOMAINS = ['people', 'person-groups', 'folders', 'works-browse', 'recent', 'recently-added',
    'playlists', 'arguments', 'positions', 'concepts', 'tags',
    'research-graph-core', 'research-graph-people'];

function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const offline = runtimeModule.createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}

const generations = read => Object.fromEntries(DOMAINS.map(domain => [domain, read(domain)]));
const production = () => generations(runtimeModule.prksOfflineDomainGeneration);

const CASES = [
    {
        name: 'Person display field',
        expect: ['person-groups', 'research-graph-people', 'arguments', 'works-browse', 'recent',
            'recently-added', 'folders'],
        run: async ({ cache, offline }) => {
            await cache.putEntity('person', 'P', { id: 'P', first_name: 'Ada',
                field_revisions: globalThis.prksNewPersonFieldRevisions() });
            return offline.reconcilePersonField({ code: 'ACKNOWLEDGED', person_id: 'P', field: 'first_name',
                server_revision: 1 }, readOrder.operation({ payload: { field: 'first_name', value: 'Ida' } }));
        },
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
            'recently-added'],
        run: ({ offline }) => offline.reconcileWorkRole({ work_id: 'W', person_id: 'P', role_type: 'Author',
            present: true, credit_name: '', server_revision: 1 }, readOrder.operation()),
    },
    {
        name: 'Work create',
        expect: ['works-browse', 'recently-added', 'folders', 'playlists', 'people', 'person-groups'],
        run: ({ offline }) => offline.reconcileCreatedWork({ work_id: 'W', playlist_id: 'L', role_count: 1 }),
    },
];

async function main() {
    for (const scenario of CASES) {
        const env = setup();
        const before = production();
        assert(await scenario.run(env), scenario.name + ': the ACK applies');
        const own = generations(env.offline.currentDomainGeneration);
        for (const domain of scenario.expect) {
            assert(own[domain] > 0, scenario.name + ': ' + domain + ' of the reconciling runtime is staled');
        }
        assert.deepEqual(production(), before, scenario.name + ': the production runtime is untouched');
        for (const domain of scenario.expect) {
            assert(await env.offline._domainCleanup(domain), scenario.name + ': ' + domain + ' sweep commits');
        }
    }
    console.log('All ' + checks + ' offline instance domain mark checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
