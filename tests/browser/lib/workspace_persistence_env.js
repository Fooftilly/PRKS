/* Pages of workspace-persistence.js on one shared browser profile, for Node selftests.
 *
 * - `createStorage()`: localStorage with per-call fault hooks.
 * - `createDatabase()`: the IndexedDB the module uses, reduced to what it needs: transactions over all stores,
 *   run one at a time and committed atomically, or aborted. In automatic mode a transaction runs as soon as
 *   the one before it is done. In manual mode the test picks which page's oldest queued transaction runs next,
 *   so transactions of different pages interleave in any order, while one page's run in the order it created them.
 * - `createBus()`: BroadcastChannel; messages are delivered automatically or one at a time.
 * - `loadPage(env)`: a fresh page context running the module against those. A closed page runs nothing more.
 *   The page's last confirmed scope key is `env.scope` (`SCOPE` when not given; null for none).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '../../..');
const SOURCE = fs.readFileSync(path.join(rootDir, 'frontend/js/workspace-persistence.js'), 'utf8');
const NAME_ORDER = fs.readFileSync(path.join(rootDir, 'frontend/js/name-order.js'), 'utf8');
const MODEL = require(path.join(rootDir, 'frontend/js/workspace-model.js'));
const SCOPE = 'IN-test.LIB-test.U-test';

function createStorage() {
    const data = Object.create(null);
    const storage = {
        data: data,
        /* `(op, key, value) => true` makes that call throw, as a full or blocked store does. */
        fail: null,
        get length() {
            return Object.keys(data).length;
        },
        key(i) {
            const keys = Object.keys(data);
            return i < keys.length ? keys[i] : null;
        },
        getItem(k) {
            return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
        },
        setItem(k, v) {
            if (storage.fail && storage.fail('set', k, v)) throw new Error('QuotaExceededError');
            data[k] = String(v);
        },
        removeItem(k) {
            if (storage.fail && storage.fail('remove', k)) throw new Error('blocked');
            delete data[k];
        },
        clear() {
            Object.keys(data).forEach((k) => delete data[k]);
        },
    };
    return storage;
}

/** A page's view of shared storage, with its own fault hook on top of the shared one. A closed page reaches nothing. */
function pageStorage(shared) {
    function open() {
        if (view.closed) throw new Error('page closed');
    }
    const view = {
        fail: null,
        closed: false,
        get length() {
            open();
            return shared.length;
        },
        key: (i) => (open(), shared.key(i)),
        getItem: (k) => (open(), shared.getItem(k)),
        setItem(k, v) {
            open();
            if (view.fail && view.fail('set', k, v)) throw new Error('QuotaExceededError');
            shared.setItem(k, v);
        },
        removeItem(k) {
            open();
            if (view.fail && view.fail('remove', k)) throw new Error('blocked');
            shared.removeItem(k);
        },
    };
    return view;
}

function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
}

function createDatabase() {
    const db = {
        stores: { records: new Map(), obligations: new Map() },
        auto: true,
        /* `(job) => true` aborts that transaction after its body ran, as a full disk does. */
        abort: null,
        /* Called with `{ job, before, after }` for every committed transaction. */
        onCommit: null,
        /* Unavailable: every transaction fails as if IndexedDB could not open. */
        unavailable: false,
        queue: [],
        /* Closed pages: their transactions still commit, but they never hear the outcome. */
        closed: new Set(),
        running: false,
        commits: 0,
    };
    function snapshot(stores) {
        const copy = {};
        Object.keys(stores).forEach((name) => {
            copy[name] = new Map(stores[name]);
        });
        return copy;
    }
    /*
     * As in IndexedDB, the body starts when the transaction is created: code before its first request runs at once,
     * and each request waits until the transaction starts.
     */
    function start(job) {
        let open;
        job.gate = new Promise(function (resolve) {
            open = resolve;
        });
        job.open = open;
        const t = {
            get: async (store, key) => clone((await job.gate)[store].get(key)),
            getAll: async (store) => Array.from((await job.gate)[store].values()).map(clone),
            put: async (store, value) => {
                const staged = await job.gate;
                if (job.mode !== 'readwrite') throw new Error('readonly transaction');
                staged[store].set(value.id, clone(value));
            },
            delete: async (store, key) => {
                const staged = await job.gate;
                if (job.mode !== 'readwrite') throw new Error('readonly transaction');
                staged[store].delete(key);
            },
        };
        job.done = Promise.resolve().then(function () {
            return job.body(t);
        });
        job.done.catch(function () {});
    }
    async function execute(job) {
        const staged = snapshot(db.stores);
        job.open(staged);
        let result;
        let error = null;
        try {
            result = await job.done;
        } catch (e) {
            error = e;
        }
        if (!error && db.abort && db.abort(job)) error = new Error('transaction aborted');
        if (!error && job.mode === 'readwrite') {
            const before = db.stores;
            db.stores = staged;
            db.commits += 1;
            if (db.onCommit) db.onCommit({ job: job, before: before, after: staged });
        }
        if (db.closed.has(job.page)) return;
        if (error) job.reject(error);
        else job.resolve(result);
    }
    async function pump() {
        if (db.running) return;
        db.running = true;
        try {
            while (db.auto && db.queue.length) {
                const job = db.queue.shift();
                await execute(job);
            }
        } finally {
            db.running = false;
        }
    }
    db.handle = function (page) {
        return {
            run(mode, body) {
                if (db.closed.has(page)) return new Promise(function () {});
                if (db.unavailable) return Promise.reject(Object.assign(new Error('unavailable'), { prksUnavailable: true }));
                return new Promise(function (resolve, reject) {
                    const job = { page: page, mode: mode, body: body, resolve: resolve, reject: reject };
                    start(job);
                    db.queue.push(job);
                    if (db.auto) Promise.resolve().then(pump);
                });
            },
        };
    };
    /** Pages with a queued transaction. */
    db.waiting = function () {
        return Array.from(new Set(db.queue.map((job) => job.page)));
    };
    /** Runs the oldest queued transaction of `page`, or of any page. */
    db.runNext = async function (page) {
        const i = page === undefined ? 0 : db.queue.findIndex((job) => job.page === page);
        if (i < 0) return false;
        const job = db.queue.splice(i, 1)[0];
        await execute(job);
        return true;
    };
    /** The page closed: its queued transactions never run. */
    db.drop = function (page) {
        db.queue = db.queue.filter((job) => job.page !== page);
    };
    return db;
}

function createBus() {
    const bus = { channels: [], pending: [], auto: true };
    function deliver(message) {
        bus.channels.forEach(function (ch) {
            if (ch === message.from || ch.closed || typeof ch.onmessage !== 'function') return;
            try {
                ch.onmessage({ data: clone(message.data) });
            } catch (_e) {}
        });
    }
    class Channel {
        constructor(name) {
            this.name = name;
            this.onmessage = null;
            this.closed = false;
            bus.channels.push(this);
        }
        postMessage(data) {
            const message = { from: this, data: data };
            if (bus.auto) setTimeout(() => deliver(message), 0);
            else bus.pending.push(message);
        }
        close() {
            this.closed = true;
        }
    }
    bus.Channel = Channel;
    bus.deliverNext = function (i) {
        if (!bus.pending.length) return false;
        const message = bus.pending.splice(i || 0, 1)[0];
        deliver(message);
        return true;
    };
    return bus;
}

/**
 * Runs the module in a fresh context. `env`: `{ storage, db, bus, now, trace, snapshot, globals, scope, scopeAt, scopeTrusted, databases }`.
 * `databases(name)` picks the database for the name the page opens; without it every name opens `db`.
 * Returns the context; `ctx.storage` is the page's storage view and `ctx.closePage(keepQueued)` ends it.
 * With `keepQueued`, transactions the page already queued still run, as one already started does.
 */
/** The sessionStorage of the page's tab. */
function tabSessionStorage() {
    const data = Object.create(null);
    return {
        getItem: (k) => (k in data ? data[k] : null),
        setItem: (k, v) => { data[k] = String(v); },
        removeItem: (k) => { delete data[k]; },
    };
}

function loadPage(env) {
    const storage = pageStorage(env.storage);
    const ctx = {
        localStorage: storage,
        sessionStorage: tabSessionStorage(),
        prksWorkspaceModel: MODEL,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        console: { warn: function () {} },
        crypto: globalThis.crypto,
        structuredClone: structuredClone,
        prksParseRoute: globalThis.prksParseRoute,
        prksEnglishRouteTitle: globalThis.prksEnglishRouteTitle,
        prksRouteSupportsTile: globalThis.prksRouteSupportsTile,
        prksLastConfirmedScope: function () {
            const key = env.scope === undefined ? SCOPE : env.scope;
            return key ? { key: key, at: env.scopeAt === undefined ? 1 : env.scopeAt, trusted: env.scopeTrusted !== false } : null;
        },
    };
    if (env.bus) {
        ctx.BroadcastChannel = class extends env.bus.Channel {
            constructor(name) {
                super(name);
                this.ownerCtx = ctx;
            }
        };
    }
    ctx.window = ctx;
    const opened = new Set([env.db]);
    ctx.prksWorkspaceBackendForTest = function (name) {
        const db = env.databases ? env.databases(name) : env.db;
        opened.add(db);
        return db.handle(ctx);
    };
    if (env.trace) ctx.prksWorkspaceTraceForTest = (event) => env.trace(ctx, event);
    if (env.snapshot) ctx.prksWorkspaceSnapshot = () => env.snapshot(ctx);
    Object.assign(ctx, env.globals || {});
    vm.createContext(ctx);
    if (env.now) {
        ctx.prksTestNow = env.now;
        vm.runInContext('Date.now = function () { return prksTestNow(); };', ctx);
    }
    vm.runInContext(NAME_ORDER, ctx);
    vm.runInContext(SOURCE, ctx);
    ctx.storage = storage;
    ctx.closePage = function (keepQueued) {
        opened.forEach((db) => {
            if (!keepQueued) db.drop(ctx);
            db.closed.add(ctx);
        });
        storage.closed = true;
        if (env.bus) env.bus.channels.forEach((ch) => { if (ch.ownerCtx === ctx) ch.close(); });
    };
    return ctx;
}

/** Lets every pending microtask and zero-delay timer run, so automatic transactions and messages settle. */
async function settle(rounds) {
    for (let i = 0; i < (rounds || 20); i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

module.exports = { createStorage, createDatabase, createBus, loadPage, settle, MODEL, SCOPE };
