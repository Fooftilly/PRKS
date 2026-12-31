"use strict";
require('./lib/virtual_time.js').installVirtualTime();
const strict = require("assert/strict");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { editBaseCache } = require("./lib/edit_base_cache.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/position-state.js");
require("../../frontend/js/argument-state.js");
require("../../frontend/js/work-lifecycle-state.js");
require("../../frontend/js/work-notes-state.js");
globalThis.window = globalThis;
{
    const { loadFrontendFunctions } = require("./lib/top_level_function.js");
    loadFrontendFunctions("js/app.js", ["prksDurableOperationsOrNone"]);
    loadFrontendFunctions("js/api.js", ["prksArgumentSaveMessage", "prksArgumentBaseUnavailable",
        "createArgument", "updateArgument", "deleteArgument", "putArgumentSources", "addArgumentSource", "putArgumentTargets", "fetchArgumentUsage"]);
}

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 20; i += 1) await tick(); }
const operations = store => store.listOperations();
const rowsFor = async (store, family) => (await operations(store)).filter(op => op.operation === family);

function fieldBase(values, revisions) {
    const out = {};
    for (const field of globalThis.PRKS_ARGUMENT_FIELDS) {
        out[field] = { value: String((values && values[field]) || ""),
            revision: (revisions && revisions[field]) || 0 };
    }
    return out;
}
const sourcesBase = (sources, revision=0) => ({ sources: sources || [], revision });
const targetsBase = (targets, revision=0) => ({ targets: targets || [], revision });

async function constructionAndDependencies() {
    const store = newStore();
    const position = await store.createPosition({ name: "Realism" });
    const a = await store.createArgument({ name: "A", kind: "stance", main_text: "Body",
        sources: [{ work_id: "W-1", pages: "10-12" }],
        targets: [{ type: "position", id: position.entity_id, verdict_id: "holds" }] });
    assert.match(a.entity_id, /^A-[0-9A-F]{32}$/);
    assert.deepEqual(a.payload, { name: "A", kind: "stance", main_text: "Body",
        sources: [{ work_id: "W-1", pages: "10-12" }],
        targets: [{ type: "position", id: position.entity_id, verdict_id: "holds" }] },
        "construction carries every initial conflict unit atomically");
    assert.deepEqual(a.depends_on, [position.op_id], "pending Position dependency attaches");

    const b = await store.createArgument({ name: "B",
        targets: [{ type: "argument", id: a.entity_id, verdict_id: "opposes" }] });
    assert.deepEqual(b.depends_on, [a.op_id], "pending Argument dependency attaches");
    assert.deepEqual([a.depends_on[0], b.depends_on[0]], [position.op_id, a.op_id],
        "real Position -> Argument A -> Argument B chain");

    const edit = await store.saveArgumentFields(a.entity_id, { main_text: "Later" },
        fieldBase({ main_text: "Body" }));
    assert.deepEqual(edit[0].depends_on, [a.op_id], "later edit waits on construction");
}

async function scalarCoalescingAndIndependence() {
    const store = newStore();
    const id = "A-" + "1".repeat(32);
    const base = fieldBase({ name: "A", kind: "argument", main_text: "Text" }, { name: 4 });
    await store.saveArgumentFields(id, { name: "B" }, base);
    await store.saveArgumentFields(id, { name: "C" }, base);
    let rows = await rowsFor(store, "SET_ARGUMENT_FIELD");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.value, "C", "A -> B -> C replaces never-sent intent");
    assert.equal(rows[0].base_revision, 4);
    await store.saveArgumentFields(id, { name: "A" }, base);
    assert.equal((await rowsFor(store, "SET_ARGUMENT_FIELD")).length, 0,
        "A -> B -> A cancels never-sent scalar");

    const busy = await store.saveArgumentFields(id, { main_text: "Busy" }, base);
    await store.updateOperationSyncState(busy[0].op_id, { status: "syncing" });
    await store.saveArgumentFields(id, { name: "Independent" }, base);
    rows = await rowsFor(store, "SET_ARGUMENT_FIELD");
    assert.equal(rows.length, 2, "busy main_text does not block changed name");
    await assert.rejects(() => store.saveArgumentFields(id, { main_text: "Again" }, base),
        error => error.prksLocalStoreCode === "scope_busy");
}

async function orderedAggregatesCoalesceAndCancel() {
    const store = newStore();
    const id = "A-" + "2".repeat(32);
    const sa = [{ work_id: "W-1", pages: "1" }, { work_id: "W-2", pages: "2" }];
    const sb = [sa[1], sa[0]];
    await store.setArgumentSources(id, sb, sourcesBase(sa, 3));
    let row = (await rowsFor(store, "SET_ARGUMENT_SOURCES"))[0];
    assert.deepEqual(row.payload.sources, sb, "source order is value");
    await store.setArgumentSources(id, sa, sourcesBase(sa, 3));
    assert.equal((await rowsFor(store, "SET_ARGUMENT_SOURCES")).length, 0,
        "source A -> B -> A cancels");

    const ta = [
        { type: "position", id: "P-1", verdict_id: "supports" },
        { type: "argument", id: "A-X", verdict_id: "opposes" },
    ];
    const tb = [ta[1], ta[0]];
    await store.setArgumentTargets(id, tb, targetsBase(ta, 7));
    row = (await rowsFor(store, "SET_ARGUMENT_TARGETS"))[0];
    assert.deepEqual(row.payload.targets, tb, "mixed target order is one aggregate value");
    await store.setArgumentTargets(id, ta, targetsBase(ta, 7));
    assert.equal((await rowsFor(store, "SET_ARGUMENT_TARGETS")).length, 0,
        "target A -> B -> A cancels");

    assert(globalThis.prksDirtyArgumentSources(id, sb, sourcesBase(sa), []));
    assert(globalThis.prksDirtyArgumentTargets(id, tb, targetsBase(ta), []));
    assert(!globalThis.prksDirtyArgumentSources(id, sa, sourcesBase(sa), []));
    assert(!globalThis.prksDirtyArgumentTargets(id, ta, targetsBase(ta), []));
}

async function deletionAndImmutability() {
    const store = newStore();
    const created = await store.createArgument({ name: "Temporary" });
    await store.saveArgumentFields(created.entity_id, { name: "Still temporary" },
        fieldBase({ name: "Temporary" }));
    assert.equal(await store.deleteArgument(created.entity_id), null);
    assert.deepEqual(await operations(store), [], "unsent create + edits + delete fold away");

    const id = "A-" + "3".repeat(32);
    const edit = await store.saveArgumentFields(id, { name: "B" }, fieldBase({ name: "A" }));
    await store.updateOperationSyncState(edit[0].op_id, { status: "syncing" });
    await assert.rejects(() => store.saveArgumentFields(id, { name: "C" }, fieldBase({ name: "A" })),
        error => error.prksLocalStoreCode === "scope_busy",
        "sent envelope is immutable");
    const deletion = await store.deleteArgument(id);
    const canonical = [{ id, name: "A", kind: "argument", sources: [], targets: [] }];
    assert.deepEqual(globalThis.prksEffectiveArguments(canonical, await operations(store)), [],
        "pending delete tombstones");
    await store.updateOperationSyncState(deletion.op_id,
        { status: "conflict", server_result: { code: "ARGUMENT_TARGETED" } });
    assert.deepEqual(globalThis.prksEffectiveArguments(canonical, await operations(store)).map(x => x.id), [id],
        "conflicted delete restores visibility");

    const sources = (work_id) => ({ entity_type: "argument", entity_id: id, operation: "SET_ARGUMENT_SOURCES",
        status: "pending", payload: { sources: [{ work_id, pages: "" }] } });
    const targets = { entity_type: "argument", entity_id: id, operation: "SET_ARGUMENT_TARGETS", status: "pending",
        payload: { targets: [{ type: "position", id: "P1", verdict_id: "opposes" }] } };
    const named = [{ id, name: "A", kind: "argument", sources: [],
        targets: [{ type: "position", id: "P1", name: "P", verdict_id: "supports", verdict_label: "Supports" }] }];
    const [row] = globalThis.prksEffectiveArguments(named, [sources("W1"), targets]);
    assert.deepEqual([row.sources.map(x => x.work_id), row.targets[0].name, row.targets[0].verdict_label],
        [["W1"], "P", ""], "the list has the pending sources and targets, without the label of the old verdict");
}

async function validation() {
    const store = newStore();
    const id = "A-" + "4".repeat(32);
    await assert.rejects(() => store.setArgumentTargets(id,
        [{ type: "argument", id, verdict_id: "opposes" }], targetsBase([])),
        error => error.prksLocalStoreCode === "invalid_envelope");
    for (const twice of [{ work_id: "W-1", pages: "1" }, { work_id: "W-1", pages: "2", passage_id: "PS-1" }]) {
        await assert.rejects(() => store.createArgument({ name: "Duplicates", sources: [
            twice, Object.assign({}, twice, twice.passage_id ? { pages: "3" } : {})] }),
            error => error.prksLocalStoreCode === "duplicate_source");
    }
    const pages = [{ work_id: "W-1", pages: "1" }, { work_id: "W-1", pages: "2" },
        { work_id: "W-1", pages: "2", passage_id: "PS-1" }];
    assert.deepEqual((await store.createArgument({ name: "Pages", sources: pages })).payload.sources, pages,
        "one Work can be cited at several pages");
    await assert.rejects(() => store.createArgument({ name: "Duplicates", targets: [
        { type: "position", id: "P-1", verdict_id: "supports" },
        { type: "position", id: "P-1", verdict_id: "opposes" }] }),
        error => error.prksLocalStoreCode === "invalid_envelope");
}

async function aSourceIsAddedAfterTheOnesThatShow() {
    const store = newStore();
    globalThis.prksSync = { store };
    const made = await createArgument({ name: "New", sources: [{ work_id: "W-1", pages: "1" }] });
    const quoted = { work_id: "W-1", pages: "4", passage_id: "PS-1" };
    assert.equal(await addArgumentSource(made.id, quoted), true);
    assert.equal(await addArgumentSource(made.id, Object.assign({}, quoted, { pages: "5" })), false,
        "a Passage is one source");
    const other = { work_id: "W-1", pages: "9", passage_id: "PS-2" };
    assert.equal(await addArgumentSource(made.id, other), true);
    const rows = await rowsFor(store, "SET_ARGUMENT_SOURCES");
    assert.deepEqual(rows.map(row => row.payload.sources), [[{ work_id: "W-1", pages: "1" }, quoted, other]]);
    await store.deletePassage("PS-2", { work_id: "W-1", label: "x" });
    await assert.rejects(() => addArgumentSource(made.id, other), /That passage is being deleted/);
    await assert.rejects(() => addArgumentSource("A-" + "9".repeat(32), quoted), /PRKS cannot read the sources/,
        "without a connection a list that was never read is not guessed");
    const held = "A-" + "8".repeat(32);
    const pair = value => ({ value, revision: 4 });
    globalThis.prksOfflinePeekEntity = async (kind, id) => (kind === "argument-edit-base" ? { argument_id: id,
        fields: { name: pair("Held"), kind: pair("argument"), main_text: pair("") },
        lists: { sources: pair('[{"work_id":"W-7","pages":"2"}]'), targets: pair("[]") } } : null);
    assert.equal(await addArgumentSource(held, quoted), true);
    const [kept] = (await rowsFor(store, "SET_ARGUMENT_SOURCES")).filter(row => row.entity_id === held);
    assert.deepEqual([kept.payload.sources, kept.base_revision], [[{ work_id: "W-7", pages: "2" }, quoted], 4],
        "the list last read with its revision takes the Passage after its page left this device");
    const readsNow = globalThis.prksOfflinePeekEntity;
    globalThis.prksOfflinePeekEntity = async (kind, id) => {
        const read = await readsNow(kind, id);
        if (read) read.lists.sources = { value: '[{"work_id":"W-9","pages":"3"}]', revision: 5 };
        return read;
    };
    await assert.rejects(() => addArgumentSource(held, other), /changed elsewhere/,
        "an unsent list is not moved over sources that another device changed");
    assert.deepEqual((await rowsFor(store, "SET_ARGUMENT_SOURCES")).find(row => row.entity_id === held), kept);
    delete globalThis.prksOfflinePeekEntity;
    delete globalThis.prksSync;
}

async function failedRootBlocksDescendants() {
    const store = newStore();
    const p = await store.createPosition({ name: "Root" });
    const a = await store.createArgument({ name: "A", targets: [
        { type: "position", id: p.entity_id, verdict_id: "supports" }] });
    const b = await store.createArgument({ name: "B", targets: [
        { type: "argument", id: a.entity_id, verdict_id: "opposes" }] });
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    const runtime = globalThis.createPrksSyncRuntime({ store, online: () => true,
        request: async (_path, options) => {
            const op = JSON.parse(options.body);
            if (op.operation === "CREATE_POSITION") {
                return { ok: false, status: 400, json: async () => ({ code: "INVALID_ENVELOPE" }) };
            }
            throw new Error("dependent operation reached transport");
        },
        handlers: {
            CREATE_POSITION: Object.assign({}, silent(globalThis.prksPositionCreateSyncHandler),
                { terminal: () => ({ discard: "INVALID_ENVELOPE" }) }),
            CREATE_ARGUMENT: silent(globalThis.prksArgumentCreateSyncHandler),
            SET_ARGUMENT_FIELD: silent(globalThis.prksArgumentFieldSyncHandler),
            SET_ARGUMENT_SOURCES: silent(globalThis.prksArgumentSourcesSyncHandler),
            SET_ARGUMENT_TARGETS: silent(globalThis.prksArgumentTargetsSyncHandler),
            DELETE_ARGUMENT: silent(globalThis.prksArgumentDeleteSyncHandler),
        } });
    await runtime.wake();
    await settle();
    runtime.stop();
    const byId = new Map((await operations(store)).map(op => [op.op_id, op]));
    assert.equal(byId.get(a.op_id).server_result.code, "DEPENDENCY_FAILED");
    assert.equal(byId.get(b.op_id).server_result.code, "DEPENDENCY_FAILED");
    assert.equal(byId.get(a.op_id).status, "conflict");
    assert.equal(byId.get(b.op_id).status, "conflict");
}

async function commitWritesOnlyDirtyUnits() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const created = await store.createArgument({
        name: "Base", kind: "argument", main_text: "Text",
        sources: [{ work_id: "W-1", pages: "1" }],
        targets: [{ type: "position", id: "P-1", verdict_id: "supports" }],
    });
    const id = created.entity_id;
    const calls = [];
    const origSave = store.saveArgumentFields.bind(store);
    const origSources = store.setArgumentSources.bind(store);
    const origTargets = store.setArgumentTargets.bind(store);
    store.saveArgumentFields = async function (argumentId, changes, base) {
        calls.push(["field", changes]);
        return origSave(argumentId, changes, base);
    };
    store.setArgumentSources = async function (argumentId, sources, observed) {
        calls.push(["sources", sources]);
        return origSources(argumentId, sources, observed);
    };
    store.setArgumentTargets = async function (argumentId, targets, observed) {
        calls.push(["targets", targets]);
        return origTargets(argumentId, targets, observed);
    };
    const shown = {
        name: "Base", kind: "argument", main_text: "Text",
        sources: [{ work_id: "W-1", work_title: "Work", pages: "1" }],
        targets: [{ type: "position", id: "P-1", name: "Position", verdict_id: "supports" }],
    };
    /* Each Save is from an editor opened on the form the last one left. */
    let form = shown;
    const save = async function (draft) {
        const session = await globalThis.prksPrepareArgumentEdit(id, form);
        form = draft;
        return globalThis.prksCommitArgumentEditorDraft(id, draft, session);
    };
    await save(shown);
    assert.deepEqual(calls, [], "an unchanged draft writes nothing");

    await save(Object.assign({}, shown, { name: "Renamed" }));
    assert.deepEqual(calls.map(row => row[0]), ["field"]);
    assert.deepEqual(calls[0][1], { name: "Renamed" });

    calls.length = 0;
    await save(Object.assign({}, shown, {
        name: "Renamed", kind: "stance",
    }));
    assert.deepEqual(calls.map(row => row[0]), ["field"]);
    assert.deepEqual(calls[0][1], { kind: "stance" });

    calls.length = 0;
    await save(Object.assign({}, shown, {
        name: "Renamed", kind: "stance", main_text: "Later",
    }));
    assert.deepEqual(calls[0][1], { main_text: "Later" });

    calls.length = 0;
    await save(Object.assign({}, shown, {
        name: "Renamed", kind: "stance", main_text: "Later",
        targets: [
            { type: "position", id: "", verdict_id: "supports" },
            { type: "position", id: "P-2", verdict_id: "opposes", name: "Other" },
        ],
    }));
    assert.deepEqual(calls.map(row => row[0]), ["targets"]);
    assert.equal(calls[0][1].length, 1);
    assert.equal(calls[0][1][0].id, "P-2");

    calls.length = 0;
    await save(Object.assign({}, shown, {
        name: "Renamed", kind: "stance", main_text: "Later",
        targets: [{ type: "position", id: "P-2", verdict_id: "opposes" }],
        sources: [{ work_id: "W-2", pages: "9", work_title: "Next" }],
    }));
    assert.deepEqual(calls.map(row => row[0]), ["sources"]);

    calls.length = 0;
    await save({
        name: "Both", kind: "argument", main_text: "Both text",
        sources: [{ work_id: "W-3", pages: "" }],
        targets: [{ type: "argument", id: "A-OTHER", verdict_id: "supports" }],
    });
    const kinds = calls.map(row => row[0]);
    assert.ok(kinds.indexOf("field") !== -1);
    assert.ok(kinds.indexOf("sources") !== -1);
    assert.ok(kinds.indexOf("targets") !== -1);

    store.saveArgumentFields = async function () { calls.push(["field-fail"]); throw new Error("field failed"); };
    calls.length = 0;
    let partial = null;
    try {
        await save({
            name: "Again", kind: "argument", main_text: "Both text",
            sources: [{ work_id: "W-4", pages: "1" }],
            targets: [{ type: "argument", id: "A-OTHER", verdict_id: "supports" }],
        });
    } catch (error) { partial = error; }
    assert.equal(partial && partial.message, "field failed");
    assert.ok(calls.some(row => row[0] === "sources"), "source aggregate still attempted");

    const reads = [];
    globalThis.prksOfflineReadEntity = async function (kind, entityId) {
        reads.push(kind + ":" + entityId);
        return { value: null, source: "unavailable", cachedAt: null };
    };
    reads.length = 0;
    await globalThis.prksPrepareArgumentEdit(id, shown);
    assert.deepEqual(reads, [], "a locally created Argument does not read the server to enter edit");
    await globalThis.prksPrepareArgumentEdit("A-NOBASE", shown);
    assert.ok(reads.some(row => row.indexOf("argument-state:A-NOBASE") === 0));

    let unavailable = null;
    try {
        const session = await globalThis.prksPrepareArgumentEdit("A-NOBASE", shown);
        assert.equal(session.base, null, "an Argument this device never read has no base");
        await globalThis.prksCommitArgumentEditorDraft("A-NOBASE", Object.assign({}, shown, { name: "New" }), session);
    } catch (error) { unavailable = error; }
    assert.equal(unavailable && unavailable.prksArgumentUnavailable, true);
    assert.match(String(unavailable && unavailable.message), /does not know its revision/);
}

/* The read at Edit failed, so the session has no base. The user types,
 * reconnects and saves again from the same editor: each changed unit is
 * measured from a pair read at Save, and a unit that pair cannot prove is
 * still refused (#1556 review). */
async function aSaveRecoversABaseMissingAtEdit() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "A-" + "J".repeat(32);
    const shown = { id, name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const server = { online: false, name: "Shown", nameRevision: 2 };
    globalThis.prksOfflineCacheEditBase = async () => true;
    globalThis.prksOfflineReadEntity = async (kind, key) => {
        if (key !== id || !server.online) return { value: null, source: "unavailable" };
        if (kind === "argument-state") {
            return { value: { argument_id: id, fields: { name: { revision: server.nameRevision },
                kind: { revision: 0 }, main_text: { revision: 1 } },
            sources: { revision: 0 }, targets: { revision: 0 } }, source: "server" };
        }
        return { value: Object.assign({}, shown, { name: server.name }), source: "server" };
    };
    const session = await globalThis.prksPrepareArgumentEdit(id, shown);
    assert.equal(session.base, null, "the read at Edit failed");
    const draft = Object.assign({}, shown, { name: "Typed", sources: [{ work_id: "W-1", pages: "" }] });
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, draft, session),
        error => error.prksArgumentUnavailable === true, "still offline, the Save is refused");
    assert.deepEqual(await store.listOperations(), []);

    server.online = true;
    server.name = "Renamed elsewhere";
    server.nameRevision = 3;
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, draft, session),
        error => error.prksArgumentUnavailable === true,
        "a name the pair read at Save does not hold is refused");
    assert.deepEqual(await store.listOperations(), [], "and nothing is queued");

    server.name = "Shown";
    await globalThis.prksCommitArgumentEditorDraft(id, draft, session);
    const rows = (await store.listOperations()).map(op => [op.operation, op.payload.field || "",
        op.payload.value || "", op.base_revision]).sort();
    assert.deepEqual(rows, [["SET_ARGUMENT_FIELD", "name", "Typed", 3], ["SET_ARGUMENT_SOURCES", "", "", 0]],
        "after reconnect the retry queues each changed unit from the pair read at Save");
    delete globalThis.prksOfflineCacheEditBase;
}

/* Offline, each field's base is the pair this device last read together:
 * two cached reads may pair newer revisions with older values. */
async function anOfflineFieldBaseIsThePairReadTogether() {
    globalThis.prksSync = { store: newStore() };
    const id = "A-" + "B".repeat(32);
    const held = new Map();
    const cache = { state: null, argument: null, source: "server" };
    globalThis.prksOfflinePeekEntity = async (kind, key) => held.get(kind + ":" + key) || null;
    globalThis.prksOfflineCacheEditBase = editBaseCache(held).prksOfflineCacheEditBase;
    globalThis.prksOfflineReadEntity = async (kind, key) => {
        if (key !== id) return { value: null, source: "unavailable" };
        if (kind === "argument-state") return { value: cache.state, source: cache.source };
        return { value: cache.argument, source: cache.source };
    };
    const state = rev => ({ argument_id: id, fields: { name: { revision: rev }, kind: { revision: 0 },
        main_text: { revision: 1 } }, sources: { revision: 0 }, targets: { revision: 0 } });
    const record = name => ({ id, name, kind: "argument", main_text: "Body", sources: [], targets: [] });

    cache.state = state(2);
    cache.argument = record("Read together");
    await globalThis.prksPrepareArgumentEdit(id, record("Read together"));
    assert.deepEqual(held.get("argument-edit-base:" + id).fields.name, { value: "Read together", revision: 2 },
        "Edit opened while connected keeps the pair for an offline Save");

    cache.source = "cache";
    cache.state = state(3);
    let base = await globalThis.prksAcknowledgedArgumentBase(id, []);
    assert.deepEqual(base.fields.name, { value: "Read together", revision: 2 },
        "the revisions read alone do not move the pair");

    cache.argument = record("Read later");
    base = await globalThis.prksAcknowledgedArgumentBase(id, []);
    assert.equal(base.fields.name, null, "a pair the cached detail does not show is not a base");
    assert.deepEqual(base.fields.main_text, { value: "Body", revision: 1 }, "the other field keeps its pair");
    const offline = await globalThis.prksPrepareArgumentEdit(id, record("Read later"));
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, record("Typed"), offline),
        /changed elsewhere/, "a Save of a field with no known pair is refused");
    await assert.rejects(globalThis.updateArgument(id, { name: "Typed" }), /changed elsewhere/,
        "updateArgument refuses it too");
    assert.deepEqual(await globalThis.prksSync.store.listOperations(), []);
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign(record("Read later"), { main_text: "New" }), offline);
    assert.deepEqual((await globalThis.prksSync.store.listOperations()).map(op => op.payload.field), ["main_text"],
        "a field the draft leaves as shown does not block another");
    delete globalThis.prksOfflinePeekEntity;
    delete globalThis.prksOfflineCacheEditBase;
}

/* Online, a field whose revision moves between the two state reads has no
 * pair. Only a draft that changes it is refused: one that leaves it as the
 * record shows it saves its other fields (#1556 review). */
async function anOnlineFieldThatMovedBlocksOnlyItsOwnEdit() {
    globalThis.prksSync = { store: newStore() };
    const id = "A-" + "C".repeat(32);
    const held = new Map();
    globalThis.prksOfflinePeekEntity = async (kind, key) => held.get(kind + ":" + key) || null;
    globalThis.prksOfflineCacheEditBase = editBaseCache(held).prksOfflineCacheEditBase;
    const state = rev => ({ argument_id: id, fields: { name: { revision: rev }, kind: { revision: 0 },
        main_text: { revision: 1 } }, sources: { revision: 0 }, targets: { revision: 0 } });
    const record = { id, name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    let stateReads = 0;
    /* Another device renames the Argument while the record is read. */
    globalThis.prksOfflineReadEntity = async (kind, key) => {
        if (key !== id) return { value: null, source: "unavailable" };
        if (kind === "argument-state") { stateReads += 1; return { value: state(stateReads % 2 ? 2 : 3), source: "server" }; }
        return { value: record, source: "server" };
    };
    const base = await globalThis.prksAcknowledgedArgumentBase(id, []);
    assert.equal(base.fields.name, null, "a field whose revision moved has no pair");
    assert.deepEqual(base.fields.main_text, { value: "Body", revision: 1 });
    const session = await globalThis.prksPrepareArgumentEdit(id, record);
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, record, { name: "Typed" }), session),
        /changed elsewhere/, "a Save of the moved field is refused");
    assert.deepEqual(await globalThis.prksSync.store.listOperations(), []);
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, record, { main_text: "New" }), session);
    assert.deepEqual((await globalThis.prksSync.store.listOperations()).map(op => op.payload.field), ["main_text"],
        "the moved field left as shown does not block another field");
    delete globalThis.prksOfflinePeekEntity;
    delete globalThis.prksOfflineCacheEditBase;
}

/* Offline, a list base is the pair this device last read together. A
 * connected Edit whose record read failed refreshed only the revisions:
 * pairing them with the cached list would replace a list another device
 * wrote, which this device never showed, without a conflict (#1569). */
async function anOfflineListBaseIsThePairReadTogether() {
    globalThis.prksSync = { store: newStore() };
    const id = "A-" + "L".repeat(32);
    const held = new Map();
    globalThis.prksOfflinePeekEntity = async (kind, key) => held.get(kind + ":" + key) || null;
    globalThis.prksOfflineCacheEditBase = editBaseCache(held).prksOfflineCacheEditBase;
    const cache = { state: null, argument: null, source: "server", recordFails: false };
    globalThis.prksOfflineReadEntity = async (kind, key) => {
        if (key !== id) return { value: null, source: "unavailable" };
        if (kind === "argument-state") return { value: cache.state, source: cache.source };
        if (cache.recordFails) throw new Error("record read failed");
        return { value: cache.argument, source: cache.source };
    };
    const state = (sources, targets) => ({ argument_id: id, fields: { name: { revision: 1 },
        kind: { revision: 0 }, main_text: { revision: 1 } },
        sources: { revision: sources }, targets: { revision: targets } });
    const w1 = [{ work_id: "W-1", pages: "" }];
    const t1 = [{ type: "position", id: "P-1", verdict_id: "supports" }];
    const record = { id, name: "Shown", kind: "argument", main_text: "Body", sources: w1, targets: t1 };

    /* Never read together: an offline list edit is refused, as a field is. */
    cache.state = state(4, 6);
    cache.argument = record;
    cache.source = "cache";
    const unread = await globalThis.prksPrepareArgumentEdit(id, record);
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id,
        Object.assign({}, record, { sources: [{ work_id: "W-3", pages: "" }] }), unread),
        /changed elsewhere/, "a list with no pair read together is refused");
    assert.deepEqual(await globalThis.prksSync.store.listOperations(), []);

    cache.source = "server";
    await globalThis.prksPrepareArgumentEdit(id, record);
    const lists = held.get("argument-edit-base:" + id).lists;
    assert.equal(lists.sources.revision, 4);
    assert.equal(lists.targets.revision, 6, "a connected Edit keeps each list pair");

    /* Another device writes both lists. A connected Edit reads the new
     * revisions, and its record read fails. */
    cache.state = state(5, 7);
    cache.recordFails = true;
    assert.equal(await globalThis.prksPrepareArgumentEdit(id, record).then(session => session.base), null);
    cache.recordFails = false;
    cache.source = "cache";
    const base = await globalThis.prksAcknowledgedArgumentBase(id, []);
    assert.equal(base.sources.revision, 4, "the cached sources keep the revision read with them");
    assert.equal(base.targets.revision, 6, "the cached targets keep the revision read with them");
    const offline = await globalThis.prksPrepareArgumentEdit(id, record);
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, record,
        { sources: [{ work_id: "W-3", pages: "" }],
            targets: [{ type: "position", id: "P-3", verdict_id: "supports" }] }), offline);
    const rows = (await globalThis.prksSync.store.listOperations())
        .map(op => op.operation + "@" + op.base_revision).sort();
    assert.deepEqual(rows, ["SET_ARGUMENT_SOURCES@4", "SET_ARGUMENT_TARGETS@6"],
        "each list is queued at the revision it was read with, so the server refuses it as stale");

    /* A pair the cached detail does not show is not a base. */
    cache.argument = Object.assign({}, record, { sources: [{ work_id: "W-2", pages: "" }] });
    const moved = await globalThis.prksAcknowledgedArgumentBase(id, []);
    assert.equal(moved.sources, null, "a source pair the cached detail does not show is not a base");
    assert.equal(moved.targets.revision, 6, "the other list keeps its pair");
    delete globalThis.prksOfflinePeekEntity;
    delete globalThis.prksOfflineCacheEditBase;
}

/* Online, a list whose revision moves between the two state reads has no
 * pair. The base MUST NOT pair the newer list with the older revision: the
 * Save then reads a pair, so an edit of the list the user saw is accepted
 * rather than refused as stale (#1569). */
async function anOnlineListThatMovedIsMeasuredFromAPairReadAtSave() {
    globalThis.prksSync = { store: newStore() };
    const id = "A-" + "M".repeat(32);
    const held = new Map();
    globalThis.prksOfflinePeekEntity = async (kind, key) => held.get(kind + ":" + key) || null;
    globalThis.prksOfflineCacheEditBase = editBaseCache(held).prksOfflineCacheEditBase;
    const w2 = [{ work_id: "W-2", pages: "" }];
    const t2 = [{ type: "position", id: "P-2", verdict_id: "supports" }];
    const record = { id, name: "Shown", kind: "argument", main_text: "Body", sources: w2, targets: t2 };
    let stateReads = 0;
    /* Another device writes both lists while the first record read runs. */
    globalThis.prksOfflineReadEntity = async (kind, key) => {
        if (key !== id) return { value: null, source: "unavailable" };
        if (kind === "argument-state") {
            stateReads += 1;
            const moved = stateReads > 1;
            return { value: { argument_id: id, fields: { name: { revision: 1 }, kind: { revision: 0 },
                main_text: { revision: 1 } }, sources: { revision: moved ? 5 : 4 },
            targets: { revision: moved ? 8 : 7 } }, source: "server" };
        }
        return { value: record, source: "server" };
    };
    const session = await globalThis.prksPrepareArgumentEdit(id, record);
    assert.equal(session.base.sources, null, "sources whose revision moved have no pair");
    assert.equal(session.base.targets, null, "targets whose revision moved have no pair");
    assert.deepEqual(session.base.fields.name, { value: "Shown", revision: 1 }, "a field that did not move keeps its pair");
    const edits = held.get("argument-edit-base:" + id).lists;
    assert.deepEqual([edits.sources, edits.targets], [null, null], "no list pair is kept for offline");
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, record,
        { sources: [{ work_id: "W-3", pages: "" }],
            targets: [{ type: "position", id: "P-3", verdict_id: "supports" }] }), session);
    const rows = (await globalThis.prksSync.store.listOperations())
        .map(op => op.operation + "@" + op.base_revision).sort();
    assert.deepEqual(rows, ["SET_ARGUMENT_SOURCES@5", "SET_ARGUMENT_TARGETS@8"],
        "each list is measured from the pair read at Save");
    delete globalThis.prksOfflinePeekEntity;
    delete globalThis.prksOfflineCacheEditBase;
}

/* The form shows the projection the page painted; Edit then reads a newer
 * record another device wrote. A Save offline of the body alone MUST NOT
 * write the shown name or lists over the newer ones, and a Save that edits
 * the name or a list MUST be refused: the base cannot prove what the form
 * showed (#1556 review). */
async function aStaleFormSavesOnlyWhatItChanged() {
    globalThis.prksSync = { store: newStore() };
    const id = "A-" + "D".repeat(32);
    const held = new Map();
    globalThis.prksOfflinePeekEntity = async (kind, key) => held.get(kind + ":" + key) || null;
    globalThis.prksOfflineCacheEditBase = editBaseCache(held).prksOfflineCacheEditBase;
    const newer = { id, name: "Renamed elsewhere", kind: "argument", main_text: "Body",
        sources: [{ work_id: "W-9", pages: "" }], targets: [] };
    const state = { argument_id: id, fields: { name: { revision: 3 }, kind: { revision: 0 },
        main_text: { revision: 1 } }, sources: { revision: 2 }, targets: { revision: 0 } };
    let source = "server";
    globalThis.prksOfflineReadEntity = async (kind, key) => {
        if (key !== id) return { value: null, source: "unavailable" };
        return { value: kind === "argument-state" ? state : newer, source };
    };
    const painted = { name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const session = await globalThis.prksPrepareArgumentEdit(id, painted);
    source = "cache";
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, painted, { main_text: "New body" }), session);
    const rows = await globalThis.prksSync.store.listOperations();
    assert.deepEqual(rows.map(op => op.operation + ":" + (op.payload.field || "")), ["SET_ARGUMENT_FIELD:main_text"],
        "only the body is queued: no name and no source list");
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id,
        Object.assign({}, painted, { name: "Typed" }), session), /changed elsewhere/,
        "a name edit from a name the base does not hold is refused");
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id,
        Object.assign({}, painted, { sources: [{ work_id: "W-1", pages: "" }] }), session), /changed elsewhere/,
        "a source edit from a list the base does not hold is refused");
    assert.equal((await globalThis.prksSync.store.listOperations()).length, 1);
    delete globalThis.prksOfflinePeekEntity;
    delete globalThis.prksOfflineCacheEditBase;
}

/* A Save that queued one unit and failed another leaves the editor open on
 * the same session. Its retry sends only the failed unit (#1556 review). */
async function aRetryAfterAPartialSaveSendsOnlyWhatFailed() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "A-" + "E".repeat(32);
    const record = { id, name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const state = { argument_id: id, fields: { name: { revision: 1 }, kind: { revision: 0 },
        main_text: { revision: 1 } }, sources: { revision: 0 }, targets: { revision: 0 } };
    globalThis.prksOfflineCacheEditBase = async () => true;
    globalThis.prksOfflineReadEntity = async (kind, key) => (key === id
        ? { value: kind === "argument-state" ? state : record, source: "server" }
        : { value: null, source: "unavailable" });
    const session = await globalThis.prksPrepareArgumentEdit(id, record);
    const write = store.saveArgumentFields.bind(store);
    const writeSources = store.setArgumentSources.bind(store);
    let failName = true;
    const calls = [];
    store.saveArgumentFields = async function (argumentId, changes, ...rest) {
        calls.push(Object.keys(changes).join(","));
        if (failName && Object.prototype.hasOwnProperty.call(changes, "name")) throw new Error("name failed");
        return write(argumentId, changes, ...rest);
    };
    store.setArgumentSources = async function (...args) {
        calls.push("sources");
        return writeSources(...args);
    };
    const draft = Object.assign({}, record, { name: "Renamed", main_text: "New body",
        sources: [{ work_id: "W-1", pages: "" }] });
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, draft, session), /name failed/);
    assert.deepEqual(calls.sort(), ["main_text", "name", "sources"], "the first Save tries every changed unit");
    calls.length = 0;
    const queued = async () => (await store.listOperations())
        .map(op => (op.payload.field ? op.payload.field + "=" + op.payload.value : op.operation)).sort();
    assert.deepEqual(await queued(), ["SET_ARGUMENT_SOURCES", "main_text=New body"],
        "the body and the sources were queued, the name was not");
    failName = false;
    await globalThis.prksCommitArgumentEditorDraft(id, draft, session);
    assert.deepEqual(calls, ["name"], "the retry calls only the writer that failed");
    assert.deepEqual(await queued(), ["SET_ARGUMENT_SOURCES", "main_text=New body", "name=Renamed"],
        "the retry sends the failed name and keeps what was queued");
    delete globalThis.prksOfflineCacheEditBase;
}

/* The form showed the acknowledged name B. Another device renames it X,
 * and another tab, which read X, types B back: its row holds the shown text
 * by coincidence, at a revision whose value the form never showed. A Save
 * from the first form is refused rather than measured from X, and the other
 * tab's row stays (#1556 review). */
async function aCoincidentRowProvesNothing() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "A-" + "K".repeat(32);
    const server = { name: "B", revision: 2 };
    const state = () => ({ argument_id: id, fields: { name: { revision: server.revision }, kind: { revision: 0 },
        main_text: { revision: 0 } }, sources: { revision: 0 }, targets: { revision: 0 } });
    globalThis.prksOfflineCacheEditBase = async () => true;
    globalThis.prksOfflineReadEntity = async (kind, key) => (key === id
        ? { value: kind === "argument-state" ? state()
            : { id, name: server.name, kind: "argument", main_text: "Body", sources: [], targets: [] }, source: "server" }
        : { value: null, source: "unavailable" });
    const shown = { id, name: "B", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const session = await globalThis.prksPrepareArgumentEdit(id, shown);
    server.name = "X";
    server.revision = 3;
    const other = await store.saveArgumentFields(id, { name: "B" }, { name: { value: "X", revision: 3 } });
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, shown, { name: "C" }), session),
        /changed elsewhere/, "a row the form did not open on proves nothing");
    const rows = await store.listOperations();
    assert.deepEqual(rows.map(op => [op.op_id, op.payload.value, op.base_revision]), [[other[0].op_id, "B", 3]],
        "the other tab's row stays");
    delete globalThis.prksOfflineCacheEditBase;
}

/* A write that committed is saved, whatever the page refresh after it does:
 * the session records it, and the next Save is measured from its row. */
async function aRefreshFailureAfterAWriteKeepsItSaved() {
    const store = newStore();
    let refreshes = 0;
    globalThis.prksSync = { store: store, changed: () => { refreshes += 1; throw new Error("refresh failed"); } };
    const id = "A-" + "L".repeat(32);
    const record = { id, name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const state = { argument_id: id, fields: { name: { revision: 1 }, kind: { revision: 0 },
        main_text: { revision: 0 } }, sources: { revision: 0 }, targets: { revision: 0 } };
    globalThis.prksOfflineCacheEditBase = async () => true;
    globalThis.prksOfflineReadEntity = async (kind, key) => (key === id
        ? { value: kind === "argument-state" ? state : record, source: "server" }
        : { value: null, source: "unavailable" });
    const session = await globalThis.prksPrepareArgumentEdit(id, record);
    const first = Object.assign({}, record, { sources: [{ work_id: "W-1", pages: "" }] });
    await globalThis.prksCommitArgumentEditorDraft(id, first, session);
    assert.ok(refreshes > 0, "the refresh ran and failed");
    assert.deepEqual(session.shown.sources, [{ work_id: "W-1", pages: "" }], "the session shows the committed list");
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, first,
        { sources: [{ work_id: "W-2", pages: "" }] }), session);
    const rows = (await store.listOperations()).map(op => op.payload.sources);
    assert.deepEqual(rows, [[{ work_id: "W-2", pages: "" }]], "the next Save replaced its own row");
    delete globalThis.prksOfflineCacheEditBase;
}

/* The detail read behind a base names the detail contract, and a cached
 * body that fails it forms no base (#1556 review). */
async function aMalformedDetailFormsNoBase() {
    globalThis.prksSync = { store: newStore() };
    const id = "A-" + "M".repeat(32);
    const state = { argument_id: id, fields: { name: { revision: 1 }, kind: { revision: 0 },
        main_text: { revision: 0 } }, sources: { revision: 0 }, targets: { revision: 0 } };
    const good = { id, name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    let detail = good;
    const validators = [];
    globalThis.prksIsArgumentShape = (value, argumentId) => !!value && value.id === argumentId &&
        Array.isArray(value.sources);
    globalThis.prksOfflineCacheEditBase = async () => true;
    globalThis.prksOfflineReadEntity = async (kind, key, _path, options) => {
        if (key !== id) return { value: null, source: "unavailable" };
        if (kind === "argument-state") return { value: state, source: "server" };
        validators.push(options && options.validate);
        return { value: detail, source: "server" };
    };
    try {
        assert(await globalThis.prksAcknowledgedArgumentBase(id, []), "a good detail forms a base");
        assert.equal(typeof validators[0], "function", "the detail read names a validator");
        assert.equal(validators[0](good), true);
        assert.equal(validators[0](Object.assign({}, good, { sources: "bad" })), false,
            "which rejects a malformed body before it is cached");
        detail = Object.assign({}, good, { sources: "bad" });
        assert.equal(await globalThis.prksAcknowledgedArgumentBase(id, []), null, "a malformed body forms no base");
    } finally {
        delete globalThis.prksIsArgumentShape;
        delete globalThis.prksOfflineCacheEditBase;
    }
}

/* The store writer canonicalizes what it queues: list ids and pages are
 * stripped. The session compares lists through the writer's own row rules,
 * so after a partial Save the queued row still proves what the editor
 * showed and a further edit is measured from it. A name the writer keeps as
 * typed is proved canonically (#1556 review). */
/* Another tab can queue a row between the queue read a Save is measured on
 * and its write. The writer checks the row the session measured from inside
 * its own transaction, so that row is never replaced (#1562 review). */
async function anotherTabsRowQueuedMidSaveIsNeverReplaced() {
    const id = "A-" + "H".repeat(32);
    const record = { id, name: "Base", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const state = { argument_id: id, fields: { name: { revision: 4 }, kind: { revision: 0 },
        main_text: { revision: 0 } }, sources: { revision: 0 }, targets: { revision: 0 } };
    const cases = [
        { method: "saveArgumentFields", draft: { name: "Mine" },
            other: store => store.saveArgumentFields(id, { name: "Other" }, { name: { value: "Base", revision: 4 } }),
            held: op => op.payload.value },
        { method: "setArgumentSources", draft: { sources: [{ work_id: "W-1", pages: "" }] },
            other: store => store.setArgumentSources(id, [{ work_id: "W-2", pages: "" }], { sources: [], revision: 0 }),
            held: op => op.payload.sources[0].work_id },
        { method: "setArgumentTargets", draft: { targets: [{ type: "position", id: "P-1", verdict_id: "supports" }] },
            other: store => store.setArgumentTargets(id, [{ type: "position", id: "P-2", verdict_id: "supports" }],
                { targets: [], revision: 0 }),
            held: op => op.payload.targets[0].id },
    ];
    for (const one of cases) {
        const store = newStore();
        globalThis.prksSync = { store: store };
        globalThis.prksOfflineCacheEditBase = async () => true;
        globalThis.prksOfflineReadEntity = async (kind, key) => (key === id
            ? { value: kind === "argument-state" ? state : record, source: "server" }
            : { value: null, source: "unavailable" });
        const session = await globalThis.prksPrepareArgumentEdit(id, record);
        const write = store[one.method].bind(store);
        let raced = false;
        store[one.method] = async function (...args) {
            if (!raced) { raced = true; await one.other({ [one.method]: write }); }
            return write(...args);
        };
        await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, record, one.draft), session),
            /changed elsewhere/, one.method + ": another tab's row is not replaced");
        const rows = await store.listOperations();
        assert.equal(rows.length, 1);
        assert.notEqual(one.held(rows[0]), undefined);
        assert.ok(["Other", "W-2", "P-2"].indexOf(one.held(rows[0])) !== -1, one.method + ": the other tab's row stays");
    }

    /* A source row a pending Work deletion waits on is coalesced IN PLACE:
     * it keeps its op_id. Another tab changes its pages between the queue
     * read the Save is measured on and its write (#1556 review). */
    const store = newStore();
    globalThis.prksSync = { store: store };
    globalThis.prksOfflineCacheEditBase = async () => true;
    const kept = await store.setArgumentSources(id, [{ work_id: "W-1", pages: "1" }, { work_id: "W-GONE", pages: "" }],
        { sources: [], revision: 0 });
    const deletion = await store.deleteWork("W-GONE");
    assert.equal(deletion.operation, "DELETE_WORK");
    const pinned = (await store.listOperations()).find(op => op.op_id === kept.op_id);
    assert.ok(pinned, "the pending Work deletion keeps the source row");
    globalThis.prksOfflineReadEntity = async (kind, key) => (key === id
        ? { value: kind === "argument-state" ? state : record, source: "server" }
        : { value: null, source: "unavailable" });
    const shown = Object.assign({}, record, { sources: pinned.payload.sources });
    const session = await globalThis.prksPrepareArgumentEdit(id, shown);
    const write = store.setArgumentSources.bind(store);
    let raced = false;
    store.setArgumentSources = async function (...args) {
        if (!raced) {
            raced = true;
            await write(id, [{ work_id: "W-1", pages: "99" }], { sources: [], revision: 0 });
        }
        return write(...args);
    };
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id,
        Object.assign({}, shown, { sources: [{ work_id: "W-1", pages: "7" }] }), session),
    /changed elsewhere/, "a row coalesced in place since the Save read the queue is not replaced");
    const after = (await store.listOperations()).filter(op => op.operation === "SET_ARGUMENT_SOURCES");
    assert.equal(after.length, 1);
    assert.equal(after[0].op_id, kept.op_id, "the row kept its op_id across the other tab's coalesce");
    assert.deepEqual(after[0].payload.sources, [{ work_id: "W-1", pages: "99" }], "the other tab's pages stay");
    delete globalThis.prksOfflineCacheEditBase;
}

async function aRetryComparesRowsAsTheWriterStoresThem() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "A-" + "G".repeat(32);
    const record = { id, name: "Shown", kind: "argument", main_text: "Body", sources: [], targets: [] };
    const state = { argument_id: id, fields: { name: { revision: 1 }, kind: { revision: 0 },
        main_text: { revision: 1 } }, sources: { revision: 0 }, targets: { revision: 0 } };
    globalThis.prksOfflineCacheEditBase = async () => true;
    globalThis.prksOfflineReadEntity = async (kind, key) => (key === id
        ? { value: kind === "argument-state" ? state : record, source: "server" }
        : { value: null, source: "unavailable" });
    const session = await globalThis.prksPrepareArgumentEdit(id, record);
    const write = store.saveArgumentFields.bind(store);
    let failBody = true;
    store.saveArgumentFields = async function (argumentId, changes, base) {
        if (failBody && Object.prototype.hasOwnProperty.call(changes, "main_text")) throw new Error("body failed");
        return write(argumentId, changes, base);
    };
    const first = Object.assign({}, record, { name: "  Renamed  ", main_text: "New body",
        sources: [{ work_id: " W-1 ", pages: " 10 " }],
        targets: [{ type: "position", id: " P-1 ", verdict_id: " supports " }] });
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, first, session), /body failed/);
    const listRows = async () => {
        const ops = await store.listOperations();
        const one = name => ops.filter(op => op.operation === name).map(op => op.payload);
        return { sources: one("SET_ARGUMENT_SOURCES").map(p => p.sources),
            targets: one("SET_ARGUMENT_TARGETS").map(p => p.targets) };
    };
    assert.deepEqual(await listRows(), { sources: [[{ work_id: "W-1", pages: "10" }]],
        targets: [[{ type: "position", id: "P-1", verdict_id: "supports" }]] },
    "the writer queued the stripped rows");
    failBody = false;
    const second = Object.assign({}, first, { name: "Renamed again",
        sources: [{ work_id: "W-1", pages: "12" }],
        targets: [{ type: "position", id: "P-1", verdict_id: "refutes" }] });
    await globalThis.prksCommitArgumentEditorDraft(id, second, session);
    assert.deepEqual(await listRows(), { sources: [[{ work_id: "W-1", pages: "12" }]],
        targets: [[{ type: "position", id: "P-1", verdict_id: "refutes" }]] },
    "the further edits replaced the rows the first Save queued");
    const fields = (await store.listOperations()).filter(op => op.payload.field)
        .map(op => op.payload.field + "=" + op.payload.value).sort();
    assert.deepEqual(fields, ["main_text=New body", "name=Renamed again"]);
    /* A list that differs from what the form showed only as the writer stores
     * it is not a change: nothing more is queued. */
    const snapshot = async () => JSON.stringify((await store.listOperations())
        .map(op => [op.op_id, op.payload]));
    const before = await snapshot();
    await globalThis.prksCommitArgumentEditorDraft(id, Object.assign({}, second, {
        sources: [{ work_id: "W-1 ", pages: " 12" }] }), session);
    assert.equal(await snapshot(), before, "a whitespace-only difference queues nothing");
    delete globalThis.prksOfflineCacheEditBase;
}

/* What the editor showed can change under it before Save: the unsent edit it
 * opened on is acknowledged, refused, discarded or replaced, or the
 * acknowledged value moves. A Save MUST be measured from a pair that holds
 * what the editor showed, and MUST be refused when none does (#1556 review). */
async function theSessionFollowsTheEditItShowed() {
    const id = "A-" + "F".repeat(32);
    const setup = function () {
        const store = newStore();
        globalThis.prksSync = { store: store };
        const server = { name: "A", revision: 1 };
        globalThis.prksOfflineCacheEditBase = async () => true;
        globalThis.prksOfflineReadEntity = async (kind, key) => {
            if (key !== id) return { value: null, source: "unavailable" };
            if (kind === "argument-state") {
                return { value: { argument_id: id, fields: { name: { revision: server.revision },
                    kind: { revision: 0 }, main_text: { revision: 0 } },
                sources: { revision: 0 }, targets: { revision: 0 } }, source: "server" };
            }
            return { value: { id, name: server.name, kind: "argument", main_text: "Body",
                sources: [], targets: [] }, source: "server" };
        };
        const form = name => ({ name, kind: "argument", main_text: "Body", sources: [], targets: [] });
        const names = async () => (await store.listOperations())
            .filter(op => op.payload.field === "name").map(op => op.payload.value + "@" + op.base_revision);
        return { store, server, form, names };
    };
    const queue = (store, value, revision) => store.saveArgumentFields(id, { name: value },
        { name: { value: "A", revision: revision } });
    const settle = async (store, opId, status) => {
        await store.updateOperationSyncState(opId, { status: status });
        if (status === "acknowledged") await store.deleteAcknowledgedOperation(opId);
    };

    /* Acknowledged before Save: its acknowledged pair holds what was shown. */
    let t = setup();
    let [row] = await queue(t.store, "B", 1);
    let session = await globalThis.prksPrepareArgumentEdit(id, t.form("B"));
    await settle(t.store, row.op_id, "acknowledged");
    Object.assign(t.server, { name: "B", revision: 2 });
    await globalThis.prksCommitArgumentEditorDraft(id, t.form("C"), session);
    assert.deepEqual(await t.names(), ["C@2"], "the next Save is measured from the shown edit's acknowledgement");

    /* Refused before Save: the row needs a decision first. */
    t = setup();
    [row] = await queue(t.store, "B", 1);
    session = await globalThis.prksPrepareArgumentEdit(id, t.form("B"));
    await settle(t.store, row.op_id, "conflict");
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, t.form("C"), session),
        error => error.prksLocalStoreCode === "scope_busy", "a refused edit is not replaced");
    assert.deepEqual(await t.names(), ["B@1"]);

    /* Discarded after the refusal: the editor showed text PRKS no longer holds. */
    await t.store.resolveConflict(row.op_id, false);
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, t.form("C"), session), /changed elsewhere/);
    assert.deepEqual(await t.names(), []);

    /* Replaced by another tab: that tab's text was never shown here. */
    t = setup();
    await queue(t.store, "B", 1);
    session = await globalThis.prksPrepareArgumentEdit(id, t.form("B"));
    await queue(t.store, "D", 1);
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, t.form("C"), session), /changed elsewhere/);
    assert.deepEqual(await t.names(), ["D@1"]);

    /* The acknowledged value moved under the unsent edit before Edit opened:
     * the editor showed the edit, never the newer value, so no pair proves it. */
    t = setup();
    await queue(t.store, "B", 1);
    Object.assign(t.server, { name: "X", revision: 2 });
    session = await globalThis.prksPrepareArgumentEdit(id, t.form("B"));
    await assert.rejects(globalThis.prksCommitArgumentEditorDraft(id, t.form("C"), session), /changed elsewhere/);
    assert.deepEqual(await t.names(), ["B@1"]);

    /* A refresh during Edit brings a newer value: the Save keeps the base the
     * editor opened on, so the server decides the conflict. */
    t = setup();
    session = await globalThis.prksPrepareArgumentEdit(id, t.form("A"));
    Object.assign(t.server, { name: "Z", revision: 2 });
    await globalThis.prksCommitArgumentEditorDraft(id, t.form("C"), session);
    assert.deepEqual(await t.names(), ["C@1"]);
    delete globalThis.prksOfflineCacheEditBase;
}

function argumentDetailUsesGuardedOfflineRead() {
    // The real Argument detail route is the only new cache-first opt-in.
    // Its normal index and acknowledged-base logic must keep their own
    // coherence policies and server-first/default behavior.
    const fs = require("node:fs");
    const path = require("node:path");
    const app = fs.readFileSync(path.join(__dirname, "../../frontend/js/app.js"), "utf8");
    const start = app.indexOf("case 'argument-detail': {");
    const end = app.indexOf("case 'research-graph': {", start);
    assert(start >= 0 && end > start, "Argument detail route exists");
    const segment = app.slice(start, end);
    assert.match(segment, /prksOfflineDetailFetch\(/);
    assert.match(segment, /domain:\s*PRKS_ARGUMENTS_DOMAIN/);
    assert.match(segment, /preferCacheWhenOffline:\s*true/);
    assert.match(segment, /prksIsArgumentShape\(value, argumentId\)/);
    assert.match(segment, /prksPendingArgumentDeletions/);
    assert.match(segment, /prksPendingArgumentCreates/);
    assert.match(segment, /prksResolveOfflineArgument\(/);
    assert.match(segment, /prksApplyPendingPositionNamesToTargets/);
    const index = app.indexOf("case 'arguments': {");
    assert(index >= 0 && index < start);
    assert.doesNotMatch(app.slice(index, start), /preferCacheWhenOffline:\s*true/,
        "Argument index must continue refreshing online and warming its offline cache");
}

async function deletingWorkPreservesIndependentArgumentIntent() {
    const workId = "W-EXISTING";
    const otherWork = "W-OTHER";
    const source = { work_id: workId, pages: "12" };
    const otherSource = { work_id: otherWork, pages: "3-5" };

    // A separately authored, unsent Stance must remain even if its cited Work
    // is deleted before sync. Field edits retain their creation dependency.
    const store = newStore();
    const created = await store.createArgument({
        name: "Independently authored", kind: "stance",
        main_text: "Keep this research",
        sources: [source, otherSource],
    });
    const edit = await store.saveArgumentFields(created.entity_id,
        { main_text: "Keep this revised research" },
        fieldBase({ main_text: "Keep this research" }));
    const deleted = await store.deleteWork(workId);
    assert.equal(deleted.operation, "DELETE_WORK");
    const rows = await operations(store);
    const preserved = rows.find(r => r.op_id === created.op_id);
    assert.ok(preserved, "unsent Argument create survives deleting its source Work");
    assert.deepEqual(preserved.payload, {
        name: "Independently authored", kind: "stance",
        main_text: "Keep this research", sources: [otherSource], targets: [],
    }, "only the deleted Work citation disappears");
    assert.deepEqual(rows.find(r => r.op_id === edit[0].op_id).depends_on, [created.op_id],
        "dependent field edit still has a live creation");
    assert.equal(rows.some(r => r.op_id === deleted.op_id), true);
    assert.equal(deleted.depends_on.includes(created.op_id), false,
        "unsent independent Argument does not block Work deletion");
    assert.deepEqual(globalThis.prksEffectiveArguments([], rows).map(r => r.id),
        [created.entity_id], "pending Argument remains visible after Work deletion");

    // Existing Argument source aggregate is independently authored too, but
    // must ACK before Work deletion, which otherwise changes source revision.
    const existing = newStore();
    const sourcesWrite = await existing.setArgumentSources("A-SERVER",
        [source, otherSource], sourcesBase([source], 7));
    const deleteExisting = await existing.deleteWork(workId);
    const persistedSource = (await operations(existing))
        .find(r => r.op_id === sourcesWrite.op_id);
    assert.deepEqual(persistedSource.payload.sources, [otherSource],
        "unsent source replacement retains other citations");
    assert.deepEqual(persistedSource.depends_on, sourcesWrite.depends_on,
        "preserving the original source op does not break dependencies");
    assert.equal(deleteExisting.depends_on.includes(sourcesWrite.op_id), false,
        "the source revision is an ordering barrier, not a success prerequisite");
    assert.deepEqual(persistedSource.local_context.pending_work_deletions, [workId],
        "the rewritten source row records which Work deletion must follow it");

    // A replacement after DELETE_WORK must preserve the Work deletion's
    // prerequisite; new citations of the deleted Work must be refused.
    const nextSources = [otherSource, { work_id: "W-THIRD", pages: "9" }];
    const updated = await existing.setArgumentSources("A-SERVER", nextSources,
        sourcesBase([source], 7));
    assert.equal(updated.op_id, sourcesWrite.op_id,
        "coalesced source replacement preserves Work delete's dependency id");
    assert.deepEqual((await operations(existing)).find(r => r.op_id === updated.op_id)
        .payload.sources, nextSources, "new independent source selection is preserved");
    await assert.rejects(() => existing.setArgumentSources("A-SERVER",
        [source], sourcesBase([source], 7)),
        error => error.prksLocalStoreCode === "entity_deleted",
        "new citations cannot re-add a Work being deleted");
    await assert.rejects(() => existing.createArgument({
        name: "Invalid new citation", sources: [source],
    }), error => error.prksLocalStoreCode === "entity_deleted",
    "a new Argument cannot cite a Work being deleted");
    const argumentDeleted = await existing.deleteArgument("A-SERVER");
    assert.equal(argumentDeleted.depends_on.includes(updated.op_id), false,
        "deleting an Argument cancels its superseded never-sent source edit");
    const retained = await operations(existing);
    assert.equal(retained.some(r => r.op_id === updated.op_id), false,
        "cancelling the unsent edit releases Work deletion's ordering barrier");
    assert.ok(retained.some(r => r.operation === 'DELETE_WORK'),
        "Work deletion remains an independent operation");
    assert.ok(retained.every(r => r.depends_on.every(dep =>
        retained.some(other => other.op_id === dep))),
        "cross-entity cancellation leaves no missing dependency");

    // Once attempted, neither construction nor sources may be rewritten.
    const attempted = newStore();
    const onWire = await attempted.createArgument({ name: "Already sent", sources: [source] });
    await attempted.updateOperationSyncState(onWire.op_id,
        { status: "syncing", bump_attempt: true });
    const waitingDelete = await attempted.deleteWork(workId);
    assert.deepEqual((await operations(attempted)).find(r => r.op_id === onWire.op_id)
        .payload.sources, [source], "possibly sent CREATE_ARGUMENT remains immutable");
    assert.equal(waitingDelete.depends_on.includes(onWire.op_id), false,
        "an attempted Argument construction is a barrier, not a hard dependency");

    // Folding an unsent locally created Work must not take independent
    // Argument authorship or its dependent field edit with it.
    globalThis.prksIsValidYoutubeUrl = url => url.includes("youtube.com/watch");
    const local = newStore();
    const createdWork = (await local.createWork({
        title: "Never sent", source: {
            kind: "video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        },
    })).create;
    const localArg = await local.createArgument({
        name: "Keep after fold", sources: [{ work_id: createdWork.entity_id }],
    });
    const localEdit = await local.saveArgumentFields(localArg.entity_id,
        { main_text: "Owned draft" }, fieldBase({ main_text: "" }));
    assert.equal(await local.deleteWork(createdWork.entity_id), null,
        "unsent Work create folds away without a DELETE_WORK");
    const localRows = await operations(local);
    assert.equal(localRows.some(r => r.op_id === createdWork.op_id), false);
    assert.deepEqual(localRows.find(r => r.op_id === localArg.op_id).payload.sources, [],
        "fold removes only the Work citation from still-pending Argument");
    assert.ok(localRows.some(r => r.op_id === localEdit[0].op_id &&
        r.depends_on.includes(localArg.op_id)), "dependent author edit is not stranded");
    assert.ok(localRows.every(r => r.depends_on.every(dep =>
        localRows.some(other => other.op_id === dep))),
        "no pending operation has a deleted prerequisite");

    // A locally created Argument and its unsent source aggregate can fold
    // away on deletion, releasing the Work deletion's soft ordering barrier.
    const cross = newStore();
    const crossArg = await cross.createArgument({ name: "Pending", sources: [source] });
    const crossSources = await cross.setArgumentSources(crossArg.entity_id,
        [source, otherSource], sourcesBase([source], 0));
    const crossDeleteWork = await cross.deleteWork(workId);
    assert.equal(crossDeleteWork.depends_on.includes(crossSources.op_id), false,
        'the edited source is a live ordering barrier, never a hard dependency');
    assert.deepEqual((await operations(cross)).find(r => r.op_id === crossSources.op_id)
        .local_context.pending_work_deletions, [workId]);
    assert.equal(await cross.deleteArgument(crossArg.entity_id), null,
        "unsent Argument and its cancelled source selection fold away together");
    const crossRows = await operations(cross);
    assert.equal(crossRows.some(r => r.op_id === crossArg.op_id), false);
    assert.equal(crossRows.some(r => r.op_id === crossSources.op_id), false);
    assert.deepEqual(crossRows.map(r => r.operation), ['DELETE_WORK'],
        "only independent Work deletion remains after Argument cancellation");
}


async function workDeletionWaitsForArgumentOutcomeEvenWhenTheArgumentFails() {
    const work = 'W-SOURCE-DELETE';
    const source = { work_id: work, pages: '2' };
    const other = { work_id: 'W-KEPT', pages: '' };
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    const handlers = {
        CREATE_ARGUMENT: silent(globalThis.prksArgumentCreateSyncHandler),
        SET_ARGUMENT_SOURCES: silent(globalThis.prksArgumentSourcesSyncHandler),
        DELETE_WORK: silent(globalThis.prksWorkDeleteSyncHandler),
    };
    // A refused CREATE_ARGUMENT must not strand DELETE_WORK behind a hard
    // depends_on prerequisite. The source operation remains in Diagnostics.
    {
        // The prior attempt is old enough for the normal replay backoff:
        // this regression tests dependency ordering, not timer policy.
        const store = createPrksLocalStore({
            dbName: 'prks-local-v2:old-attempt',
            indexedDB: createFakeIndexedDBFactory(), uuid,
            now: () => Date.now() - 60000,
        });
        const created = await store.createArgument({
            name: 'May be refused', sources: [source],
        });
        await store.updateOperationSyncState(created.op_id,
            { status: 'syncing', bump_attempt: true });
        const deletion = await store.deleteWork(work);
        assert.deepEqual(deletion.depends_on, [],
            'the Work delete has no hard dependency on its Argument source');
        // Reverse enumeration ensures the family handler, not just sequence,
        // protects the server-side order.
        const list = store.listOperations.bind(store);
        store.listOperations = async () => (await list()).slice().reverse();
        const sent = [];
        const runtime = globalThis.createPrksSyncRuntime({
            store, online: () => true, handlers,
            request: async (_url, options) => {
                const op = JSON.parse(options.body);
                sent.push(op.operation);
                if (op.operation === 'CREATE_ARGUMENT') return {
                    ok: false, status: 404, json: async () => ({
                        code: 'WORK_NOT_FOUND', argument_id: op.entity_id,
                    }),
                };
                return { ok: true, status: 200, json: async () => ({
                    code: 'ACKNOWLEDGED', work_id: work, changed: true,
                }) };
            },
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['CREATE_ARGUMENT', 'DELETE_WORK'],
            'delete follows refused Argument construction despite queue order');
        const rows = await operations(store);
        assert.equal(rows.some(r => r.op_id === deletion.op_id), false,
            'Work delete retires after rejection');
        assert.equal(rows.find(r => r.op_id === created.op_id).server_result.code,
            'WORK_NOT_FOUND', 'rejected Argument remains in Diagnostics');
    }
    // A rewritten source aggregate no longer cites the Work, but its local
    // ordering marker still requires it to settle before DELETE_WORK.
    {
        const store = newStore();
        const changed = await store.setArgumentSources('A-EXISTING',
            [source, other], sourcesBase([source], 7));
        const deletion = await store.deleteWork(work);
        const rewritten = (await operations(store)).find(r => r.op_id === changed.op_id);
        assert.deepEqual(rewritten.payload.sources, [other]);
        assert.deepEqual(rewritten.local_context.pending_work_deletions, [work]);
        assert.deepEqual(deletion.depends_on, []);
        const list = store.listOperations.bind(store);
        store.listOperations = async () => (await list()).slice().reverse();
        const sent = [];
        const runtime = globalThis.createPrksSyncRuntime({
            store, online: () => true, handlers,
            request: async (_url, options) => {
                const op = JSON.parse(options.body);
                sent.push(op.operation);
                if (op.operation === 'SET_ARGUMENT_SOURCES') return {
                    ok: false, status: 409, json: async () => ({
                        code: 'REVISION_CONFLICT',
                        argument_id: op.entity_id, current_revision: 9,
                    }),
                };
                return { ok: true, status: 200, json: async () => ({
                    code: 'ACKNOWLEDGED', work_id: work, changed: true,
                }) };
            },
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['SET_ARGUMENT_SOURCES', 'DELETE_WORK'],
            'a failed source replacement still orders before Work deletion');
        const remaining = await operations(store);
        assert.equal(remaining.some(r => r.op_id === deletion.op_id), false);
        assert.equal(remaining.find(r => r.op_id === changed.op_id).server_result.code,
            'REVISION_CONFLICT', 'authored source conflict remains diagnosable');
    }
}


async function deletionBarriersSurviveArgumentSourceRefusals() {
    const work = 'W-AWAIT-SOURCES';
    const argumentId = 'A-SERVER';
    const source = { work_id: work, pages: '2' };
    const other = { work_id: 'W-SURVIVES', pages: '4' };
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    const handlers = {
        CREATE_ARGUMENT: silent(globalThis.prksArgumentCreateSyncHandler),
        SET_ARGUMENT_SOURCES: silent(globalThis.prksArgumentSourcesSyncHandler),
        DELETE_ARGUMENT: silent(globalThis.prksArgumentDeleteSyncHandler),
        DELETE_WORK: silent(globalThis.prksWorkDeleteSyncHandler),
    };
    const ack = op => ({ code: 'ACKNOWLEDGED',
        ...(op.operation === 'DELETE_WORK' ? { work_id: op.entity_id } :
            { argument_id: op.entity_id }), changed: true });
    const runtimeFor = (store, sent, reject) => globalThis.createPrksSyncRuntime({
        store, online: () => true, handlers,
        request: async (_url, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.operation);
            if (reject && reject.operation === op.operation) return {
                ok: false, status: reject.status,
                json: async () => Object.assign({ argument_id: op.entity_id }, reject.result),
            };
            return { ok: true, status: 200, json: async () => ack(op) };
        },
    });

    // The source edit is never attempted, so an explicit Argument deletion
    // supersedes it. Work deletion can proceed without any false hard link.
    {
        const store = newStore();
        const edit = await store.setArgumentSources(argumentId,
            [source, other], sourcesBase([source], 7));
        const workDelete = await store.deleteWork(work);
        const argumentDelete = await store.deleteArgument(argumentId);
        assert.equal(argumentDelete.depends_on.includes(edit.op_id), false,
            'unsent source revision is not a success prerequisite for deletion');
        const before = await operations(store);
        assert.equal(before.some(op => op.op_id === edit.op_id), false,
            'unsent edit superseded by Argument deletion is cancelled');
        assert.deepEqual(before.map(op => op.operation),
            ['DELETE_WORK', 'DELETE_ARGUMENT']);
        const sent = [];
        const runtime = runtimeFor(store, sent);
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['DELETE_WORK', 'DELETE_ARGUMENT'],
            'both independent user deletions synchronize');
        assert.deepEqual(await operations(store), [],
            'no hidden tombstones or orphaned prerequisites remain');
        assert.ok(workDelete.op_id && argumentDelete.op_id);
    }

    // An already-attempted source operation cannot be rewritten/cancelled.
    // A semantic revision conflict is terminal for ordering, NOT a reason to
    // indefinitely prevent deleting its Argument or its old Work.
    {
        const store = createPrksLocalStore({
            dbName: 'prks-local-v2:attempted-source-refusal',
            indexedDB: createFakeIndexedDBFactory(), uuid,
            now: () => Date.now() - 60000,
        });
        const edit = await store.setArgumentSources(argumentId,
            [source, other], sourcesBase([source], 7));
        await store.updateOperationSyncState(edit.op_id,
            { status: 'syncing', bump_attempt: true });
        const workDelete = await store.deleteWork(work);
        const argumentDelete = await store.deleteArgument(argumentId);
        assert.equal(argumentDelete.depends_on.includes(edit.op_id), false,
            'attempted source is an ordering-only barrier to Argument deletion');
        assert.equal(workDelete.depends_on.includes(edit.op_id), false,
            'attempted source is an ordering-only barrier to Work deletion');
        assert.ok((await operations(store)).some(op => op.op_id === edit.op_id &&
            op.attempt_count === 1 && op.payload.sources.some(s => s.work_id === work)),
            'possibly-sent source envelope remains unchanged');
        const list = store.listOperations.bind(store);
        store.listOperations = async () => (await list()).slice().reverse();
        const sent = [];
        const runtime = runtimeFor(store, sent, {
            operation: 'SET_ARGUMENT_SOURCES', status: 409,
            result: { code: 'REVISION_CONFLICT', current_revision: 9 },
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.equal(sent[0], 'SET_ARGUMENT_SOURCES',
            'live barriers prevent either deletion overtaking an attempted source');
        assert.deepEqual(sent.slice(1).sort(), ['DELETE_ARGUMENT', 'DELETE_WORK'],
            'both deletions follow the refused source without needing its success');
        const remaining = await operations(store);
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0].op_id, edit.op_id);
        assert.equal(remaining[0].status, 'conflict');
        assert.equal(remaining[0].server_result.code, 'REVISION_CONFLICT',
            'source decision survives in Diagnostics for review');
    }

    // A refused Argument construction must terminally fail its pending
    // source edits. Without failDependentsOnConflict these rows would remain
    // pending and Work deletion would be blocked forever by readyToSend.
    {
        const store = createPrksLocalStore({
            dbName: 'prks-local-v2:refused-argument-source',
            indexedDB: createFakeIndexedDBFactory(), uuid,
            now: () => Date.now() - 60000,
        });
        const created = await store.createArgument({
            name: 'Refused by server', sources: [source],
        });
        await store.updateOperationSyncState(created.op_id,
            { status: 'syncing', bump_attempt: true });
        const edit = await store.setArgumentSources(created.entity_id,
            [source, other], sourcesBase([source], 0));
        assert.deepEqual(edit.depends_on, [created.op_id],
            'source replacement requires successful Argument construction');
        const workDelete = await store.deleteWork(work);
        const modifiedSource = (await operations(store)).find(op => op.op_id === edit.op_id);
        assert.deepEqual(modifiedSource.payload.sources, [other]);
        assert.deepEqual(modifiedSource.local_context.pending_work_deletions, [work]);
        const list = store.listOperations.bind(store);
        store.listOperations = async () => (await list()).slice().reverse();
        const sent = [];
        const runtime = runtimeFor(store, sent, {
            operation: 'CREATE_ARGUMENT', status: 404,
            result: { code: 'WORK_NOT_FOUND' },
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['CREATE_ARGUMENT', 'DELETE_WORK'],
            'failed construction never sends its dependent source but releases Work delete');
        const remaining = await operations(store);
        assert.equal(remaining.some(op => op.op_id === workDelete.op_id), false);
        assert.equal(remaining.find(op => op.op_id === created.op_id).status, 'conflict');
        assert.equal(remaining.find(op => op.op_id === edit.op_id).status, 'conflict');
        assert.equal(remaining.find(op => op.op_id === edit.op_id).server_result.code,
            'DEPENDENCY_FAILED',
            'refused construction marks dependent source terminal for Diagnostics');
    }
}


async function argumentDeletionMustNotRequireSuccessOfDiscardedEdits() {
    const id = 'A-SERVER';
    const sourceTargets = [{ type: 'position', id: 'P-SERVER', verdict_id: 'supports' }];
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    const handlers = {
        SET_ARGUMENT_FIELD: silent(globalThis.prksArgumentFieldSyncHandler),
        SET_ARGUMENT_TARGETS: silent(globalThis.prksArgumentTargetsSyncHandler),
        DELETE_ARGUMENT: silent(globalThis.prksArgumentDeleteSyncHandler),
    };
    // Existing terminal field and target conflicts must not become hard
    // prerequisites to a new independent Argument deletion.
    {
        const store = newStore();
        const fields = await store.saveArgumentFields(id, { name: 'Revised' },
            fieldBase({ name: 'Original' }));
        const targets = await store.setArgumentTargets(id,
            sourceTargets, targetsBase([], 7));
        for (const op of [fields[0], targets]) {
            await store.updateOperationSyncState(op.op_id, {
                status: 'conflict',
                server_result: { code: 'REVISION_CONFLICT', current_revision: 5 },
            });
        }
        const deleted = await store.deleteArgument(id);
        for (const op of [fields[0], targets]) {
            assert.ok(!deleted.depends_on.includes(op.op_id),
                'terminal Argument edit conflicts cannot block its deletion');
        }
        const sent = [];
        const runtime = globalThis.createPrksSyncRuntime({
            store, online: () => true, handlers,
            request: async (_url, options) => {
                const op = JSON.parse(options.body);
                sent.push(op.operation);
                assert.equal(op.operation, 'DELETE_ARGUMENT',
                    'do not retry a terminally conflicted edit');
                return { ok: true, status: 200, json: async () => ({
                    code: 'ACKNOWLEDGED', argument_id: id, changed: true,
                }) };
            },
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['DELETE_ARGUMENT']);
        const remaining = await operations(store);
        assert.equal(remaining.length, 2, 'conflicts are retained for Diagnostics');
        assert.ok(remaining.every(op => op.status === 'conflict'));
    }

    // A possibly-sent field/target edit must settle before deletion. If
    // those edits are refused, their failures remain visible, but the
    // independent deletion still dispatches. Reverse enumeration ensures
    // the family-owned barrier, not ordinary list order, protects sending.
    {
        const store = createPrksLocalStore({
            dbName: 'prks-local-v2:attempted-field-target',
            indexedDB: createFakeIndexedDBFactory(), uuid,
            now: () => Date.now() - 60000,
        });
        const fields = await store.saveArgumentFields(id, { name: 'New' },
            fieldBase({ name: 'Old' }));
        const targets = await store.setArgumentTargets(id,
            sourceTargets, targetsBase([], 7));
        for (const op of [fields[0], targets]) {
            await store.updateOperationSyncState(op.op_id,
                { status: 'syncing', bump_attempt: true });
        }
        const deleted = await store.deleteArgument(id);
        for (const op of [fields[0], targets]) {
            assert.equal(deleted.depends_on.includes(op.op_id), false,
                'attempted Argument edits are ordering-only barriers');
            assert.equal((await operations(store)).find(r => r.op_id === op.op_id)
                .attempt_count, 1, 'possibly-sent envelope was not rewritten');
        }
        const list = store.listOperations.bind(store);
        store.listOperations = async () => (await list()).slice().reverse();
        const sent = [];
        const runtime = globalThis.createPrksSyncRuntime({
            store, online: () => true, handlers,
            request: async (_url, options) => {
                const op = JSON.parse(options.body);
                sent.push(op.operation);
                if (op.operation === 'DELETE_ARGUMENT') return {
                    ok: true, status: 200, json: async () => ({
                        code: 'ACKNOWLEDGED', argument_id: id, changed: true,
                    }),
                };
                const result = {
                    code: 'REVISION_CONFLICT', argument_id: id, current_revision: 9,
                };
                if (op.operation === 'SET_ARGUMENT_FIELD') {
                    result.field = op.payload.field;
                    result.current_value = 'Canonical value';
                }
                return { ok: false, status: 409, json: async () => result };
            },
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent.slice(0, 2).sort(),
            ['SET_ARGUMENT_FIELD', 'SET_ARGUMENT_TARGETS'],
            'both potentially-sent edits settle before Argument deletion');
        assert.equal(sent.at(-1), 'DELETE_ARGUMENT',
            'deletion proceeds despite both revision conflicts');
        const remaining = await operations(store);
        assert.equal(remaining.length, 2);
        assert.ok(remaining.every(op => op.status === 'conflict' &&
            op.server_result.code === 'REVISION_CONFLICT'),
            'both refused source-independent edits remain visible in Diagnostics');
    }
}
/* The wrappers are what the page calls. No request function exists here, so one that sends fails. */
async function theCanonicalWrappersQueueTheirIntent() {
    const store = newStore();
    globalThis.prksSync = { store };
    const id = "A-" + "D".repeat(32);
    const sources = [{ work_id: "W-1", pages: "3" }];
    const targets = [{ type: "position", id: "P-1", verdict_id: "supports" }];
    const base = { fields: fieldBase({ name: "Old" }, { name: 4 }), sources: sourcesBase([], 5), targets: targetsBase([], 6) };

    const created = await globalThis.createArgument({ name: "New", kind: "stance", main_text: "Body", sources, targets });
    await globalThis.updateArgument(id, { name: "Renamed" }, { operations: [], base });
    await globalThis.putArgumentSources(id, sources, { operations: [], base });
    await globalThis.putArgumentTargets(id, targets, { operations: [], base });
    const queued = async () => (await operations(store)).map((op) => [op.operation, op.entity_id, op.payload, op.base_revision]);
    assert.deepEqual(await queued(), [
        ["CREATE_ARGUMENT", created.id, { name: "New", kind: "stance", main_text: "Body", sources, targets }, null],
        ["SET_ARGUMENT_FIELD", id, { field: "name", value: "Renamed" }, 4],
        ["SET_ARGUMENT_SOURCES", id, { sources }, 5],
        ["SET_ARGUMENT_TARGETS", id, { targets }, 6],
    ]);
    await globalThis.deleteArgument(id, "Renamed");
    assert.deepEqual((await queued()).slice(1), [["DELETE_ARGUMENT", id, {}, null]]);
    delete globalThis.prksSync;
}

/* A Position's or an Argument's page lists what targets it, unsent edits included. */
async function targetingRowsShowUnsentTargets() {
    const store = newStore();
    const names = async () => globalThis.prksEffectiveTargetingRows(rows, await operations(store), "position", "P-1")
        .map(row => [row.id, row.name, row.verdict_id]);
    const target = verdict => [{ type: "position", id: "P-1", verdict_id: verdict }];
    const [gone, moved, renamed] = ["1", "2", "3"].map(n => "A-" + n.repeat(32));
    const rows = [gone, moved, renamed].map((id, n) =>
        ({ id, name: "Row " + n, kind: "argument", verdict_id: "supports", verdict_label: "supports" }));

    const created = await store.createArgument({ name: "New", kind: "argument", targets: target("opposes") });
    await store.createArgument({ name: "Elsewhere", kind: "argument",
        targets: [{ type: "argument", id: "P-1", verdict_id: "opposes" }] });
    await store.setArgumentTargets(moved, [{ type: "position", id: "P-2", verdict_id: "supports" }],
        targetsBase(target("supports"), 1));
    await store.setArgumentTargets(renamed, target("qualifies"), targetsBase(target("supports"), 1));
    await store.saveArgumentFields(renamed, { name: "Renamed" }, fieldBase({ name: "Row 2" }, { name: 1 }));
    await store.deleteArgument(gone, "Row 0");
    assert.deepEqual(await names(), [[renamed, "Renamed", "qualifies"], [created.entity_id, "New", "opposes"]]);
}

/* The server counts what blocks a delete. Offline, a note with an unsent change can have lost its mention. */
async function theUsageOfAnArgumentComesFromTheServerFirst() {
    const store = newStore();
    globalThis.prksSync = { store };
    const request = globalThis.prksRequest;
    const argument = { id: "A 1", mentions: [{ id: "W-1" }, { id: "W-2" }], responses: [{ id: "A-2" }] };
    const usage = () => globalThis.fetchArgumentUsage(argument);
    globalThis.prksRequest = async url => {
        assert.equal(url, "/api/arguments/A%201/usage");
        return { ok: true, json: async () => ({ mentions: 0, responses: 0 }) };
    };
    assert.deepEqual(await usage(), { mentions: 0, responses: 0 });
    globalThis.prksRequest = async () => { throw new Error("offline"); };
    assert.deepEqual(await usage(), { mentions: 2, responses: 1 });
    await store.saveWorkNote("W-1", "SET_WORK_RESEARCH_NOTE", "No mention.", { value: "[[argument:A 1]]", revision: 1 });
    assert.deepEqual(await usage(), { mentions: 1, responses: 1 });
    globalThis.prksSync = { store: { listOperations: async () => { throw new Error("IndexedDB is unavailable."); } } };
    assert.deepEqual(await usage(), { mentions: 2, responses: 1 });
    globalThis.prksRequest = request;
    delete globalThis.prksSync;
}

/* The Arguments of a Work are read again only when this value changes. */
async function theChangesOfArgumentRowsAreIdentified() {
    const store = newStore();
    globalThis.prksSync = { store };
    const changes = globalThis.prksQueuedArgumentChanges;
    const pages = value => [{ work_id: "W-1", pages: value }];
    await store.deletePlaylist("PL-1", "Queue");
    assert.equal(await changes(), "", "another record changes no Argument");
    await store.setArgumentSources("A-" + "E".repeat(32), pages("1"), sourcesBase([], 1));
    const first = await changes();
    await store.setArgumentSources("A-" + "E".repeat(32), pages("2"), sourcesBase([], 1));
    assert.equal((await operations(store)).length, 2, "the second edit keeps the queued row");
    assert.notEqual(await changes(), first, "an edit in place counts");
    globalThis.prksSync = { store: { listOperations: async () => { throw new Error("IndexedDB is unavailable."); } } };
    assert.equal(await changes(), "", "without a readable queue the acknowledged rows still show");
    delete globalThis.prksSync;
}

async function main() {
    argumentDetailUsesGuardedOfflineRead();
    await constructionAndDependencies();
    await scalarCoalescingAndIndependence();
    await orderedAggregatesCoalesceAndCancel();
    await deletionAndImmutability();
    await deletingWorkPreservesIndependentArgumentIntent();
    await workDeletionWaitsForArgumentOutcomeEvenWhenTheArgumentFails();
    await deletionBarriersSurviveArgumentSourceRefusals();
    await argumentDeletionMustNotRequireSuccessOfDiscardedEdits();
    await validation();
    await aSourceIsAddedAfterTheOnesThatShow();
    await failedRootBlocksDescendants();
    await commitWritesOnlyDirtyUnits();
    await aSaveRecoversABaseMissingAtEdit();
    await anOfflineFieldBaseIsThePairReadTogether();
    await anOnlineFieldThatMovedBlocksOnlyItsOwnEdit();
    await anOfflineListBaseIsThePairReadTogether();
    await anOnlineListThatMovedIsMeasuredFromAPairReadAtSave();
    await aStaleFormSavesOnlyWhatItChanged();
    await aRetryAfterAPartialSaveSendsOnlyWhatFailed();
    await aCoincidentRowProvesNothing();
    await aRefreshFailureAfterAWriteKeepsItSaved();
    await aMalformedDetailFormsNoBase();
    await aRetryComparesRowsAsTheWriterStoresThem();
    await anotherTabsRowQueuedMidSaveIsNeverReplaced();
    await theSessionFollowsTheEditItShowed();
    await theCanonicalWrappersQueueTheirIntent();
    await targetingRowsShowUnsentTargets();
    await theChangesOfArgumentRowsAreIdentified();
    await theUsageOfAnArgumentComesFromTheServerFirst();
    console.log("All " + checks + " argument checks passed");
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
