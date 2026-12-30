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
 * Every name this module stores under carries the browser scope key (`frontend/js/browser-scope.js`), so
 * one account never reads another account's layouts. The key is the browser's last confirmed scope, read
 * synchronously because the layout is restored while the page loads; a page without one restores and
 * writes nothing. On a shared device (the copy is not trusted) the page restores the copy's account only in a
 * tab whose session read already confirmed that account, so an offline start in a new tab shows no account's
 * layout. Until the page's session read confirms that scope, the page writes nothing and opens no
 * database. Once the page binds its scope, a page that has none takes the bound one, and a page that
 * restored another account's layouts reloads without restoring that account again. A retired scope stops
 * every read and write.
 *
 * Other workspace modules must not call localStorage or this database themselves.
 */
(function (root) {
    'use strict';

    const STORAGE_KEY = 'prks.workspace.v1';
    const ACTIVE_KEY = 'prks.workspace.active.v1';
    const UNSAVED_KEY_PREFIX = 'prks.workspace.unsaved.v1';
    const DB_NAME = 'prks-workspaces-v1';
    const DB_VERSION = 1;
    const STORES = ['records', 'obligations'];
    const CHANNEL_NAME = 'prks-workspaces';
    /* sessionStorage: `{ key, at }`, the confirmation this tab left, so its reload does not restore it again. */
    const LEFT_SCOPE_KEY = 'prks.workspace.leftScope.v1';
    /* sessionStorage: `{ key }`, the account this tab's session read confirmed, which a shared device may restore. */
    const SHOWN_SCOPE_KEY = 'prks.workspace.shownScope.v1';
    const DEBOUNCE_MS = 200;
    const LEGACY_WRITER = Object.freeze({ page: '', seq: 0 });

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
    let backend = null;
    /* The scope key every stored name carries: undefined until first needed, null for none. */
    let scopeKey;
    let watchingScope = false;
    let scopeDropped = false;
    // The confirmation `scopeKey` was restored under.
    let scopeCopy = null;
    let scopeAnswered = false;
    let decideScope = null;
    const scopeDecision = new Promise(function (resolve) {
        decideScope = resolve;
    });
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

    /** `{ key, at, trusted }` of the last confirmed session, or null. */
    function confirmedCopy() {
        try {
            const copy = typeof root.prksLastConfirmedScope === 'function' ? root.prksLastConfirmedScope() : null;
            return copy && typeof copy.key === 'string' && copy.key ? copy : null;
        } catch (_e) {
            return null;
        }
    }

    /** True when this tab left exactly the confirmation `copy` (it did not change across the reload). Unknown counts as left. */
    function leftCopy(copy) {
        try {
            const session = root.sessionStorage;
            if (!session) return true;
            const left = JSON.parse(session.getItem(LEFT_SCOPE_KEY) || 'null');
            return !!left && left.key === copy.key && left.at === copy.at;
        } catch (_e) {
            return true;
        }
    }

    /** True when this tab's session read confirmed account `key`. Unknown counts as not. */
    function shownHere(key) {
        try {
            const shown = JSON.parse(root.sessionStorage.getItem(SHOWN_SCOPE_KEY) || 'null');
            return !!shown && shown.key === key;
        } catch (_e) {
            return false;
        }
    }

    /** Notes that this tab's session read confirmed account `key`; false when sessionStorage refused it. */
    function markShown(key) {
        try {
            root.sessionStorage.setItem(SHOWN_SCOPE_KEY, JSON.stringify({ key: key }));
            return shownHere(key);
        } catch (_e) {
            return false;
        }
    }

    /**
     * The scope this page's layouts belong to, fixed when first needed, or null. A confirmation this tab already
     * left gives none, so the reload cannot restore it again; a later sign-in of the same account restores it.
     * Without sessionStorage that is unknown, so the page restores nothing.
     */
    function currentScopeKey() {
        if (scopeKey === undefined) {
            scopeKey = null;
            const copy = confirmedCopy();
            if (copy && !leftCopy(copy) && (copy.trusted === true || shownHere(copy.key))) {
                scopeKey = copy.key;
                scopeCopy = copy;
            }
        }
        return scopeKey;
    }

    /** True until the page's session read confirms the scope it stores under: nothing is written or read from the database before. */
    function holding() {
        const scope = root.prksBrowserScope;
        return !scopeAnswered && !!scope && typeof scope.resolve === 'function';
    }

    /** Resolves true once the page may store under its scope, false when it has none. */
    function scopeDecided() {
        if (!holding()) return Promise.resolve(!!currentScopeKey());
        watchScope();
        return scopeDecision;
    }

    function scoped(base) {
        return base + ':' + scopeKey;
    }

    function getStorage() {
        if (!currentScopeKey()) return null;
        try {
            const ls = root.localStorage;
            if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') return scopedStorage(ls);
        } catch (_e) {
            return null;
        }
        return null;
    }

    /** Operations hold the store across awaits: once the scope drops, the store they hold reads and writes nothing. */
    function scopedStorage(ls) {
        return {
            get length() {
                return scopeDropped ? 0 : ls.length;
            },
            key: function (i) {
                return scopeDropped ? null : ls.key(i);
            },
            getItem: function (key) {
                return scopeDropped ? null : ls.getItem(key);
            },
            setItem: function (key, value) {
                if (!scopeDropped) ls.setItem(key, value);
            },
            removeItem: function (key) {
                if (!scopeDropped) ls.removeItem(key);
            },
        };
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
                if (!tab.titleBuiltIn) return tab;
                changed = true;
                if (tab.titleBuiltIn !== 'route') return Object.assign({}, tab, { title: '' });
                // A resolved built-in title is stored in English with its kind: a reader from an older build shows
                // the text, a current one names the tab in the language then active.
                const english = typeof root.prksEnglishRouteTitle === 'function' ? root.prksEnglishRouteTitle(tab.route) : '';
                return Object.assign({}, tab, { title: english || tab.title, titleKind: 'route' });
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

    /** The layout without its tab ids: opening a workspace gives its tabs fresh runtime ids. What a file shows is known only after it loads. */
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
                return Object.assign({}, tab, { id: null, surface: undefined });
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
    function indexedDbBackend(factory, name) {
        let opening = null;
        function open() {
            if (opening) return opening;
            opening = new Promise(function (resolve, reject) {
                const request = factory.open(name, DB_VERSION);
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
            close: function () {
                if (opening) {
                    opening.then(
                        function (db) {
                            db.close();
                        },
                        function () {}
                    );
                }
                opening = null;
            },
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
        if (!currentScopeKey()) return null;
        if (typeof root.prksWorkspaceBackendForTest === 'function') {
            backend = root.prksWorkspaceBackendForTest(scoped(DB_NAME));
            return backend;
        }
        let factory = null;
        try {
            factory = root.indexedDB || null;
        } catch (_e) {}
        if (!factory || typeof factory.open !== 'function') return null;
        backend = indexedDbBackend(factory, scoped(DB_NAME));
        return backend;
    }

    /**
     * Every transaction goes through here. One that wrote another page's change (a settled obligation or a
     * replayed entry) is announced once it commits, whoever started it, and this page reads it again.
     */
    function run(mode, body) {
        if (holding()) {
            return scopeDecided().then(function (ok) {
                return ok ? run(mode, body) : Promise.reject(unavailableError());
            });
        }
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
                /* The transaction may commit after the scope dropped; what follows it must not run. */
                if (scopeDropped) throw unavailableError();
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

    /** `classify`'s answer as the workspace model's decisions read it. */
    function stored(state) {
        if (state.kind !== 'live' && state.kind !== 'archived') return { kind: state.kind };
        return { kind: state.kind, archives: generationOf(state.record), writer: state.writer, rev: state.rev, locked: !!state.record.locked };
    }

    /** A stored obligation as a change, or null when it is unusable. */
    function owedChange(o, id) {
        if (!validObligation(o, id)) return null;
        return { archives: o.archives, base: o.base, writer: { page: o.writer.page, seq: o.writer.seq } };
    }

    /** `r` with `changes`; a changed layout keeps the one that the workspace was last opened or named with. */
    function changedRecord(r, changes) {
        const next = Object.assign({ start: r.start || r.workspace }, r, changes);
        return model.makeNamedWorkspace(next.id, next.name, next.workspace, next.savedAt, next);
    }

    /** Reads record `id`, first applying a change a damaged record could not take once the record reads again. */
    async function settled(t, id) {
        const state = classify(await t.get('records', id), id);
        if (state.kind === 'damaged') return state;
        const o = await t.get('obligations', id);
        if (!o) return state;
        const layout = validObligation(o, id) ? prksValidateWorkspaceSnapshot(o.workspace) : null;
        if (!layout || !model.obligationApplies(stored(state), owedChange(o, id))) {
            await t.delete('obligations', id);
            return state;
        }
        const start = prksValidateWorkspaceSnapshot(o.start);
        const record = changedRecord(state.record, Object.assign({ workspace: layout, savedAt: nextSavedAt(state.record) }, start && { start: start }));
        const writer = { page: o.writer.page, seq: o.writer.seq };
        t.wroteForeign();
        await t.put('records', row(record, writer, state.rev + 1));
        await t.delete('obligations', id);
        return { kind: 'live', record: record, writer: writer, rev: state.rev + 1 };
    }

    /**
     * Decides change `c` (`{ id, archives, base, page, seq, layout }`, with `start` after the workspace was opened). It applies while the record is readable,
     * unarchived, of the change's archive count, and nobody else saved since revision `base`.
     * A replay leaves a change to a damaged record in place; its own page stores it as the record's obligation.
     */
    async function applyChange(t, c, replay) {
        const state = await settled(t, c.id);
        const change = { archives: c.archives, base: c.base, writer: { page: c.page, seq: c.seq } };
        let decision;
        if (state.kind === 'damaged') {
            const o = replay ? null : await t.get('obligations', c.id);
            const owed = owedChange(o, c.id);
            decision = model.decideDamagedChange(change, owed, replay);
            if (decision.outcome === 'owed' && decision.store) {
                /* The opening may have come with an earlier change that this one replaces. */
                const start = c.start || (owed && owed.archives === c.archives && o.start) || undefined;
                await t.put('obligations', { id: c.id, archives: c.archives, base: c.base, writer: change.writer, workspace: c.layout, start: start });
            }
        } else {
            decision = model.decideChange(stored(state), change);
            if (decision.outcome === 'saved' && decision.write) {
                const record = changedRecord(state.record, Object.assign({ workspace: c.layout, savedAt: nextSavedAt(state.record) }, c.start && { start: c.start }));
                if (replay) t.wroteForeign();
                await t.put('records', row(record, change.writer, decision.rev));
                return { outcome: 'saved', rev: decision.rev, wrote: true };
            }
        }
        return decision.rev === undefined ? { outcome: decision.outcome } : { outcome: decision.outcome, rev: decision.rev };
    }

    function summary(record) {
        const active = !!link && record.id === link.id;
        const live = active ? liveLayout() : null;
        const kept = record.locked ? record.workspace : record.start || record.workspace;
        return {
            id: record.id,
            name: record.name,
            savedAt: record.savedAt,
            archived: !!record.archived,
            active: active,
            locked: !!record.locked,
            changed: !!live && !model.samePanes(live, kept),
            layout: record.workspace,
        };
    }

    function sortRecords(records) {
        return records.sort(function (a, b) {
            const byName = root.prksCompareNames(a.name, b.name);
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
        if (channel || !currentScopeKey() || typeof root.BroadcastChannel !== 'function') return;
        try {
            channel = new root.BroadcastChannel(scoped(CHANNEL_NAME));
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
        const seen = model.observeLink(l, stored(state));
        if (seen.ends) endLink();
        else l.rev = seen.rev;
    }

    /* ---- The autosave and the link beside it ---- */

    function discardCorrupt(store) {
        removeKey(store, scoped(STORAGE_KEY));
    }

    function loadSnapshot() {
        const store = getStorage();
        if (!store) return null;
        let rawText = null;
        try {
            rawText = store.getItem(scoped(STORAGE_KEY));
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
        const value = readJson(store, scoped(ACTIVE_KEY));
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
            stored = store.getItem(scoped(STORAGE_KEY));
        } catch (_e) {
            return;
        }
        if (stored !== lastWritten) return;
        const value = { id: link.id, layout: layoutTag(lastWritten) };
        if (link.archives) value.archives = link.archives;
        try {
            store.setItem(scoped(ACTIVE_KEY), JSON.stringify(value));
        } catch (_e) {
            warnPersist('active_write_failed');
        }
    }

    /** Removes the stored link only while it is this page's: beside this page's autosave, naming `l`. */
    function dropOwnLink(store, l) {
        const value = storedLink(store, lastWritten);
        if (value && value.id === l.id && value.archives === l.archives) removeKey(store, scoped(ACTIVE_KEY));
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
        if (holding()) {
            pendingState = state;
            scopeDecided().then(function (ok) {
                if (ok && pendingState) prksScheduleWorkspacePersistence(pendingState);
            });
            return;
        }
        const store = getStorage();
        if (!store) {
            if (scopeKey) warnPersist('unavailable');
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
            removeKey(store, scoped(STORAGE_KEY));
            removeKey(store, scoped(ACTIVE_KEY));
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
                store.setItem(scoped(STORAGE_KEY), text);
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
        return scoped(UNSAVED_KEY_PREFIX) + ':' + page + ':' + n;
    }

    /**
     * Records change `layout` to the linked workspace, write-ahead first, and queues it.
     * `start`: the layout that the workspace was just opened with.
     */
    function stage(store, layout, start) {
        seq += 1;
        const undecided = queue.get(link.id);
        const c = { id: link.id, archives: link.archives, base: link.rev, page: pageId, seq: seq, layout: layout, start: start || (undecided && undecided.start) || null, key: null };
        writeEntry(store, c);
        trace({ type: 'change', id: c.id, archives: c.archives, base: c.base, page: c.page, seq: c.seq, staged: !!c.key, layout: layout, start: c.start });
        queue.set(c.id, c);
    }

    /** Writes change `c`'s write-ahead entry; it covers every older entry of this page for the same workspace. */
    function writeEntry(store, c) {
        const key = unsavedKey(c.page, c.seq);
        try {
            store.setItem(key, JSON.stringify({ version: 1, id: c.id, archives: c.archives, base: c.base, page: c.page, seq: c.seq, workspace: c.layout, start: c.start || undefined }));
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
        storageKeys(store, scoped(UNSAVED_KEY_PREFIX) + ':').forEach(function (key) {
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
        const start = raw.start === undefined ? null : prksValidateWorkspaceSnapshot(raw.start);
        if (!layout) return null;
        return { id: raw.id, archives: raw.archives, base: raw.base, page: raw.page, seq: raw.seq, layout: layout, start: start, key: key };
    }

    /* ---- Startup ---- */

    /** Opens the database, applies changes closed pages left, and decides the restored link. */
    function start() {
        if (started) return started;
        openChannel();
        watchScope();
        const restored = candidate;
        const restoredText = lastWritten;
        const op = linkOps;
        started = replayEntries(null)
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

    /**
     * Compares the scope this page stores under with the scope it binds, once the session read answers. Until
     * then the page writes nothing and reads no database. A retired scope (signed out, or another account
     * signed in) stops every read and write for the life of the page.
     */
    function watchScope() {
        const scope = root.prksBrowserScope;
        if (watchingScope || !scope || typeof scope.resolve !== 'function') return;
        watchingScope = true;
        if (typeof scope.subscribe === 'function') {
            scope.subscribe(function (event) {
                if (event && event.type === 'retired') dropScope();
            });
        }
        const used = currentScopeKey();
        Promise.resolve()
            .then(function () {
                return scope.resolve();
            })
            .then(
                function (bound) {
                    const key = bound && typeof bound.key === 'string' && !retiredScope(scope) ? bound.key : null;
                    let reloads = false;
                    if (key && key === used) {
                        forgetLeftScope();
                        markShown(key);
                    }
                    else if (key && !used) reloads = adoptScope(key);
                    else if (used) reloads = leaveScope(used);
                    else dropScope();
                    answer();
                    /* Browser tests wait for it: a page that reloads never sets it. */
                    if (!reloads) root.__prksWorkspaceScopeSettled = true;
                },
                function () {
                    dropScope();
                    answer();
                }
            );
    }

    function retiredScope(scope) {
        try {
            return typeof scope.isRetired === 'function' && scope.isRetired();
        } catch (_e) {
            return true;
        }
    }

    function answer() {
        scopeAnswered = true;
        decideScope(!!scopeKey);
    }

    /**
     * A page that loaded without a scope stores its layouts under the scope it bound. It restored nothing, so it
     * shows no other account's layouts. When that scope has a saved layout, its default layout must not replace
     * the saved one: the page reloads when the reload restores it, and else stores nothing. Returns true when it
     * reloads.
     */
    function adoptScope(key) {
        if (scopeDropped) return false;
        const shown = markShown(key);
        if (hasAutosave(key)) {
            const copy = confirmedCopy();
            const reloads = !!copy && copy.key === key && !leftCopy(copy) && (copy.trusted === true || shown) && reload();
            dropScope();
            return reloads;
        }
        scopeKey = key;
        forgetLeftScope();
        openChannel();
        replayEntries(null).then(refresh);
        return false;
    }

    function hasAutosave(key) {
        try {
            return !!root.localStorage.getItem(STORAGE_KEY + ':' + key);
        } catch (_e) {
            return false;
        }
    }

    function reload() {
        if (typeof root.prksWorkspaceReloadForTest === 'function') root.prksWorkspaceReloadForTest();
        else if (root.location && typeof root.location.reload === 'function') root.location.reload();
        else return false;
        return true;
    }

    /**
     * The page restored the layouts of scope `used`, but another account (or nobody) holds the session. It stops
     * reading and writing them, and reloads, so the open tabs of `used` leave the page; the reload in this tab
     * does not restore `used` again. Returns true when it reloads.
     */
    function leaveScope(used) {
        const left = scopeCopy && scopeCopy.key === used ? scopeCopy : null;
        dropScope();
        try {
            root.sessionStorage.removeItem(SHOWN_SCOPE_KEY);
        } catch (_e) {}
        try {
            root.sessionStorage.setItem(LEFT_SCOPE_KEY, JSON.stringify({ key: used, at: left ? left.at : null }));
        } catch (_e) {
            return false;
        }
        return reload();
    }

    /** Stops reading and writing the page's scoped stores for the life of the page. */
    function dropScope() {
        scopeDropped = true;
        scopeKey = null;
        linkOps += 1;
        if (backend && typeof backend.close === 'function') backend.close();
        backend = null;
        link = null;
        candidate = null;
        queue = new Map();
        ownEntries = [];
        setAside = null;
        pendingState = null;
        clearTimer();
        if (channel) {
            try {
                channel.close();
            } catch (_e) {}
            channel = null;
        }
        cache = [];
        notifyNamed();
    }

    /** The names this module stores under for scope `key`, for a removal of the scope's stores. */
    function storedNames(key) {
        return {
            databases: [DB_NAME + ':' + key],
            keys: [STORAGE_KEY + ':' + key, ACTIVE_KEY + ':' + key],
            prefixes: [UNSAVED_KEY_PREFIX + ':' + key + ':'],
        };
    }

    /**
     * The named workspaces of scope `key` and the changes pages left for them. The user saved them on purpose
     * and the server has no copy, so a session that only ended keeps them; the autosaved layout goes.
     */
    function savedNames(key) {
        return {
            databases: [DB_NAME + ':' + key],
            keys: [],
            prefixes: [UNSAVED_KEY_PREFIX + ':' + key + ':'],
        };
    }

    /** One mark (id, revision and content) for each named workspace of this scope, or null when the database cannot be read. */
    async function prksSavedWorkspaceIds() {
        try {
            await start();
            const rows = await run('readonly', function (t) {
                return t.getAll('records');
            });
            /* A mark carries the content: an Update or a rename keeps the id, and the sign-out must ask again. */
            return (rows || []).map(function (value, i) {
                try {
                    return JSON.stringify(value && typeof value.id === 'string'
                        ? [value.id, value.rev, value.record] : ['unreadable', i, value]);
                } catch (_e) {
                    return 'unreadable:' + i;
                }
            });
        } catch (_e) {
            return null;
        }
    }

    function forgetLeftScope() {
        try {
            if (root.sessionStorage) root.sessionStorage.removeItem(LEFT_SCOPE_KEY);
        } catch (_e) {}
    }

    /** A reload links its workspace only while that workspace holds the restored layout: a reload never links an older one. A locked one takes no layout. */
    function adoptRestored(restored, state, text) {
        const layout = parseLayout(text);
        if (state.kind !== 'live' || generationOf(state.record) !== restored.archives || !layout) return;
        if (!state.record.locked && !sameLayout(layout, state.record.workspace)) return;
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
            else removeKey(store, scoped(ACTIVE_KEY));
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
        if (holding()) {
            return scopeDecided().then(function (ok) {
                return ok ? prksFlushWorkspacePersistence() : false;
            });
        }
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
        if (holding()) return;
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
        removeKey(store, scoped(STORAGE_KEY));
        removeKey(store, scoped(ACTIVE_KEY));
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
        return start();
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
     * `start` is the layout that the workspace was just opened with. With `autosave`, the autosave takes it now too. The link is stored only beside an autosave that holds it.
     */
    function adopt(store, layout, stageIt, autosave, start) {
        const text = JSON.stringify(layout);
        lastSeen = text;
        if (stageIt && link) stage(store, layout, start);
        if (autosave) {
            let stored = null;
            try {
                stored = store.getItem(scoped(STORAGE_KEY));
            } catch (_e) {}
            try {
                if (stored !== text) store.setItem(scoped(STORAGE_KEY), text);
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
                    if (existing.record.locked) return { ok: false, error: 'locked' };
                    const record = changedRecord(existing.record, { workspace: layout, savedAt: nextSavedAt(existing.record), start: null });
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
                const record = changedRecord(r, { name: clean });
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
                    const archives = model.archivesAfter(generationOf(r), !!r.archived, !!archived);
                    const record = changedRecord(r, { archived: !!archived, archives: archives });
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

    /**
     * A locked workspace opens the same way every time: the open layout is not saved into it.
     * It is locked with the newest layout owed to it. Unlocked while open, it takes the open layout.
     */
    async function prksSetNamedWorkspaceLocked(id, locked) {
        if (!model.isNamedWorkspaceId(id)) return { ok: false, error: 'not_found' };
        if (locked && !(await prksSettleNamedWorkspace(id))) return { ok: false, error: 'write_failed' };
        let result;
        try {
            await ready();
            result = await run('readwrite', async function (t) {
                const existing = await settled(t, id);
                if (!existing.record) return { ok: false, error: 'not_found' };
                const record = changedRecord(existing.record, Object.assign({ locked: !!locked }, locked && { start: null }));
                await t.put('records', row(record, existing.writer, existing.rev));
                return { ok: true, record: record };
            });
        } catch (e) {
            warnPersist('named_write_failed');
            return failure(e);
        }
        if (!result.ok) return result;
        const store = getStorage();
        let unsaved = false;
        const live = !locked && store && link && link.id === id ? liveLayout() : null;
        if (live) {
            stage(store, live);
            unsaved = !(await kick()) && queue.has(id);
        }
        announce();
        await refresh();
        /* It is unlocked, but the open layout still waits for a write. */
        if (unsaved) return { ok: false, error: 'write_failed' };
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
        if (scopeDropped) return false;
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
        const held = !!live && !!state && state.kind === 'live' && sameLayout(live, state.record.workspace);
        const decision = model.decideSwitchLink(state && stored(state), aside, checked, live ? layoutShape(live) : null, held);
        if (decision.linked) {
            link = { id: next, archives: decision.archives, rev: decision.rev };
            /* Opened: the workspace now starts from this layout. */
            const opened = !restore && live && !!state && !!state.record && !!state.record.start;
            if (live) adopt(store, live, decision.stage || opened, true, restore ? null : live);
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
        prksSetNamedWorkspaceLocked: prksSetNamedWorkspaceLocked,
        prksActiveNamedWorkspaceId: prksActiveNamedWorkspaceId,
        prksSetActiveNamedWorkspace: prksSetActiveNamedWorkspace,
        prksSubscribeNamedWorkspaces: prksSubscribeNamedWorkspaces,
        prksSavedWorkspaceIds: prksSavedWorkspaceIds,
        /* Only for removing a retired scope's stores (`browser-scope.js`). */
        prksWorkspaceStoredNames: storedNames,
        prksWorkspaceSavedNames: savedNames,
        PRKS_WORKSPACE_PERSISTENCE_DEBOUNCE_MS: DEBOUNCE_MS,
    };

    // Not on root: a page write through these names would skip this module's rules.
    const storageNames = {
        PRKS_WORKSPACE_PERSISTENCE_KEY: STORAGE_KEY,
        PRKS_ACTIVE_WORKSPACE_KEY: ACTIVE_KEY,
        PRKS_UNSAVED_WORKSPACE_KEY_PREFIX: UNSAVED_KEY_PREFIX,
        PRKS_WORKSPACE_DATABASE_NAME: DB_NAME,
        PRKS_WORKSPACE_CHANNEL_NAME: CHANNEL_NAME,
        PRKS_WORKSPACE_LEFT_SCOPE_KEY: LEFT_SCOPE_KEY,
        PRKS_WORKSPACE_SHOWN_SCOPE_KEY: SHOWN_SCOPE_KEY,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = Object.assign({}, api, storageNames);
    }
})(typeof window !== 'undefined' ? window : globalThis);
