/**
 * PRKS offline runtime -- connectivity state and read-through/write-through
 * policy for the offline/PWA subsystem.
 *
 * Scope (see AGENTS.md "Offline / PWA" invariants):
 *   - Owns online/offline/reconnecting state. navigator.onLine is only ever
 *     an early hint here, never authoritative -- reachability is decided by
 *     real PRKS request success/failure.
 *   - Integrates with the read path by wrapping individual API calls, never
 *     by changing request-coordinator.js (which stays memory-only) and
 *     never by turning existing api.js fetchers into caching functions.
 *   - Delegates all persistence to offline-store.js. This module holds no
 *     canonical domain data itself.
 *   - Cached values are never handed back with server provenance. Callers
 *     always receive { value, source: 'server' | 'cache' | 'unavailable', cachedAt }.
 *   - Owns offline coherence domains: some cached read models span many
 *     canonical records, so one canonical change can stale a whole group of
 *     cached entities/lists at once. markDomainChanged() blocks that group
 *     synchronously and sweeps the disposable cache afterwards.
 */
(function (root) {
    'use strict';

    /** @typedef {Error & {isPrksDomainError?: boolean, isPrksShapeError?: boolean, status?: number}} PrksDomainError */
    /** @typedef {{ readonly readClock?: number | null }} CopyEnvelope */

    /* The shared ACK ordering rule (frontend-app/src/sync/reconcile.ts), built
     * as frontend/js/sync-reconcile.js and loaded before this file. */
    const reconcileCore = loadReconcileCore();

    /* The id field each edit-base snapshot carries, by cached kind. */
    const EDIT_BASE_IDS = Object.freeze({
        'argument-edit-base': 'argument_id',
        'person-group-edit-base': 'group_id',
        'playlist-edit-base': 'playlist_id',
        'position-edit-base': 'position_id',
    });

    /** @returns {PrksSyncReconcileCore} */
    function loadReconcileCore() {
        const core =
            root.prksSyncReconcile ||
            (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./sync-reconcile.js')
                : null);
        if (!core) throw new Error('offline-runtime.js requires sync-reconcile.js');
        return core;
    }

    const STATE_ONLINE = 'online';
    const STATE_OFFLINE = 'offline';
    const STATE_RECONNECTING = 'reconnecting';

    const PROBE_PATH = '/api/settings';
    const DOMAIN_FOLDERS = 'folders';
    const FOLDERS_LIST_KEY = 'folders:index';
    /* Three INDEPENDENT browse projections, deliberately not one catalog:
     * a single one carrying `last_opened_at` would make merely OPENING a Work
     * invalidate Progress/Types/Recently-added too. */
    const DOMAIN_WORKS_BROWSE = 'works-browse';
    const WORKS_BROWSE_LIST_KEY = 'works-browse:index';
    const DOMAIN_RECENT = 'recent';
    const RECENT_LIST_KEY = 'recent:index';
    const DOMAIN_RECENTLY_ADDED = 'recently-added';
    const RECENTLY_ADDED_LIST_KEY = 'recently-added:index';
    const DOMAIN_CONCEPTS = 'concepts';
    const CONCEPTS_LIST_KEY = 'concepts:index';
    const DOMAIN_POSITIONS = 'positions';
    const DOMAIN_PROJECT_REFERENCES = 'project-references';
    const DOMAIN_PROJECTS = 'projects';
    const DOMAIN_HIGHLIGHTS = 'highlights';
    const DOMAIN_RESEARCH_GRAPH_PROJECTS = 'research-graph-projects';
    const POSITIONS_LIST_KEY = 'positions:index';
    const DOMAIN_NOTES = 'notes';
    const NOTES_LIST_KEY = 'notes:index';
    const DOMAIN_NOTE_TEMPLATES = 'note-templates';
    const NOTE_TEMPLATES_LIST_KEY = 'note-templates:index';
    const DOMAIN_ARGUMENTS = 'arguments';
    const ARGUMENTS_LIST_KEY = 'arguments:index';
    const DOMAIN_PEOPLE = 'people';
    const PEOPLE_LIST_KEY = 'people:index';
    const DOMAIN_TAGS = 'tags';
    const TAGS_LIST_KEY = 'tags:index';
    const DOMAIN_PERSON_GROUPS = 'person-groups';
    const PERSON_GROUPS_LIST_KEY = 'person-groups:index';
    const DOMAIN_RESEARCH_GRAPH_CORE = 'research-graph-core';
    const DOMAIN_RESEARCH_GRAPH_PEOPLE = 'research-graph-people';
    const DOMAIN_PLAYLISTS = 'playlists';
    const DOMAIN_NOTE_MENTIONS = 'note-mentions';
    const PLAYLISTS_LIST_KEY = 'playlists:index';
    const PROBE_BACKOFF_MS = [3000, 6000, 12000, 30000, 60000];
    const PROBE_TIMEOUT_MS = 15000; // Dedicated health check only, not ordinary API requests.
    const WATERMARK_TIMEOUT_MS = 1000;

    /**
     * The signed-in scope's PDF cache (`prks-pdf-v3:<scope key>:<epoch>`), or null
     * without a scope: then no page code reads or writes a PDF cache.
     * @param {PrksAckRelayScope | null} scope
     * @returns {Promise<string | null>}
     */
    function pdfCacheName(scope) {
        const source = scope || root.prksBrowserScope;
        if (!source || typeof source.dbName !== 'function') return Promise.resolve(null);
        return source.dbName('pdf').catch(function () {
            return null;
        });
    }

    /** Merges committed in one page, told to the other pages of the same
     * signed-in scope. A message names its scope's database; another
     * scope's is ignored.
     * @returns {PrksMergeChannel | null} */
    function createMergeChannel() {
        if (typeof root.BroadcastChannel !== 'function') return null;
        let channel;
        try { channel = new root.BroadcastChannel('prks-merged'); } catch (_) { return null; }
        const database = () => Promise.resolve().then(function () {
            const scope = root.prksBrowserScope;
            return scope && typeof scope.dbName === 'function' ? scope.dbName('offline') : null;
        }).catch(() => null);
        return {
            post(pair) {
                void database().then(db => { if (db) channel.postMessage({ db, pair }); }).catch(() => {});
            },
            subscribe(fn) {
                channel.addEventListener('message', function (message) {
                    const data = message && message.data;
                    if (!data || !data.db) return;
                    void database().then(db => { if (db === data.db) fn(data.pair); });
                });
            },
        };
    }

    function defaultNow() {
        return Date.now();
    }

    /**
     * @param {{ prksIsAbortError?: (err: unknown) => boolean }} root2
     * @param {unknown} err
     */
    function isAbort(root2, err) {
        if (typeof root2.prksIsAbortError === 'function') return root2.prksIsAbortError(err);
        return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
    }

    /**
     * @param {unknown} err
     * @returns {err is PrksDomainError}
     */
    function isDomainError(err) {
        return err instanceof Error && 'isPrksDomainError' in err && !!err.isPrksDomainError;
    }

    /**
     * @param {unknown} value
     * @returns {value is PrksRow}
     */
    function isRow(value) {
        return !!value && typeof value === 'object';
    }

    /**
     * @param {PrksRow | null | undefined} record
     * @param {string} id
     * @returns {record is PrksRow & { id: string }}
     */
    function isRecordOf(record, id) {
        return !!record && record.id === id;
    }

    /**
     * @param {unknown} value
     * @returns {value is string}
     */
    function isId(value) {
        return typeof value === 'string' && value !== '';
    }

    /** The `[kind, id]` of each id an ACK names.
     * @param {string} kind
     * @param {readonly unknown[]} ids
     * @returns {Array<[string, string]>}
     */
    function entityPairs(kind, ids) {
        return ids.filter(isId).map(id => [kind, id]);
    }

    /** A cached catalogue: an array of row objects, as the cache schema stores it.
     * @param {unknown} value
     * @returns {value is PrksRow[]}
     */
    function isRows(value) {
        return Array.isArray(value);
    }

    /**
     * @param {unknown} value
     * @returns {value is unknown[]}
     */
    function isList(value) {
        return Array.isArray(value);
    }

    /** @type {PrksServerRead} */
    const UNKNOWN_READ = Object.freeze({ start: null, cacheStart: null });

    /**
     * @param {unknown} value
     * @returns {value is PrksServerRead}
     */
    function isReadMark(value) {
        return value !== null && typeof value === 'object' && 'start' in value && 'cacheStart' in value;
    }

    /**
     * @param {unknown} value
     * @returns {value is number}
     */
    function isSafeInteger(value) {
        return Number.isSafeInteger(value);
    }

    /** @param {AbortSignal | null} [signal] */
    function throwIfSignalAborted(signal) {
        if (!signal || !signal.aborted) return;
        const error = new Error('The operation was aborted.');
        error.name = 'AbortError';
        throw error;
    }

    /** @param {PrksOfflineRuntimeDeps} [deps] */
    function createPrksOfflineRuntime(deps) {
        const options = deps && typeof deps === 'object' ? deps : {};
        const now = options.now || defaultNow;
        const requestImpl = Object.prototype.hasOwnProperty.call(options, 'prksRequest')
            ? options.prksRequest
            : typeof root.prksRequest === 'function'
              ? root.prksRequest
              : null;
        const store =
            Object.prototype.hasOwnProperty.call(options, 'store')
                ? options.store
                : typeof root.createPrksOfflineStore === 'function'
                  ? root.createPrksOfflineStore()
                  : null;
        /** Callers check the store first, so a missing one here is a bug. */
        function requireStore() {
            if (!store) throw new Error('offline store unavailable');
            return store;
        }
        const win = Object.prototype.hasOwnProperty.call(options, 'window')
            ? options.window
            : typeof window !== 'undefined'
              ? window
              : null;
        const setTimer = options.setTimeout || (typeof setTimeout !== 'undefined' ? setTimeout : null);
        const clearTimer = options.clearTimeout || (typeof clearTimeout !== 'undefined' ? clearTimeout : null);
        const cachesApi = Object.prototype.hasOwnProperty.call(options, 'caches')
            ? options.caches
            : typeof caches !== 'undefined'
              ? caches
              : null;
        const navigatorApi = Object.prototype.hasOwnProperty.call(options, 'navigator')
            ? options.navigator
            : typeof navigator !== 'undefined'
              ? navigator
              : null;

        function pdfCacheNameFor() {
            return pdfCacheName(options.scope || null);
        }

        let state = STATE_ONLINE;
        // Monotonic transition token guards cache reads that outlive an
        // offline -> reconnect -> offline sequence (same final state).
        let connectivityGeneration = 0;
        // Only increments on CONFIRMED server reachability; unlike the
        // general transition token, a failed reconnect probe does not
        // invalidate a perfectly good offline fallback snapshot.
        let onlineGeneration = 0;
        /** @type {Array<(state: string) => void>} */
        const listeners = [];
        /** @type {number | null} */
        let probeTimer = null;
        let probeAttempt = 0;
        let probeInFlight = false;
        let bound = false;
        // Runtime-only coherence state. A canonical mutation makes an older
        // IndexedDB row ineligible immediately, even while its delete request
        // is still settling. Nothing here is canonical or persisted.
        /** @type {Map<string, number>} */
        const entityCoherence = new Map();
        /** @type {Set<string>} */
        const ineligibleEntities = new Set();
        /** The ACK fence that last blocked a key, while no other block replaced it.
         * @type {Map<string, object>} */
        const entityFenceOwners = new Map();
        // A sweep of a whole kind (`dropStaleKinds`) stales records this
        // device cannot name. Every key of the kind is at least at its
        // floor, so a read started before the sweep cannot publish after
        // it. A kind whose sweep did not commit is never served until a
        // later sweep of it commits.
        /** @type {Map<string, number>} */
        const kindFloor = new Map();
        /** @type {Set<string>} */
        const ineligibleKinds = new Set();
        // List snapshots an ACK proved stale, until their deletion commits or
        // a newer snapshot replaces them. Offline fallback never serves them.
        /** @type {Set<string>} */
        const ineligibleLists = new Set();
        const CACHE_DROP_ATTEMPTS = 4;
        // Keys a 404 answered, by `absenceKey`: the last read mark this page
        // had taken when the answer arrived, the cache clock then (null until
        // read, or unknown), and the release of the key's block. Until a drop
        // of the key commits, a server answer or a patch is written only when
        // its read began after the answer: a 200 begun earlier may have seen
        // the server before the deletion. A later 404 of the key takes over
        // the record and its release.
        /** @type {Map<string, PrksAbsence>} */
        const answeredAbsent = new Map();
        /** @typedef {{ clock: number | null, readonly page: number, release: (() => void) | null }} PrksAbsence */
        let pageMarks = 0;
        /* The cache cleanup that decides each `cleanupKey` now. A write that
         * settles the key ends it. */
        /** @typedef {{ settled: boolean }} PrksCleanup */
        /** @type {Map<string, PrksCleanup>} */
        const cleanups = new Map();
        /* 404 blocks per `absenceKey`: a cache read begun before one may hold
         * the copy its drop deleted. */
        /** @type {Map<string, number>} */
        const absenceBlocks = new Map();
        /** Counts dropUnprovenList fences per list, so a release lifts only its own.
         * @type {Map<string, number>} */
        const listFences = new Map();
        // Domain-level coherence. Some cached read models span many canonical
        // records (a Concept rename changes that Concept's detail, the Concept
        // index, and every cached relative that displays its name), so
        // per-entity invalidation is not enough. A domain is a named group of
        // entity kinds + list keys that are invalidated together.
        /** @type {Map<string, number>} */
        const domainGeneration = new Map();
        /* The cache clock each recent generation's change came before; null
         * when unknown. A read begun after every one of them may publish. */
        const DOMAIN_CUTOFFS = 32;
        /** @type {Map<string, Map<number, number | null>>} */
        const domainCutoffs = new Map();
        /** @type {Set<string>} */
        const blockedDomains = new Set();
        /* `promise` is the sweep as its own unit sees it; `committed` settles
         * once the sweep is durable, so only it may unblock the domain. */
        /** @type {Map<string, {generation: number, promise: Promise<boolean>, committed: Promise<boolean>, sweeps: string[], spec?: PrksDomainSpec}>} */
        const domainInvalidation = new Map();
        /** Domains an ACK unit swept that did not commit.
         * @type {Map<string, PrksDomainSpec>} */
        const unsweptDomains = new Map();
        /** The newest sweep of each domain. It owes what every older one did.
         * @type {Map<string, string>} */
        const latestSweeps = new Map();
        /** The drop markEntityChanged began, until it settles.
         * @type {Map<string, {generation: number, sweeps: string[]}>} */
        const entityInvalidation = new Map();
        /* Names this page's drops and domain sweeps in the shared cache; tabs share it. */
        const SWEEP_PREFIX = 'sweep:' + Math.random().toString(36).slice(2) + ':';
        let sweepCount = 0;

        /**
         * @param {string} kind
         * @param {string} id
         */
        function entityKey(kind, id) {
            return String(kind) + '\u0000' + String(id);
        }

        /**
         * @param {string} kind
         * @param {string} id
         */
        function currentEntityGeneration(kind, id) {
            return Math.max(entityCoherence.get(entityKey(kind, id)) || 0, kindFloor.get(String(kind)) || 0);
        }

        /** True while no cached value of this entity may be served.
         * @param {string} kind
         * @param {string} id
         */
        function isEntityIneligible(kind, id) {
            return ineligibleEntities.has(entityKey(kind, id)) || ineligibleKinds.has(String(kind));
        }

        /** Every key of `kind` moves past its current generation.
         * @param {string} kind
         */
        function raiseKindFloor(kind) {
            const prefix = String(kind) + '\u0000';
            let floor = kindFloor.get(String(kind)) || 0;
            entityCoherence.forEach(function (generation, key) {
                if (key.indexOf(prefix) === 0 && generation > floor) floor = generation;
            });
            kindFloor.set(String(kind), floor + 1);
        }

        /** @param {string | null} [domain] */
        function currentDomainGeneration(domain) {
            if (!domain) return 0;
            return domainGeneration.get(String(domain)) || 0;
        }

        /** True while a domain's cached rows are ineligible for offline fallback.
         * @param {string | null} [domain]
         */
        function isDomainBlocked(domain) {
            return !!domain && blockedDomains.has(String(domain));
        }

        /** A reconcile starts a new domain generation so a GET already in
         * flight cannot publish over its patch. A sweep still pending for
         * the old generation would then never unblock the domain: it only
         * settles its own generation. Carry its result to the new one.
         * @param {string} domain
         */
        function advanceDomainGeneration(domain) {
            const key = String(domain);
            const next = setDomainGeneration(key, null);
            const pending = domainInvalidation.get(key);
            if (pending && pending.committed && blockedDomains.has(key)) {
                const committed = pending.committed.then(function (ok) {
                    if (currentDomainGeneration(key) !== next) return ok;
                    if (ok) {
                        blockedDomains.delete(key);
                        domainInvalidation.delete(key);
                    }
                    return ok;
                });
                domainInvalidation.set(key, { generation: next, promise: pending.promise, committed: committed,
                    sweeps: pending.sweeps, spec: pending.spec });
            }
            return next;
        }

        /** @param {string} key @param {number | null} cutoff @returns {number} */
        function setDomainGeneration(key, cutoff) {
            const next = currentDomainGeneration(key) + 1;
            domainGeneration.set(key, next);
            const cutoffs = domainCutoffs.get(key) || new Map();
            cutoffs.set(next, isSafeInteger(cutoff) ? cutoff : null);
            cutoffs.delete(next - DOMAIN_CUTOFFS);
            domainCutoffs.set(key, cutoffs);
            return next;
        }

        /** Whether a read begun in `capturedGeneration` began after the change
         * of every later generation of `domain`.
         * @param {string} key
         * @param {number} capturedGeneration
         * @param {PrksServerRead | null | undefined} serverRead
         */
        function readAfterGenerations(key, capturedGeneration, serverRead) {
            const start = serverRead ? serverRead.cacheStart : null;
            const cutoffs = domainCutoffs.get(key);
            if (!isSafeInteger(start) || !cutoffs) return false;
            for (let generation = capturedGeneration + 1; generation <= currentDomainGeneration(key); generation += 1) {
                const cutoff = cutoffs.get(generation);
                if (!isSafeInteger(cutoff) || Number(start) <= Number(cutoff)) return false;
            }
            return true;
        }

        /** A read may publish its result only from the domain generation it
         * began in, or when it began after the change of each later one.
         * @param {string} domain
         * @param {number} capturedGeneration
         * @param {PrksServerRead | null} [serverRead]
         */
        function domainCacheEligible(domain, capturedGeneration, serverRead) {
            if (!domain) return true;
            const key = String(domain);
            if (capturedGeneration !== currentDomainGeneration(key) &&
                !readAfterGenerations(key, capturedGeneration, serverRead)) return false;
            return !blockedDomains.has(key);
        }

        /** Whether a stored read may stay. A pending sweep of a later
         * generation keeps a read begun after its cutoff, so its block does
         * not make the write stale.
         * @param {string} domain
         * @param {number} capturedGeneration
         * @param {PrksServerRead | null | undefined} serverRead
         */
        function storedReadStays(domain, capturedGeneration, serverRead) {
            if (domainCacheEligible(domain, capturedGeneration, serverRead)) return true;
            const key = String(domain);
            return capturedGeneration !== currentDomainGeneration(key) &&
                readAfterGenerations(key, capturedGeneration, serverRead);
        }

        /** Settles once the sweep a newer read waits on is durable.
         * @param {string} domain
         * @param {number} capturedGeneration
         * @param {PrksServerRead | null | undefined} serverRead
         * @returns {Promise<unknown>}
         */
        function newerSweepSettled(domain, capturedGeneration, serverRead) {
            const key = String(domain || '');
            if (!domain || capturedGeneration === currentDomainGeneration(key) ||
                !readAfterGenerations(key, capturedGeneration, serverRead)) return Promise.resolve();
            const pending = domainInvalidation.get(key);
            return pending && pending.committed ? pending.committed : Promise.resolve();
        }

        /** @param {string} next */
        function setState(next) {
            if (state === next) return;
            state = next;
            connectivityGeneration += 1;
            if (next === STATE_ONLINE) {
                onlineGeneration += 1;
                resolveOpenAttempts();
            }
            listeners.slice().forEach(function (fn) {
                try {
                    fn(state);
                } catch (_e) {
                    /* a bad subscriber must not break connectivity tracking */
                }
            });
        }

        /** @param {(state: string) => void} fn */
        function subscribe(fn) {
            if (typeof fn !== 'function') return function () {};
            listeners.push(fn);
            return function () {
                const i = listeners.indexOf(fn);
                if (i >= 0) listeners.splice(i, 1);
            };
        }

        function clearProbeTimer() {
            if (probeTimer && clearTimer) clearTimer(probeTimer);
            probeTimer = null;
        }

        function scheduleProbe() {
            if (!setTimer) return;
            clearProbeTimer();
            const delay = PROBE_BACKOFF_MS[Math.min(probeAttempt, PROBE_BACKOFF_MS.length - 1)];
            probeTimer = setTimer(runProbe, delay);
        }

        function recoverAfterStaleProbe() {
            // A newer real request might have FAILED after restoring online.
            // Its timer may have fired while this old probe was still busy,
            // consuming the only scheduled recovery. Never downgrade state
            // from the old result, but keep the newer failure recoverable.
            if (state !== STATE_ONLINE && !probeTimer) scheduleProbe();
        }

        function runProbe() {
            // A browser hint can start a probe while a backoff probe is still
            // scheduled; that one would move a confirmed online state back to
            // reconnecting.
            clearProbeTimer();
            if (probeInFlight || !requestImpl) return;
            // A newer confirmed response must supersede this older probe,
            // whether it settles normally or reaches its deadline.
            const startedOnlineGeneration = onlineGeneration;
            const controller = typeof AbortController === 'function'
                ? new AbortController()
                : null;
            let settled = false;
            /** @type {number | null} */
            let deadlineTimer = null;
            probeInFlight = true;
            setState(STATE_RECONNECTING);

            function releaseProbe() {
                if (settled) return false;
                settled = true;
                if (deadlineTimer !== null && clearTimer) clearTimer(deadlineTimer);
                deadlineTimer = null;
                probeInFlight = false;
                return true;
            }

            /**
             * @param {unknown} res
             * @param {boolean} failed
             */
            function completeProbe(res, failed) {
                if (!releaseProbe()) return;
                if (onlineGeneration !== startedOnlineGeneration) {
                    recoverAfterStaleProbe();
                    return;
                }
                // Any actual HTTP response (even an error status) proves
                // reachability; only rejection/falsy completion is offline.
                if (!failed && res) {
                    probeAttempt = 0;
                    setState(STATE_ONLINE);
                } else {
                    probeAttempt += 1;
                    setState(STATE_OFFLINE);
                    scheduleProbe();
                }
            }

            let p;
            try {
                // The dedicated probe owns its connectivity signal. The
                // coordinator must not report an old failure ahead of this
                // completion fence or join a foreground GET.
                p = requestImpl(PROBE_PATH, controller ? { signal: controller.signal } : {}, {
                    priority: 'background',
                    dedupe: false,
                    retry: false,
                    reportReachability: false,
                });
            } catch (err) {
                p = Promise.reject(err);
            }
            // Bounded probe lifetime: a request that ignores AbortSignal can
            // still settle later; releaseProbe() prevents any late result
            // from changing state or double-scheduling backoff.
            if (setTimer) {
                deadlineTimer = setTimer(function () {
                    if (!releaseProbe()) return;
                    if (controller) controller.abort();
                    if (onlineGeneration !== startedOnlineGeneration) {
                        recoverAfterStaleProbe();
                        return;
                    }
                    probeAttempt += 1;
                    setState(STATE_OFFLINE);
                    scheduleProbe();
                }, PROBE_TIMEOUT_MS);
            }
            Promise.resolve(p).then(
                function (res) { completeProbe(res, false); },
                function () { completeProbe(null, true); }
            );
        }

        /** @param {unknown} [issuedAtGeneration] */
        function noteRequestSuccess(issuedAtGeneration) {
            // A response issued before an offline/reconnecting transition is
            // not proof of CURRENT reachability. It may finish after a newer
            // failed request and must not reopen the durable-sync claim gate.
            // Legacy explicit callers without a token keep their semantics.
            if (Number.isSafeInteger(issuedAtGeneration) &&
                issuedAtGeneration !== connectivityGeneration) return;
            probeAttempt = 0;
            clearProbeTimer();
            if (state !== STATE_ONLINE) setState(STATE_ONLINE);
        }

        function noteRequestFailure() {
            if (state === STATE_ONLINE) {
                setState(STATE_OFFLINE);
                scheduleProbe();
            }
            /* Already offline/reconnecting: an already-scheduled probe owns recovery. */
        }

        function bindEarlyHints() {
            if (bound || !win || typeof win.addEventListener !== 'function') return;
            bound = true;
            /* navigator.onLine / the browser's online+offline events are hints
             * only, never authoritative -- either one moves straight into
             * reconnecting and kicks off a real probe rather than trusting
             * the browser's own guess (runProbe() itself sets reconnecting
             * before the request settles). */
            win.addEventListener('online', runProbe);
            win.addEventListener('offline', runProbe);
        }

        /** `evidence.mark` is the read mark taken before this request. When
         * the answer is shared with a request that another caller started
         * (request-coordinator.js), it becomes that caller's mark, or
         * UNKNOWN_READ when that caller gave none.
         * @param {string} path
         * @param {PrksOfflineReadOptions} [opts]
         * @param {{ mark: PrksServerRead }} [evidence] the caller's read mark; replaced by
         *   the mark of the caller that started the request when the answer is shared
         * @returns {Promise<unknown>}
         */
        async function fetchJsonStrict(path, opts, evidence) {
            if (!requestImpl) {
                const err = new Error('No request implementation configured.');
                throw err;
            }
            /* `requestPolicy` reaches the request coordinator unchanged; a
             * caller that must read after an earlier answer passes
             * `{ dedupe: false }` so it never joins a flight already started. */
            const init = { signal: opts && opts.signal };
            const policy = evidence
                ? Object.assign({}, opts && opts.requestPolicy, { startEvidence: evidence.mark })
                : opts && opts.requestPolicy;
            const res = await (policy ? requestImpl(path, init, policy) : requestImpl(path, init));
            if (evidence && typeof root.prksResponseIsShared === 'function' && root.prksResponseIsShared(res)) {
                const started = typeof root.prksSharedResponseStart === 'function' ? root.prksSharedResponseStart(res) : null;
                evidence.mark = isReadMark(started) ? started : UNKNOWN_READ;
            }
            if (!res || !res.ok) {
                /** @type {PrksDomainError} */
                const err = new Error('Request failed (' + (res ? res.status : 0) + ')');
                err.isPrksDomainError = true;
                err.status = res ? res.status : 0;
                throw err;
            }
            try {
                return await res.json();
            } catch (_e) {
                /** @type {PrksDomainError} */
                const err = new Error('Received invalid server response.');
                err.isPrksDomainError = true;
                err.status = res.status;
                throw err;
            }
        }

        /**
         * Shape acceptance for an authoritative response, applied BEFORE any
         * cache publication. A reachable server that answers 200 with a body
         * of the wrong shape is a domain error, not cache material: publishing
         * it first would destroy a previously good snapshot and leave the
         * route offline-unavailable later. Rejection propagates like any other
         * non-404 domain failure, so the caller's normal error handling runs
         * and the previous cache entry is left untouched.
         * @param {((value: unknown) => unknown) | undefined} validate
         * @param {unknown} raw
         */
        function assertAcceptableShape(validate, raw) {
            if (typeof validate !== 'function') return;
            let ok = false;
            try {
                ok = !!validate(raw);
            } catch (_e) {
                ok = false;
            }
            if (ok) return;
            /** @type {PrksDomainError} */
            const err = new Error('Received an unexpected server response.');
            err.isPrksDomainError = true;
            err.isPrksShapeError = true;
            err.status = 200;
            throw err;
        }

        /** Whether a cached value passes the read's shape check. The runtime
         * drops a cached value that fails it; readers never delete cache rows.
         * @param {((value: unknown) => unknown) | undefined} validate
         * @param {unknown} value
         */
        function cachedShapeOk(validate, value) {
            if (typeof validate !== 'function') return true;
            try {
                return !!validate(value);
            } catch (_e) {
                return false;
            }
        }

        /** @param {string | null} kind @param {string} key the entity id or the list key */
        function absenceKey(kind, key) {
            return kind === null ? 'list\u0000' + key : entityKey(kind, key);
        }

        /** @param {string | null} kind @param {string} key the entity id or the list key */
        function blocksOf(kind, key) {
            return absenceBlocks.get(absenceKey(kind, key)) || 0;
        }

        /** Whether a cache write may land on `key` while a 404 answer holds it.
         * This device's own writes carry no read and may. A server answer or
         * a patch may only when the read it comes from began after the answer.
         * @param {string} key an `absenceKey`
         * @param {PrksServerRead | undefined} serverRead
         * @param {{ readonly readClock?: number | null } | null | undefined} basis
         */
        function writeAfterAbsence(key, serverRead, basis) {
            const answered = answeredAbsent.get(key);
            if (!answered) return true;
            if (serverRead && typeof serverRead.page === 'number' && serverRead.page > answered.page) return true;
            const read = serverRead ? serverRead.cacheStart : basis ? basis.readClock : undefined;
            if (read === undefined) return true;
            return typeof answered.clock === 'number' && typeof read === 'number' && read > answered.clock;
        }

        /** A server answer that replaces a 404 fences, in the cache, the
         * reads begun up to its start: the 404's record is in this page only.
         * @param {PrksAbsence | undefined} answered
         * @param {PrksServerRead | undefined} serverRead
         * @returns {PrksServerRead | undefined}
         */
        function overAbsence(answered, serverRead) {
            return answered && serverRead ? Object.assign({}, serverRead, { fencesEarlier: true }) : serverRead;
        }

        /** Whether the write orders every read begun before the 404 in the
         * cache: a write that is not a server answer fences at its commit,
         * and a server answer fences up to its start, when that is known.
         * @param {PrksServerRead | undefined} serverRead
         */
        function retiresAbsence(serverRead) {
            return !serverRead || typeof serverRead.cacheStart === 'number';
        }

        /** Deletes a cached entity (`kind` given) or list in one cache unit,
         * and only while `stale(held)` holds, `held` null when nothing is
         * cached. The deletion fences reads begun before it. A write that lands
         * meanwhile makes the unit conflict: the next attempt decides again on
         * what the cache holds then, so a newer value stays. A drop that never
         * commits leaves the key unservable here until a server read replaces it.
         * `absentAt` is the 404's `answeredAbsent` record, cleared when the
         * drop commits. A copy kept over it gets a fence in the same unit, so
         * no tab later writes an answer to a read begun before the 404.
         * @param {string | null} kind
         * @param {string} key the entity id or the list key
         * @param {(held: { readonly value: unknown, readonly readClock?: number | null } | null) => boolean} stale
         * @param {PrksAbsence} [absentAt]
         * @returns {Promise<'kept' | 'dropped' | 'failed' | 'cancelled'>} `kept` when what the cache holds is not stale
         */
        async function dropCachedIf(kind, key, stale, absentAt) {
            if (!store || typeof store.unit !== 'function') return 'failed';
            const absence = absenceKey(kind, key);
            const owner = cleanupKey(absence, absentAt !== undefined);
            /** @type {PrksCleanup} */
            const cleanup = { settled: false };
            /* `kept` once a write settled the key after this cleanup began;
             * `cancelled` once a later 404 or cleanup took it. */
            const decided = function () {
                if (absentAt !== undefined) {
                    const now = answeredAbsent.get(absence);
                    if (now === undefined) return 'kept';
                    if (now !== absentAt) return 'cancelled';
                }
                if (cleanup.settled) return 'kept';
                return cleanups.get(owner) === cleanup ? null : 'cancelled';
            };
            if (absentAt !== undefined && answeredAbsent.get(absence) !== absentAt) {
                return answeredAbsent.has(absence) ? 'cancelled' : 'kept';
            }
            cleanups.set(owner, cleanup);
            try {
                for (let attempt = 0; attempt < CACHE_DROP_ATTEMPTS; attempt += 1) {
                    const before = decided();
                    if (before) return before;
                    let outcome = 'failed';
                    let dropping = false;
                    try {
                        const unit = store.unit();
                        const held = kind === null ? await unit.getList(key) : await unit.getEntity(kind, key);
                        /* A write proven newer may have landed before the unit read. */
                        const read = decided();
                        if (read) return read;
                        dropping = stale(held);
                        const upTo = absentAt !== undefined && typeof absentAt.clock === 'number' ? absentAt.clock + 1 : null;
                        if (!dropping && upTo === null) return 'kept';
                        if (dropping && kind === null) await unit.deleteList(key);
                        else if (dropping && kind !== null) await unit.deleteEntity(kind, key);
                        else if (kind === null) await unit.fenceList(key, /** @type {number} */ (upTo));
                        else await unit.fenceEntity(kind, key, /** @type {number} */ (upTo));
                        outcome = await unit.commit();
                    } catch (_e) { /* fails closed below */ }
                    if (outcome === 'committed') {
                        if (absentAt !== undefined && answeredAbsent.get(absence) === absentAt) answeredAbsent.delete(absence);
                        return dropping ? 'dropped' : 'kept';
                    }
                    if (outcome !== 'conflict') break;
                }
                const after = decided();
                if (after) return after;
                if (kind === null) ineligibleLists.add(key);
                else ineligibleEntities.add(entityKey(kind, key));
                return 'failed';
            } finally {
                if (cleanups.get(owner) === cleanup) cleanups.delete(owner);
            }
        }

        /** A 404's cleanup and a shape cleanup of one key do not take the
         * key from each other.
         * @param {string} absence
         * @param {boolean} forAbsence
         */
        function cleanupKey(absence, forAbsence) {
            return (forAbsence ? '404\u0000' : 'shape\u0000') + absence;
        }

        /** A write settled `absence`: pending cleanups of it end keeping what
         * the cache holds.
         * @param {string} absence
         */
        function settleCleanups(absence) {
            [cleanupKey(absence, true), cleanupKey(absence, false)].forEach(function (owner) {
                const pending = cleanups.get(owner);
                if (!pending) return;
                pending.settled = true;
                cleanups.delete(owner);
            });
        }

        /** Makes `key` unservable here at once. The returned release lifts
         * that block only while no other block replaced it; a key another
         * block already held stays as that block leaves it.
         * @param {string | null} kind
         * @param {string} key the entity id or the list key
         * @returns {() => void}
         */
        function blockUntilDropped(kind, key) {
            if (kind === null) {
                if (ineligibleLists.has(key)) return function () {};
                const fence = (listFences.get(key) || 0) + 1;
                listFences.set(key, fence);
                ineligibleLists.add(key);
                return function () {
                    if (listFences.get(key) === fence) ineligibleLists.delete(key);
                };
            }
            const blocked = entityKey(kind, key);
            if (ineligibleEntities.has(blocked)) return function () {};
            const owner = {};
            entityFenceOwners.set(blocked, owner);
            ineligibleEntities.add(blocked);
            return function () {
                if (entityFenceOwners.get(blocked) !== owner) return;
                entityFenceOwners.delete(blocked);
                ineligibleEntities.delete(blocked);
            };
        }

        /** For a 404: records the answer and blocks the key at once, then
         * drops the cached copy of `key` unless it is newer than the answer.
         * The block lifts when the drop commits or keeps a newer copy. The
         * server answer does not wait on a stalled cache: past the deadline
         * the drop goes on behind it.
         * @param {string | null} kind
         * @param {string} key the entity id or the list key
         * @returns {Promise<void>}
         */
        function dropAfterAbsence(kind, key) {
            if (!store || typeof store.unit !== 'function') return Promise.resolve();
            const absence = absenceKey(kind, key);
            const prior = answeredAbsent.get(absence);
            /** @type {PrksAbsence} */
            const answered = { clock: null, page: pageMarks, release: null };
            if (prior && prior.release) {
                answered.release = prior.release;
                prior.release = null;
            } else {
                answered.release = blockUntilDropped(kind, key);
            }
            answeredAbsent.set(absence, answered);
            absenceBlocks.set(absence, (absenceBlocks.get(absence) || 0) + 1);
            const dropped = (async function () {
                try {
                    const read = typeof store.readClock === 'function' ? await store.readClock() : null;
                    if (typeof read === 'number') answered.clock = read;
                } catch (_e) { /* unknown: no cached copy outlives the answer */ }
                const outcome = await dropCachedIf(kind, key, olderThanAnswer(answered.clock), answered);
                if (outcome === 'failed' || outcome === 'cancelled') return;
                /* Null once a later 404 took the block over. */
                const release = answered.release;
                answered.release = null;
                if (release) release();
            })();
            return notLongerThanWatermark(dropped);
        }

        /** Waits for a cache cleanup up to WATERMARK_TIMEOUT_MS; past that
         * the cleanup goes on behind the caller.
         * @param {Promise<unknown>} cleanup
         * @returns {Promise<void>}
         */
        function notLongerThanWatermark(cleanup) {
            const done = cleanup.then(function () { return undefined; }, function () { return undefined; });
            if (!setTimer) return done;
            /** @type {ReturnType<typeof setTimeout> | null} */
            let timer = null;
            const late = new Promise(function (resolve) {
                timer = setTimer(function () { resolve(undefined); }, WATERMARK_TIMEOUT_MS);
            });
            return Promise.race([done, late]).finally(function () {
                if (timer !== null && clearTimer) clearTimer(timer);
            });
        }

        /** For a 404 that arrived at cache clock `answered`: only a value read
         * or written after the answer arrived is newer. A read begun earlier
         * may have reached the server first, whatever its start mark says.
         * @param {number | null} answered
         */
        function olderThanAnswer(answered) {
            /** @param {{ readonly readClock?: number | null } | null} held */
            return function (held) {
                return !(held && typeof answered === 'number' && typeof held.readClock === 'number' &&
                    held.readClock > answered);
            };
        }

        /** @param {((value: unknown) => unknown) | undefined} validate */
        function failsShape(validate) {
            /** @param {{ readonly value: unknown } | null} held */
            return function (held) { return !!held && !cachedShapeOk(validate, held.value); };
        }

        /**
         * Reads one entity through the normal online path; on a real
         * network/server-unreachable failure, falls back to the offline
         * store. A real HTTP domain response (404/400/etc.) is never
         * treated as an offline condition: a 404 resolves to the caller's
         * normal not-found result, and every other domain/parse failure
         * (400/403/409/500, invalid JSON) propagates to the caller instead
         * of masquerading as "not found" or a cached/offline fallback.
         * @param {string} kind
         * @param {string} id
         * @param {string} path
         * @param {PrksOfflineReadOptions} [opts]
         * @returns {Promise<PrksOfflineRead>}
         */
        async function readThroughEntity(kind, id, path, opts) {
            const options2 = opts && typeof opts === 'object' ? opts : {};
            const domain = options2.domain ? String(options2.domain) : '';
            const coherenceToken = currentEntityGeneration(kind, id);
            const domainToken = currentDomainGeneration(domain);
            const connectionToken = connectivityGeneration;

            // An explicitly opted-in revision-base caller may use a known,
            // already-cached server snapshot when PRKS is CONFIRMED offline.
            // Ordinary reads remain server-first. Never serve a row invalidated
            // by a mutation/domain sweep, or a row read across a reconnect or
            // coherence-generation change while awaiting IndexedDB.
            if (options2.preferCacheWhenOffline === true &&
                state === STATE_OFFLINE && store &&
                typeof store.getEntity === 'function' &&
                !(options2.signal && options2.signal.aborted) &&
                !isEntityIneligible(kind, id) &&
                !isDomainBlocked(domain)) {
                const blocks = blocksOf(kind, id);
                const repairing = checkMergeRepairs();
                const known = repairing ? await repairing : true;
                let cached = null;
                if (known) {
                    try { cached = await store.getEntity(kind, id); }
                    catch (_e) { /* a cache failure keeps the normal read-through path */ }
                }
                if (cached && !cachedShapeOk(options2.validate, cached.value)) {
                    await notLongerThanWatermark(dropCachedIf(kind, id, failsShape(options2.validate)));
                    cached = null;
                }
                if (cached && state === STATE_OFFLINE &&
                    connectivityGeneration === connectionToken &&
                    currentEntityGeneration(kind, id) === coherenceToken &&
                    currentDomainGeneration(domain) === domainToken &&
                    !isEntityIneligible(kind, id) && blocksOf(kind, id) === blocks &&
                    !isDomainBlocked(domain) &&
                    !attemptHides(kind, id) && !attemptHidesList('', domain) &&
                    !(options2.signal && options2.signal.aborted)) {
                    reconcileCore.observe(cached.value, readOrderOf(cached));
                    return { value: cached.value, source: 'cache', cachedAt: cached.cachedAt };
                }
            }

            // Capture reachability at real network start, after optional
            // IndexedDB cache lookup. The earlier connectionToken still
            // guards a stale cached result across offline transitions.
            const pendingMark = readMarkFor(domain, domainToken, { kind, id, token: coherenceToken });
            const evidence = { mark: pendingMark instanceof Promise ? await pendingMark : pendingMark };
            const networkToken = connectivityGeneration;
            let raw;
            try {
                raw = await fetchJsonStrict(path, options2, evidence);
            } catch (err) {
                if (isAbort(root, err)) throw err;
                if (isDomainError(err)) {
                    noteRequestSuccess(networkToken);
                    if (err.status === 404) {
                        await dropAfterAbsence(kind, id);
                        return { value: null, source: 'server', cachedAt: null };
                    }
                    throw err;
                }
                noteRequestFailure();
                if (isEntityIneligible(kind, id) || isDomainBlocked(domain)) {
                    return { value: null, source: 'unavailable', cachedAt: null };
                }
                // Failure may move ONLINE -> OFFLINE; capture after that
                // transition. Only a later CONFIRMED online state can stale
                // fallback. Failed probes/offline hints must not.
                const fallbackOnlineToken = onlineGeneration;
                if (store) {
                    const blocks = blocksOf(kind, id);
                    const repairing = checkMergeRepairs();
                    const known = repairing ? await repairing : true;
                    const cached = !known ? null : await store.getEntity(kind, id).catch(function () {
                        return null;
                    });
                    // A route can be aborted, a mutation acknowledged or a
                    // domain swept while this async read is pending. Never
                    // resurrect that stale row, even after a sweep unblocks.
                    throwIfSignalAborted(options2.signal);
                    if (cached && !cachedShapeOk(options2.validate, cached.value)) {
                        await notLongerThanWatermark(dropCachedIf(kind, id, failsShape(options2.validate)));
                        return { value: null, source: 'unavailable', cachedAt: null };
                    }
                    if (cached &&
                        onlineGeneration === fallbackOnlineToken &&
                        currentEntityGeneration(kind, id) === coherenceToken &&
                        currentDomainGeneration(domain) === domainToken &&
                        !isEntityIneligible(kind, id) && blocksOf(kind, id) === blocks &&
                        !isDomainBlocked(domain) &&
                        !attemptHides(kind, id) && !attemptHidesList('', domain)) {
                        reconcileCore.observe(cached.value, readOrderOf(cached));
                        return { value: cached.value, source: 'cache', cachedAt: cached.cachedAt };
                    }
                }
                return { value: null, source: 'unavailable', cachedAt: null };
            }
            noteRequestSuccess(networkToken);
            // Validate before publishing: a malformed 200 must never replace a
            // good cached entity.
            assertAcceptableShape(options2.validate, raw);
            const readAt = now();
            const order = await readWatermark();
            void cacheEntityForDomain(kind, id, raw, coherenceToken, domain, domainToken, order, evidence.mark);
            reconcileCore.observe(raw, order);
            return { value: raw, source: 'server', cachedAt: readAt };
        }

        /** Best-effort persistence for a complete authoritative entity value.
         * @param {string} kind
         * @param {string} id
         * @param {unknown} value
         */
        function cacheEntity(kind, id, value) {
            return cacheEntityIfCurrent(kind, id, value, currentEntityGeneration(kind, id),
                reconcileCore.observedOrder(value));
        }

        /** Caches `value`, just read from the server and validated, with the order of that read.
         * `mark` is the readMark() the caller took before its request; without
         * it the answer cannot be ordered against a write made meanwhile.
         * @param {string} kind
         * @param {string} id
         * @param {unknown} value
         * @param {PrksServerRead | null} [mark]
         */
        function cacheServerEntity(kind, id, value, mark) {
            /* An ACK reconciled while the watermark is pending must not be
             * overwritten. */
            return cacheServerEntityIfCurrent(kind, id, value, currentEntityGeneration(kind, id), mark);
        }

        /** cacheServerEntity for the Work generation the caller captured before its mutation.
         * @param {string} kind
         * @param {string} id
         * @param {unknown} value
         * @param {number} coherenceToken
         * @param {PrksServerRead | null} [mark]
         */
        async function cacheServerEntityIfCurrent(kind, id, value, coherenceToken, mark) {
            const order = await readWatermark();
            reconcileCore.observe(value, order);
            return cacheEntityIfCurrent(kind, id, value, coherenceToken, order, isReadMark(mark) ? mark : UNKNOWN_READ);
        }

        /** Read a disposable cached entity value with no network. Null if missing.
         * @param {string} kind
         * @param {string} id
         * @param {string} [domain] the coherence domain that the entity belongs to
         * @returns {Promise<unknown>}
         */
        async function peekEntity(kind, id, domain) {
            if (!store || typeof store.getEntity !== 'function') return null;
            const blocks = blocksOf(kind, id);
            /* A peek has no network to fall back on: a slow listing is not an absent entity. */
            const repairing = checkMergeRepairs(true);
            const known = repairing ? await repairing : true;
            if (!known || isEntityIneligible(kind, id) || isDomainBlocked(domain)) return null;
            const generation = currentEntityGeneration(kind, id);
            const domainThen = currentDomainGeneration(domain);
            try {
                const snap = await store.getEntity(kind, id);
                if (!snap || isEntityIneligible(kind, id) || attemptHides(kind, id) ||
                    currentEntityGeneration(kind, id) !== generation || blocksOf(kind, id) !== blocks ||
                    isDomainBlocked(domain) || currentDomainGeneration(domain) !== domainThen) return null;
                return snap.value;
            } catch (_e) {
                return null;
            }
        }

        /** Read a disposable cached list value with no network. Null if missing.
         * @param {string} listKey
         * @param {string} domain
         * @returns {Promise<unknown>}
         */
        async function peekList(listKey, domain) {
            if (!store || typeof store.getList !== 'function') return null;
            const blocks = blocksOf(null, listKey);
            const repairing = checkMergeRepairs(true);
            const known = repairing ? await repairing : true;
            if (!known || ineligibleLists.has(listKey) || isDomainBlocked(domain)) return null;
            const generation = currentDomainGeneration(domain);
            try {
                const snap = await store.getList(listKey);
                if (!snap || ineligibleLists.has(listKey) || isDomainBlocked(domain) ||
                    attemptHidesList(listKey, domain) || currentDomainGeneration(domain) !== generation ||
                    blocksOf(null, listKey) !== blocks) return null;
                return snap.value;
            } catch (_e) {
                return null;
            }
        }

        /** The durable-queue watermark of the server read behind a cached envelope.
         * @param {{ readOrder?: PrksSyncOrder | null } | null | undefined} envelope
         */
        function readOrderOf(envelope) {
            return envelope && envelope.readOrder ? envelope.readOrder : null;
        }

        function syncOrder() {
            if (Object.prototype.hasOwnProperty.call(options, 'syncOrder')) return options.syncOrder;
            return root.prksSyncOrder || null;
        }

        /* The newest queue position this page has read. A request sent now
         * is not older than it, and taking it does not delay the request. */
        /** @type {PrksSyncOrder | null} */
        let lastWatermark = null;

        /** Taken after a validated server response; null when the queue cannot fence one.
         * @returns {Promise<PrksSyncOrder | null>}
         */
        async function readWatermark() {
            const order = syncOrder();
            if (!order || typeof order.readWatermark !== 'function') return null;
            let timer = null;
            /* A blocked queue database must not stall the read. A read with
             * no watermark only costs a refetch after the next ACK. */
            const late = new Promise(resolve => {
                timer = setTimer ? setTimer(() => resolve(null), WATERMARK_TIMEOUT_MS) : null;
            });
            try {
                const mark = await Promise.race([Promise.resolve(order.readWatermark()), late]);
                if (mark) lastWatermark = mark;
                return mark;
            } catch (_e) { return null; }
            finally { if (timer !== null && clearTimer) clearTimer(timer); }
        }

        /** Where the durable queue and the shared cache stood before a server
         * GET. The cache refuses the answer when another write fenced its key
         * after this mark (offline-store.js `commit`). `entity`: the read's
         * entity and its coherence token, so the mark names this page's
         * pending drop of it.
         * @param {{ kind: string, id: string, token: number }} [entity]
         * @returns {Promise<PrksServerRead>}
         */
        function readMark(entity) {
            const mark = entity ? readMarkFor('', 0, entity) : readMarkNow();
            return mark instanceof Promise ? mark : Promise.resolve(mark);
        }

        /** readMark, without a turn of the event loop when no cache clock is read.
         * @returns {PrksServerRead | Promise<PrksServerRead>}
         */
        function readMarkNow() {
            const start = lastWatermark;
            const page = (pageMarks += 1);
            if (!store || typeof store.readClock !== 'function') return { start, cacheStart: null, page };
            return readCacheClock(start, page);
        }

        /** The mark of a read. A read sent after this page began dropping
         * its entity or sweeping its domain is newer than that deletion, so the
         * mark names it.
         * @param {string} domain
         * @param {number} domainToken
         * @param {{ kind: string, id: string, token: number }} [entity]
         * @returns {PrksServerRead | Promise<PrksServerRead>}
         */
        function readMarkFor(domain, domainToken, entity) {
            /** @type {string[]} */
            const sweeps = [];
            const pending = domain ? domainInvalidation.get(domain) : null;
            if (pending && pending.generation === domainToken) sweeps.push(...pending.sweeps);
            const dropped = entity ? entityInvalidation.get(entityKey(entity.kind, entity.id)) : null;
            if (dropped && entity && dropped.generation === entity.token) sweeps.push(...dropped.sweeps);
            const mark = readMarkNow();
            if (!sweeps.length) return mark;
            /** @param {PrksServerRead} read */
            const after = read => Object.assign({}, read, { afterSweeps: sweeps });
            return mark instanceof Promise ? mark.then(after) : after(mark);
        }

        /** @param {PrksSyncOrder | null} start @param {number} page @returns {Promise<PrksServerRead>} */
        async function readCacheClock(start, page) {
            if (!store || typeof store.readClock !== 'function') return { start, cacheStart: null, page };
            let timer = null;
            /* A blocked cache must not stall the read; without a clock the
             * answer is written only where no write fenced the key. */
            const late = new Promise(resolve => {
                timer = setTimer ? setTimer(() => resolve(null), WATERMARK_TIMEOUT_MS) : null;
            });
            try {
                const cacheStart = await Promise.race([Promise.resolve(store.readClock()), late]);
                return { start, cacheStart: typeof cacheStart === 'number' ? cacheStart : null, page };
            } catch (_e) {
                return { start, cacheStart: null, page };
            } finally {
                if (timer !== null && clearTimer) clearTimer(timer);
            }
        }

        /** @param {PrksSyncOperation | null | undefined} op */
        function operationOrderOf(op) {
            const order = syncOrder();
            if (!op || !order || typeof order.operationOrder !== 'function') return null;
            try { return order.operationOrder(op); }
            catch (_e) { return null; }
        }

        /* Cached Folder, Person and Playlist details embed Work SUMMARIES, so a
         * field those rows carry has to be patched there too. We know the exact
         * new value, so the snapshots are corrected rather than dropped:
         * invalidating three whole domains would cost the user every cached
         * Folder, profile and playlist for a one-field edit.
         *
         * Each domain's generation is advanced BEFORE its rows are read, so a
         * GET that began earlier cannot publish its pre-acknowledgement body
         * afterwards. The domain is NOT blocked -- we are replacing rows with
         * known-good values, not invalidating them.
         */
        /* A reference kind's coherence DOMAIN, where it differs from the
         * entity kind: `concept` entities live in the `concepts` domain. The
         * Graph snapshots are their own domain and kind at once. */
        /** @type {Readonly<Record<string, string>>} */
        const REFERENCE_DOMAINS = {
            concept: DOMAIN_CONCEPTS,
            argument: DOMAIN_ARGUMENTS,
        };

        /** @type {readonly PrksSummarySpec[]} */
        const SUMMARY_ENTITIES = [
            { kind: 'folder', domain: DOMAIN_FOLDERS, rows: value => value.works },
            { kind: 'person', domain: DOMAIN_PEOPLE, rows: value => value.works },
            { kind: 'playlist', domain: DOMAIN_PLAYLISTS, rows: value => value.items },
        ];

        /* Some synchronized fields also live in a cached LIST. `publisher` is
         * searched in Recently Added and in files moved into a folder offline.
         * An acknowledgement has to land in both catalogs, otherwise the
         * pending overlay disappears on retirement and the row reverts to a
         * value the server no longer holds.
         *
         * The row is PATCHED rather than the whole list invalidated: dropping
         * the snapshot would cost the catalog its offline availability for a
         * change we already know the exact shape of.
         */
        /** @type {Readonly<Record<string, string>>} */
        const FIELD_PROJECTION_LISTS = {
            'recently-added': RECENTLY_ADDED_LIST_KEY,
            'works-browse': WORKS_BROWSE_LIST_KEY,
            'recent': RECENT_LIST_KEY,
        };

        const GRAPH_KINDS = ['research-graph-core', 'research-graph-people'];
        /** @type {Array<[string, string]>} */
        const GRAPH_SNAPSHOTS = GRAPH_KINDS.map(kind => [kind, 'snapshot']);

        const WORK_KINDS = ['work', 'work-metadata-state', 'work-source-state', 'work-tag-options',
            'work-people-state', 'work-folder-state', 'work-playlist-state', 'work-passages'];

        /* Blocks every domain that can show a Work at once; the promise is
         * whether every sweep succeeded. A failed one keeps the ACK queued:
         * the block lives in memory only, so a restart would serve the list. */
        /** @type {ReadonlyArray<readonly [string, readonly string[], readonly string[]]>} */
        const WORK_SWEEP = [
            [DOMAIN_RESEARCH_GRAPH_CORE, [DOMAIN_RESEARCH_GRAPH_CORE], []],
            [DOMAIN_RESEARCH_GRAPH_PEOPLE, [DOMAIN_RESEARCH_GRAPH_PEOPLE], []],
            [DOMAIN_CONCEPTS, ['concept'], [CONCEPTS_LIST_KEY]],
            [DOMAIN_NOTE_MENTIONS, [DOMAIN_NOTE_MENTIONS], []],
            [DOMAIN_ARGUMENTS, ['argument'], [ARGUMENTS_LIST_KEY]],
            [DOMAIN_PEOPLE, ['person'], [PEOPLE_LIST_KEY]],
            [DOMAIN_PERSON_GROUPS, ['person-group'], [PERSON_GROUPS_LIST_KEY]],
            [DOMAIN_FOLDERS, ['folder'], [FOLDERS_LIST_KEY]],
            [DOMAIN_WORKS_BROWSE, [], [WORKS_BROWSE_LIST_KEY]],
            [DOMAIN_RECENT, [], [RECENT_LIST_KEY]],
            [DOMAIN_RECENTLY_ADDED, [], [RECENTLY_ADDED_LIST_KEY]],
            [DOMAIN_PLAYLISTS, ['playlist'], [PLAYLISTS_LIST_KEY]],
            [DOMAIN_HIGHLIGHTS, ['highlights'], []],
        ];

        // What a merge changes beyond its pair: everything sweepWorkDomains drops.
        const MERGE_SWEPT_DOMAINS = WORK_SWEEP.map(entry => entry[0]);

        const MERGE_SWEPT_KINDS = WORK_SWEEP.flatMap(entry => entry[1]);

        const MERGE_SWEPT_LISTS = WORK_SWEEP.flatMap(entry => entry[2]);

        const PERSON_MERGE_KINDS = ['person', 'person-group-memberships'];

        const PERSON_MERGE_SWEPT_KINDS = ['work', 'work-people-state', 'person-group-state'];

        /* Another page's read begun before a merge committed must not
         * publish after it, though that page may never list the merge's
         * records: every page of this scope fences the merged pair. */
        const mergeChannel = options.mergeChannel || null;

        /** @type {Map<string, number>} */
        const repairRetries = new Map();

        /** @type {Promise<boolean> | null} */
        let repairsListing = null;

        // Durable records this page has acted on, by repairKey.
        /** @type {Set<string>} */
        const seenRepairs = new Set();

        /* Merge attempts whose outcome is not known yet, by attempt_id. A
         * server read made before such a merge commits may refill what the
         * merge changes, so none of it is served from the cache until the
         * attempt is resolved (attemptHides). */
        /** @type {Map<string, PrksMergeAttempt>} */
        const openAttempts = new Map();

        // Attempts this page sent and got no answer for: no other page sends them.
        /** @type {Set<string>} */
        const heldAttempts = new Set();

        /** @type {Map<string, number>} */
        const attemptTimers = new Map();

        /** @type {Map<string, Promise<boolean>>} */
        const attemptsClosing = new Map();

        /** @type {Map<string, number>} */
        const attemptRetries = new Map();

        /* Another page may still be sending an attempt this young: closing it
         * would refuse that merge. */
        const MERGE_ATTEMPT_GRACE_MS = 2 * 60 * 1000;

        /* Returned by a `mutate` above when the ACK proves the change but
         * does not state every value the patch would write (a chip whose
         * name it cannot prove current). The cached value is dropped, as an
         * unproven one is, rather than written with a guess. */
        const UNSTATED_PATCH = Object.freeze({});

        /** The cache reads and writes of the ACK handlers, bound to `store`: the
         * page's store, or the unit of one ACK (runAckUnit). `afterCommit` runs
         * what a write allows in memory once that write is in the cache.
         * @param {PrksOfflineStore | PrksCacheUnit | null | undefined} store
         * @param {(fn: () => void, otherwise?: (() => void) | null, release?: () => void) => void} afterCommit
         *   Runs `fn` once the writes so far committed, else `otherwise`.
         *   `release` lifts an in-memory fence when this attempt did not
         *   commit and a later attempt of the same ACK did.
         * @param {number | null} [since] the cache clock the ACK unit began at: its
         *   domain sweeps keep server reads begun after a later commit
         */
        function cacheScope(store, afterCommit, since) {
            function requireStore() {
                if (!store) throw new Error('offline store unavailable');
                return store;
            }

            /** Cache only if no later canonical change has superseded this value.
             * `readOrder` keeps an older read's order on a value rewritten from it.
             * A patch of a copy read before a 404 drops that copy instead.
             * @param {string} kind
             * @param {string} id
             * @param {unknown} value
             * @param {number} coherenceToken
             * @param {PrksSyncOrder | null} [readOrder]
             * @param {PrksServerRead} [serverRead] only for the answer of a server GET
             * @param {{ readonly readClock?: number | null } | null} [basis] the cached envelope `value` patches
             * @returns {Promise<boolean>}
             */
            function cacheEntityIfCurrent(kind, id, value, coherenceToken, readOrder, serverRead, basis) {
                if (value == null || !store || typeof store.putEntity !== 'function') return Promise.resolve(false);
                const key = entityKey(kind, id);
                if (coherenceToken !== currentEntityGeneration(kind, id)) return Promise.resolve(false);
                if (!writeAfterAbsence(key, serverRead, basis)) {
                    return serverRead ? Promise.resolve(false) : dropOverAbsence(kind, id);
                }
                const absence = answeredAbsent.get(key);
                const read = overAbsence(absence, serverRead);
                try {
                    return Promise.resolve(store.putEntity(kind, id, value, coherenceToken, readOrder || null, read, basis)).then(function (ok) {
                        if (!ok || coherenceToken !== currentEntityGeneration(kind, id)) return false;
                        afterCommit(function () {
                            if (coherenceToken !== currentEntityGeneration(kind, id)) return;
                            if (answeredAbsent.has(key)) {
                                if (answeredAbsent.get(key) !== absence || !retiresAbsence(read)) return;
                                answeredAbsent.delete(key);
                            }
                            settleCleanups(key);
                            ineligibleEntities.delete(key);
                        });
                        return true;
                    }).catch(function () {
                        return false;
                    });
                } catch (_e) {
                    return Promise.resolve(false);
                }
            }

            /** cacheEntityIfCurrent for a value patched from the cached `envelope`:
             * the write keeps the read order and the read clock of that envelope.
             * @param {string} kind
             * @param {string} id
             * @param {unknown} value
             * @param {number} coherenceToken
             * @param {{ readonly readOrder?: PrksSyncOrder | null, readonly readClock?: number | null } | null | undefined} envelope
             * @returns {Promise<boolean>}
             */
            function cachePatchedEntity(kind, id, value, coherenceToken, envelope) {
                return cacheEntityIfCurrent(kind, id, value, coherenceToken, readOrderOf(envelope), undefined, envelope || null);
            }

            /** cachePatchedEntity for a list snapshot patched from `envelope`.
             * @param {string} listKey
             * @param {unknown} value
             * @param {string} domain
             * @param {number} domainToken
             * @param {{ readonly readOrder?: PrksSyncOrder | null, readonly readClock?: number | null } | null} envelope
             * @returns {Promise<boolean>}
             */
            function cachePatchedList(listKey, value, domain, domainToken, envelope) {
                return cacheListForDomain(listKey, value, domain, domainToken, readOrderOf(envelope), undefined, envelope);
            }

            /** A patch of a copy read before a 404 this page holds would bring
             * that copy back. Every patch writer drops the copy instead: an
             * ACK unit then retires with the key settled, also after the
             * 404's own cleanup failed. A server answer is refused as before.
             * @param {string | null} kind
             * @param {string} key the entity id or the list key
             * @returns {Promise<boolean>}
             */
            function dropOverAbsence(kind, key) {
                const absence = absenceKey(kind, key);
                const answered = answeredAbsent.get(absence);
                const dropped = kind === null ? dropUnprovenList(key) : dropUnprovenEntity(kind, key);
                return dropped.then(function (ok) {
                    if (ok) {
                        afterCommit(function () {
                            if (answeredAbsent.get(absence) !== answered) return;
                            answeredAbsent.delete(absence);
                            settleCleanups(absence);
                        });
                    }
                    return ok;
                });
            }

            /** @type {WeakMap<object, { readonly readClock?: number | null }>} */
            const listBases = new WeakMap();

            /** `rows`, the value of the cached list `cached`. A patch of them keeps
             * the list's read order and clock.
             * @template T
             * @param {T} rows
             * @param {{ readonly readOrder?: PrksSyncOrder | null, readonly readClock?: number | null }} cached
             * @returns {T}
             */
            function observeList(rows, cached) {
                if (rows && typeof rows === 'object') listBases.set(rows, cached);
                return reconcileCore.observe(rows, readOrderOf(cached));
            }

            /** The cached list `rows` came from, when observeList read them.
             * @param {unknown} rows
             */
            function listBasis(rows) {
                return rows && typeof rows === 'object' ? listBases.get(rows) || null : null;
            }

            /** Merge into a cached entity in one store transaction (`store.updateEntity`).
             * @template {string} K
             * @param {K} kind
             * @param {string} id
             * @param {(held: PrksCachedEntity<K> | null) => unknown} merge
             * @param {number} coherenceToken
             * @param {PrksSyncOrder | null} [readOrder]
             * @returns {Promise<boolean>}
             */
            function mergeEntityIfCurrent(kind, id, merge, coherenceToken, readOrder) {
                if (!store || typeof store.updateEntity !== 'function') return Promise.resolve(false);
                if (coherenceToken !== currentEntityGeneration(kind, id)) return Promise.resolve(false);
                return Promise.resolve(store.updateEntity(kind, id, merge, readOrder)).then(function (ok) {
                    return !!ok && coherenceToken === currentEntityGeneration(kind, id);
                }, function () {
                    return false;
                });
            }

            /* A fenced value is stale: the merge starts from nothing, and once
             * it commits the entity is servable again. */
            /** `since`, when given, is the generation the caller read at: a value
             * an ACK or a sweep superseded after those reads began is not written.
             * @param {string} kind
             * @param {string} id
             * @param {(held: PrksRecord | null) => unknown} merge
             * @param {number} [since]
             */
            function mergeEntity(kind, id, merge, since) {
                const key = entityKey(kind, id);
                const token = currentEntityGeneration(kind, id);
                if (since !== undefined && since !== token) return Promise.resolve(false);
                if (!isEntityIneligible(kind, id)) {
                    return mergeEntityIfCurrent(kind, id, merge, token);
                }
                return mergeEntityIfCurrent(kind, id, function () { return merge(null); },
                    token).then(function (ok) {
                    if (ok) afterCommit(function () { ineligibleEntities.delete(key); });
                    return ok;
                });
            }

            /** A record's edit-base pairs read together, merged with the cached
             * snapshot by `prksSyncReconcile.editBaseAfterRead`: a newer pair
             * another tab acknowledged meanwhile stays.
             * @param {string} kind an edit-base kind
             * @param {string} id
             * @param {Record<string, Record<string, { value: string, revision: number } | null>>} read
             * @returns {Promise<boolean>}
             */
            function cacheEditBase(kind, id, read) {
                if (!Object.prototype.hasOwnProperty.call(EDIT_BASE_IDS, kind)) return Promise.resolve(false);
                const idKey = EDIT_BASE_IDS[/** @type {keyof typeof EDIT_BASE_IDS} */ (kind)];
                return mergeEntity(kind, id, function (held) {
                    return reconcileCore.editBaseAfterRead(held, idKey, id, read);
                });
            }

            /** A Playlist's order and revision read together. `since` is the
             * generation taken before the reads: a pair a reorder ACK or a
             * membership sweep superseded meanwhile is not written.
             * @param {string} playlistId
             * @param {{ work_ids: string[], revision: number }} read
             * @param {number} [since]
             * @returns {Promise<boolean>}
             */
            function cacheOrderBase(playlistId, read, since) {
                return mergeEntity('playlist-order-base', playlistId, function (held) {
                    return reconcileCore.orderBaseAfterRead(held, playlistId, read);
                }, since);
            }

            /** One acknowledged Tag link (Work or Folder), merged into the two
             * cached records that carry it: the owner's detail (its `tags` rows)
             * and its revisioned tag-options projection.
             *
             * Every write goes through the shared ordering rule
             * (`prksSyncReconcile.decideAck`, #1425, #1088):
             *  - the options projection carries the link's revision, so an older
             *    ACK is superseded there and nothing is written anywhere;
             *  - the detail carries no link revision. It takes the ACK only when
             *    it already agrees or its server read finished before the
             *    operation was created. Otherwise it may hold a newer link state
             *    (read after another device's change), so it is DROPPED for the
             *    next read to refetch, never overwritten.
             *
             * Publication generations fence pre-ACK GETs. A missing base stays
             * missing. The caller retains its durable operation unless every
             * required cache write commits. `op` is the acknowledged operation;
             * without it the detail cannot be proven and is dropped on any
             * disagreement.
             * @param {PrksTagLinkAck} result
             * @param {PrksSyncOperation} op
             * @param {string} ownerKind
             * @param {string} optionsKind
             * @param {string} id
             * @param {(value: unknown, id: string) => value is PrksTagOptions} optionsShape
             */
            async function reconcileTagLink(result, op, ownerKind, optionsKind, id, optionsShape) {
                if (!store || !await store.isAvailable()) return false;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const kinds = [ownerKind, optionsKind];
                const tokens = kinds.map(kind => {
                    const token = currentEntityGeneration(kind, id) + 1;
                    entityCoherence.set(entityKey(kind, id), token);
                    return token;
                });
                const snapshots = await Promise.all(kinds.map(kind => store.getEntity(kind, id)));
                const detail = snapshots[0] && snapshots[0].value;
                const options = snapshots[1] && snapshots[1].value;
                if (options && !optionsShape(options, id)) return false;
                if (options) {
                    const assigned = options.assigned.find(r => r.tag_id === result.tag_id);
                    const held = assigned ? assigned.relation_revision : (options.known_absent[result.tag_id] || 0);
                    if (reconcileCore.decideAck({ ackRevision: result.server_revision, heldRevision: held }) === 'superseded') {
                        /* A detail that disagrees with the newer relation cannot be proven newer. */
                        if (!detail) return true;
                        if (!Array.isArray(detail.tags)) return false;
                        return detail.tags.some(t => t && t.id === result.tag_id) === !!assigned ||
                            dropUnprovenEntity(ownerKind, id);
                    }
                    options.assigned = options.assigned.filter(t => t.tag_id !== result.tag_id);
                    delete options.known_absent[result.tag_id];
                    if (result.present) {
                        options.assigned.push({ tag_id: result.tag_id, relation_revision: result.server_revision });
                    } else if (result.server_revision) {
                        options.known_absent[result.tag_id] = result.server_revision;
                    }
                    if (!await cachePatchedEntity(optionsKind, id, options, tokens[1], snapshots[1])) return false;
                }
                if (!detail) return true;
                const tags = detail.tags;
                if (!Array.isArray(tags)) return false;
                const plan = reconcileCore.planAck({
                    ackRevision: result.server_revision,
                    agrees: tags.some(t => t && t.id === result.tag_id) === !!result.present,
                    observedOrder: readOrderOf(snapshots[0]),
                    operationOrder: operationOrderOf(op),
                });
                if (plan === 'unproven') return dropUnprovenEntity(ownerKind, id);
                if (plan !== 'apply') return true;
                const next = tags.filter(t => t.id !== result.tag_id);
                if (result.present) next.push(result.tag);
                detail.tags = next;
                return cachePatchedEntity(ownerKind, id, detail, tokens[0], snapshots[0]);
            }

            /**
             * @param {PrksWorkTagAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileWorkTag(result, op) {
                return reconcileTagLink(result, op, 'work', 'work-tag-options', result.work_id,
                    root.prksIsWorkTagOptionsShape);
            }

            /**
             * @param {PrksFolderTagAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileFolderTag(result, op) {
                return reconcileTagLink(result, op, 'folder', 'folder-tag-options', result.folder_id,
                    root.prksIsFolderTagOptionsShape);
            }

            /** Reconcile one acknowledged field edit into the cached record that
             * carries its revision: the metadata-state projection for a small
             * field, the Work detail itself for a byte-limited one.
             *
             * Both generations are bumped BEFORE the reads, so a GET that began
             * earlier cannot publish its pre-acknowledgement body over either. A
             * missing base stays missing -- one field is not enough to invent a
             * Work from -- and a partial write is reported as failure so the
             * caller keeps the durable operation and replays it.
             * @param {PrksWorkFieldAck} result
             * @param {PrksSyncOperation} op
             * @returns {Promise<boolean>}
             */
            async function reconcileWorkField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                // A note links to a Work by its title too.
                if (result.field === 'title') markNoteMentionsChanged();
                const id = result.work_id;
                const entityValue = root.prksWorkFieldToEntity(result.field, result.value);
                const kinds = ['work', 'work-metadata-state'];
                const tokens = kinds.map(function (kind) {
                    const token = currentEntityGeneration(kind, id) + 1;
                    entityCoherence.set(entityKey(kind, id), token);
                    return token;
                });
                const snapshots = await Promise.all(kinds.map(kind => store.getEntity(kind, id)));
                const work = snapshots[0] && snapshots[0].value;
                let state = snapshots[1] && snapshots[1].value;
                const onDetail = root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(result.field);
                /* A state the validator rejects (an older cached shape) can never
                 * take this ACK; keeping it would block the queue forever. */
                if (state && !root.prksIsWorkMetadataStateShape(state, id)) {
                    if (!await dropStaleEntity('work-metadata-state', id)) return false;
                    state = null;
                }
                if (state) {
                    if (!onDetail) {
                        const entry = state.fields[result.field];
                        if (!entry) return false;
                        if (superseded(result.server_revision, entry.revision)) {
                            /* Copies the ACK would patch take the newer pair the state holds. */
                            const newer = Object.assign({}, result,
                                { value: entry.value, server_revision: entry.revision });
                            if (!await dropDisagreeingWork(id,
                                held => held[result.field] === root.prksWorkFieldToEntity(result.field, entry.value))) return false;
                            return await reconcileFieldProjections(newer, op) &&
                                await reconcileEmbeddedSummaries(newer, op) && reconcileWorkReferences(newer, op);
                        }
                        state.fields[result.field] = root.prksMetadataStateAckPatch(
                            result.field, result.server_revision, result.value);
                    }
                }
                /* The acknowledgement carries the WIRE value; a Work record
                 * carries the ENTITY one. Identical for every field but
                 * `thumb_page`, where writing the wire string would put "3" where
                 * the row's shape validator, and every renderer, expect the
                 * integer 3. `prksProjectionFieldPatch` performs the same
                 * conversion for browse rows through the projection transform;
                 * this is it for the record itself. */
                let held = work;
                if (work) {
                    /* A revision held beside the value orders the ACK exactly. */
                    const heldRevision = onDetail ? root.prksWorkDetailFieldRevision(work, result.field) : null;
                    const plan = heldRevision !== null
                        ? (superseded(result.server_revision, heldRevision) ? 'superseded' : 'apply')
                        : reconcileCore.planAck({
                            ackRevision: result.server_revision,
                            /* A byte-limited value without its revision is half a pair. */
                            agrees: !onDetail && work[result.field] === entityValue,
                            observedOrder: readOrderOf(snapshots[0]),
                            operationOrder: operationOrderOf(op),
                        });
                    if (plan === 'superseded' && heldRevision !== null) {
                        /* Copies that predate the operation take the newer pair
                         * the detail holds, never the older ACK value. */
                        const newer = Object.assign({}, result,
                            { value: work[result.field], server_revision: heldRevision });
                        return await reconcileFieldProjections(newer, op) &&
                            await reconcileEmbeddedSummaries(newer, op) && reconcileWorkReferences(newer, op);
                    }
                    if (plan === 'unproven') {
                        if (!await dropUnprovenEntity('work', id)) return false;
                        held = null;
                    } else if (plan === 'apply') {
                        held = root.prksWorkFieldPatch(work, result.field, entityValue, result.server_revision);
                    } else {
                        held = null;
                    }
                }
                const values = [held, state];
                /* Each record keeps the order of the read behind it: one patched
                 * field does not make the rest of the record fresh, and a later
                 * ACK (a Tag link, a note) proves its order from that read. */
                for (let i = 0; i < kinds.length; i++) {
                    if (values[i] && !await cachePatchedEntity(kinds[i], id, values[i], tokens[i], snapshots[i])) return false;
                }
                if (!await reconcileFieldProjections(result, op)) return false;
                if (!await reconcileEmbeddedSummaries(result, op)) return false;
                return reconcileWorkReferences(result, op);
            }

            /** Patch one cached record that embeds Work rows under the shared
             * ordering rule: written when its read predates `op`, dropped when
             * that cannot be proven. `patch(value)` patches in place; `agrees`
             * says the value already holds the ACK.
             * @param {string} kind
             * @param {PrksEntityEnvelope} envelope
             * @param {{ readonly server_revision: number }} result
             * @param {PrksSyncOperation} op
             * @param {(value: PrksRecord) => boolean} agrees
             * @param {(value: PrksRecord) => void} patch
             */
            async function patchEmbeddingEntity(kind, envelope, result, op, agrees, patch) {
                const plan = reconcileCore.planAck({
                    ackRevision: result.server_revision,
                    agrees: agrees(envelope.value),
                    observedOrder: readOrderOf(envelope),
                    operationOrder: operationOrderOf(op),
                });
                if (plan === 'unproven') return dropUnprovenEntity(kind, envelope.id);
                if (plan !== 'apply') return true;
                patch(envelope.value);
                const entityToken = currentEntityGeneration(kind, envelope.id) + 1;
                entityCoherence.set(entityKey(kind, envelope.id), entityToken);
                return cachePatchedEntity(kind, envelope.id, envelope.value, entityToken, envelope);
            }

            /* Work values held by REFERENCE inside other entity families -- today
             * the two Research Graph snapshots. The rows are not Work summaries:
             * they name the Work by a foreign key and often under a different
             * column, so the shape registry in `work-metadata-state.js` owns the
             * traversal and this only drives it.
             *
             * Patched rather than invalidated, for the same reason as the embedded
             * summaries: dropping a Graph snapshot would cost the user the whole
             * cached Graph for a one-field edit whose exact new value is known.
             * Each domain's generation advances BEFORE its snapshot is read, so a
             * GET that began earlier cannot publish its pre-acknowledgement body
             * afterwards. */
            /* An acknowledged SOURCE identity, patched into every cached
             * representation that carries source columns.
             *
             * All four columns are written TOGETHER, per row. A row that briefly
             * said `source_url = B` while `provider_id` still said A would be the
             * contradiction the aggregate exists to prevent, and "briefly" is not
             * a defence when a render can happen in between.
             */
            /** Patch ONLY the columns a row already carries.
             *
             * The acknowledgement states six: the four identity columns plus
             * `thumb_url` and `urldate`, which the write also rewrites. Different
             * cached representations carry different subsets -- a browse row has
             * `thumb_url` but no `urldate` -- and writing a column the server never
             * sends to that projection would make the row fail its own shape
             * validator, which discards the whole catalog. So the row's existing
             * keys decide what is patched.
             * @param {PrksRow} row
             * @param {Readonly<Record<string, unknown>>} source
             */
            function patchedWithSource(row, source) {
                const next = Object.assign({}, row);
                let touched = false;
                for (const column of Object.keys(source)) {
                    if (!Object.prototype.hasOwnProperty.call(row, column)) continue;
                    next[column] = source[column];
                    touched = true;
                }
                return touched ? next : null;
            }

            /**
             * A Work-Person role acknowledgement, applied to every acknowledged
             * representation that carries the relationship.
             *
             * The structured `linked_people` list is the source of truth on a row;
             * the flattened credit columns are DERIVED from it by the same helper
             * the overlay uses, so a patched row cannot disagree with itself about
             * who is credited.
             */
            /** The Work DETAIL entity's `roles[]`. The shape differs from a browse
             * row's `linked_people[]` -- whole Person rows keyed by `id`, because
             * the panel renders profile links from them -- and the patch lives in
             * `work-role-state.js` so the live editor's tab entity and this cache
             * cannot disagree about the same acknowledged link.
             * @param {PrksRow} row
             * @param {PrksWorkRoleAck} result
             * @returns {PrksRow | null}
             */
            function patchedDetailRoles(row, result) {
                return typeof root.prksPatchWorkDetailRoles === 'function'
                    ? root.prksPatchWorkDetailRoles(row, result) : null;
            }

            /**
             * @param {PrksRow | null} row
             * @param {PrksWorkRoleAck} result
             * @returns {PrksRow | null}
             */
            function patchedWithRole(row, result) {
                if (!row) return null;
                if (!Array.isArray(row.linked_people)) return patchedDetailRoles(row, result);
                const links = row.linked_people.filter(link => !(link &&
                    link.person_id === result.person_id && link.role_type === result.role_type));
                const previous = row.linked_people.find(link => link &&
                    link.person_id === result.person_id && link.role_type === result.role_type);
                if (result.present) {
                    const canonical = (previous && previous.canonical_name) ||
                        result.canonical_name || '';
                    links.push({
                        person_id: result.person_id, role_type: result.role_type,
                        order_index: Number.isSafeInteger(result.order_index) ? result.order_index
                            : (previous ? previous.order_index : null),
                        canonical_name: canonical,
                        first_name: (previous || result).first_name || '',
                        last_name: (previous || result).last_name || '',
                        credit_name: result.credit_name,
                        display_name: result.credit_name || canonical,
                    });
                    /* Re-sorted the way the server orders: existing placement
                     * first, a new link appended after everything. */
                    links.sort((a, b) => {
                        const ai = Number.isInteger(a.order_index) ? a.order_index : Infinity;
                        const bi = Number.isInteger(b.order_index) ? b.order_index : Infinity;
                        return ai - bi;
                    });
                }
                const flattened = typeof root.prksFlattenedWorkCredit === 'function'
                    ? root.prksFlattenedWorkCredit(links) : {};
                return Object.assign({}, row, { linked_people: links }, flattened);
            }

            /**
             * The Graph's Work-Person edge, patched in the cached snapshots.
             *
             * Only the `Author` role produces one, and only in the snapshot built
             * with people included -- both facts come from the builder, not from
             * the edge's name. A snapshot that does not hold the Work has no edge
             * to draw, and one that does not already hold the Person cannot gain
             * an exact node from an acknowledgement alone, so those are left for
             * the next read rather than drawn approximately.
             * @param {PrksRevisioned<PrksWorkRoleAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileGraphAuthorEdge(result, op) {
                if (result.role_type !== 'Author') return true;
                const kind = DOMAIN_RESEARCH_GRAPH_PEOPLE;
                const token = advanceDomainGeneration(kind);
                const cached = await requireStore().getEntity(kind, 'snapshot').catch(function () {
                    return undefined;
                });
                if (cached === undefined) return false;   // a FAILED read is not "nothing to do"
                if (cached === null) return true;         // no snapshot is nothing to patch
                const snapshot = cached.value;
                if (!snapshot || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges)) {
                    return true;
                }
                const source = 'person:' + result.person_id;
                const target = 'work:' + result.work_id;
                const edgeId = 'work_author:' + source + '>' + target;
                const hasWork = snapshot.nodes.some(n => n && n.id === target);
                const hasPerson = snapshot.nodes.some(n => n && n.id === source);
                const present = snapshot.edges.some(e => e && e.id === edgeId);
                if (!hasWork) return true;
                const plan = reconcileCore.planAck({
                    ackRevision: result.server_revision,
                    agrees: present === !!result.present,
                    observedOrder: readOrderOf(cached),
                    operationOrder: operationOrderOf(op),
                });
                if (plan === 'unproven') return dropUnprovenEntity(kind, 'snapshot');
                let edges = snapshot.edges;
                if (result.present && !present) {
                    if (!hasPerson) return true;          // no exact node to attach it to
                    edges = snapshot.edges.concat([{ id: edgeId, type: 'work_author',
                        source, target }]).sort((a, b) =>
                            a.type.localeCompare(b.type) || a.source.localeCompare(b.source) ||
                            a.target.localeCompare(b.target) || a.id.localeCompare(b.id));
                } else if (!result.present && present) {
                    edges = snapshot.edges.filter(e => !(e && e.id === edgeId));
                } else {
                    return true;
                }
                const next = Object.assign({}, snapshot, { edges,
                    meta: Object.assign({}, snapshot.meta, { edge_count: edges.length }) });
                const entityToken = currentEntityGeneration(kind, 'snapshot') + 1;
                entityCoherence.set(entityKey(kind, 'snapshot'), entityToken);
                return cachePatchedEntity(kind, 'snapshot', next, entityToken, cached);
            }

            /**
             * @param {PrksRevisioned<PrksWorkRoleAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileWorkRole(result, op) {
                if (!store || !await store.isAvailable()) return false;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const id = result.work_id;
                /* The relationship-state projection carries the base the NEXT edit
                 * is measured against. Left behind, a second change is created
                 * against a revision the server has already passed -- so the user
                 * conflicts with their own previous acknowledgement. */
                const kinds = ['work', 'work-people-state'];
                const tokens = kinds.map(function (kind) {
                    const token = currentEntityGeneration(kind, id) + 1;
                    entityCoherence.set(entityKey(kind, id), token);
                    return token;
                });
                const snapshots = await Promise.all(kinds.map(kind => store.getEntity(kind, id)));
                const work = snapshots[0] && snapshots[0].value;
                const state = snapshots[1] && snapshots[1].value;
                const scope = state && Array.isArray(state.scopes) ? state.scopes.find(entry => entry &&
                    entry.person_id === result.person_id && entry.role_type === result.role_type) : null;
                if (scope && superseded(result.server_revision, scope.revision)) {
                    return supersededRoleCopies(result, scope.present === true, snapshots[1] && snapshots[1].version);
                }
                /* The Work entity carries BOTH shapes: the browse-style
                 * `linked_people[]` and the detail's `roles[]`. Patch each that
                 * is present, so the panel and the cards cannot disagree. */
                /** @param {PrksRow} row */
                const withRole = row => {
                    const patched = patchedWithRole(row, result) || row;
                    return patchedDetailRoles(patched, result) || patched;
                };
                /** @param {PrksRow} row */
                const holdsRole = row => JSON.stringify(withRole(row)) === JSON.stringify(row);
                if (work) {
                    const plan = reconcileCore.planAck({
                        ackRevision: result.server_revision,
                        agrees: holdsRole(work),
                        observedOrder: readOrderOf(snapshots[0]),
                        operationOrder: operationOrderOf(op),
                    });
                    if (plan === 'unproven') {
                        if (!await dropUnprovenEntity('work', id)) return false;
                    } else if (plan === 'apply' &&
                        !await cachePatchedEntity('work', id, withRole(work), tokens[0], snapshots[0])) {
                        return false;
                    }
                }
                if (state && Array.isArray(state.scopes)) {
                    const scopes = state.scopes.filter(entry => entry !== scope);
                    scopes.push({ person_id: result.person_id, role_type: result.role_type,
                        revision: result.server_revision, present: !!result.present });
                    scopes.sort((a, b) => (a.person_id + a.role_type)
                        .localeCompare(b.person_id + b.role_type));
                    const next = Object.assign({}, state, { scopes });
                    if (!await cachePatchedEntity('work-people-state', id, next, tokens[1], snapshots[1])) {
                        return false;
                    }
                }
                /** @type {(row: unknown) => row is PrksRow} */
                const named = row => isRow(row) && row.id === id;
                /** @param {unknown} row */
                const rowHolds = row => !named(row) ||
                    JSON.stringify(patchedWithRole(row, result) || row) === JSON.stringify(row);
                for (const [domain, listKey] of Object.entries(FIELD_PROJECTION_LISTS)) {
                    if (!await patchProvenList(listKey, domain, result.server_revision, op,
                        rows => rows.every(rowHolds),
                        function (rows) {
                            if (!rows.some(named)) return null;
                            return rows.map(row => (named(row) ? patchedWithRole(row, result) || row : row));
                        })) return false;
                }
                for (const spec of SUMMARY_ENTITIES) {
                    if (typeof store.getEntitiesByKind !== 'function') continue;
                    advanceDomainGeneration(spec.domain);
                    const cached = await store.getEntitiesByKind(spec.kind)
                        .catch(function () { return null; });
                    // Nothing cached of this kind is nothing to reconcile; a FAILED
                    // read is not the same answer and must not retire the operation.
                    if (!Array.isArray(cached)) return false;
                    for (const row of cached) {
                        if (!row || !row.value) continue;
                        const summaries = spec.rows(row.value);
                        if (!isList(summaries) || !summaries.some(named)) continue;
                        if (!await patchEmbeddingEntity(spec.kind, row, result, op,
                            () => summaries.every(rowHolds),
                            function () {
                                summaries.forEach(function (summary, index) {
                                    if (named(summary)) summaries[index] = patchedWithRole(summary, result) || summary;
                                });
                            })) return false;
                    }
                }
                /* The Person's own cached detail lists the Works they are credited
                 * on, and that membership is exactly what just changed. The rows
                 * there are Work summaries, so the loop above already patched the
                 * ones this Work appears in -- what remains is the case where the
                 * Work is NOT in that list and now should be, or the reverse. That
                 * cannot be built from a role acknowledgement alone (the summary
                 * would have to be invented), so the Person is marked changed and
                 * re-read rather than guessed at. */
                markEntityChanged('person', result.person_id);
                if (!await reconcileGraphAuthorEdge(result, op)) return false;
                /* The remaining dependencies, through the ONE helper that owns what
                 * a role change stales -- Person Groups, and for an Author the
                 * cached Argument source authors. Those render a credit from
                 * projections the reference-shape registry does not cover, so the
                 * exact new value cannot be written into them and re-reading is the
                 * honest answer. Deliberately NOT the helper that also evicts the
                 * Work: this pass just patched it with the exact new links, and
                 * invalidating would throw that away. */
                markWorkRoleDependenciesChanged(result.role_type);
                return true;
            }

            /** A superseded role ACK patches nothing. Copies that disagree with
             * the newer link are dropped, and what the change stales is swept.
             * The state holds no credit, so a copy that holds the link is kept
             * only when it was read after the state was stored.
             * @param {PrksRevisioned<PrksWorkRoleAck>} result
             * @param {boolean} present the newer link's presence
             * @param {unknown} stateVersion the cache version of that state
             */
            async function supersededRoleCopies(result, present, stateVersion) {
                const id = result.work_id;
                /** @param {unknown} link */
                const ours = link => isRow(link) && String(link.person_id || link.id || '') === result.person_id &&
                    link.role_type === result.role_type;
                /** @param {PrksRecord} row @param {CopyEnvelope} held */
                const agrees = function (row, held) {
                    const links = Array.isArray(row.linked_people) ? row.linked_people
                        : (Array.isArray(row.roles) ? row.roles : null);
                    if (!links) return true;
                    if (links.some(ours) !== present) return false;
                    return !present || (isSafeInteger(held.readClock) && isSafeInteger(stateVersion) &&
                        held.readClock >= stateVersion);
                };
                if (!await dropWorkCopies(id, agrees)) return false;
                if (!result.changed) return true;
                markEntityChanged('person', result.person_id);
                if (result.role_type === 'Author') markResearchGraphPeopleChanged();
                markWorkRoleDependenciesChanged(result.role_type);
                return true;
            }

            /**
             * @param {PrksRevisioned<PrksPdfAnnotationAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePdfAnnotation(result, op) {
                if (!store || !await store.isAvailable()) return false;
                /* The lists compare with the snapshot, so they come first. */
                return await reconcileHighlightLists(result, op) && reconcileAnnotationSnapshot(result, op);
            }

            /** The kept lists of highlights that hold this one. The text of a moved
             * highlight is another one, which only the server can read.
             * @param {PrksRevisioned<PrksPdfAnnotationAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileHighlightLists(result, op) {
                const kept = await patchHighlightLists(result, op);
                if (!kept) return false;
                /* A list that this device does not keep yet can be on its way from before the change. */
                markHighlightsChanged(kept);
                return true;
            }

            /** The lists that are right now; null when a change was not written.
             * @param {PrksRevisioned<PrksPdfAnnotationAck>} result
             * @param {PrksSyncOperation} op
             * @returns {Promise<string[] | null>}
             */
            async function patchHighlightLists(result, op) {
                const fields = root.prksHighlightFields;
                const cache = requireStore();
                const revision = result.server_revision;
                if (typeof fields !== 'function' || typeof cache.getEntitiesByKind !== 'function' ||
                    !Number.isSafeInteger(revision)) return [];
                const id = String(result.annotation_id);
                const workId = String(result.work_id);
                /** @param {readonly PrksRow[]} rows */
                const held = rows => rows.find(row => row && row.id === id && row.work_id === workId);
                const lists = await cache.getEntitiesByKind('highlights').catch(function () { return null; });
                if (!Array.isArray(lists)) return null;
                const created = op.operation === 'CREATE_PDF_ANNOTATION' && !!fields(result.annotation);
                /* A stored list names no files, so only the list of another file is known to be right without a new highlight. */
                const right = lists.filter(list => !created || !list.value || !Array.isArray(list.value.highlights) ||
                    held(list.value.highlights) ||
                    (String(list.id).startsWith('work:') && String(list.id) !== 'work:' + workId));
                const kept = right.map(list => String(list.id));
                const holding = lists.filter(list => list.value && Array.isArray(list.value.highlights) &&
                    held(list.value.highlights));
                if (!holding.length) return kept;
                const snapshot = await cache.getEntity('work-annotations-snapshot', workId).catch(function () { return null; });
                const items = snapshot && snapshot.value && Array.isArray(snapshot.value.items) ? snapshot.value.items : [];
                const known = snapshot && reconcileCore.heldAnnotation(snapshot.value, id);
                if (known && reconcileCore.annotationAckSuperseded(known, result)) {
                    /* A newer change is known, and no list says which side of it its row is. */
                    return kept.filter(list => !holding.some(row => String(row.id) === list));
                }
                const was = items.map(fields).find(item => item && item.id === id);
                const now = reconcileCore.annotationAckPresent(result) ? fields(result.annotation) : null;
                const samePlace = !!was && !!now && was.place === now.place;
                /* The snapshot tells the place that a row had only when both show the same revision. */
                /** @param {PrksRow} row */
                const moved = row => !samePlace || !known || row.revision !== known.revision;
                let done = true;
                for (const list of holding) {
                    done = await patchProvenEntity('highlights', String(list.id), revision, op, function (value) {
                        const row = held(value.highlights);
                        return !!row && !!now && Number.isSafeInteger(row.revision) && Number(row.revision) >= revision;
                    }, function (value) {
                        if (!now) {
                            const rest = value.highlights.filter(row => row !== held(value.highlights));
                            return Object.assign({}, value, { highlights: rest, total: Math.max(rest.length, value.total - 1) });
                        }
                        const change = { comment: now.comment, color: now.color, meaning: now.meaning, revision };
                        return Object.assign({}, value, { highlights: value.highlights.map(row => (
                            row === held(value.highlights) ? Object.assign({}, row, change,
                                moved(row) ? { text: '', text_state: 'unread' } : null) : row)) });
                    }) && done;
                }
                return done ? kept : null;
            }

            /**
             * @param {PrksRevisioned<PrksPdfAnnotationAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileAnnotationSnapshot(result, op) {
                if (!store) return false;
                const id = result.work_id;
                const annotationId = result.annotation_id;
                if (!id || !annotationId || !Number.isSafeInteger(result.server_revision)) {
                    return false;
                }
                const kind = 'work-annotations-snapshot';
                const token = currentEntityGeneration(kind, id) + 1;
                entityCoherence.set(entityKey(kind, id), token);
                const envelope = await store.getEntity(kind, id);
                const snap = envelope && envelope.value;
                if (!snap || typeof snap !== 'object' || !Array.isArray(snap.items) ||
                    !Array.isArray(snap.annotations)) {
                    /* No coherent base cached — ACK still succeeds; next hydrate
                     * repopulates. Do not invent a partial snapshot. */
                    return true;
                }
                /* The set of another main file can hold the same id. */
                const target = op && op.payload && op.payload.asset_id;
                if (target && snap.file_path && String(snap.file_path).split('/')[3] !== target) return true;
                /* Shared ordering rule (#1425, #1074): an ACK older than what the
                 * snapshot holds for this annotation (its row or its tombstone)
                 * would undo another device's newer edit. An id the snapshot does
                 * not name is proven by the snapshot's read order; an unproven
                 * snapshot is dropped for re-hydration. */
                const present = reconcileCore.annotationAckPresent(result);
                const held = reconcileCore.heldAnnotation(snap, String(annotationId));
                if (held) {
                    if (reconcileCore.annotationAckSuperseded(held, result)) return true;
                } else {
                    const plan = reconcileCore.planAck({
                        ackRevision: result.server_revision,
                        agrees: !present,
                        observedOrder: readOrderOf(envelope),
                        operationOrder: operationOrderOf(op),
                    });
                    if (plan === 'unproven') {
                        /* The in-memory block ends with the page: a snapshot that
                         * could not be dropped keeps the operation queued. */
                        return dropUnprovenEntity(kind, id);
                    }
                    /* An absence that already agrees still records the DELETE's
                     * tombstone: without it a delayed CREATE or SET of this id
                     * would find nothing to supersede it and revive the row. */
                    if (plan !== 'apply' && !(plan === 'unchanged' && !present)) return true;
                }
                const setRevision = reconcileCore.annotationSetAfterAck(snap.canonical_annotation_set_revision, result);
                const nextSnap = Object.assign({}, snap, reconcileCore.applyAnnotationAck({
                    items: snap.items, annotations: snap.annotations, known_absent: snap.known_absent,
                }, result), setRevision === null ? {} : { canonical_annotation_set_revision: setRevision });
                if (!await cachePatchedEntity(kind, id, nextSnap, token, envelope)) {
                    return false;
                }
                return true;
            }

            /** One acknowledged source identity, under the shared ordering rule
             * (#1425, #1106). The `work-source-state` revision decides first: an
             * ACK older than it is superseded and NOTHING is patched -- not the
             * Work, not a browse row, not an embedded summary -- because every one
             * of them may already show the newer video. Otherwise each record that
             * carries source columns is patched only when it agrees or its read
             * predates the operation; a record that cannot be proven is dropped
             * for the next read to refetch, never overwritten with an older video.
             * The four identity columns are always written together, per row.
             * @param {PrksRevisioned<PrksWorkSourceAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileWorkSource(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.work_id;
                const source = result.source;
                if (!source || !reconcileCore.isRevision(result.server_revision)) return false;
                const operationOrder = operationOrderOf(op);
                /** @param {PrksRow} row */
                const agreesWith = row => Object.keys(source).every(column =>
                    !Object.prototype.hasOwnProperty.call(row, column) || row[column] === source[column]);
                /**
                 * @param {PrksRow} row
                 * @param {PrksEntityEnvelope | PrksListEnvelope | null} envelope
                 */
                const planFor = (row, envelope) => reconcileCore.planAck({
                    ackRevision: result.server_revision,
                    agrees: agreesWith(row),
                    observedOrder: readOrderOf(envelope),
                    operationOrder: operationOrder,
                });
                /* The source-state projection is the base the next edit is
                 * measured against: a revision WITH the source it belongs to, so
                 * the two are only ever written together. */
                const kinds = ['work', 'work-source-state'];
                const tokens = kinds.map(function (kind) {
                    const token = currentEntityGeneration(kind, id) + 1;
                    entityCoherence.set(entityKey(kind, id), token);
                    return token;
                });
                const snapshots = await Promise.all(kinds.map(kind => store.getEntity(kind, id)));
                const work = snapshots[0] && snapshots[0].value;
                const state = snapshots[1] && snapshots[1].value;
                if (state && reconcileCore.isRevision(state.revision) && reconcileCore.decideAck({
                    ackRevision: result.server_revision, heldRevision: state.revision,
                }) === 'superseded') {
                    /* No copy takes the older video; one that disagrees with the newer is dropped. */
                    return dropWorkCopies(id, row => Object.keys(source).every(column =>
                        !Object.prototype.hasOwnProperty.call(row, column) ||
                        !Object.prototype.hasOwnProperty.call(state, column) || row[column] === state[column]));
                }
                if (work) {
                    const plan = planFor(work, snapshots[0]);
                    if (plan === 'unproven') {
                        if (!await dropUnprovenEntity('work', id)) return false;
                    } else if (plan === 'apply') {
                        const patched = patchedWithSource(work, source);
                        if (patched && !await cachePatchedEntity('work', id, patched, tokens[0], snapshots[0])) {
                            return false;
                        }
                    }
                }
                if (state) {
                    const next = Object.assign({}, state, source, { revision: result.server_revision });
                    if (!await cachePatchedEntity('work-source-state', id, next, tokens[1], snapshots[1])) return false;
                }
                for (const [domain, listKey] of Object.entries(FIELD_PROJECTION_LISTS)) {
                    const token = advanceDomainGeneration(domain);
                    const cached = await store.getList(listKey).catch(function () { return null; });
                    if (!cached) continue;   // a missing snapshot is nothing to patch
                    const rows = cached.value;
                    if (!Array.isArray(rows)) return false;
                    const row = rows.find(r => r && r.id === id);
                    if (!row) continue;
                    const plan = planFor(row, cached);
                    if (plan === 'unproven') {
                        /* The domain token above already stops an in-flight GET
                         * republishing it; a snapshot that could not be dropped
                         * would still serve the old source offline. */
                        if (!await dropUnprovenList(listKey)) return false;
                        continue;
                    }
                    if (plan !== 'apply') continue;
                    const merged = rows.map(r => (r && r.id === id ? (patchedWithSource(r, source) || r) : r));
                    if (!await cachePatchedList(listKey, merged, domain, token, cached)) return false;
                }
                for (const spec of SUMMARY_ENTITIES) {
                    if (typeof store.getEntitiesByKind !== 'function') continue;
                    const token = advanceDomainGeneration(spec.domain);
                    const cached = await store.getEntitiesByKind(spec.kind)
                        .catch(function () { return null; });
                    if (!Array.isArray(cached)) return false;
                    for (const envelope of cached) {
                        if (!envelope || !envelope.value) continue;
                        const summaries = spec.rows(envelope.value);
                        if (!Array.isArray(summaries)) continue;
                        if (!summaries.some(summary => summary && summary.id === id)) continue;
                        const plans = summaries.filter(summary => summary && summary.id === id)
                            .map(summary => planFor(summary, envelope));
                        if (plans.includes('unproven')) {
                            if (!await dropUnprovenEntity(spec.kind, envelope.id)) return false;
                            continue;
                        }
                        if (!plans.includes('apply')) continue;
                        summaries.forEach(function (summary, index) {
                            if (!summary || summary.id !== id) return;
                            const patched = patchedWithSource(summary, source);
                            if (patched) summaries[index] = patched;
                        });
                        const entityToken = currentEntityGeneration(spec.kind, envelope.id) + 1;
                        entityCoherence.set(entityKey(spec.kind, envelope.id), entityToken);
                        if (!await cachePatchedEntity(spec.kind, envelope.id, envelope.value, entityToken, envelope)) {
                            return false;
                        }
                    }
                }
                return true;
            }

            /**
             * Patch one whole-document note into the cached Work.
             *
             * The ACK omits the body (`value_omitted`); the immutable operation
             * carries the text the server applied. Research Notes also fence Concept / Argument / Graph
             * projections because the server ran canonical markup processing --
             * this client does not parse the body to decide what those caches
             * contain.
             *
             * `changed` is not enough. A stale device that independently
             * wrote the same text the server already holds is ACKNOWLEDGED
             * with `changed=false` at a *newer* revision. That device's
             * Concept/Argument/Graph caches may still be derived from the
             * older body it observed. Fence when the body changed *or* the
             * canonical revision advanced past this operation's observed
             * base. A same-revision no-op (`changed=false` and
             * `server_revision === base_revision`) does not.
             * @param {PrksRevisioned<PrksWorkNoteAck>} result
             * @param {PrksSyncOperation} op
             * @param {'text_content' | 'private_notes'} field
             * @param {'research_note_revision' | 'private_note_revision'} revisionKey
             * @param {boolean} fenceResearch
             */
            async function reconcileWorkNoteBody(result, op, field, revisionKey, fenceResearch) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.work_id;
                if (!id || id !== op.entity_id) return false;
                const text = op.payload && typeof op.payload.text === 'string' ? op.payload.text : null;
                if (text === null) return false;
                if (!Number.isSafeInteger(result.server_revision) || result.server_revision < 0) {
                    return false;
                }
                const token = currentEntityGeneration('work', id) + 1;
                entityCoherence.set(entityKey('work', id), token);
                const snapshot = await store.getEntity('work', id);
                const work = snapshot && snapshot.value;
                const body = field === 'private_notes' ? (text || null) : text;
                /* A cached body is valid only with the revision it was read with:
                 * an ACK replaces both or neither. */
                const heldRevision = work && reconcileCore.isRevision(work[revisionKey])
                    ? Number(work[revisionKey]) : null;
                if (work && heldRevision === null) {
                    if (!await dropUnprovenEntity('work', id)) return false;
                } else if (work && heldRevision !== null && result.server_revision > heldRevision) {
                    const nextWork = Object.assign({}, work);
                    nextWork[field] = body;
                    nextWork[revisionKey] = result.server_revision;
                    if (fenceResearch && result.research_refs &&
                        typeof result.research_refs === 'object' &&
                        !Array.isArray(result.research_refs)) {
                        nextWork.research_refs = result.research_refs;
                    }
                    if (!await cachePatchedEntity('work', id, nextWork, token, snapshot)) return false;
                }
                const canonicalAdvanced =
                    isSafeInteger(op.base_revision) &&
                    result.server_revision > op.base_revision;
                if (fenceResearch && (result.changed || canonicalAdvanced)) {
                    markDomainChanged(DOMAIN_CONCEPTS, {
                        entityKinds: ['concept'], listKeys: [CONCEPTS_LIST_KEY],
                    });
                    markDomainChanged(DOMAIN_ARGUMENTS, {
                        entityKinds: ['argument'], listKeys: [ARGUMENTS_LIST_KEY],
                    });
                    markDomainChanged(DOMAIN_RESEARCH_GRAPH_CORE, {
                        entityKinds: [DOMAIN_RESEARCH_GRAPH_CORE], listKeys: [],
                    });
                    markDomainChanged(DOMAIN_RESEARCH_GRAPH_PEOPLE, {
                        entityKinds: [DOMAIN_RESEARCH_GRAPH_PEOPLE], listKeys: [],
                    });
                    markNoteMentionsChanged();
                }
                return true;
            }

            /**
             * @param {PrksRevisioned<PrksWorkNoteAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileWorkNote(result, op) {
                return reconcileWorkNoteBody(result, op, 'text_content',
                    'research_note_revision', true);
            }

            /**
             * @param {PrksRevisioned<PrksWorkNoteAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePrivateNote(result, op) {
                return reconcileWorkNoteBody(result, op, 'private_notes',
                    'private_note_revision', false);
            }

            /**
             * @param {PrksWorkFieldAck} result
             * @param {PrksSyncOperation} op
             * @returns {Promise<boolean>}
             */
            async function reconcileWorkReferences(result, op) {
                const kinds = root.PRKS_WORK_REFERENCE_KINDS || [];
                for (const kind of kinds) {
                    const patches = root.prksWorkReferencePatches(kind, result.field, result.value);
                    if (!patches.length) continue;   // this field reaches no row of this kind
                    const domain = REFERENCE_DOMAINS[kind] || kind;
                    const token = advanceDomainGeneration(domain);
                    const db = requireStore();
                    const cached = typeof db.getEntitiesByKind === 'function'
                        ? await db.getEntitiesByKind(kind).catch(function () { return null; })
                        : null;
                    // Nothing cached of this kind is nothing to reconcile; a
                    // FAILED read is not the same answer and must not retire the
                    // operation.
                    if (!Array.isArray(cached)) return false;
                    /**
                     * @param {PrksRecord} value
                     * @param {(patch: PrksWorkReferencePatch, rows: unknown[], item: PrksRow, index: number) => void} visit
                     */
                    const each = function (value, visit) {
                        for (const patch of patches) {
                            const rows = value[patch.path];
                            if (!isList(rows)) continue;
                            rows.forEach(function (item, index) {
                                if (!isRow(item) || item[patch.key] !== result.work_id) return;
                                if (patch.accepts && !patch.accepts(item)) return;
                                visit(patch, rows, item, index);
                            });
                        }
                    };
                    for (const row of cached) {
                        if (!row || !row.value) continue;
                        let named = false;
                        each(row.value, function () { named = true; });
                        if (!named) continue;
                        if (!await patchEmbeddingEntity(kind, row, result, op,
                            function (value) {
                                let holds = true;
                                each(value, function (patch, _rows, item) {
                                    if (item[patch.column] !== patch.value) holds = false;
                                });
                                return holds;
                            },
                            function (value) {
                                each(value, function (patch, rows, item, index) {
                                    rows[index] = Object.assign({}, item, { [patch.column]: patch.value });
                                });
                            })) return false;
                    }
                }
                return true;
            }

            /**
             * @param {PrksWorkFieldAck} result
             * @param {PrksSyncOperation} op
             * @returns {Promise<boolean>}
             */
            async function reconcileEmbeddedSummaries(result, op) {
                const fields = root.PRKS_WORK_SUMMARY_FIELDS || [];
                if (fields.indexOf(result.field) === -1) return true;
                for (const spec of SUMMARY_ENTITIES) {
                    if (!await reconcileSummaryKind(result, spec, op)) return false;
                }
                return result.field !== 'status' || forgetStatusCounts();
            }

            /** The Folder list counts Works by status. The acknowledgement names neither the
             * status from before nor the Folder, which another device can have changed, so all
             * counts go until the next read. The write also keeps out a read that another tab
             * began before, so it happens without counts too. */
            async function forgetStatusCounts() {
                const token = advanceDomainGeneration(DOMAIN_FOLDERS);
                const cached = await requireStore().getList(FOLDERS_LIST_KEY).catch(function () { return null; });
                if (!cached || !isRows(cached.value)) return dropUnprovenList(FOLDERS_LIST_KEY);
                return cachePatchedList(FOLDERS_LIST_KEY, cached.value.map(function (row) {
                    if (!row || row.status_counts === undefined) return row;
                    const next = Object.assign({}, row);
                    delete next.status_counts;
                    return next;
                }), DOMAIN_FOLDERS, token, cached);
            }

            /**
             * @param {PrksWorkFieldAck} result
             * @param {PrksSummarySpec} spec
             * @param {PrksSyncOperation} op
             */
            async function reconcileSummaryKind(result, spec, op) {
                const db = requireStore();
                if (typeof db.getEntitiesByKind !== 'function') return true;
                const token = advanceDomainGeneration(spec.domain);
                const cached = await db.getEntitiesByKind(spec.kind).catch(function () { return null; });
                // Nothing cached of this kind is nothing to reconcile, not a
                // failure -- and one field is never enough to invent a snapshot.
                if (!Array.isArray(cached)) return false;
                const value = root.prksWorkFieldToEntity(result.field, result.value);
                /** @type {(summary: unknown) => summary is PrksRow} */
                const named = summary => isRow(summary) && summary.id === result.work_id;
                for (const row of cached) {
                    if (!row || !row.value) continue;
                    const summaries = spec.rows(row.value);
                    if (!isList(summaries) || !summaries.some(named)) continue;
                    if (!await patchEmbeddingEntity(spec.kind, row, result, op,
                        () => summaries.every(summary => !named(summary) || summary[result.field] === value),
                        function () {
                            summaries.forEach(function (summary, index) {
                                if (named(summary)) summaries[index] = Object.assign({}, summary, { [result.field]: value });
                            });
                        })) return false;
                }
                return true;
            }

            /**
             * @param {PrksWorkFieldAck} result
             * @param {PrksSyncOperation} op
             * @returns {Promise<boolean>}
             */
            async function reconcileFieldProjections(result, op) {
                const projections = (root.PRKS_SYNCED_WORK_FIELD_PROJECTIONS || {})[result.field] || [];
                for (const domain of projections) {
                    const listKey = FIELD_PROJECTION_LISTS[domain];
                    // A declared projection we cannot address is a wiring error,
                    // and skipping it would leave that list serving a value the
                    // server no longer holds -- exactly the drift this reconciles.
                    if (!listKey) return false;
                    if (!await reconcileProjectionList(result, domain, listKey, op)) return false;
                }
                return true;
            }

            /**
             * @param {PrksWorkFieldAck} result
             * @param {string} domain
             * @param {string} listKey
             * @param {PrksSyncOperation} op
             */
            async function reconcileProjectionList(result, domain, listKey, op) {
                // The SAME derivation the overlay used, so the row does not visibly
                // change at acknowledgement.
                const patch = root.prksProjectionFieldPatch(domain, result.field, result.value);
                /** @param {PrksRow} row */
                const named = row => !!row && row.id === result.work_id;
                // No snapshot or no row is nothing to reconcile, not a failure:
                // one field is not enough to invent a catalog from, and the next
                // authoritative fetch carries the value anyway.
                return patchProvenList(listKey, domain, result.server_revision, op,
                    rows => !patch || rows.every(row => !named(row) ||
                        Object.keys(patch).every(column => row[column] === patch[column])),
                    rows => rows.map(row => (named(row) ? Object.assign({}, row, patch) : row)));
            }

            /** Reconcile an acknowledged open event into the cached Recent list.
             *
             * The domain generation is bumped BEFORE the read, so a GET /api/recent
             * that began earlier cannot publish its pre-acknowledgement body over
             * this. The domain is deliberately NOT blocked: this publishes a
             * known-good value rather than invalidating one, and blocking would
             * make Recent unavailable offline for no reason.
             *
             * A missing Recent snapshot is success, not failure: there is nothing
             * to reconcile, and one open event is not enough to invent a Recent
             * page from. The next authoritative fetch carries the right state.
             *
             * The ACK carries no revision. The row is written only into a list
             * read before the operation (#1425). A later list that already shows
             * this open or a later one is kept. Any other later list may hold a
             * newer title or no row because the Work was deleted, so it is
             * dropped for the next read.
             * @param {PrksRecentOpenAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileRecentOpen(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const token = advanceDomainGeneration(DOMAIN_RECENT);
                const cached = await store.getList(RECENT_LIST_KEY).catch(function () { return null; });
                if (!cached) return true;
                const rows = cached.value;
                if (!isRows(rows) ||
                    (typeof root.prksIsRecentIndexShape === 'function' && !root.prksIsRecentIndexShape(rows))) {
                    return false;
                }
                if (!result.recent_item) {
                    return !rows.some(row => row && row.id === result.work_id) ||
                        dropUnprovenList(RECENT_LIST_KEY);
                }
                if (!reconcileCore.readBefore(readOrderOf(cached), operationOrderOf(op))) {
                    return (typeof root.prksRecentShowsOpen === 'function' &&
                        root.prksRecentShowsOpen(rows, result)) || dropUnprovenList(RECENT_LIST_KEY);
                }
                const merged = typeof root.prksMergeRecentOpen === 'function'
                    ? root.prksMergeRecentOpen(rows, result) : null;
                if (!merged) return false;
                /* The merge upserts a row the server answered just now, and a list
                 * has one read order. Its newest row decides: an older order would
                 * let a delayed ACK prove itself against that fresh row. Older
                 * rows judged too new are only dropped by a later ACK, never
                 * overwritten. A merge that trimmed the row keeps the old order. */
                const upserted = Array.isArray(merged) &&
                    merged.some(row => row && row.id === result.work_id);
                return cacheListForDomain(RECENT_LIST_KEY, merged, DOMAIN_RECENT, token,
                    upserted ? await readWatermark() : readOrderOf(cached), undefined, cached);
            }

            /** The catalogue row as for any created record (`placeCreatedRow`).
             * A held detail was read from the server after the create, so its
             * field revisions are at least the ACK's and it is kept.
             * @param {PrksPersonAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedPerson(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const person = result && result.person;
                if (!isRecordOf(person, result.person_id)) return false;
                // A name that two People have opens neither of them.
                markNoteMentionsChanged();
                const cached = await store.getList(PEOPLE_LIST_KEY).catch(function () { return null; });
                const rows = cached && isRows(cached.value)
                    ? observeList(cached.value, cached) : null;
                if (rows && typeof root.prksIsPeopleIndexShape === 'function' &&
                    !root.prksIsPeopleIndexShape(rows)) return false;
                if (!await placeCreatedRow(rows, person, result, op, PEOPLE_LIST_KEY, DOMAIN_PEOPLE, function (current) {
                    const merged = typeof root.prksMergeCreatedPerson === 'function'
                        ? root.prksMergeCreatedPerson(current, result) : null;
                    if (!merged) return false;
                    const token = advanceDomainGeneration(DOMAIN_PEOPLE);
                    return cachePatchedList(PEOPLE_LIST_KEY, merged, DOMAIN_PEOPLE, token, cached);
                })) return false;
                /* A later catalogue without the Person may have seen it deleted. */
                if (rows && !rows.some(row => row && row.id === person.id) &&
                    !createdRowProven(rows, result, op)) return true;
                const detail = Object.assign({}, person, { field_revisions: result.field_revisions });
                if (typeof root.prksIsPersonShape === 'function' &&
                    !root.prksIsPersonShape(detail, result.person_id)) {
                    return true;
                }
                const entityToken = currentEntityGeneration('person', result.person_id) + 1;
                entityCoherence.set(entityKey('person', result.person_id), entityToken);
                const order = await readWatermark();
                return mergeEntityIfCurrent('person', result.person_id,
                    held => (held ? null : detail), entityToken, order);
            }

            /**
             * A Person profile field the server has applied.
             *
             * The value comes from the OPERATION, not the answer: the
             * acknowledgement deliberately omits it (no profile field has a length
             * bound, and a result the client cannot durably store is read as a
             * failed sync and retried forever). The client already holds the
             * authoritative copy in its own immutable payload.
             *
             * Snapshots that hold the value are PATCHED; read models that merely
             * display the Person's NAME are invalidated instead. The difference is
             * not laziness: a credit line, a Graph label and a cached Argument
             * source embed the name in rows keyed by Work, so there is no precise
             * patch to make -- and this only ever runs while connected, which is
             * exactly when a refetch is affordable. The ordinary PATCH boundary
             * draws the same line for the same reason.
             * @param {PrksRevisioned<PrksPersonAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePersonField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.person_id;
                const field = result.field;
                let value = String((op && op.payload && op.payload.value) || '');
                if (!root.prksIsSupportedPersonField || !root.prksIsSupportedPersonField(field)) {
                    return false;
                }
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                let ackRevision = result.server_revision;
                /* The detail carries each field's revision with its value, so the
                 * two are patched together or not at all (#1640). */
                const token = currentEntityGeneration('person', id) + 1;
                entityCoherence.set(entityKey('person', id), token);
                const snapshot = await store.getEntity('person', id).catch(function () { return null; });
                const person = snapshot && snapshot.value;
                const revisions = person && typeof root.prksPersonFieldRevisions === 'function'
                    ? root.prksPersonFieldRevisions(person) : null;
                if (person && (!revisions || person.id !== id)) {
                    if (!await dropUnprovenEntity('person', id)) return false;
                } else if (person && revisions && superseded(ackRevision, revisions[field])) {
                    /* Copies that predate the operation take the newer pair
                     * the detail holds, never the older ACK value. */
                    value = String(person[field] == null ? '' : person[field]);
                    ackRevision = revisions[field];
                } else if (person && revisions) {
                    const next = Object.assign({}, root.prksWithPersonField(person, field, value), {
                        field_revisions: Object.assign({}, revisions, { [field]: ackRevision }),
                    });
                    if (!await cachePatchedEntity('person', id, next, token, snapshot)) return false;
                }
                if (!await patchProvenList(PEOPLE_LIST_KEY, DOMAIN_PEOPLE, ackRevision, op,
                    rows => rows.every(row => !row || row.id !== id || row[field] === value),
                    function (rows) {
                        if (typeof root.prksIsPeopleIndexShape === 'function' &&
                            !root.prksIsPeopleIndexShape(rows)) return UNSTATED_PATCH;
                        if (!rows.some(row => row && row.id === id)) return null;
                        return rows.map(row => (row && row.id === id ? root.prksWithPersonField(row, field, value) : row));
                    })) return false;
                /* A cached Group detail embeds WHOLE People index rows, so ANY
                 * profile field stales it -- this reconciler patches the People
                 * index itself, but not the copies of those rows held inside
                 * Group snapshots. Ungated for that reason, unlike the rest. */
                markPersonGroupsChanged();
                const displayed = root.PRKS_PERSON_DISPLAY_FIELDS || [];
                if (displayed.indexOf(field) !== -1) {
                    markNoteMentionsChanged();
                    markResearchGraphPeopleChanged();
                    markArgumentsChanged();
                    markWorksBrowseChanged();
                    markRecentChanged();
                    markRecentlyAddedChanged();
                    markFoldersChanged();
                    markHighlightsChanged();
                }
                return true;
            }

            /**
             * A portrait the server stored or took away. The answer has no
             * field revisions, and the change moved the one of `image_url`, so
             * the detail is read again and only the list row is patched, over a
             * list read before the change was sent.
             * @param {{ readonly id: string, readonly image_url?: string | null, readonly portrait?: string | null }} person
             * @param {PrksServerRead | null} [sent] prksOfflineReadMark() taken before the request
             */
            async function reconcilePersonPortrait(person, sent) {
                if (!store || !await store.isAvailable()) return false;
                const cached = await store.getList(PEOPLE_LIST_KEY).catch(function () { return null; });
                if (cached && isRows(cached.value)) {
                    const token = advanceDomainGeneration(DOMAIN_PEOPLE);
                    const cutoff = sent ? sent.cacheStart : null;
                    const before = isSafeInteger(cached.readClock) && isSafeInteger(cutoff) && cached.readClock < cutoff;
                    const held = cached.value.find(row => row && row.id === person.id);
                    const shown = !!held && held.image_url === person.image_url && held.portrait === person.portrait;
                    const rows = cached.value.map(row => (row && row.id === person.id
                        ? Object.assign({}, row, { image_url: person.image_url, portrait: person.portrait }) : row));
                    if (held && !before && !shown) {
                        if (!await dropUnprovenList(PEOPLE_LIST_KEY)) return false;
                    } else if (!await cachePatchedList(PEOPLE_LIST_KEY, rows, DOMAIN_PEOPLE, token, cached)) return false;
                }
                markPersonGroupsChanged();
                return dropStaleEntities([['person', person.id]]);
            }

            /**
             * A Person the server has removed.
             *
             * The People index this device holds is PATCHED, and the Person's own
             * snapshot dropped -- there is nothing left to show on it. Group member
             * lists and the group catalogue's counts are staled: a Person appears
             * inside whole People rows embedded in a cached Group detail, and there
             * is no precise patch for a row that is no longer there.
             * @param {{ readonly person_id: string }} result
             */
            async function reconcileDeletedPerson(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.person_id;
                const cached = await store.getList(PEOPLE_LIST_KEY)
                    .catch(function () { return null; });
                const rows = cached && isRows(cached.value) ? cached.value : null;
                if (rows) {
                    const token = advanceDomainGeneration(DOMAIN_PEOPLE);
                    const remaining = rows.filter(row => row && row.id !== id);
                    if (!await cachePatchedList(PEOPLE_LIST_KEY, remaining,
                        DOMAIN_PEOPLE, token, cached)) return false;
                }
                const dropped = await dropStaleEntities([['person', id],
                    ['person-group-memberships', id]]);
                markPersonGroupsChanged();
                /* The name is gone from every read model that merely displayed it.
                 * Those rows are keyed by Work, so there is no precise patch -- and
                 * a deletable Person is credited on nothing, so in practice this
                 * only stales the Graph's people layer. */
                markResearchGraphPeopleChanged();
                markNoteMentionsChanged();
                return dropped;
            }

            /**
             * A Person merged into another: the online merge, or a PERSON_MERGED
             * refusal. The source is gone as a deleted Person is. The target took
             * its credits, groups and names, so its snapshots are dropped, with
             * every list that shows a credit. Every cached Work, its people state
             * and every Group's membership state go too: no cached record names
             * every Work the source credits or every Group it was in.
             * @param {PrksMergeRepair} result
             * @returns {Promise<boolean>}
             */
            async function reconcileMergedPerson(result) {
                const source = result && result.person_id;
                const target = result && result.target_person_id;
                if (!source || !target) return false;
                // Before any await, as reconcileMergedWork: nothing either Person
                // or any Work showed is served until it is dropped and read again.
                const swept = sweepWorkDomains();
                markProjectsChanged();
                markProjectReferencesChanged();
                [source, target].forEach(function (id) {
                    PERSON_MERGE_KINDS.forEach(function (kind) { fenceEntity(kind, id); });
                });
                const kinds = PERSON_MERGE_SWEPT_KINDS;
                kinds.forEach(fenceKind);
                if (!store || !await store.isAvailable()) return false;
                const gone = await reconcileDeletedPerson({ person_id: source });
                const kept = await dropStaleEntities([['person', target],
                    ['person-group-memberships', target]]);
                const works = await dropStaleKinds(kinds);
                return await swept && gone && kept && works;
            }

            /* ---- Folders ------------------------------------------------------ */

            async function cachedFolderRows() {
                const cached = await requireStore().getList(FOLDERS_LIST_KEY)
                    .catch(function () { return null; });
                if (!cached) return null;
                return isRows(cached.value) ? observeList(cached.value, cached) : null;
            }

            /** `from` is the cached rows `rows` was derived from: the write keeps
             * their read order, since a patch from an ACK does not make the other
             * rows newer, and a later ACK proves its order from that read.
             * @param {unknown[]} rows
             * @param {unknown} from
             */
            async function writeFolderRows(rows, from) {
                const token = advanceDomainGeneration(DOMAIN_FOLDERS);
                return cacheListForDomain(FOLDERS_LIST_KEY, rows, DOMAIN_FOLDERS, token,
                    reconcileCore.observedOrder(from), undefined, listBasis(from));
            }

            /**
             * A Folder the server has accepted.
             *
             * The acknowledgement carries the stored row, so the hierarchy is
             * PATCHED rather than dropped -- the Folder Library is PRKS's home
             * route, and discarding it would land an offline launch on an empty
             * library.
             * @param {PrksFolderAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedFolder(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const folder = result && result.folder;
                if (!isRecordOf(folder, result.folder_id)) return false;
                const rows = await cachedFolderRows();
                if (!await placeCreatedRow(rows, folder, result, op, FOLDERS_LIST_KEY, DOMAIN_FOLDERS,
                    current => writeFolderRows(current.concat([folder]), current))) return false;
                const newState = root.prksNewFolderState;
                if (result.changed && typeof newState === 'function') {
                    if (!await patchEntity('folder-state', folder.id,
                        held => (seededState(held, folder.id, 'prksIsFolderStateShape')
                            ? null : newState(folder.id)))) return false;
                }
                return true;
            }

            /** The cached details of the parent and the subfolders also show this Folder's name and look.
             * @param {string} id
             * @param {string} field
             * @param {string} value
             * @param {number} ackRevision
             * @param {PrksSyncOperation} op
             */
            async function patchFolderInRelatives(id, field, value, ackRevision, op) {
                const db = requireStore();
                if (typeof db.getEntitiesByKind !== 'function') return true;
                const cached = await db.getEntitiesByKind('folder').catch(function () { return null; });
                if (!cached) return false;
                /** @param {unknown} row */
                const isStale = row => isRow(row) && row.id === id && row[field] !== value;
                /** @param {unknown} row */
                const named = row => (isStale(row) ? Object.assign({}, row, { [field]: value }) : row);
                /** @param {PrksRecord} folder */
                const agrees = folder => !isStale(folder.parent) &&
                    !(Array.isArray(folder.children) && folder.children.some(isStale));
                for (const row of cached) {
                    const folder = row && row.value;
                    if (!isRow(folder) || typeof folder.id !== 'string' || agrees(folder)) continue;
                    if (!await patchProvenEntity('folder', folder.id, ackRevision, op, agrees,
                        function (held) {
                            const next = Object.assign({}, held, { parent: named(held.parent) });
                            if (Array.isArray(held.children)) next.children = held.children.map(named);
                            return next;
                        })) return false;
                }
                return true;
            }

            /** One Folder field the server has applied.
             * @param {PrksRevisioned<PrksFolderAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileFolderField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.folder_id;
                const field = result.field;
                if (!root.prksIsSupportedFolderField ||
                    !root.prksIsSupportedFolderField(field)) return false;
                const raw = String((op && op.payload && op.payload.value) || '');
                /* All Folder text fields use backend/domain/organization/folder_rules.py canonical_wire:
                 * Python str.strip() semantics, and the empty title placeholder.
                 * Applying this on ACK keeps cached list and detail rows consistent
                 * with the server (including the Reminders recovery base). */
                if (field !== 'parent_id' &&
                    typeof root.prksCanonicalFolderFieldValue !== 'function') return false;
                const value = field === 'parent_id' ? (raw || null)
                    : root.prksCanonicalFolderFieldValue(field, raw);
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* Shared ordering rule (#1425, #1081): the field's revision in
                 * folder-state decides first. An older ACK touches nothing -- not
                 * the hierarchy row, the detail, or member Works. */
                const stateEnvelope = await store.getEntity('folder-state', id).catch(function () { return null; });
                const held = stateEnvelope && stateEnvelope.value && stateEnvelope.value.fields &&
                    stateEnvelope.value.fields[field];
                /** Works that embed the title, named by the answer. */
                const dropTitleCopies = async function () {
                    const members = Array.isArray(result.member_work_ids)
                        ? result.member_work_ids : [];
                    const dropped = await dropStaleEntities(members.map(workId => ['work', workId]));
                    if (members.length) {
                        markWorksBrowseChanged();
                        markRecentChanged();
                        markRecentlyAddedChanged();
                    }
                    return dropped;
                };
                if (held && superseded(ackRevision, held.revision)) {
                    return await dropBodyOlderThanState('folder-state', 'folder', id, [], [FOLDERS_LIST_KEY]) &&
                        (field !== 'title' || dropTitleCopies());
                }
                if (!await patchEntity('folder-state', id, function (state) {
                    if (typeof root.prksIsFolderStateShape === 'function' &&
                        !root.prksIsFolderStateShape(state, id)) return null;
                    const entry = state.fields[field];
                    if (!entry || superseded(ackRevision, entry.revision)) return null;
                    const next = Object.assign({}, state,
                        { fields: Object.assign({}, state.fields) });
                    next.fields[field] = { revision: ackRevision };
                    return next;
                })) return false;
                /** @param {PrksRow} row */
                const sameValue = row => (field === 'parent_id' ? (row[field] || null) : row[field]) === value;
                if (!await patchProvenList(FOLDERS_LIST_KEY, DOMAIN_FOLDERS, ackRevision, op,
                    rows => rows.every(row => !row || row.id !== id || sameValue(row)),
                    function (rows) {
                        if (!rows.some(row => row && row.id === id)) return null;
                        return rows.map(function (row) {
                            if (!row || row.id !== id) return row;
                            const next = Object.assign({}, row);
                            next[field] = value;
                            return next;
                        });
                    })) return false;
                if (field === 'parent_id') {
                    /* The cached detail carries a `parent` OBJECT this
                     * acknowledgement does not name. */
                    if (!await dropStaleEntity('folder', id)) return false;
                } else {
                    if (!await patchProvenEntity('folder', id, ackRevision, op,
                        folder => folder.id === id && sameValue(folder),
                        function (folder) {
                            if (!folder || folder.id !== id) return null;
                            const next = Object.assign({}, folder);
                            next[field] = value;
                            return next;
                        })) return false;
                }
                if (root.PRKS_FOLDER_SUMMARY_FIELDS?.includes(field) &&
                    !await patchFolderInRelatives(id, field, String(value), ackRevision, op)) return false;
                /* A cached Work detail embeds `folder_title`, and so does every
                 * card that names a file's folder. The answer NAMES the members
                 * rather than making this device guess, so exactly those Works
                 * are staled and the rest of the cache is untouched. */
                return field !== 'title' || dropTitleCopies();
            }

            /** Which folder a Work is in, as the server now has it.
             * @param {PrksRevisioned<PrksWorkFolderAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileWorkFolder(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const workId = result.work_id;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                /* Shared ordering rule (#1425, #1081): the filing revision decides
                 * first, and an older ACK patches nothing. A list read before the
                 * newer filing was stored may predate this one too. */
                const stateEnvelope = await store.getEntity('work-folder-state', workId).catch(function () { return null; });
                const newer = stateEnvelope && stateEnvelope.value;
                if (newer && superseded(result.server_revision, newer.revision)) {
                    if (!await dropDisagreeingWork(workId,
                        work => (work.folder_id || null) === (newer.folder_id || null))) return false;
                    if (!result.changed) return true;
                    markFoldersChanged();
                    markRecentlyAddedChanged();
                    markHighlightsChanged();
                    return true;
                }
                if (!await patchEntity('work-folder-state', workId, function (state) {
                    if (typeof root.prksIsWorkFolderStateShape === 'function' &&
                        !root.prksIsWorkFolderStateShape(state, workId)) return null;
                    if (superseded(result.server_revision, state.revision)) return null;
                    return Object.assign({}, state, { folder_id: result.folder_id,
                        revision: result.server_revision });
                })) return false;
                /* The Work's own snapshot and its cards carry the folder's TITLE,
                 * and the acknowledgement states it exactly -- so they are patched
                 * rather than dropped, when the snapshot provably predates it. */
                if (!await patchProvenEntity('work', workId, result.server_revision, op,
                    work => (work.folder_id || null) === (result.folder_id || null) &&
                        (work.folder_title || '') === (result.folder_title || ''),
                    function (work) {
                        if (!work || work.id !== workId) return null;
                        return Object.assign({}, work, {
                            folder_id: result.folder_id || null,
                            folder_title: result.folder_title || '',
                        });
                    })) return false;
                if (!result.changed) return true;
                /* Both folders' contents changed, and this device does not know
                 * which folder the Work left -- the answer names only where it
                 * landed -- so the hierarchy's counts are what go stale.
                 *
                 * Among the browse projections ONLY Recently added carries
                 * `folder_id`: it filters locally over the folder title, while
                 * Progress and File types never render a folder at all. Staling
                 * those two would cost the user their offline browse pages for a
                 * value neither of them shows. */
                markFoldersChanged();
                markRecentlyAddedChanged();
                markHighlightsChanged();
                return true;
            }

            /** A Folder the server has removed. It was empty, so nothing moved.
             * @param {PrksFolderAck} result
             */
            async function reconcileDeletedFolder(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.folder_id;
                const rows = await cachedFolderRows();
                if (rows) {
                    if (!await writeFolderRows(rows.filter(row => row && row.id !== id), rows)) {
                        return false;
                    }
                }
                return dropStaleEntities([['folder', id], ['folder-state', id]]);
            }

            /* ---- Positions ---------------------------------------------------- */

            async function cachedPositionRows() {
                const cached = await requireStore().getList(POSITIONS_LIST_KEY)
                    .catch(function () { return null; });
                return cached && isRows(cached.value)
                    ? observeList(cached.value, cached) : null;
            }

            /** `from` as for writeFolderRows.
             * @param {unknown[]} rows
             * @param {unknown} from
             */
            async function writePositionRows(rows, from) {
                const token = advanceDomainGeneration(DOMAIN_POSITIONS);
                return cacheListForDomain(POSITIONS_LIST_KEY, rows, DOMAIN_POSITIONS, token,
                    reconcileCore.observedOrder(from), undefined, listBasis(from));
            }

            /**
             * @param {PrksRow} a
             * @param {PrksRow} b
             */
            function byName(a, b) {
                return root.prksCompareNames(a.name, b.name);
            }

            /** A node already IN a cached Graph snapshot, relabelled in place
             * under the shared ordering rule. `record_id` is the record's own id
             * (a node's `id` is namespaced, as `position:<id>`). Nothing is ever
             * synthesized: a record the snapshot does not contain is one the
             * server did not put there.
             * @param {string} type
             * @param {string} recordId
             * @param {unknown} name
             * @param {number} ackRevision
             * @param {PrksSyncOperation} op
             * @param {readonly string[]} kinds
             */
            async function patchGraphLabel(type, recordId, name, ackRevision, op, kinds) {
                /** @param {PrksGraphNode | null} node */
                const ours = node => node && node.type === type && node.record_id === recordId;
                let patched = true;
                for (let i = 0; i < kinds.length; i += 1) {
                    if (!await patchProvenEntity(kinds[i], 'snapshot', ackRevision, op,
                        snapshot => !Array.isArray(snapshot.nodes) ||
                            snapshot.nodes.every(node => !ours(node) || node.label === name),
                        function (snapshot) {
                            if (!snapshot || !Array.isArray(snapshot.nodes)) return null;
                            if (!snapshot.nodes.some(node => ours(node) && node.label !== name)) return null;
                            return Object.assign({}, snapshot, { nodes: snapshot.nodes.map(node =>
                                (ours(node) ? Object.assign({}, node, { label: name }) : node)) });
                        })) patched = false;
                }
                return patched;
            }

            /** A valid state already cached was read from the server after the
             * creation, so it is at least as new as the seed and is kept: a replay
             * after a newer read MUST NOT reset its revisions.
             * @param {unknown} held
             * @param {string} id
             * @param {PrksStateShapeName} shape
             */
            function seededState(held, id, shape) {
                return typeof root[shape] === 'function' && root[shape](held, id);
            }

            /** A Position the server has accepted.
             * @param {PrksPositionAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedPosition(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const position = result && result.position;
                if (!isRecordOf(position, result.position_id)) return false;
                const rows = await cachedPositionRows();
                if (!await placeCreatedRow(rows, position, result, op, POSITIONS_LIST_KEY,
                    DOMAIN_POSITIONS, current => writePositionRows(
                        current.concat([position]).sort(byName), current))) return false;
                const newState = root.prksNewPositionState;
                if (result.changed && typeof newState === 'function') {
                    if (!await patchEntity('position-state', position.id,
                        held => (seededState(held, position.id, 'prksIsPositionStateShape')
                            ? null : newState(position.id)))) return false;
                }
                if (result.changed && !await seedEditBase('position-edit-base', position,
                    root.PRKS_POSITION_FIELDS)) return false;
                /* A brand-new Position is in NO cached Graph snapshot -- the server
                 * computed those before it existed -- and must not be invented into
                 * one. The snapshots go stale instead. */
                if (result.changed) markResearchGraphCoreChanged();
                return true;
            }

            /** One step of a Research Project acknowledgement on one cached
             * record. `plan` (project-state.js) orders the acknowledgement
             * against the record: it is told whether the record was read before
             * the operation was queued.
             * @param {string} kind
             * @param {string} id
             * @param {PrksSyncOperation} op
             * @param {(held: unknown, readFirst: boolean) => PrksProjectAckPlan} plan
             * @returns {Promise<{ ok: boolean, plan: PrksProjectAckPlan }>}
             */
            async function planProjectRecord(kind, id, op, plan) {
                const token = currentEntityGeneration(kind, id) + 1;
                entityCoherence.set(entityKey(kind, id), token);
                const snapshot = await requireStore().getEntity(kind, id).catch(function () { return null; });
                const held = snapshot && snapshot.value ? snapshot.value : null;
                const order = operationOrderOf(op);
                const step = plan(held, reconcileCore.readBefore(readOrderOf(snapshot), order));
                if (step.action === 'drop') return { ok: await dropUnprovenEntity(kind, id), plan: step };
                if (step.action !== 'write') return { ok: true, plan: step };
                if (step.value === null) return { ok: await dropStaleEntity(kind, id), plan: step };
                /* A record made from its creation holds nothing committed after it. */
                return { ok: await cachePatchedEntity(kind, id, step.value, token, held ? snapshot : { readOrder: order }),
                    plan: step };
            }

            /** A Research Project operation the server has applied: the cached
             * Project and the cached Projects list.
             * @param {PrksAckBase} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileProjectOperation(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const planDetail = root.prksPlanProjectAcknowledgement;
                const planIndex = root.prksPlanProjectIndexAcknowledgement;
                const isDetail = root.prksIsProjectDetailShape;
                if (!root.prksProjectIdOfOperation || !planDetail || !planIndex || !isDetail ||
                    !root.PRKS_PROJECT_INDEX_KIND || !root.PRKS_PROJECT_INDEX_ID) return false;
                const projectId = root.prksProjectIdOfOperation(op);
                if (projectId === null) return true;
                const detail = await planProjectRecord('project', projectId, op,
                    (held, readFirst) => planDetail(isDetail(held, projectId) ? held : null, op, result, readFirst));
                if (!detail.ok) return false;
                const index = await planProjectRecord(root.PRKS_PROJECT_INDEX_KIND, root.PRKS_PROJECT_INDEX_ID, op,
                    (held, readFirst) => planIndex(held, op, result, readFirst, detail.plan));
                if (!index.ok) return false;
                if ((root.prksProjectReferenceChanges || []).indexOf(op.operation) !== -1) markProjectReferencesChanged();
                if ((root.prksProjectGraphChanges || []).indexOf(op.operation) !== -1) markProjectGraphChanged();
                // The links of a Project say whose highlights its list holds.
                if (/^(CREATE|MOVE|DELETE)_PROJECT_LINK$|^DELETE_PROJECT_QUESTION$/.test(op.operation)) markHighlightsChanged();
                fenceProjectsLinkingInto(projectId, op);
                return true;
            }

            /** Other Projects link questions of `projectId`. No scan of the cache
             * finds a read of one that is on its way, so the whole kind is
             * fenced; the copy this acknowledgement proved stays. A deletion
             * also changes link counts in the list.
             * @param {string} projectId
             * @param {PrksSyncOperation} op
             */
            function fenceProjectsLinkingInto(projectId, op) {
                if (typeof root.prksChangesLinkedProjectQuestions !== 'function' ||
                    !root.prksChangesLinkedProjectQuestions(op)) return;
                const deletes = op.operation === 'DELETE_PROJECT' || op.operation === 'DELETE_PROJECT_QUESTION';
                markDomainChanged(DOMAIN_PROJECTS, deletes
                    ? { entityKinds: ['project', String(root.PRKS_PROJECT_INDEX_KIND)] }
                    : { entityKinds: ['project'], keepEntities: [projectId] });
            }

            /** One Position field the server has applied.
             * @param {PrksRevisioned<PrksPositionAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePositionField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.position_id;
                const field = result.field;
                if (!root.prksIsSupportedPositionField ||
                    !root.prksIsSupportedPositionField(field)) return false;
                if (typeof root.prksCanonicalPositionFieldValue !== 'function') return false;
                /* The server stores the canonical text, so the row, the detail and
                 * the Graph label take it, not the payload. */
                const value = root.prksCanonicalPositionFieldValue(field,
                    String((op && op.payload && op.payload.value) || ''));
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* The edit base moves along this device's own write even when a
                 * newer read holds the field: left at the write's base, the next
                 * Save would conflict with this write. */
                const moveEditBase = () => patchEditBase('position-edit-base', id, field, value, op, ackRevision);
                /* Shared ordering rule (#1425): the field's revision in
                 * position-state decides first, and an older ACK patches nothing.
                 * Its rename still happened, so what embeds the name is swept: a
                 * replay in another tab knows nothing of earlier attempts. */
                if (superseded(ackRevision, await heldRevision('position-state', id,
                    state => state.fields && state.fields[field]))) {
                    const renamed = field === 'name' && result.changed;
                    if (renamed) markArgumentsChanged();
                    return await moveEditBase() && dropBodyOlderThanState('position-state', 'position', id,
                        renamed ? GRAPH_SNAPSHOTS : [], [POSITIONS_LIST_KEY]);
                }
                if (!await patchEntity('position-state', id, function (state) {
                    if (typeof root.prksIsPositionStateShape === 'function' &&
                        !root.prksIsPositionStateShape(state, id)) return null;
                    const entry = state.fields[field];
                    if (!entry || superseded(ackRevision, entry.revision)) return null;
                    const next = Object.assign({}, state,
                        { fields: Object.assign({}, state.fields) });
                    next.fields[field] = { revision: ackRevision };
                    return next;
                })) return false;
                if (!await moveEditBase()) return false;
                /** @param {PrksRow} row */
                const holds = row => row[field] === value;
                if (!await patchProvenList(POSITIONS_LIST_KEY, DOMAIN_POSITIONS, ackRevision, op,
                    rows => rows.every(row => !row || row.id !== id || holds(row)),
                    function (rows) {
                        if (!rows.some(row => row && row.id === id)) return null;
                        return reconcileCore.observe(rows.map(function (row) {
                            if (!row || row.id !== id) return row;
                            const next = Object.assign({}, row);
                            next[field] = value;
                            return next;
                        }).sort(byName), reconcileCore.observedOrder(rows));
                    })) return false;
                if (!await patchProvenEntity('position', id, ackRevision, op,
                    position => position.id === id && holds(position),
                    function (position) {
                        if (!position || position.id !== id) return null;
                        const next = Object.assign({}, position);
                        next[field] = value;
                        return next;
                    })) return false;
                if (field !== 'name' || !result.changed) return true;
                /* A cached ARGUMENT embeds the name of every Position it targets,
                 * and this device cannot patch those without knowing which
                 * Arguments point here -- the Position detail does not say. So the
                 * Arguments domain is fenced, exactly as the ordinary rename has
                 * always done. A description edit reaches none of that. */
                markArgumentsChanged();
                /* The Graph node carries the LABEL, which the acknowledgement's own
                 * operation states exactly, so it is corrected in place. */
                return patchGraphLabel('position', id, value, ackRevision, op, GRAPH_KINDS);
            }

            /** A Position the server has removed.
             * @param {PrksPositionAck} result
             */
            async function reconcileDeletedPosition(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.position_id;
                const rows = await cachedPositionRows();
                if (rows) {
                    if (!await writePositionRows(rows.filter(row => row && row.id !== id), rows)) {
                        return false;
                    }
                }
                const dropped = await dropStaleEntities([['position', id], ['position-state', id],
                    ['position-edit-base', id]]);
                /* The server refuses a Position an Argument targets, so a deletion
                 * that got this far was targeted by none -- but a cached Argument
                 * list may still have been built when it existed. */
                markArgumentsChanged();
                markResearchGraphCoreChanged();
                return dropped;
            }

            /* ---- Notes --------------------------------------------------------- */

            /** The records that a Note names list it by its title, with the text around each link. */
            function markNoteBacklinksChanged() {
                markConceptsChanged();
                markArgumentsChanged();
                markNoteMentionsChanged();
            }

            /** A saved text also makes the Concepts that it names. */
            function markNoteTextChanged() {
                markNoteBacklinksChanged();
                markResearchGraphCoreChanged();
            }

            async function cachedNoteRows() {
                const cached = await requireStore().getList(NOTES_LIST_KEY).catch(function () { return null; });
                return cached && isRows(cached.value) ? observeList(cached.value, cached) : null;
            }

            /** `from` as for writeFolderRows.
             * @param {unknown[]} rows
             * @param {unknown} from
             */
            function writeNoteRows(rows, from) {
                const token = advanceDomainGeneration(DOMAIN_NOTES);
                return cacheListForDomain(NOTES_LIST_KEY, rows, DOMAIN_NOTES, token,
                    reconcileCore.observedOrder(from), undefined, listBasis(from));
            }

            /** A Note the server has accepted. The answer carries no record: the
             * operation states the whole Note.
             * @param {PrksNoteAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedNote(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const fromOperation = root.prksNoteFromOperation;
                const note = typeof fromOperation === 'function' ? fromOperation(op) : null;
                if (!note || note.id !== result.note_id) return false;
                let row = root.prksNoteSummary(note);
                const detail = await planProjectRecord('note', note.id, op, function (held) {
                    if (held) row = root.prksNoteSummary(/** @type {PrksRow} */ (held));
                    return held || !result.changed ? { action: 'keep', value: null } : { action: 'write', value: note };
                });
                if (!detail.ok) return false;
                if (!await placeCreatedRow(await cachedNoteRows(), row, result, op, NOTES_LIST_KEY, DOMAIN_NOTES,
                    current => writeNoteRows(root.prksSortNotes(current.concat([row])), current))) return false;
                if (result.changed && note.text) markNoteTextChanged();
                return true;
            }

            /** The title or the text of a Note the server has applied.
             * @param {PrksRevisioned<PrksNoteAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileNoteField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.note_id;
                const change = typeof root.prksNoteChange === 'function' ? root.prksNoteChange(op) : null;
                if (!change || id !== op.entity_id || !reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                const { field, value } = change;
                let { row: patch } = change;
                let shownRevision = ackRevision;
                const revisionKey = field + '_revision';
                const shown = field === 'title' ? 'title' : 'excerpt';
                const detail = await planProjectRecord('note', id, op, function (held) {
                    if (!held) return { action: 'keep', value: null };
                    const note = /** @type {Record<string, unknown>} */ (held);
                    if (!reconcileCore.isRevision(note[revisionKey])) return { action: 'drop', value: null };
                    if (superseded(ackRevision, note[revisionKey])) {
                        /* A list from before the operation takes the newer value too. */
                        const newer = root.prksNoteSummary(note);
                        patch = { [shown]: newer[shown], updated_at: String(newer.updated_at) };
                        shownRevision = Number(note[revisionKey]);
                        return { action: 'keep', value: null };
                    }
                    return { action: 'write', value: Object.assign({}, note,
                        { [field]: value, [revisionKey]: ackRevision, updated_at: patch.updated_at }) };
                });
                if (!detail.ok) return false;
                if (!await patchProvenList(NOTES_LIST_KEY, DOMAIN_NOTES, shownRevision, op,
                    rows => rows.every(row => !row || row.id !== id || row[shown] === patch[shown]),
                    rows => (rows.some(row => row && row.id === id)
                        ? reconcileCore.observe(root.prksSortNotes(rows.map(row => (row && row.id === id
                            ? Object.assign({}, row, patch) : row))), reconcileCore.observedOrder(rows))
                        : null))) return false;
                const advanced = isSafeInteger(op.base_revision) && ackRevision > op.base_revision;
                if (result.changed || advanced) {
                    if (field === 'text') markNoteTextChanged();
                    else markNoteBacklinksChanged();
                }
                return true;
            }

            /** A Note the server has removed.
             * @param {PrksNoteAck} result
             */
            async function reconcileDeletedNote(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.note_id;
                const rows = await cachedNoteRows();
                if (rows && !await writeNoteRows(rows.filter(row => row && row.id !== id), rows)) return false;
                const dropped = await dropStaleEntity('note', id);
                markNoteTextChanged();
                markProjectReferencesChanged();
                return dropped;
            }

            /* ---- Passages ------------------------------------------------------ */

            /** @param {PrksSyncOperation} op */
            function passageWorkOf(op) {
                const context = op && op.local_context;
                return context && typeof context.work_id === 'string' ? context.work_id : null;
            }

            /**
             * The Works whose cached list can hold the Passage; null when the
             * cache cannot be read. A Work merge moves a Passage to another
             * Work, so the Work the operation was queued on is only one of them.
             * @param {string} id
             * @param {string | null} queuedWorkId
             * @returns {Promise<string[] | null>}
             */
            async function passageListOwners(id, queuedWorkId) {
                const owners = new Set(queuedWorkId ? [queuedWorkId] : []);
                if (store && typeof store.getEntitiesByKind === 'function') {
                    const cached = await store.getEntitiesByKind('work-passages').catch(function () { return null; });
                    if (!Array.isArray(cached)) return null;
                    cached.forEach(function (envelope) {
                        const rows = envelope && envelope.value;
                        if (Array.isArray(rows) && rows.some(row => row && row.id === id)) owners.add(String(envelope.id));
                    });
                }
                return Array.from(owners);
            }

            /** A capture the server has answered.
             * @param {PrksPassageAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedPassage(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.passage_id;
                const passage = result.changed ? result.passage : null;
                const workId = passage && typeof passage.work_id === 'string' ? passage.work_id : passageWorkOf(op);
                if (!workId) return true;
                const order = root.prksPassagesInServerOrder;
                const revision = result.server_revision;
                if (typeof revision !== 'number') return true;
                return patchProvenEntity('work-passages', workId, revision, op,
                    rows => Array.isArray(rows) && rows.some(row => row && row.id === id),
                    function (rows) {
                        if (!passage || !Array.isArray(rows) || typeof order !== 'function') return UNSTATED_PATCH;
                        const corrects = passage.corrects_passage_id;
                        /* The server lists the corrections of a Passage on that Passage, oldest first. */
                        return rows.map(function (row) {
                            if (!row || row.id !== corrects) return row;
                            const by = /** @type {unknown[]} */ (Array.isArray(row.corrected_by) ? row.corrected_by : []);
                            return Object.assign({}, row, { corrected_by: by.concat([id]) });
                        }).concat([passage]).sort(order);
                    });
            }

            /** A Passage title the server has answered.
             * @param {PrksPassageAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePassageFields(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.passage_id;
                const revision = result.server_revision;
                const fields = op.payload && /** @type {{title?: unknown} | undefined} */ (op.payload.fields);
                const title = fields && fields.title;
                if (typeof revision !== 'number') return true;
                const owners = await passageListOwners(id, passageWorkOf(op));
                if (!owners) return false;
                /** @param {unknown} rows @returns {PrksRow | undefined} */
                const held = rows => (Array.isArray(rows) ? rows.find(row => row && row.id === id) : undefined);
                let done = true;
                for (const workId of owners) {
                    done = await patchProvenEntity('work-passages', workId, revision, op,
                        function (rows) {
                            const row = held(rows);
                            return !!row && typeof row.revision === 'number' && row.revision >= revision;
                        },
                        function (rows) {
                            const row = held(rows);
                            /* A revision between the row and the ACK is a title this device never read. */
                            if (!row || !result.changed || row.revision !== revision - 1 ||
                                typeof title !== 'string') return UNSTATED_PATCH;
                            return /** @type {PrksRow[]} */ (rows).map(each => (each === row
                                ? Object.assign({}, row, { title: title, revision: revision }) : each));
                        }) && done;
                }
                /* A source that quotes the Passage holds its title, also when another device changed it first. */
                markArgumentsChanged();
                return done;
            }

            /** A Passage the server has removed.
             * @param {PrksPassageAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileDeletedPassage(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.passage_id;
                const owners = await passageListOwners(id, passageWorkOf(op));
                if (!owners) return false;
                let done = true;
                for (const workId of owners) {
                    done = await patchEntity('work-passages', workId, function (rows) {
                        if (!Array.isArray(rows)) return null;
                        return rows.filter(row => row && row.id !== id).map(function (row) {
                            const by = /** @type {unknown[]} */ (Array.isArray(row.corrected_by) ? row.corrected_by : []);
                            const corrects = row.corrects_passage_id === id;
                            if (by.indexOf(id) === -1 && !corrects) return row;
                            return Object.assign({}, row, { corrected_by: by.filter(other => other !== id) },
                                corrects ? { corrects_passage_id: null } : {});
                        });
                    }) && done;
                }
                /* Also without a change: another device deleted it first, and a cached Argument can still quote it. */
                markArgumentsChanged();
                /* A Project can hold a file through its Passage alone. */
                markHighlightsChanged();
                return done;
            }

            /* ---- Arguments and Stances ---------------------------------------- */

            /**
             * @param {string} argumentId
             * @param {(state: PrksArgumentState) => unknown} mutate
             */
            function patchArgumentStateRevision(argumentId, mutate) {
                return patchEntity('argument-state', argumentId, function (state) {
                    if (typeof root.prksIsArgumentStateShape === 'function' &&
                        !root.prksIsArgumentStateShape(state, argumentId)) return null;
                    return mutate(state);
                });
            }

            /**
             * An Argument the server has accepted.
             *
             * The cached index is FENCED rather than patched. An index row carries
             * the names of everything the Argument targets, the titles and authors
             * of the Works it cites, and a response count -- all derived from rows
             * this device may never have seen, so a synthesized row would be a
             * guess presented as a fact. The Positions domain goes with it because
             * a Position detail lists the Arguments answering it.
             * @param {PrksArgumentAck} result
             */
            async function reconcileCreatedArgument(result) {
                if (!store || !await store.isAvailable()) return false;
                if (!result || typeof result.argument_id !== 'string') return false;
                if (!result.changed) return true;
                markArgumentsChanged();
                markPositionsChanged();
                /* A brand-new Argument is in NO cached Graph snapshot -- the server
                 * computed those before it existed -- and must not be invented into
                 * one. The snapshots go stale instead. */
                markResearchGraphCoreChanged();
                return true;
            }

            /** One Argument field the server has applied.
             * @param {PrksRevisioned<PrksArgumentAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileArgumentField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.argument_id;
                const field = result.field;
                if (!root.prksIsSupportedArgumentField ||
                    !root.prksIsSupportedArgumentField(field)) return false;
                if (typeof root.prksCanonicalArgumentFieldValue !== 'function') return false;
                /* The server stores the canonical text, so the detail and the
                 * Graph label take it, not the payload. */
                const value = root.prksCanonicalArgumentFieldValue(field,
                    String((op && op.payload && op.payload.value) || ''));
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* The edit base moves along this device's own write even when a
                 * newer read holds the field: left at the write's base, the next
                 * Save would conflict with this write. */
                const moveEditBase = () => patchEditBase('argument-edit-base', id, field, value, op, ackRevision);
                /* Shared ordering rule (#1425): an older ACK patches nothing. What
                 * embeds its change is swept all the same. */
                if (superseded(ackRevision, await heldRevision('argument-state', id,
                    state => state.fields && state.fields[field]))) {
                    if (result.changed && field !== 'main_text') {
                        markArgumentsChanged();
                        markPositionsChanged();
                    }
                    return await moveEditBase() && dropBodyOlderThanState('argument-state', 'argument', id,
                        result.changed ? GRAPH_SNAPSHOTS : []);
                }
                if (!await patchArgumentStateRevision(id, function (state) {
                    const entry = state.fields[field];
                    if (!entry || superseded(ackRevision, entry.revision)) return null;
                    const next = Object.assign({}, state,
                        { fields: Object.assign({}, state.fields) });
                    next.fields[field] = { revision: ackRevision };
                    return next;
                })) return false;
                if (!await moveEditBase()) return false;
                if (!await patchProvenEntity('argument', id, ackRevision, op,
                    argument => argument.id === id && argument[field] === value,
                    function (argument) {
                        if (!argument || argument.id !== id) return null;
                        const next = Object.assign({}, argument);
                        next[field] = value;
                        return next;
                    })) return false;
                if (!result.changed) return true;
                if (field === 'main_text') {
                    /* The body is shown on the Argument's own page and nowhere
                     * else: no index row carries it, and no other record embeds
                     * it. Patching the detail above is the whole consequence. */
                    markResearchGraphCoreChanged();
                    return true;
                }
                /* A name or a kind, on the other hand, is embedded by every record
                 * that points here -- other Arguments' target and response lists,
                 * Position details, note mentions -- and this device cannot
                 * enumerate those, because nothing it holds says who points at
                 * this Argument. So the two domains are fenced, exactly as the
                 * ordinary edit has always done. */
                markArgumentsChanged();
                markPositionsChanged();
                if (field === 'name') {
                    /* The Graph node carries the LABEL, which the acknowledgement's
                     * own operation states exactly, so it is corrected in place. */
                    /* The people snapshot is swept right after, so only the core
                     * label is a required write. */
                    const labelled = await patchGraphLabel('argument', id, value, ackRevision, op,
                        ['research-graph-core']);
                    markResearchGraphPeopleChanged();
                    return labelled;
                }
                markResearchGraphCoreChanged();
                return true;
            }

            /** As for a field: the list edit base moves along this device's own write.
             * @param {string} id
             * @param {'sources' | 'targets'} name
             * @param {{ readonly server_revision: number }} result
             * @param {PrksSyncOperation} op
             */
            function moveArgumentListEditBase(id, name, result, op) {
                if (typeof root.prksArgumentListEditValue !== 'function') return false;
                return patchEditBase('argument-edit-base', id, name,
                    root.prksArgumentListEditValue(name, op && op.payload && op.payload[name]), op,
                    result.server_revision, 'lists');
            }

            /** The whole citation list the server has applied.
             * @param {PrksRevisioned<PrksArgumentAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileArgumentSources(result, op) {
                if (!store || !await store.isAvailable()) return false;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const id = result.argument_id;
                if (!await patchArgumentStateRevision(id, function (state) {
                    const entry = state.sources;
                    if (!entry || superseded(result.server_revision, entry.revision)) return null;
                    return Object.assign({}, state,
                        { sources: { revision: result.server_revision } });
                })) return false;
                if (!await moveArgumentListEditBase(id, 'sources', result, op)) return false;
                if (!result.changed) return true;
                /* A cached source row carries the Work's title and its authors,
                 * which this operation names by id alone -- so the rows cannot be
                 * rebuilt here, and the domain is fenced. Positions are untouched:
                 * which Works an Argument cites changes nothing a Position shows,
                 * which is why the ordinary endpoint does not stale them either. */
                markArgumentsChanged();
                markResearchGraphCoreChanged();
                return true;
            }

            /** The whole target list the server has applied.
             * @param {PrksRevisioned<PrksArgumentAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileArgumentTargets(result, op) {
                if (!store || !await store.isAvailable()) return false;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const id = result.argument_id;
                if (!await patchArgumentStateRevision(id, function (state) {
                    const entry = state.targets;
                    if (!entry || superseded(result.server_revision, entry.revision)) return null;
                    return Object.assign({}, state,
                        { targets: { revision: result.server_revision } });
                })) return false;
                if (!await moveArgumentListEditBase(id, 'targets', result, op)) return false;
                if (!result.changed) return true;
                /* Targets are the one thing that changes what a POSITION shows --
                 * its list of answering Arguments is this relationship read from
                 * the other end -- and the Graph's edges are this list too. */
                markArgumentsChanged();
                markPositionsChanged();
                markResearchGraphCoreChanged();
                return true;
            }

            /** An Argument the server has removed.
             * @param {PrksArgumentAck} result
             */
            async function reconcileDeletedArgument(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.argument_id;
                const dropped = await dropStaleEntities([['argument', id], ['argument-state', id],
                    ['argument-edit-base', id]]);
                markArgumentsChanged();
                markPositionsChanged();
                markResearchGraphCoreChanged();
                return dropped;
            }

            /* ---- Concepts ----------------------------------------------------- */

            async function cachedConceptRows() {
                const cached = await requireStore().getList(CONCEPTS_LIST_KEY)
                    .catch(function () { return null; });
                return cached && isRows(cached.value)
                    ? observeList(cached.value, cached) : null;
            }

            /** `from` as for writeFolderRows.
             * @param {unknown[]} rows
             * @param {unknown} from
             */
            async function writeConceptRows(rows, from) {
                const token = advanceDomainGeneration(DOMAIN_CONCEPTS);
                return cacheListForDomain(CONCEPTS_LIST_KEY, rows, DOMAIN_CONCEPTS, token,
                    reconcileCore.observedOrder(from), undefined, listBasis(from));
            }

            /** A Concept the server has accepted.
             * @param {PrksConceptAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedConcept(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const concept = result && result.concept;
                if (!isRecordOf(concept, result.concept_id)) return false;
                const rows = await cachedConceptRows();
                if (!await placeCreatedRow(rows, concept, result, op, CONCEPTS_LIST_KEY,
                    DOMAIN_CONCEPTS, current => writeConceptRows(current.concat(
                        [Object.assign({ aliases: [] }, concept)]).sort(byName), current))) return false;
                const newState = root.prksNewConceptState;
                if (result.changed && typeof newState === 'function') {
                    if (!await patchEntity('concept-state', concept.id,
                        held => (seededState(held, concept.id, 'prksIsConceptStateShape')
                            ? null : newState(concept.id, concept)))) return false;
                }
                /* A brand-new Concept is in NO cached Graph snapshot -- the server
                 * computed those before it existed -- and must not be invented
                 * into one. The snapshots go stale instead, which is what every
                 * Concept creation has always done. */
                if (result.changed) markResearchGraphCoreChanged();
                return true;
            }

            /** One Concept field the server has applied.
             * @param {PrksRevisioned<PrksConceptAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileConceptField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.concept_id;
                const field = result.field;
                if (!root.prksIsSupportedConceptField ||
                    !root.prksIsSupportedConceptField(field)) return false;
                const value = String((op && op.payload && op.payload.value) || '');
                /* The base an editor reads is the state entry's text and revision,
                 * written together below (#568). The Concept detail's text lands
                 * first, so a page showing the definition never lags the base it
                 * would be edited from. A cache that already holds a later
                 * revision holds later text too, and keeps both. */
                const held = await store.getEntity('concept-state', id).catch(() => null);
                const heldEntry = held && held.value && held.value.fields &&
                    held.value.fields[field];
                if (heldEntry && superseded(result.server_revision, heldEntry.revision)) {
                    return dropBodyOlderThanState('concept-state', 'concept', id, [], [CONCEPTS_LIST_KEY]);
                }
                /* A catalogue or detail read after this operation may hold newer
                 * text (#1425), so each is patched only where the ACK proves it
                 * current, and an unproven one is dropped. */
                /** @param {PrksRow} record */
                const holds = record => record[field] === value;
                if (!await patchProvenList(CONCEPTS_LIST_KEY, DOMAIN_CONCEPTS, result.server_revision, op,
                    rows => rows.every(row => !row || row.id !== id || holds(row)),
                    function (rows) {
                        if (!rows.some(row => row && row.id === id)) return null;
                        return reconcileCore.observe(rows.map(row => (row && row.id === id
                            ? Object.assign({}, row, { [field]: value }) : row)), reconcileCore.observedOrder(rows));
                    })) return false;
                /* The base moves only once the shown text has: a failed text
                 * write leaves the acknowledgement unreconciled, to be retried. */
                if (!await patchProvenEntity('concept', id, result.server_revision, op,
                    concept => concept.id === id && holds(concept),
                    function (concept) {
                        if (!concept || concept.id !== id) return null;
                        return Object.assign({}, concept, { [field]: value });
                    })) return false;
                /* A definition is not a Graph label and not a note reference, so no
                 * projection outside the Concept domain shows it. */
                return patchEntity('concept-state', id, function (state) {
                    if (typeof root.prksIsConceptStateShape === 'function' &&
                        !root.prksIsConceptStateShape(state, id)) return null;
                    const entry = state.fields[field];
                    if (!entry || superseded(result.server_revision, entry.revision)) return null;
                    const next = Object.assign({}, state,
                        { fields: Object.assign({}, state.fields) });
                    next.fields[field] = { value: value, revision: result.server_revision };
                    return next;
                });
            }

            /** A Concept's name and alias set, as the server now has them.
             * @param {PrksRevisioned<PrksConceptAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileConceptIdentity(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.concept_id;
                const name = result.name;
                const aliases = Array.isArray(result.aliases) ? result.aliases.slice() : [];
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* Shared ordering rule (#1425): an older ACK patches nothing. What
                 * embeds the name is swept all the same. */
                if (superseded(ackRevision, await heldRevision('concept-state', id,
                    state => state.identity_revision))) {
                    if (!result.changed) {
                        return dropBodyOlderThanState('concept-state', 'concept', id, [], [CONCEPTS_LIST_KEY]);
                    }
                    return await dropBodyOlderThanState('concept-state', 'concept', id, GRAPH_SNAPSHOTS,
                        [CONCEPTS_LIST_KEY]) &&
                        invalidateConceptNeighbours(id);
                }
                if (!await patchEntity('concept-state', id, function (state) {
                    if (typeof root.prksIsConceptStateShape === 'function' &&
                        !root.prksIsConceptStateShape(state, id)) return null;
                    if (superseded(ackRevision, state.identity_revision)) return null;
                    return Object.assign({}, state, {
                        identity: { name: name, aliases: aliases },
                        identity_revision: ackRevision,
                    });
                })) return false;
                /* The answer states the stored name and the stored alias set
                 * exactly, so both the catalogue and the detail are PATCHED when
                 * their read predates the operation. */
                /** @param {PrksRow} row */
                const holds = row => row.name === name &&
                    JSON.stringify(Array.isArray(row.aliases) ? row.aliases : []) === JSON.stringify(aliases);
                if (!await patchProvenList(CONCEPTS_LIST_KEY, DOMAIN_CONCEPTS, ackRevision, op,
                    rows => rows.every(row => !row || row.id !== id || holds(row)),
                    function (rows) {
                        if (!rows.some(row => row && row.id === id)) return null;
                        /* The count of naming notes can change too, and the row shows
                         * none when it is unknown. */
                        const unknown = result.changed ? { mention_count: undefined } : {};
                        return reconcileCore.observe(rows.map(row => (row && row.id === id
                            ? Object.assign({}, row, { name: name, aliases: aliases.slice() }, unknown) : row))
                            .sort(byName), reconcileCore.observedOrder(rows));
                    })) return false;
                if (!result.changed) {
                    return patchProvenEntity('concept', id, ackRevision, op,
                        concept => concept.id === id && holds(concept),
                        function (concept) {
                            if (!concept || concept.id !== id) return null;
                            return Object.assign({}, concept, { name: name, aliases: aliases.slice() });
                        });
                }
                /* Every OTHER Concept's cached detail may name this one as a parent
                 * or a child, and this device cannot know which without reading
                 * them all -- so the domain's entities go stale while the
                 * catalogue, whose exact new row is known, is kept. */
                const neighboursDropped = await invalidateConceptNeighbours(id);
                /* A name or alias decides which notes name the Concept, so its own
                 * mentions and the Graph's edges can change too. This device cannot
                 * compute them. */
                const dropped = await dropStaleEntity('concept', id);
                markResearchGraphCoreChanged();
                markResearchGraphPeopleChanged();
                const swept = await Promise.all(GRAPH_KINDS.map(domainSweep));
                return neighboursDropped && dropped && swept.every(Boolean);
            }

            /** Cached Concept details other than `id`, any of which may embed its
             * name. They are listed from the cache itself, not the catalogue: a
             * detail can be cached while the catalogue is not.
             * @param {string} conceptId
             */
            async function invalidateConceptNeighbours(conceptId) {
                const db = requireStore();
                const held = typeof db.getEntitiesByKind === 'function'
                    ? await db.getEntitiesByKind('concept').catch(function () { return null; }) : null;
                if (!Array.isArray(held)) return false;
                const others = held.map(envelope => envelope && envelope.id)
                    .filter(other => other && other !== conceptId);
                return dropStaleEntities(others.map(other => ['concept', other]));
            }

            /** A Concept's parent set, as the server now has it.
             * @param {PrksRevisioned<PrksConceptAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileConceptParents(result, op) {
                if (!store || !await store.isAvailable()) return false;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const id = result.concept_id;
                const parentIds = isList(result.parent_ids) ? result.parent_ids.slice() : [];
                if (!await patchEntity('concept-state', id, function (state) {
                    if (typeof root.prksIsConceptStateShape === 'function' &&
                        !root.prksIsConceptStateShape(state, id)) return null;
                    if (superseded(result.server_revision, state.parents_revision)) return null;
                    return Object.assign({}, state, {
                        parent_ids: parentIds, parents_revision: result.server_revision,
                    });
                })) return false;
                if (!result.changed) return true;
                /* An edge moves BOTH ends and the answer names only the ids, not
                 * the names a rendered hierarchy needs -- so the Concept details
                 * are dropped rather than half-patched. The catalogue carries no
                 * hierarchy and is deliberately kept: an offline device must not
                 * lose its Concept list to a reparent. */
                const context = op && op.local_context;
                const previous = context && isList(context.previous) ? context.previous : [];
                const ends = [id, ...parentIds, ...previous.filter(other => parentIds.indexOf(other) === -1)]
                    .filter(isId);
                const dropped = await dropStaleEntities(ends.map(other => ['concept', other]));
                /* The hierarchy IS Graph structure, and edges are not something a
                 * client may compute -- the projection has its own rules. */
                markResearchGraphCoreChanged();
                return dropped;
            }

            /** A Concept the server has removed.
             * @param {PrksConceptAck} result
             */
            async function reconcileDeletedConcept(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.concept_id;
                const rows = await cachedConceptRows();
                if (rows) {
                    if (!await writeConceptRows(rows.filter(row => row && row.id !== id), rows)) {
                        return false;
                    }
                }
                const dropped = await dropStaleEntities([['concept', id], ['concept-state', id]]);
                /* Its edges went with it, and every other cached Concept detail may
                 * have named it. */
                const neighboursDropped = await invalidateConceptNeighbours(id);
                markResearchGraphCoreChanged();
                return dropped && neighboursDropped;
            }

            /* ---- Playlists --------------------------------------------------- */

            async function cachedPlaylistRows() {
                const cached = await requireStore().getList(PLAYLISTS_LIST_KEY)
                    .catch(function () { return null; });
                return cached && isRows(cached.value)
                    ? observeList(cached.value, cached) : null;
            }

            /** `from` as for writeFolderRows.
             * @param {unknown[]} rows
             * @param {unknown} from
             */
            async function writePlaylistRows(rows, from) {
                const token = advanceDomainGeneration(DOMAIN_PLAYLISTS);
                return cacheListForDomain(PLAYLISTS_LIST_KEY, rows, DOMAIN_PLAYLISTS, token,
                    reconcileCore.observedOrder(from), undefined, listBasis(from));
            }

            /**
             * A Playlist the server has accepted.
             *
             * The acknowledgement carries the stored row, so the catalogue is
             * PATCHED rather than dropped -- discarding it would leave an offline
             * device with no playlist index at all.
             * @param {PrksPlaylistAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedPlaylist(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const playlist = result && result.playlist;
                if (!isRecordOf(playlist, result.playlist_id)) return false;
                const rows = await cachedPlaylistRows();
                /* Newest first, as `get_all_playlists` orders by updated_at. */
                if (!await placeCreatedRow(rows, playlist, result, op, PLAYLISTS_LIST_KEY,
                    DOMAIN_PLAYLISTS, current => writePlaylistRows([playlist, ...current], current))) return false;
                const newState = root.prksNewPlaylistState;
                if (result.changed && typeof newState === 'function') {
                    if (!await patchEntity('playlist-state', playlist.id,
                        held => (seededState(held, playlist.id, 'prksIsPlaylistStateShape')
                            ? null : newState(playlist.id)))) return false;
                }
                if (result.changed && !await seedEditBase('playlist-edit-base', playlist,
                    root.PRKS_PLAYLIST_FIELDS)) return false;
                return true;
            }

            /** A record this device created is known at revision 0, so its first
             * field ACK has a pair to move.
             * @param {'position-edit-base' | 'playlist-edit-base' | 'person-group-edit-base'} kind
             * @param {PrksRow & { id: string }} record
             * @param {readonly string[] | undefined} names
             */
            function seedEditBase(kind, record, names) {
                if (!names) return Promise.resolve(true);
                const idKey = EDIT_BASE_IDS[kind];
                const token = currentEntityGeneration(kind, record.id) + 1;
                entityCoherence.set(entityKey(kind, record.id), token);
                /** @type {Record<string, { value: string, revision: number }>} */
                const fields = {};
                names.forEach(function (name) {
                    fields[name] = { value: record[name] == null ? '' : String(record[name]), revision: 0 };
                });
                /** @type {PrksRecord} */
                const seed = { fields: fields };
                seed[idKey] = record.id;
                return mergeEntityIfCurrent(kind, record.id, function (held) {
                    return held ? null : seed;
                }, token);
            }

            /** One Playlist field the server has applied. */
            /** The pair an editor last read together moves only along this
             * device's own acknowledged write (`prksSyncReconcile.acknowledgeEditBase`).
             * @param {string} kind
             * @param {string} id
             * @param {string} field
             * @param {string} value
             * @param {PrksSyncOperation} op
             * @param {number} ackRevision
             * @param {string} [group]
             */
            function patchEditBase(kind, id, field, value, op, ackRevision, group) {
                const key = group || 'fields';
                const token = currentEntityGeneration(kind, id) + 1;
                entityCoherence.set(entityKey(kind, id), token);
                return mergeEntityIfCurrent(kind, id, function (held) {
                    if (!held || !held.fields || typeof held.fields !== 'object') return null;
                    const group = held[key];
                    const entries = isRow(group) ? group : {};
                    const entry = reconcileCore.acknowledgeEditBase(entries[field],
                        { value: value, baseRevision: op && op.base_revision, ackRevision: ackRevision });
                    if (entry === undefined) return null;
                    const next = Object.assign({}, entries);
                    /* Stamped with the write it came from: a read can hold the same text at a later revision. */
                    next[field] = entry && op && typeof op.op_id === 'string'
                        ? Object.assign({}, entry, { ackOp: op.op_id }) : entry;
                    return Object.assign({}, held, { [key]: next });
                }, token);
            }

            /**
             * @param {PrksRevisioned<PrksPlaylistAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePlaylistField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.playlist_id;
                const field = result.field;
                if (!root.prksIsSupportedPlaylistField ||
                    !root.prksIsSupportedPlaylistField(field)) return false;
                if (typeof root.prksCanonicalPlaylistFieldValue !== 'function') return false;
                /* The server stores the canonical text, so the body, the catalogue
                 * row and the edit base take it: an edit base holding the payload
                 * would not match the text a later read shows, and the next Edit
                 * would see a change made elsewhere. */
                const canonical = root.prksCanonicalPlaylistFieldValue(field,
                    String((op && op.payload && op.payload.value) || ''));
                const value = field === 'original_url' ? (canonical || null) : canonical;
                let stateNewer = false;
                const stateWritten = await patchEntity('playlist-state', id, function (state) {
                    if (typeof root.prksIsPlaylistStateShape === 'function' &&
                        !root.prksIsPlaylistStateShape(state, id)) return null;
                    const entry = state.fields[field];
                    if (entry && superseded(result.server_revision, entry.revision)) stateNewer = true;
                    if (!entry || stateNewer) return null;
                    const next = Object.assign({}, state,
                        { fields: Object.assign({}, state.fields) });
                    next.fields[field] = { revision: result.server_revision };
                    return next;
                });
                if (!stateWritten) return false;
                if (!await patchEditBase('playlist-edit-base', id, field, canonical, op, result.server_revision)) return false;
                /** @param {PrksRow} record */
                const sameValue = record => (field === 'original_url' ? (record[field] || null) : record[field]) === value;
                if (stateNewer && !await dropOlderThanState('playlist-state', id, [], [PLAYLISTS_LIST_KEY])) return false;
                if (!stateNewer && !await patchProvenList(PLAYLISTS_LIST_KEY, DOMAIN_PLAYLISTS,
                    result.server_revision, op,
                    rows => rows.every(row => !row || row.id !== id || sameValue(row)),
                    function (rows) {
                        if (!rows.some(row => row && row.id === id)) return null;
                        return rows.map(function (row) {
                            if (!row || row.id !== id) return row;
                            const next = Object.assign({}, row);
                            next[field] = value;
                            return next;
                        });
                    })) return false;
                /* The body's generation moves before its snapshot is taken, even
                 * when there is no body or it agrees: a GET begun before the
                 * server applied this edit MUST NOT publish its older body once
                 * the ACK retires. The write below uses that snapshot and
                 * generation, so a body published after it is not overwritten.
                 *
                 * The held revisions may be past this ACK, so its value is older
                 * than them: written into the body, it would be paired with a
                 * revision that vouches for newer text. A body read after this
                 * operation may be newer too (#1425). Either is stale: it is
                 * fenced at once and dropped only after the member Works are
                 * evicted. */
                const bodyToken = currentEntityGeneration('playlist', id) + 1;
                entityCoherence.set(entityKey('playlist', id), bodyToken);
                const held = await store.getEntity('playlist', id).catch(function () { return null; });
                const bodyPlan = held && held.value ? reconcileCore.planAck({
                    ackRevision: result.server_revision, agrees: sameValue(held.value),
                    observedOrder: readOrderOf(held), operationOrder: operationOrderOf(op),
                }) : 'unchanged';
                const stale = stateNewer || bodyPlan === 'unproven';
                if (stale) fenceEntity('playlist', id);
                const bodyWritten = !stale && (bodyPlan !== 'apply' || !held || held.value.id !== id || (
                    await cachePatchedEntity('playlist', id, Object.assign({}, held.value, { [field]: value }),
                        bodyToken, held)));
                if (field === 'title' && result.changed) {
                    /* `get_work()` embeds `playlist_title`, so renaming a playlist
                     * stales the cached Work of every video in it. Unlike the
                     * Folder family the acknowledgement does not name the members.
                     * The detail this device holds names some, and every cached
                     * Work that shows this playlist names itself: the detail may
                     * be gone or older than a video's move into it. */
                    /** @type {Map<string, PrksEntityEnvelope>} */
                    const moved = new Map();
                    const members = await playlistMembers(id, held, ['work'], moved);
                    /* A failed read is not "no Work shows it". */
                    let worksDropped = !!members;
                    /* Each is fenced before it is deleted: a Work read that
                     * started before this ACK cannot cache the old title after
                     * it, and one that could not be deleted is served by no read
                     * before the retry. */
                    /* A cached membership that disagrees with the Work and was
                     * not stored before the Work's read outranks it: the Work
                     * may have moved back since. */
                    for (const [workId, envelope] of [...moved]) {
                        const membership = await store.getEntity('work-playlist-state', workId)
                            .then(function (row) { return row; }, function () { return undefined; });
                        if (membership === undefined || (membership && membership.value &&
                            (membership.value.playlist_id || null) !== (envelope.value.playlist_id || null) &&
                            !(isSafeInteger(membership.version) && isSafeInteger(envelope.readClock) &&
                                envelope.readClock >= membership.version))) {
                            moved.delete(workId);
                            if (members) members.add(workId);
                        }
                    }
                    for (const workId of members || []) {
                        if (!await dropUnprovenEntity('work', workId)) worksDropped = false;
                    }
                    /* A moved Work stays, rewritten so its key is fenced: it may
                     * have moved back since, and a GET begun before this ACK
                     * would cache the old title. */
                    for (const [workId, envelope] of moved) {
                        const token = currentEntityGeneration('work', workId) + 1;
                        entityCoherence.set(entityKey('work', workId), token);
                        if (!await cachePatchedEntity('work', workId, envelope.value, token, envelope)) worksDropped = false;
                    }
                    if (members && members.size) {
                        markWorksBrowseChanged();
                        markRecentChanged();
                        markRecentlyAddedChanged();
                    }
                    /* The body is the only list of members, so it stays for the retry. */
                    if (!worksDropped) {
                        if (!bodyWritten) fenceEntity('playlist', id);
                        return false;
                    }
                }
                /* The revisions already moved: a body left at the older value
                 * would be paired with them, so it goes. Only a stale body retires
                 * the ACK once it is gone. */
                if (!bodyWritten) return await dropUnprovenEntity('playlist', id) && stale;
                return true;
            }

            /** Which playlist a Work is in, as the server now has it.
             * @param {PrksRevisioned<PrksWorkPlaylistAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileWorkPlaylist(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const workId = result.work_id;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* A no-change answer above the operation's base revision means
                 * another device made this move first: the playlists changed all
                 * the same. */
                const moved = result.changed || op.base_revision === null || ackRevision > op.base_revision;
                /* Shared ordering rule (#1425): an older ACK writes no membership.
                 * The move still happened, so the playlists it changed are swept
                 * all the same: a newer membership read says nothing of the order
                 * pairs, and a replay after a failed sweep must finish it before
                 * the row retires. */
                const heldState = await store.getEntity('work-playlist-state', workId).catch(function () { return null; });
                const newer = heldState && heldState.value;
                if (newer && superseded(ackRevision, newer.revision)) {
                    return (!moved || await dropMovedPlaylists()) && dropDisagreeingWork(workId,
                        work => (work.playlist_id || null) === (newer.playlist_id || null));
                }
                if (!await patchEntity('work-playlist-state', workId, function (state) {
                    if (typeof root.prksIsWorkPlaylistStateShape === 'function' &&
                        !root.prksIsWorkPlaylistStateShape(state, workId)) return null;
                    if (superseded(ackRevision, state.revision)) return null;
                    return Object.assign({}, state, { playlist_id: result.playlist_id,
                        revision: ackRevision });
                })) return false;
                /* The Work's own snapshot carries the playlist's TITLE, and the
                 * acknowledgement states it exactly -- so it is patched rather than
                 * dropped, when the snapshot provably predates it. */
                const playlistId = result.playlist_id || null;
                const playlistTitle = result.playlist_title || null;
                if (!await patchProvenEntity('work', workId, ackRevision, op,
                    work => (work.playlist_id || null) === playlistId &&
                        (work.playlist_title || null) === playlistTitle,
                    function (work) {
                        if (!work || work.id !== workId) return null;
                        return Object.assign({}, work, { playlist_id: playlistId, playlist_title: playlistTitle });
                    })) return false;
                return !moved || await dropMovedPlaylists();
            }

            /* Both playlists of a move changed contents and order, and the answer
             * names only where the video landed. Their cached details and the index
             * go stale together, which is what the Playlists domain covers. Each
             * order revision moved too, by an amount this device cannot state, so
             * every cached order pair MUST be gone before the row retires: kept,
             * the next reorder would be measured from it. The domain sweep is not
             * waited for, and a projection that names the playlist the video left
             * may itself be gone. */
            function dropMovedPlaylists() {
                markPlaylistsChanged();
                return dropStaleKinds(['playlist', 'playlist-state', 'playlist-order-base']);
            }

            /** Whether the kept order pair is older than `revision`, so an ACK
             * with no order proves it stale. A pair read at or after it stays. A
             * failed read is not "no older pair".
             * @param {string} id
             * @param {number} revision
             */
            async function orderPairOlderThan(id, revision) {
                const held = await requireStore().getEntity('playlist-order-base', id)
                    .then(function (row) { return row; }, function () { return undefined; });
                if (held === undefined) return true;
                const value = held && held.value;
                return !!value && !(reconcileCore.isRevision(value.revision) && value.revision >= revision);
            }

            /** A Playlist's order, as the server now has it.
             * @param {PrksRevisioned<PrksPlaylistAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePlaylistOrder(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.playlist_id;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                const order = Array.isArray(result.work_ids) ? result.work_ids : null;
                /* The order moved past the base this write was measured from: by
                 * this write, or, for a no-change answer at a newer revision, by
                 * another device that made the same order first. */
                const moved = result.changed || op.base_revision === null || ackRevision > op.base_revision;
                /* The pair this write was measured from moves along it, even when
                 * a later read holds a newer revision: left behind, the next
                 * reorder would conflict with this one. The answer is a pair the
                 * server held. Without the order (a playlist longer than the
                 * server echoes) it names no pair, and the base the write left
                 * behind goes: a later verified online read prepares the next. */
                if (order) {
                    const token = currentEntityGeneration('playlist-order-base', id) + 1;
                    entityCoherence.set(entityKey('playlist-order-base', id), token);
                    if (!await mergeEntityIfCurrent('playlist-order-base', id, function (held) {
                        if (!held || held.playlist_id !== id || held.revision !== op.base_revision ||
                            !(held.revision < ackRevision)) return null;
                        return { playlist_id: id, work_ids: order.map(String), revision: ackRevision };
                    }, token)) return false;
                } else if (moved && await orderPairOlderThan(id, ackRevision) &&
                    !await dropStaleEntity('playlist-order-base', id)) {
                    return false;
                }
                /* Shared ordering rule (#1425): an older ACK patches nothing else.
                 * The index it reordered is swept all the same. */
                if (superseded(ackRevision, await heldRevision('playlist-state', id,
                    state => state.order_revision))) {
                    if (result.changed) markPlaylistsIndexChanged();
                    return dropBodyOlderThanState('playlist-state', 'playlist', id);
                }
                if (!await patchEntity('playlist-state', id, function (state) {
                    if (typeof root.prksIsPlaylistStateShape === 'function' &&
                        !root.prksIsPlaylistStateShape(state, id)) return null;
                    if (superseded(ackRevision, state.order_revision)) return null;
                    return Object.assign({}, state, { order_revision: ackRevision });
                })) return false;
                /* The answer names the order the server ENDED with, resolved
                 * against what it actually holds -- so the cached detail is patched
                 * into that order rather than dropped, and an offline device keeps
                 * its playlist page. */
                const applyOrder = root.prksApplyPlaylistOrder;
                if (order && typeof applyOrder === 'function') {
                    /** @param {PrksRecord} playlist */
                    const ordered = playlist => applyOrder(playlist.items, order);
                    /** @param {unknown[]} items */
                    const ids = items => JSON.stringify(items.map(item => (isRow(item) ? item.id : null)));
                    if (!await patchProvenEntity('playlist', id, ackRevision, op,
                        playlist => !Array.isArray(playlist.items) || ids(playlist.items) === ids(ordered(playlist)),
                        function (playlist) {
                            if (!playlist || playlist.id !== id || !Array.isArray(playlist.items)) return null;
                            return Object.assign({}, playlist, { items: ordered(playlist) });
                        })) return false;
                } else if (moved) {
                    if (!await dropStaleEntity('playlist', id)) return false;
                }
                /* Reordering bumps `updated_at`, which reorders the index -- and no
                 * Work snapshot carries a position, so nothing else is stale. The
                 * INDEX alone is fenced: the playlist's own snapshot was patched
                 * just above, and dropping it would cost an offline device the page
                 * it had just reordered. */
                if (result.changed) {
                    if (order) markPlaylistsIndexChanged();
                    else markPlaylistsChanged();
                }
                return true;
            }

            /** The videos a Playlist holds, as far as this device's cache knows:
             * those its cached detail lists, and every cached record of `kinds`
             * that names the Playlist itself. The detail may be gone, or older
             * than a video's move into it. Null when a cache read failed. With
             * `moved`, a listed video goes there instead when its cached record
             * of `kinds` names another playlist, or none, and was read after the
             * detail was stored: the detail predates its move out. A record read
             * earlier may predate a move in.
             * @param {string} id
             * @param {PrksEntityEnvelope | null | undefined} held
             * @param {readonly string[]} kinds
             * @param {Map<string, PrksEntityEnvelope>} [moved]
             * @returns {Promise<Set<string> | null>}
             */
            async function playlistMembers(id, held, kinds, moved) {
                const items = held && held.value && isList(held.value.items) ? held.value.items : [];
                const members = new Set(items.map(item => (isRow(item) ? item.id : null))
                    .filter(isId));
                const db = requireStore();
                if (typeof db.getEntitiesByKind !== 'function') return members;
                for (let i = 0; i < kinds.length; i += 1) {
                    const rows = await db.getEntitiesByKind(kinds[i]).catch(function () { return null; });
                    if (!Array.isArray(rows)) return null;
                    rows.forEach(function (row) {
                        if (!row || !row.value) return;
                        if (row.value.playlist_id === id) members.add(row.id);
                        else if (moved && held && members.has(row.id) && isSafeInteger(row.readClock) &&
                            isSafeInteger(held.version) && row.readClock >= held.version) {
                            members.delete(row.id);
                            moved.set(row.id, row);
                        }
                    });
                }
                return members;
            }

            /**
             * A Playlist the server has removed.
             *
             * Its memberships went with it, so every video it held loses its
             * `playlist_title`, found as `playlistMembers` finds them.
             * @param {PrksPlaylistAck} result
             */
            async function reconcileDeletedPlaylist(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.playlist_id;
                const cached = await store.getEntity('playlist', id)
                    .catch(function () { return null; });
                /* The detail is dropped last, so a retry still finds its members. */
                const members = await playlistMembers(id, cached, ['work', 'work-playlist-state']);
                if (!members) return false;
                for (const workId of members) {
                    if (!await patchEntity('work', workId, function (work) {
                        if (!work || work.id !== workId || work.playlist_id !== id) return null;
                        return Object.assign({}, work,
                            { playlist_id: null, playlist_title: null });
                    })) return false;
                    /* A Work found through an older record may since have moved to
                     * another playlist: its membership state for that one is
                     * still its base there. */
                    const membership = await store.getEntity('work-playlist-state', workId)
                        .then(function (row) { return row; }, function () { return undefined; });
                    if (membership && membership.value && membership.value.playlist_id &&
                        membership.value.playlist_id !== id) continue;
                    if (!await dropStaleEntity('work-playlist-state', workId)) return false;
                }
                const rows = await cachedPlaylistRows();
                if (rows) {
                    if (!await writePlaylistRows(rows.filter(row => row && row.id !== id), rows)) {
                        return false;
                    }
                }
                return dropStaleEntities([['playlist', id], ['playlist-state', id], ['playlist-edit-base', id],
                    ['playlist-order-base', id]]);
            }

            /* ---- the Tag vocabulary ------------------------------------------ */

            /**
             * A Tag the server has accepted.
             *
             * The acknowledgement carries the stored row, so a catalogue read
             * before the create is PATCHED rather than dropped: discarding it
             * would leave an offline device with no Tag list, and the picker
             * unable to offer anything.
             * @param {PrksTagAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedTag(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const tag = result && result.tag;
                if (!isRecordOf(tag, result.tag_id)) return false;
                const cached = await store.getList(TAGS_LIST_KEY).catch(function () { return null; });
                const rows = cached && isRows(cached.value)
                    ? observeList(cached.value, cached) : null;
                return placeCreatedRow(rows, tag, result, op, TAGS_LIST_KEY, DOMAIN_TAGS, function (current) {
                    const token = advanceDomainGeneration(DOMAIN_TAGS);
                    return cacheListForDomain(TAGS_LIST_KEY, current.concat([Object.assign({ aliases: [] }, tag)]),
                        DOMAIN_TAGS, token, readOrderOf(cached), undefined, cached);
                });
            }

            /**
             * A Tag's new name or colour. The answer names the Works and
             * Folders whose cached copies show the old one.
             *
             * An alias change moves no field revision, so aliases that differ
             * are taken only over a catalogue read before the change.
             * @param {PrksTagAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileTagField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.tag_id;
                const field = result.field;
                const tag = result.tag;
                if ((field !== 'name' && field !== 'color') || !isRecordOf(tag, id)) return false;
                const cached = await store.getList(TAGS_LIST_KEY).catch(function () { return null; });
                if (cached) {
                    const token = advanceDomainGeneration(DOMAIN_TAGS);
                    const rows = isRows(cached.value) ? cached.value : [];
                    const held = rows.find(row => row && row.id === id);
                    if (field === 'name' && held && !sameTexts(held.aliases, tag.aliases) &&
                        !reconcileCore.readBefore(readOrderOf(cached), operationOrderOf(op))) {
                        if (!await dropUnprovenList(TAGS_LIST_KEY)) return false;
                        return settleTagField(result);
                    }
                    const next = rows.map(function (row) {
                        const revisions = row && row.field_revisions && typeof row.field_revisions === 'object'
                            ? /** @type {Record<string, unknown>} */ (row.field_revisions) : {};
                        if (!row || row.id !== id || superseded(result.server_revision, revisions[field])) return row;
                        return Object.assign({}, row, { [field]: tag[field] },
                            field === 'name' ? { aliases: tag.aliases } : {},
                            { field_revisions: Object.assign({ name: 0, color: 0 }, revisions,
                                { [field]: result.server_revision }) });
                    });
                    if (!await cachePatchedList(TAGS_LIST_KEY, next, DOMAIN_TAGS, token, cached)) return false;
                }
                return settleTagField(result);
            }

            /** @param {unknown} held @param {unknown} sent */
            function sameTexts(held, sent) {
                const left = Array.isArray(held) ? held : [];
                const right = Array.isArray(sent) ? sent : [];
                return left.length === right.length && left.every(text => right.includes(text));
            }

            /** @param {PrksTagAck} result */
            async function settleTagField(result) {
                const works = isList(result.affected_work_ids) ? result.affected_work_ids : [];
                const folders = isList(result.affected_folder_ids) ? result.affected_folder_ids : [];
                const dropped = await dropStaleEntities([
                    ...entityPairs('work', works), ...entityPairs('folder', folders)]);
                if (works.length) markWorksBrowseChanged();
                if (folders.length) markFoldersChanged();
                return dropped;
            }

            /**
             * A Tag the server has destroyed.
             *
             * Its relationships went with it, so every Work or Folder that carried
             * it has a stale chip and a stale tag-options snapshot. The
             * acknowledgement names exactly those entities, so only they are
             * staled -- the rest of the cache is untouched.
             * @param {PrksTagAck} result
             */
            async function reconcileDeletedTag(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.tag_id;
                const cached = await store.getList(TAGS_LIST_KEY).catch(function () { return null; });
                if (cached) {
                    const rows = isRows(cached.value) ? cached.value : [];
                    const token = advanceDomainGeneration(DOMAIN_TAGS);
                    if (!await cachePatchedList(TAGS_LIST_KEY,
                        rows.filter(row => row && row.id !== id), DOMAIN_TAGS, token,
                        cached)) return false;
                }
                const works = isList(result.affected_work_ids)
                    ? result.affected_work_ids : [];
                const folders = isList(result.affected_folder_ids)
                    ? result.affected_folder_ids : [];
                const optionWorks = isList(result.affected_tag_options_work_ids)
                    ? result.affected_tag_options_work_ids : works;
                const optionFolders = isList(result.affected_tag_options_folder_ids)
                    ? result.affected_tag_options_folder_ids : folders;
                const dropped = await dropStaleEntities([
                    ...entityPairs('work', works),
                    ...entityPairs('work-tag-options', optionWorks),
                    ...entityPairs('folder', folders),
                    ...entityPairs('folder-tag-options', optionFolders)]);
                if (works.length) markWorksBrowseChanged();
                if (folders.length) markFoldersChanged();
                return dropped;
            }

            /**
             * A Tag the server has merged into another.
             *
             * The source identity is gone; its name becomes an alias of the
             * canonical target when the names differ. Relationship chips on every
             * named Work/Folder are staled exactly as delete does -- the answer
             * lists them -- and tag-options projections that held the source scope
             * go with them.
             * @param {PrksTagAck} result
             */
            async function reconcileMergedTag(result) {
                if (!store || !await store.isAvailable()) return false;
                const sourceId = result.tag_id;
                const targetId = result.canonical_tag_id;
                if (!sourceId || !targetId) return false;
                const cached = await store.getList(TAGS_LIST_KEY).catch(function () { return null; });
                if (cached) {
                    const rows = isRows(cached.value) ? cached.value : [];
                    const token = advanceDomainGeneration(DOMAIN_TAGS);
                    let sourceName = null;
                    const withoutSource = [];
                    for (let i = 0; i < rows.length; i += 1) {
                        const row = rows[i];
                        if (!row) continue;
                        if (row.id === sourceId) {
                            sourceName = row.name;
                            continue;
                        }
                        withoutSource.push(row);
                    }
                    const next = withoutSource.map(function (row) {
                        if (row.id !== targetId || !sourceName) return row;
                        const aliases = Array.isArray(row.aliases) ? row.aliases.slice() : [];
                        const lower = String(sourceName).toLowerCase();
                        if (String(row.name || '').toLowerCase() === lower) return row;
                        if (aliases.some(a => String(a || '').toLowerCase() === lower)) return row;
                        return Object.assign({}, row, { aliases: aliases.concat([sourceName]) });
                    });
                    if (!await cachePatchedList(TAGS_LIST_KEY, next, DOMAIN_TAGS, token, cached)) {
                        return false;
                    }
                }
                const works = isList(result.affected_work_ids)
                    ? result.affected_work_ids : [];
                const folders = isList(result.affected_folder_ids)
                    ? result.affected_folder_ids : [];
                const optionWorks = isList(result.affected_tag_options_work_ids)
                    ? result.affected_tag_options_work_ids : works;
                const optionFolders = isList(result.affected_tag_options_folder_ids)
                    ? result.affected_tag_options_folder_ids : folders;
                const dropped = await dropStaleEntities([
                    ...entityPairs('work', works),
                    ...entityPairs('work-tag-options', optionWorks),
                    ...entityPairs('folder', folders),
                    ...entityPairs('folder-tag-options', optionFolders)]);
                if (works.length) markWorksBrowseChanged();
                if (folders.length) markFoldersChanged();
                return dropped;
            }

            /**
             * A Work the server has destroyed.
             *
             * Cascades already removed relationships; every projection that could
             * have shown this Work is staled the same way the online DELETE path
             * published coherence — Concepts, Arguments, People, Groups, Folders,
             * Playlists, browse catalogs and Research Graph core.
             * @param {{ readonly work_id?: unknown } | null | undefined} result
             * @returns {Promise<boolean>}
             */
            async function reconcileDeletedWork(result) {
                const id = result && result.work_id;
                if (!isId(id)) return false;
                const swept = sweepWorkDomains();
                if (!store || !await store.isAvailable()) return false;
                const dropped = await dropStaleEntities(WORK_KINDS.map(kind => [kind, id]));
                return await swept && dropped;
            }

            function sweepWorkDomains() {
                return Promise.all(WORK_SWEEP.map(function ([domain, entityKinds, listKeys]) {
                    markDomainChanged(domain, { entityKinds, listKeys });
                    return domainSweep(domain);
                })).then(results => results.every(Boolean));
            }

            /**
             * A Work merged into another (the online merge route).
             *
             * The source is gone as a deleted Work is. The target took its
             * Versions, tags, people, notes, Folder, Playlist and opened time,
             * so its snapshots are dropped too.
             * @param {PrksMergeRepair | null | undefined} result
             * @returns {Promise<boolean>}
             */
            async function reconcileMergedWork(result) {
                const source = result && result.work_id;
                const target = result && result.target_work_id;
                if (!source || !target) return false;
                // Before any await: a read of either Work begun before the merge
                // must not refill what is dropped below, and no cached copy may be
                // served meanwhile. A fresh server read makes each one servable again.
                [source, target].forEach(function (id) {
                    WORK_KINDS.forEach(function (kind) { fenceEntity(kind, id); });
                });
                markProjectsChanged();
                markProjectReferencesChanged();
                const gone = await reconcileDeletedWork({ work_id: source });
                if (!store || !await store.isAvailable()) return false;
                const kept = await dropStaleEntities(WORK_KINDS.map(kind => [kind, target]));
                return gone && kept;
            }

            /**
             * A Work this device constructed that the server has accepted.
             *
             * Mirrors the online create coherence publish: folders always, browse
             * + recently-added always, playlists when construction carried a
             * playlist, people / person-groups when it carried roles. Recent is
             * deliberately untouched (last_opened_at is still NULL).
             * @param {PrksWorkAck | null | undefined} result
             */
            async function reconcileCreatedWork(result) {
                if (!result || !result.work_id) return false;
                markWorksBrowseChanged();
                markRecentlyAddedChanged();
                markFoldersChanged();
                // A title that two Works have opens neither of them.
                markNoteMentionsChanged();
                if (result.playlist_id) markPlaylistsChanged();
                if (typeof result.role_count === 'number' && result.role_count > 0) {
                    markPeopleChanged();
                    markPersonGroupsChanged();
                }
                return true;
            }

            /* ---- Person Groups ---------------------------------------------- */

            /** The cached Group catalogue, or null when this device holds none. */
            async function cachedGroupRows() {
                const cached = await requireStore().getList(PERSON_GROUPS_LIST_KEY)
                    .catch(function () { return null; });
                if (!cached) return null;
                return isRows(cached.value) ? observeList(cached.value, cached) : null;
            }

            /** `from` as for writeFolderRows.
             * @param {unknown[]} rows
             * @param {unknown} from
             */
            async function writeGroupRows(rows, from) {
                const token = advanceDomainGeneration(DOMAIN_PERSON_GROUPS);
                return cacheListForDomain(PERSON_GROUPS_LIST_KEY, rows,
                    DOMAIN_PERSON_GROUPS, token, reconcileCore.observedOrder(from), undefined, listBasis(from));
            }

            /** A created record's catalogue row. A row the catalogue holds was
             * read from the server and is kept as read: a ledger replay answers
             * with the row as it was at creation. A missing row is added only for
             * a create that made it, into a catalogue read before the create was
             * queued. A later read that lacks the row may have seen it deleted,
             * so that catalogue is dropped rather than given the row back.
             * @param {PrksRow[] | null} rows
             * @param {PrksRow} record
             * @param {PrksAckBase} result
             * @param {PrksSyncOperation} op
             * @param {string} listKey
             * @param {string} domain
             * @param {(rows: PrksRow[]) => boolean | Promise<boolean>} add
             * @returns {Promise<boolean>}
             */
            async function placeCreatedRow(rows, record, result, op, listKey, domain, add) {
                if (rows && !rows.some(row => row && row.id === record.id) &&
                    createdRowProven(rows, result, op)) return add(rows);
                /* A read begun before the create committed lacks the row. */
                advanceDomainGeneration(domain);
                if (!rows || rows.some(row => row && row.id === record.id)) return true;
                return dropUnprovenList(listKey);
            }

            /**
             * @param {unknown} rows
             * @param {PrksAckBase} result
             * @param {PrksSyncOperation} op
             */
            function createdRowProven(rows, result, op) {
                return !!result.changed && reconcileCore.readBefore(
                    reconcileCore.observedOrder(rows), operationOrderOf(op));
            }

            /**
             * @template {string} K
             * @param {K} kind
             * @param {string} id
             * @param {(value: PrksCachedEntity<K>) => unknown} mutate
             * @returns {Promise<boolean>}
             */
            async function patchEntity(kind, id, mutate) {
                const token = currentEntityGeneration(kind, id) + 1;
                entityCoherence.set(entityKey(kind, id), token);
                const snapshot = await requireStore().getEntity(kind, id).catch(function () { return null; });
                const value = snapshot && snapshot.value;
                if (!value) return true;
                const next = mutate(value);
                if (next === null) return true;
                return cachePatchedEntity(kind, id, next, token, snapshot);
            }

            /** Patch a cached record that carries no revision for the acknowledged
             * target, under the shared ordering rule (`prksSyncReconcile.planAck`,
             * #1425): written only when it already agrees or its read predates
             * `op`; otherwise dropped for the next read to refetch. `agrees` and
             * `mutate` see the cached value; `mutate` returns null for no write.
             * @template {string} K
             * @param {K} kind
             * @param {string} id
             * @param {number} ackRevision
             * @param {PrksSyncOperation} op
             * @param {(value: PrksCachedEntity<K>) => boolean} agrees
             * @param {(value: PrksCachedEntity<K>) => unknown} mutate
             * @returns {Promise<boolean>}
             */
            async function patchProvenEntity(kind, id, ackRevision, op, agrees, mutate) {
                const token = currentEntityGeneration(kind, id) + 1;
                entityCoherence.set(entityKey(kind, id), token);
                const snapshot = await requireStore().getEntity(kind, id).catch(function () { return null; });
                const value = snapshot && snapshot.value;
                if (!value) return true;
                const plan = reconcileCore.planAck({
                    ackRevision, agrees: !!agrees(value),
                    observedOrder: readOrderOf(snapshot), operationOrder: operationOrderOf(op),
                });
                if (plan === 'unproven') {
                    /* The in-memory block ends with the page; a record that could
                     * not be dropped keeps the operation queued. */
                    return dropUnprovenEntity(kind, id);
                }
                if (plan !== 'apply') return true;
                const next = mutate(value);
                if (next === null) return true;
                if (next === UNSTATED_PATCH) return dropUnprovenEntity(kind, id);
                return cachePatchedEntity(kind, id, next, token, snapshot);
            }

            /** The list form of patchProvenEntity: one cached list snapshot whose
             * rows carry no revision. An unproven snapshot is dropped and its
             * domain generation advanced, so a GET already in flight cannot
             * republish it. Returns false only when a required write failed.
             * @param {string} listKey
             * @param {string} domain
             * @param {number} ackRevision
             * @param {PrksSyncOperation} op
             * @param {(rows: PrksRow[]) => boolean} agrees
             * @param {(rows: PrksRow[]) => unknown} mutate
             * @returns {Promise<boolean>}
             */
            async function patchProvenList(listKey, domain, ackRevision, op, agrees, mutate) {
                const token = advanceDomainGeneration(domain);
                const cached = await requireStore().getList(listKey).catch(function () { return null; });
                if (!cached || !isRows(cached.value)) return true;
                const plan = reconcileCore.planAck({
                    ackRevision, agrees: !!agrees(cached.value),
                    observedOrder: readOrderOf(cached), operationOrder: operationOrderOf(op),
                });
                if (plan === 'unproven') {
                    /* The domain token stops a GET already in flight; a later
                     * offline read skips the list while it is being dropped, and
                     * a snapshot that could not be dropped keeps the operation
                     * queued. */
                    return dropUnprovenList(listKey);
                }
                if (plan !== 'apply') return true;
                const next = mutate(cached.value);
                if (next === null) return true;
                if (next === UNSTATED_PATCH) return dropUnprovenList(listKey);
                return cachePatchedList(listKey, next, domain, token, cached);
            }

            /** The revision `pick` finds in a cached revision projection, or null.
             * @template {string} K
             * @param {K} kind
             * @param {string} id
             * @param {(value: PrksCachedEntity<K>) => unknown} pick
             */
            async function heldRevision(kind, id, pick) {
                const held = await requireStore().getEntity(kind, id).catch(function () { return null; });
                const entry = held && held.value ? pick(held.value) : null;
                if (entry && typeof entry === 'object' && 'revision' in entry) return entry.revision;
                return entry;
            }

            /** A superseded ACK leaves the newer state held. A body cached from a
             * read that began before that state was cached may be older than it,
             * and an editor would pair the two, so it is dropped (#1681). `copies`
             * are other entries and `lists` the lists that carry the value,
             * judged the same way.
             * @param {string} stateKind
             * @param {string} bodyKind
             * @param {string} id
             * @param {Array<[string, string]>} [copies]
             * @param {string[]} [lists]
             * @returns {Promise<boolean>}
             */
            function dropBodyOlderThanState(stateKind, bodyKind, id, copies, lists) {
                /** @type {Array<[string, string]>} */
                const keys = [[bodyKind, id]];
                keys.push(...(copies || []));
                return dropOlderThanState(stateKind, id, keys, lists || []);
            }

            /** The entries and lists read before the newer state of `id` was stored.
             * @param {string} stateKind
             * @param {string} id
             * @param {Array<[string, string]>} keys
             * @param {string[]} listKeys
             * @returns {Promise<boolean>}
             */
            async function dropOlderThanState(stateKind, id, keys, listKeys) {
                const db = requireStore();
                const missing = function () { return null; };
                const [state, ...held] = await Promise.all([[stateKind, id], ...keys].map(([kind, key]) =>
                    db.getEntity(kind, key).catch(missing)));
                const heldLists = await Promise.all(listKeys.map(key => db.getList(key).catch(missing)));
                /** @param {{ readClock?: unknown } | null} copy */
                const older = copy => !!copy && !(state && isSafeInteger(copy.readClock) &&
                    isSafeInteger(state.version) && copy.readClock >= state.version);
                const results = await Promise.all([
                    ...keys.map(([kind, key], i) => (older(held[i]) ? dropUnprovenEntity(kind, key) : true)),
                    ...listKeys.map((key, i) => (older(heldLists[i]) ? dropUnprovenList(key) : true)),
                ]);
                return results.every(Boolean);
            }

            /** Drops each cached copy that disagrees with a newer state: it
             * cannot be proven newer than that state. Each check also gets the
             * copy's envelope.
             * @param {Array<[string, string, (value: PrksRecord, held: CopyEnvelope) => boolean]>} entities
             * @param {Array<[string, (rows: unknown[], held: CopyEnvelope) => boolean]>} [lists]
             * @returns {Promise<boolean>}
             */
            async function dropDisagreeing(entities, lists) {
                const db = requireStore();
                const results = await Promise.all([
                    ...entities.map(async function ([kind, id, agrees]) {
                        const held = await db.getEntity(kind, id).catch(function () { return null; });
                        return !held || !held.value || agrees(held.value, held) || dropUnprovenEntity(kind, id);
                    }),
                    ...(lists || []).map(async function ([listKey, agrees]) {
                        const held = await db.getList(listKey).catch(function () { return null; });
                        return !held || !isRows(held.value) || agrees(held.value, held) || dropUnprovenList(listKey);
                    }),
                ]);
                return results.every(Boolean);
            }

            /** @param {string} workId @param {(work: PrksRecord) => boolean} agrees */
            function dropDisagreeingWork(workId, agrees) {
                return dropDisagreeing([['work', workId, agrees]]);
            }

            /** The Work, its browse rows and the summaries that embed it, each
             * dropped when it disagrees with a newer state.
             * @param {string} workId
             * @param {(row: PrksRecord, held: CopyEnvelope) => boolean} agrees
             * @returns {Promise<boolean>}
             */
            async function dropWorkCopies(workId, agrees) {
                /** @param {unknown[]} rows @param {CopyEnvelope} held */
                const rowsAgree = (rows, held) => rows.every(row => !isRow(row) || row.id !== workId || agrees(row, held));
                /** @type {Array<[string, string, (value: PrksRecord, held: CopyEnvelope) => boolean]>} */
                const entities = [['work', workId, agrees]];
                const db = requireStore();
                for (const spec of SUMMARY_ENTITIES) {
                    if (typeof db.getEntitiesByKind !== 'function') continue;
                    const cached = await db.getEntitiesByKind(spec.kind).catch(function () { return null; });
                    if (!Array.isArray(cached)) return false;
                    for (const row of cached) {
                        if (!row || !row.value) continue;
                        entities.push([spec.kind, row.id, (value, held) => {
                            const summaries = spec.rows(value);
                            return !isList(summaries) || rowsAgree(summaries, held);
                        }]);
                    }
                }
                return dropDisagreeing(entities,
                    Object.values(FIELD_PROJECTION_LISTS).map(listKey => [listKey, rowsAgree]));
            }

            /** True when a revision projection proves the ACK older than it holds.
             * @param {unknown} ackRevision
             * @param {unknown} heldRevision
             */
            function superseded(ackRevision, heldRevision) {
                return reconcileCore.isRevision(heldRevision) && reconcileCore.decideAck({
                    ackRevision, heldRevision,
                }) === 'superseded';
            }

            /**
             * A Group the server has accepted.
             *
             * The acknowledgement carries the stored row, so the catalogue is
             * PATCHED rather than dropped -- discarding it would leave an offline
             * device with no Group list at all, which is the one thing it cannot
             * refetch. The sync-state projection is written too: a group that has
             * just been created has every field at revision 0 and no members, which
             * is KNOWN rather than assumed, and is what lets the next edit be made
             * before anything else is read.
             * @param {PrksPersonGroupAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcileCreatedPersonGroup(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const group = result && result.group;
                if (!isRecordOf(group, result.group_id)) return false;
                const rows = await cachedGroupRows();
                /* A create of an existing Group answers with the row as it is
                 * now, whose member count may already include memberships
                 * committed after this catalogue was read (which a later
                 * membership ACK would then count again). */
                if (!await placeCreatedRow(rows, group, result, op, PERSON_GROUPS_LIST_KEY,
                    DOMAIN_PERSON_GROUPS, current => writeGroupRows(current.concat([group]), current))) return false;
                const newState = root.prksNewPersonGroupState;
                if (result.changed && typeof newState === 'function') {
                    if (!await patchEntity('person-group-state', group.id,
                        held => (seededState(held, group.id, 'prksIsPersonGroupStateShape')
                            ? null : newState(group.id)))) return false;
                }
                if (result.changed && !await seedEditBase('person-group-edit-base', group,
                    root.PRKS_PERSON_GROUP_FIELDS)) return false;
                return true;
            }

            /**
             * One Group field the server has applied.
             *
             * The value comes from the OPERATION, not the answer: a description has
             * no length bound worth echoing into a ledger with no retention policy,
             * so the acknowledgement omits it and the client reads the
             * authoritative copy out of its own immutable payload.
             * @param {PrksRevisioned<PrksPersonGroupAck>} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePersonGroupField(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.group_id;
                const field = result.field;
                if (!root.prksIsSupportedPersonGroupField ||
                    !root.prksIsSupportedPersonGroupField(field)) return false;
                if (typeof root.prksCanonicalPersonGroupFieldValue !== 'function') return false;
                /* The server stores the canonical text. An edit base, row or chip
                 * holding the payload would not match what a later read shows. */
                const canonical = root.prksCanonicalPersonGroupFieldValue(field,
                    String((op && op.payload && op.payload.value) || ''));
                const value = field === 'parent_id' ? (canonical || null) : canonical;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* The edit base moves along this device's own write even when a
                 * newer read holds the field: left at the write's base, the next
                 * Edit would conflict with this write. */
                const moveEditBase = () => patchEditBase('person-group-edit-base', id, field, canonical, op, ackRevision);
                /* Shared ordering rule (#1425, #1079): the field revision in
                 * person-group-state decides first; an older ACK touches no
                 * catalogue row, detail or chip. */
                const stateEnvelope = await store.getEntity('person-group-state', id).catch(function () { return null; });
                const held = stateEnvelope && stateEnvelope.value && stateEnvelope.value.fields &&
                    stateEnvelope.value.fields[field];
                if (held && superseded(ackRevision, held.revision)) {
                    if (!await moveEditBase() ||
                        !await dropBodyOlderThanState('person-group-state', 'person-group', id, [],
                            [PERSON_GROUPS_LIST_KEY])) return false;
                    /* Chips that embed the name are swept, not patched. */
                    if (field === 'name' && result.changed) markPeopleChanged();
                    return true;
                }
                if (!await patchEntity('person-group-state', id, function (state) {
                    if (typeof root.prksIsPersonGroupStateShape === 'function' &&
                        !root.prksIsPersonGroupStateShape(state, id)) return null;
                    const entry = state.fields[field];
                    if (!entry || superseded(ackRevision, entry.revision)) return null;
                    const next = Object.assign({}, state,
                        { fields: Object.assign({}, state.fields) });
                    next.fields[field] = { revision: ackRevision };
                    return next;
                })) return false;
                if (!await moveEditBase()) return false;
                /** @param {PrksRow} row */
                const sameValue = row => (field === 'parent_id' ? (row[field] || null) : row[field]) === value;
                if (!await patchProvenList(PERSON_GROUPS_LIST_KEY, DOMAIN_PERSON_GROUPS, ackRevision, op,
                    rows => rows.every(row => !row || row.id !== id || sameValue(row)),
                    function (rows) {
                        if (!rows.some(row => row && row.id === id)) return null;
                        return rows.map(function (row) {
                            if (!row || row.id !== id) return row;
                            const next = Object.assign({}, row);
                            next[field] = value;
                            return next;
                        });
                    })) return false;
                if (field === 'parent_id') {
                    /* The cached detail carries a `parent` OBJECT, which this
                     * acknowledgement does not name -- there is no precise patch to
                     * make, and reconciliation only runs while connected, which is
                     * exactly when a refetch is affordable. */
                    if (!await dropStaleEntity('person-group', id)) return false;
                } else {
                    if (!await patchProvenEntity('person-group', id, ackRevision, op,
                        group => group.id === id && sameValue(group),
                        function (group) {
                            if (!group || group.id !== id) return null;
                            const next = Object.assign({}, group);
                            next[field] = value;
                            return next;
                        })) return false;
                }
                if (field === 'name') {
                    /* A group chip carries the NAME, and chips are embedded in the
                     * People index rows and in every cached Person detail. The rows
                     * this device holds are patched; a Person snapshot is keyed by
                     * id and there is no list of them to walk, so the People domain
                     * is staled for those. */
                    if (!await patchProvenList(PEOPLE_LIST_KEY, DOMAIN_PEOPLE, ackRevision, op,
                        rows => rows.every(row => !row || !Array.isArray(row.groups) ||
                            row.groups.every(g => !g || g.id !== id || g.name === canonical)),
                        rows => rows.map(function (row) {
                            if (!row || !Array.isArray(row.groups)) return row;
                            if (!row.groups.some(g => g && g.id === id)) return row;
                            return Object.assign({}, row, {
                                groups: row.groups.map(g => (g && g.id === id
                                    ? Object.assign({}, g, { name: canonical }) : g)),
                            });
                        }))) return false;
                    markDomainChanged(DOMAIN_PEOPLE, {
                        entityKinds: ['person'], listKeys: [],
                    });
                }
                return true;
            }

            /** Writes one membership pair into both membership projections. A
             * projection that holds a later pair keeps it, and `onNewer` is called.
             * `held` are the pairs the caller read in this scope: a projection that
             * already holds this pair is not rewritten, so its fence stays and a
             * read of its other entries can still publish.
             * @param {string} groupId
             * @param {string} personId
             * @param {number} revision
             * @param {boolean} present
             * @param {(() => void) | null} onNewer
             * @param {[PrksMembershipPair | null | undefined, PrksMembershipPair | null | undefined]} held
             * @returns {Promise<boolean[]>}
             */
            function writeMembershipPair(groupId, personId, revision, present, onNewer, held) {
                /** @param {PrksMembershipPair | null | undefined} pair */
                const holds = pair => !!pair && pair.revision === revision && (pair.present === true) === present;
                /** @param {{ revision: number } | null | undefined} pair */
                const kept = pair => {
                    if (!pair || !superseded(revision, pair.revision)) return false;
                    if (onNewer) onNewer();
                    return true;
                };
                return Promise.all([holds(held[0]) ? true : patchEntity('person-group-state', groupId, function (state) {
                    if (typeof root.prksIsPersonGroupStateShape === 'function' &&
                        !root.prksIsPersonGroupStateShape(state, groupId)) return null;
                    if (kept((state.members || []).find(m => m && m.person_id === personId))) return null;
                    const members = (state.members || [])
                        .filter(m => m.person_id !== personId)
                        .concat([{ person_id: personId, revision: revision, present: present }]);
                    members.sort((a, b) => a.person_id.localeCompare(b.person_id));
                    return Object.assign({}, state, { members: members });
                }), holds(held[1]) ? true : patchEntity('person-group-memberships', personId, function (state) {
                    if (typeof root.prksIsPersonGroupMembershipStateShape === 'function' &&
                        !root.prksIsPersonGroupMembershipStateShape(state, personId)) return null;
                    if (kept((state.groups || []).find(g => g && g.group_id === groupId))) return null;
                    const groups = (state.groups || [])
                        .filter(g => g.group_id !== groupId)
                        .concat([{ group_id: groupId, revision: revision, present: present }]);
                    groups.sort((a, b) => a.group_id.localeCompare(b.group_id));
                    return Object.assign({}, state, { groups: groups });
                })]);
            }

            /** One membership the server has applied, in both directions.
             * @param {PrksPersonGroupMemberAck} result
             * @param {PrksSyncOperation} op
             */
            async function reconcilePersonGroupMember(result, op) {
                if (!store || !await store.isAvailable()) return false;
                const groupId = result.group_id;
                const personId = result.person_id;
                const present = result.present === true;
                if (!reconcileCore.isRevision(result.server_revision)) return false;
                const ackRevision = result.server_revision;
                /* Shared ordering rule (#1425, #1079): the pair revision in EITHER
                 * membership projection proves an older ACK superseded. Then the
                 * ACK moves no presence, count or chip, and the other projection
                 * takes the newer pair (#1681). */
                const [groupState, personState] = await Promise.all([
                    store.getEntity('person-group-state', groupId).catch(function () { return null; }),
                    store.getEntity('person-group-memberships', personId).catch(function () { return null; }),
                ]);
                const groupPair = groupState && groupState.value && Array.isArray(groupState.value.members)
                    ? groupState.value.members.find(m => m && m.person_id === personId) : null;
                const personPair = personState && personState.value && Array.isArray(personState.value.groups)
                    ? personState.value.groups.find(g => g && g.group_id === groupId) : null;
                let newest = null;
                for (const pair of [groupPair, personPair]) {
                    if (pair && superseded(ackRevision, pair.revision) &&
                        (!newest || pair.revision > newest.revision)) newest = pair;
                }
                if (newest) {
                    if (!(await writeMembershipPair(groupId, personId, newest.revision,
                        newest.present === true, null, [groupPair, personPair])).every(Boolean)) return false;
                    /* Copies that disagree with the newer pair are dropped; a count
                     * cannot be checked, so a catalogue read before it goes too. */
                    const isMember = newest.present === true;
                    /** @param {PrksRecord} row */
                    const chipAgrees = row => !isList(row.groups) ||
                        row.groups.some(g => isRow(g) && g.id === groupId) === isMember;
                    return await dropDisagreeing([
                        ['person-group', groupId, value => !Array.isArray(value.members) ||
                            value.members.some(m => m && m.id === personId) === isMember],
                        ['person', personId, chipAgrees],
                    ], [[PEOPLE_LIST_KEY, rows => rows.every(row => !isRow(row) || row.id !== personId ||
                        chipAgrees(row))]]) &&
                        (newest === groupPair
                            ? dropOlderThanState('person-group-state', groupId, [], [PERSON_GROUPS_LIST_KEY])
                            : dropOlderThanState('person-group-memberships', personId, [], [PERSON_GROUPS_LIST_KEY]));
                }
                /* A pair already at this revision and presence was reconciled
                 * before (a ledger replay) or read after the change: either way a
                 * count patched since may already include it. */
                /** @param {{ revision: number, present: boolean } | null | undefined} pair */
                const sameRevision = pair => !!pair && pair.revision === ackRevision && pair.present === present;
                /* With neither projection cached, nothing records that this ACK
                 * was counted: a retry after a later failure would count it again. */
                const remembered = !!(groupState && groupState.value) || !!(personState && personState.value);
                const countUncertain = !remembered || sameRevision(groupPair) || sameRevision(personPair);
                /* The guard above read both projections before either write; a
                 * newer read published in between is checked again inside each
                 * write. A projection already past this ACK is not regressed, and
                 * then nothing further moves: that read already counts it. */
                let overtaken = false;
                const recorded = await writeMembershipPair(groupId, personId, ackRevision, present,
                    function () { overtaken = true; }, [groupPair, personPair]);
                /* The count is patched only once a projection records the ACK. */
                if (recorded.includes(false)) return false;
                if (overtaken || !result.changed) return true;
                const people = await store.getList(PEOPLE_LIST_KEY)
                    .catch(function () { return null; });
                const peopleRows = people && isRows(people.value) ? people.value : null;
                const person = peopleRows
                    ? peopleRows.find(row => row && row.id === personId) : null;
                const rows = await cachedGroupRows();
                const group = rows ? rows.find(row => row && row.id === groupId) : null;
                /* A count delta is only right on a count read BEFORE this change:
                 * a catalogue read after it already counts it, so an unproven
                 * catalogue is dropped instead of counted twice. */
                if (group && countUncertain) {
                    advanceDomainGeneration(DOMAIN_PERSON_GROUPS);
                    if (!await dropUnprovenList(PERSON_GROUPS_LIST_KEY)) return false;
                } else if (group && !await patchProvenList(PERSON_GROUPS_LIST_KEY, DOMAIN_PERSON_GROUPS,
                    ackRevision, op, () => false,
                    groupRows => groupRows.map(function (row) {
                        if (!row || row.id !== groupId) return row;
                        return Object.assign({}, row, {
                            member_count: Math.max(0,
                                Number(row.member_count || 0) + (present ? 1 : -1)),
                        });
                    }))) return false;
                /** @param {PrksRow} row */
                const hasChip = row => isList(row.groups) && row.groups.some(g => isRow(g) && g.id === groupId);
                /* The chip names the group as the server stored it when it
                 * applied this membership, at the name's own revision. The name
                 * is revisioned apart from the membership, so it is used only
                 * when no newer name is held: a delayed or replayed ACK after a
                 * rename must not bring the old name back. A name the ACK does
                 * not state or cannot prove current is never guessed: a row that
                 * would need the chip is dropped for the next read instead. */
                const heldName = groupState && groupState.value && groupState.value.fields &&
                    groupState.value.fields.name;
                /* The catalogue row and the Group detail name the Group without a
                 * revision. A name they disagree with is ordered by read order
                 * alone: a snapshot read before this operation is older than the
                 * ACK, and one read after it cannot be ordered, so the chip is not
                 * asserted (#1452 review). */
                const groupDetail = await store.getEntity('person-group', groupId)
                    .catch(function () { return null; });
                const nameEvidence = [
                    { value: group, observedOrder: rows ? reconcileCore.observedOrder(rows) : null },
                    { value: groupDetail && groupDetail.value, observedOrder: readOrderOf(groupDetail) },
                ].filter(entry => entry.value && typeof entry.value.name === 'string');
                const nameKnown = typeof result.group_name === 'string' &&
                    reconcileCore.isRevision(result.group_name_revision) &&
                    !(heldName && superseded(result.group_name_revision, heldName.revision)) &&
                    nameEvidence.every(entry => reconcileCore.planAck({
                        ackRevision: result.group_name_revision,
                        agrees: !!entry.value && entry.value.name === result.group_name,
                        observedOrder: entry.observedOrder, operationOrder: operationOrderOf(op),
                    }) !== 'unproven');
                const chip = nameKnown ? { id: groupId, name: result.group_name } : null;
                /* The People fence moves even with no row to patch: a People read
                 * started before this ACK must not publish its older rows after it. */
                if (!person) advanceDomainGeneration(DOMAIN_PEOPLE);
                else if (!await patchProvenList(PEOPLE_LIST_KEY, DOMAIN_PEOPLE, ackRevision, op,
                    peopleList => peopleList.every(row => !row || row.id !== personId || hasChip(row) === present),
                    peopleList => {
                        if (present && !chip) return UNSTATED_PATCH;
                        return peopleList.map(function (row) {
                            if (!row || row.id !== personId) return row;
                            const chips = Array.isArray(row.groups) ? row.groups : [];
                            const without = chips.filter(g => !g || g.id !== groupId);
                            return Object.assign({}, row,
                                { groups: present ? without.concat([chip]) : without });
                        });
                    })) return false;
                /* The Group detail embeds whole People rows and the Person detail
                 * embeds group chips. Both are patched from what this device
                 * already holds; neither is invented when it does not. */
                if (!await patchProvenEntity('person-group', groupId, ackRevision, op,
                    value => Array.isArray(value.members) &&
                        value.members.some(m => m && m.id === personId) === present,
                    function (value) {
                    if (!value || value.id !== groupId) return null;
                    const members = Array.isArray(value.members) ? value.members : [];
                    if (present) {
                        if (members.some(m => m && m.id === personId)) return null;
                        if (!person) return null;
                        const next = Object.assign({}, value,
                            { members: members.concat([person]) });
                        next.member_count = next.members.length;
                        return next;
                    }
                    const remaining = members.filter(m => !m || m.id !== personId);
                    if (remaining.length === members.length) return null;
                    const next = Object.assign({}, value, { members: remaining });
                    next.member_count = remaining.length;
                    return next;
                })) return false;
                if (!await patchProvenEntity('person', personId, ackRevision, op,
                    value => hasChip(value) === present,
                    function (value) {
                    if (!value || value.id !== personId) return null;
                    const chips = Array.isArray(value.groups) ? value.groups : [];
                    const without = chips.filter(g => !g || g.id !== groupId);
                    if (present) {
                        if (without.length !== chips.length) return null;
                        if (!chip) return UNSTATED_PATCH;
                        return Object.assign({}, value, { groups: chips.concat([chip]) });
                    }
                    if (without.length === chips.length) return null;
                    return Object.assign({}, value, { groups: without });
                })) return false;
                return true;
            }

            /**
             * A Group the server has removed.
             *
             * Its children are reparented to its own parent, exactly as the
             * canonical delete does -- the effective hierarchy the user was already
             * looking at becomes the acknowledged one, rather than briefly growing
             * an orphan.
             * @param {PrksPersonGroupAck} result
             */
            async function reconcileDeletedPersonGroup(result) {
                if (!store || !await store.isAvailable()) return false;
                const id = result.group_id;
                const rows = await cachedGroupRows();
                if (rows) {
                    const gone = rows.find(row => row && row.id === id);
                    const inherited = gone ? (gone.parent_id || null) : null;
                    const remaining = rows
                        .filter(row => row && row.id !== id)
                        .map(row => (row.parent_id === id
                            ? Object.assign({}, row, { parent_id: inherited }) : row));
                    if (!await writeGroupRows(remaining, rows)) return false;
                }
                if (!await dropStaleEntities([['person-group', id], ['person-group-state', id],
                    ['person-group-edit-base', id]])) return false;
                const people = await store.getList(PEOPLE_LIST_KEY)
                    .catch(function () { return null; });
                const peopleRows = people && isRows(people.value) ? people.value : null;
                if (peopleRows && peopleRows.some(row => row && Array.isArray(row.groups) &&
                        row.groups.some(g => g && g.id === id))) {
                    const token = advanceDomainGeneration(DOMAIN_PEOPLE);
                    const patched = peopleRows.map(function (row) {
                        if (!row || !Array.isArray(row.groups)) return row;
                        const without = row.groups.filter(g => !g || g.id !== id);
                        return without.length === row.groups.length
                            ? row : Object.assign({}, row, { groups: without });
                    });
                    if (!await cachePatchedList(PEOPLE_LIST_KEY, patched,
                        DOMAIN_PEOPLE, token, people)) return false;
                }
                /* Every cached Person detail may carry this group's chip, and there
                 * is no list of them to walk. */
                markDomainChanged(DOMAIN_PEOPLE, {
                    entityKinds: ['person'], listKeys: [],
                });
                return true;
            }

            /* An unproven cached value must go before its operation retires: it
             * is fenced from publication and reads at once, and the result is
             * whether the deletion COMMITTED. False keeps the operation, so a
             * replay deletes it again; retiring it instead would let a reload
             * serve the stale value with nothing left to overlay or retry. */
            /** Until the page ends, no read serves or rewrites this entity's cached value.
             * @param {string} kind
             * @param {string} id
             */
            function fenceEntity(kind, id) {
                const key = entityKey(kind, id);
                entityCoherence.set(key, currentEntityGeneration(kind, id) + 1);
                ineligibleEntities.add(key);
                const owner = {};
                entityFenceOwners.set(key, owner);
                afterCommit(function () {}, null, function () {
                    if (entityFenceOwners.get(key) !== owner) return;
                    entityFenceOwners.delete(key);
                    ineligibleEntities.delete(key);
                });
            }

            /** @param {string} kind */
            function fenceKind(kind) {
                raiseKindFloor(kind);
                ineligibleKinds.add(kind);
                const floor = kindFloor.get(kind);
                afterCommit(function () {}, null, function () {
                    if (kindFloor.get(kind) === floor) ineligibleKinds.delete(kind);
                });
            }

            /**
             * @param {string} kind
             * @param {string} id
             * @returns {Promise<boolean>}
             */
            function dropUnprovenEntity(kind, id) {
                fenceEntity(kind, id);
                return invalidateEntity(kind, id).then(function (ok) {
                    if (ok !== true) return false;
                    /* The deletion fences the key in the shared cache: a value
                     * written there later comes from a read begun after it. */
                    afterCommit(function () { ineligibleEntities.delete(entityKey(kind, id)); });
                    afterCommit(function () { refillDroppedWork(kind, id); });
                    return true;
                });
            }

            /** A value the ACK made stale MUST be gone before the operation
             * retires (#1509). One that could not be deleted stays unservable
             * until a read replaces it, and the operation stays queued for a
             * replay to delete it.
             * @param {string} kind
             * @param {string} id
             * @returns {Promise<boolean>}
             */
            function dropStaleEntity(kind, id) {
                fenceEntity(kind, id);
                return invalidateEntity(kind, id).then(function (ok) {
                    if (ok !== true) return false;
                    afterCommit(function () { ineligibleEntities.delete(entityKey(kind, id)); });
                    return true;
                });
            }

            /** Every cached record of `kinds`, for a change that stales records
             * this device cannot name. True only when every sweep committed.
             * Each kind is fenced first: a read started before the sweep cannot
             * publish after it, and a kind whose sweep failed is served by no
             * reader until a later sweep of it commits.
             * @param {readonly string[]} kinds
             */
            async function dropStaleKinds(kinds) {
                let dropped = true;
                for (let i = 0; i < kinds.length; i += 1) {
                    const kind = String(kinds[i]);
                    fenceKind(kind);
                    if (await Promise.resolve(requireStore().deleteEntitiesByKind(kind))
                        .catch(function () { return false; })) {
                        afterCommit(function () { ineligibleKinds.delete(kind); });
                    } else {
                        dropped = false;
                    }
                }
                return dropped;
            }

            /** dropStaleEntity for every pair; true only when all of them went.
             * @param {ReadonlyArray<readonly [string, string]>} pairs
             */
            async function dropStaleEntities(pairs) {
                let dropped = true;
                for (let i = 0; i < pairs.length; i += 1) {
                    if (!await dropStaleEntity(pairs[i][0], pairs[i][1])) dropped = false;
                }
                return dropped;
            }

            /** Remove a disposable entity snapshot. Never changes connectivity or server state.
             * @param {string} kind
             * @param {string} id
             * @param {string} [sweep] names the deletion for reads sent after it
             * @returns {Promise<boolean>}
             */
            function invalidateEntity(kind, id, sweep) {
                if (!store || typeof store.deleteEntity !== 'function') return Promise.resolve(false);
                try {
                    return Promise.resolve(store.deleteEntity(kind, id, sweep)).catch(function () {
                        return false;
                    });
                } catch (_e) {
                    return Promise.resolve(false);
                }
            }

            /**
             * Call immediately after a successful canonical mutation. This must
             * happen before any UI ownership test. The returned token gates a
             * later complete Work GET so an older response cannot undo a newer
             * invalidation. `options.refill`: the page still shows this Work and
             * no owner will read it again, so it is re-read like a dropped one.
             * @param {string} kind
             * @param {string} id
             * @param {{ refill?: boolean }} [options]
             */
            function markEntityChanged(kind, id, options) {
                const key = entityKey(kind, id);
                const next = currentEntityGeneration(kind, id) + 1;
                entityCoherence.set(key, next);
                ineligibleEntities.add(key);
                entityFenceOwners.delete(key);
                const sweep = SWEEP_PREFIX + (sweepCount += 1);
                const before = entityInvalidation.get(key);
                entityInvalidation.set(key, { generation: next, sweeps: (before ? before.sweeps : []).concat(sweep) });
                const dropped = invalidateEntity(kind, id, sweep);
                const settled = function () {
                    const held = entityInvalidation.get(key);
                    if (held && held.generation === next) entityInvalidation.delete(key);
                };
                void dropped.then(function () { afterCommit(settled, settled); });
                if (options && options.refill) {
                    void dropped.then(function (ok) {
                        if (ok === true) afterCommit(function () { refillDroppedWork(kind, id); });
                    });
                }
                return next;
            }

            /** The list form of dropUnprovenEntity: unservable at once, and the
             * result is whether the deletion committed. A failed deletion keeps
             * the snapshot unservable for this session.
             * @param {string} listKey
             * @returns {Promise<boolean>}
             */
            function dropUnprovenList(listKey) {
                const next = (listFences.get(listKey) || 0) + 1;
                listFences.set(listKey, next);
                ineligibleLists.add(listKey);
                afterCommit(function () {}, null, function () {
                    if (listFences.get(listKey) === next) ineligibleLists.delete(listKey);
                });
                return invalidateList(listKey).then(function (ok) {
                    if (ok !== true) return false;
                    afterCommit(function () { ineligibleLists.delete(listKey); });
                    return true;
                });
            }

            /** Remove a disposable list snapshot. Never changes connectivity or server state.
             * @param {string} listKey
             * @param {string} [sweep] the domain sweep this deletion belongs to
             * @returns {Promise<boolean>}
             */
            /** @param {string} listKey @param {string} [sweep] @param {number | null} [after] as for cacheScope's `since` */
            function invalidateList(listKey, sweep, after) {
                if (!store || typeof store.deleteList !== 'function') return Promise.resolve(false);
                try {
                    return Promise.resolve(store.deleteList(listKey, sweep, after)).catch(function () {
                        return false;
                    });
                } catch (_e) {
                    return Promise.resolve(false);
                }
            }

            /**
             * Entity cache publication gated on BOTH its own entity generation and
             * its domain generation. A write that finishes after a domain
             * invalidation swept the store could otherwise survive as a stale row
             * that becomes servable again the moment cleanup unblocks the domain,
             * so such a write is removed again rather than published.
             * @param {string} kind
             * @param {string} id
             * @param {unknown} value
             * @param {number} coherenceToken
             * @param {string} domain
             * @param {number} domainToken
             * @param {PrksSyncOrder | null} readOrder
             * @param {PrksServerRead} serverRead
             * @returns {Promise<boolean>}
             */
            async function cacheEntityForDomain(kind, id, value, coherenceToken, domain, domainToken, readOrder,
                serverRead) {
                await newerSweepSettled(domain, domainToken, serverRead);
                if (!domainCacheEligible(domain, domainToken, serverRead)) return false;
                return cacheEntityIfCurrent(kind, id, value, coherenceToken, readOrder, serverRead).then(function (ok) {
                    if (!ok) return false;
                    if (storedReadStays(domain, domainToken, serverRead)) return true;
                    ineligibleEntities.add(entityKey(kind, id));
                    entityFenceOwners.delete(entityKey(kind, id));
                    void invalidateEntity(kind, id);
                    return false;
                });
            }

            /** Same publication gate as cacheEntityForDomain, for a named list snapshot.
             * @param {string} listKey
             * @param {unknown} value
             * @param {string} domain
             * @param {number} domainToken
             * @param {PrksSyncOrder | null} [readOrder]
             * @param {PrksServerRead} [serverRead] only for the answer of a server GET
             * @param {{ readonly readClock?: number | null } | null} [basis] the cached list `value` was patched from
             * @returns {Promise<boolean>}
             */
            async function cacheListForDomain(listKey, value, domain, domainToken, readOrder, serverRead, basis) {
                if (!store || typeof store.putList !== 'function') return false;
                await newerSweepSettled(domain, domainToken, serverRead);
                if (!domainCacheEligible(domain, domainToken, serverRead)) return false;
                const absence = absenceKey(null, listKey);
                if (!writeAfterAbsence(absence, serverRead, basis)) {
                    return serverRead ? false : dropOverAbsence(null, listKey);
                }
                const answered = answeredAbsent.get(absence);
                const read = overAbsence(answered, serverRead);
                try {
                    return Promise.resolve(store.putList(listKey, value, '', readOrder || null, read, basis || null))
                        .then(function (ok) {
                            if (!ok) return false;
                            if (storedReadStays(domain, domainToken, serverRead)) {
                                afterCommit(function () {
                                    if (answeredAbsent.has(absence)) {
                                        if (answeredAbsent.get(absence) !== answered || !retiresAbsence(read)) return;
                                        answeredAbsent.delete(absence);
                                    }
                                    settleCleanups(absence);
                                    ineligibleLists.delete(listKey);
                                });
                                return true;
                            }
                            void invalidateList(listKey);
                            return false;
                        })
                        .catch(function () {
                            return false;
                        });
                } catch (_e) {
                    return Promise.resolve(false);
                }
            }

            /**
             * Call immediately after a successful canonical mutation whose effect
             * spans a whole cached read model rather than one row. The generation
             * bump and the fallback block are synchronous, so the stale domain is
             * ineligible the instant the mutation was acknowledged -- long before
             * the IndexedDB sweep settles. The domain unblocks only when the sweep
             * for this same generation completes successfully; a failed sweep
             * leaves it conservatively blocked (unavailable beats known-stale) and
             * a superseded generation may never settle a newer one.
             * @param {string} domain
             * @param {PrksDomainSpec} [spec]
             */
            function markDomainChanged(domain, spec) {
                const key = String(domain);
                const given = spec && typeof spec === 'object' ? spec : {};
                blockedDomains.add(key);
                if (key === DOMAIN_NOTE_MENTIONS && typeof root.prksNoteMentionsChanged === 'function') {
                    root.prksNoteMentionsChanged();
                }
                const before = domainInvalidation.get(key);
                /* This sweep settles the domain, so it also owes what an earlier
                 * sweep failed to delete or may still fail to. */
                const owed = [unsweptDomains.get(key), before && before.spec, given];
                /** @param {'entityKinds' | 'listKeys'} field @returns {string[]} */
                const union = field => Array.from(new Set(owed.flatMap(entry =>
                    (entry && Array.isArray(entry[field]) ? entry[field] : []))));
                const kinds = union('entityKinds');
                const listKeys = union('listKeys');
                /* A kept read must be newer than every change this sweep stands
                 * for; an obligation without a clock keeps nothing. */
                /* A recorded obligation replayed by sweepUnswept keeps its own cutoff. */
                const own = 'since' in given ? given.since : since;
                const cutoffs = [own, ...owed.slice(0, 2).filter(Boolean).map(entry => entry && entry.since)];
                const cutoff = cutoffs.every(isSafeInteger) ? Math.max(...cutoffs.map(Number)) : null;
                /** @type {PrksDomainSpec} */
                const options3 = { entityKinds: kinds, listKeys, since: cutoff };
                const keep = Array.isArray(given.keepEntities) ? given.keepEntities : [];
                const next = setDomainGeneration(key, cutoff);
                const sweep = SWEEP_PREFIX + (sweepCount += 1);
                latestSweeps.set(key, sweep);
                unsweptDomains.delete(key);
                /* A newer sweep already covers this one, so only the newest records a failure. */
                const owe = function () {
                    if (latestSweeps.get(key) === sweep) unsweptDomains.set(key, options3);
                };
                /** @type {(ok: boolean) => void} */
                let settleCommitted = function () {};
                /** @type {Promise<boolean>} */
                const committed = new Promise(function (resolve) { settleCommitted = resolve; });
                /** @type {Array<Promise<boolean>>} */
                const jobs = [];
                kinds.forEach(function (kind) {
                    if (!store || typeof store.deleteEntitiesByKind !== 'function') {
                        jobs.push(Promise.resolve(!store));
                        return;
                    }
                    jobs.push(
                        Promise.resolve(store.deleteEntitiesByKind(kind, sweep, cutoff, keep)).catch(function () {
                            return false;
                        })
                    );
                });
                listKeys.forEach(function (listKey) {
                    if (!store || typeof store.deleteList !== 'function') {
                        jobs.push(Promise.resolve(!store));
                        return;
                    }
                    jobs.push(invalidateList(listKey, sweep, cutoff));
                });
                const cleanup = (jobs.length ? Promise.all(jobs) : Promise.resolve([]))
                    .then(function (results) {
                        return results.every(function (ok) {
                            return ok !== false;
                        });
                    })
                    .catch(function () {
                        return false;
                    });
                /* Registered now, so a unit that commits before the sweep settles still runs it. */
                afterCommit(function () {
                    void cleanup.then(function (ok) {
                        settleCommitted(ok);
                        if (!ok) {
                            owe();
                            return;
                        }
                        // Only the current generation may settle the domain: an
                        // older invalidation completing later must never unblock,
                        // reset, or publish eligibility for a newer one.
                        if (currentDomainGeneration(key) !== next) return;
                        blockedDomains.delete(key);
                        domainInvalidation.delete(key);
                    });
                }, function () {
                    settleCommitted(false);
                    owe();
                });
                domainInvalidation.set(key, { generation: next, promise: cleanup, committed: committed,
                    sweeps: (before ? before.sweeps : []).concat(sweep), spec: options3 });
                return next;
            }

            /** Whether the pending sweep of `domain` committed; true when none is pending.
             * @param {string} domain
             */
            function domainSweep(domain) {
                const pending = domainInvalidation.get(String(domain));
                return pending ? pending.promise : Promise.resolve(true);
            }

            /**
             * The one place that spells out what the Concepts offline domain contains,
             * so every canonical caller that can stale it (Concept mutations,
             * successful Research Notes saves, Work deletion, Work metadata changes
             * that alter mention titles) invalidates exactly the same set.
             */
            function markConceptsChanged() {
                return markDomainChanged(DOMAIN_CONCEPTS, {
                    entityKinds: ['concept'],
                    listKeys: [CONCEPTS_LIST_KEY],
                });
            }

            /**
             * The one place that spells out what the Positions offline domain contains,
             * so every canonical caller that can stale it invalidates exactly the same
             * set: Position mutations, plus the Argument mutations whose results are
             * embedded in a cached Position detail (name/kind/verdict/target
             * membership). Domains are independent -- this never touches Concepts.
             */
            function markPositionsChanged() {
                return markDomainChanged(DOMAIN_POSITIONS, {
                    entityKinds: ['position'],
                    listKeys: [POSITIONS_LIST_KEY],
                });
            }

            /** The cached Notes: the list and each open Note. */
            function markNotesChanged() {
                return markDomainChanged(DOMAIN_NOTES, { entityKinds: ['note'], listKeys: [NOTES_LIST_KEY] });
            }

            function markNoteTemplatesChanged() {
                return markDomainChanged(DOMAIN_NOTE_TEMPLATES, { listKeys: [NOTE_TEMPLATES_LIST_KEY] });
            }

            /** The cached "In Research Projects" answers: a link change names no record to drop one by. */
            function markProjectReferencesChanged() {
                return markDomainChanged(DOMAIN_PROJECT_REFERENCES, { entityKinds: ['project-references'] });
            }

            /** The cached Projects: each holds the label and kind of every record it links. */
            function markProjectsChanged() {
                markProjectGraphChanged();
                return markDomainChanged(DOMAIN_PROJECTS, { entityKinds: ['project', 'project-index'] });
            }

            /** The cached Research Projects layer of the Research Graph. */
            function markProjectGraphChanged() {
                return markDomainChanged(DOMAIN_RESEARCH_GRAPH_PROJECTS,
                    { entityKinds: [DOMAIN_RESEARCH_GRAPH_PROJECTS] });
            }

            /**
             * The one place that spells out what the Arguments offline domain contains.
             * Stances are Arguments with `kind: 'stance'` -- one record family, one
             * domain, because the read model is fully interconnected (an Argument can
             * target or respond to a Stance and vice versa). Its cached data embeds
             * Position names, Work titles, Work authors and note mentions, so a wide
             * set of canonical callers invalidates it; see AGENTS.md.
             */
            function markArgumentsChanged() {
                return markDomainChanged(DOMAIN_ARGUMENTS, {
                    entityKinds: ['argument'],
                    listKeys: [ARGUMENTS_LIST_KEY],
                });
            }

            /** @param {string[]} [keepEntities] the lists that the caller patches or knows to be right */
            function markHighlightsChanged(keepEntities) {
                return markDomainChanged(DOMAIN_HIGHLIGHTS, { entityKinds: ['highlights'], listKeys: [], keepEntities });
            }

            /**
             * The one place that spells out what the People offline domain contains.
             * A cached Person embeds Work-card summaries, role assignments and Group
             * memberships, so it is staled by a wide set of canonical callers -- every
             * Work-role mutation (not just Author), Work metadata/status/PDF changes,
             * and Group membership/rename/deletion. See AGENTS.md.
             */
            function markPeopleChanged() {
                return markDomainChanged(DOMAIN_PEOPLE, {
                    entityKinds: ['person'],
                    listKeys: [PEOPLE_LIST_KEY],
                });
            }

            function markPersonGroupsChanged() {
                return markDomainChanged(DOMAIN_PERSON_GROUPS, {
                    entityKinds: ['person-group'],
                    listKeys: [PERSON_GROUPS_LIST_KEY],
                });
            }

            function markFoldersChanged() {
                return markDomainChanged(DOMAIN_FOLDERS, {
                    entityKinds: ['folder'],
                    listKeys: [FOLDERS_LIST_KEY],
                });
            }

            function markWorksBrowseChanged() {
                return markDomainChanged(DOMAIN_WORKS_BROWSE, {
                    entityKinds: [], listKeys: [WORKS_BROWSE_LIST_KEY],
                });
            }

            function markRecentChanged() {
                return markDomainChanged(DOMAIN_RECENT, {
                    entityKinds: [], listKeys: [RECENT_LIST_KEY],
                });
            }

            function markRecentlyAddedChanged() {
                return markDomainChanged(DOMAIN_RECENTLY_ADDED, {
                    entityKinds: [], listKeys: [RECENTLY_ADDED_LIST_KEY],
                });
            }

            function markPlaylistsChanged() {
                return markDomainChanged(DOMAIN_PLAYLISTS, {
                    entityKinds: ['playlist'],
                    listKeys: [PLAYLISTS_LIST_KEY],
                });
            }

            /* The index alone, for a change whose effect on the playlists themselves
             * this device can state exactly. Reordering bumps `updated_at`, which
             * reorders the index -- but the new ORDER is in the acknowledgement, so the
             * playlist's own snapshot is patched rather than thrown away. Dropping it
             * would cost an offline device the page it had just reordered. */
            function markPlaylistsIndexChanged() {
                return markDomainChanged(DOMAIN_PLAYLISTS, {
                    entityKinds: [], listKeys: [PLAYLISTS_LIST_KEY],
                });
            }

            function markResearchGraphCoreChanged() {
                return markDomainChanged(DOMAIN_RESEARCH_GRAPH_CORE, {
                    entityKinds: [DOMAIN_RESEARCH_GRAPH_CORE], listKeys: [],
                });
            }

            function markResearchGraphPeopleChanged() {
                return markDomainChanged(DOMAIN_RESEARCH_GRAPH_PEOPLE, {
                    entityKinds: [DOMAIN_RESEARCH_GRAPH_PEOPLE], listKeys: [],
                });
            }

            function markNoteMentionsChanged() {
                return markDomainChanged(DOMAIN_NOTE_MENTIONS, { entityKinds: [DOMAIN_NOTE_MENTIONS], listKeys: [] });
            }

            function markTagsChanged() {
                return markDomainChanged(DOMAIN_TAGS, { entityKinds: [], listKeys: [TAGS_LIST_KEY] });
            }

            /** A bring back from a backup adds records of every kind: each cached list or page can lack one. */
            function markRecordsAdded() {
                for (const [domain, entityKinds, listKeys] of WORK_SWEEP) {
                    void markDomainChanged(domain, { entityKinds: [...entityKinds], listKeys: [...listKeys] });
                }
                markPositionsChanged();
                markNotesChanged();
                markProjectReferencesChanged();
                markProjectsChanged();
                markTagsChanged();
            }

            /**
             * What a Work-role change stales beyond the Work itself. Every role
             * reaches People and Person Groups; an Author or an Interviewee, who is
             * cited where no Author is linked, also reaches cached Argument
             * source authors. A Work card's credit line is
             * linked_authors -> author_text -> primary_editor, so these and an
             * Editor also reaches Folders and the browse lists: a patched card
             * cannot hold the server's credit order.
             * @param {unknown} roleType
             */
            function markWorkRoleDependenciesChanged(roleType) {
                markPersonGroupsChanged();
                markPeopleChanged();
                const role = String(roleType || '').trim();
                const cited = role === 'Author' || role === 'Interviewee';
                if (cited) markArgumentsChanged();
                if (cited || role === 'Editor') {
                    markFoldersChanged();
                    markWorksBrowseChanged();
                    markRecentChanged();
                    markRecentlyAddedChanged();
                    markHighlightsChanged();
                }
            }

            /** @param {string} kind @returns {(op: PrksSyncOperation) => void} */
            const entityOf = kind => op => { markEntityChanged(kind, op.entity_id); };
            /** @param {string} kind @returns {(op: PrksSyncOperation) => void} */
            const workAnd = kind => op => {
                markEntityChanged('work', op.entity_id);
                markEntityChanged(kind, op.entity_id);
            };
            /** @param {() => unknown} markDomain @param {string} kind @returns {(op: PrksSyncOperation) => void} */
            const domainAnd = (markDomain, kind) => op => {
                markDomain();
                markEntityChanged(kind, op.entity_id);
            };
            /** @type {(op: PrksSyncOperation) => void} */
            const unchanged = () => {};
            const folder = domainAnd(markFoldersChanged, 'folder-state');
            const position = domainAnd(markPositionsChanged, 'position-state');
            const concept = domainAnd(markConceptsChanged, 'concept-state');
            const playlist = domainAnd(markPlaylistsChanged, 'playlist-state');
            /** @param {PrksSyncOperation} op */
            const passage = op => {
                const context = op.local_context;
                const workId = context && typeof context.work_id === 'string' ? context.work_id : null;
                if (workId) markEntityChanged('work-passages', workId);
            };
            /** @param {PrksSyncOperation} op */
            const argument = op => {
                markArgumentsChanged();
                markPositionsChanged();
                markEntityChanged('argument-state', op.entity_id);
                markResearchGraphCoreChanged();
                markResearchGraphPeopleChanged();
            };
            /** @param {PrksSyncOperation} op */
            const personGroup = op => {
                markPersonGroupsChanged();
                markEntityChanged('person-group-state', op.entity_id);
                /* A membership is cached from both ends: the Person's side is stale too. */
                const personId = op.payload && op.payload.person_id;
                if (typeof personId === 'string' && personId) {
                    markEntityChanged('person-group-memberships', personId);
                    markPeopleChanged();
                }
            };
            /** @param {PrksSyncOperation} op */
            const folderTag = op => {
                markEntityChanged('folder', op.entity_id);
                markEntityChanged('folder-tag-options', op.entity_id);
            };
            /* What the cached read models lose when the user discards a durable
             * operation. Total over the durable operation types: a type missing
             * here is refused, never guessed. A Research Project cache holds
             * acknowledged values only, so a discarded intent leaves it current; so does
             * the cache of the Notes, where a refused edit asks for the newer read. */
            /** @type {Readonly<Record<string, (op: PrksSyncOperation) => void>>} */
            const DISCARD_CONSEQUENCES = Object.freeze({
                MARK_WORK_OPENED: entityOf('work'),
                CREATE_WORK: entityOf('work'),
                DELETE_WORK: entityOf('work'),
                SET_WORK_METADATA_FIELD: workAnd('work-metadata-state'),
                SET_WORK_SOURCE: workAnd('work-source-state'),
                SET_WORK_RESEARCH_NOTE: entityOf('work'),
                SET_WORK_PRIVATE_NOTE: entityOf('work'),
                ADD_WORK_TAG: workAnd('work-tag-options'),
                REMOVE_WORK_TAG: workAnd('work-tag-options'),
                ADD_WORK_PERSON_ROLE: workAnd('work-people-state'),
                REMOVE_WORK_PERSON_ROLE: workAnd('work-people-state'),
                SET_WORK_PERSON_ROLE_CREDIT: workAnd('work-people-state'),
                CREATE_PDF_ANNOTATION: workAnd('work-annotations-snapshot'),
                SET_PDF_ANNOTATION: workAnd('work-annotations-snapshot'),
                DELETE_PDF_ANNOTATION: workAnd('work-annotations-snapshot'),
                SET_WORK_FOLDER: workAnd('work-folder-state'),
                SET_WORK_PLAYLIST: workAnd('work-playlist-state'),
                CREATE_FOLDER: folder,
                SET_FOLDER_FIELD: folder,
                DELETE_FOLDER: folder,
                ADD_FOLDER_TAG: folderTag,
                REMOVE_FOLDER_TAG: folderTag,
                CREATE_TAG: markTagsChanged,
                SET_TAG_FIELD: markTagsChanged,
                DELETE_TAG: markTagsChanged,
                MERGE_TAG: markTagsChanged,
                CREATE_PERSON: markPeopleChanged,
                DELETE_PERSON: markPeopleChanged,
                SET_PERSON_METADATA_FIELD: markPeopleChanged,
                CREATE_PERSON_GROUP: personGroup,
                SET_PERSON_GROUP_FIELD: personGroup,
                ADD_PERSON_GROUP_MEMBER: personGroup,
                REMOVE_PERSON_GROUP_MEMBER: personGroup,
                DELETE_PERSON_GROUP: personGroup,
                CREATE_PLAYLIST: playlist,
                SET_PLAYLIST_FIELD: playlist,
                REORDER_PLAYLIST_ITEMS: playlist,
                DELETE_PLAYLIST: playlist,
                CREATE_CONCEPT: concept,
                SET_CONCEPT_FIELD: concept,
                SET_CONCEPT_IDENTITY: concept,
                SET_CONCEPT_PARENTS: concept,
                DELETE_CONCEPT: concept,
                CREATE_POSITION: position,
                SET_POSITION_FIELD: position,
                DELETE_POSITION: position,
                CREATE_ARGUMENT: argument,
                SET_ARGUMENT_FIELD: argument,
                SET_ARGUMENT_SOURCES: argument,
                SET_ARGUMENT_TARGETS: argument,
                DELETE_ARGUMENT: argument,
                CREATE_PASSAGE: passage,
                SET_PASSAGE_FIELDS: passage,
                DELETE_PASSAGE: passage,
                CREATE_NOTE: unchanged,
                SET_NOTE_FIELD: entityOf('note'),
                DELETE_NOTE: unchanged,
                CREATE_PROJECT: unchanged,
                SET_PROJECT_FIELDS: unchanged,
                DELETE_PROJECT: unchanged,
                CREATE_PROJECT_QUESTION: unchanged,
                SET_PROJECT_QUESTION_FIELDS: unchanged,
                MOVE_PROJECT_QUESTION: unchanged,
                DELETE_PROJECT_QUESTION: unchanged,
                CREATE_PROJECT_LINK: unchanged,
                SET_PROJECT_LINK_FIELDS: unchanged,
                DELETE_PROJECT_LINK: unchanged,
                MOVE_PROJECT_LINK: unchanged,
            });

            /** The cache consequences of a durable operation the user discarded.
             * Call before the operation leaves the queue.
             * @param {PrksSyncOperation} op
             */
            function discardOperation(op) {
                const name = op && op.operation;
                if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(DISCARD_CONSEQUENCES, name)) {
                    throw new TypeError('No discard rule for operation ' + String(name));
                }
                DISCARD_CONSEQUENCES[name](op);
            }

            return {
                cacheEditBase,
                discardOperation,
                cacheEntityForDomain,
                cacheEntityIfCurrent,
                cacheListForDomain,
                cacheOrderBase,
                domainSweep,
                invalidateEntity,
                invalidateList,
                markArgumentsChanged,
                markHighlightsChanged,
                markConceptsChanged,
                markDomainChanged,
                markEntityChanged,
                markFoldersChanged,
                markPeopleChanged,
                markPersonGroupsChanged,
                markPlaylistsChanged,
                markPlaylistsIndexChanged,
                markPositionsChanged,
                markNotesChanged,
                markNoteTemplatesChanged,
                markProjectGraphChanged,
                markProjectReferencesChanged,
                markProjectsChanged,
                markRecentChanged,
                markRecentlyAddedChanged,
                markRecordsAdded,
                markResearchGraphCoreChanged,
                markResearchGraphPeopleChanged,
                markTagsChanged,
                markWorkRoleDependenciesChanged,
                markWorksBrowseChanged,
                reconcileArgumentField,
                reconcileArgumentSources,
                reconcileArgumentTargets,
                reconcileConceptField,
                reconcileConceptIdentity,
                reconcileConceptParents,
                reconcileCreatedArgument,
                reconcileCreatedConcept,
                reconcileCreatedFolder,
                reconcileCreatedPerson,
                reconcileCreatedPersonGroup,
                reconcileCreatedPlaylist,
                reconcileCreatedPassage,
                reconcileCreatedPosition,
                reconcileCreatedNote,
                reconcileNoteField,
                reconcileDeletedNote,
                reconcileDeletedPassage,
                reconcilePassageFields,
                reconcileCreatedTag,
                reconcileCreatedWork,
                reconcileDeletedArgument,
                reconcileDeletedConcept,
                reconcileDeletedFolder,
                reconcilePersonPortrait,
                reconcileDeletedPerson,
                reconcileDeletedPersonGroup,
                reconcileDeletedPlaylist,
                reconcileDeletedPosition,
                reconcileTagField,
                reconcileDeletedTag,
                reconcileDeletedWork,
                reconcileFolderField,
                reconcileFolderTag,
                reconcileMergedPerson,
                reconcileMergedTag,
                reconcileMergedWork,
                reconcilePdfAnnotation,
                reconcilePersonField,
                reconcilePersonGroupField,
                reconcilePersonGroupMember,
                reconcilePlaylistField,
                reconcilePlaylistOrder,
                reconcilePositionField,
                reconcileProjectOperation,
                reconcilePrivateNote,
                reconcileRecentOpen,
                reconcileWorkField,
                reconcileWorkFolder,
                reconcileWorkNote,
                reconcileWorkPlaylist,
                reconcileWorkRole,
                reconcileWorkSource,
                reconcileWorkTag,
            };
        }

        /** @typedef {ReturnType<typeof cacheScope>} PrksCacheScope */

        /* A conflict means another tab wrote an entry this ACK read: the next
         * attempt reads it again. Each attempt is short, so a few suffice. */
        const ACK_UNIT_ATTEMPTS = 4;
        /* Fences of ACKs that gave up, by op_id, until a replay commits. A
         * dropped entry only keeps its fences, which is safe. */
        const HELD_RELEASE_OPS = 64;
        /** @type {Map<string, Array<() => void>>} */
        const heldReleases = new Map();
        /* Domains an ACK swept without a commit, by op_id: its replay retires
         * only once they are swept. */
        /** @type {Map<string, Set<string>>} */
        const heldSweeps = new Map();
        /* Freshness cutoffs of ACKs, by op_id, also after a commit: the queue
         * may fail to record it and replay the same server change. */
        /** @type {Map<string, number | null>} */
        const heldCutoffs = new Map();

        /** Runs the cache work of one ACK as one unit: its writes commit
         * together, and only if no entry it read changed meanwhile. False
         * writes nothing and keeps the operation queued.
         * @param {(scope: PrksCacheScope) => Promise<boolean>} reconcile
         * @param {string | null} opId
         * @returns {Promise<boolean>}
         */
        async function runAckUnit(reconcile, opId) {
            if (!store || typeof store.unit !== 'function') return reconcile(base);
            /* Fences set by attempts that did not commit. A committed retry
             * decided on what the cache holds now, so it lifts them; an ACK
             * that gives up keeps them for its replay. */
            /** @type {Array<() => void>} */
            const abandoned = (opId && heldReleases.get(opId)) || [];
            /** Domains this ACK swept without committing. @type {Set<string>} */
            const unswept = new Set((opId && heldSweeps.get(opId)) || []);
            const heldCutoff = opId ? heldCutoffs.get(opId) : undefined;
            if (opId) {
                heldReleases.delete(opId);
                heldSweeps.delete(opId);
                heldCutoffs.delete(opId);
            }
            /** @param {Map<string, any>} held @param {string} key @param {any} value */
            const hold = function (held, key, value) {
                held.set(key, value);
                const oldest = held.keys().next().value;
                if (held.size > HELD_RELEASE_OPS && oldest !== undefined) held.delete(oldest);
            };
            const holdForReplay = function () {
                if (!opId) return;
                if (abandoned.length) hold(heldReleases, opId, abandoned);
                const outstanding = Array.from(unswept).filter(domain => unsweptDomains.has(domain));
                if (outstanding.length) hold(heldSweeps, opId, new Set(outstanding));
            };
            const swept = () => !Array.from(unswept).some(domain => unsweptDomains.has(domain));
            /* The ACK arrived before this clock: a read begun after a later commit
             * includes it. Taken once, since a retry reconciles the same change. */
            const since = heldCutoff !== undefined ? heldCutoff : typeof store.readClock === 'function'
                ? await Promise.resolve(store.readClock()).catch(function () { return null; }) : null;
            if (opId) hold(heldCutoffs, opId, since);
            try {
                for (let attempt = 0; attempt < ACK_UNIT_ATTEMPTS; attempt += 1) {
                    const unit = store.unit();
                    const before = new Set(unsweptDomains.keys());
                    /** @type {Array<() => void> | null} */
                    let dropped = [];
                    /** @type {Array<() => void>} */
                    const releases = [];
                    const scope = cacheScope(unit, function (fn, otherwise, release) {
                        unit.afterCommit(fn);
                        if (release) {
                            if (dropped) releases.push(release);
                            else if (!committed) abandoned.push(release);
                        }
                        if (!otherwise) return;
                        if (dropped) dropped.push(otherwise);
                        else if (!committed) otherwise();
                    }, since);
                    let committed = false;
                    let outcome = 'failed';
                    try {
                        if (await reconcile(scope) === true) outcome = await unit.commit();
                    } finally {
                        committed = outcome === 'committed';
                        const queued = dropped || [];
                        dropped = null;
                        if (!committed) {
                            queued.forEach(function (fn) { fn(); });
                            abandoned.push(...releases);
                            unsweptDomains.forEach(function (_spec, domain) {
                                if (!before.has(domain)) unswept.add(domain);
                            });
                        }
                    }
                    if (committed) abandoned.splice(0).forEach(function (release) { release(); });
                    /* A committed retry may no longer sweep what a conflicted attempt did. */
                    if (outcome !== 'conflict') {
                        /* A sweep of its own that does not commit keeps the
                         * operation queued: its replay sweeps again. */
                        await sweepUnswept();
                        const done = committed && swept();
                        if (!done) holdForReplay();
                        return done;
                    }
                }
            } catch (error) {
                /* A handler that threw is replayed like one that gave up. */
                await sweepUnswept();
                holdForReplay();
                throw error;
            }
            await sweepUnswept();
            holdForReplay();
            return false;
        }

        /** Sweeps, in one unit, the domains of ACK unit attempts that did not commit. The
         * server changes stand, and a handler that patches a blocked domain
         * before it sweeps it could otherwise never commit. False when the
         * sweep did not commit; its domains then stay to be swept again.
         * @returns {Promise<boolean>}
         */
        function sweepUnswept() {
            if (!store || typeof store.unit !== 'function' || !unsweptDomains.size) return Promise.resolve(true);
            const domains = Array.from(unsweptDomains);
            unsweptDomains.clear();
            const unit = store.unit();
            /** @type {Array<() => void>} */
            const dropped = [];
            const scope = cacheScope(unit, function (fn, otherwise) {
                unit.afterCommit(fn);
                if (otherwise) dropped.push(otherwise);
            });
            return Promise.all(domains.map(function ([domain, spec]) {
                scope.markDomainChanged(domain, spec);
                return scope.domainSweep(domain);
            })).then(function (results) {
                return results.every(Boolean) ? unit.commit() : 'failed';
            }).catch(function () { return 'failed'; }).then(function (outcome) {
                if (outcome === 'committed') return true;
                dropped.forEach(function (fn) { fn(); });
                return false;
            });
        }

        /* A merge's fences go up before its unit awaits the cache clock, so
         * no copy it drops is served meanwhile. The unit fences and sweeps
         * the same keys again, and lifts each once it commits. */
        /** @param {PrksMergeRepair | null | undefined} result */
        function fenceMergeNow(result) {
            /** @param {string} kind @param {string} id */
            const hold = function (kind, id) {
                const key = entityKey(kind, id);
                entityCoherence.set(key, currentEntityGeneration(kind, id) + 1);
                ineligibleEntities.add(key);
                entityFenceOwners.delete(key);
            };
            const person = !!(result && result.person_id && result.target_person_id);
            if (!person && !(result && result.work_id && result.target_work_id)) return;
            WORK_SWEEP.forEach(function (entry) { blockedDomains.add(entry[0]); });
            if (person) {
                [result.person_id, result.target_person_id].forEach(function (id) {
                    PERSON_MERGE_KINDS.forEach(function (kind) { hold(kind, String(id)); });
                });
                PERSON_MERGE_SWEPT_KINDS.forEach(function (kind) {
                    raiseKindFloor(kind);
                    ineligibleKinds.add(kind);
                });
            } else {
                [result.work_id, result.target_work_id].forEach(function (id) {
                    WORK_KINDS.forEach(function (kind) { hold(kind, String(id)); });
                });
            }
        }

        /**
         * @template {(...args: any[]) => Promise<boolean>} F
         * @param {(scope: PrksCacheScope) => F} pick
         * @param {(...args: any[]) => void} [before] runs before the unit starts
         * @returns {F}
         */
        function inAckUnit(pick, before) {
            return /** @type {F} */ (/** @type {unknown} */ (function () {
                const args = Array.prototype.slice.call(arguments);
                if (before) before.apply(null, args);
                const op = args.find(function (arg) { return arg && typeof arg.op_id === 'string'; });
                const linked = op && typeof root.prksChangesProjectLinkTargets === 'function' &&
                    root.prksChangesProjectLinkTargets(op);
                const drawn = !linked && op && typeof root.prksChangesProjectGraphTargets === 'function' &&
                    root.prksChangesProjectGraphTargets(op);
                return runAckUnit(function (scope) {
                    if (linked) scope.markProjectsChanged();
                    if (drawn) scope.markProjectGraphChanged();
                    return pick(scope).apply(null, args);
                }, op ? op.op_id : null);
            }));
        }

        const base = cacheScope(store, function (fn) { fn(); });
        const {
            cacheEditBase,
            discardOperation,
            cacheEntityForDomain,
            cacheEntityIfCurrent,
            cacheListForDomain,
            cacheOrderBase,
            domainSweep,
            invalidateEntity,
            invalidateList,
            markArgumentsChanged,
            markHighlightsChanged,
            markConceptsChanged,
            markDomainChanged,
            markEntityChanged,
            markFoldersChanged,
            markPeopleChanged,
            markPersonGroupsChanged,
            markPlaylistsChanged,
            markPlaylistsIndexChanged,
            markPositionsChanged,
            markNotesChanged,
            markNoteTemplatesChanged,
            markProjectReferencesChanged,
            markProjectsChanged,
            markRecentChanged,
            markRecentlyAddedChanged,
            markRecordsAdded,
            markResearchGraphCoreChanged,
            markResearchGraphPeopleChanged,
            markTagsChanged,
            markWorkRoleDependenciesChanged,
            markWorksBrowseChanged,
        } = base;
        const reconcileArgumentField = inAckUnit(scope => scope.reconcileArgumentField);
        const reconcileArgumentSources = inAckUnit(scope => scope.reconcileArgumentSources);
        const reconcileArgumentTargets = inAckUnit(scope => scope.reconcileArgumentTargets);
        const reconcileConceptField = inAckUnit(scope => scope.reconcileConceptField);
        const reconcileConceptIdentity = inAckUnit(scope => scope.reconcileConceptIdentity);
        const reconcileConceptParents = inAckUnit(scope => scope.reconcileConceptParents);
        const reconcileCreatedArgument = inAckUnit(scope => scope.reconcileCreatedArgument);
        const reconcileCreatedConcept = inAckUnit(scope => scope.reconcileCreatedConcept);
        const reconcileCreatedFolder = inAckUnit(scope => scope.reconcileCreatedFolder);
        const reconcileCreatedPerson = inAckUnit(scope => scope.reconcileCreatedPerson);
        const reconcileCreatedPersonGroup = inAckUnit(scope => scope.reconcileCreatedPersonGroup);
        const reconcileCreatedPlaylist = inAckUnit(scope => scope.reconcileCreatedPlaylist);
        const reconcileCreatedPosition = inAckUnit(scope => scope.reconcileCreatedPosition);
        const reconcileCreatedNote = inAckUnit(scope => scope.reconcileCreatedNote);
        const reconcileNoteField = inAckUnit(scope => scope.reconcileNoteField);
        const reconcileDeletedNote = inAckUnit(scope => scope.reconcileDeletedNote);
        const reconcileCreatedPassage = inAckUnit(scope => scope.reconcileCreatedPassage);
        const reconcilePassageFields = inAckUnit(scope => scope.reconcilePassageFields);
        const reconcileDeletedPassage = inAckUnit(scope => scope.reconcileDeletedPassage);
        const reconcileCreatedTag = inAckUnit(scope => scope.reconcileCreatedTag);
        const reconcileCreatedWork = inAckUnit(scope => scope.reconcileCreatedWork);
        const reconcileDeletedArgument = inAckUnit(scope => scope.reconcileDeletedArgument);
        const reconcileDeletedConcept = inAckUnit(scope => scope.reconcileDeletedConcept);
        const reconcileDeletedFolder = inAckUnit(scope => scope.reconcileDeletedFolder);
        const reconcilePersonPortrait = inAckUnit(scope => scope.reconcilePersonPortrait);
        const reconcileDeletedPerson = inAckUnit(scope => scope.reconcileDeletedPerson);
        const reconcileDeletedPersonGroup = inAckUnit(scope => scope.reconcileDeletedPersonGroup);
        const reconcileDeletedPlaylist = inAckUnit(scope => scope.reconcileDeletedPlaylist);
        const reconcileDeletedPosition = inAckUnit(scope => scope.reconcileDeletedPosition);
        const reconcileTagField = inAckUnit(scope => scope.reconcileTagField);
        const reconcileDeletedTag = inAckUnit(scope => scope.reconcileDeletedTag);
        const reconcileDeletedWork = inAckUnit(scope => scope.reconcileDeletedWork);
        const reconcileFolderField = inAckUnit(scope => scope.reconcileFolderField);
        const reconcileFolderTag = inAckUnit(scope => scope.reconcileFolderTag);
        const reconcileMergedPerson = inAckUnit(scope => scope.reconcileMergedPerson, fenceMergeNow);
        const reconcileMergedTag = inAckUnit(scope => scope.reconcileMergedTag);
        const reconcileMergedWork = inAckUnit(scope => scope.reconcileMergedWork, fenceMergeNow);
        const reconcilePdfAnnotation = inAckUnit(scope => scope.reconcilePdfAnnotation);
        const reconcilePersonField = inAckUnit(scope => scope.reconcilePersonField);
        const reconcilePersonGroupField = inAckUnit(scope => scope.reconcilePersonGroupField);
        const reconcilePersonGroupMember = inAckUnit(scope => scope.reconcilePersonGroupMember);
        const reconcilePlaylistField = inAckUnit(scope => scope.reconcilePlaylistField);
        const reconcilePlaylistOrder = inAckUnit(scope => scope.reconcilePlaylistOrder);
        const reconcilePositionField = inAckUnit(scope => scope.reconcilePositionField);
        const reconcileProjectOperation = inAckUnit(scope => scope.reconcileProjectOperation);
        const reconcilePrivateNote = inAckUnit(scope => scope.reconcilePrivateNote);
        const reconcileRecentOpen = inAckUnit(scope => scope.reconcileRecentOpen);
        const reconcileWorkField = inAckUnit(scope => scope.reconcileWorkField);
        const reconcileWorkFolder = inAckUnit(scope => scope.reconcileWorkFolder);
        const reconcileWorkNote = inAckUnit(scope => scope.reconcileWorkNote);
        const reconcileWorkPlaylist = inAckUnit(scope => scope.reconcileWorkPlaylist);
        const reconcileWorkRole = inAckUnit(scope => scope.reconcileWorkRole);
        const reconcileWorkSource = inAckUnit(scope => scope.reconcileWorkSource);
        const reconcileWorkTag = inAckUnit(scope => scope.reconcileWorkTag);

        if (mergeChannel) {
            mergeChannel.subscribe(function (pair) {
                if (!isMergeRepair(pair)) return;
                const merged = mergePair(pair);
                void (merged.person_id ? reconcileMergedPerson(merged) : reconcileMergedWork(merged))
                    .catch(() => false);
            });
        }

        /** @type {(() => void)[]} */
        const mergeLearners = [];

        /** Calls `fn` after each merge that committed: in this page, once its
         * cache repair ran, or in another page of this scope.
         * @param {() => void} fn
         */
        function onMergeLearned(fn) {
            if (typeof fn !== 'function') return;
            mergeLearners.push(fn);
            if (mergeChannel) mergeChannel.subscribe(function (pair) { if (isMergeRepair(pair)) fn(); });
        }

        function tellMergeLearned() {
            mergeLearners.slice().forEach(function (fn) {
                try {
                    fn();
                } catch (_e) {
                    /* a bad listener must not stop the others */
                }
            });
        }

        function mergeRepairs() {
            if (Object.prototype.hasOwnProperty.call(options, 'mergeRepairs')) return options.mergeRepairs;
            return root.prksMergeRepairs || null;
        }

        /** @param {PrksMergeRepair} result */
        function announceMerge(result) {
            if (mergeChannel && isMergeRepair(result)) mergeChannel.post(mergePair(result));
        }

        /** Writes the durable record of `repair`; resolves whether it landed.
         * @param {PrksMergeRepair} repair
         * @returns {Promise<boolean>}
         */
        function recordMergeRepair(repair) {
            const repairs = mergeRepairs();
            if (!repairs || typeof repairs.record !== 'function') return Promise.resolve(true);
            return Promise.resolve().then(() => repairs.record(repair)).then(() => true, () => false);
        }

        /** A Work merge `{work_id, target_work_id}` or a Person merge
         * `{person_id, target_person_id}`.
         * @param {PrksMergeRepair | null | undefined} repair
         * @returns {repair is PrksMergeRepair}
         */
        function isMergeRepair(repair) {
            return !!repair && ((!!repair.work_id && !!repair.target_work_id) ||
                (!!repair.person_id && !!repair.target_person_id));
        }

        /** @param {PrksMergeRepair} repair */
        function repairKey(repair) {
            return (repair.work_id || repair.person_id) + (repair.attempt ? ':' + repair.attempt_id : '');
        }

        /**
         * @param {PrksMergeRepair} repair
         * @returns {PrksMergeRepair}
         */
        function mergePair(repair) {
            return repair.person_id
                ? { person_id: String(repair.person_id), target_person_id: String(repair.target_person_id) }
                : { work_id: String(repair.work_id), target_work_id: String(repair.target_work_id) };
        }

        /** The attempt `repair` names, or null when it names none.
         * @param {PrksMergeRepair | null | undefined} repair
         * @returns {PrksMergeAttempt | null}
         */
        function mergeAttempt(repair) {
            if (!isMergeRepair(repair) || typeof repair.attempt_id !== 'string' || !repair.attempt_id) return null;
            return { ...mergePair(repair), attempt: true, attempt_id: repair.attempt_id,
                at: typeof repair.at === 'number' && Number.isFinite(repair.at) ? repair.at : now() };
        }

        /** Resolves once the cache matches `result`, retrying on its own until
         * it does; the durable record goes only then. `recorded` is that
         * record's write (null when it is already durable), which must land
         * before it can be cleared. A record that did not land is written
         * again with each retry, so a reload can still find the repair.
         * @param {PrksMergeRepair} result
         * @param {Promise<boolean> | null} recorded
         * @param {number} attempt
         * @returns {Promise<boolean>}
         */
        async function repairMergedWork(result, recorded, attempt) {
            const reconcile = result.person_id ? reconcileMergedPerson : reconcileMergedWork;
            const ok = await reconcile(result).catch(() => false);
            const durable = recorded ? await recorded : true;
            if (!ok) {
                const key = repairKey(result);
                if (setTimer && !repairRetries.has(key)) {
                    const delay = PROBE_BACKOFF_MS[Math.min(attempt, PROBE_BACKOFF_MS.length - 1)];
                    repairRetries.set(key, setTimer(function () {
                        repairRetries.delete(key);
                        if (result.attempt && (!result.attempt_id || !openAttempts.has(result.attempt_id))) return;
                        void repairMergedWork(result, durable ? null : recordMergeRepair(result), attempt + 1);
                    }, delay));
                }
                return false;
            }
            // An attempt keeps its record until its outcome is known.
            if (result.attempt) return true;
            const repairs = mergeRepairs();
            if (repairs && typeof repairs.clear === 'function') {
                await Promise.resolve().then(() => repairs.clear(result)).catch(() => {});
            }
            return true;
        }

        /**
         * A merge this device sent and the server committed. No queue row
         * replays it, so a repair that has not succeeded is kept in the
         * durable local store: a later page fences it again before it serves
         * any cached copy (checkMergeRepairs) and retries it.
         * @param {PrksMergeRepair | null | undefined} result
         */
        function settleMergedWork(result) {
            if (!result || !result.work_id || !result.target_work_id) return Promise.resolve(false);
            announceMerge(result);
            const repair = mergePair(result);
            return repairMergedWork(repair, recordMergeRepair(repair), 0);
        }

        /** settleMergedWork for a Person merge this device sent.
         * @param {PrksMergeRepair | null | undefined} result
         */
        function settleMergedPerson(result) {
            if (!result || !result.person_id || !result.target_person_id) return Promise.resolve(false);
            announceMerge(result);
            const repair = mergePair(result);
            return repairMergedWork(repair, recordMergeRepair(repair), 0);
        }

        /** True while an open attempt's merge could change this cached value.
         * @param {string} kind
         * @param {string} id
         */
        function attemptHides(kind, id) {
            let hidden = false;
            openAttempts.forEach(function (attempt) {
                if (hidden) return;
                const pair = attempt.person_id
                    ? [attempt.person_id, attempt.target_person_id] : [attempt.work_id, attempt.target_work_id];
                const own = attempt.person_id ? PERSON_MERGE_KINDS : WORK_KINDS;
                hidden = (own.indexOf(String(kind)) !== -1 && pair.indexOf(String(id)) !== -1) ||
                    MERGE_SWEPT_KINDS.indexOf(String(kind)) !== -1 ||
                    (!!attempt.person_id && PERSON_MERGE_SWEPT_KINDS.indexOf(String(kind)) !== -1);
            });
            return hidden;
        }

        /** True while an open attempt's merge could change this cached list.
         * @param {string} listKey
         * @param {string} domain
         */
        function attemptHidesList(listKey, domain) {
            if (!openAttempts.size) return false;
            return MERGE_SWEPT_LISTS.indexOf(String(listKey)) !== -1 ||
                (!!domain && MERGE_SWEPT_DOMAINS.indexOf(String(domain)) !== -1);
        }

        /** @param {PrksMergeAttempt} attempt */
        function forgetAttempt(attempt) {
            openAttempts.delete(attempt.attempt_id);
            heldAttempts.delete(attempt.attempt_id);
            attemptRetries.delete(attempt.attempt_id);
            const timer = attemptTimers.get(attempt.attempt_id);
            if (timer !== undefined && clearTimer) clearTimer(timer);
            attemptTimers.delete(attempt.attempt_id);
        }

        /**
         * @param {PrksMergeAttempt} attempt
         * @returns {Promise<unknown>}
         */
        function clearMergeAttempt(attempt) {
            forgetAttempt(attempt);
            const repairs = mergeRepairs();
            if (!repairs || typeof repairs.clear !== 'function') return Promise.resolve();
            return Promise.resolve().then(() => repairs.clear(attempt)).catch(() => {});
        }

        /** Hides what the attempt's merge changes, drops it from the cache,
         * and resolves the attempt when it may be closed.
         * @param {PrksMergeAttempt} attempt
         */
        function openAttempt(attempt) {
            const known = openAttempts.has(attempt.attempt_id);
            openAttempts.set(attempt.attempt_id, attempt);
            if (!known) {
                void repairMergedWork(attempt, null, 0).then(function () {
                    return resolveMergeAttempt(attempt);
                });
            }
        }

        /** A merge about to be sent is recorded first as an attempt: an answer
         * that never arrives (a lost response, a closed page) still leaves it
         * for every later page. Resolves whether the record landed.
         * @param {PrksMergeRepair} repair
         */
        function beginMerge(repair) {
            const attempt = mergeAttempt(Object.assign({}, repair, { at: now() }));
            if (!attempt) return Promise.resolve(false);
            return recordMergeRepair(attempt).then(function (landed) {
                if (landed) {
                    seenRepairs.add(repairKey(attempt));
                    openAttempts.set(attempt.attempt_id, attempt);
                }
                return landed;
            });
        }

        /** The server refused the merge, so nothing changed.
         * @param {PrksMergeRepair} repair
         */
        function abandonMerge(repair) {
            const attempt = mergeAttempt(repair);
            return attempt ? clearMergeAttempt(attempt) : Promise.resolve();
        }

        /** The server answered that this attempt merged. The attempt goes only
         * once the merge's own repair is done or durable, so a reload always
         * finds one of the two.
         * @param {PrksMergeRepair} repair
         * @returns {Promise<boolean>}
         */
        async function commitMerge(repair) {
            const attempt = mergeAttempt(repair);
            if (!attempt) return false;
            const pair = mergePair(attempt);
            announceMerge(pair);
            const recorded = recordMergeRepair(pair);
            const ok = await repairMergedWork(pair, recorded, 0);
            tellMergeLearned();
            if (ok || await recorded) await clearMergeAttempt(attempt);
            else retryAttempt(attempt, commitMerge);
            return ok;
        }

        /** The merge got no readable answer: it may have committed. The cache is
         * repaired now, and the attempt is closed at once while online.
         * @param {PrksMergeRepair} repair
         */
        function holdMerge(repair) {
            const attempt = mergeAttempt(repair);
            if (!attempt) return Promise.resolve(false);
            heldAttempts.add(attempt.attempt_id);
            openAttempts.set(attempt.attempt_id, attempt);
            return repairMergedWork(attempt, null, 0).then(function (ok) {
                void resolveMergeAttempt(attempt);
                return ok;
            });
        }

        /** Closes the attempt on the server, which proves its outcome: a merge
         * that committed first is settled, and one that did not can no longer
         * commit. Waits while offline (a reconnect resolves it) and, for an
         * attempt another page may still be sending, until its grace ends.
         * @param {PrksMergeAttempt} attempt
         * @returns {Promise<boolean>}
         */
        async function resolveMergeAttempt(attempt) {
            if (!openAttempts.has(attempt.attempt_id) || !requestImpl) return false;
            const young = !heldAttempts.has(attempt.attempt_id) && now() - attempt.at < MERGE_ATTEMPT_GRACE_MS;
            if (young) {
                if (setTimer && !attemptTimers.has(attempt.attempt_id)) {
                    attemptTimers.set(attempt.attempt_id, setTimer(function () {
                        attemptTimers.delete(attempt.attempt_id);
                        void resolveMergeAttempt(attempt);
                    }, Math.max(0, attempt.at + MERGE_ATTEMPT_GRACE_MS - now())));
                }
                return false;
            }
            if (state !== STATE_ONLINE) return false;
            let closing = attemptsClosing.get(attempt.attempt_id);
            if (!closing) {
                closing = closeMergeAttempt(attempt).catch(() => false)
                    .then(function (done) {
                        attemptsClosing.delete(attempt.attempt_id);
                        if (!done) retryAttempt(attempt, resolveMergeAttempt);
                        return done;
                    });
                attemptsClosing.set(attempt.attempt_id, closing);
            }
            return closing;
        }

        /** Runs `step` for the attempt again, with backoff, until the attempt
         * is retired: a page that stays online gets no reconnect to drive it.
         * @param {PrksMergeAttempt} attempt
         * @param {(attempt: PrksMergeAttempt) => Promise<boolean>} step
         */
        function retryAttempt(attempt, step) {
            const id = attempt.attempt_id;
            if (!openAttempts.has(id) || !setTimer || attemptTimers.has(id)) return;
            const tries = attemptRetries.get(id) || 0;
            attemptRetries.set(id, tries + 1);
            attemptTimers.set(id, setTimer(function () {
                attemptTimers.delete(id);
                if (openAttempts.has(id)) void step(attempt);
            }, PROBE_BACKOFF_MS[Math.min(tries, PROBE_BACKOFF_MS.length - 1)]));
        }

        /**
         * @param {PrksMergeAttempt} attempt
         * @returns {Promise<boolean>}
         */
        async function closeMergeAttempt(attempt) {
            if (!requestImpl) return false;
            let body = null;
            try {
                const response = await requestImpl('/api/request-outcomes/' + encodeURIComponent(attempt.attempt_id) +
                    '/close', { method: 'POST' }, { priority: 'background' });
                body = response && response.ok ? await response.json() : null;
            } catch (_e) {
                body = null;
            }
            if (!body || (body.outcome !== 'committed' && body.outcome !== 'closed')) return false;
            if (!openAttempts.has(attempt.attempt_id)) return true;
            if (body.outcome === 'committed') {
                await commitMerge(attempt);
            } else {
                await clearMergeAttempt(attempt);
            }
            return !openAttempts.has(attempt.attempt_id);
        }

        function resolveOpenAttempts() {
            openAttempts.forEach(function (attempt) { void resolveMergeAttempt(attempt); });
        }

        /** Before this page serves a cached copy: every durable record not
         * seen yet is acted on. A merge an earlier page could not repair is
         * fenced again (synchronously, in reconcileMergedWork) and retried;
         * an attempt is opened, and one no longer listed was resolved
         * elsewhere. Resolves true once that is done; false while the listing
         * is still running after the watermark timeout, or failed. The cache
         * is not served on false. Null when there is no record store.
         * @param {boolean} [untimed] wait for the listing however long it takes
         * @returns {Promise<boolean> | null}
         */
        function checkMergeRepairs(untimed) {
            const repairs = mergeRepairs();
            if (!repairs || typeof repairs.list !== 'function') return null;
            if (!repairsListing) {
                repairsListing = Promise.resolve().then(() => repairs.list()).then(function (rows) {
                    repairsListing = null;
                    const listed = new Set();
                    (Array.isArray(rows) ? rows : []).forEach(function (repair) {
                        if (!isMergeRepair(repair)) return;
                        const attempt = repair.attempt ? mergeAttempt(repair) : null;
                        if (repair.attempt && !attempt) return;
                        const key = repairKey(repair);
                        listed.add(key);
                        if (attempt) {
                            if (!seenRepairs.has(key)) openAttempt(attempt);
                        } else if (!seenRepairs.has(key)) {
                            void repairMergedWork(repair, null, 0);
                        }
                        seenRepairs.add(key);
                    });
                    openAttempts.forEach(function (attempt) {
                        if (listed.has(repairKey(attempt))) return;
                        // Resolved by another page, maybe as merged: a read begun
                        // before that commit must not publish after it.
                        forgetAttempt(attempt);
                        const pair = mergePair(attempt);
                        void (pair.person_id ? reconcileMergedPerson(pair) : reconcileMergedWork(pair))
                            .catch(() => false);
                    });
                    seenRepairs.forEach(function (key) {
                        if (!listed.has(key)) seenRepairs.delete(key);
                    });
                    return true;
                }, function () {
                    repairsListing = null;
                    return false;
                });
            }
            if (untimed) return repairsListing;
            /** @type {number | null} */
            let timer = null;
            /** @type {Promise<boolean>} */
            const late = new Promise(resolve => {
                timer = setTimer ? setTimer(() => resolve(false), WATERMARK_TIMEOUT_MS) : null;
            });
            return Promise.race([repairsListing, late]).then(function (known) {
                if (timer !== null && clearTimer) clearTimer(timer);
                return known;
            });
        }

        /** A dropped Work is re-read at once while the server is reachable,
         * so a Work this device was showing stays available offline: no
         * open owner may be left to re-read it. The read starts after the
         * drop and is fenced like any other; a later unproven ACK drops and
         * refills it again.
         * @param {string} kind
         * @param {string} id
         * @param {number} [attempt]
         * @returns {void}
         */
        function refillDroppedWork(kind, id, attempt) {
            if (kind !== 'work' || state === STATE_OFFLINE) return;
            const tries = attempt || 0;
            const generation = currentEntityGeneration(kind, id);
            void readThroughEntity('work', id, '/api/works/' + encodeURIComponent(id), {
                validate: value => isRow(value) && value.id === id, requestPolicy: { dedupe: false },
            }).then(function (read) {
                /* A later change to this Work fenced the read's write: read
                 * again, a few times at most, so the Work is not left out. */
                if (read && read.source === 'server' && read.value &&
                    currentEntityGeneration(kind, id) !== generation && tries < 3) {
                    refillDroppedWork(kind, id, tries + 1);
                }
            }).catch(function () { return null; });
        }


        /**
         * Publish a list snapshot without delaying the caller.
         * A same-generation sweep still in progress must finish its delete
         * first, or the write is refused and Recent stays empty. An older
         * generation does not wait and cannot write over the newer sweep.
         * Paint never waits on this.
         * @param {string} listKey
         * @param {unknown} raw
         * @param {string} domain
         * @param {number} domainToken
         * @param {PrksSyncOrder | null} readOrder
         * @param {PrksServerRead} serverRead
         */
        async function publishListAfterSameGenerationSweep(listKey, raw, domain, domainToken, readOrder, serverRead) {
            const pending = domain ? domainInvalidation.get(domain) : null;
            if (pending && pending.generation === domainToken && pending.committed) {
                await pending.committed;
            }
            await cacheListForDomain(listKey, raw, domain, domainToken, readOrder, serverRead);
        }

        /** Same policy as readThroughEntity but for a named list snapshot.
         * @param {string} listKey
         * @param {string} path
         * @param {PrksOfflineReadOptions} [opts]
         * @returns {Promise<PrksOfflineRead>}
         */
        async function readThroughList(listKey, path, opts) {
            const options2 = opts && typeof opts === 'object' ? opts : {};
            const domain = options2.domain ? String(options2.domain) : '';
            const domainToken = currentDomainGeneration(domain);
            const connectionToken = connectivityGeneration;
            throwIfSignalAborted(options2.signal);

            // Explicit opt-in for a validated browse projection, never the default.
            // A CONFIRMED offline state can use a previously acknowledged list
            // without repeatedly retrying an already-failing request. Recheck
            // every fence after IndexedDB: a reconnect, domain mutation/sweep,
            // or abort while the cache read is pending must not show stale rows.
            if (options2.preferCacheWhenOffline === true &&
                state === STATE_OFFLINE && store &&
                typeof store.getList === 'function' &&
                typeof options2.validate === 'function' &&
                !(options2.signal && options2.signal.aborted) &&
                !ineligibleLists.has(listKey) &&
                !isDomainBlocked(domain)) {
                const blocks = blocksOf(null, listKey);
                const repairing = checkMergeRepairs();
                const known = repairing ? await repairing : true;
                let cached = null;
                if (known) {
                    try { cached = await store.getList(listKey); }
                    catch (_e) { /* Cache failure keeps the normal server-first path. */ }
                }
                throwIfSignalAborted(options2.signal);
                if (cached && !cachedShapeOk(options2.validate, cached.value)) {
                    await notLongerThanWatermark(dropCachedIf(null, listKey, failsShape(options2.validate)));
                    cached = null;
                }
                if (cached && state === STATE_OFFLINE &&
                    connectivityGeneration === connectionToken &&
                    currentDomainGeneration(domain) === domainToken &&
                    !ineligibleLists.has(listKey) && blocksOf(null, listKey) === blocks &&
                    !isDomainBlocked(domain) &&
                    !attemptHidesList(listKey, domain)) {
                    reconcileCore.observe(cached.value, readOrderOf(cached));
                    return { value: cached.value, source: 'cache', cachedAt: cached.cachedAt };
                }
            }

            // Capture reachability at real network start, after optional
            // IndexedDB cache lookup. The earlier connectionToken still
            // guards a stale cached result across offline transitions.
            const pendingMark = readMarkFor(domain, domainToken);
            const evidence = { mark: pendingMark instanceof Promise ? await pendingMark : pendingMark };
            const networkToken = connectivityGeneration;
            let raw;
            try {
                raw = await fetchJsonStrict(path, options2, evidence);
            } catch (err) {
                if (isAbort(root, err)) throw err;
                if (isDomainError(err)) {
                    noteRequestSuccess(networkToken);
                    if (err.status === 404) {
                        await dropAfterAbsence(null, listKey);
                        return { value: null, source: 'server', cachedAt: null };
                    }
                    throw err;
                }
                noteRequestFailure();
                if (ineligibleLists.has(listKey) || isDomainBlocked(domain)) {
                    return { value: null, source: 'unavailable', cachedAt: null };
                }
                const fallbackOnlineToken = onlineGeneration;
                if (store) {
                    const blocks = blocksOf(null, listKey);
                    const repairing = checkMergeRepairs();
                    const known = repairing ? await repairing : true;
                    const cached = !known ? null : await store.getList(listKey).catch(function () {
                        return null;
                    });
                    // A completed sweep may unblock this domain while an
                    // older IndexedDB snapshot is still resolving. Recheck
                    // the generation and reachability after the await.
                    throwIfSignalAborted(options2.signal);
                    if (cached && !cachedShapeOk(options2.validate, cached.value)) {
                        await notLongerThanWatermark(dropCachedIf(null, listKey, failsShape(options2.validate)));
                        return { value: null, source: 'unavailable', cachedAt: null };
                    }
                    if (cached &&
                        onlineGeneration === fallbackOnlineToken &&
                        currentDomainGeneration(domain) === domainToken &&
                        !ineligibleLists.has(listKey) && blocksOf(null, listKey) === blocks &&
                        !isDomainBlocked(domain) &&
                        !attemptHidesList(listKey, domain)) {
                        reconcileCore.observe(cached.value, readOrderOf(cached));
                        return { value: cached.value, source: 'cache', cachedAt: cached.cachedAt };
                    }
                }
                return { value: null, source: 'unavailable', cachedAt: null };
            }
            noteRequestSuccess(networkToken);
            // Validate before publishing: a malformed 200 must never replace a
            // good cached list snapshot.
            assertAcceptableShape(options2.validate, raw);
            // Return before the sweep. The publish waits for a same-generation
            // delete, then stores the list. A skipped write stays skipped.
            const readAt = now();
            const order = await readWatermark();
            void publishListAfterSameGenerationSweep(listKey, raw, domain, domainToken, order, evidence.mark);
            reconcileCore.observe(raw, order);
            return { value: raw, source: 'server', cachedAt: readAt };
        }

        function isMutationBlocked() {
            return state !== STATE_ONLINE;
        }

        /**
         * Call before a canonical server-bound mutation. Returns true (and
         * surfaces the standard message) when the mutation must be blocked.
         * Never queues or fakes success. Durable local-first ops use
         * `local-store.js` instead of this guard.
         * @param {string} [message]
         */
        function guardMutation(message) {
            if (!isMutationBlocked()) return false;
            if (typeof root.prksAlertMessage === 'function') {
                root.prksAlertMessage(message || root.prksI18n.t('localSave.offlineRequired'), root.prksI18n.t('shell.ribbon.offline'));
            }
            return true;
        }

        async function diagnostics() {
            const storeStats = store
                ? await store.stats().catch(function () {
                      return null;
                  })
                : null;
            let pdfCount = 0;
            if (cachesApi) {
                try {
                    const name = await pdfCacheNameFor();
                    if (name) {
                        const c = await cachesApi.open(name);
                        const keys = await c.keys();
                        pdfCount = keys.length;
                    }
                } catch (_e) {
                    pdfCount = 0;
                }
            }
            let approxBytes = storeStats ? storeStats.approxBytes : 0;
            if (navigatorApi && navigatorApi.storage && typeof navigatorApi.storage.estimate === 'function') {
                try {
                    const est = await navigatorApi.storage.estimate();
                    if (est && typeof est.usage === 'number') approxBytes = est.usage;
                } catch (_e) {
                    /* keep the store-derived approximation */
                }
            }
            return {
                state: state,
                available: !!(storeStats && storeStats.available),
                entityCount: storeStats ? storeStats.entityCount : 0,
                listCount: storeStats ? storeStats.listCount : 0,
                pdfCount: pdfCount,
                approxBytes: approxBytes,
            };
        }

        /** Browser-side only. Never touches server/SQLite/PDF storage. */
        async function clearCache() {
            let ok = true;
            if (store) {
                ok = await store.clearAll().catch(function () {
                    return false;
                });
            }
            if (cachesApi) {
                try {
                    const name = await pdfCacheNameFor();
                    if (name) await cachesApi.delete(name);
                } catch (_e) {
                    ok = false;
                }
            }
            return ok;
        }

        function getState() {
            return state;
        }

        function init() {
            bindEarlyHints();
            void checkMergeRepairs();
            // Begin a real reachability probe immediately: a runtime that
            // starts up while the PRKS server is unreachable must reach
            // STATE_OFFLINE on its own, without needing a failed Work
            // request first.
            runProbe();
        }

        return {
            init: init,
            getState: getState,
            getConnectivityGeneration: () => connectivityGeneration,
            subscribe: subscribe,
            noteRequestSuccess: noteRequestSuccess,
            noteRequestFailure: noteRequestFailure,
            readThroughEntity: readThroughEntity,
            readThroughList: readThroughList,
            reconcileWorkTag,
            reconcileFolderTag,
            reconcileWorkField,
            reconcileWorkSource,
            reconcileWorkNote,
            reconcilePrivateNote,
            reconcileWorkRole,
            reconcilePdfAnnotation,
            reconcileRecentOpen,
            reconcileCreatedFolder,
            reconcileFolderField,
            reconcileWorkFolder,
            reconcileDeletedFolder,
            reconcileCreatedPlaylist,
            reconcilePlaylistField,
            reconcileWorkPlaylist,
            reconcilePlaylistOrder,
            reconcileDeletedPlaylist,
            reconcileCreatedConcept,
            reconcileConceptField,
            reconcileConceptIdentity,
            reconcileConceptParents,
            reconcileDeletedConcept,
            reconcileCreatedNote,
            reconcileNoteField,
            reconcileDeletedNote,
            reconcileCreatedPosition,
            reconcilePositionField,
            reconcileCreatedPassage,
            reconcilePassageFields,
            reconcileDeletedPassage,
            reconcileProjectOperation,
            reconcileDeletedPosition,
            reconcileCreatedArgument,
            reconcileArgumentField,
            reconcileArgumentSources,
            reconcileArgumentTargets,
            reconcileDeletedArgument,
            reconcileCreatedTag,
            reconcileTagField,
            reconcileDeletedTag,
            reconcileMergedTag,
            reconcileCreatedWork,
            reconcileDeletedWork,
            /** @param {PrksMergeRepair} result */
            reconcileMergedWork: result => { announceMerge(result); return reconcileMergedWork(result); },
            settleMergedWork,
            settleMergedPerson,
            onMergeLearned,
            beginMerge,
            abandonMerge,
            commitMerge,
            holdMerge,
            resolveMergeAttempt,
            reconcileCreatedPerson,
            reconcilePersonField,
            reconcilePersonPortrait,
            reconcileDeletedPerson,
            /** @param {PrksMergeRepair} result */
            reconcileMergedPerson: result => { announceMerge(result); return reconcileMergedPerson(result); },
            reconcileCreatedPersonGroup,
            reconcilePersonGroupField,
            reconcilePersonGroupMember,
            reconcileDeletedPersonGroup,
            cacheEntity: cacheEntity,
            cacheServerEntity: cacheServerEntity,
            readMark: readMark,
            operationOrder: operationOrderOf,
            cacheEntityIfCurrent: cacheEntityIfCurrent,
            cacheServerEntityIfCurrent: cacheServerEntityIfCurrent,
            cacheEditBase: cacheEditBase,
            cacheOrderBase: cacheOrderBase,
            currentEntityGeneration: currentEntityGeneration,
            peekEntity: peekEntity,
            peekList: peekList,
            invalidateEntity: invalidateEntity,
            invalidateList: invalidateList,
            markEntityChanged: markEntityChanged,
            markDomainChanged: markDomainChanged,
            discardOperation: discardOperation,
            markConceptsChanged,
            markNotesChanged,
            markNoteTemplatesChanged,
            markPositionsChanged,
            markProjectReferencesChanged,
            markProjectsChanged,
            markArgumentsChanged,
            markHighlightsChanged,
            markPeopleChanged,
            markPersonGroupsChanged,
            markFoldersChanged,
            markWorksBrowseChanged,
            markRecentChanged,
            markRecentlyAddedChanged,
            markRecordsAdded,
            markPlaylistsChanged,
            markPlaylistsIndexChanged,
            markResearchGraphCoreChanged,
            markResearchGraphPeopleChanged,
            markTagsChanged,
            markWorkRoleDependenciesChanged,
            currentDomainGeneration: currentDomainGeneration,
            isDomainBlocked: isDomainBlocked,
            isMutationBlocked: isMutationBlocked,
            guardMutation: guardMutation,
            diagnostics: diagnostics,
            clearCache: clearCache,
            /* test/inspection hooks */
            _runProbe: runProbe,
            _domainCleanup: domainSweep,
        };
    }

    /** @param {number | null | undefined} ms */
    function formatCachedAt(ms) {
        if (!ms) return '';
        try {
            return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch (_e) {
            return '';
        }
    }

    const production = createPrksOfflineRuntime({ mergeChannel: root.document ? createMergeChannel() : null });

    function prksOfflineRuntimeInit() {
        production.init();
    }
    function prksOfflineRuntimeState() {
        return production.getState();
    }
    function prksOfflineRuntimeGeneration() {
        return production.getConnectivityGeneration();
    }
    /** @param {(state: string) => void} fn */
    function prksOfflineRuntimeSubscribe(fn) {
        return production.subscribe(fn);
    }
    /** @param {unknown} [issuedAtGeneration] */
    function prksOfflineNoteRequestSuccess(issuedAtGeneration) {
        production.noteRequestSuccess(issuedAtGeneration);
    }
    function prksOfflineNoteRequestFailure() {
        production.noteRequestFailure();
    }
    /**
     * @param {string} kind
     * @param {string} id
     * @param {string} path
     * @param {PrksOfflineReadOptions} [opts]
     */
    function prksOfflineReadEntity(kind, id, path, opts) {
        return production.readThroughEntity(kind, id, path, opts);
    }
    /**
     * @param {string} listKey
     * @param {string} path
     * @param {PrksOfflineReadOptions} [opts]
     */
    function prksOfflineReadList(listKey, path, opts) {
        return production.readThroughList(listKey, path, opts);
    }
    /**
     * @param {string} kind
     * @param {string} id
     * @param {unknown} value
     * @param {PrksServerRead | null} [mark] prksOfflineReadMark() taken before the request
     */
    function prksOfflineCacheServerEntity(kind, id, value, mark) {
        return production.cacheServerEntity(kind, id, value, mark);
    }
    /** Take before a server GET whose answer goes to prksOfflineCacheServerEntity.
     * @param {{ kind: string, id: string, token: number }} [entity]
     */
    function prksOfflineReadMark(entity) {
        return production.readMark(entity);
    }
    /**
     * @param {string} kind
     * @param {string} id
     * @param {Record<string, Record<string, { value: string, revision: number } | null>>} read
     */
    function prksOfflineCacheEditBase(kind, id, read) {
        return production.cacheEditBase(kind, id, read);
    }
    /**
     * @param {string} playlistId
     * @param {{ work_ids: string[], revision: number }} read
     * @param {number} [since]
     */
    function prksOfflineCacheOrderBase(playlistId, read, since) {
        return production.cacheOrderBase(playlistId, read, since);
    }
    /** The coherence generation of a cached entity, for a later `since` merge.
     * @param {string} kind
     * @param {string} id
     */
    function prksOfflineEntityGeneration(kind, id) {
        return production.currentEntityGeneration(kind, id);
    }
    /**
     * @param {string} kind
     * @param {string} id
     * @param {string} [domain] the coherence domain that the entity belongs to
     */
    function prksOfflinePeekEntity(kind, id, domain) {
        return production.peekEntity(kind, id, domain);
    }
    /**
     * @param {string} listKey
     * @param {string} domain
     */
    function prksOfflinePeekList(listKey, domain) {
        return production.peekList(listKey, domain);
    }
    /**
     * @param {string} kind
     * @param {string} id
     * @param {unknown} value
     * @param {number} coherenceToken
     * @param {PrksServerRead | null} mark prksOfflineReadMark() taken before the server read
     */
    function prksOfflineCacheEntityIfCurrent(kind, id, value, coherenceToken, mark) {
        return production.cacheServerEntityIfCurrent(kind, id, value, coherenceToken, mark);
    }
    /**
     * @param {string} kind
     * @param {string} id
     * @param {{ refill?: boolean }} [options]
     */
    function prksOfflineMarkEntityChanged(kind, id, options) {
        return production.markEntityChanged(kind, id, options);
    }
    /** @param {string} domain */
    function prksOfflineDomainGeneration(domain) {
        return production.currentDomainGeneration(domain);
    }
    /** @param {string} domain */
    function prksOfflineIsDomainBlocked(domain) {
        return production.isDomainBlocked(domain);
    }
    /** @param {string} [message] */
    function prksOfflineGuardMutation(message) {
        return production.guardMutation(message);
    }
    function prksOfflineDiagnostics() {
        return production.diagnostics();
    }
    function prksOfflineClearCache() {
        return production.clearCache();
    }

    const api = {
        createPrksOfflineRuntime: createPrksOfflineRuntime,
        PRKS_OFFLINE_DOMAIN_RESEARCH_GRAPH_CORE: DOMAIN_RESEARCH_GRAPH_CORE,
        PRKS_OFFLINE_DOMAIN_RESEARCH_GRAPH_PEOPLE: DOMAIN_RESEARCH_GRAPH_PEOPLE,
        prksOfflineMarkResearchGraphCoreChanged: production.markResearchGraphCoreChanged,
        prksOfflineMarkResearchGraphPeopleChanged: production.markResearchGraphPeopleChanged,
        prksOfflineFormatCachedAt: formatCachedAt,
        prksOfflineRuntimeInit: prksOfflineRuntimeInit,
        prksOfflineRuntimeState: prksOfflineRuntimeState,
        prksOfflineRuntimeGeneration: prksOfflineRuntimeGeneration,
        prksOfflineRuntimeSubscribe: prksOfflineRuntimeSubscribe,
        prksOfflineNoteRequestSuccess: prksOfflineNoteRequestSuccess,
        prksOfflineNoteRequestFailure: prksOfflineNoteRequestFailure,
        prksOfflineReadEntity: prksOfflineReadEntity,
        prksOfflineReadList: prksOfflineReadList,
        prksOfflineCacheServerEntity: prksOfflineCacheServerEntity,
        prksOfflineReadMark: prksOfflineReadMark,
        prksOfflineOperationOrder: production.operationOrder,
        prksOfflineCacheEditBase: prksOfflineCacheEditBase,
        prksOfflineCacheOrderBase: prksOfflineCacheOrderBase,
        prksOfflineEntityGeneration: prksOfflineEntityGeneration,
        prksOfflinePeekEntity: prksOfflinePeekEntity,
        prksOfflinePeekList: prksOfflinePeekList,
        prksOfflineReconcileWorkTag: production.reconcileWorkTag,
        prksOfflineReconcileFolderTag: production.reconcileFolderTag,
        prksOfflineReconcileWorkField: production.reconcileWorkField,
        prksOfflineReconcileWorkSource: production.reconcileWorkSource,
        prksOfflineReconcileWorkNote: production.reconcileWorkNote,
        prksOfflineReconcilePrivateNote: production.reconcilePrivateNote,
        prksOfflineReconcileWorkRole: production.reconcileWorkRole,
        prksOfflineReconcilePdfAnnotation: production.reconcilePdfAnnotation,
        prksOfflineReconcileRecentOpen: production.reconcileRecentOpen,
        prksOfflineReconcileCreatedFolder: production.reconcileCreatedFolder,
        prksOfflineReconcileFolderField: production.reconcileFolderField,
        prksOfflineReconcileWorkFolder: production.reconcileWorkFolder,
        prksOfflineReconcileDeletedFolder: production.reconcileDeletedFolder,
        prksOfflineReconcileCreatedPlaylist: production.reconcileCreatedPlaylist,
        prksOfflineReconcilePlaylistField: production.reconcilePlaylistField,
        prksOfflineReconcileWorkPlaylist: production.reconcileWorkPlaylist,
        prksOfflineReconcilePlaylistOrder: production.reconcilePlaylistOrder,
        prksOfflineReconcileDeletedPlaylist: production.reconcileDeletedPlaylist,
        prksOfflineReconcileCreatedConcept: production.reconcileCreatedConcept,
        prksOfflineReconcileConceptField: production.reconcileConceptField,
        prksOfflineReconcileConceptIdentity: production.reconcileConceptIdentity,
        prksOfflineReconcileConceptParents: production.reconcileConceptParents,
        prksOfflineReconcileDeletedConcept: production.reconcileDeletedConcept,
        prksOfflineReconcileCreatedNote: production.reconcileCreatedNote,
        prksOfflineReconcileNoteField: production.reconcileNoteField,
        prksOfflineReconcileDeletedNote: production.reconcileDeletedNote,
        prksOfflineReconcileCreatedPosition: production.reconcileCreatedPosition,
        prksOfflineReconcileCreatedPassage: production.reconcileCreatedPassage,
        prksOfflineReconcilePassageFields: production.reconcilePassageFields,
        prksOfflineReconcileDeletedPassage: production.reconcileDeletedPassage,
        prksOfflineReconcilePositionField: production.reconcilePositionField,
        prksOfflineReconcileProjectOperation: production.reconcileProjectOperation,
        prksOfflineReconcileDeletedPosition: production.reconcileDeletedPosition,
        prksOfflineReconcileCreatedArgument: production.reconcileCreatedArgument,
        prksOfflineReconcileArgumentField: production.reconcileArgumentField,
        prksOfflineReconcileArgumentSources: production.reconcileArgumentSources,
        prksOfflineReconcileArgumentTargets: production.reconcileArgumentTargets,
        prksOfflineReconcileDeletedArgument: production.reconcileDeletedArgument,
        prksOfflineReconcileCreatedTag: production.reconcileCreatedTag,
        prksOfflineReconcileTagField: production.reconcileTagField,
        prksOfflineReconcileDeletedTag: production.reconcileDeletedTag,
        prksOfflineReconcileMergedTag: production.reconcileMergedTag,
        prksOfflineReconcileCreatedWork: production.reconcileCreatedWork,
        prksOfflineReconcileDeletedWork: production.reconcileDeletedWork,
        prksOfflineReconcileMergedWork: production.reconcileMergedWork,
        prksOfflineSettleMergedWork: production.settleMergedWork,
        prksOfflineSettleMergedPerson: production.settleMergedPerson,
        prksOfflineOnMergeLearned: production.onMergeLearned,
        prksOfflineBeginMerge: production.beginMerge,
        prksOfflineAbandonMerge: production.abandonMerge,
        prksOfflineCommitMerge: production.commitMerge,
        prksOfflineHoldMerge: production.holdMerge,
        prksOfflineReconcileCreatedPerson: production.reconcileCreatedPerson,
        prksOfflineReconcilePersonField: production.reconcilePersonField,
        prksOfflineReconcilePersonPortrait: production.reconcilePersonPortrait,
        prksOfflineReconcileDeletedPerson: production.reconcileDeletedPerson,
        prksOfflineReconcileMergedPerson: production.reconcileMergedPerson,
        prksOfflineReconcileCreatedPersonGroup: production.reconcileCreatedPersonGroup,
        prksOfflineReconcilePersonGroupField: production.reconcilePersonGroupField,
        prksOfflineReconcilePersonGroupMember: production.reconcilePersonGroupMember,
        prksOfflineReconcileDeletedPersonGroup: production.reconcileDeletedPersonGroup,
        prksOfflineMarkTagsChanged: production.markTagsChanged,
        prksOfflineMarkWorkRoleDependenciesChanged: production.markWorkRoleDependenciesChanged,
        prksOfflineCacheEntityIfCurrent: prksOfflineCacheEntityIfCurrent,
        prksOfflineMarkEntityChanged: prksOfflineMarkEntityChanged,
        prksOfflineDiscardOperation: production.discardOperation,
        prksOfflineDomainGeneration: prksOfflineDomainGeneration,
        prksOfflineIsDomainBlocked: prksOfflineIsDomainBlocked,
        prksOfflineMarkConceptsChanged: production.markConceptsChanged,
        prksOfflineMarkNotesChanged: production.markNotesChanged,
        prksOfflineMarkNoteTemplatesChanged: production.markNoteTemplatesChanged,
        prksOfflineMarkPositionsChanged: production.markPositionsChanged,
        prksOfflineMarkProjectReferencesChanged: production.markProjectReferencesChanged,
        prksOfflineMarkProjectsChanged: production.markProjectsChanged,
        prksOfflineMarkArgumentsChanged: production.markArgumentsChanged,
        prksOfflineMarkHighlightsChanged: production.markHighlightsChanged,
        prksOfflineMarkPeopleChanged: production.markPeopleChanged,
        prksOfflineMarkPersonGroupsChanged: production.markPersonGroupsChanged,
        prksOfflineMarkPlaylistsChanged: production.markPlaylistsChanged,
        prksOfflineMarkPlaylistsIndexChanged: production.markPlaylistsIndexChanged,
        prksOfflineGuardMutation: prksOfflineGuardMutation,
        prksOfflineDiagnostics: prksOfflineDiagnostics,
        prksOfflineClearCache: prksOfflineClearCache,
        PRKS_OFFLINE_STATE_ONLINE: STATE_ONLINE,
        PRKS_OFFLINE_STATE_OFFLINE: STATE_OFFLINE,
        PRKS_OFFLINE_STATE_RECONNECTING: STATE_RECONNECTING,
        prksOfflinePdfCacheName: function () {
            return pdfCacheName(null);
        },
        PRKS_OFFLINE_DOMAIN_CONCEPTS: DOMAIN_CONCEPTS,
        PRKS_OFFLINE_CONCEPTS_LIST_KEY: CONCEPTS_LIST_KEY,
        PRKS_OFFLINE_DOMAIN_NOTES: DOMAIN_NOTES,
        PRKS_OFFLINE_DOMAIN_POSITIONS: DOMAIN_POSITIONS,
        PRKS_OFFLINE_DOMAIN_PROJECT_REFERENCES: DOMAIN_PROJECT_REFERENCES,
        PRKS_OFFLINE_DOMAIN_PROJECTS: DOMAIN_PROJECTS,
        PRKS_OFFLINE_DOMAIN_RESEARCH_GRAPH_PROJECTS: DOMAIN_RESEARCH_GRAPH_PROJECTS,
        PRKS_OFFLINE_NOTES_LIST_KEY: NOTES_LIST_KEY,
        PRKS_OFFLINE_POSITIONS_LIST_KEY: POSITIONS_LIST_KEY,
        PRKS_OFFLINE_DOMAIN_ARGUMENTS: DOMAIN_ARGUMENTS,
        PRKS_OFFLINE_ARGUMENTS_LIST_KEY: ARGUMENTS_LIST_KEY,
        PRKS_OFFLINE_DOMAIN_PEOPLE: DOMAIN_PEOPLE,
        PRKS_OFFLINE_PEOPLE_LIST_KEY: PEOPLE_LIST_KEY,
        PRKS_OFFLINE_DOMAIN_PERSON_GROUPS: DOMAIN_PERSON_GROUPS,
        PRKS_OFFLINE_PERSON_GROUPS_LIST_KEY: PERSON_GROUPS_LIST_KEY,
        PRKS_OFFLINE_DOMAIN_PLAYLISTS: DOMAIN_PLAYLISTS,
        PRKS_OFFLINE_PLAYLISTS_LIST_KEY: PLAYLISTS_LIST_KEY,
        PRKS_OFFLINE_DOMAIN_FOLDERS: DOMAIN_FOLDERS,
        PRKS_OFFLINE_FOLDERS_LIST_KEY: FOLDERS_LIST_KEY,
        prksOfflineMarkFoldersChanged: production.markFoldersChanged,
        PRKS_OFFLINE_DOMAIN_WORKS_BROWSE: DOMAIN_WORKS_BROWSE,
        PRKS_OFFLINE_WORKS_BROWSE_LIST_KEY: WORKS_BROWSE_LIST_KEY,
        prksOfflineMarkWorksBrowseChanged: production.markWorksBrowseChanged,
        PRKS_OFFLINE_DOMAIN_RECENT: DOMAIN_RECENT,
        PRKS_OFFLINE_RECENT_LIST_KEY: RECENT_LIST_KEY,
        prksOfflineMarkRecentChanged: production.markRecentChanged,
        PRKS_OFFLINE_DOMAIN_RECENTLY_ADDED: DOMAIN_RECENTLY_ADDED,
        PRKS_OFFLINE_RECENTLY_ADDED_LIST_KEY: RECENTLY_ADDED_LIST_KEY,
        prksOfflineMarkRecentlyAddedChanged: production.markRecentlyAddedChanged,
        prksOfflineMarkRecordsAdded: production.markRecordsAdded,
    };

    Object.assign(root, api);

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
