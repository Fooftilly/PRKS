"use strict";
/* Folders: four shapes, and how they compose.
 *
 * What this covers and nothing else does cheaply: a folder created here is a
 * valid destination immediately and everything filed into it waits for it;
 * moving a folder is a FIELD edit that cancels when taken back; which folder a
 * Work is in is a scalar on the WORK, so filing, moving and clearing are one
 * operation; and deleting reasons about every intent naming the folder rather
 * than leaving the server work the next operation destroys.
 */
const strict = require("assert/strict");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/folder-state.js");
require("../../frontend/js/folder-tag-state.js");

/* The canonical api.js wrappers, evaluated from the shipped source. */
globalThis.window = globalThis;
{
    const { loadFrontendFunctions } = require("./lib/top_level_function.js");
    loadFrontendFunctions("js/app.js", ["prksDurableOperationsOrNone"]);
    loadFrontendFunctions("js/api.js", ["prksFolderSaveMessage", "prksFileWorkInFolder",
        "addWorkToFolder", "patchWorkFolder", "createFolder", "patchFolder", "deleteFolderCanonical",
        "prksEnqueueFolderTag", "addTagToFolder", "removeTagFromFolder"]);
}

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 16; i++) await tick(); }
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });

function baseAt(revisions, values) {
    const base = {};
    globalThis.PRKS_FOLDER_FIELDS.forEach(function (name) {
        base[name] = {
            value: (values && values[name]) || "",
            revision: (revisions && revisions[name]) || 0,
        };
    });
    return base;
}

const rowsFor = async (store, operation) =>
    (await store.listOperations()).filter(r => r.operation === operation);

function folderAck(op) {
    return { code: "ACKNOWLEDGED", folder_id: op.entity_id, changed: true,
        folder: { id: op.entity_id, title: op.payload.title,
            description: op.payload.description, private_notes: op.payload.private_notes,
            parent_id: op.payload.parent_id || null, work_count: 0, child_count: 0 } };
}
function filingAck(op, revision) {
    return { code: "ACKNOWLEDGED", work_id: op.entity_id, changed: true,
        folder_id: op.payload.folder_id, folder_title: "Drafts",
        server_revision: revision };
}

function runtimeFor(store, respond) {
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    return globalThis.createPrksSyncRuntime({
        store, online: () => true, request: respond,
        handlers: {
            CREATE_FOLDER: silent(globalThis.prksFolderCreateSyncHandler),
            SET_FOLDER_FIELD: silent(globalThis.prksFolderFieldSyncHandler),
            DELETE_FOLDER: silent(globalThis.prksFolderDeleteSyncHandler),
            SET_WORK_FOLDER: silent(globalThis.prksWorkFolderSyncHandler),
        },
    });
}

/* ---- construction ---- */

async function aFolderIsAValidDestinationImmediately() {
    const store = newStore();
    const created = await store.createFolder({ title: "Drafts", description: "WIP" });
    assert.match(created.entity_id, /^F-[0-9A-F]{32}$/,
        "a permanent distributed id, minted here -- never remapped later");
    assert.equal(created.base_revision, null, "construction is not mutation");

    const ops = await store.listOperations();
    const library = globalThis.prksEffectiveFolders([], ops);
    assert.equal(library.length, 1);
    assert.equal(library[0].title, "Drafts");

    /* Filing a Work into it waits for it, by the GENERIC mechanism: the server
     * cannot file anything in a folder it has never heard of. */
    const filed = await store.setWorkFolder("W-1", created.entity_id,
        { folder_id: "", revision: 0 });
    assert.deepEqual(filed.depends_on, [created.op_id]);

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: true, status: 200, json: async () =>
            (body.operation === "CREATE_FOLDER" ? folderAck(body) : filingAck(body, 1)) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ["CREATE_FOLDER", "SET_WORK_FOLDER"],
        "the folder exists on the server before anything is filed in it");
    assert.equal((await store.listOperations()).length, 0, "and both retire");
}

async function aFolderCreatedHereIsTaggedAfterItExists() {
    const store = newStore();
    const created = await store.createFolder({ title: "Tagged early" });
    const tagged = await store.coalesceFolderTag(created.entity_id, "T-1", true, false, 0,
        { id: "T-1", name: "Reading", color: null, aliases: [] });
    assert.deepEqual(tagged.depends_on, [created.op_id],
        "the server cannot tag a folder it has never heard of");
    const known = await store.coalesceFolderTag("F-KNOWN", "T-1", true, false, 0,
        { id: "T-1", name: "Reading", color: null, aliases: [] });
    assert.deepEqual(known.depends_on, [], "an acknowledged folder waits for nothing");
}

async function refusedCreateStaysInDiagnosticsButNotTheFolderLibrary() {
    const store = newStore();
    const created = await store.createFolder({ title: "Already taken" });
    const pending = await store.listOperations();
    assert.deepEqual(globalThis.prksEffectiveFolders([], pending).map(row => row.id),
        [created.entity_id], "an unsent offline create is immediately visible");
    const runtime = runtimeFor(store, async () => ({
        ok: false, status: 409,
        json: async () => ({ code: "TITLE_TAKEN", folder_id: created.entity_id }),
    }));
    await runtime.wake();
    await settle();
    runtime.stop();
    const rows = await store.listOperations();
    assert.equal(rows.length, 1, "the conflict is retained for explicit Diagnostics resolution");
    assert.equal(rows[0].status, "conflict");
    assert.equal(rows[0].server_result.code, "TITLE_TAKEN");
    assert.deepEqual(globalThis.prksEffectiveFolders([], rows), [],
        "terminally refused creation cannot appear as a real folder");
    assert.deepEqual(globalThis.prksEffectiveFolders([{ id: "F-real", title: "Already taken" }], rows)
        .map(row => row.id), ["F-real"],
        "the acknowledged server folder remains; no phantom duplicate");
    assert.equal((await store.stats()).byStatus.conflict, 1,
        "the operation is not silently discarded");
}

async function aRefusedFolderCreateDoesNotStrandTheWorksFolderProjection() {
    const store = newStore();
    const created = await store.createFolder({ title: "Already taken" });
    const filing = await store.setWorkFolder("W-1", created.entity_id,
        { folder_id: "F-old", revision: 2 });
    assert.deepEqual(filing.depends_on, [created.op_id],
        "a Work filing waits for the folder create it references");

    const previous = { id: "W-1", folder_id: "F-old", folder_title: "Existing" };
    const catalogue = [{ id: "F-old", title: "Existing" }];
    const pending = await store.listOperations();
    assert.equal(globalThis.prksEffectiveWorkFolder(previous, pending,
        globalThis.prksEffectiveFolders(catalogue, pending)).folder_id, created.entity_id,
    "the optimistic filing is visible before the server refuses its destination");

    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        assert.equal(body.operation, "CREATE_FOLDER",
            "dependent filing must never be sent after refused creation");
        return { ok: false, status: 409,
            json: async () => ({ code: "TITLE_TAKEN", folder_id: created.entity_id }) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();

    const ops = await store.listOperations();
    assert.equal(ops.length, 2, "both operations remain available in Diagnostics");
    assert.equal(ops.find(op => op.op_id === created.op_id).status, "conflict");
    const dependent = ops.find(op => op.op_id === filing.op_id);
    assert.equal(dependent.status, "conflict");
    assert.equal(dependent.server_result.code, "DEPENDENCY_FAILED");

    assert.deepEqual(globalThis.prksEffectiveFolders(catalogue, ops), catalogue,
        "the refused folder is absent from the catalogue");
    assert.equal(globalThis.prksPendingWorkFolders(ops).size, 0,
        "the refused dependent filing does not override the server state");
    assert.deepEqual(globalThis.prksEffectiveWorkFolder(previous, ops, catalogue), previous,
        "Work detail falls back to its acknowledged folder and name");
    assert.deepEqual(globalThis.prksEffectiveWorkFolderRows([previous], ops, catalogue), [previous],
        "Work lists use the same acknowledged fallback");
    assert.equal(globalThis.prksSetPendingWorkFolders(ops, catalogue), 0);
    assert.deepEqual(globalThis.prksApplyPendingWorkFolders([previous]), [previous],
        "synchronous Work cards do not retain the ghost destination");
    assert.deepEqual(globalThis.prksEffectiveFolderDetail({
        id: "F-old", title: "Existing", works: [{ id: "W-1" }]
    }, ops, []).works.map(row => row.id), ["W-1"],
    "the Work remains visible in its acknowledged Folder detail");
    assert.equal((await store.stats()).byStatus.conflict, 2,
        "neither rejected operation is silently discarded");
}

async function failedDependencyWriteRecoversWithoutResendingCreate() {
    // The terminal create is already committed before the dependent walk.
    // If the local transaction aborts, only a fresh drain/restart can repair
    // the pending Work filing; the server must never see the create twice.
    for (const restart of [false, true]) {
        const store = newStore();
        const created = await store.createFolder({ title: "Refused locally" });
        const filing = await store.setWorkFolder("W-1", created.entity_id,
            { folder_id: "F-old", revision: 2 });
        const original = store.markDependentsFailed.bind(store);
        let failedOnce = false;
        store.markDependentsFailed = async (...args) => {
            if (!failedOnce) {
                failedOnce = true;
                throw new Error("simulated IndexedDB transaction failure");
            }
            return original(...args);
        };
        let sent = 0;
        const respond = async () => {
            sent += 1;
            return { ok: false, status: 409,
                json: async () => ({ code: "TITLE_TAKEN", folder_id: created.entity_id }) };
        };
        const first = runtimeFor(store, respond);
        await first.wake();
        const unfinished = await store.listOperations();
        assert.equal(unfinished.find(op => op.op_id === created.op_id).status, "conflict",
            "the terminal parent remains durably settled despite a dependent write failure");
        assert.equal(unfinished.find(op => op.op_id === filing.op_id).status, "pending",
            "the failed IndexedDB write leaves a dependent requiring recovery");
        assert.equal(sent, 1, "the refused construction reached the server once");

        // Restart uses the same durable store but a new coordinator. The
        // same-runtime case exercises the scheduled wake's recovery logic.
        if (restart) first.stop();
        const recovered = restart ? runtimeFor(store, respond) : first;
        await recovered.wake();
        const ops = await store.listOperations();
        assert.equal(ops.find(op => op.op_id === created.op_id).status, "conflict");
        assert.equal(ops.find(op => op.op_id === filing.op_id).status, "conflict");
        assert.equal(ops.find(op => op.op_id === filing.op_id).server_result.code,
            "DEPENDENCY_FAILED");
        assert.equal(sent, 1, "recovery never resends a rejected construction");
        assert.equal((await store.stats()).byStatus.conflict, 2,
            "the operation and dependent remain in Diagnostics");
        recovered.stop();
    }
}

async function failedRecoveryDoesNotStarveUnrelatedFolderCreates() {
    const store = newStore();
    const refused = await store.createFolder({ title: "Taken" });
    const dependent = await store.setWorkFolder("W-1", refused.entity_id,
        { folder_id: "F-old", revision: 1 });
    const original = store.markDependentsFailed.bind(store);
    store.markDependentsFailed = async () => {
        throw new Error("persistent IndexedDB failure during descendant walk");
    };
    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const op = JSON.parse(options.body);
        sent.push(op.entity_id);
        if (op.entity_id === refused.entity_id) {
            return { ok: false, status: 409,
                json: async () => ({ code: "TITLE_TAKEN", folder_id: op.entity_id }) };
        }
        return { ok: true, status: 200, json: async () => folderAck(op) };
    });
    await runtime.wake();
    assert.equal((await store.listOperations()).find(op => op.op_id === dependent.op_id).status,
        "pending", "a persistent failure leaves dependent intents unpropagated");
    const healthy = await store.createFolder({ title: "Unrelated" });
    await runtime.wake();
    assert.deepEqual(sent, [refused.entity_id, healthy.entity_id],
        "recovery write failures must not block an unrelated durable operation");
    assert.equal((await store.listOperations()).some(op => op.op_id === healthy.op_id), false,
        "the unrelated acknowledgement must retire normally");

    store.markDependentsFailed = original;
    await runtime.wake();
    const settled = await store.listOperations();
    assert.equal(settled.find(op => op.op_id === dependent.op_id).status, "conflict",
        "a later successful wake repairs the original pending descendant");
    let repairCalls = 0;
    store.markDependentsFailed = async (...args) => {
        repairCalls += 1;
        return original(...args);
    };
    await runtime.wake();
    assert.equal(repairCalls, 0,
        "settled terminal conflicts do not open unnecessary readwrite transactions");
    runtime.stop();
}

async function consumedFailureRecoversDependentsAfterRestart() {
    const store = newStore();
    const created = await store.createFolder({ title: "Never acknowledged" });
    const dependent = await store.setWorkFolder("W-1", created.entity_id,
        { folder_id: "F-old", revision: 1 });
    // A crash after the discard's acknowledged state was written but before
    // the dependent walk must be repairable without resending the operation.
    await store.updateOperationSyncState(created.op_id, {
        status: "acknowledged", server_result: { code: "INVALID_ENVELOPE" },
    });
    let sent = 0;
    const runtime = runtimeFor(store, async () => { sent += 1; throw Error("no send expected"); });
    await runtime.wake();
    const rows = await store.listOperations();
    assert.equal(rows.find(op => op.op_id === dependent.op_id).status, "conflict");
    assert.equal(rows.find(op => op.op_id === dependent.op_id).server_result.code,
        "DEPENDENCY_FAILED");
    assert.equal(sent, 0, "recovery must not retry an already-consumed refusal");
    runtime.stop();
}

async function aRefusedParentCreationDoesNotHideExistingSubfolders() {
    const store = newStore();
    const created = await store.createFolder({ title: "Refused destination" });
    const [move] = await store.saveFolderFields("F-existing",
        { parent_id: created.entity_id },
        baseAt({ parent_id: 2 }, { parent_id: "F-old" }));
    assert.deepEqual(move.depends_on, [created.op_id]);
    const originals = [
        { id: "F-old", title: "Original parent", parent_id: null, child_count: 1 },
        { id: "F-existing", title: "Existing subtree", parent_id: "F-old", child_count: 0 },
    ];
    const optimistic = globalThis.prksEffectiveFolders(originals, await store.listOperations());
    assert.equal(optimistic.find(row => row.id === "F-existing").parent_id,
        created.entity_id, "the pending move is visible before rejection");
    const runtime = runtimeFor(store, async (_path, options) => {
        const op = JSON.parse(options.body);
        assert.equal(op.operation, "CREATE_FOLDER",
            "the rejected parent must prevent sending the dependent move");
        return { ok: false, status: 409,
            json: async () => ({ code: "TITLE_TAKEN", folder_id: created.entity_id }) };
    });
    await runtime.wake();
    const operations = await store.listOperations();
    assert.equal(operations.find(op => op.op_id === move.op_id).status, "conflict");
    assert.equal(operations.find(op => op.op_id === move.op_id).server_result.code,
        "DEPENDENCY_FAILED");
    const restored = globalThis.prksEffectiveFolders(originals, operations);
    assert.deepEqual(new Map(restored.map(row => [row.id, row])),
        new Map(originals.map(row => [row.id, row])),
        "a failed move restores the existing folder and its acknowledged tree");
    assert.equal(globalThis.prksEffectiveFolderDetail(originals[1], operations, []).parent_id,
        "F-old", "Folder detail must also use the acknowledged parent");
    assert.equal((await store.stats()).byStatus.conflict, 2,
        "both refused intents remain in Diagnostics");
    runtime.stop();
}

async function anEmptyTitleBecomesThePlaceholder() {
    const store = newStore();
    const created = await store.createFolder({ title: "   " });
    assert.equal(created.payload.title, "Untitled Folder",
        "the same substitution the ordinary endpoint has always made");
}

async function aFolderInsideALocalFolderWaitsForIt() {
    const store = newStore();
    const parent = await store.createFolder({ title: "Top" });
    const child = await store.createFolder({ title: "Child", parent_id: parent.entity_id });
    assert.deepEqual(child.depends_on, [parent.op_id]);
    const tree = globalThis.prksEffectiveFolders([], await store.listOperations());
    assert.equal(tree.find(f => f.title === "Child").parent_id, parent.entity_id);
}

/* ---- fields ---- */

async function fieldEditsCoalesceAndCancel() {
    const store = newStore();
    const base = baseAt({ title: 4 }, { title: "Drafts" });
    await store.saveFolderFields("F-1", { title: "Working" }, base);
    await store.saveFolderFields("F-1", { title: "In progress" }, base);
    let rows = await rowsFor(store, "SET_FOLDER_FIELD");
    assert.equal(rows.length, 1, "a never-sent row is rewritten, not stacked");
    assert.equal(rows[0].payload.value, "In progress");
    assert.equal(rows[0].base_revision, 4);

    // Renamed back to what the server already holds: not two changes, none.
    await store.saveFolderFields("F-1", { title: "Drafts" }, base);
    assert.equal((await rowsFor(store, "SET_FOLDER_FIELD")).length, 0);

    // Two fields are two decisions, each with its own base.
    await store.saveFolderFields("F-1",
        { title: "Working", description: "Now described" },
        baseAt({ title: 4, description: 9 }, { title: "Drafts" }));
    rows = await rowsFor(store, "SET_FOLDER_FIELD");
    assert.equal(rows.length, 2);
    const byField = new Map(rows.map(r => [r.payload.field, r]));
    assert.equal(byField.get("description").base_revision, 9);

    /* A busy field blocks its own scope and nothing else. */
    await store.updateOperationSyncState(byField.get("title").op_id, { status: "syncing" });
    await assert.rejects(
        () => store.saveFolderFields("F-1", { title: "Again" }, baseAt({ title: 4 })),
        e => e.prksLocalStoreCode === "scope_busy");
    await store.saveFolderFields("F-1", { description: "Changed" },
        baseAt({ description: 9 }));
    assert.equal((await rowsFor(store, "SET_FOLDER_FIELD")).length, 2);
}

async function movingIsAFieldEditThatWaitsForALocalParent() {
    const store = newStore();
    const parent = await store.createFolder({ title: "Top" });
    const [move] = await store.saveFolderFields("F-existing",
        { parent_id: parent.entity_id }, baseAt({ parent_id: 2 }));
    assert.equal(move.payload.field, "parent_id",
        "the hierarchy is a parent pointer on one row, so a move is one value");
    assert.deepEqual(move.depends_on, [parent.op_id]);
}

/* ---- which folder a Work is in ---- */

async function aWorksFolderIsAScalarThatCancels() {
    const store = newStore();
    const filed = await store.setWorkFolder("W-1", "F-2", { folder_id: "F-1", revision: 3 });
    assert.equal(filed.operation, "SET_WORK_FOLDER");
    assert.equal(filed.base_revision, 3);
    assert.equal(filed.payload.folder_id, "F-2");

    // Filing it somewhere else again rewrites the one intent.
    await store.setWorkFolder("W-1", "F-3", { folder_id: "F-1", revision: 3 });
    let rows = await rowsFor(store, "SET_WORK_FOLDER");
    assert.equal(rows.length, 1, "a Work is in at most one folder, so one intent");
    assert.equal(rows[0].payload.folder_id, "F-3");

    // Filed back where it started: not two changes, none.
    await store.setWorkFolder("W-1", "F-1", { folder_id: "F-1", revision: 3 });
    assert.equal((await rowsFor(store, "SET_WORK_FOLDER")).length, 0);

    /* Clearing is the SAME operation with an empty value, not a second family. */
    const cleared = await store.setWorkFolder("W-1", "", { folder_id: "F-1", revision: 3 });
    assert.equal(cleared.payload.folder_id, "");
}

async function aPendingFilingShowsWhereTheFileWillBe() {
    const store = newStore();
    await store.setWorkFolder("W-1", "F-2", { folder_id: "F-1", revision: 3 });
    const ops = await store.listOperations();
    const catalogue = [{ id: "F-1", title: "Old" }, { id: "F-2", title: "New" }];
    const work = { id: "W-1", folder_id: "F-1", folder_title: "Old" };
    const effective = globalThis.prksEffectiveWorkFolder(work, ops, catalogue);
    assert.equal(effective.folder_id, "F-2");
    assert.equal(effective.folder_title, "New",
        "named from the catalogue, so a folder created here is not a blank label");
    assert.equal(work.folder_title, "Old",
        "the acknowledged record is never written through");
    const rows = globalThis.prksEffectiveWorkFolderRows(
        [work, { id: "W-2", folder_id: "F-1", folder_title: "Old" }], ops, catalogue);
    assert.equal(rows[0].folder_title, "New");
    assert.equal(rows[1].folder_title, "Old", "and an untouched file stays put");
}

async function aRenamedFolderIsNamedOnItsWorks() {
    const store = newStore();
    await store.saveFolderFields("F-1", { title: "Research" }, { title: { value: "Drafts", revision: 2 } });
    await store.setWorkFolder("W-3", "F-1", { folder_id: "F-2", revision: 1 });
    const ops = await store.listOperations();
    const works = [
        { id: "W-1", folder_id: "F-1", folder_title: "Drafts" },
        { id: "W-2", folder_id: "F-2", folder_title: "Other" },
        { id: "W-3", folder_id: "F-2", folder_title: "Other" },
        { id: "W-4", folder_id: null, folder_title: "" },
    ];
    const catalogue = globalThis.prksEffectiveFolders(
        [{ id: "F-1", title: "Drafts" }, { id: "F-2", title: "Other" }], ops);
    const shown = ["Research", "Other", "Research", ""];
    assert.deepEqual(globalThis.prksEffectiveWorkFolderRows(works, ops, catalogue).map(w => w.folder_title), shown);
    globalThis.prksSetPendingWorkFolders(ops, catalogue);
    assert.deepEqual(globalThis.prksApplyPendingWorkFolders(works).map(w => w.folder_title), shown,
        "a card painted from the hydrated map names it the same");
    assert.equal(works[0].folder_title, "Drafts", "the acknowledged record is never written through");

    await store.saveFolderFields("F-1", { title: "Drafts" }, { title: { value: "Drafts", revision: 2 } });
    globalThis.prksSetPendingWorkFolders((await store.listOperations())
        .filter(op => op.operation === "SET_FOLDER_FIELD"), catalogue);
    assert.equal(globalThis.prksApplyPendingWorkFolders(works), works, "a withdrawn rename changes nothing");
}

/* ---- destruction ---- */

async function aPendingFilingShowsOnTheFolderPage() {
    const store = newStore();
    await store.setWorkFolder("W-1", "F-2", { folder_id: "F-1", revision: 3 });
    const ops = await store.listOperations();
    const catalogue = [{ id: "W-1", title: "Moved in" }];

    const destination = globalThis.prksEffectiveFolderDetail(
        { id: "F-2", title: "New", works: [] }, ops, catalogue);
    assert.deepEqual(destination.works.map(w => w.id), ["W-1"],
        "the folder it was moved INTO shows it straight away");
    assert.equal(destination.work_count, 1);

    const source = globalThis.prksEffectiveFolderDetail(
        { id: "F-1", title: "Old", works: [{ id: "W-1", title: "Moved in" }] }, ops, catalogue);
    assert.deepEqual(source.works, [], "and the one it left stops claiming it");

    /* A file whose row this device does not hold is NOT invented: the
     * operation names an id, and the page renders a card. */
    const unnamed = globalThis.prksEffectiveFolderDetail(
        { id: "F-2", title: "New", works: [] }, ops, []);
    assert.deepEqual(unnamed.works, []);
}

async function deletingCancelsWhatWasNeverSent() {
    const store = newStore();
    await store.saveFolderFields("F-1", { title: "Renamed" }, baseAt({ title: 1 }));
    await store.setWorkFolder("W-1", "F-1", { folder_id: "", revision: 0 });
    const removal = await store.deleteFolder("F-1");
    assert.equal(removal.base_revision, null,
        "destruction addresses an identity, not a value");
    assert.equal((await store.listOperations()).length, 1,
        "filing into a folder about to be deleted is work the delete undoes -- " +
        "and would make the deletion fail, because a folder holding files is protected");

    await assert.rejects(
        () => store.saveFolderFields("F-1", { title: "Too late" }, baseAt({ title: 1 })),
        e => e.prksLocalStoreCode === "entity_deleted");
    await assert.rejects(
        () => store.setWorkFolder("W-2", "F-1", { folder_id: "", revision: 0 }),
        e => e.prksLocalStoreCode === "entity_deleted");
    assert.equal((await store.deleteFolder("F-1")).op_id, removal.op_id);
}

async function deletingAFolderCreatedHereFoldsItAway() {
    const store = newStore();
    const created = await store.createFolder({ title: "Mistake" });
    await store.saveFolderFields(created.entity_id, { description: "Typo" }, baseAt());
    assert.equal(await store.deleteFolder(created.entity_id), null);
    assert.deepEqual(await store.listOperations(), [],
        "nothing about this folder ever reaches the server");
}

async function aSentFilingIsWaitedForRatherThanRewritten() {
    const store = newStore();
    const filed = await store.setWorkFolder("W-1", "F-1", { folder_id: "", revision: 0 });
    await store.updateOperationSyncState(filed.op_id, { status: "syncing" });
    const removal = await store.deleteFolder("F-1");
    assert.deepEqual(removal.depends_on, [filed.op_id],
        "an envelope that may be on the wire stays immutable");
}

async function aPendingDeletionIsATombstone() {
    const store = newStore();
    await store.deleteFolder("F-2");
    const ops = await store.listOperations();
    const catalogue = [
        { id: "F-1", title: "Kept", parent_id: null },
        { id: "F-2", title: "Doomed", parent_id: null },
    ];
    assert.deepEqual(globalThis.prksEffectiveFolders(catalogue, ops).map(f => f.id), ["F-1"]);
    assert.equal(catalogue.length, 2,
        "nothing is destroyed: a refusal restores it by doing nothing");
    /* And a file that was in it stops claiming to be. */
    const work = globalThis.prksEffectiveWorkFolder(
        { id: "W-1", folder_id: "F-2", folder_title: "Doomed" }, ops, catalogue);
    assert.equal(work.folder_id, null);
    assert.equal(work.folder_title, "");
}

/* ---- bases ---- */

async function theBaseIsAcknowledgedAndNeverGuessed() {
    const store = newStore();
    const created = await store.createFolder({ title: "Drafts", description: "WIP" });
    const ops = await store.listOperations();
    const base = await globalThis.prksAcknowledgedFolderBase(created.entity_id, ops);
    assert.equal(base.title.value, "Drafts", "the construction payload IS the base");
    assert.equal(base.title.revision, 0, "at revision 0 -- known, not assumed");

    const draft = { title: "Drafts", description: "WIP", private_notes: "", parent_id: "" };
    assert.deepEqual(
        globalThis.prksDirtyFolderFields(created.entity_id, draft, base, ops), {},
        "reopening the form and saving changes nothing");
    assert.deepEqual(
        globalThis.prksDirtyFolderFields(created.entity_id,
            Object.assign({}, draft, { title: "Working" }), base, ops),
        { title: "Working" }, "only what was typed");

    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "unavailable" });
    assert.equal(await globalThis.prksAcknowledgedFolderBase("F-UNKNOWN", ops), null);
    globalThis.prksOfflineReadEntity = async (kind, id) => (kind === "folder"
        ? { value: { id, title: "Shown", description: "" }, source: "cache" } : { value: null, source: "unavailable" });
    assert.equal(await globalThis.prksAcknowledgedFolderBase("F-UNKNOWN", ops), null, "text without its revisions is no base");
}

/* ---- the canonical api.js wrappers ---- */

/* Each wrapper, against acknowledged bases a connected visit stored, writes
 * its one durable intent and sends nothing. A wrapper that throws, resolves
 * without writing, or reaches the network fails here. */
async function theCanonicalWrappersQueueTheirIntentAndSendNothing() {
    const store = newStore();
    globalThis.prksSync = { store, changed() {} };
    const parent = "F-" + "A".repeat(32), child = "F-" + "B".repeat(32);
    const empty = "F-" + "C".repeat(32), tag = "T-" + "D".repeat(32);
    const workA = "W-" + "E".repeat(32), workB = "W-" + "F".repeat(32);
    const parentState = globalThis.prksNewFolderState(parent);
    parentState.fields.description.revision = 4;
    const cached = {
        "folder-state": { [parent]: parentState },
        "folder": { [parent]: { id: parent, title: "Parent", description: "Was", parent_id: null } },
        "work-folder-state": {
            [workA]: { work_id: workA, folder_id: parent, revision: 2 },
            [workB]: { work_id: workB, folder_id: child, revision: 5 },
        },
        "folder-tag-options": {
            [child]: { folder_id: child, assigned: [], known_absent: { [tag]: 3 } },
            [parent]: { folder_id: parent, assigned: [{ tag_id: tag, relation_revision: 6 }], known_absent: {} },
        },
    };
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        const value = (cached[kind] || {})[id] || null;
        return { value, source: value ? "cache" : "unavailable", cachedAt: null };
    };
    globalThis.prksOfflineReadList = async () => ({
        value: [{ id: tag, name: "Method", color: null, aliases: [] }], source: "cache", cachedAt: null });
    const sent = [];
    globalThis.fetch = async (url) => { sent.push(String(url)); throw new Error("offline"); };
    globalThis.prksRequest = async (url) => { sent.push(String(url)); throw new Error("offline"); };

    const created = await globalThis.createFolder("Wrapper Offline Create", "");
    await globalThis.patchFolder(parent, { description: "Wrapper offline edit" });
    assert.deepEqual(await globalThis.deleteFolderCanonical(empty), { status: "deleted" });
    await globalThis.addWorkToFolder(parent, workB);
    await globalThis.patchWorkFolder(workA, child);
    globalThis.window.prksValueBeforeChange = async () => ({ before: child });
    assert.equal(await globalThis.patchWorkFolder(workA, child, undefined, "", true), false, "the file is there already");
    delete globalThis.window.prksValueBeforeChange;
    assert.deepEqual(await globalThis.addTagToFolder(child, tag), { status: "added" });
    assert.deepEqual(await globalThis.removeTagFromFolder(parent, tag), { status: "removed" });
    await settle();

    const rows = await store.listOperations();
    const one = (operation, entityId) => {
        const found = rows.filter(r => r.operation === operation && r.entity_id === entityId);
        assert.equal(found.length, 1, operation + " " + entityId);
        return found[0];
    };
    assert.match(created, /^F-[0-9A-F]{32}$/);
    assert.equal(one("CREATE_FOLDER", created).payload.title, "Wrapper Offline Create");
    const edit = one("SET_FOLDER_FIELD", parent);
    assert.deepEqual([edit.payload.field, edit.payload.value, edit.base_revision],
        ["description", "Wrapper offline edit", 4]);
    one("DELETE_FOLDER", empty);
    const filedB = one("SET_WORK_FOLDER", workB);
    assert.deepEqual([filedB.payload.folder_id, filedB.base_revision], [parent, 5]);
    const filedA = one("SET_WORK_FOLDER", workA);
    assert.deepEqual([filedA.payload.folder_id, filedA.base_revision], [child, 2]);
    const added = one("ADD_FOLDER_TAG", child);
    assert.deepEqual([added.payload.tag_id, added.base_revision], [tag, 3]);
    const removed = one("REMOVE_FOLDER_TAG", parent);
    assert.deepEqual([removed.payload.tag_id, removed.base_revision], [tag, 6]);
    assert.equal(rows.length, 7, "one intent per call, nothing else");
    assert.deepEqual(sent, [], "no wrapper reaches the network");

    /* A Work with no stored filing base is refused, never guessed at revision 0. */
    await assert.rejects(() => globalThis.patchWorkFolder("W-" + "0".repeat(32), child),
        error => error.prksFolderUnavailable === true);
    delete globalThis.prksSync;
}

async function main() {
    await aFolderIsAValidDestinationImmediately();
    await aFolderCreatedHereIsTaggedAfterItExists();
    await refusedCreateStaysInDiagnosticsButNotTheFolderLibrary();
    await aRefusedFolderCreateDoesNotStrandTheWorksFolderProjection();
    await failedDependencyWriteRecoversWithoutResendingCreate();
    await failedRecoveryDoesNotStarveUnrelatedFolderCreates();
    await consumedFailureRecoversDependentsAfterRestart();
    await aRefusedParentCreationDoesNotHideExistingSubfolders();
    await anEmptyTitleBecomesThePlaceholder();
    await aFolderInsideALocalFolderWaitsForIt();
    await fieldEditsCoalesceAndCancel();
    await movingIsAFieldEditThatWaitsForALocalParent();
    await aWorksFolderIsAScalarThatCancels();
    await aPendingFilingShowsWhereTheFileWillBe();
    await aRenamedFolderIsNamedOnItsWorks();
    await aPendingFilingShowsOnTheFolderPage();
    await deletingCancelsWhatWasNeverSent();
    await deletingAFolderCreatedHereFoldsItAway();
    await aSentFilingIsWaitedForRatherThanRewritten();
    await aPendingDeletionIsATombstone();
    await theBaseIsAcknowledgedAndNeverGuessed();
    await theCanonicalWrappersQueueTheirIntentAndSendNothing();
    console.log("All " + checks + " folder checks passed");
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
