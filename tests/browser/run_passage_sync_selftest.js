"use strict";
/* Passages (#50): the three durable operations, the pending overlay of a
 * Work's Passage list, and what an ACK writes into the cached list. */
const strict = require("assert/strict");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
const { createPrksOfflineStore } = require("../../frontend/js/offline-store.js");
const { createPrksOfflineRuntime } = require("../../frontend/js/offline-runtime.js");
globalThis.prksSyncReconcile = require("../../frontend/js/sync-reconcile.js");
require("../../frontend/js/sync-runtime.js");
require("../../frontend/js/passage-state.js");
require("../../frontend/js/project-state.js");
require("../../frontend/js/i18n.js");
require("../../frontend/js/sync-diagnostics.js");
const readOrder = require("./lib/read_order.js");

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 16; i++) await tick(); }
const newStore = () => createPrksLocalStore({ dbName: "prks-local-v2:test", indexedDB: createFakeIndexedDBFactory(), uuid });

const WORK = "W-" + "1".repeat(32);
const ASSET = "A-" + "2".repeat(32);
const KEYS = ["annotation_id", "asset_id", "base_document_version", "capture_detail", "capture_method",
    "corrects_passage_id", "geometry", "page_index_end", "page_index_start", "prefix", "quote", "suffix", "title"];

function capture(extra) {
    return Object.assign({
        work_id: WORK, asset_id: ASSET, base_document_version: "doc-1",
        page_index_start: 2, page_index_end: 2, quote: "the  quoted text",
        geometry: [{ page_index: 2, rects: [[10, 20, 110, 32]] }],
        capture_method: "pdf_text", page_label_start: "iii", page_label_end: "iii",
    }, extra || {});
}

function stored(id, extra) {
    return Object.assign({
        id, work_id: WORK, manifestation_id: "M-1", asset_id: ASSET, asset_state: "active",
        source_sha256: "ab", source_state: "current", page_index_start: 0, page_index_end: 0,
        page_label_start: "1", page_label_end: "1", current_page_label_start: "1", current_page_label_end: "1",
        quote: "stored", prefix: "", suffix: "", geometry: [{ page_index: 0, rects: [[0, 0, 1, 1]] }],
        capture_method: "pdf_text", capture_detail: {}, annotation_id: null, corrects_passage_id: null,
        corrected_by: [], title: "", revision: 0,
        created_at: "2026-12-01 00:00:00", updated_at: "2026-12-01 00:00:00",
    }, extra || {});
}

const rowsFor = async (store, operation) =>
    (await store.listOperations()).filter(r => r.operation === operation);

function runtimeFor(store, respond) {
    const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
    return globalThis.createPrksSyncRuntime({
        store, online: () => true, request: respond,
        handlers: {
            CREATE_PASSAGE: silent(globalThis.prksPassageCreateSyncHandler),
            SET_PASSAGE_FIELDS: silent(globalThis.prksPassageFieldsSyncHandler),
            DELETE_PASSAGE: silent(globalThis.prksPassageDeleteSyncHandler),
        },
    });
}

async function send(store, answer) {
    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body);
        const [status, data] = answer(body);
        return { ok: status === 200, status, json: async () => data };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    return sent;
}

/* ---- capture ---- */

async function aCaptureIsOneOperationWithEveryKey() {
    const store = newStore();
    const op = await store.createPassage(capture({ title: "  A   handle " }));
    assert.match(op.entity_id, /^PS-[0-9A-F]{32}$/);
    assert.equal(op.entity_type, "passage");
    assert.equal(op.base_revision, null);
    assert.deepEqual(Object.keys(op.payload).sort(), KEYS, "the server refuses any other key set");
    assert.equal(op.payload.quote, "the  quoted text", "the quote is sent as captured");
    assert.equal(op.payload.title, "A handle", "the title is sent as the server stores it");
    assert.deepEqual([op.payload.prefix, op.payload.suffix, op.payload.capture_detail,
        op.payload.annotation_id, op.payload.corrects_passage_id], ["", "", {}, null, null]);
    assert.equal(op.payload.work_id, undefined, "the server derives the Work");
    assert.deepEqual(op.local_context, { work_id: WORK, page_label_start: "iii", page_label_end: "iii" });

    const list = globalThis.prksEffectiveWorkPassages([], await store.listOperations(), WORK);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, op.entity_id);
    assert.equal(list[0].pending, true);
    assert.deepEqual([list[0].page_label_start, list[0].current_page_label_start], ["iii", "iii"],
        "a waiting capture shows the labels the device showed");
    assert.deepEqual(globalThis.prksEffectiveWorkPassages([], await store.listOperations(), "W-OTHER"), [],
        "and only on its own Work");
}

const PLACE = {
    title: "", quote: "the quoted text", work_id: WORK, work_title: "A Work", asset_id: "A-1",
    page_index_start: 2, page_index_end: 2, page_label_start: "3", page_label_end: "3",
};

async function aProjectLinkToAPassageCarriesThePlaceItShows() {
    const store = newStore();
    const project = "RP-" + "3".repeat(32);
    const passage = "PS-" + "F".repeat(32);
    await assert.rejects(() => store.createProjectLink(project,
        { target: { type: "passage", id: passage } }, { label: "the quoted text" }),
    error => error.prksLocalStoreCode === "invalid_envelope", "a Project page cannot show a Passage link without its place");
    const link = await store.createProjectLink(project,
        { target: { type: "passage", id: passage } }, { label: "the quoted text", passage: PLACE });
    const detail = {
        id: project, title: "P", purpose: "", description: "", scope: "", state: "active", revision: 1,
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", questions: [], links: [],
    };
    const shown = globalThis.prksApplyProjectOperation(detail, link);
    assert.deepEqual(shown.links[0].target.passage, PLACE, "the queued link shows the place");
}

/* The page-label rules give `alpha_lower` page 65,000 a label of 2,500 letters. */
function alphaLabel(number) {
    return String.fromCharCode(97 + (number - 1) % 26).repeat(Math.floor((number - 1) / 26) + 1);
}

async function aProjectLinkToALongPassageIsQueued() {
    const store = newStore();
    const project = "RP-" + "3".repeat(32);
    const long = alphaLabel(65000);
    const place = Object.assign({}, PLACE, {
        quote: "word\n  ".repeat(2000).trim(), work_title: "W".repeat(5000),
        page_label_start: long, page_label_end: long,
    });
    const link = await store.createProjectLink(project,
        { target: { type: "passage", id: "PS-" + "F".repeat(32) } }, { label: "word word", passage: place });
    const shown = link.local_context.passage;
    const line = place.quote.replace(/\s+/g, " ");
    assert.ok(line.startsWith(shown.quote) && Array.from(shown.quote).length > 280,
        "the quote keeps more than the Project page shows of it");
    assert.ok(shown.work_title.length < 5000 && shown.work_title.endsWith("\u2026"));
    assert.deepEqual([shown.page_label_start, shown.page_label_end], ["", ""], "PDF page numbers are shown instead");
    assert.deepEqual([shown.work_id, shown.asset_id, shown.page_index_start], [WORK, "A-1", 2]);
    const short = await store.createProjectLink("RP-" + "4".repeat(32),
        { target: { type: "passage", id: "PS-" + "F".repeat(32) } }, { label: "the quoted text", passage: PLACE });
    assert.deepEqual(short.local_context.passage, PLACE, "a place that fits is kept as it is");
    const wide = "\u{1F600}";
    const emoji = await store.createProjectLink("RP-" + "6".repeat(32),
        { target: { type: "passage", id: "PS-" + "D".repeat(32) } },
        { label: "e", passage: Object.assign({}, PLACE, { title: "t", quote: wide.repeat(260) }) });
    assert.equal(emoji.local_context.passage.quote, wide.repeat(260), "the page shows 280 characters of a quote");
    const title = wide.repeat(240);
    await store.createProjectLink("RP-" + "5".repeat(32),
        { target: { type: "passage", id: "PS-" + "E".repeat(32) } },
        { label: title, passage: Object.assign({}, place, { title, quote: wide.repeat(10000), work_title: wide.repeat(5000) }) });
    const spaced = await store.createProjectLink("RP-" + "7".repeat(32),
        { target: { type: "passage", id: "PS-" + "C".repeat(32) } },
        { label: "a b", passage: Object.assign({}, PLACE, { quote: "a" + " ".repeat(5000) + "b" }) });
    assert.equal(spaced.local_context.passage.quote, "a b", "the page shows runs of white space as one space");
}

async function aProjectLinkToAWaitingCaptureIsSentAfterIt() {
    const store = newStore();
    const made = await store.createPassage(capture());
    const project = "RP-" + "3".repeat(32);
    const link = await store.createProjectLink(project,
        { target: { type: "passage", id: made.entity_id }, role: "related" }, { label: "the quoted text", passage: PLACE });
    assert.deepEqual(link.depends_on, [made.op_id], "the link waits for the capture it names");
    assert.deepEqual(link.payload.target, { type: "passage", id: made.entity_id });
    await assert.rejects(() => store.createProjectLink(project,
        { target: { type: "passage", id: made.entity_id }, locator: "p. 3" }),
    error => error.prksLocalStoreCode === "invalid_envelope", "a Passage is the place, so it takes no locator");
}

async function cancellingAnUnsentCaptureCancelsTheLinksThatWaitForIt() {
    const store = newStore();
    const made = await store.createPassage(capture());
    const project = "RP-" + "3".repeat(32);
    const link = await store.createProjectLink(project,
        { target: { type: "passage", id: made.entity_id }, role: "related" }, { label: "the quoted text", passage: PLACE });
    await store.saveProjectRecord("link", project, link.entity_id, { note: "why" }, 0);
    assert.equal(await store.deletePassage(made.entity_id, { work_id: WORK, label: "the quoted text" }), null);
    assert.deepEqual(await store.listOperations(), [], "no link waits for a capture that will never be sent");
}

async function aPassageChangeStalesTheProjectsThatLinkIt() {
    const changes = globalThis.prksChangesProjectLinkTargets;
    assert.equal(changes({ operation: "DELETE_PASSAGE", payload: {} }), true, "its links go with it");
    assert.equal(changes({ operation: "SET_PASSAGE_FIELDS", payload: { fields: { title: "x" } } }), true,
        "a link shows its title");
    assert.equal(changes({ operation: "CREATE_PASSAGE", payload: {} }), false, "nothing links a new Passage yet");
}

async function aCaptureTheServerWouldRefuseIsNotQueued() {
    const store = newStore();
    const refused = [
        capture({ quote: "   " }), capture({ quote: "x".repeat(10001) }), capture({ quote: "a\u0000b" }),
        capture({ prefix: "p".repeat(201) }), capture({ suffix: "s".repeat(201) }),
        capture({ title: "t".repeat(241) }), capture({ capture_method: "ocr" }),
        capture({ base_document_version: "" }), capture({ asset_id: "" }), capture({ work_id: "" }),
        capture({ page_index_end: 1 }), capture({ page_index_end: 52 }), capture({ geometry: [] }),
        capture({ geometry: [{ page_index: 3, rects: [[0, 0, 1, 1]] }] }),
        capture({ geometry: [{ page_index: 2, rects: [[5, 0, 1, 1]] }] }),
        capture({ geometry: [{ page_index: 2, rects: [[10.0001, 20, 10.0004, 21]] }] }),
    ];
    for (const fields of refused) {
        await assert.rejects(() => store.createPassage(fields),
            error => error.prksLocalStoreCode === "invalid_envelope");
    }
    assert.equal((await store.listOperations()).length, 0);
}

async function aCaptureOfAWorkThatIsBeingDeletedIsNotQueued() {
    const store = newStore();
    await store.deleteWork(WORK);
    await assert.rejects(() => store.createPassage(capture()), error => error.prksLocalStoreCode === "entity_deleted");
    assert.deepEqual((await store.listOperations()).map(row => row.operation), ["DELETE_WORK"]);
}

async function aWorkDeleteCountsThePassagesItRemoves() {
    const store = newStore();
    globalThis.prksSync = { store };
    let answer = { value: [stored("PS-" + "3".repeat(32)), stored("PS-" + "4".repeat(32))], source: "server" };
    globalThis.prksOfflineReadEntity = async () => answer;
    try {
        assert.equal(await globalThis.prksCountWorkPassages(WORK), 2);
        await store.createPassage(capture());
        assert.equal(await globalThis.prksCountWorkPassages(WORK), 3, "a waiting capture goes too");
        answer = { value: answer.value, source: "cache" };
        assert.equal(await globalThis.prksCountWorkPassages(WORK), null, "a cached list proves no count");
        globalThis.prksOfflineReadEntity = async () => { throw new Error("offline"); };
        assert.equal(await globalThis.prksCountWorkPassages(WORK), null);
    } finally {
        delete globalThis.prksSync;
        delete globalThis.prksOfflineReadEntity;
    }
}

async function aCaptureIsSentAtTheServersPrecision() {
    const store = newStore();
    const op = await store.createPassage(capture({
        geometry: [{ page_index: 2, rects: [[10.00049, 20.0006, 110.12345, 32]] }] }));
    assert.deepEqual(op.payload.geometry, [{ page_index: 2, rects: [[10, 20.001, 110.123, 32]] }]);
}

async function aRefusedCaptureEndsWhatWaitsOnIt() {
    const store = newStore();
    const made = await store.createPassage(capture());
    const title = await store.savePassageTitle(made.entity_id, "Named", { value: "", revision: 0 }, WORK);
    const correction = await store.createPassage(capture({ corrects_passage_id: made.entity_id }));
    const sent = await send(store, body => [409, { passage_id: body.entity_id, code: "SOURCE_CHANGED" }]);
    assert.deepEqual(sent.map(body => body.op_id), [made.op_id], "nothing that names the refused capture is sent");
    const rows = await store.listOperations();
    const by = id => rows.find(row => row.op_id === id);
    assert.deepEqual(by(made.op_id).server_result, { code: "SOURCE_CHANGED" });
    for (const waiting of [title, correction]) {
        assert.equal(by(waiting.op_id).status, "conflict");
        assert.deepEqual(by(waiting.op_id).server_result, { code: "DEPENDENCY_FAILED" });
    }
    assert.deepEqual(globalThis.prksEffectiveWorkPassages([], rows, WORK), [],
        "a capture that can never be recorded is not listed");

    await assert.rejects(() => store.createPassage(capture({ corrects_passage_id: made.entity_id })),
        error => error.prksLocalStoreCode === "dependency_failed", "nothing new waits on the refused capture");
}

async function aCaptureWaitsForWhatItNames() {
    const store = newStore();
    const first = await store.createPassage(capture());
    const correction = await store.createPassage(capture({ corrects_passage_id: first.entity_id }));
    assert.deepEqual(correction.depends_on, [first.op_id], "a correction is sent after the capture it corrects");

    const list = globalThis.prksEffectiveWorkPassages([], await store.listOperations(), WORK);
    assert.deepEqual(list.find(row => row.id === first.entity_id).corrected_by, [correction.entity_id]);

    const annotation = "AN-" + "3".repeat(32);
    const made = await store.enqueueOperation({
        operation: "CREATE_PDF_ANNOTATION", entity_type: "work", entity_id: WORK,
        payload: { annotation_id: annotation, annotation: { kind: "highlight" } }, base_revision: null,
    });
    const from = await store.createPassage(capture({ annotation_id: annotation }));
    assert.deepEqual(from.depends_on || [], [], "an annotation write can be replaced, so no operation id is kept");
    const ready = rows => globalThis.prksPassageCreateSyncHandler.readyToSend(from, new Map(rows.map(row => [row.op_id, row])));
    assert.equal(ready([from, made]), false, "a capture is sent after the annotation it was made from");
    const replaced = Object.assign({}, made, { op_id: uuid(), operation: "UPDATE_PDF_ANNOTATION", status: "syncing" });
    assert.equal(ready([from, replaced]), false, "also when a later edit replaced that write");
    assert.equal(ready([from, Object.assign({}, made, { status: "acknowledged" })]), true);
    assert.equal(ready([from, Object.assign({}, made, { status: "conflict" })]), true,
        "a refused annotation write lets the server answer the capture");
    const other = Object.assign({}, made, { payload: { annotation_id: "AN-" + "4".repeat(32) } });
    assert.equal(ready([from, other]), true);
    assert.equal(globalThis.prksPassageCreateSyncHandler.readyToSend(first, new Map([[made.op_id, made]])), true,
        "a capture made from no annotation waits for none");
}

async function aDeletionIsSentAfterARefusedTitle() {
    const store = newStore();
    const id = "PS-" + "E".repeat(32);
    const title = await store.savePassageTitle(id, "Mine", { value: "Before", revision: 1 }, WORK);
    await send(store, body => [409, { passage_id: body.entity_id, code: "REVISION_CONFLICT", current_revision: 3 }]);
    const op = await store.deletePassage(id, { work_id: WORK, label: "stored" });
    assert.deepEqual(op.depends_on || [], [], "a deletion does not need the title to succeed");
    const sent = await send(store, body => [200, { passage_id: body.entity_id, code: "ACKNOWLEDGED", changed: true }]);
    assert.deepEqual(sent.map(body => body.operation), ["DELETE_PASSAGE"]);

    const ready = rows => globalThis.prksPassageDeleteSyncHandler.readyToSend(op, new Map(rows.map(row => [row.op_id, row])));
    const sentTitle = Object.assign({}, title, { status: "syncing" });
    assert.equal(ready([op, sentTitle]), false, "a title that was sent is answered first");
    assert.equal(ready([op, Object.assign({}, title, { status: "conflict" })]), true);
    const correction = { op_id: uuid(), operation: "CREATE_PASSAGE", entity_type: "passage",
        entity_id: "PS-" + "F".repeat(32), status: "pending", payload: { corrects_passage_id: id } };
    assert.equal(ready([op, correction]), false, "a waiting correction is recorded first");
    assert.equal(ready([op, Object.assign({}, correction, { status: "conflict" })]), true,
        "a refused correction does not hold the deletion");
    assert.equal(ready([op, Object.assign({}, sentTitle, { entity_id: "PS-OTHER" })]), true);
}

/* ---- a capture from a text selection ---- */

const SOURCE = { asset_id: ASSET, document_version: "0123456789abcdef", content_url: "/api/assets/" + ASSET + "/content?v=0123456789abcdef",
    page_count: 4, page_labels: ["i", "ii", "1", "2"] };

async function aSelectionBecomesACapture() {
    const made = globalThis.prksPassageCaptureFromSelection(WORK, SOURCE, {
        text: ["end of one page", "start of the next"],
        pages: [{ pageIndex: 2, rects: [[20, 30, 5, 40], [10, 20, 110, 32]] }, { pageIndex: 1, rects: [[1, 2, 3, 4]] }],
    });
    assert.deepEqual(made, {
        work_id: WORK, asset_id: ASSET, base_document_version: "0123456789abcdef",
        page_index_start: 1, page_index_end: 2, quote: "end of one page start of the next",
        geometry: [{ page_index: 1, rects: [[1, 2, 3, 4]] },
            { page_index: 2, rects: [[5, 30, 20, 40], [10, 20, 110, 32]] }],
        capture_method: "pdf_text", page_label_start: "ii", page_label_end: "1",
    });
    const store = newStore();
    const op = await store.createPassage(made);
    assert.deepEqual(op.local_context, { work_id: WORK, page_label_start: "ii", page_label_end: "1" });
}

async function thePassagesOfTheShownFileAreItsMarks() {
    const shown = { asset_id: ASSET, source_sha256: "hash-b", document_version: "doc-b" };
    const row = (id, extra) => Object.assign({
        id: id, asset_id: ASSET, source_state: "current", source_sha256: "hash-b",
        geometry: [{ page_index: 1, rects: [[1, 2, 3, 4]] }, { page_index: 2, rects: [[5, 6, 7, 8], [9, 10, 11, 12]] }],
    }, extra || {});
    const marks = globalThis.prksPassageMarkersOf(
        [row("PS-1"), row("PS-2", { asset_id: "AS-other" }), row("PS-3", { source_state: "replaced" }),
            row("PS-4", { geometry: null }), null], ASSET, shown);
    assert.deepEqual(marks, [
        { id: "PS-1", pageIndex: 1, rects: [[1, 2, 3, 4]] },
        { id: "PS-1", pageIndex: 2, rects: [[5, 6, 7, 8], [9, 10, 11, 12]] },
    ]);
    assert.deepEqual(globalThis.prksPassageMarkersOf(null, ASSET, shown), []);
    // A replacement keeps the Asset and changes the pages: only the document shown gets marks.
    const waiting = (id, version) => row(id, { source_sha256: null, base_document_version: version });
    const ids = rows => globalThis.prksPassageMarkersOf(rows, ASSET, shown).map(mark => mark.id);
    assert.deepEqual(ids([row("PS-5", { source_sha256: "hash-a" }), waiting("PS-6", "doc-a"),
        waiting("PS-7", "doc-b"), row("PS-8", { source_sha256: null })]), ["PS-7", "PS-7"]);
    assert.deepEqual(globalThis.prksPassageMarkersOf([row("PS-1")], ASSET, null), [],
        "no marks while the document of the reader is unknown");
    assert.deepEqual(globalThis.prksPassageMarkersOf([row("PS-1")], ASSET,
        Object.assign({}, shown, { asset_id: "AS-other" })), []);
}

async function aMarkupAnnotationBecomesACaptureThatNamesIt() {
    const box = (x, y, width, height) => ({ origin: { x, y }, size: { width, height } });
    const raw = { id: "ann-1", pageIndex: 2, rect: box(10, 20, 100, 24), segmentRects: [box(10, 20, 100, 12), box(10, 32, 40, 12)] };
    const rects = globalThis.prksPassageRectsOfAnnotation(raw);
    assert.deepEqual(rects, [[10, 20, 110, 32], [10, 32, 50, 44]]);
    assert.deepEqual(globalThis.prksPassageRectsOfAnnotation({ rect: box(1, 2, 3, 4) }), [[1, 2, 4, 6]],
        "an annotation without segments has its bounding rectangle");
    assert.deepEqual(globalThis.prksPassageRectsOfAnnotation({ segmentRects: [box(1, 2, 0, 4)] }), []);
    assert.deepEqual(globalThis.prksPassageRectsOfAnnotation(null), []);

    const made = globalThis.prksPassageCaptureFromSelection(WORK, SOURCE,
        { text: ["under the", "highlight"], pages: [{ pageIndex: 2, rects: rects }] }, "ann-1");
    assert.equal(made.annotation_id, "ann-1");
    assert.equal(made.quote, "under the highlight");
    const store = newStore();
    const op = await store.createPassage(made);
    assert.equal(op.payload.annotation_id, "ann-1");
    assert.equal(globalThis.prksPassageCaptureFromSelection(WORK, SOURCE,
        { text: ["words"], pages: [{ pageIndex: 2, rects: rects }] }).annotation_id, undefined);
}

async function aSelectionWithoutTextOrPlaceIsNoCapture() {
    const from = selection => globalThis.prksPassageCaptureFromSelection(WORK, SOURCE, selection);
    assert.equal(from({ text: ["  ", ""], pages: [{ pageIndex: 0, rects: [[1, 2, 3, 4]] }] }), null);
    assert.equal(from({ text: ["words"], pages: [] }), null);
    assert.equal(from({ text: ["words"], pages: [{ pageIndex: 0, rects: [] }] }), null);
    assert.equal(from({ text: ["words"], pages: [{ pageIndex: 4, rects: [[1, 2, 3, 4]] }] }), null,
        "a page the document does not have");
    assert.equal(from(null), null);
    assert.equal(globalThis.prksPassageCaptureFromSelection(WORK, null,
        { text: ["words"], pages: [{ pageIndex: 0, rects: [[1, 2, 3, 4]] }] }), null);
    const unlabelled = globalThis.prksPassageCaptureFromSelection(WORK,
        Object.assign({}, SOURCE, { page_labels: [] }),
        { text: ["words"], pages: [{ pageIndex: 3, rects: [[1, 2, 3, 4]] }] });
    assert.equal(unlabelled.page_label_start, "");
}

async function theDocumentOfAFileIsReadThroughTheCache() {
    const calls = [];
    const before = globalThis.prksOfflineReadEntity;
    globalThis.prksOfflineReadEntity = (kind, id, path, options) => { calls.push([kind, id, path]); return options.validate; };
    try {
        const validate = globalThis.prksReadAssetPages(ASSET);
        assert.deepEqual(calls, [["asset-pages", ASSET, "/api/assets/" + ASSET + "/pages"]]);
        assert.equal(validate(SOURCE), true);
        assert.equal(validate(Object.assign({}, SOURCE, { document_version: "" })), false);
        assert.equal(validate(Object.assign({}, SOURCE, { content_url: undefined })), false);
        assert.equal(validate(Object.assign({}, SOURCE, { page_labels: null })), false);
        assert.equal(validate([]), false);
    } finally {
        globalThis.prksOfflineReadEntity = before;
    }
}

/* ---- title ---- */

async function aChangedSourceDropsWhatWasReadAndTellsTheLists() {
    const marks = [];
    const heard = [];
    const before = globalThis.prksOfflineMarkEntityChanged;
    globalThis.prksOfflineMarkEntityChanged = (kind, id) => { marks.push([kind, id]); };
    const stop = globalThis.prksWatchPassageSources(workId => heard.push(workId));
    try {
        globalThis.prksPassageSourceChanged(WORK, ASSET);
        assert.deepEqual(marks, [["work-passages", WORK], ["asset-pages", ASSET]]);
        assert.deepEqual(heard, [WORK]);
        globalThis.prksPassageSourceChanged(WORK);
        assert.deepEqual(marks.slice(2), [["work-passages", WORK]], "a change of the labels alone names no file");
        stop();
        globalThis.prksPassageSourceChanged(WORK, ASSET);
        assert.deepEqual(heard, [WORK, WORK], "a stopped watcher hears nothing");
    } finally {
        globalThis.prksOfflineMarkEntityChanged = before;
    }
}

async function aTitleIsOneFieldOnTheRevision() {
    const store = newStore();
    const id = "PS-" + "A".repeat(32);
    const observed = { value: "Before", revision: 4 };

    const op = await store.savePassageTitle(id, " After  that ", observed, WORK);
    assert.deepEqual(op.payload, { fields: { title: "After that" } });
    assert.equal(op.base_revision, 4);
    assert.deepEqual(op.local_context, { work_id: WORK });

    await store.savePassageTitle(id, "Again", observed, WORK);
    const rows = await rowsFor(store, "SET_PASSAGE_FIELDS");
    assert.equal(rows.length, 1, "a second Save before the first is sent replaces it");
    assert.equal(rows[0].payload.fields.title, "Again");
    assert.equal(rows[0].base_revision, 4);

    assert.equal(await store.savePassageTitle(id, "Before", observed, WORK), null);
    assert.equal((await rowsFor(store, "SET_PASSAGE_FIELDS")).length, 0, "back to the stored title is no operation");

    await assert.rejects(() => store.savePassageTitle(id, "t".repeat(241), observed, WORK),
        error => error.prksLocalStoreCode === "invalid_envelope");
    await assert.rejects(() => store.savePassageTitle(id, "x", { value: "Before" }, WORK),
        error => error.prksLocalStoreCode === "invalid_base");
}

async function aTitleSavedAgainKeepsTheOldestRevisionAnyEditorRead() {
    const store = newStore();
    const id = "PS-" + "C".repeat(32);
    await store.savePassageTitle(id, "Newer editor", { value: "Stored", revision: 2 }, WORK);
    const stale = await store.savePassageTitle(id, "Stale editor", { value: "Before", revision: 1 }, WORK);
    assert.equal(stale.base_revision, 1, "a stale editor does not borrow the revision another editor read");
    const again = await store.savePassageTitle(id, "Third", { value: "Stale editor", revision: 2 }, WORK);
    assert.equal(again.base_revision, 1, "the waiting title was never shown the newer record");
    assert.equal((await rowsFor(store, "SET_PASSAGE_FIELDS")).length, 1);

    // The list shows the waiting title: saving it again changes nothing.
    const kept = await store.savePassageTitle(id, "Third", { value: "Third", revision: 1 }, WORK);
    assert.equal(kept.op_id, again.op_id);
    const [row] = await rowsFor(store, "SET_PASSAGE_FIELDS");
    assert.equal(row.payload.fields.title, "Third");

    assert.equal(await store.savePassageTitle(id, "Stored", { value: "Stored", revision: 2 }, WORK) === null, false,
        "back to a title that another revision held is still a write for the server to judge");
}

async function aTitleOfAWaitingCaptureFollowsIt() {
    const store = newStore();
    const made = await store.createPassage(capture({ title: "First" }));
    const op = await store.savePassageTitle(made.entity_id, "Second", { value: "First", revision: 0 }, WORK);
    assert.deepEqual(op.depends_on, [made.op_id]);
    assert.equal(op.base_revision, 0, "a recorded capture is at revision 0");
    const list = globalThis.prksEffectiveWorkPassages([], await store.listOperations(), WORK);
    assert.equal(list[0].title, "Second");

    const sent = await send(store, body => [200, body.operation === "CREATE_PASSAGE"
        ? { passage_id: body.entity_id, code: "ACKNOWLEDGED", changed: true, server_revision: 0,
            passage: stored(body.entity_id) }
        : { passage_id: body.entity_id, code: "ACKNOWLEDGED", changed: true, server_revision: 1 }]);
    assert.deepEqual(sent.map(body => body.operation), ["CREATE_PASSAGE", "SET_PASSAGE_FIELDS"]);
    assert.equal(sent[0].local_context, undefined, "what the device showed is not sent");
}

async function aTitleSavedOnAnOlderRevisionIsKeptForADecision() {
    const store = newStore();
    const id = "PS-" + "B".repeat(32);
    await store.savePassageTitle(id, "Mine", { value: "Before", revision: 1 }, WORK);
    await send(store, body => [409, { passage_id: body.entity_id, code: "REVISION_CONFLICT",
        current_revision: 3, fields: ["title"] }]);
    const [row] = await rowsFor(store, "SET_PASSAGE_FIELDS");
    assert.equal(row.status, "conflict");
    assert.deepEqual(row.server_result, { code: "REVISION_CONFLICT", current_revision: 3 });
    assert.equal(row.payload.fields.title, "Mine", "the refused title is still on the device");
    const list = globalThis.prksEffectiveWorkPassages([stored(id, { title: "Theirs", revision: 3 })],
        await store.listOperations(), WORK);
    assert.equal(list[0].title, "Theirs", "a refused title is not shown as the title");
}

/* ---- deletion ---- */

async function deletingACaptureThatWasNeverSentSendsNothing() {
    const store = newStore();
    const made = await store.createPassage(capture());
    await store.savePassageTitle(made.entity_id, "T", { value: "", revision: 0 }, WORK);
    assert.equal(await store.deletePassage(made.entity_id, { work_id: WORK, label: "the quoted text" }), null);
    assert.equal((await store.listOperations()).length, 0);
}

async function aDeletionHidesThePassageUntilTheServerAnswers() {
    const store = newStore();
    const id = "PS-" + "C".repeat(32);
    await store.savePassageTitle(id, "Unsent", { value: "", revision: 0 }, WORK);
    const correction = await store.createPassage(capture({ corrects_passage_id: id }));
    const op = await store.deletePassage(id, { work_id: WORK, label: "stored" });
    assert.deepEqual(op.payload, {});
    assert.equal(op.base_revision, null);
    assert.deepEqual(op.local_context, { work_id: WORK, label: "stored" });
    assert.equal((await rowsFor(store, "SET_PASSAGE_FIELDS")).length, 0, "an unsent title of a deleted Passage is not sent");
    assert.deepEqual(op.depends_on || [], [], "the deletion waits for the correction to settle, not to succeed");
    assert.equal(globalThis.prksPassageDeleteSyncHandler.readyToSend(op,
        new Map([[correction.op_id, correction]])), false);
    assert.equal(await store.deletePassage(id, { work_id: WORK }).then(again => again.op_id), op.op_id);

    await assert.rejects(() => store.savePassageTitle(id, "x", { value: "", revision: 0 }, WORK),
        error => error.prksLocalStoreCode === "entity_deleted");
    await assert.rejects(() => store.createPassage(capture({ corrects_passage_id: id })),
        error => error.prksLocalStoreCode === "entity_deleted");

    const rows = [stored(id), stored("PS-" + "D".repeat(32))];
    const hidden = globalThis.prksEffectiveWorkPassages(rows, await store.listOperations(), WORK);
    assert.equal(hidden.some(row => row.id === id), false);

    const refusedDelete = Object.assign({}, op, { status: "conflict" });
    const shown = globalThis.prksEffectiveWorkPassages(rows, [refusedDelete], WORK);
    assert.equal(shown.some(row => row.id === id), true, "a refused deletion stops hiding the Passage");
}

/* ---- the order of a Work's list ---- */

async function aWaitingDeletionAlsoHidesWhatNamedThePassage() {
    const original = "PS-" + "1".repeat(32);
    const correction = "PS-" + "2".repeat(32);
    const rows = [stored(original, { corrected_by: [correction] }), stored(correction, { corrects_passage_id: original })];
    const frozen = JSON.stringify(rows);
    const deletion = (id, status) => [{ op_id: uuid(), operation: "DELETE_PASSAGE", entity_type: "passage",
        entity_id: id, status, payload: {}, local_context: { work_id: WORK } }];
    const shown = operations => globalThis.prksEffectiveWorkPassages(rows, operations, WORK)
        .map(row => [row.id, row.corrects_passage_id, row.corrected_by]);

    assert.deepEqual(shown(deletion(original, "pending")), [[correction, null, []]]);
    assert.deepEqual(shown(deletion(correction, "pending")), [[original, null, []]]);
    assert.deepEqual(shown(deletion(original, "conflict")),
        [[original, null, [correction]], [correction, original, []]], "a refused deletion shows what the server holds");
    assert.equal(JSON.stringify(rows), frozen, "the rows read are not changed");
}

async function aRefusalOfTheStoreIsNamedByACatalogKey() {
    const catalog = require("../../frontend-app/src/i18n/locales/en/passages.json");
    const text = key => key.split(".").slice(1).reduce((node, part) => node && node[part], catalog);
    const key = code => globalThis.prksPassageRefusalKey(
        Object.assign(new Error("text of the store"), code ? { prksLocalStoreCode: code } : {}), "passages.capture.refused");
    const keys = ["scope_busy", "entity_deleted", "dependency_failed", "invalid_envelope", "invalid_base", "toString", ""].map(key);
    assert.deepEqual(keys, ["passages.blocked.busy", "passages.blocked.deleting", "passages.blocked.dependency",
        "passages.blocked.invalid", "passages.blocked.invalid", "passages.capture.refused", "passages.capture.refused"]);
    keys.forEach(each => assert.equal(typeof text(each), "string", each));
    assert.equal(globalThis.prksPassageRefusalKey(null, "passages.capture.refused"), "passages.capture.refused");
}

async function theMarksFollowAnAnswerOfThisTab() {
    const beforeRead = globalThis.prksOfflineReadEntity;
    const beforeSync = globalThis.prksSync;
    let server = [];
    let reads = 0;
    let listener = null;
    globalThis.prksOfflineReadEntity = async () => { reads += 1; return { value: server }; };
    globalThis.prksSync = { store: { listOperations: async () => [] }, subscribe: heard => { listener = heard; return () => {}; } };
    try {
        const shown = [];
        let reader = null;
        const stop = globalThis.prksWatchPassageMarkers(WORK, ASSET, marks => shown.push(marks.map(mark => mark.id)),
            () => reader);
        await later();
        assert.deepEqual([reads, shown.at(-1)], [1, []]);
        server = [stored(NEW, { asset_id: ASSET })];
        listener({ acknowledged: { code: "ACKNOWLEDGED" }, operation: "CREATE_PASSAGE",
            op: { entity_type: "passage", entity_id: NEW, local_context: { work_id: WORK } } });
        await later();
        assert.deepEqual([reads, shown.at(-1)], [2, []],
            "an answer that the queue no longer shows still reads the list; no marks before the reader knows its document");
        reader = { asset_id: ASSET, source_sha256: "ab", document_version: "doc-1" };
        stop.repaint();
        await later();
        assert.deepEqual([reads, shown.at(-1)], [2, [NEW]], "the document of the reader repaints the marks");
        reader = { asset_id: ASSET, source_sha256: "cd", document_version: "doc-2" };
        stop.repaint();
        await later();
        assert.deepEqual([reads, shown.at(-1)], [2, []], "a replacement document shows no marks of the old one");
        listener({ changed: true });
        await later();
        assert.equal(reads, 2, "a queue change alone reads nothing");
        stop();
    } finally {
        globalThis.prksOfflineReadEntity = beforeRead;
        globalThis.prksSync = beforeSync;
    }
}

async function theListKeepsTheServerOrder() {
    const store = newStore();
    const late = await store.createPassage(capture({ page_index_start: 5, page_index_end: 5,
        geometry: [{ page_index: 5, rects: [[0, 0, 1, 1]] }] }));
    const early = await store.createPassage(capture({ page_index_start: 1, page_index_end: 1,
        geometry: [{ page_index: 1, rects: [[0, 0, 1, 1]] }] }));
    const rows = [stored("PS-" + "E".repeat(32), { page_index_start: 3, page_index_end: 3 }),
        stored("PS-" + "F".repeat(32), { asset_id: "A-" + "1".repeat(32), page_index_start: 9, page_index_end: 9 })];
    const list = globalThis.prksEffectiveWorkPassages(rows, await store.listOperations(), WORK);
    assert.deepEqual(list.map(row => row.id),
        ["PS-" + "F".repeat(32), early.entity_id, "PS-" + "E".repeat(32), late.entity_id],
        "by file, then page, then capture time");
    const onPage = { page_index_start: 4, page_index_end: 4, geometry: [{ page_index: 4, rects: [[0, 0, 1, 1]] }] };
    const waiting = Object.assign({}, await store.createPassage(capture(onPage)), { created_at: "2026-12-01T09:30:00.250Z" });
    const around = [stored("PS-" + "1".repeat(32), { ...onPage, created_at: "2026-12-01 09:29:59" }),
        stored("PS-" + "2".repeat(32), { ...onPage, created_at: "2026-12-01 10:00:00" })];
    const sameDay = globalThis.prksEffectiveWorkPassages(around, [waiting], WORK);
    assert.deepEqual(sameDay.map(row => row.id), [around[0].id, waiting.entity_id, around[1].id],
        "a waiting capture takes its place by time among the rows of the server");
    assert.equal(sameDay[1].created_at, "2026-12-01 09:30:00", "in the form the server gives a time");
    assert.equal(globalThis.prksEffectiveWorkPassages(null, await store.listOperations(), WORK), null,
        "a list that was never read is not invented from the queue");
}

/* ---- answers ---- */

async function everyAnswerIsRecognized() {
    const create = globalThis.prksPassageCreateSyncHandler;
    const fields = globalThis.prksPassageFieldsSyncHandler;
    const remove = globalThis.prksPassageDeleteSyncHandler;
    const op = { entity_id: "PS-" + "A".repeat(32), payload: { fields: { title: "x" } } };
    const base = { passage_id: op.entity_id };

    assert(create.isResult({ ...base, code: "ACKNOWLEDGED", changed: true, server_revision: 0, passage: stored(op.entity_id) }, op));
    assert(create.isResult({ ...base, code: "ACKNOWLEDGED", changed: false, server_revision: 2 }, op));
    assert(!create.isResult({ ...base, code: "ACKNOWLEDGED", changed: true, server_revision: 0 }, op),
        "a recorded capture answers with the Passage");
    assert(!create.isResult({ ...base, code: "ACKNOWLEDGED", changed: true, server_revision: 0, passage: stored("PS-OTHER") }, op));
    for (const code of ["SOURCE_CHANGED", "SOURCE_NOT_FOUND", "SOURCE_UNAVAILABLE", "SOURCE_UNREADABLE",
        "CORRECTED_PASSAGE_NOT_FOUND", "ANNOTATION_NOT_FOUND", "TOO_MANY_PASSAGES", "PAGE_OUT_OF_RANGE"]) {
        assert(create.isResult({ ...base, code }, op), code);
        assert.deepEqual(create.terminal({ ...base, code }), { conflict: { code } });
    }
    assert(!create.isResult({ passage_id: "PS-OTHER", code: "SOURCE_CHANGED" }, op));
    assert(!create.isResult({ ...base, code: "SOMETHING_ELSE" }, op));

    assert(fields.isResult({ ...base, code: "ACKNOWLEDGED", changed: true, server_revision: 1 }, op));
    assert(!fields.isResult({ ...base, code: "ACKNOWLEDGED", changed: true }, op));
    assert(fields.isResult({ ...base, code: "REVISION_CONFLICT", current_revision: 2, fields: ["title"] }, op));
    assert(!fields.isResult({ ...base, code: "REVISION_CONFLICT", fields: ["title"] }, op));
    assert(fields.isResult({ ...base, code: "FUTURE_REVISION", current_revision: 0 }, op));
    assert(fields.isResult({ ...base, code: "ENTITY_NOT_FOUND" }, op));
    assert.deepEqual(fields.terminal({ ...base, code: "ENTITY_NOT_FOUND" }), { conflict: { code: "ENTITY_NOT_FOUND" } });

    assert(remove.isResult({ ...base, code: "ACKNOWLEDGED", changed: false }, op));
    assert(!remove.isResult({ ...base, code: "ACKNOWLEDGED" }, op));
}

/* ---- a refused change, in words ---- */

async function aRefusedChangeSaysWhatAndWhy() {
    const refused = (operation, payload, code, context) => globalThis.prksRefusedChange({
        operation, entity_type: "passage", entity_id: "PS-" + "A".repeat(32), payload,
        status: "conflict", server_result: { code }, local_context: context || { work_id: WORK } });
    assert.deepEqual(refused("CREATE_PASSAGE", { quote: "the quoted text" }, "SOURCE_CHANGED"), {
        what: 'Save passage "the quoted text"',
        why: "The file or its page labels changed before the passage was saved. Capture the passage again.",
    });
    const reasons = ["SOURCE_NOT_FOUND", "SOURCE_UNAVAILABLE", "SOURCE_UNREADABLE", "CORRECTED_PASSAGE_NOT_FOUND",
        "ANNOTATION_NOT_FOUND", "TOO_MANY_PASSAGES", "PAGE_OUT_OF_RANGE"]
        .map(code => refused("CREATE_PASSAGE", { quote: "q" }, code).why);
    assert.equal(new Set(reasons).size, reasons.length, "each refusal has its own reason");
    assert(reasons.every(reason => reason && !/[A-Z]_[A-Z]/.test(reason)), "and none shows a code");
    assert.deepEqual(refused("SET_PASSAGE_FIELDS", { fields: { title: "Mine" } }, "REVISION_CONFLICT"), {
        what: 'Passage title = "Mine"',
        why: "The title of this passage changed somewhere else.",
    });
    assert.equal(refused("DELETE_PASSAGE", {}, "DEPENDENCY_FAILED", { work_id: WORK, label: "the quoted text" }).what,
        'Delete passage "the quoted text"');
}

/* ---- what an ACK writes into the cached list ---- */

readOrder.install();
const later = () => new Promise(resolve => setTimeout(resolve, 3));
function caches() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: "prks-offline-v2:test", indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error("no reads in this scenario"); } });
    return { cache, offline };
}
const NEW = "PS-" + "9".repeat(32);
const OLD = "PS-" + "8".repeat(32);
const context = { local_context: { work_id: WORK } };
const listOf = async cache => { const held = await cache.getEntity("work-passages", WORK); return held && held.value; };

async function aRecordedCaptureJoinsAListReadBeforeIt() {
    const { cache, offline } = caches();
    await cache.putEntity("work-passages", WORK, [stored(OLD, { page_index_start: 7, page_index_end: 7 })]);
    await later();
    const op = readOrder.operation({ entity_id: NEW, ...context });
    const ack = { passage_id: NEW, code: "ACKNOWLEDGED", changed: true, server_revision: 0,
        passage: stored(NEW, { page_index_start: 2, page_index_end: 2 }) };
    assert.equal(await offline.reconcileCreatedPassage(ack, op), true);
    assert.deepEqual((await listOf(cache)).map(row => row.id), [NEW, OLD], "in the server's order");
    assert.equal(await offline.reconcileCreatedPassage(ack, op), true);
    assert.equal((await listOf(cache)).length, 2, "a replayed ACK adds nothing");
}

async function aRecordedCorrectionIsNamedOnThePassageItCorrects() {
    const { cache, offline } = caches();
    const earlier = "PS-" + "6".repeat(32);
    await cache.putEntity("work-passages", WORK, [stored(OLD, { corrected_by: [earlier] }), stored(earlier, { corrects_passage_id: OLD })]);
    await later();
    const op = readOrder.operation({ entity_id: NEW, ...context });
    const ack = { passage_id: NEW, code: "ACKNOWLEDGED", changed: true, server_revision: 0,
        passage: stored(NEW, { corrects_passage_id: OLD, created_at: "2026-12-02 00:00:00" }) };
    assert.equal(await offline.reconcileCreatedPassage(ack, op), true);
    const rows = await listOf(cache);
    assert.deepEqual(rows.find(row => row.id === OLD).corrected_by, [earlier, NEW], "oldest first, as the server lists them");
    assert.equal(rows.length, 3);
}

async function aListReadAfterTheCaptureIsNotGuessed() {
    {
        const { cache, offline } = caches();
        const op = readOrder.operation({ entity_id: NEW, ...context });
        await later();
        await cache.putEntity("work-passages", WORK, [stored(OLD)]);
        const ack = { passage_id: NEW, code: "ACKNOWLEDGED", changed: true, server_revision: 0, passage: stored(NEW) };
        assert.equal(await offline.reconcileCreatedPassage(ack, op), true);
        assert.equal(await listOf(cache), null,
            "a later read without the Passage may show a deletion: the list is read again");
    }
    {
        const { cache, offline } = caches();
        await cache.putEntity("work-passages", WORK, [stored(OLD)]);
        await later();
        const op = readOrder.operation({ entity_id: NEW, ...context });
        assert.equal(await offline.reconcileCreatedPassage(
            { passage_id: NEW, code: "ACKNOWLEDGED", changed: false, server_revision: 3 }, op), true);
        assert.equal(await listOf(cache), null, "an answer without the Passage cannot fill the list");
    }
    {
        const { cache, offline } = caches();
        const op = readOrder.operation({ entity_id: NEW, ...context });
        assert.equal(await offline.reconcileCreatedPassage(
            { passage_id: NEW, code: "ACKNOWLEDGED", changed: false, server_revision: 3 }, op), true,
        "no cached list is nothing to write");
    }
}

async function anAcknowledgedTitleIsWrittenOnlyOverTheRevisionBeforeIt() {
    const titleAck = revision => ({ passage_id: OLD, code: "ACKNOWLEDGED", changed: true, server_revision: revision });
    const titled = title => ({ entity_id: OLD, payload: { fields: { title } }, ...context });
    {
        const { cache, offline } = caches();
        await cache.putEntity("work-passages", WORK, [stored(OLD, { title: "Before", revision: 1 })]);
        await later();
        const op = readOrder.operation(titled("After"));
        assert.equal(await offline.reconcilePassageFields(titleAck(2), op), true);
        const [row] = await listOf(cache);
        assert.deepEqual([row.title, row.revision], ["After", 2]);
    }
    {
        const { cache, offline } = caches();
        const op = readOrder.operation(titled("Old"));
        await later();
        await cache.putEntity("work-passages", WORK, [stored(OLD, { title: "Newer", revision: 5 })]);
        assert.equal(await offline.reconcilePassageFields(titleAck(2), op), true);
        const [row] = await listOf(cache);
        assert.deepEqual([row.title, row.revision], ["Newer", 5], "a late ACK does not replace a newer title");
    }
    {
        const { cache, offline } = caches();
        await cache.putEntity("work-passages", WORK, [stored(OLD, { title: "Before", revision: 1 })]);
        await later();
        const op = readOrder.operation(titled("After"));
        assert.equal(await offline.reconcilePassageFields(titleAck(4), op), true);
        assert.equal(await listOf(cache), null, "a revision between the two is a title this device never read");
    }
    {
        const { cache, offline } = caches();
        await cache.putEntity("work-passages", WORK, [stored(OLD, { title: "Same", revision: 2 })]);
        await later();
        const op = readOrder.operation(titled("Same"));
        assert.equal(await offline.reconcilePassageFields(
            { passage_id: OLD, code: "ACKNOWLEDGED", changed: false, server_revision: 2 }, op), true);
        assert.equal((await listOf(cache))[0].revision, 2);
    }
}

async function aDeletedPassageLeavesTheList() {
    const { cache, offline } = caches();
    await cache.putEntity("work-passages", WORK, [stored(OLD), stored(NEW, { corrects_passage_id: OLD }),
        stored("PS-" + "7".repeat(32), { corrected_by: [NEW] })]);
    const op = readOrder.operation({ entity_id: NEW, ...context });
    assert.equal(await offline.reconcileDeletedPassage(
        { passage_id: NEW, code: "ACKNOWLEDGED", changed: true }, op), true);
    const rows = await listOf(cache);
    assert.deepEqual(rows.map(row => row.id), [OLD, "PS-" + "7".repeat(32)]);
    assert.deepEqual(rows[1].corrected_by, [], "and no Passage names it as its correction");

    const other = readOrder.operation({ entity_id: OLD, ...context });
    assert.equal(await offline.reconcileDeletedPassage(
        { passage_id: OLD, code: "ACKNOWLEDGED", changed: true }, other), true);
    assert.deepEqual((await listOf(cache)).map(row => row.id), ["PS-" + "7".repeat(32)]);
}

async function anAnswerAfterAMergeReachesTheListOfTheWorkThatHoldsThePassageNow() {
    const SURVIVOR = "W-" + "5".repeat(32);
    const surviving = async cache => (await cache.getEntity("work-passages", SURVIVOR)).value;
    {
        const { cache, offline } = caches();
        await cache.putEntity("work-passages", SURVIVOR, [stored(OLD, { work_id: SURVIVOR, title: "Before", revision: 1 })]);
        await later();
        const op = readOrder.operation({ entity_id: OLD, payload: { fields: { title: "After" } }, ...context });
        assert.equal(await offline.reconcilePassageFields(
            { passage_id: OLD, code: "ACKNOWLEDGED", changed: true, server_revision: 2 }, op), true);
        const [row] = await surviving(cache);
        assert.deepEqual([row.title, row.revision], ["After", 2], "the queued Work id is the Work before the merge");
    }
    {
        const { cache, offline } = caches();
        await cache.putEntity("work-passages", SURVIVOR, [stored(OLD, { work_id: SURVIVOR }),
            stored(NEW, { work_id: SURVIVOR, corrects_passage_id: OLD })]);
        await cache.putEntity("work-passages", WORK, [stored("PS-" + "7".repeat(32))]);
        const op = readOrder.operation({ entity_id: OLD, ...context });
        assert.equal(await offline.reconcileDeletedPassage(
            { passage_id: OLD, code: "ACKNOWLEDGED", changed: true }, op), true);
        const rows = await surviving(cache);
        assert.deepEqual(rows.map(row => [row.id, row.corrects_passage_id]), [[NEW, null]]);
        assert.deepEqual((await listOf(cache)).map(row => row.id), ["PS-" + "7".repeat(32)]);
    }
}

async function aWorkThatGoesTakesItsCachedPassages() {
    const { cache, offline } = caches();
    await cache.putEntity("work-passages", WORK, [stored(OLD)]);
    assert.equal(await offline.reconcileDeletedWork({ work_id: WORK, code: "ACKNOWLEDGED", changed: true },
        readOrder.operation({ entity_id: WORK })), true);
    assert.equal(await listOf(cache), null);
}

(async () => {
    const cases = [
        aCaptureIsOneOperationWithEveryKey, aProjectLinkToAPassageCarriesThePlaceItShows, aProjectLinkToALongPassageIsQueued,
        aProjectLinkToAWaitingCaptureIsSentAfterIt, cancellingAnUnsentCaptureCancelsTheLinksThatWaitForIt,
        aPassageChangeStalesTheProjectsThatLinkIt, aCaptureTheServerWouldRefuseIsNotQueued,
        aCaptureOfAWorkThatIsBeingDeletedIsNotQueued, aWorkDeleteCountsThePassagesItRemoves,
        aCaptureIsSentAtTheServersPrecision, aRefusedCaptureEndsWhatWaitsOnIt, aCaptureWaitsForWhatItNames,
        aDeletionIsSentAfterARefusedTitle,
        aSelectionBecomesACapture, thePassagesOfTheShownFileAreItsMarks, aMarkupAnnotationBecomesACaptureThatNamesIt, aSelectionWithoutTextOrPlaceIsNoCapture, theDocumentOfAFileIsReadThroughTheCache,
        aChangedSourceDropsWhatWasReadAndTellsTheLists,
        aTitleIsOneFieldOnTheRevision, aTitleSavedAgainKeepsTheOldestRevisionAnyEditorRead,
        aTitleOfAWaitingCaptureFollowsIt, aTitleSavedOnAnOlderRevisionIsKeptForADecision,
        deletingACaptureThatWasNeverSentSendsNothing, aDeletionHidesThePassageUntilTheServerAnswers,
        aWaitingDeletionAlsoHidesWhatNamedThePassage, aRefusalOfTheStoreIsNamedByACatalogKey, theMarksFollowAnAnswerOfThisTab, theListKeepsTheServerOrder, everyAnswerIsRecognized, aRefusedChangeSaysWhatAndWhy,
        aRecordedCaptureJoinsAListReadBeforeIt, aRecordedCorrectionIsNamedOnThePassageItCorrects,
        aListReadAfterTheCaptureIsNotGuessed,
        anAcknowledgedTitleIsWrittenOnlyOverTheRevisionBeforeIt, aDeletedPassageLeavesTheList,
        anAnswerAfterAMergeReachesTheListOfTheWorkThatHoldsThePassageNow, aWorkThatGoesTakesItsCachedPassages,
    ];
    for (const run of cases) {
        try { await run(); } catch (error) { console.error(run.name); throw error; }
    }
    console.log(checks + " checks passed");
})().catch(error => { console.error(error); process.exit(1); });
