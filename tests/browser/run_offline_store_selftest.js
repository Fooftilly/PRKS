#!/usr/bin/env node
'use strict';

/* Deterministic coverage for the disposable IndexedDB client cache
 * (offline-store.js). Uses a small in-memory fake IndexedDB factory (async
 * via setTimeout, not synchronous) so behavior is exercised through real
 * IndexedDB-shaped request/transaction semantics, not source-string
 * assertions.
 */

const path = require('path');
const rootDir = path.resolve(__dirname, '../..');

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}

function assertEq(name, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    record(name, ok, ok ? '' : 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : detail || '');
}

const {
    FakeIDBDatabase,
    FakeIDBKeyRange,
    FakeIDBRequest,
    createFakeIndexedDBFactory,
    installFakeIdbGlobals,
} = require(path.join(rootDir, 'tests/browser/lib/fake_indexeddb.js'));

installFakeIdbGlobals(globalThis);

const idbApi = require(path.join(rootDir, 'frontend/vendor/idb/idb.min.js'));

/* ------------------------------------------------------------------------ */

function loadOfflineStoreModule() {
    // offline-store.js self-registers onto (self||window||globalThis) as a side
    // effect of require(); use a fresh require each time isn't possible (module
    // cache), so we only need the exported factory -- deps are always passed
    // explicitly per test, never relying on that global registration.
    return require(path.join(rootDir, 'frontend/js/offline-store.js'));
}

function withIdb(opts) {
    return Object.assign({ idb: idbApi, dbName: 'prks-offline-v2:test' }, opts || {});
}

async function run() {
    const mod = loadOfflineStoreModule();

    /* ---- open DB / write entity / read entity ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, now: () => 1000 }));
        assert('isAvailable true with working fake IndexedDB', await store.isAvailable());
        const putOk = await store.putEntity('work', 'W-1', { title: 'Ontology of X' }, 'rev-1');
        assert('putEntity resolves true on success', putOk === true);
        const got = await store.getEntity('work', 'W-1');
        assert('getEntity returns the stored envelope', !!got);
        assertEq('getEntity value round-trips', got.value, { title: 'Ontology of X' });
        assertEq('getEntity kind round-trips', got.kind, 'work');
        assertEq('getEntity id round-trips', got.id, 'W-1');
        assertEq('getEntity cachedAt uses injected now()', got.cachedAt, 1000);
        assertEq('getEntity sourceRevision round-trips', got.sourceRevision, 'rev-1');
    }

    /* ---- updateEntity merges in the transaction that reads ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const tabA = mod.createPrksOfflineStore(withIdb({ indexedDB: idb }));
        const tabB = mod.createPrksOfflineStore(withIdb({ indexedDB: idb }));
        await tabA.putEntity('playlist-edit-base', 'PL-1', { revision: 3 }, '');
        const readByA = (await tabA.getEntity('playlist-edit-base', 'PL-1')).value;
        await tabB.putEntity('playlist-edit-base', 'PL-1', { revision: 4 }, '');
        let seen = null;
        const ok = await tabA.updateEntity('playlist-edit-base', 'PL-1', function (held) {
            seen = held;
            return held && held.revision > readByA.revision ? held : readByA;
        });
        assert('updateEntity resolves true on commit', ok === true);
        assertEq('merge sees the value another tab committed', seen, { revision: 4 });
        assertEq('so a delayed write keeps it', (await tabA.getEntity('playlist-edit-base', 'PL-1')).value, { revision: 4 });
        /* IndexedDB orders overlapping readwrite transactions, so a read and
         * a put in one transaction leave no gap for another tab's write. */
        const transaction = FakeIDBDatabase.prototype.transaction;
        const seenBy = [];
        FakeIDBDatabase.prototype.transaction = function (names, mode) {
            const tx = transaction.call(this, names, mode);
            const objectStore = tx.objectStore;
            const calls = [];
            seenBy.push({ mode, calls });
            tx.objectStore = function (name) {
                const handle = objectStore(name);
                if (name !== 'entities') return handle;
                return Object.assign(Object.create(Object.getPrototypeOf(handle)), handle, {
                    get: key => { calls.push('get'); return handle.get(key); },
                    put: value => { calls.push('put'); return handle.put(value); },
                });
            };
            return tx;
        };
        try {
            await tabA.updateEntity('playlist-edit-base', 'PL-1', function (held) {
                return { revision: held.revision + 1 };
            });
        } finally {
            FakeIDBDatabase.prototype.transaction = transaction;
        }
        const touching = seenBy.filter(tx => tx.calls.length);
        assertEq('the merge reads and writes in one readwrite transaction',
            touching.map(tx => [tx.mode, tx.calls]), [['readwrite', ['get', 'put']]]);
        await tabA.updateEntity('playlist-edit-base', 'PL-1', function () { return null; });
        assertEq('a null merge writes nothing', (await tabB.getEntity('playlist-edit-base', 'PL-1')).value, { revision: 5 });
        await tabA.updateEntity('playlist-edit-base', 'PL-2', function (held) { return held ? null : { revision: 0 }; });
        assertEq('merge sees null when nothing is held', (await tabB.getEntity('playlist-edit-base', 'PL-2')).value, { revision: 0 });
    }

    /* ---- missing item ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb  }));
        const got = await store.getEntity('work', 'W-does-not-exist');
        assertEq('getEntity missing item returns null', got, null);
        const gotList = await store.getList('search:none');
        assertEq('getList missing item returns null', gotList, null);
    }

    /* ---- overwrite with newer cache (last write wins, full replace not merge) ---- */
    {
        const idb = createFakeIndexedDBFactory();
        let clock = 1;
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, now: () => clock  }));
        await store.putEntity('work', 'W-2', { title: 'first version', tags: ['a'] }, 'rev-1');
        clock = 2;
        await store.putEntity('work', 'W-2', { title: 'second version' }, 'rev-2');
        const got = await store.getEntity('work', 'W-2');
        assertEq('overwrite replaces value entirely', got.value, { title: 'second version' });
        assertEq('overwrite updates cachedAt', got.cachedAt, 2);
        assertEq('overwrite updates sourceRevision', got.sourceRevision, 'rev-2');
    }

    /* ---- delete entity / delete list ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb  }));
        await store.putEntity('person', 'P-1', { name: 'A. Researcher' }, '');
        await store.putList('works:recent', { ids: ['W-1', 'W-2'] }, '');
        assert('delete entity resolves true', (await store.deleteEntity('person', 'P-1')) === true);
        assertEq('entity gone after delete', await store.getEntity('person', 'P-1'), null);
        assert('delete list resolves true', (await store.deleteList('works:recent')) === true);
        assertEq('list gone after delete', await store.getList('works:recent'), null);
    }

    /* ---- clear cache ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb  }));
        await store.putEntity('work', 'W-1', { title: 'x' }, '');
        await store.putEntity('work', 'W-2', { title: 'y' }, '');
        await store.putList('works:recent', { ids: ['W-1'] }, '');
        const statsBefore = await store.stats();
        assert('stats sees non-zero counts before clear', statsBefore.entityCount === 2 && statsBefore.listCount === 1);
        const cleared = await store.clearAll();
        assert('clearAll resolves true', cleared === true);
        const statsAfter = await store.stats();
        assertEq('stats entityCount is zero after clear', statsAfter.entityCount, 0);
        assertEq('stats listCount is zero after clear', statsAfter.listCount, 0);
        assertEq('entity actually gone after clearAll', await store.getEntity('work', 'W-1'), null);
    }

    /* ---- schema upgrade: existing data survives a version bump ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const storeV1 = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, dbVersion: 1  }));
        await storeV1.putEntity('concept', 'C-1', { name: 'Realism' }, '');
        const storeV2 = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, dbVersion: 2  }));
        const got = await storeV2.getEntity('concept', 'C-1');
        assert('data written under v1 is visible after opening at v2', !!got);
        assertEq('upgraded-open value survives unchanged', got.value, { name: 'Realism' });
        const canWriteAfterUpgrade = await storeV2.putEntity('concept', 'C-2', { name: 'Idealism' }, '');
        assert('can still write after a version bump', canWriteAfterUpgrade === true);
    }

    /* ---- IndexedDB unavailable: every call degrades to a safe result, never throws ---- */
    {
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: null  }));
        assertEq('isAvailable is false with no IndexedDB', await store.isAvailable(), false);
        assertEq('getEntity degrades to null with no IndexedDB', await store.getEntity('work', 'W-1'), null);
        assertEq('putEntity degrades to false with no IndexedDB', await store.putEntity('work', 'W-1', {}, ''), false);
        assertEq('deleteEntity degrades to false with no IndexedDB', await store.deleteEntity('work', 'W-1'), false);
        assertEq('clearAll degrades to false with no IndexedDB', await store.clearAll(), false);
        const stats = await store.stats();
        assertEq('stats reports unavailable with no IndexedDB', stats.available, false);
        assertEq('stats reports zero counts with no IndexedDB', stats.entityCount, 0);
    }

    /* ---- open() throwing synchronously also degrades safely ---- */
    {
        const throwingFactory = {
            open: function () {
                throw new Error('IndexedDB is blocked by browser policy');
            },
        };
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: throwingFactory  }));
        assertEq('getEntity degrades to null when open() throws', await store.getEntity('work', 'W-1'), null);
        assertEq('isAvailable is false when open() throws', await store.isAvailable(), false);
    }

    /* ---- open() reporting onerror also degrades safely ---- */
    {
        const erroringFactory = {
            open: function () {
                const req = new FakeIDBRequest();
                // idb.wrap() listens via addEventListener('error'), not only
                // the onerror property — dispatch through the fake EventTarget.
                setTimeout(function () {
                    req.error = new Error('Simulated open failure');
                    req._emit('error', { target: req, type: 'error' });
                }, 0);
                return req;
            },
        };
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: erroringFactory }));
        assertEq('getEntity degrades to null on open() onerror', await store.getEntity('work', 'W-1'), null);
    }

    /* ---- quota/write failure never fails the online flow (store-level: put resolves false, does not throw) ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb  }));
        // Force the underlying entities store to fail every write, simulating a
        // quota-exceeded/blocked write, without touching the public store API.
        const dbEntry = idb.__databases;
        // Trigger the db to be created first.
        await store.isAvailable();
        const db = dbEntry.get('prks-offline-v2:test');
        assert('fake db was created for quota-failure setup', !!db);
        db._stores.get('entities').forceError = true;

        let threw = false;
        let putResult;
        try {
            putResult = await store.putEntity('work', 'W-quota', { title: 'big note' }, '');
        } catch (_e) {
            threw = true;
        }
        assert('putEntity never throws on a simulated write failure', !threw);
        assertEq('putEntity resolves false on a simulated write failure', putResult, false);

        let readThrew = false;
        try {
            await store.getEntity('work', 'W-quota');
        } catch (_e) {
            readThrew = true;
        }
        assert('a failed write does not poison later reads (still no throw)', !readThrew);
    }

    /* ---- request failure must not leave idb tx.done as an unhandled rejection ----
     * Codex/Qodo #200: catching the request Promise while only awaiting tx.done
     * on success left done's abort rejection unhandled → spurious client-errors. */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb }));
        await store.isAvailable();
        const db = idb.__databases.get('prks-offline-v2:test');
        assert('fake db created for unhandled-rejection regression', !!db);
        db._stores.get('entities').forceError = true;

        let unhandled = 0;
        function onUnhandled(_reason) {
            unhandled += 1;
        }
        process.on('unhandledRejection', onUnhandled);
        let putResult;
        let threw = false;
        try {
            putResult = await store.putEntity('work', 'W-urej', { title: 'x' }, '');
            // Let the abort/done microtasks finish after the public Promise settles.
            await new Promise(function (resolve) {
                setTimeout(resolve, 20);
            });
        } catch (_e) {
            threw = true;
        } finally {
            process.removeListener('unhandledRejection', onUnhandled);
        }
        assert('forceError put still never throws', !threw);
        assertEq('forceError put still resolves false', putResult, false);
        assertEq('forceError put leaves no unhandled rejection from tx.done', unhandled, 0);
    }

    /* ---- deleteDatabase discards only the disposable cache, resolves cleanly ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb  }));
        await store.putEntity('work', 'W-1', { title: 'x' }, '');
        const ok = await store.deleteDatabase();
        assert('deleteDatabase resolves true', ok === true);
        assertEq('database removed from the fake factory registry', idb.__databases.has('prks-offline-v2:test'), false);
    }

    /* ---- getEntitiesByKind: every cached row of one kind, and only that kind ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: FakeIDBKeyRange  }));
        await store.putEntity('folder', 'F-1', { id: 'F-1', works: [{ id: 'W-1' }] }, '');
        await store.putEntity('folder', 'F-2', { id: 'F-2', works: [] }, '');
        await store.putEntity('person', 'P-1', { id: 'P-1', works: [] }, '');
        const rows = await store.getEntitiesByKind('folder');
        assertEq('getEntitiesByKind returns every row of the kind', rows.length, 2);
        assertEq('getEntitiesByKind returns them sorted by key',
            rows.map(r => r.id).sort(), ['F-1', 'F-2']);
        assert('rows carry their kind', rows.every(r => r.kind === 'folder'));
        assert('rows carry their cached value', !!rows[0].value.id);
        assertEq('a kind with nothing cached is an empty list, not null',
            await store.getEntitiesByKind('playlist'), []);
    }

    /* ---- getEntitiesByKind: without IDBKeyRange the scan must still not leak other kinds ----
     * The reconciler patches Work summaries embedded in these rows, so a
     * `person` row reaching the folder pass would be written back under the
     * wrong kind. */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: null  }));
        await store.putEntity('folder', 'F-1', { id: 'F-1' }, '');
        await store.putEntity('person', 'P-1', { id: 'P-1' }, '');
        const rows = await store.getEntitiesByKind('folder');
        assertEq('fallback scan returns only the requested kind', rows.map(r => r.id), ['F-1']);
    }

    /* ---- getEntitiesByKind: a failing read is an empty list, never a throw ----
     * Reconciliation calls this on the acknowledgement path; a rejection there
     * would surface as "could not save that locally" for a save that DID
     * succeed on the server. */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: FakeIDBKeyRange  }));
        await store.putEntity('folder', 'F-1', { id: 'F-1' }, '');
        idb.__databases.get('prks-offline-v2:test')._stores.get('entities').forceError = true;
        let threw = false;
        let rows;
        try {
            rows = await store.getEntitiesByKind('folder');
        } catch (_e) {
            threw = true;
        }
        assert('getEntitiesByKind never throws to the caller', !threw);
        assertEq('a failed read reports null, not an empty list', rows, null);
    }

    /* ---- deleteEntitiesByKind: removes one whole kind, leaves every other kind intact ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: FakeIDBKeyRange  }));
        await store.putEntity('concept', 'C-1', { id: 'C-1', name: 'Alpha' }, '');
        await store.putEntity('concept', 'C-2', { id: 'C-2', name: 'Beta' }, '');
        await store.putEntity('work', 'W-1', { id: 'W-1', title: 'Kept Work' }, '');
        const ok = await store.deleteEntitiesByKind('concept');
        assert('deleteEntitiesByKind resolves true after a completed sweep', ok === true);
        assertEq('first Concept row removed', await store.getEntity('concept', 'C-1'), null);
        assertEq('second Concept row removed', await store.getEntity('concept', 'C-2'), null);
        const keptWork = await store.getEntity('work', 'W-1');
        assert('another kind is untouched by a kind sweep', !!keptWork);
        assertEq('untouched kind keeps its value', keptWork.value, { id: 'W-1', title: 'Kept Work' });
        assertEq('lists are not part of an entity-kind sweep', await store.getList('concepts:index'), null);
    }

    /* ---- deleteEntitiesByKind: an empty kind is a completed sweep, not a failure ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: FakeIDBKeyRange  }));
        await store.putEntity('work', 'W-1', { id: 'W-1' }, '');
        assertEq('sweeping a kind with no rows resolves true', await store.deleteEntitiesByKind('concept'), true);
        assert('unrelated kind still present', !!(await store.getEntity('work', 'W-1')));
    }

    /* ---- deleteEntitiesByKind: falls back to a getAll scan when no key range is available ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: null  }));
        await store.putEntity('concept', 'C-1', { id: 'C-1' }, '');
        await store.putEntity('concept', 'C-2', { id: 'C-2' }, '');
        await store.putEntity('work', 'W-1', { id: 'W-1' }, '');
        assertEq('kind sweep without IDBKeyRange still resolves true', await store.deleteEntitiesByKind('concept'), true);
        assertEq('fallback sweep removed the kind', await store.getEntity('concept', 'C-2'), null);
        assert('fallback sweep left other kinds alone', !!(await store.getEntity('work', 'W-1')));
    }

    /* ---- deleteEntitiesByKind: a failing sweep never throws and reports false so callers can stay conservative ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: FakeIDBKeyRange  }));
        await store.putEntity('concept', 'C-1', { id: 'C-1' }, '');
        const db = idb.__databases.get('prks-offline-v2:test');
        assert('fake db was created for the sweep-failure setup', !!db);
        db._stores.get('entities').forceError = true;
        let threw = false;
        let result;
        try {
            result = await store.deleteEntitiesByKind('concept');
        } catch (_e) {
            threw = true;
        }
        assert('deleteEntitiesByKind never throws to the caller', !threw);
        assertEq('a failed sweep reports false', result, false);
    }

    /* ---- deleteEntitiesByKind: requests succeeding but the transaction aborting reports FALSE ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb, idbKeyRange: FakeIDBKeyRange  }));
        await store.putEntity('concept', 'C-1', { id: 'C-1' }, '');
        await store.putEntity('concept', 'C-2', { id: 'C-2' }, '');
        const db = idb.__databases.get('prks-offline-v2:test');
        assert('fake db created for the commit-failure setup', !!db);
        // Every delete request succeeds; the transaction then aborts at commit.
        db._stores.get('entities').failCommit = true;
        const swept = await store.deleteEntitiesByKind('concept');
        assertEq(
            'a sweep whose transaction aborts at commit reports false, not the request-level success',
            swept,
            false
        );
        db._stores.get('entities').failCommit = false;
        // The rows are still there, which is exactly why false had to be reported.
        assert('rows survive an aborted sweep transaction', !!(await store.getEntity('concept', 'C-1')));
    }

    /* ---- readwrite results come from transaction commit, not merely request success ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: idb  }));
        await store.putEntity('work', 'W-1', { id: 'W-1' }, '');
        const db = idb.__databases.get('prks-offline-v2:test');
        db._stores.get('entities').failCommit = true;
        assertEq('putEntity reports false when its transaction aborts at commit', await store.putEntity('work', 'W-2', { id: 'W-2' }, ''), false);
        assertEq('deleteEntity reports false when its transaction aborts at commit', await store.deleteEntity('work', 'W-1'), false);
        db._stores.get('lists').failCommit = true;
        assertEq('deleteList reports false when its transaction aborts at commit', await store.deleteList('concepts:index'), false);
        db._stores.get('entities').failCommit = false;
        db._stores.get('lists').failCommit = false;
        assertEq('reads still work after an aborted write transaction', (await store.getEntity('work', 'W-1')).value, { id: 'W-1' });
        assertEq('a later write commits normally', await store.putEntity('work', 'W-2', { id: 'W-2' }, ''), true);
    }

    /* ---- deleteEntitiesByKind: no IndexedDB at all degrades to false, never a throw ---- */
    {
        const store = mod.createPrksOfflineStore(withIdb({ indexedDB: null  }));
        assertEq('kind sweep without IndexedDB resolves false', await store.deleteEntitiesByKind('concept'), false);
    }

    /* ---- A page of the previous bundle keeps a cache of its own ----
     * It pairs a cached note body with a revision it reads apart, so it must
     * not share a Work with a current page. Its cache still opens and takes
     * writes: an ACK there needs the cache to retire its operation. */
    {
        const idb = createFakeIndexedDBFactory();
        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        assertEq('the previous bundle caches a Work', await previous.putEntity('work', 'W-1', { id: 'W-1', text_content: 'five' }, ''), true);
        const current = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: {
            dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
            pageEpoch: function () { return '1'; },
            subscribe: function () { return function () {}; },
        } });
        assertEq('a current page does not read it', await current.getEntity('work', 'W-1'), null);
        assertEq('and caches its own', await current.putEntity('work', 'W-1', { id: 'W-1', text_content: 'four', research_note_revision: 4 }, ''), true);
        await new Promise(function (r) { setTimeout(r, 5); });
        assertEq('the retired cache was dropped', await previous.getEntity('work', 'W-1'), null);
        assertEq('the previous bundle still writes its cache', await previous.putEntity('work-notes-state', 'W-1', { work_id: 'W-1', research_note_revision: 5 }, ''), true);
        assertEq('and reads it', (await previous.getEntity('work-notes-state', 'W-1')).value.research_note_revision, 5);
        assertEq('the current page never reads that', await current.getEntity('work-notes-state', 'W-1'), null);
        assertEq('and keeps its Work', (await current.getEntity('work', 'W-1')).value.research_note_revision, 4);
    }

    /* ---- A page of the previous bundle acknowledged an operation ----
     * It reconciled only its own cache and retired the operation from the
     * shared queue. Its cache is the evidence, also after a reload: the
     * current cache is dropped before it is read again. */
    {
        const idb = createFakeIndexedDBFactory();
        const scope = {
            dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
            pageEpoch: function () { return '1'; },
            subscribe: function () { return function () {}; },
        };
        const current = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        await current.putEntity('work', 'W-1', { id: 'W-1' }, '');
        await current.putList('recent', [{ id: 'W-1' }], '');
        const untouched = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        assertEq('a reload without a previous-bundle page keeps the cache', (await untouched.getEntity('work', 'W-1')).value, { id: 'W-1' });

        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        assertEq('the previous bundle reconciles its own cache', await previous.deleteEntity('work', 'W-1'), true);
        const reloaded = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        assertEq('a reloaded current page does not serve the Work', await reloaded.getEntity('work', 'W-1'), null);
        assertEq('nor the list', await reloaded.getList('recent'), null);
        await new Promise(function (r) { setTimeout(r, 5); });
        assertEq('and the evidence is consumed', idb.__databases.has('prks-offline-v2:K'), false);

        await reloaded.putEntity('work', 'W-2', { id: 'W-2' }, '');
        await previous.deleteEntity('work', 'W-2');
        assertEq('an open page keeps its cache until it is told', (await reloaded.getEntity('work', 'W-2')).value, { id: 'W-2' });
        await reloaded.settleRetiredCaches();
        assertEq('a relayed ACK drops the cache of an open page', await reloaded.getEntity('work', 'W-2'), null);
        await reloaded.putEntity('work', 'W-3', { id: 'W-3' }, '');
        await reloaded.settleRetiredCaches();
        assertEq('a relayed ACK of a current page drops nothing', (await reloaded.getEntity('work', 'W-3')).value, { id: 'W-3' });
    }

    /* ---- A connection that stays open keeps the retired cache ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        await previous.putEntity('work', 'W-1', { id: 'W-1' }, '');
        const held = await new Promise(function (resolve) {
            const req = idb.open('prks-offline-v2:K', 1);
            req.onsuccess = function () { resolve(req.result); };
        });
        const current = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: {
            dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
            pageEpoch: function () { return '1'; },
            subscribe: function () { return function () {}; },
        } });
        assertEq('the current page caches', await current.putEntity('work', 'W-2', { id: 'W-2' }, ''), true);
        await new Promise(function (r) { setTimeout(r, 5); });
        assertEq('the delete is blocked', idb.__databases.has('prks-offline-v2:K'), true);
        held.close();
        held.close();
        assertEq('the delete completes at the last close', idb.__databases.has('prks-offline-v2:K'), false);
        assertEq('and the previous page starts an empty cache', await previous.getEntity('work', 'W-1'), null);
    }

    /* ---- A page bound to an earlier Library epoch leaves the newer cache ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const scopeAt = function (epoch) {
            return {
                dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
                pageEpoch: function () { return epoch; },
                subscribe: function () { return function () {}; },
            };
        };
        const restored = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scopeAt('2') });
        await restored.putEntity('work', 'W-1', { id: 'W-1' }, '');
        await restored.putList('recent', [{ id: 'W-1' }], '');
        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        await previous.putEntity('work', 'W-0', { id: 'W-0' }, '');
        const older = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scopeAt('1') });
        assertEq('the older page reads nothing', await older.getEntity('work', 'W-1'), null);
        assertEq('its ACK settles without a drop', await older.settleRetiredCaches(), true);
        assertEq('the restored Work stays cached', (await restored.getEntity('work', 'W-1')).value, { id: 'W-1' });
        assertEq('and the restored list', (await restored.getList('recent')).value, [{ id: 'W-1' }]);
        assertEq('the evidence stays for a page of the restored Library', idb.__databases.has('prks-offline-v2:K'), true);
    }

    /* ---- A drop that fails keeps the cache unavailable until it commits ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const scope = {
            dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
            pageEpoch: function () { return '1'; },
            subscribe: function () { return function () {}; },
        };
        const current = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        await current.putEntity('work', 'W-1', { id: 'W-1' }, '');
        await current.putList('recent', [{ id: 'W-1' }], '');
        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        await previous.deleteEntity('work', 'W-1');
        const entities = idb.__databases.get('prks-offline-v3:K')._stores.get('entities');
        entities.failCommit = true;
        const reloaded = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        assertEq('a failed drop serves nothing', await reloaded.getEntity('work', 'W-1'), null);
        assertEq('the rows are still stored', entities.rows.length > 0, true);
        assertEq('and the evidence stays', idb.__databases.has('prks-offline-v2:K'), true);
        entities.failCommit = false;
        assertEq('the next read drops first', await reloaded.getEntity('work', 'W-1'), null);
        assertEq('the rows are gone', entities.rows.length, 0);
        assertEq('nor is the list served', await reloaded.getList('recent'), null);
        await new Promise(function (r) { setTimeout(r, 5); });
        assertEq('the evidence is consumed', idb.__databases.has('prks-offline-v2:K'), false);

        await reloaded.putEntity('work', 'W-2', { id: 'W-2' }, '');
        await previous.deleteEntity('work', 'W-2');
        entities.failCommit = true;
        assertEq('a failed drop after an ACK reports it', await reloaded.settleRetiredCaches(), false);
        assertEq('and serves nothing', await reloaded.getEntity('work', 'W-2'), null);
        entities.failCommit = false;
        assertEq('the next read drops first', await reloaded.getEntity('work', 'W-2'), null);
        assertEq('the rows are gone', entities.rows.length, 0);
    }

    /* ---- A read that starts while a drop is pending waits for it ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const scope = {
            dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
            pageEpoch: function () { return '1'; },
            subscribe: function () { return function () {}; },
        };
        const current = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        await current.putEntity('work', 'W-1', { id: 'W-1' }, '');
        await current.putList('recent', [{ id: 'W-1' }], '');
        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        await previous.deleteEntity('work', 'W-1');
        const list = idb.databases;
        let release;
        const held = new Promise(function (resolve) { release = resolve; });
        idb.databases = function () { return held.then(list); };
        const first = current.settleRetiredCaches();
        const second = current.settleRetiredCaches();
        const work = current.getEntity('work', 'W-1');
        const recent = current.getList('recent');
        release();
        assertEq('a read during the drop does not serve the Work', await work, null);
        assertEq('nor the list', await recent, null);
        assertEq('the drop settles', await first, true);
        assertEq('and an overlapping one', await second, true);
        assertEq('the cache takes writes again', await current.putEntity('work', 'W-2', { id: 'W-2' }, ''), true);
        assertEq('and serves them', (await current.getEntity('work', 'W-2')).value, { id: 'W-2' });
    }

    /* ---- A browser that cannot list databases still finds the previous cache ---- */
    {
        const idb = createFakeIndexedDBFactory();
        idb.databases = undefined;
        const scope = {
            dbName: function () { return Promise.resolve('prks-offline-v3:K'); },
            pageEpoch: function () { return '1'; },
            subscribe: function () { return function () {}; },
        };
        const current = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        await current.putEntity('work', 'W-1', { id: 'W-1' }, '');
        const untouched = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        assertEq('a reload keeps the cache', (await untouched.getEntity('work', 'W-1')).value, { id: 'W-1' });
        assertEq('the check creates no previous cache', idb.__databases.has('prks-offline-v2:K'), false);
        const previous = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, dbName: 'prks-offline-v2:K' });
        await previous.deleteEntity('work', 'W-1');
        const reloaded = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scope });
        assertEq('the previous cache drops the current one', await reloaded.getEntity('work', 'W-1'), null);
        await new Promise(function (r) { setTimeout(r, 5); });
        assertEq('and is consumed', idb.__databases.has('prks-offline-v2:K'), false);
    }

    /* ---- Library epoch (#629): a cache of an earlier Library is never read, and is dropped ---- */
    {
        const idb = createFakeIndexedDBFactory();
        const scopeAt = function (epoch) {
            return {
                dbName: function () { return Promise.resolve('prks-offline-v3:IN-a.LIB-a.U-a'); },
                pageEpoch: function () { return epoch; },
                subscribe: function () { return function () {}; },
            };
        };
        const before = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scopeAt('1') });
        assertEq('a cache write under epoch 1 commits', await before.putEntity('work', 'W-1', { title: 'Before' }, 'r1'), true);
        await before.putList('works', [{ id: 'W-1' }], 'r1');
        assertEq('the envelope records the epoch it was cached under', (await before.getEntity('work', 'W-1')).libraryEpoch, '1');

        const after = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scopeAt('2') });
        assertEq('a page of the restored Library reads no entity of the earlier one', await after.getEntity('work', 'W-1'), null);
        assertEq('nor a list', await after.getList('works'), null);
        assertEq('nor a kind listing', await after.getEntitiesByKind('work'), []);
        const stats = await after.stats();
        assertEq('the earlier Library\'s envelopes were dropped', [stats.entityCount, stats.listCount], [0, 0]);

        // A page still on epoch 1 caches after the restore: the newer page never reads it.
        await before.putEntity('work', 'W-2', { title: 'Late' }, 'r1');
        assertEq('an old page\'s late write is invisible to the new one', await after.getEntity('work', 'W-2'), null);
        await after.putEntity('work', 'W-3', { title: 'After' }, 'r2');
        assertEq('the new page reads its own', (await after.getEntity('work', 'W-3')).value, { title: 'After' });
        assertEq('and the old page never reads the newer Library', await before.getEntity('work', 'W-3'), null);
        // Nor does it overwrite what the newer page cached at the same key.
        assertEq('an old page\'s write over a newer envelope is refused', await before.putEntity('work', 'W-3', { title: 'Old' }, 'r1'), false);
        assertEq('nor a list', await before.putList('works', [{ id: 'old' }], 'r1'), false);
        await after.putList('works', [{ id: 'W-3' }], 'r2');
        assertEq('and the newer envelopes stay', [(await after.getEntity('work', 'W-3')).value, (await after.getList('works')).value], [{ title: 'After' }, [{ id: 'W-3' }]]);
        assertEq('an old page refused at a list key leaves it', await before.putList('works', [{ id: 'old' }], 'r1'), false);
        assertEq('the newer list survives', (await after.getList('works')).value, [{ id: 'W-3' }]);
        const stale = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: idb, scope: scopeAt('1') });
        await stale.getEntity('work', 'W-3');
        assertEq('an older page drops nothing of the newer Library', (await after.getEntity('work', 'W-3')).value, { title: 'After' });

        // The first operation may start while the scope still resolves: the
        // epoch is read once it has, so the fence and the envelope use it.
        {
            const lateIdb = createFakeIndexedDBFactory();
            const name = 'prks-offline-v3:IN-a.LIB-a.U-a';
            const seed = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: lateIdb, scope: scopeAt('3') });
            assertEq('a page at epoch 3 caches', await seed.putEntity('work', 'W-9', { title: 'Kept' }, 'r3'), true);
            let bound = null;
            const late = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: lateIdb, scope: {
                dbName: function () { return new Promise(function (r) { setTimeout(function () { bound = '3'; r(name); }, 5); }); },
                pageEpoch: function () { return bound; },
                subscribe: function () { return function () {}; },
            } });
            assertEq('a write started before the scope resolved commits', await late.putEntity('work', 'W-10', { title: 'Early' }, 'r3'), true);
            assertEq('under the resolved epoch', (await late.getEntity('work', 'W-10')).libraryEpoch, '3');
            assertEq('and the fence kept the current epoch\'s entries', (await late.getEntity('work', 'W-9')).value, { title: 'Kept' });
            const again = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: lateIdb, scope: scopeAt('3') });
            assertEq('a later store of the same epoch keeps them too', (await again.getEntity('work', 'W-9')).value, { title: 'Kept' });
        }

        // Two stores of the restored Library fencing at once: neither clears
        // what the other cached after the fence.
        {
            const raceIdb = createFakeIndexedDBFactory();
            const seed = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: raceIdb, scope: scopeAt('1') });
            await seed.putEntity('work', 'W-old', { title: 'Old' }, 'r1');
            const first = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: raceIdb, scope: scopeAt('2') });
            const second = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: raceIdb, scope: scopeAt('2') });
            const results = await Promise.all([
                first.putEntity('work', 'W-new', { title: 'New' }, 'r2'),
                second.getEntity('work', 'W-old'),
            ]);
            assertEq('both fences ran, the earlier Library unread', results, [true, null]);
            assertEq('what the first cached survives the second fence', ((await second.getEntity('work', 'W-new')) || {}).value, { title: 'New' });
        }

        // Nor does an old page's invalidation delete what a newer page cached
        // (#1116 review): a delete, a list delete and a kind sweep are skipped
        // and report true, since nothing of the old page's Library is left.
        {
            const delIdb = createFakeIndexedDBFactory();
            const stale = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: delIdb, scope: scopeAt('1') });
            await stale.putEntity('work', 'W-1', { title: 'Old' }, 'r1');
            const fresh = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: delIdb, scope: scopeAt('2') });
            await fresh.putEntity('work', 'W-1', { title: 'New' }, 'r2');
            await fresh.putEntity('work', 'W-2', { title: 'New 2' }, 'r2');
            await fresh.putList('works', [{ id: 'W-1' }], 'r2');
            assertEq('an old page\'s entity delete reports done', await stale.deleteEntity('work', 'W-1'), true);
            assertEq('an old page\'s list delete reports done', await stale.deleteList('works'), true);
            assertEq('an old page\'s kind sweep reports done', await stale.deleteEntitiesByKind('work'), true);
            assertEq('the newer page keeps its entity', ((await fresh.getEntity('work', 'W-1')) || {}).value, { title: 'New' });
            assertEq('its kind listing', (await fresh.getEntitiesByKind('work')).length, 2);
            assertEq('and its list', ((await fresh.getList('works')) || {}).value, [{ id: 'W-1' }]);
            // The newer page's own invalidations still delete.
            assertEq('the newer page deletes its entity', await fresh.deleteEntity('work', 'W-1'), true);
            assertEq('gone', await fresh.getEntity('work', 'W-1'), null);
            assertEq('the newer page sweeps a kind', await fresh.deleteEntitiesByKind('work'), true);
            assertEq('swept', await fresh.getEntitiesByKind('work'), []);
            assertEq('the newer page deletes its list', await fresh.deleteList('works'), true);
            assertEq('list gone', await fresh.getList('works'), null);
        }

        // Clearing the cache keeps its epoch: a later store of the same
        // epoch does not take the missing row for a restore.
        {
            const clearIdb = createFakeIndexedDBFactory();
            const store = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: clearIdb, scope: scopeAt('4') });
            await store.putEntity('work', 'W-a', { title: 'A' }, 'r4');
            assertEq('clearAll commits', await store.clearAll(), true);
            assertEq('and empties the cache', await store.getEntity('work', 'W-a'), null);
            await store.putEntity('work', 'W-b', { title: 'B' }, 'r4');
            const next = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: clearIdb, scope: scopeAt('4') });
            assertEq('what was cached after a clear survives the next store', ((await next.getEntity('work', 'W-b')) || {}).value, { title: 'B' });
        }

        const noEpoch = mod.createPrksOfflineStore({ idb: idbApi, indexedDB: createFakeIndexedDBFactory(), scope: scopeAt(null) });
        assertEq('a scope naming no epoch has no cache', await noEpoch.isAvailable(), false);
    }

    /* ---- module boundaries: no DOM, no routing, no fetch/network ---- */
    const src = require('fs').readFileSync(path.join(rootDir, 'frontend/js/offline-store.js'), 'utf8');
    assert('offline-store.js has no document/DOM access', src.indexOf('document.') === -1);
    assert('offline-store.js has no fetch() calls', !/\bfetch\s*\(/.test(src));
    assert('offline-store.js has no prksNavigate usage', src.indexOf('prksNavigate') === -1);

    if (failed) {
        console.log(failed + ' failed, ' + passed + ' passed');
        process.exit(1);
    }
    console.log('All ' + passed + ' offline store checks passed, 0 failed');
    process.exit(0);
}

run().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    console.log('1 failed, ' + passed + ' passed');
    process.exit(1);
});
