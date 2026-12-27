/**
 * Client request coordinator for ordinary same-origin PRKS /api traffic.
 * Does not monkeypatch fetch. Persistent caching/offline sync is out of scope.
 * Best-effort reachability signalling (dynamic lookups of
 * prksOfflineNoteRequestSuccess / prksOfflineNoteRequestFailure)
 * is transport-health only: a resolved Response means PRKS answered; a
 * non-abort transport rejection after retries are exhausted means it did not.
 * Managed PDF GETs (/api/assets/<id>/content) are excluded: the service worker may
 * resolve those from Cache Storage without the PRKS server answering.
 *
 * Library epoch (docs/postgresql-architecture.md §10.4, §11.4): every Library
 * mutation names the epoch the page loaded in `PRKS-Library-Epoch`. In a
 * page that is the browser scope's page epoch (browser-scope.js); without a
 * browser scope (Node tests) the first epoch an answer carries, or one read
 * from `GET /api/session` before the first mutation. Once known it never
 * changes: a page loaded before a restore keeps naming the older epoch, and
 * the server refuses its mutations until a reload. Every answer's header is
 * reported to the browser scope, which tells the page the Library was
 * restored. An unknown epoch sends no header, and the server refuses the
 * mutation.
 */
(function (root) {
    'use strict';

    const PRKS_REQUEST_MAX_READS = 4;
    const PRKS_REQUEST_MAX_BACKGROUND_READS = 1;
    const PRKS_REQUEST_BURST_FRESH_MS = 1500;
    const PRKS_REQUEST_CACHE_MAX_BYTES = 2 * 1024 * 1024;
    const PRKS_REQUEST_CACHE_MAX_ENTRIES = 32;
    const PRKS_REQUEST_RETRY_MAX = 2;
    // Bounds ordinary GET/HEAD time-to-response-headers, not response bodies.
    // Managed PDF byte reads are excluded from this header deadline.
    const PRKS_REQUEST_READ_HEADER_TIMEOUT_MS = 60000;
    const PRKS_REQUEST_RETRY_DELAYS_MS = [250, 750];
    const PRKS_REQUEST_RETRY_STATUSES = { 502: true, 503: true, 504: true };

    const DEDUPE_HEADER_NAMES = [
        'accept',
        'authorization',
        'cache-control',
        'content-type',
        'if-modified-since',
        'if-none-match',
        'pragma',
    ];

    function makeAbortError() {
        if (typeof DOMException === 'function') {
            try {
                return new DOMException('The operation was aborted.', 'AbortError');
            } catch (_e) {
                /* fall through */
            }
        }
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        return err;
    }

    function prksIsAbortError(error) {
        if (!error) return false;
        if (error.name === 'AbortError') return true;
        if (typeof DOMException === 'function' && error instanceof DOMException) {
            return error.name === 'AbortError' || error.code === 20;
        }
        return false;
    }

    function reachabilityGeneration() {
        return typeof root.prksOfflineRuntimeGeneration === 'function'
            ? root.prksOfflineRuntimeGeneration() : undefined;
    }

    function reportPrksReachable(issuedAtGeneration) {
        if (typeof root.prksOfflineNoteRequestSuccess === 'function') {
            root.prksOfflineNoteRequestSuccess(issuedAtGeneration);
        }
    }

    function reportPrksUnreachable(error) {
        if (prksIsAbortError(error)) return;
        if (typeof root.prksOfflineNoteRequestFailure === 'function') {
            root.prksOfflineNoteRequestFailure();
        }
    }

    function defaultNow() {
        if (typeof Date !== 'undefined' && typeof Date.now === 'function') return Date.now();
        return 0;
    }

    function defaultRandom() {
        return Math.random();
    }

    function defaultOnline() {
        return typeof navigator === 'undefined' || navigator.onLine !== false;
    }

    function defaultSleep(ms, signal) {
        return new Promise(function (resolve, reject) {
            if (signal && signal.aborted) {
                reject(makeAbortError());
                return;
            }
            var timer = setTimeout(function () {
                if (signal && typeof signal.removeEventListener === 'function' && onAbort) {
                    signal.removeEventListener('abort', onAbort);
                }
                resolve();
            }, ms);
            function onAbort() {
                clearTimeout(timer);
                if (signal && typeof signal.removeEventListener === 'function') {
                    signal.removeEventListener('abort', onAbort);
                }
                reject(makeAbortError());
            }
            if (signal && typeof signal.addEventListener === 'function') {
                signal.addEventListener('abort', onAbort);
            }
        });
    }

    function defaultFetch(url, init) {
        return fetch(url, init);
    }

    const PRKS_LIBRARY_EPOCH_HEADER = 'PRKS-Library-Epoch';
    const PRKS_SESSION_PATH = '/api/session';
    // The server's own grammar for the header: 1 to the largest bigint.
    const EPOCH_PATTERN = /^[1-9][0-9]{0,18}$/;
    const PRKS_SESSION_TIMEOUT_MS = 10000;

    function epochOf(value) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) value = String(value);
        return typeof value === 'string' && EPOCH_PATTERN.test(value) ? value : null;
    }

    function isLibraryMutation(url, init) {
        const method = methodOf(init);
        if (method === 'GET' || method === 'HEAD') return false;
        const path = String(url || '').split(/[?#]/)[0];
        return path.indexOf('/api/') === 0;
    }

    function hasHeader(headers, name) {
        const lower = name.toLowerCase();
        return Object.prototype.hasOwnProperty.call(headerMap(headers), lower);
    }

    function withHeader(headers, name, value) {
        const out = {};
        const map = headerMap(headers);
        Object.keys(map).forEach(function (key) { out[key] = map[key]; });
        out[name] = value;
        return out;
    }

    /**
     * The Library epoch this page acts under. Its `fetch` adds the header to
     * a Library mutation and notes the header on every answer, and a 401 for
     * the browser scope; `headers()`
     * resolves to the header for a caller that sends its own request;
     * `note(response)` records an answer's epoch.
     */
    function createPrksLibraryEpoch(deps) {
        const options = deps && typeof deps === 'object' ? deps : {};
        const fetchImpl = options.fetchImpl || defaultFetch;
        // The page's browser scope, looked up when needed (it loads after this file).
        const scopeOf = typeof options.scope === 'function' ? options.scope : function () { return null; };
        // The first mutation waits on this read while it holds the mutation
        // slot, so the read is bounded: past it the mutation goes without.
        const sessionTimeoutMs = options.sessionTimeoutMs > 0 ? options.sessionTimeoutMs : PRKS_SESSION_TIMEOUT_MS;
        let epoch = null;
        let pendingRead = null;

        function note(response) {
            if (response && response.status === 401) {
                const page = scopeOf();
                if (page && typeof page.noteUnauthorized === 'function') page.noteUnauthorized();
            }
            const headers = response && response.headers;
            if (response && response.status === 403) {
                const refusing = scopeOf();
                if (refusing && typeof refusing.noteRefusal === 'function') refusing.noteRefusal();
            }
            if (!headers || typeof headers.get !== 'function') return;
            const seen = epochOf(headers.get(PRKS_LIBRARY_EPOCH_HEADER));
            if (!seen) return;
            const scope = scopeOf();
            if (scope && typeof scope.noteEpoch === 'function') {
                try { scope.noteEpoch(seen); } catch (_e) { /* the scope's own concern */ }
            } else if (!epoch) {
                epoch = seen;
            }
        }

        function readSession() {
            if (pendingRead) return pendingRead;
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = setTimeout(function () { if (controller) controller.abort(); }, sessionTimeoutMs);
            // A read that loses to its deadline may answer after a newer one: it writes nothing.
            let expired = false;
            const read = Promise.resolve()
                .then(function () {
                    return fetchImpl(PRKS_SESSION_PATH, {
                        method: 'GET',
                        credentials: 'same-origin',
                        cache: 'no-store',
                        headers: { Accept: 'application/json' },
                        signal: controller ? controller.signal : undefined,
                    });
                })
                .then(function (response) {
                    if (expired) return;
                    note(response);
                    if (epoch || !response.ok) return;
                    return response.json().then(function (body) {
                        const library = body && body.library;
                        const read = epochOf(library && library.epoch);
                        if (read && !epoch && !expired) epoch = read;
                    });
                })
                .catch(function () { /* unknown: the mutation goes without it */ });
            // A fetch that ignores its signal still cannot hold the caller past the deadline.
            let deadlineTimer = null;
            const deadline = new Promise(function (resolve) {
                deadlineTimer = setTimeout(function () { expired = true; resolve(); }, sessionTimeoutMs);
            });
            pendingRead = Promise.race([read, deadline]).then(function () {
                clearTimeout(timer);
                clearTimeout(deadlineTimer);
                pendingRead = null;
            });
            return pendingRead;
        }

        function untilAborted(signal) {
            if (!signal || typeof signal.addEventListener !== 'function') return null;
            return new Promise(function (_resolve, reject) {
                if (signal.aborted) { reject(makeAbortError()); return; }
                signal.addEventListener('abort', function () { reject(makeAbortError()); }, { once: true });
            });
        }

        function headers() {
            if (epoch) return Promise.resolve({ [PRKS_LIBRARY_EPOCH_HEADER]: epoch });
            const scope = scopeOf();
            const known = scope && typeof scope.pageEpoch === 'function'
                // The page's epoch is the one its scope bound with.
                ? Promise.resolve(scope.resolve()).then(function () {
                    const bound = epochOf(scope.pageEpoch());
                    if (bound && !epoch) epoch = bound;
                }, function () { /* no scope: no epoch */ })
                : readSession();
            return known.then(function () {
                return epoch ? { [PRKS_LIBRARY_EPOCH_HEADER]: epoch } : {};
            });
        }

        async function epochFetch(url, init, onTransportStart) {
            let sent = init;
            if (isLibraryMutation(url, init) && !hasHeader(init && init.headers, PRKS_LIBRARY_EPOCH_HEADER)) {
                // A caller that gives up while the session is read is answered at once.
                const aborted = untilAborted(init && init.signal);
                const extra = await (aborted ? Promise.race([headers(), aborted]) : headers());
                if (extra[PRKS_LIBRARY_EPOCH_HEADER]) {
                    sent = Object.assign({}, init, {
                        headers: withHeader(init && init.headers, PRKS_LIBRARY_EPOCH_HEADER,
                            extra[PRKS_LIBRARY_EPOCH_HEADER]),
                    });
                }
            }
            // Library epoch preflight may have awaited /api/session.
            if (typeof onTransportStart === 'function') onTransportStart();
            const response = await fetchImpl(url, sent);
            note(response);
            return response;
        }

        return {
            fetch: epochFetch,
            headers: headers,
            note: note,
            current: function () { return epoch; },
        };
    }

    function defaultQueueOwnedWrite(method, path) {
        const core = root.prksSyncReconcile;
        if (!core || typeof core.queueOwnedWrite !== 'function') {
            throw new Error('sync-reconcile.js must load before a PRKS mutation is sent.'); // i18n-exempt: load-order fault
        }
        return core.queueOwnedWrite(method, path);
    }

    function queueOwnedWriteError() {
        const err = new Error('Research Projects and Passages change only through queued sync operations.'); // i18n-exempt: programming fault
        err.name = 'PrksQueueOwnedWrite';
        err.code = 'queue_owned_route';
        return err;
    }

    function defaultOrigin() {
        if (typeof location !== 'undefined' && location && location.origin) return location.origin;
        return 'http://127.0.0.1';
    }

    function methodOf(fetchOptions) {
        const raw = fetchOptions && fetchOptions.method != null ? String(fetchOptions.method) : 'GET'; // i18n-exempt: HTTP method
        return raw.toUpperCase() || 'GET';
    }

    function isPersonProfileImagePath(pathname) {
        return /^\/api\/persons\/[^/]+\/profile-image$/.test(pathname);
    }

    function isWorkThumbnailPath(pathname) {
        return /^\/api\/works\/[^/]+\/thumbnail$/.test(pathname);
    }

    function isManagedPdfHref(href) {
        const path = String(href || '').split('?')[0];
        return /^\/api\/assets\/[^/]+\/content$/.test(path);
    }

    function classifyRequest(method, parsed) {
        const pathname = parsed.pathname;
        if (isPersonProfileImagePath(pathname) || isWorkThumbnailPath(pathname)) return 'mutation';
        if (method === 'GET' || method === 'HEAD') return 'read';
        if (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE') return 'mutation';
        return 'mutation';
    }

    function headerMap(headers) {
        const out = Object.create(null);
        if (!headers) return out;
        if (typeof Headers === 'function' && headers instanceof Headers) {
            headers.forEach(function (value, name) {
                out[String(name).toLowerCase()] = String(value);
            });
            return out;
        }
        if (Array.isArray(headers)) {
            headers.forEach(function (pair) {
                if (!pair || pair.length < 2) return;
                out[String(pair[0]).toLowerCase()] = String(pair[1]);
            });
            return out;
        }
        if (typeof headers === 'object') {
            Object.keys(headers).forEach(function (name) {
                const value = headers[name];
                if (value == null) return;
                out[String(name).toLowerCase()] = String(value);
            });
        }
        return out;
    }

    function hasRangeHeader(headers) {
        const map = headerMap(headers);
        return Object.prototype.hasOwnProperty.call(map, 'range') && map.range !== '';
    }

    function hasRequestBody(fetchOptions) {
        if (!fetchOptions) return false;
        const body = fetchOptions.body;
        return body != null && body !== '';
    }

    function resolveApiUrl(url, origin) {
        if (url == null) {
            throw new TypeError('prksRequest requires a same-origin /api URL.');
        }
        const raw = String(url);
        let parsed;
        try {
            parsed = new URL(raw, origin);
        } catch (_e) {
            throw new TypeError('prksRequest requires a same-origin /api URL.');
        }
        if (parsed.origin !== origin) {
            throw new TypeError('prksRequest only accepts same-origin /api URLs.');
        }
        if (parsed.pathname !== '/api' && parsed.pathname.indexOf('/api/') !== 0) {
            throw new TypeError('prksRequest only accepts same-origin /api URLs.');
        }
        return parsed;
    }

    function identityPath(parsed) {
        return parsed.pathname + parsed.search;
    }

    function relevantHeaderKey(headers) {
        const map = headerMap(headers);
        const parts = [];
        DEDUPE_HEADER_NAMES.forEach(function (name) {
            if (Object.prototype.hasOwnProperty.call(map, name) && map[name] !== '') {
                parts.push(name + ':' + map[name]);
            }
        });
        return parts.join('\n');
    }

    function isJsonContentType(headers) {
        if (!headers || typeof headers.get !== 'function') return false;
        const raw = headers.get('Content-Type') || headers.get('content-type') || '';
        const type = String(raw).split(';')[0].trim().toLowerCase();
        return type === 'application/json';
    }

    function contentLengthBytes(headers) {
        if (!headers || typeof headers.get !== 'function') return null;
        const raw = headers.get('Content-Length') || headers.get('content-length');
        if (raw == null || raw === '') return null;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return null;
        return n;
    }

    function jitteredDelay(baseMs, random) {
        const span = baseMs * 0.25;
        const delta = (random() * 2 - 1) * span;
        const ms = Math.round(baseMs + delta);
        return ms < 0 ? 0 : ms;
    }

    function isRetryableNetworkError(error) {
        if (!error) return false;
        if (prksIsAbortError(error)) return false;
        return true;
    }

    function emptyCounts() {
        return {
            started: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            retries: 0,
            dedupeJoins: 0,
            burstCacheHits: 0,
        };
    }

    /* Responses a caller got from a request that another caller started
     * (a joined flight or the burst cache): they are as old as that request.
     * Each maps to the `startEvidence` of that caller's policy, or null. */
    const sharedResponses = typeof WeakMap === 'function' ? new WeakMap() : null;

    function markShared(response, startEvidence) {
        if (sharedResponses && response && typeof response === 'object') {
            sharedResponses.set(response, startEvidence === undefined ? null : startEvidence);
        }
        return response;
    }

    /** True when `response` answers a request that another caller started. */
    function prksResponseIsShared(response) {
        return !!(sharedResponses && response && typeof response === 'object' && sharedResponses.has(response));
    }

    /** What the caller that started the request of a shared `response` passed
     * as `policy.startEvidence`; null when it passed none. */
    function prksSharedResponseStart(response) {
        return prksResponseIsShared(response) ? sharedResponses.get(response) : null;
    }

    function createPrksRequestCoordinator(deps) {
        const options = deps && typeof deps === 'object' ? deps : {};
        const fetchImpl = options.fetchImpl || defaultFetch;
        const now = options.now || defaultNow;
        const sleep = options.sleep || defaultSleep;
        const random = options.random || defaultRandom;
        const online = options.online || defaultOnline;
        const origin = options.origin || defaultOrigin();
        const queueOwnedWrite = options.queueOwnedWrite || defaultQueueOwnedWrite;
        const setTimer = options.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
        const clearTimer = options.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
        const readHeaderTimeoutMs = options.readHeaderTimeoutMs == null
            ? PRKS_REQUEST_READ_HEADER_TIMEOUT_MS
            : Number(options.readHeaderTimeoutMs);
        if (!Number.isFinite(readHeaderTimeoutMs) || readHeaderTimeoutMs <= 0) {
            throw new TypeError('readHeaderTimeoutMs must be a positive finite number.');
        }

        let mutationEpoch = 0;
        const inFlightReads = Object.create(null);
        const cacheEntries = [];
        const fgQueue = [];
        const bgQueue = [];
        const mutationQueue = [];
        let activeFgReads = 0;
        let activeBgReads = 0;
        let activeMutation = 0;

        let measuredFrom = now();
        let counts = emptyCounts();
        const peaks = { activeReads: 0, queuedReads: 0, queuedMutations: 0 };
        const waitSums = { readMs: 0, readN: 0, readMaxMs: 0, mutationMs: 0, mutationN: 0, mutationMaxMs: 0 };

        function recordReadWait(ms) {
            const n = ms < 0 ? 0 : ms;
            waitSums.readMs += n;
            waitSums.readN += 1;
            if (n > waitSums.readMaxMs) waitSums.readMaxMs = n;
        }

        function recordMutationWait(ms) {
            const n = ms < 0 ? 0 : ms;
            waitSums.mutationMs += n;
            waitSums.mutationN += 1;
            if (n > waitSums.mutationMaxMs) waitSums.mutationMaxMs = n;
        }

        function queuedReads() {
            return fgQueue.length + bgQueue.length;
        }

        function touchPeaks() {
            const activeReads = activeFgReads + activeBgReads;
            if (activeReads > peaks.activeReads) peaks.activeReads = activeReads;
            const qr = queuedReads();
            if (qr > peaks.queuedReads) peaks.queuedReads = qr;
            if (mutationQueue.length > peaks.queuedMutations) peaks.queuedMutations = mutationQueue.length;
        }

        function bumpEpochAndClearCache() {
            mutationEpoch += 1;
            cacheEntries.length = 0;
        }

        function evictCache(nowMs) {
            let i = 0;
            while (i < cacheEntries.length) {
                if (cacheEntries[i].expiresAt <= nowMs) cacheEntries.splice(i, 1);
                else i += 1;
            }
            while (cacheEntries.length > PRKS_REQUEST_CACHE_MAX_ENTRIES) {
                cacheEntries.shift();
            }
        }

        function cacheGet(key, nowMs) {
            evictCache(nowMs);
            for (let i = 0; i < cacheEntries.length; i++) {
                const entry = cacheEntries[i];
                if (entry.key === key && entry.expiresAt > nowMs) return entry;
            }
            return null;
        }

        function cacheSet(key, response, freshForMs, nowMs, startEvidence) {
            if (!(freshForMs > 0)) return;
            evictCache(nowMs);
            let clone;
            try {
                clone = response.clone();
            } catch (_e) {
                return;
            }
            for (let i = cacheEntries.length - 1; i >= 0; i--) {
                if (cacheEntries[i].key === key) cacheEntries.splice(i, 1);
            }
            cacheEntries.push({
                key: key,
                response: clone,
                startEvidence: startEvidence,
                storedAt: nowMs,
                expiresAt: nowMs + freshForMs,
            });
            evictCache(nowMs);
        }

        function readDedupeKey(method, parsed, fetchOptions) {
            const credentials = fetchOptions && fetchOptions.credentials != null ? String(fetchOptions.credentials) : '';
            const cacheMode = fetchOptions && fetchOptions.cache != null ? String(fetchOptions.cache) : '';
            return [
                method,
                identityPath(parsed),
                relevantHeaderKey(fetchOptions && fetchOptions.headers),
                credentials,
                cacheMode,
                String(mutationEpoch),
            ].join('\n');
        }

        function canDedupe(method, fetchOptions, policy, mode) {
            if (mode !== 'read') return false;
            if (policy && (policy.dedupe === false || policy.reportReachability === false)) return false;
            if (method !== 'GET' && method !== 'HEAD') return false;
            if (hasRequestBody(fetchOptions)) return false;
            if (hasRangeHeader(fetchOptions && fetchOptions.headers)) return false;
            return true;
        }

        function canRetry(method, policy, mode) {
            if (mode !== 'read') return false;
            if (policy && policy.retry === false) return false;
            if (method !== 'GET' && method !== 'HEAD') return false;
            return true;
        }

        function detachSubscriber(sub) {
            if (!sub || !sub.signal || !sub.onAbort) return;
            if (typeof sub.signal.removeEventListener === 'function') {
                sub.signal.removeEventListener('abort', sub.onAbort);
            }
            sub.onAbort = null;
        }

        function rejectAborted(sub) {
            counts.aborted += 1;
            detachSubscriber(sub);
            sub.reject(makeAbortError());
        }

        function deliverClone(sub, response) {
            detachSubscriber(sub);
            try {
                const clone = response.clone();
                sub.resolve(sub.joined ? markShared(clone, sub.startEvidence) : clone);
                counts.completed += 1;
            } catch (err) {
                counts.failed += 1;
                sub.reject(err);
            }
        }

        function deliverError(sub, error) {
            detachSubscriber(sub);
            if (prksIsAbortError(error)) {
                counts.aborted += 1;
                sub.reject(error);
                return;
            }
            counts.failed += 1;
            sub.reject(error);
        }

        function removeQueuedRead(flight) {
            function drop(queue) {
                for (let i = queue.length - 1; i >= 0; i--) {
                    if (queue[i].flight === flight) queue.splice(i, 1);
                }
            }
            drop(fgQueue);
            drop(bgQueue);
        }

        function abortUnderlyingIfOrphaned(flight) {
            if (!flight || flight.settled) return;
            if (flight.subscribers.length > 0) return;
            flight.cancelled = true;
            try {
                flight.controller.abort();
            } catch (_e) {
                /* ignore */
            }
            removeQueuedRead(flight);
            if (flight.dedupeKey && inFlightReads[flight.dedupeKey] === flight) {
                delete inFlightReads[flight.dedupeKey];
            }
        }

        function addReadSubscriber(flight, signal, joined) {
            return new Promise(function (resolve, reject) {
                const sub = { resolve: resolve, reject: reject, signal: signal || null, onAbort: null,
                    joined: !!joined, startEvidence: flight.startEvidence };
                if (signal && signal.aborted) {
                    rejectAborted(sub);
                    abortUnderlyingIfOrphaned(flight);
                    return;
                }
                if (flight.settled) {
                    if (flight.error) deliverError(sub, flight.error);
                    else deliverClone(sub, flight.response);
                    return;
                }
                if (signal) {
                    sub.onAbort = function () {
                        const idx = flight.subscribers.indexOf(sub);
                        if (idx >= 0) flight.subscribers.splice(idx, 1);
                        rejectAborted(sub);
                        abortUnderlyingIfOrphaned(flight);
                    };
                    signal.addEventListener('abort', sub.onAbort);
                }
                flight.subscribers.push(sub);
            });
        }

        function settleFlightSuccess(flight, response) {
            if (flight.settled) return;
            flight.settled = true;
            flight.response = response;
            const subs = flight.subscribers.splice(0, flight.subscribers.length);
            subs.forEach(function (sub) {
                if (sub.signal && sub.signal.aborted) rejectAborted(sub);
                else deliverClone(sub, response);
            });
        }

        function settleFlightError(flight, error) {
            if (flight.settled) return;
            flight.settled = true;
            flight.error = error;
            const subs = flight.subscribers.splice(0, flight.subscribers.length);
            subs.forEach(function (sub) {
                if (sub.signal && sub.signal.aborted) rejectAborted(sub);
                else deliverError(sub, error);
            });
        }

        function networkInit(fetchOptions, signal) {
            const init = {};
            if (fetchOptions && typeof fetchOptions === 'object') {
                Object.keys(fetchOptions).forEach(function (key) {
                    if (key === 'signal') return;
                    init[key] = fetchOptions[key];
                });
            }
            init.signal = signal;
            return init;
        }

        function shouldRetryStatus(status) {
            return !!PRKS_REQUEST_RETRY_STATUSES[status];
        }

        async function performReadNetwork(href, fetchOptions, retryEnabled, controller, reportReachability, flight) {
            const signal = controller.signal;
            let attempt = 0;
            let lastError = null;
            while (attempt < 1 + (retryEnabled ? PRKS_REQUEST_RETRY_MAX : 0)) {
                if (signal.aborted) throw makeAbortError();
                try {
                    // Snapshot immediately before the real transport attempt.
                    // Old successful responses cannot undo a newer disconnect.
                    let issuedAtGeneration = reachabilityGeneration();
                    const response = await fetchImpl(href, networkInit(fetchOptions, signal),
                        () => { issuedAtGeneration = reachabilityGeneration(); });
                    // A transport that ignores abort may resolve after a
                    // flight's header deadline. Do not publish late responses
                    // or let them incorrectly mark the server reachable.
                    if (signal.aborted) throw makeAbortError();
                    if (reportReachability && !isManagedPdfHref(href)) reportPrksReachable(issuedAtGeneration);
                    if (retryEnabled && shouldRetryStatus(response.status) && attempt < PRKS_REQUEST_RETRY_MAX) {
                        counts.retries += 1;
                        attempt += 1;
                        const delay = jitteredDelay(PRKS_REQUEST_RETRY_DELAYS_MS[attempt - 1] || 750, random);
                        await sleep(delay, signal);
                        continue;
                    }
                    return response;
                } catch (err) {
                    if (prksIsAbortError(err) || signal.aborted) throw makeAbortError();
                    lastError = err;
                    // Offline, a caller with its own offline copy gets it now, not after the retries.
                    if (retryEnabled && isRetryableNetworkError(err) && attempt < PRKS_REQUEST_RETRY_MAX
                        && !(flight.offlineFallback && !online())) {
                        counts.retries += 1;
                        attempt += 1;
                        const delay = jitteredDelay(PRKS_REQUEST_RETRY_DELAYS_MS[attempt - 1] || 750, random);
                        await sleep(delay, signal);
                        continue;
                    }
                    if (reportReachability && !isManagedPdfHref(href)) reportPrksUnreachable(err);
                    throw err;
                }
            }
            if (lastError) {
                if (reportReachability && !isManagedPdfHref(href)) reportPrksUnreachable(lastError);
                throw lastError;
            }
            throw new Error('prksRequest retry exhausted.');
        }

        function maybeCacheResponse(key, response, freshForMs, nowMs, startEvidence) {
            if (!(freshForMs > 0) || !response || !response.ok) return;
            if (!isJsonContentType(response.headers)) return;
            const size = contentLengthBytes(response.headers);
            if (size == null || size < 0 || size > PRKS_REQUEST_CACHE_MAX_BYTES) return;
            cacheSet(key, response, freshForMs, nowMs, startEvidence);
        }

        function pumpReads() {
            while (activeFgReads + activeBgReads < PRKS_REQUEST_MAX_READS && fgQueue.length) {
                const job = fgQueue.shift();
                runReadJob(job, false);
            }
            while (
                bgQueue.length &&
                activeBgReads < PRKS_REQUEST_MAX_BACKGROUND_READS &&
                activeFgReads + activeBgReads < PRKS_REQUEST_MAX_READS &&
                fgQueue.length === 0
            ) {
                const job = bgQueue.shift();
                runReadJob(job, true);
            }
            touchPeaks();
        }

        function pumpMutations() {
            if (activeMutation !== 0) return;
            if (!mutationQueue.length) return;
            const job = mutationQueue.shift();
            runMutationJob(job);
            touchPeaks();
        }

        function pump() {
            pumpMutations();
            pumpReads();
        }

        async function runReadJob(job, isBackground) {
            if (isBackground) activeBgReads += 1;
            else activeFgReads += 1;
            touchPeaks();
            recordReadWait(now() - job.enqueuedAt);
            const flight = job.flight;
            let headerTimer = null;
            try {
                if (flight.cancelled || flight.controller.signal.aborted || flight.subscribers.length === 0) {
                    settleFlightError(flight, makeAbortError());
                    return;
                }
                const network = performReadNetwork(
                    job.href,
                    job.fetchOptions,
                    job.retryEnabled,
                    flight.controller,
                    job.reportReachability,
                    flight
                );
                // One bounded lifecycle per active *read flight*. A stalled
                // stalled transports or retry sleeps may ignore AbortSignal, so cancelling
                // its transport alone would not release the queue slot.
                // Promise.race ensures the slot is released in finally, and
                // continues observing late rejections without a stray rejection.
                // PDF byte transports retain their existing long-running path.
                let pending = network;
                if (setTimer && !isManagedPdfHref(job.href)) {
                    const deadline = new Promise(function (_resolve, reject) {
                        headerTimer = setTimer(function () {
                            const err = new Error('PRKS request timed out before response headers.');
                            err.name = 'TimeoutError';
                            // Settle the deadline before aborting the fetch:
                            // an abort-aware transport can reject synchronously
                            // on abort, but callers should receive TimeoutError
                            // when the deadline (not their signal) fired.
                            reject(err);
                            flight.controller.abort();
                        }, readHeaderTimeoutMs);
                    });
                    pending = Promise.race([network, deadline]);
                }
                const response = await pending;
                if (flight.controller.signal.aborted) throw makeAbortError();
                maybeCacheResponse(job.cacheKey, response, job.freshForMs, now(), flight.startEvidence);
                settleFlightSuccess(flight, response);
            } catch (err) {
                settleFlightError(flight, prksIsAbortError(err) ? makeAbortError() : err);
            } finally {
                if (headerTimer !== null && clearTimer) clearTimer(headerTimer);
                if (job.dedupeKey && inFlightReads[job.dedupeKey] === flight) {
                    delete inFlightReads[job.dedupeKey];
                }
                if (isBackground) activeBgReads -= 1;
                else activeFgReads -= 1;
                pump();
            }
        }

        function enqueueRead(job, isBackground) {
            job.enqueuedAt = now();
            if (isBackground) bgQueue.push(job);
            else fgQueue.push(job);
            touchPeaks();
            pump();
        }

        async function runMutationJob(job) {
            activeMutation = 1;
            touchPeaks();
            recordMutationWait(now() - job.enqueuedAt);
            bumpEpochAndClearCache();
            let response = null;
            let error = null;
            let networkFailed = false;
            try {
                // Only explicitly cancellable, non-durable background writes
                // honor a caller's signal. Durable sync operations retain their
                // existing cannot-cancel-on-navigation semantics.
                let signal = job.cancellable ? job.fetchOptions.signal : undefined;
                const body = !signal && job.bodySignal ? new AbortController() : null;
                if (body) signal = body.signal;
                if (signal && signal.aborted) throw makeAbortError();
                let issuedAtGeneration = reachabilityGeneration();
                response = await fetchImpl(job.href, networkInit(job.fetchOptions, signal),
                    () => { issuedAtGeneration = reachabilityGeneration(); });
                if (signal && signal.aborted) throw makeAbortError();
                if (body) job.bodySignal.addEventListener('abort', () => body.abort(), { once: true });
                if (!isManagedPdfHref(job.href)) reportPrksReachable(issuedAtGeneration);
            } catch (err) {
                error = err;
                networkFailed = !prksIsAbortError(err);
                if (networkFailed && !isManagedPdfHref(job.href)) reportPrksUnreachable(err);
            }
            if (response && response.ok) {
                bumpEpochAndClearCache();
            } else if (networkFailed) {
                bumpEpochAndClearCache();
            }
            const waiters = job.waiters.splice(0, job.waiters.length);
            waiters.forEach(function (waiter) {
                if (error) {
                    if (prksIsAbortError(error)) counts.aborted += 1;
                    else counts.failed += 1;
                    waiter.reject(error);
                } else {
                    try {
                        waiter.resolve(response.clone());
                        counts.completed += 1;
                    } catch (cloneErr) {
                        counts.failed += 1;
                        waiter.reject(cloneErr);
                    }
                }
            });
            activeMutation = 0;
            pump();
        }

        function enqueueMutation(job) {
            job.enqueuedAt = now();
            mutationQueue.push(job);
            touchPeaks();
            pump();
        }

        function prksRequest(url, fetchOptions, policy) {
            const opts = fetchOptions && typeof fetchOptions === 'object' ? fetchOptions : {};
            const pol = policy && typeof policy === 'object' ? policy : {};
            const parsed = resolveApiUrl(url, origin);
            const method = methodOf(opts);
            const mode = classifyRequest(method, parsed);
            const href = parsed.pathname + parsed.search + parsed.hash;
            const callerSignal = opts.signal || null;
            const priority = pol.priority === 'background' ? 'background' : 'foreground';
            const freshForMs = Number(pol.freshForMs);
            const ttl = Number.isFinite(freshForMs) && freshForMs > 0 ? freshForMs : 0;

            counts.started += 1;

            if (callerSignal && callerSignal.aborted) {
                counts.aborted += 1;
                return Promise.reject(makeAbortError());
            }

            if (mode === 'mutation') {
                let refusal = null;
                try {
                    if (queueOwnedWrite(method, parsed.pathname)) refusal = queueOwnedWriteError();
                } catch (err) {
                    refusal = err;
                }
                if (refusal) {
                    counts.failed += 1;
                    return Promise.reject(refusal);
                }
                return new Promise(function (resolve, reject) {
                    enqueueMutation({
                        href: href,
                        fetchOptions: opts,
                        // Opt in only for best-effort writes such as PDF-byte
                        // adoption. Never abort durable queue submissions.
                        cancellable: pol.cancellableMutation === true,
                        // Ends the answer's download, never the wait for it.
                        bodySignal: pol.bodySignal || null,
                        waiters: [{ resolve: resolve, reject: reject }],
                    });
                });
            }

            const dedupeEnabled = canDedupe(method, opts, pol, mode);
            const retryEnabled = canRetry(method, pol, mode);
            // Offline-runtime owns the result of its dedicated background
            // reachability probe. Disable coordinator health callbacks for
            // that isolated request, never for ordinary foreground traffic.
            const reportReachability = pol.reportReachability !== false;
            const offlineFallback = pol.offlineFallback === true;
            const cacheKey = readDedupeKey(method, parsed, opts);

            /* A caller that caches the answer needs the start of the request
             * it reads. It never shares one whose starter gave none. */
            const startEvidence = pol.startEvidence === undefined ? null : pol.startEvidence;
            const shares = function (entry) {
                return startEvidence === null || entry.startEvidence !== null;
            };

            if (ttl > 0 && dedupeEnabled) {
                const cached = cacheGet(cacheKey, now());
                if (cached && shares(cached)) {
                    counts.burstCacheHits += 1;
                    counts.completed += 1;
                    try {
                        return Promise.resolve(markShared(cached.response.clone(), cached.startEvidence));
                    } catch (err) {
                        counts.failed += 1;
                        return Promise.reject(err);
                    }
                }
            }

            if (dedupeEnabled && inFlightReads[cacheKey] && shares(inFlightReads[cacheKey])) {
                counts.dedupeJoins += 1;
                // A caller without an offline copy keeps the flight's retries.
                if (!offlineFallback) inFlightReads[cacheKey].offlineFallback = false;
                return addReadSubscriber(inFlightReads[cacheKey], callerSignal, true);
            }

            const flight = {
                controller: new AbortController(),
                subscribers: [],
                settled: false,
                response: null,
                error: null,
                cancelled: false,
                dedupeKey: dedupeEnabled ? cacheKey : '',
                startEvidence: startEvidence,
                offlineFallback: offlineFallback,
            };
            if (dedupeEnabled) inFlightReads[cacheKey] = flight;
            const consumer = addReadSubscriber(flight, callerSignal);
            enqueueRead(
                {
                    href: href,
                    fetchOptions: opts,
                    retryEnabled: retryEnabled,
                    reportReachability: reportReachability,
                    freshForMs: ttl,
                    cacheKey: cacheKey,
                    dedupeKey: dedupeEnabled ? cacheKey : '',
                    flight: flight,
                },
                priority === 'background'
            );
            return consumer;
        }

        function snapshot() {
            const t = now();
            return {
                measuredForMs: Math.max(0, t - measuredFrom),
                counts: {
                    started: counts.started,
                    completed: counts.completed,
                    failed: counts.failed,
                    aborted: counts.aborted,
                    retries: counts.retries,
                    dedupeJoins: counts.dedupeJoins,
                    burstCacheHits: counts.burstCacheHits,
                },
                current: {
                    activeReads: activeFgReads + activeBgReads,
                    activeBackgroundReads: activeBgReads,
                    activeMutation: activeMutation ? 1 : 0,
                    queuedForegroundReads: fgQueue.length,
                    queuedBackgroundReads: bgQueue.length,
                    queuedMutations: mutationQueue.length,
                },
                peaks: {
                    activeReads: peaks.activeReads,
                    queuedReads: peaks.queuedReads,
                    queuedMutations: peaks.queuedMutations,
                },
                waits: {
                    readAverageMs: waitSums.readN ? waitSums.readMs / waitSums.readN : 0,
                    readMaxMs: waitSums.readMaxMs,
                    mutationAverageMs: waitSums.mutationN ? waitSums.mutationMs / waitSums.mutationN : 0,
                    mutationMaxMs: waitSums.mutationMaxMs,
                },
            };
        }

        function resetDiagnostics() {
            measuredFrom = now();
            counts = emptyCounts();
            peaks.activeReads = activeFgReads + activeBgReads;
            peaks.queuedReads = queuedReads();
            peaks.queuedMutations = mutationQueue.length;
            waitSums.readMs = 0;
            waitSums.readN = 0;
            waitSums.readMaxMs = 0;
            waitSums.mutationMs = 0;
            waitSums.mutationN = 0;
            waitSums.mutationMaxMs = 0;
        }

        return {
            prksRequest: prksRequest,
            snapshot: snapshot,
            resetDiagnostics: resetDiagnostics,
        };
    }

    const libraryEpoch = createPrksLibraryEpoch({
        fetchImpl: defaultFetch,
        scope: function () { return root.prksBrowserScope || null; },
    });

    const production = createPrksRequestCoordinator({
        fetchImpl: libraryEpoch.fetch,
        now: defaultNow,
        sleep: defaultSleep,
        random: defaultRandom,
        origin: defaultOrigin(),
    });

    function prksRequest(url, fetchOptions, policy) {
        return production.prksRequest(url, fetchOptions, policy);
    }

    function prksRequestCoordinatorSnapshot() {
        return production.snapshot();
    }

    function prksResetRequestCoordinatorDiagnostics() {
        production.resetDiagnostics();
    }

    const api = {
        prksRequest: prksRequest,
        prksRequestCoordinatorSnapshot: prksRequestCoordinatorSnapshot,
        prksResetRequestCoordinatorDiagnostics: prksResetRequestCoordinatorDiagnostics,
        prksIsAbortError: prksIsAbortError,
        prksResponseIsShared: prksResponseIsShared,
        prksSharedResponseStart: prksSharedResponseStart,
        prksLibraryEpochHeaders: libraryEpoch.headers,
        prksNoteLibraryEpoch: libraryEpoch.note,
        createPrksRequestCoordinator: createPrksRequestCoordinator,
        createPrksLibraryEpoch: createPrksLibraryEpoch,
        PRKS_LIBRARY_EPOCH_HEADER: PRKS_LIBRARY_EPOCH_HEADER,
        PRKS_REQUEST_MAX_READS: PRKS_REQUEST_MAX_READS,
        PRKS_REQUEST_BURST_FRESH_MS: PRKS_REQUEST_BURST_FRESH_MS,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
