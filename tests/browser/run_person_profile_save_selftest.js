"use strict";
/* Save on the Person profile editor: the page's own code (`people.js` and
 * the record read in `app.js`) over the real durable store. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { loadFrontendFunctions } = require("./lib/top_level_function.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
globalThis.window = globalThis;
globalThis.prksOfflineRuntimeState = () => "offline";
globalThis.prksSyncReconcile = require("../../frontend/js/sync-reconcile.js");
require("../../frontend/js/person-state.js");
require("../../frontend/js/person-metadata-state.js");
require("../../frontend/js/person-group-state.js");
loadFrontendFunctions("js/app.js", ["prksDurableOperationsOrNone", "prksPersonRecordFor", "prksEffectivePersonRecord",
    "prksEffectivePersonGroupChipsFor", "prksPendingCreatedPerson", "prksMergedPersonTarget"]);
globalThis.prksIsPersonShape = (value, personId) => value.id === personId;
(0, eval)(fs.readFileSync(path.join(__dirname, "../../frontend/js/components/people.js"), "utf8"));

const FIELDS = globalThis.PRKS_PERSON_METADATA_FIELDS;
const text = (key, params) => globalThis.prksI18n.t("people.save." + key, params);
let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");

function record(values, revisions) {
    const fields = Object.fromEntries(FIELDS.map((name) => [name, (values && values[name]) || ""]));
    return Object.assign({ id: "P-1", groups: [], works: [] }, fields, { last_name: "Lovelace" }, values,
        { field_revisions: Object.assign(globalThis.prksNewPersonFieldRevisions(), revisions) });
}

/** A Person page with its editor open. PRKS cannot be reached. */
function openPage(cached) {
    const page = { cached, emit: null, calls: [] };
    page.store = createPrksLocalStore({ dbName: "prks-local-v2:test", indexedDB: createFakeIndexedDBFactory(), uuid });
    globalThis.prksSync = { store: page.store, subscribe: (listener) => { page.emit = listener; } };
    globalThis.prksOfflinePeekEntity = async (kind) => (kind === "person" ? page.cached : null);
    globalThis.prksOfflineReadEntity = async (kind) => ({ value: kind === "person" ? page.cached : null, source: "cache" });
    globalThis.prksSetPersonGroupMembership = async (group, person, present) => {
        page.calls.push([group, person, present]);
        return true;
    };
    let person = cached;
    page.ctx = {
        ui: { personDetailEditing: true, personEditSession: 1 },
        route: { name: "person", params: { personId: "P-1" } },
        getEntity: () => person,
        setEntity: (_kind, next) => { person = next; },
    };
    page.edit = () => {
        const shown = page.ctx.getEntity("person");
        globalThis.prksBindPersonProfileDraft(page.ctx, "P-1",
            Object.fromEntries(FIELDS.map((name) => [name, shown[name]])), shown.groups, true);
    };
    page.save = (typed, groups) => {
        const draft = page.ctx.ui.personProfileDraft;
        return globalThis.savePersonProfileDraft(page.ctx, "P-1", Object.assign({}, draft.fieldBaseline, typed),
            draft.fieldBaseline, groups || draft.baselineGroupIds, draft.baselineGroupIds,
            page.ctx.ui.personEditSession, 0);
    };
    page.queued = async () => (await page.store.listOperations())
        .map((row) => [row.payload.field, row.payload.value, row.base_revision]);
    return page;
}

async function aSaveQueuesOnlyWhatChangedAndClosesTheEditor() {
    const page = openPage(record({ about: "Server" }, { about: 3, aliases: 5 }));
    page.edit();
    await page.ctx.ui.personProfileEditPin.base;
    /* Another device saves the same field before this Save. */
    page.cached = record({ about: "Theirs" }, { about: 4, aliases: 5 });
    /* A read from PRKS could be older than the acknowledgement of this save. */
    globalThis.prksOfflineReadEntity = async () => { throw new Error("Save must not read the record from PRKS"); };
    assert.deepEqual(await page.save({ about: "Mine" }), { ok: true, message: "" });
    assert.deepEqual(await page.queued(), [["about", "Mine", 3]],
        "measured from the revision the form opened on, so PRKS can see the conflict");
    assert.equal(page.ctx.ui.personDetailEditing, false);
    assert.equal(page.ctx.getEntity("person").about, "Mine", "the page shows the unsent text");
}

async function everyFieldOfTheFormIsSaved() {
    const page = openPage(record({}));
    page.edit();
    const typed = Object.fromEntries(FIELDS.map((name) =>
        [name, name.endsWith("_date") ? "1815" : name.includes("link_") || name === "image_url" ? "https://example.org/" + name : name]));
    assert.deepEqual(await page.save(typed), { ok: true, message: "" });
    assert.deepEqual((await page.queued()).map(([name]) => name).sort(), [...FIELDS].sort());
}

async function aProfileWithUnknownRevisionsIsNotSaved() {
    const cached = record({ about: "Server" });
    delete cached.field_revisions;
    const page = openPage(cached);
    page.edit();
    assert.deepEqual(await page.save({ about: "Mine" }), { ok: false, message: text("notPrepared") });
    assert.deepEqual(await page.queued(), []);
    assert.equal(page.ctx.ui.personDetailEditing, true);
}

async function aFailedGroupChangeKeepsTheEditorAndTheNextSaveReplacesItsOwnEdit() {
    const page = openPage(record({ about: "Server", groups: [{ id: "PG-1", name: "One" }] }, { about: 3 }));
    page.edit();
    globalThis.prksSetPersonGroupMembership = async (group, person, present) => {
        page.calls.push([group, person, present]);
        return group !== "PG-2";
    };
    assert.equal((await page.save({ about: "First" }, ["PG-2"])).ok, false);
    assert.deepEqual(page.calls, [["PG-2", "P-1", true], ["PG-1", "P-1", false]], "each membership is a change of its own");
    assert.equal(page.ctx.ui.personDetailEditing, true);
    assert.deepEqual(await page.save({ about: "Second" }), { ok: true, message: "" });
    assert.deepEqual(await page.queued(), [["about", "Second", 3]]);
}

async function anotherTabsUnsentEditIsNamedAndKept() {
    const page = openPage(record({ about: "Server" }, { about: 3 }));
    page.edit();
    await page.ctx.ui.personProfileEditPin.base;
    await page.store.savePersonMetadataFields("P-1", { about: "Other tab" }, { about: { value: "Server", revision: 3 } });
    assert.deepEqual(await page.save({ about: "Mine" }), { ok: false, message: text("pendingElsewhere") });
    assert.deepEqual(await page.queued(), [["about", "Other tab", 3]]);
}

/* PRKS stores aliases in its own spelling, so the text it holds differs
 * from the text this form shows until the acknowledgement links the two. */
async function anAcknowledgementDuringTheOpeningSettlesTheField() {
    const page = openPage(record({ aliases: "" }, { aliases: 3 }));
    const [row] = await page.store.savePersonMetadataFields("P-1", { aliases: "Alpha,Beta" },
        { aliases: { value: "", revision: 3 } });
    page.ctx.setEntity("person", record({ aliases: "Alpha,Beta" }));
    page.cached = record({ aliases: "Alpha, Beta" }, { aliases: 4 });
    page.edit();
    await page.ctx.ui.personProfileEditPin.base;
    await page.store.updateOperationSyncState(row.op_id, { status: "acknowledged", server_revision: 4 });
    page.emit({ op: row, acknowledged: { server_revision: 4 } });
    await page.store.deleteAcknowledgedOperation(row.op_id);
    assert.deepEqual(await page.save({ aliases: "Alpha,Beta,Gamma" }), { ok: true, message: "" });
    assert.deepEqual(await page.queued(), [["aliases", "Alpha,Beta,Gamma", 4]]);
}

async function anEarlierSaveNeverClosesAnEditorOpenedAfterIt() {
    const page = openPage(record({ about: "Server" }, { about: 3 }));
    page.edit();
    await page.ctx.ui.personProfileEditPin.base;
    globalThis.prksOfflinePeekEntity = async () => {
        page.ctx.ui.personEditSession += 1;
        return page.cached;
    };
    await page.save({ about: "Mine" });
    assert.equal(page.ctx.ui.personDetailEditing, true);
    assert.equal(page.ctx.getEntity("person").about, "Server");
}

async function aMergedPersonIsNotPaintedAsThisOne() {
    const page = openPage(record({ about: "Server" }, { about: 3 }));
    page.edit();
    await page.ctx.ui.personProfileEditPin.base;
    page.cached = Object.assign(record({ about: "Kept" }), { id: "P-2", merged_from: "P-1" });
    await page.save({ about: "Mine" });
    assert.equal(page.ctx.getEntity("person").id, "P-1");
}

async function main() {
    await aSaveQueuesOnlyWhatChangedAndClosesTheEditor();
    await everyFieldOfTheFormIsSaved();
    await aProfileWithUnknownRevisionsIsNotSaved();
    await aFailedGroupChangeKeepsTheEditorAndTheNextSaveReplacesItsOwnEdit();
    await anotherTabsUnsentEditIsNamedAndKept();
    await anAcknowledgementDuringTheOpeningSettlesTheField();
    await anEarlierSaveNeverClosesAnEditorOpenedAfterIt();
    await aMergedPersonIsNotPaintedAsThisOne();
    console.log("person profile save checks passed");
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
