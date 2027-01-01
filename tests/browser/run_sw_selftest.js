#!/usr/bin/env node
'use strict';

/* Deterministic coverage for the app-shell/PDF service worker (sw.js).
 * Eligibility rules are pure functions -- exercised directly, no real
 * ServiceWorkerGlobalScope needed. createHandlers() integration tests use a
 * tiny in-memory fake Cache Storage plus Node's built-in fetch API classes
 * (Response) so response semantics (status/type/redirected/clone/arrayBuffer)
 * are real, not hand-waved.
 */

require('./lib/virtual_time.js').installVirtualTime();
const path = require('path');
const rootDir = path.resolve(__dirname, '../..');
const sw = require(path.join(rootDir, 'frontend/sw.source.js'));
// The signed-in scope's PDF cache, as the worker reads it from the scope record.
const PDF_CACHE = sw.PRKS_SW_PDF_CACHE_BASE + ':I1.L1.U1';
const scopedPdfCacheName = function () { return Promise.resolve(PDF_CACHE); };
// The current session is still the cache's own scope.
const sessionConfirmed = function () { return Promise.resolve(true); };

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

async function assertRejectsOrThrows(name, fn) {
    try {
        await fn();
        record(name, false, 'did not throw');
    } catch (_e) {
        record(name, true, '');
    }
}

function fakeHeaders(map) {
    const m = new Map(Object.entries(map || {}));
    return {
        get: function (k) {
            const v = m.get(String(k).toLowerCase());
            return v == null ? null : v;
        },
    };
}

function fakeRequest(opts) {
    const o = opts || {};
    return {
        method: o.method || 'GET',
        url: o.url || 'https://prks.example/',
        mode: o.mode || 'same-origin',
        headers: fakeHeaders(o.headers),
    };
}

function makeFakeCache() {
    // Real Cache Storage hands back an independently-readable Response object on every
    // match(), even though it stores one logical entry -- reading one match()'d response's
    // body must never disturb a later match() of the same key. Clone on the way out (never
    // on the way in) so tests that read a matched response's body more than once behave like
    // a real browser Cache, not like a naive object-identity Map.
    const map = new Map();
    return {
        put: async function (key, response) {
            map.set(typeof key === 'string' ? key : key.url, response);
        },
        match: async function (key) {
            const stored = map.get(typeof key === 'string' ? key : key.url);
            return stored ? stored.clone() : undefined;
        },
        delete: async function (key) {
            return map.delete(typeof key === 'string' ? key : key.url);
        },
        keys: async function () {
            return Array.from(map.keys());
        },
        _map: map,
    };
}

function makeFakeCacheStorage() {
    const stores = new Map();
    return {
        open: async function (name) {
            if (!stores.has(name)) stores.set(name, makeFakeCache());
            return stores.get(name);
        },
        delete: async function (name) {
            return stores.delete(name);
        },
        keys: async function () {
            return Array.from(stores.keys());
        },
        _stores: stores,
    };
}

const FILE_TYPES = {
    '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml; charset=utf-8', '.png': 'image/png',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
};

/** A 200 answer with the Content-Type the server gives the file at `url`. */
function served(url, body, headers) {
    const name = new URL(url, 'https://prks.example').pathname;
    const type = FILE_TYPES[name.endsWith('/') ? '.html' : path.extname(name)];
    if (!type) throw new Error('no Content-Type for ' + name);
    return new Response(body, { status: 200, headers: Object.assign({ 'Content-Type': type }, headers || {}) });
}

async function run() {
    /* ---- isGetRequest ---- */
    assert('GET is a get request', sw.isGetRequest(fakeRequest({ method: 'GET' })));
    assert('missing method defaults to GET', sw.isGetRequest({ url: 'https://x/' }));
    assert('POST is not a get request', !sw.isGetRequest(fakeRequest({ method: 'POST' })));
    assert('DELETE is not a get request', !sw.isGetRequest(fakeRequest({ method: 'DELETE' })));
    assert('PATCH is not a get request', !sw.isGetRequest(fakeRequest({ method: 'PATCH' })));
    assert('null request is not a get request', !sw.isGetRequest(null));

    /* ---- isSameOriginUrl ---- */
    const origin = 'https://prks.example';
    assert('same-origin absolute url', sw.isSameOriginUrl('https://prks.example/js/app.js', origin));
    assert('same-origin relative url', sw.isSameOriginUrl('/js/app.js', origin));
    assert('cross-origin url rejected', !sw.isSameOriginUrl('https://evil.example/x', origin));
    assert('malformed base origin rejected', !sw.isSameOriginUrl('/js/app.js', 'not-a-valid-origin'));

    /* ---- pathnameOf ---- */
    assertEq('pathnameOf strips query', sw.pathnameOf('/api/assets/AS-abc-pdf/content?v=1a2b', origin), '/api/assets/AS-abc-pdf/content');
    assertEq('pathnameOf absolute url', sw.pathnameOf('https://prks.example/js/app.js', origin), '/js/app.js');

    /* ---- isNavigationRequest ---- */
    assert('navigate mode is navigation', sw.isNavigationRequest(fakeRequest({ mode: 'navigate' })));
    assert('same-origin mode is not navigation', !sw.isNavigationRequest(fakeRequest({ mode: 'same-origin' })));

    /* ---- isStaticEligiblePath ---- */
    assert('js path eligible', sw.isStaticEligiblePath('/js/app.js'));
    assert('vendor path eligible', sw.isStaticEligiblePath('/vendor/pdfium.wasm'));
    assert('css path eligible', sw.isStaticEligiblePath('/css/style.css'));
    assert('icons path eligible', sw.isStaticEligiblePath('/icons/icon-192.png'));
    assert('vue bundle path eligible', sw.isStaticEligiblePath('/vue/prks-vue.js'));
    assert('manifest extra path eligible', sw.isStaticEligiblePath('/manifest.webmanifest'));
    assert('favicon extra path eligible', sw.isStaticEligiblePath('/favicon.svg'));
    assert('api path not static-eligible', !sw.isStaticEligiblePath('/api/works'));
    assert('unrelated path not static-eligible', !sw.isStaticEligiblePath('/random.txt'));

    /* ---- isManagedPdfPath ---- */
    assert('managed pdf path matches', sw.isManagedPdfPath('/api/assets/AS-abc123-pdf/content'));
    assert('versioned managed pdf key matches', sw.isManagedPdfPath('/api/assets/AS-abc123-pdf/content?v=0123456789abcdef'));
    assert('other query rejected', !sw.isManagedPdfPath('/api/assets/AS-abc123-pdf/content?x=1'));
    assert('non-hex version rejected', !sw.isManagedPdfPath('/api/assets/AS-abc123-pdf/content?v=zz'));
    assert('nested asset path rejected', !sw.isManagedPdfPath('/api/assets/AS-abc/def/content'));
    assert('non-asset id rejected', !sw.isManagedPdfPath('/api/assets/W-1/content'));
    assert('asset without content rejected', !sw.isManagedPdfPath('/api/assets/AS-abc123'));
    assert('retired pdfs route rejected', !sw.isManagedPdfPath('/api/pdfs/abc.pdf'));
    assertEq('the viewer load parameter never splits the cache',
        sw.managedPdfKey('/api/assets/AS-abc/content', '?v=0a1b&prksv=1712'), '/api/assets/AS-abc/content?v=0a1b');
    assertEq('an unversioned content URL is its own key',
        sw.managedPdfKey('/api/assets/AS-abc/content', '?prksv=1712'), '/api/assets/AS-abc/content');
    assertEq('a non-hex version is no managed PDF', sw.managedPdfKey('/api/assets/AS-abc/content', '?v=zz'), '');
    assertEq('another route is no managed PDF', sw.managedPdfKey('/api/works/W-1', '?v=0a'), '');
    assert('unrelated api path rejected', !sw.isManagedPdfPath('/api/works/W-1'));

    /* ---- hasRangeHeader ---- */
    assert('range header present', sw.hasRangeHeader(fakeRequest({ headers: { range: 'bytes=0-99' } })));
    assert('range header absent', !sw.hasRangeHeader(fakeRequest({})));
    assert('null request has no range header', !sw.hasRangeHeader(null));

    /* ---- byteRangeAnswer (cases shared with tests/test_byte_range_properties.py) ---- */
    const whole = function (size) { return { status: 200, start: 0, end: size - 1 }; };
    assertEq('range start-end', sw.byteRangeAnswer('bytes=0-99', 1000), { status: 206, start: 0, end: 99 });
    assertEq('range open-ended', sw.byteRangeAnswer('bytes=100-', 1000), { status: 206, start: 100, end: 999 });
    assertEq('range suffix', sw.byteRangeAnswer('bytes=-500', 1000), { status: 206, start: 500, end: 999 });
    assertEq('range end clamped to total', sw.byteRangeAnswer('bytes=900-999999', 1000), { status: 206, start: 900, end: 999 });
    assertEq('range of the whole file is 206', sw.byteRangeAnswer('bytes=0-', 1000), { status: 206, start: 0, end: 999 });
    assertEq('range suffix past start is the whole file', sw.byteRangeAnswer('bytes=-5000', 1000), { status: 206, start: 0, end: 999 });
    assertEq('range other unit ignored', sw.byteRangeAnswer('items=0-99', 1000), whole(1000));
    assertEq('range garbage ignored', sw.byteRangeAnswer('bytes=abc', 1000), whole(1000));
    assertEq('range empty spec ignored', sw.byteRangeAnswer('bytes=-', 1000), whole(1000));
    assertEq('range multi-range ignored', sw.byteRangeAnswer('bytes=0-1,5-6', 1000), whole(1000));
    assertEq('range reversed ignored', sw.byteRangeAnswer('bytes=9-5', 1000), whole(1000));
    assertEq('range null ignored', sw.byteRangeAnswer(null, 1000), whole(1000));
    assertEq('range start beyond total is 416', sw.byteRangeAnswer('bytes=2000-2005', 1000), { status: 416 });
    assertEq('range zero suffix is 416', sw.byteRangeAnswer('bytes=-0', 1000), { status: 416 });
    assertEq('range of empty file is 416', sw.byteRangeAnswer('bytes=0-99', 0), { status: 416 });
    assertEq('range huge start is 416', sw.byteRangeAnswer('bytes=' + '9'.repeat(40) + '-', 1000), { status: 416 });
    assertEq('range huge end clamped', sw.byteRangeAnswer('bytes=10-' + '9'.repeat(40), 1000), { status: 206, start: 10, end: 999 });

    /* ---- isCacheableStaticResponse ---- */
    assert('200 default response cacheable', sw.isCacheableStaticResponse({ status: 200, type: 'default', redirected: false }));
    assert('404 not cacheable', !sw.isCacheableStaticResponse({ status: 404, type: 'default', redirected: false }));
    assert('500 not cacheable', !sw.isCacheableStaticResponse({ status: 500, type: 'default', redirected: false }));
    assert('opaque response not cacheable', !sw.isCacheableStaticResponse({ status: 200, type: 'opaque', redirected: false }));
    assert('error response type not cacheable', !sw.isCacheableStaticResponse({ status: 200, type: 'error', redirected: false }));
    assert('redirected response not cacheable', !sw.isCacheableStaticResponse({ status: 200, type: 'default', redirected: true }));
    assert('null response not cacheable', !sw.isCacheableStaticResponse(null));

    /* ---- isWholeFilePdfResponse ---- */
    assert(
        'plain 200 pdf response is whole-file',
        sw.isWholeFilePdfResponse(fakeRequest({}), { status: 200, headers: fakeHeaders({ 'content-type': 'application/pdf' }) })
    );
    assert(
        'ranged request response not whole-file',
        !sw.isWholeFilePdfResponse(fakeRequest({ headers: { range: 'bytes=0-1' } }), { status: 200, headers: fakeHeaders({ 'content-type': 'application/pdf' }) })
    );
    assert(
        'content-range response not whole-file',
        !sw.isWholeFilePdfResponse(fakeRequest({}), { status: 200, headers: fakeHeaders({ 'content-type': 'application/pdf', 'content-range': 'bytes 0-1/2' }) })
    );
    assert(
        '206 response not whole-file',
        !sw.isWholeFilePdfResponse(fakeRequest({}), { status: 206, headers: fakeHeaders({ 'content-type': 'application/pdf' }) })
    );

    /* ---- shouldRetireCache ---- */
    assert('old shell cache retired', sw.shouldRetireCache('prks-shell-v0'));
    assert('old static cache retired', sw.shouldRetireCache('prks-static-v0'));
    assert('current shell cache kept', !sw.shouldRetireCache(sw.PRKS_SW_SHELL_CACHE));
    assert('current static cache kept', !sw.shouldRetireCache(sw.PRKS_SW_STATIC_CACHE));
    assert('scoped pdf cache kept', !sw.shouldRetireCache(PDF_CACHE));
    assert('unscoped pdf cache of earlier builds retired', sw.shouldRetireCache(sw.PRKS_SW_RETIRED_PDF_CACHE));
    assert('unrelated cache name kept', !sw.shouldRetireCache('some-other-cache'));

    /* ==================================================================
     * Integration tests through createHandlers() with a fake Cache Storage
     * and real Response objects.
     * ================================================================== */

    /* ---- handleStatic: the PDF viewer entry caches the whole viewer build ---- */
    {
        const cacheStorage = makeFakeCacheStorage();
        const base = 'https://prks.example/vendor/prks-pdf-viewer/';
        const manifest = {
            engineFiles: { wasm: 'embedpdf.wasm', worker: 'embedpdf-worker.js' },
            chunks: { 'font-a.js': 'x', 'font-b.js': 'y' },
        };
        const fetched = [];
        const missing = new Set([base + 'chunks/font-b.js']);
        const fetchImpl = function (input) {
            const url = typeof input === 'string' ? input : input.url;
            fetched.push(url);
            if (missing.has(url)) return Promise.resolve(new Response('gone', { status: 404 }));
            if (url === base + 'BUILD-MANIFEST.json') return Promise.resolve(served(url, JSON.stringify(manifest)));
            return Promise.resolve(served(url, 'part ' + url));
        };
        const staticCache = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        await staticCache.put(base + 'embedpdf.wasm', new Response('held wasm', { status: 200 }));
        const handlers = sw.createHandlers({ caches: cacheStorage, fetchImpl: fetchImpl, origin: 'https://prks.example' });
        const kept = [];
        await handlers.handleStatic(fakeRequest({ url: base + 'prks-pdf-viewer.js' }), function (p) { kept.push(p); });
        assertEq('viewer entry keeps its own write and one build fill alive', kept.length, 2);
        await Promise.all(kept);
        assert('viewer build caches the chunks', !!(await staticCache.match(base + 'chunks/font-a.js')));
        assert('viewer build caches the engine worker', !!(await staticCache.match(base + 'embedpdf-worker.js')));
        assertEq('viewer build keeps a cached part', await (await staticCache.match(base + 'embedpdf.wasm')).text(), 'held wasm');
        assert('viewer build fetches no part it holds', fetched.indexOf(base + 'embedpdf.wasm') < 0);
        assert('viewer build never caches a failed part', !(await staticCache.match(base + 'chunks/font-b.js')));

        const other = [];
        await handlers.handleStatic(fakeRequest({ url: 'https://prks.example/js/app.js' }), function (p) { other.push(p); });
        await Promise.all(other);
        assertEq('another static file fills nothing', fetched.filter((url) => url === base + 'BUILD-MANIFEST.json').length, 1);
        const offline = sw.createHandlers({ caches: cacheStorage, fetchImpl: () => Promise.reject(new Error('offline')), origin: 'https://prks.example' });
        const offlineKept = [];
        const res = await offline.handleStatic(fakeRequest({ url: base + 'prks-pdf-viewer.js' }), function (p) { offlineKept.push(p); });
        assertEq('an offline viewer entry comes from the cache', await res.text(), 'part ' + base + 'prks-pdf-viewer.js');
        assertEq('an offline viewer entry fills nothing', offlineKept.length, 0);
    }
    /* ---- fillViewerBuild: a fill that missed a part is retried until one pass completes ---- */
    {
        const cacheStorage = makeFakeCacheStorage();
        const base = 'https://prks.example/vendor/prks-pdf-viewer/';
        const manifest = { engineFiles: { worker: 'embedpdf-worker.js' }, chunks: { 'font-a.js': 'x', 'font-b.js': 'y' } };
        const fetched = [];
        let down = new Set([base + 'chunks/font-a.js']);
        const fetchImpl = function (input) {
            const url = typeof input === 'string' ? input : input.url;
            fetched.push(url);
            if (down.has(url)) return Promise.reject(new TypeError('network error'));
            if (url === base + 'BUILD-MANIFEST.json') return Promise.resolve(served(url, JSON.stringify(manifest)));
            return Promise.resolve(served(url, 'part ' + url));
        };
        const handlers = sw.createHandlers({ caches: cacheStorage, fetchImpl: fetchImpl, origin: 'https://prks.example' });
        const staticCache = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        const first = handlers.fillViewerBuild();
        assert('concurrent asks share one fill', handlers.fillViewerBuild() === first);
        assertEq('a fill with a failed part is incomplete', await first, false);
        assert('a failed part does not stop the fill', !!(await staticCache.match(base + 'chunks/font-b.js')));
        assert('the failed part stays missing', !(await staticCache.match(base + 'chunks/font-a.js')));
        down = new Set();
        assertEq('the next ask fills what was missing', await handlers.fillViewerBuild(), true);
        assertEq('the retried part is cached', await (await staticCache.match(base + 'chunks/font-a.js')).text(), 'part ' + base + 'chunks/font-a.js');
        const before = fetched.length;
        assertEq('a complete build stays complete', await handlers.fillViewerBuild(), true);
        assertEq('a complete build fetches nothing', fetched.length, before);
        const runtime = require('fs').readFileSync(path.join(rootDir, 'frontend/js/pdf-viewer-runtime.js'), 'utf8');
        assert('the page asks with the worker\'s message type', runtime.indexOf("'" + sw.PRKS_SW_VIEWER_BUILD_MESSAGE + "'") >= 0);
    }
    /* ---- handleStatic: network success caches, failure falls back to cache ---- */
    {
        const cacheStorage = makeFakeCacheStorage();
        let networkCalls = 0;
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                networkCalls += 1;
                return Promise.resolve(served('/js/app.js', 'body-a'));
            },
        });
        const req = fakeRequest({ url: 'https://prks.example/js/app.js' });
        const res1 = await handlers.handleStatic(req);
        assertEq('handleStatic online returns network body', await res1.text(), 'body-a');
        assertEq('handleStatic online called network once', networkCalls, 1);
        const staticCache = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        const cachedEntry = await staticCache.match(req);
        assert('handleStatic online populated static cache', !!cachedEntry);
    }
    {
        const cacheStorage = makeFakeCacheStorage();
        const staticCache = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        const req = fakeRequest({ url: 'https://prks.example/js/app.js' });
        await staticCache.put(req, new Response('cached-body', { status: 200 }));
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.reject(new Error('offline'));
            },
        });
        const res = await handlers.handleStatic(req);
        assertEq('handleStatic offline serves cached body', await res.text(), 'cached-body');
    }
    await assertRejectsOrThrows('handleStatic offline without cache throws', async function () {
        const cacheStorage = makeFakeCacheStorage();
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.reject(new Error('offline'));
            },
        });
        await handlers.handleStatic(fakeRequest({ url: 'https://prks.example/js/missing.js' }));
    });
    {
        // A non-cacheable network response (e.g. 404) must not be written to the static cache.
        const cacheStorage = makeFakeCacheStorage();
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.resolve(new Response('not found', { status: 404 }));
            },
        });
        const req = fakeRequest({ url: 'https://prks.example/js/missing.js' });
        await handlers.handleStatic(req);
        const staticCache = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        assert('handleStatic never caches a 404 response', !(await staticCache.match(req)));
    }

    /* ---- a page answered in place of a file is passed on, never cached ---- */
    {
        const page = { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } };
        const pdfPath = '/api/assets/AS-abc/content?v=0a1b';
        const redirected = (body, type) => {
            const res = new Response(body, { status: 200, headers: { 'Content-Type': type } });
            Object.defineProperty(res, 'redirected', { value: true });
            return res;
        };
        const cases = [
            ['a script', '/js/app.js', () => new Response('<html>', page)],
            ['a script module', '/vendor/a.mjs', () => new Response('<html>', page)],
            ['a style sheet', '/css/style.css', () => new Response('<html>', page)],
            ['a font', '/vendor/inter/InterVariable.woff2', () => new Response('<html>', page)],
            ['a redirected script', '/js/app.js', () => redirected('x', 'text/javascript')],
            ['a JSON script', '/js/app.js', () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
            ['a PDF', pdfPath, () => new Response('<html>', page)],
            ['a JSON PDF', pdfPath, () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
            ['a redirected PDF', pdfPath, () => redirected('x', 'application/pdf')],
        ];
        for (const [name, target, answer] of cases) {
            const caches = makeFakeCacheStorage();
            const url = 'https://prks.example' + target;
            const isPdf = target === pdfPath;
            const cache = await caches.open(isPdf ? PDF_CACHE : sw.PRKS_SW_STATIC_CACHE);
            await cache.put(isPdf ? target : url, new Response('good'));
            const handlers = sw.createHandlers({ caches: caches, pdfCacheName: scopedPdfCacheName, fetchImpl: async () => answer() });
            const kept = [];
            const keep = (p) => kept.push(p);
            const res = isPdf ? await handlers.handlePdfRequest(fakeRequest({ url: url }), target, '', keep)
                : await handlers.handleStatic(fakeRequest({ url: url }), keep);
            await Promise.all(kept);
            assertEq('the page still gets the answer for ' + name, res.status, 200);
            assertEq('the good copy of ' + name + ' stays', await (await cache.match(isPdf ? target : url)).text(), 'good');
        }
    }

    /* ---- a cache write is kept alive until it ends, and its failure is no failure of the answer ---- */
    {
        const pdfPath = '/api/assets/AS-abc/content?v=0a1b';
        const asked = [
            ['navigation', (h, keep) => h.handleNavigation(fakeRequest({ mode: 'navigate' }), keep), () => served('/', 'live')],
            ['static', (h, keep) => h.handleStatic(fakeRequest({ url: 'https://prks.example/js/app.js' }), keep), () => served('/js/app.js', 'live')],
            ['pdf', (h, keep) => h.handlePdfRequest(fakeRequest({ url: 'https://prks.example' + pdfPath }), pdfPath, '', keep),
                () => new Response('live', { status: 200, headers: { 'Content-Type': 'application/pdf' } })],
        ];
        for (const [name, ask, answer] of asked) {
            let finish;
            let written = false;
            const put = () => new Promise((resolve) => { finish = resolve; }).then(() => { written = true; });
            const slow = { open: async () => ({ put: put, match: async () => undefined }) };
            const kept = [];
            const live = async () => answer();
            const res = await ask(sw.createHandlers({ caches: slow, pdfCacheName: scopedPdfCacheName, fetchImpl: live }), (p) => kept.push(p));
            assertEq(name + ': the answer does not wait for the write', [await res.text(), written], ['live', false]);
            assertEq(name + ': the write is handed to waitUntil', kept.length, 1);
            let settled = false;
            const all = Promise.all(kept).then(() => { settled = true; });
            await new Promise(setImmediate);
            assertEq(name + ': waitUntil is pending while the write runs', settled, false);
            finish();
            await all;
            assert(name + ': waitUntil ends after the write', written);

            for (const [fault, caches] of [
                ['a write that fails', { open: async () => ({ put: () => Promise.reject(new Error('quota')), match: async () => undefined }) }],
                ['a cache that will not open', { open: () => Promise.reject(new Error('denied')) }],
                ['an open that throws', { open: () => { throw new Error('denied'); } }],
                ['no cache storage', undefined],
            ]) {
                const waited = [];
                const online = await ask(sw.createHandlers({ caches: caches, pdfCacheName: scopedPdfCacheName, fetchImpl: live }), (p) => waited.push(p));
                assertEq(name + ': online with ' + fault, await online.text(), 'live');
                await Promise.all(waited);
            }
        }
        const viewer = '/vendor/prks-pdf-viewer/prks-pdf-viewer.js';
        for (const [fault, caches] of [
            ['a cache that will not open', { open: () => Promise.reject(new Error('denied')) }],
            ['an open that throws', { open: () => { throw new Error('denied'); } }],
            ['no cache storage', undefined],
        ]) {
            const kept = [];
            const res = await sw.createHandlers({ caches: caches, fetchImpl: async () => served(viewer, 'live') })
                .handleStatic(fakeRequest({ url: 'https://prks.example' + viewer }), (p) => kept.push(p));
            assertEq('PDF viewer: online with ' + fault, await res.text(), 'live');
            await Promise.all(kept);
        }
        const denied = { open: () => Promise.reject(new Error('denied')) };
        const live = async () => new Response('part', { status: 206, headers: { 'Content-Type': 'application/pdf' } });
        const rangeRequest = fakeRequest({ url: 'https://prks.example' + pdfPath, headers: { range: 'bytes=0-3' } });
        const ranged = await sw.createHandlers({ caches: denied, pdfCacheName: scopedPdfCacheName, fetchImpl: live })
            .handlePdfRequest(rangeRequest, pdfPath, '');
        assertEq('range: online with a cache that will not open', ranged.status, 206);
        const down = sw.createHandlers({ caches: denied, pdfCacheName: scopedPdfCacheName, fetchImpl: () => Promise.reject(new Error('offline')) });
        assertEq('offline without a cache, a navigation is 503', (await down.handleNavigation(fakeRequest({ mode: 'navigate' }))).status, 503);
        assertEq('offline without a cache, a PDF is 503', (await down.handlePdfRequest(fakeRequest({}), pdfPath, '')).status, 503);
        assertEq('offline without a cache, a PDF range is 503', (await down.handlePdfRequest(rangeRequest, pdfPath, '')).status, 503);
        await assertRejectsOrThrows('offline without a cache, a static file fails as the network does', () =>
            down.handleStatic(fakeRequest({ url: 'https://prks.example/js/app.js' })));
    }

    /* ---- handleNavigation: network first, cached shell fallback, 503 if nothing cached ---- */
    {
        const cacheStorage = makeFakeCacheStorage();
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.resolve(new Response('<html>live</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
            },
        });
        const res = await handlers.handleNavigation(fakeRequest({ mode: 'navigate' }));
        assertEq('handleNavigation online returns live shell', await res.text(), '<html>live</html>');
        const shellCache = await cacheStorage.open(sw.PRKS_SW_SHELL_CACHE);
        assert('handleNavigation online caches shell under /', !!(await shellCache.match('/')));
    }
    {
        const cacheStorage = makeFakeCacheStorage();
        const shellCache = await cacheStorage.open(sw.PRKS_SW_SHELL_CACHE);
        await shellCache.put('/', new Response('<html>cached-shell</html>', { status: 200 }));
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.reject(new Error('offline'));
            },
        });
        const res = await handlers.handleNavigation(fakeRequest({ mode: 'navigate' }));
        assertEq('handleNavigation offline falls back to cached shell', await res.text(), '<html>cached-shell</html>');
    }
    {
        const cacheStorage = makeFakeCacheStorage();
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.reject(new Error('offline'));
            },
        });
        const res = await handlers.handleNavigation(fakeRequest({ mode: 'navigate' }));
        assertEq('handleNavigation offline with no cached shell returns 503', res.status, 503);
    }

    /* Regression: a successful API navigation or non-HTML shell response cannot
     * overwrite the real app shell. This must also hold on offline fallback. */
    {
        for (const [url, contentType] of [
            ['https://prks.example/api/app-settings', 'application/json'],
            ['https://prks.example/', 'application/json'],
            ['https://prks.example/index.html', 'text/plain'],
            ['https://prks.example/other-route', 'text/html'],
        ]) {
            const caches = makeFakeCacheStorage();
            const shell = await caches.open(sw.PRKS_SW_SHELL_CACHE);
            await shell.put('/', new Response('<html>good</html>', { headers: { 'Content-Type': 'text/html' } }));
            const handlers = sw.createHandlers({
                caches: caches,
                fetchImpl: () => Promise.resolve(new Response('poison', { headers: { 'Content-Type': contentType } })),
            });
            await handlers.handleNavigation(fakeRequest({ url: url, mode: 'navigate' }));
            const offline = sw.createHandlers({ caches: caches, fetchImpl: () => Promise.reject(new Error('offline')) });
            const recovered = await offline.handleNavigation(fakeRequest({ mode: 'navigate' }));
            assertEq('non-shell response does not poison offline launch: ' + url + ' ' + contentType,
                await recovered.text(), '<html>good</html>');
        }
    }

    /* A first run's setup page (#612) is served at '/' but never becomes the offline shell. */
    {
        const caches = makeFakeCacheStorage();
        const shell = await caches.open(sw.PRKS_SW_SHELL_CACHE);
        await shell.put('/', new Response('<html>good</html>', { headers: { 'Content-Type': 'text/html' } }));
        const handlers = sw.createHandlers({
            caches: caches,
            fetchImpl: () => Promise.resolve(new Response('<html>setup</html>', {
                headers: { 'Content-Type': 'text/html', 'X-PRKS-Shell': 'setup' },
            })),
        });
        await handlers.handleNavigation(fakeRequest({ url: 'https://prks.example/', mode: 'navigate' }));
        const offline = sw.createHandlers({ caches: caches, fetchImpl: () => Promise.reject(new Error('offline')) });
        const recovered = await offline.handleNavigation(fakeRequest({ mode: 'navigate' }));
        assertEq('the setup page does not replace the offline shell', await recovered.text(), '<html>good</html>');
    }

    /* ---- saved note figures: cached per scope; thumbnails never ---- */
    {
        const fig = '/api/remote-images?url=' + encodeURIComponent('https://figures.example/a.png') + '&figure=1';
        const thumb = '/api/remote-images?url=' + encodeURIComponent('https://img.example/t.jpg');
        assertEq('a note figure is a remote-figure request',
            sw.isRemoteFigureRequest('/api/remote-images', fig.slice(fig.indexOf('?'))), true);
        assertEq('a Work thumbnail is not',
            sw.isRemoteFigureRequest('/api/remote-images', thumb.slice(thumb.indexOf('?'))), false);
        assertEq('figure must be exactly 1',
            sw.isRemoteFigureRequest('/api/remote-images', '?url=x&figure=1&figure=1'), false);
        assertEq('another path is not', sw.isRemoteFigureRequest('/api/remote-imagesx', '?url=x&figure=1'), false);

        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        const body = Buffer.from('WEBP-FIGURE');
        const respond = (status, headers) => () => Promise.resolve(new Response(status === 200 ? body : null,
            { status: status, headers: Object.assign({ 'Content-Type': 'image/webp' }, headers || {}) }));
        const cacheStorage = makeFakeCacheStorage();
        const req = fakeRequest({ url: 'https://prks.example' + fig });
        const online = (fetchImpl, confirm) => sw.createHandlers({
            pdfCacheName: scopedPdfCacheName, caches: cacheStorage, fetchImpl: fetchImpl,
            confirmScope: confirm || sessionConfirmed,
        });
        await online(respond(200, {})).handleRemoteFigureRequest(req, fig, '');
        await settle();
        const cache = await cacheStorage.open(PDF_CACHE);
        assert('an uncached copy (no ETag) is never stored', !(await cache.match(fig)));
        await online(respond(200, { ETag: '"abc"' }), () => Promise.resolve(false)).handleRemoteFigureRequest(req, fig, '');
        await settle();
        assert('a copy is not stored when the session is no longer the scope', !(await cache.match(fig)));
        await online(respond(200, { ETag: '"abc"' })).handleRemoteFigureRequest(req, fig, '');
        await settle();
        assert('a saved copy is stored in the scoped cache', !!(await cache.match(fig)));
        const offline = sw.createHandlers({ pdfCacheName: scopedPdfCacheName, caches: cacheStorage,
            fetchImpl: () => Promise.reject(new Error('offline')) });
        const served = await offline.handleRemoteFigureRequest(req, fig, '');
        assert('offline, the stored figure is served', Buffer.from(await served.arrayBuffer()).equals(body));
        const missing = await offline.handleRemoteFigureRequest(req, fig + 'x', '');
        assertEq('offline, a figure never stored is 503', missing.status, 503);
        await online(respond(404)).handleRemoteFigureRequest(req, fig, '');
        await settle();
        assert('a 404 drops the stored figure', !(await cache.match(fig)));
        await online(respond(200, { ETag: '"abc"' })).handleRemoteFigureRequest(req, fig, '');
        await settle();
        const kept = [];
        await online(respond(200, { ETag: '"abc"' })).handleRemoteFigureRequest(req, fig, '', (p) => kept.push(p));
        assertEq('the cache write is handed to waitUntil', kept.length, 1);
        await Promise.all(kept);
        const gateway = await online(respond(504)).handleRemoteFigureRequest(req, fig, '');
        assert('a 504 serves the stored figure', Buffer.from(await gateway.arrayBuffer()).equals(body));
        const gatewayMiss = await online(respond(502)).handleRemoteFigureRequest(req, fig + 'y', '');
        assertEq('a 502 with nothing stored passes through', gatewayMiss.status, 502);
        {
            // A 200 whose session checks are still running, then a 404 for the same key:
            // the older 200 must not put its copy back.
            const raceStorage = makeFakeCacheStorage();
            let releaseA;
            const slow = new Promise((resolve) => { releaseA = resolve; });
            let calls = 0;
            const racing = sw.createHandlers({
                pdfCacheName: scopedPdfCacheName, caches: raceStorage,
                fetchImpl: () => { calls += 1; return calls === 1 ? respond(200, { ETag: '"a"' })() : respond(404)(); },
                confirmScope: () => (calls === 1 ? slow : Promise.resolve(true)),
            });
            const kept = [];
            await racing.handleRemoteFigureRequest(req, fig, '', (p) => kept.push(p));
            await racing.handleRemoteFigureRequest(req, fig, '', (p) => kept.push(p));
            releaseA(true);
            await Promise.all(kept);
            const raceCache = await raceStorage.open(PDF_CACHE);
            assert('a 404 after a pending older 200 leaves the figure absent', !(await raceCache.match(fig)));
        }
        {
            // A's network 200 is held; B (started later) gets a 404 and deletes; then A
            // arrives. A's older answer must not put its copy back.
            const raceStorage = makeFakeCacheStorage();
            const seed = await raceStorage.open(PDF_CACHE);
            await seed.put(fig, new Response(body, { status: 200 }));
            let releaseA;
            const heldA = new Promise((resolve) => { releaseA = resolve; });
            let calls = 0;
            const racing = sw.createHandlers({
                pdfCacheName: scopedPdfCacheName, caches: raceStorage, confirmScope: sessionConfirmed,
                fetchImpl: () => {
                    calls += 1;
                    return calls === 1 ? heldA.then(() => respond(200, { ETag: '"old"' })()) : respond(404)();
                },
            });
            const kept = [];
            const a = racing.handleRemoteFigureRequest(req, fig, '', (p) => kept.push(p));
            await settle();
            await racing.handleRemoteFigureRequest(req, fig, '', (p) => kept.push(p));
            await Promise.all(kept);
            releaseA();
            await a;
            await Promise.all(kept);
            await settle();
            assert('an older 200 arriving after a newer 404 leaves the figure absent', !(await seed.match(fig)));
        }
        {
            const failing = sw.createHandlers({
                pdfCacheName: scopedPdfCacheName,
                caches: { open: () => Promise.reject(new Error('quota')) },
                fetchImpl: respond(200, { ETag: '"q"' }),
            });
            const res = await failing.handleRemoteFigureRequest(req, fig, '');
            assertEq('a cache that will not open still loads the figure from the network', res.status, 200);
        }
        const unscoped = sw.createHandlers({ caches: cacheStorage, fetchImpl: () => Promise.reject(new Error('offline')) });
        assertEq('without a scope, offline is 503', (await unscoped.handleRemoteFigureRequest(req, fig, '')).status, 503);
    }

    /* ---- handlePdfRequest: whole-file caching + offline Range slicing ---- */
    {
        const cacheStorage = makeFakeCacheStorage();
        const pdfBody = Buffer.from('PDF-WHOLE-FILE-CONTENT-0123456789');
        let networkCalls = 0;
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                networkCalls += 1;
                return Promise.resolve(
                    new Response(pdfBody, { status: 200, headers: { 'Content-Type': 'application/pdf' } })
                );
            },
        });
        // The cache key is the versioned content URL (#1427).
        const pathname = '/api/assets/AS-abc123-pdf/content?v=0123456789abcdef';
        const wholeReq = fakeRequest({ url: 'https://prks.example' + pathname });
        const res1 = await handlers.handlePdfRequest(wholeReq, pathname);
        const buf1 = Buffer.from(await res1.arrayBuffer());
        assert('handlePdfRequest online whole-file returns full body', buf1.equals(pdfBody));

        const pdfCache = await cacheStorage.open(PDF_CACHE);
        assert('handlePdfRequest online whole-file populated pdf cache', !!(await pdfCache.match(pathname)));

        // Now simulate a Range request while online: the live network wins, and a Range
        // response must never be written into the whole-file cache slot.
        const beforeRangeCached = await (await pdfCache.match(pathname)).clone().arrayBuffer();
        const rangeReqOnline = fakeRequest({ url: 'https://prks.example' + pathname, headers: { range: 'bytes=0-3' } });
        await handlers.handlePdfRequest(rangeReqOnline, pathname);
        const afterRangeCached = await (await pdfCache.match(pathname)).clone().arrayBuffer();
        assertEq(
            'handlePdfRequest online range request never overwrites whole-file cache entry',
            Buffer.from(afterRangeCached).equals(Buffer.from(beforeRangeCached)),
            true
        );

        // Offline whole-file request: served straight from the whole-file cache.
        const offlineHandlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.reject(new Error('offline'));
            },
        });
        const res2 = await offlineHandlers.handlePdfRequest(wholeReq, pathname);
        const buf2 = Buffer.from(await res2.arrayBuffer());
        assert('handlePdfRequest offline whole-file serves cached body', buf2.equals(pdfBody));

        // Replaced bytes are a new version: the old version's entry is never served for it.
        const replaced = '/api/assets/AS-abc123-pdf/content?v=fedcba9876543210';
        const resReplaced = await offlineHandlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + replaced }), replaced);
        assertEq('handlePdfRequest offline never serves another version', resReplaced.status, 503);

        // Offline Range request: synthesized 206 sliced from the cached whole file.
        const rangeReqOffline = fakeRequest({ url: 'https://prks.example' + pathname, headers: { range: 'bytes=4-7' } });
        const res3 = await offlineHandlers.handlePdfRequest(rangeReqOffline, pathname);
        assertEq('handlePdfRequest offline range response status is 206', res3.status, 206);
        assertEq(
            'handlePdfRequest offline range response content-range header',
            res3.headers.get('content-range'),
            'bytes 4-7/' + pdfBody.length
        );
        const sliceBuf = Buffer.from(await res3.arrayBuffer());
        assert('handlePdfRequest offline range slice matches source bytes', sliceBuf.equals(pdfBody.slice(4, 8)));

        const unsatisfiable = await offlineHandlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + pathname, headers: { range: 'bytes=' + pdfBody.length + '-' } }), pathname);
        assertEq('handlePdfRequest offline unsatisfiable range is 416', unsatisfiable.status, 416);
        assertEq('handlePdfRequest offline 416 names the size', unsatisfiable.headers.get('content-range'), 'bytes */' + pdfBody.length);
        const ignored = await offlineHandlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + pathname, headers: { range: 'bytes=0-1,4-5' } }), pathname);
        assertEq('handlePdfRequest offline multi-range answers the whole file', ignored.status, 200);
        assert('handlePdfRequest offline whole answer is the cached bytes', Buffer.from(await ignored.arrayBuffer()).equals(pdfBody));

        assertEq('handlePdfRequest online network called exactly for whole-file + online range', networkCalls, 2);
    }
    {
        // Offline with nothing cached at all: explicit unavailable response, never a fake success.
        const cacheStorage = makeFakeCacheStorage();
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.reject(new Error('offline'));
            },
        });
        const pathname = '/api/assets/AS-never-opened-pdf/content';
        const res = await handlers.handlePdfRequest(fakeRequest({ url: 'https://prks.example' + pathname }), pathname);
        assertEq('handlePdfRequest offline uncached pdf returns 503', res.status, 503);
    }
    {
        // A Range (partial) network response must never be written into the whole-file slot,
        // even the very first time the PDF is requested online.
        const cacheStorage = makeFakeCacheStorage();
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.resolve(
                    new Response(Buffer.from('partial'), {
                        status: 206,
                        headers: { 'Content-Range': 'bytes 0-6/100' },
                    })
                );
            },
        });
        const pathname = '/api/assets/AS-ranged-first-pdf/content';
        await handlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + pathname, headers: { range: 'bytes=0-6' } }),
            pathname
        );
        const pdfCache = await cacheStorage.open(PDF_CACHE);
        assert('range-only first response never seeds the whole-file pdf cache', !(await pdfCache.match(pathname)));
    }
    {
        // A whole-file GET that started before the post-save install must not
        // commit its pre-edit body after that install.
        const cacheStorage = makeFakeCacheStorage();
        const pathname = '/api/assets/AS-race-inflight-pdf/content';
        let releaseFetch;
        const fetchGate = new Promise(function (resolve) { releaseFetch = resolve; });
        let fetchStarted;
        const inFlight = new Promise(function (resolve) { fetchStarted = resolve; });
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                fetchStarted();
                return fetchGate.then(function () {
                    return new Response(Buffer.from('OLD-BYTES'), {
                        status: 200,
                        headers: { 'Content-Type': 'application/pdf' },
                    });
                });
            },
        });
        const pending = handlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + pathname }),
            pathname
        );
        await inFlight;
        const pdfCache = await cacheStorage.open(PDF_CACHE);
        const installed = await sw.installAuthoritativeWholeFilePdf(
            pdfCache,
            pathname,
            Buffer.from('NEW-BYTES'),
            PDF_CACHE
        );
        assert('authoritative install during in-flight GET commits', installed === true);
        releaseFetch();
        await pending;
        // The answer goes to the page before its write is queued.
        await new Promise(setImmediate);
        await sw.settleWholeFilePdfWrites(pathname, PDF_CACHE);
        const cached = Buffer.from(await (await pdfCache.match(pathname)).arrayBuffer());
        assert(
            'stale in-flight whole-file GET does not overwrite post-save bytes',
            cached.equals(Buffer.from('NEW-BYTES'))
        );
        assertEq(
            'post-save install advanced the per-path generation',
            sw.wholeFilePdfGeneration(pathname, PDF_CACHE) > 0,
            true
        );
    }
    {
        // Each account has its own PDF cache. An install into account B's
        // cache at the same path must not cancel account A's in-flight
        // whole-file write, or A cannot reopen that PDF offline.
        const cacheStorage = makeFakeCacheStorage();
        const pathname = '/api/assets/AS-race-other-account-pdf/content';
        const otherCache = sw.PRKS_SW_PDF_CACHE_BASE + ':I1.L1.U2';
        let releaseFetch;
        const fetchGate = new Promise(function (resolve) { releaseFetch = resolve; });
        let fetchStarted;
        const inFlight = new Promise(function (resolve) { fetchStarted = resolve; });
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                fetchStarted();
                return fetchGate.then(function () {
                    return new Response(Buffer.from('A-BYTES'), {
                        status: 200,
                        headers: { 'Content-Type': 'application/pdf' },
                    });
                });
            },
        });
        const pending = handlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + pathname }),
            pathname
        );
        await inFlight;
        const bCache = await cacheStorage.open(otherCache);
        const installed = await sw.installAuthoritativeWholeFilePdf(
            bCache, pathname, Buffer.from('B-BYTES'), otherCache
        );
        assert('install into another account cache commits', installed === true);
        releaseFetch();
        await pending;
        await sw.settleWholeFilePdfWrites(pathname, PDF_CACHE);
        const aCache = await cacheStorage.open(PDF_CACHE);
        const aCached = await aCache.match(pathname);
        assert('another account install does not cancel this account whole-file write', !!aCached);
        assert('this account cache holds its own bytes',
            !!aCached && Buffer.from(await aCached.arrayBuffer()).equals(Buffer.from('A-BYTES')));
        const bCached = Buffer.from(await (await bCache.match(pathname)).arrayBuffer());
        assert('the other account cache keeps its installed bytes', bCached.equals(Buffer.from('B-BYTES')));
        assertEq('generations are counted per cache',
            [sw.wholeFilePdfGeneration(pathname, PDF_CACHE), sw.wholeFilePdfGeneration(pathname, otherCache)],
            [0, 1]);
    }
    {
        // A network put already queued on the path still loses to a later
        // authoritative install: the chain runs the install after it and
        // advances the generation first.
        const cacheStorage = makeFakeCacheStorage();
        const pathname = '/api/assets/AS-race-queued-pdf/content';
        let releasePut;
        const putGate = new Promise(function (resolve) { releasePut = resolve; });
        let puts = 0;
        const realOpen = cacheStorage.open.bind(cacheStorage);
        cacheStorage.open = async function (name) {
            const cache = await realOpen(name);
            if (!cache._raceWrapped) {
                const orig = cache.put.bind(cache);
                cache.put = async function (key, response) {
                    puts += 1;
                    if (puts === 1) await putGate;
                    return orig(key, response);
                };
                cache._raceWrapped = true;
            }
            return cache;
        };
        const handlers = sw.createHandlers({
            pdfCacheName: scopedPdfCacheName,
            caches: cacheStorage,
            fetchImpl: function () {
                return Promise.resolve(new Response(Buffer.from('OLD-QUEUED'), {
                    status: 200,
                    headers: { 'Content-Type': 'application/pdf' },
                }));
            },
        });
        const pending = handlers.handlePdfRequest(
            fakeRequest({ url: 'https://prks.example' + pathname }),
            pathname
        );
        await pending;
        const pdfCache = await cacheStorage.open(PDF_CACHE);
        const installPromise = sw.installAuthoritativeWholeFilePdf(
            pdfCache,
            pathname,
            Buffer.from('NEW-QUEUED'),
            PDF_CACHE
        );
        releasePut();
        assert('queued network put then install still commits', (await installPromise) === true);
        await sw.settleWholeFilePdfWrites(pathname, PDF_CACHE);
        const cached = Buffer.from(await (await pdfCache.match(pathname)).arrayBuffer());
        assert(
            'authoritative install replaces a whole-file put that was already queued',
            cached.equals(Buffer.from('NEW-QUEUED'))
        );
    }
    {
        const cacheStorage = makeFakeCacheStorage();
        const pathname = '/api/assets/AS-message-install-pdf/content';
        const ok = await sw.handlePdfCacheMessage({
            type: sw.PDF_CACHE_INSTALL_MESSAGE,
            pathname: pathname,
            cacheName: PDF_CACHE,
            buffer: Buffer.from('FROM-MESSAGE'),
        }, cacheStorage, scopedPdfCacheName, '', sessionConfirmed);
        assert('pdf cache install message stores the posted bytes', ok === true);
        const pdfCache = await cacheStorage.open(PDF_CACHE);
        const cached = Buffer.from(await (await pdfCache.match(pathname)).arrayBuffer());
        assert('pdf cache install message body matches', cached.equals(Buffer.from('FROM-MESSAGE')));
        assert('unrelated worker message is ignored', sw.handlePdfCacheMessage({ type: 'other' }, cacheStorage, scopedPdfCacheName) === null);
        const rejected = await sw.handlePdfCacheMessage({
            type: sw.PDF_CACHE_INSTALL_MESSAGE,
            pathname: '/api/works/not-a-pdf',
            cacheName: PDF_CACHE,
            buffer: Buffer.from('NOPE'),
        }, cacheStorage, scopedPdfCacheName, '', sessionConfirmed);
        assert('pdf cache install message rejects a non-pdf path', rejected === false);
    }
    {
        // The page used to treat a 2s acknowledgement timeout as a failed
        // cache write. A put that finishes after that must still be 'ok',
        // and that 'ok' must not become "PDF cache update failed".
        const pageApi = require(path.join(rootDir, 'frontend/js/pdf-cache-install.js'));
        assert('page install helper loads as a module', typeof pageApi.prksPostPdfCacheInstall === 'function');
        assertEq('install ack timeout is the communication-loss bound', pageApi.PDF_CACHE_INSTALL_ACK_TIMEOUT_MS, 120000);

        function delayPut(cacheStorage, ms) {
            const realOpen = cacheStorage.open.bind(cacheStorage);
            cacheStorage.open = async function (name) {
                const cache = await realOpen(name);
                if (!cache._delayWrapped) {
                    const orig = cache.put.bind(cache);
                    cache.put = function (key, response) {
                        return new Promise(function (resolve, reject) {
                            setTimeout(function () {
                                Promise.resolve(orig(key, response)).then(resolve, reject);
                            }, ms);
                        });
                    };
                    cache._delayWrapped = true;
                }
                return cache;
            };
            return cacheStorage;
        }

        function controllerDeliveringTo(cachesApi, reply) {
            const seen = { transferIncludesBuffer: false, detached: false };
            const controller = {
                postMessage: function (data, transfer) {
                    const pagePort = (transfer || []).filter(function (item) {
                        return item && typeof item.postMessage === 'function';
                    })[0];
                    seen.transferIncludesBuffer = (transfer || []).indexOf(data.buffer) !== -1;
                    const bridge = new MessageChannel();
                    bridge.port1.onmessage = function (event) {
                        if (!reply) return;
                        Promise.resolve(sw.handlePdfCacheMessage(event.data, cachesApi, scopedPdfCacheName, '', sessionConfirmed)).then(function (ok) {
                            pagePort.postMessage({ ok: !!ok });
                        }, function () {
                            pagePort.postMessage({ ok: false });
                        });
                    };
                    bridge.port2.postMessage({
                        type: data.type,
                        pathname: data.pathname,
                        cacheName: data.cacheName,
                        buffer: data.buffer,
                    }, [data.buffer]);
                    seen.detached = data.buffer.byteLength === 0;
                },
            };
            return { controller: controller, seen: seen };
        }

        const slowStorage = delayPut(makeFakeCacheStorage(), 2500);
        const pathname = '/api/assets/AS-slow-install-pdf/content';
        const payload = Buffer.from('SLOW-BUT-STORED');
        const body = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        const slow = controllerDeliveringTo(slowStorage, true);
        const started = Date.now();
        const outcome = await pageApi.prksPostPdfCacheInstall(slow.controller, pathname, body, { cacheName: PDF_CACHE });
        const elapsed = Date.now() - started;
        assert('slow install transfers the already-copied buffer', slow.seen.transferIncludesBuffer && slow.seen.detached);
        assert('slow install past the old 2s timeout is acknowledged', outcome === 'ok' && elapsed >= 2000, 'outcome=' + outcome + ' elapsed=' + elapsed);
        let materializationFailure = '';
        try {
            const cached = pageApi.prksPdfCacheInstallOutcome(outcome);
            if (!cached) materializationFailure = 'PDF cache update failed';
        } catch (err) {
            materializationFailure = err && err.message ? err.message : 'threw';
        }
        assert('slow successful install is not a materialization failure', materializationFailure === '');
        const pdfCache = await slowStorage.open(PDF_CACHE);
        const cachedBytes = Buffer.from(await (await pdfCache.match(pathname)).arrayBuffer());
        assert('slow install stores the transferred bytes', cachedBytes.equals(payload));

        const silent = controllerDeliveringTo(makeFakeCacheStorage(), false);
        const lostBody = new ArrayBuffer(8);
        const lost = await pageApi.prksPostPdfCacheInstall(silent.controller, pathname, lostBody, { timeoutMs: 40, cacheName: PDF_CACHE });
        assert('communication loss is unacknowledged, not a put rejection', lost === 'unacknowledged');
        let lostMessage = '';
        try {
            pageApi.prksPdfCacheInstallOutcome(lost);
        } catch (err) {
            lostMessage = err && err.message ? err.message : '';
        }
        assert(
            'unacknowledged install is distinct from PDF cache update failed',
            lostMessage === 'PDF cache install unacknowledged'
        );

        const rejectedBody = new ArrayBuffer(4);
        const rejecting = controllerDeliveringTo(makeFakeCacheStorage(), true);
        const rejectedOutcome = await pageApi.prksPostPdfCacheInstall(
            rejecting.controller,
            '/api/works/not-a-pdf',
            rejectedBody
        );
        assert('worker put rejection stays rejected', rejectedOutcome === 'rejected');
        assert('worker put rejection maps to a failed cache write', pageApi.prksPdfCacheInstallOutcome(rejectedOutcome) === false);
    }

    // The source shell loads app.js directly; the packaged shell loads it
    // inside its required body bundle. Exercise the live boot-script contract
    // in both modes rather than hard-coding the unbundled source path.
    const requiredBootScript = sw.PRKS_SW_STATIC_PRECACHE_PATHS.includes(
        '/js/prks-classic-body.bundle.js'
    ) ? '/js/prks-classic-body.bundle.js' : '/js/app.js';
    assert('bootstrap script is required at install', sw.PRKS_SW_STATIC_PRECACHE_PATHS.includes(requiredBootScript));

    /* ---- performInstall(): required-asset failure fails the whole install,
     * decorative optional-asset failure never blocks it (AGENTS.md "Make
     * shell precache success meaningful"). Writes go into the *staging*
     * caches only -- never the live SHELL_CACHE/STATIC_CACHE names -- so a
     * concurrently-active old worker's cache is never touched by install;
     * see the "failed installs cannot poison the active cache" block below
     * for performActivate()'s promotion step. ---- */
    {
        // Happy path: every required and optional asset fetches fine ->
        // performInstall() resolves and every path lands in the staging cache.
        const cacheStorage = makeFakeCacheStorage();
        const fetched = [];
        await sw.performInstall(cacheStorage, function (path) {
            fetched.push(path);
            return Promise.resolve(served(path, 'body:' + path));
        });
        const shellStaging = await cacheStorage.open(sw.PRKS_SW_SHELL_STAGING_CACHE);
        const staticStaging = await cacheStorage.open(sw.PRKS_SW_STATIC_STAGING_CACHE);
        let allShellCached = true;
        for (const p of sw.PRKS_SW_SHELL_PRECACHE_PATHS) {
            if (!(await shellStaging.match(p))) allShellCached = false;
        }
        assert('performInstall happy path stages every shell path', allShellCached);
        let allStaticCached = true;
        for (const p of sw.PRKS_SW_STATIC_PRECACHE_PATHS) {
            if (!(await staticStaging.match(p))) allStaticCached = false;
        }
        assert('performInstall happy path stages every static path (required + optional)', allStaticCached);
        const shellLive = await cacheStorage.open(sw.PRKS_SW_SHELL_CACHE);
        const staticLive = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        assertEq('performInstall alone never writes into the live shell cache', (await shellLive.keys()).length, 0);
        assertEq('performInstall alone never writes into the live static cache', (await staticLive.keys()).length, 0);
    }
    await assertRejectsOrThrows(
        'performInstall rejects when a required (non-optional) static asset fetch fails',
        async function () {
            const cacheStorage = makeFakeCacheStorage();
            const optional = sw.PRKS_SW_STATIC_PRECACHE_OPTIONAL_PATHS;
            await sw.performInstall(cacheStorage, function (path) {
                if (path === requiredBootScript) return Promise.reject(new Error('network down'));
                return Promise.resolve(served(path, 'body:' + path));
            });
        }
    );
    await assertRejectsOrThrows(
        'performInstall rejects when a required static asset responds non-ok',
        async function () {
            const cacheStorage = makeFakeCacheStorage();
            await sw.performInstall(cacheStorage, function (path) {
                if (path === '/css/style.css') return Promise.resolve(new Response('nope', { status: 404 }));
                return Promise.resolve(served(path, 'body:' + path));
            });
        }
    );
    for (const wrong of ['/css/style.css', requiredBootScript, '/index.html']) {
        const cacheStorage = makeFakeCacheStorage();
        const live = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        await live.put(wrong, new Response('good'));
        await assertRejectsOrThrows('performInstall rejects another kind of file at ' + wrong, async function () {
            await sw.performInstall(cacheStorage, function (path) {
                const type = path === '/index.html' ? 'application/json' : 'text/html';
                return Promise.resolve(served(path, 'body:' + path, path === wrong ? { 'Content-Type': type } : {}));
            });
        });
        assertEq('the refused install leaves the live copy of ' + wrong, await (await live.match(wrong)).text(), 'good');
    }
    await assertRejectsOrThrows('performInstall rejects when a shell navigation path fetch fails', async function () {
        const cacheStorage = makeFakeCacheStorage();
        await sw.performInstall(cacheStorage, function (path) {
            if (path === '/index.html') return Promise.reject(new Error('network down'));
            return Promise.resolve(served(path, 'body:' + path));
        });
    });
    await assertRejectsOrThrows('performInstall rejects a setup page served in place of the shell (#612)', async function () {
        const cacheStorage = makeFakeCacheStorage();
        await sw.performInstall(cacheStorage, function (path) {
            const headers = path === '/' || path === '/index.html' ? { 'X-PRKS-Shell': 'setup' } : {};
            return Promise.resolve(served(path, 'body:' + path, headers));
        });
    });
    for (const setupPath of ['/', '/index.html']) {
        // Mid-handoff, one shell URL may still answer with the setup page.
        await assertRejectsOrThrows(
            'performInstall rejects when only ' + setupPath + ' is the setup page (#612)',
            async function () {
                const cacheStorage = makeFakeCacheStorage();
                await sw.performInstall(cacheStorage, function (path) {
                    const headers = path === setupPath ? { 'X-PRKS-Shell': 'setup' } : {};
                    return Promise.resolve(served(path, 'body:' + path, headers));
                });
            }
        );
    }
    {
        // The inverse: a failing *optional* decorative asset (manifest/icon)
        // must never fail the install, and every required asset still lands
        // in staging.
        const cacheStorage = makeFakeCacheStorage();
        const optionalSet = new Set(sw.PRKS_SW_STATIC_PRECACHE_OPTIONAL_PATHS);
        await sw.performInstall(cacheStorage, function (path) {
            if (optionalSet.has(path)) return Promise.reject(new Error('icon missing'));
            return Promise.resolve(served(path, 'body:' + path));
        });
        const staticStaging = await cacheStorage.open(sw.PRKS_SW_STATIC_STAGING_CACHE);
        let allRequiredCached = true;
        for (const p of sw.PRKS_SW_STATIC_PRECACHE_PATHS) {
            if (optionalSet.has(p)) continue;
            if (!(await staticStaging.match(p))) allRequiredCached = false;
        }
        assert('performInstall tolerates a failing optional asset and still stages every required one', allRequiredCached);
        let noOptionalCached = true;
        for (const p of optionalSet) {
            if (await staticStaging.match(p)) noOptionalCached = false;
        }
        assert('performInstall never stages a failing optional asset', noOptionalCached);
    }

    /* ---- performActivate(): promotes staging -> live and retires stale
     * caches (AGENTS.md "Make failed SW installs unable to poison the
     * active shell cache") ---- */
    {
        const cacheStorage = makeFakeCacheStorage();
        await sw.performInstall(cacheStorage, function (path) {
            return Promise.resolve(served(path, 'body:' + path));
        });
        await sw.performActivate(cacheStorage);
        const shellLive = await cacheStorage.open(sw.PRKS_SW_SHELL_CACHE);
        const staticLive = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        let allShellPromoted = true;
        for (const p of sw.PRKS_SW_SHELL_PRECACHE_PATHS) {
            if (!(await shellLive.match(p))) allShellPromoted = false;
        }
        assert('performActivate promotes every staged shell path into the live cache', allShellPromoted);
        let allStaticPromoted = true;
        for (const p of sw.PRKS_SW_STATIC_PRECACHE_PATHS) {
            if (!(await staticLive.match(p))) allStaticPromoted = false;
        }
        assert('performActivate promotes every staged static path into the live cache', allStaticPromoted);
        assertEq(
            'performActivate deletes the shell staging cache afterward',
            cacheStorage._stores.has(sw.PRKS_SW_SHELL_STAGING_CACHE),
            false
        );
        assertEq(
            'performActivate deletes the static staging cache afterward',
            cacheStorage._stores.has(sw.PRKS_SW_STATIC_STAGING_CACHE),
            false
        );
    }
    {
        // Old-versioned cache names (a real release version bump) are
        // retired once activation completes.
        const cacheStorage = makeFakeCacheStorage();
        await cacheStorage.open('prks-shell-v0');
        await cacheStorage.open('prks-static-v0');
        await sw.performInstall(cacheStorage, function (path) {
            return Promise.resolve(served(path, 'body:' + path));
        });
        await sw.performActivate(cacheStorage);
        assertEq('performActivate retires an old-versioned shell cache', cacheStorage._stores.has('prks-shell-v0'), false);
        assertEq('performActivate retires an old-versioned static cache', cacheStorage._stores.has('prks-static-v0'), false);
    }

    /* ---- SW rollback regression: a failed new-worker install must never
     * partially rewrite the cache an already-active old worker is serving
     * from (AGENTS.md "Make failed SW installs unable to poison the active
     * shell cache") ---- */
    {
        const cacheStorage = makeFakeCacheStorage();

        // Seed "old active" shell/static caches with identifiable old
        // contents, as if an earlier worker's successful install+activate
        // already ran.
        const shellLive = await cacheStorage.open(sw.PRKS_SW_SHELL_CACHE);
        const staticLive = await cacheStorage.open(sw.PRKS_SW_STATIC_CACHE);
        for (const p of sw.PRKS_SW_SHELL_PRECACHE_PATHS) {
            await shellLive.put(p, new Response('OLD:' + p, { status: 200 }));
        }
        for (const p of sw.PRKS_SW_STATIC_PRECACHE_PATHS) {
            await staticLive.put(p, new Response('OLD:' + p, { status: 200 }));
        }
        const snapshotBefore = {};
        for (const p of sw.PRKS_SW_SHELL_PRECACHE_PATHS.concat(sw.PRKS_SW_STATIC_PRECACHE_PATHS)) {
            const cache = sw.PRKS_SW_SHELL_PRECACHE_PATHS.indexOf(p) !== -1 ? shellLive : staticLive;
            snapshotBefore[p] = await (await cache.match(p)).text();
        }

        // Attempt installing a new revision: most required files succeed,
        // one required boot-script file fails.
        await assertRejectsOrThrows('rollback: new-worker install rejects on one failing required file', async function () {
            await sw.performInstall(cacheStorage, function (path) {
                if (path === requiredBootScript) return Promise.reject(new Error('network down'));
                return Promise.resolve(served(path, 'NEW:' + path));
            });
        });

        // Old cache entries must be byte-for-byte unchanged.
        let oldUnchanged = true;
        for (const p of sw.PRKS_SW_SHELL_PRECACHE_PATHS) {
            const got = await (await shellLive.match(p)).text();
            if (got !== snapshotBefore[p]) oldUnchanged = false;
        }
        for (const p of sw.PRKS_SW_STATIC_PRECACHE_PATHS) {
            const got = await (await staticLive.match(p)).text();
            if (got !== snapshotBefore[p]) oldUnchanged = false;
        }
        assert('rollback: old live cache entries are byte-for-byte unchanged after a failed install', oldUnchanged);

        // Partial new entries exist only in the staging cache, never live.
        const staticStagingAfterFailure = await cacheStorage.open(sw.PRKS_SW_STATIC_STAGING_CACHE);
        const someStagedEntry = await staticStagingAfterFailure.match('/css/style.css');
        assert('rollback: a successfully-fetched required path still lands in the staging cache', !!someStagedEntry);
        const liveStyleAfterFailure = await staticLive.match('/css/style.css');
        assertEq(
            'rollback: the live cache keeps its old content for a path the failed install also touched',
            liveStyleAfterFailure ? await liveStyleAfterFailure.text() : null,
            'OLD:/css/style.css'
        );

        // Now retry with a fully successful install + activate: the live
        // cache becomes complete with the new content, and staging is
        // cleaned up.
        await sw.performInstall(cacheStorage, function (path) {
            return Promise.resolve(served(path, 'NEW:' + path));
        });
        await sw.performActivate(cacheStorage);
        let liveComplete = true;
        for (const p of sw.PRKS_SW_SHELL_PRECACHE_PATHS.concat(sw.PRKS_SW_STATIC_PRECACHE_PATHS)) {
            const cache = sw.PRKS_SW_SHELL_PRECACHE_PATHS.indexOf(p) !== -1 ? shellLive : staticLive;
            const res = await cache.match(p);
            if (!res || (await res.text()) !== 'NEW:' + p) liveComplete = false;
        }
        assert('rollback: a subsequent successful install+activate makes the live cache complete with new content', liveComplete);
        assertEq(
            'rollback: staging caches are retired after the successful activate',
            cacheStorage._stores.has(sw.PRKS_SW_STATIC_STAGING_CACHE),
            false
        );
    }

    /* ---- a denied IndexedDB getter in the worker: PDF and figure reads still reach the server ---- */
    {
        const listeners = {};
        const fetched = [];
        const cacheStorage = makeFakeCacheStorage();
        const scope = {
            location: { origin: 'https://prks.example' },
            caches: cacheStorage,
            clients: { matchAll: function () { return Promise.resolve([{ id: 'page-1' }]); } },
            addEventListener: function (type, fn) { listeners[type] = fn; },
            fetch: function (input) {
                fetched.push(typeof input === 'string' ? input : input.url);
                return Promise.resolve(new Response('bytes', { status: 200 }));
            },
        };
        Object.defineProperty(scope, 'indexedDB', { get: function () { throw new Error('SecurityError'); } });
        sw.attachServiceWorkerListeners(scope);
        async function read(url) {
            let answer = null;
            listeners.fetch({
                request: fakeRequest({ url: url }),
                clientId: 'page-1',
                respondWith: function (p) { answer = p; },
                waitUntil: function () {},
            });
            assert('the worker answers ' + url, !!answer);
            return (await answer).status;
        }
        for (const [url, body] of [['https://prks.example/', 'live'], ['https://prks.example/js/app.js', 'live']]) {
            const real = scope.fetch;
            scope.fetch = async function () { return served(url, body); };
            const kept = [];
            let answer = null;
            listeners.fetch({ request: fakeRequest({ url: url }), clientId: 'page-1',
                respondWith: function (p) { answer = p; }, waitUntil: function (p) { kept.push(p); } });
            await answer;
            scope.fetch = real;
            assertEq('the fetch event stays alive for the write of ' + url, kept.length, 1);
        }
        const pdf = 'https://prks.example/api/assets/AS-abc/content?v=0a1b';
        const figure = 'https://prks.example/api/remote-images?url=https%3A%2F%2Fimg.example%2Fa.png&figure=1';
        function answers(request) {
            let answered = false;
            listeners.fetch({ request: fakeRequest(request), clientId: 'page-1', waitUntil: function () {},
                respondWith: function () { answered = true; } });
            return answered;
        }
        ['POST', 'PUT', 'PATCH', 'DELETE'].forEach(function (method) {
            assert('the worker leaves a ' + method + ' to the browser',
                !answers({ url: 'https://prks.example/js/app.js', method: method }) && !answers({ url: 'https://prks.example/', method: method }));
        });
        ['/api/works', '/api/works/W-1', '/api/search?q=a', '/api/session'].forEach(function (path) {
            assert('the worker leaves ' + path + ' to the browser', !answers({ url: 'https://prks.example' + path }));
        });
        assert('the figure URL is a note figure', sw.isRemoteFigureRequest('/api/remote-images', figure.slice(figure.indexOf('?'))));
        let bound = null;
        listeners.message({
            source: { id: 'page-1' },
            data: { type: sw.PRKS_SW_SCOPE_BIND_MESSAGE, key: 'k', epoch: 'e' },
            waitUntil: function (p) { bound = p; },
        });
        assert('a bind message with storage denied keeps the worker alive until it settles', !!bound);
        await bound;
        const realSetTimeout = global.setTimeout;
        const delays = [];
        global.setTimeout = function (fn, ms) {
            delays.push(ms);
            return realSetTimeout(fn, ms);
        };
        try {
            assertEq('a managed PDF read reaches the server with storage denied', await read(pdf), 200);
            assertEq('a note-figure read reaches the server with storage denied', await read(figure), 200);
        } finally {
            global.setTimeout = realSetTimeout;
        }
        assertEq('no read waits for a binding that cannot be stored', delays.length, 0);
        assertEq('both reads went to the network', fetched.filter(function (u) { return u === pdf || u === figure; }).length, 2);
        assertEq('no scoped cache was opened', (await cacheStorage.keys()).filter(function (n) { return n.indexOf('prks-pdf') === 0; }).length, 0);
    }

    /* ---- a waiting worker asked again skips waiting again ---- */
    {
        const listeners = {};
        let skips = 0;
        const kept = [];
        const skipped = new Promise(function () {});
        sw.attachServiceWorkerListeners({
            addEventListener: function (type, fn) { listeners[type] = fn; },
            skipWaiting: function () { skips += 1; return skipped; },
        });
        listeners.message({ data: { type: sw.PRKS_SW_SKIP_WAITING_MESSAGE }, waitUntil: function (p) { kept.push(p); } });
        assertEq('skip-waiting message calls skipWaiting', skips, 1);
        assertEq('the worker stays alive until skipWaiting settles', kept.length === 1 && kept[0] === skipped, true);
        listeners.message({ data: { type: 'unrelated' }, waitUntil: function (p) { kept.push(p); } });
        assertEq('other messages do not skip waiting', skips, 1);
    }

    /* ---- app.js asks a waiting worker again, with backoff ---- */
    {
        const vm = require('vm');
        const appSrc = require('fs').readFileSync(path.join(rootDir, 'frontend/js/app.js'), 'utf8');
        const marker = 'function prksNudgeWaitingServiceWorker(';
        const at = appSrc.indexOf(marker);
        assert('app.js defines one nudge', at >= 0 && appSrc.indexOf(marker, at + 1) < 0);
        const end = appSrc.indexOf('\n}\n', at);
        const ctx = {};
        vm.createContext(ctx);
        vm.runInContext(appSrc.slice(at, end + 2), ctx);
        assertEq('app.js and sw.js name the same message',
            appSrc.indexOf("postMessage({ type: '" + sw.PRKS_SW_SKIP_WAITING_MESSAGE + "' })") > at, true);

        const timers = [];
        const schedule = function (fn, ms) { timers.push({ fn: fn, ms: ms }); };
        const posted = [];
        const waitingWorker = { postMessage: function (m) { posted.push(m.type); } };
        const handlers = {};
        const installing = {
            state: 'installing',
            addEventListener: function (type, fn) { handlers[type] = fn; },
        };
        const registration = {
            waiting: null,
            installing: installing,
            addEventListener: function (type, fn) { handlers[type] = fn; },
        };
        ctx.prksNudgeWaitingServiceWorker(registration, schedule);
        assertEq('nothing waits at registration', timers.length, 0);
        handlers.updatefound();
        installing.state = 'installed';
        registration.waiting = waitingWorker;
        handlers.statechange();
        handlers.statechange();
        assertEq('one watch per waiting worker', timers.length, 1);
        timers.shift().fn();
        assertEq('a worker still waiting is asked again', posted.length, 1);
        assertEq('and asked later, after a longer wait', timers[0].ms, 2000);
        registration.waiting = null;
        timers.shift().fn();
        assertEq('an activated worker is not asked', posted.length, 1);
        assertEq('and the watch ends', timers.length, 0);

        const early = {};
        const alreadyInstalling = {
            state: 'installing',
            addEventListener: function (type, fn) { early[type] = fn; },
        };
        const late = { waiting: null, installing: alreadyInstalling, addEventListener: function () {} };
        ctx.prksNudgeWaitingServiceWorker(late, schedule);
        alreadyInstalling.state = 'installed';
        late.waiting = waitingWorker;
        early.statechange();
        assertEq('a worker found before register() resolved is watched too', timers.length, 1);
        timers.length = 0;

        registration.waiting = waitingWorker;
        ctx.prksNudgeWaitingServiceWorker(registration, schedule);
        let rounds = 0;
        while (timers.length && rounds < 20) { timers.shift().fn(); rounds += 1; }
        assertEq('a worker that never activates is asked a bounded number of times', posted.length, 1 + 6);

        // A second update in the same page: B replaces A while A's last timer waits.
        timers.length = 0;
        const sent = [];
        const workerA = { postMessage: function () { sent.push('A'); } };
        const workerB = { postMessage: function () { sent.push('B'); } };
        const twice = {};
        let next = null;
        const repeat = { waiting: workerA, installing: null, addEventListener: function (type, fn) { twice[type] = fn; } };
        ctx.prksNudgeWaitingServiceWorker(repeat, schedule);
        for (let step = 0; step < 5; step += 1) timers.shift().fn();
        assertEq('A was asked five times', sent.join(''), 'AAAAA');
        next = { state: 'installing', addEventListener: function (type, fn) { next.onstate = fn; } };
        repeat.installing = next;
        twice.updatefound();
        repeat.waiting = workerB;
        next.state = 'installed';
        next.onstate();
        rounds = 0;
        while (timers.length && rounds < 20) { timers.shift().fn(); rounds += 1; }
        assertEq('B gets its own full sequence; the stale timer for A does nothing',
            sent.join(''), 'AAAAA' + 'BBBBBB');
    }

    /* ---- the worker keeps no domain data in IndexedDB: only the page writes the scope record ---- */
    const src = require('fs').readFileSync(path.join(rootDir, 'frontend/sw.source.js'), 'utf8');
    assertEq('sw.js opens only the scope database', src.split('idbFactory.open(').length - 1, 1);
    assert('sw.js never writes the scope record', !/objectStore\(SCOPE_POINTER_STORE\)\.(put|add|delete|clear)/.test(src));

    /* ---- app.js names the browser features it lacks to the shell ---- */
    {
        const vm = require('vm');
        const localStore = require(path.join(rootDir, 'frontend/js/local-store.js'));
        const appSrc = require('fs').readFileSync(path.join(rootDir, 'frontend/js/app.js'), 'utf8');
        const start = appSrc.indexOf('const __prksMissingBrowserFeatures');
        const load = appSrc.indexOf("window.addEventListener('load', () => {", start);
        assert('app.js probes the features once, on load', start >= 0 && load > start &&
            appSrc.indexOf("window.addEventListener('load'", load + 1) < 0);
        const code = appSrc.slice(start, appSrc.indexOf('\n});\n', load) + 4);

        function probeFactory(outcome) {
            const opened = [];
            const deleted = [];
            return {
                opened: opened,
                deleted: deleted,
                open: function (name) {
                    if (outcome === 'throws') throw new Error('SecurityError');
                    opened.push(name);
                    const request = {};
                    setTimeout(function () {
                        if (outcome === 'ok') {
                            request.result = { close: function () {} };
                            request.onsuccess();
                        } else {
                            request.onerror();
                        }
                    }, 0);
                    return request;
                },
                deleteDatabase: function (name) { deleted.push(name); },
            };
        }

        async function missing(options) {
            const notes = [];
            let onLoad = null;
            const stateListeners = [];
            const installing = {
                state: 'installing',
                addEventListener: function (type, fn) { if (type === 'statechange') stateListeners.push(fn); },
            };
            const registration = {
                active: options.install === 'update fails' ? { state: 'activated' } : null,
                installing: options.install ? installing : null,
                waiting: null,
            };
            const navigator = options.worker === 'absent' ? {} : {
                serviceWorker: {
                    register: function () {
                        if (options.worker === 'throws') throw new TypeError('register throws');
                        return options.worker === 'refused' ? Promise.reject(new Error('refused')) : Promise.resolve(registration);
                    },
                },
            };
            const ctx = {
                navigator: navigator,
                console: { warn: function () {} },
                prksNudgeWaitingServiceWorker: function () {},
                prksIndexedDBUsable: function () { return localStore.prksIndexedDBUsable(options.factory || null); },
                prksNoteShellChrome: function (patch) { notes.push(patch.missingFeatures); },
                window: {
                    isSecureContext: options.secure !== false,
                    addEventListener: function (type, fn) { if (type === 'load') onLoad = fn; },
                },
                setTimeout: setTimeout,
                Promise: Promise,
            };
            vm.createContext(ctx);
            vm.runInContext(code, ctx);
            onLoad();
            await new Promise(function (resolve) { setTimeout(resolve, 10); });
            if (options.install) {
                // The Install algorithm queues the redundant statechange before it clears
                // registration.installing; 'cleared first' covers the other order.
                installing.state = 'redundant';
                if (options.order === 'cleared first') registration.installing = null;
                if (options.order === 'replaced') registration.installing = { state: 'installing' };
                stateListeners.forEach(function (fn) { fn(); });
                if (options.order !== 'replaced') registration.installing = null;
            }
            return notes.length ? notes[notes.length - 1].join(',') : '';
        }

        const usable = probeFactory('ok');
        assertEq('a full browser names nothing', await missing({ worker: 'ok', factory: usable }), '');
        assertEq('the probe deletes its own database', usable.deleted.join(), usable.opened.join());
        assertEq('no service worker API', await missing({ worker: 'absent', factory: probeFactory('ok') }),
            'service-worker');
        assertEq('a page that is not secure names only that cause',
            await missing({ worker: 'absent', secure: false, factory: probeFactory('ok') }), 'secure-context');
        assertEq('a refused registration', await missing({ worker: 'refused', factory: probeFactory('ok') }),
            'service-worker');
        assertEq('a registration that throws at once', await missing({ worker: 'throws', factory: probeFactory('error') }),
            'indexeddb,service-worker');
        assertEq('no IndexedDB factory', await missing({ worker: 'ok' }), 'indexeddb');
        assertEq('IndexedDB that refuses to open', await missing({ worker: 'ok', factory: probeFactory('error') }),
            'indexeddb');
        assertEq('IndexedDB that throws on open', await missing({ worker: 'ok', factory: probeFactory('throws') }),
            'indexeddb');
        assertEq('both missing', await missing({ worker: 'absent', factory: probeFactory('error') }),
            'indexeddb,service-worker');
        assertEq('a first install that fails', await missing({ worker: 'ok', install: 'first fails', factory: probeFactory('ok') }),
            'service-worker');
        assertEq('a first install that fails, installing cleared first',
            await missing({ worker: 'ok', install: 'first fails', order: 'cleared first', factory: probeFactory('ok') }),
            'service-worker');
        assertEq('a failed first install with a newer one installing waits for that one',
            await missing({ worker: 'ok', install: 'first fails', order: 'replaced', factory: probeFactory('ok') }), '');
        assertEq('a failed update keeps the active worker',
            await missing({ worker: 'ok', install: 'update fails', factory: probeFactory('ok') }), '');

        Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true,
            get: function () { throw new Error('SecurityError'); },
        });
        try {
            assertEq('a denied indexedDB property counts as none', await localStore.prksIndexedDBUsable(), false);
        } finally {
            delete globalThis.indexedDB;
        }
    }

    if (failed) {
        console.log(failed + ' failed, ' + passed + ' passed');
        process.exit(1);
    }
    console.log('All ' + passed + ' service worker checks passed, 0 failed');
    process.exit(0);
}

run().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    console.log('1 failed, ' + passed + ' passed');
    process.exit(1);
});
