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
 * One cache per signed-in scope, `prks-offline-v2:<scope key>`
 * (browser-scope.js). Without a scope the cache is unavailable.
 *
 * Schema (version 1):
 *   entities  -- keyPath ["kind", "id"]    envelope: { kind, id, value, cachedAt, readOrder, sourceRevision, libraryEpoch }
 *   lists     -- keyPath "listKey"          envelope: { listKey, value, cachedAt, readOrder, sourceRevision, libraryEpoch }
 *   metadata  -- keyPath "key"               small operational key/value (no private content)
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
 * IndexedDB Promise plumbing (#181): simple single-store get/put/delete/clear
 * /count/getAll paths use the thin `idb` wrapper (`wrap` + `tx.done`) so
 * request vs commit semantics stay explicit without hand-rolled onsuccess
 * listeners. Kind sweeps (`deleteEntitiesByKind`) and database delete keep
 * raw IDB handles -- cursor multi-request transactions and close-before-delete
 * are PRKS-owned, not generic Promise sugar.
 */
(function (root) {
    'use strict';

    /* A page of an older bundle cannot open a newer version: raise it when
     * older code would misread or overwrite rows (unproven marks). */
    const DB_VERSION = 2;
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
        if (typeof indexedDB !== 'undefined') return indexedDB;
        if (root && root.indexedDB) return root.indexedDB;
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
    /* The last unproven mark: `{ series, sequence }` (markUnproven). */
    const META_UNPROVEN = 'unproven_sequence';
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
     * Runs one IDB request inside its own transaction; never rejects.
     *
     * Uses `idb.wrap` so object-store methods return Promises, and waits on
     * `tx.done` for readwrite so a request-level success that later aborts is
     * reported as failure. Reads resolve when the request Promise settles.
     *
     * `tx.done` is observed as soon as the transaction is created: a request
     * rejection (or a throw from `fn`) aborts the transaction and rejects
     * `done`, and that rejection must not escape as an unhandledrejection
     * while the public API still resolves fail-soft.
     */
    function runIdbStoreRequest(openDb, storeName, mode, fn) {
        return openDb()
            .then(function (db) {
                if (!db) return { ok: false, value: null };
                let tx;
                try {
                    tx = db.transaction([storeName], mode);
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
                const waitsForCommit = mode === 'readwrite';
                return Promise.resolve(outcome)
                    .then(function (value) {
                        if (!waitsForCommit) {
                            // doneSettled already converts abort to a resolved
                            // false — no unhandledrejection either way. Do not
                            // delay successful reads on commit.
                            return { ok: true, value: value };
                        }
                        if (doneSettled) {
                            return doneSettled.then(function (committed) {
                                return committed
                                    ? { ok: true, value: value }
                                    : { ok: false, value: null };
                            });
                        }
                        // Fail closed if the wrapper did not attach done.
                        return { ok: false, value: null };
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

    /* A mark unproven (markUnproven) is replaced only by a later server
     * read: a delete or a sweep keeps it, so an older read cannot fill the
     * emptied key. */
    function isMarked(row) {
        return !!row && row.unproven != null;
    }

    function markOf(value) {
        if (!value || typeof value !== 'object') return null;
        const series = value.series;
        const sequence = value.sequence;
        if (typeof series !== 'string' || series === '' || !Number.isSafeInteger(sequence)) return null;
        return { series: series, sequence: sequence };
    }

    /* A mark series starts when the cache has none: a read is compared only
     * with marks of its own series. */
    function startedAfter(requestMark, unproven) {
        const seen = markOf(requestMark);
        const mark = markOf(unproven);
        return !!seen && !!mark && seen.series === mark.series && seen.sequence >= mark.sequence;
    }

    function sweepKindViaCursor(store, range, finish, markSwept) {
        let cursorReq;
        try {
            cursorReq = store.openCursor(range);
        } catch (_e) {
            return false;
        }
        cursorReq.onerror = function () {
            finish(false);
        };
        cursorReq.onsuccess = function () {
            const cursor = cursorReq.result;
            if (!cursor) {
                markSwept();
                return;
            }
            if (isMarked(cursor.value)) {
                cursor.continue();
                return;
            }
            let del;
            try {
                del = cursor.delete();
            } catch (_e) {
                finish(false);
                return;
            }
            del.onerror = function () {
                finish(false);
            };
            del.onsuccess = function () {
                try {
                    cursor.continue();
                } catch (_e) {
                    finish(false);
                }
            };
        };
        return true;
    }

    function sweepKindViaGetAll(store, wanted, finish, markSwept) {
        let allReq;
        try {
            allReq = store.getAll ? store.getAll() : null;
        } catch (_e) {
            allReq = null;
        }
        if (!allReq) {
            finish(false);
            return;
        }
        allReq.onerror = function () {
            finish(false);
        };
        allReq.onsuccess = function () {
            const rows = Array.isArray(allReq.result) ? allReq.result : [];
            const keys = rows
                .filter(function (row) {
                    return row && String(row.kind) === wanted && !isMarked(row);
                })
                .map(function (row) {
                    return [String(row.kind), String(row.id)];
                });
            let i = 0;
            function step() {
                if (i >= keys.length) {
                    markSwept();
                    return;
                }
                let req;
                try {
                    req = store.delete(keys[i]);
                } catch (_e) {
                    finish(false);
                    return;
                }
                i += 1;
                req.onerror = function () {
                    finish(false);
                };
                req.onsuccess = step;
            }
            step();
        };
    }

    /**
     * Cursor multi-request kind sweep on a raw IDB database handle.
     * Resolves true only after the transaction commits with a completed sweep.
     * Reads the cache's `library_epoch` in the same transaction first: on a
     * page older than the cache (`epoch` below it) nothing of the page's own
     * Library is left, so the sweep is skipped (true) and the newer page's
     * entries stay.
     */
    function deleteEntitiesByKindOnRawDb(raw, wanted, range, epoch) {
        return new Promise(function (resolve) {
            let tx;
            try {
                tx = raw.transaction([STORE_ENTITIES, STORE_METADATA], 'readwrite');
            } catch (_e) {
                resolve(false);
                return;
            }
            let settled = false;
            function finish(ok) {
                if (settled) return;
                settled = true;
                resolve(ok);
            }
            // The sweep is only "done" once the transaction COMMITS.
            let swept = false;
            function markSwept() {
                swept = true;
            }
            tx.oncomplete = function () {
                finish(swept);
            };
            tx.onerror = function () {
                finish(false);
            };
            tx.onabort = function () {
                finish(false);
            };
            let store;
            try {
                store = tx.objectStore(STORE_ENTITIES);
            } catch (_e) {
                finish(false);
                return;
            }
            function sweep() {
                if (range && typeof store.openCursor === 'function') {
                    if (sweepKindViaCursor(store, range, finish, markSwept)) return;
                }
                sweepKindViaGetAll(store, wanted, finish, markSwept);
            }
            if (!epoch) {
                sweep();
                return;
            }
            let metaReq;
            try {
                metaReq = tx.objectStore(STORE_METADATA).get(META_LIBRARY_EPOCH);
            } catch (_e) {
                finish(false);
                return;
            }
            metaReq.onsuccess = function () {
                const row = metaReq.result;
                const seen = row ? epochOf(row.value) : null;
                if (seen && compareEpochs(seen, epoch) > 0) {
                    markSwept();
                    return;
                }
                sweep();
            };
            metaReq.onerror = function () {
                finish(false);
            };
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

    /** Unique per store instance. `crypto.randomUUID` needs a secure context
     * (PRKS also runs on LAN/HTTP), `getRandomValues` does not. */
    function writerId() {
        const bytes = new Uint8Array(12);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, function (byte) { return (byte + 0x100).toString(16).slice(1); }).join('');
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
        // (`prks-offline-v2:<scope key>`, browser-scope.js). Without a scope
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

        /* A value marked unproven is served by no reader (markUnproven). */
        function servable(envelope) {
            return current(envelope) && envelope.unproven == null;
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

        /* A read that failed looks like an absent row to most callers. */
        let readFailures = 0;

        /* The newest unproven mark this page has seen committed. A request
         * that starts now starts after that mark, in every tab: tab clocks
         * cannot order requests against another tab's mark. */
        /** @type {{ series: string, sequence: number } | null} */
        let seenMark = null;
        function learnMark(value) {
            const mark = markOf(value);
            if (!mark) return;
            if (!seenMark || seenMark.series !== mark.series || seenMark.sequence < mark.sequence) seenMark = mark;
        }
        function learn(row) {
            if (current(row)) learnMark(row.unproven);
        }
        /* Every transaction over the metadata reads the last mark too. */
        function learnFrom(meta) {
            return meta.get(META_UNPROVEN).then(function (row) { if (row) learnMark(row.value); });
        }

        function runRequest(storeName, mode, fn) {
            return fence().then(function () {
                return runIdbStoreRequest(openDb, storeName, mode, fn);
            });
        }

        /** @param {{ ok: boolean }} r */
        function counted(r) {
            if (!r.ok) readFailures += 1;
            return r.ok;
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
                return learnFrom(tx.objectStore(STORE_METADATA)).then(function () {
                    return tx.objectStore(STORE_METADATA).get(META_LIBRARY_EPOCH);
                }).then(function (row) {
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

        /**
         * Runs `op(store)` on `storeName` in one readwrite transaction with the
         * cache's `library_epoch`. A page older than the cache (a tab loaded
         * before a restore) never touches what a newer page cached: its op is
         * skipped and the call resolves to `whenNewer`. Otherwise it resolves
         * true only when the transaction committed.
         */
        function inCurrentEpoch(storeName, op, whenNewer) {
            return fence().then(openDb).then(function (db) {
                if (!db) return false;
                // A scope without an epoch opens no database (resolveDbName);
                // only a caller-named one (tests) may cache without an epoch.
                const epoch = pageEpoch();
                let tx;
                try {
                    tx = db.transaction([storeName, STORE_METADATA], 'readwrite');
                } catch (_e) {
                    return false;
                }
                const done = tx.done.then(function () { return true; }, function () { return false; });
                let newer = false;
                return learnFrom(tx.objectStore(STORE_METADATA)).then(function () {
                    return tx.objectStore(STORE_METADATA).get(META_LIBRARY_EPOCH);
                }).then(function (row) {
                    const seen = row ? epochOf(row.value) : null;
                    if (epoch && seen && compareEpochs(seen, epoch) > 0) {
                        newer = true;
                        return undefined;
                    }
                    return op(tx.objectStore(storeName), epoch, tx.objectStore(STORE_METADATA));
                }).then(function () {
                    return done.then(function (ok) { return ok && (newer ? whenNewer : true); });
                }, function () {
                    try {
                        tx.abort();
                    } catch (_e) {
                        /* already finished */
                    }
                    return done.then(function () { return false; });
                });
            }).catch(function () {
                return false;
            });
        }

        /* Names one committed write of one key, so a tab can tell the
         * envelope it read from any write that replaced it. */
        const writer = writerId();
        let writes = 0;
        function nextWriteId() {
            writes += 1;
            return writer + ':' + writes;
        }

        function revisionOf(value) {
            return value !== null && typeof value === 'object' && !Array.isArray(value) &&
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

        /**
         * Whether `held` is still the write `basis` was read from: true, false,
         * or null when neither has a `writeId` (both from an older page), so
         * the two cannot be told apart.
         */
        function heldAsBasis(held, basis) {
            if (!current(held)) return false;
            if (!held.writeId && !basis.writeId) return null;
            return held.writeId === basis.writeId;
        }

        /**
         * Writes one envelope stamped with this page's epoch; refused (false)
         * on a page older than the cache.
         *
         * Without `basis` the envelope holds a server read. Another tab may
         * have stored `key` from a later read: an envelope with a lower
         * server `revision` than the held one, or else one whose read was
         * provably answered before the held read was requested, is not
         * written, and the call still resolves true.
         *
         * A held envelope marked unproven is replaced only by a server read
         * whose `requestMark` (requestMark) is at or past the mark; any other
         * read is not written, and the call resolves true. A derived write
         * over it is refused.
         *
         * With `basis` the envelope is derived from that cached envelope. It
         * keeps the `readStart` of `basis`, and it
         * is written only while `basis` is still the held write; otherwise
         * nothing is written and the call resolves false. When neither has
         * a `writeId` (both stored by an older page), the two cannot be told
         * apart: the held envelope is deleted, and the call resolves false.
         */
        function putCurrent(storeName, key, envelope, basis) {
            let refused = false;
            return inCurrentEpoch(storeName, function (store, epoch) {
                return store.get(key).then(function (held) {
                    if (basis) {
                        const same = heldAsBasis(held, basis);
                        if (same !== true || isMarked(held)) {
                            refused = true;
                            return same === null ? store.delete(key) : undefined;
                        }
                    } else if (current(held) && held.unproven != null) {
                        if (!startedAfter(envelope.requestMark, held.unproven)) {
                            learn(held);
                            return undefined;
                        }
                    } else if (current(held) && olderRead(envelope, held)) {
                        return undefined;
                    }
                    if (basis) envelope.readStart = held.readStart || null;
                    envelope.libraryEpoch = epoch;
                    envelope.writeId = nextWriteId();
                    return store.put(envelope);
                });
            }, false).then(function (ok) {
                return ok && !refused;
            });
        }

        /**
         * Deletes one key. On a page older than the cache nothing of its own
         * Library is left there (the newer page's fence cleared it), so the
         * delete is skipped and reports true: what the newer page cached stays.
         */
        function deleteCurrent(storeName, key) {
            return inCurrentEpoch(storeName, function (store) {
                return store.delete(key);
            }, true);
        }

        function orderRecord(order) {
            if (!order || typeof order !== 'object') return null;
            return { scope: order.scope, epoch: order.epoch, device: order.device, sequence: order.sequence };
        }

        /* `readOrder` is the durable-queue watermark taken after the server
         * read behind `value` (offline-runtime), and `readStart` the one
         * taken before its request. There is no default: a value
         * stored without one proves nothing to the sync reconcile core.
         * `basis` is the cached envelope `value` was derived from, when it
         * was not read from the server (putCurrent). */
        function putEntity(kind, id, value, sourceRevision, readOrder, basis, readStart, requestMark) {
            const cachedAt = now();
            const envelope = {
                kind: String(kind),
                id: String(id),
                value: value,
                cachedAt: cachedAt,
                readOrder: orderRecord(readOrder),
                readStart: orderRecord(readStart),
                requestMark: markOf(requestMark),
                sourceRevision: sourceRevision != null ? String(sourceRevision) : '',
                libraryEpoch: null,
            };
            return putCurrent(STORE_ENTITIES, [envelope.kind, envelope.id], envelope, basis);
        }

        /**
         * Replaces one entity with `merge(heldValue)` inside the transaction
         * that read it, so a write committed by another tab is merged, never
         * overwritten. `merge` must be synchronous; null writes nothing.
         * `readOrder` is the order of the read the written value comes from.
         */
        function updateEntity(kind, id, merge, readOrder) {
            return inCurrentEpoch(STORE_ENTITIES, function (store, epoch) {
                return store.get([String(kind), String(id)]).then(function (row) {
                    if (current(row) && row.unproven != null) return undefined;
                    const next = merge(current(row) ? row.value : null);
                    if (next == null) return undefined;
                    const cachedAt = now();
                    return store.put({
                        kind: String(kind),
                        id: String(id),
                        value: next,
                        cachedAt: cachedAt,
                        readOrder: readOrder || null,
                        readStart: current(row) ? row.readStart || null : null,
                        sourceRevision: '',
                        libraryEpoch: epoch,
                        writeId: nextWriteId(),
                    });
                });
            }, false);
        }

        function getEntity(kind, id) {
            return runRequest(STORE_ENTITIES, 'readonly', function (store) {
                return store.get([String(kind), String(id)]);
            }).then(function (r) {
                if (!counted(r)) return null;
                learn(r.value);
                return servable(r.value) ? r.value : null;
            });
        }

        /**
         * Like getEntity, but rejects when the read fails: null is only an
         * absent row. With `{ unproven: true }` an envelope marked unproven
         * is returned too, with the value it held and its mark in `unproven`.
         */
        function readEntity(kind, id, options) {
            const marked = !!(options && options.unproven);
            return runRequest(STORE_ENTITIES, 'readonly', function (store) {
                return store.get([String(kind), String(id)]);
            }).then(function (r) {
                if (!counted(r)) throw new Error('offline cache read failed');
                learn(r.value);
                if (servable(r.value)) return r.value;
                return marked && current(r.value)
                    ? Object.assign({}, r.value, { value: r.value.unprovenValue }) : null;
            });
        }

        /**
         * Marks one entity unproven, in every tab: no reader serves it until
         * a server read whose request started after the mark replaces it. A
         * delete or a sweep keeps the mark. The held value stays in
         * `unprovenValue` for a caller that asks for it (readEntity).
         * Resolves true when the mark committed.
         */
        function markUnproven(kind, id) {
            const key = [String(kind), String(id)];
            /** @type {{ series: string, sequence: number } | null} */
            let mark = null;
            return inCurrentEpoch(STORE_ENTITIES, function (store, epoch, meta) {
                return meta.get(META_UNPROVEN).then(function (last) {
                    const held = last ? markOf(last.value) : null;
                    mark = held ? { series: held.series, sequence: held.sequence + 1 }
                        : { series: writerId(), sequence: 1 };
                    return Promise.all([store.get(key), meta.put({ key: META_UNPROVEN, value: mark })]);
                }).then(function (results) {
                    const held = results[0];
                    const kept = current(held) ? held : null;
                    return store.put({
                        kind: key[0],
                        id: key[1],
                        /* A reader that skips the mark check finds no value. */
                        value: null,
                        unprovenValue: !kept ? null : isMarked(kept) ? kept.unprovenValue : kept.value,
                        cachedAt: now(),
                        readOrder: kept ? kept.readOrder || null : null,
                        readStart: kept ? kept.readStart || null : null,
                        requestMark: null,
                        sourceRevision: '',
                        libraryEpoch: epoch,
                        writeId: nextWriteId(),
                        unproven: mark,
                    });
                });
            }, true).then(function (ok) {
                if (ok) learnMark(mark);
                return ok;
            });
        }

        function deleteEntity(kind, id) {
            const key = [String(kind), String(id)];
            return inCurrentEpoch(STORE_ENTITIES, function (store) {
                return store.get(key).then(function (held) {
                    return isMarked(held) ? undefined : store.delete(key);
                });
            }, true);
        }

        /**
         * Deletes one entity only while `basis` is still the held write, in
         * one transaction. Resolves 'deleted', 'kept' when another write
         * replaced or removed `basis`, or false when the delete failed. When
         * neither has a `writeId`, the held envelope is deleted.
         */
        function deleteEntityIfHeld(kind, id, basis) {
            const key = [String(kind), String(id)];
            let kept = false;
            return inCurrentEpoch(STORE_ENTITIES, function (store) {
                return store.get(key).then(function (held) {
                    if (heldAsBasis(held, basis) === false || isMarked(held)) {
                        kept = true;
                        return undefined;
                    }
                    return store.delete(key);
                });
            }, true).then(function (ok) {
                if (!ok) return false;
                return kept ? 'kept' : 'deleted';
            });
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
            return runRequest(STORE_ENTITIES, 'readonly', function (store) {
                return range ? store.getAll(range) : store.getAll();
            }).then(function (r) {
                if (!counted(r) || !Array.isArray(r.value)) return null;
                return r.value.filter(function (row) {
                    learn(row);
                    return servable(row) && (range || String(row.kind) === String(kind));
                });
            }).catch(function () {
                return null;
            });
        }

        /**
         * Removes every cached entity of one kind. Resolves true only when the
         * physical cleanup committed (see offline-runtime coherence).
         */
        function deleteEntitiesByKind(kind) {
            const wanted = String(kind);
            return fence().then(openDb)
                .then(function (db) {
                    // Cursor multi-request sweeps stay on the raw IDB handle.
                    const raw = rawDb(db);
                    if (!raw) return false;
                    return deleteEntitiesByKindOnRawDb(raw, wanted, kindKeyRange(wanted), pageEpoch());
                })
                .catch(function () {
                    return false;
                });
        }

        /* `readOrder`, `basis` and `readStart` as for putEntity. */
        function putList(listKey, value, sourceRevision, readOrder, basis, readStart) {
            const cachedAt = now();
            const envelope = {
                listKey: String(listKey),
                value: value,
                cachedAt: cachedAt,
                readOrder: orderRecord(readOrder),
                readStart: orderRecord(readStart),
                sourceRevision: sourceRevision != null ? String(sourceRevision) : '',
                libraryEpoch: null,
            };
            return putCurrent(STORE_LISTS, envelope.listKey, envelope, basis);
        }

        function getList(listKey) {
            return runRequest(STORE_LISTS, 'readonly', function (store) {
                return store.get(String(listKey));
            }).then(function (r) {
                return counted(r) && current(r.value) ? r.value : null;
            });
        }

        function deleteList(listKey) {
            return deleteCurrent(STORE_LISTS, String(listKey));
        }

        /**
         * Empties the cache in one transaction, keeping the `library_epoch`
         * row: the epoch the cache was fenced at still holds, so a store that
         * already fenced need not fence again, and the next one does not take
         * the missing row for a restore and drop what was cached since.
         */
        function clearAll() {
            return fence().then(openDb).then(function (db) {
                if (!db) return false;
                let tx;
                try {
                    tx = db.transaction([STORE_METADATA, STORE_ENTITIES, STORE_LISTS], 'readwrite');
                } catch (_e) {
                    return false;
                }
                const done = tx.done.then(function () { return true; }, function () { return false; });
                const meta = tx.objectStore(STORE_METADATA);
                /* The mark sequence stays: every later mark must be past what tabs have seen. */
                return Promise.all([meta.get(META_LIBRARY_EPOCH), meta.get(META_UNPROVEN)]).then(function (kept) {
                    return Promise.all([
                        tx.objectStore(STORE_ENTITIES).clear(),
                        tx.objectStore(STORE_LISTS).clear(),
                        meta.clear(),
                    ]).then(function () {
                        return Promise.all(kept.filter(Boolean).map(function (row) { return meta.put(row); }));
                    });
                }).then(function () {
                    return done;
                }, function () {
                    try {
                        tx.abort();
                    } catch (_e) {
                        /* already finished */
                    }
                    return done.then(function () { return false; });
                });
            }).catch(function () {
                return false;
            });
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

        function countAll(storeName) {
            return runRequest(storeName, 'readonly', function (store) {
                return store.count();
            }).then(function (r) {
                return r.ok && typeof r.value === 'number' ? r.value : 0;
            });
        }

        function approxBytes(storeName) {
            return runRequest(storeName, 'readonly', function (store) {
                return store.getAll ? store.getAll() : null;
            }).then(function (r) {
                if (!r.ok || !Array.isArray(r.value)) return 0;
                let total = 0;
                r.value.forEach(function (row) {
                    total += approxJsonBytes(row);
                });
                return total;
            });
        }

        /** Aggregate, privacy-safe: counts and an approximate byte size only. */
        function stats() {
            return Promise.all([
                countAll(STORE_ENTITIES),
                countAll(STORE_LISTS),
                approxBytes(STORE_ENTITIES),
                approxBytes(STORE_LISTS),
                isAvailable(),
            ]).then(function (results) {
                return {
                    available: results[4],
                    entityCount: results[0],
                    listCount: results[1],
                    approxBytes: results[2] + results[3],
                };
            });
        }

        return {
            isAvailable: isAvailable,
            putEntity: putEntity,
            getEntity: getEntity,
            readEntity: readEntity,
            markUnproven: markUnproven,
            /** Stamp a server read with this when its request starts (putEntity). */
            requestMark: function () { return seenMark; },
            readFailures: function () { return readFailures; },
            updateEntity: updateEntity,
            getEntitiesByKind: getEntitiesByKind,
            deleteEntity: deleteEntity,
            deleteEntityIfHeld: deleteEntityIfHeld,
            deleteEntitiesByKind: deleteEntitiesByKind,
            putList: putList,
            getList: getList,
            deleteList: deleteList,
            clearAll: clearAll,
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
