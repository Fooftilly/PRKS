// Run immediately to prevent theme flashing
(function() {
    const savedTheme = prksReadStoredTheme();
    if (savedTheme !== 'system') {
        document.documentElement.setAttribute('data-theme', savedTheme);
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
        const explicit = document.documentElement.getAttribute('data-theme');
        let dark = explicit === 'dark';
        if (explicit !== 'light' && explicit !== 'dark') {
            dark = typeof window.matchMedia === 'function'
                && window.matchMedia('(prefers-color-scheme: dark)').matches;
        }
        meta.setAttribute('content', dark ? '#818cf8' : '#6d6cf7');
    }
})();

(function prksEarlyForceMobileClass() {
    try {
        const raw = localStorage.getItem('prks.ui.forceMobile');
        if (raw === '1' || raw === 'true') {
            document.documentElement.classList.add('prks-force-mobile');
        }
    } catch (_e) {}
})();

// Match hint toggle before first paint (ui.js defines prksApplyHintsPreferenceToDocument)
(function prksEarlyHintsDataset() {
    if (typeof window.prksApplyHintsPreferenceToDocument === 'function') {
        window.prksApplyHintsPreferenceToDocument();
    }
})();

(function prksEarlyViewportHeightVar() {
    // A phone keyboard can cover a fixed dialog without changing innerHeight.
    // Leave the rest of the workspace alone and preserve normal pinch zoom.
    const syncDialogViewport = () => {
        const viewport = window.visualViewport;
        const style = document.documentElement.style;
        const reduced = viewport && Math.abs(viewport.scale - 1) < 0.02
            && viewport.height > 0 && viewport.height < window.innerHeight;
        document.documentElement.classList.toggle('prks-reduced-dialog-viewport', !!reduced);
        document.documentElement.classList.toggle('prks-short-dialog-viewport', !!reduced && viewport.height < 360);
        if (reduced) {
            style.setProperty('--prks-dialog-height', viewport.height + 'px');
            style.setProperty('--prks-dialog-top', Math.max(0, viewport.offsetTop) + 'px');
        } else {
            style.removeProperty('--prks-dialog-height');
            style.removeProperty('--prks-dialog-top');
        }
    };
    const sync = () => {
        try {
            syncDialogViewport();
            document.documentElement.style.setProperty('--prks-vh', `${window.innerHeight}px`);
            if (document.body) {
                document.body.style.height = `${window.innerHeight}px`;
            }
        } catch (_e) {}
    };
    sync();
    window.prksSyncViewportHeightVar = sync;
    if (!window.__prksViewportHeightVarBound) {
        window.__prksViewportHeightVarBound = true;
        window.addEventListener('resize', sync);
        window.addEventListener('orientationchange', sync);
        if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
            window.visualViewport.addEventListener('resize', sync);
            window.visualViewport.addEventListener('scroll', syncDialogViewport);
        }
    }
})();

/**
 * The worker skips waiting at install, but Chromium can still leave it
 * waiting: a page request that restarts the old worker during the hand-over
 * stops the hand-over. Ask the waiting worker again, with backoff, until it
 * activates.
 */
function prksNudgeWaitingServiceWorker(registration, schedule = setTimeout) {
    let watched = null;
    // Each waiting worker gets its own sequence; a timer for a worker that
    // is no longer the one waiting does nothing.
    function nudge(worker, delay) {
        if (watched !== worker || registration.waiting !== worker) return;
        worker.postMessage({ type: 'prks-skip-waiting' });
        if (delay > 16000) return;
        schedule(() => nudge(worker, delay * 2), delay * 2);
    }
    function watch() {
        const worker = registration.waiting;
        if (!worker || watched === worker) return;
        watched = worker;
        schedule(() => nudge(worker, 1000), 1000);
    }
    function follow(worker) {
        if (!worker) return;
        worker.addEventListener('statechange', () => {
            if (worker.state === 'installed') watch();
        });
    }
    registration.addEventListener('updatefound', () => follow(registration.installing));
    // The browser's own update check can find the new worker before
    // register() resolves.
    follow(registration.installing);
    if (registration.waiting) watch();
}

/** Browser features from docs/https.md ("Browser features") that this browser lacks, for the shell's notices. */
const __prksMissingBrowserFeatures = new Set();

function prksNoteMissingBrowserFeature(feature) {
    if (__prksMissingBrowserFeatures.has(feature)) return;
    __prksMissingBrowserFeatures.add(feature);
    if (typeof prksNoteShellChrome === 'function') {
        prksNoteShellChrome({ missingFeatures: Array.from(__prksMissingBrowserFeatures).sort((a, b) => a.localeCompare(b)) });
    }
}

let __prksIndexedDBCheck = null;

/** Probes IndexedDB once; the top bar notice and Settings → Diagnostics share the answer. */
function prksCheckIndexedDB() {
    if (!__prksIndexedDBCheck) {
        __prksIndexedDBCheck = prksIndexedDBUsable().then((usable) => {
            if (!usable) prksNoteMissingBrowserFeature('indexeddb');
        });
    }
    return __prksIndexedDBCheck;
}

/** A first install that fails leaves no worker; a failed update keeps the active one. */
function prksWatchFirstServiceWorker(registration) {
    const worker = registration.installing;
    if (registration.active || !worker) return;
    worker.addEventListener('statechange', () => {
        // The redundant statechange can fire while registration.installing still names this worker.
        const replaced = registration.installing && registration.installing !== worker;
        if (worker.state === 'redundant' && !registration.active && !replaced && !registration.waiting) {
            prksNoteMissingBrowserFeature('service-worker');
        }
    });
}

window.addEventListener('load', () => {
    // Browsers have no service worker on such a page, so one notice names the cause and the effects.
    if (window.isSecureContext === false) {
        prksNoteMissingBrowserFeature('secure-context');
    } else if ('serviceWorker' in navigator) {
        Promise.resolve().then(() => navigator.serviceWorker.register('/sw.js')).then((registration) => {
            prksWatchFirstServiceWorker(registration);
            prksNudgeWaitingServiceWorker(registration);
        }).catch((err) => {
            console.warn('PRKS service worker registration failed:', err);
            prksNoteMissingBrowserFeature('service-worker');
        });
    } else {
        prksNoteMissingBrowserFeature('service-worker');
    }
    void prksCheckIndexedDB();
});

function initPrksGlobalErrorReporting() {
    if (window.__prksGlobalErrorReportingBound) return;
    window.__prksGlobalErrorReportingBound = true;
    window.addEventListener('error', (event) => {
        const err = event && event.error;
        if (typeof window.prksReportClientError === 'function') {
            window.prksReportClientError({
                kind: 'window_error',
                error_name: err && err.name ? String(err.name) : 'Error',
                source: event && event.filename ? String(event.filename) : 'client',
                line: event && event.lineno,
                column: event && event.colno,
            });
        }
    });
    window.addEventListener('unhandledrejection', (event) => {
        const reason = event ? event.reason : null;
        if (typeof window.prksReportClientError === 'function') {
            window.prksReportClientError({
                kind: 'unhandled_rejection',
                error_name: reason instanceof Error ? (reason.name || 'Error') : 'Error',
                source: 'client',
            });
        }
    });
}

const PRKS_BIBTEX_EXPORT_FIELD_DEFS = [
    ['author', 'Author'],
    ['editor', 'Editor'],
    ['translator', 'Translator'],
    ['introduction', 'Introduction'],
    ['foreword', 'Foreword'],
    ['afterword', 'Afterword'],
    ['interviewer', 'Interviewer'],
    ['recipient', 'Recipient'],
    ['year', 'Year'],
    ['publisher', 'Publisher'],
    ['location', 'Location'],
    ['edition', 'Edition'],
    ['journal', 'Journal'],
    ['volume', 'Volume'],
    ['number', 'Issue (number)'],
    ['pages', 'Pages'],
    ['isbn', 'ISBN'],
    ['library', 'Place of the paper copy (library)'],
    ['archive', 'Archive, collection, box and folder'],
    ['doi', 'DOI'],
    ['url', 'URL and access date'],
    ['abstract', 'Abstract'],
    ['annotation', 'My summary'],
];
window.PRKS_BIBTEX_EXPORT_FIELD_DEFS = PRKS_BIBTEX_EXPORT_FIELD_DEFS;

document.addEventListener('DOMContentLoaded', () => {
    initPrksGlobalErrorReporting();
    initPrksConnectivityIndicator();
    initPrksPdfLastPageVisibilityFlush();
    initPrksConceptDetailReturnRefresh();
    initPrksRefusedEditRepaint();
    initPrksWorkPlacementSettle();
    initPrksFolderShelfRefresh();
    initMobileWorkNotesLayoutSync();
    if (typeof initPrksHintUi === 'function') initPrksHintUi();
    if (typeof initModalCloseUi === 'function') initModalCloseUi();
    if (typeof initMobileShell === 'function') initMobileShell();
    if (typeof prksWorkspaceInit === 'function') prksWorkspaceInit();
    if (typeof prksWatchProjectTitles === 'function') prksWatchProjectTitles();
    if (typeof prksBindWorkspaceOverviewChrome === 'function') prksBindWorkspaceOverviewChrome();
    initPrksNavAttentionBadges();
    document.getElementById('prks-skip-content')?.addEventListener('click', () => {
        // Resolve at activation time so a parked or replaced tab never receives focus.
        const pane = prksGetFocusedTabContext()?.root;
        const target = pane?.isConnected ? pane : document.getElementById('page-content');
        if (!target) return;
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
    });
    initRouter();
    initTabs();
    initForms();
    if (typeof prksInitCommandPalette === 'function') prksInitCommandPalette();
});

/** Last known Processing inbox count. null = unknown (do not show “0”). */
let __prksProcessingAttentionCount = null;

function prksSetProcessingAttentionCount(count) {
    if (count == null || !Number.isFinite(Number(count))) {
        __prksProcessingAttentionCount = null;
    } else {
        __prksProcessingAttentionCount = Math.max(0, Number(count));
    }
    prksPaintProcessingNavBadge();
}

function prksGetProcessingAttentionCount() {
    return __prksProcessingAttentionCount;
}

function prksPaintProcessingNavBadge() {
    if (typeof prksNoteShellChrome === 'function') {
        prksNoteShellChrome({ processingCount: __prksProcessingAttentionCount });
    }
}

/**
 * Which runtime holds the Library's content: 'postgres' (the Processing page
 * is the upload queue, `/api/processing-items`), or null while it is not
 * known. PostgreSQL is the only runtime (PG-C2 #641); the path-based SQLite
 * inbox is gone.
 *
 * A page with no bound scope has no signed-in session, so the content is not
 * known. A bound page knows it only from a confirmed session answer: one bound
 * offline asks the session again (`verify()`), so it learns the content once
 * PRKS answers, without a reload. Until then it is null, and callers show no
 * Processing page rather than guess.
 */
async function prksLibraryContentMode() {
    const scope = window.prksBrowserScope;
    if (!scope || typeof scope.resolve !== 'function' || typeof scope.libraryContent !== 'function') return null;
    try {
        const bound = await scope.resolve();
        if (!bound) return null;
        if (!scope.libraryContent() && typeof scope.verify === 'function') await scope.verify();
    } catch (_e) {
        return null;
    }
    return scope.libraryContent() === 'postgres' ? 'postgres' : null;
}

async function prksRefreshProcessingNavBadge(options) {
    const opts = options || {};
    const online =
        typeof prksOfflineRuntimeState !== 'function' || prksOfflineRuntimeState() === 'online';
    if (!online) {
        // Offline / unreachable: never present a stale count as live.
        prksSetProcessingAttentionCount(null);
        return;
    }
    const mode = await prksLibraryContentMode();
    if (mode !== 'postgres') {
        // Not confirmed yet: no queue count is known.
        prksSetProcessingAttentionCount(null);
        return;
    }
    if (typeof window.prksProcessingQueueCount !== 'function') return;
    try {
        prksSetProcessingAttentionCount(await window.prksProcessingQueueCount({ signal: opts.signal }));
    } catch (_e) {
        prksSetProcessingAttentionCount(null);
    }
}

async function prksRefreshSyncQueueCue() {
    let n = null;
    let conflicts = 0;
    try {
        if (
            typeof prksSync !== 'undefined' &&
            prksSync &&
            prksSync.store &&
            typeof prksSync.store.listOperations === 'function'
        ) {
            const ops = await prksSync.store.listOperations();
            const active = (ops || []).filter(function (op) {
                const st = op && op.status;
                return st && st !== 'acknowledged' && st !== 'discarded';
            });
            n = active.length;
            conflicts = active.filter(op => op.status === 'conflict').length;
        }
    } catch (_e) {
        n = null;
    }
    if (typeof prksNoteShellChrome !== 'function') return;
    if (n == null || n <= 0) {
        prksNoteShellChrome({ syncQueue: null });
        return;
    }
    prksNoteShellChrome({ syncQueue: { count: n, queued: n - conflicts, conflicts: conflicts } });
}

function initPrksNavAttentionBadges() {
    prksPaintProcessingNavBadge();
    void prksRefreshProcessingNavBadge();
    void prksRefreshSyncQueueCue();
    if (!window.__prksNavAttentionSubscribed) {
        window.__prksNavAttentionSubscribed = true;
        if (typeof prksOfflineRuntimeSubscribe === 'function') {
            prksOfflineRuntimeSubscribe(function (state) {
                if (state === 'online') {
                    void prksRefreshProcessingNavBadge();
                    void prksRefreshSyncQueueCue();
                } else {
                    prksSetProcessingAttentionCount(null);
                    void prksRefreshSyncQueueCue();
                }
            });
        }
        if (
            typeof prksSync !== 'undefined' &&
            prksSync &&
            typeof prksSync.subscribe === 'function'
        ) {
            prksSync.subscribe(function () {
                void prksRefreshSyncQueueCue();
            });
        }
    }
}

window.prksSetProcessingAttentionCount = prksSetProcessingAttentionCount;
window.prksGetProcessingAttentionCount = prksGetProcessingAttentionCount;
window.prksRefreshProcessingNavBadge = prksRefreshProcessingNavBadge;
window.prksRefreshSyncQueueCue = prksRefreshSyncQueueCue;

const PRKS_LS_PDF_REMEMBER_LAST_PAGE = 'prks.pdf.rememberLastPage';

function prksGetPdfRememberLastPageEnabled() {
    try {
        const raw = localStorage.getItem(PRKS_LS_PDF_REMEMBER_LAST_PAGE);
        if (raw == null) return true;
        if (raw === '1' || raw === 'true') return true;
        if (raw === '0' || raw === 'false') return false;
        return true;
    } catch (_e) {
        return true;
    }
}

function prksSetPdfRememberLastPageEnabled(enabled) {
    try {
        localStorage.setItem(PRKS_LS_PDF_REMEMBER_LAST_PAGE, enabled ? '1' : '0');
    } catch (_e) {}
}

window.prksGetPdfRememberLastPageEnabled = prksGetPdfRememberLastPageEnabled;
window.prksSetPdfRememberLastPageEnabled = prksSetPdfRememberLastPageEnabled;

function prksExtractWorkIdFromHash(h) {
    if (typeof prksParseRoute === 'function') {
        const route = prksParseRoute(h);
        return route.name === 'work' && route.params.workId ? route.params.workId : null;
    }
    if (!h || typeof h !== 'string' || !h.startsWith('#/works/')) return null;
    const parts = h.split('/');
    if (parts.length < 3) return null;
    try {
        return decodeURIComponent(parts[2]);
    } catch (_e) {
        return parts[2];
    }
}

function prksFlushPdfLastPageToStorage(workId) {
    if (typeof prksForEachLiveTabContext !== 'function') return;
    prksForEachLiveTabContext(function (ctx) {
        const pdf = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
        if (!pdf) return;
        if (workId && pdf.workId && String(pdf.workId) !== String(workId)) return;
        if (typeof pdf.flushLastPage === 'function') pdf.flushLastPage();
    });
}

function prksMaybeFlushPdfLastPageOnRouteChange(prevHash, newHash) {
    const prevWid = prksExtractWorkIdFromHash(prevHash);
    const newWid = prksExtractWorkIdFromHash(newHash);
    if (prevWid && prevWid !== newWid) {
        prksFlushPdfLastPageToStorage(prevWid);
    }
}

function initPrksPdfLastPageVisibilityFlush() {
    if (window.__prksPdfVisibilityFlushBound) return;
    window.__prksPdfVisibilityFlushBound = true;
    const flush = () => {
        if (typeof prksForEachLiveTabContext !== 'function') return;
        prksForEachLiveTabContext(function (ctx) {
            const pdf = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
            if (pdf && typeof pdf.flushLastPage === 'function') pdf.flushLastPage();
        });
    };
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'hidden') return;
        flush();
    });
    window.addEventListener('pagehide', flush);
}

/**
 * A Concept detail catches up when this browser tab is returned to (#568).
 *
 * Another tab or device may have changed the Definition meanwhile, and nothing
 * else repaints a route on a change it did not make. The focused pane is
 * repainted in place under its CURRENT generation, so an editor that is
 * opening or open on it keeps owning it and keeps the user's text.
 */
function initPrksConceptDetailReturnRefresh() {
    if (window.__prksConceptReturnRefreshBound) return;
    window.__prksConceptReturnRefreshBound = true;
    let scheduled = false;
    const refresh = () => {
        scheduled = false;
        if (document.visibilityState === 'hidden') return;
        const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
        if (ctx) void prksReloadConceptDetail(ctx);
    };
    /* `focus` and `visibilitychange` usually arrive together: one refresh. */
    const schedule = () => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(refresh, 0);
    };
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('focus', schedule);
}

/**
 * A refused rename stops naming its Concept or Group (#661), and refused
 * parents stop showing on a Concept. The shared name overlay drops the name,
 * and a detail page, index or Graph that showed the refused value repaints
 * with what the server kept.
 */
function initPrksRefusedEditRepaint() {
    if (window.__prksRefusedEditRepaintBound) return;
    if (typeof prksSync === 'undefined' || !prksSync || typeof prksSync.subscribe !== 'function') return;
    window.__prksRefusedEditRepaintBound = true;
    prksSync.subscribe(function (event) {
        const op = event && event.refused;
        if (!op || typeof prksRefusedEdit !== 'function' || !prksRefusedEdit(op)) return;
        void prksRepaintRefusedEdit(op);
    });
}

/** `record` with the Folder and Playlist this device decided for it. */
function prksPlacePendingWork(record) {
    let placed = record;
    if (placed && typeof prksApplyPendingWorkFolders === 'function') {
        placed = prksApplyPendingWorkFolders([placed])[0];
    }
    if (placed && typeof prksApplyPendingWorkPlaylists === 'function') {
        placed = prksApplyPendingWorkPlaylists([placed])[0];
    }
    return placed;
}

/** Each open page of a Work shows `place(held)`. */
function prksPlaceOpenWorks(workId, place) {
    if (typeof prksForEachLiveTabContext !== 'function') return;
    prksForEachLiveTabContext(function (ctx) {
        const held = ctx.getEntity ? ctx.getEntity('work') : null;
        if (!held || String(held.id) !== String(workId)) return;
        const next = place(held, ctx);
        if (next === held) return;
        ctx.setEntity('work', next);
        if (typeof prksRefreshOwnedWorkFolder === 'function') prksRefreshOwnedWorkFolder(ctx, next);
        if (typeof prksRefreshOwnedWorkPlaylist === 'function') prksRefreshOwnedWorkPlaylist(ctx, next);
    });
}

/* The latest read for where a Work is, by its Folder or Playlist. */
const prksPlacementReads = new Map();

/** The Folder or Playlist (`part`) chosen here shows at once, before the server has it.
 *  Without a change left to send, the Work is back where PRKS holds it. */
function prksShowPendingWorkPlacement(workId, part) {
    if ((part + '_id') in prksPlacePendingWork({ id: workId })) {
        prksPlacementReads.delete(part + ':' + workId);
        prksPlaceOpenWorks(workId, prksPlacePendingWork);
        return;
    }
    void prksRestoreWorkPlacement(workId, part).catch(function () {});
}

/** Open pages of a Work name the Folder or Playlist PRKS holds. A choice or an
 *  acknowledgement that comes during the read is newer than its answer. */
async function prksRestoreWorkPlacement(workId, part) {
    const key = part + ':' + workId;
    const run = {};
    prksPlacementReads.set(key, run);
    try {
        /* Fresh: a read already in flight can be older than the change that ended. */
        const read = await prksOfflineReadEntity('work', workId, '/api/works/' + encodeURIComponent(workId),
            { validate: value => !!value && value.id === workId, requestPolicy: { dedupe: false } });
        const value = (read && read.value) || prksPendingWorkDetail(
            prksPendingWorkCreates(await prksSync.store.listOperations()).find(op => op.entity_id === workId));
        if (!value || prksPlacementReads.get(key) !== run) return;
        const placed = prksPlacePendingWork(value);
        const columns = { [part + '_id']: placed[part + '_id'], [part + '_title']: placed[part + '_title'] };
        prksPlaceOpenWorks(workId, held => Object.assign({}, held, columns));
    } finally {
        if (prksPlacementReads.get(key) === run) prksPlacementReads.delete(key);
    }
}

/** Open pages of a Work this device just created show the names that only the server's answer has. */
async function prksShowCreatedWork(workId) {
    const run = {};
    const parts = ['folder', 'playlist', 'roles'];
    parts.forEach(part => prksPlacementReads.set(part + ':' + workId, run));
    const before = new Map();
    if (typeof prksForEachLiveTabContext === 'function') {
        prksForEachLiveTabContext(ctx => before.set(ctx, { generation: ctx.generation, held: ctx.getEntity ? ctx.getEntity('work') : null }));
    }
    const read = await prksOfflineReadEntity('work', workId, '/api/works/' + encodeURIComponent(workId),
        { validate: value => !!value && value.id === workId, requestPolicy: { dedupe: false } });
    const unchanged = parts.filter(part => prksPlacementReads.get(part + ':' + workId) === run);
    unchanged.forEach(part => prksPlacementReads.delete(part + ':' + workId));
    if (!read || !read.value) return;
    const placed = prksPlacePendingWork(read.value);
    prksPlaceOpenWorks(workId, function (held, ctx) {
        const start = before.get(ctx);
        /* A page that loaded, or got other values, during the read holds a newer answer. */
        if (!start || start.generation !== ctx.generation) return held;
        const names = {};
        unchanged.forEach(function (part) {
            const fields = part === 'roles' ? ['roles'] : [part + '_id', part + '_title'];
            if (start.held && fields.some(field => held[field] !== start.held[field])) return;
            fields.forEach(field => { names[field] = placed[field]; });
        });
        return Object.assign({}, held, names);
    });
}

function initPrksWorkPlacementSettle() {
    if (window.__prksWorkPlacementSettleBound) return;
    if (typeof prksSync === 'undefined' || !prksSync || typeof prksSync.subscribe !== 'function') return;
    window.__prksWorkPlacementSettleBound = true;
    prksSync.subscribe(function (event) {
        const refused = event && (event.refused || event.undoRefused);
        const op = refused || (event && event.acknowledged && event.op);
        if (op && !refused && op.operation === 'CREATE_WORK') {
            void prksShowCreatedWork(String(op.entity_id)).catch(function () {});
            return;
        }
        /* The people changed while the created Work is read: only a newer read has them. */
        if (op && !refused && /_WORK_PERSON_ROLE(_CREDIT)?$/.test(op.operation)) {
            if (prksPlacementReads.has('roles:' + op.entity_id)) void prksShowCreatedWork(String(op.entity_id)).catch(function () {});
            return;
        }
        if (!op || (op.operation !== 'SET_WORK_FOLDER' && op.operation !== 'SET_WORK_PLAYLIST')) return;
        void prksSettleWorkPlacement(op, !!refused).catch(function () {});
    });
}

/* A Folder Library that still loads may hold the counts from before the change, so it refreshes once it has painted. */
function prksRefreshFolderShelf(ctx) {
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || route.name !== 'folders') return;
    if (!ctx.lastResolvedRoute) ctx.__prksShelfChangedDuring = ctx.generation;
    else void prksRenderTabRoute(ctx, route.canonicalHash, { leaveApproved: true, internalRefresh: true });
}

function prksFlushFolderShelfRefresh(ctx, generation) {
    const changedDuring = ctx.__prksShelfChangedDuring;
    ctx.__prksShelfChangedDuring = null;
    if (changedDuring === generation) prksRefreshFolderShelf(ctx);
}

/** An open Folder Library follows a status that another pane changed, or that PRKS took or refused. */
function initPrksFolderShelfRefresh() {
    if (window.__prksFolderShelfRefreshBound) return;
    if (typeof prksSync === 'undefined' || !prksSync || typeof prksSync.subscribe !== 'function') return;
    window.__prksFolderShelfRefreshBound = true;
    let known = null;
    async function check(event) {
        const sent = (event && event.relayed) || event;
        const taken = !!sent && !!sent.acknowledged && !!sent.op && prksUnsentStatusChanges([{ ...sent.op, status: 'pending' }]).length > 0;
        const ops = await prksReadDurableOperations();
        // A page painted while the queue cannot be read has no shelves: the next read paints them.
        const unsent = ops ? prksUnsentStatusChanges(ops).map(op => op.op_id).sort().join() : 'unread';
        const before = known;
        known = unsent;
        if ((!taken && (before === null || before === unsent)) || typeof prksForEachLiveTabContext !== 'function') return;
        prksForEachLiveTabContext(prksRefreshFolderShelf);
    }
    let last = Promise.resolve();
    const next = event => { last = last.then(() => check(event)).catch(function () {}); };
    prksSync.subscribe(next);
    next();
}

/* The pages that show a value Undo can restore. A loaded page loses its open
 * editors, so the pages with drafts of their own are not in the list. */
const PRKS_UNDO_ROUTES = [
    'folders', 'folder-detail', 'recent', 'saved-view-detail', 'types', 'type-detail', 'playlists', 'playlist-detail',
    'tags', 'progress', 'search', 'people', 'people-role', 'people-groups', 'person-group-detail', 'person',
];

/** Open pages show what an undo restored or a list changed. A page with an open form keeps it. `except`: the tab that needs no repaint. */
async function prksRepaintAfterUndo(except) {
    if (typeof prksForEachLiveTabContext !== 'function') return;
    const shown = [];
    prksForEachLiveTabContext(function (ctx) {
        const route = ctx.lastResolvedRoute;
        if (ctx.tabId !== except && !route) return prksRefreshFolderShelf(ctx);
        if (ctx.tabId === except || !route || !route.canonicalHash || PRKS_UNDO_ROUTES.indexOf(route.name) === -1) return;
        const editing = Object.keys(ctx.ui || {}).filter(key => key.endsWith('Editing') && ctx.ui[key] === true);
        if (route.name === 'playlist-detail') shown.push(prksReloadPlaylistDetail(ctx, route.params.playlistId));
        else if (editing.some(key => key !== 'personGroupMembersEditing') || window.prksTabHasUnsavedEdit?.(String(ctx.tabId))) return;
        else if (route.name === 'person-group-detail') shown.push(prksRerenderPersonGroupDetail(ctx, route.params.groupId));
        else shown.push(prksRenderTabRoute(ctx, route.canonicalHash, { leaveApproved: true, internalRefresh: true }));
    });
    await Promise.allSettled(shown);
}
window.prksRepaintAfterUndo = prksRepaintAfterUndo;

/** A settled move is no longer pending. A refused one leaves the Work where the server has it. */
async function prksSettleWorkPlacement(op, refused) {
    const workId = String(op.entity_id);
    const part = op.operation === 'SET_WORK_PLAYLIST' ? 'playlist' : 'folder';
    prksPlacementReads.delete(part + ':' + workId);
    await Promise.all([prksRefreshPendingWorkFolders(), prksRefreshPendingWorkPlaylists()]);
    if (!refused) return;
    if (part === 'playlist') prksClearWorkPlaylistStatus(workId);
    await prksRestoreWorkPlacement(workId, part);
}

const prksPersonChipRepaintStarted = new WeakMap();
const prksPersonChipRepaintPainted = new WeakMap();

function prksPersonChipSequences(store, ctx) {
    if (!store.has(ctx)) store.set(ctx, new Map());
    return store.get(ctx);
}

/* Only the chip: a route render would close an open editor and drop its leave
 * guard while it reads. Ordered per Group, since a repaint touches one chip. */
async function prksRepaintPersonGroupChip(ctx, groupId) {
    const id = String(groupId);
    const started = prksPersonChipSequences(prksPersonChipRepaintStarted, ctx);
    const painted = prksPersonChipSequences(prksPersonChipRepaintPainted, ctx);
    const sequence = (started.get(id) || 0) + 1;
    started.set(id, sequence);
    const generation = ctx.generation;
    const shown = ctx.getEntity && ctx.getEntity('person');
    const personId = shown ? String(shown.id) : '';
    const catalogue = await prksEffectivePersonGroupCatalogue(await prksDurableOperationsOrNone());
    if (ctx.destroyed || ctx.generation !== generation || sequence <= (painted.get(id) || 0)) return;
    const route = ctx.lastResolvedRoute;
    const person = ctx.getEntity && ctx.getEntity('person');
    if (!route || route.name !== 'person' || !person || !Array.isArray(person.groups) ||
        !personId || String(person.id) !== personId) return;
    const row = catalogue.find(group => String(group && group.id) === id);
    if (!row) return;
    const name = String(row.name || '');
    painted.set(id, sequence);
    if (!person.groups.some(group => String(group && group.id) === id && String(group.name || '') !== name)) return;
    renderPersonDetails(ctx, Object.assign({}, person, {
        groups: person.groups.map(group => String(group && group.id) === id ? Object.assign({}, group, { name: name }) : group),
    }), ctx.root);
}

/* A route still reading may already hold the operations from before the
 * refusal, so it repaints once it has painted. */
function prksDeferRefusalRepaint(ctx, op) {
    const deferred = ctx.__prksDeferredRefusals;
    if (!deferred || deferred.generation !== ctx.generation) {
        ctx.__prksDeferredRefusals = { generation: ctx.generation, ops: [] };
    }
    ctx.__prksDeferredRefusals.ops.push(op);
}

function prksFlushDeferredRefusalRepaints(ctx, generation) {
    const deferred = ctx.__prksDeferredRefusals;
    ctx.__prksDeferredRefusals = null;
    if (!deferred || deferred.generation !== generation) return;
    deferred.ops.forEach(op => prksRepaintRefusedEditIn(ctx, op));
}

function prksRepaintRefusedEditIn(ctx, op) {
    const route = ctx.lastResolvedRoute;
    if (!route) {
        if (ctx.route) prksDeferRefusalRepaint(ctx, op);
        return;
    }
    const concept = op.operation === 'SET_CONCEPT_IDENTITY' || op.operation === 'SET_CONCEPT_PARENTS';
    /* People routes render Group chips from a projection read at load. A
     * same-route refresh keeps search. */
    const reproject = concept ? ['concepts'] : ['people-groups', 'people', 'people-role'];
    if (reproject.indexOf(route.name) !== -1 && route.canonicalHash && typeof prksRenderTabRoute === 'function') {
        void prksRenderTabRoute(ctx, route.canonicalHash, { leaveApproved: true, internalRefresh: true });
    } else if (concept && route.name === 'research-graph') {
        const graph = typeof ctx.getResource === 'function' ? ctx.getResource('researchGraph') : null;
        if (graph && typeof graph.reload === 'function') void graph.reload();
    } else if (concept) {
        /* Any Concept detail can name the refused Concept as parent or child. */
        if (route.name === 'concept-detail') void prksReloadConceptDetail(ctx);
    } else if (route.name === 'person') {
        void prksRepaintPersonGroupChip(ctx, op.entity_id);
    } else if (route.name === 'person-group-detail' && typeof prksRerenderPersonGroupDetail === 'function') {
        /* Any Group detail can name the refused Group as its parent. */
        const group = ctx.getEntity && ctx.getEntity('personGroup');
        if (group) void prksRerenderPersonGroupDetail(ctx, group.id);
    }
}

async function prksRepaintRefusedEdit(op) {
    const renamed = op.operation === 'SET_CONCEPT_IDENTITY';
    if (renamed && typeof prksRefreshPendingConceptNames === 'function') await prksRefreshPendingConceptNames();
    if (typeof prksForEachMountedTabContext !== 'function') return;
    prksForEachMountedTabContext(ctx => prksRepaintRefusedEditIn(ctx, op));
}

/** Whether unsettled Concept parent edits require names from the catalogue. */
function prksConceptDetailNeedsCatalogue(ops) {
    // The catalogue supplies names only when pending parent-set operations
    // add/relink Concept parents or children. With no such operation, the
    // acknowledged detail already names those relationships. This predicate
    // must match concept-state.js pendingParents(), or read more.
    return Array.isArray(ops) && ops.some(op => op &&
        op.entity_type === 'concept' && op.operation === 'SET_CONCEPT_PARENTS' &&
        op.status !== 'acknowledged');
}

/**
 * A Concept detail with every pending intent applied, or null once `stale()`
 * says its reader no longer owns the route. Backlink rows name a
 * Work's Title, so a pending rename has to reach them. The overlay is applied
 * here, so the Vue surface stays ignorant of durable operations and the cached
 * Concept is never rewritten. The Concept's own pending intent too -- its
 * definition, its name and aliases, and both ends of its hierarchy. The
 * vocabulary supplies the NAME of a parent or child created on this device,
 * which no cache holds.
 */
async function prksEffectiveConceptDetailView(item, conceptOps, stale) {
    await prksHydratePendingWorkMetadata();
    if (stale()) return null;
    // ONLINE: this read also refreshes concepts:index after Notes saves and
    // Concept-domain invalidations, so it must stay awaited even when no
    // hierarchy edit is pending. Otherwise a detail opened while connected
    // would cease preparing the list for later offline reparenting.
    // OFFLINE: a read cannot rewarm the index; without pending parent edits,
    // the acknowledged detail already names its parents and children. Skip
    // the extra failed fetch/cache fallback on this common navigation path.
    const confidentlyOffline = typeof prksOfflineRuntimeState === 'function' &&
        prksOfflineRuntimeState() === 'offline';
    const needsCatalogue = !confidentlyOffline ||
        prksConceptDetailNeedsCatalogue(conceptOps);
    const conceptCatalogue = needsCatalogue && typeof prksEffectiveConceptCatalogue === 'function'
        ? await prksEffectiveConceptCatalogue(conceptOps) : [];
    if (stale()) return null;
    const overlaid = typeof prksEffectiveConceptDetail === 'function'
        ? prksEffectiveConceptDetail(item, conceptOps, conceptCatalogue) : item;
    return typeof prksEffectiveWorkReferences === 'function'
        ? prksEffectiveWorkReferences('concept', overlaid) : overlaid;
}

/* A reload whose reads began earlier must not present over a newer one that
 * painted. A newer one that gave up does not stop it. */
const prksConceptReloadStarted = new WeakMap();
const prksConceptReloadPainted = new WeakMap();

/**
 * Re-read this owner's Concept and repaint it in place, keeping the route
 * generation. Only a Concept the server has, read successfully; anything else
 * leaves the page as it is for the next navigation to settle.
 */
async function prksReloadConceptDetail(ctx) {
    if (!ctx || typeof ctx.isCurrent !== 'function') return false;
    const generation = ctx.generation;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || route.name !== 'concept-detail' || !ctx.root || !ctx.root.isConnected) return false;
    const conceptId = route.params && route.params.conceptId;
    if (!conceptId) return false;
    const sequence = (prksConceptReloadStarted.get(ctx) || 0) + 1;
    prksConceptReloadStarted.set(ctx, sequence);
    const conceptOps = await prksDurableOperationsOrNone();
    if (typeof prksPendingConceptDeletions === 'function' &&
        prksPendingConceptDeletions(conceptOps).has(conceptId)) return false;
    if (typeof prksPendingConceptCreates === 'function' &&
        prksPendingConceptCreates(conceptOps).some(op => op.entity_id === conceptId)) return false;
    let read;
    try {
        read = await prksOfflineDetailFetch('concept', conceptId,
            '/api/concepts/' + encodeURIComponent(conceptId), null, {
                domain: PRKS_CONCEPTS_DOMAIN,
                validate: value => prksIsConceptShape(value, conceptId),
            });
    } catch (_e) { return false; }
    const owns = () => {
        const live = ctx.lastResolvedRoute || ctx.route;
        return sequence > (prksConceptReloadPainted.get(ctx) || 0) &&
            ctx.isCurrent(generation) && !!live && live.name === 'concept-detail' &&
            live.params && live.params.conceptId === conceptId && !!ctx.root && ctx.root.isConnected;
    };
    if (!owns()) return false;
    const resolved = prksResolveOfflineConcept(read, conceptId);
    if (resolved.unavailable || !resolved.concept) return false;
    const effective = await prksEffectiveConceptDetailView(resolved.concept, conceptOps,
        () => !owns());
    if (!effective || !owns()) return false;
    prksConceptReloadPainted.set(ctx, sequence);
    ctx.setEntity('concept', effective);
    prksPresentVueRoute(ctx, ctx.root, 'concept-detail', {
        availability: 'ready',
        concept: effective,
        conceptId: conceptId,
        generation: generation,
    });
    return true;
}

const PRKS_LS_FORCE_MOBILE = 'prks.ui.forceMobile';

function prksGetForceMobileEnabled() {
    try {
        const raw = localStorage.getItem(PRKS_LS_FORCE_MOBILE);
        if (raw == null) return false;
        if (raw === '1' || raw === 'true') return true;
        if (raw === '0' || raw === 'false') return false;
        return false;
    } catch (_e) {
        return false;
    }
}

function prksSetForceMobileEnabled(enabled) {
    try {
        localStorage.setItem(PRKS_LS_FORCE_MOBILE, enabled ? '1' : '0');
    } catch (_e) {}
}

function prksApplyForceMobileEnabled(on) {
    const enabled = !!on;
    prksSetForceMobileEnabled(enabled);
    document.documentElement.classList.toggle('prks-force-mobile', enabled);
    if (typeof prksSyncMobileToggleButtons === 'function') {
        prksSyncMobileToggleButtons();
    }
    if (
        typeof prksSyncDenseWorkspaceShell === 'function' &&
        typeof prksWorkspaceVisualTiled === 'function'
    ) {
        prksSyncDenseWorkspaceShell(prksWorkspaceVisualTiled());
    }
    if (
        !enabled &&
        typeof prksMatchesSmallScreenViewport === 'function' &&
        !prksMatchesSmallScreenViewport() &&
        typeof prksCloseOverlays === 'function'
    ) {
        prksCloseOverlays();
    }
    if (typeof prksSyncWorkNotesMobileSideClass === 'function') {
        prksSyncWorkNotesMobileSideClass();
    }
}

window.prksGetForceMobileEnabled = prksGetForceMobileEnabled;
window.prksApplyForceMobileEnabled = prksApplyForceMobileEnabled;

const PRKS_LS_MOBILE_WORK_NOTES_RIGHT = 'prks.ui.mobileWorkNotesRight';

function prksGetMobileWorkNotesRightEnabled() {
    try {
        const raw = localStorage.getItem(PRKS_LS_MOBILE_WORK_NOTES_RIGHT);
        if (raw == null) return false;
        if (raw === '1' || raw === 'true') return true;
        if (raw === '0' || raw === 'false') return false;
        return false;
    } catch (_e) {
        return false;
    }
}

function prksSetMobileWorkNotesRightEnabled(enabled) {
    try {
        localStorage.setItem(PRKS_LS_MOBILE_WORK_NOTES_RIGHT, enabled ? '1' : '0');
    } catch (_e) {}
}

function prksSyncWorkNotesMobileSideClass() {
    if (typeof window.prksSyncViewportHeightVar === 'function') {
        window.prksSyncViewportHeightVar();
    }
    /* Layout classes (side vs drawer) are owned by prksReapplyWorkNotesSplitLayout —
     * including the rule that tiled panes never take a side strip. */
    if (typeof prksForEachMountedTabContext === 'function') {
        prksForEachMountedTabContext(function (c) {
            if (typeof window.prksReapplyWorkNotesSplitLayout === 'function') {
                window.prksReapplyWorkNotesSplitLayout(c);
            }
            const sync = c && typeof c.getResource === 'function' ? c.getResource('workNotesCollapseSync') : null;
            if (typeof sync === 'function') sync();
        });
    } else if (typeof window.prksReapplyWorkNotesSplitLayout === 'function') {
        window.prksReapplyWorkNotesSplitLayout();
    }
}

window.prksSyncWorkNotesMobileSideClass = prksSyncWorkNotesMobileSideClass;
window.prksGetMobileWorkNotesRightEnabled = prksGetMobileWorkNotesRightEnabled;
window.prksSetMobileWorkNotesRightEnabled = prksSetMobileWorkNotesRightEnabled;

function initMobileWorkNotesLayoutSync() {
    if (!window.__prksWorkNotesMobileSideResizeBound) {
        window.__prksWorkNotesMobileSideResizeBound = true;
        window.addEventListener('resize', () => {
            prksSyncWorkNotesMobileSideClass();
        });
    }
    prksSyncWorkNotesMobileSideClass();
}

function applyTheme(theme) {
    if (theme === 'system') {
        document.documentElement.removeAttribute('data-theme');
    } else {
        document.documentElement.setAttribute('data-theme', theme);
    }
    prksSyncThemeColor();
}

function prksReadStoredTheme() {
    try {
        return localStorage.getItem('prks-theme') || 'system';
    } catch (_e) {
        return 'system';
    }
}

function prksCommitTheme(theme) {
    const next = theme ? String(theme) : 'system';
    try {
        localStorage.setItem('prks-theme', next);
    } catch (_e) {}
    applyTheme(next);
}

window.prksReadStoredTheme = prksReadStoredTheme;
window.prksCommitTheme = prksCommitTheme;

function prksSyncThemeColor() {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    const explicit = document.documentElement.getAttribute('data-theme');
    let dark = explicit === 'dark';
    if (explicit !== 'light' && explicit !== 'dark') {
        dark = typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    meta.setAttribute('content', dark ? '#818cf8' : '#6d6cf7');
}
if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', prksSyncThemeColor);
    else if (typeof mq.addListener === 'function') mq.addListener(prksSyncThemeColor);
}
const PRKS_HOME_HASH = '#/folders';

function initSidebarBrandHome() {
    const brand = document.querySelector('.sidebar-brand');
    if (!brand || brand.dataset.prksHomeBound === '1') return;
    brand.dataset.prksHomeBound = '1';
    brand.addEventListener('click', (e) => {
        const hash = window.location.hash || PRKS_HOME_HASH;
        if (hash !== PRKS_HOME_HASH) return;
        e.preventDefault();
        const st = window.__prksFolderDashboardState;
        if (st) st.filterQuery = '';
        // The Folder Library stays mounted across this refresh, with its filter text.
        window.__prksFolderLibraryBrandHomeReset = true;
        void handleRoute();
    });
}

/**
 * Route-critical read models go through the
 * offline-capable wrapper instead of the plain api.js fetcher: a genuine
 * network/server-unreachable failure falls back to the offline store
 * instead of silently becoming "not found", while a real HTTP domain
 * response keeps its normal meaning -- a 404 still renders "not found"
 * exactly like before, and every other domain failure (400/403/409/500,
 * invalid JSON) propagates to the caller so the route's usual error
 * handling (prksRenderRouteError) takes over instead of a wrong "not
 * found" page. See AGENTS.md "Offline / PWA".
 */
// `routeDisplay`: a route render shows the offline copy, so offline it skips the retries. A read
// that decides a mutation (a picker, a parent resolver) MUST NOT set it.
async function prksOfflineDetailFetch(kind, id, path, signal, options) {
    if (typeof prksOfflineReadEntity !== 'function') {
        return { value: null, source: 'unavailable', cachedAt: null };
    }
    const opts = options && typeof options === 'object' ? options : {};
    return await prksOfflineReadEntity(kind, id, path, {
        signal: signal,
        domain: opts.domain,
        validate: opts.validate,
        preferCacheWhenOffline: opts.preferCacheWhenOffline === true,
        requestPolicy: opts.routeDisplay === true ? { offlineFallback: true } : undefined,
    });
}

/**
 * List counterpart of prksOfflineDetailFetch, so an offline-capable index route
 * stays symmetrical with the Work detail route. Deliberately thin: fetch/retry/
 * connectivity policy and the network-vs-domain distinction stay owned by the
 * offline runtime, never re-implemented here.
 */
/** Loads one browse projection through the ordinary offline read-through. */
async function prksOfflineBrowseFetch(listKey, domain, path, validate, signal, options) {
    return await prksOfflineListFetch(listKey, path, signal, {
        domain: domain, validate: validate, routeDisplay: !!(options && options.routeDisplay),
        preferCacheWhenOffline: !!(options && options.preferCacheWhenOffline),
    });
}

async function prksOfflineListFetch(listKey, path, signal, options) {
    if (typeof prksOfflineReadList !== 'function') {
        return { value: null, source: 'unavailable', cachedAt: null };
    }
    const opts = options && typeof options === 'object' ? options : {};
    const read = {
        signal: signal,
        domain: opts.domain,
        validate: opts.validate,
        preferCacheWhenOffline: opts.preferCacheWhenOffline === true,
        requestPolicy: opts.routeDisplay === true ? { offlineFallback: true } : undefined,
    };
    if (opts.fresh === true) read.requestPolicy = Object.assign({}, read.requestPolicy, { dedupe: false });
    return await prksOfflineReadList(listKey, path, read);
}

// Server projection bounds; keep aligned with backend/domain/research/research_graph.py.
const PRKS_RESEARCH_GRAPH_MAX_NODES = 2500;
const PRKS_RESEARCH_GRAPH_MAX_EDGES = 7500;
const PRKS_RESEARCH_GRAPH_ROUTES = Object.freeze({
    concept: 'concepts', position: 'positions', argument: 'arguments', work: 'works', person: 'people',
});
const PRKS_RESEARCH_GRAPH_ENDPOINTS = Object.freeze({
    concept_parent: ['concept', 'concept'], argument_position: ['argument', 'position'],
    argument_argument: ['argument', 'argument'], argument_source: ['argument', 'work'],
    mentions_concept: ['work', 'concept'], mentions_argument: ['work', 'argument'],
    work_author: ['person', 'work'],
});

/** Validate both authoritative and cached snapshots before graph code sees them. */
function prksIsResearchGraphSnapshot(value, includePeople) {
    const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
    const nonblank = v => typeof v === 'string' && v.trim().length > 0;
    const optionalString = (v, key) => !Object.prototype.hasOwnProperty.call(v, key) || typeof v[key] === 'string';
    if (!object(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges) || !object(value.meta)) return false;
    const { nodes, edges, meta } = value;
    if (nodes.length > PRKS_RESEARCH_GRAPH_MAX_NODES || edges.length > PRKS_RESEARCH_GRAPH_MAX_EDGES ||
        !Number.isInteger(meta.node_count) || meta.node_count < 0 || meta.node_count !== nodes.length ||
        !Number.isInteger(meta.edge_count) || meta.edge_count < 0 || meta.edge_count !== edges.length ||
        typeof meta.derived_note_edges_available !== 'boolean' ||
        typeof meta.people_included !== 'boolean' || meta.people_included !== includePeople) return false;
    const nodeTypes = new Map();
    for (const n of nodes) {
        if (!object(n) || !nonblank(n.id) || !nonblank(n.record_id) || typeof n.type !== 'string' ||
            !Object.prototype.hasOwnProperty.call(PRKS_RESEARCH_GRAPH_ROUTES, n.type) ||
            typeof n.label !== 'string' || !nonblank(n.route) ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n.record_id) ||
            n.id !== n.type + ':' + n.record_id ||
            n.route !== '#/' + PRKS_RESEARCH_GRAPH_ROUTES[n.type] + '/' + n.record_id ||
            nodeTypes.has(n.id) || (!includePeople && n.type === 'person')) return false;
        if (n.type === 'argument' && n.kind !== 'argument' && n.kind !== 'stance') return false;
        if (n.type === 'work' && !optionalString(n, 'doc_type')) return false;
        nodeTypes.set(n.id, n.type);
    }
    const edgeIds = new Set();
    for (const e of edges) {
        if (!object(e) || !nonblank(e.id) || !nonblank(e.source) || !nonblank(e.target) || typeof e.type !== 'string' ||
            !Object.prototype.hasOwnProperty.call(PRKS_RESEARCH_GRAPH_ENDPOINTS, e.type) ||
            e.id !== e.type + ':' + e.source + '>' + e.target || edgeIds.has(e.id) ||
            (!includePeople && e.type === 'work_author')) return false;
        const pair = PRKS_RESEARCH_GRAPH_ENDPOINTS[e.type];
        if (nodeTypes.get(e.source) !== pair[0] || nodeTypes.get(e.target) !== pair[1]) return false;
        if ((e.type === 'argument_position' || e.type === 'argument_argument') &&
            (!optionalString(e, 'verdict_id') || !optionalString(e, 'verdict_label'))) return false;
        if (e.type === 'argument_source' && !optionalString(e, 'pages')) return false;
        // Canonical aggregates count actual mentions, so count is required and positive.
        if ((e.type === 'mentions_concept' || e.type === 'mentions_argument') &&
            (!Number.isInteger(e.count) || e.count < 1)) return false;
        edgeIds.add(e.id);
    }
    return true;
}

async function prksOfflineResearchGraphFetch(includePeople, signal) {
    const kind = includePeople ? PRKS_OFFLINE_DOMAIN_RESEARCH_GRAPH_PEOPLE : PRKS_OFFLINE_DOMAIN_RESEARCH_GRAPH_CORE;
    const validate = value => prksIsResearchGraphSnapshot(value, includePeople);
    let result;
    try {
        result = await prksOfflineDetailFetch(kind, 'snapshot',
            '/api/research-graph' + (includePeople ? '?people=1' : ''), signal, {
                domain: kind,
                validate,
                // A warmed Graph snapshot is safe to read locally only after
                // the runtime confirms offline state. The shared reader
                // retains domain/coherence/abort/reconnect fencing and uses
                // the server first whenever connectivity is uncertain.
                preferCacheWhenOffline: true,
            });
    } catch (err) {
        if (err && err.status === 413) err.code = 'graph_too_large';
        throw err;
    }
    if (result.source !== 'unavailable' && !validate(result.value)) {
        if (result.source === 'server') throw new Error('Received an unexpected Research Graph response.');
        return { snapshot: null, source: 'unavailable', cachedAt: null };
    }
    /* Work nodes carry Work metadata, so a pending edit has to reach them --
     * the Graph renders a doc-type colour and a Title label from values the
     * server sent before the user changed them. The overlay is applied HERE,
     * so `research-graph.js` receives an effective snapshot and never learns
     * what a durable operation is. The cached snapshot is not rewritten.
     *
     * The pending map is hydrated by the ROUTE, which is where staleness is
     * re-checked after awaiting; this helper only reads it. */
    const withFields = value => (typeof prksEffectiveWorkReferences === 'function'
        ? prksEffectiveWorkReferences(kind, value) : value);
    /* Pending Work-Person links are the Graph's other pending truth: a link
     * made offline has to draw its edge, and an unlink has to hide one. Only
     * the Author role produces edges, and only where the node data to draw
     * them exactly is available -- see `effectiveResearchGraph`. */
    const withRoles = value => (typeof prksEffectiveResearchGraphRoles === 'function'
        ? prksEffectiveResearchGraphRoles(value) : value);
    /* And pending Concept and Position NAMES, which are node labels. Only
     * labels: a node the snapshot does not contain is one the server did not
     * put there, and a Concept or Position created offline is never invented
     * into a projection nobody computed. Edges are structure the projection
     * decides, so a pending reparent moves none of them either. */
    const withValues = value => prksEffectiveResearchGraphLabels(withFields(value));
    if (!result.value || result.source === 'unavailable') {
        return { snapshot: withValues(withRoles(result.value)), source: result.source, cachedAt: result.cachedAt };
    }
    /* The role overlay adds nodes and edges, so it reads the graph alone: a
     * Work that only a Project brings adds no Person to the graph without
     * Projects. The field and name overlays run after the layer joins, so
     * such a record shows its pending values. */
    const layer = await prksResearchGraphProjectsLayer(signal);
    const merged = prksWithProjectsGraphLayer(withRoles(result.value), layer ? layer.value : null,
        { nodes: PRKS_RESEARCH_GRAPH_MAX_NODES, edges: PRKS_RESEARCH_GRAPH_MAX_EDGES });
    const joined = !!layer && !!merged.meta && merged.meta.projects_included === true;
    /* A cached part makes the graph cached data, as old as its oldest read. */
    const ages = [result.source === 'cache' ? result.cachedAt : null, joined && layer.source === 'cache'
        ? layer.cachedAt : null].filter(age => typeof age === 'number');
    const cached = result.source === 'cache' || (joined && layer.source === 'cache');
    return { snapshot: withValues(merged), source: cached ? 'cache' : result.source,
        cachedAt: ages.length ? Math.min.apply(null, ages) : result.cachedAt };
}

/** The Research Projects layer for the Graph with where it was read from, or null: the Graph then shows without Projects. */
async function prksResearchGraphProjectsLayer(signal) {
    const kind = PRKS_OFFLINE_DOMAIN_RESEARCH_GRAPH_PROJECTS;
    try {
        const result = await prksOfflineDetailFetch(kind, 'snapshot', '/api/projects/graph', signal, {
            domain: kind, validate: prksIsProjectsGraphLayer, preferCacheWhenOffline: true });
        if (result.source === 'unavailable') return null;
        if (prksIsProjectsGraphLayer(result.value)) {
            return { value: result.value, source: result.source, cachedAt: result.cachedAt };
        }
        return null;
    } catch (err) {
        if (typeof prksIsAbortError === 'function' && prksIsAbortError(err)) throw err;
        return null;
    }
}

/**
 * Pending renames applied to the labels of nodes the snapshot ALREADY holds.
 *
 * `record_id` is the entity's own id; a node's `id` is the namespaced
 * `<type>:<id>`, because one node list holds several record types.
 */
function prksEffectiveResearchGraphLabels(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.nodes) || !snapshot.nodes.length) return snapshot;
    const rename = function (type, rows) {
        if (typeof rows !== 'function') return null;
        return rows;
    };
    const concepts = rename('concept', typeof prksApplyPendingConceptNames === 'function'
        ? prksApplyPendingConceptNames : null);
    const positions = rename('position', typeof prksApplyPendingPositionNames === 'function'
        ? prksApplyPendingPositionNames : null);
    const arguments2 = rename('argument', typeof prksApplyPendingArgumentNames === 'function'
        ? prksApplyPendingArgumentNames : null);
    if (!concepts && !positions && !arguments2) return snapshot;
    let changed = false;
    const nodes = snapshot.nodes.map(function (node) {
        if (!node || !node.record_id) return node;
        const apply = node.type === 'concept' ? concepts
            : (node.type === 'position' ? positions
                : (node.type === 'argument' ? arguments2 : null));
        if (!apply) return node;
        const renamed = apply([{ id: node.record_id, name: node.label }])[0];
        if (!renamed || renamed.name === node.label) return node;
        changed = true;
        return Object.assign({}, node, { label: renamed.name });
    });
    return changed ? Object.assign({}, snapshot, { nodes: nodes }) : snapshot;
}

const PRKS_CONCEPTS_LIST_KEY =
    typeof PRKS_OFFLINE_CONCEPTS_LIST_KEY === 'string' ? PRKS_OFFLINE_CONCEPTS_LIST_KEY : 'concepts:index';
const PRKS_CONCEPTS_DOMAIN =
    typeof PRKS_OFFLINE_DOMAIN_CONCEPTS === 'string' ? PRKS_OFFLINE_DOMAIN_CONCEPTS : 'concepts';

/**
 * Shape guarantees the old fetchConcepts()/fetchConcept() helpers provided,
 * kept in one place. They are handed to the offline runtime as its `validate`
 * callback so an authoritative response is accepted BEFORE it can be published
 * to the cache -- a reachable server answering 200 with the wrong body must
 * never overwrite a previously good snapshot -- and reused below to judge a
 * cached value.
 */
function prksIsConceptIndexShape(value) {
    return Array.isArray(value);
}

function prksIsConceptShape(value, conceptId) {
    return !!(
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        value.id != null &&
        String(value.id) === String(conceptId)
    );
}

/**
 * A wrong-shaped *server* body is a route error (never a silent empty list); a
 * wrong-shaped *cached* body means the cache is unusable -- "no Concept index
 * was cached", never "No Concepts yet." The runtime drops such a body when the
 * read passes `validate`. Returns the array, or null when no usable index exists.
 */
function prksResolveOfflineConceptIndex(offlineResult) {
    if (!offlineResult || offlineResult.source === 'unavailable') return null;
    if (prksIsConceptIndexShape(offlineResult.value)) return offlineResult.value;
    if (offlineResult.source === 'server') {
        // Normally unreachable: the runtime rejects a bad authoritative shape
        // before it ever returns (or caches) one. Kept as the backstop for a
        // runtime without validator support.
        throw new Error('Received an unexpected Concepts response.');
    }
    return null;
}

/**
 * Same split for one Concept: a bad *server* shape is a route error; a bad
 * *cached* shape makes the cache unavailable rather than a false "Concept not
 * found."
 */
function prksResolveOfflineConcept(offlineResult, conceptId) {
    if (!offlineResult || offlineResult.source === 'unavailable') {
        return { concept: null, unavailable: true };
    }
    const value = offlineResult.value;
    if (value == null) return { concept: null, unavailable: false };
    if (prksIsConceptShape(value, conceptId)) return { concept: value, unavailable: false };
    if (offlineResult.source === 'server') {
        throw new Error('Received an unexpected Concept response.');
    }
    return { concept: null, unavailable: true };
}

const PRKS_POSITIONS_LIST_KEY =
    typeof PRKS_OFFLINE_POSITIONS_LIST_KEY === 'string' ? PRKS_OFFLINE_POSITIONS_LIST_KEY : 'positions:index';
const PRKS_POSITIONS_DOMAIN =
    typeof PRKS_OFFLINE_DOMAIN_POSITIONS === 'string' ? PRKS_OFFLINE_DOMAIN_POSITIONS : 'positions';

/** A row that can actually be linked to: an object carrying a non-blank id. */
function prksHasUsableRowId(row) {
    return !!(
        row &&
        typeof row === 'object' &&
        !Array.isArray(row) &&
        row.id != null &&
        String(row.id).trim()
    );
}

/**
 * Shape guarantees the old fetchPositions()/fetchPosition() helpers provided,
 * applied as the runtime's `validate` callback so an authoritative response is
 * accepted BEFORE it can be published to the cache, and reused to judge a
 * cached value. Only what the server actually promises is required: the detail
 * read model always carries an `arguments` array, while the per-Argument
 * display fields (kind, verdict_label, ...) stay optional.
 */
function prksIsPositionIndexShape(value) {
    if (!Array.isArray(value)) return false;
    return value.every(prksHasUsableRowId);
}

function prksIsPositionShape(value, positionId) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (value.id == null || String(value.id) !== String(positionId)) return false;
    if (!Array.isArray(value.arguments)) return false;
    // Every embedded summary becomes an #/arguments/:id link, so each needs a
    // usable id; the display fields (kind, verdict_label, ...) stay optional
    // because the server does not promise them.
    return value.arguments.every(prksHasUsableRowId);
}

/** Same server/cache split as Concepts: route error vs. unusable cache. */
function prksResolveOfflinePositionIndex(offlineResult) {
    if (!offlineResult || offlineResult.source === 'unavailable') return null;
    if (prksIsPositionIndexShape(offlineResult.value)) return offlineResult.value;
    if (offlineResult.source === 'server') {
        // Normally unreachable: the runtime rejects a bad authoritative shape
        // before it ever returns (or caches) one. Kept as the backstop for a
        // runtime without validator support.
        throw new Error('Received an unexpected Positions response.');
    }
    return null;
}

function prksResolveOfflinePosition(offlineResult, positionId) {
    if (!offlineResult || offlineResult.source === 'unavailable') {
        return { position: null, unavailable: true };
    }
    const value = offlineResult.value;
    if (value == null) return { position: null, unavailable: false };
    if (prksIsPositionShape(value, positionId)) return { position: value, unavailable: false };
    if (offlineResult.source === 'server') {
        throw new Error('Received an unexpected Position response.');
    }
    return { position: null, unavailable: true };
}

const PRKS_ARGUMENTS_LIST_KEY =
    typeof PRKS_OFFLINE_ARGUMENTS_LIST_KEY === 'string' ? PRKS_OFFLINE_ARGUMENTS_LIST_KEY : 'arguments:index';
const PRKS_ARGUMENTS_DOMAIN =
    typeof PRKS_OFFLINE_DOMAIN_ARGUMENTS === 'string' ? PRKS_OFFLINE_DOMAIN_ARGUMENTS : 'arguments';

function prksIsArgumentKind(value) {
    return value === 'argument' || value === 'stance';
}

/**
 * Shape guarantees for the Argument/Stance read models, applied as the
 * runtime's `validate` callback so an authoritative response is accepted BEFORE
 * it can be published to the cache, and reused to judge a cached value.
 *
 * The rule throughout: require what a link or a filter is actually built from
 * (usable ids, the target's `type`, a valid `kind`, the collections the server
 * always sends), and never require a presentational field the server contract
 * leaves optional (verdict_label, work_title, author names, pages, ...).
 */
function prksIsArgumentTargetShape(row) {
    if (!prksHasUsableRowId(row)) return false;
    // `type` decides whether the row links to #/positions/:id or #/arguments/:id.
    return row.type === 'position' || row.type === 'argument';
}

/**
 * One Author row of a source Work. `_work_authors()` canonically supplies the
 * Person id, and the renderer walks every row to build its author label, so a
 * non-object row there is a crash rather than a cosmetic gap. The display
 * fields (first_name, last_name, credit_name) stay optional: any of them may
 * legitimately be empty or absent.
 */
function prksIsArgumentAuthorShape(row) {
    return prksHasUsableRowId(row);
}

function prksIsArgumentSourceShape(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (row.work_id == null || !String(row.work_id).trim()) return false;
    return Array.isArray(row.authors) && row.authors.every(prksIsArgumentAuthorShape);
}

function prksIsArgumentMentionShape(row) {
    return !!(
        row &&
        typeof row === 'object' &&
        !Array.isArray(row) &&
        row.work_id != null &&
        String(row.work_id).trim()
    );
}

function prksIsArgumentResponseShape(row) {
    if (!prksHasUsableRowId(row)) return false;
    return row.kind == null || prksIsArgumentKind(row.kind);
}

/** One row of the complete /api/arguments collection. */
function prksIsArgumentIndexRowShape(row) {
    if (!prksHasUsableRowId(row)) return false;
    // The route filters All/Arguments/Stances locally off this field.
    if (!prksIsArgumentKind(row.kind)) return false;
    if (!Array.isArray(row.targets) || !row.targets.every(prksIsArgumentTargetShape)) return false;
    return Array.isArray(row.sources) && row.sources.every(prksIsArgumentSourceShape);
}

function prksIsArgumentIndexShape(value) {
    if (!Array.isArray(value)) return false;
    return value.every(prksIsArgumentIndexRowShape);
}

function prksIsArgumentShape(value, argumentId) {
    if (!prksHasUsableRowId(value)) return false;
    if (String(value.id) !== String(argumentId)) return false;
    if (!prksIsArgumentKind(value.kind)) return false;
    if (!Array.isArray(value.targets) || !value.targets.every(prksIsArgumentTargetShape)) return false;
    if (!Array.isArray(value.sources) || !value.sources.every(prksIsArgumentSourceShape)) return false;
    if (!Array.isArray(value.responses) || !value.responses.every(prksIsArgumentResponseShape)) return false;
    if (!Array.isArray(value.mentions) || !value.mentions.every(prksIsArgumentMentionShape)) return false;
    return Array.isArray(value.verdicts) && value.verdicts.every(prksHasUsableRowId);
}

/**
 * The complete unfiltered collection is what gets cached, under one key. A
 * `?kind=` route then selects its subset locally, so visiting the Stances tab
 * online still warms the cache for All and Arguments, and switching tabs
 * offline needs no separately cached server-filtered list.
 */
function prksFilterArgumentsByKind(items, filterKind) {
    const list = Array.isArray(items) ? items : [];
    if (filterKind !== 'argument' && filterKind !== 'stance') return list.slice();
    return list.filter(function (row) {
        return row && row.kind === filterKind;
    });
}

/** Same server/cache split as Concepts and Positions: route error vs. unusable cache. */
function prksResolveOfflineArgumentIndex(offlineResult) {
    if (!offlineResult || offlineResult.source === 'unavailable') return null;
    if (prksIsArgumentIndexShape(offlineResult.value)) return offlineResult.value;
    if (offlineResult.source === 'server') {
        // Normally unreachable: the runtime rejects a bad authoritative shape
        // before it ever returns (or caches) one. Kept as the backstop for a
        // runtime without validator support.
        throw new Error('Received an unexpected Arguments response.');
    }
    return null;
}

function prksResolveOfflineArgument(offlineResult, argumentId) {
    if (!offlineResult || offlineResult.source === 'unavailable') {
        return { argument: null, unavailable: true };
    }
    const value = offlineResult.value;
    if (value == null) return { argument: null, unavailable: false };
    if (prksIsArgumentShape(value, argumentId)) return { argument: value, unavailable: false };
    if (offlineResult.source === 'server') {
        throw new Error('Received an unexpected Argument response.');
    }
    return { argument: null, unavailable: true };
}

const PRKS_PEOPLE_LIST_KEY =
    typeof PRKS_OFFLINE_PEOPLE_LIST_KEY === 'string' ? PRKS_OFFLINE_PEOPLE_LIST_KEY : 'people:index';
const PRKS_PEOPLE_DOMAIN =
    typeof PRKS_OFFLINE_DOMAIN_PEOPLE === 'string' ? PRKS_OFFLINE_DOMAIN_PEOPLE : 'people';

/**
 * Shape guarantees for the People read models. As everywhere else: require what
 * the renderer and its links are actually built from -- usable ids on every
 * nested row that becomes a route -- and never a display field the server
 * leaves free to be blank. A Person legitimately has no first name, no
 * biography, no dates and no links.
 */
/**
 * Both `#/people` and `#/people/role/:role` read the COMPLETE collection under
 * one key. Kept as a single helper so a future People route cannot accidentally
 * introduce a second, role-filtered cache.
 */
async function prksOfflinePeopleFetch(signal, options) {
    const result = await prksOfflineListFetch(PRKS_PEOPLE_LIST_KEY, '/api/persons', signal, {
        domain: PRKS_PEOPLE_DOMAIN,
        validate: prksIsPeopleIndexShape,
        preferCacheWhenOffline: !!(options && options.preferCacheWhenOffline),
        routeDisplay: !!(options && options.routeDisplay),
    });
    if (!result || result.source === 'unavailable' || typeof prksEffectivePeople !== 'function') {
        return result;
    }
    let ops = [];
    try {
        if (typeof prksSync !== 'undefined' && prksSync && prksSync.store) {
            ops = await prksSync.store.listOperations();
        }
    } catch (_e) {
        ops = [];
    }
    /* Creations first, then profile edits: a Person created offline and then
     * renamed offline must appear under the NEW name, and the edit overlay can
     * only reach a row the creation overlay has already produced. */
    let value = prksEffectivePeople(result.value, ops);
    if (value && typeof prksEffectivePersonRows === 'function') {
        value = prksEffectivePersonRows(value, ops);
    }
    if (value && typeof prksEffectivePersonGroupChipRows === 'function' &&
        prksPersonGroupChipsAreOverlaid(ops)) {
        value = prksEffectivePersonGroupChipRows(
            value, ops, await prksEffectivePersonGroupCatalogue(ops));
    }
    return value ? Object.assign({}, result, { value: value }) : result;
}

/** Every durable operation, or an empty list when the store cannot be read. */
async function prksDurableOperationsOrNone() {
    try {
        if (typeof prksSync !== 'undefined' && prksSync && prksSync.store) {
            return await prksSync.store.listOperations();
        }
    } catch (_e) { /* an unreadable store overlays nothing */ }
    return [];
}

/** A queue read that keeps failure distinct from an empty queue.
 *  null means the store could not be read. [] means it was read and held nothing. */
async function prksReadDurableOperations() {
    try {
        if (typeof prksSync !== 'undefined' && prksSync && prksSync.store &&
            typeof prksSync.store.listOperations === 'function') {
            const ops = await prksSync.store.listOperations();
            if (Array.isArray(ops)) return ops;
        }
    } catch (_e) { /* a failed read is not an empty queue */ }
    return null;
}

/* A server read cannot say whether it saw a write that settled during it. */
class PrksQueueSettledDuringRead extends Error {
    constructor() {
        super('Pending changes settled during the read.');
        this.name = 'PrksQueueSettledDuringRead';
    }
}

/* Reads that keep meeting settling changes give up rather than show a guess. */
const PRKS_QUEUE_READ_ATTEMPTS = 3;

/** True for an operation that can change a Folder, its contents or its catalogue. */
function prksChangesFolderProjection(op) {
    return !!op && (op.entity_type === 'folder' || op.operation === 'SET_WORK_FOLDER');
}

function prksOperationOpen(op) {
    return op.status !== 'acknowledged' && op.status !== 'conflict' && op.status !== 'discarded';
}

/** True when a Folder operation still open in `before` is settled or gone in `after`. A server read
 *  between the two may predate that commit or refusal, and a gone row may be a commit or a local cancellation. */
function prksQueueSettledDuring(before, after) {
    const now = new Map((after || []).map(op => [op && op.op_id, op]));
    return (before || []).some(op => prksChangesFolderProjection(op) && prksOperationOpen(op) &&
        (!now.has(op.op_id) || !prksOperationOpen(now.get(op.op_id))));
}

/** The queue after a server read that began after `before` was read. Throws PrksQueueSettledDuringRead
 *  when the server read may be stale. null when `strict` and the queue cannot be read; a lenient
 *  caller keeps `before` then. */
async function prksQueueAfterRead(before, strict) {
    const after = await prksReadDurableOperations();
    if (!after) return strict ? null : before;
    if (prksQueueSettledDuring(before, after)) throw new PrksQueueSettledDuringRead();
    return after;
}

/** Run `attempt(before)` with a fresh queue snapshot until no change settles during its server reads. */
async function prksReadAcrossQueue(strict, attempt) {
    for (let tries = 1; ; tries++) {
        const before = strict ? await prksReadDurableOperations() : await prksDurableOperationsOrNone();
        if (!before) throw new Error('Pending changes are unavailable.');
        try {
            return await attempt(before);
        } catch (error) {
            if (!(error instanceof PrksQueueSettledDuringRead) || tries >= PRKS_QUEUE_READ_ATTEMPTS) throw error;
        }
    }
}

/** Publish a successful operation list into the in-memory maps.
 *  A failed read must not call this: setPending([]) marks hydration ready and drops unsynced values. */
/* Keep the read time of `from` on a Work copied from it (the shared
 * `prksSyncReconcile` core stamps reads; a copy would otherwise lose it). */
function prksCarryWorkObservation(from, to) {
    const core = typeof window !== 'undefined' ? window.prksSyncReconcile : null;
    if (from && to && core && typeof core.carryObservation === 'function') core.carryObservation(from, to);
}

function prksApplyReadWorkOperations(ops) {
    if (!Array.isArray(ops)) return false;
    if (typeof prksSetPendingWorkMetadata === 'function') prksSetPendingWorkMetadata(ops);
    if (typeof prksSetPendingWorkRoles === 'function') prksSetPendingWorkRoles(ops);
    if (typeof prksSetPendingPersonNames === 'function') prksSetPendingPersonNames(ops);
    return true;
}

/** The Folder hierarchy this device holds, with pending intent applied. `ops` is null when the queue could not be read. */
async function prksEffectiveFolderRows(rows, ops) {
    if (!Array.isArray(rows) || typeof prksEffectiveFolders !== 'function') return rows;
    const pending = ops === undefined ? await prksReadDurableOperations() : ops;
    return prksWithoutChangedStatusCounts(prksEffectiveFolders(rows, pending || []), pending);
}

function prksUnsentStatusChanges(ops) {
    return ops.filter(op => op && op.operation === 'SET_WORK_METADATA_FIELD' && op.payload &&
        op.payload.field === 'status' && op.status !== 'acknowledged' && op.status !== 'discarded');
}

/** The status counts are the server's: a Folder whose Work has an unsent status has none, and no Folder has them while the queue cannot tell. */
async function prksWithoutChangedStatusCounts(rows, ops) {
    if (!ops) return rows.map(row => row && row.status_counts !== undefined ? { ...row, status_counts: undefined } : row);
    const works = new Set(prksUnsentStatusChanges(ops).map(op => op.entity_id));
    if (!works.size || !rows.some(row => row && row.status_counts !== undefined)) return rows;
    const held = await Promise.all([...works].map(id => prksOfflinePeekEntity('work', id).catch(() => null)));
    const folders = new Set(held.map(work => work ? work.folder_id : undefined));
    // null is a Work without a Folder; without the field, its Folder is not known.
    const unknown = folders.has(undefined);
    return rows.map(row => {
        if (!row || row.status_counts === undefined || (!unknown && !folders.has(row.id))) return row;
        const { status_counts: _counts, ...rest } = row;
        return rest;
    });
}

/** A server Folder detail as this device shows it: pending filings, moves and edits applied.
 *  `before` is the queue read before the detail. Throws PrksQueueSettledDuringRead when the detail may be stale. */
async function prksProjectFolderDetail(serverFolder, before, options) {
    const opts = options || {};
    const stale = opts.stale || (() => false);
    /* The browse catalogue is read only when a filing is pending: it is the
     * one place a row for a file moved in can come from, and a device with
     * nothing pending must not pay for it. */
    let filedWorks = null;
    async function readFiledWorks() {
        const browse = await prksOfflineWorksBrowseFetch(opts.signal, { routeDisplay: opts.routeDisplay === true });
        filedWorks = prksResolveOfflineWorksBrowse(browse) || [];
    }
    if (prksPendingWorkFolders(before).size) await readFiledWorks();
    if (stale()) return null;
    let ops = await prksQueueAfterRead(before, opts.requireIncoming === true);
    if (stale()) return null;
    if (!ops) throw new Error('Pending changes are unavailable.');
    if (prksPendingWorkFolders(ops).size && !filedWorks) {
        // A filing that arrived during the reads needs the browse rows, and may settle during that read too.
        await readFiledWorks();
        if (stale()) return null;
        ops = await prksQueueAfterRead(ops, opts.requireIncoming === true);
        if (stale()) return null;
        if (!ops) throw new Error('Pending changes are unavailable.');
    }
    const filings = prksPendingWorkFolders(ops);
    filedWorks = filedWorks || [];
    if (opts.requireIncoming) {
        const shown = new Set([...(serverFolder.works || []), ...filedWorks].map(work => String(work && work.id)));
        for (const [workId, folderId] of filings) {
            if (folderId === serverFolder.id && !shown.has(workId)) {
                throw new Error('The works catalogue cannot show a Work filed here.');
            }
        }
    }
    let folder = prksEffectiveFolderDetail(serverFolder, ops, filedWorks);
    // A queued move changes parent_id before the server's nested parent link
    // catches up. Project both from the same snapshot.
    if (folder && folder.parent_id !== serverFolder.parent_id) {
        const parentId = folder.parent_id;
        const catalogue = parentId ? await prksEffectiveFolderCatalogue(ops) : [];
        if (stale()) return null;
        if (parentId) {
            // The catalogue is one more server read: a Folder change that settles or arrives during it is projected again.
            const latest = await prksQueueAfterRead(ops, opts.requireIncoming === true);
            if (stale()) return null;
            if (!latest) throw new Error('Pending changes are unavailable.');
            const was = new Map(ops.filter(prksChangesFolderProjection).map(op => [op.op_id, op.status]));
            if (latest.some(op => prksChangesFolderProjection(op) && was.get(op.op_id) !== op.status)) {
                throw new PrksQueueSettledDuringRead();
            }
        }
        const parent = catalogue.find(row => row.id === parentId);
        folder = { ...folder, parent: parentId ? { id: parentId, title: parent?.title || parentId } : null };
    }
    return folder;
}

/** The same overlay, reading the hierarchy from cache for a caller that has none. */
async function prksEffectiveFolderCatalogue(ops, options) {
    const opts = options || {};
    const strict = opts.requireAvailable === true;
    async function readList() {
        try {
            const result = await prksOfflineReadList(PRKS_FOLDERS_LIST_KEY, '/api/folders', {
                domain: PRKS_FOLDERS_DOMAIN, validate: prksIsFoldersIndexShape,
            });
            /* A malformed catalogue must never be mistaken for an empty one:
             * bulk 'No folder' would unfile selected Works without showing the
             * real choices. */
            if (result && result.source !== 'unavailable' && prksIsFoldersIndexShape(result.value)) {
                return { rows: result.value, source: result.source || 'network' };
            }
            if (strict) throw new Error('Folder catalogue is unavailable.');
        } catch (error) {
            if (strict) throw error;
        }
        return { rows: [], source: 'unavailable' };
    }
    let read;
    let pending = ops;
    if (pending) {
        read = await readList();
    } else {
        // The queue on both sides of the list: a create that commits or is refused during the list read is seen.
        pending = await prksReadAcrossQueue(strict, async (before) => {
            read = await readList();
            const after = await prksQueueAfterRead(before, strict);
            if (!after) throw new Error('Pending changes are unavailable.');
            return after;
        });
    }
    const effective = await prksEffectiveFolderRows(read.rows, pending);
    return opts.withSource ? { rows: effective, source: read.source } : effective;
}

/** The Position list this device holds, with pending intent applied. */
async function prksEffectivePositionRows(rows, ops) {
    if (!Array.isArray(rows) || typeof prksEffectivePositions !== 'function') return rows;
    return prksEffectivePositions(rows, ops || await prksDurableOperationsOrNone());
}

/** The same overlay, reading the list from cache for a caller that has none. */
async function prksEffectivePositionCatalogue(ops) {
    let rows = [];
    try {
        const cached = await prksOfflineReadList(PRKS_POSITIONS_LIST_KEY, '/api/positions', {});
        rows = cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (_e) { rows = []; }
    return await prksEffectivePositionRows(rows, ops);
}

/** Complete Argument/Stance collection with durable construction/edit/delete. */
async function prksEffectiveArgumentRows(rows, ops) {
    if (!Array.isArray(rows) || typeof prksEffectiveArguments !== 'function') return rows;
    return prksEffectiveArguments(rows, ops || await prksDurableOperationsOrNone());
}

/** Same overlay for synchronous pickers, reading one complete cached catalogue. */
async function prksEffectiveArgumentCatalogue(ops) {
    let rows = [];
    try {
        const cached = await prksOfflineReadList(PRKS_ARGUMENTS_LIST_KEY, '/api/arguments', {});
        rows = cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (_e) { rows = []; }
    return await prksEffectiveArgumentRows(rows, ops);
}

/** One Position or Argument as its own page reads it, or null when this device does not hold it. */
async function prksNamedRecord(id, isPosition, ops) {
    const kind = isPosition ? 'position' : 'argument';
    const read = await prksOfflineDetailFetch(kind, id, '/api/' + kind + 's/' + encodeURIComponent(id), null, {
        domain: isPosition ? PRKS_POSITIONS_DOMAIN : PRKS_ARGUMENTS_DOMAIN,
        preferCacheWhenOffline: true,
        validate: value => (isPosition ? prksIsPositionShape(value, id) : prksIsArgumentShape(value, id)),
    }).catch(() => null);
    if (!read || !read.value) return null;
    const overlay = isPosition ? prksEffectivePositionDetail : prksEffectiveArgumentDetail;
    return overlay(read.value, ops);
}

const PRKS_PREVIEW_READS = {
    work: {
        path: '/api/works/',
        valid: prksIsWorkKeyValue,
        deleted: ops => prksPendingWorkDeletions(ops),
        created: (id, ops) => {
            const op = prksPendingWorkCreates(ops).find(row => row.entity_id === id);
            return op ? prksPendingWorkDetail(op) : null;
        },
        effective: async work => {
            await prksHydratePendingWorkMetadata();
            return prksEffectiveWorkDetailRoles(prksEffectiveWorkSync(work));
        },
    },
    person: {
        path: '/api/persons/',
        domain: PRKS_PEOPLE_DOMAIN,
        valid: prksIsPersonKeyValue,
        deleted: ops => prksPendingPersonDeletions(ops),
        created: prksPendingCreatedPerson,
        effective: async (person, ops) => {
            await prksHydratePendingWorkMetadata();
            const own = prksEffectivePersonFields(person, ops);
            return Object.assign({}, own, { works: prksEffectivePersonWorks(own, own.works) });
        },
    },
    concept: {
        path: '/api/concepts/',
        domain: PRKS_CONCEPTS_DOMAIN,
        valid: prksIsConceptShape,
        deleted: ops => prksPendingConceptDeletions(ops),
        created: prksPendingCreatedConcept,
        effective: (concept, ops) => prksEffectiveConceptDetail(concept, ops, []),
    },
    argument: {
        path: '/api/arguments/',
        domain: PRKS_ARGUMENTS_DOMAIN,
        valid: prksIsArgumentShape,
        deleted: ops => prksPendingArgumentDeletions(ops),
        created: prksPendingCreatedArgument,
        effective: async (argument, ops) => {
            const own = prksEffectiveArgumentDetail(argument, ops);
            return Object.assign({}, own, { targets: await prksNameArgumentTargets(own.targets, ops) });
        },
    },
};

/**
 * One record as its own page shows it, for a short look from a link to it.
 * `gone` is true when the record is not in the Library, and false when this device cannot tell.
 */
async function prksRecordPreview(kind, id, signal) {
    const reads = PRKS_PREVIEW_READS[kind];
    const ops = await prksDurableOperationsOrNone();
    if (reads.deleted(ops).has(id)) return { record: null, gone: true };
    let record = reads.created(id, ops);
    if (!record) {
        const read = await prksOfflineDetailFetch(kind, id, reads.path + encodeURIComponent(id), signal, {
            domain: reads.domain, preferCacheWhenOffline: true, validate: value => reads.valid(value, id),
        });
        if (!read.value) return { record: null, gone: read.source === 'server' };
        record = read.value;
    }
    return { record: await reads.effective(record, ops), gone: false };
}
window.prksRecordPreview = prksRecordPreview;

/**
 * Names for the rows an unsent change put on an Argument or Position page.
 * The change carries ids only; the cached lists and pages hold the names.
 */
async function prksNameArgumentRows(rows, ops) {
    if (!Array.isArray(rows)) return rows;
    const isPosition = row => row.type === 'position';
    const unnamed = rows.filter(row => row && !row.name);
    if (!unnamed.length) return rows;
    const [args, positions] = await Promise.all([
        unnamed.some(row => !isPosition(row)) ? prksEffectiveArgumentCatalogue(ops) : [],
        unnamed.some(isPosition) ? prksEffectivePositionCatalogue(ops) : [],
    ]);
    const inList = row => ((isPosition(row) ? positions : args) || []).find(item => item && item.id === row.id);
    // A record that was opened by its address can be here without its list.
    const details = new Map(await Promise.all(unnamed.filter(row => !inList(row)).map(
        async row => [row, await prksNamedRecord(row.id, isPosition(row), ops)])));
    return rows.map(row => {
        if (!row || row.name) return row;
        const known = inList(row) || details.get(row);
        if (!known) return row;
        return Object.assign({}, row, { name: known.name }, isPosition(row) ? {} : { kind: known.kind });
    });
}

/** Every file of the Library as this device shows it, changes that wait included; null when it has no list. */
async function prksKnownWorks() {
    await prksHydratePendingWorkMetadata();
    return prksEffectiveBrowseRows(
        prksResolveOfflineWorksBrowse(await prksOfflineWorksBrowseFetch(undefined, { preferCacheWhenOffline: true })), 'works-browse');
}

/** The same, with an empty list when this device has none. */
async function prksWorksWithStatus() {
    return await prksKnownWorks() || [];
}
window.prksWorksWithStatus = prksWorksWithStatus;

/** Every person and every file as this device shows them, for the timeline; null when one of the two lists cannot be read. */
async function prksPeopleAndWorks() {
    const [people, works] = await Promise.all([
        prksOfflinePeopleFetch(undefined, { preferCacheWhenOffline: true }), prksKnownWorks()]);
    return people && Array.isArray(people.value) && works ? { people: people.value, works } : null;
}
window.prksPeopleAndWorks = prksPeopleAndWorks;

/** The same for source rows: an unsent citation carries only the ids of its Work and its Passage. */
async function prksNameArgumentSources(rows, ops) {
    if (!Array.isArray(rows)) return rows;
    const listed = window.prksSourcesWithPendingPassageTitles(rows, ops);
    const sources = await Promise.all(listed.map(async row => {
        if (!row || !row.passage_id || row.passage) return row;
        const found = await window.prksLocatePassage(String(row.passage_id), String(row.work_id));
        return found.row ? Object.assign({}, row, { passage: found.row }) : row;
    }));
    if (sources.every(row => !row || row.work_title)) return sources;
    let works = [];
    try {
        works = await prksWorksWithStatus();
    } catch (_e) { works = []; }
    return sources.map(row => {
        const known = row && !row.work_title && works.find(work => work && work.id === row.work_id);
        return known ? Object.assign({}, row, { work_title: known.title }) : row;
    });
}

/** Targets with the names that this device knows, pending renames included. */
async function prksNameArgumentTargets(targets, ops) {
    prksSetPendingArgumentNames(ops);
    prksSetPendingPositionNames(ops);
    return prksApplyPendingPositionNamesToTargets(prksApplyPendingArgumentNamesToTargets(
        await prksNameArgumentRows(targets, ops)));
}

/** List rows whose sources and targets all have the names that this device knows. */
async function prksNameArgumentLinks(rows, ops) {
    return await Promise.all(rows.map(async row => Object.assign({}, row, {
        targets: await prksNameArgumentTargets(row.targets, ops),
        sources: await prksNameArgumentSources(row.sources, ops),
    })));
}

/** The Arguments and Stances that cite a Work, with this device's pending changes; null when it has no list. */
async function prksArgumentsCitingWork(workId) {
    const ops = await prksDurableOperationsOrNone();
    const listed = prksResolveOfflineArgumentIndex(await prksOfflineListFetch(
        PRKS_ARGUMENTS_LIST_KEY, '/api/arguments', undefined,
        { domain: PRKS_ARGUMENTS_DOMAIN, validate: prksIsArgumentIndexShape }));
    const citing = (await prksEffectiveArgumentRows(listed || [], ops))
        .filter(row => (row.sources || []).some(source => source.work_id === workId));
    if (!listed && !citing.length) return null;
    return await prksNameArgumentLinks(citing, ops);
}

/** Full safe detail for an Argument that exists only in CREATE_ARGUMENT. */
function prksPendingCreatedArgument(argumentId, ops) {
    if (typeof prksPendingArgumentCreates !== 'function') return null;
    const op = prksPendingArgumentCreates(ops).find(row => row.entity_id === argumentId);
    if (!op) return null;
    return typeof prksArgumentDetailFromOp === 'function'
        ? prksArgumentDetailFromOp(op) : prksArgumentRowFromOp(op);
}

/** A Position that exists only because of an unsynchronized creation. */
function prksPendingCreatedPosition(positionId, ops) {
    if (typeof prksPendingPositionCreates !== 'function') return null;
    const op = prksPendingPositionCreates(ops).find(row => row.entity_id === positionId);
    return op ? prksPositionRowFromOp(op) : null;
}

/** The Concept vocabulary this device holds, with pending intent applied. */
async function prksEffectiveConceptRows(rows, ops) {
    if (!Array.isArray(rows) || typeof prksEffectiveConcepts !== 'function') return rows;
    return prksEffectiveConcepts(rows, ops || await prksDurableOperationsOrNone());
}

/** The same overlay, reading the vocabulary from cache for a caller that has none. */
async function prksEffectiveConceptCatalogue(ops) {
    let rows = [];
    try {
        const cached = await prksOfflineReadList(PRKS_CONCEPTS_LIST_KEY, '/api/concepts', {});
        rows = cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (_e) { rows = []; }
    return await prksEffectiveConceptRows(rows, ops);
}

/**
 * A Concept that exists only because of an unsynchronized creation.
 *
 * Its empty aliases, parents and children are the truth rather than a
 * placeholder: nothing the server holds can point at a Concept it has never
 * heard of. The route's own overlay then applies whatever this device has
 * since decided about it.
 */
function prksPendingCreatedConcept(conceptId, ops) {
    if (typeof prksPendingConceptCreates !== 'function') return null;
    const op = prksPendingConceptCreates(ops).find(row => row.entity_id === conceptId);
    return op ? prksConceptRowFromOp(op) : null;
}

/** The Playlist catalogue this device holds, with pending intent applied. */
async function prksEffectivePlaylistRows(rows, ops) {
    if (!Array.isArray(rows) || typeof prksEffectivePlaylists !== 'function') return rows;
    return prksEffectivePlaylists(rows, ops || await prksDurableOperationsOrNone());
}

/** The same overlay, reading the catalogue from cache for a caller that has none. */
async function prksEffectivePlaylistCatalogue(ops) {
    let rows = [];
    try {
        const cached = await prksOfflineReadList(PRKS_PLAYLISTS_LIST_KEY, '/api/playlists', {});
        rows = cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (_e) { rows = []; }
    return await prksEffectivePlaylistRows(rows, ops);
}

/**
 * A Playlist that exists only because of an unsynchronized creation.
 *
 * Its empty `items` are the truth rather than a placeholder: nothing the
 * server holds can be in a playlist it has never heard of. The route's own
 * overlay then adds whatever this device has since put in it.
 */
function prksPendingCreatedPlaylist(playlistId, ops) {
    if (typeof prksPendingPlaylistCreates !== 'function') return null;
    const op = prksPendingPlaylistCreates(ops).find(row => row.entity_id === playlistId);
    return op ? prksPlaylistRowFromOp(op) : null;
}

/** A Folder that exists only because of an unsynchronized creation in `ops`. */
async function prksPendingCreatedFolder(folderId, ops) {
    if (typeof prksPendingFolderCreates !== 'function') return null;
    const op = prksPendingFolderCreates(ops).find(row => row.entity_id === folderId);
    if (!op) return null;
    const row = prksFolderRowFromOp(op);
    if (!row) return null;
    const catalogue = await prksEffectiveFolderCatalogue(ops);
    const parent = row.parent_id
        ? (catalogue || []).find(f => f && f.id === row.parent_id) : null;
    return Object.assign({}, row, {
        works: [], tags: [],
        children: (catalogue || []).filter(f => f && f.parent_id === row.id),
        parent: parent ? { id: parent.id, title: parent.title } : null,
    });
}

/** The People index rows this device holds, or an empty list. */
async function prksCachedPeopleRows() {
    try {
        const cached = await prksOfflineReadList(PRKS_PEOPLE_LIST_KEY, '/api/persons', {});
        return cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (_e) { return []; }
}

/** The Group catalogue this device holds, with pending intent applied. */
async function prksEffectivePersonGroupRows(rows, ops) {
    if (!Array.isArray(rows) || typeof prksEffectivePersonGroups !== 'function') return rows;
    return prksEffectivePersonGroups(rows, ops || await prksDurableOperationsOrNone());
}

/** The same overlay, reading the catalogue from cache for a caller that has none. */
async function prksEffectivePersonGroupCatalogue(ops) {
    let rows = [];
    try {
        const cached = await prksOfflineReadList(
            PRKS_PERSON_GROUPS_LIST_KEY, '/api/person-groups',
            { domain: PRKS_PERSON_GROUPS_DOMAIN, validate: prksIsPersonGroupsIndexShape });
        rows = cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (_e) { rows = []; }
    return await prksEffectivePersonGroupRows(rows, ops);
}

/**
 * One Group's detail, with this device's pending fields and membership.
 *
 * The People index supplies the rows for anyone added while unsynchronized:
 * the operation names an id, a member chip renders a profile name, and
 * inventing one here would put a value in front of the user that nothing
 * canonical ever said.
 */
async function prksEffectivePersonGroupRecord(group) {
    if (!group || typeof prksEffectivePersonGroupDetail !== 'function') return group;
    const ops = await prksDurableOperationsOrNone();
    /* The People index is only needed to NAME someone added while
     * unsynchronized, so a device with nothing pending never reads it. */
    const memberships = prksPendingPersonGroupMemberships(ops);
    /* Likewise the catalogue only names the parent of a pending move. */
    const catalogue = typeof prksPersonGroupHasPendingMove === 'function' &&
        prksPersonGroupHasPendingMove(ops, group.id)
        ? await prksEffectivePersonGroupCatalogue(ops) : [];
    if (!memberships.size) return prksEffectivePersonGroupDetail(group, ops, [], catalogue);
    const people = await prksCachedPeopleRows();
    return prksEffectivePersonGroupDetail(group, ops,
        typeof prksEffectivePeople === 'function'
            ? prksEffectivePeople(people, ops) || people : people, catalogue);
}

/** A Group that exists only because of an unsynchronized creation in `ops`. */
async function prksPendingCreatedPersonGroup(groupId, ops) {
    if (typeof prksPendingPersonGroupCreates !== 'function') return null;
    const op = prksPendingPersonGroupCreates(ops).find(row => row.entity_id === groupId);
    if (!op) return null;
    const row = prksPersonGroupRowFromOp(op);
    if (!row) return null;
    const catalogue = await prksEffectivePersonGroupCatalogue(ops);
    const parent = row.parent_id
        ? (catalogue || []).find(g => g && g.id === row.parent_id) : null;
    const detail = Object.assign({}, row, {
        members: [], children: (catalogue || []).filter(g => g && g.parent_id === row.id),
        parent: parent ? { id: parent.id, name: parent.name } : null,
    });
    return await prksEffectivePersonGroupRecord(detail);
}

/**
 * A Person detail, acknowledged plus this device's intent, with no refetch.
 *
 * The record a component is holding is already EFFECTIVE, so re-overlaying it
 * would keep a membership this device has since cancelled -- the overlay can
 * add and remove, but it cannot restore what an earlier overlay removed. The
 * acknowledged record is the only sound starting point.
 */
async function prksPersonRecordFor(personId) {
    let cached = null;
    /* Prefer the disposable cache snapshot. A network read-through here can
     * race a just-sent durable ACK: the GET may leave before the server write
     * is visible, return the pre-mutation body, and — once the op has already
     * been reconciled and retired — paint that stale body with nothing left
     * to overlay. The cache is what reconcile just patched (or what the
     * pending op still overlays). */
    try {
        if (typeof prksOfflinePeekEntity === 'function') {
            cached = await prksOfflinePeekEntity('person', personId);
        }
    } catch (_e) { cached = null; }
    if (!cached) {
        try {
            const result = await prksOfflineReadEntity('person', personId,
                '/api/persons/' + encodeURIComponent(personId),
                { validate: value => prksIsPersonKeyValue(value, personId) });
            cached = result && result.value;
        } catch (_e) { cached = null; }
    }
    /* A merged-away Person's key holds a redirect to the Person kept, not this record. */
    if (cached && prksMergedPersonTarget(personId, cached)) return null;
    if (!cached) return prksPendingCreatedPerson(personId, await prksDurableOperationsOrNone());
    return await prksEffectivePersonRecord(cached);
}

/**
 * A Group detail, acknowledged plus this device's intent, with no refetch.
 *
 * The record a component is holding is already EFFECTIVE, so re-overlaying it
 * would keep a membership this device has since cancelled -- the overlay can
 * add and remove, but it cannot restore what an earlier overlay removed. The
 * acknowledged record is the only sound starting point.
 */
async function prksPersonGroupRecordFor(groupId) {
    let cached = null;
    /* Same cache-first rule as prksPersonRecordFor: a read-through GET can
     * race a just-acknowledged durable write and return a pre-mutation body
     * after the op has already retired. */
    try {
        if (typeof prksOfflinePeekEntity === 'function') {
            cached = await prksOfflinePeekEntity('person-group', groupId);
        }
    } catch (_e) { cached = null; }
    if (!cached) {
        /* The server cannot have a group whose creation is still queued, so
         * a read would only answer 404. */
        const pending = await prksPendingCreatedPersonGroup(groupId, await prksDurableOperationsOrNone());
        if (pending) return pending;
        try {
            const result = await prksOfflineReadEntity('person-group', groupId,
                '/api/person-groups/' + encodeURIComponent(groupId),
                { validate: value => prksIsPersonGroupShape(value, groupId) });
            cached = result && result.value;
        } catch (_e) { cached = null; }
    }
    if (!cached) return null;
    return await prksEffectivePersonGroupRecord(cached);
}

/** A Person record with this device's unsynchronized group memberships. */
async function prksEffectivePersonGroupChipsFor(person, ops) {
    if (!person || typeof prksEffectivePersonGroupChips !== 'function') return person;
    const operations = ops || await prksDurableOperationsOrNone();
    if (!prksPersonGroupChipsAreOverlaid(operations)) return person;
    return prksEffectivePersonGroupChips(person, operations,
        await prksEffectivePersonGroupCatalogue(operations));
}

/** A Person record with this device's unsynchronized profile edits applied. */
async function prksEffectivePersonRecord(person) {
    if (!person || typeof prksEffectivePersonFields !== 'function') return person;
    const ops = await prksDurableOperationsOrNone();
    return await prksEffectivePersonGroupChipsFor(
        prksEffectivePersonFields(person, ops), ops);
}

function prksIsPersonGroupRowShape(row) {
    // The id becomes #/people/groups/:id.
    return prksHasUsableRowId(row);
}

function prksIsOptionalString(value) {
    return value == null || typeof value === 'string';
}

const PRKS_PERSON_OPTIONAL_STRING_FIELDS = [
    'first_name',
    'last_name',
    'aliases',
    'about',
    'image_url',
    'link_wikipedia',
    'link_stanford_encyclopedia',
    'link_iep',
    'links_other',
    'birth_date',
    'death_date',
];

function prksIsPersonScalarShape(person) {
    if (!person || typeof person !== 'object' || Array.isArray(person)) return false;
    return PRKS_PERSON_OPTIONAL_STRING_FIELDS.every((field) => prksIsOptionalString(person[field]));
}

function prksIsPersonWorkRowShape(row) {
    // The id becomes #/works/:id. Most card display fields safely coerce their
    // values, but the year fallback directly applies string operations.
    if (!prksHasUsableRowId(row)) return false;
    return prksIsOptionalString(row.year) && prksIsOptionalString(row.published_date);
}

function prksIsAssignedRoleShape(value) {
    // Canonical data can carry roles beyond the navigable filter set (e.g.
    // 'Mentioned'), so accept any string rather than an allow-list.
    return typeof value === 'string';
}

function prksIsPeopleIndexRowShape(row) {
    if (!prksHasUsableRowId(row)) return false;
    if (!prksIsPersonScalarShape(row)) return false;
    if (!Array.isArray(row.assigned_roles) || !row.assigned_roles.every(prksIsAssignedRoleShape)) {
        return false;
    }
    return Array.isArray(row.groups) && row.groups.every(prksIsPersonGroupRowShape);
}

function prksIsPeopleIndexShape(value) {
    if (!Array.isArray(value)) return false;
    return value.every(prksIsPeopleIndexRowShape);
}

function prksIsPersonShape(value, personId) {
    if (!prksHasUsableRowId(value)) return false;
    if (String(value.id) !== String(personId)) return false;
    if (!prksIsPersonScalarShape(value)) return false;
    if (!Array.isArray(value.works) || !value.works.every(prksIsPersonWorkRowShape)) return false;
    if (typeof prksPersonFieldRevisions === 'function' && !prksPersonFieldRevisions(value)) return false;
    return Array.isArray(value.groups) && value.groups.every(prksIsPersonGroupRowShape);
}

/**
 * The Person a merged-away route id now reads as, or null. The read of a
 * merged-away id answers with the target and `merged_from`.
 */
function prksMergedPersonTarget(personId, value) {
    if (!value || typeof value !== 'object' || value.merged_from !== personId) return null;
    return typeof value.id === 'string' && value.id !== personId && prksIsPersonShape(value, value.id)
        ? value.id : null;
}

/** A Person's cache key holds the Person or, once merged away, the redirect to the Person kept. */
function prksIsPersonKeyValue(value, personId) {
    return prksIsPersonShape(value, personId) || !!prksMergedPersonTarget(personId, value);
}

/** A Work's cache key holds the Work or, once merged away, the Work kept with `merged_from`. */
function prksIsWorkKeyValue(value, workId) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (typeof value.id !== 'string' || !value.id || typeof value.title !== 'string') return false;
    return value.id === workId || (value.merged_from === workId && value.id !== workId);
}

/** True when `value` is a merged-away Person's redirect: the tab then opens the Person kept. */
function prksFollowMergedPerson(ctx, personId, value, internalRefresh) {
    const target = prksMergedPersonTarget(personId, value);
    if (!target || typeof prksNavigate !== 'function') return false;
    prksNavigate('#/people/' + encodeURIComponent(target),
        { replace: true, tabId: ctx.tabId, internalRefresh: internalRefresh });
    return true;
}

const PRKS_PERSON_GROUPS_LIST_KEY = 'person-groups:index';
const PRKS_PERSON_GROUPS_DOMAIN = 'person-groups';

function prksIsGroupCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function prksIsPersonGroupSummaryShape(group) {
    return prksHasUsableRowId(group) &&
        prksIsOptionalString(group.name) && prksIsOptionalString(group.description) &&
        (group.parent_id === null ||
            (typeof group.parent_id === 'string' && !!group.parent_id.trim())) &&
        prksIsGroupCount(group.member_count);
}

function prksIsPersonGroupsIndexShape(value) {
    return Array.isArray(value) && value.every((group) =>
        prksIsPersonGroupSummaryShape(group) && prksIsGroupCount(group.child_count));
}

function prksIsPersonGroupShape(value, groupId) {
    if (!prksIsPersonGroupSummaryShape(value) || String(value.id) !== String(groupId)) return false;
    if (value.parent !== null && !(prksHasUsableRowId(value.parent) &&
        prksIsOptionalString(value.parent.name))) return false;
    return Array.isArray(value.children) && value.children.every(prksIsPersonGroupSummaryShape) &&
        Array.isArray(value.members) && value.members.every(prksIsPeopleIndexRowShape);
}

function prksResolveOfflinePersonGroupsIndex(result) {
    if (!result || result.source === 'unavailable') return null;
    if (prksIsPersonGroupsIndexShape(result.value)) return result.value;
    if (result.source === 'server') throw new Error('Received an unexpected Person Groups response.');
    return null;
}

function prksResolveOfflinePersonGroup(result, groupId) {
    if (!result || result.source === 'unavailable') return { group: null, unavailable: true };
    if (result.source === 'server' && result.value === null) return { group: null, unavailable: false };
    if (prksIsPersonGroupShape(result.value, groupId)) return { group: result.value, unavailable: false };
    if (result.source === 'server') throw new Error('Received an unexpected Person Group response.');
    return { group: null, unavailable: true };
}

/* ---------------------------------------------------------------------------
 * Browse projections. Three independent caches, NOT one catalog: a single one
 * carrying `last_opened_at` would let merely opening a Work invalidate the
 * Progress/Types/Recently-added caches too. Each is a compact server
 * projection -- not the full Work summary -- so these validators protect the
 * browse card contract and each route's own extra field, nothing more.
 * ------------------------------------------------------------------------ */
const PRKS_WORKS_BROWSE_LIST_KEY = 'works-browse:index';
const PRKS_WORKS_BROWSE_DOMAIN = 'works-browse';
const PRKS_RECENT_LIST_KEY = 'recent:index';
const PRKS_RECENT_DOMAIN = 'recent';
const PRKS_RECENTLY_ADDED_LIST_KEY = 'recently-added:index';
const PRKS_RECENTLY_ADDED_DOMAIN = 'recently-added';

/** Non-negative integer, or absent/null. Used for byte and page counts. */
function prksIsOptionalNonNegativeInteger(value) {
    return value == null ||
        (typeof value === 'number' && Number.isFinite(value) &&
         Number.isInteger(value) && value >= 0);
}

/** `folder_id` must be PRESENT on a Recently-added row: the projection always
 *  selects it and spells "no folder" as an explicit null, so an absent field
 *  would silently read as unfiled. Same rule as Folder `parent_id`. */
function prksIsBrowseFolderId(row) {
    if (!Object.prototype.hasOwnProperty.call(row, 'folder_id')) return false;
    const value = row.folder_id;
    return value === null || (typeof value === 'string' && !!value.trim());
}

/* Shared by all three: exactly what PrksWorkCard
 * dereference, plus the source fields prksInferWorkSourceKind() reads.
 * `file_size_bytes` is fed to Number(), so a wrong type there renders
 * "NaN MB" from cache. */
function prksIsBrowseCardRowShape(row) {
    if (!prksHasUsableRowId(row)) return false;
    return prksIsOptionalString(row.title) && prksIsOptionalString(row.status) &&
        prksIsOptionalString(row.doc_type) && prksIsOptionalString(row.file_path) &&
        prksIsOptionalString(row.source_kind) && prksIsOptionalString(row.source_url) &&
        prksIsOptionalString(row.thumb_url) && prksIsOptionalString(row.author_text) &&
        prksIsOptionalString(row.provider) && prksIsOptionalString(row.provider_id) &&
        prksIsOptionalString(row.year) && prksIsOptionalString(row.published_date) &&
        prksIsOptionalString(row.linked_authors) && prksIsOptionalString(row.primary_author) &&
        prksIsOptionalString(row.primary_editor) && prksIsOptionalString(row.copy_kind) &&
        prksIsOptionalNonNegativeInteger(row.thumb_page) &&
        prksIsOptionalNonNegativeInteger(row.file_size_bytes);
}

/* #/progress renders `abstract_excerpt` under each card, so it must be present
 * and a string -- the server always projects it (COALESCE + SUBSTR). */
function prksIsWorksBrowseRowShape(row) {
    if (!prksIsBrowseCardRowShape(row)) return false;
    if (!Object.prototype.hasOwnProperty.call(row, 'abstract_excerpt')) return false;
    // Pending folder filings search publisher. Older snapshots predate this field.
    return typeof row.abstract_excerpt === 'string' && prksIsOptionalString(row.publisher);
}

function prksIsWorksBrowseIndexShape(value) {
    return Array.isArray(value) && value.every(prksIsWorksBrowseRowShape);
}

/* #/recent renders `Last opened: <date>` from this field and the canonical
 * projection selects only rows where it is NOT NULL, so a row without a usable
 * one is a malformed payload rather than a sparse record. */
function prksIsRecentRowShape(row) {
    return prksIsBrowseCardRowShape(row) &&
        typeof row.last_opened_at === 'string' && !!row.last_opened_at.trim();
}

function prksIsRecentIndexShape(value) {
    return Array.isArray(value) && value.every(prksIsRecentRowShape);
}

/* Recently added renders `Added <date>` from created_at and filters locally
 * over publisher and the folder title it resolves through folder_id. */
function prksIsRecentlyAddedRowShape(row) {
    return prksIsBrowseCardRowShape(row) &&
        typeof row.created_at === 'string' && !!row.created_at.trim() &&
        prksIsOptionalString(row.publisher) && prksIsBrowseFolderId(row);
}

function prksIsRecentlyAddedIndexShape(value) {
    return Array.isArray(value) && value.every(prksIsRecentlyAddedRowShape);
}

/** The stable catalog behind #/progress, #/types and #/types/:type. */
async function prksOfflineWorksBrowseFetch(signal, options) {
    return await prksOfflineBrowseFetch(
        PRKS_WORKS_BROWSE_LIST_KEY, PRKS_WORKS_BROWSE_DOMAIN,
        '/api/works?projection=browse', prksIsWorksBrowseIndexShape, signal, options
    );
}

/* Acknowledged browse rows + pending Work-field edits, through that
 * projection's own transforms. Every consumer of a cached list goes through
 * here so none of them interprets durable operations itself. The caller must
 * have hydrated the pending maps first (prksHydratePendingWorkMetadata). */
/* Cached Folder, Person and Playlist details embed Work SUMMARIES, and those
 * rows are overlaid at render time by `prksEffectiveWorkSummaries()`. That
 * overlay reads a map hydrated from the durable queue, so a route that renders
 * embedded summaries has to hydrate it FIRST -- otherwise a reload with a
 * pending Year edit reopens a cached Folder showing the value the user already
 * replaced, and it silently corrects itself only once some other surface
 * happens to read the queue. */
async function prksHydratePendingWorkMetadata() {
    if (typeof prksRefreshPendingWorkMetadata !== 'function') return;
    await prksRefreshPendingWorkMetadata();
    /* Relationship intents hydrate here too. A Work's displayed credit is
     * composed from BOTH families -- linked people, then `author_text` -- so a
     * route that hydrated only one would render a credit built half from
     * pending state and half from acknowledged state. */
    if (typeof prksRefreshPendingWorkRoles === 'function') {
        await prksRefreshPendingWorkRoles();
    }
    /* And the people those links NAME. A Person renamed offline appears on
     * every Work they are credited on, so the row that renders the credit has
     * to know the pending name before it paints -- not after some other
     * surface happens to read the queue. */
    if (typeof prksRefreshPendingPersonNames === 'function') {
        await prksRefreshPendingPersonNames();
    }
    /* And where each file has been FILED. A card names its folder, so the same
     * rule applies: the row has to know the pending folder before it paints. */
    if (typeof prksRefreshPendingWorkFolders === 'function') {
        await prksRefreshPendingWorkFolders();
    }
    /* And which PLAYLIST each video is in. A video's own page names its
     * playlist, and so does the Work card's playlist section, so the same rule
     * applies again. */
    if (typeof prksRefreshPendingWorkPlaylists === 'function') {
        await prksRefreshPendingWorkPlaylists();
    }
    /* And when each file was last OPENED, which any file list can sort by. */
    if (typeof prksRefreshOpenTimes === 'function') await prksRefreshOpenTimes();
    /* And Concept NAMES. A Concept chip renders from synchronous code on
     * several surfaces, so a pending rename has to be known before the paint. */
    if (typeof prksRefreshPendingConceptNames === 'function') {
        await prksRefreshPendingConceptNames();
    }
    /* And Position NAMES. An Argument renders the name of every Position it
     * targets, and the target picker renders them all -- both synchronously. */
    if (typeof prksRefreshPendingPositionNames === 'function') {
        await prksRefreshPendingPositionNames();
    }
    /* And Argument NAMES. Position details, responses, targets, pickers and
     * Graph nodes all render them synchronously from acknowledged snapshots. */
    if (typeof prksRefreshPendingArgumentNames === 'function') {
        await prksRefreshPendingArgumentNames();
    }
}

/* Two overlays, applied in a fixed order and never by each other.
 *
 * The relationship overlay decides WHO is linked and recomputes the flattened
 * credit columns from that; the metadata overlay decides what `author_text`
 * and the scalar fields are. The card's credit helper then applies the one
 * precedence rule to the result. Neither overlay knows the rule, so a pending
 * change cannot reorder it. */
function prksEffectiveWorkRows(rows) {
    let out = rows;
    if (out && typeof prksEffectiveWorkRolesRows === 'function') {
        out = prksEffectiveWorkRolesRows(out);
    }
    /* Third, and always last of the three: the first two decide WHICH people
     * are credited and what the scalar fields say; this one only corrects the
     * NAME of whoever ended up there. Running it earlier would rename rows the
     * relationship overlay then replaced. */
    if (out) out = prksEffectiveWorkRowPersonNames(out);
    /* And where the file has been filed. Independent of the other three: it
     * corrects the FOLDER a row names, which none of them touch. */
    if (out && typeof prksApplyPendingWorkFolders === 'function') {
        out = prksApplyPendingWorkFolders(out);
    }
    /* And which playlist it is in, for the same reason and with the same
     * independence: it corrects a column none of the others touch. */
    if (out && typeof prksApplyPendingWorkPlaylists === 'function') {
        out = prksApplyPendingWorkPlaylists(out);
    }
    if (out && typeof prksApplyOpenTimes === 'function') out = prksApplyOpenTimes(out);
    return out;
}

/** Pending Person renames applied to the `roles[]` or `linked_people[]` each Work row carries. */
function prksEffectiveWorkRowPersonNames(rows) {
    if (!Array.isArray(rows) || typeof prksApplyPendingPersonNames !== 'function') return rows;
    let changed = false;
    const out = rows.map(function (row) {
        if (!row) return row;
        const roles = prksApplyPendingPersonNames(row.roles);
        const links = prksApplyPendingPersonNames(row.linked_people);
        if (roles === row.roles && links === row.linked_people) return row;
        changed = true;
        const named = Object.assign({}, row);
        if (roles !== row.roles) named.roles = roles;
        if (links !== row.linked_people) {
            named.linked_people = links.map(function (link, index) {
                if (link === row.linked_people[index]) return link;
                const canonical = ((link.first_name || '') + ' ' + (link.last_name || '')).trim();
                return Object.assign(link, {
                    canonical_name: canonical, display_name: link.credit_name || canonical,
                });
            });
            Object.assign(named, prksFlattenedWorkCredit(named.linked_people));
        }
        return named;
    });
    return changed ? out : rows;
}

/**
 * Embedded Work SUMMARIES -- `folder.works[]`, `person.works[]`,
 * `playlist.items[]` -- made effective by both overlays.
 *
 * One entry point so a component never learns which families exist, and so the
 * two overlays are always applied in the same order.
 */
function prksEffectiveWorkSummaryRows(rows) {
    const withRoles = prksEffectiveWorkRows(rows);
    return withRoles && typeof prksEffectiveWorkSummaries === 'function'
        ? prksEffectiveWorkSummaries(withRoles)
        : withRoles;
}

function prksEffectiveBrowseRows(rows, projection) {
    const withRoles = prksEffectiveWorkRows(Array.isArray(rows)
        ? rows.filter(row => !window.prksIsLivePendingWorkDeletion?.(row && row.id)) : rows);
    return withRoles && typeof prksEffectiveProjectionRows === 'function'
        ? prksEffectiveProjectionRows(withRoles, projection)
        : withRoles;
}

function prksResolveOfflineWorksBrowse(result) {
    return prksResolveOfflineBrowseList(
        result, prksIsWorksBrowseIndexShape, 'Works browse'
    );
}

/** Home -> Recently added. Only this projection opts into confirmed-offline
 * cache-first reads; all other browse lists remain server-first. */
async function prksOfflineRecentlyAddedFetch(signal) {
    return await prksOfflineListFetch(
        PRKS_RECENTLY_ADDED_LIST_KEY, '/api/recently-added', signal, {
            domain: PRKS_RECENTLY_ADDED_DOMAIN,
            validate: prksIsRecentlyAddedIndexShape,
            preferCacheWhenOffline: true,
        }
    );
}

function prksResolveOfflineRecentlyAdded(result) {
    return prksResolveOfflineBrowseList(
        result, prksIsRecentlyAddedIndexShape, 'Recently added'
    );
}

/** Shared resolver: null means "no usable snapshot", never "empty library". */
function prksResolveOfflineBrowseList(result, validate, label) {
    if (!result || result.source === 'unavailable') return null;
    if (validate(result.value)) return result.value;
    if (result.source === 'server') throw new Error('Received an unexpected ' + label + ' response.');
    return null;
}

const PRKS_FOLDERS_LIST_KEY = 'folders:index';
const PRKS_FOLDERS_DOMAIN = 'folders';

/* Folder validators gate cache publication, so they protect exactly what the
 * Folder renderers dereference. The index feeds the hierarchy tree (title,
 * parent_id, work_count, child_count); the detail additionally feeds whole
 * Work cards through PrksWorkCard and the right-panel tag list. Backend
 * hierarchy rules (cycles, unique titles, count correctness) stay canonical --
 * this only stops a malformed payload from being cached or rendered. See
 * docs/agent-rules/offline-folder-tag-coherence.md. */
function prksIsFolderCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/* `parent_id` must be PRESENT: `get_all_folders()` selects `f.*`, `get_folder()`
 * selects `*`, and the children query names the column explicitly, so the
 * canonical API always carries it and represents a root folder as an explicit
 * `null`. Treating an absent field as root-like would let a truncated payload
 * silently reparent someone's hierarchy to the top level. The `parent` summary
 * is deliberately exempt -- it selects only id/title. */
function prksIsFolderParentId(row) {
    if (!row || typeof row !== 'object') return false;
    if (!Object.prototype.hasOwnProperty.call(row, 'parent_id')) return false;
    const value = row.parent_id;
    return value === null || (typeof value === 'string' && !!value.trim());
}

function prksIsFolderSummaryShape(row) {
    return prksHasUsableRowId(row) &&
        prksIsOptionalString(row.title) && prksIsOptionalString(row.description) &&
        prksIsFolderParentId(row) &&
        prksIsFolderCount(row.work_count) && prksIsFolderCount(row.child_count) &&
        (row.status_counts === undefined ||
            (!!row.status_counts && typeof row.status_counts === 'object' && Object.values(row.status_counts).every(prksIsFolderCount)));
}

function prksIsFoldersIndexShape(value) {
    return Array.isArray(value) && value.every(prksIsFolderSummaryShape);
}

/* A Folder detail's Work rows are rendered by PrksWorkCard, which reads
 * these fields. Most coerce safely, but `year`/`published_date` take direct
 * string operations and `file_size_bytes` is fed to Number() -- so a wrong
 * type there would render "NaN MB" from cache. Validated as the card's row
 * contract rather than the whole Work detail schema. */
function prksIsWorkCardRowShape(row) {
    if (!prksHasUsableRowId(row)) return false;
    return prksIsOptionalString(row.title) && prksIsOptionalString(row.year) &&
        prksIsOptionalString(row.published_date) && prksIsOptionalString(row.publisher) &&
        prksIsOptionalString(row.status) && prksIsOptionalString(row.doc_type) && prksIsOptionalString(row.file_path) &&
        prksIsOptionalString(row.author_text) && prksIsOptionalString(row.linked_authors) &&
        prksIsOptionalString(row.primary_author) && prksIsOptionalString(row.primary_editor) &&
        prksIsOptionalString(row.thumb_url) && prksIsOptionalString(row.copy_kind) &&
        (row.file_size_bytes == null || prksIsFolderCount(row.file_size_bytes));
}

/** Folder tag chips render id + name; unused columns are not the cache's business. */
function prksIsFolderTagRowShape(row) {
    return prksHasUsableRowId(row) && prksIsOptionalString(row.name);
}

function prksIsFolderShape(value, folderId) {
    if (!prksHasUsableRowId(value) || String(value.id) !== String(folderId)) return false;
    if (!prksIsOptionalString(value.title) || !prksIsOptionalString(value.description) ||
        !prksIsOptionalString(value.private_notes) || !prksIsFolderParentId(value)) return false;
    // `parent` is null for a root folder; when present it becomes a link.
    if (value.parent !== null && value.parent !== undefined) {
        if (!prksHasUsableRowId(value.parent) || !prksIsOptionalString(value.parent.title)) return false;
    }
    if (!Array.isArray(value.children) || !value.children.every(prksIsFolderSummaryShape)) return false;
    if (!Array.isArray(value.works) || !value.works.every(prksIsWorkCardRowShape)) return false;
    return Array.isArray(value.tags) && value.tags.every(prksIsFolderTagRowShape);
}

function prksResolveOfflineFoldersIndex(result) {
    if (!result || result.source === 'unavailable') return null;
    if (prksIsFoldersIndexShape(result.value)) return result.value;
    if (result.source === 'server') throw new Error('Received an unexpected Folders response.');
    return null;
}

function prksResolveOfflineFolder(result, folderId) {
    if (!result || result.source === 'unavailable') return { folder: null, unavailable: true };
    if (result.source === 'server' && result.value === null) return { folder: null, unavailable: false };
    if (prksIsFolderShape(result.value, folderId)) return { folder: result.value, unavailable: false };
    if (result.source === 'server') throw new Error('Received an unexpected Folder response.');
    return { folder: null, unavailable: true };
}

const PRKS_PLAYLISTS_LIST_KEY = 'playlists:index';
const PRKS_PLAYLISTS_DOMAIN = 'playlists';

/* Playlist validators gate cache publication, so they protect exactly what the
 * Playlist renderers dereference -- not the whole Work summary the detail
 * endpoint happens to join in. `renderPlaylistsIndex()` uses id/title/
 * item_count; `renderPlaylistDetail()` and the right-panel editor use
 * id/title/description/original_url plus each item's id (-> #/works/:id),
 * title, author_text and published_date. See docs/agent-rules/offline-entity-coherence.md. */
function prksIsPlaylistItemCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function prksIsPlaylistScalarShape(row) {
    return prksIsOptionalString(row.title) && prksIsOptionalString(row.description) &&
        prksIsOptionalString(row.original_url);
}

function prksIsPlaylistIndexRowShape(row) {
    return prksHasUsableRowId(row) && prksIsPlaylistScalarShape(row) &&
        prksIsPlaylistItemCount(row.item_count);
}

function prksIsPlaylistsIndexShape(value) {
    return Array.isArray(value) && value.every(prksIsPlaylistIndexRowShape);
}

/* `position` is NOT NULL in the schema and always selected by get_playlist(),
 * so a row without a usable one is a malformed payload rather than a sparse
 * record -- even though the renderer takes its order from the array itself. */
function prksIsPlaylistItemShape(row) {
    return prksHasUsableRowId(row) &&
        prksIsOptionalString(row.title) && prksIsOptionalString(row.author_text) &&
        prksIsOptionalString(row.published_date) &&
        typeof row.position === 'number' && Number.isFinite(row.position) &&
        row.position >= 0 && Number.isInteger(row.position);
}

function prksIsPlaylistShape(value, playlistId) {
    if (!prksHasUsableRowId(value) || String(value.id) !== String(playlistId)) return false;
    if (!prksIsPlaylistScalarShape(value)) return false;
    return Array.isArray(value.items) && value.items.every(prksIsPlaylistItemShape);
}

function prksResolveOfflinePlaylistsIndex(result) {
    if (!result || result.source === 'unavailable') return null;
    if (prksIsPlaylistsIndexShape(result.value)) return result.value;
    if (result.source === 'server') throw new Error('Received an unexpected Playlists response.');
    return null;
}

function prksResolveOfflinePlaylist(result, playlistId) {
    if (!result || result.source === 'unavailable') return { playlist: null, unavailable: true };
    if (result.source === 'server' && result.value === null) return { playlist: null, unavailable: false };
    if (prksIsPlaylistShape(result.value, playlistId)) return { playlist: result.value, unavailable: false };
    if (result.source === 'server') throw new Error('Received an unexpected Playlist response.');
    return { playlist: null, unavailable: true };
}

/**
 * The complete People collection is cached under one key. Every role-filtered
 * view (`#/people/role/:role`) is a local projection of it, so visiting one
 * role view online warms every other view and the unfiltered list too.
 */
function prksResolveOfflinePeopleIndex(offlineResult) {
    if (!offlineResult || offlineResult.source === 'unavailable') return null;
    if (prksIsPeopleIndexShape(offlineResult.value)) return offlineResult.value;
    if (offlineResult.source === 'server') {
        // Normally unreachable: the runtime rejects a bad authoritative shape
        // before it ever returns (or caches) one. Kept as the backstop for a
        // runtime without validator support.
        throw new Error('Received an unexpected People response.');
    }
    return null;
}

function prksResolveOfflinePerson(offlineResult, personId) {
    if (!offlineResult || offlineResult.source === 'unavailable') {
        return { person: null, unavailable: true };
    }
    const value = offlineResult.value;
    if (value == null) return { person: null, unavailable: false };
    if (prksIsPersonShape(value, personId)) return { person: value, unavailable: false };
    if (offlineResult.source === 'server') {
        throw new Error('Received an unexpected Person response.');
    }
    return { person: null, unavailable: true };
}

/** A Person that exists only because of an unsynchronized creation in `ops`. */
function prksPendingCreatedPerson(personId, ops) {
    if (typeof prksPendingPersonDetail !== 'function') return null;
    try {
        const op = ops.find(row => row && row.operation === 'CREATE_PERSON' &&
            row.entity_id === personId && row.status !== 'acknowledged');
        let detail = op ? prksPendingPersonDetail(op) : null;
        /* Created offline and then edited offline, before either reached the
         * server. The edit is a separate operation ordered behind the creation
         * -- never folded into its payload -- so the effective profile is the
         * creation overlaid with the edits, exactly as it is for a Person the
         * server already knows. */
        if (detail && typeof prksEffectivePersonFields === 'function') {
            detail = prksEffectivePersonFields(detail, ops);
        }
        return detail && prksIsPersonShape(detail, personId) ? detail : null;
    } catch (_e) {
        return null;
    }
}

function prksOfflineProvenanceBannerHtml(offlineResult) {
    if (!offlineResult || offlineResult.source !== 'cache') return '';
    const at =
        typeof prksOfflineFormatCachedAt === 'function' ? prksOfflineFormatCachedAt(offlineResult.cachedAt) : '';
    return (
        '<div class="prks-offline-banner" data-prks-role="offline-provenance-banner">' +
        '<span class="prks-offline-banner__icon" aria-hidden="true">' +
        (typeof prksIcon === 'function' ? prksIcon('wifi-off', { size: 'sm' }) : '') +
        '</span>' +
        '<span>' +
        prksEscapeHtmlLite(at ? prksI18n.t('shell.offlineBanner.cachedAt', { at: at }) : prksI18n.t('shell.offlineBanner.offline')) +
        '</span>' +
        '</div>'
    );
}

/** Prepends the cached-provenance banner into an already-rendered detail page.
 *  Always clears any prior provenance banner first so preserved containers
 *  (Folder→Folder in-place) cannot stack or leave a stale Offline banner when
 *  the destination is served online. Online/not-found renders are untouched
 *  beyond that clear. */
function prksOfflinePrependBanner(container, offlineResult) {
    if (container && typeof container.querySelectorAll === 'function') {
        container.querySelectorAll('[data-prks-role="offline-provenance-banner"]').forEach(function (el) {
            el.remove();
        });
    }
    if (!container || !offlineResult || offlineResult.source !== 'cache') return;
    const html = prksOfflineProvenanceBannerHtml(offlineResult);
    if (!html) return;
    container.insertAdjacentHTML('afterbegin', html);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(container);
}

/** Route-scoped warning banners that used to vanish when contentDiv was wiped.
 *  Folder→Folder keeps the shell mounted, so clear them explicitly before a
 *  new route finish can prepend a fresh one (or none). */
function prksClearRouteScopedApiWarningBanners(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    container.querySelectorAll('.api-warning-banner').forEach(function (el) {
        el.remove();
    });
}

/** The whole pane says why the page is not there. `state` is the props of PrksPageState.vue. */
function prksRenderPageState(ctx, contentDiv, generation, state) {
    if (!contentDiv) return;
    prksPresentVueRoute(ctx, contentDiv, 'page-state', { state: state, generation: generation });
    contentDiv.removeAttribute('aria-busy');
}

function prksRoutePageName(route) {
    return route.detail ? undefined : prksRouteTitleFromHash(route.canonicalHash || route.hash);
}

function prksRenderRouteError(contentDiv, ctx, route, generation, error) {
    const offline = typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online';
    const status = error && Number(error.status);
    prksRenderPageState(ctx, contentDiv, generation, {
        kind: offline ? 'offline' : 'failed',
        page: prksRoutePageName(route),
        reason: status >= 400
            ? prksI18n.t('routes.state.serverError', { page: prksRouteTitleFromHash(route.canonicalHash || route.hash), status: status })
            : prksI18n.t('routes.unknown.loadFailedTitle'),
    });
}
window.prksRenderRouteError = prksRenderRouteError;

/* How long a reconnect refresh waits for the queue to send its offline edits. */
const PRKS_RECONNECT_SETTLE_MS = 5000;

/** After reconnecting, quietly refresh each pane that offline kept from the server's answer -- never an in-progress edit. */
function prksOfflineRefreshPanes() {
    prksForEachMountedTabContext(ctx => { void prksOfflineMaybeRefreshRoute(ctx); });
}

/** Every open page reads the server again. A file that is read now and a page with an edit in progress stay as they are. */
function prksRefreshOpenPages() {
    prksForEachMountedTabContext(ctx => {
        if (!ctx.getEntity('work')) void prksOfflineMaybeRefreshRoute(ctx, () => true);
    });
}
window.prksRefreshOpenPages = prksRefreshOpenPages;

/** The read waits for the queue: one that lands between sending an edit and
 * its acknowledgement cannot prove that ACK, which then drops the cached copy. */
async function prksOfflineMaybeRefreshRoute(ctx, lacksReads) {
    if (!prksOfflineRouteIsRefreshable(ctx, lacksReads)) return;
    const hash = prksOfflineRouteToRefresh(ctx, lacksReads).canonicalHash;
    const sync = window.prksSync;
    if (sync && typeof sync.settled === 'function') await sync.settled(PRKS_RECONNECT_SETTLE_MS);
    if (!prksOfflineRouteIsRefreshable(ctx, lacksReads) || prksOfflineRouteToRefresh(ctx, lacksReads).canonicalHash !== hash) return;
    if (typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online') return;
    void prksRenderTabRoute(ctx, hash, { leaveApproved: true, internalRefresh: true });
}

/** The route of a pane; with `lacksReads` also one that still loads, because its reads can be refused already. */
function prksOfflineRouteToRefresh(ctx, lacksReads) {
    return ctx.lastResolvedRoute || (lacksReads ? ctx.route : null);
}

/** A cached copy is replaced only in the focused pane. A page that has nothing to show loads in every pane. */
function prksOfflineRouteIsRefreshable(ctx, lacksReads) {
    if (!ctx || !ctx.root || ctx.destroyed || !prksOfflineRouteToRefresh(ctx, lacksReads) || typeof prksRenderTabRoute !== 'function') return false;
    if (ctx.ui && (ctx.ui.workDetailsMode === 'metadata' || ctx.ui.personDetailEditing || ctx.ui.argumentEditing || ctx.ui.positionEditing || ctx.ui.conceptEditing || ctx.ui.folderEditing || ctx.ui.personGroupEditing || ctx.ui.personGroupMembersEditing || ctx.ui.playlistEditing)) return false;
    if (window.prksTabHasUnsavedEdit?.(String(ctx.tabId))) return false;
    if ((lacksReads && lacksReads()) || ctx.root.querySelector('[data-prks-role="offline-unavailable"]')) return true;
    return prksGetFocusedTabContext() === ctx && !!ctx.root.querySelector('[data-prks-role="offline-provenance-banner"]');
}

let __prksOfflinePrevState = 'online';

function prksRenderConnectivityIndicator(state) {
    if (typeof prksNoteShellChrome === 'function') {
        prksNoteShellChrome({ connectivity: state || 'online' });
    }
}

function initPrksConnectivityIndicator() {
    if (typeof prksOfflineRuntimeInit === 'function') prksOfflineRuntimeInit();
    const initial = typeof prksOfflineRuntimeState === 'function' ? prksOfflineRuntimeState() : 'online';
    __prksOfflinePrevState = initial;
    prksRenderConnectivityIndicator(initial);
    if (typeof prksOfflineRuntimeSubscribe === 'function') {
        prksOfflineRuntimeSubscribe(function (state) {
            prksRenderConnectivityIndicator(state);
            if (state === 'online' && __prksOfflinePrevState !== 'online') {
                prksOfflineRefreshPanes();
            }
            __prksOfflinePrevState = state;
        });
    }
    window.prksBrowserScope?.subscribe(function (event) {
        if (event.type !== 'signed-out' && event.type !== 'signed-in') return;
        prksNoteShellChrome({ signedOut: event.type === 'signed-out' });
        if (event.type !== 'signed-in') return;
        // The reads of a page that opened after the last good answer were refused. A page that
        // still loads, or that shows a failed read, can hold a refusal among its answers.
        prksForEachMountedTabContext(ctx => {
            void prksOfflineMaybeRefreshRoute(ctx, () => !ctx.lastResolvedRoute || ctx.routeBegunAt > event.lastAnswerAt
                || !!ctx.root.querySelector('#prks-route-retry, .api-warning-banner'));
        });
    });
}

function prksFormatBytesApprox(n) {
    const num = Number(n) || 0;
    if (num < 1024) return prksI18n.t('common.fileSize.bytes', { size: num });
    if (num < 1024 * 1024) return prksI18n.t('common.fileSize.kilobytes', { size: Math.round(num / 1024) });
    return prksI18n.t('common.fileSize.megabytes', { size: (num / (1024 * 1024)).toFixed(1) });
}

let prksOfflineStatusRequest = 0;
async function prksLoadOfflineCacheStatus() {
    const request = ++prksOfflineStatusRequest;
    const active = () => request === prksOfflineStatusRequest;
    const summaryEl = document.getElementById('prks-offline-cache-summary');
    let cache;
    try {
        if (typeof prksOfflineDiagnostics !== 'function') throw new Error('Offline cache unavailable.');
        const diag = await prksOfflineDiagnostics();
        // navigator.storage.estimate() reports usage for the WHOLE origin
        // -- the precached app shell and anything else this browser stores
        // for PRKS, not only the rows and PDFs counted above. Labelling it
        // as the size of those items would overstate what Clear removes.
        cache = !diag.available ? prksI18n.t('settings.offlineCache.unavailable') : prksI18n.t('settings.offlineCache.summary', {
            items: String((diag.entityCount || 0) + (diag.listCount || 0)),
            pdfs: String(diag.pdfCount || 0),
            storage: diag.approxBytes != null ? prksFormatBytesApprox(diag.approxBytes) : '—',
        });
    } catch (_) {
        // A storage error can contain private Library data.
        console.warn('PRKS offline diagnostics read failed.');
        cache = prksI18n.t('settings.offlineCache.loadFailed');
    }
    if (!summaryEl || !active()) return;
    await prksCheckIndexedDB();
    if (!active()) return;
    // The same sentences as the top bar notices, so both say what this browser cannot do.
    const pageNote = [
        ['secure-context', 'shell.ribbon.notSecureDetail'],
        ['service-worker', 'shell.ribbon.noServiceWorkerDetail'],
    ].filter(([feature]) => __prksMissingBrowserFeatures.has(feature)).map(([, key]) => ' ' + prksI18n.t(key)).join('');
    if (__prksMissingBrowserFeatures.has('indexeddb')) {
        summaryEl.textContent = prksI18n.t('shell.ribbon.noIndexedDBDetail') + pageNote;
        return;
    }
    summaryEl.textContent = cache + pageNote;
    // Unsynced changes live in the durable queue, not in the disposable
    // cache, so they are listed whatever happened to the cache read.
    if (typeof prksSyncDiagnostics !== 'function') return;
    try {
        const sync = await prksSyncDiagnostics();
        if (!active()) return;
        summaryEl.textContent += ' ' + prksI18n.t('settings.offlineCache.unsynchronized', {
            total: sync.pendingTotal,
            pending: sync.byStatus.pending,
            syncing: sync.byStatus.syncing,
            conflicts: sync.byStatus.conflict,
        });
        // Activity events the server refused have no resolution to offer,
        // so they are consumed rather than parked -- but they are still
        // worth seeing here rather than vanishing without trace.
        if (sync.discarded && sync.discarded.length) {
            summaryEl.textContent += ' ' + prksI18n.t('settings.offlineCache.dropped', { count: sync.discarded.length });
        }
        if (typeof prksRenderSyncDiagnostics === 'function') await prksRenderSyncDiagnostics(summaryEl, active);
    } catch (_) {
        if (!active()) return;
        console.warn('PRKS unsynced changes read failed.');
        // The old review's buttons no longer act, and an empty list would
        // claim nothing is waiting, so the summary says the read failed.
        summaryEl.parentElement?.querySelector('[data-sync-diagnostics]')?.replaceChildren();
        summaryEl.textContent += ' ' + prksI18n.t('settings.offlineCache.unsynchronizedFailed');
    }
}
window.prksLoadOfflineCacheStatus = prksLoadOfflineCacheStatus;

function initRouter() {
    initSidebarBrandHome();
    if (typeof prksWorkspaceInit !== 'function') {
        window.addEventListener('hashchange', handleRoute);
    }
    void handleRoute();
}

function prksRouteTitleFromHash(hash) {
    if (typeof prksRouteLoadingTitle === 'function') return prksRouteLoadingTitle(hash);
    return prksI18n.t('routes.unknown.loading');
}

/**
 * Deliver a host-local route request to the one Vue dispatcher.
 * The registered feature presenter writes that owner's PrksRouteInstance.
 * An unregistered feature leaves the request on this pane's host.
 */
function prksDeliverVueRoute(host, request) {
    if (
        typeof window.prksVuePresentRoute === 'function' &&
        window.prksVuePresentRoute(Object.assign({ host: host }, request)) === true
    ) {
        return true;
    }
    host.__prksVueRouteRequest = request;
    return false;
}

/**
 * Route features whose same-owner refresh repaints into the host already in
 * this pane, so Vue-local state (index search, hierarchy shell) survives.
 */
const PRKS_RETAINED_VUE_ROUTE_FEATURES = new Set([
    'folder-detail',
    'folder-library',
    'concepts',
    'concept-detail',
    'positions',
    'position-detail',
    'arguments',
    'argument-detail',
    'playlists',
    'playlist-detail',
    'people',
    'person',
    'person-groups',
    'person-group-detail',
    'search',
    'tags',
]);

/**
 * Paint one route feature into this pane. The coordinator owns the host and
 * the request envelope (feature, owner, shell). `fields` is the coordinator's
 * effective projection for that feature; the Vue presenter registered for the
 * feature validates and normalizes it. Retained features reuse this pane's
 * host; every other feature replaces the pane content with a fresh host.
 */
function prksPresentVueRoute(ctx, contentDiv, feature, fields) {
    let host =
        PRKS_RETAINED_VUE_ROUTE_FEATURES.has(feature) &&
        contentDiv &&
        typeof contentDiv.querySelector === 'function'
            ? contentDiv.querySelector(':scope > [data-prks-vue-route-host]')
            : null;
    if (!host) {
        contentDiv.innerHTML = '';
        host = document.createElement('div');
        host.setAttribute('data-prks-vue-route-host', 'true');
        contentDiv.appendChild(host);
    }
    const request = Object.assign({}, fields, {
        feature: feature,
        owner: ctx,
        // Main/Secondary is data for the route instance. Sidebar publication
        // already happened for Main in prksRenderTabRoute.
        shell: typeof prksIsMainTabContext === 'function' ? !!prksIsMainTabContext(ctx) : true,
    });
    return prksDeliverVueRoute(host, request);
}

/** The rows with their counts that each pane read last for its Tags page. */
const prksTagUsageRead = new WeakMap();
/** Each pane's last reload of its Tags page: its number, and whether it still runs. */
const prksTagReload = new WeakMap();
/** The changes that waited on this device when each pane last painted its Tags page. */
const prksTagsPainted = new WeakMap();

function prksWaitingTagChanges(ops) {
    return ops.filter(op => op.status !== 'acknowledged' &&
        (op.entity_type === 'tag' || /^(ADD|REMOVE)_(WORK|FOLDER)_TAG$/.test(op.operation))).map(op => op.op_id + op.status);
}

/**
 * The queue changed. A new change of a tag is painted over the rows this pane
 * read last. When one is gone, only a new read says what the tag has now.
 */
async function prksTagsQueueChanged(ctx, generation) {
    const rows = prksTagUsageRead.get(ctx);
    if (!rows || !ctx.isCurrent(generation)) return;
    const ops = await prksDurableOperationsOrNone();
    const waiting = prksWaitingTagChanges(ops);
    const painted = prksTagsPainted.get(ctx) || [];
    if (!ctx.isCurrent(generation) || prksTagReload.get(ctx)?.running || waiting.join() === painted.join()) return;
    if (painted.some(id => !waiting.includes(id))) await prksReloadTagsVocabulary(ctx, generation);
    else prksPaintTags(ctx, generation, rows, ops);
}

window.prksTagsQueueChanged = prksTagsQueueChanged;

function prksPaintTags(ctx, generation, rows, ops) {
    prksTagUsageRead.set(ctx, rows);
    prksTagsPainted.set(ctx, prksWaitingTagChanges(ops));
    prksPresentVueRoute(ctx, ctx.root, 'tags', { tags: prksEffectiveTagUsage(rows, ops), generation: generation });
}

/**
 * Refetch the tags and repaint this owner only. The page keeps its open
 * dialog and typed text. A generation that is no longer current does not
 * paint. Without a connection the rows this pane read last are painted again,
 * with the changes that wait on this device. Any other failed read keeps the
 * list already on screen and reports the refresh failure. An empty successful
 * read still paints the empty state. A newer reload of the pane takes over.
 */
async function prksReloadTagsVocabulary(ctx, generation) {
    if (!ctx || typeof ctx.isCurrent !== 'function' || !ctx.isCurrent(generation)) return false;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || route.name !== 'tags') return false;
    const reload = { running: true };
    prksTagReload.set(ctx, reload);
    try {
        return await prksReadTagsAgain(ctx, generation, () => ctx.isCurrent(generation) && prksTagReload.get(ctx) === reload);
    } finally {
        reload.running = false;
    }
}

async function prksReadTagsAgain(ctx, generation, current) {
    const errorOwner = {};
    // The answer to a change of another tab does not end the shared or recent reads of this one.
    const rawTags = await fetchTags({ usage: true, fresh: true, errorOwner: errorOwner });
    if (!current()) return false;
    const failure = typeof prksConsumeApiError === 'function' ? prksConsumeApiError(errorOwner) : null;
    const offline = typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online';
    const held = failure && offline ? prksTagUsageRead.get(ctx) : null;
    const rows = held || rawTags;
    const ops = await prksDurableOperationsOrNone();
    if (!current()) return false;
    const live = ctx.lastResolvedRoute || ctx.route;
    if (!live || live.name !== 'tags' || !ctx.root || !ctx.root.isConnected) return false;
    if (failure && !held) {
        const message = failure.message || 'Could not refresh tags.';
        if (typeof window.prksVueReportTagsRefreshFailure === 'function') {
            window.prksVueReportTagsRefreshFailure(ctx, message);
        }
        return false;
    }
    prksPaintTags(ctx, generation, rows, ops);
    return true;
}

window.prksReloadTagsVocabulary = prksReloadTagsVocabulary;

/**
 * Mount the Vue Research Graph chrome in this pane.
 * The coordinator still owns the Cytoscape instance. Destroy the previous
 * instance before the host node is removed, then let Vue paint. `detail.attach`
 * mounts the new instance into that shell. Vue does not fetch the projection.
 */
function prksPresentVueResearchGraph(ctx, contentDiv, detail) {
    if (ctx && ctx.resourceRegistry && typeof ctx.resourceRegistry.dispose === 'function') {
        ctx.resourceRegistry.dispose('researchGraph');
    }
    prksPresentVueRoute(ctx, contentDiv, 'research-graph', {
        focus: detail.focus || '',
        includePeople: !!detail.includePeople,
        generation: detail.generation,
        chrome: ctx && typeof ctx.domId === 'function' ? {
            findId: ctx.domId('graph-find'),
            resultsId: ctx.domId('graph-find-results'),
            filtersPanelId: ctx.domId('graph-filters-panel'),
            legendPanelId: ctx.domId('graph-legend-panel'),
        } : null,
        attach: detail.attach || null,
    });
}

/**
 * The one read behind Search and Saved View detail. Membership is the
 * server's (`fetchSearch`), and the response is never cached. A pending local
 * edit is not on the server yet, so the rows are overlaid with
 * `prksEffectiveWorkRows` and `prksEffectiveWorksSync` after the pending maps are hydrated. The response
 * itself is not rewritten. Callers check `stale()` after this resolves.
 * `error` is the failure of the read. It keeps a failed search apart from one
 * that matched nothing.
 */
async function prksEffectiveSearchResults(query, tag, options, signal, stale) {
    const none = { rows: [], folders: [], error: null };
    const [results, tagged] = await Promise.all([
        fetchSearch(query, tag, Object.assign({}, options, { signal: signal })),
        tag ? fetchTaggedFolders(tag, { signal: signal }) : [],
    ]);
    if (stale()) return none;
    const error = window.prksConsumeApiError(signal);
    if (error) return { ...none, error };
    const folders = await prksEffectiveTaggedFolders(tagged);
    if (stale()) return none;
    await prksHydratePendingWorkMetadata();
    if (stale()) return none;
    const linked = prksEffectiveWorkRows(results.filter(row => !window.prksIsLivePendingWorkDeletion?.(row.id)));
    return {
        rows: typeof prksEffectiveWorksSync === 'function' ? prksEffectiveWorksSync(linked) : linked,
        folders,
        error: null,
    };
}

/** Tagged Folders with this device's pending renames, moves and deletions, each titled by its path. */
async function prksEffectiveTaggedFolders(tagged) {
    if (!tagged.length) return tagged;
    const deleted = prksPendingFolderDeletions(await prksDurableOperationsOrNone());
    const { rows, source } = await prksEffectiveFolderCatalogue(undefined, { withSource: true });
    // Only a catalogue that the server just gave proves that a tagged Folder is gone.
    const byId = new Map((source === 'network' ? rows : tagged.concat(rows)).map(row => [row.id, row]));
    return tagged.filter(row => byId.has(row.id) && !deleted.has(row.id))
        .map(row => ({ ...byId.get(row.id), title: prksFolderPathLabel(row.id, byId) }));
}

function prksRenderRouteLoading(contentDiv, hash) {
    if (!contentDiv) return;
    const title = prksRouteTitleFromHash(hash);
    contentDiv.setAttribute('aria-busy', 'true');
    contentDiv.innerHTML = `
        <div class="prks-page-header page-header"><h1 class="prks-page-title">${prksEscapeHtmlLite(title)}</h1></div>
        <div class="prks-route-loading" role="status" aria-live="polite">
            <p class="meta-row">${prksEscapeHtmlLite(prksI18n.t('routes.loadingView'))}</p>
            <div class="prks-route-loading__bar"></div>
        </div>
    `;
}

/**
 * One pending page-enter run per route host. The host (a persistent tab root)
 * outlives every route paint, so the run's listeners must end with the run:
 * on its own animationend/animationcancel, when a newer paint restarts it, or
 * at once when the host has no enter animation to wait for (#459).
 */
const prksPageEnterAnimationRuns = new WeakMap();

function prksStopPageEnterAnimation(contentDiv) {
    const run = prksPageEnterAnimationRuns.get(contentDiv);
    if (!run) return;
    prksPageEnterAnimationRuns.delete(contentDiv);
    run.abort();
}

/** The Animations setting of the device, or the choice of the system while it is System. */
function prksAnimationsReduced() {
    const animations = document.documentElement.getAttribute('data-prks-animations');
    if (animations) return animations === 'reduced';
    return typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
window.prksAnimationsReduced = prksAnimationsReduced;

function prksPlayPageEnterAnimation(contentDiv) {
    if (!contentDiv) return;
    if (contentDiv.closest && contentDiv.closest('.prks-workspace-canvas--tiled')) return;
    if (prksAnimationsReduced()) return;
    if (contentDiv.querySelector('.prks-route-loading')) return;
    prksStopPageEnterAnimation(contentDiv);
    contentDiv.classList.remove('prks-page-enter');
    void contentDiv.offsetWidth;
    contentDiv.classList.add('prks-page-enter');
    const animationName =
        typeof window.getComputedStyle === 'function'
            ? window.getComputedStyle(contentDiv).animationName
            : '';
    if (!animationName || animationName === 'none') {
        contentDiv.classList.remove('prks-page-enter');
        return;
    }
    const run = new AbortController();
    const finish = () => {
        contentDiv.classList.remove('prks-page-enter');
        if (prksPageEnterAnimationRuns.get(contentDiv) === run) {
            prksPageEnterAnimationRuns.delete(contentDiv);
        }
        run.abort();
    };
    const onEnd = (e) => {
        if (e.target !== contentDiv) return;
        finish();
    };
    const onCancel = (e) => {
        if (e.target !== contentDiv) return;
        /* The restart above cancels the previous run; that late event must not end this one. */
        if (
            typeof contentDiv.getAnimations === 'function' &&
            contentDiv.getAnimations().some((a) => a.animationName === e.animationName)
        ) {
            return;
        }
        finish();
    };
    contentDiv.addEventListener('animationend', onEnd, { signal: run.signal });
    contentDiv.addEventListener('animationcancel', onCancel, { signal: run.signal });
    prksPageEnterAnimationRuns.set(contentDiv, run);
}

function prksResolveWorkspaceMainTab() {
    if (typeof prksWorkspaceSnapshot !== 'function') return null;
    const snap = prksWorkspaceSnapshot();
    if (!snap || !Array.isArray(snap.tabs)) return null;
    for (let i = 0; i < snap.tabs.length; i++) {
        if (snap.tabs[i] && snap.tabs[i].id === snap.mainTabId) return snap.tabs[i];
    }
    return snap.tabs[0] || null;
}

function prksEnsureMountedTabContext(tabId) {
    if (!tabId || typeof prksEnsureTabContext !== 'function' || typeof prksMountTabContext !== 'function') {
        return null;
    }
    const host =
        typeof prksWorkspaceHostForTab === 'function'
            ? prksWorkspaceHostForTab(tabId)
            : typeof prksTabContextHost === 'function'
              ? prksTabContextHost()
              : document.getElementById('page-content');
    if (!host) return null;
    prksEnsureTabContext(tabId);
    return prksMountTabContext(tabId, host);
}

function prksLeaveDecisionReason(decision) {
    const status = decision && decision.status;
    if (status === 'rejected-pending-pdf-sync') return 'pending-sync';
    if (status === 'stale-owner') return 'stale-owner';
    if (status === 'cancelled') return 'cancelled';
    return 'unsaved-edit';
}

function prksTabLeaveSnapshot(ctx) {
    if (!ctx || ctx.destroyed) return null;
    return {
        ownerId: String(ctx.tabId || ''),
        generation: typeof ctx.generation === 'number' ? ctx.generation : null,
        token: ctx,
    };
}

function prksTabLeaveStill(ctx, snap) {
    return !!(
        snap &&
        ctx &&
        snap.token === ctx &&
        !ctx.destroyed &&
        ctx.generation === snap.generation
    );
}

/* `typeof` is required. A missing /js/tab-leave.js leaves this identifier
 * undeclared, and a bare read throws before the caller can cancel. */
function prksReadTabLeave() {
    if (typeof prksTabLeave === 'undefined' || !prksTabLeave) return null;
    return prksTabLeave;
}

/**
 * Compatibility boolean for callers that only need approved/not.
 * The decision owner is prksTabLeave. Workspace operations do not call this;
 * they assess registered probes inside prksTabLeave.run so the lock is not nested.
 */
function prksCanLeaveTabContext(ctx, nextHash) {
    const leaveApi = prksReadTabLeave();
    if (!ctx || !leaveApi || typeof leaveApi.run !== 'function') {
        return Promise.resolve(!ctx);
    }
    const destination = nextHash || '#/folders';
    return leaveApi.run({
        ownerId: String(ctx.tabId || 'detached'),
        destination: destination,
        transition: 'route-replace',
        capture: function () { return prksTabLeaveSnapshot(ctx); },
        still: function (snap) { return prksTabLeaveStill(ctx, snap); },
        assess: function () { return leaveApi.assessOwner(ctx, destination); },
        flushNotes: function () { leaveApi.flushOwner(ctx); },
        commit: function () { return true; },
    }).then(function (decision) {
        return !!(decision && decision.status === 'approved');
    });
}

function prksCanLeaveCurrentRoute(nextHash) {
    const ctx = typeof prksGetMainTabContext === 'function' ? prksGetMainTabContext() : null;
    return prksCanLeaveTabContext(ctx, nextHash);
}

window.prksCanLeaveCurrentRoute = prksCanLeaveCurrentRoute;
window.prksCanLeaveTabContext = prksCanLeaveTabContext;

async function handleRoute(options) {
    const opts = options || {};
    if (typeof prksCloseOverlays === 'function') prksCloseOverlays();
    if (!opts.fromWorkspace && typeof prksWorkspaceAdoptLocation === 'function') {
        prksWorkspaceAdoptLocation();
    }
    const tab = prksResolveWorkspaceMainTab();
    const tabId = opts.tabId || (tab && tab.id);
    const hash =
        opts.hash != null
            ? opts.hash
            : (tab && tab.route) || window.location.hash || '#/folders';
    if (!tabId) return;
    const ctx = prksEnsureMountedTabContext(tabId);
    if (!ctx || !ctx.root) return;
    return prksRenderTabRoute(ctx, hash, opts);
}

/**
 * Direct route replacement. Workspace operations pass leaveApproved after
 * prksTabLeave already decided, so this does not assess or flush again.
 * An internal refresh is not a leave: it flushes pending notes once, then
 * commits, because the editor may be torn down.
 */
async function prksRenderTabRoute(ctx, hash, options) {
    if (!ctx || ctx.destroyed) return;
    const opts = options || {};
    const suppliedHash = hash == null ? '#/folders' : String(hash);
    const route = typeof prksParseRoute === 'function' ? prksParseRoute(suppliedHash) : null;
    if (!route) return;
    const leaveApi = prksReadTabLeave();
    if (opts.internalRefresh && leaveApi && typeof leaveApi.flushOwner === 'function') {
        leaveApi.flushOwner(ctx);
    }
    if (opts.leaveApproved || opts.internalRefresh) {
        return prksCommitTabRouteRender(ctx, hash, options);
    }
    if (!leaveApi || typeof leaveApi.run !== 'function') {
        return { cancelled: true, reason: 'cancelled' };
    }
    const destination = route.canonicalHash || suppliedHash;
    let renderTask = null;
    const decision = await leaveApi.run({
        ownerId: String(ctx.tabId || 'detached'),
        destination: destination,
        transition: 'route-replace',
        capture: function () { return prksTabLeaveSnapshot(ctx); },
        still: function (snap) { return prksTabLeaveStill(ctx, snap); },
        assess: function () { return leaveApi.assessOwner(ctx, destination); },
        flushNotes: function () { leaveApi.flushOwner(ctx); },
        /* Claim the route inside the lock, then let the render's network wait
         * run without it. A later navigation on this owner must be able to
         * start while an earlier detail GET is still in flight. */
        commit: function () {
            renderTask = prksCommitTabRouteRender(ctx, hash, options);
            return true;
        },
    });
    if (!decision || decision.status !== 'approved') {
        return { cancelled: true, reason: prksLeaveDecisionReason(decision) };
    }
    return renderTask;
}

/**
 * A painted Saved View detail follows its record from before its search read:
 * a write from any surface that changes or deletes the record re-resolves this
 * owner through prksRenderTabRoute (so prksTabLeave), which also aborts that
 * read. The follow ends with the route's signal.
 */
function prksFollowSavedViewDetail(ctx, route, view, routeSignal, stale) {
    if (!routeSignal) return;
    window.prksSavedViewRecords.follow(view, routeSignal, function () {
        if (!stale()) void prksRenderTabRoute(ctx, route.canonicalHash);
    });
}

async function prksCommitTabRouteRender(ctx, hash, options) {
    if (!ctx || ctx.destroyed) return;
    const opts = options || {};
    const workspaceSwitch = !!opts.workspaceSwitch;
    const fromPopstate = !!opts.fromPopstate;
    const routeStateCaptured = !!opts.routeStateCaptured;
    // A re-render PRKS decided to do -- reconnecting, say -- is not the user
    // opening anything. Recording an open here would mean that regaining
    // connectivity silently reordered Recent, which is the same defect that
    // made GET /api/works/:id impure in the first place.
    const internalRefresh = !!opts.internalRefresh;
    const suppliedHash = hash == null ? '#/folders' : String(hash);
    let route = typeof prksParseRoute === 'function' ? prksParseRoute(suppliedHash) : null;
    if (!route) return;

    const prevRoute = ctx.lastResolvedRoute || null;

    if (route.canonicalize && route.canonicalHash && route.canonicalHash !== suppliedHash) {
        const isMain = typeof prksIsMainTabContext === 'function' ? prksIsMainTabContext(ctx) : true;
        if (isMain && typeof prksNavigate === 'function') {
            prksNavigate(route.canonicalHash, { replace: true });
            return;
        }
        route = prksParseRoute(route.canonicalHash);
    }

    const prevHash = prevRoute ? prevRoute.hash || prevRoute.canonicalHash : '';
    const prevPdf = ctx.getResource && ctx.getResource('pdf');
    if (prevPdf && typeof prevPdf.flushLastPage === 'function') {
        try {
            prevPdf.flushLastPage();
        } catch (_e) {}
    }
    prksMaybeFlushPdfLastPageOnRouteChange(prevHash, route.hash);
    // A refresh of the same page returns to where the user is now, not to where they last left it.
    if (prevRoute && !workspaceSwitch && !routeStateCaptured && typeof prksCaptureCurrentRouteState === 'function') {
        prksCaptureCurrentRouteState(prevRoute, ctx, { refresh: prevRoute.canonicalHash === route.canonicalHash });
    }
    if (typeof prksNoteRouteArrival === 'function') prksNoteRouteArrival(ctx, prevRoute, route, opts);
    if (prevRoute && prevRoute.canonicalHash && prevRoute.canonicalHash !== route.canonicalHash) {
        if (!workspaceSwitch && !fromPopstate && route.detail && typeof prksRememberOrigin === 'function') {
            prksRememberOrigin(route, prevRoute, ctx);
        }
    }

    const contentDiv = ctx.root;
    if (!contentDiv) return;

    const previousPersonGroup = ctx.getEntity && ctx.getEntity('personGroup');
    const previousPersonGroupId = previousPersonGroup ? String(previousPersonGroup.id) : '';
    const previousPersonGroupMembersEditing = !!(ctx.ui && ctx.ui.personGroupMembersEditing);
    // An explicit navigation may have committed a discard of this same group.
    const previousPersonGroupEditing = internalRefresh && !!(ctx.ui && ctx.ui.personGroupEditing);
    const previousPerson = ctx.getEntity && ctx.getEntity('person');
    const previousPersonId = previousPerson ? String(previousPerson.id) : '';
    const previousPersonEditing = !!(ctx.ui && ctx.ui.personDetailEditing);
    const previousPersonWorksEditing = !!(ctx.ui && ctx.ui.personWorksEditing);
    const previousPersonDraft = ctx.ui && ctx.ui.personProfileDraft ? ctx.ui.personProfileDraft : null;
    const previousWorkId = typeof prksWorkMetaRetainWorkId === 'function'
        ? prksWorkMetaRetainWorkId(ctx)
        : '';
    const previousWorkMetaEditing = !!(ctx.ui && ctx.ui.workDetailsMode === 'metadata');
    const previousWorkMetaSaved = ctx.ui ? {
        draft: ctx.ui.workMetaDraft,
        baseline: ctx.ui.workMetaBaseline,
        session: ctx.ui.workMetaEditSession,
        workId: ctx.ui.workMetaDraftWorkId,
        detailBase: ctx.ui.workMetaDetailBase,
    } : null;
    /* Concepts→Concepts (index or detail) in the same mounted TabContext keeps
     * the Vue host mounted so local search/filter state survives an accepted
     * in-place refresh. Flag the owner before beginRoute: TabContext cleanups
     * run there, and Concepts' retain-aware cleanup must see the flag. */
    const sameConceptsWorkspace = !!(
        (route.name === 'concepts' || route.name === 'concept-detail') &&
        contentDiv.querySelector(
            '[data-prks-concepts-index-view], [data-prks-concept-detail-view]'
        )
    );
    const sameFolderLibraryWorkspace = !!(
        route.name === 'folders' &&
        contentDiv.querySelector('[data-prks-folder-library-view]')
    );
    if (sameConceptsWorkspace) {
        ctx.__prksRetainConceptsSurface = true;
    }
    if (sameFolderLibraryWorkspace) {
        ctx.__prksRetainFolderLibrarySurface = true;
    }
    /* Positions→Positions in the same mounted TabContext keeps the Vue host
     * so local index search survives an in-place refresh. Flag before
     * beginRoute: TabContext cleanups run there. */
    const samePositionsWorkspace = !!(
        (route.name === 'positions' || route.name === 'position-detail') &&
        contentDiv.querySelector(
            '[data-prks-positions-index-view], [data-prks-position-detail-view]'
        )
    );
    if (samePositionsWorkspace) {
        ctx.__prksRetainPositionsSurface = true;
    }
    /* Arguments→Arguments in the same mounted TabContext keeps the Vue host
     * so local index search and kind-filter chrome survive an in-place
     * refresh. Flag before beginRoute: TabContext cleanups run there. */
    const sameArgumentsWorkspace = !!(
        (route.name === 'arguments' || route.name === 'argument-detail') &&
        contentDiv.querySelector(
            '[data-prks-arguments-index-view], [data-prks-argument-detail-view]'
        )
    );
    if (sameArgumentsWorkspace) {
        ctx.__prksRetainArgumentsSurface = true;
    }
    /* Playlists→Playlists in the same mounted TabContext keeps the Vue host
     * so an in-place refresh does not detach the editor. Flag before
     * beginRoute: TabContext cleanups run there. */
    const samePlaylistsWorkspace = !!(
        (route.name === 'playlists' || route.name === 'playlist-detail') &&
        contentDiv.querySelector(
            '[data-prks-playlists-index-view], [data-prks-playlist-detail-view]'
        )
    );
    if (samePlaylistsWorkspace) {
        ctx.__prksRetainPlaylistsSurface = true;
    }
    /* People→People in the same mounted TabContext keeps the Vue host so an
     * in-place refresh does not drop search or an open profile draft. */
    const samePeopleWorkspace = !!(
        (route.name === 'people' || route.name === 'people-role' || route.name === 'person') &&
        contentDiv.querySelector(
            '[data-prks-people-index-view], [data-prks-person-detail-view]'
        )
    );
    if (samePeopleWorkspace) {
        ctx.__prksRetainPeopleSurface = true;
    }
    /* Groups→Groups in the same mounted TabContext keeps the Vue host so an
     * in-place refresh does not drop search or an open group draft. */
    const samePersonGroupsWorkspace = !!(
        (route.name === 'people-groups' || route.name === 'person-group-detail') &&
        contentDiv.querySelector(
            '[data-prks-person-groups-index-view], [data-prks-person-group-detail-view]'
        )
    );
    if (samePersonGroupsWorkspace) {
        ctx.__prksRetainPersonGroupsSurface = true;
    }
    // Keep the draft only for a background refresh of this pane's current
    // search. Navigation and offline fallback still tear down the old form.
    const searchOffline = route.name === 'search' &&
        typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online';
    const sameSearchWorkspace = !!(
        internalRefresh && route.name === 'search' && !searchOffline &&
        ctx.route && ctx.route.canonicalHash === route.canonicalHash &&
        contentDiv.querySelector('[data-prks-search-view]')
    );
    if (sameSearchWorkspace) {
        ctx.__prksRetainSearchSurface = true;
    }
    /* Folder→Folder keeps the Vue hierarchy shell. Detect before beginRoute so
     * the retain-aware cleanup sees the flag. The live shell, not lastResolvedRoute,
     * is the signal: beginRoute clears that record. */
    const sameFolderWorkspace = !!(
        route.name === 'folder-detail' &&
        contentDiv.querySelector('[data-prks-role="folder-detail"]')
    );
    if (sameFolderWorkspace) {
        ctx.__prksRetainFolderDetailSurface = true;
    }
    const generation = ctx.beginRoute(route);
    if (typeof prksFollowPlace === 'function') prksFollowPlace(ctx);
    if (sameSearchWorkspace) {
        ctx.__prksRetainSearchSurface = false;
    }
    if (sameConceptsWorkspace) {
        ctx.__prksRetainConceptsSurface = false;
    }
    if (sameFolderLibraryWorkspace) {
        ctx.__prksRetainFolderLibrarySurface = false;
    }
    if (samePositionsWorkspace) {
        ctx.__prksRetainPositionsSurface = false;
    }
    if (sameArgumentsWorkspace) {
        ctx.__prksRetainArgumentsSurface = false;
    }
    if (samePlaylistsWorkspace) {
        ctx.__prksRetainPlaylistsSurface = false;
    }
    if (samePeopleWorkspace) {
        ctx.__prksRetainPeopleSurface = false;
    }
    if (samePersonGroupsWorkspace) {
        ctx.__prksRetainPersonGroupsSurface = false;
    }
    if (sameFolderWorkspace) {
        ctx.__prksRetainFolderDetailSurface = false;
    }
    /* beginRoute cleared the edit flags. Put a same-group editor back before
     * the awaited reads, so a save already in flight still owns this session. */
    const sameGroupDetail = !!(
        route.name === 'person-group-detail' &&
        previousPersonGroupId &&
        route.params &&
        String(route.params.groupId) === previousPersonGroupId
    );
    if (sameGroupDetail && typeof prksRetainPersonGroupEditAcrossRefresh === 'function') {
        prksRetainPersonGroupEditAcrossRefresh(
            ctx,
            previousPersonGroupEditing,
            previousPersonGroupMembersEditing
        );
    }
    const sameWorkDetail = !!(
        route.name === 'work' &&
        previousWorkId &&
        route.params &&
        String(route.params.workId) === previousWorkId
    );
    if (sameWorkDetail && typeof prksRetainWorkMetaEditAcrossRefresh === 'function') {
        prksRetainWorkMetaEditAcrossRefresh(ctx, previousWorkMetaEditing, previousWorkMetaSaved);
    }
    /* The same Person's editor too, so its reload warning holds through the
     * awaited reads (#1553). An unavailable Person or a failed route clears it. */
    const samePersonDetail = !!(
        samePeopleWorkspace &&
        route.name === 'person' &&
        previousPersonId &&
        route.params &&
        String(route.params.personId) === previousPersonId
    );
    if (samePersonDetail && typeof prksRetainPersonEditAcrossRefresh === 'function') {
        prksRetainPersonEditAcrossRefresh(ctx, previousPersonEditing, previousPersonDraft, previousPersonWorksEditing);
    }
    const routeAbort = ctx.abortController;
    const routeSignal = routeAbort && routeAbort.signal;
    const stale = function () {
        return !ctx.isCurrent(generation);
    };
    const publishSidebar = function (data) {
        if (typeof prksPublishRouteSidebar === 'function') return prksPublishRouteSidebar(ctx, data, generation);
        if (stale()) return false;
        ctx.routeSidebar = data || {};
        return true;
    };

    if (typeof prksIsMainTabContext === 'function' ? prksIsMainTabContext(ctx) : true) {
        if (typeof prksSyncSidebarActive === 'function') prksSyncSidebarActive(route);
    }

    // Drop lazy-thumb observations for this pane before the route paint replaces
    // its DOM — otherwise never-intersected cards stay retained by the singleton
    // IntersectionObserver after the subtree is detached.
    if (
        !sameFolderWorkspace &&
        !sameConceptsWorkspace &&
        !sameFolderLibraryWorkspace &&
        !samePositionsWorkspace &&
        !sameArgumentsWorkspace &&
        !samePlaylistsWorkspace &&
        !samePeopleWorkspace &&
        !samePersonGroupsWorkspace &&
        !sameSearchWorkspace &&
        typeof window.prksReleaseLazyWorkThumbs === 'function'
    ) {
        window.prksReleaseLazyWorkThumbs(contentDiv);
    }
    if (!sameFolderWorkspace && !sameConceptsWorkspace && !sameFolderLibraryWorkspace && !samePositionsWorkspace && !sameArgumentsWorkspace && !samePlaylistsWorkspace && !samePeopleWorkspace && !samePersonGroupsWorkspace && !sameSearchWorkspace) {
        // One route-surface session per owner, so one dismiss covers every
        // route feature this context painted.
        if (typeof window.prksVueDismissRoute === 'function') {
            window.prksVueDismissRoute(ctx);
        }
        prksRenderRouteLoading(contentDiv, route.hash);
        const sameRecord = !!prevRoute && prevRoute.canonicalHash === route.canonicalHash;
        if (!sameRecord && typeof prksEmptyRightPanelForLoad === 'function') prksEmptyRightPanelForLoad(ctx);
    } else if (sameFolderWorkspace) {
        contentDiv.setAttribute('aria-busy', 'true');
        // aria-busy alone does not block activation. Retained Delete (in main),
        // New Folder (tree head), and the owned right panel must not mutate the
        // previous Folder while the destination resolves — but the hierarchy
        // tree must stay clickable so A→B→C can abort B.
        if (typeof prksSetFolderPendingOwnerInert === 'function') {
            prksSetFolderPendingOwnerInert(ctx, contentDiv, true);
        }
    } else if (sameFolderLibraryWorkspace || sameConceptsWorkspace || samePositionsWorkspace || sameArgumentsWorkspace || samePlaylistsWorkspace || samePeopleWorkspace || samePersonGroupsWorkspace || sameSearchWorkspace) {
        // In-place refresh: keep the Vue host and mark busy until paint.
        contentDiv.setAttribute('aria-busy', 'true');
    }

    let titleOpts = {};

    try {
        switch (route.name) {
            case 'folders': {
                const offlineFolders = await prksOfflineListFetch(
                    PRKS_FOLDERS_LIST_KEY, '/api/folders', routeSignal,
                    // A read that another page began can hold the counts from before a status change.
                    { routeDisplay: true, fresh: true, domain: PRKS_FOLDERS_DOMAIN, validate: prksIsFoldersIndexShape }
                );
                if (stale()) return;
                const cachedFolders = prksResolveOfflineFoldersIndex(offlineFolders);
                const folderOps = await prksReadDurableOperations();
                if (stale()) return;
                /* A device that created a folder here and holds no hierarchy at
                 * all still has folders: its own. */
                const effective = cachedFolders === null &&
                    prksPendingFolderCreates(folderOps || []).length
                    ? await prksEffectiveFolderRows([], folderOps)
                    : await prksEffectiveFolderRows(cachedFolders, folderOps);
                if (stale()) return;
                const folders = prksLibraryFolders(effective, null);
                if (!folders) {
                    // A cached [] is a real empty library; only a MISSING
                    // snapshot is an unavailable state.
                    prksPresentVueRoute(ctx, contentDiv, 'folder-library', {
                        contentRoot: contentDiv,
                        availability: 'unavailable',
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, offlineFolders);
                    break;
                }
                publishSidebar({ folderCount: folders.length });
                prksPresentVueRoute(ctx, contentDiv, 'folder-library', {
                    contentRoot: contentDiv,
                    availability: 'ready',
                    folders: folders,
                    offlineCached: offlineFolders.source === 'cache',
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineFolders);
                titleOpts = { skipPageEnter: sameFolderLibraryWorkspace };
                break;
            }
            case 'playlists': {
                if (typeof renderPlaylistsIndex === 'function') {
                    const offlinePlaylists = await prksOfflineListFetch(
                        PRKS_PLAYLISTS_LIST_KEY, '/api/playlists', routeSignal,
                        { routeDisplay: true, domain: PRKS_PLAYLISTS_DOMAIN, validate: prksIsPlaylistsIndexShape }
                    );
                    if (stale()) return;
                    const cachedPlaylists = prksResolveOfflinePlaylistsIndex(offlinePlaylists);
                    const playlistOps = await prksDurableOperationsOrNone();
                    if (stale()) return;
                    /* A playlist created here is real, so an index this device
                     * could not read is still a page when the queue holds one.
                     */
                    const pls = cachedPlaylists
                        ? await prksEffectivePlaylistRows(cachedPlaylists, playlistOps)
                        : await prksEffectivePlaylistRows([], playlistOps);
                    if (stale()) return;
                    if (!cachedPlaylists && !(pls && pls.length)) {
                        prksPresentVueRoute(ctx, contentDiv, 'playlists', {
                            availability: 'unavailable',
                            items: [],
                            generation: generation,
                        });
                        prksOfflinePrependBanner(contentDiv, null);
                        titleOpts = { skipPageEnter: samePlaylistsWorkspace };
                        break;
                    }
                    renderPlaylistsIndex(pls, contentDiv, ctx);
                    prksOfflinePrependBanner(contentDiv, offlinePlaylists);
                    titleOpts = { skipPageEnter: samePlaylistsWorkspace };
                } else {
                    contentDiv.innerHTML =
                        '<div class="prks-page-header page-header"><h1 class="prks-page-title">' + prksEscapeHtmlLite(prksI18n.t('playlists.index.title')) +
                        '</h1></div><p class="meta-row">' + prksEscapeHtmlLite(prksI18n.t('playlists.index.uiUnavailable')) + '</p>';
                }
                break;
            }
            case 'playlist-detail': {
                const plId = route.params.playlistId;
                if (typeof renderPlaylistDetail === 'function') {
                    /* The durable queue first: a playlist this device created
                     * and has not sent cannot exist on the server, and a real
                     * 404 is a domain answer ("no such playlist") rather than
                     * unavailability. */
                    const plOps = await prksDurableOperationsOrNone();
                    if (stale()) return;
                    const plDeleted = typeof prksPendingPlaylistDeletions === 'function' &&
                        prksPendingPlaylistDeletions(plOps).has(plId);
                    const plUnsent = !plDeleted &&
                        typeof prksPendingPlaylistCreates === 'function' &&
                        prksPendingPlaylistCreates(plOps).some(op => op.entity_id === plId);
                    const offlinePlaylist = plUnsent
                        ? { value: null, source: 'unavailable', cachedAt: null }
                        : await prksOfflineDetailFetch(
                            'playlist', plId, '/api/playlists/' + encodeURIComponent(plId), routeSignal,
                            { routeDisplay: true, domain: PRKS_PLAYLISTS_DOMAIN, validate: (value) => prksIsPlaylistShape(value, plId) }
                        );
                    if (stale()) return;
                    const resolvedPlaylist = prksResolveOfflinePlaylist(offlinePlaylist, plId);
                    if (plDeleted) {
                        resolvedPlaylist.unavailable = true;
                        resolvedPlaylist.playlist = null;
                    }
                    /* The browse catalogue is read only when a membership is
                     * pending: it is the one place a row for a video added here
                     * can come from, and a device with nothing pending must not
                     * pay for it. */
                    let addedWorks = [];
                    if (typeof prksPendingWorkPlaylists === 'function' &&
                        prksPendingWorkPlaylists(plOps).size) {
                        const browse = await prksOfflineWorksBrowseFetch(routeSignal, { routeDisplay: true });
                        if (stale()) return;
                        addedWorks = prksResolveOfflineWorksBrowse(browse) || [];
                    }
                    if (plUnsent) {
                        const pendingPlaylist = prksPendingCreatedPlaylist(plId, plOps);
                        resolvedPlaylist.playlist = pendingPlaylist;
                        resolvedPlaylist.unavailable = !pendingPlaylist;
                    }
                    if (resolvedPlaylist.unavailable) {
                        ctx.setEntity('playlist', null);
                        ctx.ui.playlistEditing = false;
                        ctx.ui.playlistRename = {};
                        prksPresentVueRoute(ctx, contentDiv, 'playlist-detail', {
                            availability: 'unavailable',
                            playlist: null,
                            playlistId: plId,
                            generation: generation,
                        });
                        prksOfflinePrependBanner(contentDiv, null);
                        titleOpts = {
                            notFound: true,
                            notFoundTitle: 'Playlist not available offline',
                            skipPageEnter: samePlaylistsWorkspace,
                        };
                        break;
                    }
                    const pl = typeof prksEffectivePlaylistDetail === 'function'
                        ? prksEffectivePlaylistDetail(resolvedPlaylist.playlist, plOps, addedWorks)
                        : resolvedPlaylist.playlist;
                    if (offlinePlaylist.source === 'server' && !plUnsent &&
                        typeof prksPreparePlaylistOrderBase === 'function') {
                        void prksPreparePlaylistOrderBase(plId, plOps, offlinePlaylist.value);
                    }
                    await prksHydratePendingWorkMetadata();
                    if (stale()) return;
                    ctx.setEntity('playlist', pl);
                    ctx.ui.playlistEditing = false;
                    ctx.ui.playlistRename = {};
                    publishSidebar(
                        pl
                            ? {
                                  playlistTitle: pl.title || 'Playlist',
                                  itemCount: Array.isArray(pl.items) ? pl.items.length : 0,
                              }
                            : { playlistTitle: 'Playlist', itemCount: 0 }
                    );
                    renderPlaylistDetail(ctx, pl, contentDiv);
                    prksOfflinePrependBanner(contentDiv, offlinePlaylist);
                    titleOpts = pl
                        ? { entityTitle: pl.title || prksI18n.t('playlists.index.fallbackTitle'), skipPageEnter: samePlaylistsWorkspace }
                        : { notFound: true, notFoundTitle: prksI18n.t('playlists.detail.notFound'), skipPageEnter: samePlaylistsWorkspace };
                } else {
                    contentDiv.innerHTML =
                        '<div class="prks-page-header page-header"><h1 class="prks-page-title">' + prksEscapeHtmlLite(prksI18n.t('playlists.index.title')) +
                        '</h1></div><p class="meta-row">' + prksEscapeHtmlLite(prksI18n.t('playlists.index.uiUnavailable')) + '</p>';
                }
                break;
            }
            case 'folder-detail': {
                const folderId = route.params.folderId;
                /* The durable queue first: a folder this device created and has
                 * not sent cannot exist on the server, and a real 404 is a
                 * domain answer ("no such folder") rather than unavailability. */
                const read = await prksReadAcrossQueue(false, async (detailOps) => {
                    if (stale()) return null;
                    const folderDeleted = prksPendingFolderDeletions(detailOps).has(folderId);
                    const folderUnsent = !folderDeleted &&
                        prksPendingFolderCreates(detailOps).some(op => op.entity_id === folderId);
                    const offlineFolder = folderUnsent
                        ? { value: null, source: 'unavailable', cachedAt: null }
                        : await prksOfflineDetailFetch(
                            'folder', folderId, '/api/folders/' + encodeURIComponent(folderId), routeSignal,
                            { routeDisplay: true, domain: PRKS_FOLDERS_DOMAIN, validate: (value) => prksIsFolderShape(value, folderId) }
                        );
                    if (stale()) return null;
                    const resolvedFolder = prksResolveOfflineFolder(offlineFolder, folderId);
                    if (folderDeleted) {
                        resolvedFolder.unavailable = true;
                        resolvedFolder.folder = null;
                    }
                    if (folderUnsent) {
                        resolvedFolder.folder = await prksPendingCreatedFolder(folderId, detailOps);
                        if (stale()) return null;
                        resolvedFolder.unavailable = !resolvedFolder.folder;
                    }
                    if (resolvedFolder.unavailable) {
                        // A deletion refused during the server read leaves that read valid: read again.
                        if (folderDeleted) await prksQueueAfterRead(detailOps, false);
                        return { folderUnsent, offlineFolder, resolvedFolder, folder: null };
                    }
                    const folder = await prksProjectFolderDetail(resolvedFolder.folder, detailOps, {
                        signal: routeSignal, stale, routeDisplay: true,
                    });
                    return { folderUnsent, offlineFolder, resolvedFolder, folder };
                });
                if (stale() || !read) return;
                const { folderUnsent, offlineFolder, resolvedFolder, folder } = read;
                if (resolvedFolder.unavailable) {
                    ctx.setEntity('folder', null);
                    prksPresentVueRoute(ctx, contentDiv, 'folder-detail', {
                        availability: 'unavailable',
                        folder: null,
                        folderId: folderId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { notFound: true, notFoundTitle: 'Folder not available offline' };
                    break;
                }
                if (stale()) return;
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                ctx.setEntity('folder', folder);
                if (folder && typeof prksOpenFolderPrivateNotes === 'function') {
                    void prksOpenFolderPrivateNotes(ctx, resolvedFolder.folder,
                        folderUnsent ? 'pending-create' : offlineFolder.source);
                }
                prksPresentVueRoute(ctx, contentDiv, 'folder-detail', {
                    availability: folder ? 'ready' : 'not-found',
                    folder: folder,
                    folderId: folderId,
                    offlineCached: offlineFolder.source === 'cache',
                    preserveWorkspace: sameFolderWorkspace,
                    generation: generation,
                });
                // In-place commit keeps the shell: drop prior route banners before
                // destination provenance (or none) is applied.
                if (sameFolderWorkspace) {
                    prksClearRouteScopedApiWarningBanners(contentDiv);
                }
                prksOfflinePrependBanner(contentDiv, offlineFolder);
                titleOpts = folder
                    ? {
                          entityTitle: folder.title || 'Folder',
                          skipPageEnter: sameFolderWorkspace,
                      }
                    : { notFound: true, notFoundTitle: 'Folder not found' };
                break;
            }
            case 'people': {
                const offlinePeople = await prksOfflinePeopleFetch(routeSignal, { routeDisplay: true });
                if (stale()) return;
                const persons = prksResolveOfflinePeopleIndex(offlinePeople);
                if (!persons) {
                    renderPeopleListUnavailable(contentDiv, ctx);
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { skipPageEnter: samePeopleWorkspace };
                    break;
                }
                renderPeopleList(ctx, persons, contentDiv);
                prksOfflinePrependBanner(contentDiv, offlinePeople);
                titleOpts = { skipPageEnter: samePeopleWorkspace };
                break;
            }
            case 'people-role': {
                const roleFilter = route.params.knownRole ? route.params.role : null;
                // The same complete list under the same key: role views are
                // local projections, never separately cached server subsets.
                const offlineRolePeople = await prksOfflinePeopleFetch(routeSignal, { routeDisplay: true });
                if (stale()) return;
                const rolePersons = prksResolveOfflinePeopleIndex(offlineRolePeople);
                publishSidebar({ role: roleFilter || route.params.role || 'Unknown role' });
                if (!roleFilter) {
                    prksPresentVueRoute(ctx, contentDiv, 'people', {
                        unknownRole: true,
                        items: Array.isArray(rolePersons) ? rolePersons : [],
                        roleFilter: route.params.role || '',
                        generation: generation,
                    });
                    titleOpts = { skipPageEnter: samePeopleWorkspace };
                    break;
                }
                if (!rolePersons) {
                    renderPeopleListUnavailable(contentDiv, ctx);
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { skipPageEnter: samePeopleWorkspace };
                    break;
                }
                renderPeopleList(ctx, rolePersons, contentDiv, { roleFilter });
                prksOfflinePrependBanner(contentDiv, offlineRolePeople);
                titleOpts = { skipPageEnter: samePeopleWorkspace };
                break;
            }
            case 'people-groups': {
                const offlineGroups = await prksOfflineListFetch(
                    PRKS_PERSON_GROUPS_LIST_KEY, '/api/person-groups', routeSignal,
                    { routeDisplay: true, domain: PRKS_PERSON_GROUPS_DOMAIN, validate: prksIsPersonGroupsIndexShape }
                );
                if (stale()) return;
                const cachedGroups = prksResolveOfflinePersonGroupsIndex(offlineGroups);
                const ops = await prksDurableOperationsOrNone();
                if (stale()) return;
                /* A device that created a group here and holds no catalogue at
                 * all still has groups: its own. Reporting "not available"
                 * would deny the user the record they just made. */
                const groups = cachedGroups === null && prksPendingPersonGroupCreates(ops).length
                    ? await prksEffectivePersonGroupRows([], ops)
                    : await prksEffectivePersonGroupRows(cachedGroups, ops);
                if (stale()) return;
                if (!groups) {
                    prksPresentVueRoute(ctx, contentDiv, 'person-groups', {
                        availability: 'unavailable',
                        items: [],
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { skipPageEnter: samePersonGroupsWorkspace };
                    break;
                }
                publishSidebar({ groupCount: Array.isArray(groups) ? groups.length : 0 });
                prksPresentVueRoute(ctx, contentDiv, 'person-groups', {
                    availability: 'ready',
                    items: groups,
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineGroups);
                titleOpts = { skipPageEnter: samePersonGroupsWorkspace };
                break;
            }
            case 'person-group-detail': {
                const groupId = route.params.groupId;
                /* Read the durable queue FIRST. A record this device created
                 * and has not sent cannot exist on the server, so asking would
                 * 404 by construction -- and a real HTTP 404 is a domain answer
                 * ("no such group"), not unavailability, so the page would say
                 * "not found" about a group the user is looking at. */
                const groupOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                const groupDeleted = prksPendingPersonGroupDeletions(groupOps).has(groupId);
                const groupUnsent = !groupDeleted &&
                    prksPendingPersonGroupCreates(groupOps).some(op => op.entity_id === groupId);
                const offlineGroup = groupUnsent
                    ? { value: null, source: 'unavailable', cachedAt: null }
                    : await prksOfflineDetailFetch(
                        'person-group', groupId, '/api/person-groups/' + encodeURIComponent(groupId), routeSignal,
                        { routeDisplay: true, domain: PRKS_PERSON_GROUPS_DOMAIN, validate: (value) => prksIsPersonGroupShape(value, groupId) }
                    );
                if (stale()) return;
                const resolvedGroup = prksResolveOfflinePersonGroup(offlineGroup, groupId);
                if (groupDeleted) {
                    resolvedGroup.unavailable = true;
                    resolvedGroup.group = null;
                }
                if (groupUnsent) {
                    const pendingGroup = await prksPendingCreatedPersonGroup(groupId, groupOps);
                    if (stale()) return;
                    resolvedGroup.group = pendingGroup;
                    resolvedGroup.unavailable = !pendingGroup;
                }
                if (resolvedGroup.unavailable) {
                    ctx.setEntity('personGroup', null);
                    if (ctx.ui) {
                        ctx.ui.personGroupEditing = false;
                        ctx.ui.personGroupMembersEditing = false;
                        ctx.ui.personGroupFieldBaseline = null;
                        ctx.ui.personGroupEditPin = null;
                    }
                    prksPresentVueRoute(ctx, contentDiv, 'person-group-detail', {
                        availability: 'unavailable',
                        group: null,
                        groupId: groupId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Group not available offline',
                        skipPageEnter: samePersonGroupsWorkspace,
                    };
                    break;
                }
                const group = await prksEffectivePersonGroupRecord(resolvedGroup.group);
                if (stale()) return;
                if (!group) {
                    ctx.setEntity('personGroup', null);
                    prksPresentVueRoute(ctx, contentDiv, 'person-group-detail', {
                        availability: 'not-found',
                        group: null,
                        groupId: groupId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Group not found',
                        skipPageEnter: samePersonGroupsWorkspace,
                    };
                } else {
                    const preserveMembersEditing =
                        sameGroupDetail &&
                        previousPersonGroupMembersEditing &&
                        !!(ctx.ui && ctx.ui.personGroupMembersEditing) &&
                        offlineGroup.source === 'server';
                    const preserveGroupEditing =
                        sameGroupDetail &&
                        previousPersonGroupEditing &&
                        !!(ctx.ui && ctx.ui.personGroupEditing);
                    ctx.setEntity('personGroup', group);
                    if (typeof prksRetainPersonGroupEditAcrossRefresh === 'function') {
                        prksRetainPersonGroupEditAcrossRefresh(
                            ctx,
                            preserveGroupEditing,
                            preserveMembersEditing
                        );
                    } else {
                        ctx.ui.personGroupEditing = preserveGroupEditing;
                        ctx.ui.personGroupMembersEditing = preserveMembersEditing;
                    }
                    prksPresentVueRoute(ctx, contentDiv, 'person-group-detail', {
                        availability: 'ready',
                        group: group,
                        groupId: group.id,
                        editing: !!(ctx.ui && ctx.ui.personGroupEditing),
                        membersEditing: !!(ctx.ui && ctx.ui.personGroupMembersEditing),
                        editNotice: ctx.ui && ctx.ui.personGroupEditNotice,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, offlineGroup);
                    titleOpts = {
                        entityTitle: group.name || 'Group',
                        skipPageEnter: samePersonGroupsWorkspace,
                    };
                }
                break;
            }
            case 'recent': {
                // Served from its OWN snapshot, never recomputed from the
                // stable catalog: the canonical order is top-N by
                // last_opened_at with an id tie-break, and an open refreshes
                // only this list.
                const queued = () => (window.prksSync ? prksSync.store.listOperations() : []);
                // An open can reach the server after the list was read there and leave the queue
                // before the page looks again. The queue from before the read still has it.
                const queuedBefore = await queued();
                if (stale()) return;
                const offlineRecent = await prksOfflineBrowseFetch(
                    PRKS_RECENT_LIST_KEY, PRKS_RECENT_DOMAIN, '/api/recent',
                    prksIsRecentIndexShape, routeSignal, { routeDisplay: true }
                );
                if (stale()) return;
                const base = prksResolveOfflineBrowseList(
                    offlineRecent, prksIsRecentIndexShape, 'Recent'
                );
                // Acknowledged snapshot + durable pending open events. Pending
                // intent is never written into the cached list itself, and a
                // missing snapshot stays missing: one open event is not a
                // Recent page. Reconstructed from prks-local-v1, so it survives
                // a reload rather than living in this tab's memory.
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                // Two overlays compose: pending open events change where a row
                // SITS, pending edits change what it SAYS. The opens come
                // first, because they can add a row that has edits too.
                const rows = base && typeof prksEffectiveRecent === 'function' && window.prksSync
                    ? prksEffectiveRecent(base, queuedBefore.concat(await queued())
                        .concat(await prksOpenedHere(base, offlineRecent.source === 'server', routeSignal))) : base;
                const works = prksEffectiveBrowseRows(rows, 'recent');
                if (stale()) return;
                if (!works) {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Recently opened not available offline', page: prksRoutePageName(route) });
                    break;
                }
                publishSidebar({ workCount: works.length });
                prksPresentVueRoute(ctx, contentDiv, 'recent', {
                    rows: works,
                    offlineCached: offlineRecent.source === 'cache',
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineRecent);
                break;
            }
            case 'saved-views': {
                if (typeof prksOfflineRuntimeState === 'function' &&
                    prksOfflineRuntimeState() !== 'online') {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Saved Views require a connection', page: prksRoutePageName(route) });
                    break;
                }
                // Vue reads and writes Saved Views through its records service.
                prksPresentVueRoute(ctx, contentDiv, 'saved-views', {
                    generation: generation,
                });
                break;
            }
            case 'saved-view-detail': {
                if (typeof prksOfflineRuntimeState === 'function' &&
                    prksOfflineRuntimeState() !== 'online') {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Saved View results require a connection', page: prksRoutePageName(route) });
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Saved View results require a connection',
                    };
                    break;
                }
                const viewId = route.params.viewId;
                // Record: frontend-app records service, cancelled with this
                // route. Rows: this coordinator's search read below.
                let view = null;
                let viewReadFailed = false;
                try {
                    view = await window.prksSavedViewRecords.get(viewId, routeSignal);
                } catch (err) {
                    if (stale() || (typeof prksIsAbortError === 'function' && prksIsAbortError(err))) return;
                    viewReadFailed = true;
                }
                if (stale()) return;
                ctx.setEntity('savedView', view || null);
                if (viewReadFailed) {
                    prksPresentVueRoute(ctx, contentDiv, 'saved-view-detail', {
                        availability: 'error',
                        viewId: viewId,
                        generation: generation,
                    });
                    titleOpts = { notFound: true, notFoundTitle: 'Could not load Saved View' };
                    break;
                }
                if (!view) {
                    prksPresentVueRoute(ctx, contentDiv, 'saved-view-detail', {
                        availability: 'not-found',
                        viewId: viewId,
                        generation: generation,
                    });
                    titleOpts = { notFound: true, notFoundTitle: 'Saved View not found' };
                    break;
                }
                prksFollowSavedViewDetail(ctx, route, view, routeSignal, stale);
                const mapped = prksSearchQueryCodec.optionsFromDefinition(view.search || {});
                const { rows, folders, error: searchError } = await prksEffectiveSearchResults(
                    mapped.q, mapped.tag, mapped.options, routeSignal, stale);
                if (stale()) return;
                prksPresentVueRoute(ctx, contentDiv, 'saved-view-detail', {
                    availability: 'ready',
                    view: view,
                    viewId: view.id,
                    searchHash: prksSearchQueryCodec.hashFromDefinition(view.search || {}, view),
                    rows: rows,
                    folders: folders,
                    error: searchError,
                    generation: generation,
                });
                titleOpts = { entityTitle: view.name || 'Saved View' };
                break;
            }
            case 'projects': {
                // Vue reads Research Projects through the offline cache and writes them to the durable queue.
                prksPresentVueRoute(ctx, contentDiv, 'projects', { generation: generation });
                break;
            }
            case 'project-detail': {
                const projectId = route.params.projectId;
                // The Vue bundle can register its records after the page loaded.
                prksWatchProjectTitles();
                let projectTitle = null;
                let projectReadFailed = false;
                try {
                    projectTitle = await window.prksReadProjectTitle(projectId, routeSignal);
                } catch (err) {
                    if (stale() || (typeof prksIsAbortError === 'function' && prksIsAbortError(err))) return;
                    projectReadFailed = true;
                }
                if (stale()) return;
                prksPresentVueRoute(ctx, contentDiv, 'project-detail', {
                    projectId: projectId,
                    destination: route.params.destination,
                    generation: generation,
                });
                if (projectTitle) {
                    titleOpts = { entityTitle: projectTitle };
                } else {
                    const offline = typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online';
                    const failedTitle = offline ? 'projects.detail.unavailable' : 'projects.detail.loadError';
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: prksI18n.t(projectReadFailed ? failedTitle : 'projects.detail.notFound'),
                    };
                }
                break;
            }
            case 'notes': {
                prksPresentVueRoute(ctx, contentDiv, 'notes', { generation: generation });
                break;
            }
            case 'note-detail': {
                const noteId = route.params.noteId;
                let noteRead = null;
                let noteReadFailed = false;
                try {
                    noteRead = await window.prksReadNoteForPage(noteId, routeSignal);
                } catch (err) {
                    if (stale() || (typeof prksIsAbortError === 'function' && prksIsAbortError(err))) return;
                    noteReadFailed = true;
                }
                if (stale()) return;
                prksPresentVueRoute(ctx, contentDiv, 'note-detail', {
                    noteId: noteId, read: noteRead, readFailed: noteReadFailed, signal: routeSignal, generation: generation,
                });
                const noteOffline = typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online';
                titleOpts = noteRead ? { entityTitle: noteRead.name } : {
                    notFound: true,
                    notFoundTitle: prksI18n.t(!noteReadFailed ? 'notes.detail.notFound'
                        : noteOffline ? 'notes.detail.unavailable' : 'notes.detail.loadFailed'),
                };
                break;
            }
            case 'progress': {
                const status = route.params.status;
                const offlineBrowse = await prksOfflineWorksBrowseFetch(routeSignal, { routeDisplay: true });
                if (stale()) return;
                const base = prksResolveOfflineWorksBrowse(offlineBrowse);
                if (!base) {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Progress not available offline', page: prksRoutePageName(route) });
                    break;
                }
                // Acknowledged catalog + pending edits, through the projection's
                // own derivation. Vue filters these effective rows. It does not
                // read the cache or the durable queue, and the cached catalog
                // itself is never rewritten.
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                const works = prksEffectiveBrowseRows(base, 'works-browse');
                publishSidebar({ status });
                if (stale()) return;
                prksPresentVueRoute(ctx, contentDiv, 'progress', {
                    status: status,
                    rows: works,
                    offlineCached: offlineBrowse.source === 'cache',
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineBrowse);
                break;
            }
            case 'processing-files': {
                const contentMode = await prksLibraryContentMode();
                if (stale()) return;
                // Unconfirmed: the route error view (with Retry), never a
                // guessed page.
                if (contentMode !== 'postgres') throw new Error('The Library content is not confirmed yet.');
                // The queue page reads its items and moves the badge itself.
                const folders = typeof fetchFolders === 'function'
                    ? await fetchFolders({ signal: routeSignal })
                    : [];
                if (stale()) return;
                prksPresentVueRoute(ctx, contentDiv, 'processing-queue', {
                    folders: Array.isArray(folders) ? folders : [],
                    docTypes: Array.isArray(window.PRKS_DOC_TYPES) ? window.PRKS_DOC_TYPES : [],
                    generation: generation,
                });
                break;
            }
            case 'search': {
                if (searchOffline) {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Search requires a connection', page: prksRoutePageName(route) });
                    break;
                }
                const query = route.params.q || '';
                const tag = route.params.tag || '';
                const author = route.params.author || '';
                const publisher = route.params.publisher || '';
                const copy = { copy_kind: route.params.copy_kind || '', copy_place: route.params.copy_place || '' };
                const any = route.params.any || '';
                const { rows, folders, error: searchError } = await prksEffectiveSearchResults(
                    query, tag, { author, publisher, ...copy, any }, routeSignal, stale);
                if (stale()) return;
                if (!internalRefresh && !searchError) {
                    const made = prksSearchQueryCodec.definitionFromRoute(route);
                    if (made.ok) window.prksActivity?.searched(made.definition, rows.length + folders.length);
                }
                publishSidebar({
                    query,
                    tag,
                    author,
                    publisher,
                    onPaper: copy.copy_kind === 'paper',
                    place: copy.copy_place,
                    resultCount: searchError ? null : rows.length + folders.length,
                });
                titleOpts = { skipPageEnter: sameSearchWorkspace };
                prksPresentVueRoute(ctx, contentDiv, 'search', {
                    request: { q: query, tag, author, publisher, ...copy, any, view: route.params.view || '', rev: route.params.rev || '' },
                    canonicalHash: route.canonicalHash,
                    rows: rows,
                    folders: folders,
                    error: searchError,
                    generation: generation,
                });
                break;
            }
            case 'tags': {
                // The coordinator loads every tag with its counts. Vue paints
                // the lists and the edit and merge controls. It does not fetch.
                let rawTags;
                try {
                    rawTags = await fetchTags({ usage: true, signal: routeSignal, requireAvailable: true });
                } catch (err) {
                    if (stale()) return;
                    if (typeof prksOfflineRuntimeState !== 'function' || prksOfflineRuntimeState() === 'online') throw err;
                    const unavailable = prksI18n.t('tags.unavailable');
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: unavailable, page: prksRoutePageName(route) });
                    break;
                }
                if (stale()) return;
                const ops = await prksDurableOperationsOrNone();
                if (stale()) return;
                prksTagUsageRead.set(ctx, rawTags);
                prksTagsPainted.set(ctx, prksWaitingTagChanges(ops));
                prksPresentVueRoute(ctx, contentDiv, 'tags', {
                    tags: prksEffectiveTagUsage(rawTags, ops),
                    generation: generation,
                });
                break;
            }
            case 'publishers': {
                if (typeof prksOfflineRuntimeState === 'function' &&
                    prksOfflineRuntimeState() !== 'online') {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Publishers require a connection', page: prksRoutePageName(route) });
                    break;
                }
                // Vue reads and writes Publishers through its typed client.
                prksPresentVueRoute(ctx, contentDiv, 'publishers', {
                    generation: generation,
                });
                break;
            }
            case 'types': {
                const offlineBrowse = await prksOfflineWorksBrowseFetch(routeSignal, { routeDisplay: true });
                if (stale()) return;
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                const works = prksEffectiveBrowseRows(
                    prksResolveOfflineWorksBrowse(offlineBrowse), 'works-browse');
                if (!works) {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Types not available offline', page: prksRoutePageName(route) });
                    break;
                }
                // Grouping stays here so the sidebar and the Vue list share one
                // model. Vue does not regroup or read the durable queue.
                const typesModel = typeof prksTypesIndexModel === 'function'
                    ? prksTypesIndexModel(works)
                    : { rows: [], typeCount: 0, totalFiles: 0 };
                publishSidebar({
                    typeCount: typesModel.typeCount,
                    totalFiles: typesModel.totalFiles,
                });
                prksPresentVueRoute(ctx, contentDiv, 'types', {
                    rows: typesModel.rows,
                    formats: prksTypesFormats(works),
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineBrowse);
                break;
            }
            case 'type-detail': {
                const offlineBrowse = await prksOfflineWorksBrowseFetch(routeSignal, { routeDisplay: true });
                if (stale()) return;
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                const works = prksEffectiveBrowseRows(
                    prksResolveOfflineWorksBrowse(offlineBrowse), 'works-browse');
                if (!works) {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'offline', reason: 'Types not available offline', page: prksRoutePageName(route) });
                    break;
                }
                const format = route.params.format;
                const typeDetail = format ? prksTypesFormatModel(works, format) : typeof prksTypesDetailModel === 'function'
                    ? prksTypesDetailModel(works, route.params.docType)
                    : { docType: route.params.docType, label: route.params.docType, works: [], workCount: 0 };
                publishSidebar({
                    format: format,
                    docType: typeDetail.docType,
                    docTypeLabel: typeDetail.label,
                    workCount: typeDetail.workCount,
                });
                prksPresentVueRoute(ctx, contentDiv, 'type-detail', {
                    docType: typeDetail.docType,
                    format: format,
                    label: typeDetail.label,
                    canonicalHash: route.canonicalHash,
                    rows: typeDetail.works,
                    offlineCached: offlineBrowse.source === 'cache',
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineBrowse);
                break;
            }
            case 'work': {
                const workId = route.params.workId;
                /* Durable-queue hydration must not block a cached Work from
                 * painting (metadata editor races gate listOperations on
                 * purpose). CREATE/DELETE classification uses the live set
                 * plus a targeted persisted lifecycle marker — never an
                 * empty-ops Promise.race, and never a full listOperations
                 * scan on every cached open. Pending CREATE_WORK has no
                 * cache row — only then await the queue before any network
                 * GET. */
                const workOpsPromise = prksReadDurableOperations().then(function (ops) {
                    if (Array.isArray(ops) && typeof prksApplyLiveWorkLifecycleFromOperations === 'function') {
                        prksApplyLiveWorkLifecycleFromOperations(ops);
                    }
                    return ops;
                });
                let cachedWork = null;
                try {
                    if (typeof prksOfflinePeekEntity === 'function') {
                        cachedWork = await prksOfflinePeekEntity('work', workId);
                    }
                } catch (_e) {
                    cachedWork = null;
                }
                if (stale()) return;
                let workOps = [];
                let workOpsKnown = false;
                let offlineWork = { value: null, source: 'unavailable', cachedAt: null };
                const lifecycle = typeof prksResolveWorkLifecycle === 'function'
                    ? await prksResolveWorkLifecycle(workId)
                    : null;
                if (stale()) return;
                const liveDeleted = lifecycle === 'delete';
                const liveUnsent = lifecycle === 'create';
                let workDeleted = false;
                let work = null;
                if (cachedWork) {
                    if (liveDeleted) {
                        offlineWork = { value: null, source: 'unavailable', cachedAt: null };
                        workOps = await workOpsPromise;
                        workOpsKnown = Array.isArray(workOps);
                        if (!workOpsKnown) workOps = [];
                        if (stale()) return;
                    } else {
                        offlineWork = await prksOfflineDetailFetch(
                            'work',
                            workId,
                            '/api/works/' + encodeURIComponent(workId),
                            routeSignal,
                            { routeDisplay: true }
                        );
                        if (stale()) return;
                        /* Background: a cached ordinary Work paints without
                         * waiting on this read. When it resolves, a missed
                         * pending DELETE drops the projection, and metadata
                         * or role overlays republish onto effectiveWork only. */
                        void workOpsPromise.then(function (ops) {
                            if (stale()) return;
                            /* null is a failed read. Do not treat it as an empty queue. */
                            if (!Array.isArray(ops)) return;
                            workOps = ops;
                            if (typeof prksPendingWorkDeletions === 'function' &&
                                prksPendingWorkDeletions(workOps).has(workId)) {
                                /* The cached row may already be a ready projection.
                                 * Clearing the entity alone leaves that projection
                                 * for a later placement refresh to republish. */
                                workDeleted = true;
                                work = null;
                                if (typeof prksProjectWorkRoute === 'function' &&
                                    typeof prksPublishWorkRouteProjection === 'function') {
                                    const deletedProjection = prksPublishWorkRouteProjection(
                                        ctx,
                                        generation,
                                        prksProjectWorkRoute({
                                            workId: workId,
                                            owner: { tabId: ctx.tabId, generation: generation },
                                            availability: 'unavailable',
                                            lifecycle: 'pending-delete',
                                            provenance: 'cache',
                                            work: null,
                                            effectiveWork: null,
                                            recordOpen: false,
                                        })
                                    );
                                    if (!deletedProjection) return;
                                } else if (ctx.setEntity) {
                                    ctx.setEntity('work', null);
                                }
                                prksRenderPageState(ctx, contentDiv, generation, { kind: 'unsaved', reason: 'File not available offline' });
                                return;
                            }
                            if (!prksApplyReadWorkOperations(workOps)) return;
                            if (stale()) return;
                            if (typeof prksProjectWorkRoute !== 'function' ||
                                typeof prksPublishWorkRouteProjection !== 'function' ||
                                !ctx.getResource) return;
                            const current = ctx.getResource('workRouteProjection');
                            if (!current || current.availability !== 'ready' || current.workId !== workId) return;
                            if (current.ownerTabId !== ctx.tabId || current.ownerGeneration !== generation) return;
                            const entity = ctx.getEntity ? ctx.getEntity('work') : null;
                            const base = entity && entity.id === workId ? entity : null;
                            if (!base) return;
                            let effective = base;
                            if (typeof prksEffectiveWorkSync === 'function') {
                                effective = prksEffectiveWorkSync(base);
                            }
                            if (effective && typeof prksEffectiveWorkDetailRoles === 'function') {
                                effective = prksEffectiveWorkDetailRoles(effective);
                            }
                            if (effective === base && current.effectiveWork === current.work) return;
                            if (stale()) return;
                            const refreshed = prksPublishWorkRouteProjection(
                                ctx,
                                generation,
                                prksProjectWorkRoute({
                                    workId: workId,
                                    owner: { tabId: ctx.tabId, generation: generation },
                                    availability: 'ready',
                                    lifecycle: current.lifecycle,
                                    provenance: current.provenance,
                                    work: base,
                                    effectiveWork: effective,
                                    recordOpen: false,
                                })
                            );
                            if (!refreshed) return;
                            prksCarryWorkObservation(base, refreshed.work);
                            if (refreshed.work) work = refreshed.work;
                            /* The first paint used the maps it already had.
                             * Refresh the selected panel so pending metadata
                             * appears, without switching Annotations to Details. */
                            if (stale()) return;
                            const ownedNow = ctx.getResource('workRouteProjection');
                            if (!ownedNow || ownedNow.ownerTabId !== ctx.tabId ||
                                ownedNow.ownerGeneration !== generation ||
                                ownedNow.workId !== workId ||
                                ownedNow.availability !== 'ready') return;
                            const focused = typeof prksTabContextIsFocused === 'function'
                                ? prksTabContextIsFocused(ctx) : true;
                            if (!focused || typeof updatePanelContent !== 'function') return;
                            const panelTab = (ctx.ui && ctx.ui.rightPanelTab) || 'details';
                            updatePanelContent(panelTab);
                        });
                    }
                } else {
                    workOps = await workOpsPromise;
                    workOpsKnown = Array.isArray(workOps);
                    if (!workOpsKnown) workOps = [];
                    if (stale()) return;
                    const workDeletedEarly = liveDeleted ||
                        (typeof prksPendingWorkDeletions === 'function' &&
                            prksPendingWorkDeletions(workOps).has(workId));
                    const workUnsentEarly = liveUnsent || (!workDeletedEarly &&
                        typeof prksPendingWorkCreates === 'function' &&
                        prksPendingWorkCreates(workOps).some(op => op.entity_id === workId));
                    if (!workUnsentEarly && !workDeletedEarly) {
                        offlineWork = await prksOfflineDetailFetch(
                            'work',
                            workId,
                            '/api/works/' + encodeURIComponent(workId),
                            routeSignal,
                            { routeDisplay: true }
                        );
                        if (stale()) return;
                    }
                }
                const mergedInto = typeof prksMergedWorkTarget === 'function'
                    ? prksMergedWorkTarget(workId, offlineWork && offlineWork.value) : null;
                if (mergedInto && typeof prksNavigate === 'function') {
                    window.prksMovePlaceToMergedFile?.(workId, mergedInto, ctx.tabId);
                    prksNavigate('#/works/' + encodeURIComponent(mergedInto),
                        { replace: true, tabId: ctx.tabId, internalRefresh: internalRefresh });
                    return;
                }
                workDeleted = liveDeleted ||
                    (typeof prksPendingWorkDeletions === 'function' &&
                        prksPendingWorkDeletions(workOps).has(workId));
                const workUnsent = liveUnsent || (!workDeleted &&
                    typeof prksPendingWorkCreates === 'function' &&
                    prksPendingWorkCreates(workOps).some(op => op.entity_id === workId));
                if (workUnsent) {
                    offlineWork = { value: null, source: 'unavailable', cachedAt: null };
                }
                if (stale()) return;
                // This route IS the genuine foreground open, so it is the only
                // place that records one. The read itself is pure; the explicit
                // event is what reorders #/recent. It takes the durable path
                // whether or not PRKS is reachable -- a Work opened from cache
                // offline is just as genuinely opened -- so online and offline
                // share one implementation rather than diverging.
                // Fire-and-forget, and deliberately never awaited: recording
                // the activity must not delay or endanger showing the Work.
                const recordWorkOpen = typeof prksWorkOpenShouldRecord === 'function'
                    ? prksWorkOpenShouldRecord(internalRefresh, offlineWork.value)
                    : (!internalRefresh && !!offlineWork.value);
                if (recordWorkOpen && offlineWork.value && typeof prksRecordWorkOpened === 'function') {
                    void prksRecordWorkOpened(offlineWork.value);
                }
                if (!offlineWork.value && offlineWork.source === 'server' &&
                    typeof prksForgetWorkOpened === 'function') {
                    void prksForgetWorkOpened(workId);
                    window.prksActivity?.forget('work', workId);
                }
                /* Where this file has been FILED and which PLAYLIST it is in,
                 * as the user last decided -- the acknowledged record plus any
                 * unsynchronized move. The cards that name a folder and a
                 * playlist are both rendered from this object.
                 *
                 * The maps are applied synchronously and refreshed WITHOUT
                 * blocking: this page renders from the cached entity, and
                 * making it wait on a durable read first would delay the whole
                 * Work behind bookkeeping. When the refresh lands it corrects
                 * the record in place rather than holding up the paint. */
                work = prksPlacePendingWork(offlineWork.value);
                if (workDeleted) {
                    work = null;
                }
                if (workUnsent && typeof prksPendingWorkDetail === 'function') {
                    const createOp = prksPendingWorkCreates(workOps).find(
                        op => op.entity_id === workId);
                    work = prksPlacePendingWork(prksPendingWorkDetail(createOp));
                }
                if (work && !internalRefresh) window.prksActivity?.opened('work', workId, String(work.title || ''));
                if (work && typeof prksRememberWorkNotesCanonical === 'function') {
                    /* A cached Work body is never verified against the server's revision. */
                    prksRememberWorkNotesCanonical(ctx, work,
                        workUnsent ? 'pending-create' : offlineWork.source);
                }
                if (work && typeof prksEnsureWorkNotesBase === 'function') {
                    void prksEnsureWorkNotesBase(ctx, work, { pendingCreate: !!workUnsent });
                }
                if (typeof prksRefreshPendingWorkNotes === 'function') {
                    void prksRefreshPendingWorkNotes();
                }
                /* Folder and playlist refresh stays parallel with the video
                 * source read. It must not wait for that read, and the source
                 * read must not wait for it. A fast result corrects the
                 * in-flight Work; a late result updates only this owner. */
                if (work) {
                    void Promise.all([
                        typeof prksRefreshPendingWorkFolders === 'function'
                            ? prksRefreshPendingWorkFolders() : null,
                        typeof prksRefreshPendingWorkPlaylists === 'function'
                            ? prksRefreshPendingWorkPlaylists() : null,
                    ]).then(function () {
                        if (stale() || !work) return;
                        const projection = ctx.getResource
                            ? ctx.getResource('workRouteProjection') : null;
                        const owned = !!(projection
                            && projection.ownerTabId === ctx.tabId
                            && projection.ownerGeneration === generation
                            && projection.workId === work.id
                            && projection.availability === 'ready');
                        const entity = ctx.getEntity ? ctx.getEntity('work') : null;
                        const samePainted = !!(entity && entity.id === work.id);
                        const base = (owned && samePainted) ? entity : work;
                        const next = prksPlacePendingWork(base);
                        if (!next || next === base) return;
                        work = next;
                        if (typeof prksReplaceWorkRoutePlacement === 'function') {
                            if (!owned) return;
                            const replaced = prksReplaceWorkRoutePlacement(ctx, generation, next);
                            if (!replaced) return;
                        } else if (samePainted && ctx.setEntity) {
                            ctx.setEntity('work', next);
                        } else {
                            return;
                        }
                        /* Re-check the owner. A late filing must not repaint
                         * after this generation moved on, and it must not
                         * replace Annotations with Details. */
                        if (stale()) return;
                        if (typeof prksReplaceWorkRoutePlacement === 'function') {
                            const still = ctx.getResource ? ctx.getResource('workRouteProjection') : null;
                            if (!still || still.ownerTabId !== ctx.tabId ||
                                still.ownerGeneration !== generation ||
                                still.workId !== workId ||
                                still.availability !== 'ready') return;
                        }
                        const focused = typeof prksTabContextIsFocused === 'function'
                            ? prksTabContextIsFocused(ctx) : true;
                        const panelTab = (ctx.ui && ctx.ui.rightPanelTab) || 'details';
                        if (focused && panelTab === 'details' && typeof updatePanelContent === 'function') {
                            updatePanelContent(panelTab);
                        }
                    }).catch(function () { /* bookkeeping never breaks the page */ });
                }
                /* Maps already in memory can overlay this paint. A successful
                 * queue read — including a genuinely empty one — may replace
                 * them. A failed read leaves workOpsKnown false so the
                 * last-known maps stay put. */
                if (work && workOpsKnown) prksApplyReadWorkOperations(workOps);
                const acknowledgedKind = work && typeof prksInferWorkSourceKind === 'function'
                    ? prksInferWorkSourceKind(work) : '';
                if (work && acknowledgedKind === 'video' && typeof prksRefreshPendingWorkSources === 'function') {
                    await prksRefreshPendingWorkSources();
                    if (stale()) return;
                }
                if (work && acknowledgedKind === 'video' && typeof prksEffectiveWorkSource === 'function') {
                    work = prksEffectiveWorkSource(work);
                }
                /* Metadata and role overlays are for the projection's read
                 * surface. Role, metadata, and source editors measure saves
                 * against the entity, so those overlays must not replace it. */
                let effectiveWork = work;
                if (work && typeof prksEffectiveWorkSync === 'function') {
                    effectiveWork = prksEffectiveWorkSync(work);
                }
                if (effectiveWork && typeof prksEffectiveWorkDetailRoles === 'function') {
                    effectiveWork = prksEffectiveWorkDetailRoles(effectiveWork);
                }
                if (stale()) return;
                const workAvailability = (workUnsent && work)
                    ? 'ready'
                    : (workDeleted || (!work && offlineWork.source === 'unavailable'))
                        ? 'unavailable'
                        : work
                            ? 'ready'
                            : 'not-found';
                const workLifecycle = workDeleted ? 'pending-delete' : (workUnsent ? 'unsent-create' : 'ordinary');
                const workProvenance = workUnsent
                    ? 'local-unsent'
                    : (offlineWork.source === 'cache' ? 'cache' : 'server');
                if (typeof prksProjectWorkRoute === 'function' && typeof prksPublishWorkRouteProjection === 'function') {
                    const workProjection = prksProjectWorkRoute({
                        workId: workId,
                        owner: { tabId: ctx.tabId, generation: generation },
                        availability: workAvailability,
                        lifecycle: workLifecycle,
                        provenance: workProvenance,
                        work: work,
                        effectiveWork: effectiveWork,
                        recordOpen: recordWorkOpen,
                    });
                    /* The projection copies the Work. The copy keeps the time
                     * of the read behind it, so a Tag ACK can prove the routed
                     * Work older than its edit instead of re-reading it after
                     * every link change (#1425). */
                    prksCarryWorkObservation(offlineWork.value, workProjection.work);
                    const publishedWork = prksPublishWorkRouteProjection(ctx, generation, workProjection);
                    if (!publishedWork) return;
                    if (publishedWork.work) work = publishedWork.work;
                    else work = null;
                }
                if (!work && (workDeleted || offlineWork.source === 'unavailable')) {
                    prksRenderPageState(ctx, contentDiv, generation, { kind: 'unsaved', reason: 'File not available offline' });
                    titleOpts = { notFound: true, notFoundTitle: 'File not available offline' };
                    break;
                }
                if (typeof prksMountWorkDetail === 'function') {
                    await prksMountWorkDetail(ctx, contentDiv, work, {
                        generation: generation,
                        signal: routeSignal,
                        sourcePrepared: true,
                        workId: workId,
                    });
                }
                if (stale()) return;
                /* The mount installs the Work this route already published.
                 * If the folder or playlist refresh landed during that paint,
                 * reapply the in-memory placement onto this same owner. */
                if (work && ctx.getEntity && typeof prksReplaceWorkRoutePlacement === 'function') {
                    const painted = ctx.getEntity('work');
                    if (painted && painted.id === work.id) {
                        const placed = prksPlacePendingWork(painted);
                        if (placed && placed !== painted) {
                            const replaced = prksReplaceWorkRoutePlacement(ctx, generation, placed);
                            if (replaced) {
                                work = replaced.work || placed;
                                const focused = typeof prksTabContextIsFocused === 'function'
                                    ? prksTabContextIsFocused(ctx) : true;
                                /* A refresh that lands during paint must not
                                 * replace Annotations with Details. */
                                const panelTab = (ctx.ui && ctx.ui.rightPanelTab) || 'details';
                                if (focused && panelTab === 'details' && typeof updatePanelContent === 'function') {
                                    updatePanelContent(panelTab);
                                }
                            }
                        }
                    }
                }
                if (!workUnsent) prksOfflinePrependBanner(contentDiv, offlineWork);
                titleOpts = work
                    ? { entityTitle: String(work.title || '').trim() || 'File' }
                    : { notFound: true, notFoundTitle: 'File not found' };
                break;
            }
            case 'concepts': {
                const offlineConcepts = await prksOfflineListFetch(
                    PRKS_CONCEPTS_LIST_KEY,
                    '/api/concepts',
                    routeSignal,
                    { routeDisplay: true, domain: PRKS_CONCEPTS_DOMAIN, validate: prksIsConceptIndexShape }
                );
                if (stale()) return;
                const cachedConcepts = prksResolveOfflineConceptIndex(offlineConcepts);
                const conceptOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                /* A Concept created here is real, so a vocabulary this device
                 * could not read is still a page when the queue holds one. */
                const conceptItems = await prksEffectiveConceptRows(
                    cachedConcepts || [], conceptOps);
                if (stale()) return;
                if (!cachedConcepts && !(conceptItems && conceptItems.length)) {
                    prksPresentVueRoute(ctx, contentDiv, 'concepts', {
                        availability: 'unavailable',
                        items: [],
                        generation: generation,
                    });
                    /* Retained Concepts host keeps contentDiv; clear any prior
                     * cached-provenance banner so it cannot describe the previous route. */
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { skipPageEnter: sameConceptsWorkspace };
                    break;
                }
                prksPresentVueRoute(ctx, contentDiv, 'concepts', {
                    availability: 'ready',
                    items: conceptItems,
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineConcepts);
                titleOpts = { skipPageEnter: sameConceptsWorkspace };
                break;
            }
            case 'concept-detail': {
                const conceptId = route.params.conceptId;
                /* The durable queue first: a Concept this device created and
                 * has not sent cannot exist on the server, and a real 404 is a
                 * domain answer ("no such Concept") rather than unavailability. */
                const conceptOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                const conceptDeleted = typeof prksPendingConceptDeletions === 'function' &&
                    prksPendingConceptDeletions(conceptOps).has(conceptId);
                const conceptUnsent = !conceptDeleted &&
                    typeof prksPendingConceptCreates === 'function' &&
                    prksPendingConceptCreates(conceptOps).some(op => op.entity_id === conceptId);
                const offlineConcept = conceptUnsent
                    ? { value: null, source: 'unavailable', cachedAt: null }
                    : await prksOfflineDetailFetch(
                        'concept',
                        conceptId,
                        '/api/concepts/' + encodeURIComponent(conceptId),
                        routeSignal,
                        {
                            routeDisplay: true, domain: PRKS_CONCEPTS_DOMAIN,
                            // This is a route read, not a canonical write. When
                            // confirmed offline, an eligible cached Concept
                            // can render without a known-failing network fetch.
                            // The underlying reader still fences domain/entity
                            // invalidations and reconnect races; online remains
                            // server-first and the resolver validates shape.
                            preferCacheWhenOffline: true,
                            validate: function (value) {
                                return prksIsConceptShape(value, conceptId);
                            },
                        }
                    );
                if (stale()) return;
                const resolvedConcept = prksResolveOfflineConcept(offlineConcept, conceptId);
                if (conceptDeleted) {
                    resolvedConcept.unavailable = true;
                    resolvedConcept.concept = null;
                }
                if (conceptUnsent) {
                    const pendingConcept = prksPendingCreatedConcept(conceptId, conceptOps);
                    resolvedConcept.concept = pendingConcept;
                    resolvedConcept.unavailable = !pendingConcept;
                }
                if (resolvedConcept.unavailable) {
                    prksPresentVueRoute(ctx, contentDiv, 'concept-detail', {
                        availability: 'unavailable',
                        conceptId: conceptId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Concept not available offline',
                        skipPageEnter: sameConceptsWorkspace,
                    };
                    break;
                }
                const item = resolvedConcept.concept;
                if (!item) {
                    prksPresentVueRoute(ctx, contentDiv, 'concept-detail', {
                        availability: 'not-found',
                        conceptId: conceptId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Concept not found',
                        skipPageEnter: sameConceptsWorkspace,
                    };
                } else {
                    const effective = await prksEffectiveConceptDetailView(item, conceptOps, stale);
                    if (!effective || stale()) return;
                    ctx.setEntity('concept', effective);
                    prksPresentVueRoute(ctx, contentDiv, 'concept-detail', {
                        availability: 'ready',
                        concept: effective,
                        conceptId: conceptId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, offlineConcept);
                    titleOpts = {
                        entityTitle: effective.name || 'Concept',
                        skipPageEnter: sameConceptsWorkspace,
                    };
                }
                break;
            }
            case 'positions': {
                const offlinePositions = await prksOfflineListFetch(
                    PRKS_POSITIONS_LIST_KEY,
                    '/api/positions',
                    routeSignal,
                    { routeDisplay: true, domain: PRKS_POSITIONS_DOMAIN, validate: prksIsPositionIndexShape }
                );
                if (stale()) return;
                const cachedPositions = prksResolveOfflinePositionIndex(offlinePositions);
                const positionOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                /* A Position created here is real, so a list this device could
                 * not read is still a page when the queue holds one. */
                const positionItems = await prksEffectivePositionRows(
                    cachedPositions || [], positionOps);
                if (stale()) return;
                if (!cachedPositions && !(positionItems && positionItems.length)) {
                    prksPresentVueRoute(ctx, contentDiv, 'positions', {
                        availability: 'unavailable',
                        items: [],
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { skipPageEnter: samePositionsWorkspace };
                    break;
                }
                prksPresentVueRoute(ctx, contentDiv, 'positions', {
                    availability: 'ready',
                    items: positionItems,
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlinePositions);
                titleOpts = { skipPageEnter: samePositionsWorkspace };
                break;
            }
            case 'position-detail': {
                const positionId = route.params.positionId;
                /* The durable queue first: a Position this device created and
                 * has not sent cannot exist on the server, and a real 404 is a
                 * domain answer rather than unavailability. */
                const positionOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                const positionDeleted = typeof prksPendingPositionDeletions === 'function' &&
                    prksPendingPositionDeletions(positionOps).has(positionId);
                const positionUnsent = !positionDeleted &&
                    typeof prksPendingPositionCreates === 'function' &&
                    prksPendingPositionCreates(positionOps).some(op => op.entity_id === positionId);
                const offlinePosition = positionUnsent
                    ? { value: null, source: 'unavailable', cachedAt: null }
                    : await prksOfflineDetailFetch(
                        'position',
                        positionId,
                        '/api/positions/' + encodeURIComponent(positionId),
                        routeSignal,
                        {
                            routeDisplay: true, domain: PRKS_POSITIONS_DOMAIN,
                            // Reuse an eligible, warmed Position snapshot only
                            // when PRKS has already confirmed it is offline.
                            // Online reads, cache misses, and invalidated
                            // snapshots preserve the existing read-through.
                            preferCacheWhenOffline: true,
                            validate: function (value) {
                                return prksIsPositionShape(value, positionId);
                            },
                        }
                    );
                if (stale()) return;
                const resolvedPosition = prksResolveOfflinePosition(offlinePosition, positionId);
                if (positionDeleted) {
                    resolvedPosition.unavailable = true;
                    resolvedPosition.position = null;
                }
                if (positionUnsent) {
                    const pendingPosition = prksPendingCreatedPosition(positionId, positionOps);
                    resolvedPosition.position = pendingPosition;
                    resolvedPosition.unavailable = !pendingPosition;
                }
                if (resolvedPosition.unavailable) {
                    prksPresentVueRoute(ctx, contentDiv, 'position-detail', {
                        availability: 'unavailable',
                        positionId: positionId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Position not available offline',
                        skipPageEnter: samePositionsWorkspace,
                    };
                    break;
                }
                const item = resolvedPosition.position;
                if (!item) {
                    prksPresentVueRoute(ctx, contentDiv, 'position-detail', {
                        availability: 'not-found',
                        positionId: positionId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Position not found',
                        skipPageEnter: samePositionsWorkspace,
                    };
                } else {
                    /* Argument rows and any Work-derived values are overlaid
                     * here, so Vue stays ignorant of the durable queue and the
                     * cached Position is never rewritten. */
                    await prksHydratePendingWorkMetadata();
                    if (stale()) return;
                    let item2 = typeof prksEffectivePositionDetail === 'function'
                        ? prksEffectivePositionDetail(item, positionOps) : item;
                    item2 = Object.assign({}, item2, {
                        arguments: await prksNameArgumentRows(prksEffectiveTargetingRows(
                            item2.arguments, positionOps, 'position', positionId), positionOps),
                    });
                    if (stale()) return;
                    if (typeof prksApplyPendingArgumentNames === 'function' &&
                        Array.isArray(item2.arguments)) {
                        const argumentRows = prksApplyPendingArgumentNames(item2.arguments);
                        if (argumentRows !== item2.arguments) {
                            item2 = Object.assign({}, item2, { arguments: argumentRows });
                        }
                    }
                    ctx.setEntity('position', item2);
                    prksPresentVueRoute(ctx, contentDiv, 'position-detail', {
                        availability: 'ready',
                        position: item2,
                        positionId: positionId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, offlinePosition);
                    if (offlinePosition.source === 'server') {
                        void prksPreparePositionEditBase(offlinePosition.value);
                    }
                    titleOpts = {
                        entityTitle: item2.name || 'Position',
                        skipPageEnter: samePositionsWorkspace,
                    };
                }
                break;
            }
            case 'arguments': {
                const kind = route.params.kind || '';
                const argumentOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                // Always the COMPLETE collection: one cache key holds the whole
                // list and every ?kind= route derives its subset locally, so a
                // visit to any tab warms the cache for all of them.
                const offlineArguments = await prksOfflineListFetch(
                    PRKS_ARGUMENTS_LIST_KEY,
                    '/api/arguments',
                    routeSignal,
                    { routeDisplay: true, domain: PRKS_ARGUMENTS_DOMAIN, validate: prksIsArgumentIndexShape }
                );
                if (stale()) return;
                const cachedArguments = prksResolveOfflineArgumentIndex(offlineArguments);
                const allArguments = await prksNameArgumentLinks(await prksEffectiveArgumentRows(
                    cachedArguments || [], argumentOps), argumentOps);
                if (stale()) return;
                if (!cachedArguments && !(allArguments && allArguments.length)) {
                    prksPresentVueRoute(ctx, contentDiv, 'arguments', {
                        availability: 'unavailable',
                        items: [],
                        kind: kind || 'all',
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = { skipPageEnter: sameArgumentsWorkspace };
                    break;
                }
                const argumentItems = prksFilterArgumentsByKind(allArguments, kind);
                prksPresentVueRoute(ctx, contentDiv, 'arguments', {
                    availability: 'ready',
                    items: argumentItems,
                    kind: kind || 'all',
                    generation: generation,
                });
                prksOfflinePrependBanner(contentDiv, offlineArguments);
                titleOpts = { skipPageEnter: sameArgumentsWorkspace };
                break;
            }
            case 'argument-detail': {
                const argumentId = route.params.argumentId;
                const argumentOps = await prksDurableOperationsOrNone();
                if (typeof prksSetPendingArgumentNames === 'function') {
                    prksSetPendingArgumentNames(argumentOps);
                }
                if (stale()) return;
                const argumentDeleted = typeof prksPendingArgumentDeletions === 'function' &&
                    prksPendingArgumentDeletions(argumentOps).has(argumentId);
                const argumentUnsent = !argumentDeleted &&
                    typeof prksPendingArgumentCreates === 'function' &&
                    prksPendingArgumentCreates(argumentOps).some(op => op.entity_id === argumentId);
                const offlineArgument = argumentUnsent
                    ? { value: null, source: 'unavailable', cachedAt: null }
                    : await prksOfflineDetailFetch(
                        'argument',
                        argumentId,
                        '/api/arguments/' + encodeURIComponent(argumentId),
                        routeSignal,
                        {
                            routeDisplay: true, domain: PRKS_ARGUMENTS_DOMAIN,
                            // Only a confirmed-offline, eligible cache entry
                            // skips the known-failing network read. The shared
                            // reader still fences changed/blocked Arguments,
                            // reconnect races, and cache misses; online detail
                            // and ordinary Argument index reads stay server-first.
                            preferCacheWhenOffline: true,
                            validate: function (value) {
                                return prksIsArgumentShape(value, argumentId);
                            },
                        }
                    );
                if (stale()) return;
                const resolvedArgument = prksResolveOfflineArgument(offlineArgument, argumentId);
                if (argumentDeleted) {
                    resolvedArgument.unavailable = true;
                    resolvedArgument.argument = null;
                }
                if (argumentUnsent) {
                    const pendingArgument = prksPendingCreatedArgument(argumentId, argumentOps);
                    resolvedArgument.argument = pendingArgument;
                    resolvedArgument.unavailable = !pendingArgument;
                }
                if (resolvedArgument.unavailable) {
                    prksPresentVueRoute(ctx, contentDiv, 'argument-detail', {
                        availability: 'unavailable',
                        argumentId: argumentId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Argument or Stance not available offline',
                        skipPageEnter: sameArgumentsWorkspace,
                    };
                    break;
                }
                const item = resolvedArgument.argument;
                if (!item) {
                    prksPresentVueRoute(ctx, contentDiv, 'argument-detail', {
                        availability: 'not-found',
                        argumentId: argumentId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Argument not found',
                        skipPageEnter: sameArgumentsWorkspace,
                    };
                } else {
                    // Source and mention rows both name a Work's Title.
                    await prksHydratePendingWorkMetadata();
                    if (stale()) return;
                    let effectiveArgument = typeof prksEffectiveArgumentDetail === 'function'
                        ? prksEffectiveArgumentDetail(item, argumentOps) : item;
                    effectiveArgument = Object.assign({}, effectiveArgument, {
                        targets: await prksNameArgumentRows(effectiveArgument.targets, argumentOps),
                        responses: await prksNameArgumentRows(prksEffectiveTargetingRows(
                            effectiveArgument.responses, argumentOps, 'argument', argumentId), argumentOps),
                        sources: await prksNameArgumentSources(effectiveArgument.sources, argumentOps),
                    });
                    if (stale()) return;
                    effectiveArgument = typeof prksEffectiveWorkReferences === 'function'
                        ? prksEffectiveWorkReferences('argument', effectiveArgument) : effectiveArgument;
                    /* A target row names the POSITION it points at, so a
                     * pending Position rename has to reach it too -- the same
                     * rule as a Work title on a source row. */
                    if (typeof prksApplyPendingPositionNamesToTargets === 'function' &&
                        Array.isArray(effectiveArgument.targets)) {
                        const targets = prksApplyPendingPositionNamesToTargets(
                            effectiveArgument.targets);
                        if (targets !== effectiveArgument.targets) {
                            effectiveArgument = Object.assign({}, effectiveArgument,
                                { targets: targets });
                        }
                    }
                    if (typeof prksApplyPendingArgumentNamesToTargets === 'function' &&
                        Array.isArray(effectiveArgument.targets)) {
                        const targets = prksApplyPendingArgumentNamesToTargets(
                            effectiveArgument.targets);
                        if (targets !== effectiveArgument.targets) {
                            effectiveArgument = Object.assign({}, effectiveArgument,
                                { targets: targets });
                        }
                    }
                    if (typeof prksApplyPendingArgumentNames === 'function' &&
                        Array.isArray(effectiveArgument.responses)) {
                        const responses = prksApplyPendingArgumentNames(effectiveArgument.responses);
                        if (responses !== effectiveArgument.responses) {
                            effectiveArgument = Object.assign({}, effectiveArgument,
                                { responses: responses });
                        }
                    }
                    ctx.setEntity('argument', effectiveArgument);
                    // Only an internal refresh may resume an unsaved same-record draft.
                    ctx.ui.argumentEditing = false;
                    prksPresentVueRoute(ctx, contentDiv, 'argument-detail', {
                        internalRefresh: internalRefresh,
                        availability: 'ready',
                        argument: effectiveArgument,
                        argumentId: argumentId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, offlineArgument);
                    titleOpts = {
                        entityTitle: effectiveArgument.name || 'Argument',
                        skipPageEnter: sameArgumentsWorkspace,
                    };
                }
                break;
            }
            case 'research-graph': {
                // Work nodes carry Work metadata, and Concept/Position nodes
                // carry names; the snapshot is overlaid with pending edits,
                // which needs every map read first. Vue paints the chrome.
                // The Cytoscape instance stays on this TabContext.
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                const focus = route.params.focus || '';
                prksPresentVueResearchGraph(ctx, contentDiv, {
                    generation: generation,
                    focus: focus,
                    includePeople: typeof peopleRequiredForFocus === 'function' && peopleRequiredForFocus(focus),
                    attach: {
                        focus: focus,
                        loadSnapshot: prksOfflineResearchGraphFetch,
                        onSnapshot: function (result) {
                            contentDiv.querySelectorAll('[data-prks-role="offline-provenance-banner"]').forEach(el => el.remove());
                            prksOfflinePrependBanner(contentDiv, result);
                        },
                        routeGen: generation,
                        stale: stale,
                        signal: routeSignal,
                    },
                });
                break;
            }
            case 'person': {
                const personId = route.params.personId;
                /* The durable queue first, for the same reason the Group route
                 * reads it first: a Person this device created and has not sent
                 * cannot exist on the server, and a real 404 would render "not
                 * found" for somebody the user is looking at. */
                const personOps = await prksDurableOperationsOrNone();
                if (stale()) return;
                const personDeleted = prksPendingPersonDeletions(personOps).has(personId);
                const personUnsent = !personDeleted &&
                    prksPendingPersonCreates(personOps).some(op => op.entity_id === personId);
                const offlinePerson = personUnsent
                    ? { value: null, source: 'unavailable', cachedAt: null }
                    : await prksOfflineDetailFetch(
                        'person',
                        personId,
                        '/api/persons/' + encodeURIComponent(personId),
                        routeSignal,
                        {
                            routeDisplay: true, domain: PRKS_PEOPLE_DOMAIN,
                            // A warmed Person profile can render directly from
                            // a coherent snapshot only when confirmed offline.
                            // The shared reader rejects invalidated/blocked
                            // People domains and reconnect races; online and
                            // cache-missing detail reads still use the server.
                            preferCacheWhenOffline: true,
                            validate: function (value) {
                                return prksIsPersonKeyValue(value, personId);
                            },
                        }
                    );
                if (stale()) return;
                if (prksFollowMergedPerson(ctx, personId, offlinePerson && offlinePerson.value, internalRefresh)) return;
                const resolvedPerson = prksResolveOfflinePerson(offlinePerson, personId);
                if (personDeleted) {
                    resolvedPerson.unavailable = true;
                    resolvedPerson.person = null;
                }
                if (personUnsent) {
                    const pendingPerson = prksPendingCreatedPerson(personId, personOps);
                    resolvedPerson.person = pendingPerson;
                    resolvedPerson.unavailable = !pendingPerson;
                }
                if (resolvedPerson.unavailable) {
                    ctx.setEntity('person', null);
                    if (typeof prksRetainPersonEditAcrossRefresh === 'function') {
                        prksRetainPersonEditAcrossRefresh(ctx, false, null, false);
                    } else {
                        ctx.ui.personDetailEditing = false;
                        ctx.ui.personProfileDraft = null;
                        ctx.ui.personWorksEditing = false;
                    }
                    prksPresentVueRoute(ctx, contentDiv, 'person', {
                        availability: 'unavailable',
                        person: null,
                        personId: personId,
                        generation: generation,
                    });
                    prksOfflinePrependBanner(contentDiv, null);
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Person not available offline',
                        skipPageEnter: samePeopleWorkspace,
                    };
                    break;
                }
                /* The profile the user is looking at is the acknowledged one
                 * plus their own unsynchronized edits. Applied at the ROUTE,
                 * so the detail page, its sidebar summary and the editor's
                 * draft all start from the same record. */
                const person = await prksEffectivePersonRecord(resolvedPerson.person);
                if (stale()) return;
                publishSidebar(
                    person
                        ? {
                              personDisplayName:
                                  typeof personDisplayName === 'function'
                                      ? personDisplayName(person) || 'Person'
                                      : 'Person',
                              linkedWorks:
                                  typeof prksUniquePersonWorks === 'function'
                                      ? prksUniquePersonWorks(person).length
                                      : person.works
                                        ? person.works.length
                                        : 0,
                          }
                        : { personDisplayName: 'Person not found', linkedWorks: 0 }
                );
                ctx.setEntity('person', person);
                const samePersonRefresh = !!(
                    samePeopleWorkspace &&
                    previousPersonId &&
                    String(personId) === previousPersonId
                );
                if (typeof prksRetainPersonEditAcrossRefresh === 'function') {
                    prksRetainPersonEditAcrossRefresh(
                        ctx,
                        samePersonRefresh && previousPersonEditing,
                        previousPersonDraft,
                        samePersonRefresh && previousPersonWorksEditing
                    );
                }
                // A page served from cache must not ask PRKS for portrait or
                // Work-thumbnail bytes it cannot get; render the no-media form.
                ctx.ui.personOfflineCached = offlinePerson.source === 'cache';
                await prksHydratePendingWorkMetadata();
                if (stale()) return;
                renderPersonDetails(ctx, person, contentDiv);
                prksOfflinePrependBanner(contentDiv, offlinePerson);
                if (person) {
                    const nm =
                        typeof personDisplayName === 'function'
                            ? personDisplayName(person)
                            : `${person.first_name || ''} ${person.last_name || ''}`.trim();
                    titleOpts = {
                        entityTitle: String(nm || '').trim() || 'Person',
                        skipPageEnter: samePeopleWorkspace,
                    };
                } else {
                    titleOpts = {
                        notFound: true,
                        notFoundTitle: 'Person not found',
                        skipPageEnter: samePeopleWorkspace,
                    };
                }
                break;
            }
            default: {
                ctx.setEntity('work', null);
                if (typeof prksTabContextIsFocused === 'function' ? prksTabContextIsFocused(ctx) : true) {
                    updatePanelContent('details');
                }
                prksRenderPageState(ctx, contentDiv, generation, {
                    kind: 'missing',
                    reason: prksI18n.t('routes.unknown.title'),
                    address: route.hash,
                });
                break;
            }
        }
    } catch (_e) {
        if (stale()) return;
        if (typeof prksIsAbortError === 'function' && prksIsAbortError(_e)) return;
        /* A Person editor kept for the refresh goes with the page it belonged to. */
        if (samePersonDetail && typeof prksRetainPersonEditAcrossRefresh === 'function') {
            prksRetainPersonEditAcrossRefresh(ctx, false, null, false);
        }
        prksRenderRouteError(contentDiv, ctx, route, generation, _e);
        if (typeof prksTabContextIsFocused === 'function' ? prksTabContextIsFocused(ctx) : true) updatePanelContent('details');
        if (typeof prksFinishRouteRender === 'function') {
            prksFinishRouteRender(ctx, route, generation, contentDiv, titleOpts);
        } else {
            contentDiv.removeAttribute('aria-busy');
            if (typeof prksSetFolderPendingOwnerInert === 'function') {
                prksSetFolderPendingOwnerInert(ctx, contentDiv, false);
            }
        }
        return;
    }

    if (stale()) return;

    if (typeof window.prksInitLazyWorkThumbs === 'function') {
        window.prksInitLazyWorkThumbs(contentDiv);
    }
    if (typeof window.prksBindWorkBrowseMode === 'function') {
        window.prksBindWorkBrowseMode(contentDiv);
    }

    const apiErr =
        typeof window.prksConsumeApiError === 'function'
            ? window.prksConsumeApiError(routeSignal)
            : null;
    // Preserved Folder (and any future in-place) shells keep prior DOM: drop
    // stale route warnings before optionally prepending a fresh one.
    prksClearRouteScopedApiWarningBanners(contentDiv);
    if (apiErr && contentDiv && !contentDiv.querySelector('#prks-route-retry')) {
        const bar = document.createElement('div');
        bar.className = 'api-warning-banner';
        bar.setAttribute('role', 'status');
        bar.textContent = apiErr.message || prksI18n.t('routes.unknown.partialData');
        contentDiv.prepend(bar);
    }

    const isMain =
        typeof prksIsMainTabContext === 'function' ? prksIsMainTabContext(ctx) : true;
    const isFocused =
        typeof prksTabContextIsFocused === 'function' ? prksTabContextIsFocused(ctx) : isMain;
    const onWorkDetailPage = route.name === 'work' && ctx.getEntity('work');
    if (isFocused) {
        const tab = (ctx.ui && ctx.ui.rightPanelTab) || 'details';
        if (!onWorkDetailPage) {
            updatePanelContent(tab);
        }
    }
    if (stale()) return;
    if (typeof prksFinishRouteRender === 'function') {
        prksFinishRouteRender(ctx, route, generation, contentDiv, titleOpts);
    } else {
        ctx.lastResolvedRoute = route;
        contentDiv.removeAttribute('aria-busy');
        if (typeof prksSetFolderPendingOwnerInert === 'function') {
            prksSetFolderPendingOwnerInert(ctx, contentDiv, false);
        }
        prksPlayPageEnterAnimation(contentDiv);
    }
    prksFlushFolderShelfRefresh(ctx, generation);
    prksFlushDeferredRefusalRepaints(ctx, generation);
}

window.prksRenderTabRoute = prksRenderTabRoute;
window.handleRoute = handleRoute;


/**
 * Wait (bounded) until this device's queued creations of ``ids`` retire,
 * nudging sync while any is pending. ``pendingOf(ops)`` lists the unsettled
 * creations; a refused (conflict) one will never reach the server, so it is
 * not waited for. A queue that cannot be read says nothing about them, so the
 * read is retried rather than taken as an empty queue; if it never becomes
 * readable within PRKS_UNREADABLE_QUEUE_WAIT_MS the wait gives up and lets the
 * caller go ahead (the server is the backstop).
 * Without a local store, or with one that reports storage unavailable, nothing
 * can be queued, so there is nothing to wait for.
 */
/** The queue as the quick-create wait reads it: the operations; [] when durable
 *  storage does not exist here (no IndexedDB, nobody signed in), because such a
 *  store never held a creation; or null when the read failed for any other
 *  reason (a failed or blocked open of an existing database, an aborted
 *  transaction), which says nothing either way. */
/** How long the quick-create wait reads a queue that never becomes readable. */
const PRKS_UNREADABLE_QUEUE_WAIT_MS = 2000;

async function prksDurableQueueForWait() {
    try {
        const ops = await prksSync.store.listOperations();
        return Array.isArray(ops) ? ops : null;
    } catch (e) {
        return e && e.prksLocalStoreAbsent === true ? [] : null;
    }
}

async function prksWaitForCreatesOnServer(ids, pendingOf, timeoutMs) {
    const wanted = new Set(Array.from(ids || []).filter(Boolean));
    if (!wanted.size || typeof pendingOf !== 'function') return true;
    if (typeof prksSync === 'undefined' || !prksSync || !prksSync.store ||
        typeof prksSync.store.listOperations !== 'function') return true;
    const started = Date.now();
    const deadline = started + (timeoutMs || 10000);
    const unreadableDeadline = Math.min(deadline, started + PRKS_UNREADABLE_QUEUE_WAIT_MS);
    let everRead = false;
    for (;;) {
        const ops = await prksDurableQueueForWait();
        if (ops !== null) {
            everRead = true;
            const pending = pendingOf(ops).filter(op => wanted.has(op.entity_id) && op.status !== 'conflict');
            if (!pending.length) return true;
        } else if (!everRead && Date.now() >= unreadableDeadline) {
            /* A queue that never became readable cannot be drained by sync
             * either, so waiting longer cannot help. Go ahead: the server
             * refuses a Person or Tag it does not have, and a refused create
             * saves nothing. */
            return true;
        }
        if (Date.now() >= deadline) return false;
        if (typeof prksSync !== 'undefined' && prksSync && typeof prksSync.changed === 'function') {
            prksSync.changed();
        }
        await new Promise(resolve => {
            setTimeout(resolve, 200);
        });
    }
}

/**
 * PDF creation is a plain request, so every Person it links must already be on
 * the server. A Person quick-created moment ago may still be queued locally:
 * nudge sync and wait (bounded) until those CREATE_PERSON operations retire.
 */
async function prksWaitForPeopleOnServer(personIds, timeoutMs) {
    return prksWaitForCreatesOnServer(personIds,
        typeof prksPendingPersonCreates === 'function' ? prksPendingPersonCreates : null, timeoutMs);
}

/**
 * The new Work's first Tags are attached with plain requests after it is
 * created, so a Tag quick-created a moment ago must have reached the server
 * first: its CREATE_TAG may still be queued locally.
 */
async function prksWaitForTagsOnServer(tagIds, timeoutMs) {
    return prksWaitForCreatesOnServer(tagIds,
        typeof prksPendingTagCreates === 'function' ? prksPendingTagCreates : null, timeoutMs);
}

/** The metadata editor reads a new Work from the server: its CREATE_WORK may still be queued. */
async function prksWaitForWorkOnServer(workId, timeoutMs) {
    return prksWaitForCreatesOnServer([workId],
        ops => ops.filter(op => op.operation === 'CREATE_WORK' && op.status !== 'acknowledged'), timeoutMs);
}

/** A refused (4xx) create says plainly that no Work exists, so a retry is safe. */
function prksWorkCreateFailureText(errText) {
    const text = String(errText || '').trim() || prksI18n.t('createForms.newFile.createFailed');
    return (/[.!?]$/.test(text) ? text : text + '.') + ' ' + prksI18n.t('createForms.newFile.error.nothingSaved');
}

function initForms() {
    if (typeof initPrksDocTypeMenu === 'function') {
        initPrksDocTypeMenu('work-doc-type', { selectedValue: 'article' });
    }
    if (typeof prksBindSegmentedHidden === 'function') {
        prksBindSegmentedHidden('work-status');
    }
    if (typeof prksBindAutosizeTextareas === 'function') {
        prksBindAutosizeTextareas(document);
    }
}
