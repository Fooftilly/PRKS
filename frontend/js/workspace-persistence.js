/**
 * Workspace logical-state persistence: the autosaved layout and the named
 * workspaces, both in the stored model of `frontend-app/src/workspace/persisted.ts`.
 * Serializes the existing workspace state machine to localStorage; it is not
 * itself part of that state machine.
 *
 * Storage is last-writer-wins on this browser profile. No storage-event sync,
 * BroadcastChannel, or server-side workspace copy.
 *
 * Other workspace modules must not call localStorage themselves.
 */
(function (root) {
    'use strict';

    const STORAGE_KEY = 'prks.workspace.v1';
    const NAMED_KEY_PREFIX = 'prks.workspace.named.v1:';
    const PENDING_KEY_PREFIX = 'prks.workspace.pending.v1:';
    const ACTIVE_KEY = 'prks.workspace.active.v1';
    const DEBOUNCE_MS = 200;

    function loadWorkspaceModel() {
        if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
            return require('./workspace-model.js');
        }
        if (!root.prksWorkspaceModel) throw new Error('PRKS workspace model is not loaded');
        return root.prksWorkspaceModel;
    }

    const model = loadWorkspaceModel();

    let pendingState = null;
    let debounceTimer = null;
    /* The autosave text this page last wrote or restored. */
    let lastWritten = '';
    /* The text of the layout this page last persisted or restored; it differs from `lastWritten` while an autosave write fails. */
    let lastSeen = '';
    let pagehideBound = false;
    let linkLoaded = false;
    /* The workspace the open layout autosaves into: `{ id, archives, at }`, `at` being the attempt time of the layout beside it. */
    let link = null;
    /* The newest layout of this page that its linked workspace could not receive: `{ id, archives, at, layout }`. */
    let owed = null;
    /* The link a switch unlinked, so a refused switch can return to it while it still holds. */
    let setAside = null;
    /* The stored link value this page wrote last; another value was written by another page. */
    let linkWritten = null;
    const namedListeners = new Set();

    function warnPersist(code) {
        try {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                console.warn('PRKS workspace persistence: ' + code);
            }
        } catch (_e) {}
    }

    function getStorage() {
        try {
            const ls = root.localStorage;
            if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') return ls;
        } catch (_e) {
            return null;
        }
        return null;
    }

    function clampRatio(value, fallback) {
        const n = Number(value);
        if (!Number.isFinite(n)) return fallback;
        if (n < 0) return 0;
        if (n > 1) return 1;
        return n;
    }

    function routeName(hash) {
        if (typeof root.prksParseRoute !== 'function') return null;
        try {
            const parsed = root.prksParseRoute(hash);
            return parsed && parsed.name ? parsed.name : null;
        } catch (_e) {
            return null;
        }
    }

    function routeIsKnown(hash) {
        const name = routeName(hash);
        if (name == null) return true;
        return name !== 'unknown';
    }

    function routeSupportsTile(hash) {
        if (typeof root.prksRouteSupportsTile === 'function') {
            try {
                return !!root.prksRouteSupportsTile(hash);
            } catch (_e) {
                return false;
            }
        }
        return true;
    }

    const ROUTE_CHECKS = { routeKnown: routeIsKnown, routeSupportsTile: routeSupportsTile };

    function prksSerializeWorkspaceSnapshot(state) {
        return model.serializePersistedWorkspace(state);
    }

    function prksValidateWorkspaceSnapshot(raw) {
        try {
            const result = model.parsePersistedWorkspace(raw, ROUTE_CHECKS);
            return result.ok ? result.value : null;
        } catch (_e) {
            return null;
        }
    }

    function prksRehydrateWorkspaceTree(node) {
        if (node == null) return null;
        if (node.type === 'leaf') {
            if (typeof root.makeLeaf === 'function') return root.makeLeaf(node.tabId);
            return { type: 'leaf', tabId: String(node.tabId) };
        }
        if (node.type !== 'split') return null;
        const first = prksRehydrateWorkspaceTree(node.first);
        const second = prksRehydrateWorkspaceTree(node.second);
        if (!first || !second) return null;
        if (typeof root.makeSplit === 'function') {
            return root.makeSplit(node.axis, first, second, node.ratio);
        }
        return {
            type: 'split',
            id: 'split-restored',
            axis: node.axis === 'top-bottom' ? 'top-bottom' : 'left-right',
            ratio: clampRatio(node.ratio, 0.5),
            first: first,
            second: second,
        };
    }

    function discardCorrupt(store) {
        if (!store || typeof store.removeItem !== 'function') return;
        try {
            store.removeItem(STORAGE_KEY);
        } catch (_e) {}
    }

    function readJson(store, key) {
        try {
            const text = store.getItem(key);
            return text ? JSON.parse(text) : null;
        } catch (_e) {
            return null;
        }
    }

    /** The stored link holds only beside the autosave it was written with; another page or a fallback breaks it. */
    function layoutTag(text) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return text.length + ':' + (hash >>> 0).toString(16);
    }

    /* A damaged value counts as present: it keeps its links but is never overwritten. */
    function namedState(store, id) {
        const key = namedKey(id);
        const record = readNamedRaw(store, key);
        if (record) return record.archived ? 'ended' : record;
        try {
            return store.getItem(key) == null ? 'ended' : 'damaged';
        } catch (_e) {
            return 'damaged';
        }
    }

    function generationOf(record) {
        return record.archives || 0;
    }

    /** True while a link made under archive count `archives` still applies. */
    function sameGeneration(state, archives) {
        return state === 'damaged' || (typeof state === 'object' && generationOf(state) === archives);
    }

    /**
     * Attempts `{ at, layout }` are totally ordered: by attempt time, then by layout. Pages that could not see each
     * other's attempt may pick the same time; every page then agrees which of the two is newer.
     */
    function newer(a, b) {
        if (a.at !== b.at) return a.at > b.at;
        return layoutShape(a.layout) > layoutShape(b.layout);
    }

    /** Obligations of one workspace: a later archive count wins, then the newer attempt. */
    function supersedes(a, b) {
        if (a.archives !== b.archives) return a.archives > b.archives;
        return newer(a, b);
    }

    function held(record) {
        return { at: record.savedAt, layout: record.workspace };
    }

    /**
     * A record's `savedAt` is the attempt time of the layout it holds. A new attempt is later than every attempt
     * stored, owed or vouched for, so the order does not depend on the clock advancing.
     */
    function nextAt(store, record) {
        let at = Math.max(Date.now(), record.savedAt + 1);
        [owed && owed.id === record.id ? owed : null, readPending(store, record.id), linkHint(store, record.id)].forEach(function (o) {
            if (o) at = Math.max(at, o.at + 1);
        });
        return at;
    }

    /** The record that obligation `o` may still be written into: same archive count, holding an older layout. */
    function owedRecord(store, o) {
        const state = namedState(store, o.id);
        return owedBy(state, o) ? state : null;
    }

    function owedBy(state, o) {
        return typeof state === 'object' && generationOf(state) === o.archives && newer(o, held(state));
    }

    function writeLayout(store, record, layout, at, archived, archives) {
        return writeNamed(store, model.makeNamedWorkspace(record.id, record.name, layout, at, archived, archives));
    }

    function pendingKey(id) {
        return PENDING_KEY_PREFIX + id;
    }

    function readPending(store, id) {
        const raw = readJson(store, pendingKey(id));
        if (!raw || raw.version !== 1 || raw.id !== id) return null;
        if (!Number.isSafeInteger(raw.archives) || raw.archives < 0 || !Number.isSafeInteger(raw.at)) return null;
        const layout = prksValidateWorkspaceSnapshot(raw.workspace);
        return layout ? { id: id, archives: raw.archives, at: raw.at, layout: layout } : null;
    }

    /** Stores obligation `o` unless a newer one for the same workspace is stored. */
    function storePending(store, o) {
        const stored = readPending(store, o.id);
        if (stored && !supersedes(o, stored)) return;
        try {
            store.setItem(pendingKey(o.id), JSON.stringify({ version: 1, id: o.id, archives: o.archives, at: o.at, workspace: o.layout }));
        } catch (_e) {
            warnPersist('pending_write_failed');
        }
    }

    /** Removes the stored obligation of `id` unless it is newer than attempt `done`; with no attempt, removes any. */
    function dropPending(store, id, done) {
        const stored = readPending(store, id);
        try {
            if (stored ? !done || !supersedes(stored, done) : store.getItem(pendingKey(id)) != null) store.removeItem(pendingKey(id));
        } catch (_e) {}
    }

    /** Removes the stored obligation of `id` that record `state` does not owe; one stored since then stays. */
    function dropUnowed(store, id, state) {
        const left = readPending(store, id);
        if (left && owedBy(state, left)) return;
        try {
            const now = readPending(store, id);
            if (left ? now && !supersedes(now, left) : !now && store.getItem(pendingKey(id)) != null) store.removeItem(pendingKey(id));
        } catch (_e) {}
    }

    /** This page drops its obligation once attempt `done` is written and is not older than it. */
    function owedDone(id, done) {
        if (owed && owed.id === id && !newer(owed, done)) owed = null;
    }

    /** The autosave layout the stored link vouches for, as an attempt owed to its workspace. */
    function linkHint(store, id) {
        const value = readJson(store, ACTIVE_KEY);
        if (!value || typeof value !== 'object' || value.id !== id || !Number.isSafeInteger(value.at) || value.at <= 0) return null;
        const archives = value.archives === undefined ? 0 : value.archives;
        if (!Number.isSafeInteger(archives) || archives < 0) return null;
        let text = null;
        try {
            text = store.getItem(STORAGE_KEY);
        } catch (_e) {
            return null;
        }
        if (!text || value.layout !== layoutTag(text)) return null;
        const layout = parseLayout(text);
        return layout ? { id: id, archives: archives, at: value.at, layout: layout } : null;
    }

    function parseLayout(text) {
        try {
            return prksValidateWorkspaceSnapshot(JSON.parse(text));
        } catch (_e) {
            return null;
        }
    }

    /**
     * The newest layout still owed to workspace `id`: by this page, by a stored obligation, or by the autosave
     * the stored link vouches for, which outlives a page whose obligation could not be stored.
     * All candidates are judged against one read of the record, `state` when given.
     */
    function newestObligation(store, id, state) {
        const record = state === undefined ? namedState(store, id) : state;
        let best = null;
        [owed && owed.id === id ? owed : null, readPending(store, id), linkHint(store, id)].forEach(function (o) {
            if (o && owedBy(record, o) && (!best || newer(o, best))) best = o;
        });
        return best;
    }

    /** Writes the newest layout owed to workspace `id`. False when a layout is still owed to it. */
    function settle(store, id) {
        const state = namedState(store, id);
        /* A damaged record keeps what is owed to it until it reads again. */
        if (state === 'damaged') return true;
        const o = newestObligation(store, id, state);
        if (!o) {
            if (owed && owed.id === id) owed = null;
            dropUnowed(store, id, state);
            return true;
        }
        /* Another page may write or damage the record meanwhile: decide on one fresh read. */
        const now = namedState(store, id);
        if (now === 'damaged') return true;
        if (owedBy(now, o) && !writeLayout(store, now, o.layout, o.at, false, o.archives).ok) return false;
        owedDone(id, o);
        dropPending(store, id, o);
        return true;
    }

    /**
     * Saves `layout`, the open layout, into the linked workspace; a failed write leaves it owed.
     * Opening a workspace adopts its record: another page's stored change is not superseded by it.
     */
    function saveLayout(store, layout, opening) {
        const state = namedState(store, link.id);
        if (typeof state !== 'object') {
            /* A damaged record cannot take the change, so a reload must not link it. */
            link.at = 0;
            /* The change waits for the record to read again, as any change the record could not take. */
            if (state === 'damaged' && !(owed && owed.id === link.id && sameLayout(owed.layout, layout))) {
                owed = { id: link.id, archives: link.archives, at: nextAt(store, { id: link.id, savedAt: 0 }), layout: layout };
                storePending(store, owed);
            }
            return;
        }
        if (sameLayout(state.workspace, layout) && !(opening ? owed : newestObligation(store, link.id, state))) {
            link.at = state.savedAt;
            return;
        }
        const at = nextAt(store, state);
        link.at = at;
        if (writeLayout(store, state, layout, at, false, link.archives).ok) {
            owedDone(link.id, { at: at, layout: layout });
            dropPending(store, link.id, { archives: link.archives, at: at, layout: layout });
            return;
        }
        owed = { id: link.id, archives: link.archives, at: at, layout: layout };
        storePending(store, owed);
    }

    function linkText() {
        const value = { id: link.id, layout: layoutTag(lastWritten) };
        if (link.archives) value.archives = link.archives;
        if (link.at !== undefined) value.at = link.at;
        return JSON.stringify(value);
    }

    /**
     * Stores the change the shared autosave and link vouch for as its workspace's own obligation, before that pair
     * is replaced. False when the change could not be stored: the pair must then stay.
     */
    function keepHint(store) {
        const value = readJson(store, ACTIVE_KEY);
        if (!value || typeof value !== 'object' || !model.isNamedWorkspaceId(value.id)) return true;
        const hint = linkHint(store, value.id);
        if (!hint || !(owedRecord(store, hint) || namedState(store, hint.id) === 'damaged')) return true;
        if (owed && owed.id === hint.id && !supersedes(hint, owed)) return true;
        storePending(store, hint);
        const stored = readPending(store, hint.id);
        return !!stored && !supersedes(hint, stored);
    }

    function publishLink(store) {
        const text = linkText();
        if (!keepHint(store)) {
            warnPersist('active_write_failed');
            return;
        }
        try {
            store.setItem(ACTIVE_KEY, text);
            linkWritten = text;
        } catch (_e) {
            warnPersist('active_write_failed');
        }
    }

    /** Stores the link beside this page's layout, restoring that layout when another page replaced it. */
    function publishLinkBeside(store) {
        if (!link || lastSeen !== lastWritten) return;
        try {
            if (lastWritten && store.getItem(STORAGE_KEY) !== lastWritten) {
                if (!keepHint(store)) return;
                store.setItem(STORAGE_KEY, lastWritten);
            }
        } catch (_e) {
            return;
        }
        publishLink(store);
    }

    /* Removes only this page's stored link: another page's link, or a newer attempt on the same layout, vouches for its own. */
    function dropOwnLink(store, l) {
        const value = readJson(store, ACTIVE_KEY);
        if (!value || value.id !== l.id || (value.archives || 0) !== l.archives || value.layout !== layoutTag(lastWritten)) return;
        if (Number.isSafeInteger(value.at) && value.at > (l.at || 0)) return;
        if (!keepHint(store)) return;
        try {
            store.removeItem(ACTIVE_KEY);
        } catch (_e) {}
    }

    /** `autosave` must be the exact text this page restored, never a second read that another page may have changed. */
    function restoreLink(store, autosave) {
        link = null;
        owed = null;
        const value = readJson(store, ACTIVE_KEY);
        if (!autosave || !value || typeof value !== 'object' || !model.isNamedWorkspaceId(value.id)) return;
        if (value.layout !== layoutTag(autosave)) return;
        const archives = value.archives === undefined ? 0 : value.archives;
        const at = value.at;
        if (!Number.isSafeInteger(archives) || archives < 0 || (at !== undefined && !Number.isSafeInteger(at))) return;
        const state = namedState(store, value.id);
        if (!sameGeneration(state, archives) || at === 0) return;
        if (typeof state !== 'object' || at === undefined) {
            link = { id: value.id, archives: archives, at: typeof state === 'object' ? state.savedAt : at };
            return;
        }
        const layout = parseLayout(autosave);
        if (!layout) return;
        const restored = { at: at, layout: layout };
        /* The workspace holds a newer layout than the one restored beside this link. */
        if (newer(held(state), restored)) return;
        link = { id: value.id, archives: archives, at: at };
        if (newer(restored, held(state))) owed = { id: value.id, archives: archives, at: at, layout: layout };
    }

    function prksLoadWorkspaceSnapshot() {
        linkLoaded = true;
        link = null;
        owed = null;
        const loaded = loadSnapshot();
        const store = getStorage();
        if (loaded && store) {
            restoreLink(store, lastWritten);
        } else if (store) {
            try {
                store.removeItem(ACTIVE_KEY);
            } catch (_e) {}
        }
        return loaded;
    }

    function loadSnapshot() {
        const store = getStorage();
        if (!store) return null;
        let rawText = null;
        try {
            rawText = store.getItem(STORAGE_KEY);
        } catch (_e) {
            warnPersist('unavailable');
            return null;
        }
        if (rawText == null || rawText === '') return null;
        let parsed = null;
        try {
            parsed = JSON.parse(rawText);
        } catch (_e) {
            discardCorrupt(store);
            warnPersist('invalid_json');
            return null;
        }
        const valid = prksValidateWorkspaceSnapshot(parsed);
        if (!valid) {
            discardCorrupt(store);
            warnPersist('rejected');
            return null;
        }
        lastWritten = rawText;
        lastSeen = rawText;
        return valid;
    }

    function writeSnapshot(state) {
        const store = getStorage();
        if (!store) {
            warnPersist('unavailable');
            return;
        }
        let snapshot = null;
        try {
            snapshot = prksSerializeWorkspaceSnapshot(state);
        } catch (_e) {
            warnPersist('serialize_failed');
            return;
        }
        if (!snapshot) return;
        const valid = prksValidateWorkspaceSnapshot(snapshot);
        if (!valid) {
            /* The live in-memory workspace reached a state persistence cannot represent (e.g. a
             * tab parked on an unknown route via the router's "Section In Development"
             * fallback). A previously-written good snapshot must never be left behind looking
             * authoritative for a workspace that no longer exists in memory, so invalidate it
             * rather than silently keeping it. This never touches the running app's in-memory
             * workspace; persistence resumes normally the next time a persistable snapshot is
             * scheduled (it is not globally disabled). */
            try {
                if (keepHint(store)) {
                    store.removeItem(STORAGE_KEY);
                    store.removeItem(ACTIVE_KEY);
                }
            } catch (_e) {}
            lastWritten = '';
            lastSeen = '';
            warnPersist('live_rejected');
            return;
        }
        let text = '';
        try {
            text = JSON.stringify(valid);
        } catch (_e) {
            warnPersist('serialize_failed');
            return;
        }
        if (!text) return;
        const linked = currentLink();
        const changed = text !== lastSeen;
        if (!changed) {
            retryOwed(store);
            if (text === lastWritten) {
                republishLink(store, text);
                return;
            }
        } else {
            lastSeen = text;
            /* The workspace is saved before the autosave: a link must never vouch for a layout older than its workspace. */
            if (linked) saveLayout(store, valid);
        }
        try {
            if (!keepHint(store)) throw new Error('hint not kept');
            store.setItem(STORAGE_KEY, text);
            lastWritten = text;
        } catch (_e) {
            if (changed) warnPersist('write_failed');
            return;
        }
        if (link) publishLink(store);
    }

    /* A link write that failed is retried only while the autosave is still this page's: another page's newer one stays. */
    function republishLink(store, text) {
        let shared = null;
        try {
            shared = store.getItem(STORAGE_KEY);
        } catch (_e) {}
        if (shared !== text || !link) return;
        let value = null;
        try {
            value = store.getItem(ACTIVE_KEY);
        } catch (_e) {
            return;
        }
        if (value === linkText()) return;
        const parsed = readJson(store, ACTIVE_KEY);
        if (value !== linkWritten && parsed && parsed.layout === layoutTag(text)) return;
        publishLink(store);
    }

    /** A change a damaged or unwritable record cannot take yet is stored so it outlives this page. */
    function retryOwed(store) {
        if (owed) settle(store, owed.id);
        if (owed) storePending(store, owed);
    }

    /** The layout without its tab ids: opening a workspace gives its tabs fresh runtime ids. */
    function layoutShape(layout) {
        const index = Object.create(null);
        layout.tabs.forEach(function (tab, i) {
            index[tab.id] = i;
        });
        function tree(node) {
            if (!node) return null;
            if (node.type === 'leaf') return Object.assign({}, node, { tabId: index[node.tabId] });
            return Object.assign({}, node, { first: tree(node.first), second: tree(node.second) });
        }
        return JSON.stringify(Object.assign({}, layout, {
            tabs: layout.tabs.map(function (tab) {
                return Object.assign({}, tab, { id: null });
            }),
            mainTabId: index[layout.mainTabId],
            focusedTabId: layout.focusedTabId == null ? layout.focusedTabId : index[layout.focusedTabId],
            secondaryTree: tree(layout.secondaryTree),
        }));
    }

    function sameLayout(a, b) {
        return layoutShape(a) === layoutShape(b);
    }

    function clearTimer() {
        if (debounceTimer == null) return;
        try {
            if (typeof root.clearTimeout === 'function') root.clearTimeout(debounceTimer);
            else clearTimeout(debounceTimer);
        } catch (_e) {}
        debounceTimer = null;
    }

    function prksScheduleWorkspacePersistence(state) {
        pendingState = state;
        clearTimer();
        const delay = DEBOUNCE_MS;
        try {
            const setter = typeof root.setTimeout === 'function' ? root.setTimeout : setTimeout;
            debounceTimer = setter(function () {
                debounceTimer = null;
                const next = pendingState;
                pendingState = null;
                if (next) writeSnapshot(next);
            }, delay);
        } catch (_e) {
            const next = pendingState;
            pendingState = null;
            if (next) writeSnapshot(next);
        }
    }

    /** Writes pending changes; with none, retries a layout the linked workspace could not receive. */
    function prksFlushWorkspacePersistence() {
        clearTimer();
        const next = pendingState;
        pendingState = null;
        if (next) {
            writeSnapshot(next);
            return;
        }
        const store = getStorage();
        if (store) retryOwed(store);
    }

    function prksClearWorkspaceSnapshot() {
        pendingState = null;
        lastWritten = '';
        lastSeen = '';
        linkLoaded = false;
        link = null;
        owed = null;
        setAside = null;
        linkWritten = null;
        clearTimer();
        const store = getStorage();
        if (!store || !keepHint(store)) return;
        try {
            store.removeItem(STORAGE_KEY);
            store.removeItem(ACTIVE_KEY);
        } catch (_e) {}
    }

    function namedKey(id) {
        return NAMED_KEY_PREFIX + id;
    }

    /* A stored value that does not parse is left in place: it is never listed and never overwritten. */
    function readNamedRaw(store, key) {
        let text = null;
        try {
            text = store.getItem(key);
        } catch (_e) {
            return null;
        }
        if (!text) return null;
        let raw = null;
        try {
            raw = JSON.parse(text);
        } catch (_e) {
            return null;
        }
        try {
            const result = model.parseNamedWorkspace(raw, ROUTE_CHECKS);
            /* A record stored under another id's key would write over that id. */
            return result.ok && namedKey(result.value.id) === key ? result.value : null;
        } catch (_e) {
            return null;
        }
    }

    function namedKeys(store) {
        const keys = [];
        try {
            for (let i = 0; i < store.length; i++) {
                const key = store.key(i);
                if (typeof key === 'string' && key.indexOf(NAMED_KEY_PREFIX) === 0) keys.push(key);
            }
        } catch (_e) {}
        return keys;
    }

    function namedRecords(store) {
        const out = [];
        const keys = namedKeys(store);
        for (let i = 0; i < keys.length; i++) {
            const record = readNamedRaw(store, keys[i]);
            if (record) out.push(record);
        }
        out.sort(function (a, b) {
            const byName = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
            return byName || a.savedAt - b.savedAt;
        });
        return out;
    }

    function summary(record) {
        return {
            id: record.id,
            name: record.name,
            savedAt: record.savedAt,
            tabCount: record.workspace.tabs.length,
            archived: !!record.archived,
            active: record.id === prksActiveNamedWorkspaceId(),
        };
    }

    /** The link, after ending it when its workspace was archived or deleted since. */
    function currentLink() {
        const store = getStorage();
        if (!linkLoaded) {
            linkLoaded = true;
            let autosave = null;
            try {
                autosave = store ? store.getItem(STORAGE_KEY) : null;
            } catch (_e) {}
            if (store) restoreLink(store, autosave);
        }
        if (link && store && !sameGeneration(namedState(store, link.id), link.archives)) setActive(store, null);
        return link;
    }

    function prksActiveNamedWorkspaceId() {
        const current = currentLink();
        return current ? current.id : null;
    }

    /** True when this page's autosave holds the layout `record` holds. */
    function holdsWritten(record) {
        try {
            const written = lastWritten ? prksValidateWorkspaceSnapshot(JSON.parse(lastWritten)) : null;
            return !!written && sameLayout(record.workspace, written);
        } catch (_e) {
            return false;
        }
    }

    /**
     * `aside` is the link a refused switch returns to, with the attempt time of its layout.
     * `live` is the layout a switch commits, saved into the workspace when it differs.
     * A link's attempt time is 0 while this page's layout is not one the workspace holds, so a reload never links that layout.
     */
    function setActive(store, id, aside, live) {
        const next = id && model.isNamedWorkspaceId(id) ? id : null;
        linkLoaded = true;
        if (link && next === link.id && sameGeneration(namedState(store, next), link.archives)) return;
        const outgoing = link;
        link = null;
        if (next) {
            const state = namedState(store, next);
            if (state === 'damaged') link = { id: next, archives: aside ? aside.archives : 0, at: aside ? aside.at : 0 };
            else if (state !== 'ended') link = { id: next, archives: generationOf(state), at: aside ? aside.at : holdsWritten(state) ? state.savedAt : 0 };
        }
        if (owed && !(link && owed.id === link.id)) owed = null;
        if (outgoing && !(link && outgoing.id === link.id && outgoing.archives === link.archives)) dropOwnLink(store, outgoing);
        if (link && live) saveLayout(store, live, true);
        publishLinkBeside(store);
        notifyNamed();
    }

    /** False while the linked workspace lacks the open layout and only this page holds it. */
    function syncActive() {
        prksFlushWorkspacePersistence();
        if (!currentLink() || !owed) return true;
        /* A damaged record may never read again: its stored obligation outlives the page, which may leave. */
        const store = getStorage();
        const stored = store && readPending(store, owed.id);
        return !!stored && namedState(store, owed.id) === 'damaged' && !supersedes(owed, stored);
    }

    function liveLayout() {
        if (typeof root.prksWorkspaceSnapshot !== 'function') return null;
        try {
            return prksValidateWorkspaceSnapshot(prksSerializeWorkspaceSnapshot(root.prksWorkspaceSnapshot()));
        } catch (_e) {
            return null;
        }
    }

    /** A cancelled switch relinks only the link it set aside, and only while that one still holds. */
    function takeAside(store, id) {
        const aside = setAside;
        setAside = null;
        return id && aside && aside.id === id && sameGeneration(namedState(store, id), aside.archives) ? aside : null;
    }

    /**
     * Links the open layout to a named workspace, or to none with `null`.
     * Changes still pending go to the previous link first. False, with the link unchanged,
     * while the previous workspace is owed a layout this page could not save into it.
     * With `options.restore`, relinks only the workspace a switch set aside, while it still holds.
     */
    function prksSetActiveNamedWorkspace(id, options) {
        const store = getStorage();
        if (!store) return false;
        if (!syncActive() && id !== (link && link.id)) return false;
        let aside = null;
        if (options && options.restore) {
            aside = takeAside(store, id);
            id = aside ? aside.id : null;
        } else if (id) {
            setAside = null;
        } else if (link) {
            const left = liveLayout();
            setAside = { id: link.id, archives: link.archives, at: link.at, shape: left ? layoutShape(left) : null };
        }
        /* A switch links its workspace as the layout commits, before that layout is written. */
        const live = id && !link ? liveLayout() : null;
        if (live) writeSnapshot(live);
        /* A refused switch saves into the workspace it returns to only what changed while it was unlinked. */
        setActive(store, id, aside, aside && !(live && aside.shape && layoutShape(live) !== aside.shape) ? null : live);
        return true;
    }

    function notifyNamed() {
        namedListeners.forEach(function (listener) {
            try {
                listener();
            } catch (_e) {}
        });
    }

    function nameTaken(store, name, exceptId) {
        const folded = name.toLocaleLowerCase();
        return namedRecords(store).some(function (record) {
            return record.id !== exceptId && record.name.toLocaleLowerCase() === folded;
        });
    }

    function newNamedId(store) {
        for (let attempt = 0; attempt < 8; attempt++) {
            let id = 'ws-';
            try {
                const bytes = new Uint8Array(8);
                root.crypto.getRandomValues(bytes);
                for (let i = 0; i < bytes.length; i++) id += (bytes[i] % 36).toString(36);
            } catch (_e) {
                id += Math.random().toString(36).slice(2, 10).padEnd(8, '0');
            }
            let exists = true;
            try {
                exists = store.getItem(namedKey(id)) != null;
            } catch (_e) {}
            if (!exists) return id;
        }
        return null;
    }

    function writeNamed(store, record) {
        if (!model.parseNamedWorkspace(record, ROUTE_CHECKS).ok) return { ok: false, error: 'not_persistable' };
        try {
            store.setItem(namedKey(record.id), JSON.stringify(record));
        } catch (_e) {
            warnPersist('named_write_failed');
            return { ok: false, error: 'write_failed' };
        }
        notifyNamed();
        return { ok: true, workspace: summary(record) };
    }

    function namedStoreOr(error) {
        const store = getStorage();
        return store ? { store: store } : { error: { ok: false, error: error || 'unavailable' } };
    }

    function prksListNamedWorkspaces() {
        const store = getStorage();
        return store ? namedRecords(store).map(summary) : [];
    }

    function prksReadNamedWorkspace(id) {
        const store = getStorage();
        if (!store || !model.isNamedWorkspaceId(id)) return null;
        return readNamedRaw(store, namedKey(id));
    }

    /** Writes a layout still owed to workspace `id` before it is opened. False when it could not be written. */
    function prksSettleNamedWorkspace(id) {
        const store = getStorage();
        if (!store || !model.isNamedWorkspaceId(id)) return true;
        prksFlushWorkspacePersistence();
        return settle(store, id);
    }

    /**
     * Saves the layout as a new workspace, or with `options.id` updates that one and keeps its name.
     * Either way the saved workspace becomes the active one that later changes save to.
     */
    function prksSaveNamedWorkspace(name, state, options) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        const store = opened.store;
        const updateId = options && options.id;
        if (updateId) {
            const target = prksReadNamedWorkspace(updateId);
            if (!target) return { ok: false, error: 'not_found' };
            /* Only Restore unarchives; an Update confirmed after an archive elsewhere is refused. */
            if (target.archived) return { ok: false, error: 'archived' };
        }
        /* Linking another workspace must not drop changes the open one could not save. */
        if (!syncActive() && updateId !== (link && link.id)) return { ok: false, error: 'write_failed' };
        const layout = prksValidateWorkspaceSnapshot(prksSerializeWorkspaceSnapshot(state));
        if (!layout) return { ok: false, error: 'not_persistable' };
        if (updateId) {
            const existing = prksReadNamedWorkspace(updateId);
            if (!existing) return { ok: false, error: 'not_found' };
            if (existing.archived) return { ok: false, error: 'archived' };
            const at = nextAt(store, existing);
            const archives = generationOf(existing);
            return linked(store, writeLayout(store, existing, layout, at, false, archives), state, { archives: archives, at: at, layout: layout });
        }
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        if (nameTaken(store, clean, null)) return { ok: false, error: 'name_taken' };
        const id = newNamedId(store);
        if (!id) return { ok: false, error: 'write_failed' };
        const at = Date.now();
        return linked(store, writeNamed(store, model.makeNamedWorkspace(id, clean, layout, at)), state, { archives: 0, at: at, layout: layout });
    }

    /** An explicit save supersedes every older layout owed to the workspace and links it. */
    function linked(store, result, state, done) {
        if (!result.ok) return result;
        const id = result.workspace.id;
        owedDone(id, done);
        dropPending(store, id, done);
        setActive(store, id);
        if (link && link.id === id) link.at = done.at;
        if (lastSeen !== lastWritten) writeSnapshot(state);
        /* The link vouches for the autosave beside it, which may still hold an earlier layout. */
        if (link && link.id === id && !holdsWritten({ workspace: done.layout })) link.at = 0;
        publishLinkBeside(store);
        return result;
    }

    function prksRenameNamedWorkspace(id, name) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        const existing = prksReadNamedWorkspace(id);
        if (!existing) return { ok: false, error: 'not_found' };
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        if (nameTaken(opened.store, clean, existing.id)) return { ok: false, error: 'name_taken' };
        return writeNamed(
            opened.store,
            model.makeNamedWorkspace(existing.id, clean, existing.workspace, existing.savedAt, !!existing.archived, generationOf(existing))
        );
    }

    function prksDuplicateNamedWorkspace(id, name) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        prksFlushWorkspacePersistence();
        const existing = prksReadNamedWorkspace(id);
        if (!existing) return { ok: false, error: 'not_found' };
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        if (nameTaken(opened.store, clean, null)) return { ok: false, error: 'name_taken' };
        /* The source first takes the newest layout owed to it, so the copy and the source agree. */
        if (!settle(opened.store, id)) return { ok: false, error: 'write_failed' };
        const source = prksReadNamedWorkspace(id);
        if (!source) return { ok: false, error: 'not_found' };
        const copyId = newNamedId(opened.store);
        if (!copyId) return { ok: false, error: 'write_failed' };
        return writeNamed(opened.store, model.makeNamedWorkspace(copyId, clean, source.workspace, Date.now()));
    }

    /* Archive and delete end every link and obligation to the workspace; a leftover one no longer matches it. */
    function endWorkspace(store, id) {
        dropPending(store, id, null);
        if (owed && owed.id === id) owed = null;
        if (link && link.id === id) {
            link = null;
            notifyNamed();
        }
        const value = readJson(store, ACTIVE_KEY);
        try {
            if (value && value.id === id) store.removeItem(ACTIVE_KEY);
        } catch (_e) {}
    }

    function prksDeleteNamedWorkspace(id) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        if (!prksReadNamedWorkspace(id)) return { ok: false, error: 'not_found' };
        try {
            opened.store.removeItem(namedKey(id));
        } catch (_e) {
            return { ok: false, error: 'write_failed' };
        }
        endWorkspace(opened.store, id);
        notifyNamed();
        return { ok: true };
    }

    /**
     * Archiving keeps the workspace but hides it from the list, the palette and cycling; the open tabs stay.
     * The archived record takes the newest layout still owed to it in the same write.
     */
    function prksSetNamedWorkspaceArchived(id, archived) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        const store = opened.store;
        prksFlushWorkspacePersistence();
        const existing = prksReadNamedWorkspace(id);
        if (!existing) return { ok: false, error: 'not_found' };
        const newest = archived ? newestObligation(store, id) : null;
        const archives = generationOf(existing) + (archived && !existing.archived ? 1 : 0);
        const result = newest
            ? writeLayout(store, existing, newest.layout, newest.at, true, archives)
            : writeLayout(store, existing, existing.workspace, existing.savedAt, !!archived, archives);
        if (result.ok && archived) endWorkspace(store, id);
        return result;
    }

    function prksSubscribeNamedWorkspaces(listener) {
        if (typeof listener !== 'function') return function () {};
        namedListeners.add(listener);
        return function () {
            namedListeners.delete(listener);
        };
    }

    function bindPagehide() {
        if (pagehideBound) return;
        if (typeof root.addEventListener !== 'function') return;
        pagehideBound = true;
        root.addEventListener('pagehide', function () {
            prksFlushWorkspacePersistence();
        });
    }

    bindPagehide();

    const api = {
        prksSerializeWorkspaceSnapshot: prksSerializeWorkspaceSnapshot,
        prksValidateWorkspaceSnapshot: prksValidateWorkspaceSnapshot,
        prksRehydrateWorkspaceTree: prksRehydrateWorkspaceTree,
        prksLoadWorkspaceSnapshot: prksLoadWorkspaceSnapshot,
        prksScheduleWorkspacePersistence: prksScheduleWorkspacePersistence,
        prksFlushWorkspacePersistence: prksFlushWorkspacePersistence,
        prksClearWorkspaceSnapshot: prksClearWorkspaceSnapshot,
        prksListNamedWorkspaces: prksListNamedWorkspaces,
        prksReadNamedWorkspace: prksReadNamedWorkspace,
        prksSettleNamedWorkspace: prksSettleNamedWorkspace,
        prksSaveNamedWorkspace: prksSaveNamedWorkspace,
        prksRenameNamedWorkspace: prksRenameNamedWorkspace,
        prksDuplicateNamedWorkspace: prksDuplicateNamedWorkspace,
        prksDeleteNamedWorkspace: prksDeleteNamedWorkspace,
        prksSetNamedWorkspaceArchived: prksSetNamedWorkspaceArchived,
        prksActiveNamedWorkspaceId: prksActiveNamedWorkspaceId,
        prksSetActiveNamedWorkspace: prksSetActiveNamedWorkspace,
        prksSubscribeNamedWorkspaces: prksSubscribeNamedWorkspaces,
        PRKS_WORKSPACE_PERSISTENCE_KEY: STORAGE_KEY,
        PRKS_NAMED_WORKSPACE_KEY_PREFIX: NAMED_KEY_PREFIX,
        PRKS_ACTIVE_WORKSPACE_KEY: ACTIVE_KEY,
        PRKS_PENDING_WORKSPACE_KEY_PREFIX: PENDING_KEY_PREFIX,
        PRKS_WORKSPACE_PERSISTENCE_DEBOUNCE_MS: DEBOUNCE_MS,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);