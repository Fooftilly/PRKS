'use strict';
/* #1074 / #1425: a delayed or replayed PDF annotation ACK must never replace
 * a newer annotation body, revision or tombstone in the cached snapshot. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { pushCacheHook } = require('./lib/cache_faults.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');

const later = () => new Promise(resolve => setTimeout(resolve, 3));
const readOrder = require('./lib/read_order.js');
const createdNow = readOrder.operation;
readOrder.install();
const KIND = 'work-annotations-snapshot';
const body = (id, text) => ({ id, comment: text });

function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}
function snapshot(rows, knownAbsent, generation) {
    return {
        items: rows.map(([id, , text]) => body(id, text)),
        annotations: rows.map(([id, revision]) => ({ annotation_id: id, revision })),
        known_absent: knownAbsent || {},
        canonical_annotation_set_revision: generation,
    };
}
const ack = (id, revision, text, extra) => ({ code: 'ACKNOWLEDGED', work_id: 'W', annotation_id: id,
    present: text !== null, annotation: text === null ? null : body(id, text), server_revision: revision,
    changed: true, ...(extra || {}) });
async function held(cache, id) {
    const snap = (await cache.getEntity(KIND, 'W')).value;
    const row = snap.annotations.find(r => r.annotation_id === id);
    const item = snap.items.find(i => i.id === id);
    return { revision: row ? row.revision : null, text: item ? item.comment : null,
        absent: snap.known_absent[id] === undefined ? null : snap.known_absent[id] };
}

async function main() {
    /* SET: another device moved A to revision 2 and this browser hydrated it. */
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(KIND, 'W', snapshot([['A', 2, 'newer']], {}, 5));
        assert.equal(await offline.reconcilePdfAnnotation(ack('A', 1, 'older', { canonical_annotation_set_revision: 4 }), op),
            true, 'the operation retires');
        assert.deepEqual(await held(cache, 'A'), { revision: 2, text: 'newer', absent: null },
            'a delayed SET keeps the newer body and revision');
        assert.equal((await cache.getEntity(KIND, 'W')).value.canonical_annotation_set_revision, 5);
    }
    /* The main file changed before the answer came, and both files hold an annotation A. */
    {
        const { cache, offline } = setup();
        const of = asset => ({ ...createdNow(), payload: { annotation_id: 'A', asset_id: asset } });
        await cache.putEntity(KIND, 'W', { ...snapshot([['A', 1, 'of B']], {}, 5), file_path: '/api/assets/AS-B/content?v=1' });
        assert.equal(await offline.reconcilePdfAnnotation(ack('A', 2, 'of A'), of('AS-A')), true, 'the operation retires');
        assert.deepEqual(await held(cache, 'A'), { revision: 1, text: 'of B', absent: null });
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, 'new in B'), of('AS-B')));
        assert.deepEqual(await held(cache, 'A'), { revision: 2, text: 'new in B', absent: null });
    }
    /* DELETE: the snapshot holds A live at revision 3; a revision-2 DELETE is late. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([['A', 3, 'restored']], {}, 7));
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, null), createdNow()));
        assert.deepEqual(await held(cache, 'A'), { revision: 3, text: 'restored', absent: null },
            'a delayed DELETE cannot remove a newer annotation');
    }
    /* Tombstone: A was deleted at revision 4; an older SET cannot revive it. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([], { A: 4 }, 9));
        assert(await offline.reconcilePdfAnnotation(ack('A', 3, 'ghost'), createdNow()));
        assert.deepEqual(await held(cache, 'A'), { revision: null, text: null, absent: 4 },
            'a tombstone outranks an older ACK');
    }
    /* A DELETE whose absence already agrees (a snapshot read before A was
     * created) still records its tombstone, so a delayed SET cannot revive A. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([], {}, 1));
        await later();
        const setOp = createdNow();
        await later();
        /* The create and the delete each advanced the set: generation 3. */
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, null, { canonical_annotation_set_revision: 3 }),
            createdNow()));
        assert.deepEqual(await held(cache, 'A'), { revision: null, text: null, absent: 2 },
            'the agreeing DELETE keeps its tombstone');
        assert.equal((await cache.getEntity(KIND, 'W')).value.canonical_annotation_set_revision, 1,
            'across a gap of two set changes the snapshot keeps its older generation');
        assert(await offline.reconcilePdfAnnotation(ack('A', 1, 'ghost'), setOp));
        assert.deepEqual(await held(cache, 'A'), { revision: null, text: null, absent: 2 },
            'a delayed SET does not revive the deleted annotation');
    }
    /* Equal revision: a live row is never turned into a deletion by a tie. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([['A', 2, 'live']], {}, 3));
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, null), createdNow()));
        assert.equal((await held(cache, 'A')).text, 'live');
    }
    /* Forward SET and DELETE apply. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([['A', 1, 'first']], {}, 1));
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, 'second'), createdNow()));
        assert.deepEqual(await held(cache, 'A'), { revision: 2, text: 'second', absent: null }, 'a forward SET applies');
        assert(await offline.reconcilePdfAnnotation(ack('A', 3, null), createdNow()));
        assert.deepEqual(await held(cache, 'A'), { revision: null, text: null, absent: 3 }, 'a forward DELETE applies');
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, 'second'), createdNow()));
        assert.deepEqual(await held(cache, 'A'), { revision: null, text: null, absent: 3 },
            'a replayed older SET cannot revive it');
    }
    /* CREATE of an id the snapshot does not name: proven by read time. */
    {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([], {}, 1));
        await later();
        assert(await offline.reconcilePdfAnnotation(ack('N', 1, 'new'), createdNow()));
        assert.deepEqual(await held(cache, 'N'), { revision: 1, text: 'new', absent: null },
            'a CREATE on a snapshot read before it applies');
    }
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(KIND, 'W', snapshot([], {}, 1));
        assert(await offline.reconcilePdfAnnotation(ack('N', 1, 'new'), op));
        assert.equal(await cache.getEntity(KIND, 'W'), null,
            'a snapshot read after the CREATE that does not name it is re-hydrated');
    }
    {
        const { cache, offline } = setup();
        const op = createdNow();
        await later();
        await cache.putEntity(KIND, 'W', snapshot([], {}, 1));
        pushCacheHook(cache, 'deleteEntity', () => { throw new Error('quota'); });
        assert.equal(await offline.reconcilePdfAnnotation(ack('N', 1, 'new'), op), false,
            'a snapshot that could not be dropped keeps the operation queued');
    }
    /* A snapshot publish waits for its watermark while an ACK patches the
     * cached snapshot: the older snapshot must not overwrite the patch. */
    {
        const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
            indexedDB: createFakeIndexedDBFactory() }));
        let release;
        const pending = new Promise(resolve => { release = resolve; });
        const offline = createPrksOfflineRuntime({ store: cache, window: null,
            prksRequest: async () => { throw new Error('no reads in this scenario'); },
            syncOrder: { readWatermark: () => pending, operationOrder: readOrder.syncOrder.operationOrder } });
        await cache.putEntity(KIND, 'W', snapshot([['A', 1, 'old']], {}, 1));
        const accepted = snapshot([['A', 1, 'old']], {}, 1);
        const publishing = offline.cacheServerEntity(KIND, 'W', accepted);
        const op = createdNow();
        assert(await offline.reconcilePdfAnnotation(ack('A', 2, 'newer'), op));
        release(readOrder.watermark());
        assert.equal(await publishing, false, 'the held publish is refused');
        assert.deepEqual(await held(cache, 'A'), { revision: 2, text: 'newer', absent: null },
            'the ACK-patched snapshot survives the older publish');
    }
    /* #1472 C3: an ACK without an integer revision is not reconciled. */
    for (const revision of ['1', 1.5, null, undefined]) {
        const { cache, offline } = setup();
        await cache.putEntity(KIND, 'W', snapshot([['A', 1, 'held']], {}, 2));
        assert.equal(await offline.reconcilePdfAnnotation(ack('A', revision, 'other'), createdNow()), false,
            'an ACK at revision ' + (revision === undefined ? 'undefined' : JSON.stringify(revision)) + ' is not reconciled');
        assert.deepEqual(await held(cache, 'A'), { revision: 1, text: 'held', absent: null }, 'the snapshot is untouched');
    }
    console.log('All ' + checks + ' PDF annotation ACK ordering checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
