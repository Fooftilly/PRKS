"use strict";
/* A deletion never overtakes a change that PRKS may already have received,
 * and never throws one away. The rule holds for each record type and for
 * each kind of change that names the record. */
const assert = require("node:assert/strict");
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/person-group-state.js");
require("../../frontend/js/playlist-state.js");
require("../../frontend/js/position-state.js");
require("../../frontend/js/folder-state.js");
require("../../frontend/js/tag-vocabulary-state.js");
require("../../frontend/js/argument-state.js");

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const field = (name, value) => ({ [name]: { value, revision: 4 } });

const FAMILIES = {
    DELETE_PERSON_GROUP: {
        handler: globalThis.prksPersonGroupDeleteSyncHandler,
        remove: (store) => store.deletePersonGroup("X"),
        own: {
            creation: (store) => store.createPersonGroup({ name: "Group" }),
            name: async (store) => (await store.savePersonGroupFields("X", { name: "New" }, field("name", "Old")))[0],
            member: (store) => store.setPersonGroupMember("X", "P-1", true, { present: false, revision: 4 }),
        },
        others: {
            "a child group": (store) => store.createPersonGroup({ name: "Child", parent_id: "X" }),
            "a group moved under it": async (store) =>
                (await store.savePersonGroupFields("PG-2", { parent_id: "X" }, field("parent_id", "")))[0],
        },
    },
    DELETE_PLAYLIST: {
        handler: globalThis.prksPlaylistDeleteSyncHandler,
        remove: (store) => store.deletePlaylist("X"),
        own: {
            creation: (store) => store.createPlaylist({ title: "Playlist" }),
            title: async (store) => (await store.savePlaylistFields("X", { title: "New" }, field("title", "Old")))[0],
            order: (store) => store.reorderPlaylistItems("X", ["W-2", "W-1"], { work_ids: ["W-1", "W-2"], revision: 4 }),
            file: (store) => store.setWorkPlaylist("W-1", "X", { playlist_id: "", revision: 4 }),
        },
    },
    DELETE_POSITION: {
        handler: globalThis.prksPositionDeleteSyncHandler,
        remove: (store) => store.deletePosition("X"),
        own: {
            creation: (store) => store.createPosition({ name: "Position" }),
            name: async (store) => (await store.savePositionFields("X", { name: "New" }, field("name", "Old")))[0],
        },
    },
    DELETE_FOLDER: {
        handler: globalThis.prksFolderDeleteSyncHandler,
        remove: (store) => store.deleteFolder("X"),
        own: {
            creation: (store) => store.createFolder({ title: "Folder" }),
            title: async (store) => (await store.saveFolderFields("X", { title: "New" }, field("title", "Old")))[0],
            file: (store) => store.setWorkFolder("W-1", "X", { folder_id: "", revision: 4 }),
        },
    },
    DELETE_TAG: {
        handler: globalThis.prksTagDeleteSyncHandler,
        remove: (store) => store.deleteTag("X"),
        own: {
            creation: (store) => store.createTag({ name: "Tag" }, []),
            attachment: (store) => store.coalesceWorkTag("W-1", "X", true, false, 4, { id: "X", name: "Tag" }),
        },
    },
    DELETE_ARGUMENT: {
        handler: globalThis.prksArgumentDeleteSyncHandler,
        remove: (store) => store.deleteArgument("X"),
        own: {
            creation: (store) => store.createArgument({ name: "Argument" }),
            name: async (store) => (await store.saveArgumentFields("X", { name: "New" }, field("name", "Old")))[0],
            sources: (store) => store.setArgumentSources("X", [{ work_id: "W-1", pages: "" }], { sources: [], revision: 4 }),
            targets: (store) => store.setArgumentTargets("X", [{ type: "position", id: "P-1", verdict_id: "supports" }],
                { targets: [], revision: 4 }),
        },
    },
};

/** What the page sends when the queue is read with the newest change first. */
async function sentBy(store, handler) {
    const list = store.listOperations.bind(store);
    store.listOperations = async () => (await list()).reverse();
    const sent = [];
    const accepts = { isResult: () => true, terminal: () => null, reconcile: async () => true };
    const handlers = Object.fromEntries((await list()).map(({ operation }) =>
        [operation, operation.startsWith("DELETE_") ? Object.assign({}, handler, accepts) : accepts]));
    const runtime = globalThis.createPrksSyncRuntime({
        store, handlers, online: () => true,
        request: async (_url, options) => {
            sent.push(JSON.parse(options.body).op_id);
            return { ok: true, status: 200, json: async () => ({ code: "ACKNOWLEDGED", changed: true, server_revision: 5 }) };
        },
    });
    await runtime.wake();
    for (let turn = 0; turn < 100; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
    runtime.stop();
    store.listOperations = list;
    return sent;
}

/** The queue with one change and the deletion made after it. `prepare` says how far the change got. */
async function queueWith(family, change, prepare) {
    const store = createPrksLocalStore({ dbName: "prks-local-v2:test", indexedDB: createFakeIndexedDBFactory(), uuid,
        now: () => Date.now() - 60000 });
    let edit = await change(store);
    const named = JSON.stringify([edit.entity_id, edit.payload]).includes('"X"');
    if (prepare) await prepare(store, edit);
    edit = (await store.listOperations())[0];
    const record = named ? "X" : edit.entity_id;
    const deletion = await family.remove(new Proxy(store, { get: (target, name) =>
        (name.startsWith("delete") ? (_id) => target[name](record) : target[name]) }));
    return { store, edit, deletion };
}

const attempted = async (store, edit) => {
    await store.updateOperationSyncState(edit.op_id, { status: "syncing", bump_attempt: true });
    await store.updateOperationSyncState(edit.op_id, { status: "pending" });
};
const inFlightInAnotherTab = (store, edit) =>
    store.claimOperation(edit.op_id, { owner: "another tab", until: Date.now() + 60000 });

const VIDEO = { title: "Talk", doc_type: "video", source: { kind: "video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } };
globalThis.prksIsValidYoutubeUrl = (url) => url.includes("youtube.com/watch");
const createVideo = async (store, fields) => (await store.createWork(Object.assign({}, VIDEO, fields))).create;
const linkTo = (type) => async (store, id) => {
    const project = (await store.createProject({ title: "Project" })).entity_id;
    return store.createProjectLink(project, { target: { type, id }, question_id: null, role: "related" }, { label: "Linked" });
};

/* A record that was never sent, and a change of another record that waits for
 * its creation. The change is kept when it has a meaning without the record. */
const UNSENT = {
    "a Playlist with a new Work": {
        create: (store) => store.createPlaylist({ title: "Playlist" }),
        waiting: (store, id) => createVideo(store, { playlist_id: id }),
        remove: (store, id) => store.deletePlaylist(id),
        kept: true,
    },
    "a Position with an Argument": {
        create: (store) => store.createPosition({ name: "Position" }),
        waiting: (store, id) => store.createArgument({ name: "Argument",
            targets: [{ type: "position", id, verdict_id: "supports" }] }),
        remove: (store, id) => store.deletePosition(id),
        kept: true,
    },
    "a Work with a Project link": {
        create: (store) => createVideo(store),
        waiting: linkTo("work"),
        remove: (store, id) => store.deleteWork(id),
    },
    "a Concept with a Project link": {
        create: (store) => store.createConcept({ name: "Concept" }),
        waiting: linkTo("concept"),
        remove: (store, id) => store.deleteConcept(id),
    },
};

async function unsentRecordsLeaveNothingStranded() {
    for (const [what, { create, waiting, remove, kept }] of Object.entries(UNSENT)) {
        const store = createPrksLocalStore({ dbName: "prks-local-v2:test", indexedDB: createFakeIndexedDBFactory(), uuid });
        const creation = await create(store);
        const change = await waiting(store, creation.entity_id);
        assert.ok(change.depends_on.includes(creation.op_id), what);
        const deletion = await remove(store, creation.entity_id);

        const rows = await store.listOperations();
        const ids = rows.map((row) => row.op_id);
        for (const row of rows) {
            for (const dep of row.depends_on) assert.ok(ids.includes(dep), what + ": " + row.operation + " waits for a queued row");
        }
        const other = rows.filter((row) => row.operation === "CREATE_PROJECT").map((row) => row.op_id);
        const expected = kept ? [creation.op_id, change.op_id, deletion.op_id] : other;
        assert.deepEqual(ids, expected, what);
        assert.equal(deletion === null, !kept, what);

        const sent = [];
        const accepts = { isResult: () => true, terminal: () => null, reconcile: async () => true };
        const runtime = globalThis.createPrksSyncRuntime({
            store, online: () => true, handlers: Object.fromEntries(rows.map(({ operation }) => [operation, accepts])),
            request: async (_url, options) => {
                sent.push(JSON.parse(options.body).op_id);
                return { ok: true, status: 200, json: async () => ({ code: "ACKNOWLEDGED", server_revision: 1 }) };
            },
        });
        await runtime.wake();
        runtime.stop();
        assert.deepEqual(sent, expected, what + " sends everything that is left, in order");
        assert.deepEqual(await store.listOperations(), [], what + " empties the queue");
    }
}

/* The waiting change also waits for a creation that another tab is sending.
 * The deletion must not overtake it, and must not wait for it once that
 * creation is refused. */
const TWO_CREATIONS = {
    "a Playlist and a Folder with a new Work": {
        handler: globalThis.prksPlaylistDeleteSyncHandler,
        create: (store) => store.createPlaylist({ title: "Playlist" }),
        other: (store) => store.createFolder({ title: "Folder" }),
        waiting: (store, id, other) => createVideo(store, { playlist_id: id, folder_id: other }),
        remove: (store, id) => store.deletePlaylist(id),
    },
    "two Positions with an Argument": {
        handler: globalThis.prksPositionDeleteSyncHandler,
        create: (store) => store.createPosition({ name: "Position" }),
        other: (store) => store.createPosition({ name: "Other" }),
        waiting: (store, id, other) => store.createArgument({ name: "Argument",
            targets: [id, other].map((target) => ({ type: "position", id: target, verdict_id: "supports" })) }),
        remove: (store, id) => store.deletePosition(id),
    },
};

async function aDeletionWaitsForAChangeHeldElsewhere() {
    for (const [what, { handler, create, other, waiting, remove }] of Object.entries(TWO_CREATIONS)) {
        for (const refused of [false, true]) {
            const store = createPrksLocalStore({ dbName: "prks-local-v2:test", indexedDB: createFakeIndexedDBFactory(), uuid });
            const creation = await create(store);
            const elsewhere = await other(store);
            const change = await waiting(store, creation.entity_id, elsewhere.entity_id);
            assert.deepEqual([...change.depends_on].sort(), [creation.op_id, elsewhere.op_id].sort(), what);
            const deletion = await remove(store, creation.entity_id);
            await inFlightInAnotherTab(store, elsewhere);

            const sent = [];
            const accepts = { isResult: () => true, terminal: () => null, reconcile: async () => true };
            const handlers = Object.fromEntries((await store.listOperations()).map(({ operation }) =>
                [operation, operation.startsWith("DELETE_") ? Object.assign({}, handler, accepts) : accepts]));
            const runtime = globalThis.createPrksSyncRuntime({
                store, handlers, online: () => true,
                request: async (_url, options) => {
                    sent.push(JSON.parse(options.body).op_id);
                    return { ok: true, status: 200, json: async () => ({ code: "ACKNOWLEDGED", server_revision: 1 }) };
                },
            });
            await runtime.wake();
            assert.deepEqual(sent, [creation.op_id], what + ": the deletion waits for the other tab");

            if (refused) {
                await store.updateOperationSyncState(elsewhere.op_id, { status: "conflict", server_result: { code: "REFUSED" } });
                await store.markDependentsFailed(elsewhere.op_id);
            } else {
                await store.updateOperationSyncState(elsewhere.op_id, { status: "acknowledged" });
            }
            await runtime.wake();
            runtime.stop();
            assert.deepEqual(sent, refused ? [creation.op_id, deletion.op_id]
                : [creation.op_id, change.op_id, deletion.op_id], what + (refused ? " (refused)" : ""));
        }
    }
}

/* Another Concept's parent set loses the deleted parent and stays queued. */
async function aParentSetOutlivesAnUnsentParent() {
    const store = createPrksLocalStore({ dbName: "prks-local-v2:test", indexedDB: createFakeIndexedDBFactory(), uuid });
    const parent = await store.createConcept({ name: "Parent" });
    const child = await store.setConceptParents("C-1", [parent.entity_id, "C-2"], { parent_ids: [], revision: 3 });
    await linkTo("concept")(store, parent.entity_id);
    assert.equal(await store.deleteConcept(parent.entity_id), null);
    const rows = await store.listOperations();
    assert.deepEqual(rows.map((row) => [row.operation, row.status]),
        [["SET_CONCEPT_PARENTS", "pending"], ["CREATE_PROJECT", "pending"]]);
    assert.equal(rows[0].op_id, child.op_id);
    assert.deepEqual([rows[0].payload.parent_ids, rows[0].depends_on], [["C-2"], []]);
}

async function main() {
    await unsentRecordsLeaveNothingStranded();
    await aDeletionWaitsForAChangeHeldElsewhere();
    await aParentSetOutlivesAnUnsentParent();
    for (const [operation, family] of Object.entries(FAMILIES)) {
        for (const [kind, change] of Object.entries(Object.assign({}, family.own, family.others))) {
            const what = operation + " after " + kind;
            const { store, edit, deletion } = await queueWith(family, change, attempted);
            assert.equal(deletion.operation, operation, what);
            assert.equal(deletion.base_revision, null, what + " measures nothing");
            assert.deepEqual((await store.listOperations()).find((row) => row.op_id === edit.op_id), edit,
                what + " leaves a change that may have arrived as it is");
            assert.deepEqual(await sentBy(store, family.handler), [edit.op_id, deletion.op_id], what);

            const busy = await queueWith(family, change, inFlightInAnotherTab);
            assert.deepEqual(await sentBy(busy.store, family.handler), [], what + ", still in flight");
        }
        for (const [kind, change] of Object.entries(family.others || {})) {
            const { store, edit, deletion } = await queueWith(family, change);
            assert.deepEqual(await sentBy(store, family.handler), [edit.op_id, deletion.op_id],
                operation + " after " + kind + " that was never sent");
        }
    }
    console.log("delete ordering checks passed");
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
