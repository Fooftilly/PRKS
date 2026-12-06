"use strict";
/* Reminders status after a language change (#1582, #1583).
 *
 * State checks read the shown status. They MUST hold when the language changes
 * between painting a status and its cleanup. These checks run the shipped
 * ui.js functions with the real i18n bundle.
 */
const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
require("../../frontend/js/i18n.js");

const i18n = globalThis.prksI18n;
const ui = fs.readFileSync(path.join(__dirname, "../../frontend/js/ui.js"), "utf8");

function shipped(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(ui);
    assert.ok(match, `${name} must exist in ui.js`);
    const end = ui.indexOf("\n}\n", match.index);
    return ui.slice(match.index, end + 2);
}

function shippedConst(name) {
    const match = new RegExp(`^const ${name} = [^\\n]+\\n`, "m").exec(ui);
    assert.ok(match, `${name} must exist in ui.js`);
    return match[0];
}

const FUNCTIONS = [
    "prksPrivateNotesSetStatus", "prksPrivateNotesPaintStatus", "prksPrivateNotesShownStatus",
    "prksPrivateNotesRefusedStatus", "prksPrivateNotesShowsRefusal", "prksCheckPrivateNotesRefused",
    "prksPrivateNotesShowSaved", "prksReconcileSavedPrivateNote",
];
const CONSTANTS = ["PRKS_PRIVATE_NOTES_CONFLICT_STATUS", "PRKS_PRIVATE_NOTES_REFUSED_STATUS"];

function load(window, family) {
    const source = CONSTANTS.map(shippedConst).join("") + FUNCTIONS.map(shipped).join("\n") +
        `\nreturn { ${FUNCTIONS.join(", ")} };`;
    return new Function(
        "prksI18n", "window", "prksPrivateNoteFamily", "prksRightPanelOwnedBy",
        "prksPrivateNotesOwnerCurrent", "prksForgetPrivateNoteHoldBase", source,
    )(i18n, window, () => family, () => true, () => true, () => {});
}

function setUp(entityType) {
    const statusEl = { dataset: {}, textContent: "" };
    const document = {
        querySelectorAll: (selector) => (selector === "[data-i18n]" && statusEl.dataset.i18n ? [statusEl] : []),
    };
    const timers = [];
    const window = {
        setTimeout: (fn) => { timers.push(fn); return timers.length; },
        prksNoteSave: require("../../frontend/js/note-save.js"),
    };
    const queue = { rows: [], reads: 0 };
    const family = {
        entityType,
        sessionSlot: "privateNoteSession",
        holdsSlot: "privateNoteHolds",
        rowText: (row) => row.text,
        queuedRows: () => queue.rows,
        readRows: async () => { queue.reads += 1; return queue.rows; },
    };
    const session = { entityId: "E-1", ownerTabId: "tab", state: "committed", promise: null };
    const ctxTimers = new Map();
    const textarea = { value: "Buy ink", isConnected: true };
    const editor = {
        entityType, entityId: "E-1",
        statusEl,
        textarea,
        ctx: {
            tabId: "tab", ui: { privateNoteSession: session, privateNoteHolds: {} }, timers: ctxTimers,
            setTimer: (key, id) => ctxTimers.set(key, id),
            clearTimer: (key) => ctxTimers.delete(key),
            getResource: () => editor,
        },
    };
    const fns = load(window, family);
    const repaint = (locale) => { i18n.setPreference(locale); i18n.translateDom(document); };
    return { fns, editor, session, queue, timers, repaint, status: editor.statusEl };
}

function shownStatusFollowsTheLanguage(entityType) {
    const { fns, editor, repaint, status } = setUp(entityType);
    i18n.setPreference("en-XA");
    fns.prksPrivateNotesSetStatus(editor, "notes.reminders.conflict");
    repaint("en");
    assert.equal(status.textContent, "Not saved: this reminder changed elsewhere. Resolve it in Diagnostics.");
}

async function discardedConflictClearsAfterLanguageChange(entityType) {
    const { fns, editor, queue, repaint, status } = setUp(entityType);
    i18n.setPreference("en-XA");
    queue.rows = [{ status: "conflict", text: "Buy ink", server_result: { code: "REVISION_CONFLICT" } }];
    await fns.prksCheckPrivateNotesRefused(editor);
    assert.equal(status.textContent, i18n.t("notes.reminders.conflict"));
    repaint("en");
    assert.equal(status.textContent, "Not saved: this reminder changed elsewhere. Resolve it in Diagnostics.");
    assert.equal(fns.prksPrivateNotesShowsRefusal(editor), true, `${entityType}: refusal is still recognised`);
    queue.rows = [];
    const reads = queue.reads;
    await fns.prksCheckPrivateNotesRefused(editor);
    assert.equal(queue.reads, reads + 1, `${entityType}: the queue is read once the refusal is shown`);
    assert.equal(status.textContent, "", `${entityType}: the discarded refusal's warning goes`);
    assert.equal(status.dataset.i18n, undefined);
}

function savedTimerClearsAfterLanguageChange(entityType) {
    const { fns, editor, timers, repaint, status } = setUp(entityType);
    i18n.setPreference("en-XA");
    fns.prksPrivateNotesShowSaved(editor);
    repaint("en");
    assert.equal(status.textContent, "Saved");
    timers.shift()();
    assert.equal(status.textContent, "", `${entityType}: the Saved timer clears the status`);
    assert.equal(status.dataset.i18n, undefined, `${entityType}: no key repaints a cleared status`);
    assert.equal(editor.ctx.timers.has("privateNotesStatus"), false);
}

function remountedDraftSettlesAfterLanguageChange(entityType) {
    const { fns, editor, repaint, status } = setUp(entityType);
    i18n.setPreference("en-XA");
    const settled = { entityId: "E-1" };
    const noteSave = require("../../frontend/js/note-save.js");
    const current = Object.assign(noteSave.createNoteSave(""), {
        entityId: "E-1", ownerTabId: "tab", promise: null, dirty: true,
    });
    noteSave.restoreNote(current, "Buy ink", 0, "drafting");
    editor.ctx.ui.privateNoteSession = current;
    fns.prksPrivateNotesSetStatus(editor, "notes.reminders.drafting");
    repaint("en");
    assert.equal(status.textContent, "Drafting…");
    fns.prksReconcileSavedPrivateNote({ entityType, sessionSlot: "privateNoteSession", holdsSlot: "privateNoteHolds" },
        editor.ctx, settled, "E-1", "Buy ink");
    assert.equal(status.textContent, "Saved", `${entityType}: the remounted draft shows its settled save`);
    assert.equal(current.statusKey, "notes.reminders.saved", "the session holds the key, not translated text");
}

async function main() {
    for (const entityType of ["work", "folder"]) {
        shownStatusFollowsTheLanguage(entityType);
        await discardedConflictClearsAfterLanguageChange(entityType);
        savedTimerClearsAfterLanguageChange(entityType);
        remountedDraftSettlesAfterLanguageChange(entityType);
    }
    i18n.setPreference("en");
    console.log("private notes status locale selftest: ok");
}

main().catch((error) => { console.error(error); process.exit(1); });
