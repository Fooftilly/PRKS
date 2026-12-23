/**
 * PRKS offline store -- disposable client-side cache, IndexedDB only.
 *
 * Scope (see AGENTS.md "Offline / PWA" invariants):
 *   - Persistence only. No DOM, no routing, no connectivity policy.
 *   - Never canonical. SQLite + managed files on the PRKS server remain the
 *     source of truth. Deleting this browser storage must never affect
 *     PRKS data.
 *   - Must never block the app: every public method resolves (never
 *     rejects) and degrades to a safe "unavailable" result if IndexedDB is
 *     missing, blocked, corrupt, or over quota.
 *
 * One cache per signed-in scope, `prks-offline-v3:<scope key>`
 * (browser-scope.js). Without a scope the cache is unavailable.
 *
 * Schema (version 1):
 *   entities  -- keyPath ["kind", "id"]    envelope: { kind, id, value, cachedAt, readOrder, readStart, readClock, sourceRevision, libraryEpoch, version, fence, tombstone?, sweeps? }
 *   lists     -- keyPath "listKey"          envelope: { listKey, value, cachedAt, readOrder, readStart, readClock, sourceRevision, libraryEpoch, version, fence, tombstone?, sweeps? }
 *   metadata  -- keyPath "key"               small operational key/value (no private content):
 *                                            library_epoch, cache_clock, cleared_fence, kind_fence:<kind>
 *
 * Library epoch (#629, docs/postgresql-architecture.md §10.4): every
 * envelope records the epoch of the page that cached it
 * (`prksBrowserScope.pageEpoch()`), and a read returns only envelopes of the
 * page's own epoch: what was cached before a restore describes the Library
 * that was replaced, and an old page never feeds a new one nor overwrites
 * what a newer page cached at the same key. The first use
 * under a newer epoch than metadata `library_epoch` also drops every older
 * envelope, since nothing can read them again.
 *
 * IndexedDB Promise plumbing (#181): reads and the one write transaction
 * (`commit`) use the thin `idb` wrapper (`wrap` + `tx.done`) so request vs
 * commit semantics stay explicit without hand-rolled onsuccess listeners.
 * Database delete keeps the raw handle: close-before-delete is PRKS-owned.
 */
(function (root) {
    'use strict';

    const DB_VERSION = 1;
    const STORE_ENTITIES = 'entities';
    const STORE_LISTS = 'lists';
    const STORE_METADATA = 'metadata';

    /* The shared read-order rule (frontend-app/src/sync/reconcile.ts), built
     * as frontend/js/sync-reconcile.js and loaded before this file. */
    const reconcileCore = loadReconcileCore();

    function loadReconcileCore() {
        const core =
            root.prksSyncReconcile ||
            (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./sync-reconcile.js')
                : null);
        if (!core) throw new Error('offline-store.js requires sync-reconcile.js');
        return core;
    }

    function defaultIndexedDB() {
        // Reading indexedDB throws SecurityError where the browser denies storage.
        try {
            if (typeof indexedDB !== 'undefined') return indexedDB;
            if (root && root.indexedDB) return root.indexedDB;
        } catch (_e) {
            /* denied: the same as no factory */
        }
        return null;
    }

    function defaultNow() {
        return Date.now();
    }

    function defaultIdbApi() {
        if (root && root.idb && typeof root.idb.wrap === 'function') return root.idb;
        // Node selftests load the vendored UMD without a script tag.
        if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
            try {
                const loaded = require('../vendor/idb/idb.min.js');
                if (loaded && typeof loaded.wrap === 'function') return loaded;
            } catch (_e) {
                /* browser / missing vendor */
            }
        }
        return null;
    }

    function defaultKeyRangeApi(options) {
        if (Object.prototype.hasOwnProperty.call(options, 'idbKeyRange')) {
            return options.idbKeyRange;
        }
        if (typeof IDBKeyRange !== 'undefined') return IDBKeyRange;
        return root && root.IDBKeyRange ? root.IDBKeyRange : null;
    }

    const META_LIBRARY_EPOCH = 'library_epoch';
    const EPOCH_PATTERN = /^[1-9][0-9]*$/;

    function epochOf(value) {
        return typeof value === 'string' && EPOCH_PATTERN.test(value) ? value : null;
    }

    /** Orders two canonical epochs (they may exceed a double's integers). */
    function compareEpochs(a, b) {
        if (a.length !== b.length) return a.length < b.length ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    }

    function approxJsonBytes(value) {
        try {
            const s = JSON.stringify(value);
            return s ? s.length : 0;
        } catch (_e) {
            return 0;
        }
    }

    function ensureOfflineStores(db) {
        if (!db.objectStoreNames.contains(STORE_ENTITIES)) {
            db.createObjectStore(STORE_ENTITIES, { keyPath: ['kind', 'id'] });
        }
        if (!db.objectStoreNames.contains(STORE_LISTS)) {
            db.createObjectStore(STORE_LISTS, { keyPath: 'listKey' });
        }
        if (!db.objectStoreNames.contains(STORE_METADATA)) {
            db.createObjectStore(STORE_METADATA, { keyPath: 'key' });
        }
    }

    function unwrapRawDb(db, unwrap) {
        if (!db) return null;
        if (unwrap) {
            try {
                const unwrapped = unwrap(db);
                if (unwrapped) return unwrapped;
            } catch (_e) {
                /* fall through */
            }
        }
        return db;
    }

    /** Bounded compound-key range covering every ["kind", *] row. */
    function kindKeyRangeFor(keyRangeApi, kind) {
        if (!keyRangeApi || typeof keyRangeApi.bound !== 'function') return null;
        try {
            return keyRangeApi.bound([kind], [kind, []], false, false);
        } catch (_e) {
            return null;
        }
    }

    /**
     * Runs one read request inside its own readonly transaction; never
     * rejects. Writes go through the store's `commit`.
     *
     * `tx.done` is observed as soon as the transaction is created: a request
     * rejection (or a throw from `fn`) aborts the transaction and rejects
     * `done`, and that rejection must not escape as an unhandledrejection
     * while the public API still resolves fail-soft.
     */
    function runIdbRead(openDb, storeName, fn) {
        return openDb()
            .then(function (db) {
                if (!db) return { ok: false, value: null };
                let tx;
                try {
                    tx = db.transaction([storeName], 'readonly');
                } catch (_e) {
                    return { ok: false, value: null };
                }
                const done = tx && tx.done;
                const hasDone = !!(done && typeof done.then === 'function');
                // Settle to a boolean so both success and abort are consumed.
                // Attached immediately — before fn/outcome — so a rejected
                // request cannot leave done unhandled while we fail-soft.
                const doneSettled = hasDone
                    ? done.then(
                        function () {
                            return true;
                        },
                        function () {
                            return false;
                        }
                    )
                    : null;

                let store;
                let outcome;
                try {
                    store = tx.objectStore(storeName);
                    outcome = fn(store);
                } catch (_e) {
                    try {
                        tx.abort();
                    } catch (_abortErr) {
                        /* ignore */
                    }
                    if (doneSettled) {
                        return doneSettled.then(function () {
                            return { ok: false, value: null };
                        });
                    }
                    return { ok: false, value: null };
                }
                return Promise.resolve(outcome)
                    .then(function (value) {
                        return { ok: true, value: value };
                    })
                    .catch(function () {
                        if (doneSettled) {
                            return doneSettled.then(function () {
                                return { ok: false, value: null };
                            });
                        }
                        return { ok: false, value: null };
                    });
            })
            .catch(function () {
                return { ok: false, value: null };
            });
    }

    function bindOpenRequestLifecycle(req, onUpgrade, onBlocked) {
        if (typeof req.addEventListener === 'function') {
            req.addEventListener('upgradeneeded', onUpgrade);
            req.addEventListener('blocked', onBlocked);
            return;
        }
        req.onupgradeneeded = onUpgrade;
        req.onblocked = onBlocked;
    }

    function attachVersionChange(raw, onVersionChange) {
        if (!raw) return;
        if (typeof raw.addEventListener === 'function') {
            raw.addEventListener('versionchange', onVersionChange);
        }
        raw.onversionchange = onVersionChange;
    }

    function createPrksOfflineStore(deps) {
        const options = deps && typeof deps === 'object' ? deps : {};
        const idbFactory = Object.prototype.hasOwnProperty.call(options, 'indexedDB')
            ? options.indexedDB
            : defaultIndexedDB();
        const idbApi = Object.prototype.hasOwnProperty.call(options, 'idb')
            ? options.idb
            : defaultIdbApi();
        const wrap = idbApi && typeof idbApi.wrap === 'function' ? idbApi.wrap : null;
        const unwrap = idbApi && typeof idbApi.unwrap === 'function' ? idbApi.unwrap : null;
        const now = options.now || defaultNow;
        // A name the caller gives (tests), or the signed-in scope's cache
        // (`prks-offline-v3:<scope key>`, browser-scope.js). Without a scope
        // the cache is unavailable, never an unscoped database.
        const scope = options.dbName ? null : (options.scope || root.prksBrowserScope || null);
        // The Library epoch this page caches under: the scope's page epoch,
        // or the caller's (tests). A scope that names none has no cache.
        const ownEpoch = options.dbName ? (epochOf(options.libraryEpoch) || null) : null;
        function pageEpoch() {
            if (!scope) return ownEpoch;
            try {
                return typeof scope.pageEpoch === 'function' ? epochOf(scope.pageEpoch()) : null;
            } catch (_e) {
                return null;
            }
        }
        /** Cached under this page's epoch: anything else is not this Library. */
        function current(envelope) {
            return !!envelope && (envelope.libraryEpoch == null ? null : envelope.libraryEpoch) === pageEpoch();
        }
        let fenced = null;
        const dbVersion = options.dbVersion || DB_VERSION;
        const keyRangeApi = defaultKeyRangeApi(options);

        let dbPromise = null;
        let openDbHandle = null;
        let unavailable = !idbFactory || !wrap;
        // Bumped when the scope retires: an open still in flight then closes
        // its connection on arrival instead of handing it to its caller.
        let openGeneration = 0;

        function closeHandle() {
            openGeneration += 1;
            if (openDbHandle) {
                try {
                    openDbHandle.close();
                } catch (_e) {
                    /* ignore */
                }
                openDbHandle = null;
            }
            dbPromise = null;
        }

        // Another account signed in: this page's cache closes for good.
        if (scope && typeof scope.subscribe === 'function') {
            scope.subscribe(function (event) { if (event && event.type === 'retired') closeHandle(); });
        }

        function resolveDbName() {
            if (options.dbName) return Promise.resolve(options.dbName);
            if (!scope || typeof scope.dbName !== 'function') return Promise.resolve(null);
            return scope.dbName('offline').then(function (name) {
                return name && pageEpoch() ? name : null;
            }).catch(function () { return null; });
        }

        function rawDb(db) {
            return unwrapRawDb(db, unwrap);
        }

        function openDb() {
            if (unavailable) return Promise.resolve(null);
            if (dbPromise) return dbPromise;
            const generation = openGeneration;
            dbPromise = resolveDbName().then(function (dbName) { return new Promise(function (resolve) {
                if (!dbName || generation !== openGeneration) {
                    dbPromise = null;
                    resolve(null);
                    return;
                }
                let req;
                let settled = false;
                function finish(db) {
                    if (settled) return;
                    settled = true;
                    resolve(db);
                }
                function markUnavailable() {
                    unavailable = true;
                    finish(null);
                }
                try {
                    req = idbFactory.open(dbName, dbVersion);
                } catch (_e) {
                    markUnavailable();
                    return;
                }
                if (!req) {
                    markUnavailable();
                    return;
                }
                function onUpgrade() {
                    try {
                        ensureOfflineStores(req.result);
                    } catch (_e) {
                        /* Corrupt/blocked upgrade: fail closed. */
                    }
                }
                bindOpenRequestLifecycle(req, onUpgrade, markUnavailable);
                wrap(req)
                    .then(function (db) {
                        if (!db) {
                            markUnavailable();
                            return;
                        }
                        const raw = rawDb(db);
                        if (generation !== openGeneration) {
                            // The scope retired while this open was in flight.
                            try {
                                if (raw) raw.close();
                            } catch (_e) {
                                /* ignore */
                            }
                            finish(null);
                            return;
                        }
                        openDbHandle = raw;
                        attachVersionChange(raw, function onVersionChange() {
                            try {
                                if (raw) raw.close();
                            } catch (_e) {
                                /* ignore */
                            }
                            if (openDbHandle === raw) openDbHandle = null;
                            dbPromise = null;
                        });
                        finish(db);
                    })
                    .catch(markUnavailable);
            }); });
            return dbPromise;
        }

        function runRequest(storeName, fn) {
            return fence().then(function () {
                return runIdbRead(openDb, storeName, fn);
            });
        }

        /**
         * Once per store: under a newer epoch than the cache last saw, every
         * envelope is from the Library a restore replaced and is dropped.
         * Reads never depend on it (`current`); a page older than the cache
         * leaves it to the newer page's.
         */
        function fence() {
            if (fenced) return fenced;
            // Opening the cache waits for the scope to resolve, so the page
            // epoch read after it is the bound one, never a not-yet-known null.
            const run = openDb().then(function (db) {
                const epoch = pageEpoch();
                if (!db || !epoch) {
                    if (fenced === run) fenced = null;
                    return;
                }
                // One transaction over the metadata and both caches: two
                // stores fencing at once cannot both read the older epoch,
                // so neither clears what the other cached after its fence.
                let tx;
                try {
                    tx = db.transaction([STORE_METADATA, STORE_ENTITIES, STORE_LISTS], 'readwrite');
                } catch (_e) {
                    if (fenced === run) fenced = null;
                    return;
                }
                const done = tx.done.then(function () { return true; }, function () { return false; });
                return tx.objectStore(STORE_METADATA).get(META_LIBRARY_EPOCH).then(function (row) {
                    const seen = row ? epochOf(row.value) : null;
                    if (seen && compareEpochs(seen, epoch) >= 0) return undefined;
                    return Promise.all([
                        tx.objectStore(STORE_ENTITIES).clear(),
                        tx.objectStore(STORE_LISTS).clear(),
                        tx.objectStore(STORE_METADATA).put({ key: META_LIBRARY_EPOCH, value: epoch }),
                    ]);
                }).then(function () {
                    return done;
                }, function () {
                    try {
                        tx.abort();
                    } catch (_e) {
                        /* already finished */
                    }
                    return done.then(function () { return false; });
                }).then(function (ok) {
                    if (!ok && fenced === run) fenced = null;
                });
            }).then(function () {}, function () {
                if (fenced === run) fenced = null;
            });
            fenced = run;
            return run;
        }

        /* Every write goes through `commit`: one readwrite transaction over
         * the metadata and both caches, so the writes of one call and the
         * checks before them never interleave with another tab's.
         *
         * Each commit takes the next value of the shared cache clock. An
         * envelope records the clock that wrote it (`version`), and a write
         * that is not the answer of a server GET also records it as its
         * `fence`: a GET whose request began before that clock may predate
         * the change the write holds. A deletion leaves a mark (`tombstone`)
         * that carries the fence; a kind sweep and `clearAll` record theirs
         * in the metadata store. */
        const META_CLOCK = 'cache_clock';
        const META_CLEARED = 'cleared_fence';
        const SWEEP_CHAIN = 8;

        function kindFenceKey(kind) {
            return 'kind_fence:' + kind;
        }

        function isClock(value) {
            return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
        }

        function clockOf(row) {
            return row && isClock(row.value) ? row.value : 0;
        }

        function fenceOf(row) {
            return row && isClock(row.fence) ? row.fence : 0;
        }

        /* Each deletion in a row appends its sweep, its own clock and the
         * fence it replaced. Older links fall off: a read that names one is
         * refused, which is safe. */
        function chained(chain, sweep, prior, clock, since) {
            const held = Array.isArray(chain) ? chain : [];
            const link = { sweep: String(sweep), at: clock, prior: prior, since: isClock(since) ? since : null };
            return held.concat([link]).slice(-SWEEP_CHAIN);
        }

        /* A GET sent after this page began deletions is newer than them: only
         * the fence before the first of them counts for it. Peeling stops at
         * a fence that another write set between two of those deletions. */
        function peeled(chain, fence, sweeps, start) {
            const held = Array.isArray(chain) ? chain : [];
            let at = fence;
            for (let i = held.length - 1; i >= 0; i -= 1) {
                const link = held[i];
                /* A read begun after a sweep's cutoff already holds its change. */
                const newer = isClock(link.since) && isClock(start) && start > link.since;
                if ((sweeps.indexOf(link.sweep) === -1 && !newer) || link.at !== at) break;
                at = isClock(link.prior) ? link.prior : 0;
            }
            return at;
        }

        function fenceBefore(row, sweeps, start) {
            return row ? peeled(row.sweeps, fenceOf(row), sweeps, start) : 0;
        }

        function kindFenceBefore(row, sweeps, start) {
            return peeled(row && row.sweeps, clockOf(row), sweeps, start);
        }

        /** A value this page may read: its own epoch, and not a deletion mark. */
        function live(row) {
            return current(row) && !row.tombstone;
        }

        /** Names one stored envelope; null for none. An envelope a page
         * without versions wrote is named by its content. */
        function tokenOf(row) {
            if (!current(row)) return null;
            if (isClock(row.version)) return 'v' + row.version;
            try {
                return 'j' + JSON.stringify(row);
            } catch (_e) {
                return 'x';
            }
        }

        function revisionOf(value) {
            return value && typeof value === 'object' && !Array.isArray(value) &&
                reconcileCore.isRevision(value.revision) ? value.revision : null;
        }

        /* A server revision orders two reads. Without one, a read is older
         * only when it was answered before the other was requested: the
         * answer of a request that overlaps another can be the older one. */
        function olderRead(envelope, held) {
            const offered = revisionOf(envelope.value);
            const kept = revisionOf(held.value);
            if (offered !== null && kept !== null && offered !== kept) return offered < kept;
            return reconcileCore.readBefore(envelope.readOrder, held.readStart);
        }

        const COMMITTED = 'committed';
        const CONFLICT = 'conflict';
        const NEWER = 'newer';
        const FAILED = 'failed';

        /**
         * Runs `ops` in one readwrite transaction once every entry in `reads`
         * still holds the envelope the caller read. Resolves
         *   committed  the checks held and the transaction committed;
         *   conflict   an entry changed since it was read: nothing is written;
         *   newer      the cache belongs to a newer Library epoch than this
         *              page (a restore): nothing is written;
         *   failed     the cache is unavailable or the transaction aborted.
         * A server read that the held entry refuses sets `op.refused`.
         * @param {ReadonlyArray<CacheRead>} reads
         * @param {ReadonlyArray<CacheOp>} ops
         */
        function commit(reads, ops) {
            return fence().then(openDb).then(function (db) {
                if (!db) return FAILED;
                // A scope without an epoch opens no database (resolveDbName);
                // only a caller-named one (tests) may cache without an epoch.
                const epoch = pageEpoch();
                let tx;
                try {
                    tx = db.transaction([STORE_METADATA, STORE_ENTITIES, STORE_LISTS], 'readwrite');
                } catch (_e) {
                    return FAILED;
                }
                const done = tx.done.then(function () { return true; }, function () { return false; });
                const meta = tx.objectStore(STORE_METADATA);
                const entities = tx.objectStore(STORE_ENTITIES);
                const lists = tx.objectStore(STORE_LISTS);
                let outcome = COMMITTED;

                async function holds(read) {
                    if (read.type === 'kind') {
                        const scanned = await scanKind(entities, read.kind);
                        const fenced = clockOf(await meta.get(kindFenceKey(read.kind)));
                        return fenced === read.fence && sameTokens(scanned, read.tokens);
                    }
                    const row = await (read.list ? lists : entities).get(read.key);
                    return tokenOf(row) === read.token;
                }

                /* A GET answer is refused when a write that is not a read
                 * fenced its key after the request began, or when the held
                 * read is provably later (#1658). */
                async function refuses(op, held) {
                    const sweeps = Array.isArray(op.serverRead.afterSweeps) ? op.serverRead.afterSweeps : [];
                    const start = op.serverRead.cacheStart;
                    let fenced = Math.max(fenceBefore(held, sweeps, start), clockOf(await meta.get(META_CLEARED)));
                    if (!op.list) {
                        fenced = Math.max(fenced,
                            kindFenceBefore(await meta.get(kindFenceKey(op.envelope.kind)), sweeps, start));
                    }
                    if (fenced > 0 && !(isClock(start) && start >= fenced)) return true;
                    return !!held && !held.tombstone && olderRead(op.envelope, held);
                }

                /* A sweep with a cutoff fences only reads begun up to it: a
                 * later read already includes the change it stands for. */
                function sweepFence(op, prior, clock) {
                    return isClock(op.since) ? Math.min(clock, Math.max(prior, op.since + 1)) : clock;
                }

                async function apply(op, clock) {
                    if (op.type === 'sweep') {
                        const prior = await meta.get(kindFenceKey(op.kind));
                        const scanned = op.sweep || isClock(op.since) || op.keep.length ? await scanKind(entities, op.kind) : [];
                        const kept = scanned.filter(row => readAfter(op.since, row) || op.keep.includes(String(row.id)));
                        const rows = op.sweep ? scanned.filter(row => !kept.includes(row)) : [];
                        await sweepKind(entities, op.kind);
                        for (const row of kept) await entities.put(row);
                        /* A read that names this sweep still answers to the
                         * fence of each row it deletes, and only for that row. */
                        for (const row of rows) {
                            const mark = deletionMark(entityEnvelope(row.kind, row.id, null, '', null));
                            mark.fence = sweepFence(op, fenceOf(row), clock);
                            mark.sweeps = chained(row.sweeps, op.sweep, fenceOf(row), mark.fence, op.since);
                            mark.version = clock;
                            mark.libraryEpoch = epoch;
                            await entities.put(mark);
                        }
                        const fenced = sweepFence(op, clockOf(prior), clock);
                        await meta.put({ key: kindFenceKey(op.kind), value: fenced,
                            sweeps: op.sweep ? chained(prior && prior.sweeps, op.sweep, clockOf(prior), fenced, op.since) : [] });
                        return true;
                    }
                    if (op.type === 'clear') {
                        await entities.clear();
                        await lists.clear();
                        await meta.put({ key: META_CLEARED, value: clock });
                        return true;
                    }
                    if (op.type === 'fence') {
                        const fenced = await (op.list ? lists : entities).get(op.key);
                        if (!live(fenced) || fenceOf(fenced) >= op.upTo) return false;
                        await (op.list ? lists : entities).put(Object.assign({}, fenced, { fence: op.upTo }));
                        return true;
                    }
                    const target = op.list ? lists : entities;
                    const row = await target.get(op.key);
                    const held = current(row) ? row : null;
                    if (op.envelope.tombstone && readAfter(op.since, held)) return false;
                    let envelope = op.envelope;
                    if (op.type === 'merge') {
                        const next = op.merge(live(held) ? held.value : null);
                        if (next == null) return false;
                        envelope = Object.assign({}, envelope, { value: next });
                    }
                    if (op.serverRead) {
                        if (await refuses(op, held)) {
                            op.refused = true;
                            return false;
                        }
                        envelope.readStart = orderRecord(op.serverRead.start);
                        /* The cache clock the read began at: it began after
                         * every envelope with a version up to this one. */
                        envelope.readClock = isClock(op.serverRead.cacheStart) ? op.serverRead.cacheStart : null;
                        envelope.fence = fenceOf(held);
                        if (op.serverRead.fencesEarlier && isClock(op.serverRead.cacheStart)) {
                            envelope.fence = Math.max(envelope.fence, op.serverRead.cacheStart + 1);
                        }
                        if (held && held.sweeps) envelope.sweeps = held.sweeps;
                    } else {
                        /* A merge or a patch keeps the clock of the content it
                         * builds on: the fields it did not change are that old. */
                        const base = op.type === 'merge' && live(held) ? held : null;
                        if (op.type === 'merge') envelope.readStart = base ? base.readStart || null : null;
                        envelope.readClock = base ? (isClock(base.readClock) ? base.readClock : null)
                            : op.readClock !== undefined ? op.readClock : clock;
                        envelope.fence = envelope.tombstone ? sweepFence(op, fenceOf(held), clock) : clock;
                        if (op.sweep) {
                            envelope.sweeps = chained(held && held.sweeps, op.sweep, fenceOf(held), envelope.fence,
                                envelope.tombstone ? op.since : null);
                        }
                    }
                    envelope.version = clock;
                    envelope.libraryEpoch = epoch;
                    await target.put(envelope);
                    return true;
                }

                return Promise.all([meta.get(META_LIBRARY_EPOCH), meta.get(META_CLOCK)]).then(async function (rows) {
                    const seen = rows[0] ? epochOf(rows[0].value) : null;
                    /* Clearing is asked for by the person: it runs from a page
                     * older than the cache too, and keeps the cache's epoch. */
                    const clearsOnly = ops.length > 0 && ops.every(function (op) { return op.type === 'clear'; });
                    if (epoch && seen && compareEpochs(seen, epoch) > 0 && !clearsOnly) {
                        outcome = NEWER;
                        return;
                    }
                    for (let i = 0; i < reads.length; i += 1) {
                        if (!await holds(reads[i])) {
                            outcome = CONFLICT;
                            return;
                        }
                    }
                    const clock = clockOf(rows[1]) + 1;
                    let wrote = false;
                    for (let i = 0; i < ops.length; i += 1) {
                        if (await apply(ops[i], clock)) wrote = true;
                    }
                    if (wrote) await meta.put({ key: META_CLOCK, value: clock });
                }).then(function () {
                    return done.then(function (ok) { return ok ? outcome : FAILED; });
                }, function () {
                    try {
                        tx.abort();
                    } catch (_e) {
                        /* already finished */
                    }
                    return done.then(function () { return FAILED; });
                });
            }).catch(function () {
                return FAILED;
            });
        }

        /** Every envelope of `kind` in `entities`, deletion marks included. */
        async function scanKind(entities, kind) {
            const range = kindKeyRange(kind);
            const rows = range ? await entities.getAll(range) : await entities.getAll();
            return (Array.isArray(rows) ? rows : []).filter(function (row) {
                return current(row) && String(row.kind) === kind;
            });
        }

        async function sweepKind(entities, kind) {
            const range = kindKeyRange(kind);
            if (range) {
                await entities.delete(range);
                return;
            }
            const rows = await entities.getAll();
            for (const row of Array.isArray(rows) ? rows : []) {
                if (row && String(row.kind) === kind) await entities.delete([row.kind, row.id]);
            }
        }

        /** @param {ReadonlyArray<object>} rows @param {Map<string, string | null>} tokens */
        function sameTokens(rows, tokens) {
            if (rows.length !== tokens.size) return false;
            return rows.every(function (row) {
                return tokens.get(String(row.id)) === tokenOf(row);
            });
        }

        function orderRecord(order) {
            if (!order || typeof order !== 'object') return null;
            return { scope: order.scope, epoch: order.epoch, device: order.device, sequence: order.sequence };
        }

        function entityEnvelope(kind, id, value, sourceRevision, readOrder) {
            return {
                kind: String(kind),
                id: String(id),
                value: value,
                cachedAt: now(),
                readOrder: orderRecord(readOrder),
                readStart: null,
                sourceRevision: sourceRevision != null ? String(sourceRevision) : '',
                libraryEpoch: null,
            };
        }

        function listEnvelope(listKey, value, sourceRevision, readOrder) {
            return {
                listKey: String(listKey),
                value: value,
                cachedAt: now(),
                readOrder: orderRecord(readOrder),
                readStart: null,
                sourceRevision: sourceRevision != null ? String(sourceRevision) : '',
                libraryEpoch: null,
            };
        }

        function deletionMark(envelope) {
            envelope.tombstone = true;
            envelope.value = null;
            return envelope;
        }

        function putOp(list, key, envelope, serverRead) {
            return { type: 'put', list: list, key: key, envelope: envelope,
                serverRead: serverRead || null, refused: false };
        }

        function entityPut(kind, id, value, sourceRevision, readOrder, serverRead) {
            const envelope = entityEnvelope(kind, id, value, sourceRevision, readOrder);
            return putOp(false, [envelope.kind, envelope.id], envelope, serverRead);
        }

        /* `sweep` names the deletion for reads sent after it. */
        function entityDelete(kind, id, sweep) {
            const envelope = deletionMark(entityEnvelope(kind, id, null, '', null));
            return Object.assign(putOp(false, [envelope.kind, envelope.id], envelope, null), { sweep: sweep || null });
        }

        function listPut(listKey, value, sourceRevision, readOrder, serverRead) {
            const envelope = listEnvelope(listKey, value, sourceRevision, readOrder);
            return putOp(true, envelope.listKey, envelope, serverRead);
        }

        /* `sweep` names the domain sweep the deletion belongs to; `since` as for sweepOp. */
        function listDelete(listKey, sweep, since) {
            const envelope = deletionMark(listEnvelope(listKey, null, '', null));
            return Object.assign(putOp(true, String(listKey), envelope, null),
                { sweep: sweep || null, since: isClock(since) ? since : null });
        }

        /* `since`, when given, is the cache clock the sweep was asked for at:
         * a server read begun after a later commit is newer than the change
         * the sweep stands for, so it is kept. */
        /* `keep` names rows the same unit proved: the sweep leaves them. */
        function sweepOp(kind, sweep, since, keep) {
            return { type: 'sweep', kind: String(kind), sweep: sweep ? String(sweep) : null,
                since: isClock(since) ? since : null, keep: Array.isArray(keep) ? keep.map(String) : [] };
        }

        /** @param {unknown} since @param {any} row */
        function readAfter(since, row) {
            return isClock(since) && !!row && !row.tombstone && isClock(row.readClock) &&
                isClock(row.version) && row.readClock > since && row.readClock < row.version;
        }

        /* A write on a page older than the cache is refused (false). A
         * deletion there reports true: the newer page's fence already
         * cleared everything of this page's Library. */
        function commitOne(op, whenNewer) {
            return commit([], [op]).then(function (outcome) {
                if (outcome === NEWER) return whenNewer;
                return outcome === COMMITTED && !op.refused;
            });
        }

        /* `readOrder` is the durable-queue watermark taken after the server
         * read behind `value` (offline-runtime). There is no default: a value
         * stored without one proves nothing to the sync reconcile core.
         *
         * `serverRead` is given only when `value` is the answer of a server
         * GET: `start` is the queue watermark and `cacheStart` the cache
         * clock, both taken before the request. The answer is not written
         * when a write fenced the key after `cacheStart`, or when the held
         * read is provably later; the call then resolves false, as for a
         * failed write: the value is not in the cache. With `fencesEarlier`
         * the stored answer also refuses later answers to reads begun up to
         * its `cacheStart`.
         *
         * Every other write is unconditional. A value an acknowledgement
         * produced MUST reach the cache: a skipped write would let its
         * operation retire with the cache unchanged. */
        /* `basis`, when given, is the cached envelope `value` was patched from. */
        function patchedFrom(op, basis) {
            if (basis) {
                op.readClock = isClock(basis.readClock) ? basis.readClock : null;
                /* A unit hands the buffered envelope to its next patch. */
                op.envelope.readClock = op.readClock;
            }
            return op;
        }

        function putEntity(kind, id, value, sourceRevision, readOrder, serverRead, basis) {
            return commitOne(patchedFrom(entityPut(kind, id, value, sourceRevision, readOrder, serverRead), basis), false);
        }

        /**
         * Replaces one entity with `merge(heldValue)` inside the transaction
         * that read it, so a write committed by another tab is merged, never
         * overwritten. `merge` must be synchronous; null writes nothing.
         * `readOrder` is the order of the read the written value comes from.
         */
        function updateEntity(kind, id, merge, readOrder) {
            const op = entityPut(kind, id, null, '', readOrder, null);
            op.type = 'merge';
            op.merge = merge;
            op.envelope.readOrder = readOrder || null;
            return commitOne(op, false);
        }

        function getEntity(kind, id) {
            return runRequest(STORE_ENTITIES, function (store) {
                return store.get([String(kind), String(id)]);
            }).then(function (r) {
                return r.ok && live(r.value) ? r.value : null;
            });
        }

        function deleteEntity(kind, id, sweep) {
            return commitOne(entityDelete(kind, id, sweep), true);
        }

        function kindKeyRange(kind) {
            return kindKeyRangeFor(keyRangeApi, kind);
        }

        /**
         * Every cached entity of one kind, as stored envelopes.
         * Fail-soft: an unreadable cache yields null (failed) vs [] (empty).
         */
        function getEntitiesByKind(kind) {
            const range = kindKeyRange(String(kind));
            return runRequest(STORE_ENTITIES, function (store) {
                return range ? store.getAll(range) : store.getAll();
            }).then(function (r) {
                if (!r.ok || !Array.isArray(r.value)) return null;
                return r.value.filter(function (row) {
                    return live(row) && (range || String(row.kind) === String(kind));
                });
            }).catch(function () {
                return null;
            });
        }

        /**
         * Removes every cached entity of one kind and fences the kind. A GET
         * of that kind begun before the sweep is not written after it.
         * Resolves true only when the sweep committed.
         */
        function deleteEntitiesByKind(kind, sweep, since, keep) {
            return commitOne(sweepOp(kind, sweep, since, keep), true);
        }

        /* `readOrder`, `serverRead` and `basis` as for putEntity. */
        function putList(listKey, value, sourceRevision, readOrder, serverRead, basis) {
            return commitOne(patchedFrom(listPut(listKey, value, sourceRevision, readOrder, serverRead), basis), false);
        }

        function getList(listKey) {
            return runRequest(STORE_LISTS, function (store) {
                return store.get(String(listKey));
            }).then(function (r) {
                return r.ok && live(r.value) ? r.value : null;
            });
        }

        function deleteList(listKey, sweep, since) {
            return commitOne(listDelete(listKey, sweep, since), true);
        }

        /**
         * Empties the cache in one transaction, keeping the `library_epoch`
         * row: the epoch the cache was fenced at still holds, so a store that
         * already fenced need not fence again, and the next one does not take
         * the missing row for a restore and drop what was cached since. A GET
         * begun before the clear is not written after it.
         */
        function clearAll() {
            return commit([], [{ type: 'clear' }]).then(function (outcome) {
                return outcome === COMMITTED;
            });
        }

        /**
         * The cache clock now: taken before a server GET, it is the
         * `cacheStart` of that read. Null when the cache cannot be read.
         * @returns {Promise<number | null>}
         */
        function readClock() {
            return runRequest(STORE_METADATA, function (store) {
                return store.get(META_CLOCK);
            }).then(function (r) {
                return r.ok ? clockOf(r.value) : null;
            });
        }

        /**
         * One reconciliation unit: reads see the cache plus the unit's own
         * writes, and record the envelope they saw. `commit()` writes every
         * buffered change in one transaction, and only if none of those
         * envelopes changed since the unit read them; otherwise it resolves
         * `conflict` and writes nothing, and the caller decides again from a
         * new unit. Writes resolve at once: their outcome is the commit's.
         * @returns {PrksCacheUnit}
         */
        function unit() {
            /** @type {Map<string, CacheRead>} */
            const reads = new Map();
            /** @type {CacheOp[]} */
            const ops = [];
            /* What this unit wrote, by entry: an envelope, or null once deleted. */
            const written = new Map();
            const swept = new Set();
            /** @type {Array<() => void> | null} */
            let after = [];
            let committed = false;
            let closed = false;
            /* A read that failed: the unit decided without it and cannot commit. */
            let broken = false;

            function entityName(kind, id) {
                return 'e\u0000' + String(kind) + '\u0000' + String(id);
            }

            function listName(listKey) {
                return 'l\u0000' + String(listKey);
            }

            function open() {
                if (closed) throw new Error('This cache unit is closed.');
            }

            function own(name, kind) {
                if (written.has(name)) return { value: written.get(name) };
                if (kind !== undefined && swept.has(String(kind))) return { value: null };
                return null;
            }

            function record(name, read) {
                if (!reads.has(name)) reads.set(name, read);
            }

            function readEntry(name, list, key) {
                const storeName = list ? STORE_LISTS : STORE_ENTITIES;
                return runRequest(storeName, function (store) {
                    return store.get(key);
                }).then(function (r) {
                    if (!r.ok) {
                        broken = true;
                        return { ok: false, row: null };
                    }
                    record(name, { type: 'key', list: list, key: key, token: tokenOf(r.value) });
                    return { ok: true, row: live(r.value) ? r.value : null };
                });
            }

            function buffer(name, op, envelope) {
                ops.push(op);
                written.set(name, envelope);
                return Promise.resolve(true);
            }

            const api = {
                isAvailable: isAvailable,

                /** @returns {Promise<object | null>} */
                getEntity(kind, id) {
                    open();
                    const name = entityName(kind, id);
                    const held = own(name, String(kind));
                    if (held) return Promise.resolve(held.value);
                    return readEntry(name, false, [String(kind), String(id)]).then(function (r) {
                        if (!r.ok) throw new Error('The cache could not be read.');
                        return r.row;
                    });
                },

                getEntitiesByKind(kind) {
                    open();
                    const wanted = String(kind);
                    const name = 'k\u0000' + wanted;
                    const scanned = swept.has(wanted) ? Promise.resolve([]) : openDb().then(function (db) {
                        if (!db) return null;
                        const tx = db.transaction([STORE_ENTITIES, STORE_METADATA], 'readonly');
                        tx.done.catch(function () { /* a failed scan answers null below */ });
                        return Promise.all([scanKind(tx.objectStore(STORE_ENTITIES), wanted),
                            tx.objectStore(STORE_METADATA).get(kindFenceKey(wanted))]).then(function (got) {
                            const tokens = new Map();
                            got[0].forEach(function (row) { tokens.set(String(row.id), tokenOf(row)); });
                            record(name, { type: 'kind', kind: wanted, tokens: tokens, fence: clockOf(got[1]) });
                            return got[0];
                        });
                    }).catch(function () {
                        return null;
                    });
                    return scanned.then(function (rows) {
                        if (rows === null) {
                            broken = true;
                            return null;
                        }
                        const byId = new Map();
                        rows.forEach(function (row) {
                            if (live(row)) byId.set(String(row.id), row);
                        });
                        written.forEach(function (envelope, entry) {
                            const parts = entry.split('\u0000');
                            if (parts[0] !== 'e' || parts[1] !== wanted) return;
                            if (envelope) byId.set(parts[2], envelope);
                            else byId.delete(parts[2]);
                        });
                        return Array.from(byId.values());
                    });
                },

                getList(listKey) {
                    open();
                    const name = listName(listKey);
                    const held = own(name);
                    if (held) return Promise.resolve(held.value);
                    return readEntry(name, true, String(listKey)).then(function (r) {
                        if (!r.ok) throw new Error('The cache could not be read.');
                        return r.row;
                    });
                },

                putEntity(kind, id, value, sourceRevision, readOrder, _serverRead, basis) {
                    open();
                    const op = patchedFrom(entityPut(kind, id, value, sourceRevision, readOrder, null), basis);
                    return buffer(entityName(kind, id), op, op.envelope);
                },

                /* Merged at once against what the unit read: the commit
                 * check replaces the in-transaction merge. */
                updateEntity(kind, id, merge, readOrder) {
                    return api.getEntity(kind, id).then(function (held) {
                        const next = merge(held ? held.value : null);
                        if (next == null) return true;
                        const op = patchedFrom(entityPut(kind, id, next, '', readOrder, null), held);
                        op.envelope.readStart = held ? held.readStart || null : null;
                        return buffer(entityName(kind, id), op, op.envelope);
                    });
                },

                deleteEntity(kind, id, sweep) {
                    open();
                    return buffer(entityName(kind, id), entityDelete(kind, id, sweep), null);
                },

                deleteEntitiesByKind(kind, sweep, since, keep) {
                    open();
                    const wanted = String(kind);
                    swept.add(wanted);
                    Array.from(written.keys()).forEach(function (entry) {
                        if (entry.split('\u0000')[0] === 'e' && entry.split('\u0000')[1] === wanted) {
                            written.delete(entry);
                        }
                    });
                    ops.push(sweepOp(wanted, sweep, since, keep));
                    return Promise.resolve(true);
                },

                putList(listKey, value, sourceRevision, readOrder, _serverRead, basis) {
                    open();
                    const op = patchedFrom(listPut(listKey, value, sourceRevision, readOrder, null), basis);
                    return buffer(listName(listKey), op, op.envelope);
                },

                deleteList(listKey, sweep, since) {
                    open();
                    return buffer(listName(listKey), listDelete(listKey, sweep, since), null);
                },

                /* Refuses later answers to reads begun before `upTo`. The
                 * value stays as it is. */
                fenceEntity(kind, id, upTo) {
                    open();
                    ops.push({ type: 'fence', list: false, key: [String(kind), String(id)], upTo: upTo });
                    return Promise.resolve(true);
                },

                fenceList(listKey, upTo) {
                    open();
                    ops.push({ type: 'fence', list: true, key: String(listKey), upTo: upTo });
                    return Promise.resolve(true);
                },

                /** Runs `fn` once the unit committed, never otherwise. */
                afterCommit(fn) {
                    if (after) after.push(fn);
                    else if (committed) runAll([fn]);
                },

                /** @returns {Promise<'committed' | 'conflict' | 'newer' | 'failed'>} */
                commit() {
                    open();
                    closed = true;
                    if (broken) return settle(FAILED);
                    if (!ops.length && !reads.size) return settle(COMMITTED);
                    return commit(Array.from(reads.values()), ops).then(settle);
                },
            };

            /** @param {'committed' | 'conflict' | 'newer' | 'failed'} outcome */
            function settle(outcome) {
                const queued = after || [];
                after = null;
                committed = outcome === COMMITTED;
                if (committed) runAll(queued);
                return Promise.resolve(outcome);
            }

            /** @param {Array<() => void>} fns */
            function runAll(fns) {
                fns.forEach(function (fn) {
                    try {
                        fn();
                    } catch (_e) {
                        /* a follow-up never undoes the commit */
                    }
                });
            }

            return api;
        }

        function isAvailable() {
            return openDb().then(function (db) {
                return !!db;
            });
        }

        /** Discards only the disposable offline cache. Canonical PRKS data is never touched. */
        function deleteDatabase() {
            if (openDbHandle) {
                try {
                    openDbHandle.close();
                } catch (_e) {
                    /* a close failure must not stop the delete attempt */
                }
                openDbHandle = null;
            }
            dbPromise = null;
            return resolveDbName().then(function (dbName) { return new Promise(function (resolve) {
                if (!dbName || !idbFactory) {
                    resolve(true);
                    return;
                }
                let req;
                try {
                    req = idbFactory.deleteDatabase(dbName);
                } catch (_e) {
                    resolve(false);
                    return;
                }
                req.onsuccess = function () {
                    resolve(true);
                };
                req.onerror = function () {
                    resolve(false);
                };
                req.onblocked = function () {
                    resolve(false);
                };
            }); });
        }

        /* Deletion marks take space but are not cached items. */
        function tally(storeName) {
            return runRequest(storeName, function (store) {
                return store.getAll ? store.getAll() : null;
            }).then(function (r) {
                const rows = r.ok && Array.isArray(r.value) ? r.value : [];
                let count = 0;
                let bytes = 0;
                rows.forEach(function (row) {
                    if (live(row)) count += 1;
                    bytes += approxJsonBytes(row);
                });
                return { count: count, bytes: bytes };
            });
        }

        /** Aggregate, privacy-safe: counts and an approximate byte size only. */
        function stats() {
            return Promise.all([tally(STORE_ENTITIES), tally(STORE_LISTS), isAvailable()]).then(function (results) {
                return {
                    available: results[2],
                    entityCount: results[0].count,
                    listCount: results[1].count,
                    approxBytes: results[0].bytes + results[1].bytes,
                };
            });
        }

        return {
            isAvailable: isAvailable,
            putEntity: putEntity,
            getEntity: getEntity,
            updateEntity: updateEntity,
            getEntitiesByKind: getEntitiesByKind,
            deleteEntity: deleteEntity,
            deleteEntitiesByKind: deleteEntitiesByKind,
            putList: putList,
            getList: getList,
            deleteList: deleteList,
            clearAll: clearAll,
            readClock: readClock,
            unit: unit,
            deleteDatabase: deleteDatabase,
            stats: stats,
        };
    }

    const api = {
        createPrksOfflineStore: createPrksOfflineStore,
        PRKS_OFFLINE_DB_VERSION: DB_VERSION,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
