/**
 * Playlists: pending overlays, bases, and the five operation shapes.
 *
 * The three editable columns are FIELDS. Which playlist a video is in is a
 * field on the WORK, because a video is in at most one playlist -- so adding,
 * moving and removing are one operation with different values, and `''` means
 * "in no playlist". The ORDER is an aggregate: one revision covers the whole
 * structure, because two devices that each dragged one video produced two
 * whole orders and merging them index by index would invent a third that
 * neither of them chose.
 *
 * Everything here is a projection over the durable operation list. Nothing
 * writes a pending value into the disposable cache.
 */
(function (root) {
    'use strict';
    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./sync-reconcile.js') : null);
    const pythonStrip = root.prksPythonStrip ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./python-text.js').pythonStrip : null);

    const FIELDS = root.PRKS_LOCAL_PLAYLIST_FIELDS ||
        Object.freeze(['title', 'description', 'original_url']);

    const LABELS = Object.freeze({
        title: 'fieldLabel.playlist.title', description: 'fieldLabel.playlist.description',
        original_url: 'fieldLabel.playlist.originalUrl',
    });
    /* Field names in the reader's language, read when shown. */
    const LABEL_TEXT = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(LABELS).map(
        field => [field, { enumerable: true, get: () => root.prksI18n.t(LABELS[field]) }]))));

    const DEFAULT_TITLE = 'Untitled playlist';

    /* What the server stores for a field value (playlist_rules.canonical_wire):
     * the text stripped, and an empty title as the default name. */
    function canonicalFieldValue(field, value) {
        const text = pythonStrip(value);
        return field === 'title' ? (text || DEFAULT_TITLE) : text;
    }

    function isSupportedField(field) {
        return typeof field === 'string' && FIELDS.indexOf(field) !== -1;
    }

    function unsettled(operations, operation, playlistId) {
        return (operations || []).filter(op => op &&
            op.entity_type === 'playlist' && op.operation === operation &&
            (playlistId == null || op.entity_id === playlistId) &&
            op.status !== 'acknowledged');
    }

    /* ---- construction ---- */

    function catalogRowFromOp(op) {
        if (!op || op.entity_type !== 'playlist' || typeof op.entity_id !== 'string') return null;
        const payload = op.payload && typeof op.payload === 'object' ? op.payload : {};
        return {
            id: op.entity_id,
            title: String(payload.title == null ? '' : payload.title) || DEFAULT_TITLE,
            description: String(payload.description == null ? '' : payload.description),
            original_url: payload.original_url ? String(payload.original_url) : null,
            item_count: 0,
            items: [],
        };
    }

    function pendingCreates(operations) {
        return unsettled(operations, 'CREATE_PLAYLIST', null);
    }

    /* A refused deletion stops hiding its entity: see
     * `prksDurableDeletionAwaitsServer` in local-store.js for why. */
    const deletionAwaitsServer = root.prksDurableDeletionAwaitsServer ||
        function (op) {
            return !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
        };
    const creationAwaitsServer = root.prksDurableCreationAwaitsServer || deletionAwaitsServer;

    function pendingDeletions(operations) {
        return new Set(unsettled(operations, 'DELETE_PLAYLIST', null)
            .filter(deletionAwaitsServer).map(op => op.entity_id));
    }

    /* ---- fields ---- */

    function pendingFieldValues(operations, playlistId) {
        const values = new Map();
        unsettled(operations, 'SET_PLAYLIST_FIELD', playlistId)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const field = op.payload && op.payload.field;
                if (!isSupportedField(field)) return;
                values.set(field, String((op.payload && op.payload.value) || ''));
            });
        return values;
    }

    function applyFields(row, values) {
        if (!row || !values.size) return row;
        const out = Object.assign({}, row);
        values.forEach(function (value, field) {
            if (field === 'title') out.title = value || DEFAULT_TITLE;
            else if (field === 'original_url') out.original_url = value || null;
            else out[field] = value;
        });
        return out;
    }

    /* ---- which playlist a Work is in ---- */

    /** `work id -> desired playlist id` for every unsynchronized membership. */
    function pendingWorkPlaylists(operations) {
        const values = new Map();
        (operations || [])
            // A refused membership no longer places the Work; Diagnostics keeps its row.
            .filter(op => op && op.operation === 'SET_WORK_PLAYLIST' &&
                op.entity_type === 'work' && op.status !== 'acknowledged' &&
                op.status !== 'conflict' && op.status !== 'discarded')
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                values.set(op.entity_id, String((op.payload && op.payload.playlist_id) || ''));
            });
        return values;
    }

    /* ---- the order ---- */

    /** `playlist id -> the whole ordered list` for every unsynchronized drag. */
    function pendingOrders(operations) {
        const values = new Map();
        unsettled(operations, 'REORDER_PLAYLIST_ITEMS', null)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const ids = op.payload && op.payload.work_ids;
                values.set(op.entity_id, Array.isArray(ids) ? ids.slice() : []);
            });
        return values;
    }

    /**
     * Put a playlist's items in the order this device intends.
     *
     * The same rule the server applies, because an order is not a membership
     * change: an id the playlist does not hold is ignored, and one it holds
     * that the order omitted keeps its relative place at the end. Without that
     * a video added after the drag would vanish from the page until the sync
     * landed.
     */
    function applyOrder(items, workIds) {
        const present = Array.isArray(items) ? items.slice() : [];
        if (!Array.isArray(workIds) || !workIds.length || !present.length) return present;
        const byId = new Map(present.map(item => [String(item && item.id), item]));
        const out = [];
        const seen = new Set();
        workIds.forEach(function (workId) {
            const item = byId.get(String(workId));
            if (!item || seen.has(workId)) return;
            seen.add(workId);
            out.push(item);
        });
        present.forEach(function (item) {
            if (!seen.has(String(item && item.id))) out.push(item);
        });
        return out;
    }

    /** `order` with `id` beside the file it followed in `before`, or in front of the one that followed it. */
    function putBack(order, id, before) {
        const rest = order.filter(one => one !== id);
        const place = before.indexOf(id);
        const previous = before.slice(0, place).reverse().find(one => rest.includes(one));
        const next = before.slice(place + 1).find(one => rest.includes(one));
        const at = previous !== undefined ? rest.indexOf(previous) + 1
            : next !== undefined ? rest.indexOf(next) : rest.length;
        return [...rest.slice(0, at), id, ...rest.slice(at)];
    }

    /** `work id -> the files around it` for every waiting undo that puts a file back into this Playlist. */
    function pendingPlaces(operations, playlistId) {
        return new Map((operations || [])
            .filter(op => op && op.operation === 'SET_WORK_PLAYLIST' && op.status !== 'acknowledged' &&
                op.payload && op.payload.playlist_id === playlistId &&
                op.local_context && op.local_context.undo === true && Array.isArray(op.local_context.order))
            .map(op => [op.entity_id, op.local_context.order.map(String)]));
    }

    /* ---- effective projections ---- */

    /**
     * The Playlist catalogue a user should see.
     *
     * A deletion is a TOMBSTONE: the playlist is hidden and nothing
     * acknowledged is destroyed, so a server that refuses restores it by doing
     * nothing.
     */
    function effectivePlaylists(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const byId = new Map(rows.map(row => [row && row.id, row]));
        const created = [];
        pendingCreates(operations).filter(creationAwaitsServer).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (!row) return;
            if (!byId.has(row.id)) created.push(row.id);
            byId.set(row.id, row);
        });
        const edits = new Map();
        unsettled(operations, 'SET_PLAYLIST_FIELD', null).forEach(function (op) {
            if (!edits.has(op.entity_id)) edits.set(op.entity_id, []);
            edits.get(op.entity_id).push(op);
        });
        edits.forEach(function (ops, playlistId) {
            const row = byId.get(playlistId);
            if (row) byId.set(playlistId, applyFields(row, pendingFieldValues(ops, playlistId)));
        });
        pendingDeletions(operations).forEach(function (playlistId) { byId.delete(playlistId); });
        /* `item_count` is deliberately NOT adjusted for a pending membership.
         * The count moves between TWO playlists, and this projection sees only
         * the catalogue -- it cannot know which playlist a video is leaving. A
         * number this device cannot compute correctly is better left as the
         * last one the server stated than quietly made up. A playlist created
         * here is the exception: its count is genuinely zero. */
        const order = new Map(rows.map((row, index) => [row && row.id, index]));
        return Array.from(byId.values()).filter(Boolean).sort(function (a, b) {
            /* Newest first, as `get_all_playlists` orders by updated_at -- but
             * this device cannot know the server's timestamps, so an untouched
             * catalogue keeps exactly the order it arrived in and anything
             * created here goes to the front. */
            const left = order.has(a.id) ? order.get(a.id) : -1 - created.indexOf(a.id);
            const right = order.has(b.id) ? order.get(b.id) : -1 - created.indexOf(b.id);
            return left - right;
        });
    }

    /**
     * One Playlist's detail, with its pending fields, contents AND order.
     *
     * `works` supplies the row for a video added while unsynchronized: the
     * operation names an id, the playlist page renders a video card, and
     * inventing one here would put a value in front of the user that nothing
     * canonical ever said. A video removed needs no row -- it is simply gone.
     */
    function effectivePlaylistDetail(playlist, operations, works) {
        if (!playlist || typeof playlist !== 'object') return playlist;
        let out = applyFields(playlist, pendingFieldValues(operations, playlist.id));
        const memberships = pendingWorkPlaylists(operations);
        const orders = pendingOrders(operations);
        let items = Array.isArray(out.items) ? out.items.slice() : [];
        let changed = false;
        if (memberships.size) {
            const byId = new Map(items.map(item => [String(item && item.id), item]));
            const places = pendingPlaces(operations, playlist.id);
            let order = Array.from(byId.keys());
            const lookup = new Map((Array.isArray(works) ? works : [])
                .map(row => [String(row && row.id), row]));
            memberships.forEach(function (desired, workId) {
                if (desired === playlist.id) {
                    if (byId.has(workId)) return;
                    const row = lookup.get(workId);
                    if (!row) return;
                    byId.set(workId, row);
                    order = places.has(workId) ? putBack(order, workId, places.get(workId)) : order.concat(workId);
                    changed = true;
                } else if (byId.has(workId)) {
                    byId.delete(workId);
                    changed = true;
                }
            });
            if (changed) items = order.filter(id => byId.has(id)).map(id => byId.get(id));
        }
        if (orders.has(playlist.id)) {
            const ordered = applyOrder(items, orders.get(playlist.id));
            if (ordered.some((item, index) => item !== items[index])) {
                items = ordered;
                changed = true;
            }
        }
        if (!changed) return out;
        out = Object.assign({}, out, { items: items, item_count: items.length });
        return out;
    }

    /**
     * Which playlist a Work is effectively in, and what it is called.
     *
     * `catalogue` supplies the TITLE, including for a playlist created on this
     * device that exists in no cache at all.
     */
    function effectiveWorkPlaylist(work, operations, catalogue) {
        if (!work || typeof work !== 'object') return work;
        const memberships = pendingWorkPlaylists(operations);
        const deleted = pendingDeletions(operations);
        if (!memberships.has(work.id) && !deleted.size) return work;
        const current = work.playlist_id || '';
        const desired = memberships.has(work.id)
            ? memberships.get(work.id)
            : (deleted.has(current) ? '' : current);
        if (desired === current) return work;
        const row = (Array.isArray(catalogue) ? catalogue : [])
            .find(entry => entry && entry.id === desired);
        return Object.assign({}, work, {
            playlist_id: desired || null,
            playlist_title: desired ? String((row && row.title) || '') : null,
        });
    }

    /* ---- the pending-membership map ---- */

    /* Hydrated from the durable queue and then read SYNCHRONOUSLY, exactly as
     * the folder overlay is. A video card renders from synchronous code, so an
     * overlay that had to await the store could only correct itself after the
     * first paint -- which is the flicker hydration exists to prevent. */
    let pendingMemberships = new Map();

    function setPendingWorkPlaylists(operations, catalogue) {
        const next = new Map();
        const rows = Array.isArray(catalogue) ? catalogue : [];
        pendingWorkPlaylists(operations).forEach(function (playlistId, workId) {
            const row = rows.find(entry => entry && entry.id === playlistId);
            next.set(workId, {
                playlist_id: playlistId || null,
                playlist_title: playlistId ? String((row && row.title) ||
                    root.prksChosenPlacementTitle(operations, 'SET_WORK_PLAYLIST', workId, 'playlist')) : null,
            });
        });
        pendingMemberships = next;
        return pendingMemberships.size;
    }

    let latestWorkPlaylistsRead = null;

    /** Only the latest read counts: an earlier one can end later, with changes that are settled by then. */
    function refreshPendingWorkPlaylists() {
        const run = readPendingWorkPlaylists(() => latestWorkPlaylistsRead === run);
        latestWorkPlaylistsRead = run;
        return run;
    }

    async function readPendingWorkPlaylists(isLatest) {
        if (!root.prksSync || !root.prksSync.store) return [];
        let operations;
        try {
            operations = await root.prksSync.store.listOperations();
        } catch (_e) {
            return [];
        }
        /* The catalogue is read only when some pending membership actually
         * NAMES a playlist. A removal carries no title to look up, so a device
         * whose only pending change is "take this video out" must not pay for
         * a catalogue read it has no use for. */
        let catalogue = [];
        const names = Array.from(pendingWorkPlaylists(operations).values())
            .some(function (playlistId) { return !!playlistId; });
        if (names && typeof root.prksEffectivePlaylistCatalogue === 'function') {
            catalogue = await root.prksEffectivePlaylistCatalogue(operations) || [];
        }
        if (!isLatest()) return latestWorkPlaylistsRead;
        setPendingWorkPlaylists(operations, catalogue);
        return operations;
    }

    /** A pending membership applied to rows that name a Work's playlist. */
    function applyPendingWorkPlaylists(rows) {
        if (!Array.isArray(rows) || !rows.length || !pendingMemberships.size) return rows;
        let changed = false;
        const out = rows.map(function (row) {
            const patch = pendingMemberships.get(row && row.id);
            if (!patch) return row;
            if (row.playlist_id === patch.playlist_id &&
                row.playlist_title === patch.playlist_title) return row;
            changed = true;
            return Object.assign({}, row, patch);
        });
        return changed ? out : rows;
    }

    /* ---- bases ---- */

    function isPlaylistStateShape(value, playlistId) {
        if (!value || typeof value !== 'object') return false;
        if (playlistId != null && value.playlist_id !== playlistId) return false;
        if (!Number.isSafeInteger(value.order_revision) || value.order_revision < 0) return false;
        const fields = value.fields;
        if (!fields || typeof fields !== 'object') return false;
        for (let i = 0; i < FIELDS.length; i += 1) {
            const entry = fields[FIELDS[i]];
            if (!entry || typeof entry !== 'object') return false;
            if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) return false;
        }
        return true;
    }

    function isWorkPlaylistStateShape(value, workId) {
        if (!value || typeof value !== 'object') return false;
        if (workId != null && value.work_id !== workId) return false;
        return typeof value.playlist_id === 'string' &&
            Number.isSafeInteger(value.revision) && value.revision >= 0;
    }

    async function readPlaylistState(playlistId, options) {
        return root.prksOfflineReadEntity('playlist-state', playlistId,
            '/api/playlists/' + encodeURIComponent(playlistId) + '/sync-state',
            Object.assign({}, options || {},
                { validate: v => isPlaylistStateShape(v, playlistId) }));
    }

    async function readWorkPlaylistState(workId, options) {
        return root.prksOfflineReadEntity('work-playlist-state', workId,
            '/api/works/' + encodeURIComponent(workId) + '/playlist-state',
            Object.assign({}, options || {},
                { validate: v => isWorkPlaylistStateShape(v, workId) }));
    }

    function newPlaylistState(playlistId) {
        const fields = {};
        FIELDS.forEach(function (name) { fields[name] = { revision: 0 }; });
        return { playlist_id: playlistId, fields: fields, order_revision: 0 };
    }

    function observedPlaylistFields(playlist, state) {
        const fields = state && state.fields && typeof state.fields === 'object'
            ? state.fields : {};
        const base = {};
        FIELDS.forEach(function (name) {
            const entry = fields[name];
            const revision = entry && Number.isSafeInteger(entry.revision) && entry.revision >= 0
                ? entry.revision : 0;
            const raw = playlist ? playlist[name] : null;
            base[name] = { value: raw == null ? '' : String(raw), revision: revision };
        });
        return base;
    }

    /**
     * The ACKNOWLEDGED base a playlist edit is measured against.
     *
     * The same three concepts the Person editor keeps apart. Returns null when
     * the base is not knowable: guessing revision 0 for a playlist whose
     * revisions this device has never read would silently overwrite whatever
     * another device wrote.
     */
    async function acknowledgedPlaylistBase(playlistId, operations) {
        if (typeof playlistId !== 'string' || !playlistId) return null;
        const creating = pendingCreates(operations).find(op => op.entity_id === playlistId);
        if (creating) {
            return observedPlaylistFields(catalogRowFromOp(creating),
                newPlaylistState(playlistId));
        }
        let state = null;
        let stateSource = null;
        try {
            const result = await readPlaylistState(playlistId);
            state = result && result.value;
            stateSource = result && result.source;
        } catch (_e) { state = null; }
        if (!state) return stateSource === 'server' ? null : cachedEditBase(playlistId);
        /* Offline, two cached reads are not one snapshot: a revisions read can
         * reach the server while the record read does not, or refresh without
         * it, and pair newer revisions with older values. The base offline is
         * the pair this device last read together. */
        if (stateSource !== 'server') return cachedEditBase(playlistId);
        let playlist = null;
        try {
            const cached = await root.prksOfflineReadEntity('playlist', playlistId,
                '/api/playlists/' + encodeURIComponent(playlistId),
                /* A record read joined to an older flight would predate the
                 * revisions while still answering from the server. */
                { requestPolicy: { dedupe: false } });
            /* Values from the cache may be older than the revisions, so they form no base. */
            playlist = cached && cached.source === 'server' ? cached.value : null;
        } catch (_e) { playlist = null; }
        if (!playlist) return null;
        /* Revisions unchanged across the record read prove its values are at them. */
        let after = null;
        try {
            after = await readPlaylistState(playlistId, { requestPolicy: { dedupe: false } });
        } catch (_e) { after = null; }
        if (!after || after.source !== 'server' || !after.value || !after.value.fields) return null;
        const base = observedPlaylistFields(playlist, state);
        /* A field whose revision moved during the record read has no known pair. */
        for (const name of FIELDS) {
            const a = state.fields[name];
            const b = after.value.fields[name];
            if (!a || !b || a.revision !== b.revision) base[name] = null;
        }
        await cacheEditBase(playlistId, base);
        /* No order pair is kept here: Edit does not repaint the pane's order,
         * and a pair read now may hold another device's reorder the pane
         * never showed. The route keeps the pair it rendered
         * (`prksPreparePlaylistOrderBase`). */
        return base;
    }

    /* The kind under which an edit base read as one pair is kept for offline Edit. */
    const PLAYLIST_EDIT_BASE = 'playlist-edit-base';


    async function cachedEditBase(playlistId) {
        let held = null;
        try {
            held = typeof root.prksOfflinePeekEntity === 'function'
                ? await root.prksOfflinePeekEntity(PLAYLIST_EDIT_BASE, playlistId) : null;
        } catch (_e) { held = null; }
        if (!held || held.playlist_id !== playlistId || !held.fields || typeof held.fields !== 'object') return null;
        const base = {};
        for (const name of FIELDS) {
            const entry = held.fields[name];
            if (entry === null) { base[name] = null; continue; }
            if (!entry || typeof entry.value !== 'string' || !reconcileCore.isRevision(entry.revision)) return null;
            base[name] = { value: entry.value, revision: entry.revision };
            if (typeof entry.ackOp === 'string') base[name].ackOp = entry.ackOp;
        }
        return base;
    }

    async function cacheEditBase(playlistId, base) {
        if (typeof root.prksOfflineCacheEditBase !== 'function') return;
        const fields = {};
        for (const name of FIELDS) fields[name] = base[name] || null;
        try {
            await root.prksOfflineCacheEditBase(PLAYLIST_EDIT_BASE, playlistId, { fields: fields });
        } catch (_e) { /* the next online Edit writes it again */ }
    }

    /**
     * This device's newest unsent edit per field: the value an editor shows
     * and the revision that edit was measured against.
     */
    function pendingFieldBases(operations, playlistId) {
        const out = {};
        unsettled(operations, 'SET_PLAYLIST_FIELD', playlistId)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const field = op.payload && op.payload.field;
                if (!isSupportedField(field)) return;
                out[field] = {
                    value: String((op.payload && op.payload.value) || ''),
                    revision: op.base_revision,
                    pendingOp: op.op_id,
                };
            });
        return out;
    }

    /**
     * The base an edit session saves against, pinned when the editor opens:
     * each field's revision where the read holds what the form shows (see
     * `prksSyncReconcile.pinEditBase`). Null when the revisions cannot be read.
     */
    async function pinPlaylistEditBase(playlistId, shown, operations) {
        const read = await acknowledgedPlaylistBase(playlistId, operations);
        const pending = pendingFieldBases(operations, playlistId);
        /* The form shows a stored title and URL trimmed, and an empty title
         * as the default name. A stored value, pending or read, that the form
         * shows that way is compared as itself, so its raw text and revision
         * stay the base a replacement or cancellation is measured from. */
        if (!shown) return reconcileCore.pinEditBase(shown, read, pending);
        const compared = Object.assign({}, shown);
        /* A read that holds an unsent edit as the server stores it (stripped,
         * or the default title) has seen that edit applied, exactly as a read
         * that holds its text. */
        const owned = Object.assign({}, pending);
        Object.keys(pending).forEach(function (field) {
            const own = pending[field];
            const entry = read && read[field];
            if (!own || !entry || own.value === entry.value ||
                canonicalFieldValue(field, own.value) !== entry.value) return;
            owned[field] = Object.assign({}, own, { value: entry.value });
            if (field in compared && canonicalFieldValue(field, compared[field]) ===
                entry.value) compared[field] = entry.value;
        });
        ['title', 'original_url'].forEach(function (field) {
            if (!(field in shown)) return;
            const own = owned[field];
            const stored = own ? own.value : (read && read[field] ? read[field].value : null);
            if (typeof stored !== 'string') return;
            const displayed = String(shown[field] == null ? '' : shown[field]).trim();
            const trimmed = stored.trim();
            if (trimmed === displayed || (field === 'title' && trimmed === '' && displayed === DEFAULT_TITLE)) {
                compared[field] = stored;
            }
        });
        return reconcileCore.pinEditBase(compared, read, owned);
    }

    /**
     * A pinned base whose unsent edit has synced and left the queue: the form
     * shows that edit, and the read now holds it at the revision it produced,
     * so a further write is measured from there. Other fields are kept.
     */
    /* Only the snapshot entry the pinned edit's own ACK stamped vouches for the
     * revision beside it. The stamp stays only at that revision, and its text may
     * be the server's canonical form of the pending value. */
    async function settlePinnedPlaylistBase(playlistId, pinned, operations) {
        if (!pinned) return pinned;
        const open = pendingFieldBases(operations, playlistId);
        const settled = Object.keys(pinned).filter(function (field) {
            const entry = pinned[field];
            return entry && typeof entry.pending === 'string' &&
                (!open[field] || open[field].pendingOp !== entry.pendingOp);
        });
        if (!settled.length) return pinned;
        const read = await cachedEditBase(playlistId);
        const out = Object.assign({}, pinned);
        settled.forEach(function (field) {
            const now = read && read[field];
            if (now && typeof now.ackOp === 'string' && now.ackOp === pinned[field].pendingOp &&
                now.revision > pinned[field].revision) {
                out[field] = { value: pinned[field].pending, revision: now.revision };
            }
        });
        return out;
    }

    /* The kind under which an order read as one pair is kept for offline reordering. */
    const PLAYLIST_ORDER_BASE = 'playlist-order-base';

    const itemIds = playlist => playlist.items.map(item => String(item && item.id));
    const sameIds = (a, b) => a.length === b.length && a.every((id, index) => id === b[index]);

    async function cachedOrderBase(playlistId) {
        let held = null;
        try {
            held = typeof root.prksOfflinePeekEntity === 'function'
                ? await root.prksOfflinePeekEntity(PLAYLIST_ORDER_BASE, playlistId) : null;
        } catch (_e) { held = null; }
        if (!held || held.playlist_id !== playlistId || !Array.isArray(held.work_ids) ||
            !reconcileCore.isRevision(held.revision)) return null;
        return { work_ids: held.work_ids.map(String), revision: held.revision };
    }

    /* `since` is the coherence generation captured before the reads began. */
    async function cacheOrderBase(playlistId, base, since) {
        if (typeof root.prksOfflineCacheOrderBase !== 'function') return;
        try {
            await root.prksOfflineCacheOrderBase(playlistId, { work_ids: base.work_ids, revision: base.revision }, since);
        } catch (_e) { /* the next online reorder writes it again */ }
    }

    function orderBaseGeneration(playlistId) {
        try {
            return typeof root.prksOfflineEntityGeneration === 'function'
                ? root.prksOfflineEntityGeneration(PLAYLIST_ORDER_BASE, playlistId) : undefined;
        } catch (_e) { return undefined; }
    }

    /**
     * The ACKNOWLEDGED order an edit is measured against: `{work_ids, revision}`.
     *
     * A playlist created here and never sent has an empty order at revision 0,
     * which is genuinely known rather than guessed -- nothing else can have
     * written to an id no other device has seen.
     *
     * The order and its revision come from two reads, so they are a base
     * only when this device read them as one pair: online, the order revision
     * did not move across the record read. Offline it is the pair last read
     * that way, and only while the cached detail the page shows holds that
     * same order. A pair of separate cached reads could put a newer order
     * beside an older revision, or the reverse, and the drag would overwrite
     * an order the user never saw.
     *
     * `shown`, when given, is the order of the detail a page rendered: online,
     * a pair read after the render that holds another order is neither kept
     * nor returned, since the page does not show it.
     */
    async function acknowledgedPlaylistOrder(playlistId, operations, shown) {
        if (typeof playlistId !== 'string' || !playlistId) return null;
        const creating = pendingCreates(operations).find(op => op.entity_id === playlistId);
        if (creating) return { work_ids: [], revision: 0 };
        /* Before any read: a pair superseded while they run is not kept. */
        const since = orderBaseGeneration(playlistId);
        let state = null;
        let stateSource = null;
        try {
            const result = await readPlaylistState(playlistId);
            state = result && result.value;
            stateSource = result && result.source;
        } catch (_e) { state = null; }
        let playlist = null;
        let playlistSource = null;
        try {
            const cached = await root.prksOfflineReadEntity('playlist', playlistId,
                '/api/playlists/' + encodeURIComponent(playlistId),
                /* A record read joined to an older flight would predate the revision. */
                stateSource === 'server' ? { requestPolicy: { dedupe: false } } : {});
            playlist = cached && cached.value;
            playlistSource = cached && cached.source;
        } catch (_e) { playlist = null; }
        if (!playlist || !Array.isArray(playlist.items)) return null;
        if (stateSource !== 'server') {
            const held = await cachedOrderBase(playlistId);
            return held && sameIds(held.work_ids, itemIds(playlist)) ? held : null;
        }
        if (!state || playlistSource !== 'server') return null;
        let after = null;
        try {
            after = await readPlaylistState(playlistId, { requestPolicy: { dedupe: false } });
        } catch (_e) { after = null; }
        if (!after || after.source !== 'server' || !after.value ||
            after.value.order_revision !== state.order_revision) return null;
        const base = { work_ids: itemIds(playlist), revision: state.order_revision };
        if (Array.isArray(shown) && !sameIds(shown.map(String), base.work_ids)) return null;
        await cacheOrderBase(playlistId, base, since);
        return base;
    }

    /** The acknowledged playlist a Work is in: `{playlist_id, revision}` or null. */
    async function acknowledgedWorkPlaylist(workId) {
        try {
            const result = await readWorkPlaylistState(workId);
            const value = result && result.value;
            if (!value) return null;
            return { playlist_id: value.playlist_id, revision: value.revision };
        } catch (_e) { return null; }
    }

    /* ---- durable writers ---- */

    function sync() {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Playlist editing is not available.');
        return runtime;
    }

    async function createPlaylistDurably(fields) {
        const runtime = sync();
        const op = await runtime.store.createPlaylist(fields);
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    async function savePlaylistFieldsDurably(playlistId, changes, base, stillOwns) {
        const runtime = sync();
        const written = await runtime.store.savePlaylistFields(playlistId, changes, base, stillOwns);
        if (typeof runtime.changed === 'function') runtime.changed();
        return written;
    }

    async function setWorkPlaylistDurably(workId, playlistId, observed, localContext) {
        const runtime = sync();
        const op = await runtime.store.setWorkPlaylist(workId, playlistId, observed, localContext);
        /* Refresh the synchronous map HERE, not only at route hydration. A
         * video added from the playlist page has to name its playlist the
         * moment the user reaches it, and the surfaces that render one read the
         * map synchronously. */
        await refreshPendingWorkPlaylists();
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    async function reorderPlaylistItemsDurably(playlistId, workIds, observed) {
        const runtime = sync();
        const op = await runtime.store.reorderPlaylistItems(playlistId, workIds, observed);
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    async function deletePlaylistDurably(playlistId, label) {
        const runtime = sync();
        const op = await runtime.store.deletePlaylist(playlistId, label);
        await refreshPendingWorkPlaylists();
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    /* ---- sync handlers ---- */

    const createHandler = {
        isResult: function (data, op) {
            if (!data || data.playlist_id !== op.entity_id) return false;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean' &&
                !!data.playlist && data.playlist.id === data.playlist_id;
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileCreatedPlaylist(data, op),
    };

    const fieldHandler = {
        isResult: function (data, op) {
            if (!data || data.playlist_id !== op.entity_id) return false;
            if (data.field !== (op.payload && op.payload.field)) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' &&
                        Number.isSafeInteger(data.server_revision) &&
                        data.server_revision >= 0 && data.value_omitted === true;
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision) &&
                        (typeof data.current_value === 'string' ||
                            typeof data.current_preview === 'string');
                case 'ENTITY_NOT_FOUND':
                    return true;
                default: return false;
            }
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (Number.isSafeInteger(data.current_revision)) {
                out.current_revision = data.current_revision;
            }
            if (typeof data.current_value === 'string') out.current_value = data.current_value;
            if (typeof data.current_preview === 'string') {
                out.current_preview = data.current_preview;
                if (Number.isSafeInteger(data.current_bytes)) out.current_bytes = data.current_bytes;
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcilePlaylistField(data, op),
    };

    const workPlaylistHandler = {
        isResult: function (data, op) {
            if (!data || data.work_id !== op.entity_id) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' &&
                        typeof data.playlist_id === 'string' &&
                        typeof data.playlist_title === 'string' &&
                        Number.isSafeInteger(data.server_revision);
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision) &&
                        typeof data.current_value === 'string';
                case 'ENTITY_NOT_FOUND': case 'PLAYLIST_NOT_FOUND':
                    return true;
                default: return false;
            }
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (Number.isSafeInteger(data.current_revision)) {
                out.current_revision = data.current_revision;
            }
            if (typeof data.current_value === 'string') out.current_value = data.current_value;
            if (typeof data.requested_value === 'string') {
                out.requested_value = data.requested_value;
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileWorkPlaylist(data, op),
    };

    /** A Work page's held Work after its Playlist membership is acknowledged. */
    async function applyWorkPlaylistEntityAck(ctx, ack, op) {
        const refresh = root.prksRefreshOwnedWorkPlaylist;
        const plan = await root.prksApplyWorkPlacementAck(ctx, ack, op, {
            part: 'playlist', stateKind: 'work-playlist-state', isState: isWorkPlaylistStateShape, refresh,
            refreshPending: refreshPendingWorkPlaylists, applyPending: applyPendingWorkPlaylists,
        });
        /* The page already names this Playlist. Only now can the server tell the Work's place in it. */
        if (plan === 'unchanged' && typeof refresh === 'function') refresh(ctx, ctx.getEntity('work'));
    }

    const orderHandler = {
        isResult: function (data, op) {
            if (!data || data.playlist_id !== op.entity_id) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' &&
                        Number.isSafeInteger(data.server_revision) &&
                        (data.work_ids === undefined || Array.isArray(data.work_ids));
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision);
                case 'ENTITY_NOT_FOUND':
                    return true;
                default: return false;
            }
        },
        terminal: function (data) {
            /* Counts, never the two orders: a long playlist's ids would not fit
             * the durable result bound, and the resolution UI re-reads the
             * playlist to show what the server has. */
            const out = { code: data.code };
            if (Number.isSafeInteger(data.current_revision)) {
                out.current_revision = data.current_revision;
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcilePlaylistOrder(data, op),
    };

    /* A new Work that names this Playlist goes first: the deletion would make
     * the server refuse it. One that can no longer be sent holds nothing. */
    function playlistDeleteReadyToSend(deletion, byId) {
        for (const other of byId.values()) {
            if (other.operation === 'CREATE_WORK' && other.payload &&
                other.payload.playlist_id === deletion.entity_id &&
                reconcileCore.canStillSend(other, byId)) return false;
        }
        return true;
    }

    const deleteHandler = {
        readyToSend: playlistDeleteReadyToSend,
        isResult: function (data, op) {
            if (!data || data.playlist_id !== op.entity_id) return false;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean';
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileDeletedPlaylist(data, op),
    };

    Object.assign(root, {
        PRKS_PLAYLIST_FIELDS: FIELDS,
        PRKS_PLAYLIST_FIELD_LABELS: LABEL_TEXT,
        prksIsSupportedPlaylistField: isSupportedField,
        prksCanonicalPlaylistFieldValue: canonicalFieldValue,
        prksPlaylistRowFromOp: catalogRowFromOp,
        prksPendingPlaylistCreates: pendingCreates,
        prksPendingPlaylistDeletions: pendingDeletions,
        prksPendingWorkPlaylists: pendingWorkPlaylists,
        prksPendingPlaylistOrders: pendingOrders,
        prksApplyPlaylistOrder: applyOrder,
        prksPutPlaylistItemBack: putBack,
        prksEffectivePlaylists: effectivePlaylists,
        prksEffectivePlaylistDetail: effectivePlaylistDetail,
        prksEffectiveWorkPlaylist: effectiveWorkPlaylist,
        prksSetPendingWorkPlaylists: setPendingWorkPlaylists,
        prksRefreshPendingWorkPlaylists: refreshPendingWorkPlaylists,
        prksApplyPendingWorkPlaylists: applyPendingWorkPlaylists,
        prksApplyWorkPlaylistEntityAck: applyWorkPlaylistEntityAck,
        prksIsPlaylistStateShape: isPlaylistStateShape,
        prksIsWorkPlaylistStateShape: isWorkPlaylistStateShape,
        prksReadPlaylistState: readPlaylistState,
        prksReadWorkPlaylistState: readWorkPlaylistState,
        prksNewPlaylistState: newPlaylistState,
        prksObservedPlaylistFields: observedPlaylistFields,
        prksAcknowledgedPlaylistBase: acknowledgedPlaylistBase,
        prksPinPlaylistEditBase: pinPlaylistEditBase,
        prksSettlePinnedPlaylistBase: settlePinnedPlaylistBase,
        prksAcknowledgedPlaylistOrder: acknowledgedPlaylistOrder,
        prksAcknowledgedWorkPlaylist: acknowledgedWorkPlaylist,
        prksCreatePlaylistDurably: createPlaylistDurably,
        prksSavePlaylistFieldsDurably: savePlaylistFieldsDurably,
        prksSetWorkPlaylistDurably: setWorkPlaylistDurably,
        prksReorderPlaylistItemsDurably: reorderPlaylistItemsDurably,
        prksDeletePlaylistDurably: deletePlaylistDurably,
        prksPlaylistCreateSyncHandler: createHandler,
        prksPlaylistFieldSyncHandler: fieldHandler,
        prksWorkPlaylistSyncHandler: workPlaylistHandler,
        prksPlaylistOrderSyncHandler: orderHandler,
        prksPlaylistDeleteSyncHandler: deleteHandler,
    });
})(typeof window === 'undefined' ? globalThis : window);
