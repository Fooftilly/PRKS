"use strict";
/* Reminders restore from Review on a carried session.
 *
 * A carried session inherits the lineage's generation and settles through the
 * old session's save. A later restore of another recovery record MUST give the
 * writer the generation the next save acknowledges, so the ACK deletes the
 * record. These checks run the shipped ui.js functions.
 */
const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");

const ui = fs.readFileSync(path.join(__dirname, "../../frontend/js/ui.js"), "utf8");
const noteSave = require("../../frontend/js/note-save.js");

function shipped(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(ui);
    assert.ok(match, `${name} must exist in ui.js`);
    const end = ui.indexOf("\n}\n", match.index);
    return ui.slice(match.index, end + 2);
}

const FUNCTIONS = [
    "prksPrivateNoteUnsaved", "prksPrivateRecoveryInherit", "prksReconcileSavedPrivateNote",
    "prksPrivateRecoveryInstall",
];

/* A recovery record in storage: an ACK deletes it only at its exact generation and body. */
function recordWriter(generation, body) {
    const writer = {
        stored: { generation, body },
        setBase() {},
        edit(g, b) { writer.stored = { generation: g, body: b }; },
        async acknowledged(g, text) {
            if (writer.stored && writer.stored.generation === g && writer.stored.body === text) writer.stored = null;
        },
        async release() {},
    };
    return writer;
}

function load(family, session, ctx) {
    const state = { [family.entityType]: { sessions: new Set() } };
    const adapter = { release() {}, draftBase: (_api, base) => base, pipeline() {} };
    const source = FUNCTIONS.map(shipped).join("\n") + `\nreturn { ${FUNCTIONS.join(", ")} };`;
    const fns = new Function(
        "window", "prksPrivateRecoveryState", "prksPrivateNotesRecovery", "prksEnsurePrivateNoteSession",
        "prksPrivateNotesShowRestored", "prksForgetPrivateNoteHoldBase", "prksFolderOwnRows", source,
    )(
        { prksNoteSave: noteSave }, state, () => adapter, () => session, () => {}, () => {}, () => ({}),
    );
    return { fns, state };
}

async function aCarriedSessionRestoreIsAcknowledgedAtItsGeneration() {
    const family = { entityType: "work", sessionSlot: "privateNoteSession", holdsSlot: "privateNoteHolds" };
    const ctx = { tabId: "tab", ui: { privateNoteHolds: {} }, getResource: () => null };
    const key = "work:tab:W-1";
    const lineage = recordWriter(5, "Call the editor");

    const from = noteSave.createNoteSave("");
    noteSave.restoreNote(from, "Call the editor", 5, "drafting");
    Object.assign(from, { key, entityId: "W-1", ownerTabId: "tab", dirty: true, recovery: lineage });

    const carried = noteSave.createNoteSave("Call the editor");
    noteSave.restoreNote(carried, "Call the editor", 0, "drafting");
    Object.assign(carried, { key, entityId: "W-1", ownerTabId: "tab", promise: null, dirty: true });
    ctx.ui.privateNoteSession = carried;

    const { fns, state } = load(family, carried, ctx);
    state.work.sessions.add(from);
    fns.prksPrivateRecoveryInherit(family, carried);
    assert.equal(carried.editGeneration, 5, "the carried session continues the lineage");
    assert.equal(carried.latestSaveEditGeneration, 0, "the carried session sent no save");

    fns.prksReconcileSavedPrivateNote(family, ctx, from, "W-1", "Call the editor");
    assert.equal(carried.state, "committed", "the old session's save settles the carried copy");

    const orphan = recordWriter(1, "Renew the subscription");
    const restore = { body: "Renew the subscription", record: { generation: 1, pipeline: null }, predecessor: null };
    const installed = fns.prksPrivateRecoveryInstall(family, null, ctx, "W-1", orphan, restore, null);
    assert.equal(installed, carried);
    assert.ok(carried.editGeneration >= 5, "edit numbers never go back");
    assert.deepEqual(orphan.stored, { generation: carried.editGeneration, body: "Renew the subscription" },
        "the writer holds the generation the save acknowledges");

    await orphan.acknowledged(carried.editGeneration, carried.text);
    assert.equal(orphan.stored, null, "the ACK of the restored text deletes its recovery record");
}

async function main() {
    await aCarriedSessionRestoreIsAcknowledgedAtItsGeneration();
    console.log("private note restore generation selftest: ok");
}

main().catch((error) => { console.error(error); process.exit(1); });
