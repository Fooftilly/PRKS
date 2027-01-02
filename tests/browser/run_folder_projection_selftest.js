"use strict";
/* A Folder detail as this device shows it, read across the durable queue.
 *
 * The production readers run against a scripted queue and scripted server
 * reads: a Folder change that settles or arrives during a server read must
 * read again rather than project a stale or partial view. */
const strict = require("assert/strict");
const fs = require("node:fs");
const path = require("node:path");
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });

globalThis.window = globalThis;
require("../../frontend/js/folder-state.js");
const { loadFrontendFunctions } = require("./lib/top_level_function.js");
const appSource = fs.readFileSync(path.join(__dirname, "../../frontend/js/app.js"), "utf8");
{
    // Class and const declarations stay local to an indirect eval: publish them as globals.
    const begin = appSource.indexOf("class PrksQueueSettledDuringRead ");
    const end = appSource.indexOf("\n}", begin) + 2;
    globalThis.PrksQueueSettledDuringRead = (0, eval)("(" + appSource.slice(begin, end) + ")");
    globalThis.PRKS_QUEUE_READ_ATTEMPTS = Number(appSource.match(/^const PRKS_QUEUE_READ_ATTEMPTS = (\d+);$/m)[1]);
}
loadFrontendFunctions("js/app.js", ["prksDurableOperationsOrNone", "prksReadDurableOperations",
    "prksChangesFolderProjection", "prksOperationOpen", "prksQueueSettledDuring", "prksQueueAfterRead",
    "prksReadAcrossQueue", "prksEffectiveFolderRows", "prksUnsentStatusChanges", "prksWithoutChangedStatusCounts", "prksRefreshFolderShelf", "prksFlushFolderShelfRefresh", "initPrksFolderShelfRefresh", "prksProjectFolderDetail", "prksEffectiveFolderCatalogue"]);

const FOLDER = "F-SOURCE";
const DESTINATION = "F-DEST";
const WORK_A = "W-A";
const WORK_B = "W-B";
const serverFolder = () => ({
    id: FOLDER, title: "Source", description: "", private_notes: "", parent_id: null, parent: null,
    work_count: 1, child_count: 0, tags: [], children: [], works: [{ id: WORK_A, title: "A" }],
});
const catalogue = [
    { id: FOLDER, title: "Source", parent_id: null, work_count: 1, child_count: 0 },
    { id: DESTINATION, title: "Destination", parent_id: null, work_count: 0, child_count: 0 },
];

/* Scripted reads: `queue()` answers every queue read; `afterBrowse` and `afterCatalogue` run when those reads end. */
function script({ queue, afterBrowse, afterCatalogue }) {
    const reads = { browse: 0, catalogue: 0 };
    globalThis.prksSync = { store: { listOperations: async () => queue() } };
    globalThis.PRKS_FOLDERS_LIST_KEY = "folders:index";
    globalThis.PRKS_FOLDERS_DOMAIN = "folders";
    globalThis.prksIsFoldersIndexShape = Array.isArray;
    globalThis.prksOfflineWorksBrowseFetch = async () => {
        reads.browse += 1;
        const rows = [{ id: WORK_A, title: "A" }, { id: WORK_B, title: "B" }];
        if (afterBrowse) afterBrowse();
        return { value: rows, source: "server" };
    };
    globalThis.prksResolveOfflineWorksBrowse = result => result.value;
    globalThis.prksOfflineReadList = async () => {
        reads.catalogue += 1;
        if (afterCatalogue) afterCatalogue();
        return { value: catalogue.map(row => ({ ...row })), source: "network" };
    };
    return reads;
}

const filing = (status, sequence) => ({
    op_id: "late-filing", operation: "SET_WORK_FOLDER", entity_type: "work", entity_id: WORK_B,
    status, sequence: sequence || 1, payload: { folder_id: FOLDER },
});
const move = status => ({
    op_id: "held-move", operation: "SET_FOLDER_FIELD", entity_type: "folder", entity_id: FOLDER,
    status, sequence: 1, payload: { field: "parent_id", value: DESTINATION },
});

{
    const change = (field, value, sequence) => ({ op_id: field, operation: "SET_FOLDER_FIELD", entity_type: "folder",
        entity_id: "F-CHILD", status: "pending", sequence, payload: { field, value } });
    const child = { id: "F-CHILD", title: "Child", color: "", symbol: "" };
    const shown = prksEffectiveFolderDetail({ ...serverFolder(), children: [child] },
        [change("color", "green", 1), change("symbol", "brain", 2), change("description", "Long", 3)], []);
    assert.deepEqual(shown.children, [{ ...child, color: "green", symbol: "brain" }],
        "a parent shows the unsent look of its subfolder, and nothing else of it");
}

(async () => {
    {
        // A filing arrives during the detail read, so the browse rows are read after it; sync refuses it during that read.
        let queueReads = 0;
        let refused = false;
        const reads = script({
            queue: () => (queueReads += 1) === 1 ? [] : [filing(refused ? "conflict" : "pending")],
            afterBrowse: () => { refused = true; },
        });
        let attempts = 0;
        const folder = await prksReadAcrossQueue(false, async before => {
            attempts += 1;
            return prksProjectFolderDetail(serverFolder(), before, {});
        });
        assert.equal(reads.browse, 1, "the arriving filing reads the browse rows");
        assert.equal(attempts, 2, "a filing refused during the browse read projects again");
        assert.deepEqual(folder.works.map(work => work.id), [WORK_A], "a refused filing is not shown");
    }
    {
        // A filing that arrives during the detail read and stays pending is shown.
        let queueReads = 0;
        const reads = script({ queue: () => (queueReads += 1) === 1 ? [] : [filing("pending")] });
        const folder = await prksReadAcrossQueue(true, async before =>
            prksProjectFolderDetail(serverFolder(), before, { requireIncoming: true }));
        assert.equal(reads.browse, 1, "the arriving filing reads the browse rows once");
        assert.deepEqual(folder.works.map(work => work.id).sort(), [WORK_A, WORK_B], "the arriving filing is shown");
    }
    {
        // A filing that settles during every read gives up after the last attempt.
        let queueReads = 0;
        script({ queue: () => (queueReads += 1) % 2 ? [filing("pending")] : [] });
        let attempts = 0;
        await assert.rejects(
            prksReadAcrossQueue(false, async before => {
                attempts += 1;
                return prksProjectFolderDetail(serverFolder(), before, {});
            }),
            error => error instanceof PrksQueueSettledDuringRead,
            "the read fails rather than show a guess");
        assert.equal(attempts, PRKS_QUEUE_READ_ATTEMPTS, "every attempt is used");
    }
    {
        // Sync refuses a pending parent move while the parent catalogue is read.
        let refused = false;
        const reads = script({ queue: () => [move(refused ? "conflict" : "pending")], afterCatalogue: () => { refused = true; } });
        const folder = await prksReadAcrossQueue(false, async before => prksProjectFolderDetail(serverFolder(), before, {}));
        assert.equal(reads.catalogue, 1, "the retry finds no move and reads no catalogue");
        assert.notEqual(folder.parent_id, DESTINATION, "a refused move does not set the parent");
        assert.equal(folder.parent, null, "a refused move does not name the parent");
    }
    {
        // Another editor files a Work here while the parent catalogue is read.
        let arrived = false;
        const reads = script({
            queue: () => arrived ? [move("pending"), filing("pending", 2)] : [move("pending")],
            afterCatalogue: () => { arrived = true; },
        });
        const folder = await prksReadAcrossQueue(true, async before =>
            prksProjectFolderDetail(serverFolder(), before, { requireIncoming: true }));
        assert.equal(reads.catalogue, 2, "a filing that arrives during the parent read projects again");
        assert.equal(folder.parent && folder.parent.id, DESTINATION, "the pending move keeps its parent");
        assert.ok(folder.works.some(work => work.id === WORK_B), "the incoming Work is shown");
    }
    {
        // Recent history settling during every read is not a Folder change.
        let reads = 0;
        globalThis.prksSync = { store: { listOperations: async () => {
            reads += 1;
            return [{ op_id: "R" + Math.ceil(reads / 2), operation: "MARK_WORK_OPENED", entity_type: "work",
                entity_id: WORK_A, status: reads % 2 ? "pending" : "acknowledged" }];
        } } };
        let attempts = 0;
        await prksReadAcrossQueue(true, async before => { attempts += 1; return prksQueueAfterRead(before, true); });
        assert.equal(attempts, 1, "unrelated settling changes do not repeat a Folder read");
    }
    {
        // An unsent status leaves the counts of its Folder out; a Work whose Folder is not known leaves all out.
        const counted = [{ ...catalogue[0], status_counts: { Planned: 1 } }, { ...catalogue[1], status_counts: { Paused: 2 } }];
        const held = { [WORK_A]: { id: WORK_A, folder_id: FOLDER } };
        globalThis.prksOfflinePeekEntity = async (kind, id) => (kind === "work" && held[id]) || null;
        const change = (id, field, status) => ({ op_id: id + field, operation: "SET_WORK_METADATA_FIELD", entity_type: "work",
            entity_id: id, status, sequence: 1, payload: { field, value: "Completed" } });
        const shown = async (...ops) => Object.fromEntries(
            (await prksEffectiveFolderRows(counted, ops)).map(row => [row.id, row.status_counts]));
        const all = { [FOLDER]: { Planned: 1 }, [DESTINATION]: { Paused: 2 } };
        assert.deepEqual(await shown(change(WORK_A, "status", "pending")), { ...all, [FOLDER]: undefined });
        assert.deepEqual(await shown(change(WORK_A, "status", "conflict")), { ...all, [FOLDER]: undefined });
        assert.deepEqual(await shown(change(WORK_B, "status", "pending")), { [FOLDER]: undefined, [DESTINATION]: undefined });
        held[WORK_B] = { id: WORK_B, folder_id: null };
        assert.deepEqual(await shown(change(WORK_B, "status", "pending")), all, "a Work without a Folder");
        assert.deepEqual(await shown(change(WORK_A, "title", "pending"), change(WORK_A, "status", "acknowledged")), all);
        assert.deepEqual(counted[0].status_counts, { Planned: 1 }, "the held rows stay");

        // A queue that cannot be read is not an empty one: the hierarchy stays, without counts.
        globalThis.prksSync = { store: { listOperations: async () => { throw new Error("closed"); } } };
        for (const unread of [null, undefined]) {
            const rows = await prksEffectiveFolderRows(counted, unread);
            assert.deepEqual(rows.map(row => [row.title, row.status_counts]), [["Destination", undefined], ["Source", undefined]]);
        }
    }
    {
        // An open Folder Library follows a status change of another pane, and its end.
        let ops = [];
        let changed;
        const painted = [];
        const page = (name) => ({ lastResolvedRoute: { name, canonicalHash: "#/" + name } });
        globalThis.prksSync = { store: { listOperations: async () => ops }, subscribe: fn => { changed = fn; } };
        globalThis.prksForEachLiveTabContext = run => [page("folders"), page("work")].forEach(run);
        globalThis.prksRenderTabRoute = async (_ctx, hash) => { painted.push(hash); };
        const event = async (...next) => {
            ops = next;
            changed();
            await new Promise(resolve => setTimeout(resolve));
            return painted.splice(0);
        };
        const change = (field, status) => ({ op_id: field, operation: "SET_WORK_METADATA_FIELD", entity_id: WORK_A, status, payload: { field } });
        initPrksFolderShelfRefresh();
        assert.deepEqual(await event(), []);
        assert.deepEqual(await event(change("title", "pending")), []);
        assert.deepEqual(await event(change("status", "pending")), ["#/folders"]);
        assert.deepEqual(await event(change("status", "sending")), []);
        assert.deepEqual(await event(), ["#/folders"]);
        changed({ acknowledged: {}, op: change("status", "acknowledged") });
        await new Promise(resolve => setTimeout(resolve));
        assert.deepEqual(painted, ["#/folders"], "a change that PRKS took before the queue was read");

        // The page painted without a queue has no shelves until the queue is read again.
        const listed = globalThis.prksSync.store.listOperations;
        painted.length = 0;
        globalThis.prksSync.store.listOperations = async () => { throw new Error("closed"); };
        assert.deepEqual(await event(), ["#/folders"]);
        assert.deepEqual(await event(), []);
        changed({ acknowledged: {}, op: change("status", "acknowledged") });
        await new Promise(resolve => setTimeout(resolve));
        assert.deepEqual(painted.splice(0), ["#/folders"], "a change that PRKS took while the queue cannot be read");
        globalThis.prksSync.store.listOperations = listed;
        assert.deepEqual(await event(), ["#/folders"]);

        // A Folder Library that still reads its folders repaints after it has painted, and only then.
        painted.length = 0;
        const folders = { name: "folders", canonicalHash: "#/folders" };
        const loading = { generation: 4, route: folders, lastResolvedRoute: null };
        const left = { generation: 4, route: folders, lastResolvedRoute: null };
        globalThis.prksForEachLiveTabContext = run => [loading, left].forEach(run);
        assert.deepEqual(await event(change("status", "pending")), []);
        loading.lastResolvedRoute = folders;
        prksFlushFolderShelfRefresh(loading, 4);
        prksFlushFolderShelfRefresh(loading, 4);
        assert.deepEqual(painted.splice(0), ["#/folders"], "one repaint after the load");
        left.lastResolvedRoute = folders;
        prksFlushFolderShelfRefresh(left, 5);
        assert.deepEqual(painted, [], "a newer load read the counts after the change");
    }
    console.log(checks + " checks passed");
})().catch(error => {
    console.error(error);
    process.exit(1);
});
