"use strict";
/* Playlists: five shapes, and how they compose.
 *
 * What this covers and nothing else does cheaply: a playlist created here is a
 * valid destination immediately and everything added to it waits for it; the
 * three columns are independent FIELD edits that cancel when taken back; which
 * playlist a video is in is a scalar on the VIDEO, so adding, moving and
 * removing are one operation; the ORDER is one aggregate that coalesces rather
 * than racing position by position; and deleting reasons about every intent
 * naming the playlist.
 */
const strict = require("assert/strict");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { editBaseCache } = require("./lib/edit_base_cache.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/folder-state.js");
require("../../frontend/js/playlist-state.js");


/* Exercise the shipped classic-frontend API entrypoints rather than only
 * local-store coalescing. The removed E2Es likewise invoked these wrappers
 * directly, without clicking the playlist editor or drag controls. */
globalThis.window = globalThis;
{
    const { loadFrontendFunctions } = require("./lib/top_level_function.js");
    loadFrontendFunctions("js/app.js", ["prksDurableOperationsOrNone"]);
    loadFrontendFunctions("js/components/playlists.js", [
        "prksPlaylistSaveMessage", "prksPlaylistBaseUnavailable",
        "createPlaylist", "updatePlaylist", "prksPinPlaylistEdit", "prksSetWorkPlaylist", "prksMoveWorkToPlaylist",
        "addWorkToPlaylist", "reorderPlaylist", "deletePlaylistCanonical", "deletePlaylistFromDetail",
        "prksPlaylistRuntimeOnline", "prksPreparePlaylistOrderBase"
    ]);
}

/* The disposable cache behind prksOfflinePeekEntity and the edit-base commands. */
const heldEntities = new Map();
globalThis.prksOfflinePeekEntity = async (kind, id) => heldEntities.get(kind + ":" + id) || null;
Object.assign(globalThis, editBaseCache(heldEntities));

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 16; i++) await tick(); }
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });

{
    const row = id => ({ id });
    const waiting = (id, order, extra) => ({
        op_id: "back-" + id, operation: "SET_WORK_PLAYLIST", entity_type: "work", entity_id: id, status: "pending",
        payload: { playlist_id: "P" }, local_context: { undo: true, order }, ...extra,
    });
    const shown = operations => globalThis.prksEffectivePlaylistDetail(
        { id: "P", items: [row("A"), row("C")] }, operations, [row("B"), row("D")]).items.map(item => item.id);
    assert.deepEqual(shown([waiting("B", ["A", "B", "C"])]), ["A", "B", "C"], "a waiting undo shows the file in its old place");
    assert.deepEqual(shown([waiting("B", ["B", "A"])]), ["B", "A", "C"], "also in front");
    assert.deepEqual(shown([waiting("B", ["A", "B", "D", "C"]), waiting("D", ["A", "B", "D", "C"], { sequence: 2 })]),
        ["A", "B", "D", "C"], "two files keep their order");
    assert.deepEqual(shown([waiting("B", ["A", "B", "C"], { local_context: null })]), ["A", "C", "B"], "an added file goes to the end");
    assert.deepEqual(shown([waiting("B", ["A", "B", "C"]), {
        op_id: "drag", operation: "REORDER_PLAYLIST_ITEMS", entity_type: "playlist", entity_id: "P", status: "pending",
        payload: { work_ids: ["C", "B", "A"] },
    }]), ["C", "B", "A"], "a newer order stays");
}

function baseAt(revisions, values) {
    const base = {};
    globalThis.PRKS_PLAYLIST_FIELDS.forEach(function (name) {
        base[name] = {
            value: (values && values[name]) || "",
            revision: (revisions && revisions[name]) || 0,
        };
    });
    return base;
}

const rowsFor = async (store, operation) =>
    (await store.listOperations()).filter(r => r.operation === operation);

const item = (id, title) => ({ id: id, title: title || id, position: 0 });

function playlistAck(op) {
    return { code: "ACKNOWLEDGED", playlist_id: op.entity_id, changed: true,
        playlist: { id: op.entity_id, title: op.payload.title,
            description: op.payload.description,
            original_url: op.payload.original_url || null, item_count: 0 } };
}
function membershipAck(op, revision) {
    return { code: "ACKNOWLEDGED", work_id: op.entity_id, changed: true,
        playlist_id: op.payload.playlist_id, playlist_title: "Lectures",
        server_revision: revision };
}

function runtimeFor(store, respond) {
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    return globalThis.createPrksSyncRuntime({
        store, online: () => true, request: respond,
        handlers: {
            CREATE_PLAYLIST: silent(globalThis.prksPlaylistCreateSyncHandler),
            SET_PLAYLIST_FIELD: silent(globalThis.prksPlaylistFieldSyncHandler),
            REORDER_PLAYLIST_ITEMS: silent(globalThis.prksPlaylistOrderSyncHandler),
            DELETE_PLAYLIST: silent(globalThis.prksPlaylistDeleteSyncHandler),
            SET_WORK_PLAYLIST: silent(globalThis.prksWorkPlaylistSyncHandler),
        },
    });
}

/* ---- construction ---- */

async function aPlaylistIsAValidDestinationImmediately() {
    const store = newStore();
    const created = await store.createPlaylist({ title: "Lectures", description: "Term one" });
    assert.match(created.entity_id, /^PL-[0-9A-F]{32}$/,
        "a permanent distributed id, minted here -- never remapped later");
    assert.equal(created.base_revision, null, "construction is not mutation");

    const ops = await store.listOperations();
    const index = globalThis.prksEffectivePlaylists([], ops);
    assert.equal(index.length, 1);
    assert.equal(index[0].title, "Lectures");
    assert.equal(index[0].item_count, 0, "a playlist minted here genuinely holds nothing");

    /* Adding a video to it waits for it, by the GENERIC mechanism: the server
     * cannot put anything in a playlist it has never heard of. */
    const added = await store.setWorkPlaylist("W-1", created.entity_id,
        { playlist_id: "", revision: 0 });
    assert.deepEqual(added.depends_on, [created.op_id]);

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: true, status: 200, json: async () =>
            (body.operation === "CREATE_PLAYLIST" ? playlistAck(body) : membershipAck(body, 1)) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ["CREATE_PLAYLIST", "SET_WORK_PLAYLIST"],
        "the creation goes first, because the membership depends on it");
}

async function anEmptyTitleBecomesThePlaceholder() {
    const store = newStore();
    const created = await store.createPlaylist({ title: "   ", description: "" });
    assert.equal(created.payload.title, "Untitled playlist",
        "the same placeholder the ordinary endpoint substitutes");
}

/* ---- fields ---- */

async function fieldEditsCoalesceAndCancel() {
    const store = newStore();
    const id = "PL-" + "A".repeat(32);
    const base = baseAt({ title: 3 }, { title: "Lectures" });

    await store.savePlaylistFields(id, { title: "Seminars" }, base);
    assert.equal((await rowsFor(store, "SET_PLAYLIST_FIELD")).length, 1);

    /* Edit reopened on that unsent edit pins it as shown. */
    const reopened = async () => {
        const [row] = await rowsFor(store, "SET_PLAYLIST_FIELD");
        return Object.assign({}, base, { title: Object.assign({}, base.title,
            { pending: row.payload.value, pendingOp: row.op_id }) });
    };

    /* A -> B -> C is still ONE operation, now carrying C: the user made one
     * decision about this field and has not sent any of it. */
    await store.savePlaylistFields(id, { title: "Workshops" }, await reopened());
    const after = await rowsFor(store, "SET_PLAYLIST_FIELD");
    assert.equal(after.length, 1);
    assert.equal(after[0].payload.value, "Workshops");
    assert.equal(after[0].base_revision, 3, "still measured against what was acknowledged");

    /* B -> A, never sent, is ZERO operations: nothing about this field should
     * ever reach the server. */
    await store.savePlaylistFields(id, { title: "Lectures" }, await reopened());
    assert.equal((await rowsFor(store, "SET_PLAYLIST_FIELD")).length, 0);

    /* #894: a second edit session on this device, opened before that unsent
     * edit, never showed it. Its Save is refused, not a silent replacement. */
    await store.savePlaylistFields(id, { title: "Seminars" }, base);
    await assert.rejects(() => store.savePlaylistFields(id, { title: "Workshops" }, base),
        error => error.prksLocalStoreCode === "pending_elsewhere");
    assert.deepEqual((await rowsFor(store, "SET_PLAYLIST_FIELD")).map(r => r.payload.value), ["Seminars"],
        "the other session's unsent edit is kept");
}

/* #1471 review: tab A shows A at revision 0. Tab B read B at revision 1 and
 * queued A offline at base 1. Tab A's Save of C must not take that row for
 * its own because the text matches. */
async function equalTextAtAnotherBaseIsNotTheShownEdit() {
    const store = newStore();
    const id = "PL-" + "E".repeat(32);
    const [queued] = await store.savePlaylistFields(id, { title: "A" }, baseAt({ title: 1 }, { title: "B" }));
    await assert.rejects(() => store.savePlaylistFields(id, { title: "C" }, baseAt({ title: 0 }, { title: "A" })),
        error => error.prksLocalStoreCode === "pending_elsewhere");
    assert.deepEqual((await rowsFor(store, "SET_PLAYLIST_FIELD")).map(r => [r.op_id, r.payload.value, r.base_revision]),
        [[queued.op_id, "A", 1]], "tab B's unsent edit is kept");
}

async function oneSyncingFieldDoesNotBlockAnother() {
    const store = newStore();
    const id = "PL-" + "B".repeat(32);
    const base = baseAt({}, {});
    const busy = await store.savePlaylistFields(id, { description: "Term two" }, base);
    await store.updateOperationSyncState(busy[0].op_id, { status: "syncing" });

    await store.savePlaylistFields(id, { title: "Seminars" }, base);
    assert.equal((await rowsFor(store, "SET_PLAYLIST_FIELD")).length, 2,
        "one decision is one conflict unit: a syncing description blocks nothing");

    await assert.rejects(() => store.savePlaylistFields(id, { description: "Term three" }, base),
        error => error.prksLocalStoreCode === "scope_busy",
        "but editing the field that is in flight is refused");
}

/* Edit opened on this device's own unsent A -> B edit pins A with B pending.
 * Going back to A cancels B while it is unsent; once B has left the queue the
 * server holds it, so going back to A is a change and is recorded. */
async function aRevertAfterTheShownEditSyncedIsSaved() {
    const core = require("../../frontend/js/sync-reconcile.js");
    const id = "PL-" + "R".repeat(32);
    const shown = { title: "Seminars", description: "", original_url: "" };
    const read = baseAt({ title: 3 }, { title: "Lectures" });
    const pinFor = async store => core.pinEditBase(shown, read, Object.fromEntries((await rowsFor(store,
        "SET_PLAYLIST_FIELD")).map(r => [r.payload.field, { value: r.payload.value, revision: r.base_revision, pendingOp: r.op_id }])));

    {
        const store = newStore();
        await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        assert.equal(pinned.title.pending, "Seminars", "the pin knows the form showed an unsent edit");
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Lectures" }), pinned);
        await store.savePlaylistFields(id, edits.changes, edits.base);
        assert.equal((await rowsFor(store, "SET_PLAYLIST_FIELD")).length, 0, "unsent: the revert cancels it");
    }
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Lectures" }), pinned);
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const rows = (await rowsFor(store, "SET_PLAYLIST_FIELD")).filter(r => r.status !== "acknowledged");
        assert.equal(rows.length, 1, "acknowledged: the revert is recorded, not dropped");
        assert.equal(rows[0].payload.value, "Lectures");
        assert.equal(rows[0].base_revision, 4, "measured against the shown edit's ACK");
    }
    /* Another pane queues the same value at the old base after that ACK. */
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Lectures" }), pinned);
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const rows = (await rowsFor(store, "SET_PLAYLIST_FIELD")).filter(r => r.status !== "acknowledged");
        assert.equal(rows.length, 1, "a matching queued row never drops the revert after the ACK");
        assert.equal(rows[0].payload.value, "Lectures");
        assert.equal(rows[0].base_revision, 4);
    }
    /* Opened on the unsent edit, which is then acknowledged: a new value
     * (not a revert) is measured from that ACK too, never from the revision
     * the edit replaced, which would conflict with this device's own write. */
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Talks" }), pinned);
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const rows = (await rowsFor(store, "SET_PLAYLIST_FIELD")).filter(r => r.status !== "acknowledged");
        assert.equal(rows.length, 1);
        assert.equal(rows[0].payload.value, "Talks");
        assert.equal(rows[0].base_revision, 4, "a new value after the ACK is measured from it");
    }
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        await store.deleteAcknowledgedOperation(sent.op_id);
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Lectures" }), pinned);
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const rows = await rowsFor(store, "SET_PLAYLIST_FIELD");
        assert.equal(rows.length, 1, "retired: the revert is still recorded");
        assert.equal(rows[0].base_revision, 4,
            "retired: the revert is measured from the edit's own ACK, kept with its retirement");
    }
    /* The retired edit's revision is taken from the edit-base snapshot its
     * own ACK moved. A snapshot holding any other value keeps the pin. */
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        await store.deleteAcknowledgedOperation(sent.op_id);
        const hold = (title, revision, ackOp = sent.op_id) => heldEntities.set("playlist-edit-base:" + id, {
            playlist_id: id, fields: Object.fromEntries(globalThis.PRKS_PLAYLIST_FIELDS.map(name => [name,
                name === "title" ? { value: title, revision, ackOp } : { value: "", revision: 0 }])) });
        /* Another pane's Edit reads the server at `serverTitleRevision`. */
        let serverTitleRevision = 4;
        const previousRead = globalThis.prksOfflineReadEntity;
        globalThis.prksOfflineReadEntity = async kind => (kind === "playlist-state"
            ? { value: { playlist_id: id, order_revision: 0, fields: Object.fromEntries(globalThis.PRKS_PLAYLIST_FIELDS
                .map(name => [name, { revision: name === "title" ? serverTitleRevision : 0 }])) }, source: "server" }
            : { value: { id, title: "Seminars", description: "", original_url: "", items: [] }, source: "server" });
        try {
            hold("Seminars", 4);
            const settled = await globalThis.prksSettlePinnedPlaylistBase(id, pinned, await store.listOperations());
            assert.deepEqual(settled.title, { value: "Seminars", revision: 4 },
                "a retired own edit is measured from the revision it produced");
            const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Talks" }), settled);
            await store.savePlaylistFields(id, edits.changes, edits.base);
            const [row] = await rowsFor(store, "SET_PLAYLIST_FIELD");
            assert.equal(row.base_revision, 4, "so this device's next write does not conflict with itself");
            const padded = Object.assign({}, pinned, { title: Object.assign({}, pinned.title, { pending: "  Seminars " }) });
            hold("  Seminars ", 4);
            assert.equal((await globalThis.prksSettlePinnedPlaylistBase(id, padded, [])).title.revision, 4,
                "the ACK holds the queued value as it was sent");
            hold("Seminars", 4);
            await globalThis.prksAcknowledgedPlaylistBase(id, []);
            assert.equal(heldEntities.get("playlist-edit-base:" + id).fields.title.ackOp, sent.op_id,
                "another pane's read at the acknowledged revision keeps the stamp");
            assert.equal((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [])).title.revision, 4,
                "so this editor's next Save is still measured from its own ACK");
            hold("seminars", 4);
            assert.equal((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [])).title.revision, 4,
                "the stamp vouches for its revision whatever text was read there");
            hold("Seminars", 6, null);
            assert.deepEqual((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [])).title, pinned.title,
                "the same text read at a later revision is not the pinned edit's ACK");
            const replacement = { operation: "SET_PLAYLIST_FIELD", entity_type: "playlist", entity_id: id,
                status: "pending", sequence: 9, op_id: "replacement", base_revision: 3,
                payload: { field: "title", value: "Conferences" } };
            assert.deepEqual((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [replacement])).title,
                pinned.title, "a replacement queued meanwhile does not make that read the ACK either");
            hold("Seminars", 6, "another-op");
            assert.deepEqual((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [])).title, pinned.title,
                "nor is another write's ACK");
            hold("Seminars", 4);
            serverTitleRevision = 5;
            await globalThis.prksAcknowledgedPlaylistBase(id, []);
            assert.deepEqual((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [])).title, pinned.title,
                "a read past the acknowledged revision drops the stamp and keeps the pin");
            heldEntities.delete("playlist-edit-base:" + id);
            assert.deepEqual((await globalThis.prksSettlePinnedPlaylistBase(id, pinned, [])).title, pinned.title,
                "no snapshot keeps the pinned revision");
        } finally {
            globalThis.prksOfflineReadEntity = previousRead;
            heldEntities.delete("playlist-edit-base:" + id);
        }
    }
    /* The shown edit retired; a stale pane then queued the same value at the
     * same base. That row is not the shown edit, so the revert is kept. */
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        await store.deleteAcknowledgedOperation(sent.op_id);
        const [stale] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        assert.notEqual(stale.op_id, sent.op_id);
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Lectures" }), pinned);
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const rows = await rowsFor(store, "SET_PLAYLIST_FIELD");
        assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [["Lectures", 4]],
            "the revert is measured from the shown edit's retired ACK, not from the stale row");

        const wrapper = newStore();
        const [first] = await wrapper.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinnedFirst = await pinFor(wrapper);
        await wrapper.updateOperationSyncState(first.op_id, { status: "acknowledged", server_revision: 4 });
        await wrapper.deleteAcknowledgedOperation(first.op_id);
        heldEntities.set("playlist-edit-base:" + id, { playlist_id: id,
            fields: Object.fromEntries(globalThis.PRKS_PLAYLIST_FIELDS.map(name => [name,
                name === "title" ? { value: "Seminars", revision: 4, ackOp: first.op_id } : { value: "", revision: 0 }])) });
        const sync = globalThis.prksSync;
        globalThis.prksSync = { store: wrapper };
        try {
            await globalThis.updatePlaylist(id, { title: "Lectures" }, { base: pinnedFirst });
        } finally {
            globalThis.prksSync = sync;
            heldEntities.delete("playlist-edit-base:" + id);
        }
        assert.deepEqual((await rowsFor(wrapper, "SET_PLAYLIST_FIELD")).map(r => [r.payload.value, r.base_revision]),
            [["Lectures", 4]], "updatePlaylist settles from the snapshot and writes the revert at its ACK");

        /* #1471 review: a stale pane queued the same text at the older base.
         * The settled form shows that text at revision 4, so equal text is
         * not the shown edit: the revert is refused and that row is kept. */
        const later = newStore();
        const [shownEdit] = await later.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinnedLater = await pinFor(later);
        await later.updateOperationSyncState(shownEdit.op_id, { status: "acknowledged", server_revision: 4 });
        await later.deleteAcknowledgedOperation(shownEdit.op_id);
        const [other] = await later.savePlaylistFields(id, { title: "Seminars" }, read);
        heldEntities.set("playlist-edit-base:" + id, { playlist_id: id,
            fields: Object.fromEntries(globalThis.PRKS_PLAYLIST_FIELDS.map(name => [name,
                name === "title" ? { value: "Seminars", revision: 4, ackOp: shownEdit.op_id } : { value: "", revision: 0 }])) });
        globalThis.prksSync = { store: later };
        try {
            await assert.rejects(globalThis.updatePlaylist(id, { title: "Lectures" }, { base: pinnedLater }),
                err => err.prksLocalStoreCode === "pending_elsewhere");
        } finally {
            globalThis.prksSync = sync;
            heldEntities.delete("playlist-edit-base:" + id);
        }
        assert.deepEqual((await rowsFor(later, "SET_PLAYLIST_FIELD")).map(r => r.op_id), [other.op_id],
            "the other pane's row is kept");
    }
    /* #894: another pane replaced the synced edit (Seminars -> Talks) before
     * this form, opened on the unsent edit, returned to Lectures. This form
     * never showed Talks, so the revert is refused and Talks stays queued. */
    {
        const store = newStore();
        const [sent] = await store.savePlaylistFields(id, { title: "Seminars" }, read);
        const pinned = await pinFor(store);
        await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 4 });
        await store.savePlaylistFields(id, { title: "Talks" }, baseAt({ title: 4 }, { title: "Seminars" }));
        const edits = core.pinnedEdits(shown, Object.assign({}, shown, { title: "Lectures" }), pinned);
        await assert.rejects(() => store.savePlaylistFields(id, edits.changes, edits.base),
            error => error.prksLocalStoreCode === "pending_elsewhere");
        const rows = (await rowsFor(store, "SET_PLAYLIST_FIELD")).filter(r => r.status !== "acknowledged");
        assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [["Talks", 4]],
            "the other pane's unsent edit is kept");
    }
    /* A title cleared offline shows as the default name: reopening Edit pins
     * it, so a new title replaces the unsent edit. */
    {
        const store = newStore();
        await store.savePlaylistFields(id, { title: "" }, read);
        const state = { playlist_id: id, order_revision: 0, fields: Object.fromEntries(
            globalThis.PRKS_PLAYLIST_FIELDS.map(name => [name, { revision: name === "title" ? 3 : 0 }])) };
        const previous = globalThis.prksOfflineReadEntity;
        globalThis.prksOfflineReadEntity = async kind => (kind === "playlist-state"
            ? { value: state, source: "server" }
            : { value: { id, title: "Lectures", description: "", original_url: "" }, source: "server" });
        const ops = await rowsFor(store, "SET_PLAYLIST_FIELD");
        const cleared = { title: "Untitled playlist", description: "", original_url: "" };
        const pinned = await globalThis.prksPinPlaylistEditBase(id, cleared, ops);
        globalThis.prksOfflineReadEntity = previous;
        assert.deepEqual(pinned.title, { value: "Lectures", revision: 3, pending: "", pendingOp: ops[0].op_id },
            "the default name stands for the pending empty title");
        const edits = core.pinnedEdits(cleared, Object.assign({}, cleared, { title: "Talks" }), pinned);
        assert.deepEqual(edits.unknown || [], [], "a new title is not refused as changed elsewhere");
        assert.equal(edits.changes.title, "Talks");
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const queued = await rowsFor(store, "SET_PLAYLIST_FIELD");
        assert.equal(queued.length, 1, "the new title replaces the queued empty one");
        assert.equal(queued[0].payload.value, "Talks");
        assert.equal(queued[0].base_revision, 3, "measured against the base the empty title was");
    }
    /* A title and URL saved with surrounding spaces show trimmed: reopening
     * Edit still pins them, keeping the raw pending text as the base. */
    {
        const store = newStore();
        await store.savePlaylistFields(id, { title: "  Seminars  ", original_url: " https://example.org/x " }, read);
        const state = { playlist_id: id, order_revision: 0, fields: Object.fromEntries(
            globalThis.PRKS_PLAYLIST_FIELDS.map(name => [name, { revision: name === "title" ? 3 : 0 }])) };
        const previous = globalThis.prksOfflineReadEntity;
        globalThis.prksOfflineReadEntity = async kind => (kind === "playlist-state"
            ? { value: state, source: "server" }
            : { value: { id, title: "Lectures", description: "", original_url: "" }, source: "server" });
        const ops = await rowsFor(store, "SET_PLAYLIST_FIELD");
        const trimmed = { title: "Seminars", description: "", original_url: "https://example.org/x" };
        const pinned = await globalThis.prksPinPlaylistEditBase(id, trimmed, ops);
        globalThis.prksOfflineReadEntity = previous;
        assert.deepEqual(pinned.title, { value: "Lectures", revision: 3, pending: "  Seminars  ", pendingOp: ops.find(r => r.payload.field === "title").op_id },
            "the trimmed title stands for the raw pending one");
        assert.deepEqual(pinned.original_url, { value: "", revision: 0, pending: " https://example.org/x ",
            pendingOp: ops.find(r => r.payload.field === "original_url").op_id },
            "and the trimmed URL for its raw pending value");
        const edits = core.pinnedEdits(trimmed, Object.assign({}, trimmed, { title: "Talks" }), pinned);
        assert.deepEqual(edits.unknown || [], [], "a new title is not refused as changed elsewhere");
        await store.savePlaylistFields(id, edits.changes, edits.base);
        const titles = (await rowsFor(store, "SET_PLAYLIST_FIELD")).filter(r => r.payload.field === "title");
        assert.equal(titles.length, 1, "the new title replaces the queued padded one");
        assert.equal(titles[0].payload.value, "Talks");
        assert.equal(titles[0].base_revision, 3);
    }
    /* Nothing pending: the acknowledged title and URL alone. Whitespace the
     * form trims still pins the raw stored text; a genuinely different stored
     * value is not pinned, so a save from that form is refused as changed
     * elsewhere instead of overwriting it. */
    {
        const store = newStore();
        const state = { playlist_id: id, order_revision: 0, fields: Object.fromEntries(
            globalThis.PRKS_PLAYLIST_FIELDS.map(name => [name, { revision: name === "description" ? 0 : 2 }])) };
        const previous = globalThis.prksOfflineReadEntity;
        globalThis.prksOfflineReadEntity = async kind => (kind === "playlist-state"
            ? { value: state, source: "server" }
            : { value: { id, title: "  Lectures  ", description: "", original_url: " https://example.org/y " },
                source: "server" });
        const ops = await rowsFor(store, "SET_PLAYLIST_FIELD");
        assert.equal(ops.length, 0, "nothing is pending");
        const trimmed = { title: "Lectures", description: "", original_url: "https://example.org/y" };
        const pinned = await globalThis.prksPinPlaylistEditBase(id, trimmed, ops);
        assert.deepEqual(pinned.title, { value: "  Lectures  ", revision: 2 },
            "the trimmed title stands for the stored padded one");
        assert.deepEqual(pinned.original_url, { value: " https://example.org/y ", revision: 2 },
            "and the trimmed URL for the stored padded URL");
        const edits = core.pinnedEdits(trimmed, Object.assign({}, trimmed, { title: "Talks" }), pinned);
        assert.deepEqual(edits.unknown || [], [], "a new title is measured from the stored one");
        assert.equal(edits.base.title.revision, 2);
        const other = { title: "Other", description: "", original_url: "https://example.org/z" };
        const stale = await globalThis.prksPinPlaylistEditBase(id, other, ops);
        globalThis.prksOfflineReadEntity = previous;
        assert.equal(stale.title, null, "a different stored title is not pinned");
        assert.equal(stale.original_url, null, "nor a different stored URL");
        const refused = core.pinnedEdits(other, Object.assign({}, other, { title: "Talks" }), stale);
        assert.deepEqual(refused.unknown, ["title"], "a save from it is refused, never sent over the stored title");
    }
}

/* ---- membership ---- */

async function aVideosPlaylistIsAScalarThatCancels() {
    const store = newStore();
    const first = "PL-" + "C".repeat(32);
    const second = "PL-" + "D".repeat(32);

    await store.setWorkPlaylist("W-1", second, { playlist_id: first, revision: 4 });
    let rows = await rowsFor(store, "SET_WORK_PLAYLIST");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].entity_type, "work", "the scope is the VIDEO, not the playlist");
    assert.equal(rows[0].base_revision, 4);

    /* Moving it on again is still one operation: a video is in at most one
     * playlist, so there is only ever one answer in flight. */
    await store.setWorkPlaylist("W-1", "", { playlist_id: first, revision: 4 });
    rows = await rowsFor(store, "SET_WORK_PLAYLIST");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.playlist_id, "", "removing is the same scalar, emptied");

    /* Back where it started, never sent: zero operations. */
    await store.setWorkPlaylist("W-1", first, { playlist_id: first, revision: 4 });
    assert.equal((await rowsFor(store, "SET_WORK_PLAYLIST")).length, 0);
}

async function aPendingMembershipShowsOnBothEnds() {
    const store = newStore();
    const id = "PL-" + "E".repeat(32);
    await store.setWorkPlaylist("W-1", id, { playlist_id: "", revision: 0 });
    const ops = await store.listOperations();

    /* The video's own page names the playlist ... */
    const work = globalThis.prksEffectiveWorkPlaylist(
        { id: "W-1", playlist_id: null, playlist_title: null }, ops,
        [{ id: id, title: "Lectures" }]);
    assert.equal(work.playlist_id, id);
    assert.equal(work.playlist_title, "Lectures");

    /* ... and the playlist's own page lists the video, from a row that came
     * from a catalogue this device actually holds. */
    const detail = globalThis.prksEffectivePlaylistDetail(
        { id: id, title: "Lectures", items: [] }, ops, [item("W-1", "Episode one")]);
    assert.deepEqual(detail.items.map(row => row.id), ["W-1"]);
    assert.equal(detail.item_count, 1);

    /* Nothing is invented for a video whose row this device does not have. */
    const blind = globalThis.prksEffectivePlaylistDetail(
        { id: id, title: "Lectures", items: [] }, ops, []);
    assert.deepEqual(blind.items, []);
}

/* ---- order ---- */

async function theOrderIsOneAggregateThatCoalesces() {
    const store = newStore();
    const id = "PL-" + "F".repeat(32);
    const observed = { work_ids: ["W-1", "W-2", "W-3"], revision: 2 };

    const first = await store.reorderPlaylistItems(id, ["W-2", "W-1", "W-3"], observed);
    assert.equal(first.base_revision, 2);
    assert.deepEqual(first.payload.work_ids, ["W-2", "W-1", "W-3"],
        "the whole order travels, not one moved index");

    /* A second drag REPLACES the first: both describe the same decision --
     * "this is the order" -- and the later one is what the user is seeing. */
    await store.reorderPlaylistItems(id, ["W-3", "W-2", "W-1"], observed);
    const rows = await rowsFor(store, "REORDER_PLAYLIST_ITEMS");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload.work_ids, ["W-3", "W-2", "W-1"]);

    /* Dragging it back to where the server has it leaves no intent. */
    await store.reorderPlaylistItems(id, ["W-1", "W-2", "W-3"], observed);
    assert.equal((await rowsFor(store, "REORDER_PLAYLIST_ITEMS")).length, 0);
}

async function aPendingOrderShowsOnThePlaylistPage() {
    const store = newStore();
    const id = "PL-" + "1".repeat(32);
    await store.reorderPlaylistItems(id, ["W-3", "W-1"],
        { work_ids: ["W-1", "W-2", "W-3"], revision: 0 });
    const ops = await store.listOperations();
    const detail = globalThis.prksEffectivePlaylistDetail(
        { id: id, title: "Lectures", items: [item("W-1"), item("W-2"), item("W-3")] },
        ops, []);
    assert.deepEqual(detail.items.map(row => row.id), ["W-3", "W-1", "W-2"],
        "a video the order omitted keeps its relative place, exactly as the server resolves it");
}

async function anOrderIsNotAMembershipChange() {
    const store = newStore();
    const id = "PL-" + "2".repeat(32);
    await store.reorderPlaylistItems(id, ["W-9", "W-2"],
        { work_ids: ["W-1", "W-2"], revision: 0 });
    const ops = await store.listOperations();
    const detail = globalThis.prksEffectivePlaylistDetail(
        { id: id, title: "Lectures", items: [item("W-1"), item("W-2")] }, ops, []);
    assert.deepEqual(detail.items.map(row => row.id), ["W-2", "W-1"],
        "an id the playlist does not hold is ignored rather than added");
}

async function anOrderTooLongToTravelIsRefused() {
    const store = newStore();
    const id = "PL-" + "3".repeat(32);
    const tooMany = [];
    for (let i = 0; i <= globalThis.PRKS_LOCAL_PLAYLIST_MAX_ITEMS; i += 1) {
        tooMany.push("W-" + i);
    }
    await assert.rejects(
        () => store.reorderPlaylistItems(id, tooMany, { work_ids: [], revision: 0 }),
        error => error.prksLocalStoreCode === "invalid_envelope",
        "an order travels as ONE payload, so its length is bounded by the envelope");
}

/* ---- deletion ---- */

async function deletingCancelsWhatWasNeverSent() {
    const store = newStore();
    const id = "PL-" + "4".repeat(32);
    await store.savePlaylistFields(id, { title: "Seminars" }, baseAt({}, {}));
    await store.setWorkPlaylist("W-1", id, { playlist_id: "", revision: 0 });

    const deletion = await store.deletePlaylist(id);
    assert.equal((await rowsFor(store, "SET_PLAYLIST_FIELD")).length, 0);
    assert.equal((await rowsFor(store, "SET_WORK_PLAYLIST")).length, 0,
        "sending 'put this here' immediately before 'delete this' asks the server "
        + "to do work the next operation destroys");
    assert.equal(deletion.base_revision, null, "destruction addresses an identity");
    assert.deepEqual(deletion.depends_on, []);
}

async function aSentMembershipIsWaitedForRatherThanRewritten() {
    const store = newStore();
    const id = "PL-" + "5".repeat(32);
    const added = await store.setWorkPlaylist("W-1", id, { playlist_id: "", revision: 0 });
    await store.updateOperationSyncState(added.op_id, { status: "syncing" });

    const deletion = await store.deletePlaylist(id);
    assert.equal((await rowsFor(store, "SET_WORK_PLAYLIST")).length, 1,
        "a row that may already be on the wire stays immutable");
    assert.deepEqual(deletion.depends_on, [added.op_id],
        "so the deletion is ordered behind it instead");
}

async function deletingAPlaylistCreatedHereFoldsItAway() {
    const store = newStore();
    const created = await store.createPlaylist({ title: "Typed by accident" });
    await store.savePlaylistFields(created.entity_id, { description: "oops" },
        baseAt({}, {}));
    assert.equal(await store.deletePlaylist(created.entity_id), null);
    assert.deepEqual(await store.listOperations(), [],
        "nothing about this playlist should ever reach the server");
}

async function aPendingDeletionIsATombstone() {
    const store = newStore();
    const id = "PL-" + "6".repeat(32);
    await store.deletePlaylist(id);
    const ops = await store.listOperations();
    const index = globalThis.prksEffectivePlaylists(
        [{ id: id, title: "Lectures", item_count: 2 }], ops);
    assert.deepEqual(index, [], "hidden, with nothing acknowledged destroyed");

    /* And a video that names it stops naming it -- the memberships went with
     * the playlist, so showing its old title would be a value nothing holds. */
    const work = globalThis.prksEffectiveWorkPlaylist(
        { id: "W-1", playlist_id: id, playlist_title: "Lectures" }, ops, []);
    assert.equal(work.playlist_id, null);
    assert.equal(work.playlist_title, null);

    await assert.rejects(
        () => store.savePlaylistFields(id, { title: "Seminars" }, baseAt({}, {})),
        error => error.prksLocalStoreCode === "entity_deleted");
}

/* ---- bases ---- */

async function theBaseIsAcknowledgedAndNeverGuessed() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const created = await store.createPlaylist({ title: "Lectures", description: "Term one" });
    const ops = await store.listOperations();

    const base = await globalThis.prksAcknowledgedPlaylistBase(created.entity_id, ops);
    assert.equal(base.title.value, "Lectures", "the construction payload IS the base");
    assert.equal(base.title.revision, 0, "at revision 0 -- known, not assumed");

    const draft = { title: "Lectures", description: "Term one", original_url: "" };
    const pinned = await globalThis.prksPinPlaylistEditBase(created.entity_id, draft, ops);
    const core = require("../../frontend/js/sync-reconcile.js");
    assert.deepEqual(core.pinnedEdits(draft, draft, pinned).changes, {},
        "reopening the form and saving changes nothing");
    assert.deepEqual(core.pinnedEdits(draft, Object.assign({}, draft, { description: "Term two" }), pinned),
        { changes: { description: "Term two" }, base: pinned, unknown: [] }, "only what was typed");

    /* The order of a playlist created here is genuinely empty at revision 0:
     * nothing else can have written to an id no other device has seen. */
    assert.deepEqual(
        await globalThis.prksAcknowledgedPlaylistOrder(created.entity_id, ops),
        { work_ids: [], revision: 0 });

    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "unavailable" });
    assert.equal(await globalThis.prksAcknowledgedPlaylistBase("PL-UNKNOWN", ops), null,
        "guessing a revision would silently overwrite another device");
    assert.equal(await globalThis.prksAcknowledgedPlaylistOrder("PL-UNKNOWN", ops), null);

    /* Revisions from the server with values from the cache are two snapshots:
     * the newer revision would vouch for older text. */
    const known = "PL-" + "K".repeat(32);
    const sources = { state: "server", record: "cache" };
    const recordOptions = [];
    globalThis.prksOfflineReadEntity = async (kind, id, _path, options) => {
        if (kind === "playlist-state") return { value: globalThis.prksNewPlaylistState(id), source: sources.state };
        recordOptions.push(options || {});
        return { value: { id, title: "Old", description: "", original_url: "", items: [] }, source: sources.record };
    };
    assert.equal(await globalThis.prksAcknowledgedPlaylistBase(known, []), null,
        "server revisions never pair with cached values");
    sources.record = "server";
    recordOptions.length = 0;
    assert.equal((await globalThis.prksAcknowledgedPlaylistBase(known, [])).title.value, "Old",
        "values read from the server after the revisions are one base");
    assert.equal(recordOptions[0].requestPolicy && recordOptions[0].requestPolicy.dedupe, false,
        "the record read never joins a flight older than the revisions");
    /* Offline, the base is the pair last read together, never cached
     * revisions beside a cached record: either may have been refreshed
     * without the other (a refused mixed read, an order read). */
    const offlineState = globalThis.prksNewPlaylistState(known);
    offlineState.fields.title.revision = 7;
    globalThis.prksOfflineReadEntity = async (kind, id) => (kind === "playlist-state"
        ? { value: offlineState, source: "cache" }
        : { value: { id, title: "Older", description: "", original_url: "", items: [] }, source: "cache" });
    assert.deepEqual((await globalThis.prksAcknowledgedPlaylistBase(known, [])).title, { value: "Old", revision: 0 },
        "the offline base is the pair read together, not revision 7 beside a cached record");
    heldEntities.delete("playlist-edit-base:" + known);
    assert.equal(await globalThis.prksAcknowledgedPlaylistBase(known, []), null,
        "with no pair read together, offline has no base");
    /* An ACK that lands while an online read is in flight is newer than it. */
    globalThis.prksOfflineReadEntity = async (kind, id) => (kind === "playlist-state"
        ? { value: globalThis.prksNewPlaylistState(id), source: "server" }
        : { value: { id, title: "Read", description: "Read", original_url: "", items: [] }, source: "server" });
    heldEntities.set("playlist-edit-base:" + known, { playlist_id: known, fields: {
        title: { value: "Mine", revision: 4 }, description: { value: "", revision: 0 }, original_url: { value: "", revision: 0 } } });
    await globalThis.prksAcknowledgedPlaylistBase(known, []);
    const kept = heldEntities.get("playlist-edit-base:" + known).fields;
    assert.deepEqual(kept.title, { value: "Mine", revision: 4 }, "a late read never rolls the acknowledged pair back");
    assert.deepEqual(kept.description, { value: "Read", revision: 0 }, "and still records the fields it read");
    heldEntities.delete("playlist-edit-base:" + known);
    /* Another device writes while the record is read: the values are past the revisions. */
    let racedRevision = 0;
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        if (kind !== "playlist-state") {
            racedRevision += 1;
            return { value: { id, title: "Raced", description: "", original_url: "", items: [] }, source: "server" };
        }
        const state = globalThis.prksNewPlaylistState(id);
        state.fields.title.revision = racedRevision;
        return { value: state, source: "server" };
    };
    const raced = await globalThis.prksAcknowledgedPlaylistBase(known, []);
    assert.equal(raced.title, null, "a value read across its revision change forms no base");
    assert.deepEqual(raced.description, { value: "", revision: 0 }, "a field whose revision held keeps its pair");
    assert.equal(heldEntities.get("playlist-edit-base:" + known).fields.title, null, "and the raced pair is not kept");
    heldEntities.delete("playlist-edit-base:" + known);
    globalThis.prksOfflineReadEntity = async (kind, id) => (kind === "playlist-state"
        ? { value: globalThis.prksNewPlaylistState(id), source: "server" }
        : { value: { id, title: "Read", description: "Read", original_url: "", items: [] }, source: "server" });
    /* Another tab commits its ACK after this read and before this tab's write. */
    const merge = globalThis.prksOfflineCacheEditBase;
    globalThis.prksOfflineCacheEditBase = async (kind, id, read) => {
        heldEntities.set(kind + ":" + id, { playlist_id: known, fields: {
            title: { value: "Theirs", revision: 4 }, description: { value: "", revision: 0 }, original_url: { value: "", revision: 0 } } });
        return merge(kind, id, read);
    };
    try {
        await globalThis.prksAcknowledgedPlaylistBase(known, []);
    } finally {
        globalThis.prksOfflineCacheEditBase = merge;
    }
    assert.deepEqual(heldEntities.get("playlist-edit-base:" + known).fields.title, { value: "Theirs", revision: 4 },
        "a delayed write merges against the pair another tab committed");
    heldEntities.delete("playlist-edit-base:" + known);
}


/* The order a drag is measured from is one pair: the items and the order
 * revision read together. Two separate reads could put a newer order beside
 * an older revision, or the reverse, and the drag would overwrite an order
 * the user never saw. */
/* Any ACK that moves a video between playlists drops every kept order pair.
 * Opening the playlist online reads the pair again, so a drag made after the
 * device goes offline still has a base. */
async function anOnlineOpenKeepsTheOrderPair() {
    const id = "PL-" + "Q".repeat(32);
    const server = { order: ["W-1", "W-2"], revision: 6 };
    const detail = order => ({ id, title: "T", description: "", original_url: "",
        items: order.map(workId => item(workId)) });
    const record = source => ({ value: detail(server.order), source });
    const state = source => ({ value: Object.assign(globalThis.prksNewPlaylistState(id),
        { order_revision: server.revision }), source });
    const rendered = detail(["W-1", "W-2"]);
    let source = "server";
    let reads = 0;
    globalThis.prksOfflineReadEntity = async kind => {
        reads += 1;
        return kind === "playlist-state" ? state(source) : record(source);
    };
    let runtime = "online";
    globalThis.prksOfflineRuntimeState = () => runtime;
    try {
        heldEntities.delete("playlist-order-base:" + id);
        await globalThis.prksPreparePlaylistOrderBase(id, [], rendered);
        assert.deepEqual(heldEntities.get("playlist-order-base:" + id), { playlist_id: id, work_ids: ["W-1", "W-2"], revision: 6 },
            "an online open keeps the order and revision read together");

        runtime = "offline";
        source = "cache";
        assert.deepEqual(await globalThis.prksAcknowledgedPlaylistOrder(id, []), { work_ids: ["W-1", "W-2"], revision: 6 },
            "so an offline drag after it has a base");

        heldEntities.delete("playlist-order-base:" + id);
        reads = 0;
        assert.equal(await globalThis.prksPreparePlaylistOrderBase(id, [], rendered), null, "an offline open reads no pair");
        assert.equal(reads, 0, "and makes no read");
        assert.equal(heldEntities.get("playlist-order-base:" + id), undefined, "and keeps none");

        /* Another device reorders after the route rendered its detail and
         * before the background read: the newer pair is not what the page
         * shows, so it is not kept, and an offline drag from the rendered
         * order has no base (#1565 review). */
        runtime = "online";
        source = "server";
        server.order = ["W-2", "W-1"];
        server.revision = 7;
        assert.equal(await globalThis.prksPreparePlaylistOrderBase(id, [], rendered), null,
            "a pair read after the render that holds another order is not the page's base");
        assert.equal(heldEntities.get("playlist-order-base:" + id), undefined, "and is not kept");
        runtime = "offline";
        source = "cache";
        assert.equal(await globalThis.prksAcknowledgedPlaylistOrder(id, []), null,
            "so a drag offline from the rendered order is refused, not measured from the unseen reorder");

        /* Opening Edit reads the record too, but does not repaint the
         * pane's order: the newer order it reads is kept by no one. */
        runtime = "online";
        source = "server";
        assert(await globalThis.prksAcknowledgedPlaylistBase(id, []), "Edit has a field base");
        assert.equal(heldEntities.get("playlist-order-base:" + id), undefined,
            "an Edit open keeps no order pair (#1565 review)");
    } finally {
        delete globalThis.prksOfflineRuntimeState;
        heldEntities.delete("playlist-order-base:" + id);
    }
}

async function theOrderBaseIsOnePair() {
    const id = "PL-" + "O".repeat(32);
    const items = ids => ids.map(workId => item(workId));
    const stateAt = revision => Object.assign(globalThis.prksNewPlaylistState(id), { order_revision: revision });
    const reads = { state: { value: stateAt(3), source: "server" },
        record: { value: { id, title: "T", description: "", original_url: "", items: items(["W-1", "W-2"]) },
            source: "server" } };
    const recordOptions = [];
    globalThis.prksOfflineReadEntity = async (kind, _id, _path, options) => {
        if (kind === "playlist-state") return reads.state;
        recordOptions.push(options || {});
        return reads.record;
    };
    heldEntities.delete("playlist-order-base:" + id);
    assert.deepEqual(await globalThis.prksAcknowledgedPlaylistOrder(id, []), { work_ids: ["W-1", "W-2"], revision: 3 },
        "online, the order and the revision read together are the base");
    assert.equal(recordOptions[0].requestPolicy && recordOptions[0].requestPolicy.dedupe, false,
        "the record read never joins a flight older than the revision");
    assert.deepEqual(heldEntities.get("playlist-order-base:" + id), { playlist_id: id, work_ids: ["W-1", "W-2"], revision: 3 },
        "and is kept for an offline drag");

    reads.record = Object.assign({}, reads.record, { source: "cache" });
    assert.equal(await globalThis.prksAcknowledgedPlaylistOrder(id, []), null,
        "a server revision never pairs with a cached order");

    /* Offline: the kept pair, while the page shows that same order. */
    reads.state = { value: stateAt(5), source: "cache" };
    assert.deepEqual(await globalThis.prksAcknowledgedPlaylistOrder(id, []), { work_ids: ["W-1", "W-2"], revision: 3 },
        "offline, the base is the pair read together, not revision 5 beside the cached order");
    reads.record = Object.assign({}, reads.record, { value: Object.assign({}, reads.record.value,
        { items: items(["W-2", "W-1"]) }) });
    assert.equal(await globalThis.prksAcknowledgedPlaylistOrder(id, []), null,
        "a cached order the kept pair does not hold has no base: the drag would start from what the user never saw");
    heldEntities.delete("playlist-order-base:" + id);
    reads.record = Object.assign({}, reads.record, { value: Object.assign({}, reads.record.value,
        { items: items(["W-1", "W-2"]) }) });
    assert.equal(await globalThis.prksAcknowledgedPlaylistOrder(id, []), null,
        "with no pair read together, offline has no base");

    /* Another device reorders while the record is read. */
    let racedRevision = 0;
    globalThis.prksOfflineReadEntity = async kind => {
        if (kind !== "playlist-state") {
            racedRevision += 1;
            return { value: { id, title: "T", description: "", original_url: "", items: items(["W-2", "W-1"]) },
                source: "server" };
        }
        return { value: stateAt(racedRevision), source: "server" };
    };
    assert.equal(await globalThis.prksAcknowledgedPlaylistOrder(id, []), null,
        "an order read across its revision change forms no base");
    assert.equal(heldEntities.get("playlist-order-base:" + id), undefined, "and the raced pair is not kept");

    /* An online Edit reads the record too, but the pane does not repaint its
     * order from it: Edit leaves a held pair as it was and keeps none of its
     * own (#1565 review). */
    globalThis.prksOfflineReadEntity = async kind => (kind === "playlist-state"
        ? { value: stateAt(8), source: "server" }
        : { value: { id, title: "T", description: "", original_url: "", items: items(["W-2", "W-1"]) }, source: "server" });
    heldEntities.set("playlist-order-base:" + id, { playlist_id: id, work_ids: ["W-1", "W-2"], revision: 6 });
    await globalThis.prksAcknowledgedPlaylistBase(id, []);
    assert.deepEqual(heldEntities.get("playlist-order-base:" + id), { playlist_id: id, work_ids: ["W-1", "W-2"], revision: 6 },
        "the field pin leaves the order pair the page showed");
    heldEntities.delete("playlist-edit-base:" + id);

    /* An ACK that lands while an online read is in flight is newer than it. */
    heldEntities.set("playlist-order-base:" + id, { playlist_id: id, work_ids: ["W-2", "W-1"], revision: 9 });
    globalThis.prksOfflineReadEntity = async kind => (kind === "playlist-state"
        ? { value: stateAt(4), source: "server" }
        : { value: { id, title: "T", description: "", original_url: "", items: items(["W-1", "W-2"]) }, source: "server" });
    await globalThis.prksAcknowledgedPlaylistOrder(id, []);
    assert.deepEqual(heldEntities.get("playlist-order-base:" + id).revision, 9,
        "a late read never rolls the acknowledged pair back");
    heldEntities.delete("playlist-order-base:" + id);
}

/* The four relocated E2Es called these public wrappers with page.evaluate;
 * retain their observable queue/revision contract here with no browser/server. */
async function playlistApiCancellationOrderMembershipAndDeleteContract() {
    const store = newStore();
    globalThis.prksSync = { store };
    const existing = "PL-" + "E".repeat(32);
    const other = "PL-" + "F".repeat(32);
    const work = "W-1";
    const state = globalThis.prksNewPlaylistState(existing);
    state.fields.title.revision = 3;
    state.order_revision = 2;
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        if (kind === "work-playlist-state" && id === work) return {
            value: { work_id: work, playlist_id: existing, revision: 4 }, source: "cache"
        };
        if (id !== existing) return { value: null, source: "unavailable" };
        if (kind === "playlist-state") return { value: state, source: "cache" };
        if (kind === "playlist") return {
            value: {
                id: existing, title: "Lectures", description: "",
                original_url: "", items: [item("W-1"), item("W-2")]
            }, source: "cache"
        };
        return { value: null, source: "unavailable" };
    };
    // Offline, the order base is the pair an earlier online read held together.
    heldEntities.set("playlist-order-base:" + existing, { playlist_id: existing, work_ids: ["W-1", "W-2"], revision: 2 });
    // Offline, the base is the pair an earlier online Edit read together.
    heldEntities.set("playlist-edit-base:" + existing, { playlist_id: existing, fields: {
        title: { value: "Lectures", revision: 3 },
        description: { value: "", revision: 0 },
        original_url: { value: "", revision: 0 },
    } });

    const shown = { title: "Lectures", description: "", original_url: "" };
    const base = await globalThis.prksPinPlaylistEdit(existing, shown);
    assert.deepEqual(base.title, { value: "Lectures", revision: 3 }, "Edit pins the shown revision");
    await globalThis.updatePlaylist(existing, { title: "Temporary" }, { base });
    let rows = await rowsFor(store, "SET_PLAYLIST_FIELD");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.field, "title");
    assert.equal(rows[0].payload.value, "Temporary");
    assert.equal(rows[0].base_revision, 3);
    const reopened = await globalThis.prksPinPlaylistEdit(existing, Object.assign({}, shown, { title: "Temporary" }));
    assert.equal(reopened.title.pendingOp, rows[0].op_id, "Edit reopened on the unsent edit pins it");

    // Mutation negative-control: disable the actual durable writer. The
    // contract must detect that a nominally successful wrapper call failed
    // to cancel its previously queued operation.
    const write = globalThis.prksSavePlaylistFieldsDurably;
    try {
        globalThis.prksSavePlaylistFieldsDurably = async () => null;
        await globalThis.updatePlaylist(existing, { title: "Lectures" }, { base: reopened });
        rows = await rowsFor(store, "SET_PLAYLIST_FIELD");
        assert.throws(() => assert.deepEqual(rows, []), /AssertionError|Expected values/);
    } finally {
        globalThis.prksSavePlaylistFieldsDurably = write;
    }
    await globalThis.updatePlaylist(existing, { title: "Lectures" }, { base: reopened });
    assert.deepEqual(await rowsFor(store, "SET_PLAYLIST_FIELD"), [],
        "real updatePlaylist A→B→A leaves no intent");

    /* A Save whose session ends while its base is settled writes nothing. */
    {
        let live = true;
        const settle = globalThis.prksSettlePinnedPlaylistBase;
        globalThis.prksSettlePinnedPlaylistBase = async (...args) => { live = false; return settle(...args); };
        try {
            await globalThis.updatePlaylist(existing, { title: "Cancelled" }, { base, still: () => live });
        } finally {
            globalThis.prksSettlePinnedPlaylistBase = settle;
        }
        assert.deepEqual(await rowsFor(store, "SET_PLAYLIST_FIELD"), [],
            "a Save cancelled during its base read queues nothing");
        live = true;
        const write = globalThis.prksSavePlaylistFieldsDurably;
        globalThis.prksSavePlaylistFieldsDurably = (...args) => { const saved = write(...args); live = false; return saved; };
        try {
            await globalThis.updatePlaylist(existing, { title: "Cancelled" }, { base, still: () => live });
        } finally {
            globalThis.prksSavePlaylistFieldsDurably = write;
        }
        assert.deepEqual(await rowsFor(store, "SET_PLAYLIST_FIELD"), [],
            "a Save cancelled during its queue read queues nothing");
    }

    /* A session that ends after its replacement deleted the queued row aborts the write. */
    {
        const [queued] = await store.savePlaylistFields(existing, { title: "Queued" }, base);
        const shownQueued = Object.assign({}, base, { title: Object.assign({}, base.title,
            { pending: "Queued", pendingOp: queued.op_id }) });
        let checks = 0;
        await assert.rejects(store.savePlaylistFields(existing, { title: "Replaced" }, shownQueued, () => ++checks < 3),
            err => err.prksLocalStoreCode === "ownership_lost");
        assert.deepEqual((await rowsFor(store, "SET_PLAYLIST_FIELD")).map(r => r.payload.value), ["Queued"],
            "the queued row comes back");
        checks = 0;
        await assert.rejects(store.savePlaylistFields(existing, { title: base.title.value }, shownQueued, () => ++checks < 4),
            err => err.prksLocalStoreCode === "ownership_lost");
        assert.deepEqual((await rowsFor(store, "SET_PLAYLIST_FIELD")).map(r => r.payload.value), ["Queued"],
            "a revert whose session ends during the retired-ACK read keeps the queued row");
        await store.savePlaylistFields(existing, { title: base.title.value }, shownQueued);
    }

    /* #894: another tab saves the title after this editor opened. This
     * session's Save keeps the revision it was shown, so the server can
     * refuse it as a conflict instead of it replacing that save. */
    state.fields.title.revision = 4;
    await globalThis.updatePlaylist(existing, { title: "From a stale tab" }, { base });
    rows = await rowsFor(store, "SET_PLAYLIST_FIELD");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].base_revision, 3, "a stale editor never adopts the newer revision");
    await globalThis.updatePlaylist(existing, { title: "Lectures" }, { base: Object.assign({}, base,
        { title: Object.assign({}, base.title, { pending: "From a stale tab", pendingOp: rows[0].op_id }) }) });
    assert.deepEqual(await rowsFor(store, "SET_PLAYLIST_FIELD"), []);
    state.fields.title.revision = 3;

    await globalThis.reorderPlaylist(existing, ["W-2", "W-1"]);
    rows = await rowsFor(store, "REORDER_PLAYLIST_ITEMS");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].base_revision, 2);
    assert.deepEqual(rows[0].payload.work_ids, ["W-2", "W-1"]);
    await globalThis.reorderPlaylist(existing, ["W-1", "W-2"]);
    assert.deepEqual(await rowsFor(store, "REORDER_PLAYLIST_ITEMS"), [],
        "real reorderPlaylist second order supersedes first and cancels");

    await globalThis.addWorkToPlaylist(other, work);
    rows = await rowsFor(store, "SET_WORK_PLAYLIST");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.playlist_id, other);
    assert.equal(rows[0].base_revision, 4);
    await globalThis.addWorkToPlaylist(existing, work);
    assert.deepEqual(await rowsFor(store, "SET_WORK_PLAYLIST"), [],
        "real membership wrapper returns to server-known base with no request");

    const created = await globalThis.createPlaylist("Never sent", "Draft");
    assert.match(created, /^PL-[0-9A-F]{32}$/);
    assert.equal((await rowsFor(store, "CREATE_PLAYLIST")).length, 1);
    assert.deepEqual(await globalThis.deletePlaylistCanonical(created), { status: "deleted" });
    assert.deepEqual(await store.listOperations(), [],
        "real createPlaylist→deletePlaylistCanonical folds every unsent intent");
    // The deleted E2E also reconnected and checked the canonical DB. Reopen
    // transport on the empty durable queue: even a successfully running sync
    // worker must never attempt to send a folded create/delete pair.
    const sent = [];
    const runtime = runtimeFor(store, async envelope => {
        sent.push(envelope);
        throw new Error("folded create/delete reached transport");
    });
    try {
        await runtime.wake();
        await settle();
        assert.deepEqual(sent, [], "reconnect cannot transmit a folded operation");
    } finally {
        runtime.stop();
    }
    delete globalThis.prksSync;
}

async function onlyPlaylistFieldsAreWritable() {
    const store = newStore();
    for (const field of ["id", "item_count", ""]) {
        await assert.rejects(() => store.savePlaylistFields("PL-1", { [field]: "x" }, { [field]: { value: "", revision: 1 } }),
            error => error.prksLocalStoreCode === "unknown_field", field);
    }
}

/* PRKS answered that it has no such playlist, so the pair of an earlier visit is no base. */
async function aPlaylistThatIsGoneHasNoBase() {
    const id = "PL-GONE";
    await globalThis.prksOfflineCacheEditBase("playlist-edit-base", id, { fields: baseAt({ title: 4 }, { title: "Held" }) });
    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "unavailable" });
    assert.equal((await globalThis.prksAcknowledgedPlaylistBase(id, [])).title.revision, 4, "offline, that pair is the base");
    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "server" });
    assert.equal(await globalThis.prksAcknowledgedPlaylistBase(id, []), null);
}

async function aVideoNamesItsPlaylistAsSoonAsItIsFiled() {
    globalThis.prksSync = { store: newStore() };
    await globalThis.prksSetWorkPlaylistDurably("W-1", "PL-1", { playlist_id: "", revision: 0 }, { title: "Lectures" });
    assert.equal(globalThis.prksApplyPendingWorkPlaylists([{ id: "W-1", playlist_id: "" }])[0].playlist_id, "PL-1");
    delete globalThis.prksSync;
}

/* Delete on the playlist page. Another route may open in the pane while the
 * question is shown, or while the deletion is stored. */
async function deleteOnThePageAsksAndThenLeaves() {
    const cases = [
        { name: "confirmed", deleted: 1, left: ["#/playlists"] },
        { name: "refused", answer: false, deleted: 0, left: [] },
        { name: "another route opened during the question", leaves: "question", deleted: 0, left: [] },
        { name: "another route opened during the deletion", leaves: "deletion", deleted: 1, left: [] },
    ];
    for (const { name, answer = true, leaves, deleted, left } of cases) {
        const store = newStore();
        const visited = [];
        const asked = [];
        let owns = true;
        globalThis.prksSync = { store, changed: () => { if (leaves === "deletion") owns = false; } };
        globalThis.prksTabContextOwnsEntityRoute = (_ctx, generation, kind, id) =>
            owns && generation === 3 && kind === "playlist" && id === "PL-1";
        globalThis.prksConfirmDestructive = async (question) => {
            asked.push(question.message);
            if (leaves === "question") owns = false;
            return answer;
        };
        globalThis.prksNavigate = (hash) => { visited.push(hash); };
        const ctx = { tabId: "main", generation: 3, ui: { playlistEditing: true } };
        await globalThis.deletePlaylistFromDetail(ctx, { id: "PL-1", title: "Lectures", items: [item("W-1"), item("W-2")] });
        assert.deepEqual(asked, [globalThis.prksI18n.t("playlists.delete.withItems", { title: "Lectures", count: 2 })], name);
        assert.equal((await rowsFor(store, "DELETE_PLAYLIST")).length, deleted, name);
        assert.deepEqual(visited, left, name);
        assert.equal(ctx.ui.playlistEditing, !left.length, name);
    }
    for (const key of ["prksSync", "prksTabContextOwnsEntityRoute", "prksConfirmDestructive", "prksNavigate"]) delete globalThis[key];
}

async function main() {
    await aPlaylistIsAValidDestinationImmediately();
    await anEmptyTitleBecomesThePlaceholder();
    await fieldEditsCoalesceAndCancel();
    await aRevertAfterTheShownEditSyncedIsSaved();
    await equalTextAtAnotherBaseIsNotTheShownEdit();
    await oneSyncingFieldDoesNotBlockAnother();
    await aVideosPlaylistIsAScalarThatCancels();
    await aPendingMembershipShowsOnBothEnds();
    await theOrderIsOneAggregateThatCoalesces();
    await aPendingOrderShowsOnThePlaylistPage();
    await anOrderIsNotAMembershipChange();
    await anOrderTooLongToTravelIsRefused();
    await deletingCancelsWhatWasNeverSent();
    await aSentMembershipIsWaitedForRatherThanRewritten();
    await deletingAPlaylistCreatedHereFoldsItAway();
    await aPendingDeletionIsATombstone();
    await theBaseIsAcknowledgedAndNeverGuessed();
    await theOrderBaseIsOnePair();
    await anOnlineOpenKeepsTheOrderPair();
    await playlistApiCancellationOrderMembershipAndDeleteContract();
    await onlyPlaylistFieldsAreWritable();
    await aPlaylistThatIsGoneHasNoBase();
    await aVideoNamesItsPlaylistAsSoonAsItIsFiled();
    await deleteOnThePageAsksAndThenLeaves();
    console.log("All " + checks + " playlist checks passed");
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
