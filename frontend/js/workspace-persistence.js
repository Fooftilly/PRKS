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

    let persistDisabled = false;
    let pendingState = null;
    let debounceTimer = null;
    let lastWritten = '';
    let pagehideBound = false;
    let activeLoaded = false;
    let activeId = null;
    /* The workspace's archive count when this tab linked it; a later archive ends the link, even after Restore. */
    let activeEnded = 0;
    /* The link a switch set aside, so a refused switch can return to it while it is still valid. */
    let setAside = null;
    /* The active workspace holds an older layout than the autosave because its last write failed. */
    let activeStale = false;
    /* The stored link records `activeStale`, so any tab may settle it. */
    let owedPublished = false;
    /* The stored active link may not match this page's link after a failed write. */
    let linkUnsaved = false;
    /* The stored link when this page's link write failed; a different one was stored by another tab. */
    let linkSeen = null;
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

    /** The active link holds only with the autosave it was written beside; another page or a fallback breaks it. */
    function layoutTag(text) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return text.length + ':' + (hash >>> 0).toString(16);
    }

    /* Removes only this page's link: another tab's link vouches for its own layout. */
    function dropOwnLink(store, id, archives) {
        let link = null;
        try {
            link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
        } catch (_e) {
            return;
        }
        if (link && sameLink(link, id, archives) && link.layout === layoutTag(lastWritten)) store.removeItem(ACTIVE_KEY);
    }

    function linkArchives(link) {
        return link.archives === undefined ? 0 : link.archives;
    }

    function sameLink(link, id, archives) {
        return link.id === id && linkArchives(link) === archives;
    }

    function storeActive(store, outgoing, outgoingArchives) {
        /* With autosave writes failing, the stored layout is not the open one; the link waits for it. */
        linkUnsaved = !!activeId && persistDisabled;
        try {
            if (activeId && !persistDisabled) {
                if (!settleStoredDebt(store, activeId)) throw new Error('owed');
                store.setItem(ACTIVE_KEY, linkText(activeId, layoutTag(lastWritten)));
            }
            else dropOwnLink(store, activeId || outgoing, activeId ? activeEnded : outgoingArchives);
            linkSeen = null;
            owedPublished = activeStale && !!activeId && !persistDisabled;
        } catch (_e) {
            linkUnsaved = true;
            try {
                linkSeen = store.getItem(ACTIVE_KEY);
            } catch (_e2) {}
            warnPersist('active_write_failed');
        }
    }

    /* `owed` survives a reload: the workspace still lacks the autosave beside the link. */
    function linkText(id, layout) {
        const link = { id: id, layout: layout };
        if (activeEnded) link.archives = activeEnded;
        if (activeStale) link.owed = true;
        return JSON.stringify(link);
    }

    /** `autosave` must be the exact text this page restored, never a second read that another page may have changed. */
    function readStoredActive(store, autosave) {
        activeStale = false;
        owedPublished = false;
        try {
            const link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
            if (!autosave || !link || typeof link !== 'object') return null;
            if (!model.isNamedWorkspaceId(link.id) || link.layout !== layoutTag(autosave)) return null;
            const archives = linkArchives(link);
            if (!Number.isSafeInteger(archives) || archives < 0) return null;
            /* A damaged record keeps the link's count until it reads again. */
            const state = namedState(store, link.id);
            if (state === 'ended' || (state !== 'damaged' && (state.archives || 0) !== archives)) return null;
            activeEnded = archives;
            activeStale = link.owed === true;
            owedPublished = activeStale;
            return link.id;
        } catch (_e) {
            return null;
        }
    }

    /** `tag` names the layout this page just saved or failed to save; another layout's mark stays. */
    function storeOwed(store, tag) {
        try {
            const link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
            if (!link || !sameLink(link, activeId, activeEnded) || link.layout !== tag || !!link.owed === activeStale) return;
            const text = linkText(link.id, link.layout);
            store.setItem(ACTIVE_KEY, text);
            owedPublished = activeStale;
            if (linkUnsaved) linkSeen = text;
        } catch (_e) {}
    }

    function prksLoadWorkspaceSnapshot() {
        activeLoaded = true;
        activeId = null;
        const loaded = loadSnapshot();
        const store = getStorage();
        if (loaded && store) {
            activeId = readStoredActive(store, lastWritten);
        } else if (store) {
            try {
                store.removeItem(ACTIVE_KEY);
            } catch (_e) {}
        }
        return loaded;
    }

    function loadSnapshot() {
        if (persistDisabled) return null;
        const store = getStorage();
        if (!store) return null;
        let rawText = null;
        try {
            rawText = store.getItem(STORAGE_KEY);
        } catch (_e) {
            persistDisabled = true;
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
        return valid;
    }

    /* A published debt stands only while the stored link still records it for this layout. */
    function debtStands(store) {
        if (!activeStale || !owedPublished) return activeStale;
        let link = null;
        try {
            link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
        } catch (_e) {}
        if (!link || !sameLink(link, activeId, activeEnded) || link.owed !== true || link.layout !== layoutTag(lastWritten)) {
            activeStale = false;
            owedPublished = false;
        }
        return activeStale;
    }

    /* Another tab may have saved since: only a layout this page still owes replaces its save. */
    function retryOwed(store, text, layout) {
        activeRecord(store);
        debtStands(store);
        if (linkUnsaved) {
            try {
                const shared = store.getItem(STORAGE_KEY);
                if (activeStale || (shared === text && store.getItem(ACTIVE_KEY) === linkSeen)) {
                    if (shared !== text) store.setItem(STORAGE_KEY, text);
                    storeActive(store);
                } else {
                    linkUnsaved = false;
                }
            } catch (_e) {
                warnPersist('write_failed');
            }
        }
        if (activeStale) saveToActive(store, layout);
    }

    function writeSnapshot(state) {
        /* While a workspace is linked, each change retries a failed write so recovered storage saves it again. */
        if (persistDisabled && !activeId) return;
        persistDisabled = false;
        const store = getStorage();
        if (!store) {
            persistDisabled = true;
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
                store.removeItem(STORAGE_KEY);
                store.removeItem(ACTIVE_KEY);
            } catch (_e) {}
            lastWritten = '';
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
        if (text === lastWritten) {
            retryOwed(store, text, valid);
            return;
        }
        try {
            if (!settleStoredDebt(store, prksActiveNamedWorkspaceId())) throw new Error('owed');
            store.setItem(STORAGE_KEY, text);
            lastWritten = text;
        } catch (_e) {
            persistDisabled = true;
            warnPersist('write_failed');
            /* The stored link would vouch for the older autosave once the workspace holds newer changes. */
            if (prksActiveNamedWorkspaceId()) {
                activeStale = true;
                owedPublished = false;
                storeActive(store);
            }
            return;
        }
        prksActiveNamedWorkspaceId();
        owedPublished = false;
        saveToActive(store, valid);
        storeActive(store);
    }

    /** Equal up to tab ids: opening a workspace gives its tabs fresh runtime ids. */
    function sameLayout(a, b) {
        function shape(layout) {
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
        return shape(a) === shape(b);
    }

    /* A damaged value counts as open: it stays linked but is never overwritten. */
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

    /** The autosave layout that any tab's stored link still owes workspace `id`, or null. */
    function owedLayout(store, id) {
        try {
            const link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
            const text = store.getItem(STORAGE_KEY);
            if (!link || !sameLink(link, id, archiveCount(store, id)) || link.owed !== true) return null;
            if (!text || link.layout !== layoutTag(text)) return null;
            return prksValidateWorkspaceSnapshot(JSON.parse(text));
        } catch (_e) {
            return null;
        }
    }

    /**
     * Saves the layout another tab owes its workspace before anything replaces the shared autosave or link.
     * A debt to `skipId` is left: this page writes that workspace itself. False when the owed layout could not be saved.
     */
    function settleStoredDebt(store, skipId) {
        let link = null;
        try {
            link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
        } catch (_e) {
            return true;
        }
        if (!link || link.owed !== true || link.id === skipId) return true;
        const layout = owedLayout(store, link.id);
        const record = layout && readNamedRaw(store, namedKey(link.id));
        if (!record || record.archived) return true;
        if (!sameLayout(record.workspace, layout) &&
            !writeNamed(store, model.makeNamedWorkspace(record.id, record.name, layout, Date.now(), false, record.archives || 0)).ok) {
            return false;
        }
        delete link.owed;
        try {
            store.setItem(ACTIVE_KEY, JSON.stringify(link));
        } catch (_e) {}
        return true;
    }

    /** False when a layout another tab owes a workspace could not be saved. */
    function prksSettleOwedWorkspaces() {
        const store = getStorage();
        return !store || settleStoredDebt(store, null);
    }

    /* An archived or deleted workspace ends every tab's link to it, whoever wrote the layout. */
    function endLinksTo(store, id) {
        if (prksActiveNamedWorkspaceId() === id) setActive(store, null);
        try {
            const link = JSON.parse(store.getItem(ACTIVE_KEY) || 'null');
            if (link && link.id === id) store.removeItem(ACTIVE_KEY);
        } catch (_e) {}
    }

    function archiveCount(store, id) {
        const record = readNamedRaw(store, namedKey(id));
        return record && record.archives ? record.archives : 0;
    }

    /* A damaged record keeps the link: its archive count cannot be read. */
    function linkExpired(store) {
        const state = namedState(store, activeId);
        if (state === 'ended') return true;
        return typeof state === 'object' && (state.archives || 0) !== activeEnded;
    }

    /** The active workspace record, or null after ending a link to an archived or deleted one. */
    function activeRecord(store) {
        const id = prksActiveNamedWorkspaceId();
        if (!id) return null;
        const state = namedState(store, id);
        if (state === 'ended') endLinksTo(store, id);
        return typeof state === 'object' ? state : null;
    }

    function saveToActive(store, layout) {
        const record = activeRecord(store);
        if (!record) return;
        const was = activeStale;
        activeStale = !sameLayout(record.workspace, layout) &&
            !writeNamed(store, model.makeNamedWorkspace(record.id, record.name, layout, Date.now(), false, record.archives || 0)).ok;
        if (!activeStale) owedPublished = false;
        if (was !== activeStale) storeOwed(store, layoutTag(JSON.stringify(layout)));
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
        if (persistDisabled && !activeId) return;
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

    function prksFlushWorkspacePersistence() {
        clearTimer();
        const next = pendingState;
        pendingState = null;
        if (next) writeSnapshot(next);
    }

    function prksClearWorkspaceSnapshot() {
        persistDisabled = false;
        pendingState = null;
        lastWritten = '';
        activeLoaded = false;
        activeId = null;
        clearTimer();
        const store = getStorage();
        if (!store) return;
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

    function prksActiveNamedWorkspaceId() {
        if (!activeLoaded) {
            activeLoaded = true;
            const store = getStorage();
            let autosave = null;
            try {
                autosave = store ? store.getItem(STORAGE_KEY) : null;
            } catch (_e) {}
            activeId = store ? readStoredActive(store, autosave) : null;
        }
        if (activeId) {
            const store = getStorage();
            if (store && linkExpired(store)) setActive(store, null);
        }
        return activeId;
    }

    /** `archives` is the link's count when it is known while the record cannot be read. */
    function setActive(store, id, archives) {
        const next = id && model.isNamedWorkspaceId(id) ? id : null;
        activeLoaded = true;
        if (activeId === next && !(next && linkExpired(store))) return;
        const outgoing = activeId;
        const outgoingArchives = activeEnded;
        activeId = next;
        activeEnded = !next ? 0 : archives === undefined ? archiveCount(store, next) : archives;
        activeStale = false;
        owedPublished = false;
        if (next && lastWritten) {
            /* The link must sit beside this page's layout, not one another page wrote since. */
            try {
                if (store.getItem(STORAGE_KEY) !== lastWritten && settleStoredDebt(store, next)) store.setItem(STORAGE_KEY, lastWritten);
            } catch (_e) {}
        }
        storeActive(store, outgoing, outgoingArchives);
        notifyNamed();
    }

    function liveLayout() {
        if (typeof root.prksWorkspaceSnapshot !== 'function') return null;
        try {
            return prksValidateWorkspaceSnapshot(prksSerializeWorkspaceSnapshot(root.prksWorkspaceSnapshot()));
        } catch (_e) {
            return null;
        }
    }

    /** False while the active workspace may lack changes made to the open layout. */
    function syncActive(store) {
        prksFlushWorkspacePersistence();
        const linked = prksActiveNamedWorkspaceId();
        if (!linked) return true;
        if (persistDisabled && typeof root.prksWorkspaceSnapshot === 'function') {
            try {
                writeSnapshot(root.prksWorkspaceSnapshot());
            } catch (_e) {}
        }
        /* After a failed autosave write, only the live layout tells what the open workspace holds. */
        if (debtStands(store) || persistDisabled) {
            let layout = liveLayout();
            if (!layout && !persistDisabled && lastWritten) {
                try {
                    layout = JSON.parse(lastWritten);
                } catch (_e) {}
            }
            if (layout) {
                saveToActive(store, layout);
            } else {
                activeStale = true;
                owedPublished = false;
            }
        }
        return !(activeStale && activeId);
    }

    /** A cancelled switch relinks only the association it unlinked, and only while that one still holds. */
    function takeAside(store, id) {
        const aside = setAside;
        setAside = null;
        if (!id || !aside || aside.id !== id) return null;
        const state = namedState(store, id);
        if (state === 'damaged') return aside;
        return typeof state === 'object' && (state.archives || 0) === aside.archives ? aside : null;
    }

    /**
     * Links the open layout to a named workspace, or to none with `null`.
     * Changes still pending go to the previous link first. False, with the link unchanged,
     * when those changes could not be saved into the previous workspace.
     */
    function prksSetActiveNamedWorkspace(id, options) {
        const store = getStorage();
        if (!store) return false;
        if (!syncActive(store) && id !== activeId) return false;
        let archives;
        if (options && options.restore) {
            const aside = takeAside(store, id);
            id = aside && aside.id;
            archives = aside && aside.archives;
        } else if (id) setAside = null;
        else if (activeId) setAside = { id: activeId, archives: activeEnded };
        /* A switch links its workspace as the layout commits, before that layout is written. */
        if (id && !activeId) {
            const live = typeof root.prksWorkspaceSnapshot === 'function' ? root.prksWorkspaceSnapshot() : null;
            if (live) {
                persistDisabled = false;
                try {
                    writeSnapshot(live);
                } catch (_e) {}
            }
        }
        const unsaved = !!id && persistDisabled;
        setActive(store, id, archives);
        /* The link stays in memory only; the workspace must receive the live layout before another replaces it. */
        if (unsaved) {
            activeStale = true;
            owedPublished = false;
        }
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

    /**
     * Saves the layout as a new workspace, or with `options.id` updates that one and keeps its name.
     * Either way the saved workspace becomes the active one that later changes save to.
     */
    function prksSaveNamedWorkspace(name, state, options) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        const store = opened.store;
        const updateId = options && options.id;
        /* Linking another workspace must not drop changes the open one could not save. */
        if (!syncActive(store) && updateId !== activeId) return { ok: false, error: 'write_failed' };
        const layout = prksValidateWorkspaceSnapshot(prksSerializeWorkspaceSnapshot(state));
        if (!layout) return { ok: false, error: 'not_persistable' };
        if (updateId) {
            const existing = prksReadNamedWorkspace(updateId);
            if (!existing) return { ok: false, error: 'not_found' };
            /* Only Restore unarchives; an Update confirmed after an archive elsewhere is refused. */
            if (existing.archived) return { ok: false, error: 'archived' };
            return linked(
                store,
                writeNamed(store, model.makeNamedWorkspace(existing.id, existing.name, layout, Date.now(), false, existing.archives || 0)),
                state
            );
        }
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        if (nameTaken(store, clean, null)) return { ok: false, error: 'name_taken' };
        const id = newNamedId(store);
        if (!id) return { ok: false, error: 'write_failed' };
        return linked(store, writeNamed(store, model.makeNamedWorkspace(id, clean, layout, Date.now())), state);
    }

    function linked(store, result, state) {
        if (!result.ok) return result;
        setActive(store, result.workspace.id);
        if (persistDisabled) {
            persistDisabled = false;
            writeSnapshot(state);
        }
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
            model.makeNamedWorkspace(existing.id, clean, existing.workspace, existing.savedAt, !!existing.archived, existing.archives || 0)
        );
    }

    function prksDuplicateNamedWorkspace(id, name) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        const existing = prksReadNamedWorkspace(id);
        if (!existing) return { ok: false, error: 'not_found' };
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        if (nameTaken(opened.store, clean, null)) return { ok: false, error: 'name_taken' };
        const copyId = newNamedId(opened.store);
        if (!copyId) return { ok: false, error: 'write_failed' };
        return writeNamed(opened.store, model.makeNamedWorkspace(copyId, clean, existing.workspace, Date.now()));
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
        endLinksTo(opened.store, id);
        notifyNamed();
        return { ok: true };
    }

    /** Archiving keeps the workspace but hides it from the list, the palette and cycling; the open tabs stay. */
    function prksSetNamedWorkspaceArchived(id, archived) {
        const opened = namedStoreOr();
        if (opened.error) return opened.error;
        if (!syncActive(opened.store) && archived && activeId === id) return { ok: false, error: 'write_failed' };
        const existing = prksReadNamedWorkspace(id);
        if (!existing) return { ok: false, error: 'not_found' };
        const owed = archived ? owedLayout(opened.store, id) : null;
        const archives = (existing.archives || 0) + (archived && !existing.archived ? 1 : 0);
        const result = writeNamed(
            opened.store,
            owed
                ? model.makeNamedWorkspace(existing.id, existing.name, owed, Date.now(), true, archives)
                : model.makeNamedWorkspace(existing.id, existing.name, existing.workspace, existing.savedAt, !!archived, archives)
        );
        if (result.ok && archived) endLinksTo(opened.store, id);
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
        prksSettleOwedWorkspaces: prksSettleOwedWorkspaces,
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
        PRKS_WORKSPACE_PERSISTENCE_DEBOUNCE_MS: DEBOUNCE_MS,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
