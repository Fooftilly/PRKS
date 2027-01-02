function prksPlEsc(s) {
    if (s == null || s === '') return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * The Playlist catalogue a user should see: what this device holds, with every
 * unsynchronized intent applied. A playlist created here is real, so it is in
 * the list before any server has heard of it.
 */
async function fetchPlaylists(options) {
    const signal = options && options.signal;
    let rows = [];
    try {
        const cached = await prksOfflineReadList(
            PRKS_PLAYLISTS_LIST_KEY, '/api/playlists', { signal: signal });
        rows = cached && Array.isArray(cached.value) ? cached.value : [];
    } catch (e) {
        if (typeof prksIsAbortError === 'function' && prksIsAbortError(e)) return [];
        rows = [];
    }
    if (typeof prksEffectivePlaylistRows !== 'function') return rows;
    try {
        return await prksEffectivePlaylistRows(rows) || [];
    } catch (_e) {
        return rows;
    }
}

/**
 * One Playlist, with its pending fields, contents and order applied.
 *
 * Every surface that re-reads a playlist after a change comes through here, so
 * a change made with no server is visible for the same reason an acknowledged
 * one is -- the durable queue, not a lucky refetch.
 */
async function fetchPlaylistDetails(id, options) {
    const signal = options && options.signal;
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    if (typeof prksPendingPlaylistDeletions === 'function' &&
        prksPendingPlaylistDeletions(ops).has(id)) return null;
    const unsent = typeof prksPendingPlaylistCreates === 'function' &&
        prksPendingPlaylistCreates(ops).some(op => op.entity_id === id);
    let value = null;
    if (unsent) {
        /* Nothing the server holds can be in a playlist it has never heard of,
         * so the fetch is skipped entirely rather than answered with a 404. */
        value = typeof prksPendingCreatedPlaylist === 'function'
            ? prksPendingCreatedPlaylist(id, ops) : null;
    } else {
        try {
            const cached = await prksOfflineReadEntity('playlist', id,
                '/api/playlists/' + encodeURIComponent(id),
                { signal: signal, validate: v => prksIsPlaylistShape(v, id), requestPolicy: options && options.requestPolicy });
            value = cached && cached.value;
            if (!value && cached && cached.source === 'server' && options && options.outcome) options.outcome.gone = true;
        } catch (e) {
            if (typeof prksIsAbortError === 'function' && prksIsAbortError(e)) return null;
            value = null;
        }
    }
    if (!value) return null;
    if (typeof prksEffectivePlaylistDetail !== 'function') return value;
    /* The browse catalogue is read only when a membership is pending: it is the
     * one place a row for a video added here can come from. */
    let works = [];
    if (typeof prksPendingWorkPlaylists === 'function' &&
        prksPendingWorkPlaylists(ops).size &&
        typeof prksOfflineReadList === 'function') {
        try {
            const browse = await prksOfflineReadList(
                PRKS_WORKS_BROWSE_LIST_KEY, '/api/works', { signal: signal });
            works = browse && Array.isArray(browse.value) ? browse.value : [];
        } catch (_e) { works = []; }
    }
    return prksEffectivePlaylistDetail(value, ops, works);
}

/* --- Offline policy for Playlist routes -----------------------------------
 * Playlists are local-first: creating one, editing its fields, adding and
 * removing videos, reordering it and deleting it are all semantic operations
 * with revisions and defined conflicts, so nothing here is disabled for want
 * of a connection.
 *
 * Two surfaces still read the server rather than the durable queue, and those
 * stay online-only, because neither can be answered from anything this device
 * holds:
 *   - the "Add video" search reads the whole Works catalogue;
 *   - the Work card's playlist picker reads the Playlist catalogue.
 * Both only DISABLE a search; the decisions they lead to are durable.
 *
 * Navigation is deliberately untouched -- a Playlist item is an ordinary
 * `#/works/:id` link and "All playlists" an ordinary route, so each destination
 * decides for itself whether it has cached data. `original_url` is an external
 * link: PRKS being unreachable says nothing about the rest of the internet. */
const PRKS_PLAYLIST_MUTATION_SELECTOR = [
    '#prks-playlist-add-search',
    '#prks-playlist-add-clear',
    '#prks-playlist-add-results button',
].join(', ');

/* The Work detail page's own Playlist card lives on a *Work* route, so it
 * needs its own owned policy rather than riding on the Playlist routes'
 * binding.
 *
 * What is disabled is the SEARCH over the Playlist catalogue and the Set button
 * that can only act on what that search picked. Clear names no playlist at all,
 * and New... mints one here and attaches this video to it -- both are ordinary
 * durable decisions, so both stay live. Edit is disabled offline only while NOT
 * already editing: an editor open when the connection drops keeps its draft and
 * its Done button. */
const PRKS_WORK_PLAYLIST_MUTATION_SELECTOR = [
    '#prks-work-playlist-search',
    '#prks-work-playlist-set-btn',
].join(', ');

function prksPlaylistRuntimeOnline() {
    return typeof prksOfflineRuntimeState !== 'function' || prksOfflineRuntimeState() === 'online';
}

function prksApplyWorkPlaylistOfflineState(ctx) {
    const panel = document.getElementById('panel-content');
    if (!panel) return;
    if (typeof prksRightPanelOwnedBy === 'function' && !prksRightPanelOwnedBy(ctx, panel)) return;
    const online = prksPlaylistRuntimeOnline();
    const editing = !!(ctx && ctx.ui && ctx.ui.workPlaylistEditing);
    panel.querySelectorAll(PRKS_WORK_PLAYLIST_MUTATION_SELECTOR).forEach(function (el) {
        el.disabled = !online;
        if (online) el.removeAttribute('aria-disabled');
        else el.setAttribute('aria-disabled', 'true');
    });
    const editBtn = panel.querySelector('#prks-work-playlist-edit-btn');
    if (editBtn) {
        // Done must stay live so the user can always leave an editor they can
        // no longer save; only *starting* a new session is refused offline.
        editBtn.disabled = !online && !editing;
        if (editBtn.disabled) editBtn.setAttribute('aria-disabled', 'true');
        else editBtn.removeAttribute('aria-disabled');
    }
    const results = panel.querySelector('#prks-work-playlist-results');
    if (results) {
        results.inert = !online;
        if (!online) results.classList.add('hidden');
    }
}

/* Settles every mounted Work Playlist card live. The Work right panel is not
 * owned by a Playlist route, so this mirrors the private-notes subscription
 * rather than the TabContext-container binding used by the Playlist routes. */
if (typeof prksOfflineRuntimeSubscribe === 'function') {
    prksOfflineRuntimeSubscribe(function () {
        if (typeof prksForEachLiveTabContext !== 'function') return;
        prksForEachLiveTabContext(function (ctx) {
            prksApplyWorkPlaylistOfflineState(ctx);
        });
    });
}

function prksApplyPlaylistOfflineState(container) {
    if (!container || !container.querySelectorAll) return;
    const online = typeof prksOfflineRuntimeState !== 'function' || prksOfflineRuntimeState() === 'online';
    container.querySelectorAll(PRKS_PLAYLIST_MUTATION_SELECTOR).forEach(function (el) {
        // Cancel/Close and the rename Cancel are deliberately absent from the
        // selector: a user must always be able to leave an edit they can no
        // longer save, and the draft itself stays on screen either way.
        if (!('disabled' in el)) return;
        if (!online) {
            el.disabled = true;
            el.setAttribute('aria-disabled', 'true');
            return;
        }
        /* Coming back online releases only this helper's lock. An in-flight
         * Add keeps aria-busy, and a sibling Vue already disabled stays disabled. */
        if (el.getAttribute('aria-busy') === 'true') {
            el.removeAttribute('aria-disabled');
            return;
        }
        if (el.getAttribute('aria-disabled') === 'true') {
            el.disabled = false;
            el.removeAttribute('aria-disabled');
        }
    });
    const results = container.querySelector('#prks-playlist-add-results');
    if (results) {
        results.inert = !online;
        if (!online) results.classList.add('hidden');
    }
}

/** Keeps a mounted Playlist route in step with connectivity. The subscription
 *  belongs to the route's TabContext and each bind replaces the previous one on
 *  the same container -- there is no global Playlist runtime singleton. */
function prksBindPlaylistOfflineState(ctx, container) {
    if (!container) return;
    if (typeof container.__prksPlaylistOfflineDispose === 'function') {
        try {
            container.__prksPlaylistOfflineDispose();
        } catch (_e) {
            /* a stale disposer must not block the new binding */
        }
    }
    const apply = function () {
        prksApplyPlaylistOfflineState(container);
    };
    // Read current state immediately: a page rendered after the runtime already
    // left 'online' is never briefly mutable.
    apply();
    const unsubscribe =
        (typeof prksOfflineRuntimeSubscribe === 'function' &&
            prksOfflineRuntimeSubscribe(function () {
                if (container.__prksPlaylistOfflineDispose !== dispose) return;
                apply();
            })) ||
        function () {};
    let unregister = function () {};
    function dispose() {
        if (container.__prksPlaylistOfflineDispose === dispose) container.__prksPlaylistOfflineDispose = null;
        unregister();
        unsubscribe();
    }
    container.__prksPlaylistOfflineDispose = dispose;
    if (ctx && typeof ctx.registerCleanup === 'function') unregister = ctx.registerCleanup(dispose) || function () {};
}

/* --- Durable Playlist mutations ------------------------------------------
 * Every production Playlist write goes through these, so there is exactly one
 * boundary per operation and coherence cannot depend on each UI surface
 * remembering a domain hook.
 *
 * There are no connectivity guards left here. A Playlist change is a semantic
 * operation with a revision and a defined conflict, so it is written to the
 * durable queue and is as real offline as online -- the reconcilers own the
 * cache once the server answers. What a caller can still be told is that the
 * BASE is unknown: a playlist this device has never read has no revision to
 * measure an edit against, and guessing 0 would silently overwrite whatever
 * another device wrote. That is a different refusal from "no connection", and
 * it is the only one this layer makes.
 *
 */

/* `action` is the message key for any other failure. */
function prksPlaylistSaveMessage(error, action) {
    switch (error && error.prksLocalStoreCode) {
        case 'scope_busy':
            return prksI18n.t('localSave.playlist.scopeBusy');
        case 'entity_deleted':
            return prksI18n.t('localSave.playlist.deleted');
        case 'pending_elsewhere':
            return prksI18n.t('personGroups.save.pendingElsewhere');
        case 'dependency_failed':
            return String(error.message || prksI18n.t('localSave.dependencyFailed'));
        case 'invalid_envelope':
        case 'invalid_base':
            return String(error.message || prksI18n.t('localSave.playlist.invalid'));
        default:
            return prksI18n.t(action);
    }
}

function prksPlaylistBaseUnavailable() {
    const err = new Error(prksI18n.t('localSave.playlist.notPrepared'));
    err.prksPlaylistUnavailable = true;
    return err;
}

/**
 * Create a Playlist durably, under an id this device mints.
 *
 * The id is permanent and is never remapped, so anything added to the playlist
 * is ordered behind its creation by the generic dependency mechanism rather
 * than waiting for a server-assigned key.
 */
async function createPlaylist(title, description) {
    const op = await prksCreatePlaylistDurably({
        title: (title || '').trim() || 'Untitled playlist', // i18n-exempt: the stored default title
        description: (description || '').trim(),
        original_url: '',
    });
    return op && op.entity_id;
}

/**
 * Playlist metadata save, sending only what changed.
 *
 * The three concepts stay apart, exactly as the Person editor keeps them: the
 * fields passed in are the DRAFT, the acknowledged base comes from the cache
 * and the revisions projection, and the difference is measured against what
 * the caller was SHOWING. Sending every field would let one syncing field
 * refuse the whole form.
 *
 * `options.previousTitle` and `options.memberWorkIds` are accepted and ignored:
 * renaming a playlist stales the cached Work of every member, and the
 * reconciler now does that from the acknowledgement rather than from whatever
 * the editor happened to have on screen.
 */
/**
 * The base a Playlist edit session saves against, pinned when Edit opens:
 * each field's acknowledged revision where it holds the value the form shows.
 * Null when this device cannot read the Playlist's revisions.
 */
async function prksPinPlaylistEdit(playlistId, shown) {
    try {
        const ops = typeof prksDurableOperationsOrNone === 'function'
            ? await prksDurableOperationsOrNone() : [];
        return await prksPinPlaylistEditBase(playlistId, shown, ops);
    } catch (_e) {
        return null;
    }
}

/**
 * Save the fields an edit session changed. `options.base` is the base pinned
 * when that session opened (`prksPinPlaylistEdit`), never one read now: a
 * field saved elsewhere since then reaches the server as a revision conflict
 * instead of silently replacing that save (#894). `options.still`, when given,
 * is the caller's session check, made again just before the durable write.
 */
async function updatePlaylist(playlistId, fields, options) {
    const base = options && options.base;
    if (!base) throw prksPlaylistBaseUnavailable();
    const changes = {};
    (PRKS_PLAYLIST_FIELDS || []).forEach(function (field) {
        if (!fields || !Object.prototype.hasOwnProperty.call(fields, field)) return;
        const value = fields[field];
        changes[field] = value == null || value === false ? '' : String(value);
    });
    if (!Object.keys(changes).length) return {};
    let settled = base;
    if (typeof prksSettlePinnedPlaylistBase === 'function') {
        try {
            settled = await prksSettlePinnedPlaylistBase(playlistId, base,
                typeof prksDurableOperationsOrNone === 'function' ? await prksDurableOperationsOrNone() : []);
        } catch (_e) { settled = base; }
    }
    /* That read can outlast the session: a Save cancelled meanwhile writes nothing. */
    const still = options && options.still;
    if (typeof still === 'function' && !still()) return {};
    try {
        await prksSavePlaylistFieldsDurably(playlistId, changes, settled, still);
    } catch (error) {
        const refused = new Error(prksPlaylistSaveMessage(error, 'localSave.playlist.failed.save'));
        refused.prksLocalStoreCode = error && error.prksLocalStoreCode;
        throw refused;
    }
    return {};
}

/**
 * Which playlist a video is in, durably.
 *
 * `addWorkToPlaylist` and `removeWorkFromPlaylist` are the same operation seen
 * from two ends -- a video is in at most ONE playlist, so adding, moving and
 * removing all set the same scalar on the WORK. Both names are kept so their
 * callers do not change.
 */
async function prksSetWorkPlaylist(workId, playlistIdOrNull, knownObserved, still, title) {
    const step = await prksMoveWorkToPlaylist(workId, playlistIdOrNull, knownObserved, still, title);
    if (!step) return null;
    const key = !step.after ? 'undo.change.playlistNone' : (title ? 'undo.change.playlist' : 'undo.change.playlistUnnamed');
    window.prksShowChange?.({
        text: prksI18n.t(key, { target: title }), target: title, steps: [step],
    });
    return null;
}

/** The change as one step for the message with Undo, or null when its page is gone. */
async function prksMoveWorkToPlaylist(workId, playlistIdOrNull, knownObserved, still, title) {
    const observed = knownObserved || await prksAcknowledgedWorkPlaylist(workId);
    const step = { kind: 'playlist', id: workId, after: playlistIdOrNull == null ? '' : String(playlistIdOrNull) };
    /* Recheck the caller's session after the acknowledged-base read, immediately
     * before the durable write. A failed fence is a silent stale no-op, not an
     * offline or base-unavailable error. This wrapper owns that check. */
    if (typeof still === 'function' && !still()) return null;
    if (!observed) {
        /* Unknown is not empty: without the revision this membership was
         * measured against, it would have to guess 0 and could silently
         * overwrite wherever another device had put it. */
        const err = prksPlaylistBaseUnavailable();
        err.message = prksI18n.t('localSave.playlist.videoNotPrepared');
        throw err;
    }
    /* Asked for before the write and awaited after it: the queue answers in order, and the write does not wait. */
    const before = window.prksValueBeforeChange?.(step, observed.playlist_id)
        .then(async held => ({ ...held, order: await prksPlaylistOrderBefore(held.before) }));
    try {
        step.revision = observed.revision;
        step.saved = await prksSetWorkPlaylistDurably(
            workId, step.after, observed,
            title ? { playlist: { title } } : null);
    } catch (error) {
        throw new Error(prksPlaylistSaveMessage(error, 'localSave.playlist.failed.membership'));
    }
    if (typeof prksShowPendingWorkPlacement === 'function') prksShowPendingWorkPlacement(workId, 'playlist');
    return Object.assign(step, await before);
}

/** The order the user has now: of an open page, or else as read with a waiting reorder. Null when neither is known. */
async function prksPlaylistOrderBefore(playlistId) {
    const shown = prksShownPlaylistOrder(playlistId);
    if (shown || !playlistId || typeof prksOfflineReadEntity !== 'function') return shown;
    try {
        const held = prksOfflineRuntimeState() === 'offline'
            ? await prksOfflinePeekEntity('playlist', playlistId)
            : (await prksOfflineReadEntity('playlist', playlistId, '/api/playlists/' + encodeURIComponent(playlistId))).value;
        const items = held && held.items;
        if (!Array.isArray(items)) return null;
        return (await window.prksValueBeforeChange({ kind: 'order', id: playlistId }, items.map(item => String(item.id)))).before;
    } catch (_error) {
        return null;
    }
}

/** The order an open page of this Playlist shows, or null when none is open. */
function prksShownPlaylistOrder(playlistId) {
    let order = null;
    if (playlistId && typeof prksForEachLiveTabContext === 'function') {
        prksForEachLiveTabContext(function (ctx) {
            const held = ctx.getEntity ? ctx.getEntity('playlist') : null;
            if (held && String(held.id) === playlistId && Array.isArray(held.items)) {
                order = held.items.map(item => String(item.id));
            }
        });
    }
    return order;
}

/** `title` names the Playlist where the queue shows this change. */
async function addWorkToPlaylist(playlistId, workId, still, title) {
    return prksSetWorkPlaylist(workId, playlistId, null, still, title);
}

async function removeWorkFromPlaylist(playlistId, workId, still) {
    /* Aimed at the playlist the video is shown in, a waiting move included:
     * a removal naming some other playlist changes nothing. The base read here
     * is the one the write then uses, rather than a second. */
    const observed = await prksAcknowledgedWorkPlaylist(workId);
    const operations = await prksDurableOperationsOrNone();
    if (typeof still === 'function' && !still()) return null;
    const waiting = prksPendingWorkPlaylists(operations).get(workId);
    const stored = observed ? observed.playlist_id || '' : '';
    const target = String(playlistId);
    if (observed && (waiting === undefined ? stored || target : waiting) !== target) return null;
    /* A removal that undoes a waiting move leaves the video where it was, which
     * is no playlist when that one waits to be deleted. */
    const gone = stored === target || prksPendingPlaylistDeletions(operations).has(stored);
    return prksSetWorkPlaylist(workId, gone ? '' : stored, observed, still);
}

/**
 * Keep the order pair an offline drag needs, read when a playlist opens online.
 *
 * A drag offline is measured only from an order and revision read together
 * (`prksAcknowledgedPlaylistOrder`). Any ACK that moves a video between
 * playlists drops every kept pair, so each online open reads the pair
 * again. The open does not wait for it. `shown` is the detail the route
 * rendered: a pair holding another order, written after that render, is not
 * kept, so a drag from the rendered order never takes it as its base.
 */
function prksPreparePlaylistOrderBase(playlistId, ops, shown) {
    const items = shown && Array.isArray(shown.items) ? shown.items : null;
    if (!playlistId || !items || !prksPlaylistRuntimeOnline() ||
        typeof prksAcknowledgedPlaylistOrder !== 'function') return Promise.resolve(null);
    const order = items.map(item => String(item && item.id));
    return Promise.resolve(prksAcknowledgedPlaylistOrder(String(playlistId), ops || [], order))
        .catch(function () { return null; });
}

/**
 * The whole order, as ONE decision.
 *
 * Not a collection of independently racing positions: two devices that each
 * dragged one video produced two whole orders, and merging them index by index
 * would invent a third that neither of them chose.
 */
async function reorderPlaylist(playlistId, workIds) {
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    const observed = await prksAcknowledgedPlaylistOrder(playlistId, ops);
    if (!observed) throw prksPlaylistBaseUnavailable();
    const step = { kind: 'order', id: playlistId, after: workIds.map(String) };
    /* Asked for before the write and awaited after it: the queue answers in order, and the write does not wait. */
    const before = window.prksValueBeforeChange?.(step, observed.work_ids);
    try {
        step.revision = observed.revision;
        step.saved = await prksReorderPlaylistItemsDurably(playlistId, workIds, observed);
    } catch (error) {
        throw new Error(prksPlaylistSaveMessage(error, 'localSave.playlist.failed.reorder'));
    }
    Object.assign(step, await before);
    window.prksShowChange?.({ text: prksI18n.t('undo.change.order'), steps: [step] });
}

/** Delete a Playlist durably. A tombstone: its videos survive it. */
async function deletePlaylistCanonical(playlistId, label) {
    try {
        await prksDeletePlaylistDurably(playlistId, label);
    } catch (error) {
        throw new Error(prksPlaylistSaveMessage(error, 'localSave.playlist.failed.delete'));
    }
    return { status: 'deleted' };
}

/**
 * Product control for DELETE_PLAYLIST. Videos survive — only this playlist
 * identity and its ordered memberships are removed.
 */
async function deletePlaylistFromDetail(ctx, pl, generation) {
    const playlistId = pl && pl.id ? String(pl.id) : '';
    if (!playlistId) return;
    const ownedGeneration = typeof generation === 'number'
        ? generation
        : (ctx && typeof ctx.generation === 'number' ? ctx.generation : null);
    function stillOwnsPlaylist() {
        if (!ctx || ownedGeneration == null) return false;
        if (typeof prksTabContextOwnsEntityRoute === 'function') {
            return !!prksTabContextOwnsEntityRoute(
                ctx, ownedGeneration, 'playlist', playlistId, 'playlist-detail'
            );
        }
        return typeof ctx.isCurrent === 'function' && ctx.isCurrent(ownedGeneration);
    }
    const title = (pl && pl.title) ? String(pl.title) : prksI18n.t('playlists.delete.thisPlaylist');
    const itemCount = Array.isArray(pl && pl.items) ? pl.items.length : 0;
    const message = itemCount
        ? prksI18n.t('playlists.delete.withItems', { title: title, count: itemCount })
        : prksI18n.t('playlists.delete.empty', { title: title });
    const confirmed =
        typeof prksConfirmDestructive === 'function'
            ? await prksConfirmDestructive({
                  title: prksI18n.t('playlists.delete.title'),
                  message: message,
                  confirmLabel: prksI18n.t('playlists.delete.confirm'),
              })
            : true;
    if (!confirmed || !stillOwnsPlaylist()) return;
    try {
        await deletePlaylistCanonical(playlistId, pl.title);
        if (!stillOwnsPlaylist()) return;
        if (ctx && ctx.ui) ctx.ui.playlistEditing = false;
        if (typeof prksNavigate === 'function') {
            prksNavigate('#/playlists', { tabId: ctx && ctx.tabId });
        }
    } catch (e) {
        if (typeof prksAlertMessage === 'function') {
            await prksAlertMessage(
                String((e && e.message) || prksI18n.t('playlists.delete.failed')),
                prksI18n.t('common.dialogTitle.error')
            );
        }
    }
}

function prksPlaylistIndexCreateOwner(explicit) {
    if (explicit && explicit.tabId) return explicit;
    const panel = document.getElementById('panel-content');
    const panelId = panel && panel.dataset ? panel.dataset.prksOwnerTabId : '';
    if (panelId && typeof prksGetTabContext === 'function') {
        const fromPanel = prksGetTabContext(panelId);
        if (fromPanel) return fromPanel;
    }
    return typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
}

function prksRememberPlaylistIndexCreate(owner) {
    const ctx = prksPlaylistIndexCreateOwner(owner);
    window.__prksPlaylistIndexCreateOrigin = ctx && ctx.tabId
        ? {
            tabId: String(ctx.tabId),
            generation: typeof ctx.generation === 'number' ? ctx.generation : null,
        }
        : { suppressed: true };
}

function prksSuppressPlaylistIndexCreateOrigin() {
    window.__prksPlaylistIndexCreateOrigin = { suppressed: true };
}

/**
 * Consume the origin recorded when the playlist modal opened.
 * A still-valid Playlists-index owner is navigated by tab id. The URL hash
 * is Main-only and is not consulted. A suppressed origin (Work attach) does
 * not fall back to whichever tab is focused.
 */
function prksTakePlaylistIndexCreateTabId() {
    const origin = window.__prksPlaylistIndexCreateOrigin || null;
    window.__prksPlaylistIndexCreateOrigin = null;
    if (origin && origin.suppressed) return '';
    const ctx = origin && origin.tabId && typeof prksGetTabContext === 'function'
        ? prksGetTabContext(origin.tabId)
        : (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!ctx || ctx.destroyed || !ctx.tabId) return '';
    if (origin && origin.generation != null && ctx.generation !== origin.generation) return '';
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || route.name !== 'playlists') return '';
    return String(ctx.tabId);
}

function prksOpenNewPlaylistModalFromPlaylistsPage(owner) {
    // The New playlist form starts blank on every opening (#1036).
    window.__prksPendingPlaylistAttach = null;
    prksRememberPlaylistIndexCreate(owner);
    if (typeof openModal === 'function') openModal('playlist-modal');
}

function renderPlaylistsIndex(playlists, container, ctx) {
    if (!container) return;
    prksPresentVueRoute(ctx, container, 'playlists', {
        availability: 'ready',
        items: Array.isArray(playlists) ? playlists : [],
        generation: ctx && ctx.generation,
    });
    prksBindPlaylistOfflineState(ctx, container);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(container);
}

const PRKS_PLAYLIST_GONE_WAIT_MS = 4000;

/** Whether PRKS answers that it has no such Playlist. False offline, and for one that this device did not send yet.
 * A Save waits for the answer, so a server that does not give one in time counts as offline. */
async function prksPlaylistGone(playlistId) {
    const outcome = { gone: false };
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), PRKS_PLAYLIST_GONE_WAIT_MS);
    try {
        await fetchPlaylistDetails(playlistId, { outcome: outcome, signal: limit.signal, requestPolicy: { dedupe: false } });
    } finally {
        clearTimeout(timer);
    }
    return outcome.gone;
}
window.prksPlaylistGone = prksPlaylistGone;

/**
 * Re-read one Playlist through the public detail wrapper and repaint this
 * owner only when it still owns the route. Vue calls this after a write so
 * it never enumerates the durable queue itself.
 */
async function prksReloadPlaylistDetail(ctx, playlistId) {
    const id = playlistId ? String(playlistId) : '';
    if (!ctx || !id) return null;
    const generation = ctx.generation;
    const owns = function () {
        return typeof prksTabContextOwnsEntityRoute === 'function'
            ? prksTabContextOwnsEntityRoute(ctx, generation, 'playlist', id, 'playlist-detail')
            : !!(ctx.isCurrent && ctx.isCurrent(generation));
    };
    if (!owns()) return null;
    const read = {};
    ctx.playlistReload = read;
    const outcome = { gone: false };
    const fresh = await fetchPlaylistDetails(id, {
        outcome: outcome,
        signal: ctx.abortController && ctx.abortController.signal,
        /* A read joined to one from before the change would show the older playlist. */
        requestPolicy: { dedupe: false },
    });
    // A form whose Save still runs holds text that the Save can refuse.
    const formHeld = window.prksTabHasUnsavedEdit?.(String(ctx.tabId))
        || (ctx.ui.playlistEditing && (ctx.ui.playlistSaves || []).length > 0);
    if (ctx.playlistReload === read && owns() && outcome.gone && !formHeld) {
        ctx.ui.playlistEditing = false;
        ctx.setEntity('playlist', null);
        const route = ctx.lastResolvedRoute || ctx.route;
        await prksRenderTabRoute(ctx, route.canonicalHash, { leaveApproved: true, internalRefresh: true });
        return null;
    }
    if (ctx.playlistReload !== read || !owns() || !fresh || String(fresh.id) !== id) return null;
    if (typeof ctx.setEntity === 'function') ctx.setEntity('playlist', fresh);
    ctx.routeSidebar = {
        playlistTitle: fresh.title || prksI18n.t('playlists.index.fallbackTitle'),
        itemCount: Array.isArray(fresh.items) ? fresh.items.length : 0,
    };
    if (ctx.root) renderPlaylistDetail(ctx, fresh, ctx.root);
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    if (focused && focused.tabId === ctx.tabId && typeof updatePanelContent === 'function') {
        updatePanelContent('details');
    }
    return fresh;
}

function prksClearPlaylistRenameState(ctx) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (owner && owner.ui) owner.ui.playlistRename = {};
}

function prksRefreshPlaylistDetailMain(ctx) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const page = owner && owner.root;
    const pl = owner && owner.getEntity ? owner.getEntity('playlist') : null;
    const route = owner && (owner.lastResolvedRoute || owner.route);
    if (!page || !pl) return;
    if (route && route.name && route.name !== 'playlist-detail') return;
    renderPlaylistDetail(owner, pl, page);
}

function renderPlaylistDetail(ctx, pl, container) {
    if (!container) return;
    if (pl && ctx && typeof ctx.setEntity === 'function') ctx.setEntity('playlist', pl);
    let view = pl;
    if (pl && Array.isArray(pl.items) && typeof prksEffectiveWorkSummaryRows === 'function') {
        view = Object.assign({}, pl, { items: prksEffectiveWorkSummaryRows(pl.items) });
    }
    const route = ctx && (ctx.route || ctx.lastResolvedRoute);
    const playlistId = (pl && pl.id) || (route && route.params && route.params.playlistId) || '';
    prksPresentVueRoute(ctx, container, 'playlist-detail', {
        availability: pl ? 'ready' : 'not-found',
        playlist: view,
        playlistId: playlistId ? String(playlistId) : '',
        editing: !!(ctx && ctx.ui && ctx.ui.playlistEditing),
        renaming: ctx && ctx.ui ? ctx.ui.playlistRename : null,
        generation: ctx && ctx.generation,
    });
    prksBindPlaylistOfflineState(ctx, container);
    if (typeof prksBindAutosizeTextareas === 'function') prksBindAutosizeTextareas(container);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(container);
}

function renderPlaylistAttachControlsHtml(work, ownerCtx) {
    const wid = work && work.id ? String(work.id) : '';
    if (!wid) return '';
    const current = work && work.playlist_id ? String(work.playlist_id) : '';
    const currentTitle = work && work.playlist_title ? String(work.playlist_title) : '';
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const editing = !!(ctx && ctx.ui && ctx.ui.workPlaylistEditing);
    const currentLine = current
        ? prksTHtml('playlists.attach.current', { title: `<strong>${prksPlEsc(currentTitle || current)}</strong>` })
        : prksPlEsc(prksI18n.t('playlists.attach.none'));
    return `
        <div class="doc-meta-card" data-prks-role="work-playlist-card"${current || prksInferWorkSourceKind(work) === 'video' ? '' : ' hidden'}>
            <div class="prks-panel-heading-row">
                <h3>${prksPlEsc(prksI18n.t('playlists.index.fallbackTitle'))}</h3>
                <button type="button" class="prks-btn prks-btn--secondary" id="prks-work-playlist-edit-btn">${prksPlEsc(prksI18n.t(editing ? 'common.action.done' : 'common.action.edit'))}</button>
            </div>
            <p class="meta-row">${prksPlEsc(prksI18n.t('playlists.attach.hint'))}</p>
            <p class="meta-row meta-row--follow" data-prks-role="work-playlist-read">${currentLine}</p>
            <div id="prks-work-playlist-nav" class="prks-playlist-nav"></div>
            ${
                editing
                    ? `
                <div data-prks-playlist-choose>
                <div class="tag-add-shell combobox-container prks-playlist-combobox">
                    <div class="tag-add-shell__field">
                        ${typeof prksTagPlusIconHtml === 'function' ? prksTagPlusIconHtml() : ''}
                        <input type="text" id="prks-work-playlist-search" class="tag-add-shell__input" placeholder="${prksPlEsc(prksI18n.t('playlists.attach.searchPlaceholder'))}" maxlength="300" autocomplete="off" aria-label="${prksPlEsc(prksI18n.t('playlists.attach.search'))}" value="${prksPlEsc(current ? currentTitle : '')}">
                        <input type="hidden" id="prks-work-playlist-id" value="${prksPlEsc(current)}">
                    </div>
                    <div id="prks-work-playlist-results" class="combobox-results combobox-results--tag-panel hidden"></div>
                </div>
                </div>
                <div class="prks-playlist-actions">
                    <button type="button" class="prks-btn prks-btn--primary" id="prks-work-playlist-set-btn" data-prks-playlist-choose>${prksPlEsc(prksI18n.t('playlists.attach.set'))}</button>
                    <button type="button" class="prks-btn prks-btn--secondary" id="prks-work-playlist-clear-btn">${prksPlEsc(prksI18n.t('playlists.detail.removeItem'))}</button>
                    <button type="button" class="prks-btn prks-btn--secondary" id="prks-work-playlist-new-btn" data-prks-playlist-choose>${prksPlEsc(prksI18n.t('playlists.attach.new'))}</button>
                </div>
            `
                    : ''
            }
            <p id="prks-work-playlist-status" class="meta-row prks-playlist-status" aria-live="polite"></p>
        </div>
    `;
}

/** The Prev and Next of the Work's playlist, if `owns(navHost)` still holds after the read. */
async function prksMountWorkPlaylistNav(navHost, work, ctx, owns) {
    if (!navHost) return;
    navHost.innerHTML = '';
    const read = {};
    navHost.__prksNavRead = read;
    const latest = () => navHost.__prksNavRead === read && owns(navHost);
    const wid = String(work.id);
    const pid = work.playlist_id ? String(work.playlist_id) : '';
    // `fetchPlaylistDetails` is a raw read, not an offline read-through, so
    // offline it could only fail. Skipping it leaves the same empty nav the
    // catch below already produces, without the pointless request.
    if (pid && prksPlaylistRuntimeOnline() && typeof fetchPlaylistDetails === 'function') {
        try {
            const pl = await fetchPlaylistDetails(pid, {
                signal: ctx && ctx.abortController && ctx.abortController.signal,
            });
            if (!latest()) return;
            const items = pl && Array.isArray(pl.items) ? pl.items : [];
            const idx = items.findIndex((x) => String(x.id) === wid);
            const prev = idx > 0 ? items[idx - 1] : null;
            const next = idx >= 0 && idx < items.length - 1 ? items[idx + 1] : null;
            const posLabel =
                idx >= 0 && items.length ? `<span class="meta-row prks-playlist-pos">${prksPlEsc(prksI18n.t('playlists.attach.position', { index: idx + 1, total: items.length }))}</span>` : '';
            const prevDisabled = !prev ? 'disabled' : '';
            const nextDisabled = !next ? 'disabled' : '';
            navHost.innerHTML = `
                <div class="prks-playlist-nav-row">
                    <div class="prks-cluster">
                        <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" id="prks-work-playlist-prev-btn" ${prevDisabled}>
                            <span class="ribbon-btn__icon">${typeof prksIcon === 'function' ? prksIcon('chevronLeft', { size: 'ribbon' }) : ''}</span>
                            <span class="ribbon-btn__label">${prksPlEsc(prksI18n.t('playlists.attach.prev'))}</span>
                        </button>
                        <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" id="prks-work-playlist-next-btn" ${nextDisabled}>
                            <span class="ribbon-btn__label">${prksPlEsc(prksI18n.t('playlists.attach.next'))}</span>
                            <span class="ribbon-btn__icon">${typeof prksIcon === 'function' ? prksIcon('chevronRight', { size: 'ribbon' }) : ''}</span>
                        </button>
                    </div>
                    <div class="prks-spacer"></div>
                    <div class="prks-playlist-pos">${posLabel}</div>
                </div>
            `;
            const prevBtn = navHost.querySelector('#prks-work-playlist-prev-btn');
            const nextBtn = navHost.querySelector('#prks-work-playlist-next-btn');
            if (prevBtn && prev) {
                prevBtn.onclick = () => {
                    if (typeof prksNavigate === 'function') {
                        prksNavigate('#/works/' + encodeURIComponent(prev.id), { tabId: ctx.tabId });
                    }
                };
            }
            if (nextBtn && next) {
                nextBtn.onclick = () => {
                    if (typeof prksNavigate === 'function') {
                        prksNavigate('#/works/' + encodeURIComponent(next.id), { tabId: ctx.tabId });
                    }
                };
            }
            if (typeof prksRefreshIcons === 'function') prksRefreshIcons(navHost);
        } catch (_e) {
            // If playlist fetch fails, skip nav silently.
            if (latest()) navHost.innerHTML = '';
        }
    }
}

/** The line of the Playlist card in the People and Tags modes, which Vue does not draw. */
function prksNameWorkPlaylist(line, work) {
    if (!line) return;
    if (!work.playlist_id) {
        line.textContent = prksI18n.t('playlists.attach.none');
        return;
    }
    const slot = '\uFFFC';
    const name = document.createElement('strong');
    name.textContent = String(work.playlist_title || work.playlist_id);
    const [before, after] = prksI18n.t('playlists.attach.current', { title: slot }).split(slot);
    line.replaceChildren(before, name, after);
}

/** The Work panel names the playlist its held Work is in now. An open editor keeps its draft. */
function prksRefreshOwnedWorkPlaylist(ctx, work) {
    const panel = document.getElementById('panel-content');
    if (!panel || !work || typeof prksRightPanelOwnedBy !== 'function') return;
    const owns = node => prksRightPanelOwnedBy(ctx, node);
    if (!owns(panel)) return;
    if (typeof prksPublishWorkPanelRead === 'function' && typeof prksWorkDetailsMode === 'function' &&
        prksWorkDetailsMode(ctx, work) === 'view') {
        prksPublishWorkPanelRead(ctx, work);
    } else {
        prksNameWorkPlaylist(panel.querySelector('[data-prks-role="work-playlist-read"]'), work);
    }
    void prksMountWorkPlaylistNav(panel.querySelector('#prks-work-playlist-nav'), work, ctx, owns);
}

/** A refusal ends the "Playlist set." of this Work's card. The refused-changes notice names it. */
function prksClearWorkPlaylistStatus(workId) {
    const ctx = prksGetFocusedTabContext();
    const status = document.querySelector('#panel-content #prks-work-playlist-status');
    const work = ctx && ctx.getEntity('work');
    if (status && work && String(work.id) === workId && prksRightPanelOwnedBy(ctx, status)) {
        status.textContent = '';
    }
}

/** The card stands for a video, and for a file that is still in a playlist: that one can only leave it. */
function prksWatchWorkPlaylistCard(panel, work, ctx) {
    const card = panel.querySelector('[data-prks-role="work-playlist-card"]');
    if (!card) return;
    const show = () => {
        const held = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
        const now = held && String(held.id) === String(work.id) ? held : work;
        const video = !window.prksIsVideoWork || window.prksIsVideoWork(now);
        card.hidden = !video && !now.playlist_id;
        card.querySelectorAll('[data-prks-playlist-choose]').forEach(el => { el.hidden = !video; });
    };
    if (window.prksWatchVideoSites) window.prksWatchVideoSites(card, show);
    else show();
}

async function mountPlaylistAttachControls(work, ownerCtx) {
    const wid = work && work.id ? String(work.id) : '';
    if (!wid) return;
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const generation = ctx && ctx.generation;
    const panel = document.getElementById('panel-content');
    const editBtn = panel && panel.querySelector('#prks-work-playlist-edit-btn');
    const newBtn = panel && panel.querySelector('#prks-work-playlist-new-btn');
    const status = panel && panel.querySelector('#prks-work-playlist-status');
    const navHost = panel && panel.querySelector('#prks-work-playlist-nav');
    const ownsPanel = function (node) {
        const ownsWork =
            typeof prksTabContextOwnsEntityRoute === 'function'
                ? prksTabContextOwnsEntityRoute(ctx, generation, 'work', wid, 'work')
                : !!(ctx && ctx.isCurrent && ctx.isCurrent(generation));
        return !!(
            ownsWork &&
            typeof prksRightPanelOwnedBy === 'function' &&
            prksRightPanelOwnedBy(ctx, node || panel)
        );
    };
    function playlistStill() {
        return ownsPanel(panel);
    }
    if (!ownsPanel(panel)) return;
    prksWatchWorkPlaylistCard(panel, work, ctx);
    // Reflect the current state immediately: a card mounted AFTER the runtime
    // already left 'online' must never briefly expose live controls.
    prksApplyWorkPlaylistOfflineState(ctx);
    if (editBtn && editBtn.dataset.bound !== '1') {
        editBtn.dataset.bound = '1';
        editBtn.onclick = () => {
            /* Opening the editor is always allowed: Clear is a durable
             * decision, and the one control that needs a server -- the search
             * over the Playlist catalogue -- disables itself. */
            if (ctx && ctx.ui) ctx.ui.workPlaylistEditing = !ctx.ui.workPlaylistEditing;
            const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
            if (focused && ctx && focused.tabId === ctx.tabId && typeof updatePanelContent === 'function') {
                updatePanelContent('details');
                const search = panel.querySelector('#prks-work-playlist-search');
                const typed = search && !search.closest('[hidden]') ? search : null;
                (typed || panel.querySelector('#prks-work-playlist-edit-btn'))?.focus();
                // The field holds the current title: what the user types replaces it.
                if (typed) typed.select();
            }
        };
    }

    // Prev/Next show for a Work in a playlist, also when not editing.
    void prksMountWorkPlaylistNav(navHost, work, ctx, ownsPanel);

    // Only mount the editable controls when in edit mode.
    const editing = !!(ctx && ctx.ui && ctx.ui.workPlaylistEditing);
    if (!editing) return;

    const input = panel.querySelector('#prks-work-playlist-search');
    const hidden = panel.querySelector('#prks-work-playlist-id');
    const results = panel.querySelector('#prks-work-playlist-results');
    const setBtn = panel.querySelector('#prks-work-playlist-set-btn');
    const clearBtn = panel.querySelector('#prks-work-playlist-clear-btn');
    if (!input || !hidden || !results || !setBtn || !clearBtn || !newBtn) return;

    // Null until the catalogue is read. Clear and New work without it.
    let rows = null;

    function renderDropdown() {
        if (!rows) return;
        const query = String(input.value || '');
        const key = prksNameFilterKey(query);
        const matches = rows.filter((p) => prksKeyHas(prksNameFilterKey(p.title || ''), key));
        const filtered = prksSpelledFirst(matches, query, (p) => p.title || '').slice(0, 40);
        results.innerHTML = '';
        if (filtered.length === 0) {
            results.innerHTML = `<div class="result-item no-results">${prksPlEsc(prksI18n.t('playlists.attach.noResults'))}</div>`;
        } else {
            for (const p of filtered) {
                const div = document.createElement('div');
                div.className = 'result-item';
                div.textContent = p.title || prksI18n.t('playlists.index.fallbackTitle');
                div.onmousedown = (ev) => {
                    if (ev.button !== 0) return;
                    ev.preventDefault();
                    input.value = p.title || '';
                    hidden.value = p.id;
                    prksHideInlineComboboxResults(results);
                };
                results.appendChild(div);
            }
        }
        if (typeof prksShowInlineComboboxResults === 'function') {
            prksShowInlineComboboxResults(input, results);
        } else {
            results.classList.remove('hidden');
        }
    }

    input.onfocus = () => renderDropdown();
    input.oninput = () => {
        hidden.value = '';
        renderDropdown();
    };
    window.prksBindComboboxKeys?.(input, results, { onOpen: renderDropdown });
    input.onblur = () => setTimeout(() => prksHideInlineComboboxResults(results), 200);
    setBtn.onclick = async () => {
        const pid = String(hidden.value || '').trim();
        if (!pid || !ownsPanel(panel)) return;
        try {
            await addWorkToPlaylist(pid, wid, playlistStill, input.value);
            if (!ownsPanel(status)) return;
            // The card names the playlist now: the editor closes, and focus goes back to its Edit.
            if (ctx && ctx.ui) ctx.ui.workPlaylistEditing = false;
            const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
            if (!focused || !ctx || focused.tabId !== ctx.tabId || typeof updatePanelContent !== 'function') return;
            updatePanelContent('details');
            const edit = panel.querySelector('#prks-work-playlist-edit-btn');
            if (edit) edit.focus();
            const done = panel.querySelector('#prks-work-playlist-status');
            if (done) done.textContent = prksI18n.t('playlists.attach.setDone');
        } catch (_e) {
            if (status && ownsPanel(status)) {
                status.textContent = String((_e && _e.message) || prksI18n.t('playlists.attach.setFailed'));
            }
        }
    };

    clearBtn.onclick = async () => {
        // The held Work: its playlist can have changed since this editor opened.
        const held = ctx && ctx.getEntity ? ctx.getEntity('work') : work;
        const currentPid = held && held.playlist_id ? String(held.playlist_id) : '';
        if (!currentPid) {
            input.value = '';
            hidden.value = '';
            if (status) status.textContent = '';
            return;
        }
        try {
            await removeWorkFromPlaylist(currentPid, wid, playlistStill);
            if (!ownsPanel(panel)) return;
            input.value = '';
            hidden.value = '';
            if (status) status.textContent = prksI18n.t('playlists.attach.removed');
        } catch (_e) {
            if (status && ownsPanel(status)) {
                status.textContent = String((_e && _e.message) || prksI18n.t('playlists.attach.removeFailed'));
            }
        }
    };

    newBtn.onclick = async () => {
        if (status) status.textContent = '';
        window.__prksPendingPlaylistAttach = {
            workId: wid,
            tabId: ctx && ctx.tabId != null ? String(ctx.tabId) : '',
            generation: generation,
        };
        prksSuppressPlaylistIndexCreateOrigin();
        if (typeof openModal === 'function') openModal('playlist-modal');
    };

    // The catalogue is online-only, and this function is invoked with `void`:
    // offline, or when the connection drops during the read, it stays empty.
    let playlists = [];
    if (prksPlaylistRuntimeOnline()) {
        try {
            playlists = await fetchPlaylists({
                signal: ctx && ctx.abortController && ctx.abortController.signal,
            });
        } catch (_e) { /* An empty catalogue. */ }
    }
    if (!ownsPanel(panel)) return;
    rows = Array.isArray(playlists) ? playlists : [];
    // The field can have focus, and typed text, from before the catalogue was read.
    if (document.activeElement === input) renderDropdown();
}

window.fetchPlaylists = fetchPlaylists;
window.fetchPlaylistDetails = fetchPlaylistDetails;
window.prksOpenNewPlaylistModalFromPlaylistsPage = prksOpenNewPlaylistModalFromPlaylistsPage;
window.prksTakePlaylistIndexCreateTabId = prksTakePlaylistIndexCreateTabId;
window.prksReloadPlaylistDetail = prksReloadPlaylistDetail;
window.prksPinPlaylistEdit = prksPinPlaylistEdit;
window.deletePlaylistFromDetail = deletePlaylistFromDetail;
window.renderPlaylistsIndex = renderPlaylistsIndex;
window.updatePlaylist = updatePlaylist;
window.createPlaylist = createPlaylist;
window.addWorkToPlaylist = addWorkToPlaylist;
window.removeWorkFromPlaylist = removeWorkFromPlaylist;
window.prksMoveWorkToPlaylist = prksMoveWorkToPlaylist;
window.reorderPlaylist = reorderPlaylist;
window.prksPreparePlaylistOrderBase = prksPreparePlaylistOrderBase;
window.deletePlaylistCanonical = deletePlaylistCanonical;
window.renderPlaylistDetail = renderPlaylistDetail;
window.prksRefreshPlaylistDetailMain = prksRefreshPlaylistDetailMain;
window.prksClearPlaylistRenameState = prksClearPlaylistRenameState;
window.renderPlaylistAttachControlsHtml = renderPlaylistAttachControlsHtml;
window.mountPlaylistAttachControls = mountPlaylistAttachControls;
window.prksClearWorkPlaylistStatus = prksClearWorkPlaylistStatus;
window.prksRefreshOwnedWorkPlaylist = prksRefreshOwnedWorkPlaylist;
window.prksApplyWorkPlaylistOfflineState = prksApplyWorkPlaylistOfflineState;

// Node's module loader exposes these same production mutation wrappers to
// contract tests; the classic browser continues using its window bindings.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { updatePlaylist, reorderPlaylist, createPlaylist, addWorkToPlaylist, removeWorkFromPlaylist };
}
