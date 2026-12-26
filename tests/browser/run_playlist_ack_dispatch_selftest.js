"use strict";
/* The production Playlist API wrapper -> local durable operation -> sync
 * coordinator -> ACK validator/reconciler -> renderable cache contract.
 * Previously three Chromium E2Es invoked these wrappers with page.evaluate
 * but inspected only disposable IndexedDB cache footprints. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require("node:assert/strict");
let checks = 0;
const assert = Object.assign(
    (...args) => { checks++; return strict(...args); },
    {
        equal(...args) { checks++; return strict.equal(...args); },
        notEqual(...args) { checks++; return strict.notEqual(...args); },
        deepEqual(...args) { checks++; return strict.deepEqual(...args); },
        fail(...args) { checks++; return strict.fail(...args); },
    });
// The Unit/API runner sets cwd to the repository root; use fixed repository paths.
const fs = require("node:fs");
const {createFakeIndexedDBFactory} = require("./lib/fake_indexeddb.js");
const {createPrksLocalStore} = require("../../frontend/js/local-store.js");
const readOrder = require("./lib/read_order.js");

const entities = new Map(), lists = new Map();
const entityKey = (kind, id) => kind + ":" + id;
const cache = {
    isAvailable: async () => true,
    getEntity: async (kind, id) => entities.get(entityKey(kind, id)) || null,
    // The read order is kept, as offline-store.js keeps it: the ACK ordering rule reads it.
    putEntity: async (kind, id, value, revision, readOrder) => {
        entities.set(entityKey(kind, id), {value, cachedAt: 1, sourceRevision: revision, readOrder: readOrder || null});
        return true;
    },
    updateEntity: async (kind, id, merge) => {
        const held = entities.get(entityKey(kind, id));
        const next = merge(held ? held.value : null);
        if (next != null) entities.set(entityKey(kind, id), {value: next, cachedAt: 1, sourceRevision: "",
            readOrder: held ? held.readOrder : null});
        return true;
    },
    deleteEntity: async (kind, id) => { entities.delete(entityKey(kind, id)); return true; },
    getEntitiesByKind: async kind => [...entities.entries()]
        .filter(([k]) => k.startsWith(kind + ":"))
        .map(([k, value]) => ({id: k.slice(kind.length + 1), ...value})),
    deleteEntitiesByKind: async kind => {
        for (const k of [...entities.keys()]) if (k.startsWith(kind + ":")) entities.delete(k);
        return true;
    },
    getList: async key => lists.get(key) || null,
    putList: async (key, value, revision, readOrder) => {
        lists.set(key, {value, cachedAt: 1, sourceRevision: revision, readOrder: readOrder || null});
        return true;
    },
    deleteList: async key => { lists.delete(key); return true; },
};
globalThis.createPrksOfflineStore = () => cache;
// Create the real offline-runtime singleton on this seeded disposable store.
const offline = require("../../frontend/js/offline-runtime.js");
require("../../frontend/js/i18n.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/folder-state.js");
require("../../frontend/js/playlist-state.js");
globalThis.window = globalThis;

/* The browser binds these wrappers on window. Node imports the same actual
 * production functions through CommonJS exports, without code-string execution.
 * This shim represents the app.js store lookup, not playlist save logic. */
globalThis.prksDurableOperationsOrNone = async () => {
    try {
        const sync = globalThis.prksSync;
        return sync && sync.store ? await sync.store.listOperations() : [];
    } catch (_error) { return []; }
};
const {updatePlaylist, reorderPlaylist, createPlaylist, addWorkToPlaylist, removeWorkFromPlaylist} =
    require("../../frontend/js/components/playlists.js");
// Reuse the exact production predicates from the existing 102-case shape test.
const validation = require("./run_offline_read_model_shape_selftest.js");
const syncSource = fs.readFileSync("frontend/js/sync-runtime.js", "utf8");
const registryStart = syncSource.indexOf("runtime = createRuntime({ store, online,");
const registryEnd = syncSource.indexOf("\n        lock:", registryStart);
assert(registryStart >= 0 && registryEnd > registryStart, "production sync registry");
const registry = syncSource.slice(registryStart, registryEnd);
for (const mapping of [
    "SET_PLAYLIST_FIELD: root.prksPlaylistFieldSyncHandler,",
    "REORDER_PLAYLIST_ITEMS: root.prksPlaylistOrderSyncHandler,",
]) {
    assert.equal(registry.split(mapping).length - 1, 1,
        "production registry must dispatch " + mapping);
}
const ID = "PL-SAVED", W1 = "W-1", W2 = "W-2", OTHER = "W-OTHER";
let nextId = 0;
const uuid = () => "00000000-0000-4000-8000-" +
    (++nextId).toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
const item = (id, position) => ({
    id, title: id, author_text: "", published_date: "", position,
});
/* `order` is the queue watermark of the server read the seed stands for. */
async function seed(order) {
    entities.clear();
    lists.clear();
    const putEntity = (kind, id, value) => cache.putEntity(kind, id, value, "", order);
    const row = {id: ID, title: "Original title",
        description: "Old description", original_url: null, item_count: 2};
    const detail = {...row, items: [item(W1, 0), item(W2, 1)]};
    const control = {id: "PL-CONTROL", title: "Unchanged",
        description: "", original_url: null, item_count: 0};
    await cache.putList("playlists:index", [row, control], "", order);
    await putEntity("playlist", ID, detail);
    await putEntity("playlist", control.id, {...control, items: []});
    await putEntity("playlist-state", ID, globalThis.prksNewPlaylistState(ID));
    // The pair an online Edit read together, which an offline Edit pins.
    await putEntity("playlist-edit-base", ID, {playlist_id: ID, fields: {
        title: {value: "Original title", revision: 0},
        description: {value: "Old description", revision: 0},
        original_url: {value: "", revision: 0},
    }});
    // The order and its revision an online read held together, which an offline drag measures from.
    await putEntity("playlist-order-base", ID, {playlist_id: ID, work_ids: [W1, W2], revision: 0});
    for (const id of [W1, W2, OTHER]) {
        await putEntity("work", id, {id, playlist_id: id === OTHER ? null : ID});
    }
    await putEntity("concept", "C-1", {id: "C-1"});
    await cache.putList("concepts:index", [{id: "C-1"}], "", order);
    assert(validation.prksIsPlaylistsIndexShape((await cache.getList("playlists:index")).value));
    assert(validation.prksIsPlaylistShape((await cache.getEntity("playlist", ID)).value, ID));
}
async function waitForRetirement(store) {
    for (let i = 0; i < 80; i++) {
        if (!(await store.listOperations()).length) return;
        await tick();
    }
    assert.fail("ACK did not retire the durable Playlist operation");
}
async function scenario(name, write, expectedOperations = 1) {
    const local = createPrksLocalStore({dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid});
    // The seed stands for a server read finished before the edit.
    readOrder.useQueue(local);
    await local.getOrCreateDeviceId();
    const watermark = await local.readWatermark();
    assert(watermark, "the queue fences reads");
    await seed(watermark);
    const envelopes = [], events = [];
    let reconciled = 0;
    // Only the network READ adapter is stubbed; it returns the same validated
    // cache that a cold offline client would read, not a guessed revision.
    const originalRead = globalThis.prksOfflineReadEntity;
    const originalField = globalThis.prksOfflineReconcilePlaylistField;
    const originalOrder = globalThis.prksOfflineReconcilePlaylistOrder;
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        const r = await cache.getEntity(kind, id);
        return {value: r ? r.value : null, source: r ? "cache" : "unavailable"};
    };
    globalThis.prksOfflineReconcilePlaylistField = async (...args) => {
        reconciled++;
        return originalField(...args);
    };
    globalThis.prksOfflineReconcilePlaylistOrder = async (...args) => {
        reconciled++;
        return originalOrder(...args);
    };
    const runtime = globalThis.createPrksSyncRuntime({
        store: local, online: () => true,
        handlers: {
            SET_PLAYLIST_FIELD: globalThis.prksPlaylistFieldSyncHandler,
            REORDER_PLAYLIST_ITEMS: globalThis.prksPlaylistOrderSyncHandler,
        },
        request: async (_url, request) => {
            const op = JSON.parse(request.body);
            envelopes.push(op);
            const data = op.operation === "REORDER_PLAYLIST_ITEMS"
                ? {code: "ACKNOWLEDGED", changed: true, playlist_id: ID,
                    server_revision: 1, work_ids: [W2, W1]}
                : {code: "ACKNOWLEDGED", changed: true, playlist_id: ID,
                    field: op.payload.field, server_revision: 1, value_omitted: true};
            return {ok: true, status: 200, json: async () => data};
        },
    });
    globalThis.prksSync = runtime;
    const unsubscribe = runtime.subscribe(e => {if (e && e.acknowledged) events.push(e);});
    try {
        const before = offline.prksOfflineDomainGeneration("playlists");
        await write();
        await waitForRetirement(local);
        assert.equal(envelopes.length, expectedOperations,
            name + " sends exactly the expected durable envelopes");
        assert.equal(events.length, expectedOperations, name + " emits every ACK");
        assert.deepEqual(events.map(e => e.op.op_id), envelopes.map(e => e.op_id),
            name + " emits matching operation identities in order");
        assert.equal(reconciled, expectedOperations,
            name + " dispatches each operation through production handlers");
        const state = (await cache.getEntity("playlist-state", ID)).value;
        const detail = (await cache.getEntity("playlist", ID)).value;
        assert(validation.prksIsPlaylistShape(detail, ID), name + " keeps detail renderable");
        assert.deepEqual((await cache.getEntity("playlist", "PL-CONTROL")).value.items, []);
        for (const k of ["concepts:index"]) {
            assert(await cache.getList(k), name + " unrelated domain list retained");
        }
        assert(await cache.getEntity("concept", "C-1"), name + " unrelated entity retained");
        return {before, state, detail, envelope: envelopes[0], envelopes};
    } finally {
        unsubscribe();
        runtime.stop();
        delete globalThis.prksSync;
        globalThis.prksOfflineReadEntity = originalRead;
        globalThis.prksOfflineReconcilePlaylistField = originalField;
        globalThis.prksOfflineReconcilePlaylistOrder = originalOrder;
    }
}
/* What an edit session pins when it opens on the cached detail (#894). */
async function editBase(id) {
    const detail = (await cache.getEntity("playlist", id)).value;
    const base = await globalThis.prksPinPlaylistEdit(id, {
        title: detail.title || "", description: detail.description || "",
        original_url: detail.original_url || "",
    });
    assert(base, "the edit session pins a base");
    return base;
}
async function main() {
    await scenario("description", async () => {
        await updatePlaylist(ID, {description: "New description"}, {base: await editBase(ID)});
    }).then(async ({before, state, detail, envelope}) => {
        assert.equal(envelope.operation, "SET_PLAYLIST_FIELD");
        assert.deepEqual(envelope.payload, {field: "description", value: "New description"});
        assert.equal(detail.description, "New description");
        assert.equal(state.fields.description.revision, 1);
        assert.deepEqual((await cache.getEntity("playlist-edit-base", ID)).value.fields.description,
            {value: "New description", revision: 1, ackOp: envelope.op_id},
            "the offline edit base moves along its own ACK, stamped with it");
        const list = (await cache.getList("playlists:index")).value;
        assert(validation.prksIsPlaylistsIndexShape(list));
        assert.equal(list[0].description, "New description");
        assert(await cache.getEntity("work", W1), "description retains member Work");
        assert(await cache.getEntity("work", OTHER));
        assert.equal(offline.prksOfflineDomainGeneration("playlists"), before + 1);
    });
    await scenario("title", async () => {
        // Original Chromium case changed both title and description in one
        // wrapper call. Keep the two independent durable operations, ACKs and
        // revision fences; testing only title would silently lose coverage.
        await updatePlaylist(ID,
            {title: "Renamed title", description: ""}, {base: await editBase(ID)});
    }, 2).then(async ({state, detail, envelopes}) => {
        assert.deepEqual(envelopes.map(e => e.operation),
            ["SET_PLAYLIST_FIELD", "SET_PLAYLIST_FIELD"]);
        assert.deepEqual(envelopes.map(e => e.payload), [
            {field: "title", value: "Renamed title"},
            {field: "description", value: ""},
        ]);
        assert.equal(detail.title, "Renamed title");
        assert.equal(detail.description, "");
        assert.equal(state.fields.title.revision, 1);
        assert.equal(state.fields.description.revision, 1);
        const list = (await cache.getList("playlists:index")).value;
        assert(validation.prksIsPlaylistsIndexShape(list));
        assert.equal(list[0].title, "Renamed title");
        assert.equal(list[0].description, "");
        assert.equal(await cache.getEntity("work", W1), null, "title evicts first member Work");
        assert.equal(await cache.getEntity("work", W2), null, "title evicts second member Work");
        assert(await cache.getEntity("work", OTHER), "title keeps outside Work");
    });
    await scenario("reorder", async () => {
        await reorderPlaylist(ID, [W2, W1]);
    }).then(async ({state, detail, envelope}) => {
        assert.equal(envelope.operation, "REORDER_PLAYLIST_ITEMS");
        assert.deepEqual(envelope.payload.work_ids, [W2, W1]);
        assert.deepEqual(detail.items.map(x => x.id), [W2, W1]);
        assert.equal(state.order_revision, 1);
        assert.deepEqual((await cache.getEntity("playlist-order-base", ID)).value,
            {playlist_id: ID, work_ids: [W2, W1], revision: 1}, "the order base moves along its own ACK");
        assert.equal(await cache.getList("playlists:index"), null,
            "reorder fences stale index, not detail");
        assert(await cache.getEntity("work", W1), "reorder keeps member Work");
        assert(await cache.getEntity("work", W2), "reorder keeps second member Work");
        assert(await cache.getEntity("work", OTHER), "reorder keeps outside Work");
    });
    /* An ACK older than the held revisions must not pair its value with
     * them: the body is dropped for the next read, the revisions kept. */
    readOrder.install();
    await seed(readOrder.watermark());
    {
        const state = globalThis.prksNewPlaylistState(ID);
        state.fields.description = {revision: 5};
        await cache.putEntity("playlist-state", ID, state, "");
        const ok = await globalThis.prksOfflineReconcilePlaylistField(
            {playlist_id: ID, field: "description", server_revision: 1, changed: true},
            readOrder.operation({payload: {field: "description", value: "Late"}}));
        assert.equal(ok, true, "the stale ACK still retires");
        assert.equal((await cache.getEntity("playlist-state", ID)).value.fields.description.revision, 5,
            "the newer revision stays");
        assert.equal(await cache.getEntity("playlist", ID), null,
            "the body is dropped rather than given the older value");
        assert.equal(await cache.getList("playlists:index"), null,
            "a catalogue read before the newer revision is dropped, not given the older value");
    }
    /* A body write that fails still evicts the member Works: the retry has no body to name them. */
    readOrder.install();
    await seed(readOrder.watermark());
    {
        const put = cache.putEntity;
        cache.putEntity = async (kind, ...rest) => kind === "playlist" ? false : put(kind, ...rest);
        let ok;
        try {
            ok = await globalThis.prksOfflineReconcilePlaylistField(
                {playlist_id: ID, field: "title", server_revision: 1, changed: true},
                readOrder.operation({base_revision: 0, payload: {field: "title", value: "Renamed"}}));
        } finally {
            cache.putEntity = put;
        }
        assert.equal(ok, false, "the ACK is retried");
        assert.equal(await cache.getEntity("playlist", ID), null, "the unpatched body is dropped");
        assert.equal(await cache.getEntity("work", W1), null, "and the member Works are evicted first");
        assert.equal(await cache.getEntity("work", W2), null);
    }
    /* A Work that could not be evicted keeps the body: the retry needs its member list. */
    readOrder.install();
    await seed(readOrder.watermark());
    {
        const put = cache.putEntity, remove = cache.deleteEntity;
        cache.putEntity = async (kind, ...rest) => kind === "playlist" ? false : put(kind, ...rest);
        cache.deleteEntity = async (kind, id) => kind === "work" && id === W1 ? false : remove(kind, id);
        const ack = () => globalThis.prksOfflineReconcilePlaylistField(
            {playlist_id: ID, field: "title", server_revision: 1, changed: true},
            readOrder.operation({base_revision: 0, payload: {field: "title", value: "Renamed"}}));
        let first;
        try {
            first = await ack();
        } finally {
            cache.putEntity = put;
            cache.deleteEntity = remove;
        }
        assert.equal(first, false, "the ACK is retried");
        assert(await cache.getEntity("playlist", ID), "the body that names the members is kept");
        assert(await cache.getEntity("work", W1), "the Work that could not be evicted is still cached");
        assert.equal(await ack(), true, "the retry finishes");
        assert.equal(await cache.getEntity("work", W1), null, "and evicts it");
    }
    /* Behind newer revisions too, the body is dropped only after its Works are evicted. */
    readOrder.install();
    await seed(readOrder.watermark());
    {
        const state = globalThis.prksNewPlaylistState(ID);
        state.fields.title = {revision: 5};
        await cache.putEntity("playlist-state", ID, state, "");
        const remove = cache.deleteEntity;
        cache.deleteEntity = async (kind, id) => kind === "work" && id === W1 ? false : remove(kind, id);
        const ack = () => globalThis.prksOfflineReconcilePlaylistField(
            {playlist_id: ID, field: "title", server_revision: 1, changed: true},
            readOrder.operation({base_revision: 0, payload: {field: "title", value: "Late"}}));
        let first;
        try {
            first = await ack();
        } finally {
            cache.deleteEntity = remove;
        }
        assert.equal(first, false, "the ACK is retried");
        assert(await cache.getEntity("playlist", ID), "the body that names the members is kept");
        assert.equal(await ack(), true, "the retry finishes");
        assert.equal(await cache.getEntity("work", W1), null, "and evicts the Work");
        assert.equal(await cache.getEntity("playlist", ID), null, "before it drops the older body");
    }
    /* A Playlist created here is known at revision 0, so the open editor's
     * next Save is measured from its first field ACK. */
    {
        const NEW = "PL-NEW";
        assert(await globalThis.prksOfflineReconcileCreatedPlaylist({playlist_id: NEW, changed: true,
            playlist: {id: NEW, title: "Talks", description: "", original_url: null, item_count: 0}}));
        assert.deepEqual((await cache.getEntity("playlist-edit-base", NEW)).value.fields.title,
            {value: "Talks", revision: 0}, "the create seeds the pair");
        assert(await globalThis.prksOfflineReconcilePlaylistField(
            {playlist_id: NEW, field: "title", server_revision: 1, changed: true},
            {op_id: "op-seminars", base_revision: 0, payload: {field: "title", value: "Seminars"},
                created_at: new Date().toISOString()}));
        assert.deepEqual((await cache.getEntity("playlist-edit-base", NEW)).value.fields.title,
            {value: "Seminars", revision: 1, ackOp: "op-seminars"}, "the first field ACK moves it");
        /* An online read published the ACK revision before the ACK landed. */
        await cache.putEntity("playlist-edit-base", NEW, {playlist_id: NEW, fields: Object.assign(
            {}, (await cache.getEntity("playlist-edit-base", NEW)).value.fields,
            {description: {value: "Read", revision: 1}})});
        assert(await globalThis.prksOfflineReconcilePlaylistField(
            {playlist_id: NEW, field: "description", server_revision: 1, changed: true},
            {op_id: "op-desc", base_revision: 0, payload: {field: "description", value: "Read"},
                created_at: new Date().toISOString()}));
        assert.deepEqual((await cache.getEntity("playlist-edit-base", NEW)).value.fields.description,
            {value: "Read", revision: 1, ackOp: "op-desc"}, "an ACK at the read revision stamps that entry");
        /* A whitespace-only save is a no-op: the server keeps revision 1. */
        assert(await globalThis.prksOfflineReconcilePlaylistField(
            {playlist_id: NEW, field: "description", server_revision: 1, changed: false},
            {op_id: "op-noop", base_revision: 1, payload: {field: "description", value: "Read "},
                created_at: new Date().toISOString()}));
        assert.equal((await cache.getEntity("playlist-edit-base", NEW)).value.fields.description.ackOp, "op-desc",
            "a no-op ACK at that revision keeps the stamp of the write that produced it");
        const remove = cache.deleteEntity;
        cache.deleteEntity = async (kind, id) => kind === "playlist-edit-base" ? false : remove(kind, id);
        try {
            assert.equal(await globalThis.prksOfflineReconcileDeletedPlaylist({playlist_id: NEW}), false,
                "a pair that could not be dropped keeps the delete ACK for a retry");
        } finally {
            cache.deleteEntity = remove;
        }
        assert(await globalThis.prksOfflineReconcileDeletedPlaylist({playlist_id: NEW}));
        assert.equal(await cache.getEntity("playlist-edit-base", NEW), null, "a delete drops the pair");
    }
    await reconcilerEdges();
    await aSweepDuringAnOrderReadKeepsNoPair();
    await eachPlaylistAckMovesOnlyThePlaylistDomain();
    await removalFollowsTheWaitingMove();
    console.log("All " + checks + " Playlist ACK-through-sync checks passed");
}
/* A membership ACK sweeps every order pair while an online order read is
 * between its reads: the pair those reads form predates the sweep, and is
 * not kept (#1565 review). */
async function aSweepDuringAnOrderReadKeepsNoPair() {
    readOrder.install();
    await seed(readOrder.watermark());
    entities.delete("playlist-order-base:" + ID);
    const original = globalThis.prksOfflineReadEntity;
    let stateReads = 0;
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        if (kind === "playlist-state") {
            stateReads += 1;
            if (stateReads === 2) {
                assert.equal(await globalThis.prksOfflineReconcileWorkPlaylist(
                    {work_id: W1, changed: true, server_revision: 2, playlist_id: "", playlist_title: ""},
                    readOrder.operation({base_revision: 1, payload: {playlist_id: ""}})), true);
            }
            return {value: globalThis.prksNewPlaylistState(ID), source: "server"};
        }
        return {value: {id, title: "T", description: "", original_url: null, item_count: 2,
            items: [item(W1, 0), item(W2, 1)]}, source: "server"};
    };
    try {
        assert.deepEqual(await globalThis.prksAcknowledgedPlaylistOrder(ID, []), {work_ids: [W1, W2], revision: 0},
            "the read still answers the pair it read");
        assert.equal(stateReads, 2);
        assert.equal(await cache.getEntity("playlist-order-base", ID), null, "but does not keep it");
    } finally {
        globalThis.prksOfflineReadEntity = original;
    }
}

/* The reconciler cases a drained queue rarely reaches, on a runtime of its
 * own whose request this test answers (#1565 review). */
async function reconcilerEdges() {
    /* Pending answers by path: a dropped Work is re-read at once, too. */
    const answers = new Map();
    let runtime = null;
    const op = (base, payload) => ({op_id: "op-" + (++nextId), base_revision: base, payload,
        created_at: new Date().toISOString()});
    /* A runtime per case: its fences last as long as the page does. */
    const reset = async () => {
        answers.clear();
        runtime = offline.createPrksOfflineRuntime({store: cache, window: null, syncOrder: null,
            setTimeout: () => 0, clearTimeout: () => {},
            prksRequest: path => new Promise(resolve => {
                answers.set(path, (answers.get(path) || []).concat([resolve]));
            })});
        await seed(null);
        await cache.putEntity("work-playlist-state", W1, {work_id: W1, playlist_id: ID, revision: 1}, "");
    };
    const held = async (kind, id) => { const r = await cache.getEntity(kind, id); return r ? r.value : null; };

    /* Another device made the same order first: no change, at a newer revision. */
    await reset();
    assert.equal(await runtime.reconcilePlaylistOrder({playlist_id: ID, changed: false, server_revision: 0},
        op(0, {work_ids: [W1, W2]})), true);
    assert(await held("playlist-order-base", ID), "a no-change answer at the base revision keeps the pair");
    assert.equal(await runtime.reconcilePlaylistOrder({playlist_id: ID, changed: false, server_revision: 3},
        op(0, {work_ids: [W2, W1]})), true);
    assert.equal(await held("playlist-order-base", ID), null,
        "an answer with no order past the base revision drops the pair");
    assert.equal(await held("playlist", ID), null, "and the detail that matched it");

    /* An order-less answer older than the kept pair proves nothing about it. */
    await reset();
    await cache.putEntity("playlist-order-base", ID, {playlist_id: ID, work_ids: [W2, W1], revision: 9}, "");
    await cache.putEntity("playlist-state", ID,
        Object.assign(globalThis.prksNewPlaylistState(ID), {order_revision: 9}), "");
    assert.equal(await runtime.reconcilePlaylistOrder({playlist_id: ID, changed: true, server_revision: 5},
        op(4, {work_ids: [W1, W2]})), true);
    assert.deepEqual(await held("playlist-order-base", ID), {playlist_id: ID, work_ids: [W2, W1], revision: 9},
        "a pair newer than an order-less answer stays");

    /* Another device made the same move first. */
    await reset();
    const move = {work_id: W1, changed: false, playlist_id: ID, playlist_title: "Original title"};
    assert.equal(await runtime.reconcileWorkPlaylist(Object.assign({server_revision: 1}, move),
        op(1, {playlist_id: ID})), true);
    assert(await held("playlist-order-base", ID), "a no-change move at the base revision keeps the pairs");
    assert.equal(await runtime.reconcileWorkPlaylist(Object.assign({server_revision: 2}, move),
        op(1, {playlist_id: ID})), true);
    assert.equal(await held("playlist-order-base", ID), null,
        "a no-change move past the base revision drops every order pair");

    /* A Work the rename could not evict is never served before the retry. */
    await reset();
    {
        const remove = cache.deleteEntity;
        cache.deleteEntity = async (kind, id) => kind === "work" && id === W1 ? false : remove(kind, id);
        try {
            assert.equal(await runtime.reconcilePlaylistField(
                {playlist_id: ID, field: "title", server_revision: 1, changed: true},
                op(0, {field: "title", value: "Renamed"})), false, "the ACK is retried");
        } finally {
            cache.deleteEntity = remove;
        }
        assert(await held("work", W1), "the Work is still in the store");
        assert.equal(await runtime.peekEntity("work", W1), null, "but no read serves its old title");
    }

    /* A Work read that started before a rename ACK never caches the old
     * title after the ACK deleted the Work (#1565 review). */
    await reset();
    {
        const path = "/api/works/" + W1;
        const read = runtime.readThroughEntity("work", W1, path, {});
        for (let i = 0; i < 5 && !answers.has(path); i++) await tick();
        assert(answers.has(path), "the Work read reached the network");
        const [release] = answers.get(path);
        assert.equal(await runtime.reconcilePlaylistField(
            {playlist_id: ID, field: "title", server_revision: 1, changed: true},
            op(0, {field: "title", value: "Renamed"})), true);
        assert.equal(await held("work", W1), null, "the rename deleted the member Work");
        release({ok: true, status: 200, json: async () => ({id: W1, playlist_id: ID,
            playlist_title: "Original title"})});
        await read;
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(await held("work", W1), null, "the pre-ACK answer is not cached");
    }

    /* A Work found through an older record that has since moved keeps its membership base there. */
    await reset();
    {
        entities.delete("playlist:" + ID);
        await cache.putEntity("work-playlist-state", W1, {work_id: W1, playlist_id: "PL-B", revision: 4}, "");
        await cache.putEntity("work-playlist-state", W2, {work_id: W2, playlist_id: ID, revision: 2}, "");
        assert.equal(await runtime.reconcileDeletedPlaylist({playlist_id: ID}), true);
        assert.deepEqual(await held("work-playlist-state", W1), {work_id: W1, playlist_id: "PL-B", revision: 4},
            "the membership state of another playlist stays");
        assert.equal(await held("work-playlist-state", W2), null, "the deleted playlist's goes");
    }

    /* A read that started before a membership sweep never publishes after it. */
    await reset();
    {
        entities.delete("playlist-state:" + ID);
        const path = "/api/playlists/" + ID + "/sync-state";
        const read = runtime.readThroughEntity("playlist-state", ID, path, {});
        for (let i = 0; i < 5 && !answers.has(path); i++) await tick();
        assert(answers.has(path), "the read reached the network");
        const [release] = answers.get(path);
        assert.equal(await runtime.reconcileWorkPlaylist(Object.assign({server_revision: 2}, move, {changed: true}),
            op(1, {playlist_id: ID})), true);
        release({ok: true, status: 200, json: async () => globalThis.prksNewPlaylistState(ID)});
        await read;
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(await held("playlist-state", ID), null, "the pre-sweep answer is not cached");
    }

    /* A sweep that did not commit leaves nothing of the kind servable. */
    await reset();
    {
        const sweep = cache.deleteEntitiesByKind;
        cache.deleteEntitiesByKind = async kind => kind === "playlist-order-base" ? false : sweep(kind);
        const ack = () => runtime.reconcileWorkPlaylist(Object.assign({server_revision: 2}, move, {changed: true}),
            op(1, {playlist_id: ID}));
        try {
            assert.equal(await ack(), false, "the ACK is retried");
        } finally {
            cache.deleteEntitiesByKind = sweep;
        }
        assert(await held("playlist-order-base", ID), "the pair is still in the store");
        assert.equal(await runtime.peekEntity("playlist-order-base", ID), null, "but no read serves it");
        assert.equal(await ack(), true, "the retry sweeps");
        assert.equal(await held("playlist-order-base", ID), null, "and the retry deleted the old pair");
        await runtime.cacheEntity("playlist-order-base", ID, {playlist_id: ID, work_ids: [W1, W2], revision: 2});
        assert(await runtime.peekEntity("playlist-order-base", ID), "and a pair read after it is served again");
    }

    /* A newer membership read before the replay supersedes the ACK's
     * projection writes, not the sweep the first attempt left unfinished. */
    await reset();
    {
        const sweep = cache.deleteEntitiesByKind;
        cache.deleteEntitiesByKind = async kind => kind === "playlist-order-base" ? false : sweep(kind);
        const ack = () => runtime.reconcileWorkPlaylist(Object.assign({server_revision: 2}, move, {changed: true}),
            op(1, {playlist_id: ID}));
        try {
            assert.equal(await ack(), false, "the ACK is retried");
        } finally {
            cache.deleteEntitiesByKind = sweep;
        }
        const newer = {work_id: W1, playlist_id: "PL-C", revision: 3};
        await runtime.cacheEntity("work-playlist-state", W1, newer);
        assert.deepEqual(await held("work-playlist-state", W1), newer, "a newer membership is read");
        assert.equal(await ack(), true, "the superseded replay retires");
        assert.deepEqual(await held("work-playlist-state", W1), newer, "and leaves the newer membership");
        assert.equal(await held("playlist-order-base", ID), null, "but finishes the sweep");
        await runtime.cacheEntity("playlist-order-base", ID, {playlist_id: ID, work_ids: [W1, W2], revision: 2});
        assert(await runtime.peekEntity("playlist-order-base", ID), "so a pair read after it is served");
    }
}
/* Each durable Playlist write, answered in the server's own ACK shape
 * (tests/pg/test_playlists_sync.py) and reconciled by the production handler,
 * moves the Playlist generation and no other, and keeps every other domain's
 * cache. Only a creation keeps the catalogue: its answer carries the row. */
async function eachPlaylistAckMovesOnlyThePlaylistDomain() {
    const domains = ["folders", "works-browse", "recent", "recently-added", "concepts", "positions",
        "arguments", "people", "tags", "person-groups", "research-graph-core",
        "research-graph-people", "playlists"];
    const actions = [
        ["create", () => createPlaylist("Unassigned playlist", ""), true],
        ["reorder", () => reorderPlaylist(ID, [W2, W1]), false],
        ["add", () => addWorkToPlaylist(ID, OTHER), false, async () => {
            const work = (await cache.getEntity("work", OTHER)).value;
            assert.deepEqual([work.playlist_id, work.playlist_title], [ID, "Original title"],
                "the added video's snapshot is patched from the ACK, not dropped");
        }],
        ["remove", () => removeWorkFromPlaylist(ID, W1), false, async () => {
            const work = (await cache.getEntity("work", W1)).value;
            assert.equal(work.playlist_id, null, "the removed video's snapshot is patched");
        }],
        /* The ACK names only where the video landed, so every Playlist detail goes. */
        ["move", () => addWorkToPlaylist("PL-CONTROL", W1), false, async () => {
            assert.equal(await cache.getEntity("playlist", ID), null, "the Playlist it left is dropped");
            assert.equal(await cache.getEntity("playlist", "PL-CONTROL"), null, "the one it joined is dropped");
            const work = (await cache.getEntity("work", W1)).value;
            assert.deepEqual([work.playlist_id, work.playlist_title], ["PL-CONTROL", "Unchanged"]);
        }],
    ];
    const titles = {[ID]: "Original title", "PL-CONTROL": "Unchanged"};
    const answer = op => {
        if (op.operation === "CREATE_PLAYLIST") {
            return {code: "ACKNOWLEDGED", changed: true, playlist_id: op.entity_id,
                playlist: {id: op.entity_id, title: op.payload.title, description: op.payload.description,
                    original_url: null, item_count: 0}};
        }
        if (op.operation === "REORDER_PLAYLIST_ITEMS") {
            return {code: "ACKNOWLEDGED", changed: true, playlist_id: op.entity_id,
                server_revision: 1, work_ids: op.payload.work_ids};
        }
        const into = op.payload.playlist_id;
        return {code: "ACKNOWLEDGED", changed: true, work_id: op.entity_id, playlist_id: into,
            playlist_title: into ? titles[into] : "", server_revision: 1};
    };
    const originalRead = globalThis.prksOfflineReadEntity;
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        const r = await cache.getEntity(kind, id);
        return {value: r ? r.value : null, source: r ? "cache" : "unavailable"};
    };
    try {
        for (const [name, write, keepsIndex, then] of actions) {
            const local = createPrksLocalStore({dbName: "prks-local-v2:fence-" + name,
                indexedDB: createFakeIndexedDBFactory(), uuid});
            readOrder.useQueue(local);
            await local.getOrCreateDeviceId();
            const order = await local.readWatermark();
            await seed(order);
            for (const [kind, id] of [["concept", "C-1"], ["position", "P-1"], ["argument", "A-1"]]) {
                await cache.putEntity(kind, id, {id}, "", order);
            }
            await cache.putList("people:index", [{id: "PE-1"}], "", order);
            await cache.putList("person-groups:index", [{id: "G-1"}], "", order);
            for (const id of [W1, W2, OTHER]) {
                await cache.putEntity("work-playlist-state", id,
                    {work_id: id, playlist_id: id === OTHER ? "" : ID, revision: 0}, "", order);
            }
            const sent = [];
            const runtime = globalThis.createPrksSyncRuntime({
                store: local, online: () => true,
                handlers: {
                    CREATE_PLAYLIST: globalThis.prksPlaylistCreateSyncHandler,
                    REORDER_PLAYLIST_ITEMS: globalThis.prksPlaylistOrderSyncHandler,
                    SET_WORK_PLAYLIST: globalThis.prksWorkPlaylistSyncHandler,
                },
                request: async (_url, request) => {
                    const op = JSON.parse(request.body);
                    sent.push(op.operation);
                    const data = answer(op);
                    return {ok: true, status: 200, json: async () => data};
                },
            });
            globalThis.prksSync = runtime;
            try {
                const before = Object.fromEntries(domains.map(d => [d, offline.prksOfflineDomainGeneration(d)]));
                await write();
                await waitForRetirement(local);
                assert.equal(sent.length, 1, name + " sends one durable operation");
                for (const domain of domains) {
                    const now = offline.prksOfflineDomainGeneration(domain);
                    if (domain === "playlists") assert(now > before[domain], name + " moves the Playlist generation");
                    else assert.equal(now, before[domain], name + " leaves the " + domain + " generation");
                }
                for (const [kind, id] of [["concept", "C-1"], ["position", "P-1"], ["argument", "A-1"]]) {
                    assert(await cache.getEntity(kind, id), name + " keeps the cached " + kind);
                }
                for (const key of ["people:index", "person-groups:index", "concepts:index"]) {
                    assert(await cache.getList(key), name + " keeps " + key);
                }
                const index = await cache.getList("playlists:index");
                if (keepsIndex) {
                    assert(index && index.value.some(row => row.title === "Unassigned playlist"),
                        "the creation's answer patches its row into the catalogue");
                }
                if (then) await then();
            } finally {
                runtime.stop();
                delete globalThis.prksSync;
            }
        }
    } finally {
        globalThis.prksOfflineReadEntity = originalRead;
    }
}
/* A removal acts on the Playlist the video is shown in, a waiting move included. */
async function removalFollowsTheWaitingMove() {
    const from = {[W1]: ID, [W2]: ""};
    const originalRead = globalThis.prksOfflineReadEntity;
    globalThis.prksOfflineReadEntity = async (kind, id) => ({
        value: {work_id: id, playlist_id: from[id], revision: 3}, source: "cache"});
    const local = createPrksLocalStore({dbName: "prks-local-v2:removal",
        indexedDB: createFakeIndexedDBFactory(), uuid});
    globalThis.prksSync = {store: local, changed() {}};
    const waiting = async () => (await local.listOperations()).map(op => op.payload.playlist_id);
    try {
        for (const id of [W1, W2]) {
            await addWorkToPlaylist("PL-CONTROL", id);
            await removeWorkFromPlaylist("PL-OTHER", id);
            assert.deepEqual(await waiting(), ["PL-CONTROL"], "a Playlist it is not in changes nothing");
            await removeWorkFromPlaylist("PL-CONTROL", id);
            assert.deepEqual(await waiting(), [], "the move is undone, so " + id + " is where it was");
        }
        await addWorkToPlaylist("PL-CONTROL", W1);
        await removeWorkFromPlaylist(ID, W1);
        assert.deepEqual(await waiting(), ["PL-CONTROL"], "the Playlist it already left changes nothing");
        const [move] = await local.listOperations();
        await local.claimOperation(move.op_id);
        const refusal = await removeWorkFromPlaylist("PL-CONTROL", W1).then(() => "", error => error.message);
        assert(/syncing or needs a decision/.test(refusal), "a move already sent is not silently kept");

        const deleting = createPrksLocalStore({dbName: "prks-local-v2:removal-deleting",
            indexedDB: createFakeIndexedDBFactory(), uuid});
        globalThis.prksSync = {store: deleting, changed() {}};
        await deleting.deletePlaylist(ID, "T");
        await addWorkToPlaylist("PL-CONTROL", W1);
        await removeWorkFromPlaylist("PL-CONTROL", W1);
        assert.deepEqual((await deleting.listOperations()).filter(op => op.operation === "SET_WORK_PLAYLIST")
            .map(op => op.payload.playlist_id), [""], "its stored Playlist waits to be deleted, so it is in none");
    } finally {
        delete globalThis.prksSync;
        globalThis.prksOfflineReadEntity = originalRead;
    }
}
main().catch(e => {console.error(e); process.exitCode = 1;});
