/**
 * Workspace logical-state persistence: the autosaved layout and the named
 * workspaces, both in the stored model of `frontend-app/src/workspace/persisted.ts`.
 * Serializes the existing workspace state machine; it is not itself part of that state machine.
 *
 * The autosave stays in localStorage: it is read before first mount and written during pagehide.
 * Named workspaces and the changes they still owe live in IndexedDB, and every read-check-write of
 * one runs in a single readwrite transaction, so pages never undo each other's Archive or Delete.
 * Each change to a named workspace is first written as its page's own write-ahead entry in
 * localStorage, because a transaction started during pagehide may never complete.
 *
 * The autosave is last-writer-wins on this browser profile; so is a layout change two pages make to one named
 * workspace, unless the later change was made before its page saw the earlier one.
 *
 * Other workspace modules must not call localStorage or this database themselves.
 */
(function (root) {
    'use strict';

    const STORAGE_KEY = 'prks.workspace.v1';
    const ACTIVE_KEY = 'prks.workspace.active.v1';
    const UNSAVED_KEY_PREFIX = 'prks.workspace.unsaved.v1:';
    const LEGACY_NAMED_KEY_PREFIX = 'prks.workspace.named.v1:';
    const LEGACY_PENDING_KEY_PREFIX = 'prks.workspace.pending.v1:';
    const DB_NAME = 'prks-workspaces-v1';
    const DB_VERSION = 1;
    const STORES = ['records', 'obligations', 'meta'];
    const CHANNEL_NAME = 'prks-workspaces';
    const DEBOUNCE_MS = 200;
    const LEGACY_WRITER = Object.freeze({ page: '', seq: 0 });
    /* An obligation imported beside a legacy record is newer than that record. */
    const LEGACY_OBLIGATION_WRITER = Object.freeze({ page: '', seq: 1 });

    function loadWorkspaceModel() {
        if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
            return require('./workspace-model.js');
        }
        if (!root.prksWorkspaceModel) throw new Error('PRKS workspace model is not loaded');
        return root.prksWorkspaceModel;
    }

    const model = loadWorkspaceModel();

    /* A cached workspace-model.js from an older build drops `titleKind`; a resolved built-in title then stays as text. */
    const modelKeepsTitleKind = (function () {
        try {
            const probe = model.serializePersistedWorkspace({
                tabs: [{ id: 'tab-1', route: '#/folders', title: '', titleKind: 'route' }],
                mainTabId: 'tab-1',
            });
            return !!(probe && probe.tabs[0] && probe.tabs[0].titleKind === 'route');
        } catch (_e) {
            return false;
        }
    })();

    let pendingState = null;
    let debounceTimer = null;
    /* The autosave text this page last wrote or restored. */
    let lastWritten = '';
    /* The text of the layout this page last staged or restored; it differs from `lastWritten` while an autosave write fails. */
    let lastSeen = '';
    let pagehideBound = false;
    /* The workspace the open layout autosaves into: `{ id, archives, rev }`, `rev` being the newest record revision this page saw. */
    let link = null;
    /* The stored link this page restored, waiting for the record that decides whether it still holds. */
    let candidate = null;
    /* Bumped by every link change, so a slower one never overrides a later one. */
    let linkOps = 0;
    /* The newest undecided change to each workspace, by id; at most one transaction of this page is in flight. */
    let queue = new Map();
    let inFlight = null;
    /* This page's write-ahead entries: `{ id, seq, key }`. */
    let ownEntries = [];
    /* The link a switch unlinked, so a refused switch can return to it while it still holds. */
    let setAside = null;
    let cache = [];
    /* A failed read may have missed another page's archive or save; the next flush reads again. */
    let refreshOwed = false;
    let started = null;
    let migrated = null;
    let backend = null;
    let channel = null;
    const namedListeners = new Set();
    const pageId = newPageId();
    let seq = 0;

    function warnPersist(code) {
        try {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                console.warn('PRKS workspace persistence: ' + code);
            }
        } catch (_e) {}
    }

    function trace(event) {
        if (typeof root.prksWorkspaceTraceForTest !== 'function') return;
        try {
            root.prksWorkspaceTraceForTest(event);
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

    function randomText(length) {
        let out = '';
        try {
            const bytes = new Uint8Array(length);
            root.crypto.getRandomValues(bytes);
            for (let i = 0; i < bytes.length; i++) out += (bytes[i] % 36).toString(36);
            return out;
        } catch (_e) {
            while (out.length < length) out += Math.random().toString(36).slice(2);
            return out.slice(0, length);
        }
    }

    function newPageId() {
        return 'p' + randomText(12);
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

    const HOME_ROUTE = '#/folders';

    function lastKnownRoute(tab) {
        const history = Array.isArray(tab.history) ? tab.history : [];
        const from = Number.isSafeInteger(tab.historyIndex) ? tab.historyIndex : history.length - 1;
        for (let i = Math.min(from, history.length - 1); i >= 0; i--) {
            const route = history[i];
            if (typeof route === 'string' && routeIsKnown(route)) return route;
        }
        return HOME_ROUTE;
    }

    function pruneTree(tree, keep) {
        return model.collectLeafTabIds(tree).reduce(function (node, tabId) {
            return keep(tabId) ? node : model.normalizeTree(model.removeLeaf(node, tabId));
        }, tree || null);
    }

    // One tab on an unknown route must not make the whole snapshot invalid (#371).
    function persistableState(state) {
        if (!state || !Array.isArray(state.tabs)) return state;
        const routes = {};
        let changed = false;
        const tabs = state.tabs.map(function (tab) {
            if (!tab || routeIsKnown(tab.route)) {
                if (!tab) return tab;
                routes[tab.id] = tab.route;
                if (!tab.titleBuiltIn || (tab.titleBuiltIn === 'route' && !modelKeepsTitleKind)) return tab;
                // A built-in title is stored as none, so a restore names the tab in the language then active.
                changed = true;
                return Object.assign({}, tab, { title: '', titleKind: tab.titleBuiltIn });
            }
            changed = true;
            const route = lastKnownRoute(tab);
            routes[tab.id] = route;
            return Object.assign({}, tab, { route: route, title: '', icon: '' });
        });
        if (!changed) return state;
        const secondaryTree = pruneTree(state.secondaryTree, function (tabId) {
            return routes[tabId] !== undefined && routeSupportsTile(routes[tabId]);
        });
        return Object.assign({}, state, {
            tabs: tabs,
            secondaryTree: secondaryTree,
            mode: secondaryTree ? state.mode : 'stacked',
        });
    }

    function prksSerializeWorkspaceSnapshot(state) {
        return model.serializePersistedWorkspace(persistableState(state));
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

    function readJson(store, key) {
        try {
            const text = store.getItem(key);
            return text ? JSON.parse(text) : null;
        } catch (_e) {
            return null;
        }
    }

    function removeKey(store, key) {
        try {
            store.removeItem(key);
        } catch (_e) {}
    }

    function storageKeys(store, prefix) {
        const keys = [];
        try {
            for (let i = 0; i < store.length; i++) {
                const key = store.key(i);
                if (typeof key === 'string' && key.indexOf(prefix) === 0) keys.push(key);
            }
        } catch (_e) {}
        return keys;
    }

    /** The stored link holds only beside the autosave it was written with; another page's autosave breaks it. */
    function layoutTag(text) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return text.length + ':' + (hash >>> 0).toString(16);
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

    function parseLayout(text) {
        try {
            return prksValidateWorkspaceSnapshot(JSON.parse(text));
        } catch (_e) {
            return null;
        }
    }

    /* ---- The database ---- */

    function requestPromise(request) {
        return new Promise(function (resolve, reject) {
            request.onsuccess = function () {
                resolve(request.result);
            };
            request.onerror = function () {
                reject(request.error || new Error('request failed'));
            };
        });
    }

    /**
     * `run(mode, body)` runs `body(t)` in one transaction over every store and resolves with its result once
     * the transaction committed. `body` may await only `t` requests, or the transaction commits early.
     */
    function indexedDbBackend(factory) {
        let opening = null;
        function open() {
            if (opening) return opening;
            opening = new Promise(function (resolve, reject) {
                const request = factory.open(DB_NAME, DB_VERSION);
                request.onupgradeneeded = function () {
                    const db = request.result;
                    STORES.forEach(function (name) {
                        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
                    });
                };
                request.onsuccess = function () {
                    const db = request.result;
                    db.onversionchange = function () {
                        db.close();
                        opening = null;
                    };
                    db.onclose = function () {
                        opening = null;
                    };
                    resolve(db);
                };
                request.onerror = function () {
                    reject(request.error || new Error('open failed'));
                };
            }).catch(function (e) {
                opening = null;
                throw e;
            });
            return opening;
        }
        return {
            run: function (mode, body) {
                return open().then(function (db) {
                    return new Promise(function (resolve, reject) {
                        const tx = db.transaction(STORES, mode);
                        let result;
                        let failure = null;
                        const t = {
                            get: function (store, key) {
                                return requestPromise(tx.objectStore(store).get(key));
                            },
                            getAll: function (store) {
                                return requestPromise(tx.objectStore(store).getAll());
                            },
                            put: function (store, value) {
                                return requestPromise(tx.objectStore(store).put(value));
                            },
                            delete: function (store, key) {
                                return requestPromise(tx.objectStore(store).delete(key));
                            },
                        };
                        tx.oncomplete = function () {
                            if (failure) reject(failure);
                            else resolve(result);
                        };
                        tx.onabort = function () {
                            reject(failure || tx.error || new Error('transaction aborted'));
                        };
                        Promise.resolve()
                            .then(function () {
                                return body(t);
                            })
                            .then(
                                function (value) {
                                    result = value;
                                },
                                function (e) {
                                    failure = e || new Error('transaction body failed');
                                    try {
                                        tx.abort();
                                    } catch (_e) {}
                                }
                            );
                    });
                });
            },
        };
    }

    function getBackend() {
        if (backend) return backend;
        if (root.prksWorkspaceBackendForTest) {
            backend = root.prksWorkspaceBackendForTest;
            return backend;
        }
        let factory = null;
        try {
            factory = root.indexedDB || null;
        } catch (_e) {}
        if (!factory || typeof factory.open !== 'function') return null;
        backend = indexedDbBackend(factory);
        return backend;
    }

    /**
     * Every transaction goes through here. One that wrote another page's change (a settled obligation or a
     * replayed entry) is announced once it commits, whoever started it, and this page reads it again.
     */
    function run(mode, body) {
        const db = getBackend();
        if (!db) return Promise.reject(unavailableError());
        let foreign = false;
        try {
            return Promise.resolve(
                db.run(mode, function (t) {
                    return body(Object.assign({}, t, {
                        wroteForeign: function () {
                            foreign = true;
                        },
                    }));
                })
            ).then(function (value) {
                if (foreign) {
                    announce();
                    refresh();
                }
                return value;
            });
        } catch (e) {
            return Promise.reject(e);
        }
    }

    function unavailableError() {
        const e = new Error('workspace database unavailable');
        e.prksUnavailable = true;
        return e;
    }

    function failure(e) {
        return { ok: false, error: e && e.prksUnavailable ? 'unavailable' : 'write_failed' };
    }

    /* ---- Records ---- */

    function generationOf(record) {
        return record.archives || 0;
    }

    function validWriter(w) {
        return !!w && typeof w === 'object' && typeof w.page === 'string' && Number.isSafeInteger(w.seq) && w.seq >= 0;
    }

    /** A stored value that does not parse is damaged: it is never listed, applied or overwritten. */
    function classify(row, id) {
        if (!row) return { kind: 'missing' };
        let parsed = null;
        try {
            const result = model.parseNamedWorkspace(row.record, ROUTE_CHECKS);
            parsed = result.ok && result.value.id === id ? result.value : null;
        } catch (_e) {}
        if (!parsed) return { kind: 'damaged' };
        return {
            kind: parsed.archived ? 'archived' : 'live',
            record: parsed,
            writer: validWriter(row.writer) ? { page: row.writer.page, seq: row.writer.seq } : LEGACY_WRITER,
            rev: Number.isSafeInteger(row.rev) && row.rev >= 0 ? row.rev : 0,
        };
    }

    function row(record, writer, rev) {
        return { id: record.id, record: record, writer: writer, rev: rev };
    }

    function nextSavedAt(record) {
        return Math.max(Date.now(), record ? record.savedAt : 0);
    }

    function validObligation(o, id) {
        return !!o && o.id === id && Number.isSafeInteger(o.archives) && o.archives >= 0 &&
            Number.isSafeInteger(o.base) && o.base >= 0 && validWriter(o.writer);
    }

    /** A change applies over the revision it was made on, or over an earlier change of its own page. */
    function applies(state, writer, base) {
        if (state.writer.page === writer.page) return state.writer.seq < writer.seq;
        return state.rev === base;
    }

    /** Reads record `id`, first applying a change a damaged record could not take once the record reads again. */
    async function settled(t, id) {
        const state = classify(await t.get('records', id), id);
        if (state.kind === 'damaged') return state;
        const o = await t.get('obligations', id);
        if (!o) return state;
        const layout = validObligation(o, id) ? prksValidateWorkspaceSnapshot(o.workspace) : null;
        if (state.kind !== 'live' || !layout || o.archives !== generationOf(state.record) || !applies(state, o.writer, o.base)) {
            await t.delete('obligations', id);
            return state;
        }
        const record = model.makeNamedWorkspace(id, state.record.name, layout, nextSavedAt(state.record), false, o.archives);
        const writer = { page: o.writer.page, seq: o.writer.seq };
        t.wroteForeign();
        await t.put('records', row(record, writer, state.rev + 1));
        await t.delete('obligations', id);
        return { kind: 'live', record: record, writer: writer, rev: state.rev + 1 };
    }

    /**
     * Decides change `c` (`{ id, archives, base, page, seq, layout }`). It applies while the record is readable,
     * unarchived, of the change's archive count, and nobody else saved since revision `base`.
     * A replay leaves a change to a damaged record in place; its own page stores it as the record's obligation.
     */
    async function applyChange(t, c, replay) {
        const state = await settled(t, c.id);
        if (state.kind === 'damaged') {
            if (replay) return { outcome: 'kept' };
            const o = await t.get('obligations', c.id);
            if (validObligation(o, c.id)) {
                /* An obligation of a later archive count proves the workspace was archived since this change's link. */
                if (o.archives > c.archives) return { outcome: 'ended' };
                if (o.archives === c.archives) {
                    if (o.writer.page === c.page && o.writer.seq >= c.seq) return { outcome: 'owed' };
                    /* As for a record: the change made over the newer revision wins, and the first one on a tie. */
                    if (o.writer.page !== c.page && o.base >= c.base) return { outcome: 'stale', rev: o.base };
                }
            }
            await t.put('obligations', { id: c.id, archives: c.archives, base: c.base, writer: { page: c.page, seq: c.seq }, workspace: c.layout });
            return { outcome: 'owed' };
        }
        if (state.kind !== 'live' || generationOf(state.record) !== c.archives) return { outcome: 'ended' };
        if (!applies(state, { page: c.page, seq: c.seq }, c.base)) {
            return { outcome: state.writer.page === c.page ? 'saved' : 'stale', rev: state.rev };
        }
        const record = model.makeNamedWorkspace(c.id, state.record.name, c.layout, nextSavedAt(state.record), false, c.archives);
        if (replay) t.wroteForeign();
        await t.put('records', row(record, { page: c.page, seq: c.seq }, state.rev + 1));
        return { outcome: 'saved', rev: state.rev + 1, wrote: true };
    }

    function summary(record) {
        return {
            id: record.id,
            name: record.name,
            savedAt: record.savedAt,
            tabCount: record.workspace.tabs.length,
            archived: !!record.archived,
            active: !!link && record.id === link.id,
        };
    }

    function sortRecords(records) {
        return records.sort(function (a, b) {
            const byName = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
            return byName || a.savedAt - b.savedAt;
        });
    }

    function readable(rows) {
        const out = [];
        (rows || []).forEach(function (value) {
            const state = value && typeof value.id === 'string' ? classify(value, value.id) : { kind: 'damaged' };
            if (state.record) out.push(state);
        });
        return out;
    }

    function nameTaken(states, name, exceptId) {
        const folded = name.toLocaleLowerCase();
        return states.some(function (state) {
            return state.record.id !== exceptId && state.record.name.toLocaleLowerCase() === folded;
        });
    }

    function newNamedId() {
        return 'ws-' + randomText(8);
    }

    /* ---- Notifications ---- */

    function notifyNamed() {
        namedListeners.forEach(function (listener) {
            try {
                listener();
            } catch (_e) {}
        });
    }

    function openChannel() {
        if (channel || typeof root.BroadcastChannel !== 'function') return;
        try {
            channel = new root.BroadcastChannel(CHANNEL_NAME);
            channel.onmessage = function () {
                refresh();
            };
        } catch (_e) {
            channel = null;
        }
    }

    function announce() {
        if (!channel) return;
        try {
            channel.postMessage({ changed: true });
        } catch (_e) {}
    }

    /** Reloads the list and checks the link against its record: another page may have archived, deleted or saved it. */
    function refresh() {
        const l = link;
        refreshOwed = false;
        return run('readonly', function (t) {
            return t.getAll('records');
        }).then(
            function (rows) {
                const states = readable(rows);
                cache = sortRecords(states.map(function (state) {
                    return state.record;
                }));
                if (l) {
                    const mine = (rows || []).find(function (value) {
                        return value && value.id === l.id;
                    });
                    observe(l, mine ? classify(mine, l.id) : { kind: 'missing' });
                }
                notifyNamed();
                return true;
            },
            function () {
                refreshOwed = true;
                return false;
            }
        );
    }

    /** After a transaction of this page read workspace `id` as `state`, the link learns it before the next edit. */
    function learned(id, state) {
        if (link && link.id === id && state) observe(link, state);
    }

    /** Learns what a read of linked workspace `l` shows: a newer revision, or that the link ended. */
    function observe(l, state) {
        if (link !== l) return;
        if (state.kind === 'damaged') return;
        if (state.kind !== 'live' || generationOf(state.record) !== l.archives) {
            endLink();
            return;
        }
        if (state.rev > l.rev) l.rev = state.rev;
    }

    /* ---- The autosave and the link beside it ---- */

    function discardCorrupt(store) {
        removeKey(store, STORAGE_KEY);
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

    /** The stored link, when it was written beside autosave text `text`. */
    function storedLink(store, text) {
        const value = readJson(store, ACTIVE_KEY);
        if (!text || !value || typeof value !== 'object' || !model.isNamedWorkspaceId(value.id)) return null;
        if (value.layout !== layoutTag(text)) return null;
        const archives = value.archives === undefined ? 0 : value.archives;
        if (!Number.isSafeInteger(archives) || archives < 0) return null;
        return { id: value.id, archives: archives };
    }

    function publishLink(store) {
        if (!link || !lastWritten) return;
        /* A link is valid only beside the autosave it names; another page's autosave keeps its own link. */
        let stored = null;
        try {
            stored = store.getItem(STORAGE_KEY);
        } catch (_e) {
            return;
        }
        if (stored !== lastWritten) return;
        const value = { id: link.id, layout: layoutTag(lastWritten) };
        if (link.archives) value.archives = link.archives;
        try {
            store.setItem(ACTIVE_KEY, JSON.stringify(value));
        } catch (_e) {
            warnPersist('active_write_failed');
        }
    }

    /** Removes the stored link only while it is this page's: beside this page's autosave, naming `l`. */
    function dropOwnLink(store, l) {
        const value = storedLink(store, lastWritten);
        if (value && value.id === l.id && value.archives === l.archives) removeKey(store, ACTIVE_KEY);
    }

    function endLink() {
        const ended = link;
        if (!ended) return;
        link = null;
        const store = getStorage();
        if (store) dropOwnLink(store, ended);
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
            /* The live workspace reached a state persistence cannot represent (a Secondary pane on a route that cannot tile).
             * A stored snapshot must not look authoritative for a workspace that no longer exists in memory, and
             * its link must not tie a later fallback to the named workspace. Persistence resumes with the next
             * persistable snapshot. */
            removeKey(store, STORAGE_KEY);
            removeKey(store, ACTIVE_KEY);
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
        const changed = text !== lastSeen;
        if (changed) {
            lastSeen = text;
            if (link) stage(store, valid);
        }
        /* The link is written only with the autosave beside it, so it never replaces another page's pair. */
        if (text !== lastWritten || changed) {
            try {
                store.setItem(STORAGE_KEY, text);
                lastWritten = text;
                publishLink(store);
            } catch (_e) {
                warnPersist('write_failed');
            }
        }
        kick();
    }

    /* ---- Changes to the linked workspace ---- */

    function unsavedKey(page, n) {
        return UNSAVED_KEY_PREFIX + page + ':' + n;
    }

    /** Records change `layout` to the linked workspace, write-ahead first, and queues it. */
    function stage(store, layout) {
        seq += 1;
        const c = { id: link.id, archives: link.archives, base: link.rev, page: pageId, seq: seq, layout: layout, key: null };
        writeEntry(store, c);
        trace({ type: 'change', id: c.id, archives: c.archives, base: c.base, page: c.page, seq: c.seq, staged: !!c.key, layout: layout });
        queue.set(c.id, c);
    }

    /** Writes change `c`'s write-ahead entry; it covers every older entry of this page for the same workspace. */
    function writeEntry(store, c) {
        const key = unsavedKey(c.page, c.seq);
        try {
            store.setItem(key, JSON.stringify({ version: 1, id: c.id, archives: c.archives, base: c.base, page: c.page, seq: c.seq, workspace: c.layout }));
        } catch (_e) {
            warnPersist('unsaved_write_failed');
            return;
        }
        c.key = key;
        dropOwnEntries(store, c.id, c.seq - 1);
        ownEntries.push({ id: c.id, seq: c.seq, key: key });
    }

    function dropOwnEntries(store, id, upTo) {
        ownEntries = ownEntries.filter(function (e) {
            if (e.id !== id || e.seq > upTo) return true;
            removeKey(store, e.key);
            return false;
        });
    }

    /** Commits queued changes in order. Resolves false when a transaction failed; the change stays queued. */
    function kick() {
        if (inFlight) return inFlight;
        let c = null;
        queue.forEach(function (q) {
            if (!c || q.seq < c.seq) c = q;
        });
        if (!c) return Promise.resolve(true);
        inFlight = run('readwrite', function (t) {
            return applyChange(t, c, false);
        }).then(
            function (result) {
                inFlight = null;
                decided(c, result);
                return queue.size ? kick() : true;
            },
            function () {
                inFlight = null;
                warnPersist('named_write_failed');
                return false;
            }
        );
        return inFlight;
    }

    function decided(c, result) {
        trace({ type: 'decided', id: c.id, page: c.page, seq: c.seq, outcome: result.outcome });
        const store = getStorage();
        if (store) dropOwnEntries(store, c.id, c.seq);
        if (queue.get(c.id) === c) queue.delete(c.id);
        if (link && link.id === c.id && link.archives === c.archives) {
            if (result.outcome === 'ended') endLink();
            else if (result.rev !== undefined && result.rev > link.rev) link.rev = result.rev;
        }
        if (result.wrote || result.outcome === 'owed') {
            announce();
            refresh();
        }
    }

    /** The write-ahead entries other pages left for workspace `id` (all workspaces without one), in their order. */
    function otherEntries(store, id) {
        const entries = [];
        storageKeys(store, UNSAVED_KEY_PREFIX).forEach(function (key) {
            const e = readEntry(store, key);
            if (e && e.page !== pageId && (!id || e.id === id)) entries.push(e);
        });
        return entries.sort(function (a, b) {
            return a.page === b.page ? a.seq - b.seq : a.page < b.page ? -1 : 1;
        });
    }

    /** Applies the write-ahead entries other pages left for workspace `id` (all workspaces without one). False when one could not be decided. */
    async function replayEntries(id) {
        const store = getStorage();
        if (!store) return true;
        const entries = otherEntries(store, id);
        let ok = true;
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            try {
                const result = await run('readwrite', function (t) {
                    return applyChange(t, e, true);
                });
                trace({ type: 'decided', id: e.id, page: e.page, seq: e.seq, outcome: result.outcome, replay: true });
                if (result.outcome === 'kept') continue;
                removeKey(store, e.key);
            } catch (_e) {
                ok = false;
            }
        }
        return ok;
    }

    /**
     * Applies, inside transaction `t`, the entries other pages left for workspace `id`.
     * Call it after the transaction's first request, so it sees every entry written until the transaction started.
     */
    async function replayIn(t, store, id) {
        const replayed = [];
        if (!store) return replayed;
        const entries = otherEntries(store, id);
        for (let i = 0; i < entries.length; i++) replayed.push({ entry: entries[i], result: await applyChange(t, entries[i], true) });
        return replayed;
    }

    /** After the transaction of `replayIn` commits: removes the decided entries. */
    function replayDone(store, replayed) {
        replayed.forEach(function (r) {
            trace({ type: 'decided', id: r.entry.id, page: r.entry.page, seq: r.entry.seq, outcome: r.result.outcome, replay: true });
            if (r.result.outcome !== 'kept') removeKey(store, r.entry.key);
        });
    }

    function readEntry(store, key) {
        const raw = readJson(store, key);
        if (!raw || raw.version !== 1 || !model.isNamedWorkspaceId(raw.id)) return null;
        if (typeof raw.page !== 'string' || !Number.isSafeInteger(raw.seq) || raw.seq < 1 || key !== unsavedKey(raw.page, raw.seq)) return null;
        if (!Number.isSafeInteger(raw.archives) || raw.archives < 0 || !Number.isSafeInteger(raw.base) || raw.base < 0) return null;
        const layout = prksValidateWorkspaceSnapshot(raw.workspace);
        if (!layout) return null;
        return { id: raw.id, archives: raw.archives, base: raw.base, page: raw.page, seq: raw.seq, layout: layout, key: key };
    }

    /* ---- Startup ---- */

    /** Imports the named workspaces an earlier version kept in localStorage. Their keys stay until the import committed. */
    async function migrate(store) {
        const keys = storageKeys(store, LEGACY_NAMED_KEY_PREFIX);
        const pendingKeys = storageKeys(store, LEGACY_PENDING_KEY_PREFIX);
        if (!keys.length && !pendingKeys.length) return true;
        const imports = keys.map(function (key) {
            return legacyImport(store, key.slice(LEGACY_NAMED_KEY_PREFIX.length), key);
        }).filter(Boolean);
        await run('readwrite', async function (t) {
            /* Once imported, a legacy key left by a failed removal never brings back a workspace deleted since. */
            if (await t.get('meta', 'legacy')) return;
            for (let i = 0; i < imports.length; i++) {
                const item = imports[i];
                if (await t.get('records', item.id)) continue;
                await t.put('records', { id: item.id, record: item.record, writer: LEGACY_WRITER, rev: 0 });
                if (item.obligation) await t.put('obligations', item.obligation);
            }
            await t.put('meta', { id: 'legacy', done: true });
        });
        keys.concat(pendingKeys).forEach(function (key) {
            removeKey(store, key);
        });
        return true;
    }

    /** Orders legacy attempts: the later time, then the greater layout shape. */
    function legacyNewer(a, b) {
        if (a.at !== b.at) return a.at > b.at;
        return layoutShape(a.layout) > layoutShape(b.layout);
    }

    /** A legacy record with the newest layout its legacy obligations owed it: a pending key, or the autosave its link vouched for. */
    function legacyImport(store, id, key) {
        if (!model.isNamedWorkspaceId(id)) return null;
        let text = null;
        try {
            text = store.getItem(key);
        } catch (_e) {
            return null;
        }
        if (text == null) return null;
        let raw = text;
        try {
            raw = JSON.parse(text);
        } catch (_e) {}
        let parsed = null;
        try {
            const result = model.parseNamedWorkspace(raw, ROUTE_CHECKS);
            parsed = result.ok && result.value.id === id ? result.value : null;
        } catch (_e) {}
        const owed = [];
        const pending = readJson(store, LEGACY_PENDING_KEY_PREFIX + id);
        if (pending && pending.id === id && Number.isSafeInteger(pending.at) && Number.isSafeInteger(pending.archives)) {
            const layout = prksValidateWorkspaceSnapshot(pending.workspace);
            if (layout) owed.push({ at: pending.at, archives: pending.archives, layout: layout });
        }
        const hint = readJson(store, ACTIVE_KEY);
        let autosave = null;
        try {
            autosave = store.getItem(STORAGE_KEY);
        } catch (_e) {}
        if (hint && hint.id === id && Number.isSafeInteger(hint.at) && hint.at > 0 && autosave && hint.layout === layoutTag(autosave)) {
            const layout = parseLayout(autosave);
            if (layout) owed.push({ at: hint.at, archives: hint.archives === undefined ? 0 : hint.archives, layout: layout });
        }
        if (!parsed) {
            /* For a damaged legacy value the attempt of the later archive count wins first. */
            const newest = owed.reduce(function (best, o) {
                if (!best) return o;
                if (o.archives !== best.archives) return o.archives > best.archives ? o : best;
                return legacyNewer(o, best) ? o : best;
            }, null);
            return {
                id: id,
                record: raw,
                obligation: newest ? { id: id, archives: newest.archives, base: 0, writer: LEGACY_OBLIGATION_WRITER, workspace: newest.layout } : null,
            };
        }
        let best = { at: parsed.savedAt, layout: parsed.workspace };
        if (!parsed.archived) {
            owed.forEach(function (o) {
                if (o.archives === generationOf(parsed) && legacyNewer(o, best)) best = o;
            });
        }
        const record = best.layout === parsed.workspace ? parsed : model.makeNamedWorkspace(id, parsed.name, best.layout, best.at, false, generationOf(parsed));
        return { id: id, record: record, obligation: null };
    }

    function ensureMigrated() {
        if (!migrated) {
            const store = getStorage();
            migrated = (store ? migrate(store) : Promise.resolve(true)).catch(function (e) {
                migrated = null;
                throw e;
            });
        }
        return migrated;
    }

    /** Opens the database, imports legacy records, applies changes closed pages left, and decides the restored link. */
    function start() {
        if (started) return started;
        openChannel();
        const restored = candidate;
        const restoredText = lastWritten;
        const op = linkOps;
        started = ensureMigrated()
            .then(function () {
                return replayEntries(null);
            })
            .then(function () {
                if (!restored) return null;
                return run('readwrite', function (t) {
                    return settled(t, restored.id);
                });
            })
            .then(
                function (state) {
                    candidate = null;
                    if (restored && state && op === linkOps && !link) adoptRestored(restored, state, restoredText);
                    return refresh();
                },
                function () {
                    candidate = null;
                    return refresh();
                }
            )
            .then(function () {
                return true;
            });
        return started;
    }

    /** A reload links its workspace only while that workspace holds the restored layout: a reload never links an older one. */
    function adoptRestored(restored, state, text) {
        const layout = parseLayout(text);
        if (state.kind !== 'live' || generationOf(state.record) !== restored.archives || !layout || !sameLayout(layout, state.record.workspace)) return;
        link = { id: restored.id, archives: restored.archives, rev: state.rev };
        const store = getStorage();
        if (!store) return;
        /* A change made while the link was being decided goes to the workspace now. */
        if (lastSeen && lastSeen !== text) {
            const live = parseLayout(lastSeen);
            if (live) stage(store, live);
        }
        publishLink(store);
        kick();
    }

    function prksLoadWorkspaceSnapshot() {
        link = null;
        candidate = null;
        const loaded = loadSnapshot();
        const store = getStorage();
        if (store) {
            if (loaded) candidate = storedLink(store, lastWritten);
            else removeKey(store, ACTIVE_KEY);
        }
        start();
        return loaded;
    }

    /** Resolves once the database is open, legacy records are imported and the restored link is decided. */
    function prksWorkspacePersistenceReady() {
        return start();
    }

    /* ---- Autosave scheduling ---- */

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
        try {
            const setter = typeof root.setTimeout === 'function' ? root.setTimeout : setTimeout;
            debounceTimer = setter(function () {
                debounceTimer = null;
                const next = pendingState;
                pendingState = null;
                if (next) writeSnapshot(next);
            }, DEBOUNCE_MS);
        } catch (_e) {
            const next = pendingState;
            pendingState = null;
            if (next) writeSnapshot(next);
        }
    }

    /**
     * Writes pending changes now, and retries a change the linked workspace has not taken yet.
     * Resolves true once every change of this page is decided; false when a transaction failed.
     */
    function prksFlushWorkspacePersistence() {
        clearTimer();
        const next = pendingState;
        pendingState = null;
        if (next) writeSnapshot(next);
        /* A change whose entry could not be written gets one now: the transaction may not finish before the page closes. */
        const store = queue.size ? getStorage() : null;
        if (store) {
            queue.forEach(function (c) {
                if (!c.key) writeEntry(store, c);
            });
        }
        if (refreshOwed) refresh();
        return kick();
    }

    function prksClearWorkspaceSnapshot() {
        pendingState = null;
        const store = getStorage();
        if (link && store) dropOwnLink(store, link);
        lastWritten = '';
        lastSeen = '';
        link = null;
        candidate = null;
        linkOps += 1;
        setAside = null;
        clearTimer();
        if (!store) return;
        removeKey(store, STORAGE_KEY);
        removeKey(store, ACTIVE_KEY);
    }

    /* ---- Named workspaces ---- */

    function prksListNamedWorkspaces() {
        return cache.map(summary);
    }

    function prksActiveNamedWorkspaceId() {
        return link ? link.id : null;
    }

    function prksSubscribeNamedWorkspaces(listener) {
        if (typeof listener !== 'function') return function () {};
        namedListeners.add(listener);
        return function () {
            namedListeners.delete(listener);
        };
    }

    /** The workspace with every change other pages left for it, read in the transaction that applies them. */
    async function prksReadNamedWorkspace(id) {
        if (!model.isNamedWorkspaceId(id)) return null;
        const store = getStorage();
        let replayed = [];
        try {
            await ready();
            const state = await run('readwrite', async function (t) {
                await t.get('records', id);
                replayed = await replayIn(t, store, id);
                return settled(t, id);
            });
            replayDone(store, replayed);
            learned(id, state);
            return state.record ? Object.assign({}, state.record, { revision: state.rev }) : null;
        } catch (_e) {
            return null;
        }
    }

    function ready() {
        return start().then(ensureMigrated);
    }

    /** False while this page's changes to its linked workspace are not decided yet. */
    async function syncActive() {
        await drainOwn();
        return !queue.size;
    }

    /** Flushes again while a change was scheduled during the flush. Resolves like the flush. */
    async function drainOwn() {
        let flushed;
        do {
            flushed = await prksFlushWorkspacePersistence();
        } while (flushed && pendingState);
        return flushed;
    }

    /** True while this page has a change for workspace `id` that is not decided yet. */
    function owesOwn(id) {
        return queue.has(id) || (!!pendingState && !!link && link.id === id);
    }

    /** Writes every change still owed to workspace `id` before it is opened. False when one could not be written. */
    async function prksSettleNamedWorkspace(id) {
        if (!model.isNamedWorkspaceId(id)) return true;
        try {
            await ready();
        } catch (_e) {
            return false;
        }
        if (!(await drainOwn()) && queue.has(id)) return false;
        const replayed = await replayEntries(id);
        try {
            const state = await run('readwrite', function (t) {
                return settled(t, id);
            });
            learned(id, state);
        } catch (_e) {
            return false;
        }
        return replayed;
    }

    /**
     * Takes `layout` as the page's layout, staged into the linked workspace when `stageIt`.
     * With `autosave`, the autosave takes it now too. The link is stored only beside an autosave that holds it.
     */
    function adopt(store, layout, stageIt, autosave) {
        const text = JSON.stringify(layout);
        lastSeen = text;
        if (stageIt && link) stage(store, layout);
        if (autosave) {
            let stored = null;
            try {
                stored = store.getItem(STORAGE_KEY);
            } catch (_e) {}
            try {
                if (stored !== text) store.setItem(STORAGE_KEY, text);
                lastWritten = text;
            } catch (_e) {
                warnPersist('write_failed');
            }
        }
        if (lastWritten === text) publishLink(store);
    }

    /**
     * Saves the layout as a new workspace, or with `options.id` updates that one and keeps its name.
     * Either way the saved workspace becomes the active one that later changes save to.
     */
    async function prksSaveNamedWorkspace(name, state, options) {
        const store = getStorage();
        const updateId = options && options.id;
        const layout = prksValidateWorkspaceSnapshot(prksSerializeWorkspaceSnapshot(state));
        /* The save is ordered where it took its layout: a change made while it runs comes after it. */
        seq += 1;
        const writer = { page: pageId, seq: seq };
        const seenBefore = lastSeen;
        try {
            await ready();
        } catch (e) {
            return failure(e);
        }
        if (updateId && !model.isNamedWorkspaceId(updateId)) return { ok: false, error: 'not_found' };
        /* Linking another workspace must not drop changes the open one could not save. */
        if (!(await syncActive()) && updateId !== (link && link.id)) return { ok: false, error: 'write_failed' };
        if (!layout) return { ok: false, error: 'not_persistable' };
        const clean = updateId ? '' : model.normalizeWorkspaceName(name);
        if (!updateId && !clean) return { ok: false, error: 'name_required' };
        let result;
        try {
            result = await run('readwrite', async function (t) {
                if (updateId) {
                    const existing = await settled(t, updateId);
                    if (existing.kind === 'missing' || existing.kind === 'damaged') return { ok: false, error: 'not_found' };
                    /* Only Restore unarchives; an Update confirmed after an archive elsewhere is refused. */
                    if (existing.kind === 'archived') return { ok: false, error: 'archived' };
                    const record = model.makeNamedWorkspace(updateId, existing.record.name, layout, nextSavedAt(existing.record), false, generationOf(existing.record));
                    await t.put('records', row(record, writer, existing.rev + 1));
                    await t.delete('obligations', updateId);
                    return { ok: true, record: record, rev: existing.rev + 1 };
                }
                if (nameTaken(readable(await t.getAll('records')), clean, null)) return { ok: false, error: 'name_taken' };
                let id = null;
                for (let attempt = 0; attempt < 8 && !id; attempt++) {
                    const candidateId = newNamedId();
                    if (!(await t.get('records', candidateId))) id = candidateId;
                }
                if (!id) return { ok: false, error: 'write_failed' };
                const record = model.makeNamedWorkspace(id, clean, layout, Date.now());
                await t.put('records', row(record, writer, 1));
                return { ok: true, record: record, rev: 1 };
            });
        } catch (e) {
            warnPersist('named_write_failed');
            return failure(e);
        }
        if (!result.ok) return result;
        const record = result.record;
        /* The explicit save covers every earlier change of this page to the workspace. */
        const queued = queue.get(record.id);
        if (queued && queued.seq < writer.seq) queue.delete(record.id);
        if (store) dropOwnEntries(store, record.id, writer.seq);
        linkOps += 1;
        if (link && link.id !== record.id && store) dropOwnLink(store, link);
        setAside = null;
        link = { id: record.id, archives: generationOf(record), rev: result.rev };
        if (store) {
            const later = lastSeen !== seenBefore ? parseLayout(lastSeen) : null;
            if (!later) adopt(store, layout, false, false);
            else {
                stage(store, later);
                if (lastWritten === lastSeen) publishLink(store);
            }
        }
        kick();
        announce();
        await refresh();
        return { ok: true, workspace: summary(record) };
    }

    async function prksRenameNamedWorkspace(id, name) {
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        try {
            await ready();
            const result = await run('readwrite', async function (t) {
                const existing = classify(await t.get('records', id), id);
                if (!existing.record) return { ok: false, error: 'not_found' };
                if (nameTaken(readable(await t.getAll('records')), clean, id)) return { ok: false, error: 'name_taken' };
                const r = existing.record;
                const record = model.makeNamedWorkspace(id, clean, r.workspace, r.savedAt, !!r.archived, generationOf(r));
                await t.put('records', row(record, existing.writer, existing.rev));
                return { ok: true, record: record };
            });
            if (!result.ok) return result;
            announce();
            await refresh();
            return { ok: true, workspace: summary(result.record) };
        } catch (e) {
            warnPersist('named_write_failed');
            return failure(e);
        }
    }

    async function prksDuplicateNamedWorkspace(id, name) {
        const clean = model.normalizeWorkspaceName(name);
        if (!clean) return { ok: false, error: 'name_required' };
        /* The source first takes the newest layout owed to it, so the copy and the source agree. */
        if (!(await prksSettleNamedWorkspace(id))) return { ok: false, error: 'write_failed' };
        seq += 1;
        const writer = { page: pageId, seq: seq };
        const store = getStorage();
        let replayed = [];
        let source = null;
        try {
            const result = await run('readwrite', async function (t) {
                await t.get('records', id);
                replayed = await replayIn(t, store, id);
                source = await settled(t, id);
                if (!source.record) return { ok: false, error: 'not_found' };
                if (nameTaken(readable(await t.getAll('records')), clean, null)) return { ok: false, error: 'name_taken' };
                let copyId = null;
                for (let attempt = 0; attempt < 8 && !copyId; attempt++) {
                    const candidateId = newNamedId();
                    if (!(await t.get('records', candidateId))) copyId = candidateId;
                }
                if (!copyId) return { ok: false, error: 'write_failed' };
                const record = model.makeNamedWorkspace(copyId, clean, source.record.workspace, Date.now());
                await t.put('records', row(record, writer, 1));
                return { ok: true, record: record };
            });
            replayDone(store, replayed);
            learned(id, source);
            if (!result.ok) return result;
            announce();
            await refresh();
            return { ok: true, workspace: summary(result.record) };
        } catch (e) {
            warnPersist('named_write_failed');
            return failure(e);
        }
    }

    /** Archive and delete end this page's link and its queued changes to the workspace. */
    function endedHere(id) {
        const store = getStorage();
        queue.delete(id);
        if (store) dropOwnEntries(store, id, Infinity);
        if (link && link.id === id) endLink();
        if (setAside && setAside.id === id) setAside = null;
    }

    async function prksDeleteNamedWorkspace(id) {
        if (!model.isNamedWorkspaceId(id)) return { ok: false, error: 'not_found' };
        try {
            await ready();
            const result = await run('readwrite', async function (t) {
                const existing = classify(await t.get('records', id), id);
                if (!existing.record) return { ok: false, error: 'not_found' };
                await t.delete('records', id);
                await t.delete('obligations', id);
                return { ok: true };
            });
            if (!result.ok) return result;
        } catch (e) {
            warnPersist('named_write_failed');
            return failure(e);
        }
        endedHere(id);
        announce();
        await refresh();
        return { ok: true };
    }

    /**
     * Archiving keeps the workspace but hides it from the list, the palette and cycling; the open tabs stay.
     * The archived value holds the newest layout owed to the workspace, written in the same transaction.
     */
    async function prksSetNamedWorkspaceArchived(id, archived) {
        if (!model.isNamedWorkspaceId(id)) return { ok: false, error: 'not_found' };
        try {
            await ready();
        } catch (e) {
            return failure(e);
        }
        const store = getStorage();
        let result;
        let replayed = [];
        for (let attempt = 0; !result || result.retry; attempt++) {
            /* The archived value takes this page's change and every change other pages left; refused when one cannot be written. */
            if (archived && (attempt === 8 || (!(await drainOwn()) && queue.has(id)))) return { ok: false, error: 'write_failed' };
            try {
                result = await run('readwrite', async function (t) {
                    replayed = [];
                    /* The body starts before the transaction does; checks after the first request see what was written until it started. */
                    await t.get('records', id);
                    /* A change scheduled since the drain goes into the archived value: archive again after it. */
                    if (archived && owesOwn(id)) return { retry: true };
                    if (archived) replayed = await replayIn(t, store, id);
                    const existing = await settled(t, id);
                    if (!existing.record) return { ok: false, error: 'not_found' };
                    const r = existing.record;
                    const archives = generationOf(r) + (archived && !r.archived ? 1 : 0);
                    const record = model.makeNamedWorkspace(id, r.name, r.workspace, r.savedAt, !!archived, archives);
                    await t.put('records', row(record, existing.writer, existing.rev));
                    if (archived) await t.delete('obligations', id);
                    return { ok: true, record: record };
                });
            } catch (e) {
                warnPersist('named_write_failed');
                return failure(e);
            }
        }
        replayDone(store, replayed);
        if (!result.ok) return result;
        if (archived) endedHere(id);
        announce();
        await refresh();
        return { ok: true, workspace: summary(result.record) };
    }

    /** A cancelled switch relinks only the link it set aside. */
    function takeAside(id) {
        const aside = setAside;
        setAside = null;
        return id && aside && aside.id === id ? aside : null;
    }

    /**
     * Links the open layout to a named workspace, or to none with `null`.
     * Changes still pending go to the previous link first. False, with the link unchanged,
     * while the previous workspace has a change of this page it could not take yet;
     * false too when workspace `id` could not be linked (archived, deleted or unread).
     * With `options.restore`, relinks only the workspace a switch set aside, while it still holds.
     * `options.revision` and `options.archives` name the record the open layout came from.
     */
    async function prksSetActiveNamedWorkspace(id, options) {
        const store = getStorage();
        if (!store) return false;
        try {
            await ready();
        } catch (_e) {}
        const restore = !!(options && options.restore);
        const checked = options && Number.isSafeInteger(options.revision) && Number.isSafeInteger(options.archives) ? { revision: options.revision, archives: options.archives } : null;
        const target = id && model.isNamedWorkspaceId(id) ? id : null;
        if (!restore && link && target === link.id) return true;
        const op = ++linkOps;
        if (!(await syncActive())) return false;
        if (op !== linkOps) return false;
        let aside = null;
        let next = target;
        if (restore) {
            aside = takeAside(next);
            next = aside ? aside.id : null;
        } else if (next) {
            setAside = null;
        } else if (link) {
            const left = liveLayout();
            setAside = { id: link.id, archives: link.archives, rev: link.rev, shape: left ? layoutShape(left) : null };
        }
        const outgoing = link;
        link = null;
        if (outgoing) dropOwnLink(store, outgoing);
        if (!next) {
            notifyNamed();
            return true;
        }
        let state = null;
        try {
            state = await run('readwrite', function (t) {
                return settled(t, next);
            });
        } catch (_e) {
            state = null;
        }
        if (op !== linkOps) return false;
        const live = liveLayout();
        if ((!state || state.kind === 'damaged') && aside) {
            /* Unread or damaged, the record cannot show its archive count: the link rests on the one set aside, and the next change checks it. */
            link = { id: next, archives: aside.archives, rev: aside.rev };
            if (live) adopt(store, live, !!aside.shape && layoutShape(live) !== aside.shape, true);
        } else if (!state && checked) {
            link = { id: next, archives: checked.archives, rev: checked.revision };
            if (live) adopt(store, live, true, true);
        } else if (state && state.kind === 'live' && generationOf(state.record) === (aside ? aside.archives : checked ? checked.archives : generationOf(state.record))) {
            /* The open layout came from a revision the record may have left since: a save made meanwhile is not replaced. */
            const held = live && sameLayout(live, state.record.workspace);
            const base = aside ? aside.rev : checked && !held ? Math.min(checked.revision, state.rev) : state.rev;
            link = { id: next, archives: generationOf(state.record), rev: base };
            /* A switch may commit a layout the workspace does not hold (a skipped tab); a cancelled one writes only a layout changed while it waited. */
            if (live) adopt(store, live, aside ? !!aside.shape && layoutShape(live) !== aside.shape : !sameLayout(live, state.record.workspace), true);
        }
        notifyNamed();
        kick();
        return restore || !!link;
    }

    function bindPagehide() {
        if (pagehideBound) return;
        if (typeof root.addEventListener !== 'function') return;
        pagehideBound = true;
        root.addEventListener('pagehide', function () {
            /* The autosave, link and write-ahead entry are written now; the transaction may not finish. */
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
        prksWorkspacePersistenceReady: prksWorkspacePersistenceReady,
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
        PRKS_ACTIVE_WORKSPACE_KEY: ACTIVE_KEY,
        PRKS_UNSAVED_WORKSPACE_KEY_PREFIX: UNSAVED_KEY_PREFIX,
        PRKS_LEGACY_NAMED_WORKSPACE_KEY_PREFIX: LEGACY_NAMED_KEY_PREFIX,
        PRKS_LEGACY_PENDING_WORKSPACE_KEY_PREFIX: LEGACY_PENDING_KEY_PREFIX,
        PRKS_WORKSPACE_DATABASE_NAME: DB_NAME,
        PRKS_WORKSPACE_PERSISTENCE_DEBOUNCE_MS: DEBOUNCE_MS,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
