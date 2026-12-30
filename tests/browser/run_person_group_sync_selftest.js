"use strict";
/* Person Groups: four operation shapes over one entity.
 *
 * What this covers and nothing else does cheaply: a group created here is
 * usable immediately and orders everything behind it; a field edit cancels when
 * it is taken back; a membership is a PAIR and not a replacement; and deleting
 * a group reasons about every unsynchronized operation naming it rather than
 * leaving the server work whose result the next operation destroys.
 */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require("assert/strict");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { editBaseCache } = require("./lib/edit_base_cache.js");
const {
    operationFingerprint,
    loseOwnershipOnNextOperationsRead,
    loseOwnershipOnNextOperationsDelete,
    loseOwnershipOnNextOperationsPut,
    loseOwnershipWhenWriteCommits,
    runtimeForStore,
} = require("./lib/ownership_flip.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/person-state.js");
require("../../frontend/js/person-metadata-state.js");
require("../../frontend/js/person-group-state.js");
require("../../frontend/js/name-order.js");
require("../../frontend/js/work-role-state.js");
globalThis.window = globalThis.window || globalThis;
globalThis.prksSyncReconcile = require("../../frontend/js/sync-reconcile.js");
require("../../frontend/js/i18n.js");
require("../../frontend/js/components/people-groups.js");

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 16; i++) await tick(); }
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });

function baseAt(revisions, values) {
    const base = {};
    globalThis.PRKS_PERSON_GROUP_FIELDS.forEach(function (name) {
        base[name] = {
            value: (values && values[name]) || "",
            revision: (revisions && revisions[name]) || 0,
        };
    });
    return base;
}

const rowsFor = async (store, operation) =>
    (await store.listOperations()).filter(r => r.operation === operation);

function groupAck(op) {
    return { code: "ACKNOWLEDGED", group_id: op.entity_id, changed: true,
        group: { id: op.entity_id, name: op.payload.name, parent_id: op.payload.parent_id || null,
            description: op.payload.description, member_count: 0, child_count: 0 } };
}
function fieldAck(op, revision) {
    return { code: "ACKNOWLEDGED", group_id: op.entity_id, field: op.payload.field,
        changed: true, server_revision: revision, value_omitted: true };
}
function memberAck(op, revision) {
    return { code: "ACKNOWLEDGED", group_id: op.entity_id, person_id: op.payload.person_id,
        changed: true, present: op.operation === "ADD_PERSON_GROUP_MEMBER",
        server_revision: revision, group_name: "Group", group_name_revision: 0 };
}
function personAck(op) {
    return { code: "ACKNOWLEDGED", person_id: op.entity_id, changed: true,
        person: { id: op.entity_id, first_name: "Ada", last_name: "Lovelace" } };
}

function runtimeFor(store, respond) {
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    return globalThis.createPrksSyncRuntime({
        store, online: () => true, request: respond,
        handlers: {
            CREATE_PERSON: silent(globalThis.prksPersonSyncHandler),
            CREATE_PERSON_GROUP: silent(globalThis.prksPersonGroupCreateSyncHandler),
            SET_PERSON_GROUP_FIELD: silent(globalThis.prksPersonGroupFieldSyncHandler),
            ADD_PERSON_GROUP_MEMBER: silent(globalThis.prksPersonGroupMemberSyncHandler),
            REMOVE_PERSON_GROUP_MEMBER: silent(globalThis.prksPersonGroupMemberSyncHandler),
            DELETE_PERSON_GROUP: silent(globalThis.prksPersonGroupDeleteSyncHandler),
        },
    });
}

/* ---- construction ---- */

async function aGroupIsUsableTheMomentItIsCreated() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Analysts", description: "Engine" });
    assert.match(created.entity_id, /^PG-[0-9A-F]{32}$/,
        "a permanent distributed id, minted here -- never remapped later");
    assert.equal(created.base_revision, null, "construction is not mutation");

    const ops = await store.listOperations();
    const catalogue = globalThis.prksEffectivePersonGroups([], ops);
    assert.equal(catalogue.length, 1);
    assert.equal(catalogue[0].name, "Analysts");
    assert.equal(catalogue[0].member_count, 0);

    /* And a group created UNDER one this device also created waits for it: the
     * server validates the hierarchy, and a parent it has never heard of is a
     * refusal rather than a tree. */
    const child = await store.createPersonGroup({ name: "Juniors", parent_id: created.entity_id });
    assert.deepEqual(child.depends_on, [created.op_id]);
    const tree = globalThis.prksEffectivePersonGroups([], await store.listOperations());
    assert.equal(tree.length, 2);
    assert.equal(tree.find(g => g.name === "Juniors").parent_id, created.entity_id);
}

async function aGroupNeedsAName() {
    const store = newStore();
    await assert.rejects(() => store.createPersonGroup({ name: "   " }),
        e => e.prksLocalStoreCode === "invalid_envelope");
}

/* ---- fields ---- */

/* The base of an Edit reopened on this device's unsent edit of `field`. */
async function reopenedOn(store, base, field) {
    const row = (await rowsFor(store, "SET_PERSON_GROUP_FIELD")).find(r => r.payload.field === field);
    return Object.assign({}, base, { [field]: Object.assign({}, base[field],
        { pending: row.payload.value, pendingOp: row.op_id }) });
}

async function aRefusedRenameNamesNothingAndTheNextRenameReplacesIt() {
    const store = newStore();
    const base = baseAt({ name: 4 }, { name: "Analysts" });
    const [refused] = await store.savePersonGroupFields("PG-1", { name: "Engineers" }, base);
    await store.updateOperationSyncState(refused.op_id,
        { status: "conflict", server_result: { code: "NAME_TAKEN" } });
    let ops = await store.listOperations();
    const groups = globalThis.prksEffectivePersonGroups([{ id: "PG-1", name: "Analysts" }], ops);
    assert.equal(groups[0].name, "Analysts", "the server kept the old name, so PRKS shows it");
    assert.equal(globalThis.prksPendingPersonGroupNames(ops).size, 0, "chips show the kept name too");

    const [next] = await store.savePersonGroupFields("PG-1", { name: "Mathematicians" }, base);
    ops = await store.listOperations();
    assert.deepEqual(ops.map(r => r.op_id), [next.op_id], "the next rename replaces the refused one");
    assert.equal(next.base_revision, 4);

    /* Any other refusal of a field still waits for a decision. */
    await store.updateOperationSyncState(next.op_id,
        { status: "conflict", server_result: { code: "REVISION_CONFLICT", current_revision: 5, current_value: "Analysts" } });
    await assert.rejects(() => store.savePersonGroupFields("PG-1", { name: "Other" }, base),
        e => e.prksLocalStoreCode === "scope_busy");
}

/* The session ends during the retired-ACK read of a revert. The delete of
 * the shown edit must not commit. */
async function aRevertThatLosesItsSessionKeepsTheQueuedEdit() {
    const store = newStore();
    const base = baseAt({ name: 4 }, { name: "Analysts" });
    await store.savePersonGroupFields("PG-1", { name: "Engineers" }, base);
    const shown = await reopenedOn(store, base, "name");
    let checks = 0;
    await assert.rejects(() => store.savePersonGroupFields("PG-1", { name: "Analysts" }, shown, () => ++checks < 4),
        e => e.prksLocalStoreCode === "ownership_lost");
    assert.deepEqual((await rowsFor(store, "SET_PERSON_GROUP_FIELD")).map(r => r.payload.value), ["Engineers"]);
}

async function fieldEditsCoalesceAndCancel() {
    const store = newStore();
    const base = baseAt({ name: 4 }, { name: "Analysts" });
    await store.savePersonGroupFields("PG-1", { name: "Engineers" }, base);
    /* #894: an edit session that never showed that unsent edit cannot replace it. */
    await assert.rejects(() => store.savePersonGroupFields("PG-1", { name: "Mathematicians" }, base),
        e => e.prksLocalStoreCode === "pending_elsewhere");
    await store.savePersonGroupFields("PG-1", { name: "Mathematicians" }, await reopenedOn(store, base, "name"));
    let rows = await rowsFor(store, "SET_PERSON_GROUP_FIELD");
    assert.equal(rows.length, 1, "a never-sent row is rewritten, not stacked");
    assert.equal(rows[0].payload.value, "Mathematicians");
    assert.equal(rows[0].base_revision, 4, "measured against the acknowledged revision");

    // A -> B -> A is not two changes, it is none.
    await store.savePersonGroupFields("PG-1", { name: "Analysts" }, await reopenedOn(store, base, "name"));
    assert.equal((await rowsFor(store, "SET_PERSON_GROUP_FIELD")).length, 0);

    // Two fields are two decisions, each with its own base.
    await store.savePersonGroupFields("PG-1",
        { name: "Engineers", description: "Engine people" },
        baseAt({ name: 4, description: 9 }, { name: "Analysts" }));
    rows = await rowsFor(store, "SET_PERSON_GROUP_FIELD");
    assert.equal(rows.length, 2);
    const byField = new Map(rows.map(r => [r.payload.field, r]));
    assert.equal(byField.get("name").base_revision, 4);
    assert.equal(byField.get("description").base_revision, 9);

    /* A busy field blocks its own scope and nothing else -- which is the whole
     * point of a per-field conflict unit. */
    await store.updateOperationSyncState(byField.get("name").op_id, { status: "syncing" });
    await assert.rejects(
        () => store.savePersonGroupFields("PG-1", { name: "Again" }, baseAt({ name: 4 })),
        e => e.prksLocalStoreCode === "scope_busy");
    await store.savePersonGroupFields("PG-1", { description: "Changed" },
        await reopenedOn(store, baseAt({ description: 9 }), "description"));
    assert.equal((await rowsFor(store, "SET_PERSON_GROUP_FIELD")).length, 2);
}

/* #1471 review: equal text at another base is another session's edit. */
async function equalTextAtAnotherBaseIsNotTheShownEdit() {
    const store = newStore();
    const [queued] = await store.savePersonGroupFields("PG-E", { name: "A" }, baseAt({ name: 1 }, { name: "B" }));
    await assert.rejects(() => store.savePersonGroupFields("PG-E", { name: "C" }, baseAt({ name: 0 }, { name: "A" })),
        e => e.prksLocalStoreCode === "pending_elsewhere");
    assert.deepEqual((await rowsFor(store, "SET_PERSON_GROUP_FIELD")).map(r => [r.op_id, r.payload.value, r.base_revision]),
        [[queued.op_id, "A", 1]], "the other session's unsent edit is kept");
}

async function movingIntoALocalGroupWaitsForIt() {
    const store = newStore();
    const parent = await store.createPersonGroup({ name: "Top" });
    const [move] = await store.savePersonGroupFields("PG-existing",
        { parent_id: parent.entity_id }, baseAt({ parent_id: 2 }));
    assert.deepEqual(move.depends_on, [parent.op_id],
        "the server cannot put a group inside one it has never heard of");
}

async function editsFollowTheGroupsOwnCreation() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Analysts" });
    const [edit] = await store.savePersonGroupFields(created.entity_id,
        { description: "Written before it ever synchronized" }, baseAt());
    assert.deepEqual(edit.depends_on, [created.op_id]);
    const stored = (await store.listOperations()).find(r => r.op_id === created.op_id);
    assert.equal(stored.payload.description, "",
        "never folded into the creation: two decisions stay two operations");

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: true, status: 200, json: async () =>
            (body.operation === "CREATE_PERSON_GROUP" ? groupAck(body) : fieldAck(body, 1)) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ["CREATE_PERSON_GROUP", "SET_PERSON_GROUP_FIELD"],
        "the group exists on the server before anything edits it");
    assert.equal((await store.listOperations()).length, 0, "and both retire");
}

async function aRefusedCreationTakesItsEditsDownVisibly() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Analysts" });
    const [edit] = await store.savePersonGroupFields(created.entity_id,
        { description: "Never arrives" }, baseAt());

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: false, status: 409, json: async () => ({
            code: "NAME_TAKEN", group_id: body.entity_id,
            message: "A group with this name already exists." }) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ["CREATE_PERSON_GROUP"], "the edit is never attempted");

    /* A name collision is the user's to decide, not something to discard for
     * them: only the server sees every group, so this is the first they can
     * know of it -- and the description and parent they also chose would go
     * with a silent discard. */
    const creation = (await store.listOperations()).find(r => r.op_id === created.op_id);
    assert.equal(creation.status, "conflict");
    assert.equal(creation.server_result.code, "NAME_TAKEN");
    assert.equal((await store.listOperations()).find(r => r.op_id === edit.op_id).status,
        "pending", "its edit waits on a decision rather than failing on its own");

    // Discarding the creation settles everything that was waiting behind it.
    await store.resolveConflict(created.op_id, null);
    const after = (await store.listOperations()).find(r => r.op_id === edit.op_id);
    assert.equal(after.status, "conflict", "a decision, not a permanent wait");
    assert.equal(after.server_result.code, "DEPENDENCY_FAILED");

    /* And the group is gone from what the user sees: the creation was the only
     * thing that ever made it exist on this device. */
    assert.deepEqual(
        globalThis.prksEffectivePersonGroups([], await store.listOperations()), []);
}

async function aFailedCreationRefusesNewDependentsOutright() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Analysts" });
    /* Exactly the state a creation the server refused TERMINALLY is left in:
     * acknowledged, with a recorded result, and retained for whatever already
     * depends on it. */
    await store.updateOperationSyncState(created.op_id,
        { status: "acknowledged", server_result: { code: "NAME_TAKEN" } });
    await assert.rejects(
        () => store.savePersonGroupFields(created.entity_id, { name: "Retry" }, baseAt()),
        e => e.prksLocalStoreCode === "dependency_failed" && /group/i.test(e.message));
    await assert.rejects(
        () => store.setPersonGroupMember(created.entity_id, "P-A", true,
            { present: false, revision: 0 }),
        e => e.prksLocalStoreCode === "dependency_failed" && /group/i.test(e.message));
}

/* ---- membership ---- */

async function membershipIsAPairAndNotAReplacement() {
    const store = newStore();
    const absent = { present: false, revision: 0 };
    const added = await store.setPersonGroupMember("PG-1", "P-A", true, absent);
    assert.equal(added.operation, "ADD_PERSON_GROUP_MEMBER");
    assert.equal(added.base_revision, 0);
    await store.setPersonGroupMember("PG-1", "P-B", true, absent);
    assert.equal((await store.listOperations()).length, 2,
        "two people, two independent decisions -- never one replacement");

    /* Added and taken back before either was sent. Not two changes: none. */
    await store.setPersonGroupMember("PG-1", "P-A", false, absent);
    const remaining = await store.listOperations();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].payload.person_id, "P-B");

    // Removing someone who is already out of the group leaves nothing behind.
    assert.equal(await store.setPersonGroupMember("PG-1", "P-C", false, absent), null);

    // A removal from a group they ARE in carries the pair's own revision.
    const present = { present: true, revision: 3 };
    const removed = await store.setPersonGroupMember("PG-1", "P-D", false, present);
    assert.equal(removed.operation, "REMOVE_PERSON_GROUP_MEMBER");
    assert.equal(removed.base_revision, 3);
}

async function aMembershipWaitsForBothSidesToExist() {
    const store = newStore();
    const group = await store.createPersonGroup({ name: "Analysts" });
    const person = await store.createPerson({ first_name: "Ada", last_name: "Lovelace" });
    const op = await store.setPersonGroupMember(group.entity_id, person.entity_id, true,
        { present: false, revision: 0 });
    assert.deepEqual(op.depends_on.slice().sort(),
        [group.op_id, person.op_id].sort(),
        "a relationship between two things this device invented waits for both");

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        const answer = body.operation === "CREATE_PERSON" ? personAck(body)
            : body.operation === "CREATE_PERSON_GROUP" ? groupAck(body)
                : memberAck(body, 1);
        return { ok: true, status: 200, json: async () => answer };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.equal(sent[sent.length - 1], "ADD_PERSON_GROUP_MEMBER",
        "the membership is last, whatever order the two creations went in");
    assert.equal((await store.listOperations()).length, 0);
}

async function membershipComposesIntoBothSurfaces() {
    const store = newStore();
    await store.setPersonGroupMember("PG-1", "P-A", true, { present: false, revision: 0 });
    await store.setPersonGroupMember("PG-2", "P-A", false, { present: true, revision: 1 });
    const ops = await store.listOperations();

    const catalogue = [
        { id: "PG-1", name: "Analysts", parent_id: null, member_count: 0, child_count: 0 },
        { id: "PG-2", name: "Engineers", parent_id: null, member_count: 1, child_count: 0 },
    ];
    const effective = globalThis.prksEffectivePersonGroups(catalogue, ops);
    assert.equal(effective.find(g => g.id === "PG-1").member_count, 1);
    assert.equal(effective.find(g => g.id === "PG-2").member_count, 0);
    assert.equal(catalogue[0].member_count, 0,
        "the acknowledged catalogue is never written through");

    const detail = globalThis.prksEffectivePersonGroupDetail(
        { id: "PG-1", name: "Analysts", members: [] }, ops,
        [{ id: "P-A", first_name: "Ada", last_name: "Lovelace" }]);
    assert.deepEqual(detail.members.map(m => m.id), ["P-A"]);
    assert.equal(detail.member_count, 1);

    const person = globalThis.prksEffectivePersonGroupChips(
        { id: "P-A", groups: [{ id: "PG-2", name: "Engineers" }] }, ops, effective);
    assert.deepEqual(person.groups.map(g => g.id), ["PG-1"],
        "joined one group and left the other, on the Person's own page");
    assert.equal(person.groups[0].name, "Analysts",
        "named from the effective catalogue, so a group created here is not a blank chip");
}

async function aPendingRenameReachesTheChipsThatCarryTheName() {
    const store = newStore();
    await store.savePersonGroupFields("PG-1", { name: "Engineers" },
        baseAt({ name: 2 }, { name: "Analysts" }));
    const ops = await store.listOperations();

    /* A chip carries the group's NAME, and the Person's page is one of the
     * places a renamed group is read. Membership did not change, so an overlay
     * that only tracked membership would leave the old name on screen until
     * the rename happened to reach the server. */
    const person = globalThis.prksEffectivePersonGroupChips(
        { id: "P-A", groups: [{ id: "PG-1", name: "Analysts" }] }, ops, []);
    assert.deepEqual(person.groups, [{ id: "PG-1", name: "Engineers" }]);
    const rows = globalThis.prksEffectivePersonGroupChipRows(
        [{ id: "P-A", groups: [{ id: "PG-1", name: "Analysts" }] },
            { id: "P-B", groups: [] }], ops, []);
    assert.equal(rows[0].groups[0].name, "Engineers");
    assert.deepEqual(rows[1].groups, [], "and a Person in no group is untouched");
}

/* ---- deletion ---- */

async function deletingCancelsWhatWasNeverSent() {
    const store = newStore();
    await store.savePersonGroupFields("PG-1", { name: "Renamed" }, baseAt({ name: 1 }));
    await store.setPersonGroupMember("PG-1", "P-A", true, { present: false, revision: 0 });
    const removal = await store.deletePersonGroup("PG-1");
    assert.equal(removal.operation, "DELETE_PERSON_GROUP");
    assert.equal(removal.base_revision, null,
        "destruction addresses an identity, not a value");
    const rows = await store.listOperations();
    assert.equal(rows.length, 1,
        "a rename the server would immediately undo is not worth sending");
    assert.deepEqual(removal.depends_on, []);

    /* And nothing else may be enqueued against it: the only outcome would be
     * ENTITY_NOT_FOUND -- born unsendable. */
    await assert.rejects(
        () => store.savePersonGroupFields("PG-1", { name: "Too late" }, baseAt({ name: 1 })),
        e => e.prksLocalStoreCode === "entity_deleted");
    await assert.rejects(
        () => store.setPersonGroupMember("PG-1", "P-B", true, { present: false, revision: 0 }),
        e => e.prksLocalStoreCode === "entity_deleted");
    // Deleting twice is one decision.
    assert.equal((await store.deletePersonGroup("PG-1")).op_id, removal.op_id);
}

async function deletingAGroupCreatedHereFoldsItAwayEntirely() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Mistake" });
    await store.savePersonGroupFields(created.entity_id, { description: "Typo" }, baseAt());
    assert.equal(await store.deletePersonGroup(created.entity_id), null);
    assert.deepEqual(await store.listOperations(), [],
        "nothing about this group ever reaches the server");
}

async function aSentOperationIsWaitedForRatherThanRewritten() {
    const store = newStore();
    const [rename] = await store.savePersonGroupFields("PG-1", { name: "Renamed" },
        baseAt({ name: 1 }));
    await store.updateOperationSyncState(rename.op_id, { status: "syncing" });
    const removal = await store.deletePersonGroup("PG-1");
    assert.deepEqual(removal.depends_on, [rename.op_id],
        "an envelope that may be on the wire stays immutable; the delete queues behind it");
}

async function aPendingDeletionIsATombstoneNotADestruction() {
    const store = newStore();
    await store.deletePersonGroup("PG-MIDDLE");
    const ops = await store.listOperations();
    const catalogue = [
        { id: "PG-TOP", name: "Top", parent_id: null, member_count: 0, child_count: 1 },
        { id: "PG-MIDDLE", name: "Middle", parent_id: "PG-TOP", member_count: 0, child_count: 1 },
        { id: "PG-LEAF", name: "Leaf", parent_id: "PG-MIDDLE", member_count: 0, child_count: 0 },
    ];
    const effective = globalThis.prksEffectivePersonGroups(catalogue, ops);
    assert.deepEqual(effective.map(g => g.id).sort(), ["PG-LEAF", "PG-TOP"]);
    assert.equal(effective.find(g => g.id === "PG-LEAF").parent_id, "PG-TOP",
        "children are reparented exactly as the canonical delete does, not orphaned");
    assert.equal(catalogue.length, 3,
        "and nothing is destroyed: a refusal restores the group by doing nothing");
    const person = globalThis.prksEffectivePersonGroupChips(
        { id: "P-A", groups: [{ id: "PG-MIDDLE", name: "Middle" }] }, ops, effective);
    assert.deepEqual(person.groups, [], "the chip goes with it");
}

/* ---- deleting a Person ---- */

async function deletingAPersonCancelsWhatWasNeverSent() {
    const store = newStore();
    await store.savePersonMetadataFields("P-1", { about: "Edited" },
        Object.fromEntries(globalThis.PRKS_PERSON_METADATA_FIELDS.map(
            name => [name, { value: "", revision: 0 }])));
    await store.setPersonGroupMember("PG-1", "P-1", true, { present: false, revision: 0 });
    const removal = await store.deletePerson("P-1");
    assert.equal(removal.operation, "DELETE_PERSON");
    assert.equal(removal.base_revision, null,
        "destruction addresses an identity, not a value");
    assert.equal((await store.listOperations()).length, 1,
        "an edit the deletion would immediately undo is not worth sending");
    assert.deepEqual(removal.depends_on, []);

    /* And nothing else may be enqueued against them: every later operation
     * naming this Person could only be refused. */
    await assert.rejects(
        () => store.setPersonGroupMember("PG-2", "P-1", true, { present: false, revision: 0 }),
        e => e.prksLocalStoreCode === "entity_deleted");
    assert.equal((await store.deletePerson("P-1")).op_id, removal.op_id,
        "deleting twice is one decision");
}

async function deletingAPersonCreatedHereFoldsThemAway() {
    const store = newStore();
    const created = await store.createPerson({ first_name: "Jane", last_name: "Doe" });
    await store.setPersonGroupMember("PG-1", created.entity_id, true,
        { present: false, revision: 0 });
    assert.equal(await store.deletePerson(created.entity_id), null);
    assert.deepEqual(await store.listOperations(), [],
        "nothing about this person ever reaches the server");
}

async function aSentLinkIsWaitedForRatherThanRewritten() {
    const store = newStore();
    const link = await store.saveWorkPersonRole("W-1",
        { person_id: "P-1", role_type: "Author", state: "Credited" },
        { state: null, revision: 0 });
    await store.updateOperationSyncState(link.op_id, { status: "syncing" });
    const removal = await store.deletePerson("P-1");
    assert.deepEqual(removal.depends_on, [link.op_id],
        "an envelope that may be on the wire stays immutable; the delete queues behind it");
    /* And the server will then refuse the deletion, because the link landed --
     * which is the honest outcome rather than a silent cascade. */
    assert.equal(removal.entity_type, "person");
}

async function aPendingDeletionHidesThePersonEverywhere() {
    const store = newStore();
    await store.deletePerson("P-1");
    const ops = await store.listOperations();
    const people = [{ id: "P-1", first_name: "Ada", last_name: "Lovelace" },
        { id: "P-2", first_name: "Grace", last_name: "Hopper" }];
    const effective = globalThis.prksEffectivePeople(people, ops);
    assert.deepEqual(effective.map(p => p.id), ["P-2"]);
    assert.equal(people.length, 2,
        "nothing is destroyed: a refusal restores them by doing nothing");

    const plato = { id: "P-3", first_name: "Plato", last_name: "" };
    const quine = { id: "P-4", first_name: "Ana", last_name: "Quine" };
    assert.deepEqual(globalThis.prksEffectivePeople([quine, plato, people[1]], ops).map(p => p.id),
        ["P-2", "P-3", "P-4"], "a Person with one name stands under it");

    /* Including the Group page, which is one of the places a Person is read --
     * a tombstone that held only on the People index would leave them visible
     * on exactly the page that names their memberships. */
    const detail = globalThis.prksEffectivePersonGroupDetail(
        { id: "PG-1", name: "Analysts", members: people.slice() }, ops, people);
    assert.deepEqual(detail.members.map(m => m.id), ["P-2"]);
    assert.equal(detail.member_count, 1);
}

/* ---- bases ---- */

async function theBaseIsAcknowledgedAndNeverGuessed() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Analysts", description: "Engine" });
    const ops = await store.listOperations();
    const base = await globalThis.prksAcknowledgedPersonGroupBase(created.entity_id, ops);
    assert.equal(base.name.value, "Analysts", "the construction payload IS the base");
    assert.equal(base.name.revision, 0, "at revision 0 -- known, not assumed");

    const draft = { name: "Analysts", description: "Engine", parent_id: "" };
    const pinned = await globalThis.prksPinPersonGroupEditBase(created.entity_id, draft, ops);
    const core = globalThis.prksSyncReconcile;
    assert.deepEqual(core.pinnedEdits(draft, draft, pinned).changes, {},
        "reopening the form and saving changes nothing");
    assert.deepEqual(core.pinnedEdits(draft, Object.assign({}, draft, { name: "Engineers" }), pinned),
        { changes: { name: "Engineers" }, base: pinned, unknown: [] }, "only what was typed");

    /* A group the server has never heard of and this device did not create is
     * UNKNOWN, not empty: guessing revision 0 would overwrite whatever another
     * device wrote. */
    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "unavailable" });
    assert.equal(await globalThis.prksAcknowledgedPersonGroupBase("PG-UNKNOWN", ops), null);
}

async function anOlderSessionCannotCommitAMembershipDuringTheRead() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    runtimeForStore(store);
    const absent = { present: false, revision: 0 };
    const seeded = await store.setPersonGroupMember("PG-1", "P-A", true, absent);
    assert.equal(seeded.operation, "ADD_PERSON_GROUP_MEMBER");
    const before = operationFingerprint(await store.listOperations());
    const session = { owned: true };
    loseOwnershipOnNextOperationsRead(idb, session);
    const removed = await globalThis.prksSetPersonGroupMemberDurably(
        "PG-1", "P-A", false, absent, () => session.owned);
    assert.equal(removed, null);
    assert.equal(session.owned, false, "ownership changed during the awaited read");
    assert.equal(operationFingerprint(await store.listOperations()), before,
        "the older session did not delete the membership operation");

    const insertSession = { owned: true };
    loseOwnershipOnNextOperationsRead(idb, insertSession);
    const added = await globalThis.prksSetPersonGroupMemberDurably(
        "PG-1", "P-B", true, absent, () => insertSession.owned);
    assert.equal(added, null);
    assert.equal(
        (await store.listOperations()).some(r => r.payload && r.payload.person_id === "P-B"),
        false, "the older session did not insert a membership");

    const cachedGroupState = async (kind, id) => {
        if (kind !== "person-group-state") return { value: null, source: "unavailable" };
        return {
            value: {
                group_id: id,
                fields: {
                    name: { revision: 0 },
                    description: { revision: 0 },
                    parent_id: { revision: 0 },
                },
                members: [],
            },
            source: "cache",
        };
    };
    let storeCalls = 0;
    const inner = store.setPersonGroupMember.bind(store);
    store.setPersonGroupMember = function () {
        storeCalls += 1;
        return inner.apply(store, arguments);
    };
    const early = { owned: true };
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        early.owned = false;
        return cachedGroupState(kind, id);
    };
    const observed = await globalThis.prksAcknowledgedPersonGroupMembership(
        "PG-9", "P-D", [], () => early.owned);
    assert.equal(observed && observed.prksOwnershipLost, true);
    const earlyResult = await globalThis.prksSetPersonGroupMemberDurably(
        "PG-9", "P-D", true, absent, () => early.owned);
    assert.equal(earlyResult, null);
    assert.equal(storeCalls, 0, "a read that drops ownership does not start the mutation");
    store.setPersonGroupMember = inner;

    const kept = await store.setPersonGroupMember("PG-1", "P-E", true, absent);
    assert.equal(kept.operation, "ADD_PERSON_GROUP_MEMBER",
        "omitting the predicate still records a membership");
}

async function anOlderSessionCannotCommitAHalfAppliedMembershipReplacement() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    runtimeForStore(store);
    const seeded = await store.setPersonGroupMember("PG-1", "P-A", true,
        { present: false, revision: 0 });
    assert.equal(seeded.operation, "ADD_PERSON_GROUP_MEMBER");
    const before = operationFingerprint(await store.listOperations());
    const duringDelete = { owned: true };
    loseOwnershipOnNextOperationsDelete(idb, duringDelete);
    const removed = await globalThis.prksSetPersonGroupMemberDurably(
        "PG-1", "P-A", false, { present: true, revision: 4 }, () => duringDelete.owned);
    assert.equal(removed, null);
    assert.equal(duringDelete.owned, false, "ownership changed during the delete");
    let after = await store.listOperations();
    assert.equal(operationFingerprint(after), before,
        "aborting during the delete leaves the queued membership");
    assert.equal(after.some(r => r.operation === "REMOVE_PERSON_GROUP_MEMBER"), false);
    assert.equal(after.find(r => r.payload && r.payload.person_id === "P-A").operation,
        "ADD_PERSON_GROUP_MEMBER");

    const duringInsert = { owned: true };
    loseOwnershipOnNextOperationsPut(idb, duringInsert);
    const replaced = await globalThis.prksSetPersonGroupMemberDurably(
        "PG-1", "P-A", false, { present: true, revision: 4 }, () => duringInsert.owned);
    assert.equal(replaced, null);
    assert.equal(duringInsert.owned, false, "ownership changed during the insert");
    after = await store.listOperations();
    assert.equal(operationFingerprint(after), before,
        "aborting during the insert leaves the queued membership");
    assert.equal(after.some(r => r.operation === "REMOVE_PERSON_GROUP_MEMBER"), false);
    assert.equal(after.find(r => r.payload && r.payload.person_id === "P-A").operation,
        "ADD_PERSON_GROUP_MEMBER");
}

async function aCommittedMembershipWriteStillNotifiesAfterTheEditorMovesOn() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    const runtime = runtimeForStore(store);
    await store.listOperations();
    const session = { owned: true };
    loseOwnershipWhenWriteCommits(idb, session);
    const op = await globalThis.prksSetPersonGroupMemberDurably(
        "PG-1", "P-A", true, { present: false, revision: 0 }, () => session.owned);
    assert.equal(session.owned, false, "ownership ended as the commit was delivered");
    assert.equal(op && op.operation, "ADD_PERSON_GROUP_MEMBER");
    assert.equal(
        (await store.listOperations()).some(r => r.operation === "ADD_PERSON_GROUP_MEMBER"),
        true);
    assert.ok(runtime.notifications() >= 1, "a committed membership still notifies sync");
}

async function anOlderSessionCannotCommitAGroupFieldDuringTheRead() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    runtimeForStore(store);
    const base = baseAt({ name: 1 }, { name: "Analysts", description: "Engine" });
    const seeded = await store.savePersonGroupFields("PG-1", { name: "Engineers" }, base);
    assert.equal(seeded[0].operation, "SET_PERSON_GROUP_FIELD");
    const before = operationFingerprint(await store.listOperations());
    const session = { owned: true };
    loseOwnershipOnNextOperationsRead(idb, session);
    const written = await globalThis.prksSavePersonGroupFieldsDurably(
        "PG-1", { name: "Mathematicians" }, base, () => session.owned);
    assert.deepEqual(written, []);
    assert.equal(session.owned, false, "ownership changed during the awaited field read");
    assert.equal(operationFingerprint(await store.listOperations()), before,
        "the older session did not replace the field operation");

    const omitted = await store.savePersonGroupFields("PG-1", { description: "Still" }, base);
    assert.equal(omitted[0].payload.field, "description",
        "omitting the predicate still records a field edit");
}

async function anOlderSessionCannotCommitAHalfAppliedGroupFieldReplacement() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    runtimeForStore(store);
    const base = baseAt({ name: 1 }, { name: "Analysts" });
    await store.savePersonGroupFields("PG-1", { name: "Engineers" }, base);
    const shown = await reopenedOn(store, base, "name");
    const before = operationFingerprint(await store.listOperations());
    const duringDelete = { owned: true };
    loseOwnershipOnNextOperationsDelete(idb, duringDelete);
    const removed = await globalThis.prksSavePersonGroupFieldsDurably(
        "PG-1", { name: "Mathematicians" }, shown, () => duringDelete.owned);
    assert.deepEqual(removed, []);
    assert.equal(duringDelete.owned, false, "ownership changed during the field delete");
    let after = await store.listOperations();
    assert.equal(operationFingerprint(after), before,
        "aborting during the delete leaves the queued field edit");
    assert.equal(after.find(r => r.payload && r.payload.field === "name").payload.value, "Engineers");

    const duringInsert = { owned: true };
    loseOwnershipOnNextOperationsPut(idb, duringInsert);
    const replaced = await globalThis.prksSavePersonGroupFieldsDurably(
        "PG-1", { name: "Mathematicians" }, shown, () => duringInsert.owned);
    assert.deepEqual(replaced, []);
    assert.equal(duringInsert.owned, false, "ownership changed during the field insert");
    after = await store.listOperations();
    assert.equal(operationFingerprint(after), before,
        "aborting during the insert leaves the queued field edit");
    assert.equal(after.find(r => r.payload && r.payload.field === "name").payload.value, "Engineers");
    assert.equal(after.some(r => r.payload && r.payload.value === "Mathematicians"), false);
}

async function aCommittedGroupFieldWriteStillNotifiesAfterTheEditorMovesOn() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    const runtime = runtimeForStore(store);
    await store.listOperations();
    const session = { owned: true };
    loseOwnershipWhenWriteCommits(idb, session);
    const base = baseAt({ name: 1 }, { name: "Analysts" });
    const written = await globalThis.prksSavePersonGroupFieldsDurably(
        "PG-1", { name: "Engineers" }, base, () => session.owned);
    assert.equal(session.owned, false, "ownership ended as the field commit was delivered");
    assert.equal(written[0] && written[0].operation, "SET_PERSON_GROUP_FIELD");
    assert.equal(
        (await store.listOperations()).some(r => r.operation === "SET_PERSON_GROUP_FIELD"),
        true);
    assert.ok(runtime.notifications() >= 1, "a committed field edit still notifies sync");
}

/* The edit-session pin `openPersonGroupEdit` stores: revisions read at Edit. */
function pinFor(groupId, session, shown, base) {
    const fields = { name: shown.name, description: shown.description, parent_id: shown.parent_id };
    return { groupId, session, base: Promise.resolve(globalThis.prksSyncReconcile.pinEditBase(fields, base)) };
}

async function aStaleGroupEditDoesNotCreateATypedParent() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    const runtime = runtimeForStore(store);
    await store.listOperations();
    const previous = {
        alert: globalThis.prksAlertMessage,
        ops: globalThis.prksDurableOperationsOrNone,
        base: globalThis.prksAcknowledgedPersonGroupBase,
        catalogue: globalThis.prksEffectivePersonGroupCatalogue,
    };
    const alerts = [];
    const base = baseAt(
        { name: 1, description: 1, parent_id: 1 },
        { name: "Group A", description: "Kept", parent_id: "" });
    const shown = { name: "Group A", description: "Kept", parent_id: "", parent_name: "" };
    globalThis.prksAlertMessage = async (message) => { alerts.push(String(message || "")); };
    globalThis.prksDurableOperationsOrNone = async () => [];
    globalThis.prksAcknowledgedPersonGroupBase = async () => base;

    function editingContext() {
        return {
            destroyed: false,
            ui: { personGroupEditing: true, personGroupEditSession: 4,
                personGroupEditPin: pinFor("PG-A", 4, shown, base) },
            lastResolvedRoute: { name: "person-group-detail", params: { groupId: "PG-A" } },
            getEntity: () => ({ id: "PG-A", name: "Group A" }),
        };
    }
    function draft(parentName) {
        return { name: "Group A", description: "Kept", parent_id: "", parent_name: parentName };
    }
    function parentCreates(name) {
        return store.listOperations().then(rows => rows.filter(row =>
            row.operation === "CREATE_PERSON_GROUP" && row.payload && row.payload.name === name));
    }
    function fieldWrites() {
        return store.listOperations().then(rows => rows.filter(row =>
            row.operation === "SET_PERSON_GROUP_FIELD" && row.entity_id === "PG-A"));
    }

    try {
        const duringCatalogue = editingContext();
        let releaseCatalogue;
        globalThis.prksEffectivePersonGroupCatalogue = () => new Promise((resolve) => {
            releaseCatalogue = () => {
                duringCatalogue.ui.personGroupEditing = false;
                resolve([]);
            };
        });
        const catalogueSave = globalThis.savePersonGroupEditor(
            duringCatalogue, "PG-A", draft("Catalogue Parent"), shown,
            duringCatalogue.ui.personGroupEditSession);
        await settle();
        releaseCatalogue();
        const catalogueResult = await catalogueSave;
        assert.equal(catalogueResult && catalogueResult.quiet, true,
            "a catalogue that outlives the editor stays quiet");
        assert.deepEqual(await parentCreates("Catalogue Parent"), [],
            "losing the session during the catalogue does not create a parent");
        assert.deepEqual(await fieldWrites(), [],
            "losing the session during the catalogue does not write Group A");

        globalThis.prksEffectivePersonGroupCatalogue = async () => [];
        const duringCreate = editingContext();
        const gate = {
            set owned(value) {
                if (value === false) duringCreate.ui.personGroupEditing = false;
            },
        };
        loseOwnershipOnNextOperationsPut(idb, gate);
        const beforeNotify = runtime.notifications();
        const createResult = await globalThis.savePersonGroupEditor(
            duringCreate, "PG-A", draft("Idb Parent"), shown,
            duringCreate.ui.personGroupEditSession);
        assert.equal(createResult && createResult.quiet, true,
            "a parent create that loses the editor stays quiet");
        assert.equal(duringCreate.ui.personGroupEditing, false,
            "ownership changed during the parent create");
        assert.deepEqual(await parentCreates("Idb Parent"), [],
            "aborting the parent create leaves no CREATE_PERSON_GROUP");
        assert.deepEqual(await fieldWrites(), [],
            "aborting the parent create leaves no field write for Group A");
        assert.equal(runtime.notifications(), beforeNotify,
            "a rolled-back parent create does not notify sync");
        assert.deepEqual(alerts, [], "a stale parent create does not alert");

        const owned = editingContext();
        const saved = await globalThis.savePersonGroupEditor(
            owned, "PG-A", draft("Owned Parent"), shown, owned.ui.personGroupEditSession);
        assert.equal(saved && saved.ok, true, "an edit that still owns the session saves");
        const created = await parentCreates("Owned Parent");
        assert.equal(created.length, 1, "a live session still creates the typed parent");
        const fields = await fieldWrites();
        assert.equal(fields.length, 1, "a live session still writes Group A's parent");
        assert.equal(fields[0].payload.value, created[0].entity_id);
        assert.deepEqual(fields[0].depends_on, [created[0].op_id],
            "the reparent waits for the parent created in the same save");
    } finally {
        globalThis.prksAlertMessage = previous.alert;
        globalThis.prksDurableOperationsOrNone = previous.ops;
        globalThis.prksAcknowledgedPersonGroupBase = previous.base;
        globalThis.prksEffectivePersonGroupCatalogue = previous.catalogue;
    }
}

/* #783: two tabs open Edit at revision 0. Tab A saves; tab B's later Save is
 * still measured against revision 0, so the server sees a conflict instead of
 * B silently replacing A's description. */
/* Resolves once `ready()` holds; fails instead of waiting forever. */
async function until(ready) {
    for (let turn = 0; turn < 500; turn += 1) {
        if (ready()) return;
        await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error("condition not reached");
}

/* Revisions from the server with values from the cache are two snapshots:
 * a newer revision would vouch for older text, so no base is formed. */
async function serverRevisionsNeverPairWithCachedValues() {
    const previous = {
        read: globalThis.prksOfflineReadEntity,
        peek: globalThis.prksOfflinePeekEntity,
        merge: globalThis.prksOfflineCacheEditBase,
    };
    const held = new Map();
    globalThis.prksOfflinePeekEntity = async (kind, id) => held.get(kind + ":" + id) || null;
    globalThis.prksOfflineCacheEditBase = editBaseCache(held).prksOfflineCacheEditBase;
    const sources = { state: "server", record: "cache" };
    const server = { revision: 1, description: "B" };
    const cachedRecord = { description: "A" };
    const recordOptions = [];
    globalThis.prksOfflineReadEntity = async (kind, id, _path, options) => {
        if (kind !== "person-group-state") recordOptions.push(options || {});
        if (kind === "person-group-state") {
            const fields = {};
            globalThis.PRKS_PERSON_GROUP_FIELDS.forEach((name) => { fields[name] = { revision: server.revision }; });
            return { value: { group_id: id, fields, members: [] }, source: sources.state };
        }
        const description = sources.record === "server" ? server.description : cachedRecord.description;
        return { value: { id, name: "Old", description, parent: null }, source: sources.record };
    };
    try {
        assert.equal(await globalThis.prksAcknowledgedPersonGroupBase("PG-S", []), null,
            "server revisions never pair with cached values");
        assert.equal(held.size, 0, "and that refused pair is not kept");
        sources.state = "cache";
        assert.equal(await globalThis.prksAcknowledgedPersonGroupBase("PG-S", []), null,
            "offline, cached revisions beside a cached record form no base either");

        sources.state = "server"; sources.record = "server";
        recordOptions.length = 0;
        assert.equal((await globalThis.prksAcknowledgedPersonGroupBase("PG-S", [])).description.value, "B",
            "values read from the server after the revisions are one base");
        assert.equal(recordOptions[0].requestPolicy && recordOptions[0].requestPolicy.dedupe, false,
            "the record read never joins a flight older than the revisions");

        /* #1454 review: another device writes C at revision 2. Edit online
         * reaches the server for the revisions but not for the record, and is
         * refused. The offline retry uses the pair last read together (B at
         * revision 1), never revision 2 beside a cached record. */
        server.revision = 2; server.description = "C";
        sources.record = "cache"; cachedRecord.description = "B";
        assert.equal(await globalThis.prksAcknowledgedPersonGroupBase("PG-S", []), null);
        sources.state = "cache";
        const offline = await globalThis.prksAcknowledgedPersonGroupBase("PG-S", []);
        assert.deepEqual(offline.description, { value: "B", revision: 1 },
            "offline, the base is the pair read together, so a Save conflicts instead of replacing C");

        /* A sync-state refresh for membership leaves that pair editable. */
        cachedRecord.description = "stale";
        assert.deepEqual((await globalThis.prksAcknowledgedPersonGroupBase("PG-S", [])).description,
            { value: "B", revision: 1 }, "a newer cached state or record does not change the pair");

        /* Another device writes while the record is read: the values are past the revisions. */
        sources.state = "server"; sources.record = "server";
        const reader = globalThis.prksOfflineReadEntity;
        globalThis.prksOfflineReadEntity = async (kind, id, path, options) => {
            if (kind !== "person-group-state") { server.revision += 1; server.description = "E"; }
            return reader(kind, id, path, options);
        };
        const raced = await globalThis.prksAcknowledgedPersonGroupBase("PG-S", []);
        globalThis.prksOfflineReadEntity = reader;
        assert(Object.values(raced).every(entry => entry === null), "values read across a revision change form no base");
        assert.deepEqual(held.get("person-group-edit-base:PG-S").fields.description, { value: "B", revision: 1 },
            "and that pair is not kept");
        server.revision = 2; server.description = "C";

        /* Another tab commits its ACK after this read and before this tab's write. */
        const merge = globalThis.prksOfflineCacheEditBase;
        globalThis.prksOfflineCacheEditBase = async (kind, id, read) => {
            const theirs = held.get(kind + ":" + id);
            held.set(kind + ":" + id, { ...theirs, fields: { ...theirs.fields, description: { value: "D", revision: 3 } } });
            return merge(kind, id, read);
        };
        await globalThis.prksAcknowledgedPersonGroupBase("PG-S", []);
        globalThis.prksOfflineCacheEditBase = merge;
        assert.deepEqual(held.get("person-group-edit-base:PG-S").fields.description, { value: "D", revision: 3 },
            "a delayed write merges against the pair another tab committed");
    } finally {
        globalThis.prksOfflineReadEntity = previous.read;
        globalThis.prksOfflinePeekEntity = previous.peek;
        globalThis.prksOfflineCacheEditBase = previous.merge;
    }
}

/* A pin read that failed must not strand the edit session: a Save pins again
 * against the values the form showed and uses that pin. */
async function aFailedPinIsTakenAgainOnTheNextSave() {
    const store = newStore();
    runtimeForStore(store);
    const previous = {
        alert: globalThis.prksAlertMessage,
        ops: globalThis.prksDurableOperationsOrNone,
        read: globalThis.prksOfflineReadEntity,
    };
    const alerts = [];
    const current = baseAt({ name: 2, description: 0, parent_id: 0 }, { name: "Group R", description: "" });
    let failing = true;
    globalThis.prksAlertMessage = async (message) => { alerts.push(String(message || "")); };
    globalThis.prksDurableOperationsOrNone = async () => store.listOperations();
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        if (failing) throw new Error("stub failure");
        if (kind === "person-group-state") {
            const fields = {};
            Object.keys(current).forEach((name) => { fields[name] = { revision: current[name].revision }; });
            return { value: { group_id: id, fields, members: [] }, source: "server" };
        }
        const row = { id };
        Object.keys(current).forEach((name) => { row[name] = current[name].value; });
        return { value: row, source: "server" };
    };
    const r = {
        tabId: "tab-r", destroyed: false,
        ui: { personGroupEditing: false, personGroupEditSession: 0 },
        lastResolvedRoute: { name: "person-group-detail", params: { groupId: "PG-R" } },
        getEntity: () => ({ id: "PG-R", name: "Group R", description: "", parent: null }),
    };
    const next = { name: "Group R renamed", description: "", parent_id: "", parent_name: "" };
    try {
        globalThis.openPersonGroupEdit(r);
        assert.equal(await r.ui.personGroupEditPin.base, null, "the pin read failed");
        const shown = r.ui.personGroupFieldBaseline;
        /* Still unreadable: the Save pins again, fails again and is refused. */
        failing = true;
        const refused = await globalThis.savePersonGroupEditor(r, "PG-R", next, shown, r.ui.personGroupEditSession);
        assert.equal(refused && refused.ok, false, "a Save that cannot pin is refused");
        assert.match(refused.message, /cannot be edited offline yet/);
        assert.equal(refused.kind, "error", "shown inline as an error");
        assert.deepEqual(alerts, [], "with no modal");
        /* Readable now (from the cache after a disconnect, say): the same
         * Save pins again against what the form showed and goes through. */
        failing = false;
        alerts.length = 0;
        const saved = await globalThis.savePersonGroupEditor(r, "PG-R", next, shown, r.ui.personGroupEditSession);
        assert.equal(saved && saved.ok, true, "the Save uses the pin taken again");
        assert.deepEqual(alerts, [], "with no refusal first");
        const rows = (await store.listOperations())
            .filter(row => row.operation === "SET_PERSON_GROUP_FIELD" && row.entity_id === "PG-R");
        assert.equal(rows.length, 1);
        assert.equal(rows[0].base_revision, 2);
    } finally {
        globalThis.prksAlertMessage = previous.alert;
        globalThis.prksDurableOperationsOrNone = previous.ops;
        globalThis.prksOfflineReadEntity = previous.read;
    }
}

/* #783: PRKS answers that the group is gone. The Save says it was deleted,
 * not that it cannot be edited offline, and queues nothing. */
async function aGroupDeletedElsewhereSaysSo() {
    const store = newStore();
    runtimeForStore(store);
    const previous = {
        alert: globalThis.prksAlertMessage,
        ops: globalThis.prksDurableOperationsOrNone,
        read: globalThis.prksOfflineReadEntity,
    };
    const alerts = [];
    let gone = "state";
    globalThis.prksAlertMessage = async (message) => { alerts.push(String(message || "")); };
    globalThis.prksDurableOperationsOrNone = async () => store.listOperations();
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        if (kind === "person-group-state") {
            if (gone === "state") return { value: null, source: "server", cachedAt: null };
            const fields = {};
            globalThis.PRKS_PERSON_GROUP_FIELDS.forEach((name) => { fields[name] = { revision: 1 }; });
            return { value: { group_id: id, fields, members: [] }, source: "server" };
        }
        if (gone === "record") return { value: null, source: "server", cachedAt: null };
        return { value: { id, name: "Group D", description: "", parent: null }, source: "server" };
    };
    const d = {
        tabId: "tab-d", destroyed: false,
        ui: { personGroupEditing: false, personGroupEditSession: 0 },
        lastResolvedRoute: { name: "person-group-detail", params: { groupId: "PG-D" } },
        getEntity: () => ({ id: "PG-D", name: "Group D", description: "", parent: null }),
    };
    const next = { name: "Group D renamed", description: "", parent_id: "", parent_name: "" };
    try {
        for (const where of ["state", "record"]) {
            gone = where;
            alerts.length = 0;
            globalThis.closePersonGroupEdit(d);
            globalThis.openPersonGroupEdit(d);
            const shown = d.ui.personGroupFieldBaseline;
            const refused = await globalThis.savePersonGroupEditor(d, "PG-D", next, shown, d.ui.personGroupEditSession);
            assert.equal(refused && refused.ok, false, where + ": the Save is refused");
            assert.match(refused.message, /was deleted/, where + ": it says the group was deleted");
            assert.doesNotMatch(refused.message, /offline/, where + ": not that it is offline");
            assert.equal(refused.kind, "conflict", where + ": shown inline as a conflict");
            assert.deepEqual(alerts, [], where + ": with no modal");
            assert.deepEqual(await store.listOperations(), [], where + ": nothing is queued");
        }
    } finally {
        globalThis.prksAlertMessage = previous.alert;
        globalThis.prksDurableOperationsOrNone = previous.ops;
        globalThis.prksOfflineReadEntity = previous.read;
    }
}

/* #894: tab Y opened Edit before tab X queued a rename. Y's Save is refused.
 * Cancel and an immediate Edit wait for the local reread, then open on X's
 * queued name, with no server. */
async function aRefusedSaveReopensOnTheOtherTabsEdit() {
    const store = newStore();
    runtimeForStore(store);
    const previous = {
        alert: globalThis.prksAlertMessage,
        ops: globalThis.prksDurableOperationsOrNone,
        read: globalThis.prksOfflineReadEntity,
        record: globalThis.prksPersonGroupRecordFor,
    };
    const alerts = [];
    globalThis.prksAlertMessage = async (message) => { alerts.push(String(message || "")); };
    globalThis.prksDurableOperationsOrNone = async () => store.listOperations();
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        if (kind === "person-group-state") {
            const fields = {};
            globalThis.PRKS_PERSON_GROUP_FIELDS.forEach((name) => { fields[name] = { revision: 1 }; });
            return { value: { group_id: id, fields, members: [] }, source: "server" };
        }
        return { value: { id, name: "Group O", description: "", parent: null }, source: "server" };
    };
    const tab = (tabId) => {
        let entity = { id: "PG-O", name: "Group O", description: "", parent: null };
        return {
            tabId, destroyed: false, generation: 1,
            ui: { personGroupEditing: false, personGroupEditSession: 0 },
            lastResolvedRoute: { name: "person-group-detail", params: { groupId: "PG-O" } },
            getEntity: () => entity,
            setEntity: (_kind, value) => { entity = value; },
        };
    };
    const x = tab("tab-x");
    const y = tab("tab-y");
    const rename = name => ({ name, description: "", parent_id: "", parent_name: "" });
    try {
        globalThis.openPersonGroupEdit(y);
        await y.ui.personGroupEditPin.base;
        globalThis.openPersonGroupEdit(x);
        const saved = await globalThis.savePersonGroupEditor(x, "PG-O", rename("From X"),
            x.ui.personGroupFieldBaseline, x.ui.personGroupEditSession);
        assert.equal(saved && saved.ok, true, "tab X queues its rename");
        const refused = await globalThis.savePersonGroupEditor(y, "PG-O", rename("From Y"),
            y.ui.personGroupFieldBaseline, y.ui.personGroupEditSession);
        assert.equal(refused && refused.ok, false, "tab Y's Save is refused");
        assert.match(refused.message, /unsent change/, "and says another tab has an unsent change");
        assert.equal(refused.kind, "conflict", "shown inline as a conflict");
        assert.equal(y.ui.personGroupStale, undefined, "the refusal needs no server reread");
        assert.deepEqual((await rowsFor(store, "SET_PERSON_GROUP_FIELD")).map(r => r.payload.value), ["From X"]);

        globalThis.prksOfflineReadEntity = async () => { throw new Error("offline"); };
        let release;
        const held = new Promise((resolve) => { release = resolve; });
        let reads = 0;
        globalThis.prksPersonGroupRecordFor = async (id) => {
            reads += 1;
            await held;
            return globalThis.prksEffectivePersonGroupDetail(
                { id, name: "Group O", description: "", parent: null, members: [] },
                await store.listOperations(), []);
        };
        globalThis.closePersonGroupEdit(y);
        globalThis.openPersonGroupEdit(y);
        assert.equal(y.ui.personGroupEditing, false, "Edit waits while the local reread is held");
        release();
        await settle();
        assert.equal(reads, 1, "Cancel and Edit share one local reread");
        assert.equal(y.getEntity().name, "From X", "Cancel shows the queued name offline");
        assert.equal(y.ui.personGroupEditing, true, "Edit opens after the reread paints");
        assert.equal(y.ui.personGroupFieldBaseline.name, "From X", "on the other tab's edit");
        assert.equal(y.ui.personGroupStale, undefined, "and no server reread is asked for");
    } finally {
        globalThis.prksAlertMessage = previous.alert;
        globalThis.prksDurableOperationsOrNone = previous.ops;
        globalThis.prksOfflineReadEntity = previous.read;
        globalThis.prksPersonGroupRecordFor = previous.record;
    }
}

async function aSaveUsesTheRevisionsPinnedWhenEditOpened() {
    const store = newStore();
    runtimeForStore(store);
    const previous = {
        alert: globalThis.prksAlertMessage,
        ops: globalThis.prksDurableOperationsOrNone,
        read: globalThis.prksOfflineReadEntity,
    };
    const alerts = [];
    let current = baseAt({ name: 2, description: 0, parent_id: 0 },
        { name: "Group B", description: "original" });
    globalThis.prksAlertMessage = async (message) => { alerts.push(String(message || "")); };
    globalThis.prksDurableOperationsOrNone = async () => store.listOperations();
    /* The server as each read finds it: revisions from the sync state, values
     * from the group's own record. */
    globalThis.prksOfflineReadEntity = async (kind, id, _path, opts) => {
        if (kind === "person-group-state") {
            const fields = {};
            Object.keys(current).forEach((name) => { fields[name] = { revision: current[name].revision }; });
            return { value: { group_id: id, fields, members: [] }, source: "server" };
        }
        const row = { id, parent: null, children: [], members: [], member_count: 0 };
        Object.keys(current).forEach((name) => { row[name] = current[name].value; });
        row.parent_id = row.parent_id || null;
        if (opts && typeof opts.validate === "function" && !opts.validate(row)) {
            return { value: null, source: "unavailable" };
        }
        return { value: row, source: "server" };
    };
    function tab() {
        return {
            tabId: "tab-b", destroyed: false,
            ui: { personGroupEditing: false, personGroupEditSession: 0 },
            lastResolvedRoute: { name: "person-group-detail", params: { groupId: "PG-B" } },
            getEntity: () => ({ id: "PG-B", name: "Group B", description: "original", parent: null }),
        };
    }
    const writes = async () => (await store.listOperations())
        .filter(row => row.operation === "SET_PERSON_GROUP_FIELD" && row.entity_id === "PG-B");
    try {
        const b = tab();
        globalThis.openPersonGroupEdit(b);
        assert.equal(b.ui.personGroupEditPin.groupId, "PG-B", "Edit pins the base when it opens");
        await b.ui.personGroupEditPin.base;
        /* Tab A saves the description; the acknowledged revision moves to 1. */
        current = baseAt({ name: 2, description: 1, parent_id: 0 },
            { name: "Group B", description: "from A" });
        const shown = b.ui.personGroupFieldBaseline;
        const saved = await globalThis.savePersonGroupEditor(b, "PG-B",
            { name: "Group B", description: "from stale B", parent_id: "", parent_name: "" },
            shown, b.ui.personGroupEditSession);
        assert.equal(saved && saved.ok, true);
        const [row] = await writes();
        assert.equal(row.payload.value, "from stale B");
        assert.equal(row.base_revision, 0,
            "the stale tab sends the revision its form opened on, not the one read at Save");

        /* A form whose own read already held a newer value has no base for
         * that field: editing it is refused and the draft kept. */
        const store2 = newStore();
        runtimeForStore(store2);
        globalThis.prksDurableOperationsOrNone = async () => store2.listOperations();
        const c = tab();
        current = baseAt({ name: 2, description: 1, parent_id: 0 },
            { name: "Group B", description: "from A" });
        globalThis.openPersonGroupEdit(c);
        const refused = await globalThis.savePersonGroupEditor(c, "PG-B",
            { name: "Group B", description: "mine", parent_id: "", parent_name: "" },
            c.ui.personGroupFieldBaseline, c.ui.personGroupEditSession);
        assert.equal(refused && refused.ok, false, "an unknown base refuses the changed field");
        assert.match(refused.message, /changed in another tab/);
        assert.equal(refused.kind, "conflict");
        assert.deepEqual((await store2.listOperations()).filter(r => r.entity_id === "PG-B"), [],
            "nothing is queued for a field whose base is unknown");
        const renamed = await globalThis.savePersonGroupEditor(c, "PG-B",
            { name: "Renamed", description: "original", parent_id: "", parent_name: "" },
            c.ui.personGroupFieldBaseline, c.ui.personGroupEditSession);
        assert.equal(renamed && renamed.ok, true, "an untouched unknown field does not block another");
        const [name] = (await store2.listOperations()).filter(r => r.entity_id === "PG-B");
        assert.equal(name.payload.field, "name");
        assert.equal(name.base_revision, 2);

        /* The refusal asked for Cancel and Edit again: Cancel reloads the
         * Group from the server, so the next Edit opens on the current
         * version instead of the held one it refused (#1454 review). */
        const reads = [];
        const serverRead = globalThis.prksOfflineReadEntity;
        let reachable = false;
        let refusedReads = 0;
        globalThis.prksOfflineReadEntity = async (kind, id, ...rest) => {
            reads.push(kind);
            if (!reachable && kind === "person-group") {
                await new Promise(resolve => setImmediate(resolve));
                refusedReads += 1;
                return { value: null, source: "unavailable" };
            }
            return serverRead(kind, id, ...rest);
        };
        let shownGroup = { id: "PG-B", name: "Group B", description: "original", parent: null };
        c.getEntity = () => shownGroup;
        let repaint = null;
        const nextPaint = () => new Promise((resolve) => { repaint = resolve; });
        c.setEntity = (_name, value) => { shownGroup = value; if (repaint) repaint(value); };
        globalThis.closePersonGroupEdit(c);
        assert.equal(c.ui.personGroupEditPin, null, "closing Edit drops the pin");
        assert.equal(c.ui.personGroupEditing, false, "Cancel closes the editor at once");
        await until(() => refusedReads === 1);
        await new Promise(resolve => setImmediate(resolve));
        assert(reads.includes("person-group"), "Cancel after the refusal reads the Group from the server");
        assert.equal(c.ui.personGroupStale, "PG-B", "an unreachable server keeps the stale mark");

        /* Edit waits for the current version: offline it stays closed and
         * says why, and no baseline is captured from the held version. */
        const alertsBefore = alerts.length;
        globalThis.openPersonGroupEdit(c);
        assert.equal(c.ui.personGroupEditing, false, "Edit does not open on the held version");
        assert.equal(c.ui.personGroupFieldBaseline, null, "and captures no baseline");
        await until(() => !!c.ui.personGroupEditNotice);
        assert.equal(c.ui.personGroupEditNotice.groupId, "PG-B", "the user is told why Edit did not open");
        assert.match(c.ui.personGroupEditNotice.message, /could not load the current version/);
        assert.equal(c.ui.personGroupEditNotice.kind, "conflict");
        assert.equal(alerts.length, alertsBefore, "beside the Edit button, not in a modal");

        reachable = true;
        const painted = nextPaint();
        globalThis.openPersonGroupEdit(c);
        assert.equal((await painted).description, "from A", "a reachable server repaints the current version");
        await until(() => c.ui.personGroupEditing === true);
        globalThis.prksOfflineReadEntity = serverRead;
        assert.equal(c.ui.personGroupStale, null, "the stale mark is spent");
        assert.equal(c.ui.personGroupEditing, true, "and Edit then opens");
        assert.equal(c.ui.personGroupEditNotice, null, "and the notice is spent");
        assert.equal(c.ui.personGroupFieldBaseline.description, "from A", "on the current version");
        globalThis.closePersonGroupEdit(c);

        /* This device's own unsent edit is what the form shows: editing it
         * again keeps the revision that edit was measured against. */
        const d = tab();
        d.getEntity = () => ({ id: "PG-B", name: "Renamed", description: "from A", parent: null });
        globalThis.openPersonGroupEdit(d);
        const again = await globalThis.savePersonGroupEditor(d, "PG-B",
            { name: "Renamed twice", description: "from A", parent_id: "", parent_name: "" },
            d.ui.personGroupFieldBaseline, d.ui.personGroupEditSession);
        assert.equal(again && again.ok, true, "an unsent edit can be edited again");
        const rows = (await store2.listOperations()).filter(r => r.entity_id === "PG-B");
        assert.equal(rows.length, 1, "the unsent rename is replaced, not stacked");
        assert.equal(rows[0].payload.value, "Renamed twice");
        assert.equal(rows[0].base_revision, 2);
    } finally {
        globalThis.prksAlertMessage = previous.alert;
        globalThis.prksDurableOperationsOrNone = previous.ops;
        globalThis.prksOfflineReadEntity = previous.read;
    }
}

async function aRefusedGroupUpdateDoesNotLeaveTheTypedParent() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    const runtime = runtimeForStore(store);
    const base = baseAt(
        { name: 1, description: 1, parent_id: 3 },
        { name: "Group A", description: "Kept", parent_id: "" });
    const seeded = await store.savePersonGroupFields("PG-A", { parent_id: "PG-OLD" }, base);
    assert.equal(seeded[0].operation, "SET_PERSON_GROUP_FIELD");
    await store.updateOperationSyncState(seeded[0].op_id, { status: "syncing" });
    const before = operationFingerprint(await store.listOperations());
    const previous = {
        alert: globalThis.prksAlertMessage,
        ops: globalThis.prksDurableOperationsOrNone,
        base: globalThis.prksAcknowledgedPersonGroupBase,
        catalogue: globalThis.prksEffectivePersonGroupCatalogue,
    };
    const alerts = [];
    globalThis.prksAlertMessage = async (message) => { alerts.push(String(message || "")); };
    globalThis.prksDurableOperationsOrNone = async () => [];
    globalThis.prksAcknowledgedPersonGroupBase = async () => base;
    globalThis.prksEffectivePersonGroupCatalogue = async () => [];
    const ctx = {
        destroyed: false,
        ui: { personGroupEditing: true, personGroupEditSession: 4,
            personGroupEditPin: pinFor("PG-A", 4,
                { name: "Group A", description: "Kept", parent_id: "" }, base) },
        lastResolvedRoute: { name: "person-group-detail", params: { groupId: "PG-A" } },
        getEntity: () => ({ id: "PG-A", name: "Group A" }),
    };
    try {
        const beforeNotify = runtime.notifications();
        const result = await globalThis.savePersonGroupEditor(
            ctx, "PG-A",
            { name: "Group A", description: "Kept", parent_id: "", parent_name: "Refused Parent" },
            { name: "Group A", description: "Kept", parent_id: "", parent_name: "" },
            ctx.ui.personGroupEditSession);
        assert.equal(result && result.ok, false, "a busy field save is refused");
        assert.notEqual(result && result.quiet, true, "the editor still owns the refusal");
        assert.equal(result && result.kind, "error", "the refusal is shown inline");
        assert.match(result.message, /syncing/);
        assert.deepEqual(alerts, [], "with no modal");
        const after = await store.listOperations();
        assert.equal(operationFingerprint(after), before,
            "a refused field save rolls the typed parent back with it");
        assert.equal(after.some(row => row.operation === "CREATE_PERSON_GROUP"), false,
            "the refused update leaves no CREATE_PERSON_GROUP");
        assert.equal(after.find(row => row.payload && row.payload.field === "parent_id").payload.value,
            "PG-OLD", "the syncing field write is unchanged");
        assert.equal(runtime.notifications(), beforeNotify,
            "a rolled-back parent create does not notify sync");
    } finally {
        globalThis.prksAlertMessage = previous.alert;
        globalThis.prksDurableOperationsOrNone = previous.ops;
        globalThis.prksAcknowledgedPersonGroupBase = previous.base;
        globalThis.prksEffectivePersonGroupCatalogue = previous.catalogue;
    }
}

async function deletingUnsentParentRebasesChildAndKeepsDescendants() {
    const store = newStore();
    const grandparent = await store.createPersonGroup({ name: "Grandparent" });
    const parent = await store.createPersonGroup({
        name: "Unsent parent", parent_id: grandparent.entity_id,
    });
    const child = await store.createPersonGroup({
        name: "Authored child", parent_id: parent.entity_id,
    });
    const descendant = await store.createPersonGroup({
        name: "Descendant", parent_id: child.entity_id,
    });
    const [edit] = await store.savePersonGroupFields(child.entity_id,
        { description: "Independent description" }, baseAt());
    assert.deepEqual(child.depends_on, [parent.op_id]);
    assert.equal(await store.deletePersonGroup(parent.entity_id), null,
        "never-sent parent folds without deleting independently created children");
    const rows = await store.listOperations();
    assert.equal(rows.some(r => r.op_id === parent.op_id), false);
    const preserved = rows.find(r => r.op_id === child.op_id);
    assert.equal(preserved.payload.parent_id, grandparent.entity_id,
        "child is reparented to deleted parent's intended ancestor");
    assert.deepEqual(preserved.depends_on, [grandparent.op_id],
        "replacement prerequisite targets the ancestor creation");
    assert.deepEqual(rows.find(r => r.op_id === descendant.op_id).depends_on,
        [child.op_id], "nested child still depends on preserved creation");
    assert.ok(rows.some(r => r.op_id === edit.op_id &&
        r.depends_on.includes(child.op_id)), "independent edit survives");
    assert.ok(rows.every(r => r.depends_on.every(dep =>
        rows.some(prerequisite => prerequisite.op_id === dep))),
        "no orphaned dependency remains in the durable queue");

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const op = JSON.parse(options.body);
        sent.push({id: op.entity_id, parent: op.payload.parent_id,
                   op: op.operation});
        if (op.operation === "CREATE_PERSON_GROUP") {
            return {ok: true, status: 200, json: async () => groupAck(op)};
        }
        return {ok: true, status: 200, json: async () => fieldAck(op, 1)};
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.ok(sent.find(x => x.id === child.entity_id &&
        x.parent === grandparent.entity_id), "sync dispatches the reparented child");
    assert.ok(sent.find(x => x.id === descendant.entity_id &&
        x.parent === child.entity_id), "nested descendant still syncs");
    assert.equal((await store.listOperations()).length, 0,
        "all independent parent/child/grandchild writes retire");

    const rootStore = newStore();
    const root = await rootStore.createPersonGroup({ name: "Root" });
    const leaf = await rootStore.createPersonGroup({
        name: "Leaf", parent_id: root.entity_id,
    });
    assert.equal(await rootStore.deletePersonGroup(root.entity_id), null);
    const remaining = await rootStore.listOperations();
    assert.deepEqual(remaining.find(r => r.op_id === leaf.op_id).depends_on, []);
    assert.equal(remaining.find(r => r.op_id === leaf.op_id).payload.parent_id, "",
        "deleting a root parent reparents the child to root");
}

async function unsafeParentDeletionFailsWithoutDroppingAnyIntent() {
    const store = newStore();
    const parent = await store.createPersonGroup({ name: "Unsent" });
    const child = await store.createPersonGroup({
        name: "Must survive", parent_id: parent.entity_id,
    });
    const moved = await store.savePersonGroupFields("PG-existing",
        { parent_id: parent.entity_id }, baseAt({ parent_id: 3 }));
    const before = await store.listOperations();
    await assert.rejects(() => store.deletePersonGroup(parent.entity_id),
        e => e.prksLocalStoreCode === "scope_busy" &&
            /child groups and pending group moves/.test(e.message),
        "a pending move into the unsent parent requires explicit resolution");
    assert.deepEqual(await store.listOperations(), before,
        "refused deletion rolls back all user-authored operations");
    assert.deepEqual(moved[0].depends_on, [parent.op_id]);

    const other = newStore();
    const pending = await other.createPersonGroup({ name: "Pending" });
    const started = await other.createPersonGroup({
        name: "Already attempted", parent_id: pending.entity_id,
    });
    await other.updateOperationSyncState(started.op_id,
        { status: "syncing", bump_attempt: true });
    const immutable = await other.listOperations();
    await assert.rejects(() => other.deletePersonGroup(pending.entity_id),
        e => e.prksLocalStoreCode === "scope_busy",
        "possibly sent child must not be rewritten or orphaned");
    assert.deepEqual(await other.listOperations(), immutable);

    const edited = newStore();
    const upstream = await edited.createPersonGroup({ name: "Upstream" });
    const downstream = await edited.createPersonGroup({
        name: "Descendant", parent_id: upstream.entity_id,
    });
    await edited.savePersonGroupFields(upstream.entity_id,
        { parent_id: "PG-other" }, baseAt());
    await assert.rejects(() => edited.deletePersonGroup(upstream.entity_id),
        e => e.prksLocalStoreCode === "scope_busy",
        "parent's separate pending move requires resolution before rebase");
    assert.ok((await edited.listOperations()).some(r => r.op_id === downstream.op_id));

    const existing = newStore();
    const existingParent = "PG-SERVER";
    const external = await existing.createPersonGroup({
        name: "New child", parent_id: existingParent,
    });
    const removal = await existing.deletePersonGroup(existingParent);
    assert.deepEqual(removal.depends_on, [],
        "volatile child creation cannot be a hard dependency of a parent delete");
    await assert.rejects(() => existing.createPersonGroup({
        name: "Late", parent_id: existingParent,
    }), e => e.prksLocalStoreCode === "entity_deleted",
    "new child creation under a deleting group is refused");
    await assert.rejects(() => existing.savePersonGroupFields("PG-LATE",
        { parent_id: existingParent }, baseAt()), 
        e => e.prksLocalStoreCode === "entity_deleted",
        "new move under a deleting group is refused");

    const inFlightParent = newStore();
    const syncingParent = await inFlightParent.createPersonGroup({ name: "In-flight" });
    const waitingChild = await inFlightParent.createPersonGroup({
        name: "Waited child", parent_id: syncingParent.entity_id,
    });
    await inFlightParent.updateOperationSyncState(syncingParent.op_id,
        { status: "syncing", bump_attempt: true });
    const sentParentRemoval = await inFlightParent.deletePersonGroup(syncingParent.entity_id);
    assert.ok(sentParentRemoval.depends_on.includes(syncingParent.op_id));
    assert.ok(!sentParentRemoval.depends_on.includes(waitingChild.op_id),
        "in-flight child construction is an ordering barrier, not a hard dependency");
}

/** A parent deletion waits for live child state, not an immutable prerequisite
 * pointing at an operation that a later edit can cancel. Unlike a hard
 * dependency, a rejected child also counts as finished ordering-wise. */
async function deletionOrdersChildrenWithoutStrandingOnCoalescingOrConflicts() {
    const parent = 'PG-SERVER-PARENT';
    const child = 'PG-SERVER-CHILD';
    const originalParent = 'PG-ORIGINAL';
    const moveBase = baseAt({ parent_id: 5 }, { parent_id: originalParent });
    const ackDelete = op => ({
        code: 'ACKNOWLEDGED', group_id: op.entity_id, changed: true,
    });

    // An unchanged pending move must reach the server before the deletion.
    {
        const store = newStore();
        const [move] = await store.savePersonGroupFields(child,
            { parent_id: parent }, moveBase);
        const deletion = await store.deletePersonGroup(parent);
        assert.deepEqual(deletion.depends_on, [],
            'a child move is a mutable ordering barrier, not a hard dependency');
        // Deliberately enumerate deletion BEFORE its pending child move.
        // The ordering guarantee must come from the coordinator's live-queue
        // check, not the IDB store's usual sequence sort.
        const list = store.listOperations.bind(store);
        store.listOperations = async () => (await list()).slice().reverse();
        const sent = [];
        const runtime = runtimeFor(store, async (_url, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.operation);
            return { ok: true, status: 200, json: async () =>
                op.operation === 'DELETE_PERSON_GROUP' ? ackDelete(op) : fieldAck(op, 6) };
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['SET_PERSON_GROUP_FIELD', 'DELETE_PERSON_GROUP'],
            'successful child move is settled before parent deletion');
        assert.deepEqual(await store.listOperations(), [],
            'successful move and subsequent parent deletion both retire');
    }

    // A->B->A cancels the never-sent move. The parent's deletion must
    // progress without holding an old op ID that no longer exists.
    {
        const idb = createFakeIndexedDBFactory();
        const opts = { dbName: 'prks-local-v2:reopen', indexedDB: idb, uuid };
        const store = createPrksLocalStore(opts);
        const [original] = await store.savePersonGroupFields(child,
            { parent_id: parent }, moveBase);
        await store.deletePersonGroup(parent);
        const cancelled = await store.savePersonGroupFields(child,
            { parent_id: originalParent }, await reopenedOn(store, moveBase, 'parent_id'));
        assert.deepEqual(cancelled, [], 'moving back to the base cancels the edit');
        const rows = await store.listOperations();
        assert.equal(rows.length, 1, 'only the pending parent deletion survives');
        assert.equal(rows[0].operation, 'DELETE_PERSON_GROUP');
        assert.equal(rows[0].depends_on.includes(original.op_id), false,
            'parent deletion has no dependency on a cancelled child op');

        // A new store instance exercises persisted IndexedDB after a reload.
        const reopened = createPrksLocalStore(opts);
        const sent = [];
        const runtime = runtimeFor(reopened, async (_url, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.operation);
            return { ok: true, status: 200, json: async () => ackDelete(op) };
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['DELETE_PERSON_GROUP'],
            'parent delete dispatches after child move cancellation and reload');
        assert.deepEqual(await reopened.listOperations(), [],
            'no stranded pending operation remains after reconnect');
    }

    // Replacing the move with a different destination also deletes the old
    // row. A live-query barrier must not retain the old op ID.
    {
        const store = newStore();
        const [old] = await store.savePersonGroupFields(child,
            { parent_id: parent }, moveBase);
        await store.deletePersonGroup(parent);
        const [replacement] = await store.savePersonGroupFields(child,
            { parent_id: 'PG-OTHER' }, await reopenedOn(store, moveBase, 'parent_id'));
        assert.notEqual(old.op_id, replacement.op_id);
        const queued = await store.listOperations();
        assert.equal(queued.some(r => r.op_id === old.op_id), false);
        assert.ok(queued.some(r => r.op_id === replacement.op_id));
        const sent = [];
        const runtime = runtimeFor(store, async (_url, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.operation);
            return { ok: true, status: 200, json: async () =>
                op.operation === 'DELETE_PERSON_GROUP' ? ackDelete(op) : fieldAck(op, 6) };
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.equal(sent.includes('DELETE_PERSON_GROUP'), true,
            'parent delete proceeds after an unrelated replacement move');
        assert.deepEqual(await store.listOperations(), []);
    }

    // Independently authored child creation can be rejected by the server
    // (e.g. a duplicate name). Its conflict remains visible in Diagnostics,
    // but the existing parent still can and should be deleted.
    {
        const store = newStore();
        const created = await store.createPersonGroup({
            name: 'Duplicate name', parent_id: parent,
        });
        const deletion = await store.deletePersonGroup(parent);
        assert.equal(deletion.depends_on.includes(created.op_id), false);
        const sent = [];
        const runtime = runtimeFor(store, async (_url, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.operation);
            if (op.operation === 'CREATE_PERSON_GROUP') {
                return { ok: false, status: 409, json: async () => ({
                    code: 'NAME_TAKEN', group_id: op.entity_id,
                }) };
            }
            return { ok: true, status: 200, json: async () => ackDelete(op) };
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['CREATE_PERSON_GROUP', 'DELETE_PERSON_GROUP'],
            'terminally rejected child does not block the parent deletion');
        const leftover = await store.listOperations();
        assert.equal(leftover.some(r => r.op_id === deletion.op_id), false,
            'parent delete acknowledges despite child refusal');
        assert.equal(leftover.length, 1);
        assert.equal(leftover[0].op_id, created.op_id);
        assert.equal(leftover[0].status, 'conflict',
            'rejected independent child is preserved for diagnostics');
        assert.equal(leftover[0].server_result.code, 'NAME_TAKEN');
    }

    // A never-sent child creation can be folded away, leaving the parent
    // deletion to dispatch without the cancelled child.
    {
        const store = newStore();
        const created = await store.createPersonGroup({
            name: 'Never sent child', parent_id: parent,
        });
        await store.deletePersonGroup(parent);
        assert.equal(await store.deletePersonGroup(created.entity_id), null);
        const sent = [];
        const runtime = runtimeFor(store, async (_url, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.operation);
            return { ok: true, status: 200, json: async () => ackDelete(op) };
        });
        await runtime.wake();
        await settle();
        runtime.stop();
        assert.deepEqual(sent, ['DELETE_PERSON_GROUP'],
            'folding an unsent child does not leave the parent deletion stuck');
        assert.deepEqual(await store.listOperations(), []);
    }
}

/* Edit opened on this device's own unsent rename: once it has been
 * acknowledged, renaming back is recorded against its ACK, not dropped. */
async function aRevertAfterTheShownRenameSyncedIsSaved() {
    const core = globalThis.prksSyncReconcile;
    const store = newStore();
    const read = baseAt({ name: 4 }, { name: "Analysts" });
    const [sent] = await store.savePersonGroupFields("PG-R", { name: "Engineers" }, read);
    const shown = { name: "Engineers", description: "", parent_id: "" };
    const pinned = core.pinEditBase(shown, read, { name: { value: "Engineers", revision: 4, pendingOp: sent.op_id } });
    await store.updateOperationSyncState(sent.op_id, { status: "acknowledged", server_revision: 5 });
    const edits = core.pinnedEdits(shown, Object.assign({}, shown, { name: "Analysts" }), pinned);
    await store.savePersonGroupFields("PG-R", edits.changes, edits.base);
    const rows = (await rowsFor(store, "SET_PERSON_GROUP_FIELD")).filter(r => r.status !== "acknowledged");
    assert.equal(rows.length, 1, "the revert is recorded");
    assert.equal(rows[0].payload.value, "Analysts");
    assert.equal(rows[0].base_revision, 5, "against the shown rename's ACK");

    /* The shown rename retired; a stale pane queued the same name at the
     * same base. That row is not the shown rename, so the revert is kept. */
    const again = newStore();
    const [first] = await again.savePersonGroupFields("PG-R", { name: "Engineers" }, read);
    const pin = core.pinEditBase(shown, read, { name: { value: "Engineers", revision: 4, pendingOp: first.op_id } });
    await again.updateOperationSyncState(first.op_id, { status: "acknowledged", server_revision: 5 });
    await again.deleteAcknowledgedOperation(first.op_id);
    await again.savePersonGroupFields("PG-R", { name: "Engineers" }, read);
    const revert = core.pinnedEdits(shown, Object.assign({}, shown, { name: "Analysts" }), pin);
    await again.savePersonGroupFields("PG-R", revert.changes, revert.base);
    assert.deepEqual((await rowsFor(again, "SET_PERSON_GROUP_FIELD")).map(r => [r.payload.value, r.base_revision]),
        [["Analysts", 5]], "the revert is measured from the shown rename's retired ACK");
}

/* A pending move shows the new parent on the nested `parent` too, so Edit
 * opens on it and does not refuse its own move as changed elsewhere. */
async function aPendingMoveShowsTheNewParent() {
    const group = { id: "PG-C", name: "Child", parent_id: "PG-OLD", parent: { id: "PG-OLD", name: "Old" },
        members: [] };
    const ops = [{ operation: "SET_PERSON_GROUP_FIELD", entity_type: "person-group", entity_id: "PG-C",
        status: "pending", sequence: 1, base_revision: 2, payload: { field: "parent_id", value: "PG-NEW" } }];
    const catalogue = [{ id: "PG-NEW", name: "New" }];
    const moved = globalThis.prksEffectivePersonGroupDetail(group, ops, [], catalogue);
    assert.equal(moved.parent_id, "PG-NEW");
    assert.deepEqual(moved.parent, { id: "PG-NEW", name: "New" }, "the shown parent follows the move");
    assert.equal(globalThis.prksPersonGroupHasPendingMove(ops, "PG-C"), true);
    const toTop = globalThis.prksEffectivePersonGroupDetail(group, [Object.assign({}, ops[0],
        { payload: { field: "parent_id", value: "" } })], [], catalogue);
    assert.equal(toTop.parent, null, "a move to the top level shows no parent");
    assert.deepEqual(globalThis.prksEffectivePersonGroupDetail(group, [], [], catalogue).parent,
        { id: "PG-OLD", name: "Old" }, "no pending move leaves the parent alone");
    /* The destination is deleted offline after the move: the page shows the
     * ancestor the catalogue moved the group up to. */
    const rows = [{ id: "PG-ANC", name: "Ancestor", parent_id: null },
        { id: "PG-NEW", name: "New", parent_id: "PG-ANC" },
        { id: "PG-OLD", name: "Old", parent_id: null },
        { id: "PG-C", name: "Child", parent_id: "PG-OLD" }];
    const both = ops.concat([{ operation: "DELETE_PERSON_GROUP", entity_type: "person-group", entity_id: "PG-NEW",
        status: "pending", sequence: 2, payload: {} }]);
    const effective = globalThis.prksEffectivePersonGroups(rows, both);
    const orphaned = globalThis.prksEffectivePersonGroupDetail(group, both, [], effective);
    assert.deepEqual(orphaned.parent, { id: "PG-ANC", name: "Ancestor" },
        "a deleted destination shows the surviving ancestor");
    assert.equal(orphaned.parent_id, "PG-NEW", "the queued move stays the value the edit pin compares");
    const atRoot = globalThis.prksEffectivePersonGroupDetail(group, both, [],
        globalThis.prksEffectivePersonGroups(rows.map(r => (r.id === "PG-NEW" ? { ...r, parent_id: null } : r)), both));
    assert.equal(atRoot.parent, null, "a destination at the top level leaves the group at the top level");
    /* Edit opens on that ancestor: the pin takes it as this device's pending
     * parent, at the move's revision, rather than as changed elsewhere. */
    const previousRead = globalThis.prksOfflineReadEntity;
    globalThis.prksOfflineReadEntity = async (kind, id) => (kind === "person-group-state"
        ? { value: { group_id: id, fields: { name: { revision: 0 }, description: { revision: 0 },
            parent_id: { revision: 2 } }, members: [] }, source: "server" }
        : { value: { id, name: "Child", description: "", parent_id: "PG-OLD" }, source: "server" });
    const previousCatalogue = globalThis.prksEffectivePersonGroupCatalogue;
    globalThis.prksEffectivePersonGroupCatalogue = async opsNow => globalThis.prksEffectivePersonGroups(rows, opsNow);
    try {
        const pinned = await globalThis.prksPinPersonGroupEditBase("PG-C",
            { name: "Child", description: "", parent_id: "PG-ANC" }, both);
        assert(pinned && pinned.parent_id, "the shown ancestor is a known base");
        assert.equal(pinned.parent_id.revision, 2, "measured against the pending move's revision");
        assert.equal(pinned.parent_id.pending, "PG-ANC");
        const stale = await globalThis.prksPinPersonGroupEditBase("PG-C",
            { name: "Child", description: "", parent_id: "PG-OTHER" }, ops);
        assert.equal(stale.parent_id, null, "without the deletion a different parent is still unknown");
        /* A form still showing the old parent never showed the move, so it
         * cannot replace it: the parent base stays unknown. */
        const unseen = await globalThis.prksPinPersonGroupEditBase("PG-C",
            { name: "Child", description: "", parent_id: "PG-OLD" }, both);
        assert.equal(unseen.parent_id, null, "a form that never showed the move cannot replace it");

        /* #1471 review: the destination was a subgroup of the old parent, so
         * the deletion shows the acknowledged parent again. That form showed
         * the move, so a new move replaces it. */
        const store = newStore();
        const [move] = await store.savePersonGroupFields("PG-C", { parent_id: "PG-NEW" },
            baseAt({ parent_id: 2 }, { parent_id: "PG-OLD" }));
        await store.deletePersonGroup("PG-NEW");
        const underOld = rows.map(r => (r.id === "PG-NEW" ? Object.assign({}, r, { parent_id: "PG-OLD" }) : r));
        globalThis.prksEffectivePersonGroupCatalogue = async opsNow => globalThis.prksEffectivePersonGroups(underOld, opsNow);
        const queued = await store.listOperations();
        const back = await globalThis.prksPinPersonGroupEditBase("PG-C",
            { name: "Child", description: "", parent_id: "PG-OLD" }, queued);
        assert.equal(back.parent_id.pendingOp, move.op_id, "the pin names the move the form showed");
        await store.savePersonGroupFields("PG-C", { parent_id: "PG-ANC" }, { parent_id: back.parent_id });
        assert.deepEqual((await rowsFor(store, "SET_PERSON_GROUP_FIELD")).map(r => r.payload.value), ["PG-ANC"],
            "the new move replaces the shown one");
    } finally {
        globalThis.prksEffectivePersonGroupCatalogue = previousCatalogue;
        globalThis.prksOfflineReadEntity = previousRead;
    }
}

/* A membership ACK names the Group with its name revision, or not at all
 * (#1452 review): an answer that states neither still settles the operation,
 * and half a pair is refused. */
async function aMembershipAckNamesItsGroupAsAPairOrNotAtAll() {
    const handler = globalThis.prksPersonGroupMemberSyncHandler;
    const op = { entity_id: "PG-1", payload: { person_id: "P-1" } };
    const ack = { code: "ACKNOWLEDGED", group_id: "PG-1", person_id: "P-1", changed: true,
        present: true, server_revision: 1 };
    assert.equal(handler.isResult(ack, op), true, "no stated name is still an answer");
    assert.equal(handler.isResult({ ...ack, group_name: "G", group_name_revision: 3 }, op), true);
    assert.equal(handler.isResult({ ...ack, group_name: "G" }, op), false, "a name needs its revision");
    assert.equal(handler.isResult({ ...ack, group_name_revision: 3 }, op), false);
    assert.equal(handler.isResult({ ...ack, group_name: "G", group_name_revision: -1 }, op), false);
}

async function aGroupCreatedHereIsNotAskedOfTheServer() {
    const store = newStore();
    const created = await store.createPersonGroup({ name: "Analysts" });
    const names = ["prksPersonGroupRecordFor", "prksPendingCreatedPersonGroup",
        "createPrksOfflineStore", "prksOfflineReadEntity", "prksDurableOperationsOrNone",
        "prksEffectivePersonGroupCatalogue", "prksEffectivePersonGroupRecord"];
    const previous = names.map(name => globalThis[name]);
    const reads = [];
    require("./lib/top_level_function.js").loadFrontendFunctions("js/app.js",
        ["prksPersonGroupRecordFor", "prksPendingCreatedPersonGroup"]);
    globalThis.createPrksOfflineStore = () => ({ getEntity: async () => null });
    globalThis.prksOfflineReadEntity = async (kind, id, path) => {
        reads.push(path);
        return { value: null, source: "server" };
    };
    globalThis.prksDurableOperationsOrNone = async () => store.listOperations();
    globalThis.prksEffectivePersonGroupCatalogue = async () => [];
    globalThis.prksEffectivePersonGroupRecord = async group => group;
    try {
        /* Cancel on a new group's Edit rereads it while its creation may still be in flight. */
        const group = await globalThis.prksPersonGroupRecordFor(created.entity_id);
        assert.equal(group && group.name, "Analysts", "the unsent creation is the record");
        assert.deepEqual(reads, [], "the server has no such group yet, so asking would 404");
        /* Sent but not answered, or reset after a lost answer: the server may
         * not have it yet, so this still asks nothing. */
        await store.updateOperationSyncState(created.op_id, { status: "syncing" });
        assert.equal((await globalThis.prksPersonGroupRecordFor(created.entity_id)).name, "Analysts");
        assert.deepEqual(reads, [], "an unanswered send is still not asked of the server");
        await store.updateOperationSyncState(created.op_id, { status: "acknowledged" });
        await globalThis.prksPersonGroupRecordFor(created.entity_id);
        assert.equal(reads.length, 1, "once acknowledged, the server record is read");
    } finally {
        names.forEach((name, i) => { globalThis[name] = previous[i]; });
    }
}

async function main() {
    await aGroupIsUsableTheMomentItIsCreated();
    await aGroupNeedsAName();
    await fieldEditsCoalesceAndCancel();
    await aRevertThatLosesItsSessionKeepsTheQueuedEdit();
    await aRevertAfterTheShownRenameSyncedIsSaved();
    await aPendingMoveShowsTheNewParent();
    await equalTextAtAnotherBaseIsNotTheShownEdit();
    await movingIntoALocalGroupWaitsForIt();
    await editsFollowTheGroupsOwnCreation();
    await aRefusedCreationTakesItsEditsDownVisibly();
    await aFailedCreationRefusesNewDependentsOutright();
    await membershipIsAPairAndNotAReplacement();
    await aMembershipWaitsForBothSidesToExist();
    await membershipComposesIntoBothSurfaces();
    await aPendingRenameReachesTheChipsThatCarryTheName();
    await deletingCancelsWhatWasNeverSent();
    await deletingAGroupCreatedHereFoldsItAwayEntirely();
    await deletingUnsentParentRebasesChildAndKeepsDescendants();
    await unsafeParentDeletionFailsWithoutDroppingAnyIntent();
    await deletionOrdersChildrenWithoutStrandingOnCoalescingOrConflicts();
    await aSentOperationIsWaitedForRatherThanRewritten();
    await aPendingDeletionIsATombstoneNotADestruction();
    await deletingAPersonCancelsWhatWasNeverSent();
    await deletingAPersonCreatedHereFoldsThemAway();
    await aSentLinkIsWaitedForRatherThanRewritten();
    await aPendingDeletionHidesThePersonEverywhere();
    await theBaseIsAcknowledgedAndNeverGuessed();
    await anOlderSessionCannotCommitAMembershipDuringTheRead();
    await anOlderSessionCannotCommitAHalfAppliedMembershipReplacement();
    await aCommittedMembershipWriteStillNotifiesAfterTheEditorMovesOn();
    await anOlderSessionCannotCommitAGroupFieldDuringTheRead();
    await anOlderSessionCannotCommitAHalfAppliedGroupFieldReplacement();
    await aCommittedGroupFieldWriteStillNotifiesAfterTheEditorMovesOn();
    await aStaleGroupEditDoesNotCreateATypedParent();
    await aRefusedGroupUpdateDoesNotLeaveTheTypedParent();
    await aSaveUsesTheRevisionsPinnedWhenEditOpened();
    await aFailedPinIsTakenAgainOnTheNextSave();
    await aGroupDeletedElsewhereSaysSo();
    await aRefusedSaveReopensOnTheOtherTabsEdit();
    await serverRevisionsNeverPairWithCachedValues();
    await aMembershipAckNamesItsGroupAsAPairOrNotAtAll();
    await aGroupCreatedHereIsNotAskedOfTheServer();
    await aRefusedRenameNamesNothingAndTheNextRenameReplacesIt();
    console.log("All " + checks + " person group checks passed");
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
