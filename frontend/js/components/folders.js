function prksFolderPathLabel(folderId, byId) {
    const parts = [];
    const guard = new Set();
    let cur = byId.get(folderId);
    while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        parts.unshift(String(cur.title || 'Folder'));
        cur = cur.parent_id ? byId.get(cur.parent_id) : null;
    }
    return parts.join(' → ');
}

/** Labels rows of one catalogue; build it once per list, not once per row. */
function prksFolderRowLabeler(allList) {
    const list = Array.isArray(allList) ? allList : [];
    const byId = new Map(list.map((x) => [x.id, x]));
    return (folder) => {
        const path = prksFolderPathLabel(folder.id, byId);
        const title = String(folder && folder.title ? folder.title : 'Folder');
        return path === title ? title : `${title} (${path})`;
    };
}

function prksFolderRowLabel(folder, allList) {
    return prksFolderRowLabeler(allList)(folder);
}

/** Resolve parent paths once per catalogue, then rank before the display cap.
 * Keep the visible name separate so it never repeats at the end of the path. */
function prksFolderChoices(rows, excluded) {
    const byId = new Map(rows.map(row => [row.id, row]));
    const paths = new Map();
    const choices = [];
    for (const row of rows) {
        if (excluded.has(row.id)) continue;
        const title = row.title || prksI18n.t('folders.tree.fallbackTitle');
        const parent = row.parent_id;
        if (parent && !paths.has(parent)) paths.set(parent, prksFolderPathLabel(parent, byId));
        const path = paths.get(parent) || '';
        choices.push({ id: row.id, title, path, color: row.color, symbol: row.symbol, name: prksNameFilterKey(title), ancestor: prksNameFilterKey(path) });
    }
    return function matches(raw, limit, selected) {
        const query = prksNameFilterKey(raw);
        if (!query) {
            const current = selected && choices.find(item => item.id === selected);
            return current
                ? [current, ...choices.filter(item => item !== current).slice(0, limit - 1)]
                : choices.slice(0, limit);
        }
        const groups = [[], [], [], [], []];
        for (const item of choices) {
            if (prksKeyIs(item.name, query)) groups[prksSameSpelling(item.title, raw) ? 0 : 1].push(item);
            else if (prksKeyStarts(item.name, query)) groups[2].push(item);
            else if (prksNameMatches(item.name, query)) groups[3].push(item);
            else if (prksNameMatches(item.ancestor + ' → ' + item.name, query)) groups[4].push(item);
        }
        return groups.flat().slice(0, limit);
    };
}

function prksFolderChoiceLabel(title, path) {
    const label = document.createElement('span');
    label.className = 'folder-choice__label';
    const name = document.createElement('strong');
    name.textContent = title;
    label.appendChild(name);
    if (path) {
        const detail = document.createElement('span');
        detail.className = 'meta-row';
        detail.textContent = path;
        label.appendChild(detail);
    }
    return label;
}

function prksBindFolderDestination(input, hidden, results, choices, options) {
    const clear = input.closest?.('.folder-picker')?.querySelector('.folder-picker__clear');
    const selection = document.getElementById(input.id + '-selection');
    let blurTimer;
    function close() {
        clearTimeout(blurTimer);
        prksHideInlineComboboxResults(results);
    }
    function render() {
        clearTimeout(blurTimer);
        if (input.disabled || !input.isConnected) return;
        // The chosen destination is a draft, not a filter on the next open.
        const raw = hidden.value ? '' : input.value.trim();
        const matches = choices(raw, options.limit, hidden.value);
        results.replaceChildren();
        for (const item of matches) {
            const row = document.createElement('div');
            row.className = 'result-item folder-choice';
            row.innerHTML = item.id === hidden.value ? prksIcon('check') : prksRecordIcon(item, 'folder');
            row.appendChild(prksFolderChoiceLabel(item.title, item.path));
            row.onmousedown = event => {
                if (event.button !== 0) return;
                event.preventDefault();
                if (!input.isConnected || input.disabled) return;
                hidden.value = item.id;
                input.value = item.title;
                if (selection) selection.textContent = item.path;
                options.changed();
                close();
            };
            results.appendChild(row);
        }
        if (options.create && raw && !matches.some(item => prksSameSpelling(item.title, raw))) options.create(raw);
        if (!results.childElementCount && options.unavailable?.()) {
            close();
            return;
        }
        if (!results.childElementCount) {
            const empty = document.createElement('div');
            empty.className = 'result-item no-results';
            empty.textContent = prksI18n.t('folders.panel.noMatchingFolders');
            results.appendChild(empty);
        }
        prksRefreshIcons(results);
        prksShowInlineComboboxResults(input, results);
    }
    input.onfocus = render;
    input.onmousedown = () => {
        if (document.activeElement === input && !results.classList.contains('is-open')) render();
    };
    input.oninput = () => {
        hidden.value = '';
        if (selection) selection.textContent = '';
        options.changed();
        render();
    };
    input.onblur = () => { blurTimer = setTimeout(close, 200); };
    if (clear) {
        clear.onmousedown = event => event.preventDefault();
        clear.onclick = () => {
            if (input.disabled) return;
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        };
    }
    window.prksBindComboboxKeys?.(input, results, {
        onEscape: close,
        onOpen: render,
    });
    if (options.create) {
        input.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing) return;
            if (results.classList.contains('is-open') && results.querySelector('.result-item--create')) options.unpicked();
        });
    }
    // A catalogue that lands after the user left keeps the text for the next focus.
    if (document.activeElement === input) render();
    return render;
}

function prksCollectFolderDescendantIds(folderId, allList) {
    const out = new Set();
    const list = Array.isArray(allList) ? allList : [];
    function walk(id) {
        list
            .filter((x) => x.parent_id === id)
            .forEach((ch) => {
                // Moves that wait on this device can form a loop.
                if (out.has(ch.id)) return;
                out.add(ch.id);
                walk(ch.id);
            });
    }
    walk(folderId);
    return out;
}

/* ---------------------------------------------------------------------------
 * Offline connectivity policy for the Folder surfaces.
 *
 * Reads (hierarchy, local search, expand/collapse, navigation) stay fully
 * usable from cache; every canonical write control settles live. The Folders
 * routes bind through their own TabContext, while the Work-side Folder card
 * lives in the shared right panel and mirrors the Playlist card's subscription.
 * ------------------------------------------------------------------------ */
/* Folder create / rename / delete / filing / tags are durable. No library
 * control is frozen solely for want of a connection. The Work Folder card
 * still refuses *starting* an edit session offline (catalogue search),
 * matching the Playlist card: Clear / New stay live; Search / Set freeze. */
const PRKS_WORK_FOLDER_MUTATION_SELECTOR = [
    '#prks-work-folder-search',
    '#prks-work-folder-set-btn',
].join(', ');

function prksFolderRuntimeOnline() {
    return typeof prksOfflineRuntimeState !== 'function' || prksOfflineRuntimeState() === 'online';
}

/** Library create/delete stay live (durable). Nothing to freeze on the route. */
function prksApplyFolderOfflineState(container) {
    void container;
}

/** The Folder detail's tag editor and delete button live in the shared right
 *  panel / page body, so only settle them for the context that owns them. */
function prksBindFolderOfflineState(ctx, container) {
    if (!container) return;
    if (typeof container.__prksFolderOfflineDispose === 'function') {
        try {
            container.__prksFolderOfflineDispose();
        } catch (_e) {
            /* a stale disposer must not block the new binding */
        }
    }
    const apply = function () {
        prksApplyFolderOfflineState(container);
        const panel = document.getElementById('panel-content');
        if (panel && (typeof prksRightPanelOwnedBy !== 'function' || prksRightPanelOwnedBy(ctx, panel))) {
            prksApplyFolderOfflineState(panel);
        }
    };
    // Read current state immediately: a page rendered after the runtime already
    // left 'online' is never briefly mutable.
    apply();
    const unsubscribe =
        (typeof prksOfflineRuntimeSubscribe === 'function' &&
            prksOfflineRuntimeSubscribe(function () {
                if (container.__prksFolderOfflineDispose !== dispose) return;
                apply();
            })) ||
        function () {};
    let unregister = function () {};
    function dispose() {
        if (container.__prksFolderOfflineDispose === dispose) container.__prksFolderOfflineDispose = null;
        unregister();
        unsubscribe();
    }
    container.__prksFolderOfflineDispose = dispose;
    if (ctx && typeof ctx.registerCleanup === 'function') unregister = ctx.registerCleanup(dispose) || function () {};
}

/* Settles every mounted Work Folder card live -- same shape as the Work
 * Playlist card, because the Work right panel is not owned by a Folder route.
 * An already-open editor keeps its typed draft and selection on screen; only
 * the canonical controls freeze. Done stays usable so a user can always leave
 * an edit they can no longer save. */
function prksApplyWorkFolderOfflineState(ctx) {
    const panel = document.getElementById('panel-content');
    if (!panel) return;
    if (typeof prksRightPanelOwnedBy === 'function' && !prksRightPanelOwnedBy(ctx, panel)) return;
    const online = prksFolderRuntimeOnline();
    const editing = !!(ctx && ctx.ui && ctx.ui.workFolderEditing);
    panel.querySelectorAll(PRKS_WORK_FOLDER_MUTATION_SELECTOR).forEach(function (el) {
        // A new folder files the Work itself: Set waits for that filing.
        const unavailable = el.id === 'prks-work-folder-set-btn' &&
            (!panel.querySelector('#prks-work-folder-id')?.value || el.dataset.prksFiling === 'true');
        el.disabled = !online || unavailable;
        if (!el.disabled) el.removeAttribute('aria-disabled');
        else el.setAttribute('aria-disabled', 'true');
    });
    const editBtn = panel.querySelector('#prks-work-folder-edit-btn');
    if (editBtn) {
        // Closed card: Edit cannot start a new edit offline. Open card: the
        // same button is "Done" and must keep working. Clear / New stay live
        // — neither needs the live catalogue.
        editBtn.disabled = !online && !editing;
        if (editBtn.disabled) editBtn.setAttribute('aria-disabled', 'true');
        else editBtn.removeAttribute('aria-disabled');
    }
    ['#prks-work-folder-clear-btn', '#prks-work-folder-new-btn'].forEach(function (sel) {
        const el = panel.querySelector(sel);
        if (!el) return;
        el.disabled = false;
        el.removeAttribute('aria-disabled');
    });
    const results = panel.querySelector('#prks-work-folder-results');
    if (results) {
        results.inert = !online;
        if (!online) results.classList.add('hidden');
    }
}

if (typeof prksOfflineRuntimeSubscribe === 'function') {
    prksOfflineRuntimeSubscribe(function () {
        if (typeof prksForEachLiveTabContext !== 'function') return;
        prksForEachLiveTabContext(function (ctx) {
            prksApplyWorkFolderOfflineState(ctx);
        });
    });
}

function prksOpenFolderModalFromLibrarySearch(query, opener) {
    // CREATE_FOLDER is durable: the folder is real the moment it is written.
    // No connectivity guard — unknown-base refusals live inside createFolder.
    const pre = String(query || '').trim();
    const titleEl = document.getElementById('folder-title');
    const descEl = document.getElementById('folder-description');
    const parentInputEl = document.getElementById('folder-parent-search');
    const parentHiddenEl = document.getElementById('folder-parent-id');
    if (titleEl) titleEl.value = pre;
    if (descEl) descEl.value = '';
    if (parentInputEl) parentInputEl.value = '';
    if (parentHiddenEl) parentHiddenEl.value = '';
    if (typeof openModal === 'function') openModal('folder-modal', opener ? { returnFocus: opener } : undefined);
    if (typeof window.prksRefreshFolderModalValidation === 'function') {
        void window.prksRefreshFolderModalValidation();
    }
}

window.prksOpenFolderModalFromLibrarySearch = prksOpenFolderModalFromLibrarySearch;

function prksSwitchFolderLibraryTab(tab) {
    const st = window.__prksFolderDashboardState;
    if (!st || !st.container) return;
    const want = tab === 'recently-added' ? 'recently-added' : 'folders';
    // Vue owns tab + Recently Added rows. Prefer the awaitable bridge so
    // callers (and Playwright `page.evaluate`) settle after load+paint —
    // a bare button click returned before the first card existed.
    if (typeof st.switchTab === 'function') {
        return st.switchTab(want);
    }
    const root = st.container.querySelector('[data-prks-folder-library-view]');
    const btn =
        root &&
        root.querySelector(`.prks-folder-library__tab-btn[data-tab="${want}"]`);
    if (btn && typeof btn.click === 'function') {
        btn.click();
    }
}

function prksFolderLibraryCatalogGlanceParts(folders) {
    const list = Array.isArray(folders) ? folders : [];
    const folderCount = list.length;
    let workSum = 0;
    let workSumKnown = true;
    for (let i = 0; i < list.length; i += 1) {
        const n = Number(list[i] && list[i].work_count);
        if (!Number.isFinite(n)) {
            workSumKnown = false;
            break;
        }
        workSum += n;
    }
    return [
        prksI18n.t('folders.library.folders', { count: folderCount }),
        /* Σ folder work_count is filed membership only — not the whole library. */
        workSumKnown
            ? prksI18n.t('folders.library.filesInFolders', { count: workSum })
            : null,
    ];
}

async function prksPeekCachedBrowseList(domain) {
    /* Read-only peek: never start a network warm that would publish into an
     * independent browse domain from Home glance. Missing cache ⇒ omit. */
    if (typeof prksOfflinePeekList !== 'function') return null;
    const value = await prksOfflinePeekList(domain + ':index', domain);
    return Array.isArray(value) ? value : null;
}

/* Per-container Folder Library dashboard bridges. Dual-mounted Main/Secondary
 * surfaces must not overwrite a singleton — glance extras and tab helpers resolve
 * the owner that contains the requesting root, and unpublish restores another
 * still-mounted owner instead of clearing the last writer. */
const __prksFolderDashboardOwners = new Map();

function prksPublishFolderDashboardState(state) {
    if (!state || !state.container) {
        window.__prksFolderDashboardState = state;
        return;
    }
    __prksFolderDashboardOwners.set(state.container, state);
    window.__prksFolderDashboardState = state;
}

function prksUnpublishFolderDashboardState(container) {
    if (!container) return;
    __prksFolderDashboardOwners.delete(container);
    const st = window.__prksFolderDashboardState;
    if (!st || st.container !== container) return;
    const next = __prksFolderDashboardOwners.values().next();
    window.__prksFolderDashboardState = next.done ? undefined : next.value;
}

function prksFolderDashboardStateForRoot(root) {
    if (root) {
        for (const st of __prksFolderDashboardOwners.values()) {
            if (!st || !st.container) continue;
            if (
                st.container === root ||
                (typeof st.container.contains === 'function' && st.container.contains(root))
            ) {
                return st;
            }
        }
    }
    return window.__prksFolderDashboardState;
}

async function prksCollectFolderLibraryGlanceExtras(options) {
    const parts = [];
    const CONTINUE_CAP = 3;
    const opts = options && typeof options === 'object' ? options : {};

    /* Continue / In Progress / Recently added reuse already-warmed snapshots or
     * in-memory tab state only. Never start browse/recently-added read-through
     * fetches here — boot on #/folders must not populate works-browse:index or
     * recent:index as a side effect of the glance band. */
    let recentRows = await prksPeekCachedBrowseList('recent');
    if (Array.isArray(recentRows) && recentRows.length) {
        if (typeof prksEffectiveBrowseRows === 'function') {
            recentRows = prksEffectiveBrowseRows(recentRows, 'recent');
        }
        const slice = recentRows.slice(0, CONTINUE_CAP);
        for (let i = 0; i < slice.length; i += 1) {
            const w = slice[i];
            if (!w || !w.id) continue;
            const title = String(w.title || '').trim() || prksI18n.t('common.untitled');
            parts.push({
                text: title,
                href: '#/works/' + encodeURIComponent(String(w.id)),
            });
        }
        if (recentRows.length > CONTINUE_CAP) {
            parts.push({ text: prksI18n.t('folders.glance.moreRecent'), href: '#/recent' });
        }
    }

    let browseRows = await prksPeekCachedBrowseList('works-browse');
    if (Array.isArray(browseRows)) {
        if (typeof prksEffectiveBrowseRows === 'function') {
            browseRows = prksEffectiveBrowseRows(browseRows, 'works-browse');
        }
        const inProgressN = browseRows.filter(function (w) {
            return w && String(w.status || '') === 'In Progress';
        }).length;
        if (inProgressN > 0) {
            parts.push({
                text: prksI18n.t('folders.glance.inProgress', { count: inProgressN }),
                href: '#/progress?status=' + encodeURIComponent('In Progress'),
            });
        }
    }

    /* Prefer caller-owned rows (Vue scheduleGlance) over any singleton bridge.
     * An explicit null means "this owner has no RA rows", not "fall back". */
    const raRows = Object.prototype.hasOwnProperty.call(opts, 'recentlyAddedWorks')
        ? (Array.isArray(opts.recentlyAddedWorks) ? opts.recentlyAddedWorks : null)
        : (() => {
              const stMem = window.__prksFolderDashboardState;
              return stMem && Array.isArray(stMem.recentlyAddedWorks)
                  ? stMem.recentlyAddedWorks
                  : null;
          })();
    /* Only reuse an already-loaded Recently-added RAM copy. Do not warm
     * recently-added:index from Home glance — that domain is independent. */
    if (Array.isArray(raRows) && raRows.length) {
        parts.push(prksI18n.t('folders.glance.recentlyAdded', { count: raRows.length }));
    }

    const procCount =
        typeof prksGetProcessingAttentionCount === 'function'
            ? prksGetProcessingAttentionCount()
            : null;
    if (procCount != null && procCount > 0) {
        parts.push({
            text: prksI18n.t('folders.glance.processing', { count: procCount }),
            href: '#/processing-files',
        });
    }

    /* Sync attention: read the already-painted nav cue — do not open the durable store. */
    try {
        const cue = document.getElementById('prks-sync-queue-cue');
        if (cue && !cue.hidden && !cue.classList.contains('hidden')) {
            const label = String(cue.getAttribute('aria-label') || '').trim();
            if (label) parts.push(label.replace(/\.$/, ''));
        }
    } catch (_e) {
        /* omit */
    }

    return parts;
}

async function prksScheduleFolderLibraryGlance(root, options) {
    const host =
        root && root.querySelector
            ? root.querySelector('[data-prks-role="folder-library-glance-host"]')
            : null;
    if (!host) return;
    const token = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
    host.dataset.glanceToken = token;
    const opts = options && typeof options === 'object' ? options : {};
    const st = prksFolderDashboardStateForRoot(root);
    const folders = Array.isArray(opts.folders)
        ? opts.folders
        : ((st && st.folders) || []);
    const extrasOpts = Object.prototype.hasOwnProperty.call(opts, 'recentlyAddedWorks')
        ? { recentlyAddedWorks: opts.recentlyAddedWorks }
        : st
          ? { recentlyAddedWorks: st.recentlyAddedWorks }
          : {};
    const catalogParts = prksFolderLibraryCatalogGlanceParts(folders);
    let extras = [];
    try {
        extras = await prksCollectFolderLibraryGlanceExtras(extrasOpts);
    } catch (_e) {
        extras = [];
    }
    if (!host.isConnected || host.dataset.glanceToken !== token) return;
    const parts = catalogParts.concat(extras || []);
    if (typeof opts.onParts === 'function') opts.onParts(parts);
}

// Container width for compact Location+Nearby fallback. Kept below the common
// stacked Main content width (~700px at 1280 with the app sidebar) so normal
// desktop stays on tree|contents; true narrow tiles still fall under this.
const PRKS_FOLDER_DETAIL_NARROW_PX = 560;

function prksBindFolderDetailLayout(root, ctx) {
    if (!root) return;
    // Folder→Folder in-place updates must not stack ResizeObservers.
    if (root.dataset.prksFolderLayoutBound === '1') {
        const locked = root.getAttribute('data-prks-folder-layout-lock');
        if (locked === 'narrow' || locked === 'wide') {
            root.setAttribute('data-prks-folder-layout', locked);
            return;
        }
        const w = root.clientWidth || 0;
        const narrow = w > 0 && w < PRKS_FOLDER_DETAIL_NARROW_PX;
        root.setAttribute('data-prks-folder-layout', narrow ? 'narrow' : 'wide');
        return;
    }
    root.dataset.prksFolderLayoutBound = '1';
    const apply = function () {
        // Tests/screenshots may lock layout; otherwise width drives wide vs narrow.
        const locked = root.getAttribute('data-prks-folder-layout-lock');
        if (locked === 'narrow' || locked === 'wide') {
            root.setAttribute('data-prks-folder-layout', locked);
            return;
        }
        const w = root.clientWidth || 0;
        // Unmeasured (0) defaults to wide so first paint matches desktop IA;
        // ResizeObserver corrects once layout settles.
        const narrow = w > 0 && w < PRKS_FOLDER_DETAIL_NARROW_PX;
        root.setAttribute('data-prks-folder-layout', narrow ? 'narrow' : 'wide');
    };
    apply();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(function () {
        apply();
    });
    ro.observe(root);
    if (ctx && typeof ctx.registerCleanup === 'function') {
        ctx.registerCleanup(function () {
            try {
                ro.disconnect();
            } catch (_e) {
                /* ignore */
            }
            try {
                delete root.dataset.prksFolderLayoutBound;
            } catch (_e2) {
                /* ignore */
            }
        });
    }
}

/**
 * Claim a Folder-detail hierarchy refresh token for `mode`, or null when the
 * TabContext cannot begin (destroyed / API absent). Shared by the initial
 * claim and the selection-fallback full claim so Sonar does not flag the
 * begin+commitAllowed shape twice in prksFillFolderDetailTree.
 */
function prksBeginFolderHierarchyRefresh(ctx, mode) {
    return ctx && typeof ctx.beginFolderHierarchyRefresh === 'function'
        ? ctx.beginFolderHierarchyRefresh(mode)
        : null;
}

/**
 * True when this claim may still write the live hierarchy host.
 * Handles destroyed-ctx (null token) the same way at both gate sites.
 */
function prksFolderHierarchyClaimMayCommit(ctx, token, container, signal) {
    if (token == null && ctx && ctx.destroyed) return false;
    return (
        typeof prksFolderHierarchyTreeCommitAllowed === 'function' &&
        prksFolderHierarchyTreeCommitAllowed(ctx, token, container, signal)
    );
}

/**
 * Live Folder-detail hierarchy refill. Same-route overlap ownership uses
 * TabContext beginFolderHierarchyRefresh(mode) / prksFolderHierarchyTreeCommitAllowed
 * so an older async catalogue result cannot overwrite a newer committed tree.
 * Successful in-place selection never supersedes an in-flight full topology
 * refresh. When selection-only falls through to a full tree rebuild (missing
 * tree or destination row), it claims full ownership first so an older full
 * cannot overwrite that newer topology. Route AbortSignal still covers A→B→C.
 */

function prksReadFolderDetailTreeSnapshot(host) {
    return host && host.__prksFolderDetailTreeSnapshot ? host.__prksFolderDetailTreeSnapshot : null;
}

function prksSnapshotHasFolder(snapshot, folderId) {
    if (!snapshot || snapshot.status !== 'ready' || !Array.isArray(snapshot.rows)) return false;
    const id = String(folderId);
    return snapshot.rows.some(function (row) {
        return row && String(row.id) === id;
    });
}

/**
 * Hand a typed hierarchy snapshot to the Vue tree. The host callback renders
 * rows; this function does not write HTML.
 */
function prksPublishFolderDetailTree(host, snapshot) {
    if (!host) return;
    host.__prksFolderDetailTreeSnapshot = snapshot;
    if (typeof host.__prksApplyFolderDetailTree === 'function') {
        host.__prksApplyFolderDetailTree(snapshot);
    }
}

async function prksFillFolderDetailTree(ctx, folder, container, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const selectionOnly = !!opts.selectionOnly;
    const host = container && container.querySelector('[data-prks-folder-detail-tree-host]');
    if (!host || !folder) return;
    // Capture before await: A→B→C can abort B while load() is in flight. The
    // preserved shell stays connected for C, so an aborted B must not move
    // aria-current / is-selected after it resolves.
    const signal =
        ctx && ctx.abortController && ctx.abortController.signal
            ? ctx.abortController.signal
            : null;
    // Mode-aware ownership: full vs selection use separate counters so a
    // Folder→Folder in-place selection fill cannot invalidate a pending sync
    // full refill. Fallback rebuilds claim full below.
    const refreshToken = prksBeginFolderHierarchyRefresh(
        ctx,
        selectionOnly ? 'selection' : 'full'
    );
    // Destroyed before await: begin returned null. After await we re-check via
    // prksFolderHierarchyClaimMayCommit.
    if (refreshToken == null && ctx && ctx.destroyed) return;
    const base = window.prksFolderHierarchyBase?.();
    const load =
        typeof prksLoadFolderHierarchyCatalogue === 'function'
            ? prksLoadFolderHierarchyCatalogue
            : typeof prksFolderHierarchyNavLoadForTests === 'function'
              ? prksFolderHierarchyNavLoadForTests
              : null;
    let rows = null;
    if (load) {
        try {
            rows = await load(!!opts.force, signal);
        } catch (_e) {
            rows = null;
        }
    }
    if (!prksFolderHierarchyClaimMayCommit(ctx, refreshToken, container, signal)) {
        return;
    }
    const liveHost = container.querySelector('[data-prks-folder-detail-tree-host]');
    if (!liveHost) return;
    // Re-read the live Folder entity after the await (in-place Folder→Folder
    // can advance selection while a sync-triggered full refill was in flight).
    const liveFolder =
        ctx && typeof ctx.getEntity === 'function' ? ctx.getEntity('folder') : null;
    const commitFolder =
        liveFolder && liveFolder.id != null && liveFolder.id !== '' ? liveFolder : folder;
    if (!Array.isArray(rows)) {
        prksPublishFolderDetailTree(liveHost, {
            status: 'error',
            rows: [],
            selectedId: String(commitFolder.id || ''),
            selectionOnly: false,
        });
        return;
    }
    // The tree lists what the Library lists, and the open Folder.
    const shown = typeof prksLibraryFolders === 'function' ? prksLibraryFolders(rows, commitFolder.id) : rows;
    // Same-workspace Folder→Folder: keep the published rows; only move selection.
    // A page that is painted again drops a full refill, so rows of an older catalogue are not kept.
    const previous = prksReadFolderDetailTreeSnapshot(liveHost);
    if (selectionOnly && previous?.base === base && prksSnapshotHasFolder(previous, commitFolder.id) &&
        prksSameFolderIds(previous.rows, shown)) {
        prksPublishFolderDetailTree(liveHost, {
            status: 'ready',
            rows: previous.rows,
            selectedId: String(commitFolder.id),
            selectionOnly: true,
            base,
        });
        return;
    }
    // Selection-only fell through to a topology rebuild (tree not built yet, or
    // destination row absent). Claim full ownership before writing so an older
    // in-flight full cannot overwrite this newer tree. The successful in-place
    // select path above does not bump full and leaves pending fulls current.
    if (selectionOnly) {
        const fullClaim = prksBeginFolderHierarchyRefresh(ctx, 'full');
        if (!prksFolderHierarchyClaimMayCommit(ctx, fullClaim, container, signal)) {
            return;
        }
    }
    prksPublishFolderDetailTree(liveHost, {
        status: 'ready',
        rows: shown,
        selectedId: String(commitFolder.id),
        selectionOnly: false,
        base,
    });
    // A Retry recovers the catalogue for the compact band too, which keeps its failure until repainted.
    if (opts.force && typeof prksPaintFolderHierarchyNav === 'function') {
        prksPaintFolderHierarchyNav(container, commitFolder, rows);
    }
}

function prksSameFolderIds(a, b) {
    const ids = new Set(a.map(row => String(row && row.id)));
    return a.length === b.length && b.every(row => ids.has(String(row && row.id)));
}

/**
 * Full-refill every live Folder-detail hierarchy tree after structure sync.
 * selectionOnly is intentionally not used: CREATE/rename/reparent/DELETE can
 * change topology, not just which row is current.
 */
function prksRefreshLiveFolderDetailTrees() {
    const hosts = document.querySelectorAll('[data-prks-folder-detail-tree-host]');
    hosts.forEach(function (host) {
        if (!host || !host.isConnected) return;
        const ctx =
            typeof prksContextFromElement === 'function' ? prksContextFromElement(host) : null;
        if (!ctx || ctx.destroyed || !ctx.mounted) return;
        const folder = ctx.getEntity && ctx.getEntity('folder');
        if (!folder || folder.id == null || folder.id === '') return;
        const container = ctx.root || host.closest('.prks-tab-root');
        if (!container || !container.contains(host)) return;
        void prksFillFolderDetailTree(ctx, folder, container, { selectionOnly: false });
    });
}

/**
 * Folder detail route paint lives in frontend-app/src/features/folder-detail/.
 * Vue renders the hierarchy rows, subfolder list, and page summary. This module
 * still owns the hierarchy refresh claim, the layout observer, offline binding,
 * and the canonical new-folder / delete wrappers. prksCommitFolderDetailSurface
 * binds those and publishes a typed tree snapshot; it does not write row HTML.
 * Vue Folder-detail Work cards are PrksWorkCard.
 * Folder Library Recently Added is Vue-owned (`RecentlyAddedPane` / `PrksWorkCard`).
 */

/** Open pages and tabs take a Folder's edit, and its new name when `title` is given. A pane that edits a Folder keeps its fields. */
async function prksShowFolderEdit(folderId, title) {
    const renamed = title !== undefined;
    if (renamed) prksRetitleRecordRoute('#/folders/' + encodeURIComponent(folderId), title);
    const shown = [];
    prksForEachLiveTabContext(function (ctx) {
        const work = ctx.getEntity('work');
        if (renamed && work && work.folder_id === folderId && work.folder_title !== title) {
            const next = Object.assign({}, work, { folder_title: title });
            ctx.setEntity('work', next);
            prksRefreshOwnedWorkFolder(ctx, next);
        }
        const route = ctx.lastResolvedRoute;
        if (!ctx.mounted || !route || ctx.ui.folderEditing) return;
        if (route.name !== 'folder-detail' && route.name !== 'folders') return;
        shown.push(prksRenderTabRoute(ctx, route.canonicalHash, { leaveApproved: true, internalRefresh: true }));
    });
    // Each render ends the tree refill that the queued edit had started in its pane.
    await Promise.allSettled(shown);
    prksRefreshLiveFolderDetailTrees();
}

function prksEffectiveFolderDetailWorks(folder) {
    const held = folder && Array.isArray(folder.works) ? folder.works : [];
    // A file that waits to be deleted, or to move to another folder, is gone from this one.
    const works = held.filter(work => {
        if (window.prksIsLivePendingWorkDeletion?.(work.id)) return false;
        const [moved] = window.prksApplyPendingWorkFolders?.([{ id: work.id, folder_id: folder.id }]) || [];
        return !moved || moved.folder_id === folder.id;
    });
    /* Acknowledged summaries + pending Work-field edits. The cached Folder is
     * never mutated; the overlay is applied where the rows are rendered, and
     * the rules for it live in work-metadata-state.js so this component never
     * learns to read the durable queue. */
    return typeof prksEffectiveWorkSummaryRows === 'function'
        ? prksEffectiveWorkSummaryRows(works)
        : works;
}

function prksOpenNewFolderFromDetail(folder, opener) {
    prksOpenFolderModalFromLibrarySearch('', opener);
    const parentHidden = document.getElementById('folder-parent-id');
    const parentInput = document.getElementById('folder-parent-search');
    if (parentHidden) parentHidden.value = String((folder && folder.id) || '');
    if (parentInput) parentInput.value = String((folder && folder.title) || '');
    // The form clears its parent on open. The prefilled parent belongs to
    // this opening, before the first user edit can happen.
    if (typeof prksCaptureModalBaseline === 'function') prksCaptureModalBaseline('folder-modal');
    if (typeof window.prksRefreshFolderModalValidation === 'function') {
        void window.prksRefreshFolderModalValidation();
    }
}

function prksSyncWorkModalFolderFromDetail(folderId) {
    setTimeout(function () {
        const select = document.getElementById('work-folder-id');
        if (select) select.value = folderId;
    }, 100);
}

/**
 * Bind layout, offline state, hierarchy nav, and the live tree into a Vue-owned
 * Folder detail host. preserveFolderWorkspace keeps selection-only tree updates.
 */
function prksCommitFolderDetailSurface(ctx, folder, container, options) {
    if (!container || !folder) return;
    const opts = options && typeof options === 'object' ? options : {};
    const detailRoot =
        container.getAttribute && container.getAttribute('data-prks-role') === 'folder-detail'
            ? container
            : container.querySelector('[data-prks-role="folder-detail"]');
    if (detailRoot) prksBindFolderDetailLayout(detailRoot, ctx);
    prksBindFolderOfflineState(ctx, container);
    if (typeof prksMountFolderHierarchyNav === 'function') {
        prksMountFolderHierarchyNav(ctx, folder, container);
    }
    void prksFillFolderDetailTree(ctx, folder, container, {
        selectionOnly: !!opts.preserveFolderWorkspace,
    });
    prksSyncWorkModalFolderFromDetail(folder.id);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(container);
}

async function prksRemoveFolderTag(folderId, tagId, btn) {
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    try {
        if (typeof prksFolderTagEdit === 'function') {
            await prksFolderTagEdit(ownerCtx, tagId, false);
        } else {
            await removeTagFromFolder(folderId, tagId);
            await prksReloadEntityTagsUI('folder', folderId, ownerCtx);
        }
    } catch (e) {
        if (btn && typeof prksSetButtonBusy === 'function') prksSetButtonBusy(btn, false);
        if (typeof prksOfflineWasGuardRefusal === 'function' && prksOfflineWasGuardRefusal(e)) return;
        console.error(e);
        await prksAlertMessage(prksI18n.t('folders.tagRemoveFailed'), prksI18n.t('common.dialogTitle.error'));
    }
}

/**
 * Delete Folder is offered only without Works and subfolders, but Reminders and tag links still go with it.
 * `reminders` is every copy seen (saved, queued, typed); `savedKnown` is false unless the server and the queue were both read.
 */
function prksFolderDeleteMessage(reminders, savedKnown, tagCount) {
    const parts = [prksI18n.t('folders.delete.empty')];
    const copies = Array.from(new Set((reminders || []).map(text => String(text || '').trim()).filter(Boolean)));
    if (copies.length === 1 && savedKnown) {
        const length = Array.from(copies[0]).length;
        parts.push(prksI18n.t('folders.delete.remindersLength', { count: length }));
    } else if (copies.length) {
        parts.push(prksI18n.t('folders.delete.reminders'));
    } else {
        parts.push(prksI18n.t('folders.delete.anyReminders'));
    }
    if (tagCount > 0) parts.push(prksI18n.t('folders.delete.tags', { count: tagCount }));
    else parts.push(prksI18n.t('folders.delete.anyTags'));
    parts.push(prksI18n.t('folders.delete.final'));
    return parts.join(' ');
}

/*
 * Deleting cancels queued Reminders edits, so the saved copy goes too: every copy counts.
 * The reads are not atomic with sync, so they give counts that are present, never proof of absence.
 */
async function prksFolderDeleteContents(folderId) {
    const reminders = [];
    let savedKnown = false;
    let tagCount = null;
    let title = '';
    if (typeof prksReadFolderBody === 'function') {
        const body = await prksReadFolderBody(folderId);
        const folder = body && body.value;
        if (folder) {
            const fromServer = body.source === 'server';
            savedKnown = fromServer;
            title = folder.title == null ? '' : String(folder.title);
            reminders.push(folder.private_notes == null ? '' : String(folder.private_notes));
            tagCount = fromServer && Array.isArray(folder.tags) ? folder.tags.length : null;
        }
    }
    if (typeof prksRefreshPendingFolderNotes === 'function' && typeof prksPendingFolderNoteText === 'function') {
        await prksRefreshPendingFolderNotes();
        reminders.push(prksPendingFolderNoteText(folderId, ''));
        if (typeof prksPendingFolderNotesRead === 'function' && !prksPendingFolderNotesRead()) savedKnown = false;
    }
    /* An unsettled tag change, or a queue that cannot be read, makes the saved tag list no count. */
    const tagsSettled = typeof prksFolderTagsSettled === 'function' && (await prksFolderTagsSettled(folderId));
    if (!tagsSettled) tagCount = null;
    /* Text typed inside the save debounce is in a field, not yet in the queue. */
    const fields = document.querySelectorAll('[id="prks-private-notes-folder-' + String(folderId).replace(/["\\]/g, '\\$&') + '"]');
    for (const field of Array.from(fields || [])) {
        if (field && typeof field.value === 'string') reminders.push(field.value);
    }
    return { reminders, savedKnown, tagCount, title };
}

/* A second click while the confirm is being prepared would replace the first confirm. */
const prksFolderDeletesAsking = new Set();

function prksFocusedTabForConfirm() {
    return typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
}

/* Opening a confirm replaces any open confirm or prompt and discards its text. */
function prksModalSessionOpen() {
    const host = window.prksModalHost;
    if (!host) return false;
    return (
        (typeof host.isConfirmOpen === 'function' && host.isConfirmOpen()) ||
        (typeof host.isUnsavedConfirmOpen === 'function' && host.isUnsavedConfirmOpen())
    );
}

/* Resolves the folder's title when the user confirms, and null otherwise. */
async function prksAskToDeleteFolder(f_id, still) {
    const key = String(f_id);
    if (prksFolderDeletesAsking.has(key)) return null;
    prksFolderDeletesAsking.add(key);
    try {
        const owner = prksFocusedTabForConfirm();
        const contents = await prksFolderDeleteContents(f_id);
        if (typeof still === 'function' && !still()) return null;
        /* The read can outlast the click: a confirm must not appear over work the user has moved on to. */
        if (prksFocusedTabForConfirm() !== owner || prksModalSessionOpen()) return null;
        const confirmed = await prksConfirmDestructive({
            title: prksI18n.t('folders.delete.title'),
            message: prksFolderDeleteMessage(contents.reminders, contents.savedKnown, contents.tagCount),
            confirmLabel: prksI18n.t('folders.delete.confirm'),
        });
        return confirmed ? contents.title : null;
    } finally {
        prksFolderDeletesAsking.delete(key);
    }
}

async function deleteFolder(f_id, still) {
    const title = await prksAskToDeleteFolder(f_id, still);
    if (title === null) return;
    if (typeof still === 'function' && !still()) return;
    try {
        await deleteFolderCanonical(f_id, title);
        if (typeof still === 'function' && !still()) return;
        if (typeof prksNavigate === 'function') prksNavigate('#/folders');
    } catch (e) {
        if (prksOfflineWasGuardRefusal(e)) return;
        await prksAlertMessage(
            prksI18n.t('folders.delete.failed', { reason: (e && e.message) || prksI18n.t('folders.delete.unknownError') }),
            prksI18n.t('common.dialogTitle.error'));
    }
}

function prksWorkFolderEsc(s) {
    if (s == null || s === '') return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Names a Work's folder by its full path, so folders with one title stay apart. */
function prksShowWorkFolderPath(el, work, rows) {
    if (!el || !work || !work.folder_id || !Array.isArray(rows)) return;
    const path = prksFolderPathLabel(work.folder_id, new Map(rows.map((folder) => [folder.id, folder])));
    if (path) el.textContent = path;
}

function renderFolderAttachControlsHtml(work, ownerCtx) {
    const wid = work && work.id ? String(work.id) : '';
    if (!wid) return '';
    const current = work && work.folder_id ? String(work.folder_id) : '';
    const currentTitle = work && work.folder_title ? String(work.folder_title) : '';
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const editing = !!(ctx && ctx.ui && ctx.ui.workFolderEditing);
    const currentSummary = current
        ? `<span class="meta-row">${prksWorkFolderEsc(prksI18n.t('folders.attach.folderLabel'))}</span> <a id="prks-work-folder-current" href="#/folders/${encodeURIComponent(
              current
          )}" class="route-sidebar__link">${prksWorkFolderEsc(currentTitle || current)}</a>`
        : '<span class="meta-row">' + prksWorkFolderEsc(prksI18n.t('folders.attach.none')) + '</span>';
    const currentLineExpanded = current
        ? prksTHtml('folders.attach.nowIn', {
              link: `<a id="prks-work-folder-path" href="#/folders/${encodeURIComponent(current)}" class="route-sidebar__link">${prksWorkFolderEsc(
                  currentTitle || current
              )}</a>`,
          })
        : prksWorkFolderEsc(prksI18n.t('folders.attach.searchHint'));

    if (!editing) {
        return `
        <div class="doc-meta-card prks-work-folder-card prks-work-folder-card--compact">
            <div class="card-heading-row">
                <span class="prks-work-folder-summary" data-prks-role="work-folder-read">
                    ${currentSummary}
                </span>
                <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" id="prks-work-folder-edit-btn" aria-expanded="false">${prksWorkFolderEsc(prksI18n.t('common.action.edit'))}</button>
            </div>
        </div>
    `;
    }

    return `
        <div class="doc-meta-card prks-work-folder-card">
            <div class="card-heading-row">
                <h3>${prksWorkFolderEsc(prksI18n.t('folders.nav.untitled'))}</h3>
                <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" id="prks-work-folder-edit-btn" aria-expanded="true">${prksWorkFolderEsc(prksI18n.t('common.action.done'))}</button>
            </div>
            <p class="meta-row meta-row--spaced">${currentLineExpanded}</p>
            <div class="tag-add-shell combobox-container folder-picker">
                <div class="tag-add-shell__field">
                    ${typeof prksTagSearchIconHtml === 'function' ? prksTagSearchIconHtml() : ''}
                    <input type="text" id="prks-work-folder-search" class="tag-add-shell__input" placeholder="${prksWorkFolderEsc(prksI18n.t('folders.attach.searchPlaceholder'))}" maxlength="300" autocomplete="off" aria-label="${prksWorkFolderEsc(prksI18n.t('folders.attach.search'))}">
                    <button type="button" class="tag-add-shell__clear folder-picker__clear" aria-label="${prksWorkFolderEsc(prksI18n.t('common.clearSearch'))}">&times;</button>
                    <input type="hidden" id="prks-work-folder-id" value="">
                </div>
                <div id="prks-work-folder-results" class="combobox-results combobox-results--tag-panel hidden"></div>
            </div>
            <div id="prks-work-folder-search-selection" class="meta-row folder-picker__selection"></div>
            <div class="prks-work-folder-controls">
                <button type="button" class="prks-btn prks-btn--primary" id="prks-work-folder-set-btn" disabled>${prksWorkFolderEsc(prksI18n.t('folders.attach.set'))}</button>
                <button type="button" class="prks-btn prks-btn--secondary" id="prks-work-folder-clear-btn">${prksWorkFolderEsc(prksI18n.t('folders.attach.clear'))}</button>
                <button type="button" class="prks-btn prks-btn--secondary" id="prks-work-folder-new-btn">${prksWorkFolderEsc(prksI18n.t('folders.attach.new'))}</button>
            </div>
            <p id="prks-work-folder-status" class="meta-row meta-row--spaced" aria-live="polite"></p>
        </div>
    `;
}

/** Repaints the folder of the Work panel after its held Work changed. An open
 *  folder editor keeps its draft. */
function prksRefreshOwnedWorkFolder(ctx, work) {
    if (ctx && work) window.prksRefreshWorkHeader?.(ctx, work);
    const panel = document.getElementById('panel-content');
    if (!panel || !work || typeof prksRightPanelOwnedBy !== 'function' || !prksRightPanelOwnedBy(ctx, panel)) return;
    if (!(ctx && ctx.ui && ctx.ui.workFolderEditing)) {
        const card = panel.querySelector('.prks-work-folder-card');
        if (card) {
            const focused = card.contains(document.activeElement) ? document.activeElement.id : '';
            card.outerHTML = renderFolderAttachControlsHtml(work, ctx);
            void mountFolderAttachControlsForWork(work, ctx);
            if (focused) document.getElementById(focused)?.focus();
        }
    }
    if (typeof prksPublishWorkPanelRead === 'function' && typeof prksWorkDetailsMode === 'function' &&
        prksWorkDetailsMode(ctx, work) === 'view') {
        prksPublishWorkPanelRead(ctx, work);
    }
}

// The panel holds one Work folder editor; replacing the panel releases its sync subscription.
let prksWorkFolderEditorRelease = null;
function prksReleaseWorkFolderEditor() {
    if (prksWorkFolderEditorRelease) prksWorkFolderEditorRelease();
}

async function mountFolderAttachControlsForWork(work, ownerCtx) {
    const wid = work && work.id ? String(work.id) : '';
    if (!wid) return;
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const generation = ctx && ctx.generation;
    function folderStill() {
        if (!ctx || ctx.destroyed) return false;
        if (typeof prksTabContextOwnsEntityRoute === 'function' &&
            !prksTabContextOwnsEntityRoute(ctx, generation, 'work', wid, 'work')) return false;
        const panel = document.getElementById('panel-content');
        if (panel && panel.dataset.prksOwnerTabId && panel.dataset.prksOwnerTabId !== String(ctx.tabId)) return false;
        return true;
    }
    const editBtn = document.getElementById('prks-work-folder-edit-btn');
    const status = document.getElementById('prks-work-folder-status');
    if (editBtn && editBtn.dataset.bound !== '1') {
        editBtn.dataset.bound = '1';
        editBtn.onclick = () => {
            if (ctx && ctx.ui) ctx.ui.workFolderEditing = !ctx.ui.workFolderEditing;
            const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
            if (focused && ctx && focused.tabId === ctx.tabId && typeof updatePanelContent === 'function') {
                updatePanelContent('details');
                const next = document.getElementById('prks-work-folder-search') || document.getElementById('prks-work-folder-edit-btn');
                if (next) next.focus();
            }
        };
    }

    const editing = !!(ctx && ctx.ui && ctx.ui.workFolderEditing);
    // Settle the closed card too: Edit must already be inert when a cached Work
    // page mounts offline, not only after the next connectivity event.
    prksApplyWorkFolderOfflineState(ctx);
    // Offline, the card keeps the folder title and an open editor keeps its
    // draft: neither goes to the network for the folder catalog.
    if (!prksFolderRuntimeOnline()) return;
    if (!editing) {
        const summary = document.getElementById('prks-work-folder-current');
        if (summary) {
            const rows = await fetchFolders();
            if (folderStill()) prksShowWorkFolderPath(summary, work, rows);
        }
        return;
    }

    const input = document.getElementById('prks-work-folder-search');
    const hidden = document.getElementById('prks-work-folder-id');
    const results = document.getElementById('prks-work-folder-results');
    const setBtn = document.getElementById('prks-work-folder-set-btn');
    const clearBtn = document.getElementById('prks-work-folder-clear-btn');
    const newBtn = document.getElementById('prks-work-folder-new-btn');
    if (!input || !hidden || !results || !setBtn || !clearBtn || !newBtn) return;

    // A create that outlives this editor leaves its Folder unfiled: a reopened editor holds its own draft.
    const editorStill = () => folderStill() && document.getElementById('prks-work-folder-search') === input;
    // Wired before the catalog read: Clear and New need no catalog, and a click
    // that lands while it loads must still work.
    clearBtn.onclick = async () => {
        try {
            if (!editorStill() || typeof patchWorkFolder !== 'function') return;
            const coherenceToken = await patchWorkFolder(wid, null, editorStill);
            if (!editorStill()) return;
            input.value = '';
            hidden.value = '';
            if (status) status.textContent = prksI18n.t('folders.attach.removed');
            if (typeof fetchWorkDetails === 'function') {
                const _rw = await fetchWorkDetails(wid, { coherenceToken });
                if (!editorStill()) return;
                if (typeof prksApplyOwnedWorkEntity === 'function' && prksApplyOwnedWorkEntity(ctx, wid, _rw)) {
                    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
                    if (focused && ctx && focused.tabId === ctx.tabId && typeof updatePanelContent === 'function') {
                        updatePanelContent('details');
                        document.getElementById('prks-work-folder-clear-btn')?.focus();
                    }
                }
            }
        } catch (e) {
            if (status) status.textContent = String((e && e.message) || prksI18n.t('folders.attach.clearFailed'));
        }
    };

    newBtn.onclick = () => {
        window.__prksPendingWorkFolderAttach = {
            workId: wid,
            tabId: ctx && ctx.tabId != null ? String(ctx.tabId) : '',
            generation: generation,
        };
        const titleEl = document.getElementById('folder-title');
        const descEl = document.getElementById('folder-description');
        const parentInputEl = document.getElementById('folder-parent-search');
        const parentHiddenEl = document.getElementById('folder-parent-id');
        const pre = String(input.value || '').trim();
        if (titleEl) titleEl.value = pre;
        if (descEl) descEl.value = '';
        if (parentInputEl) parentInputEl.value = '';
        if (parentHiddenEl) parentHiddenEl.value = '';
        if (typeof openModal === 'function') openModal('folder-modal');
        if (typeof window.prksRefreshFolderModalValidation === 'function') {
            void window.prksRefreshFolderModalValidation();
        }
    };

    const currentPath = document.getElementById('prks-work-folder-path');
    let folderRows = [];
    // Inline creation needs a confirmed miss: an unavailable catalogue may still hold the typed name.
    let catalogued = false;
    // A failed read keeps the rows already shown.
    async function readCatalogue() {
        let rows;
        try {
            rows = await fetchFolders({ requireAvailable: true });
        } catch {
            rows = null;
        }
        if (!Array.isArray(rows)) return false;
        folderRows = rows;
        catalogued = true;
        return true;
    }
    await readCatalogue();
    if (typeof prksApplyOwnedWorkEntity === 'function' && !prksApplyOwnedWorkEntity(ctx, wid)) return;
    if (folderStill()) prksShowWorkFolderPath(currentPath, work, folderRows);
    // The catalog read can straddle a disconnect; settle again on the result.
    prksApplyWorkFolderOfflineState(ctx);

    if (document.getElementById('prks-work-folder-search') !== input || !folderStill()) return;

    async function assignToNewFolderAndRefresh(newFolderId, message) {
        if (!editorStill() || typeof patchWorkFolder !== 'function') return;
        const coherenceToken = await patchWorkFolder(wid, newFolderId, editorStill);
        if (!editorStill()) return;
        folderRows = await fetchFolders();
        if (!Array.isArray(folderRows)) folderRows = [];
        if (status) status.textContent = message || prksI18n.t('folders.attach.setDone');
        if (typeof fetchWorkDetails === 'function') {
            const _fw = await fetchWorkDetails(wid, { coherenceToken });
            // A reopened editor holds a newer Work than this read.
            if (!editorStill()) return;
            if (typeof prksApplyOwnedWorkEntity === 'function' && prksApplyOwnedWorkEntity(ctx, wid, _fw)) {
                if (ctx && ctx.ui) ctx.ui.workFolderEditing = false;
                const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
                if (focused && ctx && focused.tabId === ctx.tabId && typeof updatePanelContent === 'function') {
                    updatePanelContent('details');
                }
            }
        }
    }

    // Folders this editor created. Sync may still refuse one after it became a choice.
    const created = new Set();
    function createOperation(ops, folderId) {
        return (ops || []).find(row => row && row.operation === 'CREATE_FOLDER' && row.entity_id === folderId) || null;
    }
    function createRefused(op) {
        return !!op && (op.status === 'conflict' || op.status === 'discarded' ||
            (op.status === 'acknowledged' && !!op.server_result));
    }
    /* The durable refusal decides alone. A fresh catalogue without the Folder also
     * confirms one; rows is null when no fresh catalogue could be read. */
    async function refusedCreate(folderId) {
        const op = createOperation(await prksDurableOperationsOrNone(), folderId);
        let rows = null;
        try {
            const fresh = await fetchFolders({ requireAvailable: true });
            if (Array.isArray(fresh)) rows = fresh;
        } catch { /* the durable state below still decides */ }
        const absent = !!rows && !rows.some(row => row && row.id === folderId);
        if (!createRefused(op) && !absent) return null;
        const why = op && typeof prksRefusedChange === 'function' ? prksRefusedChange(op).why : '';
        return {
            rows: rows && rows.filter(row => row && row.id !== folderId),
            text: [prksI18n.t('folders.attach.createFailed'), why].filter(Boolean).join(' '),
        };
    }

    let creating = false;
    let choices = prksFolderChoices(folderRows, new Set());
    const loadFailed = prksI18n.t('folders.detail.loadFailed');
    // Only the refused choice leaves; without fresh choices the editor offers to read them again.
    function dropRefusedCreate(folderId, refusal) {
        created.delete(folderId);
        folderRows = refusal.rows || folderRows.filter(row => row && row.id !== folderId);
        // Kept rows predate the refusal, so they cannot show that a typed title is free.
        catalogued = !!refusal.rows;
        choices = prksFolderChoices(folderRows, new Set());
        if (hidden.value === folderId) {
            hidden.value = '';
            prksApplyWorkFolderOfflineState(ctx);
        }
        if (results.classList.contains('is-open')) render();
        if (status) status.textContent = refusal.text;
        if (!refusal.rows) offerRetry(refusal.text);
    }
    // Sync events are frequent: only a durable refusal costs a catalogue read.
    async function recheckRefusedCreates() {
        const ops = await prksDurableOperationsOrNone();
        if (!editorStill() || ![...created].some(id => createRefused(createOperation(ops, id)))) return;
        await recheckCreated();
    }
    async function recheckCreated() {
        for (const folderId of [...created]) {
            const refusal = await refusedCreate(folderId);
            if (!editorStill()) return;
            if (refusal && created.has(folderId)) dropRefusedCreate(folderId, refusal);
        }
    }
    const render = prksBindFolderDestination(input, hidden, results, (...args) => choices(...args), {
        limit: 40,
        // Without a catalogue an empty list is no miss: the load error stays instead of "No matching folders".
        unavailable: () => !catalogued,
        changed() {
            prksApplyWorkFolderOfflineState(ctx);
            if (status) status.textContent = catalogued ? '' : loadFailed;
        },
        // A typing mistake must not make a folder and move the file: Enter needs the marked row.
        unpicked() {
            if (status) status.textContent = prksI18n.t('folders.attach.noMatchHint');
        },
        create(rawQ) {
            if (!catalogued) return;
            const row = document.createElement('div');
            row.className = 'result-item folder-choice result-item--create';
            row.innerHTML = prksIcon('plus');
            row.appendChild(prksFolderChoiceLabel(prksI18n.t('folders.attach.createNamed', { name: rawQ })));
            row.onmousedown = async event => {
                if (event.button !== 0) return;
                event.preventDefault();
                if (creating || !folderStill() || !input.isConnected || input.disabled) return;
                creating = true;
                setBtn.dataset.prksFiling = 'true';
                prksApplyWorkFolderOfflineState(ctx);
                prksHideInlineComboboxResults(results);
                try {
                    const newId = await createFolder(rawQ, '');
                    created.add(newId);
                    // The folder exists now: a failed filing retries against it with Set folder.
                    folderRows = [...folderRows, { id: newId, title: rawQ, parent_id: null }];
                    choices = prksFolderChoices(folderRows, new Set());
                    // A list reopened during the save still offers to create rawQ.
                    if (input.value.trim() === rawQ && !hidden.value) {
                        hidden.value = newId;
                        prksApplyWorkFolderOfflineState(ctx);
                        prksHideInlineComboboxResults(results);
                    } else if (results.classList.contains('is-open')) {
                        render();
                    }
                    try {
                        await assignToNewFolderAndRefresh(newId, prksI18n.t('folders.attach.createdAndSet'));
                    } catch {
                        const refusal = await refusedCreate(newId);
                        if (!editorStill()) return;
                        if (!refusal) {
                            if (status) status.textContent = prksI18n.t('folders.attach.createdNotSet');
                            return;
                        }
                        if (created.has(newId)) dropRefusedCreate(newId, refusal);
                    }
                } catch (e) {
                    if (status) status.textContent = String((e && e.message) || prksI18n.t('folders.attach.createFailed'));
                } finally {
                    creating = false;
                    delete setBtn.dataset.prksFiling;
                    prksApplyWorkFolderOfflineState(ctx);
                }
            };
            results.appendChild(row);
        },
    });
    let retryAction = null;
    // A failed read keeps `kept`, the status it was offered beside.
    function offerRetry(kept) {
        if (!status || retryAction) return;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'prks-btn prks-btn--secondary prks-btn--sm';
        retry.textContent = prksI18n.t('common.action.retry');
        retry.onclick = async () => {
            // A disabled button drops focus to the page, so the search keeps a keyboard user's place.
            if (document.activeElement === retry) input.focus();
            retry.disabled = true;
            status.textContent = prksI18n.t('folders.detail.loading');
            const read = await readCatalogue();
            if (!editorStill()) return;
            if (!read) {
                retry.disabled = false;
                status.textContent = kept;
                return;
            }
            retry.remove();
            retryAction = null;
            status.textContent = kept === loadFailed ? '' : kept;
            choices = prksFolderChoices(folderRows, new Set());
            prksShowWorkFolderPath(currentPath, work, folderRows);
            if (document.activeElement === input) render();
            void recheckCreated();
        };
        status.after(retry);
        retryAction = retry;
    }
    if (!catalogued && status) {
        status.textContent = loadFailed;
        offerRetry(loadFailed);
    }
    // A create that sync refuses later leaves the choices once the queue settles.
    if (typeof prksSync !== 'undefined' && prksSync && typeof prksSync.subscribe === 'function') {
        prksReleaseWorkFolderEditor();
        const stop = prksSync.subscribe(() => {
            if (!editorStill()) {
                release();
                return;
            }
            if (created.size) void recheckRefusedCreates();
        });
        let unregister = () => {};
        function release() {
            if (prksWorkFolderEditorRelease === release) prksWorkFolderEditorRelease = null;
            unregister();
            stop();
        }
        prksWorkFolderEditorRelease = release;
        if (ctx && typeof ctx.registerCleanup === 'function') unregister = ctx.registerCleanup(release) || (() => {});
    }

    setBtn.onclick = async () => {
        const pid = String(hidden.value || '').trim();
        // A new folder files the Work itself; a Set meanwhile would file it twice.
        if (!pid || creating || !editorStill()) return;
        if (created.has(pid)) {
            // Sync may have refused this Folder since it became the choice.
            const refusal = await refusedCreate(pid);
            if (!editorStill() || hidden.value !== pid) return;
            if (refusal) {
                dropRefusedCreate(pid, refusal);
                return;
            }
        }
        try {
            if (typeof patchWorkFolder !== 'function') return;
            if (!editorStill()) return;
            const coherenceToken = await patchWorkFolder(wid, pid, editorStill, (folderRows.find(row => row.id === pid) || {}).title);
            if (!editorStill()) return;
            if (status) status.textContent = prksI18n.t('folders.attach.updated');
            if (typeof fetchWorkDetails === 'function') {
                const _uw = await fetchWorkDetails(wid, { coherenceToken });
                if (!editorStill()) return;
                if (typeof prksApplyOwnedWorkEntity === 'function' && prksApplyOwnedWorkEntity(ctx, wid, _uw)) {
                    if (ctx && ctx.ui) ctx.ui.workFolderEditing = false;
                    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
                    if (focused && ctx && focused.tabId === ctx.tabId && typeof updatePanelContent === 'function') {
                        updatePanelContent('details');
                        document.getElementById('prks-work-folder-edit-btn')?.focus();
                    }
                }
            }
        } catch (e) {
            if (status) status.textContent = String((e && e.message) || prksI18n.t('folders.attach.setFailed'));
        }
    };
}

window.renderFolderAttachControlsHtml = renderFolderAttachControlsHtml;
window.mountFolderAttachControlsForWork = mountFolderAttachControlsForWork;
window.prksReleaseWorkFolderEditor = prksReleaseWorkFolderEditor;
window.prksRefreshOwnedWorkFolder = prksRefreshOwnedWorkFolder;
window.prksFolderRowLabel = prksFolderRowLabel;
window.prksFolderRowLabeler = prksFolderRowLabeler;
window.prksCollectFolderDescendantIds = prksCollectFolderDescendantIds;
window.prksRefreshLiveFolderDetailTrees = prksRefreshLiveFolderDetailTrees;
window.prksFillFolderDetailTree = prksFillFolderDetailTree;
window.prksFolderLibraryCatalogGlanceParts = prksFolderLibraryCatalogGlanceParts;
window.prksScheduleFolderLibraryGlance = prksScheduleFolderLibraryGlance;
window.prksPublishFolderDashboardState = prksPublishFolderDashboardState;
window.prksUnpublishFolderDashboardState = prksUnpublishFolderDashboardState;
window.prksFolderDashboardStateForRoot = prksFolderDashboardStateForRoot;
window.prksBindFolderOfflineState = prksBindFolderOfflineState;
window.prksEffectiveFolderDetailWorks = prksEffectiveFolderDetailWorks;
window.prksOpenNewFolderFromDetail = prksOpenNewFolderFromDetail;
window.prksCommitFolderDetailSurface = prksCommitFolderDetailSurface;
window.prksShowFolderEdit = prksShowFolderEdit;
window.prksDeleteFolderFromDetail = deleteFolder;
window.prksFolderDeleteMessage = prksFolderDeleteMessage;
window.prksBindFolderDetailLayout = prksBindFolderDetailLayout;
