"use strict";
/* What a page paints from rows the server sent, while this device still has
 * unsent changes to other records those rows name. Cards and chips render
 * synchronously, so one hydration before the paint must bring in every kind
 * of pending change. */
const assert = require("assert/strict");
const { createFakeIndexedDBFactory } = require("./lib/fake_indexeddb.js");
const { loadFrontendFunctions } = require("./lib/top_level_function.js");
const { createPrksLocalStore } = require("../../frontend/js/local-store.js");
require("../../frontend/js/work-metadata-state.js");
require("../../frontend/js/name-order.js");
require("../../frontend/js/work-role-state.js");
require("../../frontend/js/person-metadata-state.js");
require("../../frontend/js/folder-state.js");
require("../../frontend/js/playlist-state.js");
require("../../frontend/js/concept-state.js");
require("../../frontend/js/position-state.js");
require("../../frontend/js/argument-state.js");
loadFrontendFunctions("js/app.js", ["prksHydratePendingWorkMetadata", "prksEffectiveWorkRows",
    "prksEffectiveWorkRowPersonNames", "prksEffectiveResearchGraphLabels"]);

let sequence = 0;
const uuid = () => "00000000-0000-4000-8000-" + (++sequence).toString(16).padStart(12, "0");
const id = (prefix, letter) => prefix + "-" + letter.repeat(32);
const shown = (value) => ({ value, revision: 1 });

async function everyPendingChangeReachesTheRowsOnThePage() {
    const store = createPrksLocalStore({ dbName: "prks-local-v2:test",
        indexedDB: createFakeIndexedDBFactory(), uuid });
    globalThis.prksSync = { store };
    await store.savePersonMetadataFields("P-1", { last_name: "Byron" }, { last_name: shown("Lovelace") });
    await store.saveWorkPersonRole("W-1", { person_id: "P-2", role_type: "Author", state: "" },
        { state: null, revision: 0 },
        { person: { canonical_name: "Grace Hopper" } });
    await store.setWorkFolder("W-1", "F-2", { folder_id: "F-1", revision: 1 });
    await store.setWorkPlaylist("W-1", "PL-2", { playlist_id: "PL-1", revision: 1 });
    const concept = id("C", "A"), position = id("P", "B"), argument = id("A", "C");
    await store.setConceptIdentity(concept, "Concept now", [], { name: "Concept", aliases: [], revision: 1 });
    await store.savePositionFields(position, { name: "Position now" }, { name: shown("Position") });
    await store.saveArgumentFields(argument, { name: "Argument now" }, { name: shown("Argument") });

    await globalThis.prksHydratePendingWorkMetadata();

    const row = { id: "W-1", folder_id: "F-1", folder_title: "Folder", playlist_id: "PL-1", playlist_title: "Playlist",
        linked_people: [{ person_id: "P-1", role_type: "Editor", order_index: 0, first_name: "Ada", last_name: "Lovelace",
            canonical_name: "Ada Lovelace", credit_name: "", display_name: "Ada Lovelace" },
        { person_id: "P-1", role_type: "Author", order_index: 1, first_name: "Ada", last_name: "Lovelace",
            canonical_name: "Ada Lovelace", credit_name: "A. L.", display_name: "A. L." }], roles: [{ person_id: "P-1", role_type: "Editor", first_name: "Ada", last_name: "Lovelace" }] };
    const before = structuredClone(row);
    const [work] = globalThis.prksEffectiveWorkRows([row]);
    assert.deepEqual([work.folder_id, work.playlist_id], ["F-2", "PL-2"]);
    assert.equal(work.roles[0].last_name, "Byron", "a credit names the person as renamed here");
    assert.deepEqual(work.linked_people.slice(0, 2).map((link) => [link.last_name, link.canonical_name, link.display_name]),
        [["Byron", "Ada Byron", "Ada Byron"], ["Byron", "Ada Byron", "A. L."]], "a list sorts by the new name");
    assert.equal(work.primary_editor, "Ada Byron", "and the card shows it, except where the file credits another name");
    assert.equal(work.linked_authors, "A. L., Grace Hopper", "and the unsent link is on the card");
    await store.saveWorkPersonRole("W-2", { person_id: "P-2", role_type: "Interviewee", state: "" },
        { state: null, revision: 0 }, { person: { canonical_name: "Grace Hopper" } });
    await globalThis.prksHydratePendingWorkMetadata();
    const cited = (links) => globalThis.prksEffectiveWorkRows([{ id: "W-2", linked_people: links }])[0].linked_authors;
    assert.equal(cited([]), "Grace Hopper", "without an author the person interviewed is on the card");
    assert.equal(cited([row.linked_people[1]]), "A. L.", "an author comes first");
    assert.deepEqual(row, before, "the rows the server sent stay as they were");

    const nodes = [
        { id: "concept:" + concept, record_id: concept, type: "concept", label: "Concept" },
        { id: "position:" + position, record_id: position, type: "position", label: "Position" },
        { id: "argument:" + argument, record_id: argument, type: "argument", label: "Argument" },
        /* Another kind of record may carry the same id. */
        { id: "work:" + position, record_id: position, type: "work", label: "Work" },
    ];
    const snapshot = { nodes, edges: [{ source: nodes[1].id, target: nodes[2].id }] };
    const sent = structuredClone(snapshot);
    const graph = globalThis.prksEffectiveResearchGraphLabels(snapshot);
    assert.deepEqual(graph.nodes.map((node) => node.label), ["Concept now", "Position now", "Argument now", "Work"]);
    assert.deepEqual(graph.edges, sent.edges);
    assert.deepEqual(snapshot, sent, "the graph the server sent stays as it was");
    delete globalThis.prksSync;
}

async function main() {
    await everyPendingChangeReachesTheRowsOnThePage();
    console.log("pending page rows checks passed");
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
