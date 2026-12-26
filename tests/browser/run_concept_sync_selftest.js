"use strict";
/* Concepts: five shapes, and how they compose.
 *
 * What this covers and nothing else does cheaply: a Concept created here is a
 * valid parent immediately and everything put under it waits for it; the
 * definition is an ordinary scalar that coalesces and cancels; the NAME and
 * the ALIAS SET are one decision, because renaming writes an alias; the parent
 * set is a SET, so the same parents in a different order are the same choice;
 * and deleting reasons about every intent naming the Concept, including one
 * that gave it to another as a parent.
 */
const strict = require("assert/strict");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
const { createPrksOfflineStore } = require("../../frontend/js/offline-store.js");
const { hookCache } = require("./lib/cache_faults.js");
const { createPrksOfflineRuntime } = require("../../frontend/js/offline-runtime.js");
const readOrder = require("./lib/read_order.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/concept-state.js");

/* Production API wrappers live as browser <script> top-levels in api.js /
 * app.js. Evaluate the real functions here so cancel/same-set coverage cannot
 * drift from a hand-rebuilt composition of helpers. */
globalThis.window = globalThis;
{
    const { loadFrontendFunctions } = require("./lib/top_level_function.js");
    loadFrontendFunctions("js/app.js", ["prksDurableOperationsOrNone", "prksHydratePendingWorkMetadata"]);
    loadFrontendFunctions("js/api.js", [
        "prksConceptSaveMessage",
        "prksConceptBaseUnavailable",
        "updateConcept",
        "putConceptAliases",
        "putConceptParents",
        "prksSaveConceptParents",
        "changeConceptParents",
    ]);
}

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 16; i++) await tick(); }
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });

const fieldBase = (revision, value) => ({ description: { value: value || "", revision: revision || 0 } });
const identityBase = (name, aliases, revision) =>
    ({ name: name, aliases: aliases || [], revision: revision || 0 });
const parentsBase = (ids, revision) => ({ parent_ids: ids || [], revision: revision || 0 });

const rowsFor = async (store, operation) =>
    (await store.listOperations()).filter(r => r.operation === operation);

/** Mirror E2E prepare(): concept + concept-state already cached for wrappers. */
function installCachedConcept(id, options) {
    const description = options.description == null ? "" : String(options.description);
    const parentIds = Array.isArray(options.parent_ids) ? options.parent_ids.slice() : [];
    const descriptionRevision = options.descriptionRevision || 0;
    const parentsRevision = options.parentsRevision || 0;
    globalThis.prksOfflineReadEntity = async (kind, entityId) => {
        if (entityId !== id) return { value: null, source: "unavailable" };
        if (kind === "concept-state") {
            return {
                value: {
                    concept_id: id,
                    fields: { description: { value: description, revision: descriptionRevision } },
                    identity: { name: "Systems", aliases: [] },
                    identity_revision: 0,
                    parent_ids: parentIds.slice(),
                    parents_revision: parentsRevision,
                },
                source: "cache",
            };
        }
        if (kind === "concept") {
            return {
                value: { id: id, name: "Systems", description: description },
                source: "cache",
            };
        }
        return { value: null, source: "unavailable" };
    };
}

function conceptAck(op) {
    return { code: "ACKNOWLEDGED", concept_id: op.entity_id, changed: true,
        concept: { id: op.entity_id, name: op.payload.name,
            description: op.payload.description } };
}
function parentsAck(op, revision) {
    return { code: "ACKNOWLEDGED", concept_id: op.entity_id, changed: true,
        server_revision: revision, parent_ids: op.payload.parent_ids };
}

async function deleteReady(store, deletion) {
    const rows = await store.listOperations();
    return globalThis.prksConceptDeleteSyncHandler.readyToSend(
        deletion, new Map(rows.map(r => [r.op_id, r])));
}

function runtimeFor(store, respond) {
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    return globalThis.createPrksSyncRuntime({
        store, online: () => true, request: respond,
        handlers: {
            CREATE_CONCEPT: silent(globalThis.prksConceptCreateSyncHandler),
            SET_CONCEPT_FIELD: silent(globalThis.prksConceptFieldSyncHandler),
            SET_CONCEPT_IDENTITY: silent(globalThis.prksConceptIdentitySyncHandler),
            SET_CONCEPT_PARENTS: silent(globalThis.prksConceptParentsSyncHandler),
            DELETE_CONCEPT: silent(globalThis.prksConceptDeleteSyncHandler),
        },
    });
}

/* ---- construction ---- */

async function aConceptIsAValidParentImmediately() {
    const store = newStore();
    const created = await store.createConcept({ name: "Systems", description: "A definition." });
    assert.match(created.entity_id, /^C-[0-9A-F]{32}$/,
        "a permanent distributed id, minted here -- never remapped later");
    assert.equal(created.base_revision, null, "construction is not mutation");

    const ops = await store.listOperations();
    const vocabulary = globalThis.prksEffectiveConcepts([], ops);
    assert.equal(vocabulary.length, 1);
    assert.equal(vocabulary[0].name, "Systems");

    /* Putting another Concept under it waits for it, by the GENERIC mechanism:
     * the server cannot put anything under a parent it has never heard of. */
    const child = await store.createConcept({ name: "Emergence" });
    const reparent = await store.setConceptParents(child.entity_id, [created.entity_id],
        parentsBase([], 0));
    assert.deepEqual(reparent.depends_on.sort(), [child.op_id, created.op_id].sort(),
        "it waits for BOTH creations: its own and its parent's");

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: true, status: 200, json: async () =>
            (body.operation === "CREATE_CONCEPT" ? conceptAck(body) : parentsAck(body, 1)) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.equal(sent[sent.length - 1], "SET_CONCEPT_PARENTS",
        "both Concepts exist on the server before either is put under the other");
}

async function aConceptNeedsAName() {
    const store = newStore();
    await assert.rejects(() => store.createConcept({ name: "   " }),
        error => error.prksLocalStoreCode === "invalid_envelope",
        "a Concept's name IS its identity -- there is no placeholder to invent");
}

/* ---- the definition ---- */

async function theDefinitionCoalescesAndCancels() {
    const store = newStore();
    const id = "C-" + "A".repeat(32);
    const base = fieldBase(3, "First");

    await store.saveConceptFields(id, { description: "Second" }, base);
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD")).length, 1);

    /* A -> B -> C is still ONE operation, now carrying C. */
    await store.saveConceptFields(id, { description: "Third" }, base);
    const after = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(after.length, 1);
    assert.equal(after[0].payload.value, "Third");
    assert.equal(after[0].base_revision, 3, "still measured against what was acknowledged");

    /* B -> A, never sent, is ZERO operations. */
    await store.saveConceptFields(id, { description: "First" }, base);
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD")).length, 0);
}

/* The deleted E2E called production updateConcept(...). Store/helper arithmetic
 * alone would miss a wrapper regression (wrong observed base, skipping dirty
 * fields, broken durable wiring). Call the real api.js wrapper here. */
async function theDefinitionCancelGoesThroughApiWrapper() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "A".repeat(31) + "B";
    installCachedConcept(id, {
        description: "First",
        descriptionRevision: 3,
        parent_ids: [],
        parentsRevision: 0,
    });

    await globalThis.updateConcept(id, { description: "Temporary." });
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD")).length, 1,
        "wrapper enqueues a pending definition edit");

    /* Helper arithmetic still matters: dirty must see the pending overlay. */
    const pending = await store.listOperations();
    const base = await globalThis.prksAcknowledgedConceptFields(id, pending);
    assert.deepEqual(
        globalThis.prksDirtyConceptFields(id, { description: "Temporary." }, base, pending),
        {},
        "an untouched pending value is not a new edit");
    assert.deepEqual(
        globalThis.prksDirtyConceptFields(id, { description: "First" }, base, pending),
        { description: "First" },
        "editing back to the acknowledged value IS a change the wrapper must forward");

    await globalThis.updateConcept(id, { description: "First" });
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD")).length, 0,
        "production updateConcept A→B→A cancel leaves no intent");
}

/* ---- #784: stale alias prompts cannot silently overwrite newer identity ---- */

async function staleAliasesKeepOtherTabAndRenameData() {
    const id = 'C-' + 'f'.repeat(32);
    const server = { name: 'Original', aliases: [], revision: 0 };
    globalThis.prksOfflineReadEntity = async (kind, entityId) => ({
        value: kind === 'concept-state' && entityId === id ? {
            concept_id: id,
            fields: { description: { value: '', revision: 0 } },
            identity: { name: server.name, aliases: server.aliases.slice() },
            identity_revision: server.revision,
            parent_ids: [], parents_revision: 0,
        } : null,
        source: 'server',
    });
    const shared = newStore();
    globalThis.prksSync = { store: shared };
    const tabA = await globalThis.prksBeginConceptAliasesEdit(id);
    const tabB = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.deepEqual(tabB.base.identity, identityBase('Original', [], 0));
    await globalThis.putConceptAliases(id, ['alias-A'], { aliasesEdit: tabA });
    await assert.rejects(
        () => globalThis.putConceptAliases(id, ['alias-B'], { aliasesEdit: tabB }),
        changedElsewhere, 'foreign queued edit must not be coalesced away');
    let [queued] = await rowsFor(shared, 'SET_CONCEPT_IDENTITY');
    assert.deepEqual(queued.payload.aliases, ['alias-A']);

    const own = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.equal(own.expected.identity, queued.op_id);
    await globalThis.putConceptAliases(id, ['alias-A', 'alias-A2'],
        { aliasesEdit: own });
    [queued] = await rowsFor(shared, 'SET_CONCEPT_IDENTITY');
    assert.deepEqual(queued.payload.aliases, ['alias-A', 'alias-A2']);

    server.aliases = ['alias-A', 'alias-A2'];
    server.revision = 1;
    globalThis.prksSync = { store: newStore() };
    await assert.rejects(
        () => globalThis.putConceptAliases(id, ['alias-B'], { aliasesEdit: tabB }),
        changedElsewhere, 'acknowledged other-tab aliases are protected');
    assert.equal((await rowsFor(globalThis.prksSync.store, 'SET_CONCEPT_IDENTITY')).length, 0);

    server.name = 'Renamed';
    server.aliases = ['Original'];
    server.revision = 2;
    await assert.rejects(
        () => globalThis.putConceptAliases(id, ['alias-B'], { aliasesEdit: tabB }),
        changedElsewhere, 'Rename old-name alias is protected');
    const current = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.equal(current.name, 'Renamed');
    assert.deepEqual(current.value, ['Original']);
    await globalThis.putConceptAliases(id, ['Original', 'alias-B'], { aliasesEdit: current });
    const [intent] = await rowsFor(globalThis.prksSync.store, 'SET_CONCEPT_IDENTITY');
    assert.equal(intent.payload.name, 'Renamed');
    assert.deepEqual(intent.payload.aliases, ['alias-B', 'Original'], 'queued in the server\'s alias order');
    assert.equal(intent.base_revision, 2);
    globalThis.prksSync = { store: newStore() };
    await globalThis.putConceptAliases(id, [], { aliasesEdit: tabB });
    assert.equal((await rowsFor(globalThis.prksSync.store, 'SET_CONCEPT_IDENTITY')).length, 0,
        'unchanged prompt must not overwrite newer identity');
}

/* A pending Rename owns the name half of an identity op. Updating aliases
 * from that session must never reintroduce the acknowledged old name. */
async function aliasesRespectPendingRenameAndConflictedIdentity() {
    const id = 'C-' + 'e'.repeat(32);
    const store = newStore();
    globalThis.prksSync = { store: store };
    globalThis.prksOfflineReadEntity = async (kind, entityId) => ({
        value: kind === 'concept-state' && entityId === id ? {
            concept_id: id, fields: { description: { value: '', revision: 0 } },
            identity: { name: 'Original', aliases: [] },
            identity_revision: 0, parent_ids: [], parents_revision: 0,
        } : null,
        source: 'server',
    });

    const rename = await store.setConceptIdentity(id, 'Renamed', ['Original'],
        identityBase('Original', [], 0));
    const edit = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.equal(edit.name, 'Renamed', 'the editor shows the pending name');
    assert.deepEqual(edit.value, ['Original']);
    assert.equal(edit.expected.identity, rename.op_id);
    assert.equal(edit.base.identity.name, 'Original', 'base remains acknowledged');

    await globalThis.putConceptAliases(id, ['Original', 'Additional'],
        { aliasesEdit: edit });
    const [queued] = await rowsFor(store, 'SET_CONCEPT_IDENTITY');
    assert.equal(queued.payload.name, 'Renamed',
        'editing aliases does not reset a pending rename');
    assert.deepEqual(queued.payload.aliases, ['Additional', 'Original'], 'in the server\'s alias order');
    assert.equal(queued.base_revision, 0);

    await store.updateOperationSyncState(queued.op_id, {
        status: 'conflict', server_result: { code: 'REVISION_CONFLICT' },
    });
    const conflicted = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.deepEqual(conflicted.value, ['Additional', 'Original']);
    await assert.rejects(
        () => globalThis.putConceptAliases(id, [...conflicted.value],
            { aliasesEdit: conflicted }),
        /needs a conflict decision/,
        'clicking Save without changes cannot acknowledge a conflicted identity');
    await assert.rejects(
        () => globalThis.putConceptAliases(id, ['Different'],
            { aliasesEdit: conflicted }),
        /needs a conflict decision/,
        'attempted conflicted identity cannot be overwritten');
    const [after] = await rowsFor(store, 'SET_CONCEPT_IDENTITY');
    assert.equal(after.op_id, queued.op_id);
    assert.equal(after.status, 'conflict');
    assert.deepEqual(after.payload.aliases, ['Additional', 'Original']);
}

/* ---- #568: the Definition editor's base is the one it opened on ---- */

/** A Concept whose acknowledged definition another tab can move. Setting
 * `shown` makes the Concept detail read return other text, as a detail that
 * fell back to an older cache while the state read was live. */
function installMovableConcept(id, description, revision) {
    const acknowledged = { description: description, revision: revision, shown: null };
    globalThis.prksOfflineReadEntity = async (kind, entityId) => {
        if (entityId !== id) return { value: null, source: "unavailable" };
        if (kind === "concept-state") {
            return { value: {
                concept_id: id,
                fields: { description: {
                    value: acknowledged.description, revision: acknowledged.revision } },
                identity: { name: "Systems", aliases: [] }, identity_revision: 0,
                parent_ids: [], parents_revision: 0,
            }, source: "server" };
        }
        if (kind === "concept") {
            const text = acknowledged.shown == null ? acknowledged.description : acknowledged.shown;
            return { value: { id: id, name: "Systems", description: text },
                source: acknowledged.shown == null ? "server" : "cache" };
        }
        return { value: null, source: "unavailable" };
    };
    return acknowledged;
}

const changedElsewhere = error => error && error.code === "changed_elsewhere";

async function anOlderDraftDoesNotReplaceAnotherTabsSave() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "5".repeat(32);
    const server = installMovableConcept(id, "Original", 2);

    /* Both tabs open the editor on revision 2. */
    const tabA = await globalThis.prksBeginConceptDefinitionEdit(id);
    const tabB = await globalThis.prksBeginConceptDefinitionEdit(id);
    assert.equal(tabB.value, "Original");
    assert.deepEqual(tabB.base, fieldBase(2, "Original"));
    assert.deepEqual(tabB.expected, { description: null });

    await globalThis.updateConcept(id, { description: "Def A" }, { definitionEdit: tabA });
    const sentA = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(sentA[0].base_revision, 2);
    /* A is acknowledged: its row leaves the queue both tabs share, and the
     * acknowledged definition moves, text and revision together. */
    const shared = newStore();
    globalThis.prksSync = { store: shared };
    server.description = "Def A";
    server.revision = 3;

    await assert.rejects(
        () => globalThis.updateConcept(id, { description: "Def B" }, { definitionEdit: tabB }),
        changedElsewhere,
        "B's draft was typed on revision 2; measuring it against 3 would replace A's text");
    assert.equal((await rowsFor(shared, "SET_CONCEPT_FIELD")).length, 0,
        "nothing is queued: A's save stands");

    /* Recovery: a new session opens on what PRKS has now, and saving the kept
     * draft from it is a decision made with A's text in view. */
    const reopened = await globalThis.prksBeginConceptDefinitionEdit(id);
    assert.equal(reopened.value, "Def A");
    assert.deepEqual(reopened.base, fieldBase(3, "Def A"));
    await globalThis.updateConcept(id, { description: "Def B" }, { definitionEdit: reopened });
    const rows = await rowsFor(shared, "SET_CONCEPT_FIELD");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].base_revision, 3, "the deliberate save is measured against A's revision");
    assert.equal(rows[0].payload.value, "Def B");
}

async function aSaveTheServerAlreadyMatchesKeepsGoing() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "6".repeat(32);
    const server = installMovableConcept(id, "Shown", 4);
    const session = await globalThis.prksBeginConceptDefinitionEdit(id);
    /* The revision moved but the text is exactly what the editor showed:
     * nothing this user did not see would be replaced. */
    server.revision = 5;
    await globalThis.updateConcept(id, { description: "Edited" }, { definitionEdit: session });
    const rows = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].base_revision, 5);

    /* Unchanged text from the session is not an edit. */
    const store2 = newStore();
    globalThis.prksSync = { store: store2 };
    const again = await globalThis.prksBeginConceptDefinitionEdit(id);
    await globalThis.updateConcept(id, { description: "Shown" }, { definitionEdit: again });
    assert.equal((await rowsFor(store2, "SET_CONCEPT_FIELD")).length, 0);
}

async function anotherTabsQueuedRowIsNeverCoalescedOver() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "7".repeat(32);
    installMovableConcept(id, "Original", 1);
    const tabB = await globalThis.prksBeginConceptDefinitionEdit(id);

    /* Tab A saves while offline: its row waits in the queue both tabs share. */
    const tabA = await globalThis.prksBeginConceptDefinitionEdit(id);
    await globalThis.updateConcept(id, { description: "Def A" }, { definitionEdit: tabA });
    const queued = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(queued.length, 1);

    await assert.rejects(
        () => globalThis.updateConcept(id, { description: "Def B" }, { definitionEdit: tabB }),
        changedElsewhere,
        "B never showed A's queued text, so it may not replace it");
    const after = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(after.length, 1);
    assert.equal(after[0].op_id, queued[0].op_id);
    assert.equal(after[0].payload.value, "Def A", "A's queued save is untouched");

    /* An editor that opened on A's queued text owns that row and coalesces. */
    const onA = await globalThis.prksBeginConceptDefinitionEdit(id);
    assert.equal(onA.value, "Def A");
    assert.deepEqual(onA.expected, { description: queued[0].op_id });
    assert.equal(onA.base.description.revision, 1, "the row keeps the revision it was typed on");
    await globalThis.updateConcept(id, { description: "Def A2" }, { definitionEdit: onA });
    const coalesced = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(coalesced.length, 1);
    assert.equal(coalesced[0].payload.value, "Def A2");
    assert.equal(coalesced[0].base_revision, 1);
}

/* An editor showing its own unsettled row is not told that row is a change
 * made elsewhere: a newer acknowledgement under it is the row's own conflict. */
async function anEditorOnItsOwnRowIsNotChangedElsewhere() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "4".repeat(32);
    const server = installMovableConcept(id, "Original", 1);
    const first = await globalThis.prksBeginConceptDefinitionEdit(id);
    await globalThis.updateConcept(id, { description: "Mine" }, { definitionEdit: first });
    const [row] = await rowsFor(store, "SET_CONCEPT_FIELD");
    server.description = "Theirs";
    server.revision = 2;

    /* Still pending: the edit stays in its row, measured against the revision
     * it was typed on, so the server's revision check refuses it loudly. */
    const pending = await globalThis.prksBeginConceptDefinitionEdit(id);
    assert.equal(pending.value, "Mine");
    assert.deepEqual(pending.expected, { description: row.op_id });
    await globalThis.updateConcept(id, { description: "Mine 2" }, { definitionEdit: pending });
    const coalesced = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(coalesced.length, 1);
    assert.equal(coalesced[0].payload.value, "Mine 2");
    assert.equal(coalesced[0].base_revision, 1, "never rebased onto text it did not see");

    /* Refused by the server: the row needs a decision, and saying it changed
     * in another tab would loop the editor on its own text. */
    await store.updateOperationSyncState(coalesced[0].op_id,
        { status: "conflict", server_result: { code: "REVISION_CONFLICT" } });
    const conflicted = await globalThis.prksBeginConceptDefinitionEdit(id);
    assert.deepEqual(conflicted.expected, { description: coalesced[0].op_id });
    await assert.rejects(
        () => globalThis.updateConcept(id, { description: "Mine 3" }, { definitionEdit: conflicted }),
        error => !changedElsewhere(error) && /needs a decision/.test(error.message),
        "the editor's own refused row is a decision, not another tab's change");

    /* Once that row has left the queue, the session's claim on it is gone and
     * the newer text is someone else's again. */
    globalThis.prksSync = { store: newStore() };
    await assert.rejects(
        () => globalThis.updateConcept(id, { description: "Mine 3" }, { definitionEdit: conflicted }),
        changedElsewhere);
}

/* Nikola's mixed-read case: the state read is live (revision 3) while the
 * Concept detail fell back to its cache (text of revision 2). The base must
 * pair text and revision from ONE read, before and after the network heals. */
async function aMixedLiveAndCachedReadNeverPairsOldTextWithANewRevision() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "3".repeat(32);
    const server = installMovableConcept(id, "New", 3);
    server.shown = "Old";

    const session = await globalThis.prksBeginConceptDefinitionEdit(id);
    assert.equal(session.value, "New", "the editor shows the text its revision stands for");
    assert.deepEqual(session.base, fieldBase(3, "New"));

    /* The network heals; the save is measured against the same pair. */
    server.shown = null;
    await globalThis.updateConcept(id, { description: "New, edited" }, { definitionEdit: session });
    const rows = await rowsFor(store, "SET_CONCEPT_FIELD");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].base_revision, 3);
    assert.equal(rows[0].payload.value, "New, edited");

    /* A session that somehow holds old text on the current revision (opened
     * before this fix) cannot say what its save replaces. */
    const store2 = newStore();
    globalThis.prksSync = { store: store2 };
    const incoherent = { concept_id: id, value: "Old",
        base: fieldBase(3, "Old"), expected: { description: null } };
    await assert.rejects(
        () => globalThis.updateConcept(id, { description: "Old, edited" },
            { definitionEdit: incoherent }),
        changedElsewhere, "one revision, two texts: refuse rather than overwrite New");
    assert.equal((await rowsFor(store2, "SET_CONCEPT_FIELD")).length, 0);

    /* A state cached before it carried the text has no knowable base. */
    globalThis.prksOfflineReadEntity = async (kind, entityId) => (kind === "concept-state"
        ? { value: { concept_id: entityId, fields: { description: { revision: 3 } },
            identity: { name: "Systems", aliases: [] }, identity_revision: 0,
            parent_ids: [], parents_revision: 0 }, source: "cache" }
        : { value: { id: entityId, name: "Systems", description: "Old" }, source: "cache" });
    assert.equal(await globalThis.prksBeginConceptDefinitionEdit(id), null);
}

async function theStoreRefusesAForeignRow() {
    const store = newStore();
    const id = "C-" + "8".repeat(32);
    const mine = await store.saveConceptFields(id, { description: "Mine" }, fieldBase(1, "Old"),
        { description: null });
    await assert.rejects(
        () => store.saveConceptFields(id, { description: "Other" }, fieldBase(1, "Old"),
            { description: null }),
        error => error.prksLocalStoreCode === "scope_busy" && error.prksBusyForeign === true &&
            error.prksBusyOpId === mine[0].op_id,
        "a row the caller did not name is someone else's");
    await store.saveConceptFields(id, { description: "Mine again" }, fieldBase(1, "Old"),
        { description: mine[0].op_id });
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD"))[0].payload.value, "Mine again");
    /* Callers that name nothing keep the old coalescing. */
    await store.saveConceptFields(id, { description: "Anyone" }, fieldBase(1, "Old"));
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD"))[0].payload.value, "Anyone");
    await assert.rejects(
        () => store.saveConceptFields(id, { description: "x" }, fieldBase(1, "Old"), { description: 7 }),
        error => error.prksLocalStoreCode === "invalid_envelope");
}

async function anEditorWithNoKnownBaseDoesNotOpen() {
    globalThis.prksSync = { store: newStore() };
    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "unavailable" });
    assert.equal(await globalThis.prksBeginConceptDefinitionEdit("C-" + "9".repeat(32)), null);
    globalThis.prksSync = { store: { listOperations: async () => { throw new Error("blocked"); } } };
    installMovableConcept("C-" + "9".repeat(32), "Known", 1);
    assert.equal(await globalThis.prksBeginConceptDefinitionEdit("C-" + "9".repeat(32)), null,
        "an unreadable queue is not an empty one");
}

/** An acknowledgement whose text write fails must not publish its revision:
 * the cached base would pair the new revision with the old text (#568). */
async function aFailedTextWriteDoesNotPublishTheRevision() {
    const id = "C-" + "4".repeat(32);
    /* The cached text was read before the operation, so the ACK proves it stale and writes it. */
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const state = globalThis.prksNewConceptState(id, { name: "Systems" });
    state.fields.description = { value: "Old", revision: 2 };
    await cache.putEntity("concept", id, { id: id, name: "Systems", description: "Old" });
    await cache.putEntity("concept-state", id, state);
    const watermark = (await cache.getEntity("concept", id)).readOrder;
    let failText = true;
    hookCache(cache, "putEntity", ([kind]) => {
        if (kind === "concept" && failText) throw new Error("quota");
    });
    const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: readOrder.syncOrder,
        prksRequest: async () => { throw new Error("no reads in this scenario"); } });
    const ack = { code: "ACKNOWLEDGED", concept_id: id, field: "description",
        changed: true, server_revision: 3, value_omitted: true };
    const op = readOrder.operation({ entity_id: id, payload: { field: "description", value: "New" } });

    assert.equal(await offline.reconcileConceptField(ack, op), false,
        "the acknowledgement stays unreconciled, so it is retried");
    assert.deepEqual((await cache.getEntity("concept-state", id)).value.fields.description,
        { value: "Old", revision: 2 }, "the base did not move past the text shown");
    assert.equal((await cache.getEntity("concept", id)).value.description, "Old");

    failText = false;
    assert.equal(await offline.reconcileConceptField(ack, op), true);
    assert.equal((await cache.getEntity("concept", id)).value.description, "New");
    assert.deepEqual((await cache.getEntity("concept", id)).readOrder, watermark,
        "the recovered patch keeps the read order of the text it rewrote, not a fresh one");
    assert.deepEqual((await cache.getEntity("concept-state", id)).value.fields.description,
        { value: "New", revision: 3 }, "the retry moves the base, text and revision together");
}

async function theDefinitionIsNotTheIdentity() {
    const store = newStore();
    const id = "C-" + "B".repeat(32);
    await store.saveConceptFields(id, { description: "A definition." }, fieldBase(0));
    await store.setConceptIdentity(id, "Renamed", [], identityBase("Systems", [], 0));
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD")).length, 1);
    assert.equal((await rowsFor(store, "SET_CONCEPT_IDENTITY")).length, 1,
        "two independent decisions, two conflict units");

    await assert.rejects(
        () => store.saveConceptFields(id, { name: "Nope" }, { name: { value: "", revision: 0 } }),
        error => error.prksLocalStoreCode === "unknown_field",
        "the name is not a field -- it belongs to the identity aggregate");
}

/* ---- identity ---- */

async function theIdentityIsOneDecision() {
    const store = newStore();
    const id = "C-" + "C".repeat(32);
    const base = identityBase("Emergence", [], 4);

    const renamed = await store.setConceptIdentity(id, "Emergent behaviour", [], base);
    assert.equal(renamed.base_revision, 4);
    assert.deepEqual(renamed.payload, { name: "Emergent behaviour", aliases: [] });

    /* An alias edit REPLACES the pending rename rather than queueing beside it:
     * both describe the same scope, and the server would add the old name to
     * the very set the second one is choosing. */
    await store.setConceptIdentity(id, "Emergence", ["Self-organization"], base);
    const rows = await rowsFor(store, "SET_CONCEPT_IDENTITY");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload.aliases, ["Self-organization"]);

    /* Back to exactly what was acknowledged: zero operations. */
    await store.setConceptIdentity(id, "Emergence", [], base);
    assert.equal((await rowsFor(store, "SET_CONCEPT_IDENTITY")).length, 0);
}

async function aPendingRenameReachesEverySurfaceThatNamesIt() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "D".repeat(32);
    await store.setConceptIdentity(id, "Emergent behaviour", ["Emergence"],
        identityBase("Emergence", [], 0));
    const ops = await store.listOperations();

    const vocabulary = globalThis.prksEffectiveConcepts(
        [{ id: id, name: "Emergence", aliases: [] }], ops);
    assert.equal(vocabulary[0].name, "Emergent behaviour");
    assert.deepEqual(vocabulary[0].aliases, ["Emergence"],
        "the alias set travels with the name, because it is the same decision");

    /* A route fills the map that chips render from before it paints. */
    globalThis.prksRefreshPendingWorkMetadata = async () => {};
    await globalThis.prksHydratePendingWorkMetadata();
    const chips = globalThis.prksApplyPendingConceptNames([{ id: id, name: "Emergence" }]);
    assert.equal(chips[0].name, "Emergent behaviour");
}

async function aRefusedRenameNamesNothingAndTheNextRenameReplacesIt() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "B".repeat(31) + "7";
    const base = identityBase("Emergence", [], 3);
    const refused = await store.setConceptIdentity(id, "Systems", ["Emergence"], base);
    await store.updateOperationSyncState(refused.op_id,
        { status: "conflict", server_result: { code: "CONCEPT_EXISTS" } });
    let ops = await store.listOperations();
    const rows = [{ id: id, name: "Emergence", aliases: [] }];
    assert.equal(globalThis.prksEffectiveConcepts(rows, ops)[0].name, "Emergence",
        "the server kept the old name, so PRKS shows it");
    await globalThis.prksRefreshPendingConceptNames();
    assert.equal(globalThis.prksApplyPendingConceptNames([{ id: id, name: "Emergence" }])[0].name,
        "Emergence", "chips show the kept name too");

    const next = await store.setConceptIdentity(id, "Emergent order", ["Emergence"], base, null);
    ops = await store.listOperations();
    assert.deepEqual(ops.map(r => r.op_id), [next.op_id], "the next rename replaces the refused one");
    assert.equal(ops[0].status, "pending");

    /* A rename refused for a revision is a decision, not a taken name. */
    await store.updateOperationSyncState(next.op_id,
        { status: "conflict", server_result: { code: "REVISION_CONFLICT", current_revision: 4,
            current_value: "Emergence" } });
    ops = await store.listOperations();
    assert.equal(globalThis.prksEffectiveConcepts(rows, ops)[0].name, "Emergent order");
    await assert.rejects(store.setConceptIdentity(id, "Other", ["Emergence"], base),
        err => err.prksLocalStoreCode === "scope_busy");
}

async function anIdentityEditSurvivesAReload() {
    const store = newStore();
    const id = "C-" + "E".repeat(32);
    await store.setConceptIdentity(id, "Renamed", ["Old"], identityBase("Old", [], 2));
    /* A second store over the SAME durable database is what a reload is. */
    const rows = await store.listOperations();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.name, "Renamed");
    assert.deepEqual(rows[0].payload.aliases, ["Old"]);
    assert.equal(rows[0].base_revision, 2, "and it still knows what it was measured against");
}

/* ---- hierarchy ---- */

async function theParentSetIsASet() {
    const store = newStore();
    const id = "C-" + "F".repeat(32);
    const base = parentsBase(["C-1", "C-2"], 5);

    /* The same parents in a different order is the SAME choice, so nothing is
     * queued -- two devices that picked these parents agreed. */
    assert.equal(await store.setConceptParents(id, ["C-2", "C-1"], base), null);

    const changed = await store.setConceptParents(id, ["C-3"], base);
    assert.deepEqual(changed.payload.parent_ids, ["C-3"]);
    assert.equal(changed.base_revision, 5);

    /* A second reparent replaces the first: one structural judgement. */
    await store.setConceptParents(id, ["C-4"], base);
    const rows = await rowsFor(store, "SET_CONCEPT_PARENTS");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload.parent_ids, ["C-4"]);

    /* Back to exactly the acknowledged set (any order) cancels: A → B → A
     * never sent is ZERO operations -- same cancel contract as the definition. */
    assert.equal(await store.setConceptParents(id, ["C-2", "C-1"], base), null);
    assert.equal((await rowsFor(store, "SET_CONCEPT_PARENTS")).length, 0);
}

/* A refused hierarchy is no overlay, and the next edit replaces it. */
async function refusedParentsShowNowhere() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const [id, child] = ["A", "B"].map(c => "C-" + c.repeat(32));
    const page = async () => globalThis.prksEffectiveConceptDetail(
        { id: id, name: "One", parents: [{ id: "C-1", name: "Kept" }], children: [{ id: child, name: "Two" }] },
        await store.listOperations(), [{ id: child, name: "Two" }]).parents.map(p => p.id);
    const row = await store.setConceptParents(id, [child], parentsBase(["C-1"], 1));
    assert.deepEqual(await page(), [child]);
    for (const code of ["CONCEPT_CYCLE", "PARENT_NOT_FOUND"]) {
        await store.updateOperationSyncState(row.op_id, { status: "conflict", server_result: { code } });
        assert.deepEqual(await page(), ["C-1"], code + " shows the parents the server kept");
    }
    const next = await store.setConceptParents(id, ["C-1", "C-2"], parentsBase(["C-1"], 1));
    assert.deepEqual((await store.listOperations()).map(r => r.op_id), [next.op_id]);

    /* Two hierarchies are a decision for the user, not a rule. */
    await store.updateOperationSyncState(next.op_id,
        { status: "conflict", server_result: { code: "REVISION_CONFLICT", current_revision: 2 } });
    await assert.rejects(store.setConceptParents(id, ["C-3"], parentsBase(["C-1"], 1)),
        err => err.prksLocalStoreCode === "scope_busy");
}

async function onlyParentsTheServerCanAcceptAreOffered() {
    const store = newStore();
    const rows = [
        { id: "C-top", name: "Top", parents: [] },
        { id: "C-self", name: "Self", parents: [{ id: "C-top", name: "Top" }] },
        { id: "C-kid", name: "Kid", parents: [{ id: "C-self", name: "Self" }] },
        { id: "C-grandkid", name: "Grandkid", parents: [] },
        { id: "C-free", name: "Free", parents: [{ id: "C-kid", name: "Kid" }] },
    ];
    await store.setConceptParents("C-grandkid", ["C-kid"], parentsBase([], 0));
    await store.setConceptParents("C-free", [], parentsBase(["C-kid"], 1));
    const ops = await store.listOperations();
    const offered = chosen => globalThis.prksConceptParentChoices(rows, ops, "C-self", chosen).map(r => r.id);
    assert.deepEqual(offered([]), ["C-top", "C-free"], "not itself, and none below it, unsent edits included");
    assert.deepEqual(offered(["C-top"]), ["C-free"], "not one it is under already");
}

async function aParentChangeKeepsTheOtherParents() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "F".repeat(31) + "1";
    installCachedConcept(id, { description: "", descriptionRevision: 0, parent_ids: ["C-1", "C-2"], parentsRevision: 5 });
    const queued = async () => (await rowsFor(store, "SET_CONCEPT_PARENTS")).map(r => r.payload.parent_ids);
    await globalThis.changeConceptParents(id, { add: "C-3" });
    assert.deepEqual(await queued(), [["C-1", "C-2", "C-3"]]);
    await globalThis.changeConceptParents(id, { remove: "C-1" });
    assert.deepEqual(await queued(), [["C-2", "C-3"]], "the unsent change counts");
    await globalThis.changeConceptParents(id, { remove: "C-3" });
    await globalThis.changeConceptParents(id, { add: "C-1" });
    assert.deepEqual(await queued(), [], "back to the acknowledged set");
}

async function parentChangesFromTwoTabsAreBothKept() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "F".repeat(31) + "2";
    const cached = (parent_ids, parentsRevision) =>
        installCachedConcept(id, { description: "", descriptionRevision: 0, parent_ids, parentsRevision });
    cached(["C-1"], 5);
    const read = globalThis.prksOfflineReadEntity;
    globalThis.prksOfflineReadEntity = async (kind, entityId) => {
        const state = await read(kind, entityId);
        await store.setConceptParents(id, ["C-1", "C-2"], parentsBase(["C-1"], 5));
        return state;
    };
    await globalThis.changeConceptParents(id, { add: "C-3" });
    const queued = async () => (await rowsFor(store, "SET_CONCEPT_PARENTS"))
        .map(r => [r.payload.parent_ids, r.base_revision]);
    assert.deepEqual(await queued(), [[["C-1", "C-2", "C-3"], 5]], "the other tab's parent stays");

    cached(["C-1", "C-4"], 6);
    await globalThis.changeConceptParents(id, { remove: "C-2" });
    assert.deepEqual(await queued(), [[["C-1", "C-3"], 5]],
        "on the base it was chosen on, so the server refuses to drop C-4");
}

/* Same as definition cancel: the deleted E2E called putConceptParents. Store
 * same-set arithmetic is necessary but not sufficient — exercise the real
 * api.js wrapper against a cached acknowledged parent set. */
async function theParentSetCancelGoesThroughApiWrapper() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "F".repeat(31) + "0";
    installCachedConcept(id, {
        description: "",
        descriptionRevision: 0,
        parent_ids: ["C-1", "C-2"],
        parentsRevision: 5,
    });

    await globalThis.putConceptParents(id, ["C-2", "C-1"]);
    assert.equal((await rowsFor(store, "SET_CONCEPT_PARENTS")).length, 0,
        "production putConceptParents treats order-insensitive same set as no intent");

    await globalThis.putConceptParents(id, ["C-3"]);
    assert.equal((await rowsFor(store, "SET_CONCEPT_PARENTS")).length, 1);

    await globalThis.putConceptParents(id, ["C-2", "C-1"]);
    assert.equal((await rowsFor(store, "SET_CONCEPT_PARENTS")).length, 0,
        "production putConceptParents A→B→A cancel leaves no intent");
}

async function aConceptCannotBeItsOwnParent() {
    const store = newStore();
    const id = "C-" + "1".repeat(32);
    await assert.rejects(() => store.setConceptParents(id, [id], parentsBase([], 0)),
        error => error.prksLocalStoreCode === "invalid_envelope",
        "the one cycle this device can see for itself");
}

async function aPendingHierarchyShowsAtBothEnds() {
    const store = newStore();
    const parent = "C-" + "2".repeat(32);
    const child = "C-" + "3".repeat(32);
    await store.setConceptParents(child, [parent], parentsBase([], 0));
    const ops = await store.listOperations();
    const catalogue = [{ id: parent, name: "Systems" }, { id: child, name: "Emergence" }];

    /* The child names its new parent ... */
    const childDetail = globalThis.prksEffectiveConceptDetail(
        { id: child, name: "Emergence", parents: [], children: [] }, ops, catalogue);
    assert.deepEqual(childDetail.parents, [{ id: parent, name: "Systems" }]);

    /* ... and the parent gains the child, because it is one table seen from
     * two sides. */
    const parentDetail = globalThis.prksEffectiveConceptDetail(
        { id: parent, name: "Systems", parents: [], children: [] }, ops, catalogue);
    assert.deepEqual(parentDetail.children, [{ id: child, name: "Emergence" }]);

    /* Nothing is invented for a Concept whose name this device does not hold. */
    const blind = globalThis.prksEffectiveConceptDetail(
        { id: child, name: "Emergence", parents: [], children: [] }, ops, []);
    assert.deepEqual(blind.parents, []);
}

/* ---- deletion ---- */

async function deletingCancelsWhatWasNeverSent() {
    const store = newStore();
    const id = "C-" + "4".repeat(32);
    const other = "C-" + "5".repeat(32);
    await store.saveConceptFields(id, { description: "Doomed" }, fieldBase(0));
    const assigned = await store.setConceptParents(other, [id], parentsBase([], 0));

    const deletion = await store.deleteConcept(id);
    assert.equal((await rowsFor(store, "SET_CONCEPT_FIELD")).length, 0);
    assert.equal((await rowsFor(store, "SET_CONCEPT_PARENTS")).length, 1,
        "another Concept's choice of it is not the deletion's to cancel: a refused "
        + "deletion must leave that choice standing");
    assert.deepEqual(deletion.depends_on, []);
    assert.equal(await deleteReady(store, deletion), false, "that choice is sent first");
    assert.equal(deletion.base_revision, null, "destruction addresses an identity");
}

async function deletingAParentKeepsTheOtherParentsOfAPendingSet() {
    const store = newStore();
    const p = "C-" + "B".repeat(32);
    const q = "C-" + "C".repeat(32);
    const r = "C-" + "D".repeat(32);
    const c = "C-" + "E".repeat(32);
    const set = await store.setConceptParents(c, [p, q], parentsBase([p, r], 3));

    const deletion = await store.deleteConcept(p);
    const rows = await rowsFor(store, "SET_CONCEPT_PARENTS");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload.parent_ids, [p, q],
        "the set is sent unchanged: P's edge goes only if P's deletion succeeds");
    assert.equal(rows[0].base_revision, 3);
    assert.deepEqual(deletion.depends_on, [],
        "the set's success is not a prerequisite: a conflicted or discarded set "
        + "must not strand the deletion");
    assert.equal(await deleteReady(store, deletion), false);
    await store.updateOperationSyncState(set.op_id, { status: "syncing" });
    assert.equal(await deleteReady(store, deletion), false);
    await store.updateOperationSyncState(set.op_id, { status: "conflict" });
    assert.equal(await deleteReady(store, deletion), true, "a conflict releases it");

    /* A set that drops P no longer holds P's deletion back. */
    const edit = newStore();
    await edit.setConceptParents(c, [p, q], parentsBase([p, r], 3));
    const editDelete = await edit.deleteConcept(p);
    await edit.setConceptParents(c, [q, r], parentsBase([p, r], 3));
    assert.equal(await deleteReady(edit, editDelete), true);

    /* Cancelling it, by choosing the base again, frees the deletion. */
    const cancel = newStore();
    await cancel.setConceptParents(c, [p, q, r], parentsBase([r], 3));
    const cancelDelete = await cancel.deleteConcept(p);
    assert.equal(await cancel.setConceptParents(c, [r], parentsBase([r], 3)), null);
    assert.equal(await deleteReady(cancel, cancelDelete), true);

    /* A Concept created here and never sent only leaves the other set, which
     * no longer waits for its creation. */
    const local = newStore();
    const created = await local.createConcept({ name: "Typed here" });
    const waiting = await local.setConceptParents(c, [created.entity_id, q], parentsBase([], 0));
    assert.deepEqual(waiting.depends_on, [created.op_id]);
    assert.equal(await local.deleteConcept(created.entity_id), null);
    const left = await local.listOperations();
    assert.equal(left.length, 1);
    assert.equal(left[0].op_id, waiting.op_id);
    assert.deepEqual(left[0].payload.parent_ids, [q]);
    assert.deepEqual(left[0].depends_on, []);

    /* ... and a set whose only change was that Concept is cancelled. */
    const solo = newStore();
    const made = await solo.createConcept({ name: "Only here" });
    await solo.setConceptParents(c, [made.entity_id, r], parentsBase([r], 3));
    assert.equal(await solo.deleteConcept(made.entity_id), null);
    assert.deepEqual(await solo.listOperations(), []);

    /* Deleting the second parent while the first deletion waits on the set
     * keeps both deletions behind it. */
    const twice = newStore();
    await twice.setConceptParents(c, [p, q], parentsBase([], 0));
    await twice.deleteConcept(p);
    await twice.deleteConcept(q);
    for (const row of await rowsFor(twice, "DELETE_CONCEPT")) {
        assert.equal(await deleteReady(twice, row), false);
    }
}

async function aParentSetStuckBehindARefusedCreationDoesNotHoldADeletion() {
    const store = newStore();
    const p = "C-" + "F".repeat(32);
    const c = "C-" + "1".repeat(32);
    const q = await store.createConcept({ name: "Taken elsewhere" });
    const set = await store.setConceptParents(c, [p, q.entity_id], parentsBase([], 0));
    const deletion = await store.deleteConcept(p);
    assert.equal(await deleteReady(store, deletion), false, "the set can still send");

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        if (body.operation === "CREATE_CONCEPT") {
            return { ok: false, status: 409, json: async () =>
                ({ code: "CONCEPT_EXISTS", concept_id: body.entity_id }) };
        }
        return { ok: true, status: 200, json: async () =>
            ({ code: "ACKNOWLEDGED", concept_id: body.entity_id, changed: true }) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ["CREATE_CONCEPT", "DELETE_CONCEPT"],
        "a set that cannot send until the refused creation is resolved does not hold P's deletion");
    const left = await store.listOperations();
    const kept = left.find(r => r.op_id === set.op_id);
    assert.ok(kept, "the parent edit stays for the user to resolve");
    assert.equal(kept.status, "pending");
    assert.equal(left.find(r => r.op_id === q.op_id).status, "conflict");
}

async function aSentParentAssignmentIsWaitedForRatherThanRewritten() {
    const store = newStore();
    const id = "C-" + "6".repeat(32);
    const other = "C-" + "7".repeat(32);
    const assigned = await store.setConceptParents(other, [id], parentsBase([], 0));
    await store.updateOperationSyncState(assigned.op_id, { status: "syncing" });

    const deletion = await store.deleteConcept(id);
    assert.equal((await rowsFor(store, "SET_CONCEPT_PARENTS")).length, 1,
        "a row that may already be on the wire stays immutable");
    assert.equal(await deleteReady(store, deletion), false,
        "so the deletion is ordered behind it instead");
}

async function aDeletionWaitsForWhatMayAlreadyBeSent() {
    const store = newStore();
    const id = "C-" + "6".repeat(31) + "1";
    const [field] = await store.saveConceptFields(id, { description: "On the wire" }, fieldBase(0));
    await store.updateOperationSyncState(field.op_id, { status: "syncing" });
    const parents = await store.setConceptParents(id, ["C-" + "7".repeat(32)], parentsBase([], 0));

    const deletion = await store.deleteConcept(id);
    const left = await store.listOperations();
    assert.deepEqual(left.map(row => row.operation).sort(), ["DELETE_CONCEPT", "SET_CONCEPT_FIELD"],
        "only the change that never left is cancelled");
    assert.equal(left.some(row => row.op_id === parents.op_id), false);
    assert.deepEqual(deletion.depends_on, [field.op_id]);
}

/* A Graph snapshot is what the server computed. A name, an alias or a creation
 * can change which notes name a Concept, so the snapshot goes. */
async function aGraphSnapshotIsDroppedWhenReferencesCanResolveDifferently() {
    const id = "C-" + "3".repeat(32);
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const graphs = ["research-graph-core", "research-graph-people"];
    const fill = () => Promise.all(graphs.map(kind => cache.putEntity(kind, "snapshot", { nodes: [], edges: [] })));
    const offline = createPrksOfflineRuntime({ store: cache, window: null, syncOrder: readOrder.syncOrder,
        prksRequest: async () => { throw new Error("no reads in this scenario"); } });
    const identify = (name, aliases, changed) => offline.reconcileConceptIdentity(
        { code: "ACKNOWLEDGED", concept_id: id, changed, server_revision: 1, name, aliases },
        readOrder.operation({ entity_id: id, payload: { name, aliases } }));
    const held = async kind => ((await cache.getEntity(kind, "snapshot")) || { value: null }).value;

    for (const [name, aliases, changed] of [["Emergence", [], true], ["Systems", ["ST"], true], ["Systems", ["ST"], false]]) {
        await fill();
        assert.equal(await identify(name, aliases, changed), true);
        await settle();
        for (const kind of graphs) assert.equal(await held(kind) === null, changed, kind + " after " + name);
    }

    await cache.putList("concepts:index", []);
    const created = "C-" + "3".repeat(31) + "5";
    assert.equal(await offline.reconcileCreatedConcept({ code: "ACKNOWLEDGED", concept_id: created, changed: true,
        concept: { id: created, name: "New", description: "" } },
    readOrder.operation({ entity_id: created, payload: { name: "New", description: "" } })), true);
    await settle();
    assert.equal(await held("research-graph-core"), null, "the snapshot was computed before the Concept existed");
}

async function deletingAConceptCreatedHereFoldsItAway() {
    const store = newStore();
    const created = await store.createConcept({ name: "Typed by accident" });
    await store.saveConceptFields(created.entity_id, { description: "oops" }, fieldBase(0));
    assert.equal(await store.deleteConcept(created.entity_id), null);
    assert.deepEqual(await store.listOperations(), [],
        "nothing about this Concept should ever reach the server");
}

async function aPendingDeletionIsATombstone() {
    const store = newStore();
    const id = "C-" + "8".repeat(32);
    await store.deleteConcept(id);
    const ops = await store.listOperations();
    assert.deepEqual(globalThis.prksEffectiveConcepts([{ id: id, name: "Emergence" }], ops), [],
        "hidden, with nothing acknowledged destroyed");

    /* And it stops being anyone's parent or child on screen. */
    const detail = globalThis.prksEffectiveConceptDetail(
        { id: "C-9", name: "Other", parents: [{ id: id, name: "Emergence" }],
          children: [{ id: id, name: "Emergence" }] }, ops, []);
    assert.deepEqual(detail.parents, []);
    assert.deepEqual(detail.children, []);

    await assert.rejects(
        () => store.setConceptIdentity(id, "Renamed", [], identityBase("Emergence", [], 0)),
        error => error.prksLocalStoreCode === "entity_deleted");
    await assert.rejects(
        () => store.setConceptParents("C-OTHER", [id], parentsBase([], 0)),
        error => error.prksLocalStoreCode === "entity_deleted",
        "nor may it be chosen as a parent while it is being deleted");
}

async function aRefusedDeletionStopsHidingTheConcept() {
    /* The other half of the tombstone contract, and the easy one to miss. A
     * deletion hides its Concept while the server has not answered. Once the
     * server REFUSES -- `CONCEPT_IN_USE`, because notes still name it -- the
     * Concept must come back: the refusal is the server saying it is still
     * there, and a library that kept hiding it would disagree with both the
     * server and the Diagnostics entry explaining why. */
    const store = newStore();
    const id = "C-" + "A".repeat(31) + "9";
    const deletion = await store.deleteConcept(id);
    const rows = [{ id: id, name: "Emergence" }];

    let ops = await store.listOperations();
    assert.deepEqual(globalThis.prksEffectiveConcepts(rows, ops), [],
        "hidden while the answer is still owed");

    /* A transport failure is NOT an answer: the delete may still land, so it
     * goes on hiding. */
    await store.updateOperationSyncState(deletion.op_id,
        { status: "pending", last_error: "Sync failed; retry scheduled." });
    ops = await store.listOperations();
    assert.deepEqual(globalThis.prksEffectiveConcepts(rows, ops), [],
        "a failed attempt is not a refusal");

    await store.updateOperationSyncState(deletion.op_id,
        { status: "conflict", server_result: { code: "CONCEPT_IN_USE" } });
    ops = await store.listOperations();
    assert.deepEqual(globalThis.prksEffectiveConcepts(rows, ops).map(r => r.id), [id],
        "refused, so the Concept is visible again");

    /* And the conflict itself survives being visible -- the user still has a
     * decision to make. */
    const conflicted = (await store.listOperations())
        .filter(r => r.status === "conflict");
    assert.equal(conflicted.length, 1);
    assert.equal(conflicted[0].server_result.code, "CONCEPT_IN_USE");

    /* It also stops being anyone's phantom parent or child once refused. */
    const detail = globalThis.prksEffectiveConceptDetail(
        { id: "C-OTHER", name: "Other", parents: [{ id: id, name: "Emergence" }],
          children: [] }, ops, []);
    assert.deepEqual(detail.parents, [{ id: id, name: "Emergence" }]);
}

/* ---- bases ---- */

async function theBaseIsAcknowledgedAndNeverGuessed() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const created = await store.createConcept({ name: "Systems", description: "A definition." });
    const ops = await store.listOperations();

    const identity = await globalThis.prksAcknowledgedConceptIdentity(created.entity_id, ops);
    assert.deepEqual(identity, { name: "Systems", aliases: [], revision: 0 },
        "the construction payload IS the base, at a revision that is known");
    const parents = await globalThis.prksAcknowledgedConceptParents(created.entity_id, ops);
    assert.deepEqual(parents, { parent_ids: [], revision: 0 });

    const base = await globalThis.prksAcknowledgedConceptFields(created.entity_id, ops);
    assert.equal(base.description.value, "A definition.");
    assert.equal(base.description.revision, 0);
    assert.deepEqual(
        globalThis.prksDirtyConceptFields(created.entity_id,
            { description: "A definition." }, base, ops), {},
        "reopening the form and saving changes nothing");

    globalThis.prksOfflineReadEntity = async () => ({ value: null, source: "unavailable" });
    assert.equal(await globalThis.prksAcknowledgedConceptIdentity("C-UNKNOWN", ops), null,
        "guessing a revision would silently overwrite another device");
    assert.equal(await globalThis.prksAcknowledgedConceptParents("C-UNKNOWN", ops), null);
    assert.equal(await globalThis.prksAcknowledgedConceptFields("C-UNKNOWN", ops), null);

    globalThis.prksOfflineReadEntity = async () => { throw new Error("cache read failed"); };
    assert.equal(await globalThis.prksAcknowledgedConceptIdentity("C-UNKNOWN", ops), null);
    assert.equal(await globalThis.prksAcknowledgedConceptParents("C-UNKNOWN", ops), null);
    assert.equal(await globalThis.prksAcknowledgedConceptFields("C-UNKNOWN", ops), null);
}

/* Rename saves from the identity session its prompt opened on: it keeps the
 * unsent alias set that session showed and the revision it was typed on, and
 * never replaces a row another tab queued meanwhile, even when the queue
 * read before the store write missed it. */
async function aRenameSavesFromItsPromptSession() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "E".repeat(32);
    installCachedConcept(id, {});
    const aliases = await globalThis.prksBeginConceptAliasesEdit(id);
    await globalThis.putConceptAliases(id, ["Alt"], { aliasesEdit: aliases });
    const prompt = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.deepEqual(prompt.value, ["Alt"], "the prompt opens on the unsent alias set");
    await globalThis.updateConcept(id, { name: "Renamed" }, { identityEdit: prompt });
    let rows = await rowsFor(store, "SET_CONCEPT_IDENTITY");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload, { name: "Renamed", aliases: ["Alt", "Systems"] },
        "the rename keeps the unsent aliases, and the name it showed as an alias");
    assert.equal(rows[0].base_revision, 0);
    await assert.rejects(globalThis.updateConcept(id, { name: "No session" }), /needs the identity its prompt opened on/);
    /* Refused before any write: a definition sent with it is not queued. */
    const queued = await store.listOperations();
    await assert.rejects(globalThis.updateConcept(id, { description: "Sent with a rename", name: "No session" }),
        /needs the identity its prompt opened on/);
    assert.deepEqual(await store.listOperations(), queued, "a rename without its session writes nothing");

    const stale = await globalThis.prksBeginConceptAliasesEdit(id);
    const other = await globalThis.prksBeginConceptAliasesEdit(id);
    await globalThis.updateConcept(id, { name: "Other tab" }, { identityEdit: other });
    const before = await store.listOperations();
    const read = globalThis.prksDurableOperationsOrNone;
    /* The queue as it was when the stale prompt's Save began. */
    const seen = rows;
    globalThis.prksDurableOperationsOrNone = async () => seen;
    try {
        await assert.rejects(globalThis.updateConcept(id, { name: "Stale tab" }, { identityEdit: stale }),
            changedElsewhere, "the store refuses a row another tab queued after the queue was read");
    } finally {
        globalThis.prksDurableOperationsOrNone = read;
    }
    assert.deepEqual(await store.listOperations(), before);
    rows = await rowsFor(store, "SET_CONCEPT_IDENTITY");
    assert.equal(rows[0].payload.name, "Other tab");
}

/* What an editor showed can change under it before Save: the unsent edit it
 * opened on is acknowledged, refused, discarded or replaced, the
 * acknowledged value moves, or the page refreshes. A Save MUST go on from
 * an acknowledgement of what it showed, and MUST be refused when PRKS no
 * longer holds it (#1556 lessons). */
async function everyConceptSessionFollowsTheEditItShowed() {
    const id = "C-" + "F".repeat(32);
    const setup = function () {
        const store = newStore();
        globalThis.prksSync = { store: store };
        const server = { description: "A", descriptionRevision: 1,
            name: "Systems", aliases: [], identityRevision: 1 };
        globalThis.prksOfflineReadEntity = async (kind, entityId) => {
            if (entityId !== id) return { value: null, source: "unavailable" };
            if (kind === "concept-state") {
                return { value: { concept_id: id,
                    fields: { description: { value: server.description, revision: server.descriptionRevision } },
                    identity: { name: server.name, aliases: server.aliases.slice() },
                    identity_revision: server.identityRevision,
                    parent_ids: [], parents_revision: 0 }, source: "server" };
            }
            if (kind === "concept") {
                return { value: { id, name: server.name, description: server.description,
                    aliases: server.aliases.slice() }, source: "server" };
            }
            return { value: null, source: "unavailable" };
        };
        const queued = async operation => (await rowsFor(store, operation))
            .map(op => ({ payload: op.payload, base: op.base_revision }));
        return { store, server, queued };
    };
    const settleRow = async (store, operation, status) => {
        const [row] = await rowsFor(store, operation);
        await store.updateOperationSyncState(row.op_id, { status: status });
        if (status === "acknowledged") await store.deleteAcknowledgedOperation(row.op_id);
        return row;
    };
    const describe = (session, text) => globalThis.updateConcept(id, { description: text },
        { definitionEdit: session });
    const alias = (session, list) => globalThis.putConceptAliases(id, list, { aliasesEdit: session });
    const busy = error => !changedElsewhere(error) && /syncing|decision|resolution/.test(error.message);

    /* ---- the Definition editor ---- */
    let t = setup();
    await describe(await globalThis.prksBeginConceptDefinitionEdit(id), "B");
    let session = await globalThis.prksBeginConceptDefinitionEdit(id);
    await settleRow(t.store, "SET_CONCEPT_FIELD", "acknowledged");
    Object.assign(t.server, { description: "B", descriptionRevision: 2 });
    await describe(session, "C");
    assert.deepEqual(await t.queued("SET_CONCEPT_FIELD"), [{ payload: { field: "description", value: "C" }, base: 2 }],
        "acknowledged before Save: measured from that acknowledgement");

    t = setup();
    await describe(await globalThis.prksBeginConceptDefinitionEdit(id), "B");
    session = await globalThis.prksBeginConceptDefinitionEdit(id);
    let row = await settleRow(t.store, "SET_CONCEPT_FIELD", "conflict");
    await assert.rejects(describe(session, "C"), busy, "refused before Save: the row needs a decision");
    await t.store.resolveConflict(row.op_id, false);
    await assert.rejects(describe(session, "C"), changedElsewhere,
        "discarded before Save: PRKS no longer holds the text the editor showed");
    assert.deepEqual(await t.queued("SET_CONCEPT_FIELD"), []);

    t = setup();
    await describe(await globalThis.prksBeginConceptDefinitionEdit(id), "B");
    session = await globalThis.prksBeginConceptDefinitionEdit(id);
    await describe(await globalThis.prksBeginConceptDefinitionEdit(id), "D");
    await assert.rejects(describe(session, "C"), changedElsewhere, "replaced by another tab");
    assert.deepEqual((await t.queued("SET_CONCEPT_FIELD")).map(r => r.payload.value), ["D"]);

    t = setup();
    await describe(await globalThis.prksBeginConceptDefinitionEdit(id), "B");
    session = await globalThis.prksBeginConceptDefinitionEdit(id);
    Object.assign(t.server, { description: "X", descriptionRevision: 2 });
    await describe(session, "C");
    assert.deepEqual(await t.queued("SET_CONCEPT_FIELD"), [{ payload: { field: "description", value: "C" }, base: 1 }],
        "moved under its own pending row: kept on the row's revision, so the server refuses it");

    t = setup();
    session = await globalThis.prksBeginConceptDefinitionEdit(id);
    await globalThis.prksBeginConceptDefinitionEdit(id);
    await describe(session, "C");
    assert.deepEqual(await t.queued("SET_CONCEPT_FIELD"), [{ payload: { field: "description", value: "C" }, base: 1 }],
        "a refresh during Edit leaves the pinned base");

    /* ---- the alias and Rename prompts ---- */
    t = setup();
    await alias(await globalThis.prksBeginConceptAliasesEdit(id), ["Other", "a  b", "Alt", "alt", "systems"]);
    assert.deepEqual((await t.queued("SET_CONCEPT_IDENTITY"))[0].payload,
        { name: "Systems", aliases: ["a b", "Alt", "Other"] },
        "the writer queues the identity as the server stores it: canonical, deduplicated by key, in its order");
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    await settleRow(t.store, "SET_CONCEPT_IDENTITY", "acknowledged");
    Object.assign(t.server, { aliases: ["a b", "Alt", "Other"], identityRevision: 2 });
    await alias(session, ["a b", "Alt", "Other", "Zeta"]);
    assert.deepEqual(await t.queued("SET_CONCEPT_IDENTITY"),
        [{ payload: { name: "Systems", aliases: ["a b", "Alt", "Other", "Zeta"] }, base: 2 }],
        "acknowledged before Save: measured from that acknowledgement");

    t = setup();
    await globalThis.updateConcept(id, { name: "Renamed" },
        { identityEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    assert.deepEqual(session.value, ["Systems"], "an unsent rename shows the old name as an alias, as the server keeps it");
    await settleRow(t.store, "SET_CONCEPT_IDENTITY", "acknowledged");
    Object.assign(t.server, { name: "Renamed", aliases: ["Systems"], identityRevision: 2 });
    await alias(session, ["Systems", "Other"]);
    assert.deepEqual(await t.queued("SET_CONCEPT_IDENTITY"),
        [{ payload: { name: "Renamed", aliases: ["Other", "Systems"] }, base: 2 }],
        "a rename acknowledged with the old name as an alias holds what the prompt showed");

    t = setup();
    await alias(await globalThis.prksBeginConceptAliasesEdit(id), ["Alt"]);
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    row = await settleRow(t.store, "SET_CONCEPT_IDENTITY", "conflict");
    await assert.rejects(alias(session, ["Alt", "Other"]), busy, "refused before Save: the row needs a decision");
    await assert.rejects(globalThis.updateConcept(id, { name: "Renamed" }, { identityEdit: session }),
        error => !changedElsewhere(error), "a Rename on the refused row is not changed elsewhere");
    await t.store.resolveConflict(row.op_id, false);
    await assert.rejects(alias(session, ["Alt", "Other"]), changedElsewhere,
        "discarded before Save: PRKS no longer holds the aliases the prompt showed");
    await assert.rejects(globalThis.updateConcept(id, { name: "Renamed" }, { identityEdit: session }),
        changedElsewhere, "and the Rename prompt likewise");
    assert.deepEqual(await t.queued("SET_CONCEPT_IDENTITY"), []);

    t = setup();
    await alias(await globalThis.prksBeginConceptAliasesEdit(id), ["Alt"]);
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    await alias(await globalThis.prksBeginConceptAliasesEdit(id), ["Theirs"]);
    await assert.rejects(alias(session, ["Alt", "Other"]), changedElsewhere, "replaced by another tab");

    t = setup();
    await alias(await globalThis.prksBeginConceptAliasesEdit(id), ["Alt"]);
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    Object.assign(t.server, { aliases: ["Moved"], identityRevision: 2 });
    await alias(session, ["Alt", "Other"]);
    assert.deepEqual(await t.queued("SET_CONCEPT_IDENTITY"),
        [{ payload: { name: "Systems", aliases: ["Alt", "Other"] }, base: 1 }],
        "moved under its own pending row: kept on the row's revision, so the server refuses it");

    t = setup();
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    await globalThis.prksBeginConceptAliasesEdit(id);
    await globalThis.updateConcept(id, { name: "Renamed" }, { identityEdit: session });
    assert.deepEqual(await t.queued("SET_CONCEPT_IDENTITY"), [{ payload: { name: "Renamed", aliases: ["Systems"] }, base: 1 }],
        "a refresh during the prompt leaves the pinned base");
}

/* The row a Save was measured on can leave the queue unseen: discarded
 * while the base cannot be read, or between the Save's queue read and its
 * write. Neither may let the Save go in at the stale revision. And two
 * unsent renames keep what the first one kept (#1562 review). */
async function aVanishedRowNeverLetsAStaleSaveIn() {
    const id = "C-" + "9".repeat(32);
    const setup = function () {
        const store = newStore();
        globalThis.prksSync = { store: store };
        const server = { description: "A", name: "Alpha", aliases: ["Beta"], readable: true };
        globalThis.prksOfflineReadEntity = async (kind, entityId) => {
            if (entityId !== id || !server.readable) return { value: null, source: "unavailable" };
            if (kind === "concept-state") {
                return { value: { concept_id: id, fields: { description: { value: server.description, revision: 1 } },
                    identity: { name: server.name, aliases: server.aliases.slice() }, identity_revision: 1,
                    parent_ids: [], parents_revision: 0 }, source: "server" };
            }
            if (kind === "concept") {
                return { value: { id, name: server.name, description: server.description,
                    aliases: server.aliases.slice() }, source: "server" };
            }
            return { value: null, source: "unavailable" };
        };
        return { store, server };
    };
    const discard = async (store, operation) => {
        const [row] = await rowsFor(store, operation);
        await store.updateOperationSyncState(row.op_id, { status: "conflict" });
        await store.resolveConflict(row.op_id, false);
    };

    /* Discarded while the base cannot be read: nothing proves the shown text. */
    let t = setup();
    await globalThis.updateConcept(id, { description: "B" },
        { definitionEdit: await globalThis.prksBeginConceptDefinitionEdit(id) });
    let session = await globalThis.prksBeginConceptDefinitionEdit(id);
    await discard(t.store, "SET_CONCEPT_FIELD");
    t.server.readable = false;
    await assert.rejects(globalThis.updateConcept(id, { description: "C" }, { definitionEdit: session }),
        changedElsewhere, "a definition whose row was discarded unseen is not saved at the stale revision");
    assert.deepEqual(await rowsFor(t.store, "SET_CONCEPT_FIELD"), []);

    t = setup();
    await globalThis.putConceptAliases(id, ["Beta", "Alt"],
        { aliasesEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    session = await globalThis.prksBeginConceptAliasesEdit(id);
    await discard(t.store, "SET_CONCEPT_IDENTITY");
    t.server.readable = false;
    await assert.rejects(globalThis.putConceptAliases(id, ["Beta", "Alt", "Other"], { aliasesEdit: session }),
        changedElsewhere, "an alias set whose row was discarded unseen is not saved at the stale revision");
    assert.deepEqual(await rowsFor(t.store, "SET_CONCEPT_IDENTITY"), []);

    /* Discarded between the Save's queue read and its write. */
    const read = globalThis.prksDurableOperationsOrNone;
    try {
        t = setup();
        await globalThis.updateConcept(id, { description: "B" },
            { definitionEdit: await globalThis.prksBeginConceptDefinitionEdit(id) });
        session = await globalThis.prksBeginConceptDefinitionEdit(id);
        let seen = await t.store.listOperations();
        globalThis.prksDurableOperationsOrNone = async () => seen;
        await discard(t.store, "SET_CONCEPT_FIELD");
        await assert.rejects(globalThis.updateConcept(id, { description: "C" }, { definitionEdit: session }),
            changedElsewhere, "the store refuses a definition whose row left after the queue was read");
        assert.deepEqual(await rowsFor(t.store, "SET_CONCEPT_FIELD"), []);

        t = setup();
        await globalThis.putConceptAliases(id, ["Beta", "Alt"],
            { aliasesEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
        session = await globalThis.prksBeginConceptAliasesEdit(id);
        seen = await t.store.listOperations();
        globalThis.prksDurableOperationsOrNone = async () => seen;
        await discard(t.store, "SET_CONCEPT_IDENTITY");
        await assert.rejects(globalThis.updateConcept(id, { name: "Gamma" }, { identityEdit: session }),
            changedElsewhere, "the store refuses a rename whose row left after the queue was read");
        assert.deepEqual(await rowsFor(t.store, "SET_CONCEPT_IDENTITY"), []);
    } finally {
        globalThis.prksDurableOperationsOrNone = read;
    }

    /* Alpha (alias Beta) renamed to Beta, then to Gamma, both unsent: the
     * server would have kept Alpha and Beta as aliases. */
    t = setup();
    await globalThis.updateConcept(id, { name: "Beta" }, { identityEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    assert.deepEqual((await rowsFor(t.store, "SET_CONCEPT_IDENTITY"))[0].payload, { name: "Beta", aliases: ["Alpha"] });
    await globalThis.updateConcept(id, { name: "Gamma" }, { identityEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    const rows = await rowsFor(t.store, "SET_CONCEPT_IDENTITY");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload, { name: "Gamma", aliases: ["Alpha", "Beta"] },
        "the second rename keeps the alias the first one promoted and the name it showed");
}

/* A rename and an alias edit are one conflict unit: the alias edit, from a
 * session opened on the unsent rename, replaces it with both halves. An
 * alias save without a session would put the acknowledged name back over
 * the rename, so it is refused (#1562 review). */
async function aRenameAndAnAliasEditAreOneRow() {
    const store = newStore();
    globalThis.prksSync = { store: store };
    const id = "C-" + "8".repeat(32);
    installCachedConcept(id, {});
    await globalThis.updateConcept(id, { name: "First Rename" },
        { identityEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    await globalThis.putConceptAliases(id, ["Chosen Alias"],
        { aliasesEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    const rows = await rowsFor(store, "SET_CONCEPT_IDENTITY");
    assert.equal(rows.length, 1, "one scope, so the later decision replaces the earlier");
    assert.deepEqual(rows[0].payload, { name: "First Rename", aliases: ["Chosen Alias"] },
        "the alias edit keeps the unsent rename and sets the aliases it chose");
    assert.equal(rows[0].base_revision, 0);
    await assert.rejects(globalThis.putConceptAliases(id, ["Other"]), /needs the identity its editor opened on/);
    assert.deepEqual((await rowsFor(store, "SET_CONCEPT_IDENTITY"))[0].payload.name, "First Rename");
}

/* The alias limit holds for what is queued, after the name's key and
 * repeated keys are dropped: renaming a Concept with 64 aliases to one of
 * them, or to a new name, is not "too many aliases" (#1562 review). */
async function theAliasLimitCountsWhatIsQueued() {
    const id = "C-" + "7".repeat(32);
    const full = Array.from({ length: 64 }, (_, i) => "Alias " + String(i).padStart(2, "0"));
    const setup = function () {
        const store = newStore();
        globalThis.prksSync = { store: store };
        globalThis.prksOfflineReadEntity = async (kind, entityId) => {
            if (entityId !== id) return { value: null, source: "unavailable" };
            if (kind === "concept-state") {
                return { value: { concept_id: id, fields: { description: { value: "", revision: 0 } },
                    identity: { name: "Systems", aliases: full.slice() }, identity_revision: 1,
                    parent_ids: [], parents_revision: 0 }, source: "server" };
            }
            return { value: kind === "concept" ? { id, name: "Systems", description: "", aliases: full.slice() } : null,
                source: kind === "concept" ? "server" : "unavailable" };
        };
        return store;
    };
    let store = setup();
    await globalThis.updateConcept(id, { name: "Alias 05" }, { identityEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    let [row] = await rowsFor(store, "SET_CONCEPT_IDENTITY");
    assert.equal(row.payload.name, "Alias 05");
    assert.equal(row.payload.aliases.length, 64, "63 aliases and the old name");
    assert.ok(row.payload.aliases.includes("Systems") && !row.payload.aliases.includes("Alias 05"));

    store = setup();
    await globalThis.updateConcept(id, { name: "Fresh" }, { identityEdit: await globalThis.prksBeginConceptAliasesEdit(id) });
    [row] = await rowsFor(store, "SET_CONCEPT_IDENTITY");
    assert.deepEqual(row.payload, { name: "Fresh", aliases: full },
        "at the limit the acknowledged old name is left to the server, which keeps it");

    store = setup();
    await assert.rejects(store.setConceptIdentity(id, "Systems", full.concat(["One more"]),
        identityBase("Systems", full, 1)), /too many aliases/, "65 distinct aliases are still refused");
}

async function main() {
    await aConceptIsAValidParentImmediately();
    await aConceptNeedsAName();
    await theDefinitionCoalescesAndCancels();
    await theDefinitionCancelGoesThroughApiWrapper();
    await staleAliasesKeepOtherTabAndRenameData();
    await aliasesRespectPendingRenameAndConflictedIdentity();
    await anOlderDraftDoesNotReplaceAnotherTabsSave();
    await aSaveTheServerAlreadyMatchesKeepsGoing();
    await anotherTabsQueuedRowIsNeverCoalescedOver();
    await anEditorOnItsOwnRowIsNotChangedElsewhere();
    await aMixedLiveAndCachedReadNeverPairsOldTextWithANewRevision();
    await theStoreRefusesAForeignRow();
    await anEditorWithNoKnownBaseDoesNotOpen();
    await aFailedTextWriteDoesNotPublishTheRevision();
    await theDefinitionIsNotTheIdentity();
    await theIdentityIsOneDecision();
    await aRenameSavesFromItsPromptSession();
    await everyConceptSessionFollowsTheEditItShowed();
    await aVanishedRowNeverLetsAStaleSaveIn();
    await aRenameAndAnAliasEditAreOneRow();
    await theAliasLimitCountsWhatIsQueued();
    await aPendingRenameReachesEverySurfaceThatNamesIt();
    await aRefusedRenameNamesNothingAndTheNextRenameReplacesIt();
    await anIdentityEditSurvivesAReload();
    await theParentSetIsASet();
    await theParentSetCancelGoesThroughApiWrapper();
    await refusedParentsShowNowhere();
    await onlyParentsTheServerCanAcceptAreOffered();
    await aParentChangeKeepsTheOtherParents();
    await parentChangesFromTwoTabsAreBothKept();
    await aConceptCannotBeItsOwnParent();
    await aPendingHierarchyShowsAtBothEnds();
    await deletingCancelsWhatWasNeverSent();
    await deletingAParentKeepsTheOtherParentsOfAPendingSet();
    await aParentSetStuckBehindARefusedCreationDoesNotHoldADeletion();
    await aSentParentAssignmentIsWaitedForRatherThanRewritten();
    await aDeletionWaitsForWhatMayAlreadyBeSent();
    await aGraphSnapshotIsDroppedWhenReferencesCanResolveDifferently();
    await deletingAConceptCreatedHereFoldsItAway();
    await aPendingDeletionIsATombstone();
    await aRefusedDeletionStopsHidingTheConcept();
    await theBaseIsAcknowledgedAndNeverGuessed();
    console.log("All " + checks + " concept checks passed");
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
