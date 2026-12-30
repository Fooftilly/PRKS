#!/usr/bin/env node
'use strict';

/**
 * Same-route Folder hierarchy refresh ownership (#161).
 *
 * TabContext mode-aware tokens + commitAllowed, plus race coverage against the
 * real prksFillFolderDetailTree (deferred loads via prksFolderHierarchyNavLoadForTests).
 * No vm sandbox — Sonar S1523.
 */

const path = require('path');
const rootDir = path.resolve(__dirname, '../..');

globalThis.window = globalThis;
if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        getElementById: function () {
            return null;
        },
        querySelector: function () {
            return null;
        },
        querySelectorAll: function () {
            return [];
        },
    };
}

const tc = require(path.join(rootDir, 'frontend/js/tab-context.js'));
const {
    createPrksTabContext,
    prksDestroyAllTabContexts,
    prksFolderHierarchyTreeCommitAllowed,
} = tc;

// Browser script: assigns window.prksFillFolderDetailTree (and helpers) on load.
require(path.join(rootDir, 'frontend/js/components/folders.js'));
const fillTree = globalThis.prksFillFolderDetailTree;

const tally = { pass: 0, fail: 0 };
function ok(label, cond, msg) {
    if (cond) {
        tally.pass += 1;
        console.log('PASS  ' + label);
        return;
    }
    tally.fail += 1;
    console.log('FAIL  ' + label + (msg ? ' — ' + msg : ''));
}
function same(label, a, b) {
    ok(label, Object.is(a, b), 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a));
}
function hasTitle(snapshot, title) {
    const rows = snapshot && Array.isArray(snapshot.rows) ? snapshot.rows : [];
    return rows.some(function (row) {
        return row && row.title === title;
    });
}

function selectedIdFromSnapshot(snapshot) {
    return snapshot && snapshot.selectedId ? String(snapshot.selectedId) : null;
}


function gate() {
    let unlock;
    const p = new Promise(function (r) {
        unlock = r;
    });
    return { p: p, unlock: unlock };
}

function nextTick() {
    return new Promise(function (r) {
        setImmediate(r);
    });
}

/** Queue deferred catalogue loads; each call pushes a gate for the test to unlock. */
function installDeferredLoad(gates) {
    delete globalThis.prksLoadFolderHierarchyCatalogue;
    globalThis.prksFolderHierarchyNavLoadForTests = function () {
        const g = gate();
        gates.push(g);
        return g.p;
    };
}

function installSyncLoad(rows) {
    delete globalThis.prksLoadFolderHierarchyCatalogue;
    globalThis.prksFolderHierarchyNavLoadForTests = async function () {
        return rows;
    };
}

/**
 * Minimal container + liveHost for prksFillFolderDetailTree.
 * The fill publishes a typed snapshot; it does not write HTML.
 */
function detailTreeDom() {
    const liveHost = {
        __prksFolderDetailTreeSnapshot: null,
        getAttribute: function (k) {
            return k === 'data-prks-folder-detail-tree-host' ? '' : null;
        },
    };
    const container = {
        isConnected: true,
        querySelector: function (sel) {
            return String(sel).indexOf('data-prks-folder-detail-tree-host') !== -1 ? liveHost : null;
        },
    };
    return { container: container, liveHost: liveHost };
}


function mountCtx(id, folder) {
    const ctx = createPrksTabContext(id);
    ctx.mount({ appendChild: function () {}, children: [] });
    if (folder) ctx.setEntity('folder', folder);
    return ctx;
}

function row(id, title, parentId, childCount) {
    return {
        id: id,
        title: title,
        parent_id: parentId == null ? null : parentId,
        child_count: childCount || 0,
    };
}

function assertTitles(prefix, html, present, absent) {
    (present || []).forEach(function (t) {
        ok(prefix + ' has ' + t, hasTitle(html, t));
    });
    (absent || []).forEach(function (t) {
        ok(prefix + ' lacks ' + t, !hasTitle(html, t));
    });
}

/** Start fills under one deferred-load queue. Each step may setEntity then fill. */
async function startDeferredRace(ctx, container, steps) {
    const gates = [];
    installDeferredLoad(gates);
    const pending = steps.map(function (step) {
        if (step.entity) ctx.setEntity('folder', step.entity);
        const folder = step.folder || step.entity;
        return fillTree(ctx, folder, container, {
            selectionOnly: !!step.selectionOnly,
        });
    });
    await nextTick();
    return { gates: gates, pending: pending };
}

async function unlockAwait(gates, pending, index, rows) {
    gates[index].unlock(rows);
    await pending[index];
}

/**
 * Classic two-fill race: settle newer (index 1) first, snapshot, settle older,
 * assert the published snapshot unchanged and optional title/selection checks.
 */
async function settleNewerWins(label, race, liveHost, newerRows, olderRows, afterNewer) {
    same(label + ' gated', race.gates.length, 2);
    await unlockAwait(race.gates, race.pending, 1, newerRows);
    if (afterNewer) afterNewer(liveHost.__prksFolderDetailTreeSnapshot);
    const snap = JSON.stringify(liveHost.__prksFolderDetailTreeSnapshot);
    await unlockAwait(race.gates, race.pending, 0, olderRows);
    same(label + ' older did not overwrite', JSON.stringify(liveHost.__prksFolderDetailTreeSnapshot), snap);
    return liveHost.__prksFolderDetailTreeSnapshot;
}


async function run() {
    ok('prksFillFolderDetailTree exported', typeof fillTree === 'function');
    prksDestroyAllTabContexts();

    // --- Mode-aware TabContext tokens ---
    {
        const mountHost = { appendChild: function () {}, children: [] };
        const ctx = createPrksTabContext('gen');
        ctx.mount(mountHost);
        same('full gen starts 0', ctx.folderHierarchyFullGeneration, 0);
        same('sel gen starts 0', ctx.folderHierarchySelectionGeneration, 0);
        const f1 = ctx.beginFolderHierarchyRefresh('full');
        const f2 = ctx.beginFolderHierarchyRefresh('full');
        same('full token 1', f1.gen, 1);
        same('full token 2', f2.gen, 2);
        ok('older full stale', !ctx.isFolderHierarchyRefreshCurrent(f1));
        ok('newest full current', ctx.isFolderHierarchyRefreshCurrent(f2));
        const s1 = ctx.beginFolderHierarchyRefresh('selection');
        ok('selection does not bump full', ctx.folderHierarchyFullGeneration === 2);
        ok('selection current while full pending', ctx.isFolderHierarchyRefreshCurrent(s1));
        ok('full still current after selection', ctx.isFolderHierarchyRefreshCurrent(f2));
        const beforeRouteFull = ctx.folderHierarchyFullGeneration;
        const beforeRouteSel = ctx.folderHierarchySelectionGeneration;
        ctx.beginRoute({ name: 'folder-detail' });
        ok('route advances full gen', ctx.folderHierarchyFullGeneration === beforeRouteFull + 1);
        ok('route advances sel gen', ctx.folderHierarchySelectionGeneration === beforeRouteSel + 1);
        ok('pre-route full invalidated', !ctx.isFolderHierarchyRefreshCurrent(f2));
        ok('pre-route sel invalidated', !ctx.isFolderHierarchyRefreshCurrent(s1));
        const f3 = ctx.beginFolderHierarchyRefresh('full');
        ok('post-route full current', ctx.isFolderHierarchyRefreshCurrent(f3));
        ctx.unmount();
        ok('unmounted not current', !ctx.isFolderHierarchyRefreshCurrent(f3));
        const dead = createPrksTabContext('dead');
        dead.mount(mountHost);
        const gd = dead.beginFolderHierarchyRefresh('full');
        dead.destroy();
        same('destroyed begin null', dead.beginFolderHierarchyRefresh('full'), null);
        ok('destroyed not current', !dead.isFolderHierarchyRefreshCurrent(gd));
        prksDestroyAllTabContexts();
    }

    // --- beginRoute without AbortController: ownership still invalidates ---
    {
        const savedAC = global.AbortController;
        try {
            delete global.AbortController;
            const ctx = mountCtx('no-ac', { id: 'x', title: 'Old' });
            const dom = detailTreeDom();
            const race = await startDeferredRace(ctx, dom.container, [
                { folder: { id: 'x', title: 'Old' } },
            ]);
            same('stub never aborts', ctx.abortController.signal.aborted, false);
            const inFlight = { mode: 'full', gen: 1 };
            ok('in-flight full current before route', ctx.isFolderHierarchyRefreshCurrent(inFlight));
            ctx.beginRoute({ name: 'folder-detail' });
            same('stub still not aborted', ctx.abortController.signal.aborted, false);
            ok('route bump stale without abort', !ctx.isFolderHierarchyRefreshCurrent(inFlight));
            await unlockAwait(race.gates, race.pending, 0, [row('x', 'Old')]);
            same('no topology write', dom.liveHost.__prksFolderDetailTreeSnapshot, null);
            const post = ctx.beginFolderHierarchyRefresh('full');
            ok('post-route token current', ctx.isFolderHierarchyRefreshCurrent(post));
            ok('post-route gen not reused as 1', post.gen !== 1);
        } finally {
            if (savedAC) global.AbortController = savedAC;
            else delete global.AbortController;
            prksDestroyAllTabContexts();
        }
    }

    // --- commitAllowed contracts ---
    {
        const ctx = createPrksTabContext('allowed');
        const dom = detailTreeDom();
        ctx.mount({ appendChild: function () {}, children: [] });
        const tok = ctx.beginFolderHierarchyRefresh('full');
        ok(
            'allowed current',
            prksFolderHierarchyTreeCommitAllowed(ctx, tok, dom.container, { aborted: false })
        );
        ctx.beginFolderHierarchyRefresh('full');
        ok(
            'refused stale token',
            !prksFolderHierarchyTreeCommitAllowed(ctx, tok, dom.container, { aborted: false })
        );
        const tok2 = ctx.beginFolderHierarchyRefresh('full');
        ok(
            'refused aborted',
            !prksFolderHierarchyTreeCommitAllowed(ctx, tok2, dom.container, { aborted: true })
        );
        dom.container.isConnected = false;
        ok(
            'refused disconnected',
            !prksFolderHierarchyTreeCommitAllowed(ctx, tok2, dom.container, { aborted: false })
        );
        prksDestroyAllTabContexts();
    }

    // --- Overlapping full A then B; B first; stale A cannot overwrite ---
    {
        const folder = { id: 'alpha', title: 'Alpha' };
        const ctx = mountCtx('race', folder);
        const dom = detailTreeDom();
        const race = await startDeferredRace(ctx, dom.container, [
            { folder: folder },
            { folder: folder },
        ]);
        await settleNewerWins(
            'race',
            race,
            dom.liveHost,
            [row('alpha', 'Alpha-NEW', null, 1), row('child', 'Child-NEW', 'alpha')],
            [row('alpha', 'Alpha-OLD', null, 1), row('legacy', 'Legacy', 'alpha')],
            function (html) {
                assertTitles('B topology', html, ['Alpha-NEW', 'Child-NEW']);
            }
        );
        assertTitles('after A', dom.liveHost.__prksFolderDetailTreeSnapshot, null, ['Alpha-OLD']);
        prksDestroyAllTabContexts();
    }

    // --- P1: full starts first; selection-only finishes first; full still commits ---
    {
        const oldF = { id: 'old-sel', title: 'Old' };
        const newF = { id: 'new-sel', title: 'New' };
        const ctx = mountCtx('full-vs-sel', oldF);
        const dom = detailTreeDom();
        installSyncLoad([row('old-sel', 'PRE-SYNC'), row('new-sel', 'PRE-SYNC-B')]);
        await fillTree(ctx, oldF, dom.container, { selectionOnly: false });
        ok('seed has PRE-SYNC', hasTitle(dom.liveHost.__prksFolderDetailTreeSnapshot, 'PRE-SYNC'));
        same('seed selected old-sel', selectedIdFromSnapshot(dom.liveHost.__prksFolderDetailTreeSnapshot), 'old-sel');

        const race = await startDeferredRace(ctx, dom.container, [
            { folder: oldF },
            { entity: newF, selectionOnly: true },
        ]);
        same('full+sel gated', race.gates.length, 2);
        await unlockAwait(race.gates, race.pending, 1, [
            row('old-sel', 'SEL-ROWS-A'),
            row('new-sel', 'SEL-ROWS-B'),
        ]);
        assertTitles('sel left seed', dom.liveHost.__prksFolderDetailTreeSnapshot, ['PRE-SYNC', 'PRE-SYNC-B'], [
            'SEL-ROWS-A',
        ]);
        same('sel moved id', selectedIdFromSnapshot(dom.liveHost.__prksFolderDetailTreeSnapshot), 'new-sel');
        ok(
            'full still current after sel',
            ctx.isFolderHierarchyRefreshCurrent({ mode: 'full', gen: 2 })
        );
        await unlockAwait(race.gates, race.pending, 0, [
            row('old-sel', 'PostCreate'),
            row('new-sel', 'PostCreateChild'),
            row('extra', 'Extra'),
        ]);
        assertTitles('full topology', dom.liveHost.__prksFolderDetailTreeSnapshot, ['PostCreate', 'Extra']);
        same('full used live selection', selectedIdFromSnapshot(dom.liveHost.__prksFolderDetailTreeSnapshot), 'new-sel');
        prksDestroyAllTabContexts();
    }

    // --- A page painted again drops a full refill: its selection fill shows the changed catalogue ---
    {
        const folder = { id: 'open', title: 'Open' };
        const ctx = mountCtx('lost-full', folder);
        const dom = detailTreeDom();
        const held = global.window.prksFolderHierarchyBase;
        let base = 1;
        global.window.prksFolderHierarchyBase = () => base;
        installSyncLoad([row('open', 'Before')]);
        await fillTree(ctx, folder, dom.container, { selectionOnly: false });
        installSyncLoad([row('open', 'After')]);
        await fillTree(ctx, folder, dom.container, { selectionOnly: true });
        assertTitles('the same catalogue keeps its rows', dom.liveHost.__prksFolderDetailTreeSnapshot, ['Before']);
        base = 2;
        await fillTree(ctx, folder, dom.container, { selectionOnly: true });
        assertTitles('the changed catalogue is shown', dom.liveHost.__prksFolderDetailTreeSnapshot, ['After'], ['Before']);
        global.window.prksFolderHierarchyBase = held;
        prksDestroyAllTabContexts();
    }

    // --- P1: selection-only fallback rebuild claims full; older full A rejected ---
    // Empty/loading host → select fails → B rebuilds and supersedes in-flight full A.
    {
        const oldF = { id: 'old', title: 'Old' };
        const newF = { id: 'new', title: 'New' };
        const ctx = mountCtx('sel-fallback', oldF);
        const dom = detailTreeDom();
        const race = await startDeferredRace(ctx, dom.container, [
            { folder: oldF },
            { entity: newF, selectionOnly: true },
        ]);
        await settleNewerWins(
            'fallback',
            race,
            dom.liveHost,
            [row('old', 'NEW-TOPO-OLD'), row('new', 'NEW-TOPO-NEW')],
            [row('old', 'OLD-TOPO')],
            function (html) {
                assertTitles('B rebuilt', html, ['NEW-TOPO-NEW', 'NEW-TOPO-OLD']);
                same('B selected new', selectedIdFromSnapshot(html), 'new');
                ok(
                    'full A stale after B fallback claim',
                    !ctx.isFolderHierarchyRefreshCurrent({ mode: 'full', gen: 1 })
                );
            }
        );
        assertTitles('after A', dom.liveHost.__prksFolderDetailTreeSnapshot, null, ['OLD-TOPO']);
        prksDestroyAllTabContexts();
    }

    // --- Selection race: newer full; stale full cannot restore ---
    {
        const aF = { id: 'a-sel', title: 'A' };
        const bF = { id: 'b-sel', title: 'B' };
        const ctx = mountCtx('sel', aF);
        const dom = detailTreeDom();
        const race = await startDeferredRace(ctx, dom.container, [
            { folder: aF },
            { entity: bF },
        ]);
        await settleNewerWins(
            'sel',
            race,
            dom.liveHost,
            [row('b-sel', 'Select-B'), row('c-sel', 'Select-C')],
            [row('a-sel', 'Select-A'), row('b-sel', 'Select-B')],
            function (html) {
                assertTitles('sel B', html, ['Select-B', 'Select-C']);
                same('sel B id', selectedIdFromSnapshot(html), 'b-sel');
            }
        );
        same('sel still b-sel', selectedIdFromSnapshot(dom.liveHost.__prksFolderDetailTreeSnapshot), 'b-sel');
        prksDestroyAllTabContexts();
    }

    // --- Destroy mid-flight: no commit, no throw ---
    {
        const ctx = mountCtx('unmount', { id: 'u1', title: 'U' });
        const dom = detailTreeDom();
        const race = await startDeferredRace(ctx, dom.container, [
            { folder: { id: 'u1', title: 'U' } },
        ]);
        ctx.destroy();
        let threw = false;
        try {
            await unlockAwait(race.gates, race.pending, 0, [row('u1', 'Should-Not-Commit')]);
        } catch (_e) {
            threw = true;
        }
        ok('destroy no throw', !threw);
        same('destroy no commit', dom.liveHost.__prksFolderDetailTreeSnapshot, null);
        prksDestroyAllTabContexts();
    }

    // --- Rapid CREATE/rename/DELETE-style triggers: final = latest ---
    {
        const root = { id: 'root', title: 'Root' };
        const ctx = mountCtx('rapid', root);
        const dom = detailTreeDom();
        const snaps = [
            [row('root', 'v1')],
            [row('root', 'v2-renamed', null, 1), row('kid', 'Kid', 'root')],
            [row('root', 'v3-final', null, 1), row('other', 'Other', 'root')],
        ];
        const race = await startDeferredRace(
            ctx,
            dom.container,
            snaps.map(function () {
                return { folder: root };
            })
        );
        same('rapid gated', race.gates.length, 3);
        const order = [1, 0, 2];
        for (let i = 0; i < order.length; i++) {
            const idx = order[i];
            await unlockAwait(race.gates, race.pending, idx, snaps[idx]);
        }
        assertTitles('final', dom.liveHost.__prksFolderDetailTreeSnapshot, ['v3-final', 'Other'], ['v1']);
        prksDestroyAllTabContexts();
    }

    // --- Retry after a failed catalogue read: only a forced fill reads again ---
    {
        delete globalThis.prksFolderHierarchyNavLoadForTests;
        delete globalThis.prksOfflineListFetch;
        require(path.join(rootDir, 'frontend/js/folder-hierarchy-nav.js'));
        let reads = 0;
        globalThis.fetchFolders = async function () {
            reads += 1;
            if (reads === 1) throw new Error('catalogue unavailable');
            return [row('root', 'Recovered')];
        };
        const painted = [];
        globalThis.prksPaintFolderHierarchyNav = function (container, folder, rows) {
            painted.push({ container: container, folder: folder, rows: rows });
        };
        const root = { id: 'root', title: 'Root' };
        const ctx = mountCtx('retry', root);
        const dom = detailTreeDom();
        await fillTree(ctx, root, dom.container);
        same('retry first read fails', dom.liveHost.__prksFolderDetailTreeSnapshot.status, 'error');
        await fillTree(ctx, root, dom.container);
        same('retry unforced fill keeps the cached failure', reads, 1);
        same('retry failed fills leave the compact band alone', painted.length, 0);
        await fillTree(ctx, root, dom.container, { force: true });
        same('retry repaints the compact band once', painted.length, 1);
        ok('retry repaints the band of this Folder detail', painted[0].container === dom.container && painted[0].folder === root);
        assertTitles('retry band', { rows: painted[0].rows }, ['Recovered'], []);
        same('retry forced fill reads again', reads, 2);
        same('retry forced fill is ready', dom.liveHost.__prksFolderDetailTreeSnapshot.status, 'ready');
        assertTitles('retry', dom.liveHost.__prksFolderDetailTreeSnapshot, ['Recovered'], []);
        globalThis.prksFolderHierarchyNavResetForTests();
        delete globalThis.fetchFolders;
        delete globalThis.prksPaintFolderHierarchyNav;
        prksDestroyAllTabContexts();
    }

    // --- The wide tree lists what the Library lists, and the open Folder ---
    {
        require(path.join(rootDir, 'frontend/js/folder-state.js'));
        const uncategorized = { id: 'uncat', title: 'Uncategorized', parent_id: null, work_count: 0, child_count: 0 };
        const other = { id: 'other', title: 'Other', parent_id: null, work_count: 1, child_count: 0 };
        installSyncLoad([uncategorized, other]);
        const ctx = mountCtx('library-rule', other);
        const dom = detailTreeDom();
        await fillTree(ctx, other, dom.container);
        assertTitles('empty root', dom.liveHost.__prksFolderDetailTreeSnapshot, ['Other'], ['Uncategorized']);
        ctx.setEntity('folder', uncategorized);
        await fillTree(ctx, uncategorized, dom.container, { selectionOnly: true });
        assertTitles('open empty root', dom.liveHost.__prksFolderDetailTreeSnapshot, ['Other', 'Uncategorized'], []);
        ctx.setEntity('folder', other);
        await fillTree(ctx, other, dom.container, { selectionOnly: true });
        assertTitles('left empty root', dom.liveHost.__prksFolderDetailTreeSnapshot, ['Other'], ['Uncategorized']);
        installSyncLoad([Object.assign({}, uncategorized, { pending_filings: 1 }), other]);
        await fillTree(ctx, other, dom.container);
        assertTitles('pending filing', dom.liveHost.__prksFolderDetailTreeSnapshot, ['Other', 'Uncategorized'], []);
        delete globalThis.prksLibraryFolders;
        delete globalThis.prksFolderHiddenInLibrary;
        prksDestroyAllTabContexts();
    }
}

/* Two moves that wait on this device can put each Folder under the other. */
function parentChoicesEndInALoop() {
    const rows = [
        { id: 'A', parent_id: 'B' }, { id: 'B', parent_id: 'A' }, { id: 'C', parent_id: 'B' }, { id: 'D', parent_id: null },
    ];
    same('every Folder in the loop is below each other one',
        Array.from(globalThis.prksCollectFolderDescendantIds('A', rows)).sort().join(' '), 'A B C');
}

run()
    .then(parentChoicesEndInALoop)
    .then(function () {
        console.log('');
        console.log(tally.pass + ' passed, ' + tally.fail + ' failed');
        process.exit(tally.fail ? 1 : 0);
    })
    .catch(function (err) {
        console.error(err);
        process.exit(1);
    });
