/**
 * PRKS browser scope -- which account's browser storage this page may open.
 *
 * Every durable or cached browser store belongs to one scope,
 * `(instance_id, library_id, user_id)`, read from `GET /api/session`
 * (docs/postgresql-architecture.md §10.3). Stores are named per scope, so a
 * page never opens another account's queue, cache or PDF cache, and pending
 * rows of another account stay where they are until that account signs in
 * here again.
 *
 * Fail closed. A page gets a scope only from a confirmed session:
 *   - 200 with an instance, a Library and a user: that scope. It is also
 *     recorded as the browser's last confirmed scope (ids only, no secrets).
 *   - The server unreachable (network error, 502, 503, 504): the last
 *     confirmed scope, if one is recorded and this browser is a trusted
 *     device for it, so an offline reload still opens that account's data.
 *     Nothing else.
 *   - Any other answer (401, 403, 404, a malformed body): no scope, and the
 *     record is forgotten. A server without accounts, a signed-out browser or
 *     an unknown answer never opens any store.
 *
 * The session read goes through the request coordinator and is bounded:
 * past `sessionTimeoutMs` it counts as unreachable, and its late answer is
 * dropped unread, so it can never record over a newer one. Answers are
 * ordered by when their read began, across tabs: an answer that a later read
 * outranks is neither recorded nor acted on, and the page reads again.
 *
 * The page's scope is fixed once resolved. `verify()` re-reads the session:
 *   - 'same'         the session is still this scope.
 *   - 'signed_out'   no session (401 or similar): the session expired. Sync
 *                    holds; rows stay, and the same account signing in again
 *                    resumes this page. The page emits `{ type: 'signed-out' }`
 *                    once, and `{ type: 'signed-in', lastAnswerAt }` when a later
 *                    read finds this account again; what the page asked for
 *                    after `lastAnswerAt` was refused. `signedOut()` tells which it is.
 *   - 'logged_out'   this account signed out explicitly (`signOut()`, in
 *                    this tab or another). The page's scope is retired.
 *   - 'changed'      another account signed in here. The page's scope is
 *                    retired.
 *   - 'unreachable'  the server did not answer.
 *   - 'unbound'      this page has no scope at all; only a reload binds one.
 *   - 'reachable'    this page bound nothing because its first session read
 *                    found the server unreachable, and the server answers
 *                    now. The page emits `{ type: 'reachable' }` and reloads
 *                    once, so the reload binds whoever is signed in.
 * A retired scope's stores close and refuse to open, sync stops for good, and
 * nothing is deleted unless the sign-out asked for removal
 * (`signOut({ removeData: true })`). A reload binds whoever is signed in then.
 *
 * Device trust (#1784). Each account that signs in here is recorded as a
 * trusted or a shared device (`device:<scope key>` in the record's database;
 * no record is shared). The sign-in dialog records the choice for the
 * account its answer names (`confirmSession`); loopback-owner mode has no
 * sign-in and is trusted. On a shared device:
 *   - an offline start opens nothing (above);
 *   - the caller of `signOut()` asks for `{ removeData: true }`;
 *   - a start that finds nobody signed in removes the caches and autosaved layouts of
 *     every shared account (`removeScopeStores` with `keepDurable`): its
 *     session ended without a sign-out. The operation queue, recovery
 *     drafts and named workspaces stay for that account's next sign-in.
 *
 * Library content. A confirmed session answer (at start, or a later
 * same-scope `verify()`) also names which runtime
 * holds the Library's content (`libraryContent()`: 'postgres', the only runtime).
 * A scope bound from the offline record names none (null), so a caller that
 * needs it treats an offline page as not knowing.
 *
 * Library epoch (§10.4, §11.4). A session answer names the Library's epoch,
 * and an answer without a valid one binds no scope. The page acts under the
 * epoch it bound with (`pageEpoch()`, recorded with the scope for an offline
 * reload). `latestEpoch()` is the highest epoch a later session read of the
 * same scope named; a higher one emits `{ type: 'epoch', epoch }`. A header
 * epoch (`noteEpoch()`, the request coordinator reports every answer's) only
 * prompts that read, since a header does not say whose Library it is. Once it is
 * above the page's epoch, the Library was restored: changes made under the
 * older epoch are never sent, and this page keeps refusing new ones until a
 * reload binds the new epoch.
 *
 * Role. A session answer names the account's role in the Library ('owner',
 * 'editor' or 'reader'). It is recorded with the scope for an offline start,
 * and `readOnly()` is true for a Reader. A later answer with another role
 * emits `{ type: 'role', role, previous }`. A refused request
 * (`noteRefusal()`) prompts a session read, so an open page learns it soon.
 * The role only decides what the page offers: the server checks every change.
 *
 * The page re-verifies on its own lifecycle (visible again, focus, online,
 * page show, and once a minute while visible), not only before a send, so an
 * idle page with an empty queue also notices another account.
 *
 * The record of the last confirmed scope lives in its own small IndexedDB
 * database, so the service worker can read it too (`frontend/sw.source.js` names
 * the same database, stores and keys). The page also tells the worker which
 * scope it is bound to, so the worker serves each page its own PDF cache.
 *
 * A copy of the record's scope key is kept in localStorage
 * (`prksLastConfirmedScopeKey()`), for a store that must be named before the
 * page's first session read can answer: the workspace layout is restored
 * while the page loads. It follows every change of the record, ordered by
 * when its session read began, and holds no key after a refusal or a
 * sign-out. A page that names a store with it MUST compare the key with the
 * scope it binds (`resolve()`). The copy also says whether that account's
 * device choice is trusted (`trusted`; false for an account the copy names
 * newly until a page learns the choice), so a shared device restores nothing
 * before its session read.
 *
 * A removal of every store of a scope (not one that keeps unsent work) first
 * counts up the scope's removal generation in localStorage
 * (`prksScopeRemovalGeneration()`). A tab still open on the ended session can
 * retry a write after the removal, also after the account signed in again. An
 * owner that writes for the scope reads the generation when its page starts;
 * while a higher one is stored, it writes nothing and takes back a write that
 * landed meanwhile. A page of a later session starts with the higher one.
 */
(function (root) {
    'use strict';

    const SESSION_PATH = '/api/session';
    const LOGIN_PATH = '/api/login';
    const LOGOUT_PATH = '/api/logout';
    const POINTER_DB_NAME = 'prks-browser-scope-v1';
    // Version 2 adds the worker's per-client bindings (`clients`); the worker
    // opens the same version.
    const POINTER_DB_VERSION = 2;
    const POINTER_STORE = 'pointer';
    const CLIENTS_STORE = 'clients';
    const POINTER_KEY = 'current';
    // An explicit sign-out of one scope, so a page that missed the broadcast
    // still retires (instead of holding as for an expired session).
    const LOGOUT_KEY = 'logged_out';
    // `device:<scope key>`: whether this browser keeps that account's data (a trusted device). No record is a
    // shared device.
    const DEVICE_PREFIX = 'device:';
    // A shared choice made at a sign-in whose answer did not name the account: the next confirmed start
    // records it for the account it finds, and until then no account opens offline.
    const HELD_SHARED_KEY = 'held_shared';
    const SESSION_TIMEOUT_MS = 10000;
    const LIFECYCLE_MIN_INTERVAL_MS = 2000;
    const LIFECYCLE_POLL_MS = 60000;
    // A page that bound nothing because the server did not answer at start asks again this often, as a
    // 502 or a server restart fires no `online` event.
    const RECONNECT_POLL_MS = 5000;
    const CHANNEL_NAME = 'prks-browser-scope';
    const MIRROR_KEY = 'prks.scope.v1';
    const REMOVED_PREFIX = 'prks.scope.removed.v1:';
    const BIND_MESSAGE = 'prks-scope-bind';
    const UNREACHABLE_STATUSES = [502, 503, 504];
    // Reads in a row that a newer read (in any tab) outranked before the page
    // gives up for now: it binds nothing, or a verify reports 'unreachable'.
    const MAX_SESSION_READS = 3;
    // A scope id is the server's identifier; these characters keep it safe in
    // a database and cache name.
    const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
    // The server's grammar for an epoch: 1 to the largest bigint, in decimal.
    const EPOCH_PATTERN = /^[1-9][0-9]{0,18}$/;

    /**
     * Base names of the per-scope stores. The full name is `<base>:<scope key>`;
     * the PDF cache's is `<base>:<scope key>:<page epoch>` (§10.4): it holds
     * file bytes, which carry no epoch of their own to filter by, so each
     * Library epoch has its own cache (frontend/sw.source.js).
     */
    const STORE_BASES = Object.freeze({
        local: 'prks-local-v2',
        offline: 'prks-offline-v3',
        pdf: 'prks-pdf-v3',
    });

    // Through the request coordinator (frontend/AGENTS.md transport boundary),
    // never deduplicated or cached: each read is a fresh answer.
    function defaultFetch(url, init) {
        if (typeof root.prksRequest !== 'function') return Promise.reject(new Error('the request coordinator is unavailable'));
        return root.prksRequest(url, init, { dedupe: false });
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

    function validId(value) {
        return typeof value === 'string' && ID_PATTERN.test(value);
    }

    /** An epoch as its canonical decimal string, or null. */
    function epochOf(value) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) value = String(value);
        return typeof value === 'string' && EPOCH_PATTERN.test(value) ? value : null;
    }

    /** Which runtime holds the Library's content ('postgres'), or null for anything else. */
    function contentOf(value) {
        return value === 'postgres' ? value : null;
    }

    /** Orders two canonical epochs (they may exceed a double's integers). */
    function compareEpochs(a, b) {
        if (a.length !== b.length) return a.length < b.length ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    }

    function roleOf(value) {
        return value === 'owner' || value === 'editor' || value === 'reader' ? value : null;
    }

    /** The scope a session body names, or null when it does not name one completely. */
    function scopeFromSession(body) {
        if (!body || typeof body !== 'object') return null;
        const library = body.library;
        const user = body.user;
        const instanceId = body.instance_id;
        const libraryId = library && library.id;
        const userId = user && user.id;
        if (!validId(instanceId) || !validId(libraryId) || !validId(userId)) return null;
        return makeScope(instanceId, libraryId, userId);
    }

    function makeScope(instanceId, libraryId, userId) {
        return Object.freeze({
            instanceId: instanceId,
            libraryId: libraryId,
            userId: userId,
            key: instanceId + '.' + libraryId + '.' + userId,
        });
    }

    /** A recorded scope, checked as strictly as a session body. */
    function scopeFromRecord(record) {
        if (!record || typeof record !== 'object') return null;
        const s = record.scope;
        if (!s || !validId(s.instanceId) || !validId(s.libraryId) || !validId(s.userId)) return null;
        return makeScope(s.instanceId, s.libraryId, s.userId);
    }

    function sameScope(a, b) {
        return !!a && !!b && a.key === b.key;
    }

    function validKey(value) {
        if (typeof value !== 'string') return false;
        const ids = value.split('.');
        return ids.length === 3 && ids.every(validId);
    }

    function defaultStorage() {
        // Reading localStorage throws SecurityError where the browser denies storage; a worker has none.
        try {
            return root.localStorage || null;
        } catch (_e) {
            return null;
        }
    }

    /** `{ key, at, trusted }` of the copied record, or null. */
    function readMirror(storage) {
        if (!storage) return null;
        let value = null;
        try {
            value = JSON.parse(storage.getItem(MIRROR_KEY) || 'null');
        } catch (_e) {
            return null;
        }
        if (!value || typeof value !== 'object' || !(Number(value.at) >= 0)) return null;
        return {
            key: validKey(value.key) ? value.key : null,
            at: Number(value.at),
            trusted: value.trusted === true,
            role: roleOf(value.role),
        };
    }

    /** Copies a record change decided by a read begun at `at`; an older read never overwrites a newer copy. */
    function writeMirror(storage, key, at, role) {
        if (!storage) return;
        const current = readMirror(storage);
        if (current && current.at > at) return;
        // The same account keeps its copied device choice; a page that learns a newer choice copies it.
        const trusted = !!key && !!current && current.key === key && current.trusted;
        try {
            storage.setItem(MIRROR_KEY, JSON.stringify(Object.assign({ key: key, at: at },
                trusted ? { trusted: true } : null, key && role ? { role: role } : null)));
        } catch (_e) {
            // Storage refused: the page names no such store until a later copy succeeds.
        }
    }

    /** How many times every store of `key` was removed here: 0 for never, null when it cannot be read. */
    function readGeneration(storage, key) {
        if (!storage || storage === DENIED) return null;
        let value;
        try {
            value = storage.getItem(REMOVED_PREFIX + key);
        } catch (_e) {
            return null;
        }
        if (value === null) return 0;
        const generation = Number(value);
        return Number.isSafeInteger(generation) && generation > 0 ? generation : null;
    }

    function markRemoved(storage, key) {
        // A refused storage is already named in `kept`.
        if (!storage || storage === DENIED) return true;
        const generation = readGeneration(storage, key);
        try {
            storage.setItem(REMOVED_PREFIX + key, String((generation || 0) + 1));
            return true;
        } catch (_e) {
            return false;
        }
    }

    /**
     * The removal generation of scope `key` (`readGeneration`). An owner that writes for the scope MUST read it
     * when its page starts, and before and after each write: a higher one means its stores were removed.
     */
    function removalGeneration(key, storage) {
        return readGeneration(arguments.length > 1 ? storage : defaultStorage(), key);
    }

    /** Copies the device choice of `key` into the copy, while the copy still names `key`. */
    function writeMirrorTrust(storage, key, trusted) {
        if (!storage) return;
        const current = readMirror(storage);
        if (!current || current.key !== key || current.trusted === trusted) return;
        try {
            storage.setItem(MIRROR_KEY, JSON.stringify(Object.assign({ key: key, at: current.at, trusted: trusted },
                current.role ? { role: current.role } : null)));
        } catch (_e) {
            // Storage refused: the copy stays shared, so the next start waits for its session read.
        }
    }

    /** The scope key of the browser's last confirmed session, read synchronously, or null. */
    function lastConfirmedScopeKey(storage) {
        const mirror = readMirror(arguments.length ? storage : defaultStorage());
        return mirror ? mirror.key : null;
    }

    /**
     * `{ key, at, trusted }` of the browser's last confirmed session, read synchronously, or null. `at` changes
     * with each confirmation, so a reader can tell a later sign-in of the same account from the one it saw.
     */
    function lastConfirmedScope(storage) {
        return readMirror(arguments.length ? storage : defaultStorage());
    }

    function storeName(base, scope) {
        return base + ':' + scope.key;
    }

    /* A storage the browser refuses to hand out: it may hold data, so a removal reports it as kept. */
    const DENIED = Object.freeze({ denied: true });

    /** `root[name]`, null when the browser has no such API, or DENIED when reading it throws. */
    function rootApi(name) {
        try {
            return root[name] || null;
        } catch (_e) {
            return DENIED;
        }
    }

    /**
     * The owners of other per-scope stores. `names(key)` lists the `databases`, and the localStorage and
     * sessionStorage `keys` and `prefixes`, the owner writes for a scope. `settle()`, when present, resolves
     * once the owner's writers stopped: 'closed', or 'pending' while a write may still land.
     */
    function defaultStoreOwners() {
        const recovery = root.prksEditorRecovery;
        return {
            recovery: recovery && typeof recovery.storedNames === 'function'
                ? {
                    names: recovery.storedNames,
                    settle: typeof recovery.retirement === 'function' ? recovery.retirement : null,
                    durable: true,
                }
                : null,
            workspaces: typeof root.prksWorkspaceStoredNames === 'function'
                ? {
                    names: root.prksWorkspaceStoredNames,
                    durableNames: typeof root.prksWorkspaceSavedNames === 'function' ? root.prksWorkspaceSavedNames : null,
                }
                : null,
            navigation: typeof root.prksNavigationStoredNames === 'function' ? { names: root.prksNavigationStoredNames } : null,
            // Record ids and coordinates, no text: a sign-out that keeps the account's work keeps them.
            researchGraph: typeof root.prksResearchGraphStoredNames === 'function'
                ? { names: root.prksResearchGraphStoredNames, durable: true } : null,
            highlightMeanings: typeof root.prksHighlightMeaningStoredNames === 'function'
                ? { names: root.prksHighlightMeaningStoredNames } : null,
            // A page read offline waits here for the server.
            readingPlaces: typeof root.prksReadingPlaceStoredNames === 'function'
                ? { names: root.prksReadingPlaceStoredNames, durable: true } : null,
            // The address of a new file that waits for its pages.
            triedManifests: typeof root.prksTriedManifestStoredNames === 'function'
                ? { names: root.prksTriedManifestStoredNames, durable: true } : null,
            // Titles and search words: a session that ends on a shared device leaves none.
            activity: typeof root.prksActivityStoredNames === 'function' ? { names: root.prksActivityStoredNames } : null,
            pins: typeof root.prksPinsStoredNames === 'function' ? { names: root.prksPinsStoredNames } : null,
            // Pinned or moved offline, and not sent yet.
            pinChanges: typeof root.prksPinChangesStoredNames === 'function'
                ? { names: root.prksPinChangesStoredNames, durable: true } : null,
        };
    }

    // A connection closed inside a running transaction still blocks the delete until that transaction ends.
    const BLOCKED_DELETE_WAIT_MS = 5000;

    /** True once `name` is deleted; false when it failed or a connection still blocks it after `waitMs`. */
    function deleteDatabase(factory, name, waitMs) {
        return new Promise(function (resolve) {
            let request;
            try {
                request = factory.deleteDatabase(name);
            } catch (_e) {
                resolve(false);
                return;
            }
            request.onsuccess = function () { resolve(true); };
            request.onerror = function () { resolve(false); };
            request.onblocked = function () { setTimeout(function () { resolve(false); }, waitMs); };
        });
    }

    /** False when `storage` was refused or a call failed. No storage at all holds nothing. */
    function removeWebStorage(storage, keys, prefixes) {
        if (storage === DENIED) return false;
        if (!storage) return true;
        try {
            const names = [];
            for (let i = 0; i < storage.length; i++) names.push(storage.key(i));
            names.forEach(function (name) {
                if (keys.indexOf(name) !== -1 || prefixes.some(function (p) { return name.indexOf(p) === 0; })) {
                    storage.removeItem(name);
                }
            });
            return true;
        } catch (_e) {
            return false;
        }
    }

    function removePdfCaches(cachesApi, prefix, kept) {
        if (cachesApi === DENIED) {
            kept.push(STORE_BASES.pdf);
            return Promise.resolve();
        }
        if (!cachesApi) return Promise.resolve();
        return Promise.resolve().then(function () {
            return cachesApi.keys();
        }).then(function (names) {
            return Promise.all(names.filter(function (name) {
                return name.indexOf(prefix) === 0;
            }).map(function (name) {
                return Promise.resolve().then(function () {
                    return cachesApi.delete(name);
                }).then(null, function () {
                    kept.push(name);
                });
            }));
        }).then(null, function () {
            kept.push(STORE_BASES.pdf);
        });
    }

    /** `names` without the entries of `durable`. */
    function withoutNames(names, durable) {
        const keep = function (field) {
            const left = durable[field] || [];
            return (names[field] || []).filter(function (name) { return left.indexOf(name) === -1; });
        };
        return { databases: keep('databases'), keys: keep('keys'), prefixes: keep('prefixes') };
    }

    /**
     * `{ names }` of an owner whose writers stopped, or null: its stores are then kept. With `keepDurable`, an
     * owner's `durableNames(key)` stay.
     */
    function settledOwner(owner, key, keepDurable) {
        if (!owner || typeof owner.names !== 'function') return Promise.resolve(null);
        return Promise.resolve().then(function () {
            return typeof owner.settle === 'function' ? owner.settle() : 'closed';
        }).then(function (outcome) {
            if (outcome === 'pending') return null;
            const names = owner.names(key);
            if (!keepDurable || typeof owner.durableNames !== 'function') return names;
            return withoutNames(names, owner.durableNames(key));
        }).then(null, function () {
            return null;
        });
    }

    /**
     * Removes every store of scope `key` from this browser: its databases, its PDF caches of every epoch,
     * and its localStorage and sessionStorage names. The scope MUST be retired first, so no page of it
     * opens them again. Resolves `{ removed, kept }`: `kept` names what the browser may still hold. An owner
     * missing from the page, or whose writers did not stop, keeps its stores and is named in `kept`; so is
     * a refused storage or a failed call. A removal is never reported complete while it skipped data.
     * With `env.keepDurable`, the stores that hold what the user made and the server lacks (the operation
     * queue, every `durable` owner's stores and every owner's `durableNames`) are left alone and are not
     * named in `kept`: only the caches and the autosaved layouts go.
     * Without it, and once every owner's writers stopped, the scope's removal generation counts up
     * (`removalGeneration`) before anything is deleted; a count the browser refuses is named in `kept`.
     */
    function removeScopeStores(key, env) {
        const e = env || {};
        const option = function (name, fallback) {
            return Object.prototype.hasOwnProperty.call(e, name) ? e[name] : fallback();
        };
        const factory = option('indexedDB', defaultIndexedDB);
        const cachesApi = option('caches', function () { return rootApi('caches'); });
        const local = option('localStorage', function () { return rootApi('localStorage'); });
        const session = option('sessionStorage', function () { return rootApi('sessionStorage'); });
        const blockedWaitMs = option('blockedWaitMs', function () { return BLOCKED_DELETE_WAIT_MS; });
        const allOwners = e.owners || defaultStoreOwners();
        const kept = [];
        const databases = (e.keepDurable ? [] : [STORE_BASES.local + ':' + key]).concat([STORE_BASES.offline + ':' + key]);
        const keys = [];
        const prefixes = [];
        const owners = {};
        Object.keys(allOwners).forEach(function (name) {
            const owner = allOwners[name];
            if (!(e.keepDurable && owner && owner.durable)) owners[name] = owner;
        });
        const ownerNames = Object.keys(owners);
        return Promise.all(ownerNames.map(function (owner) {
            return settledOwner(owners[owner], key, !!e.keepDurable);
        })).then(function (lists) {
            // A mark would stop writers this removal waits for and delete what it reports as kept.
            const stillWriting = ownerNames.some(function (name, i) { return !lists[i] && owners[name]; });
            if (!e.keepDurable && !stillWriting && !markRemoved(local, key)) kept.push(REMOVED_PREFIX + key);
            lists.forEach(function (names, i) {
                if (!names) {
                    kept.push(ownerNames[i]);
                    return;
                }
                Array.prototype.push.apply(databases, names.databases || []);
                Array.prototype.push.apply(keys, names.keys || []);
                Array.prototype.push.apply(prefixes, names.prefixes || []);
            });
            if (!removeWebStorage(local, keys, prefixes)) kept.push('localStorage');
            if (!removeWebStorage(session, keys, prefixes)) kept.push('sessionStorage');
            const dbs = databases.map(function (name) {
                if (!factory || typeof factory.deleteDatabase !== 'function') {
                    kept.push(name);
                    return Promise.resolve();
                }
                return deleteDatabase(factory, name, blockedWaitMs).then(function (ok) {
                    if (!ok) kept.push(name);
                });
            });
            return Promise.all([removePdfCaches(cachesApi, STORE_BASES.pdf + ':' + key + ':', kept)].concat(dbs));
        }).then(function () {
            return { removed: kept.length === 0, kept: kept };
        });
    }

    /**
     * The record after a refusal or a sign-out: no scope, but still the time
     * it was decided, so an answer from a read that began earlier is
     * outranked by it.
     */
    function noScopeRecord(at) {
        return { key: POINTER_KEY, scope: null, confirmedAt: at };
    }

    /** When the read that confirmed a record began (0 when unknown). */
    function confirmedAt(record) {
        return record && Number(record.confirmedAt) > 0 ? Number(record.confirmedAt) : 0;
    }

    /**
     * The last confirmed scope record. Every call opens and closes its own
     * connection. Each change is ordered by when its session read began, so
     * an older answer from any tab never undoes a newer one.
     */
    function createPointer(idbFactory) {
        function withStore(mode, fn) {
            return new Promise(function (resolve, reject) {
                if (!idbFactory) {
                    reject(new Error('IndexedDB is unavailable'));
                    return;
                }
                let req;
                try {
                    req = idbFactory.open(POINTER_DB_NAME, POINTER_DB_VERSION);
                } catch (e) {
                    reject(e);
                    return;
                }
                req.onupgradeneeded = function () {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(POINTER_STORE)) {
                        db.createObjectStore(POINTER_STORE, { keyPath: 'key' });
                    }
                    if (!db.objectStoreNames.contains(CLIENTS_STORE)) {
                        db.createObjectStore(CLIENTS_STORE, { keyPath: 'clientId' });
                    }
                };
                req.onerror = function () { reject(req.error || new Error('open failed')); };
                req.onblocked = function () { reject(new Error('blocked')); };
                req.onsuccess = function () {
                    const db = req.result;
                    let tx;
                    try {
                        tx = db.transaction(POINTER_STORE, mode);
                    } catch (e) {
                        db.close();
                        reject(e);
                        return;
                    }
                    let value;
                    tx.oncomplete = function () { db.close(); resolve(value); };
                    tx.onabort = tx.onerror = function () { db.close(); reject(tx.error || new Error('aborted')); };
                    fn(tx.objectStore(POINTER_STORE), function (v) { value = v; });
                };
            });
        }
        return {
            /** `{ scope, epoch, role }` of the last confirmed session, or null (a record without an epoch included). */
            read: function () {
                return withStore('readonly', function (store, done) {
                    const get = store.get(POINTER_KEY);
                    get.onsuccess = function () {
                        const scope = scopeFromRecord(get.result);
                        const epoch = get.result ? epochOf(get.result.epoch) : null;
                        done(scope && epoch ? { scope: scope, epoch: epoch, role: roleOf(get.result.role) } : null);
                    };
                });
            },
            /**
             * Records a confirmed session of `scope` read from `startedAt`.
             * Resolves with the outcome:
             *   'logged_out'  that scope was signed out at or after the read
             *                 began (in any tab): the answer predates the
             *                 sign-out, so nothing is written.
             *   'stale'       a read that began later (in any tab) confirmed
             *                 another scope, or was refused: that newer answer
             *                 outranks this one, which is not written.
             *   'written'     recorded (or a later read already confirmed the
             *                 same scope).
             * One readwrite transaction, so the checks and the write cannot
             * interleave with another tab's change.
             */
            write: function (scope, startedAt, epoch, role) {
                const began = Number(startedAt) || 0;
                return withStore('readwrite', function (store, done) {
                    const marker = store.get(LOGOUT_KEY);
                    marker.onsuccess = function () {
                        const out = marker.result;
                        if (out && out.scopeKey === scope.key && !(began > (Number(out.at) || 0))) {
                            done('logged_out');
                            return;
                        }
                        const current = store.get(POINTER_KEY);
                        current.onsuccess = function () {
                            if (out && out.scopeKey === scope.key) {
                                // A session confirmed after the sign-out ends it.
                                store.delete(LOGOUT_KEY);
                            }
                            if (confirmedAt(current.result) > began) {
                                done(sameScope(scopeFromRecord(current.result), scope) ? 'written' : 'stale');
                                return;
                            }
                            store.put({
                                key: POINTER_KEY,
                                scope: { instanceId: scope.instanceId, libraryId: scope.libraryId, userId: scope.userId },
                                epoch: epoch,
                                role: role,
                                confirmedAt: began,
                            });
                            done('written');
                        };
                    };
                });
            },
            /**
             * A refusal read from `startedAt` forgets the scope and resolves
             * 'written'. Forgetting keeps the time (a record with no scope),
             * so a confirmation from a read that began before this refusal
             * cannot bring the scope back. A read that began later (in any
             * tab) and confirmed a session outranks this older answer, which
             * resolves 'stale' and changes nothing.
             */
            forget: function (startedAt) {
                const began = Number(startedAt) || 0;
                return withStore('readwrite', function (store, done) {
                    const current = store.get(POINTER_KEY);
                    current.onsuccess = function () {
                        if (confirmedAt(current.result) > began) {
                            done(scopeFromRecord(current.result) ? 'stale' : 'written');
                            return;
                        }
                        store.put(noScopeRecord(began));
                        done('written');
                    };
                });
            },
            /**
             * Records the sign-out of `scope` at `at` (after the server ended
             * the session). The browser had one session, so the record goes
             * whichever account it names (keeping the time, as `forget`
             * does), unless a read begun after the sign-out confirmed it (a
             * new session).
             */
            markLoggedOut: function (scope, at) {
                const when = Number(at) || 0;
                return withStore('readwrite', function (store) {
                    const current = store.get(POINTER_KEY);
                    current.onsuccess = function () {
                        if (!(confirmedAt(current.result) > when)) store.put(noScopeRecord(when));
                        store.put({ key: LOGOUT_KEY, scopeKey: scope.key, at: when });
                    };
                });
            },
            setDevice: function (key, trusted) {
                return withStore('readwrite', function (store) {
                    store.put({ key: DEVICE_PREFIX + key, scopeKey: key, trusted: trusted === true });
                });
            },
            /** True only when scope `key` was recorded as a trusted device and no shared choice is held. */
            trusted: function (key) {
                return withStore('readonly', function (store, done) {
                    const get = store.get(DEVICE_PREFIX + key);
                    const held = store.get(HELD_SHARED_KEY);
                    held.onsuccess = function () {
                        done(!held.result && !!get.result && get.result.trusted === true);
                    };
                });
            },
            /**
             * Like `trusted`, but records a shared device for an account with no choice recorded, so the
             * cleanup at a later signed-out start finds it. A held shared choice is recorded for `key`.
             */
            trustOrShared: function (key) {
                return withStore('readwrite', function (store, done) {
                    const get = store.get(DEVICE_PREFIX + key);
                    const held = store.get(HELD_SHARED_KEY);
                    held.onsuccess = function () {
                        const shared = !get.result || !!held.result;
                        if (held.result) store.delete(HELD_SHARED_KEY);
                        if (shared) store.put({ key: DEVICE_PREFIX + key, scopeKey: key, trusted: false });
                        done(!shared && get.result.trusted === true);
                    };
                });
            },
            holdShared: function () {
                return withStore('readwrite', function (store) { store.put({ key: HELD_SHARED_KEY }); });
            },
            /** Accounts with no choice recorded are not listed: `trustOrShared` records one at each confirmed start. */
            sharedScopes: function () {
                return withStore('readonly', function (store, done) {
                    const all = store.getAll();
                    all.onsuccess = function () {
                        done((all.result || []).filter(function (row) {
                            return row && typeof row.key === 'string' && row.key.indexOf(DEVICE_PREFIX) === 0
                                && row.trusted !== true && validKey(row.scopeKey);
                        }).map(function (row) { return row.scopeKey; }));
                    };
                });
            },
            dropDevice: function (key) {
                return withStore('readwrite', function (store) { store.delete(DEVICE_PREFIX + key); });
            },
            loggedOut: function (scope) {
                return withStore('readonly', function (store, done) {
                    const get = store.get(LOGOUT_KEY);
                    get.onsuccess = function () { done(!!get.result && get.result.scopeKey === scope.key); };
                });
            },
        };
    }

    function createPrksBrowserScope(deps) {
        const options = deps && typeof deps === 'object' ? deps : {};
        const fetchImpl = options.fetchImpl || defaultFetch;
        const idbFactory = Object.prototype.hasOwnProperty.call(options, 'indexedDB')
            ? options.indexedDB
            : defaultIndexedDB();
        const pointer = createPointer(idbFactory);
        const storage = Object.prototype.hasOwnProperty.call(options, 'storage') ? options.storage : defaultStorage();
        const listeners = new Set();
        const sessionTimeoutMs = options.sessionTimeoutMs > 0 ? options.sessionTimeoutMs : SESSION_TIMEOUT_MS;
        const serviceWorker = options.serviceWorker || null;
        const channel = options.channel || null;
        // Wall clock, shared by every tab of the origin: orders a session read
        // against another tab's sign-out.
        // Sub-millisecond where available, so a read begun just after a
        // sign-out is not mistaken for one begun before it.
        const now = typeof options.now === 'function' ? options.now : function () {
            const perf = root.performance;
            if (perf && typeof perf.now === 'function' && typeof perf.timeOrigin === 'number') {
                return perf.timeOrigin + perf.now();
            }
            return Date.now();
        };

        let resolving = null;
        let bound = null;
        // The page's first session read answered 401: nobody is signed in.
        let signedOutAtStart = false;
        // The page's first session read found the server unreachable and bound nothing.
        let awaitingServer = false;
        // The epoch this page bound with, and the highest seen since.
        let pageEpoch = null;
        let libraryContent = null;
        // 'session' or 'loopback-owner' from a confirmed answer; null when not known.
        let authMode = null;
        let trustedDevice = false;
        let latestEpoch = null;
        // The account's role in the Library; null when not known.
        let role = null;
        let retired = false;
        let retiredReason = null;
        // The session of the bound account ended, and nobody chose to sign out.
        let sessionEnded = false;
        // When the server last answered this page as signed in, and that time for the session that ended.
        let answeredAt = 0;
        let endedAfter = 0;
        let accountLogin = '';
        // Each session read is numbered; only a read newer than the last one
        // recorded may change the record.
        let readSeq = 0;
        let recordedSeq = 0;

        function emit(event) {
            listeners.forEach(function (fn) {
                try { fn(event); } catch (_e) { /* subscriber isolation */ }
            });
        }

        /**
         * One bounded session read, recorded: { kind: 'session'|'none'|'unreachable'|'superseded', scope }.
         * Past the deadline it is unreachable; its late answer is dropped.
         * An answer that a read begun later (in this tab or another) outranks
         * is never acted on: the page reads again, and after
         * MAX_SESSION_READS such answers it is 'superseded' (no scope).
         */
        function readSession(attempt) {
            const tries = (Number(attempt) || 0) + 1;
            const seq = ++readSeq;
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            let expired = false;
            let timer = null;
            const deadline = new Promise(function (resolveDeadline) {
                timer = setTimeout(function () {
                    expired = true;
                    if (controller) controller.abort();
                    resolveDeadline({ kind: 'unreachable', scope: null });
                }, sessionTimeoutMs);
            });
            const startedAt = now();
            const read = fetchAnswer(controller).then(function (answer) {
                if (expired) return null;
                clearTimeout(timer);
                // A newer read (in this tab or another) outranks this answer:
                // read again rather than act on a superseded session.
                const superseded = function () {
                    return tries < MAX_SESSION_READS ? readSession(tries) : { kind: 'superseded', scope: null };
                };
                if (seq < recordedSeq) return superseded();
                recordedSeq = seq;
                return record(answer, startedAt).then(function (outcome) {
                    // Answered before a sign-out of that scope: the session is over.
                    if (outcome === 'logged_out') return { kind: 'none', scope: null };
                    if (outcome === 'stale') return superseded();
                    return answer;
                });
            });
            return Promise.race([read, deadline]).then(function (answer) {
                return answer || { kind: 'unreachable', scope: null };
            });
        }

        function fetchAnswer(controller) {
            return Promise.resolve()
                .then(function () {
                    return fetchImpl(SESSION_PATH, {
                        method: 'GET',
                        credentials: 'same-origin',
                        cache: 'no-store',
                        headers: { Accept: 'application/json' },
                        signal: controller ? controller.signal : undefined,
                    });
                })
                .then(function (response) {
                    if (UNREACHABLE_STATUSES.indexOf(response.status) !== -1) return { kind: 'unreachable', scope: null };
                    // 401: nobody is signed in here (the page offers sign-in, `needsSignIn()`).
                    if (response.status === 401) return { kind: 'none', scope: null, signedOut: true };
                    if (!response.ok) return { kind: 'none', scope: null };
                    return response.json().then(function (body) {
                        const scope = scopeFromSession(body);
                        const epoch = epochOf(body && body.library && body.library.epoch);
                        const content = contentOf(body && body.library && body.library.content);
                        const mode = body && (body.auth_mode === 'session' || body.auth_mode === 'loopback-owner')
                            ? body.auth_mode : null;
                        return scope && epoch
                            ? { kind: 'session', scope: scope, epoch: epoch, content: content, authMode: mode,
                                role: roleOf(body.library.role),
                                login: typeof body.user.login === 'string' ? body.user.login : '' }
                            : { kind: 'none', scope: null };
                    }, function () {
                        return { kind: 'none', scope: null };
                    });
                }, function () {
                    return { kind: 'unreachable', scope: null };
                });
        }

        /** Resolves 'written', 'stale' or 'logged_out' (see `pointer.write`). */
        function record(answer, startedAt) {
            // The record follows the server's answer; a failed write only costs
            // an offline reload, never a wrong scope. The copy changes only
            // with the record, so an offline start reads the same account from both.
            const written = function () { return 'written'; };
            const copied = function (key) {
                return function (outcome) {
                    if (outcome === 'written') writeMirror(storage, key, startedAt, answer.role);
                    return outcome;
                };
            };
            if (answer.kind === 'session') {
                return pointer.write(answer.scope, startedAt, answer.epoch, answer.role).then(copied(answer.scope.key), written);
            }
            if (answer.kind === 'none') return pointer.forget(startedAt).then(copied(null), written);
            return Promise.resolve('written');
        }

        /** The page's scope, or null. Resolved once per page. */
        function resolve() {
            if (resolving) return resolving;
            let startKind = null;
            resolving = readSession().then(function (answer) {
                startKind = answer.kind;
                signedOutAtStart = answer.kind === 'none' && answer.signedOut === true;
                if (answer.kind === 'session') {
                    // Loopback-owner mode has no sign-in and no sign-out: its one owner's browser is trusted.
                    const owner = answer.authMode === 'loopback-owner';
                    const known = owner
                        ? pointer.setDevice(answer.scope.key, true).then(function () { return true; })
                        : pointer.trustOrShared(answer.scope.key);
                    return known.catch(function () { return owner; }).then(function (trusted) {
                        writeMirrorTrust(storage, answer.scope.key, trusted);
                        return Object.assign({ trusted: trusted }, answer);
                    });
                }
                if (answer.kind === 'unreachable') {
                    // Only a trusted device opens an account's data without the server confirming the session.
                    return pointer.read().then(function (found) {
                        if (!found) return null;
                        return pointer.trusted(found.scope.key).then(function (trusted) {
                            if (trusted) writeMirrorTrust(storage, found.scope.key, true);
                            return trusted ? Object.assign({ trusted: true }, found) : null;
                        });
                    }).catch(function () { return null; });
                }
                if (signedOutAtStart) cleanSharedScopes();
                return null;
            }).then(function (found) {
                bound = found ? found.scope : null;
                awaitingServer = !bound && (startKind === 'unreachable' || startKind === 'superseded');
                trustedDevice = !!bound && found.trusted === true;
                pageEpoch = bound ? found.epoch : null;
                // Only a confirmed answer names the content; a recorded scope does not.
                libraryContent = bound && found.content ? found.content : null;
                authMode = bound && found.authMode ? found.authMode : null;
                role = bound && found.role ? found.role : null;
                accountLogin = bound && found.login ? found.login : '';
                if (pageEpoch && (!latestEpoch || compareEpochs(pageEpoch, latestEpoch) > 0)) latestEpoch = pageEpoch;
                announce();
                return bound;
            });
            return resolving;
        }

        /**
         * Nobody is signed in: the session of every account that signed in here on a shared device ended,
         * so their caches and autosaved layouts go. The operation queue, recovery drafts and named
         * workspaces stay until that account signs in again. The shared record stays: a tab still open
         * on that account can write its layout again, and only the next signed-out start removes it.
         */
        function cleanSharedScopes() {
            pointer.sharedScopes().then(function (keys) {
                return Promise.all(keys.map(function (key) {
                    const env = Object.assign({ indexedDB: idbFactory }, options.removal, { keepDurable: true });
                    return removeScopeStores(key, env);
                }));
            }).catch(function () { /* the next start tries again */ });
        }

        /**
         * Records an epoch a same-scope session read named for this page's
         * Library. Only a higher one counts; it is announced to subscribers.
         */
        function raiseEpoch(value) {
            const epoch = epochOf(value);
            if (!epoch || retired) return;
            if (latestEpoch && compareEpochs(epoch, latestEpoch) <= 0) return;
            latestEpoch = epoch;
            if (bound) emit({ type: 'epoch', epoch: epoch });
        }

        /**
         * An epoch some answer's header named. A header does not say whose
         * Library it is (another account may have signed in under this
         * page), so a higher one only prompts a session read (`verify()`):
         * the same scope's answer raises the epoch, another account's
         * retires the page instead.
         */
        let hinting = null;
        function noteEpoch(value) {
            const epoch = epochOf(value);
            if (epoch) answeredAt = now();
            if (!epoch || retired || !bound || hinting) return;
            if (latestEpoch && compareEpochs(epoch, latestEpoch) <= 0) return;
            hinting = verify().catch(function () { return null; }).then(function () { hinting = null; });
        }

        function changeRole(next) {
            if (!next || next === role) return;
            const previous = role;
            role = next;
            emit({ type: 'role', role: role, previous: previous });
        }

        /** The server refused a request of this page (403): the role can have changed. */
        function noteRefusal() {
            if (retired || !bound || hinting || role === 'reader') return;
            hinting = verify().catch(function () { return null; }).then(function () { hinting = null; });
        }

        /** Re-reads the session against the page's scope. */
        function verify() {
            return resolve().then(function (scope) {
                if (retired) return retiredReason;
                if (!scope && !awaitingServer) return 'unbound';
                if (!scope) return readSession().then(function (answer) {
                    if (retired || !awaitingServer) return retired ? retiredReason : 'unbound';
                    if (answer.kind === 'unreachable' || answer.kind === 'superseded') return 'unbound';
                    awaitingServer = false;
                    emit({ type: 'reachable' });
                    return 'reachable';
                });
                return readSession().then(function (answer) {
                    if (retired) return retiredReason;
                    // No answer that outranks every other read: try again later.
                    if (answer.kind === 'unreachable' || answer.kind === 'superseded') return 'unreachable';
                    if (answer.kind === 'none') {
                        // Expired, or signed out on purpose? Only an explicit
                        // sign-out of this scope retires the page.
                        return pointer.loggedOut(scope).catch(function () { return false; }).then(function (out) {
                            if (retired) return retiredReason;
                            if (!out) {
                                if (answer.signedOut) noteSessionEnded(true);
                                return 'signed_out';
                            }
                            retire('logged_out');
                            return retiredReason;
                        });
                    }
                    if (sameScope(answer.scope, scope)) {
                        raiseEpoch(answer.epoch);
                        // A page bound offline learns the content from its
                        // first confirmed answer, without a reload.
                        if (answer.content) libraryContent = answer.content;
                        if (answer.login) accountLogin = answer.login;
                        if (answer.authMode && answer.authMode !== authMode) {
                            authMode = answer.authMode;
                            emit({ type: 'auth-mode', authMode: authMode });
                        }
                        changeRole(answer.role);
                        noteSessionEnded(false);
                        return 'same';
                    }
                    retire('changed');
                    return retiredReason;
                });
            });
        }

        function noteSessionEnded(ended) {
            if (sessionEnded === ended) return;
            sessionEnded = ended;
            if (ended) endedAfter = answeredAt;
            emit(ended ? { type: 'signed-out' } : { type: 'signed-in', lastAnswerAt: endedAfter });
        }

        /**
         * Some answer was a 401. It can also be a refused password or passkey,
         * so it only prompts a session read, which decides.
         */
        let checkingSession = null;
        function noteUnauthorized() {
            if (!bound || retired || sessionEnded || checkingSession) return;
            checkingSession = verify().catch(function () { return null; }).then(function () { checkingSession = null; });
        }

        function retire(reason) {
            if (retired) return;
            retired = true;
            retiredReason = reason;
            announce();
            emit({ type: 'retired', reason: reason });
        }

        /**
         * Explicit sign-out: ends the server session, records the sign-out of
         * this scope, and retires this page and every other page of the scope
         * (broadcast now; the record for a page that misses it). Without
         * `{ removeData: true }` nothing is deleted: the scope's rows wait
         * until the account signs in again. With it, every store of the scope
         * is removed once the scope is retired; resolves `{ removal }`
         * (`removeScopeStores`). The caller MUST first have the user send,
         * export or discard what was not sent.
         */
        function signOut(signOutOptions) {
            const removeData = !!(signOutOptions && signOutOptions.removeData);
            // A removal deletes the page's scope, so it runs only while the server still names that scope:
            // a page another account replaced would end that account's session and delete this one's data.
            const checked = removeData
                ? verify().then(function (state) {
                    if (state === 'unreachable') throw new Error('sign_out_failed');
                    if (state !== 'same') throw new Error('scope_changed');
                })
                : Promise.resolve();
            return checked.then(resolve).then(function (scope) {
                const send = Promise.resolve().then(function () {
                    return fetchImpl(LOGOUT_PATH, {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: { Accept: 'application/json' },
                    });
                });
                return send.then(function (response) {
                    if (!response || !response.ok) throw new Error('sign_out_failed');
                    if (!scope) return;
                    // Stamped after the server ended the session: any read that
                    // began before this moment cannot restore the scope.
                    const at = now();
                    return pointer.markLoggedOut(scope, at).catch(function () {}).then(function () {
                        writeMirror(storage, null, at);
                        if (channel) {
                            try { channel.postMessage({ type: 'logged_out', key: scope.key }); } catch (_e) { /* best effort */ }
                        }
                        retire('logged_out');
                        if (!removeData) return;
                        return removeScopeStores(scope.key, Object.assign({ indexedDB: idbFactory }, options.removal)).then(function (removal) {
                            if (!removal.removed) return { removal: removal };
                            return pointer.dropDevice(scope.key).catch(function () {}).then(function () {
                                return { removal: removal };
                            });
                        });
                    });
                });
            });
        }

        /**
         * Password sign-in (`POST /api/login`). Resolves `{ ok: true, body }`
         * with the server's answer once signed in, `{ ok: false, step:
         * 'passkey', options }` when the password is right and the server asks
         * for a passkey (sign-in.js finishes it), or `{ ok: false, error,
         * status, retryAfter }` (`error` is the server's code, or
         * 'unreachable'). It binds nothing:
         * the page reloads, so every store opens for the new scope from the
         * start (a page's scope is fixed once resolved).
         */
        function signIn(login, password) {
            return Promise.resolve().then(function () {
                return fetchImpl(LOGIN_PATH, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ login: String(login || ''), password: String(password || '') }),
                });
            }).then(function (response) {
                if (response && response.ok) {
                    // A right password asks for the passkey next; the session comes after it.
                    return Promise.resolve(response.json()).then(function (body) {
                        if (body && body.signed_in === false && body.passkey) {
                            return { ok: false, step: 'passkey', options: body.passkey };
                        }
                        return { ok: true, body: body };
                    }, function () { return { ok: false, error: 'refused', status: response.status, retryAfter: null }; });
                }
                if (!response || UNREACHABLE_STATUSES.indexOf(response.status) !== -1) {
                    return { ok: false, error: 'unreachable', retryAfter: null };
                }
                const header = response.headers && typeof response.headers.get === 'function'
                    ? response.headers.get('Retry-After') : null;
                const seconds = /^[0-9]{1,6}$/.test(String(header || '')) ? Number(header) : null;
                return Promise.resolve(response.json()).then(function (body) {
                    const code = body && typeof body.error === 'string' ? body.error : 'refused';
                    return { ok: false, error: code, status: response.status, retryAfter: seconds };
                }, function () {
                    return { ok: false, error: 'refused', status: response.status, retryAfter: seconds };
                });
            }, function () {
                return { ok: false, error: 'unreachable', retryAfter: null };
            });
        }

        function onChannelMessage(data) {
            if (!data || retired) return;
            if (data.type === 'signed_in') {
                if (sessionEnded) void verify();
                else if (signedOutAtStart && !bound) emit({ type: 'signed-in' });
            } else if (data.type === 'logged_out' && bound && data.key === bound.key) retire('logged_out');
        }
        if (channel) {
            channel.onmessage = function (event) { onChannelMessage(event && event.data); };
        }

        /** Tells the controlling service worker which scope this page is bound to. */
        function announce() {
            if (!serviceWorker) return;
            const controller = serviceWorker.controller;
            if (!controller || typeof controller.postMessage !== 'function') return;
            try {
                controller.postMessage({
                    type: BIND_MESSAGE,
                    key: bound && !retired ? bound.key : null,
                    epoch: bound && !retired ? pageEpoch : null,
                    retired: retired,
                });
            } catch (_e) { /* the worker then serves this page no cache */ }
        }
        if (serviceWorker && typeof serviceWorker.addEventListener === 'function') {
            serviceWorker.addEventListener('controllerchange', function () {
                if (resolving) resolving.then(announce, announce);
            });
        }

        /** `<base>:<scope key>` (the PDF cache: `:<page epoch>` too) for a live scope, else null (never an unscoped name). */
        function dbName(kind) {
            const base = STORE_BASES[kind];
            if (!base) return Promise.resolve(null);
            return resolve().then(function (scope) {
                if (!scope || retired) return null;
                if (kind !== 'pdf') return storeName(base, scope);
                // A page that knows no epoch has no PDF cache.
                return pageEpoch ? storeName(base, scope) + ':' + pageEpoch : null;
            });
        }

        /**
         * After a sign-in: records the device
         * choice, then one session read, recorded, so a reload names its
         * stores for the account that signed in (`prksLastConfirmedScopeKey()`).
         * `choice.signedIn` is the sign-in answer's body. The choice is
         * recorded for the account its `session` names, whatever the session
         * read finds. Without a named account, a shared choice is held for the
         * next confirmed start and a trusted one records nothing, so the
         * account counts as shared. The other pages of this browser that wait
         * for a sign-in learn of it. When the answer names another account
         * than this page, the page retires, also when the session read did not
         * answer. Resolves whether the answer names the page's account. Never
         * rejects.
         */
        function confirmSession(choice) {
            const trusted = !!choice && choice.trusted === true;
            const answer = choice && choice.signedIn;
            const signedIn = answer && typeof answer === 'object' ? scopeFromSession(answer.session) : null;
            const recorded = signedIn ? pointer.setDevice(signedIn.key, trusted)
                : trusted ? Promise.resolve() : pointer.holdShared();
            // A shared choice, or one that was not recorded, makes the copy shared whichever account it names.
            const copyChoice = function (saved) {
                const named = signedIn ? signedIn.key : (readMirror(storage) || {}).key;
                if (named) writeMirrorTrust(storage, named, !!signedIn && trusted && saved);
            };
            return recorded.then(function () { return true; }, function () { return false; }).then(function (saved) {
                return readSession().then(function () { copyChoice(saved); }, function () { copyChoice(saved); });
            }).then(function () {}, function () {}).then(function () {
                if (!channel) return;
                try { channel.postMessage({ type: 'signed_in' }); } catch (_e) { /* the others look on their next focus */ }
            }).then(resolve).then(function (own) {
                if (!own || !signedIn) return false;
                if (sameScope(signedIn, own)) return true;
                retire('changed');
                return false;
            }, function () { return false; });
        }

        return {
            resolve: resolve,
            verify: verify,
            confirmSession: confirmSession,
            signIn: signIn,
            signOut: signOut,
            /** True once `resolve()` found nobody signed in (its session read answered 401). */
            needsSignIn: function () { return signedOutAtStart && !bound && !retired; },
            /** The session of this page's account ended: PRKS asks for a sign-in and keeps the page. */
            signedOut: function () { return sessionEnded && !retired; },
            /** The login of this page's account; empty when no session read named it. */
            login: function () { return retired ? '' : accountLogin; },
            dbName: dbName,
            current: function () { return retired ? null : bound; },
            pageEpoch: function () { return retired ? null : pageEpoch; },
            libraryContent: function () { return retired ? null : libraryContent; },
            /**
             * Resolves true when this browser keeps the bound account's data after sign-out and opens it
             * without a connection (a trusted device), false on a shared device, null without a bound scope.
             * It reads the record again: a sign-in in another tab can change it after this page started.
             */
            trustedDevice: function () {
                if (!bound || retired) return Promise.resolve(null);
                const key = bound.key;
                return pointer.trusted(key).catch(function () { return trustedDevice; }).then(function (trusted) {
                    return bound && !retired && bound.key === key ? trusted : null;
                });
            },
            /** 'session' (password sign-in, so sign-out applies), 'loopback-owner', or null when not known. */
            authMode: function () { return retired ? null : authMode; },
            /** 'owner', 'editor', 'reader', or null when not known. */
            role: function () { return role; },
            /** True for a Reader: the page offers no change of the Library. */
            readOnly: function () { return role === 'reader'; },
            latestEpoch: function () { return retired ? null : latestEpoch; },
            noteEpoch: noteEpoch,
            noteRefusal: noteRefusal,
            noteUnauthorized: noteUnauthorized,
            isRetired: function () { return retired; },
            /** True while the page bound nothing because the server did not answer its first session read. */
            awaitingServer: function () { return awaitingServer && !retired; },
            retiredReason: function () { return retiredReason; },
            subscribe: function (fn) {
                listeners.add(fn);
                return function () { listeners.delete(fn); };
            },
        };
    }

    /**
     * Re-verifies `scope` on the page's lifecycle: visible again, focus,
     * online, page show, and every `pollMs` while visible (every
     * `reconnectMs` while the scope awaits the server). Calls closer than
     * `minIntervalMs` collapse into one. Returns a detach function.
     */
    function watchLifecycle(scope, win, doc, timing) {
        const t = timing || {};
        const minInterval = t.minIntervalMs >= 0 ? t.minIntervalMs : LIFECYCLE_MIN_INTERVAL_MS;
        const pollMs = t.pollMs > 0 ? t.pollMs : LIFECYCLE_POLL_MS;
        const reconnectMs = t.reconnectMs > 0 ? t.reconnectMs : RECONNECT_POLL_MS;
        const now = t.now || Date.now;
        let last = -Infinity;
        function visible() {
            return !doc || doc.visibilityState === undefined || doc.visibilityState === 'visible';
        }
        function check() {
            if (scope.isRetired() || !visible()) return;
            const at = now();
            if (at - last < minInterval) return;
            last = at;
            scope.verify().catch(function () { /* the next event tries again */ });
        }
        const winEvents = ['focus', 'online', 'pageshow'];
        winEvents.forEach(function (name) { if (win && win.addEventListener) win.addEventListener(name, check); });
        if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', check);
        const poll = setInterval(check, pollMs);
        const reconnect = setInterval(function () { if (scope.awaitingServer && scope.awaitingServer()) check(); },
            reconnectMs);
        return function detach() {
            clearInterval(poll);
            clearInterval(reconnect);
            winEvents.forEach(function (name) { if (win && win.removeEventListener) win.removeEventListener(name, check); });
            if (doc && doc.removeEventListener) doc.removeEventListener('visibilitychange', check);
        };
    }

    function libraryReadOnly() {
        const scope = root.prksBrowserScope;
        return !!scope && typeof scope.readOnly === 'function' && scope.readOnly();
    }

    const api = {
        prksLibraryReadOnly: libraryReadOnly,
        createPrksBrowserScope: createPrksBrowserScope,
        prksWatchBrowserScopeLifecycle: watchLifecycle,
        prksLastConfirmedScopeKey: lastConfirmedScopeKey,
        prksLastConfirmedScope: lastConfirmedScope,
        prksScopeRemovalGeneration: removalGeneration,
        PRKS_SCOPE_REMOVED_PREFIX: REMOVED_PREFIX,
        PRKS_SCOPE_MIRROR_KEY: MIRROR_KEY,
        PRKS_SCOPE_BIND_MESSAGE: BIND_MESSAGE,
        PRKS_SCOPE_CLIENTS_STORE: CLIENTS_STORE,
        PRKS_SCOPE_LOGOUT_KEY: LOGOUT_KEY,
        PRKS_SCOPE_POINTER_DB_VERSION: POINTER_DB_VERSION,
        prksScopeFromSession: scopeFromSession,
        prksEpochOf: epochOf,
        prksCompareEpochs: compareEpochs,
        prksScopedStoreName: storeName,
        prksRemoveScopeStores: removeScopeStores,
        PRKS_SCOPE_STORE_BASES: STORE_BASES,
        PRKS_SCOPE_POINTER_DB_NAME: POINTER_DB_NAME,
        PRKS_SCOPE_POINTER_STORE: POINTER_STORE,
        PRKS_SCOPE_POINTER_KEY: POINTER_KEY,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    // One scope per page. Workers and Node tests build their own.
    if (root.document) {
        let channel = null;
        try {
            channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
        } catch (_e) {
            channel = null;
        }
        let serviceWorker = null;
        try {
            serviceWorker = (root.navigator && root.navigator.serviceWorker) || null;
        } catch (_e) {
            // A browser that denies site storage can throw SecurityError here; the page then runs without one.
        }
        root.prksBrowserScope = createPrksBrowserScope({ channel: channel, serviceWorker: serviceWorker });
        root.prksBrowserScope.subscribe(function (event) {
            if (event && event.type === 'reachable' && root.location) root.location.reload();
        });
        // Editing controls are hidden by this mark (style.css). The copy of the
        // last confirmed session gives it before the first paint.
        const markRole = function (readOnly) {
            root.document.documentElement.toggleAttribute('data-prks-read-only', readOnly);
        };
        const last = lastConfirmedScope();
        markRole(!!last && last.role === 'reader');
        root.prksBrowserScope.subscribe(function (event) {
            if (event && event.type === 'role') markRole(event.role === 'reader');
        });
        root.prksBrowserScope.resolve().then(function () { markRole(root.prksBrowserScope.readOnly()); });
        watchLifecycle(root.prksBrowserScope, root, root.document);
        // Bind at once, so the service worker knows this page before it asks
        // for a PDF (an unbound page is served no cache).
        root.prksBrowserScope.resolve().catch(function () { /* fails closed */ });
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
