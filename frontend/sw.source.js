/**
 * PRKS app-shell / PDF service worker.
 *
 * Scope (see AGENTS.md "Offline / PWA" invariants):
 *   - App-shell + static-resource availability, plus focused managed-PDF and
 *     saved note-figure (/api/remote-images?...&figure=1, #1351) response
 *     caches in the page's scoped cache. Nothing else; Work thumbnails are
 *     never cached.
 *   - Never queues API mutations. Never generically caches /api/... JSON --
 *     app code/IndexedDB own structured offline records (offline-store.js /
 *     offline-runtime.js).
 *   - Eligibility is deliberately narrow and lives in small pure functions
 *     so it can be exercised without a real ServiceWorkerGlobalScope
 *     (tests/browser/run_sw_selftest.js).
 */
(function (root) {
    'use strict';

    // The build (scripts/build_frontend.py) writes frontend/sw.js with the
    // revision of the built DEPENDENCY-MANIFEST.json: changed assets give a
    // new worker, which retires the old shell/static caches.
    const DEPENDENCY_REVISION = '__PRKS_DEPENDENCY_REVISION__';
    const SHELL_CACHE = 'prks-shell-' + DEPENDENCY_REVISION;
    const STATIC_CACHE = 'prks-static-' + DEPENDENCY_REVISION;
    // Managed PDFs are cached per signed-in scope and Library epoch,
    // `prks-pdf-v3:<scope key>:<epoch>` (frontend/js/browser-scope.js). Each
    // page tells the worker which scope and epoch it is bound to
    // (PRKS_SCOPE_BIND_MESSAGE); the worker keeps that per client in the
    // scope database, so a page is only ever served its own scope's cache of
    // its own Library, and a retired page none. A request from a client that
    // never bound (a dedicated worker, a page still loading) gets the last
    // confirmed scope and epoch only when every live page bound to a scope
    // agrees with both; otherwise, and with no record at all, the worker
    // neither reads nor writes any PDF cache. A page bound to a newer epoch
    // drops its scope's caches of earlier epochs: they hold the files of the
    // Library a restore replaced (docs/postgresql-architecture.md §10.4).
    // The caches of earlier builds (unscoped v1, per-scope v2 without an
    // epoch) are retired, never read.
    const PDF_CACHE_BASE = 'prks-pdf-v3';
    const RETIRED_PDF_CACHE = 'prks-pdf-v1';
    const RETIRED_PDF_CACHE_PREFIX = 'prks-pdf-v2';
    const SCOPE_POINTER_DB = 'prks-browser-scope-v1';
    const SCOPE_POINTER_DB_VERSION = 2;
    const SCOPE_POINTER_STORE = 'pointer';
    const SCOPE_CLIENTS_STORE = 'clients';
    const SCOPE_POINTER_KEY = 'current';
    const SCOPE_BIND_MESSAGE = 'prks-scope-bind';
    // Sent by app.js while an updated worker stays waiting.
    const SKIP_WAITING_MESSAGE = 'prks-skip-waiting';
    const SESSION_PATH = '/api/session';
    // How long a page's PDF request waits for that page's own binding.
    const BIND_WAIT_MS = 3000;
    const SCOPE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
    // The server's grammar for a Library epoch: 1 to the largest bigint.
    const EPOCH_PATTERN = /^[1-9][0-9]{0,18}$/;
    // Install-time-only staging buckets (AGENTS.md "Make failed SW installs
    // unable to poison the active shell cache"): a currently-active worker
    // may still be serving fetches out of SHELL_CACHE/STATIC_CACHE while a
    // new worker's install runs. performInstall() writes exclusively into
    // these distinct staging names -- never the live ones -- so a failed
    // install (even one that already wrote some, but not all, required
    // paths) can never leave the live shell/static cache the old worker is
    // reading from in a partially-overwritten state. Only a *successful*
    // install reaches activate, where performActivate() promotes staging
    // into the live cache names and deletes the staging buckets.
    const SHELL_STAGING_CACHE = SHELL_CACHE + '-staging';
    const STATIC_STAGING_CACHE = STATIC_CACHE + '-staging';
    const CURRENT_CACHES = [SHELL_CACHE, STATIC_CACHE];
    const RETIRE_PREFIXES = ['prks-shell-', 'prks-static-'];

    // Navigation-fallback entry points only. handleNavigation() falls back to
    // these from SHELL_CACHE; everything else the shell needs (CSS/JS/font)
    // is precached into STATIC_CACHE below so handleStatic()'s own
    // STATIC_CACHE fallback actually finds it -- precaching into the wrong
    // cache bucket would silently defeat offline launch.
    const SHELL_PRECACHE_PATHS = ['/', '/index.html'];

    // Explicit static-shell asset manifest: every same-origin CSS/JS/font file
    // the ordinary PRKS shell needs to boot and render the offline read cache
    // plus durable local-first UI, precached eagerly on install so the shell
    // launches offline without depending on a page having already loaded
    // once under an active, controlling service worker (see
    // tests/test_frontend_service_worker.py's ShellManifestMatchesIndexHtml
    // tests, which fail this file's own build if index.html gains a
    // <script src> / <link href> that is not listed here).
    //
    // Deliberately excluded: the PDF-viewer-specific bundle
    // (`/vendor/prks-pdf-viewer/*`, including the engine wasm and workers) is not needed to
    // launch the ordinary shell -- `pdf-viewer-runtime.js` only `import()`s it
    // lazily the first time a PDF viewer is actually created. The first fetch
    // of its entry caches the whole viewer build (handleStatic).
    // Decorative subset of STATIC_PRECACHE_PATHS (manifest/icons): the shell
    // boots and works fully offline without any of these, so they stay
    // best-effort during install and must never fail/block it. Every other
    // STATIC_PRECACHE_PATHS entry (below) is essential JS/CSS/font and is
    // treated as required -- see performInstall().
    const STATIC_PRECACHE_OPTIONAL_PATHS = [
        '/manifest.webmanifest',
        '/favicon.svg',
        '/logo.svg',
        '/icons/icon-192.png',
        '/icons/icon-512.png',
    ];

    const STATIC_PRECACHE_PATHS = [
        '/manifest.webmanifest',
        '/favicon.svg',
        '/logo.svg',
        '/icons/icon-192.png',
        '/icons/icon-512.png',
        // <link rel="stylesheet"> / font
        '/vendor/inter/inter.css',
        '/vendor/inter/InterVariable.woff2',
        '/css/style.css',
        '/vendor/easymde/easymde.min.css',
        '/vendor/codemirror/show-hint.css',
        // <script src> in index.html, in source order
        '/js/i18n.js',
        '/vendor/codemirror/codemirror.js',
        '/vendor/codemirror/show-hint.js',
        '/vendor/easymde/easymde.min.js',
        '/vendor/dompurify/purify.min.js',
        '/js/markdown-sanitize.js',
        '/js/i18n-english.js',
        '/vendor/lucide/lucide.min.js',
        '/js/icons.js',
        '/js/date-format.js',
        '/js/route-model.js',
        '/js/navigation.js',
        '/js/workspace-hosts.js',
        '/js/workspace-model.js',
        '/js/workspace-tree.js',
        '/js/name-order.js',
        '/js/workspace-persistence.js',
        '/js/workspace-tabs.js',
        '/js/owner-resource.js',
        '/js/tab-context.js',
        '/js/workspace-tiling.js',
        '/js/workspace-split.js',
        '/js/workspace-tab-menu.js',
        '/js/workspace-drag.js',
        '/js/workspace-overview.js',
        '/js/tab-leave.js',
        '/js/pdf-work-runtime.js',
        '/js/request-coordinator.js',
        '/js/browser-scope.js',
        '/js/sign-in.js',
        '/vendor/idb/idb.min.js',
        '/js/sync-reconcile.js',
        '/js/offline-store.js',
        '/js/offline-runtime.js',
        '/js/local-store.js',
        '/js/editor-recovery.js',
        '/js/note-save.js',
        '/js/work-tag-state.js',
        '/js/folder-tag-state.js',
        '/js/work-lifecycle-state.js',
        '/js/tag-vocabulary-state.js',
        '/js/python-text.js',
        '/js/folder-state.js',
        '/js/playlist-state.js',
        '/js/concept-state.js',
        '/js/position-state.js',
        '/js/note-state.js',
        '/js/passage-state.js',
        '/js/project-state.js',
        '/js/argument-state.js',
        '/js/work-open-state.js',
        '/js/work-metadata-state.js',
        '/js/video-sites.js',
        '/js/work-source-state.js',
        '/js/work-notes-state.js',
        '/js/work-note-recovery.js',
        '/js/work-role-state.js',
    '/js/work-role-editor.js',
    '/js/person-state.js',
    '/js/person-metadata-state.js',
    '/js/person-group-state.js',
        '/js/work-metadata-editor.js',
    '/js/work-source-editor.js',
        '/js/pdf-annotation-state.js',
        '/js/pdf-annotation-reconcile.js',
        '/js/sync-diagnostics.js',
        '/js/sync-runtime.js',
        '/js/editor-base.js',
        '/js/work-tag-editor.js',
        '/js/folder-tag-editor.js',
        '/js/api.js',
        '/js/doc-types.js',
        '/js/overview-primitives.js',
        '/js/combobox-keys.js',
        '/js/shortcut-letter.js',
        '/js/ui.js',
        '/js/components/work-cards.js',
        '/js/folder-hierarchy-nav.js',
        '/js/components/folders.js',
        '/js/research-links.js',
        '/js/components/works.js',
        '/js/components/concepts.js',
        '/js/components/positions.js',
        '/js/components/arguments.js',
        '/vendor/cytoscape/cytoscape.min.js',
        '/js/research-graph-layout.js',
        '/js/components/research-graph.js',
        '/js/components/works-pdf.js',
        // Statically import()ed by works-pdf.js -- needed to boot that module,
        // not the lazy heavy PDF-viewer bundle it in turn loads on demand.
        '/js/pdf-viewer-runtime.js',
        '/js/pdf-cache-install.js',
        '/js/pdf-managed-write.js',
        '/js/pdf-annotation-edits.js',
        '/js/pdf-annotation-catch-up.js',
        '/js/pdf-viewer-replacement.js',
        '/js/components/playlists.js',
        '/js/components/people.js',
        '/js/components/people-groups.js',
        '/js/components/tags.js',
        '/js/components/types.js',
        '/js/work-selection.js',
        '/js/search-query-codec.js',
        '/js/command-palette.js',
        '/js/work-route-projection.js',
        '/js/app.js',
        // Vue bootstrap module from the committed Vite build. Required because
        // index.html loads it; not a legacy route module.
        '/vue/prks-vue.js',
    ];

    const STATIC_PATH_PREFIXES = ['/js/', '/vendor/', '/css/', '/icons/', '/vue/'];
    const PDF_VIEWER_ENTRY = '/vendor/prks-pdf-viewer/prks-pdf-viewer.js';
    const STATIC_EXTRA_PATHS = ['/manifest.webmanifest', '/favicon.svg', '/logo.svg'];

    function isGetRequest(request) {
        return !!(request && String(request.method || 'GET').toUpperCase() === 'GET');
    }

    function isSameOriginUrl(rawUrl, origin) {
        try {
            const u = new URL(rawUrl, origin);
            return u.origin === origin;
        } catch (_e) {
            return false;
        }
    }

    function pathnameOf(rawUrl, origin) {
        try {
            return new URL(rawUrl, origin).pathname;
        } catch (_e) {
            return '';
        }
    }

    function searchOf(rawUrl, origin) {
        try {
            return new URL(rawUrl, origin).search;
        } catch (_e) {
            return '';
        }
    }

    function isNavigationRequest(request) {
        return !!(request && request.mode === 'navigate');
    }

    function isStaticEligiblePath(pathname) {
        if (STATIC_EXTRA_PATHS.indexOf(pathname) !== -1) return true;
        return STATIC_PATH_PREFIXES.some(function (prefix) {
            return pathname.indexOf(prefix) === 0;
        });
    }

    /**
     * A managed PDF's cache key: its Asset content route with the content
     * version the server named, /api/assets/<asset id>/content?v=<hex> (#1427).
     * The version is part of the key, so replaced bytes are a new entry.
     */
    function isManagedPdfPath(key) {
        return /^\/api\/assets\/AS-[0-9A-Za-z-]+\/content(?:\?v=[0-9a-f]{1,64})?$/.test(key);
    }

    /**
     * The cache key of a managed-PDF request: its path and its `v` parameter
     * only. Other parameters (the viewer's per-load `prksv`) never split the
     * cache. '' when the request is no managed PDF.
     */
    function managedPdfKey(pathname, search) {
        let version = null;
        try {
            version = new URLSearchParams(search || '').get('v');
        } catch (_e) {
            return '';
        }
        const key = version === null ? pathname : pathname + '?v=' + version;
        return isManagedPdfPath(key) ? key : '';
    }

    /**
     * A note figure's saved copy: /api/remote-images with one `url` and
     * `figure=1` (markdown-sanitize.js). A Work thumbnail uses the same route
     * without `figure`, and is never cached (offline media policy).
     */
    function isRemoteFigureRequest(pathname, search) {
        if (pathname !== '/api/remote-images') return false;
        let params;
        try {
            params = new URLSearchParams(search || '');
        } catch (_e) {
            return false;
        }
        return params.getAll('url').length === 1 && params.getAll('figure').length === 1 &&
            params.get('figure') === '1';
    }

    function hasRangeHeader(request) {
        return !!(
            request &&
            request.headers &&
            typeof request.headers.get === 'function' &&
            request.headers.get('range')
        );
    }

    // The answer to a Range header for `size` bytes, as the server's
    // parse_byte_range (backend/web/byte_range.py) gives it: keep them equal.
    // A malformed, multi-range or other-unit header is ignored (200 whole).
    function byteRangeAnswer(value, size) {
        const whole = { status: 200, start: 0, end: size - 1 };
        if (!value) return whole;
        const header = String(value).replace(/^[ \t]+|[ \t]+$/g, '');
        const eq = header.indexOf('=');
        if (eq < 0 || header.slice(0, eq).toLowerCase() !== 'bytes') return whole;
        const specs = header.slice(eq + 1).split(',')
            .map(function (spec) { return spec.replace(/^[ \t]+|[ \t]+$/g, ''); })
            .filter(Boolean);
        if (specs.length !== 1) return whole;
        const dash = specs[0].indexOf('-');
        if (dash < 0) return whole;
        const first = specs[0].slice(0, dash);
        const last = specs[0].slice(dash + 1);
        if (!first && !last) return whole;
        if ((first && !/^[0-9]+$/.test(first)) || (last && !/^[0-9]+$/.test(last))) return whole;
        if (first && last && comparePositions(last, first) < 0) return whole;
        let start;
        let end;
        if (!first) {
            const suffix = bytePosition(last);
            if (suffix === 0 || size === 0) return { status: 416 };
            start = Math.max(0, size - suffix);
            end = size - 1;
        } else {
            start = bytePosition(first);
            if (start >= size) return { status: 416 };
            end = last ? Math.min(bytePosition(last), size - 1) : size - 1;
        }
        return { status: 206, start: start, end: end };
    }

    function significantDigits(digits) {
        return digits.replace(/^0+/, '') || '0';
    }

    function comparePositions(a, b) {
        const x = significantDigits(a);
        const y = significantDigits(b);
        if (x.length !== y.length) return x.length < y.length ? -1 : 1;
        return x < y ? -1 : x > y ? 1 : 0;
    }

    // Past 15 digits a position is beyond any file and beyond exact doubles.
    function bytePosition(digits) {
        const significant = significantDigits(digits);
        return significant.length > 15 ? Number.MAX_SAFE_INTEGER : parseInt(significant, 10);
    }

    /** Never cache non-GET, opaque/cross-origin, redirected, or error/4xx/5xx responses. */
    function isCacheableStaticResponse(response) {
        if (!response) return false;
        if (response.status !== 200) return false;
        if (response.type === 'opaque' || response.type === 'error') return false;
        if (response.redirected) return false;
        return true;
    }

    function mediaTypeOf(response) {
        const type = response && response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('Content-Type') : '';
        return String(type || '').split(';')[0].trim().toLowerCase();
    }

    /**
     * Whether `response` can be the file at `pathname`. A proxy or a server
     * may answer any path with 200 and an HTML page; cached as a script or a
     * style sheet, that page would break the app offline.
     */
    function isExpectedStaticFile(pathname, response) {
        if (!isCacheableStaticResponse(response)) return false;
        const type = mediaTypeOf(response);
        if (/\/$|\.html$/.test(pathname)) return type === 'text/html';
        if (/\.m?js$/.test(pathname)) return /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(type);
        if (/\.css$/.test(pathname)) return type === 'text/css';
        return type !== 'text/html';
    }

    // Per-cache, per-path generation for whole-file writes into a scoped PDF
    // cache. The page and the network GET do not share a heap, so every
    // whole-file put goes through this worker: a post-save install advances
    // the generation before its put, and a network GET that snapshotted an
    // older generation skips its put. A chain per cache and path keeps those
    // puts from interleaving. Each account has its own cache, so one
    // account's install never cancels another account's write at the same
    // path.
    const PDF_CACHE_INSTALL_MESSAGE = 'prks-pdf-cache-install';
    const VIEWER_BUILD_MESSAGE = 'prks-pdf-viewer-build';
    const pdfWholeFileGeneration = Object.create(null);
    const pdfWholeFileWriteChain = Object.create(null);

    function wholeFilePdfKey(cacheName, pathname) {
        return String(cacheName || '') + '\n' + String(pathname || '');
    }

    function wholeFilePdfGeneration(pathname, cacheName) {
        const n = pdfWholeFileGeneration[wholeFilePdfKey(cacheName, pathname)];
        return Number.isSafeInteger(n) && n >= 0 ? n : 0;
    }

    function advanceWholeFilePdfGeneration(pathname, cacheName) {
        const next = wholeFilePdfGeneration(pathname, cacheName) + 1;
        pdfWholeFileGeneration[wholeFilePdfKey(cacheName, pathname)] = next;
        return next;
    }

    function enqueueWholeFilePdfWrite(pathname, cacheName, task) {
        const key = wholeFilePdfKey(cacheName, pathname);
        const prev = pdfWholeFileWriteChain[key] || Promise.resolve();
        const run = prev.then(task, task);
        pdfWholeFileWriteChain[key] = run.then(function () {
            return undefined;
        }, function () {
            return undefined;
        });
        return run;
    }

    function settleWholeFilePdfWrites(pathname, cacheName) {
        return pdfWholeFileWriteChain[wholeFilePdfKey(cacheName, pathname)] || Promise.resolve();
    }

    function copyPdfBytes(buffer) {
        if (!buffer || typeof buffer.byteLength !== 'number' || buffer.byteLength < 1) {
            return null;
        }
        if (typeof ArrayBuffer !== 'undefined' && buffer instanceof ArrayBuffer) {
            return buffer.slice(0);
        }
        if (buffer.buffer && typeof buffer.byteOffset === 'number') {
            return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        }
        return null;
    }

    function wholeFilePdfResponse(bytes) {
        return new Response(bytes, {
            status: 200,
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Length': String(bytes.byteLength || 0),
            },
        });
    }

    /** Post-save bytes. Generation advances before the put, on the path's chain. */
    function installAuthoritativeWholeFilePdf(cache, pathname, bytes, cacheName) {
        const path = String(pathname || '');
        const body = copyPdfBytes(bytes);
        if (!cache || !isManagedPdfPath(path) || !body) return Promise.resolve(false);
        return enqueueWholeFilePdfWrite(path, cacheName, function () {
            advanceWholeFilePdfGeneration(path, cacheName);
            return cache.put(path, wholeFilePdfResponse(body)).then(function () {
                return true;
            });
        });
    }

    /**
     * Network whole-file GET. `generationAtStart` is the value observed before
     * the fetch. A newer post-save install skips this put.
     */
    function commitNetworkWholeFilePdf(cache, pathname, response, generationAtStart, cacheName) {
        const path = String(pathname || '');
        const snapshot = generationAtStart;
        return enqueueWholeFilePdfWrite(path, cacheName, function () {
            if (wholeFilePdfGeneration(path, cacheName) !== snapshot) return false;
            return cache.put(path, response).then(function () {
                return true;
            });
        });
    }

    /**
     * Page → worker install. Returns null for any other message so the
     * listener can ignore it. Resolves false when the bytes were not stored.
     *
     * The bytes come from a save the page made over the network, under
     * whichever session the browser holds now. They enter the sender's cache
     * only when `confirmScope` shows that session is still the cache's own
     * scope. Without that check (another account signed in, the session
     * expired, or the server cannot be reached) nothing is stored. A refused
     * install still advances the path's generation, so a network GET that
     * started before the save cannot put older bytes back afterwards.
     */
    function handlePdfCacheMessage(data, cachesApi, pdfCacheName, clientId, confirmScope) {
        if (!data || data.type !== PDF_CACHE_INSTALL_MESSAGE) return null;
        if (!cachesApi || typeof cachesApi.open !== 'function') return Promise.resolve(false);
        const pathname = typeof data.pathname === 'string' ? data.pathname : '';
        if (!isManagedPdfPath(pathname)) return Promise.resolve(false);
        const bytes = copyPdfBytes(data.buffer);
        if (!bytes) return Promise.resolve(false);
        const wanted = typeof data.cacheName === 'string' ? data.cacheName : '';
        return Promise.resolve(pdfCacheName ? pdfCacheName(clientId || '', true) : null).then(function (name) {
            // Only into the sending page's own scope cache, and only the one it named.
            if (!name || name !== wanted) return false;
            const confirm = typeof confirmScope === 'function'
                ? Promise.resolve(confirmScope(name)).catch(function () { return false; })
                : Promise.resolve(false);
            return confirm.then(function (confirmed) {
                if (confirmed !== true) {
                    return enqueueWholeFilePdfWrite(pathname, name, function () {
                        advanceWholeFilePdfGeneration(pathname, name);
                        return false;
                    });
                }
                return cachesApi.open(name).then(function (cache) {
                    return installAuthoritativeWholeFilePdf(cache, pathname, bytes, name);
                });
            });
        }).then(function (ok) {
            return !!ok;
        }, function () {
            return false;
        });
    }

    /** The files that a device keeps whole for work without a connection. */
    const KEPT_FILE_TYPES = ['application/pdf', 'application/epub+zip', 'text/markdown', 'text/plain'];

    /** Only a complete (non-Range) 200 answer with a PDF, an e-book or a text may enter the whole-file cache. */
    function isWholeFilePdfResponse(request, response) {
        if (!isCacheableStaticResponse(response) || KEPT_FILE_TYPES.indexOf(mediaTypeOf(response)) === -1) return false;
        if (hasRangeHeader(request)) return false;
        if (response.headers && typeof response.headers.get === 'function' && response.headers.get('content-range')) {
            return false;
        }
        return true;
    }

    function shouldRetireCache(name) {
        if (name === RETIRED_PDF_CACHE) return true;
        if (name === RETIRED_PDF_CACHE_PREFIX || name.indexOf(RETIRED_PDF_CACHE_PREFIX + ':') === 0) return true;
        if (CURRENT_CACHES.indexOf(name) !== -1) return false;
        return RETIRE_PREFIXES.some(function (prefix) {
            return name.indexOf(prefix) === 0;
        });
    }

    function validScopeKey(key) {
        if (typeof key !== 'string') return false;
        const ids = key.split('.');
        return ids.length === 3 && ids.every(function (id) { return SCOPE_ID_PATTERN.test(id); });
    }

    function epochOf(value) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) value = String(value);
        return typeof value === 'string' && EPOCH_PATTERN.test(value) ? value : null;
    }

    /** Orders two canonical epochs (they may exceed a double's integers). */
    function compareEpochs(a, b) {
        if (a.length !== b.length) return a.length < b.length ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    }

    /** `prks-pdf-v3:<scope key>:<epoch>`, or null unless both are valid. */
    function pdfCacheNameOf(key, epoch) {
        return validScopeKey(key) && epochOf(epoch) ? PDF_CACHE_BASE + ':' + key + ':' + epoch : null;
    }

    /** The PDF caches of `key` under an epoch older than `epoch`, among `names`. */
    function olderEpochPdfCaches(names, key, epoch) {
        const current = epochOf(epoch);
        if (!validScopeKey(key) || !current) return [];
        const prefix = PDF_CACHE_BASE + ':' + key + ':';
        return (names || []).filter(function (name) {
            if (typeof name !== 'string' || name.indexOf(prefix) !== 0) return false;
            const other = epochOf(name.slice(prefix.length));
            return !!other && compareEpochs(other, current) < 0;
        });
    }

    /** Opens the scope database (the page's version), or resolves null. */
    function openScopeDb(idbFactory) {
        return new Promise(function (resolve) {
            if (!idbFactory || typeof idbFactory.open !== 'function') {
                resolve(null);
                return;
            }
            let req;
            try {
                req = idbFactory.open(SCOPE_POINTER_DB, SCOPE_POINTER_DB_VERSION);
            } catch (_e) {
                resolve(null);
                return;
            }
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(SCOPE_POINTER_STORE)) {
                    db.createObjectStore(SCOPE_POINTER_STORE, { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains(SCOPE_CLIENTS_STORE)) {
                    db.createObjectStore(SCOPE_CLIENTS_STORE, { keyPath: 'clientId' });
                }
            };
            req.onerror = req.onblocked = function () { resolve(null); };
            req.onsuccess = function () { resolve(req.result); };
        });
    }

    /**
     * The last confirmed scope and epoch, and every client binding:
     * { pointerKey, pointerEpoch, bindings: Map<clientId, { key, epoch, retired }> }.
     * Resolves, never rejects: any failure reads as nothing recorded.
     */
    function readScopeState(idbFactory) {
        const empty = { pointerKey: null, pointerEpoch: null, bindings: new Map() };
        return openScopeDb(idbFactory).then(function (db) {
            if (!db) return empty;
            return new Promise(function (resolve) {
                let tx;
                try {
                    tx = db.transaction([SCOPE_POINTER_STORE, SCOPE_CLIENTS_STORE], 'readonly');
                } catch (_e) {
                    db.close();
                    resolve(empty);
                    return;
                }
                const state = { pointerKey: null, pointerEpoch: null, bindings: new Map() };
                const get = tx.objectStore(SCOPE_POINTER_STORE).get(SCOPE_POINTER_KEY);
                get.onsuccess = function () {
                    const scope = get.result && get.result.scope;
                    const key = scope ? [scope.instanceId, scope.libraryId, scope.userId].join('.') : null;
                    state.pointerKey = validScopeKey(key) ? key : null;
                    state.pointerEpoch = get.result ? epochOf(get.result.epoch) : null;
                };
                const all = tx.objectStore(SCOPE_CLIENTS_STORE).getAll();
                all.onsuccess = function () {
                    (all.result || []).forEach(function (row) {
                        if (!row || typeof row.clientId !== 'string') return;
                        state.bindings.set(row.clientId, {
                            key: validScopeKey(row.key) ? row.key : null,
                            epoch: epochOf(row.epoch),
                            retired: row.retired === true,
                        });
                    });
                };
                tx.oncomplete = function () { db.close(); resolve(state); };
                tx.onabort = tx.onerror = function () { db.close(); resolve(empty); };
            });
        });
    }

    /**
     * Records which scope and epoch `clientId` is bound to (null key: none)
     * and drops the bindings of clients that are gone. Resolves true when
     * written.
     */
    function writeClientBinding(idbFactory, clientId, key, epoch, retired, liveClientIds) {
        if (typeof clientId !== 'string' || !clientId) return Promise.resolve(false);
        return openScopeDb(idbFactory).then(function (db) {
            if (!db) return false;
            return new Promise(function (resolve) {
                let tx;
                try {
                    tx = db.transaction(SCOPE_CLIENTS_STORE, 'readwrite');
                } catch (_e) {
                    db.close();
                    resolve(false);
                    return;
                }
                const store = tx.objectStore(SCOPE_CLIENTS_STORE);
                const bound = validScopeKey(key) && !retired;
                store.put({
                    clientId: clientId,
                    key: bound ? key : null,
                    epoch: bound ? epochOf(epoch) : null,
                    retired: retired === true,
                });
                if (liveClientIds) {
                    const rows = store.getAll();
                    rows.onsuccess = function () {
                        (rows.result || []).forEach(function (row) {
                            const id = row && row.clientId;
                            if (typeof id === 'string' && id !== clientId && !liveClientIds.has(id)) store.delete(id);
                        });
                    };
                }
                tx.oncomplete = function () { db.close(); resolve(true); };
                tx.onabort = tx.onerror = function () { db.close(); resolve(false); };
            });
        });
    }

    /**
     * The PDF cache a request from `clientId` may use, or null.
     * - A bound client: its own scope's cache of its own epoch; a retired,
     *   unscoped or epoch-less one none.
     * - `strict` (installs): only a bound client's own cache.
     * - Any other client: the last confirmed scope and epoch, only when every
     *   live page that has bound agrees with both (none retired, none on
     *   another scope or epoch).
     */
    function selectPdfCacheName(state, clientId, liveWindowIds, strict) {
        const own = clientId ? state.bindings.get(clientId) : null;
        if (own) return own.key && !own.retired ? pdfCacheNameOf(own.key, own.epoch) : null;
        const confirmed = pdfCacheNameOf(state.pointerKey, state.pointerEpoch);
        if (strict || !confirmed || !clientId) return null;
        const live = liveWindowIds || new Set();
        // An unbound page has no identity of its own: never another one's cache.
        if (live.has(clientId)) return null;
        // Any other client (a dedicated worker) borrows the last confirmed
        // scope only when every live page is bound to it.
        let agreed = live.size > 0;
        live.forEach(function (id) {
            const binding = state.bindings.get(id);
            if (!binding || binding.retired || pdfCacheNameOf(binding.key, binding.epoch) !== confirmed) agreed = false;
        });
        return agreed ? confirmed : null;
    }

    /** The scope key a GET /api/session body names, or null (the page's own check, browser-scope.js). */
    function sessionScopeKey(body) {
        if (!body || typeof body !== 'object') return null;
        const key = [body.instance_id, body.library && body.library.id, body.user && body.user.id].join('.');
        return validScopeKey(key) ? key : null;
    }

    /** The PDF cache a GET /api/session body is the scope and Library epoch of, or null. */
    function sessionPdfCacheName(body) {
        return pdfCacheNameOf(sessionScopeKey(body), body && body.library && body.library.epoch);
    }

    /**
     * Handlers take an explicit env ({ caches, fetchImpl }) rather than closing
     * over ambient self/caches so they can run against fakes in Node tests.
     */
    function createHandlers(env) {
        const cachesApi = env.caches;
        const fetchImpl = env.fetchImpl;
        const pdfCacheName = env.pdfCacheName || function () { return Promise.resolve(null); };
        // Whether the server's session is still the scope of `cacheName`. A
        // network PDF is written into a cache only when it is, before and
        // after the fetch: a tab whose account changed under it must not
        // store the new account's bytes under the old scope.
        const confirmScope = env.confirmScope || function () { return Promise.resolve(true); };

        // The cache is optional: a browser that cannot open or read it must
        // still get the network's answer, so these resolve null, never reject.
        function openCache(name) {
            return Promise.resolve().then(function () { return cachesApi.open(name); }).catch(function () { return null; });
        }

        async function matchCached(opened, key) {
            const cache = await opened;
            if (!cache) return null;
            try {
                return (await cache.match(key)) || null;
            } catch (_e) {
                return null;
            }
        }

        // The browser may stop the worker once the page has its answer;
        // `waitUntil` keeps it until the copy is stored. A failed write is no error.
        function storeInBackground(waitUntil, write) {
            const done = Promise.resolve(write).catch(function () {});
            if (typeof waitUntil === 'function') waitUntil(done);
        }

        async function handleNavigation(request, waitUntil) {
            const opened = openCache(SHELL_CACHE);
            try {
                const res = await fetchImpl(request);
                // Only an actual HTML shell response can refresh the offline shell.
                // Navigation to API or non-shell paths must not poison '/'.
                const path = pathnameOf(request.url, env.origin || 'http://localhost/');
                // The setup page of a first run (#612) is not the application shell.
                const setupPage = isSetupPage(res);
                if ((path === '/' || path === '/index.html') && !setupPage && isExpectedStaticFile(path, res)) {
                    const copy = res.clone();
                    storeInBackground(waitUntil, opened.then(function (cache) { return cache && cache.put('/', copy); }));
                }
                return res;
            } catch (_e) {
                const cached = (await matchCached(opened, '/')) || (await matchCached(opened, '/index.html'));
                if (cached) return cached;
                return new Response('PRKS is offline and no cached app shell is available yet.', {
                    status: 503,
                    headers: { 'Content-Type': 'text/plain' },
                });
            }
        }

        /**
         * The PDF viewer loads its engine files and code chunks only when a
         * document needs them (a font, a worker). Its build manifest names
         * them all, so a document opened offline later finds every part.
         * Resolves true only when every part is cached.
         */
        async function cacheViewerBuild(entryUrl, cache) {
            // An HTTP-cached manifest would name the previous build's parts.
            const manifestRes = await fetchImpl(new Request(new URL('BUILD-MANIFEST.json', entryUrl).href, { cache: 'no-cache' }));
            if (!isCacheableStaticResponse(manifestRes)) return false;
            const manifest = await manifestRes.json();
            const names = Object.values(manifest.engineFiles || {})
                .concat(Object.keys(manifest.chunks || {}).map(function (name) { return 'chunks/' + name; }));
            let complete = true;
            for (const name of names) {
                const url = new URL(name, entryUrl).href;
                if (await cache.match(url)) continue;
                try {
                    const res = await fetchImpl(url);
                    if (isExpectedStaticFile(new URL(url).pathname, res)) await cache.put(url, res);
                    else complete = false;
                } catch (_err) {
                    complete = false;
                }
            }
            return complete;
        }

        // One fill at a time. A worker that restarts fills again: a pass over a complete cache fetches only the manifest.
        let viewerBuildFill = null;
        let viewerBuildComplete = false;

        /** Fills the viewer build until one pass completes; a viewer opened online asks again. */
        function fillViewerBuild(entryUrl) {
            if (viewerBuildComplete) return Promise.resolve(true);
            if (!viewerBuildFill) {
                const url = entryUrl || new URL(PDF_VIEWER_ENTRY, env.origin || 'http://localhost/').href;
                viewerBuildFill = openCache(STATIC_CACHE)
                    .then(function (cache) { return cache ? cacheViewerBuild(url, cache) : false; })
                    .catch(function () { return false; })
                    .then(function (complete) {
                        viewerBuildComplete = complete;
                        viewerBuildFill = null;
                        return complete;
                    });
            }
            return viewerBuildFill;
        }

        async function handleStatic(request, waitUntil) {
            const opened = openCache(STATIC_CACHE);
            try {
                const res = await fetchImpl(request);
                const path = pathnameOf(request.url, env.origin || 'http://localhost/');
                if (isExpectedStaticFile(path, res)) {
                    const copy = res.clone();
                    storeInBackground(waitUntil, opened.then(function (cache) { return cache && cache.put(request, copy); }));
                    if (typeof waitUntil === 'function' && path === PDF_VIEWER_ENTRY) {
                        waitUntil(fillViewerBuild(request.url));
                    }
                }
                return res;
            } catch (err) {
                const cached = await matchCached(opened, request);
                if (cached) return cached;
                throw err;
            }
        }

        /**
         * A Range request answered from a cached whole PDF: 206, 416, or the
         * whole file (200). The cached body stays a disk-backed Blob; only
         * the requested slice is read.
         */
        async function servePartialFromCached(cachedResponse, rangeHeaderValue) {
            const blob = await cachedResponse.blob();
            const type = mediaTypeOf(cachedResponse) || 'application/pdf';
            const total = blob.size;
            const answer = byteRangeAnswer(rangeHeaderValue, total);
            if (answer.status === 416) {
                return new Response(null, {
                    status: 416,
                    headers: { 'Content-Range': 'bytes */' + total, 'Accept-Ranges': 'bytes' },
                });
            }
            if (answer.status === 200) {
                return new Response(blob, {
                    status: 200,
                    headers: { 'Content-Type': type, 'Content-Length': String(total), 'Accept-Ranges': 'bytes' },
                });
            }
            return new Response(blob.slice(answer.start, answer.end + 1), {
                status: 206,
                headers: {
                    'Content-Type': type,
                    'Content-Range': 'bytes ' + answer.start + '-' + answer.end + '/' + total,
                    'Content-Length': String(answer.end - answer.start + 1),
                    'Accept-Ranges': 'bytes',
                },
            });
        }

        async function handlePdfRequest(request, pathname, clientId, waitUntil) {
            const cacheName = await pdfCacheName(clientId || '', false);
            // Snapshot this cache's generation before the fetch starts, so an
            // install into the same cache that lands while this GET is still
            // draining is visible at put time. Installs into another
            // account's cache do not touch it.
            const generationAtStart = wholeFilePdfGeneration(pathname, cacheName);
            if (!cacheName) {
                // No signed-in scope: the network only, no cache read or write.
                try {
                    return await fetchImpl(request);
                } catch (_e) {
                    return new Response(null, { status: 503, statusText: 'PDF is not available offline.' });
                }
            }
            const opened = openCache(cacheName);
            if (hasRangeHeader(request)) {
                // Range requests never write to the whole-file cache entry -- only a complete
                // 200 response (below) may do that. Offline, a Range request is instead served
                // by slicing the whole-file cache entry, so the PDF viewer's progressive loader
                // keeps working without ever writing a partial file into the cache.
                try {
                    return await fetchImpl(request);
                } catch (_e) {
                    const cached = await matchCached(opened, pathname);
                    if (cached) {
                        try {
                            return await servePartialFromCached(cached, request.headers.get('range'));
                        } catch (_e2) {
                            /* fall through to unavailable */
                        }
                    }
                    return new Response(null, { status: 503, statusText: 'PDF is not available offline.' });
                }
            }
            try {
                const confirmedBefore = Promise.resolve(confirmScope(cacheName)).catch(function () { return false; });
                const res = await fetchImpl(request);
                if (isWholeFilePdfResponse(request, res)) {
                    let cloned = null;
                    try {
                        cloned = res.clone();
                    } catch (_eClone) {
                        cloned = null;
                    }
                    if (cloned) {
                        storeInBackground(waitUntil, Promise.all([confirmedBefore, confirmScope(cacheName), opened]).then(function (checks) {
                            if (!checks[0] || !checks[1] || !checks[2]) return false;
                            return commitNetworkWholeFilePdf(checks[2], pathname, cloned, generationAtStart, cacheName);
                        }));
                    }
                }
                return res;
            } catch (_e) {
                const cached = await matchCached(opened, pathname);
                if (cached) return cached;
                return new Response(null, { status: 503, statusText: 'PDF is not available offline.' });
            }
        }

        /**
         * A saved note figure, in the page's own scoped cache (the managed-PDF
         * cache of its scope and Library epoch), so a note read offline shows
         * the figures it showed online. The network first: a saved copy
         * (200 with an ETag, its hash) is stored only while the session is
         * still that cache's scope, before and after the fetch; an uncached
         * copy (no ETag) is never stored, and a 404 (the Library no longer
         * names the URL) drops the entry. Offline or on a 502-504, the stored
         * copy (else a 503, or the gateway's answer). `waitUntil` keeps the
         * worker alive until a cache write or delete settles.
         */
        // Per cache and key: the order in which figure requests started, the
        // start of the newest one whose answer was applied, and one chain of
        // cache writes and deletes. An answer older than an applied one (it
        // started earlier, finished later) changes nothing, a put runs only
        // while its request is still the newest applied, and a delete queued
        // behind a put in progress runs after it, so an older copy never
        // comes back after a 404 dropped it.
        const figureOrder = new Map();
        function figureState(cacheName, key) {
            const id = cacheName + '\n' + key;
            let state = figureOrder.get(id);
            if (!state) {
                state = { started: 0, applied: 0, chain: Promise.resolve() };
                figureOrder.set(id, state);
            }
            return state;
        }
        function queueFigureMutation(state, op) {
            state.chain = state.chain.then(op).catch(function () {});
            return state.chain;
        }

        async function fetchFigureFromNetwork(request) {
            try {
                return await fetchImpl(request);
            } catch (_e) {
                return new Response(null, { status: 503, statusText: 'Image is not available offline.' });
            }
        }

        async function handleRemoteFigureRequest(request, key, clientId, waitUntil) {
            const keepAlive = typeof waitUntil === 'function' ? waitUntil : function () {};
            const cacheName = await pdfCacheName(clientId || '', false);
            if (!cacheName) return fetchFigureFromNetwork(request);
            let cache;
            try {
                cache = await cachesApi.open(cacheName);
            } catch (_eOpen) {
                // Cache storage is optional (a full quota): the network only.
                return fetchFigureFromNetwork(request);
            }
            const state = figureState(cacheName, key);
            state.started += 1;
            const order = state.started;
            try {
                const confirmedBefore = Promise.resolve(confirmScope(cacheName)).catch(function () { return false; });
                const res = await fetchImpl(request);
                const etag = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('ETag') : null;
                if (res && res.status >= 502 && res.status <= 504) {
                    // An unreachable server (a proxy's answer), as browser-scope.js reads it.
                    const stored = await cache.match(key);
                    if (stored) return stored;
                    return res;
                }
                const saved = !!etag && isCacheableStaticResponse(res);
                if ((res && res.status === 404) || saved) {
                    if (order < state.applied) return res; // a newer request's answer already applies
                    state.applied = order;
                }
                if (res && res.status === 404) {
                    keepAlive(queueFigureMutation(state, function () { return cache.delete(key); }));
                } else if (saved) {
                    let cloned = null;
                    try {
                        cloned = res.clone();
                    } catch (_eClone) {
                        cloned = null;
                    }
                    if (cloned) {
                        keepAlive(Promise.all([confirmedBefore, confirmScope(cacheName)]).then(function (checks) {
                            if (!checks[0] || !checks[1]) return false;
                            return queueFigureMutation(state, function () {
                                if (state.applied !== order) return false;
                                return cache.put(key, cloned);
                            });
                        }).catch(function () {}));
                    }
                }
                return res;
            } catch (_e) {
                const cached = await cache.match(key);
                if (cached) return cached;
                return new Response(null, { status: 503, statusText: 'Image is not available offline.' });
            }
        }

        return {
            handleNavigation: handleNavigation,
            handleStatic: handleStatic,
            fillViewerBuild: fillViewerBuild,
            handlePdfRequest: handlePdfRequest,
            handleRemoteFigureRequest: handleRemoteFigureRequest,
        };
    }

    // Precaches every path in `paths` and rejects the whole call if any one
    // fetch throws or resolves to a non-ok response -- the same
    // atomic-or-nothing contract as the native Cache.addAll(), but built on
    // an injectable fetchImpl so it is exercisable from a plain Node test
    // without a real ServiceWorkerGlobalScope/CacheStorage.
    function isSetupPage(response) {
        return !!(response && response.headers && typeof response.headers.get === 'function' &&
            response.headers.get('X-PRKS-Shell') === 'setup');
    }

    function precacheRequiredPaths(cache, fetchImpl, paths) {
        return Promise.all(
            paths.map(function (path) {
                return Promise.resolve(fetchImpl(path)).then(function (response) {
                    if (!isExpectedStaticFile(path, response)) {
                        throw new Error('required shell precache fetch failed: ' + path);
                    }
                    // A first run's setup page (#612) is not the application
                    // shell: the install fails and the previous worker stays.
                    if (isSetupPage(response)) {
                        throw new Error('setup page served in place of the shell: ' + path);
                    }
                    return cache.put(path, response.clone ? response.clone() : response);
                });
            })
        );
    }

    // Best-effort precache for purely decorative assets (manifest/icons):
    // one missing/failing asset must never fail install.
    function precacheOptionalPaths(cache, fetchImpl, paths) {
        return Promise.all(
            paths.map(function (path) {
                return Promise.resolve(fetchImpl(path))
                    .then(function (response) {
                        if (!isExpectedStaticFile(path, response)) return undefined;
                        return cache.put(path, response.clone ? response.clone() : response);
                    })
                    .catch(function () {
                        /* Decorative asset: best-effort only, must never block install. */
                    });
            })
        );
    }

    // The full install-time precache. Every SHELL_PRECACHE_PATHS entry and
    // every non-optional STATIC_PRECACHE_PATHS entry (essential JS/CSS/font)
    // is required: if any one of those fetches fails, this Promise rejects
    // so the caller's `event.waitUntil()` fails the whole installation --
    // it is better to keep the previous, still-working service worker than
    // to activate a new one that claims offline support but is missing
    // app.js/style.css/etc. Only the small decorative STATIC_PRECACHE_OPTIONAL_PATHS
    // subset (manifest/icons) is best-effort.
    //
    // Writes go into SHELL_STAGING_CACHE / STATIC_STAGING_CACHE, never the
    // live SHELL_CACHE / STATIC_CACHE an already-active worker may be
    // concurrently reading from -- see performActivate() for the promotion
    // step that only runs once install has fully succeeded. Any staging
    // cache left over from a previous failed install is cleared first so a
    // stale entry never survives into a later successful install.
    function performInstall(cachesApi, fetchImpl) {
        if (!cachesApi || typeof fetchImpl !== 'function') return Promise.resolve();
        const requiredStaticPaths = STATIC_PRECACHE_PATHS.filter(function (path) {
            return STATIC_PRECACHE_OPTIONAL_PATHS.indexOf(path) === -1;
        });
        const optionalStaticPaths = STATIC_PRECACHE_PATHS.filter(function (path) {
            return STATIC_PRECACHE_OPTIONAL_PATHS.indexOf(path) !== -1;
        });
        return Promise.all([
            Promise.resolve(cachesApi.delete(SHELL_STAGING_CACHE))
                .catch(function () {})
                .then(function () {
                    return cachesApi.open(SHELL_STAGING_CACHE);
                })
                .then(function (cache) {
                    return precacheRequiredPaths(cache, fetchImpl, SHELL_PRECACHE_PATHS);
                }),
            Promise.resolve(cachesApi.delete(STATIC_STAGING_CACHE))
                .catch(function () {})
                .then(function () {
                    return cachesApi.open(STATIC_STAGING_CACHE);
                })
                .then(function (cache) {
                    return Promise.all([
                        precacheRequiredPaths(cache, fetchImpl, requiredStaticPaths),
                        precacheOptionalPaths(cache, fetchImpl, optionalStaticPaths),
                    ]);
                }),
        ]);
    }

    /** Copies every staging entry into the live cache, then deletes the staging cache. */
    function promoteStagingCache(cachesApi, stagingName, liveName) {
        return cachesApi.open(stagingName).then(function (staging) {
            return cachesApi.open(liveName).then(function (live) {
                return staging.keys().then(function (requests) {
                    return Promise.all(
                        requests.map(function (req) {
                            return staging.match(req).then(function (res) {
                                if (res) return live.put(req, res);
                                return undefined;
                            });
                        })
                    );
                });
            });
        }).then(function () {
            return cachesApi.delete(stagingName);
        });
    }

    // Runs once a new worker's install has fully succeeded (activate never
    // fires for a rejected install): promotes both staging caches into the
    // live SHELL_CACHE/STATIC_CACHE names, then retires any genuinely
    // older-versioned cache names still around (RETIRE_PREFIXES).
    function performActivate(cachesApi) {
        if (!cachesApi) return Promise.resolve();
        return Promise.all([
            promoteStagingCache(cachesApi, SHELL_STAGING_CACHE, SHELL_CACHE),
            promoteStagingCache(cachesApi, STATIC_STAGING_CACHE, STATIC_CACHE),
        ])
            .then(function () {
                return cachesApi.keys();
            })
            .then(function (names) {
                return Promise.all(
                    names.filter(shouldRetireCache).map(function (name) {
                        return cachesApi.delete(name);
                    })
                );
            });
    }

    /** Deletes the PDF caches of `key` under epochs older than `epoch`. Never rejects. */
    function dropOlderEpochPdfCaches(cachesApi, key, epoch) {
        if (!cachesApi || typeof cachesApi.keys !== 'function') return Promise.resolve();
        return cachesApi.keys().then(function (names) {
            return Promise.all(olderEpochPdfCaches(names, key, epoch).map(function (name) {
                return cachesApi.delete(name);
            }));
        }).then(function () {}, function () {});
    }

    function attachServiceWorkerListeners(scope) {
        if (!scope || typeof scope.addEventListener !== 'function') return;

        // Reading the IndexedDB factory throws SecurityError where the browser denies storage; that is no factory.
        function scopeIndexedDB() {
            try {
                return scope.indexedDB || null;
            } catch (_e) {
                return null;
            }
        }

        const origin = (scope.location && scope.location.origin) || '';
        function liveClientIds(type) {
            if (!scope.clients || typeof scope.clients.matchAll !== 'function') return Promise.resolve(new Set());
            return scope.clients.matchAll({ type: type, includeUncontrolled: true }).then(function (list) {
                return new Set((list || []).map(function (c) { return c.id; }));
            }, function () {
                return new Set();
            });
        }
        // A page that is still binding: its request waits briefly for its own
        // binding instead of borrowing any other scope.
        const bindWaiters = new Map();
        function waitForBinding(clientId) {
            return new Promise(function (resolve) {
                let timer = null;
                function settle() {
                    clearTimeout(timer);
                    const left = (bindWaiters.get(clientId) || []).filter(function (fn) { return fn !== settle; });
                    if (left.length) bindWaiters.set(clientId, left);
                    else bindWaiters.delete(clientId);
                    resolve();
                }
                bindWaiters.set(clientId, (bindWaiters.get(clientId) || []).concat([settle]));
                timer = setTimeout(settle, BIND_WAIT_MS);
            });
        }
        function bindingWritten(clientId) {
            (bindWaiters.get(clientId) || []).slice().forEach(function (settle) { settle(); });
        }
        function selectNow(idbFactory, clientId, strict) {
            return Promise.all([readScopeState(idbFactory), liveClientIds('window')]).then(function (parts) {
                return { state: parts[0], live: parts[1], name: selectPdfCacheName(parts[0], clientId, parts[1], strict) };
            });
        }
        const pdfCacheName = function (clientId, strict) {
            const idbFactory = scopeIndexedDB();
            // Without a factory no page can bind, so waiting would only delay the network read.
            if (!idbFactory) return Promise.resolve(null);
            return selectNow(idbFactory, clientId, strict).then(function (first) {
                const unboundPage = !!clientId && first.live.has(clientId) && !first.state.bindings.has(clientId);
                if (!unboundPage) return first.name;
                return waitForBinding(clientId).then(function () {
                    return selectNow(idbFactory, clientId, strict).then(function (again) { return again.name; });
                });
            });
        };
        const confirmScope = function (cacheName) {
            if (!cacheName) return Promise.resolve(false);
            return scope.fetch(SESSION_PATH, {
                method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' },
            }).then(function (response) {
                if (!response || response.status !== 200) return false;
                return response.json().then(function (body) {
                    // The same account AND the same Library epoch: after a
                    // restore, a page of the earlier Library stores nothing.
                    const name = sessionPdfCacheName(body);
                    return !!name && name === cacheName;
                });
            }).catch(function () {
                return false;
            });
        };
        const handlers = createHandlers({
            caches: scope.caches,
            fetchImpl: function (request) {
                return scope.fetch(request);
            },
            pdfCacheName: pdfCacheName,
            confirmScope: confirmScope,
            origin: scope.location ? scope.location.origin : undefined,
        });

        scope.addEventListener('install', function (event) {
            scope.skipWaiting();
            if (!scope.caches || typeof event.waitUntil !== 'function') return;
            event.waitUntil(
                performInstall(scope.caches, function (path) {
                    return scope.fetch(path);
                })
            );
        });

        scope.addEventListener('activate', function (event) {
            if (typeof event.waitUntil !== 'function' || !scope.caches) {
                scope.clients && scope.clients.claim && scope.clients.claim();
                return;
            }
            event.waitUntil(
                performActivate(scope.caches).then(function () {
                    return scope.clients && scope.clients.claim ? scope.clients.claim() : undefined;
                })
            );
        });

        scope.addEventListener('fetch', function (event) {
            const request = event.request;
            if (!isGetRequest(request)) return;
            const url = request.url;
            if (!isSameOriginUrl(url, origin)) return;
            const pathname = pathnameOf(url, origin);
            const search = searchOf(url, origin);
            const keepAlive = typeof event.waitUntil === 'function' ? event.waitUntil.bind(event) : null;
            // A managed PDF is cached under its versioned URL (#1427).
            const pdfKey = managedPdfKey(pathname, search);

            if (pdfKey) {
                event.respondWith(handlers.handlePdfRequest(request, pdfKey, event.clientId || '', keepAlive));
                return;
            }
            if (isRemoteFigureRequest(pathname, search)) {
                event.respondWith(handlers.handleRemoteFigureRequest(request, pathname + search, event.clientId || '', keepAlive));
                return;
            }
            if (pathname === '/' || pathname === '/index.html' || isNavigationRequest(request)) {
                event.respondWith(handlers.handleNavigation(request, keepAlive));
                return;
            }
            if (isStaticEligiblePath(pathname)) {
                event.respondWith(handlers.handleStatic(request, keepAlive));
            }
            // Everything else -- notably /api/... JSON -- passes straight through.
        });

        scope.addEventListener('message', function (event) {
            const sourceId = event.source && typeof event.source.id === 'string' ? event.source.id : '';
            const data = event.data;
            if (data && data.type === SKIP_WAITING_MESSAGE) {
                // Chromium can keep this worker waiting after the install-time
                // skipWaiting(): a page request that restarts the old worker
                // during the hand-over stops it. A new request starts it again.
                const skipped = typeof scope.skipWaiting === 'function' ? scope.skipWaiting() : null;
                if (skipped && typeof event.waitUntil === 'function') event.waitUntil(skipped);
                return;
            }
            if (data && data.type === VIEWER_BUILD_MESSAGE) {
                const fill = handlers.fillViewerBuild();
                if (typeof event.waitUntil === 'function') event.waitUntil(fill);
                return;
            }
            if (data && data.type === SCOPE_BIND_MESSAGE) {
                const retired = data.retired === true;
                const bind = liveClientIds('all').then(function (live) {
                    return writeClientBinding(scopeIndexedDB(), sourceId, data.key, data.epoch, retired, live);
                }).then(function (written) {
                    bindingWritten(sourceId);
                    // A page of a newer Library epoch: its scope's caches of
                    // earlier epochs hold the replaced Library's files.
                    if (!retired && scope.caches) return dropOlderEpochPdfCaches(scope.caches, data.key, data.epoch).then(function () { return written; });
                    return written;
                });
                if (typeof event.waitUntil === 'function') event.waitUntil(bind);
                return;
            }
            if (!scope.caches) return;
            const done = handlePdfCacheMessage(data, scope.caches, pdfCacheName, sourceId, confirmScope);
            if (!done) return;
            const port = event.ports && event.ports[0];
            const task = Promise.resolve(done).then(function (ok) {
                if (port && typeof port.postMessage === 'function') {
                    port.postMessage({ ok: !!ok });
                }
            }, function () {
                if (port && typeof port.postMessage === 'function') {
                    port.postMessage({ ok: false });
                }
            });
            if (typeof event.waitUntil === 'function') event.waitUntil(task);
        });
    }

    const api = {
        createHandlers: createHandlers,
        attachServiceWorkerListeners: attachServiceWorkerListeners,
        performInstall: performInstall,
        performActivate: performActivate,
        promoteStagingCache: promoteStagingCache,
        isGetRequest: isGetRequest,
        isSameOriginUrl: isSameOriginUrl,
        pathnameOf: pathnameOf,
        searchOf: searchOf,
        isNavigationRequest: isNavigationRequest,
        isStaticEligiblePath: isStaticEligiblePath,
        isManagedPdfPath: isManagedPdfPath,
        managedPdfKey: managedPdfKey,
        isRemoteFigureRequest: isRemoteFigureRequest,
        hasRangeHeader: hasRangeHeader,
        byteRangeAnswer: byteRangeAnswer,
        isCacheableStaticResponse: isCacheableStaticResponse,
        isExpectedStaticFile: isExpectedStaticFile,
        isWholeFilePdfResponse: isWholeFilePdfResponse,
        shouldRetireCache: shouldRetireCache,
        installAuthoritativeWholeFilePdf: installAuthoritativeWholeFilePdf,
        commitNetworkWholeFilePdf: commitNetworkWholeFilePdf,
        settleWholeFilePdfWrites: settleWholeFilePdfWrites,
        handlePdfCacheMessage: handlePdfCacheMessage,
        wholeFilePdfGeneration: wholeFilePdfGeneration,
        PDF_CACHE_INSTALL_MESSAGE: PDF_CACHE_INSTALL_MESSAGE,
        PRKS_SW_SHELL_CACHE: SHELL_CACHE,
        PRKS_SW_STATIC_CACHE: STATIC_CACHE,
        PRKS_SW_VIEWER_BUILD_MESSAGE: VIEWER_BUILD_MESSAGE,
        PRKS_SW_PDF_CACHE_BASE: PDF_CACHE_BASE,
        PRKS_SW_RETIRED_PDF_CACHE: RETIRED_PDF_CACHE,
        PRKS_SW_SCOPE_POINTER_DB: SCOPE_POINTER_DB,
        PRKS_SW_SCOPE_POINTER_STORE: SCOPE_POINTER_STORE,
        PRKS_SW_SCOPE_POINTER_KEY: SCOPE_POINTER_KEY,
        readScopeState: readScopeState,
        writeClientBinding: writeClientBinding,
        selectPdfCacheName: selectPdfCacheName,
        sessionScopeKey: sessionScopeKey,
        sessionPdfCacheName: sessionPdfCacheName,
        pdfCacheNameOf: pdfCacheNameOf,
        olderEpochPdfCaches: olderEpochPdfCaches,
        dropOlderEpochPdfCaches: dropOlderEpochPdfCaches,
        PRKS_SW_SCOPE_BIND_MESSAGE: SCOPE_BIND_MESSAGE,
        PRKS_SW_SKIP_WAITING_MESSAGE: SKIP_WAITING_MESSAGE,
        PRKS_SW_SCOPE_CLIENTS_STORE: SCOPE_CLIENTS_STORE,
        PRKS_SW_SCOPE_POINTER_DB_VERSION: SCOPE_POINTER_DB_VERSION,
        PRKS_SW_SHELL_STAGING_CACHE: SHELL_STAGING_CACHE,
        PRKS_SW_STATIC_STAGING_CACHE: STATIC_STAGING_CACHE,
        PRKS_SW_SHELL_PRECACHE_PATHS: SHELL_PRECACHE_PATHS,
        PRKS_SW_STATIC_PRECACHE_PATHS: STATIC_PRECACHE_PATHS,
        PRKS_SW_STATIC_PRECACHE_OPTIONAL_PATHS: STATIC_PRECACHE_OPTIONAL_PATHS,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }

    attachServiceWorkerListeners(root);
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
